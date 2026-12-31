#!/usr/bin/env node
/**
 * tools/verify-recovery.mjs — 数据库损坏恢复的真实端到端验证。
 *
 * 场景：
 * 1. 在项目 .cache 下生成一个「大规模测试内容包」（由示例题库复制并加唯一后缀，仅测试用，不随安装包分发）；
 * 2. 用损坏的 SQLite 文件启动真实 Electron；
 * 3. 断言进入恢复页 → 点击「从内置内容包恢复」→ 看到进度 → 成功提示 → 重载后题库可用；
 * 4. 断言旧数据库只被改名隔离（.corrupt-*），未被删除；
 * 5. 断言恢复后的题目数量与内容包一致。
 *
 * 用法：node tools/verify-recovery.mjs [--keep]
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));
const APP = resolve(TOOLS_DIR, '..', 'gongkao-app');
const ELECTRON = join(APP, 'node_modules', 'electron', 'dist', 'electron.exe');
const CACHE = join(APP, '.cache', 'recovery-verify');
const WORK_PACKS = join(CACHE, 'packs');
const PACK_DIR = join(WORK_PACKS, 'recovery-stress');
const DB_PATH = join(CACHE, 'corrupt.db');
const USER_DATA = join(CACHE, 'userdata');
const PERSONAL_DATA = join(CACHE, 'personal-data');
const TEMP_DIR = join(APP, '.cache', 'tmp');
const SHOTS = join(TOOLS_DIR, 'shots', 'live');
const PORT = 9348;
const KEEP = process.argv.includes('--keep');

const requireApp = createRequire(join(APP, 'package.json'));
const { chromium } = requireApp('playwright-core');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// 先清掉上一次中断/异常留下的测试 Electron，避免桌面上残留「数据库恢复」窗口。
killRecoveryElectron();

// 上次被强杀时 finally 不会执行：开始新一次验证前先清空旧目录，避免永久残留数百 MB。
if (!KEEP) {
  rmSync(CACHE, { recursive: true, force: true });
}
mkdirSync(CACHE, { recursive: true });

/* ---------------- 1. 生成测试内容包（仅测试用，不进入安装包） ---------------- */

function buildStressPack() {
  rmSync(PACK_DIR, { recursive: true, force: true });
  mkdirSync(PACK_DIR, { recursive: true });
  const rows = [];
  const target = 60_000;
  for (let i = 0; i < target; i += 1) {
    rows.push({
      type: 'single_choice',
      stem: `恢复验证题 ${i + 1}：本内容包仅用于自动化测试，不随应用分发。以下哪一项是本题的正确选项？`,
      options: { A: '选项 A', B: '选项 B', C: '选项 C', D: '选项 D' },
      correctAnswer: 'A',
      explanation: '测试用题目，无实际解析。',
      module: 'verbal',
      subModule: '恢复验证',
      difficulty: 1,
      source: '恢复验证测试题库（非生产）',
      year: null,
      tags: ['测试']
    });
  }
  const shardSize = 1_000;
  const shards = [];
  for (let offset = 0; offset < rows.length; offset += shardSize) {
    const part = rows.slice(offset, offset + shardSize);
    const file = `shard-${String(shards.length + 1).padStart(4, '0')}.json`;
    const content = JSON.stringify(part);
    writeFileSync(join(PACK_DIR, file), content, 'utf-8');
    shards.push({
      file,
      count: part.length,
      sha256: createHash('sha256').update(content, 'utf-8').digest('hex')
    });
  }
  const manifest = {
    format: 'gongkao-content-pack',
    formatVersion: 1,
    packId: 'recovery-stress',
    name: '恢复验证测试题库',
    version: 'test-1.0.0',
    createdAt: new Date().toISOString(),
    questionCount: rows.length,
    shards
  };
  writeFileSync(join(PACK_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  return { total: rows.length, shards: shards.length };
}

/* ---------------- 2. 启动 Electron ---------------- */

/**
 * 兜底清理：Electron 有时会把主进程从启动器进程树中脱离，只 killTree(child.pid) 可能留下
 * 一个“数据库恢复”窗口挂在桌面上（用户会误以为是自己的库坏了）。按命令行里的
 * recovery-verify 标记杀掉测试专用 Electron，不碰用户应用。
 */
function killRecoveryElectron() {
  try {
    spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | Where-Object { $_.CommandLine -match 'recovery-verify' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 15_000 }
    );
  } catch {
    // ignore
  }
}

function killTree(pid) {
  if (pid === undefined) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    try {
      process.kill(pid);
    } catch {
      // ignore
    }
  }
}

async function waitCdp(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, {
        signal: AbortSignal.timeout(1000)
      });
      if (res.ok) {
        const targets = await res.json();
        if (Array.isArray(targets) && targets.some((t) => t.type === 'page')) return;
      }
    } catch {
      // not ready
    }
    await delay(250);
  }
  throw new Error('等待 CDP 超时');
}

async function shot(page, file) {
  // 截图只是诊断产物；无头窗口下 Playwright 截图偶发超时，不应让恢复逻辑断言失败。
  try {
    await page.screenshot({ path: file, timeout: 5000 });
  } catch (error) {
    console.warn(`WARN 截图失败 ${file}：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main() {
  if (!existsSync(ELECTRON)) throw new Error(`找不到 Electron: ${ELECTRON}`);
  mkdirSync(SHOTS, { recursive: true });
  mkdirSync(TEMP_DIR, { recursive: true });
  rmSync(CACHE, { recursive: true, force: true });
  mkdirSync(CACHE, { recursive: true });
  mkdirSync(USER_DATA, { recursive: true });
  mkdirSync(PERSONAL_DATA, { recursive: true });

  const pack = buildStressPack();
  writeFileSync(DB_PATH, 'this is definitely not a sqlite database\n'.repeat(4000), 'utf-8');

  const env = { ...process.env };
  delete env['ELECTRON_RUN_AS_NODE'];
  for (const key of Object.keys(env)) {
    if (key.startsWith('CHROME_')) delete env[key];
  }
  env['TEMP'] = TEMP_DIR;
  env['TMP'] = TEMP_DIR;
  env['GONGKAO_DEBUG_PORT'] = String(PORT);
  env['GONGKAO_DB_PATH'] = DB_PATH;
  env['GONGKAO_USER_DATA_DIR'] = USER_DATA;
  env['GONGKAO_PERSONAL_DATA_DIR'] = PERSONAL_DATA;
  env['GONGKAO_CONTENT_PACK_ROOT'] = WORK_PACKS;
  // 自动化恢复测试会故意制造损坏库并跑 6 万题压力包；窗口必须隐藏，
  // 否则用户会看到恢复页/导入进度，误以为真实应用坏了。
  env['GONGKAO_HEADLESS'] = '1';

  const child = spawn(
    ELECTRON,
    [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-breakpad',
      '--no-crashpad',
      `--user-data-dir=${USER_DATA}`,
      '.'
    ],
    { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false }
  );
  let log = '';
  child.stdout.on('data', (c) => (log += c.toString('utf8')));
  child.stderr.on('data', (c) => (log += c.toString('utf8')));

  let browser = null;
  let page = null;
  let extraPid = null;
  const pageErrors = [];
  try {
    await waitCdp(30_000);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const pages = browser.contexts().flatMap((ctx) => ctx.pages());
    page = pages.find((p) => p.url().startsWith('file://')) ?? pages[0] ?? null;
    if (page === null) throw new Error('没有找到应用页面');
    page.on('pageerror', (e) => pageErrors.push(`${e.name}: ${e.message}`));
    page.setDefaultTimeout(15_000);

    await page.waitForFunction(
      () => (document.body.innerText ?? '').includes('数据库恢复'),
      null,
      { timeout: 30_000 }
    );
    const recoveryText = await page.evaluate(() => document.body.innerText);
    check(
      '1. 应用启动并进入恢复页',
      page.url().startsWith('file://') && recoveryText.includes('数据库恢复'),
      page.url()
    );
    check(
      '2. 恢复页说明完整（隔离旧库 / 只恢复题库）',
      recoveryText.includes('数据库恢复') &&
        recoveryText.includes('corrupt') &&
        recoveryText.includes('只恢复题库') &&
        recoveryText.includes(String(pack.total)),
      recoveryText.includes('corrupt') ? '含隔离说明' : '缺少隔离说明'
    );
    await shot(page, join(SHOTS, 'recovery-01-page.png'));

    const restoreBtn = page.getByRole('button', { name: /从内置内容包恢复/ }).first();
    await restoreBtn.waitFor({ state: 'visible' });
    // F19-27：恢复成功提示已从阻塞式 window.alert 改为页内 role=status 行内 notice，
    // 约 0.9s 后自动 reload。必须并行轮询 DOM 才能抓到（旧脚本等 dialog 会一直超时）。
    const noticePromise = (async () => {
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        try {
          const text = await page.evaluate(() => document.body.innerText ?? '');
          if (text.includes('题库恢复完成')) {
            return text.includes('注意：内容包只包含题目')
              ? '题库恢复完成。注意：内容包只包含题目'
              : '题库恢复完成（缺少“只包含题目”注意事项）';
          }
          if (text.includes('恢复失败')) {
            const line = text.split('\n').find((l) => l.includes('恢复失败')) ?? '恢复失败';
            return line.trim().slice(0, 160);
          }
          if (text.includes('快速练习') && text.includes('专项练习')) {
            return '已重载进入首页，但未捕获到行内恢复完成提示';
          }
        } catch {
          // 重启/重载瞬间 execution context 被销毁，继续轮询
        }
        await delay(50);
      }
      return null;
    })();
    await restoreBtn.click();

    // 进度可见：等待进度区出现（导入 2 万题需要数秒）
    let progressSeen = false;
    try {
      await page.waitForFunction(
        () => {
          const text = document.body.innerText ?? '';
          return (
            text.includes('校验') ||
            text.includes('导入') ||
            text.includes('已隔离') ||
            text.includes('正在重建')
          );
        },
        null,
        { timeout: 20_000 }
      );
      progressSeen = true;
      await shot(page, join(SHOTS, 'recovery-02-progress.png'));
    } catch {
      progressSeen = false;
    }
    check('3. 恢复过程显示进度', progressSeen, progressSeen ? '已捕获进度界面' : '未捕获到进度界面');

    const noticeText = await noticePromise;
    check(
      '4. 恢复完成并给出明确提示',
      noticeText !== null &&
        noticeText.includes('题库恢复完成') &&
        noticeText.includes('注意：内容包只包含题目'),
      noticeText === null ? '等待行内恢复完成提示超时' : noticeText.slice(0, 80)
    );

    await page.waitForFunction(
      () => {
        const text = document.body.innerText ?? '';
        return text.includes('快速练习') && text.includes('专项练习');
      },
      null,
      { timeout: 60_000 }
    );
    const total = await page.evaluate(() =>
      window.api.invoke('question:list', { page: 1, pageSize: 1, filters: {} }).then((r) => r.total)
    );
    check('5. 恢复后题库数量与内容包一致', Number(total) === pack.total, `total=${total}/${pack.total}`);
    await shot(page, join(SHOTS, 'recovery-03-restored.png'));

    const quarantined = readdirSync(CACHE).filter((f) => f.includes('.corrupt-'));
    check('6. 旧数据库只改名隔离、未删除', quarantined.length >= 1, quarantined.join(', '));
    check('7. 全程无 pageerror', pageErrors.length === 0, pageErrors.join(' | ') || '干净');

    /* ---------------- 第二场景：导入过程中取消 ---------------- */
    await browser.close();
    browser = null;
    killTree(child.pid);
    await delay(1500);

    const CANCEL_USER_DATA = join(CACHE, 'userdata-cancel');
    rmSync(CANCEL_USER_DATA, { recursive: true, force: true });
    mkdirSync(CANCEL_USER_DATA, { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${DB_PATH}${suffix}`, { force: true });
    writeFileSync(DB_PATH, 'corrupted again: not a sqlite database\n'.repeat(4000), 'utf-8');

    const env2 = { ...env, GONGKAO_USER_DATA_DIR: CANCEL_USER_DATA, GONGKAO_PERSONAL_DATA_DIR: join(CACHE, 'personal-cancel') };
    const child2 = spawn(
      ELECTRON,
      [
        '--no-sandbox',
        '--disable-gpu',
        '--disable-breakpad',
        '--no-crashpad',
        `--user-data-dir=${CANCEL_USER_DATA}`,
        '.'
      ],
      { cwd: APP, env: env2, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false }
    );
    extraPid = child2.pid;
    let log2 = '';
    child2.stdout.on('data', (c) => (log2 += c.toString('utf8')));
    child2.stderr.on('data', (c) => (log2 += c.toString('utf8')));

    await waitCdp(30_000);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const pages2 = browser.contexts().flatMap((ctx) => ctx.pages());
    page = pages2.find((p) => p.url().startsWith('file://')) ?? pages2[0] ?? null;
    if (page === null) throw new Error('取消场景：没有找到应用页面');
    page.on('pageerror', (e) => pageErrors.push(`${e.name}: ${e.message}`));
    page.setDefaultTimeout(15_000);
    let unexpectedDialog = null;
    page.on('dialog', async (dialog) => {
      unexpectedDialog = dialog.message();
      await dialog.accept();
    });

    await page.waitForFunction(
      () => (document.body.innerText ?? '').includes('数据库恢复'),
      null,
      { timeout: 30_000 }
    );
    const quarantinedBeforeCancel = readdirSync(CACHE).filter((f) => f.includes('.corrupt-')).length;
    await page.getByRole('button', { name: /从内置内容包恢复/ }).first().click();

    // 等到「导入题库 / 导入 x/总数」且 x < 总数，确保取消发生在导入中途，而不是最后一刻。
    let midImportSeen = false;
    try {
      await page.waitForFunction(
        (expectedTotal) => {
          const match = (document.body.innerText ?? '').match(/导入 (\d+)\/(\d+)/);
          if (match === null) return false;
          const current = Number(match[1]);
          const total = Number(match[2]);
          return current > 0 && current < total && total === expectedTotal;
        },
        pack.total,
        { timeout: 30_000 }
      );
      midImportSeen = true;
    } catch {
      midImportSeen = false;
    }
    const cancelBtn = page.getByRole('button', { name: '取消', exact: true }).first();
    await cancelBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await cancelBtn.click();
    await page.waitForFunction(
      () => (document.body.innerText ?? '').includes('已取消恢复'),
      null,
      { timeout: 60_000 }
    );
    const cancelText = await page.evaluate(() => document.body.innerText);
    check(
      '8. 导入过程中取消真实生效',
      midImportSeen && cancelText.includes('已取消恢复'),
      midImportSeen ? '取消时已显示导入进度' : '未捕获导入进度'
    );
    await shot(page, join(SHOTS, 'recovery-04-cancelled.png'));
    await delay(500);
    check(
      '9. 取消后不出现“恢复完成”提示',
      unexpectedDialog === null && !cancelText.includes('题库恢复完成'),
      unexpectedDialog ?? (cancelText.includes('题库恢复完成') ? '出现恢复完成提示' : '无弹窗且无恢复完成提示')
    );

    const quarantinedAfterCancel = readdirSync(CACHE).filter((f) => f.includes('.corrupt-')).length;
    check(
      '10. 取消后旧数据库隔离文件仍保留',
      quarantinedAfterCancel > quarantinedBeforeCancel,
      `隔离文件 ${quarantinedBeforeCancel} → ${quarantinedAfterCancel}`
    );

    await page.getByRole('button', { name: /重新检测/ }).click();
    await page.waitForFunction(
      () => {
        const text = document.body.innerText ?? '';
        return text.includes('快速练习') && text.includes('专项练习');
      },
      null,
      { timeout: 60_000 }
    );
    // 取消后重新检测现在会进入“界面可用 + 后台补齐”。旧 pack state 可能仍显示
    // 60000 题（取消前写入），且切换数据库瞬间可能读到旧库；必须连续两次
    // 「实际题数=60000 且没有后台导入」才算补齐。
    let retryTotal = 0;
    let stableFull = 0;
    const retryDeadline = Date.now() + 120_000;
    while (Date.now() < retryDeadline) {
      const snap = await page.evaluate(async () => {
        const status = (await window.api.invoke('content:status', {}))?.status;
        const total = await window.api
          .invoke('question:list', { page: 1, pageSize: 1, filters: {} })
          .then((r) => Number(r.total));
        return { total, running: status?.bundledImportRunning === true };
      });
      retryTotal = snap.total;
      if (retryTotal === pack.total && snap.running !== true) stableFull += 1;
      else stableFull = 0;
      if (stableFull >= 2) break;
      await delay(1000);
    }
    if (stableFull < 2) {
      throw new Error(`重新检测后题库未补齐：${retryTotal}/${pack.total}`);
    }
    const totalAfterCancelRetry = await page.evaluate(() =>
      window.api.invoke('question:list', { page: 1, pageSize: 1, filters: {} }).then((r) => r.total)
    );
    check(
      '11. 取消后重新检测可继续自动补齐题库',
      Number(totalAfterCancelRetry) === pack.total,
      `total=${totalAfterCancelRetry}/${pack.total}`
    );
    check(
      '12. 取消场景页面无未捕获异常',
      pageErrors.length === 0,
      pageErrors.length === 0 ? 'pageErrors=0' : pageErrors.join(' | ')
    );
    if (pageErrors.length > 0) console.error('PAGEERRORS', pageErrors.join(' | '));
    if (log2.trim() !== '') console.error('APP LOG (cancel scenario)', log2.split('\n').slice(-10).join('\n'));
  } catch (error) {
    console.error('RECOVERY_VERIFY_ERROR', error instanceof Error ? error.stack : String(error));
    console.error(log.split('\n').slice(-20).join('\n'));
    check('恢复流程执行', false, error instanceof Error ? error.message : String(error));
  } finally {
    if (browser !== null) await browser.close().catch(() => undefined);
    killTree(child.pid);
    killTree(extraPid ?? undefined);
    killRecoveryElectron();
    await delay(800);
    if (!KEEP) rmSync(CACHE, { recursive: true, force: true });
    else console.log(`KEEP dir=${CACHE}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n[verify-recovery] ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    console.log(`[verify-recovery] FAILED: ${failed.map((f) => f.name).join(', ')}`);
    process.exit(1);
  }
  console.log('[verify-recovery] ALL PASS');
}

await main();
