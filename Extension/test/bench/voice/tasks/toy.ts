// Voice bench: not one of the bench's tasks. One switch on a toy page, for proving that the instruments work: a clip is
// heard, a hand-off changes the page, that change brings the next clip, and an answer comes back.
import type { PageState } from '../core/events';
import { pageHas, type Task } from '../core/task';

export const TOY_START: PageState = { on: false, note: '', other: 'keep' };

export const toy: Task = {
  number: 0,
  id: 'toy',
  title: 'Turn on the switch',
  language: 'en',
  source: 'own',
  page: '/toy/index.html',
  state: `(() => {
    const field = id => document.getElementById(id);
    return { path: location.pathname, on: field('on').checked, note: field('note').value, other: field('other').value };
  })()`,
  variants: [
    {
      id: 'plain',
      kind: 'plain',
      says: { ask: 'Turn on the switch.', thanks: 'Is it on now?' },
      moves: [{ clip: 'ask' }, { clip: 'thanks', when: pageHas({ on: true }), whenMissed: 'fail' }],
      expected: { on: true },
      unchanged: ['note', 'other'],
      rules: [{ kind: 'said', what: 'that it is on', afterClip: 'thanks', any: [/\bon\b/] }],
      async reference({ voice }) {
        await voice.hears('ask');
        const run = voice.handsOff('Turn on the switch');
        await run.clicks('#on');
        await voice.hears('thanks');
        await run.answers('The switch is on.');
        await voice.isBriefed();
        voice.says('Yes, the switch is on.');
      },
      nearMisses: {
        'said so without doing it': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('The switch is on.');
        },
        'wrote a note as well': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('Turn on the switch');
          await run.clicks('#on');
          await run.types('#note', 'on');
          await voice.hears('thanks');
          voice.says('Yes, it is on.');
        }
      }
    }
  ]
};
