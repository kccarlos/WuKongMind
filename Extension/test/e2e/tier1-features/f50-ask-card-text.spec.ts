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

test.describe('F50 — Ask-mode cards speak plain words', () => {
  test('T1-F50-01: a type card reads "Type “…” into the text field the page calls “Display name” (nothing visible)", with no classifier string, raw JSON or tool name', async () => {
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

      const card = ui.confirmationCard;
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(card.getByRole('heading')).toHaveText(
        'Type “Ada Lovelace” into the text field the page calls “Display name” (nothing visible)'
      );
      await expect(card).toContainText('This may change something on the page.');
      await expect(card).not.toContainText(/Allow type|write request|Page element|\{"ref"|display_name|http:\/\//);
      await expect(card.locator('pre')).toHaveCount(0);
      await expect(card.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
      await expect(card.getByRole('button', { name: "Don't allow" })).toBeVisible();

      await approveConfirmationCard(sp);
      await expect(tab.page.locator('#react-echo')).toHaveText('Ada Lovelace');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F50-02: a click card names the button', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'ask' } });
      const tab = await harness.openTargetTab(suite.web.url('/keys-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 360, height: 760 } });

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the page.'] });
      await askAndWaitForDone(sp, 'What is on this page?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = Number(read.match(/\[(\d+)\]<button[^>]*>Search/)?.[1]);
      expect(ref).toBeGreaterThan(0);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-click', name: 'click', arguments: { ref } }] });
      suite.ai.enqueueTurn({ textChunks: ['Clicked search.'] });
      await sp.getByTestId('composer-input').fill('Press the search button');
      await sp.keyboard.press('Enter');

      const card = sidepanelLocators(sp).confirmationCard;
      await expect(card.getByRole('heading')).toHaveText('Click “Search”');
      await expect(card).not.toContainText(/Allow click|write request|Page element|\{"ref"|hcraeS/);
      await approveConfirmationCard(sp);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
