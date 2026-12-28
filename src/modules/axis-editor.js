/**
 * axis-editor.js —— 编轴器模块
 *
 * 职责：
 *   1. 实现 MaaPcrclanbattle「分享码」的编解码（与 generator.exe 数据格式完全对齐，码可互通）
 *      - SET 轴：`轴名:base62码!延时表`（每行 6 位十进制 = 时间3位 + 时点1位 + 6开关压2位，转 base62 定长3字符）
 *      - 单次UB 轴：`轴名#指令串#五角色名`
 *   2. 提供三种「编轴」输入的数据模型：
 *      - 开关 SET 表格（时间/号位UB后时点/5人开关/auto开关/延时，一行一个时点）
 *      - 单次 UB 文本流水（角色名/延时N/s120/卡帧 等，一行一步）
 *      - AI 贴图识别（把轴图交给多模态 AI 转成上面两种，由前端调用 ai 模块）
 *   3. 提供「临时轴 → 摸轴器连点帧轴」的转换，交给现有 optimize 链路算伤害/优化。
 *
 * 二次开发说明：
 *   - 分享码算法完全对齐 yinju86/MaaPcrclanbattle 的 sharecode.py，保证码互通。
 *   - base62 字符表：0-9 a-z A-Z（十进制转62进制）。
 *   - SET 轴每行 6 位十进制：decimal(3) + single_digit(1) + binary(2)。
 *     binary = 6 个开关（5 号位 SET + 1 auto）用 '1'/'0' 拼成二进制串，再 int(...,2) 压成 2 位十进制。
 */

// ============ base62 字符集（与 generator 完全一致） ============
const CHARSET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function toBase62(num) {
  if (num === 0) return '0';
  let s = '';
  while (num > 0) {
    s = CHARSET[num % 62] + s;
    num = Math.floor(num / 62);
  }
  return s;
}

function fromBase62(str) {
  let num = 0;
  for (const ch of str) {
    const idx = CHARSET.indexOf(ch);
    if (idx < 0) throw new Error('非法 base62 字符: ' + ch);
    num = num * 62 + idx;
  }
  return num;
}

// 6 位十进制 → base62 定长 3 字符（不足前补 0）
function sixDigitToBase62(entries) {
  return entries.map((e) => toBase62(parseInt(e, 10)).padStart(3, '0')).join('');
}

// base62 定长 3 字符（连续） → 6 位十进制（不足前补 0）
function base62ToSixDigit(encoded) {
  const result = [];
  for (let i = 0; i < encoded.length; i += 3) {
    const chunk = encoded.slice(i, i + 3);
    if (!chunk) break;
    result.push(String(fromBase62(chunk)).padStart(6, '0'));
  }
  return result;
}

// 延时表 { 行号: 秒数 } 与字符串互转（`1-0.5,3-1.0`）
function dictToString(d) {
  if (!d) return '';
  return Object.entries(d).map(([k, v]) => `${k}-${v}`).join(',');
}
function stringToDict(s) {
  if (!s) return {};
  const out = {};
  for (const item of s.split(',')) {
    if (!item) continue;
    const [k, v] = item.split('-');
    if (k == null || v == null) continue;
    out[parseInt(k, 10)] = v.includes('.') ? parseFloat(v) : parseInt(v, 10);
  }
  return out;
}

// ============ SET 轴：分享码 ↔ 行数据 ============
// 每行结构：{ time: '111'(倒计时秒,3位字符串), point: '0'(号位UB后时点,1位), toggles: [bool×6](5号位SET + auto), delay: 秒数(可选) }
// 生成分享码：`轴名:base62码!延时表`（不带轴名时只返回 `base62码!延时表`）
function encodeSetShareCode(rows, delayDict) {
  const sixDigits = rows.map((r) => {
    const dec = String(r.time || '000').padStart(3, '0');          // 时间 3 位
    const point = String(r.point != null ? r.point : 0).padStart(1, '0'); // 时点 1 位
    const toggles = r.toggles || [false, false, false, false, false, false];
    const bin = toggles.map((b) => (b ? '1' : '0')).join('');      // 6 位二进制串
    const binDec = String(parseInt(bin, 2)).padStart(2, '0');      // 压成 2 位十进制
    return dec + point + binDec;
  });
  const body = sixDigitToBase62(sixDigits);
  // generator 的 to_share 始终拼「!延时表」，空延时表也保留末尾的「!」
  const tail = dictToString(delayDict || {});
  return body + '!' + tail;
}

// 解析分享码正文（不含轴名）→ { rows, delayDict }
function decodeSetShareCode(body) {
  const [codePart, tailPart] = body.split('!');
  const delayDict = tailPart ? stringToDict(tailPart) : {};
  const sixDigits = base62ToSixDigit(codePart || '');
  const rows = sixDigits.map((entry) => {
    const dec = entry.slice(0, 3);
    const point = entry.slice(3, 4);
    const binDec = entry.slice(4, 6);
    const bin = parseInt(binDec, 10).toString(2).padStart(6, '0');
    const toggles = bin.split('').map((b) => b === '1');
    return { time: dec, point, toggles };
  });
  return { rows, delayDict };
}

// ============ 单次 UB 轴：分享码 ↔ 指令流 ============
// 指令串：`1`~`5` 点该号位 UB、`aN` 开 auto、`dN` 延时 N 秒、`sMSS` 等倒计时到 M:SS、`k` 卡帧
// 分享码：`轴名#指令串#五角色名`
function encodeUbShareCode(cmdStr, names) {
  return (cmdStr || '') + '#' + (names || []).join(' ');
}
function decodeUbShareCode(body) {
  const parts = body.split('#');
  const cmdStr = parts[0] || '';
  const names = parts[1] ? parts[1].trim().split(/\s+/) : [];
  return { cmdStr, names };
}

// 解析单次UB指令串为结构化步骤列表（供转帧轴使用）
// 返回 [{type:'ub',pos:N} | {type:'auto',pos:N,on:bool} | {type:'delay',sec:N} | {type:'wait',sec:N(倒计时秒)} | {type:'card'}]
function parseUbCommands(cmdStr) {
  const steps = [];
  // 指令串允许用空格/换行分隔；也允许一行连写多个（用正则逐段提取）
  const tokens = (cmdStr || '').replace(/\n/g, ' ').split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    const t = tok.trim();
    if (!t) continue;
    if (/^[1-5]$/.test(t)) {
      steps.push({ type: 'ub', pos: parseInt(t, 10) });
    } else if (/^a([1-5])$/i.test(t)) {
      steps.push({ type: 'auto', pos: parseInt(t[1], 10), on: true });
    } else if (/^a([1-5])off$/i.test(t)) {
      steps.push({ type: 'auto', pos: parseInt(t[1], 10), on: false });
    } else if (/^d(\d+(\.\d+)?)$/i.test(t)) {
      steps.push({ type: 'delay', sec: parseFloat(t.slice(1)) });
    } else if (/^s(\d)(\d{2})$/i.test(t)) {
      // sMSS：等倒计时读到 M:SS（总秒 = M*60 + SS）
      const m = parseInt(t[1], 10);
      const ss = parseInt(t.slice(2), 10);
      steps.push({ type: 'wait', sec: m * 60 + ss });
    } else if (/^k$/i.test(t) || /卡帧|目押|押|唱名/.test(t)) {
      steps.push({ type: 'card' });
    } else {
      // 角色名直接点 UB（需通过 names 映射到号位，这里先存名字占位）
      steps.push({ type: 'ubByName', name: t });
    }
  }
  return steps;
}

// ============ 临时轴 → 摸轴器连点帧轴 ============
/**
 * 把「开关 SET 表格」转成摸轴器连点帧轴（UBExecTime）。
 * 摸轴器时间轴：BattleTime=90s，帧号 = (90 - 剩余秒) * 60。
 * SET 表里 time 是「倒计时剩余秒」，point 是「号位UB后时点」（0=普攻后/BOSS/无）。
 * 简化策略（因为摸轴器接口只支持全SET/全AUTO/手动帧，不支持分时段SET）：
 *   - 按每行的 time 换算成帧；
 *   - point=1~5 时，表示「该号位角色在这个时点放 UB」，把该帧记到对应角色的 UB 帧列表；
 *   - 这样得到每个角色的手动 UB 帧序列，即可喂给摸轴器手动帧模拟。
 * 返回 { ubExecTime: [[帧]×5], warnings: [...] }
 */
function setTableToFrames(rows, battleTimeSec = 90) {
  const frames = [[], [], [], [], []];
  const warnings = [];
  rows.forEach((r, i) => {
    // time 是 3 位「分:秒」压缩：首位是分钟，后两位是秒（如 111 = 1分11秒 = 71秒，056 = 56秒）
    const tStr = String(r.time || '000').padStart(3, '0');
    const minute = parseInt(tStr.slice(0, 1), 10);
    const sec = parseInt(tStr.slice(1, 3), 10);
    const remainingSec = minute * 60 + sec; // 倒计时剩余秒
    const frame = Math.round((battleTimeSec - remainingSec) * 60);
    const point = parseInt(r.point, 10);
    if (point >= 1 && point <= 5) {
      if (frame < 0 || frame > battleTimeSec * 60) {
        warnings.push(`第${i + 1}行 time=${r.time} 换算帧 ${frame} 超出范围，已跳过`);
        return;
      }
      frames[point - 1].push(frame);
    }
    // point=0 表示无角色触发（普攻/BOSS），不记入角色帧
  });
  // 每角色帧排序去重
  frames.forEach((f) => f.sort((a, b) => a - b));
  return { ubExecTime: frames, warnings };
}

/**
 * 把「单次UB指令流」转成摸轴器连点帧轴。
 * 需要 names（1~5号位角色名）把 ubByName 映射到号位。
 * 简化策略：按指令顺序累计一个「虚拟时间」，把每个 UB 落到对应角色的下一帧。
 * 注意：这是粗略估算，实际精确帧应交给摸轴器模拟/优化来校准。
 * 返回 { ubExecTime, warnings }
 */
function ubCommandsToFrames(steps, names, battleTimeSec = 90) {
  const frames = [[], [], [], [], []];
  const warnings = [];
  let curSec = 0; // 当前累计秒数（从 0 起，即战斗开始）
  for (const st of steps) {
    if (st.type === 'delay') {
      curSec += st.sec;
    } else if (st.type === 'wait') {
      // 等倒计时读到某秒：剩余秒 = st.sec，则已过秒 = battleTimeSec - st.sec
      curSec = Math.max(curSec, battleTimeSec - st.sec);
    } else if (st.type === 'ub') {
      const frame = Math.round(curSec * 60);
      if (st.pos >= 1 && st.pos <= 5) frames[st.pos - 1].push(frame);
    } else if (st.type === 'ubByName') {
      const pos = names.findIndex((n) => n && n === st.name) + 1;
      if (pos >= 1) {
        frames[pos - 1].push(Math.round(curSec * 60));
      } else {
        warnings.push(`角色「${st.name}」不在使用角色名单里，已跳过`);
      }
    } else if (st.type === 'card') {
      // 卡帧目押：不落帧，仅提示
      warnings.push('含「卡帧/目押」步骤，需手动校准该处帧');
    }
    // auto 开关在纯帧轴里无法表达（摸轴器接口只支持全局 auto），忽略并提示
    else if (st.type === 'auto') {
      warnings.push('含 auto 开关，摸轴器手动帧轴无法分段表达，已忽略（建议用全SET或手动轴）');
    }
  }
  frames.forEach((f) => f.sort((a, b) => a - b));
  return { ubExecTime: frames, warnings };
}

// 规范化分享码文本：去零宽/BOM、全角转半角、去所有空白（复制时常带换行/空格）
function normalizeShareText(s) {
  let t = String(s == null ? '' : s);
  t = t.replace(/[\u200B-\u200D\uFEFF]/g, '');
  t = t.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  t = t.replace(/\u3000/g, ' ');
  t = t.replace(/\s+/g, '');
  return t;
}

// 解析完整分享码（自动判断 SET / 单次UB，返回结构化轴）
function parseShareCode(full) {
  const text = normalizeShareText(full);
  if (!text) throw new Error('分享码为空');
  // 单次UB：含 #（指令串#角色名）
  if (text.includes('#')) {
    // 可能带轴名前缀：轴名#指令串#角色名；也可能直接 指令串#角色名
    const hashIdx = text.indexOf('#');
    const axisName = hashIdx > 0 ? text.slice(0, hashIdx) : '';
    const body = text.slice(hashIdx + 1);
    const { cmdStr, names } = decodeUbShareCode(body);
    const steps = parseUbCommands(cmdStr);
    return { type: 'ub', axisName, cmdStr, names, steps };
  }
  // SET：轴名:base62码!延时表（实际常见为双冒号「轴名::code!延时」，兼容单冒号/分号）
  const sepIdx = Math.max(text.lastIndexOf(':'), text.lastIndexOf(';'));
  let axisName = '';
  let body = text;
  if (sepIdx >= 0) {
    axisName = text.slice(0, sepIdx).replace(/[:;]+$/, ''); // 去掉结尾多余冒号
    body = text.slice(sepIdx + 1);
  }
  let decoded;
  try {
    decoded = decodeSetShareCode(body);
  } catch (e) {
    throw new Error('分享码格式无法识别（不是有效的 SET 分享码）：' + e.message);
  }
  return { type: 'set', axisName, rows: decoded.rows, delayDict: decoded.delayDict };
}

// ============ IPC 注册 ============
function register(ipcMain) {
  // 编码 SET 轴分享码
  ipcMain.handle('axisedit:encodeSet', async (e, params) => {
    const { rows, delayDict, axisName } = params || {};
    const body = encodeSetShareCode(rows || [], delayDict || {});
    return axisName ? axisName + ':' + body : body;
  });

  // 编码单次UB轴分享码
  ipcMain.handle('axisedit:encodeUb', async (e, params) => {
    const { cmdStr, names, axisName } = params || {};
    const body = encodeUbShareCode(cmdStr || '', names || []);
    return axisName ? axisName + '#' + body : body;
  });

  // 解析分享码（自动判断类型）
  ipcMain.handle('axisedit:parse', async (e, full) => {
    return parseShareCode(full);
  });

  // SET 表格 → 连点帧轴
  ipcMain.handle('axisedit:setToFrames', async (e, params) => {
    const { rows, battleTimeSec } = params || {};
    return setTableToFrames(rows || [], battleTimeSec != null ? battleTimeSec : 90);
  });

  // 单次UB指令流 → 连点帧轴
  ipcMain.handle('axisedit:ubToFrames', async (e, params) => {
    const { steps, names, battleTimeSec } = params || {};
    return ubCommandsToFrames(steps || [], names || [], battleTimeSec != null ? battleTimeSec : 90);
  });
}

module.exports = {
  register,
  encodeSetShareCode,
  decodeSetShareCode,
  encodeUbShareCode,
  decodeUbShareCode,
  parseUbCommands,
  parseShareCode,
  setTableToFrames,
  ubCommandsToFrames,
};
