// MV3 Service Worker entrypoint.
// - Registers all 12 Chrome event listeners (incl. context menu and keyboard command) synchronously at top level (no await before registration).
// - Configures Side Panel with exact `openPanelOnActionClick: true` (chrome-extensions Skill Rule 2).
// - Keeps local-model DNR rule synchronized on boot, install, startup, permission changes, and local secret changes.
// - Opens onboarding page ONLY on fresh install when onboarding has not been completed.
// - Wires M3 (22 tools) + M4 (8 tools, ScriptManager, SiteLearningService, PageToolClient) + M5 (14 voice tools, TTS, VoiceBridge)
//   into ToolRegistry (30 text + 14 voice = 38 total handlers) and registers all 76 message routes.
// - Zero DOM globals, zero .then() chains.

import { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry, type SiteRegistry } from '@/services/sites/site-registry';
import { exportBackup, type ExportBackupOptions, importBackup, type ImportBackupOptions } from '@/services/storage/backup';
import {
  ConfigStore,
  loadLocalFlags,
  loadLocalSecrets,
  loadPublicConfig,
  SYNC_KEYS,
  type StorageAreaLike
} from '@/services/storage/config-store';
import {
  HISTORY_CLEANUP_ALARM,
  HISTORY_CLEANUP_PERIOD_MINUTES,
  createOpenConversationTracker,
  loadHistoryRetentionDays,
  normalizeHistoryRetentionDays,
  saveHistoryRetentionDays
} from '@/services/storage/conversation-retention';
import { getDefaultDatabase, listAuditEntries, type WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { isRestrictedBrowserUrl, isUserScriptsAvailable } from '@/shared/permissions';
import { needsTermsAcceptance } from '@/shared/safety/terms';
import { redditIdFromTopicId } from '@/shared/sites/reddit';
import { type KnownCookie, wrapUntrustedWebContent } from '@/shared/tools/untrusted-content';
import type {
  AgentRunOrigin,
  AuditLogEntry,
  BroadcastEvent,
  BuiltinSummarizeResultPayload,
  LocalFlagsState,
  PageContext,
  ProviderCredentials,
  ProviderId,
  ProviderSecrets,
  PublicConfigSnapshot,
  ReadPageResult,
  ScriptRepairTarget,
  SiteId,
  SiteRule,
  SyncGeneralConfig,
  SyncRolesConfig,
  SyncSafetyConfig,
  SyncVoiceConfig,
  VoiceProviderId
} from '@/shared/types';
import { LOCAL_STORAGE_KEYS, PROVIDER_IDS } from '@/shared/types';
import {
  type DnrApiLike,
  type LocalSecretsLike,
  type PermissionsApiLike,
  type SyncLocalModelDnrResult,
  syncLocalModelDnrRule
} from './dnr-headers';
import { clearDnrRedirectSessionRules } from './dnr-redirect-guard';
import { blockedContentSite, blockedSiteNote } from './agent-loop';
import { type BackgroundEventHandlers, registerBackgroundListeners } from './background-listeners';
import { createEntryMenus, type EntryPointsChromeLike, handleEntryCommand, handleEntryMenuClick } from './entry-points';
import { TASK_WAKE_ALARM } from './job-queue';
import { type M4ExtensionsHandle, registerM4Extensions, type TaskM4ContextEnrichment } from './m4-wiring';
import { broadcast as defaultBroadcast, createMessageRouter, type RuntimeMessageListener } from './message-router';
import { SCRIPT_UPDATE_CHECK_ALARM, type ScriptManagerChromeApi } from './script-manager';
import type { TaskContentSource } from './task-content-sources';
import { type StartTaskInput, TaskService } from './task-service';
import { ToolRegistry } from './tool-registry';
import { siteOfUrl } from './tools/http-client';
import {
  captureTabSnapshot,
  captureTabVisibleImage,
  type ChromeCookiesApiLike,
  type ChromeNotificationsApiLike,
  type ChromeTabsApiLike,
  type ChromeToolsApi,
  type ChromeUserScriptsApiLike,
  type ChromeWindowsApiLike,
  cookieDomainMatches,
  fetchTabPageFacts,
  hasInvalidUtf8Content,
  NETWORK_HOOK_SCRIPT_FILE,
  registerAllM3Tools,
  type RunJsBridge,
  sendPageBridgeMessage
} from './tools';
import type { ChromeScriptingContentRegistrationApiLike, PageToolChromeApi } from './tools/page-tools';
import { type RegisteredM5VoiceExtensions, registerM5VoiceExtensions, type VoiceChromeApiLike } from './voice-bridge';
import { buildWatchId, WATCH_CHECK_ALARM, type WatchAlarmsApiLike, WatchScheduler } from './watch-scheduler';

export const ONBOARDING_PAGE_PATH = 'src/onboarding/onboarding.html';

export const SIDE_PANEL_BEHAVIOR: Readonly<chrome.sidePanel.PanelBehavior> = Object.freeze({
  openPanelOnActionClick: true
});

export const NETWORK_HOOK_CONTENT_SCRIPT_ID = 'wk-network-hook-main' as const;

/** chrome.storage.session key holding the last observed "Allow User Scripts" availability. */
export const USER_SCRIPTS_AVAILABILITY_SESSION_KEY = 'wk_session_userscripts_available' as const;

const PROVIDER_ID_SET: ReadonlySet<string> = new Set(PROVIDER_IDS);
const VOICE_ENDPOINTS: ReadonlySet<string> = new Set(['aistudio', 'vertex']);

function formatRpcTopicId(siteId: SiteId | undefined, topicId: string | undefined): number | string | undefined {
  if (!topicId) {
    return undefined;
  }
  if (siteId === 'reddit') {
    const decoded = Number.parseInt(topicId, 36);
    if (Number.isSafeInteger(decoded) && decoded > 0) {
      return decoded;
    }
    return topicId;
  }
  if (/^\d+$/.test(topicId)) {
    const numeric = Number(topicId);
    if (Number.isSafeInteger(numeric) && numeric >= 0) {
      return numeric;
    }
  }
  return topicId;
}

function normalizeTopicIdForSite(siteId: SiteId | undefined, rawTopicId: unknown): string | undefined {
  if (typeof rawTopicId === 'number') {
    if (!Number.isSafeInteger(rawTopicId) || rawTopicId < 0) {
      return undefined;
    }
    if (siteId === 'reddit') {
      return redditIdFromTopicId(String(rawTopicId)) ?? String(rawTopicId);
    }
    return String(rawTopicId);
  }
  if (typeof rawTopicId === 'string') {
    const trimmed = rawTopicId.trim();
    if (!trimmed) {
      return undefined;
    }
    if (siteId === 'reddit' && /^[1-9]\d{0,15}$/.test(trimmed)) {
      return redditIdFromTopicId(trimmed) ?? trimmed;
    }
    return trimmed;
  }
  return undefined;
}

export function parseDocumentCookieHeader(raw: string): KnownCookie[] {
  if (!raw || typeof raw !== 'string') {
    return [];
  }
  const cookies: KnownCookie[] = [];
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!name || !value) {
      continue;
    }
    cookies.push({ name, value });
  }
  return cookies;
}

function readDocumentCookieInPage(): string {
  try {
    const g = globalThis as unknown as { document?: { cookie?: string } };
    return typeof g.document?.cookie === 'string' ? g.document.cookie : '';
  } catch {
    return '';
  }
}

export interface BackgroundChromeLike {
  runtime?: {
    id?: string;
    getManifest?: () => { version: string };
    getURL?: (path: string) => string;
    sendMessage?: (message: unknown) => Promise<unknown>;
    onInstalled?: { addListener: (cb: (details: chrome.runtime.InstalledDetails) => void) => void };
    onStartup?: { addListener: (cb: () => void) => void };
    onMessage?: { addListener: (cb: RuntimeMessageListener) => void };
    onUserScriptMessage?: {
      addListener: (
        cb: (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => boolean | undefined
      ) => void;
    };
  };
  sidePanel?: {
    setPanelBehavior?: (behavior: chrome.sidePanel.PanelBehavior) => Promise<void>;
    open?: (options: { tabId?: number; windowId?: number }) => Promise<void>;
  };
  contextMenus?: EntryPointsChromeLike['contextMenus'];
  commands?: EntryPointsChromeLike['commands'];
  permissions?: PermissionsApiLike & {
    onAdded?: { addListener: (cb: () => void) => void };
    onRemoved?: { addListener: (cb: () => void) => void };
  };
  storage?: {
    sync?: StorageAreaLike;
    local?: StorageAreaLike;
    session?: StorageAreaLike;
    onChanged?: { addListener: (cb: (changes: Record<string, unknown>, areaName: string) => void) => void };
  };
  tabs?: Omit<ChromeTabsApiLike, 'onRemoved' | 'onUpdated'> & {
    onRemoved?: {
      addListener: (cb: (tabId: number) => void) => void;
      removeListener?: (cb: (tabId: number) => void) => void;
    };
    onUpdated?: {
      addListener: (cb: (tabId: number, changeInfo: { status?: string; url?: string }, tab?: chrome.tabs.Tab) => void) => void;
      removeListener?: (cb: (tabId: number, changeInfo: { status?: string; url?: string }, tab?: chrome.tabs.Tab) => void) => void;
    };
  };
  windows?: ChromeWindowsApiLike;
  scripting?: ChromeScriptingContentRegistrationApiLike;
  declarativeNetRequest?: DnrApiLike;
  userScripts?: ChromeUserScriptsApiLike & {
    register?: (scripts: chrome.userScripts.RegisteredUserScript[]) => Promise<void>;
    update?: (scripts: chrome.userScripts.RegisteredUserScript[]) => Promise<void>;
    unregister?: (filter?: chrome.userScripts.UserScriptFilter) => Promise<void>;
    getWorldConfigurations?: () => Promise<chrome.userScripts.WorldProperties[]>;
    resetWorldConfiguration?: (worldId?: string) => Promise<void>;
  };
  alarms?: WatchAlarmsApiLike & {
    onAlarm?: { addListener: (cb: (alarm: chrome.alarms.Alarm) => void) => void };
  };
  notifications?: ChromeNotificationsApiLike;
  cookies?: ChromeCookiesApiLike;
}

export interface BackgroundDeps {
  chrome?: BackgroundChromeLike;
  loadSecrets?: () => Promise<LocalSecretsLike>;
  loadLocalFlags?: () => Promise<LocalFlagsState>;
  loadPublicConfig?: () => Promise<PublicConfigSnapshot>;
  checkUserScripts?: () => Promise<boolean>;
  listAuditLog?: (limit: number) => Promise<AuditLogEntry[]>;
  syncDnr?: () => Promise<SyncLocalModelDnrResult>;
  db?: WukongDatabase;
  configStore?: ConfigStore;
  workspace?: WorkspaceStore;
  providers?: ProviderRegistry;
  sites?: SiteRegistry;
  toolRegistry?: ToolRegistry;
  taskService?: TaskService;
  watchScheduler?: WatchScheduler;
  broadcast?: (event: BroadcastEvent) => Promise<void>;
  resolvePageContext?: (tabId?: number) => Promise<PageContext>;
  collectKnownSecrets?: () => readonly string[];
  collectKnownCookies?: (hosts: readonly string[]) => Promise<readonly KnownCookie[]>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** False when the caller registers the Chrome listeners itself (service-worker.ts). Default true. */
  registerListeners?: boolean;
}

export interface BackgroundController extends BackgroundEventHandlers {
  configureSidePanel: () => Promise<void>;
  syncDnr: () => Promise<SyncLocalModelDnrResult>;
  taskService: TaskService;
  watchScheduler: WatchScheduler;
  toolRegistry: ToolRegistry;
  workspace: WorkspaceStore;
  providers: ProviderRegistry;
  sites: SiteRegistry;
  runJsBridge: RunJsBridge;
  m4: M4ExtensionsHandle;
  m5: RegisteredM5VoiceExtensions;
  dispose: () => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function clampLimit(payload: unknown, defaultVal: number, maxVal: number): number {
  if (isPlainRecord(payload) && Object.hasOwn(payload, 'limit')) {
    const raw = payload.limit;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.min(maxVal, Math.max(1, Math.trunc(raw)));
    }
  }
  return defaultVal;
}

function clampAuditLimit(payload: unknown): number {
  return clampLimit(payload, 100, 500);
}

function requireNonEmptyString(payload: unknown, key: string): string {
  if (!isPlainRecord(payload) || typeof payload[key] !== 'string' || !payload[key].trim()) {
    throw createCodedError('INVALID_ARGUMENT', `Expected non-empty string field '${key}'.`);
  }
  return payload[key].trim();
}

function assertProviderId(raw: unknown): ProviderId {
  if (typeof raw !== 'string' || !PROVIDER_ID_SET.has(raw)) {
    throw createCodedError('INVALID_ARGUMENT', `Unsupported providerId '${String(raw)}'.`);
  }
  return raw as ProviderId;
}

/** How long redaction outside tasks waits for the known secrets before failing closed. */
const SECRETS_READY_TIMEOUT_MS = 5_000;

function extractSecretStrings(secrets: LocalSecretsLike): string[] {
  if (!isPlainRecord(secrets)) {
    return [];
  }
  const values: string[] = [];
  const seen = new Set<string>();
  for (const entry of Object.values(secrets)) {
    if (!isPlainRecord(entry)) {
      continue;
    }
    for (const key of ['apiKey', 'accessToken'] as const) {
      const raw = entry[key];
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed.length > 0 && !seen.has(trimmed)) {
          seen.add(trimmed);
          values.push(trimmed);
        }
      }
    }
  }
  return values;
}

export function initBackground(deps: BackgroundDeps = {}): BackgroundController {
  const api: BackgroundChromeLike | undefined =
    deps.chrome ?? (typeof chrome !== 'undefined' ? (chrome as unknown as BackgroundChromeLike) : undefined);

  const now = deps.now ?? (() => Date.now());
  const canUseIdb = Boolean(deps.db) || typeof globalThis.indexedDB !== 'undefined';
  const db = deps.db ?? getDefaultDatabase();

  // Pass onChanged: null so ConfigStore does NOT attach an extra listener on api.storage.onChanged.
  const configStore =
    deps.configStore
    ?? new ConfigStore({
      sync: api?.storage?.sync,
      local: api?.storage?.local,
      session: api?.storage?.session,
      onChanged: null,
      now
    });

  const workspace = deps.workspace ?? new WorkspaceStore({ db, now });
  const sites = deps.sites ?? createSiteRegistry();

  const loadSecretsFn =
    deps.loadSecrets ?? (deps.configStore ? () => configStore.getSecrets() : () => loadLocalSecrets({ local: api?.storage?.local }));
  const loadFlagsFn =
    deps.loadLocalFlags ?? (deps.configStore ? () => configStore.getFlags() : () => loadLocalFlags({ local: api?.storage?.local }));
  const loadPublicConfigFn =
    deps.loadPublicConfig
    ?? (deps.configStore
      ? () => configStore.loadPublicConfig()
      : () => loadPublicConfig({ sync: api?.storage?.sync, local: api?.storage?.local }));
  const checkUserScriptsFn = deps.checkUserScripts ?? (() => isUserScriptsAvailable(api));
  const listAuditLogFn = deps.listAuditLog ?? (limit => listAuditEntries(limit, db));

  // Known secrets for redaction outside tasks (GM_* calls, script repair, tool trials; tasks load their own).
  // `secretsReady` is the latest load: every wake and every secrets change starts one, and a cold wake's first event
  // runs before it settles, so async redaction awaits `waitForKnownSecrets`. Fail closed: a failed load is retried
  // once, then SECRETS_UNAVAILABLE is thrown so callers withhold the data instead of redacting with a stale list.
  let cachedKnownSecrets: string[] = [];
  let secretsReady: Promise<void> | undefined;
  let secretsGeneration = 0;
  const startSecretsLoad = (): Promise<void> => {
    const generation = ++secretsGeneration;
    secretsReady = (async () => {
      const loaded = extractSecretStrings(await loadSecretsFn());
      if (generation === secretsGeneration) cachedKnownSecrets = loaded;
    })();
    secretsReady.catch(() => undefined);
    return secretsReady;
  };
  const refreshCachedSecrets = async (): Promise<void> => {
    try {
      await startSecretsLoad();
    } catch {
      // The synchronous cache keeps the last good list; waitForKnownSecrets fails closed.
    }
  };
  const collectKnownSecrets = deps.collectKnownSecrets ?? (() => cachedKnownSecrets);
  const waitForKnownSecrets = async (): Promise<readonly string[]> => {
    if (deps.collectKnownSecrets) return deps.collectKnownSecrets();
    const unavailable = () => createCodedError('SECRETS_UNAVAILABLE', 'Saved secrets could not be read, so the result is withheld.');
    // A storage read that never settles fails closed too.
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(unavailable());
      }, SECRETS_READY_TIMEOUT_MS);
    });
    deadline.catch(() => undefined);
    try {
      for (let failures = 0; ; ) {
        const ready = secretsReady ?? startSecretsLoad();
        try {
          await Promise.race([ready, deadline]);
          if (ready === secretsReady) return cachedKnownSecrets;
        } catch {
          if (expired) throw unavailable();
          if (ready !== secretsReady) continue;
          if (++failures > 1) throw unavailable();
          startSecretsLoad();
        }
      }
    } finally {
      clearTimeout(timer);
    }
  };

  const recordAudit = async (entry: AuditLogEntry): Promise<void> => {
    if (!canUseIdb) {
      return;
    }
    try {
      await db.putRecord('auditLog', entry);
    } catch {
      // Audit write failure must not abort background operations.
    }
  };

  const repairTargetsByTaskId = new Map<string, ScriptRepairTarget>();
  let m4: M4ExtensionsHandle | undefined;

  const rawBroadcastFn =
    deps.broadcast
    ?? (async event => {
      const runtimeForBroadcast = api?.runtime?.sendMessage ? { sendMessage: api.runtime.sendMessage } : undefined;
      await defaultBroadcast(event, runtimeForBroadcast);
    });

  const broadcastFn = async (event: BroadcastEvent): Promise<void> => {
    if (
      event.action === 'taskUpdated'
      && (event.task.status === 'completed'
        || event.task.status === 'failed'
        || event.task.status === 'stopped'
        || event.task.status === 'stepLimitReached')
    ) {
      repairTargetsByTaskId.delete(event.task.id);
      if (m4 && canUseIdb) {
        try {
          await m4.finishRun(event.task.id);
        } catch {
          // Best-effort end-of-run cleanup; never block taskUpdated broadcast.
        }
      }
    }
    await rawBroadcastFn(event);
  };

  const providers =
    deps.providers
    ?? new ProviderRegistry({
      configStore,
      recordAudit,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      now
    });

  const watchScheduler =
    deps.watchScheduler
    ?? new WatchScheduler({
      db,
      sites,
      configStore,
      alarmsApi: api?.alarms,
      notificationsApi: api?.notifications,
      tabsApi: api?.tabs as ChromeTabsApiLike | undefined,
      windowsApi: api?.windows,
      runtimeApi: api?.runtime,
      broadcast: broadcastFn,
      now
    });

  const toolRegistry = deps.toolRegistry ?? new ToolRegistry({ now });

  // Step 2: Register all 22 M3 tools first (with late-bound M4 matching script counter for reload_page).
  const { runJsBridge } = registerAllM3Tools(toolRegistry, {
    chrome: api as ChromeToolsApi | undefined,
    watchScheduler,
    notificationsApi: api?.notifications,
    runtimeApi: api?.runtime,
    countMatchingScripts: async url => (m4 && canUseIdb ? await m4.countMatchingScripts(url) : 0),
    now
  });

  const collectKnownCookies =
    deps.collectKnownCookies
    ?? (async (hosts: readonly string[]): Promise<readonly KnownCookie[]> => {
      const normalizedHosts = [...new Set(hosts.map(host => host.trim().toLowerCase()).filter(host => host.length > 0))];
      if (normalizedHosts.length === 0) {
        return [];
      }

      const collected: KnownCookie[] = [];
      const seen = new Set<string>();
      const appendCookie = (name: string, value: string): void => {
        if (!name || !value) {
          return;
        }
        const key = `${name}\u0000${value}`;
        if (!seen.has(key)) {
          seen.add(key);
          collected.push({ name, value });
        }
      };

      const hasCookiesPerm =
        api?.permissions?.contains && typeof api?.cookies?.getAll === 'function'
          ? await api.permissions.contains({ permissions: ['cookies'] })
          : false;

      if (hasCookiesPerm && typeof api?.cookies?.getAll === 'function') {
        for (const host of normalizedHosts) {
          // Do NOT swallow errors when cookies permission is granted so TaskExport fails closed.
          const list = await api.cookies.getAll({ domain: host });
          for (const cookie of list) {
            if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string' || cookie.value.length === 0) {
              continue;
            }
            appendCookie(cookie.name, cookie.value);
          }
        }
        return collected;
      }

      // Option A fallback: when optional `cookies` permission is ungranted, inspect non-HttpOnly
      // `document.cookie` on matching open tabs in the ISOLATED world strictly as a redaction blocklist.
      if (typeof api?.tabs?.query !== 'function' || typeof api?.scripting?.executeScript !== 'function') {
        return [];
      }

      let openTabs: Array<{ id?: number; url?: string }> = [];
      try {
        openTabs = await api.tabs.query({});
      } catch {
        return [];
      }

      for (const tab of openTabs) {
        if (typeof tab.id !== 'number' || typeof tab.url !== 'string' || !tab.url || isRestrictedBrowserUrl(tab.url)) {
          continue;
        }
        let tabHost = '';
        try {
          tabHost = new URL(tab.url).hostname.toLowerCase();
        } catch {
          continue;
        }
        if (!tabHost || !normalizedHosts.some(host => cookieDomainMatches(tabHost, host))) {
          continue;
        }
        try {
          const results = await api.scripting.executeScript({
            target: { tabId: tab.id },
            world: 'ISOLATED',
            func: readDocumentCookieInPage
          });
          for (const frame of results) {
            if (typeof frame?.result === 'string' && frame.result.length > 0) {
              for (const cookie of parseDocumentCookieHeader(frame.result)) {
                appendCookie(cookie.name, cookie.value);
              }
            }
          }
        } catch {
          // Skip tabs without host access, closed tabs, or still-loading targets.
        }
      }

      return collected;
    });

  // Step 3: Register M4 extensions AFTER M3 tools so exploration-cap guards wrap `network_log` & `run_js`.
  m4 = registerM4Extensions({
    db,
    configStore,
    toolRegistry,
    providers,
    workspace,
    chrome: api as unknown as (ScriptManagerChromeApi & PageToolChromeApi) | undefined,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    broadcast: broadcastFn,
    recordAudit,
    collectKnownSecrets,
    waitForKnownSecrets,
    collectKnownCookies,
    captureSnapshot: tabId => captureTabSnapshot(tabId, api as ChromeToolsApi | undefined),
    getRepairTarget: ctx => repairTargetsByTaskId.get(ctx.taskId) ?? null,
    now
  });
  const m4Handle = m4;

  // The page's text selection via page-bridge and the URL it was read from; '' when there is none or the tab is out of reach.
  const readTabSelection = async (tabId?: number): Promise<{ text: string; url: string }> => {
    if (tabId === undefined) return { text: '', url: '' };
    try {
      const data = await sendPageBridgeMessage<{ text?: string; url?: string }>(
        tabId,
        { action: 'pageBridge.selection' },
        api as ChromeToolsApi | undefined
      );
      return { text: typeof data?.text === 'string' ? data.text : '', url: typeof data?.url === 'string' ? data.url : '' };
    } catch {
      return { text: '', url: '' };
    }
  };

  // Text of the tabs the user picked with @, wrapped as untrusted; tabs that cannot be read are named plainly.
  // Tabs on a site the user blocked are not read: `withhold` names them instead.
  const readAttachedTabs = async (
    tabIds: readonly number[],
    secrets: readonly string[],
    siteRules: Readonly<Record<string, SiteRule>>,
    withhold: (site: string) => string
  ) => {
    const blocks: string[] = [];
    const sources: TaskContentSource[] = [];
    for (const tabId of tabIds) {
      let url = '';
      try {
        url = (await api?.tabs?.get?.(tabId))?.url ?? '';
        const blockedBefore = blockedContentSite([url], siteRules);
        if (blockedBefore) {
          blocks.push(withhold(blockedBefore));
          continue;
        }
        if (!url || isRestrictedBrowserUrl(url)) throw new Error('restricted');
        const page = await sendPageBridgeMessage<ReadPageResult>(
          tabId,
          { action: 'pageBridge.readPage', payload: { mode: 'text' } },
          api as ChromeToolsApi | undefined
        );
        // The tab may have moved while it was read: check the URL the read reports and the tab's URL now.
        const blockedAfter = blockedContentSite([page.url, (await api?.tabs?.get?.(tabId))?.url ?? ''], siteRules);
        if (blockedAfter) {
          blocks.push(withhold(blockedAfter));
          continue;
        }
        blocks.push(wrapUntrustedWebContent('tab_context', `${page.title}\n${url}\n\n${page.content}`, { secrets, scrubPatterns: true }));
        sources.push({ site: siteOfUrl(url), tabId });
      } catch {
        blocks.push(`The tab ${url || tabId} could not be read (no access to that page); say so if the request needs it.`);
      }
    }
    return { block: `The user attached these other tabs; the request may be about them:\n${blocks.join('\n')}`, sources };
  };

  // Step 4: Build M4-enriched resolvePageContext and construct TaskService.
  const resolvePageContext =
    deps.resolvePageContext
    ?? (async (tabId?: number): Promise<PageContext> => {
      let resolvedTabId = tabId;
      let url = '';
      let title = '';

      if (resolvedTabId !== undefined && api?.tabs?.get) {
        try {
          const tab = await api.tabs.get(resolvedTabId);
          url = tab.url ?? tab.pendingUrl ?? '';
          title = tab.title ?? '';
        } catch {
          // Tab may not exist; return minimal context.
        }
      } else if (api?.tabs?.query) {
        try {
          const activeTabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
          const active = activeTabs[0];
          if (active) {
            resolvedTabId = active.id;
            url = active.url ?? active.pendingUrl ?? '';
            title = active.title ?? '';
          }
        } catch {
          // Ignore tab query errors.
        }
      }

      let host = '';
      if (url) {
        try {
          host = new URL(url).hostname.toLowerCase();
        } catch {
          host = '';
        }
      }

      let recognized = url ? sites.recognize(url) : null;
      if (!recognized && url && resolvedTabId !== undefined) {
        const facts = await fetchTabPageFacts(resolvedTabId, sites.getDeclaredFactKeys(), api as ChromeToolsApi | undefined);
        if (facts) {
          recognized = sites.recognize(url, facts);
        }
      }

      let isFollowing = false;
      if (canUseIdb && (url || recognized?.topicId)) {
        try {
          if (recognized?.topicId && recognized.siteUrl) {
            isFollowing = await watchScheduler.isFollowing(buildWatchId(recognized.siteId, recognized.siteUrl, recognized.topicId));
          }
          if (!isFollowing && url) {
            isFollowing = await watchScheduler.isFollowing(url);
          }
        } catch {
          isFollowing = false;
        }
      }

      const baseContext: PageContext = {
        ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
        url,
        title,
        host,
        kind: recognized ? (recognized.isThread ? 'forumThread' : recognized.isList ? 'forumList' : 'ordinaryPage') : 'ordinaryPage',
        ...(recognized ? { siteId: recognized.siteId, siteUrl: recognized.siteUrl, siteName: recognized.name } : {}),
        ...(recognized?.topicId ? { topicId: recognized.topicId } : {}),
        isFollowing
      };

      if (canUseIdb) {
        try {
          return await m4Handle.enrichPageContext(baseContext, resolvedTabId);
        } catch {
          return baseContext;
        }
      }
      return baseContext;
    });

  const manifestVersion = api?.runtime?.getManifest?.().version ?? '0.0.0';

  const taskService =
    deps.taskService
    ?? new TaskService({
      db,
      configStore,
      workspace,
      providers,
      sites,
      toolRegistry,
      broadcast: broadcastFn,
      alarmsApi: api?.alarms,
      collectKnownCookies,
      resolvePageContext,
      checkUserScripts: checkUserScriptsFn,
      appInfo: { version: manifestVersion, platform: 'chrome-extension' },
      now
    });

  // Step 5: Register M5 voice extensions AFTER M3 tools and TaskService (upgrades 6 shared tools + adds 8 voice-only tools + TTS delegate).
  const m5 = registerM5VoiceExtensions({
    db,
    configStore,
    workspace,
    providers,
    sites,
    toolRegistry,
    taskService,
    broadcast: broadcastFn,
    sendVoiceEvent: broadcastFn,
    resolvePageContext,
    collectKnownCookies,
    chrome: api as VoiceChromeApiLike | undefined,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    now
  });

  const configureSidePanel = async (): Promise<void> => {
    if (!api?.sidePanel?.setPanelBehavior) {
      return;
    }
    try {
      await api.sidePanel.setPanelBehavior({ ...SIDE_PANEL_BEHAVIOR });
    } catch (error: unknown) {
      console.warn('WukongMind: failed to set side panel behavior', error);
    }
  };

  const syncDnr = async (): Promise<SyncLocalModelDnrResult> => {
    if (deps.syncDnr) {
      try {
        return await deps.syncDnr();
      } catch (error: unknown) {
        console.warn('WukongMind: failed to sync local model DNR rule', error);
        return { updated: false, requestDomains: [], rule: null };
      }
    }
    try {
      return await syncLocalModelDnrRule({
        loadSecrets: loadSecretsFn,
        extensionId: api?.runtime?.id,
        dnr: api?.declarativeNetRequest,
        permissions: api?.permissions
      });
    } catch (error: unknown) {
      console.warn('WukongMind: failed to sync local model DNR rule', error);
      return { updated: false, requestDomains: [], rule: null };
    }
  };

  // The MAIN-world network hook wraps fetch/XHR on every matching page, so it is registered only while
  // Developer Mode is on. With Developer Mode off, `network_log` injects it into the agent's tab on demand.
  const isDeveloperModeOn = async (): Promise<boolean> => {
    try {
      const config = await configStore.loadConfig();
      return config.general.developerMode === true;
    } catch {
      return false;
    }
  };

  // Serialized so a config change during an in-flight sync always re-reads the latest Developer Mode value.
  let networkHookSyncChain: Promise<void> = Promise.resolve();
  const syncNetworkHookContentScript = (): Promise<void> => {
    const run = async (): Promise<void> => {
      const scripting = api?.scripting as ChromeScriptingContentRegistrationApiLike | undefined;
      const getRegistered = scripting?.getRegisteredContentScripts;
      const registerScripts = scripting?.registerContentScripts;
      const unregisterScripts = scripting?.unregisterContentScripts;
      if (!getRegistered || !registerScripts) {
        return;
      }
      try {
        const wanted = await isDeveloperModeOn();
        const existing = await getRegistered.call(scripting, { ids: [NETWORK_HOOK_CONTENT_SCRIPT_ID] });
        const registered = existing.some(item => item.id === NETWORK_HOOK_CONTENT_SCRIPT_ID);
        if (wanted && !registered) {
          await registerScripts.call(scripting, [
            {
              id: NETWORK_HOOK_CONTENT_SCRIPT_ID,
              matches: ['http://*/*', 'https://*/*'],
              js: [NETWORK_HOOK_SCRIPT_FILE],
              runAt: 'document_start',
              world: 'MAIN',
              persistAcrossSessions: true
            }
          ]);
        } else if (!wanted && registered && unregisterScripts) {
          await unregisterScripts.call(scripting, { ids: [NETWORK_HOOK_CONTENT_SCRIPT_ID] });
        }
      } catch {
        // Ignore duplicate registration races or missing host permissions.
      }
    };
    networkHookSyncChain = networkHookSyncChain.then(run, run);
    return networkHookSyncChain;
  };

  // "Allow User Scripts" can be switched on in chrome://extensions without any event reaching the
  // extension. Remember the last seen availability for this browser session and re-register the
  // userscripts once it flips from unavailable to available.
  const resyncUserScriptsIfNewlyAvailable = async (): Promise<void> => {
    const session = api?.storage?.session;
    if (!session?.get || !session.set) {
      return;
    }
    try {
      const available = await checkUserScriptsFn();
      const stored = (await session.get(USER_SCRIPTS_AVAILABILITY_SESSION_KEY)) as Record<string, unknown> | undefined;
      const previous = stored?.[USER_SCRIPTS_AVAILABILITY_SESSION_KEY];
      if (previous !== available) {
        await session.set({ [USER_SCRIPTS_AVAILABILITY_SESSION_KEY]: available });
      }
      if (available && previous === false) {
        await m4Handle.restoreRegisteredScripts();
      }
    } catch (error: unknown) {
      console.warn('WukongMind: failed to re-check userScripts availability', error);
    }
  };

  // History retention, with this device's setting: at worker start (at most every few hours), once a day, and when the
  // setting changes. The side panel names the conversations it shows.
  const HISTORY_CLEANUP_STAMP_SESSION_KEY = 'wkHistoryCleanupAt';
  const HISTORY_CLEANUP_MIN_GAP_MS = 6 * 60 * 60 * 1000;
  const openConversations = createOpenConversationTracker(api?.storage?.session);
  // The daily alarm exists only while this device has a limit; Forever registers nothing.
  // Never throws: a failed read must not stop the startup registrations that follow. Without `days`, reads this device's setting.
  const syncHistoryCleanupAlarm = async (savedDays?: number): Promise<void> => {
    try {
      const days = savedDays ?? (await loadHistoryRetentionDays(api?.storage?.local));
      const existing = await api?.alarms?.get?.(HISTORY_CLEANUP_ALARM);
      if (days === 0) {
        if (existing) await api?.alarms?.clear(HISTORY_CLEANUP_ALARM);
      } else if (!existing) {
        await api?.alarms?.create(HISTORY_CLEANUP_ALARM, { periodInMinutes: HISTORY_CLEANUP_PERIOD_MINUTES });
      }
    } catch (error: unknown) {
      console.warn('WukongMind: failed to schedule history cleanup', error);
    }
  };
  const runHistoryCleanup = async (options: { force?: boolean } = {}): Promise<void> => {
    if (!canUseIdb) {
      return;
    }
    try {
      const days = await loadHistoryRetentionDays(api?.storage?.local);
      if (days === 0) {
        return;
      }
      const now = Date.now();
      if (!options.force) {
        const stamp = (await api?.storage?.session?.get?.(HISTORY_CLEANUP_STAMP_SESSION_KEY))?.[HISTORY_CLEANUP_STAMP_SESSION_KEY];
        if (typeof stamp === 'number' && now - stamp < HISTORY_CLEANUP_MIN_GAP_MS) {
          return;
        }
      }
      await api?.storage?.session?.set?.({ [HISTORY_CLEANUP_STAMP_SESSION_KEY]: now });
      await openConversations.settled();
      await taskService.pruneConversations(days, await openConversations.read());
    } catch (error: unknown) {
      console.warn('WukongMind: history cleanup failed', error);
    }
  };

  // Every service-worker wake: only what message handlers and alarms need. Registrations made with
  // `chrome.userScripts.register` / `registerContentScripts({ persistAcrossSessions: true })` and alarms
  // persist across service-worker restarts, so they are re-synced only on install, update, browser
  // startup, host-permission grants and config changes (`syncPersistentRegistrations`).
  const restoreWakeState = async (): Promise<void> => {
    await refreshCachedSecrets();
    if (!canUseIdb) {
      return;
    }
    await resyncUserScriptsIfNewlyAvailable();
    await runHistoryCleanup();
  };

  const syncPersistentRegistrations = async (): Promise<void> => {
    await syncNetworkHookContentScript();
    if (!canUseIdb) {
      return;
    }
    try {
      await watchScheduler.restore();
    } catch (error: unknown) {
      console.warn('WukongMind: failed to restore watch scheduler state', error);
    }
    try {
      await m4Handle.restoreRegisteredScripts();
    } catch (error: unknown) {
      console.warn('WukongMind: failed to restore registered userScripts', error);
    }
    await syncHistoryCleanupAlarm();
    try {
      await api?.storage?.session?.set?.({ [USER_SCRIPTS_AVAILABILITY_SESSION_KEY]: await checkUserScriptsFn() });
    } catch {
      // Best-effort availability bookkeeping.
    }
  };

  // Install, update and browser startup: wake state plus a full registration re-sync.
  const restoreBackgroundState = async (): Promise<void> => {
    await restoreWakeState();
    if (canUseIdb) {
      try {
        // Reconciles tasks the previous browser session left running. On a plain wake the task service does this on
        // first use instead (every TaskService entry point, including the 30-second wake alarm of a running task).
        await taskService.initialize();
      } catch (error: unknown) {
        console.warn('WukongMind: failed to restore task service state', error);
      }
    }
    await syncPersistentRegistrations();
  };

  const handleInstalled = async (details: chrome.runtime.InstalledDetails): Promise<void> => {
    await configureSidePanel();
    await syncDnr();
    await restoreBackgroundState();

    if (details.reason === 'install') {
      try {
        const flags = await loadFlagsFn();
        if (!flags.onboardingCompleted && api?.tabs?.create && api?.runtime?.getURL) {
          await api.tabs.create({ url: api.runtime.getURL(ONBOARDING_PAGE_PATH) });
        }
      } catch (error: unknown) {
        console.warn('WukongMind: failed to open onboarding tab', error);
      }
    }
  };

  const handleStartup = async (): Promise<void> => {
    await configureSidePanel();
    await syncDnr();
    await restoreBackgroundState();
  };

  const handleAlarm = async (alarm: chrome.alarms.Alarm): Promise<void> => {
    try {
      if (alarm.name === TASK_WAKE_ALARM) {
        await taskService.handleAlarm(alarm);
        return;
      }
      if (alarm.name === WATCH_CHECK_ALARM || alarm.name === watchScheduler.alarmName) {
        await watchScheduler.handleAlarm(alarm);
        return;
      }
      if (alarm.name === HISTORY_CLEANUP_ALARM) {
        await runHistoryCleanup({ force: true });
        return;
      }
      if (alarm.name === SCRIPT_UPDATE_CHECK_ALARM) {
        if (canUseIdb) {
          await m4Handle.handleAlarm(alarm);
        }
        return;
      }
      const handledByTasks = await taskService.handleAlarm(alarm);
      if (!handledByTasks) {
        const handledByWatch = await watchScheduler.handleAlarm(alarm);
        if (!handledByWatch && canUseIdb) {
          await m4Handle.handleAlarm(alarm);
        }
      }
    } catch (error: unknown) {
      console.warn('WukongMind: alarm handler failed', error);
    }
  };

  const handleStorageChanged = async (changes: Record<string, unknown>, areaName: string): Promise<void> => {
    configStore.handleExternalStorageChange(changes as Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName);
    if (areaName === 'local' && Object.hasOwn(changes, LOCAL_STORAGE_KEYS.secrets)) {
      await refreshCachedSecrets();
      await syncDnr();
      return;
    }
    if (areaName === 'sync' && Object.hasOwn(changes, SYNC_KEYS.GENERAL)) {
      // Developer Mode toggles register or unregister the always-on network hook.
      await syncNetworkHookContentScript();
    }
    if (canUseIdb && areaName === 'sync' && Object.hasOwn(changes, SYNC_KEYS.SAFETY)) {
      try {
        await m4Handle.handleStorageChanged(changes, areaName);
      } catch (error: unknown) {
        console.warn('WukongMind: failed to handle M4 safety storage change', error);
      }
    }
  };

  const handleNotificationClicked = async (notificationId: string): Promise<void> => {
    try {
      const handled = await watchScheduler.handleNotificationClick(notificationId);
      if (!handled) {
        await api?.notifications?.clear?.(notificationId);
      }
    } catch (error: unknown) {
      console.warn('WukongMind: notification click handler failed', error);
    }
  };

  const handleUserScriptMessage = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void
  ): boolean | undefined => {
    if (runJsBridge.handleUserScriptMessage(message, sender, sendResponse)) {
      return true;
    }
    return m4Handle.handleUserScriptMessage(message, sender, sendResponse);
  };

  const resolveWatchMetadata = async (payload: Record<string, unknown>) => {
    let siteId = typeof payload.siteId === 'string' ? (payload.siteId as SiteId) : undefined;
    let siteUrl = typeof payload.siteUrl === 'string' && payload.siteUrl.trim() ? payload.siteUrl.trim() : undefined;
    let topicId = normalizeTopicIdForSite(siteId, payload.topicId);
    const url = typeof payload.url === 'string' && payload.url.trim() ? payload.url.trim() : undefined;
    const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : undefined;
    const autoRefreshSummary = typeof payload.autoRefreshSummary === 'boolean' ? payload.autoRefreshSummary : undefined;
    const payloadTabId = typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? Math.trunc(payload.tabId) : undefined;

    if (url) {
      let recognized = sites.recognize(url);
      if (!recognized && (!siteId || !siteUrl || !topicId)) {
        let factTabId = payloadTabId;
        if (factTabId === undefined && api?.tabs?.query) {
          try {
            const activeTabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
            const active = activeTabs[0];
            const activeUrl = active?.url ?? active?.pendingUrl ?? '';
            if (active?.id !== undefined && activeUrl) {
              let matchesUrl = activeUrl === url;
              if (!matchesUrl) {
                try {
                  const a = new URL(activeUrl);
                  const b = new URL(url);
                  matchesUrl = a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
                } catch {
                  matchesUrl = false;
                }
              }
              if (matchesUrl) {
                factTabId = active.id;
              }
            }
          } catch {
            // Ignore active tab lookup failures.
          }
        }
        if (factTabId !== undefined) {
          const facts = await fetchTabPageFacts(factTabId, sites.getDeclaredFactKeys(), api as ChromeToolsApi | undefined);
          if (facts) {
            recognized = sites.recognize(url, facts);
          }
        }
      }
      if (recognized) {
        siteId = siteId ?? recognized.siteId;
        siteUrl = siteUrl ?? recognized.siteUrl;
        if (recognized.topicId) {
          topicId = recognized.topicId;
        } else {
          topicId = normalizeTopicIdForSite(siteId, payload.topicId) ?? topicId;
        }
      }
    }

    if (siteId && !siteUrl && url) {
      if (siteId === 'hackernews') {
        siteUrl = 'https://news.ycombinator.com';
      } else if (siteId === 'reddit') {
        siteUrl = 'https://www.reddit.com';
      } else {
        try {
          const parsed = new URL(url);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            siteUrl = parsed.origin;
          }
        } catch {
          // Leave siteUrl undefined for invalid URLs.
        }
      }
    }

    return { siteId, siteUrl, topicId, url, title, autoRefreshSummary };
  };

  const router = createMessageRouter({
    // --- M1 Baseline Routes (preserved 100%) ---
    ping: () => {
      const version = api?.runtime?.getManifest?.().version ?? '0.0.0';
      const extensionId = api?.runtime?.id ?? '';
      return {
        ready: true,
        version,
        extensionId
      };
    },
    getConfig: async () => {
      return await loadPublicConfigFn();
    },
    checkUserScripts: async () => {
      const available = await checkUserScriptsFn();
      return { available };
    },
    syncDnrRules: async () => {
      const res = await syncDnr();
      return {
        updated: res.updated,
        requestDomains: res.requestDomains
      };
    },
    getAuditLog: async request => {
      const limit = clampAuditLimit(request.payload);
      const entries = await listAuditLogFn(limit);
      return { entries };
    },

    // --- Config, Models & Backup ---
    getUserScriptsStatus: async () => {
      const available = await checkUserScriptsFn();
      return { available };
    },
    updateSyncConfig: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      if (isPlainRecord(payload.general)) {
        await configStore.updateGeneral(payload.general as Partial<SyncGeneralConfig>);
      }
      if (isPlainRecord(payload.roles)) {
        await configStore.updateRoles(payload.roles as Partial<SyncRolesConfig>);
      }
      if (isPlainRecord(payload.safety)) {
        await configStore.updateSafety(payload.safety as Partial<SyncSafetyConfig>);
      }
      if (isPlainRecord(payload.voice)) {
        await configStore.updateVoice(payload.voice as Partial<SyncVoiceConfig>);
      }
      await configStore.flushSync();
      const publicConfig = await configStore.loadPublicConfig();
      if (isPlainRecord(payload.safety) && Object.hasOwn(payload.safety, 'browserScriptsEnabled') && canUseIdb) {
        try {
          await m4Handle.syncKillSwitch(publicConfig.safety.browserScriptsEnabled);
        } catch (error: unknown) {
          console.warn('WukongMind: failed to sync browserScriptsEnabled kill-switch', error);
        }
      } else if (isPlainRecord(payload.safety) && Object.hasOwn(payload.safety, 'agentPageToolsEnabled') && canUseIdb) {
        try {
          await m4Handle.siteLearningService.syncPersistentShims();
        } catch (error: unknown) {
          console.warn('WukongMind: failed to sync persistent WebMCP shims', error);
        }
      }
      return publicConfig;
    },
    updateLocalSecrets: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const providerId = assertProviderId(payload.providerId);
      const secret = payload.secret;
      if (secret === null || secret === undefined) {
        await configStore.deleteProviderSecret(providerId);
      } else if (isPlainRecord(secret)) {
        await configStore.setProviderSecret(providerId, secret as ProviderSecrets);
      } else {
        throw createCodedError('INVALID_ARGUMENT', 'secret must be an object or null.');
      }
      await providers.invalidateModelCatalog(providerId);
      await refreshCachedSecrets();
      await syncDnr();
      return await configStore.loadPublicConfig();
    },
    updateConsent: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      let consent = await configStore.getConsent();
      if (payload.providerId !== undefined) {
        const providerId = assertProviderId(payload.providerId);
        const status = payload.status;
        if (status !== 'allowed' && status !== 'declined') {
          throw createCodedError('INVALID_ARGUMENT', "Consent status must be 'allowed' or 'declined'.");
        }
        consent = await configStore.setProviderConsent(providerId, status);
        if (status === 'declined' && canUseIdb) {
          await taskService.cancelTasksForProvider(providerId);
        }
      }
      if (typeof payload.voiceEndpoint === 'string' && VOICE_ENDPOINTS.has(payload.voiceEndpoint)) {
        consent = await configStore.setVoiceConsent(payload.voiceEndpoint as VoiceProviderId);
      }
      return { consent };
    },
    updateFlags: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const flags = await configStore.updateFlags(payload as Partial<LocalFlagsState>);
      return { flags };
    },
    exportBackup: async request => {
      const options = isPlainRecord(request.payload) ? (request.payload as ExportBackupOptions) : undefined;
      return await exportBackup({ configStore, db, extensionVersion: manifestVersion, now }, options);
    },
    importBackup: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const raw = Object.hasOwn(payload, 'payload') ? payload.payload : request.payload;
      const options = isPlainRecord(payload.options) ? (payload.options as ImportBackupOptions) : undefined;
      // The import writes the scripts store directly; restoreRegisteredScripts below re-reads it and re-syncs the observer.
      m4Handle.scriptManager.invalidateScriptCache();
      const result = await importBackup({ configStore, db, extensionVersion: manifestVersion, now }, raw, options);
      await refreshCachedSecrets();
      await syncDnr();
      if (canUseIdb) {
        try {
          await m4Handle.restoreRegisteredScripts();
        } catch (error: unknown) {
          console.warn('WukongMind: failed to restore scripts after backup import', error);
        }
      }
      return result;
    },
    listModels: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const providerId = assertProviderId(payload.providerId);
      const credentials = isPlainRecord(payload.credentials) ? (payload.credentials as ProviderCredentials) : undefined;
      const forceRefresh = payload.forceRefresh === true;
      return await providers.listModels(providerId, credentials, { forceRefresh });
    },
    listAuditLog: async request => {
      const limit = clampAuditLimit(request.payload);
      const entries = await listAuditLogFn(limit);
      return { entries };
    },
    clearAuditLog: async () => {
      await db.clearStore('auditLog');
      return { cleared: true };
    },

    // --- Page Context & Agent Runs ---
    getPageContext: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const tabId = typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? Math.trunc(payload.tabId) : undefined;
      const pageContext = await resolvePageContext(tabId);
      const rpcTopicId = formatRpcTopicId(pageContext.siteId, pageContext.topicId);
      return {
        ...pageContext,
        ...(rpcTopicId !== undefined ? { topicId: rpcTopicId } : {}),
        adapter: pageContext.siteId ?? null
      };
    },
    getPageSelection: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const tabId = typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? Math.trunc(payload.tabId) : undefined;
      const { text } = await readTabSelection(tabId ?? (await resolvePageContext()).tabId);
      return { words: [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)].filter(part => part.isWordLike).length };
    },
    highlightCitation: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const tabId = typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? Math.trunc(payload.tabId) : undefined;
      try {
        const data = await sendPageBridgeMessage<{ found?: boolean }>(
          tabId ?? (await resolvePageContext()).tabId ?? -1,
          {
            action: 'pageBridge.highlightCitation',
            payload: {
              ...(typeof payload.quote === 'string' ? { quote: payload.quote } : {}),
              ...(typeof payload.postNumber === 'number' ? { postNumber: payload.postNumber } : {})
            }
          },
          api as ChromeToolsApi | undefined
        );
        return { found: data?.found === true };
      } catch {
        return { found: false };
      }
    },
    pickElement: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const tabId = typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? Math.trunc(payload.tabId) : undefined;
      try {
        return await sendPageBridgeMessage<{ picked: boolean; label?: string; description?: string; url?: string }>(
          tabId ?? (await resolvePageContext()).tabId ?? -1,
          { action: 'pageBridge.pickElement', payload: { cancel: payload.cancel === true } },
          api as ChromeToolsApi | undefined
        );
      } catch {
        return { picked: false };
      }
    },
    startTask: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const prompt = requireNonEmptyString(payload, 'prompt');

      // Enforce Terms v1 acceptance before starting any agent task.
      const cfg = await configStore.loadConfig();
      if (needsTermsAcceptance(cfg.general.termsVersionAccepted)) {
        throw createCodedError('TERMS_NOT_ACCEPTED', 'Please accept the Terms of Use before starting an agent task.');
      }

      const tabId = typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? Math.trunc(payload.tabId) : undefined;
      const providedPageContext = isPlainRecord(payload.pageContext) ? (payload.pageContext as unknown as PageContext) : undefined;
      const lookupTabId = tabId ?? (typeof providedPageContext?.tabId === 'number' ? providedPageContext.tabId : undefined);
      const livePageContext = await resolvePageContext(lookupTabId);
      const normalizedProvidedTopicId = providedPageContext
        ? ((providedPageContext.url ? sites.recognize(providedPageContext.url)?.topicId : undefined)
          ?? normalizeTopicIdForSite(providedPageContext.siteId, providedPageContext.topicId))
        : undefined;
      const effectivePageContext: PageContext = livePageContext.url
        ? livePageContext
        : providedPageContext
          ? {
              ...providedPageContext,
              ...(normalizedProvidedTopicId !== undefined ? { topicId: normalizedProvidedTopicId } : {})
            }
          : livePageContext;
      const resolvedTabId = lookupTabId ?? effectivePageContext.tabId;
      const origin: AgentRunOrigin | undefined =
        payload.origin === 'typed' || payload.origin === 'voice' || payload.origin === 'shortcut' ? payload.origin : undefined;

      let m4Context: TaskM4ContextEnrichment | undefined;
      if (canUseIdb) {
        try {
          m4Context = await m4Handle.buildTaskM4Context(effectivePageContext, resolvedTabId);
        } catch {
          // Best-effort M4 context enrichment; never block task start.
        }
      }

      let repairTarget: ScriptRepairTarget | undefined;
      if (
        isPlainRecord(payload.repairTarget)
        && typeof payload.repairTarget.scriptId === 'string'
        && payload.repairTarget.scriptId.trim().length > 0
      ) {
        const targetScriptId = payload.repairTarget.scriptId.trim();
        let targetScriptName = typeof payload.repairTarget.scriptName === 'string' ? payload.repairTarget.scriptName.trim() : '';
        let preRepairVersion =
          typeof payload.repairTarget.preRepairVersion === 'number' && Number.isFinite(payload.repairTarget.preRepairVersion)
            ? Math.trunc(payload.repairTarget.preRepairVersion)
            : undefined;
        let preRepairEnabled =
          typeof payload.repairTarget.preRepairEnabled === 'boolean' ? payload.repairTarget.preRepairEnabled : undefined;

        if (canUseIdb && (!targetScriptName || preRepairVersion === undefined || preRepairEnabled === undefined)) {
          try {
            const existingScript = await m4Handle.scriptManager.getScript(targetScriptId);
            if (existingScript) {
              targetScriptName = targetScriptName || existingScript.name;
              preRepairVersion = preRepairVersion ?? existingScript.version;
              preRepairEnabled = preRepairEnabled ?? existingScript.enabled;
            }
          } catch {
            // Fall back to supplied values.
          }
        }

        if (targetScriptName) {
          repairTarget = {
            scriptId: targetScriptId,
            scriptName: targetScriptName,
            preRepairVersion: preRepairVersion ?? 1,
            preRepairEnabled: preRepairEnabled ?? false
          };
        }
      }

      const voiceContextLines = Array.isArray(payload.voiceContextLines)
        ? payload.voiceContextLines
            .filter((line): line is string => typeof line === 'string' && line.trim().length > 0)
            .map(line => line.trim().slice(0, 1_000))
            .slice(-20)
        : undefined;

      // Site Block rules win over what the user attaches: content from a blocked site is replaced by a plain note.
      const blockedSites = new Set<string>();
      const withhold = (site: string): string => {
        blockedSites.add(site);
        return blockedSiteNote(site);
      };
      // Content is checked on the page it came from; the current page stands in when that is unknown.
      const blockedSource = (urls: unknown): string | undefined => {
        const known = Array.isArray(urls) ? urls.filter((url): url is string => typeof url === 'string' && url !== '') : [];
        return blockedContentSite(known.length > 0 ? known : [effectivePageContext.url], cfg.safety.siteRules);
      };
      const wantsSelection = payload.scope === 'selection';
      const selection = wantsSelection && !blockedSource([]) ? await readTabSelection(resolvedTabId) : { text: '', url: '' };
      const blockedSelection = wantsSelection ? blockedSource([selection.url]) : undefined;
      const selectionText = blockedSelection ? '' : selection.text;
      const attachedTabIds = Array.isArray(payload.attachedTabs)
        ? payload.attachedTabs.filter((id): id is number => Number.isInteger(id)).slice(0, 5)
        : [];
      const attached =
        attachedTabIds.length > 0
          ? await readAttachedTabs(attachedTabIds, extractSecretStrings(cfg.secrets), cfg.safety.siteRules, withhold)
          : undefined;
      const hasPickedElement = typeof payload.pickedElement === 'string' && payload.pickedElement.trim() !== '';
      const blockedElement = hasPickedElement ? blockedSource([payload.pickedElementUrl]) : undefined;
      const pickedElement = blockedElement
        ? withhold(blockedElement)
        : hasPickedElement
          ? `The user picked this element on the page; the request is about it:\n${wrapUntrustedWebContent('page_element', String(payload.pickedElement).slice(0, 4_000), { secrets: extractSecretStrings(cfg.secrets), scrubPatterns: true })}`
          : '';
      const selectionNote = blockedSelection ? withhold(blockedSelection) : '';
      // Context-menu selections arrive in the prompt, wrapped, or as a "> " quote when the user edited it
      // (shared/entry-requests.ts). From a blocked source both give way to the note; user-typed "> " lines go too.
      const entryWrapper = /<untrusted_web_content tool="selection">\n[\s\S]*?\n<\/untrusted_web_content>\n?/g;
      const blockedEntry =
        Array.isArray(payload.entrySourceUrls) || prompt.includes('<untrusted_web_content tool="selection">')
          ? blockedSource(payload.entrySourceUrls)
          : undefined;
      const entryNote = blockedEntry ? withhold(blockedEntry) : '';
      const stripped = blockedEntry
        ? prompt
            .replace(entryWrapper, `${entryNote}\n`)
            .replace(/^>.*(?:\n|$)/gm, '')
            .trim()
        : prompt;
      const safePrompt = stripped.includes(entryNote) ? stripped : `${entryNote}\n\n${stripped}`;
      const startInput: StartTaskInput = {
        prompt: safePrompt,
        ...(typeof payload.conversationId === 'string' && payload.conversationId.trim()
          ? { conversationId: payload.conversationId.trim() }
          : {}),
        ...(typeof payload.clientRequestId === 'string' && payload.clientRequestId.trim()
          ? { clientRequestId: payload.clientRequestId.trim() }
          : {}),
        ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
        ...(origin ? { origin } : {}),
        ...(typeof payload.providerId === 'string' && PROVIDER_ID_SET.has(payload.providerId)
          ? { providerId: payload.providerId as ProviderId }
          : {}),
        ...(typeof payload.modelId === 'string' && payload.modelId.trim() ? { modelId: payload.modelId.trim() } : {}),
        ...(typeof payload.supportsImageInput === 'boolean' ? { supportsImageInput: payload.supportsImageInput } : {}),
        ...(voiceContextLines && voiceContextLines.length > 0 ? { voiceContextLines } : {}),
        ...(m4Context?.siteReadingStateLines ? { siteReadingStateLines: m4Context.siteReadingStateLines } : {}),
        ...(m4Context?.matchingScripts ? { matchingScripts: m4Context.matchingScripts } : {}),
        ...(m4Context?.hasSiteNotes !== undefined ? { hasSiteNotes: m4Context.hasSiteNotes } : {}),
        ...(m4Context?.pageToolsSummary ? { pageToolsSummary: m4Context.pageToolsSummary } : {}),
        ...(repairTarget ? { repairTarget: { scriptId: repairTarget.scriptId, scriptName: repairTarget.scriptName } } : {}),
        pageContext: effectivePageContext,
        ...(selectionText || selectionNote || attached || pickedElement
          ? {
              attachedContextBlock: [
                selectionText
                  ? `The user selected this text on the page; the request is about it:\n${wrapUntrustedWebContent('page_selection', selectionText, { secrets: extractSecretStrings(cfg.secrets), scrubPatterns: true })}`
                  : selectionNote,
                pickedElement,
                attached?.block ?? ''
              ]
                .filter(Boolean)
                .join('\n\n')
            }
          : {}),
        ...(attached?.sources.length ? { attachedContentSources: attached.sources } : {}),
        ...(resolvedTabId !== undefined
          ? {
              capturePageSnapshot: () => captureTabSnapshot(resolvedTabId, api as ChromeToolsApi | undefined),
              captureScreenshot: () => captureTabVisibleImage(resolvedTabId, api as ChromeToolsApi | undefined)
            }
          : {})
      };

      const task = await taskService.startTask(startInput);
      if (repairTarget && task.status !== 'completed' && task.status !== 'failed' && task.status !== 'cancelled') {
        repairTargetsByTaskId.set(task.id, repairTarget);
      }
      return {
        taskId: task.id,
        task,
        summary: task.summary,
        ...(blockedSites.size > 0 ? { blockedSites: [...blockedSites] } : {})
      };
    },
    stopTask: async request => {
      const taskId = requireNonEmptyString(request.payload, 'taskId');
      const reason =
        isPlainRecord(request.payload) && typeof request.payload.reason === 'string' && request.payload.reason.trim()
          ? request.payload.reason.trim()
          : undefined;
      const stopped = await taskService.stopTask(taskId, reason);
      if (stopped) {
        repairTargetsByTaskId.delete(taskId);
      }
      return { stopped };
    },
    getTask: async request => {
      const taskId = requireNonEmptyString(request.payload, 'taskId');
      const task = await taskService.getTask(taskId);
      return { task: task ?? null };
    },
    listTasks: async request => {
      const limit = clampLimit(request.payload, 50, 200);
      const tasks = await taskService.listTasks(limit);
      return { tasks };
    },
    groupRunTabs: async request => {
      await taskService.groupRunTabs(requireNonEmptyString(request.payload, 'taskId'));
      return { ok: true };
    },
    closeRunTabs: async request => {
      await taskService.closeRunTabs(requireNonEmptyString(request.payload, 'taskId'));
      return { ok: true };
    },
    deleteTask: async request => {
      const taskId = requireNonEmptyString(request.payload, 'taskId');
      const deleted = await taskService.deleteTask(taskId);
      repairTargetsByTaskId.delete(taskId);
      if (canUseIdb) {
        try {
          await m4Handle.finishRun(taskId);
        } catch {
          // Best-effort cleanup for deleted tasks.
        }
      }
      return { deleted };
    },

    // --- Interactive Gates ---
    resolveConfirmation: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const requestId = requireNonEmptyString(payload, 'requestId');
      if (typeof payload.allow !== 'boolean') {
        throw createCodedError('INVALID_ARGUMENT', "Expected boolean field 'allow'.");
      }
      return await taskService.resolveConfirmation(requestId, payload.allow, payload.forTask === true);
    },
    resolveConsent: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const rawDecision = payload.decision;
      const decision =
        rawDecision === 'allowed' || rawDecision === 'declined' || rawDecision === 'dismissed'
          ? rawDecision
          : rawDecision === 'cancelled'
            ? 'dismissed'
            : null;
      if (!decision) {
        throw createCodedError('INVALID_ARGUMENT', "Consent decision must be 'allowed', 'declined', or 'dismissed'.");
      }
      const requestId = typeof payload.requestId === 'string' && payload.requestId.trim() ? payload.requestId.trim() : undefined;
      const providerId = payload.providerId !== undefined ? assertProviderId(payload.providerId) : undefined;
      return await taskService.resolveConsent({ requestId, providerId, decision });
    },
    listPendingConfirmations: async () => {
      const confirmations = await taskService.listPendingConfirmations();
      return { confirmations };
    },

    // --- History, Saved Answers & Export ---
    exportTask: async request => {
      const taskId = requireNonEmptyString(request.payload, 'taskId');
      return await taskService.exportTask(taskId);
    },
    listConversations: async request => {
      const limit = clampLimit(request.payload, 50, 200);
      const conversations = await taskService.listConversations(limit);
      return { conversations };
    },
    getConversation: async request => {
      const conversationId = requireNonEmptyString(request.payload, 'conversationId');
      const conversation = await taskService.getConversation(conversationId);
      return { conversation: conversation ?? null };
    },
    deleteConversation: async request => {
      const conversationId = requireNonEmptyString(request.payload, 'conversationId');
      await taskService.deleteConversation(conversationId);
      return { deleted: true };
    },
    setConversationKept: async request => {
      const conversationId = requireNonEmptyString(request.payload, 'conversationId');
      const kept = (request.payload as { kept?: unknown } | undefined)?.kept === true;
      return { updated: await taskService.setConversationKept(conversationId, kept), kept };
    },
    markConversationOpen: async request => {
      await openConversations.mark(requireNonEmptyString(request.payload, 'conversationId'));
      return { marked: true };
    },
    getHistoryRetention: async () => ({ days: await loadHistoryRetentionDays(api?.storage?.local) }),
    previewHistoryRetention: async request => {
      const days = normalizeHistoryRetentionDays((request.payload as { days?: unknown } | undefined)?.days);
      await openConversations.settled();
      return { count: canUseIdb ? await taskService.countExpiredConversations(days, await openConversations.read()) : 0 };
    },
    setHistoryRetention: async request => {
      const days = await saveHistoryRetentionDays(api?.storage?.local, (request.payload as { days?: unknown } | undefined)?.days);
      await syncHistoryCleanupAlarm(days);
      await runHistoryCleanup({ force: true });
      return { days };
    },
    listSavedAnswers: async request => {
      const limit = clampLimit(request.payload, 50, 100);
      const answers = await taskService.listSavedAnswers(limit);
      return { answers };
    },
    deleteSavedAnswer: async request => {
      const answerId = requireNonEmptyString(request.payload, 'answerId');
      await taskService.deleteSavedAnswer(answerId);
      return { deleted: true };
    },

    // --- Built-in AI Document Bridge ---
    builtinSummarizeResult: request => {
      const payload = request.payload as BuiltinSummarizeResultPayload;
      if (!isPlainRecord(payload) || typeof payload.requestId !== 'string' || typeof payload.ok !== 'boolean') {
        throw createCodedError('INVALID_ARGUMENT', 'Invalid builtinSummarizeResult payload.');
      }
      const handled = providers.handleBuiltinSummarizeResult(payload);
      return { handled };
    },

    // --- Watch Scheduler ---
    listWatched: async () => {
      const watched = await watchScheduler.list();
      return { watched };
    },
    toggleWatch: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const id = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : undefined;
      const meta = await resolveWatchMetadata(payload);
      const res = await watchScheduler.toggle({
        ...(id ? { id } : {}),
        ...(meta.siteId ? { siteId: meta.siteId } : {}),
        ...(meta.siteUrl ? { siteUrl: meta.siteUrl } : {}),
        ...(meta.topicId ? { topicId: meta.topicId } : {}),
        ...(meta.url ? { url: meta.url } : {}),
        ...(meta.title ? { title: meta.title } : {}),
        ...(meta.autoRefreshSummary !== undefined ? { autoRefreshSummary: meta.autoRefreshSummary } : {})
      });
      return {
        following: res.following,
        ...(res.watched ? { topic: res.watched } : {})
      };
    },
    addWatch: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const meta = await resolveWatchMetadata(payload);
      if (!meta.siteId || !meta.siteUrl || !meta.topicId || !meta.url) {
        throw createCodedError('INVALID_ARGUMENT', 'addWatch requires a recognized forum topic (url or siteId/siteUrl/topicId).');
      }
      const topic = await watchScheduler.follow({
        siteId: meta.siteId,
        siteUrl: meta.siteUrl,
        topicId: meta.topicId,
        url: meta.url,
        title: meta.title ?? meta.url,
        autoRefreshSummary: meta.autoRefreshSummary
      });
      return { topic };
    },
    removeWatch: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const idOrUrl =
        (typeof payload.id === 'string' && payload.id.trim()) || (typeof payload.url === 'string' && payload.url.trim()) || '';
      if (!idOrUrl) {
        throw createCodedError('INVALID_ARGUMENT', "removeWatch requires 'id' or 'url'.");
      }
      const removed = await watchScheduler.unfollow(idOrUrl);
      return { removed };
    },
    checkWatchedNow: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const watchedId = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : undefined;
      return await watchScheduler.checkNow({ ...(watchedId ? { watchedId } : {}) });
    },

    // --- Workspace Files ---
    workspaceList: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const prefix = typeof payload.prefix === 'string' ? payload.prefix : undefined;
      const recursive = payload.recursive === true;
      const entries = await workspace.listFiles(prefix, { recursive });
      return { entries };
    },
    workspaceRead: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const path = requireNonEmptyString(payload, 'path');
      const offset = typeof payload.offset === 'number' && Number.isFinite(payload.offset) ? Math.trunc(payload.offset) : undefined;
      const length = typeof payload.length === 'number' && Number.isFinite(payload.length) ? Math.trunc(payload.length) : undefined;
      return await workspace.readFile(path, {
        ...(offset !== undefined ? { offset } : {}),
        ...(length !== undefined ? { length } : {})
      });
    },
    workspaceWrite: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const path = requireNonEmptyString(payload, 'path');
      if (typeof payload.content !== 'string') {
        throw createCodedError('INVALID_ARGUMENT', "Expected string field 'content'.");
      }
      if (hasInvalidUtf8Content(payload.content)) {
        throw createCodedError('INVALID_ARGUMENT', 'Workspace files must contain valid UTF-8 text without NUL bytes.');
      }
      const mode = payload.mode === 'append' ? 'append' : 'overwrite';
      return await workspace.writeFile(path, payload.content, { mode });
    },
    workspaceDelete: async request => {
      const path = requireNonEmptyString(request.payload, 'path');
      const deleted = await workspace.deleteFile(path);
      return { deleted };
    },

    // --- M4 Userscripts, WebMCP & Site Learning Routes (27 routes, includes real spaNavigated) ---
    ...m4Handle.routes,

    // --- M5 Gemini Live Voice & TTS Routes (9 routes) ---
    ...m5.messageRoutes
  });

  const handlePermissionsChanged = async (change: 'added' | 'removed'): Promise<void> => {
    await syncDnr();
    if (change === 'added') {
      // New host access: re-sync content-script and userscript registrations that may have failed without it.
      await syncPersistentRegistrations();
    }
  };
  // Not top-level on purpose: a top-level tabs listener wakes the worker on every page load, title or favicon change.
  // They only retire GM menu commands, which live in memory, so a worker that slept has nothing to retire.
  const onTabRemoved = (tabId: number): void => {
    m4Handle.scriptManager.retireTabMenuCommands(tabId);
  };
  const onTabUpdated = (tabId: number, changeInfo: { status?: string }): void => {
    if (changeInfo.status === 'loading') {
      m4Handle.scriptManager.retireTabMenuCommands(tabId);
    }
  };
  m4Handle.scriptManager.setMenuPresenceListener(hasCommands => {
    if (hasCommands) {
      api?.tabs?.onRemoved?.addListener(onTabRemoved);
      api?.tabs?.onUpdated?.addListener(onTabUpdated);
    } else {
      api?.tabs?.onRemoved?.removeListener?.(onTabRemoved);
      api?.tabs?.onUpdated?.removeListener?.(onTabUpdated);
    }
  });

  // Every service-worker wake that loads the background, without blocking the handler that needed it: the state
  // message handlers need. The side panel behavior, the DNR rule, content scripts, userscripts and alarms persist
  // across worker restarts, so `onInstalled` / `onStartup` and the config and permission handlers re-sync them.
  void clearDnrRedirectSessionRules({ dnr: api?.declarativeNetRequest, extensionId: api?.runtime?.id });
  void restoreWakeState();

  const dispose = (): void => {
    repairTargetsByTaskId.clear();
    m4Handle.scriptManager.setMenuPresenceListener(null);
    api?.tabs?.onRemoved?.removeListener?.(onTabRemoved);
    api?.tabs?.onUpdated?.removeListener?.(onTabUpdated);
    m5.dispose();
    m4Handle.dispose();
    configStore.dispose();
  };

  const controller: BackgroundController = {
    configureSidePanel,
    syncDnr,
    router,
    handleInstalled,
    createEntryMenus: async () => (api ? await createEntryMenus(api) : undefined),
    handleStartup,
    handlePermissionsChanged,
    handleStorageChanged,
    handleAlarm,
    handleNotificationClicked,
    handleUserScriptMessage,
    handleEntryCommand: (command, tab) => (api ? handleEntryCommand(api, command, tab) : undefined),
    handleEntryMenuClick: (info, tab) => (api ? handleEntryMenuClick(api, info, tab) : undefined),
    taskService,
    watchScheduler,
    toolRegistry,
    workspace,
    providers,
    sites,
    runJsBridge,
    m4: m4Handle,
    m5,
    dispose
  };
  if (api && deps.registerListeners !== false) {
    registerBackgroundListeners(api, () => controller);
  }
  return controller;
}
