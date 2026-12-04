import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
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

const PASSAGE = 'Wrapping untrusted web page excerpts before sending them to language models';

async function answerWith(text: string) {
  const harness = await launchExtensionContext({ dismissOnboarding: true });
  await seedConfiguredAgent(harness, suite);
  const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
  const sp = await harness.openSidePanel(tab.tabId);
  suite.ai.enqueueTurn({ textChunks: [text], usage: { inputTokens: 100, outputTokens: 20 } });
  await askAndWaitForDone(sp, 'What does the article say about excerpts?');
  return { harness, sp, page: tab.page };
}

const highlighted = (page: import('playwright/test').Page) => page.evaluate(() => CSS.highlights.has('wukong-citation'));

test.describe('F29 — Citation click scrolls to and highlights the passage on the current page', () => {
  test('T1-F29-01: seal scrolls the passage into view, highlights it, then clears', async () => {
    const { harness, sp, page } = await answerWith(`The article says “${PASSAGE}” [1].\n\nSource: [Article](${suite.web.url('/article')})`);
    try {
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await sp.locator('.wk-citation-chip').first().click();
      await expect.poll(() => highlighted(page)).toBe(true);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
      const inView = await page.evaluate(() => {
        const p = [...document.querySelectorAll('p')].find(el => el.textContent?.includes('Wrapping untrusted'));
        const r = p?.getBoundingClientRect();
        return r !== undefined && r.top >= 0 && r.top < window.innerHeight;
      });
      expect(inView).toBe(true);
      await page.screenshot({ path: test.info().outputPath('citation-highlight.png') });
      await expect.poll(() => highlighted(page), { timeout: 10_000 }).toBe(false);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F29-02: a source on another page keeps today behaviour and highlights nothing', async () => {
    const { harness, sp, page } = await answerWith(`The demo covers it [1].\n\nSource: [Demo](${suite.web.url('/spa')})`);
    try {
      await sp.locator('.wk-citation-chip').first().click();
      await expect(sp.locator('.wk-source-item[data-highlighted="true"]')).toHaveCount(1);
      expect(await highlighted(page)).toBe(false);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await expect(sp.getByTestId('citation-status')).toBeHidden();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F29-03: a passage that is not on the page shows a quiet status line', async () => {
    const { harness, sp, page } = await answerWith(
      `It says “zebras compose symphonies in the rain” [1].\n\nSource: [Article](${suite.web.url('/article')})`
    );
    try {
      await sp.locator('.wk-citation-chip').first().click();
      await expect(sp.getByTestId('citation-status')).toBeVisible();
      await expect(sp.locator('.wk-answer-card .wk-banner-danger')).toHaveCount(0);
      expect(await highlighted(page)).toBe(false);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
