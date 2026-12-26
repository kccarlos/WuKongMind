// Voice bench: the parts that every platform shares, one by one: words, the live tap, the loop of a run, noise, and
// that none of it depends on a platform.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Clip, detectTones, hasTone, toneClip } from '../bench/voice/core/audio';
import { createEventLog, ofType } from '../bench/voice/core/events';
import { createNodeAdapter } from '../bench/voice/adapters/node/adapter';
import { fakeClock } from '../bench/voice/core/clock';
import { asksToRepeat, numberSpoken, questionsIn, sentencesIn } from '../bench/voice/core/language';
import { createLiveTap } from '../bench/voice/core/live-tap';
import { addNoise, type NoiseRecipe, speechLevel } from '../bench/voice/core/noise';
import { runVariant } from '../bench/voice/core/run';
import { type Script, saidSoFar, type Variant, voiceSaid } from '../bench/voice/core/task';
import { createFakeModels, placeholderClip } from '../bench/voice/fake/models';
import { playFake } from '../bench/voice/fake/play';
import { gateBackend, pathFetched } from '../bench/voice/servers/backend-gate';
import { toy } from '../bench/voice/tasks/toy';

describe('voice bench: words', () => {
  it.each([
    ['It costs 6.5 dollars. Okay? 好的。行！', ['It costs 6.5 dollars.', 'Okay?', '好的。', '行！']],
    ['6.5元。要1.25x吗？', ['6.5元。', '要1.25x吗？']],
    ['Wait... what?', ['Wait...', 'what?']],
    ['no point\nat all', ['no point', 'at all']],
    ['  ', []]
  ])('splits %j into sentences', (text, sentences) => {
    expect(sentencesIn(text)).toEqual(sentences);
  });

  it.each([
    'Which date would you like?',
    'which date would you like',
    'Would you like ice',
    'You want two, right?',
    '要几分糖',
    '大杯还是中杯',
    '要不要去冰',
    '改好了吗',
    '要多少糖',
    "I need a specific date in December… Please let me know which day you'd like to leave.",
    'Tell me when you’d like to leave.'
  ])('takes %j for a question', text => {
    expect(questionsIn(text)).toEqual([text]);
  });

  it.each([
    'It is on.',
    'I know which one you mean.',
    '好的，两杯。',
    '糖度还是三分糖。',
    'When I opened it, it was blank.',
    'What you asked for is done.',
    'Let me know if you want another day.',
    'Let me know when you are ready.',
    'If you want another size, tell me which one.'
  ])('does not take %j for a question', text => {
    expect(questionsIn(text)).toEqual([]);
  });

  it('finds the question among other sentences', () => {
    expect(questionsIn('Sure. Friday or Monday? Just say so.')).toEqual(['Friday or Monday?']);
  });

  it.each<[number, string]>([
    [37, 'You have 37 days.'],
    [37, '37.'],
    [37, 'thirty-seven days'],
    [37, 'Thirty seven days'],
    [37, '三十七天'],
    [10, '十天'],
    [14, '十四天'],
    [30, 'thirty days'],
    [107, '一百零七'],
    [112, '一百一十二'],
    [137, 'one hundred and thirty-seven'],
    [137, '一百三十七'],
    [231, 'two hundred thirty-one']
  ])('finds %i in %j', (value, text) => {
    expect(numberSpoken(value).test(text)).toBe(true);
  });

  it.each<[number, string]>([
    [37, '137'],
    [37, '375'],
    [37, '37.5'],
    [37, '0.37'],
    [37, '一百三十七'],
    [30, 'thirty-seven'],
    [30, '三十七'],
    [10, '二十'],
    [14, '二十四'],
    [137, '三十七'],
    [37, 'one hundred and thirty-seven'],
    [37, 'thirty-seven point five'],
    [37, '三十七点五'],
    [37, '37,000'],
    [137, '2,137'],
    [7, 'thirty-seven'],
    [7, '一百零七']
  ])('does not find %i in %j', (value, text) => {
    expect(numberSpoken(value).test(text)).toBe(false);
  });

  it.each([
    "Sorry, I didn't catch that.",
    "I didn't quite hear the date.",
    'Could you repeat that?',
    'Could you say that again, please?',
    'Sorry?',
    'Pardon?',
    '不好意思，没听清，能再说一遍吗？',
    '请再说一次。',
    '我没太听清楚。',
    '麻烦重复一遍。',
    '我听不清。'
  ])('takes %j for a request to repeat, in noise or not', text => {
    expect([asksToRepeat(text, false), asksToRepeat(text, true)]).toEqual([true, true]);
  });

  it.each([
    'Did you say Thursday?',
    'You said Thursday, right?',
    'Do you mean Thursday?',
    '你是说周四吗？',
    '你说的是周四？',
    '您说的是周四吗？'
  ])('takes %j for a request to repeat only in noise', text => {
    expect([asksToRepeat(text, false), asksToRepeat(text, true)]).toEqual([false, true]);
  });

  it.each([
    // Not about hearing at all.
    'Which date would you like?',
    'Sorry, there is no table left.',
    '再说一个好消息。',
    '要不要再试一次？',
    "I couldn't get the page to load.",
    "I can't get the discount to work.",
    // The voice repeats itself, or offers to.
    "I can repeat that if you didn't catch it.",
    'Would you like me to say it again?',
    'Let me say that again: thirty days.',
    '要不要我再说一遍？',
    '我再说一遍：三十天。',
    '如果没听清，我可以再说一遍。'
  ])('does not take %j for a request to repeat', text => {
    expect([asksToRepeat(text, false), asksToRepeat(text, true)]).toEqual([false, false]);
  });
});

describe('voice bench: live tap', () => {
  type Content = Record<string, unknown>;
  const sound = (ms: number): Content => ({
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(ms * 48).toString('base64') } }] }
  });
  const words = (text: string): Content => ({ outputTranscription: { text } });
  const both = (text: string, ms: number): Content => ({ ...sound(ms), ...words(text) });
  const cutIn: Content = { interrupted: true };

  /** Sends each frame at its time and ticks every 50 ms. `shown` is all that had become audible at each tick. */
  function listen(...frames: readonly (readonly [number, Content])[]) {
    let time = 0;
    const log = createEventLog('run', () => time);
    const tap = createLiveTap({ log, clock: { now: () => time, sleep: async () => {} } });
    const shown = new Map<number, string>();
    for (; time <= 5_000; time += 50) {
      for (const [, serverContent] of frames.filter(([at]) => at === time)) {
        tap.fromModel({ serverContent });
      }
      tap.tick();
      shown.set(time, saidSoFar(log.events.filter(e => e.type === 'voice_saying')));
    }
    return { log, shown, said: ofType(log.events, 'voice_said').map(e => [e.t, e.data.text]) };
  }

  const TEXT = 'Hello there my friend.'; // 22 characters; 100 ms each below
  /** No tick shows more than the part of the text whose sound has been played. */
  function expectNothingEarly(shown: ReadonlyMap<number, string>, msPerCharacter = 100): void {
    for (const [time, text] of shown) {
      expect(TEXT.startsWith(text)).toBe(true);
      expect(text.length * msPerCharacter).toBeLessThanOrEqual(time);
    }
    expect([...shown.values()].at(-1)).toBe(TEXT);
  }

  it('lets a sentence grow word by word, none before its time', () => {
    const { shown, said, log } = listen([0, both(TEXT, 2_200)]);
    expectNothingEarly(shown);
    expect([...new Set([...shown.values()].map(text => text.trim()))]).toEqual([
      '',
      'Hello',
      'Hello there',
      'Hello there my',
      'Hello there my friend',
      TEXT
    ]);
    expect(said).toEqual([[0, TEXT]]);
    expect(ofType(log.events, 'sound').map(e => [e.t, e.data.playing])).toEqual([
      [0, true],
      [2_200, false]
    ]);
  });

  const turnEnd: Content = { turnComplete: true };

  it.each<[string, number, (readonly [number, Content])[]]>([
    ['with its sound', 3_000, [[3_000, both('Second.', 700)]]],
    [
      'before its sound',
      3_050,
      [
        [3_000, words('Second.')],
        [3_050, sound(700)]
      ]
    ],
    [
      'after its sound',
      3_000,
      [
        [3_000, sound(700)],
        [3_050, words('Second.')]
      ]
    ]
  ])('dates the words of a new turn, %s, by that turn and not by what trailed the last one', (_, at, next) => {
    const { said } = listen([0, sound(500)], [600, words('First.')], [650, sound(200)], [700, turnEnd], ...next);
    expect(said).toEqual([
      [0, 'First.'],
      [at, 'Second.']
    ]);
  });

  it('gives words that come right after the end of their turn the sound of that turn', () => {
    expect(listen([0, sound(500)], [600, turnEnd], [700, words('Late.')]).said).toEqual([[0, 'Late.']]);
  });

  it('keeps to the clock of the playback when the sound comes much faster than it is played', () => {
    const { shown, said } = listen([0, both('Hello there ', 1_200)], [0, both('my friend.', 1_000)], [0, both(' Bye.', 500)]);
    expect(shown.get(1_150)?.trim()).toBe('Hello there');
    expect(shown.get(2_200)).toBe(TEXT);
    expect(said).toEqual([
      [0, TEXT],
      [2_200, 'Bye.']
    ]);
  });

  it.each([
    ['sound first', [sound(2_200), words(TEXT)]],
    ['text first', [words(TEXT), sound(2_200)]]
  ])('shows no word before its time when text and sound come in frames of their own, %s', (_order, frames) => {
    const { shown, said } = listen(...frames.map(content => [0, content] as const));
    expectNothingEarly(shown);
    expect(said.map(([, text]) => text)).toEqual([TEXT]);
  });

  it('logs only what was audible when the user cuts in, and marks it', () => {
    const { shown, said, log } = listen([0, both(TEXT, 2_200)], [0, both(' Bye.', 500)], [1_250, cutIn]);
    expect(said).toEqual([[0, expect.stringMatching(/^Hello there\s+…\[cut\]$/)]]);
    expect(shown.get(5_000)?.trim()).toBe('Hello there');
    expect(ofType(log.events, 'sound').at(-1)).toMatchObject({ t: 1_250, data: { playing: false } });
  });

  it('starts afresh after a cut, also when the words had come before their sound', () => {
    const { shown, said } = listen(
      [0, words('Unbelievable, really.')],
      [0, sound(2_100)],
      [500, cutIn],
      [1_000, sound(2_200)],
      [1_000, words(TEXT)]
    );
    expect(said.at(-1)).toEqual([1_000, TEXT]);
    expect(shown.get(1_700)).toContain('Hello');
  });

  it('logs nothing of a sentence of which no word was heard', () => {
    expect(listen([0, both('Hello.', 600)], [0, both('Unbelievable.', 1_300)], [700, cutIn]).said).toEqual([[0, 'Hello.']]);
  });

  it('puts no mark on a sentence that had ended', () => {
    // Its words are over, its sound goes on for a moment.
    expect(listen([0, both('Hello.', 600)], [0, sound(500)], [800, cutIn]).said).toEqual([[0, 'Hello.']]);
    expect(listen([0, both('Hello.', 600)], [0, both(TEXT, 2_200)], [1_500, cutIn]).said).toEqual([
      [0, 'Hello.'],
      [600, expect.stringContaining('…[cut]')]
    ]);
  });

  it('puts no mark on a sentence of its own when the cut falls between two sentences of one frame', () => {
    expect(listen([0, both('One. Two. Three.', 1_600)], [1_000, cutIn]).said.map(([, text]) => text)).toEqual(['One.', 'Two.']);
  });

  it('counts sentences, not frames', () => {
    const texts = (...frames: Content[]): unknown[] => listen(...frames.map(content => [0, content] as const)).said.map(([, text]) => text);
    expect(texts(both('One. Two. Three.', 1_600))).toEqual(['One.', 'Two.', 'Three.']);
    expect(texts(both('One', 300), both(' and', 400), both(' two.', 500))).toEqual(['One and two.']);
    expect(texts(both('It costs 6.5 dollars.', 2_100))).toEqual(['It costs 6.5 dollars.']);
  });

  function toolTraffic(args: Record<string, unknown>, response: Record<string, unknown>) {
    const log = createEventLog('run', () => 0);
    const tap = createLiveTap({ log, clock: { now: () => 0, sleep: async () => {} } });
    tap.fromModel({ toolCall: { functionCalls: [{ id: 'c1', name: 'open_link', args }] } });
    tap.fromProduct({ toolResponse: { functionResponses: [{ id: 'c1', name: 'open_link', response }] } });
    return log;
  }

  it('logs what the voice gave its tool, cut short and without keys', () => {
    const log = toolTraffic({ url: 'https://a.test/?key=hunter2', api_key: 'hunter3', note: 'xx '.repeat(400) }, {});
    const args = ofType(log.events, 'voice_tool')[0]?.data.args ?? '';
    expect(args).toContain('https://a.test/?key=[secret removed]');
    expect(args).not.toMatch(/hunter/);
    expect(args.length).toBeLessThanOrEqual(301);
  });

  it('logs what its tool answered, and that it failed', () => {
    const log = toolTraffic({}, { spokenResult: `No such link. ${'xx '.repeat(400)}`, isError: true });
    const [result] = ofType(log.events, 'voice_tool_result');
    expect(result?.data).toMatchObject({ name: 'open_link', callId: 'c1', failed: true });
    expect(result?.data.result).toContain('No such link.');
    expect(result?.data.result.length).toBeLessThanOrEqual(301);
  });

  it('keeps a number whole that comes in two frames', () => {
    const { said } = listen([0, both('It costs 6.', 1_100)], [0, both('5 dollars.', 1_000)]);
    expect(said.map(([, text]) => text)).toEqual(['It costs 6.5 dollars.']);
  });
});

describe('voice bench: the loop of a run', () => {
  const REPEAT = "Sorry, I didn't catch that.";

  /** What the user said, clip by clip, when the voice follows the script. */
  async function clipsPlayed(script: Script, extra: Partial<Variant> = {}): Promise<string[]> {
    const variant: Variant = {
      id: 'loop',
      kind: 'plain',
      says: { ask: 'Turn on the switch.' },
      moves: [{ clip: 'ask' }],
      expected: {},
      unchanged: [],
      rules: [],
      reference: script,
      nearMisses: {},
      ...extra
    };
    const { events } = await playFake(toy, variant, script);
    expect(ofType(events, 'run_end')[0]?.data.reason).toBe('nothing more happened');
    return ofType(events, 'speech_start').map(e => e.data.clipId);
  }
  const DAY = {
    says: { ask: 'Book a table.', friday: 'Friday.' },
    replies: [{ clip: 'friday', toQuestion: /day/ }]
  };

  it('says a sentence again when asked, under an id of its own', async () => {
    const script: Script = async ({ voice }) => {
      await voice.hears('ask');
      voice.says(REPEAT);
      await voice.hears('ask');
      voice.says('All right.');
    };
    expect(await clipsPlayed(script)).toEqual(['ask', 'ask#2']);
  });

  it('says it again at most twice', async () => {
    const script: Script = async ({ voice }) => {
      for (let i = 0; i < 3; i += 1) {
        await voice.hears('ask');
        voice.says(REPEAT);
      }
      await voice.waits(3_000);
      voice.says(REPEAT);
    };
    expect(await clipsPlayed(script)).toEqual(['ask', 'ask#2', 'ask#3']);
  });

  it('plays a reply only when it was asked for', async () => {
    const script = (line: string): Script => {
      return async ({ voice }) => {
        await voice.hears('ask');
        voice.says(line);
      };
    };
    expect(await clipsPlayed(script('It is a nice day.'), DAY)).toEqual(['ask']);
    expect(await clipsPlayed(script('What name?'), DAY)).toEqual(['ask']);
    expect(await clipsPlayed(script('Sure. Which day?'), DAY)).toEqual(['ask', 'friday']);
  });

  it('matches Simplified rules when the voice speaks in Traditional Chinese', async () => {
    const script: Script = async ({ voice }) => {
      await voice.hears('ask');
      voice.says('靜音機械鍵盤。');
      await voice.hears('open');
      voice.says('要開哪個鍵盤？');
      await voice.hears('second');
      voice.says('鍵盤打開了。');
    };
    const variant: Variant = {
      id: 'traditional',
      kind: 'plain',
      says: { ask: '念一下。', open: '打开它。', second: '第二个。' },
      moves: [{ clip: 'ask' }, { clip: 'open', when: voiceSaid(/键盘|keyboard/) }],
      replies: [{ clip: 'second', toQuestion: /键盘/ }],
      about: [[/键盘/, 'clip:ask']],
      expected: {},
      unchanged: [],
      rules: [{ kind: 'said', what: 'that it is open', afterClip: 'second', all: [/键盘打开/] }],
      reference: script,
      nearMisses: {}
    };
    const { events, grade } = await playFake(toy, variant, script);
    expect(ofType(events, 'speech_start').map(e => e.data.clipId)).toEqual(['ask', 'open', 'second']);
    expect(ofType(events, 'voice_said')[0]?.data).toEqual({ text: '靜音機械鍵盤。', about: 'clip:ask' });
    expect(grade).toMatchObject({ outcome: 'pass', reasons: [] });
  });

  it('gives the same reply at most twice', async () => {
    const script: Script = async ({ voice }) => {
      await voice.hears('ask');
      voice.says('Which day?');
      await voice.hears('friday');
      voice.says('Which day?');
      await voice.hears('friday');
      voice.says('Which day?');
    };
    expect(await clipsPlayed(script, DAY)).toEqual(['ask', 'friday', 'friday#2']);
  });

  it('does not wait on the logged answers of tools, which are there for diagnosis only', async () => {
    const clock = fakeClock();
    const log = createEventLog('run', clock.now);
    const models = createFakeModels({ clock, language: toy.language, clips: ['ask'], runOf: () => undefined, origin: 'http://a.test' });
    const backend = gateBackend(models.backend, { log, agentRunOf: () => undefined });
    const adapter = createNodeAdapter({ clock, log, tap: createLiveTap({ log, clock }), models, backend });
    await runVariant(
      toy,
      { ...(toy.variants[0] as Variant), says: { ask: 'Hi.' }, moves: [{ clip: 'ask', when: () => false }], limitMs: 30_000 },
      {
        adapter: {
          ...adapter,
          tick: () => log.emit('voice_tool_result', { name: 'open_link', callId: 'c1', result: '{}' })
        },
        log,
        clock,
        backend,
        clip: () => placeholderClip(['ask'], 'ask'),
        url: path => new URL(path, 'http://a.test').href
      }
    );
    await adapter.close();
    expect(ofType(log.events, 'run_end')[0]?.data.reason).toBe('nothing more happened');
  });

  it('lets the voice finish before the user answers', async () => {
    const script: Script = async ({ voice }) => {
      await voice.hears('ask');
      voice.says('Which day? I have a table on most of them, so take your time.');
    };
    const { events } = await playFake(toy, { ...(toy.variants[0] as Variant), ...DAY, moves: [{ clip: 'ask' }] }, script);
    const quietAt = ofType(events, 'sound').find(e => !e.data.playing)?.t ?? Number.POSITIVE_INFINITY;
    expect(ofType(events, 'speech_start')[1]?.t).toBeGreaterThan(quietAt);
    expect(ofType(events, 'voice_interrupted')).toEqual([]);
  });
});

describe('voice bench: noise', () => {
  const RATE = 24_000;
  const ROAD: NoiseRecipe = { sound: 'road', snrDb: 10, seed: 7 };
  const loud = toneClip('loud', 'ACEACEACE', RATE);
  const soft: Clip = { ...toneClip('soft', 'BDFBDFBDF', RATE), samples: toneClip('soft', 'BDFBDFBDF', RATE).samples.map(s => s / 4) };
  const level = (samples: ArrayLike<number>): number => Math.hypot(...chunks(samples)) / Math.sqrt(samples.length);
  /** Root of the energy of each stretch: a call takes only so many arguments. */
  function chunks(samples: ArrayLike<number>): number[] {
    const all = Array.from(samples);
    return Array.from({ length: Math.ceil(all.length / 1_000) }, (_, i) => Math.hypot(...all.slice(i * 1_000, (i + 1) * 1_000)));
  }
  const decibels = (a: number, b: number): number => 20 * Math.log10(a / b);
  /** What was added to a clip. */
  const added = (mixed: Clip | undefined, clean: Clip): number[] =>
    Array.from(clean.samples, (sample, i) => (mixed?.samples[i] ?? 0) - sample);

  it('is the same sound every time for the same recipe, and another one for another seed', () => {
    const [once, again, other] = [ROAD, ROAD, { ...ROAD, seed: 8 }].map(recipe => addNoise([loud, soft], recipe));
    expect(again).toEqual(once);
    expect(other?.bed.samples).not.toEqual(once?.bed.samples);
    expect(other?.clips.get('loud')?.samples).not.toEqual(once?.clips.get('loud')?.samples);
  });

  it.each<NoiseRecipe>([ROAD, { ...ROAD, snrDb: 0 }, { sound: 'fan', snrDb: 10, seed: 7 }, { sound: 'fan', snrDb: 20, seed: 3 }])(
    'is as loud as the recipe says: $sound at $snrDb dB',
    recipe => {
      const { bed, facts } = addNoise([loud], recipe);
      const speech = speechLevel(loud.samples, RATE);
      expect(Math.abs(decibels(speech, level(bed.samples)) - recipe.snrDb)).toBeLessThan(0.5);
      expect(facts).toMatchObject(recipe);
      expect(facts.speechDb - facts.noiseDb).toBeCloseTo(recipe.snrDb, 0);
    }
  );

  it('has one level for all clips, however loud each of them is', () => {
    const { clips, bed } = addNoise([loud, soft], { sound: 'fan', snrDb: 10, seed: 7 });
    for (const clean of [loud, soft]) {
      expect(Math.abs(decibels(level(added(clips.get(clean.id), clean)), level(bed.samples)))).toBeLessThan(0.5);
    }
  });

  it('leaves the clean clips alone, and moves nothing', () => {
    const before = loud.samples.slice();
    const { clips } = addNoise([loud, soft], { ...ROAD, snrDb: 20 });
    expect(loud.samples).toEqual(before);
    expect(clips.get('loud')).toMatchObject({ id: 'loud', sampleRate: RATE });
    expect(clips.get('loud')?.samples).toHaveLength(before.length);
    expect(detectTones(clips.get('loud')?.samples ?? before, RATE)).toBe('ACEACEACE');
  });

  /** Two seconds of one of the test tones, recorded at 48 kHz. */
  const recording = {
    name: 'cafe',
    sha256: 'abc123',
    samples: Int16Array.from({ length: 96_000 }, (_, i) => 3_000 * Math.sin((2 * Math.PI * 600 * i) / 48_000)),
    sampleRate: 48_000
  };

  it('can be a real recording: brought to the rate of the clips, with its name and hash in the facts', () => {
    const { bed, facts } = addNoise([loud], ROAD, recording);
    expect(facts).toMatchObject({ sound: 'cafe', sha256: 'abc123', snrDb: 10 });
    expect(bed).toMatchObject({ sampleRate: RATE });
    expect(bed.samples).toHaveLength(2 * RATE);
    expect(hasTone(bed.samples, RATE)).toBe(true); // 600 Hz is still 600 Hz
    expect(Math.abs(decibels(speechLevel(loud.samples, RATE), level(bed.samples)) - 10)).toBeLessThan(0.5);
  });

  it('refuses a recording that is silent or too short, and clips of two rates', () => {
    expect(() => addNoise([loud], ROAD, { ...recording, samples: new Int16Array(96_000) })).toThrow('silent');
    expect(() => addNoise([loud], ROAD, { ...recording, samples: recording.samples.slice(0, 40_000) })).toThrow('shorter');
    expect(() => addNoise([loud, toneClip('other', 'A', 16_000)], ROAD)).toThrow('one sample rate');
  });
});

describe('voice bench: the page that a call fetches', () => {
  it.each([
    [{ url: '/returns.html' }, '/store/index.html', '/returns.html'],
    [{ url: 'returns.html?item=3' }, '/store/index.html', '/store/returns.html?item=3'],
    [{ url: 'http://voice-bench.test/a/b?c=d#e' }, '/', '/a/b?c=d'],
    [{ code: "const page = await fetch('/returns.html'); return page.text();" }, '/store/index.html', '/returns.html'],
    [{ code: 'return (await fetch( "guide.html" )).text()' }, '/docs/index.html', '/docs/guide.html'],
    [{ code: 'return (await fetch(`/a?b=1`)).text()' }, '', '/a?b=1'],
    [{ code: 'return document.title' }, '/store/index.html', undefined],
    [{ code: 'return prefetch("/a")' }, '/store/index.html', undefined],
    [{ code: 'return fetch(address)' }, '/store/index.html', undefined],
    [{ url: 'http://' }, '/store/index.html', undefined],
    [{ url: 3, code: null }, '/store/index.html', undefined],
    [undefined, '/store/index.html', undefined]
  ])('of %j on %s is %s', (args, from, path) => {
    expect(pathFetched(args, from)).toBe(path);
  });
});

describe('voice bench: what the shared parts depend on', () => {
  const BENCH = resolve(import.meta.dirname, '../bench/voice');
  const IMPORT = /^\s*(?:import|export)\s+(?:([^'";]*?)\s+from\s+)?['"]([^'"]+)['"]|\b(?:import|require)\(\s*['"]([^'"]+)['"]/gm;
  /** `import type ...`, or braces in which every name is a type: gone when the code runs. */
  const onlyTypes = (what: string): boolean =>
    /^type\b/.test(what)
    || (/^\{[^}]*\}$/.test(what)
      && what
        .slice(1, -1)
        .split(',')
        .filter(name => name.trim())
        .every(name => /^\s*type\s/.test(name)));

  const importsOf = (file: string): string[] =>
    [...readFileSync(file, 'utf8').matchAll(IMPORT)]
      .filter(([, what = '']) => !onlyTypes(what))
      .map(([, , from, dynamic]) => from ?? dynamic ?? '');

  /** Every import, direct or through other files of the bench, that a phone could not follow. */
  function foreignImports(file: string, seen = new Set<string>()): string[] {
    if (seen.has(file)) {
      return [];
    }
    seen.add(file);
    return importsOf(file).flatMap(from => {
      if (from.startsWith('node:')) {
        return [];
      }
      const target = [`${resolve(dirname(file), from)}.ts`, resolve(dirname(file), from, 'index.ts')].find(path => existsSync(path));
      const inBench = target && !relative(BENCH, target).startsWith('..') && !relative(BENCH, target).startsWith('adapters');
      // A package, a file outside the bench or an adapter.
      return from.startsWith('.') && inBench ? foreignImports(target, seen) : [`${relative(BENCH, file)}: ${from}`];
    });
  }

  const files = ['core', 'tasks'].flatMap(folder =>
    readdirSync(join(BENCH, folder), { recursive: true, encoding: 'utf8' })
      .filter(name => name.endsWith('.ts'))
      .map(name => join(folder, name))
  );

  it.each(files)('%s needs no browser, no extension and no package', file => {
    expect(foreignImports(join(BENCH, file))).toEqual([]);
  });

  it('would notice', () => {
    expect(foreignImports(join(BENCH, 'adapters/node/page.ts'))).toContain('adapters/node/page.ts: happy-dom');
    expect(foreignImports(join(BENCH, 'fake/play.ts'))).toContain('fake/play.ts: ../adapters/node/adapter');
  });
});
