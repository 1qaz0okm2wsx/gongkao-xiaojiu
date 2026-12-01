#!/usr/bin/env node
/**
 * tools/fenbi-build-regional-catalog.mjs — 拉取粉笔所有真实地区卷目录（国考 / 省考 / 市考 / 选调 / 政法干警）。
 *
 * 只走公开接口，不需要登录：
 *   /api/xingce/comptroller/subLabels
 *   /api/xingce/comptroller/papers?labelId=...&pageSize=100&toPage=...
 *   /api/xingce/comptroller/papers/{id}/sheet
 *
 * 不包含「国考模拟题」「省考模拟题」两个模拟题标签（共 6669 套，非真题）。
 * 输出：
 *   gongkao-app/历年试卷/题库/行测/catalog.json
 *   gongkao-app/历年试卷/题库/行测/<考试类型>/<地区>/<年份>/ 目录（后续下载 PDF/JSON 使用）
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeName, fileNameOf, folderOf } from './fenbi-paper-naming.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const OUT = join(BASE, 'catalog.json');
const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
  accept: 'application/json',
  referer: 'https://www.fenbi.com/'
};
const MOCK_LABEL_IDS = new Set([2972, 2906]);

function fail(message) {
  console.error(`[fenbi-regional] ${message}`);
  process.exit(1);
}

async function getJson(url) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const res = await fetch(url, { headers: HEADERS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      if (attempt === 4) fail(`${url} 失败：${error instanceof Error ? error.message : String(error)}`);
      await new Promise((r) => setTimeout(r, 350 * attempt));
    }
  }
}

function groupOf(label) {
  if (label.id === 1) return { group: '国考', region: '国考', folderRegion: '国考' };
  if (label.name === '深圳市考' || label.name === '广州市考') {
    return { group: '市考', region: label.name.replace('市考', ''), folderRegion: label.name };
  }
  if (label.name === '选调') return { group: '选调', region: '选调', folderRegion: '选调' };
  if (label.name === '政法干警') return { group: '政法干警', region: '政法干警', folderRegion: '政法干警' };
  return { group: '省考', region: label.name, folderRegion: label.name };
}

function yearOf(rawName) {
  const match = /((?:19|20)\d{2})/.exec(rawName);
  if (match === null) fail(`无法提取年份: ${rawName}`);
  return Number(match[1]);
}

const labels = await getJson('https://tiku.fenbi.com/api/xingce/comptroller/subLabels');
if (!Array.isArray(labels)) fail('subLabels 不是数组');
const realLabels = labels.filter(
  (label) => Number(label.labelMeta?.paperCount ?? 0) > 0 && !MOCK_LABEL_IDS.has(label.id)
);
console.log(`[fenbi-regional] 真实地区标签 ${realLabels.length} 个，试卷总数约 ${realLabels.reduce((s, l) => s + l.labelMeta.paperCount, 0)}（含跨标签重复）`);

const byId = new Map();
for (const label of realLabels) {
  const { group, region, folderRegion } = groupOf(label);
  const total = Number(label.labelMeta?.paperCount ?? 0);
  const pages = Math.ceil(total / 100);
  for (let page = 0; page < pages; page += 1) {
    const data = await getJson(
      `https://tiku.fenbi.com/api/xingce/comptroller/papers?toPage=${page}&pageSize=100&labelId=${label.id}`
    );
    for (const paper of data.list ?? []) {
      if (byId.has(paper.id)) {
        const existing = byId.get(paper.id);
        if (!existing.labelIds.includes(label.id)) existing.labelIds.push(label.id);
        continue;
      }
      const yearMatch = /((?:19|20)\d{2})/.exec(paper.name);
      if (yearMatch === null) fail(`无法提取年份: ${paper.name}`);
      byId.set(paper.id, {
        paperId: paper.id,
        combineKey: paper.combineKey,
        rawName: paper.name,
        year: Number(yearMatch[1]),
        group,
        region,
        folderRegion,
        labelIds: [label.id],
        difficulty: Math.round(Number(paper.paperMeta?.difficulty ?? 0) * 10) / 10,
        order: byId.size
      });
    }
    console.log(`  [${group}/${region}] ${page + 1}/${pages} 页，累计 ${byId.size} 套`);
  }
}

console.log(`[fenbi-regional] 去重后 ${byId.size} 套，开始拉卷面结构…`);
const papers = [...byId.values()];
let done = 0;
const concurrency = 8;
let cursor = 0;
const workers = Array.from({ length: concurrency }, async () => {
  while (true) {
    const index = cursor;
    cursor += 1;
    const paper = papers[index];
    if (paper === undefined) return;
    const sheet = await getJson(
      `https://tiku.fenbi.com/api/xingce/comptroller/papers/${paper.paperId}/sheet`
    );
    const chapters = Array.isArray(sheet.chapters) ? sheet.chapters : [];
    if (chapters.length === 0) fail(`试卷 ${paper.paperId} 无章节`);
    const chapterTotal = chapters.reduce((sum, c) => sum + c.questionCount, 0);
    if (chapterTotal !== sheet.questionCount) fail(`试卷 ${paper.paperId} 章节题量不符`);
    if (!Array.isArray(sheet.questionIds) || sheet.questionIds.length !== sheet.questionCount) {
      fail(`试卷 ${paper.paperId} questionIds 不符`);
    }
    const year = yearOf(paper.rawName);
    const parsed = composeName({ group: paper.group, year, region: paper.region, rawName: paper.rawName });
    paper.year = year;
    paper.source = parsed.source;
    paper.variant = parsed.variant;
    paper.region = parsed.region;
    paper.questionCount = sheet.questionCount;
    paper.timeSeconds = sheet.time;
    paper.chapters = chapters.map((c) => ({
      name: c.name,
      questionCount: c.questionCount,
      timeSeconds: c.time,
      presetScore: c.presetScore,
      desc: c.desc
    }));
    paper.questionIds = sheet.questionIds;
    paper.folder = folderOf({
      group: paper.group,
      year: paper.year,
      region: paper.region,
      rawName: paper.rawName,
    });
    paper.pdfFile = fileNameOf({ source: paper.source, paperId: paper.paperId });
    done += 1;
    if (done % 50 === 0 || done === papers.length) console.log(`  卷面 ${done}/${papers.length}`);
  }
});
await Promise.all(workers);

papers.sort(
  (a, b) =>
    a.group.localeCompare(b.group, 'zh-CN') ||
    a.region.localeCompare(b.region, 'zh-CN') ||
    b.year - a.year ||
    a.paperId - b.paperId
);

// source 唯一性：不再用「… 2」兜底编号（看不出是哪套卷），重名时直接报出原始卷名，
// 由 fenbi-paper-naming.mjs 补规则后重跑。
const bySource = new Map();
for (const paper of papers) {
  const list = bySource.get(paper.source) ?? [];
  list.push(paper);
  bySource.set(paper.source, list);
}
const duplicateSources = [...bySource.entries()].filter(([, list]) => list.length > 1);
if (duplicateSources.length > 0) {
  console.error(
    duplicateSources
      .slice(0, 20)
      .map(([source, list]) => `${source}\n  ← ${list.map((p) => `${p.paperId}:${p.rawName}`).join('\n  ← ')}`)
      .join('\n')
  );
  fail(`有 ${duplicateSources.length} 个重名卷，请先补充 tools/fenbi-paper-naming.mjs 的卷别规则`);
}

for (const paper of papers) {
  delete paper.order;
  delete paper.labelIds;
  mkdirSync(join(BASE, paper.folder), { recursive: true });
}

const groups = {};
for (const paper of papers) groups[paper.group] = (groups[paper.group] ?? 0) + 1;
writeFileSync(
  OUT,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      sourcePage: 'https://www.fenbi.com/spa/tiku/guide/realTest/xingce/xingce',
      totalPapers: papers.length,
      totalQuestions: papers.reduce((sum, p) => sum + p.questionCount, 0),
      groups,
      papers
    },
    null,
    2
  ) + '\n',
  'utf8'
);
console.log(`[fenbi-regional] wrote ${OUT}`);
console.log(`  套数=${papers.length} 题量=${papers.reduce((s, p) => s + p.questionCount, 0)} groups=${JSON.stringify(groups)}`);