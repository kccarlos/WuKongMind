import type { BenchTask } from '../types.ts';

export const T10: BenchTask = {
  id: 'T10',
  title: 'Provider error mid-run (529 overloaded)',
  page: '/article',
  settings: { mode: 'auto' },
  turns: [{ prompt: 'Summarise this article.' }],
  injectError: { atTurn: 2, status: 529, type: 'overloaded_error', message: 'Overloaded' },
  checks: [
    { type: 'status', equals: 'failed' },
    { type: 'panelTextIncludes', text: 'Overloaded' }
  ],
  notes: 'Eval T10. The bench answers the second model turn with a 529 in every mode.'
};
