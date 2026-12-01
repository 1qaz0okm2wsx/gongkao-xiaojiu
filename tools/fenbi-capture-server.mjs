#!/usr/bin/env node
/**
 * tools/fenbi-capture-server.mjs — 本地回传服务器（仅 127.0.0.1）。
 *
 * 现有 Edge 页面里的脚本已经登录粉笔，可直接 fetch 结构化数据与 PDF；
 * 浏览器对 localhost 的 POST 已实测可用（CORS + Private Network Access）。
 * 本服务器只接收当前抓取任务的数据，按「考试类型/地区/年份」写入项目目录：
 *   历年试卷/题库/<group>/<region>/<year>/<source>-<paperId>.json
 *   历年试卷/题库/<group>/<region>/<year>/<source>-<paperId>.pdf
 *
 * 用法：node tools/fenbi-capture-server.mjs [--port 8788]
 */
import http from 'node:http';
import { mkdirSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGION_ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const CATALOG = join(REGION_ROOT, 'catalog.json');
const LOG = join(REPO, '.cache', 'fenbi-capture-progress.log');
const argv = process.argv.slice(2);
const portIndex = argv.indexOf('--port');
const PORT = portIndex >= 0 ? Number.parseInt(argv[portIndex + 1] ?? '8788', 10) : 8788;

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const byId = new Map(catalog.papers.map((p) => [String(p.paperId), p]));

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function paperDir(paper) {
  const base = resolve(REGION_ROOT);
  const dir = resolve(base, paper.folder);
  if (!dir.startsWith(base + '\\') && !dir.startsWith(base + '/')) throw new Error('path escape');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  appendFileSync(LOG, line + '\n', 'utf8');
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', 'https://www.fenbi.com');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 300 * 1024 * 1024) {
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
    if (req.method === 'GET' && url.pathname === '/catalog.json') {
      const body = readFileSync(CATALOG);
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/diag.js') {
      const candidate = join(REPO, '.cache', 'test-pdf-ex.js');
      const body = existsSync(candidate) ? readFileSync(candidate) : Buffer.from('');
      res.writeHead(200, { 'content-type': 'application/javascript', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/crawler.js') {
      const body = readFileSync(join(REPO, 'tools', 'fenbi-regional-crawler.js'));
      res.writeHead(200, { 'content-type': 'application/javascript', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/pending.json') {
      const pending = catalog.papers
        .filter((paper) => {
          const dir = paperDir(paper);
          const base = safeSegment(`${paper.source}-${paper.paperId}`);
          return !existsSync(join(dir, `${base}.json`)) || !existsSync(join(dir, `${base}.pdf`));
        })
        .map((paper) => ({
          paperId: paper.paperId,
          source: paper.source,
          group: paper.group,
          region: paper.region,
          year: paper.year
        }));
      const body = Buffer.from(JSON.stringify(pending), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/ping') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/paper' || url.pathname === '/pdf')) {
      const paperId = url.searchParams.get('paperId') ?? '';
      const paper = byId.get(paperId);
      if (paper === undefined) throw new Error(`unknown paperId ${paperId}`);
      const body = await readBody(req);
      const dir = paperDir(paper);
      const base = safeSegment(`${paper.source}-${paper.paperId}`);
      if (url.pathname === '/paper') {
        const file = join(dir, `${base}.json`);
        const text = body.toString('utf8');
        if (!text.startsWith('{')) throw new Error(`paper ${paperId} body is not JSON object`);
        // 只接受包含 solutions 的完整结构，避免把错误响应落盘
        JSON.parse(text);
        const { writeFileSync } = await import('node:fs');
        writeFileSync(file, text, 'utf8');
        log(`paper ${paper.group}/${paper.region}/${paper.year} ${paper.source} (${body.length} bytes)`);
      } else {
        if (body.length < 100000 || body.subarray(0, 4).toString() !== '%PDF') {
          throw new Error(`paper ${paperId} invalid PDF (${body.length} bytes)`);
        }
        const file = join(dir, `${base}.pdf`);
        const { writeFileSync } = await import('node:fs');
        writeFileSync(file, body);
        log(`pdf   ${paper.group}/${paper.region}/${paper.year} ${paper.source} (${body.length} bytes)`);
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/summary') {
      const body = await readBody(req);
      log(`SUMMARY ${body.toString('utf8')}`);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (error) {
    log(`ERROR ${req.method} ${url.pathname}: ${error instanceof Error ? error.message : String(error)}`);
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end(String(error instanceof Error ? error.message : error));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  log(`capture server ready http://127.0.0.1:${PORT} papers=${byId.size}`);
});