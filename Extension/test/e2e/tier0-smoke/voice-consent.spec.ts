import { expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import { approveConsentDialog, assertNoHarnessErrors, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { EXTENSION_PAGE_PATHS, sidepanelLocators } from '../helpers/selectors';

// The microphone on a profile that never allowed voice. The other voice tests store the consent beforehand, so only
// these see the question. In the smoke tier so that CI runs them.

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

/** Opens the side panel with a Gemini key and no voice consent, counting every start of the microphone and of dictation. */
async function openPanel(harness: ExtensionHarness, consentedProviders: readonly string[]): Promise<Page> {
  await seedConfiguredAgent(harness, suite, { includeOpenAi: false, includeGemini: true, consentedProviders: [...consentedProviders] });
  const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
  const sp = await harness.context.newPage();
  await sp.setViewportSize({ width: 360, height: 760 });
  await sp.addInitScript(() => {
    const counts = { microphone: 0, dictation: 0 };
    (window as unknown as { audioStarts: typeof counts }).audioStarts = counts;
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = constraints => {
      counts.microphone += 1;
      return getUserMedia(constraints);
    };
    class CountingSpeechRecognition {
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      start(): void {
        counts.dictation += 1;
        this.onstart?.();
      }
      stop(): void {
        this.onend?.();
      }
      abort(): void {
        this.onend?.();
      }
    }
    Object.assign(window, { SpeechRecognition: CountingSpeechRecognition, webkitSpeechRecognition: CountingSpeechRecognition });
  });
  await sp.goto(harness.urlFor(EXTENSION_PAGE_PATHS.sidepanel, { tabId: tab.tabId }), { waitUntil: 'domcontentloaded' });
  return sp;
}

/** What the press of the microphone led to. */
async function outcome(sp: Page): Promise<Record<string, unknown>> {
  const starts = await sp.evaluate(() => (window as unknown as { audioStarts: Record<string, number> }).audioStarts);
  return { asks: await sidepanelLocators(sp).consentDialog.isVisible(), ...starts, connections: suite.ai.wsConnections.length };
}

const ASKED_AND_NOTHING_STARTED = { asks: true, microphone: 0, dictation: 0, connections: 0 };

test('T0-VC-01: on a fresh profile the mic asks for voice consent before any audio or connection, and Allow starts the session', async () => {
  const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
  try {
    const sp = await openPanel(harness, []);
    const ui = sidepanelLocators(sp);
    await ui.composerMic.click();
    await expect.poll(() => outcome(sp)).toEqual(ASKED_AND_NOTHING_STARTED);
    await expect(ui.consentDialog).toContainText('Allow voice audio to Google Gemini');
    // Never asked about page content either, and Allow covers both, so the dialog must name both.
    await expect(ui.consentDialog).toContainText('sends page content to Google Gemini');

    await approveConsentDialog(sp);
    // It fades out, so it is still visible for a moment.
    await expect(ui.consentDialog).toBeHidden();
    await expect.poll(() => Boolean(suite.ai.wsConnections[0]?.setupMessage)).toBe(true);
    await expect(ui.voiceOverlay).toBeVisible();
    expect(await outcome(sp)).toEqual({ asks: false, microphone: 1, dictation: 0, connections: 1 });
    const { wk_local_consent: consent } = await harness.readStorage('local', 'wk_local_consent');
    expect(consent).toEqual({
      providers: { gemini: { status: 'allowed', timestamp: expect.any(String) } },
      voice: { aistudio: expect.any(String) }
    });
    assertNoHarnessErrors(harness);
  } finally {
    await harness.close();
  }
});

test('T0-VC-02: declining voice consent starts neither voice nor dictation, says so, stores nothing, and the next press asks again', async () => {
  const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true });
  try {
    // Gemini is allowed for page content, as after a first chat; only the voice consent is missing.
    const sp = await openPanel(harness, ['gemini']);
    const ui = sidepanelLocators(sp);
    const before = await harness.readStorage('local', 'wk_local_consent');
    await ui.composerMic.click();
    await expect.poll(() => outcome(sp)).toEqual(ASKED_AND_NOTHING_STARTED);
    await expect(ui.consentDialog).not.toContainText('sends page content');

    await ui.consentDialog.getByRole('button', { name: "Don't allow" }).click();
    await expect(ui.consentDialog).toBeHidden();
    const notice = sp.getByText('Voice did not start because voice audio is not allowed.');
    await expect(notice).toBeVisible();
    expect(await outcome(sp)).toEqual({ ...ASKED_AND_NOTHING_STARTED, asks: false });
    expect(await harness.readStorage('local', 'wk_local_consent')).toEqual(before);

    await ui.composerMic.click();
    await expect.poll(() => outcome(sp)).toEqual(ASKED_AND_NOTHING_STARTED);
    await expect(notice).toBeHidden();
    assertNoHarnessErrors(harness);
  } finally {
    await harness.close();
  }
});
