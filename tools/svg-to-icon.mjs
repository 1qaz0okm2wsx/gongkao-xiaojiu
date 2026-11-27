/**
 * tools/svg-to-icon.mjs — 把 build/icon-source.svg 渲染成应用图标位图。
 *
 * 为什么需要它：electron-builder 的 Windows 图标只接受 .png / .ico（不接受 svg）。
 * 用 Playwright（本机已随 Edge 环境就绪，无需新装依赖）把 SVG 以精确尺寸渲染，
 * 输出 512×512 RGBA PNG —— 这是 electron-builder 要求的最小尺寸与格式。
 *
 * 用法：node tools/svg-to-icon.mjs
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const BUILD = join(REPO, 'gongkao-app', 'build');
const OUT_PNG = join(BUILD, 'icon.png');

const svg = readFileSync(join(BUILD, 'icon-source.svg'), 'utf-8');
// 确保 SVG 带透明背景以外的原始尺寸；这里原样使用（512×512）
mkdirSync(BUILD, { recursive: true });

const requireApp = createRequire(join(REPO, 'gongkao-app', 'package.json'));
const { chromium } = requireApp('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({
  viewport: { width: 512, height: 512 },
  deviceScaleFactor: 1
});

// 透明底 + SVG 铺满 512×512
await page.setContent(
  `<!doctype html><html><head><meta charset="utf-8">
   <style>
     html,body{margin:0;padding:0;background:transparent;width:512px;height:512px;overflow:hidden}
     svg{display:block;width:512px;height:512px}
   </style></head>
   <body>${svg}</body></html>`,
  { waitUntil: 'load' }
);
await page.waitForTimeout(300); // 等字体/渐变就绪

const el = await page.$('svg');
if (el === null) throw new Error('SVG 未渲染');
const shot = await el.screenshot({ omitBackground: true, type: 'png' });
writeFileSync(OUT_PNG, shot);
console.log(`[icon] ${OUT_PNG} (${shot.length} bytes)`);

// 同时输出常用小尺寸（供快捷方式/favicon 等场景复用）。
// 注意：不能用「改 viewport + 改 svg 宽高」的方式——那样 SVG 内部坐标不变、元素会溢出裁剪。
// 正确做法：保持 512 画布，用 CSS transform 缩放整个 SVG，再按目标尺寸截图。
for (const size of [256, 128, 64, 48, 32, 16]) {
  const scale = size / 512;
  const page2 = await browser.newPage({
    viewport: { width: size, height: size },
    deviceScaleFactor: 1
  });
  await page2.setContent(
    `<!doctype html><html><head><meta charset="utf-8">
     <style>
       html,body{margin:0;padding:0;background:transparent;width:${size}px;height:${size}px;overflow:hidden}
       .wrap{width:${size}px;height:${size}px;transform:scale(${scale});transform-origin:top left}
       svg{display:block;width:512px;height:512px}
     </style></head>
     <body><div class="wrap">${svg}</div></body></html>`,
    { waitUntil: 'load' }
  );
  await page2.waitForTimeout(200);
  const small = await page2.screenshot({ omitBackground: true, type: 'png' });
  const p = join(BUILD, `icon-${size}.png`);
  writeFileSync(p, small);
  console.log(`[icon] ${p} (${small.length} bytes)`);
  await page2.close();
}

await browser.close();
console.log('[icon] done');
