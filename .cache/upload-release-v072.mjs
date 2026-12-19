import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import https from 'node:https';

const OWNER = '1qaz0okm2wsx';
const REPO = 'gongkao-xiaojiu';
const TAG = 'v0.7.2';
const FILE = 'release/公考小究-0.7.2-x64-setup.exe';
const NAME = 'gongkao-xiaojiu-0.7.2-x64-setup.exe';

const SIZE = statSync(FILE).size;
const SHA = await new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  const stream = createReadStream(FILE);
  stream.on('data', (chunk) => hash.update(chunk));
  stream.on('error', reject);
  stream.on('end', () => resolve(hash.digest('hex')));
});

const BODY = `公考小究 v0.7.2（2026-12-05）

**本版重点**

- 新增《申论数据修复与缺失清单》：25 道已移除导语母题、74 道补回 HTML 解析的参考答案+解析全文、496 道仍缺解析题的参考答案全文（逐题可查，不编造）
- 申论 25 道「认真阅读给定资料」导语母题不再单独成题；74 道 HTML 解析补回；0 题缺参考答案
- 关闭前保存失败时默认最小化并保持运行，提供非模态「重试保存 / 不保存直接退出」入口
- 错题口径统一：错题本 / 首页统计 / 按错题开练 / 列表标记 / 个人数据导出共用 \`wrongBookScopeSql\`
- 修复错题/收藏列表双击创建孤儿场次、AI 评估与专题开练漏导出、自动交卷失败后卡死
- 回退越权的 A-14 改动：明文存储问题按用户决定保持不处理
- catalog 与内容包去除悬空 PDF 路径；clean-cache 规则真实生效

**验证**

- \`npm test\` 428 通过 / 60 文件；\`typecheck\` / \`lint\` 0 错误
- \`verify:ui\` 25/25；\`verify:live\` 44/44；\`verify:recovery\` 11/11；\`verify:all-buttons\` 全页通过
- \`verify:source\` PASS；\`verify:content\` / \`verify:images\` ALL PASS
- \`verify:package\` 12/12；\`verify:packaged-main\` 21/21

**安装包**

- 文件：\`${NAME}\`
- 大小：${SIZE} 字节
- SHA-256：\`${SHA}\`

> 源码：本 Release 的 tag \`v0.7.2\` 已指向发布提交，GitHub 同时提供 Source code (zip / tar.gz) 下载。`;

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
    body: BODY,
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
  const patched = await api('PATCH', `/repos/${OWNER}/${REPO}/releases/${release.id}`, { body: BODY });
  console.log('RELEASE_BODY_UPDATED', patched.status);
  if (patched.status !== 200) {
    console.error('更新 Release 说明失败', patched.text.slice(0, 500));
    process.exit(1);
  }
  release = patched.body;
}

const assets = Array.isArray(release.assets) ? release.assets : [];
const old = assets.find((asset) => asset.name === NAME);
if (old !== undefined) {
  const del = await api('DELETE', `/repos/${OWNER}/${REPO}/releases/assets/${old.id}`);
  console.log('ASSET_REPLACED', old.id, del.status);
  if (del.status !== 204) {
    console.error('删除旧资产失败', del.text.slice(0, 500));
    process.exit(1);
  }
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
