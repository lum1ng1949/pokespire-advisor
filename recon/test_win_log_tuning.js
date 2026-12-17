// Regressions derived from the 玩家 winning-run log (retained floor37-45).
const fs = require('fs');
const path = require('path');
const Engine = require(path.join(__dirname, '../pokespire-advisor/src/analysis.js'));
const cards = JSON.parse(fs.readFileSync(path.join(__dirname, 'cards.json'), 'utf8'));
const byId = new Map(cards.map((c) => [c.id, c]));
function cardInput(id, stageIdx = 0) {
  const c = byId.get(id); const s = c.stages[stageIdx] || c.stages[0];
  return { id: c.id, uid: 'h:' + id, name: s.nameZh, cost: s.cost, cardType: c.cardType, primaryType: c.primaryType, effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools, lineType: c.lineType, stageIdx, stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount, stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })) };
}
function battleSnap(hand, energy) {
  return { run: { hp: 83, maxHp: 83, floor: 44, ascension: 0, deck: hand, relics: [] }, battle: { turn: 3, energy, maxEnergy: 3, hp: 83, maxHp: 83, block: 0, playedThisTurn: 0, playedThisBattle: 0, playerStatus: { str: 0, dex: 0, weak: 0, vuln: 0, tailwind: 0 }, hand, enemies: [{ name: '测试敌人', hp: 200, maxHp: 200, block: 0, statuses: { weak: 0, vuln: 0 }, intent: { type: 'atk', value: 10, hits: 1, label: '撞击' } }], drawCount: 5, discardCount: 0, exhaustCount: 0, resolved: false } };
}
let failed = 0; const ok = (n, v, d) => { console.log((v ? 'PASS ' : 'FAIL ') + n + (d ? ' — ' + d : '')); if (!v) failed++; };
// 1) The winning log contained 10 battle decisions where 鸭嘴火兽 (X cost) was
//    the top plan at 0 energy; the player ended the turn instead. The X card
//    resolves for zero damage/status at X=0, so it must not be recommended.
const xcard = cardInput('fire_0240');
const zero = Engine.analyzeBattle(battleSnap([xcard], 0));
ok('X-cost card is not planned at 0 energy', zero.planIndices.length === 0 && zero.bestIndex === -1, zero.summary);
const xAction = zero.actions.find((a) => a.index === 0);
ok('X-cost card shows unplayable/energy reason at 0 energy', xAction && xAction.playable === false && /没有能量|无法打出/.test(xAction.reasons.join('；')), xAction && xAction.reasons.join('；'));
const one = Engine.analyzeBattle(battleSnap([xcard], 1));
ok('X-cost card can still be planned with energy available', one.planIndices.includes(0), one.summary);
// 2) Winning run shop floor 43: deck48, 985 gold. Old knapsack proposed 12
//    items / 900 gold; the player bought only 4 targeted items and kept 637.
//    Large decks should get a short list (max 2 cards + 2 non-cards).
const starter = ['fire_0058','fire_0037','fire_0228','fire_0513','fire_0935','fire_0004'].map((id) => cardInput(id));
const price = [['fire_1004',126],['steel_arceus',168],['fire_0661',68],['fire_0037',29],['fire_0058_hisui',58],['fighting_1014',126],['psychic_cosmog',126]];
const shopCards = price.map(([id, p], i) => Object.assign(cardInput(id), { shopIndex: i, price: p, sold: false }));
const relicDefs = [
  ['charcoal', '木炭', '每回合首次对敌人施加灼伤时，额外施加1层灼伤。', 110],
  ['leftovers', '吃剩的东西', '战斗结束时回复少量生命。', 175],
  ['choice_band', '讲究头带', '攻击伤害提高。', 150],
  ['oran_berry', '橙橙果', '战斗开始时回复生命。', 45],
];
const shopRelics = relicDefs.map(([id, name, desc, p], i) => ({ id, name, desc, price: p, sold: false, shopIndex: i }));
const shopPotions = [{ id: 'fiery_spirit', name: '灼热火药', desc: '给予敌人灼伤。', price: 65, sold: false, shopIndex: 0 }];
const run = { trainerId: 'fire', hp: 83, maxHp: 83, gold: 985, floor: 43, ascension: 0, deck: starter, deckCount: 48, relics: [], potions: [], potionCount: 0, potionSlots: 3 };
const shopRes = Engine.analyzeShop({ run, shop: { gold: 985, view: 'room', cards: shopCards, relics: shopRelics, potions: shopPotions } });
const cardsInPlan = shopRes.plan.items.filter((o) => o.kind === 'card').length;
ok('large-deck shop plan is a short list', shopRes.plan.items.length <= 4, 'items=' + shopRes.plan.items.length + ' total=' + shopRes.plan.totalCost);
ok('large-deck shop plan caps cards at 2', cardsInPlan <= 2, 'cards=' + cardsInPlan);
if (failed) { console.error('win-log tuning tests failed:', failed); process.exit(1); }
console.log('win-log tuning tests passed');
