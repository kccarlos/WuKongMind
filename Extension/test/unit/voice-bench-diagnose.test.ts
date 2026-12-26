// Voice bench: the diagnosis side. Word times, the timeline, the trace file, the recorder and the audio tool, checked on
// runs with fake models whose faults are known.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectTones, encodeWav, pcmBytes, toneClip } from '../bench/voice/core/audio';
import { fakeClock } from '../bench/voice/core/clock';
import { createEventLog, ofType } from '../bench/voice/core/events';
import { inNoise } from '../bench/voice/core/task';
import { checkWords, type ClipWords, parseWords, splitWords, toneWords, WORDS_SCHEMA, wordsInRun } from '../bench/voice/core/words';
import { main } from '../bench/voice/diagnose/commands';
import { listen, type NamedLine } from '../bench/voice/diagnose/listen';
import { toChromeTrace } from '../bench/voice/diagnose/perfetto';
import { drawSound } from '../bench/voice/diagnose/picture';
import { CLEAN, EXAMPLE, PLANTED, type PlantedRun, playPlanted } from '../bench/voice/diagnose/planted';
import { createRecorder, recordingPaths, writeRecording } from '../bench/voice/diagnose/recorder';
import { measure, measureTurns } from '../bench/voice/diagnose/sound';
import { commandAligner, commandTranscriber } from '../bench/voice/diagnose/speech-tools';
import { buildTimeline, renderAround, renderTimeline } from '../bench/voice/diagnose/timeline';

const sidecar = (text: string, words: readonly (readonly [string, number, number])[], more: Partial<ClipWords> = {}): ClipWords => ({
  schema: WORDS_SCHEMA,
  clip: 'ask',
  language: 'zh',
  text,
  source: 'by hand',
  words: words.map(([word, start, end]) => ({ text: word, start, end })),
  ...more
});

const timelineOf = (run: PlantedRun) => buildTimeline(run.events, { sidecars: run.clips.map(clip => clip.words), grade: run.grade });

/** In noise the log says when the user spoke, as `commands.ts` reads it. */
function noiseOf({ events }: PlantedRun): Pick<Parameters<typeof listen>[0], 'noise'> {
  const facts = ofType(events, 'noise')[0]?.data;
  const ends = ofType(events, 'speech_end');
  const clips = ofType(events, 'speech_start').map((e, i) => ({ start: e.t, end: ends[i]?.t ?? e.t }));
  return facts ? { noise: { facts, clips } } : {};
}

function listenTo(run: PlantedRun) {
  const { user, voice } = run.recording ?? {
    user: { samples: new Int16Array(), sampleRate: 1 },
    voice: { samples: new Int16Array(), sampleRate: 1 }
  };
  return listen({
    lines: [
      { name: 'the user', ...user },
      { name: 'the voice', ...voice }
    ],
    ...noiseOf(run),
    words: {
      list: wordsInRun(
        run.events,
        run.clips.map(clip => clip.words)
      ),
      source: 'tones'
    }
  });
}

describe('voice bench: word times', () => {
  it('splits Chinese into characters and keeps Latin words and numbers whole', () => {
    expect(splitWords('点2杯Wi-Fi奶茶，6.5元。')).toEqual(['点', '2', '杯', 'Wi', 'Fi', '奶', '茶', '6.5', '元']);
    expect(splitWords("Don't, wait: it's 7:30, not 1,000.")).toEqual(["Don't", 'wait', "it's", '7:30', 'not', '1,000']);
  });

  it('accepts good times and names everything that is wrong with bad ones', () => {
    const good = sidecar('停，先别点。', [
      ['停', 0, 200],
      ['先', 400, 500],
      ['别', 500, 640],
      ['点', 640, 800]
    ]);
    expect(parseWords(JSON.stringify(good), 800)).toEqual(good);
    expect(checkWords(sidecar('thirty-seven', [['thirty-seven', 0, 300]], { language: 'en' }))).toEqual([]);

    const bad = sidecar('停，先别点。', [
      ['停，', 0, 200],
      ['别', 100, 300],
      ['先点', 300, 900]
    ]);
    expect(checkWords(bad, 800)).toEqual([
      'word 1 "停，" has a space or punctuation',
      'word 2 "别" starts at 100 ms, before the word in front of it ends (200 ms)',
      'word 3 "先点" ends at 900 ms, after the clip (800 ms)',
      'word 3 "先点" is more than one Chinese character',
      'the words say "停别先点", the text says "停先别点"'
    ]);
    expect(checkWords(sidecar('ice tea', [['icetea', 0, 300]], { language: 'en' }))).toEqual([
      expect.stringContaining('split into other words')
    ]);
    expect(() => parseWords('{"schema":"other"}')).toThrow('not a words file');
  });

  it('puts every word at the moment its sound went over the wire', async () => {
    const run = await playPlanted(CLEAN);
    const user = run.recording?.user ?? { samples: new Int16Array(), sampleRate: 16_000 };
    const words = wordsInRun(
      run.events,
      run.clips.map(clip => clip.words)
    );
    expect(words).toHaveLength(3);
    const at = (ms: number): number => (ms * user.sampleRate) / 1000;
    for (const word of words) {
      expect(detectTones(user.samples.subarray(at(word.start), at(word.end)), user.sampleRate)).toBe(word.text);
      // Silence right before and after: the times are the edges of the tone, not just somewhere inside it.
      expect(detectTones(user.samples.subarray(at(word.end + 1), at(word.end + 59)), user.sampleRate)).toBe('');
      expect(Math.max(...user.samples.subarray(at(word.end + 1), at(word.end + 59)).map(Math.abs))).toBe(0);
    }
  });

  it('gives a clip that is played again the same words at another time, and stops at the end of a cut clip', () => {
    const log = createEventLog('run', () => 0);
    const words = toneWords(toneClip('yes', 'AB'));
    log.emit('speech_start', { clipId: 'yes' }, { at: 1_000 });
    log.emit('speech_end', { clipId: 'yes' }, { at: 1_360 });
    log.emit('speech_start', { clipId: 'yes#2' }, { at: 5_000 });
    log.emit('speech_end', { clipId: 'yes#2' }, { at: 5_100 });
    expect(wordsInRun(log.events, [words]).map(word => [word.clipId, word.text, word.start, word.end])).toEqual([
      ['yes', 'A', 1_000, 1_120],
      ['yes', 'B', 1_180, 1_300],
      ['yes#2', 'A', 5_000, 5_120]
    ]);
  });
});

describe('voice bench: timeline', () => {
  it('lines up the words, the hand-offs, the actions and the page after a change of mind', async () => {
    const run = await playPlanted(EXAMPLE);
    const timeline = timelineOf(run);
    const [, change] = timeline.clips;
    const at = (type: 'hand_off' | 'speech_end', i: number): number => ofType(run.events, type)[i]?.t ?? Number.NaN;
    expect(change).toMatchObject({
      clipId: 'change',
      interrupts: true,
      silent: [{ channel: 'voice', measured: false, overlap: 0, word: 'at "A" (1/3)' }],
      handOff: { after: at('hand_off', 1) - at('speech_end', 1), what: 'hand-off-2' }
    });
    expect(change?.lastChange?.what).toMatch(/^bag: "" -> ".*\[by \w+, hand-off-2\]$/);
    const text = renderTimeline(timeline);
    expect(text).toContain('GRADE fail, first broken stage by the grader: do');
    expect(text).toMatch(/hand-off-2 STARTS, REPLACING hand-off-1/);
    expect(text).toMatch(/request \d+ \(hand-off-1\), NEVER answered/);
    expect(text).toContain('placeholders made of tones');
    const times = timeline.rows.map(row => row.at);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(renderAround(timeline, 'change', 1_000)).toMatch(/^ +\+0\.000 +user +ends clip "change"$/m);
    expect(() => renderAround(timeline, 'nope')).toThrow('played: ask, change');
  });

  it('says whether the end of the sound was measured, and that it never came', () => {
    const log = createEventLog('run', () => 0);
    log.emit('run_start', { task: 't/v' }, { at: 0 });
    log.emit('sound', { channel: 'player', playing: true, measured: true, text: 'a long text' }, { at: 100 });
    log.emit('sound', { channel: 'voice', playing: true }, { at: 200 });
    log.emit('speech_start', { clipId: 'cut' }, { at: 1_000 });
    log.emit('speech_end', { clipId: 'cut' }, { at: 1_500 });
    log.emit('sound', { channel: 'voice', playing: false }, { at: 1_700 });
    expect(buildTimeline(log.events).clips[0]?.silent).toEqual([
      { channel: 'voice', measured: false, after: 200, overlap: 700 },
      { channel: 'player', measured: true }
    ]);
    expect(renderTimeline(buildTimeline(log.events))).toMatch(/player silent +never \(measured\)[\s\S]*UNKNOWN for cut/);
  });
});

describe('voice bench: timeline of a hand-off', () => {
  it('does not take progress on a hand-off for its result', () => {
    const log = createEventLog('t/v', () => 0);
    log.emit('run_start', { task: 't/v' }, { at: 0 });
    log.emit('hand_off', { agentRunId: 'hand-off-1', text: 'one' }, { at: 100 });
    log.emit('briefing', { agentRunId: 'hand-off-1', kind: 'agent progress' }, { at: 200 });
    log.emit('hand_off', { agentRunId: 'hand-off-2', text: 'two' }, { at: 500 });
    const [first, second] = buildTimeline(log.events).rows.filter(row => row.lane === 'hand-off' && row.text.includes('STARTS'));
    expect(second?.text).toMatch(/STARTS, REPLACING hand-off-1/);
    expect((first?.until ?? 0) - (first?.at ?? 0)).toBe(400);
  });
});

describe('voice bench: timeline of the tools of the voice', () => {
  it('shows what a tool was given and what it answered, in short', () => {
    const log = createEventLog('t/v', () => 0);
    log.emit('run_start', { task: 't/v' }, { at: 0 });
    log.emit('voice_tool', { name: 'open_link', callId: 'c1', args: '{"text":"More"}' }, { at: 100 });
    log.emit('voice_tool_result', { name: 'open_link', callId: 'c1', result: 'yz '.repeat(100), failed: true }, { at: 200 });
    const text = renderTimeline(buildTimeline(log.events));
    expect(text).toContain('uses its tool open_link {"text":"More"}');
    expect(text).toContain(`tool open_link FAILED: ${'yz '.repeat(40)}…`);
    expect(text).not.toContain('yz '.repeat(41));
  });
});

describe('voice bench: Perfetto export', () => {
  it('is Chrome JSON: named threads, slices in microseconds that nest, instants with a scope', async () => {
    const run = await playPlanted(EXAMPLE);
    const timeline = timelineOf(run);
    const trace = JSON.parse(JSON.stringify(toChromeTrace(timeline))) as ReturnType<typeof toChromeTrace>;
    const names = new Map(trace.traceEvents.flatMap(e => (e.ph === 'M' && e.name === 'thread_name' ? [[e.tid, e.args.name]] : [])));
    expect([...names.values()]).toEqual(
      expect.arrayContaining(['user', 'user words', 'heard', 'voice', 'hand-off', 'backend', 'action', 'page', 'bench'])
    );
    expect(trace.traceEvents.every(e => e.ph === 'M' || (names.has(e.tid) && Number.isInteger(e.ts) && e.ts >= 0))).toBe(true);
    expect(trace.traceEvents.every(e => e.ph !== 'i' || e.s === 't')).toBe(true);
    const slices = trace.traceEvents.filter(e => e.ph === 'X');
    const word = slices.find(e => e.cat === 'user words' && e.args.clip === 'change');
    expect(word).toMatchObject({ name: 'A', ts: (ofType(run.events, 'speech_start')[1]?.t ?? 0) * 1000, dur: 120_000 });
    for (const a of slices) {
      for (const b of slices.filter(other => other.tid === a.tid && other.ts > a.ts && other.ts < a.ts + a.dur)) {
        expect(b.ts + b.dur, `${b.name} inside ${a.name}`).toBeLessThanOrEqual(a.ts + a.dur);
      }
    }
  });

  it('gives slices that overlap without nesting a thread each', () => {
    const log = createEventLog('run', () => 0);
    log.emit('run_start', { task: 't/v' }, { at: 0 });
    log.emit('backend_request', { n: 1 }, { at: 0 });
    log.emit('backend_request', { n: 2 }, { at: 50 });
    log.emit('backend_reply', { n: 1, toolCalls: [], hasText: true }, { at: 100 });
    log.emit('backend_reply', { n: 2, toolCalls: [], hasText: true }, { at: 150 });
    const { traceEvents } = toChromeTrace(buildTimeline(log.events));
    expect(new Set(traceEvents.filter(e => e.ph === 'X').map(e => e.tid)).size).toBe(2);
    expect(traceEvents).toContainEqual(expect.objectContaining({ name: 'thread_name', args: { name: 'backend (2)' } }));
  });
});

describe('voice bench: recorder', () => {
  const audio = (samples: Int16Array, rate: number) => ({
    mimeType: `audio/pcm;rate=${rate}`,
    data: Buffer.from(pcmBytes(samples)).toString('base64')
  });
  const says = (ms: number) => ({
    serverContent: { modelTurn: { parts: [{ inlineData: audio(new Int16Array(ms * 24).fill(1_000), 24_000) }] } }
  });
  const spans = (samples: Int16Array, perMs: number): number[] =>
    [...samples].flatMap((sample, i) => (Boolean(sample) === Boolean(samples[i - 1]) ? [] : [i / perMs]));

  it('puts both lines on one clock, plays the voice in a row, and cuts it off where the user cut in', async () => {
    const clock = fakeClock(10_000);
    const recorder = createRecorder(clock);
    recorder.fromModel(says(300));
    recorder.fromModel(says(300)); // sent at once, played after the first
    await clock.sleep(400);
    recorder.fromProduct({ realtimeInput: { audio: audio(new Int16Array(640).fill(500), 16_000) } }); // 40 ms, just captured
    recorder.fromModel({ serverContent: { interrupted: true } });
    await clock.sleep(100);
    recorder.fromModel(says(50));
    const { user, voice } = recorder.recording(10_000, 11_000);
    expect(spans(user.samples, 16)).toEqual([360, 400]);
    expect(spans(voice.samples, 24)).toEqual([0, 400, 500, 550]);
    expect([user.samples.length / 16, voice.samples.length / 24]).toEqual([1_000, 1_000]);
  });
});

describe('voice bench: audio tool', () => {
  const RATE = 16_000;
  const line = (ms: number, sampleAt: (ms: number) => number): NamedLine => ({
    name: 'x',
    sampleRate: RATE,
    samples: Int16Array.from({ length: ms * 16 }, (_, i) => Math.max(-32_768, Math.min(32_767, Math.round(sampleAt(i / 16)))))
  });
  const tone = (ms: number, amplitude: number): number => amplitude * Math.sin((2 * Math.PI * 300 * ms) / 1000);

  it('measures level, silence, pauses and offset', () => {
    const report = measure(line(2_000, ms => ((ms >= 200 && ms < 700) || (ms >= 1_200 && ms < 1_800) ? tone(ms, 16_384) : 0)));
    expect(report.sounding).toEqual([
      { start: 200, end: 700 },
      { start: 1_200, end: 1_800 }
    ]);
    expect(report.pauses).toEqual([{ start: 700, end: 1_200 }]);
    expect(report.peakDb).toBeCloseTo(-6.02, 1);
    expect(report).toMatchObject({ ms: 2_000, clipping: { count: 0 }, noisy: [], clicks: [], levelJumps: [] });
    expect(measure(line(500, ms => 3_277 + tone(ms, 5_000))).dcOffset).toBeCloseTo(0.1, 2);
    expect(measure(line(500, () => 0)).peakDb).toBeUndefined();
  });

  it('finds clipping, a click, a sudden drop in level and a noise floor', () => {
    expect(measure(line(600, ms => tone(ms, ms > 300 && ms < 400 ? 60_000 : 8_000))).clipping).toMatchObject({
      places: [{ start: expect.closeTo(300, -1), end: expect.closeTo(400, -1) }]
    });
    // Too loud, cut flat, and only then turned down: flat below full scale.
    expect(measure(line(300, ms => Math.max(-8_000, Math.min(8_000, tone(ms, 30_000))))).clipping.levelDb).toBeCloseTo(-12.2, 0);
    expect(measure(line(600, ms => tone(ms + (ms >= 300.5 ? 1.7 : 0), 10_000))).clicks).toEqual([expect.closeTo(300.5, 0)]);
    expect(measure(line(1_000, ms => tone(ms, ms < 200 ? 30 : ms < 600 ? 16_000 : 1_600))).levelJumps).toEqual([
      { at: expect.closeTo(600, -2), db: expect.closeTo(-20, 0) }
    ]);
    expect(measure(line(1_000, ms => tone(ms, ms < 500 ? 16_000 : 100))).noiseFloorDb).toBeCloseTo(-53.3, 0);
  });

  it('says who talked over whom and how long an answer took', () => {
    const user = measure(line(5_000, ms => (ms >= 1_000 && ms < 1_500 ? tone(ms, 8_000) : 0)));
    const voice = measure(line(5_000, ms => (ms < 1_800 || (ms >= 2_500 && ms < 3_000) ? tone(ms, 8_000) : 0)));
    expect(measureTurns(user, voice)).toEqual({
      turns: [{ user: { start: 1_000, end: 1_500 }, talkedOver: { afterStart: 800, afterEnd: 300 }, answerAfter: 1_000 }],
      together: [{ start: 1_000, end: 1_500 }]
    });
  });

  describe('in noise', () => {
    // An even hiss, the hardest noise to tell from damage.
    const hiss = (() => {
      let seed = 7;
      return () => {
        seed = (seed * 48_271) % 2_147_483_647;
        return seed / 1_073_741_824 - 1;
      };
    })();
    const clips = [
      { start: 1_000, end: 1_600 },
      { start: 3_000, end: 3_600 }
    ];
    const speaks = (ms: number): boolean => clips.some(clip => ms >= clip.start && ms < clip.end - 100);

    it('finds the speech, and does not call the noise damage', () => {
      const report = measure(
        line(5_000, ms => 1_500 * hiss() + (speaks(ms) ? tone(ms, 6_000) : 0)),
        clips
      );
      expect(report).toMatchObject({
        sounding: [
          { start: 1_000, end: 1_500 },
          { start: 3_000, end: 3_500 }
        ],
        noisy: [],
        clicks: [],
        levelJumps: [],
        clipping: { count: 0 }
      });
      expect(report.noiseFloorDb).toBeCloseTo(20 * Math.log10(1_500 / Math.sqrt(3) / 32_768), 0);
      const real = 20 * Math.log10(6_000 / Math.SQRT2 / (1_500 / Math.sqrt(3)));
      expect(report.inNoise?.clips.map(clip => clip.db)).toEqual([expect.closeTo(real, 0), expect.closeTo(real, 0)]);
    });

    it('says when a clip is lost in the noise, and when the line went dead', () => {
      const lost = line(5_000, ms => (ms >= 4_000 && ms < 4_200 ? 0 : 1_500 * hiss() + (ms < 2_000 && speaks(ms) ? tone(ms, 6_000) : 0)));
      const facts = { sound: 'fan', snrDb: 10, seed: 1, speechDb: -18, noiseDb: -31 };
      expect(listen({ lines: [lost], noise: { facts, clips } }).findings).toEqual([
        'x: nothing rises above the noise in the clip at 3000-3600',
        'x: exactly zero at 4000-4200, but the noise never stops: sound was lost or came late'
      ]);
    });

    it('finds a click and clipping while the user speaks, not between the clips', () => {
      const report = measure(
        line(5_000, ms =>
          Math.abs(ms - 1_300) < 0.04 || Math.abs(ms - 2_300) < 0.04 ? 25_000 : 300 * hiss() + (speaks(ms) ? tone(ms, 6_000) : 0)
        ),
        clips
      );
      expect(report.clicks).toEqual([expect.closeTo(1_300, 0)]);
      const cut = measure(
        line(5_000, ms => 20_000 * Math.max(-1, Math.min(1, hiss() * 0.05 + (speaks(ms) || (ms > 2_000 && ms < 2_100) ? tone(ms, 4) : 0)))),
        clips
      );
      expect(cut.clipping.count).toBeGreaterThan(0);
      expect(cut.clipping.places.every(({ start }) => speaks(start))).toBe(true);
    });
  });

  it('says that the words are unknown when nobody told it', () => {
    const { text, findings } = listen({ lines: [line(500, ms => tone(ms, 8_000))] });
    expect(findings).toEqual([]);
    expect(text).toContain('WORDS: UNKNOWN');
  });

  it('draws a PNG whose spectrogram is dark at the tone and empty elsewhere', () => {
    const png = Buffer.from(
      drawSound({
        lines: [{ ...line(500, ms => tone(ms * (4_000 / 300), 16_000)), color: 'user' }],
        marks: [{ at: 250, label: '1', kind: 'word' }],
        width: 400
      })
    );
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
    const data = png.indexOf('IDAT');
    const rows = inflateSync(png.subarray(data + 4, data + 4 + png.readUInt32BE(data - 4)));
    expect(rows).toHaveLength((width + 1) * height);
    const pixel = (x: number, y: number): number => rows[y * (width + 1) + 1 + x] ?? 0;
    const column = Array.from({ length: height }, (_, y) => pixel(150, y));
    const darkest = column.indexOf(Math.max(...column));
    const [top, bottom] = [column.findIndex(value => value >= 8), column.findLastIndex(value => value >= 8)];
    expect(Math.abs(darkest - (24 + 14 + 90 + 8 + 60))).toBeLessThanOrEqual(1); // 4 kHz is halfway up
    expect(bottom - top).toBeLessThan(20);
  });
});

describe('voice bench: tools that know speech', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'voice-bench-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const answering = (words: ClipWords): string => {
    writeFileSync(join(dir, 'tool.mjs'), `process.stdout.write(${JSON.stringify(JSON.stringify(words))});`);
    return `${process.execPath} ${join(dir, 'tool.mjs')}`;
  };

  it('takes word times from any command, and refuses them when they do not fit the clip', async () => {
    const wav = join(dir, 'ask.wav');
    const { samples, sampleRate } = toneClip('ask', 'AB');
    writeFileSync(wav, encodeWav(samples, sampleRate)); // 360 ms
    const words = sidecar('停。', [['停', 0, 300]], { source: 'aligner', tool: 'test 1' });
    await expect(commandAligner(answering(words)).align(wav, '停。', 'zh')).resolves.toEqual(words);
    await expect(commandAligner(answering(words)).align(wav, '走。', 'zh')).rejects.toThrow('another text');
    await expect(commandAligner(answering(sidecar('停。', [['停', 0, 900]]))).align(wav, '停。', 'zh')).rejects.toThrow('after the clip');
    await expect(commandTranscriber(answering(words)).transcribe(wav, 'zh')).rejects.toThrow('speech model');
  });

  it('works from the command line, logs each use, and sums up the verdicts', async () => {
    let out = '';
    const run = (...args: string[]): Promise<number> => {
      out = '';
      const env = { VOICE_BENCH_TOOL_LOG: join(dir, 'log.jsonl') };
      return main(args, { print: text => (out += text), env, now: () => new Date(0) });
    };
    expect(await run('example', '--out', dir)).toBe(0);
    const log = join(dir, 'example.jsonl');
    expect(await run('timeline', log)).toBe(0);
    expect(out).toContain('STARTS clip "change": "等一下，两杯都改成大杯。"');
    // The layout of a whole trial: all words in one file, all grades in another.
    const words = ['ask', 'change'].map(id => JSON.parse(readFileSync(join(dir, 'example.clips', `${id}.words.json`), 'utf8')) as unknown);
    writeFileSync(join(dir, 'milk-tea-change.jsonl'), readFileSync(log));
    writeFileSync(join(dir, 'milk-tea-change.words.json'), JSON.stringify(words));
    writeFileSync(
      join(dir, 'results.json'),
      JSON.stringify({ runs: [{ id: 'milk-tea/change', outcome: 'fail', segment: 'do', reasons: ['from the trial'] }] })
    );
    expect(await run('timeline', join(dir, 'milk-tea-change.jsonl'))).toBe(0);
    expect(out).toMatch(/- from the trial[\s\S]*at "A" \(1\/3\)/);
    expect(await run('perfetto', log)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'example.trace.json'), 'utf8'))).toHaveProperty('traceEvents');
    expect(await run('listen', log, '--who', 'a')).toBe(0);
    expect(out).toContain('FOUND nothing wrong with the sound itself');
    expect(readFileSync(join(dir, 'example.png')).subarray(1, 4).toString()).toBe('PNG');
    expect(await run('listen', join(dir, 'example.clips', 'ask.wav'), '--who', 'a')).toBe(0);
    expect(
      await run(
        'try-log',
        'verdict',
        '--run',
        'example',
        '--helped',
        'no',
        '--why',
        'the sound was fine',
        '--found',
        'hand-off',
        '--who',
        'a'
      )
    ).toBe(0);
    expect(await run('try-log', 'report')).toBe(0);
    expect(out).toContain('USES 2, on 2 runs; 2 found nothing wrong');
    expect(out).toContain('VERDICTS 1: 0 yes, 0 partly, 1 no; 1 runs without one');
    expect(await run('listen')).toBe(2);
    expect(await run('try-log', 'verdict', '--helped', 'maybe')).toBe(2);
    expect(await run('planted', '--out', dir, '--truth', join(dir, 'truth.json'))).toBe(2);
  });
});

describe('voice bench: planted faults', () => {
  it('finds nothing wrong in a clean run', async () => {
    const run = await playPlanted(CLEAN);
    expect(run.grade.outcome).toBe('pass');
    const [timeline, heard] = [renderTimeline(timelineOf(run)), listenTo(run)];
    expect(heard.findings).toEqual([]);
    const cries = PLANTED.filter(
      ({ shownBy }) =>
        shownBy.timeline?.test(timeline)
        || (shownBy.listen && !shownBy.listen.source.startsWith('nothing') && shownBy.listen.test(heard.text))
    );
    expect(cries.map(fault => fault.id)).toEqual([]);
  });

  it.each(PLANTED.map(fault => [fault.id, fault] as const))('shows %s', async (_id, fault) => {
    const run = await playPlanted(fault);
    expect(run.grade).toMatchObject({ outcome: 'fail', segment: fault.truth.stage });
    if (fault.shownBy.timeline) {
      expect(renderTimeline(timelineOf(run))).toMatch(fault.shownBy.timeline);
    }
    if (fault.shownBy.listen) {
      expect(listenTo(run).text).toMatch(fault.shownBy.listen);
    }
    // Where the damage is: already in the file, or only on the way.
    const file = run.clips.find(({ clip }) => clip.id === 'ask');
    const inFile = file
      ? listen({ lines: [{ name: 'ask', ...file.clip }], words: { list: file.words.words, source: 'tones' } }).findings
      : [];
    expect(inFile.length > 0).toBe(fault.truth.place === 'the clip file');
  });
});

describe('voice bench: the same runs in noise', () => {
  /** What the line shows instead when there is no silence around the words. */
  const SHOWN: Readonly<Record<string, RegExp>> = {
    'first-word-cut-off': /these words do not rise above the noise: 1 "A"\./
  };
  const noisy = <T extends Pick<(typeof PLANTED)[number], 'variant'>>(run: T, sound: 'road' | 'fan'): T => ({
    ...run,
    variant: inNoise(run.variant, { language: 'zh', recipe: { sound, snrDb: 10, seed: 3 }, clip: 'ask', misheard: {} })
  });

  it.each(['road', 'fan'] as const)('finds nothing wrong when nothing is: %s', async sound => {
    const run = await playPlanted(noisy(CLEAN, sound));
    expect(run.grade.outcome).toBe('pass');
    const { text, findings } = listenTo(run);
    expect(findings).toEqual([]);
    expect(text).toContain('nothing wrong with the sound itself; the noise is there on purpose');
    expect(text).toMatch(new RegExp(`${sound}, 10 dB between speech and noise \\(speech -\\d`));
    // The same numbers as in the quiet run: one stretch of speech, and the voice does not talk over it.
    const quiet = listenTo(await playPlanted(CLEAN)).text;
    const answer = /user 0-480: the voice begins (\d+) ms/;
    expect(Math.abs(Number(answer.exec(text)?.[1]) - Number(answer.exec(quiet)?.[1]))).toBeLessThanOrEqual(80);
    expect(text).toContain('both at once: never');
  });

  const cases = PLANTED.flatMap(fault => [
    [fault.id, 'road', fault] as const,
    ...(fault.shownBy.listen ? [[fault.id, 'fan', fault] as const] : [])
  ]);
  it.each(cases)('still shows %s in the noise of a %s', async (id, sound, fault) => {
    const run = await playPlanted(noisy(fault, sound));
    expect(run.grade).toMatchObject({ outcome: 'fail', segment: fault.truth.stage });
    if (fault.shownBy.timeline) {
      expect(renderTimeline(timelineOf(run))).toMatch(fault.shownBy.timeline);
    }
    if (fault.shownBy.listen) {
      expect(listenTo(run).text).toMatch(SHOWN[id] ?? fault.shownBy.listen);
    }
  });

  it('puts the noise and the quiet twin into the header', async () => {
    const run = await playPlanted(noisy(CLEAN, 'road'));
    const text = renderTimeline(buildTimeline(run.events, { grade: run.grade, quietTwin: 'milk-tea/plain' }));
    expect(text).toMatch(/^NOISE on purpose: road, 10 dB between speech and noise \(.*\)\. Compare with milk-tea\/plain first\.$/m);
    expect(renderTimeline(timelineOf(await playPlanted(CLEAN)))).not.toContain('NOISE');
  });

  it('keeps a noisy line without holes, however many clips are played', async () => {
    const { recording } = await playPlanted(noisy(EXAMPLE, 'road'));
    const { samples = new Int16Array(), sampleRate = 1 } = recording?.user ?? {};
    expect(measure({ samples, sampleRate }, []).inNoise?.dead).toEqual([]);
  });
});

describe('voice bench: what a run leaves behind when it breaks', () => {
  it('writes the sound into a folder that does not exist yet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wk-voice-sound-'));
    try {
      const path = join(dir, 'new', 'run.jsonl');
      const line = { samples: new Int16Array(160), sampleRate: 16_000 };
      writeRecording(path, { user: line, voice: line });
      expect(readFileSync(recordingPaths(path).user).length).toBe(44 + 320);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('draws a timeline from a log that stops in the middle of a sentence', () => {
    let now = 0;
    const log = createEventLog('run', () => now);
    log.emit('run_start', { task: 'toy/plain' });
    now = 50;
    log.emit('speech_start', { clipId: 'ask' });
    log.emit('hand_off', { agentRunId: 'hand-off-1', text: 'turn it on' });
    log.emit('backend_request', { n: 1, agentRunId: 'hand-off-1' });
    expect(renderTimeline(buildTimeline(log.events))).toContain('NEVER answered');
  });
});
