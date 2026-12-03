#!/usr/bin/env node
/**
 * tools/fenbi-split-national-variants.mjs — 按真实卷别拆分国考目录。
 *
 * 粉笔地区目录里，2015 年起每年有 2~3 套国考行测（副省级 / 地市级 / 2022 起行政执法），
 * 但 catalog 的展示名只写成「YYYY 国考 行测」「行测 2」，文件全堆在「国考/<年份>/」，
 * 无法看出哪套是哪类卷。
 *
 * 本脚本只做归类与改名，不改题目内容：
 *   - 卷别取自每套卷 JSON 里的真实 `info.name`（如「…《行测》题（副省级网友回忆版）」）；
 *   - 目录改为 历年试卷/题库/行测/国考/<卷别>/<年份>/，未分卷的早期年份放「未分卷」；
 *   - 文件名改为 `<年份> 国考 <卷别>-<paperId>.json/pdf`；
 *   - 同步更新 catalog.json 的 folder / source / variant / pdfFile；
 *   - 可重复执行：已在新位置的试卷直接跳过。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeName, nationalVariantFolder, safeSegment } from './fenbi-paper-naming.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const CATALOG = join(ROOT, 'catalog.json');

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const moved = [];
const skipped = [];
const conflicts = [];

for (const paper of catalog.papers) {
  if (paper.group !== '国考') continue;

  const oldDir = join(ROOT, paper.folder ?? '');
  const oldBase = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
  const oldJson = join(oldDir, `${oldBase}.json`);
  const oldPdf = join(oldDir, `${oldBase}.pdf`);

  // 旧文件可能已经被上一次运行移走，此时用目录里的唯一同 id 文件兜底。
  let rawName = '';
  if (existsSync(oldJson)) {
    try {
      rawName = JSON.parse(readFileSync(oldJson, 'utf8')).info?.name ?? '';
    } catch {
      rawName = '';
    }
  }
  if (rawName === '' && typeof paper.rawName === 'string') rawName = paper.rawName;
  if (rawName === '') throw new Error(`${paper.paperId}: 无法读取原始卷名`);

  const year = String(paper.year);
  const { source, variant } = composeName({ group: '国考', year: paper.year, region: '国考', rawName });
  const newFolder = `国考/${nationalVariantFolder(rawName)}/${year}`;
  const newBase = safeSegment(`${source}-${paper.paperId}`);
  const newDir = join(ROOT, newFolder);
  const newJson = join(newDir, `${newBase}.json`);
  const newPdf = join(newDir, `${newBase}.pdf`);

  mkdirSync(newDir, { recursive: true });

  for (const [from, to, label] of [
    [oldJson, newJson, 'json'],
    [oldPdf, newPdf, 'pdf'],
  ]) {
    if (existsSync(to)) {
      if (from !== to && existsSync(from)) {
        // 目标已存在：只有内容一致才接受，否则报冲突。
        const a = readFileSync(from);
        const b = readFileSync(to);
        if (a.equals(b)) {
          skipped.push(`${paper.paperId}:${label} 已存在且相同`);
        } else {
          conflicts.push(`${paper.paperId}:${label} 目标已存在且不同 → ${to}`);
        }
      } else {
        skipped.push(`${paper.paperId}:${label} 已在新位置`);
      }
      continue;
    }
    if (!existsSync(from)) {
      conflicts.push(`${paper.paperId}:${label} 源文件缺失 → ${from}`);
      continue;
    }
    renameSync(from, to);
    moved.push(`${newFolder}/${newBase}.${label}`);
  }

  paper.source = source;
  paper.variant = variant;
  paper.rawName = rawName;
  paper.folder = newFolder;
  paper.pdfFile = `${newBase}.pdf`;
}

if (conflicts.length > 0) {
  console.error(conflicts.slice(0, 30).join('\n'));
  throw new Error(`存在 ${conflicts.length} 处冲突，catalog 未写入`);
}

writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n', 'utf8');

const summary = {};
for (const p of catalog.papers.filter((x) => x.group === '国考')) {
  summary[p.variant || '未分卷'] = (summary[p.variant || '未分卷'] ?? 0) + 1;
}
console.log(JSON.stringify({ moved: moved.length, skipped: skipped.length, summary }, null, 2));
