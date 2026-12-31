/**
 * debugPort.ts — GONGKAO_DEBUG_PORT 解析与打包态开关（S-11，纯函数、不依赖 Electron）。
 *
 * 背景：设置 GONGKAO_DEBUG_PORT 会开启 remote-debugging-port 与 remote-allow-origins=*，
 * 任何本机进程 / 浏览器页面都能通过 CDP 接管渲染层（拥有全部 IPC 权限）。打包态默认禁用，
 * 仅当显式设置 GONGKAO_DEBUG_ALLOW_PACKAGED=1（自动化验证脚本使用）才允许开启。
 */

/** 解析端口：仅接受 1..65535 的纯数字；非法/越界返回 null */
export function parseDebugPort(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,5}$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * 解析调试端口：开发态（!isPackaged）可用；打包态默认禁用，
 * 只有显式 GONGKAO_DEBUG_ALLOW_PACKAGED=1 才允许。
 */
export function resolveDebugPort(
  env: Readonly<Record<string, string | undefined>>,
  isPackaged: boolean
): number | null {
  const port = parseDebugPort(env['GONGKAO_DEBUG_PORT']);
  if (port === null) return null;
  if (isPackaged && env['GONGKAO_DEBUG_ALLOW_PACKAGED'] !== '1') return null;
  return port;
}
