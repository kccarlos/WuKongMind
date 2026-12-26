// IndexedDB-resumable TaskService with throttled/durable serialized async/await persistence,
// memory-only runtimePayloads (never storing API keys in IDB), enqueue-time TaskLimitsSnapshot,
// real-time broadcast streaming, Interactive Confirmation Gate + Cross-Provider FIFO AIConsentGate,
// SW restart recovery, History & Saved Answers auto-save (max 50 answers, max 30 sources),
// and replayable Developer Mode task export.
// Layer: background (zero DOM globals, zero .then() chains).

import type { ConsentPromptDecision, ConsentPromptHandler } from '@/services/ai/consent-gate';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import type { BuildTaskExportOptions, TaskExportAppInfo, TaskExportArtifact, TaskExportTraceInput } from '@/services/export/task-export';
import { buildTaskExport, TaskExportError } from '@/services/export/task-export';
import type { SiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import {
  countExpiredConversations,
  pruneConversations,
  putConversationKeepingFlag,
  setConversationKept
} from '@/services/storage/conversation-retention';
import { getDefaultDatabase, type WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { evaluateProviderConsent } from '@/shared/safety/ai-consent';
import { createConfirmAuditEntry, redactAuditText, redactUrlQuerySecrets } from '@/shared/safety/audit';
import type { KnownCookie } from '@/shared/tools/untrusted-content';
import type {
  AgentImage,
  AgentRunOrigin,
  AgentRunSummary,
  AuditLogEntry,
  BroadcastEvent,
  ConfirmationAction,
  ConfirmationKind,
  ConfirmationRequest,
  ConsentRequest,
  ConversationRecord,
  ExtensionConfig,
  ModelRole,
  PageContext,
  PageStateSnapshot,
  PendingConfirmationState,
  ProviderId,
  SavedAnswerRecord,
  StoredTaskRecord,
  TaskLimitsSnapshot
} from '@/shared/types';
import { PROVIDER_DEFAULTS } from '@/shared/types';
import { YOUR_STEP_KINDS } from '@/shared/types/agent';
import type { ForumPromptContext, PageContextScriptSummary } from './agent-loop';
import { AGENT_LOOP_LIMITS, redactMessagesForPersistence, runAgentLoop, shouldAutoSaveAnswer } from './agent-loop';
import type { AlarmsApiLike, JobRunHelpers, TransitionOptions } from './job-queue';
import { JobQueue } from './job-queue';
import { broadcast as defaultBroadcast } from './message-router';
import type { TaskContentSource } from './task-content-sources';
import { closeRunTabs, groupRunTab, runGroupTitle } from './run-tabs';
import { hideAgentCursor, setGoldEdge } from './tools/page-bridge-client';
import type { ToolConfirmationInput, ToolRegistry } from './tool-registry';

export const PERSIST_THROTTLE_MS = 1_000;
export const MAX_SAVED_ANSWERS = 50;
export const MAX_STORED_TASKS = 100;

export type TaskServiceErrorCode =
  | 'CONVERSATION_BUSY'
  | 'MODEL_NOT_CONFIGURED'
  | 'TASK_NOT_FOUND'
  | 'CONFIRMATION_NOT_FOUND'
  | 'CONSENT_NOT_FOUND'
  | 'INVALID_STATE';

export class TaskServiceError extends Error {
  readonly code: TaskServiceErrorCode;

  constructor(code: TaskServiceErrorCode, message: string) {
    super(message);
    this.name = 'TaskServiceError';
    this.code = code;
  }
}

export interface StartTaskInput {
  readonly prompt: string;
  readonly conversationId?: string;
  readonly clientRequestId?: string;
  readonly tabId?: number;
  readonly origin?: AgentRunOrigin;
  readonly pageContext?: PageContext;
  readonly forumPromptContext?: ForumPromptContext;
  readonly siteReadingStateLines?: readonly string[];
  readonly matchingScripts?: readonly PageContextScriptSummary[];
  readonly hasSiteNotes?: boolean;
  readonly pageToolsSummary?: { readonly siteCount: number; readonly scriptCount: number };
  readonly voiceContextLines?: readonly string[];
  readonly attachedContextBlock?: string;
  readonly attachedContentSources?: readonly TaskContentSource[];
  readonly repairTarget?: { readonly scriptId: string; readonly scriptName: string } | null;
  readonly providerId?: ProviderId;
  readonly modelId?: string;
  readonly supportsImageInput?: boolean;
  readonly capturePageSnapshot?: () => Promise<PageStateSnapshot | null>;
  readonly captureScreenshot?: () => Promise<AgentImage | null>;
}

interface TaskRuntimePayload {
  pageContext?: PageContext;
  forumPromptContext?: ForumPromptContext;
  siteReadingStateLines?: readonly string[];
  matchingScripts?: readonly PageContextScriptSummary[];
  hasSiteNotes?: boolean;
  pageToolsSummary?: { readonly siteCount: number; readonly scriptCount: number };
  voiceContextLines?: readonly string[];
  attachedContextBlock?: string;
  attachedContentSources?: readonly TaskContentSource[];
  repairTarget?: { readonly scriptId: string; readonly scriptName: string } | null;
  providerId?: ProviderId;
  modelId?: string;
  supportsImageInput?: boolean;
  capturePageSnapshot?: () => Promise<PageStateSnapshot | null>;
  captureScreenshot?: () => Promise<AgentImage | null>;
}

export interface TaskServiceOptions {
  readonly db?: WukongDatabase;
  readonly configStore?: ConfigStore;
  readonly workspace?: WorkspaceStore;
  readonly providers: ProviderRegistry;
  readonly sites: SiteRegistry;
  readonly toolRegistry: ToolRegistry;
  readonly broadcast?: (event: BroadcastEvent) => Promise<void>;
  readonly alarmsApi?: AlarmsApiLike;
  readonly collectKnownCookies?: (hosts: readonly string[]) => Promise<readonly KnownCookie[]>;
  readonly resolvePageContext?: (tabId?: number) => Promise<PageContext>;
  /** Whether Chrome's user scripts are on; when it says no, `run_js` is not offered to the model. */
  readonly checkUserScripts?: () => Promise<boolean>;
  readonly concurrency?: number;
  readonly maxQueued?: number;
  readonly appInfo?: TaskExportAppInfo;
  readonly now?: () => number;
}

interface ActiveConfirmationWaiter {
  readonly request: ConfirmationRequest;
  readonly promptSecrets: readonly string[];
  readonly deferred: PromiseWithResolvers<boolean>;
  readonly resumeTask: () => Promise<void>;
  readonly rejectOnDetach: () => void;
  /** The run's "Allow for this task" callback; in memory only, so a parked card after a restart never grants. */
  readonly grant?: () => void;
  claimedByResolve: boolean;
  detachedByStop: boolean;
}

interface DetachedConfirmation {
  readonly kind: 'live' | 'parked';
  readonly requestId: string;
  readonly taskId: string;
  readonly toolName: string;
  readonly title: string;
  readonly removeAlreadyInFlight?: boolean;
}

interface ResolvingParkedConfirmation {
  readonly entry: PendingConfirmationState;
  claimedByStop: boolean;
  removeStarted: boolean;
  auditCommitted: boolean;
  readonly settled: PromiseWithResolvers<void>;
}

interface ConsentWaiterEntry {
  readonly taskId: string;
  readonly deferred: PromiseWithResolvers<ConsentPromptDecision>;
  readonly resumeTask: () => Promise<void>;
}

interface ActiveConsentQueueItem {
  readonly providerId: ProviderId;
  readonly request: ConsentRequest;
  readonly waiters: Set<ConsentWaiterEntry>;
  readonly sessionTaskIds: Set<string>;
  readonly queueOrder: number;
  readonly createdAt: string;
  displayed: boolean;
}

interface DetachedParkedConsent {
  readonly item: ActiveConsentQueueItem;
  readonly taskId: string;
  readonly becameEmpty: boolean;
  readonly wasDisplayed: boolean;
  readonly question: string;
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return true;
    }
    const code = (error as { code?: unknown }).code;
    if (code === 'ABORTED') {
      return true;
    }
  }
  return false;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isTerminalStatus(status: StoredTaskRecord['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function defaultPageContext(tabId?: number): PageContext {
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    url: '',
    title: '',
    host: '',
    kind: 'ordinaryPage'
  };
}

function snapshotLimits(config: ExtensionConfig): TaskLimitsSnapshot {
  return {
    browserAgentMaxSteps: config.safety.browserAgentMaxSteps,
    browserAgentTruncationLimit: config.safety.browserAgentTruncationLimit,
    agentMaxTopicReads: config.safety.agentMaxTopicReads,
    agentReadLimit: config.safety.agentReadLimit,
    forumContextLimit: config.safety.forumContextLimit,
    summaryBatchLimit: config.safety.summaryBatchLimit,
    agentMode: config.safety.agentMode,
    siteRules: { ...config.safety.siteRules },
    agentSaveScriptsWithoutAsking: config.safety.agentSaveScriptsWithoutAsking,
    agentShareCookieValues: config.safety.agentShareCookieValues,
    agentPageToolsEnabled: config.safety.agentPageToolsEnabled,
    developerMode: config.general.developerMode
  };
}

function deriveSiteUrlAndHost(pageUrl?: string, forumSiteUrl?: string): { host: string; siteUrl: string } {
  if (forumSiteUrl) {
    try {
      const parsed = new URL(forumSiteUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return {
          host: parsed.hostname.toLowerCase(),
          siteUrl: `${parsed.protocol}//${parsed.host.toLowerCase()}`
        };
      }
    } catch {
      // Fall through to pageUrl.
    }
  }
  if (pageUrl) {
    try {
      const parsed = new URL(pageUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return {
          host: parsed.hostname.toLowerCase(),
          siteUrl: `${parsed.protocol}//${parsed.host.toLowerCase()}`
        };
      }
    } catch {
      // Ignore invalid page URL.
    }
  }
  return { host: '', siteUrl: '' };
}

const VALID_CONFIRMATION_KINDS = new Set<string>([
  'write',
  'send_cross_site',
  'cookie_cross_site',
  'cookies_get',
  'page_tool',
  'notify',
  ...YOUR_STEP_KINDS.map(step => `your_step_${step}`)
]);
const VALID_MODEL_ROLES = new Set<string>(['agent', 'summary', 'scripts']);
const FORBIDDEN_MAP_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && Object.hasOwn(PROVIDER_DEFAULTS, value);
}

function getProviderDisplayName(providerId: unknown): string {
  return isValidProviderId(providerId) ? PROVIDER_DEFAULTS[providerId].displayName : 'AI provider';
}

function sanitizeTaskIds(rawTaskIds: unknown, fallbackTaskId?: string): string[] {
  const valid: string[] = [];
  if (Array.isArray(rawTaskIds)) {
    for (const id of rawTaskIds) {
      if (typeof id === 'string' && id.length > 0) {
        valid.push(id);
      }
    }
  }
  if (valid.length === 0 && typeof fallbackTaskId === 'string' && fallbackTaskId.length > 0) {
    valid.push(fallbackTaskId);
  }
  return [...new Set(valid)];
}

function sanitizeQueueOrder(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER) {
    return value;
  }
  return undefined;
}

function normalizePendingSessionEntry(mapKey: string, raw: unknown): PendingConfirmationState | null {
  if (!mapKey || FORBIDDEN_MAP_KEYS.has(mapKey) || !isPlainRecord(raw)) {
    return null;
  }
  const requestId =
    typeof raw.requestId === 'string' && raw.requestId.length > 0 && !FORBIDDEN_MAP_KEYS.has(raw.requestId) ? raw.requestId : null;
  if (!requestId || requestId !== mapKey) {
    return null;
  }

  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt.length > 0 ? raw.createdAt : new Date(0).toISOString();
  const queueOrder = sanitizeQueueOrder(raw.queueOrder);

  if (raw.entryType === 'consent') {
    if (!isValidProviderId(raw.providerId)) {
      return null;
    }
    const fallbackTaskId = typeof raw.taskId === 'string' && raw.taskId.length > 0 ? raw.taskId : undefined;
    const taskIds = sanitizeTaskIds(raw.taskIds, fallbackTaskId);
    const firstTaskId = taskIds[0];
    if (!firstTaskId) {
      return null;
    }
    const displayName = PROVIDER_DEFAULTS[raw.providerId].displayName;
    const baseUrl = typeof raw.baseUrl === 'string' && raw.baseUrl.length > 0 ? raw.baseUrl : undefined;
    const role = typeof raw.role === 'string' && VALID_MODEL_ROLES.has(raw.role) ? (raw.role as ModelRole) : undefined;
    const reason = typeof raw.reason === 'string' && raw.reason.length > 0 ? raw.reason : undefined;
    return {
      requestId,
      taskId: firstTaskId,
      taskIds,
      toolName: typeof raw.toolName === 'string' && raw.toolName.length > 0 ? raw.toolName : 'ai_consent',
      title: typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : `Allow sending data to ${displayName}?`,
      detail: typeof raw.detail === 'string' ? raw.detail : '',
      createdAt,
      entryType: 'consent',
      providerId: raw.providerId,
      ...(queueOrder !== undefined ? { queueOrder } : {}),
      displayed: raw.displayed === true,
      ...(baseUrl ? { baseUrl } : {}),
      ...(role ? { role } : {}),
      ...(reason ? { reason } : {})
    };
  }

  if (raw.entryType === 'confirmation' || raw.entryType === undefined) {
    const taskId = typeof raw.taskId === 'string' && raw.taskId.length > 0 ? raw.taskId : null;
    const toolName = typeof raw.toolName === 'string' && raw.toolName.length > 0 ? raw.toolName : null;
    if (!taskId || !toolName) {
      return null;
    }
    const kind = typeof raw.kind === 'string' && VALID_CONFIRMATION_KINDS.has(raw.kind) ? (raw.kind as ConfirmationKind) : undefined;
    const pageUrl = typeof raw.pageUrl === 'string' && raw.pageUrl.length > 0 ? raw.pageUrl : undefined;
    const targetUrl = typeof raw.targetUrl === 'string' && raw.targetUrl.length > 0 ? raw.targetUrl : undefined;
    const argumentsPreview = typeof raw.argumentsPreview === 'string' && raw.argumentsPreview.length > 0 ? raw.argumentsPreview : undefined;
    const action = sanitizeConfirmationAction(raw.action);
    // Tool confirmations are strictly single-task; drop/ignore any extraneous taskIds.
    return {
      requestId,
      taskId,
      toolName,
      title: typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : toolName,
      detail: typeof raw.detail === 'string' ? raw.detail : '',
      createdAt,
      entryType: 'confirmation',
      ...(kind ? { kind } : {}),
      ...(pageUrl ? { pageUrl } : {}),
      ...(targetUrl ? { targetUrl } : {}),
      ...(argumentsPreview ? { argumentsPreview } : {}),
      ...(action ? { action } : {}),
      ...(queueOrder !== undefined ? { queueOrder } : {})
    };
  }

  return null;
}

function sanitizePendingSessionMap(rawMap: unknown): {
  valid: Record<string, PendingConfirmationState>;
  corruptKeys: string[];
} {
  const valid = Object.create(null) as Record<string, PendingConfirmationState>;
  const corruptKeys: string[] = [];
  if (!isPlainRecord(rawMap)) {
    return { valid, corruptKeys };
  }
  for (const key of Object.keys(rawMap)) {
    const rawEntry = Object.hasOwn(rawMap, key) ? rawMap[key] : undefined;
    const normalized = normalizePendingSessionEntry(key, rawEntry);
    if (normalized) {
      valid[key] = normalized;
    } else {
      corruptKeys.push(key);
    }
  }
  return { valid, corruptKeys };
}

const CONFIRMATION_VERBS: ReadonlySet<unknown> = new Set(['click', 'type', 'select_option', 'press_key']);

// A stored action keeps only its known string fields.
function sanitizeConfirmationAction(raw: unknown): ConfirmationAction | undefined {
  const a = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  if (!CONFIRMATION_VERBS.has(a.verb)) {
    return undefined;
  }
  const kept = (['role', 'name', 'alias', 'value'] as const).filter(key => typeof a[key] === 'string' && a[key] !== '');
  return {
    verb: a.verb as ConfirmationAction['verb'],
    ...Object.fromEntries(kept.map(key => [key, String(a[key]).slice(0, 120)])),
    ...(a.unseen === true ? { unseen: true } : {})
  };
}

function redactConfirmationAction(action: ConfirmationAction, options: Parameters<typeof redactAuditText>[1]): ConfirmationAction {
  const out = { ...action };
  for (const key of ['name', 'alias', 'value'] as const) {
    const text = out[key];
    if (text) {
      out[key] = redactAuditText(text, options);
    }
  }
  return out;
}

function redactPendingSessionState(entry: PendingConfirmationState, secrets: readonly string[]): PendingConfirmationState {
  return {
    ...entry,
    toolName: redactAuditText(entry.toolName, { secrets }),
    title: redactAuditText(entry.title, { secrets }),
    detail: redactAuditText(entry.detail, { secrets }),
    ...(entry.pageUrl ? { pageUrl: redactUrlQuerySecrets(entry.pageUrl, secrets) } : {}),
    ...(entry.targetUrl ? { targetUrl: redactUrlQuerySecrets(entry.targetUrl, secrets) } : {}),
    ...(entry.argumentsPreview ? { argumentsPreview: redactAuditText(entry.argumentsPreview, { secrets }) } : {}),
    ...(entry.action ? { action: redactConfirmationAction(entry.action, { secrets }) } : {}),
    ...(entry.baseUrl ? { baseUrl: redactUrlQuerySecrets(entry.baseUrl, secrets) } : {}),
    ...(entry.reason ? { reason: redactAuditText(entry.reason, { secrets }) } : {})
  };
}

function pendingSessionStateChanged(a: PendingConfirmationState, b: PendingConfirmationState): boolean {
  return (
    a.toolName !== b.toolName
    || a.title !== b.title
    || a.detail !== b.detail
    || a.pageUrl !== b.pageUrl
    || a.targetUrl !== b.targetUrl
    || a.argumentsPreview !== b.argumentsPreview
    || JSON.stringify(a.action) !== JSON.stringify(b.action)
    || a.baseUrl !== b.baseUrl
    || a.reason !== b.reason
  );
}

function extractSecretValues(secretsMap: Partial<Record<ProviderId, { apiKey?: string }>>): string[] {
  const keys: string[] = [];
  for (const entry of Object.values(secretsMap)) {
    const trimmed = entry?.apiKey?.trim();
    if (trimmed) {
      keys.push(trimmed);
    }
  }
  return [...new Set(keys)];
}

function collectSecretsFromConfig(config: ExtensionConfig): string[] {
  return extractSecretValues(config.secrets);
}

function mergeSecrets(a?: readonly string[], b?: readonly string[]): string[] {
  if (!a?.length && !b?.length) {
    return [];
  }
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

/**
 * Coordinates interactive Confirmation requests and cross-provider FIFO AI Consent requests,
 * persisting pending entries to `chrome.storage.session` and broadcasting to open views.
 */
export class InteractionGate {
  private readonly configStore: ConfigStore;
  private readonly broadcastFn: (event: BroadcastEvent) => Promise<void>;
  private readonly recordAuditFn: (entry: AuditLogEntry) => Promise<void>;
  private readonly getTaskKnownSecretsFn?: (taskId: string) => readonly string[];
  private readonly getTaskKnownCookiesFn?: (taskId: string) => Promise<readonly KnownCookie[]>;
  private readonly now: () => number;

  private readonly pendingConfirmations = new Map<string, ActiveConfirmationWaiter>();
  private readonly parkedConfirmations = new Map<string, PendingConfirmationState>();
  private readonly resolvingParkedConfirmations = new Map<string, ResolvingParkedConfirmation>();
  private readonly consentQueue: ActiveConsentQueueItem[] = [];
  private readonly resolvingConsentDecisions = new Map<ProviderId, { readonly decision: 'allowed' | 'declined' }>();
  private consentSeq = 0;
  private hydratedFromSession = false;
  private hydratePromise: Promise<void> | null = null;

  constructor(options: {
    configStore: ConfigStore;
    broadcast: (event: BroadcastEvent) => Promise<void>;
    recordAudit: (entry: AuditLogEntry) => Promise<void>;
    getTaskKnownSecrets?: (taskId: string) => readonly string[];
    getTaskKnownCookies?: (taskId: string) => Promise<readonly KnownCookie[]>;
    now?: () => number;
  }) {
    this.configStore = options.configStore;
    this.broadcastFn = options.broadcast;
    this.recordAuditFn = options.recordAudit;
    this.getTaskKnownSecretsFn = options.getTaskKnownSecrets;
    this.getTaskKnownCookiesFn = options.getTaskKnownCookies;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Hydrates surviving post-SW-restart consent entries from `chrome.storage.session` into
   * `consentQueue` and advances `consentSeq` above any persisted `queueOrder` so new providers
   * strictly preserve cross-provider FIFO ordering without colliding or double-broadcasting.
   */
  async hydrateFromSession(preloaded?: Record<string, PendingConfirmationState>): Promise<void> {
    if (this.hydratedFromSession) {
      return;
    }
    if (!this.hydratePromise) {
      this.hydratePromise = this.doHydrateFromSession(preloaded);
    }
    await this.hydratePromise;
  }

  private getTaskKnownSecrets(taskId?: string): readonly string[] {
    if (!taskId || !this.getTaskKnownSecretsFn) {
      return [];
    }
    return this.getTaskKnownSecretsFn(taskId);
  }

  private async getTaskKnownCookies(taskId?: string): Promise<readonly KnownCookie[]> {
    if (!taskId || !this.getTaskKnownCookiesFn) {
      return [];
    }
    try {
      return await this.getTaskKnownCookiesFn(taskId);
    } catch {
      return [];
    }
  }

  private getKnownSecretsForTaskIds(taskIds: Iterable<string>): string[] {
    if (!this.getTaskKnownSecretsFn) {
      return [];
    }
    const collected: string[] = [];
    for (const id of taskIds) {
      const known = this.getTaskKnownSecretsFn(id);
      if (known.length > 0) {
        collected.push(...known);
      }
    }
    return collected.length > 0 ? [...new Set(collected)] : [];
  }

  private async loadConfiguredSecrets(): Promise<string[]> {
    try {
      const secretsMap = await this.configStore.getSecrets();
      return extractSecretValues(secretsMap);
    } catch {
      return [];
    }
  }

  private async removeCorruptSessionKeys(corruptKeys: readonly string[]): Promise<void> {
    for (const key of corruptKeys) {
      try {
        await this.configStore.removePendingConfirmation(key);
      } catch {
        // Best-effort cleanup of malformed session records.
      }
    }
  }

  private async doHydrateFromSession(preloaded?: Record<string, PendingConfirmationState>): Promise<void> {
    try {
      const rawStored = preloaded ?? (await this.configStore.getPendingConfirmations());
      const { valid: stored, corruptKeys } = sanitizePendingSessionMap(rawStored);
      if (corruptKeys.length > 0 && preloaded === undefined) {
        await this.removeCorruptSessionKeys(corruptKeys);
      }

      const secrets = await this.loadConfiguredSecrets();
      const consentEntries = Object.values(stored)
        .filter(entry => entry.entryType === 'consent' && isValidProviderId(entry.providerId))
        .sort((a, b) => {
          const orderDiff = (a.queueOrder ?? Number.MAX_SAFE_INTEGER) - (b.queueOrder ?? Number.MAX_SAFE_INTEGER);
          return orderDiff !== 0 ? orderDiff : compareAscii(a.createdAt, b.createdAt);
        });

      for (const entry of consentEntries) {
        if (entry.queueOrder !== undefined && entry.queueOrder > this.consentSeq) {
          this.consentSeq = entry.queueOrder;
        }
      }

      for (const entry of consentEntries) {
        if (!isValidProviderId(entry.providerId)) {
          continue;
        }
        const existing = this.consentQueue.find(item => item.providerId === entry.providerId || item.request.requestId === entry.requestId);
        const persistedTaskIds = sanitizeTaskIds(entry.taskIds, entry.taskId);
        if (persistedTaskIds.length === 0) {
          continue;
        }
        if (existing) {
          for (const taskId of persistedTaskIds) {
            existing.sessionTaskIds.add(taskId);
          }
          if (entry.displayed === true) {
            existing.displayed = true;
          }
          continue;
        }

        const queueOrder = entry.queueOrder ?? ++this.consentSeq;
        if (queueOrder > this.consentSeq) {
          this.consentSeq = queueOrder;
        }
        const entrySecrets = mergeSecrets(this.getKnownSecretsForTaskIds(persistedTaskIds), secrets);
        const safeBaseUrl = entry.baseUrl ? redactUrlQuerySecrets(entry.baseUrl, entrySecrets) : undefined;
        const safeReason = entry.reason ? redactAuditText(entry.reason, { secrets: entrySecrets }) : undefined;
        this.consentQueue.push({
          providerId: entry.providerId,
          request: {
            requestId: entry.requestId,
            providerId: entry.providerId,
            ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
            ...(entry.role ? { role: entry.role } : {}),
            ...(safeReason ? { reason: safeReason } : {})
          },
          waiters: new Set(),
          sessionTaskIds: new Set(persistedTaskIds),
          queueOrder,
          createdAt: entry.createdAt,
          displayed: entry.displayed === true
        });
      }

      this.consentQueue.sort((a, b) => {
        const orderDiff = a.queueOrder - b.queueOrder;
        return orderDiff !== 0 ? orderDiff : compareAscii(a.createdAt, b.createdAt);
      });

      // Hydrate surviving post-SW-restart non-consent tool confirmations into parkedConfirmations
      // so in-memory state is the sole authority once hydratedFromSession === true.
      for (const entry of Object.values(stored)) {
        if (entry.entryType === 'consent') {
          continue;
        }
        if (this.pendingConfirmations.has(entry.requestId) || this.parkedConfirmations.has(entry.requestId)) {
          continue;
        }
        const entrySecrets = mergeSecrets(this.getTaskKnownSecrets(entry.taskId), secrets);
        this.parkedConfirmations.set(entry.requestId, redactPendingSessionState(entry, entrySecrets));
      }

      this.hydratedFromSession = true;
    } catch (error: unknown) {
      this.hydratePromise = null;
      throw error;
    }
  }

  private async recordStopConfirmAudit(taskId: string, tool: string, question: string, snapshotSecrets?: readonly string[]): Promise<void> {
    try {
      const knownSecrets = mergeSecrets(this.getTaskKnownSecrets(taskId), snapshotSecrets);
      const freshSecrets = await this.loadConfiguredSecrets();
      const secrets = mergeSecrets(knownSecrets, freshSecrets);
      const cookies = await this.getTaskKnownCookies(taskId);
      const safeTool = redactAuditText(tool, { secrets, cookies });
      await this.recordAuditFn(
        createConfirmAuditEntry({
          taskId,
          tool: safeTool,
          question,
          answer: 'stopped',
          time: new Date(this.now()),
          secrets,
          cookies: cookies.length > 0 ? cookies : undefined
        })
      );
    } catch {
      // Best-effort audit.
    }
  }

  async askConfirmation(
    taskId: string,
    input: ToolConfirmationInput,
    options: {
      signal: AbortSignal;
      suspendTask: (requestId: string, safeTitle: string) => Promise<void>;
      resumeTask: () => Promise<void>;
    }
  ): Promise<boolean> {
    const taskKnownSecrets = this.getTaskKnownSecrets(taskId);
    if (options.signal.aborted) {
      await this.recordStopConfirmAudit(taskId, input.toolName, input.title, taskKnownSecrets);
      throw new DOMException('Stopped by user.', 'AbortError');
    }

    if (!this.hydratedFromSession) {
      await this.hydrateFromSession();
    }

    const freshSecrets = await this.loadConfiguredSecrets();
    const secrets = mergeSecrets(mergeSecrets(taskKnownSecrets, this.getTaskKnownSecrets(taskId)), freshSecrets);
    const cookies = await this.getTaskKnownCookies(taskId);
    if (options.signal.aborted) {
      await this.recordStopConfirmAudit(taskId, input.toolName, input.title, secrets);
      throw new DOMException('Stopped by user.', 'AbortError');
    }

    const requestId = crypto.randomUUID();
    const createdAt = new Date(this.now()).toISOString();
    const safeToolName = redactAuditText(input.toolName, { secrets, cookies });
    const safeTitle = redactAuditText(input.title, { secrets, cookies });
    const safeDetail = redactAuditText(input.detail, { secrets, cookies });
    const safePageUrl = input.pageUrl ? redactUrlQuerySecrets(input.pageUrl, secrets, cookies) : undefined;
    const safeTargetUrl = input.targetUrl ? redactUrlQuerySecrets(input.targetUrl, secrets, cookies) : undefined;
    const safeArgumentsPreview = input.argumentsPreview ? redactAuditText(input.argumentsPreview, { secrets, cookies }) : undefined;
    const safeAction = input.action ? redactConfirmationAction(input.action, { secrets, cookies }) : undefined;

    const request: ConfirmationRequest = {
      requestId,
      taskId,
      kind: input.kind,
      toolName: safeToolName,
      title: safeTitle,
      detail: safeDetail,
      ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
      ...(safeTargetUrl ? { targetUrl: safeTargetUrl } : {}),
      ...(safeArgumentsPreview ? { argumentsPreview: safeArgumentsPreview } : {}),
      ...(safeAction ? { action: safeAction } : {}),
      ...(input.taskGrant ? { taskGrantSite: input.taskGrant.site, taskGrantKind: input.taskGrant.kind } : {}),
      createdAt
    };

    const sessionState: PendingConfirmationState = {
      requestId,
      taskId,
      toolName: safeToolName,
      title: safeTitle,
      detail: safeDetail,
      createdAt,
      entryType: 'confirmation',
      kind: input.kind,
      ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
      ...(safeTargetUrl ? { targetUrl: safeTargetUrl } : {}),
      ...(safeArgumentsPreview ? { argumentsPreview: safeArgumentsPreview } : {}),
      ...(safeAction ? { action: safeAction } : {})
    };

    const deferred = Promise.withResolvers<boolean>();
    let waitingForDeferred = false;
    let sessionPersisted = false;
    let taskSuspended = false;
    let cleanedUp = false;

    const rejectOnDetach = (): void => {
      waiterEntry.detachedByStop = true;
      if (!waitingForDeferred) {
        return;
      }
      waitingForDeferred = false;
      deferred.reject(new DOMException('Stopped by user.', 'AbortError'));
    };

    const waiterEntry: ActiveConfirmationWaiter = {
      request,
      promptSecrets: secrets,
      deferred,
      resumeTask: options.resumeTask,
      rejectOnDetach,
      ...(input.taskGrant ? { grant: input.taskGrant.grant } : {}),
      claimedByResolve: false,
      detachedByStop: false
    };

    const cleanupOnAbortOrError = async (recordStopAudit: boolean): Promise<void> => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      this.pendingConfirmations.delete(requestId);
      if (sessionPersisted && !waiterEntry.claimedByResolve) {
        sessionPersisted = false;
        try {
          await this.configStore.removePendingConfirmation(requestId);
        } catch {
          // Best-effort cleanup.
        }
      }
      if (taskSuspended && !recordStopAudit && !waiterEntry.claimedByResolve) {
        taskSuspended = false;
        try {
          await options.resumeTask();
        } catch {
          // Best-effort resume so the task never remains stuck in waiting_user_action.
        }
      }
      if (recordStopAudit && !waiterEntry.claimedByResolve) {
        await this.recordStopConfirmAudit(request.taskId, request.toolName, request.title, secrets);
      }
    };

    const onAbort = (): void => {
      this.pendingConfirmations.delete(requestId);
      rejectOnDetach();
    };

    options.signal.addEventListener('abort', onAbort, { once: true });

    try {
      await this.configStore.upsertPendingConfirmation(sessionState);
      sessionPersisted = true;

      if (options.signal.aborted || waiterEntry.detachedByStop) {
        throw new DOMException('Stopped by user.', 'AbortError');
      }

      // Mark suspended BEFORE awaiting suspendTask so if broadcast() throws inside suspendTask
      // after status has transitioned to waiting_user_action, recovery still calls resumeTask().
      taskSuspended = true;
      await options.suspendTask(requestId, safeTitle);

      if (options.signal.aborted || waiterEntry.detachedByStop) {
        throw new DOMException('Stopped by user.', 'AbortError');
      }

      // Register in pendingConfirmations ONLY AFTER suspendTask completes so resolveConfirmation()
      // can never race helpers.suspend() and have status overwritten back to waiting_user_action.
      this.pendingConfirmations.set(requestId, waiterEntry);

      await this.broadcastFn({ action: 'confirmationRequested', request });

      if (options.signal.aborted || waiterEntry.detachedByStop) {
        throw new DOMException('Stopped by user.', 'AbortError');
      }

      waitingForDeferred = true;
      const decision = await deferred.promise;
      waitingForDeferred = false;
      if (options.signal.aborted || waiterEntry.detachedByStop) {
        throw new DOMException('Stopped by user.', 'AbortError');
      }
      taskSuspended = false;
      cleanedUp = true;
      return decision;
    } catch (error: unknown) {
      waitingForDeferred = false;
      const isAbort = isAbortLikeError(error, options.signal) || waiterEntry.detachedByStop;
      await cleanupOnAbortOrError(isAbort);
      throw error;
    } finally {
      waitingForDeferred = false;
      options.signal.removeEventListener('abort', onAbort);
      this.pendingConfirmations.delete(requestId);
    }
  }

  private async resolveLiveConfirmation(
    requestId: string,
    active: ActiveConfirmationWaiter,
    allow: boolean,
    forTask: boolean
  ): Promise<{ handledInMemory: boolean; taskId?: string }> {
    const knownSecrets = mergeSecrets(active.promptSecrets, this.getTaskKnownSecrets(active.request.taskId));
    const freshSecrets = await this.loadConfiguredSecrets();
    const secrets = mergeSecrets(knownSecrets, freshSecrets);
    const cookies = await this.getTaskKnownCookies(active.request.taskId);
    const safeTool = redactAuditText(active.request.toolName, { secrets, cookies });
    await this.configStore.removePendingConfirmation(requestId);
    await this.recordAuditFn(
      createConfirmAuditEntry({
        taskId: active.request.taskId,
        tool: safeTool,
        question: active.request.title,
        answer: allow ? 'allowed' : 'declined',
        time: new Date(this.now()),
        secrets,
        cookies: cookies.length > 0 ? cookies : undefined
      })
    );
    try {
      await active.resumeTask();
    } catch {
      // Task may already have been cancelled while audit/session cleanup was in flight.
    }
    if (allow && forTask) {
      active.grant?.();
    }
    active.deferred.resolve(allow);
    return { handledInMemory: true, taskId: active.request.taskId };
  }

  async resolveConfirmation(
    requestId: string,
    allow: boolean,
    options?: {
      /** The user chose "Allow for this task": the live run records the grant before it resumes. */
      forTask?: boolean;
      canResolveParked?: (parked: PendingConfirmationState) => boolean;
      commitParked?: (parked: PendingConfirmationState) => Promise<boolean>;
    }
  ): Promise<{ handledInMemory: boolean; taskId?: string }> {
    const active = this.pendingConfirmations.get(requestId);
    if (active) {
      this.pendingConfirmations.delete(requestId);
      active.claimedByResolve = true;
      return this.resolveLiveConfirmation(requestId, active, allow, options?.forTask === true);
    }

    if (!this.hydratedFromSession) {
      await this.hydrateFromSession();
      const activeAfterHydrate = this.pendingConfirmations.get(requestId);
      if (activeAfterHydrate) {
        this.pendingConfirmations.delete(requestId);
        activeAfterHydrate.claimedByResolve = true;
        return this.resolveLiveConfirmation(requestId, activeAfterHydrate, allow, options?.forTask === true);
      }
    }

    // Once hydratedFromSession === true, pendingConfirmations and parkedConfirmations are the sole
    // authorities for non-consent tool confirmations. Never fall through to raw chrome.storage.session,
    // which may hold a stale entry whose removal is in flight from a concurrent stopTask() or resolveConfirmation().
    const parked = this.parkedConfirmations.get(requestId);
    if (!parked) {
      return { handledInMemory: false };
    }
    this.parkedConfirmations.delete(requestId);

    if (options?.canResolveParked && !options.canResolveParked(parked)) {
      try {
        await this.configStore.removePendingConfirmation(requestId);
      } catch {
        // Best-effort cleanup of stale/mismatched parked confirmation without writing any audit.
      }
      return { handledInMemory: false };
    }

    const inFlight: ResolvingParkedConfirmation = {
      entry: parked,
      claimedByStop: false,
      removeStarted: false,
      auditCommitted: false,
      settled: Promise.withResolvers<void>()
    };
    this.resolvingParkedConfirmations.set(parked.taskId, inFlight);

    try {
      const knownSecrets = this.getTaskKnownSecrets(parked.taskId);
      const freshSecrets = await this.loadConfiguredSecrets();
      const secrets = mergeSecrets(knownSecrets, freshSecrets);

      if (inFlight.claimedByStop || (options?.canResolveParked && !options.canResolveParked(parked))) {
        return { handledInMemory: false };
      }

      inFlight.removeStarted = true;
      await this.configStore.removePendingConfirmation(requestId);

      // Re-verify AFTER all pre-audit awaits: if stopTask() claimed this in-flight parked
      // confirmation or cancelled the task during the async gap, skip writing any audit.
      if (inFlight.claimedByStop || (options?.canResolveParked && !options.canResolveParked(parked))) {
        return { handledInMemory: false };
      }

      // Past this synchronous commit point, resolveConfirmation owns the confirm audit and
      // any concurrent stopTask() will await inFlight.settled before cancelling the resumed task.
      inFlight.auditCommitted = true;

      const cookies = await this.getTaskKnownCookies(parked.taskId);
      const safeTool = redactAuditText(parked.toolName, { secrets, cookies });
      await this.recordAuditFn(
        createConfirmAuditEntry({
          taskId: parked.taskId,
          tool: safeTool,
          question: parked.title,
          answer: allow ? 'allowed' : 'declined',
          time: new Date(this.now()),
          secrets,
          cookies: cookies.length > 0 ? cookies : undefined
        })
      );

      if (options?.commitParked) {
        const committed = await options.commitParked(parked);
        return committed ? { handledInMemory: false, taskId: parked.taskId } : { handledInMemory: false };
      }
      return { handledInMemory: false, taskId: parked.taskId };
    } finally {
      if (this.resolvingParkedConfirmations.get(parked.taskId) === inFlight) {
        this.resolvingParkedConfirmations.delete(parked.taskId);
      }
      inFlight.settled.resolve();
    }
  }

  private buildConsentSessionState(item: ActiveConsentQueueItem, secrets: readonly string[]): PendingConfirmationState {
    const displayName = getProviderDisplayName(item.providerId);
    const taskIds = [...new Set([...item.sessionTaskIds, ...[...item.waiters].map(w => w.taskId)])];
    const firstTaskId = taskIds[0] ?? `consent:${item.providerId}`;
    const safeBaseUrl = item.request.baseUrl ? redactUrlQuerySecrets(item.request.baseUrl, secrets) : undefined;
    const safeReason = item.request.reason ? redactAuditText(item.request.reason, { secrets }) : undefined;
    const safeTitle = redactAuditText(`Allow sending data to ${displayName}?`, { secrets });
    const safeDetail = redactAuditText(safeReason ?? `WukongMind will send your request to ${displayName}.`, { secrets });
    return {
      requestId: item.request.requestId,
      taskId: firstTaskId,
      taskIds,
      toolName: 'ai_consent',
      title: safeTitle,
      detail: safeDetail,
      createdAt: item.createdAt,
      entryType: 'consent',
      providerId: item.providerId,
      queueOrder: item.queueOrder,
      displayed: item.displayed,
      ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
      ...(item.request.role ? { role: item.request.role } : {}),
      ...(safeReason ? { reason: safeReason } : {})
    };
  }

  private async persistConsentItemSession(item: ActiveConsentQueueItem, preloadedSecrets?: readonly string[]): Promise<boolean> {
    const itemTaskIds = [...item.sessionTaskIds, ...[...item.waiters].map(w => w.taskId)];
    const knownSecrets = this.getKnownSecretsForTaskIds(itemTaskIds);
    const baseSecrets = preloadedSecrets ?? (await this.loadConfiguredSecrets());
    const secrets = mergeSecrets(knownSecrets, baseSecrets);
    if (!this.consentQueue.includes(item) || (item.waiters.size === 0 && item.sessionTaskIds.size === 0)) {
      return false;
    }
    await this.configStore.upsertPendingConfirmation(this.buildConsentSessionState(item, secrets));
    return true;
  }

  /**
   * Cross-provider FIFO consent prompt handler:
   * - Hydrates any surviving post-SW-restart consent entries from `chrome.storage.session` before assigning `queueOrder`.
   * - Coalesces multiple waiters targeting the SAME provider onto one prompt (tracking all waiting taskIds).
   * - Queues distinct providers FIFO so only `consentQueue[0]` is broadcast to UI at a time, while persisting ALL queued items in session storage for SW restart recovery.
   * - Aborting one waiter releases only that waiter and removes the provider (with a `stopped` confirm audit entry) only when 0 live waiters and 0 parked session tasks remain.
   */
  async requestConsent(
    taskId: string,
    request: ConsentRequest,
    options: {
      signal?: AbortSignal;
      suspendTask: (requestId: string, displayName: string) => Promise<void>;
      resumeTask: () => Promise<void>;
    }
  ): Promise<ConsentPromptDecision> {
    const displayName = getProviderDisplayName(request.providerId);
    const question = `Allow sending data to ${displayName}?`;
    const taskKnownSecrets = this.getTaskKnownSecrets(taskId);

    if (options.signal?.aborted) {
      await this.recordStopConfirmAudit(taskId, 'ai_consent', question, taskKnownSecrets);
      throw new DOMException('Stopped by user.', 'AbortError');
    }

    if (!this.hydratedFromSession) {
      await this.hydrateFromSession();
    }

    const freshSecrets = await this.loadConfiguredSecrets();
    const secrets = mergeSecrets(mergeSecrets(taskKnownSecrets, this.getTaskKnownSecrets(taskId)), freshSecrets);
    if (options.signal?.aborted) {
      await this.recordStopConfirmAudit(taskId, 'ai_consent', question, secrets);
      throw new DOMException('Stopped by user.', 'AbortError');
    }

    const safeRequest: ConsentRequest = {
      requestId: request.requestId,
      providerId: request.providerId,
      ...(request.baseUrl ? { baseUrl: redactUrlQuerySecrets(request.baseUrl, secrets) } : {}),
      ...(request.role ? { role: request.role } : {}),
      ...(request.reason ? { reason: redactAuditText(request.reason, { secrets }) } : {})
    };

    let item = this.consentQueue.find(entry => entry.providerId === safeRequest.providerId);
    if (!item) {
      const inFlightDecision = this.resolvingConsentDecisions.get(safeRequest.providerId);
      if (inFlightDecision) {
        return inFlightDecision.decision;
      }

      const storedConsent = await this.configStore.getConsent();
      if (options.signal?.aborted) {
        await this.recordStopConfirmAudit(taskId, 'ai_consent', question, secrets);
        throw new DOMException('Stopped by user.', 'AbortError');
      }
      const existingStatus = evaluateProviderConsent(safeRequest.providerId, storedConsent, request.baseUrl);
      if (existingStatus === 'allowed' || existingStatus === 'not_needed') {
        return 'allowed';
      }
      if (existingStatus === 'declined') {
        return 'declined';
      }

      // Re-check queue & in-flight resolution after awaiting getConsent() so concurrent callers
      // coalesce cleanly and never enqueue a duplicate modal after a concurrent resolveConsent().
      item = this.consentQueue.find(entry => entry.providerId === safeRequest.providerId);
      if (!item) {
        const postReadInFlight = this.resolvingConsentDecisions.get(safeRequest.providerId);
        if (postReadInFlight) {
          return postReadInFlight.decision;
        }
        this.consentSeq += 1;
        item = {
          providerId: safeRequest.providerId,
          request: safeRequest,
          waiters: new Set(),
          sessionTaskIds: new Set(),
          queueOrder: this.consentSeq,
          createdAt: new Date(this.now()).toISOString(),
          displayed: false
        };
        this.consentQueue.push(item);
      }
    }

    const deferred = Promise.withResolvers<ConsentPromptDecision>();
    const waiter: ConsentWaiterEntry = {
      taskId,
      deferred,
      resumeTask: options.resumeTask
    };
    item.waiters.add(waiter);

    let waitingForDeferred = false;
    let waiterCleanedUp = false;
    let detachedOnAbort = false;
    let removedItemOnAbort = false;
    let taskSuspended = false;

    const removeWaiterAndAdvance = async (recordStopAudit: boolean): Promise<void> => {
      if (waiterCleanedUp) {
        return;
      }
      waiterCleanedUp = true;

      if (detachedOnAbort) {
        if (removedItemOnAbort) {
          await this.handleEmptyConsentItem(item, recordStopAudit ? taskId : undefined, secrets);
        } else if (this.consentQueue.includes(item) && (item.waiters.size > 0 || item.sessionTaskIds.size > 0)) {
          try {
            await this.persistConsentItemSession(item, secrets);
          } catch {
            // Best-effort session sync for remaining waiters.
          }
          if (!item.displayed && this.consentQueue[0] === item && (item.waiters.size > 0 || item.sessionTaskIds.size > 0)) {
            try {
              await this.showHeadConsentIfNeeded();
            } catch {
              // Best-effort retry for remaining coalesced waiters.
            }
          }
        }
        return;
      }

      const queueIdx = this.consentQueue.indexOf(item);
      if (queueIdx === -1) {
        return;
      }
      item.waiters.delete(waiter);
      if (item.waiters.size === 0 && item.sessionTaskIds.size === 0) {
        this.consentQueue.splice(queueIdx, 1);
        await this.handleEmptyConsentItem(item, recordStopAudit ? taskId : undefined, secrets);
      } else {
        try {
          await this.persistConsentItemSession(item, secrets);
        } catch {
          // Best-effort session sync for remaining waiters.
        }
        // If this waiter's showHeadConsentIfNeeded() failed while a coalesced waiter was already
        // queued on the same head item, retry broadcasting so surviving waiters are never stranded.
        if (!item.displayed && this.consentQueue[0] === item && (item.waiters.size > 0 || item.sessionTaskIds.size > 0)) {
          try {
            await this.showHeadConsentIfNeeded();
          } catch {
            // Best-effort retry for remaining coalesced waiters.
          }
        }
      }
    };

    const onAbort = (): void => {
      // Synchronously detach this live waiter (and splice the queue item if it becomes empty)
      // before rejecting the deferred so concurrent stopTask()/resolveConsent() calls in the same
      // turn never observe or broadcast a stopping provider even under IPC jitter.
      const queueIdx = this.consentQueue.indexOf(item);
      if (queueIdx !== -1 && item.waiters.has(waiter)) {
        detachedOnAbort = true;
        item.waiters.delete(waiter);
        if (item.waiters.size === 0 && item.sessionTaskIds.size === 0) {
          this.consentQueue.splice(queueIdx, 1);
          removedItemOnAbort = true;
        }
      }
      if (!waitingForDeferred) {
        return;
      }
      waitingForDeferred = false;
      waiter.deferred.reject(new DOMException('Stopped by user.', 'AbortError'));
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      // Persist EVERY queued consent item (including consentQueue[1+]) so SW restarts never orphan queued tasks.
      await this.persistConsentItemSession(item, secrets);

      if (options.signal?.aborted) {
        throw new DOMException('Stopped by user.', 'AbortError');
      }

      // Mark suspended BEFORE awaiting suspendTask so if broadcast() throws inside suspendTask
      // after status has transitioned to waiting_user_action, recovery still calls resumeTask().
      taskSuspended = true;
      await options.suspendTask(item.request.requestId, displayName);

      if (options.signal?.aborted) {
        throw new DOMException('Stopped by user.', 'AbortError');
      }

      await this.showHeadConsentIfNeeded();

      if (options.signal?.aborted) {
        throw new DOMException('Stopped by user.', 'AbortError');
      }

      waitingForDeferred = true;
      const decision = await deferred.promise;
      waitingForDeferred = false;
      if (options.signal?.aborted) {
        throw new DOMException('Stopped by user.', 'AbortError');
      }
      taskSuspended = false;
      waiterCleanedUp = true;
      return decision;
    } catch (error: unknown) {
      waitingForDeferred = false;
      const isAbort = isAbortLikeError(error, options.signal);
      await removeWaiterAndAdvance(isAbort);
      if (taskSuspended && !isAbort) {
        taskSuspended = false;
        try {
          await options.resumeTask();
        } catch {
          // Best-effort resume so the task never remains stuck in waiting_user_action.
        }
      }
      throw error;
    } finally {
      waitingForDeferred = false;
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private async handleEmptyConsentItem(
    removed: ActiveConsentQueueItem,
    abortedTaskId?: string,
    preloadedSecrets?: readonly string[]
  ): Promise<void> {
    try {
      await this.configStore.removePendingConfirmation(removed.request.requestId);
    } catch {
      // Best-effort cleanup.
    }
    if (abortedTaskId) {
      const displayName = getProviderDisplayName(removed.providerId);
      await this.recordStopConfirmAudit(abortedTaskId, 'ai_consent', `Allow sending data to ${displayName}?`, preloadedSecrets);
    }
    try {
      await this.showHeadConsentIfNeeded();
    } catch {
      // Best-effort queue advancement.
    }
  }

  private async showHeadConsentIfNeeded(): Promise<void> {
    if (this.consentQueue.some(entry => entry.displayed)) {
      return;
    }
    const head = this.consentQueue[0];
    if (!head) {
      return;
    }
    head.displayed = true;
    let persistedDisplayed = false;
    try {
      const headKnownSecrets = this.getKnownSecretsForTaskIds([...head.sessionTaskIds, ...[...head.waiters].map(w => w.taskId)]);
      const secrets = mergeSecrets(headKnownSecrets, await this.loadConfiguredSecrets());
      if (!this.consentQueue.includes(head) || (head.waiters.size === 0 && head.sessionTaskIds.size === 0)) {
        head.displayed = false;
        return;
      }
      persistedDisplayed = await this.persistConsentItemSession(head, secrets);
      if (!persistedDisplayed || !this.consentQueue.includes(head)) {
        head.displayed = false;
        return;
      }
      const safeRequest: ConsentRequest = {
        ...head.request,
        ...(head.request.baseUrl ? { baseUrl: redactUrlQuerySecrets(head.request.baseUrl, secrets) } : {}),
        ...(head.request.reason ? { reason: redactAuditText(head.request.reason, { secrets }) } : {})
      };
      await this.broadcastFn({ action: 'consentRequested', request: safeRequest });
    } catch (error: unknown) {
      head.displayed = false;
      if (persistedDisplayed && this.consentQueue.includes(head) && (head.waiters.size > 0 || head.sessionTaskIds.size > 0)) {
        try {
          await this.persistConsentItemSession(head);
        } catch {
          // Best-effort rollback so memory and session displayed flags never diverge.
        }
      }
      throw error;
    }
  }

  async promoteNextSessionConsentIfNeeded(): Promise<void> {
    if (this.hydratedFromSession || this.consentQueue.length > 0) {
      await this.showHeadConsentIfNeeded();
      return;
    }

    const rawRemaining = await this.configStore.getPendingConfirmations();
    const { valid: remaining, corruptKeys } = sanitizePendingSessionMap(rawRemaining);
    if (corruptKeys.length > 0) {
      await this.removeCorruptSessionKeys(corruptKeys);
    }

    const consentEntries = Object.values(remaining)
      .filter(entry => entry.entryType === 'consent' && isValidProviderId(entry.providerId))
      .sort((a, b) => {
        const orderDiff = (a.queueOrder ?? Number.MAX_SAFE_INTEGER) - (b.queueOrder ?? Number.MAX_SAFE_INTEGER);
        return orderDiff !== 0 ? orderDiff : compareAscii(a.createdAt, b.createdAt);
      });

    if (consentEntries.some(entry => entry.displayed === true)) {
      return;
    }

    const next = consentEntries[0];
    if (!next || !isValidProviderId(next.providerId)) {
      return;
    }

    const nextKnownSecrets = this.getKnownSecretsForTaskIds(sanitizeTaskIds(next.taskIds, next.taskId));
    const secrets = mergeSecrets(nextKnownSecrets, await this.loadConfiguredSecrets());
    const redactedNext = redactPendingSessionState(next, secrets);
    const updated: PendingConfirmationState = { ...redactedNext, displayed: true };
    await this.configStore.upsertPendingConfirmation(updated);
    const request: ConsentRequest = {
      requestId: redactedNext.requestId,
      providerId: next.providerId,
      ...(redactedNext.baseUrl ? { baseUrl: redactedNext.baseUrl } : {}),
      ...(redactedNext.role ? { role: redactedNext.role } : {}),
      ...(redactedNext.reason ? { reason: redactedNext.reason } : {})
    };
    try {
      await this.broadcastFn({ action: 'consentRequested', request });
    } catch (error: unknown) {
      try {
        await this.configStore.upsertPendingConfirmation({ ...redactedNext, displayed: false });
      } catch {
        // Best-effort rollback so session displayed flag stays consistent.
      }
      throw error;
    }
  }

  /**
   * Synchronously detaches a parked `waiting_user_action` task from `consentQueue` before any
   * async `queue.cancel()` work begins so concurrent `resolveConsent()` or `stopTask()` calls
   * in the same turn never observe or promote a cancelled task's consent item.
   */
  detachParkedConsentForTask(taskId: string, pendingRequestId?: string): DetachedParkedConsent | null {
    const consentIdx = this.consentQueue.findIndex(
      item => item.sessionTaskIds.has(taskId) || (pendingRequestId !== undefined && item.request.requestId === pendingRequestId)
    );
    if (consentIdx === -1) {
      return null;
    }
    const item = this.consentQueue[consentIdx];
    if (!item) {
      return null;
    }
    const displayName = getProviderDisplayName(item.providerId);
    const question = `Allow sending data to ${displayName}?`;
    item.sessionTaskIds.delete(taskId);
    const becameEmpty = item.waiters.size === 0 && item.sessionTaskIds.size === 0;
    const wasDisplayed = item.displayed;
    if (becameEmpty) {
      this.consentQueue.splice(consentIdx, 1);
    }
    return {
      item,
      taskId,
      becameEmpty,
      wasDisplayed,
      question
    };
  }

  /**
   * Completes async audit logging, session cleanup/sync, and next-provider promotion for a
   * parked consent task previously detached via `detachParkedConsentForTask()`.
   */
  async finalizeDetachedConsent(detached: DetachedParkedConsent): Promise<void> {
    await this.recordStopConfirmAudit(detached.taskId, 'ai_consent', detached.question);

    if (detached.becameEmpty) {
      try {
        await this.configStore.removePendingConfirmation(detached.item.request.requestId);
      } catch {
        // Best-effort session cleanup.
      }
      if (detached.wasDisplayed) {
        try {
          await this.promoteNextSessionConsentIfNeeded();
        } catch {
          // Best-effort promotion so cancellation never fails.
        }
      }
    } else if (this.consentQueue.includes(detached.item) && (detached.item.waiters.size > 0 || detached.item.sessionTaskIds.size > 0)) {
      try {
        await this.persistConsentItemSession(detached.item);
      } catch {
        // Best-effort session sync for remaining tasks.
      }
    }
  }

  private detachParkedConfirmationForTask(taskId: string, pendingRequestId?: string): DetachedConfirmation | null {
    let parkedKey: string | undefined;
    let parkedEntry: PendingConfirmationState | undefined;
    if (pendingRequestId !== undefined) {
      const candidate = this.parkedConfirmations.get(pendingRequestId);
      if (candidate && candidate.taskId === taskId) {
        parkedKey = pendingRequestId;
        parkedEntry = candidate;
      }
    }
    if (!parkedEntry) {
      for (const [reqId, entry] of this.parkedConfirmations.entries()) {
        if (entry.taskId === taskId) {
          parkedKey = reqId;
          parkedEntry = entry;
          break;
        }
      }
    }
    if (parkedKey !== undefined && parkedEntry) {
      this.parkedConfirmations.delete(parkedKey);
      return {
        kind: 'parked',
        requestId: parkedKey,
        taskId,
        toolName: parkedEntry.toolName,
        title: parkedEntry.title
      };
    }
    return null;
  }

  /**
   * Synchronously detaches any live or parked non-consent tool confirmation for `taskId` from
   * in-memory maps before any async `queue.cancel()` work begins, ensuring concurrent
   * `resolveConfirmation()` calls never observe or race a stopping task's confirmation.
   */
  detachConfirmationForTask(
    taskId: string,
    pendingRequestId?: string,
    options?: { liveOnly?: boolean; parkedOnly?: boolean }
  ): DetachedConfirmation | null {
    if (!options?.parkedOnly) {
      let liveKey: string | undefined;
      let liveWaiter: ActiveConfirmationWaiter | undefined;
      if (pendingRequestId !== undefined) {
        const candidate = this.pendingConfirmations.get(pendingRequestId);
        if (candidate && candidate.request.taskId === taskId) {
          liveKey = pendingRequestId;
          liveWaiter = candidate;
        }
      }
      if (!liveWaiter) {
        for (const [reqId, waiter] of this.pendingConfirmations.entries()) {
          if (waiter.request.taskId === taskId) {
            liveKey = reqId;
            liveWaiter = waiter;
            break;
          }
        }
      }
      if (liveKey !== undefined && liveWaiter) {
        this.pendingConfirmations.delete(liveKey);
        liveWaiter.rejectOnDetach();
        return {
          kind: 'live',
          requestId: liveKey,
          taskId: liveWaiter.request.taskId,
          toolName: liveWaiter.request.toolName,
          title: liveWaiter.request.title
        };
      }
    }

    if (!options?.liveOnly) {
      return this.detachParkedConfirmationForTask(taskId, pendingRequestId);
    }
    return null;
  }

  /**
   * Coordinates with an in-flight parked `resolveConfirmation()` for `taskId` when `stopTask()`
   * runs concurrently:
   * - If `resolveConfirmation()` has not yet committed its audit, marks it stopped so it skips
   *   writing any `'allowed'`/`'declined'` audit and hands the entry to `stopTask()` to write the
   *   single authoritative `'stopped'` audit.
   * - If `resolveConfirmation()` has already committed its audit, returns `waitForCommitted` so
   *   `stopTask()` waits for the parked resume to finish before cancelling the task without writing
   *   a contradictory `'stopped'` confirm audit.
   */
  claimResolvingParkedConfirmationForStop(taskId: string): {
    detached: DetachedConfirmation | null;
    waitForCommitted?: Promise<void>;
  } {
    const inFlight = this.resolvingParkedConfirmations.get(taskId);
    if (!inFlight) {
      return { detached: null };
    }
    if (inFlight.auditCommitted) {
      return { detached: null, waitForCommitted: inFlight.settled.promise };
    }
    inFlight.claimedByStop = true;
    this.resolvingParkedConfirmations.delete(taskId);
    return {
      detached: {
        kind: 'parked',
        requestId: inFlight.entry.requestId,
        taskId,
        toolName: inFlight.entry.toolName,
        title: inFlight.entry.title,
        ...(inFlight.removeStarted ? { removeAlreadyInFlight: true } : {})
      }
    };
  }

  /**
   * Completes async session cleanup and `'stopped'` confirm audit logging for a parked
   * confirmation previously detached via `detachConfirmationForTask()`.
   */
  async finalizeDetachedConfirmation(detached: DetachedConfirmation, options?: { recordAudit?: boolean }): Promise<void> {
    if (detached.kind !== 'parked') {
      return;
    }
    if (!detached.removeAlreadyInFlight) {
      try {
        await this.configStore.removePendingConfirmation(detached.requestId);
      } catch {
        // Best-effort session cleanup.
      }
    }
    if (options?.recordAudit !== false) {
      await this.recordStopConfirmAudit(detached.taskId, detached.toolName, detached.title);
    }
  }

  /**
   * Reconciles `chrome.storage.session` and hydrated consent/confirmation state when cancelling a
   * parked `waiting_user_action` task after an MV3 Service Worker restart (where no live waiter exists).
   */
  async cancelSessionPendingForTask(taskId: string, pendingRequestId?: string): Promise<boolean> {
    if (!this.hydratedFromSession) {
      await this.hydrateFromSession();
    }

    // 1. Check hydrated consent queue first so session state and in-memory queue stay strictly in sync.
    const detachedConsent = this.detachParkedConsentForTask(taskId, pendingRequestId);
    if (detachedConsent) {
      await this.finalizeDetachedConsent(detachedConsent);
      return true;
    }

    // 2. Check hydrated parked confirmations (once hydratedFromSession === true, consentQueue and
    // parkedConfirmations are strictly authoritative; never read raw chrome.storage.session).
    const detachedConfirmation = this.detachParkedConfirmationForTask(taskId, pendingRequestId);
    if (detachedConfirmation) {
      await this.finalizeDetachedConfirmation(detachedConfirmation);
      return true;
    }

    return false;
  }

  async resolveConsent(input: { requestId?: string; providerId?: ProviderId; decision: ConsentPromptDecision }): Promise<{
    handledInMemory: boolean;
    taskIds: string[];
    sessionTaskIds?: string[];
    providerId?: ProviderId;
    requestId?: string;
  }> {
    if (!this.hydratedFromSession) {
      await this.hydrateFromSession();
    }

    const idx = this.consentQueue.findIndex(
      entry =>
        (input.requestId && entry.request.requestId === input.requestId) || (input.providerId && entry.providerId === input.providerId)
    );

    if (idx !== -1) {
      const [item] = this.consentQueue.splice(idx, 1);
      if (item) {
        const decisionToken = input.decision === 'allowed' || input.decision === 'declined' ? { decision: input.decision } : null;
        if (decisionToken) {
          this.resolvingConsentDecisions.set(item.providerId, decisionToken);
        }
        try {
          await this.configStore.removePendingConfirmation(item.request.requestId);
          const inMemoryTaskIds: string[] = [];
          const inMemorySet = new Set<string>();
          for (const waiter of item.waiters) {
            inMemoryTaskIds.push(waiter.taskId);
            inMemorySet.add(waiter.taskId);
          }
          const sessionOnlyTaskIds = [...item.sessionTaskIds].filter(id => !inMemorySet.has(id));

          if (input.decision === 'allowed' || input.decision === 'declined') {
            const nowDate = new Date(this.now());
            await this.configStore.setProviderConsent(item.providerId, input.decision, nowDate.toISOString());
            if (sessionOnlyTaskIds.length > 0 && item.waiters.size === 0) {
              const secrets = mergeSecrets(this.getKnownSecretsForTaskIds(sessionOnlyTaskIds), await this.loadConfiguredSecrets());
              const displayName = getProviderDisplayName(item.providerId);
              await this.recordAuditFn(
                createConfirmAuditEntry({
                  taskId: sessionOnlyTaskIds[0] ?? `consent:${item.providerId}`,
                  tool: 'ai_consent',
                  question: `Allow sending data to ${displayName}?`,
                  answer: input.decision,
                  time: nowDate,
                  secrets
                })
              );
            }
          }

          for (const waiter of item.waiters) {
            try {
              await waiter.resumeTask();
            } catch {
              // Task may already have been cancelled.
            }
            waiter.deferred.resolve(input.decision);
          }

          try {
            await this.promoteNextSessionConsentIfNeeded();
          } catch {
            // Best-effort promotion so a next-provider broadcast/storage error never aborts
            // resuming the already-approved task(s) for this provider.
          }
          const allTaskIds = [...new Set([...inMemoryTaskIds, ...sessionOnlyTaskIds])];
          return {
            handledInMemory: item.waiters.size > 0,
            taskIds: allTaskIds,
            sessionTaskIds: sessionOnlyTaskIds,
            providerId: item.providerId,
            requestId: item.request.requestId
          };
        } finally {
          if (decisionToken && this.resolvingConsentDecisions.get(item.providerId) === decisionToken) {
            this.resolvingConsentDecisions.delete(item.providerId);
          }
        }
      }
    }

    // Once hydratedFromSession === true, consentQueue is the sole authority for consents.
    // Never fall through to raw chrome.storage.session, which may hold a stale entry whose
    // removal is in flight from a concurrent stopTask() or resolveConsent().
    return { handledInMemory: false, taskIds: [], sessionTaskIds: [] };
  }

  getConsentQueueProviderIds(): ProviderId[] {
    return this.consentQueue.map(entry => entry.providerId);
  }
}

export class TaskService {
  private readonly db: WukongDatabase;
  private readonly configStore: ConfigStore;
  private readonly workspace: WorkspaceStore;
  private readonly providers: ProviderRegistry;
  private readonly sites: SiteRegistry;
  private readonly toolRegistry: ToolRegistry;
  private readonly broadcastFn: (event: BroadcastEvent) => Promise<void>;
  private readonly collectKnownCookiesFn: (hosts: readonly string[]) => Promise<readonly KnownCookie[]>;
  private readonly resolvePageContextFn?: (tabId?: number) => Promise<PageContext>;
  private readonly checkUserScripts?: () => Promise<boolean>;
  private readonly appInfo: TaskExportAppInfo;
  private readonly now: () => number;

  private readonly queue: JobQueue<StoredTaskRecord>;
  readonly interactionGate: InteractionGate;

  private readonly runtimePayloads = new Map<string, TaskRuntimePayload>();
  private readonly taskStartSecrets = new Map<string, readonly string[]>();
  private readonly taskObservedCookies = new Map<string, KnownCookie[]>();
  private readonly deletedTaskIds = new Set<string>();
  private readonly runningExecutions = new Map<string, Promise<void>>();
  private readonly lastPersistedAt = new Map<string, number>();
  private persistLocked = false;
  private readonly persistWaiters: Array<PromiseWithResolvers<void>> = [];
  private initPromise: Promise<void> | null = null;

  constructor(options: TaskServiceOptions) {
    this.db = options.db ?? getDefaultDatabase();
    this.configStore = options.configStore ?? new ConfigStore();
    this.workspace = options.workspace ?? new WorkspaceStore({ db: this.db });
    this.providers = options.providers;
    this.sites = options.sites;
    this.toolRegistry = options.toolRegistry;
    this.broadcastFn = options.broadcast ?? (event => defaultBroadcast(event));
    this.collectKnownCookiesFn = options.collectKnownCookies ?? (async () => []);
    this.resolvePageContextFn = options.resolvePageContext;
    this.checkUserScripts = options.checkUserScripts;
    this.appInfo = options.appInfo ?? { version: '0.1.0', platform: 'chrome-extension' };
    this.now = options.now ?? (() => Date.now());

    this.interactionGate = new InteractionGate({
      configStore: this.configStore,
      broadcast: this.broadcastFn,
      recordAudit: entry => this.recordAudit(entry),
      getTaskKnownSecrets: taskId => this.taskStartSecrets.get(taskId) ?? [],
      getTaskKnownCookies: async taskId => {
        const observed = this.taskObservedCookies.get(taskId) ?? [];
        const record = this.queue.get(taskId);
        const hosts = record?.touchedHosts ?? [];
        let queried: readonly KnownCookie[] = [];
        if (hosts.length > 0) {
          try {
            queried = await this.collectKnownCookiesFn(hosts);
          } catch {
            queried = [];
          }
        }
        if (observed.length === 0) {
          return queried;
        }
        const merged: KnownCookie[] = [];
        const seen = new Set<string>();
        for (const cookie of [...queried, ...observed]) {
          const key = `${cookie.name}\u0000${cookie.value}`;
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(cookie);
          }
        }
        return merged;
      },
      now: this.now
    });

    this.queue = new JobQueue<StoredTaskRecord>({
      concurrency: options.concurrency,
      maxQueued: options.maxQueued,
      alarmsApi: options.alarmsApi,
      now: this.now,
      runner: (task, helpers) => this.executeTask(task, helpers),
      onTransition: (task, opts) => this.handleTaskTransition(task, opts)
    });
  }

  /** Initializes TaskService by loading persisted IDB tasks and reconciling pending session gates. */
  initialize(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInitialize();
    }
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    await this.db.open();
    const persisted = (await this.db.getAllRecords('tasks')) as StoredTaskRecord[];
    const rawPendingSession = await this.configStore.getPendingConfirmations();
    const { valid: sanitizedSession, corruptKeys } = sanitizePendingSessionMap(rawPendingSession);
    for (const key of corruptKeys) {
      try {
        await this.configStore.removePendingConfirmation(key);
      } catch {
        // Best-effort removal of corrupt session entries.
      }
    }

    const reconciled: StoredTaskRecord[] = [];
    const activeWaitingByRequestId = new Map<string, Set<string>>();
    const timestamp = this.now();
    let configuredSecrets: string[] | null = null;
    const getSecretsOnce = async (): Promise<string[]> => {
      if (configuredSecrets === null) {
        configuredSecrets = await this.loadConfiguredSecrets();
      }
      return configuredSecrets;
    };

    // Pass 1 (IDB -> session): cancel waiting_user_action tasks missing a valid session entry.
    for (const task of persisted) {
      if (task.status === 'waiting_user_action') {
        const reqId = typeof task.pendingRequestId === 'string' && task.pendingRequestId.length > 0 ? task.pendingRequestId : undefined;
        const matchedEntry = reqId && Object.hasOwn(sanitizedSession, reqId) ? sanitizedSession[reqId] : undefined;
        const hasSessionPending = Boolean(matchedEntry && (matchedEntry.entryType === 'consent' || matchedEntry.taskId === task.id));
        if (!hasSessionPending) {
          // Browser closed and cleared chrome.storage.session -> never leave orphaned task stuck!
          const secrets = await getSecretsOnce();
          const safePageUrl = task.summary.pageUrl ? redactUrlQuerySecrets(task.summary.pageUrl, secrets) : undefined;
          const safePageTitle = task.summary.pageTitle ? redactAuditText(task.summary.pageTitle, { secrets }) : undefined;
          task.status = 'cancelled';
          task.phase = 'interrupted';
          task.statusText = 'Interrupted by browser restart.';
          task.error = 'Interrupted by browser restart.';
          task.pendingRequestId = undefined;
          task.updatedAt = timestamp;
          task.completedAt = timestamp;
          task.summary = {
            ...task.summary,
            ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
            ...(safePageTitle ? { pageTitle: safePageTitle } : {}),
            status: 'stopped',
            error: 'Interrupted by browser restart.',
            updatedAt: new Date(timestamp).toISOString(),
            finishedAt: new Date(timestamp).toISOString()
          };
          await this.persistTask(task, { durable: true });
          reconciled.push(task);
          continue;
        }
        if (reqId) {
          let group = activeWaitingByRequestId.get(reqId);
          if (!group) {
            group = new Set<string>();
            activeWaitingByRequestId.set(reqId, group);
          }
          group.add(task.id);
        }
      }
      reconciled.push(task);
    }

    // Pass 2 (session -> IDB): prune ghost session entries referencing terminal/missing IDB tasks
    // and scrub all surviving session entries against currently configured secrets.
    const reconciledSession = Object.create(null) as Record<string, PendingConfirmationState>;
    let removedDisplayedConsentHead = false;

    for (const [requestId, entry] of Object.entries(sanitizedSession)) {
      if (entry.entryType === 'consent') {
        const originalTaskIds = sanitizeTaskIds(entry.taskIds, entry.taskId);
        const linkedWaiting = activeWaitingByRequestId.get(requestId);
        const mergedIds = linkedWaiting ? [...new Set([...originalTaskIds, ...linkedWaiting])] : originalTaskIds;
        const survivingTaskIds = mergedIds.filter(id => linkedWaiting?.has(id) ?? false);
        if (survivingTaskIds.length === 0) {
          if (entry.displayed === true) {
            removedDisplayedConsentHead = true;
          }
          try {
            await this.configStore.removePendingConfirmation(requestId);
          } catch {
            // Best-effort ghost session removal.
          }
          continue;
        }
        const firstSurviving = survivingTaskIds[0] ?? entry.taskId;
        const trimmed =
          survivingTaskIds.length !== originalTaskIds.length
          || entry.taskId !== firstSurviving
          || survivingTaskIds.some((id, idx) => originalTaskIds[idx] !== id);
        const candidateEntry: PendingConfirmationState = trimmed
          ? {
              ...entry,
              taskId: firstSurviving,
              taskIds: survivingTaskIds
            }
          : entry;
        const nextEntry = redactPendingSessionState(candidateEntry, await getSecretsOnce());
        if (trimmed || pendingSessionStateChanged(candidateEntry, nextEntry)) {
          try {
            await this.configStore.upsertPendingConfirmation(nextEntry);
          } catch {
            // Best-effort trim/redaction persistence.
          }
        }
        reconciledSession[requestId] = nextEntry;
        continue;
      }

      const linkedWaiting = activeWaitingByRequestId.get(requestId);
      const isConfirmationActive = linkedWaiting?.has(entry.taskId) === true;
      if (!isConfirmationActive) {
        try {
          await this.configStore.removePendingConfirmation(requestId);
        } catch {
          // Best-effort ghost confirmation removal.
        }
        continue;
      }
      const rawEntry =
        isPlainRecord(rawPendingSession) && Object.hasOwn(rawPendingSession, requestId) ? rawPendingSession[requestId] : undefined;
      const hadExtraTaskIds = isPlainRecord(rawEntry) && rawEntry.taskIds !== undefined;
      const nextEntry = redactPendingSessionState(entry, await getSecretsOnce());
      if (hadExtraTaskIds || pendingSessionStateChanged(entry, nextEntry)) {
        try {
          await this.configStore.upsertPendingConfirmation(nextEntry);
        } catch {
          // Best-effort redaction/normalization persistence.
        }
      }
      reconciledSession[requestId] = nextEntry;
    }

    // Hydrate surviving session consent prompts BEFORE restoring/pumping queue tasks so new
    // providers preserve strict cross-provider FIFO ordering and non-colliding queueOrder.
    await this.interactionGate.hydrateFromSession(reconciledSession);
    const survivingConsents = Object.values(reconciledSession).filter(entry => entry.entryType === 'consent');
    const needsHeadPromotion =
      removedDisplayedConsentHead || (survivingConsents.length > 0 && !survivingConsents.some(entry => entry.displayed === true));
    if (needsHeadPromotion) {
      try {
        await this.interactionGate.promoteNextSessionConsentIfNeeded();
      } catch {
        // Best-effort promotion of next surviving provider after pruning a ghost/corrupt head.
      }
    }
    await this.queue.restore(reconciled);
  }

  async handleAlarm(alarm: { name: string }): Promise<boolean> {
    await this.initialize();
    return this.queue.handleAlarm(alarm);
  }

  async waitForIdle(): Promise<void> {
    await this.queue.waitForIdle();
  }

  async recordAudit(entry: AuditLogEntry): Promise<void> {
    await this.db.putRecord('auditLog', entry);
  }

  async startTask(input: StartTaskInput): Promise<StoredTaskRecord> {
    await this.initialize();

    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      throw new TaskServiceError('INVALID_STATE', 'Prompt must not be empty.');
    }

    // Client request idempotency check.
    if (input.clientRequestId) {
      const existing = this.queue.listAll().find(t => t.clientRequestId === input.clientRequestId && t.status !== 'cancelled');
      if (existing) {
        return existing;
      }
    }

    const conversationId = input.conversationId ?? crypto.randomUUID();
    const resourceKey = `conversation:${conversationId}`;

    if (this.queue.hasActiveForResource(resourceKey)) {
      throw new TaskServiceError('CONVERSATION_BUSY', 'An agent task is already running in this conversation.');
    }

    const config = await this.configStore.loadConfig();
    const secrets = collectSecretsFromConfig(config);
    const limits = snapshotLimits(config);

    // Resolve model selection (explicit override -> agent role -> summary fallback).
    let providerId = input.providerId;
    let modelId = input.modelId;
    let supportsImageInput = input.supportsImageInput;

    if (!providerId || !modelId) {
      const resolved = await this.providers.resolveRole('agent', config);
      if (resolved.selection) {
        providerId = resolved.selection.providerId;
        modelId = resolved.selection.modelId;
        supportsImageInput = supportsImageInput ?? resolved.supportsImageInput;
      } else {
        throw new TaskServiceError(
          'MODEL_NOT_CONFIGURED',
          'No AI model is configured for the Agent role. Configure a provider in Settings.'
        );
      }
    } else if (supportsImageInput === undefined) {
      supportsImageInput = this.providers.supportsImageInput(providerId, modelId);
    }

    const pageContext =
      input.pageContext ?? (this.resolvePageContextFn ? await this.resolvePageContextFn(input.tabId) : defaultPageContext(input.tabId));
    const resolvedTabId = input.tabId ?? pageContext.tabId;

    const taskId = crypto.randomUUID();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const pageCookies = await this.collectPageContextCookies(pageContext);
    const safePageUrl = pageContext.url ? redactUrlQuerySecrets(pageContext.url, secrets, pageCookies) : undefined;
    const safePageTitle = pageContext.title ? redactAuditText(pageContext.title, { secrets, cookies: pageCookies }) : undefined;

    const summary: AgentRunSummary = {
      id: taskId,
      taskId,
      ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
      prompt: trimmedPrompt,
      status: 'running',
      origin: input.origin ?? 'typed',
      providerId,
      modelId,
      ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
      ...(safePageTitle ? { pageTitle: safePageTitle } : {}),
      stepCount: 0,
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const record: StoredTaskRecord = {
      id: taskId,
      conversationId,
      resourceKey,
      ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
      status: 'queued',
      phase: 'queued',
      statusText: 'Queued',
      limits,
      summary,
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: pageContext.host ? [pageContext.host.toLowerCase()] : [],
      createdAt: nowMs,
      updatedAt: nowMs,
      startedAt: 0,
      completedAt: 0
    };

    // Keep transient runtime callbacks & metadata strictly in memory (NEVER persisted to IDB).
    this.runtimePayloads.set(taskId, {
      pageContext,
      forumPromptContext: input.forumPromptContext,
      siteReadingStateLines: input.siteReadingStateLines,
      matchingScripts: input.matchingScripts,
      hasSiteNotes: input.hasSiteNotes,
      pageToolsSummary: input.pageToolsSummary,
      voiceContextLines: input.voiceContextLines,
      attachedContextBlock: input.attachedContextBlock,
      attachedContentSources: input.attachedContentSources,
      repairTarget: input.repairTarget,
      providerId,
      modelId,
      supportsImageInput,
      capturePageSnapshot: input.capturePageSnapshot,
      captureScreenshot: input.captureScreenshot
    });
    this.taskStartSecrets.set(taskId, secrets);
    this.recordTaskObservedCookies(taskId, pageCookies);

    try {
      await this.queue.enqueue(record);
      return record;
    } catch (error: unknown) {
      this.runtimePayloads.delete(taskId);
      this.taskStartSecrets.delete(taskId);
      this.taskObservedCookies.delete(taskId);
      throw error;
    }
  }

  async enqueueFromVoice(prompt: string, tabId?: number): Promise<{ taskId: string }> {
    const record = await this.startTask({ prompt, tabId, origin: 'voice' });
    return { taskId: record.id };
  }

  async stopTask(taskId: string, reason = 'Stopped by user.'): Promise<boolean> {
    await this.initialize();
    const existing = this.queue.get(taskId);
    const isRunning = this.queue.isRunning(taskId);
    const isTerminalOrMissing =
      !existing || existing.status === 'completed' || existing.status === 'failed' || existing.status === 'cancelled';
    const wasWaitingParked = existing?.status === 'waiting_user_action' && !isRunning;
    const pendingRequestId = existing?.pendingRequestId;

    if (isTerminalOrMissing) {
      // Never write a forged 'stopped' confirm audit for a terminal or missing task.
      // Silently clean up any orphaned parked confirmation(s) if present.
      let orphaned = this.interactionGate.detachConfirmationForTask(taskId, undefined, { parkedOnly: true });
      while (orphaned) {
        await this.interactionGate.finalizeDetachedConfirmation(orphaned, { recordAudit: false });
        orphaned = this.interactionGate.detachConfirmationForTask(taskId, undefined, { parkedOnly: true });
      }
      return false;
    }

    // Synchronously detach any parked consent entry from consentQueue AND any live or parked tool
    // confirmation for this task BEFORE awaiting queue.cancel(), so concurrent resolveConsent(),
    // resolveConfirmation(), or stopTask() calls in the same turn never observe or promote it.
    const detachedConsent = wasWaitingParked ? this.interactionGate.detachParkedConsentForTask(taskId, pendingRequestId) : null;
    let detachedConfirmation = isRunning
      ? this.interactionGate.detachConfirmationForTask(taskId, pendingRequestId, { liveOnly: true })
      : wasWaitingParked
        ? this.interactionGate.detachConfirmationForTask(taskId, pendingRequestId, { parkedOnly: true })
        : null;
    let waitForCommittedParkedResolve: Promise<void> | undefined;
    if (wasWaitingParked && !detachedConsent && !detachedConfirmation) {
      const claimed = this.interactionGate.claimResolvingParkedConfirmationForStop(taskId);
      detachedConfirmation = claimed.detached;
      waitForCommittedParkedResolve = claimed.waitForCommitted;
    }

    if (waitForCommittedParkedResolve) {
      await waitForCommittedParkedResolve;
    }

    let cancelled = false;
    try {
      cancelled = await this.queue.cancel(taskId, reason);
    } finally {
      if (detachedConsent) {
        await this.interactionGate.finalizeDetachedConsent(detachedConsent);
      }
      if (detachedConfirmation?.kind === 'parked') {
        await this.interactionGate.finalizeDetachedConfirmation(detachedConfirmation, {
          recordAudit: cancelled || existing.status === 'cancelled'
        });
      }
    }

    if (cancelled) {
      this.runtimePayloads.delete(taskId);
      if (wasWaitingParked && !detachedConsent && !detachedConfirmation && !waitForCommittedParkedResolve) {
        await this.interactionGate.cancelSessionPendingForTask(taskId, pendingRequestId);
      }
    }
    return cancelled;
  }

  /** Cancels all active tasks targeting a provider (used when user withdraws provider consent). */
  async cancelTasksForProvider(providerId: ProviderId, reason?: string): Promise<number> {
    await this.initialize();
    const displayName = getProviderDisplayName(providerId);
    const cancelReason = reason ?? `Consent for ${displayName} was withdrawn.`;
    let count = 0;

    for (const task of this.queue.listAll()) {
      if (
        (task.status === 'queued' || task.status === 'running' || task.status === 'waiting_user_action')
        && task.summary.providerId === providerId
      ) {
        const stopped = await this.stopTask(task.id, cancelReason);
        if (stopped) {
          count += 1;
        }
      }
    }
    return count;
  }

  async resolveConfirmation(requestId: string, allow: boolean, forTask = false): Promise<{ ok: boolean; taskId?: string }> {
    await this.initialize();
    const canResolveParked = (parked: PendingConfirmationState): boolean => {
      const candidate = this.queue.get(parked.taskId);
      return Boolean(
        candidate
          && candidate.status === 'waiting_user_action'
          && !this.queue.isRunning(candidate.id)
          && candidate.pendingRequestId === requestId
      );
    };

    const outcome = await this.interactionGate.resolveConfirmation(requestId, allow, {
      forTask,
      canResolveParked,
      commitParked: async parked => {
        const task = this.queue.get(parked.taskId);
        if (task?.status !== 'waiting_user_action' || this.queue.isRunning(task.id) || task.pendingRequestId !== requestId) {
          return false;
        }
        task.pendingRequestId = undefined;
        if (task.checkpoint) {
          task.checkpoint.resolvedDecision = { requestId, allow };
        }
        await this.queue.resume(task.id, {
          pendingRequestId: undefined,
          ...(task.checkpoint ? { checkpoint: task.checkpoint } : {})
        });
        return true;
      }
    });
    if (outcome.handledInMemory || outcome.taskId) {
      return { ok: true, taskId: outcome.taskId };
    }

    return { ok: false };
  }

  async resolveConsent(input: {
    requestId?: string;
    providerId?: ProviderId;
    decision: ConsentPromptDecision;
  }): Promise<{ ok: boolean; taskIds: string[] }> {
    await this.initialize();
    const outcome = await this.interactionGate.resolveConsent(input);

    // Collect any parked post-SW-restart waiting_user_action tasks matching the resolved requestId
    // (covers both pure post-SW-restart resolution AND mixed live + parked coalesced tasks).
    const waitingIds = new Set<string>(outcome.handledInMemory ? (outcome.sessionTaskIds ?? []) : outcome.taskIds);
    if (outcome.requestId) {
      for (const candidate of this.queue.listAll()) {
        if (
          candidate.status === 'waiting_user_action'
          && !this.queue.isRunning(candidate.id)
          && candidate.pendingRequestId === outcome.requestId
        ) {
          waitingIds.add(candidate.id);
        }
      }
    }

    if (outcome.handledInMemory && waitingIds.size === 0) {
      return { ok: true, taskIds: outcome.taskIds };
    }

    if (!outcome.handledInMemory && waitingIds.size === 0) {
      return { ok: false, taskIds: [] };
    }

    const resolvedIds: string[] = [];
    for (const taskId of waitingIds) {
      const task = this.queue.get(taskId);
      if (task?.status !== 'waiting_user_action' || this.queue.isRunning(taskId)) {
        continue;
      }
      resolvedIds.push(taskId);
      task.pendingRequestId = undefined;
      if (input.decision === 'allowed') {
        await this.queue.resume(taskId, { pendingRequestId: undefined });
      } else {
        const providerLabel = getProviderDisplayName(outcome.providerId);
        await this.queue.cancel(taskId, `Consent for ${providerLabel} was ${input.decision}.`);
      }
    }

    const mergedIds = outcome.handledInMemory
      ? [...new Set([...outcome.taskIds, ...resolvedIds])]
      : resolvedIds.length > 0
        ? resolvedIds
        : [...waitingIds];
    return { ok: true, taskIds: mergedIds };
  }

  async listPendingConfirmations(): Promise<PendingConfirmationState[]> {
    // Reconcile first: on a cold wake the session may still hold entries for terminal or missing tasks.
    await this.initialize();
    const rawMap = await this.configStore.getPendingConfirmations();
    const { valid } = sanitizePendingSessionMap(rawMap);
    const freshSecrets = await this.loadConfiguredSecrets();
    return Object.values(valid)
      .map(entry => {
        const taskIds = sanitizeTaskIds(entry.taskIds, entry.taskId);
        const knownSecrets: string[] = [];
        for (const id of taskIds) {
          const start = this.taskStartSecrets.get(id);
          if (start?.length) {
            knownSecrets.push(...start);
          }
        }
        return redactPendingSessionState(entry, mergeSecrets(knownSecrets, freshSecrets));
      })
      .sort((a, b) => {
        const orderDiff = (a.queueOrder ?? Number.MAX_SAFE_INTEGER) - (b.queueOrder ?? Number.MAX_SAFE_INTEGER);
        return orderDiff !== 0 ? orderDiff : compareAscii(a.createdAt, b.createdAt);
      });
  }

  async getTask(taskId: string): Promise<StoredTaskRecord | undefined> {
    await this.initialize();
    const inMemory = this.queue.get(taskId);
    if (inMemory) {
      return inMemory;
    }
    return (await this.db.getRecord('tasks', taskId)) as StoredTaskRecord | undefined;
  }

  /** "Group tabs" on a finished run, right after the panel was granted `tabGroups`. */
  async groupRunTabs(taskId: string): Promise<void> {
    const task = await this.getFinishedTask(taskId);
    if (!task) {
      return;
    }
    let groupId = task.summary.tabGroupId;
    for (const tabId of task.summary.openedTabIds ?? []) {
      groupId = await groupRunTab(tabId, groupId, runGroupTitle(task.summary.prompt));
    }
    await this.saveFinishedSummary(task, { ...task.summary, ...(groupId !== undefined ? { tabGroupId: groupId } : {}) });
  }

  /** "Close tabs" on a finished run: closes the tabs it opened that are still in its group. */
  async closeRunTabs(taskId: string): Promise<void> {
    const task = await this.getFinishedTask(taskId);
    if (!task) {
      return;
    }
    const { openedTabIds, tabGroupId, ...rest } = task.summary;
    await closeRunTabs(openedTabIds ?? [], tabGroupId);
    await this.saveFinishedSummary(task, rest);
  }

  private async getFinishedTask(taskId: string): Promise<StoredTaskRecord | undefined> {
    const task = await this.getTask(taskId);
    return task && isTerminalStatus(task.status) && !this.deletedTaskIds.has(taskId) ? task : undefined;
  }

  private async saveFinishedSummary(task: StoredTaskRecord, summary: AgentRunSummary): Promise<void> {
    task.summary = summary;
    await this.persistTask(task, { durable: true });
    await this.broadcastFn({ action: 'taskUpdated', task: { ...summary } });
  }

  async listTasks(limit = 50): Promise<StoredTaskRecord[]> {
    await this.initialize();
    const all = (await this.db.getAllRecords('tasks')) as StoredTaskRecord[];
    return all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(1, limit));
  }

  async deleteTask(taskId: string): Promise<boolean> {
    await this.initialize();
    const existing = await this.getTask(taskId);
    if (!existing) {
      return false;
    }

    this.deletedTaskIds.add(taskId);

    if (existing.status === 'queued' || existing.status === 'running' || existing.status === 'waiting_user_action') {
      await this.stopTask(taskId, 'Deleted by user.');
    }

    const inFlight = this.runningExecutions.get(taskId);
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        // Ignore cancellation errors while waiting for runner cleanup.
      }
    }

    // Wait for JobQueue.startTask() to finish setting terminal status and removing taskId from `running`
    // so evictTerminal() removes it from memory immediately and getTask(taskId) returns undefined.
    await this.queue.waitForTaskSettled(taskId);

    await this.runPersistSerialized(async () => {
      this.runtimePayloads.delete(taskId);
      this.taskStartSecrets.delete(taskId);
      this.taskObservedCookies.delete(taskId);
      this.lastPersistedAt.delete(taskId);
      this.queue.evictTerminal(taskId);
      await this.db.deleteRecord('tasks', taskId);
    });

    return true;
  }

  async getConversation(conversationId: string): Promise<ConversationRecord | undefined> {
    await this.initialize();
    return (await this.db.getRecord('conversations', conversationId)) as ConversationRecord | undefined;
  }

  async listConversations(limit = 50): Promise<ConversationRecord[]> {
    await this.initialize();
    const all = (await this.db.getAllRecords('conversations')) as ConversationRecord[];
    return all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(1, limit));
  }

  async deleteConversation(conversationId: string): Promise<void> {
    await this.initialize();
    await this.db.deleteRecord('conversations', conversationId);
  }

  async setConversationKept(conversationId: string, kept: boolean): Promise<boolean> {
    await this.initialize();
    return setConversationKept(this.db, conversationId, kept);
  }

  /** History retention: drops old conversations, never kept ones, `openIds`, or those with work queued or running. */
  async pruneConversations(retentionDays: number, openIds: readonly string[] = []): Promise<string[]> {
    await this.initialize();
    return pruneConversations(this.db, { retentionDays, now: this.now(), protectedIds: this.protectedConversationIds(openIds) });
  }

  /** How many conversations `pruneConversations` would delete now. */
  async countExpiredConversations(retentionDays: number, openIds: readonly string[] = []): Promise<number> {
    await this.initialize();
    return countExpiredConversations(this.db, { retentionDays, now: this.now(), protectedIds: this.protectedConversationIds(openIds) });
  }

  private protectedConversationIds(openIds: readonly string[]): Set<string> {
    const protectedIds = new Set(openIds);
    for (const task of this.queue.listAll()) {
      if (task.conversationId && !isTerminalStatus(task.status)) {
        protectedIds.add(task.conversationId);
      }
    }
    return protectedIds;
  }

  async listSavedAnswers(limit = MAX_SAVED_ANSWERS): Promise<SavedAnswerRecord[]> {
    await this.initialize();
    const all = (await this.db.getAllRecords('savedAnswers')) as SavedAnswerRecord[];
    return all.sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.max(1, limit));
  }

  async deleteSavedAnswer(answerId: string): Promise<void> {
    await this.initialize();
    await this.db.deleteRecord('savedAnswers', answerId);
  }

  async exportTask(
    taskId: string,
    overrides: Partial<Omit<BuildTaskExportOptions, 'app'>> & { app?: TaskExportAppInfo } = {}
  ): Promise<TaskExportArtifact> {
    await this.initialize();
    const record = await this.getTask(taskId);
    if (!record?.exportTrace) {
      throw new TaskExportError('NOT_FOUND', `Task '${taskId}' not found or has no exportable trace.`);
    }

    const config = await this.configStore.loadConfig();
    const secrets = overrides.secrets ?? collectSecretsFromConfig(config);
    let cookies: readonly KnownCookie[] | null;
    if (overrides.cookies !== undefined) {
      cookies = overrides.cookies;
    } else {
      try {
        const queried = await this.collectKnownCookiesFn(record.touchedHosts);
        const observed = this.taskObservedCookies.get(taskId) ?? [];
        if (observed.length === 0) {
          cookies = queried;
        } else {
          const merged: KnownCookie[] = [];
          const seen = new Set<string>();
          for (const cookie of [...queried, ...observed]) {
            const key = `${cookie.name}\u0000${cookie.value}`;
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(cookie);
            }
          }
          cookies = merged;
        }
      } catch {
        cookies = null;
      }
    }

    return buildTaskExport(record.exportTrace as TaskExportTraceInput, {
      app: overrides.app ?? this.appInfo,
      secrets,
      cookies,
      now: overrides.now ?? (() => new Date(this.now())),
      maxBytes: overrides.maxBytes
    });
  }

  private async executeTask(task: StoredTaskRecord, helpers: JobRunHelpers<StoredTaskRecord>): Promise<Partial<StoredTaskRecord>> {
    const executionDeferred = Promise.withResolvers<void>();
    this.runningExecutions.set(task.id, executionDeferred.promise);
    const runtime = this.runtimePayloads.get(task.id);
    try {
      const config = await this.configStore.loadConfig();
      const secrets = mergeSecrets(this.taskStartSecrets.get(task.id), collectSecretsFromConfig(config));
      this.taskStartSecrets.set(task.id, secrets);

      let providerId = runtime?.providerId ?? task.summary.providerId;
      let modelId = runtime?.modelId ?? task.summary.modelId;
      let supportsImageInput = runtime?.supportsImageInput;

      if (!providerId || !modelId) {
        const resolved = await this.providers.resolveRole('agent', config);
        if (!resolved.selection) {
          throw new TaskServiceError('MODEL_NOT_CONFIGURED', 'No AI model is configured for the Agent role.');
        }
        providerId = resolved.selection.providerId;
        modelId = resolved.selection.modelId;
        supportsImageInput = resolved.supportsImageInput;
      } else if (supportsImageInput === undefined) {
        supportsImageInput = this.providers.supportsImageInput(providerId, modelId);
      }

      const existingConversation = (await this.db.getRecord('conversations', task.conversationId)) as ConversationRecord | undefined;
      const pageContext: PageContext =
        runtime?.pageContext
        ?? (this.resolvePageContextFn
          ? await this.resolvePageContextFn(task.tabId)
          : {
              ...(task.tabId !== undefined ? { tabId: task.tabId } : {}),
              url: task.summary.pageUrl ?? existingConversation?.pageUrl ?? '',
              title: task.summary.pageTitle ?? existingConversation?.pageTitle ?? '',
              host: existingConversation?.host ?? deriveSiteUrlAndHost(task.summary.pageUrl).host,
              kind: 'ordinaryPage'
            });

      const onConsentRequired: ConsentPromptHandler = async (consentReq, consentSignal) =>
        this.interactionGate.requestConsent(task.id, consentReq, {
          // Compose consentSignal with helpers.signal so JobQueue.cancel()'s synchronous abort on
          // helpers.signal detaches this live consent waiter synchronously even when AIConsentGate
          // passes its own sharedController.signal.
          signal:
            consentSignal && consentSignal !== helpers.signal
              ? AbortSignal.any([consentSignal, helpers.signal])
              : (consentSignal ?? helpers.signal),
          suspendTask: async (requestId, displayName) => {
            await helpers.suspend({
              phase: 'waiting_consent',
              statusText: `Waiting for permission to use ${displayName}…`,
              pendingRequestId: requestId
            });
          },
          resumeTask: async () => {
            await helpers.resumeFromSuspend({
              phase: 'running',
              statusText: 'Running…',
              pendingRequestId: undefined
            });
          }
        });

      const askConfirmation = async (confirmInput: ToolConfirmationInput): Promise<boolean> =>
        this.interactionGate.askConfirmation(task.id, confirmInput, {
          signal: helpers.signal,
          suspendTask: async (requestId, safeTitle) => {
            await helpers.suspend({
              phase: 'waiting_confirmation',
              statusText: safeTitle,
              pendingRequestId: requestId
            });
          },
          resumeTask: async () => {
            await helpers.resumeFromSuspend({
              phase: 'running',
              statusText: 'Running…',
              pendingRequestId: undefined
            });
          }
        });

      if (config.general.agentGoldEdge && task.tabId !== undefined) {
        await setGoldEdge(task.tabId, true);
      }
      const result = await runAgentLoop({
        userScriptsAvailable: await this.checkUserScripts?.().catch(() => undefined),
        taskId: task.id,
        conversationId: task.conversationId,
        prompt: task.summary.prompt,
        origin: task.summary.origin,
        tabId: task.tabId,
        providerId,
        modelId,
        supportsImageInput,
        config,
        limits: task.limits,
        pageContext,
        lastContextUrl: existingConversation?.lastContextUrl,
        forumPromptContext: runtime?.forumPromptContext,
        siteReadingStateLines: runtime?.siteReadingStateLines,
        matchingScripts: runtime?.matchingScripts,
        hasSiteNotes: runtime?.hasSiteNotes,
        pageToolsSummary: runtime?.pageToolsSummary,
        voiceContextLines: runtime?.voiceContextLines,
        attachedContextBlock: runtime?.attachedContextBlock,
        attachedContentSources: runtime?.attachedContentSources,
        repairTarget: runtime?.repairTarget,
        initialHistory: existingConversation?.messages,
        initialSteps: task.steps,
        checkpoint: task.checkpoint,
        signal: helpers.signal,
        db: this.db,
        configStore: this.configStore,
        workspace: this.workspace,
        providers: this.providers,
        sites: this.sites,
        toolRegistry: this.toolRegistry,
        askConfirmation,
        onConsentRequired,
        recordAudit: entry => this.recordAudit(entry),
        broadcast: this.broadcastFn,
        collectKnownSecrets: () => secrets,
        collectKnownCookies: this.collectKnownCookiesFn,
        registerKnownCookies: observed => {
          this.recordTaskObservedCookies(task.id, observed);
        },
        capturePageSnapshot: runtime?.capturePageSnapshot,
        captureScreenshot: runtime?.captureScreenshot,
        resolvePageContext: this.resolvePageContextFn,
        onTextDelta: async (delta, stepIndex) => {
          if (this.deletedTaskIds.has(task.id)) {
            return;
          }
          await this.broadcastFn({
            action: 'taskStream',
            taskId: task.id,
            delta,
            stepIndex
          });
        },
        onStepCompleted: async (step, usage) => {
          const existingIdx = task.steps.findIndex(s => s.stepNumber === step.stepNumber);
          if (existingIdx !== -1) {
            task.steps[existingIdx] = step;
          } else {
            task.steps.push(step);
          }
          task.summary = {
            ...task.summary,
            stepCount: step.stepNumber,
            usage,
            updatedAt: new Date(this.now()).toISOString()
          };
          await helpers.report(
            {
              steps: task.steps,
              summary: task.summary
            },
            { durable: false }
          );
        },
        ...(task.summary.origin === 'voice'
          ? {
              onActionStarted: (stepNumber: number, action: string): void => {
                task.startedActions = { ...task.startedActions, [stepNumber]: action };
              }
            }
          : {}),
        onCheckpoint: async checkpoint => {
          await helpers.report({ checkpoint }, { durable: true });
        },
        onTabOpened: async tabId => {
          const groupId = await groupRunTab(tabId, task.summary.tabGroupId, runGroupTitle(task.summary.prompt));
          task.summary = {
            ...task.summary,
            openedTabIds: [...(task.summary.openedTabIds ?? []), tabId],
            ...(groupId !== undefined ? { tabGroupId: groupId } : {})
          };
          await helpers.report({ summary: task.summary }, { durable: false });
        },
        now: () => new Date(this.now())
      });

      const finishedMs = this.now();
      const finishedIso = new Date(finishedMs).toISOString();
      const finalSecrets = mergeSecrets(secrets, await this.loadConfiguredSecrets());
      const pageCookies = await this.collectPageContextCookies(pageContext);
      this.recordTaskObservedCookies(task.id, pageCookies);
      const observedCookies = this.taskObservedCookies.get(task.id) ?? [];
      const auditCookies: KnownCookie[] = [];
      const seenAuditCookieKeys = new Set<string>();
      for (const cookie of [...pageCookies, ...observedCookies]) {
        const key = `${cookie.name}\u0000${cookie.value}`;
        if (!seenAuditCookieKeys.has(key)) {
          seenAuditCookieKeys.add(key);
          auditCookies.push(cookie);
        }
      }
      const safePageUrl = pageContext.url ? redactUrlQuerySecrets(pageContext.url, finalSecrets, auditCookies) : undefined;
      const safePageTitle = pageContext.title
        ? redactAuditText(pageContext.title, { secrets: finalSecrets, cookies: auditCookies })
        : undefined;
      const safeError = result.error ? redactAuditText(result.error, { secrets: finalSecrets, cookies: auditCookies }) : undefined;

      const updatedSummary: AgentRunSummary = {
        ...task.summary,
        ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
        ...(safePageTitle ? { pageTitle: safePageTitle } : {}),
        status: result.status,
        stepCount: result.stepCount,
        usage: result.usage,
        ...(result.answer ? { answer: result.answer } : {}),
        ...(safeError ? { error: safeError } : {}),
        ...(result.sources.length > 0 ? { sources: result.sources } : {}),
        ...(result.nextSteps ? { nextSteps: result.nextSteps } : {}),
        updatedAt: finishedIso,
        finishedAt: finishedIso
      };

      // Skip persisting conversation or saved answers if the task was deleted while running.
      if (!this.deletedTaskIds.has(task.id)) {
        // Persist updated conversation history (numeric updatedAt for IDB index!).
        // D13: Always scrub site cookies from persisted conversation records even when agentShareCookieValues is ON.
        const persistedMessages = redactMessagesForPersistence(result.messages, finalSecrets, auditCookies);
        const safeLastContextUrl =
          safePageUrl
          || (existingConversation?.lastContextUrl
            ? redactUrlQuerySecrets(existingConversation.lastContextUrl, finalSecrets, auditCookies)
            : undefined);
        const conversationRecord: ConversationRecord = {
          id: task.conversationId,
          ...(task.tabId !== undefined ? { tabId: task.tabId } : {}),
          ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
          ...(safePageTitle ? { pageTitle: safePageTitle } : {}),
          ...(pageContext.host ? { host: pageContext.host } : {}),
          lastContextUrl: safeLastContextUrl,
          messages: persistedMessages,
          lastTaskId: task.id,
          createdAt: existingConversation?.createdAt ?? task.createdAt,
          updatedAt: finishedMs
        };
        // One transaction: a Keep pressed while this run was going stays.
        await putConversationKeepingFlag(this.db, conversationRecord);

        // Saved Answers auto-save: ONLY on completed runs with >=1 cited MD link OR >=200 trimmed chars!
        if (result.status === 'completed') {
          const citedCount = result.sources.filter(s => s.cited !== false).length;
          if (shouldAutoSaveAnswer(result.answer, citedCount)) {
            const { host, siteUrl } = deriveSiteUrlAndHost(pageContext.url, runtime?.forumPromptContext?.siteUrl ?? result.forumSiteUrl);
            const savedRecord: SavedAnswerRecord = {
              id: crypto.randomUUID(),
              taskId: task.id,
              conversationId: task.conversationId,
              host,
              siteUrl,
              ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
              ...(safePageTitle ? { pageTitle: safePageTitle } : {}),
              prompt: task.summary.prompt,
              answer: result.answer.trim(),
              sources: result.sources.slice(0, AGENT_LOOP_LIMITS.maxSavedSources),
              providerId,
              modelId,
              createdAt: finishedMs
            };
            await this.saveAnswerWithCap(savedRecord);
          }
        }
      }

      const lifecycleStatus =
        result.status === 'completed' || result.status === 'stepLimitReached'
          ? 'completed'
          : result.status === 'stopped'
            ? 'cancelled'
            : 'failed';

      return {
        status: lifecycleStatus,
        phase: result.status,
        statusText: safeError ?? (result.status === 'completed' ? 'Completed' : result.status),
        summary: updatedSummary,
        steps: result.steps,
        wireExchanges: result.wireExchanges.length > 0 ? result.wireExchanges : undefined,
        checkpoint: undefined,
        pendingRequestId: undefined,
        cookiesScrubbed: result.cookiesScrubbed,
        touchedHosts: result.touchedHosts,
        exportTrace: result.exportTrace,
        ...(safeError ? { error: safeError } : {})
      };
    } finally {
      if (task.tabId !== undefined) {
        await setGoldEdge(task.tabId, false);
      }
      void hideAgentCursor(helpers.signal);
      this.runtimePayloads.delete(task.id);
      this.runningExecutions.delete(task.id);
      executionDeferred.resolve();
    }
  }

  private async saveAnswerWithCap(record: SavedAnswerRecord): Promise<void> {
    await this.db.putRecord('savedAnswers', record);
    const all = (await this.db.getAllRecords('savedAnswers')) as SavedAnswerRecord[];
    if (all.length <= MAX_SAVED_ANSWERS) {
      return;
    }
    const sortedNewestFirst = all.sort((a, b) => b.createdAt - a.createdAt);
    const toDelete = sortedNewestFirst.slice(MAX_SAVED_ANSWERS);
    for (const stale of toDelete) {
      await this.db.deleteRecord('savedAnswers', stale.id);
    }
  }

  private async collectPageContextCookies(pageContext: PageContext): Promise<readonly KnownCookie[]> {
    if (!this.collectKnownCookiesFn) {
      return [];
    }
    const pageHosts: string[] = [];
    if (pageContext.host) {
      pageHosts.push(pageContext.host.toLowerCase());
    }
    if (pageContext.url) {
      try {
        const parsedHost = new URL(pageContext.url).hostname.toLowerCase();
        if (parsedHost && !pageHosts.includes(parsedHost)) {
          pageHosts.push(parsedHost);
        }
      } catch {
        // Ignore malformed page URLs.
      }
    }
    if (pageHosts.length === 0) {
      return [];
    }
    try {
      return await this.collectKnownCookiesFn(pageHosts);
    } catch {
      return [];
    }
  }

  private recordTaskObservedCookies(taskId: string, observed: readonly KnownCookie[]): void {
    if (observed.length === 0) {
      return;
    }
    const bucket = this.taskObservedCookies.get(taskId) ?? [];
    const seen = new Set(bucket.map(c => `${c.name}\u0000${c.value}`));
    for (const cookie of observed) {
      if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string' || cookie.value.length === 0) {
        continue;
      }
      const key = `${cookie.name}\u0000${cookie.value}`;
      if (!seen.has(key)) {
        seen.add(key);
        bucket.push({ name: cookie.name, value: cookie.value });
      }
    }
    if (bucket.length > 0) {
      this.taskObservedCookies.set(taskId, bucket);
    }
  }

  private async loadConfiguredSecrets(): Promise<string[]> {
    try {
      const secretsMap = await this.configStore.getSecrets();
      return extractSecretValues(secretsMap);
    } catch {
      return [];
    }
  }

  private async handleTaskTransition(task: StoredTaskRecord, options: TransitionOptions): Promise<void> {
    // Capture transitionStatus and taskStartSecrets synchronously BEFORE awaiting
    // loadConfiguredSecrets() so an earlier non-terminal transition can never observe a later
    // terminal mutation on the shared task object and prematurely delete taskStartSecrets.
    const transitionStatus = task.status;
    const transitionIsTerminal = isTerminalStatus(transitionStatus);
    const startSecrets = this.taskStartSecrets.get(task.id) ?? [];

    const needsRedaction = Boolean(task.statusText || task.error || task.summary.error || task.summary.pageUrl || task.summary.pageTitle);
    const freshSecrets = needsRedaction ? await this.loadConfiguredSecrets() : [];
    const secrets = needsRedaction ? mergeSecrets(startSecrets, freshSecrets) : startSecrets;

    const observedCookies = this.taskObservedCookies.get(task.id) ?? [];
    if (task.error) {
      task.error = redactAuditText(task.error, { secrets, cookies: observedCookies });
    }
    if (task.statusText) {
      task.statusText = redactAuditText(task.statusText, { secrets, cookies: observedCookies });
    }

    const safePageUrl = task.summary.pageUrl ? redactUrlQuerySecrets(task.summary.pageUrl, secrets, observedCookies) : undefined;
    const safePageTitle = task.summary.pageTitle
      ? redactAuditText(task.summary.pageTitle, { secrets, cookies: observedCookies })
      : undefined;
    const safeSummaryError = task.summary.error ? redactAuditText(task.summary.error, { secrets, cookies: observedCookies }) : undefined;

    if (safePageUrl !== task.summary.pageUrl || safePageTitle !== task.summary.pageTitle || safeSummaryError !== task.summary.error) {
      task.summary = {
        ...task.summary,
        ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
        ...(safePageTitle ? { pageTitle: safePageTitle } : {}),
        ...(safeSummaryError ? { error: safeSummaryError } : {})
      };
    }

    // Sync AgentRunSummary status on terminal queue errors/cancellations.
    const nowIso = new Date(task.updatedAt || this.now()).toISOString();
    if (task.status === 'cancelled' && task.summary.status === 'running') {
      task.summary = {
        ...task.summary,
        status: 'stopped',
        ...(task.error ? { error: task.error } : {}),
        updatedAt: nowIso,
        finishedAt: nowIso
      };
    } else if (task.status === 'failed' && task.summary.status === 'running') {
      task.summary = {
        ...task.summary,
        status: 'failed',
        ...(task.error ? { error: task.error } : {}),
        updatedAt: nowIso,
        finishedAt: nowIso
      };
    }

    if (isTerminalStatus(task.status)) {
      task.pendingRequestId = undefined;
    }

    await this.persistTask(task, options);
    if (!this.deletedTaskIds.has(task.id)) {
      await this.broadcastFn({
        action: 'taskUpdated',
        task: { ...task.summary }
      });
    }

    if (transitionIsTerminal) {
      this.runtimePayloads.delete(task.id);
      this.taskStartSecrets.delete(task.id);
      this.lastPersistedAt.delete(task.id);
      await this.pruneStoredTasks();
    }
  }

  private async persistTask(task: StoredTaskRecord, options: TransitionOptions): Promise<void> {
    const nowMs = this.now();
    const lastMs = this.lastPersistedAt.get(task.id) ?? 0;
    if (!options.durable && nowMs - lastMs < PERSIST_THROTTLE_MS) {
      return;
    }

    await this.runPersistSerialized(async () => {
      if (this.deletedTaskIds.has(task.id)) {
        return;
      }
      const snapshot: StoredTaskRecord = structuredClone(task);
      await this.db.putRecord('tasks', snapshot);
      this.lastPersistedAt.set(task.id, this.now());
    });
  }

  /** Serializes IDB writes using pure async/await + Promise.withResolvers (ZERO .then() chains). */
  private async runPersistSerialized(fn: () => Promise<void>): Promise<void> {
    while (this.persistLocked) {
      const waiter = Promise.withResolvers<void>();
      this.persistWaiters.push(waiter);
      await waiter.promise;
    }
    this.persistLocked = true;
    try {
      await fn();
    } finally {
      this.persistLocked = false;
      const next = this.persistWaiters.shift();
      next?.resolve();
    }
  }

  private async pruneStoredTasks(): Promise<void> {
    await this.runPersistSerialized(async () => {
      const all = (await this.db.getAllRecords('tasks')) as StoredTaskRecord[];
      if (all.length <= MAX_STORED_TASKS) {
        return;
      }
      const terminal = all
        .filter(t => t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled')
        .sort((a, b) => a.updatedAt - b.updatedAt);

      let excess = all.length - MAX_STORED_TASKS;
      for (const candidate of terminal) {
        if (excess <= 0) {
          break;
        }
        await this.db.deleteRecord('tasks', candidate.id);
        this.taskObservedCookies.delete(candidate.id);
        this.queue.evictTerminal(candidate.id);
        excess -= 1;
      }
    });
  }
}
