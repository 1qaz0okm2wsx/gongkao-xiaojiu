#!/usr/bin/env node
/**
 * scripts/native-setup.mjs — better-sqlite3 双 ABI 预编译二进制自愈脚本
 *
 * 背景：better-sqlite3 是原生模块，Electron（ABI 130）与 Node（ABI 137）需要不同的二进制。
 *   - 开发运行 / 打包后的应用：node_modules/better-sqlite3/build/Release/better_sqlite3.node（Electron ABI）
 *   - Vitest 集成/性能测试（纯 Node）：build/Release/node/better_sqlite3.node（Node ABI，由本脚本安放）
 * 本脚本幂等、自愈：
 *   1. 缺 Node 副本 → 从默认位置复制（若默认位置能在当前 Node 加载）或下载对应 Node 版本的预编译包；
 *   2. 默认位置不是 Electron 版 → 下载当前 node_modules/electron 版本对应的预编译包（GitHub Releases）。
 * 全程只下载官方预编译包，不需要本机有 C++ 编译器；下载缓存落在项目内 .cache/npm（见 env.ps1）。
 *
 * 用法：
 *   node scripts/native-setup.mjs            # 完整准备（npm run dev / preview 前自动执行）
 *   node scripts/native-setup.mjs --node     # 只保证 Node 副本（npm test 前自动执行）
 *   node scripts/native-setup.mjs --soft     # 失败只告警不退出非零（postinstall 用，避免断网时 npm install 失败）
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = new Set(process.argv.slice(2));
const onlyNode = args.has('--node');
const onlyElectron = args.has('--electron');
const soft = args.has('--soft');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bsDir = join(root, 'node_modules', 'better-sqlite3');
const bsPkgPath = join(bsDir, 'package.json');
const releaseDir = join(bsDir, 'build', 'Release');
const defaultBin = join(releaseDir, 'better_sqlite3.node');
const nodeBin = join(releaseDir, 'node', 'better_sqlite3.node');
const prebuildInstallBin = join(root, 'node_modules', 'prebuild-install', 'bin.js');
const tmpRoot = join(root, '.cache', 'tmp');

const log = (msg) => console.log(`[native] ${msg}`);
const warn = (msg) => console.warn(`[native] 警告：${msg}`);

/**
 * 判断二进制是否为当前 Node ABI。
 *
 * 旧实现只用子进程 `require` 探测；受限环境（沙箱/EDR）里 spawnSync 直接返回 EPERM，
 * status 为 null 会被误判成“不可加载”，随后触发同样必然失败的下载，导致 npm test 退出码 1。
 * 现在先读二进制里的 ABI 标记（node_register_module_v<ABI> / N-API），完全不依赖子进程；
 * 只有标记无法判断时才退回子进程，并且把 spawn 本身的错误与“加载失败”区分开。
 */
function isLoadableInNode(file) {
  if (!existsSync(file) || statSync(file).size === 0) return false;
  try {
    const binary = readFileSync(file);
    if (binary.includes(Buffer.from(`node_register_module_v${process.versions.modules}`))) {
      return true;
    }
    // N-API 插件与 ABI 无关，任何 Node 版本都能加载。
    if (binary.includes(Buffer.from('napi_register_module_v1'))) return true;
    // 明确带了别的 ABI 标记：就是 ABI 不匹配，不需要再 spawn 探测。
    if (/node_register_module_v\d+/.test(binary.toString('latin1'))) return false;
  } catch {
    /* 读文件失败时退回子进程探测 */
  }
  // 标记不匹配：仍用子进程确认（例如自定义构建没有标准标记）。
  const res = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', file], {
    encoding: 'utf8'
  });
  if (res.error !== undefined) {
    // 沙箱禁止创建子进程：不能把它当成 ABI 不匹配，否则会去下载一个同样装不上的包。
    warn(`无法启动探测子进程（${res.error.code ?? res.error.message}），按文件存在视为可用`);
    return true;
  }
  return res.status === 0;
}

/**
 * 用项目实际的 Electron 二进制（ELECTRON_RUN_AS_NODE 模式，无 GUI）加载并创建内存数据库。
 * 仅靠“Node 加载失败 + 哈希不同”无法排除旧 Electron ABI / 错误架构 / 损坏文件。
 */
function isLoadableInElectron() {
  if (!existsSync(defaultBin)) return false;
  let electronPath;
  try {
    const require = createRequire(import.meta.url);
    electronPath = require('electron');
  } catch (error) {
    warn(`无法定位 Electron 可执行文件：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  const probe = [
    'try {',
    `  const Database = require(${JSON.stringify(bsDir)});`,
    "  const db = new Database(':memory:');",
    "  db.exec('CREATE TABLE t (x INTEGER)');",
    '  db.close();',
    '} catch (error) {',
    '  console.error(error && error.stack ? error.stack : String(error));',
    '  process.exit(1);',
    '}'
  ].join('\n');
  const res = spawnSync(electronPath, ['-e', probe], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  });
  if (res.status !== 0) {
    const detail = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
      .split('\n')
      .filter((line) => line.trim() !== '')
      .slice(-3)
      .join(' | ');
    warn(`Electron ABI 加载失败${detail === '' ? '' : `：${detail}`}`);
  }
  return res.status === 0;
}

/**
 * V-8.6：已安装预编译二进制的 SHA-256 校验表（win32-x64，better-sqlite3 12.11.1）。
 * 升级 Electron / Node / better-sqlite3 时若新版本未登记，会告警（不阻断）并提示补充哈希。
 */
const KNOWN_BINARY_SHA256 = {
  'electron|33.4.11|win32|x64': '359cbd480d7c5b2e4693a68605dc1429e05c48d04016b7aa2ac0b04d6b176b17',
  'node|24.21.0|win32|x64': 'e75b8c024a85179d8e0e51203a8b8867916e9a51327ce3953db5f8483cc9a91e'
};

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 在隔离的临时目录里运行 prebuild-install（包信息取自 better-sqlite3 的 package.json），解压后直接安放到 destFile */
function downloadPrebuild(runtime, target, destFile) {
  if (!existsSync(prebuildInstallBin)) {
    throw new Error('未找到 prebuild-install（请先执行 npm install）');
  }
  mkdirSync(tmpRoot, { recursive: true });
  const work = mkdtempSync(join(tmpRoot, 'prebuild-'));
  try {
    writeFileSync(join(work, 'package.json'), readFileSync(bsPkgPath));
    const res = spawnSync(
      process.execPath,
      [prebuildInstallBin, '-r', runtime, '-t', target, '-a', process.arch, '-p', work],
      { cwd: work, encoding: 'utf8', env: { ...process.env, npm_config_verbose: 'true' } }
    );
    const extracted = join(work, 'build', 'Release', 'better_sqlite3.node');
    if (res.status !== 0 || !existsSync(extracted)) {
      const tail = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
        .split('\n')
        .filter((l) => /prebuild-install (warn|error)|http \d|Error/i.test(l))
        .slice(-4)
        .join(' | ');
      throw new Error(`下载 ${runtime}@${target} 预编译包失败：${tail || `exit ${res.status}`}`);
    }
    // 校验下载产物（若该 runtime/版本/平台已登记哈希）——哈希不匹配绝不安装
    const key = `${runtime}|${target}|${process.platform}|${process.arch}`;
    const expected = KNOWN_BINARY_SHA256[key];
    const actual = sha256File(extracted);
    if (expected !== undefined) {
      if (actual !== expected) {
        throw new Error(`下载的 ${key} 预编译包 SHA-256 不匹配（期望 ${expected}，实际 ${actual}）`);
      }
      log(`已校验 ${key} SHA-256 匹配`);
    } else {
      warn(`${key} 未登记 SHA-256（新版本？实际 ${actual}），已跳过哈希校验`);
    }
    installBinary(destFile, extracted);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function installBinary(destFile, srcFile) {
  mkdirSync(dirname(destFile), { recursive: true });
  copyFileSync(srcFile, destFile);
  log(`已安放 ${destFile}（${Math.round(statSync(destFile).size / 1024)} KB）`);
}

function fail(err) {
  if (soft) {
    warn(`${err.message}（可稍后执行 npm run native:setup 重试）`);
    process.exit(0);
  }
  console.error(`[native] 失败：${err.message}`);
  process.exit(1);
}

if (!existsSync(bsPkgPath)) {
  log('better-sqlite3 尚未安装，跳过（请先执行 npm install）');
  process.exit(0);
}

// --electron 只准备 Electron ABI：不让 Node ABI 副本的下载失败提前中断打包。
// 1) Node ABI 副本（Vitest 用）
// 注意：只判断文件存在是不够的——换过 Node 版本后旧副本仍在但 ABI 不匹配（NODE_MODULE_VERSION 137 vs 127），
// 会在 vitest 初始化时报错。这里用子进程真实加载一次，失败则重新下载当前 Node 版本的预编译包。
if (!onlyElectron) try {
  if (existsSync(nodeBin) && statSync(nodeBin).size > 0 && isLoadableInNode(nodeBin)) {
    log(`Node 副本可用（ABI ${process.versions.modules}）`);
  } else if (existsSync(defaultBin) && isLoadableInNode(defaultBin)) {
    installBinary(nodeBin, defaultBin);
  } else {
    downloadPrebuild('node', process.versions.node, nodeBin);
  }
} catch (err) {
  fail(err);
}

if (onlyNode && !onlyElectron) process.exit(0);

// 2) 默认位置 = Electron ABI（开发运行 / 打包用）
try {
  const electronVersion = JSON.parse(readFileSync(join(root, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
  if (existsSync(defaultBin) && isLoadableInElectron()) {
    log(`Electron ${electronVersion} 二进制已就位（已实际加载验证）`);
  } else {
    downloadPrebuild('electron', electronVersion, defaultBin);
  }
} catch (err) {
  fail(err);
}
