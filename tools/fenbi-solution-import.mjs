#!/usr/bin/env node
/**
 * tools/fenbi-solution-import.mjs — 把粉笔「解析报告」结构化 JSON 转成含图片的 QuestionImportDto[]，
 * 并生成离线内容包。
 *
 * 与 fenbi-report-to-json.mjs 的区别：
 * - 输入不是 UIA 文本，而是已抓取的结构化 payload（题干/解析/选项均为 HTML）；
 * - 不再跳过图片题：题干、解析、选项、材料里的每个 <img> 都读取本地 assets 文件，
 *   以 base64 data URI 内嵌进 Markdown，最终 JSON 中不残留任何远程 URL；
 * - 130 道题全部保留（资料分析、图形推理、纯图片选项、公式图片都在内）。
 *
 * 用法：
 *   node tools/fenbi-solution-import.mjs [solution.json] [--no-build]
 *
 * 默认输入：gongkao-app/历年试卷/题库/.build/legacy/2026-national-xingce-solution.json
 * 默认输出：gongkao-app/历年试卷/题库/.build/legacy/2026-national-xingce-with-images.json
 * 默认内容包：gongkao-app/历年试卷/题库/.build/发布包/fenbi-real-2026-national
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(REPO, 'gongkao-app');
// 最早的 100 题试作数据已并入 历年试卷/题库/.build/legacy；现行完整流水线见 tools/fenbi-papers-import.mjs。
const FENBI_DIR = join(APP, '历年试卷', '题库', '.build', 'legacy');

if (!process.argv.includes('--legacy')) {
  console.log('[fenbi-solution-import] 已停用：现行内容包由 tools/fenbi-papers-import.mjs 从 题库 生成；');
  console.log('  仅在需要复查最早 100 题试作时加 --legacy。');
  process.exit(0);
}

const cliArgs = process.argv.slice(2);
const noBuild = cliArgs.includes('--no-build');
const inputArg = cliArgs.find((arg) => !arg.startsWith('--'));

const INPUT = resolve(inputArg ?? join(FENBI_DIR, '2026-national-xingce-solution.json'));
const ASSETS_DIR = join(FENBI_DIR, 'assets');
const ASSET_INDEX = join(ASSETS_DIR, 'index.json');
const OUTPUT = join(FENBI_DIR, '2026-national-xingce-with-images.json');
const PACK_ID = 'fenbi-real-2026-national';
const PACK_NAME = '2026 国考行测真题（含图表，粉笔报告导出）';
const PACK_VERSION = '2026.11.27.3';
const PACK_DIR = join(APP, '历年试卷', '题库', '.build', '发布包', PACK_ID);
const BUILD_SCRIPT = join(APP, 'scripts', 'build-content-pack.mjs');

const TAG_REAL = '2026国考行测真实题';
const PAPER_NAMES = [
  '2026年国家公务员录用考试《行测》题（副省级网友回忆版）',
  '2026年国家公务员录用考试《行测》题（地市级网友回忆版）',
  '2026年国家公务员录用考试《行测》题（行政执法卷网友回忆版）'
];
const BANNED_MARKERS = ['你的答案', '未作答', '全站正确率', '易错分', '已击败'];
const IMAGE_MARKDOWN_RE = /!\[图片\]\(data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+\)/g;

const MODULE_RANGES = [
  { from: 1, to: 20, module: 'political_theory' },
  { from: 21, to: 35, module: 'common_knowledge' },
  { from: 36, to: 65, module: 'verbal' },
  { from: 66, to: 75, module: 'quantitative' },
  { from: 76, to: 110, module: 'judgment' },
  { from: 111, to: 130, module: 'data_analysis' }
];

function fail(message) {
  console.error(`[fenbi-solution-import] ${message}`);
  process.exit(1);
}

function readJson(file) {
  if (!existsSync(file) || !statSync(file).isFile()) fail(`文件不存在: ${file}`);
  return JSON.parse(readFileSync(file, 'utf-8').replace(/^﻿/, ''));
}

/* ============================== 模块区间 ============================== */

function assertModuleRanges() {
  const expected = 130;
  let covered = 0;
  let previous = 0;
  for (const range of MODULE_RANGES) {
    if (range.from !== previous + 1) fail(`模块区间不连续: ${previous + 1} vs ${range.from}`);
    covered += range.to - range.from + 1;
    previous = range.to;
  }
  if (covered !== expected) fail(`模块区间合计 ${covered} 题，应为 ${expected}`);
}

function moduleAt(questionNumber) {
  const range = MODULE_RANGES.find((r) => questionNumber >= r.from && questionNumber <= r.to);
  if (range === undefined) fail(`第 ${questionNumber} 题不在任何模块区间内`);
  return range.module;
}

/* ============================== Assets → data URI ============================== */

const assetIndex = readJson(ASSET_INDEX);
const assetByUrl = new Map();
for (const asset of assetIndex) {
  assetByUrl.set(asset.url, asset);
}

const dataUriCache = new Map();

function sniffMime(buffer, fallback, file) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (typeof fallback === 'string' && /^image\/(?:png|jpeg|webp|gif)$/.test(fallback)) return fallback;
  fail(`无法识别图片类型: ${file}`);
}

function normalizeImageSrc(src) {
  let url = src.trim();
  if (url.startsWith('//')) url = `https:${url}`;
  return url;
}

function assetDataUri(rawSrc) {
  const url = normalizeImageSrc(rawSrc);
  if (dataUriCache.has(url)) return dataUriCache.get(url);
  const asset = assetByUrl.get(url);
  if (asset === undefined) fail(`图片不在 assets/index.json 中: ${rawSrc}`);
  const file = join(ASSETS_DIR, asset.file);
  if (!existsSync(file)) fail(`图片文件缺失: ${file}`);
  const bytes = readFileSync(file);
  if (bytes.length !== asset.size) {
    fail(`图片大小与索引不一致: ${asset.file} ${bytes.length} != ${asset.size}`);
  }
  const mime = sniffMime(bytes, asset.type, asset.file);
  const uri = `data:${mime};base64,${bytes.toString('base64')}`;
  dataUriCache.set(url, uri);
  return uri;
}

/* ============================== HTML → Markdown ============================== */

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  times: '×',
  divide: '÷',
  plusmn: '±',
  deg: '°',
  permil: '‰',
  le: '≤',
  ge: '≥',
  ne: '≠',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓'
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const codePoint = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

let imageEmbeds = 0;

/** HTML → Markdown；每个 <img> 以本地 base64 data URI 内嵌。 */
function htmlToMarkdown(html) {
  if (typeof html !== 'string' || html.trim() === '') return '';
  let text = html;

  // 1) 先替换图片，避免随后按标签剥离时丢掉图片。
  text = text.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const rawSrc = srcMatch?.[1] ?? srcMatch?.[2];
    if (rawSrc === undefined || rawSrc.trim() === '') fail(`<img> 缺少 src: ${tag.slice(0, 120)}`);
    imageEmbeds += 1;
    return `\n\n![图片](${assetDataUri(decodeEntities(rawSrc))})\n\n`;
  });

  // 2) 段落/换行 → 换行符。
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/p\s*>/gi, '\n\n');
  text = text.replace(/<p\b[^>]*>/gi, '');

  // 3) 其余标签（<u> 等）剥离，保留文字。
  text = text.replace(/<[^>]+>/g, '');

  // 4) 解码实体（在剥标签之后，避免 &lt;p&gt; 被当成标签删掉）。
  text = decodeEntities(text);

  // 5) 规范空白：去掉行首/行尾空格（避免 4 空格被 Markdown 当成代码块），压缩多余空行。
  text = text
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]+/gm, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/[ \t ]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

/* ============================== 材料映射 ============================== */

function buildMaterialMap(card) {
  const map = new Map();
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (node.nodeType === 2 && typeof node.key === 'string') {
      map.set(node.key, Array.isArray(node.materialKeys) ? node.materialKeys : []);
    }
    if (Array.isArray(node.children)) for (const child of node.children) walk(child);
  };
  walk(card);
  return map;
}

/* ============================== 主流程 ============================== */

assertModuleRanges();

const payload = readJson(INPUT);
if (!Array.isArray(payload.solutions) || !Array.isArray(payload.materials)) {
  fail('payload 缺少 solutions / materials 数组');
}
if (payload.solutions.length !== 130) {
  fail(`payload 题目数为 ${payload.solutions.length}，应为 130`);
}
if (!Array.isArray(assetIndex) || assetIndex.length === 0) fail('assets/index.json 为空');

const materialById = new Map(payload.materials.map((m) => [m.globalId, m]));
const materialKeysByQuestion = buildMaterialMap(payload.card);

// 逐题转换时暂时关闭全局图片计数之外的副作用：全部通过 imageEmbeds 统计。
const dtos = [];

payload.solutions.forEach((solution, index) => {
  const questionNumber = index + 1;
  const globalId = solution.globalId;
  if (typeof globalId !== 'string' || globalId === '') {
    fail(`第 ${questionNumber} 题缺少 globalId`);
  }
  if (typeof solution.content !== 'string' || solution.content.trim() === '') {
    fail(`第 ${questionNumber} 题（${globalId}）题干为空`);
  }
  const accessory = Array.isArray(solution.accessories) ? solution.accessories[0] : undefined;
  const rawOptions = accessory?.options;
  if (!Array.isArray(rawOptions) || rawOptions.length !== 4) {
    fail(`第 ${questionNumber} 题（${globalId}）选项数不是 4: ${rawOptions?.length ?? 'n/a'}`);
  }
  const choice = solution.correctAnswer?.choice;
  const choiceIndex = Number(choice);
  if (!Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex > 3) {
    fail(`第 ${questionNumber} 题（${globalId}）正确答案下标非法: ${String(choice)}`);
  }

  const options = {};
  for (let i = 0; i < 4; i += 1) {
    const label = String.fromCharCode(65 + i);
    const converted = htmlToMarkdown(rawOptions[i]);
    if (converted === '') fail(`第 ${questionNumber} 题（${globalId}）选项 ${label} 为空`);
    options[label] = converted;
  }

  const stem = htmlToMarkdown(solution.content);
  if (stem === '') fail(`第 ${questionNumber} 题（${globalId}）题干转换后为空`);
  const explanation = htmlToMarkdown(solution.solution);
  const source = String(solution.source ?? '')
    .replace(/第\s*\d+\s*题\s*$/, '')
    .trim();
  if (!PAPER_NAMES.includes(source)) {
    fail(`第 ${questionNumber} 题（${globalId}）来源不在三套试卷内: ${source}`);
  }

  // 材料：递归遍历 card，按题目 key 找回 materialKeys。
  const materialKeys = materialKeysByQuestion.get(globalId) ?? [];
  let material = null;
  let groupId = null;
  if (materialKeys.length > 0) {
    const parts = [];
    for (const key of materialKeys) {
      const materialEntry = materialById.get(key);
      if (materialEntry === undefined) fail(`第 ${questionNumber} 题引用了不存在的材料: ${key}`);
      const converted = htmlToMarkdown(materialEntry.content);
      if (converted !== '') parts.push(converted);
    }
    if (parts.length === 0) fail(`第 ${questionNumber} 题的材料转换后为空: ${materialKeys.join(',')}`);
    material = parts.join('\n\n');
    groupId = materialKeys[0];
  }

  const subModule = solution.keypoints?.[0]?.name ?? '';
  const tags = [TAG_REAL];
  if (subModule !== '') tags.push(subModule);

  const dto = {
    type: 'single_choice',
    stem,
    options,
    correctAnswer: String.fromCharCode(65 + choiceIndex),
    explanation,
    module: moduleAt(questionNumber),
    subModule,
    source,
    year: 2026,
    material: material ?? null,
    groupId: groupId ?? null,
    tags
  };
  dtos.push(dto);
});

const usedAssetFiles = new Set();
for (const asset of assetIndex) {
  if (dataUriCache.has(asset.url)) usedAssetFiles.add(asset.file);
}
const distinctAssetFiles = new Set(assetIndex.map((asset) => asset.file));

/* ============================== 生成前校验 ============================== */

const problems = [];
const stemSet = new Map();
const sources = new Set();

function scanStrings(value, path, visit) {
  if (typeof value === 'string') {
    visit(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanStrings(item, `${path}[${index}]`, visit));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) scanStrings(item, `${path}.${key}`, visit);
  }
}

if (dtos.length !== 130) problems.push(`题目数 ${dtos.length} != 130`);

dtos.forEach((dto, index) => {
  const where = `第 ${index + 1} 题`;
  const labels = Object.keys(dto.options).sort();
  if (labels.join('') !== 'ABCD') problems.push(`${where} 选项不是 A-D: ${labels.join('')}`);
  if (!/^[A-D]$/.test(dto.correctAnswer)) problems.push(`${where} 答案非法: ${dto.correctAnswer}`);
  if (!dto.options[dto.correctAnswer]) problems.push(`${where} 答案 ${dto.correctAnswer} 没有对应选项`);
  sources.add(dto.source);
  const key = dto.stem;
  if (stemSet.has(key)) {
    problems.push(`${where} 与第 ${stemSet.get(key)} 题题干重复`);
  } else {
    stemSet.set(key, index + 1);
  }
  scanStrings(dto, where, (text, path) => {
    for (const marker of BANNED_MARKERS) {
      if (text.includes(marker)) problems.push(`${path} 含用户答案标记「${marker}」`);
    }
    if (/<img\b/i.test(text)) problems.push(`${path} 仍是 HTML <img>`);
    if (/\bsrc\s*=/i.test(text)) problems.push(`${path} 残留 src=`);
    if (/fb\.fbstatic\.cn|fb\.fenbike\.cn/i.test(text)) problems.push(`${path} 残留粉笔图片域名`);
  });
});

if (sources.size !== PAPER_NAMES.length) {
  problems.push(`来源种类 ${sources.size} 种，应为 ${PAPER_NAMES.length} 种`);
}
for (const name of sources) {
  if (!PAPER_NAMES.includes(name)) problems.push(`未知来源: ${name}`);
}

// 每个 ![图片](...) 都必须是 data:image/...，且数量与输入 <img> 数一致。
let embeddedImages = 0;
const remoteImages = [];
scanStrings(dtos, 'dto', (text, path) => {
  const dataImages = text.match(IMAGE_MARKDOWN_RE) ?? [];
  embeddedImages += dataImages.length;
  const allImages = text.match(/!\[图片\]\(([^)]*)\)/g) ?? [];
  if (allImages.length !== dataImages.length) remoteImages.push(path);
});
if (embeddedImages !== imageEmbeds) {
  problems.push(`内嵌图片 ${embeddedImages} 个，但输入 <img> 共 ${imageEmbeds} 个`);
}
if (remoteImages.length > 0) {
  problems.push(`${remoteImages.length} 处图片引用不是 data:image/...: ${remoteImages.slice(0, 3).join(', ')}`);
}
if (/\bhttps?:|www\./i.test(JSON.stringify(dtos).replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, ''))) {
  problems.push('最终 JSON 中残留 http(s)/www 远程链接');
}

if (problems.length > 0) {
  console.error(`[fenbi-solution-import] 校验失败，${problems.length} 个问题：`);
  for (const problem of problems.slice(0, 30)) console.error(`  - ${problem}`);
  process.exit(1);
}

/* ============================== 写 DTO ============================== */

writeFileSync(OUTPUT, JSON.stringify(dtos), 'utf-8');
const outputSize = statSync(OUTPUT).size;

console.log('[fenbi-solution-import] 转换完成');
console.log(`  题目: ${dtos.length}`);
console.log(
  `  题干/选项/解析/材料内嵌图片: ${embeddedImages} 处（唯一图片 ${usedAssetFiles.size}/${distinctAssetFiles.size} 个文件，${assetIndex.length} 个 URL 条目）`
);
console.log(`  材料题: ${dtos.filter((d) => d.material !== null).length}，来源: ${[...sources].map((s) => s.slice(-9)).join(' / ')}`);
console.log(`  模块: ${MODULE_RANGES.map((r) => `${r.module}=${r.to - r.from + 1}`).join(' ')}`);
console.log(`  输出: ${OUTPUT} (${(outputSize / 1024 / 1024).toFixed(2)} MB)`);

/* ============================== 生成内容包 ============================== */

if (noBuild) {
  console.log('  --no-build：跳过内容包生成');
  process.exit(0);
}

mkdirSync(PACK_DIR, { recursive: true });
execFileSync(
  process.execPath,
  [
    BUILD_SCRIPT,
    '--source',
    OUTPUT,
    '--pack-id',
    PACK_ID,
    '--name',
    PACK_NAME,
    '--version',
    PACK_VERSION,
    '--out',
    PACK_DIR
  ],
  { cwd: APP, stdio: 'inherit' }
);
