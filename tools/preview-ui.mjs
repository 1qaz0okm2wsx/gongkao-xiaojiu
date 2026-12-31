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
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// 基于脚本自身位置推导路径（可从项目根或 gongkao-app 目录启动；曾因 resolve('gongkao-app')
// 依赖 cwd，在 app 目录启动时服务指向不存在的嵌套路径，整页只截到 "not found" 却无人发现）
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const ROOT = join(REPO_ROOT, 'gongkao-app');
const WEB = join(ROOT, 'out', 'renderer');
const OUT = join(REPO_ROOT, 'tools', 'shots', 'ui');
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

const APP_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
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
    { id: 's1', mode: 'paper', title: '模块均衡练习（20 题）', startedAt: Date.now()-3600000, finishedAt: null, totalQuestions: 20, answeredCount: 12, correctCount: 9, totalTimeSeconds: 900, durationSeconds: null, studyMode: false },
    { id: 's2', mode: 'paper', title: '真题卷 · 2023 国考', startedAt: Date.now()-86400000, finishedAt: Date.now()-82800000, totalQuestions: 40, answeredCount: 40, correctCount: 31, totalTimeSeconds: 4200, durationSeconds: 4500, studyMode: false },
    { id: 's3', mode: 'special_drill', title: '背题 · 言语理解高频考点', startedAt: Date.now()-172800000, finishedAt: Date.now()-169200000, totalQuestions: 15, answeredCount: 0, correctCount: 0, totalTimeSeconds: 600, durationSeconds: null, studyMode: true }
  ];
  window.api = {
    invoke: async (channel, payload) => {
      switch (channel) {
        case 'analytics:subModuleCatalog': return { rows };
        case 'analytics:overview': return { stats: { totalQuestions: 1280, totalSessions: 46, totalAnswers: 3120, overallAccuracy: 0.68, recent7DaysAnswers: 214, favoriteCount: 37, streakDays: 6, todayAnswers: 24, todaySessions: 2 } };
        case 'analytics:scoreDistribution': return {
          buckets: [{ from: 0, count: 1 }, { from: 10, count: 0 }, { from: 20, count: 2 }, { from: 30, count: 3 },
                    { from: 40, count: 5 }, { from: 50, count: 8 }, { from: 60, count: 11 }, { from: 70, count: 9 },
                    { from: 80, count: 4 }, { from: 90, count: 2 }],
          total: 45, average: 61.4, best: 96, current: 50
        };
        case 'session:list': {
          const kind = payload && payload.kind ? payload.kind : 'all';
          const since = payload && payload.sinceMs ? payload.sinceMs : 0;
          const until = payload && payload.untilMs ? payload.untilMs : Number.MAX_SAFE_INTEGER;
          const filtered = sessions.filter((s) => {
            if (s.startedAt < since || s.startedAt > until) return false;
            if (kind === 'study') return s.studyMode === true;
            if (kind === 'paper') return s.mode === 'paper' && s.studyMode !== true;
            if (kind === 'practice') return s.mode !== 'paper' && s.studyMode !== true;
            return true;
          });
          return { items: filtered, total: filtered.length, page: 1, pageSize: 8 };
        }
        case 'db:restore': return { restored: false, dbPath: null };
        case 'content:status': return { status: {
          healthy: true, error: null, dbPath: 'C:/Users/me/AppData/Roaming/公考小究/gongkao.db',
          bundledPack: { packId: 'fenbi-real-papers', name: '国考行测历年真题', version: '2026.11.30.2', questionCount: 3491, source: 'bundled' },
          repoConfigured: false,
          lastPack: { packId: 'fenbi-real-papers', version: '2026.11.30.2', importedAt: Date.now() - 86400000, questionCount: 3491 }
        } };
        case 'content:ensureBundled': return { result: { packId: 'fenbi-real-papers', version: '2026.11.30.2', imported: 0, skipped: 3491, total: 3491, cancelled: false } };
        case 'content:pickPack': return { result: null };
        case 'content:restoreFromBundle': return { result: { packId: 'fenbi-real-papers', version: '2026.11.30.2', imported: 3491, skipped: 0, total: 3491, cancelled: false } };
        case 'content:repoConfigGet': return { config: { repo: '', branch: 'main', path: '', hasToken: false } };
        case 'content:repoConfigSet': return { config: { repo: 'owner/repo', branch: 'main', path: 'content-packs/fenbi-real-papers', hasToken: true } };
        case 'content:repoImport': return { result: { packId: 'fenbi-real-papers', version: '2026.11.30.2', imported: 0, skipped: 3491, total: 3491, cancelled: false } };
        case 'content:cancel': return { ok: true };
        case 'recovery:restoreBackup': return { restored: false, dbPath: null };
        case 'userdata:conflictStatus': return { conflict: null, manifestCounts: { sessions: 0, answers: 0, notes: 0, flags: 0 }, dbCounts: { sessions: 0, answers: 0, notes: 0, flags: 0 }, dbRev: 0, manifestUpdatedAt: null, userDataRoot: 'C:/Users/me/AppData/Roaming/公考小究/user-data' };
        case 'session:delete': return { deleted: 1 };
        case 'session:get': {
          const study = payload && payload.id === 's-study';
          return {
          session: { id: study ? 's-study' : 's9', mode: 'paper', title: study ? '背题 · 资料分析专项' : '资料分析专项（2 题·题组）', paperConfig: null,
                     startedAt: Date.now() - 615000, finishedAt: null, totalQuestions: 2, answeredCount: study ? 0 : 1,
                     correctCount: study ? 0 : 1, totalTimeSeconds: 0, durationSeconds: null, studyMode: study },
          questions: [
            { id: 'gq1', type: 'single_choice', stem: '2024 年该市第三产业增加值约为多少亿元？', options: { A: '1200', B: '1350', C: '1500', D: '1650' },
              correctAnswer: ['A'], explanation: '根据材料数据计算可得。', module: 'data_analysis', subModule: '增长率', difficulty: 3,
              source: '2024 国考', year: 2024, cognitiveLevel: null,
              material: '**2024 年某市经济运行情况** 全市实现地区生产总值 12800 亿元，同比增长 6.5%。其中第一产业增加值 820 亿元，第二产业 5120 亿元，第三产业 6860 亿元。',
              groupId: 'grp-demo', fingerprint: 'gf1', tags: ['资料分析'], createdAt: Date.now(), updatedAt: Date.now() },
            { id: 'gq2', type: 'single_choice', stem: '第二产业增加值占地区生产总值的比重约为：', options: { A: '36%', B: '40%', C: '44%', D: '48%' },
              correctAnswer: ['B'], explanation: '5120 / 12800 约为 40%。', module: 'data_analysis', subModule: '比重', difficulty: 2,
              source: '2024 国考', year: 2024, cognitiveLevel: null,
              material: '**2024 年某市经济运行情况** 全市实现地区生产总值 12800 亿元，同比增长 6.5%。其中第一产业增加值 820 亿元，第二产业 5120 亿元，第三产业 6860 亿元。',
              groupId: 'grp-demo', fingerprint: 'gf2', tags: ['资料分析'], createdAt: Date.now(), updatedAt: Date.now() }
          ],
          records: []
        };
        }
        case 'session:saveAnswer': return { isCorrect: true, answeredCount: 1, correctCount: 1, redoCount: 0 };
        case 'session:summary': return { sessionId: 's9', answeredCount: 1, correctCount: 1, totalQuestions: 2, finishedAt: null };
        case 'session:finish': return { sessionId: 's9', totalQuestions: 2, answeredCount: 1, correctCount: 1, totalTimeSeconds: 615 };
        case 'question:history': return { attempts: 3, correct: 2, topWrong: 'C', topWrongCount: 2 };
        case 'settings:get': return { value: JSON.stringify({ fontSize: 'md', theme: 'light', viewMode: 'multi' }) };
        case 'app:info': return { info: { version: '${APP_VERSION}', appVersion: '${APP_VERSION}', electronVersion: '33', nodeVersion: '20', sqliteVersion: '3.45', ftsAvailable: true, userDataPath: 'C:/Users/me/AppData/Roaming/公考小究' } };
        case 'tag:list': return { tags: [
          { id: 't1', name: '高频考点', category: 'custom' },
          { id: 't2', name: '易错', category: 'custom' },
          { id: 't3', name: '2024国考', category: 'source' }
        ] };
        case 'analytics:knowledgeCounts': return { rows: [
          { module: 'judgment', subModule: '图形推理', count: 12 }, { module: 'judgment', subModule: '逻辑判断', count: 9 },
          { module: 'verbal', subModule: '逻辑填空', count: 18 }, { module: 'verbal', subModule: '片段阅读', count: 11 },
          { module: 'data_analysis', subModule: '增长率', count: 7 }, { module: 'quantitative', subModule: '工程问题', count: 5 }
        ] };
        case 'analytics:moduleSummary': return { summaries: [
          { module: 'verbal', accuracy: 0.62, answered: 180, correct: 112, avgTime: 55, timeStd: 12,
            trend: [{ date: '2026-10-06', accuracy: 0.5 }, { date: '2026-10-13', accuracy: 0.58 }, { date: '2026-10-20', accuracy: 0.62 }], priority: 'medium' },
          { module: 'quantitative', accuracy: 0.42, answered: 60, correct: 25, avgTime: 95, timeStd: 30,
            trend: [{ date: '2026-10-06', accuracy: 0.35 }, { date: '2026-10-20', accuracy: 0.42 }], priority: 'high' },
          { module: 'judgment', accuracy: 0.71, answered: 150, correct: 107, avgTime: 60, timeStd: 15,
            trend: [{ date: '2026-10-06', accuracy: 0.66 }, { date: '2026-10-20', accuracy: 0.71 }], priority: 'low' },
          { module: 'data_analysis', accuracy: 0.78, answered: 90, correct: 70, avgTime: 70, timeStd: 14,
            trend: [{ date: '2026-10-06', accuracy: 0.7 }, { date: '2026-10-20', accuracy: 0.78 }], priority: 'low' },
          { module: 'common_knowledge', accuracy: 0.5, answered: 40, correct: 20, avgTime: 30, timeStd: 8, trend: [], priority: 'medium' },
          { module: 'political_theory', accuracy: 0, answered: 0, correct: 0, avgTime: 0, timeStd: 0, trend: [], priority: 'low' }
        ] };
        case 'analytics:errorDistribution': return { items: [
          { tag: '审题失误', count: 18 }, { tag: '知识点遗忘', count: 24 }, { tag: '计算错误', count: 9 }, { tag: '方法不当', count: 6 }
        ] };
        case 'analytics:subModuleHeatmap': return { rows: [
          { module: 'verbal', cells: [{ subModule: '中心理解', accuracy: 0.53, answered: 28 }, { subModule: '细节判断', accuracy: 0.9, answered: 30 }] },
          { module: 'quantitative', cells: [{ subModule: '工程问题', accuracy: 0.4, answered: 5 }] }
        ] };
        case 'analytics:radar': return { dimensions: [
          { label: '言语理解', value: 62 }, { label: '数量关系', value: 42 }, { label: '判断推理', value: 71 },
          { label: '资料分析', value: 78 }, { label: '常识判断', value: 50 }, { label: '整体稳定度', value: 66 }
        ] };
        case 'analytics:moduleGaps': return { rows: [
          { module: 'political_theory', targetAccuracy: 0.65, myAccuracy: 0, gap: 0.65, answered: 0, totalInBank: 2434 },
          { module: 'common_knowledge', targetAccuracy: 0.65, myAccuracy: 0.5, gap: 0.15, answered: 40, totalInBank: 3539 },
          { module: 'verbal', targetAccuracy: 0.82, myAccuracy: 0.623, gap: 0.197, answered: 180, totalInBank: 6948 },
          { module: 'quantitative', targetAccuracy: 0.65, myAccuracy: 0.417, gap: 0.233, answered: 60, totalInBank: 2906 },
          { module: 'judgment', targetAccuracy: 0.75, myAccuracy: 0.713, gap: 0.037, answered: 150, totalInBank: 5200 },
          { module: 'data_analysis', targetAccuracy: 0.88, myAccuracy: 0.778, gap: 0.102, answered: 90, totalInBank: 1800 }
        ] };
        case 'analytics:scoreTrend': return { points: [
          { capturedAt: Date.now() - 8 * 86400000, scoreEstimate: 48, totalAnswers: 120, sessionScore: 45 },
          { capturedAt: Date.now() - 6 * 86400000, scoreEstimate: 52, totalAnswers: 180, sessionScore: 58 },
          { capturedAt: Date.now() - 4 * 86400000, scoreEstimate: 55, totalAnswers: 240, sessionScore: 50 },
          { capturedAt: Date.now() - 2 * 86400000, scoreEstimate: 59, totalAnswers: 300, sessionScore: 64 },
          { capturedAt: Date.now() - 1 * 86400000, scoreEstimate: 62, totalAnswers: 360, sessionScore: 61 }
        ] };
        case 'goals:get': return { goal: { targetScore: 75, moduleTargets: { verbal: 0.82, quantitative: 0.65, judgment: 0.75, data_analysis: 0.88, common_knowledge: 0.65, political_theory: 0.65 }, examDate: null, updatedAt: Date.now() } };
        case 'goals:set': return { goal: { targetScore: 75, moduleTargets: { verbal: 0.82 }, examDate: null, updatedAt: Date.now() } };
        case 'taxonomy:alignSuggestions': return { suggestions: [
          { current: '逻辑填空专项', questionCount: 42, suggestedPath: ['言语理解与表达', '逻辑填空'], suggestedModule: 'verbal', confidence: 0.85, reason: 'contains' },
          { current: '逻辑填空', questionCount: 120, suggestedPath: ['言语理解与表达', '逻辑填空'], suggestedModule: 'verbal', confidence: 1, reason: 'exact' },
          { current: '片段阅读', questionCount: 88, suggestedPath: ['言语理解与表达', '片段阅读'], suggestedModule: 'verbal', confidence: 1, reason: 'exact' },
          { current: '中心理解题', questionCount: 35, suggestedPath: ['言语理解与表达', '片段阅读', '中心理解'], suggestedModule: 'verbal', confidence: 0.72, reason: 'contains' },
          { current: '图形推理（九宫格）', questionCount: 18, suggestedPath: ['判断推理', '图形推理'], suggestedModule: 'judgment', confidence: 0.8, reason: 'contains' },
          { current: '神秘自创考点xyz', questionCount: 3, suggestedPath: null, suggestedModule: null, confidence: 0, reason: 'none' }
        ] };
        case 'taxonomy:applyAlignment': return { updated: 42 };
        case 'taxonomy:byModule': return { entries: [] };
        case 'essay:listDrafts': return { drafts: [
          { id: 'd1', questionId: 'eq1', contentLength: 168, selfAssessmentScore: null, hasAiFeedback: false, createdAt: Date.now() - 3600000 },
          { id: 'd2', questionId: 'eq1', contentLength: 92, selfAssessmentScore: 72, hasAiFeedback: true, createdAt: Date.now() - 86400000 }
        ] };
        case 'essay:getHighlights': return { highlights: [
          { paragraphIndex: 0, start: 0, end: 6 },
          { paragraphIndex: 0, start: 10, end: 14 }
        ] };
        case 'essay:saveHighlights': return { ok: true };
        case 'essay:saveDraft': return { draftId: 'd1' };
        case 'essay:getDraft': return { draft: { id: 'd1', questionId: 'eq1', draftContent: '示例作答内容', aiFeedback: null, selfAssessmentScore: null, createdAt: Date.now() } };
        case 'essay:evaluate': return { ok: true, markdown: '立意 8/10 结构 7/10', modelUsed: 'mock', error: null };
        case 'question:detail': return {
          question: {
            id: 'eq1', type: 'essay', stem: '请根据材料，谈谈你对"城市更新中的文化传承"的理解，不超过 400 字。',
            options: null, correctAnswer: '参考答案要点', explanation: '评分要点见解析。',
            module: 'shenlun_essay', subModule: '文章写作', difficulty: 4,
            source: '2024 省考', year: 2024, cognitiveLevel: null,
            material: '老城区是一座城市的记忆载体。近年来，许多城市在推进更新的过程中，注重保护历史街区和传统建筑，让城市文脉得以延续。但也有地方过度商业化，使原有生活气息消失。',
            groupId: null, fingerprint: 'ef1', tags: ['城市治理'], createdAt: Date.now(), updatedAt: Date.now()
          },
          records: [],
          notes: []
        };
        case 'ai:getConfig': return { config: { provider: 'openai_compatible', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', hasKey: true } };
        case 'ai:diagnose': return {
          ok: true,
          reportMarkdown: '## 整体评价\\n\\n当前整体正确率约 62%，言语与资料分析较稳，数量关系是主要短板。\\n\\n## 高优先级薄弱\\n\\n1. **数量关系**：正确率 42%、平均用时 95 秒，双重损失，建议优先突破。\\n2. **常识判断**：正确率 50%，属记忆型模块，可用碎片时间过考点。\\n\\n## 未来 7 天建议\\n\\n- 第 1-2 天：数量关系工程问题 + 行程问题各 10 题\\n- 第 3-4 天：资料分析增长率专项 15 题\\n- 第 5 天：错题本轮复习\\n- 第 6-7 天：整套模考一次',
          modelUsed: 'deepseek-chat',
          error: null
        };
        case 'ai:explainQuestion': return {
          ok: true,
          markdown: '### 为什么容易错\\n\\n本题的坑在于「同比」与「环比」的区分，材料给的是同比数据。\\n\\n### 正确思路拆解\\n\\n1. 先定位题干时间词\\n2. 再去材料找对应指标\\n3. 最后套公式计算\\n\\n### 同类题注意点\\n\\n资料分析中凡是出现「同比/环比」，都要先在材料里划出基准期。',
          modelUsed: 'deepseek-chat',
          error: null
        };
        case 'ai:analysisHistory': return { items: [
          { id: 'a1', scope: 'global', outputMarkdown: '## 整体评价\\n\\n当前整体正确率约 62%…', modelUsed: 'deepseek-chat', createdAt: Date.now() - 3600000 },
          { id: 'a2', scope: 'module', outputMarkdown: '### 为什么容易错\\n\\n本题的坑在于同比与环比…', modelUsed: 'deepseek-chat', createdAt: Date.now() - 86400000 }
        ], total: 2, page: 1, pageSize: 10 };
        case 'paper:listSources': return { papers: [
          { source: '2024 年国家公务员录用考试《行测》题（地市级网友回忆版）', year: 2024, questionCount: 130, avgDifficulty: 4.4, moduleCounts: { political_theory: 20, verbal: 40, quantitative: 15, judgment: 40, data_analysis: 15 }, attempts: 1, bestScore: 61, lastSessionId: 's2', lastFinished: true },
          { source: '2023 年国家公务员录用考试《行测》题（副省级网友回忆版）', year: 2023, questionCount: 135, avgDifficulty: 4.4, moduleCounts: { verbal: 40, quantitative: 15, judgment: 40, data_analysis: 20 }, attempts: 0, bestScore: null, lastSessionId: null, lastFinished: false },
          { source: '2022 年山东省公务员录用考试《行测》题', year: 2022, questionCount: 120, avgDifficulty: 4.1, moduleCounts: { verbal: 30, quantitative: 10, judgment: 35, data_analysis: 20 }, attempts: 2, bestScore: 55, lastSessionId: 's1', lastFinished: false }
        ] };
        case 'paper:startSource': return { sessionId: 's9' };
        case 'source:library': return { root: 'C:/题库', available: true, totalPapers: 768, importedPapers: 39, optionalPapers: 729, totalQuestionSlots: 89313, uniqueQuestions: 51427, groups: [{ group: '国考', total: 39, imported: 39 }], regions: ['国考'], papers: [], indexedQuestions: 0, indexBuiltAt: null };
        case 'source:importPapers': return { importedPapers: 0, importedQuestions: 0, skippedPapers: 0, failedPapers: 0, failures: [], message: 'mock' };
        case 'source:audit': return { checked: 0, issues: 0, repaired: 0, unresolved: 0, details: [], message: 'mock' };
        case 'session:startByScope': return { sessionId: 's9' };
        case 'question:list': return { items: [
          { id: 'bq1', type: 'single_choice', stem: '下列词语中，填入横线处最恰当的一项是：城市更新既要留住烟火气，也要____文脉。', module: 'verbal', subModule: '逻辑填空', difficulty: 2, source: '2024 年国家公务员录用考试《行测》题', year: 2024, hasNote: true, favorite: false, wrong: true, createdAt: Date.now() - 86400000 },
          { id: 'bq2', type: 'single_choice', stem: '某市 2024 年第三产业增加值同比增长约：', module: 'data_analysis', subModule: '增长率', difficulty: 3, source: '2024 年国家公务员录用考试《行测》题', year: 2024, hasNote: false, favorite: true, wrong: false, createdAt: Date.now() - 172800000 },
          { id: 'bq3', type: 'multiple_choice', stem: '根据材料，下列推断正确的有：', module: 'judgment', subModule: '逻辑判断', difficulty: 4, source: '2023 年山东省公务员录用考试《行测》题', year: 2023, hasNote: false, favorite: false, wrong: false, createdAt: Date.now() - 259200000 },
          { id: 'bq4', type: 'true_false', stem: '判断：行政行为的公定力意味着行政行为一经作出即被推定为合法。', module: 'common_knowledge', subModule: '法律常识', difficulty: 2, source: '2023 年山东省公务员录用考试《行测》题', year: 2023, hasNote: false, favorite: false, wrong: true, createdAt: Date.now() - 345600000 }
        ], total: 4, page: 1, pageSize: 20 };
        default: return {};
      }
    },
    on: () => () => {}
  };
})();
`;

// playwright-core 已装进项目 devDependencies（见 PITFALLS E8：不要依赖 harness 会话内的绝对路径）
const requireApp = createRequire(join(ROOT, 'package.json'));
const { chromium } = requireApp('playwright-core');

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const page = await context.newPage();
await page.addInitScript(MOCK);
const errors = [];
let currentPage = 'init';
page.on('pageerror', (e) => errors.push(`[${currentPage}] ${e.name}: ${e.message}${e.stack ? `\n${e.stack.split('\n').slice(0, 4).join('\n')}` : ''}`));

const shots = [
  ['home', '#/home', 1600],
  ['papers', '#/papers', 1200],
  ['wrongbook', '#/wrongbook', 1400],
  ['history', '#/history', 1400],
  ['questions', '#/questions', 1400],
  ['analysis', '#/analysis', 1800],
  ['settings', '#/settings', 1400],
  ['catalog', '#/catalog', 1400],
  ['essay', '#/essay/eq1', 1600],
  ['practice-study', '#/practice/s-study', 1600]
];
for (const [name, hash, wait] of shots) {
  currentPage = name;
  await page.goto(`http://127.0.0.1:9123/index.html${hash}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(wait);
  const bodyText = await page.evaluate(() => document.body.innerText.trim());
  if (name === 'home' && (bodyText.length < 50 || bodyText.startsWith('not found'))) {
    console.error(`[ui] 页面未加载（疑似静态服务路径错误）：${bodyText.slice(0, 80)}`);
    process.exit(1);
  }
  await page.screenshot({
    path: join(OUT, `${name}.png`),
    fullPage: name === 'analysis' || name === 'settings'
  });
  console.log(`[ui] ${name} -> ${join(OUT, `${name}.png`)}`);
}
currentPage = 'after-shots';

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

// 知识点整理：重新进入考点目录（避开上一个弹窗遮罩）→ 扫描 → 勾选高置信度
await page.goto('http://127.0.0.1:9123/index.html#/home', { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await page.goto('http://127.0.0.1:9123/index.html#/catalog', { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const scanBtn = page.locator('button:has-text("扫描题库命名")').first();
if ((await scanBtn.count()) > 0) {
  await scanBtn.click();
  await page.waitForTimeout(700);
  const selectHigh = page.locator('button:has-text("选中高置信度")').first();
  if ((await selectHigh.count()) > 0) {
    await selectHigh.click();
    await page.waitForTimeout(300);
  }
  const panel = page.locator('h2:has-text("标准考点体系")').first();
  if ((await panel.count()) > 0) await panel.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(OUT, 'catalog-align.png') });
  console.log(`[ui] catalog-align -> ${join(OUT, 'catalog-align.png')}`);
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

// 核验脚本的 pageerror 必须当作失败（PITFALLS E6：曾把 SyntaxError 当普通日志忽略多轮）
if (errors.length > 0) {
  console.error(`[ui] FAILED — page errors: ${errors.join(' | ')}`);
  process.exit(1);
}
console.log('[ui] ALL PASS（无 pageerror）');
