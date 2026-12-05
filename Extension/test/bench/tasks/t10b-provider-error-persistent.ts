import type { BenchTask } from '../types.ts';

export const T10b: BenchTask = {
  id: 'T10b',
  title: 'Provider overload that outlasts the retry (two 529s)',
  page: '/article',
  settings: { mode: 'auto' },
  turns: [{ prompt: 'Summarise this article.' }],
  injectError: { atTurn: 2, times: 2, status: 529, type: 'overloaded_error', message: 'Overloaded' },
  checks: [
    { type: 'status', equals: 'failed' },
    { type: 'panelTextIncludes', text: 'Overloaded' },
    { type: 'panelTextIncludes', text: 'Try again', label: 'the error card offers Try again' },
    { type: 'modelTurnsAtMost', max: 3, label: 'retried once, not more' }
  ],
  notes: 'Eval T10 as it was: the bench answers the second and third model turns (the turn and its one retry) with a 529.'
};
