/**
 * tools/pw-recon.mjs — 粉笔网页版可点击元素侦察（只读：列出可见可点元素与链接）。
 * 用法：node tools/pw-recon.mjs <url> [waitMs]
 */
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const requireApp = createRequire(join(resolve(__dirname, '..'), 'gongkao-app', 'package.json'));
const { chromium } = requireApp('playwright-core');

const url = process.argv[2];
const waitMs = Number(process.argv[3] ?? 6000);
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
await page.waitForTimeout(waitMs);

const items = await page.evaluate(() => {
  const out = [];
  const seen = new Set();
  const nodes = document.querySelectorAll('a, button, [role=button], [role=tab], [role=menuitem], li, span, div');
  nodes.forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 14 || r.bottom < 0 || r.top > 4000) return;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text.length === 0 || text.length > 60) return;
    const clickable =
      el.tagName === 'A' ||
      el.tagName === 'BUTTON' ||
      el.getAttribute('role') === 'button' ||
      el.getAttribute('role') === 'tab' ||
      el.getAttribute('role') === 'menuitem' ||
      getComputedStyle(el).cursor === 'pointer';
    if (!clickable) return;
    const key = `${text}|${Math.round(r.x)}|${Math.round(r.y)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      tag: el.tagName.toLowerCase(),
      text,
      cls: (el.className ?? '').toString().slice(0, 80),
      href: el.getAttribute('href'),
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.width),
      h: Math.round(r.height)
    });
  });
  return out;
});
console.log(JSON.stringify({ title: await page.title(), finalUrl: page.url(), items }, null, 1));
await browser.close();
