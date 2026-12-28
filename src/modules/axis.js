/**
 * axis.js —— 轴文件读写模块
 *
 * 职责：
 *   1. 读取摸轴器导出的 .xlsx（解析 savePage!A2 的 base64→gzip→JSON）
 *   2. 读取 pcrtool 的 .json 轴文件（caozuo/peizhi）
 *   3. 打开文件对话框选择轴文件
 *
 * 二次开发说明：
 *   - 要新增「解析轴模板时间表」「生成连点帧」等功能，在这里加。
 *   - xlsx 解析用 zlib + 手写最小 zip 读取（避免引入第三方库）。
 *   - 如需完整 zip 解析，可引入 'jszip'，但这里为保持零依赖，用内置 zlib 解 gzip。
 */

const { dialog } = require('electron');
const fs = require('fs');
const zlib = require('zlib');

function register(ipcMain) {
  // 打开文件选择对话框
  ipcMain.handle('axis:openDialog', async () => {
    const r = await dialog.showOpenDialog({
      title: '选择轴文件',
      filters: [
        { name: '轴文件', extensions: ['xlsx', 'json'] },
        { name: '所有文件', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  // 保存文件对话框（用于保存手动轴 json）
  ipcMain.handle('axis:saveDialog', async () => {
    const r = await dialog.showSaveDialog({
      title: '保存手动单点轴',
      defaultPath: '手动单点轴.json',
      filters: [{ name: 'pcrtool 轴文件', extensions: ['json'] }],
    });
    return r.canceled ? null : r.filePath;
  });

  // 选择目录（用于「生成脚本到指定目录」）
  ipcMain.handle('axis:chooseDir', async () => {
    const r = await dialog.showOpenDialog({
      title: '选择脚本生成目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  // 选择轴图图片（用于 AI 识别轴图）
  ipcMain.handle('axis:openImageDialog', async () => {
    const r = await dialog.showOpenDialog({
      title: '选择轴图图片（截图）',
      filters: [
        { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] },
        { name: '所有文件', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  // 读取图片为 base64（用于喂给多模态 AI）
  ipcMain.handle('axis:readImageBase64', async (e, p) => {
    if (!p || !fs.existsSync(p)) throw new Error('图片文件不存在: ' + p);
    const buf = fs.readFileSync(p);
    const ext = (p.toLowerCase().split('.').pop() || 'png');
    const mime = /^jpe?g$/.test(ext) ? 'image/jpeg' : /^webp$/.test(ext) ? 'image/webp' : /^bmp$/.test(ext) ? 'image/bmp' : 'image/png';
    return { base64: buf.toString('base64'), mime, size: buf.length };
  });

  // 保存优化结果为摸轴器 xlsx 轴文件（写入指定路径）
  ipcMain.handle('axis:saveOptimizedAxis', async (e, params) => {
    const { filePath, save, ubExecTime, totalDamage } = params || {};
    if (!filePath || !save) throw new Error('缺少 filePath 或 save 数据');
    // 用优化后的帧更新 save
    const s = JSON.parse(JSON.stringify(save));
    if (ubExecTime) {
      s.UBExecTime = ubExecTime.map((r) => r.map((x) => Math.round(x)));
      const g = s.playerGroupData || {};
      g.UBExecTimeData = ubExecTime.slice(0, 5).map((r) => r.map((x) => Math.round(x)));
    }
    // 回填真实伤害（摸轴器模拟结果），让导入后伤害/文件名不再显示 0
    if (totalDamage != null) {
      s.totalDamage = totalDamage;
      s.exceptDamage = Math.round(totalDamage / 10000); // 万为单位（对齐摸轴器 exceptDamage 口径）
    }
    writeAxisXlsx(filePath, s);
    return { ok: true, filePath };
  });

  // 读取轴文件（根据扩展名分发）
  ipcMain.handle('axis:load', async (e, p) => {
    const ext = p.toLowerCase().split('.').pop();
    if (ext === 'xlsx') return loadXlsx(p);
    if (ext === 'json') return loadJson(p);
    throw new Error('不支持的轴文件格式: ' + ext);
  });

  // 检查轴文件是否存在（用于预设轴库快速载入前的存在性校验）
  ipcMain.handle('axis:exists', async (e, p) => {
    try { return fs.existsSync(p); } catch (_) { return false; }
  });

  // 保存轴文件
  ipcMain.handle('axis:save', async (e, p, data) => {
    fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2), 'utf-8');
    return true;
  });

  // 负优化（拆多押）：把连续/同帧释放的 UB 错开到不同帧，降低手动连点难度
  ipcMain.handle('axis:destagger', async (e, params) => {
    const { ubExecTime, minGap } = params || {};
    if (!ubExecTime || !Array.isArray(ubExecTime)) throw new Error('缺少 ubExecTime');
    return destagger(ubExecTime, minGap != null ? minGap : 2);
  });
}

/**
 * 负优化（拆多押）：对一套 UB 帧（各角色 UB 落地帧）做错开。
 * - 只处理前 5 个角色（Boss UB 不参与，Boss 是自动释放，无需手动点）。
 * - 按时间顺序扫描，若相邻两个 UB 间隔 < minGap，则把后一个往后推，保证间隔 ≥ minGap。
 * - 只向后推，且不推过该角色自己的下一刀（避免打乱后续轴）。
 * 返回 { ubExecTime: 错开后的帧, changes: [{charIndex, oldFrame, newFrame}] }
 */
function destagger(ubExecTime, minGap) {
  const rows = ubExecTime.map((r) => (r || []).map((x) => Math.round(x)));
  const charCount = Math.min(rows.length, 5);
  // 收集每个角色当前处理到的索引（用于判断"是否推过下一刀"）
  const changes = [];

  // 构建事件列表：{ char, frame, pos }，忽略 Boss
  const events = [];
  for (let i = 0; i < charCount; i++) {
    rows[i].forEach((f, pos) => events.push({ char: i, frame: f, pos }));
  }
  events.sort((a, b) => a.frame - b.frame || a.char - b.char);

  // 每个角色当前的"下一刀原始帧"（用于限制推进不超过下一刀）
  const nextOriginal = rows.map((r) => {
    const arr = r.slice();
    return (pos) => (pos + 1 < arr.length ? arr[pos + 1] : Infinity);
  });

  // 扫描，错开
  let lastFrame = -Infinity;
  let lastChar = -1;
  for (const ev of events) {
    let f = ev.frame;
    // 若与上一个 UB 间隔过近（且不是同一角色——同一角色不可能同帧两次）
    if (f - lastFrame < minGap) {
      let target = lastFrame + minGap;
      // 不能超过该角色下一刀（若下一刀很近，则最多推到下一刀前 minGap）
      const next = rows[ev.char][ev.pos + 1];
      if (next != null && target >= next) {
        target = Math.max(f, next - 1); // 退而求其次：不强行错开，保持原帧避免破坏后续
      }
      if (target !== f) {
        changes.push({ charIndex: ev.char, pos: ev.pos, oldFrame: f, newFrame: target });
        rows[ev.char][ev.pos] = target;
        f = target;
      }
    }
    lastFrame = f;
    lastChar = ev.char;
  }

  // 保持每个角色内部帧不减（错开可能导致某角色帧顺序错乱，这里做一次排序兜底）
  for (let i = 0; i < charCount; i++) {
    rows[i].sort((a, b) => a - b);
  }

  return { ubExecTime: rows, changes };
}

/**
 * 读取摸轴器导出的 xlsx，解析 savePage!A2。
 * 这里用最小 zip 读取：从 xlsx（本质是 zip）里抽出 xl/worksheets/sheet10.xml，
 * 再正则抓 A2 的 base64 值，gzip 解压得 JSON。
 */
function loadXlsx(p) {
  const buf = fs.readFileSync(p);
  const files = parseZip(buf);
  // 解析 sharedStrings（A2 的 base64 以 shared string 形式存储）
  const sharedStrings = parseSharedStrings(files['xl/sharedStrings.xml']);
  // 定位 savePage sheet：workbook.xml 里 name="savePage" -> r:id -> workbook.xml.rels -> target
  const savePageFile = findSavePageFile(files);
  let save = null;
  if (savePageFile) {
    const xmlStr = files[savePageFile].toString('utf-8');
    const raw = readCellA2(xmlStr, sharedStrings);
    if (raw && raw.length > 100) {
      try {
        const json = zlib.gunzipSync(Buffer.from(raw, 'base64')).toString('utf-8');
        save = JSON.parse(json);
      } catch (e) { save = null; }
    }
  }
  // 兜底：遍历所有 worksheet，找能解出 JSON 的 A2
  if (!save) {
    const sheetFiles = Object.keys(files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    for (const sheetName of sheetFiles) {
      const xmlStr = files[sheetName].toString('utf-8');
      const raw = readCellA2(xmlStr, sharedStrings);
      if (!raw || raw.length < 1000) continue;
      try {
        const json = zlib.gunzipSync(Buffer.from(raw, 'base64')).toString('utf-8');
        save = JSON.parse(json);
        break;
      } catch (e) { /* 继续 */ }
    }
  }
  if (!save) throw new Error('未找到 savePage!A2 数据');
  const g = save.playerGroupData || {};
  // 完整角色练度（供前端填槽 + 渲染头像）
  const chars = (g.playerData?.playrCharacters || []).map((c) => ({
    unitId: c.unitId,
    level: c.level, rarity: c.rarity, rank: c.rank,
    skillLevel: c.skillLevel || [],
    uniqueEqLv: c.uniqueEqLv ?? 0,
    uniqueEq2Lv: c.uniqueEq2Lv ?? -1,
    uniqueEqPlus: !!c.uniqueEqPlus,
    uniqueEq2Plus: !!c.uniqueEq2Plus,
    exEquip: c.exEquip || [0, 0, 0],
    exEquipLevel: c.exEquipLevel || [0, 0, 0],
    exEquipSubs: c.exEquipSubs || {},
    equipLevel: c.equipLevel || [],
    love: c.love || 0, love2: c.love2 || 0,
    connectRank: c.connectRank || 0,
  }));
  // 提取嵌入的头像图片（角色 + Boss）
  const avatars = extractAvatars(files, chars);
  const bossInfo = {
    selectedEnemyIDs: g.selectedEnemyIDs || [],
    currentTurn: g.currentTurn || 0,
  };
  return {
    type: 'xlsx',
    title: save.timeLineName || '',
    chars,
    bossInfo,
    ubExecTime: save.UBExecTime || g.UBExecTimeData || null,
    teamSkill: g.teamSkill || null,
    selectedEnemyIDs: g.selectedEnemyIDs || null,
    avatars,
    raw: save,
  };
}

/**
 * 从 xlsx 里提取嵌入的角色/Boss 头像图片。
 * 摸轴器导出的轴文件在「轴模板」sheet 里嵌入了 6 张 128×128 的头像 PNG。
 * 实际规律（已验证）：image1 = Boss，image2~imageN = P1~P5 角色（按 playrCharacters 顺序）。
 */
function extractAvatars(files, chars) {
  const avatars = { boss: null, chars: {} };
  try {
    // 收集 media 图片（按 image 数字排序）
    const mediaNames = Object.keys(files)
      .filter((n) => /^xl\/media\/image\d+\./i.test(n))
      .sort((a, b) => {
        const na = parseInt(a.match(/image(\d+)/i)[1], 10);
        const nb = parseInt(b.match(/image(\d+)/i)[1], 10);
        return na - nb;
      });
    if (mediaNames.length === 0) return avatars;

    const mime = (name) => (/\.png$/i.test(name) ? 'image/png' : /\.jpe?g$/i.test(name) ? 'image/jpeg' : 'image/png');
    const toDataUrl = (name) => 'data:' + mime(name) + ';base64,' + files[name].toString('base64');

    // Boss 头像 = image1
    avatars.boss = toDataUrl(mediaNames[0]);

    // 角色头像 = image2 ~ imageN，按 playrCharacters 顺序（P1~P5）
    for (let i = 0; i < chars.length; i++) {
      const imgName = mediaNames[i + 1]; // 跳过 image1(Boss)
      if (imgName) avatars.chars[chars[i].unitId] = toDataUrl(imgName);
    }
  } catch (e) {
    // 提取失败不阻断主流程，返回空 avatars
  }
  return avatars;
}

// 通用 zip(xlsx) 解析：遍历 local file header，返回 { 文件名: Buffer }。
// 同时用中央目录（central directory）补齐 data descriptor 场景。
function parseZip(buf) {
  let offset = 0;
  const files = {};
  while (offset < buf.length - 4) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break; // local file header signature
    const method = buf.readUInt16LE(offset + 8);
    const flags = buf.readUInt16LE(offset + 6);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.toString('utf-8', offset + 30, offset + 30 + nameLen);
    const dataStart = offset + 30 + nameLen + extraLen;
    // 若使用 data descriptor（bit 3），compSize 字段为 0，需从中央目录读取
    let size = compSize;
    if ((flags & 0x8) && compSize === 0) {
      const e = findCentralDirEntry(buf, name);
      if (e) size = e.compSize;
    }
    const dataBuf = buf.slice(dataStart, dataStart + size);
    try {
      files[name] = method === 0 ? dataBuf : zlib.inflateRawSync(dataBuf);
    } catch (err) {
      files[name] = dataBuf; // 解压失败则保留原始字节
    }
    offset = dataStart + size;
  }
  return files;
}

// 解析 sharedStrings.xml -> 字符串数组（索引对应）
function parseSharedStrings(ssBuf) {
  const arr = [];
  if (!ssBuf) return arr;
  const xml = ssBuf.toString('utf-8');
  const parts = xml.split('<si>');
  for (let i = 1; i < parts.length; i++) {
    const end = parts[i].indexOf('</si>');
    const block = end >= 0 ? parts[i].slice(0, end) : parts[i];
    // 拼接所有 <t> 文本（可能多个 run）
    let text = '';
    const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g;
    let m;
    while ((m = tRe.exec(block)) !== null) text += m[1];
    arr.push(text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#10;/g, '\n'));
  }
  return arr;
}

// 通过 workbook.xml 定位 savePage sheet 对应的 sheetN.xml 文件
function findSavePageFile(files) {
  try {
    const wbXml = files['xl/workbook.xml'];
    if (!wbXml) return null;
    const wbStr = wbXml.toString('utf-8');
    // 找 name="savePage" 的 sheet 的 r:id
    const sheetRe = /<sheet name="savePage"[^>]*r:id="(rId\d+)"/;
    const sheetM = sheetRe.exec(wbStr);
    const rId = sheetM ? sheetM[1] : null;
    if (!rId) return null;
    // workbook.xml.rels 里 rId -> target
    const relsBuf = files['xl/_rels/workbook.xml.rels'];
    if (!relsBuf) return null;
    const relsStr = relsBuf.toString('utf-8');
    const relRe = new RegExp('Id="' + rId + '"[^>]*Target="([^"]+)"');
    const relM = relRe.exec(relsStr);
    if (!relM) return null;
    const target = relM[1]; // 如 worksheets/sheet10.xml
    const full = 'xl/' + (target.startsWith('/') ? target.slice(1) : target.replace(/^\.\.\//, ''));
    return files[full] ? full : null;
  } catch (e) {
    return null;
  }
}

// 读取某 worksheet 的 A2 单元格内容（支持 inline string 和 shared string）
function readCellA2(xmlStr, sharedStrings) {
  // 提取 A2 单元格
  let m = xmlStr.match(/<c r="A2"[^>]*>[\s\S]*?<\/c>/);
  if (!m) return null;
  const cell = m[0];
  const tType = (cell.match(/<c r="A2"[^>]*t="([^"]+)"/) || [])[1] || '';
  if (tType === 's') {
    // shared string：<v> 是索引
    const v = (cell.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
    if (v != null) return sharedStrings[parseInt(v, 10)] || null;
    return null;
  }
  // inline string
  const t = (cell.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1];
  if (t != null) return t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const v = (cell.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
  return v != null ? v.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : null;
}

// 从中央目录（central directory）查找某文件的压缩大小（应对 data descriptor）
function findCentralDirEntry(buf, name) {
  // 从末尾向前找 central directory signature 0x02014b50
  let idx = buf.length - 22; // End of central directory 最小长度
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x02014b50) {
      const compSize = buf.readUInt32LE(i + 20);
      const nameLen = buf.readUInt16LE(i + 28);
      const extraLen = buf.readUInt16LE(i + 30);
      const commentLen = buf.readUInt16LE(i + 32);
      const entryName = buf.toString('utf-8', i + 46, i + 46 + nameLen);
      if (entryName === name) return { compSize };
      // 继续向前
    }
  }
  return null;
}

// 读取 pcrtool json 轴文件
function loadJson(p) {
  const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
  return { type: 'json', caozuo: data.caozuo || [], peizhi: data.peizhi || [], raw: data };
}

/**
 * 把 save JSON 写成摸轴器可导入的 xlsx 轴文件。
 * 完全对齐摸轴器自身导出的格式（已验证）：
 *   - sheet 名 = savePage
 *   - A1 = shared string 0 = 警告文案（样式1：居中16号）
 *   - A2 = shared string 1 = base64(gzip(save JSON))（样式2：居中12号）
 *   - 含 styles.xml / sharedStrings.xml
 * 摸轴器导入只读 savePage!A2（shared string 类型），所以这里必须用 shared string，
 * 不能用 inline string（inline string 摸轴器不认）。
 * 手写最小 zip（STORED 无压缩），不依赖 archiver。
 */
function writeAxisXlsx(filePath, save) {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(save), 'utf-8'));
  const b64 = gz.toString('base64');
  const warning = '存档数据页，请勿修改此页面的任何数据，否则无法导入！';

  // sharedStrings.xml：索引 0 = 警告，索引 1 = base64
  const sharedStrings = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">' +
    '<si><t>' + escapeXml(warning) + '</t></si>' +
    '<si><t>' + escapeXml(b64) + '</t></si>' +
    '</sst>';

  // styles.xml：3 个 font，A1 用 style1（居中16），A2 用 style2（居中12）
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="0"/>' +
    '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><sz val="16"/><name val="Calibri"/></font>' +
    '<font><sz val="12"/><name val="Calibri"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" applyProtection="1"/></cellStyleXfs>' +
    '<cellXfs count="3">' +
    '<xf numFmtId="0" fontId="0" xfId="0" applyProtection="1"/>' +
    '<xf numFmtId="0" fontId="1" applyFont="1" applyProtection="1" applyAlignment="1"><alignment horizontal="center"/></xf>' +
    '<xf numFmtId="0" fontId="2" applyFont="1" applyProtection="1" applyAlignment="1"><alignment horizontal="center"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '<dxfs count="0"/>' +
    '</styleSheet>';

  // sheet1.xml：A1 t="s" v=0，A2 t="s" v=1
  const sheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<dimension ref="A1:A2"/>' +
    '<sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    '<sheetData>' +
    '<row r="1"><c r="A1" s="1" t="s"><v>0</v></c></row>' +
    '<row r="2"><c r="A2" s="2" t="s"><v>1</v></c></row>' +
    '</sheetData></worksheet>';

  const files = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
      '</Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<bookViews><workbookView/></bookViews>' +
      '<sheets><sheet name="savePage" sheetId="1" r:id="rId1"/></sheets>' +
      '<calcPr fullCalcOnLoad="1"/></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
      '</Relationships>',
    'xl/styles.xml': styles,
    'xl/sharedStrings.xml': sharedStrings,
    'xl/worksheets/sheet1.xml': sheetXml,
  };

  // 手写 zip（STORED，无压缩），返回 Buffer
  const zip = buildZipBuffer(files);
  fs.writeFileSync(filePath, zip);
  return Promise.resolve(true);
}

// 最小 zip 写入器：仅支持 STORED（无压缩），文件名/内容用 UTF-8。
function buildZipBuffer(files) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf-8');
    const data = Buffer.from(content, 'utf-8');
    const crc = crc32(data);

    // Local file header
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);          // signature
    local.writeUInt16LE(20, 4);                  // version needed
    local.writeUInt16LE(0x0800, 6);              // flags: UTF-8
    local.writeUInt16LE(0, 8);                   // method: stored
    local.writeUInt16LE(0, 10);                  // mod time
    local.writeUInt16LE(0x21, 12);               // mod date
    local.writeUInt32LE(crc, 14);                // crc32
    local.writeUInt32LE(data.length, 18);        // compressed size
    local.writeUInt32LE(data.length, 22);        // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);     // name length
    local.writeUInt16LE(0, 28);                  // extra length

    chunks.push(local, nameBuf, data);

    // Central directory entry
    const cent = Buffer.alloc(46);
    cent.writeUInt32LE(0x02014b50, 0);           // signature
    cent.writeUInt16LE(20, 4);                   // version made by
    cent.writeUInt16LE(20, 6);                   // version needed
    cent.writeUInt16LE(0x0800, 8);               // flags
    cent.writeUInt16LE(0, 10);                   // method
    cent.writeUInt16LE(0, 12);                   // mod time
    cent.writeUInt16LE(0x21, 14);                // mod date
    cent.writeUInt32LE(crc, 16);                 // crc32
    cent.writeUInt32LE(data.length, 20);         // compressed size
    cent.writeUInt32LE(data.length, 24);         // uncompressed size
    cent.writeUInt16LE(nameBuf.length, 28);      // name length
    cent.writeUInt16LE(0, 30);                   // extra length
    cent.writeUInt16LE(0, 32);                   // comment length
    cent.writeUInt16LE(0, 34);                   // disk number
    cent.writeUInt16LE(0, 36);                   // internal attrs
    cent.writeUInt32LE(0, 38);                   // external attrs
    cent.writeUInt32LE(offset, 42);              // local header offset
    central.push({ cent, nameBuf });

    offset += 30 + nameBuf.length + data.length;
  }

  const centralSize = central.reduce((s, c) => s + 46 + c.nameBuf.length, 0);
  const centralStart = offset;

  // End of central directory
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);             // signature
  eocd.writeUInt16LE(0, 4);                      // disk number
  eocd.writeUInt16LE(0, 6);                      // central dir disk
  eocd.writeUInt16LE(central.length, 8);         // entries on disk
  eocd.writeUInt16LE(central.length, 10);        // total entries
  eocd.writeUInt32LE(centralSize, 12);           // central dir size
  eocd.writeUInt32LE(centralStart, 16);          // central dir offset
  eocd.writeUInt16LE(0, 20);                     // comment length

  for (const c of central) chunks.push(c.cent, c.nameBuf);
  chunks.push(eocd);

  return Buffer.concat(chunks);
}

// CRC32（标准 zip 用多项式 0xEDB88320）
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
    }
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function escapeXml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

module.exports = { register, loadXlsx, loadJson, writeAxisXlsx, destagger };
