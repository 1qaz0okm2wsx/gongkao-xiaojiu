#!/usr/bin/env node
/**
 * tools/fenbi-mirror-shared-papers.mjs — 把粉笔多个标签共享的试卷（联考 / 选调 / 政法干警）
 * 以硬链接方式补进每个标签对应的年份目录，让「每个省份 / 类别文件夹」都等于粉笔该标签的完整列表。
 *
 * 背景：同一套联考卷会被粉笔同时挂在十几个省份标签下（另有选调、政法干警）。题库对每套题
 * 只存一份实体，因此单个省份目录会比粉笔标签少。硬链接共享同一份数据，不额外占用磁盘；
 * 删除任意一个链接不影响其他链接。
 *
 * 规则：
 *   - 以粉笔公开接口的 36 个真实标签为准（排除国考模拟题 / 省考模拟题）；
 *   - 只补缺失的「标签 × 试卷」条目，已存在则跳过（可重复执行）；
 *   - 链接文件名按目标标签生成：`<年份> <地区> <考试类型> [卷别]-<paperId>`；
 *   - 并把每个试卷被哪些标签列出记录到 catalog.json 的 `labels` 字段。
 */
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nationalVariantFolder, safeSegment } from './fenbi-paper-naming.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const CATALOG = join(ROOT, 'catalog.json');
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

const labelsRaw = await getJson(`${API}/subLabels`);
const labels = Object.values(labelsRaw).filter(
  (x) => x && x.id !== undefined && x.name && !MOCK_LABEL_IDS.has(x.id)
);

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const byId = new Map(catalog.papers.map((p) => [String(p.paperId), p]));
const labelsById = new Map();

const created = [];
const skipped = [];
const missing = [];

function targetOf(label, paper) {
  const year = paper.year;
  if (label === '国考') {
    return { folder: `国考/${nationalVariantFolder(paper.rawName ?? '')}/${year}`, type: '国考', region: '' };
  }
  if (label === '深圳市考') return { folder: `市考/深圳/${year}`, type: '市考', region: '深圳' };
  if (label === '广州市考') return { folder: `市考/广州/${year}`, type: '市考', region: '广州' };
  if (label === '选调') return { folder: `选调/${year}`, type: '选调', region: paper.region ?? '' };
  if (label === '政法干警') return { folder: `政法干警/${year}`, type: '政法干警', region: '' };
  return { folder: `省考/${label}/${year}`, type: '省考', region: label };
}

function linkNameOf(paper, target) {
  const parts = [String(paper.year)];
  if (target.region !== '' && target.region !== target.type) parts.push(target.region);
  parts.push(target.type);
  let variant = String(paper.variant ?? '').trim();
  if (variant === target.type) variant = '';
  if ((target.type === '选调' || target.type === '政法干警') && variant.startsWith(target.type)) {
    variant = variant.slice(target.type.length).trim();
  }
  if (variant !== '') parts.push(variant);
  return safeSegment(`${parts.join(' ')}-${paper.paperId}`);
}

for (const label of labels) {
  let page = 0;
  const entries = [];
  while (true) {
    const json = await getJson(`${API}/papers?toPage=${page}&pageSize=100&labelId=${label.id}`);
    entries.push(...(json.list ?? []));
    const totalPage = json.pageInfo?.totalPage ?? 1;
    if (page + 1 >= totalPage) break;
    page += 1;
    await sleep(100);
  }

  for (const entry of entries) {
    const id = String(entry.id);
    const paper = byId.get(id);
    if (paper === undefined) {
      missing.push(`${label.name}:${id}:${entry.name}`);
      continue;
    }
    const set = labelsById.get(id) ?? new Set();
    set.add(label.name);
    labelsById.set(id, set);

    const target = targetOf(label.name, paper);
    const base = linkNameOf(paper, target);
    if (target.folder === paper.folder) {
      skipped.push(`${target.folder}/${base}`);
      continue;
    }

    const canonicalDir = join(ROOT, paper.folder ?? '');
    const canonicalBase = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
    const targetDir = join(ROOT, target.folder);
    mkdirSync(targetDir, { recursive: true });

    for (const ext of ['json', 'pdf']) {
      const src = join(canonicalDir, `${canonicalBase}.${ext}`);
      const dst = join(targetDir, `${base}.${ext}`);
      if (existsSync(dst)) {
        skipped.push(`${target.folder}/${base}.${ext}`);
        continue;
      }
      if (!existsSync(src)) {
        missing.push(`${label.name}:${id}:缺少源文件 ${src}`);
        continue;
      }
      try {
        linkSync(src, dst); // 硬链接：同一份数据，不额外占用磁盘
        created.push(`${target.folder}/${base}.${ext}`);
      } catch (error) {
        throw new Error(`创建链接失败 ${dst}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  console.log(`[mirror] ${label.name}: ${entries.length} 条`);
  await sleep(100);
}

for (const paper of catalog.papers) {
  const names = labelsById.get(String(paper.paperId));
  if (names !== undefined) paper.labels = [...names];
}
writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n', 'utf8');

console.log(
  JSON.stringify(
    {
      labels: labels.length,
      entries: [...labelsById.values()].reduce((s, x) => s + x.size, 0),
      uniquePapers: labelsById.size,
      linksCreated: created.length,
      skipped: skipped.length,
      missing: missing.length,
    },
    null,
    2
  )
);
if (missing.length > 0) {
  console.error(missing.slice(0, 20).join('\n'));
  process.exit(1);
}
