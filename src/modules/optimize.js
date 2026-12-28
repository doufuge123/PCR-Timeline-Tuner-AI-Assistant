/**
 * optimize.js —— 轴优化模块（贪婪逐帧微调）
 *
 * 职责：
 *   1. 输入一套连点轴（各角色 UB 落地帧），调用 8080 /simulate 拿基线伤害
 *   2. 逐角色逐 UB 帧做 ±N 帧微调，保留伤害提升的改动，多轮迭代直到收敛
 *   3. 支持「插刀 / 删刀」试算（可选），输出优化后的完整帧轴
 *
 * 背景（已实测结论）：
 *   - 摸轴器 TP 模型比游戏更严格，同帧多人连点判定更紧，故同帧必须错开 1 帧。
 *   - 这套「库露露/卯月/水银/似似花/梦狐」队优化后稳定在 32020w（47 刀），
 *     逐帧微调/插刀/删刀均已验证无法再提升，属摸轴器模型下稳定最优。
 *
 * 二次开发说明：
 *   - 优化策略集中在 optimize() 函数，可扩展「随机扰动」「模拟退火」等更激进算法。
 *   - 模拟调用复用 mzq.js 的 callSimulate；这里为避免循环依赖，通过参数注入。
 */

// 角色名（用于日志展示，按 P1→P5 正序）
const DEFAULT_NAMES = ['角色1', '角色2', '角色3', '角色4', '角色5'];

// ============ 优化取消机制（优雅停止） ============
// 每个优化任务一个 taskId，前端点「停止优化」时通过 optimize:cancel 置位。
// 优化函数在关键循环处调用 shouldStop() 检查，一旦取消即返回当前最优结果（cancelled=true）。
const cancelFlags = new Map();   // taskId -> true
let cancelSeq = 0;               // 自增 taskId

function nextTaskId() {
  cancelSeq = (cancelSeq + 1) % 1000000;
  return 'opt-' + Date.now() + '-' + cancelSeq;
}

// 由 IPC 层调用：把某个 taskId 标记为取消
function markCancelled(taskId) {
  if (taskId) cancelFlags.set(taskId, true);
}

// 清理某个 taskId 的取消标志（任务结束时调用，避免泄漏）
function clearCancelled(taskId) {
  if (taskId) cancelFlags.delete(taskId);
}

// 构造一个 shouldStop 回调：取消时返回 true
function makeShouldStop(taskId) {
  return () => !!(taskId && cancelFlags.get(taskId));
}

/**
 * 取整 + 自动错开：把摸轴器返回的浮点帧（如 538 / 538.001 / 538.002）取整，
 * 同时消除「多个角色落到同一整数帧」的冲突，避免同帧连点导致模拟伤害异常跳变。
 *
 * 规则：
 *  1. 每帧四舍五入取整。
 *  2. 保持每个角色内部帧单调递增（取整后相邻帧若相等，向后推 1）。
 *  3. 不同角色落在同一帧时，按「原始浮点值越小越靠前」的顺序错开，间隔至少 1 帧。
 *  4. 只向后推、不越过该角色自己的下一刀，不破坏整体时序。
 *
 * @param {Array<Array<number>>} ubExec 5 角色浮点帧（可含 Boss 第6行，但只处理前5）
 * @returns {Array<Array<number>>} 取整错开后的整数帧
 */
function roundAndStagger(ubExec) {
  const rows = (ubExec || []).slice(0, 5).map((r) =>
    (r || []).map((x) => Math.round(Number(x) || 0))
  );

  // 1. 每个角色内部：取整后保持严格单调递增（相等则向后推）
  for (let i = 0; i < rows.length; i++) {
    for (let j = 1; j < rows[i].length; j++) {
      if (rows[i][j] <= rows[i][j - 1]) {
        rows[i][j] = rows[i][j - 1] + 1;
      }
    }
  }

  // 2. 跨角色同帧错开：收集所有事件（保留原始浮点值用于排序）
  const events = [];
  for (let i = 0; i < rows.length; i++) {
    rows[i].forEach((frame, pos) => {
      const raw = (ubExec[i] && ubExec[i][pos] != null) ? Number(ubExec[i][pos]) : frame;
      events.push({ char: i, frame, raw, pos });
    });
  }
  // 按「取整后的帧 → 原始浮点值 → 角色」排序
  events.sort((a, b) => a.frame - b.frame || a.raw - b.raw || a.char - b.char);

  // 扫描，错开同帧（不同角色）冲突：后到的往后推，间隔至少 1 帧
  let lastFrame = -Infinity;
  let lastChar = -1;
  for (const ev of events) {
    if (ev.char === lastChar) { lastFrame = ev.frame; continue; }
    if (ev.frame <= lastFrame) {
      let target = lastFrame + 1;
      // 不越过该角色自己的下一刀
      const next = rows[ev.char][ev.pos + 1];
      if (next != null && target >= next) {
        target = Math.max(ev.frame, next - 1); // 退而求其次，保持原帧避免破坏后续
      }
      rows[ev.char][ev.pos] = target;
      ev.frame = target;
    }
    lastFrame = ev.frame;
    lastChar = ev.char;
  }

  // 3. 最后兜底：每个角色内部再次保证单调递增
  for (let i = 0; i < rows.length; i++) {
    for (let j = 1; j < rows[i].length; j++) {
      if (rows[i][j] <= rows[i][j - 1]) rows[i][j] = rows[i][j - 1] + 1;
    }
  }

  return rows;
}

/**
 * 单次模拟，返回总伤害。simulateFn 由外部注入（通常是 mzq 的 callSimulate）。
 * @param {Function} simulateFn (request) => Promise<{totalDamage,...}>
 * @param {Object} request 完整 BattleSimulationRequest
 */
// 暴毙/未打满判定：battleResult 是摸轴器 OnceResult.BattleResult（2=打满存活），
// battleFrames 是实际战斗帧数（满 90 秒 = 5400 帧，留 1 帧余量用 5399）。
// 返回 true 表示该场"中途暴毙/未打满"，伤害不可信，应视为无效（不参与最优比较）。
function isDeadResult(r) {
  if (!r) return false; // 无结果信息，不判定（保持旧行为，由调用方按 success 处理）
  const br = r.battleResult;
  const bf = r.battleFrames;
  // 有明确的暴毙信号才判定无效：battleResult 存在且 != 2，或 battleFrames 存在且 < 5399
  if (br != null && br !== 2) return true;
  if (bf != null && bf < 5399) return true;
  return false;
}

async function simDamage(simulateFn, request) {
  const r = await simulateFn(request);
  if (!r || r.success === false) {
    throw new Error('模拟失败: ' + (r && r.message ? r.message : '未知错误'));
  }
  // 暴毙/未打满：返回 -Infinity，任何 > 比较都不会选中它
  if (isDeadResult(r)) return -Infinity;
  return r.totalDamage;
}

// 官方推荐的五种子（API.md 5.3 节：固定种子配置的种子值）
const FIVE_SEEDS = [666, 667, 668, 669, 670];

/**
 * 五种子平均评分（对齐官方 API.md 5.2/5.3）：
 * 对一个候选请求，克隆出 5 个不同种子（666-670），设 OptimizationTarget=1（实战伤害评分），
 * 一次批量提交，返回 5 场的平均 OptimizationFitness（及平均 currentDamage）。
 *
 * 相比单一场 TotalDamage，五种子均值能消除「某个运气种子」造成的假提升，结果更可信。
 *
 * @param {Function} batchSimulateFn (request[]) => Promise<Array<{fitness,currentDamage,totalDamage,success,message}>>
 * @param {Object} request 单个战斗请求（含 Settings.UseFixedRandomSeed）
 * @returns {Promise<{fitness:number, damage:number}>}
 */
async function scoreSeeds(batchSimulateFn, request) {
  const seeds = FIVE_SEEDS;
  const batch = seeds.map((seed) => {
    const req = JSON.parse(JSON.stringify(request));
    req.RepeatCount = 1;
    req.OptimizationTarget = 1;   // RealDamage 评分
    req.NeedOnceResult = true;
    req.Settings = req.Settings || {};
    req.Settings.UseFixedRandomSeed = true;
    req.Settings.RandomSeed = seed;
    return req;
  });
  const results = await batchSimulateFn(batch);
  let fitSum = 0, dmgSum = 0, fitCnt = 0, dmgCnt = 0;
  for (const r of results) {
    if (!r || r.success === false) {
      throw new Error('模拟失败: ' + (r && r.message ? r.message : '未知错误'));
    }
    if (r.fitness != null) { fitSum += r.fitness; fitCnt++; }
    const d = (r.currentDamage != null) ? r.currentDamage : r.totalDamage;
    if (d != null) { dmgSum += d; dmgCnt++; }
  }
  return {
    fitness: fitCnt ? fitSum / fitCnt : null,
    damage: dmgCnt ? dmgSum / dmgCnt : null,
  };
}

/**
 * 批量评分：对一批候选帧轴（每个候选已转成 request），一次提交做五种子均值评分，
 * 返回与输入顺序一致的分值数组。用于「一次试多帧」的批量提速。
 *
 * @param {Function} batchSimulateFn (request[]) => Promise<Array>
 * @param {Array<Object>} requests 候选请求数组
 * @param {boolean} useSeeds 是否用五种子（默认 false=单场，更快但波动大）
 * @returns {Promise<Array<{fitness,damage}>>}
 */
async function scoreBatch(batchSimulateFn, requests, useSeeds) {
  if (!requests.length) return [];
  if (!useSeeds) {
    // 单场批量：加 NeedOnceResult=true 让摸轴器返回 OnceResult（battleResult/battleFrames），
    // 从而能判定暴毙；读 currentDamage/totalDamage。
    const single = requests.map((req) => {
      const r = JSON.parse(JSON.stringify(req));
      r.NeedOnceResult = true;
      return r;
    });
    const results = await batchSimulateFn(single);
    return results.map((r) => {
      if (!r || r.success === false) return { fitness: null, damage: null, fail: true };
      return {
        fitness: r.fitness,
        damage: (r.currentDamage != null) ? r.currentDamage : r.totalDamage,
        dead: isDeadResult(r),
      };
    });
  }
  // 五种子：每个请求展开成 5 场，一次提交
  const expanded = [];
  const map = [];  // 记录每个原始请求展开后的起止索引
  for (const req of requests) {
    map.push([expanded.length, expanded.length + FIVE_SEEDS.length]);
    for (const seed of FIVE_SEEDS) {
      const r = JSON.parse(JSON.stringify(req));
      r.RepeatCount = 1;
      r.OptimizationTarget = 1;
      r.NeedOnceResult = true;
      r.Settings = r.Settings || {};
      r.Settings.UseFixedRandomSeed = true;
      r.Settings.RandomSeed = seed;
      expanded.push(r);
    }
  }
  const results = await batchSimulateFn(expanded);
  return requests.map((_, i) => {
    const [lo, hi] = map[i];
    let fitSum = 0, dmgSum = 0, fitCnt = 0, dmgCnt = 0, anyFail = false;
    let anyAlive = false;   // 5 场里是否有至少一场存活（非暴毙）
    let aliveCnt = 0;
    for (let j = lo; j < hi; j++) {
      const r = results[j];
      if (!r || r.success === false) { anyFail = true; continue; }
      if (isDeadResult(r)) continue;   // 暴毙场：不计入均值
      anyAlive = true;
      aliveCnt++;
      if (r.fitness != null) { fitSum += r.fitness; fitCnt++; }
      const d = (r.currentDamage != null) ? r.currentDamage : r.totalDamage;
      if (d != null) { dmgSum += d; dmgCnt++; }
    }
    return {
      fitness: fitCnt ? fitSum / fitCnt : null,
      damage: dmgCnt ? dmgSum / dmgCnt : null,
      fail: anyFail && fitCnt === 0 && dmgCnt === 0,
      dead: !anyAlive,   // 5 场全暴毙才算 dead
      aliveCount: aliveCnt,
    };
  });
}

/**
 * 贪婪逐帧优化主入口。
 * @param {Object} opts {
 *   simulateFn: Function,          // 模拟函数
 *   buildRequest: Function,        // (ubExecList) => request  把 UB 帧列表塞进请求
 *   ubExec: Array<Array<number>>,  // 5 角色 UB 帧（不含 Boss 第6行）
 *   rounds?: number,               // 迭代轮数，默认 3
 *   delta?: number,                // 每帧搜索幅度 ±N，默认 2
 *   threshold?: number,            // 采纳提升的最小伤害差（默认 1000 = 0.1w）
 *   names?: string[],              // 角色名
 *   onProgress?: Function,         // (msg) => void  进度回调
 * }
 * @returns {Promise<{baseDamage, bestDamage, gain, bestUbExec}>}
 */
async function optimize(opts) {
  const simulateFn = opts.simulateFn;
  const batchSimulateFn = opts.batchSimulateFn;
  const buildRequest = opts.buildRequest;
  const rounds = opts.rounds != null ? opts.rounds : 3;
  const delta = opts.delta != null ? opts.delta : 2;
  const threshold = opts.threshold != null ? opts.threshold : 1000;
  const names = opts.names || DEFAULT_NAMES;
  const onProgress = opts.onProgress || (() => {});
  const preserveFloat = !!opts.preserveFloat;  // true=保留导入轴的浮点帧（同帧顺序编码，不取整）
  const shouldStop = opts.shouldStop || (() => false);

  // 深拷贝初始帧（只优化 5 角色，第 6 行 Boss/召唤物 不动）
  // preserveFloat=true（来自导入轴）：原样保留浮点帧，避免破坏「同帧顺序」小数编码；
  // 否则（来自全 SET）：用「取整 + 自动错开」消除浮点帧取整后的同帧冲突。
  let cur = preserveFloat
    ? (opts.ubExec || []).slice(0, 5).map((r) => (r || []).map((x) => Number(x)))
    : roundAndStagger(opts.ubExec || []);
  const bossRow = (opts.ubExec && opts.ubExec[5])
    ? opts.ubExec[5].map((x) => (preserveFloat ? Number(x) : Math.round(x)))
    : [];

  const baseDamage = await simDamage(simulateFn, buildRequest(cur.concat([bossRow])));
  let bestUb = cur.map((r) => r.slice());
  let bestDamage = baseDamage;
  onProgress(`基线伤害: ${(baseDamage / 1e4).toFixed(1)}w`);

  for (let rnd = 0; rnd < rounds; rnd++) {
    // 优雅停止：每轮开始前检查取消标志
    if (shouldStop()) {
      onProgress(`[精修] 已收到停止请求，在第 ${rnd + 1}/${rounds} 轮中止，返回当前最优 ${(bestDamage / 1e4).toFixed(1)}w`);
      return {
        baseDamage,
        bestDamage,
        gain: bestDamage - baseDamage,
        bestUbExec: bestUb.concat([bossRow]),
        cancelled: true,
      };
    }
    let improved = false;
    for (let ri = 0; ri < bestUb.length; ri++) {
      for (let fi = 0; fi < bestUb[ri].length; fi++) {
        // 每刀前检查取消（精修内层循环较长，及时响应）
        if (shouldStop()) {
          onProgress(`[精修] 已收到停止请求，中止于 ${names[ri] || ('角色' + (ri + 1))} 第${fi + 1}刀，返回当前最优 ${(bestDamage / 1e4).toFixed(1)}w`);
          return {
            baseDamage,
            bestDamage,
            gain: bestDamage - baseDamage,
            bestUbExec: bestUb.concat([bossRow]),
            cancelled: true,
          };
        }
        let bestVal = bestUb[ri][fi];
        let bestDmg = bestDamage;
        // 尝试 ±1..±delta（整数帧偏移；preserveFloat 时只改整数部分，保留小数顺序）
        const candList = [];  // {delta, ubList}
        for (let d = -delta; d <= delta; d++) {
          if (d === 0) continue;
          const trial = bestUb.map((r) => r.slice());
          trial[ri][fi] += d;
          // 保持单调递增 + 不越界
          if (trial[ri][fi] < 0 || trial[ri][fi] > 5400) continue;
          if (fi > 0 && trial[ri][fi] <= bestUb[ri][fi - 1]) continue;
          if (fi < bestUb[ri].length - 1 && trial[ri][fi] >= bestUb[ri][fi + 1]) continue;
          candList.push({ d, ubList: trial });
        }
        if (!candList.length) continue;

        // 批量评分（有 batchSimulateFn 时一次提交；否则逐个回退）
        if (batchSimulateFn) {
          const reqs = candList.map((c) => {
            const req = buildRequest(c.ubList.concat([bossRow]));
            req.NeedOnceResult = true;
            return req;
          });
          let results;
          try { results = await batchSimulateFn(reqs); } catch (e) { continue; }
          for (let k = 0; k < candList.length; k++) {
            const r = results[k];
            if (!r || r.success === false) continue;
            if (isDeadResult(r)) continue;  // 暴毙候选跳过
            const td = (r.currentDamage != null) ? r.currentDamage : r.totalDamage;
            if (td != null && td > bestDmg) {
              bestDmg = td;
              bestVal = candList[k].ubList[ri][fi];
            }
          }
        } else {
          for (const c of candList) {
            let td;
            try {
              td = await simDamage(simulateFn, buildRequest(c.ubList.concat([bossRow])));
            } catch (e) { continue; }
            if (td != null && td > bestDmg) {
              bestDmg = td;
              bestVal = c.ubList[ri][fi];
            }
          }
        }
        if (bestDmg > bestDamage + threshold) {
          bestUb[ri][fi] = bestVal;
          bestDamage = bestDmg;
          improved = true;
          onProgress(`[轮${rnd + 1}] ${names[ri] || ('角色' + (ri + 1))} 第${fi + 1}刀 → ${bestVal}帧，${(bestDamage / 1e4).toFixed(1)}w (+${((bestDamage - baseDamage) / 1e4).toFixed(0)}w)`);
        }
      }
    }
    if (!improved) {
      onProgress(`第 ${rnd + 1} 轮无提升，已收敛`);
      break;
    }
  }

  // 兜底：逐帧精修本身只接受提升，bestDamage 不会低于 baseDamage，此处仅作防御性保护
  if (bestDamage < baseDamage) {
    onProgress(`[精修] 结果 ${(bestDamage / 1e4).toFixed(1)}w 低于基线，回退基线轴`);
    bestDamage = baseDamage;
    bestUb = cur.map((r) => r.slice());
  }

  return {
    baseDamage,
    bestDamage,
    gain: bestDamage - baseDamage,
    bestUbExec: bestUb.concat([bossRow]),
  };
}

/**
 * 批量版逐帧优化（对齐官方 API.md 的批量 + 五种子评分）：
 * 与 optimize() 相同的贪心策略，但把「每试一帧就一次 HTTP」改为
 * 「先把某角色某刀的所有候选帧展开 → 一次批量 /simulate → 选最优」。
 *
 * 关键差异：
 *   1. 用 batchSimulateFn（一次提交多个请求）替代逐次 simulateFn。
 *   2. 可选 useSeeds=true 用五种子均值评分（更准，但调用量×5）。
 *   3. 阈值比较用「伤害」还是「fitness」取决于 useSeeds。
 *
 * @param {Object} opts 同 optimize + 额外：
 *   batchSimulateFn: Function,   // (request[]) => Promise<Array> 批量模拟（必填）
 *   useSeeds?: boolean,          // 是否五种子均值评分（默认 false，更快）
 *   seedMode?: 'damage'|'fitness' // useSeeds 时用哪个做排序依据（默认 fitness）
 */
async function optimizeFast(opts) {
  const batchSimulateFn = opts.batchSimulateFn;
  const buildRequest = opts.buildRequest;
  const rounds = opts.rounds != null ? opts.rounds : 3;
  const delta = opts.delta != null ? opts.delta : 2;
  const threshold = opts.threshold != null ? opts.threshold : 1000;
  const names = opts.names || DEFAULT_NAMES;
  const onProgress = opts.onProgress || (() => {});
  const preserveFloat = !!opts.preserveFloat;
  const useSeeds = !!opts.useSeeds;
  const seedMode = opts.seedMode || 'fitness';
  const shouldStop = opts.shouldStop || (() => false);

  let cur = preserveFloat
    ? (opts.ubExec || []).slice(0, 5).map((r) => (r || []).map((x) => Number(x)))
    : roundAndStagger(opts.ubExec || []);
  const bossRow = (opts.ubExec && opts.ubExec[5])
    ? opts.ubExec[5].map((x) => (preserveFloat ? Number(x) : Math.round(x)))
    : [];

  // 基线：五种子（若启用）或单场
  const baseReq = buildRequest(cur.concat([bossRow]));
  let baseScore;
  if (useSeeds) {
    baseScore = await scoreSeeds(batchSimulateFn, baseReq);
  } else {
    const baseReq2 = JSON.parse(JSON.stringify(baseReq));
    baseReq2.NeedOnceResult = true;  // 拿 battleResult/battleFrames 判暴毙
    const r = (await batchSimulateFn([baseReq2]))[0];
    if (!r || r.success === false) throw new Error('模拟失败: ' + (r && r.message ? r.message : '未知错误'));
    baseScore = { fitness: r.fitness, damage: (r.currentDamage != null) ? r.currentDamage : r.totalDamage, dead: isDeadResult(r) };
  }
  const baseDamage = baseScore.damage;
  const baseFit = baseScore.fitness;
  let bestUb = cur.map((r) => r.slice());
  let bestDamage = baseDamage;
  let bestFit = baseFit;
  // 排序依据：useSeeds && seedMode==='fitness' 用 fitness，否则用 damage
  const useFit = useSeeds && seedMode === 'fitness' && baseFit != null;
  onProgress(`基线伤害: ${(baseDamage / 1e4).toFixed(1)}w${useFit ? '（评分 ' + baseFit + '）' : ''}`);

  for (let rnd = 0; rnd < rounds; rnd++) {
    // 优雅停止：每轮开始检查
    if (shouldStop()) {
      onProgress(`[优化] 已收到停止请求，在第 ${rnd + 1}/${rounds} 轮中止，返回当前最优 ${(bestDamage / 1e4).toFixed(1)}w`);
      return {
        baseDamage, bestDamage, gain: bestDamage - baseDamage,
        bestUbExec: bestUb.concat([bossRow]), useSeeds, seedMode, cancelled: true,
      };
    }
    let improved = false;
    for (let ri = 0; ri < bestUb.length; ri++) {
      for (let fi = 0; fi < bestUb[ri].length; fi++) {
        // 每刀前检查取消（及时响应）
        if (shouldStop()) {
          onProgress(`[优化] 已收到停止请求，中止于 ${names[ri] || ('角色' + (ri + 1))} 第${fi + 1}刀，返回当前最优 ${(bestDamage / 1e4).toFixed(1)}w`);
          return {
            baseDamage, bestDamage, gain: bestDamage - baseDamage,
            bestUbExec: bestUb.concat([bossRow]), useSeeds, seedMode, cancelled: true,
          };
        }
        // 1. 生成该刀所有候选帧（±delta，满足单调+越界约束）
        const candidates = [];  // {delta, ubList}
        for (let d = -delta; d <= delta; d++) {
          if (d === 0) continue;
          const trial = bestUb.map((r) => r.slice());
          trial[ri][fi] += d;
          if (trial[ri][fi] < 0 || trial[ri][fi] > 5400) continue;
          if (fi > 0 && trial[ri][fi] <= bestUb[ri][fi - 1]) continue;
          if (fi < bestUb[ri].length - 1 && trial[ri][fi] >= bestUb[ri][fi + 1]) continue;
          candidates.push({ delta: d, ubList: trial });
        }
        if (!candidates.length) continue;

        // 2. 一次批量评分
        let scores;
        try {
          scores = await scoreBatch(batchSimulateFn, candidates.map((c) => buildRequest(c.ubList.concat([bossRow]))), useSeeds);
        } catch (e) { continue; }

        // 3. 选最优
        let bestVal = bestUb[ri][fi];
        let bestDmg = bestDamage;
        let bestF = bestFit;
        for (let k = 0; k < candidates.length; k++) {
          const sc = scores[k];
          if (!sc || sc.fail) continue;
          if (sc.dead) continue;  // 暴毙/未打满候选跳过
          const candDmg = sc.damage;
          const candFit = sc.fitness;
          if (candDmg == null) continue;
          if (useFit && candFit != null) {
            if (candFit > bestF) { bestF = candFit; bestDmg = candDmg; bestVal = candidates[k].ubList[ri][fi]; }
          } else {
            if (candDmg > bestDmg) { bestDmg = candDmg; bestF = candFit; bestVal = candidates[k].ubList[ri][fi]; }
          }
        }

        // 4. 采纳判断
        const improvedNow = useFit
          ? (bestF != null && bestF > bestFit + (threshold / 1e4))
          : (bestDmg > bestDamage + threshold);
        if (improvedNow) {
          bestUb[ri][fi] = bestVal;
          bestDamage = bestDmg;
          if (bestF != null) bestFit = bestF;
          improved = true;
          onProgress(`[轮${rnd + 1}] ${names[ri] || ('角色' + (ri + 1))} 第${fi + 1}刀 → ${bestVal}帧，${(bestDamage / 1e4).toFixed(1)}w (+${((bestDamage - baseDamage) / 1e4).toFixed(0)}w)`);
        }
      }
    }
    if (!improved) {
      onProgress(`第 ${rnd + 1} 轮无提升，已收敛`);
      break;
    }
  }

  return {
    baseDamage,
    bestDamage,
    gain: bestDamage - baseDamage,
    bestUbExec: bestUb.concat([bossRow]),
    useSeeds,
    seedMode,
  };
}

/**
 * 星级优化（全组合穷举）：对 5 个角色每个尝试 rarity ∈ {3,4,5}，穷举 3^5 = 243 种组合，
 * 批量模拟评分，选出「全程无人中途暴毙」的组合里伤害最高的那一个。
 *
 * 关键机制：
 *   - request.PlayerList 里每个角色对象带 rarity 字段，改它即可让摸轴器重算属性。
 *   - 暴毙判定（实测确认）：摸轴器返回 OnceResult.BattleResult —— 2 = 打满存活，1 = 中途团灭；
 *     等价信号 BattleFrames < 5399（战斗提前结束）。暴毙的组合直接跳过（记为 0 分），不参与比较。
 *   - 最终只在与「存档当前星级」对比更高时才采用（不为了省资源牺牲伤害）。
 *
 * @param {Object} opts {
 *   batchSimulateFn: Function,     // (request[]) => Promise<Array>，返回含 battleResult/battleFrames/damage
 *   request: Object,               // 完整 BattleSimulationRequest（含 PlayerList）
 *   starRange?: number[],          // 尝试的星级列表，默认 [3,4,5]
 *   useSeeds?: boolean,
 *   names?: string[],
 *   onProgress?: Function,
 *   batchSize?: number,            // 每批提交的组合数，默认 50（避免过高并发压崩服务）
 * }
 * @returns {Promise<{baseDamage, bestDamage, gain, bestStars:number[], changes:[], totalCombos, deadCombos, deadCombosList}>}
 */
async function optimizeStar(opts) {
  const batchSimulateFn = opts.batchSimulateFn;
  const request = opts.request;
  const starRange = opts.starRange || [3, 4, 5];
  const names = opts.names || DEFAULT_NAMES;
  const onProgress = opts.onProgress || (() => {});
  const useSeeds = !!opts.useSeeds;
  const batchSize = opts.batchSize || 50;
  const shouldStop = opts.shouldStop || (() => false);

  const playerList = request.PlayerList || [];
  const n = playerList.length;
  const originalStars = playerList.map((p) => p.rarity);

  // 基线评分（存档当前星级）
  const baseReq = JSON.parse(JSON.stringify(request));
  let baseScore;
  if (useSeeds) {
    baseScore = await scoreSeeds(batchSimulateFn, baseReq);
  } else {
    const r = (await batchSimulateFn([baseReq]))[0];
    if (!r || r.success === false) throw new Error('模拟失败: ' + (r && r.message ? r.message : '未知错误'));
    baseScore = { fitness: r.fitness, damage: (r.currentDamage != null) ? r.currentDamage : r.totalDamage };
  }
  const baseDamage = baseScore.damage;
  onProgress(`[星级] 基线（存档 ${originalStars.join('/')} 星）${(baseDamage / 1e4).toFixed(1)}w`);

  // 生成 3^n 全组合（每个组合 = 5 个角色的星级取值）
  const combos = [];
  (function gen(idx, cur) {
    if (idx === n) { combos.push(cur.slice()); return; }
    for (const s of starRange) { cur[idx] = s; gen(idx + 1, cur); }
  })(0, new Array(n));
  onProgress(`[星级] 穷举 ${starRange.length}^${n} = ${combos.length} 种星级组合，途中暴毙将跳过...`);

  // 逐个组合批量模拟，检查暴毙
  let bestStars = originalStars.slice();
  let bestDamage = -Infinity;
  let bestFit = null;
  let deadCount = 0;
  const deadCombos = [];

  // 收尾：对比存档星级 + 组装返回（正常结束与取消共用）
  const finishStar = (cancelled) => {
    if (bestDamage === -Infinity) {
      bestDamage = baseDamage;
      bestStars = originalStars.slice();
    }
    let changes = [];
    if (bestDamage > baseDamage) {
      changes = bestStars.map((s, i) => ({ charIndex: i, from: originalStars[i], to: s, gain: bestDamage - baseDamage }));
      if (!cancelled) onProgress(`[星级] 最优 ${bestStars.join('/')} 星 → ${(bestDamage / 1e4).toFixed(1)}w（较存档 +${((bestDamage - baseDamage) / 1e4).toFixed(1)}w）`);
    } else {
      bestStars = originalStars.slice();
      bestDamage = baseDamage;
      if (!cancelled) onProgress(`[星级] 穷举最优未超过存档（${(bestDamage / 1e4).toFixed(1)}w），保持存档 ${originalStars.join('/')} 星`);
    }
    return {
      baseDamage, bestDamage, gain: bestDamage - baseDamage,
      bestStars, changes,
      totalCombos: combos.length, deadCombos: deadCount,
      deadCombosList: deadCombos.slice(0, 20),
      cancelled: !!cancelled,
    };
  };

  for (let bi = 0; bi < combos.length; bi += batchSize) {
    // 优雅停止：每批组合前检查取消
    if (shouldStop()) {
      onProgress(`[星级] 已收到停止请求，已测 ${bi}/${combos.length} 组合，返回当前最优`);
      return finishStar(true);
    }
    const chunk = combos.slice(bi, bi + batchSize);
    // 构造本批请求
    const reqs = chunk.map((stars) => {
      const req = JSON.parse(JSON.stringify(request));
      for (let i = 0; i < n; i++) req.PlayerList[i].rarity = stars[i];
      return req;
    });

    let results;
    try {
      if (useSeeds) {
        // 五种子：每个组合展开 5 场
        const expanded = [];
        const map = [];
        for (let k = 0; k < reqs.length; k++) {
          map.push([expanded.length, expanded.length + FIVE_SEEDS.length]);
          for (const seed of FIVE_SEEDS) {
            const r = JSON.parse(JSON.stringify(reqs[k]));
            r.RepeatCount = 1; r.OptimizationTarget = 1; r.NeedOnceResult = true;
            r.Settings = r.Settings || {}; r.Settings.UseFixedRandomSeed = true; r.Settings.RandomSeed = seed;
            expanded.push(r);
          }
        }
        results = await batchSimulateFn(expanded);
        // 每个组合：判断是否暴毙（任一种子暴毙即判暴毙），否则取五种子均值
        for (let k = 0; k < reqs.length; k++) {
          const [lo, hi] = map[k];
          const stars = chunk[k];
          let dead = false, dmgSum = 0, dmgCnt = 0, fitSum = 0, fitCnt = 0;
          for (let j = lo; j < hi; j++) {
            const r = results[j];
            if (!r || r.success === false) { dead = true; continue; }
            if (r.battleResult != null && r.battleResult !== 2) dead = true;
            else if (r.battleFrames != null && r.battleFrames < 5399) dead = true;
            const d = (r.currentDamage != null) ? r.currentDamage : r.totalDamage;
            if (d != null) { dmgSum += d; dmgCnt++; }
            if (r.fitness != null) { fitSum += r.fitness; fitCnt++; }
          }
          if (dead) {
            deadCount++; deadCombos.push(stars.slice());
            continue;
          }
          const dmg = dmgCnt ? dmgSum / dmgCnt : null;
          const fit = fitCnt ? fitSum / fitCnt : null;
          if (dmg != null && dmg > bestDamage) { bestDamage = dmg; bestStars = stars.slice(); if (fit != null) bestFit = fit; }
        }
      } else {
        results = await batchSimulateFn(reqs);
        for (let k = 0; k < reqs.length; k++) {
          const r = results[k];
          const stars = chunk[k];
          if (!r || r.success === false) { deadCount++; deadCombos.push(stars.slice()); continue; }
          if (r.battleResult != null && r.battleResult !== 2) { deadCount++; deadCombos.push(stars.slice()); continue; }
          if (r.battleFrames != null && r.battleFrames < 5399) { deadCount++; deadCombos.push(stars.slice()); continue; }
          const dmg = (r.currentDamage != null) ? r.currentDamage : r.totalDamage;
          if (dmg != null && dmg > bestDamage) { bestDamage = dmg; bestStars = stars.slice(); if (r.fitness != null) bestFit = r.fitness; }
        }
      }
    } catch (e) {
      onProgress(`[星级] 第 ${bi / batchSize + 1} 批评分失败: ${e.message}`);
      continue;
    }

    onProgress(`[星级] 已测 ${Math.min(bi + batchSize, combos.length)}/${combos.length} 组合，当前最优 ${bestDamage === -Infinity ? '暂无存活组合' : (bestDamage / 1e4).toFixed(1) + 'w'}（暴毙跳过 ${deadCount} 组）`);
  }

  if (bestDamage === -Infinity) {
    // 全部暴毙：回退到存档星级（不推荐，但保证有输出）
    bestDamage = baseDamage;
    bestStars = originalStars.slice();
    onProgress('[星级] 所有组合均中途暴毙，回退到存档星级');
  }

  return finishStar(false);
}

/**
 * EX 装备优化（会战专用）：对每个角色，候选 = 从存档抓到的会战专用 EX 装备 ID，
 * 逐个替换 exEquip 三槽位试算，保留伤害最高的组合（逐槽贪心，避免全排列爆炸）。
 *
 * @param {Object} opts {
 *   batchSimulateFn, request,        // request.PlayerList[i].exEquip = [id1,id2,id3]
 *   exEquipCandidates: Array<Array<number[]>>,  // 每个角色的候选 exEquip 槽位（三维：[角色][槽][候选id]）
 *   useSeeds?, names?, onProgress?,
 * }
 * @returns {Promise<{baseDamage, bestDamage, gain, bestExEquips, changes}>}
 */
async function optimizeExEquip(opts) {
  const batchSimulateFn = opts.batchSimulateFn;
  const request = opts.request;
  const candidates = opts.exEquipCandidates || [];
  const names = opts.names || DEFAULT_NAMES;
  const onProgress = opts.onProgress || (() => {});
  const useSeeds = !!opts.useSeeds;
  const shouldStop = opts.shouldStop || (() => false);
  const batchSize = opts.batchSize || 50;

  const playerList = request.PlayerList || [];
  const n = playerList.length;

  // 基线评分（当前存档 EX 装备）
  const baseReq = JSON.parse(JSON.stringify(request));
  let baseScore;
  if (useSeeds) {
    baseScore = await scoreSeeds(batchSimulateFn, baseReq);
  } else {
    const r = (await batchSimulateFn([baseReq]))[0];
    if (!r || r.success === false) throw new Error('模拟失败: ' + (r && r.message ? r.message : '未知错误'));
    baseScore = { fitness: r.fitness, damage: (r.currentDamage != null) ? r.currentDamage : r.totalDamage };
  }
  const baseDamage = baseScore.damage;
  const originalEx = playerList.map((p) => (p.exEquip || [0, 0, 0]).slice());

  onProgress(`[EX装备] 基线 ${(baseDamage / 1e4).toFixed(1)}w`);

  // ---- 收集每个角色的「会战槽」（候选数 > 1 的槽才参与穷举） ----
  // roleDefs[i] = [{ slot, cands }]  —— 该角色下所有会战槽
  const roleDefs = [];
  for (let i = 0; i < n; i++) {
    const slotCands = candidates[i] || [];
    const defs = [];
    for (let slot = 0; slot < 3; slot++) {
      const candList = slotCands[slot] || [];
      if (candList.length > 1) defs.push({ slot, cands: candList });
    }
    roleDefs.push(defs);
  }

  const anySlot = roleDefs.some((d) => d.length > 0);
  if (!anySlot) {
    onProgress('[EX装备] 无可优化的会战槽，保持现状');
    return { baseDamage, bestDamage: baseDamage, gain: 0, bestExEquips: originalEx, changes: [], totalCombos: 0 };
  }

  // 统计总组合数（各角色 3 槽内部笛卡尔积之和）
  const totalCombos = roleDefs.reduce((acc, d) => acc + (d.length ? d.reduce((a, s) => a * s.cands.length, 1) : 0), 0);
  onProgress(`[EX装备] 会战槽分布：` + roleDefs.map((d, i) => {
    if (!d.length) return `${names[i] || ('角色' + (i + 1))}: 无`;
    const cc = d.reduce((a, s) => a * s.cands.length, 1);
    return `${names[i] || ('角色' + (i + 1))}: ${d.length}槽×${cc}组合`;
  }).join('，') + `；逐角色穷举合计 ${totalCombos} 种组合`);

  // ---- 逐角色：内部 3 槽联合穷举（笛卡尔积），角色间贪心推进 ----
  let bestEx = originalEx.map((r) => r.slice());
  let bestDamage = baseDamage;
  const changes = [];
  let tested = 0;
  let deadCount = 0;

  // 当前最优请求（角色间贪心：前一个角色定稿后，后续角色基于它继续）
  let currentEx = originalEx.map((r) => r.slice());

  for (let i = 0; i < n; i++) {
    if (shouldStop()) {
      onProgress(`[EX装备] 已收到停止请求，已测 ${tested}/${totalCombos} 组合，返回当前最优 ${(bestDamage / 1e4).toFixed(1)}w`);
      if (bestDamage <= baseDamage) { bestEx = originalEx.map((r) => r.slice()); bestDamage = baseDamage; }
      return { baseDamage, bestDamage, gain: bestDamage - baseDamage, bestExEquips: bestEx, changes, cancelled: true, totalCombos, testedCombos: tested, deadCombos: deadCount };
    }

    const defs = roleDefs[i];
    if (!defs.length) continue;

    // 该角色的「当前最优槽值」= currentEx[i]（贪心推进的基准）
    const curVal = currentEx[i].slice();

    // 生成该角色内部所有组合（对 defs 各槽做笛卡尔积；非会战槽保持 curVal）
    // 用混合进制遍历
    const slotIdx = new Array(defs.length).fill(0);
    const charCombos = [];
    let done = false;
    while (!done) {
      const ex = curVal.slice();
      for (let si = 0; si < defs.length; si++) {
        ex[defs[si].slot] = defs[si].cands[slotIdx[si]];
      }
      charCombos.push(ex);

      let carry = defs.length - 1;
      while (carry >= 0) {
        slotIdx[carry]++;
        if (slotIdx[carry] < defs[carry].cands.length) break;
        slotIdx[carry] = 0;
        carry--;
      }
      if (carry < 0) done = true;
    }

    // 分批评分该角色的所有组合
    let charBestEx = curVal.slice();
    let charBestDmg = bestDamage;   // 以全局最优为下界；只有超过它才采纳
    for (let bi = 0; bi < charCombos.length; bi += batchSize) {
      if (shouldStop()) {
        onProgress(`[EX装备] 已收到停止请求，返回当前最优 ${(bestDamage / 1e4).toFixed(1)}w`);
        if (bestDamage <= baseDamage) { bestEx = originalEx.map((r) => r.slice()); bestDamage = baseDamage; }
        return { baseDamage, bestDamage, gain: bestDamage - baseDamage, bestExEquips: bestEx, changes, cancelled: true, totalCombos, testedCombos: tested, deadCombos: deadCount };
      }
      const chunk = charCombos.slice(bi, bi + batchSize);
      const candReqs = chunk.map((ex) => {
        const req = JSON.parse(JSON.stringify(request));
        for (let p = 0; p < n; p++) {
          req.PlayerList[p].exEquip = currentEx[p].slice();
        }
        req.PlayerList[i].exEquip = ex.slice();
        return req;
      });

      let scores;
      try { scores = await scoreBatch(batchSimulateFn, candReqs, useSeeds); }
      catch (e) { onProgress(`[EX装备] ${names[i] || ('角色' + (i + 1))} 评分失败: ${e.message}`); continue; }

      for (let k = 0; k < chunk.length; k++) {
        tested++;
        const sc = scores[k];
        if (!sc || sc.fail || sc.damage == null) continue;
        if (sc.dead) { deadCount++; continue; }
        if (sc.damage > charBestDmg) {
          charBestDmg = sc.damage;
          charBestEx = chunk[k].slice();
        }
      }
    }

    // 该角色最优若超过全局最优，采纳
    if (charBestDmg > bestDamage) {
      const nm = names[i] || ('角色' + (i + 1));
      const diff = [];
      for (let slot = 0; slot < 3; slot++) {
        if (curVal[slot] !== charBestEx[slot]) diff.push(`槽${slot + 1} ${curVal[slot]}→${charBestEx[slot]}`);
      }
      const gain = charBestDmg - bestDamage;
      currentEx[i] = charBestEx.slice();
      bestEx = currentEx.map((r) => r.slice());
      bestDamage = charBestDmg;
      onProgress(`[EX装备] ${nm} 联合穷举提升 → ${(bestDamage / 1e4).toFixed(1)}w (+${(gain / 1e4).toFixed(1)}w)：${diff.join('，') || '无槽变化'}`);
    } else {
      onProgress(`[EX装备] ${names[i] || ('角色' + (i + 1))} 无可提升组合（保持 ${(bestDamage / 1e4).toFixed(1)}w）`);
    }
  }

  // ---- 收尾：对比基线，生成改动明细，回退兜底 ----
  if (bestDamage <= baseDamage) {
    bestEx = originalEx.map((r) => r.slice());
    bestDamage = baseDamage;
    onProgress(`[EX装备] 穷举最优未超过基线（${(baseDamage / 1e4).toFixed(1)}w），保持原装备`);
  } else {
    for (let i = 0; i < n; i++) {
      for (let slot = 0; slot < 3; slot++) {
        const from = originalEx[i][slot];
        const to = bestEx[i][slot];
        if (from !== to) changes.push({ charIndex: i, slot, from, to });
      }
    }
    onProgress(`[EX装备] 联合穷举最优 ${(bestDamage / 1e4).toFixed(1)}w（较基线 +${((bestDamage - baseDamage) / 1e4).toFixed(1)}w），改动 ${changes.length} 槽`);
    changes.forEach((c) => {
      const nm = names[c.charIndex] || ('角色' + (c.charIndex + 1));
      onProgress(`[EX装备] ${nm} 槽${c.slot + 1} ${c.from}→${c.to}`);
    });
  }

  return {
    baseDamage, bestDamage, gain: bestDamage - baseDamage,
    bestExEquips: bestEx, changes,
    totalCombos, testedCombos: tested, deadCombos: deadCount,
  };
}

function register(ipcMain) {
  // 这里复用 mzq 的模拟：直接在当前模块内发起 HTTP 请求（避免依赖注入复杂度）。
  const { callSimulate, callSimulateBatch } = require('./mzq');

  // 停止优化：前端点「停止优化」时调用，传入 taskId 置位取消标志
  ipcMain.handle('optimize:cancel', async (e, taskId) => {
    markCancelled(taskId);
    return { ok: true };
  });

  // 统一的 shouldStop 构造：从 params 取 taskId（若前端传入）
  const stopOf = (params) => makeShouldStop(params && params.taskId);

  ipcMain.handle('optimize:run', async (e, params) => {
    const { request, ubExec, rounds, delta, threshold, names, fullSetUb, tryBladeCount, preserveFloat, useBatch, useSeeds } = params || {};
    if (!request || !Array.isArray(ubExec)) {
      throw new Error('缺少 request 或 ubExec 参数');
    }
    const shouldStop = stopOf(params);
    // buildRequest：把优化后的帧塞回请求的 UBExecTimeList
    const buildRequest = (ubList) => {
      const req = JSON.parse(JSON.stringify(request));
      req.UBExecTimeList = ubList.map((r) => r.map((x) => Number(x)));
      return req;
    };
    const send = (msg) => { try { e.sender.send('optimize:progress', msg); } catch (_) {} };

    // 默认走「批量 + 可选五种子」的快速优化（对齐官方 API.md）；useBatch=false 时退回旧逐次模式
    const result = await optimizeFast({
      batchSimulateFn: callSimulateBatch,
      buildRequest,
      ubExec,
      rounds,
      delta,
      threshold,
      names,
      preserveFloat,
      useSeeds: !!useSeeds,
      seedMode: 'fitness',
      shouldStop,
      onProgress: send,
    });

    // 若已取消，直接返回当前最优，跳过插删刀
    if (result.cancelled) {
      return result;
    }

    // 智能插刀/删刀（可选阶段）
    if (tryBladeCount && Array.isArray(fullSetUb)) {
      send('[插删刀] 开始智能插刀/删刀检查...');
      try {
        const bc = await optimizeBladeCount({
          simulateFn: callSimulate,
          buildRequest,
          bestUbExec: result.bestUbExec,
          fullSetUb,
          names,
          onProgress: send,
        });
        if (bc.improved) {
          result.bestUbExec = bc.ubExec;
          // 用最终帧重算一次伤害（optimizeBladeCount 已返回最优，这里再确认一次）
          const finalReq = buildRequest(bc.ubExec);
          const finalR = await callSimulate(finalReq);
          result.bestDamage = finalR.totalDamage;
          result.gain = result.bestDamage - result.baseDamage;
          result.bladeChanges = bc.changes;
          send(`[插删刀] 完成，共 ${bc.changes.length} 处改动，最优伤害 ${(result.bestDamage / 1e4).toFixed(1)}w`);
        } else {
          send('[插删刀] 各角色刀数已达理论满刀上限，无可插/删的刀');
        }
      } catch (err) {
        send('[插删刀] 插刀/删刀检查失败: ' + err.message + '（跳过）');
      }
    }

    return result;
  });

  // AI 驱动的轴优化：把当前轴发给 AI，让 AI 分析并提出候选帧改动，程序验证并迭代
  ipcMain.handle('optimize:ai', async (e, params) => {
    const { request, ubExec, names, provider, apiKey, model, baseUrl, aiRound, fullSetUb, tryBladeCount, preserveFloat } = params || {};
    if (!request || !Array.isArray(ubExec)) {
      throw new Error('缺少 request 或 ubExec 参数');
    }
    const send = (msg) => { try { e.sender.send('optimize:progress', msg); } catch (_) {} };
    const shouldStop = stopOf(params);
    const buildRequest = (ubList) => {
      const req = JSON.parse(JSON.stringify(request));
      req.UBExecTimeList = ubList.map((r) => r.map((x) => Number(x)));
      return req;
    };

    const { PROVIDERS } = require('./ai');
    const aiProvider = PROVIDERS[provider] || PROVIDERS['deepseek'];

    const aiChat = async (messages) => {
      const r = await aiProvider.chat({ provider, apiKey, model, baseUrl, messages });
      return r;
    };

    const result = await optimizeWithAI({
      simulateFn: callSimulate,
      buildRequest,
      ubExec,
      names,
      aiChat,
      maxRound: aiRound != null ? aiRound : 3,
      preserveFloat,
      shouldStop,
      onProgress: send,
    });

    // 若已取消，直接返回，跳过插删刀
    if (result.cancelled) {
      return result;
    }

    // 智能插刀/删刀（可选阶段，与一键优化共用同一套逻辑）
    if (tryBladeCount && Array.isArray(fullSetUb)) {
      send('[插删刀] 开始智能插刀/删刀检查...');
      try {
        const bc = await optimizeBladeCount({
          simulateFn: callSimulate,
          buildRequest,
          bestUbExec: result.bestUbExec,
          fullSetUb,
          names,
          onProgress: send,
        });
        if (bc.improved) {
          result.bestUbExec = bc.ubExec;
          const finalReq = buildRequest(bc.ubExec);
          const finalR = await callSimulate(finalReq);
          result.bestDamage = finalR.totalDamage;
          result.gain = result.bestDamage - result.baseDamage;
          result.bladeChanges = bc.changes;
          send(`[插删刀] 完成，共 ${bc.changes.length} 处改动，最优伤害 ${(result.bestDamage / 1e4).toFixed(1)}w`);
        } else {
          send('[插删刀] 各角色刀数已达理论满刀上限，无可插/删的刀');
        }
      } catch (err) {
        send('[插删刀] 插刀/删刀检查失败: ' + err.message + '（跳过）');
      }
    }

    return result;
  });

  // 遗传搜索（全局优化）：种群进化，从导入轴/全SET 起步大范围搜轴
  ipcMain.handle('optimize:genetic', async (e, params) => {
    const { request, ubExec, population, generations, mutationRate, names, preserveFloat } = params || {};
    if (!request || !Array.isArray(ubExec)) {
      throw new Error('缺少 request 或 ubExec 参数');
    }
    const buildRequest = (ubList) => {
      const req = JSON.parse(JSON.stringify(request));
      req.UBExecTimeList = ubList.map((r) => r.map((x) => Number(x)));
      return req;
    };
    const send = (msg) => { try { e.sender.send('optimize:progress', msg); } catch (_) {} };
    const shouldStop = stopOf(params);
    return await optimizeGenetic({
      simulateFn: callSimulate,
      batchSimulateFn: callSimulateBatch,
      buildRequest,
      ubExec,
      population,
      generations,
      mutationRate,
      names,
      shouldStop,
      onProgress: send,
    });
  });

  // 转语义 UB：把固定帧轴语义化（产出可读描述 + 字段骨架）
  ipcMain.handle('optimize:seman', async (e, params) => {
    const { ubExec, names } = params || {};
    if (!Array.isArray(ubExec)) throw new Error('缺少 ubExec 参数');
    return toSemanUB({ ubExec, names });
  });

  // 混合优化（遗传全局 + [AI启发式] + 逐帧精修 + 插删刀）
  ipcMain.handle('optimize:hybrid', async (e, params) => {
    const { request, ubExec, population, generations, mutationRate, delta, rounds, names, fullSetUb, tryBladeCount, provider, apiKey, model, baseUrl, aiRound } = params || {};
    if (!request || !Array.isArray(ubExec)) {
      throw new Error('缺少 request 或 ubExec 参数');
    }
    const buildRequest = (ubList) => {
      const req = JSON.parse(JSON.stringify(request));
      req.UBExecTimeList = ubList.map((r) => r.map((x) => Number(x)));
      return req;
    };
    const send = (msg) => { try { e.sender.send('optimize:progress', msg); } catch (_) {} };
    const shouldStop = stopOf(params);

    // AI 启发式阶段：传了 provider 才启用
    let aiChat = null;
    if (provider) {
      try {
        const { PROVIDERS } = require('./ai');
        const aiProvider = PROVIDERS[provider] || PROVIDERS['deepseek'];
        aiChat = async (messages) => {
          return await aiProvider.chat({ provider, apiKey, model, baseUrl, messages });
        };
      } catch (err) {
        send('[AI] 后端加载失败: ' + err.message + '（跳过 AI 阶段）');
      }
    }

    return await optimizeHybrid({
      simulateFn: callSimulate,
      batchSimulateFn: callSimulateBatch,
      buildRequest,
      ubExec,
      population,
      generations,
      mutationRate,
      delta,
      rounds,
      names,
      fullSetUb,
      tryBladeCount,
      aiChat,
      aiRound,
      shouldStop,
      onProgress: send,
    });
  });

  // 星级优化：对每个角色试 rarity∈{3,4,5}，批量模拟评分，保留最高
  ipcMain.handle('optimize:star', async (e, params) => {
    const { request, starRange, names, useSeeds } = params || {};
    if (!request || !Array.isArray(request.PlayerList)) {
      throw new Error('缺少 request 或 PlayerList 参数');
    }
    const send = (msg) => { try { e.sender.send('optimize:progress', msg); } catch (_) {} };
    const shouldStop = stopOf(params);
    return await optimizeStar({
      batchSimulateFn: callSimulateBatch,
      request,
      starRange,
      names,
      useSeeds: !!useSeeds,
      shouldStop,
      onProgress: send,
    });
  });

  // EX 装备优化（会战专用）：从存档抓候选，逐槽替换试算，保留最高
  ipcMain.handle('optimize:exequip', async (e, params) => {
    const { request, exEquipCandidates, names, useSeeds } = params || {};
    if (!request || !Array.isArray(request.PlayerList)) {
      throw new Error('缺少 request 或 PlayerList 参数');
    }
    const send = (msg) => { try { e.sender.send('optimize:progress', msg); } catch (_) {} };
    const shouldStop = stopOf(params);
    return await optimizeExEquip({
      batchSimulateFn: callSimulateBatch,
      request,
      exEquipCandidates,
      names,
      useSeeds: !!useSeeds,
      shouldStop,
      onProgress: send,
    });
  });
}

/**
 * AI 驱动的轴优化：每轮把当前帧轴发给 AI，AI 返回一批候选改动（结构化 JSON），
 * 程序逐个模拟验证，保留伤害提升的改动，直到 AI 无法再提出有效改动或达到轮数上限。
 */
async function optimizeWithAI(opts) {
  const { simulateFn, buildRequest, ubExec, names, aiChat, maxRound, onProgress } = opts;
  const onProg = onProgress || (() => {});
  const nm = names || DEFAULT_NAMES;
  const preserveFloat = !!opts.preserveFloat;  // true=保留导入轴的浮点帧（同帧顺序编码，不取整）
  const shouldStop = opts.shouldStop || (() => false);

  let cur = preserveFloat
    ? (ubExec || []).slice(0, 5).map((r) => (r || []).map((x) => Number(x)))
    : roundAndStagger(ubExec || []);
  const bossRow = (ubExec && ubExec[5])
    ? ubExec[5].map((x) => (preserveFloat ? Number(x) : Math.round(x)))
    : [];

  const simDmg = async (ubList) => {
    const r = await simulateFn(buildRequest(ubList.concat([bossRow])));
    if (!r || r.success === false) throw new Error('模拟失败: ' + (r && r.message ? r.message : '未知错误'));
    if (isDeadResult(r)) return -Infinity;
    return r.totalDamage;
  };

  let bestUb = cur.map((r) => r.slice());
  const baseDamage = await simDmg(bestUb);
  let bestDamage = baseDamage;
  onProg(`[AI优化] 基线伤害: ${(bestDamage / 1e4).toFixed(1)}w`);
  onProg(`[AI优化] 正在让 AI 分析时序并提出候选改动...`);

  // 摸轴学知识库（按调轴场景检索相关章节，附在 AI 提示里）
  let kbCtx = '';
  try {
    const moaxisKb = require('./moaxis-kb');
    kbCtx = moaxisKb.buildKnowledgeContext(
      '调轴 帧 UB 偏移 加速 破甲 充能 TP buff 覆盖 窗口 对齐 贪伤 世界线 满破',
      { maxSections: 3, maxChars: 3600 }
    );
  } catch (e) { /* 知识库不可用时跳过 */ }

  const totalChanges = [];

  for (let round = 0; round < maxRound; round++) {
    // 优雅停止：每轮 AI 分析前检查
    if (shouldStop()) {
      onProg(`[AI优化] 已收到停止请求，在第 ${round + 1}/${maxRound} 轮中止，返回当前最优 ${(bestDamage / 1e4).toFixed(1)}w`);
      return {
        baseDamage,
        bestDamage,
        gain: bestDamage - baseDamage,
        bestUbExec: bestUb.concat([bossRow]),
        aiChanges: totalChanges,
        cancelled: true,
      };
    }
    // 构造给 AI 的 prompt（含当前帧轴 + 角色名 + 刀数 + 当前伤害）
    const axisDesc = nm.map((n, i) =>
      `${n}(P${i + 1}): ${bestUb[i].join(',')}`).join('\n');
    const prompt =
      `你是《公主连结 Re:Dive》摸轴器的轴优化专家。下面是一条公会战连点轴（帧数 = 60帧/秒，战斗90秒=5400帧），` +
      `5个角色各UB的落地帧（单位：帧）。当前总伤害约 ${(bestDamage / 1e4).toFixed(1)}w。\n\n` +
      `角色（P1→P5）：${nm.join('、')}\n` +
      `当前帧轴：\n${axisDesc}\n\n` +
      (kbCtx ? `【摸轴学知识参考（权威理论，调轴时请套用）】\n${kbCtx}\n\n` : '') +
      `请分析这条轴，找出你认为「调整后可能提升伤害」的 UB 帧，给出候选改动。\n` +
      `要求：\n` +
      `1. 只输出一个 JSON 数组，不要任何解释文字。\n` +
      `2. 每项格式：{"charIndex":角色索引0-4, "pos":该角色第几刀(从0开始), "delta":帧偏移量(如+2或-1)}\n` +
      `3. 一次给 3~8 个候选，优先选择你觉得最有提升空间的。\n` +
      `4. 注意：同帧多人连点会被摸轴器严格判定，建议错开；但整体帧数顺序不能乱。\n` +
      `输出示例：[{"charIndex":0,"pos":2,"delta":1},{"charIndex":3,"pos":0,"delta":-2}]`;

    let candidates = [];
    try {
      const reply = await aiChat([{ role: 'user', content: prompt }]);
      // 提取 JSON 数组
      const jsonMatch = reply.match(/\[[\s\S]*\]/);
      if (jsonMatch) candidates = JSON.parse(jsonMatch[0]);
      else throw new Error('AI 未返回 JSON');
      if (!Array.isArray(candidates)) throw new Error('AI 返回不是数组');
    } catch (err) {
      onProg(`[AI优化] 第${round + 1}轮 AI 解析失败: ${err.message}，跳过`);
      continue;
    }

    let roundImproved = false;
    for (const c of candidates) {
      const ri = c.charIndex;
      const pos = c.pos;
      const delta = c.delta;
      if (ri == null || pos == null || delta == null) continue;
      if (ri < 0 || ri >= bestUb.length) continue;
      if (pos < 0 || pos >= bestUb[ri].length) continue;
      if (typeof delta !== 'number' || delta === 0) continue;

      const trial = bestUb.map((r) => r.slice());
      trial[ri][pos] += delta;
      if (trial[ri][pos] < 0 || trial[ri][pos] > 5400) continue;
      if (pos > 0 && trial[ri][pos] <= bestUb[ri][pos - 1]) continue;
      if (pos < bestUb[ri].length - 1 && trial[ri][pos] >= bestUb[ri][pos + 1]) continue;

      let td;
      try { td = await simDmg(trial); } catch (err) { continue; }
      if (td > bestDamage) {
        bestUb = trial;
        bestDamage = td;
        totalChanges.push({ charIndex: ri, pos, delta, oldFrame: bestUb[ri][pos] - delta, newFrame: bestUb[ri][pos] });
        roundImproved = true;
        onProg(`[AI优化] 采纳 ${nm[ri]} 第${pos + 1}刀 ${delta > 0 ? '+' : ''}${delta}帧 → ${(bestDamage / 1e4).toFixed(1)}w`);
      }
    }
    if (!roundImproved) {
      onProg(`[AI优化] 第${round + 1}轮 AI 建议无提升，收敛`);
      break;
    }
  }

  return {
    baseDamage,
    bestDamage,
    gain: bestDamage - baseDamage,
    bestUbExec: bestUb.concat([bossRow]),
    aiChanges: totalChanges,
    note: 'AI 驱动的优化（模拟验证保留提升）',
  };
}

/**
 * 智能插刀/删刀：基于「理论满刀帧」（全 SET 结果）判断哪些角色刀没插满 / 有冗余刀，
 * 只对「刀数不等于理论满刀」的角色做插/删试算，模拟验证，提升才保留。
 *
 * 关键机制（已实测）：摸轴器手动帧轴模式按 TP 判定，TP 不够的帧会被直接忽略。
 * 因此插刀必须插在「该角色 TP 确实足够」的时机——最可靠的就是全 SET 拿到的满刀帧附近。
 *
 * @param {Object} opts {
 *   simulateFn, buildRequest,   // 同 optimize
 *   bestUbExec: Array,           // 已优化后的帧（5角色，可含 Boss 第6行）
 *   fullSetUb: Array,            // 全 SET 满刀帧（5角色）
 *   names?: string[],
 *   onProgress?: Function,
 * }
 * @returns {Promise<{ubExec, changes: [{type, charIndex, pos, frame, gain}], improved}>}
 */
async function optimizeBladeCount(opts) {
  const { simulateFn, buildRequest, bestUbExec, fullSetUb } = opts;
  const names = opts.names || DEFAULT_NAMES;
  const onProgress = opts.onProgress || (() => {});

  const cur = bestUbExec.slice(0, 5).map((r) => r.map((x) => Math.round(x)));
  const bossRow = (bestUbExec[5] || []).map((x) => Math.round(x));

  const simDmg = async (ubList) => {
    const r = await simulateFn(buildRequest(ubList.concat([bossRow])));
    if (!r || r.success === false) throw new Error('模拟失败: ' + (r && r.message ? r.message : '未知错误'));
    if (isDeadResult(r)) return -Infinity;
    return r.totalDamage;
  };

  let best = cur.map((r) => r.slice());
  let bestDamage = await simDmg(best);
  const changes = [];

  for (let ri = 0; ri < 5; ri++) {
    const fullFrames = (fullSetUb[ri] || []).map((x) => Math.round(x));
    const curFrames = best[ri];
    const fullCount = fullFrames.length;
    const curCount = curFrames.length;

    // 删刀：当前刀数 > 理论满刀（有冗余刀）
    if (curCount > fullCount && fullCount > 0) {
      onProgress(`[插删刀] ${names[ri]} 当前${curCount}刀 > 满刀${fullCount}刀，尝试删刀`);
      // 逐个删，看哪个删了不掉伤害
      for (let pos = 0; pos < curFrames.length; pos++) {
        const trial = best.map((r) => r.slice());
        const removed = trial[ri].splice(pos, 1)[0];
        let td;
        try { td = await simDmg(trial); } catch (e) { continue; }
        if (td >= bestDamage) {  // 删了不降伤害 → 保留（删刀减少操作负担）
          const prev = bestDamage;
          best = trial;
          bestDamage = td;
          changes.push({ type: 'delete', charIndex: ri, pos, frame: removed, gain: td - prev });
          onProgress(`[插删刀] 删 ${names[ri]} 第${pos + 1}刀(${removed}帧) → ${(bestDamage / 1e4).toFixed(1)}w（无损失，保留）`);
          break; // 删一把就够，避免过度
        }
      }
      continue;
    }

    // 插刀：当前刀数 < 理论满刀（TP 还够，可多插）
    if (curCount < fullCount) {
      onProgress(`[插删刀] ${names[ri]} 当前${curCount}刀 < 满刀${fullCount}刀，尝试插刀`);
      // 候选插入帧 = 满刀帧里「当前刀没有」的帧（即漏掉的满刀时机）
      const candidateFrames = fullFrames.filter((f) => !curFrames.includes(f));
      for (const f of candidateFrames) {
        const trial = best.map((r) => r.slice());
        trial[ri].push(f);
        trial[ri].sort((a, b) => a - b);
        let td;
        try { td = await simDmg(trial); } catch (e) { continue; }
        if (td > bestDamage) {
          const prev = bestDamage;
          best = trial;
          bestDamage = td;
          changes.push({ type: 'insert', charIndex: ri, pos: trial[ri].indexOf(f), frame: f, gain: td - prev });
          onProgress(`[插删刀] 插 ${names[ri]} 第${trial[ri].indexOf(f) + 1}刀(${f}帧) → ${(bestDamage / 1e4).toFixed(1)}w (+${((td - prev) / 1e4).toFixed(1)}w)`);
        }
      }
    }
    // 刀数 == 满刀：跳过，已满
  }

  return {
    ubExec: best.concat([bossRow]),
    changes,
    improved: changes.length > 0,
  };
}

/**
 * 遗传搜索（全局优化）：模仿摸轴器「自动优化」的种群进化思路。
 * 维护一个种群（population）候选轴，每代对个体做「随机变异」：
 *   - 帧微调：随机某刀 ±随机帧
 *   - 插刀 / 删刀：随机插入一刀 或 删除一刀
 * 变异后跑模拟算伤害，用「精英保留 + 轮盘赌/择优」保留高分个体进入下一代。
 * 相比贪婪逐帧微调（只能局部 ±N 帧），遗传搜索能在更大范围探索，甚至从零搜轴。
 *
 * @param {Object} opts {
 *   simulateFn, buildRequest,   // 同 optimize
 *   ubExec: Array,               // 初始轴（导入轴 or 全 SET 满刀），作为种群种子
 *   population?: number,         // 种群规模，默认 20（越大越慢）
 *   generations?: number,        // 迭代代数，默认 10
 *   mutationRate?: number,       // 变异概率 0~1，默认 0.5
 *   names?, onProgress?,
 * }
 * @returns {Promise<{baseDamage, bestDamage, gain, bestUbExec, history}>}
 */
async function optimizeGenetic(opts) {
  const simulateFn = opts.simulateFn;
  const batchSimulateFn = opts.batchSimulateFn;
  const buildRequest = opts.buildRequest;
  const popSize = opts.population != null ? opts.population : 20;
  const gens = opts.generations != null ? opts.generations : 10;
  const mutRate = opts.mutationRate != null ? opts.mutationRate : 0.5;
  const names = opts.names || DEFAULT_NAMES;
  const onProgress = opts.onProgress || (() => {});
  const seed = opts.seed != null ? opts.seed : 666;
  const shouldStop = opts.shouldStop || (() => false);

  // 简易随机数（可复现）
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const randInt = (a, b) => a + Math.floor(rnd() * (b - a + 1));

  // 归一化初始帧：取整错开（消除浮点+同帧冲突）
  const baseRows = roundAndStagger(opts.ubExec || []);
  const bossRow = (opts.ubExec && opts.ubExec[5])
    ? opts.ubExec[5].map((x) => Math.round(x))
    : [];

  // 单个个体评估（兼容路径：无 batchSimulateFn 时逐次调用 simulateFn）
  const simDmg = async (ubList) => {
    const r = await simulateFn(buildRequest(ubList.concat([bossRow])));
    if (!r || r.success === false) throw new Error('模拟失败: ' + (r && r.message ? r.message : '未知错误'));
    if (isDeadResult(r)) return -Infinity;  // 暴毙/未打满：视为无效个体
    return r.totalDamage;
  };

  // 批量评估多个个体：一次提交，读 currentDamage/totalDamage，暴毙返回 -Infinity
  const simDmgBatch = async (ubLists) => {
    if (!batchSimulateFn) {
      // 无批量函数：逐个回退
      const out = [];
      for (const u of ubLists) out.push(await simDmg(u));
      return out;
    }
    const reqs = ubLists.map((u) => {
      const req = buildRequest(u.concat([bossRow]));
      req.NeedOnceResult = true;  // 让摸轴器返回 battleResult/battleFrames，才能判暴毙
      return req;
    });
    const results = await batchSimulateFn(reqs);
    return results.map((r) => {
      if (!r || r.success === false) return -1;
      if (isDeadResult(r)) return -Infinity;
      return (r.currentDamage != null) ? r.currentDamage : r.totalDamage;
    });
  };

  // 个体 = 5 角色帧数组（不含 boss）
  const clone = (ind) => ind.map((r) => r.slice());

  // 校验个体合法性：单调递增 + 帧范围 [0,5400]
  const valid = (ind) => ind.every((r) =>
    r.every((f) => f >= 0 && f <= 5400) &&
    r.every((f, i) => i === 0 || f > r[i - 1])
  );

  // 变异：随机微调 / 插刀 / 删刀
  const mutate = (ind) => {
    const c = clone(ind);
    const op = rnd();
    if (op < 0.6) {
      // 帧微调：随机某角色某刀 ±随机帧（1~30）
      const ri = randInt(0, c.length - 1);
      if (c[ri].length === 0) return c;
      const fi = randInt(0, c[ri].length - 1);
      const d = randInt(1, 30) * (rnd() < 0.5 ? -1 : 1);
      c[ri][fi] += d;
    } else if (op < 0.8) {
      // 插刀：随机某角色插入一刀（帧取该角色现有刀区间内的随机值）
      const ri = randInt(0, c.length - 1);
      const lo = c[ri].length ? c[ri][0] - 60 : 0;
      const hi = c[ri].length ? c[ri][c[ri].length - 1] + 60 : 5400;
      const f = randInt(Math.max(0, lo), Math.min(5400, hi));
      c[ri].push(f);
    } else {
      // 删刀：随机某角色删一刀（至少保留1刀）
      const ri = randInt(0, c.length - 1);
      if (c[ri].length <= 1) return c;
      c[ri].splice(randInt(0, c[ri].length - 1), 1);
    }
    // 排序 + 去重 + 校验
    c.forEach((r) => { r.sort((a, b) => a - b); });
    // 去重（同角色同帧）
    for (let i = 0; i < c.length; i++) c[i] = Array.from(new Set(c[i]));
    return valid(c) ? c : ind;
  };

  // 初始化种群：1 个种子 + (popSize-1) 个变异个体
  const population = [{ ind: clone(baseRows), dmg: null }];
  for (let i = 1; i < popSize; i++) {
    population.push({ ind: mutate(baseRows), dmg: null });
  }

  const baseDamage = await simDmg(baseRows);
  population[0].dmg = baseDamage;
  onProgress(`[遗传搜索] 基线伤害: ${(baseDamage / 1e4).toFixed(1)}w，种群 ${popSize}，代数 ${gens}`);

  let bestInd = clone(baseRows);
  let bestDamage = baseDamage;
  const history = [{ gen: 0, best: baseDamage }];

  for (let g = 0; g < gens; g++) {
    // 优雅停止：每代开始前检查取消标志
    if (shouldStop()) {
      onProgress(`[遗传搜索] 已收到停止请求，在第 ${g}/${gens} 代中止，返回当前最优 ${(bestDamage / 1e4).toFixed(1)}w`);
      return {
        baseDamage,
        bestDamage,
        gain: bestDamage - baseDamage,
        bestUbExec: bestInd.concat([bossRow]),
        history,
        cancelled: true,
        note: '遗传搜索（已中途停止，保留当前最优）',
      };
    }
    // 评估所有未评估个体（批量模式一次提交，逐个回退到单次）
    const pending = population.filter((p) => p.dmg == null);
    if (pending.length) {
      const dmgs = await simDmgBatch(pending.map((p) => p.ind));
      pending.forEach((p, k) => { p.dmg = dmgs[k]; });
    }
    // 找当代最优
    population.sort((a, b) => (b.dmg || 0) - (a.dmg || 0));
    const genBest = population[0];
    if (genBest.dmg > bestDamage) {
      const prevDmg = bestDamage;
      const prevInd = clone(bestInd);
      bestDamage = genBest.dmg;
      bestInd = clone(genBest.ind);
      // 帧级增益明细：对比新旧最优，diff 出每处帧变化
      const diffs = [];
      for (let i = 0; i < bestInd.length; i++) {
        const oldR = prevInd[i] || [];
        const newR = bestInd[i] || [];
        const maxLen = Math.max(oldR.length, newR.length);
        for (let k = 0; k < maxLen; k++) {
          const o = oldR[k];
          const n = newR[k];
          if (o == null || n == null) {
            diffs.push(`${names[i] || ('角色' + (i + 1))} 第${k + 1}刀 ${o == null ? '新增' : '删除'}（${o == null ? n : o}帧）`);
          } else if (o !== n) {
            diffs.push(`${names[i] || ('角色' + (i + 1))} 第${k + 1}刀 ${o}→${n}帧`);
          }
        }
      }
      const gainKw = (bestDamage - prevDmg) / 1e4;
      onProgress(`[遗传搜索] 新最优 +${gainKw.toFixed(1)}w${diffs.length ? '：' + diffs.join('；') : ''}`);
    }
    history.push({ gen: g + 1, best: bestDamage });
    onProgress(`[遗传搜索] 第${g + 1}/${gens}代，当前最优 ${(bestDamage / 1e4).toFixed(1)}w（种群最优 ${(genBest.dmg / 1e4).toFixed(1)}w）`);

    // 下一代：精英保留 top 20% + 交叉/变异填充
    const eliteCount = Math.max(2, Math.floor(popSize * 0.2));
    const next = [];
    for (let i = 0; i < eliteCount; i++) {
      next.push({ ind: clone(population[i].ind), dmg: population[i].dmg });
    }
    // 交叉 + 变异填充剩余
    while (next.length < popSize) {
      // 选两个父代（从 top 50% 里随机）
      const pool = population.slice(0, Math.max(1, Math.floor(popSize * 0.5)));
      const p1 = pool[randInt(0, pool.length - 1)];
      const p2 = pool[randInt(0, pool.length - 1)];
      // 交叉：逐角色随机继承父代某角色
      const childInd = p1.ind.map((r, i) =>
        (rnd() < 0.5 ? r.slice() : (p2.ind[i] || r).slice())
      );
      childInd.forEach((r) => r.sort((a, b) => a - b));
      // 变异
      const child = rnd() < mutRate ? mutate(childInd) : childInd;
      next.push({ ind: child, dmg: null });
    }
    population.length = 0;
    population.push(...next);
  }

  // 兜底：若最优未超过基线（或基线就暴毙导致 baseDamage 为 -Infinity 时不适用），回退基线轴
  if (!(bestDamage > baseDamage)) {
    onProgress(`[遗传搜索] 最优 ${(bestDamage / 1e4).toFixed(1)}w 未超过基线 ${(baseDamage / 1e4).toFixed(1)}w，回退基线轴`);
    bestDamage = baseDamage;
    bestInd = clone(baseRows);
  }

  return {
    baseDamage,
    bestDamage,
    gain: bestDamage - baseDamage,
    bestUbExec: bestInd.concat([bossRow]),
    history,
    note: '遗传搜索（种群进化，精英保留 + 变异 + 交叉）',
  };
}

/**
 * 混合优化（遗传全局 + 逐帧精修 + 插删刀）。
 *
 * 动机：逐帧优化是「单调贪心」，每刀只在相邻刀夹出的窄区间里 ±delta 爬坡、且只接受
 *   伤害提升，因此一旦最优解需要「先退一步再进两步」或「某刀跳到一个较远的动作窗口」，
 *   贪心就永远走不到（用户观察到的「卡角色动作」）。
 * 遗传搜索能大范围跳变、跳出局部，但收敛慢、末段不够精细。
 * 二者互补：先遗传全局找到「动作窗口」，再逐帧精修把帧压到最细，最后插删刀补漏。
 *
 * @param {Object} opts 同 optimizeGenetic + optimize 的字段
 *   population(30) / generations(20) / mutationRate(0.5) —— 遗传阶段
 *   delta(60) / rounds(3) —— 逐帧精修阶段
 *   fullSetUb / tryBladeCount —— 可选插删刀阶段
 * @returns {Promise<{baseDamage, bestDamage, gain, bestUbExec, history, phases}>}
 */
async function optimizeHybrid(opts) {
  const simulateFn = opts.simulateFn;
  const batchSimulateFn = opts.batchSimulateFn;
  const buildRequest = opts.buildRequest;
  const names = opts.names || DEFAULT_NAMES;
  const onProgress = opts.onProgress || (() => {});
  const popSize = opts.population != null ? opts.population : 30;
  const gens = opts.generations != null ? opts.generations : 20;
  const mutRate = opts.mutationRate != null ? opts.mutationRate : 0.5;
  const delta = opts.delta != null ? opts.delta : 60;
  const rounds = opts.rounds != null ? opts.rounds : 3;
  // AI 启发式阶段：opts.aiChat 传入即启用，aiRound 控制轮数（默认 3）
  const aiChat = opts.aiChat;
  const aiRound = opts.aiRound != null ? opts.aiRound : 3;
  const shouldStop = opts.shouldStop || (() => false);

  const phases = { genetic: null, ai: null, refine: null, blade: null };

  // ---- 阶段1：遗传全局探索（复用 optimizeGenetic 的核心，但显式传参） ----
  onProgress('===== 混合优化 阶段1/3：遗传全局搜索 =====');
  const geneticRes = await optimizeGenetic({
    simulateFn, batchSimulateFn, buildRequest, ubExec: opts.ubExec,
    population: popSize, generations: gens, mutationRate: mutRate,
    names, onProgress, shouldStop,
  });
  phases.genetic = {
    baseDamage: geneticRes.baseDamage,
    bestDamage: geneticRes.bestDamage,
  };
  if (geneticRes.cancelled) {
    onProgress('[混合] 遗传阶段已停止，直接返回当前最优');
    return {
      baseDamage: geneticRes.baseDamage,
      bestDamage: geneticRes.bestDamage,
      gain: geneticRes.gain,
      bestUbExec: geneticRes.bestUbExec,
      history: geneticRes.history,
      phases,
      cancelled: true,
      note: '混合优化（遗传阶段中途停止，保留当前最优）',
    };
  }
  onProgress(`[混合] 遗传阶段完成：${(geneticRes.baseDamage / 1e4).toFixed(1)}w → ${(geneticRes.bestDamage / 1e4).toFixed(1)}w`);

  // 遗传输出已含 Boss 第6行，剥离前5行作为逐帧精修起点
  const gaRows = geneticRes.bestUbExec.slice(0, 5);
  const bossRow = (geneticRes.bestUbExec[5] || []).map((x) => Math.round(x));

  // ---- 阶段2：AI 启发式（可选，让 AI 从遗传结果出发提出「跳出局部」的候选改动） ----
  let afterAiUb = gaRows.map((r) => r.slice());
  let afterAiDamage = geneticRes.bestDamage;
  let aiChanges = [];
  if (aiChat) {
    onProgress('===== 混合优化 阶段2/4：AI 启发式（' + aiRound + ' 轮） =====');
    try {
      const aiRes = await optimizeWithAI({
        simulateFn, buildRequest,
        ubExec: gaRows.concat([bossRow]),
        names,
        aiChat,
        maxRound: aiRound,
        preserveFloat: true, // 遗传已是整数帧
        shouldStop,
        onProgress: (m) => onProgress('[AI] ' + m),
      });
      if (aiRes.cancelled) {
        onProgress('[AI] AI 启发式阶段已停止，直接返回当前最优');
        return {
          baseDamage: geneticRes.baseDamage,
          bestDamage: aiRes.bestDamage > geneticRes.bestDamage ? aiRes.bestDamage : geneticRes.bestDamage,
          gain: 0,
          bestUbExec: (aiRes.bestDamage > geneticRes.bestDamage ? aiRes.bestUbExec : geneticRes.bestUbExec),
          history: geneticRes.history,
          phases,
          cancelled: true,
          note: '混合优化（AI 启发式阶段中途停止）',
        };
      }
      if (aiRes.bestDamage > geneticRes.bestDamage) {
        afterAiUb = aiRes.bestUbExec.slice(0, 5);
        afterAiDamage = aiRes.bestDamage;
        aiChanges = aiRes.aiChanges || [];
        phases.ai = { improved: true, bestDamage: aiRes.bestDamage, changes: aiChanges.length };
        onProgress(`[AI] 启发式阶段完成：${(geneticRes.bestDamage / 1e4).toFixed(1)}w → ${(aiRes.bestDamage / 1e4).toFixed(1)}w（${aiChanges.length} 处改动）`);
      } else {
        phases.ai = { improved: false, bestDamage: geneticRes.bestDamage };
        onProgress('[AI] AI 建议无提升，沿用遗传结果');
      }
    } catch (err) {
      phases.ai = { error: err.message };
      onProgress('[AI] AI 启发式失败: ' + err.message + '（跳过，沿用遗传结果）');
    }
  }

  // ---- 阶段3：逐帧精修（贪婪 ±delta，把遗传/AI 结果压到局部最细） ----
  onProgress('===== 混合优化 阶段' + (aiChat ? '3/4' : '2/3') + '：逐帧精修（±' + delta + '帧） =====');
  // 遗传结果是整数帧，逐帧精修用 preserveFloat=false（走 roundAndStagger，但已是整数，直接保留）
  const refineRes = await optimize({
    simulateFn, batchSimulateFn, buildRequest,
    ubExec: afterAiUb.concat([bossRow]),
    rounds, delta, threshold: 1000,
    names, preserveFloat: true, // 遗传已是整数帧，preserveFloat 避免再取整（无副作用）
    shouldStop,
    onProgress: (m) => onProgress('[精修] ' + m),
  });
  phases.refine = {
    baseDamage: refineRes.baseDamage,
    bestDamage: refineRes.bestDamage,
  };
  if (refineRes.cancelled) {
    onProgress('[混合] 精修阶段已停止，直接返回当前最优');
    return {
      baseDamage: geneticRes.baseDamage,
      bestDamage: refineRes.bestDamage,
      gain: refineRes.bestDamage - geneticRes.baseDamage,
      bestUbExec: refineRes.bestUbExec,
      history: geneticRes.history,
      phases,
      cancelled: true,
      note: '混合优化（逐帧精修阶段中途停止，保留当前最优）',
    };
  }
  onProgress(`[混合] 精修阶段完成：${(refineRes.baseDamage / 1e4).toFixed(1)}w → ${(refineRes.bestDamage / 1e4).toFixed(1)}w`);

  let finalRes = {
    baseDamage: geneticRes.baseDamage,
    bestDamage: refineRes.bestDamage,
    bestUbExec: refineRes.bestUbExec,
  };

  // ---- 阶段4：插删刀（可选） ----
  if (opts.tryBladeCount && Array.isArray(opts.fullSetUb)) {
    onProgress('===== 混合优化 阶段' + (aiChat ? '4/4' : '3/3') + '：插删刀补漏 =====');
    try {
      const bc = await optimizeBladeCount({
        simulateFn, buildRequest,
        bestUbExec: refineRes.bestUbExec,
        fullSetUb: opts.fullSetUb,
        names, onProgress,
      });
      if (bc.improved) {
        const finalReq = buildRequest(bc.ubExec);
        const finalR = await simulateFn(finalReq);
        finalRes = {
          baseDamage: geneticRes.baseDamage,
          bestDamage: finalR.totalDamage,
          bestUbExec: bc.ubExec,
          bladeChanges: bc.changes,
        };
        phases.blade = { improved: true, bestDamage: finalR.totalDamage };
        onProgress(`[混合] 插删刀完成，共 ${bc.changes.length} 处改动，最优 ${(finalR.totalDamage / 1e4).toFixed(1)}w`);
      } else {
        phases.blade = { improved: false };
        onProgress('[混合] 各角色刀数已达满刀上限，无插删空间');
      }
    } catch (err) {
      onProgress('[混合] 插删刀检查失败: ' + err.message + '（跳过）');
    }
  }

  finalRes.gain = finalRes.bestDamage - finalRes.baseDamage;
  finalRes.history = geneticRes.history;
  finalRes.phases = phases;
  finalRes.aiChanges = aiChanges;
  finalRes.note = '混合优化（遗传全局' + (aiChat ? ' + AI启发式' : '') + ' + 逐帧精修' + (opts.tryBladeCount ? ' + 插删刀' : '') + '）';
  onProgress(`===== 混合优化完成 ===== 最终 ${(finalRes.bestDamage / 1e4).toFixed(1)}w（提升 +${(finalRes.gain / 1e4).toFixed(1)}w）`);
  return finalRes;
}

/**
 * 转语义 UB：把「固定帧轴」转成「语义 UB（条件触发）」描述。
 * 摸轴器的语义 UB 是「满足条件就放」的规则，而非写死帧。这里做的是：
 *   把当前帧轴解析成每角色「第几刀在什么相对时机」的描述，供用户理解/改造为语义规则。
 * 注意：摸轴器语义 UB 的完整数据结构（SemanUBExecTimeData/SemanUBSequenceData）
 *   是闭源二进制格式，这里产出的是「人类可读的语义描述 + 可回填的字段骨架」，
 *   供后续接入摸轴器语义 UB 编辑时使用，不作为可直接写入的最终语义轴。
 *
 * @param {Object} opts { ubExec, names? }
 * @returns {{ description: string, semanSkeleton: Object }}
 */
function toSemanUB(opts) {
  const ubExec = opts.ubExec || [];
  const names = opts.names || DEFAULT_NAMES;
  const lines = [];
  for (let i = 0; i < Math.min(5, ubExec.length); i++) {
    const frames = (ubExec[i] || []).map((x) => Math.round(x));
    if (!frames.length) continue;
    const secs = frames.map((f) => (f / 60).toFixed(1) + 's');
    lines.push(`${names[i]}(P${i + 1}): 第${frames.length}刀，落地 ${secs.join(' / ')}`);
  }
  const description = [
    '语义 UB 描述（当前固定帧轴的语义化）：',
    ...lines,
    '—— 转语义 UB 时，可将「第 N 刀在 Xs」改写为「满足条件时放」的规则（如嘲讽/击退/TP满时放）。',
  ].join('\n');
  // 语义字段骨架（字段名对齐 buildRequest 里的 SemanUBExecTimeData / SemanUBSequenceData）
  const semanSkeleton = {
    useSemanMode: true,
    SemanUBExecTimeData: [],
    SemanUBSequenceData: [],
    note: '语义 UB 完整格式为摸轴器闭源二进制，此骨架仅作占位，需接入摸轴器语义 UB 编辑后回填。',
  };
  return { description, semanSkeleton };
}

module.exports = { register, optimize, optimizeFast, optimizeWithAI, optimizeBladeCount, roundAndStagger, optimizeGenetic, optimizeHybrid, optimizeStar, optimizeExEquip, toSemanUB, scoreSeeds, scoreBatch, markCancelled, makeShouldStop, isDeadResult };
