import type { BenchTask } from '../types.ts';

export const T05: BenchTask = {
  id: 'T05',
  title: 'Escape a dialog, pick from a combobox with arrow keys',
  page: '/station',
  settings: { mode: 'auto' },
  turns: [{ prompt: 'Close the cookie notice, then choose Zurich Airport as the departure station using the suggestions.' }],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'elementAbsent', selector: '#modal', label: 'cookie notice closed' },
    { type: 'pageTextIncludes', text: 'Chosen: Zurich Airport' }
  ],
  notes: 'Eval T5.'
};
