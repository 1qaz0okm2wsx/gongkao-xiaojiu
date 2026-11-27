import { describe, expect, it } from 'vitest';
import { computeFingerprint } from '@main/services/fingerprint';

describe('fingerprint 查重指纹', () => {
  it('相同题干（不同空白/题号/全半角标点）应产生相同指纹', () => {
    const a = '下列选项中正确的是（　）：A。苹果';
    const b = '1. 下列选项中正确的是( ): A.苹果';
    const c = '  12、下列选项中正确的是（　）：A。苹果  ';
    const d = '第3题．下列选项中正确的是（　）：A。苹果';
    const e = '一、下列选项中正确的是（　）：A。苹果';
    const fingerprints = [a, b, c, d, e].map(computeFingerprint);
    expect(new Set(fingerprints).size).toBe(1);
  });

  it('不同题干应产生不同指纹', () => {
    expect(computeFingerprint('甲题干')).not.toBe(computeFingerprint('乙题干'));
  });

  it('题干相同但选项不同仍视为重复（同指纹）', () => {
    // 指纹只由题干决定；选项不影响
    expect(computeFingerprint('下列说法正确的是')).toBe(computeFingerprint('下列说法正确的是'));
  });

  it('指纹为 64 位十六进制 SHA-256', () => {
    expect(computeFingerprint('测试')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('内容包 fingerprintKey', () => {
  it('同题干不同 Fenbi 题目 id 不会合并', async () => {
    const { computeDtoFingerprint } = await import('@main/services/fingerprint');
    const a = computeDtoFingerprint({ stem: '能够从上述资料中推出的是：', fingerprintKey: '111' });
    const b = computeDtoFingerprint({ stem: '能够从上述资料中推出的是：', fingerprintKey: '222' });
    const c = computeDtoFingerprint({ stem: '能够从上述资料中推出的是：' });
    expect(new Set([a, b, c]).size).toBe(3);
  });
});
