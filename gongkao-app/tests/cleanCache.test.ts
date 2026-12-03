/**
 * tests/cleanCache.test.ts — `.cache` 清理规则回归测试。
 *
 * 背景：旧脚本的正则只匹配 `manual-run-` / `smoke-` / `audit-live`，
 * 真实目录却是 manual-run2 / smoke3 / audit-fixed / eb-cache3，结果一条都删不掉。
 * 这里把真实出现过的目录名全部钉死，防止再次退化成空操作。
 */
// @ts-expect-error 纯 JS 规则模块（scripts/cache-rules.mjs）没有类型声明
import { classifyCacheEntry } from '../scripts/cache-rules.mjs';
import { describe, expect, it } from 'vitest';

type Options = { isDirectory: boolean; packageOnly?: boolean; deep?: boolean };

const dir = (name: string, extra: Omit<Options, 'isDirectory'> = {}): string =>
  classifyCacheEntry(name, { isDirectory: true, ...extra }) as string;
const file = (name: string): string =>
  classifyCacheEntry(name, { isDirectory: false }) as string;

describe('cache-rules：真实出现过的残留目录必须能删', () => {
  it.each([
    'package-out',
    'package-out-v2',
    'package-out-final3',
    'inspect-setup',
    'inspect-asar2',
    'live-verify',
    'live-verify2',
    'manual-run2',
    'manual-personal-final',
    'smoke3',
    'audit-ui',
    'audit-fixed',
    'audit-all-buttons',
    'audit-overwrite',
    'recheck-all-buttons',
    'recheck-recovery-shots',
    'eb-cache',
    'eb-cache2',
    'eb-cache3',
    'electron-cache',
    'electron-latest',
    'electron-probe',
    'recovery-verify',
    'pdf-userdata',
    'pdf-userdata-7',
    'pdf-userdata2',
    'tmp',
    'temp',
    'old-builds',
    'shots-current',
    'perf',
    'logs',
    'packaged-personal2',
    'personal-layout-test',
    'symbols',
    'release-old'
  ])('%s → delete', (name) => {
    expect(dir(name)).toBe('delete');
  });

  it('根目录临时脚本与日志按文件规则删除', () => {
    expect(file('verify-live-final5.log')).toBe('delete');
    expect(file('package-build9.log')).toBe('delete');
    expect(file('audit-source.cjs')).toBe('delete');
    expect(file('upload-release.mjs')).toBe('keep');
    expect(file('app-builder.exe.orig')).toBe('delete');
    expect(file('app-builder.exe.before-final')).toBe('delete');
    expect(file('data-manifest-before-clean-20261201.txt')).toBe('delete');
  });
});

describe('cache-rules：工具链缓存与个人数据必须保留', () => {
  it.each([
    'db-archive',
    'electron',
    'npm',
    'binaries',
    'electron-builder',
    'electron-builder-cache',
    'tools',
    'fenbi-assets',
    'personal-data'
  ])('%s → keep', (name) => {
    expect(dir(name)).toBe('keep');
  });

  it('--deep 才删除 db-archive；fake-data-backup 属于测试残留默认删除', () => {
    expect(dir('db-archive')).toBe('keep');
    expect(dir('db-archive', { deep: true })).toBe('delete');
    expect(dir('fake-data-backup-20261202-154624')).toBe('delete');
  });

  it('未分类目录默认保留（不误删爬虫队列等）', () => {
    expect(dir('fenbi-update')).toBe('unknown');
    expect(dir('shenlun-crawl')).toBe('unknown');
    expect(dir('some-new-residue')).toBe('unknown');
  });
});

describe('cache-rules：打包模式只清打包残留', () => {
  it('--package-cache 不碰测试目录/工具链', () => {
    expect(dir('package-out-final3', { packageOnly: true })).toBe('delete');
    expect(dir('inspect-setup', { packageOnly: true })).toBe('delete');
    expect(dir('live-verify', { packageOnly: true })).toBe('keep');
    expect(dir('pdf-userdata2', { packageOnly: true })).toBe('keep');
    expect(dir('electron', { packageOnly: true })).toBe('keep');
  });
});
