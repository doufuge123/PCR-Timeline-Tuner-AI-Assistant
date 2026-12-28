/**
 * ai.js —— AI 外接模块（多后端，OpenAI 兼容为主）
 *
 * 职责：统一封装多种 AI 后端，前端通过 ai:chat 调用，无需关心具体后端。
 *
 * 二次开发说明：
 *   - 大多数后端都是 OpenAI 兼容协议（base_url + api_key + model），
 *     只需在 OPENAI_COMPAT 表里加一行即可。
 *   - 要新增非 OpenAI 协议的后端（如 Anthropic 原生、Gemini 原生），
 *     单独写一个 provider 对象（含 id/name/chat 函数）。
 *   - chat(req) 的 req 格式：{ provider, messages:[{role,content}], apiKey?, model?, baseUrl? }
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const moaxisKb = require('./moaxis-kb');

// ============ 配置持久化（本地保存 API Key，重启不丢） ============
// 配置文件路径：用户目录下 .workbuddy/pcr-mzq-ai-config.json
const CONFIG_FILE = path.join(os.homedir(), '.workbuddy', 'pcr-mzq-ai-config.json');

// AI 配置默认值
const DEFAULT_CONFIG = {
  provider: 'deepseek',           // 当前后端
  deepseekKey: '',                // DeepSeek API Key
  deepseekModel: 'deepseek-chat',
  ollamaHost: 'http://localhost:11434',
  ollamaModel: 'qwen2.5:7b',
  // 其它后端各自的 Key / 模型（键名 = providerId + 'Key' / providerId + 'Model'）
  zhipuKey: '',          zhipuModel: 'glm-4.6-flash',
  kimiKey: '',           kimiModel: 'kimi-k3.1-pro',
  qwenKey: '',           qwenModel: 'qwen-plus',
  doubaoKey: '',         doubaoModel: 'doubao-seed-2-1-lite-260915',
  siliconflowKey: '',    siliconflowModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  openrouterKey: '',     openrouterModel: 'deepseek/deepseek-chat',
  openaiKey: '',         openaiModel: 'gpt-6-luna',
  customKey: '',         customModel: '', customBaseUrl: '',
};

// 启动时从本地文件加载配置（失败则用默认值，不报错）
let config = loadConfig();

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
      const saved = JSON.parse(raw);
      return { ...DEFAULT_CONFIG, ...saved };
    }
  } catch (e) {
    // 配置文件损坏或不可读，忽略，用默认值
  }
  return { ...DEFAULT_CONFIG };
}

// 把当前配置写回本地文件
function persistConfig() {
  try {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * OpenAI 兼容后端表。chat 走通用 chatCompletions 请求。
 * 每个条目：{ id, name, baseUrl, defaultModel, needKey }（model 为空时用 config 里对应的 Key）
 */
const OPENAI_COMPAT = {
  deepseek: {
    name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat', keyField: 'deepseekKey', modelField: 'deepseekModel',
  },
  zhipu: {
    name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.6-flash', keyField: 'zhipuKey', modelField: 'zhipuModel',
  },
  kimi: {
    name: '月之暗面 Kimi', baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3.1-pro', keyField: 'kimiKey', modelField: 'kimiModel',
  },
  qwen: {
    name: '通义千问(百炼)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus', keyField: 'qwenKey', modelField: 'qwenModel',
  },
  doubao: {
    name: '豆包(火山方舟)', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-2-1-lite-260915', keyField: 'doubaoKey', modelField: 'doubaoModel',
  },
  siliconflow: {
    name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', keyField: 'siliconflowKey', modelField: 'siliconflowModel',
  },
  openrouter: {
    name: 'OpenRouter(聚合)', baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'deepseek/deepseek-chat', keyField: 'openrouterKey', modelField: 'openrouterModel',
  },
  openai: {
    name: 'OpenAI', baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6-luna', keyField: 'openaiKey', modelField: 'openaiModel',
  },
  custom: {
    name: '自定义(OpenAI兼容)', baseUrl: '', defaultModel: '', keyField: 'customKey', modelField: 'customModel',
  },
};

// 各后端对应的 API Key 配置字段
function getKey(pid) {
  const entry = OPENAI_COMPAT[pid];
  if (!entry) return '';
  return config[entry.keyField] || '';
}
function getModel(pid, reqModel) {
  if (reqModel) return reqModel;
  const entry = OPENAI_COMPAT[pid];
  if (!entry) return '';
  return config[entry.modelField] || entry.defaultModel;
}
function getBaseUrl(pid, reqBaseUrl) {
  if (reqBaseUrl) return reqBaseUrl;
  const entry = OPENAI_COMPAT[pid];
  if (!entry) return '';
  if (pid === 'custom') return config.customBaseUrl;
  return entry.baseUrl;
}

// ============ 后端提供者表 ============
const PROVIDERS = {
  // —— OpenAI 兼容后端（统一走 chatCompletions）——
  ...Object.fromEntries(
    Object.keys(OPENAI_COMPAT).map((id) => [id, {
      name: OPENAI_COMPAT[id].name,
      async chat(req) {
        const key = req.apiKey || getKey(id);
        const model = getModel(id, req.model);
        const baseUrl = getBaseUrl(id, req.baseUrl);
        if (id !== 'custom' && !key) {
          throw new Error(`未设置 ${OPENAI_COMPAT[id].name} 的 API Key，请到「AI 设置」里填写`);
        }
        if (!baseUrl) throw new Error('未设置 baseUrl（自定义后端需填写完整地址）');
        return await chatCompletions({
          baseUrl, apiKey: key, model, messages: req.messages,
          extraHeaders: id === 'openrouter' ? { 'HTTP-Referer': 'pcr-mzq-ai', 'X-Title': 'PCR摸轴器AI助手' } : undefined,
        });
      },
    }])
  ),

  // —— 本地 Ollama（非 OpenAI 兼容，单独实现）——
  ollama: {
    name: '本地 Ollama',
    async chat(req) {
      const host = req.ollamaHost || config.ollamaHost;
      const url = new URL(host);
      const body = JSON.stringify({
        model: req.model || config.ollamaModel,
        messages: req.messages,
        stream: false,
      });
      const resp = await httpJson({
        host: url.hostname, port: url.port || 80, path: '/api/chat', method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }, body);
      return resp.message?.content || '(空回复)';
    },
  },
};

/**
 * 通用 OpenAI Chat Completions 请求。
 * 支持 http/https（根据 baseUrl 协议自动判断）。
 */
async function chatCompletions({ baseUrl, apiKey, model, messages, extraHeaders }) {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/$/, '') + '/chat/completions';
  const body = JSON.stringify({ model, messages, stream: false });
  const headers = {
    'Content-Type': 'application/json',
    ...(apiKey ? { 'Authorization': 'Bearer ' + apiKey } : {}),
    ...(extraHeaders || {}),
  };
  const resp = await httpJson({
    host: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path,
    method: 'POST',
    headers,
    https: url.protocol === 'https:',
  }, body);
  return resp.choices?.[0]?.message?.content || '(空回复)';
}

// 通用 HTTP JSON 请求（Node 原生，支持 http/https，无第三方依赖）
function httpJson(options, body) {
  const lib = options.https ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(options, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (res.statusCode >= 400) {
            reject(new Error('AI 请求失败 (' + res.statusCode + '): ' + (j.error?.message || data.slice(0, 200))));
          } else {
            resolve(j);
          }
        } catch (e) { reject(new Error('AI 响应解析失败: ' + e.message)); }
      });
    });
    req.on('error', (err) => reject(new Error('AI 连接失败: ' + err.message)));
    req.setTimeout(180000, () => { req.destroy(); reject(new Error('AI 请求超时')); });
    req.write(body || '');
    req.end();
  });
}

/**
 * 给对话消息注入「摸轴学知识库」system 提示。
 * - 若调用方已自带 system 消息 → 不注入（尊重调用方）
 * - 若消息是多模态分段（content 为数组，含 image_url）→ 不注入，避免干扰识图
 * - 若 req.useKnowledge === false → 不注入
 * @param {object} req { messages:[...] }
 * @returns {Array} 新的 messages 数组
 */
function buildMessagesWithKnowledge(req) {
  const msgs = Array.isArray(req && req.messages) ? req.messages.slice() : [];
  if (!req || req.useKnowledge === false) return msgs;
  if (msgs.some((m) => m && m.role === 'system')) return msgs;
  const lastUser = [...msgs].reverse().find((m) => m && m.role === 'user');
  if (!lastUser) return msgs;
  if (Array.isArray(lastUser.content)) return msgs; // 多模态消息
  const q = typeof lastUser.content === 'string' ? lastUser.content : '';
  if (!q.trim()) return msgs;
  const sys = moaxisKb.buildChatSystemPrompt(q);
  msgs.unshift({ role: 'system', content: sys });
  return msgs;
}

function register(ipcMain) {
  ipcMain.handle('ai:chat', async (e, req) => {
    const p = PROVIDERS[req.provider || config.provider];
    if (!p) throw new Error('未知 AI 后端: ' + req.provider);
    try {
      const reply = await p.chat({ ...req, messages: buildMessagesWithKnowledge(req) });
      return { ok: true, reply, provider: req.provider || config.provider };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('ai:setConfig', (e, cfg) => {
    config = { ...config, ...cfg };
    return true;
  });

  // 显式保存配置到本地文件（返回保存结果）
  ipcMain.handle('ai:saveConfig', (e, cfg) => {
    if (cfg) config = { ...config, ...cfg };
    const ok = persistConfig();
    return { ok, file: CONFIG_FILE };
  });

  ipcMain.handle('ai:getConfig', () => ({ ...config }));

  // 返回配置文件路径（供前端展示「已保存到哪里」）
  ipcMain.handle('ai:getConfigFile', () => CONFIG_FILE);

  // 返回所有可用后端（供前端下拉框动态生成）
  ipcMain.handle('ai:listProviders', () => {
    return Object.keys(PROVIDERS).map((id) => ({
      id,
      name: PROVIDERS[id].name,
      needKey: !!(OPENAI_COMPAT[id]),
      defaultModel: OPENAI_COMPAT[id] ? OPENAI_COMPAT[id].defaultModel : null,
    }));
  });
}

module.exports = { register, PROVIDERS, OPENAI_COMPAT, buildMessagesWithKnowledge };
