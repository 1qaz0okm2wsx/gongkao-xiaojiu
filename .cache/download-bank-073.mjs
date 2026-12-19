import { createHash } from 'node:crypto';
import { createWriteStream, readFileSync, statSync } from 'node:fs';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const m = JSON.parse(readFileSync('tools/question-bank-manifest.json', 'utf8'));
const out = '.cache/question-bank-v0.7.3.7z';

function req(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = https.request(url, { method: 'GET', headers }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        const h = { ...headers };
        if (new URL(next).host !== new URL(url).host) delete h.Authorization;
        req(next, h).then(resolve, reject);
        return;
      }
      resolve(res);
    });
    r.on('error', reject);
    r.setTimeout(30000, () => r.destroy(new Error('timeout')));
    r.end();
  });
}

const relRes = await req(`https://api.github.com/repos/${m.repo}/releases/tags/v0.7.2`, {
  Accept: 'application/vnd.github+json',
  'User-Agent': 'gongkao-bank-copy'
});
let text = '';
relRes.setEncoding('utf8');
for await (const chunk of relRes) text += chunk;
const asset = JSON.parse(text).assets.find((a) => a.name === m.assetName);
if (!asset) throw new Error('asset not found');
console.log('asset', asset.name, asset.size, asset.browser_download_url);
const res = await req(asset.url, {
  Accept: 'application/octet-stream',
  'User-Agent': 'gongkao-bank-copy'
});
if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
const hash = createHash('sha256');
let bytes = 0;
const meter = new Transform({
  transform(chunk, _e, cb) {
    hash.update(chunk);
    bytes += chunk.length;
    cb(null, chunk);
  }
});
await pipeline(res, meter, createWriteStream(out));
const digest = hash.digest('hex');
console.log('downloaded', bytes, digest);
if (bytes !== m.size || digest !== m.sha256) throw new Error('size/sha mismatch');
console.log('OK', statSync(out).size);
