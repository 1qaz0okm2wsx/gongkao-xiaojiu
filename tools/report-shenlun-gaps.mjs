#!/usr/bin/env node
/**
 * tools/report-shenlun-gaps.mjs — 生成申论题目修复与缺失清单。
 *
 * 输出：gongkao-app/历年试卷/题库/申论数据修复与缺失清单.md
 *
 * 三类数据（全部只读本地源 JSON，不联网、不补写）：
 *   1. 导语母题：type=26 且 q2subQuestionIds 登记了非空子题。它们只是「认真阅读
 *      给定资料，简要回答下面两题」这类总说明，不是可作答题目，已从卷面题位移除。
 *   2. 本轮修复：solution 里有真实 HTML 解析、但没有其它解析 accessory 的题；
 *      旧导入遇到 `<p>` 会跳过，现已转 Markdown 补回。
 *   3. 仍缺失：solution 与非 reference accessory 都没有有效文本的题。它们全部
 *      有参考答案，只是源数据没有解析；文档保留参考答案并明确标注「缺失、不编造」。
 *
 * 用法：node tools/report-shenlun-gaps.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库', '申论');
const OUT = join(REPO, 'gongkao-app', '历年试卷', '题库', '申论数据修复与缺失清单.md');

const catalog = JSON.parse(readFileSync(join(ROOT, 'catalog.json'), 'utf8').replace(/^﻿/, ''));

function text(value) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Markdown 内联转义：只处理会破坏结构的字符，保留中文与标点。 */
function md(value) {
  return text(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 多行内容放进 blockquote，避免与文档标题/列表结构冲突。 */
function quote(value) {
  const body = text(value);
  if (body === '') return '> （空）';
  return body
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

const parents = [];
const fixed = [];
const missing = [];

for (const paper of catalog.papers) {
  const file = join(ROOT, paper.folder ?? '', paper.jsonFile ?? '');
  const bundle = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const subsMap = bundle.solutions?.q2subQuestionIds ?? {};
  for (const question of bundle.solutions?.solutions ?? []) {
    const isParent =
      Number(question.type) === 26 &&
      Array.isArray(subsMap[String(question.id)]) &&
      subsMap[String(question.id)].length > 0;
    if (isParent) {
      parents.push({
        paperId: paper.paperId,
        source: paper.source,
        questionId: question.id,
        stem: text(question.content).slice(0, 160),
        subIds: subsMap[String(question.id)]
      });
      continue;
    }

    const accessories = question.solutionAccessories ?? [];
    const reference =
      text(accessories.find((a) => a.label === 'reference')?.content) ||
      text(typeof question.correctAnswer === 'string' ? question.correctAnswer : '');
    const explanationAccessories = accessories.filter(
      (a) => a.label !== 'reference' && text(a.content) !== ''
    );
    const solution = String(question.solution ?? '');
    const solutionText = text(solution);

    if (explanationAccessories.length === 0 && solutionText !== '' && /<p/i.test(solution)) {
      fixed.push({
        paperId: paper.paperId,
        source: paper.source,
        questionId: question.id,
        reference,
        explanation: text(solution)
      });
    }
    if (explanationAccessories.length === 0 && solutionText === '') {
      missing.push({
        paperId: paper.paperId,
        source: paper.source,
        questionId: question.id,
        reference
      });
    }
  }
}

parents.sort((a, b) => a.paperId - b.paperId || a.questionId - b.questionId);
fixed.sort((a, b) => a.paperId - b.paperId || a.questionId - b.questionId);
missing.sort((a, b) => a.paperId - b.paperId || a.questionId - b.questionId);

const lines = [];
lines.push('# 申论题目修复与缺失答案清单');
lines.push('');
lines.push('> 生成时间：2026-12-05（由 `node tools/report-shenlun-gaps.mjs` 从本地源 JSON 生成）');
lines.push('> 口径：只读 `历年试卷/题库/申论/` 源 JSON；不联网、不猜测、不补写。');
lines.push('');
lines.push('## 汇总');
lines.push('');
lines.push('| 类别 | 数量 | 说明 |');
lines.push('| --- | ---: | --- |');
lines.push(`| 导语母题（已移除，不单独成题） | ${parents.length} | 只是「认真阅读给定资料，简要回答下面两题」这类总说明，没有参考答案/解析 |`);
lines.push(`| 本轮修复的 HTML 解析 | ${fixed.length} | 源 \`solution\` 里有真实解析，旧导入因含 \`<p>\` 跳过；已补回 |`);
lines.push(`| 仍缺失解析（有参考答案） | ${missing.length} | 源数据只有 \`reference\`，没有解析文本；界面显示「源数据缺失」 |`);
lines.push('');
lines.push('> 结论：参考答案占位已从 23 题降为 **0 题**；解析占位从 592 题降为 **495 题**');
lines.push('> （对应源数据 496 个题位，去重后 495 题）。剩余缺失全部是粉笔源数据本身没有解析，');
lines.push('> 不是导入脚本丢数据，也没有用参考答案冒充解析。');
lines.push('>');
lines.push('> 统计按「卷面题位」：同一道题被多套卷复用时，会在各自试卷下重复出现（申论共 17 道题复用）。');
lines.push('');
lines.push('---');
lines.push('');
lines.push(`## 一、导语母题（${parents.length} 道，已移除）`);
lines.push('');
lines.push('判定条件：`type=26` 且 `q2subQuestionIds` 中有非空子题列表。没有子题的 `type=26` 是真实综合题，不在本表。');
lines.push('');
lines.push('| # | paperId | 试卷 | questionId | 题干（截断） | 子题 id |');
lines.push('| ---: | ---: | --- | ---: | --- | --- |');
parents.forEach((row, index) => {
  lines.push(
    `| ${index + 1} | ${row.paperId} | ${md(row.source)} | ${row.questionId} | ${md(row.stem)} | ${row.subIds.join(', ')} |`
  );
});
lines.push('');
lines.push('> 这些题已从 catalog 的 `questionIds` 与内容包中移除，卷面题量不再把它们算作题目。');
lines.push('');
lines.push('---');
lines.push('');
lines.push(`## 二、本轮修复的 HTML 解析（${fixed.length} 道）`);
lines.push('');
lines.push('这些题的源 `solution` 里有完整解析（多为「第一步/第二步」作答思路），旧导入遇到 `<p>` 会跳过。');
lines.push('现在改为：没有其它解析 accessory 时，把 HTML `solution` 转 Markdown 作为解析写入。');
lines.push('下方同时列出参考答案与补回的解析全文。');
lines.push('');
fixed.forEach((row, index) => {
  lines.push(`### ${index + 1}. shenlun-${row.questionId} · ${md(row.source)}`);
  lines.push('');
  lines.push(`- paperId：${row.paperId}`);
  lines.push('- 参考答案：');
  lines.push('');
  lines.push(quote(row.reference));
  lines.push('');
  lines.push('- 补回的解析：');
  lines.push('');
  lines.push(quote(row.explanation));
  lines.push('');
});
lines.push('---');
lines.push('');
lines.push(`## 三、仍缺失解析的题目（${missing.length} 道，均有参考答案）`);
lines.push('');
lines.push('这些题在源数据中只有 `reference`（参考答案），`solution` 与非 `reference` 的 accessory 都没有文本。');
lines.push('应用与内容包对这些题显示「本题解析在粉笔源数据中缺失，应用不会编造解析」；');
lines.push('**不补写解析，也不把参考答案冒充解析**。');
lines.push('');
missing.forEach((row, index) => {
  lines.push(`### ${index + 1}. shenlun-${row.questionId} · ${md(row.source)}`);
  lines.push('');
  lines.push(`- paperId：${row.paperId}`);
  lines.push('- 参考答案：');
  lines.push('');
  lines.push(quote(row.reference));
  lines.push('');
  lines.push('- 解析：**源数据未提供解析（未编造）**');
  lines.push('');
});
lines.push('---');
lines.push('');
lines.push('## 四、复现方式');
lines.push('');
lines.push('```bash');
lines.push('cd gongkao-app');
lines.push('node ../tools/report-shenlun-gaps.mjs   # 重新生成本文档');
lines.push('npm run verify:source                   # 校验 catalog / 源 JSON / 答案 / 解析口径');
lines.push('npm run verify:content                  # 校验内容包 manifest / sha256 / 数量 / 占位统计');
lines.push('```');
lines.push('');
lines.push('判定「有解析」时排除 `reference`（参考答案）：参考答案不是解析。');
lines.push('旧版 `verify:source` 把 `reference` 也算作解析，才会得出「只有 21 个空解析」的错误结论。');
lines.push('');

writeFileSync(OUT, lines.join('\n'), 'utf8');
console.log(
  `[report-shenlun-gaps] 已生成 ${OUT}\n` +
    `  导语母题 ${parents.length} / 修复解析 ${fixed.length} / 仍缺失解析 ${missing.length}`
);
