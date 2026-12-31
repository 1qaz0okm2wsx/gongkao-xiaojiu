// 记忆「两手准备」同步脚本：docs/memory（项目内真源） -> Claude Code 项目记忆目录
// 用法： node docs/memory/sync-to-claude-code-memory.mjs
//   1) docs/memory/claude-code-memory/*.md  ->  ~/.claude/projects/C--Users-lmh12-Desktop-----\memory\*.md
//      （Claude Code 自动记忆目录：会话启动时自动把 MEMORY.md 索引注入上下文；12 个记忆文件按需被 recall/读取）
//   2) docs/memory/**                        ->  ~/.claude/projects/C--Users-lmh12-Desktop-----\docs-memory\
//      （项目内完整版的全量镜像；放在 memory\ 的同级目录、**不放进 memory\ 里面**，
//        因为 Claude Code 的 memory scan 会递归子目录，把镜像里几十个非记忆 md 也当成候选记忆，污染 recall）
// 幂等：每次全量覆盖镜像；不删除 memory 根目录里的其它文件（由 Claude Code 自己写的记忆除外）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.join(os.homedir(), '.claude', 'projects', 'C--Users-lmh12-Desktop-----');
const MEMORY_DIR = path.join(PROJECT_DIR, 'memory');
const MIRROR_DIR = path.join(PROJECT_DIR, 'docs-memory');
const OLD_MIRROR_INSIDE_MEMORY = path.join(MEMORY_DIR, 'docs-memory');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  let n = 0;
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) n += copyDir(s, d);
    else if (ent.isFile()) { fs.copyFileSync(s, d); n++; }
  }
  return n;
}

fs.mkdirSync(MEMORY_DIR, { recursive: true });

// 0) 旧布局清理：早先的镜像曾经放在 memory\docs-memory（会被 memory scan 递归扫到）→ 删掉
if (fs.existsSync(OLD_MIRROR_INSIDE_MEMORY)) {
  fs.rmSync(OLD_MIRROR_INSIDE_MEMORY, { recursive: true, force: true });
  console.log(`[0/2] removed old mirror inside memory dir: ${OLD_MIRROR_INSIDE_MEMORY}`);
}

// 1) Claude Code 格式记忆文件 -> 记忆目录根
const ccDir = path.join(SRC, 'claude-code-memory');
let rootCount = 0;
for (const f of fs.readdirSync(ccDir)) {
  if (!f.endsWith('.md')) continue;
  fs.copyFileSync(path.join(ccDir, f), path.join(MEMORY_DIR, f));
  rootCount++;
}
console.log(`[1/2] claude-code-memory/*.md -> ${MEMORY_DIR} : ${rootCount} files`);

// 2) 全量镜像 -> 项目目录下的 docs-memory（与 memory 同级）
if (fs.existsSync(MIRROR_DIR)) fs.rmSync(MIRROR_DIR, { recursive: true, force: true });
const mirrorCount = copyDir(SRC, MIRROR_DIR);
console.log(`[2/2] docs/memory/** -> ${MIRROR_DIR} : ${mirrorCount} files`);

console.log('done.');
