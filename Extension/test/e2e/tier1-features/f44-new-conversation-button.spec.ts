import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { sidepanelLocators } from '../helpers/selectors';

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

test.describe('F44 — New conversation is one visible step in the header', () => {
  for (const via of ['button', 'shortcut'] as const) {
    test(`T1-F44-0${via === 'button' ? 1 : 2}: ${via} starts an empty conversation with focus in the composer; the previous one stays in History`, async () => {
      const harness = await launchExtensionContext({ dismissOnboarding: true });
      try {
        await seedConfiguredAgent(harness, suite);
        const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
        const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 360, height: 760 } });
        const ui = sidepanelLocators(sp);
        const btn = sp.getByTestId('new-conversation-btn');

        // A visible 28px icon button like its neighbours, named, with the shortcut exposed.
        await expect(btn).toBeVisible();
        await expect(btn).toHaveAttribute('aria-label', 'New conversation');
        await expect(btn).toHaveAttribute('aria-keyshortcuts', 'Alt+N');
        await expect(btn).toHaveAttribute('title', /New conversation \((Alt\+N|⌥N)\)/);
        const [newBox, historyBox] = await Promise.all([btn.boundingBox(), ui.historyBtn.boundingBox()]);
        expect(newBox?.width).toBe(historyBox?.width);
        expect(newBox?.height).toBe(historyBox?.height);
        expect(newBox?.x).toBeLessThan(historyBox?.x ?? 0);

        suite.ai.enqueueTurn({ textChunks: ['The first answer.'] });
        await askAndWaitForDone(sp, 'What is the first question?');
        await expect(sp.getByTestId('sidepanel-root')).toContainText('The first answer.');

        if (via === 'button') {
          await btn.click();
        } else {
          await ui.historyBtn.focus();
          await sp.keyboard.press('Alt+n');
        }
        await expect(sp.getByTestId('sidepanel-root')).not.toContainText('The first answer.');
        await expect(sp.getByTestId('sidepanel-root')).not.toContainText('What is the first question?');
        await expect(ui.composerInput).toBeFocused();
        await expect(ui.composerInput).toHaveValue('');

        await ui.historyBtn.click();
        await sp.getByRole('tab', { name: 'Tasks' }).click();
        await expect(sp.locator('body')).toContainText('2 messages');
        await expect(sp.locator('body')).toContainText('The first answer.');
        assertNoHarnessErrors(harness);
      } finally {
        await harness.close();
      }
    });
  }
});
