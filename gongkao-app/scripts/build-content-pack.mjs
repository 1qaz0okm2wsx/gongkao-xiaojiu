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
 *   node scripts/build-content-pack.mjs --source samples/示例题库.json \
 *     --pack-id starter --name "示例题库（内置）" --version 1.0.0 --out content-packs/starter
 *
 *   node scripts/build-content-pack.mjs --source-dir "D:/粉笔题库导出" \
 *     --pack-id fenbi-2026 --name "粉笔题库 2026" --version 2026.11.1 --out content-packs/fenbi-2026
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
const source = args['source'];
const sourceDir = args['source-dir'];
const packId = args['pack-id'];
const name = args['name'];
const version = args['version'];
const outDir = resolve(args['out'] ?? (packId !== undefined ? `content-packs/${packId}` : ''));
const shardSize = Math.max(1, Math.min(5000, Number.parseInt(args['shard-size'] ?? '1000', 10)));
const seedOnly = args['seed-only'] === 'true';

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

// 基础字段校验（更深层的选项/答案一致性由应用导入前的 jsonValueToDto 校验）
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
  if (r.correctAnswer === undefined || r.correctAnswer === null) {
    errors.push(`#${index + 1} 缺少 correctAnswer`);
  }
});
if (errors.length > 0) {
  console.error(`发现 ${errors.length} 条非法数据，未生成内容包：`);
  for (const line of errors.slice(0, 20)) console.error('  - ' + line);
  if (errors.length > 20) console.error(`  ... 其余 ${errors.length - 20} 条省略`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
const shards = [];
for (let offset = 0; offset < rows.length; offset += shardSize) {
  const part = rows.slice(offset, offset + shardSize);
  const file = `shard-${String(shards.length + 1).padStart(4, '0')}.json`;
  const content = JSON.stringify(part);
  writeFileSync(join(outDir, file), content, 'utf-8');
  const sha256 = createHash('sha256').update(content, 'utf-8').digest('hex');
  shards.push({ file, count: part.length, sha256 });
  console.log(`  ${file}: ${part.length} 题 (${(content.length / 1024).toFixed(1)} KB)`);
}

const manifest = {
  format: 'gongkao-content-pack',
  formatVersion: 1,
  packId,
  name,
  version,
  createdAt: new Date().toISOString(),
  questionCount: rows.length,
  shards,
  ...(seedOnly ? { seedOnly: true } : {})
};
writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');

console.log(`\n内容包已生成：${outDir}`);
console.log(`  packId=${packId} version=${version} 共 ${rows.length} 题，${shards.length} 个分片`);
console.log('  下一步：把该目录放在应用 content-packs/ 下（内置）或提交到 GitHub 私有仓库，');
console.log('  然后运行 npm run verify:content 校验，或启动应用自动导入。');
