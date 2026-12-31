#!/usr/bin/env node
/**
 * tools/fenbi-enumerate.mjs — 枚举粉笔公开题库目录（行测 / 申论），供一键更新器做差异比对。
 *
 * 只访问公开列表接口，不下载题目、不需要登录：
 *   行测：/api/xingce/comptroller/subLabels + /papers
 *   申论：/api/shenlun/comptroller/subLabels + /papers
 *
 * 输出：<out-dir>/enumerated-<subject>.json
 *   { generatedAt, subject, labels:[...], papers:[...] }
 * 行测论文条目带 source/folder/year/group/region/variant（新卷按命名规则计算，
 * 已有卷优先沿用 catalog 的稳定命名，避免目录漂移）。
 *
 * 用法：node tools/fenbi-enumerate.mjs [--subject all|xingce|shenlun] [--out-dir .cache/fenbi-update]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeName, folderOf } from './fenbi-paper-naming.mjs';
import { planShenlunPapers } from './fenbi-shenlun-naming.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(REPO, 'gongkao-app');
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const SUBJECT = arg('subject', 'all');
const OUT_DIR = resolve(arg('out-dir', join(REPO, '.cache', 'fenbi-update')));
mkdirSync(OUT_DIR, { recursive: true });

const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
  accept: 'application/json',
  referer: 'https://www.fenbi.com/'
};
const MOCK_LABEL_IDS = new Set([2972, 2906]);

async function getJson(url, attempt = 1) {
  try {
    const res = await fetch(url, {
      headers: HEADERS,
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (error) {
    if (attempt >= 4) throw new Error(`${url} 失败: ${error instanceof Error ? error.message : String(error)}`);
    await new Promise((r) => setTimeout(r, 400 * attempt));
    return getJson(url, attempt + 1);
  }
}

function readJsonIfExists(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return fallback;
  }
}

async function fetchAllPapers(subject, label) {
  const total = Number(label.labelMeta?.paperCount ?? 0);
  const pages = Math.max(1, Math.ceil(total / 100));
  const out = [];
  for (let page = 0; page < pages; page += 1) {
    const url =
      `https://tiku.fenbi.com/api/${subject}/comptroller/papers?toPage=${page}&pageSize=100&labelId=${label.id}` +
      `&t=${Date.now()}`;
    const data = await getJson(url);
    for (const paper of data.list ?? []) out.push(paper);
    if ((data.list ?? []).length === 0) break;
  }
  // V-7：实际拿到的数量必须与 labelMeta.paperCount 对得上，少拿的卷不能静默丢失
  if (total > 0 && out.length < total) {
    throw new Error(
      `枚举不完整（${label.name}）：paperCount=${total}，实际取到 ${out.length} 套（pageSize=100 可能被服务端截断）`
    );
  }
  return out;
}

function xingceGroupOf(label) {
  if (label.id === 1) return { group: '国考', region: '国考', folderRegion: '国考' };
  if (label.name === '深圳市考' || label.name === '广州市考') {
    return { group: '市考', region: label.name.replace('市考', ''), folderRegion: label.name };
  }
  if (label.name === '选调') return { group: '选调', region: '选调', folderRegion: '选调' };
  if (label.name === '政法干警') return { group: '政法干警', region: '政法干警', folderRegion: '政法干警' };
  return { group: '省考', region: label.name, folderRegion: label.name };
}

function yearOf(rawName) {
  const match = /((?:19|20)\d{2})/.exec(String(rawName ?? ''));
  return match === null ? 0 : Number(match[1]);
}

async function enumerateXingce() {
  const labels = await getJson('https://tiku.fenbi.com/api/xingce/comptroller/subLabels?t=' + Date.now());
  if (!Array.isArray(labels)) throw new Error('行测 subLabels 不是数组');
  const realLabels = labels.filter(
    (label) => Number(label.labelMeta?.paperCount ?? 0) > 0 && !MOCK_LABEL_IDS.has(label.id)
  );
  const catalogPath = join(APP, '历年试卷', '题库', '行测', 'catalog.json');
  const catalog = readJsonIfExists(catalogPath, { papers: [] });
  const catalogById = new Map((catalog.papers ?? []).map((p) => [p.paperId, p]));

  const byId = new Map();
  for (const label of realLabels) {
    const groupInfo = xingceGroupOf(label);
    const list = await fetchAllPapers('xingce', label);
    for (const paper of list) {
      if (byId.has(paper.id)) {
        byId.get(paper.id).labelIds.push(label.id);
        continue;
      }
      const year = yearOf(paper.name);
      if (year === 0) throw new Error(`无法从卷名提取年份: ${paper.name}`);
      const composed = composeName({
        group: groupInfo.group,
        year,
        region: groupInfo.region,
        rawName: paper.name
      });
      const stable = catalogById.get(paper.id);
      byId.set(paper.id, {
        paperId: paper.id,
        subject: 'xingce',
        rawName: stable?.rawName ?? paper.name,
        combineKey: paper.combineKey,
        year: stable?.year ?? year,
        group: stable?.group ?? groupInfo.group,
        region: stable?.region ?? composed.region,
        folderRegion: stable?.folderRegion ?? groupInfo.folderRegion,
        folder:
          stable?.folder ??
          folderOf({
            group: groupInfo.group,
            year,
            region: composed.region,
            rawName: paper.name
          }),
        source: stable?.source ?? composed.source,
        variant: stable?.variant ?? composed.variant,
        difficulty:
          stable?.difficulty ?? Math.round(Number(paper.paperMeta?.difficulty ?? 0) * 10) / 10,
        questionCount: stable?.questionCount ?? null,
        labelId: label.id,
        labelName: label.name,
        labelIds: [label.id],
        inCatalog: stable !== undefined
      });
    }
    console.log(`[enumerate] 行测 ${label.name} ${list.length} 套，累计 ${byId.size}`);
  }
  return {
    generatedAt: new Date().toISOString(),
    subject: 'xingce',
    labels: realLabels.map((l) => ({ id: l.id, name: l.name, paperCount: l.labelMeta?.paperCount ?? 0 })),
    papers: [...byId.values()]
  };
}

async function enumerateShenlun() {
  const labels = await getJson('https://tiku.fenbi.com/api/shenlun/comptroller/subLabels?t=' + Date.now());
  if (!Array.isArray(labels)) throw new Error('申论 subLabels 不是数组');
  const raw = [];
  for (const label of labels) {
    const list = await fetchAllPapers('shenlun', label);
    for (const paper of list) {
      raw.push({
        paperId: paper.id,
        name: paper.name,
        date: paper.date,
        combineKey: paper.combineKey,
        difficulty: paper.paperMeta?.difficulty ?? null,
        labelId: label.id,
        labelName: label.name
      });
    }
    console.log(`[enumerate] 申论 ${label.name} ${list.length} 套，累计 ${raw.length}`);
  }
  const planned = planShenlunPapers(raw);
  const queuePath = join(REPO, '.cache', 'shenlun-queue.json');
  const oldQueue = readJsonIfExists(queuePath, []);
  const oldById = new Map((Array.isArray(oldQueue) ? oldQueue : []).map((p) => [p.paperId, p]));
  const papers = planned.map((p) => {
    const old = oldById.get(p.paperId);
    return { ...p, subject: 'shenlun', inCatalog: old !== undefined };
  });
  return {
    generatedAt: new Date().toISOString(),
    subject: 'shenlun',
    labels: labels.map((l) => ({ id: l.id, name: l.name, paperCount: l.labelMeta?.paperCount ?? 0 })),
    papers
  };
}

const subjects = SUBJECT === 'all' ? ['xingce', 'shenlun'] : [SUBJECT];
if (!['all', 'xingce', 'shenlun'].includes(SUBJECT)) {
  console.error('--subject 只能是 all / xingce / shenlun');
  process.exit(2);
}
const summary = {};
for (const subject of subjects) {
  const result = subject === 'xingce' ? await enumerateXingce() : await enumerateShenlun();
  const file = join(OUT_DIR, `enumerated-${subject}.json`);
  writeFileSync(file, JSON.stringify(result, null, 1), 'utf8');
  summary[subject] = { papers: result.papers.length, file };
  console.log(`[enumerate] ${subject} 共 ${result.papers.length} 套 -> ${file}`);
}
writeFileSync(join(OUT_DIR, 'enumerate-summary.json'), JSON.stringify(summary, null, 1), 'utf8');
