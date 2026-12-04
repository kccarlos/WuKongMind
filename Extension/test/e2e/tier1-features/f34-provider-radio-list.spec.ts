import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { chooseProvider, settingsLocators } from '../helpers/selectors';

let suite: MockSuite;

test.beforeAll(async () => {
  suite = await startMockSuite();
});

test.afterAll(async () => {
  await suite.stop();
});

test.describe('F34 — Providers are a radio list with status seals and row actions', () => {
  test('T1-F34-01: at 1200px every provider is a radio row with a seal; choosing one shows its key field; saving a key updates the seal', async () => {
    suite.resetAll();
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeOpenAi: false, includeOpenRouter: true, consentedProviders: ['openrouter'] });
      const page = await harness.openSettings({ viewport: { width: 1200, height: 760 } });
      const ui = settingsLocators(page);
      await expect(ui.providerSelect).toBeHidden();
      const group = page.getByRole('radiogroup');
      await expect(group).toBeVisible();
      const rows = page.getByTestId('provider-radio');
      await expect(rows).toHaveCount(12);
      await expect(page.getByTestId('provider-status')).toHaveCount(12);

      const openrouter = rows.filter({ hasText: 'OpenRouter' });
      await expect(openrouter.getByTestId('provider-status')).toHaveText('Key not checked');
      const groq = rows.filter({ hasText: 'Groq' });
      await expect(groq.getByTestId('provider-status')).toHaveText('Not added');

      await groq.click();
      await expect(groq).toHaveAttribute('aria-checked', 'true');
      await expect(openrouter).toHaveAttribute('aria-checked', 'false');
      const dotWidth = (row: typeof groq) => row.evaluate(el => getComputedStyle(el, '::before').borderTopWidth);
      expect(await dotWidth(groq)).toBe('4px');
      expect(await dotWidth(openrouter)).not.toBe('4px');
      await expect(ui.apiKeyInput).toBeVisible();
      await ui.apiKeyInput.fill('gsk-tier1-mock');
      await ui.saveSettingsBtn.click();
      await expect(groq.getByTestId('provider-status')).toHaveText('Needs consent');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F34-02: at 600px and in the embedded 360px panel the radio list is the only provider control and still works', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      for (const opts of [{ viewport: { width: 600, height: 760 } }, { embedded: true, viewport: { width: 360, height: 760 } }]) {
        const page = await harness.openSettings(opts);
        const ui = settingsLocators(page);
        await expect(ui.providerSelect).toBeHidden();
        await expect(page.getByRole('radiogroup')).toBeVisible();
        await expect(page.getByTestId('provider-radio')).toHaveCount(12);
        await chooseProvider(page, 'groq');
        await expect(page.locator('[data-testid="provider-radio"][data-provider-id="groq"]')).toHaveAttribute('aria-checked', 'true');
        await expect(ui.apiKeyInput).toBeVisible();
        // No row overflows the narrow panel.
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow).toBeLessThanOrEqual(0);
        await page.close();
      }
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F34-03: rows say Connected, Key not checked, Error with its reason, or Not added, and Add key / Edit / Remove work by keyboard', async () => {
    suite.resetAll();
    suite.ai.setRequiredApiKey('sk-mock-openai-key');
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeOpenRouter: true });
      const page = await harness.openSettings({ embedded: true, viewport: { width: 360, height: 760 } });
      const ui = settingsLocators(page);
      const row = (pid: string) => page.locator(`[data-testid="provider-row"][data-provider-id="${pid}"]`);
      const status = (pid: string) => row(pid).getByTestId('provider-status');
      const refresh = page.getByRole('button', { name: 'Refresh models' });

      await expect(status('openai')).toHaveText('Key not checked');
      await expect(status('openrouter')).toHaveText('Key not checked');
      await expect(status('groq')).toHaveText('Not added');
      await expect(row('groq').getByTestId('provider-remove')).toHaveCount(0);

      // OpenAI's key lists models: Connected.
      await chooseProvider(page, 'openai');
      await refresh.click();
      await expect(status('openai')).toHaveText('Connected');

      // OpenRouter's key is refused: Error, with the reason in text.
      await chooseProvider(page, 'openrouter');
      await refresh.click();
      await expect(status('openrouter')).toHaveText('Error');
      await expect(row('openrouter').getByTestId('provider-status-reason')).toContainText(/401|key|auth/i);
      await expect(status('openai')).toHaveText('Connected');

      // Arrow keys move the selection; Tab reaches the row's actions; Add key focuses the key field.
      await row('openrouter').getByTestId('provider-radio').focus();
      await page.keyboard.press('ArrowDown');
      await expect(row('openai').getByTestId('provider-radio')).toHaveAttribute('aria-checked', 'true');
      await expect(row('openai').getByTestId('provider-radio')).toBeFocused();
      const addKey = row('groq').getByRole('button', { name: 'Add key for Groq' });
      await addKey.focus();
      await page.keyboard.press('Enter');
      await expect(row('groq').getByTestId('provider-radio')).toHaveAttribute('aria-checked', 'true');
      await expect(ui.apiKeyInput).toBeFocused();

      // Edit selects OpenAI and focuses its key field; Remove clears the key.
      await row('openai').getByRole('button', { name: 'Edit OpenAI' }).click();
      await expect(ui.apiKeyInput).toBeFocused();
      await row('openai').getByRole('button', { name: 'Remove key for OpenAI' }).click();
      await expect(status('openai')).toHaveText('Not added');
      await expect(row('openai').getByTestId('provider-add-key')).toBeVisible();

      // Saving the key again checks it once: Connected.
      await ui.apiKeyInput.fill('sk-mock-openai-key');
      await ui.saveSettingsBtn.click();
      await expect(status('openai')).toHaveText('Connected');
      assertNoHarnessErrors(harness);
    } finally {
      suite.ai.setRequiredApiKey(null);
      await harness.close();
    }
  });
});
