// Zero-dependency CDP screenshot helper (Node >= 22, built-in WebSocket/fetch).
// Usage: node cdp-shot.mjs <port> <outDir> <prefix> <route[#hash]> [more routes...]
// Optional tokens between routes: wait=<ms> (default 1200ms per route), scroll=<y>
// Connects to the first page target of an Electron app started with --remote-debugging-port=<port>.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [, , portArg, outDir, prefix, ...rest] = process.argv;
if (!portArg || !outDir || !prefix || rest.length === 0) {
  console.error('usage: node cdp-shot.mjs <port> <outDir> <prefix> <route> [wait=<ms>] [scroll=<y>] [route ...]');
  process.exit(1);
}
const port = Number(portArg);
mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listTargets() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
      if (page) return page;
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  throw new Error('no page target found');
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        }
      }
    });
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }
  close() {
    this.ws.close();
  }
}

const target = await listTargets();
console.log('target:', target.url);
const cdp = new Cdp(target.webSocketDebuggerUrl);
await cdp.open();
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
// 窗口被遮挡/最小化时 Chromium 会暂停绘制，截图会一直等帧：先把窗口拉到前台
await cdp.send('Page.bringToFront').catch((e) => console.warn('bringToFront failed:', e.message));

const base = target.url.split('#')[0];
let i = 0;
let n = 0;
let waitMs = 1200;
while (i < rest.length) {
  const token = rest[i];
  i += 1;
  if (token.startsWith('wait=')) {
    waitMs = Number(token.slice(5));
    continue;
  }
  if (token.startsWith('scroll=')) {
    await cdp.send('Runtime.evaluate', { expression: `window.scrollTo(0, ${Number(token.slice(7))})` });
    await sleep(300);
    continue;
  }
  const url = token.startsWith('http') || token.startsWith('file:') ? token : `${base}#${token}`;
  await cdp.send('Page.navigate', { url });
  await sleep(waitMs);
  waitMs = 1200;
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 20000).catch(async (e) => {
    console.warn('capture failed, retry once:', e.message);
    await cdp.send('Page.bringToFront').catch(() => undefined);
    await sleep(800);
    return cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 20000);
  });
  n += 1;
  const name = `${prefix}-${String(n).padStart(2, '0')}-${token.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'root'}.png`;
  writeFileSync(join(outDir, name), Buffer.from(shot.data, 'base64'));
  console.log(`saved ${name}`);
}
cdp.close();
process.exit(0);
