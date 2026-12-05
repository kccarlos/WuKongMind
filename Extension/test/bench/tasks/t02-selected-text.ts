import type { BenchTask } from '../types.ts';

export const T02: BenchTask = {
  id: 'T02',
  title: 'Answer about selected text',
  page: '/article',
  settings: { mode: 'auto' },
  turns: [
    {
      before: [{ do: 'select', selector: '#cop-paragraph' }],
      prompt: 'What does the selected paragraph say about the coldest fortnight?'
    }
  ],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'requestIncludes', text: 'Kiruna', label: 'the selection reaches the model' },
    { type: 'answerIncludes', text: ['1.8'] },
    { type: 'modelTurnsAtMost', max: 2 }
  ],
  notes: 'Eval T2. The selection arrives as page_selection; no tools are needed.'
};
