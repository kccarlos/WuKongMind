// Unit regression suite for M7 Tier 4 product fixes (F-T4-1, F-T4-2, F-T4-3).

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BackgroundChromeLike, initBackground } from '@/background/background';
import { type ChromeUserScriptsManagerApiLike, ScriptManager } from '@/background/script-manager';
import type { TaskService } from '@/background/task-service';
import { type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import { registerAllM3Tools } from '@/background/tools';
import { registerM5VoiceExtensions } from '@/background/voice-bridge';
import type { WatchScheduler } from '@/background/watch-scheduler';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore, toPublicConfigSnapshot } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { TtsNeedsKeyError } from '@/services/voice/tts-service';
import { createProvidersSection } from '@/settings/sections/providers-section';
import type { SettingsContext } from '@/settings/types';
import { GM_LIFECYCLE_MESSAGE_TYPE } from '@/shared/scripts';
import type { BroadcastEvent, ExtensionConfig, PageContext, ProviderId } from '@/shared/types';
import { AIProviderError, PROVIDER_IDS } from '@/shared/types';
import type { ScriptApprovalRequest } from '@/shared/types/scripts';
import type { SiteInspectorDiscoveredTool, SiteInspectorSnapshot } from '@/shared/types/webmcp';
import { mountSiteInspectorView, mountToolTrialDialog } from '@/sidepanel/views/DeveloperViews';
import { mountScriptReviewSheet, type ScriptReviewDecision } from '@/sidepanel/views/ScriptReviewSheet';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function makeTestLimits() {
  return {
    browserAgentMaxSteps: 10,
    browserAgentTruncationLimit: 20_000,
    agentMaxTopicReads: 8,
    agentReadLimit: 20_000,
    forumContextLimit: 20_000,
    summaryBatchLimit: 10,
    agentMode: 'auto' as const,
    agentSaveScriptsWithoutAsking: true,
    agentShareCookieValues: false,
    agentPageToolsEnabled: true,
    developerMode: false
  };
}

function makeConfigStore(): ConfigStore {
  const storage = createFakeStorageHarness();
  return new ConfigStore({
    sync: storage.sync,
    local: storage.local,
    session: storage.session,
    onChanged: null
  });
}

function makeTestDb(prefix: string): WukongDatabase {
  return new WukongDatabase({
    dbName: `${prefix}_${Math.random().toString(36).slice(2)}`,
    indexedDB: new IDBFactory(),
    keyRange: IDBKeyRange
  });
}

function createFakeUserScriptsApi(): ChromeUserScriptsManagerApiLike {
  const registered = new Map<string, chrome.userScripts.RegisteredUserScript>();
  return {
    async getScripts(filter) {
      const all = Array.from(registered.values());
      if (!filter?.ids) {
        return all;
      }
      const set = new Set(filter.ids);
      return all.filter(s => set.has(s.id));
    },
    async register(scripts) {
      for (const s of scripts) {
        registered.set(s.id, { ...s });
      }
    },
    async update(scripts) {
      for (const s of scripts) {
        registered.set(s.id, { ...s });
      }
    },
    async unregister(filter) {
      if (!filter?.ids) {
        registered.clear();
        return;
      }
      for (const id of filter.ids) {
        registered.delete(id);
      }
    },
    async configureWorld() {
      // No-op in unit tests.
    },
    async execute() {
      return [];
    }
  };
}

function makeFakePcmAudioBase64(): string {
  // 240 bytes = 120 samples of silent 16-bit PCM mono at 24kHz.
  const bytes = new Uint8Array(240);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function makeGeminiTtsSuccessResponse(): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/L16;rate=24000',
                  data: makeFakePcmAudioBase64()
                }
              }
            ]
          },
          finishReason: 'STOP'
        }
      ]
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }
  );
}

const cleanupFns: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn) {
      await fn();
    }
  }
});

// ---------------------------------------------------------------------------
// F-T4-1: Google TTS Per-Provider AI Data Consent Gate
// ---------------------------------------------------------------------------

describe('F-T4-1: Google TTS per-provider consent gating (read_aloud / ttsDelegate.speak)', () => {
  async function setupVoiceTtsHarness(options: {
    ttsEngine: 'google' | 'automatic' | 'ondevice';
    preferredProvider?: 'aistudio' | 'vertex';
    geminiKey?: string;
    geminiBaseUrl?: string;
    vertexKey?: string;
    vertexBaseUrl?: string;
    initialConsent?: ExtensionConfig['consent']['providers'];
    fetchImpl?: typeof fetch;
  }) {
    const db = makeTestDb('m7_t4_tts');
    cleanupFns.push(async () => db.close());
    const configStore = makeConfigStore();
    cleanupFns.push(() => configStore.dispose());

    await configStore.updateGeneral({ termsVersionAccepted: 1 });
    await configStore.updateVoice({
      ttsEngine: options.ttsEngine,
      provider: options.preferredProvider ?? 'aistudio'
    });

    const secrets: ExtensionConfig['secrets'] = {};
    if (options.geminiKey) {
      secrets.gemini = {
        apiKey: options.geminiKey,
        ...(options.geminiBaseUrl ? { baseUrl: options.geminiBaseUrl } : {})
      };
    }
    if (options.vertexKey) {
      secrets.vertexai = {
        apiKey: options.vertexKey,
        ...(options.vertexBaseUrl ? { baseUrl: options.vertexBaseUrl } : {})
      };
    }
    await configStore.setAllSecrets(secrets);

    await configStore.setAllConsent({
      providers: options.initialConsent ? { ...options.initialConsent } : {},
      voice: {}
    });

    const workspace = new WorkspaceStore({ db });
    const providers = new ProviderRegistry({ configStore, fetchImpl: options.fetchImpl });
    const sites = createSiteRegistry({ fetchImpl: options.fetchImpl });
    const toolRegistry = new ToolRegistry();
    const watchScheduler = {
      addWatch: vi.fn(),
      removeWatch: vi.fn(),
      listWatched: vi.fn().mockResolvedValue([])
    } as unknown as WatchScheduler;
    registerAllM3Tools(toolRegistry, { watchScheduler });

    const taskService = {
      enqueueFromVoice: vi.fn().mockResolvedValue({ taskId: 'voice-task-1' }),
      getTask: vi.fn().mockResolvedValue(null),
      stopTask: vi.fn().mockResolvedValue(false)
    } as unknown as TaskService;

    const events: BroadcastEvent[] = [];
    const fetchSpy = vi.fn<typeof fetch>(options.fetchImpl ?? (async () => makeGeminiTtsSuccessResponse()));

    const pageContext: PageContext = {
      kind: 'forumThread',
      tabId: 1,
      url: 'https://forum.example.test/t/topic/1',
      host: 'forum.example.test',
      title: 'Topic 1',
      siteId: 'discourse'
    };

    const m5 = registerM5VoiceExtensions({
      db,
      configStore,
      workspace,
      providers,
      sites,
      toolRegistry,
      taskService,
      resolvePageContext: async () => pageContext,
      collectKnownCookies: async () => [],
      broadcast: async event => {
        events.push(event);
      },
      fetchImpl: fetchSpy
    });
    cleanupFns.push(() => m5.dispose());

    const config = await configStore.loadConfig();

    const makeExecCtx = (overrides?: { authorizeProvider?: ToolExecutionContext['authorizeProvider'] }): ToolExecutionContext => ({
      taskId: 'task-tts-1',
      stepNumber: 1,
      origin: 'typed',
      pageContext,
      config,
      limits: makeTestLimits(),
      signal: new AbortController().signal,
      budget: { topicReadsUsed: 0, maxTopicReads: 8 },
      supportsImageInput: false,
      db,
      configStore,
      workspace,
      providers,
      sites,
      tts: toolRegistry.getTtsDelegate(),
      askConfirmation: async () => true,
      authorizeProvider: overrides?.authorizeProvider ?? (async () => {}),
      recordAudit: async () => {},
      collectKnownSecrets: () => [],
      collectKnownCookies: async () => [],
      broadcast: async event => {
        events.push(event);
      }
    });

    return { configStore, toolRegistry, fetchSpy, events, makeExecCtx };
  }

  it('prompts undecided configured gemini provider via read_aloud, reloads consent on approval, and synthesizes via Gemini TTS', async () => {
    const fetchCalls: string[] = [];
    const { configStore, toolRegistry, makeExecCtx } = await setupVoiceTtsHarness({
      ttsEngine: 'google',
      preferredProvider: 'aistudio',
      geminiKey: 'gm-tts-key-1',
      geminiBaseUrl: 'http://127.0.0.1:41999/v1beta',
      initialConsent: {},
      fetchImpl: async input => {
        fetchCalls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        return makeGeminiTtsSuccessResponse();
      }
    });

    const authorizeCalls: Array<{ providerId: ProviderId; baseUrl?: string; reason?: string }> = [];
    const authorizeProvider = vi.fn(async (providerId: ProviderId, baseUrl?: string, reason?: string) => {
      authorizeCalls.push({ providerId, baseUrl, reason });
      await configStore.setProviderConsent(providerId, 'allowed');
    });

    const handler = toolRegistry.get('read_aloud');
    expect(handler).toBeDefined();
    const out = await handler?.execute({ text: 'Prompt caching keeps system prompts byte identical.' }, makeExecCtx({ authorizeProvider }));

    expect(out?.isError).not.toBe(true);
    expect(out?.content).toContain('Reading aloud:');
    expect(authorizeCalls).toHaveLength(1);
    expect(authorizeCalls[0]?.providerId).toBe('gemini');
    expect(authorizeCalls[0]?.baseUrl).toBe('http://127.0.0.1:41999/v1beta');
    expect(authorizeCalls[0]?.reason).toBe('Read aloud with Google voice');
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toContain('gemini-3.8-flash-tts:generateContent');
  });

  it('propagates consent decline cleanly under ttsEngine=google with zero HTTP calls and zero on-device fallback', async () => {
    const { toolRegistry, fetchSpy } = await setupVoiceTtsHarness({
      ttsEngine: 'google',
      geminiKey: 'gm-tts-key-2',
      geminiBaseUrl: 'http://127.0.0.1:41999/v1beta',
      initialConsent: {}
    });

    const authorizeProvider = vi.fn(async () => {
      throw new AIProviderError('Data sharing consent for Google Gemini was declined.', {
        code: 'CONSENT_DECLINED',
        providerId: 'gemini',
        retryable: false
      });
    });

    const tts = toolRegistry.getTtsDelegate();
    expect(tts).toBeDefined();
    await expect(
      tts?.speak({
        taskId: 'task-decline-google',
        title: 'Declined test',
        text: 'Hello world.',
        authorizeProvider
      })
    ).rejects.toMatchObject({ code: 'CONSENT_DECLINED' });

    expect(authorizeProvider).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never re-prompts a pre-existing declined tombstone (fails closed on google, falls back to ondevice on automatic)', async () => {
    const declinedConsent = {
      gemini: { status: 'declined' as const, timestamp: '2026-01-01T00:00:00.000Z' }
    };

    const googleHarness = await setupVoiceTtsHarness({
      ttsEngine: 'google',
      geminiKey: 'gm-tts-declined-1',
      initialConsent: declinedConsent
    });
    const authGoogle = vi.fn(async () => {});
    await expect(
      googleHarness.toolRegistry.getTtsDelegate()?.speak({
        taskId: 'task-tombstone-google',
        title: 'Tombstone google',
        text: 'Should fail closed without reprompt.',
        authorizeProvider: authGoogle
      })
    ).rejects.toBeInstanceOf(TtsNeedsKeyError);
    expect(authGoogle).not.toHaveBeenCalled();
    expect(googleHarness.fetchSpy).not.toHaveBeenCalled();

    const autoHarness = await setupVoiceTtsHarness({
      ttsEngine: 'automatic',
      geminiKey: 'gm-tts-declined-2',
      initialConsent: declinedConsent
    });
    const authAuto = vi.fn(async () => {});
    const autoResult = await autoHarness.toolRegistry.getTtsDelegate()?.speak({
      taskId: 'task-tombstone-auto',
      title: 'Tombstone auto',
      text: 'Should fall back to on-device without reprompt.',
      authorizeProvider: authAuto
    });
    expect(autoResult?.engine).toBe('ondevice');
    expect(authAuto).not.toHaveBeenCalled();
    expect(autoHarness.fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back cleanly to ondevice under ttsEngine=automatic when user declines consent, without nagging a second provider', async () => {
    const { configStore, toolRegistry, fetchSpy } = await setupVoiceTtsHarness({
      ttsEngine: 'automatic',
      preferredProvider: 'aistudio',
      geminiKey: 'gm-tts-auto-key',
      vertexKey: 'vx-tts-auto-key',
      initialConsent: {}
    });

    const promptedProviders: ProviderId[] = [];
    const authorizeProvider = vi.fn(async (providerId: ProviderId) => {
      promptedProviders.push(providerId);
      await configStore.setProviderConsent(providerId, 'declined');
      throw new AIProviderError('User declined consent.', {
        code: 'CONSENT_DECLINED',
        providerId,
        retryable: false
      });
    });

    const result = await toolRegistry.getTtsDelegate()?.speak({
      taskId: 'task-auto-decline',
      title: 'Auto decline',
      text: 'Fall back cleanly to ondevice.',
      authorizeProvider
    });

    expect(result?.engine).toBe('ondevice');
    expect(promptedProviders).toEqual(['gemini']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never swallows AbortError or unexpected non-consent errors under ttsEngine=automatic', async () => {
    const { toolRegistry, fetchSpy } = await setupVoiceTtsHarness({
      ttsEngine: 'automatic',
      geminiKey: 'gm-tts-abort-key',
      initialConsent: {}
    });

    const controller = new AbortController();
    const authorizeAbort = vi.fn(async () => {
      controller.abort();
      throw new DOMException('Aborted by user', 'AbortError');
    });

    await expect(
      toolRegistry.getTtsDelegate()?.speak({
        taskId: 'task-auto-abort',
        title: 'Abort test',
        text: 'Must rethrow abort.',
        signal: controller.signal,
        authorizeProvider: authorizeAbort
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    const authorizeUnexpected = vi.fn(async () => {
      throw new Error('Unexpected consent storage failure');
    });

    await expect(
      toolRegistry.getTtsDelegate()?.speak({
        taskId: 'task-auto-unexpected',
        title: 'Unexpected test',
        text: 'Must rethrow unexpected error.',
        authorizeProvider: authorizeUnexpected
      })
    ).rejects.toThrow('Unexpected consent storage failure');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not call authorizeProvider when no Gemini or Vertex key is configured, preserving TtsNeedsKeyError', async () => {
    const { toolRegistry, fetchSpy } = await setupVoiceTtsHarness({
      ttsEngine: 'google',
      initialConsent: {}
    });

    const authorizeProvider = vi.fn(async () => {});
    await expect(
      toolRegistry.getTtsDelegate()?.speak({
        taskId: 'task-no-key',
        title: 'No key test',
        text: 'Needs key.',
        authorizeProvider
      })
    ).rejects.toBeInstanceOf(TtsNeedsKeyError);

    expect(authorizeProvider).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('prompts vertexai first when preferredProvider is vertex and Vertex key is configured', async () => {
    const fetchCalls: string[] = [];
    const { configStore, toolRegistry } = await setupVoiceTtsHarness({
      ttsEngine: 'google',
      preferredProvider: 'vertex',
      geminiKey: 'gm-secondary-key',
      vertexKey: 'vx-primary-key',
      vertexBaseUrl: 'http://127.0.0.1:41999/v1/projects/p1/locations/us-central1',
      initialConsent: {},
      fetchImpl: async input => {
        fetchCalls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        return makeGeminiTtsSuccessResponse();
      }
    });

    const prompted: Array<{ providerId: ProviderId; baseUrl?: string }> = [];
    const authorizeProvider = vi.fn(async (providerId: ProviderId, baseUrl?: string) => {
      prompted.push({ providerId, baseUrl });
      await configStore.setProviderConsent(providerId, 'allowed');
    });

    const result = await toolRegistry.getTtsDelegate()?.speak({
      taskId: 'task-vertex-first',
      title: 'Vertex preferred',
      text: 'Use Vertex first.',
      authorizeProvider
    });

    expect(result?.engine).toBe('google');
    expect(prompted).toEqual([
      {
        providerId: 'vertexai',
        baseUrl: 'http://127.0.0.1:41999/v1/projects/p1/locations/us-central1'
      }
    ]);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toContain('/publishers/google/models/gemini-3.8-flash-tts:generateContent');
  });
});

// ---------------------------------------------------------------------------
// F-T4-2: Retire Stale Userscript Menu Commands Across Reloads & Navigations
// ---------------------------------------------------------------------------

describe('F-T4-2: Userscript menu command retirement across full reloads and navigations', () => {
  async function createManagerWithScript(name = 'Article Enhancer') {
    const db = makeTestDb('m7_t4_scripts');
    cleanupFns.push(async () => db.close());
    const configStore = makeConfigStore();
    cleanupFns.push(() => configStore.dispose());
    await configStore.updateGeneral({ termsVersionAccepted: 1 });
    await configStore.updateSafety({ browserScriptsEnabled: true });

    const broadcasts: BroadcastEvent[] = [];
    const userScripts = createFakeUserScriptsApi();
    const manager = new ScriptManager({
      db,
      configStore,
      chrome: {
        runtime: { id: 'ext-t4', getManifest: () => ({ version: '0.1.0' }) },
        userScripts
      },
      broadcast: async ev => {
        broadcasts.push(ev);
      }
    });

    const saved = await manager.saveScript({
      name,
      matchRules: ['https://example.test/*'],
      js: "GM_registerMenuCommand('Highlight Heading', () => {});",
      grants: ['GM_registerMenuCommand'],
      enabled: true
    });
    const stored = await db.getRecord('scripts', saved.id);
    if (!stored || typeof stored.rpcNonce !== 'string') {
      throw new Error('Expected stored script with rpcNonce');
    }

    const sendLifecycle = async (
      tabId: number,
      event: string,
      payload: Record<string, unknown>,
      overrideScript?: { id: string; worldId: string; rpcNonce: string }
    ): Promise<unknown> => {
      const target = overrideScript ?? {
        id: saved.id,
        worldId: saved.worldId,
        rpcNonce: stored.rpcNonce
      };
      return new Promise(resolve => {
        manager.handleUserScriptMessage(
          {
            type: GM_LIFECYCLE_MESSAGE_TYPE,
            scriptId: target.id,
            worldId: target.worldId,
            nonce: target.rpcNonce,
            event,
            payload
          },
          {
            id: 'ext-t4',
            frameId: 0,
            url: 'https://example.test/article',
            tab: { id: tabId, url: 'https://example.test/article' } as chrome.tabs.Tab
          },
          resolve
        );
      });
    };

    return { db, manager, broadcasts, saved, sendLifecycle };
  }

  it('prunes prior docToken menu command on reload menu_register and ignores late retired docToken registrations', async () => {
    const { manager, sendLifecycle } = await createManagerWithScript();

    await sendLifecycle(42, 'menu_register', {
      commandId: 'cmd-1-docA',
      title: 'Highlight Heading',
      docToken: 'docTokenA'
    });
    expect(manager.listMenuCommands(42)).toHaveLength(1);
    expect(manager.listMenuCommands(42)[0]?.docToken).toBe('docTokenA');

    // Full page reload creates fresh docTokenB and re-registers the same menu title.
    await sendLifecycle(42, 'menu_register', {
      commandId: 'cmd-1-docB',
      title: 'Highlight Heading',
      docToken: 'docTokenB'
    });

    const commandsAfterReload = manager.listMenuCommands(42);
    expect(commandsAfterReload).toHaveLength(1);
    expect(commandsAfterReload[0]?.commandId).toBe('cmd-1-docB');
    expect(commandsAfterReload[0]?.docToken).toBe('docTokenB');

    // Late message from retired docTokenA must be ignored.
    await sendLifecycle(42, 'menu_register', {
      commandId: 'cmd-2-docA-late',
      title: 'Stale Command',
      docToken: 'docTokenA'
    });
    expect(manager.listMenuCommands(42)).toHaveLength(1);
    expect(manager.listMenuCommands(42)[0]?.docToken).toBe('docTokenB');
  });

  it('retains multiple distinct menu commands registered under the same docToken', async () => {
    const { manager, sendLifecycle } = await createManagerWithScript();

    await sendLifecycle(77, 'menu_register', {
      commandId: 'cmd-1-docA',
      title: 'Cmd A',
      docToken: 'docTokenA'
    });
    await sendLifecycle(77, 'menu_register', {
      commandId: 'cmd-2-docA',
      title: 'Cmd B',
      docToken: 'docTokenA'
    });

    const cmds = manager.listMenuCommands(77);
    expect(cmds.map(c => c.title)).toEqual(['Cmd A', 'Cmd B']);
  });

  it('prunes stale menu commands on load event with a new docToken without affecting other scripts on the same tab', async () => {
    const { db, manager, broadcasts, sendLifecycle } = await createManagerWithScript('Script One');

    const savedTwo = await manager.saveScript({
      name: 'Script Two',
      matchRules: ['https://example.test/*'],
      js: "GM_registerMenuCommand('Other Script Cmd', () => {});",
      grants: ['GM_registerMenuCommand'],
      enabled: true
    });
    const storedTwo = await db.getRecord('scripts', savedTwo.id);
    if (!storedTwo || typeof storedTwo.rpcNonce !== 'string') {
      throw new Error('Expected second stored script with rpcNonce');
    }

    await sendLifecycle(99, 'menu_register', {
      commandId: 'cmd-s1-docA',
      title: 'Script One Cmd',
      docToken: 's1-docA'
    });
    await sendLifecycle(
      99,
      'menu_register',
      {
        commandId: 'cmd-s2-docX',
        title: 'Other Script Cmd',
        docToken: 's2-docX'
      },
      { id: savedTwo.id, worldId: savedTwo.worldId, rpcNonce: storedTwo.rpcNonce }
    );
    expect(manager.listMenuCommands(99)).toHaveLength(2);

    const broadcastsBefore = broadcasts.length;
    // Script One reloads with new docTokenB and does not register any command on the new URL.
    await sendLifecycle(99, 'load', { loadId: 'load-2', docToken: 's1-docB' });

    const remaining = manager.listMenuCommands(99);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.scriptId).toBe(savedTwo.id);
    expect(remaining[0]?.title).toBe('Other Script Cmd');
    expect(broadcasts.slice(broadcastsBefore).some(ev => ev.action === 'userScriptsUpdated')).toBe(true);
  });

  it('background tabs.onUpdated retires tab menu commands strictly on status=loading and never on status=complete', async () => {
    const storage = createFakeStorageHarness();
    const db = makeTestDb('m7_t4_bg');
    cleanupFns.push(async () => db.close());

    const configStore = new ConfigStore({
      sync: storage.sync,
      local: storage.local,
      session: storage.session,
      onChanged: null
    });
    cleanupFns.push(() => configStore.dispose());
    await configStore.updateGeneral({ termsVersionAccepted: 1 });
    await configStore.updateSafety({ browserScriptsEnabled: true });

    let tabsUpdatedListener: ((tabId: number, changeInfo: { status?: string; url?: string }) => void) | undefined;
    const registeredScripts = new Map<string, chrome.userScripts.RegisteredUserScript>();
    const chromeMock: BackgroundChromeLike = {
      runtime: {
        id: 'ext-t4-bg',
        getManifest: () => ({ version: '0.1.0' }),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        onUserScriptMessage: { addListener: () => {} },
        sendMessage: async () => ({ ok: true })
      },
      storage: {
        sync: storage.sync,
        local: storage.local,
        session: storage.session,
        onChanged: { addListener: () => {} }
      },
      tabs: {
        onRemoved: { addListener: () => {} },
        onUpdated: {
          addListener: cb => {
            tabsUpdatedListener = cb;
          }
        }
      },
      userScripts: {
        async getScripts() {
          return Array.from(registeredScripts.values());
        },
        async register(scripts) {
          for (const s of scripts) {
            registeredScripts.set(s.id, { ...s });
          }
        },
        async update(scripts) {
          for (const s of scripts) {
            registeredScripts.set(s.id, { ...s });
          }
        },
        async unregister(filter) {
          if (!filter?.ids) {
            registeredScripts.clear();
            return;
          }
          for (const id of filter.ids) {
            registeredScripts.delete(id);
          }
        },
        async configureWorld() {},
        async execute() {
          return [{ frameId: 0, result: true }];
        }
      }
    };

    const bg = initBackground({ chrome: chromeMock, db });
    cleanupFns.push(() => bg.dispose());

    // Listened to only while a menu command exists (a tab listener wakes the worker on every page load).
    expect(tabsUpdatedListener).toBeUndefined();

    const saved = await bg.m4.scriptManager.saveScript({
      name: 'Nav Menu Script',
      matchRules: ['https://example.test/*'],
      js: "GM_registerMenuCommand('Open Panel', () => {});",
      grants: ['GM_registerMenuCommand'],
      enabled: true
    });
    const stored = await db.getRecord('scripts', saved.id);
    if (!stored || typeof stored.rpcNonce !== 'string') {
      throw new Error('Expected stored script with rpcNonce');
    }

    await new Promise(resolve => {
      bg.m4.scriptManager.handleUserScriptMessage(
        {
          type: GM_LIFECYCLE_MESSAGE_TYPE,
          scriptId: saved.id,
          worldId: saved.worldId,
          nonce: stored.rpcNonce,
          event: 'menu_register',
          payload: { commandId: 'cmd-nav-1', title: 'Open Panel', docToken: 'nav-doc-1' }
        },
        {
          id: 'ext-t4-bg',
          frameId: 0,
          url: 'https://example.test/page',
          tab: { id: 55, url: 'https://example.test/page' } as chrome.tabs.Tab
        },
        resolve
      );
    });
    expect(bg.m4.scriptManager.listMenuCommands(55)).toHaveLength(1);
    expect(tabsUpdatedListener).toBeDefined();

    // status === 'complete' MUST NOT clear freshly registered commands.
    tabsUpdatedListener?.(55, { status: 'complete' });
    expect(bg.m4.scriptManager.listMenuCommands(55)).toHaveLength(1);

    // status === 'loading' MUST retire stale commands on tab 55 (e.g. navigating away to non-matching page).
    tabsUpdatedListener?.(55, { status: 'loading' });
    expect(bg.m4.scriptManager.listMenuCommands(55)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// F-T4-3: Modal ToolTrialDialog Inertness & Escape Layering over SiteInspectorView
// ---------------------------------------------------------------------------

describe('F-T4-3: Modal ToolTrialDialog inertness and Escape layering over SiteInspectorView', () => {
  const sampleTool: SiteInspectorDiscoveredTool = {
    prefixedName: 'site.list_posts',
    name: 'list_posts',
    source: 'site',
    trust: 'untrusted_page',
    ownerId: null,
    description: 'Lists recent posts.',
    annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false },
    schemaCoverage: 'checked',
    warnsBeforeTrial: true,
    trialSkeleton: { limit: 5 }
  };

  const sampleSnapshot: SiteInspectorSnapshot = {
    host: 'community.example.test',
    state: {
      host: 'community.example.test',
      slots: {},
      threadMatch: [],
      listMatch: [],
      log: []
    },
    discoveredTools: [sampleTool],
    nativeModelContextDetected: false,
    droppedToolsCount: 0,
    slots: [
      { slot: 'read_topic', status: 'learned', scriptName: 'Community Reader', repairFailures: 0, testUrls: [] },
      { slot: 'list_latest', status: 'untried', repairFailures: 0, testUrls: [] },
      { slot: 'search_forum', status: 'untried', repairFailures: 0, testUrls: [] }
    ],
    log: [],
    siteNotesPath: 'sites/community.example.test.md',
    hasSiteNotes: false
  };

  function setupDeveloperDom() {
    const win = new Window();
    cleanupFns.push(() => {
      win.close();
    });
    const doc = win.document as unknown as Document;

    const drawerEl = doc.createElement('aside');
    drawerEl.id = 'site-inspector-drawer';
    const dialogEl = doc.createElement('dialog') as HTMLDialogElement;
    dialogEl.id = 'tool-trial-dialog';

    // Ensure showModal/close behave cleanly in happy-dom while matching native dialog state & close event.
    dialogEl.showModal = () => {
      dialogEl.setAttribute('open', '');
    };
    dialogEl.close = () => {
      const wasOpen = dialogEl.hasAttribute('open');
      dialogEl.removeAttribute('open');
      if (wasOpen) {
        dialogEl.dispatchEvent(new (win.Event as unknown as typeof Event)('close'));
      }
    };

    doc.body.appendChild(drawerEl);
    doc.body.appendChild(dialogEl);

    const openChanges: boolean[] = [];
    const onInspectorClose = vi.fn();

    const trialDialog = mountToolTrialDialog(dialogEl, {
      onOpenChange: open => {
        openChanges.push(open);
        drawerEl.inert = open;
        if (open) {
          drawerEl.setAttribute('aria-hidden', 'true');
        } else {
          drawerEl.removeAttribute('aria-hidden');
        }
      },
      onRunTrial: async () => ({
        ok: true,
        host: 'community.example.test',
        tool: 'site.list_posts',
        durationMs: 12,
        resultBytes: 24,
        parsed: { posts: [] },
        audited: true
      })
    });
    cleanupFns.push(() => trialDialog.dispose());

    const inspectorView = mountSiteInspectorView(drawerEl, {
      onClose: onInspectorClose,
      onTrialTool: tool => trialDialog.open(tool),
      onForgetSite: vi.fn()
    });
    cleanupFns.push(() => inspectorView.dispose());

    return { win, doc, drawerEl, dialogEl, trialDialog, inspectorView, openChanges, onInspectorClose };
  }

  it('toggles inert and aria-hidden on #site-inspector-drawer idempotently across Close, Back, close(), native close event, and dispose()', () => {
    const { win, drawerEl, dialogEl, trialDialog, inspectorView, openChanges } = setupDeveloperDom();

    inspectorView.open(sampleSnapshot);
    expect(drawerEl.hidden).toBe(false);
    expect(drawerEl.inert).toBe(false);
    expect(drawerEl.getAttribute('aria-hidden')).toBeNull();

    // 1. Open dialog -> fires onOpenChange(true) once; re-opening while open does not duplicate.
    trialDialog.open(sampleTool);
    trialDialog.open(sampleTool);
    expect(openChanges).toEqual([true]);
    expect(drawerEl.inert).toBe(true);
    expect(drawerEl.getAttribute('aria-hidden')).toBe('true');

    // 2. Close via Close button -> fires onOpenChange(false) once (even with native 'close' event).
    const closeBtn = Array.from(dialogEl.querySelectorAll('button')).find(b => b.textContent === 'Close');
    expect(closeBtn).toBeDefined();
    closeBtn?.click();
    expect(openChanges).toEqual([true, false]);
    expect(drawerEl.inert).toBe(false);
    expect(drawerEl.getAttribute('aria-hidden')).toBeNull();

    // 3. Re-open and close via Back button.
    trialDialog.open(sampleTool);
    expect(openChanges).toEqual([true, false, true]);
    expect(drawerEl.inert).toBe(true);
    const backBtn = Array.from(dialogEl.querySelectorAll('button')).find(b => b.textContent === 'Back');
    expect(backBtn).toBeDefined();
    backBtn?.click();
    expect(openChanges).toEqual([true, false, true, false]);
    expect(drawerEl.inert).toBe(false);
    expect(drawerEl.getAttribute('aria-hidden')).toBeNull();

    // 4. Re-open and close via native <dialog> 'close' event (e.g. Escape dismissal by browser).
    trialDialog.open(sampleTool);
    expect(openChanges).toEqual([true, false, true, false, true]);
    dialogEl.removeAttribute('open');
    dialogEl.dispatchEvent(new (win.Event as unknown as typeof Event)('close'));
    expect(openChanges).toEqual([true, false, true, false, true, false]);
    expect(drawerEl.inert).toBe(false);
    expect(drawerEl.getAttribute('aria-hidden')).toBeNull();

    // 5. Re-open and close via close() method.
    trialDialog.open(sampleTool);
    trialDialog.close();
    trialDialog.close();
    expect(openChanges).toEqual([true, false, true, false, true, false, true, false]);
    expect(drawerEl.inert).toBe(false);

    // 6. Re-open and close via dispose().
    trialDialog.open(sampleTool);
    expect(drawerEl.inert).toBe(true);
    trialDialog.dispose();
    expect(openChanges).toEqual([true, false, true, false, true, false, true, false, true, false]);
    expect(drawerEl.inert).toBe(false);
    expect(drawerEl.getAttribute('aria-hidden')).toBeNull();
  });

  it('does not intercept Escape in SiteInspectorView while a modal dialog is open or drawer is inert/aria-hidden, and closes on Escape afterward', () => {
    const { win, doc, drawerEl, trialDialog, inspectorView, onInspectorClose } = setupDeveloperDom();

    inspectorView.open(sampleSnapshot);
    trialDialog.open(sampleTool);

    const dispatchEscape = () => {
      const ev = new (win.KeyboardEvent as unknown as typeof KeyboardEvent)('keydown', {
        key: 'Escape',
        cancelable: true
      });
      doc.dispatchEvent(ev);
      return ev;
    };

    // While toolTrialDialog is open (and drawer is inert + aria-hidden="true"):
    const evWhileOpen = dispatchEscape();
    expect(evWhileOpen.defaultPrevented).toBe(false);
    expect(inspectorView.isOpen()).toBe(true);
    expect(onInspectorClose).not.toHaveBeenCalled();

    // Even if another dialog[open] exists while drawer is not inert, Escape must NOT hijack it:
    trialDialog.close();
    const otherDialog = doc.createElement('dialog');
    otherDialog.setAttribute('open', '');
    doc.body.appendChild(otherDialog);

    const evWithOtherDialog = dispatchEscape();
    expect(evWithOtherDialog.defaultPrevented).toBe(false);
    expect(inspectorView.isOpen()).toBe(true);

    // Close the other dialog -> Escape now closes SiteInspectorView and calls preventDefault().
    otherDialog.removeAttribute('open');
    expect(drawerEl.inert).toBe(false);
    const evAfterClose = dispatchEscape();
    expect(evAfterClose.defaultPrevented).toBe(true);
    expect(inspectorView.isOpen()).toBe(false);
    expect(onInspectorClose).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// F-T4-4: Settings ProvidersSection Async Save Race Guard
// ---------------------------------------------------------------------------

describe('F-T4-4: Settings ProvidersSection markSavedFeedback race guard', () => {
  it('never wipes a newly typed API key for another provider when an earlier provider save completes asynchronously', async () => {
    const win = new Window();
    cleanupFns.push(() => {
      win.close();
    });
    const doc = win.document as unknown as Document;

    const configStore = makeConfigStore();
    cleanupFns.push(() => configStore.dispose());
    let publicConfig = toPublicConfigSnapshot(await configStore.loadConfig());

    const settingsCtx: SettingsContext = {
      doc,
      chromeApi: undefined,
      getConfig: () => publicConfig,
      setConfig: next => {
        publicConfig = next;
      },
      sendMessage: async () => ({ success: true, data: undefined as never }),
      reloadAll: async () => {},
      saveAllSettings: async () => true,
      openScriptReview: () => {},
      showUndoToast: () => {},
      announceStatus: () => {},
      announceAlert: () => {},
      notifyModelsDiscovered: () => {},
      getDiscoveredModels: () => [],
      notifyFavoritesChanged: () => {},
      onLocaleUpdatedLocally: () => {},
      getUsableProviders: () => PROVIDER_IDS,
      notifyProvidersChanged: () => {},
      openProvider: () => {}
    };

    const section = createProvidersSection(settingsCtx);
    doc.body.appendChild(section.element);
    section.hydrate(publicConfig);

    const providerSelect = section.element.querySelector('[data-testid="provider-select"]') as HTMLSelectElement;
    const apiKeyInput = section.element.querySelector('[data-testid="api-key-input"]') as HTMLInputElement;
    expect(providerSelect).toBeTruthy();
    expect(apiKeyInput).toBeTruthy();

    // User switches to Gemini and types Gemini key while an earlier OpenAI save finishes.
    providerSelect.value = 'gemini';
    providerSelect.dispatchEvent(new (win.Event as unknown as typeof Event)('change'));
    apiKeyInput.value = 'mock-gemini-tts-key';

    section.markSavedFeedback(true, undefined, {
      providerId: 'openai',
      apiKey: 'sk-openai-key',
      baseUrl: 'http://127.0.0.1:41000/v1'
    });

    // Gemini's freshly typed key MUST remain intact!
    expect(apiKeyInput.value).toBe('mock-gemini-tts-key');
    const geminiPlan = section.validateAndReadSecretEdit();
    expect(geminiPlan.valid).toBe(true);
    expect(geminiPlan.providerId).toBe('gemini');
    expect(geminiPlan.secretPatch?.apiKey).toBe('mock-gemini-tts-key');

    // When Gemini's own save completes with matching receipt, apiKeyInput IS cleared.
    section.markSavedFeedback(true, undefined, {
      providerId: 'gemini',
      apiKey: 'mock-gemini-tts-key'
    });
    expect(apiKeyInput.value).toBe('');
  });
});

// ---------------------------------------------------------------------------
// F-T4-5: ScriptReviewSheet Update Mode Button Semantics
// ---------------------------------------------------------------------------

describe('F-T4-5: ScriptReviewSheet showApproval update mode buttons', () => {
  it('renders Update primary button without Add-keep-off when mode is update and resolves approval cleanly', () => {
    const win = new Window();
    cleanupFns.push(() => {
      win.close();
    });
    const doc = win.document as unknown as Document;
    const dialogEl = doc.createElement('dialog') as HTMLDialogElement;
    dialogEl.showModal = () => dialogEl.setAttribute('open', '');
    dialogEl.close = () => dialogEl.removeAttribute('open');
    doc.body.appendChild(dialogEl);

    const decisions: ScriptReviewDecision[] = [];
    const sheet = mountScriptReviewSheet(dialogEl, {
      onDecision: decision => {
        decisions.push(decision);
      }
    });
    cleanupFns.push(() => sheet.dispose());

    const updateRequest: ScriptApprovalRequest = {
      requestId: 'req-upd-1',
      mode: 'update',
      scriptId: 'script-1',
      name: 'Article Reader Enhancer',
      matchRules: ['http://127.0.0.1:40000/article*'],
      grants: ['GM_addStyle'],
      connectHosts: [],
      unsupportedGrants: [],
      provides: [],
      warnings: [],
      js: 'console.log("v2");',
      css: ''
    };

    sheet.showApproval(updateRequest);

    const labels = Array.from(dialogEl.querySelectorAll('button')).map(b => b.textContent?.trim());
    expect(labels).toEqual(['Cancel', 'Update']);

    const updateBtn = Array.from(dialogEl.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Update');
    updateBtn?.click();
    expect(decisions).toEqual([{ kind: 'approval', requestId: 'req-upd-1', approved: true, turnOn: true }]);
  });
});
