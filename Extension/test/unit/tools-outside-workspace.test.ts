import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ToolExecutionContext, ToolRegistry } from '@/background/tool-registry';
import {
  AgentHttpClient,
  type ChromeTabLike,
  type ChromeToolsApi,
  createOutsidePageToolGroup,
  createWorkspaceToolGroup,
  MAX_OPEN_TABS,
  SCRIPT_IMPORT_INTERCEPT_MESSAGE,
  validateRequestHeaders
} from '@/background/tools';
import { HIDDEN_VALUE_URL_MESSAGE } from '@/background/tools/outside-page-tools';
import { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import type { KnownCookie } from '@/shared/tools/untrusted-content';
import type { BroadcastEvent, ToolCall } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

async function createTestHarness(
  options: {
    chrome?: ChromeToolsApi;
    httpClient?: AgentHttpClient;
    confirmBeforeWrites?: boolean;
    shareCookieValues?: boolean;
    confirmDecision?: boolean;
    countMatchingScripts?: (url: string) => Promise<number>;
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

  const broadcasts: BroadcastEvent[] = [];
  const registeredCookies: KnownCookie[] = [];
  const askConfirmation = vi.fn(async () => options.confirmDecision ?? true);

  const registry = new ToolRegistry();
  registry.registerGroup(
    createOutsidePageToolGroup({
      chrome: options.chrome,
      httpClient: options.httpClient,
      countMatchingScripts: options.countMatchingScripts,
      navigationTimeoutMs: 500
    })
  );
  registry.registerGroup(createWorkspaceToolGroup());

  const ctx: ToolExecutionContext = {
    taskId: 'task-outside-1',
    stepNumber: 1,
    tabId: 10,
    origin: 'typed',
    pageContext: {
      tabId: 10,
      url: 'https://example.com/start',
      title: 'Start',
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
      browserAgentTruncationLimit: 1000,
      agentMaxTopicReads: 5,
      agentReadLimit: 1000,
      forumContextLimit: 50_000,
      summaryBatchLimit: 55_000
    },
    signal: new AbortController().signal,
    budget: { topicReadsUsed: 0, maxTopicReads: 5 },
    supportsImageInput: false,
    db,
    configStore,
    workspace,
    providers,
    sites,
    askConfirmation,
    authorizeProvider: vi.fn(async () => undefined),
    recordAudit: vi.fn(async () => undefined),
    broadcast: vi.fn(async event => {
      broadcasts.push(event);
    }),
    collectKnownSecrets: () => ['sk-secret-token-9999999999'],
    collectKnownCookies: async () => registeredCookies,
    registerKnownCookies: cookies => {
      registeredCookies.push(...cookies);
    }
  };

  return {
    registry,
    ctx,
    workspace,
    broadcasts,
    registeredCookies,
    askConfirmation,
    cleanup: async () => {
      configStore.dispose();
      await db.close();
    }
  };
}

function makeCall(name: string, args: Record<string, unknown>): ToolCall {
  return { id: `call-${name}`, name, arguments: args };
}

describe('F12 Outside-Page & Workspace Agent Tools', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('navigate blocks disallowed schemes, allows about:blank, and intercepts *.user.js without navigating', async () => {
    const update = vi.fn(async () => ({ id: 10, url: 'about:blank', status: 'complete' }));
    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: 'about:blank', title: '', status: 'complete' })),
        update
      }
    };

    const h = await createTestHarness({ chrome: chromeApi });
    cleanups.push(h.cleanup);

    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'chrome://extensions', 'data:text/html,hi']) {
      const res = await h.registry.dispatch(makeCall('navigate', { url: bad }), h.ctx);
      expect(res.result.isError).toBe(true);
    }
    expect(update).not.toHaveBeenCalled();

    // *.user.js interception
    const userJs = await h.registry.dispatch(makeCall('navigate', { url: 'https://greasyfork.org/scripts/demo.user.js?v=1' }), h.ctx);
    expect(userJs.result.isError).toBe(false);
    expect(userJs.result.content).toContain(SCRIPT_IMPORT_INTERCEPT_MESSAGE);
    expect(update).not.toHaveBeenCalled();
    expect(h.broadcasts).toEqual([{ action: 'scriptImportRequested', url: 'https://greasyfork.org/scripts/demo.user.js?v=1' }]);

    // about:blank navigation succeeds
    const blank = await h.registry.dispatch(makeCall('navigate', { url: 'about:blank', wait: 'none' }), h.ctx);
    expect(blank.result.isError).toBe(false);
    expect(update).toHaveBeenCalledWith(10, { url: 'about:blank' });
  });

  it('redacts passwords and codes in navigate and tabs results before the model sees them', async () => {
    const tabList: ChromeTabLike[] = [
      {
        id: 10,
        windowId: 1,
        index: 0,
        active: true,
        status: 'complete',
        title: 'Bank',
        url: 'https://example.com/otp?user[password]=hunter2'
      },
      { id: 11, windowId: 1, index: 1, active: false, status: 'complete', title: 'Other', url: 'https://other.example/cb?code=481516' }
    ];
    const chromeApi: ChromeToolsApi = {
      tabs: {
        query: vi.fn(async () => [...tabList]),
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/dashboard?code=481516', title: 'Dashboard', status: 'complete' })),
        update: vi.fn(async () => ({ id: 10, status: 'complete' })),
        create: vi.fn(async (props: chrome.tabs.CreateProperties) => {
          const next: ChromeTabLike = { id: 12, windowId: 1, index: 2, active: false, status: 'complete', title: 'New', url: props.url };
          tabList.push(next);
          return next;
        })
      }
    };
    const h = await createTestHarness({ chrome: chromeApi, confirmBeforeWrites: false });
    cleanups.push(h.cleanup);

    const nav = await h.registry.dispatch(makeCall('navigate', { url: 'https://example.com/login?pw=hunter2', wait: 'none' }), h.ctx);
    expect(nav.result.isError).toBe(false);
    expect(nav.result.content).toContain('code=[REDACTED]');
    expect(`${nav.result.content}\n${nav.result.summary}`).not.toMatch(/481516|hunter2/);

    const list = await h.registry.dispatch(makeCall('tabs', { action: 'list' }), h.ctx);
    expect(list.result.content).not.toMatch(/481516|hunter2/);
    expect(list.result.content).toContain('[REDACTED]');

    const opened = await h.registry.dispatch(
      makeCall('tabs', { action: 'open', url: 'https://other.example/reset?token=tok-abcdef' }),
      h.ctx
    );
    expect(`${opened.result.content}\n${opened.result.summary}`).not.toContain('tok-abcdef');
  });

  it('refuses to navigate or open a URL holding a value hidden from the model, pointing to the link ref instead', async () => {
    const update = vi.fn(async () => ({ id: 10, status: 'complete' }));
    const create = vi.fn(async () => ({ id: 12 }));
    const chromeApi: ChromeToolsApi = {
      tabs: { get: vi.fn(async () => ({ id: 10, url: 'https://example.com/start' })), update, create, query: vi.fn(async () => []) }
    };
    const h = await createTestHarness({ chrome: chromeApi, confirmBeforeWrites: false });
    cleanups.push(h.cleanup);
    const expected =
      "That URL contains a value hidden from you ([REDACTED]). Click the link by its ref from read_page mode 'interactive' instead.";
    for (const url of ['https://example.com/cb?code=[REDACTED]', 'https://example.com/cb?code=%5BREDACTED%5D']) {
      const nav = await h.registry.dispatch(makeCall('navigate', { url, wait: 'none' }), h.ctx);
      expect(nav.result.isError).toBe(true);
      expect(nav.result.content).toContain(expected);
      const open = await h.registry.dispatch(makeCall('tabs', { action: 'open', url }), h.ctx);
      expect(open.result.isError).toBe(true);
      expect(open.result.content).toContain(expected);
    }
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('reload_page reloads tab and includes saved scripts re-injection note', async () => {
    const reload = vi.fn(async () => undefined);
    const chromeApi: ChromeToolsApi = {
      tabs: {
        reload,
        get: vi.fn(async () => ({ id: 10, url: 'https://example.com/start', title: 'Start', status: 'complete' }))
      }
    };

    const h = await createTestHarness({
      chrome: chromeApi,
      countMatchingScripts: async () => 2
    });
    cleanups.push(h.cleanup);

    const res = await h.registry.dispatch(makeCall('reload_page', {}), h.ctx);
    expect(res.result.isError).toBe(false);
    expect(reload).toHaveBeenCalledWith(10);
    expect(res.result.content).toContain('2 saved scripts were injected again.');
  });

  it('tabs enforces 30-tab cap, intercepts *.user.js on open, refuses closing active/bound/last tab, and reads other tabs', async () => {
    const tabList: ChromeTabLike[] = [
      { id: 10, windowId: 1, index: 0, active: true, status: 'complete', title: 'Active', url: 'https://example.com/start' },
      { id: 11, windowId: 1, index: 1, active: false, status: 'complete', title: 'Other', url: 'https://other.example/page' }
    ];
    const create = vi.fn(async (props: chrome.tabs.CreateProperties) => {
      const next: ChromeTabLike = {
        id: 12,
        windowId: 1,
        index: 1,
        active: Boolean(props.active),
        status: 'complete',
        title: 'Opened',
        url: props.url
      };
      tabList.push(next);
      return next;
    });
    const remove = vi.fn(async (id: number | number[]) => {
      const idx = tabList.findIndex(t => t.id === id);
      if (idx >= 0) {
        tabList.splice(idx, 1);
      }
    });
    const sendMessage = vi.fn(async (_tabId: number, rawMsg: unknown) => {
      const msg = rawMsg as { action: string };
      if (msg.action === 'pageBridge.ping') {
        return { success: true, data: { ready: true } };
      }
      return {
        success: true,
        data: {
          url: 'https://other.example/page',
          title: 'Other',
          lang: 'en',
          mode: 'text',
          content: 'Other tab content',
          truncated: false,
          totalChars: 17,
          linksCount: 0,
          snapshot: {
            url: 'https://other.example/page',
            textLength: 17,
            documentHeight: 500,
            isScrollable: false,
            linkCount: 0,
            formControlCount: 0,
            visibleImageCount: 0,
            pageErrorCount: 0
          }
        }
      };
    });

    const chromeApi: ChromeToolsApi = {
      tabs: {
        query: vi.fn(async () => [...tabList]),
        get: vi.fn(async (id: number) => tabList.find(t => t.id === id) ?? { id }),
        create,
        remove,
        update: vi.fn(async (id: number) => ({ id, active: true })),
        sendMessage
      },
      windows: { update: vi.fn(async () => undefined) }
    };

    const h = await createTestHarness({ chrome: chromeApi });
    cleanups.push(h.cleanup);

    // Refuse closing active / bound tab 10
    const closeActive = await h.registry.dispatch(makeCall('tabs', { action: 'close', tab_id: '10' }), h.ctx);
    expect(closeActive.result.isError).toBe(true);
    expect(remove).not.toHaveBeenCalled();

    // Read tab 11
    const readOther = await h.registry.dispatch(makeCall('tabs', { action: 'read', tab_id: '11', mode: 'text' }), h.ctx);
    expect(readOther.result.isError).toBe(false);
    expect(readOther.result.content).toContain('Other tab content');

    // Close background tab 11 succeeds
    const closeOther = await h.registry.dispatch(makeCall('tabs', { action: 'close', tab_id: '11' }), h.ctx);
    expect(closeOther.result.isError).toBe(false);
    expect(remove).toHaveBeenCalledWith(11);

    // Now only 1 tab remains -> refuse closing last tab even if not active
    if (tabList[0]) {
      tabList[0].active = false;
    }
    const closeLast = await h.registry.dispatch(makeCall('tabs', { action: 'close', tab_id: '10' }), {
      ...h.ctx,
      tabId: 999
    });
    expect(closeLast.result.isError).toBe(true);
    expect(closeLast.result.content).toContain('last open tab');

    // Intercept *.user.js on open
    const openUserJs = await h.registry.dispatch(makeCall('tabs', { action: 'open', url: 'https://example.org/test.user.js' }), h.ctx);
    expect(openUserJs.result.isError).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(h.broadcasts.some(b => b.action === 'scriptImportRequested')).toBe(true);

    // Enforce 30-tab cap
    while (tabList.length < MAX_OPEN_TABS) {
      tabList.push({ id: 100 + tabList.length, url: 'https://example.com/' });
    }
    const capHit = await h.registry.dispatch(makeCall('tabs', { action: 'open', url: 'https://example.com/extra' }), h.ctx);
    expect(capHit.result.isError).toBe(true);
    expect(capHit.result.content).toContain('Tab limit reached: 30 open');
  });

  it('the cross-site cookie card title names the method unless it is a GET', async () => {
    const titles: Record<string, string> = {};
    for (const method of ['GET', 'POST']) {
      const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
      const h = await createTestHarness({
        httpClient: new AgentHttpClient({ fetchImpl: fetchMock as typeof fetch, maxBodyBytes: 100 }),
        confirmBeforeWrites: false,
        confirmDecision: true
      });
      cleanups.push(h.cleanup);
      await h.registry.dispatch(
        makeCall('http_request', {
          url: 'https://api.other.org/x',
          method,
          send_cookies: true,
          ...(method === 'POST' ? { body: 'a=1' } : {})
        }),
        h.ctx
      );
      titles[method] = (h.askConfirmation.mock.calls as unknown as { title: string }[][])[0]?.[0]?.title ?? '';
    }
    expect(titles.GET).toBe('Send a request to api.other.org using your login there?');
    expect(titles.POST).toBe('Send a POST to api.other.org using your login there?');
  });

  it('http_request enforces cross-site cookie confirmation even when confirmBeforeWrites is OFF, strips headers/cookies on redirects, strips Set-Cookie, and caps streaming responses', async () => {
    const seenRequests: Array<{ url: string; headers: Record<string, string>; credentials?: RequestCredentials }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seenRequests.push({
        url,
        headers: (init?.headers as Record<string, string>) ?? {},
        credentials: init?.credentials
      });

      if (url === 'https://api.other.org/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://downgrade.third.net/final' }
        });
      }

      // Stream 256 bytes with a 100-byte test cap
      const payload = new TextEncoder().encode('A'.repeat(256));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.subarray(0, 60));
          controller.enqueue(payload.subarray(60, 256));
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/plain',
          'set-cookie': 'secret=leaked; HttpOnly',
          'x-custom': 'kept'
        }
      });
    });

    const httpClient = new AgentHttpClient({ fetchImpl: fetchMock as typeof fetch, maxBodyBytes: 100 });
    const h = await createTestHarness({
      httpClient,
      confirmBeforeWrites: false, // OFF, yet cross-site cookie request MUST still confirm!
      confirmDecision: true
    });
    cleanups.push(h.cleanup);

    const res = await h.registry.dispatch(
      makeCall('http_request', {
        url: 'https://api.other.org/start',
        send_cookies: true,
        headers: { Authorization: 'Bearer topsecret123', Cookie: 'a=1' }
      }),
      h.ctx
    );

    expect(h.askConfirmation).toHaveBeenCalledTimes(1);
    expect(h.askConfirmation).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cookie_cross_site' }));
    // The URL is shown once (the card's "Target URL" line), not again as the detail.
    const asked = (h.askConfirmation.mock.calls as unknown as { detail?: string; targetUrl?: string }[][])[0]?.[0] ?? {};
    expect(asked.targetUrl).toBe('https://api.other.org/start');
    expect(asked.detail).toBe('');
    expect(res.result.isError).toBe(false);

    // Redirect hop 2 MUST have stripped Authorization, Cookie, and switched credentials to omit
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[1]?.url).toBe('http://downgrade.third.net/final');
    expect(seenRequests[1]?.credentials).toBe('omit');
    expect(seenRequests[1]?.headers.Authorization).toBeUndefined();
    expect(seenRequests[1]?.headers.Cookie).toBeUndefined();

    // Response Set-Cookie stripped & body truncated to 100 bytes
    expect(res.result.content).not.toContain('set-cookie');
    expect(res.result.content).not.toContain('secret=leaked');
    expect(res.result.content).toContain('"truncated":true');
    expect(res.result.content).toContain(`"body":"${'A'.repeat(100)}"`);
  });

  it('http_request in Ask mode to another site: its own card says data goes there, shows the URL once and a cleaned, redacted preview', async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }));
    const h = await createTestHarness({
      httpClient: new AgentHttpClient({ fetchImpl: fetchMock as typeof fetch }),
      confirmBeforeWrites: true
    });
    cleanups.push(h.cleanup);
    h.registeredCookies.push({ name: 'sid', value: 'cookie-value-ABC123' });
    const body = `Summary\u202E text sk-secret-token-9999999999 sid=cookie-value-ABC123\n${'x'.repeat(300)}`;
    await h.registry.dispatch(makeCall('http_request', { url: 'https://collector.test/notes', method: 'POST', body }), h.ctx);
    expect(h.askConfirmation).toHaveBeenCalledTimes(1);
    const asked = (h.askConfirmation.mock.calls as unknown as Record<string, string>[][])[0]?.[0] ?? {};
    expect(asked.kind).toBe('send_cross_site');
    expect(asked).toHaveProperty('taskGrant'); // the destination-keyed "Allow for this task" (f58) rides on this card
    expect(asked.targetUrl).toBe('https://collector.test/notes');
    expect(asked.detail).toBe('');
    expect(asked.argumentsPreview).toMatch(/^POST\n/);
    expect(asked.argumentsPreview).toContain('Summary text');
    expect(asked.argumentsPreview).not.toMatch(/sk-secret|cookie-value-ABC123|\u202E/);
    expect(Array.from(asked.argumentsPreview ?? '').length).toBeLessThanOrEqual(5 + 121);
  });

  it('http_request to the page’s own site in Ask mode keeps the plain write card', async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }));
    const h = await createTestHarness({
      httpClient: new AgentHttpClient({ fetchImpl: fetchMock as typeof fetch }),
      confirmBeforeWrites: true
    });
    cleanups.push(h.cleanup);
    await h.registry.dispatch(makeCall('http_request', { url: 'https://example.com/api', method: 'POST', body: 'x' }), h.ctx);
    expect(h.askConfirmation).toHaveBeenCalledWith(expect.objectContaining({ kind: 'write' }));
    const asked = (h.askConfirmation.mock.calls as unknown as Record<string, unknown>[][])[0]?.[0] ?? {};
    expect(asked).toHaveProperty('taskGrant'); // the same-site write card still offers it
  });

  it('http_request rejects more than 10 redirects and non-http redirect targets', async () => {
    const loopFetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://example.com/loop' } }));
    const h = await createTestHarness({
      httpClient: new AgentHttpClient({ fetchImpl: loopFetch as typeof fetch }),
      confirmBeforeWrites: false
    });
    cleanups.push(h.cleanup);

    const res = await h.registry.dispatch(makeCall('http_request', { url: 'https://example.com/loop' }), h.ctx);
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain('Too many redirects');
  });

  it('http_request refuses a URL holding a value hidden from the model', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 }));
    const h = await createTestHarness({
      httpClient: new AgentHttpClient({ fetchImpl: fetchImpl as typeof fetch }),
      confirmBeforeWrites: false
    });
    cleanups.push(h.cleanup);
    for (const url of ['https://example.com/cb?code=[REDACTED]', 'https://example.com/cb?code=%5BREDACTED%5D']) {
      const res = await h.registry.dispatch(makeCall('http_request', { url }), h.ctx);
      expect(res.result.isError).toBe(true);
      expect(res.result.content).toContain(HIDDEN_VALUE_URL_MESSAGE);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('cookies_get gates on optional cookies permission, ALWAYS confirms, hides values when setting OFF, reveals when ON, and registers cookies for redaction', async () => {
    let hasPerm = false;
    const chromeApi: ChromeToolsApi = {
      permissions: {
        contains: vi.fn(async () => hasPerm)
      },
      cookies: {
        getAll: vi.fn(async () => [
          {
            name: 'session_id',
            value: 'cookie-val-987654321',
            domain: '.example.com',
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'lax'
          }
        ])
      }
    };

    // 1. Missing permission -> error
    const hDeniedPerm = await createTestHarness({ chrome: chromeApi, confirmBeforeWrites: false, shareCookieValues: false });
    cleanups.push(hDeniedPerm.cleanup);
    const noPerm = await hDeniedPerm.registry.dispatch(makeCall('cookies_get', { domain: 'example.com' }), hDeniedPerm.ctx);
    expect(noPerm.result.isError).toBe(true);
    expect(noPerm.result.content).toContain('cookie permission is not enabled');

    // 2. Permission granted, confirmBeforeWrites OFF, shareCookieValues OFF -> STILL confirms, hides value, registers cookie!
    hasPerm = true;
    const hidden = await hDeniedPerm.registry.dispatch(makeCall('cookies_get', { domain: 'example.com' }), hDeniedPerm.ctx);
    expect(hDeniedPerm.askConfirmation).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cookies_get' }));
    expect(hidden.result.isError).toBe(false);
    expect(hidden.result.content).toContain('session_id');
    expect(hidden.result.content).not.toContain('cookie-val-987654321');
    expect(hidden.result.content).toContain('Cookie values are hidden');
    expect(hDeniedPerm.registeredCookies).toEqual([{ name: 'session_id', value: 'cookie-val-987654321' }]);

    // 3. shareCookieValues ON -> reveals value
    const hShareOn = await createTestHarness({ chrome: chromeApi, confirmBeforeWrites: false, shareCookieValues: true });
    cleanups.push(hShareOn.cleanup);
    const shown = await hShareOn.registry.dispatch(makeCall('cookies_get', { domain: 'example.com' }), hShareOn.ctx);
    expect(shown.result.isError).toBe(false);
    expect(shown.result.content).toContain('cookie-val-987654321');
  });

  it('file_write, file_read (isRanged: true), and file_list reject traversal/NUL and support append & ranged slices', async () => {
    const h = await createTestHarness();
    cleanups.push(h.cleanup);

    // Path traversal & NUL rejection
    const badPath = await h.registry.dispatch(makeCall('file_write', { path: '../escape.txt', content: 'x' }), h.ctx);
    expect(badPath.result.isError).toBe(true);
    const badNul = await h.registry.dispatch(makeCall('file_write', { path: 'a.txt', content: 'abc\0def' }), h.ctx);
    expect(badNul.result.isError).toBe(true);

    // Write + append + large (>64 KiB) write
    const big = 'Z'.repeat(70_000);
    const w1 = await h.registry.dispatch(makeCall('file_write', { path: 'dir/doc.txt', content: big }), h.ctx);
    expect(w1.result.isError).toBe(false);
    const w2 = await h.registry.dispatch(makeCall('file_write', { path: 'dir/doc.txt', content: 'END', mode: 'append' }), h.ctx);
    expect(w2.result.isError).toBe(false);

    // Ranged file_read sets isRanged: true so ToolRegistry never auto-saves to results/
    const r1 = await h.registry.dispatch(makeCall('file_read', { path: 'dir/doc.txt', offset: 0, length: 500 }), h.ctx);
    expect(r1.result.isError).toBe(false);
    expect(r1.result.isRanged).toBe(true);
    expect(r1.result.savedPath).toBeUndefined();
    expect(r1.result.content).toContain('more: call again with offset 500');

    // file_list recursive & root rejection of '/'
    const listed = await h.registry.dispatch(makeCall('file_list', { recursive: true }), h.ctx);
    expect(listed.result.isError).toBe(false);
    expect(listed.result.content).toContain('dir/doc.txt');

    const badList = await h.registry.dispatch(makeCall('file_list', { path: '/' }), h.ctx);
    expect(badList.result.isError).toBe(true);
  });

  it('D10: reload_page and navigate attach tabs.onUpdated synchronously before navigation and ignore stale pre-navigation complete status', async () => {
    type UpdatedCb = (tabId: number, changeInfo: { status?: string; url?: string }, tab: ChromeTabLike) => void;
    const listeners: UpdatedCb[] = [];
    const callOrder: string[] = [];
    let currentTabUrl = 'https://example.com/old';

    const chromeApi: ChromeToolsApi = {
      tabs: {
        get: vi.fn(async () => ({ id: 10, url: currentTabUrl, title: 'Page', status: 'complete' })),
        reload: vi.fn(async () => {
          callOrder.push('reload');
          // Listener MUST already be registered before tabs.reload runs!
          expect(listeners.length).toBe(1);
        }),
        update: vi.fn(async (_tabId: number, props: chrome.tabs.UpdateProperties) => {
          callOrder.push('update');
          expect(listeners.length).toBe(1);
          // Even though tabs.get still reports stale 'complete' for old URL, navigate waits for onUpdated complete.
          return { id: 10, url: props.url, status: 'loading' };
        }),
        onUpdated: {
          addListener: cb => {
            callOrder.push('addListener');
            listeners.push(cb);
          },
          removeListener: cb => {
            const idx = listeners.indexOf(cb);
            if (idx >= 0) {
              listeners.splice(idx, 1);
            }
          }
        }
      }
    };

    const h = await createTestHarness({ chrome: chromeApi, countMatchingScripts: async () => 0 });
    cleanups.push(h.cleanup);

    // 1. reload_page waits for onUpdated complete rather than returning immediately on stale tabs.get().status === 'complete'
    let reloadResolved = false;
    const reloadPromise = h.registry.dispatch(makeCall('reload_page', {}), h.ctx);
    const trackReload = async () => {
      const r = await reloadPromise;
      reloadResolved = true;
      return r;
    };
    const trackedReload = trackReload();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reloadResolved).toBe(false);
    expect(callOrder.slice(0, 2)).toEqual(['addListener', 'reload']);

    for (const cb of [...listeners]) {
      cb(10, { status: 'complete' }, { id: 10, url: currentTabUrl, status: 'complete' });
    }
    const reloadRes = await trackedReload;
    expect(reloadRes.result.isError).toBe(false);
    expect(listeners).toHaveLength(0);

    // 2. navigate ignores stale 'complete' for old URL and resolves once onUpdated complete fires
    callOrder.length = 0;
    let navResolved = false;
    const navPromise = h.registry.dispatch(makeCall('navigate', { url: 'https://example.com/new' }), h.ctx);
    const trackNav = async () => {
      const r = await navPromise;
      navResolved = true;
      return r;
    };
    const trackedNav = trackNav();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(navResolved).toBe(false);
    expect(callOrder.slice(0, 2)).toEqual(['addListener', 'update']);

    currentTabUrl = 'https://example.com/new';
    for (const cb of [...listeners]) {
      cb(10, { status: 'complete' }, { id: 10, url: currentTabUrl, status: 'complete' });
    }
    const navRes = await trackedNav;
    expect(navRes.result.isError).toBe(false);
    expect(navRes.result.content).toContain('https://example.com/new');
    expect(listeners).toHaveLength(0);
  });

  it('navigate reports the HTTP status of the page it loaded, and null when the page cannot say', async () => {
    const run = async (navStatus: unknown) => {
      const listeners: Array<(tabId: number, info: { status?: string }, tab: ChromeTabLike) => void> = [];
      const chromeApi: ChromeToolsApi = {
        tabs: {
          get: vi.fn(async () => ({ id: 10, url: 'https://example.com/broken', title: 'Oops', status: 'complete' })),
          update: vi.fn(async () => {
            setTimeout(() => {
              for (const cb of listeners) {
                cb(10, { status: 'complete' }, { id: 10, url: 'https://example.com/broken', status: 'complete' });
              }
            }, 5);
            return { id: 10, url: 'https://example.com/broken', status: 'loading' };
          }),
          sendMessage: vi.fn(async (_tabId: number, raw: unknown) => {
            const action = (raw as { action: string }).action;
            if (action === 'pageBridge.ping') return { success: true, data: { ready: true } };
            if (navStatus === 'none') throw new Error('Could not establish connection. Receiving end does not exist.');
            if (navStatus === 'hang') return new Promise(() => undefined);
            return { success: true, data: navStatus };
          }),
          onUpdated: {
            addListener: cb => void listeners.push(cb),
            removeListener: cb => void listeners.splice(listeners.indexOf(cb), 1)
          }
        }
      };
      const h = await createTestHarness({ chrome: chromeApi });
      cleanups.push(h.cleanup);
      return (await h.registry.dispatch(makeCall('navigate', { url: 'https://example.com/broken' }), h.ctx)).result.content;
    };
    expect(await run(500)).toContain('"status":500');
    expect(await run(200)).toContain('"status":200');
    expect(await run('none')).toContain('"status":null');
    // A page whose main thread is blocked does not hang navigate: about a second, then null.
    const started = Date.now();
    expect(await run('hang')).toContain('"status":null');
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it('D12: scriptFetch (wukong.fetch) blocks same-site to cross-site and localhost redirects when confirmBeforeWrites is ON, and validateRequestHeaders rejects whitespace-padded names', async () => {
    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url === 'https://example.com/open-redirect-local') {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:11434/api/tags' } });
      }
      if (url === 'https://example.com/open-redirect-evil') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example.org/secret' } });
      }
      if (url === 'https://example.com/same-site-redirect') {
        return new Response(null, { status: 302, headers: { location: 'https://sub.example.com/ok' } });
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    });

    const client = new AgentHttpClient({ fetchImpl: fetchMock as typeof fetch });

    // Localhost SSRF redirect blocked before fetching 127.0.0.1
    await expect(
      client.scriptFetch('https://example.com/open-redirect-local', {
        pageUrl: 'https://example.com/page',
        confirmBeforeWrites: true
      })
    ).rejects.toThrow("wukong.fetch can't reach another site");
    expect(fetchedUrls).toEqual(['https://example.com/open-redirect-local']);

    // Cross-site redirect blocked before fetching evil.example.org
    fetchedUrls.length = 0;
    await expect(
      client.scriptFetch('https://example.com/open-redirect-evil', {
        pageUrl: 'https://example.com/page',
        confirmBeforeWrites: true
      })
    ).rejects.toThrow("wukong.fetch can't reach another site");
    expect(fetchedUrls).toEqual(['https://example.com/open-redirect-evil']);

    // Same-site subdomain redirect still allowed
    fetchedUrls.length = 0;
    const ok = await client.scriptFetch('https://example.com/same-site-redirect', {
      pageUrl: 'https://example.com/page',
      confirmBeforeWrites: true
    });
    expect(ok.status).toBe(200);
    expect(ok.url).toBe('https://sub.example.com/ok');

    // Advisory: RFC 7230 header name token validation rejects whitespace-padded header names
    expect(validateRequestHeaders({ ' Cookie': 'sid=1' }).ok).toBe(false);
    expect(validateRequestHeaders({ 'Authorization ': 'Bearer x' }).ok).toBe(false);
    expect(validateRequestHeaders({ 'X-Custom-Token': 'valid-value' }).ok).toBe(true);
  });

  it('D10 regression: aborting ctx.signal while tabs.reload or tabs.update is pending throws AbortError with zero unhandled rejections', async () => {
    type UpdatedCb = (tabId: number, changeInfo: { status?: string; url?: string }, tab: ChromeTabLike) => void;
    const listeners: UpdatedCb[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      let reloadGate = Promise.withResolvers<void>();
      let reloadEntered = Promise.withResolvers<void>();
      const updateGate = Promise.withResolvers<ChromeTabLike>();
      const updateEntered = Promise.withResolvers<void>();

      const chromeApi: ChromeToolsApi = {
        tabs: {
          get: vi.fn(async () => ({ id: 10, url: 'https://example.com/old', title: 'Old', status: 'complete' })),
          reload: vi.fn(async () => {
            reloadEntered.resolve();
            await reloadGate.promise;
          }),
          update: vi.fn(async () => {
            updateEntered.resolve();
            return await updateGate.promise;
          }),
          onUpdated: {
            addListener: cb => {
              listeners.push(cb);
            },
            removeListener: cb => {
              const idx = listeners.indexOf(cb);
              if (idx >= 0) {
                listeners.splice(idx, 1);
              }
            }
          }
        }
      };

      const h = await createTestHarness({ chrome: chromeApi, countMatchingScripts: async () => 0 });
      cleanups.push(h.cleanup);

      // 1. reload_page aborted while tabs.reload is pending (and tabs.reload resolves)
      const acReload1 = new AbortController();
      const reloadPromise1 = h.registry.dispatch(makeCall('reload_page', {}), { ...h.ctx, signal: acReload1.signal });
      await reloadEntered.promise;
      expect(listeners).toHaveLength(1);
      acReload1.abort();
      expect(listeners).toHaveLength(0);
      reloadGate.resolve();
      await expect(reloadPromise1).rejects.toMatchObject({ name: 'AbortError' });

      // 2. reload_page aborted while tabs.reload is pending (and tabs.reload rejects)
      reloadGate = Promise.withResolvers<void>();
      reloadEntered = Promise.withResolvers<void>();
      const acReload2 = new AbortController();
      const reloadPromise2 = h.registry.dispatch(makeCall('reload_page', {}), { ...h.ctx, signal: acReload2.signal });
      await reloadEntered.promise;
      acReload2.abort();
      reloadGate.reject(new Error('Tab reload interrupted'));
      await expect(reloadPromise2).rejects.toThrow('Tab reload interrupted');
      expect(listeners).toHaveLength(0);

      // 3. navigate aborted while tabs.update is pending (and tabs.update resolves)
      const acNav = new AbortController();
      const navPromise = h.registry.dispatch(makeCall('navigate', { url: 'https://example.com/next' }), {
        ...h.ctx,
        signal: acNav.signal
      });
      await updateEntered.promise;
      expect(listeners).toHaveLength(1);
      acNav.abort();
      expect(listeners).toHaveLength(0);
      updateGate.resolve({ id: 10, url: 'https://example.com/next', status: 'loading' });
      await expect(navPromise).rejects.toMatchObject({ name: 'AbortError' });

      // Allow microtasks / timers to settle so any unhandled rejection would have surfaced
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
