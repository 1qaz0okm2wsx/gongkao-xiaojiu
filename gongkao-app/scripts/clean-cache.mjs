#!/usr/bin/env node
/**
 * scripts/clean-cache.mjs — 清理 `.cache` 中可再生成的打包/测试产物。
 *
 * 背景：反复执行 electron-builder 到 `.cache/package-out-*`、真实 Electron 测试
 * 到 `.cache/live-verify`，曾把 `.cache` 堆到 27GB。这里只删明确可再生成的目录，
 * 保留个人数据备份（db-archive）、PDF 测试配置和 electron/npm 工具链缓存。
 *
 * 用法：
 *   node scripts/clean-cache.mjs                 # 只报告，不删除
 *   node scripts/clean-cache.mjs --apply         # 删除安全清单
 *   node scripts/clean-cache.mjs --apply --deep  # 额外删除 pdf-userdata* 测试配置
 *   node scripts/clean-cache.mjs --package-cache # 打包前清理 package-out 与 inspect 临时目录
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(APP, '.cache');
const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const deep = argv.includes('--deep');
const packageOnly = argv.includes('--package-cache');

/** 打包临时目录：每次打包都可能生成，必须清掉； --package-cache 只清这一类 */
const PACKAGE_PATTERNS = [/^package-out(?:-|$)/, /^inspect-(?:setup|asar)$/];
/** 测试/检查产生的独立库与解包目录；都不参与应用运行 */
const TEST_PATTERNS = [
  /^live-verify$/,
  /^manual-run(?:-|$)/,
  /^audit-live(?:-|$)/,
  /^recheck-live(?:-|$)/,
  /^release-old$/,
  /^old-release$/,
  /^electron-(?:latest|probe)$/,
  /^symbols$/,
  /^smoke(?:-|$)/,
  /^close-test$/,
  /^probe$/,
  /^debug-(?:study|review-userdata.*)$/,
  /^build-(?:verify|check-out)$/
];
const DEEP_PATTERNS = [/^pdf-userdata/];

function dirBytes(target) {
  try {
    const st = statSync(target);
    if (st.isFile()) return st.size;
    let sum = 0;
    for (const name of readdirSync(target)) sum += dirBytes(join(target, name));
    return sum;
  } catch {
    return 0;
  }
}

function matches(name, patterns) {
  return patterns.some((re) => re.test(name));
}

if (!existsSync(CACHE)) {
  console.log('[clean-cache] 没有 .cache 目录');
  process.exit(0);
}

const names = readdirSync(CACHE).sort();
if (packageOnly) {
  // 打包脚本只需要清掉旧的 package-out/inspect，避免把测试数据或用户备份误删。
  let freed = 0;
  for (const name of names) {
    if (!matches(name, PACKAGE_PATTERNS)) continue;
    const target = join(CACHE, name);
    const bytes = dirBytes(target);
    rmSync(target, { recursive: true, force: true });
    freed += bytes;
    console.log(`[clean-cache] 已删除打包残留 ${name}（${(bytes / 1024 / 1024).toFixed(1)}MB）`);
  }
  console.log(`[clean-cache] 打包前清理完成，释放 ${(freed / 1024 / 1024).toFixed(1)}MB`);
  process.exit(0);
}

const patterns = deep ? [...PACKAGE_PATTERNS, ...TEST_PATTERNS, ...DEEP_PATTERNS] : [...PACKAGE_PATTERNS, ...TEST_PATTERNS];
const targets = names.filter((name) => matches(name, patterns));
const before = names.reduce((sum, name) => sum + dirBytes(join(CACHE, name)), 0);
let total = 0;
for (const name of targets) {
  const target = join(CACHE, name);
  const bytes = dirBytes(target);
  total += bytes;
  if (apply) {
    rmSync(target, { recursive: true, force: true });
    console.log(`[clean-cache] 已删除 ${name}（${(bytes / 1024 / 1024).toFixed(1)}MB）`);
  } else {
    console.log(`[clean-cache] 可清理 ${name}（${(bytes / 1024 / 1024).toFixed(1)}MB）`);
  }
}
if (!apply) {
  console.log(
    `[clean-cache] 当前 .cache 约 ${(before / 1024 / 1024).toFixed(1)}MB；以上 ${targets.length} 项可释放约 ${(total / 1024 / 1024).toFixed(1)}MB。` +
      ' 加 --apply 执行删除。'
  );
  console.log('[clean-cache] 保留：db-archive、pdf-userdata*（除非 --deep）、electron/npm 工具链缓存。');
} else {
  const after = readdirSync(CACHE).reduce((sum, name) => sum + dirBytes(join(CACHE, name)), 0);
  console.log(
    `[clean-cache] 完成：.cache ${(before / 1024 / 1024).toFixed(1)}MB → ${(after / 1024 / 1024).toFixed(1)}MB`
  );
}
