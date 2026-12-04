import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, getToolMessageByCallId, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { TEST_IDS } from '../helpers/selectors';

// The scroll action tool on a default install (no "Allow User Scripts"): a lazy-loading feed is read to its end by
// repeating scroll, a container scrolls by its ref, and scrolling is a read (no card in Ask mode).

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

test.describe('F47 scroll tool', () => {
  test('T1-F47-01: repeating scroll to_end loads a lazy feed to its end, and each receipt says what happened', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/scroll-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await expect(tab.page.locator('#feed .entry')).toHaveCount(10);
      // As beside a real side panel, the page is visible: a hidden tab runs no IntersectionObserver, so nothing would load.
      await tab.page.bringToFront();

      for (let i = 1; i <= 4; i += 1) {
        suite.ai.enqueueTurn({ toolCalls: [{ id: `tc-scroll-${i}`, name: 'scroll', arguments: { direction: 'down', amount: 'to_end' } }] });
      }
      suite.ai.enqueueTurn({ textChunks: ['The newest entry is Entry 1.'] });
      await askAndWaitForDone(sp, 'Read the whole feed', 40_000);

      const receipt = (i: number): string => getToolMessageByCallId(suite.ai.requests[i]?.json, `tc-scroll-${i}`) ?? '';
      for (let i = 1; i <= 3; i += 1) {
        expect(receipt(i)).toMatch(/scrolled: down \d+ px \([\d.]+ screens\) on the page/);
        expect(receipt(i)).toMatch(/new content: yes \(elements \d+ → \d+, height \d+ → \d+ px\); scroll again for more/);
      }
      expect(receipt(4)).toContain('reached the end: yes');
      expect(receipt(4)).toContain('new content: none within 1 s');
      expect(receipt(4)).not.toMatch(/Error|run_js/);
      await expect(tab.page.locator('#feed .entry')).toHaveCount(40);
      await expect(tab.page.locator('#feed-status')).toHaveText('End of feed');
      // Smooth scrolling on the page does not delay it: the tool lands at the end at once.
      const atEnd = await tab.page.evaluate(
        () => Math.abs(window.scrollY + window.innerHeight - document.documentElement.scrollHeight) <= 2
      );
      expect(atEnd).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F47-02: a container scrolls by its ref from read_page and the page stays where it is', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/scroll-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read it.'] });
      await askAndWaitForDone(sp, 'What scrolls here?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = Number(read.match(/\[(\d+)\]<ul[^\n]*aria-label="Inbox"[^\n]*scrolls:/)?.[1]);
      expect(ref).toBeGreaterThan(0);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-inbox', name: 'scroll', arguments: { direction: 'down', amount: 'page', ref } }] });
      suite.ai.enqueueTurn({ textChunks: ['Scrolled the inbox.'] });
      await askAndWaitForDone(sp, 'Scroll the inbox');

      const receipt = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-inbox') ?? '';
      expect(receipt).toMatch(new RegExp(`scrolled: down \\d+ px \\([\\d.]+ screens\\) on the container \\(ref ${ref}\\)`));
      const { inboxTop, pageY } = await tab.page.evaluate(() => ({
        inboxTop: (document.getElementById('inbox') as HTMLElement).scrollTop,
        pageY: window.scrollY
      }));
      expect(inboxTop).toBeGreaterThan(100);
      expect(pageY).toBe(0);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-top', name: 'scroll', arguments: { direction: 'up', amount: 'to_top', ref } }] });
      suite.ai.enqueueTurn({ textChunks: ['Back at the top.'] });
      await askAndWaitForDone(sp, 'Back to the top of the inbox');
      expect(getToolMessageByCallId(suite.ai.requests[5]?.json, 'tc-top')).toContain('reached the top: yes');
      expect(await tab.page.evaluate(() => (document.getElementById('inbox') as HTMLElement).scrollTop)).toBe(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F47-03: in Ask mode scroll goes ahead with no card, and the step row says it in plain words', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      const tab = await harness.openTargetTab(suite.web.url('/scroll-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-half', name: 'scroll', arguments: { direction: 'down', amount: 'half' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Scrolled.'] });
      await askAndWaitForDone(sp, 'Scroll down a bit');

      expect(getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-half')).toMatch(/scrolled: down \d+ px \(0\.5 screens\) on the page/);
      expect(await tab.page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
      await expect(sp.getByTestId(TEST_IDS.confirmationCard)).toBeHidden();
      const row = sp.getByTestId(TEST_IDS.toolRow).first();
      await expect(row).toContainText('Scrolled the page');
      // Dev Mode off: no raw tool name.
      await expect(row).not.toContainText(/\bscroll\b/);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
