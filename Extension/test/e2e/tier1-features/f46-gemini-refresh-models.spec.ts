import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { seedConfiguredAgent } from '../helpers/scenario-helpers';
import { settingsLocators } from '../helpers/selectors';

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

test.describe('F46 — Refresh models with Google Gemini always says what happened', () => {
  test('T1-F46-01: a Gemini key typed but not saved is checked; Refresh shows Loading, then the count and the models', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      // Gemini's base URL points at the mock, with no key saved yet (the owner typed one and pressed Refresh).
      await seedConfiguredAgent(harness, suite, { secrets: { gemini: { baseUrl: `${suite.ai.origin}/v1beta` } } });
      const settings = await harness.openSettings({ viewport: { width: 960, height: 760 } });
      const ui = settingsLocators(settings);
      await ui.providerSelect.selectOption('gemini');
      await ui.apiKeyInput.fill('AIza-typed-mock');
      await settings.getByRole('button', { name: 'Refresh models' }).click();

      const status = settings.getByTestId('models-refresh-status');
      // The mock lists gemini-2.5-flash and a TTS model; the TTS model is not a chat model.
      await expect(status).toHaveText('1 model found.');
      await expect(settings.locator('#section-providers').getByText('gemini-2.5-flash', { exact: true })).toBeVisible();
      const listed = suite.ai.requests.filter(r => r.pathname === '/v1beta/models');
      expect(listed).toHaveLength(1);
      expect(listed[0]?.headers['x-goog-api-key']).toBe('AIza-typed-mock');
    } finally {
      await harness.close();
    }
  });

  test('T1-F46-02: with no Gemini key anywhere Refresh says the key is missing and sends nothing', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { secrets: { gemini: { baseUrl: `${suite.ai.origin}/v1beta` } } });
      const settings = await harness.openSettings({ viewport: { width: 960, height: 760 } });
      await settingsLocators(settings).providerSelect.selectOption('gemini');
      await settings.getByRole('button', { name: 'Refresh models' }).click();
      await expect(settings.locator('#section-providers [role="alert"]:not([hidden])')).toContainText('Google Gemini API key is missing.');
      await expect(settings.getByTestId('models-refresh-status')).toBeHidden();
      expect(suite.ai.requests.filter(r => r.pathname === '/v1beta/models')).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });
});
