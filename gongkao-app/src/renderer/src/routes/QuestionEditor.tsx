/**
 * routes/QuestionEditor.tsx — 题目新建/编辑表单（提示词 3）。
 * Markdown + LaTeX 预览；选项动态增删；保存前完整性校验由后端与前端双重把关。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import {
  DIFFICULTY_LABELS,
  EXAM_MODULE_LABELS,
  EXAM_MODULES,
  OPTION_LETTERS,
  QUESTION_TYPE_LABELS,
  QUESTION_TYPES,
  COGNITIVE_LEVELS,
  COGNITIVE_LEVEL_LABELS
} from '@shared/constants';
import type { ExamModule, Question, Tag } from '@shared/types';
import type { TaxonomyEntryView } from '@main/ipc/contract';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { confirmDialog } from '@renderer/components/common/confirm';
import { Plus, X } from 'lucide-react';

interface FormState {
  type: string;
  stem: string;
  options: Array<{ letter: string; text: string }>;
  correctAnswer: string; // 逗号分隔字母，或纯文本（非选择题）
  explanation: string;
  module: string;
  subModule: string;
  difficulty: number;
  source: string;
  year: string;
  cognitiveLevel: string;
  material: string;
  groupId: string;
  tags: string;
}

function toForm(question: Question | null): FormState {
  if (question === null) {
    return {
      type: 'single_choice',
      stem: '',
      options: [
        { letter: 'A', text: '' },
        { letter: 'B', text: '' },
        { letter: 'C', text: '' },
        { letter: 'D', text: '' }
      ],
      correctAnswer: 'A',
      explanation: '',
      module: 'verbal',
      subModule: '',
      difficulty: 3,
      source: '',
      year: '',
      cognitiveLevel: '',
      material: '',
      groupId: '',
      tags: ''
    };
  }
  const options =
    question.options !== null
      ? Object.entries(question.options).map(([letter, text]) => ({ letter, text }))
      : [];
  const choice = question.type === 'single_choice' || question.type === 'multiple_choice';
  return {
    type: question.type,
    stem: question.stem,
    options: options.length > 0 ? options : [{ letter: 'A', text: '' }],
    correctAnswer:
      typeof question.correctAnswer === 'string'
        ? question.correctAnswer
        : // 多空填空/非选择题的数组答案用 | 连接（与作答框提示一致），保存时再拆回数组
          question.correctAnswer.join(choice ? ',' : '|'),
    explanation: question.explanation,
    module: question.module,
    subModule: question.subModule,
    difficulty: question.difficulty,
    source: question.source,
    year: question.year === null ? '' : String(question.year),
    cognitiveLevel: question.cognitiveLevel ?? '',
    material: question.material ?? '',
    groupId: question.groupId ?? '',
    tags: question.tags.join('、')
  };
}

export function QuestionEditor({
  initial,
  onClose,
  onSaved
}: {
  initial: Question | null;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}): JSX.Element {
  const [form, setForm] = useState<FormState>(() => toForm(initial));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showPreview, setShowPreview] = useState(true);
  const [taxonomy, setTaxonomy] = useState<TaxonomyEntryView[]>([]);
  const [tagOptions, setTagOptions] = useState<Tag[]>([]);
  // F-1：tag:create 原先无渲染层调用 —— 在此提供「新建标签」入口（先建标签再选中，避免同义标签碎片化）
  const [newTagName, setNewTagName] = useState('');
  const [tagBusy, setTagBusy] = useState(false);
  const [tagError, setTagError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(true, dialogRef);

  const isChoice = form.type === 'single_choice' || form.type === 'multiple_choice';

  // 标准考点建议（taxonomy:byModule）：随模块切换加载；失败静默降级为纯手填，不阻断编辑。
  useEffect(() => {
    let cancelled = false;
    void invoke('taxonomy:byModule', { module: form.module as ExamModule })
      .then((res) => {
        if (!cancelled) setTaxonomy(Array.isArray(res.entries) ? res.entries : []);
      })
      .catch(() => {
        if (!cancelled) setTaxonomy([]);
      });
    return () => {
      cancelled = true;
    };
  }, [form.module]);

  // 已有标签（tag:list）：给出可点击的常用标签，避免同义标签碎片化。
  useEffect(() => {
    let cancelled = false;
    void invoke('tag:list', {})
      .then((res) => {
        if (!cancelled) setTagOptions(Array.isArray(res.tags) ? res.tags : []);
      })
      .catch(() => {
        if (!cancelled) setTagOptions([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const currentTags = useMemo(
    () =>
      form.tags
        .split(/[、,，\s]+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    [form.tags]
  );

  const preview = useMemo(() => form.stem, [form.stem]);

  const patch = (p: Partial<FormState>): void => setForm((f) => ({ ...f, ...p }));

  const toggleTag = (name: string): void => {
    const next = currentTags.includes(name)
      ? currentTags.filter((t) => t !== name)
      : [...currentTags, name];
    patch({ tags: next.join('、') });
  };

  const createTagNow = async (): Promise<void> => {
    const name = newTagName.trim();
    if (name === '' || tagBusy) return;
    setTagBusy(true);
    setTagError(null);
    try {
      const res = await invoke('tag:create', { name, category: 'custom' });
      const tag = res.tag;
      setTagOptions((prev) => (prev.some((t) => t.id === tag.id) ? prev : [...prev, tag]));
      if (!currentTags.includes(tag.name)) patch({ tags: [...currentTags, tag.name].join('、') });
      setNewTagName('');
    } catch (e) {
      setTagError(e instanceof Error ? e.message : String(e));
    } finally {
      setTagBusy(false);
    }
  };

  const addOption = (): void => {
    const used = new Set(form.options.map((o) => o.letter));
    const next = OPTION_LETTERS.find((l) => !used.has(l));
    if (next === undefined) return;
    patch({ options: [...form.options, { letter: next, text: '' }] });
  };

  const removeOption = (letter: string): void => {
    patch({
      options: form.options.filter((o) => o.letter !== letter),
      correctAnswer: isChoice
        ? form.correctAnswer
            .split(',')
            .filter((l) => l.trim().toUpperCase() !== letter)
            .join(',')
        : form.correctAnswer
    });
  };

  const save = async (): Promise<void> => {
    setError(null);
    // 前端完整性校验（提示词 3）：题干非空、选项数、正确答案规则
    if (form.stem.trim().length === 0) {
      setError('题干不能为空');
      return;
    }
    if (isChoice) {
      const filled = form.options.filter((o) => o.text.trim().length > 0);
      if (filled.length < 2) {
        setError('选择题至少需要 2 个有内容的选项');
        return;
      }
      const letters = form.correctAnswer
        .split(/[,\s、]+/)
        .map((s) => s.trim().toUpperCase())
        .filter((s) => s.length > 0);
      if (letters.length === 0) {
        setError('请选择正确答案');
        return;
      }
      if (form.type === 'single_choice' && letters.length !== 1) {
        setError('单选题有且仅有一个正确答案');
        return;
      }
    } else if (form.correctAnswer.trim().length === 0) {
      setError('正确答案不能为空');
      return;
    }

    const optionsRecord: Record<string, string> | null = isChoice
      ? Object.fromEntries(
          form.options.filter((o) => o.text.trim().length > 0).map((o) => [o.letter, o.text])
        )
      : // 非选择题也可能带选项（如判断题 A=正确 / B=错误）：编辑时保留表单里的选项，
        // 否则保存后选项被清空，后续判分只能按 A=对/B=错兜底，可能反转对错。
        form.options.length > 0
        ? Object.fromEntries(
            form.options.filter((o) => o.text.trim().length > 0).map((o) => [o.letter, o.text])
          )
        : null;

    const nonChoiceAnswer: string | string[] =
      form.type === 'fill_blank' && form.correctAnswer.includes('|')
        ? form.correctAnswer
            .split('|')
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : form.correctAnswer;

    setSaving(true);
    try {
      await invoke('question:save', {
        id: initial?.id,
        type: form.type as Question['type'],
        stem: form.stem,
        options: optionsRecord,
        correctAnswer: isChoice
          ? form.correctAnswer
              .split(/[,\s、]+/)
              .map((s) => s.trim().toUpperCase())
              .filter((s) => s.length > 0)
          : nonChoiceAnswer,
        explanation: form.explanation,
        module: form.module as Question['module'],
        subModule: form.subModule,
        difficulty: form.difficulty,
        source: form.source,
        year: form.year === '' ? null : Number.parseInt(form.year, 10),
        cognitiveLevel:
          form.cognitiveLevel === ''
            ? null
            : (form.cognitiveLevel as Question['cognitiveLevel']),
        material: form.material === '' ? null : form.material,
        groupId: form.groupId === '' ? null : form.groupId,
        tags: form.tags
          .split(/[、,;；\s]+/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      });
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  /** 关闭前提示未保存修改：遮罩/X/取消都走这里，避免误触丢失编辑内容 */
  const requestClose = async (): Promise<void> => {
    const dirty = JSON.stringify(form) !== JSON.stringify(toForm(initial));
    if (
      dirty &&
      !(await confirmDialog({
        title: '关闭编辑器',
        message: '关闭将丢弃未保存的修改，确定关闭吗？',
        confirmText: '关闭'
      }))
    ) {
      return;
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={requestClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={initial === null ? '新建题目' : '编辑题目'}
        className="card flex max-h-[92vh] w-[860px] max-w-full flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-700">
          <h3 className="font-semibold">{initial === null ? '新建题目' : '编辑题目'}</h3>
          <button type="button" className="btn-ghost" onClick={requestClose}>
            <X size={16} />
          </button>
        </div>

        <div className="grid flex-1 grid-cols-1 gap-4 overflow-auto p-4 md:grid-cols-2">
          {/* 表单列 */}
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <select
                className="input w-28"
                value={form.type}
                onChange={(e) => {
                  const next = e.target.value;
                  const wasChoice = form.type === 'single_choice' || form.type === 'multiple_choice';
                  const nextChoice = next === 'single_choice' || next === 'multiple_choice';
                  // 选择题 ↔ 非选择题切换时清空不适用字段，避免把 "A" 当作参考答案保存
                  patch(
                    wasChoice && !nextChoice
                      ? { type: next, options: [], correctAnswer: '' }
                      : { type: next }
                  );
                }}
              >
                {QUESTION_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {QUESTION_TYPE_LABELS[t]}
                  </option>
                ))}
              </select>
              <select className="input w-32" value={form.module} onChange={(e) => patch({ module: e.target.value })}>
                {EXAM_MODULES.map((m) => (
                  <option key={m} value={m}>
                    {EXAM_MODULE_LABELS[m]}
                  </option>
                ))}
              </select>
              <select
                className="input w-24"
                value={form.difficulty}
                onChange={(e) => patch({ difficulty: Number.parseInt(e.target.value, 10) })}
              >
                {[1, 2, 3, 4, 5].map((d) => (
                  <option key={d} value={d}>
                    {DIFFICULTY_LABELS[d]}
                  </option>
                ))}
              </select>
              <select
                className="input w-24"
                value={form.cognitiveLevel}
                onChange={(e) => patch({ cognitiveLevel: e.target.value })}
              >
                <option value="">认知层级</option>
                {COGNITIVE_LEVELS.map((c) => (
                  <option key={c} value={c}>
                    {COGNITIVE_LEVEL_LABELS[c]}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex gap-2">
              <input
                className="input flex-1"
                placeholder="二级考点 / 知识点（可从标准考点选择，也可自由填写）"
                value={form.subModule}
                list="taxonomy-suggestions"
                onChange={(e) => patch({ subModule: e.target.value })}
              />
              <datalist id="taxonomy-suggestions">
                {taxonomy.map((entry) => (
                  <option key={entry.path.join('/')} value={entry.name}>
                    {entry.path.slice(0, -1).join(' · ')}
                  </option>
                ))}
              </datalist>
              <input
                className="input flex-1"
                placeholder="来源（年份+地区+试卷名）"
                value={form.source}
                onChange={(e) => patch({ source: e.target.value })}
              />
              <input
                className="input w-20"
                placeholder="年份"
                value={form.year}
                onChange={(e) => patch({ year: e.target.value.replace(/\D/g, '') })}
              />
            </div>
            {taxonomy.length > 0 && (
              <p className="text-xs text-slate-400">
                本模块有 {taxonomy.length} 个标准考点可选（输入框下拉可搜索）；保存后考点目录会自动归类。
              </p>
            )}

            <textarea
              className="input min-h-[120px] w-full font-mono"
              placeholder="题干（支持 Markdown 与 LaTeX：$E=mc^2$）"
              value={form.stem}
              onChange={(e) => patch({ stem: e.target.value })}
            />

            <div className="flex gap-1 text-xs">
              <button
                type="button"
                className={`chip ${showPreview ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
                onClick={() => setShowPreview((v) => !v)}
              >
                预览开/关
              </button>
              <span className="text-slate-400">材料/题组：</span>
            </div>
            <textarea
              className="input min-h-[60px] w-full"
              placeholder="题组材料（资料分析/申论共享材料，可留空）"
              value={form.material}
              onChange={(e) => patch({ material: e.target.value })}
            />
            <input
              className="input w-full"
              placeholder="题组 ID（同一材料的题目填相同 ID）"
              value={form.groupId}
              onChange={(e) => patch({ groupId: e.target.value })}
            />
            {form.groupId !== '' && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                该题属于题组「{form.groupId}」：保存时材料会自动同步到同组全部题目，保证题组材料一致。
              </p>
            )}
            {isChoice && (
              <div className="space-y-1.5">
                {form.options.map((o) => (
                  <div key={o.letter} className="flex items-center gap-2">
                    <label className="flex cursor-pointer items-center gap-1">
                      <input
                        type={form.type === 'single_choice' ? 'radio' : 'checkbox'}
                        name="correct-answer"
                        checked={form.correctAnswer
                          .split(/[,\s、]+/)
                          .map((s) => s.trim().toUpperCase())
                          .includes(o.letter)}
                        onChange={(e) => {
                          if (form.type === 'single_choice') {
                            patch({ correctAnswer: o.letter });
                          } else {
                            const set = new Set(
                              form.correctAnswer
                                .split(/[,\s、]+/)
                                .map((s) => s.trim().toUpperCase())
                                .filter((s) => s.length > 0)
                            );
                            if (e.target.checked) set.add(o.letter);
                            else set.delete(o.letter);
                            patch({ correctAnswer: [...set].sort().join(',') });
                          }
                        }}
                      />
                      <span className="font-medium">{o.letter}.</span>
                    </label>
                    <input
                      className="input flex-1"
                      value={o.text}
                      onChange={(e) =>
                        patch({
                          options: form.options.map((item) =>
                            item.letter === o.letter ? { ...item, text: e.target.value } : item
                          )
                        })
                      }
                    />
                    <button
                      type="button"
                      className="btn-ghost px-1"
                      onClick={() => removeOption(o.letter)}
                      title="删除选项"
                    >
                      <X size={14} />
                    </button>
                  </div>
                ))}
                <button type="button" className="btn-outline text-xs" onClick={addOption}>
                  <Plus size={12} /> 添加选项
                </button>
                <p className="text-xs text-slate-400">勾选 = 标记正确答案（单选单选，多选多选）</p>
              </div>
            )}
            {!isChoice && (
              <textarea
                className="input min-h-[60px] w-full"
                placeholder="正确答案 / 参考答案"
                value={form.correctAnswer}
                onChange={(e) => patch({ correctAnswer: e.target.value })}
              />
            )}

            <textarea
              className="input min-h-[80px] w-full"
              placeholder="解析（Markdown）"
              value={form.explanation}
              onChange={(e) => patch({ explanation: e.target.value })}
            />
            <input
              className="input w-full"
              placeholder="标签（顿号/逗号分隔）"
              value={form.tags}
              onChange={(e) => patch({ tags: e.target.value })}
            />
            {tagOptions.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-slate-400">已有标签：</span>
                {tagOptions.slice(0, 16).map((tag) => {
                  const active = currentTags.includes(tag.name);
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      className={`chip ${
                        active
                          ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300'
                          : 'border-slate-300 text-slate-500 dark:border-slate-600 dark:text-slate-400'
                      }`}
                      onClick={() => toggleTag(tag.name)}
                      title={active ? '点击移除该标签' : '点击添加该标签'}
                    >
                      {tag.name}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                className="input h-8 w-44 px-2 py-1 text-xs"
                placeholder="新建标签名称（最多 50 字）"
                maxLength={50}
                value={newTagName}
                onChange={(e) => setNewTagName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void createTagNow();
                  }
                }}
              />
              <button
                type="button"
                className="btn-outline px-2 py-1 text-xs"
                disabled={tagBusy || newTagName.trim() === ''}
                onClick={() => void createTagNow()}
              >
                {tagBusy ? '创建中…' : '新建标签'}
              </button>
              {tagError !== null && <span className="text-xs text-red-500">{tagError}</span>}
            </div>
          </div>

          {/* 预览列 */}
          {showPreview && (
            <div className="overflow-auto rounded-md border border-slate-200 p-3 dark:border-slate-600">
              <div className="mb-2 text-xs font-semibold text-slate-400">实时预览</div>
              <MarkdownView content={preview} />
              {form.explanation !== '' && (
                <>
                  <div className="mt-4 mb-1 text-xs font-semibold text-slate-400">解析预览</div>
                  <MarkdownView content={form.explanation} />
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 dark:border-slate-700">
          <span className="text-sm text-red-600">{error}</span>
          <div className="flex gap-2">
            <button type="button" className="btn-ghost" onClick={requestClose}>
              取消
            </button>
            <button type="button" className="btn-primary" disabled={saving} onClick={() => void save()}>
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
