// Regression for the 30-game data-driven battle planner fix:
// when incoming damage is lethal without blocking, the sequence planner must
// prefer the block that survives over a slightly higher raw-value attack.
const fs = require('fs');
const path = require('path');
const Engine = require(path.join(__dirname, '../pokespire-advisor/src/analysis.js'));
const cards = JSON.parse(fs.readFileSync(path.join(__dirname, 'cards.json'), 'utf8'));
const byId = new Map(cards.map((c) => [c.id, c]));
function cardInput(id) {
  const c = byId.get(id); const s = c.stages[0];
  return { id: c.id, uid: 'h:' + id, name: s.nameZh, cost: s.cost, cardType: c.cardType, primaryType: c.primaryType, effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools, lineType: c.lineType, stageIdx: 0, stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount, stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })) };
}
function snap(hand, hp, incoming) {
  return { run: { hp, maxHp: 70, floor: 7, ascension: 0, deck: hand, relics: [] }, battle: { turn: 3, energy: 1, maxEnergy: 3, hp, maxHp: 70, block: 0, playedThisTurn: 0, playedThisBattle: 0, playerStatus: { str: 0, dex: 0, weak: 0, vuln: 0, tailwind: 0 }, hand, enemies: [{ name: '测试敌人', hp: 50, maxHp: 50, block: 0, statuses: { weak: 0, vuln: 0 }, intent: { type: 'atk', value: incoming, hits: 1, label: '攻击', name: '撞击' } }], drawCount: 5, discardCount: 0, exhaustCount: 0, resolved: false } };
}
let failed = 0;
for (const [hp, incoming, shouldSurvive] of [[5, 8, true], [5, 10, false], [3, 8, false], [10, 13, false]]) {
  const res = Engine.analyzeBattle(snap([cardInput('fire_0037'), cardInput('fire_0004')], hp, incoming));
  const ok = res.bestIndex === 0; // 六尾: 4 block + 2 burn, cost 1
  if (!ok) failed++;
  console.log(`HP ${hp}, incoming ${incoming}, plan ${res.summary}, bestIndex=${res.bestIndex}, expect 六尾(${shouldSurvive ? '可存活' : '仍会死但减伤'}) -> ${ok ? 'PASS' : 'FAIL'}`);
}
if (failed) { console.error('lethal guard failed', failed); process.exit(1); }
console.log('lethal guard regression passed');
