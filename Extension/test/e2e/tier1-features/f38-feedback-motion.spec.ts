import { expect, type Locator, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, putIdbRecord, seedConfiguredAgent } from '../helpers/scenario-helpers';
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

/** Computed transform while the primary mouse button is held on the element, then after release. */
async function transformWhilePressed(target: Locator): Promise<{ pressed: string; released: string }> {
  const page = target.page();
  const box = await target.boundingBox();
  if (!box) throw new Error('target has no box');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // Let the 120ms press transition settle before reading.
  await page.waitForTimeout(200);
  const pressed = await target.evaluate(el => getComputedStyle(el).transform);
  await page.mouse.up();
  await page.waitForTimeout(200);
  const released = await target.evaluate(el => getComputedStyle(el).transform);
  return { pressed, released };
}

test.describe('F38 — Press feedback, copy confirmation and skeleton loaders', () => {
  test('T1-F38-01: a pressed button dips to 0.96 and springs back; with Reduce Motion it stays still', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const settingsBtn = sidepanelLocators(sp).settingsBtn;
      await expect(settingsBtn).toBeVisible();

      const moving = await transformWhilePressed(settingsBtn);
      expect(moving.pressed).toBe('matrix(0.96, 0, 0, 0.96, 0, 0)');
      expect(moving.released).toBe('none');

      await sp.emulateMedia({ reducedMotion: 'reduce' });
      const still = await transformWhilePressed(settingsBtn);
      expect(still.pressed).toBe('none');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F38-02: Copy writes the answer, swaps to a check and says "Copied." politely, then clears', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({ textChunks: ['The copied answer.'], usage: { inputTokens: 10, outputTokens: 5 } });
      await askAndWaitForDone(sp, 'Give me something to copy');

      const card = sp.locator('[data-card-kind="answer"]').last();
      const copyBtn = card.getByRole('button', { name: 'Copy', exact: true });
      const status = card.getByTestId('copy-status');
      await expect(status).toHaveAttribute('role', 'status');
      await expect(status).toHaveText('');

      await copyBtn.click();
      await expect(status).toHaveText('Copied.');
      await expect(copyBtn).toHaveAttribute('data-copied', 'true');
      // Reading the clipboard back needs a grant for the extension origin, which only CDP accepts here.
      const cdp = await harness.context.newCDPSession(sp);
      await cdp.send('Browser.grantPermissions', {
        origin: `chrome-extension://${harness.extensionId}`,
        permissions: ['clipboardReadWrite']
      });
      expect(await sp.evaluate(() => navigator.clipboard.readText())).toContain('The copied answer.');

      await expect(status).toHaveText('', { timeout: 3000 });
      await expect(copyBtn).not.toHaveAttribute('data-copied', 'true');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F38-03: Activity opens at once with a busy skeleton while its lists load; the page card ends without one', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const pageCard = sp.getByTestId('page-card');
      await expect(sp.getByTestId('page-card-title')).toBeVisible();
      await expect(pageCard).not.toHaveAttribute('aria-busy', 'true');
      await expect(pageCard.getByTestId('skeleton')).toHaveCount(0);

      await putIdbRecord(sp, 'savedAnswers', {
        id: 's-1',
        taskId: 'task-s-1',
        host: '127.0.0.1',
        siteUrl: 'https://127.0.0.1',
        prompt: 'Summarize caching',
        answer: 'Caching keeps hot data close.',
        sources: [],
        createdAt: Date.now()
      });
      // Hold the saved-answers reply so the loading state is observable.
      await sp.evaluate(() => {
        const runtime = (globalThis as unknown as { chrome: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).chrome
          .runtime;
        const original = runtime.sendMessage.bind(runtime);
        runtime.sendMessage = async (message: unknown) => {
          if ((message as { action?: string }).action === 'listSavedAnswers') {
            await new Promise(r => setTimeout(r, 1200));
          }
          return original(message);
        };
      });

      await sidepanelLocators(sp).historyBtn.click();
      const drawer = sp.locator('#history-drawer');
      const panel = drawer.getByRole('tabpanel');
      await expect(drawer).toBeVisible();
      await expect(panel).toHaveAttribute('aria-busy', 'true');
      await expect(panel.getByTestId('skeleton')).toBeVisible();
      await expect(drawer.getByRole('button', { name: 'Close' })).toBeEnabled();

      await expect(sp.getByTestId('activity-item')).toHaveCount(1);
      await expect(panel).not.toHaveAttribute('aria-busy', 'true');
      await expect(panel.getByTestId('skeleton')).toHaveCount(0);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
