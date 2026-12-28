/**
 * PCR 摸轴器 AI 助手 —— 主进程入口
 *
 * 架构说明（供二次开发）：
 *   - 本文件只负责「窗口管理 + IPC 桥接 + 模块注册」，不写具体业务逻辑。
 *   - 业务逻辑都在 src/modules/ 下，每个模块自包含、可独立扩展。
 *   - 要新增功能：在 src/modules/ 新建一个模块文件，导出 { register }，
 *     然后在下方 MODULES 数组里加上它即可，无需改动其它代码。
 */

const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');

// ============ 模块注册表（二次开发主要改这里） ============
// 每个模块需导出 register(ipcMain) 函数，用于注册该模块的 IPC 处理器。
const MODULES = [
  require('./modules/mzq'),      // 摸轴器连接 + 模拟
  require('./modules/ai'),       // AI 外接（多后端）
  require('./modules/axis'),     // 轴文件读写
  require('./modules/team'),     // 队伍配置（选角色 + 练度 + 装备）
  require('./modules/optimize'), // 轴优化（贪婪逐帧微调）
  require('./modules/axis-editor'), // 编轴器（分享码编解码 + 三种编辑 + 转帧轴）
  require('./modules/frame-analysis'), // 5400 帧事件 AI 分析
  require('./modules/cycle-search'), // 循环搜索（调帧/删刀/插刀）
];

// ============ 全局状态 ============
const state = {
  mzqProcess: null,   // 摸轴器主程序进程
  serverProcess: null, // 8080 模拟服务进程
  mzqPath: null,       // 用户设置的摸轴器 exe 路径
};

let mainWindow = null;

// 兜底：主进程里任何未捕获异常/未处理的 Promise 拒绝都不再弹 Electron 的崩溃对话框，
// 只写日志并转发给界面（避免诸如目录写错导致整个程序弹窗报错）。
process.on('uncaughtException', (err) => {
  try { console.error('[主进程未捕获异常]', err); } catch (_) {}
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:mainError', String((err && err.message) || err));
    }
  } catch (_) {}
});
process.on('unhandledRejection', (reason) => {
  try { console.error('[主进程未处理Promise]', reason); } catch (_) {}
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    backgroundColor: '#ffffff', // 白色画面
    title: 'PCR 摸轴器 AI 助手',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // 外链用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  createWindow();

  // 注册所有模块的 IPC
  for (const mod of MODULES) {
    if (mod && typeof mod.register === 'function') {
      mod.register(ipcMain, state);
    }
  }

  // 把 state 暴露给模块（模块通过闭包持有）
  ipcMain.handle('app:getState', () => ({
    mzqPath: state.mzqPath,
    serverRunning: !!state.serverProcess,
    mzqRunning: !!state.mzqProcess,
  }));

  // 在系统文件管理器中打开目录（用于「打开生成目录」按钮）
  ipcMain.handle('app:openPath', async (e, p) => {
    if (!p) return { ok: false, error: '路径为空' };
    const fs = require('fs');
    if (!fs.existsSync(p)) return { ok: false, error: '路径不存在: ' + p };
    const err = await shell.openPath(p);
    return { ok: err === '', error: err };
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 退出时清理子进程
app.on('quit', () => {
  try { if (state.serverProcess) state.serverProcess.kill(); } catch (e) {}
  try { if (state.mzqProcess) state.mzqProcess.kill(); } catch (e) {}
});
