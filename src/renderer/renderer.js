/**
 * renderer.js —— 前端逻辑（白色界面交互）
 * 通过 window.api 调用主进程暴露的能力（见 preload.js）。
 */

const $ = (id) => document.getElementById(id);

// ---- 顶部导航：主功能 / AI 助手 两个画面切换 ----
function switchView(name) {
  const isMain = name === 'main';
  $('navMain').classList.toggle('active', isMain);
  $('navAi').classList.toggle('active', !isMain);
  $('viewMain').style.display = isMain ? 'block' : 'none';
  $('viewAi').style.display = isMain ? 'none' : 'block';
}
$('navMain').addEventListener('click', () => switchView('main'));
$('navAi').addEventListener('click', () => switchView('ai'));

// ---- 标签页切换（AI 助手 / 优化记录） ----
function switchTab(name) {
  const isChat = name === 'chat';
  $('tabChat').classList.toggle('active', isChat);
  $('tabOptLog').classList.toggle('active', !isChat);
  $('panelChat').style.display = isChat ? 'flex' : 'none';
  $('panelOptLog').style.display = isChat ? 'none' : 'flex';
}
$('tabChat').addEventListener('click', () => switchTab('chat'));
$('tabOptLog').addEventListener('click', () => switchTab('opt'));

// 优化日志输出到「优化记录」区
function appendOptLog(text) {
  const div = document.createElement('div');
  div.className = 'optline';
  div.textContent = text;
  $('optLog').appendChild(div);
  $('optLog').scrollTop = $('optLog').scrollHeight;
}
$('btnClearOptLog').addEventListener('click', () => { $('optLog').innerHTML = ''; });

// ============ 优化停止机制（优雅停止） ============
// 每次点优化按钮时生成一个 taskId 传给后端；点「停止优化」时用该 taskId 请求取消。
// 后端会在当前迭代结束后返回（带 cancelled=true），前端据此保留当前最优并可生成轴。
let currentTaskId = null;   // 正在跑的优化 taskId
let isOptimizing = false;   // 是否有优化在跑

function genTaskId() {
  return 'opt-' + Date.now() + '-' + Math.floor(Math.random() * 100000);
}

// 开始一个优化任务：记录 taskId、启用停止按钮、禁用其它优化按钮
function beginOptimize(btnStopEl) {
  currentTaskId = genTaskId();
  isOptimizing = true;
  const stopBtn = $('btnStopOptimize');
  if (stopBtn) {
    stopBtn.disabled = false;
    stopBtn.textContent = '⏹ 停止优化';
  }
  // 禁用所有优化触发按钮，避免并发
  ['btnOptimize', 'btnOptimizeAi', 'btnAutoOptimize', 'btnGenetic', 'btnHybrid', 'btnStar', 'btnExEquip', 'btnFrameOptimize', 'btnCycle'].forEach((id) => {
    const b = $(id); if (b) b.disabled = true;
  });
  return currentTaskId;
}

// 结束一个优化任务：清除状态、恢复按钮
function endOptimize() {
  currentTaskId = null;
  isOptimizing = false;
  const stopBtn = $('btnStopOptimize');
  if (stopBtn) { stopBtn.disabled = true; stopBtn.textContent = '⏹ 停止优化'; }
  ['btnOptimize', 'btnOptimizeAi', 'btnAutoOptimize', 'btnGenetic', 'btnHybrid', 'btnStar', 'btnExEquip', 'btnFrameOptimize', 'btnCycle'].forEach((id) => {
    const b = $(id); if (b) b.disabled = false;
  });
}

// 停止按钮：向当前 taskId 发取消请求
$('btnStopOptimize').addEventListener('click', async () => {
  if (!currentTaskId) { appendOptLog('（当前没有正在运行的优化）'); return; }
  const stopBtn = $('btnStopOptimize');
  if (stopBtn) { stopBtn.disabled = true; stopBtn.textContent = '⏳ 正在停止…'; }
  appendOptLog('===== 已请求停止优化，将在当前迭代结束后返回当前最优 =====');
  try {
    await window.api.optimizeCancel(currentTaskId);
  } catch (e) {
    appendOptLog('✗ 停止请求失败: ' + e.message);
  }
});

// ---- 初始化 ----
async function init() {
  // 初始化预设轴库下拉
  initPresetAxes();

  // 主进程未捕获异常兜底提示（不再弹 Electron 报错框，显示在摸轴器结果区 + 日志）
  if (window.api.onMainError) {
    window.api.onMainError((msg) => {
      try {
        $('mzqResult').textContent = '主进程异常: ' + msg;
        appendOptLog('[主进程异常] ' + msg);
      } catch (e) {}
    });
  }

  // 读取当前状态
  try {
    const st = await window.api.getState();
    if (st.mzqPath) $('mzqPath').value = st.mzqPath;
    updateStatus(st.serverRunning || st.mzqRunning);
  } catch (e) {}

  // 读取 AI 配置
  try {
    await loadAiProviders();
  } catch (e) {}

  // 初始化为聊天面板（保证 display 走 flex 布局）
  switchTab('chat');
}

function updateStatus(on) {
  const s = $('status');
  s.textContent = on ? '已连接' : '未连接';
  s.classList.toggle('on', on);
}

// ---- 摸轴器 ----
$('btnStart').addEventListener('click', async () => {
  const p = $('mzqPath').value.trim();
  let r;
  try {
    r = await window.api.startMZQ(p || undefined);
  } catch (e) {
    $('mzqResult').textContent = '启动失败: ' + e.message;
    updateStatus(false);
    return;
  }
  // 用后端规范化后的目录回写输入框（去掉引号/误填的 exe 路径等）
  if (r && r.dir) $('mzqPath').value = r.dir;
  $('mzqResult').textContent = (r && r.messages ? r.messages.join('\n') : '启动失败');
  updateStatus(!!(r && r.ok));
});

$('btnStop').addEventListener('click', async () => {
  await window.api.stopMZQ();
  $('mzqResult').textContent = '已停止';
  updateStatus(false);
});

$('btnSim').addEventListener('click', async () => {
  $('mzqResult').textContent = '模拟中...';
  try {
    // 测试：发一个空请求，实际使用需传真实 BattleSimulationRequest
    const r = await window.api.simulate({});
    if (r.success === false) {
      $('mzqResult').textContent = '模拟失败: ' + (r.message || '请先启动摸轴器服务');
    } else {
      $('mzqResult').textContent =
        '伤害: ' + (r.totalDamage ?? '无') +
        '\n刀数: ' + (r.ubTime ? JSON.stringify(r.ubTime.map(a => a.length)) : '无');
    }
  } catch (e) {
    $('mzqResult').textContent = '错误: ' + e.message;
  }
});

// ---- 轴文件 ----
let currentAxis = null;  // 当前导入的轴（含 ubExecTime / raw save / chars / bossInfo / avatars）

// 用户在 UI 上手动改了队伍（换角色 / 增删角色）→ 作废已导入的旧轴，避免「轴优化」继续用旧队伍。
// 只针对「换角色 + 增删角色」触发；练度/属性微调不触发（导入轴本身带练度，允许微调）。
function invalidateCurrentAxis() {
  if (currentAxis) {
    currentAxis = null;
    const info = $('axisInfo');
    if (info) {
      const cur = info.textContent || '';
      const hint = '（已手动修改队伍，导入轴已作废；优化将改用当前 UI 队伍）';
      info.textContent = cur.includes(hint) ? cur : (cur ? cur + '\n' + hint : hint);
    }
  }
}

$('btnOpenAxis').addEventListener('click', async () => {
  const p = await window.api.axisOpenDialog();
  if (!p) return;
  await loadAxisFile(p);
});

// ---- 预设轴库：内置常用轴（xlsx 路径）快速载入 ----
// 路径基于当前用户主目录（<home>/Desktop/软件/pcr脚本/），不写死用户名。
const PRESET_DIR = ((window.api && window.api.homeDir) || '').replace(/\\/g, '/') + '/Desktop/软件/pcr脚本';
const PRESET_AXES = [
  { label: 'D3 库露露·卯月·水银·似似花·梦狐 — 35102w（SET轴初版）', file: 'D3-库露露卯月水银似似花梦狐-35102w.xlsx' },
  { label: 'D3 库露露·卯月·水银·似似花·梦狐 — 33635w（真实时序）', file: 'D3-库露露卯月水银似似花梦狐-33635w-真实时序.xlsx' },
  { label: 'D3 库露露·卯月·水银·似似花·梦狐 — 34595w（真实时序）', file: 'D3-库露露卯月水银似似花梦狐-34595w-真实时序.xlsx' },
  { label: 'D3 库露露·卯月·水银·似似花·梦狐 — 优化稳定连点轴', file: 'D3-库露露卯月水银似似花梦狐-优化稳定连点轴.xlsx' },
  { label: 'D3 库露露·卯月·水银·似似花·梦狐 — 优化连点轴错开1帧', file: 'D3-库露露卯月水银似似花梦狐-优化连点轴错开1帧.xlsx' },
  { label: 'D3 库露露·卯月·水银·似似花·梦狐 — 优化连点轴错开5帧', file: 'D3-库露露卯月水银似似花梦狐-优化连点轴错开5帧.xlsx' },
].map((x) => ({ label: x.label, path: PRESET_DIR + '/' + x.file }));

function initPresetAxes() {
  const sel = $('presetAxis');
  if (!sel) return;
  sel.innerHTML = '';
  PRESET_AXES.forEach((a, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = a.label;
    sel.appendChild(o);
  });
}

$('btnLoadPreset').addEventListener('click', async () => {
  const sel = $('presetAxis');
  const idx = parseInt(sel.value, 10);
  const preset = PRESET_AXES[idx];
  if (!preset) { alert('请先选择预设轴'); return; }
  // 文件存在性检查（主进程侧会报错，这里先提示）
  const ok = await window.api.axisExists(preset.path);
  if (ok === false) {
    alert('预设轴文件不存在：\n' + preset.path);
    return;
  }
  await loadAxisFile(preset.path);
});

// 导入 xlsx/json 轴文件：显示信息 + 渲染队伍（带头像）+ 填槽 + 填 Boss
async function loadAxisFile(p) {
  try {
    const info = await window.api.axisLoad(p);
    currentAxis = info;  // 缓存当前轴
    $('axisInfo').textContent = formatAxis(info);
    if (info.type === 'xlsx' && info.chars && info.chars.length) {
      // 确保全局角色表已加载（用于 unitId -> 中文名映射 + 槽位下拉框）
      if (!unitList || unitList.length === 0) {
        try { unitList = await window.api.teamListUnits($('mzqPath').value.trim() || undefined); } catch (e) {}
      }
      const nameMap = {};
      for (const u of unitList) nameMap[u.id] = u.name;
      const chars = info.chars.map((c) => ({ ...c, name: nameMap[c.unitId] || ('角色' + c.unitId) }));
      currentAxis._names = chars.map((c) => c.name);
      // 同步队伍到界面槽位（角色 + Boss），让界面实时反映载入的轴队伍
      renderTeamToUI(chars, info.bossInfo, info.avatars || null);
      $('teamResult').textContent =
        '已从轴文件读取阵容:\n' +
        chars.map((c) => `${c.name}(${c.unitId}) lv${c.level}/R${c.rank}`).join('\n') +
        '\n\nBoss: ' + (info.bossInfo?.selectedEnemyIDs || []).join(',') +
        '  周目: ' + (info.bossInfo?.currentTurn || 0);
    }
  } catch (e) {
    $('axisInfo').textContent = '读取失败: ' + e.message;
  }
}

// 负优化（拆多押）：对当前轴的 UB 帧做错开，并跑模拟对比拆前/拆后伤害
$('btnDestagger').addEventListener('click', async () => {
  const out = $('destaggerResult');
  try {
    if (!currentAxis || !currentAxis.ubExecTime) {
      out.textContent = '请先导入一个 xlsx 轴文件';
      return;
    }
    const gap = parseInt($('destaggerGap').value, 10) || 2;
    const r = await window.api.axisDestagger({ ubExecTime: currentAxis.ubExecTime, minGap: gap });
    // 展示错开结果
    const names = currentAxis._names || currentAxis.chars.map((c) => '角色' + c.unitId);
    let txt = '拆多押完成（最小间隔 ' + gap + ' 帧）:\n\n';
    if (r.changes.length === 0) {
      txt += '没有发现需要错开的同帧/相邻帧 UB，轴已经足够松散。';
    } else {
      txt += '共错开 ' + r.changes.length + ' 处:\n';
      for (const ch of r.changes) {
        txt += '  ' + (names[ch.charIndex] || ('角色' + ch.charIndex)) +
          ' 第' + (ch.pos + 1) + '刀: ' + ch.oldFrame + ' → ' + ch.newFrame + '\n';
      }
    }
    txt += '\n错开后帧（P1→P5）:\n';
    for (let i = 0; i < 5; i++) {
      txt += '  ' + (names[i] || ('P' + (i + 1))) + ': ' + (r.ubExecTime[i] || []).join(',') + '\n';
    }
    out.textContent = txt;
    // 缓存错开后的帧，供「生成轴到目录」使用
    currentAxis._destaggeredUb = r.ubExecTime;
    lastDestaggerResult = { ubExecTime: r.ubExecTime, gap, names };
    $('btnSaveDestagger').disabled = !destaggerSaveDir;
    appendOptLog('[拆多押] 最小间隔' + gap + '帧，错开 ' + r.changes.length + ' 处');

    // 拆完后跑模拟对比伤害（拆前 vs 拆后）
    try {
      const { req } = await collectAndBuildRequest();
      // 拆前伤害：用原始帧
      const frameReqBefore = JSON.parse(JSON.stringify(req));
      frameReqBefore.UBExecTimeList = (currentAxis.ubExecTime || []).map((row) => row.map((x) => Number(x)));
      frameReqBefore.IsSetMode = false;
      frameReqBefore.IsAutoMode = false;
      // 拆后伤害：用错开后的帧
      const frameReqAfter = JSON.parse(JSON.stringify(req));
      frameReqAfter.UBExecTimeList = r.ubExecTime.map((row) => row.map((x) => Number(x)));
      frameReqAfter.IsSetMode = false;
      frameReqAfter.IsAutoMode = false;

      out.textContent += '\n\n正在模拟拆前/拆后伤害对比...';
      const [before, after] = await Promise.all([
        window.api.simulate(frameReqBefore),
        window.api.simulate(frameReqAfter),
      ]);
      const dBefore = before.totalDamage ?? 0;
      const dAfter = after.totalDamage ?? 0;
      const diff = dAfter - dBefore;
      out.textContent +=
        '\n\n=== 模拟对比 ===\n' +
        '拆前伤害: ' + dBefore + ' (' + (dBefore / 1e4).toFixed(1) + 'w)\n' +
        '拆后伤害: ' + dAfter + ' (' + (dAfter / 1e4).toFixed(1) + 'w)\n' +
        '差值: ' + (diff >= 0 ? '+' : '') + (diff / 1e4).toFixed(1) + 'w' +
        (diff >= 0 ? '（拆多押后伤害未下降，容错提升）' : '（注意：拆多押损失了 ' + (-diff / 1e4).toFixed(1) + 'w 伤害）');
      appendOptLog('[拆多押模拟] 拆前 ' + (dBefore / 1e4).toFixed(1) + 'w → 拆后 ' + (dAfter / 1e4).toFixed(1) + 'w（' + (diff >= 0 ? '+' : '') + (diff / 1e4).toFixed(1) + 'w）');
    } catch (simErr) {
      out.textContent += '\n\n（模拟对比失败: ' + simErr.message + '，请确认已启动摸轴器服务）';
    }
  } catch (e) {
    out.textContent = '拆多押失败: ' + e.message;
  }
});

// 负优化（拆多押）的生成目录 + 生成轴
let destaggerSaveDir = null;       // 负优化选择的生成目录
let lastDestaggerResult = null;    // 最近一次拆多押结果（含错开帧）

$('btnChooseDirDestagger').addEventListener('click', async () => {
  const dir = await window.api.axisChooseDir();
  if (dir) {
    destaggerSaveDir = dir;
    $('destaggerDir').textContent = '生成目录: ' + dir;
    $('btnSaveDestagger').disabled = !lastDestaggerResult;
  }
});

$('btnSaveDestagger').addEventListener('click', async () => {
  if (!lastDestaggerResult) { alert('请先对当前轴拆多押'); return; }
  if (!destaggerSaveDir) { alert('请先选择生成目录'); return; }
  const r = lastDestaggerResult;
  try {
    const save = await window.api.teamBuildAxisSave($('mzqPath').value.trim() || undefined, {
      seed: 666,
      timeLineName: '拆多押轴-' + (r.gap || 2) + '帧',
    });
    // 用拆多押后的错开帧
    save.UBExecTime = r.ubExecTime.map((row) => row.map((x) => Math.round(x)));
    const fileName = '拆多押轴-' + (r.gap || 2) + '帧.xlsx';
    const filePath = destaggerSaveDir.replace(/[\\/]+$/, '') + '\\' + fileName;
    await window.api.axisSaveOptimizedAxis({ filePath, save, ubExecTime: r.ubExecTime });
    $('destaggerDir').textContent = '已生成: ' + filePath;
    appendOptLog('✓ 拆多押轴已生成到: ' + filePath);
  } catch (e) {
    $('destaggerDir').textContent = '生成失败: ' + e.message;
  }
});

function formatAxis(info) {
  if (info.type === 'xlsx') {
    return '标题: ' + (info.title || '无') +
      '\n角色: ' + (info.chars || []).map(c => c.unitId).join(', ') +
      '\nUB帧数: ' + (info.ubExecTime ? info.ubExecTime.map(a => a.length).join('/') : '无') +
      (info.avatars?.boss ? '\n头像: 已提取（角色' + Object.keys(info.avatars.chars || {}).length + ' + Boss）' : '');
  }
  return 'caozuo 条数: ' + info.caozuo.length + '\n' + info.caozuo.join('\n');
}

// 把「轴信息区」同步成当前槽位队伍（换角色/读队伍后调用），
// 避免出现「轴标题/角色还停在导入轴，实际队伍却是槽位新选」的脱节。
function syncAxisInfoFromSlots() {
  const slots = $('unitSlots').children;
  const names = [];
  const ids = [];
  for (const slot of slots) {
    const sel = slot.querySelector('.slot-unit');
    if (sel && sel.value) {
      ids.push(parseInt(sel.value, 10));
      names.push(sel.options[sel.selectedIndex].textContent.replace(/\s*\(\d+\)\s*$/, ''));
    }
  }
  if (names.length === 0) return;
  const boss = $('enemyIds').value.trim();
  const turn = $('currentTurn').value;
  $('axisInfo').textContent =
    '当前队伍（槽位）:\n' +
    '角色: ' + names.join(' / ') + '\n' +
    '角色ID: ' + ids.join(', ') +
    (boss ? '\nBoss: ' + boss : '') +
    (turn ? '  周目: ' + turn : '') +
    '\n（UB 帧待 auto 跑一遍 / 优化后生成）';
}

// ---- AI ----
let aiProviders = [];   // [{id, name, needKey, defaultModel}]

// 加载 AI 后端列表并填充下拉框
async function loadAiProviders() {
  try {
    aiProviders = await window.api.aiListProviders();
    const sel = $('aiProvider');
    sel.innerHTML = '';
    for (const p of aiProviders) {
      const o = document.createElement('option');
      o.value = p.id; o.textContent = p.name;
      sel.appendChild(o);
    }
    // 恢复当前后端
    try {
      const cfg = await window.api.aiGetConfig();
      if (cfg.provider) sel.value = cfg.provider;
      applyProviderUI(cfg.provider, cfg);
    } catch (e) {}
  } catch (e) {
    // 降级：保持默认两个选项
  }
}

// 根据后端切换 UI（是否显示 Key / baseUrl / 默认模型）
function applyProviderUI(provider, cfg) {
  cfg = cfg || {};
  const p = aiProviders.find((x) => x.id === provider);
  const isOllama = provider === 'ollama';
  const isCustom = provider === 'custom';
  $('keyField').style.display = isOllama ? 'none' : 'flex';
  $('baseUrlField').style.display = isCustom ? 'flex' : 'none';
  // 填模型
  if (p && p.defaultModel) {
    $('aiModel').value = cfg[provider + 'Model'] || p.defaultModel;
  } else if (isOllama) {
    $('aiModel').value = cfg.ollamaModel || 'qwen2.5:7b';
  }
  // 填 Key（从 config 里取对应后端的 key）
  if (!isOllama && p) {
    $('apiKey').value = cfg[p.id + 'Key'] || '';
  }
}

$('aiProvider').addEventListener('change', async () => {
  const v = $('aiProvider').value;
  const cfg = await window.api.aiGetConfig();
  applyProviderUI(v, cfg);
});

async function sendChat() {
  const text = $('chatInput').value.trim();
  if (!text) return;
  const provider = $('aiProvider').value;

  appendMsg('user', text);
  $('chatInput').value = '';

  // 保存配置：把当前 key/model/baseUrl 存到对应后端字段（并持久化）
  await saveAiConfig(false);

  const req = {
    provider,
    apiKey: $('apiKey').value,
    model: $('aiModel').value,
    baseUrl: $('aiBaseUrl').value,
    messages: [{ role: 'user', content: text }],
  };

  const r = await window.api.aiChat(req);
  if (r.ok) appendMsg('ai', r.reply);
  else appendMsg('err', '错误: ' + r.error);
}

// 收集当前表单的后端配置并保存（persist=true 时写本地文件并提示）
async function saveAiConfig(persist) {
  const provider = $('aiProvider').value;
  const cfg = { provider };
  if (provider === 'ollama') {
    cfg.ollamaModel = $('aiModel').value;
  } else {
    cfg[provider + 'Key'] = $('apiKey').value;
    cfg[provider + 'Model'] = $('aiModel').value;
    if (provider === 'custom') cfg.customBaseUrl = $('aiBaseUrl').value;
  }
  if (persist) {
    const res = await window.api.aiSaveConfig(cfg);
    if (res && res.ok) {
      $('aiSaveHint').textContent = '✅ 已保存到 ' + res.file;
    } else {
      $('aiSaveHint').textContent = '⚠ 保存失败';
    }
  } else {
    await window.api.aiSetConfig(cfg);
  }
  return cfg;
}

$('btnSend').addEventListener('click', sendChat);
$('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });

$('btnSaveAiConfig').addEventListener('click', async () => {
  await saveAiConfig(true);
});

function appendMsg(type, text) {
  const div = document.createElement('div');
  div.className = 'msg ' + type;
  div.textContent = text;
  $('chatLog').appendChild(div);
  $('chatLog').scrollTop = $('chatLog').scrollHeight;
}

// ============ 队伍配置（选角色 + 练度 + 装备） ============
let unitList = [];   // [{id, name}]
let slotSeq = 0;     // 角色位自增序号
let defaultUnit = null;
let defaultSetting = null;

// 练度字段定义（每个角色可覆盖）
const UNIT_FIELDS = [
  { key: 'level', label: '等级', def: 364, min: 1, max: 400 },
  { key: 'rarity', label: '星级', def: 5, min: 1, max: 6 },
  { key: 'rank', label: '品级', def: 39, min: 1, max: 50 },
  { key: 'uniqueEqLv', label: '专武', def: 370, min: -1, max: 400 },
];

// 展开面板里的属性字段（技能等级 + EX 装备等）
const ATTR_FIELDS = [
  { key: 'skillLevel0', label: '技能1', def: 364, min: 1, max: 400 },
  { key: 'skillLevel1', label: '技能2', def: 364, min: 1, max: 400 },
  { key: 'skillLevel2', label: 'EX技能', def: 364, min: 1, max: 400 },
  { key: 'skillLevel3', label: '大招', def: 364, min: 1, max: 400 },
  { key: 'uniqueEq2Lv', label: '专武2', def: -1, min: -1, max: 400 },
  { key: 'love', label: '羁绊', def: 114514, min: 0, max: 999999 },
  { key: 'love2', label: '羁绊2', def: 8, min: 0, max: 12 },
  { key: 'connectRank', label: '连接', def: 0, min: 0, max: 5 },
];

async function loadTeamData() {
  try {
    unitList = await window.api.teamListUnits($('mzqPath').value.trim() || undefined);
    const d = await window.api.teamGetDefaults();
    defaultUnit = d.unit;
    defaultSetting = d.setting;
  } catch (e) {
    $('teamResult').textContent = '加载角色数据失败: ' + e.message;
    unitList = [];
  }
}

// 创建一个角色槽
// opts: { avatar: dataUrl, name: string }  带头像和名字，把「摘要」融合进槽内
function createSlot(unitId, data, opts) {
  const slot = document.createElement('div');
  slot.className = 'unitslot';
  slot.dataset.slot = slotSeq++;

  // 头部：头像 + 位置标签 + 角色下拉 + 展开按钮 + 删除
  const head = document.createElement('div');
  head.className = 'slot-head';

  // 头像（有真实图片用图片，否则文字占位）
  const avatar = document.createElement('div');
  const isBoss = false;
  if (opts && opts.avatar) {
    avatar.className = 'avatar slot-avatar';
    const img = document.createElement('img');
    img.src = opts.avatar;
    img.alt = opts.name || '';
    avatar.appendChild(img);
  } else {
    avatar.className = 'avatar slot-avatar';
    avatar.textContent = (opts && opts.name ? opts.name.charAt(0) : '?');
  }

  const label = document.createElement('span');
  label.className = 'slot-label';
  label.textContent = 'P' + ($('unitSlots').children.length + 1);
  const sel = document.createElement('select');
  sel.className = 'slot-unit';
  const opt0 = document.createElement('option');
  opt0.value = ''; opt0.textContent = '选择角色...';
  sel.appendChild(opt0);
  for (const u of unitList) {
    const o = document.createElement('option');
    o.value = u.id; o.textContent = `${u.name} (${u.id})`;
    sel.appendChild(o);
  }
  if (unitId != null) sel.value = String(unitId);

  // 换角色时同步刷新轴信息区，避免「轴标题/角色」与「当前槽位队伍」脱节
  sel.addEventListener('change', () => {
    syncAxisInfoFromSlots();
    invalidateCurrentAxis();
  });

  // 滚轮切换角色（在角色下拉框上滚动即可切换前后角色，无需点开）
  sel.addEventListener('wheel', (e) => {
    if (sel.options.length < 2) return;
    const opts = Array.from(sel.options).filter((o) => o.value !== '');
    if (opts.length === 0) return;
    e.preventDefault();
    const curIdx = opts.findIndex((o) => o.value === sel.value);
    const dir = e.deltaY > 0 ? 1 : -1;   // 向下滚动=下一个，向上=上一个
    let next = curIdx < 0 ? (dir > 0 ? 0 : opts.length - 1) : curIdx + dir;
    if (next >= opts.length) next = 0;
    if (next < 0) next = opts.length - 1;
    sel.value = opts[next].value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });

  // 展开按钮（角色属性）
  const toggle = document.createElement('button');
  toggle.className = 'btn-toggle';
  toggle.textContent = '属性';
  toggle.title = '展开角色属性 / 技能 / EX 装备';

  const del = document.createElement('button');
  del.className = 'btn-remove';
  del.textContent = '✕';
  del.title = '移除该角色位';
  del.addEventListener('click', () => {
    slot.remove();
    renumberSlots();
    invalidateCurrentAxis();
  });
  head.appendChild(avatar); head.appendChild(label); head.appendChild(sel); head.appendChild(toggle); head.appendChild(del);

  // 练度格子（等级/星级/品级/专武）
  const stats = document.createElement('div');
  stats.className = 'slot-stats';
  const inputs = {};
  for (const f of UNIT_FIELDS) {
    const mini = document.createElement('div');
    mini.className = 'mini';
    const lb = document.createElement('label');
    lb.textContent = f.label;
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.min = f.min; inp.max = f.max;
    inp.value = (data && data[f.key] != null) ? data[f.key] : f.def;
    inp.dataset.key = f.key;
    mini.appendChild(lb); mini.appendChild(inp);
    stats.appendChild(mini);
    inputs[f.key] = inp;
  }

  // 属性展开面板（技能等级 + EX 装备）
  const panel = document.createElement('div');
  panel.className = 'attr-panel';

  // 技能等级区
  const skillTitle = document.createElement('div');
  skillTitle.className = 'attr-title';
  skillTitle.textContent = '技能等级 / 属性';
  const attrGrid = document.createElement('div');
  attrGrid.className = 'attr-grid';
  const attrInputs = {};
  for (const f of ATTR_FIELDS) {
    const mini = document.createElement('div');
    mini.className = 'mini';
    const lb = document.createElement('label');
    lb.textContent = f.label;
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.min = f.min; inp.max = f.max;
    inp.value = (data && data[f.key] != null) ? data[f.key] : f.def;
    inp.dataset.key = f.key;
    mini.appendChild(lb); mini.appendChild(inp);
    attrGrid.appendChild(mini);
    attrInputs[f.key] = inp;
  }

  // 专武 + 专武2 强化开关
  const plusTitle = document.createElement('div');
  plusTitle.className = 'attr-title';
  plusTitle.textContent = '专武强化';
  const plusGrid = document.createElement('div');
  plusGrid.className = 'attr-grid';
  const cb1 = makeCheck('uniqueEqPlus', '专武+', data?.uniqueEqPlus);
  const cb2 = makeCheck('uniqueEq2Plus', '专武2+', data?.uniqueEq2Plus);
  plusGrid.appendChild(cb1); plusGrid.appendChild(cb2);

  // EX 装备区（特殊装备）
  const exTitle = document.createElement('div');
  exTitle.className = 'attr-title';
  exTitle.textContent = 'EX 装备（特殊装备）';
  const exRow = document.createElement('div');
  exRow.className = 'ex-row';
  const exLb = document.createElement('label');
  exLb.textContent = '装备ID';
  const exIn1 = makeNum('exEquip0', data?.exEquip?.[0] ?? 0);
  const exIn2 = makeNum('exEquip1', data?.exEquip?.[1] ?? 0);
  const exIn3 = makeNum('exEquip2', data?.exEquip?.[2] ?? 0);
  const exLb2 = document.createElement('label');
  exLb2.textContent = '强化';
  const exLv1 = makeNum('exEquipLevel0', data?.exEquipLevel?.[0] ?? 5);
  const exLv2 = makeNum('exEquipLevel1', data?.exEquipLevel?.[1] ?? 5);
  const exLv3 = makeNum('exEquipLevel2', data?.exEquipLevel?.[2] ?? 5);
  exRow.appendChild(exLb);
  exRow.appendChild(exIn1); exRow.appendChild(exIn2); exRow.appendChild(exIn3);
  exRow.appendChild(exLb2);
  exRow.appendChild(exLv1); exRow.appendChild(exLv2); exRow.appendChild(exLv3);

  panel.appendChild(skillTitle);
  panel.appendChild(attrGrid);
  panel.appendChild(plusTitle);
  panel.appendChild(plusGrid);
  panel.appendChild(exTitle);
  panel.appendChild(exRow);

  // 展开/收起
  toggle.addEventListener('click', () => {
    panel.classList.toggle('open');
    toggle.textContent = panel.classList.contains('open') ? '收起' : '属性';
  });

  slot.appendChild(head);
  slot.appendChild(stats);
  slot.appendChild(panel);
  $('unitSlots').appendChild(slot);
  return { slot, sel, inputs, attrInputs };
}

function makeCheck(key, label, checked) {
  const mini = document.createElement('div');
  mini.className = 'mini';
  const lb = document.createElement('label');
  lb.textContent = label;
  const inp = document.createElement('input');
  inp.type = 'checkbox';
  inp.checked = !!checked;
  inp.dataset.key = key;
  mini.appendChild(lb); mini.appendChild(inp);
  return mini;
}

function makeNum(key, val) {
  const inp = document.createElement('input');
  inp.type = 'number';
  inp.value = val;
  inp.dataset.key = key;
  return inp;
}

function renumberSlots() {
  const slots = $('unitSlots').children;
  for (let i = 0; i < slots.length; i++) {
    slots[i].querySelector('.slot-label').textContent = 'P' + (i + 1);
  }
}

// 一键满练度：把所有槽的练度重置为默认满练度
function maxAllSlots() {
  const slots = $('unitSlots').children;
  for (const slot of slots) {
    const inputs = slot.querySelectorAll('.slot-stats input');
    for (const inp of inputs) {
      const f = UNIT_FIELDS.find((x) => x.key === inp.dataset.key);
      if (f) inp.value = f.def;
    }
    // 属性面板也重置
    const attrInputs = slot.querySelectorAll('.attr-panel input');
    for (const inp of attrInputs) {
      const f = ATTR_FIELDS.find((x) => x.key === inp.dataset.key);
      if (f) inp.value = f.def;
      else if (inp.type === 'checkbox') inp.checked = false;
    }
  }
  $('playerLevel').value = defaultSetting?.playerLevel ?? 364;
}

// 从属性面板收集字段到 override
function collectAttr(slot, override) {
  const attrInputs = slot.querySelectorAll('.attr-panel input');
  const skillLevel = [override.level || 364, override.level || 364, override.level || 364, override.level || 364];
  const exEquip = [0, 0, 0];
  const exEquipLevel = [5, 5, 5];
  for (const inp of attrInputs) {
    const k = inp.dataset.key;
    if (!k) continue;
    if (inp.type === 'checkbox') {
      override[k] = inp.checked;
    } else if (k.startsWith('skillLevel')) {
      const idx = parseInt(k.slice(-1), 10);
      skillLevel[idx] = parseInt(inp.value, 10) || 0;
    } else if (k.startsWith('exEquipLevel')) {
      const idx = parseInt(k.slice(-1), 10);
      exEquipLevel[idx] = parseInt(inp.value, 10) || 0;
    } else if (k.startsWith('exEquip')) {
      const idx = parseInt(k.slice(-1), 10);
      exEquip[idx] = parseInt(inp.value, 10) || 0;
    } else {
      const v = parseInt(inp.value, 10);
      if (!isNaN(v)) override[k] = v;
    }
  }
  override.skillLevel = skillLevel;
  override.exEquip = exEquip;
  override.exEquipLevel = exEquipLevel;
}

// 读取摸轴器当前角色（存档里已练满的角色），填入角色槽
async function loadLeveledUnits() {
  $('teamResult').textContent = '读取摸轴器存档中...';
  try {
    const leveled = await window.api.teamGetLeveledUnits($('mzqPath').value.trim() || undefined);
    if (leveled.length === 0) {
      $('teamResult').textContent = '摸轴器存档里没有已设置练度的角色';
      return;
    }
    // 清空现有槽，重新填入
    $('unitSlots').innerHTML = '';
    // 只取前 5 个（P1~P5），其余可手动加
    const picked = leveled.slice(0, 5);
    for (const u of picked) {
      const data = {
        level: u.level, rarity: u.rarity, rank: u.rank, uniqueEqLv: u.uniqueEqLv,
        uniqueEq2Lv: u.uniqueEq2Lv,
        uniqueEqPlus: u.uniqueEqPlus, uniqueEq2Plus: u.uniqueEq2Plus,
        skillLevel0: u.skillLevel?.[0] ?? u.level,
        skillLevel1: u.skillLevel?.[1] ?? u.level,
        skillLevel2: u.skillLevel?.[2] ?? u.level,
        skillLevel3: u.skillLevel?.[3] ?? u.level,
        exEquip: u.exEquip, exEquipLevel: u.exEquipLevel,
        love: u.love, love2: u.love2, connectRank: u.connectRank,
      };
      createSlot(u.unitId, data);
    }
    renumberSlots();
    syncAxisInfoFromSlots();
    $('teamResult').textContent =
      '已读取摸轴器当前练过的角色（前5个）:\n' +
      picked.map((u) => `${u.name}(${u.unitId}) lv${u.level}/R${u.rank}/专武${u.uniqueEqLv}`).join('\n') +
      '\n\n共 ' + leveled.length + ' 个已练角色，其余可在「添加角色位」后手动选';
  } catch (e) {
    $('teamResult').textContent = '读取失败: ' + e.message;
  }
}

// 生成头像（真实图片 dataURL 优先，否则文字占位）
function avatarHtml(name, id, isBoss, imgDataUrl) {
  if (imgDataUrl) {
    const cls = isBoss ? 'avatar boss' : 'avatar';
    return '<div class="' + cls + '"><img src="' + imgDataUrl + '" alt="' + (name || '') + '" />' +
      '<div class="av-id">' + id + '</div></div>';
  }
  const first = (name || '?').charAt(0);
  const cls = isBoss ? 'avatar boss' : 'avatar';
  return '<div class="' + cls + '">' + first + '<div class="av-id">' + id + '</div></div>';
}

// 通用：把一套阵容（chars + bossInfo + avatars）渲染到界面。
// 现在「摘要」和「角色槽」合为一体：每个角色槽头部带真实头像 + 名字，
// Boss 摘要单独一行（带头像）放在角色槽上方，其余字段直接在槽内可编辑。
// chars: [{unitId,name,level,rarity,rank,skillLevel,uniqueEqLv,...}]
// bossInfo: {selectedEnemyIDs:[], currentTurn}
// avatars: { boss: dataUrl, chars: {unitId: dataUrl} }
function renderTeamToUI(chars, bossInfo, avatars) {
  // 1. Boss 摘要行（带头像）
  const bossId = (bossInfo?.selectedEnemyIDs || []).join(',');
  $('teamSummary').innerHTML =
    '<div class="team-boss-block">' +
      avatarHtml('Boss', bossId || '无', true, avatars?.boss || null) +
      '<div class="boss-meta">' +
        '<div class="b-name">Boss（敌人 ID: ' + (bossId || '无') + '）</div>' +
        '<div class="b-sub">周目: ' + (bossInfo?.currentTurn || 0) + '</div>' +
      '</div></div>';

  // 2. 清空现有槽，按阵容填入（头像传进槽内，摘要与配置合一）
  $('unitSlots').innerHTML = '';
  for (const c of chars) {
    const img = avatars?.chars?.[c.unitId] || null;
    const nm = c.name || ('角色' + c.unitId);
    const data = {
      level: c.level, rarity: c.rarity, rank: c.rank, uniqueEqLv: c.uniqueEqLv,
      uniqueEq2Lv: c.uniqueEq2Lv,
      uniqueEqPlus: c.uniqueEqPlus, uniqueEq2Plus: c.uniqueEq2Plus,
      skillLevel0: c.skillLevel?.[0] ?? c.level,
      skillLevel1: c.skillLevel?.[1] ?? c.level,
      skillLevel2: c.skillLevel?.[2] ?? c.level,
      skillLevel3: c.skillLevel?.[3] ?? c.level,
      exEquip: c.exEquip, exEquipLevel: c.exEquipLevel,
      exEquipSubs: c.exEquipSubs, equipLevel: c.equipLevel,
      love: c.love, love2: c.love2, connectRank: c.connectRank,
    };
    createSlot(c.unitId, data, { avatar: img, name: nm });
  }
  renumberSlots();
  // 3. 填 Boss 信息
  if (bossInfo) {
    if (bossInfo.selectedEnemyIDs && bossInfo.selectedEnemyIDs.length) {
      $('enemyIds').value = bossInfo.selectedEnemyIDs.join(',');
    }
    if (bossInfo.currentTurn) {
      $('currentTurn').value = bossInfo.currentTurn;
    }
  }
}

// 读取摸轴器存档里「当前队伍」的 5 个角色 + Boss 信息
async function loadCurrentTeam() {
  $('teamResult').textContent = '读取摸轴器当前队伍/Boss...';
  try {
    const t = await window.api.teamGetCurrentTeam($('mzqPath').value.trim() || undefined);
    if (!t.chars || t.chars.length === 0) {
      $('teamResult').textContent = '摸轴器存档里没有当前队伍';
      $('teamSummary').innerHTML = '';
      return;
    }
    // 摸轴器当前队伍无头像（本地无图片），用文字占位
    renderTeamToUI(t.chars, t.bossInfo, null);
    syncAxisInfoFromSlots();
    $('teamResult').textContent =
      '已读取当前队伍:\n' +
      t.chars.map((c) => `${c.name}(${c.unitId}) lv${c.level}/R${c.rank}/专武${c.uniqueEqLv}`).join('\n') +
      '\n\nBoss: ' + (t.bossInfo?.selectedEnemyIDs || []).join(',') +
      '  周目: ' + (t.bossInfo?.currentTurn || 0);
  } catch (e) {
    $('teamResult').textContent = '读取失败: ' + e.message;
    $('teamSummary').innerHTML = '<div class="summary-empty">读取失败: ' + e.message + '</div>';
  }
}

// 收集当前配置并构建模拟请求（供 buildAndSim 和 optimize 复用）
async function collectAndBuildRequest() {
  // 收集角色
  const slots = $('unitSlots').children;
  const units = [];
  const names = [];
  for (const slot of slots) {
    const sel = slot.querySelector('.slot-unit');
    if (!sel.value) continue; // 跳过未选角色的槽
    const override = { unitId: parseInt(sel.value, 10) };
    const inputs = slot.querySelectorAll('.slot-stats input');
    for (const inp of inputs) {
      const v = parseInt(inp.value, 10);
      if (!isNaN(v)) override[inp.dataset.key] = v;
    }
    collectAttr(slot, override);
    units.push(override);
    names.push(sel.options[sel.selectedIndex].textContent.replace(/\s*\(\d+\)\s*$/, ''));
  }
  if (units.length === 0) {
    throw new Error('请先选择至少一个角色');
  }

  const enemyStr = $('enemyIds').value.trim();
  const enemyIds = enemyStr ? enemyStr.split(/[,，\s]+/).filter(Boolean).map(Number) : [];

  const setting = JSON.parse(JSON.stringify(defaultSetting || {}));
  const pl = parseInt($('playerLevel').value, 10);
  if (!isNaN(pl)) setting.playerLevel = pl;

  const params = {
    units,
    setting,
    enemyIds,
    ubExecTime: [],
    mode: { auto: false, set: true },
  };
  const req = await window.api.teamBuildRequest($('mzqPath').value.trim() || undefined, params);
  return { req, names };
}

async function buildAndSim() {
  $('teamResult').textContent = '构建中...';
  try {
    const { req, names } = await collectAndBuildRequest();

    // 跑模拟
    $('teamResult').textContent = '模拟中（全 SET）...';
    const r = await window.api.simulate(req);
    if (r.success === false) {
      $('teamResult').textContent = '模拟失败: ' + (r.message || '请先启动摸轴器服务');
      return;
    }
    const dmg = r.totalDamage ?? 0;
    const dao = r.ubTime ? r.ubTime.map((a) => a.length).join('/') : '-';
    $('teamResult').textContent =
      '伤害: ' + dmg + ' (' + (dmg / 1e4).toFixed(1) + 'w)\n' +
      '各角色刀数: ' + dao + '\n' +
      '剩余: ' + (r.backTime != null ? r.backTime : '-') + 's\n' +
      '队伍: ' + names.join(' / ');
  } catch (e) {
    $('teamResult').textContent = '错误: ' + e.message;
  }
}

$('btnAddSlot').addEventListener('click', () => { createSlot(); invalidateCurrentAxis(); });
$('btnMaxAll').addEventListener('click', maxAllSlots);
$('btnLoadLeveled').addEventListener('click', loadLeveledUnits);
$('btnLoadCurrentTeam').addEventListener('click', loadCurrentTeam);
$('btnBuildAndSim').addEventListener('click', buildAndSim);
$('btnAutoRun').addEventListener('click', autoRun);
$('btnAutoToAxis').addEventListener('click', autoToAxis);

// ============ auto 跑一遍（摸轴器自己 auto 模拟，不手动指定帧） ============
// 构造一个 auto 模式的请求（IsAutoMode=true，空 UBExecTimeList）
async function buildAutoRequest() {
  const slots = $('unitSlots').children;
  const units = [];
  const names = [];
  for (const slot of slots) {
    const sel = slot.querySelector('.slot-unit');
    if (!sel.value) continue;
    const override = { unitId: parseInt(sel.value, 10) };
    const inputs = slot.querySelectorAll('.slot-stats input');
    for (const inp of inputs) {
      const v = parseInt(inp.value, 10);
      if (!isNaN(v)) override[inp.dataset.key] = v;
    }
    collectAttr(slot, override);
    units.push(override);
    names.push(sel.options[sel.selectedIndex].textContent.replace(/\s*\(\d+\)\s*$/, ''));
  }
  if (units.length === 0) throw new Error('请先选择至少一个角色');

  const enemyStr = $('enemyIds').value.trim();
  const enemyIds = enemyStr ? enemyStr.split(/[,，\s]+/).filter(Boolean).map(Number) : [];
  const setting = JSON.parse(JSON.stringify(defaultSetting || {}));
  const pl = parseInt($('playerLevel').value, 10);
  if (!isNaN(pl)) setting.playerLevel = pl;

  const params = {
    units, setting, enemyIds,
    ubExecTime: [],
    mode: { auto: true, set: false },
  };
  const req = await window.api.teamBuildRequest($('mzqPath').value.trim() || undefined, params);
  return { req, names };
}

// 「auto 跑一遍」：摸轴器自己 auto 打，返回 auto 伤害 + 时序
async function autoRun() {
  $('teamResult').textContent = 'auto 模拟中（摸轴器自己打）...';
  try {
    const { req, names } = await buildAutoRequest();
    const r = await window.api.simulate(req);
    if (r.success === false) {
      $('teamResult').textContent = 'auto 模拟失败: ' + (r.message || '请先启动摸轴器服务');
      return;
    }
    const dmg = r.totalDamage ?? 0;
    const ub = r.ubTime || [];
    lastAutoResult = { ubExec: ub, totalDamage: dmg, names };
    const dao = ub.slice(0, 5).map((a) => a.length).join('/');
    let resultText =
      '【auto 跑一遍】伤害: ' + dmg + ' (' + (dmg / 1e4).toFixed(1) + 'w)\n' +
      '各角色刀数: ' + dao + '\n' +
      '剩余: ' + (r.backTime != null ? r.backTime : '-') + 's\n' +
      '队伍: ' + names.join(' / ') + '\n\n' +
      'auto 时序（P1→P5）:\n' +
      ub.slice(0, 5).map((row, i) =>
        (names[i] || ('角色' + (i + 1))) + ': ' + row.map((x) => Math.round(x)).join(',')).join('\n');

    // 自动生成轴文件：若已选生成目录则直接写出，否则提示
    let saveMsg = '';
    if (optSaveDir) {
      try {
        const filePath = await saveAutoAxisToDir();
        resultText += '\n\n✓ 已自动生成轴文件: ' + filePath;
        appendOptLog('✓ auto 跑一遍自动生成轴: ' + filePath);
      } catch (e) {
        resultText += '\n\n⚠ 自动生成轴失败: ' + e.message;
        appendOptLog('⚠ auto 自动生成轴失败: ' + e.message);
      }
    } else {
      resultText += '\n\n（未选生成目录，结果未写盘；可到「轴优化」区点「选择生成目录」后点「auto 转手动轴」）';
    }
    $('teamResult').textContent = resultText;
  } catch (e) {
    $('teamResult').textContent = 'auto 模拟错误: ' + e.message;
  }
}

// 把最近一次 auto 时序写成 xlsx（供 auto 自动保存 / 手动「auto 转手动轴」共用）
async function saveAutoAxisToDir() {
  if (!lastAutoResult || !lastAutoResult.ubExec) throw new Error('没有可保存的 auto 时序');
  if (!optSaveDir) throw new Error('未选择生成目录');
  const r = lastAutoResult;
  const save = await window.api.teamBuildAxisSave($('mzqPath').value.trim() || undefined, {
    seed: 666,
    timeLineName: 'auto转手动-' + (r.totalDamage / 1e4).toFixed(0) + 'w',
  });
  const ubExec = r.ubExec.map((row) => (row || []).map((x) => Math.round(x)));
  while (ubExec.length < 6) ubExec.push([]);
  const fileName = 'auto转手动-' + (r.totalDamage / 1e4).toFixed(0) + 'w.xlsx';
  const filePath = (optSaveDir || '').replace(/[\\/]+$/, '') + '\\' + fileName;
  await window.api.axisSaveOptimizedAxis({ filePath, save, ubExecTime: ubExec, totalDamage: r.totalDamage });
  return filePath;
}

// 「auto 转手动轴」：把最近一次 auto 时序转成手动连点轴，写回摸轴器 xlsx
async function autoToAxis() {
  if (!lastAutoResult || !lastAutoResult.ubExec) {
    alert('请先点「auto 跑一遍」拿到 auto 时序');
    return;
  }
  if (!optSaveDir) {
    alert('请先在「轴优化」区点「选择生成目录」指定输出位置');
    return;
  }
  try {
    const filePath = await saveAutoAxisToDir();
    $('teamResult').textContent = '已生成手动连点轴: ' + filePath;
    appendOptLog('✓ auto 时序已转成手动轴: ' + filePath);
  } catch (e) {
    $('teamResult').textContent = 'auto 转轴失败: ' + e.message;
    appendOptLog('✗ auto 转轴失败: ' + e.message);
  }
}

// ============ 时序转轴（游戏结算页时序 → 摸轴器连点轴） ============
// 把游戏结算页「连结爆发发动时间」转成摸轴器可导入的连点帧轴。
// 计时方向可切换（tlCountdown）：
//   正计时（默认）：帧 = 经过秒 × 60（游戏结算页通常显示发动时刻的经过秒）
//   倒计时：帧 = (battleTime - 剩余秒) × 60（battleTime 默认 90）
// 格式支持：
//   1) 每行一个角色：`库露露 0:30 0:45 0:55 1:00`（角色名后跟该角色的所有发动时间）
//   2) 纯时间列表：`0:30 0:45 0:55 ...`，多行时第 i 行对应第 i 号位角色
// 角色名用「当前已载入队伍」（currentAxis._names 或 界面槽位）做匹配；匹配不到就按 P1→P5 顺序。

// 解析单个时间 token（分:秒 / 分'秒" / 纯秒）→ 秒数（浮点）
function parseTimeToken(tok) {
  const t = String(tok).trim();
  if (!t) return null;
  // 纯数字 = 秒
  if (/^\d+(\.\d+)?$/.test(t)) return parseFloat(t);
  // 分:秒 或 分'秒"
  let m = t.match(/^(\d+)\s*[:：]\s*(\d+(?:\.\d+)?)$/);
  if (m) return parseInt(m[1], 10) * 60 + parseFloat(m[2]);
  m = t.match(/^(\d+)\s*['′]\s*(\d+(?:\.\d+)?)\s*["″]?$/);
  if (m) return parseInt(m[1], 10) * 60 + parseFloat(m[2]);
  // 形如 "1:05" 已经覆盖，再兜底：中文冒号/空格分隔 "1 05"
  m = t.match(/^(\d+)\s+(\d{1,2})$/);
  if (m) return parseInt(m[1], 10) * 60 + parseFloat(m[2]);
  return null;
}

// 从一行文本里抽出「角色名 + 一串时间」或「一串时间」
// 返回 { name: string|null, secs: number[] }
function parseTimelineLine(line, battleTime) {
  const s = String(line || '').trim();
  if (!s) return null;
  // 提取所有时间 token（分:秒 / 分'秒" / 纯秒）
  const timeRe = /\d+\s*[:：]\s*\d+(?:\.\d+)?|\d+\s*['′]\s*\d+(?:\.\d+)?\s*["″]?|\d+(?:\.\d+)?/g;
  const toks = s.match(timeRe);
  if (!toks) return null;
  // 逐个解析，第一个 token 若解析失败或看起来像角色名前缀则跳过
  const secs = [];
  for (const tk of toks) {
    const v = parseTimeToken(tk);
    if (v != null && v >= 0 && v <= battleTime + 1) secs.push(v);
  }
  if (secs.length === 0) return null;
  // 角色名 = 去掉所有时间 token 后剩下的非空白文本
  let rest = s;
  for (const tk of toks) rest = rest.replace(tk, ' ');
  const name = rest.replace(/[,，、|/()（）\[\]【】:：\s]+/g, ' ').trim();
  return { name: name || null, secs };
}

// 秒 → 帧。countdown=true 表示倒计时（剩余秒→帧），false 表示正计时（经过秒→帧）
function secToFrame(sec, battleTime, countdown) {
  const f = countdown ? (battleTime - sec) * 60 : sec * 60;
  return Math.round(f);
}

/**
 * 整秒对齐 + 同秒错开（解决「载入摸轴器滚木/没 UB」的根因）。
 * 摸轴器手动帧轴对同帧多人的判定严格：同秒多个角色挤在一起会互相吞刀，
 * 浮点帧（.001/.002）也会导致部分刀失效。这里做后处理：
 *   1) 整秒对齐：帧对齐到 秒×60（去掉小数，消除浮点帧）。
 *   2) 同秒错开：同一整秒出现 2+ 个角色时，按号位顺序向后错开，P1 保持、后续角色 +1 帧、+2 帧……
 *      （只向后错 1 帧，不跨秒，保证时序基本不变、摸轴器能正确逐刀触发）。
 * 返回 { ubExec, conflicts }，conflicts 记录被错开的帧（供界面提示）。
 */
function alignWholeSeconds(ubExec, opts) {
  const { enabled = true, stagger = true } = opts || {};
  const rows = ubExec.map((r) => (r || []).slice());
  const conflicts = [];
  if (!enabled) return { ubExec: rows, conflicts };

  const charCount = Math.min(rows.length, 5); // 只处理前 5 角色，Boss 行不参与
  // 1) 整秒对齐
  for (let i = 0; i < charCount; i++) {
    rows[i] = rows[i].map((f) => Math.round(f / 60) * 60);
  }
  // 2) 同秒错开（按整秒分组）
  if (stagger) {
    // 收集每个角色在"哪个整秒"放了刀：{ char, second }
    const bySecond = {}; // second -> [ {char, idx} ]
    for (let i = 0; i < charCount; i++) {
      rows[i].forEach((f, idx) => {
        const sec = f / 60;
        if (!bySecond[sec]) bySecond[sec] = [];
        bySecond[sec].push({ char: i, idx });
      });
    }
    for (const secStr of Object.keys(bySecond)) {
      const evs = bySecond[secStr].sort((a, b) => a.char - b.char); // 按号位顺序
      if (evs.length <= 1) continue;
      const sec = Number(secStr);
      // 号位小的保持原帧，号位大的依次 +1 帧（不跨秒）
      evs.forEach((ev, k) => {
        if (k === 0) return;
        const oldFrame = rows[ev.char][ev.idx];
        const newFrame = sec * 60 + k;
        if (newFrame !== oldFrame) {
          conflicts.push({ char: ev.char, oldFrame, newFrame });
          rows[ev.char][ev.idx] = newFrame;
        }
      });
    }
    // 兜底：错开后重新排序，避免某角色内部帧顺序错乱
    for (let i = 0; i < charCount; i++) rows[i].sort((a, b) => a - b);
  }
  return { ubExec: rows, conflicts };
}

// 核心：把时序文本解析成 ubExecTime（6 行，前5角色 + 第6行Boss）
// 返回 { ubExec: [[帧]x6], names: string[], perName: {名:帧[]}, warnings: [] }
function timelineToFrames(text, battleTime, countdown, teamNames) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  const warnings = [];
  const perName = {};       // 角色名 -> 帧列表
  const unnamedRows = [];   // 没有角色名的行（按号位顺序分配）
  let order = [];           // 记录每行角色名出现顺序（用于无名行按号位）

  for (const line of lines) {
    const p = parseTimelineLine(line, battleTime);
    if (!p) { warnings.push('无法解析行: ' + line); continue; }
    const frames = p.secs.map((s) => secToFrame(s, battleTime, countdown)).sort((a, b) => a - b);
    if (p.name) {
      if (!perName[p.name]) { perName[p.name] = []; order.push(p.name); }
      perName[p.name].push(...frames);
    } else {
      unnamedRows.push(frames);
    }
  }

  // 确定 5 个角色名：优先当前载入队伍 names，再按出现顺序补
  const names = (teamNames && teamNames.length ? teamNames.slice(0, 5) : []).slice();
  const known = names.filter((n) => perName[n]);   // 队伍里能被时序命中的角色
  // 时序里出现但不在队伍名里的名字（可能是昵称差异），按出现顺序补到空位
  for (const n of order) {
    if (!names.includes(n) && names.length < 5) names.push(n);
  }
  while (names.length < 5) names.push('P' + (names.length + 1));

  const ubExec = [[], [], [], [], [], []]; // 前5角色 + Boss
  for (let i = 0; i < 5; i++) {
    const nm = names[i];
    if (perName[nm]) ubExec[i] = perName[nm].slice();
  }

  // 无名行：按号位顺序补到前5角色（前面已占用的号位跳过）
  let unnamedIdx = 0;
  for (const fr of unnamedRows) {
    if (unnamedIdx >= 5) { warnings.push('无名行过多，第' + (unnamedIdx + 1) + '行以后的时间被忽略'); break; }
    ubExec[unnamedIdx].push(...fr);
    unnamedIdx++;
  }

  // 每个角色帧排序去重
  for (let i = 0; i < 5; i++) {
    ubExec[i] = Array.from(new Set(ubExec[i])).sort((a, b) => a - b);
  }

  // Boss 行：默认留空（用户可在时序里用 "Boss" / "boss" 行指定）
  for (const n of Object.keys(perName)) {
    if (/boss/i.test(n)) {
      ubExec[5] = perName[n].slice();
      warnings.push('检测到 Boss 行，已记入第 6 行');
      break;
    }
  }

  // 整秒对齐 + 同秒错开（默认开启，避免同秒多人冲突被摸轴器吞刀）
  const aligned = alignWholeSeconds(ubExec, { enabled: true, stagger: true });
  const alignedExec = aligned.ubExec;
  if (aligned.conflicts.length) {
    warnings.push('已对 ' + aligned.conflicts.length + ' 处同秒冲突做整秒对齐+错开（避免摸轴器吞刀）');
  }

  return { ubExec: alignedExec, names, perName, warnings };
}

$('btnTlToAxis').addEventListener('click', async () => {
  const out = $('tlResult');
  const text = $('tlInput').value;
  if (!text.trim()) { out.textContent = '请先粘贴游戏时序（连结爆发发动时间）'; return; }
  try {
    // 当前队伍名（优先导入轴，其次界面槽位）
    let teamNames = [];
    if (currentAxis && (currentAxis._names || (currentAxis.chars && currentAxis.chars.length))) {
      teamNames = currentAxis._names || currentAxis.chars.map((c) => c.name || ('角色' + c.unitId));
    } else {
      const slots = $('unitSlots').children;
      for (const slot of slots) {
        const sel = slot.querySelector('.slot-unit');
        if (sel && sel.value) teamNames.push(sel.options[sel.selectedIndex].textContent.replace(/\s*\(\d+\)\s*$/, ''));
      }
    }
    const battleTime = 90;   // 公会战 90 秒
    const countdown = $('tlCountdown').value === '1';  // 正计时（默认）/ 倒计时
    const parsed = timelineToFrames(text, battleTime, countdown, teamNames);
    const ubExec = parsed.ubExec;
    if (ubExec.slice(0, 5).every((r) => r.length === 0)) {
      out.textContent = '没解析出任何 UB 时间。请确认格式（如「库露露 0:30 0:45 1:00」或纯时间「0:30 0:45 …」）';
      return;
    }

    // 展示解析结果
    let txt = '解析结果（帧 = ' + (countdown ? '(90 - 剩余秒) × 60' : '经过秒 × 60') + '）:\n\n';
    for (let i = 0; i < 5; i++) {
      txt += '  ' + (parsed.names[i] || ('P' + (i + 1))) + ': ' + (ubExec[i].length ? ubExec[i].join(',') : '（无）') + '\n';
    }
    if (ubExec[5] && ubExec[5].length) txt += '  Boss: ' + ubExec[5].join(',') + '\n';
    if (parsed.warnings.length) txt += '\n⚠ ' + parsed.warnings.join('\n⚠ ');
    out.textContent = txt;

    // 保存解析结果供「生成」使用
    lastTimeline = { ubExec, names: parsed.names, warnings: parsed.warnings };
    $('btnTlSave').disabled = !optSaveDir;
    if (!optSaveDir) {
      out.textContent += '\n\n（提示：先在「轴优化」区选「选择生成目录」，或点下方「生成轴到目录」前先选目录）';
    }
  } catch (e) {
    out.textContent = '解析出错: ' + e.message;
  }
});

let lastTimeline = null;   // 最近一次时序转轴结果
let lastTlImagePath = null; // 最近选择的轴图图片路径

// 选择轴图图片
$('btnTlPickImage').addEventListener('click', async () => {
  const p = await window.api.axisOpenImageDialog();
  if (p) {
    lastTlImagePath = p;
    $('tlImageName').textContent = '已选: ' + p;
    $('btnTlAiRecognize').disabled = false;
  }
});

// AI 识别轴图：读图 -> 多模态 AI 识别 -> 填入 tlInput -> 自动解析
$('btnTlAiRecognize').addEventListener('click', async () => {
  const out = $('tlResult');
  if (!lastTlImagePath) { out.textContent = '请先点「选择轴图…」选一张轴图截图'; return; }
  const provider = $('aiProvider').value;
  const apiKey = $('apiKey').value;
  const model = $('aiModel').value;
  const baseUrl = $('aiBaseUrl').value;
  if (provider !== 'ollama' && !apiKey && provider !== 'custom') {
    out.textContent = '请先在「AI 助手」页选择后端并填写 API Key（轴图识别需要多模态模型）';
    return;
  }

  out.textContent = '读取图片...';
  try {
    const img = await window.api.axisReadImageBase64(lastTlImagePath);
    out.textContent = '调用 AI 识别轴图（' + provider + '）...';

    // 多模态 prompt：让 AI 输出「角色名 + 时间」格式，方便喂给 timelineToFrames
    const prompt = '这是一张公主连结（PCR）公会战的轴图/战斗结算截图，包含角色的「连结爆发（UB）发动时间」。' +
      '请识别图里每个角色（号位/名字）以及它们的 UB 发动时间（格式如 0:30、1:05 或纯秒）。' +
      '只输出结果，严格按下面格式（每行一个角色，角色名后跟该角色所有 UB 时间，用空格分隔）：\n' +
      '角色名 0:30 0:45 1:00\n角色名 0:36 0:45 ...\n' +
      '如果图上没有明确角色名，就用 1号位 2号位 ... 5号位 代替。只输出时间行，不要任何解释。';

    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: 'data:' + img.mime + ';base64,' + img.base64 } },
        ],
      },
    ];

    const r = await window.api.aiChat({ provider, apiKey, model, baseUrl, messages });
    if (!r.ok) { out.textContent = 'AI 识别失败: ' + (r.error || '未知错误'); return; }

    const recognized = (r.reply || '').trim();
    // 填入时序文本框
    $('tlInput').value = recognized;
    // 自动解析（复用 btnTlToAxis 的解析逻辑，但把结果拼接在 AI 识别结果后面）
    $('btnTlToAxis').click();
    out.textContent = 'AI 识别结果（已填入下方文本框）:\n\n' + recognized + '\n\n========== 解析结果 ==========\n\n' + $('tlResult').textContent;
  } catch (e) {
    out.textContent = 'AI 识别出错: ' + e.message;
  }
});

// 生成连点轴 xlsx：复用当前导入轴 save（保留练度/Boss）或从存档构造
$('btnTlSave').addEventListener('click', async () => {
  if (!lastTimeline) { alert('请先点「解析并生成连点轴」'); return; }
  if (!optSaveDir) { alert('请先在「轴优化」区点「选择生成目录」指定输出位置'); return; }
  try {
    const r = lastTimeline;
    const tlName = ($('tlName').value || '时序转轴').trim();
    // 优先复用导入轴的完整 save（保留练度/天赋/Boss/召唤物），否则从存档构造
    let save;
    if (currentAxis && currentAxis.raw) {
      save = JSON.parse(JSON.stringify(currentAxis.raw));
    } else {
      save = await window.api.teamBuildAxisSave($('mzqPath').value.trim() || undefined, {
        seed: 666,
        timeLineName: tlName,
      });
    }
    const ubExec = r.ubExec.map((row) => (row || []).map((x) => Math.round(x)));
    while (ubExec.length < 6) ubExec.push([]);
    const fileName = tlName + '.xlsx';
    const filePath = (optSaveDir || '').replace(/[\\/]+$/, '') + '\\' + fileName;
    await window.api.axisSaveOptimizedAxis({ filePath, save, ubExecTime: ubExec });
    $('tlResult').textContent = '已生成连点轴: ' + filePath;
    appendOptLog('✓ 时序转轴已生成: ' + filePath);
  } catch (e) {
    $('tlResult').textContent = '生成失败: ' + e.message;
    appendOptLog('✗ 时序转轴生成失败: ' + e.message);
  }
});

// ============ 轴优化（贪婪逐帧微调） ============
$('btnOptimize').addEventListener('click', runOptimize);
$('btnOptimizeAi').addEventListener('click', runOptimizeAi);
$('btnAutoOptimize').addEventListener('click', runAutoOptimize);

let lastOptimizeResult = null;   // 最近一次优化结果（bestUbExec / bestDamage / names）
let lastAutoResult = null;       // 最近一次 auto 跑的结果（ubExec / totalDamage / names）
let optSaveDir = null;           // 用户选择的生成目录

// 选择生成目录
$('btnChooseDir').addEventListener('click', async () => {
  const dir = await window.api.axisChooseDir();
  if (dir) {
    optSaveDir = dir;
    $('optDir').textContent = '生成目录: ' + dir;
    $('btnSaveAxis').disabled = !lastOptimizeResult;
    $('btnTlSave').disabled = !lastTimeline;
  }
});

// 生成轴文件到指定目录
$('btnSaveAxis').addEventListener('click', async () => {
  if (!lastOptimizeResult) { alert('请先完成一次优化'); return; }
  if (!optSaveDir) { alert('请先选择生成目录'); return; }
  try {
    await saveOptimizedAxisToDir(lastOptimizeResult, lastOptimizeResult.names);
  } catch (e) {
    $('optDir').textContent = '生成失败: ' + e.message;
  }
});

// 打开生成目录（在系统文件管理器里查看生成的轴文件）
$('btnOpenOptDir').addEventListener('click', async () => {
  const dir = optSaveDir;
  if (!dir) { alert('请先选择生成目录'); return; }
  const r = await window.api.openPath(dir);
  if (!r.ok) { $('optDir').textContent = '打开目录失败: ' + (r.error || '未知错误'); }
});

// 渲染「优化结果伤害看板」：醒目展示最终伤害，无需去摸轴器查看
function renderScoreboard(result, baseDamage, names) {
  const sb = $('optScoreboard');
  const dmgW = result.bestDamage / 1e4;
  const baseW = (baseDamage != null ? baseDamage : result.baseDamage) / 1e4;
  const gainW = result.gain / 1e4;
  const blades = (result.bestUbExec || []).slice(0, 5).map((a) => (a || []).length).join('/');

  $('sbDamage').textContent = dmgW.toFixed(1);
  $('sbBase').textContent = baseW.toFixed(1) + ' 万';
  const gainEl = $('sbGain');
  gainEl.textContent = (gainW >= 0 ? '+' : '') + gainW.toFixed(1) + ' 万';
  gainEl.className = 'sb-v ' + (gainW >= 0 ? 'gain-pos' : 'gain-neg');
  $('sbBlades').textContent = blades + ' 刀';

  const nm = (names && names.length ? names.slice(0, 5).join(' / ') : '');
  $('sbFoot').textContent = (nm ? nm + ' · ' : '') + '优化完成，最终伤害已回填到生成的轴文件';

  sb.style.display = 'flex';
  // 闪一下提示更新
  const dmgEl = $('sbDamage');
  dmgEl.classList.remove('blink');
  void dmgEl.offsetWidth; // 强制重排以重启动画
  dmgEl.classList.add('blink');
  sb.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// 生成轴文件到指定目录（复用逻辑，供一键优化和手动生成共用）
async function saveOptimizedAxisToDir(r, names, prefix) {
  const dir = optSaveDir;
  if (!dir) throw new Error('请先选择生成目录');
  // 若基于导入轴优化，复用导入轴的完整 save（保留练度/天赋/Boss/召唤物等），否则从存档构造
  const save = (lastOptimizeResult && lastOptimizeResult.baseSave)
    ? JSON.parse(JSON.stringify(lastOptimizeResult.baseSave))
    : await window.api.teamBuildAxisSave($('mzqPath').value.trim() || undefined, {
        seed: 666,
        timeLineName: (prefix || '优化轴') + '-' + (r.bestDamage / 1e4).toFixed(0) + 'w',
      });
  save.UBExecTime = r.bestUbExec.map((row) => row.map((x) => Math.round(x)));
  save.totalDamage = r.bestDamage;
  save.exceptDamage = Math.round(r.bestDamage / 10000);

  // 回填星级 / EX 装备优化结果到存档角色数据（否则只显示在结果文字里，导出轴仍是旧值）
  const chars = save.playerGroupData && save.playerGroupData.playerData
    ? save.playerGroupData.playerData.playrCharacters : null;
  if (Array.isArray(chars)) {
    // 星级回填
    const starInfo = lastOptimizeResult && lastOptimizeResult.starInfo;
    if (starInfo && Array.isArray(starInfo.bestStars)) {
      starInfo.bestStars.forEach((s, i) => {
        if (chars[i] && typeof s === 'number' && s >= 1 && s <= 6) chars[i].rarity = s;
      });
      appendOptLog('✓ 星级已回填: ' + starInfo.bestStars.join('/'));
    }
    // EX 装备回填
    const exInfo = lastOptimizeResult && lastOptimizeResult.exEquipInfo;
    if (exInfo && Array.isArray(exInfo.bestExEquips)) {
      exInfo.bestExEquips.forEach((slots, i) => {
        if (chars[i] && Array.isArray(slots)) {
          // 回填最优 EX 装备（0 表示该槽空掉——即「不装这件会战装备」也是穷举候选之一，需正确写入）
          const cur = Array.isArray(chars[i].exEquip) ? chars[i].exEquip.slice() : [0, 0, 0];
          slots.forEach((id, k) => { if (typeof id === 'number') cur[k] = id; });
          chars[i].exEquip = cur.slice(0, 3);
        }
      });
      appendOptLog('✓ EX 装备已回填: ' + exInfo.bestExEquips.map((e) => e.join('/')).join(' | '));
    }
  }

  save.timeLineName = (prefix || '优化轴') + '-' + (r.bestDamage / 1e4).toFixed(0) + 'w';
  const fileName = (prefix || '优化轴') + '-' + (r.bestDamage / 1e4).toFixed(0) + 'w.xlsx';
  const filePath = dir.replace(/[\\/]+$/, '') + '\\' + fileName;
  await window.api.axisSaveOptimizedAxis({ filePath, save, ubExecTime: r.bestUbExec, totalDamage: r.bestDamage });
  $('optDir').textContent = '已生成: ' + filePath;
  appendOptLog('✓ 轴文件已生成到: ' + filePath + '（伤害 ' + (r.bestDamage / 1e4).toFixed(1) + 'w 已回填）');
  return filePath;
}

// 一键优化：读轴（基线）→ N 轮优化 → 自动出轴
async function runAutoOptimize() {
  if (!optSaveDir) {
    alert('请先点「选择生成目录」指定轴文件输出位置');
    return;
  }
  await runOptimize(true);
}

// 遗传搜索（全局找轴）：种群进化，从导入轴/全SET 起步大范围搜轴
$('btnGenetic').addEventListener('click', async () => {
  const out = $('optResult');
  out.textContent = '准备遗传搜索...';
  appendOptLog('===== 开始遗传搜索（全局找轴） =====');
  beginOptimize();
  try {
    const pop = parseInt($('genPop').value, 10) || 20;
    const gens = parseInt($('genGens').value, 10) || 10;

    out.textContent = '获取基轴...\n';
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names;
    const ubExec = baseInfo.ubExec;
    const baseDamage = baseInfo.baseDamage;
    appendOptLog('遗传搜索基轴: ' + baseInfo.baseLabel);

    out.textContent = '初始伤害: ' + baseDamage + ' (' + (baseDamage / 1e4).toFixed(1) + 'w)\n' +
      '刀数: ' + (ubExec.slice(0, 5).map((a) => a.length).join('/')) + '\n' +
      '种群 ' + pop + ' / 代数 ' + gens + '，开始进化...\n';
    appendOptLog('种群 ' + pop + ' / 代数 ' + gens + '，开始进化...');

    window.api.onOptimizeProgress((msg) => {
      out.textContent += msg + '\n';
      out.scrollTop = out.scrollHeight;
      appendOptLog(msg);
    });

    // 构建显式帧轴请求
    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    const result = await window.api.optimizeGenetic({
      request: frameReq,
      ubExec,
      names,
      population: pop,
      generations: gens,
      taskId: currentTaskId,
    });

    const finalMsg = '\n=== 遗传搜索' + (result.cancelled ? '已停止' : '完成') + ' ===\n' +
      '基线: ' + (baseDamage / 1e4).toFixed(1) + 'w\n' +
      '最优: ' + (result.bestDamage / 1e4).toFixed(1) + 'w\n' +
      '提升: +' + (result.gain / 1e4).toFixed(1) + 'w\n' +
      (result.cancelled ? '⚠ 已中途停止，以上为当前已找到的最优（可点「生成轴到目录」保存）\n' : '') +
      '\n最优帧（P1→P5 + Boss）:\n' +
      result.bestUbExec.map((r, i) =>
        (names[i] || ('Boss' + (i + 1))) + ': ' + r.map((x) => Math.round(x)).join(',')).join('\n');
    out.textContent += finalMsg;
    appendOptLog(finalMsg);

    lastOptimizeResult = { bestUbExec: result.bestUbExec, bestDamage: result.bestDamage, baseDamage: result.baseDamage, names, baseSave: baseInfo.save };
    $('btnSaveAxis').disabled = !optSaveDir;
    renderScoreboard(result, baseDamage, names);
    if (!optSaveDir) out.textContent += '\n\n（提示：先在下方「选择生成目录」，再点「生成轴到目录」保存结果）';
  } catch (e) {
    out.textContent = '遗传搜索错误: ' + e.message;
    appendOptLog('✗ 遗传搜索错误: ' + e.message);
  } finally {
    endOptimize();
  }
});

// 混合优化：遗传全局 + [AI启发式] + 逐帧精修 + 插删刀
$('btnHybrid').addEventListener('click', async () => {
  const out = $('optResult');
  out.textContent = '准备混合优化...';

  // 默认载入 AI：读当前 AI 后端配置，配了 Key（或 ollama/custom）就自动启用 AI 启发式阶段，否则静默跳过
  let aiParams = null;
  const provider = $('aiProvider').value;
  const apiKey = $('apiKey').value;
  const model = $('aiModel').value;
  const baseUrl = $('aiBaseUrl').value;
  const aiReady = (provider === 'ollama' || provider === 'custom' || apiKey);
  if (aiReady) aiParams = { provider, apiKey, model, baseUrl };

  appendOptLog('===== 开始混合优化（遗传全局' + (aiParams ? ' + AI启发式' : '') + ' + 逐帧精修） =====');
  beginOptimize();
  try {
    const pop = parseInt($('genPop').value, 10) || 30;
    const gens = parseInt($('genGens').value, 10) || 20;

    if (!aiParams) appendOptLog('（未配置 AI 后端，跳过 AI 启发式阶段）');

    out.textContent = '获取基轴...\n';
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names;
    const ubExec = baseInfo.ubExec;
    const baseDamage = baseInfo.baseDamage;
    appendOptLog('混合优化基轴: ' + baseInfo.baseLabel);

    out.textContent = '初始伤害: ' + baseDamage + ' (' + (baseDamage / 1e4).toFixed(1) + 'w)\n' +
      '刀数: ' + (ubExec.slice(0, 5).map((a) => a.length).join('/')) + '\n' +
      '遗传 ' + pop + '个体 × ' + gens + '代 → ' + (aiParams ? 'AI启发式 → ' : '') + '逐帧±60精修 → 插删刀，开始...\n';
    appendOptLog('遗传 ' + pop + '个体 × ' + gens + '代 → ' + (aiParams ? 'AI启发式 → ' : '') + '逐帧±60精修 → 插删刀');

    window.api.onOptimizeProgress((msg) => {
      out.textContent += msg + '\n';
      out.scrollTop = out.scrollHeight;
      appendOptLog(msg);
    });

    // 构建显式帧轴请求
    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    // fullSetUb 用于插删刀阶段：直接复用基轴的满刀帧（与逐帧优化/遗传一致的做法）
    const fullSetUb = ubExec.slice(0, 5).map((r) => r.map((x) => Math.round(x)));

    const result = await window.api.optimizeHybrid({
      request: frameReq,
      ubExec,
      names,
      population: pop,
      generations: gens,
      delta: 60,
      rounds: 3,
      fullSetUb,
      tryBladeCount: true,
      ...(aiParams || {}),
      aiRound: aiParams ? (parseInt($('optRounds').value, 10) || 3) : undefined,
      taskId: currentTaskId,
    });

    const finalMsg = '\n=== 混合优化' + (result.cancelled ? '已停止' : '完成') + ' ===\n' +
      '基线: ' + (baseDamage / 1e4).toFixed(1) + 'w\n' +
      '最优: ' + (result.bestDamage / 1e4).toFixed(1) + 'w\n' +
      '提升: +' + (result.gain / 1e4).toFixed(1) + 'w\n' +
      (result.cancelled ? '⚠ 已中途停止，以上为当前已找到的最优（可点「生成轴到目录」保存）\n' : '') +
      (aiParams ? 'AI 启发式改动: ' + (result.aiChanges?.length || 0) + ' 处\n' : '') +
      '\n最优帧（P1→P5 + Boss）:\n' +
      result.bestUbExec.map((r, i) =>
        (names[i] || ('Boss' + (i + 1))) + ': ' + r.map((x) => Math.round(x)).join(',')).join('\n');
    out.textContent += finalMsg;
    appendOptLog(finalMsg);

    lastOptimizeResult = { bestUbExec: result.bestUbExec, bestDamage: result.bestDamage, baseDamage: result.baseDamage, names, baseSave: baseInfo.save };
    $('btnSaveAxis').disabled = !optSaveDir;
    renderScoreboard(result, baseDamage, names);
    if (!optSaveDir) out.textContent += '\n\n（提示：先在下方「选择生成目录」，再点「生成轴到目录」保存结果）';
  } catch (e) {
    out.textContent = '混合优化错误: ' + e.message;
    appendOptLog('✗ 混合优化错误: ' + e.message);
  } finally {
    endOptimize();
  }
});

// 星级优化：穷举 3^5=243 种星级组合，途中暴毙的组合跳过
$('btnStar').addEventListener('click', async () => {
  const out = $('optResult');
  out.textContent = '准备星级优化...';
  appendOptLog('===== 开始星级优化（穷举 3/4/5 星全组合） =====');
  beginOptimize();
  try {
    out.textContent = '获取基轴...\n';
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names;
    const baseDamage = baseInfo.baseDamage;
    appendOptLog('星级优化基轴: ' + baseInfo.baseLabel);

    const useSeeds = !!($('optUseSeeds') && $('optUseSeeds').checked);
    out.textContent = '初始伤害: ' + baseDamage + ' (' + (baseDamage / 1e4).toFixed(1) + 'w)\n' +
      '评分模式: ' + (useSeeds ? '五种子均值' : '单场') + '\n' +
      '穷举 3^5 = 243 种星级组合（途中暴毙自动跳过）...\n';

    window.api.onOptimizeProgress((msg) => {
      out.textContent += msg + '\n';
      out.scrollTop = out.scrollHeight;
      appendOptLog(msg);
    });

    // 构建显式帧轴请求（含完整 PlayerList，星级/EX装备优化只需改 PlayerList）
    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = baseInfo.ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    const result = await window.api.optimizeStar({
      request: frameReq,
      starRange: [3, 4, 5],
      names,
      useSeeds,
      taskId: currentTaskId,
    });

    const finalMsg = '\n=== 星级优化' + (result.cancelled ? '已停止' : '完成') + ' ===\n' +
      '基线（存档）: ' + (baseDamage / 1e4).toFixed(1) + 'w\n' +
      '最优: ' + (result.bestDamage / 1e4).toFixed(1) + 'w\n' +
      '提升: +' + (result.gain / 1e4).toFixed(1) + 'w\n' +
      (result.cancelled ? '⚠ 已中途停止，以上为当前已找到的最优（可点「生成轴到目录」保存）\n' : '') +
      '遍历组合: ' + (result.totalCombos || 243) + ' 种，中途暴毙跳过 ' + (result.deadCombos || 0) + ' 种\n' +
      '最优星级（P1→P5）: ' + result.bestStars.join(' / ') + '\n' +
      (result.changes.length ? '改动: ' + result.changes.map((c) => `${names[c.charIndex] || ('角色' + (c.charIndex + 1))} ${c.from}→${c.to}星`).join('；') : '（无星级改动）');
    out.textContent += finalMsg;
    appendOptLog(finalMsg);

    lastOptimizeResult = { bestUbExec: baseInfo.ubExec, bestDamage: result.bestDamage, baseDamage: result.baseDamage, names, baseSave: baseInfo.save, starInfo: result };
    $('btnSaveAxis').disabled = !optSaveDir;
    renderScoreboard(result, baseDamage, names);
  } catch (e) {
    out.textContent = '星级优化错误: ' + e.message;
    appendOptLog('✗ 星级优化错误: ' + e.message);
  } finally {
    endOptimize();
  }
});

// EX 装备优化（会战专用）：遍历会战专用 EX 装备（含 2星/3星），逐槽替换保留最高
$('btnExEquip').addEventListener('click', async () => {
  const out = $('optResult');
  out.textContent = '准备 EX 装备优化...';
  const useClanEquip = !!($('useClanEquip') && $('useClanEquip').checked);
  if (!useClanEquip) {
    out.textContent = '已取消「会战强化装备」，跳过会战 EX 装备优化。\n（打竞技场/日常等其它模式轴时，不需要会战专用装备。）';
    appendOptLog('（未勾选「会战强化装备」，跳过 EX 装备优化）');
    return;
  }
  appendOptLog('===== 开始 EX 装备优化（会战专用，含 2星/3星） =====');
  beginOptimize();
  try {
    out.textContent = '获取基轴 + 抓取会战 EX 装备候选...\n';
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names;
    const baseDamage = baseInfo.baseDamage;
    appendOptLog('EX装备优化基轴: ' + baseInfo.baseLabel);

    // 抓取 EX 装备候选清单（从当前会战队伍的角色已装会战装备）
    let candidates = { slots: [[], [], []], perUnit: {} };
    try {
      const onlyFilled = !!($('onlyFilledSlots') && $('onlyFilledSlots').checked);
      candidates = await window.api.teamGetExEquipCandidates(null, { onlyFilled });
      const total = candidates.slots.reduce((a, b) => a + b.length, 0);
      const unitCount = Object.keys(candidates.perUnit || {}).length;
      appendOptLog('抓到会战专用 EX 装备候选: 涉及 ' + unitCount + ' 个角色，候选 ' + total + ' 件' + (onlyFilled ? '（只优化已装槽）' : '（含空槽候选）'));
      if (total === 0) {
        out.textContent = '当前队伍没有装会战专用 EX 装备（带【行会】/金-前缀的）。请先在摸轴器里给角色装上会战装备，再试。';
        return;
      }
    } catch (e) {
      out.textContent = '抓取 EX 装备候选失败: ' + e.message;
      return;
    }

    const useSeeds = !!($('optUseSeeds') && $('optUseSeeds').checked);
    out.textContent = '初始伤害: ' + baseDamage + ' (' + (baseDamage / 1e4).toFixed(1) + 'w)\n' +
      '评分模式: ' + (useSeeds ? '五种子均值' : '单场') + '\n' +
      '开始逐角色遍历 EX 装备...\n';

    window.api.onOptimizeProgress((msg) => {
      out.textContent += msg + '\n';
      out.scrollTop = out.scrollHeight;
      appendOptLog(msg);
    });

    // 每个角色用全局三槽候选池（从存档汇总）
    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = baseInfo.ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    // 构造 exEquipCandidates：[角色][槽][候选id] —— 每个角色用自己的会战装备候选（含 2星/3星）
    const nPlayers = (frameReq.PlayerList || []).length;
    const perRoleCandidates = [];
    for (let i = 0; i < nPlayers; i++) {
      const uid = frameReq.PlayerList[i] && frameReq.PlayerList[i].unitId;
      const unitCands = (uid != null && candidates.perUnit && candidates.perUnit[uid]) || [[], [], []];
      perRoleCandidates.push([
        unitCands[0] || [],
        unitCands[1] || [],
        unitCands[2] || [],
      ]);
    }

    const result = await window.api.optimizeExEquip({
      request: frameReq,
      exEquipCandidates: perRoleCandidates,
      names,
      useSeeds,
      taskId: currentTaskId,
    });

    const finalMsg = '\n=== EX 装备优化' + (result.cancelled ? '已停止' : '完成') + ' ===\n' +
      '基线: ' + (baseDamage / 1e4).toFixed(1) + 'w\n' +
      '最优: ' + (result.bestDamage / 1e4).toFixed(1) + 'w\n' +
      '提升: +' + (result.gain / 1e4).toFixed(1) + 'w\n' +
      (result.cancelled ? '⚠ 已中途停止，以上为当前已找到的最优（可点「生成轴到目录」保存）\n' : '') +
      '最优 EX 装备（P1→P5）: ' + result.bestExEquips.map((e) => e.join('/')).join(' | ') + '\n' +
      (result.changes.length ? '改动: ' + result.changes.map((c) => `${names[c.charIndex] || ('角色' + (c.charIndex + 1))} 槽${c.slot + 1} ${c.from}→${c.to}`).join('；') : '（无 EX 装备改动）');
    out.textContent += finalMsg;
    appendOptLog(finalMsg);

    lastOptimizeResult = { bestUbExec: baseInfo.ubExec, bestDamage: result.bestDamage, baseDamage: result.baseDamage, names, baseSave: baseInfo.save, exEquipInfo: result };
    $('btnSaveAxis').disabled = !optSaveDir;
    renderScoreboard(result, baseDamage, names);
  } catch (e) {
    out.textContent = 'EX 装备优化错误: ' + e.message;
    appendOptLog('✗ EX 装备优化错误: ' + e.message);
  } finally {
    endOptimize();
  }
});

// 转语义 UB：把当前轴（导入轴 或 最近优化/时序结果）语义化
$('btnSeman').addEventListener('click', async () => {
  const out = $('optResult');
  try {
    // 优先用最近优化结果，其次时序转轴结果，再次导入轴
    let ubExec = null, names = [];
    if (lastOptimizeResult && lastOptimizeResult.bestUbExec) {
      ubExec = lastOptimizeResult.bestUbExec;
      names = lastOptimizeResult.names || [];
    } else if (lastTimeline && lastTimeline.ubExec) {
      ubExec = lastTimeline.ubExec;
      names = lastTimeline.names || [];
    } else if (currentAxis && currentAxis.ubExecTime) {
      ubExec = currentAxis.ubExecTime;
      names = currentAxis._names || currentAxis.chars.map((c) => c.name || ('角色' + c.unitId));
    }
    if (!ubExec || !Array.isArray(ubExec)) {
      out.textContent = '没有可转的轴。请先导入轴 / 跑优化 / 时序转轴。';
      return;
    }
    const r = await window.api.optimizeSeman({ ubExec, names });
    out.textContent = r.description;
    appendOptLog('已生成语义 UB 描述');
  } catch (e) {
    out.textContent = '转语义 UB 错误: ' + e.message;
    appendOptLog('✗ 转语义 UB 错误: ' + e.message);
  }
});

// 5400 帧事件 AI 分析：打一场带逐帧事件的战斗 → 整理摘要 → 喂 AI → 展示报告
$('btnFrameAnalyze').addEventListener('click', async () => {
  const out = $('frameResult');
  out.textContent = '获取基轴并打一场带逐帧事件的战斗...';
  appendOptLog('===== AI 帧分析 =====');
  try {
    // 复用轴优化的基轴获取逻辑（导入轴优先，否则全 SET）
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names.slice(0, 5);
    const ubExec = baseInfo.ubExec;

    // 构建显式帧轴请求（关掉 SET/AUTO，走手动帧轴）
    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    out.textContent = '模拟中（请求逐帧事件：TP / 命中 / 增减益 / 技能 / 动作进度）...\n';

    // 读取当前 AI 设置
    let aiCfg = {};
    try { aiCfg = await window.api.aiGetConfig(); } catch (e) {}

    const res = await window.api.frameAnalyze({
      request: frameReq,
      names,
      axisName: (currentAxis && currentAxis.title) || '未命名轴',
      provider: aiCfg.provider || 'deepseek',
      apiKey: aiCfg[aiCfg.provider + 'Key'] || undefined,
      model: aiCfg[aiCfg.provider + 'Model'] || undefined,
      baseUrl: aiCfg.provider === 'custom' ? aiCfg.customBaseUrl : undefined,
    });

    const s = res.summary;
    let text = '';
    text += '=== 5400 帧事件摘要 ===\n';
    text += '总伤害: ' + (s.totalDamage || 0).toLocaleString() + ' (' + (s.battleFrames >= 5399 ? '打满全场' : '提前结束 ' + s.battleFrames + ' 帧') + ')\n';
    text += '事件量: TP ' + s.rawEventCounts.tp + ' / 命中 ' + s.rawEventCounts.hit + ' / 增减益 ' + s.rawEventCounts.buff + ' / 技能 ' + s.rawEventCounts.skill + '\n';
    text += '\n【五人伤害占比】\n';
    for (const d of s.dmgShare) {
      text += '  ' + d.name + ': ' + d.damage.toLocaleString() + ' (' + d.pct + '%, 命中' + d.hits + ' 暴击' + d.crits + ')\n';
    }
    text += '  总暴击率约 ' + s.critRate + '%\n';
    text += '\n【UB 时序】\n';
    for (const u of s.ubLines) {
      text += '  ' + u.name + ': ' + u.count + ' 发 @ [' + u.frames.join(', ') + ']\n';
    }
    if (s.overflowTop.length) {
      text += '\n【TP 溢出最多】\n';
      for (const t of s.overflowTop) text += '  帧' + t.frame + ' ' + t.name + ' 溢出 ' + t.overflow + '（' + t.skill + '）\n';
    }
    if (s.keyDebuffs.length) {
      text += '\n【Boss 减益/易伤窗口】\n';
      for (const d of s.keyDebuffs.slice(0, 10)) text += '  帧' + d.start + '~' + d.end + ' ' + d.kind + ' ' + d.value + '\n';
    }
    text += '\n\n';
    if (res.error) {
      text += '⚠ AI 分析失败: ' + res.error + '\n（事件摘要已生成，可到「AI 助手」手动询问）';
    } else if (res.reply) {
      text += '===== AI 分析报告 =====\n' + res.reply;
    } else {
      text += '（未配置 AI 后端，仅显示事件摘要）';
    }
    out.textContent = text;
    out.scrollTop = 0;
    appendOptLog('AI 帧分析完成：总伤害 ' + (s.totalDamage || 0).toLocaleString());
  } catch (e) {
    out.textContent = 'AI 帧分析错误: ' + e.message;
    appendOptLog('✗ AI 帧分析错误: ' + e.message);
  }
});

// 「AI 分析 → 自动优化」：逐帧摘要喂 AI 拿分析与候选 UB 改动 → 逐个模拟验证 → 只保留提升，可多轮
$('btnFrameOptimize').addEventListener('click', async () => {
  const out = $('frameResult');
  out.textContent = '准备「AI 分析 → 自动优化」...';
  appendOptLog('===== AI 分析 → 自动优化 =====');
  beginOptimize();
  try {
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names.slice(0, 5);
    const ubExec = baseInfo.ubExec;

    // 显式帧轴请求（关 SET/AUTO）
    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    let aiCfg = {};
    try { aiCfg = await window.api.aiGetConfig(); } catch (e) {}

    window.api.onOptimizeProgress((msg) => {
      out.textContent += msg + '\n';
      out.scrollTop = out.scrollHeight;
      appendOptLog(msg);
    });

    // 轮数复用「轴优化」的轮数参数（默认 2 轮）
    const maxRound = Math.max(1, parseInt($('optRounds').value, 10) || 2);
    const head = '起始伤害: ' + (baseInfo.baseDamage / 1e4).toFixed(1) + 'w（' + baseInfo.baseLabel + '）\n' +
      '轮数上限: ' + maxRound + '（每轮：分析 → 给候选 → 逐个模拟验证 → 只留提升）\n\n';
    out.textContent = head;

    const res = await window.api.frameAnalyzeOptimize({
      request: frameReq,
      ubExec,
      names,
      maxRound,
      provider: aiCfg.provider || 'deepseek',
      apiKey: aiCfg[aiCfg.provider + 'Key'] || undefined,
      model: aiCfg[aiCfg.provider + 'Model'] || undefined,
      baseUrl: aiCfg.provider === 'custom' ? aiCfg.customBaseUrl : undefined,
      taskId: currentTaskId,
    });

    let summary = '';
    if (res.error) summary += '⚠ ' + res.error + '\n';
    summary += '\n=== AI 分析 → 优化 结果 ===\n';
    summary += '基线: ' + ((res.baseDamage || 0) / 1e4).toFixed(1) + 'w\n';
    summary += '最优: ' + ((res.bestDamage || 0) / 1e4).toFixed(1) + 'w\n';
    summary += '提升: ' + ((res.gain || 0) >= 0 ? '+' : '') + ((res.gain || 0) / 1e4).toFixed(1) + 'w\n';
    if (res.cancelled) summary += '⚠ 已中途停止（以上为当前最优，可点「生成轴到目录」保存）\n';
    if (res.changes && res.changes.length) {
      summary += '采纳改动 ' + res.changes.length + ' 处：\n';
      for (const c of res.changes) {
        summary += '  第' + c.round + '轮 ' + (names[c.charIndex] || ('P' + (c.charIndex + 1))) +
          ' 第' + (c.pos + 1) + '刀 ' + c.oldFrame + '→' + c.newFrame +
          '（' + (c.delta > 0 ? '+' : '') + c.delta + '帧）→ ' + ((c.damage || 0) / 1e4).toFixed(1) + 'w\n';
      }
    } else {
      summary += '（AI 候选无提升项，保持原轴）\n';
    }
    summary += '\n最优帧（P1→P5 + Boss）：\n' +
      (res.bestUbExec || []).map((r, i) =>
        (names[i] || ('Boss' + (i + 1))) + ': ' + (r || []).map((x) => Math.round(x)).join(',')).join('\n');
    out.textContent += summary;
    appendOptLog(summary);

    lastOptimizeResult = {
      bestUbExec: res.bestUbExec,
      bestDamage: res.bestDamage,
      baseDamage: res.baseDamage,
      names,
      baseSave: baseInfo.save,
    };
    $('btnSaveAxis').disabled = !optSaveDir;
    if (res.bestDamage != null) renderScoreboard(res, baseInfo.baseDamage, names);
    if (!optSaveDir) out.textContent += '\n\n（提示：先点「选择生成目录」，再点「生成轴到目录」保存结果）';
  } catch (e) {
    out.textContent = 'AI 分析→优化 错误: ' + e.message;
    appendOptLog('✗ AI 分析→优化 错误: ' + e.message);
  } finally {
    endOptimize();
  }
});

// 循环搜索：分层搜「调帧 / 删刀 / 插刀」候选，批量模拟打分，只保留提升（复用轴优化的幅度/轮数）
$('btnCycle').addEventListener('click', async () => {
  const out = $('optResult');
  out.textContent = '准备循环搜索...';
  appendOptLog('===== 开始循环搜索（调帧/删刀/插刀） =====');
  beginOptimize();
  try {
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names;
    const ubExec = baseInfo.ubExec;
    const baseDamage = baseInfo.baseDamage;
    appendOptLog('循环搜索基轴: ' + baseInfo.baseLabel);

    window.api.onOptimizeProgress((msg) => {
      out.textContent += msg + '\n';
      out.scrollTop = out.scrollHeight;
      appendOptLog(msg);
    });

    const delta = Math.max(1, parseInt($('optDelta').value, 10) || 60);
    const layers = Math.max(1, parseInt($('optRounds').value, 10) || 3);
    out.textContent = '初始伤害: ' + baseDamage + ' (' + (baseDamage / 1e4).toFixed(1) + 'w)\n' +
      '参数: 调帧幅度 ±' + delta + ' 帧 · 层数 ' + layers + ' · 每层候选预算 100/状态\n' +
      '候选操作: 调帧(粗调±' + delta + '/细调±' + Math.max(1, Math.round(delta / 4)) + ') · 删刀 · 插刀\n\n';

    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    const result = await window.api.optimizeCycle({
      request: frameReq,
      ubExec,
      names,
      delta,
      layers,
      beamWidth: 1,
      maxCandidates: 100,
      taskId: currentTaskId,
    });

    let finalMsg = '\n=== 循环搜索' + (result.cancelled ? '已停止' : '完成') + ' ===\n';
    if (result.error) finalMsg += '⚠ ' + result.error + '\n';
    finalMsg += '基线: ' + ((result.baseDamage || 0) / 1e4).toFixed(1) + 'w\n' +
      '最优: ' + ((result.bestDamage || 0) / 1e4).toFixed(1) + 'w\n' +
      '提升: ' + ((result.gain || 0) >= 0 ? '+' : '') + ((result.gain || 0) / 1e4).toFixed(1) + 'w\n' +
      (result.cancelled ? '⚠ 已中途停止，以上为当前已找到的最优（可点「生成轴到目录」保存）\n' : '');
    if (result.steps && result.steps.length) {
      finalMsg += '采纳步骤:\n' + result.steps.map((s) =>
        '  第' + s.layer + '层 ' + s.desc + ' → ' + ((s.damage || 0) / 1e4).toFixed(1) + 'w').join('\n') + '\n';
    } else {
      finalMsg += '（本轴未找到提升项）\n';
    }
    finalMsg += '\n最优帧（P1→P5 + Boss）:\n' +
      (result.bestUbExec || []).map((r, i) =>
        (names[i] || ('Boss' + (i + 1))) + ': ' + (r || []).map((x) => Math.round(x)).join(',')).join('\n');
    out.textContent += finalMsg;
    appendOptLog(finalMsg);

    lastOptimizeResult = {
      bestUbExec: result.bestUbExec,
      bestDamage: result.bestDamage,
      baseDamage: result.baseDamage,
      names,
      baseSave: baseInfo.save,
    };
    $('btnSaveAxis').disabled = !optSaveDir;
    if (result.bestDamage != null) renderScoreboard(result, baseDamage, names);
    if (!optSaveDir) out.textContent += '\n\n（提示：先点「选择生成目录」，再点「生成轴到目录」保存结果）';
  } catch (e) {
    out.textContent = '循环搜索错误: ' + e.message;
    appendOptLog('✗ 循环搜索错误: ' + e.message);
  } finally {
    endOptimize();
  }
});

// 给摸轴器返回的报错补一句人话解释（ID 不在字典 = 该轴含当前摸轴器版本没收录的装备/角色/敌人）
function explainSimError(msg) {
  const s = String(msg || '');
  const m = s.match(/The given key '([^']+)' was not present in the dictionary/i);
  if (m) {
    const id = m[1];
    let what = '某个角色/敌人/装备 ID';
    if (/^\d{7,}$/.test(id) || (Number(id) >= 4100000 && Number(id) < 5000000)) what = 'EX 装备 ID';
    return s + '\n（提示：摸轴器数据库里没有 ID ' + id + '，多为该轴/存档里的' + what +
      '在你的摸轴器版本里还没收录。通常是：①摸轴器版本偏旧，请更新到最新版；或②导入的轴来自更新版本/别人的存档，' +
      '可在摸轴器里重新保存一次该队伍的存档，或换一个用当前角色练度生成的轴再优化。)';
  }
  return s;
}

// 获取「优化基轴」：根据 optBaseMode 开关决定初始帧轴来源。
// 返回 { req, names, ubExec, baseDamage, baseLabel, save }
//  - optBaseMode === 'import' 且有已导入轴：直接用导入轴的完整 save 构造请求，帧轴 = 导入轴的 UBExecTime（含第6行召唤物/Boss）
//  - 否则：从 UI 槽位跑全 SET 拿理论满刀帧（旧行为）
async function getOptimizeBase(out) {
  const mode = $('optBaseMode').value || 'import';
  if (mode === 'import' && currentAxis && currentAxis.raw && currentAxis.ubExecTime) {
    const save = currentAxis.raw;
    const ubExec = (currentAxis.ubExecTime || []).map((r) => (r || []).map((x) => Number(x)));
    while (ubExec.length < 6) ubExec.push([]);
    // 直接用导入轴 save 构造请求（保留练度/天赋/Boss/召唤物等一切配置）
    const req = await window.api.teamBuildRequestFromSave(save, { ubExecTime: ubExec });
    // 关掉 SET/AUTO，走显式帧轴
    req.IsSetMode = false;
    req.IsAutoMode = false;
    const names = (currentAxis._names && currentAxis._names.length)
      ? currentAxis._names.slice(0, 5).concat(['Boss'])
      : (currentAxis.chars || []).map((c) => c.name || ('角色' + c.unitId)).concat(['Boss']);
    // 跑一次基线拿真实伤害
    const base = await window.api.simulate(req);
    if (base.success === false) {
      throw new Error('模拟失败: ' + explainSimError(base.message || '请先启动摸轴器服务'));
    }
    const label = '导入轴（' + (currentAxis.title || '未命名') + '）';
    return { req, names, ubExec, baseDamage: base.totalDamage ?? 0, baseLabel: label, save, preserveFloat: true };
  }
  // 回退：全 SET 满刀（旧行为）
  const { req, names } = await collectAndBuildRequest();
  const base = await window.api.simulate(req);
  if (base.success === false) {
    throw new Error('模拟失败: ' + explainSimError(base.message || '请先启动摸轴器服务'));
  }
  let ubExec = base.ubTime || [];
  while (ubExec.length < 6) ubExec.push([]);
  return { req, names, ubExec, baseDamage: base.totalDamage ?? 0, baseLabel: '全 SET 满刀', save: null, preserveFloat: false };
}

async function runOptimize(autoSave) {
  const out = $('optResult');
  out.textContent = '准备中...';
  appendOptLog('===== 开始轴优化 =====');
  if (autoSave) appendOptLog('（一键模式：优化完成后自动生成轴到目录）');
  beginOptimize();
  try {
    // 1. 获取优化基轴（导入轴 或 全 SET 满刀）
    out.textContent = '获取优化基轴...\n';
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names;
    const ubExec = baseInfo.ubExec;
    const baseDamage = baseInfo.baseDamage;

    appendOptLog('优化基轴: ' + baseInfo.baseLabel);

    const delta = parseInt($('optDelta').value, 10) || 2;
    const rounds = parseInt($('optRounds').value, 10) || 3;
    const expectKw = parseFloat($('optExpect').value) || 0;   // 伤害期待值（kw）
    const useSeeds = !!($('optUseSeeds') && $('optUseSeeds').checked);  // 五种子评分（更准，但慢约5倍）

    const headMsg = '初始伤害: ' + baseDamage +
      ' (' + (baseDamage / 1e4).toFixed(1) + 'w)\n' +
      '刀数: ' + (ubExec.slice(0, 5).map((a) => a.length).join('/')) +
      (ubExec[5] && ubExec[5].length ? '（含第6行召唤物/Boss ' + ubExec[5].length + ' 帧）' : '') + '\n' +
      '伤害期待值: +' + expectKw + 'kw\n' +
      '评分模式: ' + (useSeeds ? '五种子均值（更准）' : '单场') + '\n' +
      '开始批量逐帧优化（±' + delta + ' 帧，' + rounds + ' 轮）...\n';
    out.textContent = headMsg;
    appendOptLog(headMsg.trim());

    // 2. 监听进度（同时输出到左侧 optResult 和右侧 optLog）
    window.api.onOptimizeProgress((msg) => {
      out.textContent += msg + '\n';
      out.scrollTop = out.scrollHeight;
      appendOptLog(msg);
    });

    // 3. 构建「显式帧轴」请求（关掉 SET/AUTO，走手动帧轴）
    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    const result = await window.api.optimizeRun({
      request: frameReq,
      ubExec: ubExec,
      rounds,
      delta,
      names,
      fullSetUb: ubExec,          // 满刀帧（用于智能插刀/删刀判断）
      tryBladeCount: true,        // 开启智能插刀/删刀
      preserveFloat: !!baseInfo.preserveFloat,  // 导入轴保留浮点帧（同帧顺序编码）
      useBatch: true,             // 批量模拟提速
      useSeeds,                   // 五种子评分（官方推荐，更准）
      taskId: currentTaskId,
    });

    const finalMsg = '\n=== 优化' + (result.cancelled ? '已停止' : '完成') + ' ===\n' +
      '基线: ' + (result.baseDamage / 1e4).toFixed(1) + 'w\n' +
      '最优: ' + (result.bestDamage / 1e4).toFixed(1) + 'w\n' +
      '提升: +' + (result.gain / 1e4).toFixed(0) + 'w\n' +
      (result.cancelled ? '⚠ 已中途停止，以上为当前已找到的最优（可点「生成轴到目录」保存）\n' : '') +
      (expectKw > 0 ? '期待值 +' + expectKw + 'kw: ' +
        (result.gain >= expectKw * 1e7 ? '✅ 已达标' : '❌ 未达标（差 ' + ((expectKw * 1e7 - result.gain) / 1e4).toFixed(1) + 'w）') + '\n' : '') +
      '\n优化后帧（P1→P5 + Boss）:\n' +
      result.bestUbExec.map((r, i) =>
        (names[i] || ('Boss' + (i + 1))) + ': ' + r.map((x) => Math.round(x)).join(','))
        .join('\n');
    out.textContent += finalMsg;
    appendOptLog(finalMsg);

    // 保存结果，供「生成轴到目录」使用
    lastOptimizeResult = { bestUbExec: result.bestUbExec, bestDamage: result.bestDamage, baseDamage: result.baseDamage, names, baseSave: baseInfo.save };
    $('btnSaveAxis').disabled = !optSaveDir;

    // 渲染伤害看板（醒目展示最终伤害）
    renderScoreboard(result, baseDamage, names);

    // 一键模式：优化完成后自动生成轴到目录（已停止时提示手动保存，不自动出轴）
    if (autoSave) {
      if (result.cancelled) {
        appendOptLog('已停止：不自动出轴，可点「生成轴到目录」手动保存当前最优');
      } else {
        appendOptLog('优化完成，自动生成轴文件...');
        await saveOptimizedAxisToDir(result, names);
      }
    } else {
      appendOptLog('提示：点左侧「选择生成目录」后，可把优化轴生成为 xlsx 文件');
    }
  } catch (e) {
    out.textContent = '错误: ' + e.message;
    appendOptLog('✗ 错误: ' + e.message);
  } finally {
    endOptimize();
  }
}

// AI 驱动的轴优化：把当前轴发给接入 API 的 AI 模型，AI 分析时序给候选改动，程序验证迭代
async function runOptimizeAi() {
  const out = $('optResult');
  out.textContent = '准备中...';
  appendOptLog('===== 开始 AI 轴优化 =====');
  beginOptimize();
  try {
    // 读取当前 AI 后端配置
    const provider = $('aiProvider').value;
    const apiKey = $('apiKey').value;
    const model = $('aiModel').value;
    const baseUrl = $('aiBaseUrl').value;
    const rounds = parseInt($('optRounds').value, 10) || 3;
    const expectKw = parseFloat($('optExpect').value) || 0;   // 伤害期待值（kw）

    if (provider !== 'ollama' && !apiKey && provider !== 'custom') {
      out.textContent = '请先在「AI 助手」页选择后端并填写 API Key';
      endOptimize();
      return;
    }

    // 1. 获取优化基轴（导入轴 或 全 SET 满刀）
    out.textContent = '获取优化基轴...\n';
    const baseInfo = await getOptimizeBase(out);
    const req = baseInfo.req;
    const names = baseInfo.names;
    const ubExec = baseInfo.ubExec;
    const baseDamage = baseInfo.baseDamage;
    appendOptLog('优化基轴: ' + baseInfo.baseLabel);

    out.textContent = '初始伤害: ' + baseDamage +
      ' (' + (baseDamage / 1e4).toFixed(1) + 'w)\n' +
      '刀数: ' + (ubExec.slice(0, 5).map((a) => a.length).join('/')) +
      (ubExec[5] && ubExec[5].length ? '（含第6行召唤物/Boss ' + ubExec[5].length + ' 帧）' : '') + '\n' +
      '伤害期待值: +' + expectKw + 'kw\n' +
      '交给 AI 分析优化（' + rounds + ' 轮）...\n';
    appendOptLog('交给 AI 分析优化（' + rounds + ' 轮）...');

    // 2. 监听进度
    window.api.onOptimizeProgress((msg) => {
      out.textContent += msg + '\n';
      out.scrollTop = out.scrollHeight;
      appendOptLog(msg);
    });

    // 3. 构建显式帧轴请求
    const frameReq = JSON.parse(JSON.stringify(req));
    frameReq.UBExecTimeList = ubExec.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    const result = await window.api.optimizeAi({
      request: frameReq,
      ubExec,
      names,
      provider, apiKey, model, baseUrl,
      aiRound: rounds,
      fullSetUb: ubExec,          // 满刀帧（用于智能插刀/删刀判断）
      tryBladeCount: true,        // 开启智能插刀/删刀
      preserveFloat: !!baseInfo.preserveFloat,  // 导入轴保留浮点帧（同帧顺序编码）
      taskId: currentTaskId,
    });

    const finalMsg = '\n=== AI 优化' + (result.cancelled ? '已停止' : '完成') + ' ===\n' +
      '基线: ' + (baseDamage / 1e4).toFixed(1) + 'w\n' +
      '最优: ' + (result.bestDamage / 1e4).toFixed(1) + 'w\n' +
      (result.cancelled ? '⚠ 已中途停止，以上为当前已找到的最优（可点「生成轴到目录」保存）\n' : '') +
      'AI 采纳改动: ' + (result.aiChanges?.length || 0) + ' 处\n' +
      '插刀/删刀: ' + (result.bladeChanges?.length || 0) + ' 处\n' +
      (expectKw > 0 ? '期待值 +' + expectKw + 'kw: ' +
        ((result.bestDamage - baseDamage) >= expectKw * 1e7 ? '✅ 已达标' :
          '❌ 未达标（差 ' + ((expectKw * 1e7 - (result.bestDamage - baseDamage)) / 1e4).toFixed(1) + 'w）') + '\n' : '') +
      '\n优化后帧（P1→P5 + Boss）:\n' +
      result.bestUbExec.map((r, i) =>
        (names[i] || ('Boss' + (i + 1))) + ': ' + r.map((x) => Math.round(x)).join(','))
        .join('\n');
    out.textContent += finalMsg;
    appendOptLog(finalMsg);

    lastOptimizeResult = { bestUbExec: result.bestUbExec, bestDamage: result.bestDamage, baseDamage: result.baseDamage, names, baseSave: baseInfo.save };
    $('btnSaveAxis').disabled = !optSaveDir;
    renderScoreboard(result, baseDamage, names);
  } catch (e) {
    out.textContent = '错误: ' + e.message;
    appendOptLog('✗ 错误: ' + e.message);
  } finally {
    endOptimize();
  }
}

// 初始化：加载角色数据 + 自动读取当前队伍/Boss（无队伍则建 5 空槽）
async function initTeam() {
  await loadTeamData();
  if ($('playerLevel')) $('playerLevel').value = defaultSetting?.playerLevel ?? 364;
  // 尝试自动读取摸轴器当前队伍/Boss
  try {
    await loadCurrentTeam();
  } catch (e) {
    // 读取失败则建 5 个空角色位
    for (let i = 0; i < 5; i++) createSlot();
  }
}

init();
initTeam();

// ============ 编轴器（模仿 generator.exe：SET表格 / 单次UB文本 / 分享码 / 交摸轴器优化） ============
let aeCurrentRows = [];   // 当前 SET 表格行数据
let aeLastFrames = null;  // 最近一次转出的帧轴 { ubExecTime, warnings }
let aeLastNames = null;   // 帧轴对应的角色名（1~5号位）

function initAxisEditor() {
  $('aeMode').addEventListener('change', switchAeMode);
  $('aeAddRow').addEventListener('click', () => aeAddRow());
  $('aeParseCode').addEventListener('click', aeParseCode);
  $('aeGenCode').addEventListener('click', aeGenCode);
  $('aeCopyCode').addEventListener('click', aeCopyCode);
  $('aeToMZQ').addEventListener('click', aeToMZQ);
  $('aePreview').addEventListener('click', aePreview);
  $('aeExportXlsx').addEventListener('click', aeExportXlsx);
  // 默认给 SET 表格加几行空行
  for (let i = 0; i < 3; i++) aeAddRow();
}

function switchAeMode() {
  const m = $('aeMode').value;
  $('aePanelSet').style.display = m === 'set' ? '' : 'none';
  $('aePanelUb').style.display = m === 'ub' ? '' : 'none';
  $('aePanelCode').style.display = m === 'code' ? '' : 'none';
}

// 添加一行 SET 表格
function aeAddRow(rowData) {
  const row = rowData || { time: '', point: '0', toggles: [false, false, false, false, false, false], delay: '' };
  const table = $('aeSetTable');
  const div = document.createElement('div');
  div.className = 'ae-row';

  const timeInp = document.createElement('input');
  timeInp.type = 'text'; timeInp.className = 'ae-time'; timeInp.placeholder = '111';
  timeInp.value = row.time || '';

  const pointInp = document.createElement('input');
  pointInp.type = 'text'; pointInp.className = 'ae-point'; pointInp.placeholder = '0';
  pointInp.value = row.point != null ? String(row.point) : '0';

  // 5 个号位 SET 开关 + 1 个 auto 开关
  const toggleBtns = [];
  for (let i = 0; i < 6; i++) {
    const b = document.createElement('button');
    b.className = 'ae-toggle' + (row.toggles[i] ? ' on' : '');
    b.textContent = i < 5 ? (i + 1) : 'A';
    b.title = i < 5 ? (i + 1) + '号位SET' : 'auto';
    b.dataset.idx = i;
    b.addEventListener('click', () => {
      b.classList.toggle('on');
    });
    toggleBtns.push(b);
  }

  const delayInp = document.createElement('input');
  delayInp.type = 'text'; delayInp.className = 'ae-delay'; delayInp.placeholder = '秒';
  delayInp.value = row.delay != null ? String(row.delay) : '';

  const del = document.createElement('button');
  del.className = 'ae-del'; del.textContent = '×'; del.title = '删除此行';
  del.addEventListener('click', () => div.remove());

  div.appendChild(timeInp);
  div.appendChild(pointInp);
  toggleBtns.forEach((b) => div.appendChild(b));
  div.appendChild(delayInp);
  div.appendChild(del);
  table.appendChild(div);
}

// 收集 SET 表格当前行数据
function aeCollectRows() {
  const rows = [];
  const table = $('aeSetTable');
  for (const div of table.children) {
    const time = div.querySelector('.ae-time').value.trim();
    const point = div.querySelector('.ae-point').value.trim();
    const toggles = Array.from(div.querySelectorAll('.ae-toggle')).map((b) => b.classList.contains('on'));
    const delay = div.querySelector('.ae-delay').value.trim();
    if (!time && !point && !toggles.some(Boolean) && !delay) continue; // 跳过全空行
    rows.push({ time: time || '000', point: point || '0', toggles, delay });
  }
  return rows;
}

// 读取分享码 → 填入界面
async function aeParseCode() {
  const code = $('aeShareCode').value.trim();
  if (!code) { alert('请先粘贴分享码'); return; }
  try {
    const p = await window.api.axisEditParse(code);
    $('aeAxisName').value = p.axisName || '';
    if (p.type === 'set') {
      $('aeMode').value = 'set'; switchAeMode();
      // 清空表格，填入解析出的行
      $('aeSetTable').innerHTML = '';
      p.rows.forEach((r) => aeAddRow({ time: r.time, point: r.point, toggles: r.toggles, delay: p.delayDict && Object.entries(p.delayDict).length ? '' : '' }));
      // 延时表填入对应行（delay 按行号）
      const delayEntries = Object.entries(p.delayDict || {});
      delayEntries.forEach(([lineNo, sec]) => {
        const rows = $('aeSetTable').children;
        const idx = parseInt(lineNo, 10) - 1; // generator 延时表行号从 1 起
        if (idx >= 0 && idx < rows.length) {
          rows[idx].querySelector('.ae-delay').value = sec;
        }
      });
      $('aeResult').textContent = '已还原 SET 轴：' + p.rows.length + ' 行' + (delayEntries.length ? '，延时 ' + delayEntries.length + ' 处' : '');
    } else if (p.type === 'ub') {
      $('aeMode').value = 'ub'; switchAeMode();
      $('aeUbNames').value = (p.names || []).join(' ');
      $('aeUbCmds').value = p.cmdStr || '';
      $('aeResult').textContent = '已还原单次UB轴：' + (p.steps || []).length + ' 步';
    }
    appendOptLog('✓ 已读取分享码：' + (p.axisName || '(未命名)'));
  } catch (e) {
    alert('解析分享码失败: ' + e.message);
  }
}

// 生成分享码（根据当前模式）
async function aeGenCode() {
  try {
    const axisName = $('aeAxisName').value.trim();
    const mode = $('aeMode').value;
    let code = '';
    if (mode === 'set') {
      const rows = aeCollectRows();
      if (rows.length === 0) { alert('SET 表格为空'); return; }
      // 收集延时表（非空延时）
      const delayDict = {};
      const table = $('aeSetTable').children;
      let li = 0;
      for (const div of table) {
        const d = div.querySelector('.ae-delay').value.trim();
        if (d) delayDict[li + 1] = d.includes('.') ? parseFloat(d) : parseInt(d, 10);
        li++;
      }
      const body = await window.api.axisEditEncodeSet({ rows, delayDict });
      code = axisName ? axisName + '::' + body : body;
    } else if (mode === 'ub') {
      const cmdStr = $('aeUbCmds').value.trim();
      const names = $('aeUbNames').value.trim().split(/\s+/).filter(Boolean);
      const body = await window.api.axisEditEncodeUb({ cmdStr, names });
      code = axisName ? axisName + '#' + body : body;
    }
    $('aeShareCode').value = code;
    $('aeResult').textContent = '已生成分享码（见上方输入框）';
    appendOptLog('✓ 已生成分享码：' + code);
  } catch (e) {
    alert('生成分享码失败: ' + e.message);
  }
}

// 复制分享码
async function aeCopyCode() {
  const code = $('aeShareCode').value;
  if (!code) { alert('没有可复制的分享码'); return; }
  try {
    await navigator.clipboard.writeText(code);
    $('aeResult').textContent = '分享码已复制到剪贴板';
  } catch (e) {
    // 剪贴板失败则选中让用户手动复制
    $('aeShareCode').select();
    $('aeResult').textContent = '复制失败，已选中分享码，请手动 Ctrl+C';
  }
}

// 收集当前模式的临时轴 → 帧轴
async function aeBuildFrames() {
  const mode = $('aeMode').value;
  if (mode === 'set') {
    const rows = aeCollectRows();
    if (rows.length === 0) throw new Error('SET 表格为空');
    return await window.api.axisEditSetToFrames({ rows, battleTimeSec: 90 });
  } else if (mode === 'ub') {
    const cmdStr = $('aeUbCmds').value.trim();
    const names = $('aeUbNames').value.trim().split(/\s+/).filter(Boolean);
    if (!cmdStr) throw new Error('指令流为空');
    const p = await window.api.axisEditParse(cmdStr + '#' + names.join(' '));
    return await window.api.axisEditUbToFrames({ steps: p.steps, names, battleTimeSec: 90 });
  } else {
    // code 模式：先解析再转
    const code = $('aeShareCode').value.trim();
    if (!code) throw new Error('分享码为空');
    const p = await window.api.axisEditParse(code);
    if (p.type === 'set') {
      return await window.api.axisEditSetToFrames({ rows: p.rows, battleTimeSec: 90 });
    } else {
      return await window.api.axisEditUbToFrames({ steps: p.steps, names: p.names, battleTimeSec: 90 });
    }
  }
}

// 预览帧轴
async function aePreview() {
  try {
    const { ubExecTime, warnings } = await aeBuildFrames();
    aeLastFrames = ubExecTime;
    const names = aeGetNames();
    aeLastNames = names;
    let txt = '=== 帧轴预览（P1→P5）===\n';
    ubExecTime.slice(0, 5).forEach((row, i) => {
      txt += (names[i] || ('号位' + (i + 1))) + ': ' + (row.length ? row.join(',') : '(无UB)') + '\n';
    });
    txt += '\n各号位刀数: ' + ubExecTime.slice(0, 5).map((a) => a.length).join('/');
    if (warnings && warnings.length) txt += '\n\n⚠ ' + warnings.join('\n⚠ ');
    $('aeResult').textContent = txt;
    appendOptLog('已预览帧轴，刀数 ' + ubExecTime.slice(0, 5).map((a) => a.length).join('/'));
  } catch (e) {
    $('aeResult').textContent = '预览失败: ' + e.message;
  }
}

// 从当前队伍槽位取 1~5 号位角色名（用于帧轴标注）
function aeGetNames() {
  const slots = $('unitSlots') ? $('unitSlots').children : [];
  const names = [];
  for (const slot of slots) {
    const sel = slot.querySelector('.slot-unit');
    if (sel && sel.value) {
      names.push(sel.options[sel.selectedIndex].textContent.replace(/\s*\(\d+\)\s*$/, ''));
    }
  }
  return names;
}

// 转成帧轴 → 交摸轴器优化（走现有 optimize 链路）
async function aeToMZQ() {
  try {
    const { ubExecTime, warnings } = await aeBuildFrames();
    if (ubExecTime.every((r) => r.length === 0)) {
      alert('转换出的帧轴为空，请检查轴内容（至少一个号位有 UB）');
      return;
    }
    aeLastFrames = ubExecTime;
    aeLastNames = aeGetNames();

    // 检查当前队伍槽位是否有角色（优化需要 request）
    const slots = $('unitSlots') ? $('unitSlots').children : [];
    const hasUnits = Array.from(slots).some((s) => {
      const sel = s.querySelector('.slot-unit');
      return sel && sel.value;
    });
    if (!hasUnits) {
      $('aeResult').textContent = '请先在上方「队伍配置」选择角色（点「读取当前队伍/Boss」），才能交摸轴器模拟优化。\n\n已转出的帧轴：\n' +
        aeLastFrames.slice(0, 5).map((r, i) => (aeLastNames[i] || ('号位' + (i + 1))) + ': ' + r.join(',')).join('\n');
      return;
    }

    // 构建请求（手动帧轴模式），把编出的帧喂给摸轴器
    const { req, names } = await collectAndBuildRequest();
    const frameReq = JSON.parse(JSON.stringify(req));
    const frames6 = aeLastFrames.slice(0, 5).concat([[]]); // 补 Boss 空行
    frameReq.UBExecTimeList = frames6.map((r) => r.map((x) => Number(x)));
    frameReq.IsSetMode = false;
    frameReq.IsAutoMode = false;

    // 先跑一遍拿到基线伤害
    $('aeResult').textContent = '跑摸轴器算基线伤害...';
    const base = await window.api.simulate(frameReq);
    if (base.success === false) {
      $('aeResult').textContent = '摸轴器模拟失败: ' + explainSimError(base.message || '请先启动摸轴器服务');
      return;
    }
    const baseDmg = base.totalDamage ?? 0;
    let txt = '=== 编轴 → 摸轴器基线 ===\n伤害: ' + baseDmg + ' (' + (baseDmg / 1e4).toFixed(1) + 'w)\n' +
      '刀数: ' + (base.ubTime ? base.ubTime.slice(0, 5).map((a) => a.length).join('/') : '-') + '\n';
    if (warnings && warnings.length) txt += '\n⚠ ' + warnings.join('\n⚠ ') + '\n';
    txt += '\n点「开始优化」可对这套帧轴做逐帧优化 + 插刀。\n帧轴已存入最近结果，可直接「生成轴到目录」。';
    $('aeResult').textContent = txt;

    // 把编出的帧轴存为「最近优化结果」的基线，让用户可继续优化/出轴
    const names6 = names.slice(0, 5).concat(['Boss']);
    lastOptimizeResult = {
      bestUbExec: frames6,
      bestDamage: baseDmg,
      names: names6,
    };
    $('btnSaveAxis').disabled = !optSaveDir;
    appendOptLog('✓ 编轴已转帧轴并跑通摸轴器，基线 ' + (baseDmg / 1e4).toFixed(1) + 'w');
  } catch (e) {
    $('aeResult').textContent = '转轴失败: ' + e.message;
    appendOptLog('✗ 编轴转摸轴器失败: ' + e.message);
  }
}

// 编轴器 → 直接导出 xlsx（摸轴器可导入），不依赖摸轴器模拟
async function aeExportXlsx() {
  if (!optSaveDir) {
    alert('请先在「轴优化」区点「选择生成目录」指定输出位置');
    return;
  }
  try {
    const { ubExecTime, warnings } = await aeBuildFrames();
    if (ubExecTime.every((r) => r.length === 0)) {
      alert('转换出的帧轴为空，请检查轴内容');
      return;
    }
    // 构建 save（读存档当前队伍），直接写 xlsx
    const save = await window.api.teamBuildAxisSave($('mzqPath').value.trim() || undefined, {
      seed: 666,
      timeLineName: ($('aeAxisName').value.trim() || '编轴') + '-手动轴',
    });
    const frames6 = ubExecTime.slice(0, 5).concat([[]]);
    const fileName = ($('aeAxisName').value.trim() || '编轴') + '-手动轴.xlsx';
    const filePath = (optSaveDir || '').replace(/[\\/]+$/, '') + '\\' + fileName;
    await window.api.axisSaveOptimizedAxis({ filePath, save, ubExecTime: frames6 });
    let txt = '✅ 已导出 xlsx: ' + filePath + '\n';
    txt += '帧轴（P1→P5）:\n' + frames6.slice(0, 5).map((r, i) => '  ' + (aeGetNames()[i] || ('号位' + (i + 1))) + ': ' + (r.length ? r.join(',') : '(无)')).join('\n');
    if (warnings && warnings.length) txt += '\n\n⚠ ' + warnings.join('\n⚠ ');
    $('aeResult').textContent = txt;
    appendOptLog('✓ 编轴已导出 xlsx（摸轴器可导入）: ' + filePath);
  } catch (e) {
    $('aeResult').textContent = '导出 xlsx 失败: ' + e.message;
    appendOptLog('✗ 导出 xlsx 失败: ' + e.message);
  }
}

initAxisEditor();
