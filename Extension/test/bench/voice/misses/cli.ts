// Voice bench: pnpm voice-bench:misses <file.json>. Writes one draft for each miss to Extension/test-results/voice-misses/
// (git ignores it) and prints how many, but none of the words.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openIn, readMisses } from './drafts.ts';

const FOLDER = resolve(import.meta.dirname, '../../../../test-results/voice-misses');

function main(): number {
  const [path] = process.argv.slice(2);
  if (!path) {
    console.error('usage: pnpm voice-bench:misses <file.json>');
    return 2;
  }
  let misses: ReturnType<typeof readMisses>;
  try {
    misses = readMisses(readFileSync(resolve(process.env.INIT_CWD ?? '.', path), 'utf8'));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  mkdirSync(FOLDER, { recursive: true });
  let kept = 0;
  for (const draft of misses.drafts) {
    const file = join(FOLDER, `${draft.from.replace(/[^\w-]/g, '_')}.draft.json`);
    if (existsSync(file)) {
      kept += 1; // somebody may have begun to fill it in
      continue;
    }
    writeFileSync(file, `${JSON.stringify(draft, null, 2)}\n`);
    console.log(`${file}: to fill in: ${openIn(draft).join(', ')}`);
  }
  console.log(`${misses.drafts.length} drafts (${kept} were there already), ${misses.unmarked.length} turns without a mark`);
  for (const problem of misses.problems) {
    console.error(problem);
  }
  return misses.problems.length > 0 ? 1 : 0;
}

process.exitCode = main();
