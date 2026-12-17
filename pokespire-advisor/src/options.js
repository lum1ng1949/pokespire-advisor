'use strict';

const DEFAULTS = {
  enabled: true,
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  trainingLogEnabled: true,
};

const $ = (id) => document.getElementById(id);

function setStatus(text, kind) {
  const el = $('status');
  el.textContent = text || '';
  el.className = 'status' + (kind ? ' ' + kind : '');
}

function load() {
  chrome.storage.local.get(DEFAULTS, (items) => {
    const s = Object.assign({}, DEFAULTS, items || {});
    $('enabled').checked = s.enabled !== false;
    $('apiBaseUrl').value = s.apiBaseUrl || DEFAULTS.apiBaseUrl;
    $('apiKey').value = s.apiKey || '';
    $('model').value = s.model || DEFAULTS.model;
    $('trainingLogEnabled').checked = s.trainingLogEnabled !== false;
    updateLogInfo();
  });
}

const LOG_KEY = 'spireAdvisorTrainingLogV1';

function getTrainingLog(cb) {
  chrome.storage.local.get([LOG_KEY], (items) => {
    const data = items && items[LOG_KEY];
    cb(data && typeof data === 'object' ? data : { version: 1, records: [] });
  });
}

function updateLogInfo() {
  getTrainingLog((data) => {
    const records = Array.isArray(data.records) ? data.records : [];
    const decisions = records.filter((r) => r.kind === 'decision').length;
    const choices = records.filter((r) => r.kind === 'choice').length;
    const bytes = JSON.stringify(data).length;
    const el = $('logInfo');
    if (el) el.textContent = '当前本地日志：' + decisions + ' 条决策，' + choices + ' 条点击选择，约 ' + Math.round(bytes / 1024) + ' KB（最多保留最近 1200 条）';
  });
}

function exportTrainingLog() {
  getTrainingLog((data) => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pokespire-advisor-training-log-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setStatus('训练日志已导出到浏览器下载文件夹（JSON，仅本地数据）。', 'ok');
  });
}

function clearTrainingLog() {
  if (!window.confirm('确定清空本地训练日志吗？此操作不可撤销。')) return;
  chrome.storage.local.remove([LOG_KEY], () => {
    updateLogInfo();
    setStatus('本地训练日志已清空。', 'ok');
  });
}

function containsHost(pattern) {
  return new Promise((resolve) => {
    try {
      chrome.permissions.contains({ origins: [pattern] }, (granted) => {
        resolve(!chrome.runtime.lastError && !!granted);
      });
    } catch (e) {
      resolve(false);
    }
  });
}

function requestHost(pattern) {
  return new Promise((resolve) => {
    try {
      chrome.permissions.request({ origins: [pattern] }, (granted) => {
        resolve(!chrome.runtime.lastError && !!granted);
      });
    } catch (e) {
      resolve(false);
    }
  });
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || '扩展后台无响应'));
        else resolve(response);
      });
    } catch (e) {
      reject(e);
    }
  });
}

async function saveAndMaybeTest(doTest) {
  const enabled = $('enabled').checked;
  const apiBaseUrl = $('apiBaseUrl').value.trim();
  const apiKey = $('apiKey').value.trim();
  const model = $('model').value.trim() || DEFAULTS.model;

  let origin = '';
  if (apiBaseUrl) {
    try {
      const u = new URL(apiBaseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
      origin = u.origin;
    } catch (e) {
      setStatus('API Base URL 格式不正确，请填写类似 https://api.deepseek.com/v1 的地址。', 'error');
      return;
    }
  }

  // Request the host permission while we still have the user gesture.
  if (apiKey && origin) {
    const pattern = origin + '/*';
    const already = await containsHost(pattern);
    if (!already) {
      const granted = await requestHost(pattern);
      if (!granted) {
        setStatus('设置未保存：需要允许访问 ' + origin + ' 才能调用 AI 接口。', 'error');
        return;
      }
    }
  }

  await new Promise((resolve) => {
  const trainingLogEnabled = $('trainingLogEnabled').checked;
  chrome.storage.local.set({ enabled, apiBaseUrl, apiKey, model, trainingLogEnabled }, () => resolve());
  });
  setStatus('设置已保存。', 'ok');

  if (!doTest) return;
  if (!apiKey) {
    setStatus('设置已保存；请填写 API Key 后再测试连接。', 'info');
    return;
  }
  setStatus('正在测试连接…', 'info');
  const testBtn = $('testBtn');
  testBtn.disabled = true;
  try {
    const res = await sendMessage({ type: 'spire-advisor:testAI' });
    if (res && res.ok) {
      setStatus('连接成功，模型 ' + (res.model || '') + ' 回复：「' + (res.reply || '') + '」', 'ok');
    } else {
      setStatus('连接失败：' + ((res && res.error) || '未知错误'), 'error');
    }
  } catch (e) {
    setStatus('连接失败：' + String((e && e.message) || e), 'error');
  } finally {
    testBtn.disabled = false;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  load();
  $('saveBtn').addEventListener('click', () => { saveAndMaybeTest(false); });
  $('testBtn').addEventListener('click', () => { saveAndMaybeTest(true); });
  $('exportLogBtn').addEventListener('click', exportTrainingLog);
  $('clearLogBtn').addEventListener('click', clearTrainingLog);
});
