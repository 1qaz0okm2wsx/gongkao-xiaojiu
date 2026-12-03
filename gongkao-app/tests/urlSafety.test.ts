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
});