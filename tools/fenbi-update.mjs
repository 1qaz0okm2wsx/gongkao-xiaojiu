#!/usr/bin/env node
/**
 * tools/fenbi-update.mjs — 一键从粉笔题库增量更新行测 / 申论数据。
 *
 * 设计目标：不需要每次让模型重新研究接口；一条命令完成
 *   枚举公开目录 → 本地差异 → 登录态页面内抓取 → 落盘 → 目录/答案/PDF → 内容包 → 校验
 * 并在每一步写日志；失败时给出错误码、原因、修复建议和日志路径。
 *
 * 用法（在项目根目录或 gongkao-app 下均可）：
 *   npm run fenbi:update                 # 行测+申论 全量增量更新
 *   npm run fenbi:update:shenlun         # 只更新申论
 *   npm run fenbi:update:xingce          # 只更新行测
 *   npm run fenbi:diagnose               # 环境/登录/接口/目录诊断
 *   node tools/fenbi-update.mjs --dry-run
 *
 * 安全边界：只使用用户已打开的 Edge 标签页（UIA 选择/导航/地址栏），绝不关闭/重启/新开 Edge，
 * 不复制浏览器配置或 Cookie；抓取数据只回传 127.0.0.1，不上传任何内容。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(REPO, 'gongkao-app');
const LIBRARY = join(APP, '历年试卷', '题库');
const XINGCE_LIBRARY = join(LIBRARY, '行测');
const SHENLUN_LIBRARY = join(LIBRARY, '申论');
const BUILD_ROOT = join(LIBRARY, '.build');
const CAPTURE_SERVER = join(REPO, 'tools', 'shenlun-capture-server.mjs');
const CRAWLER = join(REPO, 'tools', 'fenbi-crawler.js');
const INJECT_PS1 = join(REPO, 'tools', 'uia-fenbi-inject.ps1');
const TABS_PS1 = join(REPO, 'tools', 'uia-tabs-json.ps1');

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);
const SUBJECT = arg('subject', 'all');
const PORT = Number.parseInt(arg('port', '8788'), 10);
const TIMEOUT_MIN = Number.parseInt(arg('timeout-min', '30'), 10);
const LIMIT = Number.parseInt(arg('limit', '0'), 10) || 0;
const DRY_RUN = has('dry-run');
const FORCE = has('force');
const NO_PDF = has('no-pdf');
const NO_PACK = has('no-pack') || NO_PDF;
const NO_VERIFY = has('no-verify');
const KEEP_SERVER = has('keep-server');
const DIAGNOSE = has('diagnose');
const VERBOSE = has('verbose');
/** --fast：跳过本地 JSON 内容校验（文件极多时加速；默认会校验，损坏文件自动重抓） */
const FAST = has('fast');
/** V-7：记录被 --limit 截断的科目 —— 只更新了一部分不能当作「更新完成」 */
const truncatedSubjects = new Set();

class UpdaterError extends Error {
  constructor(code, message, remedy) {
    super(message);
    this.code = code;
    this.remedy = remedy;
  }
}

const now = new Date();
const pad = (n, w = 2) => String(n).padStart(w, '0');
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const RUN_DIR = resolve(arg('out-dir', join(REPO, '.cache', 'fenbi-update', stamp)));
const LOG_FILE = join(RUN_DIR, 'run.log');
const REPORT_FILE = join(RUN_DIR, 'report.json');

const report = {
  runId: stamp,
  startedAt: now.toISOString(),
  finishedAt: null,
  args: { subject: SUBJECT, dryRun: DRY_RUN, force: FORCE, noPdf: NO_PDF, noPack: NO_PACK, limit: LIMIT },
  steps: [],
  pending: {},
  crawl: {},
  postprocess: {},
  packs: {},
  errors: [],
  warnings: []
};

mkdirSync(RUN_DIR, { recursive: true });
mkdirSync(join(REPO, '.cache', 'fenbi-update'), { recursive: true });
writeFileSync(join(REPO, '.cache', 'fenbi-update', 'latest.json'), JSON.stringify({ runDir: RUN_DIR, runId: stamp }, null, 1), 'utf8');

function writeReport() {
  report.finishedAt = new Date().toISOString();
  writeFileSync(REPORT_FILE, JSON.stringify(report, null, 1), 'utf8');
}
function log(level, message, extra) {
  const line = `${new Date().toISOString()} [${level}] ${message}${extra === undefined ? '' : ` ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`}`;
  appendFileSync(LOG_FILE, line + '\n', 'utf8');
  console.log(line);
}
function step(name) {
  report.steps.push({ name, at: new Date().toISOString() });
  log('STEP', `===== ${name} =====`);
}
function warn(message) {
  report.warnings.push(message);
  log('WARN', message);
}
function fatal(code, message, remedy) {
  report.errors.push({ code, message, remedy });
  log('ERROR', `[${code}] ${message}`);
  if (remedy !== undefined) log('ERROR', `修复建议：${remedy}`);
  log('ERROR', `完整日志：${LOG_FILE}`);
  writeReport();
  console.error(`\n[fenbi-update] 失败 [${code}] ${message}`);
  if (remedy !== undefined) console.error(`修复建议：${remedy}`);
  console.error(`完整日志：${LOG_FILE}`);
  process.exit(1);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}
function jsonFile(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
  } catch {
    return fallback;
  }
}

function runNode(label, script, args, options = {}) {
  const timeout = options.timeoutMs ?? 30 * 60 * 1000;
  log('RUN', `node ${relative(REPO, script)} ${args.join(' ')}`);
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? REPO,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) }
  });
  const childLog = join(RUN_DIR, `${label}.log`);
  const body = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  writeFileSync(childLog, body, 'utf8');
  const lines = body.split(/\r?\n/).filter((l) => l.trim() !== '');
  for (const line of lines.slice(-12)) log('OUT', `${label}: ${line}`);
  if (result.error) {
    throw new UpdaterError('E_CHILD_FAILED', `${label} 启动失败: ${result.error.message}`, `查看 ${childLog}`);
  }
  if (result.status !== 0) {
    throw new UpdaterError('E_CHILD_FAILED', `${label} 退出码 ${String(result.status)}`, `查看 ${childLog}`);
  }
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', logFile: childLog };
}

function runPwsh(label, script, args, timeoutMs = 60_000) {
  log('RUN', `powershell ${relative(REPO, script)} ${args.join(' ')}`);
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    { cwd: REPO, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }
  );
  const body = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  writeFileSync(join(RUN_DIR, `${label}.log`), body, 'utf8');
  for (const line of body.split(/\r?\n/).filter((l) => l.trim() !== '').slice(-8)) {
    log('OUT', `${label}: ${line}`);
  }
  if (result.error) throw new Error(`${label} 启动失败: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = body.trim().split(/\r?\n/).slice(-3).join(' | ');
    throw new Error(`${label} 退出码 ${String(result.status)}${detail ? `: ${detail}` : ''}`);
  }
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

async function fetchJson(url, timeoutMs = 20_000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.json();
}

function portPid(port) {
  try {
    const out = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$c=Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if($c){$c.OwningProcess}`
      ],
      { encoding: 'utf8', timeout: 15_000 }
    ).stdout?.trim();
    return out === undefined || out === '' ? null : Number.parseInt(out, 10);
  } catch {
    return null;
  }
}
function processCommandLine(pid) {
  try {
    const out = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`
      ],
      { encoding: 'utf8', timeout: 15_000 }
    ).stdout?.trim();
    return out ?? '';
  } catch {
    return '';
  }
}
function isPortFree(port) {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once('error', () => resolvePromise(false));
    server.once('listening', () => server.close(() => resolvePromise(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function preparePort() {
  if (await isPortFree(PORT)) return;
  const pid = portPid(PORT);
  if (pid === null) {
    fatal('E_PORT_IN_USE', `端口 ${PORT} 被占用，但无法确定进程`, `关闭占用 ${PORT} 的程序后重试`);
  }
  const cmd = processCommandLine(pid);
  if (cmd.includes('shenlun-capture-server.mjs')) {
    warn(`发现旧的本地回传服务 PID=${pid}，停止后继续`);
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' });
    await sleep(600);
    if (!(await isPortFree(PORT))) {
      fatal('E_PORT_IN_USE', `旧回传服务 PID=${pid} 停止后端口仍被占用`, `手动结束 PID ${pid} 后重试`);
    }
    return;
  }
  fatal('E_PORT_IN_USE', `端口 ${PORT} 被其他进程占用（PID=${pid}）`, `关闭该进程；命令行：${cmd.slice(0, 200)}`);
}

function readTabsSnapshot() {
  const outFile = join(RUN_DIR, 'edge-tabs.json');
  try {
    runPwsh('edge-tabs', TABS_PS1, ['-Out', outFile], 30_000);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const data = jsonFile(outFile, null);
  if (data === null) return { ok: false, error: `无法解析 ${outFile}` };
  return data;
}

/**
 * 校验本地已下载的源 JSON。
 * 旧实现只判断「文件存在且 > 200 字节」——下载中断产生的半截 JSON / HTML 错误页
 * 会被当成已完成，后续建包才报错，而且坏文件不会重新进入 pending。
 * @returns null=正常；否则返回可读原因
 */
function validateLocalPaper(file, paper) {
  let parsed;
  try {
    const text = readFileSync(file, 'utf8').replace(/^﻿/, '');
    parsed = JSON.parse(text);
  } catch (error) {
    return `invalid-json: ${error instanceof Error ? error.message : String(error)}`;
  }
  const solutions = parsed?.solutions?.solutions;
  if (!Array.isArray(solutions)) return 'invalid-structure: 缺少 solutions.solutions 数组';
  if (typeof paper.questionCount === 'number' && solutions.length !== paper.questionCount) {
    return `question-count-mismatch: 本地 ${solutions.length} 题 / 目录 ${paper.questionCount} 题`;
  }
  if (solutions.some((question) => question === null || typeof question !== 'object')) {
    return 'invalid-structure: 存在非对象题目';
  }
  return null;
}

function findPending(enumerated, subject) {
  const root = subject === 'xingce' ? XINGCE_LIBRARY : SHENLUN_LIBRARY;
  const pending = [];
  let invalid = 0;
  for (const p of enumerated.papers ?? []) {
    const file = join(root, p.folder, `${safeSegment(`${p.source}-${p.paperId}`)}.json`);
    const exists = existsSync(file);
    const size = exists ? statSync(file).size : 0;
    let reason = null;
    if (FORCE) {
      reason = 'force';
    } else if (!exists) {
      reason = 'missing';
    } else if (size < 200) {
      reason = 'too-small';
    } else if (!FAST) {
      const problem = validateLocalPaper(file, p);
      if (problem !== null) {
        reason = problem;
        invalid += 1;
      }
    }
    if (reason !== null) {
      pending.push({ ...p, subject, localFile: file, reason });
    }
  }
  if (invalid > 0) {
    warn(`${subject} 有 ${invalid} 个本地文件损坏/题量不符，已重新加入待下载队列`);
  }
  pending.sort((a, b) => a.paperId - b.paperId);
  if (LIMIT > 0 && pending.length > LIMIT) {
    truncatedSubjects.add(subject);
    warn(`${subject} 待下载 ${pending.length} 套，受 --limit ${LIMIT} 限制本次只处理前 ${LIMIT} 套（剩余 ${pending.length - LIMIT} 套未处理）`);
    return pending.slice(0, LIMIT);
  }
  return pending;
}

async function crawlSubject(subject, pending) {
  if (pending.length === 0) {
    log('INFO', `${subject} 没有待下载试卷`);
    return { skipped: true, total: 0, ok: 0, failed: [] };
  }
  const queueFile = join(RUN_DIR, `pending-${subject}.json`);
  const summaryFile = join(RUN_DIR, `crawl-summary-${subject}.json`);
  const captureLog = join(RUN_DIR, `capture-${subject}.log`);
  const injectFile = join(RUN_DIR, `inject-${subject}.json`);
  writeFileSync(queueFile, JSON.stringify(pending, null, 1), 'utf8');
  if (existsSync(summaryFile)) writeFileSync(summaryFile, '', 'utf8');

  step(`抓取 ${subject}（${pending.length} 套）`);
  const root = subject === 'xingce' ? XINGCE_LIBRARY : SHENLUN_LIBRARY;
  const serverArgs = [
    CAPTURE_SERVER,
    '--port',
    String(PORT),
    '--queue',
    queueFile,
    '--root',
    root,
    '--json-only',
    '--crawler',
    CRAWLER,
    '--log',
    captureLog,
    '--summary',
    summaryFile
  ];
  if (FORCE) serverArgs.push('--force');
  const child = spawn(process.execPath, serverArgs, {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) log('SERVER', line);
  });
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/).filter(Boolean)) log('SERVER-ERR', line);
  });
  const stopServer = () => {
    if (KEEP_SERVER) return;
    try {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { encoding: 'utf8' });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
  };

  try {
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const ping = await fetch(`http://127.0.0.1:${PORT}/ping`, { signal: AbortSignal.timeout(1500) });
        if (ping.ok) { ready = true; break; }
      } catch { /* retry */ }
      await sleep(300);
    }
    if (!ready) {
      throw new UpdaterError('E_SERVER_NOT_READY', '本地回传服务未在 12 秒内就绪', '检查端口 8788 是否被占用后重试');
    }
    log('INFO', `本地回传服务已启动：http://127.0.0.1:${PORT}`);

    // 通过 UIA 复用用户已打开的 Edge 标签页；PS 脚本自己选择 Fenbi/空白标签，并注入 crawler.js。
    let injectError = null;
    try {
      runPwsh('inject', INJECT_PS1, ['-Port', String(PORT), '-Out', injectFile], 90_000);
    } catch (error) {
      injectError = error instanceof Error ? error.message : String(error);
      warn(`注入脚本返回非零：${injectError}（继续读取 ${injectFile} 的结构化结果）`);
    }
    const injectData = jsonFile(injectFile, null);
    if (injectData === null) {
      throw new UpdaterError(
        'E_INJECT_FAILED',
        `注入结果无法解析：${injectError ?? injectFile}`,
        '查看 run.log 与 inject.log；确认 PowerShell UIA 可用后重试'
      );
    }
    if (injectData.error === 'NO_REUSABLE_TAB') {
      stopServer();
      fatal(
        'E_NO_REUSABLE_TAB',
        '用户 Edge 中没有可复用的粉笔标签页或空白标签页',
        '在已打开的 Edge 里打开 https://www.fenbi.com/spa/tiku/guide/catalog（或保留一个空白标签页），然后重跑本命令；本工具不会新开/关闭 Edge。'
      );
    }
    if (injectData.committed !== true) {
      stopServer();
      fatal(
        'E_INJECT_FAILED',
        `无法向 Edge 地址栏提交抓取脚本：${injectData.error ?? 'unknown'}`,
        '确认 Edge 未被其他窗口抢占焦点后重试；详见 inject.log'
      );
    }
    log('INFO', `已注入抓取脚本：tab=${injectData.tab ?? ''} navigated=${String(injectData.navigated)}`);

    const deadline = Date.now() + Math.max(1, TIMEOUT_MIN) * 60_000;
    let lastJson = -1;
    let lastPdf = -1;
    let lastLogAt = 0;
    let summary = null;
    while (Date.now() < deadline) {
      await sleep(2000);
      let progress = null;
      try {
        progress = await fetchJson(`http://127.0.0.1:${PORT}/progress`, 3000);
      } catch {
        /* server may be between states */
      }
      if (progress !== null && (progress.json !== lastJson || progress.pdf !== lastPdf)) {
        lastJson = progress.json;
        lastPdf = progress.pdf;
        if (Date.now() - lastLogAt > 5000) {
          lastLogAt = Date.now();
          log('PROGRESS', `${subject} JSON ${progress.json}/${progress.total}（PDF ${progress.pdf}）`);
        }
      }
      if (existsSync(summaryFile)) {
        const text = readFileSync(summaryFile, 'utf8').trim();
        if (text !== '') {
          summary = JSON.parse(text);
          break;
        }
      }
      if (progress === null && child.exitCode !== null) {
        throw new UpdaterError('E_SERVER_EXIT', `本地回传服务提前退出（code=${String(child.exitCode)}）`, '查看 capture-*.log；重跑即可，已下载的会跳过');
      }
      // 注入已提交但页面没有跑起来：10 秒内 progress 仍为 0 且标题未变化时给出明确诊断
      if (injectData.ok !== true && Date.now() - lastLogAt > 12_000 && lastJson <= 0) {
        throw new UpdaterError('E_CRAWL_NOT_STARTED', '抓取脚本已提交但页面未开始执行', '确认 Edge 前台、粉笔页面已加载；查看 inject-*.json 与 run.log 后重跑');
      }
    }
    if (summary === null) {
      throw new UpdaterError('E_CRAWL_TIMEOUT', `等待抓取超时（${TIMEOUT_MIN} 分钟）；最后进度 ${lastJson}/${pending.length}`, '查看 capture-*.log 与 inject-*.json；已下载的会跳过，可直接重跑或加大 --timeout-min');
    }
    if (summary.loginRequired === true) {
      stopServer();
      fatal(
        'E_LOGIN_REQUIRED',
        '粉笔登录态无效（接口返回 401/403）',
        '在用户已打开的 Edge 中登录粉笔（https://www.fenbi.com），刷新题库页后重跑本命令。'
      );
    }
    const failed = Array.isArray(summary.failed) ? summary.failed : [];
    report.crawl[subject] = {
      total: pending.length,
      ok: summary.ok ?? 0,
      failed,
      queueFile,
      summaryFile,
      captureLog
    };
    if (failed.length > 0) {
      for (const item of failed.slice(0, 20)) warn(`${subject} 下载失败：${item}`);
      if ((summary.ok ?? 0) === 0) {
        throw new UpdaterError('E_CRAWL_ALL_FAILED', `${subject} 全部 ${failed.length} 套下载失败`, '查看 crawl-summary-*.json；多为登录失效/粉笔限流，重新登录或稍后重跑');
      }
      warn(`${subject} 有 ${failed.length} 套失败，其余继续；详见 ${summaryFile}`);
    }
    log('INFO', `${subject} 抓取完成：成功 ${summary.ok ?? 0}/${pending.length}，失败 ${failed.length}`);
    return { total: pending.length, ok: summary.ok ?? 0, failed, summaryFile };
  } finally {
    stopServer();
    await sleep(300);
  }
}

function versionStamp() {
  const d = new Date();
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}.${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function rebuildXingcePack() {
  step('重建国考行测内容包');
  runNode('xingce-pack-import', join(REPO, 'tools', 'fenbi-papers-import.mjs'), [], { timeoutMs: 30 * 60_000 });
  const metaFile = join(BUILD_ROOT, 'papers-meta.json');
  const metaRaw = jsonFile(metaFile, null);
  const papers = Array.isArray(metaRaw) ? metaRaw : metaRaw?.papers ?? [];
  if (papers.length === 0) throw new Error(`无法读取 ${metaFile}`);
  const years = papers.map((p) => Number(p.year)).filter((y) => Number.isFinite(y));
  const minYear = Math.min(...years);
  const maxYear = Math.max(...years);
  const version = versionStamp();
  const name = `国考行测历年真题 ${minYear}-${maxYear}（${papers.length} 套，含图）`;
  runNode(
    'xingce-pack-build',
    join(APP, 'scripts', 'build-content-pack.mjs'),
    [
      '--source',
      '历年试卷/题库/.build/all-papers-with-images.json',
      '--papers',
      '历年试卷/题库/.build/papers-meta.json',
      '--pack-id',
      'fenbi-real-papers',
      '--name',
      name,
      '--version',
      version,
      '--out',
      '历年试卷/题库/.build/发布包/fenbi-real-papers',
      '--pdf-dir',
      '历年试卷/题库/.build/pdf'
    ],
    { cwd: APP, timeoutMs: 30 * 60_000 }
  );
  report.packs['fenbi-real-papers'] = { version, questionCount: papers.reduce((s, p) => s + Number(p.questionCount ?? 0), 0), papers: papers.length };
  log('INFO', `行测内容包已更新：${name} / ${version}`);
}

function rebuildShenlunPack(queueFile) {
  step('重建申论内容包');
  runNode('shenlun-pdf-collect', join(REPO, 'tools', 'shenlun-pdf-collect.mjs'), [], { timeoutMs: 10 * 60_000 });
  runNode('shenlun-import', join(REPO, 'tools', 'fenbi-shenlun-import.mjs'), ['--queue', queueFile], { timeoutMs: 60 * 60_000 });
  const version = versionStamp();
  runNode(
    'shenlun-pack-build',
    join(APP, 'scripts', 'build-content-pack.mjs'),
    [
      '--source-dir',
      '历年试卷/题库/.build/shenlun-questions',
      '--papers',
      '历年试卷/题库/.build/shenlun-papers.json',
      '--pack-id',
      'fenbi-shenlun',
      '--name',
      '粉笔申论题库（全部年份）',
      '--version',
      version,
      '--out',
      '历年试卷/题库/.build/发布包/fenbi-shenlun',
      '--shard-size',
      '100',
      '--pdf-dir',
      '历年试卷/题库/.build/shenlun-pdf',
      '--min-pdf-bytes',
      '10000'
    ],
    { cwd: APP, timeoutMs: 60 * 60_000 }
  );
  const manifest = jsonFile(join(BUILD_ROOT, '发布包', 'fenbi-shenlun', 'manifest.json'), null);
  report.packs['fenbi-shenlun'] = {
    version,
    questionCount: manifest?.questionCount ?? null,
    papers: manifest?.papers?.length ?? null
  };
  log('INFO', `申论内容包已更新：${manifest?.questionCount ?? '?'} 题 / ${manifest?.papers?.length ?? '?'} 套 / ${version}`);
}

function postprocessXingce(pending) {
  if (pending.length === 0) return;
  step(`整理行测 ${pending.length} 套（目录 / 答案 / PDF）`);
  runNode('xingce-catalog-add', join(REPO, 'tools', 'fenbi-catalog-add.mjs'), ['--queue', join(RUN_DIR, 'pending-xingce.json')], {
    timeoutMs: 10 * 60_000
  });
  if (!NO_PDF) {
    for (const p of pending) {
      runNode(`xingce-pdf-${p.paperId}`, join(REPO, 'tools', 'fenbi-pdfkit-render.mjs'), ['--paper', String(p.paperId)], {
        timeoutMs: 10 * 60_000
      });
      runNode(`xingce-answer-pdf-${p.paperId}`, join(REPO, 'tools', 'fenbi-answers-pdf.mjs'), ['--paper', String(p.paperId)], {
        timeoutMs: 10 * 60_000
      });
    }
  }
  runNode('xingce-answers-mirror', join(REPO, 'tools', 'fenbi-answers-mirror.mjs'), [], { timeoutMs: 10 * 60_000 });
  const nationalNew = pending.some((p) => p.group === '国考');
  if (nationalNew && !NO_PACK) {
    rebuildXingcePack();
  } else if (nationalNew && NO_PACK) {
    warn('有新国考行测卷，但指定了 --no-pack/--no-pdf，未重建 fenbi-real-papers 内容包');
  }
  report.postprocess.xingce = { pending: pending.length, nationalNew };
}

function postprocessShenlun(enumerated, pending) {
  if (pending.length === 0) return;
  step(`整理申论 ${pending.length} 套（目录 / 答案 / PDF）`);
  const queueFile = join(RUN_DIR, 'shenlun-queue.json');
  writeFileSync(queueFile, JSON.stringify(enumerated.papers ?? [], null, 1), 'utf8');
  runNode('shenlun-catalog', join(REPO, 'tools', 'fenbi-shenlun-catalog.mjs'), ['--queue', queueFile], {
    timeoutMs: 10 * 60_000
  });
  if (!NO_PDF) {
    for (const p of pending) {
      runNode(`shenlun-pdf-${p.paperId}`, join(REPO, 'tools', 'shenlun-pdf-render.mjs'), ['--paper', String(p.paperId), '--mode', 'both'], {
        timeoutMs: 10 * 60_000
      });
    }
  }
  runNode('shenlun-answers-mirror', join(REPO, 'tools', 'shenlun-answers-mirror.mjs'), [], { timeoutMs: 10 * 60_000 });
  if (!NO_PACK) {
    rebuildShenlunPack(queueFile);
  } else {
    warn('有新申论卷，但指定了 --no-pack/--no-pdf，未重建 fenbi-shenlun 内容包');
  }
  report.postprocess.shenlun = { pending: pending.length };
}

async function diagnose() {
  step('环境诊断');
  const checks = [];
  const pass = (name, ok, detail, remedy) => {
    checks.push({ name, ok, detail, remedy });
    log(ok ? 'PASS' : 'FAIL', `${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok && remedy !== undefined) log('REMEDY', remedy);
  };
  pass('Windows', process.platform === 'win32', process.platform);
  pass('Node', Number(process.versions.node.split('.')[0]) >= 18, process.version);

  try {
    const tabs = readTabsSnapshot();
    pass('Edge 进程', tabs.edgeRunning === true, `${tabs.windows?.length ?? 0} 个窗口`);
    const allTabs = (tabs.windows ?? []).flatMap((w) => w.tabs ?? []);
    const fenbi = allTabs.filter((t) => /fenbi|粉笔/i.test(t.name));
    const blank = allTabs.filter((t) => /新建标签页|新标签页|New tab/i.test(t.name));
    pass('可复用标签页', fenbi.length > 0 || blank.length > 0, `粉笔 ${fenbi.length} / 空白 ${blank.length}`);
  } catch (error) {
    pass('Edge 进程', false, error instanceof Error ? error.message : String(error), '先打开用户 Edge 并登录粉笔');
  }

  try {
    const parse = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$e=$null;$t=$null;[System.Management.Automation.Language.Parser]::ParseFile('${INJECT_PS1.replace(/'/g, "''")}',[ref]$t,[ref]$e)|Out-Null; if($e.Count -gt 0){$e[0].Message}else{'OK'}`
      ],
      { encoding: 'utf8', timeout: 20_000 }
    ).stdout?.trim();
    pass('PowerShell UIA 脚本', parse === 'OK', parse ?? 'no output');
  } catch (error) {
    pass('PowerShell UIA 脚本', false, error instanceof Error ? error.message : String(error));
  }

  const free = await isPortFree(PORT);
  if (free) pass(`端口 ${PORT}`, true, '可用');
  else {
    const pid = portPid(PORT);
    const cmd = pid === null ? '' : processCommandLine(pid);
    pass(`端口 ${PORT}`, cmd.includes('shenlun-capture-server.mjs'), pid === null ? '被占用' : `PID=${pid}`, '若为本工具旧服务，重跑 update 会自动停止；否则请释放端口');
  }

  for (const [subject, url] of [
    ['xingce', 'https://tiku.fenbi.com/api/xingce/comptroller/subLabels'],
    ['shenlun', 'https://tiku.fenbi.com/api/shenlun/comptroller/subLabels']
  ]) {
    const started = Date.now();
    try {
      const data = await fetchJson(url, 15_000);
      pass(`粉笔 ${subject} 列表接口`, Array.isArray(data), `${Array.isArray(data) ? data.length : 0} 个标签 / ${Date.now() - started}ms`);
    } catch (error) {
      pass(`粉笔 ${subject} 列表接口`, false, error instanceof Error ? error.message : String(error), '检查网络/代理；公开接口不需要登录');
    }
  }

  try {
    runNode('diagnose-enumerate', join(REPO, 'tools', 'fenbi-enumerate.mjs'), ['--subject', 'all', '--out-dir', RUN_DIR], {
      timeoutMs: 10 * 60_000
    });
    for (const subject of ['xingce', 'shenlun']) {
      const data = jsonFile(join(RUN_DIR, `enumerated-${subject}.json`), null);
      if (data === null) {
        pass(`本地差异 ${subject}`, false, '枚举失败');
        continue;
      }
      const pending = findPending(data, subject);
      pass(`本地差异 ${subject}`, true, `目录 ${data.papers.length} 套 / 待下载 ${pending.length} 套`);
      report.pending[subject] = pending.length;
    }
  } catch (error) {
    pass('本地差异', false, error instanceof Error ? error.message : String(error));
  }

  const packInfo = {};
  for (const pack of ['fenbi-real-papers', 'fenbi-shenlun']) {
    const manifest = jsonFile(join(BUILD_ROOT, '发布包', pack, 'manifest.json'), null);
    packInfo[pack] = manifest === null ? null : { version: manifest.version, questions: manifest.questionCount, papers: manifest.papers?.length ?? 0 };
    pass(`内容包 ${pack}`, manifest !== null, manifest === null ? '不存在' : `v${manifest.version} / ${manifest.questionCount} 题`);
  }
  report.packs = packInfo;

  const last = jsonFile(join(REPO, '.cache', 'fenbi-update', 'latest.json'), null);
  log('INFO', `最近一次更新：${last?.runDir ?? '无'}`);
  if (last?.runDir !== undefined) {
    const lastReport = jsonFile(join(last.runDir, 'report.json'), null);
    const lastErrors = Array.isArray(lastReport?.errors) ? lastReport.errors : [];
    if (lastErrors.length > 0) {
      log('WARN', `最近一次更新有 ${lastErrors.length} 个错误：`);
      for (const item of lastErrors.slice(0, 5)) {
        log('WARN', `  [${item.code ?? '?'}] ${item.message ?? ''}${item.remedy ? `；建议：${item.remedy}` : ''}`);
      }
    }
  }
  report.diagnose = { checks, packInfo, lastRun: last };
  const failed = checks.filter((c) => !c.ok);
  writeReport();
  console.log('\n诊断结果：');
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
  console.log(`\n日志：${LOG_FILE}`);
  console.log(`报告：${REPORT_FILE}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

/* ============================== 主流程 ============================== */

try {
  if (!['all', 'xingce', 'shenlun'].includes(SUBJECT)) {
    fatal('E_ARGS', `--subject 只能是 all / xingce / shenlun，实际 ${SUBJECT}`);
  }
  if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) fatal('E_ARGS', `--port 不合法：${PORT}`);
  log('INFO', `运行目录：${RUN_DIR}`);
  log('INFO', `参数：subject=${SUBJECT} dryRun=${DRY_RUN} force=${FORCE} noPdf=${NO_PDF} limit=${LIMIT}`);

  if (DIAGNOSE) {
    await diagnose();
  } else {
    step('枚举粉笔公开目录');
    runNode('enumerate', join(REPO, 'tools', 'fenbi-enumerate.mjs'), ['--subject', SUBJECT, '--out-dir', RUN_DIR], {
      timeoutMs: 15 * 60_000
    });
    const subjects = SUBJECT === 'all' ? ['xingce', 'shenlun'] : [SUBJECT];
    const pendingBySubject = {};
    for (const subject of subjects) {
      const data = jsonFile(join(RUN_DIR, `enumerated-${subject}.json`), null);
      if (data === null) fatal('E_ENUMERATE', `缺少枚举结果：${subject}`);
      const pending = findPending(data, subject);
      pendingBySubject[subject] = { data, pending };
      report.pending[subject] = pending.length;
      log('INFO', `${subject}：目录 ${data.papers.length} 套，本地缺失/待更新 ${pending.length} 套`);
      writeFileSync(join(RUN_DIR, `pending-${subject}.json`), JSON.stringify(pending, null, 1), 'utf8');
    }

    if (DRY_RUN) {
      log('INFO', 'dry-run：只做枚举与差异报告，不抓取、不写数据');
      writeReport();
      console.log(`\n待下载：行测 ${report.pending.xingce ?? 0} 套 / 申论 ${report.pending.shenlun ?? 0} 套`);
      console.log(`报告：${REPORT_FILE}`);
      process.exit(0);
    }

    const anyPending = Object.values(pendingBySubject).some((x) => x.pending.length > 0);
    if (!anyPending) {
      log('INFO', '所有公开试卷均已存在本地，无需下载。可用 --force 强制重抓。');
      // 没有新增 ≠ 现有内容包一定完好：磁盘损坏/手工误删分片只有校验才能发现。
      if (!NO_VERIFY && !NO_PACK) {
        step('校验现有内容包');
        try {
          runNode('verify-content', join(REPO, 'tools', 'verify-content-pack.mjs'), [], {
            timeoutMs: 20 * 60_000
          });
        } catch (error) {
          fatal(
            'E_PACK_INVALID',
            `现有内容包校验失败：${error instanceof Error ? error.message : String(error)}`,
            '运行 npm run fenbi:update -- --force 重新抓取并重建内容包，或查看 verify-content.log'
          );
        }
      }
      writeReport();
      console.log(`\n已是最新：行测 ${report.pending.xingce ?? 0} 套 / 申论 ${report.pending.shenlun ?? 0} 套待下载`);
      console.log(`报告：${REPORT_FILE}`);
      process.exit(0);
    }

    step('预检（仅在确有新卷时检查 Edge/端口）');
    if (process.platform !== 'win32') fatal('E_PLATFORM', '该更新器依赖 Windows Edge UIA，仅支持 Windows');
    await preparePort();
    const tabs = readTabsSnapshot();
    if (tabs.edgeRunning !== true) {
      fatal('E_EDGE_NOT_RUNNING', '未检测到用户已打开的 Edge', '先打开 Edge 并登录粉笔，再重跑本命令；本工具不会自行启动 Edge。');
    }
    const allTabs = (tabs.windows ?? []).flatMap((w) => w.tabs ?? []);
    const reusable = allTabs.some((t) => /fenbi|粉笔|新建标签页|新标签页|New tab/i.test(t.name));
    if (!reusable) {
      fatal(
        'E_NO_REUSABLE_TAB',
        'Edge 中没有粉笔标签页或空白标签页',
        '在已打开的 Edge 里打开 https://www.fenbi.com/spa/tiku/guide/catalog（或保留一个空白标签页），然后重跑。'
      );
    }
    log('INFO', `Edge 可复用标签页 ${allTabs.length} 个中匹配 ${allTabs.filter((t) => /fenbi|粉笔|新建标签页|新标签页|New tab/i.test(t.name)).length} 个`);

    for (const subject of subjects) {
      const { pending } = pendingBySubject[subject];
      await crawlSubject(subject, pending);
    }

    // 抓取结束后再处理；某科失败不影响另一科已有的数据整理。
    if (pendingBySubject.xingce !== undefined) postprocessXingce(pendingBySubject.xingce.pending);
    if (pendingBySubject.shenlun !== undefined) postprocessShenlun(pendingBySubject.shenlun.data, pendingBySubject.shenlun.pending);

    // 抓取/整理可能删除或新增文件：同步 catalog 的 jsonFile，并删掉指向不存在 PDF 的 pdfFile。
    step('同步 catalog 文件字段');
    runNode('catalog-sync', join(REPO, 'tools', 'sync-source-catalog.mjs'), ['--apply'], {
      timeoutMs: 5 * 60_000
    });

    if (!NO_VERIFY && !NO_PACK) {
      step('校验内容包');
      runNode('verify-content', join(REPO, 'tools', 'verify-content-pack.mjs'), [], { timeoutMs: 20 * 60_000 });
    }

    if (NO_VERIFY || NO_PACK) {
      log('INFO', '跳过内容包校验（--no-verify / --no-pack / --no-pdf）');
    }
    if (FAST) warn('使用了 --fast：跳过本地 JSON 内容校验，仅检查文件存在与大小');
    log('INFO', '更新完成');
    writeReport();
    console.log('\n更新完成');
    console.log(`待下载统计：${JSON.stringify(report.pending)}`);
    console.log(`内容包：${JSON.stringify(report.packs)}`);
    console.log(`日志：${LOG_FILE}`);
    console.log(`报告：${REPORT_FILE}`);
    const failedCount = Object.values(report.crawl).reduce((s, c) => s + (c.failed?.length ?? 0), 0);
    if (truncatedSubjects.size > 0) {
      console.error(
        `更新不完整：--limit 截断了 ${[...truncatedSubjects].join('、')}，仍有剩余待下载；去掉 --limit 重跑可全部更新`
      );
    }
    process.exit(failedCount > 0 ? 2 : truncatedSubjects.size > 0 ? 3 : 0);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof UpdaterError ? error.code : 'E_UNEXPECTED';
  const remedy = error instanceof UpdaterError ? error.remedy : undefined;
  report.errors.push({ code, message, remedy });
  log('ERROR', `[${code}] ${message}`);
  if (remedy !== undefined) log('ERROR', `修复建议：${remedy}`);
  if (VERBOSE && error instanceof Error && error.stack !== undefined) log('ERROR', error.stack);
  writeReport();
  console.error(`\n[fenbi-update] 失败 [${code}] ${message}`);
  if (remedy !== undefined) console.error(`修复建议：${remedy}`);
  console.error(`完整日志：${LOG_FILE}`);
  console.error(`报告：${REPORT_FILE}`);
  process.exit(1);
}
