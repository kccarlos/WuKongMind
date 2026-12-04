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

const OVERLAY = '[data-wukong-element-picker]';

test.describe('F31 — pick an element on the page as context', () => {
  test('T1-F31-01: hover outlines the element, click picks it without the page acting, Esc cancels, send carries the element', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const page = tab.page;
      await page.evaluate(() => {
        (window as unknown as { clicks: number }).clicks = 0;
        document.addEventListener('click', () => {
          (window as unknown as { clicks: number }).clicks += 1;
        });
      });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      const pick = sp.getByTestId('pick-element');
      const seal = sp.getByTestId('element-seal');
      const overlay = page.locator(OVERLAY);
      const h1 = page.locator('h1');

      await expect(pick).toHaveAttribute('aria-pressed', 'false');
      await pick.click();
      await expect(pick).toHaveAttribute('aria-pressed', 'true');
      const box = (await h1.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
      await page.mouse.move(box.x + 10, box.y + 10);
      await expect(overlay).toHaveCount(1);
      await expect.poll(async () => Math.round((await overlay.boundingBox())?.width ?? 0)).toBe(Math.round(box.width));
      const o = (await overlay.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
      expect(Math.abs(o.x - box.x)).toBeLessThan(3);
      expect(Math.abs(o.y - box.y)).toBeLessThan(3);
      expect(await overlay.textContent()).toContain('h1');
      await page.screenshot({ path: test.info().outputPath('element-picker.png') });

      // Esc cancels: overlay gone, button released, nothing picked.
      await page.keyboard.press('Escape');
      await expect(overlay).toHaveCount(0);
      await expect(pick).toHaveAttribute('aria-pressed', 'false');
      await expect(seal).toHaveCount(0);
      await page.mouse.click(box.x + 10, box.y + 10);
      expect(await page.evaluate(() => (window as unknown as { clicks: number }).clicks)).toBe(1);

      // A click on a link picks it; the page neither navigates nor sees the click.
      await pick.click();
      const link = page.getByRole('link', { name: 'SPA Demo' });
      const lb = (await link.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
      await page.mouse.move(lb.x + 4, lb.y + 4);
      await expect(overlay).toHaveCount(1);
      await page.mouse.click(lb.x + 4, lb.y + 4);
      await expect(seal).toHaveCount(1);
      await expect(seal).toContainText('a');
      await expect(overlay).toHaveCount(0);
      await expect(pick).toHaveAttribute('aria-pressed', 'false');
      expect(page.url()).toContain('/article');
      expect(await page.evaluate(() => (window as unknown as { clicks: number }).clicks)).toBe(1);

      suite.ai.enqueueTurn({ textChunks: ['Hidden.'] });
      await ui.composerInput.click();
      await sp.keyboard.type('Hide this');
      await sp.keyboard.press('Enter');
      await expect.poll(() => suite.ai.requests.length, { timeout: 20_000 }).toBe(1);
      const sent = JSON.stringify(suite.ai.requests[0]);
      expect(sent).toContain('untrusted_web_content tool=\\"page_element\\"');
      expect(sent).toContain('SPA Demo');
      expect(sent).toContain('selector: a:nth-of-type(2)');
      await expect(seal).toHaveCount(0);
      await expect(sp.locator('.wk-run-card-title').first()).not.toContainText('SPA Demo');

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await ui.historyBtn.click();
      await sp.getByTestId('activity-tab-tasks').click();
      await sp.locator('.wk-history-open-btn').first().click();
      const reopened = sp.locator('.wk-user-bubble').first();
      await expect(reopened).toContainText('Element:');
      await expect(reopened).not.toContainText('untrusted_web_content');
      await expect(reopened).not.toContainText('selector:');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F31-02: the picker button cancels a pick in progress and a seal can be removed', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const pick = sp.getByTestId('pick-element');
      const overlay = tab.page.locator(OVERLAY);
      await pick.click();
      await tab.page.mouse.move(100, 100);
      await expect(overlay).toHaveCount(1);
      await pick.click();
      await expect(overlay).toHaveCount(0);
      await expect(pick).toHaveAttribute('aria-pressed', 'false');
      await pick.click();
      await tab.page.locator('h1').click();
      await expect(sp.getByTestId('element-seal')).toHaveCount(1);
      await sp.getByTestId('element-seal').click();
      await expect(sp.getByTestId('element-seal')).toHaveCount(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
