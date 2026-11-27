/**
 * tools/verify-splitter.mjs — 验证做题页「材料/题目」可拖拽分隔条真的生效。
 *
 * 复用 preview-ui.mjs 的静态服务 + mock 注入思路，但只聚焦一件事：
 * 拖动分隔条后，材料面板宽度必须变化；双击必须复位到 42%。
 */
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const ROOT = join(REPO_ROOT, 'gongkao-app');
const WEB = join(ROOT, 'out', 'renderer');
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
await new Promise((r) => server.listen(9124, '127.0.0.1', r));

// 从 preview-ui.mjs 复用 mock（避免两份维护）：抽取 MOCK 模板字符串
const previewSrc = readFileSync(join(__dirname, 'preview-ui.mjs'), 'utf-8');
const mockMatch = previewSrc.match(/const MOCK = `([\s\S]*?)`;\n/);
if (mockMatch === null) throw new Error('无法从 preview-ui.mjs 提取 MOCK');
const MOCK = mockMatch[1];

const requireApp = createRequire(join(ROOT, 'package.json'));
const { chromium } = requireApp('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
// addInitScript 传字符串时按「函数体」执行，MOCK 是 IIFE 表达式，需要显式求值
await page.addInitScript(`${MOCK}\n;`);
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

await page.goto('http://127.0.0.1:9124/index.html#/practice/s9', { waitUntil: 'networkidle' });
await page.waitForTimeout(1800);
// 设置是多步异步加载（App 启动 → settingsStore.load → invoke），
// 直接深链进入做题页时可能尚未应用 viewMode。显式等到材料面板出现（最多 8s）。
try {
  await page.waitForSelector('[role="separator"]', { timeout: 8000 });
} catch {
  // 落到下面的诊断分支
}

const sep = page.locator('[role="separator"]');
const sepCount = await sep.count();
console.log(`[splitter] separator count = ${sepCount}`);
if (sepCount === 0) {
  // 诊断：看页面骨架是否存在、材料面板是否渲染、material 数据是否到位
  const diag = await page.evaluate(async () => {
    const bodyText = document.body.innerText.slice(0, 200);
    const separators = document.querySelectorAll('[role="separator"]').length;
    // 直接问 mock 要一次，确认注入成功
    const settingsRaw = await window.api.invoke('settings:get', { key: 'appearance' });
    const sessionRaw = await window.api.invoke('session:get', { id: 's9' });
    return {
      separators,
      settingsRaw,
      firstQMaterial: sessionRaw?.questions?.[0]?.material ?? null,
      firstQGroupId: sessionRaw?.questions?.[0]?.groupId ?? null,
      bodyText
    };
  });
  console.log('[splitter] diag:', JSON.stringify(diag, null, 2));
  await page.screenshot({ path: join(OUT, 'splitter-diag.png') });
  console.log('[splitter] FAIL: 分隔条不存在（材料面板可能未渲染）');
  await browser.close();
  server.close();
  process.exit(1);
}

/** 读材料面板宽度百分比 */
async function materialWidthPct() {
  return page.evaluate(() => {
    const s = document.querySelector('[role="separator"]');
    if (s === null) return null;
    const parent = s.parentElement;
    const prev = s.previousElementSibling;
    if (parent === null || prev === null) return null;
    const pw = parent.getBoundingClientRect().width;
    const ew = prev.getBoundingClientRect().width;
    return pw > 0 ? (ew / pw) * 100 : null;
  });
}

const initial = await materialWidthPct();
console.log(`[splitter] initial material width = ${initial?.toFixed(1)}%`);

// 拖动分隔条：从当前位置向右拖 180px
const box = await sep.boundingBox();
if (box === null) throw new Error('separator 无 bounding box');
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.mouse.down();
await page.mouse.move(box.x + box.width / 2 + 180, box.y + box.height / 2, { steps: 12 });
await page.mouse.up();
await page.waitForTimeout(400);

const dragged = await materialWidthPct();
console.log(`[splitter] after drag +180px = ${dragged?.toFixed(1)}%`);
await page.screenshot({ path: join(OUT, 'practice-splitter-dragged.png') });

// 双击复位
await sep.dblclick();
await page.waitForTimeout(400);
const reset = await materialWidthPct();
console.log(`[splitter] after dblclick reset = ${reset?.toFixed(1)}%`);

const dragOk = initial !== null && dragged !== null && dragged > initial + 3;
const resetOk = reset !== null && Math.abs(reset - 42) < 1.5;
console.log(`[splitter] drag widened = ${dragOk}`);
console.log(`[splitter] dblclick reset to 42% = ${resetOk}`);
if (errors.length > 0) console.log(`[splitter] page errors: ${errors.join(' | ')}`);

await browser.close();
server.close();
process.exit(dragOk && resetOk ? 0 : 1);
