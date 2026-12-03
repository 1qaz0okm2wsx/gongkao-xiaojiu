#!/usr/bin/env node
/**
 * tools/fenbi-papers-import.mjs — 从 `gongkao-app/历年试卷/题库/行测/` 的国考 39 套卷生成离线内容包源数据。
 *
 * 输入（唯一数据源，题库之外不再保留粉笔题目）：
 *   gongkao-app/历年试卷/题库/行测/catalog.json                     768 套卷元数据，本脚本只取 group=国考 的 39 套
 *   gongkao-app/历年试卷/题库/行测/国考/<卷别>/<年份>/<卷名>-<paperId>.json   info + solutions + keypoints
 *   gongkao-app/历年试卷/题库/行测/国考/<卷别>/<年份>/<卷名>-<paperId>.pdf    原卷 PDF（2027 由 JSON 本地渲染）
 *
 * 输出（构建缓存，均位于题库内，可删除后重跑）：
 *   gongkao-app/历年试卷/题库/.build/assets/                    图片本地副本（按 sha256 去重）
 *   gongkao-app/历年试卷/题库/.build/pdf/                       39 份原卷（供 build-content-pack --pdf-dir）
 *   gongkao-app/历年试卷/题库/.build/all-papers-with-images.json  去重后的题目 DTO（含 data URI 图片）
 *   gongkao-app/历年试卷/题库/.build/papers-meta.json           内容包 manifest 的 papers[] 段
 *
 * 原则：
 * - 题干/选项/答案/解析全部来自粉笔结构化数据，不编造、不补写；
 * - 同一 Fenbi questionId 只生成一份 DTO，通过 papers[].questionIds 建立多套试卷的归属；
 * - 所有 <img> 下载到本地并以 base64 data URI 内嵌，输出中不残留远程图片；
 * - 清洗 source：只保留「年份 国考 卷别」，不保留粉笔/网友回忆版/用户标记。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
// 构建缓存仍集中在 历年试卷/题库/.build（不属于任何一科的数据目录）
const BUILD_DIR = join(REPO, 'gongkao-app', '历年试卷', '题库', '.build');
const ASSET_DIR = join(BUILD_DIR, 'assets');
const PDF_DIR = join(BUILD_DIR, 'pdf');
const CATALOG = join(LIBRARY, 'catalog.json');
const OUT_QUESTIONS = join(BUILD_DIR, 'all-papers-with-images.json');
const OUT_PAPERS = join(BUILD_DIR, 'papers-meta.json');
const ASSET_INDEX = join(ASSET_DIR, 'index.json');

const CHAPTER_MODULE = {
  政治理论: 'political_theory',
  常识判断: 'common_knowledge',
  言语理解与表达: 'verbal',
  数量关系: 'quantitative',
  判断推理: 'judgment',
  资料分析: 'data_analysis'
};

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ',
  thinsp: ' ', hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', middot: '·', times: '×', divide: '÷', plusmn: '±',
  deg: '°', permil: '‰', le: '≤', ge: '≥', ne: '≠', rarr: '→', larr: '←',
  uarr: '↑', darr: '↓'
};

function fail(message) {
  console.error(`[fenbi-papers-import] ${message}`);
  process.exit(1);
}

function readJson(file) {
  if (!existsSync(file)) fail(`文件不存在: ${file}`);
  return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const cp = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return match;
      try { return String.fromCodePoint(cp); } catch { return match; }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/* ============================== 图片资产 ============================== */

function normalizeImageSrc(src) {
  let url = decodeEntities(src.trim().replace(/&amp;/g, '&'));
  if (url.startsWith('//')) url = `https:${url}`;
  if (!/^https?:\/\//.test(url)) fail(`图片地址不是 http(s): ${src}`);
  return url;
}

function sniffMime(bytes, contentType, url) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString() === 'GIF89a') return 'image/gif';
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString() === 'GIF87a') return 'image/gif';
  if (typeof contentType === 'string' && /^image\/(?:png|jpeg|webp|gif)/i.test(contentType)) return contentType.split(';')[0];
  fail(`无法识别图片类型: ${url}`);
}

function collectImageUrls(payloads) {
  const urls = new Set();
  const scan = (html) => {
    if (typeof html !== 'string') return;
    for (const m of html.matchAll(/<img\b[^>]*\bsrc\s*=\s*"([^"]+)"/gi)) urls.add(normalizeImageSrc(m[1]));
  };
  for (const payload of payloads) {
    for (const material of payload.materials ?? []) scan(material.content);
    for (const q of payload.solutions ?? []) {
      scan(q.content);
      scan(q.solution);
      for (const accessory of q.accessories ?? []) {
        for (const option of accessory.options ?? []) scan(typeof option === 'string' ? option : '');
      }
      for (const accessory of q.solutionAccessories ?? []) scan(accessory.content);
    }
  }
  return [...urls];
}

async function downloadImage(url, attempt = 1) {
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
        referer: 'https://www.fenbi.com/'
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0) throw new Error('empty body');
    return { bytes, contentType: res.headers.get('content-type') ?? '' };
  } catch (error) {
    if (attempt < 4) {
      await new Promise((r) => setTimeout(r, 400 * attempt));
      return downloadImage(url, attempt + 1);
    }
    throw new Error(`图片下载失败 ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function ensureAssets(urls) {
  mkdirSync(ASSET_DIR, { recursive: true });
  const index = existsSync(ASSET_INDEX) ? readJson(ASSET_INDEX) : [];
  const byUrl = new Map(index.map((row) => [row.url, row]));
  const todo = urls.filter((url) => !byUrl.has(url));
  console.log(`[assets] 已有 ${byUrl.size} 张，需下载 ${todo.length} 张，共 ${urls.length} 个 URL`);
  let done = 0;
  const concurrency = 12;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
    while (true) {
      const i = cursor;
      cursor += 1;
      const url = todo[i];
      if (url === undefined) return;
      const { bytes, contentType } = await downloadImage(url);
      const mime = sniffMime(bytes, contentType, url);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1];
      const file = `${sha256.slice(0, 32)}.${ext}`;
      writeFileSync(join(ASSET_DIR, file), bytes);
      const row = { url, file, type: mime, size: bytes.length, sha256 };
      byUrl.set(url, row);
      done += 1;
      if (done % 100 === 0 || done === todo.length) console.log(`[assets] ${done}/${todo.length}`);
    }
  });
  await Promise.all(workers);
  const sorted = [...byUrl.values()].sort((a, b) => a.url.localeCompare(b.url));
  writeFileSync(ASSET_INDEX, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
  return new Map(sorted.map((row) => [row.url, row]));
}

function makeHtmlToMarkdown(assetByUrl) {
  return function htmlToMarkdown(html) {
    if (typeof html !== 'string' || html.trim() === '') return '';
    let text = html;
    text = text.replace(/<img\b[^>]*>/gi, (tag) => {
      const m = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      const raw = m?.[1] ?? m?.[2];
      if (raw === undefined || raw.trim() === '') fail(`<img> 缺少 src: ${tag.slice(0, 120)}`);
      const url = normalizeImageSrc(raw);
      const asset = assetByUrl.get(url);
      if (asset === undefined) fail(`图片不在 assets/index.json 中: ${url}`);
      const bytes = readFileSync(join(ASSET_DIR, asset.file));
      return `\n\n![图片](data:${asset.type};base64,${bytes.toString('base64')})\n\n`;
    });
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/p\s*>/gi, '\n\n');
    text = text.replace(/<p\b[^>]*>/gi, '');
    text = text.replace(/<\/?(?:span|b|strong|u|i|em)\b[^>]*>/gi, '');
    text = text.replace(/<[^>]+>/g, '');
    text = decodeEntities(text);
    return text
      .replace(/\r\n?/g, '\n')
      .replace(/^[ \t]+/gm, '')
      .replace(/[ \t]+$/gm, '')
      .replace(/[ \t ]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };
}

/* ============================== 数据转换 ============================== */

function answerLetters(choice, type) {
  const raw = String(choice ?? '').trim();
  if (raw === '') fail('正确答案为空');
  const letters = raw.split(',').map((part) => {
    const n = Number.parseInt(part.trim(), 10);
    if (!Number.isInteger(n) || n < 0 || n > 25) fail(`正确答案下标不合法: ${choice}`);
    return String.fromCharCode(65 + n);
  });
  if (type === 'multiple_choice') return letters;
  return letters[0];
}

function normalizeDifficulty(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 3;
  // 粉笔单题难度为 1–8；项目统一 1–5（线性映射，不凭空造难度）
  return Math.min(5, Math.max(1, Math.ceil((value * 5) / 8)));
}

function countImages(texts) {
  let count = 0;
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    count += (text.match(/data:image\//g) ?? []).length;
  }
  return count;
}

function buildOptionMap(question, htmlToMarkdown) {
  const accessory = (question.accessories ?? []).find((a) => a.type === 101 || a.type === 102);
  if (accessory === undefined || !Array.isArray(accessory.options)) {
    fail(`题目 ${question.id} 缺少选项`);
  }
  const options = {};
  accessory.options.forEach((option, index) => {
    const letter = String.fromCharCode(65 + index);
    options[letter] = htmlToMarkdown(typeof option === 'string' ? option : '');
  });
  return options;
}

function buildMaterial(payload, question, htmlToMarkdown) {
  const indexes = Array.isArray(question.materialIndexes) ? question.materialIndexes : [];
  if (indexes.length === 0) return { material: undefined, groupId: undefined, materialId: null };
  const parts = [];
  for (const idx of indexes) {
    const material = payload.materials?.[idx];
    if (material === undefined) fail(`题目 ${question.id} 的材料下标越界: ${idx}`);
    const md = htmlToMarkdown(material.content);
    if (md !== '') parts.push(md);
  }
  const material = parts.length > 0 ? parts.join('\n\n---\n\n') : undefined;
  const first = payload.materials?.[indexes[0]];
  return {
    material,
    groupId: first === undefined ? undefined : `fenbi-material-${first.id}`,
    materialId: first?.id ?? null
  };
}

/* ============================== 主流程 ============================== */

const catalog = readJson(CATALOG);
function cleanPaperSource(source) {
  return String(source)
    .replace(/^(\d{4})年国家公务员录用考试《行测》题/, '$1 国考')
    .replace(/[（(]([^）)]*?)(?:网友|考生)?回忆版[）)]/g, (_match, prefix) =>
      prefix === '' ? '' : ` ${prefix}`
    )
    .replace(/[（(]([^）)]*)[）)]/g, ' $1')
    .replace(/\s+/g, ' ')
    .trim();
}

const nationalPapers = Array.isArray(catalog.papers)
  ? catalog.papers.filter(
      (paper) => paper.group === '国考' && paper.category === '国考'
    )
  : [];
for (const paper of nationalPapers) {
  paper.source = cleanPaperSource(paper.source);
}
if (nationalPapers.length === 0) {
  fail('题库 catalog 中没有国考卷');
}
mkdirSync(PDF_DIR, { recursive: true });
const payloads = [];
for (const paper of nationalPapers) {
  const base = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
  const paperDir = join(LIBRARY, paper.folder ?? '');
  const bundle = readJson(join(paperDir, `${base}.json`));
  const payload = bundle.solutions;
  const keypoints = bundle.keypoints;
  if (!Array.isArray(payload?.solutions) || payload.solutions.length !== paper.questionCount) {
    fail(`${paper.source} 题量不符`);
  }
  if (!Array.isArray(keypoints) || keypoints.length !== paper.questionCount) {
    fail(`${paper.source} 考点数量不符`);
  }
  // 内容包内的 PDF 统一放到 .build/pdf/；源目录没有 PDF 时不影响题目/答案/解析打包，
  // 只在 manifest 中标记 pdfFile=null（桌面端会显示“无 PDF”，不会假装有文件）。
  const pdfName = typeof paper.pdfFile === 'string' && paper.pdfFile !== ''
    ? basename(paper.pdfFile)
    : null;
  const srcPdf = pdfName === null ? null : join(paperDir, pdfName);
  const dstPdf = pdfName === null ? null : join(PDF_DIR, pdfName);
  if (srcPdf !== null && dstPdf !== null && existsSync(srcPdf)) {
    if (!existsSync(dstPdf)) copyFileSync(srcPdf, dstPdf);
    paper.pdfFile = `pdf/${pdfName}`;
  } else {
    paper.pdfFile = null;
  }
  payloads.push({ paper, payload, keypoints });
}

const imageUrls = collectImageUrls(payloads.map((p) => p.payload));
const assetByUrl = await ensureAssets(imageUrls);
const htmlToMarkdown = makeHtmlToMarkdown(assetByUrl);

const dtoByExternalId = new Map();
const primaryPaperByQuestion = new Map();
const paperMeta = [];
let totalImageRefs = 0;
let imageQuestionCount = 0;

for (const { paper, payload, keypoints } of payloads) {
  const idToSolution = new Map(payload.solutions.map((q) => [q.id, q]));
  const idToKeypoints = new Map();
  paper.questionIds.forEach((id, index) => {
    idToKeypoints.set(id, keypoints[index] ?? []);
  });

  // 题号 -> 章节/模块
  const chapterByNumber = [];
  let number = 1;
  for (let sectionIndex = 0; sectionIndex < paper.chapters.length; sectionIndex += 1) {
    const chapter = paper.chapters[sectionIndex];
    for (let i = 0; i < chapter.questionCount; i += 1) {
      chapterByNumber.push({ sectionIndex, chapter });
      number += 1;
    }
  }
  if (chapterByNumber.length !== paper.questionCount) {
    fail(`${paper.source} 章节题量与 questionIds 数量不一致`);
  }

  const paperQuestionIds = [];
  for (let index = 0; index < paper.questionIds.length; index += 1) {
    const externalId = paper.questionIds[index];
    const question = idToSolution.get(externalId);
    if (question === undefined) fail(`${paper.source} 缺少题目 ${externalId}`);
    paperQuestionIds.push(String(externalId));
    if (primaryPaperByQuestion.has(externalId)) continue;

    const chapterInfo = chapterByNumber[index];
    const chapterName = chapterInfo?.chapter.name ?? '';
    const module = CHAPTER_MODULE[chapterName];
    if (module === undefined) fail(`${paper.source} 未知章节: ${chapterName}`);
    const kpList = idToKeypoints.get(externalId) ?? [];
    const subModule = typeof kpList[0]?.name === 'string' && kpList[0].name !== '' ? kpList[0].name : chapterName;
    const type = question.type === 3 ? 'multiple_choice' : 'single_choice';
    const stem = htmlToMarkdown(question.content);
    if (stem === '') fail(`题目 ${externalId} 题干为空`);
    const options = buildOptionMap(question, htmlToMarkdown);
    const materialInfo = buildMaterial(payload, question, htmlToMarkdown);
    let explanation = htmlToMarkdown(question.solution);
    for (const accessory of question.solutionAccessories ?? []) {
      if (accessory.type === 181 && typeof accessory.content === 'string') {
        const extra = htmlToMarkdown(accessory.content);
        if (extra !== '') explanation = explanation === '' ? extra : `${explanation}\n\n${extra}`;
      }
    }
    const textsForImages = [
      stem,
      ...Object.values(options),
      materialInfo.material ?? '',
      explanation
    ];
    const imageCount = countImages(textsForImages);
    if (imageCount > 0) imageQuestionCount += 1;
    totalImageRefs += imageCount;

    const dto = {
      type,
      stem,
      options,
      correctAnswer: answerLetters(question.correctAnswer?.choice, type),
      explanation,
      module,
      subModule,
      difficulty: normalizeDifficulty(question.difficulty),
      source: paper.source,
      year: paper.year,
      material: materialInfo.material,
      groupId: materialInfo.groupId,
      externalId: String(externalId),
      paperKey: paper.source,
      hasImages: imageCount > 0,
      imageCount
    };
    dtoByExternalId.set(externalId, dto);
    primaryPaperByQuestion.set(externalId, paper);
  }

  paperMeta.push({
    id: `fenbi-xingce-${paper.paperId}`,
    source: paper.source,
    year: paper.year,
    region: paper.region,
    examType: paper.examType ?? paper.group,
    variant: paper.variant,
    difficulty: paper.difficulty,
    questionCount: paper.questionCount,
    chapters: paper.chapters,
    pdfFile: paper.pdfFile === undefined ? null : paper.pdfFile,
    questionIds: paperQuestionIds
  });
}

const dtos = [...dtoByExternalId.values()];
if (dtos.length !== dtoByExternalId.size) fail('DTO 去重失败');
if (dtos.length === 0) fail('没有生成任何题目');

// 每个 Fenbi 题目 id 都写入 fingerprintKey：
// 不同题目 id 可能共用同一句干（尤其资料分析），不能按题干静默合并；同 id 的跨卷复用仍只保留一份。
let duplicateStemGroups = 0;
const stemSeen = new Map();
for (const dto of dtos) {
  const list = stemSeen.get(dto.stem) ?? [];
  list.push(dto);
  stemSeen.set(dto.stem, list);
}
for (const list of stemSeen.values()) if (list.length > 1) duplicateStemGroups += 1;
for (const dto of dtos) dto.fingerprintKey = dto.externalId;

// 唯一 externalId
const externalIds = new Set(dtos.map((d) => d.externalId));
if (externalIds.size !== dtos.length) fail('externalId 不唯一');

// 校验每套卷的 questionIds 都能在 DTO 中找到
const dtoIds = new Set(dtos.map((d) => d.externalId));
for (const paper of paperMeta) {
  for (const id of paper.questionIds) {
    if (!dtoIds.has(id)) fail(`${paper.source} 的题目 ${id} 没有对应 DTO`);
  }
  if (paper.questionIds.length !== paper.questionCount) fail(`${paper.source} questionIds 数量不符`);
}

// 禁止残留远程图片 / 原始 <img>；展示名不得含粉笔标记（题目/解析正文是真实题面，不做敏感词替换）
const forbidden = ['粉笔', '网友回忆版', '你的答案', '全站正确率'];
for (const dto of dtos) {
  const blob = JSON.stringify(dto);
  if (/<img\b/i.test(blob)) fail(`题目 ${dto.externalId} 仍含原始 <img>`);
  if (/!\[[^\]]*\]\((?:https?:)?\/\//i.test(blob)) fail(`题目 ${dto.externalId} 仍含远程图片`);
  for (const marker of forbidden) {
    if (String(dto.source).includes(marker) || String(dto.paperKey).includes(marker)) {
      fail(`题目 ${dto.externalId} 的来源含粉笔标记: ${marker}`);
    }
  }
}
for (const paper of paperMeta) {
  for (const marker of forbidden) {
    if (JSON.stringify(paper).includes(marker)) fail(`试卷元数据含粉笔标记: ${marker}`);
  }
}

mkdirSync(BUILD_DIR, { recursive: true });
writeFileSync(OUT_QUESTIONS, JSON.stringify(dtos), 'utf8');
writeFileSync(
  OUT_PAPERS,
  JSON.stringify({ generatedAt: new Date().toISOString(), papers: paperMeta }, null, 2) + '\n',
  'utf8'
);
const sizeMb = (Buffer.byteLength(JSON.stringify(dtos)) / 1048576).toFixed(1);
console.log(
  `[fenbi-papers-import] OK: ${paperMeta.length} papers / ${dtos.length} unique questions / ` +
    `${duplicateStemGroups} duplicate-stem groups / ` +
    `${imageQuestionCount} image questions / ${totalImageRefs} image refs / ${sizeMb} MB`
);
console.log(`  ${OUT_QUESTIONS}`);
console.log(`  ${OUT_PAPERS}`);