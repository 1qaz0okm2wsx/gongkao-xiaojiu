/**
 * main/index.ts — 主进程入口（提示词 2/9）。
 * - 单实例锁；窗口 1280×800（不小于 1024×640）。
 * - contextIsolation + preload 窄接口；渲染进程零 Node 能力（纯本地学习软件，不启用沙箱）。
 * - IPC 在 app ready 前注册；数据库在首次调用时惰性初始化。
 */
import { app, BrowserWindow, dialog, Menu, screen, shell } from 'electron';
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { registerIpcHandlers } from './ipc/register';
import { closeDb, openSqlite } from './db/client';

let mainWindow: BrowserWindow | null = null;

/** 应用显示名（窗口标题 / 任务栏 / userData 目录名） */
const APP_NAME = '公考小究';
/** 改名前的历史应用名，用于一次性迁移旧 userData 目录，避免升级后用户数据丢失 */
const LEGACY_APP_NAMES = ['公考刷题工作台'] as const;

/**
 * 个人离线应用：关闭 Chromium 进程沙箱。
 * 本机安全软件 / 受控会话会阻止 Chromium 沙箱初始化，导致 Electron 在创建渲染进程时
 * 直接以 0x80000003 退出（连 `--version` 都无法执行）。用户明确本项目为个人使用、无需沙箱。
 * 安全边界仍由 contextIsolation + preload 窄接口 + 导航拦截 + 本地文件加载共同保证。
 * 必须在 app ready 之前调用才生效。
 */
app.commandLine.appendSwitch('no-sandbox');


// 统一应用名：开发态与安装态共用同一 userData 目录（%APPDATA%/公考小究），
// 否则开发态会落到 package.json 的 name 目录，两边数据割裂。
app.setName(APP_NAME);

/**
 * 便携 / 自动化验证模式：显式指定 userData 目录。
 * 打包后的 exe 会把未知命令行参数当坏选项拒绝，无法传 `--user-data-dir`；
 * 用环境变量覆盖既方便做「不污染真实用户数据」的打包后点击验证，也支持绿色便携版。
 * 必须在 requestSingleInstanceLock 之前设置。
 */
const userDataOverride = process.env['GONGKAO_USER_DATA_DIR'];
if (userDataOverride !== undefined && userDataOverride.length > 0) {
  mkdirSync(userDataOverride, { recursive: true });
  app.setPath('userData', userDataOverride);
}

if (process.platform === 'win32') {
  // Windows 任务栏分组 / 通知归属（与 electron-builder.yml 的 appId 保持一致）
  app.setAppUserModelId('com.gongkao.xiaojiu');
}

/**
 * 打包后的应用会把命令行里的未知参数当「坏选项」拒绝（`bad option: --remote-debugging-port=xxx`），
 * 因此无法像开发态那样用命令行开调试端口。这里用环境变量开关代替，便于对**已安装的实际应用**
 * 做自动化点击验证（CDP）：
 *   $env:GONGKAO_DEBUG_PORT = "9333"; & "公考小究.exe"
 * 必须在 app ready 之前调用 appendSwitch，否则 Chromium 已初始化、开关不生效。
 */
const debugPort = process.env['GONGKAO_DEBUG_PORT'];
if (debugPort !== undefined && /^\d+$/.test(debugPort)) {
  app.commandLine.appendSwitch('remote-debugging-port', debugPort);
  app.commandLine.appendSwitch('remote-allow-origins', '*');
  console.log(`[main] remote debugging enabled on port ${debugPort}`);
}

/**
 * 品牌改名后的数据迁移：新目录不存在、旧目录存在时迁移一次。
 * 只在首次启动命中，之后新目录已存在即跳过，不会覆盖用户后续数据。
 *
 * 原子性：先完整复制到同目录临时目录，成功后再 rename 成正式目录。
 * 旧实现直接 cpSync 到目标目录：复制中途失败会留下半个目录，下次启动
 * `existsSync(userData)` 为真直接跳过，用户数据永远缺一半、也无法重试。
 * SQLite 主文件用 `VACUUM INTO` 生成一致快照，避免复制到 WAL 未检查点的中间态。
 */
function migrateLegacyUserData(): void {
  try {
    const userData = app.getPath('userData');
    if (existsSync(userData)) return;
    for (const legacy of LEGACY_APP_NAMES) {
      const legacyDir = path.join(path.dirname(userData), legacy);
      if (!existsSync(legacyDir)) continue;
      const tempDir = `${userData}.migrating-${process.pid}-${Date.now()}`;
      rmSync(tempDir, { recursive: true, force: true });
      mkdirSync(tempDir, { recursive: true });
      try {
        const isSqliteFile = (source: string): boolean => {
          const base = path.basename(source).toLowerCase();
          return base === 'gongkao.db' || base === 'gongkao.db-wal' || base === 'gongkao.db-shm';
        };
        cpSync(legacyDir, tempDir, {
          recursive: true,
          errorOnExist: false,
          filter: (source) => {
            // 只把「旧 userData 根目录下的主库文件」交给 VACUUM INTO；
            // 子目录里的备份同名文件仍按普通文件复制。
            const isTopLevel = path.dirname(source) === legacyDir;
            return !(isTopLevel && isSqliteFile(source));
          }
        });
        const legacyDb = path.join(legacyDir, 'gongkao.db');
        if (existsSync(legacyDb)) {
          const targetDb = path.join(tempDir, 'gongkao.db');
          const raw = openSqlite(legacyDb);
          try {
            raw.exec(`VACUUM INTO '${targetDb.replace(/'/g, "''")}'`);
          } finally {
            raw.close();
          }
        }
        // 同一卷上的 rename 是原子操作：要么旧数据完整出现在新目录，要么什么都没有。
        renameSync(tempDir, userData);
      } catch (error) {
        rmSync(tempDir, { recursive: true, force: true });
        throw error;
      }
      console.log(`[migrate] 旧数据目录已迁移：${legacyDir} -> ${userData}`);
      return;
    }
  } catch (error) {
    console.error('[migrate] 旧数据目录迁移失败（不影响启动）：', error);
  }
}

migrateLegacyUserData();

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // Electron 安全加固：禁止窗口导航到本地文件之外的任意 URL（dev server 除外），
  // 防止渲染层被注入内容后通过 location 跳出应用
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event, url) => {
      const dev = process.env['ELECTRON_RENDERER_URL'];
      // 只允许开发服务器与安装包内的渲染页；不能放行任意 file://，
      // 否则被注入的内容可以把页面导航到本地任意 HTML。
      const appFile = url.startsWith('file://') && /\/out\/renderer\//.test(url);
      const allowed = (dev !== undefined && dev.length > 0 && url.startsWith(dev)) || appFile;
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

  app.whenReady()
    .then(() => {
      Menu.setApplicationMenu(null);
      registerIpcHandlers();
      createWindow();

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
      });
    })
    .catch((error: unknown) => {
      // 初始化失败时不能静默继续（窗口不会出现，用户只看到进程在后台）。
      // 给出可操作的错误框后退出，避免留下一个永远打不开的幽灵进程。
      console.error('[main] app ready 初始化失败:', error);
      dialog.showErrorBox(
        '应用启动失败',
        `初始化主界面时发生错误：${error instanceof Error ? error.message : String(error)}\n\n请重试；若持续出现，请到「设置 → 数据备份」确认数据库文件或用备份恢复。`
      );
      app.quit();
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
    title: APP_NAME,
    backgroundColor: '#f1f5f9',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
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
      void shell.openExternal(details.url).catch((error: unknown) => {
        console.error('[main] 打开外部链接失败:', error);
        dialog.showErrorBox(
          '无法打开链接',
          `系统浏览器未能打开：${details.url}\n${error instanceof Error ? error.message : String(error)}`
        );
      });
    }
    return { action: 'deny' };
  });

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  const loadError = (error: unknown): void => {
    console.error('[main] 渲染页面加载失败:', error);
    dialog.showErrorBox(
      '界面加载失败',
      `无法加载应用界面：${error instanceof Error ? error.message : String(error)}\n\n请重新启动应用；若使用开发模式，请确认渲染进程 dev server 已启动。`
    );
  };
  if (devUrl !== undefined && devUrl.length > 0) {
    void mainWindow.loadURL(devUrl).catch(loadError);
    mainWindow.webContents.openDevTools();
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html')).catch(loadError);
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

// 未处理拒绝/异常必须留痕：主进程静默退出时用户看不到任何原因，恢复现场只能靠日志。
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandled promise rejection:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[main] uncaught exception:', error);
  // 未捕获异常后进程状态未知：给出可操作提示并退出，避免用户面对一个“活着但行为异常”的应用。
  try {
    dialog.showErrorBox(
      '应用发生未处理错误',
      `${error instanceof Error ? error.message : String(error)}\n\n应用将退出。请重新启动；若持续出现，请到「设置 → 数据备份」先备份数据库。`
    );
  } catch {
    // 弹窗失败（无 GUI 会话）时至少保留控制台日志
  }
  app.quit();
});
