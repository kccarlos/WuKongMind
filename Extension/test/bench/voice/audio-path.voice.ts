// Voice bench: the free proof in the real extension. No model, no key, no network beyond this machine. Three steps:
//   1. a clip played into the side panel's microphone reaches the (mock) Live server unchanged;
//   2. a second clip is played because the page reached a state, and arrives too;
//   3. a hand-off runs, its result is held back and then let go, and the briefing reaches the Live server.
// Run: pnpm voice-bench:audio (builds first). Set CHROMIUM_PATH where Playwright's own Chromium is missing.
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from 'playwright/test';
import { startMockSuite } from '../../e2e/fixtures';
import { launchExtensionContext } from '../../e2e/helpers/extension-harness';
import { assertNoHarnessErrors, seedConfiguredAgent } from '../../e2e/helpers/scenario-helpers';
import { sidepanelLocators } from '../../e2e/helpers/selectors';
import { startRelayServer } from '../harness/relay-server';
import { toneClip } from './audio';
import { gateBackend } from './backend';
import { realClock } from './clock';
import { createEventLog, ofType, validateLog, writeLog } from './events';
import { controlLiveServer } from './live-server';
import { installScriptedMic, logMarks, pageMic, type SpeechMark } from './mic';
import { readToyState, TOY_HTML, TOY_PATH } from './toy';
import { runTrigger, trackPageState } from './triggers';

const LOG_PATH = resolve(import.meta.dirname, '../../../test-results/voice-bench/audio-path.jsonl');
const MARK_BINDING = '__voiceBenchMark';
const HAND_OFF_ID = 'vc-toy-1';
const RESULT = 'The toy switch is on.';

function requireBrowser(): void {
  const wanted = process.env.CHROMIUM_PATH || chromium.executablePath();
  if (!existsSync(wanted)) {
    throw new Error(
      `voice-bench: no Chromium at ${wanted}. Nothing was tested. Set CHROMIUM_PATH to a Chromium build, `
        + 'or run "pnpm exec playwright install chromium" yourself.'
    );
  }
}

async function step(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await test.step(name, body);
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}`);
    throw error;
  }
}

test('audio path: scripted mic -> side panel -> Live server -> hand-off -> briefing', async () => {
  requireBrowser();
  const log = createEventLog(`audio-path-${Date.now()}`, realClock.now);
  log.emit('run_start', { task: 'audio-path' });

  const suite = await startMockSuite();
  const live = controlLiveServer(suite.ai, log);
  const backend = gateBackend({ next: async () => ({ text: RESULT }) }, { log, hold: 1, agentRunOf: () => HAND_OFF_ID });
  const relay = await startRelayServer(mkdtempSync(join(tmpdir(), 'wk-voice-relay-')), 0, backend.source);
  const harness = await launchExtensionContext({ dismissOnboarding: true, fakeMediaStream: true }).catch(async (error: unknown) => {
    await Promise.all([relay.close(), suite.stop()]);
    throw error;
  });
  let reason = 'failed';

  try {
    await seedConfiguredAgent(harness, suite, {
      includeOpenAi: false,
      includeAnthropic: true,
      includeGemini: true,
      secrets: { anthropic: { baseUrl: `${relay.origin}/v1` } },
      consentedProviders: ['anthropic', 'gemini'],
      roles: {
        agent: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
        summary: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' }
      },
      voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
      safety: { agentMode: 'auto' },
      // Silence does not count as activity, and the default would end a quiet session after 20 s.
      voice: { idleTimeoutSeconds: 600 },
      flags: { voiceEnabled: true }
    });

    await harness.context.route(`${suite.web.origin}${TOY_PATH}`, route => route.fulfill({ contentType: 'text/html', body: TOY_HTML }));
    await harness.context.exposeBinding(MARK_BINDING, (_source, mark: SpeechMark) => logMarks(log)(mark));
    await harness.context.addInitScript(installScriptedMic, MARK_BINDING);

    const tab = await harness.openTargetTab(suite.web.url(TOY_PATH), { waitUntil: 'load' });
    const sidePanel = await harness.openSidePanel(tab.tabId);
    const ui = sidepanelLocators(sidePanel);
    const page = trackPageState(log, () => readToyState(tab.page));
    await page.read();

    const mic = pageMic(sidePanel);
    await mic.load(toneClip('clip-1', 'ACEG'));
    await mic.load(toneClip('clip-2', 'HFDB'));

    await step('1. clip 1 travels from the microphone to the Live server', async () => {
      await ui.composerMic.click();
      await expect(ui.voiceOverlay).toBeVisible();
      // The line sends silence as soon as the session is live.
      await expect.poll(() => live.receivedAudio().length, { message: 'microphone frames at the Live server' }).toBeGreaterThan(0);
      expect(live.receivedTones()).toBe('');
      await mic.play('clip-1');
      await expect.poll(() => live.receivedTones(), { message: 'tones at the Live server' }).toBe('ACEG');
    });

    await step('2. clip 2 is played after the page state changed, and arrives', async () => {
      const [outcome] = await Promise.all([
        runTrigger({
          trigger: { name: 'switch is on', clipId: 'clip-2', when: ({ state }) => state.on === true },
          readState: page.read,
          play: mic.play,
          log,
          sleep: realClock.sleep,
          runEnded: () => false
        }),
        tab.page.locator('#on').check()
      ]);
      expect(outcome).toBe('fired');
      const changedAt = ofType(log.events, 'page_state').find(e => e.data.state.on === true)?.t ?? Number.POSITIVE_INFINITY;
      const spokenAt = ofType(log.events, 'speech_start').find(e => e.data.clipId === 'clip-2')?.t ?? 0;
      expect(spokenAt).toBeGreaterThanOrEqual(changedAt);
      await expect.poll(() => live.receivedTones(), { message: 'tones at the Live server' }).toBe('ACEGHFDB');
    });

    await step('3. the held result reaches the Live server as a briefing after its release', async () => {
      live.heard('Is the toy switch on?');
      live.callTool(HAND_OFF_ID, 'hand_off_to_agent', { request: 'Is the toy switch on?' });
      live.turnComplete();
      expect(await backend.whenHeld()).toBe(1);
      const answers = () => live.briefings().filter(briefing => briefing.response.kind === 'agent answer');
      expect(answers()).toHaveLength(0);
      expect(backend.release()).toBe(true);
      await expect.poll(() => answers().length, { message: 'agent answer briefings' }).toBe(1);
      expect(answers()[0]?.response).toMatchObject({ handOffCallId: HAND_OFF_ID, answer: expect.stringContaining('toy switch is on') });
      live.say(RESULT, `run:${HAND_OFF_ID}`);
      live.turnComplete();
      await expect(ui.conversationList).toContainText(RESULT);
    });

    await page.readFinal();
    await ui.voiceOverlay
      .getByRole('button', { name: /stop|end|close|hang up/i })
      .first()
      .click();
    assertNoHarnessErrors(harness);
    reason = 'done';
  } finally {
    backend.release();
    log.emit('run_end', { reason });
    writeLog(LOG_PATH, log.events);
    console.log(`Event log: ${LOG_PATH}`);
    await harness.close().catch(() => undefined);
    await Promise.all([relay.close(), suite.stop()]);
  }
  expect(validateLog(log.events)).toEqual([]);
});
