import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { EXTENSION_PAGE_PATHS, sidepanelLocators } from '../helpers/selectors';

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

test.describe('F44 — Voice says what it needs', () => {
  test('T1-F44-01: with no Gemini key and no Chrome speech the mic shows why, the button opens the key setup, and a saved key enables the mic without a reload', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeOpenAi: true, includeGemini: false });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.context.newPage();
      await sp.setViewportSize({ width: 440, height: 760 });
      await sp.addInitScript(() => {
        Object.defineProperty(window, 'SpeechRecognition', { value: undefined, configurable: true });
        Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined, configurable: true });
      });
      await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });

      const ui = sidepanelLocators(sp);
      await expect(ui.composerMic).toHaveAttribute('aria-disabled', 'true');
      await expect(ui.composerMic).toHaveAttribute('title', 'Voice needs a Google Gemini API key.');
      await expect(sp.getByTestId('composer-voice-hint')).toContainText('Voice needs a Google Gemini API key.');

      await sp.getByTestId('composer-voice-add-key').click();
      await expect(sp.locator('#settings-drawer .wk-settings-iframe')).toHaveAttribute('src', /section=providers/);
      await sp.locator('#settings-drawer').getByRole('button', { name: /back/i }).first().click();

      await seedConfiguredAgent(harness, suite, { includeOpenAi: true, includeGemini: true });
      await expect(ui.composerMic).not.toHaveAttribute('aria-disabled', 'true');
      await expect(sp.getByTestId('composer-voice-hint')).toBeHidden();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F44-02: with a Gemini key the mic is enabled and has no unavailable reason', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { includeOpenAi: true, includeGemini: true });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const ui = sidepanelLocators(sp);
      await expect(ui.composerMic).toBeEnabled();
      await expect(ui.composerMic).not.toHaveAttribute('aria-disabled', 'true');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
