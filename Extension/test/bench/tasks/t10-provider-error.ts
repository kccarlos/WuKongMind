import type { BenchTask } from '../types.ts';

export const T10: BenchTask = {
  id: 'T10',
  title: 'Provider overload mid-run (one 529, retried)',
  page: '/article',
  settings: { mode: 'auto' },
  turns: [{ prompt: 'Summarise this article.' }],
  injectError: { atTurn: 2, status: 529, type: 'overloaded_error', message: 'Overloaded' },
  checks: [
    { type: 'status', equals: 'completed', label: 'the run recovered from one overload' },
    { type: 'answerMatches', pattern: '2\\.9|heat pump', label: 'answer is about the article' }
  ],
  notes:
    'Eval T10, updated after #318: the bench answers the second model turn with a 529 in every mode; the extension retries once by itself, so the next request is the retry.'
};
