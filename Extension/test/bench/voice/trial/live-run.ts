// Voice bench: one paid run: the real voice model and the real backend model behind the meter. The keys stay in this
// process: the product gets the addresses of this machine and made-up keys.
import { liveSource } from '../../model-sources';
import type { VoiceAdapter } from '../core/adapter';
import { realClock } from '../core/clock';
import { ofType } from '../core/events';
import type { NoiseRecording } from '../core/noise';
import { googleUpstream } from '../servers/google-upstream';
import { playOnStage, saveSound, type Stage, startStage } from '../servers/stage';
import type { RunClips } from './clips';
import type { Attempt } from './loop';
import { createMeter, type Meter, type MeteredSource, meteredSource } from './meter';
import type { PlannedRun } from './plan';
import type { TrialPrices } from './prices';

/** Real models think, look and think again. */
const SETTLE_MS = 12_000;
const TIME_FACTOR = 2;
const DEFAULT_LIMIT_MS = 120_000;
/** A request that the product has left is still answered and charged. Wait a little to learn what it cost. */
const LAST_ANSWER_MS = 30_000;

export interface Keys {
  readonly gemini: string;
  readonly anthropic: string;
}

export interface PaidRunOptions {
  readonly run: PlannedRun;
  readonly clips: RunClips;
  /** For a noisy variant: a real recording in place of the made noise. */
  readonly noise?: NoiseRecording;
  readonly keys: Keys;
  readonly prices: TrialPrices;
  readonly freeVoice: boolean;
  readonly capLeftUsd: number;
  readonly runLimitUsd: number;
  readonly makeAdapter: (stage: Stage) => Promise<VoiceAdapter & { remarks?(): Promise<string[]> }>;
  /** Where the sound of the run goes; the log itself is the caller's. */
  readonly logPath: string;
  /** For tests: stand-ins on this machine. */
  readonly addresses?: { readonly google: string; readonly anthropic: string };
  readonly settleMs?: number;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function playPaid(options: PaidRunOptions): Promise<Attempt> {
  const { run, clips, keys, prices, freeVoice, capLeftUsd, runLimitUsd, addresses } = options;
  const { task, variant } = run;
  const requests = new AbortController();
  let hopeless: string | undefined;
  let stage: Stage | undefined;
  let meter: Meter | undefined;
  let source: MeteredSource | undefined;
  const hangUp = (reason: string): void => {
    requests.abort();
    stage?.endpoint.hangUp(reason);
  };
  const giveUp = (message: string): void => {
    hopeless ??= message;
    hangUp('the provider turned the key down');
  };

  const outcome = async (): Promise<Omit<Attempt, 'spending' | 'events'>> => {
    const watcher = { fromModel: (frame: unknown) => meter?.fromModel(frame), fromProduct: (frame: unknown) => meter?.fromProduct(frame) };
    stage = await startStage({
      task,
      variant: { ...variant, limitMs: (variant.limitMs ?? DEFAULT_LIMIT_MS) * TIME_FACTOR },
      clock: realClock,
      watchers: [watcher],
      onHopeless: giveUp,
      voice: () => () => {
        stage?.log.emit('voice_model', { model: prices.voiceModel });
        return googleUpstream({ apiKey: keys.gemini, model: prices.voiceModel, ...(addresses ? { address: addresses.google } : {}) });
      },
      backend: ({ log }) => {
        meter = createMeter({ prices, log, freeVoice, capLeftUsd, runLimitUsd, onStop: () => hangUp('the spending limit is reached') });
        const live = liveSource({
          apiKey: keys.anthropic,
          model: prices.backendModel,
          signal: requests.signal,
          ...(addresses ? { baseUrl: addresses.anthropic } : {})
        });
        source = meteredSource(live, meter, giveUp);
        return source;
      }
    });
    const adapter = await options.makeAdapter(stage);
    try {
      const { grade } = await playOnStage(stage, adapter, {
        clip: id => {
          const clip = clips.clips.get(id);
          if (!clip) {
            throw new Error(`clip ${id} is missing`);
          }
          return clip;
        },
        ...(options.noise ? { noise: options.noise } : {}),
        settleMs: options.settleMs ?? SETTLE_MS,
        abort: () => hopeless ?? meter?.stopped()?.message
      });
      ended = stage.log.events.length;
      saveSound(stage, options.logPath);
      const remarks = [...stage.toolErrors.map(error => `page tool: ${error}`), ...((await adapter.remarks?.()) ?? [])];
      return { grade, remarks };
    } finally {
      await adapter.close();
    }
  };

  let ended: number | undefined;
  let result: Omit<Attempt, 'spending' | 'events'>;
  try {
    result = await outcome();
  } catch (error) {
    result = { error: messageOf(error), remarks: [] };
  }
  const late = setTimeout(() => requests.abort(), LAST_ANSWER_MS);
  await source?.settled();
  clearTimeout(late);
  meter?.settle();
  await stage?.close();

  const all = stage?.log.events ?? [];
  // What came after the end (the sound stopping, the last bill) is not part of the run.
  const events = all.slice(0, ended);
  const refused = ofType(events, 'rate_limited')[0];
  const stopped = meter?.stopped();
  const { remarks } = result;
  const base = {
    events,
    remarks,
    spending: meter?.spending() ?? {
      usd: 0,
      voiceUsd: 0,
      backendUsd: 0,
      estimatedUsd: 0,
      voice: { textIn: 0, audioIn: 0, imageIn: 0, textOut: 0, audioOut: 0 },
      backend: { requests: 0, input: 0, cached: 0, output: 0 }
    }
  };
  if (hopeless) {
    return { ...base, hopeless };
  }
  // Closing the lines at a limit looks like trouble to everything behind it, so the limit is asked first.
  if (stopped) {
    return { ...base, stopped };
  }
  if (refused) {
    return { ...base, refused: `${refused.data.service === 'voice' ? prices.voiceModel : prices.backendModel}: ${refused.data.message}` };
  }
  return { ...base, ...result };
}
