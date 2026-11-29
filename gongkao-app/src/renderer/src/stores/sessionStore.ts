/**
 * stores/sessionStore.ts — 练习会话状态（提示词 4）。
 * 每道题的作答在切换/提交时经 IPC 增量写入 answer_records（防崩溃丢失）。
 */
import { create } from 'zustand';
import { invoke } from '@renderer/lib/ipc';
import { hasAnswerValue } from '@shared/text';
import type {
  AnswerRecordView,
  ErrorReasonTag,
  PracticeSession,
  Question,
  SessionFinishRes
} from '@shared/types';

export interface PerQuestionState {
  userAnswer: string | readonly string[] | null;
  submitted: boolean;
  isCorrect: boolean | null;
  correctAnswer: string | readonly string[] | null;
  timeSpentSeconds: number; // 累计作答用时
  uncertain: boolean;
  favorite: boolean;
  errorReasonTag: ErrorReasonTag | string | null;
}

interface SessionState {
  sessionId: string | null;
  session: PracticeSession | null;
  questions: Question[];
  index: number;
  perQuestion: Record<string, PerQuestionState>;
  loading: boolean;
  finished: SessionFinishRes | null;
  /** 当前题进入时间（用于累计用时） */
  enteredAt: number | null;
  /** 暂停练习：计时停走 + 界面遮罩防偷看（不持久化，恢复会话后视为继续） */
  paused: boolean;
  pausedAtMs: number | null;
  pausedTotalMs: number;
  /**
   * 复盘模式：会话已交卷（finishedAt 非空）时重开 → 只读回看。
   * 计时冻结、作答动作全部拦截，可浏览题目/解析并查看成绩报告。
   */
  reviewMode: boolean;

  loadSession: (sessionId: string) => Promise<void>;
  setCurrentIndex: (index: number) => Promise<void>; // 切题前先落盘上一题
  selectOption: (letter: string) => void;
  toggleMultiOption: (letter: string) => void;
  setTextAnswer: (text: string | string[] | null) => void;
  submitCurrent: () => Promise<boolean>;
  toggleUncertain: () => Promise<void>;
  toggleFavorite: () => Promise<void>;
  setErrorReason: (tag: ErrorReasonTag | string) => Promise<void>;
  pauseSession: () => void;
  resumeSession: () => void;
  finish: () => Promise<SessionFinishRes | null>;
  /** 复盘模式下从已交卷会话生成成绩报告（不再次调用主进程，避免用时被覆盖） */
  openResult: () => void;
  reset: () => void;
}

function emptyQuestionState(): PerQuestionState {
  return {
    userAnswer: null,
    submitted: false,
    isCorrect: null,
    correctAnswer: null,
    timeSpentSeconds: 0,
    uncertain: false,
    favorite: false,
    errorReasonTag: null
  };
}

/** 从服务端记录恢复每题状态（correctAnswer 直接取题库答案，解析面板恢复后立即可用） */
function hydrate(
  questions: Question[],
  records: AnswerRecordView[]
): Record<string, PerQuestionState> {
  const map: Record<string, PerQuestionState> = {};
  for (const q of questions) map[q.id] = emptyQuestionState();
  const byQuestion = new Map<string, AnswerRecordView>();
  for (const r of records) {
    const existing = byQuestion.get(r.questionId);
    if (existing === undefined || r.answeredAt > existing.answeredAt) byQuestion.set(r.questionId, r);
  }
  for (const [qid, r] of byQuestion) {
    const state = map[qid];
    if (state === undefined) continue;
    // 主观题（subjective/essay）没有自动判分（isCorrect 恒为 null）：
    // 有非空文本答案即视为已提交，否则恢复后会误定位回该题
    const q = questions.find((item) => item.id === qid);
    const subjective = q !== undefined && (q.type === 'subjective' || q.type === 'essay');
    map[qid] = {
      userAnswer: r.userAnswer,
      submitted: r.isCorrect !== null || (subjective && hasAnswerValue(r.userAnswer)),
      isCorrect: r.isCorrect,
      correctAnswer:
        questions.find((q) => q.id === qid)?.correctAnswer ?? null,
      timeSpentSeconds: r.timeSpentSeconds,
      uncertain: r.markedUncertain,
      favorite: r.markedFavorite,
      errorReasonTag: r.errorReasonTag
    };
  }
  return map;
}

export const useSessionStore = create<SessionState>()((set, get) => ({
  sessionId: null,
  session: null,
  questions: [],
  index: 0,
  perQuestion: {},
  loading: false,
  finished: null,
  enteredAt: null,
  paused: false,
  pausedAtMs: null,
  pausedTotalMs: 0,
  reviewMode: false,

  loadSession: async (sessionId) => {
    set({ loading: true, sessionId, finished: null });
    try {
      const res = await invoke('session:get', { id: sessionId });
      const perQuestion = hydrate(res.questions, res.records);
      // 崩溃/退出后恢复：定位到第一个未提交的题，而不是总是回到第 1 题
      const firstUnsubmitted = res.questions.findIndex(
        (q) => perQuestion[q.id]?.submitted !== true
      );
      set({
        session: res.session,
        questions: res.questions,
        perQuestion,
        index: firstUnsubmitted >= 0 ? firstUnsubmitted : 0,
        enteredAt: Date.now(),
        // 已交卷的会话重开 → 只读复盘：不计时、不可再作答
        reviewMode: res.session.finishedAt !== null,
        loading: false
      });
    } catch (error) {
      console.error('[session] load failed:', error);
      set({ loading: false });
    }
  },

  setCurrentIndex: async (index) => {
    const state = get();
    if (state.reviewMode || state.session?.studyMode === true) {
      // 复盘 / 背题模式：允许浏览翻题，但不落盘任何作答（背题会话不产生作答记录）
      set({ index });
      return;
    }
    if (state.paused) return; // 暂停冻结：防键盘穿透导致暂停时长计入用时
    if (state.session === null) return;
    if (index < 0 || index >= state.questions.length) return;

    const currentQ = state.questions[state.index];
    const currentPer = currentQ !== undefined ? state.perQuestion[currentQ.id] : undefined;
    const enteredAt = state.enteredAt;
    // 先切题再加异步落盘：否则连续按方向键时第二次仍读到旧 index/enteredAt，
    // 会把同一段用时重复写入、最终停错题。先 set 让下一次导航看到最新 index。
    set({ index, enteredAt: Date.now() });

    if (currentQ === undefined || currentPer === undefined || enteredAt === null) return;
    const delta = Math.max(0, Math.round((Date.now() - enteredAt) / 1000));
    if (delta === 0 && !currentPer.submitted) return;

    let mergedForSave = currentPer;
    set((prev) => {
      const latest = prev.perQuestion[currentQ.id] ?? currentPer;
      mergedForSave = {
        ...latest,
        timeSpentSeconds: Math.max(latest.timeSpentSeconds, currentPer.timeSpentSeconds + delta)
      };
      return { perQuestion: { ...prev.perQuestion, [currentQ.id]: mergedForSave } };
    });
    try {
      await invoke('session:saveAnswer', {
        sessionId: state.session.id,
        questionId: currentQ.id,
        userAnswer: mergedForSave.userAnswer,
        timeSpentSeconds: mergedForSave.timeSpentSeconds,
        markedUncertain: mergedForSave.uncertain,
        markedFavorite: mergedForSave.favorite,
        errorReasonTag: mergedForSave.errorReasonTag ?? undefined
      });
    } catch (error) {
      console.warn('[session] save on switch failed:', error);
    }
  },

  selectOption: (letter) => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    if (q === undefined) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    if (per.submitted) return;
    set({ perQuestion: { ...state.perQuestion, [q.id]: { ...per, userAnswer: letter } } });
  },

  toggleMultiOption: (letter) => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    if (q === undefined) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    if (per.submitted) return;
    const current = Array.isArray(per.userAnswer) ? [...per.userAnswer] : [];
    const i = current.indexOf(letter);
    if (i >= 0) current.splice(i, 1);
    else current.push(letter);
    set({ perQuestion: { ...state.perQuestion, [q.id]: { ...per, userAnswer: current } } });
  },

  setTextAnswer: (text) => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    if (q === undefined) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    set({ perQuestion: { ...state.perQuestion, [q.id]: { ...per, userAnswer: text } } });
  },

  submitCurrent: async () => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return false;
    const q = state.questions[state.index];
    const session = state.session;
    if (q === undefined || session === null) return false;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    if (per.submitted) return false;
    // 空提交拦截：未作答不允许提交（主进程对空答案也不判分，避免把没做过的题记成答错）
    if (!hasAnswerValue(per.userAnswer)) return false;

    const delta =
      state.enteredAt !== null ? Math.max(0, Math.round((Date.now() - state.enteredAt) / 1000)) : 0;
    try {
      const res = await invoke('session:saveAnswer', {
        sessionId: session.id,
        questionId: q.id,
        userAnswer: per.userAnswer,
        timeSpentSeconds: per.timeSpentSeconds + delta,
        markedUncertain: per.uncertain,
        markedFavorite: per.favorite,
        errorReasonTag: per.errorReasonTag ?? undefined
      });
      const sentTime = per.timeSpentSeconds + delta;
      set((prev) => {
        // 请求期间用户可能点了收藏/不确定/错因：以最新状态为准合并，
        // 不能拿 await 前的旧 perQuestion 快照覆盖，否则 DB 与界面会不一致。
        const latest = prev.perQuestion[q.id] ?? per;
        return {
          perQuestion: {
            ...prev.perQuestion,
            [q.id]: {
              ...latest,
              // 答案以实际提交给主进程的那一份为准（判分结果对应它）
              userAnswer: per.userAnswer,
              submitted: true,
              isCorrect: res.isCorrect,
              correctAnswer: res.correctAnswer,
              timeSpentSeconds: Math.max(latest.timeSpentSeconds, sentTime)
            }
          }
        };
      });
      // 刷新会话计数（答题卡用）：轻量 summary 通道，避免每次提交全量拉题目与记录
      const summary = await invoke('session:summary', { id: session.id });
      const currentSession = get().session;
      if (currentSession !== null && currentSession.id === summary.sessionId) {
        set({
          session: {
            ...currentSession,
            answeredCount: summary.answeredCount,
            correctCount: summary.correctCount,
            totalQuestions: summary.totalQuestions,
            finishedAt: summary.finishedAt
          }
        });
      }
      return true;
    } catch (error) {
      console.error('[session] submit failed:', error);
      return false;
    }
  },

  toggleUncertain: async () => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    const session = state.session;
    if (q === undefined || session === null) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    const next = { ...per, uncertain: !per.uncertain };
    set({ perQuestion: { ...state.perQuestion, [q.id]: next } });
    try {
      await invoke('session:saveAnswer', {
        sessionId: session.id,
        questionId: q.id,
        userAnswer: next.userAnswer,
        timeSpentSeconds: next.timeSpentSeconds,
        markedUncertain: next.uncertain,
        markedFavorite: next.favorite,
        errorReasonTag: next.errorReasonTag ?? undefined
      });
    } catch (error) {
      console.warn('[session] uncertain toggle failed:', error);
    }
  },

  toggleFavorite: async () => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    const session = state.session;
    if (q === undefined || session === null) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    const next = { ...per, favorite: !per.favorite };
    set({ perQuestion: { ...state.perQuestion, [q.id]: next } });
    try {
      await invoke('session:saveAnswer', {
        sessionId: session.id,
        questionId: q.id,
        userAnswer: next.userAnswer,
        timeSpentSeconds: next.timeSpentSeconds,
        markedUncertain: next.uncertain,
        markedFavorite: next.favorite,
        errorReasonTag: next.errorReasonTag ?? undefined
      });
    } catch (error) {
      console.warn('[session] favorite toggle failed:', error);
    }
  },

  setErrorReason: async (tag) => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    const session = state.session;
    if (q === undefined || session === null) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    const next = { ...per, errorReasonTag: per.errorReasonTag === tag ? null : tag };
    set({ perQuestion: { ...state.perQuestion, [q.id]: next } });
    try {
      await invoke('session:saveAnswer', {
        sessionId: session.id,
        questionId: q.id,
        userAnswer: next.userAnswer,
        timeSpentSeconds: next.timeSpentSeconds,
        markedUncertain: next.uncertain,
        markedFavorite: next.favorite,
        errorReasonTag: next.errorReasonTag ?? undefined
      });
    } catch (error) {
      console.warn('[session] error reason failed:', error);
    }
  },

  finish: async () => {
    const state = get();
    const session = state.session;
    if (session === null) return null;
    try {
      const res = await invoke('session:finish', { sessionId: session.id });
      set({ finished: res });
      return res;
    } catch (error) {
      console.error('[session] finish failed:', error);
      return null;
    }
  },

  /**
   * 复盘模式查看成绩：会话已交卷，直接用已落库的聚合计数与总用时合成
   * 结果（不再调用 session:finish，避免用主进程时间覆盖原记录）。
   */
  openResult: () => {
    const session = get().session;
    if (session === null) return;
    set({
      finished: {
        sessionId: session.id,
        totalQuestions: session.totalQuestions,
        answeredCount: session.answeredCount,
        correctCount: session.correctCount,
        totalTimeSeconds: session.totalTimeSeconds
      }
    });
  },

  pauseSession: () => {
    const { paused, pausedAtMs, reviewMode, session } = get();
    // 复盘 / 背题模式：会话不可暂停（背题不计时）
    if (reviewMode || session?.studyMode === true) return;
    if (paused || pausedAtMs !== null) return;
    set({ paused: true, pausedAtMs: Date.now() });
  },

  resumeSession: () => {
    const { paused, pausedAtMs, pausedTotalMs, enteredAt } = get();
    if (!paused) return;
    const add = pausedAtMs !== null ? Math.max(0, Date.now() - pausedAtMs) : 0;
    // 本题计时基准顺延暂停段：切题/提交落盘的 delta = now - enteredAt 自动扣除暂停时间，
    // 与顶部计时器（elapsed 减 pausedTotalMs）口径一致；多次暂停多次顺延，数学正确。
    const shifted = enteredAt !== null && add > 0 ? enteredAt + add : enteredAt;
    set({ paused: false, pausedAtMs: null, pausedTotalMs: pausedTotalMs + add, enteredAt: shifted });
  },

  reset: () => {
    set({
      sessionId: null,
      session: null,
      questions: [],
      index: 0,
      perQuestion: {},
      loading: false,
      finished: null,
      enteredAt: null,
      paused: false,
      pausedAtMs: null,
      pausedTotalMs: 0,
      reviewMode: false
    });
  }
}));
