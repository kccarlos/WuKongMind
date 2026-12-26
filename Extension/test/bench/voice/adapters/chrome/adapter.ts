// Voice bench: the real extension in a real Chromium, with a fresh profile for every run.
//
// Real: the build in dist/, its side panel, service worker, page tools and audio path. Not real: the microphone (clips go
// in where getUserMedia is), both models' addresses (this machine), and everything beyond this machine, which is blocked.
// The side panel is opened as a page of its own, as in the other tests: Playwright cannot open Chrome's docked one.
import { existsSync } from 'node:fs';
import { type BrowserContext, chromium, type Page } from 'playwright/test';
import type { MockSuite } from '../../../../e2e/fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../../../../e2e/helpers/extension-harness';
import { seedConfiguredAgent } from '../../../../e2e/helpers/scenario-helpers';
import { sidepanelLocators } from '../../../../e2e/helpers/selectors';
import type { VoiceAdapter } from '../../core/adapter';
import type { Clip } from '../../core/audio';
import type { PageState } from '../../core/events';
import type { Stage } from '../../servers/stage';
import { respondHackerNews } from '../../sites/hn/handler';
import type { SiteResponse } from '../../sites/site';
import { installScriptedMic, logMarks, pageMic, type ScriptedMic, type SpeechMark } from './mic';
import { createPlayerText } from './player-text';
import { installSoundProbe, type SoundMark } from './sound-probe';

const MIC_BINDING = '__voiceBenchMark';
const SOUND_BINDING = '__voiceBenchSound';
const BACKEND_MODEL = 'claude-sonnet-5-5';
const LISTENING_MS = 25_000;
const PAGE_MS = 10_000;

export interface ChromeAdapter extends VoiceAdapter {
  /** What a person should know about the run besides its grade: page errors, a card that waited for a press. */
  remarks(): Promise<string[]>;
}

export function requireBrowser(): void {
  const wanted = process.env.CHROMIUM_PATH || chromium.executablePath();
  if (!existsSync(wanted)) {
    throw new Error(
      `voice-bench: no Chromium at ${wanted}. Nothing was tested. Set CHROMIUM_PATH to a Chromium build, `
        + 'or run "pnpm exec playwright install chromium" yourself.'
    );
  }
}

const isLocal = (url: URL): boolean => url.hostname === '127.0.0.1' || !/^https?:$/.test(url.protocol);

/** Sites that the product's own readers know by name are answered here. Everything else outside this machine is refused. */
async function keepOnThisMachine(context: BrowserContext, answer: (url: URL) => SiteResponse | undefined): Promise<void> {
  await context.route(
    url => !isLocal(url),
    async route => {
      const response = answer(new URL(route.request().url()));
      if (!response) {
        await route.abort('blockedbyclient');
        return;
      }
      await route.fulfill({
        status: response.status,
        headers: { 'Content-Type': response.type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
        body: response.body
      });
    }
  );
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function createChromeAdapter(stage: Stage): Promise<ChromeAdapter> {
  requireBrowser();
  const { log, tap, endpoint, relay, clock } = stage;
  const harness: ExtensionHarness = await launchExtensionContext({
    dismissOnboarding: true,
    fakeMediaStream: true,
    // A second lock besides the routes: no name outside this machine can be looked up.
    hostResolverRules: ['MAP * ~NOTFOUND', 'EXCLUDE 127.0.0.1'],
    // The copy of Hacker News under its real address. The manifest only lets the extension into this machine and the model
    // providers, so without this no page tool could read it.
    extraHostPermissions: ['https://news.ycombinator.com/*'],
    extraArgs: ['--autoplay-policy=no-user-gesture-required']
  });
  const { context } = harness;
  const clips = new Map<string, Clip>();
  let bed: Clip | undefined;
  const playerText = createPlayerText({
    log,
    pieces: () => stage.readAloud,
    schedule: (run, ms) => void setTimeout(run, ms)
  });
  let target: Page | undefined;
  let panel: Page | undefined;
  let mic: ScriptedMic | undefined;
  let last: PageState = {};
  let gone: string | undefined;
  /** Waits for the next reading of the page that begins from now on. */
  let waiting: (() => void)[] = [];

  try {
    await keepOnThisMachine(context, respondHackerNews);
    await context.exposeBinding(MIC_BINDING, (_source, mark: SpeechMark) => logMarks(log)(mark));
    await context.exposeBinding(SOUND_BINDING, (_source, mark: SoundMark) => playerText.log(mark));
    await context.addInitScript(installScriptedMic, MIC_BINDING);
    await context.addInitScript(installSoundProbe, SOUND_BINDING);
    await seedConfiguredAgent(harness, { ai: { origin: relay.origin } } as unknown as MockSuite, {
      includeOpenAi: false,
      includeAnthropic: true,
      includeGemini: true,
      secrets: { gemini: { baseUrl: endpoint.baseUrl } },
      consentedProviders: ['anthropic', 'gemini'],
      roles: Object.fromEntries(['agent', 'summary', 'scripts'].map(role => [role, { providerId: 'anthropic', modelId: BACKEND_MODEL }])),
      voiceConsent: { aistudio: '2026-06-01T00:00:00.000Z' },
      // The bench's user has a voice and no hands: nobody is there to press Allow.
      safety: {
        agentMode: 'auto',
        agentSaveScriptsWithoutAsking: true,
        siteRules: { '127.0.0.1': 'allow', 'news.ycombinator.com': 'allow' }
      },
      // Silence does not count as activity, and the default would end a quiet session after 20 s.
      voice: { idleTimeoutSeconds: 600 },
      flags: { voiceEnabled: true }
    });
    const userScripts = await harness.tryEnableAllowUserScripts();
    if (!userScripts.available) {
      throw new Error(
        `voice-bench: "Allow user scripts" could not be turned on, so run_js cannot work: ${userScripts.reason ?? 'no reason'}`
      );
    }
  } catch (error) {
    await harness.close().catch(() => undefined);
    throw error;
  }

  const page = (): Page => {
    if (!target) {
      throw new Error('voice-bench: no page is open');
    }
    return target;
  };

  stage.whenPageRead = async () => {
    if (!target) {
      return;
    }
    // Nobody reads the page before the run has begun or after it is over, hence the limit.
    await Promise.race([new Promise<void>(resolve => waiting.push(resolve)), sleep(500)]);
    // The reader logs what it saw as soon as it gets it; let that happen first.
    await new Promise<void>(resolve => setImmediate(resolve));
  };

  return {
    name: 'chrome',
    async open(url) {
      const tab = await harness.openTargetTab(url, { waitUntil: 'load' });
      target = tab.page;
      panel = await harness.openSidePanel(tab.tabId);
      panel.on('crash', () => {
        gone = 'the side panel crashed';
      });
      context.on('close', () => {
        gone = 'the browser is gone';
      });
      // The product may open its answer in a new tab. Then that is what the user is looking at.
      context.on('page', opened => {
        opened.on('framenavigated', frame => {
          if (frame === opened.mainFrame() && /^https?:/.test(frame.url())) {
            target = opened;
          }
        });
      });
      mic = pageMic(panel);
      for (const clip of clips.values()) {
        await mic.load(clip);
      }
      if (bed) {
        await mic.background(bed);
      }
    },
    async visit(url) {
      await page().goto(url, { waitUntil: 'load' });
    },
    async startVoice() {
      if (!panel) {
        throw new Error('voice-bench: open a page first');
      }
      const ui = sidepanelLocators(panel);
      await ui.composerMic.click();
      await ui.voiceOverlay.waitFor({ state: 'visible' });
      await endpoint.whenListening(LISTENING_MS).catch(async (error: unknown) => {
        const shown = (await ui.root.textContent().catch(() => '')) ?? '';
        throw new Error(`${String(error)}. The side panel shows: ${shown.replace(/\s+/g, ' ').slice(0, 400)}`);
      });
    },
    async load(clip) {
      clips.set(clip.id, clip);
      await mic?.load(clip);
    },
    async background(sound) {
      bed = sound;
      await mic?.background(sound);
    },
    async play(clipId) {
      if (!mic) {
        throw new Error('voice-bench: open a page first');
      }
      await mic.play(clipId);
    },
    async readPage(expression) {
      const wake = waiting;
      waiting = [];
      const deadline = clock.now() + PAGE_MS;
      for (;;) {
        const current = page();
        try {
          last = (await current.evaluate(expression)) as PageState;
          break;
        } catch (error) {
          if (gone || current.isClosed()) {
            throw new Error(`voice-bench: ${gone ?? 'the page was closed'}`, { cause: error });
          }
          // A page on its way, or not yet ready. If it stays that way, the product has left the task's site: then the
          // facts are the last ones known, somewhere else.
          if (clock.now() > deadline) {
            last = { ...last, path: new URL(current.url()).pathname };
            break;
          }
          await sleep(50);
        }
      }
      for (const resolve of wake) {
        resolve();
      }
      return last;
    },
    tick() {
      if (gone) {
        throw new Error(`voice-bench: ${gone}`);
      }
      tap.tick();
    },
    async remarks() {
      const found = [...harness.pageErrors];
      if (panel && !panel.isClosed()) {
        const ui = sidepanelLocators(panel);
        for (const [name, card] of [
          ['a confirmation card', ui.confirmationCard],
          ['a consent dialog', ui.consentDialog],
          ['a script review', ui.scriptReviewSheet]
        ] as const) {
          if (await card.isVisible().catch(() => false)) {
            found.push(`${name} was waiting for a press at the end`);
          }
        }
      }
      return found;
    },
    async close() {
      endpoint.hangUp('the run is over');
      await harness.close();
    }
  };
}
