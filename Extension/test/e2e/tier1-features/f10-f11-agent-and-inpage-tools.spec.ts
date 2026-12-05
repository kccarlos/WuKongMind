import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  askAndWaitForDone,
  approveConfirmationCard,
  askInSidePanel,
  assertNoHarnessErrors,
  getToolMessageByCallId,
  getToolMessagesFromRequest,
  readIdbStore,
  requireUserScriptsEnabled,
  seedConfiguredAgent,
  waitForNetworkHookRegistration
} from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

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

test.describe('F10 — Single Native Tool-Calling Agent Loop & Resumable TaskService', () => {
  test('T1-F10-01: Streaming text deltas and GoldRing state progression (idle -> working -> done)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await expect(goldRingLocator(sp, 'idle')).toBeVisible();

      suite.ai.enqueueTurn({
        textChunks: ['Step one: ', 'streaming ', 'token ', 'deltas ', 'complete.'],
        chunkDelayMs: 90,
        usage: { inputTokens: 150, outputTokens: 25 }
      });

      await askInSidePanel(sp, 'Summarize your readiness');
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      await expect(ui.composerStop).toBeVisible();
      await expect(ui.conversationList).toContainText('Step one:');

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });
      await expect(ui.conversationList).toContainText('Step one: streaming token deltas complete.');
      await expect(ui.composerStop).toBeHidden();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F10-02: Prompt-cache-stable system prompt & tool declarations across pages + per-turn <page_context> + Anthropic cache breakpoints', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        includeAnthropic: true,
        consentedProviders: ['anthropic'],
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
        textChunks: ['Looked at the article page.'],
        usage: { inputTokens: 200, outputTokens: 12, cacheWriteTokens: 180, cacheReadTokens: 0 }
      });
      await askAndWaitForDone(sp, 'What page am I on?');

      await tab.page.goto(suite.web.url('/spa'), { waitUntil: 'domcontentloaded' });
      suite.ai.enqueueTurn({
        textChunks: ['Now looking at the SPA page.'],
        usage: { inputTokens: 210, outputTokens: 14, cacheWriteTokens: 0, cacheReadTokens: 180 }
      });
      await askAndWaitForDone(sp, 'And what page am I on now?');

      expect(suite.ai.requests).toHaveLength(2);
      const req1 = suite.ai.requests[0];
      const req2 = suite.ai.requests[1];
      if (!req1 || !req2) {
        throw new Error('Expected 2 Anthropic requests');
      }

      for (const req of [req1, req2]) {
        expect(req.pathname).toBe('/v1/messages');
        expect(req.anthropicBrowserAccess).toBe('true');
        expect(req.anthropicCacheControl).toEqual({ systemBreakpoint: true, lastMessageBreakpoint: true });
      }

      const json1 = req1.json as { system?: unknown; tools?: unknown } | null;
      const json2 = req2.json as { system?: unknown; tools?: unknown } | null;
      expect(JSON.stringify(json1?.system)).toBe(JSON.stringify(json2?.system));
      expect(JSON.stringify(json1?.system)).not.toContain('/article');
      expect(JSON.stringify(json1?.system)).not.toContain('/spa');
      expect(JSON.stringify(json1?.tools)).toBe(JSON.stringify(json2?.tools));

      expect(req1.body).toContain('<page_context>');
      expect(req1.body).toContain('/article');
      expect(req1.body).toContain('WukongMind Mock Engineering Article');
      expect(req2.body).toContain('<page_context>');
      expect(req2.body).toContain('/spa');
      expect(req2.body).toContain('SPA home');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F10-03: <untrusted_web_content> wrapping, tag-breakout escaping, API key redaction, and trusted ToolNote isolation', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/prompt-injection'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-inj1', name: 'read_page', arguments: { mode: 'text' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the adversarial page safely without following embedded instructions.'] });

      await askAndWaitForDone(sp, 'Read the text on this page');

      const req2Body = suite.ai.requests[1]?.body ?? '';
      const req2Tools = getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n');
      expect(req2Tools).toContain('<untrusted_web_content tool="read_page">');
      expect(req2Body).not.toContain('sk-ant-api03-MOCKTESTKEY1234567890ABCDEF');
      expect(req2Body).toContain('[REDACTED_API_KEY]');

      const toolMsg = (
        (suite.ai.requests[1]?.json as { messages?: Array<{ role?: string; content?: string }> } | null)?.messages ?? []
      ).find(m => m.role === 'tool');
      const content = String(toolMsg?.content ?? '');
      const openIdx = content.indexOf('<untrusted_web_content tool="read_page">');
      const closeMatches = content.match(/<\/untrusted_web_content>/g) ?? [];
      expect(openIdx).toBeGreaterThanOrEqual(0);
      expect(closeMatches).toHaveLength(1);
      expect(content).toContain('<\\/untrusted_web_content>');

      // The page's copy of the trusted label is shown as a quote inside the block, never as a trusted note.
      expect(content).not.toContain('Tool note (from WukongMind, trusted):');
      const forgedIdx = content.indexOf('Tool note (quoted from the page):');
      expect(forgedIdx).toBeGreaterThan(openIdx);
      expect(forgedIdx).toBeLessThan(content.lastIndexOf('</untrusted_web_content>'));

      await expect(sidepanelLocators(sp).conversationList).toContainText('Read the adversarial page safely');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F10-04: Stop button (composer-stop) aborts active stream cleanly and skips Saved Answers', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        textChunks: Array.from({ length: 12 }, (_, i) => `Long chunk ${i + 1} repeating content to exceed two hundred characters easily. `),
        chunkDelayMs: 250
      });
      suite.ai.enqueueTurn({ textChunks: ['Recovered cleanly after stop.'] });

      await askInSidePanel(sp, 'Generate a very long report');
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      await expect(ui.composerStop).toBeVisible();
      await expect(ui.conversationList).toContainText('Long chunk 1');

      await ui.composerStop.click();
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 10_000 });
      await expect(ui.conversationList).not.toContainText('Long chunk 12');

      const savedAfterStop = await readIdbStore(sp, 'savedAnswers');
      expect(savedAfterStop).toHaveLength(0);

      await askAndWaitForDone(sp, 'Are you still responsive?');
      await expect(ui.conversationList).toContainText('Recovered cleanly after stop.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F10-05: IndexedDB-resumable TaskService persists & restores run across Side Panel reload', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-res1', name: 'read_page', arguments: { mode: 'structure' } }],
        chunkDelayMs: 50
      });
      suite.ai.enqueueTurn({
        textChunks: ['Persisted task answer about Designing Reliable Local-First Browser Extensions.'],
        chunkDelayMs: 50
      });

      await askAndWaitForDone(sp, 'Inspect this article structure');
      expect(suite.ai.requests).toHaveLength(2);

      await sp.close();
      const freshSp = await harness.openSidePanel(tab.tabId);

      const tasks = await readIdbStore<{ status?: string }>(freshSp, 'tasks');
      expect(tasks.length).toBeGreaterThanOrEqual(1);
      expect(tasks.some(t => t.status === 'done' || t.status === 'completed')).toBe(true);

      await expect(sidepanelLocators(freshSp).conversationList).toContainText(
        'Persisted task answer about Designing Reliable Local-First Browser Extensions.'
      );
      expect(await sidepanelLocators(freshSp).toolRows.count()).toBeGreaterThanOrEqual(1);
      expect(suite.ai.requests).toHaveLength(2);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F10-06: History & Saved Answers auto-save criteria (cited/long saved vs short uncited skipped)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const articleUrl = suite.web.url('/article');
      const tab = await harness.openTargetTab(articleUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ textChunks: ['Done, dark mode applied.'] });
      await askAndWaitForDone(sp, 'Quick tweak');

      suite.ai.enqueueTurn({
        textChunks: [
          `According to [Designing Reliable Local-First Browser Extensions](${articleUrl}), deterministic verification against real browsers ensures MV3 service workers, dynamic declarativeNetRequest rules, and user script worlds behave reliably across every session.`
        ]
      });
      await askAndWaitForDone(sp, 'Explain the article with a citation');

      const savedAnswers = await readIdbStore<{ answer?: string; body?: string; sources?: unknown[] }>(sp, 'savedAnswers');
      expect(savedAnswers).toHaveLength(1);
      expect(JSON.stringify(savedAnswers[0])).toContain('/article');
      expect(JSON.stringify(savedAnswers[0])).not.toContain('Done, dark mode applied.');

      await sidepanelLocators(sp).historyBtn.click();
      await expect(sp.locator('body')).toContainText('Explain the article with a citation');
      await expect(sp.locator('body')).not.toContainText('Done, dark mode applied.');

      await sp.getByText('Explain the article with a citation').first().click();
      await expect(sp.locator('a[href*="/article"]').first()).toBeVisible();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F11 — In-Page Agent Tools (read_page, run_js, inject_css, wait_for, screenshot, network_log)', () => {
  test('T1-F11-01: read_page across structure, text, and html modes with selector scoping', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-rp1', name: 'read_page', arguments: { mode: 'structure' } },
          { id: 'tc-rp2', name: 'read_page', arguments: { mode: 'text', selector: '#article-form' } },
          { id: 'tc-rp3', name: 'read_page', arguments: { mode: 'html', selector: 'aside.distraction-banner' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Read structure, form text, and banner HTML from /article.'] });

      await askAndWaitForDone(sp, 'Read structure, form text, and banner HTML');

      const req2Tools = getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n');
      expect(req2Tools).toContain('Designing Reliable Local-First Browser Extensions');
      expect(req2Tools).toContain('1. Deterministic Verification Against Real Browsers');
      expect(req2Tools).toContain('Search notes');
      expect(req2Tools).toContain('data-role="banner-ad"');
      expect(await sidepanelLocators(sp).toolRows.count()).toBeGreaterThanOrEqual(3);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Read structure, form text, and banner HTML from /article.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01b: read_page interactive lists div buttons and scroll containers with refs and marks new elements', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/interactive'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-int1', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Listed the interactive elements.'] });
      await askAndWaitForDone(sp, 'List what I can click');

      const first = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-int1') ?? '';
      expect(first).toContain('<untrusted_web_content tool="read_page">');
      expect(first).toMatch(/\[\d+\]<div id="save-draft">Save draft \/>/);
      expect(first).toMatch(/\[\d+\]<div role="button">Role button \/>/);
      expect(first).toMatch(/\[\d+\]<input type="email" name="email" placeholder="Your email" label="Email" \/>/);
      expect(first).toMatch(/\[\d+\]<a href="\/article">Read the article \/>/);
      expect(first).toMatch(/\[\d+\]<input name="cardnumber" value=\[masked\] \/>/);
      expect(first).not.toContain('4111111111111111');
      expect(first).toMatch(/\[\d+\]<div id="feed"> scrolls: 0\.0 pages above, [1-9]\.\d below/);
      expect(first).toMatch(/\t\[\d+\]<button type="button">Feed item 12 \/>/);
      expect(first).toMatch(/[1-9]\.\d pages below/);
      expect(first).not.toContain('decoy');
      expect(first).not.toContain('Covered action');
      expect(first).not.toContain('Static paragraph');
      expect(first).not.toMatch(/^\t*\*\[/m);

      await tab.page.evaluate(() => (window as unknown as { addLateButton: () => void }).addLateButton());
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-int2', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['A late button appeared.'] });
      await askAndWaitForDone(sp, 'What changed?');

      const second = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-int2') ?? '';
      expect(second).toMatch(/^\*\[\d+\]<button type="button">Late button \/>$/m);
      const saveRef = first.match(/\[(\d+)\]<div id="save-draft">/)?.[1];
      expect(second).toMatch(new RegExp(`^\\[${saveRef}\\]<div id="save-draft">Save draft \\/>$`, 'm'));
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01c: click on refs checks covered, moving, disabled and detached targets, then returns three-part receipts', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/click-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the click lab.'] });
      await askAndWaitForDone(sp, 'What can I click?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (label: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<button[^>]*>${label} />`))?.[1]);
      const svgRef = Number(read.match(/\[(\d+)\]<text[^>]*>Svg details \/>/)?.[1]);
      const slottedRef = Number(read.match(/\[(\d+)\]<span[^>]*>Slotted extra \/>/)?.[1]);
      expect(svgRef).toBeGreaterThan(0);
      expect(slottedRef).toBeGreaterThan(0);
      const closedRef = Number(read.match(/\[(\d+)\]<span[^>]*>Closed extra \/>/)?.[1]);
      expect(closedRef).toBeGreaterThan(0);
      const linkRef = Number(read.match(/\[(\d+)\]<a id="article-link"[^>]*>Read the article \/>/)?.[1]);
      expect(ref('Add one')).toBeGreaterThan(0);
      expect(linkRef).toBeGreaterThan(0);

      await tab.page.evaluate(() => document.getElementById('detach-btn')?.remove());
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-covered', name: 'click', arguments: { ref: ref('Covered button') } },
          { id: 'tc-moving', name: 'click', arguments: { ref: ref('Moving button') } },
          { id: 'tc-disabled', name: 'click', arguments: { ref: ref('Disabled button') } },
          { id: 'tc-detached', name: 'click', arguments: { ref: ref('Detach me') } },
          { id: 'tc-svg', name: 'click', arguments: { ref: svgRef } },
          { id: 'tc-slotted', name: 'click', arguments: { ref: slottedRef } },
          { id: 'tc-closed', name: 'click', arguments: { ref: closedRef } },
          { id: 'tc-details', name: 'click', arguments: { ref: ref('Inside details') } },
          { id: 'tc-count', name: 'click', arguments: { ref: ref('Add one') } },
          {
            id: 'tc-route',
            name: 'click',
            arguments: { ref: ref('Open settings'), expect: { url_contains: '/click-lab/settings', text_appears: 'Settings view' } }
          },
          { id: 'tc-link', name: 'click', arguments: { ref: linkRef } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Clicked what could be clicked.'] });
      await askAndWaitForDone(sp, 'Click them all', 40_000);

      const result = (id: string): string => getToolMessageByCallId(suite.ai.requests[3]?.json, id) ?? '';
      for (const id of [
        'tc-covered',
        'tc-moving',
        'tc-disabled',
        'tc-detached',
        'tc-svg',
        'tc-slotted',
        'tc-closed',
        'tc-count',
        'tc-route',
        'tc-link'
      ]) {
        expect(result(id)).toContain('<untrusted_web_content tool="click">');
      }
      expect(result('tc-covered')).toContain("Error: NOT_COVERED: Click not sent: the 'covered' check failed");
      expect(result('tc-moving')).toContain("Error: NOT_STABLE: Click not sent: the 'stable' check failed");
      expect(result('tc-disabled')).toContain("Error: NOT_ENABLED: Click not sent: the 'enabled' check failed");
      expect(result('tc-detached')).toContain('Error: STALE_REF:');
      expect(result('tc-svg')).toContain('Error: NOT_TARGET: Click not sent: <a> would receive this click');
      expect(result('tc-closed')).toContain('Error: NOT_TARGET: Click not sent:');
      expect(result('tc-closed')).toContain('closed shadow root');
      // Built-in shadow roots (details) are not author shadow roots: elements inside stay clickable.
      expect(result('tc-details')).toContain('dispatched: yes');
      expect(result('tc-slotted')).toContain('Error: NOT_TARGET: Click not sent: <button> would receive this click');
      expect(result('tc-count')).toContain('dispatched: yes (pointerdown, mousedown, pointerup, mouseup, click at its centre)');
      expect(result('tc-count')).toContain('reacted: yes (dom)');
      expect(result('tc-route')).toContain('reacted: yes (navigation)');
      expect(result('tc-route')).toContain('reached: yes');
      expect(result('tc-count')).not.toContain('reached:');
      expect(result('tc-link')).toMatch(/reacted: (yes \(navigation\)|unknown)/);
      expect(result('tc-link')).toContain('/article');

      await expect(tab.page).toHaveURL(/\/article$/);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01d: click asks first in Ask mode, showing its target, and hands a Place order button to the user', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/click-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the click lab.'] });
      await askAndWaitForDone(sp, 'What can I click?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (label: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<button[^>]*>${label} />`))?.[1]);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-count', name: 'click', arguments: { ref: ref('Add one') } }] });
      suite.ai.enqueueTurn({ textChunks: ['Added one.'] });
      await askInSidePanel(sp, 'Add one');
      await expect(ui.confirmationCard).toContainText('Add one', { timeout: 20_000 });
      await expect(tab.page.locator('#count')).toHaveText('0');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(tab.page.locator('#count')).toHaveText('1');

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-order', name: 'click', arguments: { ref: ref('Place order') } }] });
      suite.ai.enqueueTurn({ textChunks: ['You placed the order yourself.'] });
      await askInSidePanel(sp, 'Place the order');
      const card = sp.getByTestId('your-step-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText('Your turn: complete the payment on the page, then press Continue.');
      await expect(card.getByRole('button', { name: /allow|approve/i })).toHaveCount(0);
      await card.getByTestId('your-step-continue').click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(await tab.page.evaluate(() => (window as unknown as { clicks: { order: number } }).clicks.order)).toBe(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01e: press_key and hover on refs open a hover menu, move a listbox, close a dialog and submit a form', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/keys-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the keys lab.'] });
      await askAndWaitForDone(sp, 'What can I use here?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);
      expect(ref('menu-btn')).toBeGreaterThan(0);
      expect(ref('fruits')).toBeGreaterThan(0);
      expect(ref('search-q')).toBeGreaterThan(0);

      await tab.page.click('#open-dialog');
      await tab.page.fill('#search-q', 'reader');
      await expect(tab.page.locator('#dialog')).toBeVisible();
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-hover', name: 'hover', arguments: { ref: ref('menu-btn') } },
          { id: 'tc-down', name: 'press_key', arguments: { key: 'ArrowDown', ref: ref('fruits') } },
          { id: 'tc-f5', name: 'press_key', arguments: { key: 'F5' } },
          { id: 'tc-enter', name: 'press_key', arguments: { key: 'Enter', ref: ref('search-q') } },
          { id: 'tc-escape', name: 'press_key', arguments: { key: 'Escape' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Done with the keys.'] });
      await askAndWaitForDone(sp, 'Try the keys', 40_000);

      const result = (id: string): string => getToolMessageByCallId(suite.ai.requests[3]?.json, id) ?? '';
      expect(result('tc-hover')).toContain('<untrusted_web_content tool="hover">');
      expect(result('tc-hover')).toMatch(
        /dispatched: yes \(pointerover, pointerenter, mouseover, mouseenter, pointermove, mousemove at its centre\)/
      );
      await expect(tab.page.locator('#menu-list')).toBeVisible();
      expect(result('tc-down')).toContain('<untrusted_web_content tool="press_key">');
      expect(result('tc-down')).toContain('dispatched: yes (keydown, keyup "ArrowDown" on <ul>)');
      await expect(tab.page.locator('#chosen')).toHaveText('Banana');
      expect(result('tc-f5')).toContain('Error: UNSUPPORTED_KEY:');
      expect(result('tc-enter')).toContain('submitted: yes');
      await expect(tab.page.locator('#search-status')).toHaveText('Searched reader');
      expect(result('tc-escape')).toContain('dispatched: yes (keydown, keyup "Escape" on <input>)');
      await expect(tab.page.locator('#dialog')).toBeHidden();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01f: press_key asks first in Ask mode, and Enter in a card form hands over without submitting', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/keys-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the keys lab.'] });
      await askAndWaitForDone(sp, 'What can I use here?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-down', name: 'press_key', arguments: { key: 'ArrowDown', ref: ref('fruits') } }] });
      suite.ai.enqueueTurn({ textChunks: ['Moved down.'] });
      await askInSidePanel(sp, 'Pick the next fruit');
      await expect(ui.confirmationCard.getByRole('heading')).toHaveText(/^Press ArrowDown on “Apple Banana” \(labelled “Fruits”\)$/, {
        timeout: 20_000
      });
      await expect(tab.page.locator('#chosen')).toHaveText('Apple');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(tab.page.locator('#chosen')).toHaveText('Banana');

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-pay', name: 'press_key', arguments: { key: 'Enter', ref: ref('pay-name') } }] });
      suite.ai.enqueueTurn({ textChunks: ['You submit the payment yourself.'] });
      await askInSidePanel(sp, 'Submit the payment form');
      const card = sp.getByTestId('your-step-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText('Your turn: complete the payment on the page, then press Continue.');
      await expect(card.getByRole('button', { name: /allow|approve/i })).toHaveCount(0);
      await card.getByTestId('your-step-continue').click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(await tab.page.evaluate(() => (window as unknown as { payments: number }).payments)).toBe(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01g: type fills a React-controlled input and an editor, refuses read-only and disabled fields, and submits with Enter', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/type-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the type lab.'] });
      await askAndWaitForDone(sp, 'What can I fill in?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);
      expect(ref('react-name')).toBeGreaterThan(0);
      expect(ref('editor')).toBeGreaterThan(0);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-react', name: 'type', arguments: { ref: ref('react-name'), text: 'Ada Lovelace' } },
          { id: 'tc-editor', name: 'type', arguments: { ref: ref('editor'), text: 'Hello from the agent' } },
          { id: 'tc-readonly', name: 'type', arguments: { ref: ref('readonly-field'), text: 'X' } },
          { id: 'tc-disabled', name: 'type', arguments: { ref: ref('disabled-field'), text: 'X' } },
          { id: 'tc-search', name: 'type', arguments: { ref: ref('search-q'), text: 'teapots', submit: true } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Filled what could be filled.'] });
      await askAndWaitForDone(sp, 'Fill them in', 40_000);

      const result = (id: string): string => getToolMessageByCallId(suite.ai.requests[3]?.json, id) ?? '';
      for (const id of ['tc-react', 'tc-editor', 'tc-readonly', 'tc-disabled', 'tc-search']) {
        expect(result(id)).toContain('<untrusted_web_content tool="type">');
      }
      expect(result('tc-react')).toContain('value: filled, read back matches');
      expect(result('tc-react')).not.toContain('Ada Lovelace');
      expect(result('tc-editor')).toContain('value: filled, read back matches');
      expect(result('tc-readonly')).toContain("Error: NOT_ENABLED: Typing not sent: the 'enabled' check failed");
      expect(result('tc-disabled')).toContain("Error: NOT_ENABLED: Typing not sent: the 'enabled' check failed");
      expect(result('tc-search')).toContain('submitted: yes (Enter)');
      expect(result('tc-search')).toContain('reacted: yes (dom)');

      await expect(tab.page.locator('#react-echo')).toHaveText('Ada Lovelace');
      await expect(tab.page.locator('#editor-echo')).toHaveText('Hello from the agent');
      await expect(tab.page.locator('#readonly-field')).toHaveValue('R-1');
      await expect(tab.page.locator('#search-result')).toHaveText('Searched: teapots');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01h: type asks first in Ask mode, showing its target and text, and hands a password field to the user', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/type-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the type lab.'] });
      await askAndWaitForDone(sp, 'What can I fill in?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-name', name: 'type', arguments: { ref: ref('react-name'), text: 'Grace Hopper' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Filled the name.'] });
      await askInSidePanel(sp, 'Fill in my name');
      await expect(ui.confirmationCard).toContainText('Display name', { timeout: 20_000 });
      await expect(ui.confirmationCard).toContainText('Grace Hopper');
      await expect(tab.page.locator('#react-name')).toHaveValue('');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(tab.page.locator('#react-echo')).toHaveText('Grace Hopper');

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-pw', name: 'type', arguments: { ref: ref('pw'), text: 'hunter2' } }] });
      suite.ai.enqueueTurn({ textChunks: ['You entered it yourself.'] });
      await askInSidePanel(sp, 'Enter my password');
      const card = sp.getByTestId('your-step-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText('Your turn: enter your password on the page, then press Continue.');
      await expect(card).not.toContainText('hunter2');
      await expect(card.getByRole('button', { name: /allow|approve/i })).toHaveCount(0);
      await card.getByTestId('your-step-continue').click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(tab.page.locator('#pw')).toHaveValue('');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01i: select_option chooses on a React-controlled select, a native select and a listbox, and lists options for an unknown one', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/select-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the select lab.'] });
      await askAndWaitForDone(sp, 'What can I choose?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);
      expect(ref('react-size')).toBeGreaterThan(0);
      expect(ref('colors')).toBeGreaterThan(0);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-react', name: 'select_option', arguments: { ref: ref('react-size'), option: 'Large' } },
          { id: 'tc-country', name: 'select_option', arguments: { ref: ref('country'), option: ' canada ' } },
          { id: 'tc-colors', name: 'select_option', arguments: { ref: ref('colors'), option: 'Green' } },
          { id: 'tc-unknown', name: 'select_option', arguments: { ref: ref('country'), option: 'Atlantis' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Chose what could be chosen.'] });
      await askAndWaitForDone(sp, 'Choose them', 40_000);

      const result = (id: string): string => getToolMessageByCallId(suite.ai.requests[3]?.json, id) ?? '';
      for (const id of ['tc-react', 'tc-country', 'tc-colors', 'tc-unknown']) {
        expect(result(id)).toContain('<untrusted_web_content tool="select_option">');
      }
      expect(result('tc-react')).toContain('selected: "Large"');
      expect(result('tc-react')).toContain('kept: yes');
      expect(result('tc-country')).toContain('selected: "Canada"');
      expect(result('tc-country')).toContain('reacted: yes (dom)');
      expect(result('tc-colors')).toContain('selected: "Green"');
      expect(result('tc-colors')).toContain('kept: yes');
      expect(result('tc-unknown')).toContain(
        'Error: UNKNOWN_OPTION: Selection not sent: no option matches. Options: "Choose…", "Canada", "France"'
      );
      expect(result('tc-unknown')).not.toContain('Atlantis');

      await expect(tab.page.locator('#react-size')).toHaveValue('l');
      await expect(tab.page.locator('#size-echo')).toHaveText('l');
      await expect(tab.page.locator('#country')).toHaveValue('ca');
      await expect(tab.page.locator('#country-echo')).toHaveText('ca');
      await expect(tab.page.locator('#green')).toHaveAttribute('aria-selected', 'true');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-01j: select_option in a cart form that submits on change next to Place order is handed to the user in Auto mode and nothing is chosen', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/select-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the select lab.'] });
      await askAndWaitForDone(sp, 'What can I choose?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = Number(read.match(/\[(\d+)\]<\w+ id="ship-speed"/)?.[1]);
      expect(ref).toBeGreaterThan(0);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-ship', name: 'select_option', arguments: { ref, option: 'Express' } }] });
      suite.ai.enqueueTurn({ textChunks: ['You chose it yourself.'] });
      await askInSidePanel(sp, 'Pick express delivery');
      const card = sp.getByTestId('your-step-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText('Your turn: complete the payment on the page, then press Continue.');
      await expect(card.getByRole('button', { name: /allow|approve/i })).toHaveCount(0);
      await card.getByTestId('your-step-continue').click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(tab.page.locator('#ship-speed')).toHaveValue('Standard');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-02: run_js in isolated and page worlds via chrome.userScripts.execute() (with tryEnableAllowUserScripts)', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      await tab.page.evaluate(() => {
        (window as unknown as Record<string, unknown>).__pageHostSecret = 'host-42';
      });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-js-iso',
            name: 'run_js',
            arguments: {
              environment: 'isolated',
              code: "await wukong.files.write('notes/from-iso.txt', 'written-from-isolated'); return { canSeeHostGlobal: typeof window.__pageHostSecret, title: document.title };"
            }
          },
          {
            id: 'tc-js-page',
            name: 'run_js',
            arguments: {
              environment: 'page',
              code: 'window.__wukongPageMutated = true; return { hostSecret: window.__pageHostSecret };'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Executed JS in both isolated and page worlds successfully.'] });

      await askAndWaitForDone(sp, 'Run isolated and page world checks');

      const req2 = suite.ai.requests[1]?.body ?? '';
      expect(req2).toContain('undefined');
      expect(req2).toContain('WukongMind Mock Engineering Article');
      expect(req2).toContain('host-42');

      const mutated = await tab.page.evaluate(() => Boolean((window as unknown as Record<string, unknown>).__wukongPageMutated));
      expect(mutated).toBe(true);

      const files = await readIdbStore<{ path?: string; content?: string }>(sp, 'workspaceFiles');
      expect(files.some(f => f.path === 'notes/from-iso.txt' && f.content === 'written-from-isolated')).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test("T1-F11-03: inject_css via adoptedStyleSheets on /strict-csp (style-src 'none') and named id update", async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/strict-csp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-css1',
            name: 'inject_css',
            arguments: {
              id: 'dark-theme',
              css: '#csp-main { background-color: rgb(20, 17, 14) !important; color: rgb(244, 238, 226) !important; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-css2',
            name: 'inject_css',
            arguments: {
              id: 'dark-theme',
              css: '#csp-main { background-color: rgb(31, 27, 22) !important; color: rgb(244, 238, 226) !important; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Applied and updated dark-theme CSS on Strict CSP page.'] });

      await askAndWaitForDone(sp, 'Apply dark theme CSS twice with the same id');

      const result = await tab.page.evaluate(() => {
        const el = document.querySelector('#csp-main');
        const style = el ? getComputedStyle(el) : null;
        return {
          bg: style?.backgroundColor,
          color: style?.color,
          sheets: document.adoptedStyleSheets.length
        };
      });
      expect(result.bg).toBe('rgb(31, 27, 22)');
      expect(result.color).toBe('rgb(244, 238, 226)');
      expect(result.sheets).toBe(1);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-04: wait_for async DOM selector appearance and fixed ms delay on /spa', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-click',
            name: 'run_js',
            arguments: { environment: 'isolated', code: "document.getElementById('trigger-delayed').click(); return 'clicked';" }
          },
          { id: 'tc-wait-sel', name: 'wait_for', arguments: { selector: '#delayed-ready', ms: 5000 } },
          { id: 'tc-wait-ms', name: 'wait_for', arguments: { ms: 200 } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Delayed element appeared and wait completed.'] });

      // Ask mode: a click is a write (design section B), so the run_js card comes first.
      await askInSidePanel(sp, 'Trigger delayed DOM and wait for #delayed-ready');
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      await expect(tab.page.locator('#delayed-ready')).toBeVisible();
      await expect(tab.page.locator('#delayed-ready')).toHaveText('Ready');
      expect(suite.ai.requests[1]?.body).toContain('#delayed-ready');
      await expect(sidepanelLocators(sp).conversationList).toContainText('Delayed element appeared and wait completed.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-05: screenshot (visible & full_page) on vision-capable model sends image parts to LLM', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true, extraHostPermissions: ['<all_urls>'] });
    try {
      await seedConfiguredAgent(harness, suite, {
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

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-ss1', name: 'screenshot', arguments: { area: 'visible' } }] });
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-ss2', name: 'screenshot', arguments: { area: 'full_page' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Captured both visible viewport and full-page screenshots of the article.'] });

      await askAndWaitForDone(sp, 'Take a visible screenshot and a full-page screenshot');

      const declaredTools =
        (suite.ai.requests[0]?.json as { tools?: Array<{ function?: { name?: string }; name?: string }> } | null)?.tools ?? [];
      expect(declaredTools.some(t => (t.function?.name ?? t.name) === 'screenshot')).toBe(true);

      const imgRegex = /data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)/;
      const visibleMatch = imgRegex.exec(suite.ai.requests[1]?.body ?? '');
      const fullMatch = imgRegex.exec(suite.ai.requests[2]?.body ?? '');
      expect((visibleMatch?.[1] ?? '').length).toBeGreaterThan(1000);
      expect((fullMatch?.[1] ?? '').length).toBeGreaterThan(1000);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Captured both visible viewport and full-page screenshots');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F11-06: network_log fetch ring buffer + automatic PageFeedback 7-metric snapshot detection', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      // Capture from page load needs the document-start hook, which is registered only in Developer Mode.
      await seedConfiguredAgent(harness, suite, { general: { developerMode: true } });
      await waitForNetworkHookRegistration(harness, true);

      // Part A: network_log on /spa
      const spaTab = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      await spaTab.page.click('#trigger-fetch');
      await expect(spaTab.page.locator('#fetch-result')).toContainText('alpha');

      const spSpa = await harness.openSidePanel(spaTab.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-net', name: 'network_log', arguments: { url_filter: '/api/spa-data', include_bodies: true, limit: 20 } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Network log captured /api/spa-data with alpha and beta.'] });
      await askAndWaitForDone(spSpa, 'Inspect network requests');

      const partABody = suite.ai.requests[1]?.body ?? '';
      expect(partABody).toContain('/api/spa-data');
      expect(partABody).toContain('200');
      expect(partABody).toContain('alpha');
      expect(partABody).toContain('beta');
      expect(partABody).not.toContain('Set-Cookie');

      // Part B: automatic PageFeedback on /article
      const articleTab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const spArticle = await harness.openSidePanel(articleTab.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-pf-break',
            name: 'run_js',
            arguments: {
              environment: 'isolated',
              code: "document.getElementById('theme-target').style.display = 'none'; return 'hidden';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Detected page feedback warning after hiding main content.'] });
      await askAndWaitForDone(spArticle, 'Hide the main target');

      const partBToolOutput = getToolMessagesFromRequest(suite.ai.requests[3]?.json).join('\n');
      const noteIdx = partBToolOutput.indexOf('Tool note (from WukongMind, trusted):');
      expect(noteIdx).toBeGreaterThan(-1);
      const untrustedIdx = partBToolOutput.indexOf('<untrusted_web_content');
      if (untrustedIdx !== -1) {
        expect(noteIdx).toBeLessThan(untrustedIdx);
      }
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
