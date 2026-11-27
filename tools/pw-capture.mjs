/**
 * tools/pw-capture.mjs — 用本机 Edge（Playwright，headless）抓取粉笔网页版界面结构。
 *
 * 用途：对标粉笔 UI 时取真实 DOM/配色/布局参数。只在公开页面抓取，不触碰用户的浏览器窗口，
 * 也不读取用户 Edge 配置（独立临时 profile），因此不会影响用户已登录的会话。
 *
 * 用法：node tools/pw-capture.mjs <url> <outPrefix> [waitMs]
 *   node tools/pw-capture.mjs https://www.fenbi.com/spa/tiku/guide/catalog tools/shots/fenbi-catalog 6000
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireApp = createRequire(join(resolve(__dirname, '..'), 'gongkao-app', 'package.json'));
const { chromium } = requireApp('playwright-core');

const url = process.argv[2];
const outPrefix = process.argv[3] ?? 'tools/shots/capture';
const waitMs = Number(process.argv[4] ?? 6000);
if (!url) {
  console.error('usage: node tools/pw-capture.mjs <url> <outPrefix> [waitMs]');
  process.exit(1);
}

mkdirSync(dirname(resolve(outPrefix)), { recursive: true });

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
await page.waitForTimeout(waitMs);

await page.screenshot({ path: `${outPrefix}-full.png`, fullPage: true });
await page.screenshot({ path: `${outPrefix}-viewport.png` });

// 导出结构化采集结果：标题层级、可点击块、主要容器样式
const info = await page.evaluate(() => {
  const css = (el) => {
    const s = getComputedStyle(el);
    return {
      color: s.color,
      background: s.backgroundColor,
      border: s.borderColor,
      radius: s.borderRadius,
      font: `${s.fontSize}/${s.lineHeight} ${s.fontWeight}`,
      padding: s.padding
    };
  };
  const pick = (sel, limit) =>
    [...document.querySelectorAll(sel)]
      .slice(0, limit)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        cls: (el.className ?? '').toString().slice(0, 120),
        text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
        box: ((r) => ({ w: Math.round(r.width), h: Math.round(r.height) }))(el.getBoundingClientRect()),
        style: css(el)
      }));
  return {
    title: document.title,
    url: location.href,
    bodyBg: getComputedStyle(document.body).backgroundColor,
    headings: pick('h1,h2,h3', 25),
    buttons: pick('button,[role=button]', 30),
    cards: pick('[class*=card],[class*=Card],[class*=item],[class*=Item]', 30)
  };
});

const fs = await import('node:fs');
fs.writeFileSync(`${outPrefix}-info.json`, JSON.stringify(info, null, 2), 'utf8');
console.log(`[pw] saved ${outPrefix}-full.png / -viewport.png / -info.json`);
console.log(`[pw] title=${info.title}`);
await browser.close();
