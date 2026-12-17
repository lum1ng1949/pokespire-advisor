// Potion advice sanity tests: potions are evaluated against the current gap
// (not executed by the driver yet).
const fs = require('fs');
const path = require('path');
const Engine = require(path.join(__dirname, '../pokespire-advisor/src/analysis.js'));
const cards = JSON.parse(fs.readFileSync(path.join(__dirname, 'cards.json'), 'utf8'));
const byId = new Map(cards.map((c) => [c.id, c]));
function ci(id) { const c = byId.get(id), s = c.stages[0]; return { id: c.id, uid: 'h:' + id, name: s.nameZh, cost: s.cost, cardType: c.cardType, primaryType: c.primaryType, effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools, lineType: c.lineType, stageIdx: 0, stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount, stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })) }; }
function snap(hp, incoming, potions) { const hand = [ci('fire_0037')]; return { run: { hp, maxHp: 70, floor: 10, ascension: 0, deck: hand, relics: [], potions }, battle: { turn: 2, energy: 1, maxEnergy: 3, hp, maxHp: 70, block: 0, playedThisTurn: 0, playedThisBattle: 0, playerStatus: {}, hand, enemies: [{ name: '测试敌人', hp: 60, maxHp: 60, block: 0, statuses: { weak: 0, vuln: 0 }, intent: { type: 'atk', value: incoming, hits: 1, label: '撞击' } }], drawCount: 5, discardCount: 0, exhaustCount: 0, resolved: false } }; }
let failed = 0; const ok = (n, v, d) => { console.log((v ? 'PASS ' : 'FAIL ') + n + (d ? ' — ' + d : '')); if (!v) failed++; };
const block = Engine.analyzeBattle(snap(60, 20, [{ id: 'test_block', name: '格挡药水', desc: '获得 12 点格挡。' }]));
ok('block potion is suggested when it covers part of incoming', block.potionAdvice.length > 0 && /格挡/.test(block.potionAdvice[0].reasons.join('')), JSON.stringify(block.potionAdvice));
const full = Engine.analyzeBattle(snap(70, 5, [{ id: 'test_heal', name: '伤药', desc: '回复 20 点生命。' }]));
ok('healing potion is not suggested at full HP', full.potionAdvice.length === 0, JSON.stringify(full.potionAdvice));
const energy = Engine.analyzeBattle(snap(60, 5, [{ id: 'test_energy', name: '活力药', desc: '获得 2 点能量。' }]));
ok('energy potion is suggested', energy.potionAdvice.length > 0 && /能量/.test(energy.potionAdvice[0].reasons.join('')), JSON.stringify(energy.potionAdvice));
if (failed) { console.error('potion advice tests failed:', failed); process.exit(1); }
console.log('potion advice tests passed');
