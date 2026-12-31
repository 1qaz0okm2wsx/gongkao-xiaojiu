/**
 * tools/verify-all-buttons.mjs — 全按钮点击审计（预览构建 + 全 IPC 契约模拟）。
 *
 * 目标（用户要求）：不是只点几个固定按钮，而是对每个页面把当时可见的每一个按钮 / 复选框 /
 * 单选框 / 折叠项都真实点击一次；点击后若进入新状态（弹窗、解析面板、结果页……），
 * 继续点击新出现的控件，直到没有「未点击过」的控件为止。全程收集 pageerror 与未处理 Promise。
 *
 * 同时遍历页面上的 <select>：每个选项都切换一次，验证筛选/下拉不会抛错。
 *
 * ⚠️ 本脚本注入**假 window.api（MOCK）**做全量点击扫描，只证明渲染层控件不会白屏/报错，
 * 不启动 Electron、不验证主进程 / SQLite / 真实 IPC（V-1/V-2）；真实 Electron 验证见
 * `npm run verify:ui`（tools/verify-live-app.mjs）。
 *
 * 用法：node tools/verify-all-buttons.mjs
 * 前置：npm run build（使用 out/renderer 产物）
 */
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const APP_ROOT = join(REPO_ROOT, 'gongkao-app');
const WEB = join(APP_ROOT, 'out', 'renderer');
const OUT = join(REPO_ROOT, 'tools', 'shots', 'all-buttons');
mkdirSync(OUT, { recursive: true });
const PORT = 0;
// 版本号从 package.json 读取，避免 mock 与真实版本漂移
const APP_VERSION = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf-8')).version;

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
const ACTUAL_PORT = server.address().port;

/* ============================== 全契约模拟数据 ============================== */

const MOCK = `
(() => {
  const now = Date.now();
  const q = {
    gq1: {
      id: 'gq1', type: 'single_choice', stem: '2024 年该市第三产业增加值约为多少亿元？',
      options: { A: '1200', B: '1350', C: '1500', D: '1650' }, correctAnswer: ['A'],
      explanation: '根据材料数据计算可得：6860 亿元。', module: 'data_analysis', subModule: '增长率',
      difficulty: 3, source: '2024 国考', year: 2024, externalId: '900001', region: '国考',
      hasImages: false, imageCount: 0, cognitiveLevel: null,
      material: '**2024 年某市经济运行情况** 全市实现地区生产总值 12800 亿元，同比增长 6.5%。其中第一产业增加值 820 亿元，第二产业 5120 亿元，第三产业 6860 亿元。',
      groupId: 'grp-demo', fingerprint: 'gf1', tags: ['资料分析'], createdAt: now - 5000, updatedAt: now - 5000
    },
    gq2: {
      id: 'gq2', type: 'multiple_choice', stem: '根据材料，关于该市产业结构说法正确的有：',
      options: { A: '第三产业占比超过一半', B: '第二产业增加值高于第一产业', C: '第一产业占比约 6.4%', D: '地区生产总值同比下降' },
      correctAnswer: ['A', 'B'], explanation: '第三产业 6860/12800 超过一半；第二产业 5120 高于第一产业 820。',
      module: 'data_analysis', subModule: '比重', difficulty: 2, source: '2024 国考', year: 2024,
      externalId: '900002', region: '国考', hasImages: false, imageCount: 0, cognitiveLevel: null,
      material: '**2024 年某市经济运行情况** 全市实现地区生产总值 12800 亿元，同比增长 6.5%。其中第一产业增加值 820 亿元，第二产业 5120 亿元，第三产业 6860 亿元。',
      groupId: 'grp-demo', fingerprint: 'gf2', tags: ['资料分析'], createdAt: now - 4000, updatedAt: now - 4000
    },
    gq3: {
      id: 'gq3', type: 'true_false', stem: '判断：依法行政是依法治国的关键。（ ）',
      options: null, correctAnswer: 'true', explanation: '依法行政是依法治国的关键。',
      module: 'common_knowledge', subModule: '法律常识', difficulty: 2, source: '2023 山东', year: 2023,
      externalId: '900003', region: '山东', hasImages: false, imageCount: 0, cognitiveLevel: null,
      material: null, groupId: null, fingerprint: 'gf3', tags: ['法律'], createdAt: now - 3000, updatedAt: now - 3000
    },
    gq4: {
      id: 'gq4', type: 'fill_blank', stem: '材料中第二产业增加值占地区生产总值的比重约为____%（保留整数）。',
      options: null, correctAnswer: '40', explanation: '5120 / 12800 = 40%。',
      module: 'data_analysis', subModule: '比重', difficulty: 2, source: '2024 国考', year: 2024,
      externalId: '900004', region: '国考', hasImages: false, imageCount: 0, cognitiveLevel: null,
      material: null, groupId: null, fingerprint: 'gf4', tags: ['资料分析'], createdAt: now - 2000, updatedAt: now - 2000
    },
    gq5: {
      id: 'gq5', type: 'essay', stem: '请根据材料，谈谈你对「城市更新中的文化传承」的理解，不超过 400 字。',
      options: null, correctAnswer: '参考答案要点：保护历史街区、延续城市文脉、避免过度商业化。',
      explanation: '评分要点见解析：立意、结构、论证、语言。',
      module: 'shenlun_essay', subModule: '文章写作', difficulty: 4, source: '2024 省考', year: 2024,
      externalId: '900005', region: '山东', hasImages: false, imageCount: 0, cognitiveLevel: null,
      material: '老城区是一座城市的记忆载体。近年来，许多城市在推进更新的过程中，注重保护历史街区和传统建筑，让城市文脉得以延续。但也有地方过度商业化，使原有生活气息消失。',
      groupId: null, fingerprint: 'gf5', tags: ['城市治理'], createdAt: now - 1000, updatedAt: now - 1000
    }
  };
  const questionList = [
    { id: 'bq1', type: 'single_choice', stem: '下列词语中，填入横线处最恰当的一项是：城市更新既要留住烟火气，也要____文脉。', module: 'verbal', subModule: '逻辑填空', difficulty: 2, source: '2024 年国家公务员录用考试《行测》题', year: 2024, hasImages: false, imageCount: 0, hasNote: true, favorite: false, wrong: true, createdAt: now - 86400000 },
    { id: 'bq2', type: 'single_choice', stem: '某市 2024 年第三产业增加值同比增长约：', module: 'data_analysis', subModule: '增长率', difficulty: 3, source: '2024 年国家公务员录用考试《行测》题', year: 2024, hasImages: true, imageCount: 2, hasNote: false, favorite: true, wrong: false, createdAt: now - 172800000 },
    { id: 'bq3', type: 'multiple_choice', stem: '根据材料，下列推断正确的有：', module: 'judgment', subModule: '逻辑判断', difficulty: 4, source: '2023 年山东省公务员录用考试《行测》题', year: 2023, hasImages: false, imageCount: 0, hasNote: false, favorite: false, wrong: false, createdAt: now - 259200000 },
    { id: 'bq4', type: 'true_false', stem: '判断：行政行为的公定力意味着行政行为一经作出即被推定为合法。', module: 'common_knowledge', subModule: '法律常识', difficulty: 2, source: '2023 年山东省公务员录用考试《行测》题', year: 2023, hasImages: false, imageCount: 0, hasNote: false, favorite: false, wrong: true, createdAt: now - 345600000 },
    { id: 'bq5', type: 'essay', stem: '请根据材料谈谈城市更新中的文化传承。', module: 'shenlun_essay', subModule: '文章写作', difficulty: 4, source: '2024 省考申论', year: 2024, hasImages: false, imageCount: 0, hasNote: false, favorite: false, wrong: false, createdAt: now - 432000000 }
  ];
  const rows = [
    { module: 'verbal', subModule: '中心理解', total: 42, answered: 28, judged: 28, correct: 15, accuracy: 15/28, lastAnsweredAt: now - 86400000, status: 'weak' },
    { module: 'verbal', subModule: '细节判断', total: 30, answered: 30, judged: 30, correct: 27, accuracy: 0.9, lastAnsweredAt: now - 3600000, status: 'good' },
    { module: 'verbal', subModule: '语句排序', total: 12, answered: 0, judged: 0, correct: 0, accuracy: 0, lastAnsweredAt: null, status: 'unpracticed' },
    { module: 'verbal', subModule: '逻辑填空', total: 36, answered: 20, judged: 20, correct: 13, accuracy: 0.65, lastAnsweredAt: now - 2*86400000, status: 'watch' },
    { module: 'judgment', subModule: '图形推理', total: 25, answered: 10, judged: 10, correct: 4, accuracy: 0.4, lastAnsweredAt: now - 3*86400000, status: 'weak' },
    { module: 'judgment', subModule: '定义判断', total: 18, answered: 18, judged: 18, correct: 14, accuracy: 14/18, lastAnsweredAt: now - 5*3600000, status: 'good' },
    { module: 'data_analysis', subModule: '增长率', total: 18, answered: 12, judged: 12, correct: 10, accuracy: 10/12, lastAnsweredAt: now - 7200000, status: 'good' },
    { module: 'quantitative', subModule: '工程问题', total: 15, answered: 5, judged: 5, correct: 2, accuracy: 0.4, lastAnsweredAt: now - 4*86400000, status: 'weak' },
    { module: 'shenlun_summary', subModule: '归纳概括', total: 20, answered: 8, judged: 0, correct: 5, accuracy: 0, lastAnsweredAt: now - 6*86400000, status: 'watch' }
  ];
  const sessions = [
    { id: 's1', mode: 'paper', title: '模块均衡练习（20 题）', startedAt: now - 3600000, finishedAt: null, totalQuestions: 20, answeredCount: 12, correctCount: 9, totalTimeSeconds: 900, durationSeconds: null, studyMode: false },
    { id: 's2', mode: 'paper', title: '真题卷 · 2023 国考', startedAt: now - 86400000, finishedAt: now - 82800000, totalQuestions: 40, answeredCount: 40, correctCount: 31, totalTimeSeconds: 4200, durationSeconds: 4500, studyMode: false },
    { id: 's3', mode: 'special_drill', title: '专题练习 · 言语理解高频考点', startedAt: now - 172800000, finishedAt: now - 169200000, totalQuestions: 15, answeredCount: 15, correctCount: 11, totalTimeSeconds: 600, durationSeconds: null, studyMode: false },
    { id: 's4', mode: 'special_drill', title: '背题 · 资料分析高频考点', startedAt: now - 259200000, finishedAt: now - 255600000, totalQuestions: 15, answeredCount: 0, correctCount: 0, totalTimeSeconds: 600, durationSeconds: null, studyMode: true }
  ];
  const paperP1 = {
    id: 'fenbi-xingce-900001', source: '2024 年国家公务员录用考试《行测》题（地市级）', year: 2024, region: '国考',
    examType: '国考', variant: '地市级', difficulty: 4.4, questionCount: 2, imageQuestionCount: 1,
    chapters: [{ name: '资料分析', questionCount: 2 }], pdfFile: 'p1.pdf', avgDifficulty: 4.4,
    moduleCounts: { data_analysis: 2 }, attempts: 1, finishedAttempts: 1, bestScore: 61,
    lastSessionId: 's2', lastFinished: true
  };
  const paperP2 = {
    id: 'fenbi-xingce-900002', source: '2023 年国家公务员录用考试《行测》题（副省级）', year: 2023, region: '国考',
    examType: '国考', variant: '副省级', difficulty: 4.2, questionCount: 0, imageQuestionCount: 0,
    chapters: [], pdfFile: null, avgDifficulty: 4.2, moduleCounts: {}, attempts: 0, finishedAttempts: 0,
    bestScore: null, lastSessionId: null, lastFinished: false
  };
  const paperP3 = {
    id: 'fenbi-xingce-900003', source: '2022 年山东省公务员录用考试《行测》题', year: 2022, region: '山东',
    examType: '省考', variant: '', difficulty: 4.1, questionCount: 120, imageQuestionCount: 8,
    chapters: [{ name: '言语理解与表达', questionCount: 30 }], pdfFile: null, avgDifficulty: 4.1,
    moduleCounts: { verbal: 30, quantitative: 10, judgment: 35, data_analysis: 20 }, attempts: 1,
    finishedAttempts: 0, bestScore: null, lastSessionId: 's1', lastFinished: false
  };
  const sourcePapers = [
    { paperId: 900001, id: 'fenbi-xingce-900001', source: paperP1.source, rawName: paperP1.source, year: 2024, group: '国考', region: '国考', variant: '地市级', difficulty: 4.4, questionCount: 2, chapters: paperP1.chapters, folder: '国考/2024', pdfFile: 'p1.pdf', jsonAvailable: true, pdfAvailable: true, imported: true, linkedCount: 2, status: 'imported' },
    { paperId: 900002, id: 'fenbi-xingce-900002', source: '2026 测试省公务员录用考试《行测》题', rawName: '2026 测试省公务员录用考试《行测》题', year: 2026, group: '省考', region: '测试', variant: '', difficulty: 3.5, questionCount: 2, chapters: [{ name: '言语理解与表达', questionCount: 2 }], folder: '测试/2026', pdfFile: 'p2.pdf', jsonAvailable: true, pdfAvailable: true, imported: false, linkedCount: 0, status: 'available' },
    { paperId: 900003, id: 'fenbi-xingce-900003', source: '2025 测试市考《行测》题', rawName: '2025 测试市考《行测》题', year: 2025, group: '市考', region: '测试', variant: '', difficulty: 3.2, questionCount: 2, chapters: [{ name: '判断推理', questionCount: 2 }], folder: '测试/2025', pdfFile: '', jsonAvailable: false, pdfAvailable: false, imported: false, linkedCount: 0, status: 'missing' }
  ];
  const drills = [
    { id: 'd1', title: '言语理解 · 中心理解', targetModule: 'verbal', targetTags: ['高频考点'], questionIds: ['bq1', 'bq2'], generatedBy: 'rule', status: 'active', createdAt: now - 7200000, answeredCount: 1 },
    { id: 'd2', title: '判断推理 · 图形推理', targetModule: 'judgment', targetTags: ['错题'], questionIds: ['bq3', 'bq4'], generatedBy: 'ai', status: 'completed', createdAt: now - 90000000, answeredCount: 2 }
  ];
  const notes = [
    { id: 'n1', targetType: 'question', targetId: 'bq1', title: '逻辑填空要点', excerpt: '先看语境再辨析词语。', updatedAt: now - 3600000 },
    { id: 'n2', targetType: 'free', targetId: null, title: '申论素材', excerpt: '城市更新与文脉保护。', updatedAt: now - 86400000 }
  ];
  const noteFull = (id) => ({ id, targetType: id === 'n2' ? 'free' : 'question', targetId: id === 'n2' ? null : 'bq1', title: id === 'n1' ? '逻辑填空要点' : '申论素材', contentMarkdown: '示例笔记正文，含 [[question:bq1]] 链接。', contentJson: null, createdAt: now - 86400000, updatedAt: now - 3600000 });
  const essayDrafts = [
    { id: 'ed1', questionId: 'eq1', contentLength: 168, selfAssessmentScore: null, hasAiFeedback: false, createdAt: now - 3600000 },
    { id: 'ed2', questionId: 'eq1', contentLength: 92, selfAssessmentScore: 72, hasAiFeedback: true, createdAt: now - 86400000 }
  ];
  const essayFull = (id) => ({ id, questionId: 'eq1', draftContent: id === 'ed1' ? '当前草稿内容：城市更新要保护历史街区。' : '旧版本草稿内容。', aiFeedback: id === 'ed2' ? '立意 8/10 结构 7/10' : null, selfAssessmentScore: id === 'ed2' ? 72 : null, createdAt: id === 'ed1' ? now - 3600000 : now - 86400000 });
  const drillDetail = { drill: drills[0], questions: questionList.slice(0, 2) };
  const paperDetail = {
    paper: paperP1,
    questions: [
      { questionId: 'gq1', questionNumber: 1, sectionIndex: 0, sectionName: '资料分析', type: 'single_choice', stem: q.gq1.stem, difficulty: 3, hasImages: false, answered: true, lastCorrect: false },
      { questionId: 'gq2', questionNumber: 2, sectionIndex: 0, sectionName: '资料分析', type: 'multiple_choice', stem: q.gq2.stem, difficulty: 2, hasImages: true, answered: false, lastCorrect: null }
    ],
    integrity: { expected: 2, linked: 2, missing: 0, repaired: 0, message: '源数据校验：卷内 2 道题字段完整。' }
  };

  const sessionFor = (id) => {
    const base = sessions.find((s) => s.id === id) || { id, mode: 'paper', title: '示例练习', startedAt: now - 600000, finishedAt: null, totalQuestions: 5, answeredCount: 0, correctCount: 0, totalTimeSeconds: 0, durationSeconds: null, studyMode: false };
    const study = id === 's-study';
    const finished = base.finishedAt !== null && id !== 's-study';
    return {
      session: { ...base, studyMode: study, durationSeconds: study ? null : base.durationSeconds },
      questions: study ? [q.gq1, q.gq3] : [q.gq1, q.gq2, q.gq3, q.gq4, q.gq5],
      records: finished ? [{ id: 'r1', sessionId: id, questionId: 'gq1', userAnswer: ['B'], isCorrect: false, timeSpentSeconds: 55, errorReasonTag: '审题失误', markedUncertain: false, markedFavorite: false, redoCount: 0, answeredAt: now - 82000000 }] : [],
      flags: { gq1: { favorite: true, uncertain: true } }
    };
  };

  const answerKey = { gq1: ['A'], gq2: ['A', 'B'], gq3: ['对'], gq4: ['40'] };
  const answerResult = (payload) => {
    const qid = payload && payload.questionId;
    const expected = answerKey[qid];
    const raw = payload ? payload.userAnswer : null;
    let ok = null;
    if (expected !== undefined) {
      const got = Array.isArray(raw) ? raw.slice().sort() : raw === null || raw === '' ? [] : [String(raw)];
      if (qid === 'gq4') ok = got.length === 1 && String(got[0]).trim() === expected[0];
      else if (qid === 'gq3') ok = got.length === 1 && (String(got[0]).trim() === '对' || String(got[0]).trim() === 'true');
      else {
        const want = expected.slice().sort();
        ok = got.length === want.length && got.every((v, i) => v === want[i]);
      }
    }
    return { isCorrect: ok, correctAnswer: expected ? (expected.length === 1 ? (qid === 'gq3' ? 'true' : expected[0]) : expected) : null, redoCount: 0 };
  };

  window.api = {
    invoke: async (channel, payload) => {
      switch (channel) {
        case 'analytics:subModuleCatalog': return { rows };
        case 'analytics:overview': return { stats: { totalQuestions: 1280, totalSessions: 46, totalAnswers: 3120, overallAccuracy: 0.68, recent7DaysAnswers: 214, favoriteCount: 37, streakDays: 6, todayAnswers: 24, todaySessions: 2, scoreEstimate: 68.2, wrongCount: 12, noteCount: 5 } };
        case 'analytics:scoreDistribution': return { buckets: [{ from: 0, count: 1 }, { from: 10, count: 0 }, { from: 20, count: 2 }, { from: 30, count: 3 }, { from: 40, count: 5 }, { from: 50, count: 8 }, { from: 60, count: 11 }, { from: 70, count: 9 }, { from: 80, count: 4 }, { from: 90, count: 2 }], total: 45, average: 61.4, best: 96, current: 50 };
        case 'analytics:moduleSummary': return { summaries: [
          { module: 'verbal', accuracy: 0.62, answered: 180, correct: 112, avgTime: 55, timeStd: 12, trend: [{ date: '2026-10-06', accuracy: 0.5 }, { date: '2026-10-13', accuracy: 0.58 }, { date: '2026-10-20', accuracy: 0.62 }], priority: 'medium' },
          { module: 'quantitative', accuracy: 0.42, answered: 60, correct: 25, avgTime: 95, timeStd: 30, trend: [{ date: '2026-10-06', accuracy: 0.35 }, { date: '2026-10-20', accuracy: 0.42 }], priority: 'high' },
          { module: 'judgment', accuracy: 0.71, answered: 150, correct: 107, avgTime: 60, timeStd: 15, trend: [{ date: '2026-10-06', accuracy: 0.66 }, { date: '2026-10-20', accuracy: 0.71 }], priority: 'low' },
          { module: 'data_analysis', accuracy: 0.78, answered: 90, correct: 70, avgTime: 70, timeStd: 14, trend: [{ date: '2026-10-06', accuracy: 0.7 }, { date: '2026-10-20', accuracy: 0.78 }], priority: 'low' },
          { module: 'common_knowledge', accuracy: 0.5, answered: 40, correct: 20, avgTime: 30, timeStd: 8, trend: [], priority: 'medium' }
        ] };
        case 'analytics:errorDistribution': return { items: [{ tag: '审题失误', count: 18 }, { tag: '知识点遗忘', count: 24 }, { tag: '计算错误', count: 9 }, { tag: '方法不当', count: 6 }, { tag: '蒙对', count: 3 }] };
        case 'analytics:subModuleHeatmap': return { rows: [{ module: 'verbal', cells: [{ subModule: '中心理解', accuracy: 0.53, answered: 28 }, { subModule: '细节判断', accuracy: 0.9, answered: 30 }] }, { module: 'quantitative', cells: [{ subModule: '工程问题', accuracy: 0.4, answered: 5 }] }] };
        case 'analytics:radar': return { dimensions: [{ label: '言语理解', value: 62 }, { label: '数量关系', value: 42 }, { label: '判断推理', value: 71 }, { label: '资料分析', value: 78 }, { label: '常识判断', value: 50 }, { label: '整体稳定度', value: 66 }] };
        case 'analytics:moduleGaps': return { rows: [
          { module: 'political_theory', targetAccuracy: 0.65, myAccuracy: 0, gap: 0.65, answered: 0, totalInBank: 2434 },
          { module: 'common_knowledge', targetAccuracy: 0.65, myAccuracy: 0.5, gap: 0.15, answered: 40, totalInBank: 3539 },
          { module: 'verbal', targetAccuracy: 0.82, myAccuracy: 0.623, gap: 0.197, answered: 180, totalInBank: 6948 },
          { module: 'quantitative', targetAccuracy: 0.65, myAccuracy: 0.417, gap: 0.233, answered: 60, totalInBank: 2906 },
          { module: 'judgment', targetAccuracy: 0.75, myAccuracy: 0.713, gap: 0.037, answered: 150, totalInBank: 5200 },
          { module: 'data_analysis', targetAccuracy: 0.88, myAccuracy: 0.778, gap: 0.102, answered: 90, totalInBank: 1800 }
        ] };
        case 'analytics:scoreTrend': return { points: [
          { capturedAt: now - 8 * 86400000, scoreEstimate: 48, totalAnswers: 120, sessionScore: 45 },
          { capturedAt: now - 6 * 86400000, scoreEstimate: 52, totalAnswers: 180, sessionScore: 58 },
          { capturedAt: now - 4 * 86400000, scoreEstimate: 55, totalAnswers: 240, sessionScore: 50 },
          { capturedAt: now - 2 * 86400000, scoreEstimate: 59, totalAnswers: 300, sessionScore: 64 },
          { capturedAt: now - 1 * 86400000, scoreEstimate: 62, totalAnswers: 360, sessionScore: 61 }
        ] };
        case 'analytics:knowledgeCounts': return { rows: rows.filter((r) => r.answered > 0).map((r) => ({ module: r.module, subModule: r.subModule, count: Math.min(9, r.answered) })) };
        case 'session:list': {
          const kind = payload && payload.kind ? payload.kind : 'all';
          const filtered = sessions.filter((s) => {
            if (kind === 'study') return s.studyMode === true;
            if (kind === 'paper') return s.mode === 'paper' && s.studyMode !== true;
            if (kind === 'drill') return s.mode === 'special_drill' && s.studyMode !== true;
            if (kind === 'practice') return s.mode !== 'paper' && s.mode !== 'special_drill' && s.studyMode !== true;
            return true;
          });
          return { items: filtered, total: filtered.length, page: 1, pageSize: 8 };
        }
        case 'session:get': return sessionFor(payload && payload.id);
        case 'session:saveAnswer': return answerResult(payload);
        case 'session:summary': return { sessionId: (payload && payload.id) || 's9', answeredCount: 1, correctCount: 1, totalQuestions: 5, finishedAt: null };
        case 'session:finish': return { sessionId: (payload && payload.sessionId) || 's9', totalQuestions: 5, answeredCount: 2, correctCount: 1, totalTimeSeconds: 615 };
        case 'session:delete': return { deleted: 1 };
        case 'session:start': return { sessionId: 's9', startedAt: now };
        case 'session:startByScope': return { sessionId: 's9' };
        case 'question:list': return { items: questionList, total: questionList.length, page: 1, pageSize: 20 };
        case 'question:detail': {
          const id = payload && payload.id;
          const base = id === 'bq5' || id === 'eq1' ? q.gq5 : { ...q.gq1, id: id || 'bq1' };
          return { question: base, records: [], notes: [], repair: { checked: 1, issues: 0, repaired: 0, unresolved: 0, details: [], message: '源数据校验：未发现字段问题。' } };
        }
        case 'question:history': return { attempts: 3, correct: 2, topWrong: 'B', topWrongCount: 2 };
        case 'question:save': return { id: 'new-question-id' };
        case 'question:delete': return { deleted: 1 };
        case 'question:dedupeScan': return { groups: [{ fingerprint: 'dup1', questionIds: ['bq1', 'bq2'], preview: '下列词语中，填入横线处最恰当的一项是……' }] };
        case 'question:mergeDuplicates': return { ok: true };
        case 'question:export': return { savedPath: 'C:/tmp/questions.json', count: 5 };
        case 'tag:list': return { tags: [{ id: 't1', name: '高频考点', category: 'custom' }, { id: 't2', name: '易错', category: 'custom' }, { id: 't3', name: '2024国考', category: 'source' }] };
        case 'tag:create': return { tag: { id: 't9', name: '新标签', category: 'custom' } };
        case 'paper:listSources': return { papers: [paperP1, paperP2, paperP3] };
        case 'paper:detail': return paperDetail;
        case 'paper:openPdf': return { opened: true, path: 'C:/历年试卷/题库/p1.pdf', error: null };
        case 'paper:compose': return { questionIds: ['gq1', 'gq2', 'gq3'], meta: { moduleDistribution: { data_analysis: 2, common_knowledge: 1 }, difficultyDistribution: { easy: 1, medium: 2, hard: 0 }, totalTimeEstimateSeconds: 300, warnings: ['题量不足，已按可用题数抽取'] } };
        case 'paper:composeAndStart': return { sessionId: 's9' };
        case 'paper:wrongPool': return { questionIds: ['bq1', 'bq4'] };
        case 'paper:sources': return { sources: ['2024 年国家公务员录用考试《行测》题（地市级）', '2023 年国家公务员录用考试《行测》题（副省级）'] };
        case 'paper:startSource': return { sessionId: 's9' };
        case 'source:library': return { root: 'C:/题库', available: true, totalPapers: 3, importedPapers: 1, optionalPapers: 2, totalQuestionSlots: 6, uniqueQuestions: 4, groups: [{ group: '国考', total: 1, imported: 1 }, { group: '省考', total: 1, imported: 0 }, { group: '市考', total: 1, imported: 0 }], regions: ['国考', '测试'], papers: sourcePapers, indexedQuestions: 4, indexBuiltAt: now - 86400000 };
        case 'source:setRoot': return { root: 'C:/题库', available: true, totalPapers: 3, importedPapers: 1, optionalPapers: 2, totalQuestionSlots: 6, uniqueQuestions: 4, groups: [{ group: '国考', total: 1, imported: 1 }], regions: ['国考', '测试'], papers: sourcePapers, indexedQuestions: 4, indexBuiltAt: now - 86400000 };
        case 'source:pickRoot': return { root: 'C:/题库', available: true, totalPapers: 3, importedPapers: 1, optionalPapers: 2, totalQuestionSlots: 6, uniqueQuestions: 4, groups: [{ group: '国考', total: 1, imported: 1 }], regions: ['国考', '测试'], papers: sourcePapers, indexedQuestions: 4, indexBuiltAt: now - 86400000 };
        case 'source:refreshIndex': return { indexed: 4 };
        case 'source:importPapers': return { importedPapers: 1, importedQuestions: 2, skippedPapers: 0, failedPapers: 0, failures: [], message: '导入完成' };
        case 'source:audit': return { checked: 4, issues: 2, repaired: 2, unresolved: 0, details: [{ questionId: 'gq1', externalId: '900001', field: 'stem', before: '', after: '题干已修复', sourceFile: 'p1.json', status: 'repaired', message: '已按源 JSON 修复', repairedAt: now }], message: '回源校验完成' };
        case 'drill:list': return { drills };
        case 'drill:get': return drillDetail;
        case 'drill:generate': return { drill: { id: 'd3', title: 'AI 专题', targetModule: 'verbal', targetTags: [], questionIds: ['bq1'], generatedBy: 'ai', status: 'active', createdAt: now, answeredCount: 0 }, warnings: [] };
        case 'drill:updateStatus': return { ok: true };
        case 'drill:delete': return { ok: true };
        case 'drill:start': return { sessionId: 's9' };
        case 'notes:list': return { items: notes, total: notes.length, page: 1, pageSize: 20 };
        case 'notes:get': return { note: noteFull((payload && payload.id) || 'n1') };
        case 'notes:save': return { id: (payload && payload.id) || 'n3' };
        case 'notes:delete': return { deleted: 1 };
        case 'notes:export': return { savedPath: 'C:/tmp/note.md' };
        case 'notes:exportAll': return { count: 2, savedPath: 'C:/tmp/notes.zip' };
        case 'essay:listDrafts': return { drafts: essayDrafts };
        case 'essay:getDraft': return { draft: essayFull((payload && payload.id) || 'ed1') };
        case 'essay:saveDraft': return { draftId: 'ed3' };
        case 'essay:evaluate': return { ok: true, markdown: '立意 8/10 结构 7/10 论证 7/10 语言 8/10', modelUsed: 'mock', error: null };
        case 'essay:getHighlights': return { highlights: [{ paragraphIndex: 0, start: 0, end: 6 }, { paragraphIndex: 0, start: 10, end: 14 }] };
        case 'essay:saveHighlights': return { ok: true };
        case 'draft:get': return { value: '草稿纸示例内容' };
        case 'draft:set': return { ok: true };
        case 'settings:get': return { value: payload && payload.key === 'ui.wrongbook.order' ? JSON.stringify('recent_wrong') : JSON.stringify({ fontSize: 'md', theme: 'light', viewMode: 'multi' }) };
        case 'settings:set': return { ok: true };
        case 'db:backup': return { savedPath: 'C:/tmp/gongkao-backup.db' };
        case 'db:restore': return { restored: false, dbPath: null };
        case 'app:openDataDir': return { ok: true };
        case 'app:info': return { info: { version: '${APP_VERSION}', dbPath: 'C:/Users/me/AppData/Roaming/公考小究/gongkao.db', ftsAvailable: true, platform: 'win32', userDataPath: 'C:/Users/me/AppData/Roaming/公考小究', personalDataPath: 'C:/Users/me/Desktop/gongkao-xiaojiu' } };
        case 'dialog:openFile': return { path: 'C:/tmp/questions.json', content: null, fileToken: 'e2e-fixture' };
        case 'import:parseFile': return { format: 'json', rows: questionList.slice(0, 2).map((x) => ({ type: x.type, stem: x.stem, module: x.module })), totalCount: 5, stagingToken: 'stage-1', csvColumns: [], suggestedMapping: null, parseErrors: [] };
        case 'import:remapCsv': return { format: 'csv', rows: [], totalCount: 5, stagingToken: 'stage-1', csvColumns: ['题干', '答案'], suggestedMapping: { '题干': 'stem', '答案': 'correct_answer' }, parseErrors: [] };
        case 'import:execute': return { imported: 5, skipped: 0, overwritten: 0, kept: 0, failed: [] };
        case 'import:batches': return { batches: [{ id: 'batch-1', sourceFile: 'questions.json', strategy: 'skip', format: 'json', totalRows: 5, imported: 5, skipped: 0, overwritten: 0, kept: 0, failedCount: 0, startedAt: now - 10000, finishedAt: now - 5000, questionCount: 5 }] };
        case 'import:deleteBatch': return { deleted: 5 };
        case 'taxonomy:alignSuggestions': return { suggestions: [
          { current: '逻辑填空专项', questionCount: 42, suggestedPath: ['言语理解与表达', '逻辑填空'], suggestedModule: 'verbal', confidence: 0.85, reason: 'contains' },
          { current: '逻辑填空', questionCount: 120, suggestedPath: ['言语理解与表达', '逻辑填空'], suggestedModule: 'verbal', confidence: 1, reason: 'exact' },
          { current: '神秘自创考点xyz', questionCount: 3, suggestedPath: null, suggestedModule: null, confidence: 0, reason: 'none' }
        ] };
        case 'taxonomy:applyAlignment': return { updated: 42 };
        case 'taxonomy:byModule': return { entries: [
          { module: 'verbal', path: ['言语理解与表达', '逻辑填空'], name: '逻辑填空', depth: 2 },
          { module: 'verbal', path: ['言语理解与表达', '片段阅读'], name: '片段阅读', depth: 2 }
        ] };
        case 'goals:get': return { goal: { targetScore: 75, moduleTargets: { verbal: 0.82, quantitative: 0.65, judgment: 0.75, data_analysis: 0.88, common_knowledge: 0.65, political_theory: 0.65 }, examDate: null, updatedAt: now } };
        case 'goals:set': return { goal: { targetScore: 75, moduleTargets: { verbal: 0.82 }, examDate: null, updatedAt: now } };
        case 'ai:getConfig': return { config: { provider: 'openai_compatible', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', hasKey: true } };
        case 'ai:setConfig': return { ok: true };
        case 'ai:diagnose': return { ok: true, reportMarkdown: '## 整体评价\\n\\n当前整体正确率约 62%，言语与资料分析较稳，数量关系是主要短板。\\n\\n## 高优先级薄弱\\n\\n1. **数量关系**：正确率 42%、平均用时 95 秒。\\n\\n## 未来 7 天建议\\n\\n- 第 1-2 天：数量关系工程问题 10 题', modelUsed: 'deepseek-chat', error: null };
        case 'ai:explainQuestion': return { ok: true, markdown: '### 为什么容易错\\n\\n本题的坑在于同比与环比的区分。\\n\\n### 正确思路拆解\\n\\n1. 定位时间词\\n2. 找对应指标\\n3. 套公式计算', modelUsed: 'deepseek-chat', error: null };
        case 'ai:analysisHistory': return { items: [{ id: 'a1', scope: 'global', outputMarkdown: '## 整体评价\\n\\n当前整体正确率约 62%…', modelUsed: 'deepseek-chat', createdAt: now - 3600000 }, { id: 'a2', scope: 'module', outputMarkdown: '数量关系薄弱分析…', modelUsed: 'deepseek-chat', createdAt: now - 86400000 }], total: 2, page: 1, pageSize: 10 };
        case 'content:status': return { status: { healthy: true, error: null, dbPath: 'C:/Users/me/AppData/Roaming/公考小究/gongkao.db', bundledPack: { packId: 'fenbi-real-papers', name: '国考行测历年真题', version: '2026.11.30.2', questionCount: 3491, source: 'bundled' }, repoConfigured: true, lastPack: { packId: 'fenbi-real-papers', version: '2026.11.30.2', importedAt: now - 86400000, questionCount: 3491 } } };
        case 'content:ensureBundled': return { result: { packId: 'fenbi-real-papers', version: '2026.11.30.2', imported: 0, skipped: 3491, total: 3491, cancelled: false, failures: [] } };
        case 'content:pickPack': return { result: { packId: 'fenbi-real-papers', version: '2026.11.30.2', imported: 2, skipped: 0, total: 2, cancelled: false, failures: [] } };
        case 'content:restoreFromBundle': return { result: { packId: 'fenbi-real-papers', version: '2026.11.30.2', imported: 3491, skipped: 0, total: 3491, cancelled: false, failures: [] } };
        case 'content:repoConfigGet': return { config: { repo: 'owner/repo', branch: 'main', path: 'content-packs/fenbi-real-papers', hasToken: true } };
        case 'content:repoConfigSet': return { config: { repo: 'owner/repo', branch: 'main', path: 'content-packs/fenbi-real-papers', hasToken: true } };
        case 'content:repoImport': return { result: { packId: 'fenbi-real-papers', version: '2026.11.30.2', imported: 0, skipped: 3491, total: 3491, cancelled: false, failures: [] } };
        case 'content:cancel': return { ok: true };
        case 'recovery:restoreBackup': return { restored: false, dbPath: null };
        case 'userdata:conflictStatus': return { conflict: null, manifestCounts: { sessions: 0, answers: 0, notes: 0, flags: 0 }, dbCounts: { sessions: 0, answers: 0, notes: 0, flags: 0 }, dbRev: 0, manifestUpdatedAt: null, userDataRoot: 'C:/Users/me/AppData/Roaming/公考小究/user-data' };
        default: (window.__unknownIpc = window.__unknownIpc || []).push(String(channel)); return {};
      }
    },
    on: () => () => {}
  };
})();
`;

const requireApp = createRequire(join(APP_ROOT, 'package.json'));
const { chromium } = requireApp('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
await page.addInitScript(MOCK);

/** @type {string[]} */
const pageErrors = [];
/** @type {string[]} */
const consoleErrors = [];
let currentRoute = 'init';
page.on('pageerror', (e) => pageErrors.push(`[${currentRoute}] ${e.name}: ${e.message}`));
page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(`[${currentRoute}] ${msg.text()}`);
});
// 预览页里的 window.confirm / alert：统一接受/关闭，避免点击审计被原生对话框卡死。
page.on('dialog', (dialog) => {
  void dialog.accept().catch(() => undefined);
});

const BASE = `http://127.0.0.1:${ACTUAL_PORT}/index.html`;

/**
 * 展开页面里所有可折叠节点（aria-expanded=false）。
 * 树形控件点击子项会导航离开，回来后展开状态被重置；若不恢复，同级的其它子项永远不可见。
 * 只恢复「展开」状态，不记为一次点击——展开按钮本身仍会在主循环里被点击。
 */
async function expandCollapsed() {
  for (let round = 0; round < 3; round += 1) {
    const count = await page.evaluate(() => {
      const buttons = [...document.querySelectorAll('button[aria-expanded="false"]')].filter(
        (el) => el.getClientRects().length > 0
      );
      buttons.forEach((el) => el.click());
      return buttons.length;
    });
    if (count === 0) break;
    await page.waitForTimeout(200);
  }
}

async function goto(hash) {
  await page.goto(BASE, { waitUntil: 'load' });
  await page.goto(`${BASE}${hash}`, { waitUntil: 'load' });
  await page.waitForSelector('#root > *', { timeout: 10000 }).catch(() => undefined);
  const actual = await page.evaluate(() => location.hash);
  if (!actual.startsWith(hash)) {
    await page.evaluate((h) => { location.hash = h; }, hash);
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(450);
  await expandCollapsed();
  await page.waitForTimeout(150);
}

/** 给当前所有可见、可交互的控件打上序号，返回描述列表 */
async function snapshotControls() {
  return page.evaluate(() => {
    document.querySelectorAll('[data-e2e-ctl]').forEach((el) => el.removeAttribute('data-e2e-ctl'));
    const selector = 'button, input[type="checkbox"], input[type="radio"], summary';
    const elements = [...document.querySelectorAll(selector)];
    const result = [];
    let seq = 0;
    for (const el of elements) {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      // 不要用 offsetParent：position:fixed 的弹窗（答案解析、交卷确认、编辑器）
      // 在 Chrome 里 offsetParent 可能为 null，会被误判为不可见而漏点。
      const visible =
        rect.width > 0 &&
        rect.height > 0 &&
        el.getClientRects().length > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none';
      if (!visible) continue;
      const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
      const text = ((el.textContent ?? '').trim() || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').slice(0, 80);
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute('type') ?? '';
      el.setAttribute('data-e2e-ctl', String(seq));
      result.push({ seq, tag, type, text, disabled });
      seq += 1;
    }
    return result;
  });
}

/** 点击某个序号控件；失败时退回 DOM click。折叠按钮点开后立即恢复展开，避免同级子项被藏起。 */
async function clickControl(seq) {
  const locator = page.locator(`[data-e2e-ctl="${seq}"]`);
  const beforeExpanded = await locator.getAttribute('aria-expanded').catch(() => null);
  let method = 'mouse';
  try {
    await locator.click({ timeout: 800 });
  } catch {
    try {
      await locator.evaluate((el) => el.click());
      method = 'dom';
    } catch {
      return 'failed';
    }
  }
  if (beforeExpanded !== null) {
    await page.waitForTimeout(120);
    const afterExpanded = await locator.getAttribute('aria-expanded').catch(() => null);
    if (afterExpanded === 'false') {
      await locator.evaluate((el) => el.click()).catch(() => undefined);
      await page.waitForTimeout(120);
    }
  }
  return method;
}

const ALL_ROUTES = [
  ['#/home', 'home'],
  ['#/questions', 'questions'],
  ['#/catalog', 'catalog'],
  ['#/papers', 'papers'],
  ['#/source-library', 'source-library'],
  ['#/wrongbook', 'wrongbook'],
  ['#/history', 'history'],
  ['#/compose', 'compose'],
  ['#/drills', 'drills'],
  ['#/analysis', 'analysis'],
  ['#/notes', 'notes'],
  ['#/settings', 'settings'],
  ['#/practice/s9', 'practice'],
  ['#/practice/s-study', 'practice-study'],
  ['#/essay/eq1', 'essay']
];
// 调试：--only=papers,history 只跑指定路由（默认全量）
const ONLY_ARG = process.argv.find((arg) => arg.startsWith('--only='));
const ONLY = new Set(
  (ONLY_ARG?.slice('--only='.length) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);
const ROUTES = ONLY.size > 0 ? ALL_ROUTES.filter(([, label]) => ONLY.has(label)) : ALL_ROUTES;

const routeReports = [];

for (const [hash, label] of ROUTES) {
  currentRoute = label;
  console.log(`[all-buttons] 开始 ${label}`);
  await goto(hash);
  await page.screenshot({ path: join(OUT, `${label}-start.png`) });

  const clicked = new Set();
  const failedKeys = new Set();
  const failedClicks = [];
  const clickLog = [];
  let steps = 0;
  let navigations = 0;
  // 首页的多级考点树有 600+ 个节点（每个模块/考点都有展开与「去练习」），
  // 固定 220 步会漏掉后半棵树的控件；首页给更高预算，其它页面保持 220。
  const MAX_STEPS = label === 'home' ? 1200 : 220;

  /** 状态式探索：每次只点一个「还没点过」的可见控件，直到本状态没有新控件。 */
  async function sweep(budget) {
    let localSteps = 0;
    while (localSteps < budget) {
      const controls = await snapshotControls();
      // 用「控件种类 + 文案 + 同名序号」组成指纹；同名控件按出现顺序区分
      const keyCounts = new Map();
      let target = null;
      for (const c of controls) {
        if (c.disabled) continue;
        const baseKey = `${c.tag}:${c.type}:${c.text}`;
        const occurrence = keyCounts.get(baseKey) ?? 0;
        keyCounts.set(baseKey, occurrence + 1);
        const key = `${baseKey}#${occurrence}`;
        if (!clicked.has(key) && !failedKeys.has(key) && target === null) target = { ...c, key };
      }
      if (target === null) break;

      const beforeHash = await page.evaluate(() => location.hash);
      const beforeText = await page.evaluate(() => document.body.innerText.length);
      const method = await clickControl(target.seq);
      if (method === 'failed') {
        // V-2：点击失败必须显式记录并计入失败条件，绝不能先标记已覆盖
        failedKeys.add(target.key);
        failedClicks.push(target.key);
        clickLog.push({ key: target.key, method, hashChanged: false, textDelta: 0 });
        localSteps += 1;
        steps += 1;
        continue;
      }
      clicked.add(target.key);
      await page.waitForTimeout(120);
      const afterHash = await page.evaluate(() => location.hash);
      const afterText = await page.evaluate(() => document.body.innerText.length);
      clickLog.push({
        key: target.key,
        method,
        hashChanged: afterHash !== beforeHash,
        textDelta: afterText - beforeText
      });
      localSteps += 1;
      steps += 1;
      if (steps % 25 === 0) {
        console.log(`[all-buttons] ${label} 已点击 ${steps} 次，当前：${target.key.slice(0, 60)}`);
      }

      // 点击导致离开本页（如「开始练习」「返回首页」「结束背题」）：回到基准页继续审计
      if (!afterHash.startsWith(hash)) {
        navigations += 1;
        await goto(hash);
      }
    }
    return localSteps;
  }

  const firstSweep = await sweep(MAX_STEPS);
  const budgetExhausted = firstSweep >= MAX_STEPS;

  // 下拉框：每个选项都切换一次（筛选、排序、选择器）——不再只测前 10 个
  let selectSwitches = 0;
  const selectCount = await page.locator('select').count();
  for (let i = 0; i < selectCount; i += 1) {
    const select = page.locator('select').nth(i);
    if (!(await select.isVisible().catch(() => false))) continue;
    const optionCount = await select.locator('option').count();
    for (let o = 0; o < optionCount; o += 1) {
      try {
        await select.selectOption({ index: o });
        await page.waitForTimeout(120);
        selectSwitches += 1;
      } catch {
        /* 选项可能在筛选后失效，继续下一个 */
      }
    }
  }

  // 下拉切换会改变列表/筛选状态，可能暴露新的控件；再扫一轮直到收敛。
  await expandCollapsed();
  const secondSweep = await sweep(MAX_STEPS);
  const budgetExhaustedFinal = budgetExhausted || secondSweep >= MAX_STEPS;

  const final = await snapshotControls();
  // 与 sweep 相同的指纹规则，找出「当前可见、可点、但从未点过」的控件（应为 0）
  const finalKeyCounts = new Map();
  const unclicked = [];
  for (const c of final) {
    if (c.disabled) continue;
    const baseKey = `${c.tag}:${c.type}:${c.text}`;
    const occurrence = finalKeyCounts.get(baseKey) ?? 0;
    finalKeyCounts.set(baseKey, occurrence + 1);
    const key = `${baseKey}#${occurrence}`;
    if (!clicked.has(key)) unclicked.push(`${c.tag}:${c.text}`);
  }
  const unclickedEnabled = unclicked.length;
  const disabledNow = final.filter((c) => c.disabled).map((c) => `${c.tag}:${c.text}`).slice(0, 40);
  await page.screenshot({ path: join(OUT, `${label}-final.png`) });

  routeReports.push({
    route: hash,
    label,
    steps,
    uniqueClicked: clicked.size,
    navigations,
    selectSwitches,
    failedClicks: failedClicks.slice(0, 20),
    budgetExhausted: budgetExhaustedFinal,
    ...(unclickedEnabled > 0 ? { unclickedEnabled, unclicked: unclicked.slice(0, 20) } : {}),
    disabledNow
  });
  console.log(
    `[all-buttons] ${label.padEnd(16)} 点击 ${steps} 次 / 去重 ${clicked.size} 个控件 / 下拉切换 ${selectSwitches} 次 / 离开页面 ${navigations} 次${unclickedEnabled > 0 ? ` / 未覆盖可点 ${unclickedEnabled}` : ''}${failedClicks.length > 0 ? ` / 点击失败 ${failedClicks.length}` : ''}${budgetExhaustedFinal ? ' / 预算耗尽' : ''}`
  );
}

// 必须在 browser.close() 之前读取：页面关闭后再 page.evaluate 会抛 Target closed，
// 导致汇总/ALL PASS 行永远打不出来（此前会误以为脚本以 0 退出就是通过）。
const unknownIpc = await page.evaluate(() => window.__unknownIpc || []);

await browser.close();
server.close();

console.log('\n=== 汇总 ===');
for (const r of routeReports) {
  console.log(
    `${r.label}: 点击 ${r.steps}，去重 ${r.uniqueClicked}，下拉 ${r.selectSwitches}，导航 ${r.navigations}` +
      (r.unclickedEnabled ? `，未覆盖可点控件 ${r.unclickedEnabled}` : '')
  );
}
console.log(`pageerror: ${pageErrors.length}`);
for (const e of pageErrors) console.log(`  - ${e}`);
const realConsoleErrors = consoleErrors.filter(
  (line) =>
    !/Failed to load resource|Download the React DevTools|React Router Future Flag/i.test(line)
);
console.log(`console.error（过滤资源类）: ${realConsoleErrors.length}`);
for (const e of realConsoleErrors.slice(0, 30)) console.log(`  - ${e}`);
console.log(`未声明 IPC 通道: ${unknownIpc.length}`);
for (const ch of [...new Set(unknownIpc)].slice(0, 30)) console.log(`  - ${ch}`);

const failedRoutes = routeReports.filter(
  (r) =>
    (r.unclickedEnabled ?? 0) > 0 ||
    (r.failedClicks?.length ?? 0) > 0 ||
    r.budgetExhausted === true
);
if (
  pageErrors.length > 0 ||
  failedRoutes.length > 0 ||
  realConsoleErrors.length > 0 ||
  unknownIpc.length > 0
) {
  console.log('[all-buttons] FAILED');
  process.exit(1);
}
console.log('[all-buttons] MOCK ALL PASS（假 IPC 点击扫描：不验证主进程；真实 Electron 见 npm run verify:ui）');
