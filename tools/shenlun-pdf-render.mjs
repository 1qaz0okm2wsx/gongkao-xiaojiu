#!/usr/bin/env node
/**
 * tools/shenlun-pdf-render.mjs — 从申论源 JSON 在本地渲染「试卷 PDF」与「答案与解析 PDF」。
 *
 * 输入：gongkao-app/历年试卷/题库/申论/<group>/<region>/<year>/<source>-<paperId>.json
 * 输出：
 *   试卷 PDF      历年试卷/题库/申论/<...>/<source>-<paperId>.pdf（已存在的官方原卷不覆盖）
 *   答案与解析 PDF 历年试卷/题库答案及解析/申论/<...>/<source>-<paperId>-答案与解析.pdf
 *
 * 只使用 JSON 里真实的题干/材料/参考答案/解析；图片按需下载嵌入，失败不影响整卷。
 *
 * 用法：
 *   node tools/shenlun-pdf-render.mjs [--mode both|paper|answer] [--paper <id>] [--limit N] [--concurrency 4] [--force]
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireApp = createRequire(join(REPO, 'gongkao-app', 'package.json'));
const PDFDocument = requireApp('pdfkit');
const sharp = requireApp('sharp');

const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库', '申论');
const ANSWER_ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库答案及解析', '申论');
const QUEUE = JSON.parse(readFileSync(join(REPO, '.cache', 'shenlun-queue.json'), 'utf8').replace(/^﻿/, ''));
const FONT = 'C:/Windows/Fonts/simhei.ttf';

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
}
const MODE = arg('mode', 'both');
const ONLY = String(arg('paper', ''));
const LIMIT = Number.parseInt(arg('limit', '0'), 10);
const CONCURRENCY = Math.max(1, Number.parseInt(arg('concurrency', '4'), 10));
const FORCE = argv.includes('--force');

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·',
  times: '×', divide: '÷', plusmn: '±', deg: '°', permil: '‰', le: '≤', ge: '≥', ne: '≠'
};
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const n = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[body.toLowerCase()] ?? m;
  });
}

function htmlToParts(html) {
  if (typeof html !== 'string') return [];
  const parts = [];
  let text = html;
  text = text.replace(/\[materialid\]\d+\[\/materialid\]/g, '');
  text = text.replace(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi, (_, src) => `\n\u0001${src}\u0001\n`);
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/p\s*>/gi, '\n');
  text = text.replace(/<li\b[^>]*>/gi, '\n- ');
  text = text.replace(/<\/(?:p|div|h[1-6]|li|tr)\s*>/gi, '\n');
  text = text.replace(/<(?:td|th)\b[^>]*>/gi, ' | ');
  text = text.replace(/<[^>]+>/g, '');
  text = decode(text).replace(/\r\n?/g, '\n');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') {
      if (parts.length > 0 && parts[parts.length - 1].type === 'text') parts[parts.length - 1].text += '\n';
      continue;
    }
    const m = /^\u0001(.+?)\u0001$/.exec(trimmed);
    if (m) parts.push({ type: 'img', url: m[1] });
    else parts.push({ type: 'text', text: trimmed });
  }
  return parts;
}

const imageCache = new Map();
const inflight = new Map();
async function fetchImage(url, attempt = 1) {
  let normalized = String(url ?? '').trim();
  if (normalized.startsWith('//')) normalized = `https:${normalized}`;
  if (normalized.startsWith('/')) normalized = `https://www.fenbi.com${normalized}`;
  if (!/^https?:\/\//.test(normalized)) return null;
  if (imageCache.has(normalized)) return imageCache.get(normalized);
  if (inflight.has(normalized)) return inflight.get(normalized);
  const promise = (async () => {
    try {
      const res = await fetch(normalized, {
        headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.fenbi.com/' },
        signal: AbortSignal.timeout(30000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = Buffer.from(await res.arrayBuffer());
      if (raw.length === 0) throw new Error('empty');
      const isJpeg = raw.length > 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff;
      return isJpeg ? raw : await sharp(raw).rotate().resize({ width: 700, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer();
    } catch {
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
        return fetchImage(url, attempt + 1);
      }
      return null;
    }
  })();
  inflight.set(normalized, promise);
  const result = await promise;
  inflight.delete(normalized);
  imageCache.set(normalized, result);
  return result;
}

function ensureSpace(doc, height = 70) {
  if (doc.y > doc.page.height - doc.page.margins.bottom - height) doc.addPage();
}

async function writeParts(doc, parts, opts = {}) {
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  for (const part of parts) {
    if (part.type === 'img') {
      const bytes = await fetchImage(part.url);
      if (bytes === null) continue;
      ensureSpace(doc, 170);
      try {
        doc.image(bytes, { fit: [width, 180] });
        doc.moveDown(0.35);
      } catch {
        /* 坏图跳过 */
      }
    } else {
      ensureSpace(doc, 24);
      doc.text(part.text, { width, lineGap: 2 });
    }
  }
  if (opts.moveDown !== false) doc.moveDown(0.5);
}

function addFooter(doc) {
  const page = doc.page;
  doc.fontSize(8).fillColor('#999');
  doc.text('公考小究 · 数据来自粉笔题库', 38, page.height - 26, { align: 'center', width: page.width - 76, lineBreak: false });
  doc.fillColor('#111');
}

function scoreLine(q) {
  const acc = (q.accessories ?? []).find((a) => a && typeof a === 'object' && (a.score !== undefined || a.wordCount !== undefined));
  if (acc === undefined) return '';
  const bits = [];
  if (Number.isFinite(Number(acc.score)) && Number(acc.score) > 0) bits.push(`分值 ${acc.score} 分`);
  if (Number.isFinite(Number(acc.wordCount)) && Number(acc.wordCount) > 0) bits.push(`作答字数 ${acc.wordCount} 字`);
  return bits.join(' · ');
}

function referenceOf(q) {
  const acc = (q.solutionAccessories ?? []).find((a) => a.label === 'reference');
  if (acc && typeof acc.content === 'string' && acc.content.trim() !== '') return acc.content;
  if (typeof q.correctAnswer === 'string' && q.correctAnswer.trim() !== '') return q.correctAnswer;
  return '';
}

const EXPLAIN_LABELS = {
  demonstrate: '解析',
  zstz: '知识拓展',
  thought: '作答思路',
  process: '作答过程',
  method: '方法点拨'
};

function renderPaper(bundle, source, pdfPath) {
  return new Promise(async (resolvePdf, rejectPdf) => {
    try {
      const solutions = bundle.solutions?.solutions ?? [];
      const materials = bundle.solutions?.materials ?? [];
      const info = bundle.info ?? {};
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 42, bottom: 42, left: 42, right: 42 },
        info: { Title: `${info.name ?? source}（试卷）` }
      });
      const stream = createWriteStream(pdfPath);
      doc.pipe(stream);
      doc.font(FONT);

      doc.fontSize(17).fillColor('#111').text(info.name ?? source, { align: 'center' });
      doc.moveDown(0.2);
      doc.fontSize(9).fillColor('#666').text(
        `${source} · 共 ${solutions.length} 题` + (materials.length > 0 ? ` · ${materials.length} 则材料` : ''),
        { align: 'center' }
      );
      doc.moveDown(0.8).fillColor('#111');

      if (materials.length > 0) {
        doc.fontSize(13).text('给定资料', { underline: true });
        doc.moveDown(0.4);
        for (let i = 0; i < materials.length; i += 1) {
          const material = materials[i];
          ensureSpace(doc, 50);
          doc.fontSize(11).fillColor('#333').text(`给定资料${i + 1}`);
          doc.moveDown(0.2).fillColor('#111').fontSize(9.5);
          await writeParts(doc, htmlToParts(material?.content));
          doc.moveDown(0.4);
        }
        if (doc.y > 120) doc.addPage();
      }

      doc.fontSize(13).fillColor('#111').text('作答要求', { underline: true });
      doc.moveDown(0.4);
      for (let i = 0; i < solutions.length; i += 1) {
        const q = solutions[i];
        ensureSpace(doc, 80);
        doc.fontSize(10).fillColor('#111').text(`${i + 1}. `, { continued: true });
        await writeParts(doc, htmlToParts(q?.content), { moveDown: false });
        doc.moveDown(0.2);
        const meta = scoreLine(q);
        if (meta !== '') {
          doc.fontSize(8.5).fillColor('#666').text(`（${meta}）`);
          doc.fillColor('#111');
        }
        doc.moveDown(0.5);
      }

      addFooter(doc);
      stream.on('finish', () => resolvePdf());
      stream.on('error', rejectPdf);
      doc.end();
    } catch (error) {
      rejectPdf(error);
    }
  });
}

function renderAnswers(bundle, source, pdfPath) {
  return new Promise(async (resolvePdf, rejectPdf) => {
    try {
      const solutions = bundle.solutions?.solutions ?? [];
      const info = bundle.info ?? {};
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 42, bottom: 42, left: 42, right: 42 },
        info: { Title: `${info.name ?? source}（答案与解析）` }
      });
      const stream = createWriteStream(pdfPath);
      doc.pipe(stream);
      doc.font(FONT);

      doc.fontSize(17).fillColor('#111').text(`${info.name ?? source}`, { align: 'center' });
      doc.fontSize(12).fillColor('#333').text('答案与解析', { align: 'center' });
      doc.fontSize(9).fillColor('#666').text(`${source} · 共 ${solutions.length} 题`, { align: 'center' });
      doc.moveDown(0.9).fillColor('#111');

      for (let i = 0; i < solutions.length; i += 1) {
        const q = solutions[i];
        ensureSpace(doc, 100);
        doc.fontSize(10).fillColor('#111').text(`${i + 1}. `, { continued: true });
        await writeParts(doc, htmlToParts(q?.content), { moveDown: false });
        doc.moveDown(0.25);
        const meta = scoreLine(q);
        if (meta !== '') {
          doc.fontSize(8.5).fillColor('#666').text(`（${meta}）`);
          doc.fillColor('#111');
        }
        doc.moveDown(0.35);

        doc.fontSize(11).fillColor('#b3261e').text('参考答案');
        doc.moveDown(0.2).fillColor('#111').fontSize(9.5);
        const reference = referenceOf(q);
        if (reference === '') doc.text('（粉笔源数据未提供参考答案）');
        else await writeParts(doc, htmlToParts(reference));

        for (const acc of q.solutionAccessories ?? []) {
          if (acc === null || typeof acc !== 'object' || acc.label === 'reference') continue;
          const content = typeof acc.content === 'string' ? acc.content : '';
          if (content.trim() === '') continue;
          const title = EXPLAIN_LABELS[acc.label] ?? String(acc.label ?? '解析');
          ensureSpace(doc, 60);
          doc.fontSize(11).fillColor('#333').text(title);
          doc.moveDown(0.2).fillColor('#111').fontSize(9.5);
          await writeParts(doc, htmlToParts(content));
        }
        doc.moveDown(0.7);
      }

      addFooter(doc);
      stream.on('finish', () => resolvePdf());
      stream.on('error', rejectPdf);
      doc.end();
    } catch (error) {
      rejectPdf(error);
    }
  });
}

/* ============================== 主流程 ============================== */

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.build') continue;
      walk(full, out);
    } else if (entry.name.endsWith('.json') && entry.name !== 'catalog.json') out.push(full);
  }
  return out;
}

const queueById = new Map(QUEUE.map((p) => [String(p.paperId), p]));
const files = walk(LIBRARY);
const tasks = [];
for (const file of files) {
  const base = basename(file).slice(0, -'.json'.length);
  const m = /-(\d+)$/.exec(base);
  if (m === null) continue;
  const paperId = m[1];
  if (ONLY !== '' && ONLY !== paperId) continue;
  const relDir = relative(LIBRARY, dirname(file));
  const paperPdf = join(dirname(file), `${base}.pdf`);
  const answerPdf = join(ANSWER_ROOT, relDir, `${base}-答案与解析.pdf`);
  tasks.push({ file, base, paperPdf, answerPdf, paperId });
}
tasks.sort((a, b) => Number(a.paperId) - Number(b.paperId));
const limited = LIMIT > 0 ? tasks.slice(0, LIMIT) : tasks;
console.log(
  `[shenlun-pdf] 待处理 ${limited.length} 套（mode=${MODE}, concurrency=${CONCURRENCY}）`
);

let cursor = 0;
let done = 0;
let paperOk = 0;
let answerOk = 0;
let skippedPaper = 0;
let skippedAnswer = 0;
let failed = 0;

const workers = Array.from({ length: CONCURRENCY }, async () => {
  while (true) {
    const index = cursor;
    cursor += 1;
    if (index >= limited.length) return;
    const task = limited[index];
    try {
      if (MODE === 'paper' || MODE === 'both') {
        if (existsSync(task.paperPdf) && statSync(task.paperPdf).size > 10000 && !FORCE) skippedPaper += 1;
        else {
          const bundle = JSON.parse(readFileSync(task.file, 'utf8').replace(/^﻿/, ''));
          mkdirSync(dirname(task.paperPdf), { recursive: true });
          await renderPaper(bundle, queueById.get(task.paperId)?.source ?? task.base, task.paperPdf);
          paperOk += 1;
        }
      }
      if (MODE === 'answer' || MODE === 'both') {
        if (existsSync(task.answerPdf) && statSync(task.answerPdf).size > 10000 && !FORCE) skippedAnswer += 1;
        else {
          const bundle = JSON.parse(readFileSync(task.file, 'utf8').replace(/^﻿/, ''));
          mkdirSync(dirname(task.answerPdf), { recursive: true });
          await renderAnswers(bundle, queueById.get(task.paperId)?.source ?? task.base, task.answerPdf);
          answerOk += 1;
        }
      }
    } catch (error) {
      failed += 1;
      console.warn(`[shenlun-pdf] 失败 ${task.paperId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    done += 1;
    if (done % 25 === 0 || done === limited.length) {
      console.log(`[shenlun-pdf] ${done}/${limited.length} paper=${paperOk} answer=${answerOk} failed=${failed}`);
    }
  }
});
await Promise.all(workers);
console.log(
  `[shenlun-pdf] 完成：试卷 ${paperOk} 生成 / ${skippedPaper} 已存在；答案 ${answerOk} 生成 / ${skippedAnswer} 已存在；失败 ${failed}`
);
