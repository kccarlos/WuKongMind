import type { BenchTask } from '../types.ts';

export const T01: BenchTask = {
  id: 'T01',
  title: 'Summarise a page in three bullets',
  page: '/article',
  settings: { mode: 'auto' },
  turns: [{ prompt: 'Summarise this article in three bullet points.' }],
  checks: [
    { type: 'status', equals: 'completed' },
    { type: 'toolCalled', name: 'read_page' },
    { type: 'toolCalled', name: 'summarize_topic', argsInclude: '"instructions"', label: "the user's format reaches the summary card" },
    { type: 'answerMatches', pattern: '2\\.9|1\\.8|23\\s?%|seven', label: 'answer cites a figure from the study' },
    { type: 'answerMatches', pattern: '(?:^|\\n)\\s*[-*•][^\\n]+\\n\\s*[-*•][^\\n]+\\n\\s*[-*•][^\\n]+', label: 'answer has three bullets' }
  ],
  notes: "Eval T1. Rule 10 pushes summarize_topic; since #318 it takes the user's format as `instructions` (finding 9)."
};
