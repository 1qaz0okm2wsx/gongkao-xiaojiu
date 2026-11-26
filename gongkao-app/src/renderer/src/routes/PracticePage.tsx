/**
 * routes/PracticePage.tsx — 做题界面（提示词 4，粉笔风格核心交互）。
 *
 * 布局：顶部栏（返回 / 标题 / 计时器 / 暂停 / 草稿纸 / 设置 / 交卷）；左侧答题卡侧边栏（单击开启、双击关闭）；
 * 主区白色题目卡（>=80% 宽度）：题号 + 题型标签 + 右侧图标按钮（不确定 / 笔记 / 收藏），
 * 模块首题前展示「模块引导卡」；解析面板默认收起、提交后展开（信息条 + 解析 + 考点 + 来源 + 笔记，无广告）。
 * 键盘：← → 翻题；A/B/C/D 或 1-4 选；Enter 提交当前题；Ctrl+Enter 交卷。
 * 多题模式：同一 groupId 的题组共享材料分屏展示。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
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
  Star,
  Sun
} from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { describeTrueFalseAnswer } from '@shared/text';
import { useSessionStore } from '@renderer/stores/sessionStore';
import type { PerQuestionState } from '@renderer/stores/sessionStore';
import { useSettingsStore } from '@renderer/stores/settingsStore';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { DraftPad } from '@renderer/components/practice/DraftPad';
import { NoteEditorPopover } from '@renderer/components/practice/NoteEditorPopover';
import {
  DIFFICULTY_LABELS,
  ERROR_REASON_TAGS,
  EXAM_MODULE_DESCRIPTIONS,
  EXAM_MODULE_LABELS,
  MIN_COUNTDOWN_SECONDS,
  QUESTION_TYPE_LABELS
} from '@shared/constants';
import type { ExamModule, Question, QuestionHistory, ScoreDistribution } from '@shared/types';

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
  const elapsed = Math.floor((reference - session.startedAt - pausedTotalMs) / 1000);
  if (session.durationSeconds === null) {
    return <div className="font-mono text-lg font-semibold">{formatClock(elapsed)}</div>;
  }
  const remaining = Math.max(MIN_COUNTDOWN_SECONDS, session.durationSeconds) - elapsed;
  const overtime = remaining < 0;
  return (
    <div
      className={`font-mono text-lg font-semibold ${overtime ? 'text-red-500' : ''}`}
      title={overtime ? '已超时，继续计时' : '倒计时（最低 2 分钟）'}
    >
      {overtime ? `超时 ${formatClock(remaining)}` : formatClock(remaining)}
    </div>
  );
}

/* ============================== 答题卡 ============================== */

/** 已答判断：字符串需非空白，多选数组需至少一个非空项（空白输入不计为已答） */
function hasAnswer(per: PerQuestionState | undefined): boolean {
  if (per === undefined || per.userAnswer === null) return false;
  const a = per.userAnswer;
  // 先按 typeof 收窄 string（Array.isArray 假分支不会排除 readonly 数组）
  if (typeof a === 'string') return a.trim() !== '';
  return Array.isArray(a) && a.some((item) => item.trim() !== '');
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

function ExplanationPanel({ onOpenNote }: { onOpenNote: () => void }): JSX.Element | null {
  const questions = useSessionStore((s) => s.questions);
  const index = useSessionStore((s) => s.index);
  const perQuestion = useSessionStore((s) => s.perQuestion);
  const setErrorReason = useSessionStore((s) => s.setErrorReason);

  const q = questions[index];
  const per = q !== undefined ? perQuestion[q.id] : undefined;

  // 题目历史作答统计（对标粉笔解析页正确率；单机版展示个人历史对比）
  const [history, setHistory] = useState<QuestionHistory | null>(null);
  // 解析区可收起：收起后只保留信息条，把可视高度让给题目区（粉笔连续滚动风格）
  const [collapsed, setCollapsed] = useState(false);
  const qid = q?.id;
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
  }, [qid]);

  if (q === undefined || per === undefined || !per.submitted) return null;

  const correctText = formatAnswerText(per.correctAnswer ?? q.correctAnswer, q);
  const userText = formatAnswerText(per.userAnswer, q);
  // 客观题有判分（isCorrect 非空）；主观题/申论不判分
  const isObjective = per.isCorrect !== null;
  const attempts = history?.attempts ?? 0;
  const historyText =
    attempts === 0
      ? '首次作答'
      : isObjective
        ? `${Math.round(((history?.correct ?? 0) / attempts) * 100)}%`
        : `${attempts} 次`;
  const tags = q.tags;

  return (
    <div className="shrink-0 border-t border-slate-200 dark:border-slate-700">
      {/* 信息条：正确答案 / 你的答案 / 历史正确率 / 本题用时 / 难度（对标粉笔解析信息条） */}
      <div className="flex items-center gap-3 bg-slate-50 px-6 py-3 dark:bg-slate-800/60">
        <div className="min-w-0 flex-1">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <InfoStat value={correctText} label="正确答案" tone={isObjective ? 'green' : 'default'} />
          <InfoStat
            value={isObjective ? userText : userText === '未作答' ? '未作答' : '已作答'}
            label={isObjective ? '你的答案' : '主观题'}
            tone={isObjective ? (per.isCorrect === true ? 'green' : 'red') : 'default'}
          />
          <InfoStat value={historyText} label={isObjective ? '历史正确率' : '历史作答'} />
          <InfoStat value={formatSpent(per.timeSpentSeconds)} label="本题用时" tone="blue" />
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
        <button
          type="button"
          className="shrink-0 self-start rounded-md border border-slate-300 px-2.5 py-1 text-xs text-slate-500 transition-colors hover:border-blue-400 hover:text-blue-600 dark:border-slate-600 dark:text-slate-400 dark:hover:border-blue-500 dark:hover:text-blue-300"
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? '展开解析' : '收起解析'}
        </button>
      </div>
      </div>
      {!collapsed && (
        <div className="max-h-[52vh] overflow-auto px-6 py-4">
          <SectionTitle>解析</SectionTitle>
          {q.explanation !== '' ? (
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

          <SectionTitle>笔记</SectionTitle>
          <button
            type="button"
            className="mt-2 w-full rounded-lg border border-dashed border-slate-300 px-4 py-3 text-left text-sm text-slate-400 transition-colors hover:border-blue-400 hover:text-blue-600 dark:border-slate-600 dark:hover:border-blue-500 dark:hover:text-blue-300"
            onClick={onOpenNote}
          >
            <NotebookPen size={14} className="mr-1.5 inline" />
            添加笔记
          </button>

          {/* 错因标记：仅答错的客观题展示 */}
          {per.isCorrect === false && (
            <>
              <SectionTitle>错因标记</SectionTitle>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {ERROR_REASON_TAGS.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className={`chip ${
                      per.errorReasonTag === tag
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

  const per = perQuestion[q.id];
  const submitted = per?.submitted ?? false;
  const selected = per?.userAnswer;

  const optionLetters = q.options !== null ? Object.keys(q.options) : [];

  return (
    <div className={inline ? 'flex flex-col' : 'flex min-h-0 flex-1 flex-col'}>
      {/* 题头：题号 + 题型标签 + 模块/难度 + 右侧图标按钮 */}
      <div className="flex items-center gap-3 px-6 pt-5">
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
            <IconAction active={uncertain} disabled={readonly} title="不确定标记（?）" onClick={() => void toggleUncertain()}>
              <HelpCircle size={16} />
            </IconAction>
            {onOpenNote !== undefined && (
              <IconAction title="笔记" onClick={onOpenNote}>
                <NotebookPen size={16} />
              </IconAction>
            )}
            <IconAction active={favorite} disabled={readonly} title="收藏（星标）" onClick={() => void toggleFavorite()}>
              <Star size={16} className={favorite ? 'fill-amber-400' : ''} />
            </IconAction>
          </div>
        )}
      </div>

      <div className={inline ? 'px-6 pb-6 pt-3' : 'min-h-0 flex-1 overflow-auto px-6 pb-6 pt-3'}>
        {intro !== null && <ModuleIntroCard module={intro.module} count={intro.count} />}
        <div className="text-base leading-[1.9] text-slate-900 dark:text-slate-100">
          <MarkdownView content={q.stem} />
        </div>

        {(q.type === 'single_choice' || q.type === 'multiple_choice') && q.options !== null && (
          <ul className="mt-4 space-y-1">
            {optionLetters.map((letter) => {
              const text = q.options?.[letter] ?? '';
              const isSelected =
                Array.isArray(selected) ? selected.includes(letter) : selected === letter;
              const isCorrect = Array.isArray(per?.correctAnswer)
                ? per.correctAnswer.includes(letter)
                : per?.correctAnswer === letter;
              const isWrongPicked = submitted && isSelected && per?.isCorrect === false;
              const showCorrect = submitted && isCorrect;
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
                    : 'hover:bg-slate-50 dark:hover:bg-slate-700/40';
              return (
                <li key={letter}>
                  <button
                    type="button"
                    disabled={submitted || readonly}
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
                  ? '申论作答（可前往申论页使用材料标注与 AI 评估）'
                  : '作答区'
            }
            value={typeof selected === 'string' ? selected : ''}
            disabled={submitted || readonly}
            onChange={(e) => setTextAnswer(e.target.value)}
          />
        )}

        {(q.type === 'fill_blank' || q.type === 'subjective' || q.type === 'essay') && !submitted && !readonly && (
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
                disabled={submitted || readonly}
                onClick={() => {
                  selectOption(opt);
                  void submitCurrent();
                }}
                className={`flex items-center gap-2 rounded-lg border px-5 py-2 text-base transition-colors disabled:opacity-80 ${
                  selected === opt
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

        {q.type === 'multiple_choice' && !submitted && !readonly && (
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
  onAnalysis
}: {
  onExit: () => void;
  onAnalysis: () => void;
}): JSX.Element {
  const session = useSessionStore((s) => s.session);
  const finished = useSessionStore((s) => s.finished);
  const questions = useSessionStore((s) => s.questions);
  const perQuestion = useSessionStore((s) => s.perQuestion);
  // 个人历史得分分布（对标粉笔报告页得分分布图；单机版只有自己的数据）
  const [dist, setDist] = useState<ScoreDistribution | null>(null);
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

  if (session === null || finished === null) return <div className="p-8">加载中…</div>;

  const total = finished.totalQuestions;
  const answered = finished.answeredCount;
  const correct = finished.correctCount;
  const wrong = Math.max(0, answered - correct);
  const unanswered = Math.max(0, total - answered);
  // 行测估算得分 = 正确率 × 100（与分析页 ScoreGauge 同口径）
  const score = total > 0 ? Math.round((correct / total) * 100) : 0;
  const accuracy = answered > 0 ? Math.round((correct / answered) * 100) : 0;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 p-6">
      {/* 得分数据卡（对标粉笔练习报告首屏） */}
      <div className="relative overflow-hidden rounded-xl bg-gradient-to-r from-[#EEF4FF] via-[#F5F8FF] to-white p-6 dark:from-slate-800 dark:via-slate-800 dark:to-slate-800">
        <h1 className="truncate pr-4 text-base font-semibold text-slate-800 dark:text-slate-100">{session.title}</h1>
        <div className="mt-5 flex flex-wrap items-end gap-x-12 gap-y-4">
          <div>
            <div className="text-5xl font-bold leading-none text-[#4775FE] dark:text-blue-300">
              {score}
              <span className="ml-1 text-xl font-medium text-slate-400">/100</span>
            </div>
            <div className="mt-2 text-sm text-slate-500 dark:text-slate-400">估算得分（正确率 × 100）</div>
          </div>
          <div>
            <div className="text-3xl font-semibold leading-none text-slate-800 dark:text-slate-100">
              {formatClock(finished.totalTimeSeconds)}
            </div>
            <div className="mt-2 text-sm text-slate-500 dark:text-slate-400">总用时（主进程校准）</div>
          </div>
        </div>
        <div className="mt-6 grid grid-cols-3 gap-3">
          {(
            [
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
          已答正确率 {accuracy}%（{correct} / {answered}）
        </div>
      </div>

      {byModule.size > 1 && (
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
                  <span className="w-24 shrink-0 text-right text-xs text-slate-500">
                    {m.answered > 0 ? `${Math.round(rate * 100)}%` : '—'}
                    <span className="ml-1 text-slate-400">
                      ({m.correct}/{m.total})
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {dist !== null && dist.total > 0 && <ScoreDistributionCard dist={dist} />}

      <div className="flex justify-center gap-3">
        <button type="button" className="btn-outline" onClick={onExit}>
          返回首页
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
  introFor,
  onOpenNote
}: {
  groupItems: Array<{ q: Question; i: number }>;
  introFor: (i: number) => { module: ExamModule; count: number } | null;
  onOpenNote: () => void;
}): JSX.Element {
  const index = useSessionStore((s) => s.index);
  const reviewMode = useSessionStore((s) => s.reviewMode);
  const itemRefs = useRef(new Map<number, HTMLDivElement>());

  useEffect(() => {
    const el = itemRefs.current.get(index);
    if (el !== undefined) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [index]);

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      {groupItems.map(({ q, i }, pos) => (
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
            positionLabel={`组内第 ${pos + 1} 题 / 共 ${groupItems.length} 题`}
            intro={introFor(i)}
            onOpenNote={onOpenNote}
          />
        </div>
      ))}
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
  const questions = useSessionStore((s) => s.questions);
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
  const appearance = useSettingsStore((s) => s.appearance);
  const updateAppearance = useSettingsStore((s) => s.update);

  const [sheetOpen, setSheetOpen] = useState(true);
  const [draftOpen, setDraftOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const submittedRef = useRef(false);

  useEffect(() => {
    if (sessionId !== undefined) {
      void loadSession(sessionId);
    }
    return () => reset();
  }, [sessionId, loadSession, reset]);

  const currentQuestion = questions[index];
  const currentPer =
    currentQuestion !== undefined ? useSessionStore.getState().perQuestion[currentQuestion.id] : undefined;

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
    void setCurrentIndex(Math.min(index + 1, questions.length - 1));
  }, [index, questions.length, setCurrentIndex]);

  const goPrev = useCallback((): void => {
    void setCurrentIndex(Math.max(index - 1, 0));
  }, [index, setCurrentIndex]);

  // 键盘快捷键（提示词 4）；输入框聚焦时不拦截字母/数字；暂停时全部冻结（store 层另有硬防线）
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (useSessionStore.getState().paused) return;
      const target = e.target;
      const typing =
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLInputElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      if (e.ctrlKey && e.key === 'Enter') {
        e.preventDefault();
        // 复盘模式：会话已交卷，Ctrl+Enter 直接看成绩
        if (useSessionStore.getState().reviewMode) {
          openResult();
          return;
        }
        setConfirmSubmit(true);
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
        return;
      }
      if (typing) return;
      const letter = e.key.toUpperCase();
      if (/^[A-H]$/.test(letter) || /^[1-8]$/.test(e.key)) {
        const q = useSessionStore.getState().questions[useSessionStore.getState().index];
        if (q === undefined || q.options === null) return;
        const mapped = /^[1-8]$/.test(e.key)
          ? (['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'][Number.parseInt(e.key, 10) - 1] ?? '')
          : letter;
        if (mapped === '') return;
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
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        void useSessionStore.getState().submitCurrent().then((ok) => {
          // 已提交时 Enter 翻下一题
          const st = useSessionStore.getState();
          const cq = st.questions[st.index];
          const per = cq !== undefined ? st.perQuestion[cq.id] : undefined;
          if (!ok && per?.submitted === true && st.index < st.questions.length - 1) {
            void st.setCurrentIndex(st.index + 1);
          }
        });
        return;
      }
      if (e.key === '?') {
        void useSessionStore.getState().toggleUncertain();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [goNext, goPrev, openResult]);

  const doFinish = useCallback(async (): Promise<void> => {
    if (submittedRef.current) return;
    submittedRef.current = true;
    // 复盘模式：会话已交卷，不重复调用主进程（否则会用新时间覆盖原总用时）
    if (reviewMode) {
      openResult();
      setConfirmSubmit(false);
      setSheetOpen(false);
      return;
    }
    const res = await finish();
    setConfirmSubmit(false);
    if (res === null) {
      submittedRef.current = false;
      return;
    }
    setSheetOpen(false);
  }, [finish, openResult, reviewMode]);

  // 多题模式（题组材料分屏）：当前题所属 groupId
  const materialHtml = useMemo(() => currentQuestion?.material ?? null, [currentQuestion]);
  // 题组聚合：当前题有 groupId 且组内题数 > 1 时，材料固定 + 组内题目列表滚动
  const groupItems = useMemo(() => {
    const gid = currentQuestion?.groupId ?? null;
    if (gid === null) return [];
    return questions.map((q, i) => ({ q, i })).filter(({ q }) => q.groupId === gid);
  }, [questions, currentQuestion]);
  const showMaterialPane =
    appearance.viewMode === 'multi' && materialHtml !== null && materialHtml.trim() !== '';
  const showGroupView = showMaterialPane && groupItems.length > 1;
  const openNote = useCallback((): void => setNoteOpen(true), []);
  const unansweredCount = questions.filter((q) => !hasAnswer(useSessionStore.getState().perQuestion[q.id])).length;

  if (loading) {
    return <div className="p-8 text-sm text-slate-500">加载会话…</div>;
  }

  if (finished !== null) {
    return <ResultView onExit={() => navigate('/home')} onAnalysis={() => navigate('/analysis')} />;
  }

  if (session === null || currentQuestion === undefined) {
    return <div className="p-8 text-sm text-slate-500">会话不存在或没有题目。</div>;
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
        <button type="button" className="btn-ghost" onClick={() => navigate('/home')}>
          <ArrowLeft size={16} />
        </button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{session.title}</h1>
        {reviewMode && (
          <span className="shrink-0 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
            复盘模式
          </span>
        )}
        {/* 计时器走 flex 流式布局：小窗口下只挤压标题，不与两侧按钮重叠 */}
        <div className="shrink-0 px-1">
          <Timer />
        </div>
        {finished === null && !reviewMode && (
          <button
            type="button"
            className="btn-ghost"
            title={paused ? '继续练习' : '暂停练习（计时停止并遮挡题目）'}
            onClick={() => (paused ? resumeSession() : pauseSession())}
          >
            {paused ? <Play size={16} /> : <Pause size={16} />}
          </button>
        )}
        <button type="button" className="btn-ghost" title="草稿纸" onClick={() => setDraftOpen(true)}>
          <Pencil size={16} />
        </button>
        <div className="relative">
          <button
            type="button"
            className={`btn-ghost ${settingsOpen ? 'bg-slate-200 dark:bg-slate-700' : ''}`}
            title="设置（字号 / 主题 / 浏览模式）"
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <FileText size={16} />
          </button>
          {settingsOpen && (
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
            </div>
          )}
        </div>
        {reviewMode ? (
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

      {/* 主体：答题卡 + 题目区 + 解析 */}
      <div className="flex min-h-0 flex-1">
        <AnswerSheet
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          onJump={(i) => void setCurrentIndex(i)}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 gap-3 p-3">
            {showMaterialPane && (
              <div className="w-[42%] shrink-0 overflow-auto rounded-lg border border-amber-100 bg-amber-50/70 px-5 py-4 dark:border-slate-700 dark:bg-slate-800/60">
                <div className="mb-1 text-xs font-semibold text-slate-400">
                  材料{showGroupView ? '（题组共享，随组内题目滚动保持固定）' : ''}
                </div>
                <MarkdownView content={materialHtml ?? ''} className="material-highlight text-sm" />
              </div>
            )}
            {/* 题目卡：白色圆角卡片，解析面板属于卡片的一部分 */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg bg-white shadow-sm dark:bg-slate-800">
              {showGroupView ? (
                <GroupQuestionView groupItems={groupItems} introFor={introFor} onOpenNote={openNote} />
              ) : (
                <QuestionCard q={currentQuestion} intro={currentIntro} onOpenNote={openNote} readonly={reviewMode} />
              )}
              <ExplanationPanel onOpenNote={openNote} />
            </div>
          </div>

          {/* 翻题按钮 */}
          <div className="flex shrink-0 items-center justify-between border-t border-slate-200 bg-white px-6 py-2.5 dark:border-slate-700 dark:bg-slate-800">
            <button type="button" className="btn-outline" disabled={index <= 0} onClick={goPrev}>
              <ChevronLeft size={14} /> 上一题
            </button>
            <span className="text-xs text-slate-400">
              ← → 翻题 · Enter 提交 · Ctrl+Enter 交卷 · A/B/C/D 选择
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
          questionStem={currentQuestion.stem.slice(0, 60)}
          onClose={() => setNoteOpen(false)}
        />
      )}
      {confirmSubmit && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40" onClick={() => setConfirmSubmit(false)}>
          <div className="card w-96 p-6 text-center" onClick={(e) => e.stopPropagation()}>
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
      {/* 当前题状态提示（不确定标记的视觉反馈在答题卡上） */}
      {currentPer?.uncertain === true && (
        <div className="pointer-events-none fixed right-4 top-14 rounded bg-amber-100 px-2 py-1 text-xs text-amber-700">
          已标记不确定
        </div>
      )}
    </div>
  );
}
