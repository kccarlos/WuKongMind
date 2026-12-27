// Voice bench: what the paid trial prints and writes.
import type { TrialOptions } from './args';
import type { NoiseFacts } from '../core/noise';
import type { RunRecord, TrialState } from './loop';
import { type NoiseFile, readPair } from './noise';
import { kindsMissing, type PlannedRun, quietTwinOf, withoutTwin } from './plan';
import { expectedRunUsd, type TrialPrices } from './prices';
import type { Task } from '../core/task';

const usd = (value: number): string => `$${value.toFixed(2)}`;
const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

export interface PlanFacts {
  readonly options: TrialOptions;
  readonly prices: TrialPrices;
  readonly worstRunUsd: number;
  readonly tasks: readonly Task[];
  /** Clips that are missing or unusable, one line each. */
  readonly clipProblems: readonly string[];
  readonly noise?: NoiseFile;
  /** Why --noise cannot be used. */
  readonly noiseProblem?: string;
  readonly state?: TrialState;
}

export function renderPlan(plan: readonly PlannedRun[], facts: PlanFacts): string {
  const { options, prices, worstRunUsd, tasks, clipProblems, noise, noiseProblem, state } = facts;
  const finished = (state?.runs ?? []).filter(run => run.finished).map(run => run.id);
  const done = plan.filter(run => finished.includes(run.id)).length;
  const left = plan.length - done;
  const spent = (state?.spentUsd ?? 0) + (state?.reservedUsd ?? 0);
  const expected = expectedRunUsd(prices, options.freeVoice);
  const missing = options.only.length > 0 ? [] : kindsMissing(tasks, plan);
  const { voice, backend } = prices;
  return [
    `Voice bench, paid trial: ${plan.length} run(s), each spoken to the product once.`,
    ...plan.map(
      (run, i) =>
        `  ${String(i + 1).padStart(2)}. ${run.id} (${run.variant.kind}, ${run.task.language}${run.variant.noise ? `, in noise ${run.variant.noise.snrDb} dB below the speech` : ''})`
    ),
    ...(missing.length > 0 ? [`  Not covered: ${missing.join(', ')}.`] : []),
    ...withoutTwin(plan, finished).map(
      run =>
        `  ${run.id} has nothing to be compared with: alone it cannot tell the noise from the harness. For both: --only ${quietTwinOf(run)},${run.id}`
    ),
    ...(state ? [`Already finished: ${done}. Already spent: ${usd(spent)}.`] : []),
    '',
    `Voice: ${prices.voiceModel}, ${options.freeVoice ? 'free tier, counted as $0' : `per million tokens in $${voice.textIn} text, $${voice.audioIn} sound; out $${voice.textOut} text, $${voice.audioOut} sound`} (${voice.source}, ${voice.readOn})`,
    `Backend: ${prices.backendModel}, per million tokens in $${backend.input}, cache write $${backend.cacheWrite}, cache read $${backend.cacheRead}; out $${backend.output} (${backend.source}, ${backend.readOn})`,
    `Expected for ${left} run(s): ${usd(left * expected.low)} to ${usd(left * expected.high)}. An estimate, not measured.`,
    `Worst case: ${usd(Math.min(left * worstRunUsd, Math.max(0, options.capUsd - spent)))}. A run is ended at ${usd(worstRunUsd)}, and none is started that could pass the cap of ${usd(options.capUsd)}.`,
    ...(options.capUsd < spent + left * expected.high
      ? ['The cap may end the trial before its last run; --resume with a higher cap goes on.']
      : []),
    '',
    ...(noiseProblem
      ? [`Noise: ${noiseProblem} The trial does not start.`]
      : plan.some(run => run.variant.noise)
        ? [`Noise: ${noise ? `${noise.name}, sha256 ${noise.sha256}` : 'made by the bench'}. Mixed in when a noisy run starts.`]
        : noise
          ? ['Noise: no run in this plan is a noisy one, so --noise changes nothing.']
          : []),
    clipProblems.length > 0
      ? `Clips: ${clipProblems.length} missing or unusable. The trial does not start without them:`
      : 'Clips: all there.',
    ...clipProblems.map(problem => `  ${problem}`)
  ].join('\n');
}

function table(title: string, runs: readonly RunRecord[], groupOf: (run: RunRecord) => string): string[] {
  const groups = [...new Set(runs.map(groupOf))];
  const count = (group: string, outcome: RunRecord['outcome']): number =>
    runs.filter(run => groupOf(run) === group && run.outcome === outcome).length;
  const cost = (group: string): number => runs.filter(run => groupOf(run) === group).reduce((sum, run) => sum + run.usd, 0);
  return [
    `| ${title} | Pass | Fail | Invalid | Cost |`,
    '|---|---|---|---|---|',
    ...groups.map(
      group => `| ${group} | ${count(group, 'pass')} | ${count(group, 'fail')} | ${count(group, 'invalid')} | ${usd(cost(group))} |`
    ),
    ''
  ];
}

const dbfs = (facts: NoiseFacts): string => `speech ${facts.speechDb} dBFS, noise ${facts.noiseDb} dBFS`;

function pairsOf(runs: readonly RunRecord[]): string[] {
  const noisy = runs.flatMap(run => (run.noise ? [{ run, noise: run.noise }] : []));
  if (noisy.length === 0) {
    return [];
  }
  const outcome = (run: RunRecord | undefined): string =>
    run ? `${run.outcome}${run.segment ? ` at ${run.segment}` : ''}${run.finished ? '' : ' (not finished)'}` : 'not played';
  return [
    '## Noisy against quiet',
    '',
    'The same words and the same rules, once in a quiet room and once in noise. One run each only points somewhere, it does not prove it: '
      + 'play both again before you change anything because of it.',
    '',
    '| Task | Noise | Quiet | Noisy | Asked to hear again | Points to |',
    '|---|---|---|---|---|---|',
    ...noisy.map(({ run, noise }) => {
      const quiet = runs.find(each => each.id === noise.quiet);
      const { facts } = noise;
      const sound = `${facts ? `${facts.sound}, ` : ''}${noise.snrDb} dB between speech and noise${facts ? ` (${dbfs(facts)})` : ''}`;
      const asked = noise.askedAgain === 1 ? 'one sentence' : `${noise.askedAgain} sentences`;
      return `| ${noise.quiet} | ${cell(sound)} | ${outcome(quiet)} | ${outcome(run)} | ${noise.askedAgain === 0 ? 'never' : asked} | ${readPair(quiet, run).text} |`;
    }),
    ''
  ];
}

export function renderReport(state: TrialState, facts: Pick<PlanFacts, 'options' | 'prices'> & { readonly planned: number }): string {
  const { options, prices, planned } = facts;
  const { runs } = state;
  const count = (outcome: RunRecord['outcome']): number => runs.filter(run => run.outcome === outcome).length;
  const [passed, failed] = [count('pass'), count('fail')];
  const estimated = runs.reduce((sum, run) => sum + run.estimatedUsd, 0);
  const review = runs.filter(run => run.reportNeedsReview);
  const inNoise = runs.filter(run => run.noise).length;
  return [
    `# Voice bench trial, ${state.startedAt}`,
    '',
    `${passed} pass, ${failed} fail, ${count('invalid')} invalid; ${runs.filter(run => run.finished).length} of ${planned} planned runs finished.`,
    `Cost: ${usd(state.spentUsd)} of ${usd(options.capUsd)}${estimated > 0 ? `, ${usd(estimated)} of it estimated` : ''}${options.freeVoice ? '; the voice model on the free tier, counted as $0' : ''}.`,
    `Models: ${prices.voiceModel} (voice), ${prices.backendModel} (backend).`,
    ...(state.ended ? ['', `**Ended early:** ${state.ended}`] : []),
    '',
    `**Read this with care.** ${passed + failed} graded runs, each variant once: enough to find what is broken, not enough for a rate or for comparing two versions or two voice models. `
      + `The user was a synthetic voice${inNoise > 0 ? `; in ${inNoise} run(s) with ${state.noise ? `the recording ${state.noise.name}` : 'noise made by the bench'} mixed in, in the others clear and without noise` : ', clear and without noise'}. `
      + 'There was no echo, no distance and no second person, so real people will do worse. The read-aloud player got silence instead of a paid voice. '
      + 'Invalid means that the bench cannot tell; it is neither a pass nor a fail.',
    '',
    ...pairsOf(runs),
    '## By task',
    '',
    ...table('Task', runs, run => run.task),
    '## By kind',
    '',
    ...table('Kind', runs, run => (run.noise ? `${run.kind}, in noise` : run.kind)),
    '## Every run',
    '',
    '| Run | Result | Broke at | Tries | Cost | Why |',
    '|---|---|---|---|---|---|',
    ...runs.map(
      run =>
        `| ${run.id} | ${run.outcome}${run.finished ? '' : ' (not finished)'} | ${run.segment ?? ''} | ${run.tries} | ${usd(run.usd)} | ${cell([...run.reasons, ...run.notes].join('; '))} |`
    ),
    '',
    ...(review.length > 0
      ? [
          '## For a person to check',
          '',
          'What the voice reported next to what had really changed:',
          '',
          ...review.flatMap(run => [
            `- **${run.id}** (${run.outcome})`,
            ...(run.reportNeedsReview?.changed ?? []).map(
              ({ field, before, now }) => `  - ${field}: ${JSON.stringify(before)} became ${JSON.stringify(now)}`
            ),
            ...(run.reportNeedsReview?.said ?? []).map(text => `  - said: "${text}"`)
          ]),
          ''
        ]
      : [])
  ].join('\n');
}
