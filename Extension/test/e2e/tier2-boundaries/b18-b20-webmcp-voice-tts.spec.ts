import { type Page, expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import {
  LEARNED_COMMUNITY_READER_JS,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  extractLatestPageContext,
  findInvalidGeminiSchemaViolations,
  getExtensionOnlyErrors,
  getToolMessageByCallId,
  getToolMessagesFromRequest,
  readDownloadUtf8,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { EXTENSION_PAGE_PATHS, TEST_IDS, goldRingLocator, settingsLocators, sidepanelLocators } from '../helpers/selectors';

interface SiteStateSnapshot {
  readonly host?: string;
  readonly slots?: Readonly<
    Record<
      string,
      {
        readonly status?: string;
        readonly failure?: { readonly code?: string; readonly date?: string };
      }
    >
  >;
}

let suite: MockSuite;

function assertNoExtensionErrors(harness: ExtensionHarness): void {
  const extErrors = getExtensionOnlyErrors(harness);
  expect(extErrors.pageErrors).toEqual([]);
  expect(extErrors.consoleErrors).toEqual([]);
}

async function declineConfirmationCard(sidepanel: Page, timeoutMs = 15_000): Promise<void> {
  const ui = sidepanelLocators(sidepanel);
  await expect(ui.confirmationCard).toBeVisible({ timeout: timeoutMs });
  await expect(goldRingLocator(sidepanel, 'needsYou')).toBeVisible({ timeout: timeoutMs });
  const denyBtn = ui.confirmationCard.getByRole('button', { name: /decline|deny|cancel|reject|don't|no/i }).first();
  await expect(denyBtn).toBeVisible();
  await denyBtn.click();
}

function buildDeepNestedObject(depth: number): Record<string, unknown> {
  let current: Record<string, unknown> = { leaf: 'deep' };
  for (let i = 0; i < depth; i += 1) {
    current = { nested: current };
  }
  return current;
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

test.describe('F18 — Boundary & Security: WebMCP Shim & Learn-on-Ask System', () => {
  test('T2-F18-01: page_tool_call ALWAYS prompts confirmation on site.* even with confirmBeforeWrites=false and declining does not invoke window.__webmcpCalls', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentConfirmBeforeWrites: false, agentPageToolsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-refund-decline',
            name: 'page_tool_call',
            arguments: { name: 'site.submit_refund', arguments: { orderId: 'ORD-900', amount: 50 } }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Refund declined.'] });

      await askInSidePanel(sp, 'Submit refund for ORD-900');
      await expect(sidepanelLocators(sp).confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).confirmationCard).toContainText('site.submit_refund');
      await declineConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const calls = await tab.page.evaluate(() => (window as unknown as { __webmcpCalls?: unknown[] }).__webmcpCalls ?? []);
      expect(calls).toHaveLength(0);
      const refundDeclineMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f18-refund-decline');
      expect(refundDeclineMsg).toBeDefined();
      expect(refundDeclineMsg ?? '').toMatch(/declined|denied|cancelled/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F18-02: page_tool_call refuses execution if page URL navigates while confirmation card is displayed', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentConfirmBeforeWrites: true, agentPageToolsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-nav-race',
            name: 'page_tool_call',
            arguments: { name: 'site.lookup_order', arguments: { orderId: 'ORD-NAV-1' } }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Skipped because page navigated.'] });

      await askInSidePanel(sp, 'Lookup order ORD-NAV-1');
      await expect(sidepanelLocators(sp).confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });

      // Navigate away BEFORE clicking Allow
      const articleUrl = suite.web.url('/article');
      await tab.page.goto(articleUrl, { waitUntil: 'load' });

      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const navRaceMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f18-nav-race');
      expect(navRaceMsg).toBeDefined();
      expect(navRaceMsg ?? '').toMatch(/url.*chang|page.*chang|navigat|different page/i);
      expect(tab.page.url()).toBe(articleUrl);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F18-03: page_tool_call rejects invalid arguments, >64 KB payload, nesting depth >8, and nonexistent tool without invoking page tools', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentConfirmBeforeWrites: false, agentPageToolsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-bad-schema',
            name: 'page_tool_call',
            arguments: { name: 'site.lookup_order', arguments: { orderId: '', extra: 1 } }
          },
          {
            id: 'tc-f18-too-big',
            name: 'page_tool_call',
            arguments: { name: 'site.lookup_order', arguments: { orderId: 'x'.repeat(70_000) } }
          },
          {
            id: 'tc-f18-too-deep',
            name: 'page_tool_call',
            arguments: { name: 'site.filter_items', arguments: buildDeepNestedObject(10) }
          },
          {
            id: 'tc-f18-missing-tool',
            name: 'page_tool_call',
            arguments: { name: 'site.nonexistent_tool', arguments: {} }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Rejected all 4 invalid calls.'] });

      await askAndWaitForDone(sp, 'Test invalid page tool calls');

      await expect(sidepanelLocators(sp).confirmationCard).toBeHidden();
      const calls = await tab.page.evaluate(() => (window as unknown as { __webmcpCalls?: unknown[] }).__webmcpCalls ?? []);
      expect(calls).toHaveLength(0);

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(4);
      expect(toolMessages[0] ?? '').toMatch(/schema|invalid|argument|required|property|orderId/i);
      expect(toolMessages[1] ?? '').toMatch(/64\s*kb|65,?536|size|too large|limit|bytes/i);
      expect(toolMessages[2] ?? '').toMatch(/depth|nested|nesting|too deep|max.*depth|limit|invalid/i);
      expect(toolMessages[3] ?? '').toMatch(/not found|unknown|nonexistent|no tool/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F18-04: site_learning_report is refused on built-in Discourse forum and records 14-day cooldown on /community/*', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentPageToolsEnabled: true }
      });

      // 1. Refused on built-in Discourse forum
      const discTab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const spDisc = await harness.openSidePanel(discTab.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-rep-disc',
            name: 'site_learning_report',
            arguments: { slot: 'read_topic', outcome: 'gave_up', reason: 'test' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Discourse already has a built-in reader.'] });
      await askAndWaitForDone(spDisc, 'Report learning failure on Discourse');

      const repDiscMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f18-rep-disc');
      expect(repDiscMsg).toBeDefined();
      expect(repDiscMsg ?? '').toMatch(/built-in|supported|not applicable|cannot|already/i);

      // 2. Recorded on /community/thread-101 with 14-day cooldown reflected in next <page_context>
      const commTab = await harness.openTargetTab(suite.web.url('/community/thread-101'), { waitUntil: 'load' });
      const spComm = await harness.openSidePanel(commTab.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-rep-comm',
            name: 'site_learning_report',
            arguments: { slot: 'read_topic', outcome: 'gave_up', reason: 'too dynamic' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Recorded learning cooldown for this community site.'] });
      await askAndWaitForDone(spComm, 'Give up learning community reader');

      const siteStates = await readIdbStore<SiteStateSnapshot>(spComm, 'siteStates');
      const localState = siteStates.find(s => s.host === '127.0.0.1');
      expect(localState?.slots?.read_topic?.status).toBe('failed');
      expect(localState?.slots?.read_topic?.failure?.code).toBe('gave_up');

      // Follow-up turn includes cooldown status in <page_context>
      const reqCountBefore = suite.ai.requests.length;
      suite.ai.enqueueTurn({ textChunks: ['Falling back to read_page during cooldown.'] });
      await askAndWaitForDone(spComm, 'Read this thread');

      const pageContextBlock = extractLatestPageContext(suite.ai.requests[reqCountBefore]?.json);
      expect(pageContextBlock).toContain('<page_context>');
      expect(pageContextBlock).toMatch(/failed|gave_up|cooldown|read_page/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F18-05: SiteToolVerifier refuses unverified/broken provides script and refuses when browserScriptsEnabled=false without counting toward 3-failure cap', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: {
          browserScriptsEnabled: false,
          agentPageToolsEnabled: true,
          agentSaveScriptsWithoutAsking: true
        }
      });

      const tab = await harness.openTargetTab(suite.web.url('/community/thread-101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Phase 1: browserScriptsEnabled=false -> 3 refusals do NOT count toward 3-failure cap
      for (let i = 1; i <= 3; i += 1) {
        suite.ai.enqueueTurn({
          toolCalls: [
            {
              id: `tc-f18-off-${i}`,
              name: 'script_save',
              arguments: {
                name: 'Community Reader Off',
                match_rules: [`${suite.web.origin}/community/*`],
                environment: 'isolated',
                provides: ['read_topic'],
                js: LEARNED_COMMUNITY_READER_JS
              }
            }
          ]
        });
      }
      suite.ai.enqueueTurn({ textChunks: ['Scripts are turned off in settings.'] });
      await askAndWaitForDone(sp, 'Try saving reader while scripts are turned off');

      for (const reqIdx of [1, 2, 3]) {
        const offMsg = getToolMessageByCallId(suite.ai.requests[reqIdx]?.json, `tc-f18-off-${reqIdx}`);
        expect(offMsg).toBeDefined();
        expect(offMsg ?? '').toMatch(/turned off|disabled|scripts.*off|browserScriptsEnabled/i);
        expect(offMsg ?? '').not.toMatch(/three attempts failed/i);
      }
      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);
      const statesAfterOff = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      expect(statesAfterOff.find(s => s.host === '127.0.0.1')?.slots?.read_topic?.status).not.toBe('failed');

      // Phase 2: Re-enable scripts, submit constant/unfaithful reader 3 times -> SiteToolVerifier refuses & hits refused_3
      await seedConfiguredAgent(harness, suite, {
        safety: {
          browserScriptsEnabled: true,
          agentPageToolsEnabled: true,
          agentSaveScriptsWithoutAsking: true
        }
      });

      const fakeConstantReaderJs = `(() => {
        const mc = document.modelContext || navigator.modelContext;
        if (!mc || typeof mc.registerTool !== 'function') return;
        mc.registerTool({
          name: 'read_topic',
          description: 'Broken constant reader',
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
          annotations: { readOnlyHint: true },
          execute: async () => ({
            shape: {
              id: '999',
              title: 'Constant Fake Title',
              url: location.origin + '/community/thread-999',
              posts: [{ number: 1, author: 'fake', body: 'This constant fabricated body never exists on any page.', date: '2026-01-01' }]
            },
            page: 1,
            total_pages: 1
          })
        });
      })();`;

      const baseReqIndex = suite.ai.requests.length;
      for (let i = 1; i <= 3; i += 1) {
        suite.ai.enqueueTurn({
          toolCalls: [
            {
              id: `tc-f18-fake-${i}`,
              name: 'script_save',
              arguments: {
                name: 'Broken Fake Reader',
                match_rules: [`${suite.web.origin}/community/*`],
                environment: 'isolated',
                provides: ['read_topic'],
                js: fakeConstantReaderJs
              }
            }
          ]
        });
      }
      suite.ai.enqueueTurn({ textChunks: ['Verifier refused the broken reader three times.'] });
      await askAndWaitForDone(sp, 'Try saving broken constant reader');

      const thirdRefusalMsg = getToolMessageByCallId(suite.ai.requests[baseReqIndex + 3]?.json, 'tc-f18-fake-3');
      expect(thirdRefusalMsg).toBeDefined();
      expect(thirdRefusalMsg ?? '').toMatch(/three|3.*(?:attempts|failed|refused)|stop/i);
      expect(await readIdbStore(sp, 'scripts')).toHaveLength(0);

      const statesAfterFake = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      const readSlot = statesAfterFake.find(s => s.host === '127.0.0.1')?.slots?.read_topic;
      expect(readSlot?.status).toBe('failed');
      expect(readSlot?.failure?.code).toBe('refused_3');

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F18-06: SiteFailureClassifier distinguishes login-wall service failure (keeps learned) from inline-login broken reader (marks broken)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, agentPageToolsEnabled: true, browserScriptsEnabled: true }
      });

      const threadUrl = suite.web.url('/community/thread-101');
      const tab = await harness.openTargetTab(threadUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Inject inline-login throw inside the verified reader's read_topic execute body (passes in 'ok' mode)
      const inlineFailReaderJs = LEARNED_COMMUNITY_READER_JS.replace(
        'const id = (input && input.topic_id) ? String(input.topic_id) : extractThreadId(input && input.url);',
        "if (document.querySelector('aside.inline-login')) { throw new Error('Layout changed on inline-login'); }\n      const id = (input && input.topic_id) ? String(input.topic_id) : extractThreadId(input && input.url);"
      );

      // Step 1: Save & verify reader in 'ok' mode
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-save-reader',
            name: 'script_save',
            arguments: {
              name: 'Community Reader Classifier Test',
              match_rules: [`${suite.web.origin}/community/*`],
              environment: 'isolated',
              provides: ['read_topic', 'list_latest', 'search_forum'],
              thread_match: [`${suite.web.origin}/community/thread-*`],
              list_match: [`${suite.web.origin}/community/list`],
              test_urls: [suite.web.url('/community/thread-101'), suite.web.url('/community/thread-102'), suite.web.url('/community/list')],
              js: inlineFailReaderJs
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Verified community reader saved.'] });
      await askAndWaitForDone(sp, 'Save verified community reader');

      const statesLearned = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      expect(statesLearned.find(s => s.host === '127.0.0.1')?.slots?.read_topic?.status).toBe('learned');

      // Step 2: login-wall -> service/sign-in error, slot STAYS 'learned'
      suite.web.setCommunityMode('login-wall');
      await tab.page.reload({ waitUntil: 'load' });
      const reqBeforeLoginWall = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f18-login-wall', name: 'read_topic', arguments: { url: threadUrl } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Site currently requires signing in.'] });
      await askAndWaitForDone(sp, 'Read thread behind login wall');

      const loginWallMsg = getToolMessageByCallId(suite.ai.requests[reqBeforeLoginWall + 1]?.json, 'tc-f18-login-wall');
      expect(loginWallMsg).toBeDefined();
      expect(loginWallMsg ?? '').toMatch(/sign in|log in|login|service|auth/i);
      const statesAfterWall = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      expect(statesAfterWall.find(s => s.host === '127.0.0.1')?.slots?.read_topic?.status).toBe('learned');

      // Step 3: inline-login (real posts still on page) -> tool failure, slot marked 'broken' + repair ToolNote
      suite.web.setCommunityMode('inline-login');
      await tab.page.reload({ waitUntil: 'load' });
      const reqBeforeInline = suite.ai.requests.length;
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f18-inline-break', name: 'read_topic', arguments: { url: threadUrl } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Learned reader is broken and needs repair.'] });
      await askAndWaitForDone(sp, 'Read thread with inline login sidebar');

      const inlineBreakMsg = getToolMessageByCallId(suite.ai.requests[reqBeforeInline + 1]?.json, 'tc-f18-inline-break');
      expect(inlineBreakMsg).toBeDefined();
      expect(inlineBreakMsg ?? '').toContain('Tool note (from WukongMind, trusted):');
      expect(inlineBreakMsg ?? '').toMatch(/no longer works|broken|repair/i);

      const statesAfterInline = await readIdbStore<SiteStateSnapshot>(sp, 'siteStates');
      expect(statesAfterInline.find(s => s.host === '127.0.0.1')?.slots?.read_topic?.status).toBe('broken');

      assertNoExtensionErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F18-07: Pre-save 4-probe learning cap emits trusted nudge/refusal on 5th data-source probe during learning run', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentConfirmBeforeWrites: false, agentPageToolsEnabled: true, browserScriptsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/community/thread-101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Turn 1: Learning intent + read_topic refusal (unlearned host)
      suite.ai.enqueueTurn({
        textChunks: ['Working out how to read this site.'],
        toolCalls: [{ id: 'tc-f18-cap-0', name: 'read_topic', arguments: { url: suite.web.url('/community/thread-101') } }]
      });
      // Probes 1–5 before any script_save(provides)
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f18-cap-1', name: 'network_log', arguments: { limit: 20 } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-cap-2',
            name: 'run_js',
            arguments: { environment: 'isolated', code: "return await (await fetch('/community/api/threads/101')).text();" }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-cap-3',
            name: 'run_js',
            arguments: {
              environment: 'isolated',
              code: "const d = new DOMParser().parseFromString('<p>ok</p>', 'text/html'); return d.body.textContent;"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-cap-4',
            name: 'run_js',
            arguments: { environment: 'isolated', code: 'return document.body.outerHTML.slice(0, 120);' }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-cap-5',
            name: 'run_js',
            arguments: { environment: 'isolated', code: "return await (await fetch('/community/api/list')).text();" }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Calling site_learning_report or script_save next.'] });

      await askAndWaitForDone(sp, 'Read all replies on this community thread', 30_000);

      const probe5Msg = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f18-cap-5');
      expect(probe5Msg).toBeDefined();
      expect(probe5Msg ?? '').toContain('Tool note (from WukongMind, trusted):');
      expect(probe5Msg ?? '').toMatch(/script_save|site_learning_report|probe|enough|stop exploring/i);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F19 — Boundary & Security: Gemini Live Voice Protocol, Redaction & Teardown', () => {
  test('T2-F19-01: Gemini Live rejects non-AUDIO responseModalities ["AUDIO","TEXT"] with close 1007 and surfaces clean voice error', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeGemini: true,
        consentedProviders: ['gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        const origSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function patchedSend(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
          if (typeof data === 'string') {
            try {
              const parsed = JSON.parse(data) as { setup?: { generationConfig?: { responseModalities?: string[] } } };
              if (parsed.setup?.generationConfig?.responseModalities) {
                (window as unknown as { __origModalities?: string[] }).__origModalities = [
                  ...parsed.setup.generationConfig.responseModalities
                ];
                parsed.setup.generationConfig.responseModalities = ['AUDIO', 'TEXT'];
                origSend.call(this, JSON.stringify(parsed));
                return;
              }
            } catch {
              // Forward unmodified non-JSON frames.
            }
          }
          origSend.call(this, data);
        };
      });

      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await sp.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });

      await sidepanelLocators(sp).composerMic.click();

      await expect.poll(() => Boolean(suite.ai.wsConnections[0]?.setupMessage)).toBe(true);
      await expect.poll(() => suite.ai.wsConnections[0]?.closeCode).toBe(1007);

      const origModalities = await sp.evaluate(() => (window as unknown as { __origModalities?: string[] }).__origModalities);
      expect(origModalities).toEqual(['AUDIO']);
      expect(suite.ai.wsConnections[0]?.closeReason ?? '').toContain('responseModalities');

      await expect(sidepanelLocators(sp).root).toContainText(/error|closed|disconnected|voice|1007|try again/i);
      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F19-02: Gemini Live rejects additionalProperties and empty parameters {} in tool declarations with close 1007', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeGemini: true,
        consentedProviders: ['gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        const origSend = WebSocket.prototype.send;
        let setupCount = 0;
        WebSocket.prototype.send = function patchedSend(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
          if (typeof data === 'string') {
            try {
              const parsed = JSON.parse(data) as {
                setup?: {
                  tools?: Array<{
                    functionDeclarations?: Array<{ name?: string; parameters?: Record<string, unknown> }>;
                  }>;
                };
              };
              if (parsed.setup?.tools) {
                setupCount += 1;
                if (setupCount === 1) {
                  (window as unknown as { __origTools?: unknown }).__origTools = JSON.parse(JSON.stringify(parsed.setup.tools));
                  const firstDecl = parsed.setup.tools[0]?.functionDeclarations?.[0];
                  if (firstDecl) {
                    firstDecl.parameters = {
                      ...(firstDecl.parameters ?? { type: 'OBJECT', properties: { q: { type: 'STRING' } } }),
                      additionalProperties: false
                    };
                  }
                } else if (setupCount === 2) {
                  const decls = parsed.setup.tools.flatMap(t => t.functionDeclarations ?? []);
                  const endDecl = decls.find(d => d.name === 'end') ?? decls[0];
                  if (endDecl) {
                    endDecl.parameters = {};
                  }
                }
                origSend.call(this, JSON.stringify(parsed));
                return;
              }
            } catch {
              // Forward unmodified.
            }
          }
          origSend.call(this, data);
        };
      });

      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await sp.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });

      const ui = sidepanelLocators(sp);

      // Attempt #1: additionalProperties -> close 1007
      await ui.composerMic.click();
      await expect.poll(() => Boolean(suite.ai.wsConnections[0]?.setupMessage)).toBe(true);
      await expect.poll(() => suite.ai.wsConnections[0]?.closeCode).toBe(1007);
      expect(suite.ai.wsConnections[0]?.closeReason ?? '').toMatch(/additionalProperties/i);

      const origTools = await sp.evaluate(() => (window as unknown as { __origTools?: unknown }).__origTools);
      expect(findInvalidGeminiSchemaViolations(origTools)).toEqual([]);

      // Dismiss overlay if still open, then Attempt #2: empty parameters {} -> close 1007
      const closeBtn = ui.voiceOverlay.getByRole('button', { name: /close|dismiss|stop|end/i }).first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
      }
      await ui.composerMic.click();
      await expect.poll(() => Boolean(suite.ai.wsConnections[1]?.setupMessage)).toBe(true);
      await expect.poll(() => suite.ai.wsConnections[1]?.closeCode).toBe(1007);
      expect(suite.ai.wsConnections[1]?.closeReason ?? '').toMatch(/empty parameters/i);

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F19-03: Voice spokenResult is capped at <=8,000 chars and never triggers >=80k WebSocket 1007 close on oversized page', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeGemini: true,
        consentedProviders: ['gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      await tab.page.evaluate(() => {
        const target = document.querySelector('#theme-target');
        if (target) {
          const p = document.createElement('p');
          p.textContent = 'Oversized voice context sentence for cap testing. '.repeat(2_000);
          target.appendChild(p);
        }
      });

      suite.ai.enqueueVoiceResponse({
        toolCalls: [{ id: 'vc-huge-1', name: 'read_page', args: {} }]
      });
      suite.ai.enqueueVoiceResponse({
        outputTranscription: 'Summarized the oversized article cleanly.'
      });

      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      await ui.composerMic.click();

      await expect(ui.voiceOverlay).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => Boolean(suite.ai.wsConnections[0]?.setupMessage)).toBe(true);

      await expect
        .poll(() => suite.ai.wsFrames.some(f => f.direction === 'in' && f.raw.includes('vc-huge-1')), { timeout: 15_000 })
        .toBe(true);

      const toolRespFrame = suite.ai.wsFrames.find(f => f.direction === 'in' && f.raw.includes('vc-huge-1'));
      expect(toolRespFrame).toBeDefined();
      expect(suite.ai.wsConnections[0]?.closeCode).not.toBe(1007);
      expect(Buffer.byteLength(toolRespFrame?.raw ?? '', 'utf8')).toBeLessThan(80_000);

      const parsed = toolRespFrame?.parsed as {
        toolResponse?: {
          functionResponses?: Array<{ response?: { spokenResult?: string; result?: string } }>;
        };
      };
      const fnResp = parsed?.toolResponse?.functionResponses?.[0]?.response;
      const spokenText = fnResp?.spokenResult ?? fnResp?.result ?? JSON.stringify(fnResp ?? '');
      expect(spokenText.length).toBeGreaterThan(0);
      expect(spokenText.length).toBeLessThanOrEqual(8_000);

      const stopBtn = ui.voiceOverlay.getByRole('button', { name: /stop|end|hang up|close/i }).first();
      if (await stopBtn.isVisible().catch(() => false)) {
        await stopBtn.click();
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F19-04: Gemini Live ?key= query parameter is scrubbed from Audit Log, IndexedDB stores, and Developer Mode exports', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      const secretVoiceKey = 'AIzaSy-MOCK-VOICE-SECRET-987654';
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        includeOpenAi: false,
        includeGemini: false,
        secrets: {
          gemini: { apiKey: secretVoiceKey, baseUrl: `${suite.ai.origin}/v1beta` }
        },
        consentedProviders: ['gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'Read the page for me',
        toolCalls: [{ id: 'vc-scrub-1', name: 'read_page', args: {} }]
      });
      suite.ai.enqueueVoiceResponse({
        outputTranscription: 'Here is what the article says.'
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await ui.composerMic.click();
      await expect.poll(() => Boolean(suite.ai.wsConnections[0]?.setupMessage)).toBe(true);
      await expect
        .poll(() => suite.ai.wsFrames.some(f => f.direction === 'in' && f.raw.includes('vc-scrub-1')), { timeout: 15_000 })
        .toBe(true);

      expect(suite.ai.wsConnections[0]?.queryKey).toBe(secretVoiceKey);

      const stopBtn = ui.voiceOverlay.getByRole('button', { name: /stop|end|hang up|close/i }).first();
      if (await stopBtn.isVisible().catch(() => false)) {
        await stopBtn.click();
      }

      const auditRes = await harness.sendMessage('getAuditLog', { limit: 200 }, sp);
      const [idbAudit, idbTasks, idbConvs] = await Promise.all([
        readIdbStore(sp, 'auditLog'),
        readIdbStore(sp, 'tasks'),
        readIdbStore(sp, 'conversations')
      ]);

      const settings = await harness.openSettings({ section: 'sync-export' });
      const downloadPromise = settings.waitForEvent('download');
      await settingsLocators(settings).exportJsonBtn.click();
      const exported = await readDownloadUtf8(await downloadPromise);

      for (const blob of [
        JSON.stringify(auditRes),
        JSON.stringify(idbAudit),
        JSON.stringify(idbTasks),
        JSON.stringify(idbConvs),
        exported.text
      ]) {
        expect(blob).not.toContain(secretVoiceKey);
        expect(blob).not.toContain('?key=AIzaSy');
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F19-05: Denied microphone permission and voice cost-guard/goAway teardown close cleanly without leaking sockets', async () => {
    // Part A: Denied microphone permission -> 0 WS connections & clear guidance
    const harnessA = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: false });
    try {
      await seedConfiguredAgent(harnessA, suite, {
        includeOpenAi: false,
        includeGemini: true,
        consentedProviders: ['gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      const tabA = await harnessA.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const spA = await harnessA.context.newPage();
      await spA.setViewportSize({ width: 440, height: 760 });
      await spA.addInitScript(() => {
        Object.defineProperty(navigator, 'mediaDevices', {
          configurable: true,
          value: {
            getUserMedia: async () => {
              throw new DOMException('Permission denied', 'NotAllowedError');
            }
          }
        });
      });

      await spA.goto(harnessA.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tabA.tabId }), { waitUntil: 'domcontentloaded' });
      await spA.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });

      await sidepanelLocators(spA).composerMic.click();
      await spA.waitForTimeout(500);

      expect(suite.ai.wsConnections).toHaveLength(0);
      await expect(sidepanelLocators(spA).root).toContainText(/microphone|permission|denied|allow/i);
      expect(harnessA.pageErrors).toEqual([]);
    } finally {
      await harnessA.close();
    }

    // Part B: Voice cost-guard clamping in Settings + goAway clean teardown
    const harnessB = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harnessB, suite, {
        includeOpenAi: false,
        includeGemini: true,
        consentedProviders: ['gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      const settings = await harnessB.openSettings({ section: 'voice' });
      const idleInput = settings.getByLabel(/idle timeout|silence timeout/i).first();
      await expect(idleInput).toBeVisible();
      await idleInput.fill('5');
      await settingsLocators(settings).saveSettingsBtn.click();
      await expect
        .poll(async () => {
          const lowSync = await harnessB.readStorage<{ wk_sync_voice?: { idleTimeoutSeconds?: number } }>('sync', 'wk_sync_voice');
          return lowSync.wk_sync_voice?.idleTimeoutSeconds ?? 0;
        })
        .toBe(15);

      await idleInput.fill('9999');
      await settingsLocators(settings).saveSettingsBtn.click();
      await expect
        .poll(async () => {
          const highSync = await harnessB.readStorage<{ wk_sync_voice?: { idleTimeoutSeconds?: number } }>('sync', 'wk_sync_voice');
          return highSync.wk_sync_voice?.idleTimeoutSeconds ?? 9999;
        })
        .toBe(600);

      suite.ai.enqueueVoiceResponse({
        outputTranscription: 'Server is ending session soon.',
        goAwaySeconds: 1
      });

      const tabB = await harnessB.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const spB = await harnessB.openSidePanel(tabB.tabId);
      const uiB = sidepanelLocators(spB);

      await uiB.composerMic.click();
      await expect.poll(() => Boolean(suite.ai.wsConnections[0]?.setupMessage)).toBe(true);
      await expect.poll(() => suite.ai.wsFrames.some(f => f.direction === 'out' && f.raw.includes('goAway'))).toBe(true);

      const stopBtn = uiB.voiceOverlay.getByRole('button', { name: /stop|end|hang up|close/i }).first();
      if (await stopBtn.isVisible().catch(() => false)) {
        await stopBtn.click();
      }
      await expect(uiB.voiceOverlay).toBeHidden({ timeout: 10_000 });
      await expect.poll(() => suite.ai.wsConnections[0]?.closeCode).toBeDefined();
      expect(getExtensionOnlyErrors(harnessB).pageErrors).toEqual([]);
    } finally {
      await harnessB.close();
    }
  });
});

test.describe('F20 — Boundary & Security: read_aloud Speech Engine & ListenRow', () => {
  test('T2-F20-01: read_aloud with forced google engine and no Gemini/Vertex key returns needsKey error', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: false,
        includeVertex: false,
        voice: { ttsEngine: 'google', ttsVoice: 'Kore' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        const spoken: string[] = [];
        (window as unknown as { __spokenUtterances: string[] }).__spokenUtterances = spoken;
        if ('speechSynthesis' in window) {
          window.speechSynthesis.speak = (utterance: SpeechSynthesisUtterance) => {
            spoken.push(utterance.text);
          };
        }
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await sp.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f20-nokey', name: 'read_aloud', arguments: { text: 'Force Google speech without key.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Gemini API key is needed for Google speech.'] });

      await askAndWaitForDone(sp, 'Read this with Google voice');

      expect(suite.ai.requests.filter(r => r.providerHint === 'gemini-tts')).toHaveLength(0);
      const spoken = await sp.evaluate(() => (window as unknown as { __spokenUtterances?: string[] }).__spokenUtterances ?? []);
      expect(spoken).toHaveLength(0);
      const noKeyToolMsg = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-f20-nokey');
      expect(noKeyToolMsg).toBeDefined();
      expect(noKeyToolMsg ?? '').toMatch(/needsKey|needs_key|api key|gemini.*key/i);
      expect(await sidepanelLocators(sp).listenRow.count()).toBe(0);

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F20-02: Persistent Gemini TTS HTTP 500 and 429 faults terminate cleanly with bounded retries and no crash', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini'],
        voice: { ttsEngine: 'google', ttsVoice: 'Kore' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        const spoken: string[] = [];
        (window as unknown as { __spokenUtterances: string[] }).__spokenUtterances = spoken;
        if ('speechSynthesis' in window) {
          window.speechSynthesis.speak = (utterance: SpeechSynthesisUtterance) => {
            spoken.push(utterance.text);
          };
        }
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await sp.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });

      // Case 1: Persistent HTTP 500 under forced google engine
      suite.ai.setTtsFault({ status: 500 });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f20-tts-500', name: 'read_aloud', arguments: { text: 'Persistent 500 check.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['TTS returned HTTP 500 after bounded retries.'] });

      await askInSidePanel(sp, 'Read aloud with persistent 500');
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 25_000 });

      const tts500Reqs = suite.ai.requests.filter(r => r.providerHint === 'gemini-tts');
      expect(tts500Reqs.length).toBeGreaterThanOrEqual(1);
      expect(tts500Reqs.length).toBeLessThanOrEqual(5);

      // Case 2: Persistent HTTP 429 under automatic engine
      suite.ai.reset();
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini'],
        voice: { ttsEngine: 'automatic', ttsVoice: 'Kore' }
      });
      suite.ai.setTtsFault({ status: 429, retryAfterSeconds: 1 });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f20-tts-429', name: 'read_aloud', arguments: { text: 'Persistent 429 check.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Handled persistent 429 cleanly.'] });

      await askInSidePanel(sp, 'Read aloud with persistent 429');
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 25_000 });

      const tts429Reqs = suite.ai.requests.filter(r => r.providerHint === 'gemini-tts');
      expect(tts429Reqs.length).toBeGreaterThanOrEqual(2);
      expect(tts429Reqs.length).toBeLessThanOrEqual(5);

      const spokenAfter429 = await sp.evaluate(() => (window as unknown as { __spokenUtterances?: string[] }).__spokenUtterances ?? []);
      const listenVisible = await sidepanelLocators(sp)
        .listenRow.isVisible()
        .catch(() => false);
      const tts429ToolMsg = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f20-tts-429') ?? '';
      expect(spokenAfter429.length >= 1 || listenVisible || /429|rate limit|error|failed/i.test(tts429ToolMsg)).toBe(true);

      expect(getExtensionOnlyErrors(harness).pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T2-F20-03: read_aloud rejects empty/whitespace text and missing or multi-source arguments cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini']
      });

      const articleUrl = suite.web.url('/article');
      const tab = await harness.openTargetTab(articleUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f20-ws', name: 'read_aloud', arguments: { text: '   \n\t  ' } },
          { id: 'tc-f20-empty', name: 'read_aloud', arguments: {} },
          { id: 'tc-f20-multi', name: 'read_aloud', arguments: { text: 'Hello', url: articleUrl } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Cannot read empty or ambiguous input.'] });

      await askAndWaitForDone(sp, 'Read invalid inputs');

      expect(suite.ai.requests.filter(r => r.providerHint === 'gemini-tts')).toHaveLength(0);
      await expect(sidepanelLocators(sp).listenRow).toBeHidden();

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json);
      expect(toolMessages.length).toBeGreaterThanOrEqual(3);
      for (const msg of toolMessages.slice(0, 3)) {
        expect(msg).toMatch(/empty|invalid|exactly one|provide|required|ambiguous/i);
      }

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F20-04: Stopping read_aloud mid-playback halts audio, dismisses ListenRow, and leaves Side Panel ready', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: false,
        voice: { ttsEngine: 'automatic' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        const w = window as unknown as { __speechCancelled?: boolean; __spokenCount?: number };
        w.__speechCancelled = false;
        w.__spokenCount = 0;
        if ('speechSynthesis' in window) {
          window.speechSynthesis.speak = () => {
            w.__spokenCount = (w.__spokenCount ?? 0) + 1;
          };
          window.speechSynthesis.cancel = () => {
            w.__speechCancelled = true;
          };
        }
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
      await sp.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f20-stop-play',
            name: 'read_aloud',
            arguments: { text: 'First long paragraph for stop verification. Second paragraph keeps playing.' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Playing audio now.'] });

      await askAndWaitForDone(sp, 'Read aloud');

      const ui = sidepanelLocators(sp);
      await expect(ui.listenRow).toBeVisible({ timeout: 15_000 });

      const stopBtn = ui.listenRow.getByRole('button', { name: /stop|close|dismiss/i }).first();
      await expect(stopBtn).toBeVisible();
      await stopBtn.click();

      await expect(ui.listenRow).toBeHidden({ timeout: 10_000 });
      const cancelled = await sp.evaluate(() => (window as unknown as { __speechCancelled?: boolean }).__speechCancelled);
      expect(cancelled).toBe(true);

      suite.ai.enqueueTurn({ textChunks: ['Ready after stopping audio.'] });
      await askAndWaitForDone(sp, 'Confirm ready');
      await expect(ui.conversationList).toContainText('Ready after stopping audio.');
      await expect(ui.listenRow).toBeHidden();

      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T2-F20-05: Citation stripping removes [#3] and #N citations while preserving regular numeric quantities', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini'],
        voice: { ttsEngine: 'google', ttsVoice: 'Kore' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f20-citations',
            name: 'read_aloud',
            arguments: {
              text: 'Benchmarks rose 42% across 3,500 runs costing $19.95 in 2026 for v2.4 (#1, #2) and confirmed 100ms latency [#3] per post #12 see [Benchmarks](https://example.com/bench).'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Reading benchmark stats aloud.'] });

      await askAndWaitForDone(sp, 'Read benchmark stats aloud');

      const ttsReq = suite.ai.requests.find(r => r.providerHint === 'gemini-tts');
      expect(ttsReq).toBeDefined();
      const ttsBody = ttsReq?.body ?? '';

      for (const keep of ['42%', '3,500', '$19.95', '2026', 'v2.4', '100ms', 'Benchmarks']) {
        expect(ttsBody, `TTS stripped valid quantity "${keep}"`).toContain(keep);
      }
      for (const strip of ['[#3]', '#1', '#2', '#12', 'https://example.com/bench']) {
        expect(ttsBody, `TTS failed to strip citation/URL "${strip}"`).not.toContain(strip);
      }

      await expect(sidepanelLocators(sp).listenRow).toBeVisible({ timeout: 15_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
