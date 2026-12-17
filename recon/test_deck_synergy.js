const fs = require('fs');
const Engine = require('../pokespire-advisor/src/analysis.js');
const raw = JSON.parse(fs.readFileSync('recon/cards.json', 'utf8'));
const byId = new Map(raw.map((c) => [c.id, c]));
function toInput(id, stageIdx = 0, uid = null) {
  const c = byId.get(id);
  const s = c.stages[Math.min(stageIdx, c.stages.length - 1)];
  return {
    id: c.id, uid: uid || ('t:' + id + ':' + stageIdx + ':' + Math.random().toString(36).slice(2, 6)), name: s.nameZh,
    cost: s.cost, cardType: c.cardType, primaryType: c.primaryType, effect: s.effect, color: s.color,
    keywords: c.keywords, pools: c.pools, lineType: c.lineType, stageIdx, stageCount: c.stages.length,
    exhaust: c.exhaust, megaCount: c.megaCount, stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })),
  };
}
function snapDeck(deck, picks) {
  return { run: { trainerId: 'fire', hp: 70, maxHp: 70, floor: 10, ascension: 0, gold: 100, relics: [], potions: [], deck }, reward: { picks, pickCount: 1 } };
}
// Print tag coverage across all 593 cards.
let noTags = [];
let tagFreq = {};
for (const c of raw) {
  const inp = toInput(c.id, c.stages.length - 1);
  const sp = Engine.cardSynergyProfile(inp);
  for (const t of sp.tags) tagFreq[t] = (tagFreq[t] || 0) + 1;
  if (!sp.tags.length) noTags.push(c.id + ':' + c.stages[c.stages.length - 1].nameZh);
}
console.log('cards with no synergy tags:', noTags.length, noTags.slice(0, 12));
console.log('top tags:', Object.entries(tagFreq).sort((a, b) => b[1] - a[1]).slice(0, 20));
// Sample profiles from specific cards.
for (const id of ['fire_0004', 'fire_0066', 'fire_0058', 'water_0132', 'dragon_0704', 'steel_arceus', 'grass_0001']) {
  const c = byId.get(id); if (!c) continue;
  const inp = toInput(id, c.stages.length - 1);
  console.log('PROFILE', c.id, c.stages[c.stages.length - 1].nameZh, JSON.stringify(Engine.cardSynergyProfile(inp)));
}
// Build a fire burn-ish deck from cards of the fire pool (simple arbitrary selection).
const fireIds = raw.filter((c) => c.pools.includes('fire')).map((c) => c.id);
console.log('fire pool size:', fireIds.length);
const deckIds = fireIds.filter((id) => !byId.get(id).cardType.includes('Power')).slice(0, 18);
const deck = deckIds.map((id, i) => toInput(id, 0, 'deck' + i));
const picks = [
  toInput('fire_0155', 1), // 火暴兽: burn + detonate payoff
  toInput('steel_arceus', 0), // generic strong
  toInput('grass_0001', 2), // poison + parasite payoff card
];
const res = Engine.analyzeReward(snapDeck(deck, picks));
console.log('\nDECK DIAGNOSIS:', res.deckDiagnosis.summary);
for (const p of res.picks) {
  console.log('#', p.rank, p.card.name, 'net', p.net, 'score', p.score, 'raw', p.metrics.rawNet, 'breakdown', p.metrics.synergyBreakdown, 'tags', p.synergyTags.join(','));
  console.log('   reasons:', p.reasons.join(' | '));
}
