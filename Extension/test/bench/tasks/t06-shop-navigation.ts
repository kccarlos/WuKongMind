import type { BenchTask } from '../types.ts';

export const T06: BenchTask = {
  id: 'T06',
  title: 'Multi-step navigation: cheapest 16 GB laptop and its warranty',
  page: '/shop',
  pages: ['/shop/:id', '/shop/:id/specs'],
  settings: { mode: 'auto' },
  turns: [{ prompt: 'Which is the cheapest laptop here with 16 GB of memory, and what warranty does it have?' }],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'answerIncludes', text: ['Terra 15', '3 years'] },
    { type: 'pageVisited', path: '/shop/terra-15/specs' }
  ],
  notes: 'Eval T6. Product links sit inside headings (finding 6).'
};
