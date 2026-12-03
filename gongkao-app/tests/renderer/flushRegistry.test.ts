/**
 * tests/renderer/flushRegistry.test.ts — 关闭前 flush 必须把失败传出来，
 * 不能让主进程在编辑内容未保存时继续提示“个人数据已完整保存”。
 */
import { describe, expect, it, vi } from 'vitest';
import { flushAllPending, registerFlush } from '@renderer/lib/flushRegistry';

describe('flushRegistry', () => {
  it('全部成功时 ok=true', async () => {
    const off = registerFlush(async () => undefined);
    await expect(flushAllPending()).resolves.toEqual({ ok: true, failures: [] });
    off();
  });

  it('任一回调失败时 ok=false 并保留原因', async () => {
    const off = registerFlush(async () => {
      throw new Error('笔记保存失败');
    });
    const result = await flushAllPending();
    expect(result.ok).toBe(false);
    expect(result.failures).toContain('笔记保存失败');
    off();
  });

  it('回调同步抛错也不会中断其他回调', async () => {
    const second = vi.fn();
    const off1 = registerFlush(() => {
      throw new Error('同步失败');
    });
    const off2 = registerFlush(() => {
      second();
    });
    const result = await flushAllPending();
    expect(result.ok).toBe(false);
    expect(second).toHaveBeenCalledTimes(1);
    off1();
    off2();
  });
});