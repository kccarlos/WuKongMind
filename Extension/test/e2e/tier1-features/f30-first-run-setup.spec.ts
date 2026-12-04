import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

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

// No model yet; OpenAI's base URL points at the mock the same way Settings would store it.
const seedFreshProfile = (harness: Awaited<ReturnType<typeof launchExtensionContext>>) =>
  seedConfiguredAgent(harness, suite, {
    includeOpenAi: false,
    roles: { agent: null },
    secrets: { openai: { baseUrl: `${suite.ai.origin}/v1` }, openrouter: { baseUrl: `${suite.ai.origin}/v1` } }
  });

test.describe('F30 — First-run provider setup in the panel', () => {
  test('T1-F30-01: card and seal show; a wrong key saves nothing; the right key saves and a prompt can be sent', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedFreshProfile(harness);
      suite.ai.setRequiredApiKey('sk-right');
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);

      await expect(sp.getByTestId('setup-card')).toBeVisible();
      await expect(sp.getByTestId('header-not-set-up')).toBeVisible();
      await expect(sp.getByTestId('setup-provider')).toHaveCount(5);

      await sp.getByTestId('setup-provider').and(sp.locator('[value="openai"]')).click();
      // No hardcoded ID: no model is shown or chosen until the key is checked and the provider's live list is in.
      await expect(sp.getByTestId('setup-model-step')).toBeHidden();
      await expect(sp.getByTestId('setup-model')).toBeHidden();
      await expect(sp.getByTestId('setup-key')).toHaveAttribute('type', 'password');
      await sp.getByTestId('setup-key-show').click();
      await expect(sp.getByTestId('setup-key')).toHaveAttribute('type', 'text');

      await sp.getByTestId('setup-key').fill('sk-wrong');
      await sp.getByTestId('setup-test-save').click();
      await expect(sp.getByTestId('setup-error')).toBeVisible();
      await expect(sp.getByTestId('setup-card')).toBeVisible();
      await expect(sp.getByTestId('setup-model-step')).toBeHidden();
      const stored = await harness.readStorage('local', 'wk_local_secrets');
      expect(JSON.stringify(stored)).not.toContain('sk-wrong');

      await sp.getByTestId('setup-key').fill('sk-right');
      await sp.getByTestId('setup-test-save').click();
      // The key checks out: the provider's models show as a radio group, the recommended one pre-selected and said in text.
      await expect(sp.getByTestId('setup-model-step')).toBeVisible();
      await expect(sp.getByRole('radiogroup', { name: 'Choose a model' })).toBeVisible();
      const options = sp.getByTestId('setup-model-option');
      await expect(options).toHaveCount(3);
      await expect(options.first()).toHaveValue('mock-vision-model');
      await expect(options.first()).toBeChecked();
      const recommended = sp.locator('.wk-setup-model', { hasText: 'Recommended' });
      await expect(recommended).toHaveCount(1);
      await expect(recommended).toContainText('mock-vision-model');
      await expect(options.first()).toBeFocused();
      // Nothing is saved until the model is confirmed.
      expect(JSON.stringify(await harness.readStorage('local', 'wk_local_secrets'))).not.toContain('sk-right');
      await expect(sp.getByTestId('setup-card')).toBeVisible();

      await sp.getByTestId('setup-finish').click();
      await expect(sp.getByTestId('setup-card')).toBeHidden();
      await expect(sp.getByTestId('header-not-set-up')).toBeHidden();
      // The mock's list has no known family, so the newest chat model is recommended and saved as the agent model.
      const savedRoles = await harness.readStorage('sync', 'wk_sync_roles');
      const roles = savedRoles.wk_sync_roles as { agent?: { providerId: string; modelId: string } };
      expect(roles.agent).toEqual({ providerId: 'openai', modelId: 'mock-vision-model' });
      await expect(sp.getByTestId('composer-model-seal')).toContainText('mock-vision-model');

      suite.ai.enqueueTurn({ textChunks: ['Hello from the mock.'] });
      await ui.composerInput.fill('Hi');
      await ui.composerSend.click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 20_000 });
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F30-03: OpenRouter verifies the key against its authenticated endpoint, so a wrong key is not saved', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedFreshProfile(harness);
      suite.ai.setRequiredApiKey('sk-or-right', true);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await sp.getByTestId('setup-key').fill('sk-or-wrong');
      await sp.getByTestId('setup-test-save').click();
      await expect(sp.getByTestId('setup-error')).toBeVisible();
      expect(JSON.stringify(await harness.readStorage('local', 'wk_local_secrets'))).not.toContain('sk-or-wrong');
      await sp.getByTestId('setup-key').fill('sk-or-right');
      await sp.getByTestId('setup-test-save').click();
      await expect(sp.getByTestId('setup-model-step')).toBeVisible();
      await sp.getByTestId('setup-finish').click();
      await expect(sp.getByTestId('setup-card')).toBeHidden();
    } finally {
      await harness.close();
    }
  });

  test('T1-F30-04: a typed model wins over the provider list', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedFreshProfile(harness);
      suite.ai.setRequiredApiKey('sk-right');
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await sp.getByTestId('setup-provider').and(sp.locator('[value="openai"]')).click();
      await sp.getByTestId('setup-key').fill('sk-right');
      await sp.getByTestId('setup-test-save').click();
      await sp.getByTestId('setup-model').fill('mock-text-only-model');
      await sp.getByTestId('setup-finish').click();
      await expect(sp.getByTestId('setup-card')).toBeHidden();
      const stored = await harness.readStorage('sync', 'wk_sync_roles');
      const roles = stored.wk_sync_roles as { agent?: { modelId: string } };
      expect(roles.agent?.modelId).toBe('mock-text-only-model');
    } finally {
      await harness.close();
    }
  });

  test('T1-F30-05: the user changes the pre-selected model with the keyboard, and Back keeps nothing', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedFreshProfile(harness);
      suite.ai.setRequiredApiKey('sk-right');
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      await sp.getByTestId('setup-provider').and(sp.locator('[value="openai"]')).click();
      await sp.getByTestId('setup-key').fill('sk-right');
      await sp.getByTestId('setup-test-save').click();
      await sp.getByTestId('setup-back').click();
      await expect(sp.getByTestId('setup-provider-step')).toBeVisible();
      await expect(sp.getByTestId('setup-model-step')).toBeHidden();
      expect(JSON.stringify(await harness.readStorage('local', 'wk_local_secrets'))).not.toContain('sk-right');

      await sp.getByTestId('setup-test-save').click();
      const options = sp.getByTestId('setup-model-option');
      await expect(options.first()).toBeFocused();
      await sp.keyboard.press('ArrowDown');
      await expect(options.nth(1)).toBeChecked();
      const chosen = await options.nth(1).inputValue();
      await sp.getByTestId('setup-finish').click();
      await expect(sp.getByTestId('setup-card')).toBeHidden();
      const stored = await harness.readStorage('sync', 'wk_sync_roles');
      expect((stored.wk_sync_roles as { agent?: { modelId: string } }).agent?.modelId).toBe(chosen);
      await expect(sp.getByTestId('composer-model-seal')).toContainText(chosen);
    } finally {
      await harness.close();
    }
  });

  test('T1-F30-02: Chrome built-in AI unavailable shows a plain error and keeps the card; the seal focuses the card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedFreshProfile(harness);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);

      await sp.getByTestId('setup-provider').and(sp.locator('[value="chromeBuiltin"]')).click();
      await expect(sp.getByTestId('setup-key')).toBeHidden();
      await sp.getByTestId('setup-test-save').click();
      await expect(sp.getByTestId('setup-error')).toBeVisible();
      await expect(sp.getByTestId('setup-card')).toBeVisible();

      await sp.getByTestId('header-not-set-up').click();
      await expect(sp.getByTestId('setup-card')).toBeFocused();
    } finally {
      await harness.close();
    }
  });
});
