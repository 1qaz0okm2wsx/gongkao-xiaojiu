/**
 * tests/renderer/f19Wiring.test.ts — F-3 / F-19 渲染层接线静态校验（无 jsdom 环境下的真实源码断言）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
function read(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

const FILES = {
  notePopover: 'src/renderer/src/components/practice/NoteEditorPopover.tsx',
  noteInline: 'src/renderer/src/components/practice/QuestionNoteInline.tsx',
  richEditor: 'src/renderer/src/components/common/RichTextNoteEditor.tsx',
  essayPage: 'src/renderer/src/routes/EssayPage.tsx',
  customDialog: 'src/renderer/src/components/practice/CustomPracticeDialog.tsx',
  homePage: 'src/renderer/src/routes/HomePage.tsx',
  recoveryPage: 'src/renderer/src/routes/RecoveryPage.tsx',
  settingsPage: 'src/renderer/src/routes/SettingsPage.tsx',
  sourcePage: 'src/renderer/src/routes/SourceLibraryPage.tsx',
  practicePage: 'src/renderer/src/routes/PracticePage.tsx',
  draftPad: 'src/renderer/src/components/practice/DraftPad.tsx',
  catalogPage: 'src/renderer/src/routes/CatalogPage.tsx',
  analysisPage: 'src/renderer/src/routes/AnalysisPage.tsx',
  confirmHost: 'src/renderer/src/components/common/ConfirmHost.tsx',
  previewDialog: 'src/renderer/src/components/common/QuestionPreviewDialog.tsx',
  composeDialog: 'src/renderer/src/components/practice/ComposeDialog.tsx',
  quickDialog: 'src/renderer/src/components/practice/QuickPracticeDialog.tsx',
  importWizard: 'src/renderer/src/routes/ImportWizard.tsx',
  questionEditor: 'src/renderer/src/routes/QuestionEditor.tsx',
  historyPage: 'src/renderer/src/routes/HistoryPage.tsx',
  papersPage: 'src/renderer/src/routes/PapersPage.tsx',
  questionBankPage: 'src/renderer/src/routes/QuestionBankPage.tsx',
  types: 'shared/types.ts',
  essayService: 'src/main/services/essayService.ts'
};

describe('F-3 TipTap 富文本笔记接线', () => {
  it('富文本编辑器真实使用 @tiptap/react + StarterKit + EditorContent', () => {
    const src = read(FILES.richEditor);
    expect(src).toMatch(/from '@tiptap\/react'/);
    expect(src).toMatch(/from '@tiptap\/starter-kit'/);
    expect(src).toContain('EditorContent');
    expect(src).toContain('useEditor');
    expect(src).toContain('tiptapDocToMarkdown');
    expect(src).toContain('onUpdate');
  });

  it('两个笔记编辑器都挂载 RichTextNoteEditor 并读写 contentJson', () => {
    for (const key of ['notePopover', 'noteInline'] as const) {
      const src = read(FILES[key]);
      expect(src).toContain("import { RichTextNoteEditor } from '@renderer/components/common/RichTextNoteEditor'");
      expect(src).toContain('<RichTextNoteEditor');
      expect(src).toContain('contentJson');
      expect(src).toMatch(/notes:save[\s\S]{0,400}contentJson:/);
    }
  });
});

describe('F19 渲染层缺失修复接线', () => {
  it('F19-1 草稿纸 / 作答分离（草稿纸存 essay:scratch:<questionId>，不与版本正文共用 state）', () => {
    const src = read(FILES.essayPage);
    expect(src).toContain('SCRATCH_KEY_PREFIX');
    expect(src).toContain('scratchText');
    expect(src).toContain("key: `${SCRATCH_KEY_PREFIX}${questionId}`");
    expect(src).toMatch(/tab === 'draft' \? scratchText : draftText/);
  });

  it('F19-2 材料段落折叠（单段折叠 + 全部折叠/展开）', () => {
    const src = read(FILES.essayPage);
    expect(src).toContain('toggleParagraph');
    expect(src).toContain('toggleAll');
    expect(src).toContain('折叠全部段落');
    expect(src).toContain('展开全部段落');
    expect(src).toContain('折叠第 ${i + 1} 段');
  });

  it('F19-3 申论草稿版本上限常量被 essayService 用于裁剪', () => {
    expect(read(FILES.essayService)).toContain('ESSAY_DRAFT_VERSION_LIMIT');
  });

  it('F19-4/5 移除未消费的 regionMode / mode 安慰剂设置', () => {
    const src = read(FILES.customDialog);
    expect(src).not.toContain('regionMode');
    expect(src).not.toContain("'study'");
    expect(src).not.toContain('地区筛选');
  });

  it('F19-8 移除未实现的 adaptive 会话模式枚举与标签', () => {
    const src = read(FILES.types);
    expect(src).not.toMatch(/'adaptive'/);
    expect(src).not.toContain('自适应练习');
  });

  it('F19-9 标签热力：后端 tagHeatmap + handler 返回 tagRows + 分析页渲染', () => {
    expect(read('src/main/services/analytics.ts')).toContain('export function tagHeatmap');
    expect(read('src/main/ipc/handlers/analyticsHandlers.ts')).toContain('tagRows: tagHeatmap');
    const page = read(FILES.analysisPage);
    expect(page).toContain('标签热力');
    expect(page).toContain('tagRows');
  });

  it('F19-11 主要弹窗使用 useFocusTrap（焦点陷阱 + 关闭后还原焦点）', () => {
    for (const key of [
      'confirmHost',
      'notePopover',
      'previewDialog',
      'composeDialog',
      'quickDialog',
      'customDialog',
      'essayPage',
      'importWizard',
      'questionEditor',
      'catalogPage',
      'historyPage',
      'papersPage',
      'questionBankPage',
      'practicePage'
    ] as const) {
      expect(read(FILES[key])).toContain('useFocusTrap');
    }
    const hook = read('src/renderer/src/lib/focusTrap.ts');
    expect(hook).toContain("document.addEventListener('keydown', onKeyDown)");
    expect(hook).toContain('previouslyFocused');
    // 嵌套弹窗（编辑弹窗上再弹确认框）只有最上层陷阱处理 Tab
    expect(hook).toContain('activeTraps');
    expect(hook).toContain('activeTraps[activeTraps.length - 1] !== token');
  });

  it('F19-18 考点目录改为可折叠知识树行版式（不再卡片网格）', () => {
    const src = read(FILES.catalogPage);
    expect(src).toContain('collapsedModules');
    expect(src).toContain('toggleModuleCollapsed');
    expect(src).not.toContain('grid gap-3 sm:grid-cols-2 xl:grid-cols-3');
  });

  it('F19-20 自定义刷题保存失败不再吞错', () => {
    const dialog = read(FILES.customDialog);
    expect(dialog).toContain('saveError');
    expect(dialog).toContain('保存失败');
    const home = read(FILES.homePage);
    expect(home).toMatch(/onSave=\{async \(next\) => \{[\s\S]{0,600}await invoke\('settings:set'/);
    expect(home).not.toMatch(/KV_KEY_CUSTOM_PRACTICE[\s\S]{0,120}\.catch\(\(\) => undefined\)/);
  });

  it('F19-21 SettingsPage 的 error state 声明位于使用它的函数之前', () => {
    const src = read(FILES.settingsPage);
    const stateIndex = src.indexOf('const [error, setError] = useState');
    const fnIndex = src.indexOf('const restoreDb = async');
    expect(stateIndex).toBeGreaterThan(0);
    expect(fnIndex).toBeGreaterThan(0);
    expect(stateIndex).toBeLessThan(fnIndex);
  });

  it('F19-22 错题已答对弹窗不再自动关闭', () => {
    const src = read(FILES.practicePage);
    expect(src).not.toContain('autoCloseSeconds: 20');
    expect(src).toContain('autoCloseSeconds: 0');
    expect(src).toContain('弹窗保持到用户明确选择');
  });

  it('F19-23 笔记保存中关闭给出提示而非静默 return', () => {
    const src = read(FILES.notePopover);
    expect(src).toContain('笔记正在保存，请稍候再关闭');
  });

  it('F19-24 DraftPad 键盘监听只挂载一次并通过 ref 调用最新 undo/redo', () => {
    const src = read(FILES.draftPad);
    expect(src).toContain('undoRef.current()');
    expect(src).toContain('redoRef.current()');
    expect(src).toMatch(/window\.addEventListener\('keydown', handler\);[\s\S]{0,120}\}, \[\]\);/);
  });

  it('F19-25 QuestionNoteInline 卸载 flush 使用按题目快照而非可能被覆盖的 refs', () => {
    const src = read(FILES.noteInline);
    expect(src).toContain('contextMapRef');
    expect(src).toContain('const contextMap = contextMapRef.current');
    expect(src).toContain('const snapshot = contextMap.get(questionId)');
    expect(src).toContain('noteId: snapshot.noteId');
  });

  it('F19-26 DrillsPage 成功/失败提示状态有 setter（不再永不出现的 message）', () => {
    const src = read('src/renderer/src/routes/DrillsPage.tsx');
    expect(src).not.toMatch(/const \[message, setMessage\]/);
    expect(src).toContain('drillNotice');
  });

  it('F19-27 渲染层不再使用 window.alert', () => {
    for (const key of ['recoveryPage', 'settingsPage', 'sourcePage'] as const) {
      expect(read(FILES[key])).not.toContain('window.alert');
    }
    expect(read(FILES.recoveryPage)).toContain('reloadWithNotice');
  });
});

describe('Q-1 / Q-2 / Q-3（快捷键配置、无障碍、i18n）接线', () => {
  it('Q-1 做题快捷键可配置：PracticePage 读取配置并用纯函数匹配，输入法组合时提示', () => {
    const practice = read(FILES.practicePage);
    expect(practice).toContain('KV_KEY_PRACTICE_SHORTCUTS');
    expect(practice).toContain('parseShortcutConfig');
    expect(practice).toContain('matchShortcut');
    expect(practice).toContain('resolveOptionLetter');
    expect(practice).toContain('输入法正在组合文字，做题快捷键已暂停');
    const settings = read(FILES.settingsPage);
    expect(settings).toContain('SHORTCUT_ACTIONS');
    expect(settings).toContain('findShortcutIssues');
    expect(settings).toContain('applyShortcuts');
    expect(settings).toContain("t('settings.shortcuts')");
    expect(read('src/renderer/src/lib/i18n.tsx')).toContain('做题快捷键');
    expect(read('shared/constants.ts')).toContain("KV_KEY_PRACTICE_SHORTCUTS = 'ui.practiceShortcuts'");
  });

  it('Q-2 无障碍：跳转主内容、全局焦点环、答题卡/选项 aria 与题组标签键盘导航', () => {
    const app = read('src/renderer/src/App.tsx');
    expect(app).toContain('href="#main-content"');
    expect(app).toContain('id="main-content"');
    expect(app).toContain('skipToContent');
    const css = read('src/renderer/src/styles/global.css');
    expect(css).toContain('focus-visible');
    expect(css).toContain('prefers-reduced-motion');
    const practice = read(FILES.practicePage);
    expect(practice).toContain('aria-current={isCurrent');
    expect(practice).toContain('aria-pressed={isSelected}');
    expect(practice).toContain('aria-pressed={value === opt.value}');
    expect(practice).toContain("e.key === 'ArrowRight'");
    expect(practice).toContain('tabIndex={active ? 0 : -1}');
    const settings = read(FILES.settingsPage);
    expect(settings).toContain('aria-pressed={appearance.fontSize === fs}');
    expect(settings).toContain('aria-pressed={appearance.theme === theme}');
  });

  it('Q-3 i18n：Provider 包裹应用、外壳/设置使用 t() 并可切换语言持久化', () => {
    const main = read('src/renderer/src/main.tsx');
    expect(main).toContain('I18nProvider');
    const app = read('src/renderer/src/App.tsx');
    expect(app).toContain('useI18n');
    expect(app).toContain("t(item.labelKey)");
    expect(app).toContain("t('search.placeholder')");
    const settings = read(FILES.settingsPage);
    expect(settings).toContain('setLocale');
    expect(settings).toContain('settings.language');
    const i18n = read('src/renderer/src/lib/i18n.tsx');
    expect(i18n).toContain('KV_KEY_LOCALE');
    expect(i18n).toContain("SUPPORTED_LOCALES");
    expect(read('shared/constants.ts')).toContain("KV_KEY_LOCALE = 'ui.locale'");
  });

  it('真实手测回归：答题卡收起后可单击重新展开，解析面板不挤占题目区，Enter 已提交进下一题', () => {
    const practice = read(FILES.practicePage);
    expect(practice).toContain('aria-label="展开答题卡"');
    expect(practice).toContain('setSheetOpen(true)');
    expect(practice).toContain('max-h-[46%]');
    expect(practice).toContain('resolveSubmitKeyAction(perBefore)');
    expect(practice).toContain('data-question-option={letter}');
    expect(practice).toContain("interactive.getAttribute('data-question-option') === null");
    expect(read('src/renderer/src/lib/shortcuts.ts')).toContain('resolveSubmitKeyAction');
  });
});
