import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { closeHttpServerCleanly } from '../fixtures/mock-web-server';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getExtensionOnlyErrors,
  getToolMessageByCallId,
  requireUserScriptsEnabled,
  routeExternalForumHostToMock,
  seedConfiguredAgent,
  waitForNetworkHookRegistration
} from '../helpers/scenario-helpers';
import { EXTENSION_PAGE_PATHS, TEST_IDS, goldRingLocator, settingsLocators, sidepanelLocators } from '../helpers/selectors';

let suite: MockSuite;

function assertNoExtensionErrors(harness: ExtensionHarness): void {
  const extErrors = getExtensionOnlyErrors(harness);
  expect(extErrors.pageErrors).toEqual([]);
  expect(extErrors.consoleErrors).toEqual([]);
}

function extractDeclaredToolNames(requestJson: unknown): string[] {
  if (!requestJson || typeof requestJson !== 'object') {
    return [];
  }
  const tools = (requestJson as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) {
    return [];
  }
  const names: string[] = [];
  for (const item of tools) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as { name?: unknown; function?: { name?: unknown } };
    if (typeof rec.function?.name === 'string') {
      names.push(rec.function.name);
    } else if (typeof rec.name === 'string') {
      names.push(rec.name);
    }
  }
  return names;
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  return (server.address() as AddressInfo).port;
}

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.beforeEach(() => {
  suite.resetAll();
});

test.afterAll(async () => {
  await suite.stop();
});

test.describe('F7 — Boundary & Security: 12 AI Providers, 3 Model Roles, Live Catalog & Wire Protocols', () => {
  test('T2-F07-01: Missing API key produces actionable inline error or unavailable guidance with zero outbound AI HTTP requests', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        secrets: {
          openai: { apiKey: '', baseUrl: `${suite.ai.origin}/v1` }
        },
        consentedProviders: ['openai'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      if ((await ui.composerInput.isVisible()) && (await ui.composerInput.isEnabled())) {
        await ui.composerInput.fill('Explain this page');
        if (await ui.composerSend.isEnabled()) {
          await ui.composerSend.click();
          await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 15_000 });
        }
      }

      expect(suite.ai.requests).toHaveLength(0);
      await expect(ui.root).toContainText(/api key|settings|configure|provider|model|key/i);
      const ringState = await ui.goldRing.getAttribute('data-state');
      expect(['unavailable', 'failed', 'idle']).toContain(ringState);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F07-02: HTTP 401, 429 (Retry-After), and 500 provider errors are explained cleanly in conversation without crashing or leaking secrets', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const secretKey = 'sk-err-secret-401429500';
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        secrets: {
          openai: { apiKey: secretKey, baseUrl: `${suite.ai.origin}/v1` }
        },
        consentedProviders: ['openai']
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ status: 401, errorBody: { error: { message: 'Invalid API key provided' } } });
      suite.ai.enqueueTurn({
        status: 429,
        headers: { 'Retry-After': '1' },
        errorBody: { error: { message: 'Rate limit exceeded' } }
      });
      suite.ai.enqueueTurn({ status: 500, errorBody: { error: { message: 'Upstream backend failure' } } });
      suite.ai.enqueueTurn({ textChunks: ['Recovered after transient errors.'] });

      await askInSidePanel(sp, 'Trigger 401');
      await expect(goldRingLocator(sp, 'failed')).toBeVisible({ timeout: 15_000 });
      await expect(ui.conversationList).toContainText(/401|key|auth|unauthorized/i);

      await askInSidePanel(sp, 'Trigger 429');
      await expect(goldRingLocator(sp, 'failed')).toBeVisible({ timeout: 15_000 });
      await expect(ui.conversationList).toContainText(/429|rate limit|too many|try again/i);

      await askInSidePanel(sp, 'Trigger 500');
      await expect(goldRingLocator(sp, 'failed')).toBeVisible({ timeout: 15_000 });
      await expect(ui.conversationList).toContainText(/500|server|unavailable|upstream|error/i);

      const domText = (await sp.locator('body').textContent()) ?? '';
      expect(domText).not.toContain(secretKey);

      await askAndWaitForDone(sp, 'Recover cleanly');
      await expect(ui.conversationList).toContainText('Recovered after transient errors.');

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F07-03: Non-vision model (o3-mini) omits screenshot tool from wire payload while vision model (gpt-4o-mini) includes it', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        roles: {
          agent: { providerId: 'openai', modelId: 'o3-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });

      const sp1 = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({ textChunks: ['Text-only reply.'] });
      await askAndWaitForDone(sp1, 'Inspect layout');

      const textOnlyTools = extractDeclaredToolNames(suite.ai.requests[0]?.json);
      expect(textOnlyTools).toContain('read_page');
      expect(textOnlyTools).not.toContain('screenshot');
      await sp1.close();

      await seedConfiguredAgent(harness, suite, {
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const sp2 = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({ textChunks: ['Vision reply.'] });
      await askAndWaitForDone(sp2, 'Inspect layout with vision');

      const visionTools = extractDeclaredToolNames(suite.ai.requests[1]?.json);
      expect(visionTools).toContain('read_page');
      expect(visionTools).toContain('screenshot');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F07-04: Chrome Built-in AI unavailable status and unsupported zh-CN language (NotSupportedError) degrade gracefully without crashing', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        consentedProviders: ['openai'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'chromeBuiltin', modelId: 'summarizer' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });

      const sw = await harness.getServiceWorker();

      // Case A: availability() returns 'unavailable' -> create() must never be called
      await sw.evaluate(() => {
        const g = globalThis as unknown as Record<string, unknown>;
        g.__wkSwAvailabilityCalled = false;
        g.__wkSwCreateCalled = false;
        g.Summarizer = {
          availability: async () => {
            g.__wkSwAvailabilityCalled = true;
            return 'unavailable';
          },
          create: async () => {
            g.__wkSwCreateCalled = true;
            throw new Error('Should not create when unavailable');
          }
        };
        g.LanguageModel = {
          availability: async () => {
            g.__wkSwAvailabilityCalled = true;
            return 'unavailable';
          },
          create: async () => {
            g.__wkSwCreateCalled = true;
            throw new Error('unavailable');
          }
        };
      });

      const spA = await harness.context.newPage();
      await spA.setViewportSize({ width: 440, height: 760 });
      await spA.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        w.Summarizer = {
          availability: async () => {
            w.__wkAvailabilityCalled = true;
            return 'unavailable';
          },
          create: async () => {
            w.__wkCreateCalled = true;
            throw new Error('Should not create when unavailable');
          }
        };
        w.LanguageModel = {
          availability: async () => {
            w.__wkAvailabilityCalled = true;
            return 'unavailable';
          },
          create: async () => {
            w.__wkCreateCalled = true;
            throw new Error('unavailable');
          }
        };
      });
      await spA.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await spA.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f07-builtin-unavail', name: 'summarize_topic', arguments: { text: 'Built-in unavailable fallback check.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Fallback summary text when built-in AI is unavailable.'] });
      suite.ai.enqueueTurn({ textChunks: ['Handled unavailable built-in AI cleanly.'] });

      await askInSidePanel(spA, 'Summarize with built-in AI unavailable');
      await expect(goldRingLocator(spA, 'working')).toBeHidden({ timeout: 20_000 });

      const swCaseAFlags = await sw.evaluate(() => ({
        availCalled: (globalThis as unknown as { __wkSwAvailabilityCalled?: unknown }).__wkSwAvailabilityCalled === true,
        createCalled: (globalThis as unknown as { __wkSwCreateCalled?: unknown }).__wkSwCreateCalled === true
      }));
      const spCaseAFlags = await spA.evaluate(() => ({
        availCalled: (window as unknown as { __wkAvailabilityCalled?: unknown }).__wkAvailabilityCalled === true,
        createCalled: (window as unknown as { __wkCreateCalled?: unknown }).__wkCreateCalled === true
      }));
      expect(swCaseAFlags.availCalled || spCaseAFlags.availCalled).toBe(true);
      expect(swCaseAFlags.createCalled || spCaseAFlags.createCalled).toBe(false);
      await spA.close();

      // Reset AI FIFO queue so Case B cannot consume any leftover turn from Case A
      suite.ai.reset();

      // Case B: zh-CN NotSupportedError caught cleanly without unhandled rejection
      await seedConfiguredAgent(harness, suite, {
        general: { locale: 'zh-CN', theme: 'light', developerMode: false, termsVersionAccepted: 1 },
        includeOpenAi: true,
        consentedProviders: ['openai'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'chromeBuiltin', modelId: 'summarizer' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const swB = await harness.getServiceWorker();
      await swB.evaluate(() => {
        const g = globalThis as unknown as Record<string, unknown>;
        g.__wkSwCreateCalled = false;
        g.Summarizer = {
          availability: async () => 'available',
          create: async () => {
            g.__wkSwCreateCalled = true;
            throw new DOMException('Unsupported language zh-CN', 'NotSupportedError');
          }
        };
      });

      const spB = await harness.context.newPage();
      await spB.setViewportSize({ width: 440, height: 760 });
      await spB.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        w.Summarizer = {
          availability: async () => 'available',
          create: async () => {
            w.__wkCreateCalled = true;
            throw new DOMException('Unsupported language zh-CN', 'NotSupportedError');
          }
        };
      });
      await spB.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await spB.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f07-builtin-zhcn', name: 'summarize_topic', arguments: { text: '中文测试段落。' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Fallback summary for zh-CN.'] });
      suite.ai.enqueueTurn({ textChunks: ['已处理语言不支持的情况。'] });

      await askInSidePanel(spB, '总结这段中文');
      await expect(goldRingLocator(spB, 'working')).toBeHidden({ timeout: 20_000 });

      const swCreateCalledB = await swB.evaluate(
        () => (globalThis as unknown as { __wkSwCreateCalled?: unknown }).__wkSwCreateCalled === true
      );
      const spCreateCalledB = await spB.evaluate(() => (window as unknown as { __wkCreateCalled?: unknown }).__wkCreateCalled === true);
      expect(swCreateCalledB || spCreateCalledB).toBe(true);
      await expect(sidepanelLocators(spB).conversationList).toContainText(
        /已处理语言不支持|Fallback summary for zh-CN|not supported|unsupported|fallback|unavailable/i
      );
      await spB.close();

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F07-05: Malformed SSE frames and abruptly truncated JSON streams settle cleanly without hanging Gold Ring or crashing SW', async () => {
    let requestCount = 0;
    const badSseServer = createServer((req, res) => {
      if (req.method === 'POST' && req.url?.includes('/v1/chat/completions')) {
        requestCount += 1;
        const turnNo = requestCount;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Access-Control-Allow-Origin': '*'
          });
          if (turnNo === 1) {
            res.write(
              `data: ${JSON.stringify({ id: 'mal-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Partial ' }, finish_reason: null }] })}\n\n`
            );
            res.write('data: {broken_json\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          } else if (turnNo === 2) {
            res.write('data: {"id":"cut","choices":[{"delta":{"content":"trun');
            setTimeout(() => {
              req.socket.destroy();
            }, 40);
          } else {
            res.write(
              `data: ${JSON.stringify({ id: 'ok-3', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Recovered cleanly.' }, finish_reason: null }] })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({ id: 'ok-3', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    let harness: ExtensionHarness | null = null;
    try {
      const badPort = await listenLoopback(badSseServer);
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        secrets: {
          openai: { apiKey: 'sk-bad-sse-key', baseUrl: `http://127.0.0.1:${badPort}/v1` }
        },
        consentedProviders: ['openai']
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // 1. Malformed SSE frame settles out of working
      await askInSidePanel(sp, 'Prompt 1 malformed SSE');
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 10_000 });
      const state1 = await sidepanelLocators(sp).goldRing.getAttribute('data-state');
      expect(['done', 'failed']).toContain(state1);

      // 2. Abrupt socket EOF settles cleanly without hanging SW
      await askInSidePanel(sp, 'Prompt 2 abrupt socket drop');
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 10_000 });
      const ping = await harness.sendMessage<SwResponse<{ ready: boolean }>>('ping', undefined, sp);
      expect(ping.success).toBe(true);

      // 3. Recovery prompt succeeds
      await askAndWaitForDone(sp, 'Prompt 3 recover');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Recovered cleanly.');

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      try {
        await harness?.close();
      } finally {
        await closeHttpServerCleanly(badSseServer);
      }
    }
  });

  test('T2-F07-06: Live model catalog HTTP 500 error in Settings degrades cleanly to an error (no stale hand-kept list) without wiping saved favorites or custom models', async () => {
    let modelsHits = 0;
    const errCatalogServer = createServer((req, res) => {
      if (req.method === 'GET' && req.url?.includes('/v1/models')) {
        modelsHits += 1;
        res.writeHead(500, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ error: { message: 'Catalog backend unavailable' } }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    let harness: ExtensionHarness | null = null;
    try {
      const errPort = await listenLoopback(errCatalogServer);
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        secrets: {
          openai: { apiKey: 'sk-catalog-500-key', baseUrl: `http://127.0.0.1:${errPort}/v1` }
        },
        consentedProviders: ['openai'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [{ providerId: 'openai', modelId: 'gpt-4o-mini' }],
          customModels: { openai: ['custom-kept-model'] }
        }
      });

      const settings = await harness.openSettings();
      await settingsLocators(settings).providerSelect.selectOption('openai');
      const refreshBtn = settings.getByRole('button', { name: /refresh models|load models|fetch models/i }).first();
      await expect(refreshBtn).toBeVisible();
      await refreshBtn.click();

      await expect.poll(() => modelsHits).toBeGreaterThanOrEqual(1);
      await settings.waitForTimeout(300);

      // Settings remains interactive with preserved favorites & customModels
      const syncRoles = await harness.readStorage<{
        wk_sync_roles?: {
          favorites?: Array<{ providerId?: string; modelId?: string }>;
          customModels?: Record<string, string[]>;
        };
      }>('sync', 'wk_sync_roles');

      expect(syncRoles.wk_sync_roles?.favorites).toEqual(
        expect.arrayContaining([expect.objectContaining({ providerId: 'openai', modelId: 'gpt-4o-mini' })])
      );
      expect(syncRoles.wk_sync_roles?.customModels?.openai).toContain('custom-kept-model');
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      try {
        await harness?.close();
      } finally {
        await closeHttpServerCleanly(errCatalogServer);
      }
    }
  });
});

test.describe('F8 — Boundary & Security: Content Scripts & DOM Page Bridges', () => {
  test('T2-F08-01: HTTP 404 (/status/404) and HTTP 500 (/status/500) error pages are read cleanly by read_page wrapped as untrusted content', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);

      const tab404 = await harness.openTargetTab(suite.web.url('/status/404'), { waitUntil: 'load' });
      const sp404 = await harness.openSidePanel(tab404.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f08-404', name: 'read_page', arguments: { mode: 'text' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read 404 page.'] });
      await askAndWaitForDone(sp404, 'Read this 404 page');

      const msg404 = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f08-404');
      expect(msg404).toBeDefined();
      expect(msg404 ?? '').toContain('<untrusted_web_content tool="read_page">');
      expect(msg404 ?? '').toMatch(/404 Not Found|Mock missing resource\./);

      const tab500 = await harness.openTargetTab(suite.web.url('/status/500'), { waitUntil: 'load' });
      const sp500 = await harness.openSidePanel(tab500.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f08-500', name: 'read_page', arguments: { mode: 'text' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read 500 page.'] });
      await askAndWaitForDone(sp500, 'Read this 500 page');

      const msg500 = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f08-500');
      expect(msg500).toBeDefined();
      expect(msg500 ?? '').toContain('<untrusted_web_content tool="read_page">');
      expect(msg500 ?? '').toMatch(/500 Internal Server Error|Mock server failure\./);

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F08-02: Strict CSP (/strict-csp) blocks inline script execution while inject_css via adoptedStyleSheets and read_page still work cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(suite.web.url('/strict-csp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f08-csp-runjs',
            name: 'run_js',
            arguments: {
              environment: 'page',
              code: "const s = document.createElement('script'); s.textContent = 'window.__cspInlineRan = true'; document.head.appendChild(s); return Boolean(window.__cspInlineRan);"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f08-csp-css',
            name: 'inject_css',
            arguments: {
              id: 'csp-safe-theme',
              css: 'body { background-color: rgb(20, 17, 14) !important; color: rgb(244, 238, 226) !important; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Inline script blocked by CSP; CSS applied cleanly.'] });

      // Injecting a script element runs code that could send data: Ask mode shows the card first.
      await askInSidePanel(sp, 'Test CSP page script and CSS');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const pageCheck = await tab.page.evaluate(() => ({
        inlineRan: Boolean((window as unknown as { __cspInlineRan?: unknown }).__cspInlineRan),
        sheetCount: document.adoptedStyleSheets.length,
        bodyBg: getComputedStyle(document.body).backgroundColor
      }));

      expect(pageCheck.inlineRan).toBe(false);
      expect(pageCheck.sheetCount).toBeGreaterThanOrEqual(1);
      expect(pageCheck.bodyBg).toBe('rgb(20, 17, 14)');
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F08-03: wait_for timing out on a nonexistent selector returns structured timeout without crashing or aborting the Agent loop', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f08-wait-timeout', name: 'wait_for', arguments: { selector: '#nonexistent-element-9999', ms: 400 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Element did not appear before timeout.'] });

      const startedAt = Date.now();
      await askAndWaitForDone(sp, 'Wait for nonexistent element');
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeGreaterThanOrEqual(350);
      expect(elapsedMs).toBeLessThan(10_000);

      const waitToolMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f08-wait-timeout');
      expect(waitToolMsg).toBeDefined();
      expect(waitToolMsg ?? '').toContain('<untrusted_web_content tool="wait_for">');
      expect(waitToolMsg ?? '').toContain('#nonexistent-element-9999');
      expect(waitToolMsg ?? '').toMatch(/timedOut|timeout|matched.*false|not found/i);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Element did not appear before timeout.');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F08-04: network_log caps ring buffer at 200 entries, evicts oldest traffic, redacts URL secrets, and never captures request headers or Set-Cookie', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      // Capture from page load needs the document-start hook, which is registered only in Developer Mode.
      await seedConfiguredAgent(harness, suite, { general: { developerMode: true } });
      await waitForNetworkHookRegistration(harness, true);

      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await tab.page.evaluate(async () => {
        for (let batchStart = 1; batchStart <= 223; batchStart += 25) {
          const batch: Array<Promise<Response>> = [];
          for (let seq = batchStart; seq < batchStart + 25 && seq <= 223; seq += 1) {
            batch.push(fetch(`/api/spa-data?seq=${seq}`));
          }
          await Promise.all(batch);
        }
        // The log lists entries in completion order and the tool result previews only the newest few, so the last two
        // requests go one after the other: seq=224 and seq=225 are then always the newest spa-data entries.
        await fetch('/api/spa-data?seq=224');
        await fetch('/api/spa-data?seq=225');
        await fetch('/cookies/echo?setResp=1&token=netLogSecretTok#access_token=netLogHashTok', {
          headers: {
            Authorization: 'Bearer netLogBearer999',
            'X-Client-Secret': 'netLogHdrSecret888'
          }
        });
      });

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f08-netlog-cap', name: 'network_log', arguments: { limit: 200, include_bodies: true } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Ring buffer verified.'] });

      await askAndWaitForDone(sp, 'Inspect network log ring buffer');

      const netLogMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f08-netlog-cap');
      expect(netLogMsg).toBeDefined();
      const toolText = netLogMsg ?? '';
      expect(toolText).toContain('seq=225');
      expect(toolText).toContain('seq=224');
      expect(toolText).not.toMatch(/seq=(?:1|2|3|4|5)(?:[^0-9]|$)/);

      const seqMatches = new Set(Array.from(toolText.matchAll(/seq=(\d+)/g), m => m[1]));
      expect(seqMatches.size).toBeLessThanOrEqual(200);

      for (const secret of [
        'netLogBearer999',
        'netLogHdrSecret888',
        'netLogSecretTok',
        'netLogHashTok',
        'wk_resp_secret',
        'never_expose_me'
      ]) {
        expect(toolText, `network_log leaked secret "${secret}"`).not.toContain(secret);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F08-05: PageFeedback emits trusted ToolNote warning when run_js drops >50% text/links/forms or breaks scrollability, and stays silent on benign run_js', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Control: benign read-only run_js produces NO false-positive PageFeedback warning
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f08-benign', name: 'run_js', arguments: { environment: 'isolated', code: 'return document.title;' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read title safely.'] });
      await askAndWaitForDone(sp, 'Read document title');

      const benignToolMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f08-benign');
      expect(benignToolMsg).toBeDefined();
      expect(benignToolMsg ?? '').not.toContain('The page may be broken');

      // Destructive run_js: collapses content, links, forms, and scrollability
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f08-destructive',
            name: 'run_js',
            arguments: {
              environment: 'isolated',
              code: "document.querySelector('header')?.remove(); document.querySelector('#article-form')?.remove(); document.querySelectorAll('.tall-section').forEach(el => el.remove()); document.body.style.minHeight='60px'; document.body.style.height='60px'; document.body.style.overflow='hidden'; return 'collapsed';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Detected broken page.'] });
      await askAndWaitForDone(sp, 'Collapse page layout');

      const destructiveToolMsg = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-f08-destructive');
      expect(destructiveToolMsg).toBeDefined();
      const destructiveText = destructiveToolMsg ?? '';
      const noteIdx = destructiveText.indexOf('Tool note (from WukongMind, trusted):');
      const openIdx = destructiveText.indexOf('<untrusted_web_content tool="run_js">');
      expect(noteIdx).toBeGreaterThan(-1);
      expect(openIdx).toBeGreaterThan(noteIdx);
      expect(destructiveText.slice(noteIdx, openIdx)).toMatch(/broken|dropped|scroll|links|form|text|height/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F9 — Boundary & Security: Built-in Forum Adapters & Request Governor', () => {
  test('T2-F09-01: Discourse 404 missing topic and 403 challenge responses are classified cleanly without crashing', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      suite.forum.injectFault({
        pathPattern: '/t/99999.json',
        status: 404,
        body: JSON.stringify({ errors: ['Not found'], error_type: 'not_found' })
      });
      suite.forum.injectFault({
        pathPattern: '/t/101.json',
        status: 403,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><head><title>Just a moment...</title></head><body><h1>Checking your browser</h1></body></html>'
      });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f09-404', name: 'read_topic', arguments: { topic_id: 99999 } },
          { id: 'tc-f09-403', name: 'read_topic', arguments: { topic_id: 101 } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Classified 404 missing topic and 403 challenge cleanly.'] });

      await askAndWaitForDone(sp, 'Read topics 99999 and 101');

      expect(suite.forum.requests.some(r => r.pathname === '/t/99999.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/t/101.json')).toBe(true);

      const tool404Msg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f09-404');
      const tool403Msg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f09-403');
      expect(tool404Msg).toBeDefined();
      expect(tool403Msg).toBeDefined();
      expect(tool404Msg ?? '').toMatch(/404|not found|missing/i);
      expect(tool403Msg ?? '').toMatch(/403|challenge|blocked|access|sign in|forbidden/i);
      expect(tool403Msg ?? '').not.toContain('<h1>Checking your browser</h1>');

      await expect(sidepanelLocators(sp).conversationList).toContainText('Classified 404 missing topic and 403 challenge cleanly.');
      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F09-02: WordPress plain ?rest_route= permalink is unsupported and out-of-range page=0 / page=99 are rejected', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);

      // Part A: Plain ?rest_route= WordPress site is NOT recognized as supported WordPress
      await harness.context.route('**/wp-plain/**', async route => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: `<!doctype html><html><head><title>Plain Permalink WP</title><link rel="https://api.w.org/" href="${suite.forum.origin}/wp-plain/?rest_route=/" /><link rel="shortlink" href="${suite.forum.origin}/wp-plain/?p=42" /></head><body class="single single-post postid-42"><article><h1>Plain WP</h1></article></body></html>`
        });
      });

      const plainTab = await harness.openTargetTab(suite.forum.url('/wp-plain/?p=42'), { waitUntil: 'load' });
      const spPlain = await harness.openSidePanel(plainTab.tabId);

      const ctxRes = await harness.sendMessage<SwResponse<{ adapter?: string | null }>>(
        'getPageContext',
        { tabId: plainTab.tabId },
        spPlain
      );
      expect(ctxRes.data?.adapter).not.toBe('wordpress');

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f09-wp-plain', name: 'read_topic', arguments: { topic_id: 42 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Plain WordPress permalink is unsupported.'] });
      await askAndWaitForDone(spPlain, 'Read plain WordPress post');

      expect(suite.forum.requests.some(r => r.url.includes('rest_route'))).toBe(false);
      const plainToolMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f09-wp-plain');
      expect(plainToolMsg).toBeDefined();
      expect(plainToolMsg ?? '').toMatch(/no reading tool|not supported|not a forum|read_page/i);

      // Part B: Pretty-permalink WordPress rejects out-of-range page=0 and page=99
      const wpTab = await harness.openTargetTab(suite.forum.url('/wp/2026/05/mock-wp-post/'), { waitUntil: 'load' });
      const spWp = await harness.openSidePanel(wpTab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f09-wp-p0', name: 'search_forum', arguments: { query: 'WordPress', page: 0 } },
          { id: 'tc-f09-wp-p99', name: 'search_forum', arguments: { query: 'WordPress', page: 99 } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected out-of-range WordPress pages.'] });
      await askAndWaitForDone(spWp, 'Search WordPress pages 0 and 99');

      const wpPage0Msg = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f09-wp-p0');
      const wpPage99Msg = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f09-wp-p99');
      expect(wpPage0Msg).toBeDefined();
      expect(wpPage99Msg).toBeDefined();
      expect(wpPage0Msg ?? '').toMatch(/invalid|page|1.*3|out of range|between|400|rest_post_invalid_page_number/i);
      expect(wpPage99Msg ?? '').toMatch(/invalid|page|1.*3|out of range|between|400|rest_post_invalid_page_number/i);
      expect(suite.forum.requests.some(r => r.pathname.includes('/wp-json/wp/v2/posts') && r.query.page?.[0] === '0')).toBe(false);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F09-03: Hacker News rejects non-numeric, leading-zero, and >12-digit item IDs before making any network call', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP news.ycombinator.com 127.0.0.1', 'MAP hn.algolia.com 127.0.0.1'],
      extraHostPermissions: [
        'http://news.ycombinator.com/*',
        'https://news.ycombinator.com/*',
        'http://hn.algolia.com/*',
        'https://hn.algolia.com/*'
      ]
    });
    try {
      await seedConfiguredAgent(harness, suite);
      await routeExternalForumHostToMock(harness.context, 'https://hn.algolia.com/**', suite.forum);

      const hnTab = await harness.openTargetTab(`http://news.ycombinator.com:${suite.forum.port}/item?id=42001`, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(hnTab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f09-hn-nan', name: 'read_topic', arguments: { topic_id: 'not-a-number' } },
          { id: 'tc-f09-hn-long', name: 'read_topic', arguments: { topic_id: '1234567890123' } },
          { id: 'tc-f09-hn-lead0', name: 'read_topic', arguments: { topic_id: '042001' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected all three malformed Hacker News item IDs.'] });

      await askAndWaitForDone(sp, 'Read three invalid HN item IDs');

      expect(suite.forum.requests.filter(r => r.pathname.startsWith('/api/v1/items/'))).toHaveLength(0);

      for (const callId of ['tc-f09-hn-nan', 'tc-f09-hn-long', 'tc-f09-hn-lead0']) {
        const hnToolMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, callId);
        expect(hnToolMsg, `Expected tool message for ${callId}`).toBeDefined();
        expect(hnToolMsg ?? '').toMatch(/invalid|numeric|digits|topic_id|error/i);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F09-04: Reddit anonymous 403 and login-html responses are classified as LOGIN_REQUIRED with sign-in guidance', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP www.reddit.com 127.0.0.1'],
      extraHostPermissions: ['http://www.reddit.com/*', 'https://www.reddit.com/*']
    });
    try {
      await seedConfiguredAgent(harness, suite);
      await routeExternalForumHostToMock(harness.context, 'https://www.reddit.com/**', suite.forum);

      const redditUrl = `http://www.reddit.com:${suite.forum.port}/r/testing/comments/1abc2de/mock_reddit_post/`;
      const tab = await harness.openTargetTab(redditUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Step 1: 403 response classified as LOGIN_REQUIRED
      suite.forum.setRedditAuthMode('403');
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f09-reddit-403', name: 'read_topic', arguments: { url: redditUrl } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Reddit requires sign-in (403).'] });
      await askAndWaitForDone(sp, 'Read Reddit post with 403');

      expect(suite.forum.requests.some(r => r.pathname.includes('/comments/1abc2de.json'))).toBe(true);
      const reddit403Msg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f09-reddit-403');
      expect(reddit403Msg).toBeDefined();
      expect(reddit403Msg ?? '').toMatch(/LOGIN_REQUIRED|sign in to reddit|log in to reddit/i);

      // Step 2: 200 HTML login form also classified as LOGIN_REQUIRED
      suite.forum.setRedditAuthMode('login-html');
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f09-reddit-html', name: 'search_forum', arguments: { query: 'mock', category: 'testing' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Reddit search requires sign-in (login HTML).'] });
      await askAndWaitForDone(sp, 'Search Reddit with login HTML');

      expect(suite.forum.requests.some(r => r.pathname.includes('/svc/shreddit/'))).toBe(true);
      const redditHtmlMsg = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-f09-reddit-html');
      expect(redditHtmlMsg).toBeDefined();
      expect(redditHtmlMsg ?? '').toMatch(/LOGIN_REQUIRED|sign in to reddit|log in to reddit/i);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F09-05: ForumRequestGovernor exhausts bounded retries on persistent 429 and 500 and surfaces a clean error', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { forumRateLimitingEnabled: true, forumRequestPace: 'fast' }
      });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Phase A: Persistent 429 with Retry-After: 1
      suite.forum.injectFault({ pathPattern: '/t/101.json', status: 429, retryAfterSeconds: 1 });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f09-gov-429', name: 'read_topic', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rate limit retries exhausted cleanly.'] });
      await askAndWaitForDone(sp, 'Read rate-limited topic 101');

      const reqs101 = suite.forum.requests.filter(r => r.pathname === '/t/101.json');
      expect(reqs101.length).toBeGreaterThanOrEqual(2);
      expect(reqs101.length).toBeLessThanOrEqual(6);
      const firstTs = reqs101[0]?.timestamp ?? 0;
      const secondTs = reqs101[1]?.timestamp ?? 0;
      expect(secondTs - firstTs).toBeGreaterThanOrEqual(900);
      const gov429Msg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f09-gov-429');
      expect(gov429Msg).toBeDefined();
      expect(gov429Msg ?? '').toMatch(/429|rate limit|too many requests|retry/i);

      // Phase B: Persistent 500 server failure
      suite.forum.clearFaults();
      suite.forum.injectFault({ pathPattern: '/t/102.json', status: 500 });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f09-gov-500', name: 'read_topic', arguments: { topic_id: 102 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Server 500 retries exhausted cleanly.'] });
      await askAndWaitForDone(sp, 'Read failing topic 102');

      const reqs102 = suite.forum.requests.filter(r => r.pathname === '/t/102.json');
      expect(reqs102.length).toBeGreaterThanOrEqual(2);
      expect(reqs102.length).toBeLessThanOrEqual(6);
      const gov500Msg = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-f09-gov-500');
      expect(gov500Msg).toBeDefined();
      expect(gov500Msg ?? '').toMatch(/500|server error|unavailable|failed/i);

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
