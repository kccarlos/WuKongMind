import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  approveConfirmationCard,
  approveConsentDialog,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  extractLatestPageContext,
  getExtensionOnlyErrors,
  getToolMessageByCallId,
  putIdbRecord,
  readConsentRecord,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { EXTENSION_PAGE_PATHS, TEST_IDS, goldRingLocator, settingsLocators, sidepanelLocators } from '../helpers/selectors';

function extractDeclaredToolNames(requestJson: unknown): string[] {
  if (!requestJson || typeof requestJson !== 'object') {
    return [];
  }
  const tools = (requestJson as { readonly tools?: unknown }).tools;
  if (!Array.isArray(tools)) {
    return [];
  }
  const names: string[] = [];
  for (const item of tools) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as { readonly name?: unknown; readonly function?: { readonly name?: unknown } };
    if (typeof rec.function?.name === 'string') {
      names.push(rec.function.name);
    } else if (typeof rec.name === 'string') {
      names.push(rec.name);
    }
  }
  return names;
}

function extractImageDataUrlsFromMessages(requestJson: unknown): string[] {
  if (!requestJson || typeof requestJson !== 'object') {
    return [];
  }
  const messages = (requestJson as { readonly messages?: unknown }).messages;
  if (!Array.isArray(messages)) {
    return [];
  }
  const images: string[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const content = (raw as { readonly content?: unknown }).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (!part || typeof part !== 'object') {
        continue;
      }
      const rec = part as {
        readonly type?: unknown;
        readonly image_url?: { readonly url?: unknown } | string;
        readonly source?: { readonly data?: unknown; readonly media_type?: unknown };
      };
      if (rec.type === 'image_url') {
        const url = typeof rec.image_url === 'string' ? rec.image_url : rec.image_url?.url;
        if (typeof url === 'string' && url.length > 0) {
          images.push(url);
        }
      } else if (rec.type === 'image' && typeof rec.source?.data === 'string' && rec.source.data.length > 0) {
        const mime = typeof rec.source.media_type === 'string' ? rec.source.media_type : 'image/png';
        images.push(`data:${mime};base64,${rec.source.data}`);
      }
    }
  }
  return images;
}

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

test.describe('Tier 3 — Cross-Feature Pairwise Combinations (Part 1: Providers, Agent, Forums & Tools)', () => {
  test('T3-C01-01: Chrome Built-in AI Summarizer (dual SW + Side Panel stub) + summarize_topic + SummaryCard + summaryCache hit', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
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

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const stubSummaryText =
        '### Built-in Key Takeaways\n- Keep system prompt byte-identical [#2].\n- Opening prompt caching question [#1].';

      const sw = await harness.getServiceWorker();
      await sw.evaluate(summaryOutput => {
        const g = globalThis as unknown as Record<string, unknown>;
        g.__wkSwSummarizerCalls = 0;
        g.Summarizer = {
          availability: async () => 'available',
          create: async () => ({
            summarize: async () => {
              g.__wkSwSummarizerCalls = Number(g.__wkSwSummarizerCalls ?? 0) + 1;
              return summaryOutput;
            },
            destroy: () => {}
          })
        };
      }, stubSummaryText);

      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(summaryOutput => {
        const w = window as unknown as Record<string, unknown>;
        w.__wkSpSummarizerCalls = 0;
        w.Summarizer = {
          availability: async () => 'available',
          create: async () => ({
            summarize: async () => {
              w.__wkSpSummarizerCalls = Number(w.__wkSpSummarizerCalls ?? 0) + 1;
              return summaryOutput;
            },
            destroy: () => {}
          })
        };
      }, stubSummaryText);
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await expect(sp.getByTestId(TEST_IDS.sidepanelRoot)).toBeVisible();

      const ui = sidepanelLocators(sp);

      // Run 1: Cold cache — Built-in Summarizer executes once.
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c01-01-sum1', name: 'summarize_topic', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Summary card generated with built-in AI.']
      });
      await askAndWaitForDone(sp, 'Summarize this Discourse topic');

      const callsAfterRun1 = await (async () => {
        const swCount = await sw.evaluate(() => Number((globalThis as unknown as Record<string, unknown>).__wkSwSummarizerCalls ?? 0));
        const spCount = await sp.evaluate(() => Number((window as unknown as Record<string, unknown>).__wkSpSummarizerCalls ?? 0));
        return { swCount, spCount, total: swCount + spCount };
      })();
      expect(callsAfterRun1.total).toBe(1);

      const run1ToolOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c01-01-sum1');
      expect(run1ToolOut).toBeDefined();
      expect(run1ToolOut).toContain('Built-in Key Takeaways');

      await expect(ui.conversationList).toContainText('Built-in Key Takeaways');
      await expect(ui.conversationList).toContainText('#1');
      await expect(ui.conversationList).toContainText('#2');
      await expect(ui.consentDialog).toBeHidden();

      const cacheRows = await readIdbStore<Record<string, unknown>>(sp, 'summaryCache');
      expect(cacheRows.length).toBeGreaterThanOrEqual(1);
      const serializedCache = JSON.stringify(cacheRows);
      expect(serializedCache).toContain('101');
      expect(serializedCache).toContain('Built-in Key Takeaways');

      // Run 2: Warm cache hit — Built-in Summarizer must NOT run again.
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c01-01-sum2', name: 'summarize_topic', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Served from summaryCache without invoking Summarizer again.']
      });
      await askAndWaitForDone(sp, 'Summarize this Discourse topic again');

      const callsAfterRun2 = await (async () => {
        const swCount = await sw.evaluate(() => Number((globalThis as unknown as Record<string, unknown>).__wkSwSummarizerCalls ?? 0));
        const spCount = await sp.evaluate(() => Number((window as unknown as Record<string, unknown>).__wkSpSummarizerCalls ?? 0));
        return { swCount, spCount, total: swCount + spCount };
      })();
      expect(callsAfterRun2.total).toBe(1);

      const run2ToolOut = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-c01-01-sum2');
      expect(run2ToolOut).toBeDefined();
      expect(run2ToolOut).toContain('Built-in Key Takeaways');

      expect(suite.ai.requests.filter(r => r.providerHint !== 'openai')).toHaveLength(0);
      await expect(ui.consentDialog).toBeHidden();
      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C01-02: BYOK per-provider mid-run AIConsentGate + Agent loop + read_page + This page popover', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        consentedProviders: ['openai'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c01-02-rp', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c01-02-sum',
            name: 'summarize_topic',
            arguments: { text: 'Designing Reliable Local-First Browser Extensions overview.' }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Anthropic mid-run summary: MV3 deterministic verification.']
      });
      suite.ai.enqueueTurn({
        textChunks: ['Completed page read and Anthropic summary after consent.']
      });

      await askInSidePanel(sp, 'Read this page and summarize it');

      await expect(ui.consentDialog).toBeVisible({ timeout: 15_000 });
      await expect(ui.consentDialog).toContainText(/Anthropic/i);
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });
      expect(suite.ai.requests.filter(r => r.providerHint === 'anthropic')).toHaveLength(0);

      await approveConsentDialog(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const firstPageContext = extractLatestPageContext(suite.ai.requests[0]?.json);
      expect(firstPageContext).toContain('/article');
      expect(firstPageContext).toContain('WukongMind Mock Engineering Article');

      const readPageOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c01-02-rp');
      expect(readPageOut).toBeDefined();
      expect(readPageOut).toContain('<untrusted_web_content tool="read_page">');
      expect(readPageOut).toContain('Designing Reliable Local-First Browser Extensions');

      const anthropicReqs = suite.ai.requests.filter(r => r.providerHint === 'anthropic');
      expect(anthropicReqs).toHaveLength(1);
      expect(anthropicReqs[0]?.pathname).toBe('/v1/messages');
      expect(anthropicReqs[0]?.headers['x-api-key']).toBe('sk-ant-mock-key');

      const sumOut = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-c01-02-sum');
      expect(sumOut).toBeDefined();
      expect(sumOut).toContain('Anthropic mid-run summary');

      const consentStorage = await harness.readStorage('local', 'wk_local_consent');
      const anthropicConsent = readConsentRecord(consentStorage, 'anthropic');
      expect(anthropicConsent?.status).toBe('allowed');
      expect(anthropicConsent?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const popoverText = (await ui.thisPagePopover.textContent()) ?? '';
      expect(popoverText.trim().length).toBeGreaterThan(0);
      expect(popoverText).not.toContain('sk-ant-mock-key');
      expect(popoverText).not.toContain('sk-mock-openai-key');

      const spBody = (await sp.locator('body').textContent()) ?? '';
      expect(spBody).not.toContain('sk-ant-mock-key');
      expect(spBody).not.toContain('sk-mock-openai-key');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C01-03: Discourse Forum Adapter + watch_topic + chrome.alarms refresh + chrome.notifications + This page Following badge', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await seedConfiguredAgent(harness, suite, {
        safety: { watchAutoRefreshSummaries: false }
      });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c01-03-watch', name: 'watch_topic', arguments: { topic_id: 101 } }]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Now following topic 101.']
      });
      await askAndWaitForDone(sp, 'Follow this thread for new replies');

      const watchOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c01-03-watch');
      expect(watchOut).toBeDefined();
      expect(watchOut).toContain('101');

      const watchedInitial = await readIdbStore<Record<string, unknown>>(sp, 'watchedTopics');
      expect(watchedInitial.length).toBeGreaterThanOrEqual(1);
      const topicRow = watchedInitial.find(row => JSON.stringify(row).includes('101'));
      expect(topicRow).toBeDefined();

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const followToggle = ui.thisPagePopover
        .getByRole('switch', { name: /follow|watch/i })
        .or(ui.thisPagePopover.getByRole('checkbox', { name: /follow|watch/i }))
        .first();
      await expect(followToggle).toBeChecked();

      const sw = await harness.getServiceWorker();
      const alarms = await sw.evaluate(() => chrome.alarms.getAll());
      const watchAlarm = alarms.find(alarm => (alarm.periodInMinutes ?? 0) >= 30 && /watch|follow|topic/i.test(alarm.name));
      expect(watchAlarm).toBeDefined();
      if (!watchAlarm || !topicRow) {
        throw new Error('Expected periodic watch alarm and watchedTopics record');
      }

      // Downgrade stored post counts to 1 so polling static 3-post Discourse /t/101.json fires a new-reply notification.
      const downgradedRow: Record<string, unknown> = {
        ...topicRow,
        lastPostCount: 1,
        lastNotifiedPostCount: 1
      };
      for (const field of ['highestPostNumber', 'lastSeenPostNumber', 'lastPostNumber', 'postsCount', 'postCount'] as const) {
        if (field in topicRow) {
          downgradedRow[field] = 1;
        }
      }
      await putIdbRecord(sp, 'watchedTopics', downgradedRow);

      const forumBefore = suite.forum.requests.length;
      const aiBefore = suite.ai.requests.length;

      await sw.evaluate(alarmName => {
        chrome.alarms.create(alarmName, { delayInMinutes: 0.01 });
      }, watchAlarm.name);

      await expect
        .poll(() => suite.forum.requests.slice(forumBefore).some(r => r.pathname === '/t/101.json'), {
          timeout: 15_000
        })
        .toBe(true);

      await expect
        .poll(
          async () => {
            const rows = await readIdbStore<Record<string, unknown>>(sp, 'watchedTopics');
            const updated = rows.find(row => JSON.stringify(row).includes('101'));
            const highest = Math.max(
              Number(updated?.lastPostCount ?? 0),
              Number(updated?.lastNotifiedPostCount ?? 0),
              Number(updated?.highestPostNumber ?? 0),
              Number(updated?.postsCount ?? 0)
            );
            return highest;
          },
          { timeout: 10_000 }
        )
        .toBeGreaterThanOrEqual(3);

      await expect
        .poll(
          async () => {
            const notifications = await sw.evaluate(() => chrome.notifications.getAll());
            return Object.keys(notifications).length;
          },
          { timeout: 10_000 }
        )
        .toBeGreaterThanOrEqual(1);

      expect(suite.ai.requests.length).toBe(aiBefore);

      // Unfollow via This page toggle and verify watchedTopics empties cleanly.
      await followToggle.uncheck();
      await expect
        .poll(async () => (await readIdbStore<Record<string, unknown>>(sp, 'watchedTopics')).length, {
          timeout: 10_000
        })
        .toBe(0);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C01-04: Local Ollama + DNR Rule 1 Origin stripping live + live /api/tags catalog + BYOK OpenAI fallback on Ollama error', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      suite.ai.setRejectChromeExtensionOrigin(true);

      const rules = await harness.getDynamicDnrRules();
      const rule1 = rules.find(rule => rule.id === 1);
      expect(rule1).toBeDefined();
      expect(rule1?.condition.initiatorDomains).toEqual([harness.extensionId]);
      expect(rule1?.condition.requestDomains).toEqual(expect.arrayContaining(['127.0.0.1', 'localhost']));
      expect(rule1?.action.requestHeaders).toEqual(
        expect.arrayContaining([expect.objectContaining({ header: 'origin', operation: 'remove' })])
      );

      const fallbackOpenAiKey = 'sk-fallback-openai-c0104';
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeOllama: true,
        consentedProviders: ['openai'],
        secrets: {
          openai: { apiKey: fallbackOpenAiKey, baseUrl: `${suite.ai.origin}/v1` },
          ollama: { baseUrl: suite.ai.origin }
        },
        roles: {
          agent: { providerId: 'ollama', modelId: 'llama3.2:latest' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      // Live /api/tags catalog via Settings UI
      const settings = await harness.openSettings({ section: 'providers' });
      const sUi = settingsLocators(settings);
      await sUi.providerSelect.selectOption('ollama');
      const refreshBtn = settings.getByRole('button', { name: /refresh|fetch|models|load/i }).first();
      await expect(refreshBtn).toBeVisible();
      await refreshBtn.click();

      await expect.poll(() => suite.ai.requests.some(r => r.pathname === '/api/tags'), { timeout: 10_000 }).toBe(true);
      const tagsReq = suite.ai.requests.find(r => r.pathname === '/api/tags');
      expect(tagsReq?.originHeader).toBeUndefined();
      expect(tagsReq?.authHeader).toBeUndefined();
      await expect(settings.locator('body')).toContainText('llama3.2:latest');

      // Live Ollama NDJSON chat turn 1
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const spUi = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ textChunks: ['Ollama local response with DNR stripped.'] });
      await askAndWaitForDone(sp, 'Hello local Ollama');
      await expect(spUi.conversationList).toContainText('Ollama local response with DNR stripped.');
      await expect(spUi.consentDialog).toBeHidden();

      const ollamaChat1 = suite.ai.requests.find(r => r.pathname === '/api/chat');
      expect(ollamaChat1).toBeDefined();
      expect(ollamaChat1?.originHeader).toBeUndefined();
      expect(ollamaChat1?.authHeader).toBeUndefined();

      // Ollama HTTP 500 error turn 2
      suite.ai.enqueueTurn({ status: 500, errorBody: { error: 'Ollama service crashed' } });
      await askInSidePanel(sp, 'Trigger Ollama failure');
      await expect(goldRingLocator(sp, 'failed')).toBeVisible({ timeout: 15_000 });
      await expect(spUi.conversationList).toContainText(/500|ollama|error|unavailable|failed/i);
      expect((await sp.locator('body').textContent()) ?? '').not.toContain(fallbackOpenAiKey);

      // Switch Agent role to OpenAI in Settings and recover
      const modelsSettings = await harness.openSettings({ section: 'models' });
      const mUi = settingsLocators(modelsSettings);
      const agentProviderSelect = modelsSettings.getByLabel(/agent.*provider|provider/i).first();
      await expect(agentProviderSelect).toBeVisible();
      await agentProviderSelect.selectOption('openai');
      const agentModelInput = modelsSettings.getByLabel(/agent.*model|model/i).first();
      if (await agentModelInput.isVisible()) {
        const tag = await agentModelInput.evaluate(el => el.tagName.toLowerCase());
        if (tag === 'select') {
          await agentModelInput.selectOption('gpt-4o-mini');
        } else {
          await agentModelInput.fill('gpt-4o-mini');
        }
      }
      await mUi.saveSettingsBtn.click();
      await expect
        .poll(
          async () => {
            const syncRoles = await harness?.readStorage('sync', 'wk_sync_roles');
            const roles = syncRoles?.wk_sync_roles as { agent?: { providerId?: string } } | undefined;
            return roles?.agent?.providerId;
          },
          { timeout: 10_000 }
        )
        .toBe('openai');

      await sp.reload({ waitUntil: 'domcontentloaded' });
      await expect(spUi.root).toBeVisible();

      suite.ai.enqueueTurn({ textChunks: ['Recovered via BYOK OpenAI fallback.'] });
      await askAndWaitForDone(sp, 'Recover with OpenAI');
      await expect(spUi.conversationList).toContainText('Recovered via BYOK OpenAI fallback.');

      const openAiReqs = suite.ai.requests.filter(r => r.pathname === '/v1/chat/completions');
      expect(openAiReqs.length).toBeGreaterThanOrEqual(1);
      expect(openAiReqs.at(-1)?.authHeader).toBe(`Bearer ${fallbackOpenAiKey}`);

      const allSync = await harness.readStorage('sync');
      expect(JSON.stringify(allSync)).not.toContain(fallbackOpenAiKey);
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C01-05: Anthropic prompt-cache breakpoints + multi-turn Agent + file_write/file_read workspace + over-limit results/ auto-save', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeAnthropic: true,
        consentedProviders: ['anthropic'],
        safety: { browserAgentTruncationLimit: 500 },
        roles: {
          agent: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        usage: { inputTokens: 200, outputTokens: 20, cacheWriteTokens: 180, cacheReadTokens: 0 },
        toolCalls: [{ id: 'tc-c01-05-spill', name: 'read_page', arguments: { mode: 'text' } }]
      });
      suite.ai.enqueueTurn({
        usage: { inputTokens: 260, outputTokens: 25, cacheWriteTokens: 0, cacheReadTokens: 180 },
        toolCalls: [
          {
            id: 'tc-c01-05-fw',
            name: 'file_write',
            arguments: { path: 'notes/digest.md', content: 'Anthropic cached digest line 1\n', mode: 'overwrite' }
          },
          {
            id: 'tc-c01-05-fr',
            name: 'file_read',
            arguments: { path: 'notes/digest.md', offset: 0, length: 30 }
          }
        ]
      });
      suite.ai.enqueueTurn({
        usage: { inputTokens: 320, outputTokens: 30, cacheWriteTokens: 0, cacheReadTokens: 240 },
        textChunks: ['Saved digest to notes/digest.md and spilled full page text to results/.']
      });

      await askAndWaitForDone(sp, 'Read full article and save a workspace digest');

      expect(suite.ai.requests).toHaveLength(3);
      for (const req of suite.ai.requests) {
        expect(req.providerHint).toBe('anthropic');
        expect(req.pathname).toBe('/v1/messages');
        expect(req.headers['x-api-key']).toBe('sk-ant-mock-key');
        expect(req.headers['anthropic-version']).toBe('2023-06-01');
        expect(req.anthropicBrowserAccess).toBe('true');
        expect(req.anthropicCacheControl).toEqual({ systemBreakpoint: true, lastMessageBreakpoint: true });
      }

      const r0 = suite.ai.requests[0]?.json as { system?: unknown; tools?: unknown } | undefined;
      const r1 = suite.ai.requests[1]?.json as { system?: unknown; tools?: unknown } | undefined;
      const r2 = suite.ai.requests[2]?.json as { system?: unknown; tools?: unknown } | undefined;
      expect(JSON.stringify(r0?.system)).toBe(JSON.stringify(r1?.system));
      expect(JSON.stringify(r1?.system)).toBe(JSON.stringify(r2?.system));
      expect(JSON.stringify(r0?.tools)).toBe(JSON.stringify(r1?.tools));
      expect(JSON.stringify(r1?.tools)).toBe(JSON.stringify(r2?.tools));

      expect(JSON.stringify(r0?.system)).not.toContain('/article');
      expect(extractLatestPageContext(suite.ai.requests[0]?.json)).toContain('/article');

      const spillOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c01-05-spill');
      expect(spillOut).toBeDefined();
      expect(spillOut).toContain('Tool note (from WukongMind, trusted):');
      expect(spillOut).toContain('results/');

      const fileReadOut = getToolMessageByCallId(suite.ai.requests[2]?.json, 'tc-c01-05-fr');
      expect(fileReadOut).toBeDefined();
      expect(fileReadOut).toContain('Anthropic cached digest line 1');

      const workspaceFiles = await readIdbStore<{ path?: string; content?: string }>(sp, 'workspaceFiles');
      const spilledFile = workspaceFiles.find(file => typeof file.path === 'string' && file.path.startsWith('results/'));
      expect(spilledFile).toBeDefined();
      expect(spilledFile?.content).toContain('multi-screen traversal deterministically');

      const digestFile = workspaceFiles.find(file => file.path === 'notes/digest.md');
      expect(digestFile).toBeDefined();
      expect(digestFile?.content).toBe('Anthropic cached digest line 1\n');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C01-06: http_request + cookies_get confirmation gate + Audit Log secret redaction + Developer Mode wire capture', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        extraPermissions: ['cookies'],
        extraHostPermissions: ['http://127.0.0.1/*']
      });
      const wireAuditKey = 'sk-wire-audit-c0106-secret';
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        safety: { agentConfirmBeforeWrites: true, agentShareCookieValues: false },
        secrets: {
          openai: { apiKey: wireAuditKey, baseUrl: `${suite.ai.origin}/v1` }
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/cookies/set'), { waitUntil: 'load' });
      await tab.page.goto(suite.web.url('/article'), { waitUntil: 'load' });

      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c01-06-http',
            name: 'http_request',
            arguments: {
              url: suite.web.url('/api/spa-data?token=qry_secret_111'),
              method: 'POST',
              headers: {
                Authorization: 'Bearer hdr_secret_222',
                'Content-Type': 'application/json'
              },
              body: '{"probe":1}',
              send_cookies: false
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c01-06-ck', name: 'cookies_get', arguments: { domain: '127.0.0.1' } }]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Audited POST and cookie inspection complete.']
      });

      await askInSidePanel(sp, 'POST probe to api/spa-data and inspect cookies');

      // Confirmation #1: http_request POST
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(ui.confirmationCard).toContainText('/api/spa-data');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible();
      expect(suite.web.requests.filter(r => r.pathname === '/api/spa-data')).toHaveLength(0);
      await approveConfirmationCard(sp);
      await expect(ui.confirmationCard).toBeHidden({ timeout: 10_000 });

      // Confirmation #2: cookies_get
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(ui.confirmationCard).toContainText(/cookies?_get|cookie/i, { timeout: 15_000 });
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible();
      await approveConfirmationCard(sp);

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const spaPosts = suite.web.requests.filter(r => r.pathname === '/api/spa-data' && r.method === 'POST');
      expect(spaPosts).toHaveLength(1);
      expect(spaPosts[0]?.body).toBe('{"probe":1}');

      const httpOut = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-c01-06-http');
      expect(httpOut).toBeDefined();
      expect(httpOut).toContain('<untrusted_web_content tool="http_request">');
      expect(httpOut).toContain('alpha');

      const ckOut = getToolMessageByCallId(suite.ai.requests[2]?.json, 'tc-c01-06-ck');
      expect(ckOut).toBeDefined();
      expect(ckOut ?? '').toMatch(/wk_session|cookie.*permission|permission.*cookie|not granted/i);
      expect(ckOut).not.toContain('mock_secret_session_987654321');

      const auditRes = await harness.sendMessage<SwResponse<{ entries: Array<{ kind?: string }> }>>('getAuditLog', { limit: 100 }, sp);
      expect(auditRes.success).toBe(true);
      const idbAudit = await readIdbStore<Record<string, unknown>>(sp, 'auditLog');
      const allAudit = (auditRes.data?.entries?.length ?? 0) > 0 ? (auditRes.data?.entries ?? []) : idbAudit;
      expect(allAudit.length).toBeGreaterThanOrEqual(2);
      const auditJson = JSON.stringify(allAudit);
      expect(allAudit.some(entry => entry.kind === 'fetch' || entry.kind === 'step')).toBe(true);
      expect(allAudit.some(entry => entry.kind === 'confirm')).toBe(true);
      expect(auditJson).toContain('/api/spa-data');
      expect(auditJson).toContain('[REDACTED');

      const forbiddenSecrets = [wireAuditKey, 'qry_secret_111', 'hdr_secret_222', 'mock_secret_session_987654321'];
      for (const secret of forbiddenSecrets) {
        expect(auditJson).not.toContain(secret);
      }

      // Developer Mode ToolRows expose raw tool names & durations
      const toolRowCount = await ui.toolRows.count();
      expect(toolRowCount).toBeGreaterThanOrEqual(2);
      const toolRowTexts: string[] = [];
      for (let i = 0; i < toolRowCount; i += 1) {
        const text = (await ui.toolRows.nth(i).textContent()) ?? '';
        expect(text).toMatch(/\d+\s*ms/);
        toolRowTexts.push(text);
      }
      const combinedToolRows = toolRowTexts.join('\n');
      expect(combinedToolRows).toContain('http_request');
      expect(combinedToolRows).toContain('cookies_get');

      // Developer Mode Wire Viewer modal
      const wireBtn = sp.getByRole('button', { name: /wire|raw request|inspect request/i }).first();
      await expect(wireBtn).toBeVisible();
      await wireBtn.click();
      const wireDialog = sp.locator('dialog[open], [role="dialog"]').first();
      await expect(wireDialog).toBeVisible();
      const wireText = (await wireDialog.textContent()) ?? '';
      expect(wireText).toContain('/v1/chat/completions');
      expect(wireText).not.toContain(wireAuditKey);
      expect(wireText).not.toContain('mock_secret_session_987654321');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C01-07: tabs (open/switch/read) + screenshot (vision-capable model vs non-vision omission) + PageFeedback', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        extraHostPermissions: ['<all_urls>']
      });
      await requireUserScriptsEnabled(harness);

      const articleTab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });

      // Phase A: Non-vision model (o3-mini) must omit screenshot tool while still exposing tabs.
      await seedConfiguredAgent(harness, suite, {
        roles: {
          agent: { providerId: 'openai', modelId: 'o3-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        },
        safety: { agentConfirmBeforeWrites: false }
      });

      const spTextOnly = await harness.openSidePanel(articleTab.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c01-07-open',
            name: 'tabs',
            arguments: { action: 'open', url: suite.web.url('/spa'), background: true, wait: 'load' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Opened /spa tab without vision.'] });
      await askAndWaitForDone(spTextOnly, 'Open the SPA page in a background tab');

      const phaseATools = extractDeclaredToolNames(suite.ai.requests[0]?.json);
      expect(phaseATools).toContain('tabs');
      expect(phaseATools).toContain('read_page');
      expect(phaseATools).not.toContain('screenshot');
      await spTextOnly.close();

      const sw = await harness.getServiceWorker();
      const spaTabId = await sw.evaluate(async expectedPrefix => {
        const tabs = await chrome.tabs.query({});
        const match = tabs.find(t => typeof t.url === 'string' && t.url.startsWith(expectedPrefix));
        return match?.id ?? -1;
      }, suite.web.url('/spa'));
      expect(spaTabId).toBeGreaterThan(0);

      // Phase B: Vision-capable model (gpt-4o-mini) exposes screenshot + tabs read/switch + PageFeedback.
      await seedConfiguredAgent(harness, suite, {
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        },
        safety: { agentConfirmBeforeWrites: false }
      });

      const spVision = await harness.openSidePanel(articleTab.tabId);
      const phaseBStart = suite.ai.requests.length;

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-c01-07-read', name: 'tabs', arguments: { action: 'read', tab_id: spaTabId, mode: 'text' } },
          { id: 'tc-c01-07-sw', name: 'tabs', arguments: { action: 'switch', tab_id: articleTab.tabId } }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-c01-07-ss', name: 'screenshot', arguments: { area: 'visible' } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c01-07-break',
            name: 'run_js',
            arguments: {
              environment: 'isolated',
              code: "const el = document.getElementById('theme-target'); if (el) el.style.display = 'none'; return 'hidden';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Read /spa tab, captured screenshot, and observed PageFeedback alert.']
      });

      await askAndWaitForDone(spVision, 'Read SPA tab, screenshot article, then hide main content');

      const phaseBTools = extractDeclaredToolNames(suite.ai.requests[phaseBStart]?.json);
      expect(phaseBTools).toContain('screenshot');
      expect(phaseBTools).toContain('tabs');

      const spaReadOut = getToolMessageByCallId(suite.ai.requests[phaseBStart + 1]?.json, 'tc-c01-07-read');
      expect(spaReadOut).toBeDefined();
      expect(spaReadOut).toContain('Rendered SPA content for route: home');

      const imageUrls = extractImageDataUrlsFromMessages(suite.ai.requests[phaseBStart + 2]?.json);
      expect(imageUrls.length).toBeGreaterThanOrEqual(1);
      const firstImage = imageUrls[0] ?? '';
      expect(firstImage.length).toBeGreaterThan(1_000);
      expect(firstImage).toMatch(/^data:image\/(?:png|jpeg|webp);base64,/);

      const breakOut = getToolMessageByCallId(suite.ai.requests[phaseBStart + 3]?.json, 'tc-c01-07-break') ?? '';
      expect(breakOut).toContain('Tool note (from WukongMind, trusted):');
      const noteIdx = breakOut.indexOf('Tool note (from WukongMind, trusted):');
      const openIdx = breakOut.indexOf('<untrusted_web_content');
      const closeIdx = breakOut.lastIndexOf('</untrusted_web_content>');
      expect(openIdx === -1 || noteIdx < openIdx || noteIdx > closeIdx).toBe(true);
      expect(breakOut).toMatch(/broken|dropped|text|height|links|form/i);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T3-C01-08: Confirmation gate (confirmWrites) + notify + Saved Answers auto-save + 8s UndoToast restore', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      await seedConfiguredAgent(harness, suite, {
        safety: { agentConfirmBeforeWrites: true }
      });

      const articleUrl = suite.web.url('/article');
      const tab = await harness.openTargetTab(articleUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      // Turn A: Short uncited reply must NOT auto-save to savedAnswers.
      suite.ai.enqueueTurn({ textChunks: ['Done, tweaked spacing.'] });
      await askAndWaitForDone(sp, 'Quick spacing tweak');
      expect(await readIdbStore(sp, 'savedAnswers')).toHaveLength(0);

      // Turn B: notify gated by confirmation + substantive cited answer (>= 200 chars).
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-c01-08-notify',
            name: 'notify',
            arguments: { title: 'Digest Ready', body: 'Your article notes were saved.' }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: [
          `Notification delivered. According to [Designing Reliable Local-First Browser Extensions](${articleUrl}), deterministic verification against real Chromium ensures Manifest V3 service workers, dynamic declarativeNetRequest rules, confirmation gates, and user script worlds stay predictable across every session.`
        ]
      });

      await askInSidePanel(sp, 'Notify me and give a cited summary of this article');

      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(ui.confirmationCard).toContainText('Digest Ready');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible();

      const sw = await harness.getServiceWorker();
      const preNotifications = await sw.evaluate(() => chrome.notifications.getAll());
      expect(Object.keys(preNotifications)).toHaveLength(0);

      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const notifyOut = getToolMessageByCallId(suite.ai.requests[2]?.json, 'tc-c01-08-notify');
      expect(notifyOut).toBeDefined();
      expect(notifyOut).toContain('Sent notification: Digest Ready');

      const auditEntries = await readIdbStore<{ kind?: string }>(sp, 'auditLog');
      expect(auditEntries.some(entry => entry.kind === 'confirm')).toBe(true);

      await expect
        .poll(async () => (await readIdbStore<Record<string, unknown>>(sp, 'savedAnswers')).length, {
          timeout: 10_000
        })
        .toBe(1);
      const savedAfterTurnB = await readIdbStore<Record<string, unknown>>(sp, 'savedAnswers');
      expect(JSON.stringify(savedAfterTurnB)).toContain('/article');
      expect(JSON.stringify(savedAfterTurnB)).not.toContain('Done, tweaked spacing.');

      // Open History, verify substantive answer is listed and short reply is absent.
      await ui.historyBtn.click();
      await expect(sp.locator('body')).toContainText('Designing Reliable Local-First Browser Extensions');
      expect((await sp.locator('body').textContent()) ?? '').not.toContain('Done, tweaked spacing.');

      // Delete saved answer and immediately restore via 8s UndoToast.
      const deleteBtn = sp.getByRole('button', { name: /delete|remove/i }).first();
      await expect(deleteBtn).toBeVisible();
      await deleteBtn.click();

      const undoBtn = sp.locator('[role="status"], [data-toast]').getByRole('button', { name: /undo/i }).first();
      await expect(undoBtn).toBeVisible({ timeout: 5_000 });
      await undoBtn.click();

      await expect
        .poll(async () => (await readIdbStore<Record<string, unknown>>(sp, 'savedAnswers')).length, {
          timeout: 10_000
        })
        .toBe(1);
      const restored = await readIdbStore<Record<string, unknown>>(sp, 'savedAnswers');
      expect(JSON.stringify(restored)).toContain('Designing Reliable Local-First Browser Extensions');
      await expect(sp.locator('body')).toContainText('Designing Reliable Local-First Browser Extensions');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });
});
