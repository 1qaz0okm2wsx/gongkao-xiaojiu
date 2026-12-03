#!/usr/bin/env node
/**
 * tools/fenbi-answers-pdf.mjs — 为每套卷生成「答案与解析」PDF，放进 历年试卷/题库答案及解析/行测/。
 *
 * 内容：试卷信息 → 答案速查 → 逐题（题干/选项/正确答案/解析，图片一起嵌入）。
 * 数据只来自题库 JSON 的 solutions（粉笔只读接口），不生成、不补写。
 * 输出目录结构与 历年试卷/题库/行测 一一对应；共享卷的 PDF 以硬链接补进其它标签目录。
 *
 * 用法：node tools/fenbi-answers-pdf.mjs [--concurrency 4] [--paper 5823067] [--limit 10]
 */
import { createRequire } from 'node:module';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, createWriteStream } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const LIBRARY = join(REPO, 'gongkao-app', '历年试卷', '题库', '行测');
const OUT_ROOT = join(REPO, 'gongkao-app', '历年试卷', '题库答案及解析', '行测');
const CATALOG = join(LIBRARY, 'catalog.json');
const FONT = 'C:/Windows/Fonts/simhei.ttf';

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
}
const CONCURRENCY = Math.max(1, Number.parseInt(arg('concurrency', '4'), 10));
const ONLY = String(arg('paper', ''));
const LIMIT = Number.parseInt(arg('limit', '0'), 10);

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–', middot: '·', times: '×', divide: '÷',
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
const inflight = new Map();
async function fetchImage(url, attempt = 1) {
  let normalized = url.trim();
  if (normalized.startsWith('//')) normalized = `https:${normalized}`;
  if (!/^https?:\/\//.test(normalized)) return null;
  if (imageCache.has(normalized)) return imageCache.get(normalized);
  if (inflight.has(normalized)) return inflight.get(normalized);
  const promise = (async () => {
    try {
      const res = await fetch(normalized, {
        headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.fenbi.com/' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = Buffer.from(await res.arrayBuffer());
      if (raw.length === 0) throw new Error('empty');
      const isJpeg = raw.length > 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff;
      const bytes = isJpeg
        ? raw
        : sharp === null
          ? raw
          : await sharp(raw).rotate().resize({ width: 700, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer();
      return bytes;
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
        // 损坏图片不影响整卷
      }
    } else {
      ensureSpace(doc, 24);
      doc.text(part.text, { width, lineGap: 2 });
    }
  }
  if (opts.moveDown !== false) doc.moveDown(0.5);
}

function answerText(question) {
  const raw = String(question.correctAnswer?.choice ?? '').trim();
  if (raw !== '') {
    return raw
      .split(',')
      .map((part) => String.fromCharCode(65 + Number.parseInt(part.trim(), 10)))
      .join('');
  }
  const answer = question.correctAnswer?.answer;
  if (typeof answer === 'string' && answer.trim() !== '') {
    return answer
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return '';
}

function optionsOf(question) {
  const accessory = (question.accessories ?? []).find((a) => a.type === 101 || a.type === 102);
  return Array.isArray(accessory?.options) ? accessory.options : [];
}

const TYPE_LABEL = { 1: '单选题', 2: '多选题', 3: '判断题', 5: '填空题', 12: '判断题' };

function collectPdf(paper, bundle, file) {
  return new Promise(async (resolvePdf, rejectPdf) => {
    const solutions = bundle.solutions?.solutions ?? [];
    const materials = bundle.solutions?.materials ?? [];
    const byId = new Map(solutions.map((q) => [String(q.id), q]));
    const ids = Array.isArray(paper.questionIds) ? paper.questionIds : solutions.map((q) => q.id);
    const chapters = Array.isArray(paper.chapters) ? paper.chapters : [];
    const sectionByNumber = [];
    let n = 1;
    for (const chapter of chapters) {
      for (let i = 0; i < chapter.questionCount; i += 1) sectionByNumber[n++] = chapter.name;
    }

    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 38, bottom: 38, left: 38, right: 38 },
      info: { Title: `${paper.source} 答案与解析` },
    });
    const stream = createWriteStream(file);
    doc.pipe(stream);
    doc.font(FONT);

    doc.fontSize(16).text(`${paper.source} — 答案与解析`, { align: 'center' });
    doc.fontSize(9).fillColor('#555');
    doc.text(`${paper.region} · ${paper.group} · ${paper.variant || '未分卷'} · ${ids.length} 题`, { align: 'center' });
    doc.moveDown(0.6).fillColor('#111');

    const quick = ids
      .map((id) => {
        const q = byId.get(String(id));
        return q ? answerText(q) || '?' : '?';
      })
      .join(' ');
    doc.fontSize(9).fillColor('#333').text('答案速查：' + quick, { width: doc.page.width - 76, lineGap: 1 });
    doc.moveDown(0.6).fillColor('#111');

    let currentSection = '';
    let seenMaterials = new Set();
    let number = 0;
    for (const id of ids) {
      const q = byId.get(String(id));
      if (q === undefined) continue;
      number += 1;
      const section = sectionByNumber[number] ?? '';
      if (section !== '' && section !== currentSection) {
        currentSection = section;
        ensureSpace(doc, 40);
        doc.fontSize(12).fillColor('#333').text(section, { underline: true });
        doc.moveDown(0.3).fillColor('#111').fontSize(9.5);
      }

      for (const mi of Array.isArray(q.materialIndexes) ? q.materialIndexes : []) {
        const material = materials[mi];
        if (material && !seenMaterials.has(material.id)) {
          seenMaterials.add(material.id);
          doc.fontSize(9).fillColor('#333').text('材料：');
          await writeParts(doc, htmlToParts(material.content));
          doc.fillColor('#111').fontSize(9.5);
        }
      }

      ensureSpace(doc, 90);
      doc.fontSize(10).fillColor('#111').text(`${number}. `, { continued: true });
      await writeParts(doc, htmlToParts(q.content), { moveDown: false });
      doc.moveDown(0.25);

      const options = optionsOf(q);
      for (let i = 0; i < options.length; i += 1) {
        ensureSpace(doc, 26);
        doc.fontSize(9).text(`${String.fromCharCode(65 + i)}. `, { continued: true });
        await writeParts(doc, htmlToParts(options[i]), { moveDown: false });
        doc.moveDown(0.15);
      }

      doc.moveDown(0.25);
      doc.fontSize(10).fillColor('#b3261e').text(`答案：${answerText(q) || '见解析'}`, { width: doc.page.width - 76 });
      doc.fillColor('#111').fontSize(9.5).text('解析：');
      await writeParts(doc, htmlToParts(q.solution));
      doc.moveDown(0.6);

      if (number % 8 === 0) doc.addPage();
    }

    doc.fontSize(8).fillColor('#888').text('公考小究 · 答案与解析（粉笔只读试卷数据）', { align: 'center' });
    doc.end();
    stream.on('finish', () => resolvePdf());
    stream.on('error', rejectPdf);
  });
}

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
let papers = catalog.papers;
if (ONLY !== '') papers = papers.filter((p) => String(p.paperId) === ONLY);
if (LIMIT > 0) papers = papers.slice(0, LIMIT);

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
      const base = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
      const srcJson = join(LIBRARY, paper.folder ?? '', `${base}.json`);
      const outFile = join(OUT_ROOT, paper.folder ?? '', `${base}-答案与解析.pdf`);
      if (existsSync(outFile) && statSync(outFile).size > 20000) {
        skip += 1;
        continue;
      }
      const bundle = JSON.parse(readFileSync(srcJson, 'utf8'));
      mkdirSync(dirname(outFile), { recursive: true });
      await collectPdf(paper, bundle, outFile);
      if (!existsSync(outFile) || statSync(outFile).size < 10000) throw new Error('pdf too small');
      ok += 1;
    } catch (error) {
      failed.push(`${paper.paperId}:${error instanceof Error ? error.message : String(error)}`);
    }
    done += 1;
    if (done % 10 === 0) console.log(`[answers-pdf] ${done}/${papers.length} ok=${ok} skip=${skip} fail=${failed.length}`);
  }
});
await Promise.all(workers);

// 共享卷：把答案 PDF 硬链接到其它标签目录
let linked = 0;
if (ONLY === '') {
  for (const paper of catalog.papers) {
    const base = String(paper.jsonFile ?? paper.pdfFile ?? '').replace(/\.(?:pdf|json)$/i, '');
    const canonical = join(OUT_ROOT, paper.folder ?? '', `${base}-答案与解析.pdf`);
    if (!existsSync(canonical)) continue;
    for (const label of paper.labels ?? []) {
      let targetFolder = '';
      if (label === '国考') continue;
      if (label === '深圳市考') targetFolder = `市考/深圳/${paper.year}`;
      else if (label === '广州市考') targetFolder = `市考/广州/${paper.year}`;
      else if (label === '选调') targetFolder = `选调/${paper.year}`;
      else if (label === '政法干警') targetFolder = `政法干警/${paper.year}`;
      else targetFolder = `省考/${label}/${paper.year}`;
      if (targetFolder === paper.folder) continue;
      const libDir = join(LIBRARY, targetFolder);
      if (!existsSync(libDir)) continue;
      const linkedPdf = readdirSync(libDir).find((name) => name.endsWith(`-${paper.paperId}.pdf`));
      if (!linkedPdf) continue;
      const linkBase = linkedPdf.replace(/\.pdf$/, '');
      const answerDir = join(OUT_ROOT, targetFolder);
      mkdirSync(answerDir, { recursive: true });
      const linkFile = join(answerDir, `${linkBase}-答案与解析.pdf`);
      if (existsSync(linkFile)) continue;
      try {
        linkSync(canonical, linkFile);
        linked += 1;
      } catch {
        // 忽略链接失败，保留一份实体即可
      }
    }
  }
}

console.log(`[answers-pdf] DONE ok=${ok} skip=${skip} fail=${failed.length} linked=${linked}`);
if (failed.length > 0) {
  console.error(failed.slice(0, 20).join('\n'));
  process.exit(1);
}
