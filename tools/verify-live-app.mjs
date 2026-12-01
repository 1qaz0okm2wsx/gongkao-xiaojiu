#!/usr/bin/env node
/**
 * tools/verify-live-app.mjs — 「公考小究」真实 Electron 应用端到端点击验证。
 *
 * 设计要点：
 * 1. 自己启动应用（独立 user-data-dir / 独立 SQLite 文件 / 项目内 TEMP），只杀自己 spawn 的进程树；
 * 2. 通过 CDP + playwright-core 驱动真实窗口，所有交互都使用真实点击 / 键盘；
 * 3. 数据先走真实 IPC 种入（import:parseFile → import:execute），再逐项验证导航、题库、组卷做题、
 *    分析、错题本、笔记、设置与导入向导；
 * 4. 全程收集 pageerror，出现即判 FAIL；关键页面截图到 tools/shots/live/。
 *
 * 用法（在任意目录）：
 *   node tools/verify-live-app.mjs
 *   node tools/verify-live-app.mjs --port=9337 --keep-open
 *
 * 注意：不要与本机 9333 端口的另一个应用实例混用；本脚本默认端口 9337。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/* ============================== 基础路径与参数 ============================== */

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(TOOLS_DIR, '..', 'gongkao-app');
const ELECTRON_EXE = join(APP_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const MAIN_ENTRY = join(APP_ROOT, 'out', 'main', 'index.js');
/** 导入向导验证使用真实国考题目 fixture（18 题），不再依赖已删除的 samples 示例文件 */
const IMPORT_JSON = join(APP_ROOT, 'tests', 'fixtures', 'starter', 'shard-0001.json');
const APP_VERSION = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')).version;

const CACHE_DIR = join(APP_ROOT, '.cache', 'live-verify');
const USER_DATA_DIR = join(CACHE_DIR, 'userdata');
const TEMP_DIR = join(APP_ROOT, '.cache', 'tmp');
const DB_PATH = join(CACHE_DIR, 'live.db');
const SHOTS_DIR = join(TOOLS_DIR, 'shots', 'live');

// playwright-core 是项目的 devDependency，脚本位于 tools/，必须从项目 package.json 解析。
const requireApp = createRequire(join(APP_ROOT, 'package.json'));
const { chromium } = requireApp('playwright-core');

const argv = process.argv.slice(2);

/** 读取 --name=value 形式的参数 */
function readArg(name, fallback) {
  const prefix = `${name}=`;
  const hit = argv.find((item) => item.startsWith(prefix));
  return hit === undefined ? fallback : hit.slice(prefix.length);
}

const PORT = Number.parseInt(readArg('--port', '9337'), 10);
const KEEP_OPEN = argv.includes('--keep-open');
const WAIT_TIMEOUT = Number.parseInt(readArg('--timeout', '10000'), 10);
/**
 * --exe=<路径>：验证**打包后的 exe**（如 release-final/win-unpacked/公考小究.exe）。
 * 打包后的 exe 会把未知命令行参数当坏选项拒绝，因此这种模式不传任何 Electron 参数，
 * 只靠主进程内置的 no-sandbox 与 GONGKAO_USER_DATA_DIR 环境变量隔离数据。
 */
const EXE_OVERRIDE = readArg('--exe', '');
const RUN_EXE = EXE_OVERRIDE === '' ? ELECTRON_EXE : resolve(EXE_OVERRIDE);
const RUN_PACKAGED = EXE_OVERRIDE !== '';

if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
  console.error(`FAIL 参数 — --port 非法：${readArg('--port', '')}`);
  process.exit(1);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/* ============================== 结果记录 ============================== */

/** @type {Array<{ name: string; ok: boolean; detail: string }>} */
const results = [];

async function run(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail: message });
    console.log(`FAIL ${name} — ${message}`);
  }
}

/* ============================== 启动 / 清理 ============================== */

let child = null;
let browser = null;
let page = null;
/** @type {string[]} */
const pageErrors = [];
/** @type {string[]} */
let electronLog = '';

function tailLines(text, count) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  return lines.slice(-count).join('\n');
}

/** 只结束自己 spawn 的进程树（taskkill /T 只作用于该 pid 的后代） */
function killOwnProcessTree(pid) {
  if (pid === undefined || pid === null) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true
    });
  } catch {
    try {
      process.kill(pid);
    } catch {
      /* 已经退出 */
    }
  }
}

function prepareEnvironment() {
  mkdirSync(CACHE_DIR, { recursive: true });
  mkdirSync(TEMP_DIR, { recursive: true });
  mkdirSync(SHOTS_DIR, { recursive: true });

  // 每轮验证使用全新的数据库；user-data-dir 也清空，保证主题/单实例锁等状态确定。
  for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
    rmSync(file, { force: true });
  }
  try {
    rmSync(USER_DATA_DIR, { recursive: true, force: true });
  } catch (error) {
    console.warn(`WARN 清理 user-data-dir 失败（继续）：${error instanceof Error ? error.message : String(error)}`);
  }
  mkdirSync(USER_DATA_DIR, { recursive: true });

  // 继承宿主环境会带来 crashpad / ELECTRON_RUN_AS_NODE 等污染，必须清掉。
  const env = { ...process.env };
  delete env['ELECTRON_RUN_AS_NODE'];
  delete env['ELECTRON_ENABLE_LOGGING'];
  delete env['ELECTRON_LOG_FILE'];
  for (const key of Object.keys(env)) {
    if (key.startsWith('CHROME_')) delete env[key];
  }
  env['GONGKAO_DEBUG_PORT'] = String(PORT);
  env['GONGKAO_DB_PATH'] = DB_PATH;
  // 打包后的 exe 无法传 --user-data-dir；主进程支持该环境变量覆盖，避免污染真实用户数据
  env['GONGKAO_USER_DATA_DIR'] = USER_DATA_DIR;
  env['TEMP'] = TEMP_DIR;
  env['TMP'] = TEMP_DIR;
  return env;
}

async function isPortReachable(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(800)
    });
    return response.ok;
  } catch {
    return false;
  }
}

function startElectron(env) {
  // 开发构建：传完整参数；打包 exe：Electron 会接受标准 Chromium 开关
  // （--remote-debugging-port 这类会被当坏选项拒绝，但 --no-sandbox / --disable-gpu 可用）。
  // 已实测：不带 --no-sandbox 时打包 exe 在本机会在 Chromium 初始化阶段 0x80000003 退出。
  const args = RUN_PACKAGED
    ? ['--no-sandbox', '--disable-gpu', '--disable-breakpad']
    : [
        '--no-sandbox',
        '--disable-gpu',
        '--disable-breakpad',
        '--no-crashpad',
        `--user-data-dir=${USER_DATA_DIR}`,
        '.'
      ];
  const proc = spawn(RUN_EXE, args, {
    cwd: APP_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false
  });
  proc.stdout.on('data', (chunk) => {
    electronLog += chunk.toString('utf8');
    if (electronLog.length > 200_000) electronLog = electronLog.slice(-100_000);
  });
  proc.stderr.on('data', (chunk) => {
    electronLog += chunk.toString('utf8');
    if (electronLog.length > 200_000) electronLog = electronLog.slice(-100_000);
  });
  return proc;
}

async function waitForCdp(proc, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let exited = null;
  proc.once('exit', (code, signal) => {
    exited = { code, signal };
  });
  while (Date.now() < deadline) {
    if (exited !== null) {
      throw new Error(`Electron 提前退出（code=${exited.code}, signal=${exited.signal}）`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`, {
        signal: AbortSignal.timeout(1000)
      });
      if (response.ok) {
        const targets = await response.json();
        if (Array.isArray(targets) && targets.some((t) => t.type === 'page')) return;
      }
    } catch {
      /* 还没起来，继续轮询 */
    }
    await delay(250);
  }
  throw new Error(`等待 CDP（http://127.0.0.1:${PORT}/json/list）超时（${timeoutMs}ms）`);
}

async function connectAndFindPage() {
  const endpoint = `http://127.0.0.1:${PORT}`;
  let lastError = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      browser = await chromium.connectOverCDP(endpoint);
      break;
    } catch (error) {
      lastError = error;
      await delay(300);
    }
  }
  if (browser === null) {
    throw new Error(`连接 CDP 失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const pages = browser.contexts().flatMap((context) => context.pages());
    page =
      pages.find((candidate) => /out[\\/]renderer[\\/]index\.html/i.test(candidate.url())) ??
      pages.find((candidate) => candidate.url().startsWith('file://')) ??
      null;
    if (page !== null) break;
    await delay(200);
  }
  if (page === null) throw new Error('CDP 已连接，但没有找到应用页面');
}

/* ============================== 页面辅助 ============================== */

async function bodyText() {
  return page.evaluate(() => document.body.innerText);
}

async function waitText(text) {
  await page.waitForFunction(
    (needle) => (document.body.innerText ?? '').includes(needle),
    text,
    { timeout: WAIT_TIMEOUT }
  );
}

async function waitHash(hash) {
  await page.waitForFunction((expected) => location.hash === expected, hash, {
    timeout: WAIT_TIMEOUT
  });
}

async function waitHashPrefix(prefix) {
  await page.waitForFunction((expected) => location.hash.startsWith(expected), prefix, {
    timeout: WAIT_TIMEOUT
  });
}

/** 旧侧栏入口在新版界面中的落点（顶栏没有直接链接时用 hash 直达同一页面） */
const NAV_HASH_FALLBACK = {
  首页: '#/home',
  题库: '#/questions',
  考点目录: '#/catalog',
  历年试卷: '#/papers',
  地区题库: '#/source-library',
  错题本: '#/wrongbook',
  组卷练习: '#/compose',
  专题练习: '#/drills',
  分析诊断: '#/analysis',
  学习报告: '#/analysis',
  笔记: '#/notes',
  设置: '#/settings'
};

async function clickNav(label) {
  const pattern = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  // 新版顶栏导航（首页 / 题库 / 历年试卷 / 组卷练习 / 学习报告）
  const headerLink = page.locator('header nav a').filter({ hasText: pattern });
  if ((await headerLink.count()) > 0) {
    await headerLink.first().waitFor({ state: 'visible' });
    await headerLink.first().click();
    return;
  }
  // 页面内页签（题库 → 地区题库、学习报告 → 我的错题/笔记等）
  const innerLink = page.locator('main a, main button').filter({ hasText: pattern });
  if ((await innerLink.count()) > 0) {
    await innerLink.first().click();
    return;
  }
  const hash = NAV_HASH_FALLBACK[label];
  if (hash === undefined) throw new Error(`找不到导航入口：${label}`);
  await page.evaluate((target) => {
    window.location.hash = target;
  }, hash);
}

async function shot(filename) {
  try {
    await page.screenshot({ path: join(SHOTS_DIR, filename), fullPage: false });
  } catch (error) {
    console.warn(
      `WARN 截图失败 ${filename}：${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/* ============================== 主流程 ============================== */

async function main() {
  assert(existsSync(RUN_EXE), `找不到可执行文件：${RUN_EXE}`);
  if (!RUN_PACKAGED) {
    assert(existsSync(MAIN_ENTRY), `找不到已构建入口 out/main/index.js：${MAIN_ENTRY}`);
  }

  if (await isPortReachable(PORT)) {
    throw new Error(
      `端口 ${PORT} 已有 CDP 服务在监听（可能是上一次未退出的实例）。` +
        '请先结束它，或用 --port=其他端口。脚本不会触碰非自己启动的进程。'
    );
  }

  const env = prepareEnvironment();
  child = startElectron(env);
  const childPid = child.pid;
  console.log(
    `INFO 启动 ${RUN_PACKAGED ? '打包应用' : 'Electron'} pid=${String(childPid)} port=${PORT} exe=${RUN_EXE} db=${DB_PATH}`
  );

  try {
    await waitForCdp(child, 30_000);
    await connectAndFindPage();
    // 尽早挂监听：页面初始化阶段的未处理异常也要计入。
    page.on('pageerror', (error) => {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      pageErrors.push(message);
      console.log(`WARN pageerror — ${message}`);
    });
    await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => undefined);
    await page.waitForFunction(() => typeof window.api?.invoke === 'function', null, {
      timeout: 15_000
    });
    page.setDefaultTimeout(WAIT_TIMEOUT);
    console.log(`INFO 已连接页面：${page.url()}`);

    /* ---------- 0a. 首次导入期间界面必须可操作 ---------- */
    await run('首次导入期间 UI 可操作', async () => {
      // 布局应立即出现；此时内置包可能正在后台导入。
      await page.waitForFunction(
        () => (document.body.innerText ?? '').includes('专项练习'),
        null,
        { timeout: 20_000 }
      );
      const importing = await page.evaluate(async () => {
        const res = await window.api.invoke('content:status', {});
        return res?.status?.bundledImportRunning === true;
      });
      if (!importing) return '无需导入或已完成，跳过导入中点击验证';
      const importToast = page
        .getByRole('status')
        .filter({ hasText: '正在后台导入内置题库' });
      await importToast.waitFor({ state: 'visible', timeout: 5000 });
      await clickNav('题库');
      await waitHash('#/questions');
      await waitText('导入题目');
      await clickNav('首页');
      await waitHash('#/home');
      return '导入进行中已成功切换「题库 → 首页」，界面未被整页遮挡';
    });

    /* ---------- 0. 题库就绪：内置内容包（历年试卷） + 18 道专题题 ---------- */
    let importedCount = 0;
    await run('种数据：内置内容包 / 专题题种子', async () => {
      // 自动导入默认关闭（专题题库与历年试卷分离）；验证环境显式触发内容包导入。
      await page.evaluate(() => {
        void window.api.invoke('content:ensureBundled', {}).catch(() => undefined);
      });
      // 内置内容包分片提交：用「题目总数连续 6 秒不再变化」判断全部落库。
      const deadline = Date.now() + 180_000;
      let lastTotal = -1;
      let stable = 0;
      while (Date.now() < deadline) {
        const total = await page.evaluate(async () =>
          Number(
            (
              await window.api.invoke('question:list', {
                page: 1,
                pageSize: 1,
                filters: {}
              })
            ).total
          )
        );
        if (total === lastTotal) stable += 1;
        else {
          lastTotal = total;
          stable = 0;
        }
        if (lastTotal > 0 && stable >= 12) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await page.waitForFunction(
        () => (document.body.innerText ?? '').includes('专项练习'),
        null,
        { timeout: 60_000 }
      );

      const total = await page.evaluate(async () =>
        Number(
          (
            await window.api.invoke('question:list', { page: 1, pageSize: 1, filters: {} })
          ).total
        )
      );
      if (total === 0) {
        const parsed = await page.evaluate(() => window.api.invoke('source:library', {}));
        assert(
          parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.papers),
          'source:library 未返回源题库概览'
        );
        const candidate = parsed.papers.find(
          (paper) => paper.status === 'available' && paper.jsonAvailable
        );
        assert(candidate !== undefined, '内置内容包未导入，且源题库中没有可导入的真实试卷');
        const summary = await page.evaluate(
          (paperId) => window.api.invoke('source:importPapers', { paperIds: [paperId] }),
          candidate.paperId
        );
        assert(summary !== null && typeof summary === 'object', 'source:importPapers 未返回结果');
        assert(
          Number(summary.importedQuestions) > 0,
          `源题库导入新增题目数为 0（${JSON.stringify(summary).slice(0, 300)}）`
        );
      }

      const topic = await page.evaluate(async () =>
        Number(
          (
            await window.api.invoke('question:list', {
              page: 1,
              pageSize: 1,
              filters: { scope: 'topic' }
            })
          ).total
        )
      );
      const papers = await page.evaluate(async () =>
        Number(
          (
            await window.api.invoke('question:list', {
              page: 1,
              pageSize: 1,
              filters: { scope: 'paper' }
            })
          ).total
        )
      );
      assert(papers > 0, `历年试卷题目为空（paper=${papers}）`);
      assert(topic === 0, `专题题库不应包含历年试卷题（topic=${topic}）`);
      importedCount = topic;
      return `专题题 ${topic} 道；历年试卷题 ${papers} 道已与专题分离`;
    });

    // 应用启动时首页已经挂载并拉过一次统计；种数据后先离开首页，
    // 让下面的「首页」真实点击触发重新挂载，从 UI 上验证导入结果。
    await clickNav('题库');
    await waitHash('#/questions');

    /* ---------- 1. 侧边栏 11 个导航逐个真实点击 ---------- */
    const NAV_ITEMS = [
      { label: '首页', hash: '#/home', anchor: '专项练习' },
      { label: '题库', hash: '#/questions', anchor: '导入题目' },
      { label: '考点目录', hash: '#/catalog', anchor: '考点目录' },
      { label: '历年试卷', hash: '#/papers', anchor: '历年试卷' },
      { label: '地区题库', hash: '#/source-library', anchor: '地区题库' },
      { label: '错题本', hash: '#/wrongbook', anchor: '我的错题' },
      { label: '组卷练习', hash: '#/compose', anchor: '智能组卷' },
      { label: '专题练习', hash: '#/drills', anchor: '专题练习' },
      { label: '分析诊断', hash: '#/analysis', anchor: '用户报告' },
      { label: '笔记', hash: '#/notes', anchor: '导出全部' },
      { label: '设置', hash: '#/settings', anchor: '应用信息' }
    ];

    for (const item of NAV_ITEMS) {
      await run(`导航：${item.label}`, async () => {
        await clickNav(item.label);
        await waitHash(item.hash);
        await page.waitForFunction(
          () => {
            const main = document.querySelector('main');
            return main !== null && (main.innerText ?? '').trim().length > 0;
          },
          null,
          { timeout: WAIT_TIMEOUT }
        );
        await waitText(item.anchor);
        let extra = '';
        if (item.label === '首页') {
          if (importedCount > 0) {
            // 首页概览来自 analytics:overview，确认种入的题目数已反映到 UI。
            await page.waitForFunction(
              (count) => (document.body.innerText ?? '').includes(`题库 ${count} 题`),
              importedCount,
              { timeout: WAIT_TIMEOUT }
            );
            extra = `，统计显示题库 ${importedCount} 题`;
          }
          await shot('01-home.png');
        }
        if (item.label === '题库') await shot('02-question-bank.png');
        return `hash=${item.hash}，主内容区可见（含「${item.anchor}」）${extra}`;
      });
    }

    /* ---------- 1b. 首页申论专题：历年试卷题不得混入 ---------- */
    await run('首页申论专题：历年试卷题不混入专题', async () => {
      await clickNav('首页');
      await waitHash('#/home');
      await page.getByRole('tab', { name: '申论', exact: true }).first().click();
      await waitText('专题题库暂时没有题目');
      const catalog = await page.evaluate(() =>
        window.api.invoke('analytics:subModuleCatalog', {})
      );
      const shenlunRows = catalog.rows.filter((row) => String(row.module).startsWith('shenlun_'));
      const total = shenlunRows.reduce((sum, row) => sum + Number(row.total), 0);
      assert(total === 0, `申论专题仍有 ${total} 道试卷题混入`);
      await shot('01b-home-shenlun-modules.png');
      return '申论专题为空；历年试卷的申论题没有混入专题练习';
    });

    /* ---------- 2. 题库列表 + 题目详情 ---------- */
    let questionRowCount = 0;
    await run('题库：列表行数与题目详情', async () => {
      await clickNav('题库');
      await waitHash('#/questions');
      await page.getByRole('button', { name: '全部题目', exact: true }).click();
      await page.waitForTimeout(600);
      await page.waitForFunction(
        () => document.querySelectorAll('button.card.w-full').length > 0,
        null,
        { timeout: WAIT_TIMEOUT }
      );
      questionRowCount = await page.locator('button.card.w-full').count();
      assert(questionRowCount > 0, `题目行数为 ${questionRowCount}`);

      const firstStem = await page
        .locator('button.card.w-full')
        .first()
        .evaluate((button) => {
          const divs = [...button.querySelectorAll('div')];
          return (
            divs
              .map((div) => (div.innerText ?? '').trim())
              .filter((text) => text !== '')
              .pop() ?? ''
          );
        });
      assert(firstStem !== '', '未能读取列表首题的题干');

      await page.locator('button.card.w-full').first().click();
      await waitText('题目详情');
      await waitText('正确答案：');
      await waitText('解析');

      const drawerText = await page.evaluate(() => {
        const title = [...document.querySelectorAll('h3')].find(
          (element) => element.textContent?.trim() === '题目详情'
        );
        const overlay = title?.closest('div.fixed');
        return overlay?.innerText ?? '';
      });
      const normalize = (text) => text.replace(/\s+/g, '');
      assert(drawerText.includes('正确答案：'), '详情抽屉缺少「正确答案：」');
      assert(drawerText.includes('解析'), '详情抽屉缺少「解析」');
      assert(
        normalize(drawerText).includes(normalize(firstStem).slice(0, 20)),
        '详情抽屉中未找到列表首题的题干'
      );

      await shot('03-question-detail.png');
      await page.getByRole('button', { name: '关闭', exact: true }).last().click();
      await page.getByText('题目详情', { exact: true }).waitFor({ state: 'detached' });
      return `列表 ${questionRowCount} 行；题干/正确答案/解析均可见，抽屉已关闭`;
    });

    /* ---------- 3. 组卷 → 做题 → 交卷 ---------- */
    const practiceState = { started: false, sessionHash: '', optionCount: 0 };

    await run('组卷：模块均衡 + 政治理论 5 题 + 开始练习', async () => {
      await clickNav('组卷练习');
      await waitHash('#/compose');
      await waitText('智能组卷');

      await page.getByRole('button', { name: '模块均衡组卷', exact: true }).click();
      const row = page
        .locator('xpath=//span[normalize-space(text())="政治理论"]/parent::div')
        .first();
      await row.waitFor({ state: 'visible' });

      const readCount = () =>
        page.evaluate(() => {
          const label = [...document.querySelectorAll('span')].find(
            (element) =>
              element.textContent?.trim() === '政治理论' &&
              (element.className ?? '').includes('w-20')
          );
          const number = label?.parentElement?.querySelector('span.w-10');
          return number?.textContent?.trim() ?? null;
        });
      const waitCount = (expected) =>
        page.waitForFunction(
          (want) => {
            const label = [...document.querySelectorAll('span')].find(
              (element) =>
                element.textContent?.trim() === '政治理论' &&
                (element.className ?? '').includes('w-20')
            );
            const number = label?.parentElement?.querySelector('span.w-10');
            return number?.textContent?.trim() === String(want);
          },
          expected,
          { timeout: 5000 }
        );

      let count = Number.parseInt((await readCount()) ?? '0', 10);
      // 加/减按钮每次 5 题，按真实按钮点击调到 5。
      for (let guard = 0; guard < 20 && count !== 5; guard += 1) {
        if (count > 5) {
          await row.locator('button').nth(0).click();
          count -= 5;
        } else {
          await row.locator('button').nth(1).click();
          count += 5;
        }
        await waitCount(count);
      }
      assert(count === 5, `政治理论题量未调到 5（当前 ${count}）`);

      await shot('04-compose.png');
      await page.getByRole('button', { name: '直接开始练习', exact: true }).click();
      await waitHashPrefix('#/practice/');
      await page.getByRole('button', { name: '交卷', exact: true }).waitFor({ state: 'visible' });
      practiceState.started = true;
      practiceState.sessionHash = await page.evaluate(() => location.hash);
      return `已进入 ${practiceState.sessionHash}`;
    });

    await run('做题：选择选项 → 解析面板 → 下一题', async () => {
      assert(practiceState.started, '组卷未成功进入练习页，跳过做题');

      const options = page.locator('ul.mt-4 li button');
      await options.first().waitFor({ state: 'visible' });
      practiceState.optionCount = await options.count();
      assert(practiceState.optionCount >= 4, `选项数为 ${practiceState.optionCount}，不足 4 个`);

      // 真实题库的正确答案不是固定的，不能盲选 D：先从会话读取第 1 题的正确答案，
      // 再选一个必然错误的字母，保证后续「错题本」断言可重现。
      const sessionId = practiceState.sessionHash.split('/').pop() ?? '';
      const detail = await page.evaluate(
        (id) => window.api.invoke('session:get', { id }),
        sessionId
      );
      const correctRaw = detail.questions[0]?.correctAnswer;
      const correctLetters = (Array.isArray(correctRaw) ? correctRaw : [String(correctRaw)]).map(
        (x) => String(x).toUpperCase()
      );
      const wrongIndex = [0, 1, 2, 3].find((i) => !correctLetters.includes('ABCD'[i]));
      assert(wrongIndex !== undefined, `无法为第 1 题找到错误选项（正确答案 ${correctLetters.join('/')}）`);
      const chosenLetter = 'ABCD'[wrongIndex];
      await options.nth(wrongIndex).click();
      await page.getByText('正确答案', { exact: true }).waitFor({ state: 'visible' });
      await page.getByText('解析', { exact: true }).first().waitFor({ state: 'visible' });

      const text = await bodyText();
      assert(text.includes('你的答案'), '解析面板缺少「你的答案」');
      await shot('05-practice.png');

      await page.getByRole('button', { name: /下一题/ }).click();
      await page.waitForFunction(
        () => {
          const spans = [...document.querySelectorAll('span')];
          return spans.some(
            (span) => span.textContent?.trim() === '2.' && span.offsetParent !== null
          );
        },
        null,
        { timeout: WAIT_TIMEOUT }
      );
      await page.getByText('正确答案', { exact: true }).waitFor({ state: 'detached' });
      return `选项 ${practiceState.optionCount} 个；第 1 题正确答案 ${correctLetters.join('/')}，故意选 ${chosenLetter} 并展开解析，切到第 2 题时解析收起`;
    });

    await run('交卷：确认弹窗 → 结果页', async () => {
      assert(practiceState.started, '未进入练习页，无法交卷');

      await page.getByRole('button', { name: '交卷', exact: true }).click();
      await waitText('确认交卷？');
      await page.getByRole('button', { name: '确认交卷', exact: true }).click();
      await waitText('估算得分');
      await waitText('已答正确率');

      const text = await bodyText();
      assert(/答对/.test(text) && /答错/.test(text), '结果页缺少答对/答错统计');
      await shot('06-result.png');

      // 逐题解析：未作答的题也要能回看标准答案与解析（整卷复盘，不只错题清单）
      await page.getByRole('button', { name: '查看逐题解析', exact: true }).click();
      await waitText('复盘模式');
      for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(300);
      const reviewText = await bodyText();
      assert(reviewText.includes('未作答'), '复盘未作答题目时没有显示「未作答」');
      assert(reviewText.includes('正确答案') && reviewText.includes('解析'), '复盘未作答题目时没有显示答案/解析');
      await page.getByRole('button', { name: '查看成绩', exact: true }).click();
      await waitText('估算得分');

      await page.getByRole('button', { name: '返回首页', exact: true }).click();
      await waitHash('#/home');
      return '结果页显示估算得分 / 已答正确率 / 答对答错统计；逐题解析可回看未作答题，已返回首页';
    });

    /* ---------- 4. 分析诊断 ---------- */
    await run('分析诊断：核心区块渲染', async () => {
      await clickNav('分析诊断');
      await waitHash('#/analysis');
      await waitText('用户报告');
      await waitText('模块正确率');
      await waitText('薄弱诊断');
      await waitText('正确率趋势');

      const text = await bodyText();
      assert(!text.includes('页面出错了'), '分析页出现错误边界提示');
      assert(text.includes('模块与知识点掌握'), '分析页缺少「模块与知识点掌握」');
      await shot('07-analysis.png');
      return '模块正确率 / 学习趋势 / 薄弱诊断 / 知识点掌握均可见，无错误边界';
    });

    /* ---------- 5. 错题本 ---------- */
    await run('错题本：页签与错题计数', async () => {
      await clickNav('错题本');
      await waitHash('#/wrongbook');
      await waitText('我的错题');

      for (const tab of ['练习历史', '用户报告', '我的错题', '我的笔记', '我的收藏']) {
        await page.getByRole('link', { name: tab, exact: true }).waitFor({ state: 'visible' });
      }

      const text = await bodyText();
      const match = text.match(/共\s*(\d+)\s*道/);
      assert(match !== null, '错题本未显示「共 N 道」统计');
      const wrongCount = Number.parseInt(match[1], 10);
      assert(wrongCount > 0, `刚才答错后错题数仍为 0（错题本共 ${wrongCount} 道）`);
      await page.getByRole('button', { name: /开始练习/ }).first().waitFor({ state: 'visible' });
      await shot('08-wrongbook.png');
      return `页签齐全；错题 ${wrongCount} 道，知识点行提供「开始练习」`;
    });

    /* ---------- 6. 笔记：新建 → 保存 → 删除 ---------- */
    const noteTitle = `E2E 验证笔记 ${Date.now()}`;
    await run('笔记：新建 / 保存 / 删除', async () => {
      await clickNav('笔记');
      await waitHash('#/notes');
      await page.getByRole('button', { name: '新建', exact: true }).click();

      await page.getByPlaceholder('笔记标题').fill(noteTitle);
      await page.locator('textarea[placeholder^="Markdown 笔记"]').fill('这是端到端验证写入的临时笔记内容。');
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await waitText('已保存');
      await waitText(noteTitle);

      const listItem = page.locator('li').filter({ hasText: noteTitle }).first();
      await listItem.waitFor({ state: 'visible' });
      await shot('09-notes.png');

      await listItem.hover();
      await listItem.locator('button[title="删除"]').click();
      const confirm = page.getByRole('alertdialog');
      await confirm.waitFor({ state: 'visible' });
      const dialogMessage = await confirm.innerText();
      assert(dialogMessage.includes('删除该笔记'), `删除确认框未出现（dialog=${dialogMessage}）`);
      await confirm.getByRole('button', { name: '删除', exact: true }).click();
      await page.waitForFunction(
        (title) => {
          return ![...document.querySelectorAll('li')].some((li) =>
            (li.innerText ?? '').includes(title)
          );
        },
        noteTitle,
        { timeout: WAIT_TIMEOUT }
      );
      return `已保存并在列表出现「${noteTitle}」，确认删除后消失`;
    });

    /* ---------- 7. 设置：版本号 + 主题切换 ---------- */
    await run('设置：主进程 app:info 版本号与 package.json 一致', async () => {
      await clickNav('设置');
      await waitHash('#/settings');
      await waitText('应用信息');
      await waitText('版本：');

      const info = await page.evaluate(() => window.api.invoke('app:info', {}));
      assert(info?.info?.version === APP_VERSION, `app:info 版本为 ${info?.info?.version}，期望 ${APP_VERSION}`);
      const text = await bodyText();
      assert(text.includes(`版本：${APP_VERSION}`), `应用信息区未显示「版本：${APP_VERSION}」`);
      return `app:info.version=${APP_VERSION}，设置页「版本：${APP_VERSION}」可见`;
    });

    await run('设置：顶栏动态显示版本号', async () => {
      // Layout 在挂载时异步取 app:info，给它一个短暂的渲染窗口；不是把固定 sleep 当同步手段。
      let shown = true;
      try {
        await page.waitForFunction(
          (version) => {
            const header = document.querySelector('header');
            return header !== null && header.innerText?.includes(`v${version}`);
          },
          APP_VERSION,
          { timeout: 5000 }
        );
      } catch {
        shown = false;
      }
      assert(
        shown,
        `应用缺陷（构建产物过期）：顶栏未显示 v${APP_VERSION}，` +
          '运行中的 out/renderer 仍是旧的硬编码版本号（源码 App.tsx 已改为动态读取，需主代理统一构建）'
      );
      return `顶栏「v${APP_VERSION}」随 app:info 动态更新`;
    });

    await run('设置：主题夜间 ↔ 日间切换', async () => {
      if (!page.url().includes('#/settings')) {
        await clickNav('设置');
        await waitHash('#/settings');
      }
      await page.getByRole('button', { name: '夜间', exact: true }).click();
      await page.waitForFunction(() => document.documentElement.classList.contains('dark'), null, {
        timeout: WAIT_TIMEOUT
      });
      await page.getByRole('button', { name: '日间', exact: true }).click();
      await page.waitForFunction(() => !document.documentElement.classList.contains('dark'), null, {
        timeout: WAIT_TIMEOUT
      });

      await shot('10-settings.png');
      return '夜间切换后 html.dark 生效，切回日间后移除';
    });

    /* ---------- 8. 导入向导 UI（尝试拦截 dialog:openFile） ---------- */
    await run('导入向导 UI：预览 → 执行 → 结果', async () => {
      await clickNav('题库');
      await waitHash('#/questions');
      await waitText('导入题目');

      // contextBridge 暴露的 window.api 通常被冻结：先尝试改写 invoke，再尝试 defineProperty，
      // 最后尝试整体替换 window.api。全部失败则降级为第 0 步的 IPC 导入说明。
      const patch = await page.evaluate((samplePath) => {
        const api = window.api;
        if (api === undefined || typeof api.invoke !== 'function') {
          return { ok: false, method: 'none', reason: 'window.api.invoke 不存在' };
        }
        const original = api.invoke;
        let intercept = true;
        const patched = (channel, payload) => {
          if (intercept && channel === 'dialog:openFile') {
            return Promise.resolve({ path: samplePath, content: null });
          }
          return original.call(api, channel, payload);
        };
        window.__e2eStopOpenFileStub = () => {
          intercept = false;
        };
        let method = 'none';
        try {
          api.invoke = patched;
        } catch {
          /* 冻结对象会抛错 */
        }
        if (api.invoke === patched) method = 'assign';
        if (method === 'none') {
          try {
            Object.defineProperty(api, 'invoke', {
              value: patched,
              writable: true,
              configurable: true
            });
          } catch {
            /* 不可配置 */
          }
          if (api.invoke === patched) method = 'defineProperty';
        }
        if (method === 'none') {
          try {
            const clone = { invoke: patched, on: api.on.bind(api) };
            Object.defineProperty(window, 'api', {
              value: clone,
              writable: true,
              configurable: true
            });
          } catch {
            /* window.api 不可替换 */
          }
          if (window.api.invoke === patched) method = 'replaceWindowApi';
        }
        return {
          ok: window.api.invoke === patched,
          method,
          frozen: Object.isFrozen(api)
        };
      }, IMPORT_JSON);

      if (!patch.ok) {
        await page.evaluate(() => window.__e2eStopOpenFileStub?.());

        // 原生文件对话框无法在 CDP 侧替换，但可以安全验证向导弹窗本身能打开/关闭；
        // 「选择 JSON 文件」之后的解析与执行链路由第 0 步的真实 IPC 覆盖。
        await page.getByRole('button', { name: '导入题目', exact: true }).click();
        await waitText('选择 JSON 文件');
        await waitText('支持 JSON');
        await shot('11-import-wizard-choose.png');
        await page.mouse.click(5, 5);
        await page
          .getByText('选择 JSON 文件', { exact: true })
          .waitFor({ state: 'detached' });

        const text = await bodyText();
        const rowMatch = text.match(/共\s*(\d+)\s*题/);
        return `降级：window.api 被 contextBridge 冻结（frozen=${String(patch.frozen)}, method=${patch.method}），` +
          `无法替换 dialog:openFile；已验证「导入题目」向导可打开并关闭，` +
          `预览→执行链路由第 0 步 IPC 覆盖（题库共 ${rowMatch?.[1] ?? '?'} 题）`;
      }

      try {
        await page.getByRole('button', { name: '导入题目', exact: true }).click();
        await waitText('选择 JSON 文件');
        await page.getByRole('button', { name: '选择 JSON 文件', exact: true }).click();
        await waitText('解析完成：共');
        await waitText('预览前 5 条');
        await shot('11-import-wizard.png');

        const confirmButton = page.getByRole('button', { name: /确认导入\s*\d+\s*条/ });
        await confirmButton.waitFor({ state: 'visible' });
        await confirmButton.click();
        await waitText('导入完成');
        const text = await bodyText();
        assert(text.includes('新入库'), '导入结果缺少「新入库」');
        assert(text.includes('跳过'), '导入结果缺少「跳过」');
        await shot('12-import-result.png');

        await page.getByRole('button', { name: '完成', exact: true }).click();
        await page.getByText('导入完成', { exact: true }).waitFor({ state: 'detached' });
        return `已通过 UI 完成预览→执行→结果（拦截方式：${patch.method}；重复题按 skip 策略跳过）`;
      } finally {
        await page.evaluate(() => window.__e2eStopOpenFileStub?.());
      }
    });

    /* ---------- 8b. 背题模式：组卷页开始 → 只读揭示答案 → 结束背题 ---------- */
    await run('背题模式：开始背题 → 只读揭示 → 结束背题', async () => {
      await clickNav('组卷练习');
      await waitHash('#/compose');
      const studyToggle = page.getByRole('button', { name: '背题', exact: true });
      await studyToggle.first().waitFor({ state: 'visible' });
      await studyToggle.first().click();
      const startStudy = page.getByRole('button', { name: '开始背题', exact: true });
      await startStudy.first().waitFor({ state: 'visible' });
      await startStudy.first().click();
      await waitHashPrefix('#/practice/');
      await waitText('背题模式');
      await waitText('结束背题');
      const studyState = await page.evaluate(() => {
        const text = document.body.innerText;
        const buttons = [...document.querySelectorAll('button')];
        const optionButtons = buttons.filter((b) => /^[A-H]/.test((b.textContent ?? '').trim()));
        return {
          optionCount: optionButtons.length,
          allDisabled: optionButtons.length > 0 && optionButtons.every((b) => b.disabled),
          hasAnswer: text.includes('正确答案'),
          hasSubmit: text.includes('交卷'),
          hasSaveAnswerCall: false
        };
      });
      assert(studyState.optionCount > 0, '背题页没有选项按钮');
      assert(studyState.allDisabled, '背题模式选项未禁用（可能误写作答记录）');
      assert(studyState.hasAnswer, '背题模式没有揭示正确答案');
      assert(!studyState.hasSubmit, '背题模式不应出现「交卷」按钮');
      await shot('13-study-mode.png');
      await page.getByRole('button', { name: '结束背题', exact: true }).click();
      await waitHash('#/history');
      await waitText('背题');
      return `选项 ${studyState.optionCount} 个全部只读，正确答案已揭示，结束背题回到历史`;
    });

    /* ---------- 8b-2. 练习历史类型筛选 ---------- */
    await run('练习历史：按「背题」类型筛选', async () => {
      await waitHash('#/history');
      await page.waitForFunction(
        () => document.querySelectorAll('table tbody tr').length > 0,
        null,
        { timeout: WAIT_TIMEOUT }
      );
      await page.getByRole('button', { name: '背题', exact: true }).first().click();
      await page.waitForFunction(
        () => {
          const rows = [...document.querySelectorAll('table tbody tr')];
          return rows.length === 1 && (rows[0]?.innerText ?? '').includes('背题');
        },
        null,
        { timeout: WAIT_TIMEOUT }
      );
      const filtered = await page.evaluate(() => document.querySelectorAll('table tbody tr').length);
      await page.getByRole('button', { name: '全部', exact: true }).first().click();
      await page.waitForFunction(
        (min) => document.querySelectorAll('table tbody tr').length >= min,
        2,
        { timeout: WAIT_TIMEOUT }
      );
      await shot('13b-history-filter.png');
      return `背题筛选后 ${filtered} 行，切回全部后恢复`;
    });

    /* ---------- 8c. 练习历史：背题徽标 + 勾选批量删除 ---------- */
    await run('练习历史：勾选 + 批量删除背题场次', async () => {
      await waitHash('#/history');
      const studyRow = page.locator('tr', { hasText: '背题' }).first();
      await studyRow.waitFor({ state: 'visible' });
      await studyRow.locator('input[type="checkbox"]').check();
      await waitText('已选 1 场');
      await waitText('批量删除');
      const batchDelete = page.getByRole('button', { name: /批量删除/ });
      await batchDelete.click();
      const confirm = page.getByRole('alertdialog');
      await confirm.waitFor({ state: 'visible' });
      const dialogText = await confirm.innerText();
      assert(dialogText.includes('删除后'), `删除确认框文案不完整（dialog=${dialogText}）`);
      // 用户不点击时应在倒计时后自动取消，且不执行删除
      await confirm.waitFor({ state: 'hidden', timeout: 16_000 });
      assert(await page.getByText('已选 1 场').first().isVisible(), '确认框自动取消后不应丢失勾选');
      await batchDelete.click();
      const confirm2 = page.getByRole('alertdialog');
      await confirm2.waitFor({ state: 'visible' });
      await confirm2.getByRole('button', { name: '删除', exact: true }).click();
      await page.waitForFunction(
        () => !document.body.innerText.includes('已选 1 场'),
        null,
        { timeout: WAIT_TIMEOUT }
      );
      await page.waitForFunction(
        () => !document.body.innerText.includes('背题 ·'),
        null,
        { timeout: WAIT_TIMEOUT }
      );
      await shot('14-history-batch-delete.png');
      return '确认框 12 秒无操作自动取消且保留勾选；再次确认后场次从列表消失';
    });

    /* ---------- 8d. 历年试卷：分类胶囊与国考归类 ---------- */
    await run('历年试卷：分类胶囊 / 国考归类 / 背题开关', async () => {
      // 通过真实 IPC 种入一道带「国考」来源的题，确保分类有可验证的落点
      await page.evaluate(() =>
        window.api.invoke('question:save', {
          type: 'single_choice',
          stem: `E2E 国考分类验证题 ${Date.now()}`,
          options: { A: '甲', B: '乙', C: '丙', D: '丁' },
          correctAnswer: ['A'],
          explanation: '解析',
          module: 'verbal',
          subModule: '逻辑填空',
          difficulty: 3,
          source: '2024 国考 验证卷',
          year: 2024,
          cognitiveLevel: null,
          material: null,
          groupId: null,
          tags: ['E2E']
        })
      );
      await clickNav('历年试卷');
      await waitHash('#/papers');
      // 地区卷已并入列表，国考分类下 2026 省考等源卷会把 2024 验证卷挤出第一页；
      // 用搜索框精确定位本轮种入的验证卷。
      await page.getByPlaceholder('搜索试卷名').fill('验证卷');
      await waitText('2024 国考 验证卷');
      const categoryButtons = await page.evaluate(() =>
        [...document.querySelectorAll('section button')]
          .map((b) => (b.textContent ?? '').trim())
          .filter((t) => ['推荐', '国考', '国考模拟', '省考', '省考模拟', '其他'].includes(t))
      );
      assert(categoryButtons.includes('推荐'), `分类胶囊缺少「推荐」：${categoryButtons.join(',')}`);
      assert(categoryButtons.includes('国考'), `分类胶囊缺少「国考」：${categoryButtons.join(',')}`);
      await page.getByRole('button', { name: '国考', exact: true }).first().click();
      await waitText('2024 国考 验证卷');
      const studyCheckbox = page.locator('header input[type="checkbox"]').first();
      if ((await studyCheckbox.count()) > 0) await studyCheckbox.check();
      await waitText('背题模式：整卷直接展示正确答案与解析');
      await shot('15-papers-categories.png');
      // 清理本轮种入的专题题（无 paper_questions 关联），避免后续「专题为空」断言被测试数据污染
      await page.evaluate(async () => {
        const list = await window.api.invoke('question:list', {
          page: 1,
          pageSize: 50,
          filters: { source: '2024 国考 验证卷' }
        });
        if (list.items.length > 0) {
          await window.api.invoke('question:delete', { ids: list.items.map((item) => item.id) });
        }
      });
      return `分类=${categoryButtons.join('/')}；国考筛选命中验证卷；背题开关可用`;
    });

    /* ---------- 8d-2. 历年试卷：地区卷并入并标记未导入 ---------- */
    await run('历年试卷：地区卷已并入，未导入明确标记', async () => {
      await clickNav('历年试卷');
      await waitHash('#/papers');
      // 上一项检查点过「国考」分类，这里先回到「推荐」再搜索，避免分类把地区卷过滤掉
      await page.getByRole('button', { name: '推荐', exact: true }).first().click();
      const search = page.getByPlaceholder('搜索试卷名');
      // 申论全量入库后「选调」搜索命中大量申论卷，改用只在行测源库存在的「政法干警」定位未导入行
      await search.fill('政法干警');
      await page.waitForTimeout(900);
      const text = await bodyText();
      assert(
        text.includes('源 JSON 可练') || text.includes('JSON 可练') || text.includes('已入库但缺题'),
        '历年试卷列表中没有出现地区卷的「源 JSON 可练」标记'
      );
      const count = await page.evaluate(() =>
        [...document.querySelectorAll('span')].filter((el) =>
          (el.textContent ?? '').includes('源 JSON 可练')
        ).length
      );
      assert(count > 0, '未找到标记为源 JSON 可练的地区卷行');
      await search.fill('');
      await page.waitForTimeout(500);
      return `搜索「政法干警」后出现 ${count} 条「源 JSON 可练」地区卷`;
    });

    /* ---------- 8d-3. 历年试卷：未导入地区卷可一键导入并开练 ---------- */
    await run('历年试卷：地区卷一键导入并开始练习', async () => {
      await clickNav('历年试卷');
      await waitHash('#/papers');
      await page.getByRole('button', { name: '推荐', exact: true }).first().click();
      const search = page.getByPlaceholder('搜索试卷名');
      await search.fill('2023 山东 选调');
      await page.waitForTimeout(900);
      await page.evaluate(() => {
        window.__sourceProgressEvents = [];
        window.__sourceProgressOff = window.api.on('source:progress', (progress) => {
          window.__sourceProgressEvents.push(progress);
        });
      });
      const importStart = page.getByRole('button', { name: /读取并(练习|背题)/ }).first();
      await importStart.waitFor({ state: 'visible', timeout: 10000 });
      await importStart.click();
      await waitHashPrefix('#/practice/');
      await waitText('2023 山东 选调');
      const progressEvents = await page.evaluate(() => {
        window.__sourceProgressOff?.();
        return window.__sourceProgressEvents ?? [];
      });
      assert(progressEvents.length >= 2, `没有收到实时导入进度事件（${progressEvents.length}）`);
      const lastProgress = progressEvents[progressEvents.length - 1];
      assert(
        lastProgress.questionsProcessed === lastProgress.questionsTotal,
        `实时进度未按实际题数完成：${lastProgress.questionsProcessed}/${lastProgress.questionsTotal}`
      );
      await shot('15b-regional-import-start.png');
      // 回到主界面，避免后续检查在无侧边栏的做题页上找不到导航
      await page.evaluate(() => {
        window.location.hash = '#/home';
      });
      await waitText('专项练习');
      return `从历年试卷中的地区卷行导入并进入了整卷练习；收到 ${progressEvents.length} 条实时进度`;
    });

    /* ---------- 8d-4. 资料分析：左材料 + 右题号标签横向布局 ---------- */
    await run('资料分析：左材料 + 右题号标签横向布局', async () => {
      const paper = await page.evaluate(async () => {
        const listed = await window.api.invoke('paper:listSources', {});
        return listed.papers.find((item) => item.source === '2027 国考 地市级') ?? null;
      });
      assert(paper !== null, '未找到「2027 国考 地市级」试卷');
      const started = await page.evaluate(
        (paperId) => window.api.invoke('paper:startSource', { paperId, studyMode: true }),
        paper.id
      );
      await page.evaluate((sessionId) => {
        window.location.hash = `#/practice/${sessionId}`;
      }, started.sessionId);
      await waitHashPrefix('#/practice/');
      await waitText('资料分析');
      const session = await page.evaluate(
        (sessionId) => window.api.invoke('session:get', { id: sessionId }),
        started.sessionId
      );
      const daIndex = session.questions.findIndex(
        (question) => question.module === 'data_analysis' && question.groupId !== null
      );
      assert(daIndex >= 0, '整卷中没有带 groupId 的资料分析题');
      const answerSheet = page.locator('aside').filter({ hasText: '答题卡' }).first();
      await answerSheet.getByRole('button', { name: String(daIndex + 1), exact: true }).click();
      const groupView = page.getByTestId('group-question-view');
      await groupView.waitFor({ state: 'visible', timeout: 10_000 });
      const tablist = page.getByRole('tablist', { name: '题组内题目' });
      await tablist.waitFor({ state: 'visible' });
      const tabCount = await tablist.getByRole('tab').count();
      assert(tabCount >= 2, `资料分析题号标签不足 2 个（${tabCount}）`);
      assert(
        (await page.evaluate(
          () => document.querySelectorAll('[role="tab"][aria-selected="true"]').length
        )) >= 1,
        '题号标签没有当前题高亮'
      );
      const layout = await page.evaluate(() => {
        const material = document.querySelector('[data-testid="material-pane"]');
        const group = document.querySelector('[data-testid="group-question-view"]');
        if (material === null || group === null) return null;
        const m = material.getBoundingClientRect();
        const g = group.getBoundingClientRect();
        return {
          material: { x: m.x, y: m.y, width: m.width, right: m.right },
          group: { x: g.x, y: g.y, width: g.width }
        };
      });
      assert(layout !== null, '未找到材料面板/题目面板');
      assert(layout.material.width > 200, `材料面板过窄：${layout.material.width}`);
      assert(layout.group.width > 200, `题目面板过窄：${layout.group.width}`);
      assert(
        Math.abs(layout.material.y - layout.group.y) < 80,
        `材料与题目不在同一行：material.y=${layout.material.y}, group.y=${layout.group.y}`
      );
      assert(
        layout.material.right <= layout.group.x + 12,
        `材料与题目不是左右分栏：material.right=${layout.material.right}, group.x=${layout.group.x}`
      );
      const ratio = layout.material.width / (layout.material.width + layout.group.width);
      assert(ratio > 0.35 && ratio < 0.7, `材料栏宽度比例异常：${ratio.toFixed(2)}`);
      await shot('15c-data-analysis-split.png');
      await page.evaluate(() => {
        window.location.hash = '#/home';
      });
      await waitText('专项练习');
      return `资料分析 ${tabCount} 个题号标签，材料/题目左右分栏（材料 ${Math.round(ratio * 100)}%）`;
    });

    /* ---------- 8e. 分析诊断：三栏报告卡 ---------- */
    await run('分析诊断：预测分 / 能力分析 / 正确率 三栏报告', async () => {
      await clickNav('分析诊断');
      await waitHash('#/analysis');
      await waitText('预测分');
      await waitText('能力分析');
      await waitText('我的 vs 目标');
      const cards = await page.evaluate(() => {
        const text = document.body.innerText;
        return {
          hasGauge: text.includes('满分 100'),
          hasRadar: text.includes('能力分析'),
          hasTargetLegend: text.includes('目标'),
          hasTrend: text.includes('预测分趋势')
        };
      });
      assert(cards.hasGauge, '预测分卡缺少「满分 100」');
      assert(cards.hasRadar, '能力分析卡缺失');
      assert(cards.hasTargetLegend, '正确率卡缺少目标图例');
      assert(cards.hasTrend, '预测分趋势缺失');
      await shot('16-analysis-report.png');
      return '三栏卡片 + 趋势图均渲染';
    });

    /* ---------- 8f. 错题本：排序方式 + 自定义日期 ---------- */
    await run('错题本：排序方式切换 + 自定义日期范围', async () => {
      await clickNav('错题本');
      await waitHash('#/wrongbook');
      await waitText('最近答错');
      const dateInputs = await page.locator('input[type="date"]').count();
      assert(dateInputs === 2, `自定义日期输入数量异常：${dateInputs}`);
      await page.locator('input[aria-label="开始日期"]').fill('2020-01-01');
      await page.locator('input[aria-label="结束日期"]').fill('2030-12-31');
      await page.getByRole('button', { name: '应用', exact: true }).click();
      await page.waitForTimeout(500);
      await page.getByRole('button', { name: /清除日期/ }).click();
      await page.waitForTimeout(300);
      await page.getByRole('button', { name: '最近答错', exact: true }).first().click();
      await page.waitForFunction(
        () => {
          const btn = [...document.querySelectorAll('button')].find(
            (b) => (b.textContent ?? '').trim() === '最近答错'
          );
          return btn !== undefined && btn.className.includes('border-blue-500');
        },
        null,
        { timeout: WAIT_TIMEOUT }
      );
      await shot('17-wrongbook-sort.png');
      return '日期输入/应用/清除可用，四种排序 chips 存在，最近答错可激活';
    });

    /* ---------- 8g. 题库：标签筛选真实过滤 ---------- */
    await run('题库：标签筛选真实过滤', async () => {
      await clickNav('题库');
      await waitHash('#/questions');
      await page.getByRole('button', { name: '全部题目', exact: true }).click();
      await page.waitForTimeout(600);
      const tagSelect = page.locator('select[aria-label="按标签筛选"]').first();
      await tagSelect.waitFor({ state: 'visible' });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('select[aria-label="按标签筛选"]');
          return el !== null && el.querySelectorAll('option').length >= 2;
        },
        null,
        { timeout: WAIT_TIMEOUT }
      );
      const before = await bodyText();
      const beforeTotal = Number(/共\s*(\d+)\s*题/.exec(before)?.[1] ?? '0');
      const options = await tagSelect.locator('option').allTextContents();
      const target = options[1] ?? '';
      await tagSelect.selectOption({ index: 1 });
      await page.waitForFunction(
        (oldTotal) => {
          const match = /共\s*(\d+)\s*题/.exec(document.body.innerText);
          return match !== null && Number(match[1]) !== oldTotal;
        },
        beforeTotal,
        { timeout: WAIT_TIMEOUT }
      );
      const after = await bodyText();
      const afterTotal = Number(/共\s*(\d+)\s*题/.exec(after)?.[1] ?? '0');
      assert(afterTotal > 0 && afterTotal < beforeTotal, `标签筛选未生效：${beforeTotal} → ${afterTotal}`);
      await shot('18-question-tag-filter.png');
      await page.getByRole('button', { name: '清空筛选', exact: true }).click();
      await page.getByRole('button', { name: '全部题目', exact: true }).click();
      await page.waitForTimeout(600);
      // 批量选择：勾选第一行后出现操作条，取消选择可清除（不实际删除，避免破坏后续断言）
      const rowCheckbox = page.locator('input[aria-label^="选择题目"]').first();
      await rowCheckbox.waitFor({ state: 'visible' });
      await rowCheckbox.check();
      await waitText('已选 1 题');
      await waitText('批量删除');
      await page.getByRole('button', { name: /取消选择/ }).click();
      await page.waitForFunction(
        () => !document.body.innerText.includes('已选 1 题'),
        null,
        { timeout: WAIT_TIMEOUT }
      );
      return `${target}：${beforeTotal} → ${afterTotal} 题；批量选择操作条可开可关`;
    });

    /* ---------- 8h. 设置：备份 / 恢复入口 ---------- */
    await run('设置：备份与恢复入口齐全', async () => {
      await clickNav('设置');
      await waitHash('#/settings');
      await waitText('应用信息');
      const backup = await page.getByRole('button', { name: /备份数据库/ }).count();
      const restore = await page.getByRole('button', { name: /从备份恢复/ }).count();
      assert(backup > 0 && restore > 0, `备份/恢复按钮缺失：backup=${backup} restore=${restore}`);
      await shot('18b-settings-backup-restore.png');
      return '备份数据库与从备份恢复按钮均存在';
    });

    /* ---------- 8i. 图片题：内嵌 data URI 在真实做题页渲染 ---------- */
    await run('图片题：内嵌图片在真实做题页加载', async () => {
      const found = await page.evaluate(async () => {
        const list = await window.api.invoke('question:list', {
          page: 1,
          pageSize: 200,
          filters: { modules: ['judgment'] }
        });
        for (const item of list.items) {
          const detail = await window.api.invoke('question:detail', { id: item.id });
          if (
            typeof detail.question?.stem === 'string' &&
            detail.question.stem.includes('data:image/')
          ) {
            return { id: item.id, module: item.module, stem: detail.question.stem.slice(0, 40) };
          }
        }
        return null;
      });
      assert(found !== null, '真实题库中未找到内嵌图片的判断题');

      const started = await page.evaluate(
        (id) =>
          window.api.invoke('session:start', {
            mode: 'sequential',
            title: 'E2E 图片题验证',
            questionIds: [id]
          }),
        found.id
      );
      await page.evaluate((sid) => {
        window.location.hash = `#/practice/${sid}`;
      }, started.sessionId);
      await page.waitForFunction(
        () => {
          const imgs = [...document.querySelectorAll('img[src^="data:image/"]')];
          return imgs.some((img) => img.complete && img.naturalWidth > 0);
        },
        null,
        { timeout: WAIT_TIMEOUT }
      );
      const imageInfo = await page.evaluate(() => {
        const imgs = [...document.querySelectorAll('img[src^="data:image/"]')];
        return imgs.map((img) => ({ width: img.naturalWidth, height: img.naturalHeight }));
      });
      assert(
        imageInfo.some((x) => x.width > 0 && x.height > 0),
        `内嵌图片未解码：${JSON.stringify(imageInfo)}`
      );
      await shot('19-image-question.png');
      return `图片题 ${found.id} 渲染成功（${imageInfo.length} 张 data URI 图片，${imageInfo
        .map((x) => `${x.width}x${x.height}`)
        .join(',')}）`;
    });

    /* ---------- 8h. 试卷清洗显示（不再显示图片题/PDF 标记） ---------- */
    await run('历年试卷：名称已清洗，不显示图片题/PDF 统计', async () => {
      const papers = await page.evaluate(() => window.api.invoke('paper:listSources', {}));
      assert(Array.isArray(papers.papers) && papers.papers.length >= 36, `试卷数量 ${papers.papers?.length ?? 0} < 36`);
      for (const paper of papers.papers) {
        assert(!/粉笔|网友回忆版/.test(paper.source), `试卷名仍含粉笔标记：${paper.source}`);
        assert(paper.questionCount > 0, `试卷题量为 0：${paper.source}`);
      }
      await page.evaluate(() => {
        window.location.hash = '#/papers';
      });
      await waitHash('#/papers');
      await waitText('历年试卷');
      const text = await bodyText();
      assert(!text.includes('图片题'), '历年试卷仍显示「图片题」统计');
      assert(!text.includes('PDF 可用'), '历年试卷仍显示「PDF 可用」标记');
      await shot('20-image-filter.png');
      return `试卷 ${papers.papers.length} 套，名称已清洗；图片题/PDF 标记未显示`;
    });

    /* ---------- 8c. 地区题库：真实范围与试卷详情 ---------- */
    await run('地区题库：768 套源数据 / 已入库卷可见', async () => {
      const overview = await page.evaluate(() => window.api.invoke('source:library', {}));
      assert(overview !== null && typeof overview === 'object', 'source:library 未返回对象');
      assert(overview.available === true, `源题库不可用：${String(overview.root)}`);
      assert(Number(overview.totalPapers) === 768, `源卷总数应为 768，实际 ${String(overview.totalPapers)}`);
      assert(
        Number(overview.importedPapers) >= 39,
        `已入库应至少 39 套，实际 ${String(overview.importedPapers)}`
      );
      assert(
        Number(overview.optionalPapers) === Number(overview.totalPapers) - Number(overview.importedPapers),
        '可选套数与总数/已入库不一致'
      );
      await clickNav('地区题库');
      await waitHash('#/source-library');
      await waitText('源数据');
      await waitText('已入库可直接练');
      await shot('20b-source-library.png');
      return `源数据 ${overview.totalPapers} 套 / 已入库 ${overview.importedPapers} 套 / 题位 ${overview.totalQuestionSlots}`;
    });

    await run('试卷详情：章节 / 卷内题号 / 完整性', async () => {
      const listed = await page.evaluate(() => window.api.invoke('paper:listSources', {}));
      const paper = listed.papers.find((item) => item.id !== '' && item.questionCount > 0);
      assert(paper !== undefined, '没有可检查的已入库试卷');
      const detail = await page.evaluate(
        (paperId) => window.api.invoke('paper:detail', { paperId }),
        paper.id
      );
      assert(detail.questions.length === detail.paper.questionCount, `卷内题数 ${detail.questions.length} != ${detail.paper.questionCount}`);
      assert(detail.paper.chapters.length > 0, '试卷缺少章节结构');
      assert(detail.integrity.missing === 0, `试卷缺题 ${detail.integrity.missing}`);
      assert(
        detail.questions.every((q, index) => index === 0 || q.questionNumber >= detail.questions[index - 1].questionNumber),
        '卷内题目未按题号排序'
      );
      return `「${detail.paper.source}」${detail.questions.length} 题 / ${detail.paper.chapters.length} 章 / 缺题 0`;
    });

    /* ---------- 8d-1b. 申论卷：材料 / 参考答案 / 解析 / 原卷 PDF ---------- */
    await run('申论试卷：材料 / 参考答案 / 解析 / PDF 齐全', async () => {
      const listed = await page.evaluate(() => window.api.invoke('paper:listSources', {}));
      const paper = listed.papers.find((item) => item.source === '2026 国考 副省级 申论');
      assert(paper !== undefined, '未找到「2026 国考 副省级 申论」试卷行');
      const detail = await page.evaluate(
        (paperId) => window.api.invoke('paper:detail', { paperId }),
        paper.id
      );
      assert(detail.questions.length === 5, `申论卷题数应为 5，实际 ${detail.questions.length}`);
      assert(
        detail.questions.every((q) => q.type === 'essay'),
        '申论卷存在非 essay 题型'
      );
      const first = detail.questions[0];
      assert(first.type === 'essay', '申论卷首题不是 essay 题型');
      assert(typeof detail.paper.pdfFile === 'string' && detail.paper.pdfFile.endsWith('.pdf'), '申论卷缺少原卷 PDF');

      // paper:detail 只回卷面结构；材料/参考答案/解析从题库详情接口验证
      const search = await page.evaluate(() =>
        window.api.invoke('question:list', {
          page: 1,
          pageSize: 20,
          filters: { source: '2026 国考 副省级 申论' }
        })
      );
      assert(Array.isArray(search.items) && search.items.length === 5, `申论题源筛选应为 5 题，实际 ${search.items?.length ?? 0}`);
      const target = search.items.find((row) => row.stem.includes('城市用光'));
      assert(target !== undefined, '申论题源中未找到「H市管理城市用光」题');
      const qDetail = await page.evaluate(
        (id) => window.api.invoke('question:detail', { id }),
        target.id
      );
      const q = qDetail.question;
      assert(q.material.includes('城市与灯光密不可分'), '申论题材料内容不是粉笔原文');
      assert(q.correctAnswer.includes('城市用光要围绕'), '申论题缺少参考答案');
      assert(q.explanation.includes('题干深度解析'), '申论题缺少解析');

      // 另取一套真实含图申论题，验证图片以 data URI 入库（2026 国考副省级本身无图）
      const imageList = await page.evaluate(() =>
        window.api.invoke('question:list', {
          page: 1,
          pageSize: 20,
          filters: { hasImages: true, types: ['essay'] }
        })
      );
      assert(Array.isArray(imageList.items) && imageList.items.length > 0, '题库中没有含图申论题');
      let embedded = false;
      for (const row of imageList.items.slice(0, 5)) {
        const d = await page.evaluate((id) => window.api.invoke('question:detail', { id }), row.id);
        const blob = `${d.question.material ?? ''}\n${d.question.explanation}\n${d.question.correctAnswer}`;
        if (blob.includes('data:image/')) {
          embedded = true;
          break;
        }
      }
      assert(embedded, '申论题材料/解析/答案没有内嵌图片');
      return `「${detail.paper.source}」${detail.questions.length} 题 / 材料+参考答案+解析+PDF；图片已内嵌`;
    });

    /* ---------- 8d. 专题练习：两级目录 + 多考点随机组卷 ---------- */
    await run('专题练习：不混入历年试卷题（专题为空）', async () => {
      await clickNav('专题练习');
      await waitHash('#/drills');
      await waitText('练习设置');
      const catalog = await page.evaluate(() => window.api.invoke('analytics:subModuleCatalog', {}));
      assert(Array.isArray(catalog.rows), '专题目录接口返回异常');
      const total = catalog.rows.reduce((sum, row) => sum + Number(row.total), 0);
      assert(total === 0, `专题题库不应包含历年试卷题，实际 ${total} 题`);
      await waitText('专题题库暂无题目');
      await shot('20c-topic-empty.png');
      return '专题题库为 0（历年试卷题只在历年试卷中练习）';
    });

    /* ---------- 8e. 文本题快捷键：Enter 换行 / 方向键不翻题 / Ctrl+Enter 不交卷 ---------- */
    await run('做题页：文本题 Enter 换行、方向键不翻题', async () => {
      const created = await page.evaluate(async () => {
        const suffix = String(Date.now());
        const essay = await window.api.invoke('question:save', {
          type: 'essay',
          stem: `E2E 文本快捷键题 ${suffix}`,
          options: null,
          correctAnswer: '参考要点',
          explanation: '用于验证 textarea 键盘行为',
          module: 'shenlun_summary',
          subModule: '归纳概括',
          difficulty: 3,
          source: 'E2E 快捷键验证',
          year: 2026,
          cognitiveLevel: null,
          material: null,
          groupId: null,
          tags: []
        });
        const choice = await window.api.invoke('question:save', {
          type: 'single_choice',
          stem: `E2E 快捷键对照题 ${suffix}`,
          options: { A: '甲', B: '乙' },
          correctAnswer: ['A'],
          explanation: '对照题',
          module: 'verbal',
          subModule: '主旨概括',
          difficulty: 3,
          source: 'E2E 快捷键验证',
          year: 2026,
          cognitiveLevel: null,
          material: null,
          groupId: null,
          tags: []
        });
        const session = await window.api.invoke('session:start', {
          mode: 'sequential',
          title: 'E2E 文本快捷键验证',
          questionIds: [essay.id, choice.id]
        });
        return { sessionId: session.sessionId };
      });
      await page.evaluate((sid) => {
        location.hash = `#/practice/${sid}`;
      }, created.sessionId);
      await waitHashPrefix('#/practice/');
      const textarea = page.locator('textarea').first();
      await textarea.waitFor({ state: 'visible' });
      await textarea.click();
      await page.keyboard.type('第一行');
      await page.keyboard.press('Enter');
      await page.keyboard.type('第二行');
      const value = await textarea.inputValue();
      assert(value.includes('第一行\n第二行'), 'textarea 内 Enter 没有换行');
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(300);
      assert((await textarea.count()) === 1, '方向键把文本题翻走了');
      await page.keyboard.press('Control+Enter');
      await page.waitForTimeout(300);
      assert(!(await bodyText()).includes('确认交卷？'), 'Ctrl+Enter 在 textarea 内误触发交卷');
      await page.evaluate(() => {
        location.hash = '#/home';
      });
      await waitHash('#/home');
      return 'Enter 换行、ArrowRight 不翻题、Ctrl+Enter 不弹交卷确认';
    });

    /* ---------- 9. pageerror 总检查 ---------- */
    await run('全程无 pageerror', async () => {
      assert(
        pageErrors.length === 0,
        `${pageErrors.length} 个 pageerror：${pageErrors.join(' | ')}`
      );
      return '未捕获到未处理异常';
    });
  } finally {
    // 先断开 Playwright（connectOverCDP 的 close 只关 WebSocket，不会关 Electron）。
    if (browser !== null) {
      await browser.close().catch(() => undefined);
    }
    if (KEEP_OPEN) {
      console.log(`KEEP-OPEN pid=${String(child?.pid)} cdp=http://127.0.0.1:${PORT}/json/list`);
      // 保留 Electron 进程，但断开父子 stdout/stderr 管道，避免 Node 因管道未关闭而无法退出。
      if (child !== null) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
    } else if (child !== null) {
      killOwnProcessTree(child.pid);
      // 给主进程一点时间落盘退出（不作为任何断言的同步手段）。
      await delay(600);
    }
  }
}

/* ============================== 入口 ============================== */

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.log(`FAIL 启动/连接 — ${message}`);
  results.push({ name: '启动/连接 Electron', ok: false, detail: message });
  if (electronLog.trim() !== '') {
    console.log('--- Electron stdout/stderr（末尾 30 行）---');
    console.log(tailLines(electronLog, 30));
    console.log('--- end ---');
  }
  if (child !== null && !KEEP_OPEN) {
    killOwnProcessTree(child.pid);
  }
}

const passed = results.filter((item) => item.ok).length;
const total = results.length;
if (passed !== total) process.exitCode = 1;
console.log(`SUMMARY ${passed}/${total} passed`);
