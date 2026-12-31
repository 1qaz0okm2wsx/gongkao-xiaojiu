/**
 * tests/ipcRendererWiring.test.ts — F-1 / F-2 接线回归（静态源码核对）。
 *
 * 1) 契约里每个 invoke 通道在渲染层至少有一处调用（不允许「后端实现、界面零入口」）；
 * 2) F-1 点名的 11 个通道已接入渲染层；
 * 3) 按 2026-12-02 用户口径：不再有「启动自动导入内置题库」假开关；
 *    内容包/仓库面板只在恢复页使用（设置页不出现）；隐藏路由保留但不新增导航。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererRoot = path.join(appRoot, 'src', 'renderer', 'src');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const contractText = readFileSync(path.join(appRoot, 'src', 'main', 'ipc', 'contract.ts'), 'utf8');
const interfaceBody = /export interface IpcContract \{([\s\S]*?)\n\}/.exec(contractText)?.[1] ?? '';
const contractChannels = [...interfaceBody.matchAll(/^\s*'([^']+)':\s*\{/gm)].map((m) => m[1] ?? '');
const rendererFiles = walk(rendererRoot);
const rendererText = new Map(rendererFiles.map((file) => [file, readFileSync(file, 'utf8')]));
const allRendererText = [...rendererText.values()].join('\n');
const invoked = new Set([...allRendererText.matchAll(/invoke\(\s*'([^']+)'/g)].map((m) => m[1] ?? ''));

function readRenderer(...segments: string[]): string {
  return readFileSync(path.join(rendererRoot, ...segments), 'utf8');
}

describe('F-1 契约通道在渲染层零遗漏', () => {
  it('IpcContract 的每个 invoke 通道都至少有一处渲染层调用', () => {
    expect(contractChannels.length).toBeGreaterThan(100);
    const zeroEntry = contractChannels.filter((channel) => !invoked.has(channel));
    expect(zeroEntry).toEqual([]);
  });

  it('F-1 点名的 11 个通道全部已接入', () => {
    const f1Channels = [
      'tag:create',
      'session:start',
      'analytics:knowledgeCounts',
      'drill:generate',
      'drill:list',
      'drill:get',
      'drill:updateStatus',
      'drill:delete',
      'drill:start',
      'notes:export',
      'notes:exportAll'
    ];
    for (const channel of f1Channels) {
      expect(invoked.has(channel), channel).toBe(true);
    }
  });

  it('接线落在预期页面/组件（真实用户路径，而非注释）', () => {
    expect(readRenderer('routes', 'NotesPage.tsx')).toContain("invoke('notes:exportAll'");
    expect(readRenderer('components', 'practice', 'QuestionNoteInline.tsx')).toContain(
      "invoke('notes:export'"
    );
    expect(readRenderer('routes', 'WrongBookPage.tsx')).toContain(
      "invoke('analytics:knowledgeCounts'"
    );
    expect(readRenderer('routes', 'WrongBookPage.tsx')).toContain('KnowledgeTree');
    expect(readRenderer('routes', 'QuestionEditor.tsx')).toContain("invoke('tag:create'");
    expect(readRenderer('routes', 'QuestionBankPage.tsx')).toContain("invoke('session:start'");
    const drills = readRenderer('routes', 'DrillsPage.tsx');
    for (const channel of [
      'drill:generate',
      'drill:list',
      'drill:get',
      'drill:updateStatus',
      'drill:delete',
      'drill:start'
    ]) {
      expect(drills).toContain(`invoke('${channel}'`);
    }
    // 申论作答页入口：做题页的申论题提供跳转（不再只是 placeholder 死链文案）
    expect(readRenderer('routes', 'PracticePage.tsx')).toContain('navigate(`/essay/${q.id}`)');
  });
});

describe('F-2 按用户 2026-12-02 口径处理孤儿组件', () => {
  it('「启动自动导入内置题库」假开关已删除（常量与界面均不再出现）', () => {
    const constants = readFileSync(path.join(appRoot, 'shared', 'constants.ts'), 'utf8');
    expect(constants).not.toContain('KV_KEY_AUTO_IMPORT_BUNDLED');
    for (const [file, text] of rendererText) {
      if (file.endsWith('App.tsx')) {
        // App.tsx 仅允许在注释里说明不再读取旧偏好
        for (const line of text.split(/\r?\n/)) {
          if (line.includes('autoImportBundled')) {
            expect(line.trim().startsWith('//'), line).toBe(true);
          }
        }
      } else {
        expect(text, file).not.toContain('autoImportBundled');
        expect(text, file).not.toContain('KV_KEY_AUTO_IMPORT_BUNDLED');
      }
    }
    expect(readRenderer('components', 'content', 'ContentPackPanel.tsx')).not.toContain(
      'settings:get'
    );
  });

  it('内容包 / 仓库面板只挂在恢复页，不回到设置页', () => {
    expect(readRenderer('routes', 'SettingsPage.tsx')).not.toContain('ContentPackPanel');
    expect(readRenderer('routes', 'SettingsPage.tsx')).not.toContain('ContentRepoPanel');
    const recovery = readRenderer('routes', 'RecoveryPage.tsx');
    expect(recovery).toContain("import { ContentPackPanel }");
    expect(recovery).toContain("import { ContentRepoPanel }");
    expect(recovery).toContain('<ContentPackPanel');
    expect(recovery).toContain('<ContentRepoPanel');
  });

  it('隐藏路由 /drills、/questions、/source-library、/essay/:questionId 保留；BankTabs 死组件已删除', () => {
    const app = readRenderer('App.tsx');
    for (const route of ['/drills', '/questions', '/source-library', '/essay/:questionId']) {
      expect(app).toContain(`path="${route}"`);
    }
    expect(existsSync(path.join(rendererRoot, 'components', 'bank', 'BankTabs.tsx'))).toBe(false);
    expect(allRendererText).not.toContain('BankTabs');
  });
});
