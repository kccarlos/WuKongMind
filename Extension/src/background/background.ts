// MV3 Service Worker entrypoint.
// - Registers all 10 Chrome event listeners synchronously at top level (no await before registration).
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
  ScriptRepairTarget,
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
import { type M4ExtensionsHandle, registerM4Extensions, type TaskM4ContextEnrichment } from './m4-wiring';
import { broadcast as defaultBroadcast, createMessageRouter, type RuntimeMessageListener } from './message-router';
import { SCRIPT_UPDATE_CHECK_ALARM, type ScriptManagerChromeApi } from './script-manager';
import { type StartTaskInput, TaskService } from './task-service';
import { ToolRegistry } from './tool-registry';
import {
  captureTabSnapshot,
  captureTabVisibleImage,
  type ChromeCookiesApiLike,
  type ChromeNotificationsApiLike,
  type ChromeTabsApiLike,
  type ChromeToolsApi,
  type ChromeUserScriptsApiLike,
  type ChromeWindowsApiLike,
  fetchTabPageFacts,
  hasInvalidUtf8Content,
  registerAllM3Tools,
  type RunJsBridge
} from './tools';
import type { ChromeScriptingContentRegistrationApiLike, PageToolChromeApi } from './tools/page-tools';
import { type RegisteredM5VoiceExtensions, registerM5VoiceExtensions, type VoiceChromeApiLike } from './voice-bridge';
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
  tabs?: Omit<ChromeTabsApiLike, 'onRemoved'> & {
    onRemoved?: {
      addListener: (cb: (tabId: number) => void) => void;
      removeListener?: (cb: (tabId: number) => void) => void;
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

  let cachedKnownSecrets: string[] = [];
  const refreshCachedSecrets = async (): Promise<void> => {
    try {
      const loaded = await loadSecretsFn();
      cachedKnownSecrets = extractSecretStrings(loaded);
    } catch {
      // Keep previously cached secrets on transient storage read failures.
    }
  };
  const collectKnownSecrets = deps.collectKnownSecrets ?? (() => cachedKnownSecrets);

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
    collectKnownCookies,
    captureSnapshot: tabId => captureTabSnapshot(tabId, api as ChromeToolsApi | undefined),
    getRepairTarget: ctx => repairTargetsByTaskId.get(ctx.taskId) ?? null,
    now
  });
  const m4Handle = m4;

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

  const restoreBackgroundState = async (): Promise<void> => {
    await refreshCachedSecrets();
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
    try {
      await m4Handle.restoreRegisteredScripts();
    } catch (error: unknown) {
      console.warn('WukongMind: failed to restore registered userScripts', error);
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
    if (areaName === 'local' && Object.hasOwn(changes, LOCAL_STORAGE_KEYS.secrets)) {
      await refreshCachedSecrets();
      await syncDnr();
      return;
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
        ...(m4Context?.siteReadingStateLines ? { siteReadingStateLines: m4Context.siteReadingStateLines } : {}),
        ...(m4Context?.matchingScripts ? { matchingScripts: m4Context.matchingScripts } : {}),
        ...(m4Context?.hasSiteNotes !== undefined ? { hasSiteNotes: m4Context.hasSiteNotes } : {}),
        ...(m4Context?.pageToolsSummary ? { pageToolsSummary: m4Context.pageToolsSummary } : {}),
        ...(repairTarget ? { repairTarget: { scriptId: repairTarget.scriptId, scriptName: repairTarget.scriptName } } : {}),
        pageContext: effectivePageContext,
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
    },

    // --- M4 Userscripts, WebMCP & Site Learning Routes (27 routes, includes real spaNavigated) ---
    ...m4Handle.routes,

    // --- M5 Gemini Live Voice & TTS Routes (9 routes) ---
    ...m5.messageRoutes
  });

  // Register all 10 Chrome event listeners SYNCHRONOUSLY in the initial turn (no await before registration).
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
    void handleStorageChanged(changes, areaName);
  });
  api?.runtime?.onMessage?.addListener(router);
  api?.alarms?.onAlarm?.addListener(alarm => {
    void handleAlarm(alarm);
  });
  api?.notifications?.onClicked?.addListener(notificationId => {
    void handleNotificationClicked(notificationId);
  });
  api?.runtime?.onUserScriptMessage?.addListener(handleUserScriptMessage);
  api?.tabs?.onRemoved?.addListener(tabId => {
    m4Handle.scriptManager.retireTabMenuCommands(tabId);
  });

  // Kick off idempotent boot configuration without blocking listener registration.
  void configureSidePanel();
  void syncDnr();
  void restoreBackgroundState();

  const dispose = (): void => {
    repairTargetsByTaskId.clear();
    m5.dispose();
    m4Handle.dispose();
    configStore.dispose();
  };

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
    runJsBridge,
    m4: m4Handle,
    m5,
    dispose
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  initBackground();
}
