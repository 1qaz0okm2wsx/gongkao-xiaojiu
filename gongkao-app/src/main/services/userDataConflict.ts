/**
 * services/userDataConflict.ts — 恢复/重建后的「个人数据冲突待确认」状态（S-6）。
 *
 * 背景：桌面 gongkao-xiaojiu/user-data 是个人数据真源（方案 A），SQLite 是可重建缓存。
 * 恢复备份（db:restore / recovery:restoreBackup）或用内容包隔离重建数据库后，SQLite
 * 与桌面 JSON 可能来自不同时间点：如果继续自动导出（防抖增量导出或关闭时全量导出），
 * 旧缓存会反向覆盖较新的 JSON。
 *
 * 因此服务层在这里维护一个持久化在 SQLite data_meta['userdata.conflict'] 的待确认状态：
 * - 存在期间，userDataService 的所有自动导出路径一律拒绝（抛 UserDataConflictError）；
 * - 只有用户显式选择「用桌面 JSON 覆盖当前库」或「用当前库覆盖桌面 JSON」后才清除；
 * - 单独成文件、不依赖 Electron / userDataService，避免内容包服务反向依赖大模块。
 */
import type { DbContext } from '@main/db/client';
import type { UserDataConflictReason, UserDataConflictState } from '@shared/types';

export const USER_DATA_CONFLICT_KEY = 'userdata.conflict';

const REASONS: readonly UserDataConflictReason[] = [
  'db-restore',
  'recovery-restore',
  'content-rebuild',
  'revision-mismatch'
];

function isReason(value: unknown): value is UserDataConflictReason {
  return typeof value === 'string' && (REASONS as readonly string[]).includes(value);
}

/** 读取冲突状态；没有记录返回 null。记录损坏时按冲突处理（安全第一）。 */
export function readUserDataConflict(
  ctx: Pick<DbContext, 'raw'>
): UserDataConflictState | null {
  let row: { value: string } | undefined;
  try {
    row = ctx.raw.prepare('SELECT value FROM data_meta WHERE key = ?').get(USER_DATA_CONFLICT_KEY) as
      | { value: string }
      | undefined;
  } catch {
    // data_meta 表尚未建立（极老/损坏的库）：没有冲突标记
    return null;
  }
  if (row === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('bad conflict payload');
    }
    const record = parsed as Record<string, unknown>;
    const reason = isReason(record['reason']) ? record['reason'] : 'revision-mismatch';
    const at = typeof record['at'] === 'number' && Number.isFinite(record['at']) ? record['at'] : 0;
    const detail = typeof record['detail'] === 'string' ? record['detail'] : undefined;
    return detail === undefined ? { reason, at } : { reason, at, detail };
  } catch {
    return { reason: 'revision-mismatch', at: 0, detail: '冲突状态记录损坏，按冲突处理' };
  }
}

export function writeUserDataConflict(
  ctx: Pick<DbContext, 'raw'>,
  state: UserDataConflictState
): void {
  const payload: Record<string, unknown> = {
    reason: state.reason,
    at: state.at,
    ...(state.detail !== undefined ? { detail: state.detail } : {})
  };
  ctx.raw
    .prepare(
      `INSERT INTO data_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(USER_DATA_CONFLICT_KEY, JSON.stringify(payload));
}

export function clearUserDataConflict(ctx: Pick<DbContext, 'raw'>): void {
  ctx.raw.prepare('DELETE FROM data_meta WHERE key = ?').run(USER_DATA_CONFLICT_KEY);
}

export function hasUserDataConflict(ctx: Pick<DbContext, 'raw'>): boolean {
  return readUserDataConflict(ctx) !== null;
}
