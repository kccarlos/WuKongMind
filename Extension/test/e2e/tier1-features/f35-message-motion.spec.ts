import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { keyframeProperties } from '../helpers/motion';
import { askInSidePanel, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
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

/** Computed animation-name of the first match inside the messages slot, or null when nothing matches. */
const animationName = (page: Page, selector: string) =>
  page.locator('#messages-slot').evaluate((slot, sel) => {
    const target = slot.querySelector(sel);
    return target ? getComputedStyle(target).animationName : null;
  }, selector);

test.describe('F35 — Messages enter with a short fade, restored history and Reduce Motion stay still', () => {
  test('T1-F35-01: a new message and its streamed answer animate once; the same turns restored on reload do not', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({
        textChunks: ['First paragraph.\n\n', 'Second paragraph.\n\n', '- a list item'],
        chunkDelayMs: 600,
        usage: { inputTokens: 10, outputTokens: 5 }
      });
      await askInSidePanel(sp, 'Animate this');

      const slot = sp.locator('#messages-slot');
      await expect.poll(() => animationName(sp, '.wk-stream-enter')).toBe('wk-fade-in');
      // The question enters as the title of its run card.
      await expect(slot.locator('.wk-run-card.wk-enter .wk-run-card-title')).toHaveText('Animate this');
      expect(await animationName(sp, '.wk-task-turn')).toBe('wk-enter');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      await sp.reload();
      await expect(slot.locator('.wk-run-card-title')).toHaveText('Animate this');
      await expect(slot.locator('.wk-task-turn')).toContainText('a list item');
      await expect(slot.locator('.wk-enter, .wk-stream-enter')).toHaveCount(0);
      expect(await animationName(sp, '.wk-run-card')).toBe('none');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F35-02: with Reduce Motion a new message and streamed blocks fade in, opacity only', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await sp.emulateMedia({ reducedMotion: 'reduce' });
      suite.ai.enqueueTurn({
        textChunks: ['First paragraph.\n\n', 'Second paragraph.\n\n', 'Third paragraph.'],
        chunkDelayMs: 600,
        usage: { inputTokens: 10, outputTokens: 5 }
      });
      await askInSidePanel(sp, 'Stay still');
      const slot = sp.locator('#messages-slot');
      await expect.poll(() => animationName(sp, '.wk-stream-enter')).toBe('wk-fade-in');
      await expect(slot.locator('.wk-run-card.wk-enter .wk-run-card-title')).toHaveText('Stay still');
      expect(await animationName(sp, '.wk-task-turn')).toBe('wk-enter');
      // Same animations, but nothing rises: the keyframes set opacity only.
      expect(await keyframeProperties(sp, 'wk-enter')).toEqual(['opacity']);
      expect(await keyframeProperties(sp, 'wk-fade-in')).toEqual(['opacity']);
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
