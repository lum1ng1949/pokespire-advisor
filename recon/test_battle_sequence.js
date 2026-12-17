const fs = require('fs');
const Engine = require('../pokespire-advisor/src/analysis.js');
const cards = JSON.parse(fs.readFileSync('recon/cards.json', 'utf8'));
const byId = new Map(cards.map((c) => [c.id, c]));
function cardInput(id, stageIdx = 0) {
  const c = byId.get(id);
  const s = c.stages[Math.min(stageIdx, c.stages.length - 1)];
  return {
    id: c.id, uid: 'h:' + id + ':' + stageIdx, name: s.nameZh, cost: s.cost, cardType: c.cardType,
    primaryType: c.primaryType, effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools,
    lineType: c.lineType, stageIdx, stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount,
    stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })),
  };
}
// inspect Talonflame stages
const tf = byId.get('fire_0661');
console.log('Talonflame stages:', tf.stages.map(s => s.nameZh + ':' + s.effect.slice(0, 80)));
function snap(hand, opts = {}) {
  return {
    run: { hp: 70, maxHp: 70, floor: 30, ascension: 0, deck: hand, relics: [] },
    battle: {
      turn: 3, energy: opts.energy != null ? opts.energy : 3, maxEnergy: 3, hp: 70, maxHp: 70, block: 0,
      playedThisTurn: opts.playedThisTurn || 0, playedThisBattle: opts.playedThisBattle || 0,
      playerStatus: { str: 0, dex: 0, weak: 0, vuln: 0, tailwind: opts.tailwind || 0 },
      hand,
      enemies: [{ name: '测试敌人', hp: 60, maxHp: 60, block: 0, statuses: { weak: 0, vuln: 0 }, intent: { type: 'atk', value: 8, hits: 1, label: '攻击', name: '撞击' } }],
      drawCount: 5, discardCount: 0, exhaustCount: 0, resolved: false,
    },
  };
}
function show(label, hand, opts) {
  const res = Engine.analyzeBattle(snap(hand, opts));
  console.log('\n===', label, '===');
  console.log('summary:', res.summary);
  console.log('plan indices:', res.planIndices, 'bestIndex:', res.bestIndex);
  for (const a of res.actions) {
    console.log(' ', a.index, a.card.name, 'cost', a.card.cost, 'planStep', a.planStep, 'rank', a.rank, 'score', a.score, 'net', a.net, a.playable ? '' : 'UNPLAYABLE', '|', a.reasons.slice(0, 3).join('；'));
  }
}
const talon = cardInput('fire_0661', 2);
const emberLike = cardInput('fire_0004', 0); // Charmander as filler
const growlithe = cardInput('fire_0058', 0);
const arceus = cardInput('steel_arceus', 0);
show('Talonflame first-card test (fresh turn)', [talon, emberLike, growlithe, arceus]);
show('Talonflame after already played card', [talon, emberLike, growlithe, arceus], { playedThisTurn: 1, playedThisBattle: 1 });
const timid = cardInput('water_0767', 0);
show('First-only card test', [talon, timid, growlithe], { playedThisTurn: 0 });
show('First-only after already played card', [talon, timid, growlithe], { playedThisTurn: 1, playedThisBattle: 1 });
