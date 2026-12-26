// Voice bench: what happens around the free runs in Chromium. Before: old results are removed, and the clock starts.
// After: one table, also when some runs broke.
import { appendFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FAKE_DIR, readResults, renderFakeSummary } from './fake-summary';

export default function around(): () => void {
  if (readResults().length > 0) {
    // Only what these runs write; a paid trial keeps its results in folders of their own.
    for (const entry of readdirSync(FAKE_DIR, { withFileTypes: true })) {
      if (entry.isFile()) {
        rmSync(join(FAKE_DIR, entry.name));
      }
    }
  }
  process.env.VOICE_BENCH_STARTED = String(Date.now());
  return () => {
    const summary = renderFakeSummary(readResults());
    console.log(`\n${summary}\nEvent logs: ${FAKE_DIR}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    }
  };
}
