/**
 * tests/debugPort.test.ts — S-11 GONGKAO_DEBUG_PORT 解析与打包态默认禁用（纯函数）。
 */
import { describe, expect, it } from 'vitest';
import { parseDebugPort, resolveDebugPort } from '@main/debugPort';

describe('parseDebugPort', () => {
  it('只接受 1..65535 的纯数字端口', () => {
    expect(parseDebugPort(undefined)).toBeNull();
    expect(parseDebugPort('')).toBeNull();
    expect(parseDebugPort('abc')).toBeNull();
    expect(parseDebugPort(' 9333')).toBeNull();
    expect(parseDebugPort('9333 ')).toBeNull();
    expect(parseDebugPort('0')).toBeNull();
    expect(parseDebugPort('65536')).toBeNull();
    expect(parseDebugPort('70000')).toBeNull();
    expect(parseDebugPort('999999')).toBeNull();
    expect(parseDebugPort('-1')).toBeNull();
    expect(parseDebugPort('1')).toBe(1);
    expect(parseDebugPort('9333')).toBe(9333);
    expect(parseDebugPort('65535')).toBe(65535);
  });
});

describe('resolveDebugPort：开发态可用，打包态默认禁用', () => {
  it('开发态（!isPackaged）按 GONGKAO_DEBUG_PORT 开启', () => {
    expect(resolveDebugPort({ GONGKAO_DEBUG_PORT: '9333' }, false)).toBe(9333);
    expect(resolveDebugPort({}, false)).toBeNull();
    expect(resolveDebugPort({ GONGKAO_DEBUG_PORT: '0' }, false)).toBeNull();
  });

  it('打包态未设置 GONGKAO_DEBUG_ALLOW_PACKAGED=1 时忽略', () => {
    expect(resolveDebugPort({ GONGKAO_DEBUG_PORT: '9333' }, true)).toBeNull();
    expect(
      resolveDebugPort({ GONGKAO_DEBUG_PORT: '9333', GONGKAO_DEBUG_ALLOW_PACKAGED: '0' }, true)
    ).toBeNull();
    expect(
      resolveDebugPort({ GONGKAO_DEBUG_PORT: '9333', GONGKAO_DEBUG_ALLOW_PACKAGED: 'true' }, true)
    ).toBeNull();
  });

  it('打包态显式 GONGKAO_DEBUG_ALLOW_PACKAGED=1 才开启（自动化验证用）', () => {
    expect(
      resolveDebugPort({ GONGKAO_DEBUG_PORT: '9333', GONGKAO_DEBUG_ALLOW_PACKAGED: '1' }, true)
    ).toBe(9333);
    expect(resolveDebugPort({ GONGKAO_DEBUG_ALLOW_PACKAGED: '1' }, true)).toBeNull();
  });
});
