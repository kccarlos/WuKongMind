import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askInSidePanel, assertNoHarnessErrors, getToolMessagesFromRequest, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

// Your step (design-chrome-extension.md section B): password, code, payment, permission and prompt steps are handed
// over to the user in both modes. The agent never runs the call.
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

test.describe('F33 — Your step', () => {
  test('T1-F33-01: a password field is handed over with Continue only, even in Auto mode on an Allowed site', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto', siteRules: { '127.0.0.1': 'allow' } } });
      const tab = await harness.openTargetTab(suite.web.url('/login'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-password',
            name: 'run_js',
            arguments: {
              environment: 'isolated',
              code: "document.querySelector('input[type=password]').value = 'hunter2'; return 'typed';"
            }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['You are signed in; I read the page again.'] });
      await askInSidePanel(sp, 'Sign me in');

      const card = sp.getByTestId('your-step-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText('Your turn: enter your password on the page, then press Continue.');
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible();
      await expect(card.getByRole('button', { name: /allow|approve/i })).toHaveCount(0);
      await expect(ui.confirmationCard).toHaveCount(0);
      await expect(tab.page.locator('#login-pw')).toHaveValue('');

      await card.getByTestId('your-step-continue').click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(card).toBeHidden();
      await expect(tab.page.locator('#login-pw')).toHaveValue('');

      const toolMessages = getToolMessagesFromRequest(suite.ai.requests[1]?.json).join('\n');
      expect(toolMessages).toMatch(/user pressed Continue after being asked to do this step on the page themselves/i);
      expect(toolMessages).toMatch(/read the page again/i);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
