/**
 * services/aiService.ts — AI 辅助分析（提示词 7）。
 *
 * 核心原则：AI 是可选增强，不是必需依赖。未配置模型时所有规则功能照常可用。
 * - API Key 经 Electron safeStorage 加密后存入 app_kv，渲染进程永远拿不到明文。
 * - 所有请求 30s 超时 + 最多重试 1 次；失败优雅降级（返回 ok=false 与原因）。
 * - Prompt 不含本地路径 / 数据库路径 / 设备信息。
 * - 返回内容存入 ai_analyses 表（model_used / created_at 可追溯）。
 * - LLM 响应解析全部走类型守卫，禁止 JSON.parse 后直接当 any 用。
 */
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { eq } from 'drizzle-orm';
import {
  AI_CACHE_MAX_ENTRIES,
  AI_CACHE_TTL_MS,
  AI_DEFAULT_BASE_URLS,
  AI_MAX_OUTPUT_TOKENS,
  AI_MAX_RETRIES,
  AI_RETRY_BASE_DELAY_MS,
  AI_RETRY_MAX_DELAY_MS,
  AI_TIMEOUT_MS,
  KV_KEY_AI_CONFIG,
  KV_KEY_AI_KEY_ENC,
  KV_KEY_AI_KEYS
} from '@shared/constants';
import type {
  AiConfigView,
  AiDiagnoseRes,
  AiExplainRes,
  AiOptimizeDrillRes,
  AiProvider,
  ModuleSummary,
  PracticeSessionSummary,
  Question,
  ErrorDistributionItem,
  SaveAiConfigReq
} from '@shared/types';
import type { DbContext } from '@main/db/client';
import { aiAnalyses, appKv } from '@main/db/schema';

/* ============================== 配置存取 ============================== */

interface AiConfigStore {
  provider: AiProvider;
  baseUrl: string;
  model: string;
}

const AI_CONFIG_SCHEMA_GUARD = (value: unknown): AiConfigStore | null => {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const provider = v['provider'];
  const baseUrl = v['baseUrl'];
  const model = v['model'];
  if (
    typeof provider === 'string' &&
    ['openai_compatible', 'deepseek', 'ollama'].includes(provider) &&
    typeof baseUrl === 'string' &&
    typeof model === 'string'
  ) {
    return { provider: provider as AiProvider, baseUrl, model };
  }
  return null;
};

interface AiConfigRow {
  store: AiConfigStore;
  updatedAt: number;
}

/** 读取 AI 配置：app_kv 是用户可编辑的持久化数据，损坏时按「未配置」降级而不是让调用失败。 */
function readAiConfigRow(ctx: DbContext): AiConfigRow | null {
  const row = ctx.orm.select().from(appKv).where(eq(appKv.key, KV_KEY_AI_CONFIG)).all()[0];
  if (row === undefined) return null;
  try {
    const store = AI_CONFIG_SCHEMA_GUARD(JSON.parse(row.value));
    return store === null ? null : { store, updatedAt: row.updatedAt };
  } catch (error) {
    console.warn('[ai] config parse failed:', error);
    return null;
  }
}

/** 密钥按 provider + Base URL 的 origin 隔离，避免切换端点后把旧 Key 发给新端点。 */
function aiKeyTarget(provider: AiProvider, baseUrl: string): string | null {
  try {
    return `${provider}|${new URL(baseUrl).origin}`;
  } catch {
    return null;
  }
}

function readAiKeyMap(ctx: DbContext): Record<string, string> {
  const row = ctx.orm.select().from(appKv).where(eq(appKv.key, KV_KEY_AI_KEYS)).all()[0];
  if (row === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.length > 0) out[key] = value;
    }
    return out;
  } catch (error) {
    console.warn('[ai] key map parse failed:', error);
    return {};
  }
}

function writeAiKeyMap(ctx: DbContext, map: Record<string, string>): void {
  if (Object.keys(map).length === 0) {
    ctx.orm.delete(appKv).where(eq(appKv.key, KV_KEY_AI_KEYS)).run();
    return;
  }
  const value = JSON.stringify(map);
  ctx.orm
    .insert(appKv)
    .values({ key: KV_KEY_AI_KEYS, value, updatedAt: Date.now() })
    .onConflictDoUpdate({
      set: { value, updatedAt: Date.now() },
      target: appKv.key
    })
    .run();
}

function deleteLegacyKey(ctx: DbContext): void {
  ctx.orm.delete(appKv).where(eq(appKv.key, KV_KEY_AI_KEY_ENC)).run();
}

/**
 * 旧版本只有一个全局密钥，无法知道它属于哪个 provider / origin。
 * - 新密钥表已有内容：旧键是不再使用的残留，直接删除；
 * - 密钥保存时间不早于当前配置：按当前配置的 target 迁移；
 * - 配置比密钥新（很可能切过服务商/端点却没保存新 Key）：拒绝使用并删除旧键，
 *   宁可让用户重新输入，也不把旧 Key 发往新端点。
 */
function migrateLegacyKey(ctx: DbContext, config: AiConfigRow | null): Record<string, string> {
  const map = readAiKeyMap(ctx);
  const legacy = ctx.orm.select().from(appKv).where(eq(appKv.key, KV_KEY_AI_KEY_ENC)).all()[0];
  if (legacy === undefined) return map;
  if (Object.keys(map).length > 0 || config === null) {
    deleteLegacyKey(ctx);
    return map;
  }
  if (legacy.updatedAt < config.updatedAt) {
    console.warn('[ai] 旧密钥早于当前配置，无法确认所属端点，已删除并要求重新输入');
    deleteLegacyKey(ctx);
    return map;
  }
  const target = aiKeyTarget(config.store.provider, config.store.baseUrl);
  if (target === null) {
    deleteLegacyKey(ctx);
    return map;
  }
  const next = { ...map, [target]: legacy.value };
  writeAiKeyMap(ctx, next);
  deleteLegacyKey(ctx);
  return next;
}

export function getAiConfigView(ctx: DbContext): AiConfigView {
  const configRow = readAiConfigRow(ctx);
  const cfg = configRow?.store ?? null;
  const keyMap = migrateLegacyKey(ctx, configRow);
  const target = cfg === null ? null : aiKeyTarget(cfg.provider, cfg.baseUrl);
  return {
    provider: cfg?.provider ?? 'openai_compatible',
    baseUrl: cfg?.baseUrl ?? AI_DEFAULT_BASE_URLS['openai_compatible'] ?? '',
    model: cfg?.model ?? '',
    hasKey: target !== null && keyMap[target] !== undefined
  };
}

export function saveAiConfig(ctx: DbContext, input: SaveAiConfigReq): void {
  const store: AiConfigStore = {
    provider: input.provider,
    baseUrl: input.baseUrl,
    model: input.model
  };
  assertAllowedAiBaseUrl(store);
  const oldConfigRow = readAiConfigRow(ctx);
  const keyMap = migrateLegacyKey(ctx, oldConfigRow);
  const target = aiKeyTarget(input.provider, input.baseUrl);
  if (target === null) throw new AiUnavailableError('AI Base URL 无效');

  if (input.clearApiKey === true) {
    delete keyMap[target];
  } else if (input.apiKey.length > 0) {
    keyMap[target] = encryptApiKey(input.apiKey);
  }
  writeAiKeyMap(ctx, keyMap);

  ctx.orm
    .insert(appKv)
    .values({ key: KV_KEY_AI_CONFIG, value: JSON.stringify(store), updatedAt: Date.now() })
    .onConflictDoUpdate({
      set: { value: JSON.stringify(store), updatedAt: Date.now() },
      target: appKv.key
    })
    .run();
  // F-17：模型/端点变化后，旧的响应缓存（key 含 model+origin，虽不会误命中）与在途结果不再适用，直接清空
  responseCache.clear();
}

function encryptApiKey(plain: string): string {
  // safeStorage 在主进程可用（app ready 后）。不可用时明文前缀存储并标记，便于告知用户风险。
  try {
    const { safeStorage } = getElectron();
    if (safeStorage.isEncryptionAvailable()) {
      const buffer = safeStorage.encryptString(plain);
      return `enc:${buffer.toString('base64')}`;
    }
  } catch (error) {
    console.warn('[ai] safeStorage unavailable:', error);
  }
  return `plain:${plain}`;
}

function decryptApiKey(stored: string): string | null {
  try {
    if (stored.startsWith('enc:')) {
      const { safeStorage } = getElectron();
      const buffer = Buffer.from(stored.slice(4), 'base64');
      return safeStorage.decryptString(buffer);
    }
    if (stored.startsWith('plain:')) {
      return stored.slice(6);
    }
  } catch (error) {
    console.warn('[ai] decrypt key failed:', error);
  }
  return null;
}

/**
 * 惰性获取 electron 模块：使本模块在非 Electron 环境（类型检查 / 单测 import 阶段）不崩溃。
 * 运行时（主进程 CJS 输出）require('electron') 始终可用。
 */
function getElectron(): typeof import('electron') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- 仅主进程运行，惰性加载避免测试环境崩溃
  return require('electron') as typeof import('electron');
}

/* ============================== LLM 调用 ============================== */

export class AiUnavailableError extends Error {
  /** HTTP 状态码（非 HTTP 错误为 undefined） */
  readonly status: number | undefined;
  /** F-18：是否值得重试（4xx 除 408/425/429 外不可重试；用户取消/解析失败不重试） */
  readonly retryable: boolean;
  /** 服务端 Retry-After 头（秒） */
  readonly retryAfterSeconds: number | null;

  constructor(
    message: string,
    options: {
      status?: number | undefined;
      retryable?: boolean | undefined;
      retryAfterSeconds?: number | null | undefined;
    } = {}
  ) {
    super(message);
    this.name = 'AiUnavailableError';
    this.status = options.status;
    this.retryable = options.retryable ?? true;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
  }
}

/** F-18：纯函数 —— 哪些 HTTP 状态值得重试（408 超时 / 425 太早 / 429 限流 / 5xx） */
export function isRetryableAiStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/** F-18：纯函数 —— 第 attempt 次重试前的等待毫秒数（指数退避；优先尊重 Retry-After，封顶 5s） */
export function aiRetryDelayMs(attempt: number, retryAfterSeconds: number | null): number {
  if (retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    return Math.min(retryAfterSeconds * 1000, 5000);
  }
  const exp = AI_RETRY_BASE_DELAY_MS * Math.pow(2, Math.max(0, attempt));
  return Math.min(exp, AI_RETRY_MAX_DELAY_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * 只有本机回环地址允许走明文 HTTP；公网 / 局域网 / 链路本地（169.254.*）端点一律要求 HTTPS。
 * S-1：旧实现用主机名前缀匹配（startsWith('10.') / startsWith('127.') / endsWith('.local') …），
 * `http://10.evil.com/`、`http://127.0.0.1.evil.com/` 这类公网域名能直接绕过，API Key 明文外发。
 * 现在只接受「isIP 确认是字面量 IP 且属于回环」或精确的 localhost，不对主机名做任何前缀匹配。
 */
export function isLocalServiceHost(host: string): boolean {
  let value = host.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value === 'localhost') return true;
  const version = isIP(value);
  if (version === 4) return value.startsWith('127.'); // 整个 127.0.0.0/8 都是回环地址
  if (version === 6) return value === '::1';
  return false;
}

function assertAllowedAiBaseUrl(config: AiConfigStore): void {
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    throw new AiUnavailableError('AI Base URL 无效，请填写完整地址（如 https://api.example.com/v1）');
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && isLocalServiceHost(url.hostname)) return;
  throw new AiUnavailableError(
    '非 HTTPS 的 AI 地址只允许本机回环地址（localhost / 127.0.0.1 / ::1）；公网或局域网端点请使用 https://'
  );
}

function requireConfig(ctx: DbContext): { config: AiConfigStore; apiKey: string | null } {
  const configRow = readAiConfigRow(ctx);
  if (configRow === null || configRow.store.model.trim().length === 0) {
    throw new AiUnavailableError('尚未配置 AI 模型，请到“设置 → AI 配置”完成配置');
  }
  assertAllowedAiBaseUrl(configRow.store);
  const keyMap = migrateLegacyKey(ctx, configRow);
  const target = aiKeyTarget(configRow.store.provider, configRow.store.baseUrl);
  const stored = target === null ? undefined : keyMap[target];
  return {
    config: configRow.store,
    apiKey: stored !== undefined ? decryptApiKey(stored) : null
  };
}

/** OpenAI 兼容响应的最小类型守卫 */
interface ChatCompletionLike {
  choices?: unknown;
  usage?: unknown;
}

/** F-17：token 用量（服务端未返回或字段非法时为 null，不猜数） */
export interface AiUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

function extractUsage(data: unknown): AiUsage | null {
  if (typeof data !== 'object' || data === null) return null;
  const usage = (data as ChatCompletionLike).usage;
  if (typeof usage !== 'object' || usage === null) return null;
  const raw = usage as Record<string, unknown>;
  const pick = (key: string): number | null =>
    typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? (raw[key] as number) : null;
  const promptTokens = pick('prompt_tokens');
  const completionTokens = pick('completion_tokens');
  const totalTokens = pick('total_tokens');
  if (promptTokens === null && completionTokens === null && totalTokens === null) return null;
  return { promptTokens, completionTokens, totalTokens };
}

function extractContent(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const completion = data as ChatCompletionLike;
  if (!Array.isArray(completion.choices)) return null;
  const first = completion.choices[0];
  if (typeof first !== 'object' || first === null) return null;
  const message = (first as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null) return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === 'string' && content.length > 0 ? content : null;
}

interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

/** F-17：当前在途请求的 AbortController（ai:cancel 用户主动取消用；超时与用户取消区分开） */
const activeControllers = new Set<AbortController>();

/** F-17：用户取消所有在途 AI 请求；返回取消的请求数 */
export function cancelActiveAiRequests(): number {
  let cancelled = 0;
  for (const controller of activeControllers) {
    if (!controller.signal.aborted) {
      controller.abort('user-cancel');
      cancelled += 1;
    }
  }
  return cancelled;
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null;
  const seconds = Number(value.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

async function callOnce(
  config: AiConfigStore,
  apiKey: string | null,
  messages: readonly ChatMessage[],
  timeoutMs: number
): Promise<{ content: string; usage: AiUsage | null }> {
  const controller = new AbortController();
  activeControllers.add(controller);
  const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
  try {
    const base = config.baseUrl.replace(/\/+$/, '');
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey !== null && apiKey.length > 0 ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature: 0.3,
        stream: false,
        // F-17：限制单次输出长度，避免失控长回答带来无上界费用
        max_tokens: AI_MAX_OUTPUT_TOKENS
      }),
      signal: controller.signal
    });
    if (!response.ok) {
      const status = response.status;
      // 不把 baseUrl 透传到渲染层（内部拓扑不应暴露给前端）
      throw new AiUnavailableError(`AI 接口返回 ${status}，请检查服务地址与模型配置`, {
        status,
        retryable: isRetryableAiStatus(status),
        retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after'))
      });
    }
    const data: unknown = await response.json();
    const content = extractContent(data);
    if (content === null) {
      throw new AiUnavailableError('AI 返回格式无法解析（缺少 choices[0].message.content）', {
        retryable: false
      });
    }
    return { content, usage: extractUsage(data) };
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason === 'user-cancel') {
      throw new AiUnavailableError('已取消 AI 请求', { retryable: false });
    }
    // 超时中止的原始 AbortError 文案（"This operation was aborted"）对用户不可读，转译
    if (error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message))) {
      throw new AiUnavailableError(`AI 请求超时（${Math.round(timeoutMs / 1000)} 秒）。若使用本地 Ollama，可在设置中更换更小的模型或稍后重试`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    activeControllers.delete(controller);
  }
}

interface LlmRawResult {
  content: string;
  model: string;
  usage: AiUsage | null;
}

/** 调用 LLM：超时 + 可重试错误指数退避重试 1 次；全部失败抛 AiUnavailableError */
async function callLlmRaw(ctx: DbContext, messages: readonly ChatMessage[]): Promise<LlmRawResult> {
  const { config, apiKey } = requireConfig(ctx);
  // 全局并发闸门：不同输入也不能无限并发（远程 API 计费 / 本地 Ollama 显存）。
  const release = await acquireLlmSlot();
  try {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= AI_MAX_RETRIES; attempt += 1) {
      try {
        const result = await callOnce(config, apiKey, messages, AI_TIMEOUT_MS);
        return { content: result.content, model: config.model, usage: result.usage };
      } catch (error) {
        lastError = error;
        // F-18：只重试可重试错误（408/425/429/5xx、超时、网络错误）；400/401/403/404/解析失败/取消直接失败。
        const retryable = error instanceof AiUnavailableError ? error.retryable : true;
        if (!retryable || attempt >= AI_MAX_RETRIES) break;
        const delay = aiRetryDelayMs(
          attempt,
          error instanceof AiUnavailableError ? error.retryAfterSeconds : null
        );
        await sleep(delay);
      }
    }
    if (lastError instanceof AiUnavailableError) throw lastError;
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new AiUnavailableError(`AI 请求失败：${message}`);
  } finally {
    release();
  }
}

const MAX_CONCURRENT_LLM_REQUESTS = 2;
let activeLlmRequests = 0;
const llmWaiters: Array<() => void> = [];

/** 获取一个 LLM 并发槽；排队超过最坏耗时则报可读错误，避免界面无限等待。 */
function acquireLlmSlot(): Promise<() => void> {
  const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeLlmRequests = Math.max(0, activeLlmRequests - 1);
      const next = llmWaiters.shift();
      if (next !== undefined) {
        activeLlmRequests += 1;
        next();
      }
    };
  };

  if (activeLlmRequests < MAX_CONCURRENT_LLM_REQUESTS) {
    activeLlmRequests += 1;
    return Promise.resolve(makeRelease());
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = llmWaiters.indexOf(grant);
      if (index >= 0) llmWaiters.splice(index, 1);
      reject(new AiUnavailableError('AI 请求排队超时：当前并发请求过多，请稍后重试'));
    }, AI_TIMEOUT_MS * 2);
    timer.unref?.();
    const grant = (): void => {
      clearTimeout(timer);
      resolve(makeRelease());
    };
    llmWaiters.push(grant);
  });
}

/**
 * AI 并发控制（P0-4 修复）：
 * 渲染层可连点「AI 诊断/讲解/评估」按钮——对远程 API 是金钱损失，对本地 Ollama 是显存挤兑。
 * 策略：相同输入指纹的请求在 30 秒内复用同一 Promise（in-flight 去重），
 * 即并发的 N 次相同调用只会产生 1 次真实 LLM 请求；不同输入串行排队（每指纹独立）。
 */
const inflight = new Map<string, Promise<LlmRawResult>>();
// 一次请求可能 30s 超时 + 重试 1 次；兜底 TTL 必须覆盖最坏耗时，
// 否则长请求期间缓存先被清掉，并发点击会重复调用并重复计费。
const INFLIGHT_TTL_MS = AI_TIMEOUT_MS * (AI_MAX_RETRIES + 1) + 60_000;

function messagesFingerprint(messages: readonly ChatMessage[]): string {
  // SHA-256 完整内容指纹：此前用「长度 + 首尾 64 字」会在不同申论草稿间碰撞，
  // 把别人的结果复用给当前题。完整 hash 不保留大 prompt，也不碰撞。
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(message.role);
    hash.update('\u0000');
    hash.update(message.content);
    hash.update('\u0000');
  }
  return hash.digest('hex');
}

/** F-17：完整请求身份（provider + baseUrl origin + model + 完整 messages），in-flight 与响应缓存共用。
 *  旧 in-flight 指纹不含 model / 端点：换模型后同 prompt 的进行中请求会被错误复用。 */
function llmRequestKey(config: AiConfigStore, messages: readonly ChatMessage[]): string {
  const origin = aiKeyTarget(config.provider, config.baseUrl) ?? config.baseUrl;
  return createHash('sha256')
    .update(`${config.provider}|${origin}|${config.model}|`)
    .update(messagesFingerprint(messages))
    .digest('hex');
}

/** F-17：成功响应的内容寻址缓存（TTL + 条数上限；只缓存成功结果；配置变更时清空） */
interface CachedLlmResponse {
  content: string;
  model: string;
  usage: AiUsage | null;
  at: number;
}
const responseCache = new Map<string, CachedLlmResponse>();

/** 清空 AI 响应缓存（测试 / 配置变更时用） */
export function clearAiResponseCache(): void {
  responseCache.clear();
}

export interface LlmCallResult {
  content: string;
  model: string;
  /** F-17：服务端返回的 token 用量（未返回为 null，不猜数） */
  usage: AiUsage | null;
  /** true = 复用了进行中的相同请求或命中了响应缓存（历史不应重复落行） */
  reused: boolean;
  /** true = 命中 F-17 响应缓存（没有真实发起 LLM 请求，不重复计费） */
  cached?: boolean | undefined;
}

export async function callLlm(
  ctx: DbContext,
  messages: readonly ChatMessage[]
): Promise<LlmCallResult> {
  const { config } = requireConfig(ctx);
  const key = llmRequestKey(config, messages);
  const cached = responseCache.get(key);
  if (cached !== undefined) {
    if (Date.now() - cached.at <= AI_CACHE_TTL_MS) {
      return {
        content: cached.content,
        model: cached.model,
        usage: cached.usage,
        reused: true,
        cached: true
      };
    }
    responseCache.delete(key);
  }
  const existing = inflight.get(key);
  if (existing !== undefined) {
    const result = await existing;
    return { ...result, reused: true };
  }
  const promise = callLlmRaw(ctx, messages);
  inflight.set(key, promise);
  const clearEntry = (): void => {
    // 身份校验：旧请求的兜底计时器不能删掉后来同指纹的新请求。
    if (inflight.get(key) === promise) inflight.delete(key);
  };
  const timer = setTimeout(clearEntry, INFLIGHT_TTL_MS);
  const clear = (): void => {
    clearEntry();
    clearTimeout(timer);
  };
  promise.then(clear, clear);
  // 兜底 TTL：覆盖最坏「超时 + 重试」耗时；Promise settle 后立即取消计时器。
  timer.unref?.();
  const result = await promise;
  if (responseCache.size >= AI_CACHE_MAX_ENTRIES) {
    const oldest = responseCache.keys().next().value;
    if (oldest !== undefined) responseCache.delete(oldest);
  }
  responseCache.set(key, {
    content: result.content,
    model: result.model,
    usage: result.usage,
    at: Date.now()
  });
  return { ...result, reused: false, cached: false };
}

async function callLlmAndRecord(
  ctx: DbContext,
  scope: 'session' | 'module' | 'global',
  inputSnapshot: Record<string, unknown>,
  messages: readonly ChatMessage[]
): Promise<{ content: string; model: string }> {
  const result = await callLlm(ctx, messages);
  // 并发相同请求只写一条历史：否则一次连点会在「AI 分析历史」里产生 N 条一模一样的记录。
  // 命中响应缓存（reused=true）同样不再重复落行。
  if (!result.reused) {
    ctx.orm
      .insert(aiAnalyses)
      .values({
        id: randomUUID(),
        scope,
        inputSnapshot,
        outputMarkdown: result.content,
        modelUsed: result.model,
        createdAt: Date.now()
      })
      .run();
  }
  return { content: result.content, model: result.model };
}

/* ============================== Prompt 组装（脱敏：仅统计数据） ============================== */

const DATA_IMAGE_MARKDOWN_RE = /!\[[^\]]*\]\(data:image\/[^)]*\)/gi;
const DATA_IMAGE_URI_RE = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi;

/**
 * 文本模型只接受文字：题干/材料里的 data URI 图片必须替换为占位符，
 * 否则一次讲解会把几 MB base64 塞进 prompt（超上下文、费用暴涨、内容无意义）。
 * 同时限制单字段长度，避免超长材料拖垮请求。
 */
function sanitizeForTextModel(text: string | null | undefined, maxLen = 8000): string {
  if (typeof text !== 'string' || text === '') return '';
  const withoutImages = text
    .replace(DATA_IMAGE_MARKDOWN_RE, '[图片]')
    .replace(DATA_IMAGE_URI_RE, '[图片]');
  return withoutImages.length > maxLen
    ? `${withoutImages.slice(0, maxLen)}…（内容过长已截断）`
    : withoutImages;
}

function summariesToPrompt(summaries: readonly ModuleSummary[]): string {
  return summaries
    .filter((s) => s.answered > 0)
    .map(
      (s) =>
        `- ${s.module}（答题 ${s.answered}，正确率 ${(s.accuracy * 100).toFixed(1)}%，平均用时 ${s.avgTime.toFixed(0)} 秒，优先级 ${s.priority}）`
    )
    .join('\n');
}

function errorsToPrompt(errors: readonly ErrorDistributionItem[]): string {
  if (errors.length === 0) return '（暂无错因标记数据）';
  return errors.map((e) => `- ${e.tag}：${e.count} 次`).join('\n');
}

/* ============================== 三个 AI 场景 ============================== */

/** 场景 1：薄弱诊断报告 */
export async function diagnose(
  ctx: DbContext,
  summaries: readonly ModuleSummary[],
  errors: readonly ErrorDistributionItem[],
  recentSessions: readonly PracticeSessionSummary[]
): Promise<AiDiagnoseRes> {
  const inputSnapshot = { summaries, errors, recentSessions: recentSessions.length };
  const prompt = `你是一名公考（行测/申论）备考教练。请根据以下学习数据生成一份 Markdown 格式的薄弱诊断报告。

## 模块数据
${summariesToPrompt(summaries)}

## 错因分布
${errorsToPrompt(errors)}

## 最近练习
${recentSessions.slice(0, 10).map((s) => `- ${s.title}：${s.answeredCount}/${s.totalQuestions} 题，正确 ${s.correctCount}，用时 ${s.totalTimeSeconds} 秒`).join('\n') || '（暂无）'}

报告结构要求：
1. 整体评价（2-3 句）
2. 高优先级薄弱模块及可能原因（结合正确率与用时）
3. 错因分析（哪类错因最集中，如何针对性改进）
4. 未来 7 天可执行的复习建议（具体到每天做什么）
5. 建议的专题练习方向

只输出 Markdown 正文，不要寒暄。`;
  try {
    const result = await callLlmAndRecord(ctx, 'global', inputSnapshot, [
      { role: 'system', content: '你是严谨的公考备考数据分析教练，输出简体中文 Markdown。' },
      { role: 'user', content: prompt }
    ]);
    return { ok: true, reportMarkdown: result.content, modelUsed: result.model, error: null };
  } catch (error) {
    return {
      ok: false,
      reportMarkdown: '',
      modelUsed: '',
      error: error instanceof AiUnavailableError ? error.message : `AI 调用失败：${String(error)}`
    };
  }
}

/** 场景 2：单题深度讲解 */
export async function explainQuestion(
  ctx: DbContext,
  question: Question,
  userAnswer: string | readonly string[] | null,
  isCorrect: boolean | null
): Promise<AiExplainRes> {
  const inputSnapshot = { questionId: question.id };
  const optionsText =
    question.options !== null
      ? Object.entries(question.options)
          .map(([k, v]) => `${k}. ${sanitizeForTextModel(v, 1000)}`)
          .join('\n')
      : '（无选项）';
  const materialText = sanitizeForTextModel(question.material, 12_000);
  const prompt = `以下是一道公考题目，我在练习中答错了（或标记了不确定）。请按“为什么容易错 + 正确思路拆解 + 同类题注意点”三部分输出 Markdown 讲解，每部分给出具体步骤，不要泛泛而谈。

【题型】${question.type}
【模块】${question.module} / ${question.subModule}
【题干】${sanitizeForTextModel(question.stem, 12_000)}
${materialText === '' ? '' : `【材料】${materialText}\n`}【选项】
${optionsText}
【正确答案】${Array.isArray(question.correctAnswer) ? question.correctAnswer.join('、') : question.correctAnswer}
【我的答案】${
    userAnswer === null
      ? '（未作答）'
      : typeof userAnswer === 'string'
        ? sanitizeForTextModel(userAnswer, 2000)
        : userAnswer.join('、')
  }
【判分】${isCorrect === null ? '未自动判分' : isCorrect ? '正确' : '错误'}
【原解析】${sanitizeForTextModel(question.explanation, 12_000) || '（无）'}`;
  try {
    const result = await callLlmAndRecord(ctx, 'module', inputSnapshot, [
      { role: 'system', content: '你是资深公考教研老师，讲解清晰、步骤化，输出简体中文 Markdown。' },
      { role: 'user', content: prompt }
    ]);
    return { ok: true, markdown: result.content, modelUsed: result.model, error: null };
  } catch (error) {
    return {
      ok: false,
      markdown: '',
      modelUsed: '',
      error: error instanceof AiUnavailableError ? error.message : `AI 调用失败：${String(error)}`
    };
  }
}

/** 场景 3：申论作答分维度评估 */
export async function evaluateEssay(
  ctx: DbContext,
  question: Question,
  draftContent: string
): Promise<AiExplainRes> {
  const inputSnapshot = { questionId: question.id, length: draftContent.length };
  const materialText = sanitizeForTextModel(question.material, 15_000);
  const prompt = `请以公考申论阅卷人的视角，从【立意】【结构】【论证】【语言】四个维度评估下面的申论作答，每个维度给出 0-10 分、一句点评和一条改进建议，最后给出整体提升优先级。

【题目要求】
${sanitizeForTextModel(question.stem, 10_000)}
${materialText === '' ? '' : `\n【给定材料】\n${materialText}\n`}
【考生作答】
${sanitizeForTextModel(draftContent, 20_000)}`;
  try {
    const result = await callLlmAndRecord(ctx, 'session', inputSnapshot, [
      { role: 'system', content: '你是公考申论阅卷专家，评分客观、点评具体，输出简体中文 Markdown。' },
      { role: 'user', content: prompt }
    ]);
    return { ok: true, markdown: result.content, modelUsed: result.model, error: null };
  } catch (error) {
    return {
      ok: false,
      markdown: '',
      modelUsed: '',
      error: error instanceof AiUnavailableError ? error.message : `AI 调用失败：${String(error)}`
    };
  }
}

/**
 * 场景 4：AI 优化专题选题——只允许 AI 从候选题池中“选择”，不允许凭空生成新题。
 * 返回合法的 id 子集（非法 id 被过滤）；解析失败时返回 ok=false。
 */
export async function optimizeDrillSelection(
  ctx: DbContext,
  targetModule: string,
  weakSubModules: readonly string[],
  candidates: ReadonlyArray<{ id: string; subModule: string; difficulty: number; stemPreview: string }>
): Promise<AiOptimizeDrillRes> {
  const inputSnapshot = { targetModule, weakSubModules, candidateCount: candidates.length };
  const listText = candidates
    .map(
      (c, i) =>
        `${i}. id=${c.id} | 知识点=${c.subModule} | 难度=${c.difficulty} | 题干摘要=${c.stemPreview}`
    )
    .join('\n');
  const prompt = `我在为公考模块“${targetModule}”生成专题练习。薄弱知识点：${weakSubModules.join('、') || '（未指定）'}。

下面是候选题池（共 ${candidates.length} 题）。请从中选择最适合针对性训练的 10-20 题，优先覆盖薄弱知识点、兼顾难度梯度。

${listText}

只输出一个 JSON 数组（不要其他文字），元素是题目 id 字符串，例如：["id1","id2",...]`;
  try {
    const result = await callLlmAndRecord(ctx, 'module', inputSnapshot, [
      { role: 'system', content: '你只输出 JSON 数组，不要输出任何解释。' },
      { role: 'user', content: prompt }
    ]);
    const selected = parseSelectedIds(result.content, candidates);
    if (selected.length === 0) {
      return {
        ok: false,
        selectedIds: [],
        rationale: '',
        error: 'AI 返回的 id 均不合法，已放弃本次优化（可改用规则模式）'
      };
    }
    return {
      ok: true,
      selectedIds: selected,
      rationale: `AI 从 ${candidates.length} 道候选题中选出 ${selected.length} 道`,
      error: null
    };
  } catch (error) {
    return {
      ok: false,
      selectedIds: [],
      rationale: '',
      error: error instanceof AiUnavailableError ? error.message : `AI 调用失败：${String(error)}`
    };
  }
}

/** 从 LLM 文本中解析 id 数组：类型守卫 + 与候选池求交集，绝不直接信任 */
function parseSelectedIds(
  text: string,
  candidates: ReadonlyArray<{ id: string }>
): string[] {
  const valid = new Set(candidates.map((c) => c.id));
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && valid.has(v));
  } catch {
    return [];
  }
}
