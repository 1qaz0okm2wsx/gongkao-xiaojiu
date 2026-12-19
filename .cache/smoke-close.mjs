import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve('gongkao-app', 'package.json'));
const { chromium } = require('playwright-core');

const port = process.env['SMOKE_PORT'] ?? '9341';
const endpoint = `http://127.0.0.1:${port}`;
const deadline = Date.now() + 120_000;
let browser = null;
while (browser === null) {
  try {
    browser = await chromium.connectOverCDP(endpoint);
  } catch {
    if (Date.now() > deadline) throw new Error('CDP 连接超时');
    await new Promise((r) => setTimeout(r, 500));
  }
}
const context = browser.contexts()[0];
const page = context.pages()[0];
await page.waitForTimeout(1500);
const state = await page.evaluate(() => ({
  hash: window.location.hash,
  home: document.body.innerText.includes('公考小究'),
  loading: document.body.innerText.includes('正在检查数据库')
}));
console.log(JSON.stringify(state));
await page.evaluate(() => window.close());
await new Promise((r) => setTimeout(r, 2500));
await browser.close().catch(() => undefined);