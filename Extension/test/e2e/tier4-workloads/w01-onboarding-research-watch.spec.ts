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
  getToolMessageByCallId,
  getToolMessagesFromRequest,
  putIdbRecord,
  readConsentRecord,
  readIdbStore,
  routeExternalForumHostToMock,
  seedConfiguredAgent,
  waitForNetworkHookRegistration
} from '../helpers/scenario-helpers';
import {
  EXTENSION_PAGE_PATHS,
  TEST_IDS,
  goldRingLocator,
  onboardingLocators,
  chooseProvider,
  settingsLocators,
  sidepanelLocators
} from '../helpers/selectors';

interface PageContextSnapshot {
  readonly siteId?: string;
  readonly adapter?: string;
  readonly topicId?: string | number;
}

function getOllamaToolMessageByName(requestJson: unknown, toolName: string): string | undefined {
  if (!requestJson || typeof requestJson !== 'object') {
    return undefined;
  }
  const messages = (requestJson as { readonly messages?: unknown }).messages;
  if (!Array.isArray(messages)) {
    return undefined;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const raw = messages[i];
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const msg = raw as {
      readonly role?: unknown;
      readonly tool_name?: unknown;
      readonly name?: unknown;
      readonly content?: unknown;
    };
    if (msg.role === 'tool' && (msg.tool_name === toolName || msg.name === toolName)) {
      if (typeof msg.content === 'string') {
        return msg.content;
      }
      return JSON.stringify(msg.content ?? '');
    }
  }
  return undefined;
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

test.describe('Tier 4 — Real-World Workloads (Part 1: Onboarding, Research, Local-First & Watch)', () => {
  test('T4-W01-01: First-run Onboarding -> Provider setup & consent -> Discourse research -> Summarize (SummaryCard) -> Read aloud (ListenRow) -> Watch topic (alarm refresh + notification) -> History & Saved Answer + 8s UndoToast', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: false });

      // 1. First-run Onboarding (Terms v1).
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const oUi = onboardingLocators(onboarding);
      const initialCfg = await harness.sendMessage<SwResponse<{ general: { termsVersionAccepted: number } }>>(
        'getConfig',
        undefined,
        onboarding
      );
      expect(initialCfg.success).toBe(true);
      expect(initialCfg.data?.general.termsVersionAccepted).toBe(0);
      await expect(oUi.openSidepanelBtn).toBeDisabled();

      await oUi.termsAcceptBtn.click();
      await expect
        .poll(
          async () => {
            const syncGen = await harness?.readStorage('sync', 'wk_sync_general');
            const localFlags = await harness?.readStorage('local', 'wk_local_flags');
            return {
              terms: (syncGen?.wk_sync_general as { termsVersionAccepted?: number } | undefined)?.termsVersionAccepted,
              done: (localFlags?.wk_local_flags as { onboardingCompleted?: boolean } | undefined)?.onboardingCompleted
            };
          },
          { timeout: 10_000 }
        )
        .toEqual({ terms: 1, done: true });
      await expect(oUi.openSidepanelBtn).toBeEnabled();

      // 2. Provider Setup in Settings (secrets strictly local, NO pre-seeded consent).
      const openAiKey = 'sk-w01-onboarding-key';
      const geminiKey = 'mock-gemini-tts-key';
      const settings = await harness.openSettings({ section: 'providers' });
      const sUi = settingsLocators(settings);

      await chooseProvider(settings, 'openai');
      await sUi.apiKeyInput.fill(openAiKey);
      const baseUrlInput = settings.getByLabel(/base url|endpoint/i).first();
      if (await baseUrlInput.isVisible()) {
        await baseUrlInput.fill(`${suite.ai.origin}/v1`);
      }
      await sUi.saveSettingsBtn.click();

      await chooseProvider(settings, 'gemini');
      await sUi.apiKeyInput.fill(geminiKey);
      if (await baseUrlInput.isVisible()) {
        await baseUrlInput.fill(`${suite.ai.origin}/v1beta`);
      }
      await sUi.saveSettingsBtn.click();

      // Configure model roles & voice TTS while keeping watchAutoRefreshSummaries=false for deterministic alarm polling.
      await harness.seedStorage({
        sync: {
          wk_sync_roles: {
            agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
            summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
            scripts: null,
            favorites: [],
            customModels: {}
          },
          wk_sync_safety: {
            agentMode: 'ask',
            agentSaveScriptsWithoutAsking: false,
            agentShareCookieValues: false,
            agentPageToolsEnabled: true,
            browserScriptsEnabled: true,
            browserScriptsAIEnabled: true,
            checkScriptUpdatesEnabled: true,
            forumRateLimitingEnabled: true,
            forumRequestPace: 'fast',
            watchAutoRefreshSummaries: false
          },
          wk_sync_voice: {
            provider: 'aistudio',
            voiceName: 'Sulafat',
            ttsEngine: 'google',
            ttsVoice: 'Kore',
            idleTimeoutSeconds: 20,
            sessionLimitMinutes: 15,
            dailyLimitMinutes: 30
          }
        }
      });

      const localSecrets = await harness.readStorage('local', 'wk_local_secrets');
      expect(JSON.stringify(localSecrets)).toContain(openAiKey);
      expect(JSON.stringify(localSecrets)).toContain(geminiKey);
      const syncCheck = JSON.stringify(await harness.readStorage('sync'));
      expect(syncCheck).not.toContain(openAiKey);
      expect(syncCheck).not.toContain(geminiKey);

      // 3. Open Discourse thread & verify page recognition + page card <= 2 actions.
      const topicUrl = suite.forum.url('/t/mock-discourse-discussion-on-caching/101');
      const tab = await harness.openTargetTab(topicUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      const pageCtx = await harness.sendMessage<SwResponse<PageContextSnapshot>>('getPageContext', { tabId: tab.tabId }, sp);
      expect(pageCtx.success).toBe(true);
      expect(pageCtx.data?.siteId ?? pageCtx.data?.adapter).toBe('discourse');
      expect(String(pageCtx.data?.topicId)).toBe('101');

      await expect(ui.pageCard).toBeVisible();
      const chipCount = await ui.pageCard.getByTestId('page-card-action').count();
      expect(chipCount).toBeGreaterThanOrEqual(1);
      expect(chipCount).toBeLessThanOrEqual(2);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'w01-read', name: 'read_topic', arguments: { topic_id: 101 } },
          { id: 'w01-sum', name: 'summarize_topic', arguments: { topic_id: 101 } }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: [
          '### Prompt Caching Summary\n- Keep system prompt and tool schemas byte-identical [#2].\n- Opening thread asks how extension prompt caching works [#1].'
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'w01-tts', name: 'read_aloud', arguments: { text: 'Prompt caching keeps system prompts byte identical [#2].' } },
          { id: 'w01-watch', name: 'watch_topic', arguments: { topic_id: 101 } }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: [
          `I researched [Mock Discourse Discussion on Caching](${topicUrl}), summarized the key prompt-caching findings (#1, #2), started audio playback, and began following topic 101 for new replies. Keeping the system prompt and tool declarations byte-identical maximizes prompt cache reuse across turns.`
        ]
      });

      await askInSidePanel(sp, 'Research this thread, summarize it, read the summary aloud, and follow it');

      // First-use AI data consent for OpenAI (0 requests prior to approval).
      await expect(ui.consentDialog).toBeVisible({ timeout: 15_000 });
      await expect(ui.consentDialog).toContainText(/OpenAI/i);
      // Saving a key lists models (to pick the default); no prompt may be sent.
      expect(suite.ai.requests.filter(r => r.pathname !== '/v1/models')).toHaveLength(0);
      await approveConsentDialog(sp);
      await expect(ui.consentDialog).toBeHidden({ timeout: 5_000 });

      // Handle optional second consent dialog if Gemini TTS prompts for Google Gemini.
      const geminiConsentVisible = await ui.consentDialog
        .filter({ hasText: /Gemini|Google/i })
        .waitFor({ state: 'visible', timeout: 5_000 })
        .then(() => true)
        .catch(() => false);
      if (geminiConsentVisible) {
        await approveConsentDialog(sp);
        await expect(ui.consentDialog).toBeHidden({ timeout: 5_000 });
      }

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 25_000 });

      // 4. Verify SummaryCard, tool outputs, citation-stripped Gemini TTS, ListenRow, and watch_topic.
      expect(suite.forum.requests.some(r => r.pathname === '/t/101.json')).toBe(true);
      await expect(ui.conversationList).toContainText('Prompt Caching Summary');
      await expect(ui.conversationList).toContainText('#1');
      await expect(ui.conversationList).toContainText('#2');

      const openAiReqs = suite.ai.requests.filter(r => r.providerHint === 'openai');
      const lastOpenAiJson = openAiReqs.at(-1)?.json;
      expect(getToolMessageByCallId(lastOpenAiJson, 'w01-read')).toContain('alice');
      expect(getToolMessageByCallId(lastOpenAiJson, 'w01-sum')).toContain('Prompt Caching Summary');
      expect(getToolMessageByCallId(lastOpenAiJson, 'w01-watch')).toContain('101');

      const summaryCache = await readIdbStore<Record<string, unknown>>(sp, 'summaryCache');
      expect(summaryCache.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(summaryCache)).toContain('101');

      const ttsReq = suite.ai.requests.find(r => r.providerHint === 'gemini-tts');
      expect(ttsReq).toBeDefined();
      expect(ttsReq?.pathname).toContain('gemini-3.8-flash-tts:generateContent');
      const ttsJsonStr = JSON.stringify(ttsReq?.json ?? {});
      expect(ttsJsonStr).toContain('Prompt caching keeps system prompts byte identical');
      expect(ttsJsonStr).not.toContain('[#2]');

      await expect(ui.listenRow).toBeVisible({ timeout: 15_000 });
      await ui.listenRow
        .getByRole('button', { name: /stop|close/i })
        .first()
        .click();
      await expect(ui.listenRow).toBeHidden({ timeout: 10_000 });

      // Verify watchedTopics + This page Following toggle + watch alarm new-reply notification.
      const watchedRows = await readIdbStore<Record<string, unknown>>(sp, 'watchedTopics');
      const watchedTopic = watchedRows.find(r => JSON.stringify(r).includes('101'));
      expect(watchedTopic).toBeDefined();

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const followToggle = ui.thisPagePopover
        .getByRole('switch', { name: /follow|watch/i })
        .or(ui.thisPagePopover.getByRole('checkbox', { name: /follow|watch/i }))
        .first();
      await expect(followToggle).toBeChecked();
      await ui.thisPageBtn.click();

      const sw = await harness.getServiceWorker();
      const alarms = await sw.evaluate(() => chrome.alarms.getAll());
      const watchAlarm = alarms.find(a => (a.periodInMinutes ?? 0) >= 30 && /watch|follow|topic/i.test(a.name));
      expect(watchAlarm).toBeDefined();
      if (!watchAlarm || !watchedTopic) {
        throw new Error('Expected periodic watch alarm and watchedTopics entry');
      }

      const downgradedTopic: Record<string, unknown> = {
        ...watchedTopic,
        lastPostCount: 1,
        lastNotifiedPostCount: 1
      };
      for (const field of ['highestPostNumber', 'lastSeenPostNumber', 'lastPostNumber', 'postsCount', 'postCount'] as const) {
        if (field in watchedTopic) {
          downgradedTopic[field] = 1;
        }
      }
      await putIdbRecord(sp, 'watchedTopics', downgradedTopic);

      const forumBeforeAlarm = suite.forum.requests.length;
      await sw.evaluate(alarmName => {
        chrome.alarms.create(alarmName, { delayInMinutes: 0.01 });
      }, watchAlarm.name);

      await expect
        .poll(() => suite.forum.requests.slice(forumBeforeAlarm).some(r => r.pathname === '/t/101.json'), {
          timeout: 15_000
        })
        .toBe(true);

      await expect
        .poll(
          async () => {
            const notifications = await sw.evaluate(() => chrome.notifications.getAll());
            return Object.keys(notifications).length;
          },
          { timeout: 10_000 }
        )
        .toBeGreaterThanOrEqual(1);

      // 5. History, Saved Answer & 8-Second UndoToast restore.
      await expect
        .poll(async () => (await readIdbStore<Record<string, unknown>>(sp, 'savedAnswers')).length, {
          timeout: 10_000
        })
        .toBeGreaterThanOrEqual(1);

      await ui.historyBtn.click();
      await expect(sp.locator('body')).toContainText('Mock Discourse Discussion on Caching');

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
        .toBeGreaterThanOrEqual(1);

      // 6. Consent & Secret Isolation hygiene.
      const consentLocal = await harness.readStorage('local', 'wk_local_consent');
      expect(readConsentRecord(consentLocal, 'openai')?.status).toBe('allowed');
      const finalSync = JSON.stringify(await harness.readStorage('sync'));
      expect(finalSync).not.toContain(openAiKey);
      expect(finalSync).not.toContain(geminiKey);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T4-W01-02: Multi-forum cross-community research (WordPress + Hacker News + Reddit) -> Workspace file_write synthesis report -> file_read verification -> Saved Answers persistence', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        hostResolverRules: ['MAP news.ycombinator.com 127.0.0.1', 'MAP hn.algolia.com 127.0.0.1', 'MAP www.reddit.com 127.0.0.1'],
        extraHostPermissions: [
          'http://news.ycombinator.com/*',
          'https://news.ycombinator.com/*',
          'http://hn.algolia.com/*',
          'https://hn.algolia.com/*',
          'http://www.reddit.com/*',
          'https://www.reddit.com/*'
        ]
      });

      await routeExternalForumHostToMock(harness.context, 'https://hn.algolia.com/**', suite.forum);
      await routeExternalForumHostToMock(harness.context, 'https://www.reddit.com/**', suite.forum);

      await seedConfiguredAgent(harness, suite, {
        safety: { forumRateLimitingEnabled: true, forumRequestPace: 'fast' }
      });

      // 1. WordPress Research
      const wpUrl = suite.forum.url('/wp/2026/05/mock-wp-post/');
      const wpTab = await harness.openTargetTab(wpUrl, { waitUntil: 'load' });
      const spWp = await harness.openSidePanel(wpTab.tabId);

      const wpCtx = await harness.sendMessage<SwResponse<PageContextSnapshot>>('getPageContext', { tabId: wpTab.tabId }, spWp);
      expect(wpCtx.data?.siteId ?? wpCtx.data?.adapter).toBe('wordpress');
      expect(String(wpCtx.data?.topicId)).toBe('42');

      const wpReqStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'w02-wp-read', name: 'read_topic', arguments: { topic_id: 42 } },
          { id: 'w02-wp-comm', name: 'search_comments', arguments: { query: 'Nested' } }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-fw-wp',
            name: 'file_write',
            arguments: {
              path: 'reports/cross-community.md',
              content: '# Cross-Community Research\n\n## WordPress\n- Post #42 by WP Author (Reader Two nested reply)\n',
              mode: 'overwrite'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Collected WordPress post #42 and initialized reports/cross-community.md.'] });
      await askAndWaitForDone(spWp, 'Read this WordPress post and start our cross-community report', 25_000);

      expect(suite.forum.requests.some(r => r.pathname === '/wp/wp-json/wp/v2/posts/42')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/wp/wp-json/wp/v2/comments')).toBe(true);
      expect(getToolMessageByCallId(suite.ai.requests[wpReqStart + 1]?.json, 'w02-wp-read')).toContain('Mock WordPress Article');

      // 2. Hacker News Research
      const hnUrl = `http://news.ycombinator.com:${suite.forum.port}/item?id=42001`;
      const hnTab = await harness.openTargetTab(hnUrl, { waitUntil: 'load' });
      const spHn = await harness.openSidePanel(hnTab.tabId);

      const hnCtx = await harness.sendMessage<SwResponse<PageContextSnapshot>>('getPageContext', { tabId: hnTab.tabId }, spHn);
      expect(hnCtx.data?.siteId ?? hnCtx.data?.adapter).toBe('hackernews');
      expect(String(hnCtx.data?.topicId)).toBe('42001');

      const hnReqStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'w02-hn-read', name: 'read_topic', arguments: { topic_id: 42001 } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-fw-hn',
            name: 'file_write',
            arguments: {
              path: 'reports/cross-community.md',
              content: '## Hacker News\n- Story #42001 by pg_mock (commenter1 -> commenter2)\n',
              mode: 'append'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Appended Hacker News story 42001 findings to reports/cross-community.md.'] });
      await askAndWaitForDone(spHn, 'Read this HN discussion and append to the report', 25_000);

      expect(suite.forum.requests.some(r => r.pathname === '/api/v1/items/42001')).toBe(true);
      expect(getToolMessageByCallId(suite.ai.requests[hnReqStart + 1]?.json, 'w02-hn-read')).toContain(
        'Show HN: Mock Local Extension Architecture'
      );

      // 3. Reddit Research + file_read Verification + Saved Answer Persistence
      const rdUrl = `http://www.reddit.com:${suite.forum.port}/r/testing/comments/1abc2de/mock_reddit_post/`;
      const rdTab = await harness.openTargetTab(rdUrl, { waitUntil: 'load' });
      const spRd = await harness.openSidePanel(rdTab.tabId);

      const rdCtx = await harness.sendMessage<SwResponse<PageContextSnapshot>>('getPageContext', { tabId: rdTab.tabId }, spRd);
      expect(rdCtx.data?.siteId ?? rdCtx.data?.adapter).toBe('reddit');
      expect(['1abc2de', String(Number.parseInt('1abc2de', 36))]).toContain(String(rdCtx.data?.topicId));

      const rdReqStart = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'w02-rd-read', name: 'read_topic', arguments: { url: rdUrl } },
          { id: 'w02-rd-search', name: 'search_forum', arguments: { query: 'mock', category: 'testing' } }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w02-fw-rd',
            name: 'file_write',
            arguments: {
              path: 'reports/cross-community.md',
              content: '## Reddit\n- Thread 1abc2de by op_user (expanded c1-c5 via morechildren)\n',
              mode: 'append'
            }
          },
          { id: 'w02-fr-verify', name: 'file_read', arguments: { path: 'reports/cross-community.md' } }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: [
          `Completed cross-community synthesis across [WordPress Post #42](${wpUrl}), [HN Story 42001](${hnUrl}), and [Reddit r/testing 1abc2de](${rdUrl}). All three communities were verified in reports/cross-community.md including nested comments and morechildren expansion.`
        ]
      });
      await askAndWaitForDone(spRd, 'Add Reddit findings, verify the full report with file_read, and present the synthesis', 30_000);

      expect(suite.forum.requests.some(r => r.pathname === '/comments/1abc2de.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname === '/api/morechildren.json')).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname.includes('/comments/1abc2de/_/c2.json'))).toBe(true);
      expect(suite.forum.requests.some(r => r.pathname.includes('/svc/shreddit/'))).toBe(true);

      expect(getToolMessageByCallId(suite.ai.requests[rdReqStart + 1]?.json, 'w02-rd-read')).toContain('Mock Reddit Post Title');

      const fileReadOut = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'w02-fr-verify') ?? '';
      expect(fileReadOut).toContain('## WordPress');
      expect(fileReadOut).toContain('## Hacker News');
      expect(fileReadOut).toContain('## Reddit');

      const workspaceFiles = await readIdbStore<{ path?: string; content?: string }>(spRd, 'workspaceFiles');
      const reportFile = workspaceFiles.find(f => f.path === 'reports/cross-community.md');
      expect(reportFile?.content).toContain('## WordPress');
      expect(reportFile?.content).toContain('## Hacker News');
      expect(reportFile?.content).toContain('## Reddit');

      // Reload Side Panel and verify Saved Answer persists across reload in both UI and IDB.
      await spRd.reload({ waitUntil: 'domcontentloaded' });
      const rdUi = sidepanelLocators(spRd);
      await expect(rdUi.root).toBeVisible();
      await rdUi.historyBtn.click();
      await expect(spRd.locator('body')).toContainText('cross-community synthesis');

      const savedAnswers = await readIdbStore<Record<string, unknown>>(spRd, 'savedAnswers');
      expect(savedAnswers.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(savedAnswers)).toContain('reports/cross-community.md');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T4-W01-03: Zero-key local-first journey: Chrome Built-in AI Summarizer (dual SW+SP stub) + Local Ollama with live DNR Rule 1 Origin stripping + /api/tags catalog + page analysis', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({ dismissOnboarding: true });
      suite.ai.setRejectChromeExtensionOrigin(true);

      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeOllama: true,
        consentedProviders: [],
        roles: {
          agent: { providerId: 'ollama', modelId: 'llama3.2:latest' },
          summary: { providerId: 'chromeBuiltin', modelId: 'summarizer' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const localSecrets = (await harness.readStorage('local', 'wk_local_secrets')).wk_local_secrets as
        | Record<string, { apiKey?: string }>
        | undefined;
      expect(Object.keys(localSecrets ?? {})).toEqual(['ollama']);
      expect(localSecrets?.ollama?.apiKey).toBeUndefined();

      // 1. Live DNR Rule 1 + /api/tags catalog fetch with ZERO Origin header.
      const rules = await harness.getDynamicDnrRules();
      const rule1 = rules.find(r => r.id === 1);
      expect(rule1).toBeDefined();
      expect(rule1?.condition.initiatorDomains).toEqual([harness.extensionId]);
      expect(rule1?.condition.requestDomains).toEqual(expect.arrayContaining(['localhost', '127.0.0.1']));
      expect(rule1?.action.requestHeaders).toEqual(
        expect.arrayContaining([expect.objectContaining({ header: 'origin', operation: 'remove' })])
      );

      const settings = await harness.openSettings({ section: 'providers' });
      await chooseProvider(settings, 'ollama');
      const refreshBtn = settings.getByRole('button', { name: /refresh|fetch|models|load/i }).first();
      await expect(refreshBtn).toBeVisible();
      await refreshBtn.click();

      await expect.poll(() => suite.ai.requests.some(r => r.pathname === '/api/tags'), { timeout: 10_000 }).toBe(true);
      await expect(settings.locator('body')).toContainText('llama3.2:latest');
      await settings.close();

      // 2. Install dual SW + Side Panel Chrome Built-in AI Summarizer stub.
      const sw = await harness.getServiceWorker();
      await sw.evaluate(() => {
        const g = globalThis as unknown as Record<string, unknown>;
        g.__wkSwAvail = false;
        g.__wkSwSumm = false;
        g.Summarizer = {
          availability: async () => {
            g.__wkSwAvail = true;
            return 'available';
          },
          create: async () => ({
            summarize: async (text: string) => {
              g.__wkSwSumm = true;
              return `Built-in Chrome Summarizer: ${String(text).slice(0, 80)}`;
            },
            destroy: () => {}
          })
        };
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__wkSpAvail = false;
        w.__wkSpSumm = false;
        w.Summarizer = {
          availability: async () => {
            w.__wkSpAvail = true;
            return 'available';
          },
          create: async () => ({
            summarize: async (text: string) => {
              w.__wkSpSumm = true;
              return `Built-in Chrome Summarizer: ${String(text).slice(0, 80)}`;
            },
            destroy: () => {}
          })
        };
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await expect(sp.getByTestId(TEST_IDS.sidepanelRoot)).toBeVisible();
      const spUi = sidepanelLocators(sp);

      // 3. Zero-Key Ollama tool loop + Built-in AI Summarizer (zero cloud consent!).
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'w03-rp', name: 'read_page', arguments: { mode: 'structure' } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w03-sum',
            name: 'summarize_topic',
            arguments: {
              text: 'Designing Reliable Local-First Browser Extensions covers MV3 service workers, DNR rules, and prompt caching.'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Local analysis complete using Ollama llama3.2:latest and Chrome Built-in AI Summarizer.']
      });

      await askAndWaitForDone(sp, 'Analyze this page locally and summarize it without cloud keys', 25_000);

      await expect(spUi.consentDialog).toBeHidden();
      await expect(spUi.conversationList).toContainText(
        'Local analysis complete using Ollama llama3.2:latest and Chrome Built-in AI Summarizer.'
      );

      const ollamaReqs = suite.ai.requests.filter(r => r.providerHint === 'ollama');
      expect(ollamaReqs.length).toBeGreaterThanOrEqual(4);
      for (const req of ollamaReqs) {
        expect(req.originHeader).toBeUndefined();
      }
      expect(
        suite.ai.requests.filter(r => r.providerHint === 'openai' || r.providerHint === 'anthropic' || r.providerHint === 'gemini')
      ).toHaveLength(0);

      const swFlags = await sw.evaluate(() => {
        const g = globalThis as unknown as Record<string, unknown>;
        return { avail: Boolean(g.__wkSwAvail), summ: Boolean(g.__wkSwSumm) };
      });
      const spFlags = await sp.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return { avail: Boolean(w.__wkSpAvail), summ: Boolean(w.__wkSpSumm) };
      });
      expect(swFlags.avail || spFlags.avail).toBe(true);
      expect(swFlags.summ || spFlags.summ).toBe(true);

      const finalChatReq = ollamaReqs.filter(r => r.pathname === '/api/chat').at(-1);
      const allToolMsgs = getToolMessagesFromRequest(finalChatReq?.json);
      const readPageOut =
        getOllamaToolMessageByName(finalChatReq?.json, 'read_page')
        ?? allToolMsgs.find(m => m.includes('Designing Reliable Local-First Browser Extensions'));
      const summarizeOut =
        getOllamaToolMessageByName(finalChatReq?.json, 'summarize_topic')
        ?? allToolMsgs.find(m => m.includes('Built-in Chrome Summarizer:'));
      expect(readPageOut).toBeDefined();
      expect(readPageOut ?? '').toContain('Designing Reliable Local-First Browser Extensions');
      expect(summarizeOut).toBeDefined();
      expect(summarizeOut ?? '').toContain('Built-in Chrome Summarizer:');

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });

  test('T4-W01-04: Multi-tab cross-origin investigation: tabs (open/list) + http_request + cookies_get confirmation gate + MAIN-world network_log + Vision screenshot turn', async () => {
    let harness: ExtensionHarness | null = null;
    try {
      harness = await launchExtensionContext({
        dismissOnboarding: true,
        extraHostPermissions: ['<all_urls>'],
        extraPermissions: ['cookies']
      });

      // Capture from page load needs the document-start hook, which is registered only in Developer Mode.
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        },
        safety: { agentMode: 'ask', agentShareCookieValues: false }
      });
      await waitForNetworkHookRegistration(harness, true);

      // Seed browser cookies, navigate to /spa, trigger MAIN-world fetches into network_log ring buffer.
      const tabA = await harness.openTargetTab(suite.web.url('/cookies/set'), { waitUntil: 'load' });
      await tabA.page.goto(suite.web.url('/spa'), { waitUntil: 'load' });
      await tabA.page.click('#trigger-fetch');
      await expect(tabA.page.locator('#fetch-result')).toContainText('alpha');
      await tabA.page.evaluate(async () => {
        await fetch('/cookies/echo?setResp=1', {
          headers: { 'X-Client-Secret': 'hdr-secret-w01-04', Authorization: 'Bearer hdr-secret-w01-04' }
        });
      });

      const sp = await harness.openSidePanel(tabA.tabId);
      const ui = sidepanelLocators(sp);
      const discourseUrl = suite.forum.url('/t/mock-discourse-discussion-on-caching/101');

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w04-tabs-open',
            name: 'tabs',
            arguments: { action: 'open', url: discourseUrl, background: true, wait: 'load' }
          },
          { id: 'w04-tabs-list', name: 'tabs', arguments: { action: 'list' } },
          { id: 'w04-net-spa', name: 'network_log', arguments: { url_filter: 'spa-data', include_bodies: true } },
          { id: 'w04-net-ck', name: 'network_log', arguments: { url_filter: 'cookies/echo', include_bodies: true } },
          { id: 'w04-ss', name: 'screenshot', arguments: { area: 'visible' } }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'w04-http',
            name: 'http_request',
            arguments: {
              url: suite.web.url('/api/spa-data?inv=1'),
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{"check":42}',
              send_cookies: false
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'w04-ck', name: 'cookies_get', arguments: { domain: '127.0.0.1' } }]
      });
      suite.ai.enqueueTurn({
        textChunks: [
          'Cross-origin investigation complete: opened Discourse tab, inspected network log, verified screenshot, completed POST, and checked cookies safely.'
        ]
      });

      await askInSidePanel(sp, 'Investigate this SPA across tabs, inspect network and screenshot, POST probe, and check cookies');

      // Confirmation #0: opening a tab on another site (another port) by a URL the agent wrote itself (finding 3).
      await expect(ui.confirmationCard).toBeVisible({ timeout: 20_000 });
      await expect(ui.confirmationCard).toContainText('/t/mock-discourse-discussion-on-caching/101');
      await approveConfirmationCard(sp);
      await expect(ui.confirmationCard).toBeHidden({ timeout: 10_000 });

      // Confirmation #1: http_request POST
      await expect(ui.confirmationCard).toBeVisible({ timeout: 20_000 });
      await expect(ui.confirmationCard).toContainText('/api/spa-data');
      expect(suite.web.requests.filter(r => r.method === 'POST' && r.pathname === '/api/spa-data')).toHaveLength(0);
      await approveConfirmationCard(sp);
      await expect(ui.confirmationCard).toBeHidden({ timeout: 10_000 });

      // Confirmation #2: cookies_get
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(ui.confirmationCard).toContainText(/cookies?_get|cookie/i, { timeout: 15_000 });
      await approveConfirmationCard(sp);

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 25_000 });

      // Verify live Chrome tabs include opened Discourse tab.
      const sw = await harness.getServiceWorker();
      const liveTabUrls = await sw.evaluate(async () => (await chrome.tabs.query({})).map(t => t.url ?? ''));
      expect(liveTabUrls.some(url => url.includes('/t/mock-discourse-discussion-on-caching/101'))).toBe(true);

      const turn2Json = suite.ai.requests[1]?.json;
      const tabsListOut = getToolMessageByCallId(turn2Json, 'w04-tabs-list') ?? '';
      expect(tabsListOut).toContain('/spa');
      expect(tabsListOut).toContain('/t/mock-discourse-discussion-on-caching/101');

      const netSpaOut = getToolMessageByCallId(turn2Json, 'w04-net-spa') ?? '';
      expect(netSpaOut).toContain('alpha');
      expect(netSpaOut).toContain('beta');

      const netCkOut = getToolMessageByCallId(turn2Json, 'w04-net-ck') ?? '';
      expect(netCkOut).not.toContain('hdr-secret-w01-04');
      expect(netCkOut).not.toContain('wk_resp_secret');
      expect(netCkOut).not.toContain('never_expose_me');

      const images = extractImageDataUrlsFromMessages(turn2Json);
      expect(images.length).toBeGreaterThanOrEqual(1);
      expect((images[0] ?? '').length).toBeGreaterThan(1_000);
      expect(images[0] ?? '').toMatch(/^data:image\/(?:jpeg|png|webp);base64,/);

      const postReqs = suite.web.requests.filter(r => r.method === 'POST' && r.pathname === '/api/spa-data');
      expect(postReqs).toHaveLength(1);
      expect(postReqs[0]?.body).toBe('{"check":42}');

      const ckOut = getToolMessageByCallId(suite.ai.requests[3]?.json, 'w04-ck') ?? '';
      expect(ckOut).toMatch(/wk_session|cookie.*permission|permission.*cookie|not granted/i);
      expect(ckOut).not.toContain('mock_secret_session_987654321');

      const auditEntries = await readIdbStore<{ kind?: string }>(sp, 'auditLog');
      expect(auditEntries.some(e => e.kind === 'fetch' || e.kind === 'step')).toBe(true);
      expect(auditEntries.some(e => e.kind === 'confirm')).toBe(true);

      assertNoHarnessErrors(harness);
    } finally {
      if (harness) {
        await harness.close();
      }
    }
  });
});
