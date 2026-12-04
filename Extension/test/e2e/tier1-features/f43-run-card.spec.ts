import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { keyframeProperties } from '../helpers/motion';
import { askAndWaitForDone, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';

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

test.describe('F43 — Each run is a card: question, site seal, meta line, folded steps, answer and actions', () => {
  for (const width of [360, 480]) {
    test(`T1-F43-01: the card layout at ${width}px, opened from the keyboard`, async () => {
      const harness = await launchExtensionContext({ dismissOnboarding: true });
      try {
        await seedConfiguredAgent(harness, suite);
        const articleUrl = suite.web.url('/article');
        const tab = await harness.openTargetTab(articleUrl, { waitUntil: 'load' });
        const sp = await harness.openSidePanel(tab.tabId, { viewport: { width, height: 780 } });
        suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f43-read', name: 'read_page', arguments: { mode: 'text' } }] });
        suite.ai.enqueueTurn({ textChunks: [`According to [the article](${articleUrl}), it is a sample [1].`] });
        await askAndWaitForDone(sp, 'What is this page about?');

        const card = sp.getByRole('article', { name: 'What is this page about?' });
        await expect(card).toBeVisible();
        // The question shows once: as the card's title, with no separate message bubble, and first in reading order.
        await expect(sp.locator('#messages-slot .wk-user-bubble')).toHaveCount(0);
        await expect(sp.locator('#messages-slot > :first-child h2')).toHaveText('What is this page about?');
        await expect(card.getByTestId('run-site')).toHaveText('127.0.0.1');
        await expect(card.getByTestId('run-meta')).toHaveText(/^1 step · 1 source · (Just now|\d+m ago)$/);

        const toggle = card.getByRole('button', { name: '1 step · 1 source · Done', exact: true });
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(toggle).toHaveText('1 step · 1 source');
        await expect(card.getByTestId('tool-row')).toBeHidden();
        // Answer, sources and the action row sit inside the same card, after the fold.
        await expect(card.locator('.wk-answer-card')).toContainText('it is a sample');
        await expect(card.locator('.wk-sources')).toContainText('Sources · 1');
        await expect(card.getByRole('button', { name: 'Copy' })).toBeVisible();

        // Desktop density: 13px title and fold row; the card fits the panel with no horizontal scroll.
        expect(await card.locator('h2').evaluate(el => getComputedStyle(el).fontSize)).toBe('13px');
        expect(await toggle.evaluate(el => getComputedStyle(el).fontSize)).toBe('13px');
        expect(await sp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

        await toggle.focus();
        await sp.keyboard.press('Enter');
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(card.getByTestId('tool-row')).toBeVisible();
        await expect(card.getByTestId('tool-row')).toContainText('Read page');
        // Tab from the fold row reaches the step it opened before the answer's links and actions.
        await sp.keyboard.press('Tab');
        expect(await sp.evaluate(() => document.activeElement?.closest('[data-testid="tool-row"]') !== null)).toBe(true);

        await sp.keyboard.press('Shift+Tab');
        await sp.keyboard.press('Space');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(card.getByTestId('tool-row')).toBeHidden();
        assertNoHarnessErrors(harness);
      } finally {
        await harness.close();
      }
    });
  }

  test('T1-F43-02: with Reduce Motion the opened steps only fade', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await sp.emulateMedia({ reducedMotion: 'reduce' });
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f43-read2', name: 'read_page', arguments: { mode: 'text' } }] });
      suite.ai.enqueueTurn({ textChunks: ['A short answer.'] });
      await askAndWaitForDone(sp, 'Fade the steps');

      await sp.getByTestId('run-steps-toggle').click();
      const steps = sp.getByTestId('run-steps');
      await expect(steps).toBeVisible();
      expect(await steps.evaluate(el => getComputedStyle(el).animationName)).toBe('wk-enter');
      expect(await keyframeProperties(sp, 'wk-enter')).toEqual(['opacity']);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
