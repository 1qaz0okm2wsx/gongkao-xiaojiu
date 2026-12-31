#!/usr/bin/env node
/**
 * scripts/build-content-pack.mjs — 把已下载/整理好的题库 JSON 打包成「题库内容包」。
 *
 * 内容包格式：
 *   <out>/manifest.json        清单（版本/题量/分片 sha256）
 *   <out>/shard-0001.json ...  分片（QuestionImportDto[]）
 *
 * 设计原则：
 * - 只处理真实存在的 JSON 文件，不生成题目、不修改题干/答案/解析内容；
 * - 输入可以是单个 JSON 文件，也可以是一个目录（递归读取所有 .json，按文件名排序合并）；
 *   支持数组、{ questions: [...] }、{ items: [...] } 三种顶层形态；
 * - 分片大小默认 1000；每个分片计算 sha256，应用导入前会逐片校验；
 * - 任一题缺少必需字段直接报错退出，不做静默过滤（避免“少题”无人发现）。
 *
 * 用法：
 *   node scripts/build-content-pack.mjs --source tests/fixtures/starter-source.json \
 *     --pack-id starter --name "测试用真实题目" --version 1.0.0 --out tests/fixtures/starter
 *
 *   node scripts/build-content-pack.mjs --source-dir "D:/粉笔题库导出" \
 *     --pack-id fenbi-2026 --name "粉笔题库 2026" --version 2026.11.1 --out 历年试卷/题库/.build/发布包/fenbi-2026
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { basename, join, resolve } from 'node:path';

const QUESTION_TYPES = new Set([
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'subjective',
  'essay'
]);
const EXAM_MODULES = new Set([
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis',
  'common_knowledge',
  'political_theory',
  'shenlun_summary',
  'shenlun_analysis',
  'shenlun_countermeasure',
  'shenlun_essay',
  'shenlun_practical_writing'
]);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === undefined || !key.startsWith('--')) continue;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      out[key.slice(2)] = 'true';
    } else {
      out[key.slice(2)] = value;
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

function parseIntegerArg(name, fallback, min, max) {
  const raw = args[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    console.error(`--${name} 必须是非负整数，收到：${raw}`);
    process.exit(1);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    console.error(`--${name} 必须在 ${min}..${max} 之间，收到：${raw}`);
    process.exit(1);
  }
  return value;
}

const source = args['source'];
const sourceDir = args['source-dir'];
const packId = args['pack-id'];
const name = args['name'];
const version = args['version'];
const outDir = resolve(args['out'] ?? (packId !== undefined ? `历年试卷/题库/.build/发布包/${packId}` : ''));
/**
 * 原子构建：先写同目录临时文件夹，全部校验通过后再替换正式目录。
 * 旧实现直接往 outDir 覆盖分片/PDF、最后才写 manifest；磁盘满或中断时
 * 旧 manifest 会指向已被覆盖的新分片，整个「上一版可用内容包」被破坏。
 */
const buildingDir = `${outDir}.building-${process.pid}`;
let committed = false;
process.on('exit', () => {
  if (committed) return;
  try {
    rmSync(buildingDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败不影响退出码
  }
});
rmSync(buildingDir, { recursive: true, force: true });
mkdirSync(buildingDir, { recursive: true });
const shardSize = parseIntegerArg('shard-size', 1000, 1, 5000);
const seedOnly = args['seed-only'] === 'true';
const papersFile = args['papers'];
const pdfDir = args['pdf-dir'];
/** 单份原卷 PDF 的最小体积校验；申论小模考只有 1 题，PDF 天然小于行测整卷。 */
const minPdfBytes = parseIntegerArg('min-pdf-bytes', 100000, 1024, Number.MAX_SAFE_INTEGER);

if ((source === undefined) === (sourceDir === undefined)) {
  console.error('必须且只能指定 --source <file.json> 或 --source-dir <目录>');
  process.exit(1);
}
for (const [key, value] of [
  ['pack-id', packId],
  ['name', name],
  ['version', version],
  ['out', args['out']]
]) {
  if (value === undefined || value === '') {
    console.error(`缺少参数 --${key}`);
    process.exit(1);
  }
}
if (!/^[a-zA-Z0-9._-]+$/.test(packId)) {
  console.error('--pack-id 只能包含字母/数字/点/下划线/连字符');
  process.exit(1);
}

function readJsonArray(file) {
  let text;
  try {
    text = readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
  } catch (error) {
    throw new Error(`读取失败 ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`JSON 解析失败 ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === 'object' && parsed !== null) {
    const obj = parsed;
    if (Array.isArray(obj.questions)) return obj.questions;
    if (Array.isArray(obj.items)) return obj.items;
  }
  throw new Error(`${file} 顶层必须是数组，或包含 questions/items 数组`);
}

function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) out.push(full);
  }
  return out.sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

let rows;
try {
  if (source !== undefined) {
    const file = resolve(source);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`源文件不存在: ${file}`);
    rows = readJsonArray(file);
  } else {
    const dir = resolve(sourceDir);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`源目录不存在: ${dir}`);
    const files = collectFiles(dir);
    if (files.length === 0) throw new Error(`目录中没有 .json 文件: ${dir}`);
    rows = [];
    for (const file of files) rows.push(...readJsonArray(file));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (rows.length === 0) {
  console.error('题目数量为 0，拒绝生成空内容包');
  process.exit(1);
}

// 基础字段校验（与 contentPackService.validatePackDto、tools/verify-content-pack.mjs 同口径）
const errors = [];
rows.forEach((row, index) => {
  if (typeof row !== 'object' || row === null) {
    errors.push(`#${index + 1} 不是对象`);
    return;
  }
  const r = row;
  if (typeof r.stem !== 'string' || r.stem.trim() === '') errors.push(`#${index + 1} 缺少 stem`);
  if (typeof r.type !== 'string' || !QUESTION_TYPES.has(r.type)) {
    errors.push(`#${index + 1} type 非法: ${String(r.type)}`);
  }
  if (typeof r.module !== 'string' || !EXAM_MODULES.has(r.module)) {
    errors.push(`#${index + 1} module 非法: ${String(r.module)}`);
  }
  if (typeof r.explanation !== 'string' || r.explanation.trim() === '') {
    errors.push(`#${index + 1} 缺少 explanation`);
  }
  const answer = r.correctAnswer;
  const emptyAnswer =
    answer === undefined ||
    answer === null ||
    (typeof answer === 'string' && answer.trim() === '') ||
    (Array.isArray(answer) && answer.length === 0);
  if (emptyAnswer) {
    errors.push(`#${index + 1} 缺少 correctAnswer`);
  } else {
    const answers = Array.isArray(answer) ? answer : [answer];
    if (answers.some((item) => typeof item !== 'string' || item.trim() === '')) {
      errors.push(`#${index + 1} correctAnswer 含空项/非字符串`);
    }
    if (r.type === 'single_choice' && answers.length !== 1) {
      errors.push(`#${index + 1} 单选题答案数量必须为 1`);
    }
    if (
      r.type === 'true_false' &&
      (typeof answer !== 'string' || !['true', 'false', '正确', '错误', '对', '错'].includes(answer))
    ) {
      errors.push(`#${index + 1} 判断题答案非法: ${String(answer)}`);
    }
    if (r.type === 'single_choice' || r.type === 'multiple_choice') {
      const options =
        typeof r.options === 'object' && r.options !== null && !Array.isArray(r.options)
          ? r.options
          : null;
      if (options === null || Object.keys(options).length < 2) {
        errors.push(`#${index + 1} 选择题选项不足 2 个`);
      } else {
        const letters = new Set(Object.keys(options));
        for (const item of answers) {
          if (typeof item === 'string' && !letters.has(item.toUpperCase())) {
            errors.push(`#${index + 1} 答案 ${item} 不在选项范围内`);
          }
        }
      }
    }
  }
});
if (errors.length > 0) {
  console.error(`发现 ${errors.length} 条非法数据，未生成内容包：`);
  for (const line of errors.slice(0, 20)) console.error('  - ' + line);
  if (errors.length > 20) console.error(`  ... 其余 ${errors.length - 20} 条省略`);
  process.exit(1);
}

// 可选的试卷结构（papers[]）：题目通过 externalId 关联到 paper.questionIds。
let papers = undefined;
if (papersFile !== undefined) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolve(papersFile), 'utf-8').replace(/^\uFEFF/, ''));
  } catch (error) {
    console.error(`读取 --papers 失败: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (Array.isArray(parsed)) papers = parsed;
  else if (typeof parsed === 'object' && parsed !== null && Array.isArray(parsed.papers)) papers = parsed.papers;
  else {
    console.error('--papers 文件必须是数组，或包含 papers 数组');
    process.exit(1);
  }
  if (papers.length === 0) {
    console.error('--papers 不能为空');
    process.exit(1);
  }
}

// 把原卷 PDF 复制到内容包内，manifest 中的 papers[].pdfFile 指向 pdf/<file>。
/** 实际复制进内容包的 PDF 文件名；没有复制的一律不写 pdfFile，避免 manifest 出现悬空路径。 */
const copiedPdfFiles = new Set();
if (papers !== undefined && pdfDir !== undefined) {
  const targetDir = join(buildingDir, 'pdf');
  mkdirSync(targetDir, { recursive: true });
  for (const paper of papers) {
    if (typeof paper.pdfFile !== 'string' || paper.pdfFile === '') continue;
    const fileName = basename(paper.pdfFile);
    const sourcePdf = join(resolve(pdfDir), fileName);
    if (!existsSync(sourcePdf) || !statSync(sourcePdf).isFile()) {
      console.error(`缺少原卷 PDF: ${sourcePdf}（${paper.source}）`);
      process.exit(1);
    }
    const targetPdf = join(targetDir, fileName);
    copyFileSync(sourcePdf, targetPdf);
    if (statSync(targetPdf).size < minPdfBytes) {
      console.error(`原卷 PDF 体积异常: ${targetPdf}`);
      process.exit(1);
    }
    copiedPdfFiles.add(fileName);
  }
  console.log(`  pdf/: ${papers.filter((p) => typeof p.pdfFile === 'string' && p.pdfFile !== '').length} 份原卷`);
}

/** 只在 PDF 真的随包复制时才保留 pdfFile 字段。 */
function papersForManifest(list) {
  if (list === undefined) return undefined;
  return list.map((paper) => {
    if (typeof paper.pdfFile !== 'string' || paper.pdfFile === '') return paper;
    if (copiedPdfFiles.has(basename(paper.pdfFile))) return paper;
    return Object.fromEntries(Object.entries(paper).filter(([key]) => key !== 'pdfFile'));
  });
}

const shards = [];
for (let offset = 0; offset < rows.length; offset += shardSize) {
  const part = rows.slice(offset, offset + shardSize);
  const file = `shard-${String(shards.length + 1).padStart(4, '0')}.json`;
  const content = JSON.stringify(part);
  writeFileSync(join(buildingDir, file), content, 'utf-8');
  const sha256 = createHash('sha256').update(content, 'utf-8').digest('hex');
  shards.push({ file, count: part.length, sha256 });
  console.log(`  ${file}: ${part.length} 题 (${(content.length / 1024).toFixed(1)} KB)`);
}

// 提交前做与导入器一致的基本完整性校验；失败保留旧包，绝不把空分片/题量不一致的包推上去。
if (rows.length === 0) {
  console.error('内容包不能为空：source 中没有题目');
  process.exit(1);
}
if (shards.length === 0 || shards.some((shard) => !Number.isInteger(shard.count) || shard.count <= 0)) {
  console.error('内容包校验失败：存在空分片或非法分片题量');
  process.exit(1);
}
const shardTotal = shards.reduce((sum, shard) => sum + shard.count, 0);
if (shardTotal !== rows.length) {
  console.error(`内容包校验失败：分片合计 ${shardTotal} != 题目总数 ${rows.length}`);
  process.exit(1);
}

// V-8.7：可复现构建 —— createdAt 默认墙钟时间；传 --created-at <ISO> 或 SOURCE_DATE_EPOCH 可字节级复现
let createdAt = new Date().toISOString();
if (typeof args['created-at'] === 'string' && args['created-at'] !== '') {
  const parsedDate = new Date(args['created-at']);
  if (Number.isNaN(parsedDate.getTime())) {
    console.error(`--created-at 不是合法时间：${args['created-at']}`);
    process.exit(1);
  }
  createdAt = parsedDate.toISOString();
} else if (process.env['SOURCE_DATE_EPOCH'] !== undefined) {
  const epoch = Number(process.env['SOURCE_DATE_EPOCH']);
  if (!Number.isFinite(epoch)) {
    console.error(`SOURCE_DATE_EPOCH 非法：${process.env['SOURCE_DATE_EPOCH']}`);
    process.exit(1);
  }
  createdAt = new Date(epoch * 1000).toISOString();
}
const manifest = {
  format: 'gongkao-content-pack',
  formatVersion: 1,
  packId,
  name,
  version,
  createdAt,
  questionCount: rows.length,
  shards,
  ...(papers !== undefined ? { papers: papersForManifest(papers) } : {}),
  ...(seedOnly ? { seedOnly: true } : {})
};
writeFileSync(join(buildingDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');

// 提交：旧包先改名保留，新包 rename 成功后删除旧包；失败则恢复旧包并清理临时目录。
const backupDir = `${outDir}.old-${process.pid}`;
rmSync(backupDir, { recursive: true, force: true });
const hadOld = existsSync(outDir);
try {
  if (hadOld) renameSync(outDir, backupDir);
  renameSync(buildingDir, outDir);
  committed = true;
} catch (error) {
  try {
    if (!existsSync(outDir) && existsSync(backupDir)) renameSync(backupDir, outDir);
  } catch {
    // 恢复旧包失败时保留 backupDir 供人工处理
  }
  console.error(`提交内容包失败（旧包已保留）：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
if (hadOld) {
  try {
    rmSync(backupDir, { recursive: true, force: true });
  } catch {
    // 旧包清理失败不影响新包可用性
  }
}

console.log(`\n内容包已生成：${outDir}`);
console.log(`  packId=${packId} version=${version} 共 ${rows.length} 题，${shards.length} 个分片`);
console.log('  下一步：内容包留在 历年试卷/题库/.build/发布包/（内置，打包时复制）或提交到 GitHub 私有仓库，');
console.log('  然后运行 npm run verify:content 校验，或启动应用自动导入。');
