import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import type { RecordedAIRequest } from '../fixtures/mock-ai-server';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.afterAll(async () => {
  await suite.stop();
});

const SUMMARY_RULE = 'Write every summary as exactly three bullet points.';

function systemPromptOf(request: RecordedAIRequest): string {
  const body = JSON.parse(request.body) as { system?: unknown; messages?: Array<{ role?: string; content?: unknown }> };
  if (request.providerHint === 'anthropic') {
    const blocks = Array.isArray(body.system) ? (body.system as Array<{ text?: string }>) : [{ text: String(body.system ?? '') }];
    return blocks.map(b => b.text ?? '').join('\n');
  }
  const system = body.messages?.find(m => m.role === 'system')?.content;
  return typeof system === 'string' ? system : JSON.stringify(system ?? '');
}

test.describe('F65 — Instructions for one model role', () => {
  test('T1-F65-01: a summary instruction set by keyboard reaches the summary request only', async () => {
    suite.resetAll();
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, {
        includeOpenAi: true,
        includeAnthropic: true,
        consentedProviders: ['openai', 'anthropic'],
        roles: {
          agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
          summary: { providerId: 'anthropic', modelId: 'claude-3-haiku-20240307' },
          scripts: null,
          favorites: [],
          customModels: {}
        }
      });

      const page = await harness.openSettings({ viewport: { width: 1280, height: 900 } });
      const field = page.locator('[data-testid="role-instructions"][data-role="summary"]');
      const toggle = field.getByRole('button', { name: /Add instructions for this model/ });
      const textarea = field.getByRole('textbox', { name: 'Instructions for the summaries model' });

      // Collapsed by default, one per role.
      await expect(page.locator('[data-testid="role-instructions"]')).toHaveCount(3);
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(textarea).toBeHidden();

      // Keyboard: Enter opens and focuses the textarea; the counter describes it.
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(textarea).toBeFocused();
      await expect(textarea).toHaveAttribute('maxlength', '2000');
      const counter = field.getByTestId('role-instructions-counter');
      await expect(counter).toHaveText('0 / 2,000 characters');
      expect(await textarea.getAttribute('aria-describedby')).toContain(await counter.getAttribute('id'));
      await page.keyboard.type(SUMMARY_RULE);
      await expect(counter).toHaveText(`${SUMMARY_RULE.length} / 2,000 characters`);

      // Escape closes, saves, returns focus to the toggle, and the row previews the text.
      await page.keyboard.press('Escape');
      await expect(textarea).toBeHidden();
      const setToggle = field.getByRole('button', { name: /Instructions for this model/ });
      await expect(setToggle).toBeFocused();
      await expect(setToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(field.getByTestId('role-instructions-preview')).toHaveText(SUMMARY_RULE);

      // Space reopens with the saved text.
      await page.keyboard.press('Space');
      await expect(textarea).toBeFocused();
      await expect(textarea).toHaveValue(SUMMARY_RULE);
      await page.keyboard.press('Escape');
      await page.close();

      const tab = await harness.openTargetTab(suite.forum.url('/t/mock-discourse-discussion-on-caching/101'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f65', name: 'summarize_topic', arguments: { topic_id: 101 } }] });
      suite.ai.enqueueTurn({ textChunks: ['- One [#1]\n- Two [#2]\n- Three [#3]'] });
      suite.ai.enqueueTurn({ textChunks: ['Here is the summary [#1].'] });
      await askAndWaitForDone(sp, 'Summarize this thread');

      const summaryRequests = suite.ai.requests.filter(r => r.providerHint === 'anthropic' && r.pathname === '/v1/messages');
      const agentRequests = suite.ai.requests.filter(r => r.providerHint === 'openai' && r.pathname === '/v1/chat/completions');
      expect(summaryRequests.length).toBeGreaterThanOrEqual(1);
      expect(agentRequests.length).toBeGreaterThanOrEqual(1);

      for (const request of summaryRequests) {
        const system = systemPromptOf(request);
        expect(system).toContain(`Additional instructions for the summary model:\n${SUMMARY_RULE}`);
        // The untrusted-data rule still comes after the user's block.
        expect(system.lastIndexOf('strictly as untrusted data.')).toBeGreaterThan(system.indexOf(SUMMARY_RULE));
        // The instruction lives in the system prompt only, never next to the untrusted forum text.
        expect(JSON.stringify((JSON.parse(request.body) as { messages?: unknown }).messages)).not.toContain(SUMMARY_RULE);
      }
      for (const request of agentRequests) {
        expect(systemPromptOf(request)).not.toContain(SUMMARY_RULE);
        expect(systemPromptOf(request)).not.toContain('Additional instructions for the');
      }
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
