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

const suggest = (items: unknown[]) => ({ id: 'sn1', name: 'suggest_next', arguments: { items } });

test.describe('F25 — Next steps from the model', () => {
  test('T1-F25-01: seals under the latest answer; ask sends the prompt, a "…" label fills the composer, act has an icon', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      suite.ai.enqueueTurn({
        textChunks: ['Here is the answer.'],
        toolCalls: [
          suggest([
            { label: 'Explain the first point', prompt: 'Please explain the first point in detail.', kind: 'ask' },
            { label: 'Draft a reply…', prompt: 'Draft a reply to this article:', kind: 'act' }
          ])
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Second answer.'] });

      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      await ui.composerInput.fill('Summarize this');
      await ui.composerInput.press('Enter');
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });

      const seals = sp.getByTestId('next-step');
      await expect(seals).toHaveCount(2);
      await expect(seals.nth(0)).toHaveText('Explain the first point');
      await expect(seals.nth(0)).toHaveAttribute('title', 'Please explain the first point in detail.');
      await expect(seals.nth(0).locator('svg')).toHaveCount(0);
      await expect(seals.nth(1).locator('svg')).toHaveCount(1);

      await seals.nth(1).click();
      await expect(ui.composerInput).toHaveValue('Draft a reply to this article:');
      await expect(ui.composerInput).toBeFocused();
      await expect(sp.locator('.wk-run-card-title')).toHaveCount(1);

      await seals.nth(0).click();
      await expect(sp.locator('.wk-run-card-title').nth(1)).toHaveText('Please explain the first point in detail.');
      await expect(sp.getByTestId('next-steps')).toHaveCount(0, { timeout: 20_000 });
      await expect.poll(() => suite.ai.requests.at(-1)?.body).toContain('Please explain the first point in detail.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
