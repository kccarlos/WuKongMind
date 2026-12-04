import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  type SwResponse,
  approveConfirmationCard,
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  readDownloadUtf8,
  requireUserScriptsEnabled,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import {
  DESIGN_TOKENS,
  goldRingLocator,
  onboardingLocators,
  chooseProvider,
  settingsLocators,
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

test.describe('F21 — "Just Ask" Side Panel, Suggestion Row, This page & History UI', () => {
  test('T1-F21-01: Single composer, page card (<=2 actions) and SuggestionRow (<=4 chips) adapt to page context; tap sends vs ellipsis fills composer', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const articleTab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const forumTab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), {
        waitUntil: 'load'
      });

      // The page card is the main entry while nothing is asked; the row comes back after the first answer.
      const spArticle = await harness.openSidePanel(articleTab.tabId);
      const articleCard = sidepanelLocators(spArticle).pageCard;
      await expect(articleCard).toBeVisible();
      // The card first renders before the page context arrives (kind "Page"); read actions once it describes this page.
      await expect(articleCard.getByTestId('page-card-kind')).toHaveText('Article');
      await expect(sidepanelLocators(spArticle).suggestionRow).toBeHidden();
      const articleChips = await articleCard.getByTestId('page-card-action').allInnerTexts();
      expect(articleChips.length).toBeGreaterThanOrEqual(1);
      expect(articleChips.length).toBeLessThanOrEqual(2);
      expect(articleChips.some(c => /dark|distraction|summarize|read/i.test(c))).toBe(true);
      expect(articleChips.some(c => /follow this discussion/i.test(c))).toBe(false);

      const spForum = await harness.openSidePanel(forumTab.tabId);
      const forumUi = sidepanelLocators(spForum);
      await expect(forumUi.pageCard).toBeVisible();
      await expect(forumUi.pageCard.getByTestId('page-card-kind')).toHaveText(/^Topic on /);
      const forumChips = await forumUi.pageCard.getByTestId('page-card-action').allInnerTexts();
      expect(forumChips.length).toBeGreaterThanOrEqual(1);
      expect(forumChips.length).toBeLessThanOrEqual(2);
      expect(forumChips.some(c => /summarize|search|follow/i.test(c))).toBe(true);

      suite.ai.enqueueTurn({ textChunks: ['Made it dark.'], chunkDelayMs: 180 });
      const directChip = forumUi.pageCard.locator('[data-testid="page-card-action"]:not(:has-text("…"))').first();
      await directChip.click();
      await expect(goldRingLocator(spForum, 'working')).toBeVisible();
      await expect(forumUi.suggestionRow).toBeHidden();
      await expect(forumUi.pageCard).toBeHidden();
      await expect(goldRingLocator(spForum, 'done')).toBeVisible({ timeout: 15_000 });
      expect(suite.ai.requests).toHaveLength(1);

      await expect(forumUi.suggestionRow).toBeVisible();
      const rowChips = await forumUi.suggestionRow.getByRole('button').allInnerTexts();
      expect(rowChips.length).toBeGreaterThanOrEqual(1);
      expect(rowChips.length).toBeLessThanOrEqual(4);
      const ellipsisChip = forumUi.suggestionRow.getByRole('button', { name: /…|\.\.\./ }).first();
      await expect(ellipsisChip).toBeVisible();
      await ellipsisChip.click();
      expect((await forumUi.composerInput.inputValue()).length).toBeGreaterThan(0);
      expect(suite.ai.requests).toHaveLength(1);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-02: Six-state GoldRing transitions across unavailable, idle, working, needsYou, done, and failed', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });

      // Phase A: unavailable (no configured agent model)
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: false,
        consentedProviders: [],
        roles: {
          agent: null,
          summary: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });
      const sp = await harness.openSidePanel(tab.tabId);
      await expect(goldRingLocator(sp, 'unavailable')).toBeVisible({ timeout: 10_000 });

      // Phase B: idle -> working -> needsYou -> done
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      await sp.reload({ waitUntil: 'domcontentloaded' });
      await expect(goldRingLocator(sp, 'idle')).toBeVisible({ timeout: 10_000 });

      suite.ai.enqueueTurn({
        chunkDelayMs: 250,
        toolCalls: [{ id: 'tc-ring-1', name: 'notify', arguments: { title: 'Ring Test', body: 'Checking needsYou' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Notification sent.'] });

      await askInSidePanel(sp, 'Notify me');
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible({ timeout: 15_000 });
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });

      // Phase C: failed
      suite.ai.enqueueTurn({
        status: 500,
        errorBody: { error: { message: 'Simulated upstream failure' } }
      });
      await askInSidePanel(sp, 'Trigger failure');
      await expect(goldRingLocator(sp, 'failed')).toBeVisible({ timeout: 15_000 });
      await expect(sidepanelLocators(sp).conversationList).toContainText(/problem|error|failed|simulated upstream failure/i);
      expect(harness.pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-03: Conversation renders expandable ToolRow, ResultCard, SummaryCard with clickable citations, and ScriptCard', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-card-1', name: 'list_latest', arguments: {} }] });
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-card-2', name: 'summarize_topic', arguments: { topic_id: '101' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Prompt caching works best with a stable prefix (#1, #2).'] });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-card-3',
            name: 'script_save',
            arguments: {
              name: 'Discourse Highlighter',
              match_rules: [`${suite.forum.origin}/*`],
              css: 'h1 { letter-spacing: 0.02em; }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({
        textChunks: ['Listed latest topics, summarized thread 101, and saved Discourse Highlighter.']
      });

      await askAndWaitForDone(sp, 'Show latest topics, summarize this thread, and save a highlighter style');

      expect(await ui.toolRows.count()).toBeGreaterThanOrEqual(3);
      // The steps fold into the run card's steps row; open it before opening the first step.
      await sp.getByTestId('run-steps-toggle').click();
      await ui.toolRows.first().click();

      await expect(ui.conversationList).toContainText('Mock Discourse Discussion on Caching');
      await expect(ui.conversationList).toContainText('MV3 User Scripts Isolation Tips');
      await expect(ui.conversationList).toContainText('Prompt caching works best with a stable prefix');
      await expect(ui.conversationList).toContainText('#1');
      await expect(ui.conversationList).toContainText('#2');
      await expect(ui.conversationList).toContainText('Discourse Highlighter');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-04: This page popover consolidates Following toggle and site-scoped scripts for the active tab', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-tp-1',
            name: 'script_save',
            arguments: { name: 'Forum Cozy Font', match_rules: [`${suite.forum.origin}/*`], css: 'body { line-height: 1.7; }' }
          },
          {
            id: 'tc-tp-2',
            name: 'script_save',
            arguments: { name: 'Other Site Script', match_rules: ['https://unrelated.example/*'], css: 'body {}' }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved both scripts.'] });
      await askAndWaitForDone(sp, 'Save scripts');

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await expect(ui.thisPagePopover).toContainText('Forum Cozy Font');
      await expect(ui.thisPagePopover).not.toContainText('Other Site Script');

      const followToggle = ui.thisPagePopover
        .getByRole('switch', { name: /follow/i })
        .or(ui.thisPagePopover.getByLabel(/follow/i))
        .first();
      await followToggle.check();

      await expect
        .poll(async () => {
          const watched = await harness.sendMessage<SwResponse<{ items?: unknown[]; watched?: unknown[] }>>('listWatched', undefined, sp);
          return JSON.stringify(watched.data ?? {});
        })
        .toContain('101');

      const scriptToggle = ui.thisPagePopover.getByRole('switch', { name: /Forum Cozy Font/i }).first();
      await scriptToggle.uncheck();

      await expect
        .poll(async () => {
          const list = await harness.sendMessage<SwResponse<{ scripts: Array<{ name?: string; enabled?: boolean }> }>>(
            'listScripts',
            undefined,
            sp
          );
          return list.data?.scripts.find(s => s.name === 'Forum Cozy Font')?.enabled;
        })
        .toBe(false);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-05: History auto-saves substantive answers (>=200 chars or Markdown sources) and skips short page-change replies', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ textChunks: ['Done, dark mode applied.'] });
      await askAndWaitForDone(sp, 'Make it dark');

      suite.ai.enqueueTurn({
        textChunks: [
          'Prompt caching keeps the system prompt and tool schema byte-identical across turns so repeated research sessions reuse cached prefix tokens reliably. See [Prompt Caching Guide](http://127.0.0.1/article) and [Extension Architecture](http://127.0.0.1/spa) for detailed benchmarks and metrics.'
        ]
      });
      await askAndWaitForDone(sp, 'Explain prompt caching with sources');

      await sidepanelLocators(sp).historyBtn.click();
      await expect(sp.locator('body')).toContainText('Explain prompt caching with sources');
      await expect(sp.locator('body')).not.toContainText('Done, dark mode applied.');

      await sp.getByText('Explain prompt caching with sources').first().click();
      await expect(sp.getByRole('link', { name: 'Prompt Caching Guide' }).first()).toBeVisible();
      await expect(sp.getByRole('link', { name: 'Extension Architecture' }).first()).toBeVisible();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-06: Deleting a script surfaces 8-second UndoToast and clicking Undo restores the script cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await requireUserScriptsEnabled(harness);
      await seedConfiguredAgent(harness, suite, { safety: { agentSaveScriptsWithoutAsking: true } });

      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-undo-save',
            name: 'script_save',
            arguments: {
              name: 'Reversible Banner',
              match_rules: [`${suite.web.origin}/article*`],
              css: '#theme-target { border-top: 4px solid rgb(176, 127, 12); }'
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Saved Reversible Banner.'] });
      await askAndWaitForDone(sp, 'Add a gold top border script');

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      const deleteBtn = ui.thisPagePopover.getByRole('button', { name: /delete|remove/i }).first();
      await expect(deleteBtn).toBeVisible();
      await deleteBtn.click();

      const undoBtn = sp
        .locator('[role="status"], [data-toast]')
        .getByRole('button', { name: /undo/i })
        .or(sp.getByRole('button', { name: /undo/i }))
        .first();
      await expect(undoBtn).toBeVisible({ timeout: 5_000 });
      await undoBtn.click();

      await expect
        .poll(async () => {
          const list = await harness.sendMessage<SwResponse<{ scripts: Array<{ name?: string; enabled?: boolean }> }>>(
            'listScripts',
            undefined,
            sp
          );
          const restored = list.data?.scripts.find(s => s.name === 'Reversible Banner');
          return restored?.enabled === true;
        })
        .toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-07: Desktop density: 13px text, 12px secondary, 14px answers, 32px controls, 28px compact and icon buttons', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      await expect(ui.pageCard).toBeVisible();

      const measure = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { width: rect.width, height: rect.height, fontSize: cs.fontSize, minHeight: cs.minHeight, radius: cs.borderTopLeftRadius };
      };

      expect((await ui.root.evaluate(measure)).fontSize).toBe('13px');
      expect((await sp.locator('#status').evaluate(measure)).fontSize).toBe('12px');
      expect((await ui.composerInput.evaluate(measure)).minHeight).toBe('32px');
      expect((await ui.pageCard.getByTestId('page-card-action').first().evaluate(measure)).height).toBe(32);

      const iconButton = await ui.settingsBtn.evaluate(measure);
      expect(iconButton).toMatchObject({ width: 28, height: 28, radius: '10px' });
      const icon = await ui.settingsBtn.locator('svg').evaluate(measure);
      expect(icon).toMatchObject({ width: 16, height: 16 });

      suite.ai.enqueueTurn({ textChunks: ['A short answer at reading size.'] });
      await askAndWaitForDone(sp, 'Answer briefly');
      const answer = sp.locator('.wk-answer-card').last();
      expect((await answer.locator('.wk-markdown').evaluate(measure)).fontSize).toBe('14px');
      // Measure once the run card and answer have finished their entry rise: mid-rise transforms add float noise to sizes.
      await sp.evaluate(() =>
        Promise.all(
          document
            .getAnimations()
            .filter(a => a.effect?.getTiming().iterations !== Infinity)
            .map(a => a.finished.catch(() => undefined))
        )
      );
      const actionButtons = answer.locator('.wk-card-actions button');
      expect(await actionButtons.count()).toBeGreaterThanOrEqual(3);
      const rows = await actionButtons.evaluateAll(btns =>
        btns.map(b => {
          const r = b.getBoundingClientRect();
          return {
            top: Math.round(r.top),
            width: r.width,
            height: r.height,
            text: (b.textContent ?? '').trim(),
            label: b.getAttribute('aria-label') ?? '',
            title: b.getAttribute('title') ?? '',
            icon: b.querySelector('svg')?.getAttribute('width')
          };
        })
      );
      expect(new Set(rows.map(r => r.top)).size).toBe(1);
      for (const r of rows) {
        expect(r).toMatchObject({ width: 28, height: 28, text: '', icon: '16' });
        expect(r.label).not.toBe('');
        expect(r.title).toBe(r.label);
      }
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-08: Composer is one bordered box holding a 28px send ring and a quiet 16px mic; stop takes send place while running', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      await expect(ui.composerInput).toBeVisible();

      const measure = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          x: rect.x,
          y: rect.y,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
          radius: cs.borderTopLeftRadius,
          border: cs.borderTopWidth,
          background: cs.backgroundColor
        };
      };
      const box = await sp.locator('.wk-composer-form').evaluate(measure);
      const input = await ui.composerInput.evaluate(measure);
      const send = await ui.composerSend.evaluate(measure);
      const mic = await ui.composerMic.evaluate(measure);

      expect(box).toMatchObject({ radius: '10px', border: '1px' });
      expect(input.border).toBe('0px');
      for (const button of [send, mic]) {
        expect(button.x).toBeGreaterThanOrEqual(box.x);
        expect(button.right).toBeLessThanOrEqual(box.right);
        expect(button.bottom).toBeLessThanOrEqual(box.bottom);
      }
      expect(send).toMatchObject({ width: 28, height: 28 });
      expect(send.right).toBeGreaterThan(mic.right);
      expect(mic).toMatchObject({ width: 28, height: 28, border: '1px', background: 'rgba(0, 0, 0, 0)' });
      expect(await ui.composerMic.locator('svg').evaluate(measure)).toMatchObject({ width: 16, height: 16 });

      suite.ai.enqueueTurn({ chunkDelayMs: 300, textChunks: Array.from({ length: 12 }, (_, idx) => `Chunk-${idx + 1} `) });
      await askInSidePanel(sp, 'Stream slowly to check the composer');
      await expect(ui.composerStop).toBeVisible({ timeout: 10_000 });
      await expect(ui.composerSend).toBeHidden();
      const stop = await ui.composerStop.evaluate(measure);
      expect(stop).toMatchObject({ x: send.x, y: send.y, width: 28, height: 28 });
      await ui.composerStop.click();
      await expect(ui.composerSend).toBeVisible({ timeout: 15_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-09: Header names the page (tile, site name, host) instead of the app, follows navigation, and the empty-state mascot is 64px', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 320, height: 640 } });
      const ui = sidepanelLocators(sp);
      const site = sp.getByTestId('page-header-site');
      const host = site.locator('.wk-sp-site-host');
      const name = site.locator('.wk-sp-site-name');

      await expect(host).toHaveText('127.0.0.1');
      await expect(name).not.toHaveText('');
      await expect(name).not.toHaveText('127.0.0.1');
      await expect(sp.getByRole('heading', { name: 'WukongMind' })).toHaveCount(0);
      await expect(sp.getByRole('heading', { level: 1 })).toContainText('127.0.0.1');
      await expect(ui.goldRing).toHaveAttribute('aria-label', 'WukongMind');
      await expect(sp).toHaveTitle('WukongMind');
      for (const control of [ui.goldRing, ui.historyBtn, ui.settingsBtn, ui.thisPageBtn]) {
        await expect(control).toBeVisible();
      }
      const header = await sp.locator('header').evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      expect(header.scroll).toBeLessThanOrEqual(header.client);

      const mascot = await sp.locator('#empty-mascot').evaluate(el => el.getBoundingClientRect().toJSON() as DOMRect);
      expect(mascot).toMatchObject({ width: 64, height: 64 });

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await sp.keyboard.press('Escape');

      await tab.page.goto(`http://localhost:${suite.web.port}/article`, { waitUntil: 'load' });
      // An ordinary page has no site name, so the header names it by host (shown once).
      await expect(name).toHaveText('localhost', { timeout: 10_000 });
      await expect(host).toHaveText('');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
  test('T1-F21-10: Page card names the page kind and title and offers at most two actions, one gold primary that starts a run', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      const card = ui.pageCard;

      await expect(card).toBeVisible();
      await expect(sp.locator('#empty-state')).toBeVisible();
      await expect(card.getByTestId('page-card-kind')).toContainText(/^Topic on \S/);
      await expect(card.getByTestId('page-card-title')).toHaveText('Mock Discourse Discussion on Caching');
      await expect(card).toContainText('Runs in the background. You can keep browsing.');
      const actions = card.getByTestId('page-card-action');
      const count = await actions.count();
      expect(count).toBeGreaterThanOrEqual(1);
      expect(count).toBeLessThanOrEqual(2);
      await expect(card.locator('[data-testid="page-card-action"].wk-btn-primary')).toHaveCount(1);
      await expect(actions.first()).toHaveClass(/wk-btn-primary/);
      await expect(ui.suggestionRow).toBeHidden();
      // The header names the site, not the page title (the card shows the title).
      await expect(sp.getByTestId('page-header-site')).not.toContainText('Mock Discourse Discussion on Caching');

      suite.ai.enqueueTurn({ textChunks: ['Summary of the thread.'], chunkDelayMs: 180 });
      const primaryLabel = ((await actions.first().textContent()) ?? '').trim();
      await actions.first().click();
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      await expect(card).toBeHidden();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 15_000 });
      expect(suite.ai.requests).toHaveLength(1);
      expect(JSON.stringify(suite.ai.requests[0])).toContain(primaryLabel);

      const articleTab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const spArticle = await harness.openSidePanel(articleTab.tabId);
      const articleCard = sidepanelLocators(spArticle).pageCard;
      await expect(articleCard.getByTestId('page-card-kind')).toHaveText('Article', { timeout: 10_000 });
      await expect(articleCard.getByTestId('page-card-title')).not.toHaveText('');
      await expect(articleCard.locator('[data-testid="page-card-action"].wk-btn-primary')).toHaveCount(1);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  const longRun = { textChunks: Array.from({ length: 40 }, (_, idx) => `Slow segment ${idx} with some text. `), chunkDelayMs: 500 };

  test('T1-F21-11: Esc stops a running task like the stop button; Esc with a popover open only closes the popover', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn(longRun);
      await askInSidePanel(sp, 'Write a long answer');
      await expect(goldRingLocator(sp, 'working')).toBeVisible({ timeout: 10_000 });
      await expect(ui.composerStop).toBeVisible();
      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await sp.keyboard.press('Escape');
      await expect(ui.thisPagePopover).toBeHidden();
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      await expect(ui.composerStop).toBeVisible();

      // Esc with the history drawer open closes the drawer only.
      await ui.historyBtn.click();
      await expect(sp.locator('#history-drawer')).toBeVisible();
      await sp.keyboard.press('Escape');
      await expect(sp.locator('#history-drawer')).toBeHidden();
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      await expect(ui.composerStop).toBeVisible();

      await sp.keyboard.press('Escape');
      await expect(goldRingLocator(sp, 'working')).toBeHidden({ timeout: 3_000 });
      await expect(ui.composerStop).toBeHidden();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-12: ArrowUp in an empty composer restores the last question; not when the composer has text', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ textChunks: ['First answer.'] });
      await askAndWaitForDone(sp, 'First question');
      suite.ai.enqueueTurn({ textChunks: ['Second answer.'] });
      await askAndWaitForDone(sp, 'Second question');

      await ui.composerInput.focus();
      await sp.keyboard.press('ArrowUp');
      await expect(ui.composerInput).toHaveValue('Second question');
      await sp.keyboard.type('!');
      await expect(ui.composerInput).toHaveValue('Second question!');
      await sp.keyboard.press('ArrowUp');
      await expect(ui.composerInput).toHaveValue('Second question!');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F21-13: The keyboard hint shows on a fresh profile and disappears after three sent messages', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await expect(ui.composerHint).toHaveText('Enter to send · Shift+Enter for a new line');
      for (const n of [1, 2, 3]) {
        await expect(ui.composerHint).toBeVisible();
        suite.ai.enqueueTurn({ textChunks: [`Answer ${n}.`] });
        await askAndWaitForDone(sp, `Question ${n}`);
      }
      await expect(ui.composerHint).toBeHidden();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});

test.describe('F22 — Settings (Standalone + Embedded), Onboarding & Developer Mode UI', () => {
  test('T1-F22-01: onboarding.html Terms v1 acceptance persists termsVersionAccepted=1 and unlocks Side Panel launcher', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: false });
    try {
      const onboarding = await harness.openOnboarding({ reuseAutoOpened: true });
      const ui = onboardingLocators(onboarding);
      await expect(ui.root).toBeVisible();

      const syncBefore = await harness.readStorage('sync', 'wk_sync_general');
      expect((syncBefore.wk_sync_general as { termsVersionAccepted?: number } | undefined)?.termsVersionAccepted ?? 0).toBe(0);

      await expect(ui.termsAcceptBtn).toBeVisible();
      await ui.termsAcceptBtn.click();

      await expect
        .poll(async () => {
          const cfg = await harness.sendMessage<
            SwResponse<{ general: { termsVersionAccepted: number }; flags: { onboardingCompleted: boolean } }>
          >('getConfig', undefined, onboarding);
          return cfg.data?.general.termsVersionAccepted === 1 && cfg.data?.flags.onboardingCompleted === true;
        })
        .toBe(true);

      const syncAfter = await harness.readStorage('sync', 'wk_sync_general');
      const localAfter = await harness.readStorage('local', 'wk_local_flags');
      expect((syncAfter.wk_sync_general as { termsVersionAccepted?: number } | undefined)?.termsVersionAccepted).toBe(1);
      expect((localAfter.wk_local_flags as { onboardingCompleted?: boolean } | undefined)?.onboardingCompleted).toBe(true);

      await expect(ui.openSidepanelBtn).toBeVisible();
      await expect(ui.openSidepanelBtn).toBeEnabled();
      await ui.openSidepanelBtn.click();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F22-02: Standalone settings.html and embedded settings.html?embedded=1 render all sections with WukongMind Design System tokens', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const standalone = await harness.openSettings({ theme: 'light' });
      const nav = settingsLocators(standalone).nav;
      await expect(nav).toBeVisible();

      const navButtons = nav.getByRole('button').or(nav.getByRole('tab'));
      const count = await navButtons.count();
      expect(count).toBeGreaterThanOrEqual(9);
      for (let i = 0; i < count; i += 1) {
        await navButtons.nth(i).click();
      }

      const lightBg = await standalone.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(lightBg).toBe(DESIGN_TOKENS.light.groundRgb);

      const embedded = await harness.openSettings({ embedded: true, theme: 'dark' });
      expect(await embedded.evaluate(() => document.documentElement.dataset.embedded)).toBe('true');
      const darkAudit = await embedded.evaluate(() => {
        const bg = getComputedStyle(document.body).backgroundColor;
        let gradients = 0;
        for (const sheet of document.styleSheets) {
          try {
            for (const rule of sheet.cssRules) {
              if (/(?:linear|radial|conic)-gradient/i.test(rule.cssText)) {
                gradients += 1;
              }
            }
          } catch {
            // Ignore cross-origin sheets.
          }
        }
        return { bg, gradients };
      });
      expect(darkAudit.bg).toBe(DESIGN_TOKENS.dark.groundRgb);
      expect(darkAudit.gradients).toBe(0);

      const sp = await harness.openSidePanel();
      await sidepanelLocators(sp).settingsBtn.click();
      await expect
        .poll(async () => {
          const hasFrame = (await sp.locator('iframe[src*="settings.html"]').count()) > 0;
          const hasTab = harness.context.pages().some(p => p.url().includes('settings.html'));
          return hasFrame || hasTab;
        })
        .toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F22-03: Provider API keys stay strictly in chrome.storage.local while 3-role model selections persist in chrome.storage.sync', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const secretKey = 'sk-super-secret-e2e-key-999';
      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);
      const setControl = async (locator: ReturnType<typeof settings.getByLabel>, value: string): Promise<void> => {
        await expect(locator).toBeVisible();
        const tag = await locator.evaluate(el => el.tagName.toLowerCase());
        if (tag === 'select') {
          await locator.selectOption(value);
        } else {
          await locator.fill(value);
        }
      };

      await chooseProvider(settings, 'openai');
      await ui.apiKeyInput.fill(secretKey);
      const baseUrlInput = settings.getByLabel(/base url|endpoint/i).first();
      if (await baseUrlInput.isVisible().catch(() => false)) {
        await baseUrlInput.fill(`${suite.ai.origin}/v1`);
      }
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const local = await harness.readStorage('local', 'wk_local_secrets');
          return (local.wk_local_secrets as Record<string, { apiKey?: string }> | undefined)?.openai?.apiKey;
        })
        .toBe(secretKey);

      const modelsNavBtn = ui.nav.getByRole('button', { name: /models/i }).first();
      if (await modelsNavBtn.isVisible().catch(() => false)) {
        await modelsNavBtn.click();
      }

      const agentProvider = settings.getByLabel(/agent.*provider|agent role/i).first();
      const agentModel = settings.getByLabel(/agent.*model/i).first();
      const summaryProvider = settings.getByLabel(/summar(?:y|ies).*provider|summar(?:y|ies) role/i).first();
      const summaryModel = settings.getByLabel(/summar(?:y|ies).*model/i).first();

      await setControl(agentProvider, 'openai');
      await setControl(agentModel, 'gpt-4o-mini');
      await setControl(summaryProvider, 'openai');
      await setControl(summaryModel, 'mock-vision-model');
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const roles = (await harness.readStorage('sync', 'wk_sync_roles')).wk_sync_roles as
            | {
                agent?: { providerId?: string; modelId?: string };
                summary?: { providerId?: string; modelId?: string };
              }
            | undefined;
          return {
            agentProvider: roles?.agent?.providerId,
            agentModel: roles?.agent?.modelId,
            summaryProvider: roles?.summary?.providerId,
            summaryModel: roles?.summary?.modelId
          };
        })
        .toEqual({
          agentProvider: 'openai',
          agentModel: 'gpt-4o-mini',
          summaryProvider: 'openai',
          summaryModel: 'mock-vision-model'
        });

      await settings.reload({ waitUntil: 'domcontentloaded' });

      const localAfterReload = await harness.readStorage('local', 'wk_local_secrets');
      expect((localAfterReload.wk_local_secrets as Record<string, { apiKey?: string }> | undefined)?.openai?.apiKey).toBe(secretKey);

      const syncAll = await harness.readStorage('sync', null);
      expect(JSON.stringify(syncAll)).not.toContain(secretKey);
      const persistedRoles = syncAll.wk_sync_roles as {
        agent?: { providerId?: string; modelId?: string };
        summary?: { providerId?: string; modelId?: string };
      };
      expect(persistedRoles.agent?.providerId).toBe('openai');
      expect(persistedRoles.agent?.modelId).toBe('gpt-4o-mini');
      expect(persistedRoles.summary?.providerId).toBe('openai');
      expect(persistedRoles.summary?.modelId).toBe('mock-vision-model');

      const reloadedModelsNav = settingsLocators(settings)
        .nav.getByRole('button', { name: /models/i })
        .first();
      if (await reloadedModelsNav.isVisible().catch(() => false)) {
        await reloadedModelsNav.click();
      }
      await expect(settings.getByLabel(/agent.*model/i).first()).toHaveValue('gpt-4o-mini');
      await expect(settings.getByLabel(/summar(?:y|ies).*model/i).first()).toHaveValue('mock-vision-model');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F22-04: Safety toggles persist to wk_sync_safety and JSON Export/Import backup restores settings cleanly', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const settings = await harness.openSettings();
      const ui = settingsLocators(settings);

      await expect(ui.selectAgentMode).toHaveValue('ask');
      await ui.selectAgentMode.selectOption('auto');
      await ui.saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const sync = await harness.readStorage('sync', 'wk_sync_safety');
          return (sync.wk_sync_safety as { agentMode?: string } | undefined)?.agentMode;
        })
        .toBe('auto');

      const downloadPromise = settings.waitForEvent('download');
      await ui.exportJsonBtn.click();
      const download = await downloadPromise;
      const exportedPath = await download.path();
      const { text } = await readDownloadUtf8(download);
      if (!exportedPath) {
        throw new Error('Expected backup download path');
      }

      expect(text).not.toContain('sk-mock-openai-key');
      const parsed = JSON.parse(text) as { safety?: { agentMode?: string } };
      expect(parsed.safety?.agentMode).toBe('auto');

      await ui.selectAgentMode.selectOption('ask');
      await ui.saveSettingsBtn.click();
      await expect(ui.selectAgentMode).toHaveValue('ask');

      await ui.importJsonInput.setInputFiles(exportedPath);
      await expect
        .poll(async () => {
          const cfg = await harness.sendMessage<SwResponse<{ safety: { agentMode: string } }>>('getConfig', undefined, settings);
          return cfg.data?.safety.agentMode;
        })
        .toBe('auto');
      await expect(ui.selectAgentMode).toHaveValue('auto');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F22-05: Developer Mode toggle is OFF by default and enabling it reveals ToolRow code names/durations, Site Inspector, and Wire Inspector', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { general: { developerMode: false } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-dev-off', name: 'read_page', arguments: { mode: 'structure' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read page with dev mode off.'] });
      await askAndWaitForDone(sp, 'Inspect headings');

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeVisible();
      await expect(ui.thisPagePopover.getByRole('button', { name: /site inspector/i })).toHaveCount(0);
      await expect(sp.getByRole('button', { name: /wire|raw request/i })).toHaveCount(0);

      // Enable Developer Mode in Settings
      const settings = await harness.openSettings({ section: 'developer' });
      await settingsLocators(settings).toggleDeveloperMode.check();
      await settingsLocators(settings).saveSettingsBtn.click();

      await expect
        .poll(async () => {
          const sync = await harness.readStorage('sync', 'wk_sync_general');
          return (sync.wk_sync_general as { developerMode?: boolean } | undefined)?.developerMode;
        })
        .toBe(true);

      await sp.reload({ waitUntil: 'domcontentloaded' });
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-dev-on', name: 'read_page', arguments: { mode: 'structure' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read page with dev mode on.'] });
      await askAndWaitForDone(sp, 'Inspect headings again');

      const latestToolRowText = (await ui.toolRows.last().textContent()) ?? '';
      expect(latestToolRowText).toContain('read_page');
      expect(latestToolRowText).toMatch(/\d+\s*ms/);

      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover.getByRole('button', { name: /site inspector/i }).first()).toBeVisible();
      await ui.thisPageBtn.click();
      await expect(ui.thisPagePopover).toBeHidden();

      const wireBtn = sp.getByRole('button', { name: /wire|raw request|inspect request/i }).first();
      await expect(wireBtn).toBeVisible();
      await wireBtn.click();
      const wireModal = sp.getByRole('dialog').last();
      await expect(wireModal).toBeVisible();
      await expect(wireModal).toContainText('/v1/chat/completions');
      expect((await wireModal.textContent()) ?? '').not.toContain('sk-mock-openai-key');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F22-06: Developer Mode exports replayable Task JSON with steps and wire metadata while redacting API keys and cookies', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { general: { developerMode: true } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-exp-1', name: 'read_page', arguments: { mode: 'structure' } }],
        usage: { inputTokens: 150, outputTokens: 30 }
      });
      suite.ai.enqueueTurn({
        textChunks: ['Article structure captured for replayable task export.'],
        usage: { inputTokens: 210, outputTokens: 25 }
      });

      await askAndWaitForDone(sp, 'Read the article structure');

      const downloadPromise = sp.waitForEvent('download');
      const exportTaskBtn = sp.getByRole('button', { name: /export task|export json/i }).first();
      await expect(exportTaskBtn).toBeVisible();
      await exportTaskBtn.click();

      const confirmExportBtn = sp
        .getByRole('dialog')
        .getByRole('button', { name: /export|continue|confirm/i })
        .first();
      if (await confirmExportBtn.isVisible().catch(() => false)) {
        await confirmExportBtn.click();
      }

      const download = await downloadPromise;
      const { filename, text } = await readDownloadUtf8(download);
      expect(filename.endsWith('.json')).toBe(true);
      expect(text).not.toContain('sk-mock-openai-key');
      expect(text).not.toContain('Set-Cookie');

      const parsed = JSON.parse(text) as {
        format?: string;
        version?: number;
        prompt?: string;
        turns?: Array<{
          raw_request?: unknown;
          tool_results?: Array<{ name?: string }>;
        }>;
      };
      expect(parsed.format).toBe('wukongmind-task');
      expect(parsed.prompt).toContain('Read the article structure');
      expect(parsed.turns?.some(t => t.tool_results?.some(r => r.name === 'read_page'))).toBe(true);
      expect(parsed.turns?.filter(t => t.raw_request !== undefined).length ?? 0).toBeGreaterThanOrEqual(2);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
