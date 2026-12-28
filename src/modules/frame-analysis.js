/**
 * frame-analysis.js —— 5400 帧事件 AI 分析模块
 *
 * 职责：
 *   1. 接收 callSimulateTrace 返回的逐帧事件流（TpChangeEvents / HitTraceEvents /
 *      BuffDebuffEvents / SkillExecEvents / ActionProgress / UBTime）。
 *   2. 把 5400 帧的事件流整理成结构化摘要（TP 充能链、伤害来源、增益/减益窗口、
 *      暴击窗口、五人 UB 时序、关键帧标记）。
 *   3. 把摘要拼成喂给 AI 的 prompt，通过 ai.js 的 ai:chat 拿到「这刀为什么打成
 *      这样 + 哪里还能提」的分析报告。
 *
 * 纯函数为主，无 Electron 依赖（aiChat 由调用方注入，便于测试）。
 */

// 一帧战斗帧数上限（90 秒 × 60 帧 = 5400）
const FULL_FRAMES = 5399;

// 摸轴学知识库（《pcr理论初步探索》9 篇提炼），分析时按事件检索注入
const moaxisKb = require('./moaxis-kb');

// 伤害类型名 → 中文
const DAMAGE_TYPE_CN = { ATK: '物理', MGC: '魔法' };

// BuffParamKindName → 中文（常见增减益）
const BUFF_KIND_CN = {
  PHYSICAL_DAMAGE_UP_PERCENT: '物攻↑',
  MAGIC_DAMAGE_UP_PERCENT: '魔攻↑',
  PHYSICAL_DEF_DOWN: '物防↓',
  MAGIC_DEF_DOWN: '魔防↓',
  PHYSICAL_CRITICAL_DAMAGE_RATE: '物暴伤↑',
  MAGIC_CRITICAL_DAMAGE_RATE: '魔暴伤↑',
  PHYSICAL_CRITICAL_RATE: '物暴击↑',
  MAGIC_CRITICAL_RATE: '魔暴击↑',
  LIFE_STEAL: '生命偷取',
  TP_UP: 'TP↑',
  TP_RISE: 'TP上升',
  ATK: '攻击↑',
  MAGIC_STR: '魔攻↑',
  RECEIVE_PHYSICAL_DAMAGE_PERCENT: '受物伤',
  RECEIVE_MAGIC_DAMAGE_PERCENT: '受魔伤',
};

/**
 * 从逐帧事件流整理出结构化摘要。
 * @param {object} trace callSimulateTrace 的返回（含各类事件字段）
 * @param {object} meta 元信息 { names:[角色名×5], totalDamage, battleFrames, seed }
 * @returns {object} 结构化摘要
 */
function buildTraceSummary(trace, meta) {
  const names = (meta && meta.names) || ['角色1', '角色2', '角色3', '角色4', '角色5'];
  const tpEvents = trace.tpChangeEvents || [];
  const hitEvents = trace.hitTraceEvents || [];
  const buffEvents = trace.buffDebuffEvents || [];
  const skillEvents = trace.skillExecEvents || [];
  const ubTime = trace.ubTime || [];
  const progress = trace.actionProgress || null;

  // —— 1. 伤害来源 TOP ——
  // 按「我方角色(LaneIndex 0-4 或 SourceUnitId 匹配)」聚合伤害
  const dmgByLane = [0, 0, 0, 0, 0];
  const critByLane = [0, 0, 0, 0, 0];
  const hitCountByLane = [0, 0, 0, 0, 0];
  const laneIdMap = {}; // SourceUnitId -> lane index（从 ActionProgress.UnitIds 推断）
  if (progress && Array.isArray(progress.UnitIds)) {
    progress.UnitIds.forEach((id, i) => { laneIdMap[id] = i; });
  }
  const unknownLane = -1;
  const laneOf = (id) => (laneIdMap[id] != null ? laneIdMap[id] : unknownLane);

  for (const h of hitEvents) {
    // 只统计「我方」造成的伤害：SourceUnitId 在 UnitIds 里（而非 Boss/enemy）
    const lane = laneOf(h.SourceUnitId);
    if (lane < 0 || lane > 4) continue; // 敌方/Boss 打我方，跳过
    const dmg = Number(h.Damage) || 0;
    dmgByLane[lane] += dmg;
    hitCountByLane[lane] += 1;
    if (h.IsCritical) critByLane[lane] += 1;
  }

  const totalDealt = dmgByLane.reduce((a, b) => a + b, 0);
  const dmgShare = dmgByLane.map((d, lane) => ({
    name: names[lane] || `角色${lane + 1}`,
    lane,
    damage: d,
    pct: totalDealt ? (d / totalDealt * 100).toFixed(1) : '0',
    hits: hitCountByLane[lane],
    crits: critByLane[lane],
  }));

  // —— 2. 五人 UB 时序 ——
  // UBTime 可能是 [f1,f2,...] 平铺，也可能是 [ [每人UB帧], ... ] 嵌套
  const ubLines = [];
  if (Array.isArray(ubTime)) {
    if (ubTime.length && Array.isArray(ubTime[0])) {
      // 嵌套：每人一行
      ubTime.forEach((frames, i) => {
        const fr = (frames || []).map((f) => Math.round(f));
        ubLines.push({ name: names[i] || `角色${i + 1}`, count: fr.length, frames: fr });
      });
    } else {
      // 平铺：无角色信息，仅列帧
      ubLines.push({ name: '全队', count: ubTime.length, frames: ubTime.map((f) => Math.round(f)) });
    }
  }

  // —— 3. TP 充能链（每人 TP 满/跨满关键帧） ——
  const tpReady = []; // {lane,name,frame,skill,energyBefore,energyAfter,overflow}
  for (const e of tpEvents) {
    if (!e.CrossedReady && !e.IsReadyAfter) continue;
    const lane = laneOf(e.TargetUnitId);
    if (lane < 0 || lane > 4) continue;
    tpReady.push({
      lane, name: names[lane], frame: Math.round(e.Frame),
      skill: e.SkillName || '', before: (e.EnergyBefore || 0).toFixed(0),
      after: (e.EnergyAfter || 0).toFixed(0), overflow: (e.OverflowDelta || 0).toFixed(1),
    });
  }
  // 溢出 TP 最多的事件（浪费的充能，AI 关注点）
  const overflowTop = [...tpReady]
    .filter((e) => Number(e.overflow) > 0)
    .sort((a, b) => Number(b.overflow) - Number(a.overflow))
    .slice(0, 8);

  // —— 4. 增益/减益窗口 ——
  // 我方施加在 Boss 身上的减益（物防↓/魔防↓）与施加在我方身上的增益
  const bossDebuffs = []; // 减益（IsBuff=false 且目标为敌人）
  const selfBuffs = [];   // 增益（IsBuff=true）
  for (const b of buffEvents) {
    const isBossTarget = laneOf(b.TargetUnitId) === unknownLane; // 目标不在我方 UnitIds → 是 Boss
    const kind = BUFF_KIND_CN[b.BuffParamKindName] || b.BuffParamKindName || '未知';
    const rec = {
      kind, isBuff: !!b.IsBuff, value: b.Value,
      start: Math.round(b.StartFrame || 0), end: b.EndFrame == null || b.EndFrame < 0 ? 5399 : Math.round(b.EndFrame),
      describe: b.Describe || '',
    };
    if (!b.IsBuff && isBossTarget) bossDebuffs.push(rec);
    else if (b.IsBuff) selfBuffs.push(rec);
  }

  // 减防/易伤类窗口（对伤害提升最关键）
  const keyDebuffs = bossDebuffs.filter((d) => /防|伤|暴|降|偷取/.test(d.kind));

  // —— 5. 暴击窗口 / 跳伤 ——
  const slipHits = hitEvents.filter((h) => h.IsSlipDamage);
  const critTotal = critByLane.reduce((a, b) => a + b, 0);
  const hitTotal = hitCountByLane.reduce((a, b) => a + b, 0);

  return {
    totalDamage: meta && meta.totalDamage,
    battleFrames: meta && meta.battleFrames,
    seed: meta && meta.seed,
    fullFrames: FULL_FRAMES,
    dmgShare: dmgShare.map((d) => ({ name: d.name, damage: Math.round(d.damage), pct: d.pct, hits: d.hits, crits: d.crits })),
    totalDealt: Math.round(totalDealt),
    ubLines,
    tpReady,
    overflowTop,
    bossDebuffs,
    keyDebuffs,
    selfBuffs,
    slipCount: slipHits.length,
    critTotal, hitTotal,
    critRate: hitTotal ? (critTotal / hitTotal * 100).toFixed(1) : '0',
    rawEventCounts: {
      tp: tpEvents.length, hit: hitEvents.length, buff: buffEvents.length, skill: skillEvents.length,
    },
  };
}

/**
 * 把结构化摘要拼成喂给 AI 的分析 prompt。
 * @param {object} summary buildTraceSummary 的返回
 * @param {object} axisMeta 轴元信息 { axisName }
 * @returns {string} prompt
 */
function buildAnalysisPrompt(summary, axisMeta) {
  const names = summary.dmgShare.map((d) => d.name);
  const lines = [];

  lines.push(`你是《公主连结 Re:Dive》公会战的资深摸轴师。下面是一场战斗（90 秒、共 ${FULL_FRAMES + 1} 帧）的逐帧事件结构化摘要。请分析这刀的打法，指出伤害来源、增益利用情况和可改进之处。`);
  lines.push('');
  lines.push(`【基础】总伤害 ${(summary.totalDamage || 0).toLocaleString()}（${summary.battleFrames == null ? '未知' : summary.battleFrames >= FULL_FRAMES ? '打满全场' : '战斗提前结束于 ' + summary.battleFrames + ' 帧'}）`);
  lines.push('');
  lines.push(`【五人伤害占比】`);
  for (const d of summary.dmgShare) {
    lines.push(`  ${d.name}: ${d.damage.toLocaleString()}（${d.pct}%，命中 ${d.hits} 次，暴击 ${d.crits} 次）`);
  }
  lines.push(`  总暴击率约 ${summary.critRate}%`);
  lines.push('');
  lines.push(`【UB 时序】`);
  for (const u of summary.ubLines) {
    lines.push(`  ${u.name}: ${u.count} 发 @ [${u.frames.join(', ')}]`);
  }
  lines.push('');
  lines.push(`【TP 跨满关键帧】（前 ${Math.min(summary.tpReady.length, 20)} 条）`);
  for (const t of summary.tpReady.slice(0, 20)) {
    lines.push(`  帧${t.frame} ${t.name} 通过「${t.skill}」TP ${t.before}→${t.after}${Number(t.overflow) > 0 ? `（溢出 ${t.overflow}）` : ''}`);
  }
  if (summary.overflowTop.length) {
    lines.push(`【TP 溢出最多（浪费的充能）】`);
    for (const t of summary.overflowTop) {
      lines.push(`  帧${t.frame} ${t.name} 溢出 ${t.overflow}（${t.skill}）`);
    }
  }
  lines.push('');
  lines.push(`【Boss 减益/易伤窗口】`);
  for (const d of summary.keyDebuffs.slice(0, 20)) {
    lines.push(`  帧${d.start}~${d.end} ${d.kind} ${d.value > 0 ? '+' : ''}${d.value}`);
  }
  if (summary.slipCount > 0) lines.push(`  （另有 ${summary.slipCount} 次跳伤）`);
  lines.push('');
  // —— 6. 注入摸轴学知识库（按本场事件关键词检索最相关的章节）——
  const kbQuery = [
    'UB 时序 伤害占比 暴击 TP 溢满 充能 破甲 减益 增益 加速 buff 覆盖 窗口 调轴 世界线',
    ...summary.dmgShare.map((d) => d.name),
    ...summary.keyDebuffs.slice(0, 10).map((d) => d.kind),
    ...summary.selfBuffs.slice(0, 10).map((d) => d.kind),
  ].join(' ');
  const kbBlock = moaxisKb.buildKnowledgeContext(kbQuery, { maxSections: 4, maxChars: 5200 });
  if (kbBlock) {
    lines.push('');
    lines.push('【摸轴学知识参考（来自《pcr理论初步探索》摸轴学理论，分析时请对照其中的公式、规则与判断标准）】');
    lines.push(kbBlock);
  }
  lines.push('');
  lines.push(`【请输出一份简洁分析，包含：】`);
  lines.push(`1. 这刀的整体打法特点（谁是主 C、靠什么增益窗口打爆发）；`);
  lines.push(`2. 发现的问题（例如 UB 没吃到减防窗口、TP 溢出浪费、暴击窗口没对齐等），并说明依据（引用上面知识库的规则/公式，如满破重要性、加速只作用于待机、对数盾、t上上限等）；`);
  lines.push(`3. 2~4 条可尝试的改进建议（具体到「谁的第几发 UB 往哪个方向调几帧」）。`);
  lines.push(`请用中文，条理清晰，别啰嗦。`);

  return lines.join('\n');
}

/**
 * 「AI 分析 + 候选优化」的 prompt：在帧摘要基础上，要求 AI 先分析、再给出
 * 可被程序验证的 UB 帧微调候选（JSON）。
 * @param {object} summary buildTraceSummary 的返回
 * @param {object} meta { names, axisText, round, totalRounds, currentDamage }
 * @returns {string}
 */
function buildAnalyzeOptimizePrompt(summary, meta) {
  const m = meta || {};
  const lines = [];
  lines.push('你是《公主连结 Re:Dive》公会战的资深摸轴师 + 轴优化专家。');
  lines.push('下面给出一条当前帧轴，以及这家战斗（90 秒 / ' + (FULL_FRAMES + 1) + ' 帧）的逐帧事件摘要。');
  lines.push('请先分析这刀的问题，然后给出「可立即验证」的 UB 帧微调候选。程序会把候选逐个送进模拟器，只保留伤害确实提升的改动。');
  lines.push('');
  lines.push('【基础】总伤害 ' + (summary.totalDamage || 0).toLocaleString() +
    '（' + (summary.battleFrames == null ? '未知' : summary.battleFrames >= FULL_FRAMES ? '打满全场' : '提前结束于 ' + summary.battleFrames + ' 帧') + '）');
  if (m.round) lines.push('【轮次】第 ' + m.round + '/' + (m.totalRounds || 1) + ' 轮');
  lines.push('');
  if (m.axisText) {
    lines.push('【当前帧轴（P1→P5，每行该角色各发 UB 的落地帧）】');
    lines.push(m.axisText);
    lines.push('');
  }
  lines.push('【五人伤害占比】');
  for (const d of summary.dmgShare) {
    lines.push('  ' + d.name + ': ' + d.damage.toLocaleString() + '（' + d.pct + '%，命中 ' + d.hits + ' 次，暴击 ' + d.crits + ' 次）');
  }
  lines.push('  总暴击率约 ' + summary.critRate + '%');
  lines.push('');
  lines.push('【UB 时序】');
  for (const u of summary.ubLines) {
    lines.push('  ' + u.name + ': ' + u.count + ' 发 @ [' + u.frames.join(', ') + ']');
  }
  lines.push('');
  lines.push('【TP 溢出最多（浪费的充能）】');
  for (const t of (summary.overflowTop || []).slice(0, 8)) {
    lines.push('  帧' + t.frame + ' ' + t.name + ' 溢出 ' + t.overflow + '（' + t.skill + '）');
  }
  lines.push('');
  lines.push('【Boss 减益/易伤窗口】');
  for (const d of (summary.keyDebuffs || []).slice(0, 12)) {
    lines.push('  帧' + d.start + '~' + d.end + ' ' + d.kind + ' ' + (d.value > 0 ? '+' : '') + d.value);
  }
  lines.push('');
  // 知识库（与帧分析同源检索）
  const kbQuery = [
    '调轴 UB 帧 偏移 加速 破甲 充能 TP buff 覆盖 窗口 对齐 贪伤 世界线 满破',
    ...summary.dmgShare.map((d) => d.name),
    ...(summary.keyDebuffs || []).slice(0, 8).map((d) => d.kind),
  ].join(' ');
  const kbBlock = moaxisKb.buildKnowledgeContext(kbQuery, { maxSections: 4, maxChars: 5000 });
  if (kbBlock) {
    lines.push('【摸轴学知识参考（权威理论，分析时请套用）】');
    lines.push(kbBlock);
    lines.push('');
  }
  // 程序侧事件驱动候选（有明确依据，供 AI 优先围绕它们调整/组合）
  if (Array.isArray(m.systemCandidates) && m.systemCandidates.length) {
    lines.push('【系统候选（程序根据帧事件推导，有依据，优先采纳/微调/组合）】');
    for (const s of m.systemCandidates) lines.push('  ' + s);
    lines.push('');
  }
  // 回传试错记录（上一轮已试过的候选及结果，避免重复瞎试）
  if (Array.isArray(m.tried) && m.tried.length) {
    lines.push('【此前已试过的候选与结果（失败的别重复给）】');
    for (const s of m.tried.slice(-14)) lines.push('  ' + s);
    lines.push('');
  }
  lines.push('【输出要求（严格遵守）】');
  lines.push('1) 先用中文写简短分析（≤400 字）：这刀的打法特点、最突出的 2~4 个问题（引用上面知识库的规则/公式）。');
  lines.push('2) 然后给出候选改动（4~10 个，按你认为的提升概率从高到低排）。只调「UB 落地帧」，不给代价极高的改法（例如把一发 UB 挪上千帧）。');
  lines.push('3) 候选支持两种形式：单发平移，或多刀组合（会一起生效后再整体验证）：');
  lines.push('```json');
  lines.push('{"candidates":[{"charIndex":0,"pos":1,"delta":2},{"moves":[{"charIndex":2,"pos":0,"delta":-4},{"charIndex":0,"pos":1,"delta":6}]}]}');
  lines.push('```');
  lines.push('字段：charIndex 0~4（P1→P5）；pos 是该角色 UB 列表的 0 基下标（0=第 1 发）；delta 是帧偏移（整数，±1~±60 为宜，不要超过 ±300）。');
  lines.push('约束：改完同一角色内部 UB 必须仍严格递增（不能越过前/后一发）；第一发不能小于 1；不能超过 5399；同一候选里不能重复改同一 (charIndex,pos)。');
  lines.push('4) 若下面「系统候选」已经是某条明确机制（TP 溢出/窗口未对齐），请优先围绕它们调整数值或补充组合候选，不要另起炉灶瞎猜。');
  lines.push('5) 没把握就少给几个候选；json 块内不要有多余文字。');
  return lines.join('\n');
}

/**
 * 把解析出的 candidates（可能是 {charIndex,pos,delta} 或 {moves:[...]}）统一成
 * [{ moves: [{charIndex,pos,delta}], reason? }]
 */
function normalizeCandidates(list) {
  const out = [];
  for (const c of (Array.isArray(list) ? list : [])) {
    if (!c || typeof c !== 'object') continue;
    if (Array.isArray(c.moves)) {
      const moves = c.moves
        .filter((mv) => mv && mv.charIndex != null && mv.pos != null && mv.delta != null)
        .map((mv) => ({ charIndex: Number(mv.charIndex), pos: Number(mv.pos), delta: Number(mv.delta) }));
      if (moves.length) out.push({ moves, reason: c.reason || '组合' });
    } else if (c.charIndex != null && c.pos != null && c.delta != null) {
      out.push({ moves: [{ charIndex: Number(c.charIndex), pos: Number(c.pos), delta: Number(c.delta) }], reason: c.reason || '单发' });
    }
  }
  return out;
}

/**
 * 在一个 5 行帧轴副本上应用一组 moves，返回新帧轴（不合法返回 null：越界/乱序/重复改同一处）。
 */
function applyMoves(ub5, moves) {
  const trial = (ub5 || []).map((r) => r.slice());
  const touched = new Set();
  for (const mv of (moves || [])) {
    const ri = Number(mv.charIndex), pos = Number(mv.pos), delta = Number(mv.delta);
    if (!Number.isInteger(ri) || ri < 0 || ri >= 5) return null;
    if (!Number.isInteger(pos) || pos < 0 || pos >= trial[ri].length) return null;
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 300) return null;
    const key = ri + ':' + pos;
    if (touched.has(key)) return null;
    touched.add(key);
    trial[ri][pos] = Math.round(trial[ri][pos] + delta);
  }
  for (let i = 0; i < 5; i++) {
    for (let p = 0; p < trial[i].length; p++) {
      if (trial[i][p] < 1 || trial[i][p] > 5399) return null;
      if (p > 0 && trial[i][p] <= trial[i][p - 1]) return null;
    }
  }
  return trial;
}

/**
 * 程序侧「事件驱动候选」：直接从帧事件摘要里算出有依据的精确改动，不靠 AI 盲猜。
 *   1) TP 溢出：某发 UB 在充电事件后 0~30 帧内释放，且该次充电发生溢出
 *      → 把这发 UB 挪到充电帧之前（delta = 充电帧-1 - UB帧）
 *   2) 窗口未对齐：某发 UB 不在任何关键减益/易伤窗口内，但下一个窗口在 1~90 帧后就开
 *      → 把它挪到该窗口起点
 * 返回 [{ moves, reason }]（已去重、限量）
 */
function deriveEventCandidates(summary, ub5) {
  const out = [];
  const seen = new Set();
  const push = (moves, reason) => {
    if (!moves || !moves.length) return;
    const key = JSON.stringify(moves);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ moves, reason });
  };
  const keyOf = (moves) => moves.map((m) => m.charIndex + ':' + m.pos + ':' + m.delta).join('|');

  const ubLines = (summary && summary.ubLines) || [];
  const laneFrames = [];
  for (let i = 0; i < 5; i++) {
    const line = ubLines[i] || ubLines.find((l) => l && l.name);
    laneFrames.push(((ubLines[i] && ubLines[i].frames) || []).map((x) => Math.round(x)));
  }

  // 1) TP 溢出驱动
  const overflows = ((summary && summary.overflowTop) || [])
    .map((o) => ({ ...o, overflow: Number(o.overflow) || 0, frame: Number(o.frame) || 0 }))
    .filter((o) => o.overflow >= 30 && o.frame > 0)
    .sort((a, b) => b.overflow - a.overflow);
  for (const o of overflows) {
    // 找溢出对应的角色行（按名字匹配，找不到就把 name 当 lane index 试）
    let lane = -1;
    for (let i = 0; i < 5; i++) {
      if (ubLines[i] && ubLines[i].name === o.name) { lane = i; break; }
    }
    if (lane < 0) continue;
    const frames = laneFrames[lane];
    // 找帧号 >= 充电帧 且 与之相差 <= 30 帧的那发 UB
    for (let p = 0; p < frames.length; p++) {
      const f = frames[p];
      if (f >= o.frame && f - o.frame <= 30) {
        const delta = (o.frame - 1) - f;
        if (delta <= -1 && delta >= -300) {
          push([{ charIndex: lane, pos: p, delta }], `TP溢出 ${o.overflow.toFixed(0)}：${o.name} 第${p + 1}发(${f})紧接充电(${o.frame})，前移 ${delta} 帧避开溢出`);
        }
      }
    }
  }

  // 2) 窗口未对齐驱动（易伤/减防等关键窗口）
  const wins = ((summary && summary.keyDebuffs) || [])
    .map((w) => ({ start: Number(w.start) || 0, end: Number(w.end) || 5399, kind: w.kind || '' }))
    .filter((w) => w.end > w.start)
    .sort((a, b) => a.start - b.start);
  if (wins.length) {
    let added = 0;
    for (let lane = 0; lane < 5 && added < 8; lane++) {
      const frames = laneFrames[lane];
      for (let p = 0; p < frames.length && added < 8; p++) {
        const f = frames[p];
        const inside = wins.some((w) => f >= w.start && f <= w.end);
        if (inside) continue;
        const next = wins.find((w) => w.start > f && w.start - f <= 90);
        if (!next) continue;
        const delta = next.start - f;
        if (delta < 1 || delta > 90) continue;
        push([{ charIndex: lane, pos: p, delta }], `窗口未对齐：${lane + 1}号位 第${p + 1}发(${f})在关键窗口外，下一个窗口 ${next.start} 起（${next.kind}），对齐 +${delta} 帧`);
        added++;
      }
    }
  }
  // 去重（按 move key）
  const uniq = [];
  const seen2 = new Set();
  for (const c of out) {
    const k = keyOf(c.moves);
    if (seen2.has(k)) continue;
    seen2.add(k);
    uniq.push(c);
  }
  return uniq.slice(0, 10);
}

/**
 * 从 AI 回复里解析出分析文字 + 候选改动列表。
 * @param {string} reply
 * @returns {{analysis:string, candidates:Array}}
 */
function parseAnalyzeOptimizeReply(reply) {
  const text = String(reply || '');
  let jsonBlock = null;
  const fences = [...text.matchAll(/```(?:json|jsonc)?\s*([\s\S]*?)```/gi)];
  for (let i = fences.length - 1; i >= 0; i--) {
    const s = fences[i][1].trim();
    if (s.includes('candidates')) { jsonBlock = s; break; }
  }
  if (!jsonBlock) {
    // 兜底：从最后一个 "candidates" 往前找花括号，做平衡括号扫描（容忍嵌套对象）
    const idx = text.lastIndexOf('"candidates"');
    if (idx >= 0) {
      let start = -1;
      for (let i = idx; i >= 0; i--) { if (text[i] === '{') { start = i; break; } }
      if (start >= 0) {
        let depth = 0, inStr = false, esc = false, end = -1;
        for (let i = start; i < text.length; i++) {
          const ch = text[i];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
          } else if (ch === '"') inStr = true;
          else if (ch === '{') depth++;
          else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
        }
        if (end > start) jsonBlock = text.slice(start, end + 1);
      }
    }
  }
  let candidates = [];
  if (jsonBlock) {
    try {
      const obj = JSON.parse(jsonBlock);
      if (Array.isArray(obj.candidates)) candidates = obj.candidates;
    } catch (e) {
      // 容忍尾随逗号等小问题：再试一次去尾逗号
      try {
        const fixed = jsonBlock.replace(/,\s*\]/g, ']').replace(/,\s*\}/g, '}');
        const obj = JSON.parse(fixed);
        if (Array.isArray(obj.candidates)) candidates = obj.candidates;
      } catch (_) { /* 解析失败：候选为空 */ }
    }
  }
  const analysis = text.replace(/```(?:json|jsonc)?[\s\S]*?```/gi, '').trim();
  return { analysis, candidates };
}

/**
 * 「AI 分析 → 自动验证优化」主流程：
 *   每轮：带逐帧事件模拟 → 整理摘要 → AI 分析 + 给候选 RB 帧改动 → 逐个模拟验证 → 保留提升项
 * 循环 maxRound 轮，直到 AI 不再给出改动或候选都无提升/被停止。
 *
 * @param {object} opts
 *   { callSimulateTrace, simulateFn, buildRequest, ubExec, names, aiChat,
 *     maxRound, shouldStop, onProgress, seed }
 * @returns {Promise<object>} { baseDamage, bestDamage, gain, bestUbExec, analysis, changes, rounds, cancelled, dead, error }
 */
async function analyzeAndOptimize(opts) {
  const {
    callSimulateTrace, simulateFn, batchSimulateFn, buildRequest, ubExec, names, aiChat,
    maxRound, shouldStop, onProgress, seed,
  } = opts || {};
  const onProg = onProgress || (() => {});
  const stop = shouldStop || (() => false);
  const nm = (names || []).slice(0, 5);
  const maxR = Math.max(1, Number(maxRound) || 2);

  let bestUb5 = (ubExec || []).slice(0, 5).map((r) => (r || []).map((x) => Number(x)));
  const bossRow = (ubExec && ubExec[5]) ? ubExec[5].map((x) => Number(x)) : [];
  const fullUb = (u5) => u5.concat([bossRow]);

  // 批量模拟（优先用 batch；没有就退化逐发串行）
  const evalBatch = async (reqs) => {
    if (!reqs.length) return [];
    if (typeof batchSimulateFn === 'function') {
      try { return await batchSimulateFn(reqs); }
      catch (e) { onProg('[验证] 批量模拟失败: ' + e.message); return reqs.map(() => ({ success: false })); }
    }
    const out = [];
    for (const r of reqs) {
      try { out.push(await simulateFn(r)); } catch (e) { out.push({ success: false }); }
    }
    return out;
  };

  let baseDamage = null;
  let bestDamage = null;
  let baseDead = false;
  let analysis = '';
  const changes = [];
  let roundsDone = 0;
  let cancelled = false;
  const triedHistory = [];   // 跨轮回传的试错记录（D）

  const describeMoves = (moves) => (moves || []).map((mv) =>
    `${nm[mv.charIndex] || ('P' + (mv.charIndex + 1))}#${mv.pos + 1}${mv.delta > 0 ? '+' : ''}${mv.delta}`
  ).join(', ');

  for (let round = 0; round < maxR; round++) {
    if (stop()) { cancelled = true; break; }
    roundsDone = round + 1;
    onProg(`===== AI 分析 → 尝试优化：第 ${round + 1}/${maxR} 轮 =====`);

    // 1) 带逐帧事件模拟当前轴
    const req = buildRequest(fullUb(bestUb5));
    req.NeedOnceResult = true;
    const trace = await callSimulateTrace(req, 90);
    if (!trace || trace.success === false) {
      throw new Error('模拟失败: ' + ((trace && trace.message) || '未知错误'));
    }
    const dmg = Number(trace.totalDamage) || 0;
    const dead = (trace.battleResult != null && trace.battleResult !== 2)
      || (trace.battleFrames != null && trace.battleFrames < FULL_FRAMES);
    if (round === 0) { baseDamage = dmg; baseDead = dead; }
    if (dead) {
      onProg('[分析] ⚠ 当前轴暴毙/未打满（battleFrames=' + trace.battleFrames + '），伤害不可信');
      if (round === 0) {
        return {
          baseDamage: dmg, bestDamage: dmg, gain: 0, bestUbExec: fullUb(bestUb5),
          analysis: '', changes: [], rounds: roundsDone, cancelled: false, dead: true,
          error: '当前轴暴毙/未打满，无法作为优化起点',
        };
      }
      break;
    }
    if (bestDamage == null || dmg > bestDamage) bestDamage = dmg;

    // 2) 摘要 + 程序侧事件驱动候选（A） + AI 分析/候选
    const summary = buildTraceSummary(trace, {
      names: nm,
      totalDamage: dmg,
      battleFrames: trace.battleFrames,
      seed: seed != null ? seed : 666,
    });
    const eventCands = deriveEventCandidates(summary, bestUb5);
    const axisText = nm.map((n, i) => `${n}(P${i + 1}): [${(bestUb5[i] || []).join(', ')}]`).join('\n');
    const prompt = buildAnalyzeOptimizePrompt(summary, {
      names: nm, axisText, round: round + 1, totalRounds: maxR, currentDamage: dmg,
      systemCandidates: eventCands.map((c, i) => `${i + 1}. ${describeMoves(c.moves)}  // ${c.reason}`),
      tried: triedHistory,
    });
    onProg('[分析] 请求 AI 分析并提出候选改动...');
    let reply = '';
    try {
      reply = await aiChat([{ role: 'user', content: prompt }]);
    } catch (err) {
      onProg('[分析] AI 调用失败: ' + err.message + '（跳过 AI 候选，仅验证系统事件候选）');
      reply = '';
    }
    const parsed = parseAnalyzeOptimizeReply(reply);
    if (parsed.analysis) {
      analysis = parsed.analysis;
      onProg('[AI 分析]\n' + parsed.analysis);
    }

    // 合并候选：事件驱动优先 + AI 候选（支持单发 / 多刀组合），按 moves 去重
    const aiCands = normalizeCandidates(parsed.candidates);
    const allCands = [];
    const seenKey = new Set();
    for (const c of [...eventCands, ...aiCands]) {
      const key = c.moves.map((m) => m.charIndex + ':' + m.pos + ':' + m.delta).sort().join('|');
      if (seenKey.has(key)) continue;
      seenKey.add(key);
      allCands.push(c);
    }
    onProg(`[候选] 事件驱动 ${eventCands.length} 个 + AI ${aiCands.length} 个 → 去重后 ${allCands.length} 个`);
    if (eventCands.length) {
      onProg('[事件候选]\n' + eventCands.map((c, i) => `  ${i + 1}. ${describeMoves(c.moves)} ← ${c.reason}`).join('\n'));
    }
    if (!allCands.length) { onProg('[候选] 无可用候选，结束'); break; }

    // 3) 批量验证（B）：所有候选在「当前最优轴」上应用后一次性批量模拟
    const trials = [];
    for (const c of allCands) {
      const ub = applyMoves(bestUb5, c.moves);
      if (!ub) { triedHistory.push(`${describeMoves(c.moves)} → 非法(越界/乱序/重复改同一处)`); continue; }
      trials.push({ c, ub });
    }
    if (!trials.length) { onProg('[验证] 所有候选均不合法（越界/乱序），结束'); break; }

    const reqs = trials.map((t) => {
      const r = buildRequest(fullUb(t.ub));
      r.NeedOnceResult = true;
      return r;
    });
    const resArr = await evalBatch(reqs);
    const evalList = trials.map((t, i) => {
      const r = resArr[i] || {};
      const d = Number(r.totalDamage) || 0;
      const isDead = r.success === false
        || (r.battleResult != null && r.battleResult !== 2)
        || (r.battleFrames != null && r.battleFrames < FULL_FRAMES);
      return { ...t, damage: d, dead: isDead };
    });
    // D：记录本轮试错明细，回传下一轮（避免 AI 重复猜）
    for (const e of evalList) {
      const desc = describeMoves(e.c.moves);
      if (e.dead) triedHistory.push(`${desc} → 暴毙/失败`);
      else if (e.damage > bestDamage) triedHistory.push(`${desc} → ${(e.damage / 1e4).toFixed(1)}w（有提升）`);
      else triedHistory.push(`${desc} → ${(e.damage / 1e4).toFixed(1)}w（无提升）`);
    }

    const improved = evalList.filter((e) => !e.dead && e.damage > bestDamage)
      .sort((a, b) => b.damage - a.damage);
    if (!improved.length) { onProg('[采纳] 本轮候选均无提升，收敛'); break; }

    // 4) 采纳：先取最优单项；再尝试把前几个「互不冲突」的改进项合成多刀组合（C）
    const oldUb5 = bestUb5.map((r) => r.slice());
    let chosen = { ub: improved[0].ub, damage: improved[0].damage, moves: improved[0].c.moves, combined: false };
    if (improved.length >= 2) {
      const topN = improved.slice(0, 5);
      const mergedMoves = [];
      const usedKeys = new Set();
      for (const e of topN) {
        let conflict = false;
        for (const mv of e.c.moves) {
          if (usedKeys.has(mv.charIndex + ':' + mv.pos)) { conflict = true; break; }
        }
        if (conflict) continue;
        for (const mv of e.c.moves) usedKeys.add(mv.charIndex + ':' + mv.pos);
        mergedMoves.push(...mv_copy(e.c.moves));
      }
      if (mergedMoves.length > improved[0].c.moves.length) {
        const mergedUb = applyMoves(oldUb5, mergedMoves);
        if (mergedUb) {
          const mreq = buildRequest(fullUb(mergedUb)); mreq.NeedOnceResult = true;
          let mr = null;
          try { mr = (await evalBatch([mreq]))[0]; } catch (e) { mr = null; }
          const md = Number(mr && mr.totalDamage) || 0;
          const mdead = !mr || mr.success === false
            || (mr.battleResult != null && mr.battleResult !== 2)
            || (mr.battleFrames != null && mr.battleFrames < FULL_FRAMES);
          if (!mdead && md > chosen.damage) {
            chosen = { ub: mergedUb, damage: md, moves: mergedMoves, combined: true };
          }
        }
      }
    }

    bestUb5 = chosen.ub;
    bestDamage = chosen.damage;
    // 按逐刀 diff 记录本次采纳
    for (let i = 0; i < 5; i++) {
      const len = Math.max((oldUb5[i] || []).length, (chosen.ub[i] || []).length);
      for (let p = 0; p < len; p++) {
        const of = (oldUb5[i] && oldUb5[i][p] != null) ? oldUb5[i][p] : null;
        const nf = (chosen.ub[i] && chosen.ub[i][p] != null) ? chosen.ub[i][p] : null;
        if (of !== nf) {
          changes.push({
            round: round + 1, charIndex: i, pos: p,
            oldFrame: of, newFrame: nf,
            delta: (nf != null && of != null) ? nf - of : 0,
            damage: chosen.damage,
          });
        }
      }
    }
    onProg(`[采纳] ${chosen.combined ? '多刀组合' : '单发'} ${describeMoves(chosen.moves)} → ${(chosen.damage / 1e4).toFixed(1)}w`);
  }

  return {
    baseDamage,
    bestDamage,
    gain: (bestDamage || 0) - (baseDamage || 0),
    bestUbExec: fullUb(bestUb5),
    analysis,
    changes,
    rounds: roundsDone,
    cancelled,
    dead: baseDead,
  };
}

// 深拷贝 moves（避免合并时共用对象引用带来意外修改）
function mv_copy(moves) {
  return (moves || []).map((m) => ({ charIndex: m.charIndex, pos: m.pos, delta: m.delta }));
}

/**
 * 完整流程：跑一次带事件的战斗 → 整理摘要 → 喂 AI → 返回报告。
 * @param {object} opts { callSimulateTrace, aiChat, request, names, axisName, provider }
 * @returns {Promise<object>} { summary, prompt, reply, error? }
 */
async function analyzeFrame(opts) {
  const { callSimulateTrace, aiChat, request, names, axisName, provider } = opts;
  const trace = await callSimulateTrace(request, 90);
  const meta = {
    names,
    totalDamage: trace.totalDamage,
    battleFrames: trace.battleFrames,
    seed: request.seed != null ? request.seed : 666,
  };
  const summary = buildTraceSummary(trace, meta);
  const prompt = buildAnalysisPrompt(summary, { axisName });
  let reply = '';
  let aiError = null;
  if (aiChat) {
    try {
      const res = await aiChat({
        provider: provider || 'deepseek',
        messages: [{ role: 'user', content: prompt }],
      });
      if (res && res.ok) reply = res.reply;
      else aiError = (res && res.error) || 'AI 返回异常';
    } catch (e) {
      aiError = e.message;
    }
  }
  return { summary, prompt, reply, error: aiError };
}

/**
 * 注册 IPC 处理器。
 * 依赖 mzq.js 的 callSimulateTrace 和 ai.js 的 chat（通过模块引用注入，避免循环依赖）。
 */
function register(ipcMain) {
  const { callSimulateTrace } = require('./mzq');
  const { PROVIDERS } = require('./ai');

  // 跑一场带逐帧事件的战斗 + AI 分析
  ipcMain.handle('frame:analyze', async (e, opts) => {
    const { request, names, axisName, provider, apiKey, model, baseUrl } = opts || {};
    if (!request) throw new Error('缺少模拟请求');
    // 单场模拟（request 需为单请求对象）
    const trace = await callSimulateTrace(request, 90);
    const meta = {
      names: names || ['角色1', '角色2', '角色3', '角色4', '角色5'],
      totalDamage: trace.totalDamage,
      battleFrames: trace.battleFrames,
      seed: request.seed != null ? request.seed : 666,
    };
    const summary = buildTraceSummary(trace, meta);
    const prompt = buildAnalysisPrompt(summary, { axisName });

    // 调 AI
    const p = PROVIDERS[provider || 'deepseek'];
    let reply = '';
    let aiError = null;
    if (p) {
      try {
        reply = await p.chat({ provider, apiKey, model, baseUrl, messages: [{ role: 'user', content: prompt }] });
      } catch (err) {
        aiError = err.message;
      }
    } else {
      aiError = '未配置 AI 后端，请到「AI 助手」里设置';
    }

    return { summary, prompt, reply, error: aiError };
  });

  // AI 分析 → 自动验证优化（帧摘要 + AI 候选 + 逐个模拟验证，可多轮）
  ipcMain.handle('frame:analyzeOptimize', async (e, opts) => {
    const { request, ubExec, names, provider, apiKey, model, baseUrl, maxRound, taskId, preserveFloat } = opts || {};
    if (!request || !Array.isArray(ubExec)) {
      throw new Error('缺少 request 或 ubExec 参数');
    }
    const { callSimulateBatch } = require('./mzq');
    const { makeShouldStop } = require('./optimize');

    const p = PROVIDERS[provider || 'deepseek'];
    if (!p) throw new Error('未知 AI 后端: ' + (provider || ''));
    const send = (msg) => { try { e.sender.send('optimize:progress', msg); } catch (_) {} };
    const shouldStop = typeof makeShouldStop === 'function' ? makeShouldStop(taskId) : (() => false);

    // buildRequest：把帧轴塞回请求的 UBExecTimeList（保留原请求其余配置）
    const buildRequest = (ubList) => {
      const req = JSON.parse(JSON.stringify(request));
      req.UBExecTimeList = ubList.map((r) => r.map((x) => Number(x)));
      return req;
    };
    // 单个候选验证用「单元素批量」拿 battleResult/battleFrames（callSimulate 单场不回这俩字段）
    const simulateFn = async (req) => {
      const arr = await callSimulateBatch([req]);
      return arr[0];
    };
    const aiChat = async (messages) => p.chat({ provider, apiKey, model, baseUrl, messages });

    return await analyzeAndOptimize({
      callSimulateTrace,
      simulateFn,
      batchSimulateFn: callSimulateBatch,
      buildRequest,
      ubExec,
      names,
      aiChat,
      maxRound,
      shouldStop,
      onProgress: send,
      seed: request.seed != null ? request.seed : 666,
    });
  });
}

module.exports = {
  register,
  buildTraceSummary,
  buildAnalysisPrompt,
  buildAnalyzeOptimizePrompt,
  parseAnalyzeOptimizeReply,
  normalizeCandidates,
  applyMoves,
  deriveEventCandidates,
  analyzeAndOptimize,
  analyzeFrame,
  FULL_FRAMES,
};
