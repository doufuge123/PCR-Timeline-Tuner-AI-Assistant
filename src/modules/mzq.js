/**
 * mzq.js —— 摸轴器连接模块
 *
 * 职责：
 *   1. 启动摸轴器主程序 PCRGuildCalculator.exe（可选）
 *   2. 启动 8080 模拟服务 PCRCalculatorServer.exe
 *   3. 调用 /simulate 接口，解析伤害/刀数/UBTime
 *
 * 二次开发说明：
 *   - 要新增「读取存档」「导入轴文件到摸轴器」等功能，直接在本文件加 IPC handler。
 *   - 摸轴器路径默认用 state.mzqPath，用户可在界面设置。
 */

const { spawn, execFile } = require('child_process');
const path = require('path');
const os = require('os');
const http = require('http');
const fs = require('fs');

// 默认摸轴器目录（可改，见 README）
const DEFAULT_MZQ_DIR = require('path').join(require('os').homedir(), 'Desktop', '软件', 'PCRCalculator-2.11.1-win-x64', '2.11.1');
const MZQ_EXE = 'PCRGuildCalculator.exe';
const SERVER_EXE = 'PCRCalculatorServer.exe';

// 规范化用户填写的目录：去首尾空白/引号（资源管理器“复制文件地址”会带双引号）、
// 若误填了 xxx.exe 或 ...\server 则自动取到正确的摸轴器根目录。
function normalizeMzqDir(p) {
  let s = String(p == null ? '' : p).trim();
  if (!s) return '';
  s = s.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
  if (/\.exe$/i.test(s)) s = path.dirname(s);
  if (/[\\/]server[\\/]*$/i.test(s)) s = path.dirname(s.replace(/[\\/]+$/, ''));
  return s;
}

// 安全 spawn：spawn 找不到文件时是异步抛 'error' 事件（不 catch 会变成主进程未捕获异常弹窗）
function spawnSafe(bin, args, opts) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, opts);
    } catch (err) {
      resolve({ ok: false, error: err });
      return;
    }
    let settled = false;
    child.once('error', (err) => {
      if (!settled) { settled = true; resolve({ ok: false, error: err, child }); }
    });
    child.once('spawn', () => {
      if (!settled) { settled = true; resolve({ ok: true, child }); }
    });
  });
}

function register(ipcMain, state) {
  // 设置摸轴器路径（顺手规范化）
  ipcMain.handle('mzq:setPath', (e, p) => { state.mzqPath = normalizeMzqDir(p); return true; });

  // 启动摸轴器主程序 + 8080 服务
  ipcMain.handle('mzq:start', async (e, exePath) => {
    const dir = normalizeMzqDir(exePath || state.mzqPath || DEFAULT_MZQ_DIR);
    state.mzqPath = dir;
    const result = { ok: true, messages: [] };

    // 目录与文件存在性检查（给明确提示，不再抛 ENOENT 崩主进程）
    if (!dir) {
      return { ok: false, messages: ['摸轴器目录为空：请填写摸轴器根目录（含 server 文件夹的那一层）'] };
    }
    let dirOk = false;
    try { dirOk = fs.existsSync(dir) && fs.statSync(dir).isDirectory(); } catch (_) {}
    if (!dirOk) {
      return {
        ok: false,
        messages: ['摸轴器目录不存在：' + dir + '\n请填写摸轴器根目录（例如 ...\\PCRCalculator-2.11.1-win-x64\\2.11.1）'],
      };
    }

    // 启动 8080 模拟服务
    const serverPath = path.join(dir, 'server', SERVER_EXE);
    let serverStarted = false;
    if (!fs.existsSync(serverPath)) {
      result.messages.push('找不到模拟服务程序: ' + serverPath + '\n（请确认目录下存在 server\\' + SERVER_EXE + '）');
    } else {
      const s = await spawnSafe(serverPath, ['--server', '--port', '8080', '--host', 'localhost'], { detached: false, stdio: 'ignore' });
      if (s.ok) {
        state.serverProcess = s.child;
        serverStarted = true;
        result.messages.push('模拟服务已启动 (8080)');
      } else {
        result.messages.push('模拟服务启动失败: ' + (s.error && s.error.message || '未知错误'));
      }
    }

    // 启动摸轴器主程序（GUI）
    const mzqExe = path.join(dir, MZQ_EXE);
    let guiStarted = false;
    if (!fs.existsSync(mzqExe)) {
      result.messages.push('找不到摸轴器主程序: ' + mzqExe + '\n（请确认目录下存在 ' + MZQ_EXE + '）');
    } else {
      const g = await spawnSafe(mzqExe, [], { detached: true, stdio: 'ignore' });
      if (g.ok) {
        state.mzqProcess = g.child;
        try { state.mzqProcess.unref(); } catch (_) {}
        guiStarted = true;
        result.messages.push('摸轴器主程序已启动');
      } else {
        result.messages.push('摸轴器主程序启动失败: ' + (g.error && g.error.message || '未知错误'));
      }
    }

    // 两个都没起来 = 失败（方便前端不要误显示“已连接”）
    result.ok = serverStarted || guiStarted;
    result.dir = dir;
    return result;
  });

  // 停止摸轴器
  ipcMain.handle('mzq:stop', async () => {
    try { if (state.serverProcess) state.serverProcess.kill(); } catch (e) {}
    try { if (state.mzqProcess) state.mzqProcess.kill(); } catch (e) {}
    state.serverProcess = null;
    state.mzqProcess = null;
    return { ok: true };
  });

  // 调用 /simulate 接口
  ipcMain.handle('mzq:simulate', async (e, payload) => {
    return callSimulate(payload);
  });

  // 调用 /simulate 并请求逐帧事件详情（用于 5400 帧 AI 分析 / 循环搜索）
  ipcMain.handle('mzq:simulateTrace', async (e, payload) => {
    return callSimulateTrace(payload);
  });
}

/**
 * 调用摸轴器 8080 模拟服务。
 * @param {object|Array} payload 单请求对象 或 请求数组（BattleSimulationRequest[]）
 * @returns {Promise<object>} 解析后的结果（取第一个请求的字段，便于单场场景使用）
 */
function callSimulate(payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(Array.isArray(payload) ? payload : [payload]);
    const req = http.request({
      host: '127.0.0.1',
      port: 8080,
      path: '/simulate',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 120000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const arr = JSON.parse(data);
          const first = arr[0] || {};
          // 提取关键字段，方便前端展示
          resolve({
            success: first.Success,
            message: first.Message,
            totalDamage: first.Stats ? first.Stats.TotalDamage : null,
            ubTime: first.Stats ? first.Stats.UBTime : null,
            playerDamageList: first.Stats ? first.Stats.PlayerDamageList : null,
            backTime: first.OnceResult ? first.OnceResult.backTime : null,
            fitness: first.OptimizationFitness != null ? first.OptimizationFitness : null,
            raw: first,
          });
        } catch (err) {
          reject(new Error('解析模拟结果失败: ' + err.message + ' | 原始: ' + data.slice(0, 200)));
        }
      });
    });
    req.on('error', (err) => reject(new Error('无法连接摸轴器模拟服务(8080)，请先启动服务: ' + err.message)));
    req.on('timeout', () => { req.destroy(); reject(new Error('模拟超时')); });
    req.write(body);
    req.end();
  });
}

/**
 * 调用摸轴器 8080 模拟服务，返回「完整的结果数组」（与输入顺序一一对应）。
 * 用于批量模拟 / 五种子均值评分：一次提交多个请求，服务端排队处理，按输入顺序返回。
 * @param {Array} payload 请求数组（BattleSimulationRequest[]）
 * @returns {Promise<Array<object>>} 完整解析后的结果数组
 */
function callSimulateBatch(payload) {
  const list = Array.isArray(payload) ? payload : [payload];
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(list);
    const req = http.request({
      host: '127.0.0.1',
      port: 8080,
      path: '/simulate',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 300000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const arr = JSON.parse(data);
          if (!Array.isArray(arr) || arr.length !== list.length) {
            reject(new Error('模拟返回数量与请求不符: 请求' + list.length + ' 返回' + (arr && arr.length)));
            return;
          }
          resolve(arr.map((first) => ({
            success: first.Success,
            message: first.Message,
            totalDamage: first.Stats ? first.Stats.TotalDamage : null,
            ubTime: first.Stats ? first.Stats.UBTime : null,
            playerDamageList: first.Stats ? first.Stats.PlayerDamageList : null,
            backTime: first.OnceResult ? first.OnceResult.backTime : null,
            currentDamage: first.OnceResult ? first.OnceResult.currentDamage : null,
            battleResult: first.OnceResult ? first.OnceResult.BattleResult : null,
            battleFrames: first.BattleFrames != null ? first.BattleFrames : null,
            result: first.Result != null ? first.Result : null,
            fitness: first.OptimizationFitness != null ? first.OptimizationFitness : null,
            currentSeed: first.CurrentSeed,
            raw: first,
          })));
        } catch (err) {
          reject(new Error('解析模拟结果失败: ' + err.message + ' | 原始: ' + data.slice(0, 200)));
        }
      });
    });
    req.on('error', (err) => reject(new Error('无法连接摸轴器模拟服务(8080)，请先启动服务: ' + err.message)));
    req.on('timeout', () => { req.destroy(); reject(new Error('模拟超时')); });
    req.write(body);
    req.end();
  });
}

/**
 * 摸轴器逐帧事件字段（CalcStats 位掩码，与 PcrTimelineTester 的 Trace 一致）：
 *   1   = Core          (TotalDamage)
 *   2   = UBTime
 *   4   = TP 变化事件   (TpChangeEvents)
 *   16  = 命中/伤害事件 (HitTraceEvents)
 *   32  = 增减益事件    (BuffDebuffEvents)
 *   64  = 技能执行事件  (SkillExecEvents)
 *   256 = 动作进度      (ActionProgress)
 * 合计 = 1|2|4|16|32|64|256 = 381
 */
const TRACE_CALC_STATS = 1 | 2 | 4 | 16 | 32 | 64 | 256; // 381

/**
 * 调用摸轴器 8080 模拟服务，并请求逐帧事件详情。
 * 在请求里追加 CalcStats=381 与 ActionProgressFrames（每 30 帧采样一次动作进度），
 * 回包额外解析 TpChangeEvents / HitTraceEvents / BuffDebuffEvents / SkillExecEvents / ActionProgress。
 *
 * @param {object|Array} payload 单请求对象 或 请求数组
 * @param {number} [duration=90] 战斗秒数，用于生成 ActionProgressFrames
 * @returns {Promise<object|Array>} 解析后的结果（含逐帧事件字段），单请求返回对象，数组返回数组
 */
function callSimulateTrace(payload, duration = 90) {
  const list = Array.isArray(payload) ? payload : [payload];
  const actionFrames = [];
  for (let f = 30; f < duration * 60; f += 30) actionFrames.push(f);
  for (const req of list) {
    req.CalcStats = TRACE_CALC_STATS;
    req.ActionProgressFrames = actionFrames;
  }
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(list);
    const req = http.request({
      host: '127.0.0.1',
      port: 8080,
      path: '/simulate',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 300000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const arr = JSON.parse(data);
          if (!Array.isArray(arr) || arr.length !== list.length) {
            reject(new Error('模拟返回数量与请求不符: 请求' + list.length + ' 返回' + (arr && arr.length)));
            return;
          }
          const parsed = arr.map((first) => {
            const stats = first.Stats || {};
            return {
              success: first.Success,
              message: first.Message,
              totalDamage: stats.TotalDamage != null ? stats.TotalDamage : null,
              ubTime: stats.UBTime || null,
              playerDamageList: stats.PlayerDamageList || null,
              // 逐帧事件流（5400 帧分析的原料）
              tpChangeEvents: stats.TpChangeEvents || null,
              hitTraceEvents: stats.HitTraceEvents || null,
              buffDebuffEvents: stats.BuffDebuffEvents || null,
              skillExecEvents: stats.SkillExecEvents || null,
              actionProgress: stats.ActionProgress || null,
              battleResult: first.OnceResult ? first.OnceResult.BattleResult : null,
              battleFrames: first.BattleFrames != null ? first.BattleFrames : null,
              backTime: first.OnceResult ? first.OnceResult.backTime : null,
              currentDamage: first.OnceResult ? first.OnceResult.currentDamage : null,
              result: first.Result != null ? first.Result : null,
              raw: first,
            };
          });
          resolve(Array.isArray(payload) ? parsed : parsed[0]);
        } catch (err) {
          reject(new Error('解析模拟结果失败: ' + err.message + ' | 原始: ' + data.slice(0, 200)));
        }
      });
    });
    req.on('error', (err) => reject(new Error('无法连接摸轴器模拟服务(8080)，请先启动服务: ' + err.message)));
    req.on('timeout', () => { req.destroy(); reject(new Error('模拟超时')); });
    req.write(body);
    req.end();
  });
}

module.exports = { register, callSimulate, callSimulateBatch, callSimulateTrace };
