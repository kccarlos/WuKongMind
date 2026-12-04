import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { keyframeProperties } from '../helpers/motion';
import { approveConfirmationCard, askInSidePanel, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { goldRingLocator } from '../helpers/selectors';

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

/** Computed animation-name of the first match in the whole panel, or null when nothing matches. */
const animationName = (page: Page, selector: string) =>
  page.evaluate(sel => {
    const target = document.querySelector(sel);
    return target ? getComputedStyle(target).animationName : null;
  }, selector);

/** One finished step (read_page), then a write the Ask mode must confirm, then the answer card. */
async function runWithConfirmation(sp: Page, tabId: number, prompt: string): Promise<void> {
  suite.ai.enqueueTurn({
    toolCalls: [
      { id: 'tc-f36-read', name: 'read_page', arguments: { mode: 'text' } },
      { id: 'tc-f36-close', name: 'tabs', arguments: { action: 'close', tab_id: tabId } }
    ]
  });
  suite.ai.enqueueTurn({ textChunks: ['Finished the steps.'] });
  await askInSidePanel(sp, prompt);
  await expect(sp.getByTestId('confirmation-card')).toBeVisible({ timeout: 15_000 });
}

test.describe('F36 — Agent steps and cards enter with a short fade, restored ones and Reduce Motion stay still', () => {
  test('T1-F36-01: a new step, its check mark, the confirmation card and the result card animate; restored ones do not', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await runWithConfirmation(sp, tab.tabId, 'Animate the steps');

      expect(await animationName(sp, '#confirmation-card')).toBe('wk-enter');
      expect(await animationName(sp, '.wk-tool-row')).toBe('wk-enter');
      expect(await animationName(sp, '.wk-tool-row .wk-tool-dot')).toBe('wk-mark-in');
      // The buttons are usable at once: approving right away is how every other spec drives the card.
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(await animationName(sp, '.wk-answer-card')).toBe('wk-enter');

      await sp.reload();
      await expect(sp.locator('.wk-answer-card')).toContainText('Finished the steps.');
      // Restored runs fold their steps into the card's steps row; open it to see the restored step.
      await expect(sp.getByTestId('run-steps')).not.toHaveClass(/\bwk-enter\b/);
      await sp.getByTestId('run-steps-toggle').click();
      await expect(sp.locator('.wk-tool-row').first()).toBeVisible();
      await expect(sp.locator('#messages-slot .wk-tool-row.wk-enter, #messages-slot .wk-answer-card.wk-enter')).toHaveCount(0);
      expect(await animationName(sp, '.wk-tool-row')).toBe('none');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F36-02: with Reduce Motion steps and cards fade in, opacity only, and the card is still clickable at once', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await sp.emulateMedia({ reducedMotion: 'reduce' });
      await runWithConfirmation(sp, tab.tabId, 'Stay still');

      expect(await animationName(sp, '#confirmation-card')).toBe('wk-enter');
      expect(await animationName(sp, '.wk-tool-row')).toBe('wk-enter');
      expect(await animationName(sp, '.wk-tool-row .wk-tool-dot')).toBe('wk-mark-in');
      expect(await keyframeProperties(sp, 'wk-enter')).toEqual(['opacity']);
      expect(await keyframeProperties(sp, 'wk-mark-in')).toEqual(['opacity']);
      await approveConfirmationCard(sp);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      expect(await animationName(sp, '.wk-answer-card')).toBe('wk-enter');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
