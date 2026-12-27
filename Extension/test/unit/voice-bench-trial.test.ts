// Voice bench: the paid trial without paying: the plan, the arguments, the clips, the meter, the course of a trial, and one
// whole "paid" run against stand-ins for both providers on this machine.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GEMINI_LIVE_MODEL } from '../../src/shared/voice/live-protocol';
import type { VoiceAdapter } from '../bench/voice/core/adapter';
import { encodeWav, toneClip } from '../bench/voice/core/audio';
import { createEventLog, ofType, toJsonl } from '../bench/voice/core/events';
import type { NoiseRecording } from '../bench/voice/core/noise';
import type { Task, Variant } from '../bench/voice/core/task';
import { toneWords } from '../bench/voice/core/words';
import type { Stage } from '../bench/voice/servers/stage';
import { acceptSocket, type ServerSocket } from '../bench/voice/servers/ws-server';
import { TASKS } from '../bench/voice/tasks';
import { toy } from '../bench/voice/tasks/toy';
import { parseTrialArgs, type TrialOptions, withoutKeys } from '../bench/voice/trial/args';
import { loadClips } from '../bench/voice/trial/clips';
import { takeKeys } from '../bench/voice/trial/keys';
import { playPaid } from '../bench/voice/trial/live-run';
import { type Attempt, freshTrial, runTrial, type RunRecord, type TrialState } from '../bench/voice/trial/loop';
import { backendUsd, createMeter, meteredSource, type Spending, voiceTokens, voiceUsd, worstRequestUsd } from '../bench/voice/trial/meter';
import { askedAgain, loadNoise, otherNoise, readPair } from '../bench/voice/trial/noise';
import { kindsMissing, pickRuns, type PlannedRun, planTrial, withoutTwin } from '../bench/voice/trial/plan';
import { otherVoiceModel, pricesFor, VOICE_MODEL, WORST_RUN_USD } from '../bench/voice/trial/prices';
import { renderPlan, renderReport } from '../bench/voice/trial/report';

const PRICES = pricesFor(VOICE_MODEL, 'claude-sonnet-5-5');
const GEMINI_KEY = 'FAKE-gemini-key-0123456789';
const ANTHROPIC_KEY = 'FAKE-anthropic-key-0123456789';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wk-voice-trial-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const [toyVariant] = toy.variants as [Variant];
const toyRun = (id = 'plain'): PlannedRun => ({ id: `toy/${id}`, task: toy, variant: { ...toyVariant, id } });
/** The toy variant `id` in noise, whose quiet twin is `quiet`. */
const noisyRun = (id = 'plain-noisy', quiet = 'plain'): PlannedRun => ({
  id: `toy/${id}`,
  task: toy,
  variant: { ...toyVariant, id, noise: { sound: 'road', snrDb: 10, seed: 1, quiet } }
});
const options: TrialOptions = { capUsd: 10, dryRun: false, only: [], freeVoice: false, resume: false };

/** Noise with pauses: no tones in it, and not silent. */
function speechLike(ms = 900): Int16Array {
  let seed = 7;
  return Int16Array.from({ length: 16 * ms }, () => {
    seed = (seed * 48_271) % 2_147_483_647;
    return (seed % 6_000) - 3_000;
  });
}
function writeClip(root: string, name: string, wav: Uint8Array, words?: unknown): void {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, wav);
  if (words) {
    writeFileSync(path.replace(/\.wav$/, '.words.json'), JSON.stringify(words));
  }
}

describe('voice trial: plan', () => {
  it('plays 24 runs: every task once, every kind of interruption, the same plan every time', () => {
    const plan = planTrial(TASKS);
    const available = TASKS.reduce((sum, task) => sum + task.variants.length, 0);
    expect(plan).toHaveLength(Math.min(24, available));
    expect(new Set(plan.map(run => run.id)).size).toBe(plan.length);
    expect(plan.slice(0, TASKS.length).map(run => run.id)).toEqual(TASKS.map(task => `${task.id}/${task.variants[0]?.id}`));
    expect(kindsMissing(TASKS, plan)).toEqual([]);
    expect(planTrial(TASKS).map(run => run.id)).toEqual(plan.map(run => run.id));
  });

  it('works with fewer variants than asked for, and reaches a rare kind first', () => {
    const variant = (id: string, kind: Variant['kind']): Variant => ({ ...toyVariant, id, kind });
    const small: Task = { ...toy, variants: [variant('a', 'plain'), variant('b', 'plain'), variant('c', 'stop')] };
    expect(planTrial([small]).map(run => run.id)).toEqual(['toy/a', 'toy/c', 'toy/b']);
    expect(planTrial([small], 2).map(run => run.id)).toEqual(['toy/a', 'toy/c']);
  });

  it('plays every noisy variant right after its quiet twin, and takes no other noisy one to fill up', () => {
    const plan = planTrial(TASKS).map(run => run.id);
    const noisy = TASKS.flatMap(task => task.variants.flatMap(variant => (variant.noise ? [{ task, variant, noise: variant.noise }] : [])));
    expect(noisy.length).toBeGreaterThan(0);
    for (const { task, variant, noise } of noisy) {
      expect(plan).toContain(`${task.id}/${variant.id}`);
      expect(plan).toContain(`${task.id}/${noise.quiet}`);
      expect(plan.indexOf(`${task.id}/${noise.quiet}`)).toBeLessThan(plan.indexOf(`${task.id}/${variant.id}`));
    }
    const quiet = (id: string): Variant => ({ ...toyVariant, id });
    const small: Task = { ...toy, variants: [quiet('a'), quiet('b'), quiet('c'), noisyRun('c-noisy', 'c').variant] };
    expect(planTrial([small], 2).map(run => run.id)).toEqual(['toy/a', 'toy/c', 'toy/c-noisy']);
    expect(planTrial([small]).map(run => run.id)).toEqual(['toy/a', 'toy/c', 'toy/c-noisy', 'toy/b']);
  });

  it('says when a noisy run was picked without its quiet twin, and adds nothing by itself', () => {
    const plan = pickRuns(TASKS, ['eyes-free-tea/browse-noisy']);
    expect(plan.map(run => run.id)).toEqual(['eyes-free-tea/browse-noisy']);
    expect(withoutTwin(plan)).toEqual(plan);
    expect(withoutTwin(plan, ['eyes-free-tea/browse'])).toEqual([]);
    expect(withoutTwin(planTrial(TASKS))).toEqual([]);
    const facts = { options, prices: PRICES, worstRunUsd: WORST_RUN_USD, tasks: TASKS, clipProblems: [] };
    expect(renderPlan(plan, facts)).toContain('For both: --only eyes-free-tea/browse,eyes-free-tea/browse-noisy');
    expect(renderPlan(planTrial(TASKS), facts)).not.toContain('nothing to be compared with');
  });

  it('takes single runs by name and refuses names that do not exist', () => {
    expect(pickRuns(TASKS, ['milk-tea/stop']).map(run => run.id)).toEqual(['milk-tea/stop']);
    expect(pickRuns(TASKS, ['milk-tea']).length).toBeGreaterThan(1);
    expect(() => pickRuns(TASKS, ['milk-coffee'])).toThrow('no such task or variant: milk-coffee');
  });
});

describe('voice trial: arguments and keys', () => {
  it('needs a cap and reads the rest', () => {
    expect(parseTrialArgs(['--dry-run'])).toMatchObject({ error: expect.stringContaining('--cap is missing') });
    expect(parseTrialArgs(['--cap', 'lots'])).toHaveProperty('error');
    expect(parseTrialArgs(['--cap', '-3'])).toHaveProperty('error');
    expect(parseTrialArgs(['--cap', '3', '--fast'])).toHaveProperty('error');
    expect(parseTrialArgs(['--', '--cap', '7.5', '--resume', '--free-voice', '--only', 'milk-tea,toy/plain'])).toEqual({
      capUsd: 7.5,
      dryRun: false,
      only: ['milk-tea', 'toy/plain'],
      freeVoice: true,
      resume: true
    });
    expect(parseTrialArgs(['--cap=2', '--resume=trial-1', '--clips', '/tmp/clips', '--noise', '/tmp/street.wav'])).toMatchObject({
      resume: 'trial-1',
      clips: '/tmp/clips',
      noise: '/tmp/street.wav'
    });
    expect(parseTrialArgs(['--cap=2', '--voice-model', 'gemini-live-1'])).toMatchObject({ voiceModel: 'gemini-live-1' });
    expect(parseTrialArgs(['--cap=2', '--voice-model=gemini-live-1'])).toMatchObject({ voiceModel: 'gemini-live-1' });
    expect(parseTrialArgs(['--cap=2', '--voice-model'])).toMatchObject({ error: expect.stringContaining('--voice-model needs a name') });
    expect(parseTrialArgs(['--cap=2', '--noise'])).toMatchObject({ error: expect.stringContaining('--noise needs a WAV file') });
  });

  it.each([
    [`--gemini-key=${GEMINI_KEY}`],
    ['--api-key', 'x'],
    ['AIzaSyA-1234567890'],
    ['sk-ant-api03-abc'],
    ['0123456789abcdef0123456789abcdef']
  ])('refuses to start with something like a key in the arguments, and does not repeat it (%#)', (...args) => {
    const answer = parseTrialArgs(['--cap', '5', ...args]);
    expect(answer).toMatchObject({ error: expect.stringContaining('looks like an API key') });
    expect(JSON.stringify(answer)).not.toContain(args.at(-1)?.split('=').at(-1));
  });

  it('takes the keys out of the environment, so that no browser inherits them', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/bin',
      GEMINI_API_KEY: GEMINI_KEY,
      ANTHROPIC_API_KEY: ` ${ANTHROPIC_KEY}\n`,
      OP_SERVICE_ACCOUNT_TOKEN: 'ops_12345678'
    };
    expect(withoutKeys(env)).toEqual({ PATH: '/bin' });
    const { keys, scrub } = takeKeys(env);
    expect(keys).toEqual({ gemini: GEMINI_KEY, anthropic: ANTHROPIC_KEY });
    expect(env).toEqual({ PATH: '/bin' });
    expect(scrub(`a ${GEMINI_KEY} b ${ANTHROPIC_KEY} c ops_12345678`)).toBe('a [secret removed] b [secret removed] c [secret removed]');
    expect(takeKeys({ GEMINI_API_KEY: GEMINI_KEY }).keys).toBeUndefined();
  });

  it('refuses a model without a price', () => {
    expect(() => pricesFor('gemini-new', 'claude-sonnet-5-5')).toThrow('no price is known for gemini-new');
    expect(() => pricesFor(VOICE_MODEL, 'claude-new')).toThrow('no price is known for claude-new');
    expect(() => pricesFor(VOICE_MODEL, 'toString')).toThrow('no price');
  });

  it('knows Live 1, and does not go on with another voice model than the trial began with', () => {
    expect(VOICE_MODEL).toBe(GEMINI_LIVE_MODEL); // without --voice-model, what users get
    expect(pricesFor('gemini-live-1', 'claude-sonnet-5-5')).toMatchObject({
      voiceModel: 'gemini-live-1',
      voice: { audioIn: 3, audioOut: 12 }
    });
    expect(otherVoiceModel(undefined, 'gemini-live-1')).toBeUndefined();
    expect(otherVoiceModel('gemini-live-1', 'gemini-live-1')).toBeUndefined();
    expect(otherVoiceModel('gemini-live-1', VOICE_MODEL)).toMatch(/began with .*gemini-live-1.*Resume with --voice-model gemini-live-1/);
  });
});

describe('voice trial: clips', () => {
  it('names every clip that is missing, silent or made of tones', () => {
    const root = tempDir();
    const tones = toneClip('thanks', 'ABA', 16_000);
    writeClip(root, 'toy/one/thanks.wav', encodeWav(tones.samples, 16_000));
    writeClip(root, 'toy/two/ask.wav', encodeWav(new Int16Array(16_000), 16_000));
    writeClip(root, 'toy/two/thanks.wav', encodeWav(tones.samples, 16_000), toneWords(tones));
    expect(loadClips([toyRun('one'), toyRun('two')], root).problems).toEqual([
      'toy/one/ask.wav is missing: "Turn on the switch."',
      'toy/one/thanks.wav cannot be used: it is a placeholder made of tones, not speech',
      'toy/two/ask.wav cannot be used: it is silent',
      'toy/two/thanks.wav cannot be used: it is a placeholder made of tones, not speech'
    ]);
  });

  it('loads speech, with the times of its words where there are any', () => {
    const root = tempDir();
    const words = {
      schema: 'voice-bench-words/1',
      clip: 'ask',
      language: 'en',
      text: 'On.',
      source: 'aligner',
      words: [{ text: 'On', start: 100, end: 400 }]
    };
    writeClip(root, 'toy/plain/ask.wav', encodeWav(speechLike(), 16_000), words);
    writeClip(root, 'toy/plain/thanks.wav', encodeWav(speechLike(), 16_000));
    const { problems, runs } = loadClips([toyRun()], root);
    expect(problems).toEqual([]);
    expect([...(runs.get('toy/plain')?.clips.keys() ?? [])]).toEqual(['ask', 'thanks']);
    expect(runs.get('toy/plain')?.words).toEqual([words]);
  });
});

describe('voice trial: noise', () => {
  it('gives a noisy run the clean recordings of its quiet twin, and names a missing file once', () => {
    const root = tempDir();
    const pair = [toyRun(), noisyRun()];
    expect(loadClips(pair, root).problems).toEqual([
      'toy/plain/ask.wav is missing: "Turn on the switch."',
      expect.stringMatching(/^toy\/plain\/thanks\.wav is missing/)
    ]);
    const words = { schema: 'voice-bench-words/1', clip: 'ask', language: 'en', text: 'On.', source: 'aligner' };
    writeClip(root, 'toy/plain/ask.wav', encodeWav(speechLike(), 16_000), { ...words, words: [{ text: 'On', start: 100, end: 400 }] });
    writeClip(root, 'toy/plain/thanks.wav', encodeWav(speechLike(), 16_000));
    const { problems, runs } = loadClips(pair, root);
    expect(problems).toEqual([]);
    expect(runs.get('toy/plain-noisy')).toEqual(runs.get('toy/plain'));
    expect(runs.get('toy/plain-noisy')?.words).toHaveLength(1);
    writeClip(root, 'toy/plain/thanks.wav', encodeWav(speechLike(), 24_000));
    expect(loadClips(pair, root).problems).toEqual([expect.stringContaining('different sample rates')]);
  });

  it('reads a real recording, and refuses one that is missing, short or silent', () => {
    const root = tempDir();
    const file = (name: string, samples: Int16Array): string => {
      writeClip(root, name, encodeWav(samples, 16_000));
      return join(root, name);
    };
    const street = loadNoise(file('street.wav', speechLike(1_000)));
    expect(street).toMatchObject({ name: 'street.wav', sampleRate: 16_000, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(street.samples).toHaveLength(16_000);
    expect(() => loadNoise(join(root, 'gone.wav'))).toThrow('gone.wav cannot be used: there is no such file');
    expect(() => loadNoise(file('short.wav', speechLike(900)))).toThrow('900 ms long');
    expect(() => loadNoise(file('silent.wav', new Int16Array(32_000)))).toThrow('silent');
    writeFileSync(join(root, 'song.wav'), 'ID3');
    expect(() => loadNoise(join(root, 'song.wav'))).toThrow('not a WAV file');
  });

  it('does not go on with another noise than the trial began with', () => {
    const [street, cafe] = [
      { name: 'street.wav', sha256: 'a'.repeat(64) },
      { name: 'cafe.wav', sha256: 'b'.repeat(64) }
    ];
    expect(freshTrial('now', VOICE_MODEL, street).noise).toEqual(street);
    expect(otherNoise(undefined, undefined)).toBeUndefined();
    expect(otherNoise(street, { ...street, name: 'renamed.wav' })).toBeUndefined();
    expect(otherNoise(street, cafe)).toContain('began with street.wav (sha256 aaaaaaaaaaaa) and would go on with cafe.wav');
    expect(otherNoise(street, undefined)).toContain('Resume with --noise');
    expect(otherNoise(undefined, cafe)).toContain('Resume without --noise');
  });

  it('counts the sentences the voice asked to hear again, not the words it used for it', () => {
    const log = createEventLog('run', () => 0);
    const said = (text: string, at: number): void => log.emit('voice_said', { text, about: 'unknown' }, { at });
    said('Sorry?', 5);
    log.emit('speech_end', { clipId: 'ask' }, { at: 10 });
    said("Sorry, I didn't catch that.", 20);
    said('Could you say it again?', 30);
    log.emit('speech_end', { clipId: 'ask#2' }, { at: 40 });
    said('On my way.', 50);
    log.emit('speech_end', { clipId: 'pick' }, { at: 60 });
    said('Did you say Thursday?', 70);
    expect(askedAgain(log.events)).toBe(2);
  });

  type Outcome = RunRecord['outcome'];
  const ran = (outcome: Outcome, more: Partial<RunRecord> = {}) => ({ outcome, finished: true, ...more });
  it.each<[Outcome, Outcome, string, RegExp]>([
    ['pass', 'pass', 'holds', /holds at this noise level/],
    ['pass', 'fail', 'the noise', /the noise: the recording is too hard, or the hearing too weak/],
    ['fail', 'fail', 'the harness', /the harness or the model, not the noise/],
    ['fail', 'pass', 'chance', /chance.*play both more often/],
    ['invalid', 'pass', 'nothing', /cannot tell: the quiet run is invalid/],
    ['fail', 'invalid', 'nothing', /cannot tell: the noisy run is invalid/]
  ])('reads quiet %s and noisy %s as: %s', (quiet, noisy, pointsTo, text) => {
    expect(readPair(ran(quiet), ran(noisy))).toEqual({ pointsTo, text: expect.stringMatching(text) });
  });

  it('cannot tell without both runs, and says when only the noisy one broke at hearing', () => {
    expect(readPair(undefined, ran('fail')).text).toContain('the quiet run is missing or not finished');
    expect(readPair(ran('pass'), ran('invalid', { finished: false })).text).toContain('the noisy run is missing or not finished');
    expect(readPair(ran('fail', { segment: 'do' }), ran('fail', { segment: 'hear' })).text).toContain('look at the noise again');
    expect(readPair(ran('fail', { segment: 'hear' }), ran('fail', { segment: 'hear' })).text).not.toContain('look at the noise again');
  });
});

describe('voice trial: meter', () => {
  // A public sample of a real report: 25 of the 522 prompt tokens have no kind.
  const REPORT = {
    promptTokenCount: 522,
    responseTokenCount: 42,
    promptTokensDetails: [
      { modality: 'TEXT', tokenCount: 332 },
      { modality: 'AUDIO', tokenCount: 165 }
    ],
    responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 42 }],
    thoughtsTokenCount: 136
  };
  const meterWith = (limits: { capLeftUsd?: number; runLimitUsd?: number; freeVoice?: boolean } = {}) => {
    const log = createEventLog('run', () => 0);
    const onStop = vi.fn();
    const meter = createMeter({ prices: PRICES, log, freeVoice: false, capLeftUsd: 10, runLimitUsd: 1, onStop, ...limits });
    return { log, onStop, meter };
  };

  it('prices what is reported, and what has no kind at the dearest one', () => {
    const tokens = voiceTokens(REPORT);
    expect(tokens).toEqual({ textIn: 332, audioIn: 190, imageIn: 0, textOut: 0, audioOut: 178 });
    expect(voiceUsd(tokens, PRICES.voice)).toBeCloseTo((332 * 0.75 + 190 * 3 + 178 * 12) / 1e6, 12);
    // The same answer in the words of the other endpoint. Nothing read would mean nothing charged.
    expect(voiceTokens({ candidatesTokenCount: 50, candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 20 }] })).toMatchObject({
      textOut: 20,
      audioOut: 30
    });
    expect(voiceTokens('nonsense')).toEqual({ textIn: 0, audioIn: 0, imageIn: 0, textOut: 0, audioOut: 0 });
    const usage = { input_tokens: 10_000, cache_read_input_tokens: 7_000, cache_creation_input_tokens: 2_000, output_tokens: 100 };
    expect(backendUsd(usage, PRICES.backend)).toBeCloseTo((1_000 * 2 + 2_000 * 2.5 + 7_000 * 0.1 + 100 * 10) / 1e6, 12);
  });

  it('writes down what came from the cache, and still counts it in full', () => {
    const { meter, log } = meterWith();
    meter.fromModel({ usageMetadata: { promptTokenCount: 1_000, cachedContentTokenCount: 800 } });
    expect(ofType(log.events, 'spent')[0]?.data.detail).toContain('1000 sound, of it cached 800');
    expect(meter.spending().usd).toBeCloseTo((1_000 * 3) / 1e6, 12);
  });

  it('adds up every report, logs it, and stops at the cap', () => {
    const { meter, log, onStop } = meterWith({ capLeftUsd: 0.01 });
    meter.fromModel({ usageMetadata: REPORT });
    expect(meter.stopped()).toBeUndefined();
    meter.fromModel({ usageMetadata: { ...REPORT, promptTokenCount: 5_000 } });
    expect(meter.stopped()).toMatchObject({ limit: 'cap' });
    meter.fromModel({ usageMetadata: REPORT });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(ofType(log.events, 'spent').reduce((sum, e) => sum + e.data.usd, 0)).toBeCloseTo(meter.spending().usd, 12);
  });

  it('counts sound that nobody has reported yet, and charges it as an estimate at the end', () => {
    const { meter } = meterWith({ runLimitUsd: 0.01 });
    const second = { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(48_000).toString('base64') };
    const speak = { serverContent: { modelTurn: { parts: [{ inlineData: second }] } } };
    for (let i = 0; i < 20; i += 1) {
      meter.fromModel(speak);
    }
    expect(meter.spending().usd).toBe(0);
    expect(meter.stopped()).toBeUndefined();
    for (let i = 0; i < 10; i += 1) {
      meter.fromModel(speak);
    }
    expect(meter.stopped()).toMatchObject({ limit: 'run' });
    meter.settle();
    expect(meter.spending().usd).toBeCloseTo((30 * 32 * 12) / 1e6, 10);
    expect(meter.spending().estimatedUsd).toBe(meter.spending().usd);
  });

  it('counts a free voice without charging for it', () => {
    const { meter } = meterWith({ freeVoice: true });
    meter.fromModel({ usageMetadata: REPORT });
    expect(meter.spending()).toMatchObject({ usd: 0, voice: { textIn: 332, audioIn: 190 } });
  });

  it('does not send a request whose worst case does not fit, whatever else is under way', async () => {
    const request = { max_tokens: 32_000, messages: [{ role: 'user', content: '请'.repeat(1_000) }] };
    const worst = worstRequestUsd(request, PRICES.backend);
    expect(worst).toBeGreaterThan(0.32);
    const { meter } = meterWith({ runLimitUsd: worst * 1.5 });
    const next = vi.fn(() => new Promise<never>(() => undefined));
    const source = meteredSource({ next }, meter, () => undefined);
    void source.next(1, request, '');
    expect(await source.next(2, request, '')).toMatchObject({ error: { status: 400 } });
    expect(next).toHaveBeenCalledTimes(1);
    expect(meter.stopped()).toMatchObject({ limit: 'run' });
  });

  it('does not take a picture for text, and tells apart what may work later from what never will', async () => {
    const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(3_000_000) } };
    expect(worstRequestUsd({ max_tokens: 1, messages: [picture] }, PRICES.backend)).toBeLessThan(0.02);

    const { meter } = meterWith();
    const hopeless: string[] = [];
    const answers = [
      { error: { status: 500, type: 'api_error', message: 'oops' } },
      { error: { status: 401, type: 'authentication_error', message: 'invalid x-api-key' } }
    ];
    const next = async () => answers.shift() ?? Promise.reject(new Error('fetch failed'));
    const source = meteredSource({ next }, meter, message => hopeless.push(message));
    expect(await source.next(1, {}, '')).toMatchObject({ error: { status: 529 } });
    expect(meter.spending().usd).toBe(0);
    await source.next(2, {}, '');
    expect(hopeless).toEqual(['401: invalid x-api-key']);
    expect(await source.next(3, { max_tokens: 100 }, '')).toMatchObject({ error: { status: 529, message: 'no answer: fetch failed' } });
    expect(meter.spending().estimatedUsd).toBeGreaterThan(0); // nobody knows what was charged
    await source.settled();
  });
});

describe('voice trial: the course of a trial', () => {
  const plan = ['a', 'b', 'c'].map(toyRun);
  const cost = (usd: number): Spending => ({
    usd,
    voiceUsd: 0,
    backendUsd: usd,
    estimatedUsd: 0,
    voice: { textIn: 0, audioIn: 0, imageIn: 0, textOut: 0, audioOut: 0 },
    backend: { requests: 1, input: 0, cached: 0, output: 0 }
  });
  const attempt = (usd: number, how: Partial<Attempt>): Attempt => ({ spending: cost(usd), events: [], remarks: [], ...how });
  const passes = (usd = 0.2): Attempt => attempt(usd, { grade: { task: 'toy', outcome: 'pass', reasons: [] } });
  const refused = (usd = 0.1): Attempt => attempt(usd, { refused: 'closed (1011): quota' });

  function trial(attempts: Attempt[], capUsd = 10, before: TrialState = freshTrial('now', VOICE_MODEL)) {
    const played: string[] = [];
    const waits: number[] = [];
    const said: string[] = [];
    const saved: TrialState[] = [];
    const running = runTrial(plan, { capUsd, worstRunUsd: 1 }, before, {
      play: async run => {
        played.push(run.id);
        return attempts.shift() ?? passes();
      },
      sleep: async ms => void waits.push(ms),
      save: state => void saved.push(state),
      say: line => void said.push(line)
    });
    return { running, played, waits, said, saved };
  }

  it('plays every run once and adds up what it cost', async () => {
    const { running, played, saved } = trial([
      passes(0.25),
      attempt(0.5, { grade: { task: 'toy', outcome: 'fail', segment: 'do', reasons: ['no'] } })
    ]);
    const state = await running;
    expect(played).toEqual(['toy/a', 'toy/b', 'toy/c']);
    expect(state).toMatchObject({ spentUsd: 0.95, reservedUsd: 0 });
    expect(state.runs.map(run => [run.id, run.outcome, run.segment, run.finished])).toEqual([
      ['toy/a', 'pass', undefined, true],
      ['toy/b', 'fail', 'do', true],
      ['toy/c', 'pass', undefined, true]
    ]);
    expect(saved.at(-1)).toEqual(state);
  });

  it('starts no run whose worst case could pass the cap', async () => {
    const { running, played } = trial([passes(0.9), passes(0.2)], 2);
    const state = await running;
    expect(played).toEqual(['toy/a', 'toy/b']); // 1.10 spent; one more could make 2.10
    expect(state.ended).toContain('could pass the cap of $2.00. 1 run(s) left');
    expect((await trial([], 0.5).running).spentUsd).toBe(0);
  });

  it('ends at once when the cap is reached during a run, and does not count that run', async () => {
    const { running, played } = trial([passes(), attempt(0.7, { stopped: { limit: 'cap', message: 'the spending cap is reached' } })]);
    const state = await running;
    expect(played).toEqual(['toy/a', 'toy/b']);
    expect(state.runs[1]).toMatchObject({ outcome: 'invalid', finished: false, usd: 0.7 });
    expect(state.ended).toContain('in the middle of toy/b');
  });

  it('goes on after a run that was too expensive by itself', async () => {
    const { running } = trial([attempt(1, { stopped: { limit: 'run', message: 'too dear' } })]);
    expect((await running).runs.map(run => [run.outcome, run.finished])).toEqual([
      ['invalid', true],
      ['pass', true],
      ['pass', true]
    ]);
  });

  it('plays a refused run again from the start after a wait, and counts only its last try', async () => {
    const { running, played, waits } = trial([refused(), refused(), passes(0.3), refused()]);
    const state = await running;
    expect(played).toEqual(['toy/a', 'toy/a', 'toy/a', 'toy/b', 'toy/b', 'toy/c']);
    expect(waits).toEqual([30_000, 60_000, 120_000]);
    expect(state.runs).toHaveLength(3);
    expect(state.runs[0]).toMatchObject({ outcome: 'pass', tries: 3, usd: 0.5 });
  });

  it('stops after three refusals of the same run, keeps what it has, and says when to go on', async () => {
    const { running, played, waits } = trial([passes(), refused(), refused(), refused()]);
    const state = await running;
    expect(played).toHaveLength(4);
    expect(waits).toEqual([30_000, 60_000]);
    expect(state.ended).toMatch(/refused 3 times.*midnight Pacific.*another key of the same one does not help.*--resume/s);
    expect(state.runs.map(run => [run.id, run.finished])).toEqual([
      ['toy/a', true],
      ['toy/b', false]
    ]);

    const second = trial([], 10, state);
    const done = await second.running;
    expect(second.played).toEqual(['toy/b', 'toy/c']);
    expect(done.ended).toBeUndefined();
    expect(done.runs.map(run => run.finished)).toEqual([true, true, true]);
    expect(done.spentUsd).toBeCloseTo(state.spentUsd + 0.4, 10);
  });

  it('counts a run that was killed with the process as its worst case', async () => {
    const { running, saved } = trial([]);
    await running;
    const killed = saved.find(state => state.reservedUsd > 0);
    expect(killed).toMatchObject({ reservedUsd: 1, spentUsd: 0 });
    expect((await trial([], 10, killed).running).spentUsd).toBeCloseTo(1.6, 10);
  });

  it('stops at once for a bad key, and after three broken runs in a row', async () => {
    const bad = trial([attempt(0, { hopeless: '401: invalid x-api-key' })]);
    expect((await bad.running).ended).toContain('turns this key or account down');
    expect(bad.played).toHaveLength(1);
    const broken = attempt(0, { error: 'no sound' });
    expect((await trial([broken, broken, broken]).running).ended).toContain('broke in 3 runs in a row');
    expect((await trial([broken, broken]).running).ended).toBeUndefined();
  });

  it('writes a report that says how little a few runs prove', async () => {
    const { running } = trial([
      passes(),
      attempt(0.2, {
        grade: {
          task: 'toy',
          outcome: 'fail',
          segment: 'do',
          reasons: ['a | b'],
          reportNeedsReview: { changed: [{ field: 'on', before: false, now: true }], said: ['All done.'] }
        }
      })
    ]);
    const state = await running;
    expect(state.runs.map(run => run.voiceModel)).toEqual([VOICE_MODEL, VOICE_MODEL, VOICE_MODEL]);
    const report = renderReport(state, { options, prices: PRICES, planned: 3 });
    expect(report).toContain('2 pass, 1 fail, 0 invalid; 3 of 3 planned runs finished.');
    expect(report).toContain('Cost: $0.60 of $10.00');
    expect(report).toMatch(/not enough for a rate.*synthetic voice/s);
    expect(report).toContain('| toy | 2 | 1 | 0 | $0.60 |');
    expect(report).toContain('| toy/b | fail | do | 1 | $0.20 | a \\| b |');
    expect(report).toContain('on: false became true');
  });

  it('puts a noisy run next to its quiet twin, and says how little that proves', async () => {
    const log = createEventLog('run', () => 0);
    const facts = { sound: 'road', snrDb: 10, seed: 1, speechDb: -20, noiseDb: -30 };
    log.emit('noise', facts);
    log.emit('speech_end', { clipId: 'ask' }, { at: 10 });
    log.emit('voice_said', { text: 'Could you say it again?', about: 'unknown' }, { at: 20 });
    const failed = attempt(0.2, { events: log.events, grade: { task: 'toy', outcome: 'fail', segment: 'hear', reasons: ['misheard'] } });
    const attempts = [passes(), failed];
    const state = await runTrial([toyRun(), noisyRun()], { capUsd: 10, worstRunUsd: 1 }, freshTrial('now', VOICE_MODEL), {
      play: async () => attempts.shift() ?? passes(),
      sleep: async () => undefined,
      save: () => undefined,
      say: () => undefined
    });
    expect(state.runs.map(run => run.noise)).toEqual([undefined, { quiet: 'toy/plain', snrDb: 10, facts, askedAgain: 1 }]);
    const report = renderReport(state, { options, prices: PRICES, planned: 2 });
    expect(report).toMatch(/## Noisy against quiet[\s\S]*only points somewhere, it does not prove it/);
    expect(report).toContain(
      '| toy/plain | road, 10 dB between speech and noise (speech -20 dBFS, noise -30 dBFS) | pass | fail at hear | one sentence | the noise: '
    );
    expect(report).toContain('in 1 run(s) with noise made by the bench mixed in, in the others clear and without noise');
    expect(report).toContain('| plain, in noise | 0 | 1 | 0 |');
    const quietOnly = renderReport({ ...state, runs: state.runs.slice(0, 1) }, { options, prices: PRICES, planned: 1 });
    expect(quietOnly).not.toContain('Noisy against quiet');
    expect(quietOnly).toContain('a synthetic voice, clear and without noise');
  });

  it('prints the noise of the plan, and that a bad one stops the trial', () => {
    const facts = { options, prices: PRICES, worstRunUsd: WORST_RUN_USD, tasks: TASKS, clipProblems: [] };
    const noise = { name: 'street.wav', sha256: 'a'.repeat(64) };
    expect(renderPlan(planTrial(TASKS), facts)).toMatch(/in noise 10 dB below the speech\)[\s\S]*Noise: made by the bench/);
    expect(renderPlan(planTrial(TASKS), { ...facts, noise })).toContain(`Noise: street.wav, sha256 ${noise.sha256}`);
    expect(renderPlan([toyRun()], { ...facts, noise })).toContain('--noise changes nothing');
    expect(renderPlan([toyRun()], { ...facts, noiseProblem: 'it is silent.' })).toContain('Noise: it is silent. The trial does not start.');
  });

  it('prints the plan with its costs and what is missing', () => {
    const facts = { options, prices: PRICES, worstRunUsd: WORST_RUN_USD, tasks: TASKS, clipProblems: ['x.wav is missing'] };
    const text = renderPlan(planTrial(TASKS), facts);
    expect(text).toContain('milk-tea/plain (plain, zh)');
    expect(text).toMatch(/Expected for \d+ run\(s\): \$\d+\.\d\d to \$\d+\.\d\d/);
    expect(text).toContain('Worst case: $10.00');
    expect(text).toContain('The trial does not start without them:\n  x.wav is missing');
  });
});

describe('voice trial: a whole run against stand-ins for both providers', () => {
  const audio = { mimeType: 'audio/pcm;rate=16000', data: Buffer.alloc(1_280).toString('base64') };

  interface Google {
    readonly address: string;
    readonly lines: { url: string; closed: boolean; model?: string }[];
  }
  async function fakeGoogle(
    answer: (frame: Record<string, unknown>, send: (frame: unknown) => void, socket: ServerSocket) => void
  ): Promise<Google> {
    const lines: Google['lines'] = [];
    const server = createServer();
    server.on('upgrade', (request, raw, head) => {
      const line: Google['lines'][number] = { url: request.url ?? '', closed: false };
      lines.push(line);
      const socket: ServerSocket | undefined = acceptSocket(request, raw, head, {
        onMessage(text) {
          const frame = JSON.parse(text) as Record<string, unknown>;
          line.model ??= (frame.setup as { model?: string } | undefined)?.model;
          if (socket) {
            answer(frame, reply => socket.send(JSON.stringify(reply)), socket);
          }
        },
        onClose: () => {
          line.closed = true;
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise(resolve => server.close(resolve)));
    return { address: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/live`, lines };
  }

  async function fakeAnthropic(content: () => unknown[] | 'never') {
    const headers: IncomingMessage['headers'][] = [];
    const left: number[] = [];
    const server = createServer((request, response) => {
      headers.push(request.headers);
      response.on('close', () => !response.writableEnded && left.push(headers.length));
      const blocks = content();
      if (blocks !== 'never') {
        response.end(JSON.stringify({ content: blocks, usage: { input_tokens: 1_000, output_tokens: 50 } }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    });
    return { address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, headers, left };
  }

  /** The least a product does: it talks to both addresses it was given, and turns the switch when the backend says so. */
  function tinyProduct(stage: Stage): VoiceAdapter {
    const state = { path: '/toy/index.html', on: false, note: '', other: 'keep' };
    let line: WebSocket | undefined;
    const work = async (callId: string, request: string): Promise<void> => {
      const messages: unknown[] = [{ role: 'user', content: request }];
      for (;;) {
        const response = await fetch(`${stage.relay.origin}/v1/messages`, {
          method: 'POST',
          body: JSON.stringify({ max_tokens: 500, messages })
        });
        const text = await response.text();
        const tool = /"id":"(toolu_relay_\w+)"/.exec(text)?.[1];
        if (!tool) {
          line?.send(
            JSON.stringify({
              toolResponse: { functionResponses: [{ name: 'briefing', response: { kind: 'agent answer', handOffCallId: callId } }] }
            })
          );
          return;
        }
        state.on = true;
        await stage.clock.sleep(60); // the bench looks at the page meanwhile
        messages.push(
          { role: 'assistant', content: [] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: 'done' }] }
        );
      }
    };
    return {
      name: 'tiny',
      open: async () => undefined,
      visit: async () => undefined,
      load: async () => undefined,
      background: async () => undefined,
      async startVoice() {
        const socket = new WebSocket(`${stage.endpoint.baseUrl.replace('http', 'ws')}/BidiGenerateContent?key=made-up`);
        line = socket;
        socket.onmessage = event => {
          const frame = JSON.parse(String(event.data)) as {
            setupComplete?: unknown;
            toolCall?: { functionCalls: { id: string; args: { request: string } }[] };
          };
          if (frame.setupComplete) {
            socket.send(JSON.stringify({ realtimeInput: { audio } }));
          }
          for (const call of frame.toolCall?.functionCalls ?? []) {
            void work(call.id, call.args.request).catch(() => undefined);
          }
        };
        socket.onopen = () => socket.send(JSON.stringify({ setup: { model: 'models/whatever' } }));
        await stage.endpoint.whenListening(5_000);
      },
      async play(clipId) {
        stage.log.emit('speech_start', { clipId });
        await stage.clock.sleep(20);
        stage.log.emit('speech_end', { clipId });
        await stage.clock.sleep(20);
        if (line?.readyState === WebSocket.OPEN) {
          line.send(JSON.stringify({ realtimeInput: { audio, text: clipId } }));
        }
      },
      readPage: async () => ({ ...state }),
      tick: () => stage.tap.tick(),
      close: async () => line?.close()
    };
  }

  const speech = new Map(['ask', 'thanks'].map(id => [id, { id, samples: speechLike(300), sampleRate: 16_000 }]));
  const play = async (google: string, anthropic: string, limits: Partial<Parameters<typeof playPaid>[0]> = {}) => {
    const dir = tempDir();
    const attempt = await playPaid({
      run: toyRun(),
      clips: { clips: speech, words: [] },
      keys: { gemini: GEMINI_KEY, anthropic: ANTHROPIC_KEY },
      prices: PRICES,
      freeVoice: false,
      capLeftUsd: 10,
      runLimitUsd: 1,
      makeAdapter: async stage => tinyProduct(stage),
      logPath: join(dir, 'toy.jsonl'),
      addresses: { google, anthropic },
      settleMs: 800,
      ...limits
    });
    writeFileSync(join(dir, 'toy.jsonl'), toJsonl(attempt.events));
    writeFileSync(join(dir, 'attempt.json'), JSON.stringify(attempt));
    const written = readdirSync(dir).map(name => readFileSync(join(dir, name), 'latin1'));
    return { attempt, written };
  };
  const usageMetadata = { promptTokenCount: 1_000, responseTokenCount: 10 };
  /** Hands off after the first clip, answers after the second. */
  const helpful = (frame: Record<string, unknown>, send: (frame: unknown) => void): void => {
    const clip = (frame.realtimeInput as { text?: string } | undefined)?.text;
    if (frame.setup) {
      send({ setupComplete: {} });
    } else if (clip === 'ask') {
      send({ toolCall: { functionCalls: [{ id: 'x1', name: 'hand_off_to_agent', args: { request: 'Turn on the switch' } }] } });
    } else if (clip === 'thanks') {
      send({ serverContent: { outputTranscription: { text: 'Yes, the switch is on.' }, turnComplete: true }, usageMetadata });
    }
  };
  const toolUse = { type: 'tool_use', name: 'run_js', input: { code: 'on' } };

  it('passes, adds up both bills, and writes no key anywhere', async () => {
    const google = await fakeGoogle(helpful);
    let asked = 0;
    const anthropic = await fakeAnthropic(() => {
      asked += 1;
      return asked === 1 ? [toolUse] : [{ type: 'text', text: 'It is on.' }];
    });
    const { attempt, written } = await play(google.address, anthropic.address);
    expect(attempt.error).toBeUndefined();
    expect(attempt.grade).toMatchObject({ outcome: 'pass', reasons: [] });
    expect(attempt.spending.backend).toEqual({ requests: 2, input: 2_000, cached: 0, output: 100 });
    expect(attempt.spending.voiceUsd).toBeGreaterThan((1_000 * 3 + 10 * 12) / 1e6 - 1e-9);
    // Both keys were used, each on its own line, and nowhere else.
    expect(google.lines.map(line => line.url)).toEqual([`/live?key=${GEMINI_KEY}`]);
    expect(anthropic.headers.every(header => header['x-api-key'] === ANTHROPIC_KEY)).toBe(true);
    expect(written).toHaveLength(4); // the log, the attempt and two sounds
    for (const text of written) {
      expect(text).not.toContain(GEMINI_KEY);
      expect(text).not.toContain(ANTHROPIC_KEY);
    }
  }, 30_000);

  it('speaks to the chosen voice model, whatever the product asks for, and writes down which one it was', async () => {
    for (const voiceModel of [VOICE_MODEL, 'gemini-live-1']) {
      const google = await fakeGoogle(helpful);
      const anthropic = await fakeAnthropic(() => [{ type: 'text', text: 'It is on.' }]);
      const { attempt } = await play(google.address, anthropic.address, { prices: pricesFor(voiceModel, 'claude-sonnet-5-5') });
      expect(google.lines.map(line => line.model)).toEqual([`models/${voiceModel}`]);
      expect(attempt.grade?.reasons.join()).not.toContain('run_start');
      expect(ofType(attempt.events, 'voice_model').map(event => event.data.model)).toEqual([voiceModel]);
    }
  }, 30_000);

  it('gives up on a model that does not take the setup of the product', async () => {
    const google = await fakeGoogle((frame, _send, socket) => frame.setup && socket.close(1007, 'Request contains an invalid argument.'));
    const { attempt } = await play(google.address, 'http://127.0.0.1:9');
    expect(attempt.hopeless).toBe('closed (1007): Request contains an invalid argument. (before the session was set up)');
  }, 30_000);

  it('writes down that the provider closed the line in the middle of a run', async () => {
    const google = await fakeGoogle((frame, send, socket) =>
      (frame.realtimeInput as { text?: string } | undefined)?.text === 'ask' ? socket.close(1008, 'not implemented') : helpful(frame, send)
    );
    const { attempt } = await play(google.address, 'http://127.0.0.1:9');
    expect(attempt.hopeless).toBeUndefined();
    expect(ofType(attempt.events, 'voice_closed').map(event => event.data)).toEqual([{ code: 1008, reason: 'not implemented' }]);
  }, 30_000);

  it('mixes the given recording into a noisy run and logs which one it was', async () => {
    const google = await fakeGoogle(helpful);
    const anthropic = await fakeAnthropic(() => [{ type: 'text', text: 'It is on.' }]);
    const noise: NoiseRecording = { name: 'street.wav', sha256: 'c'.repeat(64), samples: speechLike(1_000), sampleRate: 16_000 };
    const { attempt } = await play(google.address, anthropic.address, { run: noisyRun(), noise });
    expect(attempt.error).toBeUndefined();
    expect(ofType(attempt.events, 'noise')[0]?.data).toMatchObject({ sound: 'street.wav', sha256: noise.sha256, snrDb: 10 });
  }, 30_000);

  it('at the cap ends the run at once and closes both lines', async () => {
    let tellTheCost = (): void => undefined;
    const google = await fakeGoogle((frame, send) => {
      helpful(frame, send);
      tellTheCost = () => send({ usageMetadata: { promptTokenCount: 200_000 } }); // $0.60
    });
    // Only once the backend has the request, however slow the machine is: it is this request that has to be broken off.
    const anthropic = await fakeAnthropic(() => {
      tellTheCost();
      return 'never';
    });
    const { attempt } = await play(google.address, anthropic.address, { capLeftUsd: 0.5, settleMs: 60_000 });
    expect(attempt).toMatchObject({ stopped: { limit: 'cap' } });
    expect(attempt.grade).toBeUndefined();
    await vi.waitFor(() => expect(google.lines[0]?.closed).toBe(true), 10_000);
    await vi.waitFor(() => expect(anthropic.left).toEqual([1]), 10_000);
    expect(attempt.spending.estimatedUsd).toBeGreaterThan(0); // the request that was broken off
  }, 30_000);

  it('calls a refusal a refusal, not a failed run', async () => {
    const google = await fakeGoogle((frame, _send, socket) => frame.setup && socket.close(1011, `quota exceeded for ${GEMINI_KEY}`));
    const { attempt, written } = await play(google.address, 'http://127.0.0.1:9');
    expect(attempt.refused).toBe(`${VOICE_MODEL}: closed (1011): quota exceeded for [secret removed]`);
    expect(attempt.grade).toBeUndefined();
    expect(written.join('')).not.toContain(GEMINI_KEY);
  }, 30_000);

  it('gives up on a key that is turned down', async () => {
    const google = await fakeGoogle(
      (frame, _send, socket) => frame.setup && socket.close(1007, 'API key not valid. Please pass a valid API key.')
    );
    const { attempt } = await play(google.address, 'http://127.0.0.1:9');
    expect(attempt.hopeless).toContain('API key not valid');
  }, 30_000);
});
