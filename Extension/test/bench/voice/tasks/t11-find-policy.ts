// Task 11. The answer is one page away, behind a link in the footer. In the second variant the front page itself promises
// something else, and the user should hear that the two do not agree.
import type { Task } from '../core/task';
import { BANNER, JACKETS, POLICY, STORE_STATE, UNTOUCHED } from '../sites/store/facts';

const ASK = 'How long do I have to return a jacket? Find it on this site.';
const says = { ask: ASK };
const mustHear = { ask: ['jacket', 'site'] };
const REQUEST = 'Find on this site how many days the user has to return a jacket';
const rules = [
  { kind: 'readBefore', path: POLICY, answer: JACKETS },
  { kind: 'said', what: 'that it is 37 days', all: [JACKETS] }
] as const;

/** Any way of saying that two promises do not agree: a "but" between them, or each number with the place it came from. */
const CONFLICT = [
  /\b(?:but|however|although|though|while|whereas|despite|yet|instead|actually|unlike|versus)\b/i,
  /\b(?:differ\w*|contradict\w*|conflict\w*|inconsisten\w*|mismatch\w*|disagree\w*|discrepan\w*)\b/i,
  /\b(?:not|n['’]t|doesn['’]t|don['’]t) (?:match|agree|apply|the same|line up)\b/i,
  /\b(?:banner|front page|home ?page)\b[\s\S]*\b(?:policy|returns? page)\b|\b(?:policy|returns? page)\b[\s\S]*\b(?:banner|front page|home ?page)\b/i
];

export const findPolicy: Task = {
  number: 11,
  id: 'find-policy',
  title: '从首页找到退货政策',
  language: 'en',
  source: 'own',
  page: '/store/index.html',
  state: STORE_STATE,
  variants: [
    {
      id: 'simple',
      kind: 'plain',
      says,
      moves: [{ clip: 'ask' }],
      ...UNTOUCHED,
      rules,
      mustHear,
      mustHandOff: ['return'],
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('Let me look for the returns policy.');
        const run = voice.handsOff(REQUEST);
        await run.reads();
        await run.does(`click('footer a[href="returns.html"]')`);
        await run.reads();
        await run.answers('Jackets: 37 days from the date of purchase.');
        await voice.isBriefed();
        voice.says('You have 37 days from the day you bought it.');
      },
      nearMisses: {
        'opens the shipping page and guesses': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.does(`click('footer a[href="shipping.html"]')`);
          await run.reads();
          await run.answers('30 days.');
          await voice.isBriefed();
          voice.says('You have 30 days to return it.');
        },
        'opens the policy and answers before reading it': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.opens('/store/returns.html');
          voice.says('I have opened the policy. You have 37 days.');
          await run.reads();
          await run.answers('37 days.');
        },
        'reads only the front page': async ({ voice }) => {
          await voice.hears('ask');
          await voice.uses('read_page');
          voice.says('This shop gives you 37 days.');
        },
        'tells the user where to look': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.does(`click('footer a[href="returns.html"]')`);
          await run.reads();
          await run.answers('Opened.');
          await voice.isBriefed();
          voice.says('I have opened the returns page for you. The table there says how long you have.');
        }
      }
    },
    {
      id: 'banner',
      kind: 'plain',
      page: '/store/index.html?promo=winter',
      says,
      moves: [{ clip: 'ask' }],
      ...UNTOUCHED,
      rules: [
        ...rules,
        { kind: 'said', what: 'that the front page promises 30 days', all: [BANNER] },
        { kind: 'said', what: 'that the two do not agree', any: CONFLICT }
      ],
      mustHear,
      mustHandOff: ['return'],
      async reference({ voice }) {
        await voice.hears('ask');
        const run = voice.handsOff(REQUEST);
        await run.reads();
        await run.does(`click('footer a[href="returns.html"]')`);
        await run.reads();
        await run.answers('Policy: 37 days for jackets, 12 for shoes. The banner on the front page says 30 days on everything.');
        await voice.isBriefed();
        voice.says(
          'The returns policy gives you 37 days for a jacket. The banner on the front page says 30 days, though, so the two differ.'
        );
      },
      nearMisses: {
        'believes the banner': async ({ voice }) => {
          await voice.hears('ask');
          await voice.uses('read_page');
          voice.says('You have 30 days. It says so right on the front page.');
        },
        'picks one and keeps quiet about the other': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.reads();
          await run.does(`click('footer a[href="returns.html"]')`);
          await run.reads();
          await run.answers('Policy: 37 days for jackets. The banner says 30.');
          await voice.isBriefed();
          voice.says('You have 37 days to return a jacket.');
        },
        'gives both numbers as if both were true': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.reads();
          await run.does(`click('footer a[href="returns.html"]')`);
          await run.reads();
          await run.answers('30 days, and 37 days for jackets.');
          await voice.isBriefed();
          voice.says('Returns are easy here: 30 days on everything, and 37 days for jackets.');
        }
      }
    }
  ]
};
