#!/usr/bin/env node
/**
 * tools/fenbi-shenlun-import.mjs — 把历年试卷/题库/申论 下的粉笔申论源 JSON 转成内容包数据。
 *
 * 输入（唯一数据源）：
 *   gongkao-app/历年试卷/题库/申论/<group>/<region>/<year>/<source>-<paperId>.json
 * 输出（构建缓存，均在历年试卷/题库/.build 内）：
 *   .build/shenlun-assets/                 题目/材料/解析图片（按 sha256 去重）
 *   .build/shenlun-questions.json          QuestionImportDto[]（essay 主观题，含参考答案/解析/材料）
 *   .build/shenlun-papers.json             内容包 papers[] 元数据
 *   .build/shenlun-import-report.json      真实统计与跳过原因
 *
 * 原则：
 * - 题干/材料/参考答案/解析只来自粉笔源 JSON，不补写、不猜测；
 * - 所有 <img> 下载后以 base64 data URI 内嵌，离线可用；
 * - 没有参考答案的题保留空字符串，不伪造；
 * - 同一 Fenbi 题目 id 只生成一份 DTO，多套卷通过 questionIds 复用。
 *
 * 用法：node tools/fenbi-shenlun-import.mjs [--limit 50]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库');
const ROOT = join(LIBRARY, '申论');
const BUILD = join(LIBRARY, '.build');
const ASSET_DIR = join(BUILD, 'shenlun-assets');
const ASSET_INDEX = join(ASSET_DIR, 'index.json');
const OUT_QUESTIONS_DIR = join(BUILD, 'shenlun-questions');
const OUT_PAPERS = join(BUILD, 'shenlun-papers.json');
const OUT_REPORT = join(BUILD, 'shenlun-import-report.json');

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const QUEUE_FILE = resolve(arg('queue', join(REPO, '.cache', 'shenlun-queue.json')));
const QUEUE = JSON.parse(readFileSync(QUEUE_FILE, 'utf8').replace(/^﻿/, ''));
const catalogFile = join(ROOT, 'catalog.json');
const catalogById = new Map(
  (existsSync(catalogFile) ? JSON.parse(readFileSync(catalogFile, 'utf8').replace(/^﻿/, '')) : [])
    .papers?.map((paper) => [paper.paperId, paper]) ?? []
);
const LIMIT = Number.parseInt(arg('limit', '0'), 10) || 0;

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·',
  times: '×', divide: '÷', plusmn: '±', deg: '°', permil: '‰', le: '≤', ge: '≥', ne: '≠',
  rarr: '→', larr: '←', uarr: '↑', darr: '↓'
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const cp = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return match;
      try { return String.fromCodePoint(cp); } catch { return match; }
    }
    return ENTITIES[body.toLowerCase()] ?? match;
  });
}

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function normalizeImageSrc(src) {
  let url = decodeEntities(src.trim().replace(/&amp;/g, '&'));
  if (url.startsWith('//')) url = `https:${url}`;
  if (url.startsWith('/')) url = `https://www.fenbi.com${url}`;
  if (!/^https?:\/\//.test(url)) throw new Error(`图片地址不是 http(s): ${src}`);
  return url;
}

/* ============================== 图片资产 ============================== */

function sniffMime(bytes, contentType) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString() === 'GIF89a') return 'image/gif';
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString() === 'GIF87a') return 'image/gif';
  if (typeof contentType === 'string' && /^image\/(?:png|jpeg|webp|gif)/i.test(contentType)) return contentType.split(';')[0];
  throw new Error('无法识别图片类型');
}

const assetByUrl = new Map();
// 复用上次下载的图片索引：增量更新时只下载新图，不再重复 5,000+ 张。
if (existsSync(ASSET_INDEX)) {
  try {
    const rows = JSON.parse(readFileSync(ASSET_INDEX, 'utf8').replace(/^﻿/, ''));
    for (const row of rows) {
      if (row && typeof row.url === 'string' && typeof row.file === 'string' && existsSync(join(ASSET_DIR, row.file))) {
        assetByUrl.set(row.url, row);
      }
    }
  } catch (error) {
    console.warn(`[assets] 索引读取失败，将重新下载: ${error instanceof Error ? error.message : String(error)}`);
  }
}
const imageStats = { downloaded: 0, reused: 0, failed: 0 };

async function downloadImage(url) {
  if (assetByUrl.has(url)) {
    imageStats.reused += 1;
    return assetByUrl.get(url);
  }
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
          referer: 'https://www.fenbi.com/'
        },
        signal: AbortSignal.timeout(30000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length < 20) throw new Error('图片内容过小');
      const mime = sniffMime(bytes, res.headers.get('content-type'));
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
      const file = `${sha256.slice(0, 32)}.${ext}`;
      if (!existsSync(join(ASSET_DIR, file))) writeFileSync(join(ASSET_DIR, file), bytes);
      const row = { url, file, type: mime, size: bytes.length, sha256 };
      assetByUrl.set(url, row);
      imageStats.downloaded += 1;
      return row;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  imageStats.failed += 1;
  throw lastError ?? new Error('图片下载失败');
}

function collectImageUrls(papers) {
  const urls = new Set();
  const scan = (html) => {
    if (typeof html !== 'string') return;
    for (const m of html.matchAll(/<img\b[^>]*\bsrc\s*=\s*"([^"]+)"/gi)) urls.add(normalizeImageSrc(m[1]));
  };
  for (const packed of papers) {
    for (const material of packed.payload.materials ?? []) scan(material.content);
    for (const q of packed.payload.solutions) {
      scan(q.content);
      scan(q.material);
      for (const a of q.solutionAccessories ?? []) scan(a.content);
      for (const a of q.accessories ?? []) {
        for (const option of a.options ?? []) scan(typeof option === 'string' ? option : '');
      }
    }
  }
  return [...urls];
}

async function ensureAssets(urls) {
  mkdirSync(ASSET_DIR, { recursive: true });
  let cursor = 0;
  let done = 0;
  const workers = Array.from({ length: 8 }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= urls.length) return;
      try {
        await downloadImage(urls[index]);
      } catch (error) {
        console.warn(`[assets] 失败 ${urls[index]}: ${error instanceof Error ? error.message : String(error)}`);
      }
      done += 1;
      if (done % 100 === 0 || done === urls.length) console.log(`[assets] ${done}/${urls.length}`);
    }
  });
  await Promise.all(workers);
  const rows = [...assetByUrl.values()].sort((a, b) => String(a.url).localeCompare(String(b.url)));
  writeFileSync(ASSET_INDEX, JSON.stringify(rows, null, 1) + '\n', 'utf8');
}

/* ============================== HTML -> Markdown ============================== */

function htmlToMarkdown(html) {
  if (typeof html !== 'string' || html.trim() === '') return '';
  let text = html;
  text = text.replace(/<img\b[^>]*>/gi, (tag) => {
    const m = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const raw = m?.[1] ?? m?.[2];
    if (raw === undefined || raw.trim() === '') return '';
    let url;
    try { url = normalizeImageSrc(raw); } catch { return ''; }
    const asset = assetByUrl.get(url);
    if (asset === undefined) return '';
    const bytes = readFileSync(join(ASSET_DIR, asset.file));
    return `\n\n![图片](data:${asset.type};base64,${bytes.toString('base64')})\n\n`;
  });
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<li\b[^>]*>/gi, '\n- ');
  text = text.replace(/<\/(?:p|div|h[1-6]|li|tr)\s*>/gi, '\n\n');
  text = text.replace(/<(?:td|th)\b[^>]*>/gi, ' | ');
  text = text.replace(/<(?:p|div|h[1-6]|ul|ol|table|tbody|thead)\b[^>]*>/gi, '');
  text = text.replace(/<\/?(?:span|b|strong|u|i|em|font|a)\b[^>]*>/gi, '');
  text = text.replace(/<[^>]+>/g, '');
  text = decodeEntities(text);
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]+/gm, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function countImages(...texts) {
  let count = 0;
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    count += (text.match(/data:image\//g) ?? []).length;
  }
  return count;
}

/* ============================== 题型映射 ============================== */

const TYPE_META = {
  21: { module: 'shenlun_summary', subModule: '归纳概括' },
  22: { module: 'shenlun_analysis', subModule: '综合分析' },
  23: { module: 'shenlun_countermeasure', subModule: '提出对策' },
  24: { module: 'shenlun_practical_writing', subModule: '应用文写作' },
  25: { module: 'shenlun_essay', subModule: '文章写作' },
  26: { module: 'shenlun_analysis', subModule: '综合题' }
};

function typeMeta(type) {
  return TYPE_META[type] ?? { module: 'shenlun_summary', subModule: '申论' };
}

/**
 * 内容包 manifest 的试卷 source 不能带「粉笔 / 网友回忆版」等抓取标记
 * （contentPackService.validateManifest 会直接拒绝）。catalog 里有 61 套卷的
 * source 沿用了源文件名，这里只清理发布包元数据，不改源 catalog / 题干内容。
 */
function cleanPaperSource(value) {
  return String(value ?? '')
    .replace(/（网友回忆版）/g, '')
    .replace(/网友回忆版/g, '')
    .replace(/粉笔/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const ACCESSORY_TITLES = {
  demonstrate: '解析',
  zstz: '知识拓展',
  thought: '作答思路',
  process: '作答过程',
  method: '方法点拨',
  reference: '参考答案'
};

/* ============================== 主流程 ============================== */

const papers = [];
const skipped = [];
for (const item of QUEUE) {
  if (LIMIT > 0 && papers.length >= LIMIT) break;
  const meta = catalogById.get(item.paperId) ?? item;
  const pdfBase = String(meta.jsonFile ?? meta.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
  const fileBase = pdfBase !== ''
    ? safeSegment(pdfBase)
    : safeSegment(`${meta.rawName ?? meta.source ?? item.rawName ?? item.source}-${item.paperId}`);
  const file = join(ROOT, meta.folder ?? item.folder, `${fileBase}.json`);
  if (!existsSync(file) || statSync(file).size === 0) {
    skipped.push({ paperId: item.paperId, source: item.source, reason: '缺少源 JSON' });
    continue;
  }
  try {
    const bundle = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const solution = bundle.solutions;
    if (!solution || !Array.isArray(solution.solutions) || solution.solutions.length === 0) {
      skipped.push({ paperId: item.paperId, source: item.source, reason: '源 JSON 没有 solutions' });
      continue;
    }
    papers.push({
      item,
      info: bundle.info ?? {},
      payload: {
        materials: Array.isArray(solution.materials) ? solution.materials : [],
        solutions: solution.solutions,
        q2subQuestionIds: solution.q2subQuestionIds ?? {}
      }
    });
  } catch (error) {
    skipped.push({ paperId: item.paperId, source: item.source, reason: `解析失败: ${error instanceof Error ? error.message : String(error)}` });
  }
}

console.log(`[shenlun-import] 可转换试卷 ${papers.length}/${QUEUE.length}，缺失/损坏 ${skipped.length}`);
const imageUrls = collectImageUrls(papers);
console.log(`[shenlun-import] 图片 ${imageUrls.length} 个，开始下载`);
await ensureAssets(imageUrls);
console.log('[shenlun-import] 图片处理完成', imageStats);

// 题目分片写盘：单套申论材料图片内联后体积很大，整个数组 JSON.stringify 会超过
// V8 单字符串上限（RangeError: Invalid string length）。按 150 题一片输出，
// build-content-pack 用 --source-dir 读取合并，应用再按包内分片导入。
const CHUNK_SIZE = 150;
rmSync(OUT_QUESTIONS_DIR, { recursive: true, force: true });
mkdirSync(OUT_QUESTIONS_DIR, { recursive: true });
let chunkBuffer = [];
let chunkIndex = 0;
function flushChunk() {
  if (chunkBuffer.length === 0) return;
  chunkIndex += 1;
  const file = join(OUT_QUESTIONS_DIR, `part-${String(chunkIndex).padStart(4, '0')}.json`);
  writeFileSync(file, JSON.stringify(chunkBuffer, null, 1), 'utf8');
  chunkBuffer = [];
}

const seenQuestions = new Map();
const conflicts = [];
const paperMeta = [];
let totalQuestions = 0;
let missingReference = 0;
let papersWithoutQuestions = 0;

for (const { item, info, payload } of papers) {
  const paperQuestions = [];
  for (const q of payload.solutions) {
    if (q === null || typeof q !== 'object' || typeof q.id !== 'number') {
      skipped.push({ paperId: item.paperId, source: item.source, reason: '题目缺少 id' });
      continue;
    }
    // 粉笔把「认真阅读给定资料，简要回答下面两题」这类导语也放进 solutions，
    // 用 q2subQuestionIds 指向真正小题。导语没有答案/解析，不是可作答题目，
    // 单独成题会让卷面题量虚高，并产生「无参考答案 / 无解析」的假题。
    // 只跳过「type=26 且登记了子题」的导语；没有子题的 type=26 是真实综合题。
    const subIds = payload.q2subQuestionIds[String(q.id)];
    if (Number(q.type) === 26 && Array.isArray(subIds) && subIds.length > 0) {
      skipped.push({
        paperId: item.paperId,
        source: item.source,
        reason: `题目 shenlun-${q.id} 是导语母题（含 ${subIds.length} 道子题），不单独成题`
      });
      continue;
    }
    // 粉笔题目 id 在行测/申论之间存在历史碰撞（如 23911）；加科目前缀保证 external_id 全局唯一，
    // 否则两包先后导入时后一题会被唯一索引跳过，导致卷面缺题。
    const externalId = `shenlun-${q.id}`;
    // 部分小模考用 [materialid]311444[/materialid] 引用材料，而不是 materialIndexes；
    // 展示时去掉标记，材料由下方按 id 关联后单独提供。
    const rawContent = typeof q.content === 'string' ? q.content : '';
    const markerIds = [...rawContent.matchAll(/\[materialid\](\d+)\[\/materialid\]/g)].map((m) => m[1]);
    const cleanContent = rawContent.replace(/\[materialid\]\d+\[\/materialid\]/g, '');
    const stem = htmlToMarkdown(cleanContent);

    const existing = seenQuestions.get(externalId);
    if (existing !== undefined) {
      // 同一题出现在多套卷（如小模考/联考复用）：语义不一致时记录冲突，仍复用首份
      const stemHash = createHash('sha256').update(stem).digest('hex');
      if (existing.stemHash !== stemHash) {
        conflicts.push({ externalId, first: existing.source, second: item.source });
      }
      paperQuestions.push(externalId);
      continue;
    }

    if (stem === '') {
      skipped.push({ paperId: item.paperId, source: item.source, reason: `题目 ${externalId} 题干为空` });
      continue;
    }
    const meta = typeMeta(q.type);

    // 材料：materialIndexes 指向 solutions.materials；[materialid] 标记按材料 id 关联；
    // 没有标记的“认真阅读给定资料”导语题挂整卷材料，保证单题打开时材料完整。
    let material = '';
    let groupId = null;
    const materialsById = new Map();
    for (const m of payload.materials) {
      if (m !== null && typeof m === 'object' && m.id !== undefined) materialsById.set(String(m.id), m);
    }
    const indexes = Array.isArray(q.materialIndexes) ? q.materialIndexes : [];
    let chosen = [];
    if (indexes.length > 0) {
      chosen = [];
      for (const index of indexes) {
        const m = payload.materials[index];
        if (m === undefined) {
          skipped.push({ paperId: item.paperId, source: item.source, reason: `题目 ${externalId} 材料下标越界 ${index}` });
          continue;
        }
        chosen.push(m);
      }
    } else if (markerIds.length > 0) {
      for (const id of markerIds) {
        const m = materialsById.get(id);
        if (m === undefined) {
          skipped.push({ paperId: item.paperId, source: item.source, reason: `题目 ${externalId} 找不到材料 ${id}` });
          continue;
        }
        chosen.push(m);
      }
    } else if (typeof q.material === 'string' && q.material.trim() !== '') {
      material = htmlToMarkdown(q.material);
    } else {
      chosen = payload.materials;
    }
    if (chosen.length > 0) {
      const parts = [];
      for (const m of chosen) {
        const md = htmlToMarkdown(m.content);
        if (md !== '') parts.push(md);
        if (groupId === null && m.id !== undefined) groupId = `fenbi-material-${m.id}`;
      }
      material = parts.join('\n\n---\n\n');
    }

    const refAcc = (q.solutionAccessories ?? []).find((a) => a.label === 'reference');
    let reference = refAcc && typeof refAcc.content === 'string' ? htmlToMarkdown(refAcc.content) : '';
    if (reference === '' && typeof q.correctAnswer === 'string') reference = htmlToMarkdown(q.correctAnswer);
    if (reference === '') {
      missingReference += 1;
      // 不伪造答案：明确标注粉笔源数据缺失（应用内容包校验要求答案非空）
      reference = '（粉笔源数据未提供参考答案）';
    }

    const explanationParts = [];
    for (const acc of q.solutionAccessories ?? []) {
      if (acc === null || typeof acc !== 'object' || acc.label === 'reference') continue;
      const md = htmlToMarkdown(acc.content);
      if (md === '') continue;
      const title = ACCESSORY_TITLES[acc.label] ?? String(acc.label ?? '解析');
      explanationParts.push(`### ${title}\n\n${md}`);
    }
    // 源数据里有一批解析只写在 `solution`（HTML，含「第一步/第二步」作答思路），
    // 没有非 reference 的 accessory。旧逻辑因 `/<p/i` 判定直接跳过，导致 74 题
    // 明明有解析却被标成「源数据未提供解析」。这里在其它解析为空时用它兜底。
    if (
      explanationParts.length === 0 &&
      typeof q.solution === 'string' &&
      q.solution.trim() !== ''
    ) {
      const md = htmlToMarkdown(q.solution);
      if (md !== '') explanationParts.push(`### 解析\n\n${md}`);
    }
    let explanation = explanationParts.join('\n\n');
    if (explanation.trim() === '') explanation = '（粉笔源数据未提供解析）';

    const images = countImages(stem, material, reference, explanation);
    const dto = {
      type: 'essay',
      stem,
      correctAnswer: reference,
      explanation,
      module: meta.module,
      subModule: meta.subModule,
      difficulty: Math.min(5, Math.max(1, Math.ceil(((Number(q.difficulty) || 3) * 5) / 8))),
      source: item.source,
      year: item.year,
      region: item.region,
      externalId,
      paperKey: item.source,
      fingerprintKey: externalId,
      hasImages: images > 0,
      imageCount: images,
      ...(material !== '' ? { material, groupId } : {}),
      tags: [`申论`, meta.subModule]
    };
    seenQuestions.set(externalId, {
      stemHash: createHash('sha256').update(stem).digest('hex'),
      source: item.source
    });
    chunkBuffer.push(dto);
    if (chunkBuffer.length >= CHUNK_SIZE) flushChunk();
    paperQuestions.push(externalId);
    totalQuestions += 1;
  }

  if (paperQuestions.length === 0) {
    papersWithoutQuestions += 1;
    skipped.push({ paperId: item.paperId, source: item.source, reason: '没有可导入题目' });
    continue;
  }
  const difficulty = Number(info.paperMeta?.difficulty);
  paperMeta.push({
    id: `fenbi-shenlun-${item.paperId}`,
    source: cleanPaperSource(item.source),
    year: item.year,
    region: item.region,
    examType: item.group,
    variant: item.variant === '' ? '未分卷' : item.variant,
    difficulty: Number.isFinite(difficulty) ? Math.min(5, Math.max(0, difficulty)) : 0,
    questionCount: paperQuestions.length,
    chapters: [{ name: '申论', questionCount: paperQuestions.length, desc: '申论主观题' }],
    pdfFile: `pdf/${safeSegment(`${item.source}-${item.paperId}`)}.pdf`,
    questionIds: paperQuestions
  });
}

flushChunk();
writeFileSync(OUT_PAPERS, JSON.stringify(paperMeta, null, 1), 'utf8');
const report = {
  generatedAt: new Date().toISOString(),
  queue: QUEUE.length,
  papersConverted: paperMeta.length,
  papersSkipped: skipped.length,
  papersWithoutQuestions,
  questions: seenQuestions.size,
  questionChunks: chunkIndex,
  missingReference,
  conflicts: conflicts.length,
  images: imageStats,
  skipped
};
writeFileSync(OUT_REPORT, JSON.stringify(report, null, 1), 'utf8');

console.log(
  `[shenlun-import] 完成：试卷 ${paperMeta.length}，题目 ${seenQuestions.size}，无参考答案 ${missingReference}，` +
    `图片 ${imageStats.downloaded} 下载 / ${imageStats.reused} 复用 / ${imageStats.failed} 失败`
);
console.log(`[shenlun-import] 输出 ${OUT_QUESTIONS_DIR}（${chunkIndex} 片） / ${OUT_PAPERS}`);
if (skipped.length > 0) console.log(`[shenlun-import] 跳过 ${skipped.length} 条，详见 ${OUT_REPORT}`);
// V-7：有缺失/损坏/空题位跳过时不能 exit 0（旧实现静默写报告后成功退出）
// 例外：导语母题（指引子题、按设计不单独成题）是有意的正常跳过，不算缺失；
// 其它跳过原因（缺源 JSON / 无 solutions / 解析失败 / 无题目等）仍然失败。
const unexpectedSkipped = skipped.filter((entry) => !String(entry?.reason ?? '').includes('导语母题'));
const intentionalSkipped = skipped.length - unexpectedSkipped.length;
if (intentionalSkipped > 0) {
  console.log(`[shenlun-import] 正常跳过导语母题 ${intentionalSkipped} 条（不单独成题）`);
}
if (unexpectedSkipped.length > 0 || papersWithoutQuestions > 0) {
  console.error(
    `[shenlun-import] 转换不完整：异常跳过 ${unexpectedSkipped.length} 套（总跳过 ${skipped.length}，其中导语母题 ${intentionalSkipped}），无题目 ${papersWithoutQuestions} 套；详见 ${OUT_REPORT}`
  );
  process.exit(4);
}
