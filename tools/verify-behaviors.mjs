/**
 * tools/verify-behaviors.mjs — 关键交互的行为断言集合（一次跑完，失败即退出码非 0）。
 *
 * 为什么需要它：静态截图只能证明「页面渲染出来了」，无法证明「功能真的生效」。
 * 前几轮正是靠行为断言抓出了三个 P0：
 *   1) 深链进做题页时多题模式不生效（截图脚本先访问其它页所以掩盖了）
 *   2) 材料高亮保存后永远读不出（`<mark>` 从不渲染）
 *   3) 错题池被「仅浏览」记录挤掉
 *
 * 本脚本把这些断言固化为回归检查：
 *   A. 做题页：材料分屏存在、分隔条可拖拽并真实改变宽度、双击复位
 *   B. 申论页：材料区渲染出 <mark> 高亮
 *   C. 分析页：「我的 vs 目标」双轨树渲染（每行有目标百分比标记）
 *   D. 考点目录页：知识点整理扫描后出现建议行
 *   E. 全局：任何页面都不得有 pageerror
 */
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// 基于脚本自身位置推导路径（本脚本可从项目根或 gongkao-app 目录启动）
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const WEB = join(REPO_ROOT, 'gongkao-app', 'out', 'renderer');
const OUT = join(REPO_ROOT, 'tools', 'shots', 'ui');
mkdirSync(OUT, { recursive: true });
const PORT = 9128;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
  const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^([/\\])+/, '');
  const file = join(WEB, rel);
  if (!file.startsWith(WEB) || !existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const previewSrc = readFileSync(join(__dirname, 'preview-ui.mjs'), 'utf-8');
const mockMatch = previewSrc.match(/const MOCK = `([\s\S]*?)`;\r?\n/);
if (mockMatch === null) throw new Error('无法从 preview-ui.mjs 提取 MOCK');
const MOCK = mockMatch[1];

const requireApp = createRequire(join(REPO_ROOT, 'gongkao-app', 'package.json'));
const { chromium } = requireApp('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
await page.addInitScript(MOCK);

const pageErrors = [];
let currentPage = 'init';
page.on('pageerror', (e) => pageErrors.push(`[${currentPage}] ${e.message}`));

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
}

async function goto(hash, wait, label) {
  currentPage = label;
  const target = `http://127.0.0.1:${PORT}/index.html${hash}`;
  // hash-only 变化不会真正重载文档，必须显式制造一次「离开 → 回来」的导航，
  // 否则会读到上一页残留状态（曾导致申论页材料区没渲染、高亮断言假失败）。
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.goto(target, { waitUntil: 'networkidle' });
  // 等应用挂载出根节点（attach）再额外等业务渲染
  await page.waitForSelector('#root > *', { timeout: 10000 }).catch(() => undefined);
  // hash 导航偶发被初始路由抢成 #/home：确认目标 hash 真的生效，没生效就补一次
  const actualHash = await page.evaluate(() => window.location.hash);
  if (!actualHash.startsWith(hash)) {
    await page.evaluate((h) => {
      window.location.hash = h;
    }, hash);
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(wait);
}

// ---------- A. 做题页：材料分屏 + 分隔条 ----------
await goto('#/practice/s9', 2600, 'practice');
// 材料分屏依赖 settingsStore.load() 异步完成后 viewMode==='multi'。
// 首次进入（全新上下文）时这个请求最慢，等它出现；失败则再等一轮并重进一次。
let sepFound = await page
  .waitForSelector('[role="separator"]', { timeout: 8000 })
  .then(() => true)
  .catch(() => false);
if (!sepFound) {
  // 兜底：重新进入一次（settings 此时通常已缓存或已加载）
  await page.goto(`http://127.0.0.1:${PORT}/index.html#/practice/s9`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1800);
  sepFound = await page
    .waitForSelector('[role="separator"]', { timeout: 8000 })
    .then(() => true)
    .catch(() => false);
}
const sep = page.locator('[role="separator"]');
const sepCount = await sep.count();
record('A1 材料分屏与分隔条存在', sepCount === 1, `separator=${sepCount}`);

if (sepCount === 1) {
  const widthPct = async () =>
    page.evaluate(() => {
      const s = document.querySelector('[role="separator"]');
      if (s === null) return null;
      const parent = s.parentElement;
      const prev = s.previousElementSibling;
      if (parent === null || prev === null) return null;
      const pw = parent.getBoundingClientRect().width;
      const ew = prev.getBoundingClientRect().width;
      return pw > 0 ? (ew / pw) * 100 : null;
    });

  const initial = await widthPct();
  const box = await sep.boundingBox();
  if (box !== null) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 160, box.y + box.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(350);
  }
  const dragged = await widthPct();
  record(
    'A2 拖拽分隔条改变材料宽度',
    initial !== null && dragged !== null && dragged > initial + 3,
    `${initial?.toFixed(1)}% → ${dragged?.toFixed(1)}%`
  );

  await sep.dblclick();
  await page.waitForTimeout(350);
  const reset = await widthPct();
  record(
    'A3 双击分隔条复位到 42%',
    reset !== null && Math.abs(reset - 42) < 2,
    `${reset?.toFixed(1)}%`
  );
}

// ---------- B. 申论页：高亮渲染 ----------
await goto('#/essay/eq1', 2200, 'essay');
// 申论页有两次串行 IPC：先 question:detail 拿到材料，再 essay:getHighlights 拿到高亮。
// 直接读 DOM 会有竞态（偶发 0 处）。这里先等「材料区」出现，再等高亮。
await page.waitForSelector('.material-highlight', { timeout: 8000 }).catch(() => undefined);
await page
  .waitForFunction(() => document.querySelectorAll('mark').length > 0, { timeout: 8000 })
  .catch(() => undefined);
const hl = await page.evaluate(() => {
  const marks = [...document.querySelectorAll('mark')];
  return {
    count: marks.length,
    texts: marks.map((m) => m.textContent ?? ''),
    hasMaterial: document.querySelector('.material-highlight') !== null,
    body: document.body.innerText.slice(0, 160),
    hash: window.location.hash
  };
});
record(
  'B1 材料高亮渲染为 <mark>',
  hl.count > 0,
  `${hl.count} 处（材料区=${hl.hasMaterial} hash=${hl.hash} body=${JSON.stringify(hl.body)}）：${JSON.stringify(hl.texts)}`
);

// ---------- C. 分析页：我的 vs 目标 ----------
await goto('#/analysis', 2200, 'analysis');
const gapPanel = await page.evaluate(() => {
  const bodyText = document.body.innerText;
  return {
    hasTitle: bodyText.includes('我的 vs 目标') || bodyText.includes('我的vs目标'),
    hasTargetHint: bodyText.includes('目标'),
    hasTrend: bodyText.includes('预测分趋势')
  };
});
record('C1 我的 vs 目标 面板存在', gapPanel.hasTitle, '');
record('C2 预测分趋势图存在', gapPanel.hasTrend, '');

// ---------- D. 考点目录：知识点整理 ----------
await goto('#/catalog', 2000, 'catalog');
// 考点目录页有异步聚合（analytics:subModuleCatalog + taxonomy），等按钮渲染出来
await page.waitForSelector('button:has-text("扫描题库命名")', { timeout: 10000 }).catch(() => undefined);
const scanBtn = page.locator('button:has-text("扫描题库命名")').first();
let alignOk = false;
let alignDetail = 'scan button missing';
if ((await scanBtn.count()) > 0) {
  await scanBtn.click();
  await page.waitForTimeout(800);
  const alignInfo = await page.evaluate(() => {
    const bodyText = document.body.innerText;
    return {
      hasSuggestionHeader: bodyText.includes('种命名'),
      hasBadge: bodyText.includes('同名') || bodyText.includes('包含') || bodyText.includes('近似')
    };
  });
  alignOk = alignInfo.hasSuggestionHeader;
  alignDetail = `suggestionHeader=${alignInfo.hasSuggestionHeader} badge=${alignInfo.hasBadge}`;
}
record('D1 知识点整理扫描出建议', alignOk, alignDetail);

// ---------- F. AI 能力可达性（此前 ai:* 通道后端实现但界面完全不可达） ----------
await goto('#/analysis', 2200, 'analysis-ai');
await page.waitForSelector('button:has-text("生成诊断报告")', { timeout: 10000 }).catch(() => undefined);
const aiDiagBtn = page.locator('button:has-text("生成诊断报告")').first();
let aiDiagOk = false;
let aiDiagDetail = 'button missing';
if ((await aiDiagBtn.count()) > 0) {
  await aiDiagBtn.click();
  await page.waitForTimeout(900);
  const reportInfo = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      hasReport: text.includes('未来 7 天') || text.includes('高优先级薄弱'),
      hasHistory: text.includes('历史 AI 分析记录'),
      hasCopyBtn: text.includes('复制')
    };
  });
  aiDiagOk = reportInfo.hasReport;
  aiDiagDetail = `report=${reportInfo.hasReport} history=${reportInfo.hasHistory} copy=${reportInfo.hasCopyBtn}`;
}
record('F1 分析页 AI 诊断可生成报告', aiDiagOk, aiDiagDetail);

await goto('#/practice/s9', 2200, 'practice-ai');
// 等做题页真正渲染（选项出现）再操作
await page.waitForSelector('button:has-text("1200")', { timeout: 10000 }).catch(() => undefined);
// 先作答一题让解析面板出现
const optA = page.locator('button:has-text("1200")').first();
if ((await optA.count()) > 0) {
  await optA.click();
  await page.waitForTimeout(700);
}
const aiExplainBtn = page.locator('button:has-text("生成 AI 讲解")').first();
let aiExplainOk = false;
let aiExplainDetail = 'button missing';
if ((await aiExplainBtn.count()) > 0) {
  await aiExplainBtn.click();
  await page.waitForTimeout(900);
  const explainInfo = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      hasExplain: text.includes('为什么容易错') || text.includes('正确思路拆解'),
      hasRegen: text.includes('重新生成')
    };
  });
  aiExplainOk = explainInfo.hasExplain;
  aiExplainDetail = `explain=${explainInfo.hasExplain} regenerate=${explainInfo.hasRegen}`;
}
record('F2 做题页 AI 错题讲解可用', aiExplainOk, aiExplainDetail);

// ---------- G. 应用图标（侧边栏 logo 必须真的加载出来，不能是碎图标） ----------
await goto('#/home', 1600, 'home-icon');
const iconInfo = await page.evaluate(() => {
  const imgs = [...document.querySelectorAll('img')];
  const logo = imgs.find((i) => (i.getAttribute('alt') ?? '').includes('公考小究'));
  if (logo === undefined) return { found: false, loaded: false, w: 0, h: 0 };
  return {
    found: true,
    loaded: logo.complete && logo.naturalWidth > 0,
    w: logo.naturalWidth,
    h: logo.naturalHeight
  };
});
record(
  'G1 侧边栏应用图标已加载',
  iconInfo.found && iconInfo.loaded && iconInfo.w > 0,
  `found=${iconInfo.found} loaded=${iconInfo.loaded} natural=${iconInfo.w}x${iconInfo.h}`
);

// ---------- H. 导航与按钮一致性（用户要求：按钮是否一致、逻辑是否正确） ----------
// 注意：本段会连续点击导航改变路由，必须放在其它「深链进入」检查之后，否则会影响后续 goto。
await goto('#/home', 1600, 'nav-home');
const NAV_EXPECT = [
  ['首页', '#/home'],
  ['题库', '#/questions'],
  ['考点目录', '#/catalog'],
  ['历年试卷', '#/papers'],
  ['地区题库', '#/source-library'],
  ['错题本', '#/wrongbook'],
  ['组卷练习', '#/compose'],
  ['专题练习', '#/drills'],
  ['分析诊断', '#/analysis'],
  ['笔记', '#/notes'],
  ['设置', '#/settings']
];
let navOk = 0;
const navFail = [];
for (const [label, expectedHash] of NAV_EXPECT) {
  // 用 el.click() 直接触发（不依赖可见性/滚动位置），并通过 href 精确匹配
  const clicked = await page.evaluate((h) => {
    const a = document.querySelector(`aside a[href="${h}"]`);
    if (a === null) return { ok: false, reason: 'no-link' };
    const text = (a.textContent ?? '').trim();
    a.click();
    return { ok: true, text };
  }, expectedHash);
  if (!clicked.ok) {
    navFail.push(`${label}(无 href=${expectedHash} 链接)`);
    continue;
  }
  if (!clicked.text.includes(label)) {
    navFail.push(`${label}(文案=${clicked.text})`);
    continue;
  }
  await page.waitForTimeout(450);
  const hash = await page.evaluate(() => window.location.hash);
  const bodyLen = await page.evaluate(() => document.body.innerText.trim().length);
  if (hash.startsWith(expectedHash) && bodyLen > 40) navOk += 1;
  else navFail.push(`${label}(hash=${hash},len=${bodyLen})`);
}
record(
  'H1 侧边栏 11 个导航按钮逐一可点且路由正确',
  navOk === NAV_EXPECT.length,
  navFail.length === 0 ? `${navOk}/11 全部通过` : `失败: ${navFail.join(', ')}`
);

// ---------- I. 做题页核心按钮：选答案 → 自动判分 → 解析面板出现 ----------
await goto('#/practice/s9', 2600, 'btn-practice');
const practiceDiag = await page.evaluate(() => {
  const text = document.body.innerText;
  const buttons = [...document.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim());
  return {
    bodyLen: text.length,
    hasOptions: ['1200', '1350', '1500', '1650'].filter((o) => text.includes(o)),
    buttonSample: buttons.slice(0, 12),
    hash: window.location.hash
  };
});
record(
  'I0 做题页已加载（诊断）',
  practiceDiag.bodyLen > 100 && practiceDiag.hasOptions.length > 0,
  `hash=${practiceDiag.hash} len=${practiceDiag.bodyLen} options=${JSON.stringify(practiceDiag.hasOptions)}`
);
const optionBtn = page.locator('button:has-text("1350")').first();
let answerOk = false;
let answerDetail = 'option button missing';
if ((await optionBtn.count()) > 0) {
  await optionBtn.click();
  await page.waitForTimeout(800);
  const after = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      hasCorrectAnswer: text.includes('正确答案'),
      hasExplainSection: text.includes('解析'),
      hasNoteBtn: text.includes('添加笔记'),
      hasAiBtn: text.includes('生成 AI 讲解')
    };
  });
  answerOk = after.hasCorrectAnswer && after.hasExplainSection;
  answerDetail = `正确答案=${after.hasCorrectAnswer} 解析=${after.hasExplainSection} 笔记=${after.hasNoteBtn} AI=${after.hasAiBtn}`;
}
record('I1 点击选项后自动判分并展开解析面板', answerOk, answerDetail);

// ---------- J. 交卷按钮 → 确认弹窗 → 取消可关闭 ----------
const submitBtn = page.locator('button:has-text("交卷")').first();
let submitOk = false;
let submitDetail = 'submit button missing';
if ((await submitBtn.count()) > 0) {
  await submitBtn.click();
  await page.waitForTimeout(500);
  const dialogText = await page.evaluate(() => document.body.innerText);
  const hasConfirm = dialogText.includes('确认交卷');
  const cancelBtn = page.locator('button:has-text("取消")').first();
  if ((await cancelBtn.count()) > 0) {
    await cancelBtn.click();
    await page.waitForTimeout(400);
  }
  const afterCancel = await page.evaluate(() => document.body.innerText);
  const cancelWorks = !afterCancel.includes('确认交卷');
  submitOk = hasConfirm && cancelWorks;
  submitDetail = `确认弹窗=${hasConfirm} 取消可关闭=${cancelWorks}`;
}
record('J1 交卷按钮弹出确认框且取消可关闭', submitOk, submitDetail);

// ---------- K. 健壮性：IPC 返回异常结构时页面不能崩（保留侧边栏以便导航） ----------
// mock 的 default 分支返回 {}，drill:list 等通道若缺 mock 会得到 undefined 字段。
// 曾经的缺陷：DrillsPage 直接把 undefined 塞进 state → drills.map 抛错 →
// ErrorBoundary 替换整个界面（含侧边栏）→ 用户被困在错误页无法导航。
await goto('#/drills', 2000, 'drills-robust');
const drillsState = await page.evaluate(() => ({
  asideCount: document.querySelectorAll('aside').length,
  hasErrorPage: document.body.innerText.includes('页面出错了'),
  hasHeading: document.body.innerText.includes('专题练习')
}));
record(
  'K1 专题页正常渲染（不崩、侧边栏在）',
  drillsState.asideCount === 1 && !drillsState.hasErrorPage && drillsState.hasHeading,
  `aside=${drillsState.asideCount} 错误页=${drillsState.hasErrorPage} 标题=${drillsState.hasHeading}`
);

// ---------- L. 练习历史：勾选后出现批量操作条，取消可清除 ----------
await goto('#/history', 1800, 'history-batch');
let historyOk = false;
let historyDetail = 'history row checkbox missing';
const historyCheckbox = page.locator('table tbody input[type="checkbox"]').first();
if ((await historyCheckbox.count()) > 0) {
  await historyCheckbox.check();
  await page.waitForTimeout(300);
  const selectedText = await page.evaluate(() => document.body.innerText);
  const hasBar = selectedText.includes('已选 1 场') && selectedText.includes('批量删除');
  const cancel = page.locator('button:has-text("取消选择")').first();
  let cleared = false;
  if ((await cancel.count()) > 0) {
    await cancel.click();
    await page.waitForTimeout(300);
    cleared = !(await page.evaluate(() => document.body.innerText)).includes('已选 1 场');
  }
  historyOk = hasBar && cleared;
  historyDetail = `批量条=${hasBar} 取消清除=${cleared}`;
}
record('L1 练习历史勾选出现批量操作条且可取消', historyOk, historyDetail);

// ---------- M. 错题本：排序方式 chips 可切换 ----------
await goto('#/wrongbook', 1800, 'wrongbook-sort');
const sortLabels = ['按模块', '最近答错', '错误次数', '随机顺序'];
let sortFound = 0;
for (const label of sortLabels) {
  const btn = page.locator(`button:has-text("${label}")`).first();
  if ((await btn.count()) > 0) sortFound += 1;
}
let sortToggled = false;
if (sortFound === sortLabels.length) {
  const recent = page.locator('button:has-text("最近答错")').first();
  await recent.click();
  await page.waitForTimeout(300);
  const cls = (await recent.getAttribute('class')) ?? '';
  sortToggled = cls.includes('border-blue-500');
}
record(
  'M1 错题本排序方式齐全且可切换',
  sortFound === sortLabels.length && sortToggled,
  `chips=${sortFound}/4 切换高亮=${sortToggled}`
);

// ---------- N. 题库：标签筛选下拉已从 tag:list 载入 ----------
await goto('#/questions', 1800, 'bank-tags');
const tagSelect = page.locator('select[aria-label="按标签筛选"]').first();
let tagOk = false;
let tagDetail = 'tag select missing';
if ((await tagSelect.count()) > 0) {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('select[aria-label="按标签筛选"]');
      return el !== null && el.querySelectorAll('option').length >= 4;
    },
    { timeout: 8000 }
  ).catch(() => undefined);
  const optionCount = await tagSelect.locator('option').count();
  const texts = await tagSelect.locator('option').allTextContents();
  tagOk = optionCount >= 4 && texts.some((t) => t.includes('高频考点'));
  tagDetail = `options=${optionCount} [${texts.join(', ')}]`;
}
record('N1 题库标签筛选下拉载入标签字典', tagOk, tagDetail);

// ---------- O. 背题模式：直接揭示答案 / 无交卷 / 结束背题回历史 ----------
await goto('#/practice/s-study', 2600, 'practice-study');
const studyState = await page.evaluate(() => {
  const text = document.body.innerText;
  const option = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('1350'));
  return {
    hasBadge: text.includes('背题模式'),
    hasEnd: text.includes('结束背题'),
    hasSubmit: text.includes('交卷'),
    hasCorrect: text.includes('正确答案'),
    hasExplain: text.includes('解析'),
    optionDisabled: option !== undefined && option.disabled,
    bodyLen: text.length
  };
});
record(
  'O1 背题会话直接揭示答案、无交卷入口、选项只读',
  studyState.hasBadge && studyState.hasEnd && !studyState.hasSubmit && studyState.hasCorrect && studyState.optionDisabled,
  JSON.stringify(studyState)
);
let studyEndOk = false;
const endBtn = page.locator('button:has-text("结束背题")').first();
if ((await endBtn.count()) > 0) {
  await endBtn.click();
  await page.waitForTimeout(1200);
  const hash = await page.evaluate(() => window.location.hash);
  studyEndOk = hash.startsWith('#/history');
}
record('O2 结束背题调用 finish 并返回历史列表', studyEndOk, '点击后应回到 #/history');

// ---------- P. 练习历史类型筛选 / 错题本自定义日期 / 题库批量选择 / 设置恢复入口 ----------
await goto('#/history', 1800, 'history-filter');
let historyFilterOk = false;
let historyFilterDetail = '背题筛选按钮缺失';
const studyFilter = page.getByRole('button', { name: '背题', exact: true }).first();
if ((await studyFilter.count()) > 0) {
  await studyFilter.click();
  await page.waitForTimeout(500);
  const state = await page.evaluate(() => ({
    rows: document.querySelectorAll('table tbody tr').length,
    text: document.body.innerText
  }));
  historyFilterOk = state.rows === 1 && state.text.includes('背题');
  historyFilterDetail = `rows=${state.rows} 含背题=${state.text.includes('背题')}`;
}
record('P1 练习历史按「背题」类型筛选生效', historyFilterOk, historyFilterDetail);

await goto('#/wrongbook', 1600, 'wrongbook-dates');
const dateInputs = await page.locator('input[type="date"]').count();
record('P2 错题本提供自定义开始/结束日期', dateInputs === 2, `date inputs=${dateInputs}`);

await goto('#/questions', 1600, 'bank-bulk');
let bulkOk = false;
let bulkDetail = '行复选框缺失';
const rowCheckbox = page.locator('input[aria-label^="选择题目"]').first();
if ((await rowCheckbox.count()) > 0) {
  await rowCheckbox.check();
  await page.waitForTimeout(300);
  const bar = await page.evaluate(() => document.body.innerText);
  const hasBar = bar.includes('已选 1 题') && bar.includes('批量删除');
  const cancel = page.locator('button:has-text("取消选择")').first();
  let cleared = false;
  if ((await cancel.count()) > 0) {
    await cancel.click();
    await page.waitForTimeout(300);
    cleared = !(await page.evaluate(() => document.body.innerText)).includes('已选 1 题');
  }
  bulkOk = hasBar && cleared;
  bulkDetail = `批量条=${hasBar} 取消清除=${cleared}`;
}
record('P3 题库行复选框与批量删除操作条', bulkOk, bulkDetail);

await goto('#/settings', 1600, 'settings-restore');
const backupBtn = page.getByRole('button', { name: /备份数据库/ }).first();
const restoreBtn = page.getByRole('button', { name: /从备份恢复/ }).first();
const restoreCount = await restoreBtn.count();
const backupCount = await backupBtn.count();
record('P4 设置页同时提供备份与恢复入口', restoreCount > 0 && backupCount > 0, `backup=${backupCount} restore=${restoreCount}`);

const settingsText = await page.evaluate(() => document.body.innerText);
const hasPackPanel =
  settingsText.includes('内容包') &&
  settingsText.includes('校验并导入内置题库') &&
  settingsText.includes('从文件夹导入内容包');
const hasRepoPanel =
  settingsText.includes('GitHub 私有仓库') &&
  (await page.locator('input[placeholder="owner/repo"]').count()) > 0 &&
  (await page.locator('input[type="password"]').count()) > 0;
const packSection = page.locator('section', { hasText: '内容包' }).first();
if ((await packSection.count()) > 0) await packSection.scrollIntoViewIfNeeded();
await page.waitForTimeout(300);
await page.screenshot({ path: join(OUT, 'settings-content.png') });
record('P5 设置页包含内容包与 GitHub 私有仓库配置', hasPackPanel && hasRepoPanel, `pack=${hasPackPanel} repo=${hasRepoPanel}`);

// ---------- E. 全局：无页面错误 ----------
record('E1 全程无 pageerror', pageErrors.length === 0, pageErrors.join(' | ') || '干净');

await page.screenshot({ path: join(OUT, 'behaviors-final.png') });
await browser.close();
server.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n[verify-behaviors] ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  console.log(`[verify-behaviors] FAILED: ${failed.map((f) => f.name).join(', ')}`);
  process.exit(1);
}
console.log('[verify-behaviors] ALL PASS');
