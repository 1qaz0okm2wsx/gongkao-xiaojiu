#!/usr/bin/env node
/**
 * tools/shenlun-pdf-collect.mjs — 把历年试卷/题库/申论 下所有试卷 PDF 收集到 .build/shenlun-pdf 扁平目录。
 *
 * build-content-pack --pdf-dir 只按 basename 查找；申论题库按地区/年份分目录，
 * 因此先做硬链接（同盘不占空间），文件名 <source>-<paperId>.pdf 全局唯一。
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(REPO, 'gongkao-app', '历年试卷', '题库', '申论');
const DST = join(REPO, 'gongkao-app', '历年试卷', '题库', '.build', 'shenlun-pdf');
mkdirSync(DST, { recursive: true });

let linked = 0;
let copied = 0;
let bytes = 0;
const seen = new Map();

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.build') continue;
      walk(full);
      continue;
    }
    if (!entry.name.toLowerCase().endsWith('.pdf')) continue;
    const name = basename(entry.name);
    if (seen.has(name)) throw new Error(`PDF 文件名重复: ${name} (${seen.get(name)} / ${full})`);
    seen.set(name, full);
    const target = join(DST, name);
    if (!existsSync(target)) {
      try {
        linkSync(full, target);
        linked += 1;
      } catch {
        copyFileSync(full, target);
        copied += 1;
      }
    }
    bytes += statSync(full).size;
  }
}
walk(SRC);
console.log(`[shenlun-pdf-collect] ${seen.size} 份 PDF，硬链接 ${linked} / 复制 ${copied}，共 ${(bytes / 1024 / 1024).toFixed(1)} MB`);
