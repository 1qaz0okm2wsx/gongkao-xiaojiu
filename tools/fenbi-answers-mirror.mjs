#!/usr/bin/env node
/**
 * tools/fenbi-answers-mirror.mjs — 把题库的原始试卷 JSON 按相同目录结构镜像到「题库答案及解析」。
 *
 * 目的：答案与解析保持粉笔源文件格式，不做 Markdown/CSV 转换。
 *   - 每套卷的 JSON 仍为 { paperId, info, solutions, keypoints }；
 *   - 正确答案在 `solutions.solutions[].correctAnswer`，
 *     解析在 `solutions.solutions[].solution`；
 *   - 判断题的答案可能是 `correctAnswer.answer`（如 `<p>错误</p>`）。
 *
 * 做法：硬链接（同一份数据，不额外占磁盘）；跨卷/只读场景失败时回退为复制。
 * 结构：与 gongkao-app/历年试卷/题库/行测 完全对应（含联考/选调共享卷的目录位置）。
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const DST = join(REPO, 'gongkao-app', '历年试卷', '题库答案及解析', '行测');

// 增量镜像：不删除目标目录，保留已生成的「-答案与解析.pdf」。
// 申论镜像由 shenlun-answers-mirror.mjs 独立维护。
mkdirSync(DST, { recursive: true });

let linked = 0;
let copied = 0;
let skipped = 0;

function walk(rel) {
  for (const entry of readdirSync(join(SRC, rel), { withFileTypes: true })) {
    // 申论镜像由 shenlun-answers-mirror.mjs 负责，避免行测镜像重建时覆盖/删除它
    if (rel === '' && entry.name === '申论') continue;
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

// 校验：镜像中的每个 JSON 都能读到 solutions，且答案/解析字段存在
function countJson(dir) {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.build') continue;
      n += countJson(full);
    } else if (entry.name.endsWith('.json') && entry.name !== 'catalog.json') n += 1;
  }
  return n;
}
const srcCount = countJson(SRC);
const dstCount = countJson(DST);
const catalog = JSON.parse(readFileSync(join(SRC, 'catalog.json'), 'utf8'));
let checked = 0;
let missingAnswers = 0;
let missingSolutions = 0;
let bytes = 0;

for (const paper of catalog.papers) {
  const base = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
  const file = join(DST, paper.folder ?? '', `${base}.json`);
  if (!existsSync(file)) continue;
  const bundle = JSON.parse(readFileSync(file, 'utf8'));
  const solutions = bundle.solutions?.solutions ?? [];
  checked += solutions.length;
  for (const q of solutions) {
    if (q.correctAnswer?.choice === undefined && q.correctAnswer?.answer === undefined) missingAnswers += 1;
    if (typeof q.solution !== 'string' || q.solution.trim() === '') missingSolutions += 1;
  }
}

console.log(
  JSON.stringify(
    {
      libraryJson: srcCount,
      mirroredJson: dstCount,
      linked,
      copied,
      checkedQuestions: checked,
      missingAnswers,
      missingSolutions,
      target: DST,
    },
    null,
    2
  )
);
if (dstCount <= 0 || missingSolutions > 0) process.exit(1);
