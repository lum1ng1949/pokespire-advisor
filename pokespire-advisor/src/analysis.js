/*
 * Local heuristic pick advisor for PokéSpire (宝可尖塔).
 *
 * NOTE: this is a transparent heuristic, NOT a calibrated win-probability model.
 * It parses the card effect text into an estimated "value" and compares it
 * against a baseline for the card's energy cost, then adds deck/run context.
 * The deltaWin value is an illustrative estimate meant for ranking candidates.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SpireAdvisorEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const METHOD = 'local-heuristic-v1';

  // Value per stack/unit, roughly in "damage points".
  const STATUS_VALUES = {
    灼伤: 1.15, 中毒: 1.5, 寄生: 1.5, 易伤: 2.2, 虚弱: 2.2, 冻伤: 1.3,
    尖刺: 1.6, 力量: 2.8, 敏捷: 2.4, 蓄势: 1.8, 蓄电: 2.0, 滞空: 1.0,
    覆甲: 1.3, 连击: 1.8, 聚气: 1.8, 蓄能: 2.0, 充电: 1.5, 剑姿态: 1.5, 盾姿态: 1.5,
    预见: 1.6, 招魂: 1.5, 大晴天: 1.2, 雨天: 1.2, 沙暴: 1.2, 雪天: 1.1,
    电气场地: 1.4, 精神场地: 1.4, 青草场地: 1.4, 薄雾场地: 1.4, 顺风: 1.8,
    隐形岩: 1.2, 破盾: 1.0, 树果: 1.0, 厄运: 1.0, 麻痹: 1.6, 催眠: 1.6,
    净化: 1.2, 狡猾: 0.4, 预知梦: 1.0, 减费: 2.0, 异兽提升: 1.5, 极光幕: 1.5,
    黏黏网: 1.2, 碎冰: 1.2, 冰砾: 1.2, 电磁炮: 1.0, 结实: 1.0, 再生: 1.2,
    自动形态: 0.5, 免疫: 1.0, 回复: 0.9,
  };
  const EXTRA_HANDLED = new Set(['格挡', '保留格挡', '能量', '抽牌', '回复', '消耗', '保留', '状态牌', '状态球']);
  const GENERIC_STATUS = {};
  for (const [k, v] of Object.entries(STATUS_VALUES)) {
    if (!EXTRA_HANDLED.has(k)) GENERIC_STATUS[k] = v;
  }
  const STATUS_WORDS = Object.keys(GENERIC_STATUS).sort((a, b) => b.length - a.length);
  const STATUS_ALT = STATUS_WORDS.map(escapeRegex).join('|');
  const STATUS_PAIR_RE = new RegExp('(\\d+)\\s*(?:层|点)\\s*(' + STATUS_ALT + ')', 'g');
  const CLAUSE_RE = /(施加|获得)([^。；;，,.!?！？\n]*)/g;
  const DAMAGE_RE = /造成\s*(\d+)\s*点伤害(?:\s*(\d+)\s*次)?/g;
  const BLOCK_RE = /获得\s*(\d+)\s*点(保留)?格挡/g;
  const DRAW_RE = /(?:抽|抽取)\s*(\d+)\s*张牌/g;
  const ENERGY_RE = /(?:获得|得到)\s*(\d+)\s*点能量/g;
  const HEAL_RE = /(?:回复|恢复)\s*(\d+)\s*(?:点)?\s*(?:HP|生命)/gi;
  const ADD_CARD_RE = /将\s*(\d+)\s*张[^。；;，,\n]*?加入手牌/g;
  const SELF_DAMAGE_RE = /失去\s*(\d+)\s*点(?:生命|HP)/gi;
  const FORESEE_RE = /预见\s*(\d+)/g;
  const WEATHER_RE = /开启\s*(\d+)\s*回合\s*(大晴天|雨天|沙暴|雪天|电气场地|精神场地|青草场地|薄雾场地)/g;
  const RECRUIT_RE = /招魂\s*(\d+)\s*张牌/g;
  const RETAIN_BLOCK_RE = /保留至多\s*(\d+)\s*点格挡/g;

  const TIER_BONUS = { Gray: 0, Green: 0.3, Blue: 0.6, Purple: 1.0, Gold: 1.5 };
  const TYPE_ZH = {
    Fire: '火', Water: '水', Grass: '草', Electric: '电', Psychic: '超能力', Dark: '恶',
    Ghost: '幽灵', Dragon: '龙', Steel: '钢', Fighting: '格斗', Poison: '毒', Ground: '地面',
    Rock: '岩石', Ice: '冰', Flying: '飞行', Bug: '虫', Normal: '一般', Fairy: '妖精',
  };
  const CARD_TYPE_ZH = { Attack: '攻击', Skill: '技能', Power: '能力' };
  const SYNERGY_SKIP = new Set([
    '消耗', '保留', '回复', '格挡', '抽牌', '能量', '保留格挡', '状态牌', '状态球', '发现',
    '重放', '重演', '回手', '固有', '击杀', '弃牌', '虚无', '蓄能',
  ]);

  function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function round1(v) { return Math.round(v * 10) / 10; }

  function baselineForCost(cost) {
    if (cost === 0) return 3.0;
    if (cost === 'X' || cost == null || Number.isNaN(Number(cost))) return 14.5;
    const c = Number(cost);
    // Card cost is not perfectly linear: high-cost cards usually carry
    // outsized effects, while still being harder to play.
    if (c <= 1) return 10.2 * c;
    return 10.2 + 7.2 * (c - 1);
  }

  /**
   * Parse a single stage's effect text.
   * Returns { value, parts: [{label, value}], tags: Set }
   */
  function parseStageText(cardType, effect, cost, isExhaust) {
    const t = String(effect || '');
    // Conditional "改为..." alternatives should not be counted on top of the
    // base clause (e.g. "造成10点伤害…改为对所有敌人造成14点伤害").
    const tParse = t.replace(/改为[^。；\n]*/g, '');
    const parts = [];
    const tags = new Set();
    let value = 0;
    function add(label, v) {
      if (!Number.isFinite(v) || Math.abs(v) < 0.05) return;
      value += v;
      parts.push({ label, value: v });
    }

    // --- damage ---
    let damage = 0;
    let dm;
    DAMAGE_RE.lastIndex = 0;
    while ((dm = DAMAGE_RE.exec(tParse))) {
      const base = Number(dm[1]) || 0;
      const times = dm[2] ? Number(dm[2]) : 1;
      if (base > 0) damage += base * times;
    }
    if (damage > 0) add('伤害 ' + damage, damage * 0.95);

    // --- block ---
    let block = 0;
    let bm;
    BLOCK_RE.lastIndex = 0;
    while ((bm = BLOCK_RE.exec(tParse))) {
      const n = Number(bm[1]) || 0;
      const retain = !!bm[2];
      block += n * (retain ? 1.08 : 1);
    }
    if (block > 0) add('格挡 ' + block, block * 0.9);

    // --- draw / energy / heal / generated cards / self damage ---
    let draw = 0;
    let m;
    DRAW_RE.lastIndex = 0;
    while ((m = DRAW_RE.exec(tParse))) draw += Number(m[1]) || 0;
    if (draw === 0 && /抽牌/.test(t) && !/抽牌堆/.test(t.replace(/抽牌(?!堆)/g, '抽牌'))) {
      // "抽牌" with no number usually means 1; keep modest.
      if (/抽牌(?!堆)/.test(t)) draw += 1;
    }
    if (draw > 0) add('抽牌 ' + draw, draw * 2.5);

    let energy = 0;
    ENERGY_RE.lastIndex = 0;
    while ((m = ENERGY_RE.exec(tParse))) energy += Number(m[1]) || 0;
    if (energy > 0) add('能量 +' + energy, energy * 4.5);

    let heal = 0;
    HEAL_RE.lastIndex = 0;
    while ((m = HEAL_RE.exec(tParse))) heal += Number(m[1]) || 0;
    if (heal > 0) add('回复 ' + heal, heal * 0.85);

    let added = 0;
    ADD_CARD_RE.lastIndex = 0;
    while ((m = ADD_CARD_RE.exec(tParse))) added += Number(m[1]) || 0;
    if (added > 0) add('生成 ' + added + ' 张牌', added * 1.6);

    let selfLoss = 0;
    SELF_DAMAGE_RE.lastIndex = 0;
    while ((m = SELF_DAMAGE_RE.exec(tParse))) selfLoss += Number(m[1]) || 0;
    if (selfLoss > 0) add('失去生命 ' + selfLoss, -selfLoss * 0.8);

    // --- statuses: "施加/获得 X 层/点 <status>" and coordinated lists ---
    const statusTotals = {};
    let cm;
    CLAUSE_RE.lastIndex = 0;
    while ((cm = CLAUSE_RE.exec(tParse))) {
      const seg = cm[2];
      let pm;
      STATUS_PAIR_RE.lastIndex = 0;
      while ((pm = STATUS_PAIR_RE.exec(seg))) {
        const amount = Number(pm[1]) || 0;
        const word = pm[2];
        if (!amount || !word) continue;
        const per = GENERIC_STATUS[word];
        if (per == null) continue;
        statusTotals[word] = (statusTotals[word] || 0) + amount;
      }
    }
    for (const [word, amount] of Object.entries(statusTotals)) {
      add(word + ' ×' + amount, amount * GENERIC_STATUS[word]);
    }

    // --- bare numeric effects written without 获得/施加 ---
    let foresee = 0;
    FORESEE_RE.lastIndex = 0;
    while ((m = FORESEE_RE.exec(tParse))) foresee += Number(m[1]) || 0;
    if (foresee > 0) add('预见 ' + foresee, foresee * 1.5);

    let weatherTurns = 0;
    WEATHER_RE.lastIndex = 0;
    while ((m = WEATHER_RE.exec(tParse))) weatherTurns += Number(m[1]) || 0;
    if (weatherTurns > 0) add('天气 ' + weatherTurns + ' 回合', weatherTurns * 0.9);

    let recruited = 0;
    RECRUIT_RE.lastIndex = 0;
    while ((m = RECRUIT_RE.exec(tParse))) recruited += Number(m[1]) || 0;
    if (recruited > 0) add('招魂 ' + recruited + ' 张', recruited * 1.8);

    let retainedBlock = 0;
    RETAIN_BLOCK_RE.lastIndex = 0;
    while ((m = RETAIN_BLOCK_RE.exec(tParse))) retainedBlock += Number(m[1]) || 0;
    if (retainedBlock > 0) add('保留格挡 ' + retainedBlock, retainedBlock * 0.55);

    if (/开启永久(?:的)?(?:大晴天|雨天|沙暴|雪天|电气场地|精神场地|青草场地|薄雾场地)/.test(tParse)) {
      add('永久天气', 2.0);
    }

    // --- qualitative bonuses ---
    let scaling = 0;
    if (/本战每|本回合每|每打出|每当你|每消耗|每预见过|每保留|每受击|每弃/.test(tParse)) {
      scaling += 1.0;
      tags.add('成长');
    }
    if (/X\s*[+＋]\s*1\s*次|X\s*次|X\s*张|X\+1|获得5点格挡X次|造成6点伤害X\+1次/.test(tParse)) {
      scaling += 1.4;
      tags.add('X成长');
    }
    if (scaling > 0) add('成长/反复收益', scaling);

    // --- type-based multipliers ---
    if (cardType === 'Power') {
      // A Power's effect usually recurs every turn; value it over ~3-4 turns.
      value *= 2.6;
    }
    if (/所有敌人|全体敌人|随机敌人/.test(tParse)) {
      value *= 1.12;
      tags.add('AOE');
    }
    if (isExhaust) {
      value *= 0.9;
      tags.add('消耗');
    }
    // "若/改为" conditional alternatives are uncertain; trim a little.
    if (/若|如果|改为/.test(t)) {
      value *= 0.96;
    }

    // --- recurring / engine / utility effects that the number parser misses ---
    let flat = 0;
    const costCuts = (t.match(/费用\s*[-−]\s*1|费用-1|费用改为0|费用变为0|费用降至0|费用为0/g) || []).length;
    if (costCuts > 0) {
      flat += Math.min(6.0, costCuts * 2.8);
      tags.add('减费');
    }
    if (/生命归零|免死|致命伤害|保留1点生命|本战首次HP归零/.test(t)) {
      flat += 2.5;
      tags.add('保命');
    }
    if (/清除[^。；]*负面/.test(t)) flat += 0.8;
    if (/伤害永久降低|受到的[^。；]*伤害降低|受到的[^。；]*攻击伤害降低/.test(t)) flat += 2.0;
    if (/自动打出/.test(t)) {
      flat += 3.0;
      tags.add('引擎');
    }
    if (/额外打出\s*1\s*次|再次打出|额外触发/.test(t)) flat += 1.8;
    if (/置于抽牌堆顶/.test(t)) flat += 0.8;
    const triggers = (t.match(/每回合|每当/g) || []).length;
    if (cardType === 'Power' && triggers > 0) flat += Math.min(2.4, triggers * 1.0);
    if (cardType === 'Power') flat += 2.0;
    if (flat !== 0) {
      value += flat;
      parts.push({ label: '引擎/功能', value: flat });
      tags.add('引擎');
    }

    // Feature tags used for context / reasons.
    if (/格挡/.test(t)) tags.add('防御');
    if (/施加|易伤|虚弱|中毒|灼伤|寄生|冻伤/.test(t)) tags.add('减益');
    if (/力量|敏捷|蓄势|连击|蓄电|聚气|每回合/.test(t)) tags.add('成长');
    if (/抽|预见/.test(t)) tags.add('过牌');
    if (/能量/.test(t)) tags.add('能量');

    return { value, parts, tags };
  }

  function normalizeCost(cost) {
    if (cost === 'X') return 'X';
    const n = Number(cost);
    return Number.isFinite(n) ? n : null;
  }

  function normalizeCard(card) {
    if (!card || typeof card !== 'object') return null;
    const stages = Array.isArray(card.stageEffects) ? card.stageEffects
      : (Array.isArray(card.stages) ? card.stages : []);
    const idx = Number.isInteger(card.stageIdx) && stages[card.stageIdx] ? card.stageIdx : 0;
    const st = stages[idx] || {};
    const rawCost = card.cost != null ? card.cost : st.cost;
    return {
      id: String(card.id || ''),
      uid: card.uid ? String(card.uid) : '',
      name: card.name || st.nameZh || st.nameEn || String(card.id || '?'),
      cost: normalizeCost(rawCost),
      cardType: card.cardType || 'Skill',
      primaryType: card.primaryType || null,
      secondaryType: card.secondaryType || st.secondaryType || null,
      effect: card.effect != null ? String(card.effect) : String(st.effect || ''),
      color: card.color || st.color || null,
      lineType: card.lineType || null,
      stage: st.stage != null ? st.stage : idx + 1,
      stageIdx: idx,
      stageCount: stages.length || 1,
      pools: Array.isArray(card.pools) ? card.pools : [],
      keywords: Array.isArray(card.keywords) ? card.keywords : [],
      exhaust: !!card.exhaust,
      isToken: !!card.isToken,
      isCurse: !!card.isCurse,
      isStatus: !!card.isStatus,
      unplayable: !!card.unplayable,
      megaCount: Number(card.megaCount) || 0,
      stageEffects: stages.map((s) => ({
        name: s && (s.nameZh || s.name) ? (s.nameZh || s.name) : '',
        cost: normalizeCost(s ? s.cost : null),
        effect: s && s.effect ? String(s.effect) : '',
        color: s ? s.color || null : null,
        stage: s && s.stage != null ? s.stage : null,
      })),
      megaForms: Array.isArray(card.megaForms) ? card.megaForms.map((f) => ({
        name: f && f.name ? String(f.name) : '',
        effect: f && f.effect ? String(f.effect) : '',
      })) : [],
      branchForms: Array.isArray(card.branchForms) ? card.branchForms.map((f) => ({
        name: f && f.name ? String(f.name) : '',
        effect: f && f.effect ? String(f.effect) : '',
        stageIndex: Number(f.stageIndex) || 0,
      })) : [],
    };
  }

  const SYNERGY_LABELS = {
    burn: '灼伤', poison: '中毒', parasite: '寄生', debuff: '易伤/虚弱等减益', attack: '攻击/力量蓄势',
    exhaust: '消耗/招魂', block: '格挡/覆甲', cycle: '抽牌/手牌/弃牌联动', retain: '保留',
    airborne: '滞空', tailwind: '顺风', sun: '大晴天', rain: '雨天', sand: '沙暴', snow: '雪天',
    electric_field: '电气场地', psychic_field: '精神场地', grass_field: '青草场地', mist_field: '薄雾场地',
    highcost: '2费以上高费牌', zero: '0费牌', energy: '能量', aoe: '群攻', heal: '回复/续航',
    growth: '成长/能力牌', token: '生成牌',
  };
  const SYNERGY_WORDS = {
    burn: ['灼伤'], poison: ['中毒'], parasite: ['寄生'],
    debuff: ['易伤', '虚弱', '负面状态', '冻伤', '麻痹', '催眠', '厄运'],
    attack: ['攻击牌', '攻击伤害', '力量', '蓄势'], exhaust: ['消耗', '招魂', '消耗堆'],
    block: ['格挡', '覆甲', '尖刺', '敏捷'], cycle: ['抽牌', '弃牌', '手牌', '预见'],
    retain: ['保留'], airborne: ['滞空'], tailwind: ['顺风'],
    sun: ['大晴天', '晴天'], rain: ['雨天'], sand: ['沙暴'], snow: ['雪天', '下雪'],
    electric_field: ['电气场地'], psychic_field: ['精神场地'], grass_field: ['青草场地'], mist_field: ['薄雾场地'],
    highcost: ['2费', '高费'], zero: ['0费', '零费'], energy: ['能量'], aoe: ['全体敌人', '所有敌人'],
    heal: ['回复', '治疗', '恢复'], growth: ['每回合', '永久', '能力牌'], token: ['生成', '加入手牌', '衍生'],
  };

  /**
   * Classify a card's mechanics into synergy tags. "enablers" produce a
   * resource/condition, "payoffs" consume or amplify it. This lets reward
   * scoring value combinations instead of adding up isolated card scores.
   */
  function cardSynergyProfile(card) {
    const text = String((card && card.effect) || '');
    const kws = new Set((card && card.keywords) || []);
    const enablers = new Set();
    const payoffs = new Set();
    const has = (re) => re.test(text);

    // Damage-over-time / debuffs
    if (text.includes('灼伤') || kws.has('灼伤')) {
      if (/施加[^。；]{0,16}灼伤|给予[^。；]{0,12}灼伤|附加[^。；]{0,12}灼伤|灼伤\s*\+/.test(text) || (kws.has('灼伤') && !/带有灼伤|已有灼伤|引爆灼伤|灼伤层数/.test(text))) enablers.add('burn');
      if (/带有灼伤|已有灼伤|若[^。；]{0,16}灼伤|每[^。；]{0,10}灼伤|灼伤层数|引爆灼伤|触发[^。；]{0,10}灼伤|结算[^。；]{0,10}灼伤|根据[^。；]{0,10}灼伤|灼伤[^。；]{0,10}(?:额外|翻倍|伤害提升)/.test(text)) payoffs.add('burn');
    }
    if (text.includes('中毒') || kws.has('中毒')) {
      if (/施加[^。；]{0,16}中毒|给予[^。；]{0,12}中毒|附加[^。；]{0,12}中毒|中毒\s*\+/.test(text) || (kws.has('中毒') && !/带有中毒|已有中毒|引爆中毒|中毒层数/.test(text))) enablers.add('poison');
      if (/带有中毒|已有中毒|若[^。；]{0,16}中毒|每[^。；]{0,10}中毒|引爆中毒|触发[^。；]{0,10}中毒|中毒层数|根据[^。；]{0,10}中毒|中毒[^。；]{0,12}(?:额外|翻倍|伤害)/.test(text)) payoffs.add('poison');
    }
    if (text.includes('寄生') || kws.has('寄生')) {
      if (/施加[^。；]{0,16}寄生|寄生\s*\+/.test(text) || kws.has('寄生')) enablers.add('parasite');
      if (/带有寄生|若[^。；]{0,12}寄生|每[^。；]{0,10}寄生|触发[^。；]{0,10}寄生|寄生层数/.test(text)) payoffs.add('parasite');
    }
    if (/易伤|虚弱|负面状态|冻伤|麻痹|催眠|厄运/.test(text) || ['易伤', '虚弱', '负面状态', '冻伤', '麻痹', '催眠', '厄运'].some((k) => kws.has(k))) {
      if (/施加|给予|附加/.test(text)) enablers.add('debuff');
      if (/带有(?:易伤|虚弱|负面)|已有(?:易伤|虚弱|负面)|负面状态[^。；]{0,12}(?:每|额外|伤害|触发)|若[^。；]{0,16}(?:易伤|虚弱|负面)|每[^。；]{0,10}(?:易伤|虚弱|负面)|引爆/.test(text)) payoffs.add('debuff');
    }

    // Attack scaling, strength, vigor and multi-hit payoffs
    if (card.cardType === 'Attack') enablers.add('attack');
    if (/力量|蓄势|聚气|连击/.test(text) || ['力量', '蓄势', '聚气', '连击'].some((k) => kws.has(k))) enablers.add('attack');
    if (/每打出[^。；]{0,10}攻击牌|每当你打出攻击牌|本回合每打过[^。；]{0,4}张牌|本战每打过[^。；]{0,4}张牌|每次打出攻击牌|造成\s*\d+\s*点伤害\s*\d+\s*次|攻击牌[^。；]{0,12}(?:额外|伤害\s*\+)|多段/.test(text)) payoffs.add('attack');

    // Exhaust / revive synergy
    if (card.exhaust || kws.has('消耗') || /消耗(?!堆)/.test(text)) enablers.add('exhaust');
    if (/每当[^。；]{0,8}消耗|每消耗|被消耗时|从消耗堆|招魂|消耗堆[^。；]{0,8}(?:加入|选择|取)|消耗\s*\d+\s*张牌/.test(text)) payoffs.add('exhaust');

    // Block / defense synergy
    if (sumBlockText(text) > 0 || kws.has('格挡') || /保留格挡|覆甲|尖刺|敏捷/.test(text)) enablers.add('block');
    if (/等同于[^。；]{0,10}格挡|当前格挡|格挡值|每有[^。；]{0,8}格挡|失去[^。；]{0,8}格挡|格挡[^。；]{0,10}(?:额外|翻倍|造成)|保留格挡[^。；]{0,10}(?:造成|伤害)|若[^。；]{0,10}格挡/.test(text)) payoffs.add('block');

    // Draw / cycle / hand manipulation
    if (/抽\s*\d+\s*张牌|抽牌|预见\s*\d+|弃牌|弃置|将[^。；]{0,20}加入手牌|检索/.test(text)) enablers.add('cycle');
    if (/每当你抽到|每抽|弃牌|弃置|手牌[^。；]{0,12}(?:费用|额外|数量|中有|中每)|若[^。；]{0,10}手牌|手牌中每/.test(text)) payoffs.add('cycle');

    // Weather / field
    const weathers = [['sun', '大晴天'], ['rain', '雨天'], ['sand', '沙暴'], ['snow', '雪天'], ['electric_field', '电气场地'], ['psychic_field', '精神场地'], ['grass_field', '青草场地'], ['mist_field', '薄雾场地']];
    for (const [key, word] of weathers) {
      if (!text.includes(word) && !kws.has(word)) continue;
      const conditional = new RegExp('(?:若|当|在)[^。；]{0,10}' + word + '|' + word + '[^。；]{0,4}(?:下|时|中)').test(text);
      if (conditional) payoffs.add(key);
      if (new RegExp('(?:开启|获得|进入|设置|切换|变为|使)[^。；]{0,10}' + word).test(text) || (kws.has(word) && !conditional)) enablers.add(key);
    }

    // Retain / airborne / tailwind
    if (/保留(?!格挡)|被保留/.test(text) || kws.has('保留')) enablers.add('retain');
    if (/被保留|保留过|每在手牌保留|已保留|保留的牌|若[^。；]{0,8}保留(?!格挡)/.test(text)) payoffs.add('retain');
    if (text.includes('滞空') || kws.has('滞空')) {
      enablers.add('airborne');
      if (/滞空[^。；]{0,10}(?:额外|伤害|消耗|翻倍|触发)|若[^。；]{0,10}滞空|拥有滞空|失去[^。；]{0,6}滞空/.test(text)) payoffs.add('airborne');
    }
    if (text.includes('顺风') || kws.has('顺风')) { enablers.add('tailwind'); payoffs.add('tailwind'); }

    // Cost curve / energy matters
    if (card.cost !== 'X' && Number(card.cost) >= 2) enablers.add('highcost');
    if (/2\s*费(?:及|或)?以上|2费及以上|费用最高|费用最高的|高费牌/.test(text)) payoffs.add('highcost');
    if (card.cost === 0) enablers.add('zero');
    if (/0\s*费|零费/.test(text)) enablers.add('zero');
    if (/0费牌[^。；]{0,12}(?:额外|伤害|抽)|下\s*1\s*张0费/.test(text)) payoffs.add('zero');
    if (/获得\s*\d+\s*点能量|能量\s*\+/.test(text)) enablers.add('energy');
    if (/每有[^。；]{0,8}能量|消耗[^。；]{0,8}能量|能量[^。；]{0,10}(?:伤害|格挡|额外|抽)/.test(text)) payoffs.add('energy');
    if (/所有敌人|全体敌人/.test(text)) { enablers.add('aoe'); payoffs.add('aoe'); }
    if (/回复|恢复|治疗/.test(text)) enablers.add('heal');
    if (card.cardType === 'Power' || /永久|每回合开始时|本战每打出|每当你/.test(text)) enablers.add('growth');
    if (/加入手牌|生成|衍生/.test(text)) enablers.add('token');

    return { enablers: Array.from(enablers), payoffs: Array.from(payoffs), tags: Array.from(new Set([...enablers, ...payoffs])) };
  }

  function deckProfile(deck) {
    const cards = Array.isArray(deck) ? deck.map(normalizeCard).filter(Boolean) : [];
    const idCounts = new Map();
    const typeCounts = {};
    const roleCounts = { Attack: 0, Skill: 0, Power: 0 };
    const keywordCounts = {};
    const costCounts = { zero: 0, one: 0, high: 0, x: 0 };
    let exhaustCount = 0;
    let costSum = 0;
    let costCount = 0;
    const enablerCounts = {};
    const payoffCounts = {};
    const tagCounts = {};
    const needsMetrics = { defense: 0, cycle: 0, aoe: 0, heal: 0, growth: 0, discard: 0 };
    for (const c of cards) {
      idCounts.set(c.id, (idCounts.get(c.id) || 0) + 1);
      if (c.primaryType) typeCounts[c.primaryType] = (typeCounts[c.primaryType] || 0) + 1;
      if (roleCounts[c.cardType] != null) roleCounts[c.cardType]++;
      if (c.cost === 0) costCounts.zero++;
      else if (c.cost === 'X') costCounts.x++;
      else if (Number(c.cost) >= 2) costCounts.high++;
      else costCounts.one++;
      if (c.exhaust) exhaustCount++;
      for (const kw of c.keywords) keywordCounts[kw] = (keywordCounts[kw] || 0) + 1;
      // also count keywords mentioned in effect text for robustness
      for (const kw of ['灼伤', '中毒', '寄生', '易伤', '虚弱', '冻伤', '尖刺', '力量', '敏捷', '蓄势', '连击', '蓄电', '滞空', '覆甲', '预见', '招魂', '晴天', '雨天', '沙暴', '雪天', '麻痹', '催眠', '破盾', '隐形岩', '树果']) {
        if (c.effect.includes(kw) && !c.keywords.includes(kw)) keywordCounts[kw] = (keywordCounts[kw] || 0) + 1;
      }
      const sp = cardSynergyProfile(c);
      for (const tag of sp.enablers) enablerCounts[tag] = (enablerCounts[tag] || 0) + 1;
      for (const tag of sp.payoffs) payoffCounts[tag] = (payoffCounts[tag] || 0) + 1;
      for (const tag of sp.tags) tagCounts[tag] = (tagCounts[tag] || 0) + 1;
      if (sp.tags.includes('block')) needsMetrics.defense++;
      if (sp.enablers.includes('cycle')) needsMetrics.cycle++;
      if (sp.tags.includes('aoe')) needsMetrics.aoe++;
      if (sp.enablers.includes('heal')) needsMetrics.heal++;
      if (sp.enablers.includes('growth')) needsMetrics.growth++;
      const cn = c.cost === 'X' ? 2.5 : (Number(c.cost) || 0);
      costSum += cn;
      costCount++;
    }
    return {
      cards, size: cards.length, idCounts, typeCounts, roleCounts, keywordCounts, costCounts, exhaustCount,
      avgCost: costCount ? round1(costSum / costCount) : 0, totalCost: round1(costSum),
      enablerCounts, payoffCounts, tagCounts, needsMetrics,
    };
  }

  function sumDamageText(text) {
    const t = String(text || '').replace(/改为[^。；\n]*/g, '');
    let total = 0;
    let m;
    DAMAGE_RE.lastIndex = 0;
    while ((m = DAMAGE_RE.exec(t))) {
      const base = Number(m[1]) || 0;
      const times = m[2] ? Number(m[2]) : 1;
      if (base > 0) total += base * times;
    }
    return total;
  }

  function damageHitsFromText(text) {
    const t = String(text || '').replace(/改为[^。；\n]*/g, '');
    const hits = [];
    let m;
    DAMAGE_RE.lastIndex = 0;
    while ((m = DAMAGE_RE.exec(t)) && hits.length < 24) {
      const base = Number(m[1]) || 0;
      const times = Math.min(20, Number(m[2]) || 1);
      if (base > 0) for (let i = 0; i < times && hits.length < 24; i++) hits.push(base);
    }
    return hits;
  }

  function sumBlockText(text) {
    const t = String(text || '').replace(/改为[^。；\n]*/g, '');
    let total = 0;
    let m;
    BLOCK_RE.lastIndex = 0;
    while ((m = BLOCK_RE.exec(t))) {
      const n = Number(m[1]) || 0;
      if (n > 0) total += n * (m[2] ? 1.08 : 1);
    }
    return total;
  }

  function diagnoseDeck(run, deckInfo) {
    const deck = deckInfo || deckProfile((run && run.deck) || []);
    const size = deck.size || 0;
    const roles = deck.roleCounts || { Attack: 0, Skill: 0, Power: 0 };
    const attackShare = size ? roles.Attack / size : 0;
    const defenseShare = size && deck.needsMetrics ? deck.needsMetrics.defense / size : 0;
    const domainOrder = ['burn', 'poison', 'parasite', 'debuff', 'exhaust', 'retain', 'airborne', 'tailwind', 'sun', 'rain', 'sand', 'snow', 'electric_field', 'psychic_field', 'grass_field', 'mist_field', 'highcost', 'zero'];
    const topTags = Object.entries(deck.tagCounts || {})
      .filter(([k, v]) => domainOrder.includes(k) && v >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([key, count]) => ({ key, label: SYNERGY_LABELS[key] || key, count }));
    const genericTop = Object.entries(deck.tagCounts || {})
      .filter(([k, v]) => v >= 2 && ['attack', 'block', 'cycle', 'aoe', 'heal', 'growth'].includes(k))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([key, count]) => ({ key, label: SYNERGY_LABELS[key] || key, count }));
    const needs = [];
    if (!size) {
      needs.push('牌组为空');
    } else {
      if (defenseShare < 0.27) needs.push('格挡/防守偏少（防守覆盖 ' + Math.round(defenseShare * 100) + '%）');
      if (attackShare < 0.3) needs.push('攻击/输出牌偏少');
      if (attackShare > 0.62) needs.push('攻击牌偏多，补防御/功能');
      if (deck.costCounts.high / size > 0.4 || deck.avgCost >= 1.7) needs.push('高费牌偏多，优先减费/0费/能量');
      if ((deck.needsMetrics ? deck.needsMetrics.cycle : 0) < 2) needs.push('过牌/循环偏少');
      if ((deck.needsMetrics ? deck.needsMetrics.growth : 0) < 2) needs.push('长线成长/能力牌偏少');
      if ((deck.needsMetrics ? deck.needsMetrics.aoe : 0) === 0) needs.push('缺少群攻');
      if (size >= 22) needs.push('牌组偏厚，只拿高协同牌');
    }
    const summaryBits = ['牌组 ' + size + ' 张', '攻 ' + roles.Attack + '/技 ' + roles.Skill + '/能 ' + roles.Power, '均费 ' + deck.avgCost];
    if (topTags.length) summaryBits.push('体系：' + topTags.slice(0, 3).map((t) => t.label + '×' + t.count).join('、'));
    if (needs.length) summaryBits.push('待补：' + needs.slice(0, 2).join('；'));
    return {
      size, roles, avgCost: deck.avgCost,
      attackSharePct: Math.round(attackShare * 100), defenseSharePct: Math.round(defenseShare * 100),
      costCounts: deck.costCounts, topTags, genericTop, needs,
      summary: summaryBits.join(' · '),
    };
  }

  function evaluateCandidate(cardInput, context) {
    const card = normalizeCard(cardInput);
    if (!card) return null;
    const run = context && context.run ? context.run : {};
    const deck = context && context.deckInfo ? context.deckInfo : deckProfile(run.deck || []);
    const current = parseStageText(card.cardType, card.effect, card.cost, card.exhaust);
    const reasons = [];
    const tags = new Set(current.tags);

    // --- evolution potential ---
    let maxFuture = 0;
    let futureName = '';
    const considerFuture = (s, weight) => {
      if (!s || !s.effect) return;
      const v = parseStageText(card.cardType, s.effect, s.cost != null ? s.cost : card.cost, card.exhaust).value * weight;
      if (v > maxFuture) {
        maxFuture = v;
        futureName = s.name || '';
      }
    };
    for (let k = card.stageIdx + 1; k < card.stageEffects.length; k++) considerFuture(card.stageEffects[k], 1);
    for (const f of card.megaForms || []) considerFuture(f, 0.85);
    for (const f of card.branchForms || []) considerFuture(f, 0.9);
    const hasMegaForms = !!(card.megaForms && card.megaForms.length);
    const growth = clamp(Math.max(0, maxFuture - current.value) * 0.28, 0, 3.0)
      + (card.megaCount > 0 ? (hasMegaForms ? 0.25 : 0.6) : 0);
    if (growth >= 0.8) tags.add('进化潜力');

    // --- rarity ---
    const rarity = TIER_BONUS[card.color] != null ? TIER_BONUS[card.color] : 0;

    // --- deck-level synergy (v0.7): enablers vs payoffs + deck needs ---
    let synergy = 0;
    const synReasons = [];
    const synergyBreakdown = { archetype: 0, needs: 0, relic: 0, role: 0, duplicate: 0 };
    const sp = cardSynergyProfile(card);
    // same type / pools as trainer deck
    const trainerType = String(run.trainerId || '').toLowerCase();
    const poolHit = trainerType && (card.pools || []).some((p) => String(p).toLowerCase() === trainerType);
    if (poolHit) {
      synergy += 0.6;
      synergyBreakdown.archetype += 0.6;
      synReasons.push('同系卡，契合训练家流派');
    } else if (card.primaryType && (deck.typeCounts[card.primaryType] || 0) >= 2) {
      synergy += 0.25;
      synergyBreakdown.archetype += 0.25;
    }

    // Tag synergies: an enabler is worth more when the deck already has
    // payoffs that consume it; a payoff needs existing enablers. This is the
    // core of "pick for the deck, not for the standalone tier list".
    const deckEnablers = deck.enablerCounts || {};
    const deckPayoffs = deck.payoffCounts || {};
    let tagFit = 0;
    const complementLabels = [];
    const supportedLabels = [];
    for (const tag of sp.enablers) {
      const pay = deckPayoffs[tag] || 0;
      if (pay > 0) {
        tagFit += Math.min(1.35, 0.5 + 0.24 * Math.min(pay, 4));
        complementLabels.push(SYNERGY_LABELS[tag] || tag);
      }
      if ((deckEnablers[tag] || 0) >= 6) tagFit -= 0.12;
    }
    for (const tag of sp.payoffs) {
      const en = deckEnablers[tag] || 0;
      const pay = deckPayoffs[tag] || 0;
      if (en > 0) {
        tagFit += Math.min(1.7, 0.6 + 0.27 * Math.min(en, 5)) / (1 + pay * 0.2);
        supportedLabels.push(SYNERGY_LABELS[tag] || tag);
      } else {
        tagFit -= 0.9;
        synReasons.push('需要' + (SYNERGY_LABELS[tag] || tag) + '配合，牌组目前缺少前置');
      }
    }
    tagFit = Math.min(4.2, tagFit);
    if (tagFit > 0.25) {
      synergy += tagFit;
      synergyBreakdown.archetype += tagFit;
      if (complementLabels.length) synReasons.push('与牌组 ' + complementLabels.slice(0, 2).join('、') + ' 体系互补');
      if (supportedLabels.length) synReasons.push('牌组已有 ' + supportedLabels.slice(0, 2).join('、') + ' 配合');
    }
    // If the deck already leans heavily into an archetype, cards outside it
    // should not be drafted merely because their standalone tier is high.
    const domainTags = ['burn', 'poison', 'parasite', 'debuff', 'exhaust', 'retain', 'airborne', 'tailwind', 'sun', 'rain', 'sand', 'snow', 'electric_field', 'psychic_field', 'grass_field', 'mist_field', 'highcost', 'zero'];
    const topDeckTag = domainTags.map((k) => [k, deck.tagCounts ? (deck.tagCounts[k] || 0) : 0]).sort((a, b) => b[1] - a[1])[0];
    if (topDeckTag && topDeckTag[1] >= 5) {
      if (sp.tags.includes(topDeckTag[0])) {
        synergy += 0.35;
        synergyBreakdown.archetype += 0.35;
      } else {
        synergy -= 0.25;
        if (topDeckTag[1] >= 8) synReasons.push('与当前主体系（' + (SYNERGY_LABELS[topDeckTag[0]] || topDeckTag[0]) + '×' + topDeckTag[1] + '）关联较弱');
      }
    }

    // Relic + potion synergy, using the same derived mechanic tags.
    let relicSyn = 0;
    const relicStr = (run.relics || []).map((r) => (r && (r.name || '') + (r.desc || '') + (r.id || '')) || '').join(' ');
    const potionStr = (run.potions || []).map((p) => typeof p === 'string' ? p : ((p && p.name) || '')).join(' ');
    const supportStr = relicStr + ' ' + potionStr;
    if (supportStr.trim()) {
      const hitWords = [];
      for (const tag of sp.tags) {
        const words = SYNERGY_WORDS[tag] || [];
        if (words.some((w) => supportStr.includes(w))) {
          relicSyn += 0.28;
          hitWords.push(SYNERGY_LABELS[tag] || tag);
        }
      }
      if (/0费攻击牌/.test(relicStr) && card.cost === 0 && card.cardType === 'Attack') {
        relicSyn += 0.8;
        synReasons.push('与遗物的 0 费攻击牌加成契合');
      }
      if (/(Mega|超级进化)/.test(supportStr) && card.megaCount > 0) {
        relicSyn += 0.7;
        synReasons.push('已有 Mega 相关遗物/药水，契合超级进化');
      }
      relicSyn = Math.min(1.6, relicSyn);
      if (relicSyn > 0) {
        synergy += relicSyn;
        synergyBreakdown.relic = round1(relicSyn);
        if (hitWords.length) synReasons.push('与已有遗物/药水联动：' + hitWords.slice(0, 2).join('、'));
      }
    }

    // Deck needs: balance roles/curve rather than stacking the same kind of
    // high-scoring card. These bonuses are small in isolation but decide close
    // reward picks.
    let needBonus = 0;
    if (deck.size > 0) {
      const defenseShare = (deck.needsMetrics ? deck.needsMetrics.defense : 0) / deck.size;
      const attackShareNow = deck.roleCounts.Attack / deck.size;
      const hasDefense = sp.tags.includes('block') || sp.enablers.includes('heal') || card.cardType === 'Skill' || /回复|恢复/.test(card.effect);
      if (defenseShare < 0.27 && hasDefense) {
        needBonus += 0.85;
        synReasons.push('牌组格挡/防守偏少，补足短板');
      } else if (defenseShare > 0.55 && hasDefense) {
        needBonus -= 0.25;
      }
      if ((deck.needsMetrics ? deck.needsMetrics.cycle : 0) < 2 && sp.enablers.includes('cycle')) {
        needBonus += 0.55;
        synReasons.push('牌组过牌/循环不足，补循环');
      }
      if ((deck.needsMetrics ? deck.needsMetrics.growth : 0) < 2 && (card.cardType === 'Power' || sp.enablers.includes('growth'))) {
        needBonus += 0.6;
        synReasons.push('牌组缺少长线成长，补能力牌');
      } else if ((deck.needsMetrics ? deck.needsMetrics.growth : 0) >= 3 && card.cardType === 'Power') {
        needBonus -= 0.15;
      }
      if (deck.avgCost >= 1.7 || deck.costCounts.high / deck.size > 0.4) {
        if (card.cost === 0 || sp.enablers.includes('energy') || /费用\s*-\s*[12]|费用改为0|降低[^。；]*费用|减费/.test(card.effect)) {
          needBonus += 0.55;
          synReasons.push('牌组高费偏多，0费/减费/能量牌能润滑费用');
        }
      }
      if ((deck.needsMetrics ? deck.needsMetrics.aoe : 0) === 0 && sp.tags.includes('aoe')) {
        needBonus += 0.45;
        synReasons.push('牌组缺少群攻');
      }
      if (deck.size >= 22 && tagFit < 0.5) {
        needBonus -= Math.min(0.8, (deck.size - 20) * 0.1);
        synReasons.push('牌组已较厚，低协同新牌会稀释抽牌');
      }
    }
    needBonus = clamp(needBonus, -0.8, 2.2);
    synergy += needBonus;
    synergyBreakdown.needs = round1(needBonus);
    // duplicates
    let duplicatePenalty = 0;
    const dupCount = deck.idCounts.get(card.id) || 0;
    if (dupCount >= 2) {
      duplicatePenalty = -Math.min(3, (dupCount - 1) * 0.9);
      synReasons.push('牌组已有 ' + dupCount + ' 张同名卡，边际收益递减');
    }
    synergyBreakdown.duplicate = round1(duplicatePenalty);
    // role balance
    let roleBonus = 0;
    if (deck.size > 0) {
      const attackShare = deck.roleCounts.Attack / deck.size;
      if (card.cardType === 'Attack' && attackShare > 0.62) {
        roleBonus -= 0.35;
      } else if (card.cardType === 'Power' && deck.roleCounts.Power === 0) {
        roleBonus += 0.3;
      } else if (card.cardType === 'Power' && deck.roleCounts.Power >= 5) {
        roleBonus -= 0.2;
      }
    }
    synergyBreakdown.role = round1(roleBonus);
    // HP pressure
    const hp = Number(run.hp) || 0;
    const maxHp = Number(run.maxHp) || 0;
    const hpRatio = maxHp > 0 ? hp / maxHp : 1;
    let hpBonus = 0;
    if (hpRatio < 0.45) {
      if (current.tags.has('防御') || current.tags.has('保命') || card.cardType === 'Skill') {
        hpBonus += 1.0;
        synReasons.push('血量偏低，防御/续航更关键');
      } else if (card.cardType === 'Attack' && !current.tags.has('防御')) {
        hpBonus -= 0.3;
      }
    } else if (hpRatio > 0.85 && card.cardType === 'Attack') {
      hpBonus += 0.2;
    }
    // floor / act timing
    const floor = Number(run.floor) || 0;
    let floorBonus = 0;
    if (floor >= 20) {
      if (card.cardType === 'Power' || tags.has('成长')) {
        floorBonus += 0.6;
        tags.add('后期');
      }
    } else if (floor <= 3 && card.cardType === 'Power') {
      floorBonus -= 0.2;
    }
    // ascension pressure
    if ((Number(run.ascension) || 0) >= 5 && current.tags.has('防御')) {
      floorBonus += 0.2;
    }

    const baseline = baselineForCost(card.cost);
    let net = current.value + growth + rarity + synergy + duplicatePenalty + roleBonus + hpBonus + floorBonus - baseline;

    // curses / statuses are dead draws
    if (card.isCurse || card.isStatus) {
      net = Math.min(net, -8);
      reasons.push('诅咒/状态牌（状态球）会卡手');
    }

    const score = clamp(Math.round(55 + 38 * Math.tanh(net / 14)), 1, 99);
    const deltaWin = round1(clamp(net * 0.25, -5, 7));

    // --- reasons ---
    const topParts = current.parts.slice().sort((a, b) => b.value - a.value).slice(0, 2);
    const partText = topParts.map((p) => p.label).join('，');
    if (partText) reasons.push('效果：' + partText);
    if (card.cost === 0) reasons.push('0 费，出牌灵活、费用效率高');
    else if (card.cost != null && card.cost !== 'X' && Number(card.cost) >= 3) reasons.push(card.cost + ' 费，需要高能量回合或减费支撑');
    if (growth >= 0.8) reasons.push((futureName ? '可进化为 ' + futureName + '，成长上限较高' : '后续形态/超级进化潜力高'));
    if (rarity >= 1.0) reasons.push('稀有度高，面板与后续形态较强');
    if (reasons.length < 2) reasons.push('与当前牌组费用曲线匹配');

    return {
      index: cardInput && Number.isInteger(cardInput.index) ? cardInput.index : undefined,
      card,
      net: round1(net),
      score,
      deltaWin,
      tags: Array.from(tags),
      synergyTags: sp.tags,
      enablerTags: sp.enablers,
      payoffTags: sp.payoffs,
      reasons: synReasons.concat(reasons).slice(0, 6),
      metrics: {
        value: round1(current.value),
        growth: round1(growth),
        rarity,
        synergy: round1(synergy + duplicatePenalty + roleBonus + hpBonus + floorBonus),
        baseline,
        rawNet: round1(current.value + growth + rarity - baseline),
        synergyBreakdown,
      },
    };
  }

  /**
   * Analyze all reward picks. snapshot = { run, reward }
   */
  function analyzeReward(snapshot) {
    const run = snapshot && snapshot.run ? snapshot.run : null;
    const reward = snapshot && snapshot.reward ? snapshot.reward : null;
    if (!run || !reward || !Array.isArray(reward.picks) || reward.picks.length === 0) {
      return null;
    }
    const deckInfo = deckProfile(run.deck || []);
    const context = { run, deckInfo };
    const results = [];
    reward.picks.forEach((card, idx) => {
      const evalRes = evaluateCandidate({ ...card, index: idx }, context);
      if (evalRes) results.push(evalRes);
    });
    if (!results.length) return null;
    // Rank by net (fall back to score), preserving original index for DOM mapping.
    const sorted = results.slice().sort((a, b) => b.net - a.net || a.index - b.index);
    sorted.forEach((r, i) => { r.rank = i + 1; });
    const deckDiagnosis = diagnoseDeck(run, deckInfo);
    // "Skip reward" is a real choice in the game. A high-roll card can still
    // be worse than no card when the deck is thick; set a higher bar as the
    // deck grows, calibrated on our net-score scale.
    const bestPick = sorted[0];
    let skipBar = 0.8;
    if (deckInfo.size >= 20) skipBar = 1.8;
    if (deckInfo.size >= 24) skipBar = 3.0;
    if (deckInfo.size >= 28) skipBar = 4.0;
    const skipRecommended = Number(bestPick.net) <= skipBar;
    const skipScore = clamp(Math.round(55 + 36 * Math.tanh((skipBar - Number(bestPick.net)) / 9)), 1, 99);
    const skipReasons = skipRecommended
      ? [
        '本包最高是「' + bestPick.card.name + '」，但牌组契合后净分 ' + bestPick.net + ' 低于跳过线 ' + skipBar,
        '当前牌组 ' + deckInfo.size + ' 张：低协同新牌会稀释抽牌，跳过也是构建的一部分',
      ]
      : [
        '本包有值得拿的牌：「' + bestPick.card.name + '」净分 ' + bestPick.net + ' 高于跳过线 ' + skipBar,
        '拿牌后仍建议保持攻防/费用/过牌平衡',
      ];
    const skip = { recommended: skipRecommended, score: skipScore, threshold: skipBar, reasons: skipReasons };
    return {
      method: METHOD,
      picks: sorted,
      bestIndex: sorted[0].index,
      pickCount: Number(reward.pickCount) || 1,
      deckDiagnosis,
      skip,
      disclaimer: '牌组协同启发式：同时考虑单卡价值、现有体系配合与牌组短板，并非精确胜率或唯一最优解。',
    };
  }

  /**
   * In-battle action analysis.
   * snapshot.battle is produced by the MAIN-world bridge from the live game
   * state (battle.hand / battle.enemies / battle.intents / battle.energy ...).
   * This is a greedy, one-action-ahead heuristic, not a search or exact solver.
   */
  function analyzeBattleLegacy(snapshot) {
    const b = snapshot && snapshot.battle;
    const run = (snapshot && snapshot.run) || {};
    if (!b || !Array.isArray(b.hand) || b.resolved) return null;
    const energy = Number(b.energy) || 0;
    const block = Number(b.block) || 0;
    const hp = Number(b.hp != null ? b.hp : run.hp) || 0;
    const maxHp = Number(b.maxHp != null ? b.maxHp : run.maxHp) || 0;
    const playerStatus = b.playerStatus || {};
    const playerVuln = Number(playerStatus.vuln) || 0;
    const playerWeak = Number(playerStatus.weak) || 0;
    const enemiesAll = Array.isArray(b.enemies) ? b.enemies : [];
    const enemies = enemiesAll.filter((e) => (Number(e.hp) || 0) > 0);

    // Incoming damage from the enemies' current intents.
    let incoming = 0;
    const attackerNames = [];
    for (const e of enemies) {
      const it = e.intent;
      if (!it) continue;
      if (it.type === 'atk') {
        let d = (Number(it.value) || 0) * (Number(it.hits) || 1);
        if ((Number(e.statuses && e.statuses.weak) || 0) > 0) d *= 0.75;
        if (playerVuln > 0) d *= 1.5;
        d = Math.round(d);
        if (d > 0) {
          incoming += d;
          attackerNames.push(e.name || '敌人');
        }
      }
    }
    const unblocked = Math.max(0, incoming - block);
    const danger = unblocked > 0 && unblocked >= Math.max(1, hp * 0.45);
    const actions = [];
    b.hand.forEach((raw, index) => {
      const card = normalizeCard(raw);
      if (!card) return;
      const rawCost = card.cost;
      const costNum = rawCost === 'X' ? energy : (Number.isFinite(Number(rawCost)) ? Number(rawCost) : 0);
      const playable = !raw.unplayable && !card.isCurse && !card.isStatus
        && !card.unplayable
        && (rawCost === 'X' ? energy > 0 : costNum <= energy);
      const text = card.effect || '';
      const parsed = parseStageText(card.cardType, text, card.cost, card.exhaust);
      const damage = sumDamageText(text);
      const aoe = /所有敌人|全体敌人/.test(text);
      const blockGain = sumBlockText(text);
      const reasons = [];
      let value = parsed.value;

      if (blockGain > 0) {
        if (unblocked > 0) {
          const saved = Math.min(blockGain, unblocked);
          value += saved * 0.55;
          reasons.push('可抵消约 ' + Math.round(saved) + ' 点来袭伤害');
        } else {
          value -= blockGain * 0.15;
        }
      }
      const appliesWeak = /虚弱/.test(text) && !/免疫虚弱/.test(text);
      if (appliesWeak && incoming > 0) {
        value += Math.min(incoming * 0.25, 4);
        reasons.push('虚弱可降低敌方来袭伤害');
      }

      // Can this card kill an enemy right now?
      let lethalTarget = null;
      if (damage > 0) {
        if (aoe) {
          if (enemies.length > 0 && enemies.every((e) => damage >= (Number(e.hp) || 0) + (Number(e.block) || 0))) {
            lethalTarget = '全体敌人';
          }
        } else {
          for (const e of enemies) {
            if (damage >= (Number(e.hp) || 0) + (Number(e.block) || 0)) {
              lethalTarget = e.name || '敌人';
              break;
            }
          }
        }
      }
      if (lethalTarget) {
        value += 5.5;
        reasons.push('可击杀 ' + lethalTarget);
      }

      // Target suggestion for single-target cards.
      let targetName = '';
      if (!aoe && enemies.length > 0 && (card.cardType === 'Attack' || damage > 0 || /施加/.test(text))) {
        const sortedTargets = enemies.slice().sort((a, c) => {
          const aKill = damage > 0 && damage >= (Number(a.hp) || 0) + (Number(a.block) || 0);
          const cKill = damage > 0 && damage >= (Number(c.hp) || 0) + (Number(c.block) || 0);
          if (aKill !== cKill) return aKill ? -1 : 1;
          return ((Number(a.hp) || 0) + (Number(a.block) || 0)) - ((Number(c.hp) || 0) + (Number(c.block) || 0));
        });
        targetName = sortedTargets[0].name || '';
        if (targetName) reasons.push('建议目标：' + targetName);
      }

      let net = value - costNum * 0.35;
      if (playerWeak > 0 && card.cardType === 'Attack') net -= 0.8;
      if (maxHp > 0 && hp / maxHp < 0.4 && (blockGain > 0 || /回复|恢复/.test(text))) {
        net += 0.8;
        reasons.push('血量偏低，防守/回复价值提高');
      }
      if (!playable) {
        net = -9;
        reasons.length = 0;
        if (raw.unplayable || card.unplayable) reasons.push('本回合不可打出');
        else if (rawCost === 'X') reasons.push('当前没有能量，无法打出');
        else reasons.push('能量不足（需要 ' + (rawCost != null ? rawCost : '?') + ' 点，当前 ' + energy + '）');
      } else {
        const topParts = parsed.parts.slice().sort((a, c) => c.value - a.value).slice(0, 2).map((p) => p.label).filter(Boolean);
        if (topParts.length) reasons.unshift('效果：' + topParts.join('，'));
        if (rawCost === 0) reasons.push('0 费，出牌成本低');
        if (card.exhaust) reasons.push('消耗牌，用后本场移除');
        if (danger && (blockGain > 0 || /回复|恢复/.test(text))) reasons.push('来袭伤害危险，优先防守');
      }

      const score = clamp(Math.round(55 + 36 * Math.tanh(net / 9)), 1, 99);
      const deltaWin = round1(clamp(net * 0.25, -6, 8));
      actions.push({
        index,
        uid: card.uid || raw.uid || ('hand:' + index),
        card,
        playable,
        score,
        net: round1(net),
        deltaWin,
        reasons: reasons.slice(0, 4),
        targetName,
        metrics: { value: round1(value), incoming, unblocked },
      });
    });

    const hasGoodPlay = actions.some((a) => a.playable && a.net >= 2.2);
    let endNet = unblocked > 0 ? -Math.min(6, unblocked * 0.35) : 0.6;
    if (energy > 0 && hasGoodPlay) endNet -= 1.5;
    const endReasons = [];
    if (unblocked > 0) endReasons.push('将承受约 ' + unblocked + ' 点伤害（' + attackerNames.join('、') + '）');
    else endReasons.push('本回合没有需要抵挡的直接伤害');
    if (energy > 0 && hasGoodPlay) endReasons.push('还有能量可用于出牌');
    actions.push({
      index: -1,
      uid: '__end_turn__',
      card: {
        id: '__end_turn__', name: '结束回合', cardType: 'Action', cost: null,
        primaryType: null, effect: '不打出牌，直接结束本回合', keywords: [], color: null,
        stageIdx: 0, stageCount: 1, exhaust: false, stageEffects: [],
      },
      playable: true,
      score: clamp(Math.round(55 + 36 * Math.tanh(endNet / 9)), 1, 99),
      net: round1(endNet),
      deltaWin: round1(clamp(endNet * 0.25, -6, 8)),
      reasons: endReasons,
      targetName: '',
      metrics: { value: 0, incoming, unblocked },
    });

    actions.sort((a, c) => c.net - a.net || a.index - c.index);
    actions.forEach((a, i) => { a.rank = i + 1; });
    const best = actions[0];
    return {
      method: 'battle-heuristic-v1',
      actions,
      bestIndex: best ? best.index : null,
      summary: best
        ? (best.index >= 0 ? '建议优先打出「' + best.card.name + '」' : '本回合可考虑直接结束')
        : '',
      incoming,
      unblocked,
      disclaimer: '战斗本地估值为启发式，并非精确胜率；出牌顺序与目标会随后续抽牌变化。',
    };
  }

  /**
   * Sequence-aware in-battle planner.
   *
   * The legacy version scored each card in isolation. This version:
   *  - separates unconditional effects from "若为本回合第1张牌…" bonuses;
   *  - respects "仅限本回合第1张牌" play restrictions;
   *  - simulates 顺风 (Tailwind): next card costing > 0 costs 1 less;
   *  - counts prior cards for "本战每打过牌 / 本回合每打出牌" scaling;
   *  - searches playable sequences within energy and returns the best order.
   * It is still a heuristic forward model (no card-draw simulation), not an
   * exact game engine.
   */
  function analyzeBattle(snapshot) {
    const b = snapshot && snapshot.battle;
    const run = (snapshot && snapshot.run) || {};
    if (!b || !Array.isArray(b.hand) || b.resolved) return null;
    const energy = Number(b.energy) || 0;
    const block = Number(b.block) || 0;
    const hp = Number(b.hp != null ? b.hp : run.hp) || 0;
    const maxHp = Number(b.maxHp != null ? b.maxHp : run.maxHp) || 0;
    const hpRatio = maxHp > 0 ? hp / maxHp : 1;
    const playerStatus = b.playerStatus || {};
    const playerVuln = Number(playerStatus.vuln) || 0;
    const playerWeak = Number(playerStatus.weak) || 0;
    const enemies = (Array.isArray(b.enemies) ? b.enemies : []).filter((e) => (Number(e.hp) || 0) > 0);

    let incoming = 0;
    const attackerNames = [];
    for (const e of enemies) {
      const it = e.intent;
      if (!it || it.type !== 'atk') continue;
      let d = (Number(it.value) || 0) * (Number(it.hits) || 1);
      if ((Number(e.statuses && e.statuses.weak) || 0) > 0) d *= 0.75;
      if (playerVuln > 0) d *= 1.5;
      d = Math.round(d);
      if (d > 0) {
        incoming += d;
        attackerNames.push(e.name || '敌人');
      }
    }
    const unblocked = Math.max(0, incoming - block);
    const danger = unblocked > 0 && unblocked >= Math.max(1, hp * 0.45);
    // The icon above each enemy is not only "attack". A def/buff/debuff or
    // mixed intent (e.g. attack + block / attack + status) changes who is the
    // urgent target and how much defense is needed this turn. Keep a separate
    // future-threat score for target selection and kill bonuses; only the
    // direct-damage part contributes to the block requirement.
    const enemyThreat = new Map();
    let futureThreatTotal = 0;
    for (const e of enemies) {
      const it = e.intent || {};
      const direct = it.type === 'atk' ? (Number(it.value) || 0) * (Number(it.hits) || 1) : 0;
      let future = 0;
      if (Number(it.bv) > 0) future += Number(it.bv) * 0.9;
      if (Number(it.str) > 0) future += Number(it.str) * 0.9;
      if (Number(it.allyStr) > 0) future += Number(it.allyStr) * 0.7;
      if (Number(it.thorns) > 0) future += Number(it.thorns) * 0.35;
      if (Number(it.artifact) > 0) future += Number(it.artifact) * 0.4;
      if (it.type === 'buff' && future === 0) future += 1.2;
      const statuses = (it.debuffs && it.debuffs.length) || 0;
      if (it.addStatus || Number(it.statusCount) > 0 || it.debuff || statuses) {
        future += 0.8 + (Number(it.statusCount) || 0) * 0.4 + (it.debuff ? 0.8 : 0) + statuses * 0.5;
      }
      if (Number(it.heal) > 0) future += Math.min(4, Number(it.heal) * 0.15);
      if (Number(it.allyBlock) > 0) future += Math.min(2, Number(it.allyBlock) * 0.1);
      if (Number(it.block) > 0 && it.type !== 'def') future += Math.min(2, Number(it.block) * 0.1);
      if (it.breakPlayerBlock) future += 1.5;
      future = Math.min(7, future);
      enemyThreat.set(e, { direct: round1(direct), future: round1(future), total: round1(direct + future) });
      futureThreatTotal += future;
    }
    // Mutable per-enemy state for the sequence search. Previously enemy HP
    // and block stayed at their pre-turn values for every candidate step, so
    // two attacks could not combine to a kill and a Boss awakening threshold
    // was invisible to the planner.
    const initialEnemyHp = enemies.map((e) => Math.max(0, Number(e.hp) || 0));
    const initialEnemyBlock = enemies.map((e) => Math.max(0, Number(e.block) || 0));
    const initialEnemyPhase2 = enemies.map((e) => !!e.phase2Triggered);
    const rawIntentAttackOf = (it) => (it && it.type === 'atk'
      ? (Number(it.value) || 0) * (Number(it.hits) || 1) : 0);
    const basePlayedTurn = Number(b.playedThisTurn) || 0;
    const basePlayedBattle = Number(b.playedThisBattle) || 0;
    const baseTailwind = Number(playerStatus.tailwind) || 0;

    const infos = b.hand.map((raw, index) => {
      const card = normalizeCard(raw);
      if (!card) return null;
      const rawText = String(card.effect || '');
      const firstClauses = [];
      const baseText = rawText.replace(/若(?:为)?(?:本牌|这张牌|此牌)?(?:是|为)?本回合(?:打出的)?(?:的)?第\s*[1一]\s*张牌[，,：:]?([^。；;]*)([。；;]|$)/g, (_m, body) => {
        firstClauses.push(body);
        return '';
      });
      const firstParsed = firstClauses.join('。').trim();
      const firstOnly = /仅限本回合(?:打出的)?第\s*1\s*张牌|只能作为本回合第\s*1\s*张牌打出/.test(rawText);
      const firstValue = firstParsed ? parseStageText(card.cardType, firstParsed, card.cost, card.exhaust).value : 0;
      const baseParsed = parseStageText(card.cardType, baseText, card.cost, card.exhaust);
      const scalesWithBattle = /本战每打过\s*1?\s*张牌|本战每打出过?\s*1?\s*张牌/.test(rawText);
      const scalesWithTurn = /本回合每打出过?\s*1?\s*张牌|本回合每\s*1?\s*张牌/.test(rawText);
      return {
        index, raw, card, rawText, baseText, firstParsed, firstOnly, firstValue,
        baseParsed, baseValue: baseParsed.value, scalesWithBattle, scalesWithTurn,
      };
    });

    const TYPE_ZH_EN = {
      '火': 'Fire', '水': 'Water', '草': 'Grass', '电': 'Electric', '超能': 'Psychic',
      '幽灵': 'Ghost', '龙': 'Dragon', '钢': 'Steel', '格斗': 'Fighting', '毒': 'Poison',
      '地面': 'Ground', '岩石': 'Rock', '冰': 'Ice', '飞行': 'Flying', '虫': 'Bug',
      '一般': 'Normal', '恶': 'Dark', '妖精': 'Fairy',
    };

    /**
     * Apply cost reductions that a just-played card grants to other cards in hand.
     * The real game lets the player choose targets; here we pick the highest-cost
     * eligible cards, which is usually what an optimal planner wants.
     * Mutates nextState.discounts / pending*Discount and returns applied count.
     */
    function applyHandDiscountEffects(activeText, nextState) {
      let text = activeText;
      let applied = 0;
      const replaceTake = (regex, fn) => {
        text = text.replace(regex, (...args) => {
          try { applied += fn(...args) || 0; } catch (e) { /* ignore */ }
          return '';
        });
      };
      const remainingCard = (j) => {
        const inf = infos[j];
        if (!inf || nextState.used[j]) return null;
        const rc = inf.card.cost;
        if (rc === 'X') return null;
        const bc = Number(rc) || 0;
        if (bc <= 0) return null;
        return { inf, bc };
      };

      // 1) 使手牌中所有2费以上牌本回合费用改为0
      replaceTake(/使手牌中所有\s*(\d+)\s*费以上(?:的)?牌本回合费用(?:改为|变为|降至)?\s*0/g, (_m, thr) => {
        const t = Number(thr) || 0;
        let n = 0;
        for (let j = 0; j < infos.length; j++) {
          const r = remainingCard(j);
          if (!r || r.bc < t) continue;
          nextState.discounts[j] = r.bc;
          n++;
        }
        return n;
      });

      // 2) 使手牌中N张X费以上牌本回合费用-N（黏黏宝/嗡蝠/音波龙/摩托蜥等）
      replaceTake(/使手牌中\s*(\d+)\s*张\s*(\d+)\s*费以上(?:的)?牌本回合费用\s*-\s*(\d+)/g, (_m, cnt, thr, amount) => {
        return addDiscountToBest(nextState, Number(cnt) || 1, Number(amount) || 1, (_inf, bc) => bc >= (Number(thr) || 0));
      });

      // 3) 使手牌中费用最高的1张牌…本回合费用-2（海星星/宝石海星）
      replaceTake(/使手牌中费用最高的\s*1\s*张牌[^。；]*?本回合费用\s*-\s*(\d+)/g, (_m, amount) => {
        return addDiscountToBest(nextState, 1, Number(amount) || 1, null);
      });

      // 4) 使手牌中所有牌本回合费用-1（帕路奇亚等）
      replaceTake(/使手牌中所有(?:的)?牌本回合费用\s*-\s*1|手牌中所有牌本回合费用\s*-\s*1/g, () => {
        let n = 0;
        for (let j = 0; j < infos.length; j++) {
          const r = remainingCard(j);
          if (!r) continue;
          if ((nextState.discounts[j] || 0) >= r.bc) continue;
          nextState.discounts[j] = Math.min(r.bc, (nextState.discounts[j] || 0) + 1);
          n++;
        }
        return n;
      });

      // 5) 本回合下1张（攻击）牌费用-1
      replaceTake(/下\s*1\s*张攻击牌(?:本回合)?费用\s*-\s*(\d+)/g, (_m, amount) => {
        nextState.pendingAttackDiscount += Number(amount) || 1;
        return 1;
      });
      replaceTake(/下\s*1\s*张牌(?:本回合)?费用\s*-\s*(\d+)/g, (_m, amount) => {
        nextState.pendingAnyDiscount += Number(amount) || 1;
        return 1;
      });

      // 6) 使手牌中1张（类型）牌…本回合费用-1（椰蛋树/时拉比/黏黏宝以外的单张减费）
      replaceTake(/使手牌中\s*1\s*张([^，。；]{0,10}?)牌[^。；]*?本回合费用\s*-\s*(\d+)/g, (_m, qual, amount) => {
        let pred = null;
        const tm = /(火|水|草|电|超能|幽灵|龙|钢|格斗|毒|地面|岩石|冰|飞行|虫|一般|恶|妖精)系/.exec(qual);
        if (tm) {
          const typeEn = (TYPE_ZH_EN[tm[1]] || '').toLowerCase();
          pred = (inf) => String(inf.card.primaryType || '').toLowerCase() === typeEn;
        }
        return addDiscountToBest(nextState, 1, Number(amount) || 1, pred);
      });

      // 7) 保留手牌中1张牌并使其本回合费用-1（拉帝亚斯等）
      replaceTake(/保留手牌中\s*1\s*张牌[^。；]*?并使其本回合费用\s*-\s*(\d+)/g, (_m, amount) => {
        return addDiscountToBest(nextState, 1, Number(amount) || 1, null);
      });

      // 8) 并使手牌1张牌本回合费用-1（裙儿小姐等）
      replaceTake(/并使手牌\s*1\s*张牌本回合费用\s*-\s*(\d+)/g, (_m, amount) => {
        return addDiscountToBest(nextState, 1, Number(amount) || 1, null);
      });

      return applied;
    }

    function addDiscountToBest(nextState, count, amount, predicate) {
      const picked = [];
      for (let j = 0; j < infos.length; j++) {
        const inf = infos[j];
        if (!inf || nextState.used[j]) continue;
        const rc = inf.card.cost;
        if (rc === 'X') continue;
        const bc = Number(rc) || 0;
        if (bc <= 0) continue;
        if (predicate && !predicate(inf, bc)) continue;
        picked.push({ j, bc });
      }
      picked.sort((a, c) => c.bc - a.bc || a.j - c.j);
      let applied = 0;
      for (const it of picked.slice(0, count)) {
        const cur = nextState.discounts[it.j] || 0;
        if (cur >= it.bc) continue;
        nextState.discounts[it.j] = Math.min(it.bc, cur + amount);
        applied++;
      }
      return applied;
    }

    function evaluateStep(info, state) {
      if (!info || state.used[info.index]) return null;
      const { card, raw } = info;
      if (raw.unplayable || card.unplayable || card.isCurse || card.isStatus) return null;
      const firstCard = state.playedTurn === 0;
      if (info.firstOnly && !firstCard) return null;
      const rawCost = card.cost;
      // X-cost cards with no energy resolve for X=0 (no damage, no status
      // hits) yet the parser gave them a positive fixed value. In the winning
      // run log this produced the top recommendation 10 times at 0 energy
      // (鸭嘴火兽), and the player correctly ended the turn instead.
      if (rawCost === 'X' && state.energyRemaining <= 0) return null;
      let costNum = rawCost === 'X' ? state.energyRemaining : (Number.isFinite(Number(rawCost)) ? Number(rawCost) : 0);
      const baseCost = costNum;
      // Self cost reduction such as "手牌中每有1张其他2费及以上牌费用-1".
      const selfHighCost = /手牌中每有\s*1\s*张其他\s*(\d+)\s*费及?以上牌费用\s*-\s*1/.exec(info.rawText);
      if (selfHighCost) {
        const thr = Number(selfHighCost[1]) || 2;
        let cnt = 0;
        for (let j = 0; j < infos.length; j++) {
          if (j === info.index || state.used[j] || !infos[j]) continue;
          const rc = infos[j].card.cost;
          if (rc !== 'X' && (Number(rc) || 0) >= thr) cnt++;
        }
        costNum = Math.max(0, costNum - cnt);
      }
      // Discounts stored on this card by earlier cards in the sequence.
      let usedCardDiscount = 0;
      if (rawCost !== 'X') {
        usedCardDiscount = Math.min(costNum, state.discounts[info.index] || 0);
        costNum = Math.max(0, costNum - usedCardDiscount);
      }
      let usedAnyDiscount = 0;
      if (state.pendingAnyDiscount > 0 && costNum > 0) {
        usedAnyDiscount = Math.min(state.pendingAnyDiscount, costNum);
        costNum -= usedAnyDiscount;
      }
      let usedAttackDiscount = 0;
      if (card.cardType === 'Attack' && state.pendingAttackDiscount > 0 && costNum > 0) {
        usedAttackDiscount = Math.min(state.pendingAttackDiscount, costNum);
        costNum -= usedAttackDiscount;
      }
      let usedTailwind = 0;
      if (costNum > 0 && state.tailwind > 0) {
        costNum = Math.max(0, costNum - 1);
        usedTailwind = 1;
      }
      if (costNum > state.energyRemaining) return null;
      const activeText = firstCard && info.firstParsed ? (info.baseText + ' ' + info.firstParsed) : info.baseText;
      let value = info.baseValue + (firstCard ? info.firstValue : 0);
      if (info.scalesWithBattle && state.playedBattle > 0) value += Math.min(4, state.playedBattle * 0.9);
      if (info.scalesWithTurn && state.playedTurn > 0) value += Math.min(3, state.playedTurn * 0.8);

      // 蓄势: parseStageText baked 1.8/stack as a generic buff; remove it and
      // instead credit the actual bonus on the next Attack card in sequence.
      const vigorMatch = /获得\s*(\d+)\s*点\s*蓄势/.exec(activeText);
      const gainedVigor = vigorMatch ? (Number(vigorMatch[1]) || 0) : 0;
      if (gainedVigor) value -= gainedVigor * 1.8;
      let vigorUsed = 0;
      if (card.cardType === 'Attack' && state.vigor > 0) {
        vigorUsed = state.vigor;
        value += vigorUsed * 0.95;
      }

      // Pending "next card is played twice / extra trigger" effects.
      const useGeneralDouble = !!state.doubleNext;
      const useAttackDouble = !useGeneralDouble && !!state.doubleNextAttack && card.cardType === 'Attack';
      const useZeroDouble = !useGeneralDouble && !useAttackDouble && !!state.doubleNextZero && baseCost === 0;
      const useLowDouble = !useGeneralDouble && !useAttackDouble && !useZeroDouble && !!state.doubleNextLow && baseCost > 0 && baseCost <= 1;
      const usedDouble = useGeneralDouble || useAttackDouble || useZeroDouble || useLowDouble;
      if (usedDouble) value += Math.max(0, value) * 0.8;

      const blockGain = sumBlockText(activeText);
      let remUnblocked = state.unblockedRemaining;
      if (blockGain > 0) {
        if (remUnblocked > 0) {
          const saved = Math.min(blockGain, remUnblocked);
          value += saved * 0.55;
          remUnblocked = Math.max(0, remUnblocked - saved);
        } else {
          value -= blockGain * 0.15;
        }
      }
      const appliesWeak = /虚弱/.test(activeText) && !/免疫虚弱/.test(activeText);
      let weakMitigated = state.weakMitigated;
      if (appliesWeak && incoming > 0 && !weakMitigated) {
        value += Math.min(incoming * 0.25, 4);
        weakMitigated = true;
      }
      if (hpRatio < 0.4 && (blockGain > 0 || /回复|恢复/.test(activeText))) value += 0.8;
      if (playerWeak > 0 && card.cardType === 'Attack') value -= 0.8;
      value -= costNum * 0.08;

      const damage = sumDamageText(activeText);
      const aoe = /所有敌人|全体敌人/.test(activeText);
      const enemyHpAfter = (state.enemyHp || initialEnemyHp).slice();
      const enemyBlockAfter = (state.enemyBlock || initialEnemyBlock).slice();
      const enemyPhase2After = (state.enemyPhase2 || initialEnemyPhase2).slice();
      const phase2Targets = [];
      const applyDamageToEnemy = (idx, amount) => {
        if (!(enemyHpAfter[idx] > 0) || amount <= 0) return;
        const absorbed = Math.min(enemyBlockAfter[idx] || 0, amount);
        enemyBlockAfter[idx] = Math.max(0, (enemyBlockAfter[idx] || 0) - absorbed);
        enemyHpAfter[idx] = Math.max(0, enemyHpAfter[idx] - (amount - absorbed));
        if (enemyHpAfter[idx] <= 0) return;
        const e = enemies[idx];
        if (!enemyPhase2After[idx] && Array.isArray(e.phase2Intents) && e.phase2Intents.length
          && (Number(e.maxHp) || 0) > 0 && enemyHpAfter[idx] <= (Number(e.maxHp) || 0) * 0.5) {
          // Mirrors the game's awakening rule: at <=50% HP the Boss clears
          // its statuses, may heal/gain block, and swaps to phase2Intents[0].
          enemyPhase2After[idx] = true;
          phase2Targets.push(e.name || '敌人');
          const spec = e.phase2Spec || {};
          if (Number(spec.heal) > 0) enemyHpAfter[idx] = Math.min(Number(e.maxHp) || enemyHpAfter[idx], enemyHpAfter[idx] + Number(spec.heal));
          if (Number(spec.block) > 0) enemyBlockAfter[idx] += Number(spec.block);
          const oldAtk = rawIntentAttackOf(e.intent);
          const newAtk = rawIntentAttackOf(e.phase2Intents[0]);
          const deltaAtk = newAtk - oldAtk;
          if (deltaAtk >= 0) remUnblocked += deltaAtk;
          else remUnblocked = Math.max(0, remUnblocked + deltaAtk);
        }
      };
      let lethalTarget = null;
      let lethalFuture = 0;
      const damageHits = damageHitsFromText(activeText);
      const hitSequence = damageHits.length ? damageHits : (damage > 0 ? [damage] : []);
      if (damage > 0) {
        const aliveBefore = enemyHpAfter.map((h, i) => (h > 0 ? i : -1)).filter((i) => i >= 0);
        if (aoe) {
          // Multi-hit attacks trigger the Boss awakening after each hit, not
          // once after the aggregated hit. Apply the parsed hits in order so
          // a heal/block gained mid-card actually absorbs later hits.
          for (const hitAmount of hitSequence) {
            const aliveNow = enemyHpAfter.map((h, i) => (h > 0 ? i : -1)).filter((i) => i >= 0);
            for (const i of aliveNow) applyDamageToEnemy(i, hitAmount);
          }
          let killedFuture = 0;
          let killedName = '';
          for (const i of aliveBefore) {
            if (enemyHpAfter[i] <= 0) {
              const f = (enemyThreat.get(enemies[i]) || { future: 0 }).future;
              if (f >= killedFuture) { killedFuture = f; killedName = enemies[i].name || '敌人'; }
            }
          }
          if (killedName) { lethalTarget = killedName; lethalFuture = killedFuture; }
        } else {
          const ti = aliveBefore.slice().sort((a, c) => {
            const effA = enemyHpAfter[a] + enemyBlockAfter[a];
            const effC = enemyHpAfter[c] + enemyBlockAfter[c];
            const killA = damage >= effA;
            const killC = damage >= effC;
            if (killA !== killC) return killA ? -1 : 1;
            const ta = (enemyThreat.get(enemies[a]) || { total: 0 }).total;
            const tc = (enemyThreat.get(enemies[c]) || { total: 0 }).total;
            if (Math.abs(ta - tc) > 0.01) return tc - ta;
            return effA - effC;
          })[0];
          if (ti !== undefined) {
            for (const hitAmount of hitSequence) applyDamageToEnemy(ti, hitAmount);
            if (enemyHpAfter[ti] <= 0) {
              lethalTarget = enemies[ti].name || '敌人';
              lethalFuture = (enemyThreat.get(enemies[ti]) || { future: 0 }).future;
            }
          }
        }
      }
      if (lethalTarget) value += 5.5 + Math.min(2.4, lethalFuture * 0.35);

      let energyAfter = Math.max(0, state.energyRemaining - costNum);
      const eg = /获得\s*(\d+)\s*点能量/.exec(activeText);
      if (eg) energyAfter = Math.min(9, energyAfter + (Number(eg[1]) || 0));
      let tailwindAfter = Math.max(0, state.tailwind - usedTailwind);
      const tw = /获得\s*(\d+)\s*层\s*顺风/.exec(activeText);
      if (tw) tailwindAfter += Number(tw[1]) || 0;

      const nextUsed = state.used.slice();
      nextUsed[info.index] = true;
      const nextState = {
        energyRemaining: energyAfter, tailwind: tailwindAfter,
        playedTurn: state.playedTurn + 1, playedBattle: state.playedBattle + 1,
        unblockedRemaining: remUnblocked, weakMitigated,
        discounts: state.discounts.slice(),
        used: nextUsed,
        pendingAnyDiscount: state.pendingAnyDiscount - usedAnyDiscount,
        pendingAttackDiscount: state.pendingAttackDiscount - usedAttackDiscount,
        vigor: (vigorUsed > 0 ? 0 : state.vigor) + gainedVigor,
        doubleNext: state.doubleNext && !useGeneralDouble,
        doubleNextAttack: state.doubleNextAttack && !useAttackDouble,
        doubleNextZero: state.doubleNextZero && !useZeroDouble,
        doubleNextLow: state.doubleNextLow && !useLowDouble,
        enemyHp: enemyHpAfter, enemyBlock: enemyBlockAfter, enemyPhase2: enemyPhase2After,
      };

      // Pending extra-play / extra-trigger effects granted to subsequent cards.
      let grantsDouble = false;
      let grantsDoubleAttack = false;
      let grantsDoubleZero = false;
      let grantsDoubleLow = false;
      const gd = /下\s*1\s*张([^，。；]{0,10}?)牌[^。；]{0,8}?(?:额外打出\s*1\s*次|打出\s*2\s*次|额外触发\s*1\s*次)/.exec(activeText);
      if (gd) {
        if (/额外打出\s*1\s*次|再次打出|额外触发/.test(activeText)) value -= 1.8;
        const qual = gd[1] || '';
        if (/攻击/.test(qual)) grantsDoubleAttack = true;
        else if (/0\s*费|零费/.test(qual)) grantsDoubleZero = true;
        else if (/1\s*费以下/.test(qual)) grantsDoubleLow = true;
        else grantsDouble = true;
      }
      if (grantsDouble) nextState.doubleNext = true;
      if (grantsDoubleAttack) nextState.doubleNextAttack = true;
      if (grantsDoubleZero) nextState.doubleNextZero = true;
      if (grantsDoubleLow) nextState.doubleNextLow = true;

      const appliedDiscounts = applyHandDiscountEffects(activeText, nextState);
      return {
        value, firstCard, effectiveCost: costNum, usedTailwind, usedCardDiscount,
        usedAnyDiscount, usedAttackDiscount, activeText,
        blockGain, damage, aoe, lethalTarget, phase2Targets,
        gainedVigor, vigorUsed, usedDouble,
        grantsDouble: grantsDouble || grantsDoubleAttack || grantsDoubleZero || grantsDoubleLow,
        appliedDiscounts, nextState,
      };
    }

    const startState = {
      energyRemaining: energy, tailwind: baseTailwind,
      playedTurn: basePlayedTurn, playedBattle: basePlayedBattle,
      unblockedRemaining: unblocked, weakMitigated: false,
      discounts: new Array(infos.length).fill(0),
      used: new Array(infos.length).fill(false),
      pendingAnyDiscount: 0, pendingAttackDiscount: 0,
      vigor: Number(playerStatus.vigor) || 0,
      doubleNext: false, doubleNextAttack: false, doubleNextZero: false, doubleNextLow: false,
      enemyHp: initialEnemyHp.slice(), enemyBlock: initialEnemyBlock.slice(), enemyPhase2: initialEnemyPhase2.slice(),
    };
    // Sequences used to be ranked by the sum of their card values alone. The
    // incoming-damage penalty only existed on the standalone "结束回合"
    // action, so the planner could prefer an attack that left the player at
    // lethal HP over a block that would survive. Put the end-of-turn penalty
    // into every DFS candidate, and make going from lethal to surviving
    // strictly dominate any raw damage/setup value.
    const survivalPenalty = (remainingUnblocked) => {
      if (!(remainingUnblocked > 0)) return 0;
      if (hp > 0 && remainingUnblocked >= hp) {
        return 18 + Math.min(12, remainingUnblocked - hp);
      }
      return Math.min(6, remainingUnblocked * 0.35);
    };
    let bestValue = -survivalPenalty(startState.unblockedRemaining);
    let bestSeq = [];
    let nodes = 0;
    const MAX_NODES = 8000;
    function dfs(seq, total, state) {
      nodes++;
      if (nodes > MAX_NODES) return;
      const nodeValue = total - survivalPenalty(state.unblockedRemaining);
      if (nodeValue > bestValue + 1e-9) {
        bestValue = nodeValue;
        bestSeq = seq.slice();
      }
      if (state.enemyHp && state.enemyHp.length && !state.enemyHp.some((h) => h > 0)) return;
      if (seq.length >= Math.min(9, infos.length)) return;
      const triedIds = new Set();
      const cands = [];
      for (let i = 0; i < infos.length; i++) {
        const info = infos[i];
        if (!info || state.used[i]) continue;
        if (triedIds.has(info.card.id)) continue;
        const ev = evaluateStep(info, state);
        if (!ev) continue;
        triedIds.add(info.card.id);
        cands.push({ i, info, ev });
      }
      cands.sort((a, c) => c.ev.value - a.ev.value);
      for (const cand of cands) {
        if (nodes > MAX_NODES) return;
        seq.push({ index: cand.i, ev: cand.ev });
        dfs(seq, total + cand.ev.value, cand.ev.nextState);
        seq.pop();
      }
    }
    dfs([], 0, startState);

    const planMap = new Map();
    bestSeq.forEach((step, i) => planMap.set(step.index, { step: i + 1, ev: step.ev }));
    const actions = [];
    infos.forEach((info) => {
      if (!info) return;
      const initialEv = evaluateStep(info, startState);
      const planEntry = planMap.get(info.index) || null;
      const playable = planEntry ? true : !!initialEv;
      const value = planEntry ? planEntry.ev.value : (initialEv ? initialEv.value : -9);
      const reasons = [];
      const rawCard = info.card;
      const rawCost = rawCard.cost;
      const activeText = initialEv ? initialEv.activeText : info.baseText;
      const damage = initialEv ? initialEv.damage : sumDamageText(activeText);
      const aoe = initialEv ? initialEv.aoe : /所有敌人|全体敌人/.test(activeText);
      const blockGain = sumBlockText(activeText);

      if (planEntry) {
        if (planEntry.ev.firstCard && info.firstParsed) reasons.push('本回合首张牌触发额外效果：' + info.firstParsed.slice(0, 46));
        if (info.firstOnly) reasons.push('仅限本回合首张牌，已排在首位');
        if (planEntry.ev.usedTailwind) reasons.push('顺风使本张费用 -1（实付 ' + planEntry.ev.effectiveCost + ' 费）');
        if (planEntry.ev.usedAnyDiscount || planEntry.ev.usedAttackDiscount || planEntry.ev.usedCardDiscount) reasons.push('手牌减费使本张少付 ' + ((planEntry.ev.usedAnyDiscount || 0) + (planEntry.ev.usedAttackDiscount || 0) + (planEntry.ev.usedCardDiscount || 0)) + ' 费');
        if (planEntry.ev.appliedDiscounts) reasons.push('使手牌中 ' + planEntry.ev.appliedDiscounts + ' 张牌本回合减费');
        if (planEntry.ev.gainedVigor) reasons.push('获得 ' + planEntry.ev.gainedVigor + ' 点蓄势（下一张攻击牌受益）');
        if (planEntry.ev.vigorUsed) reasons.push('消耗蓄势使本张攻击 +' + planEntry.ev.vigorUsed + ' 伤害');
        if (planEntry.ev.usedDouble) reasons.push('额外打出/额外触发，本张效果翻倍');
        if (planEntry.ev.grantsDouble) reasons.push('使下一张牌额外打出/额外触发');
        const topParts = info.baseParsed.parts.slice().sort((a, c) => c.value - a.value).slice(0, 2).map((p) => p.label).filter(Boolean);
        if (topParts.length) reasons.unshift('效果：' + topParts.join('，'));
      } else if (info.firstParsed && basePlayedTurn > 0) {
        reasons.push('首张牌效果已无法触发（本回合已出过牌）');
      } else if (info.firstParsed) {
        reasons.push('若作为本回合第1张牌可额外触发：' + info.firstParsed.slice(0, 40));
      }

      if (initialEv) {
        if (initialEv.lethalTarget) reasons.push('可击杀 ' + initialEv.lethalTarget);
        if (blockGain > 0 && unblocked > 0) {
          const saved = Math.min(blockGain, unblocked);
          if (saved > 0) reasons.push('可抵消约 ' + Math.round(saved) + ' 点来袭伤害');
        }
        const appliesWeak = /虚弱/.test(activeText) && !/免疫虚弱/.test(activeText);
        if (appliesWeak && incoming > 0) reasons.push('虚弱可降低敌方来袭伤害');
        if (rawCost === 0) reasons.push('0 费，不占能量');
        if (rawCost === 'X') reasons.push('X 费牌，会消耗当前能量');
        if (rawCard.exhaust) reasons.push('消耗牌，用后本场移除');
        if (danger && (blockGain > 0 || /回复|恢复/.test(activeText))) reasons.push('来袭伤害危险，防守优先');
      } else if (info.firstOnly && basePlayedTurn > 0) {
        reasons.push('仅限本回合第一张牌，当前已不是首张');
      } else if (rawCost === 'X' && energy <= 0) {
        reasons.push('当前没有能量，无法打出');
      } else {
        reasons.push('能量不足（需要 ' + (rawCost != null ? rawCost : '?') + ' 点，当前 ' + energy + '）');
      }

      // Target suggestion for single-target cards.
      let targetName = '';
      if (!aoe && enemies.length > 0 && (rawCard.cardType === 'Attack' || damage > 0 || /施加/.test(info.rawText))) {
        const sortedTargets = enemies.slice().sort((a, c) => {
          const aKill = damage > 0 && damage >= (Number(a.hp) || 0) + (Number(a.block) || 0);
          const cKill = damage > 0 && damage >= (Number(c.hp) || 0) + (Number(c.block) || 0);
          if (aKill !== cKill) return aKill ? -1 : 1;
          const aThreat = (enemyThreat.get(a) || { total: 0 }).total;
          const cThreat = (enemyThreat.get(c) || { total: 0 }).total;
          if (Math.abs(aThreat - cThreat) > 0.01) return cThreat - aThreat;
          return ((Number(a.hp) || 0) + (Number(a.block) || 0)) - ((Number(c.hp) || 0) + (Number(c.block) || 0));
        });
        targetName = sortedTargets[0].name || '';
        if (targetName) reasons.push('建议目标：' + targetName);
      }

      actions.push({
        index: info.index,
        uid: rawCard.uid || info.raw.uid || ('hand:' + info.index),
        card: rawCard,
        playable,
        inPlan: !!planEntry,
        planStep: planEntry ? planEntry.step : null,
        score: clamp(Math.round(55 + 36 * Math.tanh(value / 9)), 1, 99),
        net: round1(value),
        deltaWin: round1(clamp(value * 0.25, -6, 8)),
        reasons: reasons.slice(0, 5),
        targetName,
        metrics: { value: round1(value), incoming, unblocked, planStep: planEntry ? planEntry.step : null },
      });
    });

    const hasHandPlan = bestSeq.length > 0;
    const endValue = hasHandPlan ? -Math.max(1.2, unblocked * 0.2) : (unblocked > 0 ? -Math.min(6, unblocked * 0.35) : 0.6);
    const endReasons = [];
    if (unblocked > 0) endReasons.push('将承受约 ' + unblocked + ' 点伤害（' + attackerNames.join('、') + '）');
    else endReasons.push('本回合没有需要抵挡的直接伤害');
    if (hasHandPlan) endReasons.push('还有更好的出牌顺序可用');
    actions.push({
      index: -1,
      uid: '__end_turn__',
      card: {
        id: '__end_turn__', name: '结束回合', cardType: 'Action', cost: null,
        primaryType: null, effect: '不打出牌，直接结束本回合', keywords: [], color: null,
        stageIdx: 0, stageCount: 1, exhaust: false, stageEffects: [],
      },
      playable: true,
      inPlan: !hasHandPlan,
      planStep: hasHandPlan ? null : 1,
      score: clamp(Math.round(55 + 36 * Math.tanh(endValue / 9)), 1, 99),
      net: round1(endValue),
      deltaWin: round1(clamp(endValue * 0.25, -6, 8)),
      reasons: endReasons,
      targetName: '',
      metrics: { value: 0, incoming, unblocked },
    });

    actions.sort((a, c) => {
      if (a.inPlan !== c.inPlan) return a.inPlan ? -1 : 1;
      if (a.inPlan && c.inPlan) return (a.planStep || 0) - (c.planStep || 0);
      if (a.index < 0) return 1;
      if (c.index < 0) return -1;
      return c.net - a.net || a.index - c.index;
    });
    actions.forEach((a, i) => { a.rank = i + 1; });
    const planNames = bestSeq.map((step) => infos[step.index] && infos[step.index].card.name).filter(Boolean);
    const phase2Warnings = enemies.filter((e) => !e.phase2Triggered && Array.isArray(e.phase2Intents) && e.phase2Intents.length)
      .map((e) => ({
        name: e.name || '敌人',
        atHp: Math.ceil((Number(e.maxHp) || 0) * 0.5),
        nextIntent: e.phase2Intents[0] || null,
        heal: Number(e.phase2Spec && e.phase2Spec.heal) || 0,
        block: Number(e.phase2Spec && e.phase2Spec.block) || 0,
        str: Number(e.phase2Spec && e.phase2Spec.str) || 0,
      }));
    // Potions are suggestions only for now (not part of the multi-card DFS):
    // read their visible effect text and judge against the current damage gap.
    const potionAdvice = (Array.isArray(run.potions) ? run.potions : []).map((p, index) => {
      const name = String(p && (p.name || p.id) || p || '药水');
      const text = name + ' ' + String((p && (p.desc || p.description)) || '');
      if (/仅可在战斗外|只能在战斗外|非战斗时|战斗外使用|不可在战斗/.test(text)) return null;
      let value = 0;
      let reasons = [];
      let m;
      m = /(?:获得|增加)\s*(\d+)\s*点?\s*(?:格挡|护盾)/.exec(text);
      if (m && unblocked > 0) {
        const gain = Math.min(Number(m[1]) || 0, unblocked);
        value += gain * 1.2 + (gain >= unblocked ? 1.2 : 0);
        reasons.push('格挡约 ' + gain + ' 点来袭伤害');
      }
      m = /(?:回复|恢复|治疗)\s*(\d+)\s*点?\s*(?:HP|生命值?)/i.exec(text);
      if (m) {
        const gain = Math.min(Number(m[1]) || 0, Math.max(0, maxHp - hp));
        if (gain > 0) { value += gain * (hp / Math.max(1, maxHp) < 0.5 ? 0.9 : 0.4); reasons.push('回复 ' + gain + ' HP'); }
      }
      m = /(?:获得|得到|回复)\s*(\d+)\s*点能量/.exec(text);
      if (m) { value += (Number(m[1]) || 0) * 4.8; reasons.push('能量 +' + m[1]); }
      m = /(?:抽|抽取)\s*(\d+)\s*张牌/.exec(text);
      if (m) { value += (Number(m[1]) || 0) * 2.2; reasons.push('抽 ' + m[1] + ' 张牌'); }
      m = /造成\s*(\d+)\s*点伤害/.exec(text);
      if (m) {
        const dmg = Number(m[1]) || 0;
        value += dmg * 0.85;
        if (enemies.some((e) => dmg >= (Number(e.hp) || 0) + (Number(e.block) || 0))) { value += 2.2; reasons.push('可击杀敌人'); }
        reasons.push('伤害 ' + dmg);
      }
      if (/(?:获得|增加|提升).{0,8}(?:力量|敏捷)|(?:力量|敏捷).{0,4}\+\s*\d+/.test(text)) { value += 1.8; reasons.push('获得力量/敏捷'); }
      if (/施加|造成/.test(text) && /灼伤|中毒|易伤|虚弱/.test(text)) { value += 0.7; reasons.push('附带负面状态'); }
      if (/清除.{0,8}负面|免疫.{0,8}负面/.test(text)) { value += 0.8; reasons.push('净化/免疫负面'); }
      if (value < 0.3) return null;
      return {
        index, id: String(p && p.id || ''), name,
        value: round1(value),
        reasons: reasons.slice(0, 3),
      };
    }).filter(Boolean).sort((a, b) => b.value - a.value).slice(0, 3);

    return {
      method: 'battle-sequence-heuristic-v2',
      actions,
      bestIndex: hasHandPlan ? bestSeq[0].index : -1,
      planIndices: bestSeq.map((step) => step.index),
      planSteps: bestSeq.map((step) => ({
        index: step.index,
        name: infos[step.index] && infos[step.index].card.name || '',
        lethalTarget: step.ev.lethalTarget || null,
        phase2Targets: step.ev.phase2Targets || [],
        enemyHpAfter: (step.ev.nextState.enemyHp || []).slice(),
        enemyBlockAfter: (step.ev.nextState.enemyBlock || []).slice(),
      })),
      summary: hasHandPlan ? '建议顺序：' + planNames.join(' → ') : '建议结束回合',
      incoming,
      unblocked,
      futureThreat: round1(futureThreatTotal),
      intentThreat: enemies.map((e) => ({ name: e.name || '', type: (e.intent && e.intent.type) || '', ...(enemyThreat.get(e) || { direct: 0, future: 0, total: 0 }) })),
      phase2Warnings,
      potionAdvice,
      disclaimer: '战斗顺序由启发式序列搜索得出（含首张牌条件/顺风/能量约束），仍非精确胜率；抽牌结果与未模拟的卡牌互动可能改变最优解。',
    };
  }

  function evaluateRelicOffer(item, run, deckInfo) {
    const name = String(item && item.name || '');
    const desc = String(item && item.desc || '');
    const t = name + ' ' + desc;
    const reasons = [];
    let value = 2.2;
    if (/每回合|每当|回合开始|回合结束/.test(t)) value += 1.5;
    if (/能量|费用/.test(t)) value += 2.0;
    if (/抽牌|抽取|抽\s*\d+\s*张/.test(t)) value += 1.6;
    if (/格挡|护盾/.test(t)) value += 1.0;
    if (/力量|敏捷|伤害|攻击/.test(t)) value += 1.0;
    if (/回复|最大生命|生命上限/.test(t)) value += 0.9;
    if (/灼伤|中毒|寄生|冻伤|易伤|虚弱/.test(t)) value += 0.9;
    if (/商店|金币|价格|折扣/.test(t)) value += 0.5;
    if (/战斗开始|开局|首回合/.test(t)) value += 0.8;
    let synergy = 0;
    const kwCounts = (deckInfo && deckInfo.keywordCounts) || {};
    for (const kw of ['灼伤', '中毒', '寄生', '易伤', '虚弱', '冻伤', '力量', '敏捷', '格挡', '能量', '抽牌']) {
      if (t.includes(kw) && (kwCounts[kw] || 0) >= 2) {
        synergy += 0.8;
        reasons.push('与牌组 ' + kw + ' 体系协同');
      }
    }
    value += Math.min(2.4, synergy);
    const owned = (run && run.relics || []).some((r) => r && r.id === item.id);
    if (owned) {
      value = -4;
      reasons.unshift('已拥有同名遗物');
    } else if (desc) {
      reasons.unshift('效果：' + desc.slice(0, 72));
    }
    const score = clamp(Math.round(55 + 36 * Math.tanh(value / 9)), 1, 99);
    return { net: round1(value), score, deltaWin: round1(clamp(value * 0.25, -5, 7)), reasons: reasons.slice(0, 3) };
  }

  function evaluatePotionOffer(item, run, deckInfo) {
    const desc = String(item && item.desc || '');
    const t = String(item && item.name || '') + ' ' + desc;
    const reasons = [];
    let value = 2.0;
    if (/能量/.test(t)) value += 1.8;
    if (/抽牌|抽取/.test(t)) value += 1.3;
    if (/格挡|护盾|伤害|攻击/.test(t)) value += 0.9;
    if (/回复|生命/.test(t)) value += 0.8;
    if (/复活|免死|闪避|无敌|复制|稀有/.test(t)) value += 1.0;
    if (/灼伤|中毒|易伤|虚弱|麻痹|催眠|冻伤/.test(t)) value += 0.6;
    const slots = Number(run && run.potionSlots) || 0;
    const held = Number(run && run.potionCount) || 0;
    if (slots > 0 && held >= slots) {
      value = -1;
      reasons.unshift('药水栏已满，可能需要先使用或丢弃一瓶');
    } else if (desc) {
      reasons.unshift('效果：' + desc.slice(0, 72));
    }
    const score = clamp(Math.round(55 + 36 * Math.tanh(value / 9)), 1, 99);
    return { net: round1(value), score, deltaWin: round1(clamp(value * 0.25, -5, 7)), reasons: reasons.slice(0, 3) };
  }

  /**
   * Shop recommendation. snapshot.shop is normalized by the MAIN-world bridge.
   * Offers from all three categories are valued with the same rough utility
   * scale, then a small 0/1 knapsack picks the best bundle inside the gold
   * budget. This is still a heuristic, not a calibrated economic model.
   */
  function analyzeShop(snapshot) {
    const run = (snapshot && snapshot.run) || {};
    const shop = snapshot && snapshot.shop;
    if (!shop) return null;
    const gold = Number(shop.gold != null ? shop.gold : run.gold) || 0;
    const deckInfo = deckProfile(run.deck || []);
    const offers = [];
    let globalIndex = 0;

    (Array.isArray(shop.cards) ? shop.cards : []).forEach((c, pos) => {
      if (!c || c.sold) return;
      const shopIndex = Number.isInteger(c.shopIndex) ? c.shopIndex : pos;
      const ev = evaluateCandidate(Object.assign({}, c, { index: shopIndex }), { run, deckInfo });
      if (!ev) return;
      const price = Math.max(0, Number(c.price) || 0);
      offers.push({
        index: globalIndex++, kind: 'card', shopIndex,
        id: c.id, name: c.name, price, affordable: price <= gold,
        score: ev.score, net: ev.net, deltaWin: ev.deltaWin, reasons: ev.reasons,
        effect: c.effect || '', card: c,
        meta: [c.cost != null ? c.cost + '费' : '', CARD_TYPE_ZH[c.cardType] || c.cardType || '', TYPE_ZH[c.primaryType] || c.primaryType || '', c.color || ''].filter(Boolean).join(' · '),
      });
    });
    (Array.isArray(shop.relics) ? shop.relics : []).forEach((r, pos) => {
      if (!r || r.sold) return;
      const shopIndex = Number.isInteger(r.shopIndex) ? r.shopIndex : pos;
      const ev = evaluateRelicOffer(r, run, deckInfo);
      const price = Math.max(0, Number(r.price) || 0);
      offers.push({
        index: globalIndex++, kind: 'relic', shopIndex,
        id: r.id, name: r.name, price, affordable: price <= gold,
        score: ev.score, net: ev.net, deltaWin: ev.deltaWin, reasons: ev.reasons,
        effect: r.desc || '', card: null, meta: '遗物',
      });
    });
    (Array.isArray(shop.potions) ? shop.potions : []).forEach((p, pos) => {
      if (!p || p.sold) return;
      const shopIndex = Number.isInteger(p.shopIndex) ? p.shopIndex : pos;
      const ev = evaluatePotionOffer(p, run, deckInfo);
      const price = Math.max(0, Number(p.price) || 0);
      offers.push({
        index: globalIndex++, kind: 'potion', shopIndex,
        id: p.id, name: p.name, price, affordable: price <= gold,
        score: ev.score, net: ev.net, deltaWin: ev.deltaWin, reasons: ev.reasons,
        effect: p.desc || '', card: null, meta: '药水',
      });
    });

    // 0/1 knapsack over affordable offers with positive utility.
    const budget = Math.max(0, Math.floor(gold));
    const cap = Math.min(budget, 5000);
    let candidates = offers.filter((o) => o.affordable && o.net > 1.2);
    // The old knapsack filled the whole budget: in the winning run (deck 48,
    // 985 gold) it recommended 12 items / 900 gold, while the player bought
    // only 4 targeted items (1 relic + 1 potion + 2 cards) and kept 637 gold.
    // At large deck sizes value-per-item saturates quickly and buying the
    // store dilutes the draw pile. Keep the plan to a short list in that case.
    const shopDeckSize = Number(run.deckCount) || (Array.isArray(run.deck) ? run.deck.length : 0);
    if (shopDeckSize >= 20) {
      const maxCards = shopDeckSize >= 30 ? 2 : 3;
      const maxOther = shopDeckSize >= 30 ? 2 : 4;
      candidates = [
        ...candidates.filter((o) => o.kind === 'card').sort((a, b) => b.net - a.net || a.price - b.price).slice(0, maxCards),
        ...candidates.filter((o) => o.kind !== 'card').sort((a, b) => b.net - a.net || a.price - b.price).slice(0, maxOther),
      ];
    }
    const dp = new Array(cap + 1).fill(0);
    const picks = Array.from({ length: cap + 1 }, () => []);
    for (const o of candidates) {
      const cost = Math.max(1, Math.round(o.price));
      if (cost > cap) continue;
      for (let c = cap; c >= cost; c--) {
        const cand = dp[c - cost] + o.net;
        if (cand > dp[c] + 1e-9) {
          dp[c] = cand;
          picks[c] = picks[c - cost].concat(o);
        }
      }
    }
    let bestC = 0;
    for (let c = 1; c <= cap; c++) if (dp[c] > dp[bestC]) bestC = c;
    const bundle = picks[bestC] || [];
    const bundleIndices = new Set(bundle.map((o) => o.index));
    const totalCost = bundle.reduce((s, o) => s + o.price, 0);
    bundle.forEach((o) => { o.inPlan = true; });
    offers.sort((a, b) => {
      const ga = a.inPlan ? 0 : a.affordable ? 1 : 2;
      const gb = b.inPlan ? 0 : b.affordable ? 1 : 2;
      if (ga !== gb) return ga - gb;
      return b.score - a.score || a.price - b.price;
    });

    let summary;
    if (bundle.length) {
      summary = '金币 ' + gold + '：预算内推荐 ' +
        bundle.map((o) => o.name + '(' + o.price + '金)').join(' + ') +
        '，共 ' + totalCost + ' 金，剩余 ' + Math.max(0, gold - totalCost) + ' 金。';
    } else {
      const better = offers.filter((o) => !o.affordable && o.net > 1.2).sort((a, b) => b.net - a.net)[0];
      summary = '金币 ' + gold + '：当前预算内没有明显值得买的商品' +
        (better ? '；金币更多时可考虑 ' + better.name + '（' + better.price + '金）' : '') + '，建议保留金币。';
    }
    return {
      method: 'shop-heuristic-v1',
      gold,
      offers,
      plan: { indices: Array.from(bundleIndices), totalCost, remaining: Math.max(0, gold - totalCost), items: bundle },
      summary,
      disclaimer: '商店评分是启发式估值；预算方案由本地 0/1 背包按估值自动组合，大牌组时会限制买牌数量避免稀释牌组，并非精确胜率。',
    };
  }

  /**
   * Act-start blessing / relic choice advisor.
   * snapshot.blessing comes from the live state's modal (type "act-blessing").
   */
  function analyzeBlessing(snapshot) {
    const run = (snapshot && snapshot.run) || {};
    const blessing = snapshot && snapshot.blessing;
    if (!blessing || !Array.isArray(blessing.choices) || blessing.choices.length === 0) return null;
    const hp = Number(run.hp) || 0;
    const maxHp = Number(run.maxHp) || 0;
    const hpRatio = maxHp > 0 ? hp / maxHp : 1;
    const asc = Number(run.ascension) || 0;
    const gold = Number(run.gold) || 0;
    const deckSize = Number(run.deckCount) || (Array.isArray(run.deck) ? run.deck.length : 0);
    const deckInfo = deckProfile(run.deck || []);
    const offers = [];

    blessing.choices.forEach((c, i) => {
      const label = String(c.label || ('选项 ' + (i + 1)));
      const hint = String(c.hint || '');
      const text = (label + ' ' + hint).trim();
      const reasons = [];
      let value = 1.4;
      const add = (v) => { value += v; };

      const relicGain = /随机遗物|获得\s*1\s*件随机遗物|获得\s*1\s*件遗物|1\s*件随机遗物/.test(text);
      if (relicGain) {
        add(4.6);
        reasons.push('获得 1 件随机遗物');
      }
      const goldMatch = /(\d+)\s*金币/.exec(text);
      if (goldMatch) {
        const g = Number(goldMatch[1]) || 0;
        add(Math.min(3.0, g / 40));
        reasons.push('获得 ' + g + ' 金币');
      }
      const ballMatch = /获得\s*(\d+)\s*颗?\s*[【\[]?(高级球|精灵球|捕获球|超级球)/.exec(text)
        || /(\d+)\s*颗\s*[【\[]?(高级球|精灵球)/.exec(text);
      if (ballMatch) {
        const n = Number(ballMatch[1]) || 1;
        add(Math.min(2.8, 0.8 + n * 0.35));
        reasons.push('获得 ' + n + ' 颗' + (ballMatch[2] || '捕捉球') + '，可用于捕获野生宝可梦');
      } else if (/高级球|捕获率|精灵球/.test(text)) {
        add(1.0);
        reasons.push('提供捕捉野生宝可梦的机会');
      }
      if (/致命|保留\s*1\s*点\s*HP|保留1点HP|存活|免死|气势披带/.test(text)) {
        add(4.2);
        reasons.push('提供一次致命伤害保命效果');
      }
      const lossMatch = /失去\s*(\d+)\s*点生命/.exec(text);
      if (lossMatch) {
        const loss = Number(lossMatch[1]) || 0;
        if (hp > 0 && hp <= loss + 5) {
          value -= 8.5;
          reasons.push('失去 ' + loss + ' 点生命后血量极低，可能直接危及本局');
        } else {
          value -= loss * 0.075;
          const ratioAfter = (hp - loss) / Math.max(1, maxHp);
          if (ratioAfter < 0.45) {
            value -= 1.4;
            reasons.push('失去 ' + loss + ' 点生命后血量偏低（' + Math.max(0, hp - loss) + '/' + maxHp + '）');
          } else {
            reasons.push('失去 ' + loss + ' 点生命（' + hp + '→' + Math.max(0, hp - loss) + '）');
          }
        }
      }
      const strMatch = /敌人获得\s*(\d+)\s*点力量/.exec(text);
      if (strMatch) {
        const n = Number(strMatch[1]) || 0;
        const fightsMatch = /接下来\s*(\d+)\s*场/.exec(text);
        const fights = fightsMatch ? (Number(fightsMatch[1]) || 3) : 3;
        let penalty = n * 0.62 + fights * 0.16;
        penalty *= 1 + Math.min(1.4, asc * 0.11);
        if (hpRatio < 0.5) penalty += 1.1;
        else if (hpRatio > 0.85) penalty -= 0.35;
        if (deckSize >= 18) penalty -= 0.25;
        if (gold >= 250) penalty -= 0.15;
        penalty = Math.max(0.6, penalty);
        value -= penalty;
        reasons.push('负面：接下来 ' + fights + ' 场非野怪战斗敌人获得 ' + n + ' 点力量' + (asc > 0 ? '（A' + asc + ' 下风险更高）' : ''));
      }
      if (/获得\s*(\d+)\s*瓶药水|获得\s*(?:1\s*瓶)?药水/.test(text)) {
        add(0.8);
        reasons.push('获得药水');
      }
      if (/回复|治疗/.test(text)) add(0.5);
      if (/抽牌|每回合|能量/.test(text)) add(0.5);
      if (/诅咒|无法|失去所有|永久失去|立即死亡/.test(text)) {
        value -= 0.8;
        reasons.push('存在明显负面效果');
      }
      if (/药水栏/.test(text) && !ballMatch && Number(run.potionSlots) > 0 && Number(run.potionCount) >= Number(run.potionSlots)) {
        value -= 0.5;
        reasons.push('药水栏可能已满');
      }
      let synergy = 0;
      for (const kw of ['灼伤', '中毒', '寄生', '易伤', '虚弱', '冻伤', '力量', '敏捷', '格挡', '能量', '抽牌']) {
        if (text.includes(kw) && (deckInfo.keywordCounts[kw] || 0) >= 2) synergy += 0.6;
      }
      if (synergy > 0) {
        value += Math.min(1.8, synergy);
        reasons.push('效果关键词与当前牌组有协同');
      }
      if (reasons.length === 0) reasons.push('增益较通用，可根据当前资源取舍');
      offers.push({
        index: i,
        id: String(c.id || ('choice_' + i)),
        label,
        hint,
        relicId: c.relicId || '',
        score: clamp(Math.round(55 + 36 * Math.tanh(value / 9)), 1, 99),
        net: round1(value),
        deltaWin: round1(clamp(value * 0.25, -6, 8)),
        reasons: reasons.slice(0, 4),
        isSkip: false,
      });
    });

    offers.push({
      index: -1,
      id: '__skip_blessing__',
      label: '跳过祝福',
      hint: '不领取任何祝福/遗物，保留当前状态',
      relicId: '',
      score: 55,
      net: 0,
      deltaWin: 0,
      reasons: ['不承担任何负面代价，但放弃本次增益'],
      isSkip: true,
    });

    offers.sort((a, b) => b.net - a.net || a.index - b.index);
    offers.forEach((o, i) => { o.rank = i + 1; });
    const best = offers[0];
    return {
      method: 'blessing-heuristic-v1',
      offers,
      bestIndex: best ? best.index : null,
      summary: best && !best.isSkip ? '推荐选择「' + best.label + '」' : '当前可考虑跳过祝福',
      disclaimer: '祝福/遗物选择是启发式估值，并非精确胜率；会结合血量、金币、牌组与进阶难度，但复杂联动仍需单独判断。',
    };
  }

  const MAP_TYPE_LABEL = {
    battle: '普通战斗', elite: '精英战', event: '事件', shop: '商店',
    center: '宝可梦中心', treasure: '宝箱', boss: '首领', rest: '休息', wild: '野生遭遇', trainer: '训练家',
  };

  /**
   * Map route advisor. snapshot.mapInfo is built from the live map state and
   * the available atlas-node DOM buttons; only reachable nodes are options.
   */
  function analyzeMap(snapshot) {
    const run = (snapshot && snapshot.run) || {};
    const mapInfo = snapshot && snapshot.mapInfo;
    if (!mapInfo || !Array.isArray(mapInfo.available) || mapInfo.available.length === 0) return null;
    const hp = Number(run.hp) || 0;
    const maxHp = Number(run.maxHp) || 0;
    const hpRatio = maxHp > 0 ? hp / maxHp : 1;
    const gold = Number(run.gold) || 0;
    const asc = Number(run.ascension) || 0;
    const deckSize = Number(run.deckCount) || (Array.isArray(run.deck) ? run.deck.length : 0);
    const relicText = (run.relics || []).map((r) => (r.name || '') + (r.desc || '')).join(' ');
    const baseValues = {
      battle: 2.2, elite: 4.3, event: 2.5, shop: 2.2, center: 1.8,
      treasure: 3.4, boss: 1.5, rest: 2.0, wild: 1.8, trainer: 2.4,
    };
    const offers = [];
    mapInfo.available.forEach((node, i) => {
      const type = String(node.type || 'unknown');
      const typeLabel = MAP_TYPE_LABEL[type] || node.resolvedType || type;
      const label = String(node.label || typeLabel || '节点');
      const reasons = [];
      let value = baseValues[type] != null ? baseValues[type] : 2.0;

      if (type === 'battle' || type === 'elite' || type === 'boss' || type === 'wild' || type === 'trainer') {
        if (type === 'elite') reasons.push('精英战：高风险高回报，击败后获得遗物');
        else if (type === 'boss') reasons.push('首领战：考验当前牌组强度与血量');
        else if (type === 'battle') reasons.push('普通战斗：获得卡牌奖励与经验，推动卡牌进化');
        else reasons.push('战斗节点：有风险也有奖励');
        if (hpRatio < 0.4) {
          const pen = type === 'elite' ? 3.0 : type === 'boss' ? 2.6 : 1.4;
          value -= pen;
          reasons.push('血量偏低（' + hp + '/' + maxHp + '），战斗风险较高');
        } else if (hpRatio < 0.65) {
          if (type === 'elite') {
            value -= 1.3;
            reasons.push('血量一般，挑战精英需谨慎');
          } else {
            value -= 0.4;
          }
        } else if (hpRatio > 0.85) {
          if (type === 'elite') {
            value += 0.8;
            reasons.push('血量充足，适合挑战精英');
          } else {
            value += 0.2;
          }
        }
        if (asc > 0 && (type === 'elite' || type === 'boss')) {
          value -= Math.min(1.5, asc * 0.12);
          reasons.push('A' + asc + ' 下战斗难度更高');
        }
        if (deckSize < 14) {
          value += 0.5;
          reasons.push('牌组偏薄，需要战斗奖励补强');
        }
        if (type === 'elite' && /精英|首领/.test(relicText)) {
          value += 0.6;
          reasons.push('已有遗物与精英路线有协同');
        }
      } else if (type === 'shop') {
        if (gold >= 150) {
          value += 1.8;
          reasons.push('金币充足（' + gold + '），可购买卡牌/遗物/药水或删牌');
        } else if (gold >= 80) {
          value += 0.8;
          reasons.push('金币尚可，可用来调整牌组');
        } else {
          value -= 0.8;
          reasons.push('金币不足，商店收益有限');
        }
        if (/商店|金币|价格|折扣/.test(relicText)) {
          value += 0.6;
          reasons.push('已有遗物对商店路线有加成');
        }
      } else if (type === 'center') {
        const missing = Math.max(0, 1 - hpRatio);
        value += missing * 4.0;
        if (missing > 0.25) reasons.push('可回复大量生命，并处理进化/整备');
        else reasons.push('可回复生命、处理进化与整备');
        if (/回复|治疗|进化/.test(relicText)) value += 0.4;
      } else if (type === 'event') {
        reasons.push('事件：不直接战斗，可能有增益、代价或资源交换');
        if (hpRatio < 0.4) {
          value += 0.5;
          reasons.push('低血量时避开战斗更安全');
        }
      } else if (type === 'treasure') {
        reasons.push('宝箱：风险低，直接获得遗物');
      } else if (type === 'rest') {
        reasons.push('休息处：回复生命或进行整备');
        if (hpRatio < 0.6) value += 0.8;
      } else {
        reasons.push('未知节点：根据当前状态谨慎选择');
      }

      const nextTypes = Array.isArray(node.next) ? node.next.map((n) => String(n.type || '')) : [];
      if (nextTypes.length) {
        const nextLabels = Array.from(new Set(nextTypes.map((t) => MAP_TYPE_LABEL[t] || t))).slice(0, 3).join('、');
        value += Math.min(0.45, nextTypes.length * 0.15);
        if (nextTypes.some((t) => ['shop', 'treasure', 'center', 'event'].includes(t))) value += 0.25;
        if (nextTypes.includes('elite')) value += hpRatio > 0.75 ? 0.15 : -0.2;
        reasons.push('后续可达：' + nextLabels);
      }
      if (run.relics && run.relics.length && !reasons.some((r) => /协同|加成/.test(r))) {
        reasons.push('结合当前遗物评估，无特殊路线联动');
      }

      offers.push({
        index: i,
        id: String(node.id || ('node_' + i)),
        type,
        typeLabel,
        label,
        next: Array.isArray(node.next) ? node.next : [],
        net: round1(value),
        score: clamp(Math.round(55 + 36 * Math.tanh(value / 9)), 1, 99),
        deltaWin: round1(clamp(value * 0.25, -6, 8)),
        reasons: reasons.slice(0, 4),
      });
    });
    offers.sort((a, b) => b.net - a.net || a.index - b.index);
    offers.forEach((o, i) => { o.rank = i + 1; });
    const best = offers[0];
    return {
      method: 'map-heuristic-v1',
      offers,
      bestIndex: best ? best.index : null,
      summary: best ? '推荐前往「' + best.label + '」' : '',
      disclaimer: '路线评分是启发式估值，并非精确胜率；实际以当前可选节点和后续地图为准。',
    };
  }

  return {
    METHOD,
    analyzeReward,
    analyzeBattle,
    analyzeShop,
    analyzeBlessing,
    analyzeMap,
    evaluateCandidate,
    deckProfile,
    diagnoseDeck,
    cardSynergyProfile,
    SYNERGY_LABELS,
    normalizeCard,
    parseStageText,
    TYPE_ZH,
    CARD_TYPE_ZH,
    STATUS_VALUES,
  };
});
