// Unit regression suite for M7 Tier 1 product fixes (P1–P21).
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initBackground, NETWORK_HOOK_CONTENT_SCRIPT_ID } from '@/background/background';
import { registerM4Extensions } from '@/background/m4-wiring';
import { SPA_OBSERVER_CONTENT_SCRIPT_ID, ScriptManager } from '@/background/script-manager';
import { validateStrictLearnedEnvelope } from '@/background/site-learning';
import { ToolRegistry } from '@/background/tool-registry';
import { AgentHttpClient } from '@/background/tools/http-client';
import { createInPageToolGroup } from '@/background/tools/in-page-tools';
import { createOutsidePageToolGroup } from '@/background/tools/outside-page-tools';
import { PageToolClient } from '@/background/tools/page-tools';
import { createSpaObserver } from '@/content/spa-observer-core';
import { BuiltInAIAdapter } from '@/services/ai/builtin-ai';
import { resolveVertexBaseUrl } from '@/services/ai/gemini';
import { resolveRoleModel } from '@/services/ai/model-catalog';
import { listOpenAICompatModels } from '@/services/ai/openai-compat';
import { ForumRequestGovernor, isLoginRedirect } from '@/services/sites/governor';
import { createHackerNewsAdapter } from '@/services/sites/hackernews-api';
import { createRedditAdapter } from '@/services/sites/reddit-api';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore, toPublicConfigSnapshot } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import type { WorkspaceStore } from '@/services/storage/workspace-store';
import { mountSettingsScriptReviewSheet } from '@/settings/components/ScriptReviewSheet';
import { createAppearanceSection } from '@/settings/sections/appearance-section';
import { initSettings } from '@/settings/settings';
import { parseHackerNewsUrl, recognizeHackerNews } from '@/shared/sites/hackernews';
import { parseRedditUrl, recognizeReddit } from '@/shared/sites/reddit';
import { createEmptyPageFacts, formatAuthorToken } from '@/shared/sites/shapes';
import { getBuiltInToolDefinition } from '@/shared/tools/tool-definitions';
import type {
  AuditLogEntry,
  BroadcastEvent,
  ExtensionConfig,
  ResponseEnvelope,
  ScriptApprovalRequest,
  ScriptImportPreview,
  StoredTaskRecord
} from '@/shared/types';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  WEBMCP_SHIM_SCRIPT_FILE,
  PROVIDER_IDS
} from '@/shared/types';
import { mountListenRow } from '@/sidepanel/components/ListenRow';
import { mountScriptReviewSheet } from '@/sidepanel/views/ScriptReviewSheet';
import { VoiceController } from '@/sidepanel/voice-controller';
import { EXTENSION_PAGE_SENDER } from './_helpers/senders';

function makeDefaultConfig(): ExtensionConfig {
  return {
    general: structuredClone(DEFAULT_SYNC_GENERAL_CONFIG),
    roles: structuredClone(DEFAULT_SYNC_ROLES_CONFIG),
    safety: structuredClone(DEFAULT_SYNC_SAFETY_CONFIG),
    voice: structuredClone(DEFAULT_SYNC_VOICE_CONFIG),
    secrets: {},
    consent: structuredClone(DEFAULT_LOCAL_CONSENT_STATE),
    flags: structuredClone(DEFAULT_LOCAL_FLAGS_STATE)
  };
}

function makeTestLimits() {
  return {
    browserAgentMaxSteps: 30,
    browserAgentTruncationLimit: 20_000,
    agentMaxTopicReads: 10,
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

function makeMemoryStorageArea(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  return {
    store,
    get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
      if (!keys) {
        return { ...store };
      }
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (Object.hasOwn(store, k)) {
          out[k] = store[k];
        }
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        delete store[k];
      }
    }),
    clear: vi.fn(async () => {
      for (const k of Object.keys(store)) {
        delete store[k];
      }
    })
  };
}

async function invokeRouter(
  router: (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (res?: unknown) => void) => boolean | undefined,
  msg: Record<string, unknown>
): Promise<{ success: boolean; data?: unknown; error?: string }> {
  return await new Promise(resolve => {
    router(msg, EXTENSION_PAGE_SENDER, res => {
      resolve(res as { success: boolean; data?: unknown; error?: string });
    });
  });
}

describe('M7 Tier 1 Product Fixes (P1–P21)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
    vi.restoreAllMocks();
  });

  it('P1: http_request emits redacted kind:fetch audit entry on success and failure', async () => {
    const audits: AuditLogEntry[] = [];
    const fetchImpl: typeof fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { 'content-type': 'application/json' }
        })
      )
      .mockRejectedValueOnce(new Error('Network down with sk-secret-abc1234567890'));

    const group = createOutsidePageToolGroup({ httpClient: new AgentHttpClient({ fetchImpl }) });
    const httpHandler = group.handlers.find(h => h.name === 'http_request');
    expect(httpHandler).toBeDefined();

    const baseCtx = {
      taskId: 'task-p1',
      stepNumber: 1,
      origin: 'typed' as const,
      pageContext: {
        url: 'https://example.com/page',
        title: 'Page',
        host: 'example.com',
        kind: 'ordinaryPage' as const,
        isFollowing: false
      },
      config: makeDefaultConfig(),
      limits: makeTestLimits(),
      signal: new AbortController().signal,
      budget: { topicReadsUsed: 0, maxTopicReads: 10 },
      db: {} as WukongDatabase,
      configStore: {} as ConfigStore,
      workspace: {} as WorkspaceStore,
      providers: {} as never,
      sites: createSiteRegistry(),
      askConfirmation: vi.fn(async () => true),
      authorizeProvider: vi.fn(async () => undefined),
      recordAudit: vi.fn(async entry => {
        audits.push(entry);
      }),
      broadcast: vi.fn(async () => undefined),
      collectKnownSecrets: () => ['sk-secret-abc1234567890'],
      collectKnownCookies: async () => []
    };

    const okRes = await httpHandler?.execute(
      { url: 'https://api.example.com/data?api_key=sk-secret-abc1234567890', method: 'POST', body: '{"x":1}' },
      baseCtx
    );
    expect(okRes?.isError).not.toBe(true);

    await expect(
      httpHandler?.execute({ url: 'https://api.example.com/fail?token=sk-secret-abc1234567890', method: 'GET' }, baseCtx)
    ).rejects.toThrow();

    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ kind: 'fetch', tool: 'http_request', method: 'POST', status: 201, isError: false });
    expect(audits[0]?.url).toContain('/data');
    expect(audits[0]?.url).not.toContain('sk-secret-abc1234567890');
    expect(audits[1]).toMatchObject({ kind: 'fetch', tool: 'http_request', method: 'GET', isError: true });
    expect(audits[1]?.url).not.toContain('sk-secret-abc1234567890');
    expect(audits[1]?.resultSummary).not.toContain('sk-secret-abc1234567890');
  });

  it('P2 & P3: OpenAI custom baseUrl keeps custom models; Vertex custom baseUrl appends projects/locations', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [{ id: 'mock-vision-model' }, { id: 'gpt-4o-mini' }, { id: 'text-embedding-3-small' }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const defaultModels = await listOpenAICompatModels('openai', { apiKey: 'sk-test' }, { fetchImpl });
    expect(defaultModels.map(m => m.id)).toEqual(['gpt-4o-mini']);

    const customModels = await listOpenAICompatModels('openai', { apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:43210/v1' }, { fetchImpl });
    expect(customModels.map(m => m.id)).toEqual(['gpt-4o-mini', 'mock-vision-model']);

    // P3: Custom baseUrl with vertexProject appends /projects/<proj>/locations/<loc>
    expect(
      resolveVertexBaseUrl({
        baseUrl: 'http://127.0.0.1:43210/v1',
        vertexProject: 'mock-proj',
        vertexRegion: 'us-central1'
      })
    ).toBe('http://127.0.0.1:43210/v1/projects/mock-proj/locations/us-central1');

    // Default Vertex AI regional still resolves to Google regional host
    expect(resolveVertexBaseUrl({ vertexProject: 'my-proj', vertexRegion: 'us-central1' })).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1'
    );
  });

  it('P4: BuiltInAIAdapter probes Side Panel Summarizer availability and aliases builtin-summarizer', async () => {
    const sendMessage = vi.fn(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'builtinSummarizerAvailability') {
        return { availability: 'available' };
      }
      if (m.action === 'builtinSummarizeRequest') {
        return { ok: true, summary: 'Built-in summary text' };
      }
      return undefined;
    });

    const adapter = new BuiltInAIAdapter({ globals: {}, runtime: { sendMessage } });
    const status = await adapter.checkAvailability();
    expect(status).toEqual({ summarizer: 'available', languageModel: 'unavailable' });
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'builtinSummarizerAvailability' }));

    const cfg = makeDefaultConfig();
    cfg.roles.summary = { providerId: 'chromeBuiltin', modelId: 'builtin-summarizer' };
    const resolved = resolveRoleModel(cfg.roles, cfg.secrets, 'summary', { builtInStatus: status });
    expect(resolved.ready).toBe(true);

    const deltas: string[] = [];
    for await (const ev of adapter.streamChat({
      providerId: 'chromeBuiltin',
      modelId: 'builtin-summarizer',
      role: 'summary',
      systemPrompt: 'Summarize',
      messages: [{ role: 'user', content: 'Long thread body' }]
    })) {
      if (ev.type === 'text_delta') {
        deltas.push(ev.text);
      }
    }
    expect(deltas.join('')).toBe('Built-in summary text');
  });

  it('P6: ToolRegistry coerces safe non-negative integer IDs and array match rules, and site-learning coerces numeric IDs', async () => {
    const registry = new ToolRegistry();
    const seenArgs: Record<string, unknown>[] = [];
    const readTopicDef = getBuiltInToolDefinition('read_topic');
    const scriptSaveDef = getBuiltInToolDefinition('script_save');
    expect(readTopicDef).toBeDefined();
    expect(scriptSaveDef).toBeDefined();
    if (!readTopicDef || !scriptSaveDef) {
      throw new Error('Missing built-in definitions');
    }

    registry.registerGroup({
      id: 'forum',
      handlers: [
        {
          name: 'read_topic',
          group: 'forum',
          surface: 'text',
          definition: readTopicDef,
          async execute(args) {
            seenArgs.push(args);
            return { content: 'ok', summary: 'ok' };
          }
        }
      ]
    });
    registry.registerGroup({
      id: 'scripts',
      handlers: [
        {
          name: 'script_save',
          group: 'scripts',
          surface: 'text',
          definition: scriptSaveDef,
          async execute(args) {
            seenArgs.push(args);
            return { content: 'ok', summary: 'ok' };
          }
        }
      ]
    });

    const baseCtx = {
      taskId: 'task-p6',
      stepNumber: 1,
      origin: 'typed' as const,
      pageContext: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage' as const, isFollowing: false },
      config: makeDefaultConfig(),
      limits: makeTestLimits(),
      signal: new AbortController().signal,
      budget: { topicReadsUsed: 0, maxTopicReads: 10 },
      db: {} as WukongDatabase,
      configStore: {} as ConfigStore,
      workspace: {} as WorkspaceStore,
      providers: {} as never,
      sites: createSiteRegistry(),
      askConfirmation: async () => true,
      authorizeProvider: async () => undefined,
      recordAudit: async () => undefined,
      broadcast: async () => undefined,
      collectKnownSecrets: () => [],
      collectKnownCookies: async () => []
    };

    const okTopic = await registry.dispatch({ id: 'c1', name: 'read_topic', arguments: { topic_id: 101 } }, baseCtx);
    expect(okTopic.result.isError).toBe(false);
    expect(seenArgs[0]?.topic_id).toBe('101');

    // Negative and float IDs are still rejected
    const negTopic = await registry.dispatch({ id: 'c2', name: 'read_topic', arguments: { topic_id: -5 } }, baseCtx);
    expect(negTopic.result.isError).toBe(true);
    const floatTopic = await registry.dispatch({ id: 'c3', name: 'read_topic', arguments: { topic_id: 1.5 } }, baseCtx);
    expect(floatTopic.result.isError).toBe(true);

    // Array thread_match/list_match normalized cleanly
    const okScript = await registry.dispatch(
      {
        id: 'c4',
        name: 'script_save',
        arguments: {
          name: 'Reader',
          match_rules: ['https://example.com/*'],
          js: 'console.log(1)',
          thread_match: ['https://example.com/t/*'],
          list_match: ['https://example.com/list']
        }
      },
      baseCtx
    );
    expect(okScript.result.isError).toBe(false);
    expect(seenArgs[1]?.thread_match).toBe('https://example.com/t/*');

    // validateStrictLearnedEnvelope coerces integer shape.id and items[i].id while rejecting floats/negatives
    const validThread = validateStrictLearnedEnvelope(
      {
        shape: { id: 101, title: 'T', url: 'https://example.com/t/101', posts: [{ number: 1, author: 'a', body: 'b' }] }
      },
      'read_topic'
    );
    expect(validThread.ok).toBe(true);
    if (validThread.ok && validThread.forumShape.kind === 'thread') {
      expect(validThread.forumShape.thread.id).toBe('101');
    }

    const validList = validateStrictLearnedEnvelope(
      {
        shape: { items: [{ id: 102, title: 'T2', url: 'https://example.com/t/102' }] }
      },
      'list_latest'
    );
    expect(validList.ok).toBe(true);
    if (validList.ok && validList.forumShape.kind === 'list') {
      expect(validList.forumShape.list.items[0]?.id).toBe('102');
    }

    const badFloat = validateStrictLearnedEnvelope(
      {
        shape: { id: 1.5, title: 'T', url: 'https://example.com/t/1', posts: [{ number: 1, author: 'a', body: 'b' }] }
      },
      'read_topic'
    );
    expect(badFloat.ok).toBe(false);
  });

  it('P7: Explicit non-default ports preserved for HN/Reddit and Reddit shreddit login-html classifies as LOGIN_REQUIRED', async () => {
    const hnSite = recognizeHackerNews(new URL('http://news.ycombinator.com:45678/item?id=42001'), createEmptyPageFacts(''));
    expect(hnSite).toMatchObject({ siteId: 'hackernews', siteUrl: 'http://news.ycombinator.com:45678', topicId: '42001' });
    expect(parseHackerNewsUrl(new URL('http://news.ycombinator.com:45678/item?id=42001'))).toEqual({ kind: 'item', topicId: '42001' });

    const redditSite = recognizeReddit(
      new URL('https://www.reddit.com:45678/r/testing/comments/1abc2de/mock_post/'),
      createEmptyPageFacts('')
    );
    expect(redditSite).toMatchObject({ siteId: 'reddit', siteUrl: 'https://www.reddit.com:45678', topicId: '1abc2de' });
    // Default-port http://www.reddit.com remains rejected
    expect(parseRedditUrl(new URL('http://www.reddit.com/r/testing/comments/1abc2de/mock_post/'))).toBeNull();

    if (!hnSite || !redditSite) {
      throw new Error('Expected HN and Reddit sites to be recognized');
    }

    // HN adapter derives http://hn.algolia.com:45678/api/v1
    const hnUrls: string[] = [];
    const hnAdapter = createHackerNewsAdapter({
      governor: new ForumRequestGovernor({
        minIntervalMs: 0,
        fetchImpl: async input => {
          hnUrls.push(String(input));
          return new Response(JSON.stringify({ id: 42001, type: 'story', author: 'pg', title: 'Mock', children: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
      })
    });
    await hnAdapter.readTopic(hnSite, { topicId: '42001' });
    expect(hnUrls[0]).toBe('http://hn.algolia.com:45678/api/v1/items/42001');

    // Reddit shreddit login HTML returns LOGIN_REQUIRED
    const redditUrls: string[] = [];
    const redditAdapter = createRedditAdapter({
      governor: new ForumRequestGovernor({
        minIntervalMs: 0,
        fetchImpl: async input => {
          redditUrls.push(String(input));
          return new Response(
            '<!doctype html><html><body><form action="/login"><input type="password" name="password">Log in to Reddit</form></body></html>',
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
      })
    });
    await expect(redditAdapter.searchForum(redditSite, { query: 'mock' })).rejects.toMatchObject({
      code: 'LOGIN_REQUIRED',
      needsUserAction: true
    });
    expect(redditUrls[0]).toContain('https://www.reddit.com:45678/svc/shreddit/r/testing/search/');
  });

  it('P5, P8, P9, P18, P20: background registers network-hook only in Developer Mode, decodes Reddit topicId, refreshes live tab on startTask, forwards voiceContextLines, and invalidates syncCache', async () => {
    const syncArea = makeMemoryStorageArea({
      wk_sync_general: { termsVersionAccepted: 1, locale: 'en', theme: 'system', readingLanguage: 'auto', developerMode: false }
    });
    const localArea = makeMemoryStorageArea();
    const sessionArea = makeMemoryStorageArea();
    const registeredContentScripts: Array<{ id: string; js?: string[]; world?: string }> = [];
    let currentTabUrl = 'https://www.reddit.com/r/testing/comments/1abc2de/mock_post/';
    let storageChangedListener: ((changes: Record<string, unknown>, areaName: string) => void) | undefined;

    const fakeChrome = {
      runtime: {
        id: 'ext-p5',
        getManifest: () => ({ version: '0.1.0' }),
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
        onUserScriptMessage: { addListener: vi.fn() }
      },
      storage: {
        sync: syncArea,
        local: localArea,
        session: sessionArea,
        onChanged: {
          addListener: (fn: (changes: Record<string, unknown>, areaName: string) => void) => {
            storageChangedListener = fn;
          }
        }
      },
      tabs: {
        get: vi.fn(async (tabId: number) => ({ id: tabId, url: currentTabUrl, title: 'Live Tab', active: true })),
        query: vi.fn(async () => [{ id: 7, url: currentTabUrl, title: 'Live Tab', active: true }]),
        onRemoved: { addListener: vi.fn() }
      },
      scripting: {
        getRegisteredContentScripts: vi.fn(async ({ ids }: { ids?: string[] } = {}) =>
          ids ? registeredContentScripts.filter(s => ids.includes(s.id)) : registeredContentScripts
        ),
        registerContentScripts: vi.fn(async (scripts: Array<{ id: string; js?: string[]; world?: string }>) => {
          registeredContentScripts.push(...scripts);
        }),
        unregisterContentScripts: vi.fn(async ({ ids }: { ids?: string[] } = {}) => {
          if (!ids) return;
          for (let i = registeredContentScripts.length - 1; i >= 0; i -= 1) {
            if (ids.includes(registeredContentScripts[i]?.id ?? '')) {
              registeredContentScripts.splice(i, 1);
            }
          }
        })
      },
      alarms: { onAlarm: { addListener: vi.fn() }, create: vi.fn(), clear: vi.fn() },
      notifications: { onClicked: { addListener: vi.fn() } },
      permissions: { onAdded: { addListener: vi.fn() }, onRemoved: { addListener: vi.fn() } },
      sidePanel: { setPanelBehavior: vi.fn(async () => undefined) }
    };

    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const controller = initBackground({ chrome: fakeChrome as never, db });
    cleanups.push(async () => {
      controller.dispose();
      await db.close();
    });

    await controller.handleStartup();
    // P5: the MAIN-world network hook is registered only while Developer Mode is on (ordinary browsing pays nothing).
    expect(registeredContentScripts.some(s => s.id === NETWORK_HOOK_CONTENT_SCRIPT_ID)).toBe(false);

    const general = syncArea.store.wk_sync_general as Record<string, unknown>;
    syncArea.store.wk_sync_general = { ...general, developerMode: true };
    storageChangedListener?.({ wk_sync_general: { newValue: syncArea.store.wk_sync_general } }, 'sync');
    await vi.waitFor(() => {
      expect(registeredContentScripts.some(s => s.id === NETWORK_HOOK_CONTENT_SCRIPT_ID && s.world === 'MAIN')).toBe(true);
    });

    syncArea.store.wk_sync_general = { ...general, developerMode: false };
    storageChangedListener?.({ wk_sync_general: { newValue: syncArea.store.wk_sync_general } }, 'sync');
    await vi.waitFor(() => {
      expect(registeredContentScripts.some(s => s.id === NETWORK_HOOK_CONTENT_SCRIPT_ID)).toBe(false);
    });

    // P8: Reddit base36 topicId decoded to decimal number
    const ctxRes = await invokeRouter(controller.router, { action: 'getPageContext', payload: { tabId: 7 } });
    expect(ctxRes.success).toBe(true);
    expect((ctxRes.data as { topicId?: unknown }).topicId).toBe(Number.parseInt('1abc2de', 36));

    // P9 & P18: startTask refreshes live URL from tabs.get(7) and forwards voiceContextLines
    currentTabUrl = 'https://example.com/spa/thread-2';
    const startTaskSpy = vi.spyOn(controller.taskService, 'startTask').mockResolvedValue({
      id: 'task-p9',
      conversationId: 'c1',
      status: 'completed',
      prompt: 'hi',
      summary: { id: 'task-p9', prompt: 'hi', status: 'completed', startedAt: 0, stepsCount: 0, sources: [] },
      steps: [],
      createdAt: 0,
      updatedAt: 0
    } as unknown as StoredTaskRecord);

    await invokeRouter(controller.router, {
      action: 'startTask',
      payload: {
        prompt: 'What route is this?',
        tabId: 7,
        pageContext: { url: 'https://example.com/stale', title: 'Stale', host: 'example.com', kind: 'ordinaryPage', isFollowing: false },
        voiceContextLines: ['User (voice): hello', 'Assistant (voice): hi there']
      }
    });
    expect(startTaskSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        pageContext: expect.objectContaining({ url: 'https://example.com/spa/thread-2' }),
        voiceContextLines: ['User (voice): hello', 'Assistant (voice): hi there']
      })
    );

    // P20: External chrome.storage.sync.set invalidates configStore cache
    syncArea.store.wk_sync_roles = {
      agent: { providerId: 'openrouter', modelId: 'openai/gpt-4o-mini' },
      summary: { providerId: 'openrouter', modelId: 'openai/gpt-4o-mini' },
      scripts: null,
      favorites: [],
      customModels: {}
    };
    storageChangedListener?.({ wk_sync_roles: { newValue: syncArea.store.wk_sync_roles } }, 'sync');
    const cfgRes = await invokeRouter(controller.router, { action: 'getConfig' });
    expect((cfgRes.data as { roles: { agent: { providerId: string } } }).roles.agent.providerId).toBe('openrouter');
  });

  it('P11: screenshot temporarily activates inactive target tab and restores previously active tab in finally', async () => {
    const updateCalls: Array<[number, { active?: boolean }]> = [];
    const fakeChrome = {
      tabs: {
        get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 1, url: 'https://example.com/article', active: false })),
        query: vi.fn(async () => [{ id: 99, windowId: 1, active: true }]),
        update: vi.fn(async (tabId: number, props: { active?: boolean }) => {
          updateCalls.push([tabId, props]);
          return { id: tabId, active: true };
        }),
        captureVisibleTab: vi.fn(async () => 'data:image/jpeg;base64,AAAA')
      }
    };

    const group = createInPageToolGroup({ chrome: fakeChrome as never });
    const screenshotHandler = group.handlers.find(h => h.name === 'screenshot');
    if (!screenshotHandler) {
      throw new Error('Missing screenshot handler');
    }
    const res = await screenshotHandler.execute(
      { area: 'visible' },
      {
        taskId: 't1',
        stepNumber: 1,
        tabId: 12,
        origin: 'typed',
        supportsImageInput: true,
        pageContext: {
          url: 'https://example.com/article',
          title: 'Article',
          host: 'example.com',
          kind: 'ordinaryPage',
          isFollowing: false
        },
        config: makeDefaultConfig(),
        limits: makeTestLimits(),
        signal: new AbortController().signal,
        budget: { topicReadsUsed: 0, maxTopicReads: 10 },
        db: {} as WukongDatabase,
        configStore: {} as ConfigStore,
        workspace: {} as WorkspaceStore,
        providers: {} as never,
        sites: createSiteRegistry(),
        askConfirmation: async () => true,
        authorizeProvider: async () => undefined,
        recordAudit: async () => undefined,
        broadcast: async () => undefined,
        collectKnownSecrets: () => [],
        collectKnownCookies: async () => []
      }
    );

    expect(res.isError).not.toBe(true);
    expect(res.images?.[0]?.data).toBe('AAAA');
    expect(updateCalls).toEqual([
      [12, { active: true }],
      [99, { active: true }]
    ]);
  });

  it('P12: ListenRow remains visible on ended (replay-ready) and hides on stopped/error; VoiceController replays buffered Google TTS chunks', () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const host = doc.createElement('section');
    doc.body.appendChild(host);

    const resumed = vi.fn();
    const listenRow = mountListenRow(host, {
      onPause: vi.fn(),
      onResume: resumed,
      onStop: vi.fn(),
      onSpeedChange: vi.fn()
    });

    listenRow.handleTtsEvent({ type: 'ttsState', playbackId: 'tts_1', status: 'started', engine: 'google', title: 'Summary' });
    expect(host.hidden).toBe(false);
    listenRow.handleTtsEvent({ type: 'ttsState', playbackId: 'tts_1', status: 'ended', engine: 'google' });
    // Remains visible in replay-ready paused state
    expect(host.hidden).toBe(false);
    expect(listenRow.isVisible()).toBe(true);

    // Clicking Play replays
    const playBtn = host.querySelector<HTMLButtonElement>('.wk-listen-play-btn');
    playBtn?.click();
    expect(resumed).toHaveBeenCalledTimes(1);

    // Stopped hides it
    listenRow.handleTtsEvent({ type: 'ttsState', playbackId: 'tts_1', status: 'stopped', engine: 'google' });
    expect(host.hidden).toBe(true);

    // VoiceController retains Google PCM chunks for replay after ended
    const startedSources: Array<{ onended?: (() => void) | null }> = [];
    const fakeCtx = {
      currentTime: 0,
      sampleRate: 24_000,
      destination: {},
      resume: vi.fn(async () => undefined),
      suspend: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      createBuffer: vi.fn((_c: number, len: number, sr: number) => ({
        duration: len / sr,
        getChannelData: () => new Float32Array(len)
      })),
      createBufferSource: vi.fn(() => {
        const src = {
          buffer: null,
          playbackRate: { value: 1 },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn()
        };
        startedSources.push(src);
        return src;
      })
    };

    const events: Array<{ type: string; status?: string }> = [];
    const vc = new VoiceController({
      createAudioContext: () => fakeCtx as never,
      onEvent: ev => {
        if (ev.type === 'ttsState') {
          events.push({ type: ev.type, status: ev.status });
        }
      }
    });

    vc.handleRuntimeEvent({ action: 'ttsPlaybackStarted', playbackId: 'pb_replay', engine: 'google', title: 'Clip' });
    vc.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'pb_replay',
      chunk: { pcm16Base64: 'AAAAAA==', sampleRate: 24_000 }
    });
    vc.handleRuntimeEvent({ action: 'ttsPlaybackDone', playbackId: 'pb_replay' });
    // Simulate natural audio end
    startedSources[0]?.onended?.();
    expect(events.some(e => e.status === 'ended')).toBe(true);

    // Replay via resumeTtsPlayback re-enqueues retained audio
    vc.resumeTtsPlayback();
    expect(startedSources.length).toBe(2);
    expect(events.at(-1)?.status).toBe('playing');
    vc.dispose();
  });

  it('P13, P14, P15, P16, P17: ScriptManager reloads & injects WebMCP shim on verify, registers spa-observer, cleans up tabs, broadcasts importScriptUrl preview, and enforces loopback-only HTTP import', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: makeMemoryStorageArea(),
      local: makeMemoryStorageArea(),
      session: makeMemoryStorageArea(),
      onChanged: null
    });
    cleanups.push(async () => {
      configStore.dispose();
      await db.close();
    });

    const registeredContentScripts: Array<{ id: string }> = [];
    const executedCalls: Array<{ worldId?: string; js?: Array<{ file?: string; code?: string }> }> = [];
    let onUpdatedCb: ((tabId: number, info: { status?: string }) => void) | undefined;
    const reloadCalls: number[] = [];

    const fakeChrome = {
      tabs: {
        get: vi.fn(async (tabId: number) => ({ id: tabId, url: 'https://example.com/page', status: 'complete' })),
        query: vi.fn(async () => [{ id: 5, url: 'https://example.com/page' }]),
        reload: vi.fn(async (tabId: number) => {
          reloadCalls.push(tabId);
          setTimeout(() => onUpdatedCb?.(tabId, { status: 'complete' }), 5);
        }),
        onUpdated: {
          addListener: vi.fn((fn: (tabId: number, info: { status?: string }) => void) => {
            onUpdatedCb = fn;
          }),
          removeListener: vi.fn()
        },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() }
      },
      scripting: {
        getRegisteredContentScripts: vi.fn(async ({ ids }: { ids?: string[] } = {}) =>
          ids ? registeredContentScripts.filter(s => ids.includes(s.id)) : registeredContentScripts
        ),
        registerContentScripts: vi.fn(async (list: Array<{ id: string }>) => {
          registeredContentScripts.push(...list);
        }),
        unregisterContentScripts: vi.fn(async ({ ids }: { ids?: string[] } = {}) => {
          if (!ids) return;
          for (let i = registeredContentScripts.length - 1; i >= 0; i -= 1) {
            if (ids.includes(registeredContentScripts[i]?.id ?? '')) {
              registeredContentScripts.splice(i, 1);
            }
          }
        })
      },
      userScripts: {
        getScripts: vi.fn(async () => []),
        register: vi.fn(async () => undefined),
        update: vi.fn(async () => undefined),
        unregister: vi.fn(async () => undefined),
        configureWorld: vi.fn(async () => undefined),
        execute: vi.fn(async (inj: { worldId?: string; js?: Array<{ file?: string; code?: string }> }) => {
          executedCalls.push(inj);
          return [{ result: { ok: true } }];
        })
      }
    };

    const demoUserJs = [
      '// ==UserScript==',
      '// @name Loopback Demo',
      '// @match https://example.com/*',
      '// @require http://127.0.0.1:41234/scripts/lib.js',
      '// ==/UserScript==',
      'console.log("ok");'
    ].join('\n');

    const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u === 'http://127.0.0.1:41234/scripts/demo.user.js') {
        return new Response(demoUserJs, { status: 200 });
      }
      if (u === 'http://127.0.0.1:41234/scripts/lib.js') {
        return new Response('window.__lib = true;', { status: 200 });
      }
      if (u === 'https://public.example/bad.user.js') {
        return new Response(demoUserJs, { status: 200 });
      }
      if (u === 'https://public.example/redirect.user.js') {
        return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:41234/scripts/demo.user.js' } });
      }
      return new Response('not found', { status: 404 });
    });

    const broadcasts: BroadcastEvent[] = [];
    const manager = new ScriptManager({
      db,
      configStore,
      chrome: fakeChrome as never,
      fetchImpl,
      broadcast: ev => {
        broadcasts.push(ev);
      },
      verificationTiming: { settlePollMs: 5, settleStableMs: 5, settleCapMs: 25 }
    });

    // P14: syncAllRegisteredScripts registers spa-observer only for sites with scripts (none yet); kill-switch OFF unregisters it
    await manager.syncAllRegisteredScripts();
    expect(registeredContentScripts.some(s => s.id === SPA_OBSERVER_CONTENT_SCRIPT_ID)).toBe(false);

    // P14: spa-observer-core prefers nav.currentEntry.url on currententrychange
    const navListeners = new Map<string, Set<() => void>>();
    const navState = { url: 'http://127.0.0.1/spa' };
    const spaEvents: string[] = [];
    const observer = createSpaObserver({
      win: {
        location: { href: 'http://127.0.0.1/spa' },
        document: { title: 'SPA' },
        navigation: {
          get currentEntry() {
            return { url: navState.url };
          },
          addEventListener: (t, fn) => {
            if (!navListeners.has(t)) navListeners.set(t, new Set());
            navListeners.get(t)?.add(fn as () => void);
          },
          removeEventListener: (t, fn) => {
            navListeners.get(t)?.delete(fn as () => void);
          }
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      notifyRuntime: false,
      onNavigate: ev => spaEvents.push(ev.toUrl)
    });
    navState.url = 'http://127.0.0.1/spa/thread-1';
    for (const fn of navListeners.get('currententrychange') ?? []) {
      fn();
    }
    expect(spaEvents).toEqual(['http://127.0.0.1/spa/thread-1']);
    observer.dispose();

    // P13 & P17: verifyScriptOnTab reloads cleanly and injects WEBMCP_SHIM_SCRIPT_FILE before draft bundle
    const saved = await manager.saveScript({
      name: 'WebMCP Draft',
      matchRules: ['https://example.com/*'],
      js: 'document.modelContext.registerTool({ name: "demo" });',
      enabled: true
    });
    expect(registeredContentScripts.some(s => s.id === SPA_OBSERVER_CONTENT_SCRIPT_ID)).toBe(true);
    executedCalls.length = 0;
    await manager.verifyScriptOnTab(saved, { tabId: 5 });
    expect(reloadCalls).toEqual([5]);
    expect(executedCalls[0]?.js?.[0]).toEqual({ file: WEBMCP_SHIM_SCRIPT_FILE });
    expect(executedCalls[1]?.js?.[0]?.code).toContain('WebMCP Draft');

    // P16: Disabling script executes rt.cleanup() on open matching tabs
    executedCalls.length = 0;
    await manager.toggleScript(saved.id, false);
    expect(executedCalls.some(c => c.js?.[0]?.code?.includes('rt.cleanup'))).toBe(true);

    // P14 & P16: Kill-switch OFF unregisters spa-observer and runs cleanup on enabled scripts
    await manager.toggleScript(saved.id, true);
    executedCalls.length = 0;
    await manager.syncKillSwitch(false);
    expect(registeredContentScripts.some(s => s.id === SPA_OBSERVER_CONTENT_SCRIPT_ID)).toBe(false);
    expect(executedCalls.some(c => c.js?.[0]?.code?.includes('rt.cleanup'))).toBe(true);

    // P15: Explicit-port loopback HTTP import succeeds (with same-loopback @require), while public HTTP,
    // no-port https://localhost, public->loopback redirect, and public->loopback @require are all strictly blocked!
    const preview = await manager.previewUrlImport('http://127.0.0.1:41234/scripts/demo.user.js');
    expect(preview.candidate.name).toBe('Loopback Demo');
    expect(preview.requires).toHaveLength(1);

    await expect(manager.previewUrlImport('http://public.example/evil.user.js')).rejects.toThrow(/HTTPS/i);
    await expect(manager.previewUrlImport('https://localhost/evil.user.js')).rejects.toThrow(/local or private/i);
    await expect(manager.previewUrlImport('https://169.254.169.254/latest/meta-data/')).rejects.toThrow(/local or private/i);
    await expect(manager.previewUrlImport('https://public.example/redirect.user.js')).rejects.toThrow(/non-HTTPS/i);
    await expect(manager.previewUrlImport('https://public.example/bad.user.js')).rejects.toThrow(/HTTPS/i);

    // P15: importScriptUrl broadcasts scriptImportRequested with preview
    const m4Broadcasts: BroadcastEvent[] = [];
    const m4 = registerM4Extensions({
      db,
      configStore,
      toolRegistry: new ToolRegistry(),
      chrome: fakeChrome as never,
      fetchImpl,
      broadcast: async ev => {
        m4Broadcasts.push(ev);
      }
    });
    const importHandler = m4.routes.importScriptUrl;
    if (!importHandler) {
      throw new Error('Missing importScriptUrl route');
    }
    const importRes = (await importHandler(
      { action: 'importScriptUrl', payload: { url: 'http://127.0.0.1:41234/scripts/demo.user.js' } },
      {} as chrome.runtime.MessageSender
    )) as { preview: { candidate: { name: string } } };
    expect(importRes.preview.candidate.name).toBe('Loopback Demo');
    expect(m4Broadcasts.some(b => b.action === 'scriptImportRequested' && 'preview' in b && Boolean(b.preview))).toBe(true);
    m4.dispose();
  });

  it('P19 & P21: appearance section does not collide with Language label; tool descriptions avoid literal Set-Cookie prose', () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const cfg = toPublicConfigSnapshot(makeDefaultConfig());
    const section = createAppearanceSection({
      doc,
      chromeApi: undefined,
      getConfig: () => cfg,
      setConfig: vi.fn(),
      sendMessage: async <T = unknown>(): Promise<ResponseEnvelope<T>> => ({ success: true, data: cfg as unknown as T }),
      reloadAll: vi.fn(async () => undefined),
      saveAllSettings: vi.fn(async () => true),
      openScriptReview: vi.fn(),
      showUndoToast: vi.fn(),
      announceStatus: vi.fn(),
      announceAlert: vi.fn(),
      notifyModelsDiscovered: vi.fn(),
      getDiscoveredModels: () => [],
      notifyFavoritesChanged: vi.fn(),
      onLocaleUpdatedLocally: vi.fn(),
      getUsableProviders: () => PROVIDER_IDS,
      notifyProvidersChanged: () => {},
      openProvider: () => {}
    });
    expect(section.element.getAttribute('aria-labelledby')).toBeNull();
    expect(section.element.getAttribute('aria-label')).toBe('Appearance');
    expect(section.element.querySelector('#wk-appearance-language')).not.toBeNull();

    // P21: tool descriptions avoid false-positive literal "Set-Cookie"
    expect(getBuiltInToolDefinition('network_log')?.description).not.toContain('Set-Cookie');
    expect(getBuiltInToolDefinition('http_request')?.description).not.toContain('Set-Cookie');
    expect(getBuiltInToolDefinition('network_log')?.description).toContain('response cookie headers');
    expect(getBuiltInToolDefinition('http_request')?.description).toContain('Response cookie headers');
  });

  it('Pass 3 fixes: BuiltInAI status field, author spaces, HSTS upgrade in isLoginRedirect, auto-disable error count, listScripts authorVersion, and inline USER_SCRIPT shim', async () => {
    // 1. BuiltInAIAdapter accepts { status: "available" } from builtinSummarizerAvailability
    const adapter = new BuiltInAIAdapter({
      globals: {},
      runtime: {
        sendMessage: async (msg: unknown) => {
          const rec = msg as { action?: string };
          if (rec.action === 'builtinSummarizerAvailability') {
            return { available: true, status: 'available' };
          }
          return undefined;
        }
      }
    });
    const availability = await adapter.checkAvailability();
    expect(availability.summarizer).toBe('available');

    // 2. formatAuthorToken preserves human spaces instead of converting to underscores
    expect(formatAuthorToken('  WP   Author  ')).toBe('WP Author');
    expect(formatAuthorToken('Reader One')).toBe('Reader One');
    expect(formatAuthorToken('')).toBe('anonymous');

    // 3. isLoginRedirect allows same-host same-port HTTP->HTTPS upgrade (HSTS) while still catching login paths, host changes, and downgrades
    expect(
      isLoginRedirect({ redirected: true, url: 'https://www.reddit.com:45678/comments/1abc2de.json' }, 'http://www.reddit.com:45678')
    ).toBe(false);
    expect(isLoginRedirect({ redirected: true, url: 'https://www.reddit.com:45678/login' }, 'http://www.reddit.com:45678')).toBe(true);
    expect(
      isLoginRedirect({ redirected: true, url: 'http://www.reddit.com:45678/comments/1abc2de.json' }, 'https://www.reddit.com:45678')
    ).toBe(true);
    expect(
      isLoginRedirect({ redirected: true, url: 'https://evil.example:45678/comments/1abc2de.json' }, 'http://www.reddit.com:45678')
    ).toBe(true);

    // 4. ScriptManager preserves consecutiveLoadErrors=3 upon auto-disable and listScripts mirrors authorVersion
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: makeMemoryStorageArea(),
      local: makeMemoryStorageArea(),
      session: makeMemoryStorageArea(),
      onChanged: null
    });
    cleanups.push(async () => {
      configStore.dispose();
      await db.close();
    });
    const registeredUserScripts: chrome.userScripts.RegisteredUserScript[] = [];
    const fakeChrome = {
      runtime: {
        getURL: (path: string) => `chrome-extension://testid/${path}`,
        getManifest: () => ({ version: '0.1.0' })
      },
      userScripts: {
        getScripts: async () => [...registeredUserScripts],
        register: async (items: chrome.userScripts.RegisteredUserScript[]) => {
          registeredUserScripts.push(...items);
        },
        update: async () => undefined,
        unregister: async () => undefined,
        configureWorld: async () => undefined,
        execute: async () => []
      }
    };
    const m4 = registerM4Extensions({
      db,
      configStore,
      toolRegistry: new ToolRegistry(),
      chrome: fakeChrome as never
    });
    const saved = await m4.scriptManager.saveScript({
      name: 'Auto Disable Test',
      matchRules: ['https://example.com/*'],
      js: 'throw new Error("boom");',
      enabled: true,
      metadata: { authorVersion: '2.0.0' }
    });
    for (let i = 1; i <= 3; i += 1) {
      await m4.scriptManager.recordRuntimeError({
        scriptId: saved.id,
        kind: 'script',
        message: 'boom',
        afterLoad: false,
        loadId: `load-${i}`
      });
    }
    const listHandler = m4.routes.listScripts;
    if (!listHandler) {
      throw new Error('Missing listScripts route');
    }
    const listed = (await listHandler({ action: 'listScripts', payload: {} }, {} as chrome.runtime.MessageSender)) as {
      scripts: Array<{ id: string; enabled: boolean; consecutiveLoadErrors: number; disabledReason?: string; authorVersion?: string }>;
    };
    const item = listed.scripts.find(s => s.id === saved.id);
    expect(item?.enabled).toBe(false);
    expect(item?.consecutiveLoadErrors).toBe(3);
    expect(item?.disabledReason).toBeTruthy();
    expect(item?.authorVersion).toBe('2.0.0');

    // 5. PageToolClient.syncPersistentShims registers inline { code } when extension asset fetch succeeds
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        if (String(url).startsWith('chrome-extension://testid/')) {
          return new Response('(function(){ /* shim */ })();', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      })
    );
    try {
      const worldRegs: chrome.userScripts.RegisteredUserScript[] = [];
      const client = new PageToolClient({
        chrome: {
          runtime: { getURL: (path: string) => `chrome-extension://testid/${path}` },
          userScripts: {
            getScripts: async () => [],
            register: async items => {
              worldRegs.push(...items);
            },
            unregister: async () => undefined,
            configureWorld: async () => undefined
          }
        }
      });
      await client.syncPersistentShims(true, [{ ...saved, enabled: true }]);
      expect(worldRegs).toHaveLength(1);
      expect(worldRegs[0]?.js?.[0]).toEqual({ code: '(function(){ /* shim */ })();' });
    } finally {
      vi.stubGlobal('fetch', origFetch);
      m4.dispose();
    }
  });

  it('[REV2-1]: Reddit getPageContext -> toggleWatch round-trip preserves canonical base36 topicId', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const syncStorage = makeMemoryStorageArea();
    const localStorage = makeMemoryStorageArea();
    const sessionStorage = makeMemoryStorageArea();
    const configStore = new ConfigStore({
      sync: syncStorage,
      local: localStorage,
      session: sessionStorage,
      onChanged: null
    });

    const redditUrl = 'https://www.reddit.com/r/programming/comments/1abc2de/reddit_watch_test/';
    const bg = initBackground({
      db,
      configStore,
      chrome: {
        runtime: { id: 'ext-reddit-watch', getManifest: () => ({ version: '0.1.0' }) },
        storage: { sync: syncStorage, local: localStorage, session: sessionStorage },
        tabs: {
          query: async () => [{ id: 77, url: redditUrl, title: 'Reddit Watch Test', active: true, windowId: 1 }],
          get: async () => ({ id: 77, url: redditUrl, title: 'Reddit Watch Test', active: true, windowId: 1 })
        },
        alarms: {
          create: async () => undefined,
          clear: async () => true
        }
      }
    });
    cleanups.push(async () => {
      bg.dispose();
      configStore.dispose();
      await db.close();
    });

    // 1. getPageContext returns decimal numeric topicId (2800482818 === Number.parseInt('1abc2de', 36)) for base36 '1abc2de'
    const ctxRes = await invokeRouter(bg.router, { action: 'getPageContext', payload: { tabId: 77 } });
    expect(ctxRes.success).toBe(true);
    const pageCtx = ctxRes.data as { siteId: string; siteUrl: string; topicId: number; url: string; title: string };
    expect(pageCtx.siteId).toBe('reddit');
    expect(pageCtx.topicId).toBe(Number.parseInt('1abc2de', 36));
    expect(pageCtx.topicId).toBe(2800482818);

    // 2. toggleWatch with numeric topicId from getPageContext stores canonical base36 '1abc2de'
    const watchRes = await invokeRouter(bg.router, {
      action: 'toggleWatch',
      payload: {
        tabId: 77,
        url: pageCtx.url,
        title: pageCtx.title,
        siteId: pageCtx.siteId,
        siteUrl: pageCtx.siteUrl,
        topicId: pageCtx.topicId
      }
    });
    expect(watchRes.success).toBe(true);
    const toggled1 = watchRes.data as { following: boolean; topic?: { id: string; topicId: string } };
    expect(toggled1.following).toBe(true);
    expect(toggled1.topic?.topicId).toBe('1abc2de');
    expect(toggled1.topic?.id).toBe('reddit:https://www.reddit.com:1abc2de');

    // 3. Re-querying getPageContext now reports isFollowing === true (watch ID matches canonical base36!)
    const ctxAfterRes = await invokeRouter(bg.router, { action: 'getPageContext', payload: { tabId: 77 } });
    expect(ctxAfterRes.success).toBe(true);
    expect((ctxAfterRes.data as { isFollowing?: boolean }).isFollowing).toBe(true);

    // 4. Even if a caller stringifies decimal "2800482818" (with OR without URL), toggleWatch still resolves '1abc2de'
    const unwatchRes = await invokeRouter(bg.router, {
      action: 'toggleWatch',
      payload: {
        siteId: 'reddit',
        siteUrl: 'https://www.reddit.com',
        topicId: String(pageCtx.topicId)
      }
    });
    expect(unwatchRes.success).toBe(true);
    expect((unwatchRes.data as { following: boolean }).following).toBe(false);
  });

  it('[REV2-2]: screenshot restores previousActiveTabId when aborted during 120ms settle delay and when captureVisibleTab throws', async () => {
    const makeCtx = (signal: AbortSignal) => ({
      taskId: 'task-shot-restore',
      stepNumber: 1,
      origin: 'typed' as const,
      tabId: 20,
      pageContext: {
        url: 'https://example.com/target',
        title: 'Target',
        host: 'example.com',
        kind: 'ordinaryPage' as const,
        isFollowing: false
      },
      config: makeDefaultConfig(),
      limits: makeTestLimits(),
      signal,
      budget: { topicReadsUsed: 0, maxTopicReads: 10 },
      db: {} as WukongDatabase,
      configStore: {} as ConfigStore,
      workspace: {} as WorkspaceStore,
      providers: {} as never,
      sites: createSiteRegistry(),
      supportsImageInput: true,
      askConfirmation: vi.fn(async () => true),
      authorizeProvider: vi.fn(async () => undefined),
      recordAudit: vi.fn(async () => undefined),
      collectKnownSecrets: () => [],
      collectKnownCookies: async () => [],
      broadcast: async () => undefined
    });

    // Case A: abort during 120ms settle delay after temporarily activating inactive tab 20
    const updatedTabCallsA: Array<{ tabId: number; props: chrome.tabs.UpdateProperties }> = [];
    const abortCtrl = new AbortController();
    const groupA = createInPageToolGroup({
      chrome: {
        tabs: {
          get: async (id: number) => ({ id, url: 'https://example.com/target', active: false, windowId: 1 }),
          query: async () => [{ id: 10, url: 'https://example.com/original', active: true, windowId: 1 }],
          update: async (tabId: number, props: chrome.tabs.UpdateProperties) => {
            updatedTabCallsA.push({ tabId, props });
            if (tabId === 20) {
              setTimeout(() => abortCtrl.abort(), 15);
            }
            return { id: tabId, active: true, windowId: 1 };
          },
          captureVisibleTab: vi.fn(async () => 'data:image/jpeg;base64,AAAA')
        }
      }
    });
    const shotHandlerA = groupA.handlers.find(h => h.name === 'screenshot');
    expect(shotHandlerA).toBeDefined();

    await expect(shotHandlerA?.execute({ area: 'visible' }, makeCtx(abortCtrl.signal))).rejects.toMatchObject({
      name: 'AbortError'
    });
    expect(updatedTabCallsA).toEqual([
      { tabId: 20, props: { active: true } },
      { tabId: 10, props: { active: true } }
    ]);

    // Case B: captureVisibleTab throws -> previousActiveTabId is still restored
    const updatedTabCallsB: Array<{ tabId: number; props: chrome.tabs.UpdateProperties }> = [];
    const groupB = createInPageToolGroup({
      chrome: {
        tabs: {
          get: async (id: number) => ({ id, url: 'https://example.com/target', active: false, windowId: 1 }),
          query: async () => [{ id: 11, url: 'https://example.com/original', active: true, windowId: 1 }],
          update: async (tabId: number, props: chrome.tabs.UpdateProperties) => {
            updatedTabCallsB.push({ tabId, props });
            return { id: tabId, active: true, windowId: 1 };
          },
          captureVisibleTab: async () => {
            throw new Error('capture failed');
          }
        }
      }
    });
    const shotHandlerB = groupB.handlers.find(h => h.name === 'screenshot');
    await expect(shotHandlerB?.execute({ area: 'visible' }, makeCtx(new AbortController().signal))).rejects.toThrow('capture failed');
    expect(updatedTabCallsB).toEqual([
      { tabId: 20, props: { active: true } },
      { tabId: 11, props: { active: true } }
    ]);
  });

  it('[REV2-3]/[CHAL2-4..6]: both ScriptReviewSheets swallow async rejections, recover from sync throws, and guard rapid re-open races', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const flush = async (): Promise<void> => {
      await new Promise(resolve => setTimeout(resolve, 25));
    };

    const makeApproval = (id: string): ScriptApprovalRequest => ({
      requestId: id,
      mode: 'save',
      name: `Script ${id}`,
      matchRules: ['https://example.com/*'],
      js: 'console.log(1);',
      css: '',
      provides: [],
      grants: [],
      connectHosts: [],
      unsupportedGrants: [],
      warnings: [],
      sourceHost: 'example.com'
    });

    const makePreview = (url: string, name: string): ScriptImportPreview => ({
      mode: 'create',
      installUrl: url,
      finalUrl: url,
      sourceHost: 'example.com',
      upstreamHash: 'deadbeef',
      rawSource: '// ==UserScript==\n// @name Test\n// ==/UserScript==\nconsole.log(1);',
      candidate: {
        name,
        matchRules: ['https://example.com/*'],
        js: 'console.log(1);',
        css: '',
        injectionTime: 'document-end',
        environment: 'isolated',
        enabled: false,
        consecutiveLoadErrors: 0,
        source: { kind: 'imported', installUrl: url },
        version: 1,
        metadata: {
          lines: [],
          locallyChanged: false,
          grants: [],
          connectHosts: [],
          requireUrls: [],
          excludePatterns: [],
          provides: [],
          threadMatches: [],
          listMatches: [],
          testUrls: [],
          authorVersion: '1.0.0'
        }
      },
      requires: [],
      unsupportedItems: [],
      warnings: []
    });

    // --- Side Panel ScriptReviewSheet ---
    const win1 = new Window();
    const doc1 = win1.document as unknown as Document;
    const dialog1 = doc1.createElement('dialog') as HTMLDialogElement;
    doc1.body.appendChild(dialog1);

    let sideBehavior: 'reject' | 'syncThrow' | 'deferred' = 'reject';
    const deferredSideResolvers: Array<() => void> = [];
    const sideSheet = mountScriptReviewSheet(dialog1, {
      onDecision: () => {
        if (sideBehavior === 'reject') {
          return Promise.reject(new Error('simulated SW install failure'));
        }
        if (sideBehavior === 'syncThrow') {
          throw new Error('sync sidepanel failure');
        }
        return new Promise<void>(resolve => {
          deferredSideResolvers.push(resolve);
        });
      }
    });
    cleanups.push(() => sideSheet.dispose());

    // (a) Rejected async onDecision -> closes dialog, 0 unhandledRejection
    sideBehavior = 'reject';
    sideSheet.showApproval(makeApproval('req-reject'));
    expect(sideSheet.isOpen()).toBe(true);
    dialog1.querySelector<HTMLButtonElement>('.wk-btn-primary')?.click();
    await flush();
    expect(sideSheet.isOpen()).toBe(false);
    expect(unhandled).toHaveLength(0);

    // (b) Sync throw in onDecision -> closes dialog cleanly (not stuck open with disabled buttons)
    sideBehavior = 'syncThrow';
    sideSheet.showImportPreview(makePreview('https://example.com/a.user.js', 'Sync Throw Script'));
    expect(sideSheet.isOpen()).toBe(true);
    dialog1.querySelector<HTMLButtonElement>('.wk-btn-primary')?.click();
    expect(sideSheet.isOpen()).toBe(false);

    // (c) Rapid re-open while prior promise is pending -> stale finally MUST NOT close new sheet
    sideBehavior = 'deferred';
    sideSheet.showApproval(makeApproval('req-1'));
    dialog1.querySelector<HTMLButtonElement>('.wk-btn-primary')?.click();
    sideSheet.showApproval(makeApproval('req-2'));
    expect(sideSheet.isOpen()).toBe(true);
    for (const r of deferredSideResolvers) {
      r();
    }
    await flush();
    expect(sideSheet.isOpen()).toBe(true);
    expect(dialog1.textContent).toContain('Script req-2');

    // --- Settings ScriptReviewSheet ---
    const win2 = new Window();
    const doc2 = win2.document as unknown as Document;
    const dialog2 = doc2.createElement('dialog') as HTMLDialogElement;
    doc2.body.appendChild(dialog2);

    const settingsSheet = mountSettingsScriptReviewSheet(dialog2);
    cleanups.push(() => settingsSheet.dispose());

    // (a) Rejected async onDecision -> closes dialog, 0 unhandledRejection
    settingsSheet.showImportPreview(makePreview('https://example.com/s1.user.js', 'S1'), async () => {
      throw new Error('settings install rejected');
    });
    dialog2.querySelector<HTMLButtonElement>('.wk-btn-primary')?.click();
    await flush();
    expect(settingsSheet.isOpen()).toBe(false);
    expect(unhandled).toHaveLength(0);

    // (b) Sync throw in onDecision -> closes dialog cleanly
    settingsSheet.showImportPreview(makePreview('https://example.com/s2.user.js', 'S2'), () => {
      throw new Error('settings sync throw');
    });
    dialog2.querySelector<HTMLButtonElement>('.wk-btn-primary')?.click();
    expect(settingsSheet.isOpen()).toBe(false);

    // (c) Rapid re-open while prior promise is pending -> stale finally MUST NOT close new sheet
    const deferredSettingsResolvers: Array<() => void> = [];
    settingsSheet.showImportPreview(
      makePreview('https://example.com/s3.user.js', 'S3'),
      () =>
        new Promise<void>(resolve => {
          deferredSettingsResolvers.push(resolve);
        })
    );
    dialog2.querySelector<HTMLButtonElement>('.wk-btn-primary')?.click();
    settingsSheet.showImportPreview(makePreview('https://example.com/s4.user.js', 'S4'), () => undefined);
    expect(settingsSheet.isOpen()).toBe(true);
    for (const r of deferredSettingsResolvers) {
      r();
    }
    await flush();
    expect(settingsSheet.isOpen()).toBe(true);
    expect(dialog2.textContent).toContain('S4');
    expect(unhandled).toHaveLength(0);
  });

  it('[CHAL1-1]: fetchHttpsTextNoCookies blocks ping-pong SSRF, IPv6 ::1, embedded userinfo, and cross-port loopback redirects', async () => {
    const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const configStore = new ConfigStore({
      sync: makeMemoryStorageArea(),
      local: makeMemoryStorageArea(),
      session: makeMemoryStorageArea(),
      onChanged: null
    });
    cleanups.push(async () => {
      configStore.dispose();
      await db.close();
    });

    const fetchedUrls: string[] = [];
    const validScript = '// ==UserScript==\n// @name Loopback OK\n// @match https://example.com/*\n// ==/UserScript==\nconsole.log(1);';

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === 'http://127.0.0.1:18080/pingpong.user.js') {
        return new Response(null, { status: 302, headers: { location: 'https://public.example/bounce.user.js' } });
      }
      if (url === 'https://public.example/bounce.user.js') {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9999/secret' } });
      }
      if (url === 'http://127.0.0.1:18080/cross-port.user.js') {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9999/other-service' } });
      }
      if (url === 'https://public.example/userinfo-redir.user.js') {
        return new Response(null, { status: 302, headers: { location: 'https://user:pass@public.example/final.user.js' } });
      }
      if (url === 'http://127.0.0.1:18080/same-origin-redir.user.js') {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:18080/final.user.js' } });
      }
      if (url === 'http://127.0.0.1:18080/final.user.js') {
        return new Response(validScript, { status: 200, headers: { 'content-type': 'text/javascript' } });
      }
      return new Response(validScript, { status: 200 });
    });

    const manager = new ScriptManager({ db, configStore, fetchImpl });

    // 1. Ping-pong SSRF: 127.0.0.1:18080 -> https://public.example -> 127.0.0.1:9999 MUST be blocked
    await expect(manager.previewUrlImport('http://127.0.0.1:18080/pingpong.user.js')).rejects.toThrow(/non-HTTPS/i);
    expect(fetchedUrls).not.toContain('http://127.0.0.1:9999/secret');

    // 2. IPv6 ::1 loopback MUST be blocked before fetch
    await expect(manager.previewUrlImport('http://[::1]:8080/x.user.js')).rejects.toThrow(/HTTPS/i);
    expect(fetchedUrls.some(u => u.includes('[::1]'))).toBe(false);

    // 3. Embedded userinfo credentials (initial and redirect) MUST be blocked before fetch
    await expect(manager.previewUrlImport('http://user:pass@127.0.0.1:8080/x.user.js')).rejects.toThrow(/credentials/i);
    expect(fetchedUrls.some(u => u.includes('user:pass'))).toBe(false);
    await expect(manager.previewUrlImport('https://public.example/userinfo-redir.user.js')).rejects.toThrow(/credentials/i);
    expect(fetchedUrls.some(u => u.includes('user:pass'))).toBe(false);

    // 4. Cross-port loopback redirect (127.0.0.1:18080 -> 127.0.0.1:9999) MUST be blocked
    await expect(manager.previewUrlImport('http://127.0.0.1:18080/cross-port.user.js')).rejects.toThrow(/non-HTTPS/i);
    expect(fetchedUrls).not.toContain('http://127.0.0.1:9999/other-service');

    // 5. Same-origin explicit-port loopback redirect still works cleanly for local dev/test servers
    const okPreview = await manager.previewUrlImport('http://127.0.0.1:18080/same-origin-redir.user.js');
    expect(okPreview.finalUrl).toBe('http://127.0.0.1:18080/final.user.js');
    expect(okPreview.candidate.name).toBe('Loopback OK');
  });

  it('[CHAL1-2]: http_request redacts known cookie values in kind:fetch audit entries on both success and failure', async () => {
    const audits: AuditLogEntry[] = [];
    const cookieValue = 'sess_cookie_secret_987654321';
    const fetchImpl: typeof fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockRejectedValueOnce(new Error(`Upstream error leaking ${cookieValue}`));

    const group = createOutsidePageToolGroup({ httpClient: new AgentHttpClient({ fetchImpl }) });
    const httpHandler = group.handlers.find(h => h.name === 'http_request');
    expect(httpHandler).toBeDefined();

    const ctx = {
      taskId: 'task-cookie-audit',
      stepNumber: 1,
      origin: 'typed' as const,
      pageContext: {
        url: `https://app.example.com/home?sid=${cookieValue}`,
        title: 'Home',
        host: 'app.example.com',
        kind: 'ordinaryPage' as const,
        isFollowing: false
      },
      config: makeDefaultConfig(),
      limits: makeTestLimits(),
      signal: new AbortController().signal,
      budget: { topicReadsUsed: 0, maxTopicReads: 10 },
      db: {} as WukongDatabase,
      configStore: {} as ConfigStore,
      workspace: {} as WorkspaceStore,
      providers: {} as never,
      sites: createSiteRegistry(),
      supportsImageInput: false,
      askConfirmation: vi.fn(async () => true),
      authorizeProvider: vi.fn(async () => undefined),
      recordAudit: vi.fn(async (entry: AuditLogEntry) => {
        audits.push(entry);
      }),
      collectKnownSecrets: () => [],
      collectKnownCookies: vi.fn(async () => [{ name: 'sid', value: cookieValue }]),
      broadcast: async () => undefined
    };

    // Success path
    await httpHandler?.execute({ url: `https://api.example.com/profile?sid=${cookieValue}`, method: 'GET' }, ctx);
    // Error path
    await expect(httpHandler?.execute({ url: `https://api.example.com/fail?sid=${cookieValue}`, method: 'GET' }, ctx)).rejects.toThrow();

    expect(audits).toHaveLength(2);
    for (const entry of audits) {
      expect(entry.kind).toBe('fetch');
      const serialized = JSON.stringify(entry);
      expect(serialized).not.toContain(cookieValue);
    }
  });

  it('[CHAL2-1]: repeated credential saves in settings.ts never clobber externally updated wk_sync_roles.agent (Probe 1e)', async () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    doc.body.innerHTML = `
      <main id="settings-app" data-testid="settings-root">
        <nav id="settings-nav"><div class="wk-settings-nav-list" role="tablist"></div></nav>
        <div id="settings-sections"></div>
      </main>
      <dialog id="script-review-sheet"></dialog>
      <div id="settings-undo-toast" hidden></div>
      <div id="settings-live-status"></div>
      <div id="settings-live-alert"></div>
    `;

    const syncArea = makeMemoryStorageArea();
    const localArea = makeMemoryStorageArea();
    const sessionArea = makeMemoryStorageArea();
    const store = new ConfigStore({ sync: syncArea, local: localArea, session: sessionArea, onChanged: null });
    const syncCalls: Array<Record<string, unknown>> = [];

    const chromeMock = {
      runtime: {
        sendMessage: async (msg: unknown) => {
          const req = msg as { action?: string; payload?: Record<string, unknown> };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: await store.loadPublicConfig() };
            case 'updateLocalSecrets': {
              const pid = String(req.payload?.providerId ?? 'openai');
              await store.setProviderSecret(pid as never, (req.payload?.secret ?? {}) as never);
              return { success: true, data: await store.loadPublicConfig() };
            }
            case 'updateSyncConfig': {
              syncCalls.push(structuredClone(req.payload ?? {}));
              if (req.payload?.roles) {
                await store.updateRoles(req.payload.roles as never);
              }
              return { success: true, data: await store.loadPublicConfig() };
            }
            case 'syncDnrRules':
              return { success: true, data: { updated: true, requestDomains: [] } };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listAuditLog':
              return { success: true, data: { entries: [] } };
            case 'listWatched':
              return { success: true, data: { watched: [] } };
            case 'listLearnedSites':
              return { success: true, data: { sites: [] } };
            case 'getUserScriptsStatus':
              return { success: true, data: { available: true } };
            default:
              return { success: true, data: {} };
          }
        }
      },
      storage: { sync: syncArea, local: localArea, session: sessionArea },
      permissions: {
        contains: async () => false,
        getAll: async () => ({ origins: [], permissions: [] })
      }
    };

    const app = initSettings({ doc, search: '', chrome: chromeMock as never });
    cleanups.push(() => {
      app.dispose();
      store.dispose();
    });
    await app.ready;

    // External update to wk_sync_roles (e.g. sidepanel model switcher / other device)
    await syncArea.set({
      wk_sync_roles: {
        ...DEFAULT_SYNC_ROLES_CONFIG,
        agent: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
        favorites: [{ providerId: 'openai', modelId: 'gpt-4o' }]
      }
    });
    store.handleExternalStorageChange({ wk_sync_roles: {} }, 'sync');

    const providersSec = doc.getElementById('section-providers');
    expect(providersSec).not.toBeNull();
    const providerSelect = providersSec?.querySelector('select') as HTMLSelectElement;
    const apiKeyInput = providersSec?.querySelector('input[type="password"]') as HTMLInputElement;
    const saveBtn = doc.querySelector<HTMLButtonElement>('[data-testid="save-settings-btn"]');
    expect(saveBtn).not.toBeNull();

    // Save #1: OpenAI API key only
    providerSelect.value = 'openai';
    providerSelect.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
    apiKeyInput.value = 'sk-openai-probe1e-111111';
    apiKeyInput.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
    saveBtn?.click();
    await new Promise(resolve => setTimeout(resolve, 40));

    // Save #2: Anthropic API key only
    providerSelect.value = 'anthropic';
    providerSelect.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
    apiKeyInput.value = 'sk-ant-probe1e-222222';
    apiKeyInput.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
    saveBtn?.click();
    await new Promise(resolve => setTimeout(resolve, 40));

    const finalConfig = await store.loadPublicConfig();
    expect(syncCalls).toHaveLength(0);
    expect(finalConfig.roles.agent).toEqual({ providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' });
    expect(finalConfig.roles.favorites).toEqual([{ providerId: 'openai', modelId: 'gpt-4o' }]);
  });

  it('[CHAL2-2]/[CHAL2-3]: VoiceController flushes Web Audio sources on ttsPlaybackError and replays ondevice TTS after ended', () => {
    // --- [CHAL2-2]: ttsPlaybackError flushes active scheduled Web Audio sources ---
    const createdSources: Array<{ stopped: boolean; stop: () => void }> = [];
    const fakeAudioCtx = {
      currentTime: 0,
      destination: {},
      resume: vi.fn(async () => undefined),
      suspend: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      createBuffer: (_ch: number, len: number, sr: number) => ({
        duration: len / sr,
        getChannelData: () => new Float32Array(len)
      }),
      createBufferSource: () => {
        const src = {
          stopped: false,
          buffer: null as unknown,
          playbackRate: { value: 1 },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          start: vi.fn(),
          stop() {
            this.stopped = true;
          }
        };
        createdSources.push(src);
        return src;
      }
    };

    const controllerErr = new VoiceController({
      createAudioContext: () => fakeAudioCtx as never
    });
    cleanups.push(() => controllerErr.dispose());

    const pcmBase64 = Buffer.from(new Int16Array(480).buffer).toString('base64');
    controllerErr.handleRuntimeEvent({
      action: 'ttsPlaybackStarted',
      playbackId: 'tts-err-1',
      title: 'Err Test',
      engine: 'google'
    });
    controllerErr.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-err-1',
      chunk: { pcm16Base64: pcmBase64, sampleRate: 24000 }
    });
    expect(createdSources).toHaveLength(1);
    expect(createdSources[0]?.stopped).toBe(false);

    controllerErr.handleRuntimeEvent({
      action: 'ttsPlaybackError',
      playbackId: 'tts-err-1',
      error: 'TTS backend disconnected'
    });
    expect(createdSources[0]?.stopped).toBe(true);

    // Replay after error must NOT replay flushed partial audio
    controllerErr.resumeTtsPlayback();
    expect(createdSources).toHaveLength(1);

    // --- [CHAL2-3]: ondevice TTS retains chunks and replays cleanly after ended ---
    const spokenTexts: string[] = [];
    const utterances: Array<{ text: string; onstart?: () => void; onend?: () => void }> = [];
    const fakeSpeechSynthesis = {
      speaking: false,
      paused: false,
      cancel: vi.fn(() => {
        fakeSpeechSynthesis.speaking = false;
      }),
      pause: vi.fn(() => {
        fakeSpeechSynthesis.paused = true;
      }),
      resume: vi.fn(() => {
        fakeSpeechSynthesis.paused = false;
      }),
      speak: vi.fn((u: { text: string; onstart?: () => void; onend?: () => void }) => {
        spokenTexts.push(u.text);
        utterances.push(u);
        fakeSpeechSynthesis.speaking = true;
        u.onstart?.();
      })
    };

    class FakeUtterance {
      text: string;
      rate = 1;
      onstart?: () => void;
      onend?: () => void;
      onerror?: () => void;
      constructor(text: string) {
        this.text = text;
      }
    }

    const events: Array<{ status?: string; engine?: string }> = [];
    const controllerOnDevice = new VoiceController({
      speechSynthesis: fakeSpeechSynthesis as never,
      utteranceConstructor: FakeUtterance as never,
      onEvent: ev => {
        if (ev.type === 'ttsState') {
          events.push({ status: ev.status, engine: ev.engine });
        }
      }
    });
    cleanups.push(() => controllerOnDevice.dispose());

    controllerOnDevice.handleRuntimeEvent({
      action: 'ttsPlaybackStarted',
      playbackId: 'tts-od-1',
      title: 'On-device replay',
      engine: 'ondevice',
      chunks: ['Hello replay world.']
    });
    expect(spokenTexts).toEqual(['Hello replay world.']);

    // Finish naturally
    utterances[0]?.onend?.();
    expect(events.at(-1)).toEqual({ status: 'ended', engine: 'ondevice' });

    // Click Play again -> replays retained chunk via Web Speech
    controllerOnDevice.resumeTtsPlayback();
    expect(spokenTexts).toEqual(['Hello replay world.', 'Hello replay world.']);
    expect(events.at(-1)).toEqual({ status: 'playing', engine: 'ondevice' });

    // Explicit stop clears retained chunks so subsequent Play does not replay
    controllerOnDevice.stopTtsPlayback();
    controllerOnDevice.resumeTtsPlayback();
    expect(spokenTexts).toHaveLength(2);
  });
});
