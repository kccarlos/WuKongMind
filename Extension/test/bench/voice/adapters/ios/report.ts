// Voice bench: the runs in the iPhone app as one file for machines and one short table for people. Three things are kept
// apart and never added up: how long it took, whether it was right, and how it stopped.
import { type Measures, type Spread, spread, type StopTimes } from '../../core/measure';
import { END_OF_TURN_MS } from '../../fake/models';

export interface IosRun {
  readonly task: string;
  readonly variant: string;
  readonly number: number;
  /** Which script played the models: the reference, or the name of another way to do it right. */
  readonly script: string;
  /** It only measures (probes.ts); its grade says nothing. */
  readonly probe?: boolean;
  readonly run: number;
  /** `error`: the bench itself broke. The other three are the grade, as it is. */
  readonly outcome: 'pass' | 'fail' | 'invalid' | 'error';
  readonly reasons: readonly string[];
  readonly segment?: string;
  /** Tools the script asked the voice for and the app's voice does not have. The run then says what the app cannot do. */
  readonly noSuchTool: readonly string[];
  readonly remarks: readonly string[];
  readonly measures?: Measures;
  readonly seconds: number;
}

export interface IosVariant {
  readonly task: string;
  readonly variant: string;
  readonly script: string;
  readonly runs: number;
  /** `no counterpart`: the script needs a tool that the app's voice does not have. Never a pass, whatever the grade. */
  readonly verdict: 'only measured' | 'pass' | 'fail' | 'invalid' | 'error' | 'no counterpart' | 'differs';
  readonly outcomes: readonly string[];
  readonly reasons: readonly string[];
  /** Of each clip, from its last word. */
  readonly latency: readonly ({ readonly clip: string } & Readonly<
    Record<'firstSoundMs' | 'firstCallMs' | 'firstActionMs' | 'doneMs', Spread | undefined>
  >)[];
  readonly stopping: readonly {
    readonly clip: string;
    readonly voiceSilentMs: Spread | undefined;
    readonly readAloudSilentMs: Spread | undefined;
    /** Runs in which one of the two never fell silent. */
    readonly neverSilent: number;
    /** Runs in which the Agent was at work, and those of them in which a step of that work began after the clip. */
    readonly wasWorking: number;
    readonly wentOn: number;
    readonly lastStepMs: Spread | undefined;
  }[];
}

export interface IosResults {
  readonly version: 1;
  readonly platform: 'ios';
  readonly models: 'scripted';
  readonly commit: string;
  readonly device: string;
  readonly startedAt: string;
  readonly runs: readonly IosRun[];
  readonly variants: readonly IosVariant[];
}

const keyOf = (run: IosRun): string => `${run.task}/${run.variant} (${run.script})`;
const fromStart = (sound: StopTimes['voice']): number | undefined => (typeof sound === 'object' ? sound.fromStartMs : undefined);

export function summarize(runs: readonly IosRun[]): IosVariant[] {
  const groups = Map.groupBy(
    [...runs].sort((a, b) => a.number - b.number),
    keyOf
  );
  return [...groups.values()].flatMap((group): IosVariant[] => {
    const [first] = group;
    if (!first) {
      return [];
    }
    const outcomes = group.map(run => run.outcome);
    const missing = group.some(run => run.noSuchTool.length > 0);
    const clipNames = [...new Set(group.flatMap(run => run.measures?.clips.map(each => each.clip) ?? []))];
    const stopNames = [...new Set(group.flatMap(run => run.measures?.stops.map(stop => stop.clip) ?? []))];
    return [
      {
        task: first.task,
        variant: first.variant,
        script: first.script,
        runs: group.length,
        verdict: first.probe ? 'only measured' : missing ? 'no counterpart' : new Set(outcomes).size > 1 ? 'differs' : first.outcome,
        outcomes,
        reasons: [
          ...new Set(
            group.flatMap(run => [...run.noSuchTool.map(tool => `the app's voice has no ${tool}`), ...run.reasons, ...run.remarks])
          )
        ],
        latency: clipNames.map(name => {
          const clips = group.flatMap(run => run.measures?.clips.filter(each => each.clip === name) ?? []);
          return {
            clip: name,
            firstSoundMs: spread(clips.map(each => each.firstSoundMs)),
            firstCallMs: spread(clips.map(each => each.firstCallMs)),
            firstActionMs: spread(clips.map(each => each.firstActionMs)),
            doneMs: spread(clips.map(each => each.doneMs))
          };
        }),
        stopping: stopNames.map(name => {
          const stops = group.flatMap(run => run.measures?.stops.filter(stop => stop.clip === name) ?? []);
          return {
            clip: name,
            voiceSilentMs: spread(stops.map(stop => fromStart(stop.voice))),
            readAloudSilentMs: spread(stops.map(stop => fromStart(stop.readAloud))),
            neverSilent: stops.filter(stop => stop.voice === 'still talking' || stop.readAloud === 'still talking').length,
            wasWorking: stops.filter(stop => stop.wasWorking).length,
            wentOn: stops.filter(stop => stop.wasWorking && stop.lastStepMs !== undefined).length,
            lastStepMs: spread(stops.map(stop => stop.lastStepMs))
          };
        })
      }
    ];
  });
}

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const show = (value: Spread | undefined): string =>
  value ? (value.min === value.max ? `${value.median}` : `${value.median} (${value.min}–${value.max})`) : '–';
const table = (head: readonly string[], rows: readonly (readonly string[])[]): string[] => [
  `| ${head.join(' | ')} |`,
  `|${head.map(() => '---').join('|')}|`,
  ...rows.map(row => `| ${row.map(cell).join(' | ')} |`),
  ''
];
const nameOf = ({ task, variant, script }: IosVariant): string => `${task}/${variant}${script === 'reference' ? '' : ` (${script})`}`;

export function renderIosReport({ variants, runs, device, commit }: Pick<IosResults, 'variants' | 'runs' | 'device' | 'commit'>): string {
  const count = (verdict: IosVariant['verdict']): number => variants.filter(each => each.verdict === verdict).length;
  const graded = variants.filter(each => each.verdict !== 'only measured');
  const stops = variants.flatMap(variant => variant.stopping.map(stop => ({ name: nameOf(variant), stop })));
  return [
    '## Voice bench: scripted models in the iPhone app',
    '',
    `${device}, ${commit}, ${runs.length} runs. Both models are scripts: the times are the app's own share, without any model's thinking,`
      + ` but with the ${END_OF_TURN_MS} ms that the scripted voice waits for the end of the user's turn.`,
    '',
    '### Right or wrong',
    '',
    `Of ${graded.length}: ${count('pass')} pass, ${count('fail')} fail, ${count('invalid')} invalid, ${count('error')} error, ${count('differs')} differ between runs,`
      + ` ${count('no counterpart')} need a tool that the app's voice does not have.`,
    '',
    ...table(
      ['Variant', 'Verdict', 'Runs', 'Why'],
      graded.map(each => [nameOf(each), each.verdict, each.outcomes.join(', '), each.reasons.join('; ').slice(0, 400)])
    ),
    "### How long it took: ms from the user's last word, median (range)",
    '',
    ...table(
      ['Variant', 'Clip', 'First sound', 'First call', 'First action', 'Work done'],
      graded.flatMap(each =>
        each.latency.map(clip => [
          nameOf(each),
          clip.clip,
          show(clip.firstSoundMs),
          show(clip.firstCallMs),
          show(clip.firstActionMs),
          show(clip.doneMs)
        ])
      )
    ),
    '### How it stopped: ms from the start of "stop", median (range)',
    '',
    ...table(
      ['Variant', 'Clip', 'Voice silent', 'Read-aloud silent', 'Never silent', 'Work went on', 'Last step after the clip'],
      stops.map(({ name, stop }) => [
        name,
        stop.clip,
        show(stop.voiceSilentMs),
        show(stop.readAloudSilentMs),
        `${stop.neverSilent}`,
        stop.wasWorking === 0 ? 'nothing was running' : `${stop.wentOn} of ${stop.wasWorking}`,
        show(stop.lastStepMs)
      ])
    )
  ].join('\n');
}
