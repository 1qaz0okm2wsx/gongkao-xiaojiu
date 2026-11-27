/**
 * tools/verify-highlight.mjs — 验证申论材料高亮真的渲染（行为断言，不只是截图）。
 *
 * 背景：材料高亮曾有一个隐蔽缺陷——保存时写入 `{highlights:[...]}`，而读取时按「裸数组」
 * 校验，导致高亮保存后**永远读不出来**（功能实际从未生效）。这个工具把「能读出并渲染 <mark>」
 * 固化成回归断言。
 */
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// 基于脚本自身位置推导路径（可从项目根或 gongkao-app 目录启动）
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const WEB = join(REPO_ROOT, 'gongkao-app', 'out', 'renderer');
const OUT = join(REPO_ROOT, 'tools', 'shots', 'ui');
mkdirSync(OUT, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
  const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^([/\\])+/, '');
  const file = join(WEB, rel);
  if (!file.startsWith(WEB) || !existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(9127, '127.0.0.1', r));

// 复用 preview-ui.mjs 的 mock（保持单一数据源）
const previewSrc = readFileSync(join(__dirname, 'preview-ui.mjs'), 'utf-8');
const mockMatch = previewSrc.match(/const MOCK = `([\s\S]*?)`;\n/);
if (mockMatch === null) throw new Error('无法从 preview-ui.mjs 提取 MOCK');
const MOCK = mockMatch[1];

const requireApp = createRequire(join(REPO_ROOT, 'gongkao-app', 'package.json'));
const { chromium } = requireApp('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
await page.addInitScript(MOCK);

const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto('http://127.0.0.1:9127/index.html#/essay/eq1', { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

const info = await page.evaluate(() => {
  const marks = [...document.querySelectorAll('mark')];
  const pane = document.querySelector('.material-highlight');
  return {
    markCount: marks.length,
    markTexts: marks.map((m) => m.textContent ?? ''),
    hasMaterialHeading: document.body.innerText.includes('给定材料'),
    materialText: pane?.textContent ?? ''
  };
});

console.log(`[highlight] <mark> count = ${info.markCount}`);
console.log(`[highlight] marked texts = ${JSON.stringify(info.markTexts)}`);
console.log(`[highlight] material heading rendered = ${info.hasMaterialHeading}`);

const ok = info.markCount > 0 && info.hasMaterialHeading;
await page.screenshot({ path: join(OUT, 'essay-highlight.png') });
console.log(`[highlight] screenshot -> ${join(OUT, 'essay-highlight.png')}`);
if (errors.length > 0) console.log(`[highlight] page errors: ${errors.join(' | ')}`);

await browser.close();
server.close();
console.log(ok ? '[highlight] PASS' : '[highlight] FAIL: 高亮未渲染');
process.exit(ok ? 0 : 1);
