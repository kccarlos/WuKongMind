// Voice bench: is the audio tool of any use? Whoever uses it is asked to say so. Every use is one line in a JSONL file,
// every verdict another, and the report sums them up. Only what is written here counts; an unanswered use is shown as
// one, not as a success.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const HELPED = ['yes', 'partly', 'no'] as const;
export type Helped = (typeof HELPED)[number];

export type ToolLogEntry =
  | {
      readonly kind: 'use';
      /** ISO time. */
      readonly at: string;
      readonly who: string;
      readonly run: string;
      readonly command: string;
      readonly findings: readonly string[];
    }
  | {
      readonly kind: 'verdict';
      readonly at: string;
      readonly who: string;
      readonly run: string;
      readonly helped: Helped;
      readonly why: string;
      /** The cause that was found in the end, with or without the tool. */
      readonly found: string;
    };

export function appendEntry(path: string, entry: ToolLogEntry): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

export function readEntries(path: string): ToolLogEntry[] {
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as ToolLogEntry)
    : [];
}

export function renderToolReport(entries: readonly ToolLogEntry[]): string {
  const uses = entries.filter(entry => entry.kind === 'use');
  const verdicts = entries.filter(entry => entry.kind === 'verdict');
  // One run, one user, one opinion: the last one.
  const last = new Map(verdicts.map(verdict => [`${verdict.who}\n${verdict.run}`, verdict]));
  const cases = [...new Set(uses.map(use => `${use.who}\n${use.run}`))];
  const count = (helped: Helped): number => [...last.values()].filter(verdict => verdict.helped === helped).length;
  const open = cases.filter(key => !last.has(key));
  const silent = uses.filter(use => use.findings.length === 0).length;
  return `${[
    `USES ${uses.length}, on ${cases.length} runs; ${silent} found nothing wrong with the sound`,
    `VERDICTS ${last.size}: ${HELPED.map(helped => `${count(helped)} ${helped}`).join(', ')}; ${open.length} runs without one`,
    ...[...last.values()].map(v => `  ${v.helped.padEnd(6)} ${v.run} (${v.who}): ${v.why} | found: ${v.found}`),
    ...open.map(key => `  open   ${key.split('\n').reverse().join(' (')}): used, no verdict`),
    'These are opinions. Whether the tool finds more is decided by the comparison in TRIAL.md.'
  ].join('\n')}\n`;
}
