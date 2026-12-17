/*
 * Runs in the page's MAIN world (declared in manifest content_scripts).
 * Its only job is to expose a small, normalized snapshot of the current run
 * (read through the game's own public SpireMeta API) to our isolated content
 * script via window.postMessage.
 */
(function () {
  'use strict';
  if (window.__spireAdvisorMainBridge) return;
  window.__spireAdvisorMainBridge = true;

  const CHANNEL = 'spire-advisor-v1';
  const ACTIVE_RUN_KEY = /^pokespire_active_run(?:_|$)/;

  // ---------------------------------------------------------------------
  // Live-state capture.
  // The game configures window.SpireUIStack with an adapter that exposes the
  // live in-memory game state: SpireUIStack.configure({ getState: () => t, ... }).
  // That state includes battle.hand / battle.enemies / piles, which are never
  // written to the run save during combat. We wrap configure() at
  // document_start to keep a reference to that adapter.
  // ---------------------------------------------------------------------
  try {
    let stackRef = window.SpireUIStack;
    const wrapStack = (v) => {
      try {
        if (v && typeof v.configure === 'function' && !v.__saAdapterWrapped) {
          const originalConfigure = v.configure;
          v.configure = function (adapter) {
            try { if (adapter && typeof adapter.getState === 'function') window.__spireAdvisorAdapter = adapter; } catch (e) { /* ignore */ }
            return originalConfigure.call(this, adapter);
          };
          Object.defineProperty(v, '__saAdapterWrapped', { value: true, enumerable: false, configurable: true });
        }
      } catch (e) { /* ignore */ }
      return v;
    };
    if (stackRef) wrapStack(stackRef);
    Object.defineProperty(window, 'SpireUIStack', {
      configurable: true,
      enumerable: true,
      get() { return stackRef; },
      set(v) { stackRef = wrapStack(v); },
    });
  } catch (e) { /* ignore */ }

  function safe(fn, fallback) {
    try {
      const v = fn();
      return v == null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function readActiveRun() {
    // Preferred: the game's own API, which knows which account namespace is active.
    const fromApi = safe(() => (window.SpireMeta && typeof window.SpireMeta.loadActiveRun === 'function'
      ? window.SpireMeta.loadActiveRun() : null), null);
    if (fromApi && typeof fromApi === 'object') return fromApi;
    // Fallback: scan localStorage for any active-run save and pick the newest.
    let best = null;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !ACTIVE_RUN_KEY.test(key)) continue;
        const parsed = safe(() => JSON.parse(localStorage.getItem(key) || ''), null);
        if (!parsed || typeof parsed !== 'object') continue;
        if (!best || (Number(parsed.savedAt) || 0) > (Number(best.savedAt) || 0)) best = parsed;
      }
    } catch (e) { /* ignore */ }
    return best;
  }

  function lookup(collection, id) {
    if (!collection || id == null) return null;
    if (Array.isArray(collection)) {
      return collection.find((x) => x && (x.id === id || x.relicId === id)) || null;
    }
    if (typeof collection === 'object') return collection[id] || null;
    return null;
  }

  function stripHtml(s) {
    return String(s == null ? '' : s).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  }

  function normalizeCard(c) {
    if (!c || typeof c !== 'object') return null;
    const stages = Array.isArray(c.stages) ? c.stages : [];
    let idx = 0;
    if (Number.isInteger(c.stageIdx) && c.stageIdx >= 0 && c.stageIdx < stages.length) idx = c.stageIdx;
    const st = stages[idx] || {};
    const ec = c.energyCost;
    let cost;
    if (ec && typeof ec === 'object') {
      if (ec._isX) cost = 'X';
      else if (Number.isFinite(Number(ec._canonicalBase))) cost = Number(ec._canonicalBase);
      else if (Number.isFinite(Number(ec._capturedBase))) cost = Number(ec._capturedBase);
    }
    if (cost == null) {
      const raw = st.cost;
      cost = (raw === 'X' || raw == null) ? (raw === 'X' ? 'X' : null) : (Number.isFinite(Number(raw)) ? Number(raw) : null);
    }
    return {
      id: String(c.id || ''),
      uid: c.uid != null ? String(c.uid) : '',
      name: String(st.nameZh || st.nameEn || c.nameZh || c.name || c.id || '?'),
      nameEn: String(st.nameEn || ''),
      cost,
      cardType: c.cardType || 'Skill',
      primaryType: c.primaryType || null,
      secondaryType: st.secondaryType || null,
      effect: String(st.effect || ''),
      color: st.color || null,
      lineType: c.lineType || null,
      stage: st.stage != null ? st.stage : idx + 1,
      stageIdx: idx,
      stageCount: stages.length || 1,
      pools: Array.isArray(c.pools) ? c.pools : [],
      keywords: Array.isArray(c.keywords) ? c.keywords : [],
      exhaust: !!c.exhaust,
      isToken: !!c.isToken,
      isCurse: !!c.isCurse,
      isStatus: !!c.isStatus,
      unplayable: !!c.unplayable,
      isShiny: !!c.isShiny,
      megaCount: Array.isArray(c.mega) ? c.mega.length : 0,
      stageEffects: stages.map((s) => ({
        name: (s && (s.nameZh || s.nameEn)) || '',
        cost: s && s.cost != null ? s.cost : null,
        effect: s && s.effect ? String(s.effect) : '',
        color: s && s.color ? s.color : null,
        stage: s && s.stage != null ? s.stage : null,
      })),
      megaForms: (Array.isArray(c.mega) ? c.mega : []).map((f) => ({
        name: (f && (f.formNameZh || f.formNameEn)) || '',
        effect: (f && f.effect) || '',
      })),
      branchForms: stages.flatMap((s, si) => (Array.isArray(s && s.branches) ? s.branches : []).map((b) => ({
        name: (b && (b.nameZh || b.nameEn)) || '',
        effect: (b && b.effect) || '',
        stageIndex: si,
      }))),
    };
  }

  function normalizeRelic(r) {
    const id = typeof r === 'string' ? r : (r && (r.id || r.relicId)) || '';
    const def = lookup(window.GAME_DATA && window.GAME_DATA.RELICS, id);
    return {
      id: String(id),
      name: String((def && (def.name || def.nameZh)) || (r && (r.name || r.nameZh)) || id),
      desc: stripHtml((def && (def.desc || def.description || def.effect || def.text)) || (r && (r.desc || r.description)) || ''),
    };
  }

  function normalizePotion(p) {
    const id = typeof p === 'string' ? p : (p && (p.id || p.potionId)) || '';
    if (!id) return null;
    const def = lookup(window.GAME_DATA && window.GAME_DATA.POTIONS, id);
    return {
      id: String(id),
      name: String((def && (def.name || def.nameZh)) || id),
      desc: stripHtml((def && (def.desc || def.description || def.effect || def.text)) || (p && p.desc) || ''),
    };
  }

  function summarizeRun(src) {
    const trainerIdRaw = src.trainerId || (src.trainer && src.trainer.id) || '';
    const trainer = lookup(window.GAME_DATA && window.GAME_DATA.TRAINERS, trainerIdRaw)
      || (src.trainer && typeof src.trainer === 'object' ? src.trainer : null);
    const deck = (Array.isArray(src.deck) ? src.deck : []).map(normalizeCard).filter(Boolean);
    const relics = (Array.isArray(src.relics) ? src.relics : []).map(normalizeRelic).filter((r) => r.id);
    const potions = (Array.isArray(src.potions) ? src.potions : []).map(normalizePotion).filter(Boolean);
    return {
      runId: String(src.runId || ''),
      runMode: String(src.runMode || 'standard'),
      trainerId: String(trainerIdRaw),
      trainerName: String((trainer && (trainer.name || trainer.nameZh)) || ''),
      trainerType: String((trainer && trainer.type) || ''),
      ascension: Number(src.ascension) || 0,
      floor: Number(src.floor) || 0,
      totalFloors: Number(src.totalFloors) || 45,
      hp: Number(src.hp) || 0,
      maxHp: Number(src.maxHp) || 0,
      gold: Number(src.gold) || 0,
      partnerName: String(src.partnerName || ''),
      starterId: String(src.runStarterId || ''),
      deck,
      deckCount: deck.length,
      relics,
      potions,
      potionCount: potions.length,
      potionSlots: Array.isArray(src.potions) ? src.potions.length : null,
      currentNodeId: (src.currentNode && src.currentNode.id) || src.currentNodeId || null,
      savedAt: Number(src.savedAt) || null,
    };
  }

  function pickShopPrice(item) {
    if (!item || typeof item !== 'object') return Number(item) || 0;
    const raw = item._price != null ? item._price
      : item.price != null ? item.price
        : item.shopPrice != null ? item.shopPrice
          : item.cost != null ? item.cost : 0;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }

  function normalizeShop(live, savedRun) {
    const sh = (live && live.shop && typeof live.shop === 'object' ? live.shop : null)
      || (savedRun && savedRun.savedShop && typeof savedRun.savedShop === 'object' ? savedRun.savedShop : null);
    if (!sh) return null;
    const isSold = (item) => !!(item && (item._sold || item.sold || item._bought || item.bought));
    const cards = (Array.isArray(sh.cards) ? sh.cards : []).map((c, idx) => {
      const n = normalizeCard(c);
      if (!n) return null;
      n.shopIndex = idx;
      n.price = pickShopPrice(c);
      n.sold = isSold(c);
      return n;
    }).filter(Boolean);
    const relics = (Array.isArray(sh.relics) ? sh.relics : []).map((r, idx) => {
      const n = normalizeRelic(r);
      if (!n.id) return null;
      const id = typeof r === 'string' ? r : (r && (r.id || r.relicId));
      const def = lookup(window.GAME_DATA && window.GAME_DATA.RELICS, id);
      n.desc = n.desc || stripHtml(def && (def.desc || def.description || def.effect || def.text));
      n.shopIndex = idx;
      n.price = pickShopPrice(r);
      n.sold = isSold(r);
      return n;
    }).filter(Boolean);
    const potions = (Array.isArray(sh.potions) ? sh.potions : []).map((p, idx) => {
      const n = normalizePotion(p);
      if (!n) return null;
      const id = typeof p === 'string' ? p : (p && (p.id || p.potionId));
      const def = lookup(window.GAME_DATA && window.GAME_DATA.POTIONS, id);
      n.desc = stripHtml((def && (def.desc || def.description || def.effect || def.text)) || (p && p.desc) || '');
      n.shopIndex = idx;
      n.price = pickShopPrice(p);
      n.sold = isSold(p);
      return n;
    }).filter(Boolean);
    const removeRaw = sh.removePrice != null ? sh.removePrice
      : sh.removeCost != null ? sh.removeCost
        : sh.removeCardPrice != null ? sh.removeCardPrice
          : sh.removalPrice != null ? sh.removalPrice : null;
    const removeNum = Number(removeRaw);
    return {
      view: String(sh.view || 'room'),
      cards,
      relics,
      potions,
      removePrice: Number.isFinite(removeNum) ? removeNum : null,
      removeDisabled: !!(sh.removeDisabled || sh.removeUsed || sh.removeSold),
      gold: Number(live && live.gold != null ? live.gold : (savedRun && savedRun.gold)) || 0,
    };
  }

  function normalizeBlessing(live) {
    const m = live && live.modal;
    if (!m || m.type !== 'act-blessing' || !m.blessing) return null;
    const b = m.blessing;
    const choices = (Array.isArray(b.choices) ? b.choices : []).map((c, idx) => {
      const relicDef = lookup(window.GAME_DATA && window.GAME_DATA.RELICS, c && c.relicId);
      const label = String((c && (c.label || c.title || c.name)) || (relicDef && (relicDef.name || relicDef.nameZh)) || ('选项 ' + (idx + 1)));
      const hint = stripHtml((c && (c.hint || c.desc || c.description))
        || (relicDef && (relicDef.desc || relicDef.description || relicDef.effect)) || '');
      return {
        index: idx,
        id: String((c && c.id) || ('choice_' + idx)),
        label,
        hint,
        relicId: c && c.relicId ? String(c.relicId) : '',
        relicName: String((relicDef && (relicDef.name || relicDef.nameZh)) || ''),
        relicDesc: stripHtml((relicDef && (relicDef.desc || relicDef.description || relicDef.effect)) || ''),
        tier: c && c.tier != null ? c.tier : null,
      };
    });
    return {
      title: String(b.title || ''),
      description: stripHtml(b.description || ''),
      speaker: String(b.speaker || ''),
      act: Number(b.act) || 0,
      choices,
    };
  }

  function normalizeMapInfo(live) {
    if (!live || live.screen !== 'map') return null;
    const lookupNode = {};
    try {
      for (const floor of (Array.isArray(live.map) ? live.map : [])) {
        for (const n of (floor && Array.isArray(floor.nodes) ? floor.nodes : [])) {
          if (n && n.id != null) lookupNode[n.id] = n;
        }
      }
    } catch (e) { /* ignore */ }
    const typeClasses = ['battle', 'elite', 'event', 'shop', 'center', 'treasure', 'boss', 'rest', 'wild', 'trainer'];
    const els = Array.from(document.querySelectorAll('.atlas-node.available[data-node-id]'));
    const available = [];
    for (const el of els) {
      const id = el.dataset ? el.dataset.nodeId : el.getAttribute('data-node-id');
      if (!id) continue;
      const def = lookupNode[id] || {};
      const classType = typeClasses.find((c) => el.classList && el.classList.contains(c)) || '';
      const type = String(def.type || classType || 'unknown');
      const resolvedType = String(def.resolvedType || (classType && classType !== type ? classType : '') || '');
      const nextIds = Array.isArray(def.nextIds) ? def.nextIds.slice() : [];
      const next = nextIds.map((nid) => {
        const nd = lookupNode[nid] || {};
        return {
          id: String(nid),
          type: String(nd.type || 'unknown'),
          resolvedType: String(nd.resolvedType || ''),
        };
      });
      available.push({
        index: available.length,
        id: String(id),
        type,
        resolvedType,
        label: String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50),
        next,
      });
    }
    const currentId = (live.currentNode && live.currentNode.id) || live.currentNodeId || null;
    const curDef = lookupNode[currentId] || live.currentNode || null;
    return {
      act: Number(live.act) || null,
      floor: Number(live.floor) || 0,
      currentId: currentId ? String(currentId) : null,
      currentType: String((curDef && curDef.type) || ''),
      available,
    };
  }

  function normalizeIntent(it) {
    if (!it || typeof it !== 'object') return null;
    const normDebuff = (d) => (d && typeof d === 'object'
      ? { name: String(d.name || ''), value: Number(d.v) || 0 }
      : { name: String(d || ''), value: 0 });
    return {
      type: String(it.t || it.type || ''),
      value: Number(it.v) || 0,
      hits: Number(it.hits) || 1,
      name: String(it.moveName || it.name || ''),
      label: String(it.name || ''),
      desc: String(it.moveDesc || ''),
      addStatus: it.addStatus ? String(it.addStatus) : null,
      statusCount: Number(it.statusCount) || 0,
      // Extra tactical data carried by the icon above each enemy. These were
      // previously missing, so non-attack markers (def/buff/debuff + mixed
      // attack intents like "attack + block" or "attack + status") were
      // invisible to the strategy layer.
      block: Number(it.block) || 0,
      allyBlock: Number(it.allyBlock) || 0,
      heal: Number(it.heal) || 0,
      buff: it.buff ? String(it.buff) : '',
      bv: Number(it.bv) || 0,
      str: Number(it.str) || 0,
      allyStr: Number(it.allyStr) || 0,
      thorns: Number(it.thorns) || 0,
      artifact: Number(it.artifact) || 0,
      breakPlayerBlock: !!it.breakPlayerBlock,
      debuff: it.debuff ? normDebuff(it.debuff) : null,
      debuffs: Array.isArray(it.debuffs) ? it.debuffs.slice(0, 8).map(normDebuff) : [],
    };
  }

  function normalizeBattle(live) {
    const b = live && live.battle;
    if (!b || typeof b !== 'object') return null;
    const enemies = (Array.isArray(b.enemies) ? b.enemies : []).map((e, idx) => {
      const list = Array.isArray(e.intents) ? e.intents : [];
      const current = (Number.isInteger(e.intentIdx) && list[e.intentIdx]) || list[0] || null;
      const p2 = e.phase2Spec && typeof e.phase2Spec === 'object' ? e.phase2Spec : {};
      return {
        index: idx,
        id: String(e.id || e.rosterIdx || idx),
        name: String(e.name || ''),
        hp: Number(e.hp) || 0,
        maxHp: Number(e.maxHp) || 0,
        block: Number(e.block) || 0,
        alive: (Number(e.hp) || 0) > 0,
        isAce: !!e.isAce,
        statuses: {
          str: Number(e.str) || 0, dex: Number(e.dex) || 0,
          weak: Number(e.weak) || 0, vuln: Number(e.vuln) || 0,
          burn: Number(e.burn) || 0, poison: Number(e.poison) || 0,
          leech: Number(e.leech) || 0, para: Number(e.para) || 0,
          sleep: Number(e.sleep) || 0, frostbite: Number(e.frostbite) || 0,
        },
        intent: normalizeIntent(current),
        phase2Triggered: !!e.phase2Triggered,
        phase2Intents: Array.isArray(e.phase2Intents) ? e.phase2Intents.slice(0, 8).map(normalizeIntent) : [],
        phase2Spec: {
          heal: Number(p2.heal) || 0,
          block: Number(p2.block) || 0,
          str: Number(p2.str) || 0,
          artifact: Number(p2.artifact) || 0,
          disguiseShell: Number(p2.disguiseShell) || 0,
        },
      };
    });
    const hand = (Array.isArray(b.hand) ? b.hand : []).map(normalizeCard).filter(Boolean);
    hand.forEach((c, i) => { if (!c.uid) c.uid = 'hand:' + i; });
    return {
      turn: Number(b.turn) || 0,
      energy: Number(b.energy) || 0,
      maxEnergy: Number(b.maxEnergy) || 0,
      hp: Number(b.hp != null ? b.hp : live.hp) || 0,
      maxHp: Number(b.maxHp != null ? b.maxHp : live.maxHp) || 0,
      block: Number(b.block) || 0,
      targetIdx: Number.isInteger(b.targetIdx) ? b.targetIdx : null,
      kind: String(b.kind || ''),
      encounterId: String(b.encounterId || ''),
      bossName: String(b.bossName || ''),
      act: Number(b.act) || 0,
      tier: Number(b.tier) || 0,
      busy: !!b.busy,
      resolved: !!b.resolved,
      hand,
      enemies,
      drawCount: Array.isArray(b.drawPile) ? b.drawPile.length : 0,
      discardCount: Array.isArray(b.discardPile) ? b.discardPile.length : 0,
      exhaustCount: Array.isArray(b.exhaustPile) ? b.exhaustPile.length : 0,
      exhaustThisBattle: Number(b.exhaustedThisBattle) || 0,
      playedThisTurn: Number(b.playedThisTurn) || 0,
      playedThisBattle: Number(b.playedThisBattle) || 0,
      atkPlayedThisTurn: Number(b.atkPlayedThisTurn) || 0,
      skillPlayedThisTurn: Number(b.skillPlayedThisTurn) || 0,
      zeroCostPlayedThisTurn: Number(b.zeroCostPlayedThisTurn) || 0,
      energySpentThisTurn: Number(b.energySpentThisTurn) || 0,
      playerStatus: {
        str: Number(b.str) || 0, tempStr: Number(b.tempStr) || 0,
        dex: Number(b.dex) || 0, tempDex: Number(b.tempDex) || 0,
        weak: Number(b.weak) || 0, vuln: Number(b.vuln) || 0,
        burn: Number(b.burn) || 0, poison: Number(b.poison) || 0,
        airborne: Number(b.airborne) || 0, thorns: Number(b.thorns) || 0,
        combo: Number(b.combo) || 0,
        vigor: Number(b.vigor) || 0,
        tailwind: Number(b.tailwind) || 0,
        nextAttackBonus: Number(b.nextAttackBonus) || 0,
        nextAttackCostReduce: Number(b.nextAttackCostReduce) || 0,
      },
      activePowers: (Array.isArray(b.activePowers) ? b.activePowers : [])
        .map((p) => (typeof p === 'string' ? p : (p && (p.id || p.name)) || ''))
        .filter(Boolean).slice(0, 12),
    };
  }

  function buildSnapshot() {
    const live = safe(() => (window.__spireAdvisorAdapter
      && typeof window.__spireAdvisorAdapter.getState === 'function'
      ? window.__spireAdvisorAdapter.getState() : null), null);
    const savedRun = readActiveRun();
    const liveRun = live && typeof live === 'object' && Array.isArray(live.deck) ? live : null;
    const source = liveRun || (savedRun && typeof savedRun === 'object' ? savedRun : null);
    const screen = live && live.screen ? String(live.screen) : null;
    const modalType = live && live.modal && live.modal.type ? String(live.modal.type) : null;
    if (!source) {
      return { ok: true, run: null, reward: null, battle: null, screen, modalType, at: Date.now(), url: location.href };
    }
    const summary = summarizeRun(source);
    if (savedRun && savedRun.savedAt) summary.savedAt = Number(savedRun.savedAt) || null;

    const modal = (savedRun && savedRun.preFinishedRoom && savedRun.preFinishedRoom.rewardModal)
      || (live && live.preFinishedRoom && live.preFinishedRoom.rewardModal);
    let reward = null;
    if (modal && modal.type === 'reward' && Array.isArray(modal.picks) && modal.picks.length > 0) {
      const picks = modal.picks.map(normalizeCard).filter(Boolean);
      reward = {
        choosingCard: !!modal.choosingCard,
        pickCount: Math.max(1, Number(modal.pickCount) || 1),
        pickedIndices: Array.isArray(modal.pickedIndices) ? modal.pickedIndices.slice() : [],
        cardClaimed: !!modal.cardClaimed,
        picks,
      };
    }
    const battle = live && screen === 'battle' ? normalizeBattle(live) : null;
    const shop = screen === 'shop' ? normalizeShop(live, savedRun) : null;
    const blessing = modalType === 'act-blessing' ? normalizeBlessing(live) : null;
    const mapInfo = screen === 'map' && !modalType ? normalizeMapInfo(live) : null;
    return { ok: true, run: summary, reward, battle, shop, blessing, mapInfo, screen, modalType, at: Date.now(), url: location.href };
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.dir !== 'to-main' || data.type !== 'getState') return;
    let snapshot;
    try {
      snapshot = buildSnapshot();
    } catch (e) {
      snapshot = { ok: false, error: String((e && e.message) || e), run: null, reward: null, battle: null, shop: null, blessing: null };
    }
    try {
      window.postMessage({ channel: CHANNEL, dir: 'from-main', type: 'state', requestId: data.requestId, snapshot }, '*');
    } catch (e) { /* ignore */ }
  });
})();
