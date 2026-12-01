#!/usr/bin/env node
/**
 * tools/fenbi-catalog-add.mjs — 把新下载的粉笔行测卷增量登记进 历年试卷/题库/行测/catalog.json。
 *
 * 输入：--queue <json>  [{ paperId, subject:'xingce', rawName, year, group, region, folder, source, variant, labelName }]
 * 行为：
 *   - catalog 已有 paperId → 跳过（幂等）；
 *   - 拉公开卷面 /api/xingce/comptroller/papers/{id}/sheet 校验题量/questionIds/章节；
 *   - 校验已下载 JSON 的 info+solutions+keypoints；
 *   - 文件名不符合 <source>-<paperId>.json 时按规范重命名；
 *   - 追加 catalog 条目并更新 totalPapers/totalQuestions/groups。
 */
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const CATALOG = join(LIBRARY, 'catalog.json');
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const QUEUE_FILE = resolve(arg('queue', join(REPO, '.cache', 'fenbi-update', 'pending-xingce.json')));
const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
  accept: 'application/json',
  referer: 'https://www.fenbi.com/'
};

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

async function getJson(url, attempt = 1) {
  try {
    const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (error) {
    if (attempt >= 4) throw error;
    await new Promise((r) => setTimeout(r, 400 * attempt));
    return getJson(url, attempt + 1);
  }
}

const queue = JSON.parse(readFileSync(QUEUE_FILE, 'utf8').replace(/^﻿/, ''));
const entries = (Array.isArray(queue) ? queue : queue.papers).filter((p) => (p.subject ?? 'xingce') === 'xingce');
if (entries.length === 0) {
  console.log('[catalog-add] 队列中没有行测卷，跳过');
  process.exit(0);
}

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8').replace(/^﻿/, ''));
const existing = new Set(catalog.papers.map((p) => p.paperId));
let added = 0;

for (const item of entries) {
  if (existing.has(item.paperId)) {
    console.log(`[catalog-add] 已存在 ${item.paperId}，跳过`);
    continue;
  }
  const sheet = await getJson(`https://tiku.fenbi.com/api/xingce/comptroller/papers/${item.paperId}/sheet`);
  const chapters = Array.isArray(sheet.chapters) ? sheet.chapters : [];
  const chapterTotal = chapters.reduce((sum, c) => sum + Number(c.questionCount ?? 0), 0);
  if (chapterTotal !== sheet.questionCount) {
    throw new Error(`试卷 ${item.paperId} 章节题量 ${chapterTotal} != ${sheet.questionCount}`);
  }
  if (!Array.isArray(sheet.questionIds) || sheet.questionIds.length !== sheet.questionCount) {
    throw new Error(`试卷 ${item.paperId} questionIds 数量不符`);
  }

  const dir = join(LIBRARY, item.folder);
  const wantedBase = safeSegment(`${item.source}-${item.paperId}`);
  const wantedFile = join(dir, `${wantedBase}.json`);
  if (!existsSync(wantedFile)) {
    const candidates = existsSync(dir)
      ? readdirSync(dir).filter((name) => name.endsWith('.json') && name.includes(String(item.paperId)))
      : [];
    if (candidates.length === 1) {
      renameSync(join(dir, candidates[0]), wantedFile);
      console.log(`[catalog-add] 重命名 ${candidates[0]} -> ${wantedBase}.json`);
    } else {
      throw new Error(`找不到源 JSON: ${wantedFile}`);
    }
  }
  const bundle = JSON.parse(readFileSync(wantedFile, 'utf8').replace(/^﻿/, ''));
  const solutions = bundle.solutions?.solutions ?? [];
  if (solutions.length !== sheet.questionCount) {
    throw new Error(`题目数量 ${solutions.length} != 卷面 ${sheet.questionCount}（${item.source}）`);
  }
  if (Array.isArray(bundle.keypoints) && bundle.keypoints.length !== sheet.questionCount) {
    throw new Error(`考点数量 ${bundle.keypoints.length} != 卷面 ${sheet.questionCount}（${item.source}）`);
  }
  const ids = new Set(sheet.questionIds);
  for (const q of solutions) {
    if (!ids.has(q.id)) throw new Error(`题目 ${q.id} 不在卷面 questionIds 中（${item.source}）`);
  }

  const rawDifficulty = Number(bundle.info?.paperMeta?.difficulty ?? item.difficulty ?? 0);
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
    variant: item.variant ?? '',
    questionCount: sheet.questionCount,
    timeSeconds: sheet.time,
    chapters: chapters.map((c) => ({
      name: c.name,
      questionCount: c.questionCount,
      ...(typeof c.time === 'number' ? { timeSeconds: c.time } : {}),
      ...(typeof c.presetScore === 'number' ? { presetScore: c.presetScore } : {}),
      ...(typeof c.desc === 'string' ? { desc: c.desc } : {})
    })),
    questionIds: sheet.questionIds,
    folder: item.folder,
    pdfFile: `${wantedBase}.pdf`,
    labels: [item.labelName ?? item.group]
  };
  const duplicateSource = catalog.papers.find(
    (p) => p.source === item.source && p.paperId !== item.paperId
  );
  if (duplicateSource !== undefined) {
    throw new Error(
      `卷名「${item.source}」与已有 paperId=${duplicateSource.paperId} 重名；请补充 tools/fenbi-paper-naming.mjs 的卷别规则后重试`
    );
  }
  catalog.papers.push(entry);
  existing.add(item.paperId);
  added += 1;
  console.log(`[catalog-add] 登记 ${item.source} · ${entry.questionCount} 题`);
}

if (added > 0) {
  catalog.totalPapers = catalog.papers.length;
  catalog.totalQuestions = catalog.papers.reduce((sum, p) => sum + Number(p.questionCount ?? 0), 0);
  catalog.generatedAt = new Date().toISOString();
  if (catalog.groups && typeof catalog.groups === 'object') {
    const groups = {};
    for (const p of catalog.papers) groups[p.group] = (groups[p.group] ?? 0) + 1;
    catalog.groups = groups;
  }
  writeFileSync(CATALOG, JSON.stringify(catalog, null, 1), 'utf8');
}
console.log(`[catalog-add] 新增 ${added} 套，题库共 ${catalog.papers.length} 套 / ${catalog.totalQuestions} 题位`);
