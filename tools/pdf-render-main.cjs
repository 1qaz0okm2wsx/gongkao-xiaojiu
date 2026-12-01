/**
 * tools/pdf-render-main.cjs — 从已导出的粉笔结构化 JSON 本地生成干净试卷 PDF（官方 PDF 接口有频率限制时的兜底）。
 *
 * 只使用真实题干/选项/材料；不包含答案、解析、粉笔用户标记。
 * 输出到 历年试卷/题库/<group>/<region>/<year>/<source>-<paperId>.pdf；已存在的 PDF 不覆盖。
 *
 * 用法（由 tools/render-regional-pdfs.mjs 启动）：
 *   electron tools/pdf-render-main.cjs --root <题库> --limit 0 --concurrency 2
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : fallback;
}
const ROOT = path.resolve(arg('root', path.join(__dirname, '..', 'gongkao-app', '历年试卷', '题库')));
const LIMIT = Number.parseInt(arg('limit', '0'), 10);
const CONCURRENCY = Math.max(1, Number.parseInt(arg('concurrency', '2'), 10));
const ONLY = String(arg('paper', ''));
const SHARD_INDEX = Number.parseInt(arg('shard-index', '0'), 10);
const SHARD_COUNT = Math.max(1, Number.parseInt(arg('shard-count', '1'), 10));
const CATALOG = path.join(ROOT, 'catalog.json');

function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildHtml(paper, payload) {
  const idToQuestion = new Map((payload.solutions?.solutions ?? []).map((q) => [q.id, q]));
  const materials = new Map();
  for (const m of payload.solutions?.materials ?? []) materials.set(m.id, m);
  const parts = [];
  parts.push(`<!doctype html><html><head><meta charset="utf-8"><style>
    @page { size: A4; margin: 18mm 16mm; }
    body { font-family: "Microsoft YaHei", "SimSun", sans-serif; font-size: 10.5pt; line-height: 1.55; color:#111; }
    h1 { font-size: 16pt; text-align:center; margin:0 0 4mm; }
    .meta { text-align:center; color:#555; font-size:9pt; margin-bottom:6mm; }
    h2 { font-size: 12pt; margin: 7mm 0 3mm; border-bottom:1px solid #ccc; padding-bottom:1mm; }
    .material { background:#f6f6f6; border-left:3px solid #bbb; padding:2.5mm 3mm; margin:3mm 0; }
    .q { margin:0 0 4mm; break-inside: avoid; page-break-inside: avoid; }
    .q p { margin: 0 0 1.2mm; }
    .opts { margin-top:1mm; }
    .opt { margin:0.6mm 0 0 5mm; text-indent:-5mm; }
    img { max-width:100%; height:auto; }
    .foot { color:#888; font-size:8pt; text-align:center; margin-top:8mm; }
  </style></head><body><h1>${esc(paper.source)}</h1>
  <div class="meta">${esc(paper.region)} · ${esc(paper.group)} · ${paper.questionCount} 题</div>`);

  let qIndex = 0;
  let sectionIndex = 0;
  let remaining = paper.chapters[0]?.questionCount ?? 0;
  const seenMaterials = new Set();
  for (const qid of paper.questionIds) {
    if (qIndex > 0 && remaining <= 0 && sectionIndex < paper.chapters.length - 1) {
      sectionIndex += 1;
      remaining = paper.chapters[sectionIndex]?.questionCount ?? 0;
    }
    if (qIndex === 0 || (sectionIndex > 0 && qIndex === paper.chapters.slice(0, sectionIndex).reduce((s, c) => s + c.questionCount, 0))) {
      const chapter = paper.chapters[sectionIndex];
      if (chapter) parts.push(`<h2>${esc(chapter.name)}</h2>`);
    }
    const q = idToQuestion.get(qid);
    qIndex += 1;
    remaining -= 1;
    if (!q) continue;
    const materialIndexes = Array.isArray(q.materialIndexes) ? q.materialIndexes : [];
    for (const mi of materialIndexes) {
      const m = (payload.solutions?.materials ?? [])[mi];
      if (m && !seenMaterials.has(m.id)) {
        seenMaterials.add(m.id);
        parts.push(`<div class="material">${m.content ?? ''}</div>`);
      }
    }
    const accessory = (q.accessories ?? []).find((a) => a.type === 101 || a.type === 102);
    const opts = Array.isArray(accessory?.options) ? accessory.options : [];
    parts.push(`<div class="q"><div><b>${qIndex}.</b> ${q.content ?? ''}</div>`);
    if (opts.length > 0) {
      parts.push('<div class="opts">');
      opts.forEach((o, i) => {
        parts.push(`<div class="opt"><b>${String.fromCharCode(65 + i)}.</b> ${o ?? ''}</div>`);
      });
      parts.push('</div>');
    }
    parts.push('</div>');
  }
  parts.push('<div class="foot">公考小究 · 本地离线题库</div></body></html>');
  return parts.join('');
}

async function waitForImages(win, timeoutMs = 1800) {
  await win.webContents.executeJavaScript(`
    Promise.race([
      Promise.all([...document.images].map((img) => img.complete ? Promise.resolve() : new Promise((r) => { img.onload = img.onerror = r; }))),
      new Promise((r) => setTimeout(r, ${timeoutMs}))
    ])
  `).catch(() => undefined);
}

async function renderOne(paper) {
  const base = safeSegment(`${paper.source}-${paper.paperId}`);
  const dir = path.join(ROOT, paper.folder);
  const pdfPath = path.join(dir, `${base}.pdf`);
  if (fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 100000) return 'skip';
  const jsonPath = path.join(dir, `${base}.json`);
  if (!fs.existsSync(jsonPath)) return 'nojson';
  const payload = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const html = buildHtml(paper, payload);
  const win = new BrowserWindow({
    show: false,
    webPreferences: { offscreen: false, images: true, javascript: false, backgroundThrottling: false }
  });
  try {
    await Promise.race([
      win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 3000))
    ]);
    // 不等所有远程图片：给排版 300ms；图片未完成时会保留空位，但不会卡住整批。
    await waitForImages(win, 700);
    const pdf = await Promise.race([
      win.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        margins: { top: 0.7, bottom: 0.7, left: 0.65, right: 0.65 }
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('printToPDF timeout')), 20000))
    ]);
    if (pdf.length < 20000) throw new Error(`pdf too small ${pdf.length}`);
    fs.writeFileSync(pdfPath, pdf);
    return `ok:${pdf.length}`;
  } finally {
    win.destroy();
  }
}

app.whenReady().then(async () => {
  const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
  let papers =
    ONLY !== ''
      ? catalog.papers.filter((p) => String(p.paperId) === ONLY)
      : catalog.papers.filter((_, index) => index % SHARD_COUNT === SHARD_INDEX);
  if (LIMIT > 0) papers = papers.slice(0, LIMIT);
  let cursor = 0;
  let done = 0;
  let ok = 0;
  let skip = 0;
  const failures = [];
  const started = Date.now();
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      const paper = papers[index];
      if (paper === undefined) return;
      try {
        const result = await renderOne(paper);
        done += 1;
        if (result === 'skip') skip += 1;
        else if (result.startsWith('ok:')) {
          ok += 1;
          paper.pdfGenerated = true;
        } else {
          failures.push(`${paper.paperId}:${result}`);
        }
      } catch (error) {
        failures.push(`${paper.paperId}:${error.message}`);
      }
      if ((done + failures.length) % 20 === 0) {
        console.log(`[pdf-render] ${done + failures.length}/${papers.length} ok=${ok} skip=${skip} fail=${failures.length}`);
      }
    }
  });
  await Promise.all(workers);
  fs.writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  fs.writeFileSync(
    path.join(ROOT, 'pdf-render-report.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), ok, skip, failures }, null, 2) + '\n',
    'utf8'
  );
  console.log(`[pdf-render] DONE ok=${ok} skip=${skip} fail=${failures.length} seconds=${Math.round((Date.now() - started) / 1000)}`);
  app.quit();
});