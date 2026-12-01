#!/usr/bin/env node
/**
 * tools/shenlun-answers-mirror.mjs — 把历年试卷/题库/申论 的源 JSON 镜像到历年试卷/题库答案及解析/申论。
 *
 * 答案与解析保持粉笔源文件格式：JSON 仍是 { paperId, info, solutions }，
 * 参考答案在 solutions.solutions[].solutionAccessories[label=reference]，
 * 解析在 label=demonstrate/zstz/thought 等条目中。不做 Markdown/CSV 转换。
 *
 * 做法：硬链接（不额外占磁盘），跨卷失败时复制。
 * 只重建 历年试卷/题库答案及解析/申论，不触碰行测镜像。
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(REPO, 'gongkao-app', '历年试卷', '题库', '申论');
const DST = join(REPO, 'gongkao-app', '历年试卷', '题库答案及解析', '申论');

// 不删除整个目录：答案与解析 PDF 可能已由 shenlun-pdf-render.mjs 生成，必须保留。
mkdirSync(DST, { recursive: true });

let linked = 0;
let copied = 0;
let skipped = 0;

function walk(rel) {
  for (const entry of readdirSync(join(SRC, rel), { withFileTypes: true })) {
    const relPath = join(rel, entry.name);
    const src = join(SRC, relPath);
    const dst = join(DST, relPath);
    if (entry.isDirectory()) {
      if (entry.name === '.build') continue;
      mkdirSync(dst, { recursive: true });
      walk(relPath);
      continue;
    }
    if (!entry.name.endsWith('.json')) continue;
    mkdirSync(dirname(dst), { recursive: true });
    if (entry.name === 'catalog.json') {
      copyFileSync(src, dst);
      copied += 1;
      continue;
    }
    if (existsSync(dst)) {
      skipped += 1;
      continue;
    }
    try {
      linkSync(src, dst);
      linked += 1;
    } catch {
      copyFileSync(src, dst);
      copied += 1;
    }
  }
}
walk('');

function countJson(dir) {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) n += countJson(full);
    else if (entry.name.endsWith('.json') && entry.name !== 'catalog.json') n += 1;
  }
  return n;
}

let checked = 0;
let missingSolutions = 0;
let missingReference = 0;
let questionCount = 0;
function verify(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      verify(full);
      continue;
    }
    if (!entry.name.endsWith('.json') || entry.name === 'catalog.json') continue;
    checked += 1;
    const bundle = JSON.parse(readFileSync(full, 'utf8').replace(/^﻿/, ''));
    const solutions = bundle?.solutions?.solutions;
    if (!Array.isArray(solutions) || solutions.length === 0) {
      missingSolutions += 1;
      continue;
    }
    questionCount += solutions.length;
    for (const q of solutions) {
      const ref = (q.solutionAccessories ?? []).find((a) => a.label === 'reference');
      if (!ref || typeof ref.content !== 'string' || ref.content.trim() === '') missingReference += 1;
    }
  }
}
verify(DST);

console.log(`[shenlun-mirror] 源 JSON ${countJson(SRC)}，镜像 ${checked}（硬链接 ${linked} / 复制 ${copied} / 已存在 ${skipped}）`);
console.log(`[shenlun-mirror] 题目 ${questionCount}，缺 solutions ${missingSolutions}，缺参考答案 ${missingReference}`);
if (checked !== countJson(SRC)) {
  console.error('[shenlun-mirror] 镜像数量与源不一致');
  process.exit(1);
}
