// Voice bench: what the diagnosis commands do. Kept apart from cli.ts, which only teaches Node to load it.
//
// A run is a log and whatever lies next to it. Only the log `x.jsonl` is needed.
//   x.user.wav, x.voice.wav   the sound, see recorder.ts
//   x.grade.json              the grade, or results.json of a whole trial (see trial/)
//   x.clips/<clip>.wav        the clips with their <clip>.words.json, or only the words of all clips in x.words.json
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseWav } from '../core/audio';
import { type BenchEvent, ofType, readLog } from '../core/events';
import type { Grade } from '../core/grade';
import { type ClipWords, parseWords, TONE_TOOL, wordsInRun } from '../core/words';
import { listen, type ListenInput, type ListenResult } from './listen';
import { toChromeTrace } from './perfetto';
import { recordingPaths } from './recorder';
import { commandAligner, commandTranscriber } from './speech-tools';
import { buildTimeline, renderAround, renderTimeline, type Timeline } from './timeline';
import { appendEntry, HELPED, type Helped, readEntries, renderToolReport } from './tool-log';

export interface Surroundings {
  readonly print: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => Date;
}

export const USAGE = `Voice bench diagnosis. Read test/bench/voice/diagnose/GUIDE.md first.

  timeline <run.jsonl> [--around <clip>] [--seconds 3]
      Everything that happened, in order, as text. With --around: word by word, from the end of that clip.
  perfetto <run.jsonl> [--out trace.json]
      The same as a trace file for ui.perfetto.dev or trace_processor.
  listen <run.jsonl> [--from ms --to ms] [--png picture.png]
      The sound that was sent and came back: numbers, damage, who talked over whom, and a picture.
  listen <clip.wav> [--png picture.png]
      The same for one file. Uses <clip>.words.json if there is one.
      Options: --transcriber "<command>" --language zh|en   words from your own local speech recogniser
               --who <name>                                 who is asking, for the tool log
  align <clip.wav> --text "<what is said>" --language zh|en --aligner "<command>"
      Writes <clip>.words.json with your own local aligner. The contract is in speech-tools.ts.
  try-log verdict --run <run> --helped yes|partly|no --why "<...>" --found "<the cause>" [--who <name>]
  try-log report
      Whether "listen" was of any use. Please leave a verdict for every run you used it on.
  example --out <folder>
      Writes the run of the worked example in GUIDE.md.
  planted --out <folder> --truth <file> [--seed 1]
      Writes runs with planted faults, in mixed order, and the answers to a separate file.

  --clips <folder>  where the clips and their word times are, if not in <run>.clips
  The tool log is VOICE_BENCH_TOOL_LOG or test-results/voice-bench/tool-log.jsonl.
`;

/** The caller did something wrong; the message says what. */
class UsageError extends Error {}

interface Run {
  readonly path: string;
  readonly events: readonly BenchEvent[];
  readonly sidecars: readonly ClipWords[];
  readonly zero: number;
}

function wordsNextTo(wavPath: string): ClipWords | undefined {
  const path = wavPath.replace(/\.wav$/, '.words.json');
  if (!existsSync(path)) {
    return undefined;
  }
  const { samples, sampleRate } = parseWav(readFileSync(wavPath));
  return parseWords(readFileSync(path, 'utf8'), (samples.length * 1000) / sampleRate);
}

function readRun(path: string, clips = path.replace(/\.jsonl$/, '.clips')): Run {
  const events = readLog(path);
  const all = path.replace(/\.jsonl$/, '.words.json');
  const files = existsSync(clips) ? readdirSync(clips).filter(name => name.endsWith('.wav')) : [];
  const together = existsSync(all) ? (JSON.parse(readFileSync(all, 'utf8')) as unknown[]) : [];
  return {
    path,
    events,
    sidecars:
      files.length > 0
        ? files.flatMap(name => wordsNextTo(join(clips, name)) ?? [])
        : together.map(words => parseWords(JSON.stringify(words))),
    zero: ofType(events, 'run_start')[0]?.t ?? 0
  };
}

function gradeOf(path: string): Grade | undefined {
  const own = path.replace(/\.jsonl$/, '.grade.json');
  if (existsSync(own)) {
    return JSON.parse(readFileSync(own, 'utf8')) as Grade;
  }
  const trial = join(dirname(path), 'results.json');
  const runs = existsSync(trial) ? ((JSON.parse(readFileSync(trial, 'utf8')) as { runs?: (Grade & { id: string })[] }).runs ?? []) : [];
  return runs.find(run => run.id.replace('/', '-') === basename(path, '.jsonl'));
}

async function timelineOf(run: Run): Promise<Timeline> {
  const grade = gradeOf(run.path);
  const [taskId, variantId] = (ofType(run.events, 'run_start')[0]?.data.task ?? '').split('/');
  // What the user says is written in the task. A log from an older set of tasks still has a timeline.
  const { TASKS } = await import('../tasks/index');
  const variant = TASKS.find(task => task.id === taskId)?.variants.find(each => each.id === variantId);
  return buildTimeline(run.events, {
    sidecars: run.sidecars,
    ...(grade ? { grade } : {}),
    ...(variant ? { says: variant.says } : {}),
    ...(variant?.noise ? { quietTwin: `${taskId}/${variant.noise.quiet}` } : {})
  });
}

/** What of a run is worth a mark in the picture. */
function marksOf({ events, zero }: Run): { at: number; text: string }[] {
  // In a quiet run the picture shows where a clip ends. In noise it does not.
  const isNoisy = events.some(event => event.type === 'noise');
  return events.flatMap(event => {
    const text =
      event.type === 'speech_start'
        ? `clip "${event.data.clipId}" starts`
        : event.type === 'speech_end' && isNoisy
          ? `clip "${event.data.clipId}" ends`
          : event.type === 'hand_off'
            ? `${event.data.agentRunId} starts`
            : event.type === 'hand_off_cancelled'
              ? 'cancel'
              : event.type === 'voice_interrupted'
                ? 'the model was interrupted'
                : event.type === 'briefing'
                  ? 'a result is handed to the voice'
                  : undefined;
    return text ? [{ at: event.t - zero, text }] : [];
  });
}

/** When the user spoke, in ms from the start of the run. */
const spokenIn = ({ events, zero }: Run): { start: number; end: number }[] =>
  ofType(events, 'speech_start').flatMap(({ t, data }) => {
    const end = ofType(events, 'speech_end').find(e => e.data.clipId === data.clipId)?.t;
    return end === undefined ? [] : [{ start: t - zero, end: end - zero }];
  });

const sourceOf = (sidecars: readonly ClipWords[]): string =>
  [
    ...new Set(
      sidecars.map(words =>
        words.tool === TONE_TOOL
          ? 'tone letters of placeholder clips, not real words'
          : `${words.source}${words.tool ? `, ${words.tool}` : ''}`
      )
    )
  ].join('; ');

type Values = Readonly<Record<string, string | undefined>>;

const numberOf = (values: Values, name: string): number | undefined => {
  const text = values[name];
  if (text === undefined) {
    return undefined;
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    throw new UsageError(`--${name} needs a number, got "${text}"`);
  }
  return value;
};

const languageOf = (values: Values): 'zh' | 'en' => {
  if (values.language !== 'zh' && values.language !== 'en') {
    throw new UsageError('--language must be zh or en');
  }
  return values.language;
};

const lineOf = (name: string, path: string): ListenInput['lines'][0] => ({ name, ...parseWav(readFileSync(path)) });

async function listenTo(file: string, values: Values): Promise<ListenResult> {
  const [from, to] = [numberOf(values, 'from'), numberOf(values, 'to')];
  const part = { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
  const heard = async (wav: string): Promise<ListenInput['words']> => {
    if (!values.transcriber) {
      return undefined;
    }
    const words = await commandTranscriber(values.transcriber).transcribe(wav, languageOf(values));
    return { list: words.words, source: `heard by ${words.tool ?? values.transcriber}; it can mishear` };
  };
  const given = <T>(name: string, value: T | undefined): Record<string, T> => (value === undefined ? {} : { [name]: value });

  if (file.endsWith('.wav')) {
    const known = wordsNextTo(file);
    const words = (await heard(file)) ?? (known ? { list: known.words, source: sourceOf([known]) } : undefined);
    return listen({ lines: [lineOf(basename(file, '.wav'), file)], ...given('words', words), ...part });
  }
  const run = readRun(file, values.clips);
  const paths = recordingPaths(file);
  if (!existsSync(paths.user) || !existsSync(paths.voice)) {
    throw new UsageError(
      `this run has no recording (${basename(paths.user)} and ${basename(paths.voice)}); recording is off by default, see recorder.ts`
    );
  }
  const spoken = wordsInRun(run.events, run.sidecars).map(word => ({ ...word, start: word.start - run.zero, end: word.end - run.zero }));
  const words =
    (await heard(paths.user))
    ?? (spoken.length > 0
      ? { list: spoken, source: `where the clips' own word times say they are; ${sourceOf(run.sidecars)}` }
      : undefined);
  const facts = ofType(run.events, 'noise')[0]?.data;
  return listen({
    lines: [lineOf('the user', paths.user), lineOf('the voice', paths.voice)],
    events: marksOf(run),
    ...given('noise', facts && { facts, clips: spokenIn(run) }),
    ...given('words', words),
    ...part
  });
}

const TEXT_OPTIONS = [
  'around',
  'seconds',
  'out',
  'png',
  'from',
  'to',
  'transcriber',
  'language',
  'text',
  'aligner',
  'clips',
  'who',
  'run',
  'helped',
  'why',
  'found',
  'truth',
  'seed'
];

async function dispatch(args: readonly string[], { print, env, now }: Surroundings): Promise<void> {
  const { values: all, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: Object.fromEntries(TEXT_OPTIONS.map(name => [name, { type: 'string' as const }]))
  });
  const values = all as Values;
  const [command, file] = positionals;
  const need = (name: string): string => {
    const value = values[name];
    if (!value) {
      throw new UsageError(`${command} needs --${name}`);
    }
    return value;
  };
  const needFile = (): string => {
    if (!file || !existsSync(file)) {
      throw new UsageError(file ? `no such file: ${file}` : `${command} needs a file`);
    }
    return file;
  };
  const toolLog = env.VOICE_BENCH_TOOL_LOG ?? 'test-results/voice-bench/tool-log.jsonl';
  const who = values.who ?? env.VOICE_BENCH_WHO ?? 'unknown';
  const write = (path: string, content: string | Uint8Array): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };

  switch (command) {
    case 'timeline': {
      const timeline = await timelineOf(readRun(needFile(), values.clips));
      print(values.around ? renderAround(timeline, values.around, (numberOf(values, 'seconds') ?? 3) * 1000) : renderTimeline(timeline));
      return;
    }
    case 'perfetto': {
      const path = needFile();
      const out = values.out ?? path.replace(/\.jsonl$/, '.trace.json');
      write(out, JSON.stringify(toChromeTrace(await timelineOf(readRun(path, values.clips)))));
      print(`${out}\n`);
      return;
    }
    case 'listen': {
      const path = needFile();
      const { text, findings, draw } = await listenTo(path, values);
      const out = values.png ?? path.replace(/\.(?:jsonl|wav)$/, '.png');
      write(out, draw());
      appendEntry(toolLog, {
        kind: 'use',
        at: now().toISOString(),
        who,
        run: basename(path).replace(/\.(?:jsonl|wav)$/, ''),
        command: `listen ${args.slice(1).join(' ')}`,
        findings
      });
      print(
        `${text}PICTURE ${out}\nWas this of any use? try-log verdict --run ${basename(path).replace(/\.(?:jsonl|wav)$/, '')} --helped yes|partly|no --why "..." --found "..."\n`
      );
      return;
    }
    case 'align': {
      const path = needFile();
      const words = await commandAligner(need('aligner')).align(path, need('text'), languageOf(values));
      const out = path.replace(/\.wav$/, '.words.json');
      write(out, `${JSON.stringify({ ...words, clip: basename(path, '.wav') }, null, 2)}\n`);
      print(`${out}: ${words.words.length} words\n`);
      return;
    }
    case 'try-log': {
      if (file === 'report') {
        print(renderToolReport(readEntries(toolLog)));
        return;
      }
      if (file !== 'verdict') {
        throw new UsageError('try-log needs "verdict" or "report"');
      }
      const helped = need('helped');
      if (!(HELPED as readonly string[]).includes(helped)) {
        throw new UsageError(`--helped must be ${HELPED.join(', ')}`);
      }
      appendEntry(toolLog, {
        kind: 'verdict',
        at: now().toISOString(),
        who,
        run: need('run'),
        helped: helped as Helped,
        why: need('why'),
        found: need('found')
      });
      print('noted\n');
      return;
    }
    case 'example': {
      const { EXAMPLE, filesOf, playPlanted } = await import('./planted');
      const out = resolve(need('out'));
      for (const [path, content] of Object.entries(filesOf('example', await playPlanted(EXAMPLE)))) {
        write(join(out, path), content);
      }
      print(`${join(out, 'example.jsonl')}\n`);
      return;
    }
    case 'planted': {
      const { filesOf, PLANTED, playPlanted, shuffled } = await import('./planted');
      const [out, truthPath] = [resolve(need('out')), resolve(need('truth'))];
      if (truthPath.startsWith(`${out}/`)) {
        throw new UsageError('--truth must be outside --out, or the reader finds the answers');
      }
      const truth: Record<string, unknown> = {};
      for (const [i, fault] of shuffled(PLANTED, numberOf(values, 'seed') ?? 1).entries()) {
        const name = `run-${i + 1}`;
        for (const [path, content] of Object.entries(filesOf(name, await playPlanted(fault)))) {
          write(join(out, path), content);
        }
        truth[name] = { fault: fault.id, ...fault.truth };
      }
      write(truthPath, `${JSON.stringify(truth, null, 2)}\n`);
      print(`${Object.keys(truth).length} runs in ${out}; the answers are in ${truthPath}\n`);
      return;
    }
    default:
      throw new UsageError(command ? `unknown command "${command}"` : 'no command');
  }
}

/** Returns the exit code. */
export async function main(args: readonly string[], surroundings: Surroundings): Promise<number> {
  try {
    await dispatch(args, surroundings);
    return 0;
  } catch (error) {
    const isUsage = error instanceof UsageError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS');
    surroundings.print(`${(error as Error).message}\n${isUsage ? `\n${USAGE}` : ''}`);
    return isUsage ? 2 : 1;
  }
}
