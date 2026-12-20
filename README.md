# 宝可尖塔 AI 选牌顾问（PokéSpire Advisor）

一个面向网页游戏 [PokéSpire（宝可尖塔）](https://pokespire.boardol.com/) 的 Chrome Manifest V3 扩展：在当前页面读取游戏状态，给出战斗出牌顺序、奖励选牌、路线、祝福和商店采购的本地启发式建议；配置 OpenAI 兼容 API 后也可以请求大模型分析。

> **非官方粉丝工具**，与游戏作者无关。所有“影响分”都是启发式估值，不是校准后的胜率。

## 当前版本

**v0.9.7（2026-12-21）**

- 战斗：一手牌的有限深度序列 DFS；逐张更新敌方 HP/格挡；按每段命中判断 Boss 半血觉醒；不模拟抽牌/洗牌和全部状态互动。
- 药水：会给出独立使用建议，但尚未并入 DFS，也不能自动使用。
- 覆盖：战斗、奖励选牌、路线、幕间祝福、商店；**不做奇遇/事件选择推荐**。
- 日志：仅本地 `chrome.storage.local`，最多 1200 条，胜利/失败结算会写入 `outcome`（需要加载到这个版本之后的页面才生效）。
- 卡表：测试夹具于 2026-12-21 从实时 `window.ALL_CARDS` 重抓（页面标识 Beta v0.9.8.11；592 张，310 个 id 相比上一快照有改动，1 个旧 id 合并进既有进化线）。扩展运行时读取页面里的实时卡牌文本，不依赖旧卡表。
- 验证状态：**5 个带断言的 Node 回归 + 5 个打印型样例脚本均退出码 0；未完成当前版本的完整浏览器实测，不能把 Node 回归通过等同于浏览器实测通过。**

## 安装

1. 克隆或下载本仓库。
2. 打开 `chrome://extensions`，开启右上角「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择仓库里的 **`pokespire-advisor/`** 文件夹。
4. 打开或刷新游戏页面。如果已经打开游戏标签页，请先刷新，让新的 content script 生效。

也可以直接使用 GitHub Releases 里构建好的 zip（如果已发布）：解压后加载其中的 `pokespire-advisor/`。

## 仓库结构

```text
pokespire-advisor/     扩展源码（manifest、src、icons、docs、README）
recon/                 Node 回归测试 / 复现夹具（不进扩展 zip）
docs/                  卡表差异等仓库文档
LICENSE                MIT
```

扩展的详细功能、限制与变更记录见 [pokespire-advisor/README.md](pokespire-advisor/README.md)。

## 验证

在仓库根目录运行（Node.js 20+）：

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

前 5 个是带断言的回归，失败时返回非零；后 5 个是打印型样例，退出码 0 只表示脚本没崩。测试细节和覆盖范围见 [recon/README.md](recon/README.md)。

卡表差异：[docs/card-balance-2026-12-21.md](docs/card-balance-2026-12-21.md)（旧版：[2026-12-18](docs/card-balance-2026-12-18.md)）。

## 隐私

本仓库**不包含**真实对局日志、浏览器 profile、扩展 storage 副本、API Key 或账号凭据。扩展本身的训练日志默认只保存到本机 Chrome storage，不自动上传；AI 功能只在你点击分析时把当前状态摘要发给你配置的服务商。

## License

[MIT](LICENSE)。Pokémon 及相关名称、游戏素材归其权利人所有；本仓库不包含游戏本体或素材资源包，截图仅用于展示扩展界面。
