#!/usr/bin/env node
/**
 * tools/fenbi-shenlun-catalog.mjs — 生成历年试卷/题库/申论/catalog.json（真实元数据清单）。
 *
 * 只统计已下载的源 JSON：题量、材料数、图片数、难度、粉笔练习人数/平均分。
 * 不编造未下载的试卷。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const ROOT = resolve(arg('root', join(REPO, 'gongkao-app', '历年试卷', '题库', '申论')));
const QUEUE_FILE = resolve(arg('queue', join(REPO, '.cache', 'shenlun-queue.json')));
const OUT = resolve(arg('out', join(ROOT, 'catalog.json')));
const QUEUE = JSON.parse(readFileSync(QUEUE_FILE, 'utf8').replace(/^﻿/, ''));

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function countImg(html) {
  if (typeof html !== 'string') return 0;
  return (html.match(/<img\b/gi) ?? []).length;
}

const papers = [];
const groupStats = {};
let totalQuestions = 0;
let totalImages = 0;
let missing = 0;

for (const item of QUEUE) {
  const base = safeSegment(`${item.source}-${item.paperId}`);
  const file = join(ROOT, item.folder, `${base}.json`);
  if (!existsSync(file)) {
    missing += 1;
    continue;
  }
  const bundle = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const solutions = bundle.solutions?.solutions ?? [];
  const materials = bundle.solutions?.materials ?? [];
  // 导语母题（type=26 且 q2subQuestionIds 登记了子题）不是可作答题目：
  // 不计入卷面题量 / questionIds，否则卷面会多出一道没有答案的「假题」。
  const subsMap = bundle.solutions?.q2subQuestionIds ?? {};
  const answerable = solutions.filter((q) => {
    const subs = subsMap[String(q?.id)];
    return !(Number(q?.type) === 26 && Array.isArray(subs) && subs.length > 0);
  });
  let images = 0;
  for (const m of materials) images += countImg(m.content);
  for (const q of answerable) {
    images += countImg(q.content);
    for (const a of q.solutionAccessories ?? []) images += countImg(a.content);
  }
  const questionIds = answerable.map((q) => q.id);
  const refs = answerable.filter((q) => {
    const ref = (q.solutionAccessories ?? []).find((a) => a.label === 'reference');
    return ref && typeof ref.content === 'string' && ref.content.trim() !== '';
  }).length;
  const difficulty = Number(bundle.info?.paperMeta?.difficulty);
  const row = {
    paperId: item.paperId,
    rawName: bundle.info?.name ?? item.rawName,
    year: item.year,
    group: item.group,
    region: item.region,
    variant: item.variant,
    source: item.source,
    folder: item.folder,
    difficulty: Number.isFinite(difficulty) ? difficulty : null,
    questionCount: answerable.length,
    materialCount: materials.length,
    referenceCount: refs,
    imageCount: images,
    topic: bundle.info?.topic ?? '',
    exerciseCount: bundle.info?.paperMeta?.exerciseCount ?? null,
    averageScore: bundle.info?.paperMeta?.averageScore ?? null,
    questionIds,
    jsonFile: `${item.folder}/${base}.json`,
    pdfFile: `${item.folder}/${base}.pdf`
  };
  papers.push(row);
  totalQuestions += answerable.length;
  totalImages += images;
  const g = (groupStats[item.group] ??= { papers: 0, questions: 0 });
  g.papers += 1;
  g.questions += answerable.length;
}

const catalog = {
  generatedAt: new Date().toISOString(),
  sourcePage: 'https://spa.fenbi.com/shenlun',
  subject: 'shenlun',
  totalPapers: papers.length,
  totalQuestions,
  totalImages,
  groups: groupStats,
  papers
};
writeFileSync(OUT, JSON.stringify(catalog, null, 1), 'utf8');
console.log(
  `[shenlun-catalog] 试卷 ${papers.length}/${QUEUE.length}，题目 ${totalQuestions}，图片 ${totalImages}，缺失 ${missing}`
);
console.log('[shenlun-catalog] groups', JSON.stringify(groupStats));
