import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getToolMessagesFromRequest,
  requireUserScriptsEnabled,
  routeExternalForumHostToMock,
  seedConfiguredAgent,
  waitForNetworkHookRegistration
} from '../helpers/scenario-helpers';
import { EXTENSION_PAGE_PATHS, goldRingLocator, chooseProvider, settingsLocators, sidepanelLocators } from '../helpers/selectors';

const ALL_12_PROVIDER_IDS = [
  'chromeBuiltin',
  'openrouter',
  'openai',
  'anthropic',
  'gemini',
  'vertexai',
  'groq',
  'xai',
  'deepseek',
  'nvidia',
  'ollama',
  'lmstudio'
] as const;

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.beforeEach(() => {
  suite.resetAll();
});

test.afterAll(async () => {
  await suite.stop();
});

test.describe('F7 — 12 AI Providers, 3 Model Roles, Live Catalog, Favorites & Wire Protocols', () => {
  test('T1-F07-01: Settings exposes all 12 AI providers and OpenRouter sends Bearer + X-Title/HTTP-Referer headers', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeOpenRouter: true,
        consentedProviders: ['openrouter']
      });

      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);
      const optionValues = await ui.providerSelect.locator('option').evaluateAll(opts => opts.map(o => (o as HTMLOptionElement).value));
      for (const providerId of ALL_12_PROVIDER_IDS) {
        expect(optionValues).toContain(providerId);
      }

      await chooseProvider(settings, 'openrouter');
      await ui.apiKeyInput.fill('sk-or-tier1-mock');
      const baseUrlInput = settings.getByLabel(/base url|endpoint/i).first();
      if (await baseUrlInput.isVisible().catch(() => false)) {
        await baseUrlInput.fill(`${suite.ai.origin}/v1`);
      }
      await ui.saveSettingsBtn.click();

      await harness.seedStorage({
        sync: {
          wk_sync_roles: {
            agent: { providerId: 'openrouter', modelId: 'moonshotai/kimi-k2' },
            summary: { providerId: 'openrouter', modelId: 'moonshotai/kimi-k2' },
            scripts: null,
            favorites: [],
            customModels: {}
          }
        }
      });

      suite.ai.enqueueTurn({ textChunks: ['OpenRouter ', 'chat ok.'] });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await askAndWaitForDone(sp, 'Hello OpenRouter');

      const orReq = suite.ai.requests.find(r => r.pathname === '/v1/chat/completions');
      expect(orReq).toBeDefined();
      expect(orReq?.authHeader).toBe('Bearer sk-or-tier1-mock');
      expect(orReq?.headers['x-title']).toBe('WukongMind');
      expect(orReq?.body).toContain('moonshotai/kimi-k2');
      await expect(sidepanelLocators(sp).conversationList).toContainText('OpenRouter chat ok.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F07-02: Agent, Summaries, and Scripts model roles route independently and Scripts falls back to Summaries when unset', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        includeOllama: true,
        consentedProviders: ['openai', 'anthropic'],
        safety: { agentSaveScriptsWithoutAsking: true },
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      // Part 1: Agent (OpenAI) vs Summaries (Anthropic) route independently
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-role-sum', name: 'summarize_topic', arguments: { text: 'Role routing test paragraph.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Concise role summary.'] });
      suite.ai.enqueueTurn({ textChunks: ['Summary ready.'] });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await askAndWaitForDone(sp, 'Summarize this text');

      const req0 = suite.ai.requests[0];
      const req1 = suite.ai.requests[1];
      const req2 = suite.ai.requests[2];
      expect(req0?.pathname).toBe('/v1/chat/completions');
      expect((req0?.json as { model?: string } | null)?.model).toBe('gpt-4o-mini');
      expect(req1?.pathname).toBe('/v1/messages');
      expect((req1?.json as { model?: string } | null)?.model).toBe('claude-3-haiku-20240307');
      expect(req2?.pathname).toBe('/v1/chat/completions');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Summary ready.');

      // Part 2: With Scripts role unset (null), GM_ai falls back to Summaries (Anthropic / claude-3-haiku-20240307)
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-role-script-save',
            name: 'script_save',
            arguments: {
              name: 'Role Routing Probe',
              match_rules: [`${suite.web.origin}/article*`],
              environment: 'isolated',
              grants: ['GM_ai'],
              js: "(async () => { if (!location.search) return; const res = await GM_ai('Classify role probe ' + location.search + ': ' + document.title, { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] }); document.documentElement.dataset.wkRoleProbe = JSON.stringify(res); })();"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Role Routing Probe.'] });
      suite.ai.setDefaultTurn({
        textChunks: ['{"tag":"role-ok"}'],
        usage: { inputTokens: 48, outputTokens: 10 }
      });

      await askAndWaitForDone(sp, 'Save the role routing probe script');
      const reqCountBeforeFallback = suite.ai.requests.length;
      await tab.page.goto(suite.web.url('/article?role=fallback'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkRoleProbe ?? '')).not.toBe('');

      const fallbackReqs = suite.ai.requests.slice(reqCountBeforeFallback);
      const fallbackReq = fallbackReqs.find(r => r.pathname === '/v1/messages');
      expect(fallbackReq).toBeDefined();
      expect((fallbackReq?.json as { model?: string } | null)?.model).toBe('claude-3-haiku-20240307');

      // Part 3: Configure distinct Agent, Summaries, and Scripts roles through real Settings UI + save-settings-btn
      const settings = await harness.openSettings({ section: 'models' });
      const ui = settingsLocators(settings);
      const setRoleControl = async (locator: ReturnType<typeof settings.getByLabel>, value: string): Promise<void> => {
        await expect(locator).toBeVisible();
        const tag = await locator.evaluate(el => el.tagName.toLowerCase());
        if (tag === 'select') {
          await locator.selectOption(value);
        } else {
          await locator.fill(value);
        }
      };

      const agentProviderSelect = settings.getByLabel(/agent.*provider|agent role/i).first();
      const summaryProviderSelect = settings.getByLabel(/summar(?:y|ies).*provider|summar(?:y|ies) role/i).first();
      const scriptsProviderSelect = settings.getByLabel(/scripts.*provider|scripts role/i).first();
      const scriptsModelControl = settings.getByLabel(/scripts.*model/i).first();

      // Summaries has its own model, so it shows expanded; unset Scripts is folded and says it follows Summaries.
      await expect(settings.locator('[data-testid="role-same-toggle"][data-role="summary"]')).toHaveAttribute('aria-expanded', 'true');
      const scriptsToggle = settings.locator('[data-testid="role-same-toggle"][data-role="scripts"]');
      await expect(scriptsToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(settings.locator('[data-testid="role-same"][data-role="scripts"]')).toHaveText(
        'Same as the Summaries model · Anthropic · claude-3-haiku-20240307'
      );
      await scriptsToggle.click();
      await expect(scriptsToggle).toHaveAttribute('aria-expanded', 'true');
      await setRoleControl(agentProviderSelect, 'openai');
      await setRoleControl(summaryProviderSelect, 'anthropic');
      await setRoleControl(scriptsProviderSelect, 'ollama');
      await setRoleControl(scriptsModelControl, 'llama3.2:latest');
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const syncRoles = (await harness.readStorage('sync', 'wk_sync_roles')).wk_sync_roles as
            | {
                agent?: { providerId?: string; modelId?: string };
                summary?: { providerId?: string; modelId?: string };
                scripts?: { providerId?: string; modelId?: string } | null;
              }
            | undefined;
          return {
            agentProvider: syncRoles?.agent?.providerId,
            summaryProvider: syncRoles?.summary?.providerId,
            scriptsProvider: syncRoles?.scripts?.providerId,
            scriptsModel: syncRoles?.scripts?.modelId
          };
        })
        .toEqual({
          agentProvider: 'openai',
          summaryProvider: 'anthropic',
          scriptsProvider: 'ollama',
          scriptsModel: 'llama3.2:latest'
        });

      // Navigate with a distinct query string (cache miss) and verify GM_ai now routes to Ollama llama3.2:latest
      const reqCountBeforeExplicit = suite.ai.requests.length;
      await tab.page.goto(suite.web.url('/article?role=scripts'), { waitUntil: 'load' });
      await expect.poll(() => tab.page.evaluate(() => document.documentElement.dataset.wkRoleProbe ?? '')).not.toBe('');

      const explicitReqs = suite.ai.requests.slice(reqCountBeforeExplicit);
      const explicitScriptsReq = explicitReqs.find(r => r.pathname === '/api/chat');
      expect(explicitScriptsReq).toBeDefined();
      expect((explicitScriptsReq?.json as { model?: string } | null)?.model).toBe('llama3.2:latest');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F07-03: Live model catalog discovers models across /v1/models (OpenAI & Anthropic), /v1beta/models (Gemini), and /api/tags (Ollama) and pins favorites', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        includeGemini: true,
        includeOllama: true,
        secrets: {
          openai: { apiKey: 'sk-oa', baseUrl: `${suite.ai.origin}/v1` },
          anthropic: { apiKey: 'sk-ant', baseUrl: `${suite.ai.origin}/v1` },
          gemini: { apiKey: 'mock-gem', baseUrl: `${suite.ai.origin}/v1beta` },
          ollama: { baseUrl: suite.ai.origin }
        }
      });

      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);
      const refreshBtn = settings.getByRole('button', { name: /refresh models|load models|fetch models/i }).first();

      for (const providerId of ['openai', 'anthropic', 'gemini', 'ollama'] as const) {
        await chooseProvider(settings, providerId);
        await expect(refreshBtn).toBeVisible();
        await refreshBtn.click();
      }

      await expect
        .poll(() => {
          const hasOpenAi = suite.ai.requests.some(r => r.pathname === '/v1/models' && r.authHeader === 'Bearer sk-oa');
          const hasAnthropic = suite.ai.requests.some(
            r => r.pathname === '/v1/models' && r.headers['x-api-key'] === 'sk-ant' && r.headers['anthropic-version'] === '2023-06-01'
          );
          const hasGemini = suite.ai.requests.some(
            r => r.pathname === '/v1beta/models' && (r.headers['x-goog-api-key'] === 'mock-gem' || r.apiKeyQuery === 'mock-gem')
          );
          const hasOllama = suite.ai.requests.some(r => r.pathname === '/api/tags' && r.originHeader === undefined);
          return hasOpenAi && hasAnthropic && hasGemini && hasOllama;
        })
        .toBe(true);

      await chooseProvider(settings, 'openai');
      const pinBtn = settings.getByRole('button', { name: /favorite|pin|star.*mock-vision-model/i }).first();
      await expect(pinBtn).toBeVisible();
      await pinBtn.click();
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const sync = await harness.readStorage('sync', 'wk_sync_roles');
          const favs = (sync.wk_sync_roles as { favorites?: Array<string | { modelId?: string }> } | undefined)?.favorites ?? [];
          return favs.some(f => (typeof f === 'string' ? f === 'mock-vision-model' : f.modelId === 'mock-vision-model'));
        })
        .toBe(true);

      await settings.reload({ waitUntil: 'domcontentloaded' });
      await expect(settings.locator('body')).toContainText('mock-vision-model');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F07-04: Anthropic sends direct-browser header, ephemeral prompt-cache breakpoints, and streams cache token metrics', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeAnthropic: true,
        general: { developerMode: true },
        secrets: { anthropic: { apiKey: 'sk-ant-cache-mock', baseUrl: `${suite.ai.origin}/v1` } },
        consentedProviders: ['anthropic'],
        roles: {
          agent: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      suite.ai.enqueueTurn({
        textChunks: ['Cached ', 'Anthropic ', 'stream.'],
        usage: { inputTokens: 150, outputTokens: 30, cacheReadTokens: 96, cacheWriteTokens: 48 }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await askAndWaitForDone(sp, 'Analyze this page');

      const antReq = suite.ai.requests.find(r => r.providerHint === 'anthropic');
      expect(antReq).toBeDefined();
      expect(antReq?.pathname).toBe('/v1/messages');
      expect(antReq?.headers['x-api-key']).toBe('sk-ant-cache-mock');
      expect(antReq?.headers['anthropic-version']).toBe('2023-06-01');
      expect(antReq?.anthropicBrowserAccess).toBe('true');
      expect(antReq?.anthropicCacheControl).toEqual({ systemBreakpoint: true, lastMessageBreakpoint: true });

      await expect(sidepanelLocators(sp).conversationList).toContainText('Cached Anthropic stream.');
      await expect(sp.locator('body')).toContainText(/96|48/);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F07-05: Google Gemini & Vertex AI authenticate with x-goog-api-key, stream SSE, and preserve thoughtSignature across tool calls', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeGemini: true,
        includeVertex: true,
        secrets: {
          gemini: { apiKey: 'mock-gemini-key-42', baseUrl: `${suite.ai.origin}/v1beta` },
          vertexai: {
            apiKey: 'mock-vertex-key-99',
            baseUrl: `${suite.ai.origin}/v1`,
            vertexProject: 'mock-proj',
            vertexRegion: 'us-central1'
          }
        },
        consentedProviders: ['gemini', 'vertexai'],
        roles: {
          agent: { providerId: 'gemini', modelId: 'gemini-2.5-flash' },
          summary: { providerId: 'gemini', modelId: 'gemini-2.5-flash' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'gem-tc-1', name: 'read_page', arguments: { mode: 'structure' }, thoughtSignature: 'opaque-thought-sig-abc' }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Gemini inspected the article.'] });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await askAndWaitForDone(sp, 'Check page headings');

      const geminiReqs = suite.ai.requests.filter(r => r.providerHint === 'gemini' && r.pathname.includes('gemini-2.5-flash'));
      expect(geminiReqs.length).toBeGreaterThanOrEqual(2);
      for (const req of geminiReqs) {
        expect(req.headers['x-goog-api-key'] === 'mock-gemini-key-42' || req.apiKeyQuery === 'mock-gemini-key-42').toBe(true);
      }
      expect(geminiReqs[1]?.body).toContain('opaque-thought-sig-abc');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Gemini inspected the article.');

      // Switch Agent role to Vertex AI and verify regional/publisher request.
      await harness.seedStorage({
        sync: {
          wk_sync_roles: {
            agent: { providerId: 'vertexai', modelId: 'gemini-2.5-flash' },
            summary: { providerId: 'vertexai', modelId: 'gemini-2.5-flash' },
            scripts: null,
            favorites: [],
            customModels: {}
          }
        }
      });
      suite.ai.enqueueTurn({ textChunks: ['Vertex ok.'] });
      const spVertex = await harness.openSidePanel(tab.tabId);
      await askAndWaitForDone(spVertex, 'Ping Vertex AI');

      const vertexReq = suite.ai.requests.find(r => r.pathname.includes('/publishers/google/models/'));
      expect(vertexReq).toBeDefined();
      expect(vertexReq?.headers['x-goog-api-key']).toBe('mock-vertex-key-99');
      await expect(sidepanelLocators(spVertex).conversationList).toContainText('Vertex ok.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F07-06: Chrome Built-in AI checks on-device availability cleanly without errors, external calls, or consent prompts', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeOpenAi: false, consentedProviders: [] });
      const settings = await harness.openSettings();
      await chooseProvider(settings, 'chromeBuiltin');

      await expect(settings.locator('body')).toContainText(/Available|Downloadable|Downloading|Unavailable/i);
      expect(suite.ai.requests).toHaveLength(0);
      await expect(sidepanelLocators(settings).consentDialog).toBeHidden();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F07-07: Chrome Built-in AI Summarizer runs in Side Panel document context with zero API key when Summarizer API is available', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        consentedProviders: ['openai'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'chromeBuiltin', modelId: 'builtin-summarizer' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__wkBuiltinSummarizeCalls = 0;
        w.Summarizer = {
          availability: async () => 'available',
          create: async () => ({
            summarize: async (text: string) => {
              w.__wkBuiltinSummarizeCalls = Number(w.__wkBuiltinSummarizeCalls ?? 0) + 1;
              return `On-device built-in summary: ${text.slice(0, 40)}`;
            },
            destroy: () => {}
          })
        };
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-bi-sum',
            name: 'summarize_topic',
            arguments: { text: 'Designing Reliable Local-First Browser Extensions with MV3.' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Built-in summary complete.'] });

      await askAndWaitForDone(sp, 'Summarize this text using built-in AI');

      const calls = await sp.evaluate(() => Number((window as unknown as Record<string, unknown>).__wkBuiltinSummarizeCalls ?? 0));
      expect(calls).toBeGreaterThanOrEqual(1);
      await expect(sidepanelLocators(sp).consentDialog).toBeHidden();
      expect(suite.ai.requests.every(r => r.providerHint === 'openai')).toBe(true);
      expect(suite.ai.requests[1]?.body).toContain('On-device built-in summary:');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Built-in summary complete.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F8 — Content Scripts & DOM Page Bridges', () => {
  test('T1-F08-01: read_page extracts structure, selector-scoped text, and selector-scoped HTML wrapped as untrusted web content', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'rp-1', name: 'read_page', arguments: { mode: 'structure' } }] });
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'rp-2', name: 'read_page', arguments: { mode: 'text', selector: '#theme-target h1' } }] });
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'rp-3', name: 'read_page', arguments: { mode: 'html', selector: '#article-form' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read structure, text, and html.'] });

      await askAndWaitForDone(sp, 'Inspect this article');

      expect(suite.ai.requests).toHaveLength(4);
      const turn1Tools = getToolMessagesFromRequest(suite.ai.requests[1]?.json).at(-1) ?? '';
      const turn2Tools = getToolMessagesFromRequest(suite.ai.requests[2]?.json).at(-1) ?? '';
      const turn3Tools = getToolMessagesFromRequest(suite.ai.requests[3]?.json).at(-1) ?? '';
      expect(turn1Tools).toContain('<untrusted_web_content tool="read_page">');
      expect(turn1Tools).toContain('Designing Reliable Local-First Browser Extensions');
      expect(turn2Tools).toContain('Designing Reliable Local-First Browser Extensions');
      expect(turn2Tools).not.toContain('Sponsored sidebar distraction unit.');
      expect(turn3Tools).toContain('<form');
      expect(turn3Tools).toContain('id="search-input"');

      await expect(sidepanelLocators(sp).conversationList).toContainText('Read structure, text, and html.');
      expect(await sidepanelLocators(sp).toolRows.count()).toBeGreaterThanOrEqual(3);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test("T1-F08-02: inject_css applies and updates styles via adoptedStyleSheets cleanly on a strict-CSP (style-src 'none') page", async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/strict-csp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'css-1',
            name: 'inject_css',
            arguments: {
              id: 'theme-dark',
              css: 'body { background-color: rgb(20, 17, 14) !important; color: rgb(244, 238, 226) !important; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'css-2',
            name: 'inject_css',
            arguments: {
              id: 'theme-dark',
              css: 'body { background-color: rgb(31, 27, 22) !important; color: rgb(244, 238, 226) !important; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Dark CSS applied on strict CSP page.'] });

      await askAndWaitForDone(sp, 'Make this strict-CSP page dark');

      const cspState = await tab.page.evaluate(() => ({
        sheetCount: document.adoptedStyleSheets.length,
        bg: getComputedStyle(document.body).backgroundColor
      }));
      expect(cspState.sheetCount).toBe(1);
      expect(cspState.bg).toBe('rgb(31, 27, 22)');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Dark CSS applied on strict CSP page.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F08-03: 7-metric PageStateSnapshot (PageFeedback) emits trusted ToolNote warning when a page mutation collapses content', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'pf-1',
            name: 'inject_css',
            arguments: {
              id: 'collapse-test',
              css: 'header, aside, .sidebar-ad, main { display: none !important; } body { min-height: 80px !important; height: 80px !important; overflow: hidden !important; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Detected broken layout warning.'] });

      await askAndWaitForDone(sp, 'Test destructive CSS');

      const turn2ToolOutput = getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n');
      const noteIdx = turn2ToolOutput.indexOf('Tool note (from WukongMind, trusted):');
      expect(noteIdx).toBeGreaterThan(-1);
      const untrustedIdx = turn2ToolOutput.indexOf('<untrusted_web_content');
      if (untrustedIdx !== -1) {
        expect(noteIdx).toBeLessThan(untrustedIdx);
      }
      expect(turn2ToolOutput).toMatch(/broken|dropped|hidden|text|height|scroll/i);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Detected broken layout warning.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F08-04: wait_for awaits dynamically appended #delayed-ready element on /spa and reports match with elapsed ms', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      expect(await tab.page.locator('#delayed-ready').count()).toBe(0);

      suite.ai.enqueueTurn({
        chunkDelayMs: 50,
        toolCalls: [{ id: 'wf-1', name: 'wait_for', arguments: { selector: '#delayed-ready', ms: 5000 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Delayed element ready.'] });

      await askInSidePanel(sp, 'Wait for delayed content');
      await expect.poll(() => suite.ai.requests.length).toBeGreaterThanOrEqual(1);
      await tab.page.click('#trigger-delayed');

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });
      await expect(tab.page.locator('#delayed-ready')).toHaveText('Ready');

      const turn2Body = suite.ai.requests[1]?.body ?? '';
      expect(turn2Body).toContain('#delayed-ready');
      expect(turn2Body).toMatch(/\d+\s*ms|elapsed|matched|found/i);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Delayed element ready.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F08-05: MAIN-world network_log captures page fetch traffic into ring buffer while excluding request headers and Set-Cookie', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      // Capture from page load needs the document-start hook, which is registered only in Developer Mode.
      await seedConfiguredAgent(harness, suite, { general: { developerMode: true } });
      await waitForNetworkHookRegistration(harness, true);
      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await tab.page.click('#trigger-fetch');
      await expect(tab.page.locator('#fetch-result')).toContainText('alpha');

      await tab.page.evaluate(async () => {
        await fetch('/cookies/echo?setResp=1', {
          headers: { 'X-Client-Secret': 'hdr-secret-must-not-appear' }
        });
      });

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'nl-1', name: 'network_log', arguments: { url_filter: 'spa-data', include_bodies: true } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'nl-2', name: 'network_log', arguments: { url_filter: 'cookies/echo', include_bodies: true } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Network log verified.'] });

      await askAndWaitForDone(sp, 'Check network traffic');

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('/api/spa-data');
      expect(req2).toContain('200');
      expect(req2).toContain('alpha');
      expect(req2).toContain('beta');

      const req3 = suite.ai.requests[2]?.body ?? '';
      expect(req3).toContain('cookies/echo');
      expect(req3).not.toContain('hdr-secret-must-not-appear');
      expect(req3).not.toContain('wk_resp_secret');
      expect(req3).not.toContain('never_expose_me');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Network log verified.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F08-07: without Developer Mode the network hook is not registered or present on pages; network_log attaches it on demand and captures from then on', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      await waitForNetworkHookRegistration(harness, false);
      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Ordinary browsing: fetch is the browser's own function, untouched by WukongMind.
      const fetchIsNative = async (): Promise<boolean> =>
        await tab.page.evaluate(() => Function.prototype.toString.call(window.fetch).includes('[native code]'));
      expect(await fetchIsNative()).toBe(true);

      await tab.page.click('#trigger-fetch');
      await expect(tab.page.locator('#fetch-result')).toContainText('alpha');

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'nl-od-1', name: 'network_log', arguments: { url_filter: 'spa-data', include_bodies: true } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Attached.'] });
      await askAndWaitForDone(sp, 'Check network traffic');

      // Earlier traffic was not recorded; the tool says capture is attached from now on.
      const firstToolText = getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n');
      expect(firstToolText).toContain('Network capture is now attached');
      expect(firstToolText).toContain('Developer Mode');
      expect(firstToolText).not.toContain('alpha');
      expect(await fetchIsNative()).toBe(false);

      // Traffic after attaching is captured.
      await tab.page.click('#trigger-fetch');
      await expect(tab.page.locator('#fetch-result')).toContainText('alpha');
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'nl-od-2', name: 'network_log', arguments: { url_filter: 'spa-data', include_bodies: true } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Captured.'] });
      await askAndWaitForDone(sp, 'Check network traffic again');

      const secondToolText = getToolMessagesFromRequest(suite.ai.requests[3]?.json).join('\n');
      expect(secondToolText).toContain('/api/spa-data');
      expect(secondToolText).toContain('alpha');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F08-06: SPA route observer tracks pushState, replaceState, and popstate and updates <page_context> while preserving system prompt stability', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ textChunks: ['Currently on SPA home.'] });
      await askAndWaitForDone(sp, 'Which route am I on?');

      await tab.page.click('#nav-thread-1');
      await tab.page.click('#nav-thread-2');
      await tab.page.click('#nav-replace');
      await tab.page.goBack();
      await expect(tab.page.locator('#spa-route')).toHaveText('thread-1');

      suite.ai.enqueueTurn({ textChunks: ['Now on thread-1.'] });
      await askAndWaitForDone(sp, 'Which route now?');

      const reqA = suite.ai.requests[0];
      const reqB = suite.ai.requests[1];
      expect(reqA).toBeDefined();
      expect(reqB).toBeDefined();

      const messagesA = (reqA?.json as { messages?: Array<{ role: string; content: unknown }> } | null)?.messages ?? [];
      const messagesB = (reqB?.json as { messages?: Array<{ role: string; content: unknown }> } | null)?.messages ?? [];
      const sysA = messagesA.find(m => m.role === 'system')?.content;
      const sysB = messagesB.find(m => m.role === 'system')?.content;
      expect(JSON.stringify(sysA)).toBe(JSON.stringify(sysB));
      expect(JSON.stringify(sysA)).not.toContain('/spa/thread-1');

      expect(reqA?.body).toContain('<page_context>');
      expect(reqA?.body).toContain('SPA home');
      expect(reqB?.body).toContain('/spa/thread-1');
      expect(reqB?.body).toContain('SPA thread-1');

      await expect(sidepanelLocators(sp).conversationList).toContainText('Currently on SPA home.');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Now on thread-1.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F9 — Built-in Forum Adapters (Discourse, WordPress, Hacker News, Reddit)', () => {
  test('T1-F09-01: Discourse recognition (root & subpath discourse-base-uri) and Topic/Latest/Search API adaptation', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab1 = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp1 = await harness.openSidePanel(tab1.tabId);

      const ctx1 = await harness.sendMessage<SwResponse<{ adapter?: string; topicId?: number; siteTitle?: string }>>(
        'getPageContext',
        { tabId: tab1.tabId },
        sp1
      );
      expect(ctx1.success).toBe(true);
      expect(ctx1.data?.adapter).toBe('discourse');
      expect(ctx1.data?.topicId).toBe(101);
      await expect(sidepanelLocators(sp1).pageCard).toBeVisible();

      const tab2 = await harness.openTargetTab(suite.forum.url('/discourse/t/mock-discourse-discussion-on-caching/101'), {
        waitUntil: 'load'
      });
      const sp2 = await harness.openSidePanel(tab2.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-d1', name: 'read_topic', arguments: { topic_id: 101 } },
          { id: 'tc-d2', name: 'list_latest', arguments: {} },
          { id: 'tc-d3', name: 'search_forum', arguments: { query: 'caching' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Discourse subpath topic 101 has accepted answer #2 by bob.'] });

      await askAndWaitForDone(sp2, 'Check this Discourse topic, latest list, and search for caching');

      expect(suite.forum.requests.some(r => r.pathname === '/discourse/t/101.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/discourse/latest.json')).toBe(true);
      expect(
        suite.forum.requests.some(r => r.pathname === '/discourse/search.json' && (r.query.q ?? []).some(v => v.includes('caching')))
      ).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/t/101.json')).toBe(false);

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('alice');
      expect(req2).toContain('bob');
      expect(req2).toContain('carol');
      expect(req2).toContain('MV3 User Scripts Isolation Tips');
      await expect(sidepanelLocators(sp2).conversationList).toContainText('Discourse subpath topic 101 has accepted answer #2 by bob.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F09-02: WordPress recognition (api.w.org + shortlink) and WP REST posts & threaded comments API', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/wp/2026/05/mock-wp-post/'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const ctx = await harness.sendMessage<SwResponse<{ adapter?: string; topicId?: number }>>('getPageContext', { tabId: tab.tabId }, sp);
      expect(ctx.success).toBe(true);
      expect(ctx.data?.adapter).toBe('wordpress');
      expect(ctx.data?.topicId).toBe(42);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-wp1', name: 'read_topic', arguments: { topic_id: 42 } }] });
      suite.ai.enqueueTurn({
        textChunks: ['WordPress article #42 by WP Author has two comments including a nested reply by Reader Two.']
      });

      await askAndWaitForDone(sp, 'Read this WordPress post and its comments');

      expect(suite.forum.requests.some(r => r.pathname === '/wp/wp-json/wp/v2/posts/42')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/wp/wp-json/wp/v2/comments' && (r.query.post ?? []).includes('42'))).toBe(true);

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('WP Author');
      expect(req2).toContain('Full WordPress article body with details on browser automation.');
      expect(req2).toContain('Reader One');
      expect(req2).toContain('Reader Two');
      expect(await sidepanelLocators(sp).toolRows.count()).toBeGreaterThanOrEqual(1);
      await expect(sidepanelLocators(sp).conversationList).toContainText('WordPress article #42');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F09-03: WordPress /wp-json/wp/v2/pages/:id fallback when /posts/:id returns 404', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/wp/2026/05/mock-wp-post/'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-wp-page', name: 'read_topic', arguments: { topic_id: 99 } }] });
      suite.ai.enqueueTurn({ textChunks: ['Loaded standalone WordPress page #99: Mock WP Page.'] });

      await askAndWaitForDone(sp, 'Read WordPress item 99');

      const postsIdx = suite.forum.requests.findIndex(r => r.pathname === '/wp/wp-json/wp/v2/posts/99');
      const pagesIdx = suite.forum.requests.findIndex(r => r.pathname === '/wp/wp-json/wp/v2/pages/99');
      expect(postsIdx).toBeGreaterThanOrEqual(0);
      expect(pagesIdx).toBeGreaterThan(postsIdx);

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('Mock WP Page');
      expect(req2).toContain('Standalone WordPress page content.');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Mock WP Page');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F09-04: Hacker News #hnmain recognition and Algolia item tree rendering', async () => {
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
      await routeExternalForumHostToMock(harness.context, 'https://hn.algolia.com/**', suite.forum);
      await seedConfiguredAgent(harness, suite);

      const tab = await harness.openTargetTab(`http://news.ycombinator.com:${suite.forum.port}/item?id=42001`, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const ctx = await harness.sendMessage<SwResponse<{ adapter?: string; topicId?: number }>>('getPageContext', { tabId: tab.tabId }, sp);
      expect(ctx.success).toBe(true);
      expect(ctx.data?.adapter).toBe('hackernews');
      expect(ctx.data?.topicId).toBe(42001);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-hn1', name: 'read_topic', arguments: { topic_id: 42001 } }] });
      suite.ai.enqueueTurn({ textChunks: ['HN story 42001 by pg_mock has a nested reply from commenter2 to commenter1.'] });

      await askAndWaitForDone(sp, 'Read this Hacker News discussion');

      expect(suite.forum.requests.some(r => r.pathname === '/api/v1/items/42001')).toBe(true);
      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('pg_mock');
      expect(req2).toContain('Show HN: Mock Local Extension Architecture');
      expect(req2).toContain('commenter1');
      expect(req2).toContain('commenter2');
      await expect(sidepanelLocators(sp).conversationList).toContainText('HN story 42001');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F09-05: Reddit base36 topic decoding, morechildren + deep continuation expansion, and shreddit HTML search', async () => {
    const harness = await launchExtensionContext({
      dismissOnboarding: true,
      hostResolverRules: ['MAP www.reddit.com 127.0.0.1'],
      extraHostPermissions: ['http://www.reddit.com/*', 'https://www.reddit.com/*']
    });
    try {
      await routeExternalForumHostToMock(harness.context, 'https://www.reddit.com/**', suite.forum);
      await seedConfiguredAgent(harness, suite);

      const redditUrl = `http://www.reddit.com:${suite.forum.port}/r/testing/comments/1abc2de/mock_reddit_post/`;
      const tab = await harness.openTargetTab(redditUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const ctx = await harness.sendMessage<SwResponse<{ adapter?: string; topicId?: number }>>('getPageContext', { tabId: tab.tabId }, sp);
      expect(ctx.success).toBe(true);
      expect(ctx.data?.adapter).toBe('reddit');
      expect(ctx.data?.topicId).toBe(Number.parseInt('1abc2de', 36));

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-rd1', name: 'read_topic', arguments: { url: redditUrl } },
          { id: 'tc-rd2', name: 'search_forum', arguments: { query: 'mock', category: 'testing' } }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Reddit thread 1abc2de expanded comments c1 through c5 and matched shreddit post results.']
      });

      await askAndWaitForDone(sp, 'Read this Reddit thread completely and search r/testing for mock');

      expect(suite.forum.requests.some(r => r.pathname === '/comments/1abc2de.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/api/morechildren.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/comments/1abc2de/_/c2.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname.startsWith('/svc/shreddit/') && (r.query.type ?? []).includes('posts'))).toBe(true);

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('Expanded via morechildren #1.');
      expect(req2).toContain('Expanded via morechildren #2.');
      expect(req2).toContain('Continued deep reply under c2.');
      expect(req2).toContain('Mock Reddit Post Title');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Reddit thread 1abc2de');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F09-06: ForumRequestGovernor honors 429 Retry-After and recovers cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        safety: { forumRateLimitingEnabled: true, forumRequestPace: 'fast' }
      });

      suite.forum.injectFault({ pathPattern: '/t/101.json', status: 429, retryAfterSeconds: 1, remaining: 1 });
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-gov1', name: 'read_topic', arguments: { topic_id: 101 } }] });
      suite.ai.enqueueTurn({ textChunks: ['Recovered after HTTP 429 retry and read Discourse topic 101.'] });

      await askAndWaitForDone(sp, 'Read topic 101');

      const topicRequests = suite.forum.requests.filter(r => r.pathname === '/t/101.json');
      expect(topicRequests).toHaveLength(2);
      const firstReq = topicRequests[0];
      const secondReq = topicRequests[1];
      if (!firstReq || !secondReq) {
        throw new Error('Expected two requests to /t/101.json');
      }
      expect(secondReq.timestamp - firstReq.timestamp).toBeGreaterThanOrEqual(900);
      expect(suite.ai.requests[1]?.body).toContain('alice');
      expect(suite.ai.requests[1]?.body).toContain('bob');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Recovered after HTTP 429 retry');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
