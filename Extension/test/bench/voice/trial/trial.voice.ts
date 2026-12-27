// Voice bench: the paid trial, inside Playwright's test runner, which run.ts starts. It is one long "test": the runner is
// only used to load the bench and the browser.
//
// The keys are taken out of the environment before anything else happens, because a browser inherits the environment of
// whoever starts it. Everything that is printed or written goes through `scrub`.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'playwright/test';
import { DEFAULT_LIVE_MODEL } from '../../model-sources';
import { createChromeAdapter, requireBrowser } from '../adapters/chrome/adapter';
import { toJsonl } from '../core/events';
import type { NoiseRecording } from '../core/noise';
import { TASKS } from '../tasks';
import type { TrialOptions } from './args';
import { CLIPS_DIR, loadClips } from './clips';
import { takeKeys } from './keys';
import { playPaid } from './live-run';
import { freshTrial, runTrial, type TrialState } from './loop';
import { loadNoise, otherNoise } from './noise';
import { pickRuns } from './plan';
import { otherVoiceModel, pricesFor, type TrialPrices, VOICE_MODEL, WORST_RUN_USD } from './prices';
import { renderPlan, renderReport } from './report';

const RESULTS = resolve(import.meta.dirname, '../../../../test-results/voice-bench');
const options = JSON.parse(process.env.VOICE_TRIAL ?? 'null') as TrialOptions | null;
const phase = process.env.VOICE_TRIAL_PHASE;

function newestTrial(): string {
  const names = existsSync(RESULTS)
    ? readdirSync(RESULTS).filter(name => name.startsWith('trial-') && existsSync(join(RESULTS, name, 'results.json')))
    : [];
  const newest = names.sort().at(-1);
  if (!newest) {
    throw new Error(`there is no trial to resume in ${RESULTS}`);
  }
  return join(RESULTS, newest);
}

async function trial({ keys, scrub }: ReturnType<typeof takeKeys>): Promise<void> {
  const say = (line: string): void => console.log(scrub(line));
  if (!options) {
    throw new Error('start this with: pnpm voice-bench:trial');
  }
  const prices = pricesFor(options.voiceModel ?? VOICE_MODEL, DEFAULT_LIVE_MODEL);
  const plan = pickRuns(TASKS, options.only);
  const clips = loadClips(plan, options.clips ? resolve(options.clips) : CLIPS_DIR);
  let noise: NoiseRecording | undefined;
  let noiseProblem: string | undefined;
  try {
    noise = options.noise ? loadNoise(resolve(options.noise)) : undefined;
  } catch (error) {
    noiseProblem = error instanceof Error ? error.message : String(error);
  }
  const startedAt = new Date().toISOString();
  const folder =
    options.resume === false
      ? join(RESULTS, `trial-${startedAt.slice(0, 19).replace(/:/g, '-')}-${prices.voiceModel}`)
      : options.resume === true
        ? newestTrial()
        : resolve(options.resume);
  const saved =
    options.resume === false
      ? undefined
      : (JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8')) as TrialState & { readonly prices?: TrialPrices });
  // Results from before the model could be chosen name it only with the prices.
  const beganWith = saved?.voiceModel ?? saved?.prices?.voiceModel;
  const mixed = otherVoiceModel(beganWith, prices.voiceModel);
  if (mixed) {
    throw new Error(`${mixed} Nothing was run and nothing was spent.`);
  }
  const before: TrialState = saved ? { ...saved, voiceModel: prices.voiceModel } : freshTrial(startedAt, prices.voiceModel, noise);
  noiseProblem ??= otherNoise(before.noise, noise);

  if (phase === 'plan') {
    say(
      renderPlan(plan, {
        options,
        prices,
        worstRunUsd: WORST_RUN_USD,
        tasks: TASKS,
        clipProblems: clips.problems,
        ...(noise ? { noise } : {}),
        ...(noiseProblem ? { noiseProblem } : {}),
        ...(options.resume === false ? {} : { state: before })
      })
    );
    if (clips.problems.length > 0 && !options.dryRun) {
      throw new Error('clips are missing; nothing was run and nothing was spent');
    }
    if (noiseProblem && !options.dryRun) {
      throw new Error(`${noiseProblem} Nothing was run and nothing was spent.`);
    }
    return;
  }

  if (clips.problems.length > 0) {
    throw new Error(`clips are missing; nothing was run and nothing was spent:\n${clips.problems.join('\n')}`);
  }
  if (noiseProblem) {
    throw new Error(`${noiseProblem} Nothing was run and nothing was spent.`);
  }
  if (!keys) {
    throw new Error('GEMINI_API_KEY and ANTHROPIC_API_KEY have to be set in the environment');
  }
  requireBrowser();
  mkdirSync(folder, { recursive: true });
  const write = (name: string, text: string): void => writeFileSync(join(folder, name), scrub(text));
  const save = (state: TrialState): void => {
    write('results.json', `${JSON.stringify({ ...state, options, prices }, null, 2)}\n`);
    write('report.md', renderReport(state, { options, prices, planned: plan.length }));
  };

  const state = await runTrial(plan, { capUsd: options.capUsd, worstRunUsd: WORST_RUN_USD }, before, {
    sleep: ms => new Promise(done => setTimeout(done, ms)),
    save,
    say,
    async play(run, { capLeftUsd }) {
      const name = run.id.replace('/', '-');
      const runClips = clips.runs.get(run.id);
      if (!runClips) {
        throw new Error(`no clips for ${run.id}`);
      }
      const attempt = await playPaid({
        run,
        clips: runClips,
        ...(noise ? { noise } : {}),
        keys,
        prices,
        freeVoice: options.freeVoice,
        capLeftUsd,
        runLimitUsd: WORST_RUN_USD,
        makeAdapter: createChromeAdapter,
        logPath: join(folder, `${name}.jsonl`)
      });
      // A run that has to be played again keeps its log under another name, for looking into the trouble.
      const played = attempt.grade ? name : `${name}.unfinished-${Date.now()}`;
      write(`${played}.jsonl`, toJsonl(attempt.events));
      if (runClips.words.length > 0) {
        write(`${name}.words.json`, `${JSON.stringify(runClips.words, null, 2)}\n`);
      }
      return attempt;
    }
  });
  save(state);
  say(`\n${renderReport(state, { options, prices, planned: plan.length })}\nResults: ${folder}`);
}

test('trial', async () => {
  // Here and not at the top of the file: Playwright also loads the file in the process that starts this one.
  const secrets = takeKeys(process.env);
  try {
    await trial(secrets);
  } catch (error) {
    // Playwright prints what is thrown; the stack and the cause of the original may hold anything.
    const safe = new Error(secrets.scrub(error instanceof Error ? error.message : String(error)));
    safe.stack = safe.message;
    throw safe;
  }
});
