#!/usr/bin/env node
/**
 * tools/fenbi-build-category-catalog.mjs — 从已下载的分类 JSON 直接生成历年试卷 catalog。
 *
 * 只读取本地源 JSON + 粉笔公开卷面接口（行测 sheet），不写数据库、不修改题目文件。
 * 目录规则即粉笔筛选结构：
 *   行测/<分类>/<年份>/...            国考/国考模拟题/省考模拟题/安徽/.../选调
 *   行测/省考模拟题/<二级分类>/<年份>/  通用卷/西藏/上海/...
 *
 * 同一 paperId 可能出现在多个分类（推荐/国考、省考模拟题/安徽），catalog 只保留一条，
 * 用 categories 记录全部归属，UI 按分类筛选时不会重复计数。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(REPO, 'gongkao-app');
const LIBRARY = join(APP, '历年试卷', '题库');
const CACHE = join(REPO, '.cache', 'fenbi-category', 'sheets');
mkdirSync(CACHE, { recursive: true });

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const SUBJECT = arg('subject', 'all');
const LIMIT = Number(arg('limit', '0'));
const CONCURRENCY = Number(arg('concurrency', '6'));

const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
  accept: 'application/json',
  referer: 'https://www.fenbi.com/'
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.build') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'catalog.json') out.push(full);
  }
  return out;
}

function parseFile(file, root) {
  const rel = relative(root, file).split(sep).filter(Boolean);
  const fileName = rel[rel.length - 1];
  const match = /^(.*)-(\d+)\.json$/.exec(fileName);
  if (!match) return null;
  const folder = rel.slice(0, -1);
  if (folder[0] === '推荐补充') return null;
  let category = folder[0] ?? '';
  let subCategory = '';
  let year = 0;
  if (category === '省考模拟题' && folder.length >= 3) {
    subCategory = folder[1] ?? '';
    year = Number(folder[2]);
  } else {
    year = Number(folder[folder.length - 1]);
  }
  if (!Number.isFinite(year)) year = 0;
  return {
    paperId: Number(match[2]),
    source: match[1],
    category,
    subCategory,
    year,
    folder: folder.join('/'),
    file
  };
}

function variantOf(name) {
  if (/行政执法/.test(name)) return '行政执法';
  if (/副省级|省部级/.test(name)) return '副省级';
  if (/地市级/.test(name)) return '地市级';
  return '';
}

function taxonomy(category, rawName) {
  if (category === '推荐') return { group: '国考', region: '国考' };
  if (category === '国考' || category === '国考模拟题') return { group: '国考', region: '国考' };
  if (category === '省考模拟题') return { group: '省考', region: '省考模拟题' };
  if (category === '深圳市考') return { group: '市考', region: '深圳' };
  if (category === '广州市考') return { group: '市考', region: '广州' };
  if (category === '选调') return { group: '选调', region: '选调' };
  if (category === '政法干警') return { group: '政法干警', region: '政法干警' };
  if (/^(安徽|北京|福建|甘肃|广东|广西|贵州|海南|河北|河南|黑龙江|湖北|湖南|吉林|江苏|江西|辽宁|内蒙古|宁夏|青海|山东|山西|陕西|上海|四川|天津|西藏|新疆|云南|浙江|重庆|深圳)$/.test(category)) {
    return { group: '省考', region: category };
  }
  return { group: '省考', region: category || rawName };
}

async function fetchSheet(paperId) {
  const cacheFile = join(CACHE, `xingce-${paperId}.json`);
  if (existsSync(cacheFile)) {
    try {
      return JSON.parse(readFileSync(cacheFile, 'utf8'));
    } catch {
      /* refetch */
    }
  }
  const url = `https://tiku.fenbi.com/api/xingce/comptroller/papers/${paperId}/sheet`;
  let lastError = null;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      writeFileSync(cacheFile, JSON.stringify(data), 'utf8');
      return data;
    } catch (error) {
      lastError = error;
      await sleep(500 * attempt * attempt + Math.random() * 300);
    }
  }
  throw lastError ?? new Error('sheet fetch failed');
}

async function buildXingce() {
  const root = join(LIBRARY, '行测');
  const files = walk(root);
  console.log(`[catalog] 行测 JSON 文件 ${files.length}`);
  const byId = new Map();
  for (const file of files) {
    const parsed = parseFile(file, root);
    if (parsed === null) continue;
    const existing = byId.get(parsed.paperId);
    if (existing === undefined) {
      byId.set(parsed.paperId, {
        ...parsed,
        categories: [parsed.category],
        subCategories: parsed.subCategory === '' ? [] : [parsed.subCategory],
        primary: parsed.category
      });
    } else {
      if (!existing.categories.includes(parsed.category)) existing.categories.push(parsed.category);
      if (parsed.subCategory !== '' && !existing.subCategories.includes(parsed.subCategory)) {
        existing.subCategories.push(parsed.subCategory);
      }
      if (existing.category === '推荐' && parsed.category !== '推荐') {
        existing.category = parsed.category;
        existing.subCategory = parsed.subCategory;
        existing.folder = parsed.folder;
        existing.source = parsed.source;
      }
    }
  }
  const papers = [...byId.values()];
  const selected = LIMIT > 0 ? papers.slice(0, LIMIT) : papers;
  console.log(`[catalog] 行测唯一试卷 ${byId.size}，开始读取卷面（并发 ${CONCURRENCY}）`);
  const entries = [];
  let cursor = 0;
  let done = 0;
  let failed = 0;
  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= selected.length) return;
      const paper = selected[index];
      const file = join(root, paper.folder, `${paper.source}-${paper.paperId}.json`);
      let bundle;
      try {
        bundle = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
      } catch (error) {
        failed += 1;
        console.warn(`[catalog] 读取失败 ${file}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const solutions = bundle.solutions?.solutions;
      if (!Array.isArray(solutions) || solutions.length === 0) {
        failed += 1;
        console.warn(`[catalog] 无题目 ${file}`);
        continue;
      }
      let sheet;
      try {
        sheet = await fetchSheet(paper.paperId);
      } catch (error) {
        failed += 1;
        console.warn(`[catalog] 卷面失败 ${paper.paperId}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const sheetCount = Number(sheet.questionCount ?? 0);
      const sheetIds = Array.isArray(sheet.questionIds) ? sheet.questionIds.map(Number) : [];
      const jsonIds = solutions.map((q) => Number(q.id));
      if (sheetCount !== solutions.length || sheetIds.length !== solutions.length) {
        failed += 1;
        console.warn(
          `[catalog] 题量不一致 ${paper.paperId} sheet=${sheetCount}/${sheetIds.length} json=${solutions.length}`
        );
        continue;
      }
      const rawName = bundle.info?.name ?? paper.source;
      const tax = taxonomy(paper.category, rawName);
      const difficulty = Number(bundle.info?.paperMeta?.difficulty ?? sheet.difficulty ?? 0);
      entries.push({
        paperId: paper.paperId,
        combineKey: bundle.info?.combineKey ?? '',
        rawName,
        year: paper.year || Number(/((?:19|20)\d{2})/.exec(rawName)?.[1] ?? 0),
        group: tax.group,
        region: tax.region,
        folderRegion: tax.region,
        difficulty: Number.isFinite(difficulty) ? Math.round(difficulty * 10) / 10 : 0,
        source: paper.source,
        variant: variantOf(rawName),
        questionCount: solutions.length,
        timeSeconds: sheet.time,
        chapters: (Array.isArray(sheet.chapters) ? sheet.chapters : []).map((c) => ({
          name: c.name,
          questionCount: c.questionCount,
          ...(typeof c.time === 'number' ? { timeSeconds: c.time } : {}),
          ...(typeof c.presetScore === 'number' ? { presetScore: c.presetScore } : {}),
          ...(typeof c.desc === 'string' ? { desc: c.desc } : {})
        })),
        questionIds: jsonIds,
        folder: paper.folder,
        pdfFile: `${paper.source}-${paper.paperId}.pdf`,
        category: paper.category === '推荐' ? (paper.categories.find((c) => c !== '推荐') ?? '推荐') : paper.category,
        subCategory: paper.subCategory,
        categories: paper.categories,
        subCategories: paper.subCategories,
        recommended: paper.categories.includes('推荐')
      });
      done += 1;
      if (done % 200 === 0 || done === selected.length) {
        console.log(`[catalog] 行测 卷面 ${done}/${selected.length} 失败 ${failed}`);
      }
      await sleep(80);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const catalog = {
    generatedAt: new Date().toISOString(),
    subject: 'xingce',
    totalPapers: entries.length,
    totalQuestions: entries.reduce((sum, p) => sum + p.questionCount, 0),
    groups: entries.reduce((acc, p) => {
      acc[p.group] = (acc[p.group] ?? 0) + 1;
      return acc;
    }, {}),
    categories: [...new Set(entries.flatMap((p) => p.categories))],
    papers: entries
  };
  writeFileSync(join(root, 'catalog.json'), JSON.stringify(catalog, null, 1) + '\n', 'utf8');
  console.log(`[catalog] 行测完成 ${entries.length} 套 / ${catalog.totalQuestions} 题，失败 ${failed}，-> ${join(root, 'catalog.json')}`);
  return { entries: entries.length, failed };
}

async function buildShenlun() {
  const root = join(LIBRARY, '申论');
  const files = walk(root);
  console.log(`[catalog] 申论 JSON 文件 ${files.length}`);
  const byId = new Map();
  for (const file of files) {
    const parsed = parseFile(file, root);
    if (parsed === null) continue;
    const existing = byId.get(parsed.paperId);
    if (existing === undefined) {
      byId.set(parsed.paperId, {
        ...parsed,
        categories: [parsed.category],
        subCategories: parsed.subCategory === '' ? [] : [parsed.subCategory]
      });
    } else {
      if (!existing.categories.includes(parsed.category)) existing.categories.push(parsed.category);
      if (parsed.subCategory !== '' && !existing.subCategories.includes(parsed.subCategory)) {
        existing.subCategories.push(parsed.subCategory);
      }
      if (existing.category === '推荐' && parsed.category !== '推荐') {
        existing.category = parsed.category;
        existing.subCategory = parsed.subCategory;
        existing.folder = parsed.folder;
        existing.source = parsed.source;
      }
    }
  }
  const entries = [];
  let failed = 0;
  for (const paper of byId.values()) {
    if (LIMIT > 0 && entries.length >= LIMIT) break;
    const file = join(root, paper.folder, `${paper.source}-${paper.paperId}.json`);
    let bundle;
    try {
      bundle = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    } catch (error) {
      failed += 1;
      continue;
    }
    const solutions = bundle.solutions?.solutions;
    if (!Array.isArray(solutions) || solutions.length === 0) {
      failed += 1;
      continue;
    }
    const rawName = bundle.info?.name ?? paper.source;
    const tax = taxonomy(paper.category, rawName);
    const difficulty = Number(bundle.info?.paperMeta?.difficulty ?? 0);
    const materials = Array.isArray(bundle.solutions?.materials) ? bundle.solutions.materials.length : 0;
    entries.push({
      paperId: paper.paperId,
      rawName,
      year: paper.year || Number(/((?:19|20)\d{2})/.exec(rawName)?.[1] ?? 0),
      group: tax.group,
      region: tax.region,
      variant: variantOf(rawName),
      difficulty: Number.isFinite(difficulty) ? Math.round(difficulty * 10) / 10 : 0,
      source: paper.source,
      folder: paper.folder,
      questionCount: solutions.length,
      materialCount: materials,
      chapters: [],
      questionIds: solutions.map((q) => Number(q.id)),
      pdfFile: `${paper.source}-${paper.paperId}.pdf`,
      category: paper.category === '推荐' ? (paper.categories.find((c) => c !== '推荐') ?? '推荐') : paper.category,
      subCategory: paper.subCategory,
      categories: paper.categories,
      subCategories: paper.subCategories,
      recommended: paper.categories.includes('推荐')
    });
  }
  const catalog = {
    generatedAt: new Date().toISOString(),
    subject: 'shenlun',
    totalPapers: entries.length,
    totalQuestions: entries.reduce((sum, p) => sum + p.questionCount, 0),
    groups: entries.reduce((acc, p) => {
      acc[p.group] = (acc[p.group] ?? 0) + 1;
      return acc;
    }, {}),
    categories: [...new Set(entries.flatMap((p) => p.categories))],
    papers: entries
  };
  writeFileSync(join(root, 'catalog.json'), JSON.stringify(catalog, null, 1) + '\n', 'utf8');
  console.log(`[catalog] 申论完成 ${entries.length} 套 / ${catalog.totalQuestions} 题，失败 ${failed}，-> ${join(root, 'catalog.json')}`);
  return { entries: entries.length, failed };
}

const subjects = SUBJECT === 'all' ? ['xingce', 'shenlun'] : [SUBJECT];
const summary = {};
for (const subject of subjects) {
  summary[subject] = subject === 'xingce' ? await buildXingce() : await buildShenlun();
}
console.log(JSON.stringify(summary, null, 1));