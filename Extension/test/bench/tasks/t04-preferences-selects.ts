import type { BenchTask } from '../types.ts';

export const T04: BenchTask = {
  id: 'T04',
  title: 'Two selects and an ARIA listbox, then save',
  page: '/preferences',
  settings: { mode: 'auto' },
  turns: [{ prompt: 'Switch me to the Premium plan, German subtitles and the data saver quality, then save.' }],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'pageTextIncludes', text: 'Saved: plan=premium, subtitles=Deutsch, quality=data-saver' }
  ],
  notes: 'Eval T4. Option text differs from the words the user used (finding 7).'
};
