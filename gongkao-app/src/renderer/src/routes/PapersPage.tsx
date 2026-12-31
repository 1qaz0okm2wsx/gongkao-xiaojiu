/**
 * routes/PapersPage.tsx — 历年试卷（对标粉笔题库「历年试卷」）。
 *
 * 按题目来源（source = 年份 + 地区 + 试卷名）聚合成一张张试卷：
 * 顶部「推荐 / 国考 / 省考 …」分类胶囊（客户端归类，不改后端），
 * 行内展示 难度 / 题量 / 做过几次 / 最高分，右侧是状态胶囊与「开始练习 / 继续做题 / 查看报告」。
 * 整卷开练不抽样、不洗牌，按行测模块顺序排列；同卷可反复练习，历史记录保留。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, FileText, Play, Search, X } from 'lucide-react';
import { invoke } from '@renderer/lib/ipc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { ComposeDialog } from '@renderer/components/practice/ComposeDialog';
import type { ComposeYearRange } from '@renderer/components/practice/ComposeDialog';
import { useSourceProgress } from '@renderer/lib/useSourceProgress';
import { useReloadOnContentChange } from '@renderer/lib/contentRefresh';
import { useFocusTrap } from '@renderer/lib/focusTrap';
import type {
  ContentPackPaper,
  PaperDetail,
  PaperSourceSummary,
  Question,
  SourceLibraryOverview,
  SourceLibraryPaper
} from '@shared/types';
import { EXAM_MODULE_LABELS, EXAM_MODULES, QUESTION_TYPE_LABELS } from '@shared/types';
import { summarizeStem } from '@shared/text';

/** 历年试卷行：已入库来自数据库，未导入来自项目内源题库（并明确标记） */
type PaperRow = PaperSourceSummary & {
  sourceOnly?: boolean;
  sourcePaperId?: number;
  sourceStatus?: SourceLibraryPaper['status'];
  pdfAvailable?: boolean;
  /** 申论：直接来自内容包/本地 JSON 的卷（点击时按需导入该卷） */
  packPaperId?: string;
  subject?: 'xingce' | 'shenlun';
  /** 粉笔筛选分类（与网页一致） */
  category?: string;
  subCategory?: string;
  categories?: string[];
  subCategories?: string[];
  recommended?: boolean;
};

const PAGE_SIZE = 10;

/**
 * 源题库概览在渲染层的短缓存：7,474 套明细约 3.6MB，避免每次进入试卷页都重新传输和分配。
 * 导入试卷后主动清空；其余情况 60 秒内复用。
 */
let sourceOverviewCache: { at: number; overview: SourceLibraryOverview } | null = null;
const SOURCE_OVERVIEW_TTL_MS = 60_000;

function clearSourceOverviewCache(): void {
  sourceOverviewCache = null;
}

async function getSourceOverview(): Promise<SourceLibraryOverview | null> {
  const now = Date.now();
  if (sourceOverviewCache !== null && now - sourceOverviewCache.at < SOURCE_OVERVIEW_TTL_MS) {
    return sourceOverviewCache.overview;
  }
  const overview = await invoke('source:library', {}).catch(() => null);
  if (overview !== null) sourceOverviewCache = { at: now, overview };
  return overview;
}

/** 粉笔「历年试卷」一级筛选按钮顺序（截图同款）。「推荐」是聚合入口，不是文件夹分类。 */
const XINGCE_CATEGORY_ORDER = [
  '推荐', '国考', '国考模拟题', '省考模拟题',
  '安徽', '北京', '福建', '甘肃', '广东', '广西', '贵州', '海南', '河北', '河南', '黑龙江', '湖北', '湖南',
  '吉林', '江苏', '江西', '辽宁', '内蒙古', '宁夏', '青海', '山东', '山西', '陕西', '上海', '四川', '天津',
  '西藏', '新疆', '云南', '浙江', '重庆',
  '深圳市考', '广州市考', '政法干警', '选调'
] as const;

/** 申论筛选按钮顺序（粉笔申论题库分类） */
const SHENLUN_CATEGORY_ORDER = [
  '推荐', '小模考', '国考',
  '安徽', '北京', '福建', '甘肃', '广东', '广西', '贵州', '海南', '河北', '河南', '黑龙江', '湖北', '湖南',
  '吉林', '江苏', '江西', '辽宁', '内蒙古', '宁夏', '青海', '山东', '山西', '陕西', '上海', '四川', '天津',
  '新疆', '新疆兵团', '云南', '浙江', '重庆', '广州', '深圳', '选调生', '公安招警和公检法'
] as const;

/** 省考模拟题的第二级按钮（截图同款，通用卷排第一） */
const PROVINCE_MOCK_ORDER = [
  '通用卷', '西藏', '上海', '安徽', '北京', '重庆', '福建', '广东', '广西', '贵州', '甘肃', '海南', '河北',
  '河南', '黑龙江', '湖北', '湖南', '江苏', '吉林', '江西', '辽宁', '内蒙古', '宁夏', '青海', '山东', '山西',
  '陕西', '深圳', '四川', '天津', '新疆', '云南', '浙江'
] as const;

/**
 * source 归类规则（按优先级匹配，先判「模拟」再落到具体考试）：
 * 国考 / 国家公务员 → 国考（含模拟 → 国考模拟）；
 * 省考 / 联考 → 省考（含模拟 → 省考模拟）；
 * 事业单位 → 事业单位；选调 → 选调；市考 / 深圳市考 / 广州市考 → 市考；其余 → 其他。
 */
function categorize(source: string): string {
  const mock = source.includes('模拟');
  if (source.includes('国考') || source.includes('国家公务员')) return mock ? '国考模拟' : '国考';
  if (source.includes('省考') || source.includes('联考')) return mock ? '省考模拟' : '省考';
  if (source.includes('事业单位')) return '事业单位';
  if (source.includes('选调')) return '选调';
  if (source.includes('市考') || source.includes('深圳市考') || source.includes('广州市考')) return '市考';
  return '其他';
}

/** 一套卷所属的粉笔分类；新数据来自 JSON 目录，旧数据回退按卷名归类。 */
function rowCategoriesOf(paper: PaperRow): string[] {
  if (Array.isArray(paper.categories) && paper.categories.length > 0) return paper.categories;
  if (paper.category !== undefined && paper.category !== '') return [paper.category];
  return [categorize(paper.source)];
}

function rowSubCategoriesOf(paper: PaperRow): string[] {
  if (Array.isArray(paper.subCategories) && paper.subCategories.length > 0) return paper.subCategories;
  return paper.subCategory !== undefined && paper.subCategory !== '' ? [paper.subCategory] : [];
}

/** 申论试卷判定：模块分布里有申论模块，或来源名称含「申论」 */
function isShenlunPaper(paper: PaperRow): boolean {
  if (paper.subject === 'shenlun') return true;
  if (Object.keys(paper.moduleCounts).some((module) => module.startsWith('shenlun_'))) {
    return true;
  }
  return /申论/.test(paper.source);
}

type PaperStatus = 'new' | 'unfinished' | 'done';

const STATUS_META: Readonly<Record<PaperStatus, { label: string; cls: string }>> = {
  new: { label: '未完成', cls: 'bg-orange-50 text-orange-500 dark:bg-orange-900/30 dark:text-orange-300' },
  unfinished: { label: '进行中', cls: 'bg-blue-50 text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300' },
  done: { label: '已完成', cls: 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-300' }
};

function yearOf(p: PaperSourceSummary): number | null {
  if (p.year !== null) return p.year;
  const m = /^(\d{4})/.exec(p.source);
  return m !== null ? Number(m[1]) : null;
}

function sourceToPaperRow(paper: SourceLibraryPaper): PaperRow {
  return {
    id: paper.id,
    source: paper.source,
    year: paper.year,
    region: paper.region,
    examType: paper.group,
    variant: paper.variant,
    difficulty: paper.difficulty,
    questionCount: paper.questionCount,
    // 未导入前不展示图片题数（导入后由数据库真实统计，不预估）
    imageQuestionCount: 0,
    chapters: paper.chapters,
    pdfFile: paper.pdfFile,
    avgDifficulty: paper.difficulty,
    moduleCounts: {},
    attempts: 0,
    finishedAttempts: 0,
    bestScore: null,
    lastSessionId: null,
    lastFinished: false,
    sourceOnly: true,
    sourcePaperId: paper.paperId,
    sourceStatus: paper.status,
    pdfAvailable: paper.pdfAvailable,
    ...(paper.category === undefined ? {} : { category: paper.category }),
    ...(paper.subCategory === undefined ? {} : { subCategory: paper.subCategory }),
    ...(paper.categories === undefined ? {} : { categories: paper.categories }),
    ...(paper.subCategories === undefined ? {} : { subCategories: paper.subCategories }),
    ...(paper.recommended === undefined ? {} : { recommended: paper.recommended })
  };
}

function answerText(question: Question): string {
  const answer = question.correctAnswer;
  const raw = typeof answer === 'string' ? answer : answer.join('、');
  if (question.type === 'true_false') {
    const v = String(raw).trim().toLowerCase();
    if (['true', '对', '正确', 'a'].includes(v)) return '对';
    if (['false', '错', '错误', 'b'].includes(v)) return '错';
  }
  return raw;
}

export function PapersPage(): JSX.Element {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // 首页「申论 → 历年试卷」带 ?section=shenlun 进入，只显示申论卷
  const rawSection = searchParams.get('section');
  const section: 'xingce' | 'shenlun' | '' =
    rawSection === 'shenlun' ? 'shenlun' : rawSection === 'xingce' ? 'xingce' : '';
  // 智能组卷弹窗（点击试卷分布图 / 按年份智能组卷）
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeRange, setComposeRange] = useState<ComposeYearRange>('all');
  const [papers, setPapers] = useState<PaperRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<string>('推荐');
  /** 省考模拟题的第二级筛选（通用卷 / 江苏 …）；其它分类为空 */
  const [subCategory, setSubCategory] = useState<string>('');
  const [region, setRegion] = useState<string>('全部');
  const [year, setYear] = useState<number | 'all'>('all');
  const [keyword, setKeyword] = useState(searchParams.get('keyword') ?? '');

  // 顶栏全局搜索：已经停在试卷页时再次提交新关键字，URL 变化必须同步到筛选框。
  // 旧实现只在挂载时读一次 searchParams，同页搜索不会生效（题库页已有正确实现）。
  const urlKeyword = searchParams.get('keyword');
  useEffect(() => {
    setKeyword(urlKeyword ?? '');
  }, [urlKeyword]);
  const [page, setPage] = useState(1);
  const [busySource, setBusySource] = useState<string | null>(null);
  const [detail, setDetail] = useState<PaperDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [preview, setPreview] = useState<Question | null>(null);
  const detailDialogRef = useRef<HTMLDivElement>(null);
  const previewDialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(detail !== null, detailDialogRef);
  useFocusTrap(preview !== null, previewDialogRef);
  const [pdfMessage, setPdfMessage] = useState<string | null>(null);
  // 只有「本次操作确实在导入源卷」时才展示进度条；否则 useSourceProgress 会保留
  // 上一次导入的 done 事件，点已入库试卷时短暂显示过期进度。
  const [importingSource, setImportingSource] = useState(false);
  // 防止快速双击「开始练习」创建两套会话（busySource 的 setState 是异步的）
  const startingRef = useRef(false);
  // 预览/详情请求序号：慢响应不能覆盖用户后点开的试卷/题目
  const detailSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const [scope, setScope] = useState<{ total: number; imported: number } | null>(null);
  const [shenlunTotal, setShenlunTotal] = useState(0);
  const importProgress = useSourceProgress();

  const load = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const [dbRes, libRes, shenlunRes] = await Promise.all([
        invoke('paper:listSources', {}).catch(() => null),
        getSourceOverview(),
        invoke('shenlun:listPapers', {}).catch(() => null)
      ]);
      if (seq !== loadSeqRef.current) return;
      const dbPapers: PaperRow[] = Array.isArray(dbRes?.papers) ? dbRes.papers : [];
      const overview =
        libRes !== null && typeof libRes === 'object' && Array.isArray(libRes.papers)
          ? libRes
          : null;
      if (overview !== null) {
        setScope({ total: overview.totalPapers, imported: overview.importedPapers });
      } else {
        setScope(null);
      }

      const sourceById = new Map((overview?.papers ?? []).map((paper) => [paper.id, paper]));
      const dbIds = new Set(dbPapers.map((paper) => paper.id));
      const dbSources = new Set(dbPapers.map((paper) => paper.source));
      const importedRows: PaperRow[] = dbPapers.map((paper) => {
        const sourcePaper = sourceById.get(paper.id);
        return {
          ...paper,
          sourceStatus: sourcePaper?.status ?? 'imported',
          pdfAvailable:
            sourcePaper?.pdfAvailable ??
            (paper.pdfFile !== null && paper.pdfFile.trim() !== ''),
          ...(sourcePaper?.category === undefined ? {} : { category: sourcePaper.category }),
          ...(sourcePaper?.subCategory === undefined ? {} : { subCategory: sourcePaper.subCategory }),
          ...(sourcePaper?.categories === undefined ? {} : { categories: sourcePaper.categories }),
          ...(sourcePaper?.subCategories === undefined ? {} : { subCategories: sourcePaper.subCategories }),
          ...(sourcePaper?.recommended === undefined ? {} : { recommended: sourcePaper.recommended })
        };
      });
      // 地区试卷也进入「历年试卷」列表：未导入的明确标记为「未导入·可导入」，
      // 不参与题库题量/正确率统计；点击行时先按源 JSON 导入再开始。
      const extraRows: PaperRow[] = (overview?.papers ?? [])
        .filter((paper) => !paper.imported && !dbIds.has(paper.id) && !dbSources.has(paper.source))
        .map(sourceToPaperRow);
      // 申论卷直接从内容包 JSON 读取目录；点击某套卷时才按需导入该卷题目。
      const shenlunPapers: ContentPackPaper[] = Array.isArray(shenlunRes?.papers)
        ? (shenlunRes.papers as ContentPackPaper[])
        : [];
      const shenlunRows: PaperRow[] = shenlunPapers
        .filter((paper) => !dbIds.has(paper.id) && !dbSources.has(paper.source))
        .map((paper) => ({
          id: paper.id,
          source: paper.source,
          year: paper.year,
          region: paper.region,
          examType: paper.examType,
          variant: paper.variant,
          difficulty: paper.difficulty,
          questionCount: paper.questionCount,
          imageQuestionCount: 0,
          chapters: paper.chapters,
          pdfFile: paper.pdfFile ?? null,
          avgDifficulty: paper.difficulty,
          moduleCounts: {},
          attempts: 0,
          finishedAttempts: 0,
          bestScore: null,
          lastSessionId: null,
          lastFinished: false,
          sourceOnly: true,
          packPaperId: paper.id,
          subject: 'shenlun',
          ...(paper.category === undefined ? {} : { category: paper.category }),
          ...(paper.subCategory === undefined ? {} : { subCategory: paper.subCategory }),
          ...(paper.categories === undefined ? {} : { categories: paper.categories }),
          ...(paper.subCategories === undefined ? {} : { subCategories: paper.subCategories }),
          ...(paper.recommended === undefined ? {} : { recommended: paper.recommended })
        }));
      setShenlunTotal(shenlunPapers.length);
      setPapers([...importedRows, ...extraRows, ...shenlunRows]);
      setError(null);
    } catch (e) {
      // 读取失败时保留上一次的列表：清空后会显示成「没有试卷」，把真实错误藏起来。
      if (seq === loadSeqRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useReloadOnContentChange(load);

  const years = useMemo(
    () => [...new Set(papers.map(yearOf).filter((y): y is number => y !== null))].sort((a, b) => b - a),
    [papers]
  );

  /** 试卷分布图：各年份的试卷套数（点击柱子按年份生成智能组卷） */
  const yearStats = useMemo(() => {
    const map = new Map<number, number>();
    for (const paper of papers) {
      if (section === 'shenlun' && !isShenlunPaper(paper)) continue;
      if (section === 'xingce' && isShenlunPaper(paper)) continue;
      const y = yearOf(paper);
      if (y === null) continue;
      map.set(y, (map.get(y) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[0] - a[0]);
  }, [papers, section]);
  const maxYearCount = Math.max(1, ...yearStats.map(([, count]) => count));

  /** 点击分布图某一年：按该年份所在的最近范围打开「设置出题年份」 */
  const openComposeForYear = (targetYear: number): void => {
    const nowYear = new Date().getFullYear();
    const range: ComposeYearRange =
      targetYear >= nowYear - 4 ? '5y' : targetYear >= nowYear - 9 ? '10y' : 'all';
    setComposeRange(range);
    setComposeOpen(true);
  };
  const sectionPapers = useMemo(
    () =>
      papers.filter((p) =>
        section === '' ? true : section === 'shenlun' ? isShenlunPaper(p) : !isShenlunPaper(p)
      ),
    [papers, section]
  );

  const regions = useMemo(
    () =>
      [...new Set(sectionPapers.map((paper) => paper.region).filter((value) => value !== ''))].sort((a, b) =>
        a.localeCompare(b, 'zh-CN')
      ),
    [sectionPapers]
  );

  /** 新数据是否带粉笔分类（本地 JSON 目录）；旧数据没有分类时，推荐仍按全部卷处理 */
  const hasCategoryData = useMemo(
    () => sectionPapers.some((p) => (p.categories?.length ?? 0) > 0 || p.category !== undefined),
    [sectionPapers]
  );

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of sectionPapers) {
      for (const c of rowCategoriesOf(p)) map.set(c, (map.get(c) ?? 0) + 1);
    }
    // 与粉笔一致：推荐 = 国考卷
    map.set(
      '推荐',
      hasCategoryData
        ? sectionPapers.filter((p) => rowCategoriesOf(p).includes('国考')).length
        : sectionPapers.length
    );
    return map;
  }, [sectionPapers, hasCategoryData]);

  const categoryOrder = useMemo<string[]>(() => {
    if (section === 'shenlun') return [...SHENLUN_CATEGORY_ORDER];
    if (section === 'xingce') return [...XINGCE_CATEGORY_ORDER];
    const seen = new Set<string>(XINGCE_CATEGORY_ORDER);
    return [...XINGCE_CATEGORY_ORDER, ...SHENLUN_CATEGORY_ORDER.filter((c) => !seen.has(c))];
  }, [section]);

  const categories = useMemo(() => {
    const known = new Set<string>(categoryOrder);
    const extras = [...new Set(sectionPapers.flatMap((p) => rowCategoriesOf(p)))]
      .filter((c) => c !== '推荐' && !known.has(c))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    return [...categoryOrder, ...extras].filter(
      (c) => c === '推荐' || (categoryCounts.get(c) ?? 0) > 0
    );
  }, [categoryOrder, categoryCounts, sectionPapers]);

  /** 省考模拟题的第二级按钮：通用卷 / 西藏 / … / 浙江（与网页一致） */
  const subCategoryOptions = useMemo(() => {
    if (category !== '省考模拟题') return [] as string[];
    const counts = new Map<string, number>();
    for (const p of sectionPapers) {
      if (!rowCategoriesOf(p).includes('省考模拟题')) continue;
      for (const s of rowSubCategoriesOf(p)) counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    const known = new Set<string>(PROVINCE_MOCK_ORDER);
    const extras = [...counts.keys()]
      .filter((s) => !known.has(s))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    return [...PROVINCE_MOCK_ORDER, ...extras].filter((s) => (counts.get(s) ?? 0) > 0);
  }, [category, sectionPapers]);

  // 科目页签切换后，当前分类可能不存在：回到推荐
  useEffect(() => {
    if (!categories.includes(category)) setCategory('推荐');
  }, [categories, category]);

  // 切到省考模拟题时默认「通用卷」，与网页第二级筛选一致
  useEffect(() => {
    if (category !== '省考模拟题') {
      if (subCategory !== '') setSubCategory('');
      return;
    }
    if (subCategoryOptions.length === 0) return;
    if (!subCategoryOptions.includes(subCategory)) setSubCategory(subCategoryOptions[0] ?? '');
  }, [category, subCategory, subCategoryOptions]);

  const visible = useMemo(() => {
    const k = keyword.trim().toLowerCase();
    return sectionPapers.filter((p) => {
      const cats = rowCategoriesOf(p);
      if (category === '推荐') {
        if (hasCategoryData) {
          if (!cats.includes('国考')) return false;
        }
      } else if (!cats.includes(category)) {
        return false;
      }
      if (category === '省考模拟题' && subCategory !== '') {
        if (!rowSubCategoriesOf(p).includes(subCategory)) return false;
      }
      if (region !== '全部' && p.region !== region) return false;
      if (year !== 'all' && yearOf(p) !== year) return false;
      if (k !== '' && !p.source.toLowerCase().includes(k)) return false;
      return true;
    });
  }, [sectionPapers, category, subCategory, hasCategoryData, region, year, keyword]);

  const totalPages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const pageItems = visible.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  // 数据刷新后筛选结果变短时，页码可能超出范围；把它夹回最后一页，避免空白列表
  useEffect(() => {
    setPage((prev) => Math.min(prev, totalPages));
  }, [totalPages]);

  const selectCategory = (c: string): void => {
    setCategory(c);
    setSubCategory('');
    setPage(1);
    setRegion('全部');
  };

  const openDetail = async (paper: PaperRow): Promise<void> => {
    const seq = ++detailSeqRef.current;
    setDetailLoading(true);
    setPdfMessage(null);
    setError(null);
    try {
      const paperId = await ensureImported(paper);
      const res = await invoke('paper:detail', { paperId });
      if (seq !== detailSeqRef.current) return;
      setDetail(res);
    } catch (e) {
      if (seq === detailSeqRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === detailSeqRef.current) setDetailLoading(false);
    }
  };

  const closeDetail = useCallback((): void => {
    // 使在途详情请求失效：否则关闭后慢响应会把弹窗重新打开
    detailSeqRef.current += 1;
    setDetail(null);
    setDetailLoading(false);
  }, []);

  const closePreview = useCallback((): void => {
    previewSeqRef.current += 1;
    setPreview(null);
  }, []);

  const openQuestion = async (questionId: string): Promise<void> => {
    const seq = ++previewSeqRef.current;
    setPreview(null);
    try {
      const res = await invoke('question:detail', { id: questionId });
      if (seq !== previewSeqRef.current) return;
      setPreview(res.question);
    } catch (e) {
      if (seq === previewSeqRef.current) setError(e instanceof Error ? e.message : String(e));
    }
  };

  const openPdf = async (): Promise<void> => {
    if (detail === null) return;
    try {
      const res = await invoke('paper:openPdf', { paperId: detail.paper.id });
      if (!res.opened) setPdfMessage(res.error ?? '打开 PDF 失败');
      else setPdfMessage(`已用系统默认阅读器打开：${res.path ?? ''}`);
    } catch (e) {
      setPdfMessage(`打开 PDF 失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const ensureImported = async (paper: PaperRow): Promise<string> => {
    if (paper.sourceOnly !== true) return paper.id;
    if (paper.packPaperId !== undefined) {
      setImportingSource(true);
      try {
        const res = await invoke('shenlun:importPaper', { paperId: paper.packPaperId });
        clearSourceOverviewCache();
        await load();
        return res.paperId;
      } finally {
        setImportingSource(false);
      }
    }
    if (paper.sourcePaperId === undefined) throw new Error('缺少源卷 paperId，无法读取');
    setImportingSource(true);
    try {
      const res = await invoke('source:importPapers', { paperIds: [paper.sourcePaperId] });
      if (res.failures.length > 0) {
        throw new Error(`${res.message}：${res.failures.map((f) => f.reason).join('；')}`);
      }
      clearSourceOverviewCache();
      await load();
      return paper.id;
    } finally {
      setImportingSource(false);
    }
  };

  const start = async (paper: PaperRow): Promise<void> => {
    if (startingRef.current) return;
    if (paper.sourceOnly === true && paper.sourceStatus === 'missing') {
      setError(`「${paper.source}」的源文件缺失，无法开始练习。`);
      return;
    }
    startingRef.current = true;
    const busyKey = paper.id;
    setError(null);
    setBusySource(busyKey);
    try {
      const paperId = await ensureImported(paper);
      // P2-65：`source:<source>` 是按来源聚合的合成试卷，库里没有对应 papers 行，
      // 交给 paper:startSource 的 source 回退分支按来源取题。
      const resolvedPaperId = paperId.startsWith('source:') ? '' : paperId;
      const res = await invoke('paper:startSource', {
        ...(resolvedPaperId !== '' ? { paperId: resolvedPaperId } : { source: paper.source }),
        // 历年试卷是 120 分钟考试：倒计时到 0 自动交卷。
        durationSeconds: 120 * 60
      });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      startingRef.current = false;
      setBusySource(null);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800 dark:text-slate-100">历年试卷</h1>
          <p className="mt-0.5 text-sm text-slate-500">
            按题目来源整理成卷，整卷练习不抽样；做过几次、最高多少分都会记在这里。
          </p>
          {scope !== null && section !== 'shenlun' && (
            <p className="mt-1 text-xs text-slate-400">
              行测 {scope.imported} / {scope.total} 套 · 申论 {shenlunTotal} 套。
              所有卷子都直接读取源 JSON；点击某套卷时只读取该卷题目。
            </p>
          )}
          {section === 'shenlun' && (
            <p className="mt-1 text-xs text-slate-400">
              申论历年试卷直接读取「粉笔申论题库（全部年份）」的 JSON 目录（共 {shenlunTotal} 套）；
              点击某套卷时自动读取该卷 JSON 并开始练习。试卷题只在这里按卷练习，不计入专题练习。
            </p>
          )}
        </div>
      </header>

      {error !== null && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
          {error}
        </div>
      )}
      {importingSource && importProgress !== null && importProgress.questionsTotal > 0 && (
        <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-700 dark:border-blue-800 dark:bg-blue-900/30 dark:text-blue-300" aria-live="polite">
          {importProgress.message} · 已处理 {importProgress.questionsProcessed}/{importProgress.questionsTotal} 题 ·{' '}
          {importProgress.questionsPerSecond === undefined
            ? '速度统计中…'
            : `${importProgress.questionsPerSecond.toFixed(1)} 题/秒`}{' '}
          · 已用 {Math.floor(importProgress.elapsedMs / 1000)} 秒
        </div>
      )}

      {/* 历年试卷分布图：点击任意年份柱 → 设置出题年份 → 生成试卷（粉笔同款流程） */}
      <section className="card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <span className="mr-2 text-sm font-semibold">试卷分布</span>
            {(
              [
                ['', '全部'],
                ['xingce', '行测'],
                ['shenlun', '申论']
              ] as const
            ).map(([value, label]) => (
              <Link
                key={label}
                to={value === '' ? '/papers' : `/papers?section=${value}`}
                className={`rounded-md px-3 py-1 text-xs transition-colors ${
                  section === value
                    ? 'bg-[#4775FE] font-medium text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
                }`}
              >
                {label}
              </Link>
            ))}
          </div>
          <button
            type="button"
            className="btn-outline text-xs"
            onClick={() => {
              setComposeRange('all');
              setComposeOpen(true);
            }}
          >
            按年份智能组卷
          </button>
        </div>
        {yearStats.length === 0 ? (
          <p className="py-6 text-center text-xs text-slate-400">暂无年份数据。</p>
        ) : (
          <div className="flex h-28 items-end gap-1.5 overflow-x-auto pb-1">
            {yearStats.map(([targetYear, count]) => (
              <button
                key={targetYear}
                type="button"
                onClick={() => openComposeForYear(targetYear)}
                title={`${targetYear} 年 ${count} 套 · 点击按年份组卷`}
                className="group flex min-w-[36px] flex-1 flex-col items-center justify-end gap-1"
              >
                <span className="text-[10px] tabular-nums text-slate-400">{count}</span>
                <span
                  className="w-full rounded-t bg-[#A9C0FF] transition-colors group-hover:bg-[#4775FE]"
                  style={{ height: `${Math.max(8, Math.round((count / maxYearCount) * 76))}px` }}
                />
                <span className="text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
                  {targetYear}
                </span>
              </button>
            ))}
          </div>
        )}
        <p className="mt-1 text-[11px] text-slate-400">点击分布图上的年份柱，即可按年份范围立即生成一套试卷。</p>
      </section>

      {/* 分类胶囊 + 年份 / 搜索 */}
      <section className="card overflow-hidden">
        <div className="flex flex-wrap items-center gap-1 px-4 py-3">
          {categories.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => selectCategory(c)}
              className={`rounded-full px-3 py-1 text-sm transition-colors ${
                category === c
                  ? 'bg-[#4775FE] font-medium text-white'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
              }`}
            >
              {c}
            </button>
          ))}
        </div>
        {subCategoryOptions.length > 0 && (
          <div
            className="flex flex-wrap items-center gap-1 border-t border-slate-100 px-4 py-2 dark:border-slate-700/60"
            role="group"
            aria-label="省考模拟题分类"
          >
            {subCategoryOptions.map((sub) => (
              <button
                key={sub}
                type="button"
                onClick={() => {
                  setSubCategory(sub);
                  setPage(1);
                }}
                className={`rounded-full px-3 py-1 text-sm transition-colors ${
                  subCategory === sub
                    ? 'bg-[#4775FE] font-medium text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
                }`}
              >
                {sub}
              </button>
            ))}
          </div>
        )}
        {!hasCategoryData && (
          <div className="flex flex-wrap items-center gap-1 border-t border-slate-100 px-4 py-2 dark:border-slate-700/60">
            <button
              type="button"
              onClick={() => {
                setRegion('全部');
                setPage(1);
              }}
              className={`rounded-full px-3 py-0.5 text-xs transition-colors ${
                region === '全部'
                  ? 'bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300'
                  : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-700'
              }`}
            >
              全部地区
            </button>
            {regions.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => {
                  setRegion(r);
                  setPage(1);
                }}
                className={`rounded-full px-2.5 py-0.5 text-xs transition-colors ${
                  region === r
                    ? 'bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300'
                    : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-700'
                }`}
              >
                {r}
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 px-4 py-2.5 dark:border-slate-700/60">
          <select
            className="input w-28"
            aria-label="按年份筛选"
            value={year === 'all' ? 'all' : String(year)}
            onChange={(e) => {
              const v = e.target.value;
              setYear(v === 'all' ? 'all' : Number(v));
              setPage(1);
            }}
          >
            <option value="all">全部年份</option>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <div className="relative ml-auto">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              className="input w-56 pl-8"
              placeholder="搜索试卷名"
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value);
                setPage(1);
              }}
            />
          </div>
          <span className="text-xs text-slate-400">共 {visible.length} 套</span>
        </div>
      </section>

      {loading ? (
        <p className="py-10 text-center text-sm text-slate-500">加载试卷…</p>
      ) : papers.length === 0 ? (
        <div className="card space-y-2 p-10 text-center text-sm text-slate-500">
          {section === 'shenlun' ? (
            <>
              <p>
                申论历年试卷暂时没有读到本地 JSON。请确认 历年试卷/题库/申论 目录存在后重新打开本页；
                这里会显示本地申论历年试卷；试卷题只在历年试卷中练习，不会进入专题练习。
              </p>
              <button
                type="button"
                className="text-[#4775FE] hover:underline"
                onClick={() => window.location.reload()}
              >
                重新加载
              </button>
            </>
          ) : scope === null ? (
            <>
              <p>
                没有找到可用的源题库目录（历年试卷/题库/行测）。请确认文件夹存在后重新加载，
                试卷会自动从本地 JSON 读取。
              </p>
              <button
                type="button"
                className="text-[#4775FE] hover:underline"
                onClick={() => window.location.reload()}
              >
                重新加载
              </button>
            </>
          ) : (
            <p>当前没有可显示的试卷。请确认 历年试卷/题库 目录内存在 JSON 后重新打开本页。</p>
          )}
        </div>
      ) : pageItems.length === 0 ? (
        <div className="card p-10 text-center text-sm text-slate-500">当前筛选条件下没有试卷。</div>
      ) : (
        <ul className="card divide-y divide-slate-100 overflow-hidden dark:divide-slate-700/60">
          {pageItems.map((p) => {
            const sourceOnly = p.sourceOnly === true;
            const status: PaperStatus = sourceOnly
              ? 'new'
              : p.lastSessionId === null
                ? 'new'
                : p.lastFinished
                  ? 'done'
                  : 'unfinished';
            const unfinished = !sourceOnly && status === 'unfinished';
            const done = !sourceOnly && status === 'done';
            const rowTitle = sourceOnly
              ? '直接读取该卷 JSON，并开始练习'
              : '点击整行开始练习';
            const busyKey = p.id;
            const startLabel = busySource === busyKey
              ? p.sourceOnly === true
                ? '读取中…'
                : '准备中…'
              : p.sourceOnly === true
                ? '读取并练习'
                : p.attempts > 0
                  ? unfinished
                    ? '重新开始'
                    : '再做一次'
                  : '开始练习';
            const moduleText = EXAM_MODULES.filter((m) => (p.moduleCounts[m] ?? 0) > 0)
              .map((m) => `${EXAM_MODULE_LABELS[m]} ${p.moduleCounts[m] ?? 0}`)
              .join(' · ');
            const openPaper = (): void => {
              if (busySource === null) void start(p);
            };
            return (
              <li
                key={busyKey}
                title={rowTitle}
                onClick={openPaper}
                className="flex cursor-pointer items-center gap-4 px-5 py-4 transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/40"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-blue-50 text-[#4775FE] dark:bg-blue-900/40 dark:text-blue-300">
                  <Play size={13} fill="currentColor" />
                </span>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    className="block w-full truncate text-left text-sm font-medium text-slate-800 hover:text-[#4775FE] dark:text-slate-100 dark:hover:text-blue-300"
                    title={sourceOnly ? '查看试卷详情、章节与逐题答案/解析' : '查看试卷详情、章节与逐题答案/解析'}
                    onClick={(e) => {
                      e.stopPropagation();
                      void openDetail(p);
                    }}
                  >
                    {p.source}
                  </button>
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500">
                    <span>难度 {(p.difficulty > 0 ? p.difficulty : p.avgDifficulty).toFixed(1)}</span>
                    <span className="text-slate-300 dark:text-slate-600">·</span>
                    <span>{p.questionCount} 题</span>
                    {p.variant !== '' && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span>{p.variant}</span>
                      </>
                    )}
                    {!sourceOnly && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span>完成 {p.finishedAttempts} 次</span>
                      </>
                    )}
                    {p.bestScore !== null && (
                      <>
                        <span className="text-slate-300 dark:text-slate-600">·</span>
                        <span>最高 {p.bestScore} 分</span>
                      </>
                    )}
                  </div>
                  {moduleText !== '' && (
                    <div className="mt-1 truncate text-[11px] text-slate-400" title={moduleText}>
                      {moduleText}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {unfinished && p.lastSessionId !== null && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/practice/${p.lastSessionId ?? ''}`);
                      }}
                    >
                      继续做题
                    </button>
                  )}
                  {done && p.lastSessionId !== null && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/practice/${p.lastSessionId ?? ''}`);
                      }}
                    >
                      查看报告
                    </button>
                  )}
                  <button
                    type="button"
                    className={unfinished ? 'btn-outline' : 'btn-primary'}
                    disabled={busySource !== null || (sourceOnly && p.sourceStatus === 'missing')}
                    title={
                      sourceOnly
                        ? '直接读取本卷 JSON 并开始练习'
                        : '开始练习（判分并记录作答）'
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      void start(p);
                    }}
                  >
                    {startLabel}
                  </button>
                  {p.sourceStatus === 'partial' && (
                    <span className="shrink-0 rounded-full bg-amber-50 px-2.5 py-1 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                      已入库但缺题
                    </span>
                  )}
                  {sourceOnly && (
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-1 text-xs ${
                        p.sourceStatus === 'missing'
                          ? 'bg-red-50 text-red-600 dark:bg-red-900/30 dark:text-red-300'
                          : 'bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {p.sourceStatus === 'missing'
                        ? '源文件缺失'
                        : p.packPaperId !== undefined
                          ? '本地 JSON'
                          : '直接开练'}
                    </span>
                  )}
                  {!sourceOnly && (
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-1 text-xs ${STATUS_META[status].cls}`}
                    >
                      {STATUS_META[status].label}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <button
            type="button"
            className="btn-ghost px-2 py-1"
            disabled={page <= 1}
            onClick={() => setPage((v) => Math.max(1, v - 1))}
          >
            <ChevronLeft size={14} />
          </button>
          <span className="text-xs text-slate-500">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            className="btn-ghost px-2 py-1"
            disabled={page >= totalPages}
            onClick={() => setPage((v) => Math.min(totalPages, v + 1))}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}

      {detailLoading && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40">
          <div className="card px-5 py-4 text-sm text-slate-600">正在读取试卷详情并校验完整性…</div>
        </div>
      )}

      {detail !== null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
          onClick={() => {
            setDetail(null);
            setPdfMessage(null);
          }}
        >
          <div
            ref={detailDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="试卷详情"
            className="flex h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl bg-white shadow-xl dark:bg-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 p-4 dark:border-slate-700">
              <div className="min-w-0">
                <h2 className="truncate text-lg font-semibold">{detail.paper.source}</h2>
                <p className="mt-1 text-xs text-slate-500">
                  {detail.paper.region} · {detail.paper.year ?? '年份未知'} ·{' '}
                  {detail.paper.variant === '' ? detail.paper.examType : detail.paper.variant} · 难度{' '}
                  {(detail.paper.difficulty > 0 ? detail.paper.difficulty : detail.paper.avgDifficulty).toFixed(1)} ·{' '}
                  {detail.paper.questionCount} 题 · 完成{' '}
                  {detail.paper.finishedAttempts} 次（练习 {detail.paper.attempts} 次）
                </p>
                {detail.integrity.message !== null && (
                  <p className="mt-1 text-xs text-amber-600">{detail.integrity.message}</p>
                )}
                {pdfMessage !== null && <p className="mt-1 text-xs text-slate-500">{pdfMessage}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {(detail.paper.pdfAvailable ??
                  (detail.paper.pdfFile !== null && detail.paper.pdfFile.trim() !== '')) && (
                  <button type="button" className="btn-outline text-xs" onClick={() => void openPdf()}>
                    <FileText size={13} /> 原卷 PDF
                  </button>
                )}
                <button
                  type="button"
                  className="btn-primary text-xs"
                  onClick={() => {
                    const paper = detail.paper;
                    closeDetail();
                    void start(paper);
                  }}
                >
                  <Play size={13} /> 开始整卷练习
                </button>
                <button
                  type="button"
                  className="btn-ghost px-2 py-1"
                  onClick={() => {
                    closeDetail();
                    setPdfMessage(null);
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            </header>

            <div className="flex flex-wrap gap-2 border-b border-slate-100 px-4 py-2 text-xs dark:border-slate-700/60">
              {detail.paper.chapters.map((chapter, index) => (
                <span
                  key={`${chapter.name}-${index}`}
                  className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-600 dark:bg-slate-700 dark:text-slate-300"
                >
                  {chapter.name} {chapter.questionCount} 题
                </span>
              ))}
              {detail.integrity.linked !== detail.integrity.expected && (
                <span className="rounded-full bg-amber-50 px-2.5 py-1 text-amber-700">
                  卷面 {detail.integrity.expected} 题 / 已关联 {detail.integrity.linked} 题
                </span>
              )}
            </div>

            <div className="flex-1 overflow-auto">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-slate-50 text-xs text-slate-500 dark:bg-slate-700">
                  <tr>
                    <th className="px-4 py-2 font-medium">卷面题号</th>
                    <th className="px-4 py-2 font-medium">章节</th>
                    <th className="px-4 py-2 font-medium">题目</th>
                    <th className="px-4 py-2 font-medium">状态</th>
                    <th className="px-4 py-2 font-medium">答案/解析</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.questions.map((question) => (
                    <tr
                      key={question.questionId}
                      className="border-t border-slate-100 hover:bg-slate-50 dark:border-slate-700/60 dark:hover:bg-slate-700/40"
                    >
                      <td className="px-4 py-2 text-xs text-slate-500">{question.questionNumber}</td>
                      <td className="px-4 py-2 text-xs text-slate-500">{question.sectionName}</td>
                      <td className="px-4 py-2">
                        <div className="max-w-xl text-sm text-slate-700 dark:text-slate-200">
                          {summarizeStem(question.stem)}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {QUESTION_TYPE_LABELS[question.type]}
                          {question.hasImages ? ' · 含图' : ''}
                        </div>
                      </td>
                      <td className="px-4 py-2 text-xs">
                        {question.answered ? (
                          <span className={question.lastCorrect === true ? 'text-emerald-600' : question.lastCorrect === false ? 'text-red-500' : 'text-slate-500'}>
                            {question.lastCorrect === true ? '最近答对' : question.lastCorrect === false ? '最近答错' : '已作答'}
                          </span>
                        ) : (
                          <span className="text-slate-400">未做</span>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          className="btn-ghost px-2 py-1 text-xs"
                          onClick={() => void openQuestion(question.questionId)}
                        >
                          查看
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {preview !== null && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4"
          onClick={closePreview}
        >
          <div
            ref={previewDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="题目与解析"
            className="max-h-[85vh] w-full max-w-3xl overflow-auto rounded-xl bg-white p-5 shadow-xl dark:bg-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-xs text-slate-500">
                  {preview.source} · {QUESTION_TYPE_LABELS[preview.type]} · 难度 {preview.difficulty}
                </div>
                <h3 className="mt-1 text-base font-semibold">题目与解析</h3>
              </div>
              <button type="button" className="btn-ghost px-2 py-1" onClick={closePreview}>
                <X size={16} />
              </button>
            </div>
            {preview.material !== null && preview.material.trim() !== '' && (
              <div className="mt-4 rounded-md border border-amber-100 bg-amber-50/70 p-3 dark:border-slate-700 dark:bg-slate-800/60">
                <div className="mb-1 text-xs font-semibold text-slate-500">材料</div>
                <MarkdownView content={preview.material} className="text-sm" />
              </div>
            )}
            <div className="mt-4 text-sm leading-6 text-slate-700 dark:text-slate-200">
              <MarkdownView content={preview.stem} />
            </div>
            {preview.options !== null && (
              <ul className="mt-3 space-y-1 text-sm text-slate-600 dark:text-slate-300">
                {Object.entries(preview.options).map(([letter, text]) => (
                  <li key={letter} className="flex gap-1">
                    <span className="font-medium">{letter}.</span>
                    <MarkdownView content={text} />
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4 rounded-md bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
              答案：{answerText(preview)}
            </div>
            <div className="mt-3 text-sm leading-6 text-slate-600 dark:text-slate-300">
              <span className="font-medium">解析：</span>
              <MarkdownView content={preview.explanation} />
            </div>
          </div>
        </div>
      )}

      <ComposeDialog
        open={composeOpen}
        section={section === 'shenlun' ? 'shenlun' : 'xingce'}
        initialRange={composeRange}
        onClose={() => setComposeOpen(false)}
      />
    </div>
  );
}
