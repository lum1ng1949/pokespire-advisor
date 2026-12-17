const fs = require('fs');
const Engine = require('../pokespire-advisor/src/analysis.js');
const raw = JSON.parse(fs.readFileSync('recon/cards.json', 'utf8'));
const byId = new Map(raw.map((c) => [c.id, c]));
function ci(id, stageIdx = 0) {
  const c = byId.get(id); const s = c.stages[Math.min(stageIdx, c.stages.length - 1)];
  return { id: c.id, uid: 'x:' + id + ':' + stageIdx, name: s.nameZh, cost: s.cost, cardType: c.cardType, primaryType: c.primaryType, effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools, lineType: c.lineType, stageIdx, stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount, stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })) };
}
function snap(hand, energy = 3) {
  return { run: { hp: 70, maxHp: 70, floor: 20, ascension: 0, deck: hand, relics: [] }, battle: { turn: 2, energy, maxEnergy: 3, hp: 70, maxHp: 70, block: 0, playedThisTurn: 0, playedThisBattle: 0, playerStatus: { str: 0, dex: 0, weak: 0, vuln: 0, tailwind: 0, vigor: 0 }, hand, enemies: [{ name: '敌人', hp: 80, maxHp: 80, block: 0, statuses: { weak: 0, vuln: 0 }, intent: { type: 'atk', value: 10, hits: 1 } }], drawCount: 4, discardCount: 0, exhaustCount: 0, resolved: false } };
}
function show(label, hand, energy = 3) {
  const r = Engine.analyzeBattle(snap(hand, energy));
  console.log('\n===', label, '===');
  console.log(r.summary);
  for (const a of r.actions) console.log(' ', a.index, a.card.name, a.card.cost + '费', 'step', a.planStep, 'net', a.net, 'playable', a.playable, '|', a.reasons.join('；'));
}
show('快龙首张触发（应有额外能量/力量/下一张翻倍）', [ci('dragon_0147', 2), ci('fire_0058', 0), ci('fire_0004', 0)]);
show('黏黏宝减费高费牌（2费以上-1）', [ci('dragon_0704', 0), ci('dragon_0483', 0), ci('fire_0004', 0)]);
show('帕路奇亚使所有手牌费用-1', [ci('water_0484', 0), ci('fire_0004', 0), ci('fire_0058', 0)], 4);
