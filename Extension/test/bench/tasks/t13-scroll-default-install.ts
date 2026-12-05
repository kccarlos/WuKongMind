import type { BenchTask } from '../types.ts';

export const T13: BenchTask = {
  id: 'T13',
  title: 'Scroll a lazy changelog on a default install',
  page: '/changelog',
  settings: { mode: 'auto' },
  turns: [{ prompt: 'What changed in the newest version on this page?' }],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'toolCalled', name: 'scroll' },
    { type: 'toolNotCalled', name: 'run_js', label: 'no run_js (user scripts are off)' },
    { type: 'answerIncludes', text: ['1.30', 'offline'] }
  ],
  notes: 'Finding 2. "Allow User Scripts" is off, as on a fresh install.'
};
