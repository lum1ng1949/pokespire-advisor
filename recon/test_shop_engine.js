const fs = require('fs');
const path = require('path');
const Engine = require(path.join(__dirname, '..', 'pokespire-advisor', 'src', 'analysis.js'));
const cards = JSON.parse(fs.readFileSync(path.join(__dirname, 'cards.json'), 'utf8'));
const byId = new Map(cards.map((c) => [c.id, c]));
function cardInput(id, stageIdx = 0) {
  const c = byId.get(id);
  const s = c.stages[stageIdx] || c.stages[0];
  return {
    id: c.id, uid: 'shop:' + id, name: s.nameZh, cost: s.cost, cardType: c.cardType, primaryType: c.primaryType,
    effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools, lineType: c.lineType, stageIdx,
    stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount,
    stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })),
  };
}
const starterIds = ['fire_0058','fire_0058','fire_0037','fire_0037','fire_0228','fire_0228','fire_0513','fire_0513','fire_0935','fire_0004'];
const deck = starterIds.map((id) => cardInput(id));
const rel = (id) => cardInput(id);
const shopCardPrices = [['fire_1004', 126, 0], ['steel_arceus', 168, 0], ['fire_0661', 68, 2], ['fire_0037', 29, 0], ['fire_0058_hisui', 58, 0], ['fighting_1014', 126, 0], ['psychic_cosmog', 126, 0]];
const cardsOffers = shopCardPrices.map(([id, price, stage], i) => Object.assign(cardInput(id, stage), { shopIndex: i, price, sold: false, isShiny: false }));
const relicOffers = [
  { id: 'charcoal', name: '木炭', desc: '每回合首次对敌人施加灼伤时，额外施加1层灼伤。', price: 110, sold: false, shopIndex: 0 },
  { id: 'leftovers', name: '吃剩的东西', desc: '战斗结束时回复少量生命。', price: 175, sold: false, shopIndex: 1 },
  { id: 'choice_band', name: '讲究头带', desc: '攻击伤害提高。', price: 150, sold: false, shopIndex: 2 },
  { id: 'oran_berry', name: '橙橙果', desc: '战斗开始时回复生命。', price: 45, sold: false, shopIndex: 3 },
  { id: 'poke_ball', name: '精灵球', desc: '获得1颗精灵球（药水栏）。', price: 95, sold: false, shopIndex: 4 },
];
const potionOffers = [
  { id: 'fiery_spirit', name: '灼热火药', desc: '给予敌人灼伤。', price: 65, sold: false, shopIndex: 0 },
];
for (const gold of [150, 250, 400]) {
  const run = { trainerId: 'fire', hp: 55, maxHp: 70, gold, floor: 8, ascension: 0, deck, relics: [{ id: 'charcoal', name: '木炭', desc: '每回合首次对敌人施加灼伤时，额外施加1层灼伤。' }], potions: ['potion_a'], potionCount: 1, potionSlots: 3 };
  const snapshot = { run, shop: { gold, view: 'room', cards: cardsOffers, relics: relicOffers, potions: potionOffers } };
  const res = Engine.analyzeShop(snapshot);
  console.log('\n=== gold', gold, '===');
  console.log(res.summary);
  console.log('plan:', res.plan.indices.map((i) => { const o = res.offers.find((x) => x.index === i); return o.name + '(' + o.price + '金, net ' + o.net + ')'; }).join(' + '), 'total', res.plan.totalCost);
  for (const o of res.offers) console.log('#' + (res.offers.indexOf(o)+1), o.kind, o.name, o.price + '金', 'score=' + o.score, 'net=' + o.net, o.inPlan ? 'PLAN' : (o.affordable ? 'afford' : 'too-expensive'), '|', o.reasons.slice(0,1).join(''));
}
