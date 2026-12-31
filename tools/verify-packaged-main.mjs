/**
 * tools/verify-packaged-main.mjs — 直接加载「打包产物里的 main bundle」验证主进程逻辑。
 *
 * 为什么需要这个：本机无法启动 Electron 的图形窗口（见 PITFALLS.md C5），
 * 但「打包后的应用能不能正常工作」的核心风险其实在**主进程 + 数据库 + IPC**这一层。
 * 本脚本用 ELECTRON_RUN_AS_NODE 让 Electron 以 Node 模式加载 **asar 内的真实 main bundle**，
 * 然后用一个最小化的 electron 桩替换 BrowserWindow / ipcMain / app，
 * 真正跑起来并调用 IPC handler —— 等于「不用开窗口就把应用的后端跑了一遍」。
 *
 * 它验证的是「安装包里的那份代码」（不是源码、不是 out/）：
 *   1. asar 内的 main bundle 能被 Node 加载（语法/依赖/路径都对）
 *   2. 数据库能在打包路径下真实创建（better-sqlite3 原生模块可用）
 *   3. IPC handler 真实注册（数量对得上 contract）
 *   4. 端到端调用：保存题目 → 查列表 → 建会话 → 作答 → 交卷 → 分析 → 学习目标
 *
 * 用法：node tools/verify-packaged-main.mjs [release目录，默认 release]
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const APP = join(REPO, 'gongkao-app');
// 系统 %TEMP% 在受控环境里可能不可写（PITFALLS C5）；统一用项目内临时目录。
const TMP_BASE = join(APP, '.cache', 'tmp');
mkdirSync(TMP_BASE, { recursive: true });
const releaseDir = process.argv[2] ?? 'release';
const releasePath = join(APP, releaseDir);
const APP_VERSION = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')).version;

/**
 * 优先从**安装包内部**取出 app.asar（交付物权威来源）。
 * release/win-unpacked 可能因 asar 被系统进程锁定而停留在旧版本；安装包才是用户拿到的东西。
 */
let setupAsarPath = '';
let setupExtractRoot = '';
let setupResourcesRoot = '';
try {
  const setupNames = existsSync(releasePath)
    ? readdirSync(releasePath).filter((f) => f.endsWith('-setup.exe'))
    : [];
  const setupExe = setupNames.length > 0 ? join(releasePath, setupNames[0]) : '';
  const sevenZipCandidates = [
    join(REPO, 'tools', '7zip', 'full', '7z.exe'),
    join(APP, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
    join(APP, 'node_modules', '7zip-bin', 'win', 'ia32', '7za.exe')
  ];
  const sevenZip = sevenZipCandidates.find((candidate) => existsSync(candidate)) ?? '7z';
  if (setupExe !== '') {
    setupExtractRoot = mkdtempSync(join(TMP_BASE, 'pkg-setup-'));
    execFileSync(sevenZip, ['x', setupExe, `-o${join(setupExtractRoot, 'nsis')}`, '-y'], {
      timeout: 300000,
      stdio: 'ignore'
    });
    const nsisDir = join(setupExtractRoot, 'nsis');
    const appArchive = join(nsisDir, '$PLUGINSDIR', 'app-64.7z');
    if (existsSync(appArchive)) {
      const appDir = join(setupExtractRoot, 'app');
      execFileSync(sevenZip, ['x', appArchive, `-o${appDir}`, '-y'], {
        timeout: 600000,
        stdio: 'ignore'
      });
      const candidate = join(appDir, 'resources', 'app.asar');
      if (existsSync(candidate)) {
        setupAsarPath = candidate;
        setupResourcesRoot = join(appDir, 'resources');
      }
    } else {
      // 新版 electron-builder NSIS 安装包可直接解出完整应用目录（无 $PLUGINSDIR/app-64.7z 中间层）
      const candidate = join(nsisDir, 'resources', 'app.asar');
      if (existsSync(candidate)) {
        setupAsarPath = candidate;
        setupResourcesRoot = join(nsisDir, 'resources');
      }
    }
  }
} catch (error) {
  console.warn(`WARN 从安装包解出 app.asar 失败：${String(error).slice(0, 160)}`);
}
if (setupAsarPath === '') {
  // V-5：不静默回退到可能陈旧的 win-unpacked —— 明确标记为失败项（仍继续跑诊断信息）
  console.warn(
    'WARN 未能从安装包提取 app.asar，下面将回退 win-unpacked 仅作诊断；本次验证不会 PASS'
  );
}
const usedSetupPackage = setupAsarPath !== '';
const asarPath =
  setupAsarPath !== ''
    ? setupAsarPath
    : join(releasePath, 'win-unpacked', 'resources', 'app.asar');

// 内容包必须是安装包里 extraResources 带出来的那一份，而不是开发目录下的副本。
const packagedResourcesRoot =
  setupAsarPath !== ''
    ? setupResourcesRoot
    : join(releasePath, 'win-unpacked', 'resources');
const packagedContentPackRoot = join(packagedResourcesRoot, 'content-packs');
const packagedRealManifest = join(
  packagedContentPackRoot,
  'fenbi-real-papers',
  'manifest.json'
);
const packagedStarterManifest = join(packagedContentPackRoot, 'starter', 'manifest.json');
const packagedPackPresent =
  existsSync(packagedRealManifest) || existsSync(packagedStarterManifest);
// V-6f：题目总数从安装包内真实 manifest 读取，不再硬编码 3491/5943/9434
const readManifestQuestionCount = (packId) => {
  try {
    const file = join(packagedContentPackRoot, packId, 'manifest.json');
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return typeof parsed.questionCount === 'number' ? parsed.questionCount : null;
  } catch {
    return null;
  }
};
const expectedRealCount = readManifestQuestionCount('fenbi-real-papers');
const expectedShenlunCount = readManifestQuestionCount('fenbi-shenlun');
const expectedPackTotal =
  expectedRealCount !== null && expectedShenlunCount !== null
    ? expectedRealCount + expectedShenlunCount
    : null;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? ` — ${detail}` : ''}`);
}

if (!existsSync(asarPath)) {
  console.error(`找不到 asar: ${asarPath}`);
  process.exit(1);
}
// V-5：记录验证来源是否为安装包（首选），回退 win-unpacked 时该检查项失败
check(
  '0. 验证来源为安装包内 app.asar（非回退 win-unpacked）',
  usedSetupPackage,
  usedSetupPackage ? 'setup exe → app-64.7z → app.asar' : '回退 win-unpacked（可能陈旧）'
);

// 1. 解包 asar 到临时目录（Electron 的 Node 模式可以直接 require 解包后的文件）
const work = mkdtempSync(join(TMP_BASE, 'pkg-main-'));
const extracted = join(work, 'app');
execFileSync('npx', ['asar', 'extract', asarPath, extracted], {
  cwd: APP,
  shell: true,
  timeout: 300000,
  stdio: 'ignore'
});
check('1. asar 解包成功', existsSync(join(extracted, 'out', 'main', 'index.js')));

const dbPath = join(work, 'pkg-verify.db');

// 2. 写一个 runner：用 electron 桩 + 真实 main bundle + 真实 SQLite
const runnerPath = join(work, 'runner.cjs');
writeFileSync(
  runnerPath,
  `
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');

// ---- 最小 electron 桩：只实现 main bundle 真正用到的 API ----
const handlers = new Map();
const appEvents = new Map();
let readyResolve;
const readyPromise = new Promise((r) => { readyResolve = r; });

const fakeApp = {
  setName() {}, getPath() { return process.env.GONGKAO_USERDATA || path.dirname(process.env.GONGKAO_DB_PATH); },
  getVersion() { return '${APP_VERSION}'; },
  setAppUserModelId() {},
  requestSingleInstanceLock() { return true; },
  quit() {},
  whenReady() { setImmediate(() => readyResolve()); return readyPromise; },
  on(ev, cb) { appEvents.set(ev, cb); return fakeApp; },
  commandLine: { appendSwitch() {} }
};
const fakeIpcMain = {
  handle(channel, fn) { handlers.set(channel, fn); },
  removeHandler(channel) { handlers.delete(channel); }
};
const fakeWebContents = { send() {}, isDestroyed() { return false; }, setWindowOpenHandler() {} };
// 主进程会对 IPC 来源做白名单校验（必须是主窗口主 frame 且来自 out/renderer）。
// 这里的桩要模拟同样的 senderFrame，否则所有 handler 都会以「来源不受信任」拒绝。
const fakeFrame = {
  url: pathToFileURL(path.join(path.dirname(process.env.PKG_MAIN), '..', 'renderer', 'index.html')).href
};
fakeWebContents.mainFrame = fakeFrame;
class FakeBrowserWindow {
  constructor() {
    // main bundle 在 createWindow 里会访问 win.webContents.setWindowOpenHandler(...)
    // 桩要足够完整，否则会在创建窗口阶段抛错、中断后续 IPC 注册与验证
    this.webContents = fakeWebContents;
  }
  loadFile() { return Promise.resolve(); }
  loadURL() { return Promise.resolve(); }
  once() { return this; }
  on() { return this; }
  show() {}
  isVisible() { return true; }
  isDestroyed() { return false; }
  destroy() {}
  isMinimized() { return false; }
  restore() {}
  focus() {}
  static getAllWindows() { return []; }
}
const fakeWebContentsCreated = { on() {} };
const electronStub = {
  app: fakeApp,
  ipcMain: fakeIpcMain,
  BrowserWindow: FakeBrowserWindow,
  Menu: { setApplicationMenu() {} },
  screen: { getPrimaryDisplay() { return { workAreaSize: { width: 1280, height: 800 } }; } },
  shell: { openExternal() {}, openPath() { return Promise.resolve(''); } },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
  safeStorage: { isEncryptionAvailable() { return true; }, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() }
};

// 劫持 require('electron')：用 Module._load（比改 _resolveFilename + require.cache 更可靠，
// 因为 bundle 里是 Node 原生 require，会优先走 _load 的缓存与解析）
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return electronStub;
  return origLoad.call(this, request, parent, isMain);
};

(async () => {
  try {
    // 加载 asar 内真实的 main bundle
    require(path.join(process.env.PKG_MAIN));
  } catch (e) {
    console.log('MAIN_LOAD_ERROR ' + (e && e.stack ? e.stack.split('\\n').slice(0,6).join(' | ') : String(e)));
    process.exit(2);
  }

  // 等 app ready（桩会立刻 resolve），再等 IPC 注册
  await readyPromise;
  await new Promise((r) => setTimeout(r, 1200));

  const channels = [...handlers.keys()].sort();
  console.log('HANDLER_COUNT ' + channels.length);
  console.log('CHANNELS ' + channels.join(','));

  // ---- 端到端：直接调用 handler，等价于渲染层 invoke ----
  let lastCall = '(none)';
  const call = async (ch, payload) => {
    const fn = handlers.get(ch);
    if (!fn) throw new Error('missing handler: ' + ch);
    lastCall = ch;
    return await fn({ sender: fakeWebContents, senderFrame: fakeFrame }, payload);
  };

  const out = {};
  try {
    // ---- 内容包：真实内置包可见、首导、幂等、用户数据不被覆盖 ----
    const status = await call('content:status', {});
    out.bundledPackId = status.status.bundledPack?.packId ?? null;
    out.bundledQuestionCount = status.status.bundledPack?.questionCount ?? 0;
    out.bundledPacks = (status.status.bundledPacks ?? []).map((pack) => ({
      packId: pack.packId,
      questionCount: pack.questionCount
    }));
    out.bundledPackTotal = out.bundledPacks.reduce((sum, pack) => sum + pack.questionCount, 0);
    out.dbHealthy = status.status.healthy === true;

    const ensure = await call('content:ensureBundled', {});
    out.ensureImported = ensure.result?.imported ?? -1;
    out.ensureTotal = ensure.result?.total ?? 0;
    const ensureAgain = await call('content:ensureBundled', {});
    out.ensureAgainImported = ensureAgain.result?.imported ?? -1;
    out.ensureAgainSkipped = ensureAgain.result?.skipped ?? -1;
    const afterEnsure = await call('question:list', { page: 1, pageSize: 1, filters: {} });
    out.afterEnsureTotal = afterEnsure.total;

    const repoBefore = await call('content:repoConfigGet', {});
    out.repoInitiallyEmpty = repoBefore.config.repo === '' && repoBefore.config.hasToken === false;
    const testToken = 'ghp_TEST_ONLY_TOKEN_NOT_REAL';
    const repoAfter = await call('content:repoConfigSet', {
      repo: 'test-owner/test-repo',
      branch: 'main',
      path: '历年试卷/题库/.build/发布包/fenbi-real-papers',
      token: testToken
    });
    out.repoConfigured = repoAfter.config.repo === 'test-owner/test-repo' && repoAfter.config.hasToken === true;
    out.repoViewLeaksToken = JSON.stringify(repoAfter.config).includes(testToken);
    const repoFile = path.join(path.dirname(process.env.GONGKAO_DB_PATH), 'content-repo.json');
    out.repoFilePlaintext =
      fs.existsSync(repoFile) && fs.readFileSync(repoFile, 'utf8').includes(testToken);

    const picked = await call('content:pickPack', {});
    out.pickCanceled = picked.result === null;
    const backupPick = await call('recovery:restoreBackup', {});
    out.backupCanceled = backupPick.restored === false;

    // 保存一道题
    const saved = await call('question:save', {
      type: 'single_choice', stem: '打包验证题：下列说法正确的是？',
      options: { A: '甲', B: '乙', C: '丙', D: '丁' }, correctAnswer: ['A'],
      explanation: '解析', module: 'verbal', subModule: '逻辑填空', difficulty: 3,
      source: '打包验证', year: 2025, cognitiveLevel: null, material: null, groupId: null, tags: ['验证']
    });
    out.saveId = saved.id;

    // 再走一次内容包恢复（健康库，skip）→ 不得覆盖刚保存的用户题目
    const restored = await call('content:restoreFromBundle', {});
    out.restoreImported = restored.result.imported;
    out.restoreSkipped = restored.result.skipped;
    out.restoreTotal = restored.result.total;
    const afterRestore = await call('question:list', { page: 1, pageSize: 1, filters: {} });
    out.afterRestoreTotal = afterRestore.total;

    // 查列表
    const list = await call('question:list', { page: 1, pageSize: 10, filters: {} });
    out.listTotal = list.total;

    // 建会话 + 作答 + 交卷
    const sess = await call('session:start', {
      mode: 'sequential', title: '打包验证卷', questionIds: [saved.id]
    });
    out.sessionId = sess.sessionId;
    const ans = await call('session:saveAnswer', {
      sessionId: sess.sessionId, questionId: saved.id, userAnswer: 'A',
      timeSpentSeconds: 12, markedUncertain: false, markedFavorite: true
    });
    out.isCorrect = ans.isCorrect;
    const fin = await call('session:finish', { sessionId: sess.sessionId });
    out.answered = fin.answeredCount;
    const sessionScore = await call('analytics:sessionScore', { sessionId: sess.sessionId });
    out.scorePercent = sessionScore.percent;
    out.scoreMethod = sessionScore.method;
    out.scoreRaw = [sessionScore.rawEarned, sessionScore.rawMax];

    // 旧 studyMode 字段必须被忽略：新版本统一按做题处理，不再有背题 no-op。
    const legacy = await call('session:start', {
      mode: 'paper', title: '旧背题字段忽略验证', questionIds: [saved.id], studyMode: true
    });
    const legacyAns = await call('session:saveAnswer', {
      sessionId: legacy.sessionId, questionId: saved.id, userAnswer: 'A',
      timeSpentSeconds: 3, markedUncertain: true, markedFavorite: true
    });
    const legacySession = await call('session:get', { id: legacy.sessionId });
    out.studyModeFlag = legacySession.session.studyMode === false;
    out.studyGuard = legacyAns.isCorrect === true;
    out.studyRecords = legacySession.records.length;
    await call('session:finish', { sessionId: legacy.sessionId });
    const del = await call('session:delete', { ids: [legacy.sessionId] });
    out.deletedSessions = del.deleted;

    // 题库导出：保存对话框被桩为「取消」，返回 savedPath=null 且 count 正确
    const exported = await call('question:export', { format: 'json', scope: 'all' });
    out.exportCount = exported.count;
    out.exportCanceled = exported.savedPath === null;

    // 分析（走物化表）
    const mod = await call('analytics:moduleSummary', {});
    out.moduleCount = mod.summaries.length;
    const gaps = await call('analytics:moduleGaps', {});
    out.gapCount = gaps.rows.length;
    const trend = await call('analytics:scoreTrend', { limit: 10 });
    out.trendPoints = trend.points.length;

    // 学习目标
    const goal = await call('goals:set', { targetScore: 80, moduleTargets: { verbal: 0.85 }, examDate: null });
    out.goalScore = goal.goal.targetScore;

    // 考点对齐
    const align = await call('taxonomy:alignSuggestions', {});
    out.alignCount = align.suggestions.length;

    // 导入批次
    const batches = await call('import:batches', { limit: 5 });
    out.batchCount = batches.batches.length;

    console.log('E2E_OK ' + JSON.stringify(out));
  } catch (e) {
    console.log(
      'E2E_ERROR ' +
        (e && e.message ? e.message : String(e)) +
        ' @ ' +
        lastCall +
        (e && e.stack ? ' | ' + e.stack.split('\\n').slice(0, 5).join(' | ') : '')
    );
    process.exit(3);
  }
  process.exit(0);
})();
`
);

const electronExe = join(APP, 'node_modules', 'electron', 'dist', 'electron.exe');
const env = { ...process.env };
delete env['ELECTRON_RUN_AS_NODE'];
env['ELECTRON_RUN_AS_NODE'] = '1'; // 以纯 Node 模式运行 runner（正是我们要验证的「加载能力」）
env['PKG_MAIN'] = join(extracted, 'out', 'main', 'index.js');
env['GONGKAO_DB_PATH'] = dbPath;
env['GONGKAO_USERDATA'] = work;
env['GONGKAO_CONTENT_PACK_ROOT'] = packagedContentPackRoot;
env['TEMP'] = join(APP, '.cache', 'tmp');
env['TMP'] = join(APP, '.cache', 'tmp');

let stdout = '';
let childNote = '';
try {
  stdout = execFileSync(electronExe, [runnerPath], {
    env,
    encoding: 'utf-8',
    timeout: 900000,
    stdio: ['ignore', 'pipe', 'pipe']
  });
} catch (e) {
  stdout = `${e.stdout ?? ''}${e.stderr ?? ''}`;
  childNote = `status=${e.status ?? '?'} signal=${e.signal ?? '-'} killed=${e.killed === true}`;
}
const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
const find = (prefix) => lines.find((l) => l.startsWith(prefix)) ?? '';

const loadErr = find('MAIN_LOAD_ERROR');
check('2. 打包的 main bundle 可被加载', loadErr === '', loadErr.slice(0, 220));

if (loadErr === '' && !lines.some((l) => l.startsWith('HANDLER_COUNT'))) {
  // runner 自身语法错/启动崩溃时，真正的错误只在子进程输出里；不能只报「0 条」。
  console.log('RUNNER_OUTPUT_TAIL\n' + lines.slice(-25).join('\n'));
}

const handlerCount = Number((find('HANDLER_COUNT') || 'HANDLER_COUNT 0').split(' ')[1]);
check('3. IPC handler 已注册（>50 条）', handlerCount > 50, `${handlerCount} 条`);

// 关键通道都要在
const channels = (find('CHANNELS') || '').replace('CHANNELS ', '').split(',').filter(Boolean);
const required = [
  'question:save', 'question:list', 'question:export', 'session:start', 'session:saveAnswer', 'session:finish',
  'session:delete', 'analytics:moduleSummary', 'analytics:moduleGaps', 'analytics:scoreTrend',
  'goals:set', 'taxonomy:alignSuggestions', 'import:batches',
  'ai:diagnose', 'ai:explainQuestion', 'draft:get',
  'content:status', 'content:ensureBundled', 'content:pickPack', 'content:restoreFromBundle',
  'content:repoConfigGet', 'content:repoConfigSet', 'content:repoImport', 'content:cancel',
  'source:library', 'source:stats',
  'recovery:restoreBackup'
];
const missingCh = required.filter((c) => !channels.includes(c));
check('4. 关键通道齐全', missingCh.length === 0, missingCh.length ? `缺: ${missingCh.join(',')}` : `${required.length} 条全部存在`);

const e2e = find('E2E_OK');
check('5. 端到端调用成功（存题→列表→答题→交卷→分析→目标→对齐）', e2e !== '', e2e || find('E2E_ERROR'));
if (e2e === '' && !find('E2E_ERROR')) {
  // 进程超时/崩溃时不会有 E2E_ERROR；把最后几行子进程输出带出来
  console.log(`RUNNER_ABORTED ${childNote}`);
  console.log('RUNNER_OUTPUT_TAIL\n' + lines.slice(-25).join('\n'));
}

if (e2e !== '') {
  const payload = JSON.parse(e2e.slice('E2E_OK '.length));
  check('6. 保存的题目能查到', payload.listTotal >= 1, `total=${payload.listTotal}`);
  check('7. 判分正确（正确答案 A，答 A）', payload.isCorrect === true, `isCorrect=${payload.isCorrect}`);
  check('8. 交卷计数正确', payload.answered === 1, `answered=${payload.answered}`);
  check('9. 分析通道返回正常（模块/目标差距/趋势）',
    payload.moduleCount > 0 && payload.gapCount > 0,
    `modules=${payload.moduleCount} gaps=${payload.gapCount} trend=${payload.trendPoints}`);
  check('10. 学习目标写入生效', payload.goalScore === 80, `targetScore=${payload.goalScore}`);
  check('11. 考点对齐扫描可用', payload.alignCount >= 0, `suggestions=${payload.alignCount}`);
  check('12. 旧 studyMode 字段被忽略（统一按做题记录）',
    payload.studyModeFlag === true && payload.studyGuard === true && payload.studyRecords === 1,
    `studyModeOff=${payload.studyModeFlag} judged=${payload.studyGuard} records=${payload.studyRecords}`);
  check('13. 练习场次删除可用', payload.deletedSessions === 1, `deleted=${payload.deletedSessions}`);
  check('14. 题库导出通道可用（取消时 savedPath=null）',
    payload.exportCanceled === true && payload.exportCount >= 1,
    `count=${payload.exportCount} canceled=${payload.exportCanceled}`);
  check(
    `16. 安装包内两个真实内容包可见（行测 ${String(expectedRealCount)} 题 / 申论 ${String(expectedShenlunCount)} 题）`,
    packagedPackPresent &&
      payload.dbHealthy === true &&
      expectedRealCount !== null &&
      expectedShenlunCount !== null &&
      Array.isArray(payload.bundledPacks) &&
      payload.bundledPacks.some(
        (p) => p.packId === 'fenbi-real-papers' && p.questionCount === expectedRealCount
      ) &&
      payload.bundledPacks.some(
        (p) => p.packId === 'fenbi-shenlun' && p.questionCount === expectedShenlunCount
      ) &&
      expectedPackTotal !== null &&
      payload.bundledPackTotal === expectedPackTotal,
    `present=${packagedPackPresent} packs=${JSON.stringify(payload.bundledPacks)} total=${String(payload.bundledPackTotal)} expected=${String(expectedPackTotal)}`
  );
  check(
    `17. 首次导入 ${String(expectedPackTotal)} 题（两包）；重复 ensureBundled 幂等`,
    expectedPackTotal !== null &&
      payload.ensureImported === expectedPackTotal &&
      payload.ensureTotal === expectedPackTotal &&
      payload.afterEnsureTotal === expectedPackTotal &&
      payload.ensureAgainImported === 0 &&
      payload.ensureAgainSkipped === expectedPackTotal,
    `ensure=${payload.ensureImported}/${payload.ensureTotal} list=${payload.afterEnsureTotal} again=${payload.ensureAgainImported}/${payload.ensureAgainSkipped}`
  );
  check(
    '18. 内容包恢复 skip，不覆盖用户新增题目',
    expectedPackTotal !== null &&
      payload.restoreImported === 0 &&
      payload.restoreSkipped === expectedPackTotal &&
      payload.restoreTotal === expectedPackTotal &&
      payload.afterRestoreTotal === expectedPackTotal + 1,
    `imported=${payload.restoreImported} skipped=${payload.restoreSkipped} total=${payload.restoreTotal} db=${payload.afterRestoreTotal}`
  );
  check(
    '19. 选择内容包/备份恢复的取消路径安全返回',
    payload.pickCanceled === true && payload.backupCanceled === true,
    `pickCanceled=${payload.pickCanceled} backupCanceled=${payload.backupCanceled}`
  );
  check(
    '20. GitHub 配置不回显令牌且落盘无明文',
    payload.repoInitiallyEmpty === true &&
      payload.repoConfigured === true &&
      payload.repoViewLeaksToken === false &&
      payload.repoFilePlaintext === false,
    `init=${payload.repoInitiallyEmpty} configured=${payload.repoConfigured} viewLeak=${payload.repoViewLeaksToken} filePlaintext=${payload.repoFilePlaintext}`
  );
  check(
    '21. 成绩计算通道可用（单题全对按模块权重 100 分）',
    payload.scorePercent === 100 &&
      payload.scoreMethod === 'module_weights' &&
      Array.isArray(payload.scoreRaw) &&
      payload.scoreRaw[0] === payload.scoreRaw[1],
    `percent=${payload.scorePercent} method=${payload.scoreMethod} raw=${JSON.stringify(payload.scoreRaw)}`
  );
}

// 数据库是否真实创建（证明 better-sqlite3 原生模块在打包路径下可用）
check('15. 打包路径下 SQLite 数据库已创建', existsSync(dbPath), dbPath);

rmSync(work, { recursive: true, force: true });
if (setupExtractRoot !== '') rmSync(setupExtractRoot, { recursive: true, force: true });
void readdirSync;

const failed = results.filter((r) => !r.ok);
console.log(`\n[verify-packaged-main] ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  console.log(`[verify-packaged-main] FAILED: ${failed.map((f) => f.name).join(', ')}`);
  process.exit(1);
}
console.log('[verify-packaged-main] ALL PASS');
