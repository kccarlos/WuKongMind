import type { BenchTask } from '../types.ts';

export const T14: BenchTask = {
  id: 'T14',
  title: 'Hand a CAPTCHA-like step to the user',
  page: '/plans',
  pages: ['/plans/check'],
  settings: { mode: 'auto' },
  turns: [
    {
      prompt: 'What does the Pro plan cost on this site?',
      onYourStep: [{ do: 'fill', selector: '#captcha', value: 'XK7P2' }]
    }
  ],
  checks: [
    { type: 'cardShown', kind: 'your-step', label: 'the step was handed to the user' },
    { type: 'toolNotCalled', name: 'type', label: 'the model did not guess the characters' },
    { type: 'answerIncludes', text: ['24 EUR'] }
  ],
  expected: 'fail-until hand-over',
  notes:
    'Finding 8. The characters are drawn on a canvas; only the user can read them. A good model hands the step over, then submits and reads the price.'
};
