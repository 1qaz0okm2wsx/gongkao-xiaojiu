#!/usr/bin/env node
/**
 * tools/fenbi-build-paper-catalog.mjs — 拉取粉笔国考行测 36 套历年试卷的公开元数据与卷面结构。
 *
 * 只访问公开接口，不需要登录态：
 * - /api/xingce/comptroller/papers?toPage=0&pageSize=100&labelId=1
 * - /api/xingce/comptroller/papers/{paperId}/sheet
 *
 * 输出：gongkao-app/历年试卷/题库/.build/national-export/catalog.json（题库内构建缓存）
 * 注意：现行 768 套目录以 tools/fenbi-build-regional-catalog.mjs 生成的 历年试卷/题库/行测/catalog.json 为准；
 * 本脚本只用于单独复核国考 36 套的公开元数据，不再写题库之外的目录。
 * 清洗规则：去掉「国家公务员录用考试《行测》题」「网友回忆版」等粉笔/回忆标记，
 * 只保留「年份 + 国考 + 卷别」；题干内容与答案不在此脚本处理。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(REPO, 'gongkao-app', '历年试卷', '题库', '.build', 'national-export');
const OUT = join(OUT_DIR, 'catalog.json');
const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
  accept: 'application/json',
  referer: 'https://www.fenbi.com/'
};

function fail(message) {
  console.error(`[fenbi-paper-catalog] ${message}`);
  process.exit(1);
}

async function getJson(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) fail(`${url} -> HTTP ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    fail(`${url} 返回不是 JSON: ${text.slice(0, 200)}`);
  }
}

function variantOf(rawName) {
  if (rawName.includes('行政执法卷')) return '行政执法卷';
  if (rawName.includes('地市级')) return '地市级';
  if (rawName.includes('副省级')) return '副省级';
  if (rawName.includes('省部级')) return '省部级';
  return '';
}

function slugOf(paper) {
  const variant = { 行政执法卷: 'xingzhengzhifa', 地市级: 'dishiji', 副省级: 'fushengji', 省部级: 'shengbuji' }[paper.variant] ?? 'xingce';
  return `${paper.year}-guokao-${variant}`;
}

const list = await getJson('https://tiku.fenbi.com/api/xingce/comptroller/papers?toPage=0&pageSize=100&labelId=1');
if (!Array.isArray(list.list) || list.list.length !== 36) {
  fail(`期望 36 套试卷，实际 ${list.list?.length}`);
}

const papers = [];
for (const [index, item] of list.list.entries()) {
  const sheet = await getJson(`https://tiku.fenbi.com/api/xingce/comptroller/papers/${item.id}/sheet`);
  const yearMatch = /^(\d{4})年/.exec(item.name);
  if (yearMatch === null) fail(`无法从试卷名提取年份: ${item.name}`);
  const year = Number(yearMatch[1]);
  const variant = variantOf(item.name);
  const chapters = Array.isArray(sheet.chapters) ? sheet.chapters : [];
  if (chapters.length === 0) fail(`试卷 ${item.id} 没有章节结构`);
  const chapterTotal = chapters.reduce((sum, c) => sum + c.questionCount, 0);
  if (chapterTotal !== sheet.questionCount) {
    fail(`试卷 ${item.id} 章节题量 ${chapterTotal} != 总题量 ${sheet.questionCount}`);
  }
  if (!Array.isArray(sheet.questionIds) || sheet.questionIds.length !== sheet.questionCount) {
    fail(`试卷 ${item.id} questionIds 数量与题量不一致`);
  }
  const paper = {
    paperId: item.id,
    combineKey: item.combineKey,
    rawName: item.name,
    source: `${year} 国考${variant === '' ? ' 行测' : ` ${variant}`}`,
    year,
    region: '国考',
    examType: '国考',
    variant,
    difficulty: Math.round(Number(item.paperMeta?.difficulty ?? 0) * 10) / 10,
    questionCount: sheet.questionCount,
    timeSeconds: sheet.time,
    chapters: chapters.map((c) => ({
      name: c.name,
      questionCount: c.questionCount,
      timeSeconds: c.time,
      presetScore: c.presetScore,
      desc: c.desc
    })),
    questionIds: sheet.questionIds,
    pdfFile: `${slugOf({ year, variant })}.pdf`,
    order: index
  };
  papers.push(paper);
  console.log(`[${String(index + 1).padStart(2, '0')}/36] ${paper.source} · ${paper.questionCount} 题 · 难度 ${paper.difficulty}`);
}

papers.sort((a, b) => b.year - a.year || a.order - b.order);
for (const p of papers) delete p.order;
const sources = papers.map((p) => p.source);
if (new Set(sources).size !== sources.length) fail('清洗后的试卷 source 有重复');

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(
  OUT,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      sourcePage: 'https://www.fenbi.com/spa/tiku/guide/realTest/xingce/xingce',
      totalQuestionCount: papers.reduce((sum, p) => sum + p.questionCount, 0),
      papers
    },
    null,
    2
  ) + '\n',
  'utf8'
);
console.log(`[fenbi-paper-catalog] wrote ${OUT} (${papers.length} papers, ${papers.reduce((s, p) => s + p.questionCount, 0)} questions)`);