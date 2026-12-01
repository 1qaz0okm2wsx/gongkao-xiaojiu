#!/usr/bin/env node
/**
 * tools/shenlun-capture-server.mjs — 申论抓取回传服务器（仅 127.0.0.1）。
 *
 * 由用户已登录的粉笔页面内脚本 fetch 结构化数据，POST 回本机落盘：
 *   历年试卷/题库/申论/<group>/<region>/<year>/<source>-<paperId>.json   （info + solutions 源文件）
 *   历年试卷/题库/申论/<group>/<region>/<year>/<source>-<paperId>.pdf    （原卷）
 * 队列来自 .cache/shenlun-queue.json，由 fenbi-shenlun-plan.mjs 生成。
 *
 * 用法：node tools/shenlun-capture-server.mjs [--port 8788] [--queue <file>] [--root <dir>]
 */
import http from 'node:http';
import { mkdirSync, readFileSync, existsSync, appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const PORT = Number.parseInt(arg('port', '8788'), 10);
/** --json-only：只抓 JSON 源文件，原卷 PDF 稍后由本地 JSON 渲染（粉笔 PDF 接口有频率限制）。 */
const JSON_ONLY = argv.includes('--json-only');
/** --force：忽略本地已有 JSON，全部按队列重新抓取（覆盖写）。 */
const FORCE = argv.includes('--force');
const QUEUE = resolve(arg('queue', join(REPO, '.cache', 'shenlun-queue.json')));
const ROOT = resolve(arg('root', join(REPO, 'gongkao-app', '历年试卷', '题库', '申论')));
const LOG = resolve(arg('log', join(REPO, '.cache', 'shenlun-capture-progress.log')));
const SUMMARY = resolve(arg('summary', join(REPO, '.cache', 'shenlun-crawl-summary.json')));
/** 页面注入的抓取脚本（申论/行测 2027 共用本回传服务器）。 */
const CRAWLER = resolve(arg('crawler', join(REPO, 'tools', 'fenbi-shenlun-crawler.js')));

const queue = JSON.parse(readFileSync(QUEUE, 'utf8').replace(/^﻿/, ''));
const entries = Array.isArray(queue) ? queue : queue.papers;
const byId = new Map(entries.map((p) => [String(p.paperId), p]));

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function paperDir(paper) {
  const folder = paper.folder ?? join(paper.group ?? '未分组', paper.region ?? '未分组', String(paper.year ?? '未知'));
  const dir = resolve(ROOT, folder);
  if (!dir.startsWith(ROOT + '\\') && !dir.startsWith(ROOT + '/')) throw new Error('path escape');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function baseName(paper) {
  return safeSegment(`${paper.source}-${paper.paperId}`);
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  try {
    appendFileSync(LOG, line + '\n', 'utf8');
  } catch {
    /* log 失败不影响抓取 */
  }
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', 'https://www.fenbi.com');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function readBody(req, limit = 300 * 1024 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === 'GET' && url.pathname === '/ping') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/crawler.js') {
      const body = readFileSync(CRAWLER);
      res.writeHead(200, { 'content-type': 'application/javascript', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/pending.json') {
      const pending = entries
        .filter((paper) => {
          if (FORCE) return true;
          const dir = paperDir(paper);
          const base = baseName(paper);
          if (JSON_ONLY) return !existsSync(join(dir, `${base}.json`));
          return !existsSync(join(dir, `${base}.json`)) || !existsSync(join(dir, `${base}.pdf`));
        })
        .map((paper) => {
          const dir = paperDir(paper);
          const base = baseName(paper);
          return {
            paperId: paper.paperId,
            source: paper.source,
            subject: paper.subject ?? 'shenlun',
            hasJson: existsSync(join(dir, `${base}.json`)),
            hasPdf: existsSync(join(dir, `${base}.pdf`))
          };
        });
      const body = Buffer.from(JSON.stringify(pending), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/paper' || url.pathname === '/pdf')) {
      const paperId = url.searchParams.get('paperId') ?? '';
      const paper = byId.get(paperId);
      if (paper === undefined) throw new Error(`unknown paperId ${paperId}`);
      const body = await readBody(req);
      const dir = paperDir(paper);
      const base = baseName(paper);
      if (url.pathname === '/paper') {
        const file = join(dir, `${base}.json`);
        const text = body.toString('utf8');
        if (!text.startsWith('{')) throw new Error(`paper ${paperId} body is not a JSON object`);
        const parsed = JSON.parse(text);
        if (!parsed || !parsed.solutions || !Array.isArray(parsed.solutions.solutions)) {
          throw new Error(`paper ${paperId} missing solutions.solutions`);
        }
        writeFileSync(file, text, 'utf8');
        log(`paper ${paper.source} ${paperId} (${body.length} bytes, ${parsed.solutions.solutions.length} questions)`);
      } else {
        const file = join(dir, `${base}.pdf`);
        if (body.subarray(0, 5).toString() !== '%PDF-') throw new Error(`paper ${paperId} body is not a PDF`);
        writeFileSync(file, body);
        log(`pdf   ${paper.source} ${paperId} (${body.length} bytes)`);
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/summary') {
      const body = await readBody(req, 5 * 1024 * 1024);
      writeFileSync(SUMMARY, body.toString('utf8'));
      log(`summary ${body.toString('utf8').slice(0, 2000)}`);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/log') {
      const body = await readBody(req, 5 * 1024 * 1024);
      log(`page ${body.toString('utf8').slice(0, 4000)}`);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      const body = Buffer.from(
        JSON.stringify({
          ok: true,
          total: entries.length,
          root: ROOT,
          queue: QUEUE,
          subjects: [...new Set(entries.map((p) => p.subject ?? 'shenlun'))]
        }),
        'utf8'
      );
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/progress') {
      let json = 0;
      let pdf = 0;
      for (const paper of entries) {
        const dir = paperDir(paper);
        const base = baseName(paper);
        if (existsSync(join(dir, `${base}.json`))) json += 1;
        if (existsSync(join(dir, `${base}.pdf`))) pdf += 1;
      }
      const body = Buffer.from(JSON.stringify({ total: entries.length, json, pdf }), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  } catch (error) {
    log(`ERROR ${req.method} ${url.pathname}: ${error instanceof Error ? error.message : String(error)}`);
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(error instanceof Error ? error.message : String(error));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  log(`[shenlun-capture] listening on 127.0.0.1:${PORT}, ${entries.length} papers, root=${ROOT}`);
});
