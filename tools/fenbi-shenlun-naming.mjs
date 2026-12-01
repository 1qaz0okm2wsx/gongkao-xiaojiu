/**
 * tools/fenbi-shenlun-naming.mjs — 申论试卷的展示名 / 卷别 / 目录映射（更新器与建库脚本共用）。
 *
 * 输入为 fenbi-shenlun-enumerate.mjs 产出的公开元数据：
 *   [{ paperId, name, date, labelId, labelName, difficulty, ... }]
 * 输出统一队列项：
 *   { paperId, rawName, year, group, region, variant, source, folder, labelId, labelName, difficulty }
 */

const MUNICIPAL = new Set(['广州', '深圳']);
const PUBLIC_SECURITY = new Set(['公安招警和公检法']);

function stripSpaces(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function parseYear(name, date) {
  const m = /(\d{4})年/.exec(name);
  if (m) return Number(m[1]);
  const d = /(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/.exec(name);
  if (d) return Number(d[1]);
  const fromDate = /^(\d{4})-/.exec(String(date ?? ''));
  return fromDate ? Number(fromDate[1]) : 2000;
}

function parseVariant(name) {
  const m = /（([^）]+)）/.exec(name);
  let v = m ? m[1] : '';
  v = v.replace(/网友回忆版/g, '').replace(/^[省市县区盟旗]+(?=[A-Za-z一二三四五六七八九十])/, '');
  v = v.replace(
    /^(安徽|北京|福建|甘肃|广东|广西|贵州|海南|河北|河南|黑龙江|湖北|湖南|吉林|江苏|江西|辽宁|内蒙古|宁夏|青海|山东|山西|陕西|上海|四川|天津|新疆兵团|新疆|云南|浙江|重庆|广州|深圳)/,
    ''
  );
  v = v.replace(/公务员考试|公考/g, '').replace(/\s+/g, '').replace(/^、+|、+$/g, '');
  return v;
}

function variantFolder(variant, group) {
  if (group !== '国考') return '';
  if (/副省级/.test(variant)) return '副省级';
  if (/地市级/.test(variant)) return '地市级';
  if (/行政执法/.test(variant)) return '行政执法';
  return '未分卷';
}

function parseMini(name, date) {
  const m = /小模考\s*(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/.exec(name);
  if (m) return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  const d = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(date ?? ''));
  if (d) return { year: Number(d[1]), month: Number(d[2]), day: Number(d[3]) };
  return { year: parseYear(name, date), month: 0, day: 0 };
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/**
 * 把枚举结果转成唯一试卷队列；paperId 去重，source 冲突时追加（2）（3）序号。
 * @param {Array<Record<string, unknown>>} input
 */
export function planShenlunPapers(input) {
  const seen = new Set();
  const papers = [];
  for (const p of input) {
    if (seen.has(p.paperId)) continue;
    seen.add(p.paperId);
    const name = stripSpaces(p.name);
    const isMini = p.labelName === '小模考' || /小模考/.test(name);
    let group;
    let region;
    let variant = parseVariant(name);
    let year = parseYear(name, p.date);
    let folder;
    let source;

    if (isMini) {
      const mini = parseMini(name, p.date);
      year = mini.year;
      group = '小模考';
      region = '小模考';
      variant = '';
      folder = `小模考/${year}`;
      source = `${year} 申论小模考 ${pad(mini.month)}-${pad(mini.day)}`;
    } else if (p.labelName === '国考') {
      group = '国考';
      region = '国考';
      if (!variant) variant = '未分卷';
      folder = `国考/${variantFolder(variant, group)}/${year}`;
      source = `${year} 国考 ${variantFolder(variant, group)} 申论`;
    } else if (p.labelName === '选调生') {
      group = '选调';
      region = '选调生';
      if (!variant) variant = '未分卷';
      folder = `选调/选调生/${year}`;
      source = `${year} 选调生 ${variant} 申论`;
    } else if (PUBLIC_SECURITY.has(p.labelName)) {
      group = '公安招警';
      region = '公安招警';
      if (!variant) variant = '未分卷';
      folder = `公安招警/${year}`;
      source = `${year} 公安招警 ${variant} 申论`;
    } else if (MUNICIPAL.has(p.labelName)) {
      group = '市考';
      region = p.labelName;
      if (!variant) variant = '未分卷';
      folder = `市考/${region}/${year}`;
      source = `${year} ${region} 公考 ${variant} 申论`;
    } else {
      group = '省考';
      region = p.labelName;
      if (!variant) variant = '未分卷';
      folder = `省考/${region}/${year}`;
      source = `${year} ${region} 公考 ${variant} 申论`;
    }

    const baseSource = source;
    let suffix = 2;
    while (papers.some((x) => x.source === source)) {
      source = `${baseSource}（${suffix}）`;
      suffix += 1;
    }

    papers.push({
      paperId: p.paperId,
      rawName: p.name,
      year,
      group,
      region,
      variant,
      source,
      folder,
      labelId: p.labelId,
      labelName: p.labelName,
      difficulty: typeof p.difficulty === 'number' ? Math.max(0, Math.min(5, p.difficulty)) : 0
    });
  }
  return papers;
}
