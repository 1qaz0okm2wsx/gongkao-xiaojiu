/**
 * 通过 GitHub Git Data API 推送本地提交（当前网络无法直连 github.com 的 git 端口）。
 * 仅上传本提交相对父提交变化的文件；提交树、提交信息与本地提交保持一致。
 */
import { spawnSync } from 'node:child_process';
import https from 'node:https';

const OWNER = '1qaz0okm2wsx';
const REPO = 'gongkao-xiaojiu';
const COMMIT = process.argv[2] ?? 'HEAD';
const BRANCH = process.argv[3] ?? 'main';
const TAG = process.argv[4] ?? 'v0.7.2';

function git(args, encoding = 'utf8') {
  const out = spawnSync('git', args, {
    encoding: encoding === 'buffer' ? undefined : encoding,
    maxBuffer: 64 * 1024 * 1024
  });
  if (out.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${String(out.stderr ?? '').slice(0, 500)}`);
  }
  return out.stdout;
}

const commitSha = String(git(['rev-parse', COMMIT])).trim();
const parentSha = String(git(['rev-parse', `${commitSha}^`])).trim();
const rawCommit = String(git(['cat-file', '-p', commitSha]));
const lines = rawCommit.split('\n');
const headerEnd = lines.indexOf('');
const headerLines = lines.slice(0, headerEnd);
const message = lines.slice(headerEnd + 1).join('\n');

const treeLine = headerLines.find((line) => line.startsWith('tree '));
const parentLine = headerLines.find((line) => line.startsWith('parent '));
if (!treeLine || !parentLine) throw new Error('无法解析本地提交头');
const localTree = treeLine.slice('tree '.length).trim();

function parseIdentity(prefix) {
  const line = headerLines.find((item) => item.startsWith(`${prefix} `));
  if (!line) throw new Error(`缺少 ${prefix}`);
  const match = /^(\w+) (.+) <(.+)> (\d+) ([+-]\d{4})$/.exec(line);
  if (!match) throw new Error(`无法解析 ${prefix}: ${line}`);
  return { name: match[2], email: match[3], epoch: Number(match[4]), tz: match[5] };
}

function isoWithOffset({ epoch, tz }) {
  const sign = tz.startsWith('-') ? -1 : 1;
  const offsetSeconds = sign * (Number(tz.slice(1, 3)) * 3600 + Number(tz.slice(3, 5)) * 60);
  const local = new Date((epoch + offsetSeconds) * 1000);
  const base = local.toISOString().replace(/\.\d{3}Z$/, '');
  return `${base}${tz.slice(0, 3)}:${tz.slice(3)}`;
}

const author = parseIdentity('author');
const committer = parseIdentity('committer');

const changed = String(git(['diff', '--name-only', parentSha, commitSha]))
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '');
if (changed.length === 0) throw new Error('本提交没有文件变化');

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
          'User-Agent': 'gongkao-xiaojiu-push',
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

// 1) 为每个变化文件创建 blob
const blobEntries = [];
for (const path of changed) {
  const content = git(['show', `${commitSha}:${path}`], 'buffer');
  const created = await api('POST', `/repos/${OWNER}/${REPO}/git/blobs`, {
    content: Buffer.from(content).toString('base64'),
    encoding: 'base64'
  });
  if (created.status !== 201) {
    console.error('创建 blob 失败', path, created.status, created.text.slice(0, 300));
    process.exit(1);
  }
  blobEntries.push({ path, mode: '100644', type: 'blob', sha: created.body.sha });
  console.log('BLOB', path, created.body.sha.slice(0, 12));
}

// 2) 以父提交树为 base 创建新树
const treeRes = await api('POST', `/repos/${OWNER}/${REPO}/git/trees`, {
  base_tree: String(git(['rev-parse', `${parentSha}^{tree}`])).trim(),
  tree: blobEntries
});
if (treeRes.status !== 201) {
  console.error('创建 tree 失败', treeRes.status, treeRes.text.slice(0, 500));
  process.exit(1);
}
console.log('TREE', treeRes.body.sha, 'local', localTree);

// 3) 创建提交（尽量复刻本地提交的作者/时间，便于 SHA 一致）
const commitRes = await api('POST', `/repos/${OWNER}/${REPO}/git/commits`, {
  message,
  tree: treeRes.body.sha,
  parents: [parentSha],
  author: { name: author.name, email: author.email, date: isoWithOffset(author) },
  committer: { name: committer.name, email: committer.email, date: isoWithOffset(committer) }
});
if (commitRes.status !== 201) {
  console.error('创建 commit 失败', commitRes.status, commitRes.text.slice(0, 800));
  process.exit(1);
}
const remoteCommit = commitRes.body.sha;
console.log('COMMIT', remoteCommit, 'local', commitSha, 'match', remoteCommit === commitSha);

// 4) 更新分支（仅快进）
const refRes = await api('PATCH', `/repos/${OWNER}/${REPO}/git/refs/heads/${BRANCH}`, {
  sha: remoteCommit,
  force: false
});
console.log('REF', refRes.status, refRes.body?.object?.sha ?? '');
if (refRes.status !== 200) {
  console.error('更新分支失败', refRes.text.slice(0, 500));
  process.exit(1);
}

// 5) 创建 tag（已存在则更新）；TAG 为 "-" 时跳过
if (TAG === '-') {
  console.log('TAG skipped');
} else {
  const tagGet = await api('GET', `/repos/${OWNER}/${REPO}/git/ref/tags/${TAG}`);
  let tagRes;
  if (tagGet.status === 200) {
    tagRes = await api('PATCH', `/repos/${OWNER}/${REPO}/git/refs/tags/${TAG}`, {
      sha: remoteCommit,
      force: true
    });
  } else {
    tagRes = await api('POST', `/repos/${OWNER}/${REPO}/git/refs`, {
      ref: `refs/tags/${TAG}`,
      sha: remoteCommit
    });
  }
  console.log('TAG', TAG, tagRes.status, tagRes.body?.object?.sha ?? tagRes.text.slice(0, 200));
  if (tagRes.status !== 200 && tagRes.status !== 201) process.exit(1);
}

console.log('DONE remoteCommit=', remoteCommit);
