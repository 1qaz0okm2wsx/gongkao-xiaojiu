import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  MESSAGES,
  SUPPORTED_LOCALES,
  normalizeLocale,
  translate
} from '@renderer/lib/i18n';

describe('i18n 基础能力', () => {
  it('normalizeLocale：支持 zh-CN / en-US 变体，未知值回退 zh-CN', () => {
    expect(normalizeLocale('zh-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh')).toBe('zh-CN');
    expect(normalizeLocale('en')).toBe('en-US');
    expect(normalizeLocale('en-US')).toBe('en-US');
    expect(normalizeLocale('en-GB')).toBe('en-US');
    expect(normalizeLocale('fr-FR')).toBe('zh-CN');
    expect(normalizeLocale(null)).toBe('zh-CN');
    expect(normalizeLocale(123)).toBe('zh-CN');
  });

  it('zh-CN / en-US 词典 key 完全一致', () => {
    const zh = Object.keys(MESSAGES['zh-CN']).sort();
    const en = Object.keys(MESSAGES['en-US']).sort();
    expect(en).toEqual(zh);
    expect(SUPPORTED_LOCALES).toEqual(['zh-CN', 'en-US']);
    expect(DEFAULT_LOCALE).toBe('zh-CN');
    for (const key of zh) {
      expect((MESSAGES['zh-CN'] as Record<string, string>)[key]).not.toBe('');
      expect((MESSAGES['en-US'] as Record<string, string>)[key]).not.toBe('');
    }
  });

  it('translate：当前语言、中文回退、占位符插值与未知 key 原样返回', () => {
    expect(translate('zh-CN', 'nav.home')).toBe('首页');
    expect(translate('en-US', 'nav.home')).toBe('Home');
    expect(translate('en-US', 'settings.title')).toBe('Settings');
    expect(translate('en-US', 'unknown.key')).toBe('unknown.key');
    expect(translate('zh-CN', 'nav.home', { unused: 1 })).toBe('首页');
    expect(translate('en-US', 'Hello {name}, {count} left', { name: 'A', count: 2 })).toBe(
      'Hello A, 2 left'
    );
  });
});
