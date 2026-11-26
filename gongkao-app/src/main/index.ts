/**
 * main/index.ts — 主进程入口（提示词 2/9）。
 * - 单实例锁；窗口 1280×800（不小于 1024×640）。
 * - contextIsolation + 沙箱 preload；渲染进程零 Node 能力。
 * - IPC 在 app ready 前注册；数据库在首次调用时惰性初始化。
 */
import { app, BrowserWindow, Menu, screen, shell } from 'electron';
import path from 'node:path';
import { registerIpcHandlers } from './ipc/register';
import { closeDb } from './db/client';

let mainWindow: BrowserWindow | null = null;

// 统一应用名：开发态与安装态共用同一 userData 目录（%APPDATA%/公考刷题工作台），
// 否则开发态会落到 package.json 的 name 目录，两边数据割裂。
app.setName('公考刷题工作台');
if (process.platform === 'win32') {
  // Windows 任务栏分组 / 通知归属（与 electron-builder.yml 的 appId 保持一致）
  app.setAppUserModelId('com.gongkao.workbench');
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // Electron 安全加固：禁止窗口导航到本地文件之外的任意 URL（dev server 除外），
  // 防止渲染层被注入内容后通过 location 跳出应用
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event, url) => {
      const dev = process.env['ELECTRON_RENDERER_URL'];
      const allowed = (dev !== undefined && dev.length > 0 && url.startsWith(dev)) || url.startsWith('file://');
      if (!allowed) {
        event.preventDefault();
      }
    });
  });

  app.on('second-instance', () => {
    if (mainWindow !== null) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      // ready-to-show 在无法绘制首帧的环境（锁屏/远程会话期间启动）可能永不触发，窗口会一直隐藏；
      // 此时再点图标因单实例锁只会走到这里，必须显式 show，否则用户以为应用打不开
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    registerIpcHandlers();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

function createWindow(): void {
  // 窗口尺寸按屏幕工作区自适应（小屏如 1280×800 不超出屏幕）
  const { width: aw, height: ah } = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.max(800, Math.min(1280, aw - 40));
  const height = Math.max(560, Math.min(800, ah - 40));

  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(1024, width),
    minHeight: Math.min(640, height),
    show: false,
    autoHideMenuBar: true,
    title: '公考刷题工作台',
    backgroundColor: '#f1f5f9',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false
    }
  });

  // 窗口一定可见：ready-to-show 正常触发则立即显示；若因环境原因未触发（锁屏/远程会话/首帧未绘制），
  // 2 秒后兜底显示，避免窗口永远隐藏
  let shown = false;
  const showWindow = (): void => {
    if (shown || mainWindow === null || mainWindow.isDestroyed()) return;
    shown = true;
    mainWindow.show();
  };
  mainWindow.once('ready-to-show', showWindow);
  const fallbackTimer = setTimeout(showWindow, 2000);
  fallbackTimer.unref();
  mainWindow.on('closed', () => {
    clearTimeout(fallbackTimer);
  });

  // 外部链接走系统浏览器，不在应用内打开；仅放行 http(s)，file/javascript 等协议一律拒绝
  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (/^https?:\/\//i.test(details.url)) {
      void shell.openExternal(details.url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl !== undefined && devUrl.length > 0) {
    void mainWindow.loadURL(devUrl);
    mainWindow.webContents.openDevTools();
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  closeDb();
});
