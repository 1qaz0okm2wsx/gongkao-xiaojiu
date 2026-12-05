/**
 * 源数据缺失提示：粉笔源 JSON 中没有答案/解析时显式告知用户。
 * 不使用任何推测内容补全，符合「题库必须真实、绝不编造」的口径。
 */
export function SourceMissingNotice({ kind }: { kind: 'answer' | 'explanation' }) {
  return (
    <div
      role="note"
      className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200"
    >
      {kind === 'answer'
        ? '本题参考答案在粉笔源数据中缺失。应用不会编造答案，请结合给定材料自行作答。'
        : '本题解析在粉笔源数据中缺失。应用不会编造解析。'}
    </div>
  );
}
