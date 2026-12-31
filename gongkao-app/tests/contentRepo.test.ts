/**
 * tests/contentRepo.test.ts — GitHub 私有仓库配置 / 下载 / 导入调用（不联网）。
 *
 * 覆盖：
 * 1) 配置归一化（owner/repo、完整 URL、.git）、非法 repo / path 拒绝；
 * 2) 令牌只写不读：留空保持旧值，视图与文件均不含明文；
 * 3) 下载：Authorization 头、真实 starter 内容包、sha256 / count 校验、cleanup；
 * 4) 错误映射：401 / 403 / 404 / 网络重试 / 篡改分片；
 * 5) 取消：contentPackService.isContentCancelRequested 为 true 时清理临时目录并抛「已取消」；
 * 6) handler：下载后以 source='repo' 调用 importOrRecoverFromPackDirectory，并在 finally 清理。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  ContentImportOptions,
  ContentImportResult,
  ContentPackManifest,
  ContentProgress
} from '@shared/types';
import { CONTENT_REPO_CONFIG_FILE } from '@shared/constants';

const { userDataDirRef, importMock, cancelRequestedRef } = vi.hoisted(() => ({
  userDataDirRef: { value: '' },
  importMock: vi.fn(),
  cancelRequestedRef: { value: false }
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string): string =>
      name === 'userData' ? userDataDirRef.value : userDataDirRef.value
  },
  safeStorage: {
    isEncryptionAvailable: (): boolean => true,
    encryptString: (value: string): Buffer => Buffer.from(`enc:${value}`, 'utf-8'),
    decryptString: (buffer: Buffer): string => buffer.toString('utf-8').replace(/^enc:/, '')
  }
}));

vi.mock('@main/services/contentPackService', () => ({
  beginContentOperation: vi.fn(),
  importOrRecoverFromPackDirectory: importMock,
  importOrRecoverFromPackDirectoryUnlocked: importMock,
  isContentCancelRequested: (): boolean => cancelRequestedRef.value,
  isContentLockHeld: (): boolean => false,
  // S-3：contentRepoService.parseManifest 复用 packId 校验（真实实现：1-80 位字母/数字/._-，且非 . / .. / 尾部点）
  isValidContentPackId: (packId: string): boolean =>
    /^[A-Za-z0-9._-]{1,80}$/.test(packId) && packId !== '.' && packId !== '..' && !packId.endsWith('.'),
  withContentLock: async <T>(run: () => Promise<T>): Promise<T> => run(),
  requestContentCancel: vi.fn()
}));

import {
  ContentCancelledError,
  downloadRepoPack,
  getContentRepoConfigView,
  isContentRepoConfigured,
  saveContentRepoConfig
} from '@main/services/contentRepoService';
import { contentRepoHandlers } from '@main/ipc/handlers/contentRepoHandlers';

const starterDir = path.resolve(process.cwd(), 'tests', 'fixtures', 'starter');
const starterManifestText = readFileSync(path.join(starterDir, 'manifest.json'), 'utf-8');
const starterShardText = readFileSync(path.join(starterDir, 'shard-0001.json'), 'utf-8');
const starterManifest = JSON.parse(starterManifestText) as ContentPackManifest;
const firstShard = starterManifest.shards[0];
if (firstShard === undefined) throw new Error('starter 内容包缺少分片');

function configFile(): string {
  return path.join(userDataDirRef.value, CONTENT_REPO_CONFIG_FILE);
}

function configure(token = 'ghp_test_secret'): void {
  saveContentRepoConfig({
    repo: 'https://github.com/acme/questions.git',
    branch: 'main',
    path: 'content-packs/starter',
    token
  });
}

function successFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: unknown): Promise<Response> => {
    const url = String(input);
    if (url.includes('manifest.json')) {
      return new Response(starterManifestText, { status: 200 });
    }
    return new Response(starterShardText, { status: 200 });
  });
}

function makeEvent(): { event: IpcMainInvokeEvent; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  return { event: { sender: { send } } as unknown as IpcMainInvokeEvent, send };
}

function tempRepoDirs(): string[] {
  const cacheDir = path.join(userDataDirRef.value, 'content-cache');
  if (!existsSync(cacheDir)) return [];
  return readdirSync(cacheDir).filter((name) => name.startsWith('repo-'));
}

beforeEach(() => {
  userDataDirRef.value = mkdtempSync(path.join(tmpdir(), 'gongkao-content-repo-'));
  cancelRequestedRef.value = false;
  importMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(userDataDirRef.value, { recursive: true, force: true });
});

describe('仓库配置归一化与令牌存储', () => {
  it('owner/repo、完整 URL、.git 后缀都归一化为 owner/repo', () => {
    const first = saveContentRepoConfig({
      repo: 'acme/questions',
      branch: '',
      path: '',
      token: 'token-1'
    });
    expect(first).toEqual({
      repo: 'acme/questions',
      branch: 'main',
      path: '',
      hasToken: true
    });

    const second = saveContentRepoConfig({
      repo: 'https://github.com/acme/questions.git',
      branch: 'release',
      path: 'content-packs/starter'
    });
    expect(second.repo).toBe('acme/questions');
    expect(second.branch).toBe('release');
    expect(second.path).toBe('content-packs/starter');
    expect(second.hasToken).toBe(true); // token 留空保持旧值
  });

  it('非法 repo / 目录路径抛中文错误', () => {
    expect(() =>
      saveContentRepoConfig({ repo: '', branch: 'main', path: '', token: 'secret-token' })
    ).toThrow(/仓库不能为空/);
    expect(() =>
      saveContentRepoConfig({
        repo: 'https://gitlab.com/acme/questions',
        branch: 'main',
        path: '',
        token: 'secret-token'
      })
    ).toThrow(/仅支持 github\.com/);
    expect(() =>
      saveContentRepoConfig({ repo: 'acme/questions/extra', branch: 'main', path: '' })
    ).toThrow(/owner\/repo/);
    expect(() =>
      saveContentRepoConfig({ repo: 'acme/questions', branch: 'main', path: '/abs/path' })
    ).toThrow(/不能以 \/ 开头/);
    expect(() =>
      saveContentRepoConfig({ repo: 'acme/questions', branch: 'main', path: 'a/../b' })
    ).toThrow(/\.\./);
  });

  it('错误消息不包含 token', () => {
    const secret = 'TOPSECRET-TOKEN-VALUE';
    let message = '';
    try {
      saveContentRepoConfig({ repo: 'not-a-repo', branch: 'main', path: '', token: secret });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message.length).toBeGreaterThan(0);
    expect(message).not.toContain(secret);
  });

  it('配置文件写入 userData，令牌只存密文，视图不含令牌', () => {
    const view = saveContentRepoConfig({
      repo: 'acme/questions',
      branch: 'main',
      path: 'content-packs/starter',
      token: 'ghp_plain_secret'
    });

    expect(existsSync(configFile())).toBe(true);
    const rawText = readFileSync(configFile(), 'utf-8');
    const stored = JSON.parse(rawText) as Record<string, unknown>;
    expect(stored['repo']).toBe('acme/questions');
    expect(stored['branch']).toBe('main');
    expect(stored['path']).toBe('content-packs/starter');
    expect(typeof stored['tokenEnc']).toBe('string');
    expect((stored['tokenEnc'] as string).length).toBeGreaterThan(0);
    expect(rawText).not.toContain('ghp_plain_secret');

    expect(Object.keys(view).sort()).toEqual(['branch', 'hasToken', 'path', 'repo']);
    expect(view.hasToken).toBe(true);
    expect(JSON.stringify(view)).not.toContain('ghp_plain_secret');
    expect(getContentRepoConfigView()).toEqual(view);
    expect(isContentRepoConfigured()).toBe(true);
  });

  it('无配置时视图为空且 isContentRepoConfigured=false', () => {
    expect(getContentRepoConfigView()).toEqual({
      repo: '',
      branch: 'main',
      path: '',
      hasToken: false
    });
    expect(isContentRepoConfigured()).toBe(false);
  });
});

describe('下载 GitHub 私有仓库内容包', () => {
  it('带 Authorization 头下载 manifest 与分片，sha256 / count 校验通过并可 cleanup', async () => {
    configure();
    const fetchMock = successFetch();
    vi.stubGlobal('fetch', fetchMock);

    const { packDir, cleanup } = await downloadRepoPack({});

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const headers = firstInit?.headers as Record<string, string> | undefined;
    expect(headers?.['Authorization']).toBe('Bearer ghp_test_secret');
    expect(headers?.['Accept']).toBe('application/vnd.github.raw');
    expect(headers?.['User-Agent']).toBe('gongkao-xiaojiu');
    expect(headers?.['X-GitHub-Api-Version']).toBe('2022-11-28');

    const manifestUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(manifestUrl).toContain('/repos/acme/questions/contents/content-packs/starter/manifest.json');
    expect(manifestUrl).toContain('ref=main');

    const writtenManifest = JSON.parse(
      readFileSync(path.join(packDir, 'manifest.json'), 'utf-8')
    ) as ContentPackManifest;
    expect(writtenManifest.packId).toBe(starterManifest.packId);

    const writtenShard = readFileSync(path.join(packDir, firstShard.file));
    expect(createHash('sha256').update(writtenShard).digest('hex')).toBe(firstShard.sha256);
    expect((JSON.parse(writtenShard.toString('utf-8')) as unknown[]).length).toBe(
      firstShard.count
    );

    cleanup();
    expect(existsSync(packDir)).toBe(false);
  });

  it('篡改分片导致 sha256 不匹配时抛「损坏」并清理临时目录', async () => {
    configure();
    const tamperedShard = starterShardText.replace('"stem"', '"stem_被篡改"');
    expect(tamperedShard).not.toBe(starterShardText);
    const fetchMock = vi.fn(async (input: unknown): Promise<Response> => {
      const url = String(input);
      return new Response(url.includes('manifest.json') ? starterManifestText : tamperedShard, {
        status: 200
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(downloadRepoPack({})).rejects.toThrow(
      '仓库中的内容包损坏或格式不正确（分片校验失败）'
    );
    expect(tempRepoDirs()).toEqual([]);
  });

  it('401 / 403 / 404 映射为可读中文且不重试', async () => {
    configure();

    const unauthorized = vi.fn(async (): Promise<Response> => new Response('', { status: 401 }));
    vi.stubGlobal('fetch', unauthorized);
    await expect(downloadRepoPack({})).rejects.toThrow(
      'GitHub 令牌无效或没有访问该私有仓库的权限'
    );
    expect(unauthorized).toHaveBeenCalledTimes(1);

    const forbidden = vi.fn(async (): Promise<Response> => new Response('', { status: 403 }));
    vi.stubGlobal('fetch', forbidden);
    await expect(downloadRepoPack({})).rejects.toThrow(
      'GitHub 拒绝访问（可能是令牌权限不足或触发限流），请检查 Contents: Read 权限'
    );
    expect(forbidden).toHaveBeenCalledTimes(1);

    const notFound = vi.fn(async (): Promise<Response> => new Response('', { status: 404 }));
    vi.stubGlobal('fetch', notFound);
    await expect(downloadRepoPack({})).rejects.toThrow(
      '仓库/分支/目录不存在，或令牌无权访问（私有仓库请确认 Contents: Read）'
    );
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it('网络失败重试 1 次后映射为网络错误', async () => {
    configure();
    const fetchMock = vi.fn(async (): Promise<Response> => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(downloadRepoPack({})).rejects.toThrow(
      '无法连接 GitHub，请检查网络或代理后重试'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('isContentCancelRequested 为 true 时 abort、清理并抛「已取消」', async () => {
    configure();
    const fetchMock = vi.fn(async (input: unknown): Promise<Response> => {
      if (String(input).includes('manifest.json')) {
        cancelRequestedRef.value = true;
        return new Response(starterManifestText, { status: 200 });
      }
      return new Response(starterShardText, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(downloadRepoPack({})).rejects.toBeInstanceOf(ContentCancelledError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tempRepoDirs()).toEqual([]);
  });

  it('未配置仓库或令牌时给出中文错误', async () => {
    await expect(downloadRepoPack({})).rejects.toThrow(/尚未配置 GitHub 私有仓库/);
    saveContentRepoConfig({ repo: 'acme/questions', branch: 'main', path: '' });
    await expect(downloadRepoPack({})).rejects.toThrow(/尚未配置 GitHub 访问令牌/);
  });
});

describe('content:repoImport handler', () => {
  it('下载后以 source=repo 调用导入服务，并保证临时目录清理', async () => {
    configure();
    const fetchMock = successFetch();
    vi.stubGlobal('fetch', fetchMock);

    const importResult: ContentImportResult = {
      packId: starterManifest.packId,
      version: starterManifest.version,
      imported: starterManifest.questionCount,
      skipped: 0,
      total: starterManifest.questionCount,
      cancelled: false
    };
    const captured: { current: { packDir: string; options: ContentImportOptions } | null } = {
      current: null
    };
    importMock.mockImplementation(
      async (packDir: string, options: ContentImportOptions): Promise<ContentImportResult> => {
        captured.current = { packDir, options };
        return importResult;
      }
    );

    const { event, send } = makeEvent();
    const handler = contentRepoHandlers['content:repoImport'];
    expect(handler).toBeDefined();
    const response = await handler!({}, event);

    expect(response).toEqual({ result: importResult });
    const info = captured.current as unknown as {
      packDir: string;
      options: ContentImportOptions;
    };
    expect(info.options.source).toBe('repo');
    expect(typeof info.options.onProgress).toBe('function');
    expect(typeof info.options.shouldCancel).toBe('function');
    expect(existsSync(info.packDir)).toBe(false);
    expect(importMock).toHaveBeenCalledTimes(1);

    const channels = send.mock.calls.map((call) => call[0]);
    expect(channels.length).toBeGreaterThan(0);
    expect(channels.every((channel) => channel === 'content:progress')).toBe(true);
    const progresses = send.mock.calls.map((call) => call[1] as ContentProgress);
    expect(progresses.some((progress) => progress.stage === 'download')).toBe(true);
  });

  it('取消进行中的请求时返回中文「已取消」且不调用导入', async () => {
    configure();
    cancelRequestedRef.value = true;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { event } = makeEvent();
    const handler = contentRepoHandlers['content:repoImport'];
    await expect(handler!({}, event)).rejects.toThrow('已取消');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(importMock).not.toHaveBeenCalled();
    expect(tempRepoDirs()).toEqual([]);
  });
});

describe('S-10 仓库下载内容包规模上限', () => {
  it('manifest 超过 maxManifestBytes → 拒绝并清理临时目录', async () => {
    configure();
    vi.stubGlobal('fetch', successFetch());
    await expect(downloadRepoPack({ limits: { maxManifestBytes: 100 } })).rejects.toThrow(/过大/);
    expect(tempRepoDirs()).toEqual([]);
  });

  it('分片数量超过 maxShards → 拒绝并清理临时目录', async () => {
    configure();
    const fetchMock = successFetch();
    vi.stubGlobal('fetch', fetchMock);
    await expect(downloadRepoPack({ limits: { maxShards: 0 } })).rejects.toThrow(/分片数量过多/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tempRepoDirs()).toEqual([]);
  });

  it('questionCount 与分片合计不一致 → 拒绝', async () => {
    configure();
    const manifest = JSON.parse(starterManifestText) as Record<string, unknown>;
    manifest['questionCount'] = (manifest['questionCount'] as number) - 1;
    const fetchMock = vi.fn(async (input: unknown): Promise<Response> => {
      const url = String(input);
      return new Response(url.includes('manifest.json') ? JSON.stringify(manifest) : starterShardText, {
        status: 200
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(downloadRepoPack({})).rejects.toThrow(/题量不一致/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tempRepoDirs()).toEqual([]);
  });

  it('分片 Content-Length 超过 maxShardBytes → 在读取 body 前拒绝（不重试）', async () => {
    configure();
    const fetchMock = vi.fn(async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.includes('manifest.json')) return new Response(starterManifestText, { status: 200 });
      return new Response(starterShardText, {
        status: 200,
        headers: { 'content-length': '999999' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      downloadRepoPack({ limits: { maxShardBytes: 1000 } })
    ).rejects.toThrow(/过大/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(tempRepoDirs()).toEqual([]);
  });

  it('分片无 Content-Length 时按流式累计字节数拒绝（不重试）', async () => {
    configure();
    const fetchMock = vi.fn(async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.includes('manifest.json')) return new Response(starterManifestText, { status: 200 });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        }
      });
      return new Response(stream, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      downloadRepoPack({ limits: { maxShardBytes: 1000 } })
    ).rejects.toThrow(/过大/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(tempRepoDirs()).toEqual([]);
  });
});
