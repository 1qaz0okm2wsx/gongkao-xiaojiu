/**
 * tools/fenbi-paper-naming.mjs — 试卷展示名 / 卷别 / 目录的统一规则（抓取、整理、复核共用）。
 *
 * 唯一依据是粉笔返回的真实卷名 `info.name`，不做猜测：
 *   「2026年国家公务员录用考试《行测》题（副省级网友回忆版）」
 *   「2019年420联考《行测》题（吉林乙级）（网友回忆版）」
 *   「2014年黑龙江省政法干警考试《行政职业能力测验》试卷（专科）」
 */

const NOISE = /网友回忆版?|考生回忆版?|精选|节选|整理版|回忆版|完整版/g;

const PROVINCES = [
  '内蒙古', '黑龙江', '新疆生产建设兵团', '新疆', '西藏', '宁夏', '广西',
  '北京', '天津', '上海', '重庆', '河北', '山西', '辽宁', '吉林', '江苏', '浙江',
  '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南', '广东', '海南', '四川',
  '贵州', '云南', '陕西', '甘肃', '青海', '深圳', '广州',
];

const KEYWORDS = [
  [/选调/, '选调'], [/村官/, '村官'], [/优选计划/, '优选计划'],
  [/思维能力测验/, '思维能力测验'], [/综合行政能力测验/, '综合行政能力测验'],
  [/行测1/, '行测1'], [/行测2/, '行测2'],
  [/行政执法/, '行政执法'], [/公检法/, '公检法卷'], [/边远地区/, '边远地区卷'],
  [/乡镇/, '乡镇卷'], [/县级/, '县级卷'], [/法检/, '法检'], [/监狱/, '监狱'],
  [/戒毒/, '戒毒'], [/公安/, '公安'], [/党群/, '党群'], [/到基层/, '基层'],
  [/上半年/, '上半年'], [/下半年/, '下半年'], [/春季/, '春季'], [/秋季/, '秋季'],
  [/省直/, '省直'], [/市直/, '市直'], [/单考区/, '单考区'], [/兵团/, '兵团'],
  [/综合知识/, '综合知识'], [/综合能力测试|综合测试/, '综合测试'],
];

const GROUPS = new Set(['国考', '省考', '市考', '选调', '政法干警']);

export function safeSegment(value) {
  return String(value).replace(/[\\/:*?"<>|\r\n]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function dedupe(tokens) {
  const kept = [];
  for (const token of tokens) {
    const norm = token.replace(/\s+/g, '');
    if (norm === '') continue;
    if (kept.some((x) => x.norm === norm || x.norm.includes(norm) || norm.includes(x.norm))) continue;
    kept.push({ token, norm });
  }
  return kept.map((x) => x.token);
}

function parenTokens(rawName) {
  const tokens = [];
  const re = /[（(]([^（）()]*)[）)]/g;
  let match;
  while ((match = re.exec(rawName)) !== null) {
    let token = match[1].replace(NOISE, '').replace(/\s+/g, ' ').trim();
    if (token === '') continue;
    if (token.includes('/') || token.includes('、') || token.length > 10) token = '联考';
    tokens.push(token);
  }
  return dedupe(tokens);
}

/** 从真实卷名提取卷别词：优先括号内容，其次标题关键词。 */
export function descriptors(rawName, group) {
  let out = [];
  const session = /(\d{3})联考/.exec(rawName);
  if (session) out.push(`${session[1]}联考`);

  const paren = parenTokens(rawName);
  out = out.concat(paren);
  if (paren.length === 0) {
    for (const [re, label] of KEYWORDS) if (re.test(rawName)) out.push(label);
  }
  out = dedupe(out);
  if (out.some((t) => /\d{3}联考/.test(t))) out = out.filter((t) => t !== '联考');
  if (group === '选调') out = out.filter((t) => !/^选调/.test(t));
  return out;
}

export function provinceOf(rawName) {
  for (const province of PROVINCES) {
    if (rawName.includes(province)) return province === '新疆生产建设兵团' ? '兵团' : province;
  }
  return '';
}

/** 国考卷别：2015 年起分副省级/地市级，2022 年起增加行政执法；更早年份不分卷。 */
export function nationalVariant(rawName) {
  if (/行政执法/.test(rawName)) return '行政执法';
  if (/省部级/.test(rawName)) return '省部级';
  if (/副省级/.test(rawName)) return '副省级';
  if (/地市级/.test(rawName)) return '地市级';
  return '';
}

export function nationalVariantFolder(rawName) {
  const variant = nationalVariant(rawName);
  if (variant === '行政执法') return '行政执法';
  if (variant === '副省级' || variant === '省部级') return '副省级';
  if (variant === '地市级') return '地市级';
  return '未分卷';
}

/**
 * 生成展示名。
 * @returns {{region: string, source: string, variant: string}}
 */
export function composeName({ group, year, region, rawName }) {
  if (!GROUPS.has(group)) throw new Error(`未知考试类型: ${group}`);
  if (group === '国考') {
    const variant = nationalVariant(rawName);
    const source = variant === '' ? `${year} 国考 行测` : `${year} 国考 ${variant}`;
    return { region: '国考', source, variant };
  }
  const province = provinceOf(rawName);
  let effectiveRegion = region;
  if ((group === '选调' || group === '政法干警') && province !== '') effectiveRegion = province;
  const label = group;
  const words = descriptors(rawName, group);
  const head = effectiveRegion === label ? label : `${effectiveRegion} ${label}`;
  const source = `${year} ${head}${words.length > 0 ? ` ${words.join(' ')}` : ''}`;
  return { region: effectiveRegion, source, variant: words.join(' ') };
}

/** 目录：国考按卷别，其余按地区（选调/政法干警按年份）。 */
export function folderOf({ group, year, region, rawName }) {
  if (group === '国考') return `国考/${nationalVariantFolder(rawName ?? '')}/${year}`;
  if (group === '省考') return `省考/${region}/${year}`;
  if (group === '市考') return `市考/${region}/${year}`;
  if (GROUPS.has(group)) return `${group}/${year}`;
  throw new Error(`未知考试类型: ${group}`);
}

export function fileNameOf({ source, paperId }) {
  return `${safeSegment(`${source}-${paperId}`)}.pdf`;
}
