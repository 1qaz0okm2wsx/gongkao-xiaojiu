#!/usr/bin/env node
/**
 * tools/fenbi-report-to-json.mjs — 把从已登录粉笔报告页导出的 UIA 文本解析成 QuestionImportDto[]。
 *
 * 原则：
 * - 只做解析，不生成、不修改题目内容；找不到完整字段的题直接跳过并报告原因；
 * - 正确答案来自页面「正确答案」上一行，绝不猜测；
 * - 跳过依赖图片/图表但文本中缺失材料的题（例如资料分析图）。
 *
 * 用法：
 *   node tools/fenbi-report-to-json.mjs <report.txt> <out.json> [--source-name=...]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const input = process.argv[2];
const output = process.argv[3];
if (input === undefined || output === undefined) {
  console.error('用法：node tools/fenbi-report-to-json.mjs <report.txt> <out.json> [--source-name=...]');
  process.exit(1);
}
const sourceNameArg = process.argv.find((a) => a.startsWith('--source-name='));
const sourceName = sourceNameArg?.slice('--source-name='.length) ?? '粉笔报告页';

const rawLines = readFileSync(resolve(input), 'utf-8').replace(/\r\n/g, '\n').split('\n');
const REPLACEMENT = '￼';

const MODULE_MAP = new Map([
  ['政治理论', 'political_theory'],
  ['常识判断', 'common_knowledge'],
  ['言语理解与表达', 'verbal'],
  ['数量关系', 'quantitative'],
  ['判断推理', 'judgment'],
  ['资料分析', 'data_analysis']
]);

function cleanLine(line) {
  return line.replace(new RegExp(REPLACEMENT, 'g'), '').replace(/ /g, ' ').replace(/[ \t]+$/g, '').trim();
}

function cleanText(lines) {
  return lines.map(cleanLine).filter((l) => l !== '').join('\n').trim();
}

function isQuestionNumber(line) {
  return /^\d+\.$/.test(line.trim());
}

function isOptionLabel(line) {
  return /^[A-Z]$/.test(line.trim());
}

/* ---------------- 模块边界：真实章节标题后紧跟（N题） ---------------- */
const moduleHeaders = [];
for (let i = 0; i < rawLines.length; i += 1) {
  const name = rawLines[i]?.trim();
  if (name === undefined || !MODULE_MAP.has(name)) continue;
  const next = rawLines[i + 1]?.trim() ?? '';
  if (/^（\d+题）$/.test(next)) {
    moduleHeaders.push({ line: i, name, module: MODULE_MAP.get(name) });
  }
}

function moduleAt(lineIndex) {
  let found = null;
  for (const header of moduleHeaders) {
    if (header.line < lineIndex) found = header;
    else break;
  }
  return found?.module ?? null;
}

/* ---------------- 文字材料：独立的「材料」行到题号标签之间 ---------------- */
const materials = [];
for (let i = 0; i < rawLines.length; i += 1) {
  if (rawLines[i]?.trim() !== '材料') continue;
  let j = i + 1;
  const content = [];
  while (j < rawLines.length) {
    const t = rawLines[j]?.trim() ?? '';
    if (/^\d+题$/.test(t) || t === '请选择题' || isQuestionNumber(t)) break;
    content.push(rawLines[j] ?? '');
    j += 1;
  }
  materials.push({ line: i, endLine: j, text: cleanText(content) });
}

function materialFor(lineIndex) {
  let found = null;
  for (const m of materials) {
    if (m.endLine <= lineIndex) found = m;
    else break;
  }
  if (found === null || found.text === '') return null;
  return found.text;
}

/* ---------------- 逐题解析 ---------------- */
const starts = [];
for (let i = 0; i < rawLines.length; i += 1) {
  if (isQuestionNumber(rawLines[i])) starts.push(i);
}

const questions = [];
const skipped = [];
for (let index = 0; index < starts.length; index += 1) {
  const start = starts[index];
  const end = starts[index + 1] ?? rawLines.length;
  const block = rawLines.slice(start, end);
  const number = Number.parseInt(rawLines[start].trim(), 10);
  const fail = (reason) => skipped.push({ number, reason });

  const typeIndex = block.findIndex((line) => /^(单选题|多选题|判断题|不定项选择题)$/.test(line.trim()));
  if (typeIndex < 0) {
    fail('缺少题型');
    continue;
  }
  const typeLabel = block[typeIndex].trim();
  const aIndex = block.findIndex((line, i) => i > typeIndex && line.trim() === 'A');
  if (aIndex < 0) {
    fail('缺少选项 A');
    continue;
  }
  const correctLabelIndex = block.findIndex((line, i) => i > aIndex && line.trim() === '正确答案');
  if (correctLabelIndex < 0) {
    fail('缺少正确答案标记');
    continue;
  }

  // 正确答案：页面「正确答案」标记前最近的非空独立字母行。
  // 必须先把这一行从 D 选项正文里排除，否则 D 选项会混入答案字母。
  let correct = null;
  let correctLetterIndex = -1;
  for (let i = correctLabelIndex - 1; i > aIndex; i -= 1) {
    const t = block[i]?.trim() ?? '';
    if (isOptionLabel(t)) {
      correct = t;
      correctLetterIndex = i;
      break;
    }
  }
  if (correct === null) {
    fail('无法确定正确答案');
    continue;
  }

  // 选项 A-D：取题干之后、答案字母之前按 A/B/C/D 顺序出现的独立字母行。
  const labels = [];
  for (let i = aIndex; i < correctLetterIndex; i += 1) {
    const t = block[i]?.trim() ?? '';
    if (isOptionLabel(t)) {
      const expected = String.fromCharCode(65 + labels.length);
      if (t === expected) labels.push(i);
      if (labels.length === 4) break;
    }
  }
  if (labels.length !== 4) {
    fail('选项不足 A-D');
    continue;
  }

  const options = {};
  let optionPlaceholders = 0;
  for (let k = 0; k < 4; k += 1) {
    const from = labels[k] + 1;
    const to = k === 3 ? correctLetterIndex : labels[k + 1];
    const rawOption = block.slice(from, to).join('\n');
    optionPlaceholders += (rawOption.match(new RegExp(REPLACEMENT, 'g')) ?? []).length;
    const text = cleanText(block.slice(from, to));
    options[String.fromCharCode(65 + k)] = text;
  }
  if (optionPlaceholders > 0) {
    fail(`选项含 ${optionPlaceholders} 个图片占位符`);
    continue;
  }
  if (Object.values(options).some((text) => text === '')) {
    const empties = Object.entries(options).filter(([, text]) => text === '').map(([k]) => k);
    fail(`存在空选项 ${empties.join('')}`);
    continue;
  }
  // 图形推理的选项只有图片，UIA 只留下 A/B/C/D 字母；这种题无法仅凭文本还原，跳过。
  if (Object.entries(options).some(([label, text]) => text.trim() === label)) {
    fail('选项为纯图片（只剩字母占位）');
    continue;
  }

  if (new Set(correct.split('')).size !== correct.length) {
    fail('正确答案格式异常');
    continue;
  }
  if (typeLabel === '单选题' && correct.length !== 1) {
    fail('单选题却有多字母答案');
    continue;
  }

  const stem = cleanText(block.slice(typeIndex + 1, aIndex));
  if (stem === '') {
    fail('题干为空（可能为纯图片题）');
    continue;
  }
  // 题干前的 3 个占位符是页面工具图标，不属于题目内容；去掉整行图标后再看
  // 是否仍有图片/公式占位符嵌入正文。含有正文图片的题无法仅凭文本还原，跳过。
  const stemLines = block.slice(typeIndex + 1, aIndex);
  const meaningfulStem = stemLines.filter((line) => line.trim() !== REPLACEMENT).join('\n');
  const stemPlaceholders = (meaningfulStem.match(new RegExp(REPLACEMENT, 'g')) ?? []).length;
  if (stemPlaceholders > 0) {
    fail(`题干正文含 ${stemPlaceholders} 个图片占位符`);
    continue;
  }
  // 图形推理/图表题的文字说明可能完整，但图形本身不在 UIA 文本里；不能把缺图的题
  // 当成完整题入库，否则用户看到的是无法作答的题。
  if (/(把下面的六个图形|选择最合适的一个填入问号处|左边为给定|左边为由|多面体|截面为|以下柱状图)/.test(stem)) {
    fail('题干依赖图形/图表');
    continue;
  }

  const explainIndex = block.findIndex((line, i) => i > correctLabelIndex && line.trim() === '解析');
  if (explainIndex < 0) {
    fail('缺少解析');
    continue;
  }
  const explainEnd = block.findIndex(
    (line, i) => i > explainIndex && ['考点', '来源', '笔记'].includes(line.trim())
  );
  const explanation = cleanText(block.slice(explainIndex + 1, explainEnd < 0 ? block.length : explainEnd));
  if (explanation === '') {
    fail('解析为空');
    continue;
  }
  // 页面在解析末尾会给出「故正确答案为X」，用它交叉校验答案；不一致绝不入库。
  const declared = explanation.match(/(?:故正确答案为|本题为选非题，故正确答案为)\s*([A-D]+)\s*。/);
  if (declared !== null && declared[1] !== correct) {
    fail(`页面答案与解析结尾不一致（${correct} vs ${declared[1]}）`);
    continue;
  }

  const pointIndex = block.findIndex((line, i) => i > correctLabelIndex && line.trim() === '考点');
  let subModule = '';
  if (pointIndex >= 0) {
    const pointEnd = block.findIndex((line, i) => i > pointIndex && ['来源', '笔记'].includes(line.trim()));
    const points = block.slice(pointIndex + 1, pointEnd < 0 ? block.length : pointEnd).map(cleanLine).filter(Boolean);
    subModule = points[0] ?? '';
  }

  const sourceIndex = block.findIndex((line, i) => i > correctLabelIndex && line.trim() === '来源');
  let sourceLine = '';
  if (sourceIndex >= 0) {
    for (let i = sourceIndex + 1; i < block.length; i += 1) {
      const t = cleanLine(block[i] ?? '');
      if (t !== '' && t !== '笔记') {
        sourceLine = t;
        break;
      }
    }
  }
  if (!/公务员|行测|申论/.test(sourceLine)) {
    fail('来源缺失');
    continue;
  }
  // source 是「试卷身份」，必须去掉每题末尾的「第N题」，否则每道题都会成为
  // 历年试卷页上的一张独立单题试卷。
  const paperSource = sourceLine.replace(/第\s*\d+\s*题\s*$/, '').trim();
  if (paperSource === '') {
    fail('试卷来源为空');
    continue;
  }

  const module = moduleAt(start);
  if (module === null) {
    fail('无法确定模块');
    continue;
  }
  const material = materialFor(start);
  // 资料分析依赖图表；UIA 文本拿不到图表，绝不能凭空补数据。
  if (module === 'data_analysis') {
    fail('资料分析依赖图表，文本导出不完整');
    continue;
  }
  if (material === null && subModule.includes('材料')) {
    fail('依赖材料但未找到文字材料');
    continue;
  }

  const yearMatch = paperSource.match(/(\d{4})年/);
  questions.push({
    type: typeLabel === '单选题' ? 'single_choice' : typeLabel === '多选题' ? 'multiple_choice' : 'single_choice',
    stem,
    options,
    correctAnswer: correct.length === 1 ? correct : correct.split(''),
    explanation,
    module,
    subModule,
    source: paperSource,
    year: yearMatch === null ? null : Number.parseInt(yearMatch[1], 10),
    tags: [sourceName, ...(subModule !== '' ? [subModule] : [])],
    material
  });
}

if (!existsSync(resolve(output))) {
  // parent dirs are expected to exist in the repo; write failure surfaces clearly.
}
writeFileSync(resolve(output), JSON.stringify(questions, null, 2) + '\n', 'utf-8');

console.log(`[report] 题块 ${starts.length}，入库 ${questions.length}，跳过 ${skipped.length}`);
if (process.env['REPORT_DEBUG'] === '1') {
  console.log('  跳过明细: ' + skipped.map((s) => `${s.number}:${s.reason}`).join(' | '));
}
const reasons = {};
for (const item of skipped) reasons[item.reason] = (reasons[item.reason] ?? 0) + 1;
for (const [reason, count] of Object.entries(reasons)) console.log(`  - ${reason}: ${count}`);
if (skipped.length > 0) console.log('  跳过题号: ' + skipped.map((s) => s.number).join(','));
const modules = {};
for (const q of questions) modules[q.module] = (modules[q.module] ?? 0) + 1;
console.log('  模块分布: ' + JSON.stringify(modules));
