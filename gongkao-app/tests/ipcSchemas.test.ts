/**
 * tests/ipcSchemas.test.ts — IPC Zod 校验层的关键字段保留测试。
 *
 * 背景：Zod 的 object 默认会 strip 未声明字段；composeAndStart 用 intersection
 * 拼接 ComposeConfig 与 { durationSeconds, studyMode }，一旦漏声明，字段会被静默丢弃，
 * 表现为「界面选了背题 / 倒计时，但实际不生效」——正是 PITFALLS P1 那类无报错失效。
 */
import { describe, expect, it } from 'vitest';
import { reqSchemas } from '@main/ipc/schemas';

describe('IPC Zod 校验：新字段不被静默 strip', () => {
  it('session:start 保留 studyMode', () => {
    const parsed = reqSchemas['session:start'].parse({
      mode: 'paper',
      title: '背题测试',
      questionIds: ['q1'],
      studyMode: true
    });
    expect(parsed.studyMode).toBe(true);
  });

  it('paper:composeAndStart 同时保留 ComposeConfig、durationSeconds 与 studyMode', () => {
    const parsed = reqSchemas['paper:composeAndStart'].parse({
      mode: 'module_balance',
      moduleCounts: { verbal: 5 },
      seed: 42,
      durationSeconds: 600,
      studyMode: true
    });
    expect(parsed.mode).toBe('module_balance');
    expect(parsed.studyMode).toBe(true);
    expect(parsed.durationSeconds).toBe(600);
    if (parsed.mode === 'module_balance') {
      expect(parsed.moduleCounts['verbal']).toBe(5);
      expect(parsed.seed).toBe(42);
    }
  });

  it('paper:startSource 保留 studyMode', () => {
    const parsed = reqSchemas['paper:startSource'].parse({
      source: '2024 国考',
      studyMode: true
    });
    expect(parsed.studyMode).toBe(true);
  });

  it('drill:start 保留 studyMode', () => {
    const parsed = reqSchemas['drill:start'].parse({ id: 'd1', studyMode: true });
    expect(parsed.studyMode).toBe(true);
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

  it('session:startByScope 保留 order 与 studyMode', () => {
    const parsed = reqSchemas['session:startByScope'].parse({
      kind: 'wrong',
      order: 'recent_wrong',
      studyMode: true,
      wrongAutoRemove: false
    });
    expect(parsed.order).toBe('recent_wrong');
    expect(parsed.studyMode).toBe(true);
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
      kind: 'study',
      sinceMs: 1_700_000_000_000,
      untilMs: 1_800_000_000_000
    });
    expect(parsed.kind).toBe('study');
    expect(parsed.sinceMs).toBe(1_700_000_000_000);
    expect(parsed.untilMs).toBe(1_800_000_000_000);
  });
});