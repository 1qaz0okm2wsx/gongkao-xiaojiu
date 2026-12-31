#!/usr/bin/env node
/**
 * tools/verify-images.mjs — 校验内容包里的题目图片确实内嵌、可解码、离线可用。
 *
 * 检查：
 * - 所有 Markdown 图片都是 data:image/...;base64；
 * - 不允许残留远程图片（http/https/protocol-relative）或 raw <img>；
 * - data URI 的 base64 可解码，且 PNG/JPEG/GIF/WebP 魔数与 MIME 一致；
 * - 输出每题图片数量统计。
 *
 * 用法：node tools/verify-images.mjs [发布包目录]
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'gongkao-app');
const root = resolve(process.argv[2] ?? join(APP, '历年试卷', '题库', '.build', '发布包'));

if (!existsSync(root)) {
  console.error(`内容包根目录不存在：${root}`);
  process.exit(1);
}

const DATA_IMAGE_RE = /!\[[^\]]*\]\((data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+))\)/g;
const MAGIC = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: Buffer.from([0xff, 0xd8, 0xff]),
  gif: Buffer.from('GIF8', 'ascii'),
  webp: Buffer.from('RIFF', 'ascii')
};
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed += 1;
}

const packs = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(root, entry.name))
  .filter((dir) => existsSync(join(dir, 'manifest.json')));

let totalQuestions = 0;
let totalImages = 0;
let packsWithImages = 0;

for (const dir of packs) {
  const label = dir.split(/[\\/]/).pop() ?? dir;
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8').replace(/^﻿/, ''));
  let questions = [];
  let missingShards = 0;
  for (const shard of manifest.shards ?? []) {
    const file = join(dir, shard.file);
    if (!existsSync(file) || typeof shard.file !== 'string' || shard.file.includes('..')) {
      missingShards += 1;
      continue;
    }
    const rows = JSON.parse(readFileSync(file, 'utf-8'));
    if (Array.isArray(rows)) questions.push(...rows);
  }
  check(`[${label}] 分片齐全`, missingShards === 0, `缺失/非法 ${missingShards} 个`);
  let imageCount = 0;
  let remoteImages = 0;
  let rawImgTags = 0;
  let badData = 0;
  let unknownDataImages = 0;
  const perQuestion = [];
  for (const q of questions) {
    const fields = [
      q.stem,
      q.explanation,
      q.material,
      q.correctAnswer,
      ...Object.values(q.options ?? {})
    ].filter((x) => typeof x === 'string');
    let count = 0;
    for (const text of fields) {
      let matchedHere = 0;
      for (const match of text.matchAll(DATA_IMAGE_RE)) {
        count += 1;
        matchedHere += 1;
        const mime = match[2];
        const bytes = Buffer.from(match[3], 'base64');
        const magic =
          mime === 'png'
            ? bytes.subarray(0, 8).equals(MAGIC.png)
            : mime === 'jpeg'
              ? bytes.subarray(0, 3).equals(MAGIC.jpg)
              : mime === 'gif'
                ? bytes.subarray(0, 4).equals(MAGIC.gif)
                : bytes.length >= 12 &&
                  bytes.subarray(0, 4).equals(MAGIC.webp) &&
                  bytes.subarray(8, 12).toString('ascii') === 'WEBP';
        if (!magic) badData += 1;
      }
      // 其它形态的 data:image（如非标准 Markdown 语法）不被上面的正则识别 → 单独计为未知形态
      const allData = (text.match(/data:image\//g) ?? []).length;
      if (allData > matchedHere) unknownDataImages += allData - matchedHere;
      if (/!\[[^\]]*\]\((?:https?:)?\/\//.test(text)) remoteImages += 1;
      if (/<img\b/i.test(text)) rawImgTags += 1;
    }
    if (count > 0) perQuestion.push({ id: q.source ?? '', count });
    imageCount += count;
  }
  totalQuestions += questions.length;
  totalImages += imageCount;
  if (imageCount > 0) packsWithImages += 1;
  check(
    `[${label}] data URI 图片可解码`,
    badData === 0 && unknownDataImages === 0,
    badData === 0 && unknownDataImages === 0
      ? `${imageCount} 张`
      : `${badData} 张损坏，${unknownDataImages} 处未知图片语法`
  );
  check(
    `[${label}] 无远程图片 / raw img 残留`,
    remoteImages === 0 && rawImgTags === 0,
    `remote=${remoteImages} rawImg=${rawImgTags}`
  );
  console.log(
    `INFO  [${label}] 题量 ${questions.length}，含图题 ${perQuestion.length}，内嵌图片 ${imageCount}`
  );
}

check(
  '至少一个内容包含内嵌图片',
  packsWithImages > 0 && totalImages > 0,
  `${packsWithImages} 包 / ${totalQuestions} 题 / ${totalImages} 张`
);
console.log(`\n[verify-images] ${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
