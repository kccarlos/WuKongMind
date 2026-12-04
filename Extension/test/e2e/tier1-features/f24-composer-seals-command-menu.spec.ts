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

const SELECTED_HEADING = '1. Deterministic Verification Against Real Browsers';

test.describe('F24 — Composer seals and the / command menu', () => {
  test('T1-F24-01: Scope seal reads "This page", becomes "Selection (N words)" with a page selection, and the request carries the selection', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      const scopeSeal = sp.getByTestId('composer-scope-seal');

      await expect(scopeSeal).toHaveText(/This page/);

      await tab.page.evaluate(() => {
        const heading = document.querySelector('h2');
        const range = document.createRange();
        range.selectNodeContents(heading as Node);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
      // The user comes back to the panel to type the question.
      await ui.composerInput.blur();
      await ui.composerInput.click();
      await expect(scopeSeal).toHaveText(/Selection \(6 words\)/);

      // Clicking toggles back to the page, and again to the selection.
      await scopeSeal.click();
      await expect(scopeSeal).toHaveText(/This page/);
      await scopeSeal.click();
      await expect(scopeSeal).toHaveText(/Selection \(6 words\)/);

      suite.ai.enqueueTurn({ textChunks: ['About the selection.'] });
      await askAndWaitForDone(sp, 'Explain this');
      const withSelection = JSON.stringify(suite.ai.requests.at(-1));
      expect(withSelection).toContain(SELECTED_HEADING);
      expect(withSelection).toContain('page_selection');

      // Scope "This page" sends no selection.
      await scopeSeal.click();
      await expect(scopeSeal).toHaveText(/This page/);
      suite.ai.enqueueTurn({ textChunks: ['About the page.'] });
      await askAndWaitForDone(sp, 'Explain the page');
      const lastUserTurn = JSON.stringify(suite.ai.requests.at(-1)).split('Explain this').at(-1) ?? '';
      expect(lastUserTurn).toContain('Explain the page');
      expect(lastUserTurn).not.toContain('page_selection');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F24-02: Model seal names provider and model; picking another model in its popover updates the agent config', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        roles: {
          favorites: [
            { providerId: 'openai', modelId: 'gpt-4o-mini' },
            { providerId: 'openai', modelId: 'gpt-4o' }
          ]
        }
      });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const modelSeal = sp.getByTestId('composer-model-seal');
      const popover = sp.getByTestId('composer-model-popover');

      await expect(modelSeal).toHaveText(/OpenAI · gpt-4o-mini/);
      await expect(popover).toBeHidden();
      await modelSeal.click();
      await expect(popover).toBeVisible();
      await popover.getByRole('button', { name: 'gpt-4o', exact: true }).click();
      await expect(popover).toBeHidden();
      await expect(modelSeal).toHaveText(/OpenAI · gpt-4o$/);

      await expect
        .poll(async () => {
          const stored = await harness.readStorage<{ wk_sync_roles?: { agent?: { modelId?: string } } }>('sync', 'wk_sync_roles');
          return stored.wk_sync_roles?.agent?.modelId;
        })
        .toBe('gpt-4o');

      suite.ai.enqueueTurn({ textChunks: ['Answer from the new model.'] });
      await askAndWaitForDone(sp, 'Which model?');
      expect(JSON.stringify(suite.ai.requests.at(-1))).toContain('"model":"gpt-4o"');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
