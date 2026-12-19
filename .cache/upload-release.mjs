import { spawnSync } from 'node:child_process';
import { createReadStream, statSync } from 'node:fs';
import https from 'node:https';

const OWNER = '1qaz0okm2wsx';
const REPO = 'gongkao-xiaojiu';
const TAG = 'v0.7.1';
const FILE = 'release/公考小究-0.7.1-x64-setup.exe';
const NAME = '公考小究-0.7.1-x64-setup.exe';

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

const existing = await api('GET', `/repos/${OWNER}/${REPO}/releases/tags/${TAG}`);
let release = existing.status === 200 ? existing.body : null;
if (release === null) {
  const created = await api('POST', `/repos/${OWNER}/${REPO}/releases`, {
    tag_name: TAG,
    name: TAG,
    body: `公考小究 v0.7.1

- 错题训练答对后移出错题本弹窗恢复，错题本列表与统计同口径
- catalog 用 jsonFile 替代悬空 pdfFile，PDF 不可用不再显示入口
- clean-cache 真实生效（181 项 / 1.2GB），verify-recovery 自动清理
- native-setup 在受限环境不再误判 ABI；DDL/schema 漂移修复
- 组卷预览与开练 strictCount 同口径；P2 批次修复

验证：npm test 412 通过 / 59 文件；verify:ui 25/25；verify:live 44/44；verify:recovery 11/11；verify:all-buttons 15 页；verify:package 12/12；verify:packaged-main 21/21。`,
    draft: false,
    prerelease: false
  });
  if (created.status !== 201) {
    console.error('创建 Release 失败', created.status, created.text.slice(0, 500));
    process.exit(1);
  }
  release = created.body;
  console.log('RELEASE_CREATED', release.html_url);
} else {
  console.log('RELEASE_EXISTS', release.html_url);
}

const assets = Array.isArray(release.assets) ? release.assets : [];
const old = assets.find((asset) => asset.name === NAME);
if (old !== undefined) {
  const del = await api('DELETE', `/repos/${OWNER}/${REPO}/releases/assets/${old.id}`);
  console.log('ASSET_REPLACED', old.id, del.status);
}

const size = statSync(FILE).size;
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
      'Content-Length': size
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
