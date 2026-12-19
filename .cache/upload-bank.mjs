import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import https from 'node:https';

const OWNER = '1qaz0okm2wsx';
const REPO = 'gongkao-xiaojiu';
const TAG = 'v0.7.2';
const FILE = '.cache/question-bank-v0.7.2.7z';
const NAME = 'gongkao-xiaojiu-question-bank-v0.7.2.7z';

const SIZE = statSync(FILE).size;
const SHA = await new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  const stream = createReadStream(FILE);
  stream.on('data', (chunk) => hash.update(chunk));
  stream.on('error', reject);
  stream.on('end', () => resolve(hash.digest('hex')));
});
console.log('BANK', NAME, 'size', SIZE, 'sha256', SHA);

const cred = spawnSync('git', ['credential', 'fill'], {
  input: `protocol=https
host=github.com
username=1qaz0okm2wsx
path=1qaz0okm2wsx/gongkao-xiaojiu.git

`,
  encoding: 'utf8'
});
if (cred.status !== 0) throw new Error('无法读取 git credential');
const token = cred.stdout
  .split(/\r?\n/)
  .find((line) => line.startsWith('password='))
  ?.slice('password='.length);
if (!token) throw new Error('git credential 中没有 token');

function api(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = https.request(
      {
        host: 'api.github.com',
        path,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'gongkao-xiaojiu-release',
          ...(data === null
            ? {}
            : { 'Content-Type': 'application/json', 'Content-Length': data.length })
        }
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch {
            /* ignore */
          }
          resolve({ status: res.statusCode, body: parsed, text });
        });
      }
    );
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

const relRes = await api('GET', `/repos/${OWNER}/${REPO}/releases/tags/${TAG}`);
if (relRes.status !== 200) {
  console.error('Release 不存在', relRes.status, relRes.text.slice(0, 500));
  process.exit(1);
}
let release = relRes.body;

const bankSection = `

**题库资产（源码包不含题库）**

- 文件：\`${NAME}\`
- 大小：${SIZE} 字节
- SHA-256：\`${SHA}\`
- 拉取：\`cd gongkao-app && npm install && node ../tools/fetch-question-bank.mjs\`（或双击根目录 \`拉取题库.cmd\`）
- 内容：行测 7,474 套 + 申论 1,652 套源 JSON；脚本会校验 SHA-256，并自动建立 \`题库答案及解析\` 镜像。`;

if (!String(release.body ?? '').includes(NAME)) {
  const patched = await api('PATCH', `/repos/${OWNER}/${REPO}/releases/${release.id}`, {
    body: `${release.body ?? ''}${bankSection}`
  });
  if (patched.status !== 200) {
    console.error('更新 Release 说明失败', patched.status, patched.text.slice(0, 500));
    process.exit(1);
  }
  release = patched.body;
  console.log('RELEASE_BODY_UPDATED');
}

const old = (release.assets ?? []).find((asset) => asset.name === NAME);
if (old !== undefined) {
  const del = await api('DELETE', `/repos/${OWNER}/${REPO}/releases/assets/${old.id}`);
  console.log('ASSET_REPLACED', old.id, del.status);
  if (del.status !== 204) process.exit(1);
}

const upload = https.request(
  {
    host: 'uploads.github.com',
    path: `/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(NAME)}`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'gongkao-xiaojiu-release',
      'Content-Type': 'application/octet-stream',
      'Content-Length': SIZE
    }
  },
  (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => (text += chunk));
    res.on('end', () => {
      if (res.statusCode !== 201) {
        console.error('上传失败', res.statusCode, text.slice(0, 800));
        process.exit(1);
      }
      const asset = JSON.parse(text);
      console.log('ASSET_UPLOADED', asset.name, asset.size, asset.browser_download_url);
    });
  }
);
upload.on('error', (error) => {
  console.error('上传请求失败', error.message);
  process.exit(1);
});
createReadStream(FILE).pipe(upload);
