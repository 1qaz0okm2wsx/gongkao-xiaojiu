#!/usr/bin/env node
/**
 * tools/fenbi-add-2027-catalog.mjs — 把已下载的 2027 国考行测 3 套卷登记进 历年试卷/题库/行测/catalog.json。
 *
 * 输入：
 *   .cache/xingce-2027-queue.json   3 套卷的 paperId/source/folder
 *   .cache/sheet-<id>.json          公开卷面结构（chapters/questionIds）
 *   历年试卷/题库/行测/国考/<卷别>/2027/*.json    已下载的完整 info+solutions+keypoints
 * 输出：更新 历年试卷/题库/行测/catalog.json（幂等；已存在 paperId 则跳过）
 */
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const CATALOG = join(LIBRARY, 'catalog.json');
const QUEUE = JSON.parse(readFileSync(join(REPO, '.cache', 'xingce-2027-queue.json'), 'utf8'));

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const existing = new Set(catalog.papers.map((p) => p.paperId));
let added = 0;

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

for (const item of QUEUE) {
  if (existing.has(item.paperId)) {
    console.log(`[2027-catalog] 已存在 ${item.paperId}，跳过`);
    continue;
  }
  const sheetPath = join(REPO, '.cache', `sheet-${item.paperId}.json`);
  if (!existsSync(sheetPath)) throw new Error(`缺少卷面结构: ${sheetPath}`);
  const sheet = JSON.parse(readFileSync(sheetPath, 'utf8'));

  const dir = join(LIBRARY, item.folder);
  const wantedBase = safeSegment(`${item.source}-${item.paperId}`);
  const wantedFile = join(dir, `${wantedBase}.json`);
  // 兼容早期文件名（多一个「卷」字）：只剩一个 JSON 时按 catalog 规范重命名
  if (!existsSync(wantedFile)) {
    const candidates = existsSync(dir)
      ? readdirSync(dir).filter((name) => name.endsWith('.json') && name.includes(String(item.paperId)))
      : [];
    if (candidates.length === 1) {
      renameSync(join(dir, candidates[0]), wantedFile);
      console.log(`[2027-catalog] 重命名 ${candidates[0]} -> ${wantedBase}.json`);
    } else {
      throw new Error(`找不到 2027 源 JSON: ${wantedFile}`);
    }
  }
  const bundle = JSON.parse(readFileSync(wantedFile, 'utf8').replace(/^﻿/, ''));
  const solutions = bundle.solutions?.solutions ?? [];
  if (solutions.length !== sheet.questionCount) {
    throw new Error(`题目数量 ${solutions.length} != 卷面 ${sheet.questionCount}`);
  }
  if (Array.isArray(bundle.keypoints) && bundle.keypoints.length !== sheet.questionCount) {
    throw new Error(`考点数量 ${bundle.keypoints.length} != 卷面 ${sheet.questionCount}`);
  }
  const ids = new Set(sheet.questionIds);
  for (const q of solutions) {
    if (!ids.has(q.id)) throw new Error(`题目 ${q.id} 不在卷面 questionIds 中`);
  }

  const chapters = (sheet.chapters ?? []).map((c) => ({
    name: c.name,
    questionCount: c.questionCount,
    ...(typeof c.time === 'number' ? { timeSeconds: c.time } : {}),
    ...(typeof c.presetScore === 'number' ? { presetScore: c.presetScore } : {}),
    ...(typeof c.desc === 'string' ? { desc: c.desc } : {})
  }));
  const rawDifficulty = Number(bundle.info?.paperMeta?.difficulty ?? sheet.difficulty);
  const entry = {
    paperId: item.paperId,
    combineKey: bundle.info?.combineKey ?? '',
    rawName: bundle.info?.name ?? item.rawName,
    year: item.year,
    group: item.group,
    region: item.region,
    folderRegion: item.region,
    difficulty: Number.isFinite(rawDifficulty) ? Math.round(rawDifficulty * 10) / 10 : 0,
    source: item.source,
    variant: item.variant,
    questionCount: sheet.questionCount,
    timeSeconds: sheet.time,
    chapters,
    questionIds: sheet.questionIds,
    folder: item.folder,
    pdfFile: `${wantedBase}.pdf`,
    labels: ['国考']
  };
  catalog.papers.push(entry);
  existing.add(item.paperId);
  added += 1;
  console.log(`[2027-catalog] 登记 ${item.source} · ${entry.questionCount} 题`);
}

if (added > 0) {
  catalog.totalPapers = catalog.papers.length;
  catalog.totalQuestions = catalog.papers.reduce((sum, p) => sum + (p.questionCount || 0), 0);
  catalog.generatedAt = new Date().toISOString();
  if (catalog.groups && typeof catalog.groups === 'object') {
    const groups = {};
    for (const p of catalog.papers) groups[p.group] = (groups[p.group] ?? 0) + 1;
    catalog.groups = groups;
  }
  writeFileSync(CATALOG, JSON.stringify(catalog, null, 1), 'utf8');
}
console.log(`[2027-catalog] 新增 ${added} 套，题库共 ${catalog.papers.length} 套 / ${catalog.totalQuestions} 题`);
