/**
 * cycle-search.js —— 循环搜索（增删 UB / 调帧 / 换位尝试）
 *
 * 思路（对应 PcrTimelineTester 的 cycle 模式的核心，用 JS 重新实现）：
 *   每一层：对当前最优的若干条轴，生成一批候选改动 → 一次性批量模拟 → 挑出有提升的
 *   → 进入下一层，直到没有提升或达到层数/候选预算上限。
 *
 * 候选操作：
 *   - 调帧：把某一发 UB 前/后平移 delta（粗调 ±delta、细调 ±delta/4）
 *   - 删刀：删掉某一发 UB（该角色仍至少保留 1 发）
 *   - 插刀：在该角色 UB 间隔最大的空档中间插一发（用于发现"还能多塞一刀"）
 *
 * 所有候选都先做合法性校验（同角色内严格递增、1~5399、不越界），
 * 批量模拟时用 NeedOnceResult=true 拿 battleResult/battleFrames 判暴毙。
 *
 * 纯逻辑导出 cycleSearch，便于单测；IPC handler 在 register() 里。
 */

const FULL_FRAMES = 5399;

function isDeadLike(r) {
  if (!r) return true;
  if (r.success === false) return true;
  const br = r.battleResult;
  const bf = r.battleFrames;
  if (br != null && br !== 2) return true;
  if (bf != null && bf < FULL_FRAMES) return true;
  return false;
}

function clone5(rows) {
  return (rows || []).map((r) => (r || []).map((x) => Number(x)));
}

/**
 * 在 5 行帧轴上应用一条 op（返回新轴；非法返回 null）。
 * op: {type:'shift', charIndex, pos, delta} | {type:'delete', charIndex, pos} | {type:'insert', charIndex, frame}
 */
function applyOp(ub5, op) {
  const rows = clone5(ub5);
  if (!op) return null;
  const i = Number(op.charIndex);
  if (!Number.isInteger(i) || i < 0 || i >= 5) return null;
  const cur = rows[i];
  if (op.type === 'shift') {
    const p = Number(op.pos);
    const d = Number(op.delta);
    if (!Number.isInteger(p) || p < 0 || p >= cur.length) return null;
    if (!Number.isInteger(d) || d === 0 || Math.abs(d) > 300) return null;
    cur[p] = Math.round(cur[p] + d);
  } else if (op.type === 'delete') {
    const p = Number(op.pos);
    if (!Number.isInteger(p) || p < 0 || p >= cur.length) return null;
    if (cur.length <= 1) return null;
    cur.splice(p, 1);
  } else if (op.type === 'insert') {
    const f = Math.round(Number(op.frame));
    if (!Number.isFinite(f) || f < 1 || f > FULL_FRAMES) return null;
    let idx = cur.findIndex((x) => x > f);
    if (idx < 0) idx = cur.length;
    if (idx > 0 && f <= cur[idx - 1] + 1) return null;
    if (idx < cur.length && f >= cur[idx] - 1) return null;
    cur.splice(idx, 0, f);
  } else {
    return null;
  }
  // 合法性：单调递增、范围内、非空
  if (!cur.length) return null;
  for (let p = 0; p < cur.length; p++) {
    if (cur[p] < 1 || cur[p] > FULL_FRAMES) return null;
    if (p > 0 && cur[p] <= cur[p - 1]) return null;
  }
  return rows;
}

/**
 * 生成一层候选（ops + 结果轴），去重、限量。
 * @param {Array<Array<number>>} ub5
 * @param {number} delta 搜索幅度（帧）
 * @param {number} maxCandidates 该层候选上限
 */
function generateCandidates(ub5, delta, maxCandidates) {
  const out = [];
  const seen = new Set();
  const push = (ops, tag) => {
    const ub = ops.length === 1 ? applyOp(ub5, ops[0]) : null;
    if (!ub) return;
    const key = JSON.stringify(ub);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ops, ub, tag });
  };
  const D = Math.max(1, Math.round(Number(delta) || 60));
  const offs = [D];
  if (D >= 8) offs.push(Math.max(1, Math.round(D / 4)));

  // 1) 调帧（粗调 + 细调，前后两个方向）
  for (let i = 0; i < 5; i++) {
    for (let p = 0; p < ub5[i].length; p++) {
      for (const d of offs) {
        push([{ type: 'shift', charIndex: i, pos: p, delta: d }], '调帧');
        push([{ type: 'shift', charIndex: i, pos: p, delta: -d }], '调帧');
      }
    }
  }
  // 2) 删刀（每角色至少留 1 发）
  for (let i = 0; i < 5; i++) {
    if (ub5[i].length <= 1) continue;
    for (let p = 0; p < ub5[i].length; p++) push([{ type: 'delete', charIndex: i, pos: p }], '删刀');
  }
  // 3) 插刀：每角色只试"最大空档的中间"这一处
  for (let i = 0; i < 5; i++) {
    const arr = ub5[i];
    if (!arr.length) continue;
    let bestGap = -1, a = 0, b = FULL_FRAMES + 1;
    for (let k = 0; k <= arr.length; k++) {
      const left = k === 0 ? 0 : arr[k - 1];
      const right = k === arr.length ? FULL_FRAMES + 1 : arr[k];
      const gap = right - left;
      if (gap > bestGap) { bestGap = gap; a = left; b = right; }
    }
    if (bestGap >= 40) push([{ type: 'insert', charIndex: i, frame: Math.round((a + b) / 2) }], '插刀');
  }

  const limit = Math.max(10, Number(maxCandidates) || 100);
  return out.slice(0, limit);
}

// 把 op 描述成可读文字
function describeOp(op, names) {
  const nm = (names || [])[op.charIndex] || ('P' + (op.charIndex + 1));
  if (op.type === 'shift') return `调帧 ${nm}#${op.pos + 1} ${op.delta > 0 ? '+' : ''}${op.delta}帧`;
  if (op.type === 'delete') return `删刀 ${nm}#${op.pos + 1}`;
  if (op.type === 'insert') return `插刀 ${nm} @${op.frame}`;
  return '?';
}

/**
 * 循环搜索主流程。
 * @param {object} opts
 *   { batchSimulateFn, buildRequest, ubExec, names, layers=3, beamWidth=1, delta=60,
 *     maxCandidates=100, shouldStop, onProgress }
 * @returns {Promise<object>} { baseDamage, bestDamage, gain, bestUbExec, steps, layersDone, cancelled, dead, error? }
 */
async function cycleSearch(opts) {
  const {
    batchSimulateFn, buildRequest, ubExec, names, layers, beamWidth, delta,
    maxCandidates, shouldStop, onProgress,
  } = opts || {};
  const onProg = onProgress || (() => {});
  const stop = shouldStop || (() => false);
  const nm = (names || []).slice(0, 5);
  const maxLayers = Math.max(1, Number(layers) || 3);
  const beam = Math.max(1, Number(beamWidth) || 1);

  const ub0 = clone5((ubExec || []).slice(0, 5));
  const bossRow = (ubExec && ubExec[5]) ? ubExec[5].map((x) => Number(x)) : [];
  const fullUb = (u5) => u5.concat([bossRow]);

  const evalBatch = async (ubList) => {
    if (!ubList.length) return [];
    const reqs = ubList.map((u) => {
      const r = buildRequest(fullUb(u));
      r.NeedOnceResult = true;
      return r;
    });
    let arr;
    try {
      arr = await batchSimulateFn(reqs);
    } catch (e) {
      onProg('[循环搜索] 批量模拟失败: ' + e.message);
      return ubList.map(() => ({ damage: 0, dead: true }));
    }
    return (arr || []).map((r) => ({
      damage: Number(r && r.totalDamage) || 0,
      dead: isDeadLike(r),
    }));
  };

  // 基线
  const baseEval = (await evalBatch([ub0]))[0];
  const baseDamage = baseEval.damage;
  if (baseEval.dead) {
    return {
      baseDamage, bestDamage: baseDamage, gain: 0, bestUbExec: fullUb(ub0),
      steps: [], layersDone: 0, cancelled: false, dead: true,
      error: '当前轴暴毙/未打满，无法作为搜索起点',
    };
  }
  onProg(`[循环搜索] 基线: ${(baseDamage / 1e4).toFixed(1)}w（${nm.join('/')}）`);

  let states = [{ ub: ub0, damage: baseDamage, steps: [] }];
  let bestEver = { ub: ub0, damage: baseDamage, steps: [] };
  let layersDone = 0;
  let cancelled = false;

  for (let layer = 1; layer <= maxLayers; layer++) {
    if (stop()) { cancelled = true; break; }
    layersDone = layer;

    // 生成候选（每个 beam 状态分别生成，汇总）
    const cands = [];
    for (const st of states) {
      const list = generateCandidates(st.ub, delta, maxCandidates);
      for (const c of list) cands.push({ parent: st, ...c });
    }
    if (!cands.length) { onProg('[循环搜索] 无可用候选，结束'); break; }
    onProg(`[循环搜索] 第 ${layer}/${maxLayers} 层：评估 ${cands.length} 个候选（调帧/删刀/插刀）...`);

    const evals = await evalBatch(cands.map((c) => c.ub));

    const improved = [];
    for (let i = 0; i < cands.length; i++) {
      const e = evals[i];
      const c = cands[i];
      if (e.dead) continue;
      if (e.damage > c.parent.damage) {
        improved.push({
          ub: c.ub, damage: e.damage,
          steps: [...c.parent.steps, { layer, tag: c.tag, desc: describeOp(c.ops[0], nm), damage: e.damage }],
        });
      }
    }
    onProg(`[循环搜索] 第 ${layer} 层：有提升 ${improved.length} 个`);
    if (!improved.length) { onProg('[循环搜索] 本层无提升，收敛'); break; }

    // 去重 + 排序
    const map = new Map();
    for (const e of improved) { const k = JSON.stringify(e.ub); if (!map.has(k) || map.get(k).damage < e.damage) map.set(k, e); }
    const sorted = [...map.values()].sort((a, b) => b.damage - a.damage);

    // 打印本层最佳 3 个
    for (const s of sorted.slice(0, 3)) {
      const last = s.steps[s.steps.length - 1];
      onProg(`  ↑ ${last.desc} → ${(s.damage / 1e4).toFixed(1)}w`);
    }
    if (sorted[0].damage > bestEver.damage) bestEver = sorted[0];
    states = sorted.slice(0, beam);
  }

  return {
    baseDamage,
    bestDamage: bestEver.damage,
    gain: bestEver.damage - baseDamage,
    bestUbExec: fullUb(bestEver.ub),
    steps: bestEver.steps,
    layersDone,
    cancelled,
    dead: false,
  };
}

/**
 * 注册 IPC：optimize:cycle（循环搜索）
 * 复用 optimize.js 的取消标志（taskId），可被「停止优化」中断并返回当前最优。
 */
function register(ipcMain) {
  const { callSimulateBatch } = require('./mzq');
  const { makeShouldStop } = require('./optimize');

  ipcMain.handle('optimize:cycle', async (e, params) => {
    const { request, ubExec, names, layers, beamWidth, delta, maxCandidates, taskId } = params || {};
    if (!request || !Array.isArray(ubExec)) {
      throw new Error('缺少 request 或 ubExec 参数');
    }
    const send = (msg) => { try { e.sender.send('optimize:progress', msg); } catch (_) {} };
    const shouldStop = typeof makeShouldStop === 'function' ? makeShouldStop(taskId) : (() => false);
    const buildRequest = (ubList) => {
      const req = JSON.parse(JSON.stringify(request));
      req.UBExecTimeList = ubList.map((r) => r.map((x) => Number(x)));
      return req;
    };
    return await cycleSearch({
      batchSimulateFn: callSimulateBatch,
      buildRequest,
      ubExec,
      names,
      layers: layers != null ? layers : 3,
      beamWidth: beamWidth != null ? beamWidth : 1,
      delta: delta != null ? delta : 60,
      maxCandidates: maxCandidates != null ? maxCandidates : 100,
      shouldStop,
      onProgress: send,
    });
  });
}

module.exports = { register, cycleSearch, generateCandidates, applyOp, isDeadLike, describeOp };
