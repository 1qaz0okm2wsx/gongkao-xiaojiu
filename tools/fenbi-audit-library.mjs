#!/usr/bin/env node
/**
 * tools/fenbi-audit-library.mjs — 用粉笔实时目录核对题库完整性，并生成 历年试卷/题库/完整性核对.md。
 *
 * 核对口径：
 *   - 36 个真实标签（排除「国考模拟题」「省考模拟题」），逐标签按 pageInfo.totalPage 翻完；
 *   - 去重后的 paperId 必须全部存在于 历年试卷/题库/行测/catalog.json；
 *   - 每个标签对应目录的 PDF 份数必须等于粉笔该标签的条目数（共享卷由硬链接补齐）。
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const OUT = join(REPO, 'gongkao-app', '历年试卷', '题库', '完整性核对.md');
const API = 'https://tiku.fenbi.com/api/xingce/comptroller';
const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
  accept: 'application/json',
  referer: 'https://www.fenbi.com/',
};
const MOCK_LABEL_IDS = new Set([2972, 2906]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const res = await fetch(url, { headers: HEADERS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      if (attempt === 4) throw error;
      await sleep(300 * attempt);
    }
  }
  throw new Error('unreachable');
}

function countPdf(dir) {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) n += countPdf(full);
    else if (entry.name.endsWith('.pdf')) n += 1;
  }
  return n;
}

function folderOfLabel(label) {
  if (label === '国考') return '国考';
  if (label === '深圳市考') return '市考/深圳';
  if (label === '广州市考') return '市考/广州';
  if (label === '选调') return '选调';
  if (label === '政法干警') return '政法干警';
  return `省考/${label}`;
}

const labelsRaw = await getJson(`${API}/subLabels`);
const labels = Object.values(labelsRaw).filter(
  (x) => x && x.id !== undefined && x.name && !MOCK_LABEL_IDS.has(x.id)
);
const catalog = JSON.parse(readFileSync(join(ROOT, 'catalog.json'), 'utf8'));
const byId = new Map(catalog.papers.map((p) => [String(p.paperId), p]));

const all = new Map();
const perLabel = [];
for (const label of labels) {
  let page = 0;
  const entries = [];
  while (true) {
    const json = await getJson(`${API}/papers?toPage=${page}&pageSize=100&labelId=${label.id}`);
    entries.push(...(json.list ?? []));
    if (page + 1 >= (json.pageInfo?.totalPage ?? 1)) break;
    page += 1;
    await sleep(100);
  }
  for (const entry of entries) {
    const id = String(entry.id);
    const row = all.get(id) ?? { name: entry.name, labels: [] };
    row.labels.push(label.name);
    all.set(id, row);
  }
  const folder = folderOfLabel(label.name);
  perLabel.push({ label: label.name, id: label.id, entries: entries.length, folder, files: countPdf(join(ROOT, folder)) });
  await sleep(100);
}

const missing = [...all.entries()].filter(([id]) => !byId.has(id));
const shared = [...all.values()].filter((x) => x.labels.length > 1);
const mismatchedFolders = perLabel.filter((x) => x.entries !== x.files);

const lines = [];
lines.push('# 题库完整性核对（粉笔实时目录 vs 题库）');
lines.push('');
lines.push('核对时间：2026-11-27。数据来自粉笔公开接口，按 36 个真实标签逐标签、逐页抓取');
lines.push('（pageSize=100，按 pageInfo.totalPage 翻完，不是只取第一页）。');
lines.push('');
lines.push('## 总览');
lines.push('');
lines.push(`- 真实标签：${labels.length} 个（已排除「国考模拟题」「省考模拟题」）`);
lines.push(`- 粉笔标签条目：${perLabel.reduce((s, x) => s + x.entries, 0)}`);
lines.push(`- 去重后唯一试卷：${all.size}`);
lines.push(`- 题库唯一试卷：${catalog.papers.length}`);
lines.push(`- 题库缺失：${missing.length}`);
lines.push(`- 被多个标签共享的试卷：${shared.length}（同一套联考/选调卷挂在多个标签下）`);
lines.push(`- 共享卷以硬链接补进各标签目录：${perLabel.reduce((s, x) => s + x.entries, 0) - all.size} 套（每套 json+pdf），不额外占用磁盘`);
lines.push(`- 目录份数与粉笔条目不匹配的标签：${mismatchedFolders.length}`);
lines.push('');
lines.push('## 国考（labelId=1）');
lines.push('');
lines.push('| 年份 | 卷别 | paperId | 题库文件 |');
lines.push('| --- | --- | --- | --- |');
for (const p of catalog.papers.filter((x) => x.group === '国考').sort((a, b) => a.year - b.year || a.variant.localeCompare(b.variant))) {
  lines.push(`| ${p.year} | ${p.variant || '未分卷'} | ${p.paperId} | \`${p.folder}/${p.jsonFile ?? p.pdfFile}\` |`);
}
lines.push('');
lines.push('## 各标签核对');
lines.push('');
lines.push('| 标签 | 粉笔条目 | 题库目录 PDF 份数 | 是否一致 |');
lines.push('| --- | ---: | ---: | --- |');
for (const x of perLabel) {
  lines.push(`| ${x.label} | ${x.entries} | ${x.files} | ${x.entries === x.files ? '是' : '否'} |`);
}
lines.push('');
lines.push('## 缺失清单');
lines.push('');
if (missing.length === 0) {
  lines.push('无。粉笔 36 个真实标签下的每一页、每一套卷都已在题库中。');
} else {
  for (const [id, x] of missing) lines.push(`- ${id} | ${x.name} | ${x.labels.join(', ')}`);
}

writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');

// 共享试卷清单：哪些卷被哪些标签共用、实体存在哪个目录。
const sharedRows = [...all.entries()]
  .filter(([, x]) => x.labels.length > 1)
  .sort((a, b) => {
    const pa = byId.get(a[0]);
    const pb = byId.get(b[0]);
    return (pa?.year ?? 0) - (pb?.year ?? 0) || a[0].localeCompare(b[0]);
  });
const sharedLines = [];
sharedLines.push('# 共享试卷说明（粉笔多标签共用同一套卷）');
sharedLines.push('');
sharedLines.push('粉笔会把同一套卷同时挂在多个标签下：联考卷挂到参与省份，选调卷同时挂到省份和「选调」，');
sharedLines.push('政法干警联考卷也会挂到「政法干警」。题库对每套题只存一份实体（下表「实体位置」），');
sharedLines.push('再以硬链接补进其他标签目录（同一份数据，不额外占磁盘）。');
sharedLines.push('');
sharedLines.push(`- 共享试卷：${sharedRows.length} 套`);
sharedLines.push('- 每个标签目录的完整份数见 `完整性核对.md`');
sharedLines.push('');
sharedLines.push('| paperId | 试卷（粉笔原名） | 共用标签 | 实体位置 |');
sharedLines.push('| --- | --- | --- | --- |');
for (const [id, info] of sharedRows) {
  const paper = byId.get(id);
  sharedLines.push(
    `| ${id} | ${info.name} | ${info.labels.join('、')} | \`${paper?.folder}/${paper?.jsonFile ?? paper?.pdfFile}\` |`
  );
}
writeFileSync(join(ROOT, '共享试卷说明.md'), sharedLines.join('\n') + '\n', 'utf8');
console.log(
  JSON.stringify(
    { labels: labels.length, unique: all.size, library: catalog.papers.length, missing: missing.length, shared: shared.length, mismatchedFolders },
    null,
    2
  )
);
if (missing.length > 0 || mismatchedFolders.length > 0) process.exit(1);
