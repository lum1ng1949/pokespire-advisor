/*
 * Isolated-world content script for the Spire Advisor extension.
 * - Detects the reward-card selection overlay rendered by PokéSpire.
 * - Asks the MAIN-world bridge for the current run + reward state.
 * - Computes local heuristic scores and optionally requests an LLM analysis.
 */
(function () {
  'use strict';
  const CHANNEL = 'spire-advisor-v1';
  const Engine = globalThis.SpireAdvisorEngine;
  if (!Engine) {
    console.warn('[SpireAdvisor] analysis engine missing');
    return;
  }
  if (globalThis.__spireAdvisorContent) return;
  globalThis.__spireAdvisorContent = true;

  const DEFAULT_SETTINGS = {
    enabled: true,
    apiBaseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    trainingLogEnabled: true,
  };
  const COLOR_ZH = { Gray: '普通', Green: '罕见', Blue: '稀有', Purple: '史诗', Gold: '传说' };

  let settings = Object.assign({}, DEFAULT_SETTINGS);
  let collapsed = false;
  let panelEl = null;
  let decorations = [];
  let lastRenderKey = '';
  let current = null;
  let lastAi = null; // { signature, result, model }
  let aiLoading = false;
  let aiError = '';
  let msgSeq = 0;
  let refreshInFlight = false;
  let refreshQueued = false;
  let observerTimer = 0;
  let pollingTimer = 0;
  let dragState = null;
  const PANEL_POS_KEY = 'spire_advisor_panel_pos_v1';

  // ------------------------------------------------------------------ utils
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function fmtDelta(d) {
    const n = Number(d);
    if (!Number.isFinite(n)) return '';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }
  function cardTypeZh(t) { return Engine.CARD_TYPE_ZH[t] || t || ''; }
  function primaryTypeZh(t) { return Engine.TYPE_ZH[t] || t || ''; }
  function costText(c) {
    if (c === 'X') return 'X 费';
    if (c == null) return '';
    return c + ' 费';
  }

  function sendToBackground(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message || '扩展后台无响应'));
          else resolve(response);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  // --------------------------------------------------------------- settings
  function loadSettings() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(DEFAULT_SETTINGS, (items) => {
          settings = Object.assign({}, DEFAULT_SETTINGS, items || {});
          resolve(settings);
        });
      } catch (e) {
        resolve(settings);
      }
    });
  }
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let changed = false;
      for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (changes[k]) { settings[k] = changes[k].newValue; changed = true; }
      }
      if (!changed) return;
      if (!settings.enabled) {
        teardown();
      } else if (current) {
        applyState(current, true);
      } else {
        scheduleRefresh(120);
      }
    });
  } catch (e) { /* ignore */ }

  // ----------------------------------------------------------- main bridge
  function askState() {
    return new Promise((resolve) => {
      const requestId = 'sa-' + Date.now().toString(36) + '-' + (++msgSeq);
      let done = false;
      const finish = (snap) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        if (snap && snap.run) rememberRunSummary(snap.run);
        resolve(snap);
      };
      const onMessage = (ev) => {
        if (ev.source !== window) return;
        const d = ev.data;
        if (!d || d.channel !== CHANNEL || d.dir !== 'from-main' || d.type !== 'state' || d.requestId !== requestId) return;
        finish(d.snapshot || null);
      };
      const timer = setTimeout(() => finish(null), 1500);
      window.addEventListener('message', onMessage);
      try {
        window.postMessage({ channel: CHANNEL, dir: 'to-main', type: 'getState', requestId }, '*');
      } catch (e) {
        finish(null);
      }
    });
  }

  function getOverlay() {
    const overlays = document.querySelectorAll('.sts2-reward-overlay');
    for (const el of overlays) {
      if (el.getClientRects().length > 0) return el;
    }
    return null;
  }

  function computeRewardAiSignature(snapshot, analysis) {
    const r = snapshot.reward || { picks: [] };
    const run = snapshot.run || {};
    return JSON.stringify([
      analysis.method,
      r.pickCount,
      (r.picks || []).map((p) => [p.id, p.uid, p.stageIdx, p.cost, p.effect, p.name]),
      run.hp, run.maxHp, run.floor,
      (run.deck || []).map((c) => c.id).join(','),
      (run.relics || []).map((x) => x.id).join(','),
    ]);
  }

  function computeBattleAiSignature(snapshot, analysis) {
    const b = snapshot.battle || {};
    return JSON.stringify([
      analysis.method,
      b.turn, b.energy, b.maxEnergy, b.hp, b.maxHp, b.block,
      (b.hand || []).map((c) => [c.uid, c.id, c.cost, c.stageIdx]),
      (b.enemies || []).map((e) => [
        e.name, e.hp, e.block,
        e.intent ? [e.intent.type, e.intent.value, e.intent.hits, e.intent.label, e.intent.statusCount] : null,
        e.statuses ? [e.statuses.weak, e.statuses.vuln, e.statuses.str, e.statuses.dex] : null,
      ]),
      b.drawCount, b.discardCount, b.exhaustCount,
      ((snapshot.run && snapshot.run.deck) || []).map((c) => c.id).join(','),
    ]);
  }

  function computeShopAiSignature(snapshot, analysis) {
    const run = snapshot.run || {};
    return JSON.stringify([
      analysis.method,
      analysis.gold,
      (analysis.offers || []).map((o) => [o.index, o.kind, o.shopIndex, o.id, o.price, o.score, o.net]),
      (run.deck || []).map((c) => c.id).join(','),
      (run.relics || []).map((r) => r.id).join(','),
      (run.potions || []).map((p) => p.id).join(','),
    ]);
  }

  function computeBlessingAiSignature(snapshot, analysis) {
    const run = snapshot.run || {};
    return JSON.stringify([
      analysis.method,
      analysis.offers.map((o) => [o.index, o.id, o.net, o.score]),
      (run.relics || []).map((r) => r.id).join(','),
      (run.deck || []).map((c) => c.id).join(','),
      run.hp, run.maxHp, run.gold, run.ascension,
    ]);
  }

  function computeMapAiSignature(snapshot, analysis) {
    const run = snapshot.run || {};
    return JSON.stringify([
      analysis.method,
      analysis.offers.map((o) => [o.index, o.id, o.type, o.net, o.score, (o.next || []).map((n) => n.type)]),
      run.hp, run.maxHp, run.gold, run.floor, run.ascension,
      (run.relics || []).map((r) => r.id).join(','),
      (run.deck || []).map((c) => c.id).join(','),
    ]);
  }

  function computeRuntimeAiSignature(runtime) {
    if (runtime.mode === 'battle') return computeBattleAiSignature(runtime.snapshot, runtime.analysis);
    if (runtime.mode === 'shop') return computeShopAiSignature(runtime.snapshot, runtime.analysis);
    if (runtime.mode === 'blessing') return computeBlessingAiSignature(runtime.snapshot, runtime.analysis);
    if (runtime.mode === 'map') return computeMapAiSignature(runtime.snapshot, runtime.analysis);
    return computeRewardAiSignature(runtime.snapshot, runtime.analysis);
  }

  function computeRewardKey(snapshot, analysis) {
    const r = snapshot.reward || { picks: [] };
    const run = snapshot.run || {};
    return JSON.stringify({
      ids: (r.picks || []).map((c) => [c.id, c.uid, c.cost, c.stageIdx]),
      pickCount: r.pickCount,
      picked: r.pickedIndices,
      run: [run.hp, run.maxHp, run.floor, run.gold, run.deckCount, run.trainerId],
      scores: analysis.picks.map((p) => [p.index, p.score, p.net, p.rank]),
      ai: lastAi ? [lastAi.signature, lastAi.result.summary, lastAi.result.ranking] : null,
      aiLoading,
      aiError,
      hasKey: !!settings.apiKey,
    });
  }

  function computeBattleKey(snapshot, analysis) {
    const b = snapshot.battle || {};
    return JSON.stringify({
      mode: 'battle',
      turn: b.turn,
      energy: b.energy,
      maxEnergy: b.maxEnergy,
      hp: b.hp,
      maxHp: b.maxHp,
      block: b.block,
      hand: (b.hand || []).map((c) => [c.uid, c.id, c.cost, c.stageIdx, c.effect]),
      enemies: (b.enemies || []).map((e) => [e.name, e.hp, e.maxHp, e.block, e.intent, e.statuses]),
      piles: [b.drawCount, b.discardCount, b.exhaustCount],
      scores: analysis.actions.map((a) => [a.index, a.score, a.net, a.rank]),
      ai: lastAi ? [lastAi.signature, lastAi.result.summary, lastAi.result.ranking] : null,
      aiLoading,
      aiError,
      hasKey: !!settings.apiKey,
    });
  }

  function computeShopKey(snapshot, analysis) {
    const run = snapshot.run || {};
    return JSON.stringify({
      mode: 'shop',
      gold: analysis.gold,
      offers: analysis.offers.map((o) => [o.index, o.kind, o.shopIndex, o.id, o.price, o.score, o.net, o.inPlan, o.affordable]),
      plan: (analysis.plan && analysis.plan.indices) || [],
      run: [run.hp, run.maxHp, run.deckCount, run.gold, run.floor],
      ai: lastAi ? [lastAi.signature, lastAi.result.summary, lastAi.result.buy, lastAi.result.ranking] : null,
      aiLoading,
      aiError,
      hasKey: !!settings.apiKey,
    });
  }

  function computeBlessingKey(snapshot, analysis) {
    const run = snapshot.run || {};
    return JSON.stringify({
      mode: 'blessing',
      offers: analysis.offers.map((o) => [o.index, o.id, o.net, o.score, o.rank]),
      bestIndex: analysis.bestIndex,
      run: [run.hp, run.maxHp, run.gold, run.floor, run.deckCount, run.ascension],
      ai: lastAi ? [lastAi.signature, lastAi.result.summary, lastAi.result.ranking] : null,
      aiLoading,
      aiError,
      hasKey: !!settings.apiKey,
    });
  }

  function computeMapKey(snapshot, analysis) {
    const run = snapshot.run || {};
    return JSON.stringify({
      mode: 'map',
      offers: analysis.offers.map((o) => [o.index, o.id, o.type, o.net, o.score, o.rank]),
      bestIndex: analysis.bestIndex,
      run: [run.hp, run.maxHp, run.gold, run.floor, run.deckCount, run.ascension],
      ai: lastAi ? [lastAi.signature, lastAi.result.summary, lastAi.result.ranking] : null,
      aiLoading,
      aiError,
      hasKey: !!settings.apiKey,
    });
  }

  function computeRuntimeKey(runtime) {
    if (runtime.mode === 'battle') return computeBattleKey(runtime.snapshot, runtime.analysis);
    if (runtime.mode === 'shop') return computeShopKey(runtime.snapshot, runtime.analysis);
    if (runtime.mode === 'blessing') return computeBlessingKey(runtime.snapshot, runtime.analysis);
    if (runtime.mode === 'map') return computeMapKey(runtime.snapshot, runtime.analysis);
    return computeRewardKey(runtime.snapshot, runtime.analysis);
  }

  // -------------------------------------------------------------------- DOM
  function ensurePanel() {
    if (panelEl && panelEl.isConnected) return panelEl;
    panelEl = document.createElement('div');
    panelEl.id = 'sa-panel-root';
    document.body.appendChild(panelEl);
    return panelEl;
  }

  function clearDecorations() {
    for (const d of decorations) {
      try {
        d.badge.remove();
        if (d.host && d.classes) {
          for (const cls of d.classes) d.host.classList.remove(cls);
        }
      } catch (e) { /* ignore */ }
    }
    decorations = [];
  }

  function teardown() {
    clearDecorations();
    if (panelEl) {
      panelEl.remove();
      panelEl = null;
    }
    lastRenderKey = '';
    current = null;
    lastAi = null;
    aiError = '';
  }

  function toggleCollapsed() {
    collapsed = !collapsed;
    if (!panelEl) return;
    panelEl.classList.toggle('sa-is-collapsed', collapsed);
    const panel = panelEl.querySelector('.sa-panel');
    if (panel) panel.classList.toggle('sa-collapsed', collapsed);
    const btn = panelEl.querySelector('[data-sa-action="collapse"]');
    if (btn) {
      btn.textContent = collapsed ? '+' : '−';
      btn.setAttribute('aria-label', collapsed ? '展开选牌顾问' : '收起选牌顾问');
    }
  }

  function openOptions() {
    sendToBackground({ type: 'spire-advisor:openOptions' }).catch(() => {});
  }

  function readPanelPositions() {
    try {
      const raw = localStorage.getItem(PANEL_POS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function clampPanelPosition(left, top) {
    const rect = panelEl ? panelEl.getBoundingClientRect() : { width: 300, height: 80 };
    const head = panelEl ? panelEl.querySelector('.sa-head') : null;
    const headH = head ? head.getBoundingClientRect().height : 40;
    const maxLeft = Math.max(4, window.innerWidth - Math.min(rect.width || 300, window.innerWidth - 8) - 4);
    const maxTop = Math.max(4, window.innerHeight - Math.max(44, headH) - 4);
    return {
      left: Math.max(4, Math.min(left, maxLeft)),
      top: Math.max(4, Math.min(top, maxTop)),
    };
  }

  function applySavedPanelPosition(mode) {
    if (!panelEl) return;
    panelEl.style.left = '';
    panelEl.style.top = '';
    panelEl.style.right = '';
    panelEl.style.bottom = '';
    if (!mode) return;
    const all = readPanelPositions();
    const pos = all[mode];
    if (pos && Number.isFinite(Number(pos.left)) && Number.isFinite(Number(pos.top))) {
      const c = clampPanelPosition(Number(pos.left), Number(pos.top));
      panelEl.style.left = c.left + 'px';
      panelEl.style.top = c.top + 'px';
      panelEl.style.right = 'auto';
      panelEl.style.bottom = 'auto';
    }
  }

  function savePanelPosition(mode, left, top) {
    try {
      const all = readPanelPositions();
      all[mode] = { left: Math.round(left), top: Math.round(top) };
      localStorage.setItem(PANEL_POS_KEY, JSON.stringify(all));
    } catch (e) { /* ignore */ }
  }

  function attachDragHandler() {
    if (!panelEl) return;
    const head = panelEl.querySelector('.sa-head');
    if (!head || head.dataset.saDragBound === '1') return;
    head.dataset.saDragBound = '1';
    head.style.cursor = 'grab';
    head.title = '按住标题栏拖动，可移动面板位置';
    head.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      if (ev.target && ev.target.closest && ev.target.closest('button')) return;
      if (!panelEl) return;
      const rect = panelEl.getBoundingClientRect();
      const startX = ev.clientX;
      const startY = ev.clientY;
      const startLeft = rect.left;
      const startTop = rect.top;
      const mode = (current && current.mode) || panelEl.dataset.panelMode || 'reward';
      dragState = { mode, pointerId: ev.pointerId };
      try { head.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      ev.preventDefault();
      const onMove = (e) => {
        if (!panelEl || !dragState || e.pointerId !== dragState.pointerId) return;
        const c = clampPanelPosition(startLeft + e.clientX - startX, startTop + e.clientY - startY);
        panelEl.style.left = c.left + 'px';
        panelEl.style.top = c.top + 'px';
        panelEl.style.right = 'auto';
        panelEl.style.bottom = 'auto';
      };
      const onUp = (e) => {
        if (!dragState || e.pointerId !== dragState.pointerId) return;
        try { head.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        if (panelEl) {
          const r = panelEl.getBoundingClientRect();
          savePanelPosition(dragState.mode, r.left, r.top);
        }
        dragState = null;
      };
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onUp, true);
    });
  }

  function attachPanelEvents() {
    if (!panelEl) return;
    const aiBtn = panelEl.querySelector('[data-sa-action="ai"]');
    if (aiBtn) aiBtn.addEventListener('click', onAiClick);
    const setBtn = panelEl.querySelector('[data-sa-action="settings"]');
    if (setBtn) setBtn.addEventListener('click', openOptions);
    const colBtn = panelEl.querySelector('[data-sa-action="collapse"]');
    if (colBtn) colBtn.addEventListener('click', toggleCollapsed);
    panelEl.classList.toggle('sa-is-collapsed', collapsed);
    const mode = (current && current.mode) || panelEl.dataset.panelMode || 'reward';
    panelEl.dataset.panelMode = mode;
    applySavedPanelPosition(mode);
    attachDragHandler();
  }

  function showWaiting() {
    clearDecorations();
    current = null;
    ensurePanel();
    if (panelEl.dataset.mode === 'waiting') return;
    panelEl.classList.remove('sa-mode-battle');
    panelEl.dataset.mode = 'waiting';
    panelEl.dataset.panelMode = 'reward';
    panelEl.innerHTML =
      '<div class="sa-panel' + (collapsed ? ' sa-collapsed' : '') + '">' +
        '<div class="sa-head">' +
          '<div class="sa-title"><span class="sa-orb"></span>选牌顾问</div>' +
          '<button class="sa-collapse" type="button" data-sa-action="collapse" aria-label="收起选牌顾问">' + (collapsed ? '+' : '−') + '</button>' +
        '</div>' +
        '<div class="sa-body">' +
          '<div class="sa-waiting"><span class="sa-spinner"></span>正在读取牌组与候选牌…</div>' +
          '<div class="sa-hint">若一直显示此提示，请稍等片刻或切换一下界面；游戏数据通常在选牌界面出现后立即保存。</div>' +
        '</div>' +
      '</div>';
    attachPanelEvents();
    lastRenderKey = 'waiting';
  }

  function renderAll(runtime) {
    const overlay = runtime.overlay;
    const snapshot = runtime.snapshot;
    const analysis = runtime.analysis;
    const run = snapshot.run;

    clearDecorations();
    ensurePanel();
    panelEl.classList.remove('sa-mode-battle');
    panelEl.dataset.mode = 'ready';

    const aiByIndex = new Map();
    if (lastAi) {
      for (const r of lastAi.result.ranking) aiByIndex.set(r.index, r);
    }
    const aiBest = lastAi ? bestAiIndex(lastAi.result) : null;
    const skip = analysis.skip || null;
    const skipRecommended = !!(skip && skip.recommended);
    const localBestIndex = skipRecommended ? -999 : analysis.bestIndex;

    // ---- badges on the game's reward cards
    for (const p of analysis.picks) {
      const btn = overlay.querySelector('button[data-pick-reward="' + p.index + '"]');
      if (!btn) continue;
      const slot = btn.closest('.sts2-reward-card-slot') || btn.parentElement;
      if (!slot) continue;
      const ai = aiByIndex.get(p.index);
      const best = ai ? (aiBest === p.index) : (p.index === localBestIndex);
      const badge = document.createElement('div');
      badge.className = 'sa-slot-badge' + (best ? ' is-best' : '') + (ai ? ' has-ai' : '');
      if (ai) {
        badge.textContent = 'AI #' + ai.rank + (ai.winRateDelta != null ? ' · ' + fmtDelta(ai.winRateDelta) : '');
      } else {
        badge.textContent = (p.index === localBestIndex ? '★ ' : '') + '#' + p.rank + ' · ' + p.score + '分';
      }
      slot.classList.add('sa-has-badge');
      if (best) slot.classList.add('sa-best-slot');
      slot.appendChild(badge);
      decorations.push({ badge, host: slot, classes: ['sa-has-badge', 'sa-best-slot'] });
    }
    const skipBtn = document.getElementById('btn-skip-reward');
    if (skipBtn && skipRecommended) {
      const skipBadge = document.createElement('div');
      skipBadge.className = 'sa-slot-badge is-best sa-skip-badge';
      skipBadge.textContent = lastAi ? '本地建议：跳过' : '★ 建议跳过';
      skipBtn.classList.add('sa-has-skip-badge');
      skipBtn.appendChild(skipBadge);
      decorations.push({ badge: skipBadge, host: skipBtn, classes: ['sa-has-skip-badge'] });
    }

    // ---- panel
    const items = analysis.picks.slice().sort((a, b) => {
      const ar = aiByIndex.get(a.index);
      const br = aiByIndex.get(b.index);
      if (ar && br) return (ar.rank != null ? ar.rank : 99) - (br.rank != null ? br.rank : 99);
      if (ar) return -1;
      if (br) return 1;
      return a.rank - b.rank;
    });

    const metaBits = [];
    metaBits.push('HP <b>' + escapeHtml(run.hp) + '/' + escapeHtml(run.maxHp) + '</b>');
    metaBits.push('牌组 <b>' + escapeHtml(run.deckCount) + '</b> 张');
    metaBits.push('进度 <b>' + escapeHtml(run.floor) + '</b>');
    if (run.gold != null) metaBits.push('金币 <b>' + escapeHtml(run.gold) + '</b>');
    if (run.ascension) metaBits.push('A' + escapeHtml(run.ascension));
    if (run.trainerName || run.trainerId) metaBits.push(escapeHtml(run.trainerName || run.trainerId));

    let cardsHtml = '';
    for (const p of items) {
      const card = p.card;
      const ai = aiByIndex.get(p.index);
      const isTop = ai ? ai.rank === 1 : p.index === localBestIndex;
      const rankText = ai ? '#' + ai.rank : '#' + p.rank;
      const typeBits = [cardTypeZh(card.cardType), primaryTypeZh(card.primaryType)].filter(Boolean).join(' · ');
      const secondary = [];
      if (COLOR_ZH[card.color]) secondary.push(COLOR_ZH[card.color]);
      if (card.stageCount > 1) secondary.push('阶段 ' + card.stage + '/' + card.stageCount);
      if (card.cost === 0) secondary.push('0费');
      const width = Math.max(4, Math.min(100, Number(p.score) || 4));
      const synLabels = (p.synergyTags || []).slice(0, 4)
        .map((tag) => (Engine.SYNERGY_LABELS && Engine.SYNERGY_LABELS[tag]) || tag);
      const synLine = synLabels.length
        ? '<div class="sa-syn-tags">机制标签：' + escapeHtml(synLabels.join(' · ')) + '</div>'
        : '';

      cardsHtml +=
        '<div class="sa-card' + (isTop ? ' is-top' : '') + '">' +
          '<div class="sa-card-head">' +
            '<span class="sa-rank">' + escapeHtml(rankText) + '</span>' +
            '<span class="sa-name">' + escapeHtml(card.name) + '</span>' +
            (card.cost != null ? '<span class="sa-cost">' + escapeHtml(costText(card.cost)) + '</span>' : '') +
            '<span class="sa-type">' + escapeHtml(typeBits) + (secondary.length ? ' · ' + escapeHtml(secondary.join(' · ')) : '') + '</span>' +
          '</div>' +
          '<div class="sa-bar"><i style="width:' + width + '%"></i></div>' +
          '<div class="sa-score">本地评分 <b>' + escapeHtml(p.score) + '</b> · 启发式影响分 <b>' + escapeHtml(fmtDelta(p.deltaWin)) + '</b>' +
            (ai && ai.rank !== p.rank ? ' · 本地 #' + escapeHtml(p.rank) : '') +
          '</div>' +
          (ai
            ? '<div class="sa-ai-line">' + escapeHtml(
                'AI 排名 #' + ai.rank +
                (ai.winRateDelta != null ? ' · AI 启发式影响分 ' + fmtDelta(ai.winRateDelta) : '') +
                (ai.confidence ? ' · 置信度 ' + ai.confidence : '')
              ) + '</div>'
            : '') +
          (ai && ai.reason
            ? '<p class="sa-reason">' + escapeHtml(ai.reason) + '</p>'
            : '') +
          '<p class="sa-reason">' + escapeHtml((ai && ai.reason ? '本地：' : '') + p.reasons.slice(0, 4).join('；')) + '</p>' +
          synLine +
        '</div>';
    }

    let extraHtml = '';
    let skipHtml = '';
    if (skip) {
      const skipWidth = Math.max(4, Math.min(100, Number(skip.score) || 4));
      skipHtml =
        '<div class="sa-skip' + (skip.recommended ? ' is-top' : '') + '">' +
          '<div class="sa-card-head">' +
            '<span class="sa-rank">' + (skip.recommended ? '★ 首选' : '可选') + '</span>' +
            '<span class="sa-name">跳过奖励</span>' +
            '<span class="sa-type">不拿牌 · 保持牌组精简</span>' +
          '</div>' +
          '<div class="sa-bar"><i style="width:' + skipWidth + '%"></i></div>' +
          '<div class="sa-score">本地评分 <b>' + escapeHtml(skip.score) + '</b> · 跳过线 ' + escapeHtml(skip.threshold) + '</div>' +
          '<p class="sa-reason">' + escapeHtml(skip.reasons.join('；')) + '</p>' +
        '</div>';
    }
    if (lastAi && lastAi.result.summary) {
      extraHtml += '<div class="sa-ai-summary">AI 结论：' + escapeHtml(lastAi.result.summary) + '</div>';
    }
    if (aiError) {
      extraHtml += '<div class="sa-error">' + escapeHtml(aiError) + '</div>';
    }
    if (!aiLoading && !lastAi && !aiError) {
      extraHtml += settings.apiKey
        ? '<div class="sa-hint">点击「AI 深度分析」，让已配置的模型结合牌组与遗物给出解释。</div>'
        : '<div class="sa-hint">未配置 AI Key，当前只显示本地评分；点击「设置」可接入 OpenAI 兼容接口的大模型。</div>';
    }

    const chips = '<span class="sa-chip">本地启发式</span>' +
      (lastAi ? '<span class="sa-chip is-ai">AI ' + escapeHtml(lastAi.model || '') + '</span>' : '');
    const deckDiagnosis = analysis.deckDiagnosis;
    const deckPlanHtml = deckDiagnosis && deckDiagnosis.summary
      ? '<div class="sa-deck-plan"><b>牌组诊断</b> ' + escapeHtml(deckDiagnosis.summary) + '</div>'
      : '';

    const aiBtnLabel = aiLoading
      ? 'AI 分析中…'
      : (!settings.apiKey ? '配置 AI Key' : (lastAi ? '重新分析' : 'AI 深度分析'));

    panelEl.innerHTML =
      '<div class="sa-panel' + (collapsed ? ' sa-collapsed' : '') + '">' +
        '<div class="sa-head">' +
          '<div class="sa-title"><span class="sa-orb"></span>选牌顾问' + chips + '</div>' +
          '<button class="sa-collapse" type="button" data-sa-action="collapse" aria-label="' + (collapsed ? '展开选牌顾问' : '收起选牌顾问') + '">' + (collapsed ? '+' : '−') + '</button>' +
        '</div>' +
        '<div class="sa-body">' +
          '<div class="sa-meta">' + metaBits.join(' · ') + '</div>' +
          deckPlanHtml +
          '<div class="sa-disclaimer">' + escapeHtml(analysis.disclaimer || '本地启发式估值，并非精确胜率。') + '</div>' +
          skipHtml +
          cardsHtml +
          '<div class="sa-footer">' +
            '<button class="sa-btn" type="button" data-sa-action="settings">设置</button>' +
            '<button class="sa-btn sa-btn-primary" type="button" data-sa-action="ai"' + (aiLoading ? ' disabled' : '') + '>' + escapeHtml(aiBtnLabel) + '</button>' +
          '</div>' +
          extraHtml +
        '</div>' +
      '</div>';
    attachPanelEvents();
  }

  function findHandCardEl(uid) {
    if (!uid) return null;
    const cards = document.querySelectorAll('.hand-row .poke-card');
    for (const el of cards) {
      if (el.dataset && el.dataset.cardUid === uid) return el;
    }
    return null;
  }

  function intentExtraText(it) {
    if (!it) return '';
    const bits = [];
    if (it.block && it.type !== 'def' && Number(it.block) !== Number(it.value)) bits.push('格挡 ' + it.block);
    if (it.allyBlock) bits.push('全队格挡 ' + it.allyBlock);
    if (it.heal) bits.push('回复 ' + it.heal);
    if (it.bv) bits.push('力量 +' + it.bv);
    if (it.str && it.str !== it.bv) bits.push('力量 +' + it.str);
    if (it.allyStr) bits.push('全队力量 +' + it.allyStr);
    if (it.thorns) bits.push('尖刺 +' + it.thorns);
    if (it.artifact) bits.push('能力 +' + it.artifact);
    if (it.addStatus) bits.push('塞 ' + (it.statusCount || 1) + ' 张状态牌/球');
    if (it.debuff) bits.push((it.debuff.name || '减益') + (it.debuff.value ? ' +' + it.debuff.value : ''));
    for (const d of (it.debuffs || []).slice(0, 4)) if (d && d.name) bits.push(d.name + (d.value ? ' +' + d.value : ''));
    if (it.breakPlayerBlock) bits.push('打破格挡');
    return bits.length ? '（' + bits.join('，') + '）' : '';
  }

  function intentText(it) {
    if (!it) return '';
    const label = it.label || it.name || '';
    let s;
    if (it.type === 'atk') {
      const hits = it.hits > 1 ? ' ×' + it.hits : '';
      s = (label || '攻击') + ' ' + it.value + hits;
    } else if (it.type === 'def') {
      s = (label || '防御') + (it.value ? ' ' + it.value : '');
    } else if (it.type === 'debuff') {
      s = label || '减益';
      if (it.statusCount > 0) s += '（塞 ' + it.statusCount + ' 张状态牌/球）';
    } else if (it.type === 'buff') {
      s = label || '强化';
    } else if (it.type === 'heal') {
      s = (label || '回复') + (it.value ? ' ' + it.value : '');
    } else {
      s = label || it.type || '';
    }
    const extra = intentExtraText(it);
    if (extra && !(it.type === 'debuff' && it.statusCount > 0)) s += extra;
    else if (extra && it.type !== 'debuff') s += extra;
    return s;
  }

  function renderBattleAll(runtime) {
    const snapshot = runtime.snapshot;
    const analysis = runtime.analysis;
    const b = snapshot.battle;

    clearDecorations();
    ensurePanel();
    panelEl.classList.add('sa-mode-battle');
    panelEl.dataset.mode = 'ready';

    const aiByIndex = new Map();
    if (lastAi) {
      for (const r of lastAi.result.ranking) aiByIndex.set(r.index, r);
    }
    const aiBest = lastAi ? bestAiIndex(lastAi.result) : null;

    // ---- badges directly on the hand cards
    for (const a of analysis.actions) {
      if (a.index < 0) continue;
      const el = findHandCardEl(a.uid);
      if (!el) continue;
      const ai = aiByIndex.get(a.index);
      const best = ai ? (aiBest === a.index) : (a.index === analysis.bestIndex);
      const badge = document.createElement('div');
      badge.className = 'sa-slot-badge' + (best ? ' is-best' : '') + (ai ? ' has-ai' : '');
      if (ai) {
        badge.textContent = 'AI #' + ai.rank + (ai.winRateDelta != null ? ' · ' + fmtDelta(ai.winRateDelta) : '');
      } else if (a.inPlan) {
        badge.textContent = (a.planStep === 1 ? '★ ' : '') + '第' + a.planStep + '张 · ' + a.score + '分';
      } else {
        badge.textContent = '备选 · ' + a.score + '分';
      }
      el.classList.add('sa-has-hand-badge');
      if (best) el.classList.add('sa-best-hand');
      el.appendChild(badge);
      decorations.push({ badge, host: el, classes: ['sa-has-hand-badge', 'sa-best-hand'] });
    }

    const items = analysis.actions.slice().sort((a, c) => {
      const ar = aiByIndex.get(a.index);
      const cr = aiByIndex.get(c.index);
      if (ar && cr) return (ar.rank != null ? ar.rank : 99) - (cr.rank != null ? cr.rank : 99);
      if (ar) return -1;
      if (cr) return 1;
      return a.rank - c.rank;
    });

    const totalIncoming = Number(analysis.incoming) || 0;
    const unblocked = Number(analysis.unblocked) || 0;
    const metaBits = [];
    metaBits.push('回合 <b>' + escapeHtml(b.turn) + '</b>');
    metaBits.push('能量 <b>' + escapeHtml(b.energy) + '/' + escapeHtml(b.maxEnergy) + '</b>');
    metaBits.push('HP <b>' + escapeHtml(b.hp) + '/' + escapeHtml(b.maxHp) + '</b>');
    metaBits.push('格挡 <b>' + escapeHtml(b.block) + '</b>');
    metaBits.push('抽牌堆 <b>' + escapeHtml(b.drawCount) + '</b>');
    metaBits.push('弃牌堆 <b>' + escapeHtml(b.discardCount) + '</b>');
    if (b.exhaustCount) metaBits.push('消耗 <b>' + escapeHtml(b.exhaustCount) + '</b>');

    const aliveEnemies = (b.enemies || []).filter((e) => e.hp > 0);
    let enemiesHtml = '';
    if (aliveEnemies.length) {
      const chips = aliveEnemies.map((e) => {
        const statusBits = [];
        if (e.block) statusBits.push('格挡' + e.block);
        if (e.statuses && e.statuses.weak) statusBits.push('虚弱' + e.statuses.weak);
        if (e.statuses && e.statuses.vuln) statusBits.push('易伤' + e.statuses.vuln);
        const phase2 = !e.phase2Triggered && Array.isArray(e.phase2Intents) && e.phase2Intents.length
          ? ' · 半血觉醒（≤' + Math.ceil((Number(e.maxHp) || 0) * 0.5) + '）：' + intentText(e.phase2Intents[0])
            + (e.phase2Spec && e.phase2Spec.heal ? '，回复 ' + e.phase2Spec.heal : '')
          : '';
        return '<span class="sa-enemy-chip"><b>' + escapeHtml(e.name) + '</b> ' +
          escapeHtml(e.hp) + '/' + escapeHtml(e.maxHp) +
          (statusBits.length ? ' · ' + escapeHtml(statusBits.join(' ')) : '') +
          (e.intent ? ' · 意图：' + escapeHtml(intentText(e.intent)) : '') +
          escapeHtml(phase2) +
          '</span>';
      }).join('');
      enemiesHtml = '<div class="sa-enemies">' + chips + '</div>';
    }
    let incomingText = '';
    if (totalIncoming > 0) {
      incomingText = '敌方本回合预计造成 ' + totalIncoming + ' 点伤害' +
        (unblocked > 0 ? '，现有格挡后仍会损失约 ' + unblocked + ' 点 HP' : '，现有格挡可完全抵挡');
    } else if (aliveEnemies.length) {
      incomingText = '敌方本回合没有直接攻击意图';
    }
    const incomingHtml = incomingText
      ? '<div class="sa-incoming' + (unblocked > 0 ? ' is-danger' : '') + '">' + escapeHtml(incomingText) + '</div>'
      : '';
    const planSummaryHtml = analysis.summary
      ? '<div class="sa-plan-summary">' + escapeHtml(analysis.summary) + '</div>'
      : '';
    const potionHtml = (analysis.potionAdvice && analysis.potionAdvice.length)
      ? '<div class="sa-hint">药水建议（需手动使用）：' +
          analysis.potionAdvice.map((p) => escapeHtml(p.name) + ' — ' + escapeHtml(p.reasons.join('，'))).join('；') +
        '</div>'
      : '';

    let cardsHtml = '';
    for (const a of items) {
      const card = a.card;
      const ai = aiByIndex.get(a.index);
      const isTop = ai ? ai.rank === 1 : (a.index === analysis.bestIndex);
      const isEndTurn = a.index < 0;
      const rankText = ai ? '#' + ai.rank
        : (isEndTurn ? (a.inPlan ? '推荐' : '可选')
          : (a.inPlan ? '第' + a.planStep + '张' : '备选'));
      const typeBits = isEndTurn
        ? '本回合不再出牌'
        : [cardTypeZh(card.cardType), primaryTypeZh(card.primaryType)].filter(Boolean).join(' · ');
      const width = Math.max(4, Math.min(100, Number(a.score) || 4));
      const targetBit = !isEndTurn && a.targetName ? ' · 目标：' + a.targetName : '';
      const playableBit = !isEndTurn && !a.playable ? ' · 当前不可用' : '';
      const localReasons = a.reasons.slice(0, 3).join('；');

      cardsHtml +=
        '<div class="sa-card' + (isTop ? ' is-top' : '') + (!isEndTurn && !a.playable ? ' is-unplayable' : '') + '">' +
          '<div class="sa-card-head">' +
            '<span class="sa-rank">' + escapeHtml(rankText) + '</span>' +
            '<span class="sa-name">' + escapeHtml(card.name) + '</span>' +
            (card.cost != null ? '<span class="sa-cost">' + escapeHtml(costText(card.cost)) + '</span>' : '') +
            '<span class="sa-type">' + escapeHtml(typeBits + targetBit + playableBit) + '</span>' +
          '</div>' +
          '<div class="sa-bar"><i style="width:' + width + '%"></i></div>' +
          '<div class="sa-score">本地评分 <b>' + escapeHtml(a.score) + '</b> · 启发式影响分 <b>' + escapeHtml(fmtDelta(a.deltaWin)) + '</b>' +
            (ai && ai.rank !== a.rank ? ' · 本地 #' + escapeHtml(a.rank) : '') +
          '</div>' +
          (ai
            ? '<div class="sa-ai-line">' + escapeHtml(
                'AI 排名 #' + ai.rank +
                (ai.winRateDelta != null ? ' · 启发式影响分 ' + fmtDelta(ai.winRateDelta) : '') +
                (ai.confidence ? ' · 置信度 ' + ai.confidence : '')
              ) + '</div>'
            : '') +
          (ai && ai.reason
            ? '<p class="sa-reason">' + escapeHtml(ai.reason) + '</p>'
            : '') +
          '<p class="sa-reason">' + escapeHtml((ai && ai.reason ? '本地：' : '') + localReasons) + '</p>' +
        '</div>';
    }

    let extraHtml = '';
    if (lastAi && lastAi.result.summary) {
      extraHtml += '<div class="sa-ai-summary">AI 结论：' + escapeHtml(lastAi.result.summary) + '</div>';
    }
    if (aiError) {
      extraHtml += '<div class="sa-error">' + escapeHtml(aiError) + '</div>';
    }
    if (!aiLoading && !lastAi && !aiError) {
      extraHtml += settings.apiKey
        ? '<div class="sa-hint">点击「AI 分析手牌」，让模型结合敌方意图、能量与牌堆给出建议。</div>'
        : '<div class="sa-hint">未配置 AI Key，当前只显示本地出牌建议；点击「设置」可接入大模型。</div>';
    }

    const chips = '<span class="sa-chip">本地启发式</span>' +
      (lastAi ? '<span class="sa-chip is-ai">AI ' + escapeHtml(lastAi.model || '') + '</span>' : '');
    const aiBtnLabel = aiLoading
      ? 'AI 分析中…'
      : (!settings.apiKey ? '配置 AI Key' : (lastAi ? '重新分析' : 'AI 分析手牌'));

    panelEl.innerHTML =
      '<div class="sa-panel' + (collapsed ? ' sa-collapsed' : '') + '">' +
        '<div class="sa-head">' +
          '<div class="sa-title"><span class="sa-orb"></span>出牌顾问' + chips + '</div>' +
          '<button class="sa-collapse" type="button" data-sa-action="collapse" aria-label="' + (collapsed ? '展开出牌顾问' : '收起出牌顾问') + '">' + (collapsed ? '+' : '−') + '</button>' +
        '</div>' +
        '<div class="sa-body">' +
          '<div class="sa-meta">' + metaBits.join(' · ') + '</div>' +
          enemiesHtml +
          incomingHtml +
          potionHtml +
          planSummaryHtml +
          '<div class="sa-disclaimer">' + escapeHtml(analysis.disclaimer || '战斗估值是启发式的，并非精确胜率。') + '</div>' +
          cardsHtml +
          '<div class="sa-footer">' +
            '<button class="sa-btn" type="button" data-sa-action="settings">设置</button>' +
            '<button class="sa-btn sa-btn-primary" type="button" data-sa-action="ai"' + (aiLoading ? ' disabled' : '') + '>' + escapeHtml(aiBtnLabel) + '</button>' +
          '</div>' +
          extraHtml +
        '</div>' +
      '</div>';
    attachPanelEvents();
  }

  function isShopUiPresent() {
    return !!document.querySelector('[data-buy-card], [data-buy-relic], [data-buy-potion], #shop-open-counter, #shop-back-room');
  }

  function findShopItemEl(kind, shopIndex) {
    try {
      return document.querySelector('[data-buy-' + kind + '="' + shopIndex + '"]');
    } catch (e) {
      return null;
    }
  }

  function getShopPlanInfo(runtime) {
    const analysis = runtime.analysis;
    const aiPlan = !!(lastAi && lastAi.result && lastAi.result.buyProvided);
    const buySet = aiPlan
      ? new Set(lastAi.result.buy || [])
      : new Set((analysis.plan && analysis.plan.indices) || []);
    const offers = analysis.offers.filter((o) => buySet.has(o.index));
    const total = offers.reduce((s, o) => s + o.price, 0);
    return {
      source: aiPlan ? 'ai' : 'local',
      offers,
      total,
      remaining: Math.max(0, analysis.gold - total),
    };
  }

  function renderShopAll(runtime) {
    const snapshot = runtime.snapshot;
    const analysis = runtime.analysis;
    const run = snapshot.run || {};

    clearDecorations();
    ensurePanel();
    panelEl.classList.remove('sa-mode-battle');
    panelEl.dataset.mode = 'ready';

    const aiByIndex = new Map();
    if (lastAi) {
      for (const r of lastAi.result.ranking) aiByIndex.set(r.index, r);
    }
    const planInfo = getShopPlanInfo(runtime);
    const planSet = new Set(planInfo.offers.map((o) => o.index));
    const localRankByIndex = new Map(analysis.offers.map((o, i) => [o.index, i + 1]));

    // ---- badges on the shop item wrappers
    for (const offer of planInfo.offers) {
      const el = findShopItemEl(offer.kind, offer.shopIndex);
      if (!el) continue;
      const badge = document.createElement('div');
      badge.className = 'sa-slot-badge is-best' + (planInfo.source === 'ai' ? ' has-ai' : '');
      badge.textContent = planInfo.source === 'ai' ? '★ AI 推荐购买' : '★ 推荐购买';
      el.classList.add('sa-has-shop-badge', 'sa-best-shop');
      el.appendChild(badge);
      decorations.push({ badge, host: el, classes: ['sa-has-shop-badge', 'sa-best-shop'] });
    }

    // ---- sort offers: AI rank if available, otherwise plan/affordable/price-score
    const items = analysis.offers.slice().sort((a, c) => {
      const ar = aiByIndex.get(a.index);
      const cr = aiByIndex.get(c.index);
      if (lastAi) {
        if (ar && cr) return (ar.rank != null ? ar.rank : 99) - (cr.rank != null ? cr.rank : 99);
        if (ar) return -1;
        if (cr) return 1;
      }
      const ga = a.inPlan ? 0 : a.affordable ? 1 : 2;
      const gb = c.inPlan ? 0 : c.affordable ? 1 : 2;
      if (ga !== gb) return ga - gb;
      return c.score - a.score || a.price - c.price;
    });

    let topPlanIndex = null;
    if (planInfo.offers.length) {
      const sortedPlan = planInfo.offers.slice().sort((a, c) => {
        if (planInfo.source === 'ai') {
          const ar = aiByIndex.get(a.index);
          const cr = aiByIndex.get(c.index);
          return (ar && ar.rank != null ? ar.rank : 99) - (cr && cr.rank != null ? cr.rank : 99);
        }
        return c.score - a.score;
      });
      topPlanIndex = sortedPlan[0].index;
    }

    const metaBits = [];
    metaBits.push('金币 <b>' + escapeHtml(analysis.gold) + '</b>');
    metaBits.push('HP <b>' + escapeHtml(run.hp) + '/' + escapeHtml(run.maxHp) + '</b>');
    metaBits.push('牌组 <b>' + escapeHtml(run.deckCount) + '</b> 张');
    if (run.floor) metaBits.push('进度 <b>' + escapeHtml(run.floor) + '</b>');
    if (run.potionSlots) metaBits.push('药水 <b>' + escapeHtml(run.potionCount) + '/' + escapeHtml(run.potionSlots) + '</b>');
    if (run.trainerName || run.trainerId) metaBits.push(escapeHtml(run.trainerName || run.trainerId));

    let planSummary;
    if (planInfo.source === 'ai') {
      const names = planInfo.offers.map((o) => o.name + '(' + o.price + '金)').join(' + ');
      planSummary = 'AI 建议购买：' + (names || '暂不购买（保留金币）') +
        (planInfo.offers.length ? '，共 ' + planInfo.total + ' 金，剩余 ' + planInfo.remaining + ' 金' : '');
    } else {
      planSummary = analysis.summary;
    }

    let cardsHtml = '';
    for (const o of items) {
      const ai = aiByIndex.get(o.index);
      const localRank = localRankByIndex.get(o.index);
      const isTop = planSet.has(o.index) && o.index === topPlanIndex;
      const rankText = ai ? '#' + ai.rank : '#' + localRank;
      const kindLabel = o.kind === 'card' ? '卡牌' : o.kind === 'relic' ? '遗物' : '药水';
      const typeParts = [kindLabel, o.meta, !o.affordable ? '金币不足' : ''].filter(Boolean).join(' · ');
      const width = Math.max(4, Math.min(100, Number(o.score) || 4));
      const planTag = planSet.has(o.index)
        ? '<span class="sa-plan-tag' + (planInfo.source === 'ai' ? ' is-ai' : '') + '">' +
          (planInfo.source === 'ai' ? 'AI 推荐购买' : '预算内推荐') + '</span>'
        : '';
      const reasons = o.reasons.slice(0, 3).join('；');

      cardsHtml +=
        '<div class="sa-card' + (isTop ? ' is-top' : '') + (!o.affordable ? ' is-unplayable' : '') + '">' +
          '<div class="sa-card-head">' +
            '<span class="sa-rank">' + escapeHtml(rankText) + '</span>' +
            '<span class="sa-name">' + escapeHtml(o.name) + '</span>' +
            '<span class="sa-cost">' + escapeHtml(o.price) + ' 金</span>' +
            planTag +
            '<span class="sa-type">' + escapeHtml(typeParts) + '</span>' +
          '</div>' +
          '<div class="sa-bar"><i style="width:' + width + '%"></i></div>' +
          '<div class="sa-score">本地评分 <b>' + escapeHtml(o.score) + '</b> · 启发式影响分 <b>' + escapeHtml(fmtDelta(o.deltaWin)) + '</b>' +
            (ai && ai.rank !== localRank ? ' · 本地 #' + escapeHtml(localRank) : '') +
          '</div>' +
          (ai
            ? '<div class="sa-ai-line">' + escapeHtml(
                'AI 排名 #' + ai.rank +
                (ai.winRateDelta != null ? ' · 启发式影响分 ' + fmtDelta(ai.winRateDelta) : '') +
                (ai.confidence ? ' · 置信度 ' + ai.confidence : '')
              ) + '</div>'
            : '') +
          (ai && ai.reason
            ? '<p class="sa-reason">' + escapeHtml(ai.reason) + '</p>'
            : '') +
          '<p class="sa-reason">' + escapeHtml((ai && ai.reason ? '本地：' : '') + reasons) + '</p>' +
        '</div>';
    }

    let extraHtml = '';
    if (lastAi && lastAi.result.summary) {
      extraHtml += '<div class="sa-ai-summary">AI 结论：' + escapeHtml(lastAi.result.summary) + '</div>';
    }
    if (aiError) {
      extraHtml += '<div class="sa-error">' + escapeHtml(aiError) + '</div>';
    }
    if (!aiLoading && !lastAi && !aiError) {
      extraHtml += settings.apiKey
        ? '<div class="sa-hint">点击「AI 分析商店」，让模型按当前金币预算给出采购方案。</div>'
        : '<div class="sa-hint">未配置 AI Key，当前只显示本地商店评分与预算组合；点击「设置」可接入大模型。</div>';
    }

    const chips = '<span class="sa-chip">本地启发式</span>' +
      (lastAi ? '<span class="sa-chip is-ai">AI ' + escapeHtml(lastAi.model || '') + '</span>' : '');
    const aiBtnLabel = aiLoading
      ? 'AI 分析中…'
      : (!settings.apiKey ? '配置 AI Key' : (lastAi ? '重新分析' : 'AI 分析商店'));

    panelEl.innerHTML =
      '<div class="sa-panel' + (collapsed ? ' sa-collapsed' : '') + '">' +
        '<div class="sa-head">' +
          '<div class="sa-title"><span class="sa-orb"></span>商店顾问' + chips + '</div>' +
          '<button class="sa-collapse" type="button" data-sa-action="collapse" aria-label="' + (collapsed ? '展开商店顾问' : '收起商店顾问') + '">' + (collapsed ? '+' : '−') + '</button>' +
        '</div>' +
        '<div class="sa-body">' +
          '<div class="sa-meta">' + metaBits.join(' · ') + '</div>' +
          '<div class="sa-plan-summary">' + escapeHtml(planSummary) + '</div>' +
          '<div class="sa-disclaimer">' + escapeHtml(analysis.disclaimer || '商店估值是启发式的，并非精确胜率。') + '</div>' +
          cardsHtml +
          '<div class="sa-footer">' +
            '<button class="sa-btn" type="button" data-sa-action="settings">设置</button>' +
            '<button class="sa-btn sa-btn-primary" type="button" data-sa-action="ai"' + (aiLoading ? ' disabled' : '') + '>' + escapeHtml(aiBtnLabel) + '</button>' +
          '</div>' +
          extraHtml +
        '</div>' +
      '</div>';
    attachPanelEvents();
  }

  function isBlessingUiPresent() {
    return !!document.querySelector('.blessing-choice-btn[data-blessing-choice], #btn-blessing-skip');
  }

  function findBlessingEl(offer) {
    if (!offer) return null;
    if (offer.index < 0) return document.getElementById('btn-blessing-skip');
    try {
      return document.querySelector('[data-blessing-choice="' + offer.id + '"]')
        || document.querySelectorAll('.blessing-choice-btn')[offer.index] || null;
    } catch (e) {
      return document.querySelectorAll('.blessing-choice-btn')[offer.index] || null;
    }
  }

  function getBlessingTopOffer(runtime) {
    const offers = runtime.analysis.offers;
    if (lastAi) {
      const ranked = lastAi.result.ranking.slice().sort((a, b) =>
        (a.rank != null ? a.rank : 99) - (b.rank != null ? b.rank : 99));
      if (ranked.length) {
        const found = offers.find((o) => o.index === ranked[0].index);
        if (found) return found;
      }
    }
    return offers.find((o) => o.index === runtime.analysis.bestIndex) || null;
  }

  function renderBlessingAll(runtime) {
    const snapshot = runtime.snapshot;
    const analysis = runtime.analysis;
    const run = snapshot.run || {};
    const blessing = snapshot.blessing || {};

    clearDecorations();
    ensurePanel();
    panelEl.classList.remove('sa-mode-battle');
    panelEl.dataset.mode = 'ready';

    const aiByIndex = new Map();
    if (lastAi) {
      for (const r of lastAi.result.ranking) aiByIndex.set(r.index, r);
    }
    const topOffer = getBlessingTopOffer(runtime);

    // ---- badge on the recommended blessing button (or the skip button)
    if (topOffer) {
      const el = findBlessingEl(topOffer);
      if (el) {
        const badge = document.createElement('div');
        badge.className = 'sa-slot-badge is-best' + (lastAi ? ' has-ai' : '');
        badge.textContent = lastAi ? '★ AI 首选' : '★ 推荐选择';
        el.classList.add('sa-has-blessing-badge', 'sa-best-blessing');
        el.appendChild(badge);
        decorations.push({ badge, host: el, classes: ['sa-has-blessing-badge', 'sa-best-blessing'] });
      }
    }

    const items = analysis.offers.slice().sort((a, c) => {
      if (lastAi) {
        const ar = aiByIndex.get(a.index);
        const cr = aiByIndex.get(c.index);
        if (ar && cr) return (ar.rank != null ? ar.rank : 99) - (cr.rank != null ? cr.rank : 99);
        if (ar) return -1;
        if (cr) return 1;
      }
      return a.rank - c.rank;
    });

    const metaBits = [];
    metaBits.push('金币 <b>' + escapeHtml(run.gold) + '</b>');
    metaBits.push('HP <b>' + escapeHtml(run.hp) + '/' + escapeHtml(run.maxHp) + '</b>');
    metaBits.push('牌组 <b>' + escapeHtml(run.deckCount) + '</b> 张');
    if (run.floor) metaBits.push('进度 <b>' + escapeHtml(run.floor) + '</b>');
    if (run.ascension) metaBits.push('A' + escapeHtml(run.ascension));
    if (run.relics && run.relics.length) metaBits.push('遗物 <b>' + escapeHtml(run.relics.length) + '</b>');
    if (run.potionSlots) metaBits.push('药水 <b>' + escapeHtml(run.potionCount) + '/' + escapeHtml(run.potionSlots) + '</b>');
    if (run.trainerName || run.trainerId) metaBits.push(escapeHtml(run.trainerName || run.trainerId));

    let relicsLine = '';
    if (run.relics && run.relics.length) {
      relicsLine = '<div class="sa-relics-line">现有遗物：' +
        escapeHtml(run.relics.slice(0, 8).map((r) => r.name || r.id).join('、')) +
        (run.relics.length > 8 ? ' 等 ' + run.relics.length + ' 件' : '') + '</div>';
    }

    const localTop = analysis.offers.find((o) => o.index === analysis.bestIndex) || null;
    const planSummary = lastAi && topOffer
      ? 'AI 首选：' + topOffer.label
      : '本地推荐：' + (localTop ? localTop.label : '跳过祝福');

    let cardsHtml = '';
    for (const o of items) {
      const ai = aiByIndex.get(o.index);
      const isTop = topOffer && o.index === topOffer.index;
      const rankText = ai ? '#' + ai.rank : '#' + o.rank;
      const isSkip = o.isSkip || o.index < 0;
      const typeBits = isSkip ? '不领取任何祝福' : '幕间祝福 / 遗物选择';
      const width = Math.max(4, Math.min(100, Number(o.score) || 4));
      const planTag = isTop
        ? '<span class="sa-plan-tag' + (lastAi ? ' is-ai' : '') + '">' + (lastAi ? 'AI 首选' : '推荐选择') + '</span>'
        : '';
      const reasons = o.reasons.slice(0, 3).join('；');

      cardsHtml +=
        '<div class="sa-card' + (isTop ? ' is-top' : '') + '">' +
          '<div class="sa-card-head">' +
            '<span class="sa-rank">' + escapeHtml(rankText) + '</span>' +
            '<span class="sa-name">' + escapeHtml(o.label) + '</span>' +
            planTag +
            '<span class="sa-type">' + escapeHtml(typeBits) + '</span>' +
          '</div>' +
          '<div class="sa-bar"><i style="width:' + width + '%"></i></div>' +
          '<div class="sa-score">本地评分 <b>' + escapeHtml(o.score) + '</b> · 启发式影响分 <b>' + escapeHtml(fmtDelta(o.deltaWin)) + '</b>' +
            (ai && ai.rank !== o.rank ? ' · 本地 #' + escapeHtml(o.rank) : '') +
          '</div>' +
          (ai
            ? '<div class="sa-ai-line">' + escapeHtml(
                'AI 排名 #' + ai.rank +
                (ai.winRateDelta != null ? ' · 启发式影响分 ' + fmtDelta(ai.winRateDelta) : '') +
                (ai.confidence ? ' · 置信度 ' + ai.confidence : '')
              ) + '</div>'
            : '') +
          (ai && ai.reason
            ? '<p class="sa-reason">' + escapeHtml(ai.reason) + '</p>'
            : '') +
          (o.hint ? '<p class="sa-reason">' + escapeHtml((ai && ai.reason ? '效果：' : '') + o.hint) + '</p>' : '') +
          '<p class="sa-reason">' + escapeHtml((ai && ai.reason ? '本地：' : '') + reasons) + '</p>' +
        '</div>';
    }

    let extraHtml = '';
    if (lastAi && lastAi.result.summary) {
      extraHtml += '<div class="sa-ai-summary">AI 结论：' + escapeHtml(lastAi.result.summary) + '</div>';
    }
    if (aiError) {
      extraHtml += '<div class="sa-error">' + escapeHtml(aiError) + '</div>';
    }
    if (!aiLoading && !lastAi && !aiError) {
      extraHtml += settings.apiKey
        ? '<div class="sa-hint">点击「AI 分析祝福」，让模型结合当前状态、牌组、金币与已有遗物给出选择建议。</div>'
        : '<div class="sa-hint">未配置 AI Key，当前只显示本地祝福估值；点击「设置」可接入大模型。</div>';
    }

    const chips = '<span class="sa-chip">本地启发式</span>' +
      (lastAi ? '<span class="sa-chip is-ai">AI ' + escapeHtml(lastAi.model || '') + '</span>' : '');
    const aiBtnLabel = aiLoading
      ? 'AI 分析中…'
      : (!settings.apiKey ? '配置 AI Key' : (lastAi ? '重新分析' : 'AI 分析祝福'));

    panelEl.innerHTML =
      '<div class="sa-panel' + (collapsed ? ' sa-collapsed' : '') + '">' +
        '<div class="sa-head">' +
          '<div class="sa-title"><span class="sa-orb"></span>幕间祝福顾问' + chips + '</div>' +
          '<button class="sa-collapse" type="button" data-sa-action="collapse" aria-label="' + (collapsed ? '展开幕间祝福顾问' : '收起幕间祝福顾问') + '">' + (collapsed ? '+' : '−') + '</button>' +
        '</div>' +
        '<div class="sa-body">' +
          '<div class="sa-meta">' + metaBits.join(' · ') + '</div>' +
          relicsLine +
          '<div class="sa-plan-summary">' + escapeHtml(planSummary) + '</div>' +
          '<div class="sa-disclaimer">' + escapeHtml(analysis.disclaimer || '祝福估值为启发式，并非精确胜率。') + '</div>' +
          cardsHtml +
          '<div class="sa-footer">' +
            '<button class="sa-btn" type="button" data-sa-action="settings">设置</button>' +
            '<button class="sa-btn sa-btn-primary" type="button" data-sa-action="ai"' + (aiLoading ? ' disabled' : '') + '>' + escapeHtml(aiBtnLabel) + '</button>' +
          '</div>' +
          extraHtml +
        '</div>' +
      '</div>';
    attachPanelEvents();
  }

  function isMapUiPresent() {
    return !!document.querySelector('.atlas-node.available[data-node-id]');
  }

  function findMapNodeEl(id) {
    try {
      return document.querySelector('.atlas-node.available[data-node-id="' + id + '"]') || null;
    } catch (e) {
      return null;
    }
  }

  function getMapTopOffer(runtime) {
    const offers = runtime.analysis.offers;
    if (lastAi) {
      const ranked = lastAi.result.ranking.slice().sort((a, b) =>
        (a.rank != null ? a.rank : 99) - (b.rank != null ? b.rank : 99));
      if (ranked.length) {
        const found = offers.find((o) => o.index === ranked[0].index);
        if (found) return found;
      }
    }
    return offers.find((o) => o.index === runtime.analysis.bestIndex) || null;
  }

  function renderMapAll(runtime) {
    const snapshot = runtime.snapshot;
    const analysis = runtime.analysis;
    const run = snapshot.run || {};

    clearDecorations();
    ensurePanel();
    panelEl.classList.remove('sa-mode-battle');
    panelEl.dataset.mode = 'ready';

    const aiByIndex = new Map();
    if (lastAi) {
      for (const r of lastAi.result.ranking) aiByIndex.set(r.index, r);
    }
    const topOffer = getMapTopOffer(runtime);

    if (topOffer) {
      const el = findMapNodeEl(topOffer.id);
      if (el) {
        const badge = document.createElement('div');
        badge.className = 'sa-slot-badge is-best' + (lastAi ? ' has-ai' : '');
        badge.textContent = lastAi ? '★ AI 首选路线' : '★ 推荐路线';
        el.classList.add('sa-has-map-badge', 'sa-best-map');
        el.appendChild(badge);
        decorations.push({ badge, host: el, classes: ['sa-has-map-badge', 'sa-best-map'] });
      }
    }

    const items = analysis.offers.slice().sort((a, c) => {
      if (lastAi) {
        const ar = aiByIndex.get(a.index);
        const cr = aiByIndex.get(c.index);
        if (ar && cr) return (ar.rank != null ? ar.rank : 99) - (cr.rank != null ? cr.rank : 99);
        if (ar) return -1;
        if (cr) return 1;
      }
      return a.rank - c.rank;
    });

    const metaBits = [];
    metaBits.push('金币 <b>' + escapeHtml(run.gold) + '</b>');
    metaBits.push('HP <b>' + escapeHtml(run.hp) + '/' + escapeHtml(run.maxHp) + '</b>');
    metaBits.push('牌组 <b>' + escapeHtml(run.deckCount) + '</b> 张');
    if (run.floor) metaBits.push('进度 <b>' + escapeHtml(run.floor) + '</b>');
    if (run.ascension) metaBits.push('A' + escapeHtml(run.ascension));
    if (run.relics && run.relics.length) metaBits.push('遗物 <b>' + escapeHtml(run.relics.length) + '</b>');
    if (run.potionSlots) metaBits.push('药水 <b>' + escapeHtml(run.potionCount) + '/' + escapeHtml(run.potionSlots) + '</b>');
    if (run.trainerName || run.trainerId) metaBits.push(escapeHtml(run.trainerName || run.trainerId));

    const localTop = analysis.offers.find((o) => o.index === analysis.bestIndex) || null;
    const planSummary = lastAi && topOffer
      ? 'AI 首选：' + topOffer.label
      : '本地推荐：' + (localTop ? localTop.label : '');

    let cardsHtml = '';
    for (const o of items) {
      const ai = aiByIndex.get(o.index);
      const isTop = topOffer && o.index === topOffer.index;
      const rankText = ai ? '#' + ai.rank : '#' + o.rank;
      const width = Math.max(4, Math.min(100, Number(o.score) || 4));
      const planTag = isTop
        ? '<span class="sa-plan-tag' + (lastAi ? ' is-ai' : '') + '">' + (lastAi ? 'AI 首选' : '推荐路线') + '</span>'
        : '';
      const reasons = o.reasons.slice(0, 4).join('；');

      cardsHtml +=
        '<div class="sa-card' + (isTop ? ' is-top' : '') + '">' +
          '<div class="sa-card-head">' +
            '<span class="sa-rank">' + escapeHtml(rankText) + '</span>' +
            '<span class="sa-name">' + escapeHtml(o.label) + '</span>' +
            planTag +
            '<span class="sa-type">' + escapeHtml(o.typeLabel) + '</span>' +
          '</div>' +
          '<div class="sa-bar"><i style="width:' + width + '%"></i></div>' +
          '<div class="sa-score">本地评分 <b>' + escapeHtml(o.score) + '</b> · 启发式影响分 <b>' + escapeHtml(fmtDelta(o.deltaWin)) + '</b>' +
            (ai && ai.rank !== o.rank ? ' · 本地 #' + escapeHtml(o.rank) : '') +
          '</div>' +
          (ai
            ? '<div class="sa-ai-line">' + escapeHtml(
                'AI 排名 #' + ai.rank +
                (ai.winRateDelta != null ? ' · 启发式影响分 ' + fmtDelta(ai.winRateDelta) : '') +
                (ai.confidence ? ' · 置信度 ' + ai.confidence : '')
              ) + '</div>'
            : '') +
          (ai && ai.reason
            ? '<p class="sa-reason">' + escapeHtml(ai.reason) + '</p>'
            : '') +
          '<p class="sa-reason">' + escapeHtml((ai && ai.reason ? '本地：' : '') + reasons) + '</p>' +
        '</div>';
    }

    let extraHtml = '';
    if (lastAi && lastAi.result.summary) {
      extraHtml += '<div class="sa-ai-summary">AI 结论：' + escapeHtml(lastAi.result.summary) + '</div>';
    }
    if (aiError) {
      extraHtml += '<div class="sa-error">' + escapeHtml(aiError) + '</div>';
    }
    if (!aiLoading && !lastAi && !aiError) {
      extraHtml += settings.apiKey
        ? '<div class="sa-hint">点击「AI 分析路线」，让模型结合血量、金币、牌组、遗物与后续可达节点评估路线。</div>'
        : '<div class="sa-hint">未配置 AI Key，当前只显示本地路线评分；点击「设置」可接入大模型。</div>';
    }

    const chips = '<span class="sa-chip">本地启发式</span>' +
      (lastAi ? '<span class="sa-chip is-ai">AI ' + escapeHtml(lastAi.model || '') + '</span>' : '');
    const aiBtnLabel = aiLoading
      ? 'AI 分析中…'
      : (!settings.apiKey ? '配置 AI Key' : (lastAi ? '重新分析' : 'AI 分析路线'));

    panelEl.innerHTML =
      '<div class="sa-panel' + (collapsed ? ' sa-collapsed' : '') + '">' +
        '<div class="sa-head">' +
          '<div class="sa-title"><span class="sa-orb"></span>路线顾问' + chips + '</div>' +
          '<button class="sa-collapse" type="button" data-sa-action="collapse" aria-label="' + (collapsed ? '展开路线顾问' : '收起路线顾问') + '">' + (collapsed ? '+' : '−') + '</button>' +
        '</div>' +
        '<div class="sa-body">' +
          '<div class="sa-meta">' + metaBits.join(' · ') + '</div>' +
          '<div class="sa-plan-summary">' + escapeHtml(planSummary) + '</div>' +
          '<div class="sa-disclaimer">' + escapeHtml(analysis.disclaimer || '路线估值为启发式，并非精确胜率。') + '</div>' +
          cardsHtml +
          '<div class="sa-footer">' +
            '<button class="sa-btn" type="button" data-sa-action="settings">设置</button>' +
            '<button class="sa-btn sa-btn-primary" type="button" data-sa-action="ai"' + (aiLoading ? ' disabled' : '') + '>' + escapeHtml(aiBtnLabel) + '</button>' +
          '</div>' +
          extraHtml +
        '</div>' +
      '</div>';
    attachPanelEvents();
  }

  // ------------------------------------------------------- training logger
  // Local-only, opt-out training log. It records the local heuristic's view of
  // each decision plus the DOM clicks the player makes. Nothing is uploaded.
  const TRAINING_LOG_KEY = 'spireAdvisorTrainingLogV1';
  const TRAINING_LOG_LIMIT = 1200;
  let trainingLogRecords = null;
  let trainingLogLoading = false;
  let trainingLogSaveTimer = 0;
  let lastLoggedDecisionKey = '';
  let lastDecisionId = '';
  let lastDecisionMode = '';
  let lastKnownRunSummary = null;
  let lastOutcomeLoggedKey = '';

  function compactLogCard(c, effectLimit) {
    if (!c) return null;
    return {
      id: c.id, uid: c.uid, name: c.name, cost: c.cost, cardType: c.cardType,
      primaryType: c.primaryType, stage: c.stage, stageIdx: c.stageIdx, stageCount: c.stageCount,
      effect: String(c.effect || '').slice(0, effectLimit || 320),
      keywords: (c.keywords || []).slice(0, 20), exhaust: !!c.exhaust,
    };
  }
  function compactLogDeckCard(c) {
    if (!c) return null;
    return { id: c.id, uid: c.uid, name: c.name, cost: c.cost, cardType: c.cardType, primaryType: c.primaryType, stageIdx: c.stageIdx, stageCount: c.stageCount, exhaust: !!c.exhaust };
  }
  function ensureTrainingLogLoaded(cb) {
    if (Array.isArray(trainingLogRecords)) { cb(); return; }
    if (trainingLogLoading) { setTimeout(() => ensureTrainingLogLoaded(cb), 40); return; }
    trainingLogLoading = true;
    try {
      chrome.storage.local.get([TRAINING_LOG_KEY], (items) => {
        const data = items && items[TRAINING_LOG_KEY];
        trainingLogRecords = Array.isArray(data && data.records) ? data.records : [];
        trainingLogLoading = false;
        cb();
      });
    } catch (e) {
      trainingLogRecords = [];
      trainingLogLoading = false;
      cb();
    }
  }
  function scheduleTrainingLogSave() {
    clearTimeout(trainingLogSaveTimer);
    trainingLogSaveTimer = setTimeout(() => {
      try {
        const records = (trainingLogRecords || []).slice(-TRAINING_LOG_LIMIT);
        trainingLogRecords = records;
        chrome.storage.local.set({ [TRAINING_LOG_KEY]: { version: 1, updatedAt: Date.now(), records } }, () => {});
      } catch (e) { /* ignore */ }
    }, 500);
  }
  function appendTrainingLog(record) {
    ensureTrainingLogLoaded(() => {
      trainingLogRecords.push(record);
      if (trainingLogRecords.length > TRAINING_LOG_LIMIT) trainingLogRecords.splice(0, trainingLogRecords.length - TRAINING_LOG_LIMIT);
      scheduleTrainingLogSave();
    });
  }

  function rememberRunSummary(run) {
    if (!run || typeof run !== 'object') return;
    lastKnownRunSummary = {
      runId: String(run.runId || ''),
      trainerId: String(run.trainerId || ''),
      trainerName: String(run.trainerName || ''),
      ascension: Number(run.ascension) || 0,
      floor: Number(run.floor) || 0,
      totalFloors: Number(run.totalFloors) || 0,
      hp: Number(run.hp) || 0,
      maxHp: Number(run.maxHp) || 0,
      gold: Number(run.gold) || 0,
      deckCount: Number(run.deckCount) || 0,
      relicCount: Array.isArray(run.relics) ? run.relics.length : 0,
      potionCount: Number(run.potionCount) || 0,
    };
  }

  // The training log now also gets a final outcome record for win/loss
  // datasets. This is DOM-based because the game's own state screen can
  // switch to victory/gameover after the last decision snapshot.
  function maybeRecordRunOutcome() {
    if (!settings.trainingLogEnabled) return;
    const victoryEl = document.getElementById('victory-ceremony-overlay');
    const defeatEl = document.getElementById('defeat-ceremony-overlay');
    if (!victoryEl && !defeatEl) return;
    const outcome = victoryEl ? 'victory' : 'gameover';
    const r = lastKnownRunSummary || {};
    const key = outcome + '|' + (r.runId || '') + '|' + (r.floor || 0);
    if (key === lastOutcomeLoggedKey) return;
    lastOutcomeLoggedKey = key;
    appendTrainingLog({
      kind: 'outcome',
      at: Date.now(),
      outcome,
      source: 'dom-overlay',
      runId: r.runId || '',
      trainerId: r.trainerId || '',
      trainerName: r.trainerName || '',
      ascension: r.ascension || 0,
      floor: r.floor || 0,
      totalFloors: r.totalFloors || 0,
      hp: r.hp || 0,
      maxHp: r.maxHp || 0,
      gold: r.gold || 0,
      deckCount: r.deckCount || 0,
      relicCount: r.relicCount || 0,
      potionCount: r.potionCount || 0,
    });
  }
  function buildTrainingDecisionRecord(runtime, key) {
    const snap = runtime.snapshot || {};
    const run = snap.run || {};
    const mode = runtime.mode || 'reward';
    const analysis = runtime.analysis || {};
    const rec = {
      kind: 'decision',
      decisionId: 'd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
      at: Date.now(), mode, signature: String(key),
      run: {
        runId: run.runId, trainerId: run.trainerId, trainerName: run.trainerName, floor: run.floor, act: run.act,
        hp: run.hp, maxHp: run.maxHp, gold: run.gold, ascension: run.ascension, deckCount: run.deckCount,
      },
    };
    if (mode === 'battle') {
      const b = snap.battle || {};
      rec.battle = {
        turn: b.turn, energy: b.energy, maxEnergy: b.maxEnergy, hp: b.hp, maxHp: b.maxHp, block: b.block,
        playedThisTurn: b.playedThisTurn, playedThisBattle: b.playedThisBattle, playerStatus: b.playerStatus,
        drawCount: b.drawCount, discardCount: b.discardCount, exhaustCount: b.exhaustCount,
        hand: (b.hand || []).map((c) => compactLogCard(c)),
        enemies: (b.enemies || []).map((e) => ({ name: e.name, hp: e.hp, maxHp: e.maxHp, block: e.block, statuses: e.statuses, intent: e.intent })),
      };
      rec.analysis = {
        summary: analysis.summary || '', bestIndex: analysis.bestIndex, planIndices: analysis.planIndices || [],
        incoming: analysis.incoming, unblocked: analysis.unblocked,
        potionAdvice: analysis.potionAdvice || [],
        phase2Warnings: analysis.phase2Warnings || [],
        actions: (analysis.actions || []).map((a) => ({
          index: a.index, uid: a.uid, name: a.card && a.card.name, cost: a.card && a.card.cost,
          cardType: a.card && a.card.cardType, playable: a.playable, score: a.score, net: a.net,
          deltaWin: a.deltaWin, planStep: a.planStep || null, inPlan: !!a.inPlan,
          reasons: a.reasons || [], targetName: a.targetName || '',
        })),
      };
    } else if (mode === 'reward') {
      rec.reward = { pickCount: snap.reward && snap.reward.pickCount, picks: (snap.reward && snap.reward.picks || []).map((c) => compactLogCard(c)) };
      rec.deck = (run.deck || []).map(compactLogDeckCard);
      rec.relics = (run.relics || []).map((r) => ({ id: r.id, name: r.name, desc: String(r.desc || '').slice(0, 160) }));
      rec.potions = (run.potions || []).map((p) => p.name);
      rec.analysis = {
        bestIndex: analysis.bestIndex, skip: analysis.skip || null, deckDiagnosis: analysis.deckDiagnosis || null,
        picks: (analysis.picks || []).map((p) => ({
          index: p.index, name: p.card && p.card.name, score: p.score, net: p.net, deltaWin: p.deltaWin,
          reasons: (p.reasons || []).slice(0, 4), synergyTags: p.synergyTags || [],
          synergyBreakdown: p.metrics && p.metrics.synergyBreakdown || null,
        })),
      };
    } else if (mode === 'map') {
      rec.map = { act: snap.mapInfo && snap.mapInfo.act, floor: snap.mapInfo && snap.mapInfo.floor, available: snap.mapInfo && snap.mapInfo.available || [] };
      rec.analysis = {
        summary: analysis.summary || '', bestIndex: analysis.bestIndex,
        offers: (analysis.offers || []).map((o) => ({ index: o.index, id: o.id, type: o.type, label: o.label, score: o.score, deltaWin: o.deltaWin, reasons: o.reasons || [] })),
      };
    } else if (mode === 'blessing') {
      rec.blessing = { title: snap.blessing && snap.blessing.title, choices: (snap.blessing && snap.blessing.choices || []).map((c) => ({ index: c.index, id: c.id, label: c.label, relicName: c.relicName, tier: c.tier })) };
      rec.analysis = {
        summary: analysis.summary || '', bestIndex: analysis.bestIndex,
        offers: (analysis.offers || []).map((o) => ({ index: o.index, id: o.id, label: o.label, score: o.score, deltaWin: o.deltaWin, reasons: o.reasons || [] })),
      };
    } else if (mode === 'shop') {
      rec.shop = { gold: snap.shop && snap.shop.gold };
      rec.analysis = { summary: analysis.summary || '', buy: analysis.buy || null };
    }

    return rec;
  }
  function recordTrainingDecision(runtime, key, mode) {
    if (!settings.trainingLogEnabled || !runtime || !runtime.analysis) return;
    const decisionKey = mode + '|' + key;
    if (decisionKey === lastLoggedDecisionKey) return;
    lastLoggedDecisionKey = decisionKey;
    const rec = buildTrainingDecisionRecord(runtime, key);
    lastDecisionId = rec.decisionId;
    lastDecisionMode = mode;
    appendTrainingLog(rec);
  }
  function initTrainingChoiceCapture() {
    document.addEventListener('click', (ev) => {
      if (!settings.trainingLogEnabled || !lastDecisionId) return;
      const el = ev.target && ev.target.closest ? ev.target : null;
      if (!el) return;
      let choice = null;
      const pick = el.closest('button[data-pick-reward]');
      const skipReward = el.closest('#btn-skip-reward');
      const mapNode = el.closest('.atlas-node.available[data-node-id]');
      const bless = el.closest('.blessing-choice-btn[data-blessing-choice]');
      const blessSkip = el.closest('#btn-blessing-skip');
      const buyCard = el.closest('[data-buy-card]');
      const buyRelic = el.closest('[data-buy-relic]');
      const buyPotion = el.closest('[data-buy-potion]');
      const endTurn = el.closest('#btn-end-turn');
      const handCard = el.closest('.hand-row .poke-card[data-card-uid]');
      if (skipReward) choice = { action: 'skip_reward' };
      else if (pick) choice = { action: 'pick_reward', index: Number(pick.getAttribute('data-pick-reward')) };
      else if (mapNode) choice = { action: 'map_node', nodeId: mapNode.getAttribute('data-node-id') };
      else if (bless) choice = { action: 'blessing_choice', id: bless.getAttribute('data-blessing-choice') };
      else if (blessSkip) choice = { action: 'blessing_skip' };
      else if (buyCard) choice = { action: 'buy_card', index: Number(buyCard.getAttribute('data-buy-card')) };
      else if (buyRelic) choice = { action: 'buy_relic', index: Number(buyRelic.getAttribute('data-buy-relic')) };
      else if (buyPotion) choice = { action: 'buy_potion', index: Number(buyPotion.getAttribute('data-buy-potion')) };
      else if (endTurn) choice = { action: 'end_turn' };
      else if (handCard) choice = { action: 'card_click', uid: handCard.getAttribute('data-card-uid'), text: (handCard.innerText || '').replace(/\s+/g, ' ').slice(0, 40) };
      if (!choice) return;
      appendTrainingLog({ kind: 'choice', id: 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6), at: Date.now(), decisionId: lastDecisionId, mode: lastDecisionMode, ...choice });
    }, true);
  }

  function applyState(runtime, force) {
    if (!runtime) return;
    const mode = runtime.mode || 'reward';
    if (mode === 'reward' && (!runtime.overlay || !runtime.overlay.isConnected)) return;
    const key = computeRuntimeKey(runtime);
    if (!force && key === lastRenderKey && panelEl && panelEl.isConnected) {
      // The game can re-render its UI at any time. If our badges were wiped
      // out, restore them even though the underlying data is unchanged.
      let expected = 0;
      if (mode === 'battle') {
        expected = runtime.analysis.actions.filter((a) => a.index >= 0 && findHandCardEl(a.uid)).length;
      } else if (mode === 'shop') {
        const plan = getShopPlanInfo(runtime);
        expected = plan.offers.filter((o) => findShopItemEl(o.kind, o.shopIndex)).length;
      } else if (mode === 'blessing') {
        const top = getBlessingTopOffer(runtime);
        expected = top && findBlessingEl(top) ? 1 : 0;
      } else if (mode === 'map') {
        const top = getMapTopOffer(runtime);
        expected = top && findMapNodeEl(top.id) ? 1 : 0;
      } else {
        expected = runtime.analysis.picks.filter((p) =>
          runtime.overlay.querySelector('button[data-pick-reward="' + p.index + '"]')
        ).length;
      }
      const intact = panelEl.dataset.mode === 'ready'
        && panelEl.classList.contains('sa-mode-battle') === (mode === 'battle')
        && decorations.length === expected
        && decorations.every((d) => d.badge.isConnected && d.host && d.host.isConnected);
      if (intact) return;
    }
    lastRenderKey = key;
    current = runtime;
    recordTrainingDecision(runtime, key, mode);
    if (mode === 'battle') renderBattleAll(runtime);
    else if (mode === 'shop') renderShopAll(runtime);
    else if (mode === 'blessing') renderBlessingAll(runtime);
    else if (mode === 'map') renderMapAll(runtime);
    else renderAll(runtime);
  }

  // ---------------------------------------------------------------- refresh
  function isBattleUiPresent() {
    return !!document.querySelector('#btn-end-turn') && !!document.querySelector('.hand-row .poke-card');
  }

  async function refresh() {
    if (!settings.enabled) { teardown(); return; }
    if (refreshInFlight) { refreshQueued = true; return; }
    refreshInFlight = true;
    try {
      const overlay = getOverlay();
      if (overlay) {
        const pickButtons = Array.from(overlay.querySelectorAll('button[data-pick-reward]'));
        const snapshot = await askState();
        if (!overlay.isConnected) { teardown(); return; }
        if (!snapshot || !snapshot.ok || !snapshot.reward) {
          showWaiting();
          return;
        }
        const choosing = !!snapshot.reward.choosingCard || pickButtons.length > 0 || !!overlay.querySelector('.sts2-sel-banner');
        if (!choosing) { teardown(); return; }
        const analysis = Engine.analyzeReward(snapshot);
        if (!analysis) { showWaiting(); return; }
        const runtime = { mode: 'reward', overlay, snapshot, analysis, pickButtons };
        const signature = computeRewardAiSignature(snapshot, analysis);
        if (lastAi && lastAi.signature !== signature) {
          lastAi = null;
          aiError = '';
        }
        applyState(runtime, false);
        return;
      }

      // In-battle hand-play advisor.
      if (isBattleUiPresent()) {
        const snapshot = await askState();
        if (!snapshot || !snapshot.ok || !snapshot.battle) { teardown(); return; }
        if (snapshot.screen !== 'battle' || snapshot.modalType) { teardown(); return; }
        const b = snapshot.battle;
        if (b.resolved || b.busy) { teardown(); return; }
        if (!Array.isArray(b.hand) || b.hand.length === 0 || !isBattleUiPresent()) { teardown(); return; }
        const analysis = Engine.analyzeBattle(snapshot);
        if (!analysis) { teardown(); return; }
        const runtime = { mode: 'battle', snapshot, analysis };
        const signature = computeBattleAiSignature(snapshot, analysis);
        if (lastAi && lastAi.signature !== signature) {
          lastAi = null;
          aiError = '';
        }
        applyState(runtime, false);
        return;
      }

      // Shop purchase advisor.
      if (isShopUiPresent()) {
        const snapshot = await askState();
        if (!isShopUiPresent()) { teardown(); return; }
        if (!snapshot || !snapshot.ok || !snapshot.shop || snapshot.screen !== 'shop' || snapshot.modalType) {
          teardown();
          return;
        }
        const analysis = Engine.analyzeShop(snapshot);
        if (!analysis) { teardown(); return; }
        const runtime = { mode: 'shop', snapshot, analysis };
        const signature = computeShopAiSignature(snapshot, analysis);
        if (lastAi && lastAi.signature !== signature) {
          lastAi = null;
          aiError = '';
        }
        applyState(runtime, false);
        return;
      }

      // Act-start blessing / relic choice advisor.
      if (isBlessingUiPresent()) {
        const snapshot = await askState();
        if (!isBlessingUiPresent()) { teardown(); return; }
        if (!snapshot || !snapshot.ok || !snapshot.blessing || snapshot.modalType !== 'act-blessing') {
          teardown();
          return;
        }
        const analysis = Engine.analyzeBlessing(snapshot);
        if (!analysis) { teardown(); return; }
        const runtime = { mode: 'blessing', snapshot, analysis };
        const signature = computeBlessingAiSignature(snapshot, analysis);
        if (lastAi && lastAi.signature !== signature) {
          lastAi = null;
          aiError = '';
        }
        applyState(runtime, false);
        return;
      }

      // Map route advisor.
      if (isMapUiPresent()) {
        const snapshot = await askState();
        if (!isMapUiPresent()) { teardown(); return; }
        if (!snapshot || !snapshot.ok || !snapshot.mapInfo || snapshot.screen !== 'map' || snapshot.modalType) {
          teardown();
          return;
        }
        const analysis = Engine.analyzeMap(snapshot);
        if (!analysis) { teardown(); return; }
        const runtime = { mode: 'map', snapshot, analysis };
        const signature = computeMapAiSignature(snapshot, analysis);
        if (lastAi && lastAi.signature !== signature) {
          lastAi = null;
          aiError = '';
        }
        applyState(runtime, false);
        return;
      }
      teardown();
    } catch (e) {
      console.warn('[SpireAdvisor] refresh failed', e);
    } finally {
      refreshInFlight = false;
      if (refreshQueued) {
        refreshQueued = false;
        setTimeout(refresh, 60);
      }
    }
  }

  let refreshDebounce = 0;
  function scheduleRefresh(delay) {
    clearTimeout(refreshDebounce);
    refreshDebounce = setTimeout(() => { refresh(); }, delay || 100);
  }

  function start() {
    initTrainingChoiceCapture();
    const target = document.getElementById('app') || document.body;
    if (target) {
      const observer = new MutationObserver(() => {
        if (!settings.enabled) return;
        if (document.querySelector('.sts2-reward-overlay') || isBattleUiPresent() || isShopUiPresent() || isBlessingUiPresent() || isMapUiPresent()) scheduleRefresh(90);
      });
      try { observer.observe(target, { childList: true, subtree: true }); } catch (e) { /* ignore */ }
    }
    clearInterval(pollingTimer);
    pollingTimer = setInterval(() => {
      maybeRecordRunOutcome();
      if (!settings.enabled) {
        if (panelEl || decorations.length || lastRenderKey) teardown();
        return;
      }
      if (document.querySelector('.sts2-reward-overlay') || isBattleUiPresent() || isShopUiPresent() || isBlessingUiPresent() || isMapUiPresent()) {
        refresh();
      } else if (panelEl || decorations.length || lastRenderKey) {
        teardown();
      }
    }, 700);
    refresh();
    setTimeout(refresh, 1200);
  }

  // -------------------------------------------------------------- AI request
  function normalizeAiResult(raw, validIndices) {
    if (!raw || typeof raw !== 'object') throw new Error('AI 返回格式无法解析');
    const valid = validIndices instanceof Set ? validIndices : new Set(validIndices || []);
    const ranking = Array.isArray(raw.ranking) ? raw.ranking : [];
    const map = new Map();
    for (const item of ranking) {
      if (!item || typeof item !== 'object') continue;
      const idx = Number(item.index);
      if (!Number.isInteger(idx) || !valid.has(idx)) continue;
      let rank = Number(item.rank);
      if (!Number.isFinite(rank) || rank < 1) rank = null;
      let delta = Number(item.winRateDelta);
      if (!Number.isFinite(delta)) delta = null;
      if (delta != null) delta = Math.max(-15, Math.min(15, delta));
      map.set(idx, {
        index: idx,
        rank,
        winRateDelta: delta == null ? null : Math.round(delta * 10) / 10,
        confidence: item.confidence ? String(item.confidence).slice(0, 10) : '',
        reason: String(item.reason || '').slice(0, 280),
      });
    }
    if (!map.size) throw new Error('AI 没有返回有效的候选排名');
    const arr = Array.from(map.values());
    arr.sort((a, b) => (b.winRateDelta != null ? b.winRateDelta : -999) - (a.winRateDelta != null ? a.winRateDelta : -999));
    let nextRank = 1;
    for (const x of arr) {
      if (x.rank == null) x.rank = nextRank;
      nextRank = x.rank + 1;
    }
    const buyProvided = Array.isArray(raw.buy);
    const buy = buyProvided
      ? Array.from(new Set(raw.buy.map((x) => Number(x)).filter((i) => Number.isInteger(i) && valid.has(i))))
      : [];
    return { summary: String(raw.summary || '').slice(0, 340), ranking: arr, buy, buyProvided };
  }

  function bestAiIndex(result) {
    const sorted = result.ranking.slice().sort((a, b) => (a.rank != null ? a.rank : 99) - (b.rank != null ? b.rank : 99));
    return sorted.length ? sorted[0].index : null;
  }

  function aggregateDeck(deck) {
    const map = new Map();
    for (const c of deck || []) {
      const key = c.id + '|' + c.cost + '|' + c.stageIdx;
      if (!map.has(key)) {
        const next = c.stageEffects && c.stageEffects[c.stageIdx + 1] ? c.stageEffects[c.stageIdx + 1] : null;
        map.set(key, {
          id: c.id,
          name: c.name,
          count: 0,
          cost: c.cost,
          cardType: cardTypeZh(c.cardType),
          kind: primaryTypeZh(c.primaryType),
          effect: String(c.effect || '').slice(0, 130),
          keywords: (c.keywords || []).slice(0, 10),
          nextStage: next ? { name: next.name, effect: String(next.effect || '').slice(0, 90) } : null,
        });
      }
      map.get(key).count++;
    }
    return Array.from(map.values());
  }

  function buildAiPayload(snapshot, analysis) {
    const run = snapshot.run;
    const reward = snapshot.reward;
    const local = new Map(analysis.picks.map((p) => [p.index, p]));
    return {
      game: 'PokéSpire（宝可尖塔）· 类《杀戮尖塔》的宝可梦肉鸽卡牌构筑游戏',
      task: '对本次奖励的候选牌做实时选牌建议，估计每张牌对通关概率的影响',
      pickCount: reward.pickCount,
      context: {
        trainer: run.trainerName || run.trainerId,
        trainerType: primaryTypeZh(run.trainerType || run.trainerId),
        floor: run.floor,
        totalFloors: run.totalFloors,
        hp: run.hp,
        maxHp: run.maxHp,
        gold: run.gold,
        ascension: run.ascension,
        deckSize: run.deckCount,
        relics: run.relics.map((r) => ({ name: r.name, desc: String(r.desc || '').slice(0, 90) })),
        potions: run.potions.map((p) => p.name),
      },
      deck: aggregateDeck(run.deck),
      deckDiagnosis: analysis.deckDiagnosis || null,
      skipOption: analysis.skip || null,
      candidates: reward.picks.map((c, i) => {
        const l = local.get(i);
        return {
          index: i,
          name: c.name,
          cost: c.cost,
          cardType: cardTypeZh(c.cardType),
          kind: primaryTypeZh(c.primaryType),
          stage: c.stageCount > 1 ? c.stage + '/' + c.stageCount : '1/1',
          effect: c.effect,
          keywords: c.keywords,
          futureStages: c.stageEffects.slice(c.stageIdx + 1).map((s) => ({ name: s.name, cost: s.cost, effect: s.effect })),
          megaForms: (c.megaForms || []).slice(0, 2).map((m) => ({ name: m.name, effect: String(m.effect || '').slice(0, 100) })),
          localScore: l ? l.score : null,
          localRank: l ? l.rank : null,
          localWinDelta: l ? l.deltaWin : null,
          localReasons: l ? l.reasons : [],
          synergyTags: l ? l.synergyTags : [],
          enablerTags: l ? l.enablerTags : [],
          payoffTags: l ? l.payoffTags : [],
          localNet: l ? l.net : null,
          localRawNet: l && l.metrics ? l.metrics.rawNet : null,
          localSynergyBreakdown: l && l.metrics ? l.metrics.synergyBreakdown : null,
        };
      }),
      outputSchema: {
        summary: '一句话总体建议（中文，不超过 60 字）',
        ranking: [{
          index: 0, rank: 1, winRateDelta: 2.5, confidence: '高|中|低',
          reason: '不超过 60 个汉字，必须结合当前牌组与候选牌效果',
        }],
      },
      notes: '选牌不是挑当前单卡分数最高的牌：先看 deckDiagnosis 的牌组体系/短板，再看候选牌的 synergyTags 与 enablerTags/payoffTags 是否与现有牌组互补。优先补足协同链条（产生条件×利用条件）、保持费用曲线与攻防/过牌平衡；对已经过多的同类牌和偏离主体系的牌降权；如果牌组已偏厚，只拿高协同的牌。游戏支持跳过本次奖励：如果 skipOption.recommended 为 true，或你判断所有候选都不如跳过，请在 summary 里明确建议跳过（ranking 仍只对候选牌排名）。',
    };
  }

  function buildBattleAiPayload(snapshot, analysis) {
    const run = snapshot.run || {};
    const b = snapshot.battle;
    const local = new Map(analysis.actions.map((a) => [a.index, a]));
    const candidates = [];
    b.hand.forEach((c, i) => {
      const l = local.get(i);
      candidates.push({
        index: i,
        name: c.name,
        cost: c.cost,
        cardType: cardTypeZh(c.cardType),
        kind: primaryTypeZh(c.primaryType),
        stage: c.stageCount > 1 ? c.stage + '/' + c.stageCount : '1/1',
        effect: c.effect,
        keywords: (c.keywords || []).slice(0, 10),
        localPlayable: l ? l.playable : null,
        localScore: l ? l.score : null,
        localRank: l ? l.rank : null,
        localWinDelta: l ? l.deltaWin : null,
        localReasons: l ? l.reasons : [],
        localPlanStep: l && l.inPlan ? l.planStep : null,
        localInPlan: !!(l && l.inPlan),
      });
    });
    const endLocal = local.get(-1);
    candidates.push({
      index: -1,
      name: '结束回合',
      cost: null,
      cardType: '行动',
      kind: '',
      effect: '不打出任何牌，直接结束本回合',
      keywords: [],
      localPlayable: true,
      localScore: endLocal ? endLocal.score : null,
      localRank: endLocal ? endLocal.rank : null,
      localWinDelta: endLocal ? endLocal.deltaWin : null,
      localReasons: endLocal ? endLocal.reasons : [],
    });
    return {
      mode: 'battle',
      game: 'PokéSpire（宝可尖塔）· 类《杀戮尖塔》的宝可梦肉鸽卡牌构筑游戏',
      task: '战斗中实时出牌建议：评估每个手牌行动（以及结束回合）对通关概率的影响',
      context: {
        trainer: run.trainerName || run.trainerId,
        trainerType: primaryTypeZh(run.trainerType || run.trainerId),
        floor: run.floor,
        ascension: run.ascension,
        turn: b.turn,
        playedThisTurn: b.playedThisTurn || 0,
        playedThisBattle: b.playedThisBattle || 0,
        energy: b.energy,
        maxEnergy: b.maxEnergy,
        hp: b.hp,
        maxHp: b.maxHp,
        block: b.block,
        playerStatus: b.playerStatus,
        incomingDamage: analysis.incoming,
        unblockedDamage: analysis.unblocked,
        drawPileCount: b.drawCount,
        discardPileCount: b.discardCount,
        exhaustPileCount: b.exhaustCount,
        activePowers: b.activePowers,
        relics: (run.relics || []).map((r) => ({ name: r.name, desc: String(r.desc || '').slice(0, 80) })),
        potions: (run.potions || []).map((p) => p.name),
      },
      enemies: (b.enemies || []).filter((e) => e.hp > 0).map((e) => ({
        name: e.name,
        hp: e.hp,
        maxHp: e.maxHp,
        block: e.block,
        isAce: !!e.isAce,
        statuses: e.statuses,
        intent: e.intent ? {
          type: e.intent.type,
          value: e.intent.value,
          hits: e.intent.hits,
          name: e.intent.name,
          label: e.intent.label,
          addStatus: e.intent.addStatus,
          statusCount: e.intent.statusCount,
          desc: String(e.intent.desc || '').slice(0, 100),
        } : null,
      })),
      deck: aggregateDeck(run.deck),
      candidates,
      localPlan: (analysis.planIndices || []).map((idx, step) => ({
        step: step + 1, index: idx, name: b.hand[idx] ? b.hand[idx].name : '',
      })),
      localPlanSummary: analysis.summary || '',
      outputSchema: {
        summary: '一句话总体建议（中文，不超过 60 字）',
        ranking: [{
          index: 0, rank: 1, winRateDelta: 2.5, confidence: '高|中|低',
          reason: '不超过 60 个汉字，结合敌方意图/能量/击杀/格挡/牌组',
        }],
      },
      notes: 'index=-1 表示结束回合。winRateDelta 为相对现在直接结束回合的启发式影响分（百分点）。请把 localPlanSummary 当作“按顺序出牌”的参考而非单张排名：特别注意本回合第1张牌 / 仅限第1张牌的条件、顺风使下一张费用>0的牌费用-1、0费抽牌/生成牌应优先、蓄势等下一张攻击加成、以及 energy 约束。rank 越小表示越应该先出。',
    };
  }

  function buildShopAiPayload(snapshot, analysis) {
    const run = snapshot.run || {};
    return {
      mode: 'shop',
      game: 'PokéSpire（宝可尖塔）· 类《杀戮尖塔》的宝可梦肉鸽卡牌构筑游戏',
      task: '商店采购推荐：在金币预算内从卡牌、遗物、药水中挑选最值得购买的物品',
      context: {
        gold: analysis.gold,
        trainer: run.trainerName || run.trainerId,
        trainerType: primaryTypeZh(run.trainerType || run.trainerId),
        floor: run.floor,
        ascension: run.ascension,
        hp: run.hp,
        maxHp: run.maxHp,
        deckSize: run.deckCount,
        relics: (run.relics || []).map((r) => ({ name: r.name, desc: String(r.desc || '').slice(0, 80) })),
        potions: (run.potions || []).map((p) => p.name),
        potionCount: run.potionCount,
        potionSlots: run.potionSlots,
      },
      deck: aggregateDeck(run.deck),
      items: analysis.offers.map((o) => ({
        index: o.index,
        kind: o.kind === 'card' ? '卡牌' : o.kind === 'relic' ? '遗物' : '药水',
        name: o.name,
        price: o.price,
        affordable: o.affordable,
        effect: o.kind === 'card' ? o.effect : o.effect,
        cardType: o.card ? cardTypeZh(o.card.cardType) : (o.kind === 'relic' ? '遗物' : '药水'),
        kindType: o.card ? primaryTypeZh(o.card.primaryType) : '',
        cost: o.card ? o.card.cost : null,
        keywords: o.card ? (o.card.keywords || []).slice(0, 10) : [],
        localScore: o.score,
        localRank: analysis.offers.findIndex((x) => x.index === o.index) + 1,
        localWinDelta: o.deltaWin,
        localReasons: o.reasons,
        localPlan: !!o.inPlan,
      })),
      outputSchema: {
        summary: '一句话总体采购建议（中文，不超过 60 字）',
        buy: [0],
        ranking: [{
          index: 0, rank: 1, winRateDelta: 2.5, confidence: '高|中|低',
          reason: '不超过 60 个汉字，结合价格、牌组协同、遗物/药水效果与预算',
        }],
      },
      notes: 'buy 数组中的 index 为 items 里的 index，总价不得超过 context.gold；可以不买任何东西（buy 为空数组）。ranking 必须包含每个 item index 恰好一次。winRateDelta 为购买该物品相对不买对最终通关概率的影响估计（百分点）。',
    };
  }

  function buildBlessingAiPayload(snapshot, analysis) {
    const run = snapshot.run || {};
    const b = snapshot.blessing || {};
    return {
      mode: 'blessing',
      game: 'PokéSpire（宝可尖塔）· 类《杀戮尖塔》的宝可梦肉鸽卡牌构筑游戏',
      task: '幕间祝福/遗物选择推荐：结合玩家当前状态选择最适合的一项，或跳过',
      context: {
        gold: run.gold,
        hp: run.hp,
        maxHp: run.maxHp,
        floor: run.floor,
        act: b.act || null,
        ascension: run.ascension,
        deckSize: run.deckCount,
        trainer: run.trainerName || run.trainerId,
        trainerType: primaryTypeZh(run.trainerType || run.trainerId),
        relics: (run.relics || []).map((r) => ({ name: r.name, desc: String(r.desc || '').slice(0, 90) })),
        potions: (run.potions || []).map((p) => p.name),
        potionCount: run.potionCount,
        potionSlots: run.potionSlots,
        blessingTitle: b.title || '',
        blessingDescription: String(b.description || '').slice(0, 160),
      },
      deck: aggregateDeck(run.deck),
      choices: analysis.offers.map((o) => ({
        index: o.index,
        id: o.id,
        label: o.label,
        hint: o.hint,
        relicId: o.relicId || '',
        isSkip: !!o.isSkip,
        localScore: o.score,
        localRank: o.rank,
        localWinDelta: o.deltaWin,
        localReasons: o.reasons,
      })),
      outputSchema: {
        summary: '一句话总体建议（中文，不超过 60 字）',
        ranking: [{
          index: 0, rank: 1, winRateDelta: 2.5, confidence: '高|中|低',
          reason: '不超过 60 个汉字，结合血量/金币/牌组/遗物与代价',
        }],
      },
      notes: 'index=-1 表示跳过祝福。ranking 必须包含每个 choice index 恰好一次。winRateDelta 为选择该项相对直接跳过的最终通关概率影响估计（百分点）。',
    };
  }

  function buildMapAiPayload(snapshot, analysis) {
    const run = snapshot.run || {};
    const mapInfo = snapshot.mapInfo || {};
    return {
      mode: 'map',
      game: 'PokéSpire（宝可尖塔）· 类《杀戮尖塔》的宝可梦肉鸽卡牌构筑游戏',
      task: '地图路线选择：从当前可到达的节点中选择最有利的下一节点',
      context: {
        gold: run.gold,
        hp: run.hp,
        maxHp: run.maxHp,
        floor: run.floor,
        act: mapInfo.act || null,
        ascension: run.ascension,
        deckSize: run.deckCount,
        trainer: run.trainerName || run.trainerId,
        trainerType: primaryTypeZh(run.trainerType || run.trainerId),
        relics: (run.relics || []).map((r) => ({ name: r.name, desc: String(r.desc || '').slice(0, 80) })),
        potions: (run.potions || []).map((p) => p.name),
        potionCount: run.potionCount,
        potionSlots: run.potionSlots,
      },
      deck: aggregateDeck(run.deck),
      options: analysis.offers.map((o) => ({
        index: o.index,
        id: o.id,
        type: o.type,
        typeLabel: o.typeLabel,
        label: o.label,
        next: (o.next || []).map((n) => ({ type: n.type, resolvedType: n.resolvedType || '' })),
        localScore: o.score,
        localRank: o.rank,
        localWinDelta: o.deltaWin,
        localReasons: o.reasons,
      })),
      outputSchema: {
        summary: '一句话路线建议（中文，不超过 60 字）',
        ranking: [{
          index: 0, rank: 1, winRateDelta: 2.5, confidence: '高|中|低',
          reason: '不超过 60 个汉字，结合血量/金币/牌组/遗物/节点风险与后续可达节点',
        }],
      },
      notes: 'ranking 必须包含每个 option index 恰好一次。winRateDelta 为选择该节点相对其他可选节点平均水平对最终通关概率的影响估计（百分点）。',
    };
  }

  async function requestAi() {
    if (aiLoading || !current) return;
    const runtime = current;
    const mode = runtime.mode || 'reward';
    const snapshot = runtime.snapshot;
    const analysis = runtime.analysis;
    const signature = computeRuntimeAiSignature(runtime);
    aiLoading = true;
    aiError = '';
    applyState(runtime, true);
    try {
      const payload = mode === 'battle'
        ? buildBattleAiPayload(snapshot, analysis)
        : (mode === 'shop'
          ? buildShopAiPayload(snapshot, analysis)
          : (mode === 'blessing'
            ? buildBlessingAiPayload(snapshot, analysis)
            : (mode === 'map' ? buildMapAiPayload(snapshot, analysis) : buildAiPayload(snapshot, analysis))));
      const res = await sendToBackground({
        type: 'spire-advisor:aiAnalyze',
        payload,
      });
      if (!res) throw new Error('扩展后台没有响应，请刷新页面后重试');
      if (!res.ok) {
        const err = new Error(res.error || 'AI 请求失败');
        err.code = res.code || '';
        throw err;
      }
      const validIndices = mode === 'battle'
        ? new Set(analysis.actions.map((a) => a.index))
        : (mode === 'shop'
          ? new Set(analysis.offers.map((o) => o.index))
          : (mode === 'blessing' || mode === 'map'
            ? new Set(analysis.offers.map((o) => o.index))
            : new Set(snapshot.reward.picks.map((_, i) => i))));
      const normalized = normalizeAiResult(res.result, validIndices);
      if (!current || computeRuntimeAiSignature(current) !== signature) return;
      lastAi = { signature, result: normalized, model: res.model || settings.model || '' };
      aiError = '';
    } catch (e) {
      if (!current || computeRuntimeAiSignature(current) !== signature) return;
      aiError = String((e && e.message) || e || 'AI 请求失败');
    } finally {
      aiLoading = false;
      if (current) applyState(current, true);
    }
  }

  function onAiClick() {
    if (aiLoading) return;
    if (!settings.apiKey) {
      openOptions();
      return;
    }
    requestAi();
  }

  // ---------------------------------------------------------------- startup
  loadSettings().then(() => {
    // Polling loop is cheap; it only does real work while a reward overlay or
    // the battle hand UI is present.
    start();
  });
})();
