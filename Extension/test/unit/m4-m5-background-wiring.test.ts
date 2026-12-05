import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeUserTurnMessage, runAgentLoop, scrubWireExchangeForPersistence } from '@/background/agent-loop';
import { type BackgroundChromeLike, type BackgroundDeps, initBackground } from '@/background/background';
import { SCRIPT_UPDATE_CHECK_ALARM } from '@/background/script-manager';
import { RUN_JS_RPC_TYPE } from '@/background/tools';
import { ALL_VOICE_TOOL_NAMES, SHARED_VOICE_TOOL_NAMES, VOICE_ONLY_TOOL_NAMES } from '@/background/voice-bridge';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { ConfigStore, SYNC_KEYS } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { GM_LIFECYCLE_MESSAGE_TYPE, GM_RPC_MESSAGE_TYPE } from '@/shared/scripts/gm-protocol';
import { CANONICAL_TOOL_ORDER } from '@/shared/tools/tool-definitions';
import type {
  AIRequest,
  AIStreamEvent,
  AIWireExchange,
  AuditLogEntry,
  BroadcastEvent,
  ConversationRecord,
  MessageAction,
  MessageResponse,
  SavedAnswerRecord,
  SiteToolState,
  StoredTaskRecord
} from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';
import { contentScriptSender, EXTENSION_PAGE_SENDER } from './_helpers/senders';
import { bootServiceWorkerEntry } from './_helpers/service-worker-entry';

const EXTENSION_ROOT = resolve(import.meta.dirname, '../..');

const M4_TEXT_TOOLS = [
  'script_save',
  'script_list',
  'script_read',
  'script_update',
  'script_delete',
  'page_tools_list',
  'page_tool_call',
  'site_learning_report'
] as const;

/**
 * Compile-time exhaustiveness table asserting every single `MessageAction` literal (86 total)
 * is accounted for by the wired background router (40 base + 27 M4 + 9 M5).
 */
const ALL_EXPECTED_MESSAGE_ACTIONS: Record<MessageAction, true> = {
  // Base (40 — M3 spaNavigated stub removed so M4 owns spaNavigated)
  ping: true,
  getConfig: true,
  checkUserScripts: true,
  syncDnrRules: true,
  getAuditLog: true,
  getUserScriptsStatus: true,
  updateSyncConfig: true,
  updateLocalSecrets: true,
  updateConsent: true,
  updateFlags: true,
  exportBackup: true,
  importBackup: true,
  listModels: true,
  listAuditLog: true,
  clearAuditLog: true,
  getPageContext: true,
  getPageSelection: true,
  highlightCitation: true,
  pickElement: true,
  startTask: true,
  stopTask: true,
  getTask: true,
  listTasks: true,
  deleteTask: true,
  groupRunTabs: true,
  closeRunTabs: true,
  resolveConfirmation: true,
  resolveConsent: true,
  listPendingConfirmations: true,
  exportTask: true,
  listConversations: true,
  getConversation: true,
  deleteConversation: true,
  setConversationKept: true,
  markConversationOpen: true,
  getHistoryRetention: true,
  previewHistoryRetention: true,
  setHistoryRetention: true,
  listSavedAnswers: true,
  deleteSavedAnswer: true,
  builtinSummarizeResult: true,
  listWatched: true,
  toggleWatch: true,
  addWatch: true,
  removeWatch: true,
  checkWatchedNow: true,
  workspaceList: true,
  workspaceRead: true,
  workspaceWrite: true,
  workspaceDelete: true,
  // M4 (27)
  listScripts: true,
  toggleScript: true,
  deleteScript: true,
  importScriptUrl: true,
  resolveScriptApproval: true,
  spaNavigated: true,
  getScript: true,
  saveScript: true,
  updateScript: true,
  rollbackScript: true,
  undoDeleteScript: true,
  clearScriptErrors: true,
  previewScriptImport: true,
  confirmScriptImport: true,
  checkScriptUpdates: true,
  clearScriptAiCache: true,
  getScriptMenuCommands: true,
  listMenuCommands: true,
  invokeScriptMenuCommand: true,
  invokeMenuCommand: true,
  buildScriptRepairContext: true,
  listPendingScriptApprovals: true,
  getSiteInspector: true,
  listSiteStates: true,
  forgetSite: true,
  listPageTools: true,
  runToolTrial: true,
  // M5 (9)
  startVoice: true,
  stopVoice: true,
  ttsSpeak: true,
  ttsStop: true,
  voiceDispatchTool: true,
  voiceGetConfig: true,
  voiceRecordUsage: true,
  voiceOpenMicPermission: true,
  voiceSessionStatus: true
};

interface FakeChromeOptions {
  tabUrl?: string;
  tabTitle?: string;
  userScriptsThrow?: boolean;
  cookiesByDomain?: Record<string, Array<{ name: string; value: string }>>;
  pageReadContent?: string;
}

function createWiredFakeChrome(options: FakeChromeOptions = {}) {
  const storage = createFakeStorageHarness();
  const tabUrl = options.tabUrl ?? 'https://forum.custom.example/topic/101';
  const tabTitle = options.tabTitle ?? 'Custom Forum Thread 101';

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
    >,
    tabsRemoved: [] as Array<(tabId: number) => void>
  };

  const registeredUserScripts = new Map<string, chrome.userScripts.RegisteredUserScript>();
  const registeredContentScripts = new Map<string, { id: string }>();

  const userScriptsGetScripts = vi.fn(async (filter?: chrome.userScripts.UserScriptFilter) => {
    const all = [...registeredUserScripts.values()];
    if (filter?.ids) {
      return all.filter(s => filter.ids?.includes(s.id));
    }
    return all;
  });
  const userScriptsRegister = vi.fn(async (scripts: chrome.userScripts.RegisteredUserScript[]) => {
    for (const s of scripts) {
      registeredUserScripts.set(s.id, s);
    }
  });
  const userScriptsUpdate = vi.fn(async (scripts: chrome.userScripts.RegisteredUserScript[]) => {
    for (const s of scripts) {
      registeredUserScripts.set(s.id, s);
    }
  });
  const userScriptsUnregister = vi.fn(async (filter?: chrome.userScripts.UserScriptFilter) => {
    if (!filter?.ids) {
      registeredUserScripts.clear();
      return;
    }
    for (const id of filter.ids) {
      registeredUserScripts.delete(id);
    }
  });
  const userScriptsConfigureWorld = vi.fn(async () => undefined);
  const userScriptsExecute = vi.fn(async (_injection?: unknown) => [{ result: { ok: true } }]);

  const scriptingGetRegistered = vi.fn(async (filter?: { ids?: string[] }) => {
    const all = [...registeredContentScripts.values()];
    if (filter?.ids) {
      return all.filter(s => filter.ids?.includes(s.id));
    }
    return all;
  });
  const scriptingRegister = vi.fn(async (scripts: Array<{ id: string }>) => {
    for (const s of scripts) {
      registeredContentScripts.set(s.id, { id: s.id });
    }
  });
  const scriptingUnregister = vi.fn(async (filter?: { ids?: string[] }) => {
    if (!filter?.ids) {
      registeredContentScripts.clear();
      return;
    }
    for (const id of filter.ids) {
      registeredContentScripts.delete(id);
    }
  });
  const scriptingExecuteScript = vi.fn(async () => [{ result: { tools: [], droppedCount: 0, nativeModelContextDetected: false } }]);

  const alarmsCreate = vi.fn(async () => undefined);
  const alarmsClear = vi.fn(async () => true);
  const tabsCreate = vi.fn(async (props: chrome.tabs.CreateProperties) => ({ id: 55, url: props.url, active: true }));
  const tabsUpdate = vi.fn(async (id: number, props: chrome.tabs.UpdateProperties) => ({ id, url: props.url ?? tabUrl, active: true }));

  const fakeChrome: BackgroundChromeLike = {
    runtime: {
      id: 'm4m5-wire-ext',
      getManifest: () => ({ version: '0.1.0' }),
      getURL: path => `chrome-extension://m4m5-wire-ext/${path}`,
      sendMessage: vi.fn(async () => undefined),
      onInstalled: { addListener: cb => listeners.installed.push(cb) },
      onStartup: { addListener: cb => listeners.startup.push(cb) },
      onMessage: { addListener: cb => listeners.message.push(cb as (...args: unknown[]) => unknown) },
      onUserScriptMessage: { addListener: cb => listeners.userScriptMessage.push(cb) }
    },
    sidePanel: { setPanelBehavior: vi.fn(async () => undefined) },
    permissions: {
      contains: vi.fn(async () => true),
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
      update: tabsUpdate,
      query: vi.fn(async () => [{ id: 10, url: tabUrl, title: tabTitle, active: true, windowId: 1 }]),
      get: vi.fn(async (id: number) => ({ id, url: tabUrl, title: tabTitle, active: true, windowId: 1 })),
      sendMessage: vi.fn(async (_tabId: number, rawMsg: unknown) => {
        const msg = rawMsg as { action?: string };
        if (msg.action === 'pageBridge.ping') {
          return { success: true, data: { ready: true } };
        }
        if (msg.action === 'pageBridge.networkLog') {
          return { success: true, data: [] };
        }
        if (msg.action === 'pageBridge.readPage' && options.pageReadContent !== undefined) {
          return { success: true, data: { content: options.pageReadContent, mode: 'text', truncated: false } };
        }
        return { success: false, error: 'no bridge' };
      }),
      onRemoved: { addListener: cb => listeners.tabsRemoved.push(cb) }
    },
    scripting: {
      executeScript: scriptingExecuteScript,
      getRegisteredContentScripts: scriptingGetRegistered,
      registerContentScripts: scriptingRegister,
      unregisterContentScripts: scriptingUnregister
    },
    declarativeNetRequest: {
      getDynamicRules: vi.fn(async () => []),
      updateDynamicRules: vi.fn(async () => undefined)
    },
    alarms: {
      create: alarmsCreate,
      clear: alarmsClear,
      get: vi.fn(async () => undefined),
      onAlarm: { addListener: cb => listeners.alarm.push(cb) }
    },
    notifications: {
      create: vi.fn(async (id: string) => id),
      clear: vi.fn(async () => true),
      onClicked: { addListener: cb => listeners.notificationClicked.push(cb) }
    },
    ...(options.cookiesByDomain
      ? {
          cookies: {
            getAll: vi.fn(async (details: { domain?: string }) => {
              const domain = details.domain?.toLowerCase() ?? '';
              return (options.cookiesByDomain?.[domain] ?? []).map(c => ({
                name: c.name,
                value: c.value,
                domain,
                path: '/',
                secure: true,
                httpOnly: true
              }));
            })
          }
        }
      : {})
  };

  if (options.userScriptsThrow) {
    Object.defineProperty(fakeChrome, 'userScripts', {
      configurable: true,
      get() {
        throw new Error('Allow User Scripts is disabled');
      }
    });
  } else {
    fakeChrome.userScripts = {
      getScripts: userScriptsGetScripts,
      register: userScriptsRegister,
      update: userScriptsUpdate,
      unregister: userScriptsUnregister,
      configureWorld: userScriptsConfigureWorld,
      execute: userScriptsExecute
    };
  }

  return {
    fakeChrome,
    storage,
    listeners,
    registeredUserScripts,
    registeredContentScripts,
    userScriptsGetScripts,
    userScriptsRegister,
    userScriptsUpdate,
    userScriptsUnregister,
    userScriptsConfigureWorld,
    userScriptsExecute,
    scriptingExecuteScript,
    alarmsCreate,
    alarmsClear,
    tabsCreate,
    tabsUpdate
  };
}

function invokeRoute(
  router: (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => boolean | undefined,
  request: unknown,
  sender: chrome.runtime.MessageSender = EXTENSION_PAGE_SENDER
): Promise<MessageResponse> {
  return new Promise<MessageResponse>(resolve => {
    const keepOpen = router(request, sender, response => {
      resolve(response as MessageResponse);
    });
    expect(keepOpen).toBe(true);
  });
}

describe('Joint M4+M5 Background Service Worker Integration Wiring', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.resetModules();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('registers exact 37 text tools, 14 voice tools, 45 total handlers, learned-slot & TTS delegates, and exploration-cap wrappers', async () => {
    const env = createWiredFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const broadcasts: BroadcastEvent[] = [];
    const mockFetch: typeof fetch = vi.fn(async () => {
      const pcmBytes = new Uint8Array(64);
      const b64 = Buffer.from(pcmBytes).toString('base64');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: b64 } }]
              }
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const controller = initBackground({
      chrome: env.fakeChrome,
      db,
      fetchImpl: mockFetch,
      broadcast: async event => {
        broadcasts.push(event);
      }
    });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    // 1. Exact tool counts & names: 37 text, 14 voice (6 both + 8 voice-only), 45 total.
    const textHandlers = controller.toolRegistry.listHandlers('text');
    const voiceHandlers = controller.toolRegistry.listHandlers('voice');
    const allHandlers = controller.toolRegistry.listHandlers();

    expect(textHandlers).toHaveLength(37);
    expect(voiceHandlers).toHaveLength(14);
    expect(allHandlers).toHaveLength(45);

    const textNames = textHandlers.map(h => h.name);
    expect(textNames).toEqual(expect.arrayContaining([...CANONICAL_TOOL_ORDER]));
    expect(textNames).toEqual(expect.arrayContaining([...M4_TEXT_TOOLS]));

    const voiceNames = voiceHandlers.map(h => h.name);
    expect(voiceNames).toEqual(expect.arrayContaining([...ALL_VOICE_TOOL_NAMES]));
    expect(voiceHandlers.filter(h => h.surface === 'both').map(h => h.name)).toEqual(expect.arrayContaining([...SHARED_VOICE_TOOL_NAMES]));
    expect(voiceHandlers.filter(h => h.surface === 'voice').map(h => h.name)).toEqual(expect.arrayContaining([...VOICE_ONLY_TOOL_NAMES]));

    // Text declarations expose all 37 tools when flags are enabled.
    const textDecls = controller.toolRegistry.getTextDeclarations({
      supportsImageInput: true,
      agentPageToolsEnabled: true,
      browserScriptsEnabled: true
    });
    expect(textDecls).toHaveLength(37);
    expect(textDecls.map(d => d.name)).toEqual([...CANONICAL_TOOL_ORDER]);

    // Voice declarations expose all 14 voice tools.
    const voiceDecls = controller.toolRegistry.getVoiceDeclarations({
      supportsImageInput: false,
      agentPageToolsEnabled: true,
      browserScriptsEnabled: true
    });
    expect(voiceDecls).toHaveLength(14);

    // 2. LearnedSlotDelegate is installed and resolves read_topic via learned reader when no built-in adapter matches.
    expect(controller.toolRegistry.getLearnedSlotDelegate()).toBe(controller.m4.siteLearningService);

    const learnedScript = await controller.m4.scriptManager.saveScript({
      name: 'Custom Forum Reader',
      matchRules: ['https://forum.custom.example/*'],
      js: '// learned reader',
      enabled: true,
      provides: ['read_topic'],
      threadMatches: ['https://forum.custom.example/topic/*'],
      testUrls: ['https://forum.custom.example/topic/101'],
      source: { kind: 'agent', userPrompt: 'Learn forum.custom.example' }
    });

    const learnedScriptHash = createHash('sha256').update(learnedScript.js).digest('hex');
    const learnedState: SiteToolState & { updatedAt: number } = {
      host: 'forum.custom.example',
      slots: {
        read_topic: {
          status: 'learned',
          scriptId: learnedScript.id,
          scriptHash: learnedScriptHash,
          verifiedAt: new Date().toISOString(),
          repairFailures: 0,
          testUrls: ['https://forum.custom.example/topic/101'],
          postStarts: {}
        }
      },
      threadMatch: ['https://forum.custom.example/topic/*'],
      listMatch: [],
      log: [],
      updatedAt: Date.now()
    };
    await db.putRecord('siteStates', { ...learnedState });

    vi.spyOn(controller.m4.pageToolClient, 'callTool').mockResolvedValueOnce({
      ok: true,
      json: JSON.stringify({
        shape: {
          kind: 'thread',
          title: 'Learned Custom Topic',
          url: 'https://forum.custom.example/topic/101',
          posts: [
            { number: 1, author: 'alice', body: 'First post extracted by learned reader.' },
            { number: 2, author: 'bob', body: 'Second reply extracted by learned reader.' }
          ]
        }
      }),
      bytes: 256,
      durationMs: 12
    });

    const cfg = await controller.m4.scriptManager.listScripts();
    expect(cfg.some(s => s.id === learnedScript.id)).toBe(true);

    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    cleanups.push(() => configStore.dispose());
    const fullConfig = await configStore.loadConfig();

    const readTopicRes = await controller.toolRegistry.dispatch(
      { id: 'call-learned-1', name: 'read_topic', arguments: { url: 'https://forum.custom.example/topic/101' } },
      {
        taskId: 'task-learned-1',
        stepNumber: 1,
        origin: 'typed',
        tabId: 10,
        pageContext: {
          tabId: 10,
          url: 'https://forum.custom.example/topic/101',
          title: 'Custom Forum Thread 101',
          host: 'forum.custom.example',
          kind: 'ordinaryPage'
        },
        config: fullConfig,
        limits: {
          browserAgentMaxSteps: 10,
          browserAgentTruncationLimit: 30_000,
          agentMaxTopicReads: 5,
          agentReadLimit: 20,
          forumContextLimit: 10_000,
          summaryBatchLimit: 55_000,
          agentMode: 'ask' as const,
          agentSaveScriptsWithoutAsking: false,
          agentShareCookieValues: false,
          agentPageToolsEnabled: true,
          developerMode: false
        },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace: controller.workspace,
        providers: controller.providers,
        sites: controller.sites,
        budget: { topicReadsUsed: 0, maxTopicReads: 5 },
        askConfirmation: async () => true,
        authorizeProvider: async () => undefined,
        recordAudit: async () => undefined,
        broadcast: async event => {
          broadcasts.push(event);
        },
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      }
    );

    expect(readTopicRes.result.isError).toBe(false);
    expect(readTopicRes.result.content).toContain('Learned Custom Topic');
    expect(readTopicRes.result.content).toContain('First post extracted by learned reader.');

    // 3. TtsDelegate is installed and read_aloud emits ttsPlaybackStarted + ttsAudioChunk + ttsPlaybackDone through broadcastFn.
    expect(controller.toolRegistry.getTtsDelegate()).toBe(controller.m5.ttsDelegate);

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: { voice: { ttsEngine: 'google', provider: 'aistudio' } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: 'AIza-test-tts-key-1234567890' } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'gemini', status: 'allowed' }
    });
    broadcasts.length = 0;

    const readAloudRes = await controller.toolRegistry.dispatch(
      { id: 'call-tts-1', name: 'read_aloud', arguments: { text: 'Hello from wired read aloud.' } },
      {
        taskId: 'task-tts-1',
        stepNumber: 1,
        origin: 'typed',
        tabId: 10,
        pageContext: {
          tabId: 10,
          url: 'https://forum.custom.example/topic/101',
          title: 'Custom Forum Thread 101',
          host: 'forum.custom.example',
          kind: 'ordinaryPage'
        },
        config: await configStore.loadConfig(),
        limits: {
          browserAgentMaxSteps: 10,
          browserAgentTruncationLimit: 30_000,
          agentMaxTopicReads: 5,
          agentReadLimit: 20,
          forumContextLimit: 10_000,
          summaryBatchLimit: 55_000,
          agentMode: 'ask' as const,
          agentSaveScriptsWithoutAsking: false,
          agentShareCookieValues: false,
          agentPageToolsEnabled: true,
          developerMode: false
        },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace: controller.workspace,
        providers: controller.providers,
        sites: controller.sites,
        budget: { topicReadsUsed: 0, maxTopicReads: 5 },
        askConfirmation: async () => true,
        authorizeProvider: async () => undefined,
        recordAudit: async () => undefined,
        broadcast: async event => {
          broadcasts.push(event);
        },
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      }
    );

    expect(readAloudRes.result.isError).toBe(false);
    expect(broadcasts.some(e => e.action === 'ttsPlaybackStarted')).toBe(true);
    expect(broadcasts.some(e => e.action === 'ttsAudioChunk')).toBe(true);
    expect(broadcasts.some(e => e.action === 'ttsPlaybackDone')).toBe(true);

    // 4. Exploration-cap guard wraps `network_log` and `run_js` (probe 4 nudges, probe 5 refuses).
    const capSym = Symbol.for('wukongmind.learningCapGuarded.v1');
    const netHandler = controller.toolRegistry.get('network_log');
    const runJsHandler = controller.toolRegistry.get('run_js');
    expect((netHandler as unknown as Record<PropertyKey, unknown>)?.[capSym]).toBe(true);
    expect((runJsHandler as unknown as Record<PropertyKey, unknown>)?.[capSym]).toBe(true);

    const probeCtx = {
      taskId: 'task-cap-1',
      stepNumber: 1,
      origin: 'typed' as const,
      tabId: 10,
      pageContext: {
        tabId: 10,
        url: 'https://unlearned.example/posts/1',
        title: 'Unlearned Site',
        host: 'unlearned.example',
        kind: 'ordinaryPage' as const
      },
      config: fullConfig,
      limits: {
        browserAgentMaxSteps: 10,
        browserAgentTruncationLimit: 30_000,
        agentMaxTopicReads: 5,
        agentReadLimit: 20,
        forumContextLimit: 10_000,
        summaryBatchLimit: 55_000,
        agentMode: 'auto' as const,
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      signal: new AbortController().signal,
      db,
      configStore,
      workspace: controller.workspace,
      providers: controller.providers,
      sites: controller.sites,
      budget: { topicReadsUsed: 0, maxTopicReads: 5 },
      askConfirmation: async () => true,
      authorizeProvider: async () => undefined,
      recordAudit: async () => undefined,
      broadcast: async () => undefined,
      collectKnownSecrets: () => [],
      collectKnownCookies: async () => []
    };

    // Armed Learn-on-Ask task: list_latest refusal arms the 4-probe cap -> probes 1..4 allowed, probe 5 refused.
    const armRes = await controller.toolRegistry.dispatch({ id: 'arm', name: 'list_latest', arguments: {} }, probeCtx);
    expect(armRes.result.isError).toBe(true);
    expect(armRes.result.content).toContain('No reading tool for this site yet');

    const p1 = await controller.toolRegistry.dispatch({ id: 'p1', name: 'network_log', arguments: { limit: 5 } }, probeCtx);
    const p2 = await controller.toolRegistry.dispatch({ id: 'p2', name: 'network_log', arguments: { limit: 5 } }, probeCtx);
    const p3 = await controller.toolRegistry.dispatch({ id: 'p3', name: 'network_log', arguments: { limit: 5 } }, probeCtx);
    const p4 = await controller.toolRegistry.dispatch({ id: 'p4', name: 'network_log', arguments: { limit: 5 } }, probeCtx);
    const p5 = await controller.toolRegistry.dispatch({ id: 'p5', name: 'network_log', arguments: { limit: 5 } }, probeCtx);

    expect(p1.result.isError).toBe(false);
    expect(p2.result.isError).toBe(false);
    expect(p3.result.isError).toBe(false);
    expect(p4.result.isError).toBe(false);
    expect(p5.result.isError).toBe(true);
    expect(p5.result.summary).toBe('Exploration limit');

    // Unarmed task: 5th exploration probe on an unlearned site receives the soft exploration nudge note.
    const unarmedCtx = { ...probeCtx, taskId: 'task-cap-unarmed' };
    for (let i = 1; i <= 4; i += 1) {
      const r = await controller.toolRegistry.dispatch({ id: `u${i}`, name: 'network_log', arguments: { limit: 5 } }, unarmedCtx);
      expect(r.result.isError).toBe(false);
    }
    const u5 = await controller.toolRegistry.dispatch({ id: 'u5', name: 'network_log', arguments: { limit: 5 } }, unarmedCtx);
    expect(u5.result.isError).toBe(false);
    expect(u5.result.content).toContain('stop exploring');
  });

  it('registers its Chrome listeners at module top-level before any microtask, and no tab listeners', async () => {
    const env = createWiredFakeChrome();
    const { imported } = await bootServiceWorkerEntry(env.fakeChrome);
    expect(imported).toEqual([]);

    // All 10 MV3 event listeners MUST be registered synchronously during module evaluation.
    expect(env.listeners.installed).toHaveLength(1);
    expect(env.listeners.startup).toHaveLength(1);
    expect(env.listeners.permAdded).toHaveLength(1);
    expect(env.listeners.permRemoved).toHaveLength(1);
    expect(env.listeners.storageChanged).toHaveLength(1);
    expect(env.listeners.message).toHaveLength(1);
    expect(env.listeners.alarm).toHaveLength(1);
    expect(env.listeners.notificationClicked).toHaveLength(1);
    expect(env.listeners.userScriptMessage).toHaveLength(1);
    // Tab listeners wake the worker on every tab close: they are added only once there is state to clean up
    // (menu commands, the click tool's ref scopes; see perf-wakeups.test.ts).
    expect(env.listeners.tabsRemoved).toHaveLength(0);

    // A userscript message loads the background synchronously and keeps the handler's synchronous answer.
    const sendResponse = vi.fn();
    const sender = { tab: { id: 10 }, url: 'https://forum.custom.example/topic/101', frameId: 0 } as chrome.runtime.MessageSender;
    expect(env.listeners.userScriptMessage[0]?.({ type: 'unrelated_ping' }, sender, sendResponse)).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
    expect(imported).toEqual(['/src/background/background-core.js']);
    expect(env.listeners.tabsRemoved).toHaveLength(0);
  });

  it('dual-routes onUserScriptMessage cleanly across run_js, gm_rpc, gm_lifecycle, and unrelated messages', async () => {
    const env = createWiredFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const controller = initBackground({ chrome: env.fakeChrome, db });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    const sender = { tab: { id: 10 }, url: 'https://forum.custom.example/topic/101', frameId: 0 } as chrome.runtime.MessageSender;

    // 1. run_js envelope -> handled by runJsBridge (returns true synchronously).
    const runJsResp = vi.fn();
    const runJsHandled = controller.handleUserScriptMessage(
      { type: RUN_JS_RPC_TYPE, token: 'unknown-token', method: 'files.write', args: ['a.txt', 'hello'] },
      sender,
      runJsResp
    );
    expect(runJsHandled).toBe(true);

    // 2. gm_rpc envelope -> handled by m4.scriptManager (returns true synchronously, responds async).
    const gmRpcResp = vi.fn();
    const gmRpcHandled = controller.handleUserScriptMessage(
      {
        type: GM_RPC_MESSAGE_TYPE,
        scriptId: 'nonexistent-script',
        worldId: 'wk-world-nonexistent',
        nonce: 'nonce-1',
        method: 'GM_getValue',
        args: ['k', null]
      },
      sender,
      gmRpcResp
    );
    expect(gmRpcHandled).toBe(true);
    await vi.waitFor(() => {
      expect(gmRpcResp).toHaveBeenCalledTimes(1);
    });

    // 3. gm_lifecycle envelope -> handled by m4.scriptManager (returns true synchronously).
    const gmLifeResp = vi.fn();
    const gmLifeHandled = controller.handleUserScriptMessage(
      {
        type: GM_LIFECYCLE_MESSAGE_TYPE,
        scriptId: 'nonexistent-script',
        worldId: 'wk-world-nonexistent',
        nonce: 'nonce-1',
        event: 'load',
        payload: { loadId: 'l1', docToken: 'd1' }
      },
      sender,
      gmLifeResp
    );
    expect(gmLifeHandled).toBe(true);
    await vi.waitFor(() => {
      expect(gmLifeResp).toHaveBeenCalledTimes(1);
    });

    // 4. Unrelated message -> returns false synchronously and never calls sendResponse.
    const otherResp = vi.fn();
    expect(controller.handleUserScriptMessage({ type: 'unrelated_ping', foo: 'bar' }, sender, otherResp)).toBe(false);
    expect(otherResp).not.toHaveBeenCalled();
  });

  it('wires onInstalled/onStartup restoration, SCRIPT_UPDATE_CHECK_ALARM, SYNC_KEYS.SAFETY kill-switch, tabs.onRemoved, and !canUseIdb resilience', async () => {
    const env = createWiredFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const controller = initBackground({ chrome: env.fakeChrome, db });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    // Save an enabled script so restoration & kill-switch have real state to operate on.
    const saved = await controller.m4.scriptManager.saveScript({
      name: 'Highlight Badge',
      matchRules: ['https://forum.custom.example/*'],
      js: 'console.info("hi");',
      enabled: true,
      source: { kind: 'agent', userPrompt: 'Add highlight badge' }
    });
    expect(saved.enabled).toBe(true);

    // 1. onInstalled (update) & onStartup restore registered scripts and schedule update-check alarm.
    env.userScriptsRegister.mockClear();
    env.alarmsCreate.mockClear();
    env.registeredUserScripts.clear();

    await controller.handleInstalled({ reason: 'update', previousVersion: '0.0.9' } as chrome.runtime.InstalledDetails);
    expect(env.userScriptsRegister).toHaveBeenCalled();
    expect(env.alarmsCreate).toHaveBeenCalledWith(
      SCRIPT_UPDATE_CHECK_ALARM,
      expect.objectContaining({ periodInMinutes: expect.any(Number) })
    );

    env.userScriptsRegister.mockClear();
    env.registeredUserScripts.clear();
    await controller.handleStartup();
    expect(env.userScriptsRegister).toHaveBeenCalled();

    // 2. alarms.onAlarm routes SCRIPT_UPDATE_CHECK_ALARM to M4 update checker.
    const checkUpdatesSpy = vi.spyOn(controller.m4.scriptManager, 'checkForUpdates').mockResolvedValue([]);
    await controller.handleAlarm({ name: SCRIPT_UPDATE_CHECK_ALARM, scheduledTime: Date.now() } as chrome.alarms.Alarm);
    expect(checkUpdatesSpy).toHaveBeenCalledTimes(1);

    // 3. storage.onChanged for SYNC_KEYS.SAFETY propagates browserScriptsEnabled kill-switch to M4.
    const syncKillSpy = vi.spyOn(controller.m4.scriptManager, 'syncKillSwitch');
    await env.storage.sync.set({
      [SYNC_KEYS.SAFETY]: { browserScriptsEnabled: false }
    });
    env.listeners.storageChanged[0]?.({ [SYNC_KEYS.SAFETY]: { newValue: { browserScriptsEnabled: false } } }, 'sync');
    await vi.waitFor(() => {
      expect(syncKillSpy).toHaveBeenCalledWith(false);
    });

    // 4. tabs.onRemoved retires tab menu commands cleanly (listened to once a menu command exists).
    expect(env.listeners.tabsRemoved).toHaveLength(0);
    await env.storage.sync.set({ [SYNC_KEYS.SAFETY]: { browserScriptsEnabled: true } });
    env.listeners.storageChanged[0]?.({ [SYNC_KEYS.SAFETY]: { newValue: { browserScriptsEnabled: true } } }, 'sync');
    await vi.waitFor(() => {
      expect(syncKillSpy).toHaveBeenCalledWith(true);
    });
    const menuScript = await controller.m4.scriptManager.saveScript({
      name: 'Menu Badge',
      matchRules: ['https://forum.custom.example/*'],
      js: "GM_registerMenuCommand('Open', () => {});",
      grants: ['GM_registerMenuCommand'],
      enabled: true
    });
    const menuStored = await db.getRecord('scripts', menuScript.id);
    await new Promise(resolveMenu => {
      controller.handleUserScriptMessage(
        {
          type: GM_LIFECYCLE_MESSAGE_TYPE,
          scriptId: menuScript.id,
          worldId: menuScript.worldId,
          nonce: menuStored?.rpcNonce,
          event: 'menu_register',
          payload: { commandId: 'cmd-1', title: 'Open', docToken: 'doc-10' }
        },
        { id: 'm4m5-wire-ext', frameId: 0, url: 'https://forum.custom.example/', tab: { id: 10 } as chrome.tabs.Tab },
        resolveMenu
      );
    });
    expect(controller.m4.scriptManager.listMenuCommands(10)).toHaveLength(1);
    const retireSpy = vi.spyOn(controller.m4.scriptManager, 'retireTabMenuCommands');
    env.listeners.tabsRemoved[0]?.(10);
    expect(retireSpy).toHaveBeenCalledWith(10);
    expect(controller.m4.scriptManager.listMenuCommands(10)).toHaveLength(0);

    // 5. canUseIdb === false resilience (no indexedDB + throwing chrome.userScripts getter).
    const noIdbEnv = createWiredFakeChrome({ userScriptsThrow: true });
    vi.stubGlobal('indexedDB', undefined);
    const noIdbController = initBackground({ chrome: noIdbEnv.fakeChrome });
    cleanups.push(() => noIdbController.dispose());

    await expect(
      noIdbController.handleInstalled({ reason: 'update', previousVersion: '0.0.9' } as chrome.runtime.InstalledDetails)
    ).resolves.toBeUndefined();
    await expect(noIdbController.handleStartup()).resolves.toBeUndefined();
    await expect(
      noIdbController.handleAlarm({ name: SCRIPT_UPDATE_CHECK_ALARM, scheduledTime: Date.now() } as chrome.alarms.Alarm)
    ).resolves.toBeUndefined();
    noIdbEnv.listeners.storageChanged[0]?.({ [SYNC_KEYS.SAFETY]: {} }, 'sync');
    const pageCtx = await invokeRoute(noIdbController.router, { action: 'getPageContext', payload: { tabId: 10 } });
    expect(pageCtx.success).toBe(true);
  });

  it('enforces complete 86-route MessageAction parity with zero collisions and executes M4 + M5 routes end-to-end', async () => {
    const env = createWiredFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const broadcasts: BroadcastEvent[] = [];

    const controller = initBackground({
      chrome: env.fakeChrome,
      db,
      broadcast: async event => {
        broadcasts.push(event);
      }
    });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    // 1. Zero collision between M4 and M5 routes; every expected MessageAction (86 total) is handled by router.
    const m4Keys = Object.keys(controller.m4.routes);
    const m5Keys = Object.keys(controller.m5.messageRoutes);
    const m4Set = new Set(m4Keys);
    expect(m4Keys).toHaveLength(27);
    expect(m5Keys).toHaveLength(9);
    for (const key of m5Keys) {
      expect(m4Set.has(key)).toBe(false);
    }

    const expectedActions = Object.keys(ALL_EXPECTED_MESSAGE_ACTIONS) as MessageAction[];
    expect(expectedActions).toHaveLength(86);
    for (const key of [...m4Keys, ...m5Keys]) {
      expect(Object.hasOwn(ALL_EXPECTED_MESSAGE_ACTIONS, key)).toBe(true);
    }

    // Live runtime verification against an isolated probe router: all 86 MessageAction literals
    // MUST return true synchronously, and unknown/prototype keys MUST return false synchronously.
    const probeEnv = createWiredFakeChrome();
    const probeDb = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const probeFetch: typeof fetch = vi.fn(async () => new Response('{}', { status: 503 })) as unknown as typeof fetch;
    const probeController = initBackground({
      chrome: probeEnv.fakeChrome,
      db: probeDb,
      fetchImpl: probeFetch
    });
    try {
      const probeSender = EXTENSION_PAGE_SENDER;
      const pendingResponses: Array<Promise<void>> = [];
      for (const action of expectedActions) {
        let resolveResp!: () => void;
        pendingResponses.push(
          new Promise<void>(resolve => {
            resolveResp = resolve;
          })
        );
        const handled = probeController.router({ action }, probeSender, () => {
          resolveResp();
        });
        expect(handled, `Expected live router to handle action "${action}" synchronously`).toBe(true);
      }

      for (const invalidAction of ['definitelyNotARoute', 'constructor', '__proto__', 'toString']) {
        const sendResponse = vi.fn();
        const handled = probeController.router({ action: invalidAction }, probeSender, sendResponse);
        expect(handled, `Expected live router to reject invalid action "${invalidAction}"`).toBe(false);
        expect(sendResponse).not.toHaveBeenCalled();
      }

      await Promise.all(pendingResponses);
    } finally {
      probeController.dispose();
      await probeDb.close();
    }

    // 2. Representative M4 routes: saveScript -> listScripts -> getScript -> spaNavigated (real M4 handler!)
    const saveRes = await invokeRoute(controller.router, {
      action: 'saveScript',
      payload: {
        name: 'SPA Re-Runner',
        matchRules: ['https://forum.custom.example/*'],
        js: 'window.__ran = true;',
        enabled: true,
        source: { kind: 'agent', userPrompt: 'SPA re-runner' }
      }
    });
    expect(saveRes.success).toBe(true);
    const savedId = saveRes.success ? (saveRes.data as { script: { id: string } }).script.id : '';
    expect(savedId).toBeTruthy();

    const listRes = await invokeRoute(controller.router, { action: 'listScripts' });
    expect(listRes.success).toBe(true);
    if (listRes.success) {
      expect((listRes.data as { scripts: Array<{ id: string }> }).scripts.some(s => s.id === savedId)).toBe(true);
    }

    const getRes = await invokeRoute(controller.router, { action: 'getScript', payload: { scriptId: savedId } });
    expect(getRes.success).toBe(true);
    if (getRes.success) {
      expect((getRes.data as { script: { id: string } | null }).script?.id).toBe(savedId);
    }

    // Confirm real M4 spaNavigated runs (returns executedScriptIds array from scriptManager.handleSpaNavigation, NOT M3 stub).
    const spaSpy = vi.spyOn(controller.m4.scriptManager, 'handleSpaNavigation');
    const spaRes = await invokeRoute(
      controller.router,
      {
        action: 'spaNavigated',
        payload: {
          fromUrl: 'https://forum.custom.example/topic/101',
          toUrl: 'https://forum.custom.example/topic/102',
          title: 'Thread 102',
          source: 'pushState'
        }
      },
      contentScriptSender(10, 'https://forum.custom.example/topic/102')
    );
    expect(spaRes.success).toBe(true);
    expect(spaSpy).toHaveBeenCalledTimes(1);
    if (spaRes.success) {
      expect(Array.isArray((spaRes.data as { executedScriptIds?: unknown }).executedScriptIds)).toBe(true);
    }

    const inspectorRes = await invokeRoute(controller.router, {
      action: 'getSiteInspector',
      payload: { host: 'forum.custom.example', tabId: 10 }
    });
    expect(inspectorRes.success).toBe(true);

    const siteStatesRes = await invokeRoute(controller.router, { action: 'listSiteStates' });
    expect(siteStatesRes.success).toBe(true);

    const pageToolsRes = await invokeRoute(controller.router, { action: 'listPageTools', payload: { tabId: 10 } });
    expect(pageToolsRes.success).toBe(true);

    const pendingApprovalsRes = await invokeRoute(controller.router, { action: 'listPendingScriptApprovals' });
    expect(pendingApprovalsRes).toEqual({ success: true, data: { approvals: [] } });

    const menuRes = await invokeRoute(controller.router, { action: 'getScriptMenuCommands', payload: { tabId: 10 } });
    expect(menuRes).toEqual({ success: true, data: { commands: [] } });

    // 3. All 9 M5 routes end-to-end:
    const voiceCfgRes = await invokeRoute(controller.router, { action: 'voiceGetConfig' });
    expect(voiceCfgRes.success).toBe(true);

    const statusBefore = await invokeRoute(controller.router, { action: 'voiceSessionStatus' });
    expect(statusBefore.success).toBe(true);
    if (statusBefore.success) {
      expect((statusBefore.data as { hasGeminiKey: boolean }).hasGeminiKey).toBe(false);
    }

    // Configure Terms + Gemini key + provider consent + voice consent so startVoice succeeds cleanly.
    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        voice: { ttsEngine: 'ondevice', provider: 'aistudio' }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: 'AIza-test-voice-key-1234567890' } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'gemini', status: 'allowed', voiceEndpoint: 'aistudio' }
    });

    const startVoiceRes = await invokeRoute(controller.router, {
      action: 'startVoice',
      payload: { tabId: 10 }
    });
    expect(startVoiceRes.success).toBe(true);
    const sessionId = startVoiceRes.success ? (startVoiceRes.data as { sessionId: string }).sessionId : '';
    if (startVoiceRes.success) {
      const bootstrap = startVoiceRes.data as { voiceDeclarations: unknown[]; provider: string };
      expect(bootstrap.provider).toBe('aistudio');
      expect(bootstrap.voiceDeclarations).toHaveLength(14);
    }

    const dispatchRes = await invokeRoute(controller.router, {
      action: 'voiceDispatchTool',
      payload: { sessionId, callId: 'vc-1', name: 'end', args: {}, tabId: 10 }
    });
    expect(dispatchRes.success).toBe(true);
    if (dispatchRes.success) {
      expect((dispatchRes.data as { isError: boolean; name: string }).isError).toBe(false);
    }

    const usageRes = await invokeRoute(controller.router, {
      action: 'voiceRecordUsage',
      payload: { deltaSeconds: 15, sessionTotalSeconds: 15 }
    });
    expect(usageRes.success).toBe(true);
    if (usageRes.success) {
      expect((usageRes.data as { usedSeconds: number }).usedSeconds).toBe(15);
    }

    const stopVoiceRes = await invokeRoute(controller.router, {
      action: 'stopVoice',
      payload: { sessionId, deltaSeconds: 5 }
    });
    expect(stopVoiceRes).toEqual({ success: true, data: { stopped: true } });

    broadcasts.length = 0;
    const ttsSpeakRes = await invokeRoute(controller.router, {
      action: 'ttsSpeak',
      payload: { text: 'Speak this via M5 route.', title: 'Route Test' }
    });
    expect(ttsSpeakRes.success).toBe(true);
    expect(broadcasts.some(e => e.action === 'ttsPlaybackStarted' && e.engine === 'ondevice')).toBe(true);

    const ttsStopRes = await invokeRoute(controller.router, { action: 'ttsStop', payload: {} });
    expect(ttsStopRes).toEqual({ success: true, data: { stopped: true } });
    expect(broadcasts.some(e => e.action === 'ttsPlaybackStopped')).toBe(true);

    const micPermRes = await invokeRoute(controller.router, { action: 'voiceOpenMicPermission' });
    expect(micPermRes.success).toBe(true);
    if (micPermRes.success) {
      expect((micPermRes.data as { opened: boolean }).opened).toBe(true);
    }
    expect(env.tabsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'chrome-extension://m4m5-wire-ext/src/permissions/mic-permission.html' })
    );
  });

  it('enriches startTask with M4 context, wires repairTarget, and triggers m4.finishRun on terminal task completion', async () => {
    const env = createWiredFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    const savedScriptRef: { id: string } = { id: '' };
    const capturedRequests: AIRequest[] = [];
    let turn = 0;

    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req: AIRequest) {
      capturedRequests.push(structuredClone(req));
      turn += 1;
      if (turn === 1) {
        yield {
          type: 'tool_call',
          call: {
            id: 'tc-repair-widen-1',
            name: 'script_update',
            arguments: {
              script_id: savedScriptRef.id,
              match_rules: ['https://*/*']
            }
          }
        } as AIStreamEvent;
        yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
        return;
      }
      yield { type: 'text_delta', text: 'Repair widening was blocked; reporting back to user.' } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    const saved = await controller.m4.scriptManager.saveScript({
      name: 'Broken Helper',
      matchRules: ['https://forum.custom.example/*'],
      js: 'throw new Error("boom");',
      enabled: false,
      source: { kind: 'agent', userPrompt: 'Broken helper' }
    });
    savedScriptRef.id = saved.id;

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

    const guardrailSpy = vi.spyOn(controller.m4.scriptManager, 'checkRepairGuardrail');
    const finishRunSpy = vi.spyOn(controller.m4.siteLearningService, 'finishRun');
    const started = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: {
        prompt: 'Fix Broken Helper',
        tabId: 10,
        repairTarget: { scriptId: saved.id, scriptName: saved.name }
      }
    });
    expect(started.success).toBe(true);
    const taskId = started.success ? (started.data as { taskId: string }).taskId : '';

    await controller.taskService.waitForIdle();

    // 1. Verify turn 1 AIRequest received M4-enriched <page_context> (matching script) and repair guidance.
    expect(capturedRequests.length).toBeGreaterThanOrEqual(2);
    const turn1Req = capturedRequests[0];
    expect(turn1Req).toBeDefined();
    if (!turn1Req) {
      return;
    }
    const turn1MessagesText = JSON.stringify(turn1Req.messages);
    expect(turn1MessagesText).toContain('<page_context>');
    expect(turn1MessagesText).toContain('Broken Helper');
    expect(turn1Req.systemPrompt).toContain('Fixing a saved script:');
    // The script itself is named in the user turn, so every repair shares one cached system prompt.
    expect(turn1Req.systemPrompt).not.toContain('Broken Helper');
    expect(turn1MessagesText).toContain('<repair_target>');
    expect(turn1Req.systemPrompt).toContain('Do not widen');

    // 2. Verify repairTarget was populated before script_update executed and blocked the widening attempt.
    expect(guardrailSpy).toHaveBeenCalledTimes(1);
    const turn2Req = capturedRequests[1];
    expect(turn2Req).toBeDefined();
    if (!turn2Req) {
      return;
    }
    const turn2ToolResultText = JSON.stringify(turn2Req.messages);
    expect(turn2ToolResultText).toContain("Not saved: a repair can't add match rules");

    const taskRes = await invokeRoute(controller.router, { action: 'getTask', payload: { taskId } });
    expect(taskRes.success).toBe(true);
    if (taskRes.success) {
      const taskRecord = (taskRes.data as { task: { steps: Array<{ toolName: string; resultSummary: string; isError: boolean }> } }).task;
      const updateStep = taskRecord.steps.find(step => step.toolName === 'script_update');
      expect(updateStep).toBeDefined();
      expect(updateStep?.resultSummary).toBe('Repair widening blocked');
      expect(updateStep?.isError).toBe(true);
    }

    const storedAfter = await controller.m4.scriptManager.getScript(saved.id);
    expect(storedAfter?.matchRules).toEqual(['https://forum.custom.example/*']);

    // 3. Verify finishRun was triggered AND repairTargetsByTaskId was cleaned up on terminal completion.
    expect(finishRunSpy).toHaveBeenCalledWith(taskId);

    guardrailSpy.mockClear();
    const fullConfig = await configStore.loadConfig();
    const postRunRes = await controller.toolRegistry.dispatch(
      {
        id: 'tc-post-cleanup',
        name: 'script_update',
        arguments: {
          script_id: saved.id,
          match_rules: ['https://*/*']
        }
      },
      {
        taskId,
        stepNumber: 3,
        origin: 'typed',
        tabId: 10,
        pageContext: {
          tabId: 10,
          url: 'https://forum.custom.example/topic/101',
          title: 'Custom Forum Thread 101',
          host: 'forum.custom.example',
          kind: 'ordinaryPage'
        },
        config: fullConfig,
        limits: {
          browserAgentMaxSteps: 10,
          browserAgentTruncationLimit: 30_000,
          agentMaxTopicReads: 5,
          agentReadLimit: 20,
          forumContextLimit: 10_000,
          summaryBatchLimit: 55_000,
          agentMode: 'auto' as const,
          agentSaveScriptsWithoutAsking: true,
          agentShareCookieValues: false,
          agentPageToolsEnabled: true,
          developerMode: false
        },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace: controller.workspace,
        providers: controller.providers,
        sites: controller.sites,
        budget: { topicReadsUsed: 0, maxTopicReads: 5 },
        askConfirmation: async () => true,
        authorizeProvider: async () => undefined,
        recordAudit: async () => undefined,
        broadcast: async () => undefined,
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      }
    );
    expect(guardrailSpy).not.toHaveBeenCalled();
    expect(postRunRes.result.summary).not.toBe('Repair widening blocked');
  });

  it('syncs persistent WebMCP shims immediately on updateSyncConfig safety.agentPageToolsEnabled and forwards fetchImpl to ProviderRegistry', async () => {
    const env = createWiredFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const mockFetch: typeof fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }) as unknown as typeof fetch;

    const controller = initBackground({ chrome: env.fakeChrome, db, fetchImpl: mockFetch });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    // [REV2-1] Toggling safety.agentPageToolsEnabled via updateSyncConfig must immediately sync persistent shims.
    const syncShimsSpy = vi.spyOn(controller.m4.siteLearningService, 'syncPersistentShims');
    const syncKillSpy = vi.spyOn(controller.m4, 'syncKillSwitch');

    const toggleOffRes = await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: { safety: { agentPageToolsEnabled: false } }
    });
    expect(toggleOffRes.success).toBe(true);
    expect(syncShimsSpy).toHaveBeenCalledTimes(1);
    expect(syncKillSpy).not.toHaveBeenCalled();

    // [CHAL2-4] ProviderRegistry created by initBackground must receive deps.fetchImpl.
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: 'sk-fetch-forward-test-1234' } }
    });
    const listModelsRes = await invokeRoute(controller.router, {
      action: 'listModels',
      payload: { providerId: 'openai', forceRefresh: true }
    });
    expect(listModelsRes.success).toBe(true);
    expect(mockFetch).toHaveBeenCalled();
  });

  it('redacts both prefixed and custom API keys in gm_rpc GM_xmlhttpRequest, GM_ai, and verification serviceFailures errors', async () => {
    const skSecret = 'sk-canary-secret-m4m5-9999';
    const customSecret = 'custom-canary-secret-m4m5-8888';

    const env = createWiredFakeChrome();
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const failingFetch: typeof fetch = vi.fn(async () => {
      throw new Error(`XHR network error with ${skSecret} and ${customSecret}`);
    }) as unknown as typeof fetch;

    const controller = initBackground({ chrome: env.fakeChrome, db, fetchImpl: failingFetch });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        roles: { scripts: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: skSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: customSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    const saved = await controller.m4.scriptManager.saveScript({
      name: 'Secret Leak Probe',
      matchRules: ['https://forum.custom.example/*'],
      grants: ['GM_xmlhttpRequest', 'GM_ai'],
      connectHosts: ['api.example.com'],
      js: 'console.info("probe");',
      enabled: true,
      source: { kind: 'agent', userPrompt: 'Secret leak probe' }
    });

    const stored = await db.getRecord('scripts', saved.id);
    const rpcNonce = (stored as { rpcNonce?: string } | undefined)?.rpcNonce ?? '';
    expect(rpcNonce.length).toBeGreaterThan(0);

    const sender = {
      tab: { id: 10 },
      url: 'https://forum.custom.example/topic/101',
      frameId: 0
    } as chrome.runtime.MessageSender;

    // 1. GM_xmlhttpRequest network throw must redact BOTH canary secrets in sendResponse.
    const xhrResponse = await new Promise<Record<string, unknown>>(resolve => {
      const handled = controller.handleUserScriptMessage(
        {
          type: GM_RPC_MESSAGE_TYPE,
          scriptId: saved.id,
          worldId: saved.worldId,
          nonce: rpcNonce,
          method: 'GM_xmlhttpRequest',
          args: [{ method: 'GET', url: 'https://api.example.com/data' }]
        },
        sender,
        resp => resolve(resp as Record<string, unknown>)
      );
      expect(handled).toBe(true);
    });
    expect(xhrResponse.ok).toBe(false);
    expect(JSON.stringify(xhrResponse)).not.toContain(skSecret);
    expect(JSON.stringify(xhrResponse)).not.toContain(customSecret);

    // 2. GM_ai yielded { type: 'error' } must redact BOTH canary secrets in sendResponse.
    vi.spyOn(controller.providers, 'streamChat').mockImplementation(async function* () {
      yield {
        type: 'error',
        error: `Provider failed with ${skSecret} and ${customSecret}`
      } as AIStreamEvent;
    });

    const aiResponse = await new Promise<Record<string, unknown>>(resolve => {
      const handled = controller.handleUserScriptMessage(
        {
          type: GM_RPC_MESSAGE_TYPE,
          scriptId: saved.id,
          worldId: saved.worldId,
          nonce: rpcNonce,
          method: 'GM_ai',
          args: ['Summarize this item', {}]
        },
        sender,
        resp => resolve(resp as Record<string, unknown>)
      );
      expect(handled).toBe(true);
    });
    expect(aiResponse.ok).toBe(false);
    expect(aiResponse.errorKind).toBe('service');
    expect(aiResponse.errorCode).toBe('provider');
    expect(JSON.stringify(aiResponse)).not.toContain(skSecret);
    expect(JSON.stringify(aiResponse)).not.toContain(customSecret);

    // 3. During verifyScriptOnTab, verification.serviceFailures must also store redacted errors.
    const originalExecImpl = env.userScriptsExecute.getMockImplementation();
    env.userScriptsExecute.mockImplementation(async (injection?: unknown) => {
      const inj = injection as { worldId?: string; js?: Array<{ code?: string; file?: string }> } | undefined;
      if (inj?.js?.[0]?.file && !inj?.js?.[0]?.code) {
        return [{ result: { ok: true } }];
      }
      const code = inj?.js?.[0]?.code ?? '';
      const nonceMatch = /"nonce"\s*:\s*"([^"]+)"/.exec(code);
      if (nonceMatch?.[1] && inj?.worldId) {
        const tempNonce = nonceMatch[1];
        const worldId = inj.worldId;
        await new Promise<void>(resolve => {
          controller.handleUserScriptMessage(
            {
              type: GM_LIFECYCLE_MESSAGE_TYPE,
              scriptId: saved.id,
              worldId,
              nonce: tempNonce,
              event: 'gm_ai_started',
              payload: {}
            },
            sender,
            () => resolve()
          );
        });
        await new Promise<void>(resolve => {
          controller.handleUserScriptMessage(
            {
              type: GM_RPC_MESSAGE_TYPE,
              scriptId: saved.id,
              worldId,
              nonce: tempNonce,
              method: 'GM_ai',
              args: ['Verify failure redaction', {}]
            },
            sender,
            () => resolve()
          );
        });
      }
      return [{ result: { ok: true } }];
    });

    const verifyRes = await controller.m4.scriptManager.verifyScriptOnTab(saved, {
      tabId: 10
    });
    if (originalExecImpl) {
      env.userScriptsExecute.mockImplementation(originalExecImpl);
    } else {
      env.userScriptsExecute.mockReset();
    }
    expect(verifyRes.serviceFailure).toBeDefined();
    expect(verifyRes.serviceFailure).not.toContain(skSecret);
    expect(verifyRes.serviceFailure).not.toContain(customSecret);
  });

  it('verifies AudioWorklet source and built dist/src/worklets/pcm-capture-worklet.js pure IIFE & double-load idempotency in node:vm', () => {
    const sourcePath = join(EXTENSION_ROOT, 'src/worklets/pcm-capture-worklet.ts');
    const source = readFileSync(sourcePath, 'utf8');
    expect(source).toContain("'wukong-pcm-capture'");
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Function\s*\(/);

    const builtPath = join(EXTENSION_ROOT, 'dist/src/worklets/pcm-capture-worklet.js');
    if (!existsSync(builtPath)) {
      return;
    }

    const built = readFileSync(builtPath, 'utf8');
    // [CHAL2-1] Pure anonymous IIFE: no `var _ =` global export wrapper and starts with `(function()`.
    expect(built).not.toMatch(/^\s*var\s+_\s*=/);
    expect(built.trimStart().startsWith('(function()')).toBe(true);
    expect(built).not.toMatch(/^\s*import\s+/m);
    expect(built).not.toMatch(/^\s*export\s+/m);
    expect(built).not.toMatch(/\beval\s*\(/);
    expect(built).not.toMatch(/\bnew\s+Function\s*\(/);

    const registered = new Map<
      string,
      new () => { port: { postMessage: ReturnType<typeof vi.fn>; onmessage: unknown }; process: (inputs: Float32Array[][]) => boolean }
    >();
    let registerCalls = 0;
    const posted: unknown[] = [];

    class MockAudioWorkletProcessor {
      readonly port = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          posted.push(msg);
        })
      };
    }

    const sandbox: Record<string, unknown> = {
      AudioWorkletProcessor: MockAudioWorkletProcessor,
      registerProcessor: (name: string, ctor: new () => MockAudioWorkletProcessor & { process: (inputs: Float32Array[][]) => boolean }) => {
        // Spec-compliant Web Audio API behavior: duplicate processor name throws NotSupportedError.
        if (registered.has(name)) {
          const err = new Error(`An AudioWorkletProcessor with name:"${name}" is already registered.`);
          err.name = 'NotSupportedError';
          throw err;
        }
        registerCalls += 1;
        registered.set(name, ctor);
      },
      sampleRate: 48_000,
      Float32Array,
      Int16Array,
      ArrayBuffer,
      Math,
      Number,
      Object,
      Symbol,
      String
    };
    const ctx = vm.createContext(sandbox);
    const keysBefore = Object.keys(sandbox).sort();

    // 1st evaluation registers cleanly with zero enumerable global leaks.
    vm.runInContext(built, ctx);
    expect(Object.keys(sandbox).sort()).toEqual(keysBefore);
    expect(registerCalls).toBe(1);

    // [CHAL2-2] 2nd evaluation in the same spec-compliant AudioWorkletGlobalScope MUST be idempotent.
    expect(() => vm.runInContext(built, ctx)).not.toThrow();
    expect(Object.keys(sandbox).sort()).toEqual(keysBefore);
    expect(registerCalls).toBe(1);

    const ProcessorCtor = registered.get('wukong-pcm-capture');
    expect(ProcessorCtor).toBeDefined();
    if (!ProcessorCtor) {
      return;
    }

    const instance = new ProcessorCtor();
    // Feed 1920 samples at 48 kHz (= 40 ms -> 640 samples at 16 kHz = 1 full PCM16 frame).
    const chunk = new Float32Array(1920);
    for (let i = 0; i < chunk.length; i += 1) {
      chunk[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
    }
    const keepAlive = instance.process([[chunk]]);
    expect(keepAlive).toBe(true);
    expect(posted.length).toBeGreaterThanOrEqual(1);
    const firstFrame = posted[0] as { type: string; samples: number; buffer: ArrayBuffer };
    expect(firstFrame.type).toBe('pcm');
    expect(firstFrame.samples).toBe(640);
    expect(firstFrame.buffer.byteLength).toBe(1280);
  });

  it('scrubs API keys and cookies across M5->M3 hand_off_to_agent ([CHAL4-1]) and M5 startVoice bootstrap ([CHAL4-2])', async () => {
    const skSecret = 'sk-canary-secret-m4m5-9999';
    const customSecret = 'custom-canary-secret-m4m5-8888';
    const cookieCanary = 'CANARY_COOKIE_M4M5_7777';
    const allCanaries = [skSecret, customSecret, cookieCanary] as const;
    const secretTitle = `Secret Page ${skSecret} ${customSecret} ${cookieCanary}`;

    const env = createWiredFakeChrome({
      tabUrl: 'https://secret.example/page',
      tabTitle: secretTitle,
      cookiesByDomain: {
        'secret.example': [{ name: 'session_id', value: cookieCanary }]
      }
    });
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    const capturedRequests: AIRequest[] = [];
    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req: AIRequest) {
      capturedRequests.push(structuredClone(req));
      yield { type: 'text_delta', text: 'Summary complete.' } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
        voice: { provider: 'aistudio' }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: skSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: customSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'gemini', status: 'allowed', voiceEndpoint: 'aistudio' }
    });

    // --- [CHAL4-1]: M5 -> M3 hand_off_to_agent must not leak secrets or cookies into outbound AIRequest, IDB conversations, or exportBackup ---
    const handOffRes = await invokeRoute(controller.router, {
      action: 'voiceDispatchTool',
      payload: {
        sessionId: 'sess-handoff-secret-title',
        callId: 'c-ho-2',
        name: 'hand_off_to_agent',
        args: { request: 'Summarize secret title tab' },
        tabId: 10
      }
    });
    expect(handOffRes.success).toBe(true);
    if (handOffRes.success) {
      expect((handOffRes.data as { isError: boolean }).isError).toBe(false);
    }

    await controller.taskService.waitForIdle();

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    const outboundMessagesJson = JSON.stringify(capturedRequests[0]?.messages ?? []);
    expect(outboundMessagesJson).toContain('<page_context>');
    expect(outboundMessagesJson).toContain('Recent voice context:');
    expect(outboundMessagesJson).toContain('Secret Page');
    expect(outboundMessagesJson).toContain('[REDACTED_API_KEY]');
    expect(outboundMessagesJson).toContain('[cookie]');

    const conversations = await db.getAllRecords('conversations');
    expect(conversations.length).toBeGreaterThanOrEqual(1);
    const conversationsJson = JSON.stringify(conversations);

    const backupRes = await invokeRoute(controller.router, {
      action: 'exportBackup',
      payload: { includeSecrets: false }
    });
    expect(backupRes.success).toBe(true);
    const backupJson = JSON.stringify(backupRes.success ? backupRes.data : {});
    if (backupRes.success) {
      expect((backupRes.data as { includesSecrets: boolean }).includesSecrets).toBe(false);
      expect((backupRes.data as { stores: { conversations?: unknown[] } }).stores.conversations?.length).toBeGreaterThanOrEqual(1);
    }

    for (const canary of allCanaries) {
      expect(outboundMessagesJson).not.toContain(canary);
      expect(conversationsJson).not.toContain(canary);
      expect(backupJson).not.toContain(canary);
    }

    // Defense-in-depth inside agent-loop composeUserTurnMessage directly redacts raw voiceContextLines.
    const composedDirect = composeUserTurnMessage({
      pageContextBlock: '<page_context>\n- URL: https://secret.example/page\n</page_context>',
      userPrompt: 'Summarize',
      voiceContextLines: [`Current page: ${secretTitle}`],
      secrets: [skSecret, customSecret],
      cookies: [{ name: 'session_id', value: cookieCanary }]
    });
    expect(composedDirect).toContain('Secret Page');
    expect(composedDirect).toContain('[REDACTED_API_KEY]');
    expect(composedDirect).toContain('[cookie]');
    for (const canary of allCanaries) {
      expect(composedDirect).not.toContain(canary);
    }

    // --- [CHAL4-2]: M5 startVoice must not leak cross-provider secrets or cookies into systemInstruction, customVocabulary, or other bootstrap fields ---
    const startVoiceRes = await invokeRoute(controller.router, {
      action: 'startVoice',
      payload: { tabId: 10 }
    });
    expect(startVoiceRes.success).toBe(true);
    if (!startVoiceRes.success) {
      return;
    }

    const bootstrap = startVoiceRes.data as {
      systemInstruction: string;
      customVocabulary: string[];
      wsUrl: string;
      [key: string]: unknown;
    };
    expect(bootstrap.systemInstruction).toContain('Secret Page');
    expect(bootstrap.systemInstruction).toContain('[REDACTED_API_KEY]');
    expect(bootstrap.systemInstruction).toContain('[cookie]');

    const vocabJson = JSON.stringify(bootstrap.customVocabulary);
    for (const canary of allCanaries) {
      expect(bootstrap.systemInstruction).not.toContain(canary);
      expect(vocabJson).not.toContain(canary);
    }

    for (const forbiddenToken of ['CANARY', 'COOKIE', 'M4M5', '7777', 'REDACTED', 'API', 'KEY']) {
      expect(bootstrap.customVocabulary.some(t => t.toUpperCase().includes(forbiddenToken))).toBe(false);
    }
    expect(bootstrap.customVocabulary).toEqual(expect.arrayContaining(['Secret', 'Page']));

    const { wsUrl: _wsUrl, ...nonWsBootstrap } = bootstrap;
    const nonWsBootstrapJson = JSON.stringify(nonWsBootstrap);
    for (const canary of allCanaries) {
      expect(nonWsBootstrapJson).not.toContain(canary);
    }
  });

  it('scrubs cross-provider secrets and site cookies across ttsSpeak, ttsDelegate.speak (google + ondevice + thrown errors), and voice read_aloud ([CHAL5-1]/[CHAL6-1])', async () => {
    const openaiSecret = 'sk-canary-openai-11111111111111111111';
    const anthropicSecret = 'sk-ant-canary-anthropic-2222222222222222';
    const geminiSecret = 'custom-nonprefix-gemini-3333';
    const deepseekSecret = 'custom-other-provider-deepseek-4444';
    const longCookie = 'CANARY_COOKIE_M4M5_7777';
    const strippedLongCookie = 'CANARYCOOKIEM4M57777';
    const encCookieRaw = 'CANARY/COOKIE+VAL=8888';
    const encCookieUrl = 'CANARY%2FCOOKIE%2BVAL%3D8888';
    const shortCookieName = 'short_sid';
    const shortCookieVal = 'S9K2';
    const shortCookiePair = `${shortCookieName}=${shortCookieVal}`;
    const allLeakNeedles = [
      openaiSecret,
      anthropicSecret,
      geminiSecret,
      deepseekSecret,
      longCookie,
      strippedLongCookie,
      encCookieRaw,
      encCookieUrl,
      shortCookiePair,
      shortCookieVal
    ] as const;

    const poisonedSourceUrl = `https://secret.example/thread/${longCookie}?api_key=${openaiSecret}&k=${geminiSecret}&sid=${longCookie}&enc=${encCookieUrl}&${shortCookiePair}`;
    const poisonedTitle = `Quarterly Roadmap ${openaiSecret} ${anthropicSecret} ${geminiSecret} ${deepseekSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`;
    const poisonedText = `Summary mentions ${openaiSecret} and ${anthropicSecret} and ${geminiSecret} and ${deepseekSecret} and ${longCookie} and ${encCookieUrl} and ${shortCookiePair} safely.`;
    const longArticleTail = 'UniqueLongArticleEndMarker9421';
    const longArticleText = `${poisonedText} ${'Long readable article paragraph. '.repeat(280)}${longArticleTail}`;
    expect(longArticleText.length).toBeGreaterThan(8_500);

    const env = createWiredFakeChrome({
      tabUrl: poisonedSourceUrl,
      tabTitle: 'Ordinary Page',
      cookiesByDomain: {
        'secret.example': [
          { name: 'session_id', value: longCookie },
          { name: 'enc_cookie', value: encCookieRaw },
          { name: shortCookieName, value: shortCookieVal }
        ]
      },
      pageReadContent: `Page body with ${openaiSecret} ${deepseekSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair} and visible prose.`
    });

    const pcmBase64 = Buffer.from(new Uint8Array(64)).toString('base64');
    const capturedFetchBodies: string[] = [];
    let fetchMode: 'ok' | 'failOnSecondChunk' = 'ok';
    let chunkCallCount = 0;

    const fetchImpl: typeof fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      chunkCallCount += 1;
      if (typeof init?.body === 'string') {
        capturedFetchBodies.push(init.body);
      }
      if (fetchMode === 'failOnSecondChunk' && chunkCallCount >= 2) {
        throw new Error(`Network boom ${deepseekSecret} and ${geminiSecret} and ${longCookie} and ${shortCookiePair}`);
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: pcmBase64 } }]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers, fetchImpl });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        safety: { agentShareCookieValues: false },
        voice: { provider: 'aistudio', ttsEngine: 'google' }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: openaiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'anthropic', secret: { apiKey: anthropicSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: geminiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'deepseek', secret: { apiKey: deepseekSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'gemini', status: 'allowed', voiceEndpoint: 'aistudio' }
    });

    const sendMessageSpy = env.fakeChrome.runtime?.sendMessage as ReturnType<typeof vi.fn>;
    expect(sendMessageSpy).toBeDefined();
    const collectVoiceEvents = () => sendMessageSpy.mock.calls.map(call => call[0] as Record<string, unknown>);

    // 1. Google engine ttsSpeak (including >8k text to verify zero 8,000-char truncation)
    const googleRes = await invokeRoute(controller.router, {
      action: 'ttsSpeak',
      payload: {
        taskId: 'tts-google-1',
        title: poisonedTitle,
        text: longArticleText,
        sourceUrl: poisonedSourceUrl
      }
    });
    expect(googleRes.success).toBe(true);
    expect(capturedFetchBodies.length).toBeGreaterThanOrEqual(2);
    const allGoogleBodies = capturedFetchBodies.join('\n');
    expect(allGoogleBodies).toContain('Summary mentions');
    expect(allGoogleBodies).toContain(longArticleTail);
    for (const needle of allLeakNeedles) {
      expect(allGoogleBodies).not.toContain(needle);
    }

    const googleStarted = collectVoiceEvents().find(e => e.action === 'ttsPlaybackStarted' && e.engine === 'google');
    expect(googleStarted).toBeDefined();
    expect(String(googleStarted?.title ?? '')).toContain('Quarterly Roadmap');
    expect(String(googleStarted?.sourceUrl ?? '')).toContain('https://secret.example/thread/');
    const googleStartedJson = JSON.stringify(googleStarted ?? {});
    for (const needle of allLeakNeedles) {
      expect(googleStartedJson).not.toContain(needle);
    }

    // 2. Voice read_aloud ordinary-page fallback scrubs pageRead.content before outbound Google TTS
    const prevBodyCount = capturedFetchBodies.length;
    const readAloudVoiceRes = await invokeRoute(controller.router, {
      action: 'voiceDispatchTool',
      payload: {
        sessionId: 'sess-read-aloud-fallback',
        callId: 'c-ra-1',
        name: 'read_aloud',
        args: {},
        tabId: 10
      }
    });
    expect(readAloudVoiceRes.success).toBe(true);
    expect(capturedFetchBodies.length).toBeGreaterThan(prevBodyCount);
    const fallbackBody = capturedFetchBodies.slice(prevBodyCount).join('\n');
    expect(fallbackBody).toContain('Page body with');
    expect(fallbackBody).toContain('visible prose.');
    for (const needle of allLeakNeedles) {
      expect(fallbackBody).not.toContain(needle);
    }

    // 3. On-device engine ttsSpeak scrubs title, text, chunks, and sourceUrl in ttsPlaybackStarted
    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: { voice: { ttsEngine: 'ondevice' } }
    });
    const onDeviceRes = await invokeRoute(controller.router, {
      action: 'ttsSpeak',
      payload: {
        taskId: 'tts-ondevice-1',
        title: poisonedTitle,
        text: poisonedText,
        sourceUrl: poisonedSourceUrl
      }
    });
    expect(onDeviceRes.success).toBe(true);
    const onDeviceStarted = collectVoiceEvents().find(e => e.action === 'ttsPlaybackStarted' && e.engine === 'ondevice');
    expect(onDeviceStarted).toBeDefined();
    expect(String(onDeviceStarted?.title ?? '')).toContain('Quarterly Roadmap');
    expect(String(onDeviceStarted?.sourceUrl ?? '')).toContain('https://secret.example/thread/');
    expect(String(onDeviceStarted?.text ?? '')).toContain('Summary mentions');
    const onDeviceStartedJson = JSON.stringify(onDeviceStarted ?? {});
    for (const needle of allLeakNeedles) {
      expect(onDeviceStartedJson).not.toContain(needle);
    }

    // 4. Google engine thrown error (chunk 1 succeeds -> ttsPlaybackStarted, chunk 2 throws DeepSeek secret + cookies)
    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: { voice: { ttsEngine: 'google' } }
    });
    fetchMode = 'failOnSecondChunk';
    chunkCallCount = 0;
    const twoChunkText = `${'First chunk sentence. '.repeat(60)} ${'Second chunk sentence. '.repeat(60)}`;
    const errRes = await invokeRoute(controller.router, {
      action: 'ttsSpeak',
      payload: {
        taskId: 'tts-err-1',
        title: 'Error Test',
        text: twoChunkText,
        sourceUrl: poisonedSourceUrl
      }
    });
    expect(errRes.success).toBe(false);
    const errMessage = errRes.success ? '' : errRes.error;
    expect(errMessage).toContain('Network boom');
    expect(errMessage).toContain('[REDACTED_API_KEY]');
    expect(errMessage).toContain('[cookie]');

    const playbackErrEvent = collectVoiceEvents().find(e => e.action === 'ttsPlaybackError');
    expect(playbackErrEvent).toBeDefined();
    const playbackErrJson = JSON.stringify(playbackErrEvent ?? {});
    expect(playbackErrJson).toContain('Network boom');

    for (const needle of allLeakNeedles) {
      expect(errMessage).not.toContain(needle);
      expect(playbackErrJson).not.toContain(needle);
    }
  }, 25_000);

  it('scrubs path and query cookies and secrets from pageContext.url across hand_off_to_agent and direct startTask ([CHAL5-2]/[CHAL6-2])', async () => {
    const openaiSecret = 'sk-canary-openai-11111111111111111111';
    const geminiSecret = 'custom-nonprefix-gemini-3333';
    const longCookie = 'CANARY_COOKIE_M4M5_7777';
    const encCookieRaw = 'CANARY/COOKIE+VAL=8888';
    const encCookieUrl = 'CANARY%2FCOOKIE%2BVAL%3D8888';
    const shortCookieName = 'short_sid';
    const shortCookieVal = 'S9K2';
    const shortCookiePair = `${shortCookieName}=${shortCookieVal}`;
    const allLeakNeedles = [openaiSecret, geminiSecret, longCookie, encCookieRaw, encCookieUrl, shortCookiePair, shortCookieVal] as const;

    const poisonedTabUrl = `https://secret.example/thread/${longCookie}?api_key=${openaiSecret}&k=${geminiSecret}&sid=${longCookie}&enc=${encCookieUrl}&${shortCookiePair}`;
    const poisonedTabTitle = `Secret Thread ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`;

    const env = createWiredFakeChrome({
      tabUrl: poisonedTabUrl,
      tabTitle: poisonedTabTitle,
      cookiesByDomain: {
        'secret.example': [
          { name: 'session_id', value: longCookie },
          { name: 'enc_cookie', value: encCookieRaw },
          { name: shortCookieName, value: shortCookieVal }
        ]
      }
    });
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    vi.spyOn(providers, 'streamChat').mockImplementation(async function* () {
      yield { type: 'text_delta', text: 'Clean answer with zero secrets.' } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        safety: { agentShareCookieValues: false },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
        voice: { provider: 'aistudio' }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: openaiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: geminiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    // 1. Voice hand_off_to_agent on poisoned tab URL
    const handOffRes = await invokeRoute(controller.router, {
      action: 'voiceDispatchTool',
      payload: {
        sessionId: 'sess-poisoned-url',
        callId: 'c-ho-url-1',
        name: 'hand_off_to_agent',
        args: { request: 'Summarize this thread' },
        tabId: 10
      }
    });
    expect(handOffRes.success).toBe(true);
    await controller.taskService.waitForIdle();

    // 2. Direct typed startTask on poisoned tab URL
    const directRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: {
        prompt: 'Explain the discussion on this tab',
        tabId: 10
      }
    });
    expect(directRes.success).toBe(true);
    await controller.taskService.waitForIdle();

    const tasks = await db.getAllRecords('tasks');
    expect(tasks.length).toBeGreaterThanOrEqual(2);
    const conversations = await db.getAllRecords('conversations');
    expect(conversations.length).toBeGreaterThanOrEqual(2);
    const auditLog = (await db.getAllRecords('auditLog')) as Array<{ kind?: string; pageUrl?: string; stateDigest?: string }>;
    const taskAuditEntries = auditLog.filter(entry => entry.kind === 'task');
    const stateAuditEntries = auditLog.filter(entry => entry.kind === 'state');
    expect(taskAuditEntries.length).toBeGreaterThanOrEqual(2);
    expect(stateAuditEntries.length).toBeGreaterThanOrEqual(2);

    const backupRes = await invokeRoute(controller.router, {
      action: 'exportBackup',
      payload: { includeSecrets: false }
    });
    expect(backupRes.success).toBe(true);

    // Positive assertions: URL host & structure preserved while secrets/cookies redacted.
    for (const task of tasks as Array<{ summary?: { pageUrl?: string } }>) {
      expect(task.summary?.pageUrl).toContain('https://secret.example/thread/');
    }
    for (const conv of conversations as Array<{ pageUrl?: string; lastContextUrl?: string }>) {
      expect(conv.pageUrl).toContain('https://secret.example/thread/');
      expect(conv.lastContextUrl).toContain('https://secret.example/thread/');
    }
    for (const entry of taskAuditEntries) {
      expect(entry.pageUrl).toContain('https://secret.example/thread/');
    }
    for (const entry of stateAuditEntries) {
      expect(entry.stateDigest).toContain('https://secret.example/thread/');
    }

    const tasksJson = JSON.stringify(tasks);
    const conversationsJson = JSON.stringify(conversations);
    const auditLogJson = JSON.stringify(auditLog);
    const backupJson = JSON.stringify(backupRes.success ? backupRes.data : {});

    for (const needle of allLeakNeedles) {
      expect(tasksJson).not.toContain(needle);
      expect(conversationsJson).not.toContain(needle);
      expect(auditLogJson).not.toContain(needle);
      expect(backupJson).not.toContain(needle);
    }
  });

  it('scrubs multi-provider secrets and site cookies before stripTextForReadAloud across voice read_aloud({ path }) and text-agent read_aloud({ text }) without 8k truncation ([CHAL7-1])', async () => {
    const openaiSecret = 'sk-canary-openai-11111111111111111111';
    const anthropicSecret = 'sk-ant-canary-anthropic-2222222222222222';
    const geminiSecret = 'custom-nonprefix-gemini-3333';
    const deepseekSecret = 'custom-other-provider-deepseek-4444';
    const longCookie = 'CANARY_COOKIE_M4M5_7777';
    const strippedLongCookie = 'CANARYCOOKIEM4M57777';
    const encCookieRaw = 'CANARY/COOKIE+VAL=8888';
    const encCookieUrl = 'CANARY%2FCOOKIE%2BVAL%3D8888';
    const shortCookieName = 'short_sid';
    const shortCookieVal = 'S9K2';
    const shortCookiePair = `${shortCookieName}=${shortCookieVal}`;
    const strippedShortCookiePair = `shortsid=${shortCookieVal}`;
    const allLeakNeedles = [
      openaiSecret,
      anthropicSecret,
      geminiSecret,
      deepseekSecret,
      longCookie,
      strippedLongCookie,
      encCookieRaw,
      encCookieUrl,
      shortCookiePair,
      strippedShortCookiePair,
      shortCookieVal
    ] as const;

    const poisonedTabUrl = `https://secret.example/thread/${longCookie}?api_key=${openaiSecret}&sid=${longCookie}`;
    const poisonedText = `Summary mentions ${openaiSecret} and ${anthropicSecret} and ${geminiSecret} and ${deepseekSecret} and ${longCookie} and ${encCookieUrl} and ${shortCookiePair} safely.`;
    const longTailMarker = 'UniqueReadAloudTailMarker7711';
    const longPoisonedText = `${poisonedText} ${'Readable article sentence for read aloud. '.repeat(230)}${longTailMarker}`;
    expect(longPoisonedText.length).toBeGreaterThan(8_500);

    const siteCookies = [
      { name: 'session_id', value: longCookie },
      { name: 'enc_cookie', value: encCookieRaw },
      { name: shortCookieName, value: shortCookieVal }
    ] as const;

    const env = createWiredFakeChrome({
      tabUrl: poisonedTabUrl,
      tabTitle: 'Ordinary Page',
      cookiesByDomain: {
        'secret.example': [...siteCookies]
      }
    });

    const pcmBase64 = Buffer.from(new Uint8Array(64)).toString('base64');
    const capturedFetchBodies: string[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        capturedFetchBodies.push(init.body);
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: pcmBase64 } }]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers, fetchImpl });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        safety: { agentShareCookieValues: false },
        voice: { provider: 'aistudio', ttsEngine: 'google' }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: openaiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'anthropic', secret: { apiKey: anthropicSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: geminiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'deepseek', secret: { apiKey: deepseekSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'gemini', status: 'allowed', voiceEndpoint: 'aistudio' }
    });

    // 1. Voice read_aloud({ path: 'notes/draft.md' }) under agentShareCookieValues: false + google TTS
    await controller.workspace.writeFile('notes/draft.md', poisonedText, { mode: 'overwrite' });
    const voicePathStartIdx = capturedFetchBodies.length;
    const voicePathRes = await invokeRoute(controller.router, {
      action: 'voiceDispatchTool',
      payload: {
        sessionId: 'sess-chal7-1-path',
        callId: 'c-ra-path-1',
        name: 'read_aloud',
        args: { path: 'notes/draft.md' },
        tabId: 10
      }
    });
    expect(voicePathRes.success).toBe(true);
    if (voicePathRes.success) {
      expect((voicePathRes.data as { isError: boolean }).isError).toBe(false);
    }
    expect(capturedFetchBodies.length).toBeGreaterThan(voicePathStartIdx);
    const voicePathBody = capturedFetchBodies.slice(voicePathStartIdx).join('\n');
    expect(voicePathBody).toContain('Summary mentions');
    expect(voicePathBody).toContain('safely.');
    for (const needle of allLeakNeedles) {
      expect(voicePathBody).not.toContain(needle);
    }

    // 2. Text-agent toolRegistry.dispatch('read_aloud', { text }) (>8,500 chars) under agentShareCookieValues: false + google TTS
    const fullConfig = await configStore.loadConfig();
    const textAgentStartIdx = capturedFetchBodies.length;
    const textAgentRes = await controller.toolRegistry.dispatch(
      {
        id: 'ta-ra-chal7-1',
        name: 'read_aloud',
        arguments: { text: longPoisonedText }
      },
      {
        taskId: 'task-ta-ra-1',
        stepNumber: 1,
        origin: 'typed',
        tabId: 10,
        pageContext: {
          tabId: 10,
          url: poisonedTabUrl,
          title: 'Ordinary Page',
          host: 'secret.example',
          kind: 'ordinaryPage'
        },
        config: fullConfig,
        limits: {
          browserAgentMaxSteps: 10,
          browserAgentTruncationLimit: 30_000,
          agentMaxTopicReads: 5,
          agentReadLimit: 20,
          forumContextLimit: 10_000,
          summaryBatchLimit: 55_000,
          agentMode: 'auto' as const,
          agentSaveScriptsWithoutAsking: true,
          agentShareCookieValues: false,
          agentPageToolsEnabled: true,
          developerMode: false
        },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace: controller.workspace,
        providers: controller.providers,
        sites: controller.sites,
        tts: controller.toolRegistry.getTtsDelegate(),
        budget: { topicReadsUsed: 0, maxTopicReads: 5 },
        askConfirmation: async () => true,
        authorizeProvider: async () => undefined,
        recordAudit: async () => undefined,
        broadcast: async () => undefined,
        collectKnownSecrets: () => [openaiSecret, anthropicSecret, geminiSecret, deepseekSecret],
        collectKnownCookies: async hosts => (hosts.includes('secret.example') ? [...siteCookies] : [])
      }
    );
    expect(textAgentRes.result.isError).toBe(false);
    expect(capturedFetchBodies.length).toBeGreaterThanOrEqual(textAgentStartIdx + 2);
    const textAgentBody = capturedFetchBodies.slice(textAgentStartIdx).join('\n');
    expect(textAgentBody).toContain('Summary mentions');
    expect(textAgentBody).toContain(longTailMarker);
    for (const needle of allLeakNeedles) {
      expect(textAgentBody).not.toContain(needle);
    }

    const sendMessageSpy = env.fakeChrome.runtime?.sendMessage as ReturnType<typeof vi.fn>;
    const startedEventsJson = JSON.stringify(
      sendMessageSpy.mock.calls.map(call => call[0] as Record<string, unknown>).filter(e => e.action === 'ttsPlaybackStarted')
    );
    for (const needle of [...allLeakNeedles, 'sk-canary-openai']) {
      expect(startedEventsJson).not.toContain(needle);
    }

    // 3. Fallback tts_unavailable path also scrubs rawText and derived title before returning.
    const savedTtsDelegate = controller.toolRegistry.getTtsDelegate();
    controller.toolRegistry.setTtsDelegate(undefined);
    let fallbackRes: Awaited<ReturnType<typeof controller.toolRegistry.dispatch>>;
    try {
      fallbackRes = await controller.toolRegistry.dispatch(
        {
          id: 'ta-ra-fallback-1',
          name: 'read_aloud',
          arguments: { text: poisonedText }
        },
        {
          taskId: 'task-ta-ra-fallback',
          stepNumber: 2,
          origin: 'typed',
          tabId: 10,
          pageContext: {
            tabId: 10,
            url: poisonedTabUrl,
            title: 'Ordinary Page',
            host: 'secret.example',
            kind: 'ordinaryPage'
          },
          config: fullConfig,
          limits: {
            browserAgentMaxSteps: 10,
            browserAgentTruncationLimit: 30_000,
            agentMaxTopicReads: 5,
            agentReadLimit: 20,
            forumContextLimit: 10_000,
            summaryBatchLimit: 55_000,
            agentMode: 'auto' as const,
            agentSaveScriptsWithoutAsking: true,
            agentShareCookieValues: false,
            agentPageToolsEnabled: true,
            developerMode: false
          },
          signal: new AbortController().signal,
          db,
          configStore,
          workspace: controller.workspace,
          providers: controller.providers,
          sites: controller.sites,
          tts: undefined,
          budget: { topicReadsUsed: 0, maxTopicReads: 5 },
          askConfirmation: async () => true,
          authorizeProvider: async () => undefined,
          recordAudit: async () => undefined,
          broadcast: async () => undefined,
          collectKnownSecrets: () => [openaiSecret, anthropicSecret, geminiSecret, deepseekSecret],
          collectKnownCookies: async hosts => (hosts.includes('secret.example') ? [...siteCookies] : [])
        }
      );
    } finally {
      controller.toolRegistry.setTtsDelegate(savedTtsDelegate);
    }
    expect(fallbackRes.result.isError).toBe(false);
    expect(fallbackRes.result.content).toContain('"status":"tts_unavailable"');
    expect(fallbackRes.result.content).toContain('Summary mentions');
    for (const needle of [...allLeakNeedles, 'sk-canary-openai']) {
      expect(fallbackRes.result.content).not.toContain(needle);
      expect(fallbackRes.result.summary).not.toContain(needle);
    }
  }, 25_000);

  it('enforces D13 invariant: redacts site cookies and secrets from auditLog, tasks, conversations, savedAnswers, exportTrace, and exportBackup even when agentShareCookieValues is true ([CHAL7-2])', async () => {
    const openaiSecret = 'sk-canary-openai-11111111111111111111';
    const geminiSecret = 'custom-nonprefix-gemini-3333';
    const longCookie = 'CANARY_COOKIE_M4M5_7777';
    const encCookieRaw = 'CANARY/COOKIE+VAL=8888';
    const encCookieUrl = 'CANARY%2FCOOKIE%2BVAL%3D8888';
    const shortCookieName = 'short_sid';
    const shortCookieVal = 'S9K2';
    const shortCookiePair = `${shortCookieName}=${shortCookieVal}`;
    const allLeakNeedles = [openaiSecret, geminiSecret, longCookie, encCookieRaw, encCookieUrl, shortCookiePair, shortCookieVal] as const;

    const poisonedTabUrl = `https://secret.example/thread/${longCookie}?api_key=${openaiSecret}&k=${geminiSecret}&sid=${longCookie}&enc=${encCookieUrl}&${shortCookiePair}`;
    const poisonedTabTitle = `Secret Thread ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`;
    const siteCookies = [
      { name: 'session_id', value: longCookie },
      { name: 'enc_cookie', value: encCookieRaw },
      { name: shortCookieName, value: shortCookieVal }
    ] as const;

    const env = createWiredFakeChrome({
      tabUrl: poisonedTabUrl,
      tabTitle: poisonedTabTitle,
      cookiesByDomain: {
        'secret.example': [...siteCookies]
      }
    });
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    const capturedModelRequests: AIRequest[] = [];
    const perTaskTurns = new Map<string, number>();
    const longCleanAnswer =
      'Here is a detailed summary of the discussion thread with key findings and action items for the team. See [Release Notes](https://docs.example/release) for the full changelog and migration guidance covering all supported platforms.';
    expect(longCleanAnswer.length).toBeGreaterThanOrEqual(200);

    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req: AIRequest) {
      capturedModelRequests.push(structuredClone(req));
      const key = req.taskId ?? 'default';
      const nextTurn = (perTaskTurns.get(key) ?? 0) + 1;
      perTaskTurns.set(key, nextTurn);
      if (nextTurn === 1) {
        yield {
          type: 'tool_call',
          call: {
            id: `tc-write-${key}`,
            name: 'file_write',
            arguments: { path: `notes/${key}.txt`, content: 'Clean note content.' }
          }
        } as AIStreamEvent;
        yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
        return;
      }
      yield { type: 'text_delta', text: longCleanAnswer } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1 },
        safety: { agentShareCookieValues: true, agentMode: 'auto' as const },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
        voice: { provider: 'aistudio' }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: openaiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: geminiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    // 1. Voice hand_off_to_agent under agentShareCookieValues: true
    const handOffRes = await invokeRoute(controller.router, {
      action: 'voiceDispatchTool',
      payload: {
        sessionId: 'sess-d13-share-true',
        callId: 'c-ho-d13-1',
        name: 'hand_off_to_agent',
        args: { request: 'Summarize this thread' },
        tabId: 10
      }
    });
    expect(handOffRes.success).toBe(true);
    await controller.taskService.waitForIdle();

    // 2. Direct startTask under agentShareCookieValues: true
    const directRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: {
        prompt: 'Explain the discussion on this tab',
        tabId: 10
      }
    });
    expect(directRes.success).toBe(true);
    const directTaskId = directRes.success ? (directRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    // Confirm model-facing <page_context> STILL honors agentShareCookieValues: true (while redacting API keys).
    expect(capturedModelRequests.length).toBeGreaterThanOrEqual(2);
    const firstTurnMessagesJson = JSON.stringify(capturedModelRequests[0]?.messages ?? []);
    expect(firstTurnMessagesJson).toContain('<page_context>');
    expect(firstTurnMessagesJson).toContain(longCookie);
    expect(firstTurnMessagesJson).not.toContain(openaiSecret);
    expect(firstTurnMessagesJson).not.toContain(geminiSecret);

    // 3 & 4. Direct runAgentLoop (normal + checkpoint-resumed) under agentShareCookieValues: true
    const fullConfig = await configStore.loadConfig();
    const sharedLimits = {
      browserAgentMaxSteps: 10,
      browserAgentTruncationLimit: 30_000,
      agentMaxTopicReads: 5,
      agentReadLimit: 20,
      forumContextLimit: 10_000,
      summaryBatchLimit: 55_000,
      agentMode: 'auto' as const,
      agentSaveScriptsWithoutAsking: true,
      agentShareCookieValues: true,
      agentPageToolsEnabled: true,
      developerMode: false
    };
    const poisonedPageContext = {
      tabId: 10,
      url: poisonedTabUrl,
      title: poisonedTabTitle,
      host: 'secret.example',
      kind: 'ordinaryPage' as const
    };

    const normalAudit: AuditLogEntry[] = [];
    const normalLoopRes = await runAgentLoop({
      taskId: 'd13-loop-normal',
      prompt: 'Summarize poisoned tab',
      origin: 'typed',
      tabId: 10,
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      supportsImageInput: false,
      config: fullConfig,
      limits: sharedLimits,
      pageContext: poisonedPageContext,
      signal: new AbortController().signal,
      db,
      configStore,
      workspace: controller.workspace,
      providers,
      sites: controller.sites,
      toolRegistry: controller.toolRegistry,
      askConfirmation: async () => true,
      recordAudit: async entry => {
        normalAudit.push(entry);
      },
      broadcast: async () => undefined,
      collectKnownSecrets: () => [openaiSecret, geminiSecret],
      collectKnownCookies: async hosts => (hosts.includes('secret.example') ? [...siteCookies] : [])
    });
    expect(normalLoopRes.status).toBe('completed');

    const resumedAudit: AuditLogEntry[] = [];
    const resumedLoopRes = await runAgentLoop({
      taskId: 'd13-loop-resumed',
      prompt: 'Resume poisoned tab',
      origin: 'typed',
      tabId: 10,
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      supportsImageInput: false,
      config: fullConfig,
      limits: sharedLimits,
      pageContext: poisonedPageContext,
      checkpoint: {
        messages: [
          {
            role: 'user',
            content: `<page_context>\n- URL: ${poisonedTabUrl}\n- Title: ${poisonedTabTitle}\n</page_context>\n\nThe user's message:\nResume poisoned tab`
          },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_call',
                id: 'tc-resumed-1',
                name: 'file_write',
                arguments: { path: 'notes/resumed.txt', content: 'Resumed note.' }
              }
            ]
          }
        ],
        stepCount: 1,
        usage: { inputTokens: 10, outputTokens: 5 },
        pendingToolCall: {
          id: 'tc-resumed-1',
          name: 'file_write',
          arguments: { path: 'notes/resumed.txt', content: 'Resumed note.' }
        },
        resolvedDecision: { requestId: 'req-d13-resumed-1', allow: true }
      },
      signal: new AbortController().signal,
      db,
      configStore,
      workspace: controller.workspace,
      providers,
      sites: controller.sites,
      toolRegistry: controller.toolRegistry,
      askConfirmation: async () => true,
      recordAudit: async entry => {
        resumedAudit.push(entry);
      },
      broadcast: async () => undefined,
      collectKnownSecrets: () => [openaiSecret, geminiSecret],
      collectKnownCookies: async hosts => (hosts.includes('secret.example') ? [...siteCookies] : [])
    });
    expect(resumedLoopRes.status).toBe('completed');

    // Collect all persistent surfaces & exports
    const tasks = await db.getAllRecords('tasks');
    expect(tasks.length).toBeGreaterThanOrEqual(2);
    const conversations = await db.getAllRecords('conversations');
    expect(conversations.length).toBeGreaterThanOrEqual(2);
    const savedAnswers = await db.getAllRecords('savedAnswers');
    expect(savedAnswers.length).toBeGreaterThanOrEqual(2);
    const auditLog = (await db.getAllRecords('auditLog')) as Array<{ kind?: string; pageUrl?: string; stateDigest?: string }>;
    const taskAuditEntries = auditLog.filter(entry => entry.kind === 'task');
    const stateAuditEntries = auditLog.filter(entry => entry.kind === 'state');
    const stepAuditEntries = auditLog.filter(entry => entry.kind === 'step');
    expect(taskAuditEntries.length).toBeGreaterThanOrEqual(2);
    expect(stateAuditEntries.length).toBeGreaterThanOrEqual(2);
    expect(stepAuditEntries.length).toBeGreaterThanOrEqual(2);

    const exportedTask = await controller.taskService.exportTask(directTaskId);
    const backupRes = await invokeRoute(controller.router, {
      action: 'exportBackup',
      payload: { includeSecrets: false }
    });
    expect(backupRes.success).toBe(true);

    // Positive structural assertions: host/path prefix preserved everywhere while cookies & secrets are scrubbed.
    for (const task of tasks as Array<{ summary?: { pageUrl?: string } }>) {
      expect(task.summary?.pageUrl).toContain('https://secret.example/thread/');
    }
    for (const conv of conversations as Array<{ pageUrl?: string; lastContextUrl?: string }>) {
      expect(conv.pageUrl).toContain('https://secret.example/thread/');
      expect(conv.lastContextUrl).toContain('https://secret.example/thread/');
    }
    for (const saved of savedAnswers as Array<{ pageUrl?: string }>) {
      expect(saved.pageUrl).toContain('https://secret.example/thread/');
    }
    for (const entry of [...taskAuditEntries, ...stepAuditEntries]) {
      expect(entry.pageUrl).toContain('https://secret.example/thread/');
    }
    for (const entry of stateAuditEntries) {
      expect(entry.stateDigest).toContain('https://secret.example/thread/');
    }
    expect(normalLoopRes.exportTrace.startPageUrl).toContain('https://secret.example/thread/');
    expect(normalLoopRes.exportTrace.turns[0]?.page_url).toContain('https://secret.example/thread/');
    expect(resumedLoopRes.exportTrace.startPageUrl).toContain('https://secret.example/thread/');
    expect(resumedLoopRes.exportTrace.turns[0]?.page_url).toContain('https://secret.example/thread/');
    expect(normalAudit.some(e => e.kind === 'task' && e.pageUrl?.includes('https://secret.example/thread/'))).toBe(true);
    expect(normalAudit.some(e => e.kind === 'state' && e.stateDigest?.includes('https://secret.example/thread/'))).toBe(true);
    expect(normalAudit.some(e => e.kind === 'step' && e.pageUrl?.includes('https://secret.example/thread/'))).toBe(true);
    expect(resumedAudit.some(e => e.kind === 'task' && e.pageUrl?.includes('https://secret.example/thread/'))).toBe(true);
    expect(resumedAudit.some(e => e.kind === 'state' && e.stateDigest?.includes('https://secret.example/thread/'))).toBe(true);
    expect(resumedAudit.some(e => e.kind === 'step' && e.pageUrl?.includes('https://secret.example/thread/'))).toBe(true);

    // Zero cookie or secret leaks across ALL persistent stores, audit logs, traces, and exports!
    const surfacesToCheck = [
      JSON.stringify(tasks),
      JSON.stringify(conversations),
      JSON.stringify(savedAnswers),
      JSON.stringify(auditLog),
      JSON.stringify(normalAudit),
      JSON.stringify(resumedAudit),
      JSON.stringify(normalLoopRes.exportTrace),
      JSON.stringify(resumedLoopRes.exportTrace),
      exportedTask.json,
      JSON.stringify(backupRes.success ? backupRes.data : {})
    ];
    for (const surface of surfacesToCheck) {
      for (const needle of allLeakNeedles) {
        expect(surface).not.toContain(needle);
      }
    }
  });

  it('scrubs wireExchanges persisted in IDB tasks under developerMode: true for success and HTTP 400 / stream error turns across agentShareCookieValues: true and false ([REV10-1]/[CHAL10-1])', async () => {
    const openaiSecret = 'sk-canary-openai-11111111111111111111';
    const geminiSecret = 'custom-nonprefix-gemini-3333';
    const longCookie = 'CANARY_COOKIE_M4M5_7777';
    const encCookieRaw = 'CANARY/COOKIE+VAL=8888';
    const encCookieUrl = 'CANARY%2FCOOKIE%2BVAL%3D8888';
    const shortCookieName = 'short_sid';
    const shortCookieVal = 'S9K2';
    const shortCookiePair = `${shortCookieName}=${shortCookieVal}`;
    const allLeakNeedles = [openaiSecret, geminiSecret, longCookie, encCookieRaw, encCookieUrl, shortCookiePair, shortCookieVal] as const;

    const poisonedTabUrl = `https://secret.example/thread/${longCookie}?api_key=${openaiSecret}&k=${geminiSecret}&sid=${longCookie}&enc=${encCookieUrl}&${shortCookiePair}`;
    const poisonedTabTitle = `Secret Thread ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`;
    const siteCookies = [
      { name: 'session_id', value: longCookie },
      { name: 'enc_cookie', value: encCookieRaw },
      { name: shortCookieName, value: shortCookieVal }
    ] as const;

    // Direct pure-helper immutability & redaction unit check.
    const originalExchange: AIWireExchange = {
      url: `https://api.openai.com/v1/chat/completions?api_key=${openaiSecret}&sid=${longCookie}&enc=${encCookieUrl}&${shortCookiePair}#frag=${longCookie}`,
      method: 'POST',
      requestHeaders: {
        'content-type': 'application/json',
        'x-trace-note': `req ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`
      },
      requestBody: `{"messages":[{"content":"Safe summary prose ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieRaw} ${encCookieUrl} ${shortCookiePair}"}]}`,
      status: 200,
      responseHeaders: {
        'content-type': 'text/event-stream',
        'x-upstream-echo': `resp ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`
      },
      responseBody: `data: {"text":"Clean response prose ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieRaw} ${encCookieUrl} ${shortCookiePair}"}`,
      durationMs: 42,
      timestamp: '2026-12-02T09:00:00.000Z',
      providerId: 'openai',
      modelId: 'gpt-4o-mini'
    };
    const originalSnapshot = structuredClone(originalExchange);
    const scrubbedCopy = scrubWireExchangeForPersistence(originalExchange, [openaiSecret, geminiSecret], siteCookies);
    expect(originalExchange).toEqual(originalSnapshot);
    expect(scrubbedCopy).not.toBe(originalExchange);
    expect(scrubbedCopy.requestHeaders).not.toBe(originalExchange.requestHeaders);
    expect(scrubbedCopy.responseHeaders).not.toBe(originalExchange.responseHeaders);
    expect(scrubbedCopy.url).toContain('https://api.openai.com/v1/chat/completions');
    expect(scrubbedCopy.method).toBe('POST');
    expect(scrubbedCopy.status).toBe(200);
    expect(scrubbedCopy.requestHeaders?.['content-type']).toBe('application/json');
    expect(scrubbedCopy.responseHeaders?.['content-type']).toBe('text/event-stream');
    expect(scrubbedCopy.requestBody).toContain('Safe summary prose');
    expect(scrubbedCopy.responseBody).toContain('Clean response prose');
    for (const needle of allLeakNeedles) {
      expect(JSON.stringify(scrubbedCopy)).not.toContain(needle);
    }

    const env = createWiredFakeChrome({
      tabUrl: poisonedTabUrl,
      tabTitle: poisonedTabTitle,
      cookiesByDomain: {
        'secret.example': [...siteCookies]
      }
    });
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    const capturedModelRequests: AIRequest[] = [];
    const yieldedRefs: AIWireExchange[] = [];
    const yieldedOriginals: AIWireExchange[] = [];
    let streamScenario: 'success' | 'http_400_throw' | 'stream_error_event' = 'success';

    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req: AIRequest) {
      capturedModelRequests.push(structuredClone(req));
      const requestBodyWithContext = JSON.stringify(req.messages);
      const wireExchange: AIWireExchange = {
        url: `https://api.openai.com/v1/chat/completions?api_key=${openaiSecret}&sid=${longCookie}&enc=${encCookieUrl}&${shortCookiePair}`,
        method: 'POST',
        requestHeaders: {
          'content-type': 'application/json',
          'x-req-echo': `${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`
        },
        requestBody: `${requestBodyWithContext} ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieRaw} ${encCookieUrl} ${shortCookiePair}`,
        status: streamScenario === 'success' ? 200 : 400,
        responseHeaders: {
          'content-type': 'application/json',
          'x-resp-echo': `${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`
        },
        responseBody:
          streamScenario === 'success'
            ? `{"ok":true,"note":"Healthy response prose ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieRaw} ${encCookieUrl} ${shortCookiePair}"}`
            : `Upstream 400 error ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieRaw} ${encCookieUrl} ${shortCookiePair}`,
        durationMs: 17,
        timestamp: '2026-12-02T09:01:00.000Z',
        providerId: 'openai',
        modelId: 'gpt-4o-mini'
      };
      yieldedRefs.push(wireExchange);
      yieldedOriginals.push(structuredClone(wireExchange));
      yield { type: 'wire', exchange: wireExchange } as AIStreamEvent;

      if (streamScenario === 'http_400_throw') {
        throw new Error(`HTTP 400 from provider: ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`);
      }
      if (streamScenario === 'stream_error_event') {
        yield {
          type: 'error',
          error: `Stream error echoing ${openaiSecret} ${geminiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`
        } as AIStreamEvent;
        return;
      }

      yield {
        type: 'text_delta',
        text: 'Developer mode summary prose completed cleanly without exposing credentials.'
      } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1, developerMode: true },
        safety: { agentShareCookieValues: true, agentMode: 'auto' as const },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: openaiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'gemini', secret: { apiKey: geminiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    // 1. Success turn under developerMode: true + agentShareCookieValues: true
    streamScenario = 'success';
    const successRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: {
        prompt: `Summarize page details with ${longCookie} and ${openaiSecret}`,
        tabId: 10
      }
    });
    expect(successRes.success).toBe(true);
    const successTaskId = successRes.success ? (successRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    // Confirm model-facing <page_context> STILL honors agentShareCookieValues: true (while redacting API keys).
    const firstModelContent =
      typeof capturedModelRequests[0]?.messages[0]?.content === 'string' ? capturedModelRequests[0].messages[0].content : '';
    const pageContextMatch = firstModelContent.match(/<page_context>[\s\S]*?<\/page_context>/);
    expect(pageContextMatch).not.toBeNull();
    const pageContextSlice = pageContextMatch?.[0] ?? '';
    expect(pageContextSlice).toContain(longCookie);
    expect(pageContextSlice).not.toContain(openaiSecret);
    expect(pageContextSlice).not.toContain(geminiSecret);

    // 2. Provider HTTP 400 throw under developerMode: true + agentShareCookieValues: true
    streamScenario = 'http_400_throw';
    const throwShareTrueRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Trigger HTTP 400 throw with share true', tabId: 10 }
    });
    expect(throwShareTrueRes.success).toBe(true);
    const throwShareTrueTaskId = throwShareTrueRes.success ? (throwShareTrueRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    // 3. Stream error event under developerMode: true + agentShareCookieValues: true
    streamScenario = 'stream_error_event';
    const streamErrShareTrueRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Trigger stream error with share true', tabId: 10 }
    });
    expect(streamErrShareTrueRes.success).toBe(true);
    const streamErrShareTrueTaskId = streamErrShareTrueRes.success ? (streamErrShareTrueRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    // 4 & 5. Switch to agentShareCookieValues: false and verify both HTTP 400 throw AND stream error event.
    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1, developerMode: true },
        safety: { agentShareCookieValues: false, agentMode: 'auto' as const }
      }
    });

    streamScenario = 'http_400_throw';
    const throwShareFalseRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Trigger HTTP 400 throw with share false', tabId: 10 }
    });
    expect(throwShareFalseRes.success).toBe(true);
    const throwShareFalseTaskId = throwShareFalseRes.success ? (throwShareFalseRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    streamScenario = 'stream_error_event';
    const streamErrShareFalseRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Trigger stream error with share false', tabId: 10 }
    });
    expect(streamErrShareFalseRes.success).toBe(true);
    const streamErrShareFalseTaskId = streamErrShareFalseRes.success ? (streamErrShareFalseRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    expect(yieldedRefs.length).toBeGreaterThanOrEqual(5);
    expect(yieldedRefs).toEqual(yieldedOriginals);

    // Verify every persisted StoredTaskRecord in IDB `tasks` has captured wireExchanges and 0 leaks.
    const storedTasks = (await db.getAllRecords('tasks')) as StoredTaskRecord[];
    const taskById = new Map(storedTasks.map(task => [task.id, task]));
    for (const id of [successTaskId, throwShareTrueTaskId, streamErrShareTrueTaskId, throwShareFalseTaskId, streamErrShareFalseTaskId]) {
      const task = taskById.get(id);
      expect(task).toBeDefined();
      expect(task?.wireExchanges?.length).toBeGreaterThanOrEqual(1);
      const wire = task?.wireExchanges?.[0];
      expect(wire?.url).toContain('https://api.openai.com/v1/chat/completions');
      expect(wire?.method).toBe('POST');
      expect(wire?.requestHeaders?.['content-type']).toBe('application/json');
      expect(wire?.responseHeaders?.['content-type']).toBe('application/json');
    }

    const successTask = taskById.get(successTaskId);
    expect(successTask?.status).toBe('completed');
    expect(successTask?.wireExchanges?.[0]?.status).toBe(200);
    expect(successTask?.wireExchanges?.[0]?.responseBody).toContain('Healthy response prose');
    expect((successTask?.exportTrace as { prompt?: string } | undefined)?.prompt).toContain('Summarize page details');

    for (const failedId of [throwShareTrueTaskId, streamErrShareTrueTaskId, throwShareFalseTaskId, streamErrShareFalseTaskId]) {
      const failedTask = taskById.get(failedId);
      expect(failedTask?.status).toBe('failed');
      expect(failedTask?.wireExchanges?.[0]?.status).toBe(400);
      expect(failedTask?.wireExchanges?.[0]?.responseBody).toContain('Upstream 400 error');
    }

    // Check every single persisted wireExchanges & exportTrace & error across all 5 tasks for 0 leaks.
    for (const task of storedTasks) {
      const wireJson = JSON.stringify(task.wireExchanges ?? []);
      const traceJson = JSON.stringify(task.exportTrace ?? {});
      const errorJson = JSON.stringify({ error: task.error, statusText: task.statusText, summaryError: task.summary.error });
      for (const surface of [wireJson, traceJson, errorJson]) {
        for (const needle of allLeakNeedles) {
          expect(surface).not.toContain(needle);
        }
      }
    }

    // Defense-in-depth: pre-loop / cancellation transition in TaskService scrubs pageCookies from task.error & statusText.
    const cancelRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Hold for cancel test', tabId: 10 }
    });
    expect(cancelRes.success).toBe(true);
    const cancelTaskId = cancelRes.success ? (cancelRes.data as { taskId: string }).taskId : '';
    await controller.taskService.stopTask(cancelTaskId, `Cancelled with ${openaiSecret} ${longCookie} ${encCookieUrl} ${shortCookiePair}`);
    await controller.taskService.waitForIdle();
    const cancelledRecord = (await db.getRecord('tasks', cancelTaskId)) as StoredTaskRecord | undefined;
    expect(cancelledRecord).toBeDefined();
    for (const needle of allLeakNeedles) {
      expect(JSON.stringify({ error: cancelledRecord?.error, statusText: cancelledRecord?.statusText })).not.toContain(needle);
    }
  });

  it('scrubs task-level observedCookies on empty-host (about:blank) read_aloud({ text }) and includes parsed.value host on redirected read_aloud({ url }) ([REV10-2])', async () => {
    const longCookie = 'CANARY_COOKIE_M4M5_7777';
    const encCookieRaw = 'CANARY/COOKIE+VAL=8888';
    const encCookieUrl = 'CANARY%2FCOOKIE%2BVAL%3D8888';
    const shortCookieName = 'short_sid';
    const shortCookieVal = 'S9K2';
    const shortCookiePair = `${shortCookieName}=${shortCookieVal}`;
    const originRedirectCookie = 'ORIGIN_REDIRECT_COOKIE_9999';
    const canonicalDestCookie = 'CANONICAL_DEST_COOKIE_5555';

    const env = createWiredFakeChrome({
      tabUrl: 'about:blank',
      tabTitle: '',
      cookiesByDomain: {
        'secret.example': [
          { name: 'session_id', value: longCookie },
          { name: 'enc_cookie', value: encCookieRaw },
          { name: shortCookieName, value: shortCookieVal }
        ],
        'redirect-origin.example': [{ name: 'orig_sid', value: originRedirectCookie }],
        'canonical-dest.example': [{ name: 'dest_sid', value: canonicalDestCookie }]
      }
    });
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    let turnCounter = 0;
    vi.spyOn(providers, 'streamChat').mockImplementation(async function* () {
      turnCounter += 1;
      if (turnCounter === 1) {
        yield {
          type: 'tool_call',
          call: {
            id: 'tc-cookies-1',
            name: 'cookies_get',
            arguments: { domain: 'secret.example' }
          }
        } as AIStreamEvent;
        yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
        return;
      }
      if (turnCounter === 2) {
        yield {
          type: 'tool_call',
          call: {
            id: 'tc-read-aloud-1',
            name: 'read_aloud',
            arguments: {
              text: `Quarterly roadmap summary mentions ${longCookie} and ${encCookieRaw} and ${encCookieUrl} and ${shortCookiePair} cleanly.`
            }
          }
        } as AIStreamEvent;
        yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
        return;
      }
      yield { type: 'text_delta', text: 'Read aloud started cleanly.' } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1, readingLanguage: 'en' },
        safety: { agentShareCookieValues: false, agentMode: 'auto' as const },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    // Capture spoken payloads passed into the TTS delegate.
    const spokenPayloads: Array<{ title: string; text: string; sourceUrl?: string }> = [];
    controller.toolRegistry.setTtsDelegate({
      speak: async input => {
        spokenPayloads.push({ title: input.title, text: input.text, sourceUrl: input.sourceUrl });
        return { playbackId: 'pb-rev10-1', engine: 'ondevice', voice: 'default', estimatedMinutes: 1 };
      },
      stop: async () => undefined
    });

    // 1. Empty-host (`about:blank`) task: Turn 1 observes secret.example cookies via cookies_get,
    //    Turn 2 invokes read_aloud({ text }) with those cookies while pageContext.host === '' & url === 'about:blank'.
    const fullConfig = await configStore.loadConfig();
    const emptyHostRes = await runAgentLoop({
      taskId: 'rev10-2-empty-host',
      prompt: 'Check cookies then read aloud',
      origin: 'typed',
      tabId: 10,
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      supportsImageInput: false,
      config: fullConfig,
      limits: {
        browserAgentMaxSteps: 10,
        browserAgentTruncationLimit: 30_000,
        agentMaxTopicReads: 5,
        agentReadLimit: 20,
        forumContextLimit: 10_000,
        summaryBatchLimit: 55_000,
        agentMode: 'auto' as const,
        agentSaveScriptsWithoutAsking: true,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      pageContext: {
        tabId: 10,
        url: 'about:blank',
        title: '',
        host: '',
        kind: 'ordinaryPage'
      },
      signal: new AbortController().signal,
      db,
      configStore,
      workspace: controller.workspace,
      providers,
      sites: controller.sites,
      toolRegistry: controller.toolRegistry,
      askConfirmation: async () => true,
      recordAudit: async () => undefined,
      broadcast: async () => undefined,
      collectKnownSecrets: () => [],
      collectKnownCookies: async hosts => {
        const result: Array<{ name: string; value: string }> = [];
        for (const h of hosts) {
          if (h === 'secret.example') {
            result.push(
              { name: 'session_id', value: longCookie },
              { name: 'enc_cookie', value: encCookieRaw },
              { name: shortCookieName, value: shortCookieVal }
            );
          }
        }
        return result;
      }
    });
    expect(emptyHostRes.status).toBe('completed');
    expect(emptyHostRes.steps[0]?.toolName).toBe('cookies_get');
    expect(emptyHostRes.steps[0]?.isError).toBe(false);
    expect(emptyHostRes.steps[1]?.toolName).toBe('read_aloud');
    expect(emptyHostRes.steps[1]?.isError).toBe(false);
    expect(spokenPayloads.length).toBe(1);
    expect(spokenPayloads[0]?.text).toContain('Quarterly roadmap summary mentions');
    for (const needle of [longCookie, encCookieRaw, encCookieUrl, shortCookiePair, shortCookieVal]) {
      expect(spokenPayloads[0]?.text).not.toContain(needle);
      expect(spokenPayloads[0]?.title).not.toContain(needle);
    }

    // 2. Redirected/canonical `url` mode: parsed.value points to redirect-origin.example while fetched thread
    //    resolves to canonical-dest.example. Verify BOTH hosts are passed to collectKnownCookies and both cookies are scrubbed.
    const queriedHostSets: string[][] = [];
    vi.spyOn(controller.sites, 'recognize').mockReturnValue({
      siteId: 'discourse',
      siteUrl: 'https://redirect-origin.example',
      host: 'redirect-origin.example',
      basePath: '',
      name: 'Redirect Forum',
      topicId: '42',
      isThread: true,
      isList: false
    });
    vi.spyOn(controller.sites, 'readTopic').mockResolvedValue({
      id: '42',
      siteId: 'discourse',
      title: `Redirected Thread ${originRedirectCookie} ${canonicalDestCookie}`,
      url: 'https://canonical-dest.example/t/redirected-thread/42',
      posts: [],
      totalPosts: 1
    });
    await db.putRecord('summaryCache', {
      cacheKey: 'discourse:https://redirect-origin.example:42',
      siteId: 'discourse',
      siteUrl: 'https://redirect-origin.example',
      topicId: '42',
      url: 'https://canonical-dest.example/t/redirected-thread/42',
      title: `Redirected Thread ${originRedirectCookie} ${canonicalDestCookie}`,
      summary: `Canonical thread summary prose with ${originRedirectCookie} and ${canonicalDestCookie} included.`,
      postCount: 1,
      highestPostNumber: 1,
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      readingLanguage: 'en',
      createdAt: Date.now(),
      updatedAt: Date.now()
    });

    const urlModeRes = await controller.toolRegistry.dispatch(
      {
        id: 'tc-read-aloud-redirect-url',
        name: 'read_aloud',
        arguments: { url: 'https://redirect-origin.example/t/redirected-thread/42' }
      },
      {
        taskId: 'rev10-2-redirect-url',
        stepNumber: 1,
        tabId: 10,
        origin: 'typed',
        pageContext: {
          tabId: 10,
          url: 'about:blank',
          title: '',
          host: '',
          kind: 'ordinaryPage'
        },
        config: fullConfig,
        limits: {
          browserAgentMaxSteps: 10,
          browserAgentTruncationLimit: 30_000,
          agentMaxTopicReads: 5,
          agentReadLimit: 20,
          forumContextLimit: 10_000,
          summaryBatchLimit: 55_000,
          agentMode: 'auto' as const,
          agentSaveScriptsWithoutAsking: true,
          agentShareCookieValues: false,
          agentPageToolsEnabled: true,
          developerMode: false
        },
        signal: new AbortController().signal,
        db,
        configStore,
        workspace: controller.workspace,
        providers,
        sites: controller.sites,
        tts: {
          speak: async input => {
            spokenPayloads.push({ title: input.title, text: input.text, sourceUrl: input.sourceUrl });
            return { playbackId: 'pb-rev10-2', engine: 'ondevice', voice: 'default', estimatedMinutes: 1 };
          },
          stop: async () => undefined
        },
        budget: { topicReadsUsed: 0, maxTopicReads: 5 },
        askConfirmation: async () => true,
        authorizeProvider: async () => undefined,
        recordAudit: async () => undefined,
        broadcast: async () => undefined,
        collectKnownSecrets: () => [],
        collectKnownCookies: async hosts => {
          queriedHostSets.push([...hosts]);
          const matched: Array<{ name: string; value: string }> = [];
          if (hosts.includes('redirect-origin.example')) {
            matched.push({ name: 'orig_sid', value: originRedirectCookie });
          }
          if (hosts.includes('canonical-dest.example')) {
            matched.push({ name: 'dest_sid', value: canonicalDestCookie });
          }
          return matched;
        }
      }
    );

    expect(urlModeRes.result.isError).toBe(false);
    expect(queriedHostSets.length).toBeGreaterThanOrEqual(1);
    const readAloudQueriedHosts = queriedHostSets[0] ?? [];
    expect(readAloudQueriedHosts).toContain('redirect-origin.example');
    expect(readAloudQueriedHosts).toContain('canonical-dest.example');
    expect(spokenPayloads.length).toBe(2);
    expect(spokenPayloads[1]?.text).toContain('Canonical thread summary prose');
    for (const needle of [originRedirectCookie, canonicalDestCookie]) {
      expect(spokenPayloads[1]?.text).not.toContain(needle);
      expect(spokenPayloads[1]?.title).not.toContain(needle);
      expect(urlModeRes.result.content).not.toContain(needle);
      expect(urlModeRes.result.summary).not.toContain(needle);
      expect(JSON.stringify(urlModeRes.result.shape ?? {})).not.toContain(needle);
    }
  });

  it('scrubs cookies and API keys from persisted IDB tasks.summary.sources and savedAnswers.sources across real read_topic (share=false) and read_aloud({ url }) (share=true) ([CHAL11B-1])', async () => {
    const openaiSecret = 'sk-canary-openai-11111111111111111111';
    const hnCookie = 'HN_CANARY_COOKIE_8844';
    const hnEncRaw = 'HN/ENC+COOKIE=7733';
    const hnEncUrl = 'HN%2FENC%2BCOOKIE%3D7733';
    const hnShortName = 'hn_s';
    const hnShortVal = 'H7K2';
    const hnShortPair = `${hnShortName}=${hnShortVal}`;
    const allLeakNeedles = [openaiSecret, hnCookie, hnEncRaw, hnEncUrl, hnShortPair, hnShortVal] as const;

    const env = createWiredFakeChrome({
      tabUrl: 'https://news.ycombinator.com/item?id=12345',
      tabTitle: 'HN Story',
      cookiesByDomain: {
        'news.ycombinator.com': [
          { name: 'user', value: hnCookie },
          { name: 'hn_enc', value: hnEncRaw },
          { name: hnShortName, value: hnShortVal }
        ]
      }
    });

    const mockFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (urlStr.includes('/api/v1/items/12345')) {
        return new Response(
          JSON.stringify({
            id: 12345,
            type: 'story',
            author: 'alice',
            created_at_i: 1_733_000_000,
            title: `HN Discussion ${hnCookie} ${hnEncUrl} ${hnShortPair} ${openaiSecret}`,
            text: 'Clean HN story text for topic reading.',
            points: 42,
            children: []
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/api/v1/items/67890')) {
        return new Response(
          JSON.stringify({
            id: 67890,
            type: 'story',
            author: 'bob',
            created_at_i: 1_733_000_100,
            title: `HN Thread ${hnCookie} ${hnEncUrl} ${hnShortPair}`,
            text: 'Clean HN story text for read aloud.',
            points: 99,
            children: []
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected fetch' }), { status: 404 });
    });
    vi.stubGlobal('fetch', mockFetch);

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    let mode: 'read_topic' | 'read_aloud' = 'read_topic';
    const turnByTask = new Map<string, number>();

    const longAnswerWithPoisonedCitation = [
      'Here is a comprehensive summary of the Hacker News discussion covering architecture decisions, performance trade-offs, and community consensus across multiple engineering teams.',
      `Reference link: [HN Reference ${hnCookie} ${hnShortPair} ${openaiSecret}](https://news.ycombinator.com/item/${hnCookie}?id=12345&api_key=${openaiSecret}&enc=${hnEncUrl}&${hnShortPair}#frag=${hnCookie}) provides full background context for reviewers.`
    ].join(' ');
    expect(longAnswerWithPoisonedCitation.length).toBeGreaterThan(200);

    const longReadAloudAnswer =
      'Read aloud playback started for the Hacker News thread with full summary coverage of the discussion points, contributor perspectives, and practical follow-up items for the engineering team reviewing this release.';
    expect(longReadAloudAnswer.length).toBeGreaterThan(200);

    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req: AIRequest) {
      const taskKey = req.taskId ?? 'default';
      const nextTurn = (turnByTask.get(taskKey) ?? 0) + 1;
      turnByTask.set(taskKey, nextTurn);

      if (mode === 'read_topic') {
        if (nextTurn === 1) {
          yield {
            type: 'tool_call',
            call: {
              id: 'tc-hn-read-topic',
              name: 'read_topic',
              arguments: { url: 'https://news.ycombinator.com/item?id=12345' }
            }
          } as AIStreamEvent;
          yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
          return;
        }
        yield { type: 'text_delta', text: longAnswerWithPoisonedCitation } as AIStreamEvent;
        yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
        return;
      }

      if (nextTurn === 1) {
        yield {
          type: 'tool_call',
          call: {
            id: 'tc-hn-read-aloud',
            name: 'read_aloud',
            arguments: { url: 'https://news.ycombinator.com/item?id=67890' }
          }
        } as AIStreamEvent;
        yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
        return;
      }
      yield { type: 'text_delta', text: longReadAloudAnswer } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    const controller = initBackground({ chrome: env.fakeChrome, db, configStore, providers });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    controller.toolRegistry.setTtsDelegate({
      speak: async () => ({ playbackId: 'pb-chal11b-1', engine: 'ondevice', voice: 'default', estimatedMinutes: 1 }),
      stop: async () => undefined
    });

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1, readingLanguage: 'en' },
        safety: { agentShareCookieValues: false, agentMode: 'auto' as const },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateLocalSecrets',
      payload: { providerId: 'openai', secret: { apiKey: openaiSecret } }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    // Sub-case A: Real built-in `read_topic` with agentShareCookieValues: false,
    // including a thread whose title AND url carry cookies + API key plus a poisoned markdown citation.
    const originalReadTopic = controller.sites.readTopic.bind(controller.sites);
    vi.spyOn(controller.sites, 'readTopic').mockImplementation(async (site, args, signal) => {
      const thread = await originalReadTopic(site, args, signal);
      return {
        ...thread,
        url: `${thread.url}&api_key=${openaiSecret}&sid=${hnCookie}&enc=${hnEncUrl}&${hnShortPair}#frag=${hnCookie}`
      };
    });

    mode = 'read_topic';
    const readTopicRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Read and summarize this HN discussion', tabId: 10 }
    });
    expect(readTopicRes.success).toBe(true);
    const readTopicTaskId = readTopicRes.success ? (readTopicRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    // Sub-case B: Real built-in `read_aloud({ url })` with agentShareCookieValues: true (D13 persistence invariant).
    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1, readingLanguage: 'en' },
        safety: { agentShareCookieValues: true, agentMode: 'auto' as const }
      }
    });
    await db.putRecord('summaryCache', {
      cacheKey: 'hackernews:https://news.ycombinator.com:67890',
      siteId: 'hackernews',
      siteUrl: 'https://news.ycombinator.com',
      topicId: '67890',
      url: `https://news.ycombinator.com/item?id=67890&sid=${hnCookie}&${hnShortPair}#frag=${hnCookie}`,
      title: `HN Thread ${hnCookie} ${hnEncUrl} ${hnShortPair}`,
      summary: 'Clean cached summary of HN item 67890 for read aloud playback.',
      postCount: 1,
      highestPostNumber: 1,
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      readingLanguage: 'en',
      createdAt: Date.now(),
      updatedAt: Date.now()
    });

    mode = 'read_aloud';
    const readAloudRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Read aloud HN item 67890', tabId: 10 }
    });
    expect(readAloudRes.success).toBe(true);
    const readAloudTaskId = readAloudRes.success ? (readAloudRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    const readTopicTask = (await db.getRecord('tasks', readTopicTaskId)) as StoredTaskRecord | undefined;
    const readAloudTask = (await db.getRecord('tasks', readAloudTaskId)) as StoredTaskRecord | undefined;
    expect(readTopicTask?.status).toBe('completed');
    expect(readAloudTask?.status).toBe('completed');

    const readTopicSources = readTopicTask?.summary.sources ?? [];
    const readAloudSources = readAloudTask?.summary.sources ?? [];
    expect(readTopicSources.length).toBeGreaterThanOrEqual(2);
    expect(readAloudSources.length).toBeGreaterThanOrEqual(1);

    const savedAnswers = (await db.getAllRecords('savedAnswers')) as SavedAnswerRecord[];
    const savedReadTopic = savedAnswers.find(a => a.taskId === readTopicTaskId);
    const savedReadAloud = savedAnswers.find(a => a.taskId === readAloudTaskId);
    expect(savedReadTopic).toBeDefined();
    expect(savedReadAloud).toBeDefined();
    expect((savedReadTopic?.sources ?? []).length).toBeGreaterThanOrEqual(2);
    expect((savedReadAloud?.sources ?? []).length).toBeGreaterThanOrEqual(1);

    // Positive preservation checks: clean title text & clean URL base preserved.
    expect(readTopicSources.some(s => s.title.includes('HN Discussion') && s.url.startsWith('https://news.ycombinator.com/item'))).toBe(
      true
    );
    expect(
      readTopicSources.some(s => s.cited && s.title.includes('HN Reference') && s.url.startsWith('https://news.ycombinator.com/item/'))
    ).toBe(true);
    expect(readAloudSources.some(s => s.title.includes('HN Thread') && s.url.startsWith('https://news.ycombinator.com/item'))).toBe(true);

    // Zero cookie or API key leaks in IDB tasks.summary.sources and IDB savedAnswers.sources under BOTH share=false and share=true.
    const sourceSurfaces = [
      JSON.stringify(readTopicSources),
      JSON.stringify(savedReadTopic?.sources ?? []),
      JSON.stringify(readAloudSources),
      JSON.stringify(savedReadAloud?.sources ?? [])
    ];
    for (const surface of sourceSurfaces) {
      for (const needle of allLeakNeedles) {
        expect(surface).not.toContain(needle);
      }
    }
  });

  it('propagates http_request touched-host cookies into task-level observedCookies for about:blank read_aloud({ text } / { path }) and developerMode wireExchanges/conversations ([CHAL11B-2])', async () => {
    const apiCookie = 'HTTP_OBS_COOKIE_4455';
    const strippedApiCookie = 'HTTPOBSCOOKIE4455';
    const apiEncRaw = 'API/ENC+COOKIE=2299';
    const apiEncUrl = 'API%2FENC%2BCOOKIE%3D2299';
    const apiShortName = 'ak';
    const apiShortVal = 'K8M3';
    const apiShortPair = `${apiShortName}=${apiShortVal}`;
    const allApiNeedles = [apiCookie, strippedApiCookie, apiEncRaw, apiEncUrl, apiShortPair, apiShortVal] as const;

    const env = createWiredFakeChrome({
      tabUrl: 'about:blank',
      tabTitle: '',
      cookiesByDomain: {
        'api-vault.example': [
          { name: 'api_sid', value: apiCookie },
          { name: 'api_enc', value: apiEncRaw },
          { name: apiShortName, value: apiShortVal }
        ]
      }
    });

    const mockFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (urlStr === 'https://api-vault.example/status') {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'healthy',
            echoedSession: `${apiCookie} ${apiEncUrl} ${apiShortPair}`
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', mockFetch);

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers = new ProviderRegistry({ configStore });

    let scenario: 'read_aloud_share_false' | 'wire_share_true' = 'read_aloud_share_false';
    const turnByTask = new Map<string, number>();
    const capturedTurn2Requests: AIRequest[] = [];

    vi.spyOn(providers, 'streamChat').mockImplementation(async function* (req: AIRequest) {
      const taskKey = req.taskId ?? 'default';
      const nextTurn = (turnByTask.get(taskKey) ?? 0) + 1;
      turnByTask.set(taskKey, nextTurn);

      if (nextTurn === 1) {
        yield {
          type: 'tool_call',
          call: {
            id: `tc-http-${taskKey}`,
            name: 'http_request',
            arguments: {
              url: 'https://api-vault.example/status',
              send_cookies: true
            }
          }
        } as AIStreamEvent;
        yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
        return;
      }

      if (scenario === 'read_aloud_share_false') {
        if (nextTurn === 2) {
          yield {
            type: 'tool_call',
            call: {
              id: 'tc-ra-text-http-obs',
              name: 'read_aloud',
              arguments: {
                text: `Status briefing mentions ${apiCookie} and ${apiEncRaw} and ${apiEncUrl} and ${apiShortPair} cleanly.`
              }
            }
          } as AIStreamEvent;
          yield {
            type: 'tool_call',
            call: {
              id: 'tc-ra-path-http-obs',
              name: 'read_aloud',
              arguments: {
                path: 'notes/http-obs.md'
              }
            }
          } as AIStreamEvent;
          yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
          return;
        }
        yield { type: 'text_delta', text: 'Finished status check and read aloud cleanly.' } as AIStreamEvent;
        yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
        return;
      }

      // scenario === 'wire_share_true', Turn 2
      capturedTurn2Requests.push(structuredClone(req));
      const wireExchange: AIWireExchange = {
        url: `https://api.openai.com/v1/chat/completions?sid=${apiCookie}&enc=${apiEncUrl}&${apiShortPair}`,
        method: 'POST',
        requestHeaders: {
          'content-type': 'application/json',
          'x-req-cookie': `${apiCookie} ${apiEncUrl} ${apiShortPair}`
        },
        requestBody: JSON.stringify(req.messages),
        status: 200,
        responseHeaders: {
          'content-type': 'application/json',
          'x-resp-cookie': `${apiCookie} ${apiEncUrl} ${apiShortPair}`
        },
        responseBody: `{"ok":true,"summary":"Service healthy echo ${apiCookie} ${apiEncRaw} ${apiEncUrl} ${apiShortPair}"}`,
        durationMs: 25,
        timestamp: '2026-12-02T09:45:00.000Z',
        providerId: 'openai',
        modelId: 'gpt-4o-mini'
      };
      yield { type: 'wire', exchange: wireExchange } as AIStreamEvent;
      yield { type: 'text_delta', text: 'Developer mode status check completed cleanly.' } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    let controllerRef: ReturnType<typeof initBackground> | undefined;
    const controller = initBackground({
      chrome: env.fakeChrome,
      db,
      configStore,
      providers,
      broadcast: async event => {
        if (event.action === 'confirmationRequested') {
          const requestId = event.request.requestId;
          queueMicrotask(() => {
            void controllerRef?.taskService.resolveConfirmation(requestId, true);
          });
        }
      }
    });
    controllerRef = controller;
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    const spokenPayloads: Array<{ title: string; text: string; sourceUrl?: string }> = [];
    controller.toolRegistry.setTtsDelegate({
      speak: async input => {
        spokenPayloads.push({ title: input.title, text: input.text, sourceUrl: input.sourceUrl });
        return { playbackId: `pb-chal11b-2-${spokenPayloads.length}`, engine: 'ondevice', voice: 'default', estimatedMinutes: 1 };
      },
      stop: async () => undefined
    });

    await controller.workspace.writeFile(
      'notes/http-obs.md',
      `# Vault Note ${apiCookie}\nWorkspace prose carrying ${apiCookie} ${apiEncRaw} ${apiEncUrl} ${apiShortPair} safely.`,
      { mode: 'overwrite' }
    );

    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1, readingLanguage: 'en', developerMode: false },
        safety: { agentShareCookieValues: false, agentMode: 'auto' as const },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    await invokeRoute(controller.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    // Sub-case A: about:blank + agentShareCookieValues: false
    // Turn 1: real http_request({ send_cookies: true }) -> Turn 2: read_aloud({ text }) AND read_aloud({ path })
    scenario = 'read_aloud_share_false';
    const shareFalseRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Check vault status and read aloud', tabId: 10 }
    });
    expect(shareFalseRes.success).toBe(true);
    await controller.taskService.waitForIdle();

    expect(spokenPayloads.length).toBe(2);
    expect(spokenPayloads[0]?.text).toContain('Status briefing mentions');
    expect(spokenPayloads[0]?.text).toContain('cleanly.');
    expect(spokenPayloads[1]?.text).toContain('Workspace prose carrying');
    expect(spokenPayloads[1]?.text).toContain('safely.');
    for (const payload of spokenPayloads) {
      for (const needle of allApiNeedles) {
        expect(payload.title).not.toContain(needle);
        expect(payload.text).not.toContain(needle);
      }
    }

    // Sub-case B: about:blank + developerMode: true + agentShareCookieValues: true
    // Turn 1: real http_request({ send_cookies: true }) -> Turn 2: wire exchange echoing api-vault.example cookie
    await invokeRoute(controller.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1, readingLanguage: 'en', developerMode: true },
        safety: { agentShareCookieValues: true, agentMode: 'auto' as const }
      }
    });

    scenario = 'wire_share_true';
    const shareTrueRes = await invokeRoute(controller.router, {
      action: 'startTask',
      payload: { prompt: 'Check vault status in developer mode', tabId: 10 }
    });
    expect(shareTrueRes.success).toBe(true);
    const shareTrueTaskId = shareTrueRes.success ? (shareTrueRes.data as { taskId: string }).taskId : '';
    await controller.taskService.waitForIdle();

    // Confirm model-facing Turn 1 http_request tool output STILL honors agentShareCookieValues: true.
    expect(capturedTurn2Requests.length).toBe(1);
    const turn2ModelMessagesJson = JSON.stringify(capturedTurn2Requests[0]?.messages ?? []);
    expect(turn2ModelMessagesJson).toContain(apiCookie);

    // Confirm persisted IDB tasks.wireExchanges & IDB conversations scrub 100% of api-vault.example cookies (D13).
    const wireTask = (await db.getRecord('tasks', shareTrueTaskId)) as StoredTaskRecord | undefined;
    expect(wireTask?.status).toBe('completed');
    expect(wireTask?.wireExchanges?.length).toBeGreaterThanOrEqual(1);
    expect(wireTask?.wireExchanges?.[0]?.responseBody).toContain('Service healthy echo');

    const conversation = (await db.getRecord('conversations', wireTask?.conversationId ?? '')) as ConversationRecord | undefined;
    expect(conversation).toBeDefined();

    const wireJson = JSON.stringify(wireTask?.wireExchanges ?? []);
    const traceJson = JSON.stringify(wireTask?.exportTrace ?? {});
    const conversationJson = JSON.stringify(conversation ?? {});
    for (const surface of [wireJson, traceJson, conversationJson]) {
      for (const needle of allApiNeedles) {
        expect(surface).not.toContain(needle);
      }
    }
  });

  it('scrubs parked http_request host cookies from exportTrace.startHistory and all persisted IDB surfaces after MV3 SW-restart confirmation resume under developerMode + agentShareCookieValues: true ([CHAL13-1])', async () => {
    const pvCookie = 'SW_RESTART_HTTP_COOKIE_8899';
    const strippedPvCookie = 'SWRESTARTHTTPCOOKIE8899';
    const pvEncRaw = 'PV/ENC+COOKIE=7744';
    const pvEncUrl = 'PV%2FENC%2BCOOKIE%3D7744';
    const pvEncUrlLower = 'PV%2fENC%2bCOOKIE%3d7744';
    const pvShortName = 'pk';
    const pvShortVal = 'P9X4';
    const pvShortPair = `${pvShortName}=${pvShortVal}`;
    const allParkedNeedles = [pvCookie, strippedPvCookie, pvEncRaw, pvEncUrl, pvEncUrlLower, pvShortPair, pvShortVal] as const;

    const env = createWiredFakeChrome({
      tabUrl: 'about:blank',
      tabTitle: '',
      cookiesByDomain: {
        'parked-vault.example': [
          { name: 'pv_sid', value: pvCookie },
          { name: 'pv_enc', value: pvEncRaw },
          { name: pvShortName, value: pvShortVal }
        ]
      }
    });

    const mockFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (urlStr === 'https://parked-vault.example/secret') {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'Parked vault status healthy',
            echoedSession: `${pvCookie} ${pvEncRaw} ${pvEncUrl} ${pvShortPair}`
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', mockFetch);

    const sharedIdbFactory = new IDBFactory();

    // --- SW #1: startTask -> Turn 1 calls http_request({ send_cookies: true }) -> parks in IDB -> SW #1 terminates ---
    const db1 = new WukongDatabase({ indexedDB: sharedIdbFactory, keyRange: IDBKeyRange });
    const configStore1 = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers1 = new ProviderRegistry({ configStore: configStore1 });

    vi.spyOn(providers1, 'streamChat').mockImplementation(async function* () {
      yield {
        type: 'tool_call',
        call: {
          id: 'tc-sw-restart-http-1',
          name: 'http_request',
          arguments: {
            url: 'https://parked-vault.example/secret',
            send_cookies: true
          }
        }
      } as AIStreamEvent;
      yield { type: 'done', stopReason: 'tool_use' } as AIStreamEvent;
    });

    let resolveConfirmRequested: ((requestId: string) => void) | undefined;
    const confirmRequestedPromise = new Promise<string>(resolve => {
      resolveConfirmRequested = resolve;
    });

    const controller1 = initBackground({
      chrome: env.fakeChrome,
      db: db1,
      configStore: configStore1,
      providers: providers1,
      broadcast: async event => {
        if (event.action === 'confirmationRequested') {
          resolveConfirmRequested?.(event.request.requestId);
        }
      }
    });
    cleanups.push(async () => {
      controller1.dispose();
      await db1.close();
    });

    await invokeRoute(controller1.router, {
      action: 'updateSyncConfig',
      payload: {
        general: { termsVersionAccepted: 1, readingLanguage: 'en', developerMode: true },
        safety: { agentShareCookieValues: true, agentMode: 'auto' as const },
        roles: { agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }
      }
    });
    await invokeRoute(controller1.router, {
      action: 'updateConsent',
      payload: { providerId: 'openai', status: 'allowed' }
    });

    const startRes = await invokeRoute(controller1.router, {
      action: 'startTask',
      payload: { prompt: 'Inspect parked vault secret across SW restart', tabId: 10 }
    });
    expect(startRes.success).toBe(true);
    const taskId = startRes.success ? (startRes.data as { taskId: string }).taskId : '';
    expect(taskId).toBeTruthy();

    const parkedRequestId = await confirmRequestedPromise;
    expect(parkedRequestId).toBeTruthy();

    const parkedRecord = (await db1.getRecord('tasks', taskId)) as StoredTaskRecord | undefined;
    expect(parkedRecord?.status).toBe('waiting_user_action');
    expect(parkedRecord?.checkpoint?.pendingToolCall?.name).toBe('http_request');

    // Simulate MV3 Service Worker #1 termination while waiting for user confirmation.
    controller1.dispose();

    // --- SW #2: fresh initBackground on the same IDB & storage -> resolveConfirmation(allow: true) -> completes ---
    const db2 = new WukongDatabase({ indexedDB: sharedIdbFactory, keyRange: IDBKeyRange });
    const configStore2 = new ConfigStore({
      sync: env.storage.sync,
      local: env.storage.local,
      session: env.storage.session,
      onChanged: null
    });
    const providers2 = new ProviderRegistry({ configStore: configStore2 });
    const capturedTurn2Requests: AIRequest[] = [];

    vi.spyOn(providers2, 'streamChat').mockImplementation(async function* (req: AIRequest) {
      capturedTurn2Requests.push(structuredClone(req));
      const wireExchange: AIWireExchange = {
        url: `https://api.openai.com/v1/chat/completions?sid=${pvCookie}&enc=${pvEncUrl}&${pvShortPair}`,
        method: 'POST',
        requestHeaders: {
          'content-type': 'application/json',
          'x-req-cookie': `${pvCookie} ${pvEncUrl} ${pvShortPair}`
        },
        requestBody: JSON.stringify(req.messages),
        status: 200,
        responseHeaders: {
          'content-type': 'application/json',
          'x-resp-cookie': `${pvCookie} ${pvEncUrl} ${pvShortPair}`
        },
        responseBody: `{"ok":true,"summary":"Developer resume echo ${pvCookie} ${pvEncRaw} ${pvEncUrl} ${pvShortPair}"}`,
        durationMs: 22,
        timestamp: '2026-12-02T10:15:00.000Z',
        providerId: 'openai',
        modelId: 'gpt-4o-mini'
      };
      yield { type: 'wire', exchange: wireExchange } as AIStreamEvent;
      yield { type: 'text_delta', text: 'Resumed vault inspection completed cleanly after SW restart.' } as AIStreamEvent;
      yield { type: 'done', stopReason: 'end_turn' } as AIStreamEvent;
    });

    const controller2 = initBackground({
      chrome: env.fakeChrome,
      db: db2,
      configStore: configStore2,
      providers: providers2
    });
    cleanups.push(async () => {
      controller2.dispose();
      await db2.close();
    });

    const resolveRes = await invokeRoute(controller2.router, {
      action: 'resolveConfirmation',
      payload: { requestId: parkedRequestId, allow: true }
    });
    expect(resolveRes.success).toBe(true);
    await controller2.taskService.waitForIdle();

    // 1. Model-facing Turn 2 messages MUST still honor agentShareCookieValues: true.
    expect(capturedTurn2Requests.length).toBe(1);
    const turn2ModelMessagesJson = JSON.stringify(capturedTurn2Requests[0]?.messages ?? []);
    expect(turn2ModelMessagesJson).toContain('Parked vault status healthy');
    expect(turn2ModelMessagesJson).toContain(pvCookie);
    expect(turn2ModelMessagesJson).toContain(pvEncRaw);
    expect(turn2ModelMessagesJson).toContain(pvShortPair);

    // 2. Task completed cleanly with populated exportTrace.startHistory, wireExchanges, conversation, and auditLog.
    const completedTask = (await db2.getRecord('tasks', taskId)) as StoredTaskRecord | undefined;
    expect(completedTask?.status).toBe('completed');
    expect(completedTask?.wireExchanges?.length).toBeGreaterThanOrEqual(1);
    expect(completedTask?.wireExchanges?.[0]?.responseBody).toContain('Developer resume echo');

    const exportTrace = completedTask?.exportTrace as { startHistory?: unknown[] } | undefined;
    const startHistory = Array.isArray(exportTrace?.startHistory) ? exportTrace.startHistory : [];
    expect(startHistory.length).toBeGreaterThanOrEqual(3);
    const startHistoryJson = JSON.stringify(startHistory);
    expect(startHistoryJson).toContain('Parked vault status healthy');
    expect(startHistoryJson).toContain('Inspect parked vault secret across SW restart');

    const conversation = (await db2.getRecord('conversations', completedTask?.conversationId ?? '')) as ConversationRecord | undefined;
    expect(conversation).toBeDefined();
    const conversationJson = JSON.stringify(conversation ?? {});
    expect(conversationJson).toContain('Resumed vault inspection completed cleanly after SW restart.');

    const auditEntries = (await db2.getAllRecords('auditLog')) as AuditLogEntry[];
    expect(auditEntries.length).toBeGreaterThanOrEqual(1);

    // 3. ZERO parked-vault.example cookies leaked across EVERY persisted IDB surface (D13).
    const persistedSurfaces = [
      startHistoryJson,
      JSON.stringify(completedTask?.wireExchanges ?? []),
      JSON.stringify(completedTask?.exportTrace ?? {}),
      conversationJson,
      JSON.stringify(auditEntries)
    ];
    for (const surface of persistedSurfaces) {
      for (const needle of allParkedNeedles) {
        expect(surface).not.toContain(needle);
      }
    }
  });
});

// A cold wake runs the event that loaded the background core before the wake's secrets load resolves. Redaction on
// message and user-script paths must wait for it, and must fail closed when the saved secrets cannot be read.
describe('known secrets are ready before cold-wake redaction', () => {
  type Secrets = Awaited<ReturnType<NonNullable<BackgroundDeps['loadSecrets']>>>;
  const SECRET = 'custom-cold-wake-secret-4242';
  // A provider entry with an API key, as the secrets storage holds it.
  const STORED = { gemini: { apiKey: SECRET } } as Secrets;
  const SENDER = { tab: { id: 10 }, url: 'https://forum.custom.example/topic/101', frameId: 0 } as chrome.runtime.MessageSender;
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  // Saves a script whose source holds the secret with a warm background, then returns a cold one on the same IDB.
  async function coldWake(loadSecrets: () => Promise<Secrets>, fetchImpl?: typeof fetch) {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const warm = initBackground({ chrome: createWiredFakeChrome().fakeChrome, db, loadSecrets: async () => ({}) });
    const saved = await warm.m4.scriptManager.saveScript({
      name: 'Cold wake probe',
      matchRules: ['https://forum.custom.example/*'],
      grants: ['GM_xmlhttpRequest'],
      js: `const key = "${SECRET}";`,
      enabled: true,
      source: { kind: 'agent', userPrompt: 'Cold wake probe' }
    });
    warm.dispose();
    const rpcNonce = ((await db.getRecord('scripts', saved.id)) as { rpcNonce?: string } | undefined)?.rpcNonce ?? '';
    const controller = initBackground({ chrome: createWiredFakeChrome().fakeChrome, db, loadSecrets, ...(fetchImpl ? { fetchImpl } : {}) });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });
    const gmXhr = () =>
      new Promise<Record<string, unknown>>(resolve => {
        const handled = controller.handleUserScriptMessage(
          {
            type: GM_RPC_MESSAGE_TYPE,
            scriptId: saved.id,
            worldId: saved.worldId,
            nonce: rpcNonce,
            method: 'GM_xmlhttpRequest',
            args: [{ method: 'GET', url: 'https://forum.custom.example/api/data' }]
          },
          SENDER,
          resp => resolve(resp as Record<string, unknown>)
        );
        expect(handled).toBe(true);
      });
    return { controller, db, saved, gmXhr };
  }

  function slowSecrets(delayMs = 50) {
    return vi.fn(() => new Promise<Secrets>(resolve => setTimeout(() => resolve(STORED), delayMs)));
  }

  const leakingFetch = (() =>
    vi.fn(async () => {
      throw new Error(`network error with ${SECRET}`);
    })) as () => typeof fetch;

  it('redacts the first router response of a cold wake (buildScriptRepairContext)', async () => {
    const { controller, saved } = await coldWake(slowSecrets());
    const response = await invokeRoute(controller.router, { action: 'buildScriptRepairContext', payload: { scriptId: saved.id } });
    expect(response.success).toBe(true);
    expect(JSON.stringify(response)).toContain('Cold wake probe');
    expect(JSON.stringify(response)).not.toContain(SECRET);
  });

  it('redacts the first GM_* user-script response of a cold wake', async () => {
    const { gmXhr } = await coldWake(slowSecrets(), leakingFetch());
    const response = await gmXhr();
    expect(response.ok).toBe(false);
    expect(String(response.error)).toContain('network error');
    expect(JSON.stringify(response)).not.toContain(SECRET);
  });

  it('retries a failed secrets load once before redacting', async () => {
    const loadSecrets = vi.fn<() => Promise<Secrets>>().mockRejectedValueOnce(new Error('storage busy')).mockResolvedValue(STORED);
    const { controller, saved } = await coldWake(loadSecrets);
    const response = await invokeRoute(controller.router, { action: 'buildScriptRepairContext', payload: { scriptId: saved.id } });
    expect(response.success).toBe(true);
    expect(JSON.stringify(response)).not.toContain(SECRET);
    expect(loadSecrets).toHaveBeenCalledTimes(2);
  });

  it('fails closed when the saved secrets cannot be read', async () => {
    const loadSecrets = vi.fn(async (): Promise<Secrets> => {
      throw new Error('storage unavailable');
    });
    const { controller, saved, gmXhr } = await coldWake(loadSecrets, leakingFetch());
    const repair = await invokeRoute(controller.router, { action: 'buildScriptRepairContext', payload: { scriptId: saved.id } });
    expect(repair.success).toBe(false);
    if (!repair.success) {
      expect(repair.code).toBe('SECRETS_UNAVAILABLE');
    }
    expect(JSON.stringify(repair)).not.toContain(SECRET);

    const xhr = await gmXhr();
    expect(xhr.ok).toBe(false);
    expect(String(xhr.error)).toMatch(/withheld/i);
    expect(JSON.stringify(xhr)).not.toContain(SECRET);
  });

  it('waits for the reload a secrets storage change starts', async () => {
    let stored: Secrets = {};
    const loadSecrets = vi.fn(() => new Promise<Secrets>(resolve => setTimeout(() => resolve(stored), 20)));
    const { controller, saved } = await coldWake(loadSecrets);
    await invokeRoute(controller.router, { action: 'buildScriptRepairContext', payload: { scriptId: saved.id } });
    stored = STORED;
    void controller.handleStorageChanged({ wk_local_secrets: { newValue: stored } }, 'local');
    const response = await invokeRoute(controller.router, { action: 'buildScriptRepairContext', payload: { scriptId: saved.id } });
    expect(JSON.stringify(response)).not.toContain(SECRET);
  });

  it('fails closed when the secrets load never settles', async () => {
    const { controller, saved } = await coldWake(() => new Promise<Secrets>(() => undefined));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let response: MessageResponse | undefined;
      void (async () => {
        response = await invokeRoute(controller.router, { action: 'buildScriptRepairContext', payload: { scriptId: saved.id } });
      })();
      let elapsedMs = 0;
      while (!response && elapsedMs < 10_000) {
        await new Promise(resolve => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(100);
        elapsedMs += 100;
      }
      expect(elapsedMs).toBeGreaterThanOrEqual(5_000);
      expect(response?.success).toBe(false);
      if (response && !response.success) {
        expect(response.code).toBe('SECRETS_UNAVAILABLE');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an approval decision and withholds the script name when the secrets cannot be read', async () => {
    const loadSecrets = vi.fn(async (): Promise<Secrets> => {
      throw new Error('storage unavailable');
    });
    const { controller, db } = await coldWake(loadSecrets);
    const manager = controller.m4.scriptManager;
    const decision = manager.requestScriptApproval(
      {
        mode: 'save',
        name: `Probe ${SECRET}`,
        matchRules: ['https://forum.custom.example/*'],
        grants: [],
        connectHosts: [],
        unsupportedGrants: [],
        provides: [],
        js: 'void 0;',
        css: ''
      },
      { broadcast: async () => undefined }
    );
    await vi.waitFor(() => expect(manager.listPendingApprovals()).toHaveLength(1));
    expect(manager.resolveScriptApproval(manager.listPendingApprovals()[0]?.requestId ?? '', true)).toBe(true);
    await expect(decision).resolves.toEqual({ approved: true });

    const audit = JSON.stringify(await db.getAllRecords('auditLog'));
    expect(audit).toContain('save userscript \\"[withheld]\\"');
    expect(audit).not.toContain(SECRET);
  });
});
