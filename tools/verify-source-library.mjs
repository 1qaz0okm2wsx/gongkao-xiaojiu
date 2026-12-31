#!/usr/bin/env node
/**
 * tools/verify-source-library.mjs — 本地校验 `历年试卷/题库` 的行测 / 申论源数据。
 *
 * 只读本地文件，不联网、不抓粉笔、不改题库：
 *   - catalog.json 的 totalPapers / totalQuestions 与实际条目一致；
 *   - paperId / source 不重复；questionCount 与 questionIds.length 一致；
 *   - 每套卷的源 JSON 存在，且 solutions 数量与 questionCount 一致；
 *   - 行测每题有正确答案；行测 / 申论每题有解析（solution 或 solutionAccessories）——
 *     申论源数据已知缺失的题位登记在 `tools/verify-source-known-gaps.json` 基线中，
 *     未登记的新缺口直接失败（不再静默 warn 通过）；
 *   - catalog 的 jsonFile 真实存在；pdfFile 只允许在 PDF 真实存在时保留（悬空即失败）。
 *
 * 内容包的 manifest/sha256/图片由 `npm run verify:content` 与 `npm run verify:images` 检查。
 *
 * 用法：node tools/verify-source-library.mjs
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库');
const SUBJECTS = [
  { name: '行测', dir: '行测' },
  { name: '申论', dir: '申论' }
];

const KNOWN_GAPS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'verify-source-known-gaps.json');
let failures = 0;
let warnings = 0;

function pass(label, detail = '') {
  console.log(`PASS  ${label}${detail === '' ? '' : ` — ${detail}`}`);
}
function fail(label, detail = '') {
  failures += 1;
  console.log(`FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`);
}

let knownGapsBySubject = {};
try {
  const parsed = JSON.parse(readFileSync(KNOWN_GAPS_FILE, 'utf8'));
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    knownGapsBySubject = parsed;
  } else {
    fail('已知缺口基线格式非法', KNOWN_GAPS_FILE);
  }
} catch (error) {
  fail('读取已知缺口基线失败', `${KNOWN_GAPS_FILE} — ${error instanceof Error ? error.message : String(error)}`);
}
function warn(label, detail = '') {
  warnings += 1;
  console.log(`WARN  ${label}${detail === '' ? '' : ` — ${detail}`}`);
}
function info(label, detail = '') {
  console.log(`INFO  ${label}${detail === '' ? '' : ` — ${detail}`}`);
}
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 解析字段常是 HTML；<p>  </p>、&nbsp; 这类空白不能算“有解析”。 */
function meaningfulHtml(value) {
  return String(value ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function explanationOf(solution) {
  if (meaningfulHtml(solution.solution) !== '') return true;
  const accessories = Array.isArray(solution.solutionAccessories)
    ? solution.solutionAccessories
    : [];
  // `reference` 是参考答案，不是解析；把它算作解析会掩盖「有答案、没解析」的真实缺口。
  return accessories.some(
    (item) => item?.label !== 'reference' && meaningfulHtml(item?.content) !== ''
  );
}

/**
 * 粉笔申论把「认真阅读给定资料，简要回答下面两题」这类导语也放进 solutions，
 * 用 q2subQuestionIds 指向真正小题。导语没有答案/解析，不是可作答题目，
 * 不计入卷面题量。只跳过「type=26 且登记了子题」的导语。
 */
function answerableSolutions(data) {
  const solutions = Array.isArray(data?.solutions?.solutions) ? data.solutions.solutions : [];
  const subsMap = data?.solutions?.q2subQuestionIds ?? {};
  return solutions.filter((solution) => {
    const subs = subsMap[String(solution?.id)];
    return !(Number(solution?.type) === 26 && Array.isArray(subs) && subs.length > 0);
  });
}

function answerOf(solution) {
  const answer = solution.correctAnswer;
  if (answer !== null && typeof answer === 'object') {
    if (text(answer.choice) !== '') return true;
    if (text(answer.answer) !== '') return true;
  }
  return text(solution.answer) !== '';
}

function paperFolder(paper) {
  return paper.folder ?? (paper.folderRegion ? join(paper.folderRegion, String(paper.year)) : '');
}

function paperJsonPath(root, paper) {
  const declared = typeof paper.jsonFile === 'string' ? paper.jsonFile.trim() : '';
  const fileName =
    declared !== ''
      ? declared
      : String(paper.pdfFile ?? '').replace(/\.pdf$/i, '.json');
  return join(root, paperFolder(paper), fileName);
}

function paperPdfPath(root, paper) {
  const pdfFile = typeof paper.pdfFile === 'string' ? paper.pdfFile.trim() : '';
  return pdfFile === '' ? null : join(root, paperFolder(paper), pdfFile);
}

for (const subject of SUBJECTS) {
  const root = join(LIBRARY, subject.dir);
  const catalogFile = join(root, 'catalog.json');
  if (!existsSync(catalogFile)) {
    fail(`[${subject.name}] catalog.json 存在`);
    continue;
  }
  let catalog;
  try {
    catalog = JSON.parse(readFileSync(catalogFile, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    fail(`[${subject.name}] catalog.json 可解析`, error instanceof Error ? error.message : String(error));
    continue;
  }
  const papers = Array.isArray(catalog.papers) ? catalog.papers : [];
  const paperIds = new Set();
  const sources = new Set();
  const questionSlots = new Map();
  let totalSlots = 0;
  let jsonMissing = 0;
  let pdfDeclared = 0;
  let pdfMissing = 0;
  const danglingPdfSamples = [];
  let solutionMismatch = 0;
  let missingAnswer = 0;
  let missingExplanation = 0;
  const missingExplanationPapers = [];
  const missingExplanationKeys = [];
  const missingAnswerSamples = [];
  const knownGapsRaw = knownGapsBySubject[subject.name];
  const knownGaps = new Set(Array.isArray(knownGapsRaw) ? knownGapsRaw.map((k) => String(k)) : []);

  for (const paper of papers) {
    if (paperIds.has(paper.paperId)) fail(`[${subject.name}] paperId 重复：${paper.paperId}`);
    paperIds.add(paper.paperId);
    if (sources.has(paper.source)) fail(`[${subject.name}] source 重复：${paper.source}`);
    sources.add(paper.source);
    const ids = Array.isArray(paper.questionIds) ? paper.questionIds : [];
    totalSlots += ids.length;
    for (const id of ids) questionSlots.set(id, (questionSlots.get(id) ?? 0) + 1);
    if (ids.length !== paper.questionCount) {
      fail(
        `[${subject.name}] 题位/题量不一致：${paper.source}（questionCount=${paper.questionCount}, questionIds=${ids.length}）`
      );
    }
    const jsonFile = paperJsonPath(root, paper);
    if (!existsSync(jsonFile)) {
      jsonMissing += 1;
      continue;
    }
    const pdfPath = paperPdfPath(root, paper);
    if (pdfPath !== null) {
      pdfDeclared += 1;
      if (!existsSync(pdfPath)) {
        pdfMissing += 1;
        if (danglingPdfSamples.length < 5) {
          danglingPdfSamples.push(`${paperFolder(paper)}/${paper.pdfFile}`);
        }
      }
    }
    let data;
    try {
      data = JSON.parse(readFileSync(jsonFile, 'utf8').replace(/^﻿/, ''));
    } catch (error) {
      fail(
        `[${subject.name}] 源 JSON 可解析：${paper.source}`,
        error instanceof Error ? error.message : String(error)
      );
      continue;
    }
    const solutions = answerableSolutions(data);
    if (solutions.length !== paper.questionCount) {
      solutionMismatch += 1;
      continue;
    }
    let paperMissingExplanation = 0;
    for (const solution of solutions) {
      if (!explanationOf(solution)) {
        missingExplanation += 1;
        paperMissingExplanation += 1;
        missingExplanationKeys.push(`${String(paper.paperId)}:${String(solution?.id)}`);
      }
      if (subject.name === '行测' && !answerOf(solution)) {
        missingAnswer += 1;
        if (missingAnswerSamples.length < 8) {
          missingAnswerSamples.push(`${paper.source} / 题 ${String(solution.id)}`);
        }
      }
    }
    if (paperMissingExplanation > 0) {
      missingExplanationPapers.push(`${paper.source}（${paperMissingExplanation} 题）`);
    }
  }

  const reused = [...questionSlots.values()].filter((count) => count > 1);
  const uniqueQuestions = questionSlots.size;
  const expectedPapers = Number(catalog.totalPapers);
  const expectedQuestions = Number(catalog.totalQuestions);
  if (papers.length !== expectedPapers) {
    fail(`[${subject.name}] totalPapers`, `catalog=${expectedPapers}, 实际=${papers.length}`);
  } else {
    pass(`[${subject.name}] totalPapers`, `${papers.length} 套`);
  }
  if (totalSlots !== expectedQuestions) {
    fail(`[${subject.name}] totalQuestions`, `catalog=${expectedQuestions}, 实际=${totalSlots}`);
  } else {
    pass(`[${subject.name}] totalQuestions`, `${totalSlots} 个卷面题位`);
  }
  if (jsonMissing > 0) fail(`[${subject.name}] 源 JSON 齐全`, `缺 ${jsonMissing} 套`);
  else pass(`[${subject.name}] 源 JSON 齐全`, `${papers.length}/${papers.length}`);
  if (solutionMismatch > 0) fail(`[${subject.name}] 解答数量与题量一致`, `不一致 ${solutionMismatch} 套`);
  else pass(`[${subject.name}] 解答数量与题量一致`, `${papers.length} 套`);
  if (missingAnswer > 0) {
    fail(`[${subject.name}] 正确答案完整`, `缺 ${missingAnswer} 题：${missingAnswerSamples.join('；')}`);
  } else {
    pass(`[${subject.name}] 正确答案完整`, subject.name === '行测' ? `${totalSlots}/${totalSlots}` : '主观题不适用');
  }
  if (missingExplanation > 0) {
    const newMissing = missingExplanationKeys.filter((key) => !knownGaps.has(key));
    if (newMissing.length > 0) {
      fail(
        `[${subject.name}] 解析有空缺`,
        `${missingExplanation} 个题位，其中 ${newMissing.length} 个未登记在已知缺口基线：${newMissing
          .slice(0, 10)
          .join('；')}${newMissing.length > 10 ? '…' : ''}`
      );
    } else {
      pass(
        `[${subject.name}] 解析完整（已知源缺口无新增）`,
        `${missingExplanation}/${totalSlots} 个题位缺少解析，全部登记在 verify-source-known-gaps.json 基线（源数据未提供，不伪造）`
      );
      if (missingExplanationPapers.length > 0) {
        info(`[${subject.name}] 已知缺口分布`, missingExplanationPapers.slice(0, 5).join('；'));
      }
    }
  } else {
    pass(`[${subject.name}] 解析完整`, `${totalSlots}/${totalSlots}`);
  }
  const resolvedKnown = [...knownGaps].filter((key) => !missingExplanationKeys.includes(key));
  if (resolvedKnown.length > 0) {
    info(
      `[${subject.name}] 已知缺口已补回`,
      `${resolvedKnown.length} 条基线记录已不再缺失，可从 verify-source-known-gaps.json 移除`
    );
  }
  info(
    `[${subject.name}] 去重题 / 复用`,
    `唯一题 ${uniqueQuestions}；被多套卷复用的题 ${reused.length} 道 / ${reused.reduce(
      (sum, count) => sum + count,
      0
    )} 个题位`
  );
  if (pdfMissing > 0) {
    fail(
      `[${subject.name}] PDF 字段无悬空路径`,
      `声明 ${pdfDeclared} 份，缺失 ${pdfMissing} 份：${danglingPdfSamples.join('；')}`
    );
  } else {
    pass(
      `[${subject.name}] PDF 字段无悬空路径`,
      pdfDeclared === 0
        ? '当前源目录不保留 PDF，catalog 中没有 pdfFile 字段'
        : `声明 ${pdfDeclared} 份，全部存在`
    );
  }
}

console.log('');
if (failures > 0 || warnings > 0) {
  console.log(`[verify-source-library] FAIL（${failures} 项失败，${warnings} 项警告）`);
  process.exit(1);
}
console.log('[verify-source-library] PASS（0 项警告）');