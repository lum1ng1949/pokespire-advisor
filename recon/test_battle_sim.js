// Regressions for sequence-level enemy HP/block simulation and Boss phase-2.
const fs = require('fs');
const path = require('path');
const Engine = require(path.join(__dirname, '../pokespire-advisor/src/analysis.js'));
const cards = JSON.parse(fs.readFileSync(path.join(__dirname, 'cards.json'), 'utf8'));
const byId = new Map(cards.map((c) => [c.id, c]));
function ci(id, uid) {
  const c = byId.get(id), s = c.stages[0];
  return { id: c.id, uid: uid || ('h:' + id), name: s.nameZh, cost: s.cost, cardType: c.cardType, primaryType: c.primaryType, effect: s.effect, color: s.color, keywords: c.keywords, pools: c.pools, lineType: c.lineType, stageIdx: 0, stageCount: c.stages.length, exhaust: c.exhaust, megaCount: c.megaCount, stageEffects: c.stages.map((x) => ({ name: x.nameZh, cost: x.cost, effect: x.effect, color: x.color, stage: x.stage })) };
}
function intent(type, value, hits = 1, extra = {}) { return Object.assign({ type, value, hits, name: '', label: '', desc: '', addStatus: null, statusCount: 0, block: 0, allyBlock: 0, heal: 0, buff: '', bv: 0, str: 0, allyStr: 0, thorns: 0, artifact: 0, breakPlayerBlock: false, debuff: null, debuffs: [] }, extra); }
function snap(hand, enemy, hp = 83) {
  return { run: { hp, maxHp: 83, floor: 45, ascension: 0, deck: hand, relics: [] }, battle: { turn: 3, energy: 2, maxEnergy: 3, hp, maxHp: 83, block: 0, playedThisTurn: 0, playedThisBattle: 0, playerStatus: { str: 0, dex: 0, weak: 0, vuln: 0, tailwind: 0 }, hand, enemies: [Object.assign({ name: '测试敌人', hp: 10, maxHp: 10, block: 0, statuses: { weak: 0, vuln: 0 }, phase2Triggered: false, phase2Intents: [], phase2Spec: { heal: 0, block: 0, str: 0, artifact: 0, disguiseShell: 0 } }, enemy, { intent: enemy.intent || intent('atk', 5) })], drawCount: 5, discardCount: 0, exhaustCount: 0, resolved: false } };
}
let failed = 0; const ok = (n, v, d) => { console.log((v ? 'PASS ' : 'FAIL ') + n + (d ? ' — ' + d : '')); if (!v) failed++; };
// Two 6-damage attacks combine to kill a 10 HP enemy. The old search never
// reduced enemy HP between steps, so the second attack could not see this
// lethal. planSteps now reports the per-step kill result.
const attacker = ci('electric_0100', 'h:atk'); // 1 cost, 10 damage
const sixA = ci('grass_0001', 'h:a'); // 1 cost, 6 damage + poison
const sixB = ci('fire_0004', 'h:b'); // 1 cost, 6 damage + burn
const cumulative = Engine.analyzeBattle(snap([sixA, sixB], { hp: 10, maxHp: 10 }));
ok('two attacks are both planned', cumulative.planIndices.length === 2, 'plan=' + JSON.stringify(cumulative.planIndices) + ' ' + cumulative.summary);
ok('second attack sees cumulative lethal HP', cumulative.planSteps[1] && cumulative.planSteps[1].lethalTarget === '测试敌人', JSON.stringify(cumulative.planSteps));
// After the enemy is dead the sequence must end on that lethal step.
const killed = Engine.analyzeBattle(snap([attacker, sixA], { hp: 10, maxHp: 10 }));
ok('sequence ends on the lethal step', killed.planSteps.length === 2 && killed.planSteps[1].lethalTarget === '测试敌人', JSON.stringify(killed.planSteps));
// Boss at 60/100 HP: attack 10 crosses the <=50% awakening threshold. The
// phase2 first intent is a 40-damage attack; at player HP20 it would be lethal.
const boss = snap([attacker], { hp: 60, maxHp: 100, intent: intent('atk', 5), phase2Triggered: false, phase2Intents: [intent('atk', 40, 1, { name: '觉醒重击' })], phase2Spec: { heal: 0, block: 0, str: 3, artifact: 0, disguiseShell: 0 } }, 20);
boss.battle.energy = 1;
const bossRes = Engine.analyzeBattle(boss);
ok('awakening into lethal next attack is not chosen', bossRes.planIndices.length === 0 && bossRes.bestIndex === -1, bossRes.summary);
// Same boss but the hit kills outright (hp10<=10), so no awakening occurs.
const lethalBoss = snap([attacker], { hp: 10, maxHp: 100, intent: intent('atk', 5), phase2Triggered: false, phase2Intents: [intent('atk', 40)], phase2Spec: { heal: 0, block: 0, str: 0, artifact: 0, disguiseShell: 0 } }, 20);
lethalBoss.battle.energy = 1;
const lethalRes = Engine.analyzeBattle(lethalBoss);
ok('killing before threshold is still allowed', lethalRes.planIndices.length > 0 && lethalRes.planIndices[0] === 0, lethalRes.summary);
// Multi-hit awakening: 6x2 vs a 54/100 boss that gains 12 block on awakening.
// Per-hit order: first hit takes 54->48 (awaken, +12 block), second hit is
// absorbed by that block -> HP48/block6. Aggregating 12 first would give HP42.
const multi = ci('psychic_iron_crown', 'h:multi'); // 6 damage x2
const multiBoss = snap([multi], { hp: 54, maxHp: 100, intent: intent('atk', 5), phase2Triggered: false, phase2Intents: [intent('atk', 20)], phase2Spec: { heal: 0, block: 12, str: 0, artifact: 0, disguiseShell: 0 } }, 80);
multiBoss.battle.energy = 1;
const multiRes = Engine.analyzeBattle(multiBoss);
const ms = multiRes.planSteps[0];
ok('multi-hit applies awakening after the first hit', !!ms && ms.phase2Targets.includes('测试敌人') && ms.enemyHpAfter[0] === 48 && ms.enemyBlockAfter[0] === 6, JSON.stringify(ms));
if (failed) { console.error('battle sim tests failed:', failed); process.exit(1); }
console.log('battle sim tests passed');
