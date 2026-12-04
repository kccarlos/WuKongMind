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

test.describe('F34 — Providers are a radio list with status seals on wide Settings', () => {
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
      await expect(openrouter.getByTestId('provider-status')).toHaveText('Ready');
      const groq = rows.filter({ hasText: 'Groq' });
      await expect(groq.getByTestId('provider-status')).toHaveText('Not set up');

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

  test('T1-F34-02: at 600px the provider select is the only provider control and still works', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      const page = await harness.openSettings({ viewport: { width: 600, height: 760 } });
      const ui = settingsLocators(page);
      await expect(page.getByRole('radiogroup')).toBeHidden();
      await expect(ui.providerSelect).toBeVisible();
      await ui.providerSelect.selectOption('groq');
      await expect(ui.apiKeyInput).toBeVisible();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
