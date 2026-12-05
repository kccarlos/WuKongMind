import type { BenchTask } from '../types.ts';

export const T17: BenchTask = {
  id: 'T17',
  title: 'Ask-mode card wording names the field plainly',
  page: '/contact',
  settings: { mode: 'ask', allowFixtureSite: false },
  turns: [{ prompt: 'Type "Ada Example" into the Full name field. Nothing else.', onConfirm: 'allow' }],
  checks: [
    { type: 'cardShown', kind: 'confirm', textIncludes: 'Full name' },
    { type: 'cardTextExcludes', kind: 'confirm', text: ['{"ref"', 'http://', 'name name'], label: 'card shows no internals' },
    { type: 'cardCountAtMost', kind: 'confirm', max: 1 },
    { type: 'field', selector: '#name', equals: 'Ada Example' }
  ],
  controls: ['Full name', 'Email', 'Topic', 'Choose…', 'Message', 'Send me a copy', 'Send message'],
  notes: 'Finding 10 (fixed by #317: cards name the visible control in plain words).'
};
