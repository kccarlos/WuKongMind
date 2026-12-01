// MV3 Service Worker entrypoint.
// - Registers all 9 Chrome event listeners synchronously at top level (no await before registration).
// - Configures Side Panel with exact `openPanelOnActionClick: true` (chrome-extensions Skill Rule 2).
// - Keeps local-model DNR rule synchronized on boot, install, startup, permission changes, and local secret changes.
// - Opens onboarding page ONLY on fresh install when onboarding has not been completed.
// - Wires all 22 M3 Agent Tools, TaskService, WatchScheduler, RunJsBridge, and all M1 + M3b message routes.
// - Zero DOM globals, zero .then() chains.

import { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry, type SiteRegistry } from '@/services/sites/site-registry';
import { exportBackup, type ExportBackupOptions, importBackup, type ImportBackupOptions } from '@/services/storage/backup';
import { ConfigStore, loadLocalFlags, loadLocalSecrets, loadPublicConfig, type StorageAreaLike } from '@/services/storage/config-store';
import { getDefaultDatabase, listAuditEntries, type WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { isUserScriptsAvailable } from '@/shared/permissions';
import { needsTermsAcceptance } from '@/shared/safety/terms';
import type { KnownCookie } from '@/shared/tools/untrusted-content';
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
  SiteId,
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
import { TASK_WAKE_ALARM } from './job-queue';
import { broadcast as defaultBroadcast, createMessageRouter, type RuntimeMessageListener } from './message-router';
import { type StartTaskInput, TaskService } from './task-service';
import { ToolRegistry } from './tool-registry';
import {
  captureTabSnapshot,
  captureTabVisibleImage,
  type ChromeCookiesApiLike,
  type ChromeNotificationsApiLike,
  type ChromeScriptingApiLike,
  type ChromeTabsApiLike,
  type ChromeToolsApi,
  type ChromeUserScriptsApiLike,
  type ChromeWindowsApiLike,
  fetchTabPageFacts,
  hasInvalidUtf8Content,
  registerAllM3Tools,
  type RunJsBridge
} from './tools';
import { buildWatchId, WATCH_CHECK_ALARM, type WatchAlarmsApiLike, WatchScheduler } from './watch-scheduler';

export const ONBOARDING_PAGE_PATH = 'src/onboarding/onboarding.html';

export const SIDE_PANEL_BEHAVIOR: Readonly<chrome.sidePanel.PanelBehavior> = Object.freeze({
  openPanelOnActionClick: true
});

const PROVIDER_ID_SET: ReadonlySet<string> = new Set(PROVIDER_IDS);
const VOICE_ENDPOINTS: ReadonlySet<string> = new Set(['aistudio', 'vertex']);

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
  };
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
  tabs?: ChromeTabsApiLike;
  windows?: ChromeWindowsApiLike;
  scripting?: ChromeScriptingApiLike;
  declarativeNetRequest?: DnrApiLike;
  userScripts?: ChromeUserScriptsApiLike;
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
  collectKnownCookies?: (hosts: readonly string[]) => Promise<readonly KnownCookie[]>;
  now?: () => number;
}

export interface BackgroundController {
  configureSidePanel: () => Promise<void>;
  syncDnr: () => Promise<SyncLocalModelDnrResult>;
  router: RuntimeMessageListener;
  handleInstalled: (details: chrome.runtime.InstalledDetails) => Promise<void>;
  handleStartup: () => Promise<void>;
  handleAlarm: (alarm: chrome.alarms.Alarm) => Promise<void>;
  handleNotificationClicked: (notificationId: string) => Promise<void>;
  handleUserScriptMessage: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void
  ) => boolean | undefined;
  taskService: TaskService;
  watchScheduler: WatchScheduler;
  toolRegistry: ToolRegistry;
  workspace: WorkspaceStore;
  providers: ProviderRegistry;
  sites: SiteRegistry;
  runJsBridge: RunJsBridge;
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
  const broadcastFn =
    deps.broadcast
    ?? (async event => {
      const runtimeForBroadcast = api?.runtime?.sendMessage ? { sendMessage: api.runtime.sendMessage } : undefined;
      await defaultBroadcast(event, runtimeForBroadcast);
    });

  const providers =
    deps.providers
    ?? new ProviderRegistry({
      configStore,
      recordAudit: async entry => {
        if (!canUseIdb) {
          return;
        }
        try {
          await db.putRecord('auditLog', entry);
        } catch {
          // Audit write failure must not abort provider operations.
        }
      },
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
      tabsApi: api?.tabs,
      windowsApi: api?.windows,
      runtimeApi: api?.runtime,
      broadcast: broadcastFn,
      now
    });

  const toolRegistry = deps.toolRegistry ?? new ToolRegistry({ now });
  const { runJsBridge } = registerAllM3Tools(toolRegistry, {
    chrome: api as ChromeToolsApi | undefined,
    watchScheduler,
    notificationsApi: api?.notifications,
    runtimeApi: api?.runtime,
    now
  });

  const collectKnownCookies =
    deps.collectKnownCookies
    ?? (async (hosts: readonly string[]): Promise<readonly KnownCookie[]> => {
      if (!api?.permissions?.contains || typeof api?.cookies?.getAll !== 'function') {
        return [];
      }
      const hasCookiesPerm = await api.permissions.contains({ permissions: ['cookies'] });
      if (!hasCookiesPerm) {
        return [];
      }
      const collected: KnownCookie[] = [];
      const seen = new Set<string>();
      for (const host of hosts) {
        const trimmed = host.trim().toLowerCase();
        if (!trimmed) {
          continue;
        }
        // Do NOT swallow errors when cookies permission is granted so TaskExport fails closed.
        const list = await api.cookies.getAll({ domain: trimmed });
        for (const cookie of list) {
          if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string' || cookie.value.length === 0) {
            continue;
          }
          const key = `${cookie.name}\u0000${cookie.value}`;
          if (!seen.has(key)) {
            seen.add(key);
            collected.push({ name: cookie.name, value: cookie.value });
          }
        }
      }
      return collected;
    });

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

      return {
        ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
        url,
        title,
        host,
        kind: recognized ? (recognized.isThread ? 'forumThread' : recognized.isList ? 'forumList' : 'ordinaryPage') : 'ordinaryPage',
        ...(recognized ? { siteId: recognized.siteId, siteUrl: recognized.siteUrl, siteName: recognized.name } : {}),
        ...(recognized?.topicId ? { topicId: recognized.topicId } : {}),
        isFollowing
      };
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
      appInfo: { version: manifestVersion, platform: 'chrome-extension' },
      now
    });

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

  const restoreBackgroundState = async (): Promise<void> => {
    if (!canUseIdb) {
      return;
    }
    try {
      await taskService.initialize();
    } catch (error: unknown) {
      console.warn('WukongMind: failed to restore task service state', error);
    }
    try {
      await watchScheduler.restore();
    } catch (error: unknown) {
      console.warn('WukongMind: failed to restore watch scheduler state', error);
    }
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
      const handledByTasks = await taskService.handleAlarm(alarm);
      if (!handledByTasks) {
        await watchScheduler.handleAlarm(alarm);
      }
    } catch (error: unknown) {
      console.warn('WukongMind: alarm handler failed', error);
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
    return runJsBridge.handleUserScriptMessage(message, sender, sendResponse);
  };

  const resolveWatchMetadata = async (payload: Record<string, unknown>) => {
    let siteId = typeof payload.siteId === 'string' ? (payload.siteId as SiteId) : undefined;
    let siteUrl = typeof payload.siteUrl === 'string' && payload.siteUrl.trim() ? payload.siteUrl.trim() : undefined;
    let topicId = typeof payload.topicId === 'string' && payload.topicId.trim() ? payload.topicId.trim() : undefined;
    const url = typeof payload.url === 'string' && payload.url.trim() ? payload.url.trim() : undefined;
    const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : undefined;
    const autoRefreshSummary = typeof payload.autoRefreshSummary === 'boolean' ? payload.autoRefreshSummary : undefined;
    const payloadTabId = typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? Math.trunc(payload.tabId) : undefined;

    if (url && (!siteId || !siteUrl || !topicId)) {
      let recognized = sites.recognize(url);
      if (!recognized) {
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
        topicId = topicId ?? recognized.topicId;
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
      return await configStore.loadPublicConfig();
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
      const result = await importBackup({ configStore, db, extensionVersion: manifestVersion, now }, raw, options);
      await syncDnr();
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
    spaNavigated: () => {
      return { ok: true };
    },

    // --- Page Context & Agent Runs ---
    getPageContext: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const tabId = typeof payload.tabId === 'number' && Number.isFinite(payload.tabId) ? Math.trunc(payload.tabId) : undefined;
      const pageContext = await resolvePageContext(tabId);
      return {
        ...pageContext,
        adapter: pageContext.siteId ?? null
      };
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
      const effectivePageContext = providedPageContext ?? (await resolvePageContext(tabId));
      const resolvedTabId = tabId ?? effectivePageContext.tabId;
      const origin: AgentRunOrigin | undefined =
        payload.origin === 'typed' || payload.origin === 'voice' || payload.origin === 'shortcut' ? payload.origin : undefined;

      const startInput: StartTaskInput = {
        prompt,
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
        pageContext: effectivePageContext,
        ...(resolvedTabId !== undefined
          ? {
              capturePageSnapshot: () => captureTabSnapshot(resolvedTabId, api as ChromeToolsApi | undefined),
              captureScreenshot: () => captureTabVisibleImage(resolvedTabId, api as ChromeToolsApi | undefined)
            }
          : {})
      };

      const task = await taskService.startTask(startInput);
      return {
        taskId: task.id,
        task,
        summary: task.summary
      };
    },
    stopTask: async request => {
      const taskId = requireNonEmptyString(request.payload, 'taskId');
      const reason =
        isPlainRecord(request.payload) && typeof request.payload.reason === 'string' && request.payload.reason.trim()
          ? request.payload.reason.trim()
          : undefined;
      const stopped = await taskService.stopTask(taskId, reason);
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
    deleteTask: async request => {
      const taskId = requireNonEmptyString(request.payload, 'taskId');
      const deleted = await taskService.deleteTask(taskId);
      return { deleted };
    },

    // --- Interactive Gates ---
    resolveConfirmation: async request => {
      const payload = isPlainRecord(request.payload) ? request.payload : {};
      const requestId = requireNonEmptyString(payload, 'requestId');
      if (typeof payload.allow !== 'boolean') {
        throw createCodedError('INVALID_ARGUMENT', "Expected boolean field 'allow'.");
      }
      return await taskService.resolveConfirmation(requestId, payload.allow);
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
    }
  });

  // Register all 9 Chrome event listeners SYNCHRONOUSLY in the initial turn (no await before registration).
  api?.runtime?.onInstalled?.addListener(details => {
    void handleInstalled(details);
  });
  api?.runtime?.onStartup?.addListener(() => {
    void handleStartup();
  });
  api?.permissions?.onAdded?.addListener(() => {
    void syncDnr();
  });
  api?.permissions?.onRemoved?.addListener(() => {
    void syncDnr();
  });
  api?.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === 'local' && Object.hasOwn(changes, LOCAL_STORAGE_KEYS.secrets)) {
      void syncDnr();
    }
  });
  api?.runtime?.onMessage?.addListener(router);
  api?.alarms?.onAlarm?.addListener(alarm => {
    void handleAlarm(alarm);
  });
  api?.notifications?.onClicked?.addListener(notificationId => {
    void handleNotificationClicked(notificationId);
  });
  api?.runtime?.onUserScriptMessage?.addListener(handleUserScriptMessage);

  // Kick off idempotent boot configuration without blocking listener registration.
  void configureSidePanel();
  void syncDnr();
  void restoreBackgroundState();

  return {
    configureSidePanel,
    syncDnr,
    router,
    handleInstalled,
    handleStartup,
    handleAlarm,
    handleNotificationClicked,
    handleUserScriptMessage,
    taskService,
    watchScheduler,
    toolRegistry,
    workspace,
    providers,
    sites,
    runJsBridge
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  initBackground();
}
