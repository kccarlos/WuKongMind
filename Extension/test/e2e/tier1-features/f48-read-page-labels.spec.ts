import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, getToolMessageByCallId, seedConfiguredAgent } from '../helpers/scenario-helpers';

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

const SECRETS = ['Lab-Secret-Pass-9', 'csrf-lab-token-42', '739158'];

test.describe('F48 — read_page interactive mode shows labels and options', () => {
  test('T1-F48-01: fields show their labels and selects their first options; private values never reach the model', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/labels-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the labels lab.'] });
      await askAndWaitForDone(sp, 'What can I fill in?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const line = (id: string): string => read.split('\n').find(l => l.includes(`id="${id}"`)) ?? '';

      expect(line('copy')).toContain('label="Send me a copy"');
      expect(line('plan')).toContain('label="Plan"');
      expect(line('plan')).toContain('options: "Free", "Pro" (pro_plus), "Premium (yearly)" (prem_y)');
      expect(line('city')).toContain('"City 11" (c11)');
      expect(line('city')).not.toContain('"City 12"');
      expect(line('city')).toContain('+8 more');
      expect(line('lang')).toContain('label="Language"');
      expect(line('lang')).toContain('options: "English", "Deutsch"');
      expect(line('pw')).toContain('label="Password"');
      expect(line('pw')).toContain('value=[masked]');
      // Nothing private anywhere in what the model was sent: not the password, the hidden token or the code's digits.
      const sent = JSON.stringify(suite.ai.requests.map(r => r.json));
      for (const secret of SECRETS) {
        expect(sent).not.toContain(secret);
      }
      expect(read).not.toMatch(/id="otp\d"[^\n]*value="\d"/);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F48-02: select_option matches an option value ignoring case, and its visible text', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/labels-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the labels lab.'] });
      await askAndWaitForDone(sp, 'What can I choose?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = Number(read.match(/\[(\d+)\]<\w+ id="plan"/)?.[1]);
      expect(ref).toBeGreaterThan(0);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-value', name: 'select_option', arguments: { ref, option: 'PRO_PLUS' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Chose Pro.'] });
      await askAndWaitForDone(sp, 'Choose the pro plan', 40_000);
      expect(getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-value')).toContain('selected: matched by value; visible text "Pro"');
      await expect(tab.page.locator('#plan')).toHaveValue('pro_plus');
      await expect(tab.page.locator('#plan-echo')).toHaveText('pro_plus');

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-text', name: 'select_option', arguments: { ref, option: 'premium (YEARLY)' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Chose Premium.'] });
      await askAndWaitForDone(sp, 'Choose the yearly premium plan', 40_000);
      expect(getToolMessageByCallId(suite.ai.requests[5]?.json, 'tc-text')).toContain('selected: "Premium (yearly)"');
      await expect(tab.page.locator('#plan')).toHaveValue('prem_y');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
