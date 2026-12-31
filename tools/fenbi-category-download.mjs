#!/usr/bin/env node
/**
 * tools/fenbi-category-download.mjs — 按粉笔筛选分类完整下载 JSON（含模拟题标签）。
 *
 * 前置：tools/fenbi-category-enumerate.mjs 已生成 .cache/fenbi-category/papers-<subject>.json。
 * 队列：每套卷只下载一次，落到主分类目录；下载完成后把同一份 JSON 硬链接到该卷所属的
 *       其它分类目录，并镜像到「题库答案及解析」，保持粉笔源文件格式。
 *
 * 流程：本地回传服务 → UIA 复用用户 Edge 的粉笔标签注入爬虫 → 轮询进度 → 失败自动重试
 *       → 镜像分类/答案 → 输出每个分类的套数与题数报告。
 *
 * 用法：
 *   node tools/fenbi-category-download.mjs --subject xingce
 *   node tools/fenbi-category-download.mjs --subject shenlun
 *   node tools/fenbi-category-download.mjs --subject xingce --skip-crawl   (只镜像/统计)
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(REPO, 'gongkao-app');
const CACHE = join(REPO, '.cache', 'fenbi-category');
const LIBRARY = join(APP, '历年试卷', '题库');
const ANSWERS = join(APP, '历年试卷', '题库答案及解析');
const SERVER = join(REPO, 'tools', 'shenlun-capture-server.mjs');
const CRAWLER = join(REPO, 'tools', 'fenbi-category-crawler.js');
const INJECT = join(REPO, 'tools', 'uia-fenbi-inject.ps1');

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const SUBJECT = arg('subject', 'xingce');
if (!['xingce', 'shenlun'].includes(SUBJECT)) {
  console.error('--subject 只能是 xingce / shenlun');
  process.exit(2);
}
const PORT = Number(arg('port', '8788'));
const MAX_ROUNDS = Number(arg('rounds', '8'));
const ROUND_HOURS = Number(arg('hours-per-round', '4'));
const STALL_MINUTES = Number(arg('stall-minutes', '12'));
const SKIP_CRAWL = argv.includes('--skip-crawl');
const SUBJECT_DIR = SUBJECT === 'xingce' ? '行测' : '申论';
const QUEUE_FILE = join(CACHE, `queue-${SUBJECT}.json`);
const SUMMARY_FILE = join(CACHE, `summary-${SUBJECT}.json`);
const CAPTURE_LOG = join(CACHE, `capture-${SUBJECT}.log`);
const INJECT_FILE = join(CACHE, `inject-${SUBJECT}.json`);
const REPORT_FILE = join(CACHE, `report-${SUBJECT}.json`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeSegment = (value) =>
  String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 90);
const yearOf = (paper) => (Number.isFinite(paper.year) && paper.year > 1900 ? paper.year : 0);

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

function buildQueue() {
  const papers = readJson(join(CACHE, `papers-${SUBJECT}.json`));
  const labels = readJson(join(CACHE, `labels-${SUBJECT}.json`));
  const order = new Map(labels.map((row, index) => [row.label.name, index]));
  const queue = papers.map((paper) => {
    const categories = Array.isArray(paper.categories) ? paper.categories : [];
    const primary = categories.find((name) => name !== '推荐') ?? '推荐';
    return {
      paperId: paper.paperId,
      subject: SUBJECT,
      source: safeSegment(paper.name),
      folder: `${SUBJECT_DIR}/${primary}/${yearOf(paper)}`,
      categories,
      primary,
      year: yearOf(paper),
      name: paper.name
    };
  });
  queue.sort((a, b) => {
    const ai = order.get(a.primary) ?? 999;
    const bi = order.get(b.primary) ?? 999;
    if (ai !== bi) return ai - bi;
    if (a.year !== b.year) return a.year - b.year;
    return a.paperId - b.paperId;
  });
  writeFileSync(QUEUE_FILE, JSON.stringify(queue, null, 1), 'utf8');
  console.log(`[queue] ${SUBJECT} ${queue.length} 套 -> ${QUEUE_FILE}`);
  const counts = {};
  for (const paper of papers) for (const category of paper.categories) counts[category] = (counts[category] ?? 0) + 1;
  console.log(`[queue] 分类：${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  return { queue, papers, labels, counts };
}

function fileOf(entry, category) {
  return join(LIBRARY, SUBJECT_DIR, category, String(entry.year), `${entry.source}-${entry.paperId}.json`);
}

async function fetchJson(url, timeout = 5000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function pendingCount(queue) {
  let n = 0;
  for (const entry of queue) {
    if (!existsSync(fileOf(entry, entry.primary))) n += 1;
  }
  return n;
}

function startServer() {
  try {
    rmSync(SUMMARY_FILE, { force: true });
  } catch {
    /* ignore */
  }
  const child = spawn(
    process.execPath,
    [
      SERVER,
      '--port',
      String(PORT),
      '--queue',
      QUEUE_FILE,
      '--root',
      LIBRARY,
      '--json-only',
      '--crawler',
      CRAWLER,
      '--log',
      CAPTURE_LOG,
      '--summary',
      SUMMARY_FILE
    ],
    { cwd: REPO, detached: true, stdio: 'ignore', windowsHide: true }
  );
  child.unref();
  return child.pid;
}

function stopServer(pid) {
  if (!pid) return;
  try {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' });
  } catch {
    /* ignore */
  }
}

function inject() {
  try {
    rmSync(INJECT_FILE, { force: true });
  } catch {
    /* ignore */
  }
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INJECT, '-Port', String(PORT), '-Out', INJECT_FILE],
    { encoding: 'utf8', timeout: 120_000, windowsHide: true }
  );
  let data = null;
  if (existsSync(INJECT_FILE)) {
    try {
      data = readJson(INJECT_FILE);
    } catch {
      data = null;
    }
  }
  if (data === null) {
    console.warn(`[inject] 无结构化结果；exit=${res.status} stderr=${(res.stderr ?? '').slice(0, 300)}`);
    return null;
  }
  console.log(`[inject] ok=${data.ok} committed=${data.committed} tab=${data.tab ?? ''}`);
  return data;
}

async function waitForServer() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const ping = await fetch(`http://127.0.0.1:${PORT}/ping`, { signal: AbortSignal.timeout(1200) });
      if (ping.ok) return true;
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  return false;
}

async function crawlOnce(queue, round) {
  const pid = startServer();
  try {
    if (!(await waitForServer())) throw new Error('本地回传服务未就绪（8788）');
    const pending = await fetchJson(`http://127.0.0.1:${PORT}/pending.json`, 10000);
    if (pending.length === 0) {
      console.log('[crawl] 没有待下载试卷');
      return { done: 0, ok: 0, failed: [], empty: true };
    }
    console.log(`[crawl] 第 ${round} 轮：待下载 ${pending.length} 套`);
    const injected = inject();
    if (injected === null || injected.committed !== true) {
      throw new Error(`注入失败：${injected?.error ?? 'unknown'}`);
    }
    const deadline = Date.now() + ROUND_HOURS * 3600_000;
    const stallMs = STALL_MINUTES * 60_000;
    let lastDone = -1;
    let lastChange = Date.now();
    let lastProgressAt = 0;
    while (Date.now() < deadline) {
      await sleep(2500);
      let progress = null;
      try {
        progress = await fetchJson(`http://127.0.0.1:${PORT}/progress`, 5000);
      } catch {
        /* server hiccup */
      }
      if (progress !== null) {
        if (progress.json !== lastDone) {
          lastDone = progress.json;
          lastChange = Date.now();
          if (Date.now() - lastProgressAt > 15000) {
            lastProgressAt = Date.now();
            console.log(`[progress] ${SUBJECT} JSON ${progress.json}/${progress.total}`);
          }
        }
        if (progress.json >= progress.total) {
          // 等 summary 落盘（最多 20 秒）
          for (let i = 0; i < 20; i += 1) {
            if (existsSync(SUMMARY_FILE) && statSync(SUMMARY_FILE).size > 0) break;
            await sleep(1000);
          }
        }
      }
      if (existsSync(SUMMARY_FILE) && statSync(SUMMARY_FILE).size > 0) {
        try {
          const summary = readJson(SUMMARY_FILE);
          console.log(`[crawl] summary done=${summary.done} ok=${summary.ok} failed=${summary.failed?.length ?? 0}`);
          return summary;
        } catch {
          /* summary 正在写入 */
        }
      }
      if (Date.now() - lastChange > stallMs) {
        console.warn(`[crawl] ${STALL_MINUTES} 分钟无进度，重新注入续跑`);
        const again = inject();
        if (again === null || again.committed !== true) console.warn('[crawl] 重新注入失败，继续等待');
        lastChange = Date.now();
      }
    }
    console.warn('[crawl] 本轮超时，准备下一轮');
    return { done: 0, ok: 0, failed: [], timeout: true };
  } finally {
    stopServer(pid);
    await sleep(800);
  }
}

function linkOrCopy(src, dst) {
  if (existsSync(dst)) return;
  mkdirSync(dirname(dst), { recursive: true });
  try {
    linkSync(src, dst);
  } catch {
    copyFileSync(src, dst);
  }
}

function mirrorAndReport(queue, papers, labels, counts) {
  const downloaded = new Map();
  for (const entry of queue) {
    const src = fileOf(entry, entry.primary);
    if (!existsSync(src)) continue;
    let questions = 0;
    try {
      const parsed = readJson(src);
      questions = Array.isArray(parsed?.solutions?.solutions) ? parsed.solutions.solutions.length : 0;
    } catch {
      continue;
    }
    downloaded.set(entry.paperId, { entry, src, questions });
  }
  console.log(`[mirror] 已下载 ${downloaded.size}/${queue.length} 套，开始镜像分类与答案目录`);

  let linked = 0;
  for (const { entry, src } of downloaded.values()) {
    for (const category of entry.categories) {
      const target = fileOf(entry, category);
      if (target !== src) {
        const before = existsSync(target);
        linkOrCopy(src, target);
        if (!before) linked += 1;
      }
      const answer = join(
        ANSWERS,
        SUBJECT_DIR,
        category,
        String(entry.year),
        `${entry.source}-${entry.paperId}.json`
      );
      const beforeAnswer = existsSync(answer);
      linkOrCopy(src, answer);
      if (!beforeAnswer) linked += 1;
    }
  }
  console.log(`[mirror] 新建硬链接/副本 ${linked} 个`);

  // 统计每个分类目录里的 JSON（不含 catalog），并汇总题数
  const byCategory = new Map();
  for (const row of labels) {
    const category = row.label.name;
    const dir = join(LIBRARY, SUBJECT_DIR, category);
    let files = 0;
    let questions = 0;
    const missing = [];
    if (existsSync(dir)) {
      for (const yearEntry of readdirSync(dir, { withFileTypes: true })) {
        if (!yearEntry.isDirectory()) continue;
        const yearDir = join(dir, yearEntry.name);
        for (const file of readdirSync(yearDir, { withFileTypes: true })) {
          if (!file.isFile() || !file.name.endsWith('.json')) continue;
          files += 1;
          const match = /-(\d+)\.json$/.exec(file.name);
          const id = match ? Number(match[1]) : null;
          const hit = id === null ? undefined : downloaded.get(id);
          if (hit) questions += hit.questions;
        }
      }
    }
    for (const paper of papers) {
      if (!paper.categories.includes(category)) continue;
      if (!downloaded.has(paper.paperId)) missing.push(paper.paperId);
    }
    byCategory.set(category, {
      category,
      apiPapers: counts[category] ?? 0,
      downloadedPapers: files,
      questionCount: questions,
      missing
    });
  }

  const report = {
    subject: SUBJECT,
    generatedAt: new Date().toISOString(),
    expectedUnique: queue.length,
    downloadedUnique: downloaded.size,
    categories: [...byCategory.values()],
    missingTotal: [...byCategory.values()].reduce((sum, row) => sum + row.missing.length, 0)
  };
  writeFileSync(REPORT_FILE, JSON.stringify(report, null, 1), 'utf8');
  console.log('\n=== 分类统计 ===');
  for (const row of report.categories) {
    console.log(
      `${row.category}\t应有 ${row.apiPapers}\t目录 ${row.downloadedPapers}\t题目 ${row.questionCount}${
        row.missing.length > 0 ? `\t缺 ${row.missing.length}` : ''
      }`
    );
  }
  console.log(`总计：${report.downloadedUnique}/${report.expectedUnique} 套；缺 ${report.missingTotal} 个分类-卷实例`);
  console.log(`报告：${REPORT_FILE}`);
}

async function main() {
  mkdirSync(CACHE, { recursive: true });
  const { queue, papers, labels, counts } = buildQueue();
  let remainingAfterCrawl = 0;
  if (!SKIP_CRAWL) {
    for (let round = 1; round <= MAX_ROUNDS; round += 1) {
      if (pendingCount(queue) === 0) break;
      try {
        const summary = await crawlOnce(queue, round);
        if (summary?.loginRequired) {
          console.error('[crawl] 粉笔登录态失效：请在 Edge 的粉笔标签页重新登录后重跑。');
          process.exit(3);
        }
      } catch (error) {
        console.error(`[crawl] 第 ${round} 轮失败：${error instanceof Error ? error.message : String(error)}`);
      }
      if (pendingCount(queue) === 0) break;
      console.log(`[crawl] 剩余 ${pendingCount(queue)} 套，20 秒后重试…`);
      await sleep(20_000);
    }
    remainingAfterCrawl = pendingCount(queue);
    if (remainingAfterCrawl > 0) console.warn(`[crawl] 仍有 ${remainingAfterCrawl} 套未下载，将在报告中列出`);
  }
  mirrorAndReport(queue, papers, labels, counts);
  // V-7：没下完不能 exit 0（旧实现只 warn，被脚本链当成成功）
  if (remainingAfterCrawl > 0) {
    console.error(`[crawl] 下载不完整：仍有 ${remainingAfterCrawl} 套未下载（MAX_ROUNDS=${MAX_ROUNDS}）`);
    process.exit(4);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});