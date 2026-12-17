// Regression for full enemy-intent markers (attack / def / buff / debuff + mixed).
const fs = require('fs');
const path = require('path');
const Engine = require(path.join(__dirname, '../pokespire-advisor/src/analysis.js'));
const cards = JSON.parse(fs.readFileSync(path.join(__dirname, 'cards.json'), 'utf8'));
const byId = new Map(cards.map((c) => [c.id, c]));
function ci(id) { const c = byId.get(id), s = c.stages[0]; return { id: c.id, uid: 'h:' + id, name: s.nameZh, cost: s.cost, cardType: c.cardType, primaryType: c.primaryType, effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools, lineType: c.lineType, stageIdx: 0, stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount, stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })) }; }
const buff = { name: '强化者', hp: 80, maxHp: 80, block: 0, statuses: { weak: 0, vuln: 0 }, intent: { type: 'buff', value: 0, hits: 1, label: '健美', bv: 7 } };
const attacker = { name: '攻击者', hp: 80, maxHp: 80, block: 0, statuses: { weak: 0, vuln: 0 }, intent: { type: 'atk', value: 5, hits: 1, label: '撞击' } };
const snapshot = { run: { hp: 50, maxHp: 70, floor: 7, ascension: 0, deck: [ci('fire_0037'), ci('fire_0004')], relics: [] }, battle: { turn: 3, energy: 1, maxEnergy: 3, hp: 50, maxHp: 70, block: 0, playedThisTurn: 0, playedThisBattle: 0, playerStatus: { str: 0, dex: 0, weak: 0, vuln: 0, tailwind: 0 }, hand: [ci('fire_0037'), ci('fire_0004')], enemies: [attacker, buff], drawCount: 5, discardCount: 0, exhaustCount: 0, resolved: false } };
const r = Engine.analyzeBattle(snapshot);
let failed = 0; const ok = (n, v, d) => { console.log((v ? 'PASS ' : 'FAIL ') + n + (d ? ' — ' + d : '')); if (!v) failed++; };
ok('non-attack buff is not counted as direct incoming', r.incoming === 5, 'incoming=' + r.incoming);
ok('buff intent contributes futureThreat', r.futureThreat > 0, 'futureThreat=' + r.futureThreat);
const byName = Object.fromEntries(r.intentThreat.map((x) => [x.name, x]));
ok('intentThreat marks buff vs attack', byName['强化者'].type === 'buff' && byName['强化者'].future > 0 && byName['攻击者'].direct === 5, JSON.stringify(r.intentThreat));
const atkAction = r.actions.find((a) => a.card.name === '小火龙');
ok('target suggestion prefers the urgent buffing enemy', atkAction && atkAction.targetName === '强化者', atkAction && atkAction.targetName);
const mixed = JSON.parse(JSON.stringify(snapshot)); mixed.battle.enemies = [{ name: '混合', hp: 80, maxHp: 80, block: 0, statuses: { weak: 0, vuln: 0 }, intent: { type: 'atk', value: 6, hits: 1, label: '铁壁击', block: 12, bv: 2 } }];
const mr = Engine.analyzeBattle(mixed);
ok('mixed attack+block intent still counts direct damage', mr.incoming === 6, 'incoming=' + mr.incoming);
ok('mixed intent secondary effects register as future threat', mr.futureThreat > 0, 'futureThreat=' + mr.futureThreat);
if (failed) { console.error('intent tactics tests failed:', failed); process.exit(1); }
console.log('intent tactics tests passed');
