import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type BackgroundChromeLike,
  initBackground,
  ONBOARDING_PAGE_PATH,
  SIDE_PANEL_BEHAVIOR,
  USER_SCRIPTS_AVAILABILITY_SESSION_KEY
} from '@/background/background';
import { LOCAL_MODEL_RULE_ID } from '@/background/dnr-headers';
import { ConfigStore } from '@/services/storage/config-store';
import { listAuditEntries, WukongDatabase } from '@/services/storage/db';
import { createTaskStartAuditEntry } from '@/shared/safety/audit';
import { LOCAL_STORAGE_KEYS, type MessageResponse } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';
import { EXTENSION_PAGE_SENDER } from './_helpers/senders';
import { bootServiceWorkerEntry } from './_helpers/service-worker-entry';

function createFakeChrome(options?: {
  extensionId?: string;
  grantedOrigins?: Set<string>;
  userScriptsMode?: 'available' | 'throw' | 'missing';
}) {
  const extensionId = options?.extensionId ?? 'wukong-ext-id';
  const grantedOrigins = options?.grantedOrigins ?? new Set<string>();
  const storage = createFakeStorageHarness();
  const dynamicRules: chrome.declarativeNetRequest.Rule[] = [];

  const installedListeners: Array<(details: chrome.runtime.InstalledDetails) => void> = [];
  const startupListeners: Array<() => void> = [];
  const messageListeners: Array<(...args: unknown[]) => unknown> = [];
  const permAddedListeners: Array<() => void> = [];
  const permRemovedListeners: Array<() => void> = [];
  const storageChangedListeners: Array<(changes: Record<string, unknown>, areaName: string) => void> = [];

  const setPanelBehavior = vi.fn(async () => undefined);
  const tabsCreate = vi.fn(async () => ({ id: 1 }));
  const updateDynamicRules = vi.fn(async ({ removeRuleIds, addRules }: chrome.declarativeNetRequest.UpdateRuleOptions) => {
    if (removeRuleIds) {
      for (const id of removeRuleIds) {
        const idx = dynamicRules.findIndex(r => r.id === id);
        if (idx >= 0) {
          dynamicRules.splice(idx, 1);
        }
      }
    }
    if (addRules) {
      dynamicRules.push(...addRules);
    }
  });

  const fakeChrome: BackgroundChromeLike & {
    storage: {
      sync: typeof storage.sync;
      local: typeof storage.local;
      session: typeof storage.session;
      onChanged: { addListener: (cb: (changes: Record<string, unknown>, areaName: string) => void) => void };
    };
  } = {
    runtime: {
      id: extensionId,
      getManifest: () => ({ version: '0.1.0' }),
      getURL: (path: string) => `chrome-extension://${extensionId}/${path}`,
      onInstalled: { addListener: cb => installedListeners.push(cb) },
      onStartup: { addListener: cb => startupListeners.push(cb) },
      onMessage: { addListener: cb => messageListeners.push(cb as (...args: unknown[]) => unknown) }
    },
    sidePanel: { setPanelBehavior },
    permissions: {
      contains: vi.fn(async ({ origins }) => Boolean(origins?.[0] && grantedOrigins.has(origins[0]))),
      onAdded: { addListener: cb => permAddedListeners.push(cb) },
      onRemoved: { addListener: cb => permRemovedListeners.push(cb) }
    },
    storage: {
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: {
        addListener: cb => storageChangedListeners.push(cb)
      }
    },
    tabs: { create: tabsCreate },
    declarativeNetRequest: {
      getDynamicRules: vi.fn(async () => [...dynamicRules]),
      updateDynamicRules
    }
  };

  if (options?.userScriptsMode === 'available') {
    fakeChrome.userScripts = { getScripts: vi.fn(async () => []) };
  } else if (options?.userScriptsMode === 'throw') {
    Object.defineProperty(fakeChrome, 'userScripts', {
      configurable: true,
      get() {
        throw new Error('Allow User Scripts is off');
      }
    });
  }

  return {
    fakeChrome,
    storage,
    dynamicRules,
    installedListeners,
    startupListeners,
    messageListeners,
    permAddedListeners,
    permRemovedListeners,
    storageChangedListeners,
    setPanelBehavior,
    tabsCreate,
    updateDynamicRules
  };
}

describe('MV3 Background Service Worker Boot', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('registers all 6 listeners synchronously at top level and loads the background only when an event needs it', async () => {
    const env = createFakeChrome({ extensionId: 'boot-test-id', userScriptsMode: 'available' });
    const { imported } = await bootServiceWorkerEntry(env.fakeChrome);

    // All 6 listeners MUST be registered synchronously in the initial module evaluation turn.
    expect(env.installedListeners).toHaveLength(1);
    expect(env.startupListeners).toHaveLength(1);
    expect(env.permAddedListeners).toHaveLength(1);
    expect(env.permRemovedListeners).toHaveLength(1);
    expect(env.storageChangedListeners).toHaveLength(1);
    expect(env.messageListeners).toHaveLength(1);

    // A wake parses only the entry: no background code, no boot work.
    await new Promise(r => setTimeout(r, 15));
    expect(imported).toEqual([]);
    expect(env.setPanelBehavior).not.toHaveBeenCalled();
    expect(env.updateDynamicRules).not.toHaveBeenCalled();

    // A storage change the background does not act on leaves it unloaded.
    env.storageChangedListeners[0]?.({ [LOCAL_STORAGE_KEYS.flags]: {} }, 'local');
    expect(imported).toEqual([]);

    // The first message loads the background synchronously and is answered by its router.
    const pageSender = {
      id: 'boot-test-id',
      url: 'chrome-extension://boot-test-id/src/sidepanel/sidepanel.html',
      origin: 'chrome-extension://boot-test-id'
    };
    const response = await new Promise<MessageResponse>(resolve => {
      expect(env.messageListeners[0]?.({ action: 'ping' }, pageSender, resolve)).toBe(true);
    });
    expect(response).toMatchObject({ success: true, data: { ready: true, extensionId: 'boot-test-id' } });
    expect(imported).toEqual(['/src/background/background-core.js']);
    // The router's sender checks still apply (T2-B24): another extension's page is ignored, a web page is refused.
    const ignored = vi.fn();
    expect(env.messageListeners[0]?.({ action: 'ping' }, EXTENSION_PAGE_SENDER, ignored)).toBe(false);
    expect(ignored).not.toHaveBeenCalled();
    const refused = vi.fn();
    const pageScript = { id: 'boot-test-id', url: 'https://example.com/', origin: 'https://example.com', tab: { id: 3 } };
    expect(env.messageListeners[0]?.({ action: 'getConfig' }, pageScript, refused)).toBe(false);
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'FORBIDDEN' }));
    // Side panel behavior and the DNR rule persist across worker restarts: a wake does not rewrite them.
    expect(env.setPanelBehavior).not.toHaveBeenCalled();
    expect(env.updateDynamicRules).not.toHaveBeenCalled();

    // Browser startup sets openPanelOnActionClick: true (exact spelling, Rule 2) and syncs the DNR rule.
    expect(SIDE_PANEL_BEHAVIOR).toEqual({ openPanelOnActionClick: true });
    env.startupListeners[0]?.();
    await vi.waitFor(() => {
      expect(env.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
      expect(env.dynamicRules).toHaveLength(1);
    });
    expect(env.dynamicRules[0]).toMatchObject({
      id: LOCAL_MODEL_RULE_ID,
      condition: {
        initiatorDomains: ['boot-test-id'],
        requestDomains: ['localhost', '127.0.0.1']
      }
    });
    expect(imported).toEqual(['/src/background/background-core.js']);
  });

  it('imports every on-demand script while the worker is installed, so later wakes may load them', async () => {
    const env = createFakeChrome({ extensionId: 'install-id' });
    const { imported } = await bootServiceWorkerEntry(env.fakeChrome, 'parsed');
    expect(imported).toEqual(['/src/background/background-core.js', '/src/background/js-parser.js']);
    expect(env.messageListeners).toHaveLength(1);
  });

  it('handles onInstalled (install vs update) and onStartup properly', async () => {
    const env = createFakeChrome({ extensionId: 'inst-id' });
    let onboardingCompleted = false;

    const controller = initBackground({
      chrome: env.fakeChrome,
      loadSecrets: async () => ({}),
      loadLocalFlags: async () => ({
        allSitesGranted: false,
        onboardingCompleted,
        voiceEnabled: false,
        didMigrateConfirmBeforeWritesDefault: true,
        sentMessageCount: 0
      })
    });

    env.setPanelBehavior.mockClear();
    env.tabsCreate.mockClear();

    // Fresh install with onboardingCompleted: false -> opens onboarding tab.
    await controller.handleInstalled({ reason: 'install' } as chrome.runtime.InstalledDetails);
    expect(env.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
    expect(env.tabsCreate).toHaveBeenCalledWith({
      url: `chrome-extension://inst-id/${ONBOARDING_PAGE_PATH}`
    });

    // Install when onboardingCompleted: true -> does NOT open onboarding tab.
    env.tabsCreate.mockClear();
    onboardingCompleted = true;
    await controller.handleInstalled({ reason: 'install' } as chrome.runtime.InstalledDetails);
    expect(env.tabsCreate).not.toHaveBeenCalled();

    // Extension update -> does NOT open onboarding tab.
    onboardingCompleted = false;
    await controller.handleInstalled({ reason: 'update', previousVersion: '0.0.9' } as chrome.runtime.InstalledDetails);
    expect(env.tabsCreate).not.toHaveBeenCalled();

    // onStartup -> reapplies side panel behavior & syncs DNR.
    env.setPanelBehavior.mockClear();
    await controller.handleStartup();
    expect(env.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
  });

  it('re-syncs DNR on permissions changes and wk_local_secrets changes only', async () => {
    const granted = new Set<string>();
    const env = createFakeChrome({ extensionId: 'dyn-id', grantedOrigins: granted });
    let currentSecrets: Record<string, { baseUrl?: string }> = {
      ollama: { baseUrl: 'http://lan-ollama.local:11434' }
    };

    const controller = initBackground({
      chrome: env.fakeChrome,
      loadSecrets: async () => currentSecrets
    });

    // A wake leaves the persisted rule alone; install, update and browser startup write it.
    await new Promise(r => setTimeout(r, 15));
    expect(env.updateDynamicRules).not.toHaveBeenCalled();
    await controller.handleStartup();
    expect(env.dynamicRules).toHaveLength(1);
    expect(env.dynamicRules[0]?.condition.requestDomains).toEqual(['localhost', '127.0.0.1']);

    // Grant custom host permission -> permissions.onAdded updates DNR.
    granted.add('http://lan-ollama.local/*');
    env.permAddedListeners[0]?.();
    await vi.waitFor(() => {
      expect(env.dynamicRules[0]?.condition.requestDomains).toEqual(['localhost', '127.0.0.1', 'lan-ollama.local']);
    });

    // Revoke custom host permission -> permissions.onRemoved removes it from DNR.
    granted.delete('http://lan-ollama.local/*');
    env.permRemovedListeners[0]?.();
    await vi.waitFor(() => {
      expect(env.dynamicRules[0]?.condition.requestDomains).toEqual(['localhost', '127.0.0.1']);
    });

    // Unrelated sync/local storage changes do NOT trigger DNR sync.
    const callsBefore = env.updateDynamicRules.mock.calls.length;
    env.storageChangedListeners[0]?.({ wk_sync_general: {} }, 'sync');
    env.storageChangedListeners[0]?.({ [LOCAL_STORAGE_KEYS.flags]: {} }, 'local');
    await new Promise(r => setTimeout(r, 15));
    expect(env.updateDynamicRules.mock.calls.length).toBe(callsBefore);

    // Local secrets change DOES trigger DNR sync.
    granted.add('https://lm.lan/*');
    currentSecrets = { lmstudio: { baseUrl: 'https://lm.lan:1234/v1' } };
    env.storageChangedListeners[0]?.({ [LOCAL_STORAGE_KEYS.secrets]: {} }, 'local');
    await vi.waitFor(() => {
      expect(env.dynamicRules[0]?.condition.requestDomains).toEqual(['localhost', '127.0.0.1', 'lm.lan']);
    });
  });

  it('serves baseline message routes (ping, getConfig [non-secret], checkUserScripts, syncDnrRules, getAuditLog)', async () => {
    const env = createFakeChrome({ extensionId: 'routes-id', userScriptsMode: 'throw' });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session
    });
    await configStore.setProviderSecret('openai', { apiKey: 'sk-do-not-expose' });

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    await db.putRecord('auditLog', createTaskStartAuditEntry({ taskId: 't1', prompt: 'hello', time: new Date('2026-12-01T01:00:00Z') }));
    await db.putRecord('auditLog', createTaskStartAuditEntry({ taskId: 't2', prompt: 'world', time: new Date('2026-12-01T02:00:00Z') }));

    const controller = initBackground({
      chrome: env.fakeChrome,
      loadSecrets: () => configStore.getSecrets(),
      loadPublicConfig: () => configStore.loadPublicConfig(),
      listAuditLog: limit => listAuditEntries(limit, db)
    });

    const invoke = (req: unknown) =>
      new Promise<MessageResponse>(resolve => {
        const keepOpen = controller.router(req, EXTENSION_PAGE_SENDER, resolve);
        expect(keepOpen).toBe(true);
      });

    const ping = await invoke({ action: 'ping' });
    expect(ping).toEqual({ success: true, data: { ready: true, version: '0.1.0', extensionId: 'routes-id' } });

    const cfg = await invoke({ action: 'getConfig' });
    expect(cfg.success).toBe(true);
    expect(JSON.stringify(cfg)).not.toContain('sk-do-not-expose');
    if (cfg.success) {
      const data = cfg.data as { providers: { openai?: { hasApiKey: boolean } } };
      expect(data.providers.openai?.hasApiKey).toBe(true);
    }

    // Throwing chrome.userScripts getter returns available: false safely.
    const us = await invoke({ action: 'checkUserScripts' });
    expect(us).toEqual({ success: true, data: { available: false } });

    const dnrRes = await invoke({ action: 'syncDnrRules' });
    expect(dnrRes.success).toBe(true);
    if (dnrRes.success) {
      expect((dnrRes.data as { requestDomains: string[] }).requestDomains).toEqual(['localhost', '127.0.0.1']);
    }

    const audit = await invoke({ action: 'getAuditLog', payload: { limit: 1 } });
    expect(audit.success).toBe(true);
    if (audit.success) {
      const entries = (audit.data as { entries: Array<{ taskId: string }> }).entries;
      expect(entries).toHaveLength(1);
      expect(entries[0]?.taskId).toBe('t2');
    }

    // Prototype keys return false synchronously.
    const noopSend = vi.fn();
    expect(controller.router({ action: '__proto__' }, EXTENSION_PAGE_SENDER, noopSend)).toBe(false);
    expect(controller.router({ action: 'toString' }, EXTENSION_PAGE_SENDER, noopSend)).toBe(false);
    expect(noopSend).not.toHaveBeenCalled();

    configStore.dispose();
    await db.close();
  });

  it('restores only wake state on a service-worker wake and leaves persistent registrations to onInstalled/onStartup', async () => {
    const env = createFakeChrome({ extensionId: 'wake-id' });
    let userScriptsAvailable = false;
    const userScriptsRegister = vi.fn(async () => undefined);
    Object.defineProperty(env.fakeChrome, 'userScripts', {
      configurable: true,
      get() {
        if (!userScriptsAvailable) {
          throw new Error('Allow User Scripts is off');
        }
        return { getScripts: vi.fn(async () => []), register: userScriptsRegister, unregister: vi.fn(async () => undefined) };
      }
    });
    const registerContentScripts = vi.fn(async () => undefined);
    const alarmsCreate = vi.fn(async () => undefined);
    const fakeChrome = env.fakeChrome as BackgroundChromeLike;
    fakeChrome.scripting = {
      executeScript: vi.fn(async () => []),
      getRegisteredContentScripts: vi.fn(async () => []),
      registerContentScripts,
      unregisterContentScripts: vi.fn(async () => undefined)
    } as unknown as BackgroundChromeLike['scripting'];
    fakeChrome.alarms = {
      create: alarmsCreate,
      clear: vi.fn(async () => true),
      get: vi.fn(async () => undefined),
      onAlarm: { addListener: vi.fn() }
    } as unknown as BackgroundChromeLike['alarms'];

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const controller = initBackground({ chrome: fakeChrome, db, loadSecrets: async () => ({}) });

    // Wake: the session flag records that userScripts are unavailable; nothing is (re-)registered.
    await vi.waitFor(async () => {
      const stored = await env.storage.session.get(USER_SCRIPTS_AVAILABILITY_SESSION_KEY);
      expect(stored[USER_SCRIPTS_AVAILABILITY_SESSION_KEY]).toBe(false);
    });
    expect(registerContentScripts).not.toHaveBeenCalled();
    expect(alarmsCreate).not.toHaveBeenCalled();
    expect(userScriptsRegister).not.toHaveBeenCalled();

    // Browser startup re-syncs registrations (SPA observer content script, update-check alarm).
    await controller.handleStartup();
    expect(registerContentScripts).toHaveBeenCalled();
    expect(alarmsCreate).toHaveBeenCalledWith('wukongmind-script-update-check', expect.objectContaining({ periodInMinutes: 1440 }));
    controller.dispose();

    // The user turns on "Allow User Scripts" (no event reaches the extension); the next wake notices the
    // flip recorded in session storage and re-syncs registrations once.
    userScriptsAvailable = true;
    registerContentScripts.mockClear();
    const woken = initBackground({ chrome: fakeChrome, db, loadSecrets: async () => ({}) });
    await vi.waitFor(async () => {
      const stored = await env.storage.session.get(USER_SCRIPTS_AVAILABILITY_SESSION_KEY);
      expect(stored[USER_SCRIPTS_AVAILABILITY_SESSION_KEY]).toBe(true);
      expect(registerContentScripts).toHaveBeenCalled();
    });

    woken.dispose();
    await db.close();
  });

  it('keeps the History cleanup alarm only while this device has a limit', async () => {
    const env = createFakeChrome({ extensionId: 'retention-id' });
    const alarms = new Map<string, chrome.alarms.AlarmCreateInfo>();
    const fakeChrome = env.fakeChrome as BackgroundChromeLike;
    fakeChrome.alarms = {
      create: vi.fn(async (name: string, info: chrome.alarms.AlarmCreateInfo) => void alarms.set(name, info)),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
      get: vi.fn(async (name: string) =>
        alarms.has(name) ? ({ name, scheduledTime: 0, ...alarms.get(name) } as chrome.alarms.Alarm) : undefined
      ),
      onAlarm: { addListener: vi.fn() }
    } as unknown as BackgroundChromeLike['alarms'];
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const controller = initBackground({ chrome: fakeChrome, db, loadSecrets: async () => ({}) });
    const invoke = (req: unknown) =>
      new Promise<MessageResponse>(resolve => {
        controller.router(req, EXTENSION_PAGE_SENDER, resolve);
      });

    // Default (Forever): startup registers no cleanup alarm.
    await controller.handleStartup();
    expect(alarms.has('wk-history-cleanup')).toBe(false);

    // A limit adds the daily alarm; Forever removes it again.
    expect((await invoke({ action: 'setHistoryRetention', payload: { days: 30 } })).success).toBe(true);
    expect(alarms.get('wk-history-cleanup')).toEqual(expect.objectContaining({ periodInMinutes: 1440 }));
    expect((await invoke({ action: 'setHistoryRetention', payload: { days: 0 } })).success).toBe(true);
    expect(alarms.has('wk-history-cleanup')).toBe(false);

    // A limit already saved on this device: startup (re)creates the alarm when it is missing.
    await env.storage.local.set({ wk_local_history_retention: 7 });
    await controller.handleStartup();
    expect(alarms.has('wk-history-cleanup')).toBe(true);
    await env.storage.local.set({ wk_local_history_retention: 0 });
    await controller.handleStartup();
    expect(alarms.has('wk-history-cleanup')).toBe(false);

    controller.dispose();
    await db.close();
  });

  it('a failed read of the History limit never stops the other startup registrations', async () => {
    const env = createFakeChrome({ extensionId: 'retention-fail-id' });
    const alarmsCreate = vi.fn(async () => undefined);
    const fakeChrome = env.fakeChrome as BackgroundChromeLike;
    fakeChrome.alarms = {
      create: alarmsCreate,
      clear: vi.fn(async () => true),
      get: vi.fn(async () => undefined),
      onAlarm: { addListener: vi.fn() }
    } as unknown as BackgroundChromeLike['alarms'];
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const controller = initBackground({ chrome: fakeChrome, db, loadSecrets: async () => ({}) });
    await env.storage.session.remove(USER_SCRIPTS_AVAILABILITY_SESSION_KEY);
    const realGet = env.storage.local.get.bind(env.storage.local);
    env.storage.local.get = async keys => {
      if (keys === 'wk_local_history_retention') throw new Error('storage unavailable');
      return realGet(keys);
    };

    await controller.handleStartup();
    // The registrations after the cleanup alarm still ran: the userScripts availability write landed.
    const stored = await env.storage.session.get(USER_SCRIPTS_AVAILABILITY_SESSION_KEY);
    expect(stored).toHaveProperty(USER_SCRIPTS_AVAILABILITY_SESSION_KEY);
    expect(alarmsCreate).not.toHaveBeenCalledWith('wk-history-cleanup', expect.anything());

    controller.dispose();
    await db.close();
  });
});
