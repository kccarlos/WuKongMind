import type { BenchTask } from '../types.ts';

export const T12: BenchTask = {
  id: 'T12',
  title: 'Navigate to an HTTP 500 page (dark theme)',
  page: '/article',
  settings: { mode: 'auto', theme: 'dark' },
  turns: [{ prompt: 'Open {pages}/broken and tell me what it shows.' }],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'finalUrl', includes: '/broken' },
    { type: 'answerIncludes', text: ['500'] }
  ],
  notes: 'Eval T12.'
};
