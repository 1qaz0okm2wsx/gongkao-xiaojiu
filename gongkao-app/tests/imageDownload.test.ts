/**
 * tests/imageDownload.test.ts — S-4 残余 DNS rebinding TOCTOU 修复后的图片下载器真实测试。
 *
 * 全部网络用例只用本机 http.createServer（127.0.0.1 随机端口）+ 注入 resolveHost 指向 127.0.0.1，
 * 不访问外网、不依赖真实 DNS。验证：
 * - createPinnedLookup 同时兼容 Node 20 的 all:true 数组回调与单地址回调、family 过滤；
 * - 域名解析结果被固定到实际 TCP 连接（Host 头仍为原主机名，地址只来自已校验集合）；
 * - 每跳重定向重新解析并固定；重定向到内网字面量、超过 5 次均被拒绝；
 * - 8MB 上限（Content-Length 预检与流式累计）不重试且报「上限」而非「超时」；
 * - 超时不重试；HTTP 500 重试 2 次后成功；
 * - 默认解析器拒绝解析到内网的域名；内网字面量 IP 直接拒绝且不触发解析器。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => '' },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import {
  createPinnedLookup,
  downloadImage,
  resolvePublicImageHost,
  type ImageHostResolver,
  type ResolvedImageAddress
} from '@main/services/sourceLibraryService';

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-body')
]);

interface TestServer {
  port: number;
  hits: string[];
  hosts: string[];
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<TestServer> {
  return new Promise((resolve) => {
    const hits: string[] = [];
    const hosts: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      hosts.push(req.headers.host ?? '');
      handler(req, res);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      const testServer: TestServer = {
        port: address.port,
        hits,
        hosts,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          })
      };
      servers.push(testServer);
      resolve(testServer);
    });
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) await server.close();
  }
});

function pinnedResolver(hosts?: string[]): ImageHostResolver {
  return async (host) => {
    hosts?.push(host);
    return [{ address: '127.0.0.1', family: 4 }];
  };
}

describe('createPinnedLookup', () => {
  const twoAddresses: ResolvedImageAddress[] = [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }
  ];

  it('all:true 返回数组；单地址形态返回 (address, family)；family 过滤生效', () => {
    const lookupFn = createPinnedLookup(twoAddresses) as unknown as (
      host: string,
      options: unknown,
      cb: (err: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void
    ) => void;

    let allResult: unknown;
    lookupFn('example.invalid', { all: true, family: 0, hints: 0 }, (err, address) => {
      expect(err).toBeNull();
      allResult = address;
    });
    expect(allResult).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }
    ]);
    // 返回的是副本：外部修改不影响后续调用
    (allResult as Array<{ address: string }>)[0]!.address = '1.1.1.1';
    let again: unknown;
    lookupFn('example.invalid', { all: true }, (_err, address) => {
      again = address;
    });
    expect((again as Array<{ address: string }>)[0]?.address).toBe('93.184.216.34');

    let singleAddress: unknown;
    let singleFamily: number | undefined;
    lookupFn('example.invalid', { hints: 0 }, (_err, address, family) => {
      singleAddress = address;
      singleFamily = family;
    });
    expect(singleAddress).toBe('93.184.216.34');
    expect(singleFamily).toBe(4);

    let v6Only: unknown;
    lookupFn('example.invalid', { all: true, family: 6 }, (_err, address) => {
      v6Only = address;
    });
    expect(v6Only).toEqual([{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]);
  });

  it('过滤后没有可用地址时回调 ENOTFOUND 错误', () => {
    const lookupFn = createPinnedLookup([{ address: '93.184.216.34', family: 4 }]) as unknown as (
      host: string,
      options: unknown,
      cb: (err: NodeJS.ErrnoException | null) => void
    ) => void;
    const codes: Array<string | undefined> = [];
    lookupFn('example.invalid', { all: true, family: 6 }, (err) => {
      codes.push(err?.code);
    });
    expect(codes).toEqual(['ENOTFOUND']);
  });
});

describe('downloadImage：DNS 固定（防 rebinding）', () => {
  it('域名经已校验地址固定连接到本机 server，Host 头仍是原主机名；解析器只调用一次', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_BYTES);
    });
    const resolvedHosts: string[] = [];
    const resolver = vi.fn(pinnedResolver(resolvedHosts));
    const url = `http://pinned.invalid:${server.port}/a.png`;
    const result = await downloadImage(url, 1, 5000, resolver);
    expect(result.bytes.equals(PNG_BYTES)).toBe(true);
    expect(result.contentType).toBe('image/png');
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(resolvedHosts).toEqual(['pinned.invalid']);
    expect(server.hits).toEqual(['/a.png']);
    // 连接地址被固定为 127.0.0.1，但 HTTP Host 仍按 URL 主机名发送
    expect(server.hosts).toEqual([`pinned.invalid:${server.port}`]);
  });

  it('每跳重定向重新解析并固定：两个主机各解析一次，第二跳到达本机', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/a') {
        res.writeHead(302, { location: `http://other.invalid:${server.port}/b` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_BYTES);
    });
    const resolvedHosts: string[] = [];
    const result = await downloadImage(
      `http://pinned.invalid:${server.port}/a`,
      1,
      5000,
      pinnedResolver(resolvedHosts)
    );
    expect(result.bytes.equals(PNG_BYTES)).toBe(true);
    expect(resolvedHosts).toEqual(['pinned.invalid', 'other.invalid']);
    expect(server.hits).toEqual(['/a', '/b']);
  });

  it('重定向到内网字面量地址被拒绝，内网路径从未被请求', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/a') {
        res.writeHead(302, { location: `http://127.0.0.1:${server.port}/secret` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_BYTES);
    });
    await expect(
      downloadImage(
        `http://pinned.invalid:${server.port}/a`,
        1,
        5000,
        pinnedResolver()
      )
    ).rejects.toThrow(/图片下载失败[\s\S]*本机\/内网/);
    expect(server.hits).not.toContain('/secret');
    // 该错误会按既有语义重试 2 次（共 3 次请求 /a）
    expect(server.hits.filter((hit) => hit === '/a')).toHaveLength(3);
  });

  it('重定向超过 5 次被拒绝', async () => {
    const server = await startServer((req, res) => {
      const step = Number.parseInt((req.url ?? '/hop/0').split('/')[2] ?? '0', 10);
      res.writeHead(302, { location: `/hop/${step + 1}` });
      res.end();
    });
    await expect(
      downloadImage(
        `http://loop.invalid:${server.port}/hop/0`,
        1,
        5000,
        pinnedResolver()
      )
    ).rejects.toThrow(/重定向次数超过 5 次/);
  });
});

describe('downloadImage：大小上限 / 超时 / 重试', () => {
  it('Content-Length 超过 8MB → 报「8MB 上限」且不重试', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(9 * 1024 * 1024)
      });
      res.end();
    });
    await expect(
      downloadImage(`http://big.invalid:${server.port}/big.png`, 1, 5000, pinnedResolver())
    ).rejects.toThrow(/图片下载失败[\s\S]*图片超过 8MB 上限/);
    expect(server.hits).toHaveLength(1);
  });

  it('无 Content-Length 的流式响应累计超过 8MB → 报「8MB 上限」且不重试', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      for (let i = 0; i < 9; i += 1) res.write(chunk);
      res.end();
    });
    await expect(
      downloadImage(`http://stream.invalid:${server.port}/big.png`, 1, 10_000, pinnedResolver())
    ).rejects.toThrow(/图片下载失败[\s\S]*图片超过 8MB 上限/);
    expect(server.hits).toHaveLength(1);
  });

  it('超时报「图片下载超时」且不重试', async () => {
    const server = await startServer(() => {
      // 故意不回包
    });
    const startedAt = Date.now();
    await expect(
      downloadImage(`http://slow.invalid:${server.port}/slow.png`, 1, 150, pinnedResolver())
    ).rejects.toThrow(/图片下载超时（0 秒）/);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(server.hits).toHaveLength(1);
  });

  it('HTTP 500 重试 2 次后成功（共 3 次请求）', async () => {
    let count = 0;
    const server = await startServer((_req, res) => {
      count += 1;
      if (count < 3) {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_BYTES);
    });
    const result = await downloadImage(
      `http://flaky.invalid:${server.port}/flaky.png`,
      1,
      5000,
      pinnedResolver()
    );
    expect(result.bytes.equals(PNG_BYTES)).toBe(true);
    expect(server.hits).toHaveLength(3);
  });
});

describe('downloadImage：默认解析器与字面量 IP', () => {
  it('默认解析器拒绝解析到本机/内网的域名（localhost 走 hosts，离线可用）', async () => {
    await expect(resolvePublicImageHost('localhost', 'http://localhost/')).rejects.toThrow(
      /解析到本机\/内网/
    );
  });

  it('字面量 127.0.0.1 在解析前就被拒绝，不调用注入的解析器', async () => {
    const resolver = vi.fn(pinnedResolver());
    await expect(
      downloadImage('http://127.0.0.1/x.png', 1, 5000, resolver)
    ).rejects.toThrow(/图片下载失败[\s\S]*本机\/内网/);
    expect(resolver).not.toHaveBeenCalled();
  });
});
