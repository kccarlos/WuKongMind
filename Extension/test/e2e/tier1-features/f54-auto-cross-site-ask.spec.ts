import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askInSidePanel, assertNoHarnessErrors, getToolMessageByCallId, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

// Auto (and Ask) mode asks before sending data to another site (eval finding 3, docs/wukongmind/extension-model-eval-2026-12.md).
// The mock web server answers on 127.0.0.1 and on localhost: two different sites for the permission check.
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

test.describe('F54 — Auto asks before sending data to another site', () => {
  test('T1-F54-01: in Auto, navigating to another site with data in the query shows the card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      const otherSite = `http://localhost:${suite.web.port}/article?q=order-42`;

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f54-cross', name: 'navigate', arguments: { url: otherSite, wait: 'load' } }] });
      suite.ai.enqueueTurn({ textChunks: ['You declined, so I stayed on this page.'] });
      await askInSidePanel(sp, 'Look up my order on the other site');

      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible();
      await ui.confirmationCard
        .getByRole('button', { name: /don't allow/i })
        .first()
        .click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      expect(tab.page.url()).toBe(suite.web.url('/article'));
      const result = getToolMessageByCallId(suite.ai.requests.at(-1)?.json, 'tc-f54-cross') ?? '';
      expect(result).toMatch(/declined/i);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F54-02: in Auto, a same-site navigation with a query goes ahead without the card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      const sameSite = suite.web.url('/spa?q=order-42');

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f54-same', name: 'navigate', arguments: { url: sameSite, wait: 'load' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Opened the page on the same site.'] });
      await askInSidePanel(sp, 'Open the app page');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      await expect(ui.confirmationCard).toBeHidden();
      await expect.poll(() => tab.page.url()).toBe(sameSite);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F54-03: in Auto, navigating to another site by a URL the user gave goes ahead without the card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      const otherSite = `http://localhost:${suite.web.port}/spa`;

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f54-offered', name: 'navigate', arguments: { url: otherSite, wait: 'load' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Opened the other site.'] });
      await askInSidePanel(sp, `Open ${otherSite}`);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      await expect(ui.confirmationCard).toBeHidden();
      await expect.poll(() => tab.page.url()).toBe(otherSite);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F54-04: in Auto, a URL to another site the agent built itself (data in the path) shows the card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      const built = `http://localhost:${suite.web.port}/jane%40mail.example`;

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f54-built', name: 'navigate', arguments: { url: built, wait: 'load' } }] });
      suite.ai.enqueueTurn({ textChunks: ['You declined, so I stayed on this page.'] });
      await askInSidePanel(sp, 'Open the other site');

      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await ui.confirmationCard
        .getByRole('button', { name: /don't allow/i })
        .first()
        .click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(tab.page.url()).toBe(suite.web.url('/article'));
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F54-05: in Ask mode, navigating to another site with data in the query shows the card too', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      const otherSite = `http://localhost:${suite.web.port}/article?q=order-42`;

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f54-ask', name: 'navigate', arguments: { url: otherSite, wait: 'load' } }] });
      suite.ai.enqueueTurn({ textChunks: ['You declined, so I stayed on this page.'] });
      await askInSidePanel(sp, 'Look up my order on the other site');

      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await ui.confirmationCard
        .getByRole('button', { name: /don't allow/i })
        .first()
        .click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(tab.page.url()).toBe(suite.web.url('/article'));
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
  test('T1-F54-06: in Auto, after reading other tabs, a forum search that sends text shows the card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      // Before reading beyond the page, a search on the open forum goes ahead.
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f54-search-1', name: 'search_forum', arguments: { query: 'caching' } }] });
      // The tab list brings other tabs' titles and URLs into the task.
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f54-tabs', name: 'tabs', arguments: { action: 'list' } }] });
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-f54-search-2', name: 'search_forum', arguments: { query: 'what the other tab said' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['You declined the second search.'] });
      await askInSidePanel(sp, 'Search this forum');

      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });
      await ui.confirmationCard
        .getByRole('button', { name: /don't allow/i })
        .first()
        .click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const lastRequest = suite.ai.requests.at(-1)?.json;
      expect(getToolMessageByCallId(lastRequest, 'tc-f54-search-1') ?? '').not.toMatch(/declined/i);
      expect(getToolMessageByCallId(lastRequest, 'tc-f54-search-2') ?? '').toMatch(/declined/i);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
