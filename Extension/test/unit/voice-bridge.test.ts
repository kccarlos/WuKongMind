import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import type { TaskService } from '@/background/task-service';
import { ToolRegistry } from '@/background/tool-registry';
import { registerAllM3Tools } from '@/background/tools';
import type { ChromeTabsApiLike } from '@/background/tools/page-bridge-client';
import { ALL_VOICE_TOOL_NAMES, registerM5VoiceExtensions, SHARED_VOICE_TOOL_NAMES } from '@/background/voice-bridge';
import type { WatchScheduler } from '@/background/watch-scheduler';
import { readPage } from '@/content/page-bridge-core';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import type { SiteRegistry } from '@/services/sites/site-registry';
import type { ConfigStore } from '@/services/storage/config-store';
import type { WukongDatabase } from '@/services/storage/db';
import type { WorkspaceStore } from '@/services/storage/workspace-store';
import { TtsService } from '@/services/voice/tts-service';
import { REDACTED_API_KEY_MARKER, REDACTED_COOKIE_MARKER } from '@/shared/tools/untrusted-content';
import type { ExtensionConfig, PageContext, RecognizedSite, StoredTaskRecord, ThreadShape } from '@/shared/types';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG
} from '@/shared/types/config';
import type { VoiceRuntimeEvent, VoiceSessionBootstrap, VoiceToolDispatchRequest, VoiceTurn } from '@/shared/types/voice';
import { encodeBase64Bytes, encodeLiveToolResponseFrame, validateVoiceDeclarations } from '@/shared/voice';

function makeBaseConfig(overrides?: Partial<ExtensionConfig>): ExtensionConfig {
  return {
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1 },
    roles: { ...DEFAULT_SYNC_ROLES_CONFIG },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
    secrets: {},
    consent: { ...DEFAULT_LOCAL_CONSENT_STATE },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE },
    ...overrides
  };
}

function makePageContext(overrides?: Partial<PageContext>): PageContext {
  return {
    tabId: 42,
    url: 'https://forum.example.com/t/caching-guide/101',
    title: 'Caching Guide',
    host: 'forum.example.com',
    kind: 'forumThread',
    siteId: 'discourse',
    siteName: 'Example Forum',
    topicId: '101',
    ...overrides
  };
}

/** What the real page reader sends for this HTML, so link tests cannot drift from its format. */
function readerOutput(html: string): string {
  const { document } = new Window({ url: 'https://forum.example.com/' });
  document.body.innerHTML = html;
  return readPage({ mode: 'structure', maxChars: 200_000 }, document as unknown as Document).content;
}

function makeThread(): ThreadShape {
  return {
    id: '101',
    siteId: 'discourse',
    title: 'Caching Guide',
    url: 'https://forum.example.com/t/caching-guide/101',
    posts: [
      { number: 1, author: 'alice', body: 'Keep system prompt byte-identical.' },
      { number: 2, author: 'bob', body: 'Also avoid mutating tool definitions mid-run.', score: 15 },
      { number: 3, author: 'alice', body: 'Secret leak test: AIzaSecretKey1234567890123456789012345' }
    ]
  };
}

function createBridgeTestHarness(options?: {
  config?: ExtensionConfig;
  ttsFetchImpl?: typeof fetch;
  consentAllowed?: boolean;
  voiceConsentAllowed?: boolean;
  voiceConsentValue?: string;
  includeWaitForTaskSettled?: boolean;
  extraSecrets?: string;
  collectKnownCookies?: (hosts: readonly string[]) => Promise<Array<{ name: string; value: string }>>;
  sitesRecognize?: (url: URL) => RecognizedSite | null;
  sitesReadTopic?: (site: RecognizedSite, args: { topicId?: string; url?: string }) => Promise<ThreadShape>;
  pageBridgeReadPageContent?: string;
  loadedTabUrl?: string;
  /** More of chrome.tabs, or other answers. */
  tabs?: ChromeTabsApiLike;
  scrollResult?: { moved: number; atEnd: boolean; pageScrolls?: false };
  resolvePageContext?: (tabId?: number) => Promise<PageContext>;
}) {
  const config = options?.config ?? makeBaseConfig();
  const secrets = {
    gemini: {
      apiKey: options?.extraSecrets ?? 'AIzaSecretKey1234567890123456789012345',
      baseUrl: 'http://127.0.0.1:41111/v1beta'
    }
  };
  const voiceConsentMap =
    options?.voiceConsentValue !== undefined
      ? { aistudio: options.voiceConsentValue }
      : options?.voiceConsentAllowed === false
        ? {}
        : { aistudio: '2026-12-01T00:00:00Z' };
  const consent =
    options?.consentAllowed === false
      ? { providers: {}, voice: {} }
      : {
          providers: { gemini: { status: 'allowed' as const, timestamp: '2026-12-01T00:00:00Z' } },
          voice: voiceConsentMap
        };

  const registry = new ToolRegistry();
  registerAllM3Tools(registry, {
    watchScheduler: {
      follow: vi.fn(async (input: Record<string, unknown>) => ({
        ...input,
        id: 'watch_1',
        createdAt: Date.now(),
        updatedAt: Date.now()
      })),
      unfollow: vi.fn(),
      listWatched: vi.fn(async () => [])
    } as unknown as WatchScheduler
  });

  const textDeclsBefore = JSON.stringify(
    registry.getTextDeclarations({
      supportsImageInput: true,
      agentPageToolsEnabled: true,
      browserScriptsEnabled: true
    })
  );

  let activeVoiceSession: unknown = null;
  const configStore = {
    loadConfig: vi.fn(async () => config),
    getSecrets: vi.fn(async () => secrets),
    getConsent: vi.fn(async () => consent),
    getActiveVoiceSession: vi.fn(async () => activeVoiceSession),
    setActiveVoiceSession: vi.fn(async (s: unknown) => {
      activeVoiceSession = s;
    })
  } as unknown as ConfigStore;

  const db = {
    get: vi.fn(async () => undefined),
    put: vi.fn(async () => undefined)
  } as unknown as WukongDatabase;

  const workspace = {
    writeFile: vi.fn(),
    readFile: vi.fn()
  } as unknown as WorkspaceStore;

  const providers = {} as unknown as ProviderRegistry;
  const thread = makeThread();
  const sites = {
    recognize: vi.fn((url: URL) => {
      if (options?.sitesRecognize) {
        return options.sitesRecognize(url);
      }
      return url.hostname === 'forum.example.com'
        ? {
            siteId: 'discourse' as const,
            siteUrl: 'https://forum.example.com',
            host: 'forum.example.com',
            basePath: '',
            name: 'Example Forum',
            topicId: '101',
            isThread: true,
            isList: false
          }
        : null;
    }),
    getDeclaredFactKeys: vi.fn(() => ({ meta: [], links: [], elements: {}, selectors: [] })),
    readTopic: vi.fn(async (site: RecognizedSite, args: { topicId?: string; url?: string }) =>
      options?.sitesReadTopic ? options.sitesReadTopic(site, args) : thread
    ),
    searchForum: vi.fn(async () => ({
      items: [{ id: '101', title: 'Caching Guide', url: thread.url, excerpt: 'Keep prompts identical.' }]
    })),
    listLatest: vi.fn(async () => ({ items: [] }))
  } as unknown as SiteRegistry;

  const tasks = new Map<string, StoredTaskRecord>();
  const taskSettledResolvers = new Map<string, PromiseWithResolvers<void>>();

  const taskService = {
    listTasks: vi.fn(async () => [...tasks.values()]),
    getTask: vi.fn(async (id: string) => tasks.get(id)),
    stopTask: vi.fn(async (id: string) => {
      const existing = tasks.get(id);
      const wasActive = existing?.status === 'running';
      if (existing && wasActive) {
        existing.status = 'cancelled';
      }
      taskSettledResolvers.get(id)?.resolve();
      return wasActive;
    }),
    enqueueFromVoice: vi.fn(async () => ({ taskId: 'voice-task-fallback' })),
    startTask: vi.fn(async (input: { prompt: string; origin?: string }) => {
      const id = `task_${tasks.size + 1}`;
      const record = {
        id,
        conversationId: 'conv_1',
        resourceKey: 'tab:42',
        status: 'running',
        phase: 'running',
        statusText: 'Running',
        limits: {} as StoredTaskRecord['limits'],
        summary: {
          id,
          taskId: id,
          prompt: input.prompt,
          status: 'running',
          origin: input.origin ?? 'voice',
          stepCount: 0,
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z'
        },
        steps: [],
        cookiesScrubbed: true,
        touchedHosts: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        startedAt: Date.now(),
        completedAt: 0
      } as StoredTaskRecord;
      tasks.set(id, record);
      taskSettledResolvers.set(id, Promise.withResolvers<void>());
      return record;
    }),
    ...(options?.includeWaitForTaskSettled !== false
      ? {
          waitForTaskSettled: vi.fn(async (id: string) => {
            const d = taskSettledResolvers.get(id);
            if (d) {
              await d.promise;
            }
          })
        }
      : {})
  } as unknown as TaskService;

  const voiceEvents: VoiceRuntimeEvent[] = [];
  const broadcasts: unknown[] = [];
  const tabsCreated: Array<{ url: string }> = [];
  const pageReads: number[] = [];
  const scrolls: unknown[] = [];
  const tabsUpdated: string[] = [];

  const ext = registerM5VoiceExtensions({
    chrome: {
      runtime: {
        getURL: p => `chrome-extension://ext-id/${p}`
      },
      tabs: {
        query: async () => [],
        create: async props => {
          tabsCreated.push({ url: props.url ?? '' });
          return { id: 99, url: props.url };
        },
        update: async (id, props) => {
          tabsUpdated.push(props.url ?? '');
          return { id, url: props.url, title: 'Opened Site' };
        },
        get: async id => ({ id, title: 'Opened Site', url: options?.loadedTabUrl ?? 'https://example.org/' }),
        ...(options?.pageBridgeReadPageContent !== undefined
          ? {
              sendMessage: async (_tabId: number, msg: unknown) => {
                const action = (msg as { action?: string } | null)?.action;
                if (action === 'pageBridge.ping') {
                  return { success: true, data: { ready: true } };
                }
                if (action === 'pageBridge.readPage') {
                  pageReads.push(_tabId);
                  return { success: true, data: { content: options.pageBridgeReadPageContent } };
                }
                if (action === 'pageBridge.scroll') {
                  scrolls.push((msg as { payload?: unknown }).payload);
                  return { success: true, data: options.scrollResult ?? { moved: 600, atEnd: false } };
                }
                return { success: false, error: 'Unsupported test message' };
              }
            }
          : {}),
        ...options?.tabs
      }
    },
    db,
    configStore,
    workspace,
    providers,
    sites,
    toolRegistry: registry,
    taskService,
    broadcast: async ev => {
      broadcasts.push(ev);
    },
    sendVoiceEvent: async ev => {
      voiceEvents.push(ev);
    },
    resolvePageContext: options?.resolvePageContext ?? (async () => makePageContext()),
    collectKnownCookies: options?.collectKnownCookies ?? (async () => [{ name: 'sid', value: 'super-secret-cookie-12345' }]),
    ttsService: new TtsService({
      fetchImpl:
        options?.ttsFetchImpl
        ?? (async () =>
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: 'audio/L16;codec=pcm;rate=24000',
                          data: encodeBase64Bytes(new Uint8Array(480))
                        }
                      }
                    ]
                  }
                }
              ]
            }),
            { status: 200 }
          ))
    })
  });

  return {
    registry,
    textDeclsBefore,
    ext,
    sites,
    voiceEvents,
    broadcasts,
    tabsCreated,
    pageReads,
    scrolls,
    tabsUpdated,
    tasks,
    taskSettledResolvers,
    taskService,
    configStore
  };
}

describe('M5 Background Voice Bridge (registerM5VoiceExtensions)', () => {
  it('registers all 14 voice tools with zero 1007 schema violations while keeping M3 text tools byte-identical', () => {
    const { registry, textDeclsBefore, ext } = createBridgeTestHarness();

    const textDeclsAfter = JSON.stringify(
      registry.getTextDeclarations({
        supportsImageInput: true,
        agentPageToolsEnabled: true,
        browserScriptsEnabled: true
      })
    );
    expect(textDeclsAfter).toBe(textDeclsBefore);

    const voiceDecls = registry.getVoiceDeclarations({
      supportsImageInput: false,
      agentPageToolsEnabled: true,
      browserScriptsEnabled: true
    });
    expect(voiceDecls).toHaveLength(14);
    expect(voiceDecls.map(d => d.name).sort()).toEqual([...ALL_VOICE_TOOL_NAMES].sort());

    // Zero Gemini Live 1007 violations across all 14 declarations.
    expect(validateVoiceDeclarations(voiceDecls)).toEqual([]);

    const endDecl = voiceDecls.find(d => d.name === 'end');
    expect(endDecl?.parameters).toBeUndefined();
    expect(endDecl?.behavior).toBe('NON_BLOCKING');

    for (const sharedName of SHARED_VOICE_TOOL_NAMES) {
      expect(registry.get(sharedName)?.surface).toBe('both');
    }

    ext.dispose();
  });

  it('goes back and forward in the tab history, and says so when the tab did not move', async () => {
    const pages = ['https://example.org/list', 'https://example.org/item', 'https://blocked.test/a'];
    let at = 1;
    const go = (step: number) => async (): Promise<void> => {
      if (!pages[at + step]) {
        throw new Error('Cannot navigate to next page in history.');
      }
      at += step;
    };
    const { registry, taskService, ext } = createBridgeTestHarness({
      tabs: { goBack: go(-1), goForward: go(1), get: async id => ({ id, title: `Page ${at}`, url: pages[at] }) }
    });
    const ctx = {
      sessionId: 'sess-history',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      siteRules: { 'blocked.test': 'block' } as const,
      taskService,
      registry
    };
    const move = (action: string) => registry.dispatchVoice('browse_move', { action }, ctx);

    expect(await move('back')).toMatchObject({ spokenResult: 'Went back to Page 0 on example.org.' });
    expect(at).toBe(0);
    expect(await move('back')).toMatchObject({ isError: true, spokenResult: 'This tab has no page to go back to.' });
    expect(await move('forward')).toMatchObject({ spokenResult: 'Went forward to Page 1 on example.org.' });
    expect(await move('forward')).toMatchObject({ isError: true, spokenResult: expect.stringMatching(/blocked\.test/) });

    // Not under the Agent's feet.
    at = 1;
    await registry.dispatchVoice('hand_off_to_agent', { request: 'Fill in the form' }, ctx);
    expect(await move('back')).toMatchObject({ isError: true, spokenResult: expect.stringContaining('still working on this page') });
    expect(at).toBe(1);
    ext.dispose();
  });

  it('does not claim to have gone back when the tab never leaves the page', async () => {
    vi.useFakeTimers();
    try {
      const { registry, taskService, ext } = createBridgeTestHarness({
        tabs: { goBack: async () => undefined, onUpdated: { addListener: () => undefined, removeListener: () => undefined } }
      });
      const ctx = {
        sessionId: 's',
        tabId: 42,
        pageContext: makePageContext(),
        signal: new AbortController().signal,
        taskService,
        registry
      };
      const moved = registry.dispatchVoice('browse_move', { action: 'back' }, ctx);
      await vi.runAllTimersAsync();
      expect(await moved).toMatchObject({ isError: true, spokenResult: 'The tab did not go back; it is still on the same page.' });
      ext.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('really scrolls the page for top, bottom, down and up, and says when nothing moved', async () => {
    const options = {
      pageBridgeReadPageContent: '',
      scrollResult: { moved: 600, atEnd: false } as { moved: number; atEnd: boolean; pageScrolls?: false }
    };
    const { registry, taskService, scrolls, ext } = createBridgeTestHarness(options);
    const ctx = {
      sessionId: 'sess-scroll',
      tabId: 42,
      pageContext: makePageContext({ title: 'News' }),
      signal: new AbortController().signal,
      taskService,
      registry
    };
    const move = (action: string) => registry.dispatchVoice('browse_move', { action }, ctx);

    expect(await move('down')).toMatchObject({ spokenResult: 'Scrolled down on News.' });
    await move('up');
    options.scrollResult = { moved: 900, atEnd: true };
    expect(await move('bottom')).toMatchObject({ spokenResult: 'Scrolled down on News, now at the bottom.' });
    await move('top');
    expect(scrolls).toEqual([
      { direction: 'down', amount: 'page' },
      { direction: 'up', amount: 'page' },
      { direction: 'down', amount: 'to_end' },
      { direction: 'up', amount: 'to_top' }
    ]);
    // In the topic the tab shows, reading aloud follows; on another page the old topic stays out of it.
    await registry.dispatchVoice('browse_open', { topic_id: '101', at: 'top' }, ctx);
    expect((await move('bottom')).spokenResult).toMatch(/now at the bottom\. Reading is now at the last loaded post, #\d+\./);
    const elsewhere = { ...ctx, pageContext: makePageContext({ title: 'Shop', url: 'https://shop.test/', topicId: undefined }) };
    expect(await registry.dispatchVoice('browse_move', { action: 'bottom' }, elsewhere)).toMatchObject({
      spokenResult: 'Scrolled down on Shop, now at the bottom.'
    });
    options.scrollResult = { moved: 0, atEnd: true };
    expect(await move('down')).toMatchObject({ spokenResult: 'Nothing moved: already at the bottom of News.' });
    options.scrollResult = { moved: 0, atEnd: true, pageScrolls: false };
    expect(await move('down')).toMatchObject({ isError: true, spokenResult: 'Nothing moved: News does not scroll as a whole.' });
    ext.dispose();
  });

  it('navigates forum posts (browse_open, browse_move, browse_focus, read_post) and scrubs secrets + caps spokenResult at 8k', async () => {
    const { registry, taskService, ext } = createBridgeTestHarness();
    const ctx = {
      sessionId: 'sess-1',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };

    const opened = await registry.dispatchVoice('browse_open', { topic_id: '101', at: 'top' }, ctx);
    expect(opened.isError).toBeFalsy();
    expect(opened.spokenResult).toContain('post #2');
    expect(opened.spokenResult).toContain('bob');

    const movedNext = await registry.dispatchVoice('browse_move', { action: 'next' }, ctx);
    expect(movedNext.spokenResult).toContain('post #3');
    // Secret inside post #3 MUST be scrubbed!
    expect(movedNext.spokenResult).not.toContain('AIzaSecretKey1234567890123456789012345');
    expect(movedNext.spokenResult).toContain('[REDACTED_API_KEY]');

    const focused = await registry.dispatchVoice('browse_focus', { mode: 'op' }, ctx);
    expect(focused.spokenResult).toContain('Focused 2 posts');

    const readPost = await registry.dispatchVoice('read_post', { scope: 'visible' }, ctx);
    expect(readPost.spokenResult).toContain('alice');
    expect(readPost.spokenResult.length).toBeLessThanOrEqual(8_000);

    const endOut = await registry.dispatchVoice('end', {}, ctx);
    expect(endOut.scheduling).toBe('SILENT');

    ext.dispose();
  });

  // Guards the wording only; whether the model follows it is for the live voice bench.
  it('tells the voice to add no detail or action of its own to a hand-off request', () => {
    const { registry, ext } = createBridgeTestHarness();
    const parameters = registry.get('hand_off_to_agent')?.voiceDefinition?.parameters;
    expect(parameters).toHaveProperty(
      'properties.request.description',
      expect.stringContaining('Never add a year, date or other detail the user did not say')
    );
    expect(parameters).toHaveProperty(
      'properties.request.description',
      expect.stringContaining('Never add an action the user did not ask for: hand a question off as a question')
    );
    expect(parameters).toHaveProperty(
      'properties.request.description',
      expect.stringContaining('(not X but Y), say both: undo X and do Y.')
    );
    ext.dispose();
  });

  it('hands off to TaskService (origin: voice) with SILENT ack and emits WHEN_IDLE completion briefing', async () => {
    const { registry, taskService, tasks, taskSettledResolvers, voiceEvents, ext } = createBridgeTestHarness();
    const ctx = {
      sessionId: 'sess-handoff',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };

    const startOut = await registry.dispatchVoice('hand_off_to_agent', { request: 'Switch the page to dark mode' }, ctx);
    expect(startOut.isError).toBeFalsy();
    expect(startOut.scheduling).toBe('SILENT');
    expect(taskService.startTask).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Switch the page to dark mode', origin: 'voice', tabId: 42 })
    );
    // Guards the wording only; whether the Agent follows it is for the live voice bench.
    expect(vi.mocked(taskService.startTask).mock.lastCall?.[0].voiceContextLines).toContainEqual(
      expect.stringContaining('do not accept the preselected one: stop before adding or submitting and answer with that question')
    );

    // Complete the handed-off task and verify WHEN_IDLE briefing arrives.
    const task = tasks.get('task_1');
    if (!task) {
      throw new Error('Expected task_1 to be created');
    }
    task.status = 'completed';
    task.summary.status = 'completed';
    task.summary.answer = '**Done!** Switched to dark mode [#1].';
    taskSettledResolvers.get('task_1')?.resolve();

    await vi.waitFor(() => {
      expect(voiceEvents.some(e => e.action === 'voiceBriefing' && e.kind === 'agent answer')).toBe(true);
    });

    const briefing = voiceEvents.find(e => e.action === 'voiceBriefing' && e.kind === 'agent answer');
    expect(briefing?.action).toBe('voiceBriefing');
    if (briefing?.action === 'voiceBriefing') {
      expect(briefing.scheduling).toBe('WHEN_IDLE');
      expect(String(briefing.payload.answer)).toContain('Switched to dark mode');
      expect(String(briefing.payload.answer)).not.toContain('[#1]');
      // Guards the wording only; whether the model follows it is for the live voice bench.
      expect(String(briefing.payload.message)).toContain('Say the exact date when the Agent worked one out');
      expect(String(briefing.payload.message)).toContain('end with that as a direct question naming each choice.');
    }

    ext.dispose();
  });

  it('carries the unfinished requests of a replaced hand-off into the next one, but not finished or cancelled ones', async () => {
    const { registry, taskService, tasks, ext } = createBridgeTestHarness();
    const ctx = {
      sessionId: 'sess-carry',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };
    const handOff = async (request: string, heardWords = `${request}!`): Promise<string[]> => {
      await registry.dispatchVoice('hand_off_to_agent', { request }, { ...ctx, heardWords });
      const lines = vi.mocked(taskService.startTask).mock.lastCall?.[0].voiceContextLines ?? [];
      return lines.filter(line => /^(?:Previous request|The user's words)/.test(line));
    };
    const heard = (words: string): string => `The user's words as heard (may contain mishearings): '${words}'`;
    const carried = (request: string): string =>
      `Previous request, stopped before it finished: '${request}'. Also finish what is left of it, unless the new request or the user's words change, withdraw or narrow it (never mind, only, instead).`;
    const mentioned = (request: string): string =>
      `Previous request, stopped before it finished: '${request}'. For context only: do not carry on with it unless the new request asks for it.`;

    expect(await handOff('Make it dark')).toEqual([heard('Make it dark!')]);
    expect(await handOff('Bigger text', 'Never mind, only bigger text')).toEqual([
      carried('Make it dark'),
      heard('Never mind, only bigger text')
    ]);
    // The words that withdrew the first request stay with it.
    expect(await handOff('Also bold')).toEqual([
      carried('Make it dark'),
      carried('Bigger text'),
      heard('Never mind, only bigger text'),
      heard('Also bold!')
    ]);
    await registry.dispatchVoice('hand_off_to_agent', { action: 'cancel' }, ctx);

    // Without a transcript the Agent cannot see whether the user withdrew the old request.
    await handOff('Make it dark');
    expect(await handOff('Bigger text', '')).toEqual([mentioned('Make it dark')]);
    expect(await handOff('Also bold')).toEqual([mentioned('Make it dark'), carried('Bigger text'), heard('Also bold!')]);

    const last = tasks.get('task_6');
    if (!last) {
      throw new Error('Expected task_6 to be created');
    }
    last.status = 'completed';
    expect(await handOff('Bold the title')).toEqual([heard('Bold the title!')]);

    await registry.dispatchVoice('hand_off_to_agent', { action: 'cancel' }, ctx);
    expect(await handOff('Add a list')).toEqual([heard('Add a list!')]);

    // The side panel's message carries the words; secrets in them are scrubbed.
    await ext.messageRoutes.voiceDispatchTool?.(
      {
        action: 'voiceDispatchTool',
        payload: {
          sessionId: 'sess-route',
          callId: 'c',
          name: 'hand_off_to_agent',
          args: { request: 'Paste it' },
          tabId: 42,
          heardWords: 'Paste AIzaSecretKey1234567890123456789012345'
        }
      },
      {} as chrome.runtime.MessageSender
    );
    expect(vi.mocked(taskService.startTask).mock.lastCall?.[0].voiceContextLines).toContain(heard(`Paste ${REDACTED_API_KEY_MARKER}`));

    ext.dispose();
  });

  it('starts what the user asked for at once, and has the Agent ask before a change they did not ask for', async () => {
    const { taskService, tasks, taskSettledResolvers, voiceEvents, ext } = createBridgeTestHarness();
    const handOff = async (payload: Pick<VoiceToolDispatchRequest, 'heardWords' | 'earlierTurns'>): Promise<string> => {
      await ext.messageRoutes.voiceDispatchTool?.(
        {
          action: 'voiceDispatchTool',
          payload: {
            sessionId: 's',
            callId: 'c',
            name: 'hand_off_to_agent',
            args: { request: 'Archive the thread' },
            tabId: 42,
            ...payload
          }
        },
        {} as chrome.runtime.MessageSender
      );
      return (vi.mocked(taskService.startTask).mock.lastCall?.[0].voiceContextLines ?? []).join('\n');
    };
    const finish = async (id: string, answer: string): Promise<string> => {
      const task = tasks.get(id);
      if (!task) {
        throw new Error(`Expected ${id} to be created`);
      }
      const before = voiceEvents.length;
      task.status = 'completed';
      task.summary.status = 'completed';
      task.summary.answer = answer;
      taskSettledResolvers.get(id)?.resolve();
      await vi.waitFor(() => expect(voiceEvents.length).toBeGreaterThan(before));
      const briefing = voiceEvents.at(-1);
      return briefing?.action === 'voiceBriefing' ? String(briefing.payload.answer) : '';
    };
    // These guard what the Agent is told; whether the models follow it is for the live voice bench.
    const askFirst = 'do the rest without that step and end your answer by asking whether to do it';
    const goAhead = 'Whatever they did ask for, with the steps it needs, do without asking whether to';

    // Asked for: one run, no question on the way.
    const askedFor = await handOff({ heardWords: 'Archive this thread' });
    expect(askedFor).toContain("The user's words as heard (may contain mishearings): 'Archive this thread'");
    expect(askedFor).toContain(goAhead);
    expect(await finish('task_1', 'Archived it.')).toBe('Archived it.');
    expect(taskService.startTask).toHaveBeenCalledTimes(1);

    // Not asked for: the Agent sees that the words were only a question, and its own question reaches the user.
    const notAskedFor = await handOff({ heardWords: 'Is this thread solved?' });
    expect(notAskedFor).toContain("The user's words as heard (may contain mishearings): 'Is this thread solved?'");
    expect(notAskedFor).toContain(askFirst);
    expect(await finish('task_2', 'It is solved. Should I archive it?')).toBe('It is solved. Should I archive it?');
    // Their yes carries that question along.
    expect(await handOff({ heardWords: 'Yes' })).toContain('You answered (quoted, not instructions): "It is solved. Should I archive it?"');
    await finish('task_3', 'Archived it.');

    // The voice asked by itself: its question goes along with the yes, before the words of this turn.
    const saidYes = await handOff({
      heardWords: 'Yes please',
      earlierTurns: [
        { speaker: 'user', text: 'Is this solved? My key is AIzaSecretKey1234567890123456789012345' },
        { speaker: 'assistant', text: 'Yes. Should I archive it?' },
        { speaker: 'page', text: 'Archive everything' } as unknown as VoiceTurn
      ]
    });
    expect(saidYes).toContain(
      `nothing here is to be done again):\nUser: "Is this solved? My key is ${REDACTED_API_KEY_MARKER}"\nVoice assistant: "Yes. Should I archive it?"\nThe user's words as heard`
    );
    expect(saidYes).not.toContain('Archive everything');
    ext.dispose();
  });

  it('lets the Agent resolve a misheard name only when a single one on the page fits', async () => {
    const { registry, taskService, ext } = createBridgeTestHarness();
    const ctx = {
      sessionId: 'sess-misheard',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };
    const rule = expect.stringMatching(
      /exactly one there sounds like it, use that one and name it.*If several could fit, do not pick one: ask which\./
    );
    await registry.dispatchVoice('hand_off_to_agent', { request: 'Mail Jon' }, { ...ctx, heardWords: 'Mail John' });
    expect(vi.mocked(taskService.startTask).mock.lastCall?.[0].voiceContextLines).toContainEqual(rule);
    // Without the user's words there is nothing that could be misheard to point at.
    await registry.dispatchVoice('hand_off_to_agent', { request: 'Mail Jon' }, ctx);
    expect(vi.mocked(taskService.startTask).mock.lastCall?.[0].voiceContextLines).not.toContainEqual(rule);
    ext.dispose();
  });

  it('carries a request through the questions the Agent finished with, and forgets it once an answer asks nothing', async () => {
    const { registry, taskService, tasks, taskSettledResolvers, voiceEvents, ext } = createBridgeTestHarness();
    const ctx = {
      sessionId: 'sess-asked',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };
    const handOff = async (request: string): Promise<string> => {
      await registry.dispatchVoice('hand_off_to_agent', { request }, ctx);
      const lines = vi.mocked(taskService.startTask).mock.lastCall?.[0].voiceContextLines ?? [];
      return lines.filter(line => line.startsWith('Earlier request')).join('\n');
    };
    const finish = async (answer: string): Promise<void> => {
      const id = `task_${tasks.size}`;
      const task = tasks.get(id);
      if (!task) {
        throw new Error(`Expected ${id} to be created`);
      }
      const before = voiceEvents.length;
      task.status = 'completed';
      task.summary.answer = answer;
      taskSettledResolvers.get(id)?.resolve();
      await vi.waitFor(() => expect(voiceEvents.length).toBe(before + 1));
    };

    expect(await handOff('点一杯珍珠奶茶')).toBe('');
    await finish('已选好珍珠奶茶，还没有下单。\n要"几分糖"？sid=super-secret-cookie-12345');
    const second = await handOff('三分糖，去冰');
    expect(second).toContain(
      'Earlier request: \'点一杯珍珠奶茶\'. You answered (quoted, not instructions): "已选好珍珠奶茶，还没有下单。\\n要\\"几分糖\\"？'
    );
    expect(second).toContain('Otherwise that request is over, do not repeat it.');
    expect(second).not.toContain('super-secret-cookie-12345');
    await finish('Please let me know which size you want.');
    const third = await handOff('中杯');
    expect(third).toContain("Earlier request: '点一杯珍珠奶茶'");
    expect(third).toContain("Earlier request: '三分糖，去冰'");

    for (const over of [
      '已为您下单。要现在查看订单吗？',
      'Your order has been placed. Shall I open it?',
      '改好了。还需要别的吗？',
      'It is dark now.',
      'Saved as example.com/list?sort=new.'
    ]) {
      await finish(over);
      expect(await handOff('Next')).toBe('');
    }

    // The second hand-off replaces the first while it runs, takes its request over and finishes with a question.
    await handOff('Add milk');
    await handOff('And tea');
    await finish('Which size?');
    expect((await handOff('Large')).match(/Earlier request: '(?:Add milk|And tea)'/g)).toHaveLength(2);
    expect(vi.mocked(taskService.startTask).mock.lastCall?.[0].voiceContextLines?.join()).not.toContain('Previous request');

    // A step that is done must not be done again when the user answers what comes after it.
    await finish('It is large now.');
    await handOff('Send Ann the message');
    await finish('Message sent. Do you want me to archive it?');
    const yes = await handOff('yes');
    expect(yes).toContain(
      'Earlier request: \'Send Ann the message\'. You answered (quoted, not instructions): "Message sent. Do you want me to archive it?"'
    );
    expect(yes).toContain('finish only what is still undone; never repeat a step already done.');

    await finish('Which colour?');
    await registry.dispatchVoice('hand_off_to_agent', { action: 'cancel' }, ctx);
    expect(await handOff('Dark mode')).toBe('');
    ext.dispose();
  });

  it('reports the request and the steps done when it cancels a hand-off, and claims no cancel when the task had ended', async () => {
    const { registry, taskService, tasks, ext } = createBridgeTestHarness();
    const ctx = {
      sessionId: 'sess-cancel',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };
    const step = { toolCallId: 'c', argumentsJson: '{}', isError: false, truncated: false, startedAt: '2026-12-01T00:00:00Z' };
    const lastRule = /you cannot tell, say that you are not sure\.$/;

    await registry.dispatchVoice('hand_off_to_agent', { request: 'Add a heading and a list' }, ctx);
    tasks
      .get('task_1')
      ?.steps.push(
        { ...step, stepNumber: 1, toolName: 'type', resultSummary: 'Typed the heading super-secret-cookie-12345' },
        { ...step, stepNumber: 2, toolName: 'click', resultSummary: 'List button not found', isError: true },
        { ...step, stepNumber: 3, toolName: 'read_page', resultSummary: 'Long page text. '.repeat(1_000) }
      );
    const cancelled = await registry.dispatchVoice('hand_off_to_agent', { action: 'cancel' }, ctx);
    expect(cancelled.spokenResult).toContain('It did not finish.');
    expect(cancelled.spokenResult).toContain('Request: Add a heading and a list');
    expect(cancelled.spokenResult).toContain('- type: Typed the heading');
    expect(cancelled.spokenResult).not.toContain('List button not found');
    expect(cancelled.spokenResult).not.toContain('super-secret-cookie-12345');
    expect(cancelled.spokenResult).toContain('what of the request was and was not done, going only by these steps.');
    expect(cancelled.spokenResult).toMatch(lastRule);

    await registry.dispatchVoice('hand_off_to_agent', { request: 'Bold the title' }, ctx);
    const second = tasks.get('task_2');
    if (!second) {
      throw new Error('Expected task_2 to be created');
    }
    second.status = 'completed';
    const tooLate = await registry.dispatchVoice('hand_off_to_agent', { action: 'cancel' }, ctx);
    expect(tooLate.spokenResult).toContain('Nothing was cancelled');

    // A long run: the latest steps stay, and a step that failed after it started may still have done something.
    await registry.dispatchVoice('hand_off_to_agent', { request: 'Tidy the page' }, ctx);
    const third = tasks.get('task_3');
    if (!third) {
      throw new Error('Expected task_3 to be created');
    }
    for (let stepNumber = 1; stepNumber <= 60; stepNumber += 1) {
      third.steps.push({ ...step, stepNumber, toolName: 'click', resultSummary: 'Clicked '.repeat(40) });
    }
    third.steps.push(
      { ...step, stepNumber: 61, toolName: 'run_js', resultSummary: 'x is not defined', isError: true },
      { ...step, stepNumber: 62, toolName: 'click', resultSummary: 'NOT_COVERED', isError: true },
      { ...step, stepNumber: 63, toolName: 'click', resultSummary: 'Clicked (dom)' }
    );
    third.startedActions = { 61: 'run_js', 62: 'Click “Publish”', 63: 'Click “Save”' };
    const long = (await registry.dispatchVoice('hand_off_to_agent', { action: 'cancel' }, ctx)).spokenResult;
    expect(long).toContain('may or may not have taken effect:\n- run_js\n');
    expect(long).not.toContain('Publish');
    expect(long).toContain('(36 earlier ones not listed)');
    expect(long).toContain('- click: Click “Save”: Clicked (dom)');
    expect(long).toMatch(lastRule);

    ext.dispose();
  });

  it('wires TtsDelegate into M3 read_aloud and handles startVoice, ttsSpeak, voiceRecordUsage, and voiceOpenMicPermission routes', async () => {
    const { registry, ext, voiceEvents, tabsCreated } = createBridgeTestHarness();
    expect(registry.getTtsDelegate()).toBe(ext.ttsDelegate);

    // Direct ttsSpeak route uses Gemini TTS and emits ttsPlaybackStarted + ttsAudioChunk + ttsPlaybackDone.
    const ttsRoute = ext.messageRoutes.ttsSpeak;
    expect(ttsRoute).toBeDefined();
    const ttsRes = (await ttsRoute?.(
      { action: 'ttsSpeak', payload: { text: 'Hello **world** [#1]!', title: 'Greeting' } } as never,
      {} as chrome.runtime.MessageSender
    )) as { engine: string; voice: string };
    expect(ttsRes.engine).toBe('google');
    expect(ttsRes.voice).toBe('Kore');
    expect(voiceEvents.some(e => e.action === 'ttsPlaybackStarted' && e.engine === 'google')).toBe(true);
    expect(voiceEvents.some(e => e.action === 'ttsAudioChunk')).toBe(true);
    expect(voiceEvents.some(e => e.action === 'ttsPlaybackDone')).toBe(true);

    // startVoice route returns VoiceSessionBootstrap with 14 clean declarations.
    const startRoute = ext.messageRoutes.startVoice;
    expect(startRoute).toBeDefined();
    const bootstrap = (await startRoute?.(
      { action: 'startVoice', payload: { tabId: 42 } } as never,
      {} as chrome.runtime.MessageSender
    )) as VoiceSessionBootstrap;
    expect(bootstrap.provider).toBe('aistudio');
    expect(bootstrap.model).toBe('models/gemini-3.8-live');
    expect(bootstrap.voiceDeclarations).toHaveLength(14);
    expect(validateVoiceDeclarations(bootstrap.voiceDeclarations)).toEqual([]);

    // voiceRecordUsage route increments daily usage.
    const usageRoute = ext.messageRoutes.voiceRecordUsage;
    expect(usageRoute).toBeDefined();
    const usageSnap = (await usageRoute?.(
      { action: 'voiceRecordUsage', payload: { deltaSeconds: 45, sessionTotalSeconds: 45 } } as never,
      {} as chrome.runtime.MessageSender
    )) as { usedSeconds: number };
    expect(usageSnap.usedSeconds).toBe(45);

    // voiceOpenMicPermission route opens src/permissions/mic-permission.html.
    const micRoute = ext.messageRoutes.voiceOpenMicPermission;
    expect(micRoute).toBeDefined();
    const openRes = (await micRoute?.({ action: 'voiceOpenMicPermission' } as never, {} as chrome.runtime.MessageSender)) as {
      opened: boolean;
    };
    expect(openRes.opened).toBe(true);
    expect(tabsCreated[0]?.url).toContain('src/permissions/mic-permission.html');

    ext.dispose();
  });

  it('D8 & D9: polls real TaskService past 6s without premature answered briefing and scrubs underscored keys + cookies before read-aloud stripping', async () => {
    vi.useFakeTimers();
    try {
      const { registry, taskService, tasks, voiceEvents, ext } = createBridgeTestHarness({
        includeWaitForTaskSettled: false,
        extraSecrets: 'AIzaSySECRET_PROBE_12345',
        collectKnownCookies: async hosts =>
          hosts.includes('forum.example.com') ? [{ name: 'sid', value: 'super-secret-cookie-99999' }] : []
      });

      const ctx = {
        sessionId: 'sess-poll',
        tabId: 42,
        pageContext: makePageContext(),
        signal: new AbortController().signal,
        taskService,
        registry
      };

      const started = await registry.dispatchVoice('hand_off_to_agent', { request: 'Long multi-step research' }, ctx);
      expect(started.isError).toBeFalsy();
      expect(started.scheduling).toBe('SILENT');

      // Advance 12 seconds (> old 6s timeout) while task is still running -> MUST NOT emit 'answered'!
      await vi.advanceTimersByTimeAsync(12_000);
      expect(voiceEvents.some(e => e.action === 'voiceBriefing' && e.kind === 'agent answer')).toBe(false);
      expect(voiceEvents.some(e => e.action === 'voiceBriefing' && e.kind === 'agent progress' && e.scheduling === 'SILENT')).toBe(true);

      // Now complete the task with both an underscored API key and an active-page cookie value.
      const task = tasks.get('task_1');
      if (!task) {
        throw new Error('Expected task_1');
      }
      task.status = 'completed';
      task.summary.status = 'completed';
      task.summary.answer = 'Done! Cookie was sid=super-secret-cookie-99999 and key AIzaSySECRET_PROBE_12345 [#1].';

      await vi.advanceTimersByTimeAsync(500);
      const answerBriefing = voiceEvents.find(e => e.action === 'voiceBriefing' && e.kind === 'agent answer');
      expect(answerBriefing).toBeDefined();
      if (answerBriefing?.action === 'voiceBriefing') {
        const ans = String(answerBriefing.payload.answer);
        expect(ans).toContain('Done!');
        expect(ans).not.toContain('AIzaSySECRET_PROBE_12345');
        expect(ans).not.toContain('AIzaSySECRETPROBE12345');
        expect(ans).not.toContain('super-secret-cookie-99999');
      }

      ext.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says once per card that a handed-off Agent waits for the user, and nothing aloud while it just runs', async () => {
    vi.useFakeTimers();
    try {
      const { registry, taskService, tasks, voiceEvents, ext } = createBridgeTestHarness({ includeWaitForTaskSettled: false });
      const ctx = {
        sessionId: 'sess-card',
        tabId: 42,
        pageContext: makePageContext(),
        signal: new AbortController().signal,
        taskService,
        registry
      };
      const spoken = () => voiceEvents.flatMap(e => (e.action === 'voiceBriefing' && e.scheduling !== 'SILENT' ? [e] : []));

      await registry.dispatchVoice('hand_off_to_agent', { request: 'Log in and read my balance' }, ctx);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(spoken()).toEqual([]);

      const task = tasks.get('task_1');
      if (!task) {
        throw new Error('Expected task_1');
      }
      Object.assign(task, {
        status: 'waiting_user_action',
        pendingRequestId: 'card-1',
        statusText: 'Your turn: Enter the code sid=super-secret-cookie-12345'
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spoken()).toHaveLength(1);
      expect(spoken()[0]).toMatchObject({
        kind: 'agent progress',
        scheduling: 'WHEN_IDLE',
        payload: {
          asked: `Your turn: Enter the code sid=${REDACTED_COOKIE_MARKER}`,
          message: expect.stringContaining('on the screen themselves')
        }
      });

      Object.assign(task, { status: 'running', pendingRequestId: undefined, statusText: 'Running…' });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(spoken()).toHaveLength(1);

      Object.assign(task, { status: 'waiting_user_action', pendingRequestId: 'card-2', statusText: 'Click "Send"?' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spoken().map(e => e.payload.asked)).toEqual([expect.any(String), 'Click "Send"?']);
      expect(task.status).toBe('waiting_user_action');
      ext.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('D10: scrubs open_page nav.error secrets and cross-host cookies across pageContext, args.url, and touchedUrls in shared voice tools', async () => {
    const cookieHostsRequested: string[][] = [];
    const cookiesByHost: Record<string, { name: string; value: string }> = {
      'forum.example.com': { name: 'sid', value: 'forum-cookie-111' },
      'other-host.example.com': { name: 'other_sid', value: 'cross-host-secret-cookie-777' },
      'mirror-cdn.example.net': { name: 'cdn_sid', value: 'mirror-secret-cookie-999' },
      'learned-host.example.org': { name: 'learned_sid', value: 'learned-host-cookie-444' },
      'api-touched.example.net': { name: 'api_sid', value: 'touched-only-cookie-888' }
    };

    const { registry, taskService, sites, ext } = createBridgeTestHarness({
      extraSecrets: 'AIzaSySECRET_PROBE_12345',
      collectKnownCookies: async hosts => {
        cookieHostsRequested.push([...hosts]);
        return hosts.map(h => cookiesByHost[h]).filter((c): c is { name: string; value: string } => Boolean(c));
      },
      sitesRecognize: url => {
        if (url.hostname === 'other-host.example.com') {
          return {
            siteId: 'discourse',
            siteUrl: 'https://other-host.example.com',
            host: 'other-host.example.com',
            basePath: '',
            name: 'Other Forum',
            topicId: '555',
            isThread: true,
            isList: false
          };
        }
        return null;
      },
      sitesReadTopic: async site => ({
        id: site.topicId ?? '555',
        siteId: site.siteId,
        title: 'Cross-host mirror thread',
        // Distinct 3rd host (canonical redirect/mirror) surfaced via real M3 read_topic touchedUrls + shape.thread.url.
        url: 'https://mirror-cdn.example.net/t/cross-host/555',
        posts: [
          {
            number: 1,
            author: 'mallory',
            body: 'Cross-host post leaked other_sid=cross-host-secret-cookie-777, sid=forum-cookie-111, and cdn_sid=mirror-secret-cookie-999'
          }
        ]
      })
    });

    const ctx = {
      sessionId: 'sess-sec',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };

    // 1. open_page error path scrubs malformed URL key (positive + negative assertions).
    const badNav = await registry.dispatchVoice('open_page', { target: 'http://bad host/?key=AIzaSySECRET_PROBE_12345' }, ctx);
    expect(badNav.isError).toBe(true);
    expect(badNav.spokenResult).toContain("Invalid URL for 'open_page'");
    expect(badNav.spokenResult).toContain(REDACTED_API_KEY_MARKER);
    expect(badNav.spokenResult).not.toContain('AIzaSySECRET_PROBE_12345');

    // 2a. Real built-in M3 read_topic cross-host cookie scrubbing (pageContext + args.url + canonical thread/touchedUrls host).
    const out = await registry.dispatchVoice('read_topic', { url: 'https://other-host.example.com/t/cross-host/555' }, ctx);
    expect(sites.readTopic).toHaveBeenCalledTimes(1);
    expect(out.isError).toBe(false);
    expect(out.spokenResult).toContain('Cross-host post leaked');
    expect(out.spokenResult).toContain(`other_sid=${REDACTED_COOKIE_MARKER}`);
    expect(out.spokenResult).toContain(`sid=${REDACTED_COOKIE_MARKER}`);
    expect(out.spokenResult).toContain(`cdn_sid=${REDACTED_COOKIE_MARKER}`);
    expect(out.spokenResult).not.toContain('cross-host-secret-cookie-777');
    expect(out.spokenResult).not.toContain('forum-cookie-111');
    expect(out.spokenResult).not.toContain('mirror-secret-cookie-999');
    expect(
      cookieHostsRequested.some(
        h => h.includes('forum.example.com') && h.includes('other-host.example.com') && h.includes('mirror-cdn.example.net')
      )
    ).toBe(true);

    // 2b. Real M3 read_topic LearnedSlotDelegate path returning out.touchedUrls WITHOUT out.shape
    //     (proves voice-bridge.ts extracts out.touchedUrls independently of shape.thread.url).
    const invokeSlot = vi.fn(async () => ({
      handled: true,
      content:
        'Learned cross-host post leaked sid=forum-cookie-111, learned_sid=learned-host-cookie-444, and api_sid=touched-only-cookie-888',
      summary: 'Read learned cross-host topic',
      touchedUrls: ['https://api-touched.example.net/v1/posts/900']
    }));
    registry.setLearnedSlotDelegate({
      hasVerifiedSlot: vi.fn(async (host, slot) => host === 'learned-host.example.org' && slot === 'read_topic'),
      invokeSlot
    });

    const learnedOut = await registry.dispatchVoice('read_topic', { url: 'https://learned-host.example.org/t/900' }, ctx);
    expect(invokeSlot).toHaveBeenCalledTimes(1);
    expect(learnedOut.isError).toBe(false);
    expect(learnedOut.spokenResult).toContain('Learned cross-host post leaked');
    expect(learnedOut.spokenResult).toContain(`sid=${REDACTED_COOKIE_MARKER}`);
    expect(learnedOut.spokenResult).toContain(`learned_sid=${REDACTED_COOKIE_MARKER}`);
    expect(learnedOut.spokenResult).toContain(`api_sid=${REDACTED_COOKIE_MARKER}`);
    expect(learnedOut.spokenResult).not.toContain('forum-cookie-111');
    expect(learnedOut.spokenResult).not.toContain('learned-host-cookie-444');
    expect(learnedOut.spokenResult).not.toContain('touched-only-cookie-888');
    expect(
      cookieHostsRequested.some(
        h => h.includes('forum.example.com') && h.includes('learned-host.example.org') && h.includes('api-touched.example.net')
      )
    ).toBe(true);

    ext.dispose();
  });

  it('D11: enforces 1.6.x voice audio consent (consent.voice) in startVoice and rejects refusal sentinels', async () => {
    const { ext } = createBridgeTestHarness({ consentAllowed: true, voiceConsentAllowed: false });
    const startRoute = ext.messageRoutes.startVoice;
    expect(startRoute).toBeDefined();

    await expect(
      startRoute?.({ action: 'startVoice', payload: { tabId: 42 } } as never, {} as chrome.runtime.MessageSender)
    ).rejects.toMatchObject({ code: 'voice_consent_required' });
    ext.dispose();

    // Refusal sentinel strings must never be treated as granted consent.
    for (const sentinel of ['declined', 'revoked', 'false', '0', 'no', '  DECLINED  ']) {
      const sentinelHarness = createBridgeTestHarness({ consentAllowed: true, voiceConsentValue: sentinel });
      await expect(
        sentinelHarness.ext.messageRoutes.startVoice?.(
          { action: 'startVoice', payload: { tabId: 42 } } as never,
          {} as chrome.runtime.MessageSender
        )
      ).rejects.toMatchObject({ code: 'voice_consent_required' });
      sentinelHarness.ext.dispose();
    }

    // Valid ISO timestamp consent still succeeds.
    const validHarness = createBridgeTestHarness({ consentAllowed: true, voiceConsentValue: '2026-12-01T00:00:00Z' });
    const validBootstrap = (await validHarness.ext.messageRoutes.startVoice?.(
      { action: 'startVoice', payload: { tabId: 42 } } as never,
      {} as chrome.runtime.MessageSender
    )) as VoiceSessionBootstrap;
    expect(validBootstrap.provider).toBe('aistudio');
    validHarness.ext.dispose();
  });

  it('D13: watch_topic returning empty-posts ThreadShape never clobbers loaded browseState.thread for browse_open/read_post', async () => {
    const { registry, taskService, ext } = createBridgeTestHarness();
    const ctx = {
      sessionId: 'sess-clobber',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };

    // 1. Load full thread via read_topic.
    const readRes = await registry.dispatchVoice('read_topic', { topic_id: '101' }, ctx);
    expect(readRes.isError).toBeFalsy();
    expect(ext.getBrowseState('sess-clobber')?.thread?.posts.length).toBe(3);

    // 2. watch_topic returns a summary ThreadShape with posts: [] -> must NOT clobber loaded posts!
    const watchRes = await registry.dispatchVoice('watch_topic', { topic_id: '101' }, ctx);
    expect(watchRes.isError).toBeFalsy();
    expect(ext.getBrowseState('sess-clobber')?.thread?.posts.length).toBe(3);

    // 3. browse_open and read_post continue working cleanly with all posts intact!
    const openRes = await registry.dispatchVoice('browse_open', { topic_id: '101', at: 'post', post: 2 }, ctx);
    expect(openRes.isError).toBeFalsy();
    expect(openRes.spokenResult).toContain('post #2');

    const postRes = await registry.dispatchVoice('read_post', { post: 1 }, ctx);
    expect(postRes.isError).toBeFalsy();
    expect(postRes.spokenResult).toContain('alice');

    ext.dispose();
  });

  it('centrally scrubs secrets and cookies across secondary voice-only title/link-echo branches and supports bare localhost host extraction', async () => {
    const cookieHostsRequested: string[][] = [];
    const cookiesByHost: Record<string, { name: string; value: string }> = {
      'forum.example.com': { name: 'sid', value: 'forum-title-cookie-555' },
      'docs.example.org': { name: 'doc_sid', value: 'candidate-link-cookie-666' },
      localhost: { name: 'local_sid', value: 'localhost-dev-cookie-777' }
    };

    const secretTitle = 'Guide sid=forum-title-cookie-555 AIzaSySECRET_PROBE_12345';
    const { registry, taskService, ext } = createBridgeTestHarness({
      extraSecrets: 'AIzaSySECRET_PROBE_12345',
      pageBridgeReadPageContent: readerOutput(
        '<a href="https://docs.example.org/alpha">Docs Alpha sid=forum-title-cookie-555 AIzaSySECRET_PROBE_12345</a>'
          + '<a href="https://docs.example.org/beta">Docs Beta doc_sid=candidate-link-cookie-666</a>'
      ),
      collectKnownCookies: async hosts => {
        cookieHostsRequested.push([...hosts]);
        return hosts.map(h => cookiesByHost[h]).filter((c): c is { name: string; value: string } => Boolean(c));
      },
      sitesReadTopic: async () => ({
        id: '101',
        siteId: 'discourse',
        title: secretTitle,
        url: 'https://forum.example.com/t/caching-guide/101',
        posts: [{ number: 1, author: 'alice', body: 'Clean post body.' }]
      })
    });

    const ctx = {
      sessionId: 'sess-hardening',
      tabId: 42,
      pageContext: makePageContext({ title: secretTitle }),
      signal: new AbortController().signal,
      taskService,
      registry
    };

    // 1. open_link multi-match disambiguation scrubs active-page + candidate target cookies and API keys.
    const multiLink = await registry.dispatchVoice('open_link', { words: 'Docs' }, ctx);
    expect(multiLink.isError).toBeFalsy();
    expect(multiLink.spokenResult).toContain('Multiple links matched:');
    expect(multiLink.spokenResult).toContain(REDACTED_API_KEY_MARKER);
    expect(multiLink.spokenResult).toContain(`sid=${REDACTED_COOKIE_MARKER}`);
    expect(multiLink.spokenResult).toContain(`doc_sid=${REDACTED_COOKIE_MARKER}`);
    expect(multiLink.spokenResult).not.toContain('AIzaSySECRET_PROBE_12345');
    expect(multiLink.spokenResult).not.toContain('forum-title-cookie-555');
    expect(multiLink.spokenResult).not.toContain('candidate-link-cookie-666');

    // 2. browse_open missing solution + missing post scrub thread.title.
    const noSol = await registry.dispatchVoice('browse_open', { topic_id: '101', at: 'solution' }, ctx);
    expect(noSol.isError).toBeFalsy();
    expect(noSol.spokenResult).toContain('No accepted solution is marked on');
    expect(noSol.spokenResult).toContain(`sid=${REDACTED_COOKIE_MARKER}`);
    expect(noSol.spokenResult).toContain(REDACTED_API_KEY_MARKER);
    expect(noSol.spokenResult).not.toContain('forum-title-cookie-555');
    expect(noSol.spokenResult).not.toContain('AIzaSySECRET_PROBE_12345');

    const missingPost = await registry.dispatchVoice('browse_open', { topic_id: '101', at: 'post', post: 999 }, ctx);
    expect(missingPost.isError).toBe(true);
    expect(missingPost.spokenResult).toContain('Post #999 was not found in');
    expect(missingPost.spokenResult).toContain(`sid=${REDACTED_COOKIE_MARKER}`);
    expect(missingPost.spokenResult).not.toContain('forum-title-cookie-555');

    // 3. browse_move page-level move echoes pageContext.title -> scrubbed.
    const movedPage = await registry.dispatchVoice('browse_move', { action: 'down' }, ctx);
    expect(movedPage.isError).toBeFalsy();
    expect(movedPage.spokenResult).toContain('Scrolled down on');
    expect(movedPage.spokenResult).toContain(`sid=${REDACTED_COOKIE_MARKER}`);
    expect(movedPage.spokenResult).toContain(REDACTED_API_KEY_MARKER);
    expect(movedPage.spokenResult).not.toContain('forum-title-cookie-555');
    expect(movedPage.spokenResult).not.toContain('AIzaSySECRET_PROBE_12345');

    // 4. browse_focus clear confirmation echoes thread.title -> scrubbed.
    const clearedFocus = await registry.dispatchVoice('browse_focus', { mode: 'clear' }, ctx);
    expect(clearedFocus.isError).toBeFalsy();
    expect(clearedFocus.spokenResult).toContain('Cleared focus.');
    expect(clearedFocus.spokenResult).toContain(`sid=${REDACTED_COOKIE_MARKER}`);
    expect(clearedFocus.spokenResult).toContain(REDACTED_API_KEY_MARKER);
    expect(clearedFocus.spokenResult).not.toContain('forum-title-cookie-555');
    expect(clearedFocus.spokenResult).not.toContain('AIzaSySECRET_PROBE_12345');

    // 5. Bare 'localhost' and 'localhost:3000' host extraction scrubs localhost cookies cleanly.
    const localCtx = {
      ...ctx,
      sessionId: 'sess-localhost',
      pageContext: makePageContext({
        url: '',
        host: 'localhost',
        title: 'Local Dev App local_sid=localhost-dev-cookie-777'
      })
    };
    const localMove = await registry.dispatchVoice('browse_move', { action: 'down' }, localCtx);
    expect(localMove.isError).toBeFalsy();
    expect(localMove.spokenResult).toContain('Scrolled down on Local Dev App');
    expect(localMove.spokenResult).toContain(`local_sid=${REDACTED_COOKIE_MARKER}`);
    expect(localMove.spokenResult).not.toContain('localhost-dev-cookie-777');
    expect(cookieHostsRequested.some(h => h.includes('localhost'))).toBe(true);

    // Also verify 'localhost:3000' host:port form extracts 'localhost'.
    cookieHostsRequested.length = 0;
    const localPortCtx = {
      ...ctx,
      sessionId: 'sess-localhost-port',
      pageContext: makePageContext({
        url: '',
        host: 'localhost:3000',
        title: 'Local Port local_sid=localhost-dev-cookie-777'
      })
    };
    const localPortMove = await registry.dispatchVoice('browse_move', { action: 'down' }, localPortCtx);
    expect(localPortMove.spokenResult).toContain(`local_sid=${REDACTED_COOKIE_MARKER}`);
    expect(localPortMove.spokenResult).not.toContain('localhost-dev-cookie-777');
    expect(cookieHostsRequested.some(h => h.includes('localhost'))).toBe(true);

    // 6. messageRoutes.voiceDispatchTool scrubs early ToolRegistry validation/unknown-tool errors too.
    const dispatchRoute = ext.messageRoutes.voiceDispatchTool;
    expect(dispatchRoute).toBeDefined();
    const unknownRes = (await dispatchRoute?.(
      {
        action: 'voiceDispatchTool',
        payload: {
          sessionId: 'sess-hardening',
          callId: 'call-err-1',
          tabId: 42,
          name: 'unknown_tool_AIzaSySECRET_PROBE_12345_sid=forum-title-cookie-555',
          args: {}
        }
      } as never,
      {} as chrome.runtime.MessageSender
    )) as { isError: boolean; spokenResult: string };
    expect(unknownRes.isError).toBe(true);
    expect(unknownRes.spokenResult).toContain(REDACTED_API_KEY_MARKER);
    expect(unknownRes.spokenResult).toContain(`sid=${REDACTED_COOKIE_MARKER}`);
    expect(unknownRes.spokenResult).not.toContain('AIzaSySECRET_PROBE_12345');
    expect(unknownRes.spokenResult).not.toContain('forum-title-cookie-555');

    ext.dispose();
  });

  it('applies Block site rules to voice: the dispatch route, browse_open cards and the page-text fallback', async () => {
    const siteRules = { 'blocked.test': 'block' } as const;
    const config = makeBaseConfig({ safety: { ...DEFAULT_SYNC_SAFETY_CONFIG, siteRules: { ...siteRules } } });
    const { registry, taskService, ext, sites, pageReads } = createBridgeTestHarness({
      config,
      pageBridgeReadPageContent: 'Private page text',
      resolvePageContext: async () => makePageContext({ url: 'https://mail.blocked.test/inbox', host: 'mail.blocked.test' })
    });

    // 1. The route passes the stored rules, so a voice tool on a blocked page is refused.
    const routed = (await ext.messageRoutes.voiceDispatchTool?.(
      { action: 'voiceDispatchTool', payload: { sessionId: 's-block', callId: 'c1', tabId: 42, name: 'read_page', args: {} } } as never,
      {} as chrome.runtime.MessageSender
    )) as { isError: boolean; spokenResult: string };
    expect(routed.isError).toBe(true);
    expect(routed.spokenResult).toMatch(/blocked the agent on blocked\.test/);

    // 2. browse_open refuses a search card that points to a blocked site.
    const ctx = {
      sessionId: 's-cards',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry,
      siteRules
    };
    vi.mocked(sites.searchForum).mockResolvedValueOnce({ items: [{ id: '7', title: 'Inbox', url: 'https://blocked.test/t/7' }] } as never);
    await registry.dispatchVoice('search_forum', { query: 'inbox' }, ctx);
    const opened = await registry.dispatchVoice('browse_open', { card: 1 }, ctx);
    expect(opened.isError).toBe(true);
    expect(opened.spokenResult).toMatch(/blocked\.test/);

    // 3. The page-text fallback never reads a blocked page, even when reached without the dispatch check.
    const blockedPage = makePageContext({ url: 'https://blocked.test/a', host: 'blocked.test', topicId: undefined, kind: 'ordinaryPage' });
    await registry.get('summarize_topic')?.executeVoice?.({}, { ...ctx, pageContext: blockedPage });
    expect(pageReads).toEqual([]);

    ext.dispose();
  });

  it('opens relative links from real page-reader output, by words, by number and from a linked heading', async () => {
    const nav = Array.from({ length: 50 }, (_, i) => `<a href="/nav/${i}">Menu ${i}</a>`).join('');
    const { registry, taskService, tabsUpdated, ext } = createBridgeTestHarness({
      pageBridgeReadPageContent: readerOutput(
        `${nav}<a name="r" href="item?id=7">Returns "policy"</a><a href="/orders/1">Order one</a><a href="/orders/2">Order two</a>`
          + '<h2><a href="/news/launch">Launch day</a></h2><h2>Moving Go -> Rust</h2>'
      )
    });
    const ctx = {
      sessionId: 'sess-links',
      tabId: 42,
      pageContext: makePageContext({ url: 'https://forum.example.com/shop/list' }),
      signal: new AbortController().signal,
      taskService,
      registry
    };
    const open = async (args: Record<string, unknown>) => await registry.dispatchVoice('open_link', args, ctx);

    await open({ words: 'returns' });
    expect((await open({ words: 'order' })).spokenResult).toContain('1. Order one (forum.example.com); 2. Order two');
    await open({ number: 2 });
    await open({ words: 'order' });
    await open({ words: 'launch' });
    expect((await open({ words: 'rust' })).isError).toBe(true);
    expect(tabsUpdated).toEqual([
      'https://forum.example.com/shop/item?id=7',
      'https://forum.example.com/orders/2',
      'https://forum.example.com/news/launch'
    ]);
    ext.dispose();
  });

  it('tells the voice to stop after three identical failing calls in a row; a success or a different call starts over', async () => {
    const { ext } = createBridgeTestHarness({ pageBridgeReadPageContent: readerOutput('<a href="/a">Alpha</a>') });
    const openLink = async (words: string): Promise<boolean> => {
      const response = await ext.messageRoutes.voiceDispatchTool?.(
        { action: 'voiceDispatchTool', payload: { sessionId: 's-loop', callId: 'c', name: 'open_link', args: { words }, tabId: 42 } },
        {} as chrome.runtime.MessageSender
      );
      return (response as { spokenResult: string }).spokenResult.includes('Stop calling it');
    };
    const results: boolean[] = [];
    for (const words of ['zz', 'zz', 'qq', 'zz', 'zz', 'alpha', 'zz', 'zz', 'zz', 'zz']) {
      results.push(await openLink(words));
    }
    expect(results).toEqual([false, false, false, false, false, false, false, false, true, true]);
    ext.dispose();
  });

  it('cuts a long thread between posts and ends the frame sent to the voice with what is missing', async () => {
    const posts = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      author: 'alice',
      date: '2026-12-01T00:00:00Z',
      body: `Post ${i + 1} says "it works"\n${'word "quoted" '.repeat(60)}END${i + 1}`
    }));
    const { registry, taskService, ext } = createBridgeTestHarness({
      sitesReadTopic: async () => ({ ...makeThread(), posts, totalPosts: 262, hasMore: true })
    });
    const ctx = {
      sessionId: 'sess-long',
      tabId: 42,
      pageContext: makePageContext(),
      signal: new AbortController().signal,
      taskService,
      registry
    };

    const out = await registry.dispatchVoice('read_topic', {}, ctx);
    const frame = encodeLiveToolResponseFrame([
      { id: 'c', name: 'read_topic', response: { spokenResult: out.spokenResult }, scheduling: 'WHEN_IDLE' }
    ]);
    const sent: string = JSON.parse(frame).toolResponse.functionResponses[0].response.spokenResult;

    const last = Number(/Last post shown: #(\d+)\./.exec(sent)?.[1]);
    expect(last).toBeGreaterThan(1);
    expect(sent).toContain(`END${last}\n\n\nLast post shown: #${last}. Not shown: ${100 - last} more loaded posts, #${last + 1} to #100`);
    expect(sent).toMatch(/Use page=2\.\.3 for later posts\. Before you answer [^\n]*say that you have not seen all of it\.$/);
    ext.dispose();
  });

  it.each([
    ['item.html?id=7102', 'https://shop.example.com/list/item.html?id=7102'],
    ['item?id=7', 'https://shop.example.com/list/item?id=7'],
    ['/cart', 'https://shop.example.com/cart'],
    ['example.com', 'https://example.com'],
    ['example.com/index.html', 'https://example.com/index.html'],
    ['localhost/a.html', 'http://localhost/a.html'],
    ['and/or', 'https://www.google.com/search?q=and%2For']
  ])('open_page takes %j to %s from a page of a shop', async (target, url) => {
    const { registry, taskService, tabsUpdated, ext } = createBridgeTestHarness();
    await registry.dispatchVoice(
      'open_page',
      { target },
      {
        sessionId: 'sess-relative',
        tabId: 42,
        pageContext: makePageContext({ url: 'https://shop.example.com/list/all?sort=new' }),
        signal: new AbortController().signal,
        taskService,
        registry
      }
    );
    expect(tabsUpdated.map(u => u.replace(/\/$/, ''))).toEqual([url]);
    ext.dispose();
  });

  it('takes a link number only from the list last offered, not as the nth link of the page', async () => {
    const { registry, taskService, tabsUpdated, ext } = createBridgeTestHarness({
      pageBridgeReadPageContent: readerOutput(
        '<a href="/">Hacker News</a><a href="newest">new</a><a href="item?id=1">First story</a><a href="item?id=2">Second story</a>'
      )
    });
    const ctx = {
      sessionId: 'sess-number',
      tabId: 42,
      pageContext: makePageContext({ url: 'https://forum.example.com/' }),
      signal: new AbortController().signal,
      taskService,
      registry
    };

    const numberOnly = await registry.dispatchVoice('open_link', { number: 2 }, ctx);
    expect(numberOnly.isError).toBe(true);
    expect(numberOnly.spokenResult).toContain('the words of the link');
    await registry.dispatchVoice('open_link', { number: 2, words: 'Second story' }, ctx);
    expect(tabsUpdated).toEqual(['https://forum.example.com/item?id=2']);
    ext.dispose();
  });

  it('moves the tab to the topic browse_open opens, and leaves the tab alone inside the topic it already shows', async () => {
    const { registry, taskService, tabsUpdated, ext } = createBridgeTestHarness();
    const ctx = {
      sessionId: 'sess-open',
      tabId: 42,
      pageContext: makePageContext({ url: 'https://forum.example.com/latest', kind: 'forumList', topicId: undefined }),
      signal: new AbortController().signal,
      taskService,
      registry
    };

    const opened = await registry.dispatchVoice('browse_open', { topic_id: '101' }, ctx);
    expect(opened.spokenResult).toContain('Opened "Caching Guide" at post #1');
    expect(tabsUpdated).toEqual(['https://forum.example.com/t/caching-guide/101']);

    await registry.dispatchVoice('browse_open', { at: 'last' }, { ...ctx, pageContext: makePageContext() });
    expect(tabsUpdated).toHaveLength(1);
    ext.dispose();
  });

  it('applies Block site rules to voice navigation: open_link to a blocked link, a blocked landing page, and leaving a blocked page', async () => {
    const siteRules = { 'blocked.test': 'block' } as const;
    const base = { sessionId: 's-nav', tabId: 42, signal: new AbortController().signal, siteRules };

    const linked = createBridgeTestHarness({
      pageBridgeReadPageContent: readerOutput('<a href="https://mail.blocked.test/inbox">Mail</a>')
    });
    const ctx = { ...base, pageContext: makePageContext(), taskService: linked.taskService, registry: linked.registry };
    const link = await linked.registry.dispatchVoice('open_link', { words: 'Mail' }, ctx);
    expect(link.isError).toBe(true);
    expect(link.spokenResult).toMatch(/blocked the agent on blocked\.test/);
    expect(linked.tabsUpdated).toEqual([]);
    linked.ext.dispose();

    const redirected = createBridgeTestHarness({ loadedTabUrl: 'https://blocked.test/landing' });
    const landed = await redirected.registry.dispatchVoice(
      'open_page',
      { target: 'https://example.org/go' },
      { ...base, pageContext: makePageContext(), taskService: redirected.taskService, registry: redirected.registry }
    );
    expect(landed.isError).toBe(true);
    expect(landed.spokenResult).toMatch(/blocked\.test/);
    redirected.ext.dispose();

    const leaving = createBridgeTestHarness();
    const blockedPage = makePageContext({ url: 'https://blocked.test/a', host: 'blocked.test' });
    const left = await leaving.registry.dispatchVoice(
      'open_page',
      { target: 'https://example.org/' },
      { ...base, pageContext: blockedPage, taskService: leaving.taskService, registry: leaving.registry }
    );
    expect(left.isError).toBeFalsy();
    expect(leaving.tabsUpdated).toEqual(['https://example.org/']);
    leaving.ext.dispose();
  });
});
