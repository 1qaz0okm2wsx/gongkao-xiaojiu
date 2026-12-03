/**
 * stores/sessionStore.ts — 练习会话状态（提示词 4）。
 * 每道题的作答在切换/提交时经 IPC 增量写入 answer_records（防崩溃丢失）。
 */
import { create } from 'zustand';
import { invoke } from '@renderer/lib/ipc';
import { hasAnswerValue } from '@shared/text';
import {
  isSubjectiveQuestionType,
  type AnswerRecordView,
  type ErrorReasonTag,
  type PracticeSession,
  type Question,
  type SessionFinishRes
} from '@shared/types';

export interface PerQuestionState {
  userAnswer: string | readonly string[] | null;
  submitted: boolean;
  /** 真题卷延期判分：已答但未判分，交卷前不显示对错/解析，可修改答案 */
  deferred: boolean;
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
  /** 最近一次写库/交卷失败的可展示原因（页面顶部提示；成功后清空） */
  actionError: string | null;

  loadSession: (sessionId: string) => Promise<boolean>;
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
  clearActionError: () => void;
  reset: () => void;
}

function emptyQuestionState(): PerQuestionState {
  return {
    userAnswer: null,
    submitted: false,
    deferred: false,
    isCorrect: null,
    correctAnswer: null,
    timeSpentSeconds: 0,
    uncertain: false,
    favorite: false,
    errorReasonTag: null
  };
}

/**
 * 非显式提交路径（切题、收藏、存疑、错因）绝不能把答案发给主进程：
 * 主进程按「userAnswer 是否有值」判断本次是否真正作答。若把已提交的旧答案再发一次，
 * 会把该记录的 answered_at 刷新为当前时间，使旧会话的错题重新变成「最近一次作答」，
 * 从而把已订正的题重新拉回错题本，并打乱收藏/存疑的时间筛选。
 * 只有 submitCurrent 走显式提交，才发送真实答案。
 */
function answerForSave(): null {
  return null;
}

/** 从服务端记录恢复每题状态（correctAnswer 直接取题库答案，解析面板恢复后立即可用） */
function hydrate(
  questions: Question[],
  records: AnswerRecordView[],
  flags: Record<string, { favorite: boolean; uncertain: boolean }> = {},
  examMode = false
): Record<string, PerQuestionState> {
  const map: Record<string, PerQuestionState> = {};
  for (const q of questions) {
    map[q.id] = {
      ...emptyQuestionState(),
      favorite: flags[q.id]?.favorite ?? false,
      uncertain: flags[q.id]?.uncertain ?? false
    };
  }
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
    const subjective = q !== undefined && isSubjectiveQuestionType(q.type);
    const graded = r.isCorrect !== null || r.gradedAt !== null;
    const deferred = examMode && !graded && hasAnswerValue(r.userAnswer);
    map[qid] = {
      userAnswer: r.userAnswer,
      submitted: graded || deferred || (subjective && hasAnswerValue(r.userAnswer)),
      deferred,
      isCorrect: r.isCorrect,
      correctAnswer:
        questions.find((q) => q.id === qid)?.correctAnswer ?? null,
      timeSpentSeconds: r.timeSpentSeconds,
      uncertain: flags[qid]?.uncertain ?? r.markedUncertain,
      favorite: flags[qid]?.favorite ?? r.markedFavorite,
      errorReasonTag: r.errorReasonTag
    };
  }
  return map;
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message.trim();
  return typeof error === 'string' && error.trim() !== '' ? error.trim() : '未知错误';
}

/**
 * 标记类请求的字段版本号。
 * 收藏/存疑/错因失败时只能回滚本次操作的字段；若用户在该请求期间又改了同一字段，
 * 旧请求失败不能覆盖更新的值。
 */
const fieldMutationVersions = new Map<string, number>();

function fieldMutationKey(sessionId: string, questionId: string, field: string): string {
  return `${sessionId}:${questionId}:${field}`;
}

function beginFieldMutation(sessionId: string, questionId: string, field: string): number {
  const key = fieldMutationKey(sessionId, questionId, field);
  const next = (fieldMutationVersions.get(key) ?? 0) + 1;
  fieldMutationVersions.set(key, next);
  return next;
}

function isLatestFieldMutation(
  sessionId: string,
  questionId: string,
  field: string,
  version: number
): boolean {
  return (fieldMutationVersions.get(fieldMutationKey(sessionId, questionId, field)) ?? 0) === version;
}

/** 会话加载请求序号：同一实例快速切换 sessionId 时丢弃过期响应。 */
let loadSeq = 0;

/** 每题提交中的同步锁：双击选项/连续按 Enter 不能并发提交同一题。 */
const submittingQuestions = new Set<string>();

/** 提交锁按「会话 + 题目」区分：不同会话的同一道题不能互相阻塞。 */
function submitKey(sessionId: string, questionId: string): string {
  return `${sessionId}:${questionId}`;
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
  actionError: null,

  loadSession: async (sessionId) => {
    const seq = ++loadSeq;
    set({ loading: true, sessionId, finished: null, actionError: null });
    try {
      const res = await invoke('session:get', { id: sessionId });
      if (seq !== loadSeq) return false;
      const perQuestion = hydrate(
        res.questions,
        res.records,
        res.flags,
        res.session.gradingMode === 'deferred' &&
          res.session.finishedAt === null &&
          !res.session.studyMode
      );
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
        // 暂停状态由主进程持久化：离开做题页/重开应用后仍能恢复暂停界面与累计时长
        paused: typeof res.session.pausedAt === 'number',
        pausedAtMs: typeof res.session.pausedAt === 'number' ? res.session.pausedAt : null,
        pausedTotalMs: res.session.pausedTotalMs ?? 0,
        // 已交卷的会话重开 → 只读复盘：不计时、不可再作答
        reviewMode: res.session.finishedAt !== null,
        loading: false
      });
      return true;
    } catch (error) {
      console.error('[session] load failed:', error);
      if (seq === loadSeq) {
        set({ loading: false, actionError: `加载会话失败：${describeError(error)}` });
      }
      return false;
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
    // 延期判分题允许交卷前修改答案；此时切题/答题卡跳转必须把修改后的答案
    // 一起落库，否则交卷仍按旧答案判分，finish 后界面还会被旧值覆盖。
    const persistDeferred =
      state.session.gradingMode === 'deferred' &&
      state.session.finishedAt === null &&
      !state.session.studyMode &&
      mergedForSave.deferred;
    const persistClear = persistDeferred && !hasAnswerValue(mergedForSave.userAnswer);
    try {
      await invoke('session:saveAnswer', {
        sessionId: state.session.id,
        questionId: currentQ.id,
        userAnswer: persistDeferred ? mergedForSave.userAnswer : answerForSave(),
        deferGrading: persistDeferred,
        clearAnswer: persistClear,
        timeSpentSeconds: mergedForSave.timeSpentSeconds,
        markedUncertain: mergedForSave.uncertain,
        markedFavorite: mergedForSave.favorite,
        errorReasonTag: mergedForSave.errorReasonTag,
        // 切题不是显式切换标记：不得刷新全局 favoriteAt/uncertainAt
        favoriteChanged: false,
        uncertainChanged: false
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
    // 提交请求在途时不接受新的选项：否则响应回来会用「提交时的旧答案」覆盖刚点的选项。
    if (state.session !== null && submittingQuestions.has(submitKey(state.session.id, q.id))) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    if (per.submitted && !per.deferred) return;
    set({ perQuestion: { ...state.perQuestion, [q.id]: { ...per, userAnswer: letter } } });
  },

  toggleMultiOption: (letter) => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    if (q === undefined) return;
    if (state.session !== null && submittingQuestions.has(submitKey(state.session.id, q.id))) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    if (per.submitted && !per.deferred) return;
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
    if (state.session !== null && submittingQuestions.has(submitKey(state.session.id, q.id))) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    // 已提交的文本答案不可再改（UI 已 disable，store 层再兜底一次）
    if (per.submitted && !per.deferred) return;
    set({ perQuestion: { ...state.perQuestion, [q.id]: { ...per, userAnswer: text } } });
  },

  submitCurrent: async () => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return false;
    const q = state.questions[state.index];
    const session = state.session;
    if (q === undefined || session === null) return false;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    const lockKey = submitKey(session.id, q.id);
    if ((per.submitted && !per.deferred) || submittingQuestions.has(lockKey)) return false;
    // 空提交拦截：未作答不允许提交（主进程对空答案也不判分，避免把没做过的题记成答错）
    if (!hasAnswerValue(per.userAnswer)) return false;

    const deferGrading =
      session.gradingMode === 'deferred' && session.finishedAt === null && !session.studyMode;
    const delta =
      state.enteredAt !== null ? Math.max(0, Math.round((Date.now() - state.enteredAt) / 1000)) : 0;
    submittingQuestions.add(lockKey);
    try {
      const res = await invoke('session:saveAnswer', {
        sessionId: session.id,
        questionId: q.id,
        userAnswer: per.userAnswer,
        deferGrading,
        // 提交只写本题作答；收藏/存疑的时间戳由显式切换维护，提交不应刷新
        favoriteChanged: false,
        uncertainChanged: false,
        timeSpentSeconds: per.timeSpentSeconds + delta,
        markedUncertain: per.uncertain,
        markedFavorite: per.favorite,
        errorReasonTag: per.errorReasonTag
      });
      const sentTime = per.timeSpentSeconds + delta;
      // 请求期间用户可能已经切到别的会话：旧响应绝不能写进新会话的 perQuestion/enteredAt。
      if (get().sessionId !== session.id) return true;
      set((prev) => {
        if (prev.sessionId !== session.id) return prev;
        // 请求期间用户可能点了收藏/不确定/错因：以最新状态为准合并，
        // 不能拿 await 前的旧 perQuestion 快照覆盖，否则 DB 与界面会不一致。
        const latest = prev.perQuestion[q.id] ?? per;
        return {
          // 提交成功即重置本题计时基准：思考时间已经在上面的 delta 里落库，
          // 若继续沿用旧 enteredAt，切题时会再把同一段时长计入一次（本题用时翻倍）。
          // 只在仍停留在提交题时重置计时基准；用户已翻到下一题时不能把新题起点推后。
          enteredAt: prev.questions[prev.index]?.id === q.id ? Date.now() : prev.enteredAt,
          actionError: null,
          perQuestion: {
            ...prev.perQuestion,
            [q.id]: {
              ...latest,
              // 答案以实际提交给主进程的那一份为准（判分结果对应它）
              userAnswer: per.userAnswer,
              submitted: true,
              deferred: deferGrading,
              isCorrect: res.isCorrect,
              correctAnswer: res.correctAnswer,
              timeSpentSeconds: Math.max(latest.timeSpentSeconds, sentTime)
            }
          }
        };
      });
      // 刷新会话计数（答题卡用）：轻量 summary 通道，避免每次提交全量拉题目与记录。
      // summary 失败不能把已经成功的提交判成失败（否则 Enter 流程会误以为没提交而重复提交）。
      try {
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
      } catch (error) {
        console.warn('[session] summary refresh failed:', error);
      }
      return true;
    } catch (error) {
      console.error('[session] submit failed:', error);
      if (get().sessionId === session.id) {
        set({ actionError: `提交失败：${describeError(error)}` });
      }
      return false;
    } finally {
      submittingQuestions.delete(lockKey);
    }
  },

  toggleUncertain: async () => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    const session = state.session;
    if (q === undefined || session === null) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    const version = beginFieldMutation(session.id, q.id, 'uncertain');
    const next = { ...per, uncertain: !per.uncertain };
    set({ perQuestion: { ...state.perQuestion, [q.id]: next }, actionError: null });
    try {
      await invoke('session:saveAnswer', {
        sessionId: session.id,
        questionId: q.id,
        userAnswer: answerForSave(),
        timeSpentSeconds: next.timeSpentSeconds,
        markedUncertain: next.uncertain,
        markedFavorite: next.favorite,
        errorReasonTag: next.errorReasonTag,
        uncertainChanged: true,
        // 只切换了存疑，不刷新收藏时间
        favoriteChanged: false
      });
    } catch (error) {
      console.warn('[session] uncertain toggle failed:', error);
      if (get().sessionId !== session.id) return;
      if (!isLatestFieldMutation(session.id, q.id, 'uncertain', version)) return;
      set((prev) => {
        const current = prev.perQuestion[q.id];
        if (current === undefined) return prev;
        return {
          perQuestion: {
            ...prev.perQuestion,
            [q.id]: { ...current, uncertain: per.uncertain }
          },
          actionError: `保存「不确定」标记失败：${describeError(error)}`
        };
      });
    }
  },

  toggleFavorite: async () => {
    const state = get();
    if (state.paused || state.reviewMode || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    const session = state.session;
    if (q === undefined || session === null) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    const version = beginFieldMutation(session.id, q.id, 'favorite');
    const next = { ...per, favorite: !per.favorite };
    set({ perQuestion: { ...state.perQuestion, [q.id]: next }, actionError: null });
    try {
      await invoke('session:saveAnswer', {
        sessionId: session.id,
        questionId: q.id,
        userAnswer: answerForSave(),
        timeSpentSeconds: next.timeSpentSeconds,
        markedUncertain: next.uncertain,
        markedFavorite: next.favorite,
        errorReasonTag: next.errorReasonTag,
        favoriteChanged: true,
        // 只切换了收藏，不刷新存疑时间
        uncertainChanged: false
      });
    } catch (error) {
      console.warn('[session] favorite toggle failed:', error);
      if (get().sessionId !== session.id) return;
      if (!isLatestFieldMutation(session.id, q.id, 'favorite', version)) return;
      set((prev) => {
        const current = prev.perQuestion[q.id];
        if (current === undefined) return prev;
        return {
          perQuestion: {
            ...prev.perQuestion,
            [q.id]: { ...current, favorite: per.favorite }
          },
          actionError: `保存收藏失败：${describeError(error)}`
        };
      });
    }
  },

  setErrorReason: async (tag) => {
    const state = get();
    if (state.paused || state.session?.studyMode === true) return;
    const q = state.questions[state.index];
    const session = state.session;
    if (q === undefined || session === null) return;
    const per = state.perQuestion[q.id] ?? emptyQuestionState();
    const version = beginFieldMutation(session.id, q.id, 'errorReasonTag');
    const next = { ...per, errorReasonTag: per.errorReasonTag === tag ? null : tag };
    set({ perQuestion: { ...state.perQuestion, [q.id]: next }, actionError: null });
    try {
      if (state.reviewMode) {
        // 已交卷复盘：只改错因标记，不经过 saveAnswer（后者会拒绝 finished 会话）。
        await invoke('session:setErrorReason', {
          sessionId: session.id,
          questionId: q.id,
          errorReasonTag: next.errorReasonTag as ErrorReasonTag | null
        });
      } else {
        await invoke('session:saveAnswer', {
          sessionId: session.id,
          questionId: q.id,
          userAnswer: answerForSave(),
          timeSpentSeconds: next.timeSpentSeconds,
          markedUncertain: next.uncertain,
          markedFavorite: next.favorite,
          errorReasonTag: next.errorReasonTag,
          favoriteChanged: false,
          uncertainChanged: false
        });
      }
    } catch (error) {
      console.warn('[session] error reason failed:', error);
      if (get().sessionId !== session.id) return;
      if (!isLatestFieldMutation(session.id, q.id, 'errorReasonTag', version)) return;
      set((prev) => {
        const current = prev.perQuestion[q.id];
        if (current === undefined) return prev;
        return {
          perQuestion: {
            ...prev.perQuestion,
            [q.id]: { ...current, errorReasonTag: per.errorReasonTag }
          },
          actionError: `保存错因标记失败：${describeError(error)}`
        };
      });
    }
  },

  finish: async () => {
    const state = get();
    const session = state.session;
    if (session === null) return null;
    try {
      // 延期判分：交卷前把当前题最后一刻的修改也落库，避免用户改完直接交卷
      // 仍按上一次确认的旧答案判分。
      const currentQuestion = state.questions[state.index];
      const currentPer =
        currentQuestion === undefined ? undefined : state.perQuestion[currentQuestion.id];
      if (
        currentQuestion !== undefined &&
        currentPer !== undefined &&
        currentPer.deferred &&
        session.gradingMode === 'deferred' &&
        session.finishedAt === null &&
        !session.studyMode
      ) {
        const clearAnswer = !hasAnswerValue(currentPer.userAnswer);
        await invoke('session:saveAnswer', {
          sessionId: session.id,
          questionId: currentQuestion.id,
          userAnswer: clearAnswer ? null : currentPer.userAnswer,
          deferGrading: true,
          clearAnswer,
          timeSpentSeconds: currentPer.timeSpentSeconds,
          markedUncertain: currentPer.uncertain,
          markedFavorite: currentPer.favorite,
          errorReasonTag: currentPer.errorReasonTag,
          favoriteChanged: false,
          uncertainChanged: false
        });
      }
      const currentPauseMs =
        state.paused && state.pausedAtMs !== null
          ? Math.max(0, Date.now() - state.pausedAtMs)
          : 0;
      const res = await invoke('session:finish', {
        sessionId: session.id,
        pausedTotalMs: state.pausedTotalMs + currentPauseMs
      });
      // 交卷结果必须合并回 session：复盘计时/“查看成绩”直接读 session 的聚合字段；
      // 只存 finished 会让交卷后立即复盘显示 00:00 与旧计数。
      if (get().sessionId !== session.id) return res;
      // 真题卷交卷时主进程统一判分：重新 hydrate 一次，结果页的逐题对错/错题清单
      // 才能拿到 gradePendingAnswers 后的 isCorrect，而不是答题阶段的 null。
      const hadDeferred = Object.values(get().perQuestion).some((per) => per.deferred);
      let reloaded = true;
      if (hadDeferred) {
        reloaded = await get().loadSession(session.id);
        if (get().sessionId !== session.id) return res;
      }
      set((prev) => ({
        finished: res,
        actionError: reloaded
          ? null
          : '成绩已保存，但逐题解析刷新失败；请返回练习历史重新打开本场复盘。',
        session:
          prev.session === null
            ? null
            : {
                ...prev.session,
                totalQuestions: res.totalQuestions,
                answeredCount: res.answeredCount,
                correctCount: res.correctCount,
                totalTimeSeconds: res.totalTimeSeconds,
                finishedAt: Date.now()
              }
      }));
      return res;
    } catch (error) {
      console.error('[session] finish failed:', error);
      if (get().sessionId === session.id) {
        set({ actionError: `交卷失败：${describeError(error)}` });
      }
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
    const judgedCount = Object.values(get().perQuestion).filter(
      (per) => per.submitted && per.isCorrect !== null
    ).length;
    set({
      finished: {
        sessionId: session.id,
        totalQuestions: session.totalQuestions,
        answeredCount: session.answeredCount,
        correctCount: session.correctCount,
        judgedCount,
        totalTimeSeconds: session.totalTimeSeconds
      }
    });
  },

  clearActionError: () => set({ actionError: null }),

  pauseSession: () => {
    const { paused, pausedAtMs, reviewMode, session } = get();
    // 复盘 / 背题模式：会话不可暂停（背题不计时）
    if (reviewMode || session?.studyMode === true) return;
    if (paused || pausedAtMs !== null) return;
    const at = Date.now();
    set({ paused: true, pausedAtMs: at });
    if (session !== null) {
      void invoke('session:setPaused', { id: session.id, paused: true }).catch((error) => {
        console.warn('[session] persist pause failed:', error);
      });
    }
  },

  resumeSession: () => {
    const { paused, pausedAtMs, pausedTotalMs, enteredAt, session } = get();
    if (!paused) return;
    const now = Date.now();
    const add = pausedAtMs !== null ? Math.max(0, now - pausedAtMs) : 0;
    // 本题计时基准顺延暂停段：切题/提交落盘的 delta = now - enteredAt 自动扣除暂停时间，
    // 与顶部计时器（elapsed 减 pausedTotalMs）口径一致；多次暂停多次顺延，数学正确。
    const shifted = enteredAt !== null && add > 0 ? enteredAt + add : enteredAt;
    set({ paused: false, pausedAtMs: null, pausedTotalMs: pausedTotalMs + add, enteredAt: shifted });
    if (session !== null) {
      void invoke('session:setPaused', { id: session.id, paused: false }).catch((error) => {
        console.warn('[session] persist resume failed:', error);
      });
    }
  },

  reset: () => {
    loadSeq += 1;
    submittingQuestions.clear();
    fieldMutationVersions.clear();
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
      reviewMode: false,
      actionError: null
    });
  }
}));
