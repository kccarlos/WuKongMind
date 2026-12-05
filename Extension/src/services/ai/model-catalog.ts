// Live model catalog fetching across all 12 providers with 10-min SHA-256 session cache,
// in-flight deduplication, vision capability heuristics, and 3-role resolution. Model lists come from each
// provider's list endpoint; only providers without one (Chrome built-in AI, Vertex AI) have a hand-kept list.

import { ConfigStore } from '@/services/storage/config-store';
import type {
  BuiltInAIStatus,
  FavoriteModel,
  LocalSecretsMap,
  ModelInfo,
  ModelRole,
  ModelSelection,
  ProviderCredentials,
  ProviderId,
  SyncRolesConfig
} from '@/shared/types';
import { AIProviderError, PROVIDER_DEFAULTS } from '@/shared/types';
import { listAnthropicModels, normalizeAnthropicBaseUrl } from './anthropic';
import { BUILTIN_AI_MODELS } from './builtin-ai';
import { classifyFetchError, sanitizeErrorMessage } from './errors';
import { listGeminiModels, normalizeGeminiBaseUrl, resolveVertexBaseUrl, VERTEX_AI_MODELS } from './gemini';
import { listOllamaModels, normalizeOllamaBaseUrl } from './ollama';
import { listOpenAICompatModels, NON_CHAT_MODEL_PATTERN, normalizeOpenAIBaseUrl } from './openai-compat';

export const MODEL_LIST_TIMEOUT_MS = 8_000;
export const MAX_FAVORITE_MODELS = 30;

export type ModelCatalogSource = 'cache' | 'live' | 'curated' | 'builtin';

export interface ListModelsOptions {
  forceRefresh?: boolean;
  fallbackToCurated?: boolean;
  customModels?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ModelCatalogResult {
  providerId: ProviderId;
  models: ModelInfo[];
  source: ModelCatalogSource;
  fromCache: boolean;
  error?: string;
}

export interface ModelCatalogServiceOptions {
  configStore?: ConfigStore;
  fetchImpl?: typeof fetch;
  subtle?: SubtleCrypto;
}

export interface ResolvedRoleModel {
  role: ModelRole;
  selection: ModelSelection | null;
  fallbackFromSummary: boolean;
  supportsToolCalling: boolean;
  supportsImageInput: boolean;
  ready: boolean;
  unreadyReason?: 'unset' | 'unsupported_for_role' | 'missing_api_key' | 'builtin_unavailable';
}

const GROQ_VISION_PATTERN = /(?:llama-4-(?:scout|maverick)|vision|llava|pixtral)/i;
const NVIDIA_VISION_PATTERN = /(?:^|[^a-z])(vlm|vl|vision|neva|kosmos|paligemma|phi-3\.5-vision)(?:[^a-z]|$)/i;
const DEEPSEEK_VISION_PATTERN = /(?:^|[^a-z])(vl|vision)(?:[^a-z]|$)/i;
const OPENAI_TEXT_ONLY_PATTERN = /^(?:gpt-3\.5|o1-mini|o3-mini|text-)/i;
const OPENAI_VISION_PATTERN = /^(?:gpt-4o|gpt-4\.1|gpt-4\.5|gpt-[5-9]|gpt-\d{2,}|chatgpt-4o|o1(?:-|$)|o3(?:-|$)|o4-mini)/i;
const LOCAL_VISION_PATTERN =
  /(?:llava|bakllava|moondream|llama-?3\.2-vision|qwen2\.?5?-?vl|minicpm-v|pixtral|gemma-?3|internvl|mistral-small3\.1|vision)/i;

// Claude 4 and later (any provider's id, e.g. anthropic/claude-sonnet-5-5). 32k is within every matched model's output
// limit: the smallest are Claude Opus 4 / 4.1 (32k); Haiku 4.5 and Sonnet 4 / 4.5 allow 64k, 4.6 and later 128k.
const CURRENT_CLAUDE_PATTERN = /(?:^|\/)claude-(?:opus|sonnet|haiku|fable|mythos)-(?:[4-9]|\d{2,})(?:[.-]|$)/i;
const LONG_OUTPUT_GEMINI_PATTERN = /gemini-(?:2\.5|[3-9]|\d{2,})/i;

/**
 * The agent's output budget per model turn. Large enough that a long answer or a big tool input (file_write, run_js)
 * is not cut off; providers whose models often cap output at 8k get 8k, since an over-limit budget is refused.
 */
export function agentMaxOutputTokens(providerId: ProviderId, modelId: string): number {
  if (CURRENT_CLAUDE_PATTERN.test(modelId)) {
    return 32_000;
  }
  if (providerId === 'gemini' || providerId === 'vertexai') {
    return LONG_OUTPUT_GEMINI_PATTERN.test(modelId) ? 16_384 : 8192;
  }
  return providerId === 'openai' || providerId === 'openrouter' || providerId === 'xai' ? 16_384 : 8192;
}

export function inferModelSupportsImageInput(providerId: ProviderId, modelId?: string, modelInfo?: ModelInfo): boolean {
  if (typeof modelInfo?.supportsImages === 'boolean') {
    return modelInfo.supportsImages;
  }
  if (typeof modelInfo?.supportsImageInput === 'boolean') {
    return modelInfo.supportsImageInput;
  }

  if (providerId === 'chromeBuiltin') {
    return false;
  }

  const normalizedId = modelId?.trim() ?? '';
  if (!normalizedId) {
    return PROVIDER_DEFAULTS[providerId].supportsImageInput;
  }

  switch (providerId) {
    case 'deepseek':
      return DEEPSEEK_VISION_PATTERN.test(normalizedId);
    case 'groq':
      return GROQ_VISION_PATTERN.test(normalizedId);
    case 'nvidia':
      return NVIDIA_VISION_PATTERN.test(normalizedId);
    case 'openai': {
      const stripped = normalizedId.toLowerCase().replace(/^openai\//, '');
      if (OPENAI_TEXT_ONLY_PATTERN.test(stripped)) {
        return false;
      }
      if (OPENAI_VISION_PATTERN.test(stripped)) {
        return true;
      }
      return PROVIDER_DEFAULTS.openai.supportsImageInput;
    }
    case 'anthropic':
    case 'gemini':
    case 'vertexai':
    case 'xai':
      return true;
    case 'openrouter':
      return PROVIDER_DEFAULTS.openrouter.supportsImageInput;
    case 'ollama':
    case 'lmstudio':
      if (LOCAL_VISION_PATTERN.test(normalizedId)) {
        return true;
      }
      return PROVIDER_DEFAULTS[providerId].supportsImageInput;
  }
}

const NO_HAND_KEPT_LIST: readonly ModelInfo[] = Object.freeze([]);

// Hand-kept lists, only for providers with no model list endpoint. Every other provider lists live;
// without a key or when listing fails it shows the user's custom models and the error, not a stale list.
export const CURATED_MODELS: Readonly<Record<ProviderId, readonly ModelInfo[]>> = Object.freeze({
  chromeBuiltin: BUILTIN_AI_MODELS,
  openrouter: NO_HAND_KEPT_LIST,
  openai: NO_HAND_KEPT_LIST,
  anthropic: NO_HAND_KEPT_LIST,
  gemini: NO_HAND_KEPT_LIST,
  vertexai: Object.freeze(
    VERTEX_AI_MODELS.map((m, idx) =>
      Object.freeze({
        ...m,
        recommended: idx === 0,
        isFallback: true
      })
    )
  ),
  groq: NO_HAND_KEPT_LIST,
  xai: NO_HAND_KEPT_LIST,
  deepseek: NO_HAND_KEPT_LIST,
  nvidia: NO_HAND_KEPT_LIST,
  ollama: NO_HAND_KEPT_LIST,
  lmstudio: NO_HAND_KEPT_LIST
});

export function getCuratedModels(providerId: ProviderId): ModelInfo[] {
  return CURATED_MODELS[providerId].map(model => ({ ...model }));
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed;
  }
}

export function resolveEffectiveBaseUrl(providerId: ProviderId, credentials?: ProviderCredentials): string {
  switch (providerId) {
    case 'chromeBuiltin':
      return '';
    case 'vertexai':
      return normalizeBaseUrl(resolveVertexBaseUrl(credentials ?? {}));
    case 'anthropic':
      return normalizeBaseUrl(normalizeAnthropicBaseUrl(credentials?.baseUrl));
    case 'gemini':
      return normalizeBaseUrl(normalizeGeminiBaseUrl(credentials?.baseUrl));
    case 'ollama':
      return normalizeBaseUrl(normalizeOllamaBaseUrl(credentials?.baseUrl));
    case 'openrouter':
    case 'openai':
    case 'groq':
    case 'xai':
    case 'deepseek':
    case 'nvidia':
    case 'lmstudio':
      return normalizeBaseUrl(normalizeOpenAIBaseUrl(providerId, credentials?.baseUrl));
  }
}

// Cost tiers by model family, read from the ID (vendor prefixes like `anthropic/` are ignored). Lower is preferred.
// 0 = balanced mid tier, 1 = cheaper or unknown family, 2 = smallest or reasoning-only, 3 = premium (only when nothing else).
// Fable is never pre-selected: the user picks it on purpose.
const NEVER_DEFAULT_PATTERN = /(^|[^a-z])fable([^a-z]|$)/i;
const MODEL_TIER_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/claude-.*sonnet|sonnet-/i, 0],
  [/claude-.*haiku|haiku-/i, 1],
  [/claude-.*opus|opus-/i, 3],
  [/gemini-.*flash-lite/i, 1],
  [/gemini-.*flash/i, 0],
  [/^gpt-\d+(\.\d+)?o?(-\d{4}-\d{2}-\d{2})?$/i, 0],
  [/^gpt-.*-mini/i, 1],
  [/^gpt-.*-nano|^o\d/i, 2],
  [/(^|[-_.:])(pro|heavy|ultra|max|deep-research)([-_.:]|$)/i, 3]
];

function modelTier(id: string): number {
  const bare = id.slice(id.lastIndexOf('/') + 1);
  return MODEL_TIER_RULES.find(([pattern]) => pattern.test(bare))?.[1] ?? 1;
}

function chatModels(models: readonly ModelInfo[]): ModelInfo[] {
  const chat = models.filter(m => m.id && !NON_CHAT_MODEL_PATTERN.test(m.id) && !/search/i.test(m.id));
  const capable = chat.filter(m => m.supportsTools !== false);
  return capable.length > 0 ? capable : chat;
}

/**
 * The model to use when the user typed none: from the provider's live list, never a hardcoded ID.
 * Skips non-chat models, prefers tool-capable ones, then the lowest cost tier (see MODEL_TIER_RULES: Sonnet, Gemini Flash,
 * GPT base first; premium tiers only when nothing else is listed; Fable never), then the newest by `createdAt`, then list order.
 * Local servers take the first listed model. Providers without a list endpoint (Chrome built-in AI, Vertex AI) keep their hand-kept default.
 */
export function pickDefaultModel(providerId: ProviderId, models: readonly ModelInfo[]): string | null {
  const meta = PROVIDER_DEFAULTS[providerId];
  const pool = chatModels(models).filter(m => !NEVER_DEFAULT_PATTERN.test(m.id));
  const time = (m: ModelInfo): number => Date.parse(m.createdAt ?? '') || 0;
  const better = (m: ModelInfo, best: ModelInfo): boolean =>
    modelTier(m.id) < modelTier(best.id) || (modelTier(m.id) === modelTier(best.id) && time(m) > time(best));
  const pick = meta.isLocalServer
    ? pool[0]
    : pool.reduce<ModelInfo | undefined>((best, m) => (!best || better(m, best) ? m : best), undefined);
  if (pick) return pick.id;
  return chatModels(models).length > 0 ? null : meta.defaultModel || null;
}

/** The chat models a user can choose from in setup: the recommended default first, the rest in list order. */
export function rankModelsForSetup(providerId: ProviderId, models: readonly ModelInfo[]): ModelInfo[] {
  const pool = chatModels(models);
  const recommended = pickDefaultModel(providerId, pool);
  const first = pool.filter(m => m.id === recommended);
  return [...first, ...pool.filter(m => m.id !== recommended)];
}

function enrichModelInfo(providerId: ProviderId, model: ModelInfo): ModelInfo {
  const supportsImg = inferModelSupportsImageInput(providerId, model.id, model);
  return {
    ...model,
    supportsTools: model.supportsTools ?? PROVIDER_DEFAULTS[providerId].supportsToolCalling,
    supportsImages: supportsImg,
    supportsImageInput: supportsImg
  };
}

function mergeCustomModels(providerId: ProviderId, models: readonly ModelInfo[], customModels?: readonly string[]): ModelInfo[] {
  const result: ModelInfo[] = [];
  const seen = new Set<string>();

  // Pin custom user-added models at top if they are not already present.
  if (customModels && customModels.length > 0) {
    const byId = new Map<string, ModelInfo>();
    for (const m of models) {
      byId.set(m.id, enrichModelInfo(providerId, m));
    }
    for (const rawId of customModels) {
      const id = rawId.trim();
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      const existing = byId.get(id);
      if (existing) {
        result.push(existing);
      } else {
        result.push(enrichModelInfo(providerId, { id }));
      }
    }
  }

  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    result.push(enrichModelInfo(providerId, model));
  }

  return result;
}

async function awaitWithAbort<T>(promise: Promise<T>, providerId: ProviderId, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} model list aborted.`, {
      code: 'ABORTED',
      providerId,
      retryable: false
    });
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = (): void => {
      reject(
        new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} model list aborted.`, {
          code: 'ABORTED',
          providerId,
          retryable: false
        })
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

interface InFlightCatalogResult {
  models: ModelInfo[];
  source: 'cache' | 'live';
  fromCache: boolean;
}

interface InFlightCatalogEntry {
  providerId: ProviderId;
  promise: Promise<InFlightCatalogResult>;
  superseded: boolean;
}

interface PendingInvalidation {
  providerId: ProviderId | undefined;
  promise: Promise<void>;
}

export class ModelCatalogService {
  private readonly configStore: ConfigStore;
  private readonly fetchImpl?: typeof fetch;
  private readonly inFlight = new Map<string, InFlightCatalogEntry>();
  private readonly pendingInvalidations = new Set<PendingInvalidation>();
  private globalEpoch = 0;
  private readonly providerEpochs = new Map<ProviderId, number>();

  constructor(options: ModelCatalogServiceOptions = {}) {
    this.configStore = options.configStore ?? new ConfigStore({ subtle: options.subtle });
    this.fetchImpl = options.fetchImpl;
  }

  async listModels(
    providerId: ProviderId,
    credentials: ProviderCredentials = {},
    options: ListModelsOptions = {}
  ): Promise<ModelCatalogResult> {
    const fallbackToCurated = options.fallbackToCurated ?? true;

    if (providerId === 'chromeBuiltin') {
      return {
        providerId,
        models: mergeCustomModels(providerId, BUILTIN_AI_MODELS, options.customModels),
        source: 'builtin',
        fromCache: false
      };
    }

    if (providerId === 'vertexai') {
      return {
        providerId,
        models: mergeCustomModels(providerId, getCuratedModels('vertexai'), options.customModels),
        source: 'curated',
        fromCache: false
      };
    }

    const effectiveBaseUrl = resolveEffectiveBaseUrl(providerId, credentials);
    const cacheSecret = credentials.apiKey?.trim() || credentials.accessToken?.trim() || '';

    // Key-requiring cloud providers without an API key (except OpenRouter whose /models is public).
    if (PROVIDER_DEFAULTS[providerId].requiresApiKey && providerId !== 'openrouter' && !cacheSecret) {
      if (!fallbackToCurated) {
        throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} API key is missing.`, {
          code: 'MISSING_API_KEY',
          providerId,
          retryable: false
        });
      }
      // Say why the list is empty: a silent empty list made Refresh look like it did nothing.
      return {
        providerId,
        models: mergeCustomModels(providerId, getCuratedModels(providerId), options.customModels),
        source: 'curated',
        fromCache: false,
        error: `${PROVIDER_DEFAULTS[providerId].displayName} API key is missing.`
      };
    }

    if (options.signal?.aborted) {
      throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} model list aborted.`, {
        code: 'ABORTED',
        providerId,
        retryable: false
      });
    }

    // Lookup and register in-flight work synchronously BEFORE the first await to eliminate
    // any TOCTOU window across async session storage or subtle-crypto hashing.
    // This key stays strictly ephemeral in-memory (never persisted or logged);
    // chrome.storage.session continues to use SHA-256 keys inside ConfigStore.
    const inFlightKey = `${providerId}\u0000${effectiveBaseUrl}\u0000${cacheSecret}`;
    const existing = this.inFlight.get(inFlightKey);

    let entry: InFlightCatalogEntry;
    if (!options.forceRefresh && existing) {
      entry = existing;
    } else {
      if (existing) {
        existing.superseded = true;
      }
      const timeoutMs = options.timeoutMs ?? MODEL_LIST_TIMEOUT_MS;
      const startEpoch = this.getEpoch(providerId);
      const isSuperseded = (): boolean => entry.superseded;
      const promise = options.forceRefresh
        ? this.fetchAndCacheLiveModels(providerId, credentials, effectiveBaseUrl, cacheSecret, timeoutMs, startEpoch, isSuperseded)
        : this.resolveCachedOrLiveModels(providerId, credentials, effectiveBaseUrl, cacheSecret, timeoutMs, startEpoch, isSuperseded);
      entry = { providerId, promise, superseded: false };
      this.inFlight.set(inFlightKey, entry);
      void this.cleanupInFlightWhenDone(inFlightKey, entry);
    }

    try {
      const resolved = await awaitWithAbort(entry.promise, providerId, options.signal);
      return {
        providerId,
        models: mergeCustomModels(providerId, resolved.models, options.customModels),
        source: resolved.source,
        fromCache: resolved.fromCache
      };
    } catch (error: unknown) {
      if (options.signal?.aborted) {
        throw classifyFetchError(providerId, error, options.signal, cacheSecret ? [cacheSecret] : []);
      }
      const classified = classifyFetchError(providerId, error, options.signal, cacheSecret ? [cacheSecret] : []);
      if (!fallbackToCurated) {
        throw classified;
      }
      return {
        providerId,
        models: mergeCustomModels(providerId, getCuratedModels(providerId), options.customModels),
        source: 'curated',
        fromCache: false,
        error: sanitizeErrorMessage(classified.message, cacheSecret ? [cacheSecret] : [])
      };
    }
  }

  async invalidate(providerId?: ProviderId): Promise<void> {
    if (!providerId) {
      this.globalEpoch += 1;
      for (const entry of this.inFlight.values()) {
        entry.superseded = true;
      }
      this.inFlight.clear();
    } else {
      this.providerEpochs.set(providerId, (this.providerEpochs.get(providerId) ?? 0) + 1);
      for (const [key, entry] of this.inFlight.entries()) {
        if (entry.providerId === providerId) {
          entry.superseded = true;
          this.inFlight.delete(key);
        }
      }
    }
    const clearPromise = this.configStore.clearModelCatalogCache(providerId);
    const pending: PendingInvalidation = { providerId, promise: clearPromise };
    this.pendingInvalidations.add(pending);
    try {
      await clearPromise;
    } finally {
      this.pendingInvalidations.delete(pending);
    }
  }

  private getEpoch(providerId: ProviderId): number {
    return this.globalEpoch + (this.providerEpochs.get(providerId) ?? 0);
  }

  private async cleanupInFlightWhenDone(key: string, entry: InFlightCatalogEntry): Promise<void> {
    try {
      await entry.promise;
    } catch {
      // Handled by caller.
    } finally {
      if (this.inFlight.get(key) === entry) {
        this.inFlight.delete(key);
      }
    }
  }

  private async waitForPendingInvalidations(providerId: ProviderId): Promise<void> {
    while (true) {
      const matching: Promise<void>[] = [];
      for (const pending of this.pendingInvalidations) {
        if (pending.providerId === undefined || pending.providerId === providerId) {
          matching.push(pending.promise);
        }
      }
      if (matching.length === 0) {
        return;
      }
      await Promise.allSettled(matching);
    }
  }

  private async resolveCachedOrLiveModels(
    providerId: ProviderId,
    credentials: ProviderCredentials,
    effectiveBaseUrl: string,
    cacheSecret: string,
    timeoutMs: number,
    startEpoch: number,
    isSuperseded: () => boolean
  ): Promise<InFlightCatalogResult> {
    await this.waitForPendingInvalidations(providerId);
    const cached = await this.configStore.getCachedModelCatalog<ModelInfo>(providerId, effectiveBaseUrl, cacheSecret);
    if (cached !== null) {
      return {
        models: cached,
        source: 'cache',
        fromCache: true
      };
    }
    return this.fetchAndCacheLiveModels(providerId, credentials, effectiveBaseUrl, cacheSecret, timeoutMs, startEpoch, isSuperseded);
  }

  private async fetchAndCacheLiveModels(
    providerId: ProviderId,
    credentials: ProviderCredentials,
    effectiveBaseUrl: string,
    cacheSecret: string,
    timeoutMs: number,
    startEpoch: number,
    isSuperseded: () => boolean
  ): Promise<InFlightCatalogResult> {
    const rawModels = await this.dispatchLiveListModels(providerId, credentials, timeoutMs);
    const normalized = rawModels.map(m => enrichModelInfo(providerId, m));

    // Only cache genuine live responses not superseded by forceRefresh or invalidate();
    // never cache error fallbacks.
    if (!isSuperseded() && this.getEpoch(providerId) === startEpoch) {
      try {
        await this.configStore.setCachedModelCatalog(providerId, effectiveBaseUrl, cacheSecret, normalized);
      } catch {
        // Ignore transient session storage write errors so live discovery still succeeds.
      }
    }

    return {
      models: normalized,
      source: 'live',
      fromCache: false
    };
  }

  private async dispatchLiveListModels(providerId: ProviderId, credentials: ProviderCredentials, timeoutMs: number): Promise<ModelInfo[]> {
    const opts = {
      fetchImpl: this.fetchImpl,
      timeoutMs
    };

    switch (providerId) {
      case 'anthropic':
        return listAnthropicModels(credentials, opts);
      case 'gemini':
      case 'vertexai':
        return listGeminiModels(providerId, credentials, opts);
      case 'ollama':
        return listOllamaModels(credentials, opts);
      case 'chromeBuiltin':
        return BUILTIN_AI_MODELS.map(m => ({ ...m }));
      case 'openrouter':
      case 'openai':
      case 'groq':
      case 'xai':
      case 'deepseek':
      case 'nvidia':
      case 'lmstudio':
        return listOpenAICompatModels(providerId, credentials, opts);
    }
  }
}

export function resolveRoleModel(
  roles: SyncRolesConfig,
  secrets: LocalSecretsMap,
  role: ModelRole,
  options: { builtInStatus?: BuiltInAIStatus; modelInfo?: ModelInfo } = {}
): ResolvedRoleModel {
  let selection: ModelSelection | null;
  let fallbackFromSummary = false;

  if (role === 'agent') {
    selection = roles.agent;
  } else if (role === 'summary') {
    selection = roles.summary;
  } else {
    if (roles.scripts) {
      selection = roles.scripts;
    } else {
      selection = roles.summary;
      fallbackFromSummary = true;
    }
  }

  if (!selection?.modelId.trim()) {
    return {
      role,
      selection: null,
      fallbackFromSummary,
      supportsToolCalling: false,
      supportsImageInput: false,
      ready: false,
      unreadyReason: 'unset'
    };
  }

  const meta = PROVIDER_DEFAULTS[selection.providerId];
  const supportsToolCalling = meta.supportsToolCalling;
  const supportsImageInput = inferModelSupportsImageInput(selection.providerId, selection.modelId, options.modelInfo);

  if (role === 'agent' && !supportsToolCalling) {
    return {
      role,
      selection,
      fallbackFromSummary,
      supportsToolCalling,
      supportsImageInput,
      ready: false,
      unreadyReason: 'unsupported_for_role'
    };
  }

  if (meta.requiresApiKey && !secrets[selection.providerId]?.apiKey?.trim()) {
    return {
      role,
      selection,
      fallbackFromSummary,
      supportsToolCalling,
      supportsImageInput,
      ready: false,
      unreadyReason: 'missing_api_key'
    };
  }

  if (selection.providerId === 'chromeBuiltin' && options.builtInStatus) {
    const { summarizer, languageModel } = options.builtInStatus;
    const modelId = selection.modelId.trim().toLowerCase();
    const isUnavailable =
      modelId === 'summarizer' || modelId === 'builtin-summarizer'
        ? summarizer === 'unavailable'
        : modelId === 'language-model'
          ? languageModel === 'unavailable'
          : summarizer === 'unavailable' && languageModel === 'unavailable';
    if (isUnavailable) {
      return {
        role,
        selection,
        fallbackFromSummary,
        supportsToolCalling,
        supportsImageInput,
        ready: false,
        unreadyReason: 'builtin_unavailable'
      };
    }
  }

  return {
    role,
    selection,
    fallbackFromSummary,
    supportsToolCalling,
    supportsImageInput,
    ready: true
  };
}

export function isFavoriteModel(favorites: readonly FavoriteModel[], selection: ModelSelection): boolean {
  const targetModel = selection.modelId.trim();
  return favorites.some(fav => fav.providerId === selection.providerId && fav.modelId.trim() === targetModel);
}

export function toggleFavoriteModel(favorites: readonly FavoriteModel[], selection: ModelSelection): FavoriteModel[] {
  const targetModel = selection.modelId.trim();
  if (!targetModel) {
    return [...favorites];
  }
  if (isFavoriteModel(favorites, selection)) {
    return favorites.filter(fav => !(fav.providerId === selection.providerId && fav.modelId.trim() === targetModel));
  }
  const next: FavoriteModel[] = [...favorites, { providerId: selection.providerId, modelId: targetModel }];
  return next.length > MAX_FAVORITE_MODELS ? next.slice(next.length - MAX_FAVORITE_MODELS) : next;
}
