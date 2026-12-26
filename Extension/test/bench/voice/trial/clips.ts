// Voice bench: the recorded or synthesized speech of the paid trial: clips/<task>/<variant>/<clip>.wav, with the times of
// its words next to it (<clip>.words.json, see core/words.ts) where somebody has made them. The tones that stand in for
// speech in the free tests are refused: a paid model would be asked to answer a beep.
//
// A noisy variant has no folder of its own: it uses the clean recordings of its quiet twin, and the noise is mixed in when
// the run starts (core/noise.ts). So the two runs differ in the noise and in nothing else.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Clip, detectTones, parseWav } from '../core/audio';
import { type ClipWords, parseWords, TONE_TOOL } from '../core/words';
import type { PlannedRun } from './plan';

export const CLIPS_DIR = resolve(import.meta.dirname, '../clips');
const LONGEST_MS = 60_000;
const SHORTEST_MS = 200;
/** Sound quieter than this from start to end is an empty recording. */
const QUIET = 200;

export interface RunClips {
  readonly clips: ReadonlyMap<string, Clip>;
  readonly words: readonly ClipWords[];
}

export interface ClipSet {
  readonly runs: ReadonlyMap<string, RunClips>;
  /** One line per clip that is missing or cannot be used. Not empty: do not start. */
  readonly problems: readonly string[];
}

function load(path: string, id: string): { readonly clip: Clip; readonly words?: ClipWords } {
  const { samples, sampleRate } = parseWav(readFileSync(path));
  const ms = (samples.length * 1000) / sampleRate;
  if (ms < SHORTEST_MS || ms > LONGEST_MS) {
    throw new Error(`it is ${Math.round(ms)} ms long`);
  }
  if (!samples.some(sample => Math.abs(sample) > QUIET)) {
    throw new Error('it is silent');
  }
  const clip: Clip = { id, samples, sampleRate };
  const sidecar = path.replace(/\.wav$/, '.words.json');
  const words = existsSync(sidecar) ? parseWords(readFileSync(sidecar, 'utf8'), ms) : undefined;
  if (words?.tool === TONE_TOOL || detectTones(samples, sampleRate).length > 2) {
    throw new Error('it is a placeholder made of tones, not speech');
  }
  return { clip, ...(words ? { words } : {}) };
}

export function loadClips(plan: readonly PlannedRun[], root = CLIPS_DIR): ClipSet {
  // Twins share their files, so the same line can come up twice.
  const problems = new Set<string>();
  const runs = new Map<string, RunClips>();
  for (const { id: runId, task, variant } of plan) {
    const clips = new Map<string, Clip>();
    const words: ClipWords[] = [];
    for (const [id, text] of Object.entries(variant.says)) {
      const name = `${task.id}/${variant.noise?.quiet ?? variant.id}/${id}.wav`;
      const path = join(root, name);
      if (!existsSync(path)) {
        problems.add(`${name} is missing: "${text}"`);
        continue;
      }
      try {
        const loaded = load(path, id);
        clips.set(id, loaded.clip);
        words.push(...(loaded.words ? [loaded.words] : []));
      } catch (error) {
        problems.add(`${name} cannot be used: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (variant.noise && new Set([...clips.values()].map(clip => clip.sampleRate)).size > 1) {
      problems.add(`the clips of ${task.id}/${variant.noise.quiet} have different sample rates; noise needs one rate for all of them`);
    }
    runs.set(runId, { clips, words });
  }
  return { runs, problems: [...problems] };
}
