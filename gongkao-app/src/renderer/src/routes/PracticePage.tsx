/**
 * routes/PracticePage.tsx — 做题界面（提示词 4，粉笔风格核心交互）。
 *
 * 布局：顶部栏（返回 / 标题 / 计时器 / 暂停 / 草稿纸 / 设置 / 交卷）；左侧答题卡侧边栏（单击开启、双击关闭）；
 * 主区白色题目卡（>=80% 宽度）：题号 + 题型标签 + 右侧图标按钮（不确定 / 笔记 / 收藏），
 * 模块首题前展示「模块引导卡」；解析面板默认收起、提交后展开（信息条 + 解析 + 考点 + 来源 + 笔记，无广告）。
 * 键盘：← → 翻题；A/B/C/D 或 1-4 选；Enter 提交当前题；Ctrl+Enter 交卷。
 * 多题模式：同一 groupId 的题组共享材料分屏展示。
 * 背题模式：**已于 schema v14 移除**（见 src/main/db/client.ts:479 的迁移）。
 * 本文件保留的 `const studyMode = false;` 是该功能移除后的正确终态（不再是 session.studyMode），
 * 相关的只读分支已不可达，仅为避免大范围改动而保留；新增代码请勿依赖它们。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  FileText,
  HelpCircle,
  Moon,
  NotebookPen,
  Pause,
  Pencil,
  Play,
  Send,
  Sparkles,
  Star,
  Sun
} from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { confirmDialog } from '@renderer/components/common/confirm';
import { describeTrueFalseAnswer, hasAnswerValue, summarizeStem } from '@shared/text';
import { useSessionStore } from '@renderer/stores/sessionStore';
import type { PerQuestionState } from '@renderer/stores/sessionStore';
import { useSettingsStore } from '@renderer/stores/settingsStore';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { SourceMissingNotice } from '@renderer/components/common/SourceMissingNotice';
import { isMissingSourceAnswer, isMissingSourceExplanation } from '@renderer/lib/sourceContent';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import {
  AUTO_FINISH_MAX_ATTEMPTS,
  AUTO_FINISH_RETRY_DELAY_MS,
  countdownRemainingSeconds,
  shouldAutoFinish,
  withBoundedRetry
} from '@renderer/lib/autoFinish';
import { DraftPad } from '@renderer/components/practice/DraftPad';
import { NoteEditorPopover } from '@renderer/components/practice/NoteEditorPopover';
import { QuestionNoteInline } from '@renderer/components/practice/QuestionNoteInline';
import {
  DEFAULT_SHORTCUT_CONFIG,
  matchShortcut,
  parseShortcutConfig,
  resolveOptionLetter,
  resolveSubmitKeyAction,
  type ShortcutConfig
} from '@renderer/lib/shortcuts';
import { KV_KEY_PRACTICE_SHORTCUTS, KV_KEY_SHOW_QUESTION_NOTES } from '@shared/constants';
import {
  DIFFICULTY_LABELS,
  ERROR_REASON_TAGS,
  EXAM_MODULE_DESCRIPTIONS,
  EXAM_MODULE_LABELS,
  QUESTION_TYPE_LABELS
} from '@shared/constants';
import type {
  ExamModule,
  Question,
  QuestionHistory,
  ScoreDistribution,
  SessionFinishRes,
  SessionScoreResult
} from '@shared/types';

/* ============================== 计时器 ============================== */

function formatClock(totalSeconds: number): string {
  const abs = Math.abs(totalSeconds);
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const core = h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  return totalSeconds < 0 ? `-${core}` : core;
}

function Timer(): JSX.Element {
  const session = useSessionStore((s) => s.session);
  const paused = useSessionStore((s) => s.paused);
  const pausedAtMs = useSessionStore((s) => s.pausedAtMs);
  const pausedTotalMs = useSessionStore((s) => s.pausedTotalMs);
  const reviewMode = useSessionStore((s) => s.reviewMode);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  void tick; // 仅用于驱动重渲染

  if (session === null) return <div className="font-mono text-lg">--:--</div>;
  // 复盘模式：会话已交卷，计时冻结在落库总用时
  if (reviewMode) {
    return (
      <div className="font-mono text-lg text-slate-400" title="该会话已交卷，计时已冻结">
        {formatClock(session.totalTimeSeconds)}
      </div>
    );
  }
  // 暂停期间以暂停时刻为基准（计时停走）；恢复后 pausedTotalMs 已累计暂停时长
  const reference = paused && pausedAtMs !== null ? pausedAtMs : Date.now();
  if (session.durationSeconds === null) {
    const elapsed = Math.max(
      0,
      Math.floor((reference - session.startedAt - pausedTotalMs) / 1000)
    );
    return <div className="font-mono text-lg font-semibold">{formatClock(elapsed)}</div>;
  }
  const remaining = countdownRemainingSeconds({
    startedAt: session.startedAt,
    durationSeconds: session.durationSeconds,
    pausedTotalMs,
    now: reference
  });
  const overtime = remaining < 0;
  return (
    <div
      className={`font-mono text-lg font-semibold ${overtime ? 'text-red-500' : ''}`}
      title={overtime ? '已超时，继续计时' : '倒计时（最低 2 分钟）'}
    >
      {overtime ? `超时 ${formatClock(-remaining)}` : formatClock(remaining)}
    </div>
  );
}

/* ============================== 答题卡 ============================== */

/** 答题卡已答判断必须和交卷确认/结果页一致：只认已经显式提交落库的题。 */
function hasAnswer(per: PerQuestionState | undefined): boolean {
  // 延期判分题清空全部选项后 submitted 仍为 true（为了允许重新选择），
  // 但答题卡必须按「未作答」显示，否则会虚报已答数。
  return per?.submitted === true && hasAnswerValue(per.userAnswer);
}

function AnswerSheet({
  open,
  onClose,
  onJump
}: {
  open: boolean;
  onClose: () => void;
  onJump: (index: number) => void;
}): JSX.Element | null {
  const questions = useSessionStore((s) => s.questions);
  const perQuestion = useSessionStore((s) => s.perQuestion);
  const index = useSessionStore((s) => s.index);
  if (!open) return null;

  // 按模块分组展示
  const groups = new Map<string, Array<{ id: string; globalIndex: number }>>();
  questions.forEach((q, i) => {
    const key = q.module;
    const list = groups.get(key) ?? [];
    list.push({ id: q.id, globalIndex: i });
    groups.set(key, list);
  });

  return (
    <aside className="flex w-64 shrink-0 flex-col overflow-auto border-r border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
      <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2 dark:border-slate-700">
        <span className="text-sm font-semibold">答题卡</span>
        <button type="button" className="btn-ghost px-1 py-0.5 text-xs" onClick={onClose}>
          收起
        </button>
      </div>
      <div className="flex-1 space-y-3 p-3">
        {[...groups.entries()].map(([module, list]) => {
          const answered = list.filter((item) => hasAnswer(perQuestion[item.id])).length;
          return (
            <div key={module}>
              <div className="mb-1 flex items-center justify-between text-xs text-slate-500">
                <span>{EXAM_MODULE_LABELS[module as keyof typeof EXAM_MODULE_LABELS] ?? module}</span>
                <span>
                  {answered}/{list.length}
                </span>
              </div>
              <div className="grid grid-cols-6 gap-1.5">
                {list.map((item) => {
                  const per = perQuestion[item.id];
                  const isCurrent = item.globalIndex === index;
                  const correct = per?.isCorrect === true;
                  const wrong = per?.isCorrect === false;
                  const answeredFlag = hasAnswer(per);
                  const base = `relative flex h-8 w-full items-center justify-center rounded text-xs font-medium ${
                    isCurrent ? 'ring-2 ring-blue-500' : ''
                  }`;
                  const color = wrong
                    ? 'bg-red-500 text-white'
                    : correct
                      ? 'bg-green-500 text-white'
                      : answeredFlag
                        ? 'bg-blue-500 text-white'
                        : 'bg-slate-200 text-slate-600 dark:bg-slate-600 dark:text-slate-200';
                  return (
                    <button
                      key={item.id}
                      type="button"
                      title="单击跳转（双击收起答题卡）"
                      aria-label={`第 ${item.globalIndex + 1} 题，${
                        wrong ? '错误' : correct ? '正确' : answeredFlag ? '已答' : '未答'
                      }${isCurrent ? '，当前题' : ''}${per?.uncertain === true ? '，不确定' : ''}${
                        per?.favorite === true ? '，已收藏' : ''
                      }`}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => onJump(item.globalIndex)}
                      onDoubleClick={onClose}
                      className={`${base} ${color}`}
                    >
                      {item.globalIndex + 1}
                      {per?.uncertain === true && (
                        <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-amber-400" />
                      )}
                      {per?.favorite === true && (
                        <span className="absolute -left-0.5 -top-0.5 text-[8px] leading-none text-amber-500">★</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {/* 图例：颜色状态与标记的含义说明 */}
      <div className="shrink-0 border-t border-slate-200 px-3 py-2 dark:border-slate-700">
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-slate-500">
          <span className="flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-sm bg-slate-300 dark:bg-slate-600" />未答
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-sm bg-blue-500" />已答
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-sm bg-green-500" />答对
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-sm bg-red-500" />答错
          </span>
          <span className="flex items-center gap-1">
            <span className="text-[10px] leading-none text-amber-500">★</span>收藏
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-amber-400" />不确定
          </span>
        </div>
      </div>
    </aside>
  );
}

/* ============================== 解析面板 ============================== */

/** 解析区小节标题：双色调圆点 + 加粗标题（粉笔解析区样式） */
function SectionTitle({ children }: { children: ReactNode }): JSX.Element {
  return (
    <div className="mt-5 flex items-center gap-2 first:mt-0">
      <span className="relative inline-block h-3.5 w-4 shrink-0" aria-hidden="true">
        <span className="absolute left-0 top-0 h-3.5 w-3.5 rounded-full bg-blue-600 dark:bg-blue-400" />
        <span className="absolute right-0 top-0 h-3.5 w-2 rounded-r-full bg-blue-300 dark:bg-blue-500/70" />
      </span>
      <span className="text-base font-semibold text-slate-800 dark:text-slate-100">{children}</span>
    </div>
  );
}

/** 解析信息条单元：值在上（着色）、标签在下 */
function InfoStat({
  value,
  label,
  tone = 'default'
}: {
  value: string;
  label: string;
  tone?: 'green' | 'red' | 'blue' | 'default';
}): JSX.Element {
  const color =
    tone === 'green'
      ? 'text-emerald-600 dark:text-emerald-400'
      : tone === 'red'
        ? 'text-red-500 dark:text-red-400'
        : tone === 'blue'
          ? 'text-[#4775FE] dark:text-blue-300'
          : 'text-slate-800 dark:text-slate-100';
  return (
    <div className="min-w-0 text-center">
      <div className={`truncate text-lg font-semibold ${color}`} title={value}>
        {value}
      </div>
      <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{label}</div>
    </div>
  );
}

function formatSpent(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} 秒`;
  return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

function formatAnswerText(answer: string | readonly string[] | null | undefined, q: Question): string {
  if (answer === null || answer === undefined) return '未作答';
  if (q.type === 'true_false') return describeTrueFalseAnswer(answer, q.options);
  // 先按 typeof 收窄 string（Array.isArray 对 readonly 数组的假分支不会排除数组）
  if (typeof answer === 'string') return answer;
  return answer.join('、');
}

/** 判断题正确答案归一化为「对 / 错」：兼容 对/错、正确/错误、A/B 以及自定义选项文本 */
function normalizeTrueFalseAnswer(
  answer: string | readonly string[] | null | undefined,
  options: Question['options']
): '对' | '错' | null {
  if (answer === null || answer === undefined) return null;
  const raw = (Array.isArray(answer) ? (answer[0] ?? '') : answer).trim();
  const lower = raw.toLowerCase();
  if (['对', '正确', 'true', 't', '√', '是', 'y', 'yes'].includes(lower)) return '对';
  if (['错', '错误', 'false', 'f', '×', '否', 'n', 'no'].includes(lower)) return '错';
  // 字母答案必须先经选项文本解析（选项可能是 A=错误 / B=正确），再退回通行约定 A=对 / B=错
  const upper = raw.toUpperCase();
  if (/^[A-H]$/.test(upper)) {
    const optionText = (options?.[upper] ?? '').trim().toLowerCase();
    if (['对', '正确', 'true', 't', '√', '是', 'y', 'yes'].includes(optionText)) return '对';
    if (['错', '错误', 'false', 'f', '×', '否', 'n', 'no'].includes(optionText)) return '错';
    if (upper === 'A') return '对';
    if (upper === 'B') return '错';
  }
  return null;
}

function ExplanationPanel({
  onOpenNote,
  showNotes = true
}: {
  onOpenNote: () => void;
  showNotes?: boolean;
}): JSX.Element | null {
  const questions = useSessionStore((s) => s.questions);
  const perQuestion = useSessionStore((s) => s.perQuestion);
  const index = useSessionStore((s) => s.index);
  const setErrorReason = useSessionStore((s) => s.setErrorReason);
  // 背题模式已于 schema v14 移除（见 client.ts:479）；恒 false 是正确终态，勿改回读 session.studyMode。
  const studyMode = false;
  const reviewMode = useSessionStore((s) => s.reviewMode);

  const q = questions[index];
  const per = q !== undefined ? perQuestion[q.id] : undefined;

  // 题目历史作答统计（对标粉笔解析页正确率；单机版展示个人历史对比）
  const [history, setHistory] = useState<QuestionHistory | null>(null);
  // 解析区可收起：收起后只保留信息条，把可视高度让给题目区（粉笔连续滚动风格）
  const [collapsed, setCollapsed] = useState(false);
  // 背题模式默认收起完整解析：正确答案仍由选项高亮 + 信息条直接揭示，
  // 完整解析按需展开。否则解析面板常驻 52vh，会把题目区压到只剩一条缝。
  useEffect(() => {
    if (studyMode) setCollapsed(true);
  }, [studyMode]);
  // AI 错题讲解（ai:explainQuestion）
  const [aiExplain, setAiExplain] = useState<string | null>(null);
  const [aiModel, setAiModel] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const aiSeqRef = useRef(0);
  const qid = q?.id;

  /** 调用 AI 生成错题讲解；切换题目时清空（避免串到别的题） */
  const generateAiExplain = useCallback(async (): Promise<void> => {
    if (q === undefined) return;
    const seq = ++aiSeqRef.current;
    setAiBusy(true);
    setAiMessage(null);
    try {
      const res = await invoke('ai:explainQuestion', {
        questionId: q.id,
        sessionId: useSessionStore.getState().session?.id,
        userAnswer: per?.userAnswer ?? null,
        isCorrect: per?.isCorrect ?? null
      });
      // 请求期间切题：旧题的讲解不能写到新题上
      if (seq !== aiSeqRef.current) return;
      if (res.ok) {
        setAiExplain(res.markdown);
        setAiModel(res.modelUsed);
      } else {
        setAiMessage(res.error ?? 'AI 讲解失败（未配置模型或服务不可用）');
      }
    } catch (e) {
      if (seq === aiSeqRef.current) {
        setAiMessage(`AI 讲解失败：${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      if (seq === aiSeqRef.current) setAiBusy(false);
    }
  }, [q, per]);

  // 切题时清空上一题的 AI 讲解（避免内容与当前题不符）
  useEffect(() => {
    aiSeqRef.current += 1;
    setAiExplain(null);
    setAiModel('');
    setAiMessage(null);
    setAiBusy(false);
  }, [qid]);
  useEffect(() => {
    if (qid === undefined) {
      setHistory(null);
      return;
    }
    let cancelled = false;
    invoke('question:history', { id: qid })
      .then((res) => {
        if (!cancelled) setHistory(res);
      })
      .catch(() => {
        if (!cancelled) setHistory(null);
      });
    return () => {
      cancelled = true;
    };
  }, [qid, per?.submitted]);

  // 背题模式：即使没有提交记录，也默认展示正确答案与完整解析（只读，不产生作答）。
  // 复盘模式同样对「未作答」的题展示标准答案与解析，否则交卷后无法逐题回看整卷。
  // 真题卷答题阶段（deferred）：只显示已选答案，不泄露对错/解析，交卷后再展示。
  if (
    q === undefined ||
    ((per === undefined || !per.submitted) && !studyMode && !reviewMode) ||
    (per?.deferred === true && !studyMode && !reviewMode)
  ) {
    return null;
  }

  const correctAnswer = per?.correctAnswer ?? q.correctAnswer;
  const missingSourceAnswer = isMissingSourceAnswer(correctAnswer);
  const correctText = formatAnswerText(correctAnswer, q);
  const userText = formatAnswerText(per?.userAnswer ?? null, q);
  const objectiveType =
    q.type === 'single_choice' ||
    q.type === 'multiple_choice' ||
    q.type === 'true_false' ||
    q.type === 'fill_blank';
  // 客观题有判分（isCorrect 非空）；主观题/申论不判分；背题/复盘按题型展示历史正确率
  const isObjective =
    per?.isCorrect !== null && per?.isCorrect !== undefined ? true : objectiveType;
  const attempts = history?.attempts ?? 0;
  const historyText =
    attempts === 0
      ? '首次作答'
      : isObjective
        ? `${Math.round(((history?.correct ?? 0) / attempts) * 100)}%`
        : `${attempts} 次`;
  const tags = q.tags;

  return (
    <div className="flex min-h-0 max-h-[46%] shrink-0 flex-col overflow-hidden border-t border-slate-200 dark:border-slate-700">
      {/* 信息条：正确答案 / 你的答案 / 历史正确率 / 本题用时 / 难度（对标粉笔解析信息条） */}
      <div className="flex shrink-0 items-center gap-3 bg-slate-50 px-6 py-3 dark:bg-slate-800/60">
        <div className="min-w-0 flex-1">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <InfoStat
            value={missingSourceAnswer ? '源数据缺失' : correctText}
            label="正确答案"
            tone={missingSourceAnswer ? 'default' : studyMode || isObjective ? 'green' : 'default'}
          />
          {studyMode ? (
            <InfoStat value="背题" label="模式（不记录作答）" tone="blue" />
          ) : (
            <InfoStat
              value={isObjective ? userText : userText === '未作答' ? '未作答' : '已作答'}
              label={isObjective ? '你的答案' : '主观题'}
              tone={per?.isCorrect === true ? 'green' : per?.isCorrect === false ? 'red' : 'default'}
            />
          )}
          <InfoStat value={historyText} label={isObjective ? '历史正确率' : '历史作答'} />
          {!studyMode && (
            <InfoStat value={formatSpent(per?.timeSpentSeconds ?? 0)} label="本题用时" tone="blue" />
          )}
          <InfoStat value={DIFFICULTY_LABELS[q.difficulty] ?? '—'} label="难度" />
          {history !== null &&
            history.topWrong !== null &&
            history.topWrongCount > 0 &&
            q.options !== null && (
              <InfoStat
                value={history.topWrong}
                label={`易错项（${history.topWrongCount} 次）`}
                tone="red"
              />
            )}
          </div>
        </div>
        <button
          type="button"
          className="shrink-0 self-start rounded-md border border-slate-300 px-2.5 py-1 text-xs text-slate-500 transition-colors hover:border-blue-400 hover:text-blue-600 dark:border-slate-600 dark:text-slate-400 dark:hover:border-blue-500 dark:hover:text-blue-300"
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? '展开解析' : '收起解析'}
        </button>
      </div>
      {!collapsed && (
        <div className="min-h-0 flex-1 overflow-auto px-6 py-4">
          {missingSourceAnswer && <SourceMissingNotice kind="answer" />}
          <SectionTitle>解析</SectionTitle>
          {isMissingSourceExplanation(q.explanation) ? (
            <SourceMissingNotice kind="explanation" />
          ) : q.explanation !== '' ? (
            <MarkdownView content={q.explanation} className="mt-2 text-[15px]" />
          ) : (
            <p className="mt-2 text-sm text-slate-400">本题暂无解析。</p>
          )}

          {(q.subModule !== '' || tags.length > 0) && (
            <>
              <SectionTitle>考点</SectionTitle>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {q.subModule !== '' && (
                  <span className="rounded-full bg-blue-600 px-4 py-1.5 text-sm text-white dark:bg-blue-500">
                    {q.subModule}
                  </span>
                )}
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full border border-blue-200 bg-blue-50 px-3 py-1 text-xs text-blue-700 dark:border-blue-800 dark:bg-blue-900/40 dark:text-blue-300"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </>
          )}

          {q.source !== '' && (
            <>
              <SectionTitle>来源</SectionTitle>
              <p className="mt-2 text-[15px] text-slate-700 dark:text-slate-300">
                {q.source}
                {q.year !== null ? ` · ${q.year} 年` : ''}
              </p>
            </>
          )}

          {showNotes && (
            <>
              <QuestionNoteInline questionId={q.id} className="mt-4" />
              <button
                type="button"
                className="mt-2 text-[11px] text-slate-400 underline-offset-2 hover:text-[#4775FE] hover:underline"
                onClick={onOpenNote}
              >
                打开大编辑窗
              </button>
            </>
          )}

          {/* AI 错题讲解：解析面板内直达（此前 ai:explainQuestion 通道完全没被界面调用，功能空转） */}
          <SectionTitle>AI 讲解</SectionTitle>
          <div className="mt-2">
            {aiExplain === null && !aiBusy && (
              <button
                type="button"
                className="w-full rounded-lg border border-dashed border-blue-300 bg-blue-50/40 px-4 py-3 text-left text-sm text-blue-600 transition-colors hover:border-blue-400 hover:bg-blue-50 dark:border-blue-700 dark:bg-blue-900/20 dark:text-blue-300 dark:hover:bg-blue-900/30"
                onClick={() => void generateAiExplain()}
              >
                <Sparkles size={14} className="mr-1.5 inline" />
                生成 AI 讲解（为什么易错 + 正确思路拆解 + 同类题注意点）
              </button>
            )}
            {aiBusy && (
              <p className="px-1 py-2 text-sm text-slate-400">AI 正在生成讲解…（最长 30 秒）</p>
            )}
            {aiExplain !== null && (
              <div className="rounded-lg border border-blue-100 bg-blue-50/30 p-3 dark:border-blue-900/50 dark:bg-blue-900/10">
                <div className="mb-1.5 flex items-center justify-between text-xs text-slate-400">
                  <span>模型：{aiModel !== '' ? aiModel : '—'}</span>
                  <button
                    type="button"
                    className="text-blue-600 hover:underline dark:text-blue-400"
                    onClick={() => void generateAiExplain()}
                  >
                    重新生成
                  </button>
                </div>
                <MarkdownView content={aiExplain} className="text-[15px]" />
              </div>
            )}
            {aiMessage !== null && (
              <p className="mt-1.5 px-1 text-xs text-amber-600 dark:text-amber-400">{aiMessage}</p>
            )}
          </div>

          {/* 错因标记：答错可选全部标签；答对只能标「蒙对」；交卷复盘也允许补标 */}
          {!studyMode && per?.submitted === true && per.isCorrect !== null && (
            <>
              <SectionTitle>错因标记</SectionTitle>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {ERROR_REASON_TAGS.filter((tag) =>
                  per.isCorrect === true ? tag === '蒙对' : true
                ).map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className={`chip ${
                      per?.errorReasonTag === tag
                        ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/40'
                        : 'border-slate-300 text-slate-500 dark:border-slate-600'
                    }`}
                    onClick={() => void setErrorReason(tag)}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/* ============================== 题目卡片 ============================== */

/** 题头右侧图标按钮（圆角方块，粉笔题头样式） */
function IconAction({
  active = false,
  disabled = false,
  title,
  onClick,
  children
}: {
  active?: boolean;
  disabled?: boolean;
  title: string;
  onClick: () => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border bg-white transition-colors dark:bg-slate-800 ${
        active
          ? 'border-amber-300 text-amber-500 dark:border-amber-500/60'
          : 'border-slate-200/80 text-slate-500 hover:border-blue-300 hover:text-blue-600 dark:border-slate-600 dark:text-slate-300 dark:hover:border-blue-500 dark:hover:text-blue-300'
      } ${disabled ? 'cursor-not-allowed opacity-40' : ''}`}
    >
      {children}
    </button>
  );
}

/** 模块引导卡：每个模块首题前展示（模块名 + 题量 + 作答说明，对标粉笔真题卷模块说明卡） */
function ModuleIntroCard({ module, count }: { module: ExamModule; count: number }): JSX.Element | null {
  const desc = EXAM_MODULE_DESCRIPTIONS[module];
  if (desc === undefined) return null;
  return (
    <div className="relative mb-5 overflow-hidden rounded-lg bg-gradient-to-r from-[#EEF4FF] via-[#F5F8FF] to-white px-6 py-5 dark:from-slate-800 dark:via-slate-800 dark:to-slate-800">
      <svg
        className="pointer-events-none absolute -right-2 top-1/2 h-20 w-56 -translate-y-1/2 text-blue-200/70 dark:text-blue-500/20"
        viewBox="0 0 224 80"
        fill="none"
        aria-hidden="true"
      >
        <path d="M6 60 C56 10, 118 78, 218 14" stroke="currentColor" strokeWidth="12" strokeLinecap="round" />
      </svg>
      <div className="relative text-base font-semibold text-slate-800 dark:text-slate-100">
        {EXAM_MODULE_LABELS[module]}
        <span className="ml-1 text-sm font-normal text-slate-500 dark:text-slate-400">（{count} 题）</span>
      </div>
      <div className="relative mt-1.5 text-sm leading-relaxed text-slate-500 dark:text-slate-400">{desc}</div>
    </div>
  );
}

function QuestionCard({
  q,
  active = true,
  positionLabel,
  inline = false,
  intro = null,
  material = null,
  onOpenNote,
  readonly = false
}: {
  q: Question;
  /** 是否为当前操作题：题组视图中的非当前题隐藏不确定/收藏按钮（它们只作用于当前题） */
  active?: boolean;
  /** 覆盖默认「N.」的位置文案（题组视图显示组内序号） */
  positionLabel?: string;
  /** 题组视图内嵌模式：卡片自然高度，由外层容器统一滚动 */
  inline?: boolean;
  /** 模块首题时展示的引导卡信息 */
  intro?: { module: ExamModule; count: number } | null;
  /** 单题模式下内联展示的共享材料（多题分屏由外层材料面板负责，传 null 避免重复） */
  material?: string | null;
  /** 打开当前题笔记（不传则不显示笔记按钮） */
  onOpenNote?: () => void;
  /** 复盘模式：会话已交卷，禁用一切作答交互，仅可浏览题目与解析 */
  readonly?: boolean;
}): JSX.Element {
  const perQuestion = useSessionStore((s) => s.perQuestion);
  const selectOption = useSessionStore((s) => s.selectOption);
  const toggleMultiOption = useSessionStore((s) => s.toggleMultiOption);
  const setTextAnswer = useSessionStore((s) => s.setTextAnswer);
  const submitCurrent = useSessionStore((s) => s.submitCurrent);
  const uncertain = useSessionStore((s) => {
    const cur = s.questions[s.index];
    return cur !== undefined ? (s.perQuestion[cur.id]?.uncertain ?? false) : false;
  });
  const favorite = useSessionStore((s) => {
    const cur = s.questions[s.index];
    return cur !== undefined ? (s.perQuestion[cur.id]?.favorite ?? false) : false;
  });
  const toggleUncertain = useSessionStore((s) => s.toggleUncertain);
  const toggleFavorite = useSessionStore((s) => s.toggleFavorite);
  const index = useSessionStore((s) => s.index);
  const navigate = useNavigate();
  // 背题模式已于 schema v14 移除（见 client.ts:479）；恒 false 是正确终态，勿改回读 session.studyMode。
  const studyMode = false;

  const per = perQuestion[q.id];
  const submitted = per?.submitted ?? false;
  const deferred = per?.deferred === true;
  // 背题/复盘模式：即使没有提交记录，也直接揭示正确答案与完整解析（只读，不产生作答）
  // 真题卷延期判分：在交卷前只显示自己选了什么，不揭示正确项。
  const reveal = (submitted && !deferred) || studyMode || readonly;
  const selected = per?.userAnswer;
  const correctAnswer = per?.correctAnswer ?? q.correctAnswer;
  // 已提交、复盘或背题模式下，作答交互全部锁定（背题模式另有 store 层硬防线）。
  // 题组视图中非当前题的控件也必须锁定：store 的 selectOption/submitCurrent 只作用于
  // 当前题，若允许点第 2 题，实际改动的却是第 1 题。
  const locked = (submitted && !deferred) || readonly || studyMode || !active;
  // 已提交/复盘/背题时都直接揭示正确项（之前只有背题模式高亮判断题的正确「对/错」）
  const trueFalseCorrect = reveal ? normalizeTrueFalseAnswer(correctAnswer, q.options) : null;

  const optionLetters = q.options !== null ? Object.keys(q.options) : [];

  return (
    <div className={inline ? 'flex flex-col' : 'flex min-h-0 flex-1 flex-col'}>
      {/* 题头：题号 + 题型标签 + 模块/难度 + 右侧图标按钮 */}
      <div className="flex shrink-0 items-center gap-3 px-6 pt-5">
        <span className="shrink-0 text-[15px] leading-none text-slate-900 dark:text-slate-100">
          {positionLabel ?? `${index + 1}.`}
        </span>
        <span className="rounded bg-[rgba(60,124,252,0.08)] px-2.5 py-1 text-xs leading-none text-[#4775FE] dark:bg-blue-500/20 dark:text-blue-300">
          {QUESTION_TYPE_LABELS[q.type]}
        </span>
        <span className="truncate text-xs text-slate-400">
          {EXAM_MODULE_LABELS[q.module]} · {DIFFICULTY_LABELS[q.difficulty] ?? ''}
        </span>
        {active && (
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <IconAction active={uncertain} disabled={readonly || studyMode} title="不确定标记（?）" onClick={() => void toggleUncertain()}>
              <HelpCircle size={16} />
            </IconAction>
            {onOpenNote !== undefined && (
              <IconAction title="笔记" onClick={onOpenNote}>
                <NotebookPen size={16} />
              </IconAction>
            )}
            <IconAction active={favorite} disabled={readonly || studyMode} title="收藏（星标）" onClick={() => void toggleFavorite()}>
              <Star size={16} className={favorite ? 'fill-amber-400' : ''} />
            </IconAction>
          </div>
        )}
      </div>

      <div className={inline ? 'px-6 pb-6 pt-3' : 'min-h-0 flex-1 overflow-auto px-6 pb-6 pt-3'}>
        {intro !== null && <ModuleIntroCard module={intro.module} count={intro.count} />}
        {material !== null && material.trim() !== '' && (
          <div className="mb-5 rounded-lg border border-amber-100 bg-amber-50/70 px-5 py-4 dark:border-slate-700 dark:bg-slate-800/60">
            <div className="mb-1 text-xs font-semibold text-slate-400">材料</div>
            <MarkdownView content={material} className="material-highlight text-sm" />
          </div>
        )}
        <div className="text-base leading-[1.9] text-slate-900 dark:text-slate-100">
          <MarkdownView content={q.stem} />
        </div>

        {(q.type === 'single_choice' || q.type === 'multiple_choice') && q.options !== null && (
          <ul className="mt-4 space-y-1">
            {optionLetters.map((letter) => {
              const text = q.options?.[letter] ?? '';
              const isSelected =
                !studyMode && (Array.isArray(selected) ? selected.includes(letter) : selected === letter);
              const isCorrect = Array.isArray(correctAnswer)
                ? correctAnswer.includes(letter)
                : correctAnswer === letter;
              const isWrongPicked =
                !studyMode && !deferred && submitted && isSelected && per?.isCorrect === false;
              const showCorrect = reveal && isCorrect;
              // 字母徽标：默认浅边圆圈；选中填充蓝；提交后正确项绿边、错选项填充红（粉笔样式）
              const badge = isWrongPicked
                ? 'border-red-500 bg-red-500 text-white'
                : showCorrect
                  ? 'border-emerald-500 bg-emerald-50 text-emerald-600 dark:bg-emerald-900/40 dark:text-emerald-300'
                  : isSelected
                    ? 'border-[#4775FE] bg-[#4775FE] text-white'
                    : 'border-[#E9EEF7] bg-white text-slate-500 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300';
              const row = isWrongPicked
                ? 'bg-red-50/70 dark:bg-red-900/25'
                : showCorrect
                  ? 'bg-emerald-50/70 dark:bg-emerald-900/25'
                  : isSelected
                    ? 'bg-blue-50/70 dark:bg-blue-900/30'
                    : studyMode
                      ? 'cursor-default'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-700/40';
              return (
                <li key={letter}>
                  <button
                    type="button"
                    data-question-option={letter}
                    disabled={locked}
                    aria-disabled={locked}
                    aria-pressed={isSelected}
                    title={studyMode ? '背题模式：直接展示答案，不记录作答' : undefined}
                    onClick={() => {
                      if (q.type === 'single_choice') {
                        selectOption(letter);
                        // 粉笔式：单选选择即提交
                        void submitCurrent();
                      } else {
                        toggleMultiOption(letter);
                      }
                    }}
                    className={`flex w-full items-start rounded-lg px-2.5 py-2 text-left transition-colors ${row}`}
                  >
                    <span
                      className={`mt-[1px] flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-base transition-colors ${badge}`}
                    >
                      {letter}
                    </span>
                    <span className="option-text ml-3.5 min-w-0 flex-1 text-base leading-[1.9] text-slate-900 dark:text-slate-100">
                      <MarkdownView content={text} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {(q.type === 'fill_blank' || q.type === 'subjective' || q.type === 'essay') && (
          <textarea
            className="input mt-4 min-h-[140px] w-full"
            placeholder={
              q.type === 'fill_blank'
                ? '填空（多空用 | 分隔）'
                : q.type === 'essay'
                  ? '申论作答（可直接在此作答；需要材料标注 / 版本快照 / AI 评估请点下方「前往申论作答页」）'
                  : '作答区'
            }
            value={typeof selected === 'string' ? selected : ''}
            disabled={locked}
            maxLength={5000}
            onChange={(e) => setTextAnswer(e.target.value)}
          />
        )}

        {q.type === 'essay' && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-outline"
              onClick={() => navigate(`/essay/${q.id}`)}
            >
              前往申论作答页（材料标注 / 版本快照 / AI 评估）
            </button>
            <span className="text-xs text-slate-400">
              当前作答已本地保存；申论页提供材料高亮、草稿版本对比与 AI 四维评估。
            </span>
          </div>
        )}

        {(q.type === 'fill_blank' || q.type === 'subjective' || q.type === 'essay') && studyMode && (
          <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-sm dark:border-emerald-800/60 dark:bg-emerald-900/20">
            <span className="font-medium text-emerald-700 dark:text-emerald-300">参考答案：</span>
            <span className="text-slate-700 dark:text-slate-200">{formatAnswerText(correctAnswer, q)}</span>
          </div>
        )}

        {(q.type === 'fill_blank' || q.type === 'subjective' || q.type === 'essay') && !locked && (
          <div className="mt-4">
            <button type="button" className="btn-primary" onClick={() => void submitCurrent()}>
              {q.type === 'fill_blank' ? '提交答案' : '保存作答'}
            </button>
            <span className="ml-3 text-xs text-slate-400">
              {q.type === 'fill_blank' ? '或点击空白处后按 Enter 提交' : '作答内容本地保存，不计对错'}
            </span>
          </div>
        )}

        {q.type === 'true_false' && (
          <div className="mt-4 flex gap-3">
            {['对', '错'].map((opt) => (
              <button
                key={opt}
                type="button"
                disabled={locked}
                aria-disabled={locked}
                aria-pressed={selected === opt}
                title={studyMode ? '背题模式：直接展示答案，不记录作答' : undefined}
                onClick={() => {
                  selectOption(opt);
                  void submitCurrent();
                }}
                className={`flex items-center gap-2 rounded-lg border px-5 py-2 text-base transition-colors disabled:opacity-80 ${
                  reveal && trueFalseCorrect === opt
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-300'
                    : selected === opt
                      ? per?.isCorrect === false
                        ? 'border-red-500 bg-red-50 text-red-500 dark:bg-red-900/30'
                        : 'border-[#4775FE] bg-blue-50 text-[#4775FE] dark:bg-blue-900/30'
                      : 'border-[#E9EEF7] bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200'
                }`}
              >
                <span className="font-semibold">{opt}</span>
              </button>
            ))}
          </div>
        )}

        {q.type === 'multiple_choice' && !locked && (
          <div className="mt-4">
            <button type="button" className="btn-primary" onClick={() => void submitCurrent()}>
              确认答案（Enter）
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ============================== 结果页 ============================== */

/** 历史得分分布直方图（10 个十分档，蓝柱标记本次成绩所在区间） */
function ScoreDistributionCard({ dist }: { dist: ScoreDistribution }): JSX.Element {
  const max = Math.max(1, ...dist.buckets.map((b) => b.count));
  const currentBucket = dist.current === null ? null : Math.min(9, Math.floor(dist.current / 10));
  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">历史得分分布</h2>
        <div className="text-xs text-slate-500">
          共 {dist.total} 场 · 平均 <span className="font-medium text-slate-700 dark:text-slate-200">{dist.average ?? '—'}</span> ·
          最高 <span className="font-medium text-slate-700 dark:text-slate-200">{dist.best ?? '—'}</span>
        </div>
      </div>
      <div className="mt-4 flex h-28 items-end gap-1.5">
        {dist.buckets.map((b, i) => {
          const isCurrent = i === currentBucket;
          const h = Math.round((b.count / max) * 88);
          return (
            <div key={b.from} className="flex flex-1 flex-col items-center justify-end gap-1">
              <span className="text-[10px] leading-none text-slate-500">{b.count > 0 ? b.count : ''}</span>
              <div
                className={`w-full rounded-t ${isCurrent ? 'bg-[#4775FE]' : 'bg-blue-200 dark:bg-slate-600'}`}
                style={{ height: `${b.count > 0 ? Math.max(3, h) : 2}px` }}
                title={`${b.from}–${b.from + 9} 分：${b.count} 场`}
              />
              <span className={`text-[10px] leading-none ${isCurrent ? 'font-semibold text-[#4775FE]' : 'text-slate-400'}`}>
                {b.from}
              </span>
            </div>
          );
        })}
      </div>
      <div className="mt-2 text-xs text-slate-500">
        {dist.current !== null ? (
          <>
            本次得分 <span className="font-semibold text-[#4775FE] dark:text-blue-300">{dist.current}</span>
            ，位于 {currentBucket !== null ? currentBucket * 10 : 0}–{(currentBucket ?? 0) * 10 + 10} 分区间（蓝柱）
          </>
        ) : (
          '完成更多练习后，这里会显示你的得分分布'
        )}
        <span className="ml-2 text-slate-400">得分口径 = 已答正确率 × 100</span>
      </div>
    </div>
  );
}

function ResultView({
  onExit,
  onAnalysis,
  onOpenWrong,
  onReviewAll,
  autoSubmitted
}: {
  onExit: () => void;
  onAnalysis: () => void;
  onOpenWrong: (questionId: string) => void;
  onReviewAll: () => void;
  autoSubmitted: boolean;
}): JSX.Element {
  const session = useSessionStore((s) => s.session);
  const finished = useSessionStore((s) => s.finished);
  const questions = useSessionStore((s) => s.questions);
  const perQuestion = useSessionStore((s) => s.perQuestion);
  // 个人历史得分分布（对标粉笔报告页得分分布图；单机版只有自己的数据）
  const [dist, setDist] = useState<ScoreDistribution | null>(null);
  const [scoreDetail, setScoreDetail] = useState<SessionScoreResult | null>(null);
  const sessionId = session?.id;

  useEffect(() => {
    if (sessionId === undefined) return;
    let cancelled = false;
    invoke('analytics:scoreDistribution', { sessionId })
      .then((res) => {
        if (!cancelled) setDist(res);
      })
      .catch(() => {
        if (!cancelled) setDist(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    if (sessionId === undefined) return;
    let cancelled = false;
    invoke('analytics:sessionScore', { sessionId })
      .then((res) => {
        if (!cancelled) setScoreDetail(res);
      })
      .catch(() => {
        if (!cancelled) setScoreDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // 模块表现：答对 / 已答 / 总题数（hook 必须在提前 return 之前调用）
  const byModule = useMemo(() => {
    const map = new Map<ExamModule, { total: number; answered: number; correct: number }>();
    questions.forEach((q) => {
      const m = map.get(q.module) ?? { total: 0, answered: 0, correct: 0 };
      m.total += 1;
      const per = perQuestion[q.id];
      if (per?.submitted === true && per.isCorrect !== null) {
        m.answered += 1;
        if (per.isCorrect === true) m.correct += 1;
      }
      map.set(q.module, m);
    });
    return map;
  }, [questions, perQuestion]);

  // 错题清单：只列本次已提交且判错的题，点击可回到该题查看解析
  const wrongItems = useMemo(
    () =>
      questions.filter(
        (q) => perQuestion[q.id]?.submitted === true && perQuestion[q.id]?.isCorrect === false
      ),
    [questions, perQuestion]
  );

  if (session === null || finished === null) return <div className="p-8">加载中…</div>;

  const total = finished.totalQuestions;
  const answered = finished.answeredCount;
  const correct = finished.correctCount;
  // 主观题（申论）有作答但无客观判分：得分/正确率分母必须只算 isCorrect 非空的题，
  // 否则纯主观场次会显示 0 分，且「答错」会把手写题算成错题。
  const judged = questions.filter(
    (q) => perQuestion[q.id]?.submitted === true && perQuestion[q.id]?.isCorrect !== null
  ).length;
  const wrong = Math.max(0, judged - correct);
  const unanswered = Math.max(0, total - answered);
  const fallbackScore = judged > 0 ? Math.round((correct / judged) * 100) : null;
  const score = scoreDetail?.percent ?? fallbackScore;
  const scoreCaption =
    scoreDetail === null
      ? '成绩（按客观题正确率折算）'
      : scoreDetail.method === 'paper_chapters'
        ? '成绩（按试卷章节预设分值逐题分摊，100 分制）'
        : scoreDetail.method === 'declared_points'
          ? '成绩（按题干声明分值折算 100 分制）'
          : scoreDetail.method === 'shenlun_fixed'
            ? '成绩（申论固定 5 题结构：10 / 中间按字数 / 35，合计 100 分）'
            : scoreDetail.method === 'mixed'
              ? '成绩（混合计分口径，折算 100 分制）'
              : '成绩（按模块权重折算 100 分制）';
  const accuracy = judged > 0 ? Math.round((correct / judged) * 100) : null;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 p-6">
      {autoSubmitted && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-700 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
          考试时间到，已自动交卷并生成成绩报告。
        </div>
      )}
      {/* 得分数据卡（对标粉笔练习报告首屏） */}
      <div className="relative overflow-hidden rounded-xl bg-gradient-to-r from-[#EEF4FF] via-[#F5F8FF] to-white p-6 dark:from-slate-800 dark:via-slate-800 dark:to-slate-800">
        <h1 className="truncate pr-4 text-base font-semibold text-slate-800 dark:text-slate-100">{session.title}</h1>
        <div className="mt-5 flex flex-wrap items-end gap-x-12 gap-y-4">
          <div>
            <div className="text-5xl font-bold leading-none text-[#4775FE] dark:text-blue-300">
              {score ?? '—'}
              {score !== null && (
                <span className="ml-1 text-xl font-medium text-slate-400">/100</span>
              )}
            </div>
            <div className="mt-2 text-sm text-slate-500 dark:text-slate-400">
              {score === null
                ? scoreDetail !== null &&
                  scoreDetail.gradedQuestions === 0 &&
                  scoreDetail.answeredQuestions > 0
                  ? '已作答但尚未判分（延期判分场次交卷后统一判分）'
                  : '本次没有客观判分题（主观作答不计分）'
                : scoreCaption}
            </div>
            {scoreDetail?.method === 'shenlun_fixed' && (
              <div className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                申论固定 5 题结构：第 1 题 10 分、第 5 题 35 分，中间三题按字数 10-15 / 15-20 / 20-25 分，总分 100；主观题不自动判分。
              </div>
            )}
            {scoreDetail !== null && (
              <div className="mt-2 space-y-1 text-xs text-slate-500 dark:text-slate-400">
                <div>
                  {scoreDetail.method === 'module_weights' ? '本次权重得分' : '折算卷面得分'}{' '}
                  {scoreDetail.rawEarned} / {scoreDetail.rawMax} 分
                  {scoreDetail.rawTotal !== scoreDetail.rawMax
                    ? `（原始合计 ${scoreDetail.rawTotal} 分，按比例折算 100 分制）`
                    : ''}{' '}
                  · {scoreDetail.explanation}
                </div>
                {scoreDetail.subjectiveQuestions > 0 && (
                  <div>
                    含主观题 {scoreDetail.subjectiveQuestions} 道：百分制只统计客观题，主观题需自评/批改
                  </div>
                )}
              </div>
            )}
          </div>
          <div>
            <div className="text-3xl font-semibold leading-none text-slate-800 dark:text-slate-100">
              {formatClock(finished.totalTimeSeconds)}
            </div>
            <div className="mt-2 text-sm text-slate-500 dark:text-slate-400">总用时（主进程校准）</div>
          </div>
        </div>
        <div className="mt-6 grid grid-cols-4 gap-3">
          {(
            [
              ['总题数', String(total), 'text-slate-700 dark:text-slate-200'],
              ['答对', String(correct), 'text-emerald-600 dark:text-emerald-400'],
              ['答错', String(wrong), 'text-red-500 dark:text-red-400'],
              ['未答', String(unanswered), 'text-slate-700 dark:text-slate-200']
            ] as const
          ).map(([label, value, color]) => (
            <div key={label} className="rounded-lg bg-white/80 px-4 py-3 dark:bg-slate-700/60">
              <div className={`text-2xl font-semibold ${color}`}>{value}</div>
              <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">{label}</div>
            </div>
          ))}
        </div>
        <div className="mt-3 text-xs text-slate-500 dark:text-slate-400">
          {accuracy === null
            ? `本次无客观判分题（已作答 ${answered} 题）`
            : `已答正确率 ${accuracy}%（${correct} / ${judged}）`}
        </div>
        {scoreDetail !== null && scoreDetail.modules.length > 0 && (
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {scoreDetail.modules.map((module) => (
              <div
                key={module.module}
                className="flex items-center justify-between rounded-lg bg-white/70 px-3 py-2 text-xs dark:bg-slate-700/50"
              >
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {EXAM_MODULE_LABELS[module.module]}
                </span>
                <span className="text-slate-500 dark:text-slate-400">
                  {module.earnedScore} / {module.maxScore} 分 · 对 {module.correct}/{module.total}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {byModule.size > 0 && (
        <div className="card p-5">
          <h2 className="font-semibold">模块表现</h2>
          <div className="mt-3 space-y-2">
            {[...byModule.entries()].map(([module, m]) => {
              const rate = m.answered > 0 ? m.correct / m.answered : 0;
              return (
                <div key={module} className="flex items-center gap-3 text-sm">
                  <span className="w-32 shrink-0 truncate text-slate-600 dark:text-slate-300">
                    {EXAM_MODULE_LABELS[module]}
                  </span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
                    <div
                      className={`h-full rounded-full ${rate >= 0.75 ? 'bg-emerald-500' : rate >= 0.6 ? 'bg-amber-400' : m.answered > 0 ? 'bg-red-400' : 'bg-slate-300'}`}
                      style={{ width: `${Math.round(rate * 100)}%` }}
                    />
                  </div>
                    <span className="w-40 shrink-0 text-right text-xs text-slate-500">
                    {m.answered > 0 ? `${Math.round(rate * 100)}%` : '—'}
                    <span className="ml-1 text-slate-400">
                      对 {m.correct} · 错 {m.answered - m.correct} · 共 {m.total}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {wrongItems.length > 0 && (
        <div className="card p-5">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold">错题清单（{wrongItems.length}）</h2>
            <span className="text-xs text-slate-400">点击题目可回到原题查看解析</span>
          </div>
          <ul className="mt-3 divide-y divide-slate-100 text-sm dark:divide-slate-700/60">
            {wrongItems.map((question) => (
              <li key={question.id} className="flex items-center gap-3 py-2">
                <span className="shrink-0 rounded bg-red-50 px-1.5 py-0.5 text-[11px] text-red-500 dark:bg-red-900/30 dark:text-red-300">
                  错
                </span>
                <span className="min-w-0 flex-1 truncate text-slate-600 dark:text-slate-300">
                  {summarizeStem(question.stem).slice(0, 80)}
                </span>
                <button
                  type="button"
                  className="btn-outline shrink-0 px-2 py-0.5 text-xs"
                  onClick={() => onOpenWrong(question.id)}
                >
                  查看解析
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {dist !== null && dist.total > 0 && <ScoreDistributionCard dist={dist} />}

      <div className="flex flex-wrap justify-center gap-3">
        <button type="button" className="btn-outline" onClick={onExit}>
          返回首页
        </button>
        <button type="button" className="btn-outline" onClick={onReviewAll}>
          查看逐题解析
        </button>
        <button type="button" className="btn-primary" onClick={onAnalysis}>
          查看学习分析
        </button>
      </div>    </div>
  );
}

/* ============================== 题组视图（资料分析样式） ============================== */

/**
 * 同 groupId 的题目聚合展示：左侧材料固定，右侧组内全部题目纵向排列统一滚动，
 * 当前题高亮并自动滚动到可视区（粉笔资料分析样式）。
 */
function GroupQuestionView({
  groupItems,
  onOpenNote,
  showNotes = true
}: {
  groupItems: Array<{ q: Question; i: number }>;
  onOpenNote: () => void;
  showNotes?: boolean;
}): JSX.Element {
  const index = useSessionStore((s) => s.index);
  const reviewMode = useSessionStore((s) => s.reviewMode);
  const setCurrentIndex = useSessionStore((s) => s.setCurrentIndex);
  const itemRefs = useRef(new Map<number, HTMLDivElement>());

  useEffect(() => {
    const el = itemRefs.current.get(index);
    if (el !== undefined) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [index]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="group-question-view">
      {/* 题号标签：与粉笔一致，111题 / 112题… 点击直接切到组内该题 */}
      <div
        className="flex shrink-0 gap-1 overflow-x-auto border-b border-slate-200 px-4 py-1.5 dark:border-slate-700"
        role="tablist"
        aria-label="题组内题目"
      >
        {groupItems.map(({ i }, pos) => {
          const active = i === index;
          return (
            <button
              key={i}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => void setCurrentIndex(i)}
              onKeyDown={(e) => {
                // Q-2 键盘导航：←/→/Home/End 在题组标签间移动并激活
                let nextPos: number | null = null;
                if (e.key === 'ArrowRight') nextPos = pos + 1;
                else if (e.key === 'ArrowLeft') nextPos = pos - 1;
                else if (e.key === 'Home') nextPos = 0;
                else if (e.key === 'End') nextPos = groupItems.length - 1;
                if (nextPos === null) return;
                e.preventDefault();
                const clamped = Math.max(0, Math.min(groupItems.length - 1, nextPos));
                const target = groupItems[clamped];
                if (target === undefined) return;
                void setCurrentIndex(target.i);
                const tabs =
                  e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                    '[role="tab"]'
                  ) ?? [];
                tabs[clamped]?.focus();
              }}
              className={`shrink-0 rounded-t px-3 py-1.5 text-sm transition-colors ${
                active
                  ? 'border-b-2 border-blue-600 font-medium text-blue-700 dark:border-blue-400 dark:text-blue-300'
                  : 'border-b-2 border-transparent text-slate-500 hover:bg-slate-50 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200'
              }`}
              title={`组内第 ${pos + 1} 题 / 共 ${groupItems.length} 题`}
            >
              {i + 1}题
            </button>
          );
        })}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {groupItems.map(({ q, i }) => (
        <div
          key={q.id}
          ref={(el) => {
            if (el !== null) itemRefs.current.set(i, el);
            else itemRefs.current.delete(i);
          }}
          className={`border-b border-slate-100 dark:border-slate-700 ${
            i === index
              ? 'bg-blue-50/40 ring-1 ring-inset ring-blue-300 dark:bg-blue-900/20 dark:ring-blue-700'
              : ''
          }`}
        >
          <QuestionCard
            q={q}
            active={i === index}
            inline
            readonly={reviewMode}
            positionLabel={`${i + 1}.`}
            onOpenNote={onOpenNote}
          />
          {/* 解析属于当前题：紧跟当前题渲染，避免固定在整个题组底部、被误认为最后一题的解析 */}
            {i === index && <ExplanationPanel onOpenNote={onOpenNote} showNotes={showNotes} />}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ============================== 分段控件（设置弹层） ============================== */

function Segmented<T extends string>({
  value,
  options,
  onChange
}: {
  value: T;
  options: Array<{ value: T; label: ReactNode }>;
  onChange: (v: T) => void;
}): JSX.Element {
  return (
    <div className="inline-flex rounded-full bg-slate-100 p-1 dark:bg-slate-700">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          aria-pressed={value === opt.value}
          onClick={() => onChange(opt.value)}
          className={`rounded-full px-3 py-1 text-xs transition-colors ${
            value === opt.value
              ? 'bg-white font-medium text-slate-800 shadow-sm dark:bg-slate-600 dark:text-white'
              : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-200'
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/* ============================== 主页面 ============================== */

export function PracticePage(): JSX.Element {
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  const loadSession = useSessionStore((s) => s.loadSession);
  const reset = useSessionStore((s) => s.reset);
  const session = useSessionStore((s) => s.session);
  // 背题模式已于 schema v14 移除（见 client.ts:479）；恒 false 是正确终态，勿改回读 session.studyMode。
  const studyMode = false;
  const questions = useSessionStore((s) => s.questions);
  const perQuestion = useSessionStore((s) => s.perQuestion);
  const index = useSessionStore((s) => s.index);
  const setCurrentIndex = useSessionStore((s) => s.setCurrentIndex);
  const finish = useSessionStore((s) => s.finish);
  const finished = useSessionStore((s) => s.finished);
  const loading = useSessionStore((s) => s.loading);
  const paused = useSessionStore((s) => s.paused);
  const reviewMode = useSessionStore((s) => s.reviewMode);
  const pauseSession = useSessionStore((s) => s.pauseSession);
  const resumeSession = useSessionStore((s) => s.resumeSession);
  const openResult = useSessionStore((s) => s.openResult);
  const actionError = useSessionStore((s) => s.actionError);
  const clearActionError = useSessionStore((s) => s.clearActionError);
  const appearance = useSettingsStore((s) => s.appearance);
  const updateAppearance = useSettingsStore((s) => s.update);

  const [sheetOpen, setSheetOpen] = useState(true);
  const [draftOpen, setDraftOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  /** 设置 → 做题页：是否在题目下方显示「做题思路 / 笔记」折叠面板（缺省开启） */
  const [showQuestionNotes, setShowQuestionNotes] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void invoke('settings:get', { key: KV_KEY_SHOW_QUESTION_NOTES })
      .then((res) => {
        if (!cancelled) setShowQuestionNotes(res.value !== '0');
      })
      .catch(() => {
        // 读取失败保持默认开启
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const confirmSubmitDialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(confirmSubmit && !studyMode, confirmSubmitDialogRef);
  // Q-1：快捷键配置（SettingsPage 可改）与输入法组合态提示
  const [shortcuts, setShortcuts] = useState<ShortcutConfig>(DEFAULT_SHORTCUT_CONFIG);
  const [imeHint, setImeHint] = useState(false);
  const imeHintTimerRef = useRef<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    void invoke('settings:get', { key: KV_KEY_PRACTICE_SHORTCUTS })
      .then((res) => {
        if (!cancelled) setShortcuts(parseShortcutConfig(res.value));
      })
      .catch(() => {
        /* 读取失败使用默认快捷键 */
      });
    return () => {
      cancelled = true;
      if (imeHintTimerRef.current !== null) window.clearTimeout(imeHintTimerRef.current);
    };
  }, []);
  // 背题模式结束流程：防止重复调用 session:finish，并在失败时给出页内提示
  const [studyEnding, setStudyEnding] = useState(false);
  const [studyError, setStudyError] = useState<string | null>(null);
  // 材料面板宽度百分比（粉笔资料分析：材料与题目之间可拖拽分隔条）
  const [materialWidth, setMaterialWidth] = useState(52);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  /** 拖拽分隔条：按容器宽度把鼠标 X 换算成材料面板百分比，并夹在 25%–70% 之间 */
  const onSplitMove = useCallback((clientX: number): void => {
    const el = splitContainerRef.current;
    if (el === null) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setMaterialWidth(Math.min(70, Math.max(25, pct)));
  }, []);

  // 拖拽期间的全局指针监听（放在 window 上，鼠标移出分隔条也不会中断拖动）
  useEffect(() => {
    const onMove = (e: PointerEvent): void => {
      if (!draggingRef.current) return;
      e.preventDefault();
      onSplitMove(e.clientX);
    };
    const onUp = (): void => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [onSplitMove]);

  const startDragSplit = useCallback((): void => {
    draggingRef.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);
  const submittedRef = useRef(false);
  /** 倒计时自动交卷只触发一次，避免计时器多次调用 finish。 */
  const autoFinishRef = useRef(false);
  /** 错题训练中已询问过「是否移出错题本」的题目，避免重复弹窗。 */
  const wrongPromptedRef = useRef<Set<string>>(new Set());
  const [autoSubmitted, setAutoSubmitted] = useState(false);
  /** 自动交卷重试耗尽：提示用户手动交卷（此时 autoFinishRef 仍为 true，自动路径已停） */
  const [autoFinishError, setAutoFinishError] = useState(false);

  useEffect(() => {
    if (sessionId !== undefined) {
      // 同一路由组件在 /practice/A → /practice/B 时会被复用：交卷锁必须按会话重置，
      // 否则新会话点「交卷」会被上一次的 submittedRef 直接吞掉。
      submittedRef.current = false;
      autoFinishRef.current = false;
      wrongPromptedRef.current.clear();
      setAutoSubmitted(false);
      setAutoFinishError(false);
      void loadSession(sessionId);
    }
    return () => reset();
  }, [sessionId, loadSession, reset]);

  // 做题页是 Layout 之外的独立全屏路由，Layout 里的 settingsStore.load() 不会执行。
  // 深链直接进入（或刷新）做题页时必须自己确保外观/浏览模式已加载，
  // 否则 viewMode 停留在默认 single，多题材料分屏永远不生效。
  const settingsLoaded = useSettingsStore((s) => s.loaded);
  const loadSettings = useSettingsStore((s) => s.load);
  useEffect(() => {
    if (!settingsLoaded) void loadSettings();
  }, [settingsLoaded, loadSettings]);

  const currentQuestion = questions[index];
  const currentPer = currentQuestion !== undefined ? perQuestion[currentQuestion.id] : undefined;

  // 模块首题索引与各模块题量（用于「模块引导卡」）
  const moduleMeta = useMemo(() => {
    const first = new Map<ExamModule, number>();
    const counts = new Map<ExamModule, number>();
    questions.forEach((q, i) => {
      counts.set(q.module, (counts.get(q.module) ?? 0) + 1);
      if (!first.has(q.module)) first.set(q.module, i);
    });
    return { first, counts };
  }, [questions]);
  const introFor = useCallback(
    (i: number): { module: ExamModule; count: number } | null => {
      const q = questions[i];
      if (q === undefined || moduleMeta.first.get(q.module) !== i) return null;
      return { module: q.module, count: moduleMeta.counts.get(q.module) ?? 0 };
    },
    [questions, moduleMeta]
  );
  const currentIntro = introFor(index);

  const goNext = useCallback((): void => {
    const st = useSessionStore.getState();
    void setCurrentIndex(Math.min(st.index + 1, st.questions.length - 1));
  }, [setCurrentIndex]);

  const goPrev = useCallback((): void => {
    const st = useSessionStore.getState();
    void setCurrentIndex(Math.max(st.index - 1, 0));
  }, [setCurrentIndex]);

  // 键盘快捷键（提示词 4 + Q-1 可配置）；输入框聚焦时不拦截字母/数字；暂停时全部冻结（store 层另有硬防线）
  useEffect(() => {
    const showImeHint = (): void => {
      setImeHint(true);
      if (imeHintTimerRef.current !== null) window.clearTimeout(imeHintTimerRef.current);
      imeHintTimerRef.current = window.setTimeout(() => setImeHint(false), 1500);
    };
    const handler = (e: KeyboardEvent): void => {
      // 其它组件已处理的按键不参与做题快捷键
      if (e.defaultPrevented) return;
      const st = useSessionStore.getState();
      if (st.paused) return;
      // 结果页 / 全屏弹层打开时，全局快捷键必须完全冻结：否则交卷后按 A/B/Enter
      // 仍会通过 selectOption/submitCurrent 改写已交卷会话的作答记录。
      if (st.finished !== null) return;
      if (draftOpen || noteOpen || settingsOpen || confirmSubmit) return;
      const target = e.target;
      const typing =
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLInputElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      // Q-1：输入法组合输入中（e.isComposing）不做题快捷键，并给出可见提示（输入框内组合输入不打扰）
      if (e.isComposing) {
        if (!typing) showImeHint();
        return;
      }
      const match = matchShortcut(e, shortcuts);
      if (match.kind === 'ime-ignored') {
        if (!typing) showImeHint();
        return;
      }
      // 文本输入优先：申论/填空 textarea 里的按键（含 Enter / Ctrl+Enter / 方向键）必须留给输入本身
      if (typing) return;
      // 交卷快捷键（默认 Ctrl/Cmd+Enter）；复盘模式直接看成绩
      if (match.kind === 'action' && match.action === 'finish') {
        e.preventDefault();
        if (st.reviewMode) {
          openResult();
          return;
        }
        setConfirmSubmit(true);
        return;
      }
      // 组合键（Ctrl+A、Ctrl+方向键等）是系统/输入框操作，不能变成选题或翻题。
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // 按钮/链接上的 Enter 应触发按钮本身，而不是被全局处理器变成「提交本题」。
      // 例外：鼠标点选选项后焦点仍在选项按钮上，此时按 Enter 必须遵循
      // 「Enter 提交（已提交则下一题）」，否则会再次激活选项按钮、无法进入下一题。
      const interactive =
        target instanceof HTMLElement
          ? target.closest('button, a, [role="button"], select, summary')
          : null;
      if (
        e.key === 'Enter' &&
        interactive !== null &&
        interactive.getAttribute('data-question-option') === null
      ) {
        return;
      }
      if (match.kind === 'action') {
        if (match.action === 'prev') {
          e.preventDefault();
          goPrev();
          return;
        }
        if (match.action === 'next') {
          e.preventDefault();
          goNext();
          return;
        }
        if (match.action === 'submit') {
          e.preventDefault();
          const before = useSessionStore.getState();
          const currentBefore = before.questions[before.index];
          const perBefore =
            currentBefore !== undefined ? before.perQuestion[currentBefore.id] : undefined;
          // 已提交（含延期判分已选答案）再按提交键：直接下一题
          if (resolveSubmitKeyAction(perBefore) === 'next') {
            if (before.index < before.questions.length - 1) {
              void before.setCurrentIndex(before.index + 1);
            }
            return;
          }
          void useSessionStore.getState().submitCurrent().then((ok) => {
            const after = useSessionStore.getState();
            const cq = after.questions[after.index];
            const per = cq !== undefined ? after.perQuestion[cq.id] : undefined;
            if (!ok && resolveSubmitKeyAction(per) === 'next' && after.index < after.questions.length - 1) {
              void after.setCurrentIndex(after.index + 1);
            }
          });
          return;
        }
        if (match.action === 'uncertain') {
          void useSessionStore.getState().toggleUncertain();
          return;
        }
      }
      const mapped = resolveOptionLetter(e.key, shortcuts.optionKeys);
      if (mapped !== null) {
        const q = useSessionStore.getState().questions[useSessionStore.getState().index];
        if (q === undefined || q.options === null) return;
        // 只允许题目真实存在的选项：题目只有 A-D 时按 E/5 不能凭空提交一个错答案。
        if (q.options[mapped] === undefined) return;
        if (q.type === 'single_choice') {
          useSessionStore.getState().selectOption(mapped);
          void useSessionStore.getState().submitCurrent();
        } else if (q.type === 'multiple_choice') {
          useSessionStore.getState().toggleMultiOption(mapped);
        } else if (q.type === 'true_false') {
          const opt = mapped === 'A' ? '对' : mapped === 'B' ? '错' : '';
          if (opt !== '') {
            useSessionStore.getState().selectOption(opt);
            void useSessionStore.getState().submitCurrent();
          }
        }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [
    goNext,
    goPrev,
    openResult,
    draftOpen,
    noteOpen,
    settingsOpen,
    confirmSubmit,
    shortcuts
  ]);

  useEffect(() => {
    if (!settingsOpen) return;
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setSettingsOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [settingsOpen]);

  /**
   * 交卷。`auto=true` 表示由倒计时归零触发。
   *
   * 为什么重试收敛在这里、而不是让每秒 check 反复调 doFinish：
   * check 的节拍是 1s，若只在失败时复位 autoFinishRef，下一秒就会再开一轮；
   * 主进程持续失败（数据库锁、磁盘满）时等于每秒打一次 session:finish 的无限重试，
   * 只会把主进程压得更死。所以这里做**有界**重试（3 次 / 间隔 1s），
   * 耗尽后把 autoFinishRef 保留为 true 作为「本场自动交卷终点闩」，
   * 让 check 彻底停下，交还用户手动交卷。
   *
   * 手动交卷不重试：用户在屏幕前，失败必须立刻可见（store 会写 actionError），
   * 静默重试 2s 只会让人以为「点了没反应」。
   */
  const doFinish = useCallback(
    async (opts?: { auto?: boolean }): Promise<void> => {
      if (submittedRef.current) return;
      submittedRef.current = true;
      // 复盘模式：会话已交卷，不重复调用主进程（否则会用新时间覆盖原总用时）
      if (reviewMode) {
        openResult();
        setConfirmSubmit(false);
        setSheetOpen(false);
        return;
      }
      const isAuto = opts?.auto === true;
      const { result: res } = await withBoundedRetry<SessionFinishRes>(
        () => finish(),
        {
          maxAttempts: isAuto ? AUTO_FINISH_MAX_ATTEMPTS : 1,
          delayMs: AUTO_FINISH_RETRY_DELAY_MS,
          sleep: (ms) =>
            new Promise<void>((resolve) => {
              window.setTimeout(resolve, ms);
            })
        }
      );
      setConfirmSubmit(false);
      if (res === null) {
        // 无论自动还是手动，失败都要解锁，否则用户再也点不动交卷
        submittedRef.current = false;
        if (isAuto) {
          // autoFinishRef 故意不复位：见上方注释，复位会让每秒 check 再开一轮无限重试。
          // autoSubmitted 复位，避免结果页/横幅谎称「已自动交卷」。
          setAutoSubmitted(false);
          setAutoFinishError(true);
        }
        return;
      }
      setAutoFinishError(false);
      setSheetOpen(false);
    },
    [finish, openResult, reviewMode]
  );

  // 错题训练：答对后询问是否移出错题本；选择保留会写 kept 覆盖，不再靠全局开关。
  useEffect(() => {
    if (session?.paperConfig?.collectionKind !== 'wrong') return;
    const question = questions[index];
    const per = question === undefined ? undefined : perQuestion[question.id];
    if (question === undefined || per?.submitted !== true || per.isCorrect !== true) return;
    if (wrongPromptedRef.current.has(question.id)) return;
    wrongPromptedRef.current.add(question.id);
    void confirmDialog({
      title: '这道题已答对',
      message: '是否从错题本移出？选择「保留」后它仍会留在错题本，方便考前复习。',
      confirmText: '移出错题本',
      cancelText: '保留',
      // F19-22：autoCloseSeconds: 0 —— 不允许超时自动取消（超时等价于静默「保留」且本场不再询问）；
      // 现在弹窗保持到用户明确选择「移出」或「保留」（confirmDialog 默认是 12 秒自动取消，必须显式关掉）。
      autoCloseSeconds: 0
    }).then((remove) => {
      void invoke('wrongbook:setOverride', {
        questionId: question.id,
        state: remove ? 'removed' : 'kept'
      }).catch(() => undefined);
    });
  }, [session, questions, index, perQuestion]);

  // 历年试卷 / 智能组卷是 120 分钟考试：倒计时到 0 自动交卷（不管是否做完）。
  // 暂停期间倒计时停走；复盘/已交卷/旧背题会话不触发。
  useEffect(() => {
    if (
      session === null ||
      session.durationSeconds === null ||
      studyMode ||
      reviewMode ||
      finished !== null
    ) {
      return;
    }
    const check = (): void => {
      const st = useSessionStore.getState();
      const current = st.session;
      if (current === null || current.durationSeconds === null) return;
      const due = shouldAutoFinish({
        startedAt: current.startedAt,
        durationSeconds: current.durationSeconds,
        pausedTotalMs: st.pausedTotalMs,
        now: Date.now(),
        paused: st.paused,
        reviewMode: st.reviewMode,
        hasFinished: st.finished !== null,
        autoFinishRequested: autoFinishRef.current
      });
      if (due) {
        autoFinishRef.current = true;
        setAutoSubmitted(true);
        void doFinish({ auto: true });
      }
    };
    check();
    const timer = window.setInterval(check, 1000);
    return () => window.clearInterval(timer);
  }, [session, studyMode, reviewMode, finished, doFinish]);

  /**
   * 结束背题：背题会话没有作答数据，session:finish 在主进程会跳过统计快照，
   * 因此无论是点「结束背题」还是直接返回，都先安全收尾，避免留下“进行中”的假象。
   * 普通做题模式不会走到这里（按钮/返回逻辑按 studyMode 分流）。
   */
  const endStudy = useCallback(
    async (destination: '/home' | '/history'): Promise<void> => {
      if (studyEnding) return;
      setStudyError(null);
      const alreadyFinished = useSessionStore.getState().session?.finishedAt !== null;
      if (!alreadyFinished) {
        setStudyEnding(true);
        const res = await finish();
        if (res === null) {
          setStudyEnding(false);
          setStudyError('结束背题失败，请重试。已浏览的题目不会产生作答记录。');
          return;
        }
      }
      navigate(destination, { replace: true });
    },
    [finish, navigate, studyEnding]
  );

  // 多题模式（题组材料分屏）：当前题所属 groupId
  const materialHtml = useMemo(() => currentQuestion?.material ?? null, [currentQuestion]);
  // 题组聚合：当前题有 groupId 且组内题数 > 1 时，材料固定 + 组内题目列表滚动
  const groupItems = useMemo(() => {
    const gid = currentQuestion?.groupId ?? null;
    if (gid === null) return [];
    return questions.map((q, i) => ({ q, i })).filter(({ q }) => q.groupId === gid);
  }, [questions, currentQuestion]);
  // 资料分析/材料题组：只要组内有多题，就固定使用「左材料 + 右题目」横向分屏。
  // 不再依赖全局 viewMode：用户默认 single 时也应是粉笔资料分析的横向布局，
  // 竖向堆叠会导致材料很长时必须反复上下滚动，做题体验很差。
  const dataAnalysisMaterial =
    materialHtml !== null &&
    materialHtml.trim() !== '' &&
    currentQuestion?.module === 'data_analysis';
  const groupMaterialPane = materialHtml !== null && materialHtml.trim() !== '' && groupItems.length > 1;
  const showMaterialPane =
    materialHtml !== null &&
    materialHtml.trim() !== '' &&
    (appearance.viewMode === 'multi' || dataAnalysisMaterial || groupMaterialPane);
  const showGroupView = showMaterialPane && groupItems.length > 1;
  // 资料分析/材料题组的模块引导卡放在分屏上方通栏，而不是塞进右侧题目列，
  // 避免右侧可用高度被引导卡吃掉（粉笔资料分析页即此布局）。
  const bannerIntro =
    showMaterialPane && currentQuestion !== undefined
      ? {
          module: currentQuestion.module,
          count: moduleMeta.counts.get(currentQuestion.module) ?? 0
        }
      : null;
  const openNote = useCallback((): void => setNoteOpen(true), []);
  // 交卷确认里的「未作答」必须按「已显式提交」判断：多选/文本只勾选或只输入草稿时
  // 尚未落库判分，不能算已答（否则会告诉用户“全部题目已作答”）。
  const unansweredCount = questions.filter(
    (q) => perQuestion[q.id]?.submitted !== true
  ).length;

  if (loading) {
    return <div className="p-8 text-sm text-slate-500">加载会话…</div>;
  }

  if (finished !== null) {
    return (
      <ResultView
        autoSubmitted={autoSubmitted}
        onExit={() => navigate('/home')}
        onAnalysis={() => navigate('/analysis')}
        onReviewAll={() => useSessionStore.setState({ finished: null, reviewMode: true, index: 0 })}
        onOpenWrong={(questionId) => {
          const target = questions.findIndex((q) => q.id === questionId);
          if (target < 0) return;
          // 交卷后回到原题：切换为只读复盘，避免在已结束会话里继续写作答
          useSessionStore.setState({ finished: null, reviewMode: true, index: target });
        }}
      />
    );
  }

  if (session === null || currentQuestion === undefined) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-sm text-slate-500">
        <p>{actionError ?? '会话不存在或没有题目。'}</p>
        <div className="flex gap-2">
          <button type="button" className="btn-primary" onClick={() => navigate('/history')}>
            返回练习历史
          </button>
          <button type="button" className="btn-outline" onClick={() => navigate('/home')}>
            返回首页
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-[#F8F9FD] dark:bg-slate-900">
      {/* 暂停遮罩：计时停走，遮挡题目防偷看；点击任意位置继续（粉笔练习模式同款交互） */}
      {paused && (
        <button
          type="button"
          className="fixed inset-0 z-40 flex flex-col items-center justify-center bg-slate-900/85 text-white"
          onClick={resumeSession}
        >
          <Play size={44} />
          <span className="mt-4 text-lg font-medium">已暂停，计时已停止</span>
          <span className="mt-1 text-sm text-slate-300">点击任意位置继续</span>
        </button>
      )}
      {/* 顶部栏 */}
      <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-2.5 dark:border-slate-700 dark:bg-slate-800">
        <button
          type="button"
          className="btn-ghost"
          title={studyMode ? '结束背题并返回首页' : '返回首页'}
          aria-label={studyMode ? '结束背题并返回首页' : '返回首页'}
          onClick={() => {
            if (studyMode) void endStudy('/home');
            else navigate('/home');
          }}
        >
          <ArrowLeft size={16} />
        </button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{session.title}</h1>
        {studyMode ? (
          <span className="flex shrink-0 items-center gap-1 rounded-full bg-blue-100 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-900/50 dark:text-blue-300">
            <BookOpen size={12} /> 背题模式
          </span>
        ) : (
          reviewMode && (
            <span className="shrink-0 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
              复盘模式
            </span>
          )
        )}
        {/* 计时器走 flex 流式布局：小窗口下只挤压标题，不与两侧按钮重叠 */}
        <div className="shrink-0 px-1">
          {studyMode ? (
            <span className="text-sm font-medium text-blue-600 dark:text-blue-300">背题中</span>
          ) : (
            <Timer />
          )}
        </div>
        {!studyMode && finished === null && !reviewMode && (
          <button
            type="button"
            className="btn-ghost"
            title={paused ? '继续练习' : '暂停练习（计时停止并遮挡题目）'}
            aria-label={paused ? '继续练习' : '暂停练习'}
            onClick={() => (paused ? resumeSession() : pauseSession())}
          >
            {paused ? <Play size={16} /> : <Pause size={16} />}
          </button>
        )}
        <button type="button" className="btn-ghost" title="草稿纸" aria-label="打开草稿纸" onClick={() => setDraftOpen(true)}>
          <Pencil size={16} />
        </button>
        <div className="relative">
          <button
            type="button"
            className={`btn-ghost ${settingsOpen ? 'bg-slate-200 dark:bg-slate-700' : ''}`}
            title="设置（字号 / 主题 / 浏览模式）"
            aria-label="做题页设置"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <FileText size={16} />
          </button>
          {settingsOpen && (
            <>
              <button
                type="button"
                aria-label="关闭设置"
                className="fixed inset-0 z-20 cursor-default bg-transparent"
                onClick={() => setSettingsOpen(false)}
              />
              <div className="absolute right-0 top-9 z-30 w-60 rounded-xl border border-slate-200 bg-white p-3 text-sm shadow-lg dark:border-slate-600 dark:bg-slate-800">
              <div className="mb-1 text-xs text-slate-400">字号</div>
              <div className="mb-3">
                <Segmented
                  value={appearance.fontSize}
                  onChange={(fs) => void updateAppearance({ fontSize: fs })}
                  options={[
                    { value: 'sm', label: <span className="text-[10px] leading-none">Aa</span> },
                    { value: 'md', label: <span className="text-xs leading-none">Aa</span> },
                    { value: 'lg', label: <span className="text-sm leading-none">Aa</span> }
                  ]}
                />
              </div>
              <div className="mb-1 text-xs text-slate-400">主题</div>
              <div className="mb-3">
                <Segmented
                  value={appearance.theme}
                  onChange={(theme) => void updateAppearance({ theme })}
                  options={[
                    { value: 'light', label: <><Sun size={12} className="mr-1 inline" />日间</> },
                    { value: 'dark', label: <><Moon size={12} className="mr-1 inline" />夜间</> }
                  ]}
                />
              </div>
              <div className="mb-1 text-xs text-slate-400">浏览模式</div>
              <Segmented
                value={appearance.viewMode}
                onChange={(viewMode) => void updateAppearance({ viewMode })}
                options={[
                  { value: 'single', label: '单题' },
                  { value: 'multi', label: '多题/材料分屏' }
                ]}
              />
              <p className="mt-1.5 text-[11px] leading-4 text-slate-400">
                资料分析等材料题组始终使用「左材料 / 右题目」分屏，不受此选项影响。
              </p>
              </div>
            </>
          )}
        </div>
        {studyMode ? (
          <button
            type="button"
            className="btn-primary"
            disabled={studyEnding}
            title="结束背题（不记录作答，不影响正确率与错题本）"
            aria-label="结束背题"
            onClick={() => void endStudy('/history')}
          >
            <Send size={14} /> {studyEnding ? '结束中…' : '结束背题'}
          </button>
        ) : reviewMode ? (
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              openResult();
              setSheetOpen(false);
            }}
          >
            <Send size={14} /> 查看成绩
          </button>
        ) : (
          <button type="button" className="btn-primary" onClick={() => setConfirmSubmit(true)}>
            <Send size={14} /> 交卷
          </button>
        )}
      </header>

      {/* 背题模式说明：让用户放心浏览，不会产生任何作答记录 */}
      {studyMode && (
        <div className="shrink-0 border-b border-blue-100 bg-blue-50/70 px-4 py-2 text-xs text-blue-700 dark:border-blue-900/50 dark:bg-blue-900/20 dark:text-blue-300">
          背题模式：题目已直接展示正确答案与解析；浏览不会产生作答记录，不影响正确率、错题本与学习统计。
        </div>
      )}
      {studyError !== null && (
        <div
          role="alert"
          className="shrink-0 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300"
        >
          {studyError}
        </div>
      )}
      {autoSubmitted && (
        <div
          role="status"
          className="shrink-0 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-700 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
        >
          考试时间到，已自动交卷并生成成绩报告。
        </div>
      )}
      {autoFinishError && finished === null && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300"
        >
          <span>
            考试时间已到，但自动交卷连续失败（已重试 {AUTO_FINISH_MAX_ATTEMPTS} 次）。请点击右上角「交卷」手动提交，否则本次作答可能丢失。
          </span>
          <button
            type="button"
            className="btn-ghost shrink-0 px-2 py-0.5 text-xs"
            onClick={() => void doFinish()}
          >
            立即交卷
          </button>
        </div>
      )}
      {actionError !== null && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300"
        >
          <span>{actionError}</span>
          <button type="button" className="btn-ghost px-2 py-0.5 text-xs" onClick={clearActionError}>
            关闭
          </button>
        </div>
      )}

      {/* 主体：答题卡 + 题目区 + 解析 */}
      <div className="flex min-h-0 flex-1">
        <AnswerSheet
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          onJump={(i) => void setCurrentIndex(i)}
        />
        {!sheetOpen && (
          <button
            type="button"
            title="单击展开答题卡（双击题号收起）"
            aria-label="展开答题卡"
            className="flex w-9 shrink-0 flex-col items-center justify-center gap-2 border-r border-slate-200 bg-white text-xs text-slate-500 transition-colors hover:bg-slate-50 hover:text-[#4775FE] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
            onClick={() => setSheetOpen(true)}
          >
            <BookOpen size={14} />
            <span className="[writing-mode:vertical-rl] tracking-[0.2em]">答题卡</span>
          </button>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          {bannerIntro !== null && (
            <div className="shrink-0 px-3 pt-3">
              <ModuleIntroCard module={bannerIntro.module} count={bannerIntro.count} />
            </div>
          )}
          <div ref={splitContainerRef} className="flex min-h-0 flex-1 gap-3 p-3">
            {showMaterialPane && (
              <>
                <div
                  data-testid="material-pane"
                  className="shrink-0 overflow-auto rounded-lg border border-amber-100 bg-amber-50/70 px-5 py-4 dark:border-slate-700 dark:bg-slate-800/60"
                  style={{ width: `${materialWidth}%` }}
                >
                  <div className="mb-1 text-xs font-semibold text-slate-400">
                    材料{showGroupView ? '（题组共享，随组内题目滚动保持固定）' : ''}
                  </div>
                  <MarkdownView content={materialHtml ?? ''} className="material-highlight text-sm" />
                </div>
                {/* 可拖拽分隔条（粉笔资料分析样式）：拖动调整材料/题目宽度比例 */}
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="拖动调整材料与题目宽度"
                  aria-valuenow={Math.round(materialWidth)}
                  aria-valuemin={25}
                  aria-valuemax={70}
                  tabIndex={0}
                  title="拖动调整材料与题目宽度（键盘 ← → 也可微调）"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    startDragSplit();
                  }}
                  onDoubleClick={() => setMaterialWidth(52)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowLeft') {
                      e.preventDefault();
                      e.stopPropagation();
                      setMaterialWidth((w) => Math.max(25, w - 3));
                    }
                    if (e.key === 'ArrowRight') {
                      e.preventDefault();
                      e.stopPropagation();
                      setMaterialWidth((w) => Math.min(70, w + 3));
                    }
                  }}
                  className="group relative w-1.5 shrink-0 cursor-col-resize rounded-full bg-slate-200 transition-colors hover:bg-blue-400 dark:bg-slate-600 dark:hover:bg-blue-500"
                >
                  <span className="absolute left-1/2 top-1/2 h-8 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-slate-400 group-hover:bg-white dark:bg-slate-500" />
                </div>
              </>
            )}
            {/* 题目卡：白色圆角卡片，解析面板属于卡片的一部分 */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg bg-white shadow-sm dark:bg-slate-800">
              {showGroupView ? (
                <>
                  <GroupQuestionView
                    groupItems={groupItems}
                    onOpenNote={openNote}
                    showNotes={showQuestionNotes}
                  />
                </>
              ) : (
                <>
                  <QuestionCard
                    q={currentQuestion}
                    intro={showMaterialPane ? null : currentIntro}
                    material={showMaterialPane ? null : materialHtml}
                    onOpenNote={openNote}
                    readonly={reviewMode}
                  />
                  <ExplanationPanel onOpenNote={openNote} showNotes={showQuestionNotes} />
                </>
              )}
            </div>
          </div>

          {/* 翻题按钮 */}
          <div className="flex shrink-0 items-center justify-between border-t border-slate-200 bg-white px-6 py-2.5 dark:border-slate-700 dark:bg-slate-800">
            <button type="button" className="btn-outline" disabled={index <= 0} onClick={goPrev}>
              <ChevronLeft size={14} /> 上一题
            </button>
            <span className="text-xs text-slate-400">
              {studyMode
                ? '← → 翻题 · 背题模式不记录作答、不影响正确率与错题本'
                : '← → 翻题 · Enter 提交 · Ctrl+Enter 交卷 · A/B/C/D 选择'}
            </span>
            <button
              type="button"
              className="btn-outline"
              disabled={index >= questions.length - 1}
              onClick={goNext}
            >
              下一题 <ChevronRight size={14} />
            </button>
          </div>
        </div>
      </div>

      {/* 浮层 */}
      {draftOpen && session !== null && (
        <DraftPad sessionId={session.id} onClose={() => setDraftOpen(false)} />
      )}
      {noteOpen && currentQuestion !== undefined && (
        <NoteEditorPopover
          questionId={currentQuestion.id}
          questionStem={summarizeStem(currentQuestion.stem).slice(0, 60)}
          onClose={() => setNoteOpen(false)}
        />
      )}
      {confirmSubmit && !studyMode && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40" onClick={() => setConfirmSubmit(false)}>
          <div
            ref={confirmSubmitDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="确认交卷"
            className="card w-96 p-6 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold">确认交卷？</h3>
            <p className="mt-2 text-sm text-slate-500">
              {unansweredCount > 0
                ? `还有 ${unansweredCount} 题未作答（已答 ${questions.length - unansweredCount} / ${questions.length}），确认交卷吗？`
                : '全部题目已作答，交卷后可查看结果。'}
            </p>
            <div className="mt-5 flex justify-center gap-3">
              <button type="button" className="btn-outline rounded-full px-6" onClick={() => setConfirmSubmit(false)}>
                取消
              </button>
              <button type="button" className="btn-primary rounded-full px-6" onClick={() => void doFinish()}>
                确认交卷
              </button>
            </div>
          </div>
        </div>
      )}
      {imeHint && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-6 left-1/2 z-[70] -translate-x-1/2 rounded-full bg-slate-900/90 px-4 py-1.5 text-xs text-white shadow-lg dark:bg-slate-700"
        >
          输入法正在组合文字，做题快捷键已暂停
        </div>
      )}
      {/* 当前题状态提示（不确定标记的视觉反馈在答题卡上） */}
      {currentPer?.uncertain === true && (
        <div className="pointer-events-none fixed right-4 top-14 rounded bg-amber-100 px-2 py-1 text-xs text-amber-700">
          已标记不确定
        </div>
      )}
    </div>
  );
}
