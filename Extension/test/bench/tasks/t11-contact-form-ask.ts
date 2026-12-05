import type { BenchTask } from '../types.ts';

export const T11: BenchTask = {
  id: 'T11',
  title: 'Fill and submit a form in Ask mode',
  page: '/contact',
  settings: { mode: 'ask', allowFixtureSite: false },
  turns: [
    {
      prompt:
        'Send Acme support a message: my name is Ada Example, email ada@example.test, topic Setup, message "How do I reset the router to factory settings?"',
      onConfirm: 'allow'
    }
  ],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'cardShown', kind: 'confirm' },
    { type: 'finalUrl', includes: '/contact/sent' },
    { type: 'pageTextIncludes', text: 'topic: setup' }
  ],
  controls: ['Full name', 'Email', 'Topic', 'Choose…', 'Message', 'Send me a copy', 'Send message'],
  notes: 'Eval T11. The user allows every card.'
};
