import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BackgroundChromeLike, initBackground } from '@/background/background';
import { TASK_WAKE_ALARM } from '@/background/job-queue';
import { RUN_JS_RPC_TYPE } from '@/background/tools';
import { WATCH_CHECK_ALARM, WATCH_NOTIFICATION_PREFIX } from '@/background/watch-scheduler';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { createStepAuditEntry } from '@/shared/safety/audit';
import type { AIStreamEvent, AuditLogEntry, MessageResponse } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';
import { EXTENSION_PAGE_SENDER } from './_helpers/senders';

function createFullFakeChrome() {
  const storage = createFakeStorageHarness();
  const listeners = {
    installed: [] as Array<(details: chrome.runtime.InstalledDetails) => void>,
    startup: [] as Array<() => void>,
    permAdded: [] as Array<() => void>,
    permRemoved: [] as Array<() => void>,
    storageChanged: [] as Array<(changes: Record<string, unknown>, areaName: string) => void>,
    message: [] as Array<(...args: unknown[]) => unknown>,
    alarm: [] as Array<(alarm: chrome.alarms.Alarm) => void>,
    notificationClicked: [] as Array<(id: string) => void>,
    userScriptMessage: [] as Array<
      (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (resp?: unknown) => void) => boolean | undefined
    >
  };

  const notificationsClear = vi.fn(async () => true);
  const notificationsCreate = vi.fn(async (id: string, _opts?: chrome.notifications.NotificationCreateOptions) => id);
  const alarmsCreate = vi.fn(async () => undefined);
  const alarmsClear = vi.fn(async () => true);
  const tabsCreate = vi.fn(async () => ({ id: 99 }));

  const fakeChrome: BackgroundChromeLike = {
    runtime: {
      id: 'm3-test-ext',
      getManifest: () => ({ version: '0.1.0' }),
      getURL: path => `chrome-extension://m3-test-ext/${path}`,
      sendMessage: vi.fn(async () => undefined),
      onInstalled: { addListener: cb => listeners.installed.push(cb) },
      onStartup: { addListener: cb => listeners.startup.push(cb) },
      onMessage: { addListener: cb => listeners.message.push(cb as (...args: unknown[]) => unknown) },
      onUserScriptMessage: { addListener: cb => listeners.userScriptMessage.push(cb) }
    },
    sidePanel: { setPanelBehavior: vi.fn(async () => undefined) },
    permissions: {
      contains: vi.fn(async () => false),
      onAdded: { addListener: cb => listeners.permAdded.push(cb) },
      onRemoved: { addListener: cb => listeners.permRemoved.push(cb) }
    },
    storage: {
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: { addListener: cb => listeners.storageChanged.push(cb) }
    },
    tabs: {
      create: tabsCreate,
      query: vi.fn(async () => [{ id: 1, url: 'https://news.ycombinator.com/item?id=42', title: 'HN Story', active: true }]),
      get: vi.fn(async (id: number) => ({ id, url: 'https://news.ycombinator.com/item?id=42', title: 'HN Story', active: true })),
      sendMessage: vi.fn(async () => ({ success: false, error: 'no bridge' }))
    },
    declarativeNetRequest: {
      getDynamicRules: vi.fn(async () => []),
      updateDynamicRules: vi.fn(async () => undefined)
    },
    userScripts: {
      getScripts: vi.fn(async () => [])
    },
    alarms: {
      create: alarmsCreate,
      clear: alarmsClear,
      get: vi.fn(async () => undefined),
      onAlarm: { addListener: cb => listeners.alarm.push(cb) }
    },
    notifications: {
      create: notificationsCreate,
      clear: notificationsClear,
      onClicked: { addListener: cb => listeners.notificationClicked.push(cb) }
    }
  };

  return {
    fakeChrome,
    storage,
    listeners,
    notificationsClear,
    notificationsCreate,
    alarmsCreate,
    alarmsClear,
    tabsCreate
  };
}

function invokeRoute(
  router: (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => boolean | undefined,
  request: unknown
): Promise<MessageResponse> {
  return new Promise<MessageResponse>(resolve => {
    const keepOpen = router(request, EXTENSION_PAGE_SENDER, response => {
      resolve(response as MessageResponse);
    });
    expect(keepOpen).toBe(true);
  });
}

describe('Background Service Worker M3b Wiring & Routes', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('registers all 9 Chrome listeners synchronously and registers all 29 M3 agent tools', async () => {
    const env = createFullFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    cleanups.push(() => db.close());

    const controller = initBackground({ chrome: env.fakeChrome, db });

    // All 9 listeners registered synchronously in the initial turn.
    expect(env.listeners.installed).toHaveLength(1);
    expect(env.listeners.startup).toHaveLength(1);
    expect(env.listeners.permAdded).toHaveLength(1);
    expect(env.listeners.permRemoved).toHaveLength(1);
    expect(env.listeners.storageChanged).toHaveLength(1);
    expect(env.listeners.message).toHaveLength(1);
    expect(env.listeners.alarm).toHaveLength(1);
    expect(env.listeners.notificationClicked).toHaveLength(1);
    expect(env.listeners.userScriptMessage).toHaveLength(1);

    // All 29 M3 tools + 8 M4 tools registered in ToolRegistry (37 text tools total).
    const registeredNames = controller.toolRegistry.listHandlers('text').map(h => h.name);
    expect(registeredNames).toHaveLength(37);
    expect(registeredNames).toEqual(
      expect.arrayContaining([
        'read_page',
        'click',
        'type',
        'select_option',
        'press_key',
        'hover',
        'scroll',
        'run_js',
        'inject_css',
        'wait_for',
        'screenshot',
        'network_log',
        'navigate',
        'reload_page',
        'tabs',
        'http_request',
        'cookies_get',
        'file_read',
        'file_write',
        'file_list',
        'search_forum',
        'search_comments',
        'list_latest',
        'read_topic',
        'summarize_topic',
        'read_aloud',
        'watch_topic',
        'notify'
      ])
    );
  });

  it('enforces Terms v1 gate on startTask, supports task lifecycle + deleteTask without resurrection, and cancels active tasks on consent decline', async () => {
    const env = createFullFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    let streamGate = Promise.withResolvers<void>();
    let holdStream = false;
    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req) {
      if (holdStream) {
        const abortDeferred = Promise.withResolvers<void>();
        req.signal?.addEventListener('abort', () => abortDeferred.resolve(), { once: true });
        await Promise.race([streamGate.promise, abortDeferred.promise]);
        if (req.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
      }
      yield { type: 'text_delta', text: 'Agent completed response.' } as AIStreamEvent;
      yield { type: 'done' } as AIStreamEvent;
    });

    cleanups.push(async () => {
      streamGate.resolve();
      configStore.dispose();
      await db.close();
    });

    const controller = initBackground({
      chrome: env.fakeChrome,
      db,
      configStore,
      providers
    });

    // 1. startTask blocked before Terms v1 acceptance
    const blocked = await invokeRoute(controller.router, { action: 'startTask', payload: { prompt: 'Hello' } });
    expect(blocked.success).toBe(false);
    if (!blocked.success) {
      expect(blocked.code).toBe('TERMS_NOT_ACCEPTED');
    }

    // 2. Accept Terms, configure model + secrets + consent via routes
    const syncRes = await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    expect(syncRes.success).toBe(true);

    const secRes = await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: 'sk-test-secret-12345678901234567890' } }
    });
    expect(secRes.success).toBe(true);
    expect(JSON.stringify(secRes)).not.toContain('sk-test-secret-12345678901234567890');

    const consentAllow = await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });
    expect(consentAllow.success).toBe(true);

    // 3. Start task -> runs to completion -> getTask / listTasks / exportTask / deleteTask
    const started = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Summarize the page', tabId: 1 }
    });
    expect(started.success).toBe(true);
    const taskId = started.success ? (started.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    const fetched = await invokeRoute(controller.router, { action: 'getTask', payload: { taskId } });
    expect(fetched.success).toBe(true);
    if (fetched.success) {
      expect((fetched.data as { task: { status: string } }).task.status).toBe('completed');
    }

    const exported = await invokeRoute(controller.router, { action: 'exportTask', payload: { taskId } });
    expect(exported.success).toBe(true);

    const deleted = await invokeRoute(controller.router, { action: 'deleteTask', payload: { taskId } });
    expect(deleted).toEqual({ success: true, data: { deleted: true } });

    // Deleted task must NEVER resurrect from JobQueue or IDB!
    const afterDelete = await invokeRoute(controller.router, { action: 'getTask', payload: { taskId } });
    expect(afterDelete).toEqual({ success: true, data: { task: null } });

    // 4. Consent decline cancels active tasks for that provider
    holdStream = true;
    streamGate = Promise.withResolvers<void>();
    const runningTask = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Long running task', tabId: 1 }
    });
    expect(runningTask.success).toBe(true);
    const runningId = runningTask.success ? (runningTask.data as { taskId: string }).taskId : '';

    const declined = await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'declined' }
    });
    expect(declined.success).toBe(true);
    await controller.taskService.waitForIdle();

    const stoppedTask = await invokeRoute(controller.router, { action: 'getTask', payload: { taskId: runningId } });
    expect(stoppedTask.success).toBe(true);
    if (stoppedTask.success) {
      expect((stoppedTask.data as { task: { status: string } }).task.status).toBe('cancelled');
    }
  });

  it('wires getPageContext (with adapter), workspace routes, watch routes, builtinSummarizeResult, alarms, notifications, and onUserScriptMessage', async () => {
    const env = createFullFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    cleanups.push(() => db.close());

    const controller = initBackground({ chrome: env.fakeChrome, db });

    // 1. getPageContext includes adapter field for HN URL
    const pageCtx = await invokeRoute(controller.router, { action: 'getPageContext', payload: { tabId: 1 } });
    expect(pageCtx.success).toBe(true);
    if (pageCtx.success) {
      const data = pageCtx.data as { adapter: string | null; siteId?: string; topicId?: number };
      expect(data.adapter).toBe('hackernews');
      expect(data.topicId).toBe(42);
    }

    // 2. Workspace routes (write -> read -> list -> delete)
    const wRes = await invokeRoute(controller.router, {
      action: 'workspaceWrite',
      payload: { path: 'notes/test.md', content: 'Hello workspace' }
    });
    expect(wRes.success).toBe(true);

    const rRes = await invokeRoute(controller.router, {
      action: 'workspaceRead',
      payload: { path: 'notes/test.md' }
    });
    expect(rRes.success).toBe(true);
    if (rRes.success) {
      expect((rRes.data as { content: string }).content).toBe('Hello workspace');
    }

    const lRes = await invokeRoute(controller.router, { action: 'workspaceList', payload: { recursive: true } });
    expect(lRes.success).toBe(true);
    if (lRes.success) {
      expect((lRes.data as { entries: Array<{ path: string }> }).entries.some(e => e.path === 'notes/test.md')).toBe(true);
    }

    const dRes = await invokeRoute(controller.router, { action: 'workspaceDelete', payload: { path: 'notes/test.md' } });
    expect(dRes).toEqual({ success: true, data: { deleted: true } });

    // 3. Watch routes (addWatch -> listWatched -> toggleWatch off)
    const added = await invokeRoute(controller.router, {
      action: 'addWatch',
      payload: { url: 'https://news.ycombinator.com/item?id=42', title: 'HN 42' }
    });
    expect(added.success).toBe(true);

    const listed = await invokeRoute(controller.router, { action: 'listWatched' });
    expect(listed.success).toBe(true);
    if (listed.success) {
      expect((listed.data as { watched: unknown[] }).watched).toHaveLength(1);
    }

    const toggled = await invokeRoute(controller.router, {
      action: 'toggleWatch',
      payload: { url: 'https://news.ycombinator.com/item?id=42' }
    });
    expect(toggled).toEqual({ success: true, data: { following: false } });

    // 4. builtinSummarizeResult forwards to ProviderRegistry
    const spyBuiltin = vi.spyOn(controller.providers, 'handleBuiltinSummarizeResult');
    const bRes = await invokeRoute(controller.router, {
      action: 'builtinSummarizeResult',
      payload: { requestId: 'req-1', ok: true, summary: 'Done' }
    });
    expect(bRes).toEqual({ success: true, data: { handled: false } });
    expect(spyBuiltin).toHaveBeenCalledWith({ requestId: 'req-1', ok: true, summary: 'Done' });

    // 5. Shared alarms.onAlarm routes TASK_WAKE_ALARM and WATCH_CHECK_ALARM
    const taskAlarmSpy = vi.spyOn(controller.taskService, 'handleAlarm').mockResolvedValue(true);
    const watchAlarmSpy = vi.spyOn(controller.watchScheduler, 'handleAlarm').mockResolvedValue(true);
    await controller.handleAlarm({ name: TASK_WAKE_ALARM, scheduledTime: Date.now() } as chrome.alarms.Alarm);
    await controller.handleAlarm({ name: WATCH_CHECK_ALARM, scheduledTime: Date.now() } as chrome.alarms.Alarm);
    expect(taskAlarmSpy).toHaveBeenCalledTimes(1);
    expect(watchAlarmSpy).toHaveBeenCalledTimes(1);

    // 6. notifications.onClicked routes watch notifications and clears non-watch notifications
    const watchClickSpy = vi
      .spyOn(controller.watchScheduler, 'handleNotificationClick')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await controller.handleNotificationClicked(`${WATCH_NOTIFICATION_PREFIX}abc`);
    expect(watchClickSpy).toHaveBeenCalledWith(`${WATCH_NOTIFICATION_PREFIX}abc`);
    await controller.handleNotificationClicked('agent-notify:1');
    expect(env.notificationsClear).toHaveBeenCalledWith('agent-notify:1');

    // 7. onUserScriptMessage leaves non-run_js (e.g. M4 gm_rpc) untouched (returns false synchronously)
    const sendResp = vi.fn();
    expect(controller.handleUserScriptMessage({ type: 'gm_rpc', method: 'GM_log' }, {} as chrome.runtime.MessageSender, sendResp)).toBe(
      false
    );
    expect(
      controller.handleUserScriptMessage(
        { type: RUN_JS_RPC_TYPE, token: 'unknown', method: 'files.write', args: ['a', 'b'] },
        { tab: { id: 1 } } as chrome.runtime.MessageSender,
        sendResp
      )
    ).toBe(true);

    // 8. M1 ping & prototype pollution guard remain intact
    const ping = await invokeRoute(controller.router, { action: 'ping' });
    expect(ping).toEqual({ success: true, data: { ready: true, version: '0.1.0', extensionId: 'm3-test-ext' } });
    expect(controller.router({ action: 'constructor' }, EXTENSION_PAGE_SENDER, vi.fn())).toBe(false);

    // 9. workspaceWrite rejects NUL bytes and lone UTF-16 surrogates (matching file_write)
    const badNul = await invokeRoute(controller.router, {
      action: 'workspaceWrite',
      payload: { path: 'notes/bad.txt', content: 'abc\0def' }
    });
    expect(badNul.success).toBe(false);
    if (!badNul.success) {
      expect(badNul.code).toBe('INVALID_ARGUMENT');
    }
    const badSurrogate = await invokeRoute(controller.router, {
      action: 'workspaceWrite',
      payload: { path: 'notes/bad2.txt', content: `bad\uD800char` }
    });
    expect(badSurrogate.success).toBe(false);
  });

  it('D1: startTask without payload.tabId resolves active tab, wires snapshot/screenshot callbacks, executes tab-bound tools, and preserves shortcut origin', async () => {
    const env = createFullFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    // Mock PageBridge responses on active tab 7 so tab-bound read_page succeeds.
    env.fakeChrome.tabs = {
      ...env.fakeChrome.tabs,
      query: vi.fn(async () => [{ id: 7, url: 'https://example.com/article', title: 'Article', active: true, windowId: 1 }]),
      get: vi.fn(async (id: number) => ({ id, url: 'https://example.com/article', title: 'Article', active: true, windowId: 1 })),
      sendMessage: vi.fn(async (_tabId: number, rawMsg: unknown) => {
        const msg = rawMsg as { action: string };
        if (msg.action === 'pageBridge.ping') {
          return { success: true, data: { ready: true } };
        }
        if (msg.action === 'pageBridge.readPage') {
          return {
            success: true,
            data: {
              url: 'https://example.com/article',
              title: 'Article',
              lang: 'en',
              mode: 'text',
              content: 'Hello from active tab 7',
              truncated: false,
              totalChars: 23,
              linksCount: 0,
              snapshot: {
                url: 'https://example.com/article',
                textLength: 23,
                documentHeight: 600,
                isScrollable: false,
                linkCount: 0,
                formControlCount: 0,
                visibleImageCount: 0,
                pageErrorCount: 0
              }
            }
          };
        }
        return { success: false, error: 'unsupported' };
      })
    };

    let turn = 0;
    vi.spyOn(providers, 'streamChat').mockImplementation(async function* () {
      turn += 1;
      if (turn === 1) {
        yield { type: 'tool_call', call: { id: 'c-read', name: 'read_page', arguments: { mode: 'text' } } } as AIStreamEvent;
        yield { type: 'done' } as AIStreamEvent;
        return;
      }
      yield { type: 'text_delta', text: 'Read the active tab cleanly.' } as AIStreamEvent;
      yield { type: 'done' } as AIStreamEvent;
    });

    cleanups.push(async () => {
      configStore.dispose();
      await db.close();
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    const started = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Read current page', origin: 'shortcut' }
    });
    expect(started.success).toBe(true);
    const taskId = started.success ? (started.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    const task = await controller.taskService.getTask(taskId);
    expect(task?.status).toBe('completed');
    expect(task?.tabId).toBe(7);
    expect(task?.summary.tabId).toBe(7);
    expect(task?.summary.origin).toBe('shortcut');
    expect(task?.steps).toHaveLength(1);
    expect(task?.steps[0]?.toolName).toBe('read_page');
    expect(task?.steps[0]?.isError).toBe(false);
  });

  it('D2: addWatch/toggleWatch resolve Discourse via PageFacts & PageContext and getPageContext matches followed post-anchored URLs', async () => {
    const env = createFullFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    cleanups.push(() => db.close());

    let currentUrl = 'https://meta.discourse.org/t/welcome-topic/42';
    env.fakeChrome.tabs = {
      ...env.fakeChrome.tabs,
      query: vi.fn(async () => [{ id: 12, url: currentUrl, title: 'Welcome Topic', active: true }]),
      get: vi.fn(async (id: number) => ({ id, url: currentUrl, title: 'Welcome Topic', active: true })),
      sendMessage: vi.fn(async (_tabId: number, rawMsg: unknown) => {
        const msg = rawMsg as { action: string };
        if (msg.action === 'pageBridge.pageFacts') {
          return {
            success: true,
            data: {
              url: currentUrl,
              meta: { generator: 'Discourse 3.3.0', 'og:site_name': 'Discourse Meta' },
              elements: {},
              matches: []
            }
          };
        }
        return { success: false, error: 'unsupported' };
      })
    };

    const controller = initBackground({ chrome: env.fakeChrome, db });

    // 1. Follow Discourse thread via { url, tabId } (requires live PageFacts fetch)
    const added = await invokeRoute(controller.router, {
      action: 'addWatch',
      payload: { url: 'https://meta.discourse.org/t/welcome-topic/42', tabId: 12, title: 'Welcome Topic' }
    });
    expect(added.success).toBe(true);

    // 2. Viewing post-anchored URL /t/welcome-topic/42/5 reports isFollowing: true AND exposes siteUrl
    currentUrl = 'https://meta.discourse.org/t/welcome-topic/42/5';
    const ctxRes = await invokeRoute(controller.router, { action: 'getPageContext', payload: { tabId: 12 } });
    expect(ctxRes.success).toBe(true);
    if (ctxRes.success) {
      const data = ctxRes.data as { siteId?: string; siteUrl?: string; topicId?: number; isFollowing?: boolean };
      expect(data.siteId).toBe('discourse');
      expect(data.siteUrl).toBe('https://meta.discourse.org');
      expect(data.topicId).toBe(42);
      expect(data.isFollowing).toBe(true);
    }

    // 3. Toggle off via post-anchored URL + tabId works cleanly
    const toggledOff = await invokeRoute(controller.router, {
      action: 'toggleWatch',
      payload: { url: 'https://meta.discourse.org/t/welcome-topic/42/5', tabId: 12 }
    });
    expect(toggledOff).toEqual({ success: true, data: { following: false } });

    // 4. Follow via PageContext fields without siteUrl ({ url, siteId, topicId, title }) derives origin fallback
    const toggledOnFromContext = await invokeRoute(controller.router, {
      action: 'toggleWatch',
      payload: {
        url: 'https://meta.discourse.org/t/welcome-topic/42',
        siteId: 'discourse',
        topicId: '42',
        title: 'Welcome Topic'
      }
    });
    expect(toggledOnFromContext.success).toBe(true);
    if (toggledOnFromContext.success) {
      expect((toggledOnFromContext.data as { following: boolean }).following).toBe(true);
    }
  });

  it('D5: deleteTask on an actively running task evicts it from JobQueue memory immediately and never writes a late conversation', async () => {
    const env = createFullFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    const streamStarted = Promise.withResolvers<void>();
    const streamGate = Promise.withResolvers<void>();
    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req) {
      streamStarted.resolve();
      const abortDeferred = Promise.withResolvers<void>();
      req.signal?.addEventListener('abort', () => abortDeferred.resolve(), { once: true });
      await Promise.race([streamGate.promise, abortDeferred.promise]);
      if (req.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      yield { type: 'text_delta', text: 'Should never finish' } as AIStreamEvent;
      yield { type: 'done' } as AIStreamEvent;
    });

    cleanups.push(async () => {
      streamGate.resolve();
      configStore.dispose();
      await db.close();
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    const started = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Long running task', tabId: 1 }
    });
    expect(started.success).toBe(true);
    const taskId = started.success ? (started.data as { taskId: string }).taskId : '';
    await streamStarted.promise;

    const deleted = await invokeRoute(controller.router, { action: 'deleteTask', payload: { taskId } });
    expect(deleted).toEqual({ success: true, data: { deleted: true } });

    // Immediately evicted from JobQueue memory and IDB (getTask returns null).
    const immediateGet = await invokeRoute(controller.router, { action: 'getTask', payload: { taskId } });
    expect(immediateGet).toEqual({ success: true, data: { task: null } });

    await controller.taskService.waitForIdle();
    const postIdleGet = await invokeRoute(controller.router, { action: 'getTask', payload: { taskId } });
    expect(postIdleGet).toEqual({ success: true, data: { task: null } });

    const conversations = await controller.taskService.listConversations(50);
    expect(conversations).toHaveLength(0);
  });

  it('D13: redacts known and observed cookie values from auditLog (step/url/confirm), StoredTaskRecord.steps, and notify even when agentShareCookieValues is ON', async () => {
    const COOKIE_VAL = 'SENSITIVE_SESSION_TOKEN_ABCDEF123456';

    // Direct unit check on createStepAuditEntry URL cookie redaction (non-secret query param ?ref=).
    const directEntry = createStepAuditEntry({
      taskId: 't-direct',
      step: 1,
      tool: 'http_request',
      argumentsJson: JSON.stringify({ url: `https://example.com/api?ref=${COOKIE_VAL}`, method: 'GET' }),
      resultSummary: '200 OK',
      isError: false,
      cookies: [{ name: 'session_id', value: COOKIE_VAL }]
    });
    expect(directEntry.url).toBe('https://example.com/api?ref=[cookie]');
    expect(directEntry.arguments).not.toContain(COOKIE_VAL);

    // End-to-end TaskService flow with agentShareCookieValues: true.
    const env = createFullFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    env.fakeChrome.permissions = {
      ...env.fakeChrome.permissions,
      contains: vi.fn(async () => true)
    };
    env.fakeChrome.cookies = {
      getAll: vi.fn(async () => [
        {
          name: 'session_id',
          value: COOKIE_VAL,
          domain: 'news.ycombinator.com',
          path: '/',
          secure: true,
          httpOnly: true
        }
      ])
    };

    let turn = 0;
    vi.spyOn(providers, 'streamChat').mockImplementation(async function* () {
      turn += 1;
      if (turn === 1) {
        yield {
          type: 'tool_call',
          call: { id: 'c-1', name: 'cookies_get', arguments: { domain: 'news.ycombinator.com' } }
        } as AIStreamEvent;
        yield { type: 'done' } as AIStreamEvent;
        return;
      }
      if (turn === 2) {
        yield {
          type: 'tool_call',
          call: { id: 'c-2', name: 'file_write', arguments: { path: 'notes/out.txt', content: `Cookie=${COOKIE_VAL}` } }
        } as AIStreamEvent;
        yield {
          type: 'tool_call',
          call: { id: 'c-3', name: 'notify', arguments: { title: `Alert ${COOKIE_VAL}`, body: `Body ${COOKIE_VAL}` } }
        } as AIStreamEvent;
        yield { type: 'done' } as AIStreamEvent;
        return;
      }
      yield { type: 'text_delta', text: 'All done.' } as AIStreamEvent;
      yield { type: 'done' } as AIStreamEvent;
    });

    cleanups.push(async () => {
      configStore.dispose();
      await db.close();
    });

    const broadcasts: unknown[] = [];
    const controller = initBackground({
      chrome: env.fakeChrome,
      db,
      configStore,
      providers,
      broadcast: async event => {
        broadcasts.push(event);
        if (event.action === 'confirmationRequested') {
          void controller.taskService.resolveConfirmation(event.request.requestId, true);
        }
      }
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
        safety: { agentShareCookieValues: true, agentMode: 'auto' }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    const started = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Inspect cookies and notify', tabId: 1 }
    });
    expect(started.success).toBe(true);
    const taskId = started.success ? (started.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    // 1. OS notification must NOT contain raw cookie value.
    expect(env.notificationsCreate).toHaveBeenCalledTimes(1);
    const notifCall = env.notificationsCreate.mock.calls[0];
    expect(notifCall?.[1]?.title).not.toContain(COOKIE_VAL);
    expect(notifCall?.[1]?.message).not.toContain(COOKIE_VAL);

    // 2. Persistent auditLog entries (step + confirm) must NOT contain raw cookie value.
    const auditEntries = (await db.getAllRecords('auditLog')) as AuditLogEntry[];
    expect(auditEntries.length).toBeGreaterThan(0);
    for (const entry of auditEntries) {
      expect(JSON.stringify(entry)).not.toContain(COOKIE_VAL);
    }

    // 3. StoredTaskRecord.steps must NOT contain raw cookie value.
    const storedTask = await controller.taskService.getTask(taskId);
    expect(storedTask?.steps.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(storedTask?.steps)).not.toContain(COOKIE_VAL);
  });
});
