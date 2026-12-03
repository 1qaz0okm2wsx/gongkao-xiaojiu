import { describe, expect, it } from 'vitest';
import { consumeFileToken, issueFileToken } from '@main/services/fileAccessToken';

describe('文件选择凭证', () => {
  it('同一 sender / 路径只能消费一次', () => {
    const token = issueFileToken('C:/tmp/questions.json', 7);
    expect(() => consumeFileToken(token, 'C:/tmp/questions.json', 7)).not.toThrow();
    expect(() => consumeFileToken(token, 'C:/tmp/questions.json', 7)).toThrow(/无效|过期/);
  });

  it('拒绝其他 sender 或其他路径', () => {
    const token1 = issueFileToken('C:/tmp/a.json', 7);
    expect(() => consumeFileToken(token1, 'C:/tmp/a.json', 8)).toThrow(/窗口|路径|凭证/);
    const token2 = issueFileToken('C:/tmp/a.json', 7);
    expect(() => consumeFileToken(token2, 'C:/tmp/b.json', 7)).toThrow(/路径|凭证/);
  });
});