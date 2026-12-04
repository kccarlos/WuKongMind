import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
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

const ARTICLE_TEXT = 'Deterministic Verification Against Real Browsers';

test.describe('F27 — @ picks other tabs as context', () => {
  test('T1-F27-01: "@" lists open tabs, filters, Esc closes; a picked tab becomes a seal and joins the request as untrusted content; a seal can be removed', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const current = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(current.tabId);
      const ui = sidepanelLocators(sp);
      const menu = sp.getByTestId('tab-menu');
      const items = menu.getByTestId('tab-menu-item');
      const seals = sp.getByTestId('tab-seal');

      await expect(menu).toBeHidden();
      await ui.composerInput.click();
      await sp.keyboard.type('Compare with @');
      await expect(menu).toBeVisible();
      await expect(menu).toHaveAttribute('role', 'listbox');
      await expect(items.filter({ hasText: 'Mock Engineering Article' })).toHaveCount(1);

      await sp.keyboard.type('engineering');
      await expect(items).toHaveCount(1);
      await sp.keyboard.press('Escape');
      await expect(menu).toBeHidden();

      await sp.keyboard.press('Backspace');
      await expect(menu).toBeVisible();
      await sp.keyboard.press('Enter');
      await expect(menu).toBeHidden();
      await expect(seals).toHaveCount(1);
      await expect(seals.first()).toContainText('@WukongMind Mock');
      await expect(ui.composerInput).toHaveValue('Compare with ');

      // A seal can be removed before sending; picking again adds it back.
      await seals.first().click();
      await expect(seals).toHaveCount(0);
      await ui.composerInput.click();
      await sp.keyboard.type('@engineering');
      await sp.keyboard.press('Enter');
      await expect(seals).toHaveCount(1);

      suite.ai.enqueueTurn({ textChunks: ['Compared.'] });
      await sp.keyboard.type('this');
      await sp.keyboard.press('Enter');
      await expect(sp.getByTestId('composer-send')).toBeVisible();
      await expect.poll(() => suite.ai.requests.length, { timeout: 20_000 }).toBe(1);
      const sent = JSON.stringify(suite.ai.requests[0]);
      expect(sent).toContain(ARTICLE_TEXT);
      expect(sent).toContain('untrusted_web_content');
      await expect(seals).toHaveCount(0);
      // History names the tab and never shows its raw text.
      // The question is the run card's title while live; History reopens it as a message bubble.
      await expect(sp.locator('.wk-run-card-title').first()).toContainText('@WukongMind Mock');
      await expect(sp.locator('.wk-run-card-title').first()).not.toContainText(ARTICLE_TEXT);
      // Reopening the conversation from History shows the same: seal names, no raw tab block.
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await ui.historyBtn.click();
      await sp.getByTestId('activity-tab-tasks').click();
      await sp.locator('.wk-history-open-btn').first().click();
      const reopened = sp.locator('.wk-user-bubble').first();
      await expect(reopened).toContainText('@WukongMind Mock');
      await expect(reopened).not.toContainText(ARTICLE_TEXT);
      await expect(reopened).not.toContainText('untrusted_web_content');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F27-02: a tab that cannot be read is reported plainly in the request instead of failing the run', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const current = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const blank = await harness.openTargetTab('about:blank');
      void blank;
      const sp = await harness.openSidePanel(current.tabId);
      const ui = sidepanelLocators(sp);
      await ui.composerInput.click();
      await sp.keyboard.type('@about');
      const item = sp.getByTestId('tab-menu-item').first();
      await expect(item).toBeVisible();
      await sp.keyboard.press('Enter');
      suite.ai.enqueueTurn({ textChunks: ['Fine.'] });
      await askAndWaitForDone(sp, 'Read it');
      expect(JSON.stringify(suite.ai.requests.at(-1))).toContain('could not be read');
    } finally {
      await harness.close();
    }
  });

  test('T1-F27-03: a tab on a blocked site is not read; the request carries a note and the run shows a quiet notice', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { siteRules: { localhost: 'block' } } });
      await harness.openTargetTab(`http://localhost:${suite.web.port}/article`, { waitUntil: 'load' });
      const current = await harness.openTargetTab(suite.web.url('/spa'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(current.tabId);
      const ui = sidepanelLocators(sp);
      await ui.composerInput.click();
      await sp.keyboard.type('@engineering');
      await expect(sp.getByTestId('tab-menu-item')).toHaveCount(1);
      await sp.keyboard.press('Enter');
      await expect(sp.getByTestId('tab-seal')).toHaveCount(1);
      suite.ai.enqueueTurn({ textChunks: ['That tab is blocked.'] });
      await askAndWaitForDone(sp, 'Compare');
      const sent = JSON.stringify(suite.ai.requests.at(-1));
      expect(sent).not.toContain(ARTICLE_TEXT);
      expect(sent).toContain('localhost is blocked in WukongMind Settings > Sites; its content was not shared.');
      await expect(sp.getByTestId('run-notice')).toContainText('localhost');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
