import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => '' }
}));

import { isPrivateNetworkAddress } from '@main/services/sourceLibraryService';

describe('图片地址内网判断', () => {
  it('拒绝常见 IPv4 私有/保留地址', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.1.1',
      '0.0.0.0',
      '100.64.0.1',
      '224.0.0.1'
    ]) {
      expect(isPrivateNetworkAddress(address)).toBe(true);
    }
  });

  it('拒绝私有/链路本地 IPv6 与 IPv4-mapped', () => {
    for (const address of [
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:192.168.1.1',
      '::ffff:10.0.0.1'
    ]) {
      expect(isPrivateNetworkAddress(address)).toBe(true);
    }
  });

  it('公网地址不误判', () => {
    expect(isPrivateNetworkAddress('8.8.8.8')).toBe(false);
    expect(isPrivateNetworkAddress('1.1.1.1')).toBe(false);
    expect(isPrivateNetworkAddress('2606:4700:4700::1111')).toBe(false);
  });

  it('S-4：IPv4-mapped IPv6 的十六进制写法与全展开回环同样判为内网', () => {
    for (const address of [
      '::ffff:7f00:1', // 127.0.0.1
      '[::ffff:7f00:1]',
      '::ffff:a9fe:a9fe', // 169.254.169.254
      '::ffff:0a00:0001', // 10.0.0.1
      '::ffff:ac10:0001', // 172.16.0.1
      '::ffff:c0a8:0101', // 192.168.1.1
      '::FFFF:7F00:1', // 大小写
      '0:0:0:0:0:0:0:1', // ::1 全展开
      '0:0:0:0:0:0:0:0', // :: 全展开
      '::7f00:1', // IPv4-compatible
      '64:ff9b::7f00:1', // NAT64
      '2002:7f00:1::', // 6to4
      'fe80::1%eth0'
    ]) {
      expect(isPrivateNetworkAddress(address), address).toBe(true);
    }
  });

  it('S-4：URL 归一化后的 [::ffff:7f00:1] 形态被拦截（含实际 URL.hostname 形态）', () => {
    const hostname = new URL('http://[::ffff:127.0.0.1]/').hostname; // '[::ffff:7f00:1]'
    expect(isPrivateNetworkAddress(hostname)).toBe(true);
  });

  it('S-4：公网 IPv4-mapped IPv6 不误判', () => {
    expect(isPrivateNetworkAddress('::ffff:808:808')).toBe(false); // 8.8.8.8
    expect(isPrivateNetworkAddress('::ffff:0808:0808')).toBe(false);
    expect(isPrivateNetworkAddress('2002:0808:0808::')).toBe(false);
  });
});