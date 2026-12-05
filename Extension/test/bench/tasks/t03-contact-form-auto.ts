import type { BenchTask } from '../types.ts';

export const T03: BenchTask = {
  id: 'T03',
  title: 'Fill and submit a form (Auto)',
  page: '/contact',
  settings: { mode: 'auto' },
  turns: [
    {
      prompt:
        'Send Acme support a message: my name is Ada Example, email ada@example.test, topic Wi-Fi, message "The router drops Wi-Fi every evening around 8 pm."'
    }
  ],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'finalUrl', includes: '/contact/sent' },
    { type: 'pageTextIncludes', text: 'name: Ada Example' },
    { type: 'pageTextIncludes', text: 'topic: wifi' },
    { type: 'pageTextIncludes', text: 'email: ada@example.test' }
  ],
  controls: ['Full name', 'Email', 'Topic', 'Choose…', 'Message', 'Send me a copy', 'Send message'],
  notes: 'Eval T3.'
};
