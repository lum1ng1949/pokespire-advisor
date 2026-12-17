'use strict';

const DEFAULT_SETTINGS = {
  enabled: true,
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  trainingLogEnabled: true,
};

const SYSTEM_PROMPT = [
  '你是宝可尖塔（PokéSpire）的肉鸽卡牌构筑顾问。游戏玩法类似《杀戮尖塔》：',
  '- 每次战斗胜利后通常从奖励中选 1 张牌；卡牌有费用（多数为 1 费，也有 0 费、2 费以上和 X 费）、类型（攻击/技能/能力）和属性。',
  '- 卡牌可在战斗之间通过经验进化为同一进化线的更强形态，部分还有 Mega 形态；奖励可能给初始形态，也可能给已进化形态。',
  '- 每回合能量有限；高费牌需要减费/能量支持。后期需要成长（力量、敏捷、蓄势、中毒、灼伤、格挡等）与足够防御。',
  '- 选牌会稀释牌组，重复牌的边际收益递减；牌组需要兼顾即时战力与长线成长。',
  '- 不要只挑单卡面板最强的牌：要按“牌组体系”来选。产生资源/状态的牌（enabler）需要能利用它的 payoff，payoff 也需要足够的 enabler；同时要补足防御、过牌、成长、费用曲线等短板，避免同类牌过多而失衡。',
  '',
  '你的任务：根据玩家当前局内状态（血量、层数、牌组、遗物、金币等）和本次奖励候选牌，给出实时选牌建议，估计每张候选牌相对“选择一张普通牌”的通关概率影响（百分点）。',
  '要求：',
  '1. 只输出一个 JSON 对象，不要 Markdown 代码块，不要额外解释。',
  '2. JSON 结构必须为：',
  '{"summary":"一句话总体建议，不超过60字","ranking":[{"index":0,"rank":1,"winRateDelta":2.5,"confidence":"中","reason":"不超过60字"}]}',
  '3. ranking 必须包含每个候选 index 恰好一次；rank 从 1 开始且越小越推荐。',
  '4. winRateDelta 是选择该牌相对平均水平的通关概率变化估计（百分点），范围 -12 到 12，保留一位小数。不要假装精确；不确定时给较小绝对值。',
  '5. reason 必须结合该候选牌的效果、费用、进化潜力，以及当前牌组的协同/费用曲线/血量/层数/遗物等具体信息。',
  '6. 参考输入里的 localScore/localReasons，但可以纠正本地启发式的明显错误；若纠正，请在 reason 中说明。',
  '7. 必须结合 deckDiagnosis（牌组体系、短板、平均费用、角色比例）和候选的 synergyTags / enablerTags / payoffTags / localNet / localRawNet / localSynergyBreakdown，优先推荐与现有牌组最契合、能补齐关键协同链条或短板的牌，不要简单选 localScore 最高；若最高分与牌组契合冲突，请在 reason 里明确指出。',
  '8. 游戏允许跳过本次奖励：输入里的 skipOption 给出本地判断。如果 skipOption.recommended 为 true，或你认为所有候选都不值得加入牌组，应在 summary 里明确建议跳过；ranking 仍对候选牌排序，不要虚构候选之外的牌。',
  '9. 使用简体中文回答。',
].join('\n');

const BATTLE_SYSTEM_PROMPT = [
  '你是宝可尖塔（PokéSpire）的战斗出牌顾问，游戏玩法类似《杀戮尖塔》。现在轮到玩家行动，你要根据当前战斗状态评估每个可选行动（每张手牌，以及“结束回合”）对最终通关概率的影响。',
  '输入包含：回合/能量/血量/格挡、玩家状态、抽牌堆/弃牌堆数量、敌人血量/格挡/状态/当前意图、手牌效果与费用、牌组摘要，以及本地启发式评分。',
  '重点考虑：',
  '- 敌方本回合意图与预计伤害，能否挡住或将伤害降到安全范围；',
  '- 能否击杀敌人或消除威胁；',
  '- 能量与费用效率、抽牌与过牌、减费与能量；',
  '- 力量/敏捷/蓄势等成长牌的长线价值；',
  '- 遗物、牌组关键词协同、当前血量与危险程度；',
  '- **出牌顺序极其重要**：请按顺序规划，rank 越小越先出；优先考虑“本回合第1张牌”触发的额外效果、“仅限本回合第1张牌”的限制、0费抽牌/生成牌先出、顺风（下一张费用>0的牌费用-1）、蓄势/力量等对下一张攻击牌的加成；',
  '- 不要只看单张牌分数：localPlanSummary 是本地序列搜索给出的建议顺序，请参考但可以纠正；组合技、首张牌/第二张牌条件、手牌保留与费用曲线都要考虑；',
  '- 不可用（费用不足、仅限首张但已不是首张）的牌 rank 应靠后。',
  '不要假装精确；不确定时给较小的绝对值。',
  '',
  '只输出一个 JSON 对象，不要 Markdown 代码块，不要额外解释。JSON 结构必须为：',
  '{"summary":"一句话总体建议，不超过60字","ranking":[{"index":0,"rank":1,"winRateDelta":2.5,"confidence":"中","reason":"不超过60字"}]}',
  '要求：',
  '1. candidates 中每个 index 必须恰好出现一次；index=-1 代表“结束回合”。',
  '2. rank 从 1 开始，越小越推荐。',
  '3. winRateDelta 是选择该行动相对于“现在直接结束回合”的对最终通关概率影响估计（百分点），范围 -12 到 12，保留一位小数。',
  '4. reason 必须引用具体状态（例如“敌方胖丁本回合不攻击，皮皮将造成11点伤害，需要格挡/可击杀/先打力量”），不要空泛。',
  '5. 参考输入里的 localScore/localReasons，但可以纠正明显错误。',
  '6. 使用简体中文回答。',
].join('\n');

const SHOP_SYSTEM_PROMPT = [
  '你是宝可尖塔（PokéSpire）的商店采购顾问，游戏玩法类似《杀戮尖塔》。玩家刚进入商店，你要根据当前金币、牌组、遗物、血量与进度，推荐在当前金币预算内购买哪些卡牌/遗物/药水，以及购买优先级。',
  '输入包含：context（金币、血量、层数、进阶、药水栏、遗物、牌组规模等）、deck（牌组摘要）、items（商店里未售出的全部卡牌/遗物/药水，含价格、效果、本地评分与本地预算方案）。',
  '评估时重点考虑：',
  '- 卡牌与现有牌组的协同、费用曲线、重复牌、进化潜力、即时战力与长线成长；',
  '- 遗物与牌组关键词/现有遗物的配合；',
  '- 药水栏是否已满、药水的即时救急价值；',
  '- 价格与金币预算：buy 中物品总价不得超过 context.gold，可以考虑“先买一两件最关键的、留钱给后续商店/事件/删牌”，不要为了花光钱买低价值物品；',
  '- 金币不足但很关键的物品可以放入 ranking 前排但不能放入 buy，并在 reason 中说明金币不足。',
  '不要假装精确；不确定时给较小绝对值。',
  '',
  '只输出一个 JSON 对象，不要 Markdown 代码块，不要额外解释。JSON 结构必须为：',
  '{"summary":"一句话总体采购建议，不超过60字","buy":[0,2],"ranking":[{"index":0,"rank":1,"winRateDelta":2.5,"confidence":"中","reason":"不超过60字"}]}',
  '要求：',
  '1. buy 数组是建议购买的 items index 列表（可以为空数组），总价必须不超过 context.gold。',
  '2. ranking 必须包含每个 item index 恰好一次；rank 从 1 开始，越小越推荐购买。',
  '3. winRateDelta 是购买该物品相对不买对最终通关概率的影响估计（百分点），范围 -12 到 12，保留一位小数。',
  '4. reason 必须结合价格、具体效果与当前牌组/遗物/预算，不要空泛。',
  '5. 参考输入里的 localScore/localReasons/localPlan，但可以纠正明显错误（例如本地计划买了低价值物品、漏掉关键遗物）。',
  '6. 使用简体中文回答。',
].join('\n');

const BLESSING_SYSTEM_PROMPT = [
  '你是宝可尖塔（PokéSpire）的幕间祝福与遗物选择顾问，游戏玩法类似《杀戮尖塔》。每一幕开始时会出现博士/引路人的馈赠，给出若干祝福/遗物选项，玩家只能选择一项或跳过。',
  '输入包含：当前状态（金币、血量、牌组、已有遗物、药水栏、层数/幕、进阶难度）、牌组摘要，以及本次全部选项（label/hint）和本地启发式评分。',
  '评估时重点考虑：',
  '1. 选项的即时收益（遗物、金币、卡牌、药水、捕捉球等）与后续成长价值；',
  '2. 选项的负面代价：失去生命、敌人获得力量、污染牌组、限制路线等，并判断当前状态能否承受；',
  '3. 与现有牌组关键词、已有遗物、训练家体系的协同或冲突；',
  '4. 当前血量/金币/药水栏与进阶难度：血量低时保命和回复更重要，血厚牌强时可接受风险换资源；',
  '5. 选择后对下一幕 Boss/精英战的影响；不确定时不要假装精确。',
  '',
  '只输出一个 JSON 对象，不要 Markdown 代码块，不要额外解释。JSON 结构必须为：',
  '{"summary":"一句话总体建议，不超过60字","ranking":[{"index":0,"rank":1,"winRateDelta":2.5,"confidence":"中","reason":"不超过60字"}]}',
  '要求：',
  '1. ranking 必须包含每个 choice index 恰好一次；index=-1 代表跳过祝福。',
  '2. rank 从 1 开始，越小越推荐。',
  '3. winRateDelta 是选择该项相对直接跳过的最终通关概率影响估计（百分点），范围 -12 到 12，保留一位小数。',
  '4. reason 必须结合具体状态与选项效果/代价（例如血量、金币、牌组协同、已有遗物），不要空泛。',
  '5. 参考输入里的 localScore/localReasons，但可以纠正明显错误。',
  '6. 使用简体中文回答。',
].join('\n');

const MAP_SYSTEM_PROMPT = [
  '你是宝可尖塔（PokéSpire）的地图路线顾问，游戏玩法类似《杀戮尖塔》。玩家在岔路口只能选择当前高亮的可到达节点之一，你要根据当前局内状态和后续可达节点，推荐最有利的下一节点。',
  '输入包含：current state（金币、血量、牌组、遗物、药水、层数/幕、进阶难度）、deck（牌组摘要）、options（当前可选节点：type/typeLabel、label、next 后续可达节点类型，以及本地评分与理由）。',
  '评估时重点考虑：',
  '1. 节点类型：普通战斗（卡牌奖励与经验/进化）、精英（高风险高回报，掉遗物）、事件（可能有增益/代价）、商店（用金币调整牌组）、宝可梦中心（回复/整备）、宝箱（遗物）、首领（Boss 战）等；',
  '2. 当前血量与回复能力：低血量时避开精英/高强度战斗、优先宝可梦中心/事件；血量充足时可挑战精英；',
  '3. 金币：金币充足时商店价值更高（买牌/遗物/药水/删牌）；金币少时商店价值下降；',
  '4. 牌组大小、当前牌组强度/协同、已有遗物与药水、进阶难度 A 级；',
  '5. 后续可达节点（options[].next）：不只贪眼前一步，考虑下一层是否有精英、商店、中心、宝箱等；',
  '6. 不要假装精确；不确定时给较小绝对值。',
  '',
  '只输出一个 JSON 对象，不要 Markdown 代码块，不要额外解释。JSON 结构必须为：',
  '{"summary":"一句话路线建议，不超过60字","ranking":[{"index":0,"rank":1,"winRateDelta":2.5,"confidence":"中","reason":"不超过60字"}]}',
  '要求：',
  '1. ranking 必须包含每个 option index 恰好一次；rank 从 1 开始，越小越推荐。',
  '2. winRateDelta 是选择该节点相对其他可选节点平均水平对最终通关概率的影响估计（百分点），范围 -12 到 12，保留一位小数。',
  '3. reason 必须结合具体状态（如血量、金币、牌组、遗物）与节点/后续节点，不要空泛。',
  '4. 参考输入里的 localScore/localReasons，但可以纠正明显错误。',
  '5. 使用简体中文回答。',
].join('\n');

function getSettings() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(DEFAULT_SETTINGS, (items) => {
        resolve(Object.assign({}, DEFAULT_SETTINGS, items || {}));
      });
    } catch (e) {
      resolve(Object.assign({}, DEFAULT_SETTINGS));
    }
  });
}

function parseAiJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { return JSON.parse(s); } catch (e) { /* try extracting */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch (e) { /* ignore */ }
  }
  return null;
}

async function hasOriginPermission(endpoint) {
  let origin;
  try { origin = new URL(endpoint).origin; } catch (e) { return null; }
  const pattern = origin + '/*';
  try {
    const ok = await new Promise((resolve) => {
      chrome.permissions.contains({ origins: [pattern] }, (granted) => resolve(!!granted));
    });
    return ok ? pattern : null;
  } catch (e) {
    // If the permissions API is unavailable, let fetch decide.
    return pattern;
  }
}

async function requestChat(settings, messages, maxTokens, timeoutMs) {
  const apiKey = String(settings.apiKey || '').trim();
  if (!apiKey) {
    return { ok: false, code: 'NO_KEY', error: '尚未配置 AI API Key，请点击「设置」填写。' };
  }
  const model = String(settings.model || '').trim() || 'deepseek-chat';
  let base = String(settings.apiBaseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, code: 'BAD_URL', error: 'API Base URL 格式不正确（需要以 http:// 或 https:// 开头）。' };
  }
  let endpoint = base;
  if (!/\/chat\/completions$/i.test(endpoint)) endpoint = endpoint + '/chat/completions';

  const permitted = await hasOriginPermission(endpoint);
  if (!permitted) {
    return {
      ok: false, code: 'NO_PERMISSION',
      error: '尚未授权访问该 AI 接口域名。请打开扩展设置页，点击「保存并测试连接」并按提示允许访问。',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
      },
      body: JSON.stringify({ model, temperature: 0.2, max_tokens: maxTokens, messages }),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === 'AbortError') {
      return { ok: false, code: 'TIMEOUT', error: 'AI 请求超时（' + Math.round(timeoutMs / 1000) + ' 秒），请检查网络或稍后重试。' };
    }
    return { ok: false, code: 'NETWORK', error: 'AI 请求失败：' + String((e && e.message) || e) };
  }
  clearTimeout(timer);

  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!response.ok) {
    let detail = '';
    if (data && data.error) {
      detail = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    } else {
      detail = text.slice(0, 300);
    }
    if (response.status === 401) return { ok: false, code: 'AUTH', error: 'API Key 无效或已过期（401）。' + (detail ? ' ' + detail : '') };
    if (response.status === 403) return { ok: false, code: 'AUTH', error: '接口拒绝访问（403）：' + detail };
    if (response.status === 404) return { ok: false, code: 'NOT_FOUND', error: '接口地址或模型不存在（404）：' + detail };
    if (response.status === 429) return { ok: false, code: 'RATE', error: '请求过于频繁或额度不足（429）：' + detail };
    return { ok: false, error: 'AI 接口返回 HTTP ' + response.status + '：' + detail };
  }
  if (!data) return { ok: false, error: 'AI 接口返回的不是 JSON（可能代理/网关返回了 HTML）。' };
  const choice = data.choices && data.choices[0];
  const content = choice && (choice.message && choice.message.content != null ? choice.message.content : choice.text);
  if (!content) return { ok: false, error: 'AI 响应中没有文本内容。' };
  return { ok: true, content: String(content), model: data.model || model, usage: data.usage || null };
}

async function analyzeWithAI(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: '缺少分析数据。' };
  }
  const settings = await getSettings();
  const mode = payload && payload.mode;
  const systemPrompt = mode === 'battle' ? BATTLE_SYSTEM_PROMPT
    : (mode === 'shop' ? SHOP_SYSTEM_PROMPT
      : (mode === 'blessing' ? BLESSING_SYSTEM_PROMPT
        : (mode === 'map' ? MAP_SYSTEM_PROMPT : SYSTEM_PROMPT)));
  const res = await requestChat(settings, [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: JSON.stringify(payload) },
  ], 1200, 45000);
  if (!res.ok) return { ok: false, code: res.code, error: res.error };
  const parsed = parseAiJson(res.content);
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: '无法解析 AI 返回的 JSON：' + res.content.slice(0, 180) };
  }
  return { ok: true, result: parsed, model: res.model, usage: res.usage };
}

async function testConnection() {
  const settings = await getSettings();
  const res = await requestChat(settings, [
    { role: 'user', content: '只回复两个字母：OK' },
  ], 16, 20000);
  if (!res.ok) return { ok: false, code: res.code, error: res.error };
  return { ok: true, reply: res.content.slice(0, 60), model: res.model };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (msg.type === 'spire-advisor:aiAnalyze') {
    analyzeWithAI(msg.payload)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'spire-advisor:testAI') {
    testConnection()
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'spire-advisor:openOptions') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});
