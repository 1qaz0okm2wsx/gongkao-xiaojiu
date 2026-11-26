/**
 * tools/preview-ui.mjs — 无 GUI 环境下的界面核验：静态服务 + 无头 Edge + 注入 window.api 假数据。
 *
 * 用途：本机没有可用的交互桌面时，Electron 窗口起不来（exit 3），无法用 CDP 截图。
 * 这里直接把构建好的渲染层跑在浏览器里，用 addInitScript 注入与原契约同形的假数据，
 * 只验证「布局 / 配色 / 文案 / 交互态」是否正确（不验证主进程逻辑，那部分由集成测试覆盖）。
 *
 * 用法：node tools/preview-ui.mjs
 */
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { createRequire } from 'node:module';

const ROOT = resolve('gongkao-app');
const WEB = join(ROOT, 'out', 'renderer');
const OUT = resolve('tools/shots/ui');
mkdirSync(OUT, { recursive: true });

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
await new Promise((r) => server.listen(9123, '127.0.0.1', r));

const MOCK = `
(() => {
  const rows = [
    { module: 'verbal', subModule: '中心理解', total: 42, answered: 28, judged: 28, correct: 15, accuracy: 15/28, lastAnsweredAt: Date.now()-86400000, status: 'weak' },
    { module: 'verbal', subModule: '细节判断', total: 30, answered: 30, judged: 30, correct: 27, accuracy: 0.9, lastAnsweredAt: Date.now()-3600000, status: 'good' },
    { module: 'verbal', subModule: '语句排序', total: 12, answered: 0, judged: 0, correct: 0, accuracy: 0, lastAnsweredAt: null, status: 'unpracticed' },
    { module: 'verbal', subModule: '逻辑填空', total: 36, answered: 20, judged: 20, correct: 13, accuracy: 0.65, lastAnsweredAt: Date.now()-2*86400000, status: 'watch' },
    { module: 'judgment', subModule: '图形推理', total: 25, answered: 10, judged: 10, correct: 4, accuracy: 0.4, lastAnsweredAt: Date.now()-3*86400000, status: 'weak' },
    { module: 'judgment', subModule: '定义判断', total: 18, answered: 18, judged: 18, correct: 14, accuracy: 14/18, lastAnsweredAt: Date.now()-5*3600000, status: 'good' },
    { module: 'data_analysis', subModule: '增长率', total: 18, answered: 12, judged: 12, correct: 10, accuracy: 10/12, lastAnsweredAt: Date.now()-7200000, status: 'good' },
    { module: 'quantitative', subModule: '工程问题', total: 15, answered: 5, judged: 5, correct: 2, accuracy: 0.4, lastAnsweredAt: Date.now()-4*86400000, status: 'weak' },
    { module: 'shenlun_summary', subModule: '归纳概括', total: 20, answered: 8, judged: 0, correct: 5, accuracy: 0.625, lastAnsweredAt: Date.now()-6*86400000, status: 'watch' }
  ];
  const sessions = [
    { id: 's1', mode: 'paper', title: '模块均衡练习（20 题）', startedAt: Date.now()-3600000, finishedAt: null, totalQuestions: 20, answeredCount: 12, correctCount: 9, totalTimeSeconds: 900, durationSeconds: null },
    { id: 's2', mode: 'paper', title: '真题卷 · 2023 国考', startedAt: Date.now()-86400000, finishedAt: Date.now()-82800000, totalQuestions: 40, answeredCount: 40, correctCount: 31, totalTimeSeconds: 4200, durationSeconds: 4500 }
  ];
  window.api = {
    invoke: async (channel) => {
      switch (channel) {
        case 'analytics:subModuleCatalog': return { rows };
        case 'analytics:overview': return { stats: { totalQuestions: 1280, totalSessions: 46, totalAnswers: 3120, overallAccuracy: 0.68, recent7DaysAnswers: 214, favoriteCount: 37, streakDays: 6, todayAnswers: 24, todaySessions: 2 } };
        case 'analytics:scoreDistribution': return {
          buckets: [{ from: 0, count: 1 }, { from: 10, count: 0 }, { from: 20, count: 2 }, { from: 30, count: 3 },
                    { from: 40, count: 5 }, { from: 50, count: 8 }, { from: 60, count: 11 }, { from: 70, count: 9 },
                    { from: 80, count: 4 }, { from: 90, count: 2 }],
          total: 45, average: 61.4, best: 96, current: 50
        };
        case 'session:list': return { items: sessions, total: 2, page: 1, pageSize: 8 };
        case 'session:get': return {
          session: { id: 's9', mode: 'paper', title: '知识点专项 · 中心理解（2 题）', paperConfig: null,
                     startedAt: Date.now() - 615000, finishedAt: null, totalQuestions: 2, answeredCount: 1,
                     correctCount: 1, totalTimeSeconds: 0, durationSeconds: null },
          questions: [
            { id: 'q1', type: 'single_choice', stem: '这段文字意在说明：', options: { A: '城市更新应重视历史文脉', B: '城市更新应以经济为先', C: '城市更新必须大拆大建', D: '城市更新与文脉无关' },
              correctAnswer: ['A'], explanation: '文段为总分结构，首句提出观点，后文以例证展开。故正确答案为 A。', module: 'verbal', subModule: '中心理解', difficulty: 3,
              source: '2024 国考', year: 2024, cognitiveLevel: null, material: null, groupId: null, fingerprint: 'f1', tags: ['对策'], createdAt: Date.now(), updatedAt: Date.now() },
            { id: 'q2', type: 'single_choice', stem: '下列说法与原文相符的是：', options: { A: '甲', B: '乙', C: '丙', D: '丁' },
              correctAnswer: ['B'], explanation: '略', module: 'verbal', subModule: '细节判断', difficulty: 2,
              source: '2024 国考', year: 2024, cognitiveLevel: null, material: null, groupId: null, fingerprint: 'f2', tags: [], createdAt: Date.now(), updatedAt: Date.now() }
          ],
          records: []
        };
        case 'session:saveAnswer': return { isCorrect: true, answeredCount: 1, correctCount: 1, redoCount: 0 };
        case 'session:summary': return { sessionId: 's9', answeredCount: 1, correctCount: 1, totalQuestions: 2, finishedAt: null };
        case 'session:finish': return { sessionId: 's9', totalQuestions: 2, answeredCount: 1, correctCount: 1, totalTimeSeconds: 615 };
        case 'question:history': return { attempts: 3, correct: 2, topWrong: 'C', topWrongCount: 2 };
        case 'settings:get': return { value: null };
        case 'app:info': return { info: { appVersion: '0.1.0', electronVersion: '33', nodeVersion: '20', sqliteVersion: '3.45', ftsAvailable: true, userDataPath: 'C:/Users/me/AppData/Roaming/公考刷题工作台' } };
        case 'analytics:knowledgeCounts': return { rows: [
          { module: 'judgment', subModule: '图形推理', count: 12 }, { module: 'judgment', subModule: '逻辑判断', count: 9 },
          { module: 'verbal', subModule: '逻辑填空', count: 18 }, { module: 'verbal', subModule: '片段阅读', count: 11 },
          { module: 'data_analysis', subModule: '增长率', count: 7 }, { module: 'quantitative', subModule: '工程问题', count: 5 }
        ] };
        case 'paper:listSources': return { papers: [
          { source: '2024 年国家公务员录用考试《行测》题（地市级网友回忆版）', year: 2024, questionCount: 130, avgDifficulty: 4.4, moduleCounts: { political_theory: 20, verbal: 40, quantitative: 15, judgment: 40, data_analysis: 15 }, attempts: 1, bestScore: 61, lastSessionId: 's2', lastFinished: true },
          { source: '2023 年国家公务员录用考试《行测》题（副省级网友回忆版）', year: 2023, questionCount: 135, avgDifficulty: 4.4, moduleCounts: { verbal: 40, quantitative: 15, judgment: 40, data_analysis: 20 }, attempts: 0, bestScore: null, lastSessionId: null, lastFinished: false },
          { source: '2022 年山东省公务员录用考试《行测》题', year: 2022, questionCount: 120, avgDifficulty: 4.1, moduleCounts: { verbal: 30, quantitative: 10, judgment: 35, data_analysis: 20 }, attempts: 2, bestScore: 55, lastSessionId: 's1', lastFinished: false }
        ] };
        case 'paper:startSource': return { sessionId: 's9' };
        case 'session:startByScope': return { sessionId: 's9' };
        case 'question:list': return { items: [], total: 0, page: 1, pageSize: 20 };
        default: return {};
      }
    },
    on: () => () => {}
  };
})();
`;

const require = createRequire(import.meta.url);
const { chromium } = require('C:/Users/lmh12/.dsh/our-free-model/magpie/config/magpie/mcp-npm/1b491aa4633d80d1/node_modules/playwright');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
await page.addInitScript(MOCK);
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

const shots = [
  ['home', '#/home', 1600],
  ['home-tree-open', '#/home', 600],
  ['papers', '#/papers', 1200],
  ['wrongbook', '#/wrongbook', 1200]
];
let first = true;
for (const [name, hash, wait] of shots) {
  if (name === 'home-tree-open') {
    const mod = page.locator('button[aria-expanded]').first();
    await mod.click();
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(OUT, `${name}.png`) });
    console.log(`[ui] ${name} -> ${join(OUT, `${name}.png`)}`);
    continue;
  }
  await page.goto(`http://127.0.0.1:9123/index.html${hash}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(wait);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  console.log(`[ui] ${name} -> ${join(OUT, `${name}.png`)}`);
}

// 考点专项配置弹窗（考点目录页点「专项练习」）
await page.goto('http://127.0.0.1:9123/index.html#/catalog', { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const drillBtn = page.locator('button:has-text("专项练习")').first();
if ((await drillBtn.count()) > 0) {
  await drillBtn.click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(OUT, 'catalog-dialog.png') });
  console.log(`[ui] catalog-dialog -> ${join(OUT, 'catalog-dialog.png')}`);
}

if (errors.length > 0) console.log(`[ui] page errors: ${errors.join(' | ')}`);

// 做题页 -> 交卷 -> 结果页（验证得分卡 / 模块表现 / 新增历史得分分布）
await page.goto('http://127.0.0.1:9123/index.html#/practice/s9', { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
await page.screenshot({ path: join(OUT, 'practice.png') });
console.log(`[ui] practice -> ${join(OUT, 'practice.png')}`);
const submitBtn = page.locator('button:has-text("交卷")').first();
if ((await submitBtn.count()) > 0) {
  await submitBtn.click();
  await page.waitForTimeout(400);
  const confirmBtn = page.locator('button:has-text("确认交卷")').first();
  if ((await confirmBtn.count()) > 0) await confirmBtn.click();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, 'result.png'), fullPage: true });
  console.log(`[ui] result -> ${join(OUT, 'result.png')}`);
}

await browser.close();
server.close();
