#!/usr/bin/env node
/**
 * tools/verify-content-pack.mjs — 离线校验题库内容包（不写数据库）。
 *
 * 用途：打包前确认 历年试卷/题库/.build/发布包/ 下的 manifest 与分片完整、sha256/count 一致、
 * 每道题至少有 stem/type/module/correctAnswer。应用导入前还会用 jsonValueToDto 做更严格校验。
 *
 * 用法：node tools/verify-content-pack.mjs [发布包目录]
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(REPO, 'gongkao-app');
const root = resolve(process.argv[2] ?? join(APP, '历年试卷', '题库', '.build', '发布包'));
const TYPES = new Set(['single_choice', 'multiple_choice', 'true_false', 'fill_blank', 'subjective', 'essay']);
const MODULES = new Set([
  'verbal', 'quantitative', 'judgment', 'data_analysis', 'common_knowledge', 'political_theory',
  'shenlun_summary', 'shenlun_analysis', 'shenlun_countermeasure', 'shenlun_essay', 'shenlun_practical_writing'
]);

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed += 1;
}

if (!existsSync(root)) {
  console.error(`内容包根目录不存在: ${root}`);
  process.exit(1);
}

const packDirs = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(root, entry.name))
  .filter((dir) => existsSync(join(dir, 'manifest.json')));

check('找到至少一个内容包', packDirs.length > 0, `${packDirs.length} 个`);

for (const dir of packDirs) {
  const label = dir.split(/[\\/]/).pop() ?? dir;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8').replace(/^﻿/, ''));
  } catch (error) {
    check(`[${label}] manifest 可解析`, false, error instanceof Error ? error.message : String(error));
    continue;
  }
  check(
    `[${label}] manifest 基本字段`,
    manifest.format === 'gongkao-content-pack' &&
      manifest.formatVersion === 1 &&
      typeof manifest.packId === 'string' &&
      /^[a-zA-Z0-9._-]+$/.test(manifest.packId) &&
      typeof manifest.version === 'string' &&
      manifest.version.length > 0 &&
      Number.isInteger(manifest.questionCount) &&
      manifest.questionCount > 0 &&
      Array.isArray(manifest.shards) &&
      manifest.shards.length > 0,
    `packId=${manifest.packId} version=${manifest.version} questions=${manifest.questionCount} shards=${manifest.shards?.length}`
  );
  if (!Array.isArray(manifest.shards)) continue;

  let total = 0;
  let errors = 0;
  let placeholderAnswers = 0;
  let placeholderExplanations = 0;
  const fingerprints = new Map();
  for (const shard of manifest.shards) {
    const file = shard.file;
    const safe =
      typeof file === 'string' &&
      file.length > 0 &&
      !file.includes('..') &&
      !file.includes('/') &&
      !file.includes('\\');
    const path = join(dir, file);
    if (!safe || !existsSync(path) || !statSync(path).isFile()) {
      check(`[${label}] 分片 ${String(file)} 存在且路径安全`, false);
      errors += 1;
      continue;
    }
    const content = readFileSync(path, 'utf-8');
    const sha = createHash('sha256').update(content, 'utf-8').digest('hex');
    let rows;
    try {
      rows = JSON.parse(content);
    } catch {
      rows = null;
    }
    const ok =
      Array.isArray(rows) &&
      rows.length === shard.count &&
      sha === shard.sha256;
    check(
      `[${label}] 分片 ${file}`,
      ok,
      ok ? `${rows.length} 题，sha256 匹配` : `count=${Array.isArray(rows) ? rows.length : 'n/a'}/${shard.count}，sha256=${sha === shard.sha256 ? '匹配' : '不匹配'}`
    );
    if (!ok) {
      errors += 1;
      continue;
    }
    total += rows.length;
    for (const [index, row] of rows.entries()) {
      const rowErrors = [];
      if (typeof row !== 'object' || row === null) {
        rowErrors.push('不是对象');
      } else {
        if (typeof row.stem !== 'string' || row.stem.trim() === '') rowErrors.push('stem 为空');
        if (!TYPES.has(row.type)) rowErrors.push('type 非法');
        if (!MODULES.has(row.module)) rowErrors.push('module 非法');
        if (typeof row.explanation !== 'string' || row.explanation.trim() === '') {
          rowErrors.push('explanation 为空');
        }
        const answer = row.correctAnswer;
        const emptyAnswer =
          answer === undefined ||
          answer === null ||
          (typeof answer === 'string' && answer.trim() === '') ||
          (Array.isArray(answer) && answer.length === 0);
        if (emptyAnswer) {
          rowErrors.push('correctAnswer 为空');
        } else {
          // 与 contentPackService.validatePackDto 同口径：选择题答案必须是选项范围内的字母
          const answers = Array.isArray(answer) ? answer : [answer];
          if (answers.some((item) => typeof item !== 'string' || item.trim() === '')) {
            rowErrors.push('correctAnswer 含空项/非字符串');
          }
          if (row.type === 'single_choice' && answers.length !== 1) {
            rowErrors.push('单选题答案数量必须为 1');
          }
          if (
            row.type === 'true_false' &&
            (typeof answer !== 'string' || !['true', 'false', '正确', '错误', '对', '错'].includes(answer))
          ) {
            rowErrors.push('判断题答案非法');
          }
          if (row.type === 'single_choice' || row.type === 'multiple_choice') {
            const options =
              typeof row.options === 'object' && row.options !== null && !Array.isArray(row.options)
                ? row.options
                : null;
            if (options === null || Object.keys(options).length < 2) {
              rowErrors.push('选择题选项不足 2 个');
            } else {
              const letters = new Set(Object.keys(options));
              for (const item of answers) {
                if (typeof item === 'string' && !letters.has(item.toUpperCase())) {
                  rowErrors.push(`答案 ${item} 不在选项范围内`);
                }
              }
            }
          }
        }
      }
      if (rowErrors.length > 0) {
        if (errors < 20) {
          console.log(`  FAIL  [${label}] ${file} #${index + 1}：${rowErrors.join('；')}`);
        }
        errors += 1;
      } else {
        // 源数据确实没有答案/解析时，构建脚本写入显式占位文本，不伪造内容；
        // 这里单独统计，避免把“非空占位”误当成“完整解析”。
        if (String(row.correctAnswer).includes('粉笔源数据未提供参考答案')) placeholderAnswers += 1;
        if (String(row.explanation ?? '').includes('粉笔源数据未提供解析')) placeholderExplanations += 1;
        // 应用按题干指纹去重；内容包若含重复题干，manifest 题量会大于实际入库量。
        // 内容包可为同题干不同题写入 fingerprintKey（Fenbi id），此类题不会被合并。
        const key =
          typeof row.fingerprintKey === 'string' && row.fingerprintKey !== ''
            ? `${row.stem.replace(/\s+/g, ' ').trim()}#${row.fingerprintKey}`
            : row.stem.replace(/\s+/g, ' ').trim();
        fingerprints.set(key, (fingerprints.get(key) ?? 0) + 1);
      }
    }
  }
  const duplicates = [...fingerprints.entries()].filter(([, count]) => count > 1);
  check(
    `[${label}] 题干指纹唯一（避免 manifest 题量 > 实际入库量）`,
    duplicates.length === 0,
    duplicates.length === 0
      ? `${fingerprints.size} 个唯一题干`
      : `${duplicates.length} 组重复：${duplicates.slice(0, 3).map(([s]) => s.slice(0, 30)).join(' | ')}`
  );
  check(`[${label}] 总题量与错误数`, total === manifest.questionCount && errors === 0, `total=${total}/${manifest.questionCount} errors=${errors}`);
  if (placeholderAnswers > 0 || placeholderExplanations > 0) {
    console.log(
      `INFO  [${label}] 源数据缺失占位 — 参考答案 ${placeholderAnswers} 题 / 解析 ${placeholderExplanations} 题（显式占位，不伪造）`
    );
  }
}

console.log(`\n[verify-content-pack] ${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
