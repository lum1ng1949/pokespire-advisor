const fs = require('fs');
const Engine = require('../pokespire-advisor/src/analysis.js');
const raw = JSON.parse(fs.readFileSync('recon/cards.json', 'utf8'));
const byId = new Map(raw.map((c) => [c.id, c]));
function ci(id, stageIdx = 0) {
  const c = byId.get(id); const s = c.stages[Math.min(stageIdx, c.stages.length - 1)];
  return { id: c.id, uid: 'sk:' + id + ':' + stageIdx, name: s.nameZh, cost: s.cost, cardType: c.cardType, primaryType: c.primaryType, effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools, stageIdx, stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount, stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color })) };
}
const baseIds = ['fire_0058','fire_0058','fire_0037','fire_0037','fire_0228','fire_0228','fire_0513','fire_0513','fire_0935','fire_0004'];
// Weak / off-synergy picks against a thick 25-card fire deck.
const deck25 = Array.from({ length: 25 }, (_, i) => ci(baseIds[i % baseIds.length], 0));
const weakPicks = [ci('dark_0491', 0), ci('fighting_0214', 0), ci('dark_0570', 0)];
const weak = Engine.analyzeReward({ run: { trainerId: 'fire', hp: 60, maxHp: 70, floor: 20, ascension: 0, relics: [], potions: [], deck: deck25 }, reward: { picks: weakPicks, pickCount: 1 } });
console.log('weak picks net:', weak.picks.map(p => [p.card.name, p.net]));
console.log('skip recommended:', weak.skip.recommended, 'skip score', weak.skip.score, 'threshold', weak.skip.threshold);
console.log('skip reasons:', weak.skip.reasons.join(' | '));
// Good pick in a small deck should not skip.
const small = Engine.analyzeReward({ run: { trainerId: 'fire', hp: 60, maxHp: 70, floor: 5, ascension: 0, relics: [], potions: [], deck: deck25.slice(0, 10) }, reward: { picks: [ci('fire_0004', 0), ci('steel_arceus', 0), ci('fire_0155', 2)], pickCount: 1 } });
console.log('good picks net:', small.picks.map(p => [p.card.name, p.net]), 'skip recommended:', small.skip.recommended, 'skip score', small.skip.score);
