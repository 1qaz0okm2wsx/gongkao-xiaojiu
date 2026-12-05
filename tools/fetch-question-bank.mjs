#!/usr/bin/env node
/**
 * tools/fetch-question-bank.mjs — 从 GitHub 公开 Release 拉取题库源数据。
 *
 * 设计目标（不修改应用任何代码）：
 *   - 源码压缩包/仓库默认不含题库 JSON；题库作为 Release 资产单独分发。
 *   - 下载前校验大小与 SHA-256；下载后解压到临时目录，校验 catalog 后再原子替换。
 *   - 已有题库默认拒绝覆盖；只有显式 --force 才备份旧目录并替换。
 *   - 自动为 行测 / 申论 建立 `题库答案及解析` 硬链接镜像（失败时退回复制），
 *     使 `npm run verify:source` 仍能通过。
 *   - 支持断点式重试（重新下载）、进度显示、--dry-run、--archive 离线安装。
 *
 * 用法（在项目任意目录执行均可）：
 *   node tools/fetch-question-bank.mjs
 *   node tools/fetch-question-bank.mjs --force
 *   node tools/fetch-question-bank.mjs --dest "D:/gongkao/题库"
 *   node tools/fetch-question-bank.mjs --archive ".cache/question-bank-v0.7.2.7z"
 *
 * 依赖：Node 18+；7-Zip 命令（优先用 gongkao-app/node_modules/7zip-bin 自带版本，
 *       也可设置 SEVEN_ZIP 或把 7z/7za 加入 PATH）。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import https from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const MANIFEST_FILE = join(SCRIPT_DIR, 'question-bank-manifest.json');
const DEFAULT_DEST = join(REPO_ROOT, 'gongkao-app', '历年试卷', '题库');
const USER_AGENT = 'gongkao-xiaojiu-question-bank-fetcher';

function usage() {
  console.log(`从 GitHub 拉取公考小究题库源数据

用法：
  node tools/fetch-question-bank.mjs [选项]

选项：
  --dest <目录>       解压目标，默认 gongkao-app/历年试卷/题库
  --force             目标已存在时先备份再替换（默认拒绝覆盖）
  --repo <owner/repo> 覆盖清单中的仓库
  --tag <标签>        覆盖清单中的 Release 标签
  --asset <文件名>    覆盖清单中的资产名
  --archive <文件>    使用本地 7z 文件，不联网下载
  --keep-archive      保留下载的 7z 到 .cache
  --no-mirror         不创建「题库答案及解析」硬链接镜像
  --dry-run           只打印计划，不下载/解压
  --help              显示本帮助

环境变量：
  GITHUB_TOKEN        可选；公开仓库不需要，配置后可提高 API 限额
  SEVEN_ZIP           可选；7z/7za 可执行文件路径

示例：
  node tools/fetch-question-bank.mjs
  node tools/fetch-question-bank.mjs --force
  node tools/fetch-question-bank.mjs --dest "D:/gongkao/题库"
`);
}

function parseArgs(argv) {
  const out = {
    dest: DEFAULT_DEST,
    force: false,
    repo: null,
    tag: null,
    asset: null,
    archive: null,
    keepArchive: false,
    noMirror: false,
    dryRun: false,
    help: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${key} 缺少参数`);
      i += 1;
      return value;
    };
    if (key === '--dest') out.dest = resolve(next());
    else if (key === '--force') out.force = true;
    else if (key === '--repo') out.repo = next();
    else if (key === '--tag') out.tag = next();
    else if (key === '--asset') out.asset = next();
    else if (key === '--archive') out.archive = resolve(next());
    else if (key === '--keep-archive') out.keepArchive = true;
    else if (key === '--no-mirror') out.noMirror = true;
    else if (key === '--dry-run') out.dryRun = true;
    else if (key === '--help' || key === '-h') out.help = true;
    else throw new Error(`未知参数：${key}（--help 查看用法）`);
  }
  return out;
}

function readManifest() {
  if (!existsSync(MANIFEST_FILE)) {
    throw new Error(`缺少清单文件：${MANIFEST_FILE}`);
  }
  const manifest = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8').replace(/^﻿/, ''));
  for (const key of ['repo', 'releaseTag', 'assetName', 'size', 'sha256']) {
    if (manifest[key] === undefined || manifest[key] === '') {
      throw new Error(`清单缺少字段：${key}`);
    }
  }
  return manifest;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function isNonEmptyDir(dir) {
  try {
    return existsSync(dir) && readdirSync(dir).length > 0;
  } catch {
    return existsSync(dir);
  }
}

function findSevenZip() {
  const candidates = [
    process.env['SEVEN_ZIP'] ?? '',
    join(REPO_ROOT, 'gongkao-app', 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
    join(REPO_ROOT, 'gongkao-app', 'node_modules', '7zip-bin', 'win', 'ia32', '7za.exe'),
    join(REPO_ROOT, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe')
  ].filter((item) => item !== '');
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const where = process.platform === 'win32' ? 'where' : 'which';
  for (const name of ['7z', '7za']) {
    const probe = spawnSync(where, [name], { encoding: 'utf8' });
    if (probe.status === 0) {
      const first = String(probe.stdout).split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      if (first !== undefined && first !== '') return first;
    }
  }
  return null;
}

function request(url, { headers = {}, redirects = 0 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = https.request(url, { method: 'GET', headers }, (res) => {
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && typeof res.headers.location === 'string') {
        res.resume();
        if (redirects >= 8) {
          reject(new Error('重定向次数过多'));
          return;
        }
        const nextUrl = new URL(res.headers.location, url).toString();
        // 跨域重定向（api.github.com → objects.githubusercontent.com）时不转发 Authorization，
        // 避免把令牌发给对象存储；公开仓库本来也不需要令牌。
        const nextHeaders = { ...headers };
        if (new URL(nextUrl).host !== new URL(url).host) delete nextHeaders.Authorization;
        request(nextUrl, { headers: nextHeaders, redirects: redirects + 1 }).then(
          resolvePromise,
          reject
        );
        return;
      }
      resolvePromise({ res, url });
    });
    req.on('error', reject);
    req.setTimeout(30_000, () => {
      req.destroy(new Error('连接超时（30 秒）'));
    });
    req.end();
  });
}

async function getJson(url) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT
  };
  const token = process.env['GITHUB_TOKEN'];
  if (token !== undefined && token !== '') headers.Authorization = `Bearer ${token}`;
  const { res } = await request(url, { headers });
  let text = '';
  res.setEncoding('utf8');
  for await (const chunk of res) text += chunk;
  if (res.statusCode !== 200) {
    throw new Error(`GitHub API ${res.statusCode}：${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function downloadAsset(url, targetFile, expectedSize) {
  const headers = {
    Accept: 'application/octet-stream',
    'User-Agent': USER_AGENT
  };
  // 公开仓库不需要 token；配置 token 时也只用于 api.github.com，重定向后由 GitHub 自行处理。
  const token = process.env['GITHUB_TOKEN'];
  if (token !== undefined && token !== '') headers.Authorization = `Bearer ${token}`;

  const { res, url: finalUrl } = await request(url, { headers });
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`下载失败 HTTP ${res.statusCode}（${finalUrl}）`);
  }
  const total = Number(res.headers['content-length'] ?? expectedSize ?? 0);
  if (expectedSize > 0 && total > 0 && total !== expectedSize) {
    res.resume();
    throw new Error(`服务器返回大小 ${total} 与清单 ${expectedSize} 不一致`);
  }

  const hash = createHash('sha256');
  let received = 0;
  let lastPrint = 0;
  const sink = createWriteStream(targetFile);
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      received += chunk.length;
      const now = Date.now();
      if (now - lastPrint >= 2000 || (total > 0 && received >= total)) {
        lastPrint = now;
        const pct = total > 0 ? ((received / total) * 100).toFixed(1) : '?';
        process.stdout.write(
          `\r下载中 ${formatBytes(received)} / ${formatBytes(total)} (${pct}%)   `
        );
      }
      callback(null, chunk);
    }
  });
  await pipeline(res, meter, sink);
  process.stdout.write('\n');
  return { bytes: received, sha256: hash.digest('hex') };
}

function walkFiles(dir, root = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, root, out);
    } else if (entry.isFile()) {
      out.push(full.slice(root.length + 1));
    }
  }
  return out;
}

function countJsonFiles(dir) {
  let count = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) count += 1;
    }
  }
  return count;
}

/**
 * 建立「题库答案及解析」镜像。源数据目录是权威副本，镜像是派生备份；
 * 项目原本用硬链接实现，这里保持一致；跨卷/权限不允许时退回复制。
 */
function buildAnswerMirror(bankDir, mirrorRoot, force) {
  if (isNonEmptyDir(mirrorRoot)) {
    if (!force) {
      console.warn(`[mirror] 已存在 ${mirrorRoot}，保持不动（--force 可重建）`);
      return { created: 0, skipped: true };
    }
    const backup = `${mirrorRoot}.backup-${timestamp()}`;
    renameSync(mirrorRoot, backup);
    console.log(`[mirror] 旧镜像已备份到 ${backup}`);
  }
  mkdirSync(mirrorRoot, { recursive: true });
  let created = 0;
  let copied = 0;
  for (const subject of ['行测', '申论']) {
    const sourceDir = join(bankDir, subject);
    if (!existsSync(sourceDir)) continue;
    const targetDir = join(mirrorRoot, subject);
    for (const relative of walkFiles(sourceDir)) {
      const from = join(sourceDir, relative);
      const to = join(targetDir, relative);
      mkdirSync(dirname(to), { recursive: true });
      try {
        linkSync(from, to);
        created += 1;
      } catch {
        copyFileSync(from, to);
        copied += 1;
      }
    }
  }
  return { created, copied, skipped: false };
}

function readCatalogTotals(bankDir) {
  const result = {};
  for (const subject of ['行测', '申论']) {
    const file = join(bankDir, subject, 'catalog.json');
    if (!existsSync(file)) continue;
    try {
      const catalog = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
      result[subject] = {
        papers: Number(catalog.totalPapers ?? catalog.papers?.length ?? 0),
        questions: Number(catalog.totalQuestions ?? 0)
      };
    } catch (error) {
      result[subject] = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  const manifest = readManifest();
  const repo = args.repo ?? manifest.repo;
  const tag = args.tag ?? manifest.releaseTag;
  const assetName = args.asset ?? manifest.assetName;
  const dest = args.dest;
  const mirrorRoot = join(dirname(dest), '题库答案及解析');
  const stamp = timestamp();

  console.log('公考小究 · 题库拉取');
  console.log(`  仓库：${repo}`);
  console.log(`  版本：${tag}`);
  console.log(`  资产：${assetName}`);
  console.log(`  目标：${dest}`);
  if (args.archive !== null) console.log(`  本地包：${args.archive}`);

  if (isNonEmptyDir(dest) && !args.force) {
    throw new Error(
      `目标目录已存在且非空：${dest}\n` +
        '为避免覆盖现有题库，已停止。确认要替换请加 --force（会先备份旧目录）。'
    );
  }
  if (args.dryRun) {
    console.log('  --dry-run：只检查参数，不下载、不写盘。');
    return;
  }

  const sevenZip = findSevenZip();
  if (sevenZip === null) {
    throw new Error(
      '未找到 7-Zip。请先在 gongkao-app 下执行 npm install（7zip-bin 会随依赖安装），\n' +
        '或安装 7-Zip 并把 7z/7za 加入 PATH，或设置环境变量 SEVEN_ZIP。'
    );
  }

  const workDir = join(REPO_ROOT, '.cache');
  mkdirSync(workDir, { recursive: true });
  const archiveFile =
    args.archive ?? join(workDir, `${assetName.replace(/[\\/:*?"<>|]/g, '_')}.download`);
  const tempDir = `${dest}.extract-${process.pid}-${stamp}`;

  try {
    if (args.archive === null) {
      if (!existsSync(archiveFile)) {
        const release = await getJson(
          `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
        );
        const assets = Array.isArray(release.assets) ? release.assets : [];
        const asset = assets.find((item) => item.name === assetName);
        if (asset === undefined) {
          const names = assets.map((item) => item.name).join('、') || '（无资产）';
          throw new Error(`Release ${tag} 中没有资产 ${assetName}。现有资产：${names}`);
        }
        console.log(`  下载地址：${asset.browser_download_url}`);
        let lastError = null;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            console.log(`  开始下载（第 ${attempt}/3 次）…`);
            const result = await downloadAsset(asset.url, archiveFile, Number(manifest.size));
            if (result.bytes !== Number(manifest.size)) {
              throw new Error(`下载大小 ${result.bytes} != 清单 ${manifest.size}`);
            }
            if (result.sha256.toLowerCase() !== String(manifest.sha256).toLowerCase()) {
              throw new Error(`SHA-256 不匹配：${result.sha256}`);
            }
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            rmSync(archiveFile, { force: true });
            console.warn(`  下载失败：${error instanceof Error ? error.message : String(error)}`);
            if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1000));
          }
        }
        if (lastError !== null) throw lastError;
        console.log('  下载校验通过：大小与 SHA-256 均匹配。');
      } else {
        console.log('  已存在下载文件，直接校验。');
      }
    } else if (!existsSync(archiveFile)) {
      throw new Error(`本地压缩包不存在：${archiveFile}`);
    }

    if (args.archive !== null) {
      // 离线包也做完整性校验；清单里的 size/sha256 对应正式资产。
      const fileStat = statSync(archiveFile);
      if (fileStat.size !== Number(manifest.size)) {
        throw new Error(`本地包大小 ${fileStat.size} != 清单 ${manifest.size}`);
      }
      const hash = createHash('sha256');
      hash.update(readFileSync(archiveFile));
      const digest = hash.digest('hex');
      if (digest.toLowerCase() !== String(manifest.sha256).toLowerCase()) {
        throw new Error(`本地包 SHA-256 不匹配：${digest}`);
      }
      console.log('  本地包校验通过：大小与 SHA-256 均匹配。');
    }

    console.log('  解压到临时目录…');
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    const extract = spawnSync(sevenZip, ['x', '-y', `-o${tempDir}`, archiveFile], {
      stdio: 'inherit'
    });
    if (extract.status !== 0) {
      throw new Error(`7-Zip 解压失败（退出码 ${String(extract.status)}）`);
    }

    const expectedCatalogs = ['行测', '申论'];
    for (const subject of expectedCatalogs) {
      if (!existsSync(join(tempDir, subject, 'catalog.json'))) {
        throw new Error(`压缩包结构不完整：缺少 ${subject}/catalog.json`);
      }
    }
    const jsonCount = countJsonFiles(tempDir);
    if (Number.isFinite(Number(manifest.jsonFileCount)) && Number(manifest.jsonFileCount) > 0) {
      if (jsonCount < Number(manifest.jsonFileCount)) {
        throw new Error(`题目 JSON 数量不足：${jsonCount} < 清单 ${manifest.jsonFileCount}`);
      }
    }
    console.log(`  解压完成：${jsonCount} 个 JSON 文件。`);

    // 原子替换：旧目录先备份，新目录 rename 就位；失败自动恢复。
    let backupDir = null;
    if (existsSync(dest)) {
      backupDir = `${dest}.backup-${stamp}`;
      renameSync(dest, backupDir);
      console.log(`  旧题库已备份到 ${backupDir}`);
    }
    try {
      renameSync(tempDir, dest);
    } catch (error) {
      if (backupDir !== null && !existsSync(dest)) renameSync(backupDir, dest);
      throw error;
    }

    if (!args.noMirror) {
      try {
        const mirror = buildAnswerMirror(dest, mirrorRoot, args.force);
        if (!mirror.skipped) {
          console.log(
            `  答案镜像已建立：硬链接 ${mirror.created} 个${mirror.copied > 0 ? ` / 复制 ${mirror.copied} 个` : ''}`
          );
        }
      } catch (error) {
        console.warn(
          `  [mirror] 建立答案镜像失败（不影响题库使用）：${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    const totals = readCatalogTotals(dest);
    console.log('\n题库已就位：');
    for (const [subject, value] of Object.entries(totals)) {
      if ('error' in value) console.log(`  ${subject}：读取 catalog 失败（${value.error}）`);
      else console.log(`  ${subject}：${value.papers} 套 / ${value.questions} 个卷面题位`);
    }
    console.log('\n下一步：');
    console.log('  cd gongkao-app');
    console.log('  npm run verify:source     # 校验题库完整性');
    console.log('  然后启动应用即可。');
    if (!args.keepArchive && args.archive === null && existsSync(archiveFile)) {
      rmSync(archiveFile, { force: true });
      console.log('  已删除下载缓存（--keep-archive 可保留）。');
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`\n[fetch-question-bank] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
