import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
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

test.describe('F41 — The run card names its tabs', () => {
  test('T1-F41-01: "Working on" seals name the run tabs while it runs and after, and switch to a tab', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const source = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(source.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-open-1', name: 'tabs', arguments: { action: 'open', url: suite.web.url('/strict-csp'), wait: 'load' } },
          { id: 'tc-open-2', name: 'tabs', arguments: { action: 'open', url: suite.web.url('/spa'), wait: 'load' } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: Array.from({ length: 8 }, (_, i) => `part ${i} `), chunkDelayMs: 400 });
      await askInSidePanel(sp, 'Open the CSP page and the SPA');
      // The first open reads another tab, so the second, a URL the agent wrote itself, asks first (finding 3, rule b).
      await approveConfirmationCard(sp);

      const seals = sp.getByTestId('run-tab-seal').and(sp.locator(':not([hidden])'));
      await expect(goldRingLocator(sp, 'working')).toBeVisible();
      await expect(seals).toHaveText(['Strict CSP Page', 'SPA home'], { timeout: 10_000 });
      await expect(sp.getByText('Working on:')).toBeVisible();

      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(seals).toHaveText(['Strict CSP Page', 'SPA home']);
      const rows = sp.getByTestId('tool-row');
      await expect(rows.filter({ hasText: /Opened tab \d+/ })).toHaveCount(0);
      await expect(rows.filter({ hasText: 'Opened 127.0.0.1' })).toHaveCount(2);

      const csp = sp.getByRole('button', { name: 'Switch to Strict CSP Page' });
      await csp.focus();
      await sp.keyboard.press('Enter');
      const sw = await harness.getServiceWorker();
      await expect
        .poll(async () => sw.evaluate(async () => (await chrome.tabs.query({ active: true }))[0]?.url ?? ''))
        .toContain('/strict-csp');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
