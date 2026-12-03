#!/usr/bin/env node
/**
 * tools/fenbi-pdfkit-render.mjs — 用真实结构化数据在本地生成干净试卷 PDF（图片一起嵌入）。
 *
 * 用途：粉笔官方 PDF 接口有账号频率限制时，为已有 JSON 的试卷补齐可读 PDF。
 * - 只使用真实题干/选项/材料；不含答案/解析/粉笔标记；
 * - 图片按需下载并嵌入；网络失败时保留文字，不让整卷失败；
 * - 已存在的 PDF 不覆盖（保留官方原卷）。
 *
 * 用法：node tools/fenbi-pdfkit-render.mjs [--concurrency 4] [--paper 457]
 */
import { createWriteStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireApp = createRequire(join(REPO, 'gongkao-app', 'package.json'));
const PDFDocument = requireApp('pdfkit');
// sharp 只用于图片旋转/缩放；缺失时退回原图（图片会更大，但不影响导出）。
// 安装：npm install --prefix gongkao-app --include=optional（sharp 需要平台预编译包）。
let sharp = null;
try {
  sharp = requireApp('sharp');
} catch (error) {
  console.warn('[pdf] sharp 不可用，图片不缩放：', error instanceof Error ? error.message : String(error));
}
const ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const CATALOG = join(ROOT, 'catalog.json');
const FONT = 'C:/Windows/Fonts/simhei.ttf';
const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
}
const CONCURRENCY = Math.max(1, Number.parseInt(arg('concurrency', '4'), 10));
const ONLY = String(arg('paper', ''));

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–', middot: '·', times: '×', divide: '÷' };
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

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function htmlToParts(html) {
  if (typeof html !== 'string') return [];
  const parts = [];
  let text = html;
  text = text.replace(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi, (_, src) => `\n\u0001${src}\u0001\n`);
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p\s*>/gi, '\n').replace(/<p\b[^>]*>/gi, '');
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
async function fetchImage(url, attempt = 1) {
  let normalized = url.trim();
  if (normalized.startsWith('//')) normalized = `https:${normalized}`;
  if (!/^https?:\/\//.test(normalized)) return null;
  if (imageCache.has(normalized)) return imageCache.get(normalized);
  try {
    const res = await fetch(normalized, { headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.fenbi.com/' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length === 0) throw new Error('empty');
    // JPEG 直接使用；PNG/WebP/GIF 转 JPEG，绕开 png-js 对部分 PNG filter 的兼容问题。
    const isJpeg = raw.length > 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff;
    const bytes = isJpeg
      ? raw
      : sharp === null
        ? raw
        : await sharp(raw).rotate().resize({ width: 1200, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    imageCache.set(normalized, bytes);
    return bytes;
  } catch {
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 250 * attempt));
      return fetchImage(url, attempt + 1);
    }
    return null;
  }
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
      ensureSpace(doc, 180);
      try {
        doc.image(bytes, { fit: [width, 260] });
        doc.moveDown(0.4);
      } catch {
        // 损坏图片不影响整卷
      }
    } else {
      ensureSpace(doc, 24);
      doc.text(part.text, { width, lineGap: 2 });
    }
  }
  if (opts.moveDown !== false) doc.moveDown(0.6);
}

function collectPdf(paper, payload, file) {
  return new Promise(async (resolvePdf, rejectPdf) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 38, bottom: 38, left: 38, right: 38 }, info: { Title: paper.source } });
    const stream = createWriteStream(file);
    doc.pipe(stream);
    doc.font(FONT);
    doc.fontSize(16).text(paper.source, { align: 'center' });
    doc.fontSize(9).fillColor('#555').text(`${paper.region} · ${paper.group} · ${paper.questionCount} 题`, { align: 'center' });
    doc.moveDown(0.6).fillColor('#111');

    const solutions = payload.solutions?.solutions ?? [];
    const byId = new Map(solutions.map((q) => [q.id, q]));
    const materials = payload.solutions?.materials ?? [];
    const seenMaterials = new Set();
    let number = 0;
    let sectionIndex = 0;
    let remaining = paper.chapters[0]?.questionCount ?? 0;
    const sectionStart = [0];
    for (let i = 1; i < paper.chapters.length; i += 1) sectionStart.push(sectionStart[i - 1] + paper.chapters[i - 1].questionCount);

    for (const qid of paper.questionIds) {
      if (number > 0 && remaining <= 0 && sectionIndex < paper.chapters.length - 1) {
        sectionIndex += 1;
        remaining = paper.chapters[sectionIndex]?.questionCount ?? 0;
        doc.addPage();
      }
      if (sectionStart.includes(number)) {
        const chapter = paper.chapters[sectionIndex];
        ensureSpace(doc, 40);
        doc.fontSize(12).fillColor('#333').text(chapter?.name ?? '', { underline: true });
        doc.moveDown(0.3).fillColor('#111').fontSize(9.5);
      }
      number += 1;
      remaining -= 1;
      const q = byId.get(qid);
      if (q === undefined) continue;
      for (const mi of Array.isArray(q.materialIndexes) ? q.materialIndexes : []) {
        const material = materials[mi];
        if (material && !seenMaterials.has(material.id)) {
          seenMaterials.add(material.id);
          doc.fontSize(9).fillColor('#333');
          await writeParts(doc, htmlToParts(material.content));
          doc.fillColor('#111').fontSize(9.5);
        }
      }
      ensureSpace(doc, 90);
      const stem = htmlToParts(q.content);
      doc.fontSize(9.5).text(`${number}. `, { continued: true });
      await writeParts(doc, stem, { moveDown: false });
      doc.moveDown(0.3);
      const accessory = (q.accessories ?? []).find((a) => a.type === 101 || a.type === 102);
      const opts = Array.isArray(accessory?.options) ? accessory.options : [];
      for (let i = 0; i < opts.length; i += 1) {
        ensureSpace(doc, 30);
        doc.fontSize(9).text(`${String.fromCharCode(65 + i)}. `, { continued: true });
        await writeParts(doc, htmlToParts(opts[i]), { moveDown: false });
        doc.moveDown(0.2);
      }
      doc.moveDown(0.6);
      if (number % 10 === 0) doc.addPage();
    }
    doc.fontSize(8).fillColor('#888').text('公考小究 · 本地离线题库', { align: 'center' });
    doc.end();
    stream.on('finish', () => resolvePdf());
    stream.on('error', rejectPdf);
  });
}

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
let papers = ONLY === '' ? catalog.papers : catalog.papers.filter((p) => String(p.paperId) === ONLY);
let cursor = 0;
let done = 0;
let ok = 0;
let skip = 0;
const failed = [];
const workers = Array.from({ length: CONCURRENCY }, async () => {
  while (true) {
    const index = cursor;
    cursor += 1;
    const paper = papers[index];
    if (paper === undefined) return;
    try {
      const dir = join(ROOT, paper.folder);
      const base = safeSegment(`${paper.source}-${paper.paperId}`);
      const pdfPath = join(dir, `${base}.pdf`);
      if (existsSync(pdfPath) && statSync(pdfPath).size > 100000) {
        skip += 1;
        continue;
      }
      const jsonPath = join(dir, `${base}.json`);
      if (!existsSync(jsonPath)) throw new Error('json missing');
      const payload = JSON.parse(readFileSync(jsonPath, 'utf8'));
      await collectPdf(paper, payload, pdfPath);
      if (!existsSync(pdfPath) || statSync(pdfPath).size < 20000) throw new Error('pdf too small');
      ok += 1;
    } catch (error) {
      failed.push(`${paper.paperId}:${error instanceof Error ? error.message : String(error)}`);
    }
    done += 1;
    if (done % 25 === 0) console.log(`[pdfkit] ${done}/${papers.length} ok=${ok} skip=${skip} fail=${failed.length}`);
  }
});
await Promise.all(workers);
console.log(`[pdfkit] DONE ok=${ok} skip=${skip} fail=${failed.length}`);
console.log(failed.slice(0, 20));