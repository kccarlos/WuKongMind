// Multi-tier storage manager:
// - chrome.storage.sync: 4 bounded (<2KB) non-sensitive preference keys with allowlist serialization & 500ms debounce
// - chrome.storage.local: 3 sensitive/device-local keys (secrets, consent, flags) with serialized writes
// - chrome.storage.session: ephemeral 10-min TTL SHA-256 model catalog cache, pending confirmations, active voice session
// Zero DOM globals, zero top-level chrome.* calls, zero .then() chains.

import type {
  ActiveVoiceSessionState,
  AgentMode,
  SiteRule,
  ExtensionConfig,
  FavoriteModel,
  ForumRequestPace,
  LocalConsentState,
  LocalFlagsState,
  LocalSecretsMap,
  LocalStorageKey,
  LocalePreference,
  ModelCatalogCacheEntry,
  ModelSelection,
  PendingConfirmationState,
  ProviderId,
  ProviderSecrets,
  PublicConfigSnapshot,
  PublicProviderStatus,
  SessionStorageKey,
  SyncGeneralConfig,
  SyncRolesConfig,
  SyncSafetyConfig,
  SyncStorageKey,
  SyncVoiceConfig,
  ThemePreference,
  TtsEngine,
  VoiceAnswerLength,
  VoiceEyesFree,
  VoiceProviderId
} from '@/shared/types';
import { normalizeRoleInstructions } from '@/shared/role-instructions';
import { storedSiteRuleKey, stricterSiteRule } from '@/shared/tools/action-class';
import {
  CONFIG_LIMIT_RANGES,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  LOCAL_STORAGE_KEYS,
  MAX_SITE_RULES,
  PROVIDER_IDS,
  SESSION_STORAGE_KEYS,
  SYNC_STORAGE_KEYS
} from '@/shared/types';

export const SYNC_KEYS = Object.freeze({
  GENERAL: SYNC_STORAGE_KEYS.general,
  ROLES: SYNC_STORAGE_KEYS.roles,
  SAFETY: SYNC_STORAGE_KEYS.safety,
  VOICE: SYNC_STORAGE_KEYS.voice
} as const);

export const LOCAL_KEYS = Object.freeze({
  SECRETS: LOCAL_STORAGE_KEYS.secrets,
  CONSENT: LOCAL_STORAGE_KEYS.consent,
  FLAGS: LOCAL_STORAGE_KEYS.flags
} as const);

export const SESSION_KEYS = Object.freeze({
  MODEL_CATALOG_CACHE: SESSION_STORAGE_KEYS.modelCatalogCache,
  PENDING_CONFIRMATIONS: SESSION_STORAGE_KEYS.pendingConfirmations,
  ACTIVE_VOICE_SESSION: SESSION_STORAGE_KEYS.activeVoiceSession
} as const);

export const MAX_SYNC_ITEM_BYTES = 2048;
/** The roles item also carries up to three 2,000-character role instructions, so it uses Chrome's own per-item quota. */
export const MAX_ROLES_SYNC_ITEM_BYTES = 8192;

export function maxSyncItemBytes(key: SyncStorageKey): number {
  return key === SYNC_STORAGE_KEYS.roles ? MAX_ROLES_SYNC_ITEM_BYTES : MAX_SYNC_ITEM_BYTES;
}
export const SYNC_DEBOUNCE_MS = 500;
export const MODEL_CATALOG_TTL_MS = 10 * 60 * 1000;
export const MAX_MODEL_CATALOG_ENTRIES = 32;

const MAX_FAVORITE_MODELS = 30;
const MAX_CUSTOM_MODELS_PER_PROVIDER = 10;
const MAX_MODEL_ID_LENGTH = 160;
const MAX_SYSTEM_PROMPT_LENGTH = 1200;
const MAX_READING_LANGUAGE_LENGTH = 32;
const MAX_VOICE_NAME_LENGTH = 64;
const MAX_LOAD_SYNC_RETRIES = 2;

const PROVIDER_ID_SET: ReadonlySet<string> = new Set(PROVIDER_IDS);
const SYNC_KEY_SET: ReadonlySet<string> = new Set(Object.values(SYNC_STORAGE_KEYS));
const LOCAL_KEY_SET: ReadonlySet<string> = new Set(Object.values(LOCAL_STORAGE_KEYS));
const SESSION_KEY_SET: ReadonlySet<string> = new Set(Object.values(SESSION_STORAGE_KEYS));

const LOCALE_PREFERENCES = new Set<LocalePreference>(['auto', 'en', 'zh-CN', 'zh-TW']);
const THEME_PREFERENCES = new Set<ThemePreference>(['system', 'light', 'dark']);
const FORUM_PACES = new Set<ForumRequestPace>(['gentle', 'balanced', 'fast']);
const VOICE_PROVIDERS = new Set<VoiceProviderId>(['aistudio', 'vertex']);
const VOICE_ANSWER_LENGTHS = new Set<VoiceAnswerLength>(['short', 'normal', 'detailed']);
const VOICE_EYES_FREE_VALUES = new Set<VoiceEyesFree>(['auto', 'on', 'off']);
const TTS_ENGINES = new Set<TtsEngine>(['automatic', 'google', 'ondevice']);

const UTF8_ENCODER = new TextEncoder();

export class SyncQuotaExceededError extends Error {
  readonly code = 'SYNC_ITEM_TOO_LARGE' as const;
  readonly key: SyncStorageKey;
  readonly byteLength: number;
  readonly maxBytes: number;

  constructor(key: SyncStorageKey, byteLength: number, maxBytes = MAX_SYNC_ITEM_BYTES) {
    super(`Sync storage item "${key}" is ${byteLength} bytes, exceeding the ${maxBytes}-byte limit.`);
    this.name = 'SyncQuotaExceededError';
    this.key = key;
    this.byteLength = byteLength;
    this.maxBytes = maxBytes;
  }
}

export interface StorageAreaLike {
  get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  clear?(): Promise<void>;
}

export interface StorageChangeLike {
  oldValue?: unknown;
  newValue?: unknown;
}

export interface StorageOnChangedLike {
  addListener(callback: (changes: Record<string, StorageChangeLike>, areaName: string) => void): void;
  removeListener(callback: (changes: Record<string, StorageChangeLike>, areaName: string) => void): void;
}

export interface ConfigStoreOptions {
  sync?: StorageAreaLike | null;
  local?: StorageAreaLike;
  session?: StorageAreaLike | null;
  onChanged?: StorageOnChangedLike | null;
  debounceMs?: number;
  now?: () => number;
  subtle?: SubtleCrypto;
  onSyncError?: (error: unknown, keys: readonly SyncStorageKey[]) => void;
}

export interface FlushSyncResult {
  flushedKeys: SyncStorageKey[];
  synced: boolean;
  error?: unknown;
}

export interface ConfigChangeEvent {
  areaName: 'sync' | 'local' | 'session';
  keys: string[];
  changes: Record<string, StorageChangeLike>;
}

export interface SyncSectionMap {
  wk_sync_general: SyncGeneralConfig;
  wk_sync_roles: SyncRolesConfig;
  wk_sync_safety: SyncSafetyConfig;
  wk_sync_voice: SyncVoiceConfig;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && PROVIDER_ID_SET.has(value);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.trunc(value);
  return Math.min(max, Math.max(min, rounded));
}

function clampNonNegInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.trunc(value));
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readTrimmedString(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  return value.trim().slice(0, maxLen);
}

function readRawString(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  return value.slice(0, maxLen);
}

function serializeModelSelection(raw: unknown): ModelSelection | null {
  if (!isRecord(raw)) {
    return null;
  }
  const providerId = raw.providerId;
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  if (!isProviderId(providerId) || !modelId || modelId.length > MAX_MODEL_ID_LENGTH) {
    return null;
  }
  return { providerId, modelId };
}

export function serializeSyncGeneral(raw: unknown): SyncGeneralConfig {
  const input = isRecord(raw) ? raw : {};
  const locale =
    typeof input.locale === 'string' && LOCALE_PREFERENCES.has(input.locale as LocalePreference)
      ? (input.locale as LocalePreference)
      : DEFAULT_SYNC_GENERAL_CONFIG.locale;
  const theme =
    typeof input.theme === 'string' && THEME_PREFERENCES.has(input.theme as ThemePreference)
      ? (input.theme as ThemePreference)
      : DEFAULT_SYNC_GENERAL_CONFIG.theme;
  return {
    locale,
    theme,
    developerMode: readBool(input.developerMode, DEFAULT_SYNC_GENERAL_CONFIG.developerMode),
    termsVersionAccepted: clampNonNegInt(input.termsVersionAccepted, DEFAULT_SYNC_GENERAL_CONFIG.termsVersionAccepted),
    readingLanguage: readTrimmedString(input.readingLanguage, DEFAULT_SYNC_GENERAL_CONFIG.readingLanguage, MAX_READING_LANGUAGE_LENGTH),
    systemPrompt: readRawString(input.systemPrompt, DEFAULT_SYNC_GENERAL_CONFIG.systemPrompt, MAX_SYSTEM_PROMPT_LENGTH),
    agentGoldEdge: readBool(input.agentGoldEdge, DEFAULT_SYNC_GENERAL_CONFIG.agentGoldEdge)
  };
}

export function serializeSyncRoles(raw: unknown): SyncRolesConfig {
  const input = isRecord(raw) ? raw : {};
  const agent = serializeModelSelection(input.agent);
  const summary = serializeModelSelection(input.summary) ?? { ...DEFAULT_SYNC_ROLES_CONFIG.summary };
  const scripts = serializeModelSelection(input.scripts);

  const favorites: FavoriteModel[] = [];
  const seenFavorites = new Set<string>();
  if (Array.isArray(input.favorites)) {
    for (const item of input.favorites) {
      if (favorites.length >= MAX_FAVORITE_MODELS) {
        break;
      }
      const sel = serializeModelSelection(item);
      if (!sel) {
        continue;
      }
      const dedupeKey = `${sel.providerId}\u0000${sel.modelId}`;
      if (seenFavorites.has(dedupeKey)) {
        continue;
      }
      seenFavorites.add(dedupeKey);
      favorites.push(sel);
    }
  }

  const customModels: Partial<Record<ProviderId, string[]>> = {};
  if (isRecord(input.customModels)) {
    for (const providerId of PROVIDER_IDS) {
      if (!Object.hasOwn(input.customModels, providerId)) {
        continue;
      }
      const list = input.customModels[providerId];
      if (!Array.isArray(list)) {
        continue;
      }
      const normalized: string[] = [];
      const seen = new Set<string>();
      for (const entry of list) {
        if (normalized.length >= MAX_CUSTOM_MODELS_PER_PROVIDER) {
          break;
        }
        if (typeof entry !== 'string') {
          continue;
        }
        const trimmed = entry.trim();
        if (!trimmed || trimmed.length > MAX_MODEL_ID_LENGTH || seen.has(trimmed)) {
          continue;
        }
        seen.add(trimmed);
        normalized.push(trimmed);
      }
      if (normalized.length > 0) {
        customModels[providerId] = normalized;
      }
    }
  }

  const instructions = normalizeRoleInstructions(input.instructions);
  return {
    agent,
    summary,
    scripts,
    favorites,
    customModels,
    ...(instructions ? { instructions } : {})
  };
}

/** Migration: before modes, `agentConfirmBeforeWrites` false meant Auto. Read only while `agentMode` is missing. */
function readAgentMode(input: Record<string, unknown>): AgentMode {
  if (input.agentMode === 'ask' || input.agentMode === 'auto') {
    return input.agentMode;
  }
  return input.agentMode === undefined && input.agentConfirmBeforeWrites === false ? 'auto' : DEFAULT_SYNC_SAFETY_CONFIG.agentMode;
}

const SITE_RULE_VALUES: ReadonlySet<unknown> = new Set<SiteRule>(['allow', 'ask', 'block']);

/** Rules keyed by registrable domain; two entries for one site keep the stricter rule. Not capped. */
function readSiteRules(raw: unknown): Record<string, SiteRule> {
  const rules: Record<string, SiteRule> = {};
  for (const [site, rule] of Object.entries(isRecord(raw) ? raw : {})) {
    const key = storedSiteRuleKey(site);
    if (key && SITE_RULE_VALUES.has(rule)) {
      rules[key] = stricterSiteRule(Object.hasOwn(rules, key) ? rules[key] : undefined, rule as SiteRule);
    }
  }
  return rules;
}

const TRIM_ORDER: readonly SiteRule[] = ['block', 'ask', 'allow'];

// Stored or imported data past the cap is trimmed, keeping Block, then Ask, then Allow; updateSafety refuses it visibly.
function capSiteRules(rules: Record<string, SiteRule>): Record<string, SiteRule> {
  const entries = Object.entries(rules);
  return entries.length <= MAX_SITE_RULES
    ? rules
    : Object.fromEntries(entries.sort(([, a], [, b]) => TRIM_ORDER.indexOf(a) - TRIM_ORDER.indexOf(b)).slice(0, MAX_SITE_RULES));
}

export function serializeSyncSafety(raw: unknown): SyncSafetyConfig {
  const input = isRecord(raw) ? raw : {};
  const pace =
    typeof input.forumRequestPace === 'string' && FORUM_PACES.has(input.forumRequestPace as ForumRequestPace)
      ? (input.forumRequestPace as ForumRequestPace)
      : DEFAULT_SYNC_SAFETY_CONFIG.forumRequestPace;

  return {
    agentMode: readAgentMode(input),
    siteRules: capSiteRules(readSiteRules(input.siteRules)),
    agentSaveScriptsWithoutAsking: readBool(input.agentSaveScriptsWithoutAsking, DEFAULT_SYNC_SAFETY_CONFIG.agentSaveScriptsWithoutAsking),
    agentShareCookieValues: readBool(input.agentShareCookieValues, DEFAULT_SYNC_SAFETY_CONFIG.agentShareCookieValues),
    agentPageToolsEnabled: readBool(input.agentPageToolsEnabled, DEFAULT_SYNC_SAFETY_CONFIG.agentPageToolsEnabled),
    browserScriptsEnabled: readBool(input.browserScriptsEnabled, DEFAULT_SYNC_SAFETY_CONFIG.browserScriptsEnabled),
    browserScriptsAIEnabled: readBool(input.browserScriptsAIEnabled, DEFAULT_SYNC_SAFETY_CONFIG.browserScriptsAIEnabled),
    checkScriptUpdatesEnabled: readBool(input.checkScriptUpdatesEnabled, DEFAULT_SYNC_SAFETY_CONFIG.checkScriptUpdatesEnabled),
    forumRateLimitingEnabled: readBool(input.forumRateLimitingEnabled, DEFAULT_SYNC_SAFETY_CONFIG.forumRateLimitingEnabled),
    forumRequestPace: pace,
    watchAutoRefreshSummaries: readBool(input.watchAutoRefreshSummaries, DEFAULT_SYNC_SAFETY_CONFIG.watchAutoRefreshSummaries),
    saveFailedTasksForFeedback: readBool(input.saveFailedTasksForFeedback, DEFAULT_SYNC_SAFETY_CONFIG.saveFailedTasksForFeedback),
    browserAgentMaxSteps: clampInt(
      input.browserAgentMaxSteps,
      DEFAULT_SYNC_SAFETY_CONFIG.browserAgentMaxSteps,
      CONFIG_LIMIT_RANGES.steps[0],
      CONFIG_LIMIT_RANGES.steps[1]
    ),
    browserAgentTruncationLimit: clampInt(
      input.browserAgentTruncationLimit,
      DEFAULT_SYNC_SAFETY_CONFIG.browserAgentTruncationLimit,
      CONFIG_LIMIT_RANGES.truncation[0],
      CONFIG_LIMIT_RANGES.truncation[1]
    ),
    agentMaxTopicReads: clampInt(
      input.agentMaxTopicReads,
      DEFAULT_SYNC_SAFETY_CONFIG.agentMaxTopicReads,
      CONFIG_LIMIT_RANGES.topicReads[0],
      CONFIG_LIMIT_RANGES.topicReads[1]
    ),
    agentReadLimit: clampInt(
      input.agentReadLimit,
      DEFAULT_SYNC_SAFETY_CONFIG.agentReadLimit,
      CONFIG_LIMIT_RANGES.readLimit[0],
      CONFIG_LIMIT_RANGES.readLimit[1]
    ),
    forumContextLimit: clampInt(
      input.forumContextLimit,
      DEFAULT_SYNC_SAFETY_CONFIG.forumContextLimit,
      CONFIG_LIMIT_RANGES.forumContext[0],
      CONFIG_LIMIT_RANGES.forumContext[1]
    ),
    summaryBatchLimit: clampInt(
      input.summaryBatchLimit,
      DEFAULT_SYNC_SAFETY_CONFIG.summaryBatchLimit,
      CONFIG_LIMIT_RANGES.summaryBatch[0],
      CONFIG_LIMIT_RANGES.summaryBatch[1]
    )
  };
}

export function serializeSyncVoice(raw: unknown): SyncVoiceConfig {
  const input = isRecord(raw) ? raw : {};
  const provider =
    typeof input.provider === 'string' && VOICE_PROVIDERS.has(input.provider as VoiceProviderId)
      ? (input.provider as VoiceProviderId)
      : DEFAULT_SYNC_VOICE_CONFIG.provider;
  const answerLength =
    typeof input.answerLength === 'string' && VOICE_ANSWER_LENGTHS.has(input.answerLength as VoiceAnswerLength)
      ? (input.answerLength as VoiceAnswerLength)
      : DEFAULT_SYNC_VOICE_CONFIG.answerLength;
  const eyesFree =
    typeof input.eyesFree === 'string' && VOICE_EYES_FREE_VALUES.has(input.eyesFree as VoiceEyesFree)
      ? (input.eyesFree as VoiceEyesFree)
      : DEFAULT_SYNC_VOICE_CONFIG.eyesFree;
  const ttsEngine =
    typeof input.ttsEngine === 'string' && TTS_ENGINES.has(input.ttsEngine as TtsEngine)
      ? (input.ttsEngine as TtsEngine)
      : DEFAULT_SYNC_VOICE_CONFIG.ttsEngine;
  const voiceName =
    readTrimmedString(input.voiceName, DEFAULT_SYNC_VOICE_CONFIG.voiceName, MAX_VOICE_NAME_LENGTH) || DEFAULT_SYNC_VOICE_CONFIG.voiceName;
  const ttsVoice =
    readTrimmedString(input.ttsVoice, DEFAULT_SYNC_VOICE_CONFIG.ttsVoice, MAX_VOICE_NAME_LENGTH) || DEFAULT_SYNC_VOICE_CONFIG.ttsVoice;

  return {
    provider,
    voiceName,
    answerLength,
    eyesFree,
    ttsEngine,
    ttsVoice,
    idleTimeoutSeconds: clampInt(
      input.idleTimeoutSeconds,
      DEFAULT_SYNC_VOICE_CONFIG.idleTimeoutSeconds,
      CONFIG_LIMIT_RANGES.voiceIdleTimeout[0],
      CONFIG_LIMIT_RANGES.voiceIdleTimeout[1]
    ),
    sessionLimitMinutes: clampNonNegInt(input.sessionLimitMinutes, DEFAULT_SYNC_VOICE_CONFIG.sessionLimitMinutes),
    dailyLimitMinutes: clampNonNegInt(input.dailyLimitMinutes, DEFAULT_SYNC_VOICE_CONFIG.dailyLimitMinutes),
    groundsOnScreenReference: readBool(input.groundsOnScreenReference, DEFAULT_SYNC_VOICE_CONFIG.groundsOnScreenReference),
    groundsOnDwell: readBool(input.groundsOnDwell, DEFAULT_SYNC_VOICE_CONFIG.groundsOnDwell)
  };
}

export function normalizeLocalSecrets(raw: unknown): LocalSecretsMap {
  if (!isRecord(raw)) {
    return {};
  }
  const output: LocalSecretsMap = {};
  for (const providerId of PROVIDER_IDS) {
    if (!Object.hasOwn(raw, providerId)) {
      continue;
    }
    const entry = raw[providerId];
    if (!isRecord(entry)) {
      continue;
    }
    const normalized: ProviderSecrets = {};
    if (typeof entry.apiKey === 'string' && entry.apiKey.trim()) {
      normalized.apiKey = entry.apiKey.trim();
    }
    if (typeof entry.baseUrl === 'string' && entry.baseUrl.trim()) {
      normalized.baseUrl = entry.baseUrl.trim();
    }
    if (typeof entry.vertexProject === 'string' && entry.vertexProject.trim()) {
      normalized.vertexProject = entry.vertexProject.trim();
    }
    if (typeof entry.vertexRegion === 'string' && entry.vertexRegion.trim()) {
      normalized.vertexRegion = entry.vertexRegion.trim();
    }
    if (Object.keys(normalized).length > 0) {
      output[providerId] = normalized;
    }
  }
  return output;
}

export function normalizeLocalConsent(raw: unknown): LocalConsentState {
  if (!isRecord(raw)) {
    return { providers: {}, voice: {} };
  }
  const providers: LocalConsentState['providers'] = {};
  if (isRecord(raw.providers)) {
    for (const providerId of PROVIDER_IDS) {
      if (!Object.hasOwn(raw.providers, providerId)) {
        continue;
      }
      const rec = raw.providers[providerId];
      if (!isRecord(rec)) {
        continue;
      }
      if ((rec.status === 'allowed' || rec.status === 'declined') && typeof rec.timestamp === 'string' && rec.timestamp.trim()) {
        providers[providerId] = {
          status: rec.status,
          timestamp: rec.timestamp.trim()
        };
      }
    }
  }

  const voice: LocalConsentState['voice'] = {};
  if (isRecord(raw.voice)) {
    for (const endpoint of ['aistudio', 'vertex'] as const) {
      if (!Object.hasOwn(raw.voice, endpoint)) {
        continue;
      }
      const val = raw.voice[endpoint];
      if (typeof val === 'string' && val.trim()) {
        voice[endpoint] = val.trim();
      }
    }
  }

  return { providers, voice };
}

export function normalizeLocalFlags(raw: unknown): LocalFlagsState {
  const input = isRecord(raw) ? raw : {};
  return {
    allSitesGranted: readBool(input.allSitesGranted, DEFAULT_LOCAL_FLAGS_STATE.allSitesGranted),
    onboardingCompleted: readBool(input.onboardingCompleted, DEFAULT_LOCAL_FLAGS_STATE.onboardingCompleted),
    voiceEnabled: readBool(input.voiceEnabled, DEFAULT_LOCAL_FLAGS_STATE.voiceEnabled),
    didMigrateConfirmBeforeWritesDefault: readBool(
      input.didMigrateConfirmBeforeWritesDefault,
      DEFAULT_LOCAL_FLAGS_STATE.didMigrateConfirmBeforeWritesDefault
    ),
    sentMessageCount: clampNonNegInt(input.sentMessageCount, DEFAULT_LOCAL_FLAGS_STATE.sentMessageCount)
  };
}

export function toPublicConfigSnapshot(config: ExtensionConfig): PublicConfigSnapshot {
  const providers: Partial<Record<ProviderId, PublicProviderStatus>> = {};
  for (const providerId of PROVIDER_IDS) {
    const secret = config.secrets[providerId];
    if (!secret) {
      continue;
    }
    providers[providerId] = {
      hasApiKey: Boolean(secret.apiKey),
      ...(secret.baseUrl ? { baseUrl: secret.baseUrl } : {}),
      ...(secret.vertexProject ? { vertexProject: secret.vertexProject } : {}),
      ...(secret.vertexRegion ? { vertexRegion: secret.vertexRegion } : {})
    };
  }
  return {
    general: config.general,
    roles: config.roles,
    safety: config.safety,
    voice: config.voice,
    consent: config.consent,
    flags: config.flags,
    providers
  };
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

export function measureSyncItemBytes(key: SyncStorageKey, value: unknown): number {
  const serialized = JSON.stringify(value);
  return utf8ByteLength(key) + utf8ByteLength(serialized);
}

export function assertSyncItemWithinQuota(key: SyncStorageKey, value: unknown): number {
  const byteLength = measureSyncItemBytes(key, value);
  const maxBytes = maxSyncItemBytes(key);
  if (byteLength > maxBytes) {
    throw new SyncQuotaExceededError(key, byteLength, maxBytes);
  }
  return byteLength;
}

export async function sha256Hex(input: string, subtle?: SubtleCrypto): Promise<string> {
  const cryptoSubtle = subtle ?? globalThis.crypto?.subtle;
  if (!cryptoSubtle) {
    throw new Error('Web Crypto subtle.digest is unavailable.');
  }
  const digest = await cryptoSubtle.digest('SHA-256', UTF8_ENCODER.encode(input));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function computeModelCatalogCacheKey(
  providerId: string,
  baseUrl: string,
  apiKey = '',
  subtle?: SubtleCrypto
): Promise<string> {
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, '');
  const trimmedKey = apiKey.trim();
  const keyHash = trimmedKey ? await sha256Hex(trimmedKey, subtle) : '';
  return sha256Hex(`${providerId.trim()}\n${normalizedBaseUrl}\n${keyHash}`, subtle);
}

function serializeSyncByKey<K extends SyncStorageKey>(key: K, raw: unknown): SyncSectionMap[K] {
  switch (key) {
    case 'wk_sync_general':
      return serializeSyncGeneral(raw) as SyncSectionMap[K];
    case 'wk_sync_roles':
      return serializeSyncRoles(raw) as SyncSectionMap[K];
    case 'wk_sync_safety':
      return serializeSyncSafety(raw) as SyncSectionMap[K];
    case 'wk_sync_voice':
      return serializeSyncVoice(raw) as SyncSectionMap[K];
  }
}

function defaultChromeStorageArea(area: 'sync' | 'local' | 'session'): StorageAreaLike | null {
  const storage = (
    globalThis as unknown as {
      chrome?: { storage?: { sync?: StorageAreaLike; local?: StorageAreaLike; session?: StorageAreaLike } };
    }
  ).chrome?.storage;
  return storage?.[area] ?? null;
}

function defaultChromeOnChanged(): StorageOnChangedLike | null {
  const storage = (globalThis as unknown as { chrome?: { storage?: { onChanged?: StorageOnChangedLike } } }).chrome?.storage;
  return storage?.onChanged ?? null;
}

interface SyncBatchOutcome {
  readonly keys: readonly SyncStorageKey[];
  readonly synced: boolean;
  readonly error?: unknown;
}

interface SyncBatchHandle {
  readonly promise: Promise<SyncBatchOutcome>;
  readonly resolve: (outcome: SyncBatchOutcome) => void;
  observedByExplicitFlush: boolean;
  readonly observedKeys: Set<SyncStorageKey>;
}

function combineBatchOutcomes(outcomes: readonly SyncBatchOutcome[]): FlushSyncResult {
  const succeededKeys = new Set<SyncStorageKey>();
  let synced = true;
  let lastError: unknown;
  let hasError = false;

  for (const outcome of outcomes) {
    if (outcome.synced) {
      for (const key of outcome.keys) {
        succeededKeys.add(key);
      }
    } else {
      synced = false;
      lastError = outcome.error;
      hasError = true;
      for (const key of outcome.keys) {
        succeededKeys.delete(key);
      }
    }
  }

  return synced
    ? { flushedKeys: [...succeededKeys], synced: true }
    : { flushedKeys: [...succeededKeys], synced: false, ...(hasError ? { error: lastError } : {}) };
}

export class ConfigStore {
  private readonly syncOpt: StorageAreaLike | null | undefined;
  private readonly localOpt: StorageAreaLike | undefined;
  private readonly sessionOpt: StorageAreaLike | null | undefined;
  private readonly onChangedOpt: StorageOnChangedLike | null | undefined;
  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly subtle?: SubtleCrypto;
  private readonly onSyncError?: (error: unknown, keys: readonly SyncStorageKey[]) => void;

  private readonly pendingSyncWrites = new Map<SyncStorageKey, SyncSectionMap[SyncStorageKey]>();
  private readonly inFlightSyncWrites = new Map<SyncStorageKey, SyncSectionMap[SyncStorageKey]>();
  private pendingSyncBatch: SyncBatchHandle | null = null;
  private inFlightSyncBatch: SyncBatchHandle | null = null;
  private readonly unobservedFailedKeyErrors = new Map<SyncStorageKey, unknown>();
  private syncCache: Partial<SyncSectionMap> = {};
  private syncMutationEpoch = 0;
  private readonly syncKeyEpochs = new Map<SyncStorageKey, number>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  private localWriteTail: Promise<void> = Promise.resolve();
  private syncUpdateTail: Promise<void> = Promise.resolve();
  private syncFlushTail: Promise<void> = Promise.resolve();
  private sessionWriteTail: Promise<void> = Promise.resolve();
  private readonly fallbackSession = new Map<SessionStorageKey, unknown>();

  private readonly subscribers = new Set<(event: ConfigChangeEvent) => void>();
  private boundStorageListener: ((changes: Record<string, StorageChangeLike>, areaName: string) => void) | null = null;

  constructor(options: ConfigStoreOptions = {}) {
    this.syncOpt = options.sync;
    this.localOpt = options.local;
    this.sessionOpt = options.session;
    this.onChangedOpt = options.onChanged;
    this.debounceMs = options.debounceMs ?? SYNC_DEBOUNCE_MS;
    this.now = options.now ?? (() => Date.now());
    this.subtle = options.subtle;
    this.onSyncError = options.onSyncError;
  }

  private getSyncArea(): StorageAreaLike | null {
    if (this.syncOpt !== undefined) {
      return this.syncOpt;
    }
    return defaultChromeStorageArea('sync');
  }

  private getLocalArea(): StorageAreaLike | null {
    if (this.localOpt !== undefined) {
      return this.localOpt;
    }
    return defaultChromeStorageArea('local');
  }

  private getSessionArea(): StorageAreaLike | null {
    if (this.sessionOpt !== undefined) {
      return this.sessionOpt;
    }
    return defaultChromeStorageArea('session');
  }

  private getOnChanged(): StorageOnChangedLike | null {
    if (this.onChangedOpt !== undefined) {
      return this.onChangedOpt;
    }
    return defaultChromeOnChanged();
  }

  private async runLocalSerialized<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.localWriteTail;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.localWriteTail = promise;
    await previous;
    try {
      return await work();
    } finally {
      resolve();
    }
  }

  private async runSyncUpdateSerialized<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.syncUpdateTail;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.syncUpdateTail = promise;
    await previous;
    try {
      return await work();
    } finally {
      resolve();
    }
  }

  private async runSyncFlushSerialized<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.syncFlushTail;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.syncFlushTail = promise;
    await previous;
    try {
      return await work();
    } finally {
      resolve();
    }
  }

  private async runSessionSerialized<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.sessionWriteTail;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.sessionWriteTail = promise;
    await previous;
    try {
      return await work();
    } finally {
      resolve();
    }
  }

  dispose(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.boundStorageListener) {
      const onChanged = this.getOnChanged();
      onChanged?.removeListener(this.boundStorageListener);
      this.boundStorageListener = null;
    }
    this.subscribers.clear();
  }

  /** Moves on with every sync-section write and external sync change, so callers can cache values read from config. */
  get syncEpoch(): number {
    return this.syncMutationEpoch;
  }

  private getSyncKeyEpoch(key: SyncStorageKey): number {
    return this.syncKeyEpochs.get(key) ?? 0;
  }

  private bumpSyncEpoch(keys: Iterable<SyncStorageKey>): void {
    this.syncMutationEpoch += 1;
    for (const key of keys) {
      this.syncKeyEpochs.set(key, this.syncMutationEpoch);
    }
  }

  private async readSyncRaw(): Promise<{ raw: Record<string, unknown>; ok: boolean }> {
    const sync = this.getSyncArea();
    const keys = Object.values(SYNC_STORAGE_KEYS);
    if (!sync) {
      return { raw: {}, ok: false };
    }
    try {
      return { raw: await sync.get(keys), ok: true };
    } catch (error: unknown) {
      this.onSyncError?.(error, keys);
      return { raw: {}, ok: false };
    }
  }

  private async readLocalRaw(keys: readonly LocalStorageKey[]): Promise<Record<string, unknown>> {
    const local = this.getLocalArea();
    if (!local) {
      return {};
    }
    return await local.get([...keys]);
  }

  private captureSyncKeyEpochs(): Map<SyncStorageKey, number> {
    const epochs = new Map<SyncStorageKey, number>();
    for (const key of Object.values(SYNC_STORAGE_KEYS)) {
      epochs.set(key, this.getSyncKeyEpoch(key));
    }
    return epochs;
  }

  private hasInvalidatedSyncKey(readKeyEpochs: ReadonlyMap<SyncStorageKey, number>): boolean {
    for (const key of Object.values(SYNC_STORAGE_KEYS)) {
      if (this.pendingSyncWrites.has(key) || this.inFlightSyncWrites.has(key)) {
        continue;
      }
      const readKeyEpoch = readKeyEpochs.get(key) ?? 0;
      const mutatedDuringRead = this.getSyncKeyEpoch(key) > readKeyEpoch;
      if (mutatedDuringRead && this.syncCache[key] === undefined) {
        return true;
      }
    }
    return false;
  }

  private resolveSyncSectionAfterRead<K extends SyncStorageKey>(
    key: K,
    syncResult: { raw: Record<string, unknown>; ok: boolean },
    readKeyEpoch: number
  ): SyncSectionMap[K] {
    // Overlay precedence: pendingSyncWrites > inFlightSyncWrites > newer syncCache (if mutated during read) > fresh sync.get()
    const pending = this.pendingSyncWrites.get(key);
    if (pending !== undefined) {
      return structuredClone(pending as SyncSectionMap[K]);
    }
    const inFlight = this.inFlightSyncWrites.get(key);
    if (inFlight !== undefined) {
      return structuredClone(inFlight as SyncSectionMap[K]);
    }
    const mutatedDuringRead = this.getSyncKeyEpoch(key) > readKeyEpoch;
    if (mutatedDuringRead) {
      const cached = this.syncCache[key];
      if (cached !== undefined) {
        return structuredClone(cached as SyncSectionMap[K]);
      }
      // Key was invalidated (e.g. failed flush or external onChanged) while sync.get() was in flight;
      // never populate syncCache with a potentially stale snapshot.
      return serializeSyncByKey(key, syncResult.raw[key]);
    }
    const serialized = serializeSyncByKey(key, syncResult.raw[key]);
    if (syncResult.ok) {
      this.syncCache[key] = structuredClone(serialized) as never;
    }
    return serialized;
  }

  async loadConfig(): Promise<ExtensionConfig> {
    let readKeyEpochs = this.captureSyncKeyEpochs();
    let [syncResult, localRaw] = await Promise.all([this.readSyncRaw(), this.readLocalRaw(Object.values(LOCAL_STORAGE_KEYS))]);

    for (let retry = 0; retry < MAX_LOAD_SYNC_RETRIES && syncResult.ok && this.hasInvalidatedSyncKey(readKeyEpochs); retry += 1) {
      readKeyEpochs = this.captureSyncKeyEpochs();
      syncResult = await this.readSyncRaw();
    }

    const general = this.resolveSyncSectionAfterRead(
      SYNC_STORAGE_KEYS.general,
      syncResult,
      readKeyEpochs.get(SYNC_STORAGE_KEYS.general) ?? 0
    );
    const roles = this.resolveSyncSectionAfterRead(SYNC_STORAGE_KEYS.roles, syncResult, readKeyEpochs.get(SYNC_STORAGE_KEYS.roles) ?? 0);
    const safety = this.resolveSyncSectionAfterRead(SYNC_STORAGE_KEYS.safety, syncResult, readKeyEpochs.get(SYNC_STORAGE_KEYS.safety) ?? 0);
    const voice = this.resolveSyncSectionAfterRead(SYNC_STORAGE_KEYS.voice, syncResult, readKeyEpochs.get(SYNC_STORAGE_KEYS.voice) ?? 0);

    const secrets = normalizeLocalSecrets(localRaw[LOCAL_STORAGE_KEYS.secrets]);
    const consent = normalizeLocalConsent(localRaw[LOCAL_STORAGE_KEYS.consent]);
    const flags = normalizeLocalFlags(localRaw[LOCAL_STORAGE_KEYS.flags]);

    return {
      general,
      roles,
      safety,
      voice,
      secrets,
      consent,
      flags
    };
  }

  async loadPublicConfig(): Promise<PublicConfigSnapshot> {
    return toPublicConfigSnapshot(await this.loadConfig());
  }

  private async getCurrentSyncSection<K extends SyncStorageKey>(key: K): Promise<SyncSectionMap[K]> {
    for (let attempt = 0; attempt <= MAX_LOAD_SYNC_RETRIES; attempt += 1) {
      const pending = this.pendingSyncWrites.get(key);
      if (pending !== undefined) {
        return structuredClone(pending as SyncSectionMap[K]);
      }
      const inFlight = this.inFlightSyncWrites.get(key);
      if (inFlight !== undefined) {
        return structuredClone(inFlight as SyncSectionMap[K]);
      }
      const cached = this.syncCache[key];
      if (cached !== undefined) {
        return structuredClone(cached as SyncSectionMap[K]);
      }
      const sync = this.getSyncArea();
      if (!sync) {
        return serializeSyncByKey(key, undefined);
      }
      const readKeyEpoch = this.getSyncKeyEpoch(key);
      try {
        const raw = await sync.get(key);
        const pendingAfter = this.pendingSyncWrites.get(key);
        if (pendingAfter !== undefined) {
          return structuredClone(pendingAfter as SyncSectionMap[K]);
        }
        const inFlightAfter = this.inFlightSyncWrites.get(key);
        if (inFlightAfter !== undefined) {
          return structuredClone(inFlightAfter as SyncSectionMap[K]);
        }
        if (this.getSyncKeyEpoch(key) > readKeyEpoch) {
          const cachedAfter = this.syncCache[key];
          if (cachedAfter !== undefined) {
            return structuredClone(cachedAfter as SyncSectionMap[K]);
          }
          if (attempt < MAX_LOAD_SYNC_RETRIES) {
            continue;
          }
          return serializeSyncByKey(key, raw[key]);
        }
        const section = serializeSyncByKey(key, raw[key]);
        this.syncCache[key] = structuredClone(section) as never;
        return section;
      } catch (error: unknown) {
        this.onSyncError?.(error, [key]);
        return serializeSyncByKey(key, undefined);
      }
    }
    return serializeSyncByKey(key, undefined);
  }

  private scheduleSyncFlush(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runBackgroundDebounceFlush();
    }, this.debounceMs);
  }

  private async runBackgroundDebounceFlush(): Promise<void> {
    try {
      await this.flushSyncInternal(false);
    } catch {
      // Background debounce flush errors (e.g. a throwing onSyncError callback)
      // must never leak as unhandled rejections.
    }
  }

  private createSyncBatchHandle(): SyncBatchHandle {
    const { promise, resolve } = Promise.withResolvers<SyncBatchOutcome>();
    return {
      promise,
      resolve,
      observedByExplicitFlush: false,
      observedKeys: new Set<SyncStorageKey>()
    };
  }

  private ensurePendingSyncBatch(): SyncBatchHandle {
    if (this.pendingSyncBatch === null) {
      this.pendingSyncBatch = this.createSyncBatchHandle();
    }
    return this.pendingSyncBatch;
  }

  private takePendingSyncBatch(): SyncBatchHandle {
    const batch = this.pendingSyncBatch ?? this.createSyncBatchHandle();
    this.pendingSyncBatch = null;
    return batch;
  }

  private recordBatchOutcome(batch: SyncBatchHandle, outcome: SyncBatchOutcome): void {
    if (outcome.synced) {
      for (const key of outcome.keys) {
        this.unobservedFailedKeyErrors.delete(key);
      }
    } else if (!batch.observedByExplicitFlush) {
      for (const key of outcome.keys) {
        if (!batch.observedKeys.has(key)) {
          this.unobservedFailedKeyErrors.delete(key);
          this.unobservedFailedKeyErrors.set(key, outcome.error);
        }
      }
    }
    batch.resolve(outcome);
  }

  private applySyncSection<K extends SyncStorageKey>(key: K, value: SyncSectionMap[K]): SyncSectionMap[K] {
    if (!SYNC_KEY_SET.has(key)) {
      throw new Error(`Disallowed sync storage key: ${String(key)}`);
    }
    const sanitized = serializeSyncByKey(key, value);
    assertSyncItemWithinQuota(key, sanitized);
    this.syncCache[key] = structuredClone(sanitized) as never;
    this.pendingSyncWrites.set(key, structuredClone(sanitized));
    const batch = this.ensurePendingSyncBatch();
    batch.observedByExplicitFlush = false;
    batch.observedKeys.delete(key);
    this.bumpSyncEpoch([key]);
    this.scheduleSyncFlush();
    return sanitized;
  }

  async setSyncSection<K extends SyncStorageKey>(key: K, value: SyncSectionMap[K]): Promise<SyncSectionMap[K]> {
    return this.runSyncUpdateSerialized(async () => this.applySyncSection(key, value));
  }

  async setSyncSectionsAndFlush(sections: Partial<SyncSectionMap>): Promise<FlushSyncResult> {
    const staged = await this.runSyncUpdateSerialized(async () => {
      // Phase 1: Validate, sanitize, and quota-check ALL sections up front (all-or-nothing).
      const entries: Array<[SyncStorageKey, SyncSectionMap[SyncStorageKey]]> = [];
      for (const key of Object.keys(sections)) {
        if (!SYNC_KEY_SET.has(key)) {
          throw new Error(`Disallowed sync storage key: ${String(key)}`);
        }
        const syncKey = key as SyncStorageKey;
        const rawValue = sections[syncKey];
        if (rawValue === undefined) {
          continue;
        }
        const sanitized = serializeSyncByKey(syncKey, rawValue);
        assertSyncItemWithinQuota(syncKey, sanitized);
        entries.push([syncKey, sanitized]);
      }

      if (entries.length === 0) {
        return null;
      }

      // Phase 2: Stage ALL validated sections synchronously in the same microtask turn and capture
      // that exact SyncBatchHandle before yielding (zero split-batch window, zero B1-failure poisoning).
      const stagedKeys: SyncStorageKey[] = [];
      for (const [syncKey, sanitized] of entries) {
        this.syncCache[syncKey] = structuredClone(sanitized) as never;
        this.pendingSyncWrites.set(syncKey, structuredClone(sanitized));
        stagedKeys.push(syncKey);
      }

      const batchHandle = this.ensurePendingSyncBatch();
      for (const syncKey of stagedKeys) {
        batchHandle.observedKeys.add(syncKey);
      }
      this.bumpSyncEpoch(stagedKeys);
      this.scheduleSyncFlush();

      return { batchHandle, stagedKeys };
    });

    if (staged === null) {
      return { flushedKeys: [], synced: true };
    }

    const { batchHandle, stagedKeys } = staged;

    await this.runSyncFlushSerialized(async () => {
      if (this.pendingSyncBatch === batchHandle) {
        await this.drainSinglePendingSyncBatch();
      }
    });

    const outcome = await batchHandle.promise;
    if (!outcome.synced) {
      return {
        flushedKeys: [],
        synced: false,
        ...(outcome.error !== undefined ? { error: outcome.error } : {})
      };
    }

    return {
      flushedKeys: [...stagedKeys],
      synced: true
    };
  }

  async updateGeneral(patch: Partial<SyncGeneralConfig>): Promise<SyncGeneralConfig> {
    return this.runSyncUpdateSerialized(async () => {
      const current = await this.getCurrentSyncSection(SYNC_STORAGE_KEYS.general);
      return this.applySyncSection(SYNC_STORAGE_KEYS.general, { ...current, ...patch });
    });
  }

  async updateRoles(patch: Partial<SyncRolesConfig>): Promise<SyncRolesConfig> {
    return this.runSyncUpdateSerialized(async () => {
      const current = await this.getCurrentSyncSection(SYNC_STORAGE_KEYS.roles);
      return this.applySyncSection(SYNC_STORAGE_KEYS.roles, { ...current, ...patch });
    });
  }

  async updateSafety(patch: Partial<SyncSafetyConfig>): Promise<SyncSafetyConfig> {
    if (patch.siteRules !== undefined && Object.keys(readSiteRules(patch.siteRules)).length > MAX_SITE_RULES) {
      throw new Error(`At most ${MAX_SITE_RULES} site rules can be saved.`);
    }
    return this.runSyncUpdateSerialized(async () => {
      const current = await this.getCurrentSyncSection(SYNC_STORAGE_KEYS.safety);
      return this.applySyncSection(SYNC_STORAGE_KEYS.safety, { ...current, ...patch });
    });
  }

  async updateVoice(patch: Partial<SyncVoiceConfig>): Promise<SyncVoiceConfig> {
    return this.runSyncUpdateSerialized(async () => {
      const current = await this.getCurrentSyncSection(SYNC_STORAGE_KEYS.voice);
      return this.applySyncSection(SYNC_STORAGE_KEYS.voice, { ...current, ...patch });
    });
  }

  private async drainSinglePendingSyncBatch(trackedBatches?: Set<SyncBatchHandle>): Promise<boolean> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (this.pendingSyncWrites.size === 0) {
      return false;
    }

    const currentBatch = this.takePendingSyncBatch();
    trackedBatches?.add(currentBatch);

    const batch: Record<string, unknown> = {};
    const batchKeys: SyncStorageKey[] = [];
    try {
      for (const [key, val] of this.pendingSyncWrites.entries()) {
        if (!SYNC_KEY_SET.has(key)) {
          continue;
        }
        const sanitized = serializeSyncByKey(key, val);
        assertSyncItemWithinQuota(key, sanitized);
        batch[key] = sanitized;
        batchKeys.push(key);
      }
    } catch (error: unknown) {
      const keys = [...this.pendingSyncWrites.keys()].filter(k => SYNC_KEY_SET.has(k));
      this.recordBatchOutcome(currentBatch, { keys, synced: false, error });
      throw error;
    }

    if (batchKeys.length === 0) {
      this.pendingSyncWrites.clear();
      this.recordBatchOutcome(currentBatch, { keys: [], synced: true });
      return false;
    }

    const sync = this.getSyncArea();
    if (!sync) {
      this.pendingSyncWrites.clear();
      for (const key of batchKeys) {
        delete this.syncCache[key];
      }
      this.bumpSyncEpoch(batchKeys);
      const error = new Error('chrome.storage.sync is unavailable.');
      this.recordBatchOutcome(currentBatch, { keys: batchKeys, synced: false, error });
      this.onSyncError?.(error, batchKeys);
      return false;
    }

    // Move pending writes into inFlightSyncWrites synchronously BEFORE clearing pendingSyncWrites
    // and awaiting sync.set so concurrent reads always see the latest in-flight state and mid-flush
    // writes are drained in the next iteration of this serialized flush loop.
    this.inFlightSyncBatch = currentBatch;
    for (const key of batchKeys) {
      this.inFlightSyncWrites.set(key, structuredClone(batch[key] as SyncSectionMap[SyncStorageKey]));
    }
    this.pendingSyncWrites.clear();

    let setError: unknown;
    let failed = false;
    try {
      await sync.set(batch);
    } catch (error: unknown) {
      failed = true;
      setError = error;
      for (const key of batchKeys) {
        if (!this.pendingSyncWrites.has(key)) {
          delete this.syncCache[key];
        }
      }
    } finally {
      for (const key of batchKeys) {
        this.inFlightSyncWrites.delete(key);
      }
      if (this.inFlightSyncBatch === currentBatch) {
        this.inFlightSyncBatch = null;
      }
      this.bumpSyncEpoch(batchKeys);
    }

    if (failed) {
      this.recordBatchOutcome(currentBatch, { keys: batchKeys, synced: false, error: setError });
      this.onSyncError?.(setError, batchKeys);
      return false;
    }

    this.recordBatchOutcome(currentBatch, { keys: batchKeys, synced: true });
    return true;
  }

  private async flushSyncInternal(explicit: boolean): Promise<FlushSyncResult> {
    const unobservedOutcomes: SyncBatchOutcome[] = [];
    if (explicit && this.unobservedFailedKeyErrors.size > 0) {
      for (const [key, error] of this.unobservedFailedKeyErrors.entries()) {
        unobservedOutcomes.push({ keys: [key], synced: false, error });
      }
      this.unobservedFailedKeyErrors.clear();
    }

    if (
      this.pendingSyncWrites.size === 0
      && this.inFlightSyncWrites.size === 0
      && this.pendingSyncBatch === null
      && this.inFlightSyncBatch === null
    ) {
      if (this.debounceTimer !== null) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
      if (unobservedOutcomes.length > 0) {
        return combineBatchOutcomes(unobservedOutcomes);
      }
      return { flushedKeys: [], synced: true };
    }

    // Capture any in-flight and/or pending batches BEFORE waiting on the serialized flush queue
    // so concurrent callers still observe exact outcomes even if an earlier drain loop flushes their batch.
    const trackedBatches = new Set<SyncBatchHandle>();
    if (this.inFlightSyncBatch !== null) {
      if (explicit) {
        this.inFlightSyncBatch.observedByExplicitFlush = true;
      }
      trackedBatches.add(this.inFlightSyncBatch);
    }
    if (this.pendingSyncBatch !== null) {
      if (explicit) {
        this.pendingSyncBatch.observedByExplicitFlush = true;
        for (const key of this.pendingSyncWrites.keys()) {
          this.pendingSyncBatch.observedKeys.add(key);
        }
      }
      trackedBatches.add(this.pendingSyncBatch);
    }

    return this.runSyncFlushSerialized(async () => {
      while (await this.drainSinglePendingSyncBatch(trackedBatches)) {
        // Continue draining any writes staged while the previous batch was in flight.
      }

      const outcomes: SyncBatchOutcome[] = [...unobservedOutcomes];
      for (const handle of trackedBatches) {
        outcomes.push(await handle.promise);
      }
      return combineBatchOutcomes(outcomes);
    });
  }

  async flushSync(): Promise<FlushSyncResult> {
    return this.flushSyncInternal(true);
  }

  // --- chrome.storage.local (NEVER touches chrome.storage.sync) ---

  async getSecrets(): Promise<LocalSecretsMap> {
    const raw = await this.readLocalRaw([LOCAL_STORAGE_KEYS.secrets]);
    return normalizeLocalSecrets(raw[LOCAL_STORAGE_KEYS.secrets]);
  }

  async setProviderSecret(providerId: ProviderId, secret: ProviderSecrets): Promise<LocalSecretsMap> {
    return this.runLocalSerialized(async () => {
      const current = await this.getSecrets();
      const merged: LocalSecretsMap = {
        ...current,
        [providerId]: {
          ...current[providerId],
          ...secret
        }
      };
      const normalized = normalizeLocalSecrets(merged);
      const local = this.getLocalArea();
      await local?.set({ [LOCAL_STORAGE_KEYS.secrets]: normalized });
      return normalized;
    });
  }

  async deleteProviderSecret(providerId: ProviderId): Promise<LocalSecretsMap> {
    return this.runLocalSerialized(async () => {
      const current = await this.getSecrets();
      const next: LocalSecretsMap = { ...current };
      delete next[providerId];
      const normalized = normalizeLocalSecrets(next);
      const local = this.getLocalArea();
      await local?.set({ [LOCAL_STORAGE_KEYS.secrets]: normalized });
      return normalized;
    });
  }

  async setAllSecrets(secrets: LocalSecretsMap): Promise<LocalSecretsMap> {
    return this.runLocalSerialized(async () => {
      const normalized = normalizeLocalSecrets(secrets);
      const local = this.getLocalArea();
      await local?.set({ [LOCAL_STORAGE_KEYS.secrets]: normalized });
      return normalized;
    });
  }

  async clearSecrets(): Promise<void> {
    await this.runLocalSerialized(async () => {
      const local = this.getLocalArea();
      await local?.remove(LOCAL_STORAGE_KEYS.secrets);
    });
  }

  async getConsent(): Promise<LocalConsentState> {
    const raw = await this.readLocalRaw([LOCAL_STORAGE_KEYS.consent]);
    return normalizeLocalConsent(raw[LOCAL_STORAGE_KEYS.consent]);
  }

  async setProviderConsent(
    providerId: ProviderId,
    status: 'allowed' | 'declined',
    timestamp = new Date(this.now()).toISOString()
  ): Promise<LocalConsentState> {
    return this.runLocalSerialized(async () => {
      const current = await this.getConsent();
      const next: LocalConsentState = {
        providers: {
          ...current.providers,
          [providerId]: { status, timestamp }
        },
        voice: { ...current.voice }
      };
      const normalized = normalizeLocalConsent(next);
      const local = this.getLocalArea();
      await local?.set({ [LOCAL_STORAGE_KEYS.consent]: normalized });
      return normalized;
    });
  }

  async setVoiceConsent(endpoint: VoiceProviderId, grantedAt = new Date(this.now()).toISOString()): Promise<LocalConsentState> {
    return this.runLocalSerialized(async () => {
      const current = await this.getConsent();
      const next: LocalConsentState = {
        providers: { ...current.providers },
        voice: {
          ...current.voice,
          [endpoint]: grantedAt
        }
      };
      const normalized = normalizeLocalConsent(next);
      const local = this.getLocalArea();
      await local?.set({ [LOCAL_STORAGE_KEYS.consent]: normalized });
      return normalized;
    });
  }

  async setAllConsent(consent: LocalConsentState): Promise<LocalConsentState> {
    return this.runLocalSerialized(async () => {
      const normalized = normalizeLocalConsent(consent);
      const local = this.getLocalArea();
      await local?.set({ [LOCAL_STORAGE_KEYS.consent]: normalized });
      return normalized;
    });
  }

  async getFlags(): Promise<LocalFlagsState> {
    const raw = await this.readLocalRaw([LOCAL_STORAGE_KEYS.flags]);
    return normalizeLocalFlags(raw[LOCAL_STORAGE_KEYS.flags]);
  }

  async updateFlags(patch: Partial<LocalFlagsState>): Promise<LocalFlagsState> {
    return this.runLocalSerialized(async () => {
      const current = await this.getFlags();
      const normalized = normalizeLocalFlags({ ...current, ...patch });
      const local = this.getLocalArea();
      await local?.set({ [LOCAL_STORAGE_KEYS.flags]: normalized });
      return normalized;
    });
  }

  async setAllFlags(flags: LocalFlagsState): Promise<LocalFlagsState> {
    return this.runLocalSerialized(async () => {
      const normalized = normalizeLocalFlags(flags);
      const local = this.getLocalArea();
      await local?.set({ [LOCAL_STORAGE_KEYS.flags]: normalized });
      return normalized;
    });
  }

  // --- chrome.storage.session (ephemeral with in-memory fallback) ---

  private async readSessionValue<T>(key: SessionStorageKey): Promise<T | undefined> {
    const session = this.getSessionArea();
    if (session) {
      try {
        const res = await session.get(key);
        return res[key] as T | undefined;
      } catch {
        // Fallback to in-memory map when session storage is unavailable.
      }
    }
    const fallback = this.fallbackSession.get(key);
    return fallback === undefined ? undefined : (structuredClone(fallback) as T);
  }

  private async writeSessionValue(key: SessionStorageKey, value: unknown): Promise<void> {
    const session = this.getSessionArea();
    if (session) {
      try {
        if (value === undefined || value === null) {
          await session.remove(key);
        } else {
          await session.set({ [key]: value });
        }
        return;
      } catch {
        // Fallback to in-memory map when session storage is unavailable.
      }
    }
    if (value === undefined || value === null) {
      this.fallbackSession.delete(key);
    } else {
      this.fallbackSession.set(key, structuredClone(value));
    }
  }

  async getCachedModelCatalog<T = unknown>(providerId: string, baseUrl: string, apiKey = ''): Promise<T[] | null> {
    const cacheKey = await computeModelCatalogCacheKey(providerId, baseUrl, apiKey, this.subtle);
    const map = await this.readSessionValue<Record<string, ModelCatalogCacheEntry<T>>>(SESSION_STORAGE_KEYS.modelCatalogCache);
    if (!isRecord(map) || !Object.hasOwn(map, cacheKey)) {
      return null;
    }
    const entry = map[cacheKey];
    if (!entry || typeof entry.fetchedAt !== 'number' || !Array.isArray(entry.models)) {
      return null;
    }
    if (this.now() - entry.fetchedAt >= MODEL_CATALOG_TTL_MS) {
      return null;
    }
    return entry.models;
  }

  async setCachedModelCatalog<T = unknown>(providerId: string, baseUrl: string, apiKey: string, models: T[]): Promise<string> {
    return this.runSessionSerialized(async () => {
      const cacheKey = await computeModelCatalogCacheKey(providerId, baseUrl, apiKey, this.subtle);
      const nowMs = this.now();
      const existing = await this.readSessionValue<Record<string, ModelCatalogCacheEntry<unknown>>>(SESSION_STORAGE_KEYS.modelCatalogCache);
      const entries: Array<[string, ModelCatalogCacheEntry<unknown>]> = [];
      if (isRecord(existing)) {
        for (const [k, v] of Object.entries(existing)) {
          if (k === cacheKey) {
            continue;
          }
          if (v && typeof v.fetchedAt === 'number' && nowMs - v.fetchedAt < MODEL_CATALOG_TTL_MS) {
            entries.push([k, v]);
          }
        }
      }
      entries.push([cacheKey, { providerId, fetchedAt: nowMs, models }]);
      entries.sort((a, b) => a[1].fetchedAt - b[1].fetchedAt);
      while (entries.length > MAX_MODEL_CATALOG_ENTRIES) {
        entries.shift();
      }
      const nextMap: Record<string, ModelCatalogCacheEntry<unknown>> = {};
      for (const [k, v] of entries) {
        nextMap[k] = v;
      }
      await this.writeSessionValue(SESSION_STORAGE_KEYS.modelCatalogCache, nextMap);
      return cacheKey;
    });
  }

  async clearModelCatalogCache(providerId?: string): Promise<void> {
    await this.runSessionSerialized(async () => {
      if (!providerId) {
        await this.writeSessionValue(SESSION_STORAGE_KEYS.modelCatalogCache, null);
        return;
      }
      const existing = await this.readSessionValue<Record<string, ModelCatalogCacheEntry<unknown>>>(SESSION_STORAGE_KEYS.modelCatalogCache);
      if (!isRecord(existing)) {
        return;
      }
      const nextMap: Record<string, ModelCatalogCacheEntry<unknown>> = {};
      for (const [k, v] of Object.entries(existing)) {
        if (v && v.providerId !== providerId) {
          nextMap[k] = v;
        }
      }
      await this.writeSessionValue(SESSION_STORAGE_KEYS.modelCatalogCache, nextMap);
    });
  }

  async getPendingConfirmations(): Promise<Record<string, PendingConfirmationState>> {
    const raw = await this.readSessionValue<Record<string, PendingConfirmationState>>(SESSION_STORAGE_KEYS.pendingConfirmations);
    return isRecord(raw) ? { ...raw } : {};
  }

  async upsertPendingConfirmation(confirmation: PendingConfirmationState): Promise<void> {
    await this.runSessionSerialized(async () => {
      const existing = await this.getPendingConfirmations();
      existing[confirmation.requestId] = confirmation;
      await this.writeSessionValue(SESSION_STORAGE_KEYS.pendingConfirmations, existing);
    });
  }

  async removePendingConfirmation(requestId: string): Promise<void> {
    await this.runSessionSerialized(async () => {
      const existing = await this.getPendingConfirmations();
      if (!Object.hasOwn(existing, requestId)) {
        return;
      }
      delete existing[requestId];
      await this.writeSessionValue(SESSION_STORAGE_KEYS.pendingConfirmations, existing);
    });
  }

  async clearPendingConfirmations(): Promise<void> {
    await this.runSessionSerialized(async () => {
      await this.writeSessionValue(SESSION_STORAGE_KEYS.pendingConfirmations, null);
    });
  }

  async getActiveVoiceSession(): Promise<ActiveVoiceSessionState | null> {
    const raw = await this.readSessionValue<ActiveVoiceSessionState>(SESSION_STORAGE_KEYS.activeVoiceSession);
    return isRecord(raw) ? raw : null;
  }

  async setActiveVoiceSession(session: ActiveVoiceSessionState | null): Promise<void> {
    await this.runSessionSerialized(async () => {
      await this.writeSessionValue(SESSION_STORAGE_KEYS.activeVoiceSession, session);
    });
  }

  // --- Cross-context subscription ---

  handleExternalStorageChange(changes: Record<string, StorageChangeLike>, areaName: string): void {
    if (areaName !== 'sync' && areaName !== 'local' && areaName !== 'session') {
      return;
    }
    const allowedSet = areaName === 'sync' ? SYNC_KEY_SET : areaName === 'local' ? LOCAL_KEY_SET : SESSION_KEY_SET;
    const relevantKeys = Object.keys(changes).filter(k => allowedSet.has(k));
    if (relevantKeys.length === 0) {
      return;
    }
    if (areaName === 'sync') {
      const changedSyncKeys = relevantKeys as SyncStorageKey[];
      for (const key of changedSyncKeys) {
        delete this.syncCache[key];
      }
      this.bumpSyncEpoch(changedSyncKeys);
    }
    const filteredChanges: Record<string, StorageChangeLike> = {};
    for (const key of relevantKeys) {
      const ch = changes[key];
      if (ch !== undefined) {
        filteredChanges[key] = ch;
      }
    }
    const event: ConfigChangeEvent = {
      areaName,
      keys: relevantKeys,
      changes: filteredChanges
    };
    for (const sub of this.subscribers) {
      sub(event);
    }
  }

  subscribe(listener: (event: ConfigChangeEvent) => void): () => void {
    this.subscribers.add(listener);
    if (this.subscribers.size === 1 && !this.boundStorageListener) {
      const onChanged = this.getOnChanged();
      if (onChanged) {
        this.boundStorageListener = (changes, areaName) => {
          this.handleExternalStorageChange(changes, areaName);
        };
        onChanged.addListener(this.boundStorageListener);
      }
    }

    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      this.subscribers.delete(listener);
      if (this.subscribers.size === 0 && this.boundStorageListener) {
        const onChanged = this.getOnChanged();
        onChanged?.removeListener(this.boundStorageListener);
        this.boundStorageListener = null;
      }
    };
  }
}

export async function loadConfig(options?: ConfigStoreOptions): Promise<ExtensionConfig> {
  const store = new ConfigStore(options);
  try {
    return await store.loadConfig();
  } finally {
    store.dispose();
  }
}

export async function loadPublicConfig(options?: ConfigStoreOptions): Promise<PublicConfigSnapshot> {
  const store = new ConfigStore(options);
  try {
    return await store.loadPublicConfig();
  } finally {
    store.dispose();
  }
}

export async function loadLocalSecrets(options?: ConfigStoreOptions): Promise<LocalSecretsMap> {
  const store = new ConfigStore(options);
  try {
    return await store.getSecrets();
  } finally {
    store.dispose();
  }
}

export async function loadLocalFlags(options?: ConfigStoreOptions): Promise<LocalFlagsState> {
  const store = new ConfigStore(options);
  try {
    return await store.getFlags();
  } finally {
    store.dispose();
  }
}
