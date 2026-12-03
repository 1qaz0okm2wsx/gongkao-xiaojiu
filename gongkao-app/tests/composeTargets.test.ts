import { describe, expect, it } from 'vitest';
import { composePathForModule } from '../src/renderer/src/lib/composeTargets';

describe('composePathForModule', () => {
  it('行测弱项进入行测组卷页并预选模块', () => {
    expect(composePathForModule('verbal')).toBe('/compose?module=verbal');
    expect(composePathForModule('data_analysis')).toBe('/compose?module=data_analysis');
  });

  it('申论弱项回到首页申论页签，由固定 5 题弹窗组卷', () => {
    expect(composePathForModule('shenlun_summary')).toBe('/home?section=shenlun&compose=1');
    expect(composePathForModule('shenlun_essay')).toBe('/home?section=shenlun&compose=1');
  });
});
