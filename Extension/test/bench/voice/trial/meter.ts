// Voice bench: the meter of a paid run. It adds up what the providers report, estimates what they have not reported yet,
// and says stop. A request to the backend model is not sent at all if its worst case would pass a limit; the voice is a
// running line, so there the meter keeps watching.
import type { RelayReply, ReplySource } from '../../harness/relay-server';
import type { EventLog } from '../core/events';
import type { FrameWatcher } from '../servers/live-endpoint';
import type { BackendPrices, TrialPrices, VoicePrices } from './prices';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
const MILLION = 1_000_000;

export interface VoiceTokens {
  readonly textIn: number;
  readonly audioIn: number;
  readonly imageIn: number;
  readonly textOut: number;
  readonly audioOut: number;
}

/** Reads a `usageMetadata`. What it leaves without a kind counts as sound, the dearest kind. */
export function voiceTokens(usage: unknown): VoiceTokens {
  const u = isObject(usage) ? usage : {};
  const byKind = (details: unknown): Record<string, number> => {
    const sums: Record<string, number> = {};
    for (const item of Array.isArray(details) ? details.filter(isObject) : []) {
      const kind = String(item.modality ?? '');
      sums[kind] = (sums[kind] ?? 0) + count(item.tokenCount);
    }
    return sums;
  };
  const split = (total: number, details: unknown) => {
    const { TEXT: text = 0, IMAGE = 0, VIDEO = 0 } = byKind(details);
    const image = IMAGE + VIDEO;
    return { text, image, audio: Math.max(0, total - text - image) };
  };
  const input = split(count(u.promptTokenCount), u.promptTokensDetails);
  const tools = split(count(u.toolUsePromptTokenCount), u.toolUsePromptTokensDetails);
  // Vertex says "candidates" for the same thing. A bill that is not read would let a trial pass its cap.
  const output = split(count(u.responseTokenCount) || count(u.candidatesTokenCount), u.responseTokensDetails ?? u.candidatesTokensDetails);
  return {
    textIn: input.text + tools.text,
    audioIn: input.audio + tools.audio,
    imageIn: input.image + tools.image,
    textOut: output.text,
    // Thoughts are reported on their own and are not part of the response count.
    audioOut: output.audio + output.image + count(u.thoughtsTokenCount)
  };
}

export const voiceUsd = (t: VoiceTokens, p: VoicePrices): number =>
  (t.textIn * p.textIn + t.audioIn * p.audioIn + t.imageIn * p.imageIn + t.textOut * p.textOut + t.audioOut * p.audioOut) / MILLION;

export function backendUsd(usage: NonNullable<RelayReply['usage']>, p: BackendPrices): number {
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const plain = Math.max(0, usage.input_tokens - read - written);
  return (plain * p.input + written * p.cacheWrite + read * p.cacheRead + usage.output_tokens * p.output) / MILLION;
}

/** The most a request can cost: every character counted high, nothing from the cache, the longest answer it allows. */
export function worstRequestUsd(request: unknown, p: BackendPrices): number {
  let images = 0;
  const text =
    JSON.stringify(request, (_name, value: unknown) => {
      if (isObject(value) && value.type === 'base64' && typeof value.data === 'string') {
        images += 1;
        return undefined;
      }
      return value;
    }) ?? '';
  const wide = text.match(/[^\x20-\x7e]/g)?.length ?? 0;
  const tokens = (text.length - wide) / 3 + wide * 1.5 + images * 5_000;
  const answer = count((request as Json | null)?.max_tokens) || 32_000;
  return (tokens * p.cacheWrite + answer * p.output) / MILLION;
}

/** Generous: Google's prices per minute and per token come out at 25 to 28 tokens a second. */
const TOKENS_PER_SECOND = 32;

const secondsIn = (audio: unknown): number => {
  if (!isObject(audio) || typeof audio.data !== 'string') {
    return 0;
  }
  const rate = Number(/rate=(\d+)/.exec(String(audio.mimeType ?? ''))?.[1] ?? 24_000);
  return (audio.data.length * 3) / 4 / 2 / rate;
};

export interface Spending {
  readonly usd: number;
  readonly voiceUsd: number;
  readonly backendUsd: number;
  /** Part of the sums above that no provider has confirmed. */
  readonly estimatedUsd: number;
  readonly voice: VoiceTokens;
  readonly backend: { readonly requests: number; readonly input: number; readonly cached: number; readonly output: number };
}

export interface MeterOptions {
  readonly prices: TrialPrices;
  readonly log: EventLog;
  /** Gemini's free tier: tokens are counted and cost nothing. */
  readonly freeVoice: boolean;
  /** What is left of the whole trial's money. */
  readonly capLeftUsd: number;
  /** What this one run may cost. */
  readonly runLimitUsd: number;
  /** Called once, when a limit is reached: close both connections. */
  readonly onStop: () => void;
}

export interface Meter extends FrameWatcher {
  /** Why the run has to end now, if it does. */
  stopped(): StopReason | undefined;
  spending(): Spending;
  /**
   * Sets the worst case of a request aside before it is sent. Undefined: do not send it. Call the result once the answer
   * is there, with its usage; `refused` costs nothing; without a usage the worst case is charged.
   */
  ask(request: unknown): ((usage: RelayReply['usage'] | 'refused') => void) | undefined;
  /** At the end: what was on the line and never reported is charged as estimated. */
  settle(): void;
}

export interface StopReason {
  readonly limit: 'cap' | 'run';
  readonly message: string;
}

export function createMeter(options: MeterOptions): Meter {
  const { prices, log, freeVoice, capLeftUsd, runLimitUsd, onStop } = options;
  let [voiceSum, backendSum, estimated] = [0, 0, 0];
  const voice = { textIn: 0, audioIn: 0, imageIn: 0, textOut: 0, audioOut: 0 };
  const backend = { requests: 0, input: 0, cached: 0, output: 0 };
  // Since the last report of the voice model:
  let [heardSeconds, spokenSeconds, lastTurnUsd] = [0, 0, 0];
  /** Requests on their way, at their worst. */
  let underway = 0;
  let reason: StopReason | undefined;

  const unreported = (): number =>
    freeVoice
      ? 0
      : (heardSeconds * TOKENS_PER_SECOND * prices.voice.audioIn + spokenSeconds * TOKENS_PER_SECOND * prices.voice.audioOut) / MILLION
        + (spokenSeconds > 0 ? lastTurnUsd : 0);

  const check = (): void => {
    const total = voiceSum + backendSum + unreported() + underway;
    if (reason || (total < capLeftUsd && total < runLimitUsd)) {
      return;
    }
    reason =
      total >= capLeftUsd
        ? { limit: 'cap', message: 'the spending cap is reached' }
        : { limit: 'run', message: `this run would cost more than $${runLimitUsd.toFixed(2)}` };
    onStop();
  };
  const spend = (service: 'voice' | 'backend', usd: number, detail: string): void => {
    if (service === 'voice') {
      voiceSum += usd;
    } else {
      backendSum += usd;
    }
    log.emit('spent', { service, usd, detail });
  };

  return {
    fromProduct(frame) {
      const input = isObject(frame) && isObject(frame.realtimeInput) ? frame.realtimeInput : {};
      heardSeconds += secondsIn(input.audio);
      check();
    },
    fromModel(frame) {
      if (!isObject(frame)) {
        return;
      }
      const content = isObject(frame.serverContent) ? frame.serverContent : {};
      const parts = isObject(content.modelTurn) && Array.isArray(content.modelTurn.parts) ? content.modelTurn.parts : [];
      for (const part of parts) {
        spokenSeconds += secondsIn(isObject(part) ? part.inlineData : undefined);
      }
      if (isObject(frame.usageMetadata)) {
        const tokens = voiceTokens(frame.usageMetadata);
        for (const kind of ['textIn', 'audioIn', 'imageIn', 'textOut', 'audioOut'] as const) {
          voice[kind] += tokens[kind];
        }
        const usd = freeVoice ? 0 : voiceUsd(tokens, prices.voice);
        lastTurnUsd = freeVoice ? 0 : voiceUsd({ ...tokens, textOut: 0, audioOut: 0 }, prices.voice);
        [heardSeconds, spokenSeconds] = [0, 0];
        const cached = count(frame.usageMetadata.cachedContentTokenCount);
        spend(
          'voice',
          usd,
          `in ${tokens.textIn} text, ${tokens.audioIn} sound${cached > 0 ? `, of it cached ${cached}` : ''}; out ${tokens.textOut} text, ${tokens.audioOut} sound`
        );
      }
      check();
    },
    stopped() {
      check();
      return reason;
    },
    ask(request) {
      const worst = worstRequestUsd(request, prices.backend);
      underway += worst;
      check();
      if (reason) {
        underway -= worst;
        return undefined;
      }
      return usage => {
        underway -= worst;
        if (usage === 'refused') {
          return;
        }
        backend.requests += 1;
        if (usage) {
          const cached = usage.cache_read_input_tokens ?? 0;
          backend.input += usage.input_tokens;
          backend.cached += cached;
          backend.output += usage.output_tokens;
          spend(
            'backend',
            backendUsd(usage, prices.backend),
            `in ${usage.input_tokens}, of it cached ${cached}; out ${usage.output_tokens}`
          );
        } else {
          estimated += worst;
          spend('backend', worst, 'broken off, charged as its worst case');
        }
        check();
      };
    },
    settle() {
      const usd = unreported();
      if (usd > 0) {
        estimated += usd;
        spend('voice', usd, 'not reported by the provider, estimated');
        [heardSeconds, spokenSeconds] = [0, 0];
      }
    },
    spending: () => ({
      usd: voiceSum + backendSum,
      voiceUsd: voiceSum,
      backendUsd: backendSum,
      estimatedUsd: estimated,
      voice: { ...voice },
      backend: { ...backend }
    })
  };
}

export interface MeteredSource extends ReplySource {
  /** Resolves when no request is under way any more. */
  settled(): Promise<void>;
}

/** The backend model with the meter in front of it. `onHopeless`: the key or the account does not work at all. */
export function meteredSource(inner: ReplySource, meter: Meter, onHopeless: (message: string) => void): MeteredSource {
  const open = new Set<Promise<RelayReply>>();
  const ask = async (n: number, request: unknown, dir: string, signal?: AbortSignal): Promise<RelayReply> => {
    const answered = meter.ask(request);
    if (!answered) {
      return { error: { status: 400, type: 'invalid_request_error', message: 'voice bench: the spending limit is reached' } };
    }
    let reply: RelayReply;
    try {
      reply = await inner.next(n, request, dir, signal);
    } catch (error) {
      // No answer: a broken line, or broken off by the bench itself. Either way nobody knows what was charged.
      answered(undefined);
      return {
        error: { status: 529, type: 'overloaded_error', message: `no answer: ${error instanceof Error ? error.message : String(error)}` }
      };
    }
    if (!reply.error) {
      answered(reply.usage);
      return reply;
    }
    answered('refused');
    const { status, message } = reply.error;
    if ([401, 403, 404].includes(status) || /credit balance|billing/i.test(message)) {
      onHopeless(`${status}: ${message}`);
    }
    // The gate knows 429 and 529 as "try again later". The provider's other troubles are the same to the bench.
    return status >= 500 ? { error: { ...reply.error, status: 529, message: `${status}: ${message}` } } : reply;
  };
  return {
    next(n, request, dir, signal) {
      const answer = ask(n, request, dir, signal);
      open.add(answer);
      void answer.finally(() => open.delete(answer));
      return answer;
    },
    async settled() {
      await Promise.all(open);
    }
  };
}
