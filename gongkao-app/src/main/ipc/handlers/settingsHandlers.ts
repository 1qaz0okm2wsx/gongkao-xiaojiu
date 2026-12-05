/**
 * ipc/handlers/settingsHandlers.ts — 设置 / 文件对话框 / 应用信息 handler。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { app, dialog, shell } from 'electron';
import { readFileSync } from 'node:fs';
import type { IpcContract } from '../contract';
import { getDb } from '@main/db/client';
import { restoreDatabaseFromFile } from '@main/services/dbRestore';
import { resolvePersonalDataRoot } from '@main/services/personalDataService';
import { issueFileToken } from '@main/services/fileAccessToken';
import { scheduleUserDataExport } from '@main/services/userDataService';
import { runCloseRecovery } from '@main/closeRecovery';
import { appKv } from '@main/db/schema';
import { eq } from 'drizzle-orm';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

export const settingsHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'settings:get': (payload) => {
    const ctx = getDb();
    const rows = ctx.orm.select().from(appKv).where(eq(appKv.key, payload.key)).all();
    const row = rows[0];
    return { value: row?.value ?? null };
  },

  'settings:set': (payload) => {
    const ctx = getDb();
    ctx.orm
      .insert(appKv)
      .values({ key: payload.key, value: payload.value, updatedAt: Date.now() })
      .onConflictDoUpdate({
        set: { value: payload.value, updatedAt: Date.now() },
        target: appKv.key
      })
      .run();
    scheduleUserDataExport(ctx, 1500, { collections: ['settings'] });
    return { ok: true };
  },

  /* 草稿纸笔迹：走独立命名空间 draft:{sessionId}，与 UI 设置键隔离 */
  'draft:get': (payload) => {
    const ctx = getDb();
    const key = `draft:${payload.sessionId}`;
    const rows = ctx.orm.select().from(appKv).where(eq(appKv.key, key)).all();
    return { value: rows[0]?.value ?? null };
  },

  'draft:set': (payload) => {
    const ctx = getDb();
    const key = `draft:${payload.sessionId}`;
    ctx.orm
      .insert(appKv)
      .values({ key, value: payload.value, updatedAt: Date.now() })
      .onConflictDoUpdate({
        set: { value: payload.value, updatedAt: Date.now() },
        target: appKv.key
      })
      .run();
    scheduleUserDataExport(ctx, 1500, { collections: ['settings'] });
    return { ok: true };
  },

  'dialog:openFile': async (payload, event) => {
    const result = await dialog.showOpenDialog({
      title: payload.title,
      properties: ['openFile'],
      filters: [{ name: '支持格式', extensions: payload.extensions }]
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { path: null, content: null, fileToken: null };
    }
    const filePath = result.filePaths[0];
    if (filePath === undefined) return { path: null, content: null, fileToken: null };
    const fileToken = issueFileToken(filePath, event.sender.id);
    // includeContent 缺省 false：大文件（导入场景）由主进程按 path 自行读取，
    // 内容不再经 IPC 回传渲染层（避免 20MB 文本过桥）。
    if (payload.includeContent !== true) {
      return { path: filePath, content: null, fileToken };
    }
    try {
      const content = readFileSync(filePath, 'utf-8');
      return { path: filePath, content, fileToken };
    } catch (error) {
      throw new Error(
        `读取文件失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },

  'db:backup': async () => {
    const ctx = getDb();
    const result = await dialog.showSaveDialog({
      title: '备份数据库',
      defaultPath: `gongkao-backup-${new Date().toISOString().slice(0, 10)}.db`,
      filters: [{ name: 'SQLite 数据库', extensions: ['db'] }]
    });
    if (result.canceled || result.filePath === undefined) {
      return { savedPath: null };
    }
    // better-sqlite3 在线备份 API：WAL 模式下安全复制全库
    await ctx.raw.backup(result.filePath);
    return { savedPath: result.filePath };
  },

  'db:restore': async () => {
    const ctx = getDb();
    const result = await dialog.showOpenDialog({
      title: '从备份恢复数据库',
      filters: [{ name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3'] }],
      properties: ['openFile']
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { restored: false, dbPath: null };
    }
    const backupPath = result.filePaths[0];
    if (backupPath === undefined) {
      return { restored: false, dbPath: null };
    }
    // 校验、建立安全副本、替换、重开与回滚都在 service 内完成；
    // 失败时抛出可读中文错误，当前数据保持可用。
    const restored = restoreDatabaseFromFile(ctx, backupPath);
    if (restored.restored) {
      // 恢复的是 SQLite 缓存，不代表 user-data 真源也跟着回退。
      // 清掉版本标记，下一次启动/关闭会检测到 JSON 更新，拒绝用旧缓存覆盖。
      getDb().raw.prepare("DELETE FROM data_meta WHERE key = 'userdata.rev'").run();
    }
    return restored;
  },

  'app:openDataDir': async () => {
    // 用系统文件管理器打开应用数据目录（题库/作答/笔记都在其中），用户可直接备份或迁移
    // shell.openPath 失败时不抛错，而是返回非空错误描述字符串
    const err = await shell.openPath(app.getPath('userData'));
    if (err !== '') {
      throw new Error(`打开数据目录失败：${err}`);
    }
    return { ok: true };
  },

  'app:beep': () => {
    shell.beep();
    return { ok: true };
  },

  'app:closeRecovery': (payload) => {
    // 默认「保存失败 → 最小化并保持运行」由主进程完成；这里只处理用户明确点选的动作。
    runCloseRecovery(payload.action);
    return { ok: true };
  },

  'app:info': () => {
    const ctx = getDb();
    let personalDataPath = '';
    try {
      personalDataPath = resolvePersonalDataRoot();
    } catch {
      personalDataPath = '（无法创建个人数据目录）';
    }
    return {
      info: {
        version: app.getVersion(),
        dbPath: ctx.dbPath,
        ftsAvailable: ctx.ftsAvailable,
        platform: process.platform,
        userDataPath: app.getPath('userData'),
        personalDataPath
      }
    };
  }
};
