// Live model catalog fetching across all 12 providers with 10-min SHA-256 session cache,
// in-flight deduplication, curated fallbacks, vision capability heuristics, and 3-role resolution.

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
import { listOpenAICompatModels, normalizeOpenAIBaseUrl } from './openai-compat';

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

function makeCurated(providerId: ProviderId, ids: readonly string[]): readonly ModelInfo[] {
  return Object.freeze(
    ids.map((id, index) => {
      const supportsImg = inferModelSupportsImageInput(providerId, id);
      return Object.freeze({
        id,
        supportsTools: PROVIDER_DEFAULTS[providerId].supportsToolCalling,
        supportsImages: supportsImg,
        supportsImageInput: supportsImg,
        recommended: index === 0,
        isFallback: true
      });
    })
  );
}

const GROQ_VISION_PATTERN = /(?:llama-4-(?:scout|maverick)|vision|llava|pixtral)/i;
const NVIDIA_VISION_PATTERN = /(?:^|[^a-z])(vlm|vl|vision|neva|kosmos|paligemma|phi-3\.5-vision)(?:[^a-z]|$)/i;
const DEEPSEEK_VISION_PATTERN = /(?:^|[^a-z])(vl|vision)(?:[^a-z]|$)/i;
const OPENAI_TEXT_ONLY_PATTERN = /^(?:gpt-3\.5|o1-mini|o3-mini|text-)/i;
const OPENAI_VISION_PATTERN = /^(?:gpt-4o|gpt-4\.1|gpt-4\.5|gpt-[5-9]|gpt-\d{2,}|chatgpt-4o|o1(?:-|$)|o3(?:-|$)|o4-mini)/i;
const LOCAL_VISION_PATTERN =
  /(?:llava|bakllava|moondream|llama-?3\.2-vision|qwen2\.?5?-?vl|minicpm-v|pixtral|gemma-?3|internvl|mistral-small3\.1|vision)/i;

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

export const CURATED_MODELS: Readonly<Record<ProviderId, readonly ModelInfo[]>> = Object.freeze({
  chromeBuiltin: BUILTIN_AI_MODELS,
  openrouter: makeCurated('openrouter', [
    'moonshotai/kimi-k2',
    'openai/gpt-6-luna',
    'google/gemini-3.5-flash-lite',
    'deepseek/deepseek-v4.1-flash',
    'anthropic/claude-sonnet-5'
  ]),
  openai: makeCurated('openai', ['gpt-4o-mini', 'gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.4-mini', 'gpt-4o']),
  anthropic: makeCurated('anthropic', [
    'claude-3-haiku-20240307',
    'claude-sonnet-5',
    'claude-haiku-5-5',
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-haiku-4-5',
    'claude-sonnet-4-6'
  ]),
  gemini: makeCurated('gemini', [
    'gemini-2.5-flash',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-pro',
    'gemini-2.5-flash-lite'
  ]),
  vertexai: Object.freeze(
    VERTEX_AI_MODELS.map((m, idx) =>
      Object.freeze({
        ...m,
        recommended: idx === 0,
        isFallback: true
      })
    )
  ),
  groq: makeCurated('groq', [
    'llama-3.1-8b-instant',
    'openai/gpt-oss-20b',
    'openai/gpt-oss-120b',
    'llama-3.3-70b-versatile',
    'meta-llama/llama-4-scout-17b-16e-instruct'
  ]),
  xai: makeCurated('xai', ['grok-3', 'grok-4.3', 'grok-4.20-0309-non-reasoning', 'grok-3-mini']),
  deepseek: makeCurated('deepseek', ['deepseek-chat', 'deepseek-flash', 'deepseek-reasoner', 'deepseek-v4-pro']),
  nvidia: makeCurated('nvidia', ['deepseek-ai/deepseek-v4-flash-0731', 'meta/llama-3.3-70b-instruct', 'qwen/qwen3-235b-a22b']),
  ollama: makeCurated('ollama', ['llama3.2', 'qwen3', 'gemma3', 'llama3.2-vision']),
  lmstudio: makeCurated('lmstudio', ['local-model'])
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
      return {
        providerId,
        models: mergeCustomModels(providerId, getCuratedModels(providerId), options.customModels),
        source: 'curated',
        fromCache: false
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
