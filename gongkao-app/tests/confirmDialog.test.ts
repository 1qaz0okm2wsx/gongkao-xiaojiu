/**
 * tests/confirmDialog.test.ts — 全局确认框 Promise 语义（不依赖 DOM）。
 *
 * ConfirmHost 负责渲染/倒计时；本测试保证底层请求不会重复、不会悬挂：
 * - 确认/取消正确结算；
 * - 新确认框会顶掉旧确认框并让旧 Promise 得到 false；
 * - 订阅时能拿到已存在的请求；id 不匹配的结算被忽略。
 */
import { describe, expect, it } from 'vitest';
import {
  confirmDialog,
  settleConfirm,
  subscribeConfirm,
  type ConfirmRequest
} from '@renderer/components/common/confirm';

describe('confirmDialog', () => {
  it('确认返回 true，取消返回 false，并在结算后清空监听器', async () => {
    const seen: Array<ConfirmRequest | null> = [];
    const unsubscribe = subscribeConfirm((request) => seen.push(request));
    try {
      const accepted = confirmDialog({ message: '确定删除？', danger: true });
      const request = seen.at(-1);
      expect(request?.options.message).toBe('确定删除？');
      expect(request?.options.danger).toBe(true);
      if (request === null || request === undefined) throw new Error('没有收到确认请求');
      settleConfirm(request.id, true);
      await expect(accepted).resolves.toBe(true);
      expect(seen.at(-1)).toBeNull();

      const rejected = confirmDialog('取消我');
      const request2 = seen.at(-1);
      if (request2 === null || request2 === undefined) throw new Error('没有收到确认请求');
      settleConfirm(request2.id, false);
      await expect(rejected).resolves.toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('新请求顶掉旧请求，旧 Promise 按取消结算', async () => {
    const unsubscribe = subscribeConfirm(() => undefined);
    try {
      const first = confirmDialog('第一个');
      const second = confirmDialog('第二个');
      await expect(first).resolves.toBe(false);
      const requests: Array<ConfirmRequest | null> = [];
      const unsubscribe2 = subscribeConfirm((request) => requests.push(request));
      const latest = requests.at(-1);
      if (latest === null || latest === undefined) throw new Error('没有收到第二个请求');
      expect(latest.options.message).toBe('第二个');
      settleConfirm(latest.id + 999, true); // 错误 id 不应结算
      settleConfirm(latest.id, true);
      await expect(second).resolves.toBe(true);
      unsubscribe2();
    } finally {
      unsubscribe();
    }
  });
});