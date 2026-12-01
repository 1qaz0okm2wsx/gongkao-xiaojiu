/**
 * tests/sessionStore.test.ts — 暂停计时口径单测（fake timers）：
 * 恢复暂停时 enteredAt 顺延暂停段，保证切题/提交落盘的 delta 不把暂停时间算进当题用时
 * （与顶部计时器 elapsed 减 pausedTotalMs 口径一致）。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@renderer/lib/ipc', () => ({ invoke: vi.fn(async () => ({})) }));

import { invoke } from '@renderer/lib/ipc';
import { useSessionStore } from '@renderer/stores/sessionStore';

describe('暂停计时口径（sessionStore 单测）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    // 干净会话状态：enteredAt=0，未暂停
    useSessionStore.setState({
      sessionId: 's-test',
      session: null,
      questions: [],
      index: 0,
      perQuestion: {},
      loading: false,
      finished: null,
      enteredAt: 0,
      paused: false,
      pausedAtMs: null,
      pausedTotalMs: 0,
      reviewMode: false
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('恢复暂停后 enteredAt 顺延暂停段、pausedTotalMs 累加', () => {
    const s = useSessionStore;
    // 做 30s 后暂停
    vi.advanceTimersByTime(30_000);
    s.getState().pauseSession();
    expect(s.getState().pausedAtMs).toBe(30_000);
    // 暂停 5 分钟后恢复
    vi.advanceTimersByTime(300_000);
    s.getState().resumeSession();
    // 本题计时基准顺延 5 分钟：T0(0) + 300000 = 300000 → 后续 delta = now - enteredAt 只计做题时间
    expect(s.getState().enteredAt).toBe(300_000);
    expect(s.getState().pausedTotalMs).toBe(300_000);
    expect(s.getState().paused).toBe(false);
    // 恢复后再做 20s：切题 delta = 30s + 20s = 50s（只计做题，不含暂停 5 分钟）
    vi.advanceTimersByTime(20_000);
    expect(Date.now() - (s.getState().enteredAt ?? 0)).toBe(50_000);
  });

  it('多次暂停逐段顺延，未暂停时 resume 不动作', () => {
    const s = useSessionStore;
    vi.advanceTimersByTime(10_000);
    s.getState().pauseSession();
    vi.advanceTimersByTime(60_000);
    s.getState().resumeSession();
    // 基准顺延：原 enteredAt(0) + 暂停段 60s = 60000（此刻做题累计 10s）
    expect(s.getState().enteredAt).toBe(60_000);
    // 第二次暂停 90s
    vi.advanceTimersByTime(5_000);
    s.getState().pauseSession();
    vi.advanceTimersByTime(90_000);
    s.getState().resumeSession();
    expect(s.getState().enteredAt).toBe(150_000);
    expect(s.getState().pausedTotalMs).toBe(150_000);
    // delta 语义检验：now - enteredAt = 做题累计 10s + 5s = 15s（暂停 150s 全部剔除）
    vi.advanceTimersByTime(1_000);
    expect(Date.now() - (s.getState().enteredAt ?? 0)).toBe(16_000);
    // 未暂停状态下重复 resume 无副作用
    s.getState().resumeSession();
    expect(s.getState().enteredAt).toBe(150_000);
    expect(s.getState().pausedTotalMs).toBe(150_000);
  });

  it('复盘模式：作答动作全部拦截、翻题只读、暂停无效、openResult 合成成绩', () => {
    const s = useSessionStore;
    const question = {
      id: 'q-1',
      type: 'single_choice' as const,
      stem: '题干',
      options: { A: '甲', B: '乙' },
      correctAnswer: ['A'] as const,
      explanation: '',
      module: 'verbal' as const,
      subModule: '主旨概括',
      difficulty: 2,
      source: '',
      year: 2025,
      hasImages: false,
      imageCount: 0,
      cognitiveLevel: null,
      material: null,
      groupId: null,
      fingerprint: 'fp-1',
      tags: [],
      createdAt: 0,
      updatedAt: 0
    };
    s.setState({
      sessionId: 's-review',
      session: {
        id: 's-review',
        mode: 'sequential' as const,
        title: '已交卷的练习',
        paperConfig: null,
        startedAt: 0,
        finishedAt: 100_000,
        totalQuestions: 1,
        answeredCount: 1,
        correctCount: 1,
        totalTimeSeconds: 120,
        durationSeconds: null,
        studyMode: false
      },
      questions: [question],
      index: 0,
      perQuestion: {
        'q-1': {
          userAnswer: ['A'],
          submitted: true,
          isCorrect: true,
          correctAnswer: ['A'],
          timeSpentSeconds: 120,
          uncertain: false,
          favorite: false,
          errorReasonTag: null
        }
      },
      loading: false,
      finished: null,
      enteredAt: 0,
      paused: false,
      pausedAtMs: null,
      pausedTotalMs: 0,
      reviewMode: true
    });

    // 作答类动作全部被拦截：状态不变
    s.getState().selectOption('B');
    expect(s.getState().perQuestion['q-1']?.userAnswer).toEqual(['A']);
    void s.getState().submitCurrent();
    expect(s.getState().perQuestion['q-1']?.submitted).toBe(true);
    void s.getState().toggleUncertain();
    expect(s.getState().perQuestion['q-1']?.uncertain).toBe(false);
    void s.getState().toggleFavorite();
    expect(s.getState().perQuestion['q-1']?.favorite).toBe(false);
    // 暂停在复盘模式无意义
    s.getState().pauseSession();
    expect(s.getState().paused).toBe(false);

    // 翻题仍可用（只读浏览），且不触发落盘写
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockClear();
    void s.getState().setCurrentIndex(0);
    expect(s.getState().index).toBe(0);
    expect(invokeMock).not.toHaveBeenCalled();

    // openResult 用落库计数合成成绩（不调用主进程）
    s.getState().openResult();
    const finished = s.getState().finished;
    expect(finished).not.toBeNull();
    expect(finished?.sessionId).toBe('s-review');
    expect(finished?.totalQuestions).toBe(1);
    expect(finished?.answeredCount).toBe(1);
    expect(finished?.correctCount).toBe(1);
    expect(finished?.totalTimeSeconds).toBe(120);
    expect(invokeMock).not.toHaveBeenCalled();
  });
  it('快速连续切题：index 立即前进，不因异步落盘回到旧题', () => {
    const s = useSessionStore;
    const makeQuestion = (id: string): never =>
      ({
        id,
        type: 'single_choice',
        stem: id,
        options: { A: '甲', B: '乙' },
        correctAnswer: ['A'],
        explanation: '解析',
        module: 'verbal',
        subModule: '主旨概括',
        difficulty: 2,
        source: '',
        year: 2025,
        hasImages: false,
        imageCount: 0,
        cognitiveLevel: null,
        material: null,
        groupId: null,
        fingerprint: `fp-${id}`,
        tags: [],
        createdAt: 0,
        updatedAt: 0
      }) as never;
    s.setState({
      sessionId: 's-nav',
      session: {
        id: 's-nav',
        mode: 'sequential',
        title: '切题',
        paperConfig: null,
        startedAt: 0,
        finishedAt: null,
        totalQuestions: 2,
        answeredCount: 0,
        correctCount: 0,
        totalTimeSeconds: 0,
        durationSeconds: null,
        studyMode: false
      },
      questions: [makeQuestion('q-1'), makeQuestion('q-2'), makeQuestion('q-3')],
      perQuestion: {},
      index: 0,
      enteredAt: 0,
      reviewMode: false,
      loading: false,
      finished: null,
      paused: false
    });
    void s.getState().setCurrentIndex(1);
    expect(s.getState().index).toBe(1);
    void s.getState().setCurrentIndex(2);
    expect(s.getState().index).toBe(2);
  });

  it('提交期间点收藏：提交结果按最新状态合并，不覆盖收藏', async () => {
    const s = useSessionStore;
    const invokeMock = vi.mocked(invoke);
    const resolvers: Array<(value: unknown) => void> = [];
    invokeMock.mockImplementation(((channel: string) => {
      if (channel === 'session:saveAnswer') {
        return new Promise((resolve) => resolvers.push(resolve));
      }
      if (channel === 'session:summary') {
        return Promise.resolve({
          sessionId: 's-submit',
          totalQuestions: 1,
          answeredCount: 1,
          correctCount: 1,
          finishedAt: null
        });
      }
      return Promise.resolve({});
    }) as never);

    const question = {
      id: 'q-submit',
      type: 'single_choice',
      stem: '提交合并',
      options: { A: '甲', B: '乙' },
      correctAnswer: ['A'],
      explanation: '解析',
      module: 'verbal',
      subModule: '主旨概括',
      difficulty: 2,
      source: '',
      year: 2025,
      hasImages: false,
      imageCount: 0,
      cognitiveLevel: null,
      material: null,
      groupId: null,
      fingerprint: 'fp-submit',
      tags: [],
      createdAt: 0,
      updatedAt: 0
    } as never;
    s.setState({
      sessionId: 's-submit',
      session: {
        id: 's-submit',
        mode: 'sequential',
        title: '提交',
        paperConfig: null,
        startedAt: 0,
        finishedAt: null,
        totalQuestions: 1,
        answeredCount: 0,
        correctCount: 0,
        totalTimeSeconds: 0,
        durationSeconds: null,
        studyMode: false
      },
      questions: [question],
      perQuestion: {
        'q-submit': {
          userAnswer: ['A'],
          submitted: false,
          isCorrect: null,
          correctAnswer: null,
          timeSpentSeconds: 5,
          uncertain: false,
          favorite: false,
          errorReasonTag: null
        }
      },
      index: 0,
      enteredAt: 0,
      reviewMode: false,
      loading: false,
      finished: null,
      paused: false
    });

    const submitting = s.getState().submitCurrent();
    await Promise.resolve();
    void s.getState().toggleFavorite();
    expect(s.getState().perQuestion['q-submit']?.favorite).toBe(true);
    resolvers[0]?.({ isCorrect: true, correctAnswer: ['A'], redoCount: 0 });
    await submitting;
    const per = s.getState().perQuestion['q-submit'];
    expect(per?.submitted).toBe(true);
    expect(per?.favorite).toBe(true);
  });

  it('未确认多选题草稿：切题/收藏只保存标记，不提交答案判分', async () => {
    const s = useSessionStore;
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockClear();
    invokeMock.mockImplementation(async () => ({}) as never);
    const question = {
      id: 'q-draft',
      type: 'multiple_choice',
      stem: '未确认草稿',
      options: { A: '甲', B: '乙', C: '丙', D: '丁' },
      correctAnswer: ['A', 'B'],
      explanation: '解析',
      module: 'verbal',
      subModule: '主旨概括',
      difficulty: 2,
      source: '',
      year: 2025,
      hasImages: false,
      imageCount: 0,
      cognitiveLevel: null,
      material: null,
      groupId: null,
      fingerprint: 'fp-draft',
      tags: [],
      createdAt: 0,
      updatedAt: 0
    } as never;
    s.setState({
      sessionId: 's-draft',
      session: {
        id: 's-draft', mode: 'sequential', title: '草稿', paperConfig: null,
        startedAt: 0, finishedAt: null, totalQuestions: 1, answeredCount: 0,
        correctCount: 0, totalTimeSeconds: 0, durationSeconds: null, studyMode: false
      } as never,
      questions: [question],
      perQuestion: {
        'q-draft': {
          userAnswer: ['A'], submitted: false, isCorrect: null, correctAnswer: null,
          timeSpentSeconds: 5, uncertain: false, favorite: false, errorReasonTag: null
        }
      },
      index: 0,
      enteredAt: Date.now() - 2000,
      reviewMode: false,
      loading: false,
      finished: null,
      paused: false
    });
    s.getState().toggleMultiOption('A');
    await s.getState().toggleFavorite();
    const favoriteCall = invokeMock.mock.calls.find((call) => call[0] === 'session:saveAnswer') as
      | [string, { userAnswer: unknown; favoriteChanged?: boolean }]
      | undefined;
    expect(favoriteCall?.[1].userAnswer).toBeNull();
    expect(favoriteCall?.[1].favoriteChanged).toBe(true);
  });

});
