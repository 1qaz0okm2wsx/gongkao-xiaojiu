#!/usr/bin/env node
/**
 * tools/fenbi-clarify-paper-names.mjs — 用粉笔真实卷名补全省考/市考/选调/政法干警的卷别。
 *
 * 背景：同一地区同一年常有多套卷（A/B/C 类、甲/乙级、上半年/下半年、县级/乡镇、联考、
 * 选调、法检、公检法、单考区……）。旧清洗脚本只保留白名单关键词，其余退化成
 * 「2019 重庆 省考 2」「2019 重庆 省考 3」，看不出是哪套卷。
 *
 * 本脚本只改展示名与文件名，不改题目内容、不改目录结构（国考由
 * fenbi-split-national-variants.mjs 单独按卷别分目录）；规则见 fenbi-paper-naming.mjs。
 *
 * 可重复执行：已改名的试卷会得到相同结果。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeName, safeSegment } from './fenbi-paper-naming.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const CATALOG = join(ROOT, 'catalog.json');

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));

const rows = [];
for (const paper of catalog.papers) {
  if (paper.group === '国考') continue; // 国考已按卷别分目录，名称由真实 info.name 决定，不再处理

  const dir = join(ROOT, paper.folder ?? '');
  const base = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
  const jsonPath = join(dir, `${base}.json`);
  if (!existsSync(jsonPath)) throw new Error(`${paper.paperId}: 找不到 ${jsonPath}`);

  const rawName = JSON.parse(readFileSync(jsonPath, 'utf8')).info?.name ?? '';
  if (rawName === '') throw new Error(`${paper.paperId}: 原始卷名为空`);

  const { region, source, variant } = composeName({
    group: paper.group,
    year: paper.year,
    region: paper.region,
    rawName,
  });

  rows.push({ paper, dir, base, rawName, region, source, variant });
}

// 全库重名校验（source 唯一），有重名直接中止，不移动任何文件。
const byName = new Map();
for (const row of rows) {
  const list = byName.get(row.source) ?? [];
  list.push(row.paper.paperId);
  byName.set(row.source, list);
}
const duplicates = [...byName.entries()].filter(([, ids]) => ids.length > 1);
if (duplicates.length > 0) {
  console.error(duplicates.slice(0, 20).map(([name, ids]) => `${name} ← ${ids.join(', ')}`).join('\n'));
  throw new Error(`存在 ${duplicates.length} 个重名卷，未写入任何文件`);
}

const moved = [];
const skipped = [];
for (const row of rows) {
  const { paper, dir, base, source, variant, rawName, region } = row;
  const nextBase = safeSegment(`${source}-${paper.paperId}`);
  const nextPdf = `${nextBase}.pdf`;

  for (const [fromName, toName] of [
    [`${base}.json`, `${nextBase}.json`],
    [`${base}.pdf`, nextPdf],
  ]) {
    const from = join(dir, fromName);
    const to = join(dir, toName);
    if (existsSync(to)) {
      skipped.push(`${paper.paperId}:${toName}`);
      continue;
    }
    if (!existsSync(from)) throw new Error(`${paper.paperId}: 缺少 ${from}`);
    renameSync(from, to);
    moved.push(`${paper.folder}/${toName}`);
  }

  paper.source = source;
  paper.region = region;
  paper.variant = variant;
  paper.rawName = rawName;
  paper.pdfFile = nextPdf;
}

writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n', 'utf8');

const clarified = rows.filter((r) => r.variant !== '').length;
console.log(
  JSON.stringify(
    {
      papers: rows.length,
      clarified,
      withoutVariant: rows.length - clarified,
      moved: moved.length,
      skipped: skipped.length,
    },
    null,
    2
  )
);
