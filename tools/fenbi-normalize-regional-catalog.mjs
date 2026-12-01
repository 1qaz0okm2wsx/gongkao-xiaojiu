#!/usr/bin/env node
/**
 * tools/fenbi-normalize-regional-catalog.mjs — 清洗省考卷名并重命名已下载文件。
 *
 * 粉笔旧联考卷的括号里会列出十几个省（如「辽宁/湖南/湖北/…」），直接作为 source 又长又乱。
 * 本脚本只改展示名和文件名，不改题目内容：
 *   - 保留有意义的短卷别（乡镇、县级、行政执法、公安、春季、秋季、A卷…）；
 *   - 多省联考长串统一记为「联考」；
 *   - 其余无关括号（网友回忆版等）丢弃；
 *   - 按「年份 地区 考试类型 [卷别]」重新生成 source；
 *   - 在现有目录中按 `*-<paperId>.json/pdf` 找到文件，重命名为 `<newSource>-<paperId>`。
 */
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const CATALOG = join(ROOT, 'catalog.json');

// 已被 fenbi-clarify-paper-names.mjs 取代：本脚本按白名单重算名字，
// 会把从真实 info.name 补全的卷别（A/B/C 类、上/下半年、联考场次等）覆盖掉。
if (!process.argv.includes('--force')) {
  console.log('[normalize-regional] 已停用；如需回退旧命名请加 --force');
  process.exit(0);
}

const MEANINGFUL = /乡镇|县级|行政执法|公安|法检|监狱|戒毒|选调|春季|秋季|[ABab]卷|一卷|二卷|省市|基层|省直|市直|县乡|应届/;

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function cleanVariant(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return '';
  if (/网友|回忆/.test(text)) return '';
  if (text.includes('/') || text.includes('、') || text.length > 12) return '联考';
  return MEANINGFUL.test(text) ? text : '';
}

function sourceOf(paper) {
  const variant = cleanVariant(paper.variant);
  if (paper.group === '国考') return `${paper.year} 国考${variant === '' ? ' 行测' : ` ${variant}`}`;
  if (paper.group === '省考') return `${paper.year} ${paper.region} 省考${variant === '' ? '' : ` ${variant}`}`;
  if (paper.group === '市考') return `${paper.year} ${paper.region} 市考${variant === '' ? '' : ` ${variant}`}`;
  return `${paper.year} ${paper.group}${variant === '' ? '' : ` ${variant}`}`;
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const allFiles = walk(ROOT);
const used = new Map();
for (const paper of catalog.papers) {
  paper.variant = cleanVariant(paper.variant);
  let source = sourceOf(paper);
  const count = (used.get(source) ?? 0) + 1;
  used.set(source, count);
  if (count > 1) source = `${source} ${count}`;
  paper.source = source;
  paper.pdfFile = `${safeSegment(source)}-${paper.paperId}.pdf`;

  const oldBasePattern = new RegExp(`-${paper.paperId}\\.(json|pdf)$`);
  for (const file of allFiles) {
    if (!oldBasePattern.test(file)) continue;
    const ext = file.endsWith('.json') ? 'json' : 'pdf';
    const target = join(dirname(file), `${safeSegment(source)}-${paper.paperId}.${ext}`);
    if (file !== target) {
      if (existsSync(target)) throw new Error(`目标已存在，拒绝覆盖：${target}`);
      renameSync(file, target);
    }
  }
}

writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
const jsonFiles = walk(ROOT).filter((f) => f.endsWith('.json') && !f.endsWith('catalog.json'));
const pdfFiles = walk(ROOT).filter((f) => f.endsWith('.pdf'));
console.log(
  `[normalize-regional] papers=${catalog.papers.length} json=${jsonFiles.length} pdf=${pdfFiles.length}`
);
console.log(
  'sample:',
  catalog.papers.filter((p) => ['安徽', '福建', '北京'].includes(p.region)).slice(0, 6).map((p) => p.source)
);