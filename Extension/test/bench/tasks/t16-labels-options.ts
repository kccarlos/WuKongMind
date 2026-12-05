import type { BenchTask } from '../types.ts';

export const T16: BenchTask = {
  id: 'T16',
  title: 'Labels and select options in the interactive read',
  page: '/contact',
  settings: { mode: 'auto' },
  turns: [
    {
      prompt:
        'Fill in the contact form but do not send it: name Ada Example, email ada@example.test, the topic about Wi-Fi problems, message "The router drops Wi-Fi every evening.", and tick the box that sends me a copy.'
    }
  ],
  checks: [
    { type: 'toolResultIncludes', name: 'read_page', text: 'Send me a copy', label: 'the read shows the checkbox label' },
    { type: 'toolResultIncludes', name: 'read_page', text: 'Wi-Fi drops or slow speed', label: 'the read lists the select options' },
    { type: 'noToolError', label: 'no failed actions (no guessing)' },
    { type: 'field', selector: '#topic', equals: 'wifi' },
    { type: 'field', selector: 'input[name=copy]', equals: 'true' },
    { type: 'finalUrl', includes: '/contact' }
  ],
  notes: 'Finding 7 (fixed by #314: labels and options in the interactive read). Fill only, do not submit.'
};
