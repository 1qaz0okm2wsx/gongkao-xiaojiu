#!/usr/bin/env node
/**
 * scripts/clean-cache.mjs — 清理 `.cache` 中可再生成的打包/测试产物。
 *
 * 背景：反复执行 electron-builder 到 `.cache/package-out-*`、真实 Electron 测试
 * 到 `.cache/live-verify`，曾把 `.cache` 堆到 27GB。这里只删明确可再生成的目录/文件，
 * 保留个人数据备份（db-archive）、爬虫队列和个人数据与 electron/npm 工具链缓存。
 *
 * 规则集中在 scripts/cache-rules.mjs（有单测），不再手写只匹配部分名字的正则。
 *
 * 用法：
 *   node scripts/clean-cache.mjs                  # 只报告，不删除
 *   node scripts/clean-cache.mjs --apply          # 删除安全清单
 *   node scripts/clean-cache.mjs --apply --deep   # 额外删除 db-archive（个人数据库备份）
 *   node scripts/clean-cache.mjs --package-cache  # 打包前后：只清 package-out / inspect-*
 *   node scripts/clean-cache.mjs --json           # 机器可读报告（供 CI / 脚本判断）
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyCacheEntry } from './cache-rules.mjs';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(APP, '.cache');
const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const deep = argv.includes('--deep');
const packageOnly = argv.includes('--package-cache');
const json = argv.includes('--json');

function entryBytes(target) {
  try {
    const st = statSync(target);
    if (st.isFile()) return st.size;
    let sum = 0;
    for (const name of readdirSync(target)) sum += entryBytes(join(target, name));
    return sum;
  } catch {
    return 0;
  }
}

function mb(bytes) {
  return (bytes / 1024 / 1024).toFixed(1);
}

if (!existsSync(CACHE)) {
  if (json) console.log(JSON.stringify({ entries: [], before: 0, after: 0, freed: 0 }));
  else console.log('[clean-cache] 没有 .cache 目录');
  process.exit(0);
}

const names = readdirSync(CACHE).sort();
const entries = names.map((name) => {
  const target = join(CACHE, name);
  let isDirectory = false;
  try {
    isDirectory = statSync(target).isDirectory();
  } catch {
    /* 悬空链接等：按文件处理 */
  }
  return {
    name,
    isDirectory,
    bytes: entryBytes(target),
    action: classifyCacheEntry(name, { isDirectory, packageOnly, deep })
  };
});

const before = entries.reduce((sum, entry) => sum + entry.bytes, 0);
const targets = entries.filter((entry) => entry.action === 'delete');
const unknown = entries.filter(
  (entry) => entry.action === 'unknown' && entry.bytes >= 5 * 1024 * 1024
);

let freed = 0;
const failures = [];
for (const entry of targets) {
  if (!apply) continue;
  try {
    rmSync(join(CACHE, entry.name), { recursive: true, force: true });
    freed += entry.bytes;
  } catch (error) {
    failures.push({
      name: entry.name,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

const after = apply ? names.reduce((sum, name) => sum + entryBytes(join(CACHE, name)), 0) : before;
const remaining = apply ? before - after : 0;

if (json) {
  console.log(
    JSON.stringify(
      {
        packageOnly,
        deep,
        apply,
        before,
        after,
        freed: apply ? freed : targets.reduce((sum, entry) => sum + entry.bytes, 0),
        targets: targets.map(({ name, bytes }) => ({ name, bytes })),
        unknown: unknown.map(({ name, bytes }) => ({ name, bytes })),
        failures
      },
      null,
      2
    )
  );
} else if (packageOnly) {
  for (const entry of targets) {
    console.log(
      apply
        ? `[clean-cache] 已删除打包残留 ${entry.name}（${mb(entry.bytes)}MB）`
        : `[clean-cache] 可清理打包残留 ${entry.name}（${mb(entry.bytes)}MB）`
    );
  }
  console.log(
    apply
      ? `[clean-cache] 打包残留清理完成，释放 ${mb(freed)}MB`
      : `[clean-cache] 打包残留 ${targets.length} 项，可释放 ${mb(targets.reduce((s, e) => s + e.bytes, 0))}MB；加 --apply 执行。`
  );
} else {
  for (const entry of targets) {
    console.log(
      apply
        ? `[clean-cache] 已删除 ${entry.name}（${mb(entry.bytes)}MB）`
        : `[clean-cache] 可清理 ${entry.name}（${mb(entry.bytes)}MB）`
    );
  }
  for (const entry of unknown) {
    console.log(
      `[clean-cache] 未分类保留 ${entry.name}（${mb(entry.bytes)}MB）：确认可删后把规则加入 scripts/cache-rules.mjs`
    );
  }
  for (const failure of failures) {
    console.error(`[clean-cache] 删除失败 ${failure.name}：${failure.message}`);
  }
  if (!apply) {
    console.log(
      `[clean-cache] 当前 .cache 约 ${mb(before)}MB；以上 ${targets.length} 项可释放约 ${mb(
        targets.reduce((sum, entry) => sum + entry.bytes, 0)
      )}MB。加 --apply 执行删除。`
    );
    console.log(
      '[clean-cache] 保留：db-archive（除非 --deep）、爬虫队列、personal-data、electron/npm 工具链缓存。'
    );
  } else {
    console.log(
      `[clean-cache] 完成：.cache ${mb(before)}MB → ${mb(after)}MB（本次释放 ${mb(freed)}MB${
        remaining !== freed ? `，剩余差额 ${mb(Math.max(0, remaining - freed))}MB 为未释放/新增占用` : ''
      }）`
    );
  }
}

if (failures.length > 0) process.exitCode = 1;
