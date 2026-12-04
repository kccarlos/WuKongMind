import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  approveConfirmationCard,
  askAndWaitForDone,
  assertNoHarnessErrors,
  getToolMessageByCallId,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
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

test.describe('F52 — Step rows speak plain words', () => {
  test('T1-F52-01: a step that fails with a code shows words, not the code', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      const tab = await harness.openTargetTab(suite.web.url('/type-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 360, height: 760 } });

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the page.'] });
      await askAndWaitForDone(sp, 'What is on this page?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = Number(read.match(/\[(\d+)\]<\w+ id="readonly-field"/)?.[1]);
      expect(ref).toBeGreaterThan(0);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-ro', name: 'type', arguments: { ref, text: 'X' } }] });
      suite.ai.enqueueTurn({ textChunks: ['It is read-only.'] });
      await sp.getByTestId('composer-input').fill('Change the reference');
      await sp.keyboard.press('Enter');

      await expect(sidepanelLocators(sp).confirmationCard.getByRole('heading')).toHaveText('Type “X” into “Reference”');
      await approveConfirmationCard(sp);
      await expect(sp.getByTestId('run-steps-toggle').last()).toBeVisible({ timeout: 20_000 });
      await sp.getByTestId('run-steps-toggle').last().click();
      const row = sp.getByTestId('tool-row').last();
      await expect(row).toContainText('Element is disabled');
      await expect(row).not.toContainText('NOT_ENABLED');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
