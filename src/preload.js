/**
 * preload.js —— 渲染进程与主进程之间的安全桥接。
 * 通过 contextBridge 暴露一组受限的 API 给前端（renderer），
 * 前端不能直接访问 Node，只能调用这里暴露的方法。
 *
 * 二次开发：新增功能时，在这里加对应的 invoke 方法即可。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // ---- 摸轴器 ----
  startMZQ: (exePath) => ipcRenderer.invoke('mzq:start', exePath),
  stopMZQ: () => ipcRenderer.invoke('mzq:stop'),
  simulate: (payload) => ipcRenderer.invoke('mzq:simulate', payload),
  setMZQPath: (p) => ipcRenderer.invoke('mzq:setPath', p),

  // ---- AI ----
  aiChat: (req) => ipcRenderer.invoke('ai:chat', req),
  aiSetConfig: (cfg) => ipcRenderer.invoke('ai:setConfig', cfg),
  aiSaveConfig: (cfg) => ipcRenderer.invoke('ai:saveConfig', cfg),
  aiGetConfig: () => ipcRenderer.invoke('ai:getConfig'),
  aiGetConfigFile: () => ipcRenderer.invoke('ai:getConfigFile'),
  aiListProviders: () => ipcRenderer.invoke('ai:listProviders'),

  // ---- 轴优化 ----
  optimizeRun: (params) => ipcRenderer.invoke('optimize:run', params),
  optimizeAi: (params) => ipcRenderer.invoke('optimize:ai', params),
  optimizeGenetic: (params) => ipcRenderer.invoke('optimize:genetic', params),
  optimizeHybrid: (params) => ipcRenderer.invoke('optimize:hybrid', params),
  optimizeCycle: (params) => ipcRenderer.invoke('optimize:cycle', params),
  optimizeSeman: (params) => ipcRenderer.invoke('optimize:seman', params),
  optimizeStar: (params) => ipcRenderer.invoke('optimize:star', params),
  optimizeExEquip: (params) => ipcRenderer.invoke('optimize:exequip', params),
  optimizeCancel: (taskId) => ipcRenderer.invoke('optimize:cancel', taskId),
  onOptimizeProgress: (cb) => ipcRenderer.on('optimize:progress', (e, msg) => cb(msg)),

  // ---- 轴文件 ----
  axisLoad: (p) => ipcRenderer.invoke('axis:load', p),
  axisExists: (p) => ipcRenderer.invoke('axis:exists', p),
  axisSave: (p, data) => ipcRenderer.invoke('axis:save', p, data),
  axisOpenDialog: () => ipcRenderer.invoke('axis:openDialog'),
  axisSaveDialog: () => ipcRenderer.invoke('axis:saveDialog'),
  axisChooseDir: () => ipcRenderer.invoke('axis:chooseDir'),
  axisOpenImageDialog: () => ipcRenderer.invoke('axis:openImageDialog'),
  axisReadImageBase64: (p) => ipcRenderer.invoke('axis:readImageBase64', p),
  axisSaveOptimizedAxis: (params) => ipcRenderer.invoke('axis:saveOptimizedAxis', params),
  axisDestagger: (params) => ipcRenderer.invoke('axis:destagger', params),

  // ---- 队伍配置（选角色 + 练度 + 装备） ----
  teamListUnits: (exeDir) => ipcRenderer.invoke('team:listUnits', exeDir),
  teamGetDefaults: () => ipcRenderer.invoke('team:getDefaults'),
  teamGetLeveledUnits: (exeDir) => ipcRenderer.invoke('team:getLeveledUnits', exeDir),
  teamGetCurrentTeam: (exeDir) => ipcRenderer.invoke('team:getCurrentTeam', exeDir),
  teamBuildAxisSave: (exeDir, opts) => ipcRenderer.invoke('team:buildAxisSave', exeDir, opts),
  teamBuildUnit: (exeDir, unitId, override) => ipcRenderer.invoke('team:buildUnit', exeDir, unitId, override),
  teamBuildRequest: (exeDir, params) => ipcRenderer.invoke('team:buildRequest', exeDir, params),
  teamBuildRequestFromSave: (save, opts) => ipcRenderer.invoke('team:buildRequestFromSave', save, opts),
  teamGetExEquipCandidates: (exeDir, opts) => ipcRenderer.invoke('team:getExEquipCandidates', exeDir, opts),

  // ---- 编轴器（分享码编解码 + 转帧轴） ----
  axisEditEncodeSet: (params) => ipcRenderer.invoke('axisedit:encodeSet', params),
  axisEditEncodeUb: (params) => ipcRenderer.invoke('axisedit:encodeUb', params),
  axisEditParse: (full) => ipcRenderer.invoke('axisedit:parse', full),
  axisEditSetToFrames: (params) => ipcRenderer.invoke('axisedit:setToFrames', params),
  axisEditUbToFrames: (params) => ipcRenderer.invoke('axisedit:ubToFrames', params),

  // ---- 5400 帧事件 AI 分析 ----
  frameAnalyze: (opts) => ipcRenderer.invoke('frame:analyze', opts),
  frameAnalyzeOptimize: (opts) => ipcRenderer.invoke('frame:analyzeOptimize', opts),

  // ---- 通用 ----
  homeDir: require('os').homedir(),
  getState: () => ipcRenderer.invoke('app:getState'),
  openPath: (p) => ipcRenderer.invoke('app:openPath', p),
  onMainError: (cb) => ipcRenderer.on('app:mainError', (e, msg) => cb(msg)),
});
