import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, getToolMessageByCallId, seedConfiguredAgent } from '../helpers/scenario-helpers';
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

test.describe('F59 — Stop clears a pending Ask card', () => {
  test('T1-F59-01: with a card waiting, Stop removes it, focuses the composer, says nothing was done and the tool never runs', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      const tab = await harness.openTargetTab(suite.web.url('/type-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 360, height: 760 } });
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the form.'] });
      await askAndWaitForDone(sp, 'What can I fill in?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = Number(read.match(/\[(\d+)\]<\w+ id="react-name"/)?.[1]);
      expect(ref).toBeGreaterThan(0);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-type', name: 'type', arguments: { ref, text: 'Ada Lovelace' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Typed the name.'] });
      await sp.getByTestId('composer-input').fill('Fill in my name');
      await sp.keyboard.press('Enter');
      await expect(ui.confirmationCard).toBeVisible({ timeout: 15_000 });

      await sp.getByTestId('composer-stop').click();

      await expect(ui.confirmationCard).toBeHidden();
      await expect(ui.confirmationCard.getByRole('button')).toHaveCount(0);
      await expect(sp.locator('#status')).toHaveText('Stopped. The step waiting for you was not done.');
      await expect(sp.getByTestId('composer-input')).toBeFocused();
      await expect(tab.page.locator('#react-echo')).not.toHaveText('Ada Lovelace');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
