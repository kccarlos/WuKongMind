import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { EXTENSION_PAGE_PATHS, sidepanelLocators } from '../helpers/selectors';

// Parts of the voice card that carry `hidden` must not be drawn. Their classes set `display`, so only the real
// stylesheets in a real browser show whether `hidden` wins.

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

test('T0-HID-01: during dictation the voice card shows no error box, permission button or mute button until there is an error', async () => {
  const harness = await launchExtensionContext({ dismissOnboarding: true });
  try {
    await seedConfiguredAgent(harness, suite, { includeGemini: false });
    const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
    const sp = await harness.context.newPage();
    await sp.setViewportSize({ width: 360, height: 760 });
    await sp.addInitScript(() => {
      class FakeSpeechRecognition {
        onstart: (() => void) | null = null;
        onerror: ((event: { error: string }) => void) | null = null;
        onend: (() => void) | null = null;
        start(): void {
          Object.assign(window, {
            failDictation: (error: string) => {
              this.onerror?.({ error });
              this.onend?.();
            }
          });
          this.onstart?.();
        }
        stop(): void {
          this.onend?.();
        }
        abort(): void {
          this.onend?.();
        }
      }
      Object.assign(window, { SpeechRecognition: FakeSpeechRecognition, webkitSpeechRecognition: FakeSpeechRecognition });
    });
    await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });

    const ui = sidepanelLocators(sp);
    const errorBox = ui.voiceOverlay.locator('.wk-voice-error');
    const permissionButton = errorBox.locator('button');
    const muteButton = ui.voiceOverlay.locator('.wk-voice-controls button[aria-pressed]');
    const fail = (error: string): Promise<void> =>
      sp.evaluate(code => (window as unknown as { failDictation: (error: string) => void }).failDictation(code), error);

    await ui.composerMic.click();
    await expect(ui.voiceOverlay).toBeVisible();
    for (const part of [errorBox, permissionButton, muteButton]) {
      await expect(part).toHaveCount(1);
      await expect.soft(part).toBeHidden();
    }

    await fail('network');
    await expect(errorBox).toBeVisible();
    await expect(errorBox).not.toHaveText('');
    await expect.soft(permissionButton).toBeHidden();

    await ui.composerMic.click();
    await expect.soft(errorBox).toBeHidden();
    await fail('not-allowed');
    await expect(errorBox).toBeVisible();
    await expect(permissionButton).toBeVisible();
    await expect.soft(muteButton).toBeHidden();
    assertNoHarnessErrors(harness);
  } finally {
    await harness.close();
  }
});
