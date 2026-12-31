/**
 * main/index.ts — 主进程入口（提示词 2/9）。
 * - 单实例锁；窗口 1280×800（不小于 1024×640）。
 * - contextIsolation + preload 窄接口；渲染进程零 Node 能力（纯本地学习软件，不启用沙箱）。
 * - IPC 在 app ready 前注册；数据库在首次调用时惰性初始化。
 */
import { app, BrowserWindow, dialog, Menu, Notification, screen, shell } from 'electron';
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { registerIpcHandlers, startUserDataInitialization } from './ipc/register';
import { setCloseRecoveryActions } from './closeRecovery';
import { resolveDebugPort } from './debugPort';
import { closeDb, getDb, openSqlite } from './db/client';
import {
  exportAllUserData,
  flushScheduledUserDataExport,
  getManifestCounts,
  hasUserDataManifest,
  isUserDataDirty,
  verifyUserDataCounts,
  verifyUserDataExport
} from './services/userDataService';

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
// 个人离线应用：本地页面不需要 HTTP 磁盘缓存；限制缓存上限，避免长期运行时
// %APPDATA%/公考小究/Cache 无限增长（尤其是反复打开 7,474 套试卷列表后）。
app.commandLine.appendSwitch('disable-http-cache');
app.commandLine.appendSwitch('disk-cache-size', String(100 * 1024 * 1024));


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
  try {
    mkdirSync(userDataOverride, { recursive: true });
  } catch (error) {
    // 目录不可写（例如受限的自动化会话）不应让主进程在启动阶段直接弹崩溃对话框：
    // 记录原因后继续，后续数据库 / 导出会给出更具体的错误提示。
    console.error('[main] 无法创建自定义 userData 目录:', userDataOverride, error);
  }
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
 *
 * S-11：remote-allow-origins=* 会让任意本机进程 / 浏览器页面通过 CDP 接管渲染层（拥有全部
 * IPC 权限）。打包态默认禁用，自动化验证脚本需同时设置 GONGKAO_DEBUG_ALLOW_PACKAGED=1。
 */
const debugPort = resolveDebugPort(process.env, app.isPackaged);
if (debugPort !== null) {
  app.commandLine.appendSwitch('remote-debugging-port', String(debugPort));
  app.commandLine.appendSwitch('remote-allow-origins', '*');
  console.log(`[main] remote debugging enabled on port ${debugPort}`);
} else if (app.isPackaged && process.env['GONGKAO_DEBUG_PORT'] !== undefined) {
  console.warn(
    '[main] 已忽略 GONGKAO_DEBUG_PORT：打包态默认禁用远程调试（自动化验证请同时设置 GONGKAO_DEBUG_ALLOW_PACKAGED=1）'
  );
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
  // 拿不到锁的进程绝不能继续注册 close/before-quit：否则它会在无窗口状态下
  // 执行 user-data 导出并与主实例并发写同一目录。
  app.exit(0);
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
      // 窗口先显示；个人数据目录/缓存重建在后台完成，完成后再放行需要数据库的 IPC。
      startUserDataInitialization();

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
      isQuitting = true;
      app.quit();
    });
}
let isQuitting = false;
let closeInProgress = false;
/** 干净退出且个人数据 JSON 校验通过后，SQLite 缓存可以删除；下次启动从 JSON 重建。 */
let purgeCacheOnQuit = false;
let cacheDbPathForPurge: string | null = null;

/**
 * 关闭前让渲染层把笔记/申论/草稿纸的防抖内容写入 SQLite。
 * 渲染层通过 window.__gongkaoFlushAll() 注册 flush；任何失败或超时都必须阻止
 * 后续“完整保存”流程，不能把未落盘的编辑当成已保存。
 */
async function flushRendererBeforeClose(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed()) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('渲染层保存超时（3 秒）')), 3000);
    });
    const result: unknown = await Promise.race([
      win.webContents.executeJavaScript(
        'window.__gongkaoFlushAll ? window.__gongkaoFlushAll() : null',
        true
      ),
      timeout
    ]);
    if (result !== null && typeof result === 'object') {
      const payload = result as { ok?: unknown; failures?: unknown };
      if (payload.ok === false) {
        const failures = Array.isArray(payload.failures)
          ? payload.failures.filter((item): item is string => typeof item === 'string')
          : [];
        const detail = failures.slice(0, 3).join('；');
        throw new Error(
          failures.length > 0
            ? `有 ${failures.length} 个编辑内容未保存：${detail}`
            : '渲染层报告有编辑内容未保存'
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[close] 渲染层 flush 失败，已中止关闭保存:', error);
    throw new Error(`关闭前保存未完成：${message}`);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function restoreWindow(win: BrowserWindow | null): void {
  if (win === null || win.isDestroyed()) return;
  win.restore();
  win.show();
  win.focus();
}

/** 关闭保存失败时把 errno / cause 一并展示，用户才能判断是磁盘满、权限还是数据损坏。 */
function describeSaveError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error as NodeJS.ErrnoException).code;
  const cause = (error as { cause?: unknown }).cause;
  const parts = [error.message];
  if (typeof code === 'string' && code !== '') parts.push(`错误码：${code}`);
  if (cause !== undefined) {
    parts.push(`底层原因：${cause instanceof Error ? cause.message : String(cause)}`);
  }
  return parts.join('；');
}

/**
 * 保存失败提示：此时窗口已经最小化，页面内横幅可能看不到，所以同时发系统通知。
 * 通知不可用（系统禁用/无权限）不影响应用继续运行。
 */
function notifyCloseSaveFailed(win: BrowserWindow, message: string): void {
  if (!win.isDestroyed()) {
    try {
      win.webContents.send('app:closeSaveFailed', { message });
    } catch (error) {
      console.warn('[close] 无法向渲染层发送保存失败提示:', error);
    }
  }
  try {
    if (Notification.isSupported()) {
      new Notification({
        title: '个人数据保存失败，窗口已最小化',
        body: `${message}\n恢复窗口后可重试保存；应用不会自动退出。`
      }).show();
    }
  } catch (error) {
    console.warn('[close] 无法发送系统通知:', error);
  }
}

/**
 * 关闭前保存：先让渲染层 flush 防抖内容，最小化窗口，把个人数据导出到桌面
 * user-data 的 staging 目录并校验，再目录级切换；校验通过后才弹「可以安全退出」。
 *
 * 保存失败时按用户要求**默认最小化并保持运行**（不弹模态框、不提供默认退出），
 * 同时通过系统通知 + 页面内非模态横幅告知失败原因；用户恢复窗口后可选择
 * 「重试保存」或明确「不保存直接退出」。
 */
async function beginCloseSave(): Promise<void> {
  if (closeInProgress) return;
  const win = mainWindow;
  // 启动失败/窗口已销毁时没有可交互界面，不能弹保存对话框，否则会留下幽灵进程。
  if (win === null || win.isDestroyed()) {
    isQuitting = true;
    app.exit(0);
    return;
  }

  closeInProgress = true;
  try {
    win.minimize();
    await flushRendererBeforeClose(win);
    const ctx = getDb();
    // 平时已经按防抖把变更写进 user-data；关闭时只冲掉最后一个防抖窗口，
    // 不再无条件全量重写，避免用户等半天。
    flushScheduledUserDataExport(ctx);
    if (!hasUserDataManifest() || isUserDataDirty()) {
      exportAllUserData(ctx);
    }
    const verification = verifyUserDataExport();
    if (!verification.ok) {
      throw new Error(verification.errors.slice(0, 5).join('；'));
    }
    const counts = verifyUserDataCounts(ctx);
    if (!counts.ok) {
      throw new Error(counts.errors.slice(0, 5).join('；'));
    }
    const manifestCounts = getManifestCounts();
    // 个人数据 JSON 已完整校验：记录缓存库路径，用户确认退出后删除缓存。
    // 只删 SQLite 缓存，不动桌面 gongkao-xiaojiu/user-data。
    cacheDbPathForPurge = getDb().dbPath;
    // 注意：这里不能提前把 closeInProgress 置回 false。保存完成后的确认框还开着，
    // 再点一次 X 会并发启动第二次保存并叠出第二个对话框（preventDefault 已生效，窗口关不掉）。
    // 留在应用分支才解除；退出分支直接 isQuitting。
    // 自动化冒烟：无人值守时自动确认退出，便于验证「关闭后清理 SQLite 缓存」。
    if (process.env['GONGKAO_AUTO_EXIT'] === '1') {
      purgeCacheOnQuit = true;
      isQuitting = true;
      app.quit();
      return;
    }
    const result = await dialog.showMessageBox({
      type: 'info',
      title: '个人数据已保存',
      message: '个人数据已完整保存到桌面 gongkao-xiaojiu。',
      detail: `已保存 ${manifestCounts['sessions'] ?? 0} 场练习、${manifestCounts['answers'] ?? 0} 条作答、${manifestCounts['notes'] ?? 0} 条笔记。
现在可以安全退出。`,
      buttons: ['退出应用', '留在应用'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    if (result.response === 0) {
      purgeCacheOnQuit = true;
      isQuitting = true;
      app.quit();
    } else {
      purgeCacheOnQuit = false;
      closeInProgress = false;
      restoreWindow(win);
    }
  } catch (error) {
    console.error('[close] 个人数据保存失败:', error);
    closeInProgress = false;
    // 用户要求：数据库与文件对比正确才弹「保存完成 / 可退出」；
    // 否则点 X 默认最小化，应用保持运行，绝不在这里直接退出或弹出默认退出选项。
    if (!win.isDestroyed()) win.minimize();
    notifyCloseSaveFailed(win, describeSaveError(error));
  }
}

// 关闭保存失败后的用户动作由 IPC handler 触发；默认动作（点 X）永远是最小化，不退出。
setCloseRecoveryActions({
  retry: () => {
    void beginCloseSave();
  },
  forceQuit: () => {
    // 只有用户明确选择「不保存直接退出」才走到这里；保留数据库，避免下次启动丢作答。
    purgeCacheOnQuit = false;
    isQuitting = true;
    app.quit();
  }
});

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
  // 2 秒后兜底显示，避免窗口永远隐藏。
  // GONGKAO_HEADLESS=1 只用于自动化冒烟：窗口保持隐藏，CDP 仍可连接，不打扰用户。
  const headless = process.env['GONGKAO_HEADLESS'] === '1';
  let shown = false;
  const showWindow = (): void => {
    if (headless || shown || mainWindow === null || mainWindow.isDestroyed()) return;
    shown = true;
    mainWindow.show();
  };
  if (!headless) {
    mainWindow.once('ready-to-show', showWindow);
  }
  const fallbackTimer = setTimeout(showWindow, 2000);
  fallbackTimer.unref();
  mainWindow.on('closed', () => {
    clearTimeout(fallbackTimer);
  });

  // 点击窗口 X：先最小化并导出/校验个人数据，保存完成后再让用户选择退出。
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    void beginCloseSave();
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

app.on('before-quit', (event) => {
  if (isQuitting) return;
  event.preventDefault();
  void beginCloseSave();
});

app.on('will-quit', () => {
  closeDb();
  // 干净退出：user-data JSON 已通过 manifest/sha256/计数校验，SQLite 只是缓存。
  // 删除 db / wal / shm，下次启动 ensureUserDataReady 会从 JSON 重建。
  if (
    purgeCacheOnQuit &&
    cacheDbPathForPurge !== null &&
    process.env['GONGKAO_DB_PATH'] === undefined
  ) {
    const base = cacheDbPathForPurge;
    for (const file of [base, `${base}-wal`, `${base}-shm`]) {
      try {
        rmSync(file, { force: true });
      } catch (error) {
        console.warn('[cache] 删除 SQLite 缓存失败（下次启动会复用旧缓存）:', file, error);
      }
    }
    console.log('[cache] 已清理 SQLite 缓存，下次启动从 user-data 重建');
  }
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
  isQuitting = true;
  app.quit();
});
