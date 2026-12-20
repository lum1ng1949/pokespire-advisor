# 回归与复现说明

扩展本体在 `../pokespire-advisor/`。本目录的测试夹具**故意不打进 Chrome 扩展 zip**：Chrome 只需要 `manifest.json` 所在的扩展目录，测试与复现数据随仓库单独提供。

## 最小回归命令（在仓库根目录执行）

```powershell
node recon/test_win_log_tuning.js
node recon/test_lethal_guard.js
node recon/test_intent_tactics.js
node recon/test_battle_sim.js
node recon/test_potion_advice.js
node recon/test_battle_sequence.js
node recon/test_sequence_extra.js
node recon/test_skip_reward.js
node recon/test_deck_synergy.js
node recon/test_shop_engine.js
```

## 哪些是断言，哪些只是打印

带 `PASS/FAIL` 汇总、失败时返回非零退出码的 **5 个断言型回归**：

- `test_win_log_tuning.js`
- `test_lethal_guard.js`
- `test_intent_tactics.js`
- `test_battle_sim.js`
- `test_potion_advice.js`

另外 **5 个是打印型样例**，退出码 0 只表示脚本没有崩溃，不能当成“断言全部通过”：

- `test_battle_sequence.js`
- `test_sequence_extra.js`
- `test_skip_reward.js`
- `test_deck_synergy.js`
- `test_shop_engine.js`

这些测试用实时卡表快照或人工构造的战斗局面，不是对真实对局的统计验证。Node 回归通过不等于浏览器实测通过。

## 卡表快照

`cards.json` 于 2026-12-21 从实时游戏 `window.ALL_CARDS` 重新读取（页面标识 Beta v0.9.8.11；592 张，310 个卡牌 id 相比上一快照有改动，旧 `grass_0840_hydrapple` 并入 `grass_0840` 线）。差异见 `../docs/card-balance-2026-12-21.md`；旧快照不随公开仓库发布。扩展运行时不内置这份卡表，而是读取页面里的实时卡牌文本。

## 覆盖点

| 测试 | 验证内容 |
|---|---|
| `test_lethal_guard.js` | 致命来袭（未格挡伤害 ≥ HP）时优先格挡/减伤，不选略高 raw value 的致死攻击 |
| `test_intent_tactics.js` | 敌方意图 `buff/def/atk` 及混合意图：直接伤害与未来威胁分开；目标优先级 |
| `test_battle_sim.js` | 序列内逐张扣敌方 HP/格挡、连续攻击的累计击杀、Boss 半血觉醒（逐段命中）、二阶段致命意图 |
| `test_win_log_tuning.js` | 来自手动通关日志的修正：0 能量不推荐 X 费牌、大牌组商店方案限购 |
| `test_potion_advice.js` | 格挡/回血/能量药水的独立建议；满血不推荐回血 |
| `test_battle_sequence.js` / `test_sequence_extra.js` | 出牌顺序、首张牌条件、减费/蓄力/额外打出等样例（打印型） |
| `test_skip_reward.js` | 奖励选牌跳过线（打印型） |
| `test_deck_synergy.js` | 牌组协同与选牌评分（打印型） |
| `test_shop_engine.js` | 商店评分与预算方案（打印型） |

本仓库**不包含**真实对局日志、Chrome profile、扩展 storage 副本或自动试跑账号数据。自动试跑 driver 依赖本机调试 Chrome 与登录窗口，未纳入公开仓库。
