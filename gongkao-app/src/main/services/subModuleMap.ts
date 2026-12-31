/**
 * services/subModuleMap.ts — 知识点（subModule）到「模块内宽口径子模块」的映射。
 *
 * 源 JSON 组卷（selectSourceBySubModules）与数据库题池组卷（paperComposer.composeModuleBalance）
 * 共用同一套映射，保证两条组卷路径对 `subModuleCounts` 的解释一致：
 * 言语 → 选词填空 / 片段阅读 / 语句表达；判断 → 图形推理 / 定义判断 / 逻辑判断 / 类比推理。
 * 其余模块返回 null（不使用宽口径目标）。
 */
import type { ExamModule } from '@shared/types';

export function broadSubModule(module: ExamModule, keypoint: string | undefined): string | null {
  const name = (keypoint ?? '').trim();
  if (module === 'verbal') {
    if (/语句|排序|接语|衔接|下文推断/.test(name)) return '语句表达';
    if (/词句理解/.test(name)) return '片段阅读';
    if (/选词|填空|成语|实词|虚词|词的辨析|混搭/.test(name)) return '选词填空';
    return '片段阅读';
  }
  if (module === 'judgment') {
    if (/图形|数量规律|位置规律|样式规律|属性规律|空间|六面体|截面|视图|拼合|黑白块|特殊规律/.test(name)) {
      return '图形推理';
    }
    if (/定义/.test(name)) return '定义判断';
    // 类比推理的 keypoint 常写作「语义-其他 / 逻辑关系-对应关系 / 语义关系-近义关系」，
    // 不一定带「类比」二字；必须在逻辑判断之前识别。
    if (/类比|语义|逻辑关系|全同|近义|反义|并列|包容|交叉|对应/.test(name)) {
      return '类比推理';
    }
    return '逻辑判断';
  }
  return null;
}
