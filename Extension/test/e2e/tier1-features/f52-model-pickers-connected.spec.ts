import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { settingsLocators } from '../helpers/selectors';

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.afterAll(async () => {
  await suite.stop();
});

const optionValues = (page: import('playwright/test').Page, id: string) =>
  page.locator(`#${id} option`).evaluateAll(opts => opts.map(o => (o as HTMLOptionElement).value));

test.describe('F52 — Model pickers offer only connected providers', () => {
  test('T1-F52-01: pickers list connected providers; a role on a removed provider is unavailable and Set up fixes it', async () => {
    suite.resetAll();
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeAnthropic: true, consentedProviders: ['openai', 'anthropic'] });
      const page = await harness.openSettings({ viewport: { width: 1280, height: 760 } });
      const ui = settingsLocators(page);
      const agentNotice = page.locator('[data-testid="model-role-unavailable"][data-role="agent"]');

      expect(await optionValues(page, 'wk-agent-provider')).toEqual(['', 'openai', 'anthropic']);
      // Scripts has no empty "same as" option any more: folding the role does that, and it starts folded.
      expect(await optionValues(page, 'wk-scripts-provider')).toEqual(['openai', 'anthropic']);
      await expect(page.locator('[data-testid="role-same-toggle"][data-role="scripts"]')).toHaveAttribute('aria-expanded', 'false');
      expect(await optionValues(page, 'wk-custom-model-provider')).toEqual(['openai', 'anthropic']);
      await expect(agentNotice).toBeHidden();
      await expect(page.getByTestId('models-empty')).toBeHidden();

      // Removing OpenAI keeps the agent's choice but marks it, with a fix.
      await page.locator('[data-testid="provider-row"][data-provider-id="openai"] [data-testid="provider-remove"]').click();
      await expect(page.locator('#wk-agent-provider option:checked')).toHaveText('OpenAI (not connected)');
      await expect(agentNotice).toContainText("OpenAI isn't connected, so this model can't run.");
      expect(await optionValues(page, 'wk-custom-model-provider')).toEqual(['anthropic']);
      await expect(page.getByTestId('models-empty')).toBeHidden();

      await agentNotice.getByRole('button', { name: 'Set up OpenAI' }).click();
      await expect(page.locator('[data-testid="provider-radio"][data-provider-id="openai"]')).toHaveAttribute('aria-checked', 'true');
      await expect(ui.apiKeyInput).toBeFocused();
      await ui.apiKeyInput.fill('sk-mock-openai-key');
      await ui.saveSettingsBtn.click();
      await expect(agentNotice).toBeHidden();
      await expect(page.locator('#wk-agent-provider option:checked')).toHaveText('OpenAI');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F52-02: in the 360px panel with no provider, Models says so and Add a provider opens Providers', async () => {
    suite.resetAll();
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const page = await harness.openSettings({ embedded: true, viewport: { width: 360, height: 760 } });
      const empty = page.getByTestId('models-empty');
      await expect(empty).toBeVisible();
      await expect(empty).toContainText('No AI provider is connected yet.');
      await expect(page.locator('#wk-custom-model-provider')).toBeDisabled();
      // Summaries default to a provider without a key: marked as unavailable, not silently swapped.
      await expect(page.locator('[data-testid="model-role-unavailable"][data-role="summary"]')).toBeVisible();
      await empty.getByRole('button', { name: 'Add a provider' }).click();
      await expect(page.locator('[data-testid="provider-radio"][aria-checked="true"]')).toBeFocused();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
