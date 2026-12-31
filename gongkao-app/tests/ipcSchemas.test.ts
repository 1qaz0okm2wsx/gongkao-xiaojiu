/**
 * tests/ipcSchemas.test.ts — IPC Zod 校验层的关键字段保留测试。
 *
 * 背景：Zod 的 object 默认会 strip 未声明字段；composeAndStart 用 intersection
 * 拼接 ComposeConfig 与 { durationSeconds, gradingMode }，一旦漏声明，字段会被静默丢弃，
 * 表现为「界面选了倒计时，但实际不生效」——正是 PITFALLS P1 那类无报错失效。
 * P2-54：已移除的背题模式 studyMode 入参不再保留（旧客户端多传会被 strip）。
 */
import { describe, expect, it } from 'vitest';
import { reqSchemas } from '@main/ipc/schemas';

describe('IPC Zod 校验：新字段不被静默 strip', () => {
  it('session:start 移除废弃的 studyMode 入参（旧客户端多传被 strip）', () => {
    const parsed = reqSchemas['session:start'].parse({
      mode: 'paper',
      title: '做题测试',
      questionIds: ['q1'],
      studyMode: true
    });
    expect('studyMode' in parsed).toBe(false);
  });

  it('paper:composeAndStart 保留 ComposeConfig 与 durationSeconds；studyMode 被 strip', () => {
    const parsed = reqSchemas['paper:composeAndStart'].parse({
      mode: 'module_balance',
      moduleCounts: { verbal: 5 },
      seed: 42,
      durationSeconds: 600,
      studyMode: true
    });
    expect(parsed.mode).toBe('module_balance');
    expect('studyMode' in parsed).toBe(false);
    expect(parsed.durationSeconds).toBe(600);
    if (parsed.mode === 'module_balance') {
      expect(parsed.moduleCounts['verbal']).toBe(5);
      expect(parsed.seed).toBe(42);
    }
  });

  it('paper:startSource 保留 durationSeconds；studyMode 被 strip', () => {
    const parsed = reqSchemas['paper:startSource'].parse({
      source: '2024 国考',
      durationSeconds: 600,
      studyMode: true
    });
    expect(parsed.durationSeconds).toBe(600);
    expect('studyMode' in parsed).toBe(false);
  });

  it('drill:start 只接受 id，studyMode 被 strip', () => {
    const parsed = reqSchemas['drill:start'].parse({ id: 'd1', studyMode: true });
    expect(parsed).toEqual({ id: 'd1' });
  });

  it('session:start 保留 collectionKind', () => {
    const parsed = reqSchemas['session:start'].parse({
      mode: 'special_drill',
      title: '错题练习',
      questionIds: ['q1'],
      collectionKind: 'wrong'
    });
    expect(parsed.collectionKind).toBe('wrong');
  });

  it('question:list 保留错题本的 wrongAutoRemove（否则「保留」与开关都被 strip）', () => {
    const parsed = reqSchemas['question:list'].parse({
      page: 1,
      pageSize: 20,
      filters: { wrongOnly: true, knowledgeKind: 'wrong', wrongAutoRemove: false }
    });
    expect(parsed.filters.wrongAutoRemove).toBe(false);
  });

  it('session:startByScope 保留 order 与 wrongAutoRemove（studyMode 被 strip）', () => {
    const parsed = reqSchemas['session:startByScope'].parse({
      kind: 'wrong',
      order: 'recent_wrong',
      studyMode: true,
      wrongAutoRemove: false
    });
    expect(parsed.order).toBe('recent_wrong');
    expect('studyMode' in parsed).toBe(false);
    expect(parsed.wrongAutoRemove).toBe(false);
  });

  it('session:delete 接受批量 id 并拒绝空数组', () => {
    expect(reqSchemas['session:delete'].parse({ ids: ['a', 'b'] }).ids).toEqual(['a', 'b']);
    expect(() => reqSchemas['session:delete'].parse({ ids: [] })).toThrow();
  });

  it('paper:compose 的 real_paper 保留 order=module', () => {
    const parsed = reqSchemas['paper:compose'].parse({
      mode: 'real_paper',
      source: '2024 省考',
      order: 'module'
    });
    if (parsed.mode !== 'real_paper') throw new Error('mode 被改变');
    expect(parsed.order).toBe('module');
  });

  it('session:list 保留练习历史筛选（kind / sinceMs / untilMs）', () => {
    const parsed = reqSchemas['session:list'].parse({
      page: 1,
      pageSize: 20,
      kind: 'drill',
      sinceMs: 1_700_000_000_000,
      untilMs: 1_800_000_000_000
    });
    expect(parsed.kind).toBe('drill');
    expect(parsed.sinceMs).toBe(1_700_000_000_000);
    expect(parsed.untilMs).toBe(1_800_000_000_000);
  });

  /**
   * 回归保护：背题模式已于 schema v14 移除，kind='study' 必须被拒绝而不是
   * 「接受但恒返回空集」——后者是契约欺骗，调用方无法区分「没有背题场次」和「功能已删除」。
   */
  it("session:list 拒绝已移除的 kind='study'", () => {
    expect(() =>
      reqSchemas['session:list'].parse({ page: 1, pageSize: 20, kind: 'study' })
    ).toThrow();
  });

  /**
   * 关闭保存失败后的动作只有两个：retry（重试保存）与 forceQuit（明确不保存退出）。
   * 默认动作「点 X」由主进程直接最小化，不经过这里，避免渲染层误传未知动作导致退出。
   */
  it('app:closeRecovery 只接受 retry / forceQuit', () => {
    expect(reqSchemas['app:closeRecovery'].parse({ action: 'retry' })).toEqual({ action: 'retry' });
    expect(reqSchemas['app:closeRecovery'].parse({ action: 'forceQuit' })).toEqual({
      action: 'forceQuit'
    });
    expect(() => reqSchemas['app:closeRecovery'].parse({ action: 'quit' })).toThrow();
    expect(() => reqSchemas['app:closeRecovery'].parse({ action: 'retry', extra: 1 })).toThrow();
  });
});
