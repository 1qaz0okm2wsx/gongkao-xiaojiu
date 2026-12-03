#!/usr/bin/env node
/**
 * tools/sync-source-catalog.mjs — 让 `历年试卷/题库/<科目>/catalog.json` 的文件字段与磁盘一致。
 *
 * 背景：catalog 曾用 `pdfFile` 同时充当「源 JSON 基名」。2026-12-03 源目录的 1,812 份
 * 原卷 PDF 被删除后，`pdfFile` 变成悬空路径：
 *   - 应用里 `pdfAvailable` 永远 false，界面却仍可能显示「原卷 PDF」；
 *   - `verify:source` 无法区分「本来就没有 PDF」和「PDF 丢了」。
 *
 * 本脚本做两件事（幂等）：
 *   1. 为每套卷写入 `jsonFile`（源 JSON 文件名，真实存在）；
 *   2. 删除指向不存在文件的 `pdfFile`；只有 PDF 真实存在时才保留。
 *
 * 用法：
 *   node tools/sync-source-catalog.mjs           # 只报告
 *   node tools/sync-source-catalog.mjs --apply   # 写回 catalog.json
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库');
const SUBJECTS = ['行测', '申论'];
const apply = process.argv.includes('--apply');

let failures = 0;
let changed = false;

function fail(message) {
  failures += 1;
  console.log(`FAIL  ${message}`);
}

function paperNames(paper) {
  const legacy = typeof paper.pdfFile === 'string' ? paper.pdfFile.trim() : '';
  const declared = typeof paper.jsonFile === 'string' ? paper.jsonFile.trim() : '';
  return {
    legacy,
    jsonFile: declared !== '' ? declared : legacy.replace(/\.pdf$/i, '.json')
  };
}

for (const subject of SUBJECTS) {
  const root = join(LIBRARY, subject);
  const catalogFile = join(root, 'catalog.json');
  if (!existsSync(catalogFile)) {
    fail(`[${subject}] catalog.json 不存在：${catalogFile}`);
    continue;
  }
  const original = readFileSync(catalogFile, 'utf8');
  const catalog = JSON.parse(original.replace(/^﻿/, ''));
  const papers = Array.isArray(catalog.papers) ? catalog.papers : [];

  let jsonPresent = 0;
  let jsonMissing = 0;
  let pdfKept = 0;
  let pdfDropped = 0;
  const missingJsonSamples = [];
  const droppedPdfSamples = [];

  for (const paper of papers) {
    const folder = typeof paper.folder === 'string' ? paper.folder : '';
    const { legacy, jsonFile } = paperNames(paper);
    if (jsonFile === '') {
      fail(`[${subject}] ${paper.source ?? paper.paperId} 既没有 jsonFile 也没有 pdfFile`);
      continue;
    }
    const jsonPath = join(root, folder, jsonFile);
    if (existsSync(jsonPath)) {
      jsonPresent += 1;
    } else {
      jsonMissing += 1;
      if (missingJsonSamples.length < 5) missingJsonSamples.push(`${folder}/${jsonFile}`);
    }

    if (legacy !== '') {
      const pdfPath = join(root, folder, legacy);
      if (existsSync(pdfPath)) {
        pdfKept += 1;
      } else {
        pdfDropped += 1;
        if (droppedPdfSamples.length < 5) droppedPdfSamples.push(`${folder}/${legacy}`);
        if (apply) delete paper.pdfFile;
      }
    }

    if (apply) paper.jsonFile = jsonFile;
  }

  if (jsonMissing > 0) {
    fail(
      `[${subject}] 源 JSON 缺失 ${jsonMissing} 套：${missingJsonSamples.join('；')}` +
        (jsonMissing > missingJsonSamples.length ? '…' : '')
    );
  }

  if (apply) {
    // 保持仓库现有的 1 空格缩进与结尾换行，避免无意义的大 diff。
    const next = `${JSON.stringify(catalog, null, 1)}\n`;
    changed = changed || next !== original;
    writeFileSync(catalogFile, next, 'utf8');
  }

  console.log(
    `[${subject}] papers=${papers.length} json 存在=${jsonPresent} 缺失=${jsonMissing}；` +
      `PDF 保留=${pdfKept} 删除悬空=${pdfDropped}`
  );
  if (pdfDropped > 0) {
    console.log(
      `[${subject}] 悬空 pdfFile 样例：${droppedPdfSamples.join('；')}` +
        (pdfDropped > droppedPdfSamples.length ? '…' : '')
    );
  }
}

if (failures > 0) {
  console.log(`[sync-source-catalog] FAIL（${failures} 项失败）`);
  process.exit(1);
}
console.log(
  apply
    ? `[sync-source-catalog] 已写回 catalog.json${changed ? '' : '（内容无变化）'}`
    : '[sync-source-catalog] 检查通过；加 --apply 写回 catalog.json'
);
