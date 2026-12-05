import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import {
  AgentHttpClient,
  type ChromeToolsApi,
  createInPageToolGroup,
  NETWORK_HOOK_SCRIPT_FILE,
  PAGE_BRIDGE_SCRIPT_FILE,
  buildRunJsWorldCsp,
  RUN_JS_RPC_TYPE,
  RunJsBridge,
  runJsWorldIdFor
} from '@/background/tools';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import type { AuditLogEntry, BroadcastEvent, PageStateSnapshot, ToolCall } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function makeSnapshot(overrides: Partial<PageStateSnapshot> = {}): PageStateSnapshot {
  return {
    url: 'https://example.com/article',
    textLength: 1000,
    documentHeight: 2000,
    isScrollable: true,
    linkCount: 20,
    formControlCount: 4,
    visibleImageCount: 3,
    pageErrorCount: 0,
    ...overrides
  };
}

async function createTestHarness(
  options: {
    chrome?: ChromeToolsApi;
    httpClient?: AgentHttpClient;
    runJsBridge?: RunJsBridge;
    supportsImageInput?: boolean;
    confirmBeforeWrites?: boolean;
    shareCookieValues?: boolean;
    capturePageSnapshot?: () => Promise<PageStateSnapshot | null>;
  } = {}
) {
  const storage = createFakeStorageHarness();
  const configStore = new ConfigStore({
    sync: storage.sync,
    local: storage.local,
    session: storage.session,
    onChanged: null
  });
  const db = new WukongDatabase({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
  const workspace = new WorkspaceStore({ db });
  const sites = createSiteRegistry();
  const providers = new ProviderRegistry({ configStore });
  const config = await configStore.loadConfig();

  const auditEntries: AuditLogEntry[] = [];
  const broadcasts: BroadcastEvent[] = [];
  const runJsBridge = options.runJsBridge ?? new RunJsBridge();

  const registry = new ToolRegistry();
  registry.registerGroup(
    createInPageToolGroup({
      chrome: options.chrome,
      httpClient: options.httpClient,
      runJsBridge,
      fullPageCaptureDelayMs: 0
    })
  );

  const ctx: ToolExecutionContext = {
    taskId: 'task-in-page-1',
    stepNumber: 1,
    tabId: 10,
    origin: 'typed',
    pageContext: {
      tabId: 10,
      url: 'https://example.com/article',
      title: 'Example Article',
      host: 'example.com',
      kind: 'ordinaryPage'
    },
    config,
    limits: {
      agentMode: (options.confirmBeforeWrites ?? true) ? 'ask' : 'auto',
      agentSaveScriptsWithoutAsking: false,
      agentShareCookieValues: options.shareCookieValues ?? false,
      agentPageToolsEnabled: true,
      developerMode: false,
      browserAgentMaxSteps: 30,
      browserAgentTruncationLimit: 20_000,
      agentMaxTopicReads: 5,
      agentReadLimit: 20_000,
      forumContextLimit: 50_000,
      summaryBatchLimit: 55_000
    },
    signal: new AbortController().signal,
    budget: { topicReadsUsed: 0, maxTopicReads: 5 },
    supportsImageInput: options.supportsImageInput ?? true,
    db,
    configStore,
    workspace,
    providers,
    sites,
    askConfirmation: vi.fn(async () => true),
    authorizeProvider: vi.fn(async () => undefined),
    recordAudit: vi.fn(async entry => {
      auditEntries.push(entry);
    }),
    broadcast: vi.fn(async event => {
      broadcasts.push(event);
    }),
    collectKnownSecrets: () => ['sk-secret-api-key-1234567890'],
    collectKnownCookies: async () => [{ name: 'sid', value: 'super-secret-cookie-value' }],
    capturePageSnapshot: options.capturePageSnapshot
  };

  return {
    registry,
    ctx,
    workspace,
    db,
    configStore,
    auditEntries,
    broadcasts,
    runJsBridge,
    cleanup: async () => {
      configStore.dispose();
      await db.close();
    }
  };
}

function makeCall(name: string, args: Record<string, unknown>): ToolCall {
  return { id: `call-${name}`, name, arguments: args };
}

describe('F11 In-Page Agent Tools', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('read_page maps max_length -> maxChars, auto-injects page-bridge.js, and scrubs save_to', async () => {
    let injected = false;
    const executeScript = vi.fn(async () => {
      injected = true;
      return [{ result: true }];
    });
    const sendMessage = vi.fn(async (_tabId: number, rawMsg: unknown) => {
      const msg = rawMsg as { action: string; payload?: Record<string, unknown> };
      if (!injected) {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
      if (msg.action === 'pageBridge.ping') {
        return { success: true, data: { ready: true } };
      }
      if (msg.action === 'pageBridge.readPage') {
        expect(msg.payload).toEqual({ mode: 'text', selector: 'main', maxChars: 1200 });
        return {
          success: true,
          data: {
            url: 'https://example.com/article',
            title: 'Example Article',
            lang: 'en',
            mode: 'text',
            content: 'Article body with sk-secret-api-key-1234567890 and sid=super-secret-cookie-value',
            truncated: false,
            totalChars: 80,
            linksCount: 2,
            snapshot: makeSnapshot()
          }
        };
      }
      return { success: false, error: 'unexpected' };
    });

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/article', active: true })),
        sendMessage
      },
      scripting: { executeScript }
    };

    const h = await createTestHarness({ chrome: chromeApi });
    cleanups.push(h.cleanup);

    const dispatched = await h.registry.dispatch(
      makeCall('read_page', { mode: 'text', selector: 'main', max_length: 1200, save_to: 'notes/article.txt' }),
      h.ctx
    );

    expect(dispatched.result.isError).toBe(false);
    expect(executeScript).toHaveBeenCalledWith({
      target: { tabId: 10 },
      files: [PAGE_BRIDGE_SCRIPT_FILE]
    });
    expect(dispatched.result.savedPath).toBe('notes/article.txt');
    expect(dispatched.result.content).toContain('Tool note (from WukongMind, trusted):');

    const stored = await h.workspace.readFile('notes/article.txt');
    expect(stored.content).not.toContain('sk-secret-api-key-1234567890');
    expect(stored.content).not.toContain('super-secret-cookie-value');
    expect(stored.content).toContain('[REDACTED_API_KEY]');
    expect(stored.content).toContain('[cookie]');
  });

  it('read_page interactive mode reaches the bridge and its lines come back wrapped as untrusted page content', async () => {
    const sendMessage = vi.fn(async (_tabId: number, rawMsg: unknown) => {
      const msg = rawMsg as { action: string; payload?: Record<string, unknown> };
      if (msg.action === 'pageBridge.ping') {
        return { success: true, data: { ready: true } };
      }
      expect(msg.payload).toEqual({ mode: 'interactive' });
      return {
        success: true,
        data: {
          url: 'https://example.com/article',
          title: 'Example Article',
          lang: 'en',
          mode: 'interactive',
          content: '[1]<button aria-label=Submit>Submit />',
          truncated: false,
          totalChars: 38,
          linksCount: 0,
          snapshot: makeSnapshot(),
          refScope: 'scope-1'
        }
      };
    });
    const chromeApi: ChromeToolsApi = {
      tabs: { get: vi.fn(async () => ({ id: 10, url: 'https://example.com/article', active: true })), sendMessage }
    };
    const h = await createTestHarness({ chrome: chromeApi });
    cleanups.push(h.cleanup);

    const dispatched = await h.registry.dispatch(makeCall('read_page', { mode: 'interactive' }), h.ctx);
    expect(dispatched.result.isError).toBe(false);
    expect(dispatched.result.content).toContain('<untrusted_web_content tool="read_page">');
    expect(dispatched.result.content).toContain('[1]<button aria-label=Submit>Submit />');
    // The ref scope stays in the background (bridge response), never in the model's text.
    expect(dispatched.result.content).not.toContain('scope-1');
  });

  it('read_page rejects restricted chrome:// URLs', async () => {
    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'chrome://settings', active: true })),
        sendMessage: vi.fn()
      }
    };
    const h = await createTestHarness({ chrome: chromeApi });
    cleanups.push(h.cleanup);

    const dispatched = await h.registry.dispatch(makeCall('read_page', {}), h.ctx);
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toContain('restricted browser page');
  });

  it('run_js reports Allow User Scripts guidance when chrome.userScripts throws', async () => {
    const chromeApi: ChromeToolsApi = {
      runtime: { id: 'ext-123' },
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/article', active: true }))
      }
    };
    Object.defineProperty(chromeApi, 'userScripts', {
      configurable: true,
      get() {
        throw new Error('Allow User Scripts is disabled');
      }
    });

    const h = await createTestHarness({ chrome: chromeApi });
    cleanups.push(h.cleanup);

    const dispatched = await h.registry.dispatch(makeCall('run_js', { code: 'return 1 + 1;' }), h.ctx);
    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.content).toContain('Allow User Scripts');
    expect(dispatched.result.content).toContain('chrome://extensions/?id=ext-123');
  });

  it('run_js executes isolated world with worldId, supports nonce RPC wukong.files & wukong.fetch, enforces cross-tab & confirmBeforeWrites, and cleans up token', async () => {
    const configureWorld = vi.fn(async () => undefined);
    const runJsBridge = new RunJsBridge();
    let capturedToken = '';

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return new Response(`fetched:${url}`, { status: 200, headers: { 'content-type': 'text/plain' } });
    });
    const httpClient = new AgentHttpClient({ fetchImpl: mockFetch as typeof fetch });

    const execute = vi.fn(async (injection: { world?: string; worldId?: string; js?: Array<{ code?: string; file?: string }> }) => {
      expect(injection.world).toBe('USER_SCRIPT');
      expect(injection.worldId).toBe(await runJsWorldIdFor('https://example.com/article'));
      const firstJs = injection.js?.[0];
      const wrapped = firstJs && 'code' in firstJs ? (firstJs.code ?? '') : '';
      // Trailing // comment safety check: code must be followed by a newline before closing brace.
      expect(wrapped).toContain('// trailing comment\n');

      const tokenMatch = /const __wkToken = "([^"]+)"/.exec(wrapped);
      capturedToken = tokenMatch?.[1] ?? '';
      expect(capturedToken.length).toBeGreaterThan(10);

      // 1. Cross-tab RPC MUST be rejected.
      const wrongTab = await runJsBridge.dispatchRpc(
        { type: RUN_JS_RPC_TYPE, token: capturedToken, method: 'files.write', args: ['a.txt', 'hi'] },
        999
      );
      expect(wrongTab.ok).toBe(false);

      // 2. Same-tab wukong.files.write succeeds.
      const wrote = await runJsBridge.dispatchRpc(
        { type: RUN_JS_RPC_TYPE, token: capturedToken, method: 'files.write', args: ['notes/from-js.txt', 'hello'] },
        10
      );
      expect(wrote.ok).toBe(true);

      // 3. Cross-site wukong.fetch refused in Ask mode.
      const crossSite = await runJsBridge.dispatchRpc(
        { type: RUN_JS_RPC_TYPE, token: capturedToken, method: 'fetch', args: ['https://other-site.org/data'] },
        10
      );
      expect(crossSite.ok).toBe(false);
      if (!crossSite.ok) {
        expect(crossSite.error).toContain('without asking the user first');
      }

      // 4. Same-site wukong.fetch succeeds and emits a fetch audit entry.
      const sameSiteRes = await runJsBridge.dispatchRpc(
        { type: RUN_JS_RPC_TYPE, token: capturedToken, method: 'fetch', args: ['https://api.example.com/v1'] },
        10
      );
      expect(sameSiteRes.ok).toBe(true);

      return [{ result: { ok: true, isString: false, valueJson: '{"done":true}', consoleLines: ['[log] ok'] } }];
    });

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/article', active: true }))
      },
      userScripts: {
        getScripts: vi.fn(async () => []),
        configureWorld,
        execute
      }
    };

    const h = await createTestHarness({ chrome: chromeApi, httpClient, runJsBridge, confirmBeforeWrites: true });
    cleanups.push(h.cleanup);

    const dispatched = await h.registry.dispatch(makeCall('run_js', { code: 'return { done: true }; // trailing comment' }), h.ctx);

    expect(dispatched.result.isError).toBe(false);
    expect(configureWorld).toHaveBeenCalledWith({
      worldId: await runJsWorldIdFor('https://example.com/article'),
      messaging: true,
      csp: buildRunJsWorldCsp('https://example.com/article')
    });
    expect(dispatched.result.content).toContain('{"done":true}');
    expect(dispatched.result.content).toContain('Console:\n[log] ok');

    // Token MUST be disposed after completion.
    expect(runJsBridge.hasSession(capturedToken)).toBe(false);
    const afterDispose = await runJsBridge.dispatchRpc(
      { type: RUN_JS_RPC_TYPE, token: capturedToken, method: 'files.write', args: ['b.txt', 'nope'] },
      10
    );
    expect(afterDispose.ok).toBe(false);

    // Workspace file written & fetch audit entry recorded.
    const saved = await h.workspace.readFile('notes/from-js.txt');
    expect(saved.content).toBe('hello');
    expect(h.auditEntries.some(e => e.kind === 'fetch' && e.url === 'https://api.example.com/v1')).toBe(true);
  });

  it('run_js page world omits worldId, attaches pageWorldCSP note on CSP error, and supports PageFeedback', async () => {
    let snapCall = 0;
    const execute = vi.fn(async (injection: { world?: string; worldId?: string }) => {
      expect(injection.world).toBe('MAIN');
      expect('worldId' in injection).toBe(false);
      return [{ result: { ok: false, error: 'EvalError: Refused to evaluate due to Content Security Policy', consoleLines: [] } }];
    });

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/article', active: true }))
      },
      userScripts: {
        getScripts: vi.fn(async () => []),
        execute
      }
    };

    const h = await createTestHarness({
      chrome: chromeApi,
      capturePageSnapshot: async () => {
        snapCall += 1;
        return snapCall === 1 ? makeSnapshot({ textLength: 1000 }) : makeSnapshot({ textLength: 100 });
      }
    });
    cleanups.push(h.cleanup);

    const dispatched = await h.registry.dispatch(makeCall('run_js', { code: 'return window.foo;', environment: 'page' }), h.ctx);

    expect(dispatched.result.isError).toBe(true);
    expect(dispatched.result.notes?.some(n => n.text.includes('Content Security Policy'))).toBe(true);
    expect(dispatched.result.pageFeedback?.isWarning).toBe(true);
    expect(dispatched.result.summary).toContain('Page may be broken');
  });

  it('inject_css applies stylesheet and attaches PageFeedback', async () => {
    const sendMessage = vi.fn(async (_tabId: number, rawMsg: unknown) => {
      const msg = rawMsg as { action: string; payload?: Record<string, unknown> };
      if (msg.action === 'pageBridge.ping') {
        return { success: true, data: { ready: true } };
      }
      if (msg.action === 'pageBridge.injectCss') {
        expect(msg.payload).toEqual({ css: 'body { color: #111; }', id: 'theme-fix' });
        return {
          success: true,
          data: { id: 'theme-fix', applied: true, method: 'adoptedStyleSheets', appliedRootCount: 2, usedFallback: false }
        };
      }
      return { success: false, error: 'unexpected' };
    });

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/article', active: true })),
        sendMessage
      }
    };

    let snapCalls = 0;
    const h = await createTestHarness({
      chrome: chromeApi,
      capturePageSnapshot: async () => {
        snapCalls += 1;
        return makeSnapshot({ pageErrorCount: snapCalls === 1 ? 0 : 1 });
      }
    });
    cleanups.push(h.cleanup);

    const dispatched = await h.registry.dispatch(makeCall('inject_css', { css: 'body { color: #111; }', id: 'theme-fix' }), h.ctx);

    expect(dispatched.result.isError).toBe(false);
    expect(dispatched.result.content).toContain("Applied stylesheet 'theme-fix' across 2 roots");
    expect(dispatched.result.pageFeedback?.changesNote).toContain('error');
  });

  it('wait_for supports pure sleep, maps ms -> timeoutMs for selectors, and rejects empty arguments', async () => {
    const sendMessage = vi.fn(async (_tabId: number, rawMsg: unknown) => {
      const msg = rawMsg as { action: string; payload?: Record<string, unknown> };
      if (msg.action === 'pageBridge.ping') {
        return { success: true, data: { ready: true } };
      }
      if (msg.action === 'pageBridge.waitFor') {
        expect(msg.payload).toEqual({ selector: '.loaded', timeoutMs: 2500 });
        return { success: true, data: { matched: true, timedOut: false, elapsedMs: 42 } };
      }
      return { success: false, error: 'unexpected' };
    });

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/article', active: true })),
        sendMessage
      }
    };

    const h = await createTestHarness({ chrome: chromeApi });
    cleanups.push(h.cleanup);

    // Missing both selector and ms -> error
    const missing = await h.registry.dispatch(makeCall('wait_for', {}), h.ctx);
    expect(missing.result.isError).toBe(true);

    // Pure sleep -> succeeds without calling page bridge
    const slept = await h.registry.dispatch(makeCall('wait_for', { ms: 5 }), h.ctx);
    expect(slept.result.isError).toBe(false);
    expect(slept.result.content).toContain('Waited');
    expect(sendMessage).not.toHaveBeenCalled();

    // Selector wait -> maps ms to timeoutMs
    const matched = await h.registry.dispatch(makeCall('wait_for', { selector: '.loaded', ms: 2500 }), h.ctx);
    expect(matched.result.isError).toBe(false);
    expect(matched.result.content).toContain("Matched selector '.loaded'");
  });

  it('screenshot enforces vision guard, strips data: prefix, caps full_page at 8 screens, and restores scroll in finally', async () => {
    const scrollPositions: Array<[number, number]> = [];
    const executeScript = vi.fn(async (injection: { args?: unknown[] }) => {
      if (!injection.args) {
        return [
          {
            result: {
              scrollWidth: 1200,
              scrollHeight: 12_000, // 12 screens -> capped at 8
              viewportWidth: 1200,
              viewportHeight: 1000,
              scrollX: 0,
              scrollY: 350,
              devicePixelRatio: 1
            }
          }
        ];
      }
      scrollPositions.push([Number(injection.args[0]), Number(injection.args[1])]);
      return [{ result: { scrollX: Number(injection.args[0]), scrollY: Number(injection.args[1]) } }];
    });
    const captureVisibleTab = vi.fn(async () => 'data:image/jpeg;base64,/9j/FAKEJPEGDATA==');

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, windowId: 1, url: 'https://example.com/article', active: true })),
        captureVisibleTab
      },
      scripting: { executeScript }
    };

    // 1. Vision OFF -> rejected cleanly
    const hNoVision = await createTestHarness({ chrome: chromeApi, supportsImageInput: false });
    cleanups.push(hNoVision.cleanup);
    const rejected = await hNoVision.registry.dispatch(makeCall('screenshot', { area: 'visible' }), hNoVision.ctx);
    expect(rejected.result.isError).toBe(true);
    expect(rejected.result.content).toContain('does not support image input');

    // 2. Visible capture strips data: prefix
    const hVision = await createTestHarness({ chrome: chromeApi, supportsImageInput: true });
    cleanups.push(hVision.cleanup);
    const vis = await hVision.registry.dispatch(makeCall('screenshot', { area: 'visible' }), hVision.ctx);
    expect(vis.result.isError).toBe(false);
    expect(vis.result.images).toEqual([{ mediaType: 'image/jpeg', data: '/9j/FAKEJPEGDATA==' }]);

    // 3. Full-page capture caps at 8 screens and restores original scrollY=350
    captureVisibleTab.mockClear();
    const full = await hVision.registry.dispatch(makeCall('screenshot', { area: 'full_page' }), hVision.ctx);
    expect(full.result.isError).toBe(false);
    expect(full.result.content).toContain('capped at 8 screen heights');
    expect(captureVisibleTab).toHaveBeenCalledTimes(8);
    expect(scrollPositions[scrollPositions.length - 1]).toEqual([0, 350]);
  });

  it('network_log maps url_filter & include_bodies, auto-injects network-hook.js in MAIN world, and redacts secrets', async () => {
    let hookInjected = false;
    const executeScript = vi.fn(async (injection: { files?: string[]; world?: string }) => {
      if (injection.files?.includes(NETWORK_HOOK_SCRIPT_FILE)) {
        expect(injection.world).toBe('MAIN');
        hookInjected = true;
      }
      return [{ result: true }];
    });
    const sendMessage = vi.fn(async (_tabId: number, rawMsg: unknown) => {
      const msg = rawMsg as { action: string; payload?: Record<string, unknown> };
      if (msg.action === 'pageBridge.ping') {
        return { success: true, data: { ready: true } };
      }
      if (msg.action === 'pageBridge.networkLog') {
        expect(msg.payload).toEqual({ urlFilter: '/api/', limit: 10, includeBodies: true });
        if (!hookInjected) {
          return { success: true, data: { available: false, entries: [] } };
        }
        return {
          success: true,
          data: {
            available: true,
            entries: [
              {
                id: 1,
                kind: 'fetch',
                method: 'GET',
                url: 'https://example.com/api/items',
                status: 200,
                ok: true,
                durationMs: 18,
                contentType: 'application/json',
                sizeBytes: 64,
                timestamp: 1000,
                responsePreview: '{"token":"sk-secret-api-key-1234567890","cookie":"super-secret-cookie-value"}'
              }
            ]
          }
        };
      }
      return { success: false, error: 'unexpected' };
    });

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/article', active: true })),
        sendMessage
      },
      scripting: { executeScript }
    };

    const h = await createTestHarness({ chrome: chromeApi });
    cleanups.push(h.cleanup);

    const dispatched = await h.registry.dispatch(makeCall('network_log', { url_filter: '/api/', limit: 10, include_bodies: true }), h.ctx);

    expect(dispatched.result.isError).toBe(false);
    expect(executeScript).toHaveBeenCalledWith({
      target: { tabId: 10 },
      files: [NETWORK_HOOK_SCRIPT_FILE],
      world: 'MAIN'
    });
    expect(dispatched.result.content).toContain('https://example.com/api/items');
    expect(dispatched.result.content).not.toContain('sk-secret-api-key-1234567890');
    expect(dispatched.result.content).not.toContain('super-secret-cookie-value');
  });

  it('D11: screenshot fails closed when supportsImageInput is undefined and stitches full_page tiles using clamped scrollY', async () => {
    const captureVisibleTab = vi.fn(async () => 'data:image/jpeg;base64,/9j/4AAQ');
    const executeScript = vi.fn(async (injection: { args?: unknown[] }) => {
      if (!injection.args) {
        return [
          {
            result: {
              scrollWidth: 1000,
              scrollHeight: 1500, // Not a multiple of viewportHeight (1000): max scrollY clamps to 500
              viewportWidth: 1000,
              viewportHeight: 1000,
              scrollX: 0,
              scrollY: 0,
              devicePixelRatio: 1
            }
          }
        ];
      }
      const requestedY = Number(injection.args[1]);
      const clampedY = Math.min(requestedY, 500);
      return [{ result: { scrollX: Number(injection.args[0]), scrollY: clampedY } }];
    });

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, windowId: 1, url: 'https://example.com/tall', active: true })),
        captureVisibleTab
      },
      scripting: { executeScript }
    };

    // 1. Fail-closed when supportsImageInput is undefined
    const hUndef = await createTestHarness({ chrome: chromeApi, supportsImageInput: false });
    cleanups.push(hUndef.cleanup);
    const ctxWithUndef = { ...hUndef.ctx, supportsImageInput: undefined };
    const rejected = await hUndef.registry.dispatch(makeCall('screenshot', { area: 'visible' }), ctxWithUndef);
    expect(rejected.result.isError).toBe(true);
    expect(rejected.result.content).toContain('does not support image input');
    expect(captureVisibleTab).not.toHaveBeenCalled();

    // 2. Clamped scrollY used as yOffsetCss during stitching (tile 0 at y=0, tile 1 at clamped y=500)
    const drawYCoords: number[] = [];
    const origOffscreenCanvas = globalThis.OffscreenCanvas;
    const origCreateImageBitmap = globalThis.createImageBitmap;
    class FakeOffscreenCanvas {
      readonly width: number;
      readonly height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return {
          drawImage: (_bmp: unknown, _x: number, y: number) => {
            drawYCoords.push(y);
          }
        };
      }
      async convertToBlob() {
        return new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
      }
    }
    (globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = FakeOffscreenCanvas;
    (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = async () => ({
      width: 1000,
      height: 1000,
      close: () => undefined
    });

    try {
      const hVision = await createTestHarness({ chrome: chromeApi, supportsImageInput: true });
      cleanups.push(hVision.cleanup);
      const stitched = await hVision.registry.dispatch(makeCall('screenshot', { area: 'full_page' }), hVision.ctx);
      expect(stitched.result.isError).toBe(false);
      expect(drawYCoords).toEqual([0, 500]);
    } finally {
      (globalThis as unknown as { OffscreenCanvas: unknown }).OffscreenCanvas = origOffscreenCanvas;
      (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap;
    }
  });
});
