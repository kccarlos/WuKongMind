import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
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

// Real context-menu clicks and keyboard commands cannot be driven in headless Chromium, so these tests seed
// the pending request the background stores on a click (unit-tested in test/unit/entry-points.test.ts).
test.describe('F23 — Desktop entry points (context menu and shortcut hand-over)', () => {
  test('T1-F23-01: The side panel consumes a pending "Explain" request once on open and an "Ask" request while open', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const key = `wk_session_entry_request_${tab.tabId}`;
      suite.ai.enqueueTurn({ textChunks: ['It means this.'] });
      await harness.seedStorage({
        session: { [key]: { tabId: tab.tabId, kind: 'explain', selectionText: 'Selected words', createdAt: Date.now() } }
      });

      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      await expect(sp.locator('.wk-run-card-title')).toContainText('Explain this:');
      await expect(sp.locator('.wk-run-card-title')).toContainText('> Selected words');
      await expect(sp.locator('.wk-run-card-title')).not.toContainText('untrusted_web_content');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      const chat = suite.ai.requests.find(r => r.body.includes('Selected words'));
      expect(chat?.body).toContain('<untrusted_web_content tool=\\"selection\\">');
      expect(await harness.readStorage('session', key)).toEqual({});
      await expect(sp.locator('.wk-run-card-title')).toHaveCount(1);

      await harness.seedStorage({
        session: { [key]: { tabId: tab.tabId, kind: 'ask', selectionText: 'Quoted context', createdAt: Date.now() } }
      });
      await expect(ui.composerInput).toHaveValue(/> Quoted context/);
      await expect(ui.composerInput).not.toHaveValue(/untrusted_web_content/);
      await expect(ui.composerInput).toBeFocused();
      await expect(sp.locator('.wk-run-card-title')).toHaveCount(1);
      expect(await harness.readStorage('session', key)).toEqual({});
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F23-02: Onboarding and Settings show how to set the keyboard shortcut and open chrome://extensions/shortcuts', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      for (const page of [await harness.openOnboarding(), await harness.openSettings()]) {
        const button = page.getByTestId('shortcut-settings-btn');
        await expect(button).toHaveText('Set keyboard shortcut');
        const opened = harness.context.waitForEvent('page', { predicate: p => p.url().startsWith('chrome://extensions/shortcuts') });
        await button.click();
        await (await opened).close();
      }
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
