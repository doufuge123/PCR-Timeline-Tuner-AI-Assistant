/**
 * team.js —— 队伍配置模块（选角色 + 设练度 + 配装备）
 *
 * 职责：
 *   1. 从摸轴器数据目录读取角色列表（皮肤 ID → 中文昵称）和全满练度默认值
 *   2. 根据用户选中的角色 + 练度，构建完整的 BattleSimulationRequest
 *
 * 二次开发说明：
 *   - 角色列表来自摸轴器数据目录的 UnitNickNameDic.json（皮肤ID → 昵称）
 *   - 全满练度默认值来自 存档.json 的 PlayerSetting（level364/R39/专武370/属性1000/大师技能MP最高112/职阶全满）
 *   - 要新增「自定义装备 ID」「自定义 EX 装备」等，在 buildUnit / DEFAULT_SETTING 里扩展。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_MZQ_DIR = require('path').join(require('os').homedir(), 'Desktop', '软件', 'PCRCalculator-2.11.1-win-x64', '2.11.1');

// ============ 全满练度默认值（对齐之前做轴时的满练度标准） ============
// 全局（PlayerSetting 层）
const DEFAULT_SETTING = {
  playerLevel: 364,        // 玩家等级
  maxUniqueEqLv: 370,      // 专武上限
  // 属性技能（5 项全 1000）
  talentLevel: { "1": 1000, "2": 1000, "3": 1000, "4": 1000, "5": 1000 },
  // 大师技能（第638个，5级）
  talentSkill: { "638": 5 },
  // 大师技能 MP（MasterSkillNodeLevels，满中满最高 112 级）
  teamSkill: { "112": 1 },
  // 职阶（roleMastery 全满）
  roleMastery: {},
};

// 职阶全满模板：10101~10804 各 [5,5] 或 [5,4]，99999 万能
function buildRoleMastery() {
  const rm = {};
  // 10101~10504 全 [5,5]
  for (let g = 101; g <= 105; g++) {
    for (let i = 1; i <= 4; i++) rm[`${g}0${i}`] = [5, 5];
  }
  // 10601~10804 全 [5,4]（高阶职阶上限 4）
  for (let g = 106; g <= 108; g++) {
    for (let i = 1; i <= 4; i++) rm[`${g}0${i}`] = [5, 4];
  }
  rm['99999'] = [5, 5];
  return rm;
}
DEFAULT_SETTING.roleMastery = buildRoleMastery();

// 单个角色的全满默认值（UnitData 层）
const DEFAULT_UNIT = {
  enemyid: 0,
  level: 364,             // 角色等级
  rarity: 5,              // 星数
  rank: 39,               // 品级（R39）
  equipLevel: [-1, 5, -1, 5, 5, 5], // 6 个装备位强化等级
  skillLevel: [364, 364, 364, 364], // 技能等级（小招1/2/EX/大招 通常跟等级）
  uniqueEqLv: 370,        // 专武等级
  uniqueEq2Lv: -1,        // 专武2（未开放 -1）
  connectRank: 0,
  connectRankLimit: 0,
  uniqueEqPlus: false,    // 专武+
  uniqueEq2Plus: false,
  exEquip: [0, 0, 0],     // EX 装备 ID（0=未装，实际按角色 ExEquipDefault 填）
  exEquipLevel: [5, 5, 5],// EX 装备强化等级
  exEquipSubs: { "0": [0,0,0,0,0,0,0,0], "1": [0,0,0,0,0,0,0,0], "2": [0,0,0,0,0,0,0,0] },
  love: 114514,           // 羁绊（满）
  love2: 8,               // 第二羁绊
};

// ============ 数据缓存 ============
const cache = {
  unitNames: null,   // { "130901": "库露露", ... }
  exEquipDefault: null, // { "130901": [ex1, ex2, ex3], ... } 每个角色的默认 EX 装备
  mzqDir: null,
};

/**
 * 解析摸轴器数据目录，读取角色列表。
 * 角色列表来源：server/Data/StreamingAssets/Datas/UnitNickNameDic.json（皮肤ID → 昵称）
 */
function getMZQDir(exeDir) {
  return exeDir || cache.mzqDir || DEFAULT_MZQ_DIR;
}

function loadUnitNames(dir) {
  if (cache.unitNames && cache.mzqDir === dir) return cache.unitNames;
  const p = path.join(dir, 'server', 'Data', 'StreamingAssets', 'Datas', 'UnitNickNameDic.json');
  let names = {};
  try {
    names = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    // 尝试主程序数据目录
    try {
      const p2 = path.join(dir, 'PCRGuildCalculator_Data', 'StreamingAssets', 'Datas', 'UnitNickNameDic.json');
      names = JSON.parse(fs.readFileSync(p2, 'utf-8'));
    } catch (e2) {
      throw new Error('找不到角色数据文件 UnitNickNameDic.json，请确认摸轴器目录正确');
    }
  }
  cache.unitNames = names;
  cache.mzqDir = dir;
  return names;
}

// 读取存档.json 的 ExEquipDefault / UnitExEquipDefault，用于给角色填默认 EX 装备
function loadExEquipDefault(dir) {
  if (cache.exEquipDefault && cache.mzqDir === dir) return cache.exEquipDefault;
  const p = path.join(dir, '存档.json');
  let exMap = {};   // 角色 ID -> [ex1, ex2, ex3]
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8'));
    // 存档.json 是「键 = JSON字符串」的结构
    const settingKey = Object.keys(raw).find((k) => k.includes('PlayerSetting'));
    if (settingKey) {
      const ps = JSON.parse(raw[settingKey]);
      const unitEx = ps.UnitExEquipDefault || {};
      exMap = unitEx;
    }
  } catch (e) {
    // 存档读不到就留空，exEquip 保持 [0,0,0]
  }
  cache.exEquipDefault = exMap;
  return exMap;
}

/**
 * 判断一个 EX 装备 ID 是否为「会战专用」装备。
 * 会战专用装备（clan_battle_equip_flag=1，名字带【クラン】/【行会】/「金-」）的 ID 尾号固定为：
 *   - 251 → 稀有度 2 星
 *   - 351 → 稀有度 3 星
 * 同 category 的 2 星/3 星 ID 只差尾号（251↔351），前缀完全一致。
 */
function isClanBattleExEquip(id) {
  if (id == null || id === 0) return false;
  const s = String(id);
  return s.endsWith('251') || s.endsWith('351');
}

/**
 * 由某件会战装备 ID，生成同 category 的「另一星级」装备 ID（251↔351 切换）。
 * 例如 4101351 → 4101251（3星→2星），4101251 → 4101351（2星→3星）。
 * 非会战装备返回 null。
 */
function clanExEquipAltStar(id) {
  if (!isClanBattleExEquip(id)) return null;
  const s = String(id);
  if (s.endsWith('351')) return Number(s.slice(0, -3) + '251');
  if (s.endsWith('251')) return Number(s.slice(0, -3) + '351');
  return null;
}

/**
 * 抓取「会战专用 EX 装备」候选清单。
 * 从当前会战队伍（guildPlayerGroupDatas[0].playrCharacters[].exEquip）读取角色已装的会战装备，
 * 对每件会战装备展开「同 category 的 2星/3星」两种候选（星级强化维度）。
 *
 * 返回：
 *   - slots: [[槽1候选], [槽2候选], [槽3候选]]  —— 全局去重候选池
 *   - perUnit: { 角色unitId: [[槽1候选], [槽2候选], [槽3候选]] }  —— 每个角色每槽的候选（含 2星/3星）
 */
function loadExEquipCandidates(dir, opts) {
  const onlyFilled = !!(opts && opts.onlyFilled);  // true=只优化已装槽，候选不含「空装备(0)」
  const p = path.join(dir, '存档.json');
  const slots = [[], [], []];
  const perUnit = {};
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8'));
    const gKey = Object.keys(raw).find((k) => k.includes('GuildSettingData'));
    if (!gKey) return { slots, perUnit };
    const gs = JSON.parse(raw[gKey]);
    const grp = gs.guildPlayerGroupDatas && gs.guildPlayerGroupDatas[0];
    if (!grp) return { slots, perUnit };
    const chars = grp.playerData && grp.playerData.playrCharacters;

    const seenGlobal = new Set();
    const addGlobal = (id) => {
      if (id == null || id === 0) return;
      const s = String(id);
      if (seenGlobal.has(s)) return;
      seenGlobal.add(s);
      if (s.startsWith('41')) slots[0].push(Number(id));
      else if (s.startsWith('42')) slots[1].push(Number(id));
      else if (s.startsWith('43')) slots[2].push(Number(id));
    };

    if (Array.isArray(chars)) {
      for (const c of chars) {
        const ex = Array.isArray(c.exEquip) ? c.exEquip : [0, 0, 0];
        const uid = c.unitId;
        const unitCands = [[], [], []];
        for (let slot = 0; slot < 3; slot++) {
          const curId = ex[slot];
          if (!isClanBattleExEquip(curId)) continue; // 当前槽没装会战装备，跳过（该槽不做会战优化）
          const alt = clanExEquipAltStar(curId);
          // 候选 = 当前星级 + 另一星级（同 category 内 2星/3星）
          // onlyFilled=true 时不加「空装备(0)」：只优化已装槽，空槽保持空、已装槽只在星级间切换
          // onlyFilled=false 时加「空掉(0)」：有时不装这件会战装备反而更好
          const cands = [curId];
          if (alt != null && alt !== curId) cands.push(alt);
          if (!onlyFilled) cands.push(0);
          cands.sort((a, b) => a - b);
          unitCands[slot] = cands;
          cands.forEach(addGlobal);
        }
        // 仅当该角色至少有一槽会战装备时，才记录
        if (unitCands.some((s) => s.length > 0)) {
          perUnit[uid] = unitCands;
        }
      }
    }
  } catch (e) {
    // 读不到就返回空，前端可跳过 EX 装备优化
  }
  // 去重排序
  slots[0] = [...new Set(slots[0])].sort((a, b) => a - b);
  slots[1] = [...new Set(slots[1])].sort((a, b) => a - b);
  slots[2] = [...new Set(slots[2])].sort((a, b) => a - b);
  return { slots, perUnit };
}

// 读取存档.json 里「当前队伍」（guildPlayerGroupDatas[0] 的 5 个角色完整练度）
function loadCurrentTeam(dir) {
  const p = path.join(dir, '存档.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    throw new Error('找不到摸轴器存档.json，请确认摸轴器目录正确');
  }
  const gKey = Object.keys(raw).find((k) => k.includes('GuildSettingData'));
  if (!gKey) throw new Error('存档里找不到公会队伍数据');
  const gs = JSON.parse(raw[gKey]);
  const grp = gs.guildPlayerGroupDatas && gs.guildPlayerGroupDatas[0];
  if (!grp) throw new Error('存档里没有队伍数据');
  const names = loadUnitNames(dir);
  const chars = (grp.playerData?.playrCharacters || []).map((c) => ({
    unitId: c.unitId,
    name: names[String(c.unitId)] || ('角色' + c.unitId),
    level: c.level, rarity: c.rarity, rank: c.rank,
    skillLevel: c.skillLevel || [],
    uniqueEqLv: c.uniqueEqLv ?? 0,
    uniqueEq2Lv: c.uniqueEq2Lv ?? -1,
    uniqueEqPlus: !!c.uniqueEqPlus,
    uniqueEq2Plus: !!c.uniqueEq2Plus,
    exEquip: c.exEquip || [0, 0, 0],
    exEquipLevel: c.exEquipLevel || [0, 0, 0],
    love: c.love || 0, love2: c.love2 || 0,
    connectRank: c.connectRank || 0,
  }));
  // boss 信息：selectedEnemyIDs + currentTurn
  const bossInfo = {
    selectedEnemyIDs: grp.selectedEnemyIDs || [],
    currentTurn: grp.currentTurn || 0,
    currentGuildEnemyNum: grp.currentGuildEnemyNum || 0,
  };
  return { chars, bossInfo };
}

// 读取存档.json 里「已设置过练度」的角色（level>1 或 rank>1），返回完整 UnitData 列表
function loadLeveledUnits(dir) {
  const p = path.join(dir, '存档.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    throw new Error('找不到摸轴器存档.json，请确认摸轴器目录正确');
  }
  // 找到 UnitData 字典键
  const udKey = Object.keys(raw).find((k) => k.includes('UnitData'));
  if (!udKey) throw new Error('存档.json 里找不到角色数据');
  const unitData = JSON.parse(raw[udKey]);
  const names = loadUnitNames(dir);
  const leveled = [];
  for (const [id, u] of Object.entries(unitData)) {
    if (id.startsWith('3')) continue; // 跳过 Boss
    // 只保留「练过」的角色：level>1 或 rank>1 或 uniqueEqLv>0
    if ((u.level || 1) > 1 || (u.rank || 1) > 1 || (u.uniqueEqLv || 0) > 0) {
      leveled.push({
        unitId: parseInt(id, 10),
        name: names[id] || ('角色' + id),
        level: u.level || 1,
        rarity: u.rarity || 1,
        rank: u.rank || 1,
        skillLevel: u.skillLevel || [],
        uniqueEqLv: u.uniqueEqLv || 0,
        uniqueEq2Lv: u.uniqueEq2Lv ?? -1,
        uniqueEqPlus: !!u.uniqueEqPlus,
        uniqueEq2Plus: !!u.uniqueEq2Plus,
        exEquip: u.exEquip || [0, 0, 0],
        exEquipLevel: u.exEquipLevel || [0, 0, 0],
        exEquipSubs: u.exEquipSubs || {},
        equipLevel: u.equipLevel || [-1, -1, -1, -1, -1, -1],
        love: u.love || 0,
        love2: u.love2 || 0,
        connectRank: u.connectRank || 0,
      });
    }
  }
  leveled.sort((a, b) => a.unitId - b.unitId);
  return leveled;
}

function register(ipcMain, state) {
  // 列出所有可玩角色（皮肤ID + 昵称），供前端下拉选择
  ipcMain.handle('team:listUnits', async (e, exeDir) => {
    const dir = getMZQDir(exeDir || state?.mzqPath);
    const names = loadUnitNames(dir);
    // 转成数组，过滤掉明显的 BOSS/未知项（id 以 3 开头的是 Boss，如 304501）
    const list = Object.entries(names)
      .filter(([id, name]) => !id.startsWith('3')) // 排除 Boss（3xxxxx）
      .map(([id, name]) => ({ id: parseInt(id, 10), name }))
      .sort((a, b) => a.id - b.id);
    return list;
  });

  // 返回全满练度默认值（全局 + 单角色），供前端初始化
  ipcMain.handle('team:getDefaults', async () => {
    return {
      setting: JSON.parse(JSON.stringify(DEFAULT_SETTING)),
      unit: JSON.parse(JSON.stringify(DEFAULT_UNIT)),
    };
  });

  // 读取摸轴器存档里「已设置过练度」的角色（复现摸轴器当前角色/练度/装备）
  ipcMain.handle('team:getLeveledUnits', async (e, exeDir) => {
    const dir = getMZQDir(exeDir || state?.mzqPath);
    return loadLeveledUnits(dir);
  });

  // 读取摸轴器存档里「当前队伍」的 5 个角色完整练度 + boss 信息
  ipcMain.handle('team:getCurrentTeam', async (e, exeDir) => {
    const dir = getMZQDir(exeDir || state?.mzqPath);
    return loadCurrentTeam(dir);
  });

  // 构建完整 save 对象（用于生成可导入摸轴器的 xlsx 轴文件）
  // 返回 { save, ubExecTime }，前端改完 UBExecTime 后交给 axis:saveOptimizedAxis 写文件
  ipcMain.handle('team:buildAxisSave', async (e, exeDir, opts) => {
    const dir = getMZQDir(exeDir || state?.mzqPath);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, '存档.json'), 'utf-8'));
    const gKey = Object.keys(raw).find((k) => k.includes('GuildSettingData'));
    const gs = JSON.parse(raw[gKey]);
    const grp = gs.guildPlayerGroupDatas && gs.guildPlayerGroupDatas[0];
    if (!grp) throw new Error('存档里没有队伍数据');
    const save = {
      currentRandomSeed: (opts && opts.seed) != null ? opts.seed : 666,
      playerGroupData: JSON.parse(JSON.stringify(grp)),
      UBExecTime: [],
      totalDamage: 0,
      exceptDamage: 0,
      backDamage: 0,
      exequipImages: null,
      timeLineName: (opts && opts.timeLineName) || null,
      detail: null,
    };
    return save;
  });

  // 根据角色ID列表 + 练度，构建单个角色数据（UnitData）
  ipcMain.handle('team:buildUnit', async (e, exeDir, unitId, override) => {
    const dir = getMZQDir(exeDir || state?.mzqPath);
    const unit = buildUnit(dir, unitId, override || {});
    return unit;
  });

  // 构建完整模拟请求（BattleSimulationRequest）
  // 入参：{ units:[{unitId, ...override}], setting:{...全局练度}, enemyIds:[...], ubExecTime:[[...]x5], mode }
  ipcMain.handle('team:buildRequest', async (e, exeDir, params) => {
    const dir = getMZQDir(exeDir || state?.mzqPath);
    return buildRequest(dir, params);
  });

  // 直接从「导入轴文件」的 playerGroupData 构造模拟请求（保留原轴的练度/天赋/Boss/召唤物等一切配置）。
  // 入参：{ save: <导入轴的完整 save JSON>, ubExecTime: [[...]x6] }
  ipcMain.handle('team:buildRequestFromSave', async (e, save, opts) => {
    return buildRequestFromSave(save, opts);
  });

  // 抓取「会战专用 EX 装备」候选清单（从存档的 PlayerSetting 汇总）。
  // 返回 { slots: [[槽1候选...],[槽2候选...],[槽3候选...]], perUnit: { 角色id: [id1,id2,id3] } }
  ipcMain.handle('team:getExEquipCandidates', async (e, exeDir, opts) => {
    const dir = getMZQDir(exeDir || state?.mzqPath);
    return loadExEquipCandidates(dir, opts);
  });
}

/**
 * 从「导入轴文件」的完整 save 直接构造 BattleSimulationRequest。
 * 与 buildRequest 不同：这里完全复用导入轴里的 playerGroupData，不重新从练度面板 build unit，
 * 从而保留原轴的练度、天赋技能、大师技能、职阶、Boss 配置、召唤物等一切细节。
 *
 * @param {object} save 导入轴的完整 save JSON（含 playerGroupData）
 * @param {object} opts  { ubExecTime?: [[...]x6], seed?: number }
 * @returns {object} BattleSimulationRequest
 */
function buildRequestFromSave(save, opts) {
  const g = save.playerGroupData || {};
  const ub = (opts && opts.ubExecTime) || save.UBExecTime || g.UBExecTimeData || [];
  const seed = (opts && opts.seed) != null ? opts.seed : (save.currentRandomSeed != null ? save.currentRandomSeed : 666);
  return {
    PlayerList: g.playerData ? g.playerData.playrCharacters : [],
    EnemyList: [],
    GuildEnemyList: g.selectedEnemyIDs || [],
    Settings: { ...(g.timeLineData || {}), UseFixedRandomSeed: true, RandomSeed: seed },
    TalentSkillLevels: g.talentLevel || {},
    TalentSkillNodeLevels: g.talentSkill || {},
    MasterSkillNodeLevels: g.teamSkill || {},
    RoleMastery: g.roleMastery || {},
    TalentFullInfo: true,
    IsTalentQuest: false,
    ToMaxUnitAttr: false,
    IsGuildBattle: true,
    BattleTime: 90,
    WaveGroupId: g.waveGroupId || 0,
    SetToggles: [],
    NeedOnceResult: true,
    CalcStats: 3,
    IsSkipping: true,
    UBExecTimeList: ub.map((r) => (r || []).map((x) => Number(x))),
    SemanUBExecTimeList: g.SemanUBExecTimeData || [],
    SemanUBSequenceData: g.SemanUBSequenceData || [],
    UseSequenceUB: !!(g.useSequenceUB),
    IsSemanMode: !!(g.useSemanMode),
    IsAutoMode: !!(g.useAutoMode),
    IsSetMode: !!(g.useSetMode),
  };
}

/**
 * 构建单个角色数据（UnitData）。
 * @param {string} dir 摸轴器目录
 * @param {number} unitId 皮肤 ID（如 130901）
 * @param {object} override 覆盖字段（level/rarity/rank/uniqueEqLv/...）
 */
function buildUnit(dir, unitId, override) {
  const unit = JSON.parse(JSON.stringify(DEFAULT_UNIT));
  unit.unitId = unitId;
  unit.PrefabId = unitId;
  unit.playLoveDic = { [String(unitId)]: 8 };
  // 填默认 EX 装备
  const exMap = loadExEquipDefault(dir);
  const defEx = exMap[String(unitId)];
  if (defEx && Array.isArray(defEx) && defEx.length >= 3) {
    unit.exEquip = defEx.slice(0, 3);
  }
  // 应用覆盖
  Object.assign(unit, override || {});
  // 若 override 改了 level，同步 skillLevel（若没显式给 skillLevel）
  if (override && override.level != null && override.skillLevel == null) {
    unit.skillLevel = [override.level, override.level, override.level, override.level];
  }
  return unit;
}

/**
 * 构建完整 BattleSimulationRequest。
 * @param {string} dir 摸轴器目录
 * @param {object} params { units, setting, enemyIds, ubExecTime, mode:{auto,set} }
 */
function buildRequest(dir, params) {
  const units = params.units || []; // [{unitId, ...override}]
  const setting = { ...DEFAULT_SETTING, ...(params.setting || {}) };
  const playerList = units.map((u) => buildUnit(dir, u.unitId, u.override || u));

  return {
    PlayerList: playerList,
    EnemyList: [],
    GuildEnemyList: params.enemyIds || [],
    Settings: {
      UseFixedRandomSeed: true,
      RandomSeed: params.seed != null ? params.seed : 666,
    },
    TalentSkillLevels: setting.talentLevel || {},
    TalentSkillNodeLevels: setting.talentSkill || {},
    MasterSkillNodeLevels: setting.teamSkill || {},
    RoleMastery: setting.roleMastery || {},
    TalentFullInfo: true,
    IsTalentQuest: false,
    ToMaxUnitAttr: false,
    IsGuildBattle: true,
    BattleTime: params.battleTime != null ? params.battleTime : 90,
    WaveGroupId: params.waveGroupId || 0,
    SetToggles: [],
    NeedOnceResult: true,
    CalcStats: 3,
    IsSkipping: true,
    UBExecTimeList: params.ubExecTime || [],
    SemanUBExecTimeList: [],
    SemanUBSequenceData: [],
    UseSequenceUB: false,
    IsSemanMode: false,
    IsAutoMode: !!(params.mode && params.mode.auto),
    IsSetMode: !!(params.mode && params.mode.set),
  };
}

module.exports = { register, buildUnit, buildRequest, buildRequestFromSave, DEFAULT_SETTING, DEFAULT_UNIT, loadLeveledUnits, loadCurrentTeam, loadUnitNames, loadExEquipCandidates };
