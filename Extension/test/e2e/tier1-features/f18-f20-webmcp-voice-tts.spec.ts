import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  LEARNED_COMMUNITY_READER_JS,
  type SwResponse,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  findInvalidGeminiSchemaViolations,
  getToolMessagesFromRequest,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import {
  EXPECTED_LOCALIZED_COPY,
  EXTENSION_PAGE_PATHS,
  goldRingLocator,
  micPermissionLocators,
  sidepanelLocators
} from '../helpers/selectors';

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

test.describe('F18 — WebMCP Shim & Learn-on-Ask System (1.5.0)', () => {
  test('T1-F18-01: Dual-world WebMCP shim exposes document.modelContext and navigator.modelContext and coexists with native WebMCP', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentPageToolsEnabled: true } });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const state = await tab.page.evaluate(async () => {
        const w = window as unknown as {
          __webmcpShimDetected?: boolean;
          __webmcpSameContext?: boolean;
          __webmcpRegisteredCount?: number;
        };
        const docMc = (document as unknown as { modelContext?: { getTools?: () => Promise<Array<{ name: string }>> } }).modelContext;
        const tools = docMc?.getTools ? await docMc.getTools() : [];
        const docDesc =
          Object.getOwnPropertyDescriptor(Document.prototype, 'modelContext') ?? Object.getOwnPropertyDescriptor(document, 'modelContext');
        const navDesc =
          Object.getOwnPropertyDescriptor(Navigator.prototype, 'modelContext')
          ?? Object.getOwnPropertyDescriptor(navigator, 'modelContext');
        return {
          shimDetected: w.__webmcpShimDetected,
          sameContext: w.__webmcpSameContext,
          registeredCount: w.__webmcpRegisteredCount,
          statusText: document.querySelector('#webmcp-status')?.textContent?.trim(),
          toolNames: tools.map(t => t.name),
          hasDocDescriptor: docDesc !== undefined,
          docDescriptorConfigurable: docDesc?.configurable,
          hasNavDescriptor: navDesc !== undefined
        };
      });

      expect(state.shimDetected).toBe(true);
      expect(state.sameContext).toBe(true);
      expect(state.registeredCount).toBe(4);
      expect(state.statusText).toBe('Registered 4 WebMCP tools');
      expect(state.toolNames).toEqual(['lookup_order', 'submit_refund', 'filter_items', 'slow_lookup']);
      expect(state.hasDocDescriptor).toBe(true);
      expect(state.docDescriptorConfigurable).toBe(false);
      expect(state.hasNavDescriptor).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F18-02: page_tools_list discovers both site.* and script.<id>.* tools wrapped as untrusted content', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentPageToolsEnabled: true, agentSaveScriptsWithoutAsking: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      // Step A: Save isolated userscript that registers a WebMCP tool
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-save-cart',
            name: 'script_save',
            arguments: {
              name: 'Cart Helper Tool',
              match_rules: [`${suite.web.origin}/webmcp*`],
              environment: 'isolated',
              js: "document.modelContext.registerTool({ name: 'summarize_cart', description: 'Reads cart total', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }, execute: async () => ({ total: 42 }) });"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Cart Helper Tool.'] });
      await askAndWaitForDone(sp, 'Save Cart Helper Tool');
      await tab.page.reload({ waitUntil: 'load' });

      // Step B: Call page_tools_list
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f18-list', name: 'page_tools_list', arguments: {} }] });
      suite.ai.enqueueTurn({ textChunks: ['Found site.lookup_order and script cart tool.'] });
      await askAndWaitForDone(sp, 'What page tools are available here?');

      const listToolReq = getToolMessagesFromRequest(suite.ai.requests.at(-1)?.json).join('\n');
      expect(listToolReq).toContain('<untrusted_web_content tool="page_tools_list">');
      expect(listToolReq).toContain('site.lookup_order');
      expect(listToolReq).toContain('site.submit_refund');
      expect(listToolReq).toContain('site.filter_items');
      expect(listToolReq).toContain('site.slow_lookup');
      expect(listToolReq).toMatch(/script\.[^.\s"]+\.summarize_cart/);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Found site.lookup_order and script cart tool.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F18-03: page_tool_call on site.* ALWAYS prompts confirmation card (even when confirmBeforeWrites is OFF) and executes on approval', async () => {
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
            id: 'tc-f18-call-site',
            name: 'page_tool_call',
            arguments: { name: 'site.lookup_order', arguments: { orderId: 'ORD-7788' } }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Order ORD-7788 is shipped via MockPost.'] });

      await askInSidePanel(sp, 'Check status of order ORD-7788');
      await expect(sidepanelLocators(sp).confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).confirmationCard).toContainText('site.lookup_order');
      await expect(sidepanelLocators(sp).confirmationCard).toContainText('ORD-7788');

      const callsBefore = await tab.page.evaluate(() => {
        const calls = (window as unknown as { __webmcpCalls?: unknown[] }).__webmcpCalls;
        return Array.isArray(calls) ? calls.length : 0;
      });
      expect(callsBefore).toBe(0);

      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });

      const callsAfter = await tab.page.evaluate(
        () => (window as unknown as { __webmcpCalls?: Array<{ name: string; input: { orderId?: string } }> }).__webmcpCalls ?? []
      );
      expect(callsAfter.some(c => c.name === 'lookup_order' && c.input?.orderId === 'ORD-7788')).toBe(true);

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('<untrusted_web_content');
      expect(req2).toContain('shipped');
      expect(req2).toContain('MockPost');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Order ORD-7788 is shipped via MockPost.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F18-04: page_tool_call on read-only script.<id>.* executes without prompt while mutating script tool confirms when confirmBeforeWrites is ON', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentConfirmBeforeWrites: true, agentPageToolsEnabled: true, agentSaveScriptsWithoutAsking: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-save-dual',
            name: 'script_save',
            arguments: {
              name: 'Dual Tier Script Tools',
              match_rules: [`${suite.web.origin}/webmcp*`],
              environment: 'isolated',
              js: "document.modelContext.registerTool({ name: 'read_badge', description: 'Read badge', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }, execute: async () => ({ badge: 'gold' }) }); document.modelContext.registerTool({ name: 'write_note', description: 'Write note', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: false }, execute: async (input) => { document.documentElement.dataset.wkNote = String(input.text); return { saved: true }; } });"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Dual Tier Script Tools.'] });
      await askAndWaitForDone(sp, 'Save read_badge and write_note tools');

      const scriptsRes = await harness.sendMessage<SwResponse<{ scripts: Array<{ id: string; name?: string }> }>>(
        'listScripts',
        undefined,
        sp
      );
      const scriptId = scriptsRes.data?.scripts.find(s => s.name === 'Dual Tier Script Tools')?.id;
      expect(scriptId).toBeTruthy();
      if (!scriptId) {
        throw new Error('Expected scriptId for Dual Tier Script Tools');
      }

      await tab.page.reload({ waitUntil: 'load' });

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f18-ro', name: 'page_tool_call', arguments: { name: `script.${scriptId}.read_badge`, arguments: {} } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-rw',
            name: 'page_tool_call',
            arguments: { name: `script.${scriptId}.write_note`, arguments: { text: 'hello' } }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read gold badge and saved note hello.'] });

      await askInSidePanel(sp, 'Read badge and save note hello');

      // read_badge completes automatically; confirmationCard appears only for write_note
      await expect(sidepanelLocators(sp).confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).confirmationCard).toContainText('write_note');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });

      expect(await tab.page.evaluate(() => document.documentElement.dataset.wkNote)).toBe('hello');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Read gold badge and saved note hello.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F18-05: Learned reader script passes 9-step SiteToolVerifier on /community/* and transparently backs read_topic, list_latest, and search_forum', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        safety: { agentSaveScriptsWithoutAsking: true, agentPageToolsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/community/thread-101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f18-learn',
            name: 'script_save',
            arguments: {
              name: 'Mock Community Reader',
              match_rules: [`${suite.web.origin}/community/*`],
              environment: 'isolated',
              provides: ['read_topic', 'list_latest', 'search_forum'],
              thread_match: [`${suite.web.origin}/community/thread-*`],
              list_match: [`${suite.web.origin}/community/list`],
              test_urls: [suite.web.url('/community/thread-101'), suite.web.url('/community/thread-102'), suite.web.url('/community/list')],
              js: LEARNED_COMMUNITY_READER_JS
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Learned Mock Community reader and verified all 3 slots.'] });
      await askAndWaitForDone(sp, 'Learn how to read this community site');

      expect(suite.web.requests.some(r => r.pathname === '/community/api/threads/101')).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/community/api/threads/102')).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/community/api/list')).toBe(true);
      expect(suite.web.requests.some(r => r.pathname === '/community/api/search')).toBe(true);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-f18-rt', name: 'read_topic', arguments: { url: suite.web.url('/community/thread-101') } },
          { id: 'tc-f18-sf', name: 'search_forum', arguments: { query: 'caching' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Thread 101 by alice covers prompt caching benchmarks.'] });
      await askAndWaitForDone(sp, 'Read this thread and search for caching');

      const lastReqBody = suite.ai.requests.at(-1)?.body ?? '';
      expect(lastReqBody).toContain('<untrusted_web_content');
      expect(lastReqBody).toContain('alice');
      expect(lastReqBody).toContain('Prompt Caching Benchmarks in Production');

      await sidepanelLocators(sp).thisPageBtn.click();
      await expect(sidepanelLocators(sp).thisPagePopover).toContainText('Mock Community Reader');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F18-06: Developer Mode Site Inspector displays tools/slots, executes Tool Trial Run (audited as toolTrial), and supports Forget this site', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, {
        general: { developerMode: true },
        safety: { agentPageToolsEnabled: true }
      });

      const tab = await harness.openTargetTab(suite.web.url('/webmcp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await sidepanelLocators(sp).thisPageBtn.click();
      const popover = sidepanelLocators(sp).thisPagePopover;
      await expect(popover).toBeVisible();

      const inspectorBtn = popover.getByRole('button', { name: /site inspector/i }).first();
      await expect(inspectorBtn).toBeVisible();
      await inspectorBtn.click();

      await expect(sp.locator('body')).toContainText('site.lookup_order');
      await expect(sp.locator('body')).toContainText('read_topic');
      await expect(sp.locator('body')).toContainText('list_latest');
      await expect(sp.locator('body')).toContainText('search_forum');

      const trialBtn = sp.getByRole('button', { name: /trial|try|test.*lookup_order|run/i }).first();
      await expect(trialBtn).toBeVisible();
      await trialBtn.click();

      const argsInput = sp.locator('textarea').last();
      if (await argsInput.isVisible().catch(() => false)) {
        await argsInput.fill('{"orderId":"TRIAL-99"}');
      }
      const runTrialBtn = sp.getByRole('button', { name: /^run$|run trial|execute/i }).first();
      await expect(runTrialBtn).toBeVisible();
      await runTrialBtn.click();

      await expect(sp.locator('body')).toContainText('TRIAL-99');
      await expect(sp.locator('body')).toContainText('MockPost');

      const calls = await tab.page.evaluate(
        () => (window as unknown as { __webmcpCalls?: Array<{ input?: { orderId?: string } }> }).__webmcpCalls ?? []
      );
      expect(calls.some(c => c.input?.orderId === 'TRIAL-99')).toBe(true);

      const audit = await harness.sendMessage<SwResponse<{ entries: Array<{ kind?: string; toolName?: string }> }>>(
        'getAuditLog',
        { limit: 50 },
        sp
      );
      expect((audit.data?.entries ?? []).some(e => e.kind === 'toolTrial')).toBe(true);

      const trialDialog = sp.getByTestId('tool-trial-dialog');
      if (await trialDialog.isVisible().catch(() => false)) {
        const closeTrialBtn = trialDialog.getByRole('button', { name: /close/i }).first();
        await closeTrialBtn.click();
        await expect(trialDialog).toBeHidden();
      }

      const forgetBtn = sp.getByRole('button', { name: /forget this site/i }).first();
      if (await forgetBtn.isVisible().catch(() => false)) {
        await forgetBtn.click();
      }
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F19 — Gemini Live Bidirectional Voice & Dictation', () => {
  test('T1-F19-01: mic-permission.html tab bootstrapper grants microphone access via Chromium fake media stream', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      const micPage = await harness.openMicPermission();
      await expect(micPermissionLocators(micPage).root).toBeVisible();
      await expect(micPage.locator('#mic-status')).toHaveText(EXPECTED_LOCALIZED_COPY.en.micStatusIdle);

      const grantBtn = micPage.getByRole('button', { name: /allow|enable|grant|microphone/i }).first();
      await expect(grantBtn).toBeVisible();
      await grantBtn.click();

      await expect(micPage.locator('#mic-status')).not.toHaveText(EXPECTED_LOCALIZED_COPY.en.micStatusIdle);
      await expect(micPage.locator('#mic-status')).toContainText(/granted|ready|allowed|enabled/i);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F19-02: Gemini Live WebSocket sends valid setup (AUDIO-only, Sulafat, zero additionalProperties/empty parameters) and completes handshake', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeGemini: true,
        secrets: { gemini: { apiKey: 'mock-live-key', baseUrl: `${suite.ai.origin}/v1beta` } },
        consentedProviders: ['gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'Hi',
        outputTranscription: 'Ready.',
        resumptionHandle: 'handle-abc-123'
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await ui.composerMic.click();
      await expect(ui.voiceOverlay).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => suite.ai.wsConnections.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => Boolean(suite.ai.wsConnections[0]?.setupMessage), { timeout: 10_000 }).toBe(true);

      const conn = suite.ai.wsConnections[0];
      expect(conn?.queryKey).toBe('mock-live-key');
      expect(conn?.closeCode).not.toBe(1007);

      const setup = conn?.setupMessage as
        | {
            generationConfig?: {
              responseModalities?: string[];
              speechConfig?: { voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } } };
            };
            inputAudioTranscription?: unknown;
            outputAudioTranscription?: unknown;
            contextWindowCompression?: { triggerTokens?: number; slidingWindow?: { targetTokens?: number } };
            tools?: unknown;
          }
        | undefined;

      expect(setup).toBeDefined();
      expect(setup?.generationConfig?.responseModalities).toEqual(['AUDIO']);
      expect(setup?.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe('Sulafat');
      expect(setup?.inputAudioTranscription).toBeDefined();
      expect(setup?.outputAudioTranscription).toBeDefined();
      expect(setup?.contextWindowCompression).toBeDefined();
      expect(setup?.tools).toBeDefined();
      expect(findInvalidGeminiSchemaViolations(setup?.tools)).toEqual([]);

      expect(suite.ai.wsFrames.some(f => f.direction === 'out' && f.raw.includes('setupComplete'))).toBe(true);
      expect(suite.ai.wsFrames.some(f => f.direction === 'out' && f.raw.includes('handle-abc-123'))).toBe(true);

      const stopVoiceBtn = ui.voiceOverlay.getByRole('button', { name: /stop|end|close|hang up/i }).first();
      await stopVoiceBtn.click();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F19-03: Gemini Live bidirectional audio streams 16kHz PCM up, plays 24kHz PCM down, renders voice transcript bubbles, and feeds next Agent turn', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'What is this article about?',
        outputTranscription: 'It covers reliable local-first browser extensions.',
        usage: { promptTokens: 140, responseTokens: 52, totalTokens: 192 }
      });
      suite.ai.enqueueTurn({ textChunks: ['Following up on our voice chat: section 2 covers prompt caching.'] });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await ui.composerMic.click();
      await expect(ui.voiceOverlay).toBeVisible({ timeout: 15_000 });

      await expect
        .poll(
          () =>
            suite.ai.wsFrames.filter(f => f.direction === 'in' && f.raw.includes('realtimeInput') && f.raw.includes('audio/pcm;rate=16000'))
              .length,
          { timeout: 15_000 }
        )
        .toBeGreaterThanOrEqual(5);

      await expect(ui.conversationList).toContainText('What is this article about?', { timeout: 15_000 });
      await expect(ui.conversationList).toContainText('It covers reliable local-first browser extensions.', { timeout: 15_000 });

      const stopVoiceBtn = ui.voiceOverlay.getByRole('button', { name: /stop|end|close|hang up/i }).first();
      await stopVoiceBtn.click();

      await askAndWaitForDone(sp, 'Tell me more about section 2');
      const agentReqBody = suite.ai.requests.find(r => r.pathname === '/v1/chat/completions')?.body ?? '';
      expect(agentReqBody).toContain('reliable local-first browser extensions');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F19-04: Gemini Live executes shared voice tool (read_page), caps spokenResult <= 8,000 chars, and sends compliant toolResponse', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeGemini: true,
        consentedProviders: ['gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        flags: { voiceEnabled: true }
      });

      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'Read the headings on this page',
        outputTranscription: 'Checking the page structure.',
        toolCalls: [{ id: 'vc-read-1', name: 'read_page', args: {} }]
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await ui.composerMic.click();
      await expect(ui.voiceOverlay).toBeVisible({ timeout: 15_000 });

      await expect
        .poll(() => suite.ai.wsFrames.some(f => f.direction === 'in' && f.raw.includes('toolResponse') && f.raw.includes('vc-read-1')), {
          timeout: 15_000
        })
        .toBe(true);

      const toolRespFrame = suite.ai.wsFrames.find(
        f => f.direction === 'in' && f.raw.includes('toolResponse') && f.raw.includes('vc-read-1')
      );
      expect(toolRespFrame).toBeDefined();
      expect(Buffer.byteLength(toolRespFrame?.raw ?? '', 'utf8')).toBeLessThan(80_000);
      expect(toolRespFrame?.raw).toContain('Designing Reliable Local-First Browser Extensions');

      const parsed = toolRespFrame?.parsed as {
        toolResponse?: { functionResponses?: Array<{ id?: string; name?: string; response?: { spokenResult?: string } }> };
      } | null;
      const fnResp = parsed?.toolResponse?.functionResponses?.[0];
      expect(fnResp?.id).toBe('vc-read-1');
      expect(fnResp?.name).toBe('read_page');
      if (typeof fnResp?.response?.spokenResult === 'string') {
        expect(fnResp.response.spokenResult.length).toBeLessThanOrEqual(8000);
      }
      expect(suite.ai.wsConnections[0]?.closeCode).not.toBe(1007);

      const stopVoiceBtn = ui.voiceOverlay.getByRole('button', { name: /stop|end|close|hang up/i }).first();
      await stopVoiceBtn.click();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F19-05: Gemini Live hand_off_to_agent sends WHEN_IDLE briefing and executes BrowserAgent task on active tab', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini'],
        voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
        safety: { agentConfirmBeforeWrites: false },
        flags: { voiceEnabled: true }
      });

      suite.ai.enqueueVoiceResponse({
        inputTranscription: 'Make this page dark',
        outputTranscription: 'Handing that off to the agent.',
        toolCalls: [{ id: 'vc-handoff-1', name: 'hand_off_to_agent', args: { request: 'Make this page dark' } }]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-dark-1',
            name: 'inject_css',
            arguments: {
              id: 'dark-mode',
              css: '#theme-target { background-color: rgb(20, 17, 14) !important; color: rgb(244, 238, 226) !important; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Applied dark mode to the article.'] });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await ui.composerMic.click();
      await expect(ui.voiceOverlay).toBeVisible({ timeout: 15_000 });

      await expect
        .poll(() => tab.page.evaluate(() => getComputedStyle(document.querySelector('#theme-target') as HTMLElement).backgroundColor), {
          timeout: 20_000
        })
        .toBe('rgb(20, 17, 14)');

      await expect(ui.conversationList).toContainText('Applied dark mode to the article.');
      expect(suite.ai.wsFrames.some(f => f.direction === 'in' && f.raw.includes('vc-handoff-1'))).toBe(true);
      expect(suite.ai.wsFrames.some(f => f.direction === 'in' && f.raw.includes('WHEN_IDLE'))).toBe(true);
      expect(suite.ai.requests.some(r => r.pathname === '/v1/chat/completions' && r.body.includes('Make this page dark'))).toBe(true);

      const stopVoiceBtn = ui.voiceOverlay.getByRole('button', { name: /stop|end|close|hang up/i }).first();
      await stopVoiceBtn.click();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F19-06: Tapping mic without Gemini/Vertex key falls back to Web Speech dictation and fills composer-input', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeOpenAi: true, includeGemini: false });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });

      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        class MockSpeechRecognition {
          lang = 'en-US';
          interimResults = true;
          continuous = false;
          onstart: (() => void) | null = null;
          onresult: ((ev: unknown) => void) | null = null;
          onend: (() => void) | null = null;
          onerror: ((ev: unknown) => void) | null = null;
          start(): void {
            setTimeout(() => {
              this.onstart?.();
              this.onresult?.({
                resultIndex: 0,
                results: [Object.assign([{ transcript: 'Summarize the three sections', confidence: 0.99 }], { isFinal: true })]
              });
              this.onend?.();
            }, 40);
          }
          stop(): void {
            this.onend?.();
          }
          abort(): void {
            this.onend?.();
          }
        }
        const w = window as unknown as Record<string, unknown>;
        w.SpeechRecognition = MockSpeechRecognition;
        w.webkitSpeechRecognition = MockSpeechRecognition;
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });

      const ui = sidepanelLocators(sp);
      await ui.composerMic.click();
      await expect(ui.composerInput).toHaveValue('Summarize the three sections', { timeout: 10_000 });
      expect(suite.ai.wsConnections).toHaveLength(0);
      await expect(goldRingLocator(sp, 'idle')).toBeVisible();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F20 — read_aloud Speech Engine & Playback Bar (ListenRow)', () => {
  test('T1-F20-01: read_aloud(text) uses Gemini TTS (gemini-3.8-flash-tts, Kore, 24kHz PCM) and renders inline ListenRow', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini'],
        voice: { ttsEngine: 'automatic', ttsVoice: 'Kore' }
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f20-1', name: 'read_aloud', arguments: { text: 'Welcome to WukongMind audio playback.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Started reading aloud.'] });

      await askAndWaitForDone(sp, 'Read that welcome sentence aloud');

      const ttsReq = suite.ai.requests.find(r => r.providerHint === 'gemini-tts');
      expect(ttsReq).toBeDefined();
      expect(ttsReq?.pathname).toContain('gemini-3.8-flash-tts:generateContent');
      expect(ttsReq?.headers['x-goog-api-key'] === 'mock-gemini-key' || ttsReq?.apiKeyQuery === 'mock-gemini-key').toBe(true);
      expect(ttsReq?.body).toContain('AUDIO');
      expect(ttsReq?.body).toContain('Kore');

      expect(suite.ai.requests.find(r => r.pathname === '/v1/chat/completions' && r.body.includes('Reading aloud:'))).toBeDefined();
      await expect(sidepanelLocators(sp).listenRow).toBeVisible({ timeout: 15_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F20-02: read_aloud strips #N citations and markdown formatting before sending text to Gemini TTS', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini']
      });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f20-2', name: 'read_aloud', arguments: { topic_id: '101' } }] });
      suite.ai.enqueueTurn({
        textChunks: ['**Caching guide**: Keep the system prompt identical (#1, #2) and see [Details](https://example.com) [#3].']
      });
      suite.ai.enqueueTurn({ textChunks: ['Reading the thread summary aloud now.'] });

      await askAndWaitForDone(sp, 'Read this discussion summary to me');

      const ttsReq = suite.ai.requests.find(r => r.providerHint === 'gemini-tts');
      expect(ttsReq).toBeDefined();
      expect(ttsReq?.body).toContain('Caching guide');
      expect(ttsReq?.body).toContain('Keep the system prompt identical');
      expect(ttsReq?.body).not.toContain('#1');
      expect(ttsReq?.body).not.toContain('#2');
      expect(ttsReq?.body).not.toContain('[#3]');
      expect(ttsReq?.body).not.toContain('https://example.com');

      await expect(sidepanelLocators(sp).listenRow).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).listenRow).toContainText('Mock Discourse Discussion on Caching');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F20-03: Inline ListenRow supports Play/Pause, seek/progress scrub, speed change, and Stop', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini']
      });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f20-3',
            name: 'read_aloud',
            arguments: { text: 'Testing play, pause, seek, speed, and stop controls on the inline listen bar.' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Audio bar is ready.'] });

      await askAndWaitForDone(sp, 'Read this test line aloud');

      const listenRow = sidepanelLocators(sp).listenRow;
      await expect(listenRow).toBeVisible({ timeout: 15_000 });

      const pauseOrPlayBtn = listenRow.getByRole('button', { name: /pause|play/i }).first();
      await expect(pauseOrPlayBtn).toBeVisible();
      await pauseOrPlayBtn.click();
      await pauseOrPlayBtn.click();

      const speedControl = listenRow
        .getByRole('button', { name: /speed|1(\.0)?x|1\.25x|1\.5x/i })
        .or(listenRow.locator('select'))
        .first();
      await expect(speedControl).toBeVisible();
      if ((await speedControl.evaluate(el => el.tagName)) === 'SELECT') {
        await speedControl.selectOption('1.5');
      } else {
        await speedControl.click();
      }

      const slider = listenRow.locator('input[type="range"], [role="slider"]').first();
      await expect(slider).toBeVisible();
      if ((await slider.evaluate(el => el.tagName)) === 'INPUT') {
        await slider.fill('50');
      }

      const stopBtn = listenRow.getByRole('button', { name: /stop|close/i }).first();
      await expect(stopBtn).toBeVisible();
      await stopBtn.click();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F20-04: Gemini TTS automatically retries transient HTTP 429 with Retry-After and succeeds', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeGemini: true,
        consentedProviders: ['openai', 'gemini']
      });
      suite.ai.setTtsFault({ status: 429, retryAfterSeconds: 1, remaining: 1 });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f20-4', name: 'read_aloud', arguments: { text: 'Retry verification paragraph.' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Playback started after retry.'] });

      await askAndWaitForDone(sp, 'Read this aloud');

      expect(suite.ai.requests.filter(r => r.providerHint === 'gemini-tts').length).toBeGreaterThanOrEqual(2);
      await expect(sidepanelLocators(sp).listenRow).toBeVisible({ timeout: 15_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F20-05: read_aloud falls back to browser Web Speech API (speechSynthesis) when no Gemini key is configured', async () => {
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
        const w = window as unknown as Record<string, unknown>;
        w.__spokenUtterances = [];
        w.__speechCancelled = false;
        const synth = {
          speaking: false,
          paused: false,
          pending: false,
          getVoices: () => [{ name: 'Mock Voice', lang: 'en-US', default: true, localService: true, voiceURI: 'mock' }],
          speak: (u: { text?: string; onstart?: (() => void) | null }) => {
            synth.speaking = true;
            (w.__spokenUtterances as string[]).push(String(u?.text ?? ''));
            setTimeout(() => {
              u?.onstart?.();
            }, 10);
          },
          pause: () => {
            synth.paused = true;
          },
          resume: () => {
            synth.paused = false;
          },
          cancel: () => {
            synth.speaking = false;
            w.__speechCancelled = true;
          },
          addEventListener: () => {},
          removeEventListener: () => {}
        };
        Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: synth });
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-f20-5',
            name: 'read_aloud',
            arguments: { text: 'On-device speech synthesis fallback works without Gemini (#1).' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Reading aloud with browser speech.'] });

      await askAndWaitForDone(sp, 'Read that sentence aloud');

      expect(suite.ai.requests.filter(r => r.providerHint === 'gemini-tts')).toHaveLength(0);
      await expect(sidepanelLocators(sp).listenRow).toBeVisible({ timeout: 15_000 });

      const spoken = await sp.evaluate(() => (window as unknown as { __spokenUtterances?: string[] }).__spokenUtterances ?? []);
      expect(spoken.some(s => s.includes('On-device speech synthesis fallback works without Gemini') && !s.includes('#1'))).toBe(true);

      const stopBtn = sidepanelLocators(sp)
        .listenRow.getByRole('button', { name: /stop|close/i })
        .first();
      await stopBtn.click();
      expect(await sp.evaluate(() => Boolean((window as unknown as Record<string, unknown>).__speechCancelled))).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
