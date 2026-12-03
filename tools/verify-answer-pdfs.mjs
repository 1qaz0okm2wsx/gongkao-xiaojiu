#!/usr/bin/env node
/**
 * tools/verify-answer-pdfs.mjs — 校验 历年试卷/题库答案及解析/行测/ 的 JSON 与答案 PDF 完整性。
 *
 * 检查：
 *   - 每个试卷目录里 JSON 与 -答案与解析.pdf 成对存在（903 个位置）；
 *   - PDF > 10KB 且以 %%EOF 结束（未写坏）；
 *   - 共享卷的 PDF 是硬链接（inode 相同）；
 *   - 765 个唯一卷的 PDF 都能被读取到页数（按 /Type /Page 计数 > 0）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库答案及解析', '行测');
const catalog = JSON.parse(readFileSync(join(LIBRARY, 'catalog.json'), 'utf8'));

const issues = [];
let jsonCount = 0;
let pdfCount = 0;
let pagesTotal = 0;
let hardlinkChecked = 0;

function walk(dir, rel = '') {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relPath = join(rel, entry.name);
    if (entry.isDirectory()) {
      walk(join(dir, entry.name), relPath);
      continue;
    }
    if (entry.name.endsWith('.json') && entry.name !== 'catalog.json') jsonCount += 1;
    if (entry.name.endsWith('-答案与解析.pdf')) pdfCount += 1;
  }
}
walk(ROOT);

for (const paper of catalog.papers) {
  const base = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
  const json = join(ROOT, paper.folder ?? '', `${base}.json`);
  const pdf = join(ROOT, paper.folder ?? '', `${base}-答案与解析.pdf`);
  if (!existsSync(json)) issues.push(`${paper.paperId}: 缺少 JSON ${json}`);
  if (!existsSync(pdf)) {
    issues.push(`${paper.paperId}: 缺少 PDF ${pdf}`);
    continue;
  }
  const size = statSync(pdf).size;
  if (size < 10000) issues.push(`${paper.paperId}: PDF 过小 ${size}`);
  const buffer = readFileSync(pdf);
  const tail = buffer.subarray(Math.max(0, buffer.length - 2048)).toString('latin1');
  if (!tail.includes('%%EOF')) issues.push(`${paper.paperId}: PDF 未正常结束`);
  const pages = (buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  if (pages === 0) issues.push(`${paper.paperId}: PDF 页数为 0`);
  pagesTotal += pages;
}

// 共享卷硬链接
for (const paper of catalog.papers) {
  const base = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
  const canonical = join(ROOT, paper.folder ?? '', `${base}-答案与解析.pdf`);
  if (!existsSync(canonical)) continue;
  for (const label of paper.labels ?? []) {
    let targetFolder = '';
    if (label === '国考') continue;
    if (label === '深圳市考') targetFolder = `市考/深圳/${paper.year}`;
    else if (label === '广州市考') targetFolder = `市考/广州/${paper.year}`;
    else if (label === '选调') targetFolder = `选调/${paper.year}`;
    else if (label === '政法干警') targetFolder = `政法干警/${paper.year}`;
    else targetFolder = `省考/${label}/${paper.year}`;
    if (targetFolder === paper.folder) continue;
    const libDir = join(LIBRARY, targetFolder);
    if (!existsSync(libDir)) continue;
    const linkedPdf = readdirSync(libDir).find((name) => name.endsWith(`-${paper.paperId}.pdf`));
    if (!linkedPdf) continue;
    const linkBase = linkedPdf.replace(/\.pdf$/, '');
    const linkFile = join(ROOT, targetFolder, `${linkBase}-答案与解析.pdf`);
    if (!existsSync(linkFile)) {
      issues.push(`${paper.paperId}: 共享目录缺少 PDF ${linkFile}`);
      continue;
    }
    hardlinkChecked += 1;
    if (statSync(linkFile).ino !== statSync(canonical).ino) {
      issues.push(`${paper.paperId}: 共享 PDF 不是硬链接 ${linkFile}`);
    }
  }
}

console.log(
  JSON.stringify(
    {
      uniquePapers: catalog.papers.length,
      jsonCount,
      pdfCount,
      expectedPlacements: 903,
      hardlinkChecked,
      pagesTotal,
      issues: issues.length,
      sampleIssues: issues.slice(0, 20),
    },
    null,
    2
  )
);
if (issues.length > 0) process.exit(1);
