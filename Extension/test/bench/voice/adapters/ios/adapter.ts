// Voice bench: the iPhone app, a debug build in the simulator. The app connects out to this machine and does what it is
// told (app-link.ts); both models are this machine's, as in Chrome.
//
// Real: the app, its voice session, capture gate, playback buffer, tools, Agent and web view. Not real: the microphone and
// the loudspeaker (no echo canceller, no delay of the hardware), and both models' addresses.
import type { VoiceAdapter } from '../../core/adapter';
import { type Clip, pcmBytes, resample } from '../../core/audio';
import type { PageState } from '../../core/events';
import type { Stage } from '../../servers/stage';
import { logMarks } from '../chrome/mic';
import { createPlayerText } from '../chrome/player-text';
import { type AppEvent, AppRefusal, startAppLink } from './app-link';
import type { AppTap } from './app-tap';
import type { Simulator } from './simulator';

const MIC_RATE = 16_000;
const LAUNCH_MS = 60_000;
const PAGE_MS = 10_000;

export interface IosAdapter extends VoiceAdapter {
  /** What a person should know about the run besides its grade: a card, a stall, how voice ended. */
  remarks(): string[];
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function createIosAdapter(stage: Stage, tap: AppTap, device: Simulator): Promise<IosAdapter> {
  const { log, clock, endpoint, relay } = stage;
  const mark = logMarks(log);
  const playerText = createPlayerText({ log, pieces: () => stage.readAloud, schedule: (run, ms) => void setTimeout(run, ms) });
  let last: PageState = {};
  let opened = false;
  /** What the app asked with a card, and nobody pressed: this user only speaks. */
  const cards: string[] = [];
  let stalled = 0;
  let voice = '';
  let gateOpened = 0;
  let playerFailed = '';
  /** Waits for the next reading of the page that begins from now on. */
  let waiting: (() => void)[] = [];

  const hear = (event: AppEvent): void => {
    const { at } = event;
    if (event.event === 'speech') {
      mark({ clipId: String(event.clip), edge: event.edge === 'start' ? 'start' : 'end', at });
    } else if (event.event === 'sound') {
      playerText.log({ channel: event.channel === 'player' ? 'player' : 'voice', playing: event.playing === true, at });
    } else if (event.event === 'card') {
      if (event.shown) {
        cards.push(String(event.asks));
      }
    } else if (event.event === 'stall') {
      stalled = Math.max(stalled, Number(event.ms));
    } else if (event.event === 'voiceState') {
      voice = String(event.state);
    } else if (event.event === 'playerFailed') {
      playerFailed = String(event.error);
    } else if (event.event === 'gate') {
      gateOpened += event.open ? 1 : 0;
    } else {
      tap.fromApp(event);
    }
  };
  const link = await startAppLink(hear);
  try {
    await device.launch(link.address);
    await link.connected(LAUNCH_MS);
  } catch (error) {
    await link.close();
    throw error;
  }

  stage.whenPageRead = async () => {
    if (!opened) {
      return;
    }
    // Nobody reads the page before the run has begun or after it is over, hence the limit.
    await Promise.race([new Promise<void>(resolve => waiting.push(resolve)), sleep(500)]);
    // The reader logs what it saw as soon as it gets it; let that happen first.
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const pcm = ({ samples, sampleRate }: Clip): string => Buffer.from(pcmBytes(resample(samples, sampleRate, MIC_RATE))).toString('base64');

  return {
    name: 'ios',
    async open(url) {
      await link.ask('open', { url, live: endpoint.baseUrl, agent: `${relay.origin}/v1` });
      opened = true;
    },
    visit: async url => void (await link.ask('visit', { url })),
    startVoice: async () => void (await link.ask('startVoice')),
    load: async clip => void (await link.ask('load', { clip: clip.id, pcm: pcm(clip) })),
    background: async sound => void (await link.ask('background', { pcm: pcm(sound) })),
    play: async clip => void (await link.ask('play', { clip }, 120_000)),
    async readPage(expression) {
      const wake = waiting;
      waiting = [];
      const deadline = clock.now() + PAGE_MS;
      for (;;) {
        try {
          last = (await link.ask('readPage', { expression }, PAGE_MS)) as PageState;
          break;
        } catch (error) {
          if (link.gone()) {
            throw new Error(`voice-bench: ${link.gone()}`, { cause: error });
          }
          // A page on its way, or not yet ready. If it stays that way, the app has left the task's site: then the facts
          // are the last ones known, somewhere else.
          if (clock.now() > deadline) {
            const path = error instanceof AppRefusal ? error.message.split(' ')[0] : '';
            last = { ...last, ...(path ? { path } : {}) };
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
      if (link.gone()) {
        throw new Error(`voice-bench: ${link.gone()}`);
      }
      tap.tick();
    },
    remarks: () => [
      ...[...new Set(cards)].map(asks => `the app showed a card and nobody pressed it: ${asks}`),
      ...(stalled ? [`the app's main thread stood still for up to ${stalled} ms`] : []),
      ...(playerFailed ? [`the read-aloud player failed: ${playerFailed}`] : []),
      ...(/^(?:failed|ended)/.test(voice) ? [`voice was over before the run was: ${voice}`] : []),
      ...(gateOpened === 0 ? ['the capture gate never opened, so the voice model heard nothing'] : [])
    ],
    async close() {
      endpoint.hangUp('the run is over');
      await link.close();
      await device.terminate();
    }
  };
}
