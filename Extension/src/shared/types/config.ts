// Extension configuration, storage key constants, safe 1.6.x defaults, and session state contracts.

import type { ConfirmationAction, ConfirmationKind } from './agent';
import type { FavoriteModel, ModelInfo, ModelRole, ModelSelection, ProviderId } from './providers';
import type { ProviderConsentRecord } from './safety';
import type { VoiceProviderId, VoiceSettings } from './voice';

export type { ModelRole };

export const SUPPORTED_LOCALES = ['en', 'zh-CN', 'zh-TW'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export type LocalePreference = 'auto' | SupportedLocale;

export type ThemePreference = 'system' | 'light' | 'dark';
export type ForumRequestPace = 'gentle' | 'balanced' | 'fast';

export const SYNC_STORAGE_KEYS = Object.freeze({
  general: 'wk_sync_general',
  roles: 'wk_sync_roles',
  safety: 'wk_sync_safety',
  voice: 'wk_sync_voice'
} as const);

export type SyncStorageKey = (typeof SYNC_STORAGE_KEYS)[keyof typeof SYNC_STORAGE_KEYS];

export const LOCAL_STORAGE_KEYS = Object.freeze({
  secrets: 'wk_local_secrets',
  consent: 'wk_local_consent',
  flags: 'wk_local_flags'
} as const);

export type LocalStorageKey = (typeof LOCAL_STORAGE_KEYS)[keyof typeof LOCAL_STORAGE_KEYS];

export const SESSION_STORAGE_KEYS = Object.freeze({
  modelCatalogCache: 'modelCatalogCache',
  pendingConfirmations: 'pendingConfirmations',
  activeVoiceSession: 'activeVoiceSession'
} as const);

export type SessionStorageKey = (typeof SESSION_STORAGE_KEYS)[keyof typeof SESSION_STORAGE_KEYS];

export interface SyncGeneralConfig {
  locale: LocalePreference;
  theme: ThemePreference;
  developerMode: boolean;
  termsVersionAccepted: number;
  readingLanguage: string;
  systemPrompt: string;
  agentGoldEdge: boolean;
}

/** Optional instructions the user wrote for one model role; a missing or empty role adds nothing. */
export type RoleInstructions = Partial<Record<ModelRole, string>>;

export interface SyncRolesConfig {
  agent: ModelSelection | null;
  summary: ModelSelection;
  scripts: ModelSelection | null;
  favorites: FavoriteModel[];
  customModels: Partial<Record<ProviderId, string[]>>;
  /** Left out when no role has any. */
  instructions?: RoleInstructions;
}

/** Ask: changes (the 'write' action class) ask first. Auto: the agent acts on its own. */
export type AgentMode = 'ask' | 'auto';

/** Per-site rule, keyed by registrable domain. Allow: changes on the site go ahead. Ask: they ask first. Block: no access. */
export type SiteRule = 'allow' | 'ask' | 'block';

/**
 * Most site rules kept. 30 rules of registrable domains up to about 38 characters fit the 2048-byte safety sync item
 * next to the other safety settings; a save that still does not fit fails with the visible "not saved" error.
 */
export const MAX_SITE_RULES = 30;

export interface SyncSafetyConfig {
  agentMode: AgentMode;
  siteRules: Record<string, SiteRule>;
  agentSaveScriptsWithoutAsking: boolean;
  agentShareCookieValues: boolean;
  agentPageToolsEnabled: boolean;
  browserScriptsEnabled: boolean;
  browserScriptsAIEnabled: boolean;
  checkScriptUpdatesEnabled: boolean;
  forumRateLimitingEnabled: boolean;
  forumRequestPace: ForumRequestPace;
  watchAutoRefreshSummaries: boolean;
  saveFailedTasksForFeedback: boolean;
  browserAgentMaxSteps: number;
  browserAgentTruncationLimit: number;
  agentMaxTopicReads: number;
  agentReadLimit: number;
  forumContextLimit: number;
  summaryBatchLimit: number;
}

export type SyncVoiceConfig = VoiceSettings;

export interface ProviderSecrets {
  apiKey?: string;
  baseUrl?: string;
  vertexProject?: string;
  vertexRegion?: string;
}

export type LocalSecretsMap = Partial<Record<ProviderId, ProviderSecrets>>;

export interface LocalConsentState {
  providers: Partial<Record<ProviderId, ProviderConsentRecord>>;
  voice: Partial<Record<VoiceProviderId, string>>;
}

export interface LocalFlagsState {
  allSitesGranted: boolean;
  onboardingCompleted: boolean;
  voiceEnabled: boolean;
  didMigrateConfirmBeforeWritesDefault: boolean;
  sentMessageCount: number;
}

export interface ExtensionConfig {
  general: SyncGeneralConfig;
  roles: SyncRolesConfig;
  safety: SyncSafetyConfig;
  voice: SyncVoiceConfig;
  secrets: LocalSecretsMap;
  consent: LocalConsentState;
  flags: LocalFlagsState;
}

export interface PublicProviderStatus {
  hasApiKey: boolean;
  baseUrl?: string;
  vertexProject?: string;
  vertexRegion?: string;
}

export interface PublicConfigSnapshot {
  general: SyncGeneralConfig;
  roles: SyncRolesConfig;
  safety: SyncSafetyConfig;
  voice: SyncVoiceConfig;
  consent: LocalConsentState;
  flags: LocalFlagsState;
  providers: Partial<Record<ProviderId, PublicProviderStatus>>;
}

export interface ModelCatalogCacheEntry<T = ModelInfo> {
  providerId: string;
  fetchedAt: number;
  models: T[];
}

export interface PendingConfirmationState {
  requestId: string;
  taskId: string;
  taskIds?: string[];
  toolName: string;
  title: string;
  detail: string;
  createdAt: string;
  entryType?: 'confirmation' | 'consent';
  kind?: ConfirmationKind;
  pageUrl?: string;
  targetUrl?: string;
  argumentsPreview?: string;
  action?: ConfirmationAction;
  providerId?: ProviderId;
  baseUrl?: string;
  role?: ModelRole;
  reason?: string;
  queueOrder?: number;
  displayed?: boolean;
}

export interface ActiveVoiceSessionState {
  sessionId: string;
  provider: VoiceProviderId;
  startedAt: string;
  tabId?: number;
  state: string;
}

export const CONFIG_LIMIT_RANGES = Object.freeze({
  steps: Object.freeze([1, 200] as const),
  truncation: Object.freeze([500, 500_000] as const),
  topicReads: Object.freeze([1, 30] as const),
  readLimit: Object.freeze([10_000, 200_000] as const),
  forumContext: Object.freeze([10_000, 200_000] as const),
  summaryBatch: Object.freeze([20_000, 1_000_000] as const),
  voiceIdleTimeout: Object.freeze([15, 600] as const)
});

export const DEFAULT_SYNC_GENERAL_CONFIG: Readonly<SyncGeneralConfig> = Object.freeze({
  locale: 'auto',
  theme: 'system',
  developerMode: false,
  termsVersionAccepted: 0,
  readingLanguage: '',
  systemPrompt: '',
  agentGoldEdge: true
});

export const DEFAULT_SYNC_ROLES_CONFIG: Readonly<SyncRolesConfig> = Object.freeze({
  agent: null,
  summary: Object.freeze({ providerId: 'openrouter', modelId: 'moonshotai/kimi-k3.2-flash' }),
  scripts: null,
  favorites: Object.freeze([]) as unknown as FavoriteModel[],
  customModels: Object.freeze({}) as Partial<Record<ProviderId, string[]>>
});

export const DEFAULT_SYNC_SAFETY_CONFIG: Readonly<SyncSafetyConfig> = Object.freeze({
  agentMode: 'ask',
  siteRules: Object.freeze({}) as Record<string, SiteRule>,
  agentSaveScriptsWithoutAsking: false,
  agentShareCookieValues: false,
  agentPageToolsEnabled: true,
  browserScriptsEnabled: true,
  browserScriptsAIEnabled: true,
  checkScriptUpdatesEnabled: true,
  forumRateLimitingEnabled: true,
  forumRequestPace: 'balanced',
  watchAutoRefreshSummaries: true,
  saveFailedTasksForFeedback: false,
  browserAgentMaxSteps: 30,
  browserAgentTruncationLimit: 20_000,
  agentMaxTopicReads: 8,
  agentReadLimit: 30_000,
  forumContextLimit: 30_000,
  summaryBatchLimit: 55_000
});

export const DEFAULT_SYNC_VOICE_CONFIG: Readonly<SyncVoiceConfig> = Object.freeze({
  provider: 'aistudio',
  voiceName: 'Sulafat',
  answerLength: 'normal',
  eyesFree: 'auto',
  ttsEngine: 'automatic',
  ttsVoice: 'Kore',
  idleTimeoutSeconds: 20,
  sessionLimitMinutes: 15,
  dailyLimitMinutes: 30,
  groundsOnScreenReference: true,
  groundsOnDwell: true
});

export const DEFAULT_LOCAL_CONSENT_STATE: Readonly<LocalConsentState> = Object.freeze({
  providers: Object.freeze({}) as Partial<Record<ProviderId, ProviderConsentRecord>>,
  voice: Object.freeze({}) as Partial<Record<VoiceProviderId, string>>
});

export const DEFAULT_LOCAL_FLAGS_STATE: Readonly<LocalFlagsState> = Object.freeze({
  allSitesGranted: false,
  onboardingCompleted: false,
  voiceEnabled: false,
  didMigrateConfirmBeforeWritesDefault: true,
  sentMessageCount: 0
});
