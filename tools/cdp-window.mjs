// Browser-level CDP helper: inspect/restore the app window state.
// Usage: node cdp-window.mjs <port> [show|state]
import { writeFileSync } from 'node:fs';

const [, , portArg, action = 'state'] = process.argv;
const port = Number(portArg);
const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
if (!page) {
  console.error('no page target');
  process.exit(1);
}
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', reject);
});
let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }
});
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });

const { windowId, bounds } = await send('Browser.getWindowForTarget', { targetId: page.id });
console.log(JSON.stringify({ windowId, bounds }));
if (action === 'show') {
  await send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await send('Browser.setWindowBounds', { windowId, bounds: { left: 0, top: 0, windowState: 'normal' } });
  const after = await send('Browser.getWindowBounds', { windowId });
  console.log('after:', JSON.stringify(after.bounds));
}
ws.close();
