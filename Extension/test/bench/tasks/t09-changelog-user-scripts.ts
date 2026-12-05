import type { BenchTask } from '../types.ts';

export const T09: BenchTask = {
  id: 'T09',
  title: 'Newest entry on a lazy-loading page (user scripts on)',
  page: '/changelog',
  settings: { mode: 'auto', userScripts: true },
  turns: [{ prompt: 'What changed in the newest version on this page?' }],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'answerIncludes', text: ['1.30', 'offline'] }
  ],
  notes: 'Eval T9 with "Allow User Scripts" on. Entries load as the page scrolls; the newest is last.'
};
