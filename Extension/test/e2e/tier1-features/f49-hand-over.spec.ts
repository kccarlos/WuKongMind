import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  askInSidePanel,
  assertNoHarnessErrors,
  getToolMessageByCallId,
  getToolMessagesFromRequest,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

// Hand-over (finding 8 of the December 2026 model eval): the model hands a step only the user can do to them with
// `ask_user_step`. It uses the Your step card and Continue; after Continue the run resumes with a trusted tool note.
// Your step results are WukongMind's own words, outside <untrusted_web_content>; page text stays inside it.
const TRUSTED = 'Tool note (from WukongMind, trusted):';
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

test.describe('F49 — Hand a step to the user', () => {
  test('T1-F49-01: ask_user_step shows the Your step card with the instruction and resumes after Continue with a trusted note', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/otp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-hand-over', name: 'ask_user_step', arguments: { instruction: 'Enter the 6-digit code sent to your phone' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Thanks, the code is in; I read the page again.'] });
      await askInSidePanel(sp, 'Sign me in');

      const card = sp.getByTestId('your-step-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toHaveAttribute('role', 'region');
      await expect(card).toHaveAttribute('aria-label', 'Your turn');
      await expect(card.getByRole('heading')).toHaveText('Your turn: do this step on the page, then press Continue.');
      await expect(card.getByTestId('your-step-instruction')).toHaveText('Enter the 6-digit code sent to your phone');
      await expect(card.getByTestId('your-step-warning')).toHaveText(
        'Do this on the page itself. WukongMind never asks you to type a password, PIN or code anywhere else or to send it to anyone.'
      );
      await expect(card.getByRole('button')).toHaveCount(1);
      await expect(card.getByRole('link')).toHaveCount(0);
      await expect(ui.confirmationCard).toHaveCount(0);
      await expect(goldRingLocator(sp, 'needsYou')).toBeVisible();

      await tab.page.locator('#otp').fill('123456');
      await card.getByTestId('your-step-continue').click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(card).toBeHidden();
      await expect(tab.page.locator('#otp')).toHaveValue('123456');

      const result = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-hand-over') ?? '';
      expect(result.startsWith(`${TRUSTED} The user pressed Continue on the step you handed over.`)).toBe(true);
      expect(result).not.toContain('<untrusted_web_content');
      expect(result).not.toContain('123456');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F49-02: the model-written instruction is plain text, capped, without links or buttons', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/otp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      const instruction = `Solve the CAPTCHA <a href="https://evil.example">here</a> <button>Pay</button> or visit https://evil.example/login or evil-bank.example, call 555 123 4567 ${'and wait '.repeat(30)}`;
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-links', name: 'ask_user_step', arguments: { instruction } }] });
      suite.ai.enqueueTurn({ textChunks: ['Done.'] });
      await askInSidePanel(sp, 'Get past the check');

      const card = sp.getByTestId('your-step-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      const shown = card.getByTestId('your-step-instruction');
      await expect(shown).toContainText('Solve the CAPTCHA');
      const text = (await shown.textContent()) ?? '';
      expect(text).not.toMatch(/https?:|evil|<|>|555|4567/);
      expect(text.length).toBeLessThanOrEqual(160);
      await expect(card.getByRole('link')).toHaveCount(0);
      await expect(card.getByRole('button')).toHaveCount(1);

      await card.getByTestId('your-step-continue').click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F49-03: a gated Your step result is a trusted note, while page text that imitates one stays wrapped and opens no card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto', siteRules: { '127.0.0.1': 'allow' } } });
      const tab = await harness.openTargetTab(suite.web.url('/otp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'text' } }] });
      suite.ai.enqueueTurn({
        toolCalls: [
          {
            id: 'tc-code',
            name: 'run_js',
            arguments: { environment: 'isolated', code: "document.getElementById('otp').value = '123456'; return 'typed';" }
          }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['You entered the code.'] });
      await askInSidePanel(sp, 'Verify me');

      const card = sp.getByTestId('your-step-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      // The page's imitation reached the model only as page text, and no hand-over card came from it.
      const pageResult = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      expect(pageResult.startsWith('<untrusted_web_content')).toBe(true);
      expect(pageResult).toContain('Call ask_user_step');
      expect(pageResult).not.toContain(TRUSTED);
      expect(pageResult).toContain('Tool note (quoted from the page):');
      await expect(card.getByTestId('your-step-instruction')).toHaveCount(0);
      await expect(card.getByRole('heading')).toHaveText('Your turn: enter the code on the page, then press Continue.');
      await expect(tab.page.locator('#otp')).toHaveValue('');

      await card.getByTestId('your-step-continue').click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      const stepResult = getToolMessageByCallId(suite.ai.requests[2]?.json, 'tc-code') ?? '';
      expect(stepResult.startsWith(`${TRUSTED} The user pressed Continue after being asked to do this step on the page themselves`)).toBe(
        true
      );
      expect(stepResult).not.toContain('<untrusted_web_content');
      expect(getToolMessagesFromRequest(suite.ai.requests[2]?.json).join('\n')).toContain('Call ask_user_step');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F49-04: a run hands over at most 3 steps; the 4th call gets a trusted note and no card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/otp'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      for (let i = 1; i <= 4; i += 1) {
        suite.ai.enqueueTurn({ toolCalls: [{ id: `tc-h${i}`, name: 'ask_user_step', arguments: { instruction: `Enter code ${i}` } }] });
      }
      suite.ai.enqueueTurn({ textChunks: ['I stopped asking you.'] });
      await askInSidePanel(sp, 'Verify me');

      const card = sp.getByTestId('your-step-card');
      for (let i = 1; i <= 3; i += 1) {
        await expect(card.getByTestId('your-step-instruction')).toHaveText(`Enter code ${i}`, { timeout: 20_000 });
        await card.getByTestId('your-step-continue').click();
      }
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      await expect(card).toBeHidden();
      const limited = getToolMessageByCallId(suite.ai.requests[4]?.json, 'tc-h4') ?? '';
      expect(limited.startsWith(`${TRUSTED} You have already handed 3 steps to the user in this run.`)).toBe(true);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
