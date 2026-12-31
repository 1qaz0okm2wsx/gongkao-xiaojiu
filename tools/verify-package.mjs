/**
 * tools/verify-package.mjs — 打包产物验证（安装包到底能不能用）。
 *
 * 背景：本机 Electron GUI 无法启动（已知环境限制，见 PROGRESS「本机构建注意事项」），
 * 因此无法「双击安装包后用鼠标点」。本脚本用**可验证的替代链路**覆盖同样的风险点：
 *
 *   1. 安装包存在、体积合理、文件名带正确版本号
 *   2. 解包目录里的 exe 是可执行的 Electron（`--version` 能输出 Node 版本）
 *   3. app.asar 结构完整（main / preload / renderer 三件套齐全）
 *   4. **代码内容核对**：本轮修复的每个关键模块名都能在 main bundle 里找到
 *      （防止「改了源码但没重新打包」这种最常见事故）
 *   5. **renderer 一致性**：asar 里的 index-*.js 文件名必须与 out/renderer 一致
 *      —— 一致即表示「装进安装包的界面就是跑过 npm run verify:ui 的那份构建」
 *   6. better-sqlite3 原生模块被正确 asarUnpack（打包后最常见的一类崩溃原因）
 *
 * 用法：node tools/verify-package.mjs [release目录名，默认 release]
 */
import { existsSync, readdirSync, readFileSync, statSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const APP = join(REPO, 'gongkao-app');
// 系统 %TEMP% 在受控环境里可能不可用；核验临时文件统一放项目内。
const TMP_BASE = join(APP, '.cache', 'tmp');
mkdirSync(TMP_BASE, { recursive: true });
const releaseDir = join(APP, process.argv[2] ?? 'release');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? ` — ${detail}` : ''}`);
}

// ---------- 1. 安装包 ----------
if (!existsSync(releaseDir)) {
  console.error(`release 目录不存在: ${releaseDir}`);
  process.exit(1);
}
const exes = readdirSync(releaseDir).filter((f) => f.endsWith('-setup.exe'));
const version = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf-8')).version;
const setupName = `公考小究-${version}-x64-setup.exe`;
const setupPath = join(releaseDir, setupName);
check(
  '1. 安装包存在且版本号正确',
  exes.includes(setupName),
  exes.length > 0 ? `实际: ${exes.join(', ')}` : '未找到 setup.exe'
);
if (existsSync(setupPath)) {
  const sizeMB = statSync(setupPath).size / 1024 / 1024;
  check('2. 安装包体积合理（50–1500MB，含行测+申论内容包）', sizeMB > 50 && sizeMB < 1500, `${sizeMB.toFixed(1)}MB`);
}

// ---------- 2. 从安装包内解出真实应用（比 win-unpacked 更权威） ----------
// 背景：release/win-unpacked 可能因 asar 被系统进程锁定而停留在旧版本；安装包才是交付物。
// 用项目内 7-Zip 解开 NSIS → $PLUGINSDIR/app-64.7z → 真实应用目录，后续所有检查都针对它。
const unpackedWork = mkdtempSync(join(TMP_BASE, 'setup-unpack-'));
const sevenZipCandidates = [
  join(REPO, 'tools', '7zip', 'full', '7z.exe'),
  join(APP, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
  join(APP, 'node_modules', '7zip-bin', 'win', 'ia32', '7za.exe')
];
const sevenZip = sevenZipCandidates.find((candidate) => existsSync(candidate)) ?? '7z';
let unpacked = '';
try {
  if (existsSync(setupPath)) {
    execFileSync(sevenZip, ['x', setupPath, `-o${join(unpackedWork, 'nsis')}`, '-y'], {
      timeout: 300000,
      stdio: 'ignore'
    });
    const nsisDir = join(unpackedWork, 'nsis');
    const appArchive = join(nsisDir, '$PLUGINSDIR', 'app-64.7z');
    if (existsSync(appArchive)) {
      unpacked = join(unpackedWork, 'app');
      execFileSync(sevenZip, ['x', appArchive, `-o${unpacked}`, '-y'], {
        timeout: 600000,
        stdio: 'ignore'
      });
    } else if (existsSync(join(nsisDir, 'resources', 'app.asar'))) {
      // 新版 electron-builder NSIS 安装包可直接解出完整应用目录（无 $PLUGINSDIR/app-64.7z 中间层）
      unpacked = nsisDir;
    }
  }
} catch (e) {
  console.log(`WARN 安装包解包失败：${String(e).slice(0, 160)}`);
}
const exePath = join(unpacked, '公考小究.exe');
check('3. 安装包内可解出主 exe', existsSync(exePath), unpacked === '' ? '解包失败' : exePath);

if (existsSync(exePath)) {
  // 打包后的 Electron exe 会把未知参数当坏选项，但 --version 是被支持的
  try {
    const out = execFileSync(exePath, ['--version'], {
      encoding: 'utf-8',
      timeout: 20000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    }).trim();
    check('4. exe 可执行且为 Electron 运行时', /^v\d+\.\d+\.\d+/.test(out), out);
  } catch (e) {
    check('4. exe 可执行且为 Electron 运行时', false, String(e).slice(0, 120));
  }
}

// ---------- 3. asar 结构 + 代码内容 ----------
const asarPath = join(unpacked, 'resources', 'app.asar');
check('5. app.asar 存在', existsSync(asarPath));
if (existsSync(asarPath)) {
  const asarSizeMB = statSync(asarPath).size / 1024 / 1024;
  check('6. asar 体积合理（>20MB 说明依赖已打进去）', asarSizeMB > 20, `${asarSizeMB.toFixed(1)}MB`);

  const tmp = mkdtempSync(join(TMP_BASE, 'asar-verify-'));
  try {
    execFileSync('npx', ['asar', 'extract', asarPath, tmp], {
      cwd: APP,
      shell: true,
      timeout: 180000,
      stdio: 'ignore'
    });

    const mainJs = join(tmp, 'out', 'main', 'index.js');
    const preloadJs = join(tmp, 'out', 'preload', 'index.js');
    const rendererHtml = join(tmp, 'out', 'renderer', 'index.html');
    check(
      '7. 三件套齐全（main / preload / renderer）',
      existsSync(mainJs) && existsSync(preloadJs) && existsSync(rendererHtml)
    );

    if (existsSync(mainJs)) {
      const main = readFileSync(mainJs, 'utf-8');
      // 本轮及近几轮的关键模块：任何一个缺失都说明「源码改了但没重新打包」
      const markers = [
        ['question_latest_outcome', '物化表'],
        ['study_goals', '学习目标'],
        ['import_batches', '导入批次'],
        ['taxonomy:alignSuggestions', '考点对齐'],
        ['essay:highlights', '材料高亮'],
        ['ai:diagnose', 'AI 诊断'],
        ['ai:explainQuestion', 'AI 讲解'],
        ['draft:get', '草稿纸专用通道'],
        ['session:delete', '练习历史批量删除'],
        ['study_mode', '背题模式'],
        ['question:export', '题库导出'],
        ['orderScopedQuestions', '错题排序'],
        ['PAPER_MODULE_ORDER', '真题卷模块分节'],
        ['content:restoreFromBundle', '内容包恢复'],
        ['content:repoImport', '私有仓库内容包'],
        ['analytics:sessionScore', '按卷成绩计算通道'],
        ['按试卷章节预设分值逐题分摊', '成绩计算说明'],
        ['GONGKAO_SOURCE_LIBRARY_ROOT', '源题库目录覆盖'],
        ['source:stats', '轻量源题库统计'],
        ['wrongBookScopeSql', '错题口径唯一实现'],
        ['q2subQuestionIds', '申论导语母题识别'],
        ['app:closeSaveFailed', '关闭保存失败事件'],
        ['app:closeRecovery', '关闭保存失败恢复通道']
      ];
      const missing = markers.filter(([m]) => !main.includes(m)).map(([m, label]) => `${label}(${m})`);
      check(
        '8. 近几轮修复全部进包',
        missing.length === 0,
        missing.length === 0 ? `${markers.length} 项全部命中` : `缺少: ${missing.join(', ')}`
      );
    }

    // ---------- 4. renderer 一致性 ----------
    const outAssets = readdirSync(join(APP, 'out', 'renderer', 'assets')).filter((f) =>
      /^index-.*\.js$/.test(f)
    );
    const asarAssetsDir = join(tmp, 'out', 'renderer', 'assets');
    const asarAssets = existsSync(asarAssetsDir)
      ? readdirSync(asarAssetsDir).filter((f) => /^index-.*\.js$/.test(f))
      : [];
    const same =
      outAssets.length > 0 &&
      asarAssets.length > 0 &&
      outAssets.every((f) => asarAssets.includes(f));
    check(
      '9. 打包的 renderer 与已验证构建一致',
      same,
      same
        ? asarAssets.join(', ')
        : `out=[${outAssets.join(',')}] asar=[${asarAssets.join(',')}] —— 说明打包后又改了源码，需重新 build+package`
    );

    // ---------- 5. 原生模块 asarUnpack ----------
    const nativeDir = join(unpacked, 'resources', 'app.asar.unpacked', 'node_modules', 'better-sqlite3');
    const nativeOk = existsSync(nativeDir) && existsSync(join(nativeDir, 'build', 'Release', 'better_sqlite3.node'));
    check('10. better-sqlite3 已 asarUnpack（否则启动即崩）', nativeOk, nativeDir);

    // ---------- 6. 题库内容包已随安装包分发 ----------
    const packRoot = join(unpacked, 'resources', 'content-packs');
    const packManifests = existsSync(packRoot)
      ? readdirSync(packRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(packRoot, entry.name, 'manifest.json'))
          .filter((file) => existsSync(file))
      : [];
    check(
      '11. 内置题库内容包已随安装包分发',
      packManifests.length > 0,
      packManifests.length > 0 ? `${packManifests.length} 个内容包` : `未找到 ${packRoot}`
    );

    // ---------- 7. Electron 运行时文件齐全 ----------
    // 缺 ffmpeg.dll 时双击 exe 会弹「由于找不到 ffmpeg.dll，无法继续执行代码」。
    // 安装包内必须齐全；win-unpacked 可能是中断打包留下的半成品，不能作为交付物。
    const runtimeFiles = [
      'ffmpeg.dll',
      'libEGL.dll',
      'libGLESv2.dll',
      'icudtl.dat',
      'resources.pak',
      'v8_context_snapshot.bin',
      'vk_swiftshader.dll',
      '公考小究.exe'
    ];
    const missingRuntime = runtimeFiles.filter((file) => !existsSync(join(unpacked, file)));
    const localesOk =
      existsSync(join(unpacked, 'locales')) &&
      readdirSync(join(unpacked, 'locales')).some((file) => file.endsWith('.pak'));
    check(
      '12. Electron 运行时齐全（含 ffmpeg.dll / locales）',
      missingRuntime.length === 0 && localesOk,
      missingRuntime.length === 0 && localesOk
        ? `${runtimeFiles.length} 个文件 + locales 全部存在`
        : `缺少: ${missingRuntime.join(', ')}${localesOk ? '' : ', locales/*.pak'}`
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // ---------- 8. 真实启动安装包里解出的 exe（不只是 --version） ----------
  // 在隔离的临时 user-data/db/personal 目录里以无头方式启动，等调试端口就绪并确认窗口加载了应用页面。
  if (existsSync(exePath) && process.platform === 'win32') {
    const port = await new Promise((resolvePort) => {
      const srv = createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const p = typeof addr === 'object' && addr !== null ? addr.port : 0;
        srv.close(() => resolvePort(p));
      });
      srv.on('error', () => resolvePort(0));
    });
    const launchDir = mkdtempSync(join(TMP_BASE, 'pkg-launch-'));
    const env = { ...process.env };
    delete env['ELECTRON_RUN_AS_NODE'];
    delete env['ELECTRON_ENABLE_LOGGING'];
    for (const key of Object.keys(env)) if (key.startsWith('CHROME_')) delete env[key];
    env['GONGKAO_DEBUG_PORT'] = String(port);
    env['GONGKAO_DEBUG_ALLOW_PACKAGED'] = '1';
    env['GONGKAO_HEADLESS'] = '1';
    env['GONGKAO_USER_DATA_DIR'] = join(launchDir, 'userdata');
    env['GONGKAO_DB_PATH'] = join(launchDir, 'launch.db');
    env['GONGKAO_PERSONAL_DATA_DIR'] = join(launchDir, 'personal');
    env['GONGKAO_E2E'] = '1';
    env['TEMP'] = TMP_BASE;
    env['TMP'] = TMP_BASE;
    let launched = null;
    let pageUrl = '';
    try {
      launched = spawn(
        exePath,
        ['--no-sandbox', '--disable-gpu', '--disable-breakpad', '--no-crashpad'],
        { cwd: unpacked, env, stdio: 'ignore', windowsHide: true }
      );
      const deadline = Date.now() + 35_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(1000)
          });
          if (res.ok) {
            const list = await res.json();
            const page = Array.isArray(list) ? list.find((t) => t.type === 'page' && String(t.url ?? '').startsWith('file://')) : null;
            if (page !== null && page !== undefined) {
              pageUrl = String(page.url);
              break;
            }
          }
        } catch {
          /* 还在启动 */
        }
      }
      check(
        '13. 安装包 exe 真实启动并加载应用窗口（隔离目录 / 无头）',
        pageUrl.startsWith('file://'),
        pageUrl === '' ? `端口 ${port} 未出现应用页面` : pageUrl
      );
    } catch (error) {
      check('13. 安装包 exe 真实启动并加载应用窗口（隔离目录 / 无头）', false, String(error).slice(0, 160));
    } finally {
      if (launched !== null && launched.pid !== undefined) {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/pid', String(launched.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          try { launched.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      await new Promise((r) => setTimeout(r, 600));
      rmSync(launchDir, { recursive: true, force: true });
    }
  }
}

rmSync(unpackedWork, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\n[verify-package] ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  console.log(`[verify-package] FAILED: ${failed.map((f) => f.name).join(', ')}`);
  process.exit(1);
}
console.log('[verify-package] ALL PASS');
void basename;
