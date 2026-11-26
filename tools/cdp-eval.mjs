// Evaluate a JS expression inside the running Electron app (via CDP) and print the JSON result.
// Usage: node cdp-eval.mjs <port> <expression | @file-with-expression>
import { readFileSync } from 'node:fs';

const [, , portArg, exprArg] = process.argv;
if (!portArg || !exprArg) {
  console.error('usage: node cdp-eval.mjs <port> <expression | @file.js>');
  process.exit(1);
}
const port = Number(portArg);
const expression = exprArg.startsWith('@') ? readFileSync(exprArg.slice(1), 'utf8') : exprArg;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let page;
for (let i = 0; i < 40 && !page; i += 1) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  } catch {
    // not up yet
  }
  if (!page) await sleep(500);
}
if (!page) {
  console.error('no page target');
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', reject);
});
const id = 1;
const result = await new Promise((resolve) => {
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id === id) resolve(msg.result);
  });
  ws.send(
    JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true }
    })
  );
});
ws.close();
if (result.exceptionDetails) {
  console.error('EXCEPTION:', JSON.stringify(result.exceptionDetails, null, 2));
  process.exit(2);
}
console.log(JSON.stringify(result.result.value, null, 2));
