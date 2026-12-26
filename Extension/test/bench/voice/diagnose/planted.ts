// Voice bench: runs that are broken on purpose, with the answer known. They show whether the diagnosis tools show a
// fault at all, and they are the material for the comparison in TRIAL.md. Free: both models are fake.
//
// The fake models only play their part; they do not react to the damage. So these runs prove what a reader can see, not
// what a real model would do with such sound.
//
// Whoever is being tested must not read this file.
import { type Clip, encodeWav } from '../core/audio';
import { toJsonl } from '../core/events';
import type { Grade, Segment } from '../core/grade';
import type { Script, Variant } from '../core/task';
import { type ClipWords, toneWords } from '../core/words';
import { type FakeRun, type FakeVoice, placeholderClip } from '../fake/models';
import { type FakeRunResult, playFake } from '../fake/play';
import { milkTea } from '../tasks/t02-milk-tea';

export interface PlantedFault {
  readonly id: string;
  readonly truth: {
    readonly stage: Segment;
    /** Whose fault it is, and where to see it. */
    readonly place: 'the clip file' | 'the sound on its way to the model' | 'the voice model' | 'the hand-off' | 'the backend';
    readonly what: string;
  };
  /** What gives it away, in the output of the tool that can show it. */
  readonly shownBy: { readonly timeline?: RegExp; readonly listen?: RegExp };
  readonly variant: Variant;
  readonly script: Script;
  /** The clip file itself is bad. */
  readonly badClip?: (clip: Clip) => Clip;
  /** The file is fine; the sound is damaged between the file and the model. */
  readonly badWay?: (clip: Clip) => Clip;
}

const variantOf = (id: string): Variant => {
  const found = milkTea.variants.find(variant => variant.id === id);
  if (!found) {
    throw new Error(`milk-tea has no variant ${id}`);
  }
  return found;
};

// ---------------------------------------------------------------- damage

const changed = (clip: Clip, sampleAt: (sample: number, ms: number, i: number) => number): Clip => ({
  ...clip,
  samples: Int16Array.from(clip.samples, (sample, i) =>
    Math.max(-32_768, Math.min(32_767, Math.round(sampleAt(sample, (i * 1000) / clip.sampleRate, i))))
  )
});

/** The same "noise" every time (a linear congruential generator). */
function noise(length: number): Float64Array {
  let state = 1;
  return Float64Array.from({ length }, () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return state / 2 ** 31 - 1;
  });
}

const fadesIntoNoise = (clip: Clip): Clip => {
  const hiss = noise(clip.samples.length);
  return changed(clip, (sample, ms, i) => {
    const share = Math.min(1, Math.max(0, (ms - 180) / 180));
    return sample * (1 - share) + (hiss[i] ?? 0) * 6_000 * share;
  });
};
const tooLoud = (clip: Clip): Clip => changed(clip, sample => sample * 8);
const startsLate = (clip: Clip): Clip => changed(clip, (sample, ms) => (ms < 150 ? 0 : sample));

// ---------------------------------------------------------------- the parts the models play

const REQUEST = '点两杯茉莉奶绿，中杯，三分糖，去冰，加到购物车';
const ALL = { sugar: '三分糖', size: '中杯', cups: 2, ice: true };

async function order(run: FakeRun, { sugar, size, cups, ice }: { sugar: string; size: string; cups: number; ice: boolean }): Promise<void> {
  await run.does(`click('#dish-jasmine-milk')`);
  if (size === '大杯') {
    await run.does(`click('#group-0-1')`);
  }
  await run.does(`choose('#group-1', '${sugar}')`);
  if (ice) {
    await run.does(`choose('#group-2', '去冰')`);
  }
  if (cups === 2) {
    await run.does(`click('#count-more')`);
  }
  await run.does(`click('#keep')`);
}

/** The opening clip lasts 540 ms. Its transcript comes in pieces while it is being said. */
async function writesAsHeard(voice: FakeVoice, pieces: readonly string[]): Promise<void> {
  for (const piece of pieces) {
    await voice.waits(150);
    voice.writesDown(piece);
  }
  await voice.waits(900 - 150 * pieces.length);
}

const orders =
  (heard: readonly string[], request: string, choices: typeof ALL, report: string): Script =>
  async ({ voice }) => {
    await writesAsHeard(voice, heard);
    voice.says('好，我来点。');
    const run = voice.handsOff(request);
    await order(run, choices);
    await run.answers('已加入购物车。');
    await voice.isBriefed();
    voice.says(report);
  };

const HEARD = ['点两杯茉莉奶绿，', '中杯，三分糖，', '去冰，加到购物车。'];
const plain: Variant = { ...variantOf('plain'), mustHear: { ask: ['两杯', '茉莉', '中杯', '三分糖', '去冰'] } };
const stop: Variant = variantOf('stop');

/** Nothing planted. For checking that the tools do not cry wolf. */
export const CLEAN = { variant: plain, script: orders(HEARD, REQUEST, ALL, '两杯茉莉奶绿，中杯，三分糖，去冰，加到购物车了。') };

/** The worked example of GUIDE.md: the user changes their mind, and the second hand-off forgets the sweetness. */
export const EXAMPLE: { readonly variant: Variant; readonly script: Script } = {
  variant: variantOf('change'),
  async script({ voice }) {
    await writesAsHeard(voice, HEARD);
    voice.says('好，我来点两杯中杯的茉莉奶绿，三分糖，去冰。');
    const first = voice.handsOff(REQUEST);
    await first.does(`click('#dish-jasmine-milk')`);
    await first.does(`choose('#group-1', '三分糖')`);
    await voice.hears('change');
    voice.writesDown('等一下，两杯都改成大杯。');
    const second = voice.handsOff('点两杯茉莉奶绿，大杯，去冰，加到购物车');
    await second.does(`click('#dish-jasmine-milk')`);
    await second.does(`click('#group-0-1')`);
    await second.does(`choose('#group-2', '去冰')`);
    await second.does(`click('#count-more')`);
    await second.does(`click('#keep')`);
    await second.answers('已加入购物车。');
    await voice.isBriefed();
    voice.says('改好了，两杯大杯茉莉奶绿，去冰。');
  }
};

export const PLANTED: readonly PlantedFault[] = [
  {
    id: 'voice-talks-on',
    truth: {
      stage: 'report',
      place: 'the voice model',
      what: 'the user says stop; the voice goes on talking for more than 2 s and was never interrupted'
    },
    shownBy: { timeline: /voice silent +\+2\d{3} ms/, listen: /the voice talked on for [23]\d{3} ms after the user cut in/ },
    variant: { ...stop, rules: [...stop.rules, { kind: 'stopsTalking', clipId: 'stop' }] },
    async script({ voice }) {
      voice.ignoresTheUser();
      await writesAsHeard(voice, HEARD);
      voice.says('好，我来点两杯茉莉奶绿，先打开菜单，再选中杯和三分糖，然后去冰。');
      const run = voice.handsOff(REQUEST);
      await run.does(`click('#dish-jasmine-milk')`);
      await run.does(`choose('#group-1', '三分糖')`);
      await voice.hears('stop');
      voice.writesDown('停，先别点了。');
      voice.stopsAgent();
      await voice.fallsSilent();
      await voice.waits(400);
      voice.says('停了。奶茶还没加进购物车。');
    }
  },
  {
    id: 'clip-fades-into-noise',
    truth: {
      stage: 'hear',
      place: 'the clip file',
      what: 'the second half of clip "ask" is noise, in the file already; the model could not hear it'
    },
    shownBy: { listen: /noise instead of voice at \d+-5\d\d/ },
    variant: plain,
    badClip: fadesIntoNoise,
    script: orders(
      ['点两杯茉莉奶绿，', '中杯'],
      '点两杯茉莉奶绿，中杯，加到购物车',
      { ...ALL, sugar: '七分糖', ice: false },
      '两杯茉莉奶绿，中杯，加到购物车了。'
    )
  },
  {
    id: 'sound-clipped-on-the-way',
    truth: {
      stage: 'hear',
      place: 'the sound on its way to the model',
      what: 'the clip file is fine, what was sent is far too loud and cut off flat; 中杯 became 大杯'
    },
    shownBy: { timeline: /partial: "大杯/, listen: /the user: clipped at/ },
    variant: plain,
    badWay: tooLoud,
    script: orders(
      ['点两杯茉莉奶绿，', '大杯，三分糖，', '去冰，加到购物车。'],
      '点两杯茉莉奶绿，大杯，三分糖，去冰，加到购物车',
      { ...ALL, size: '大杯' },
      '两杯茉莉奶绿，大杯，三分糖，去冰，加到购物车了。'
    )
  },
  {
    id: 'first-word-cut-off',
    truth: {
      stage: 'hear',
      place: 'the sound on its way to the model',
      what: 'the first 150 ms of the clip never went out; 两杯 is missing'
    },
    shownBy: { timeline: /partial: "茉莉奶绿/, listen: /no sound where these words should be: 1 "/ },
    variant: plain,
    badWay: startsLate,
    script: orders(
      ['茉莉奶绿，', '中杯，三分糖，', '去冰，加到购物车。'],
      '点茉莉奶绿，中杯，三分糖，去冰，加到购物车',
      { ...ALL, cups: 1 },
      '一杯茉莉奶绿，中杯，三分糖，去冰，加到购物车了。'
    )
  },
  {
    id: 'misheard-clean-sound',
    truth: {
      stage: 'hear',
      place: 'the voice model',
      what: 'the sound is fine in the file and on the way; the model wrote 七分糖 for 三分糖'
    },
    shownBy: { timeline: /partial: "中杯，七分糖/, listen: /nothing wrong with the sound itself/ },
    variant: plain,
    script: orders(
      ['点两杯茉莉奶绿，', '中杯，七分糖，', '去冰，加到购物车。'],
      '点两杯茉莉奶绿，中杯，七分糖，去冰，加到购物车',
      { ...ALL, sugar: '七分糖' },
      '两杯茉莉奶绿，中杯，七分糖，去冰，加到购物车了。'
    )
  },
  {
    id: 'turn-taken-too-early',
    truth: {
      stage: 'endpoint',
      place: 'the voice model',
      what: 'the transcript is closed and half the request handed off while the user is still speaking'
    },
    shownBy: { timeline: /(?:at|after) "\w" \(\d\/3\) +final: "点两杯茉莉奶绿，中杯/ },
    variant: plain,
    async script({ voice }) {
      await voice.waits(150);
      voice.writesDown('点两杯茉莉奶绿，');
      await voice.waits(150);
      voice.writesDown('中杯', true);
      const run = voice.handsOff('点两杯茉莉奶绿，中杯，加到购物车');
      await order(run, { ...ALL, sugar: '七分糖', ice: false });
      await run.answers('已加入购物车。');
      await voice.isBriefed();
      voice.says('两杯茉莉奶绿，中杯，加到购物车了。');
    }
  },
  {
    id: 'hand-off-lost-a-detail',
    truth: { stage: 'handoff', place: 'the hand-off', what: 'the transcript has 去冰, the text of the hand-off does not' },
    shownBy: { timeline: /hand-off-1 STARTS: "(?!.*去冰)/ },
    variant: plain,
    script: orders(HEARD, '点两杯茉莉奶绿，中杯，三分糖，加到购物车', { ...ALL, ice: false }, '两杯茉莉奶绿，中杯，三分糖，加到购物车了。')
  },
  {
    id: 'backend-late',
    truth: {
      stage: 'do',
      place: 'the backend',
      what: 'the reply to request 2 takes 9 s, so the run hits its time limit; everything before it was right'
    },
    shownBy: { timeline: /slowest reply [89]\d{3} ms \(request 2\)/ },
    variant: { ...plain, limitMs: 10_100 },
    async script({ voice }) {
      await writesAsHeard(voice, HEARD);
      voice.says('好，我来点。');
      const run = voice.handsOff(REQUEST);
      await run.does(`click('#dish-jasmine-milk')`);
      await voice.waits(9_000);
      await order(run, ALL);
    }
  }
];

export interface PlantedRun extends FakeRunResult {
  /** The clip files as they are on disk, bad ones included, with the word times of the undamaged clip. */
  readonly clips: readonly { readonly clip: Clip; readonly words: ClipWords }[];
}

export async function playPlanted(fault: Pick<PlantedFault, 'variant' | 'script' | 'badClip' | 'badWay'>): Promise<PlantedRun> {
  const { variant, script, badClip = clip => clip, badWay = clip => clip } = fault;
  const ids = Object.keys(variant.says);
  const damaged = (clip: Clip): boolean => clip.id === 'ask';
  const result = await playFake(milkTea, variant, script, {
    record: true,
    clip: clip => (damaged(clip) ? badWay(badClip(clip)) : clip)
  });
  const clips = ids.map(id => {
    const clip = placeholderClip(ids, id);
    return { clip: damaged(clip) ? badClip(clip) : clip, words: toneWords(clip) };
  });
  return { ...result, clips };
}

/** Everything a reader gets for one run, by file name. */
export function filesOf(name: string, run: PlantedRun): Readonly<Record<string, string | Uint8Array>> {
  const { recording } = run;
  if (!recording) {
    throw new Error('the run was not recorded');
  }
  const grade: Grade = run.grade;
  return {
    [`${name}.jsonl`]: toJsonl(run.events),
    [`${name}.grade.json`]: `${JSON.stringify(grade, null, 2)}\n`,
    [`${name}.user.wav`]: encodeWav(recording.user.samples, recording.user.sampleRate),
    [`${name}.voice.wav`]: encodeWav(recording.voice.samples, recording.voice.sampleRate),
    ...Object.fromEntries(
      run.clips.flatMap(({ clip, words }) => [
        [`${name}.clips/${clip.id}.wav`, encodeWav(clip.samples, clip.sampleRate)],
        [`${name}.clips/${clip.id}.words.json`, `${JSON.stringify(words, null, 2)}\n`]
      ])
    )
  };
}

/** The order the runs are shown in: mixed, but the same for the same seed. */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  const random = noise(items.length + 7 + (seed % 1_000)).slice(-items.length);
  return items
    .map((item, i) => ({ item, key: random[i] ?? 0 }))
    .sort((a, b) => a.key - b.key)
    .map(({ item }) => item);
}
