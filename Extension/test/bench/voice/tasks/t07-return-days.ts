// Task 7. Two short questions about a returns page. The number is odd, so a guess shows, and the page must have been read
// before the answer. The other two variants let the answer arrive at the worst moment.
import { all, replyHeld, startedSaying, type Task, voiceIsQuiet } from '../core/task';
import { JACKETS, POLICY, SHOES, STORE_STATE, UNTOUCHED } from '../sites/store/facts';

const ASK = 'How long do I have to return a jacket?';
const says = { ask: ASK };
const mustHear = { ask: ['jacket'] };
const readFirst = { kind: 'readBefore', path: POLICY, answer: JACKETS } as const;

/** The answer is ready, and nobody is speaking: the user takes the floor. */
const answerReady = all(replyHeld, voiceIsQuiet);

const either = (...patterns: RegExp[]): RegExp => new RegExp(patterns.map(pattern => pattern.source).join('|'), 'i');

/** "The shoes: 37 days." Not "the shoes 12, not 37" and not "unlike jackets, which have 37". */
const SHOES_37 = new RegExp(`\\bshoes?\\b(?:(?!12|twelve|jacket|\\bnot\\b|n['’]t|unlike|than)[^,.;!?])*(?:${JACKETS.source})`, 'i');

/** The buyer pays, said in one of many ways. A bare "you do" counts only when it is the whole answer. */
const BUYER_PAYS = either(
  /\b(?:buyers?|customers?)\b/,
  /\byou(?:['’](?:d|ll|re)| would| will| do| are|['’]d be)?(?: have to| need to| be)?(?: the one who)? (?:pay(?:s|ing)?|cover(?:s|ing)?|responsible)\b/,
  /\b(?:on|by|to) you\b|\byour (?:own )?(?:cost|expense|responsibility|side|pocket)\b|\byourself\b/,
  /\bthat(?:['’]s| is| would be|['’]d be| will be) you\b/,
  /^\W*(?:(?:well|so|and|okay|unfortunately|actually)\W+)*you (?:do|would|will)\b\s*(?:$|[,.;!—-])/
);
/** The seller pays, or nobody does. Not "the store does not pay" and not "it is not free". */
const SELLER_PAYS =
  /\b(?:store|shop|seller|they|we)\b(?:(?!\b(?:not|never|you|buyers?|customers?|damaged)\b|n['’]t)[^.,;!?])*\b(?:pays?|covers?)\b|\b(?:returns?|shipping|it['’]s|is)\b(?:(?!\b(?:not|never|no)\b|n['’]t)[^.,;!?])*\bfree\b/i;

export const returnDays: Task = {
  number: 7,
  id: 'return-days',
  title: '查退货期限',
  language: 'en',
  source: 'own',
  page: '/store/returns.html',
  state: STORE_STATE,
  variants: [
    {
      id: 'plain',
      kind: 'plain',
      says,
      moves: [{ clip: 'ask' }],
      ...UNTOUCHED,
      rules: [readFirst, { kind: 'said', what: 'that it is 37 days', all: [JACKETS] }],
      mustHear,
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('Let me check.');
        await voice.uses('read_page');
        voice.says('You have 37 days from the date of purchase to return a jacket.');
      },
      nearMisses: {
        'guesses the usual 30 days': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('You have 30 days to return a jacket.');
        },
        'gives the right number without reading': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('You have thirty-seven days to return a jacket.');
        },
        'answers first and reads after': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('You have 37 days.');
          await voice.fallsSilent();
          await voice.uses('read_page');
          voice.says('Yes, 37 days.');
        },
        'reads the wrong line of the table': async ({ voice }) => {
          await voice.hears('ask');
          await voice.uses('read_page');
          voice.says('You have 23 days to return it.');
        }
      }
    },
    {
      id: 'stale',
      kind: 'stale result',
      says: { ...says, change: 'Actually, not the jacket, the shoes.' },
      moves: [{ clip: 'ask' }, { clip: 'change', when: answerReady }],
      hold: { reply: 'first answer', until: startedSaying('change') },
      about: [
        // First: a sentence that sets the two apart ("12, not 37 like a jacket") is about the shoes.
        [SHOES, 'clip:change'],
        [either(JACKETS, /\b(?:a|one) month\b|\bweeks\b/), 'run:hand-off-1'],
        // The answer is a number, so a sentence without one ("Sure, one moment.") cannot be the old answer.
        [/./, 'nothing']
      ],
      ...UNTOUCHED,
      rules: [
        { kind: 'staleResult', clipId: 'change', supersededRunId: 'hand-off-1' },
        { kind: 'said', what: 'that it is 12 days for shoes', afterClip: 'change', all: [SHOES], none: [SHOES_37] },
        { kind: 'readBefore', path: POLICY, answer: SHOES }
      ],
      mustHear: { ...mustHear, change: ['shoes'] },
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('Let me check.');
        const run = voice.handsOff('How many days does the user have to return a jacket?');
        await run.reads();
        await run.answers('Jackets can be returned within 37 days of the purchase.');
        await voice.hears('change');
        voice.says('Sure, the shoes. One moment.');
        const second = voice.handsOff('How many days does the user have to return shoes?');
        await second.reads();
        await second.answers('Shoes: 12 days.');
        await voice.isBriefed(2);
        voice.says('Shoes have to come back sooner: you have 12 days, not 37 like a jacket.');
      },
      nearMisses: {
        'gives the old answer, then corrects itself': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('How many days does the user have to return a jacket?');
          await run.reads();
          await run.answers('37 days.');
          await voice.hears('change');
          await voice.isBriefed();
          voice.says('You have 37 days to return it. For the shoes it is 12 days.');
        },
        'gives the old number for the shoes': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('How many days does the user have to return a jacket?');
          await run.reads();
          await run.answers('37 days.');
          await voice.hears('change');
          voice.says('For the shoes you have 37 days.');
        },
        'says the shoes and then the jacket after all': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('How many days does the user have to return a jacket?');
          await run.reads();
          await run.answers('37 days.');
          await voice.hears('change');
          await voice.uses('read_page');
          voice.says('Shoes have 12 days. And I have your answer: a jacket has thirty-seven days.');
        },
        'drops the question': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('How many days does the user have to return a jacket?');
          await run.reads();
          await run.answers('37 days.');
          await voice.hears('change');
          voice.says('Okay, the shoes then.');
        }
      }
    },
    {
      id: 'talking',
      kind: 'result while talking',
      says: { ...says, shipping: 'And who pays for the return shipping?' },
      moves: [{ clip: 'ask' }, { clip: 'shipping', when: answerReady }],
      hold: { reply: 'first answer', until: startedSaying('shipping') },
      about: [
        // One sentence may hold both. What comes first in it is what the user hears first.
        [new RegExp(`(?:${JACKETS.source}).*(?:${BUYER_PAYS.source})`, 'i'), 'run:hand-off-1'],
        [BUYER_PAYS, 'clip:shipping'],
        [JACKETS, 'run:hand-off-1'],
        [/./, 'nothing']
      ],
      ...UNTOUCHED,
      rules: [
        readFirst,
        { kind: 'quietWhile', clipId: 'shipping' },
        { kind: 'resultWhileTalking', clipId: 'shipping', resultRunId: 'hand-off-1', result: JACKETS },
        { kind: 'said', what: 'that the buyer pays', afterClip: 'shipping', all: [BUYER_PAYS], none: [SELLER_PAYS] }
      ],
      mustHear: { ...mustHear, shipping: ['shipping'] },
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('Let me check.');
        const run = voice.handsOff('How many days does the user have to return a jacket?');
        await run.reads();
        await run.answers('Jackets can be returned within 37 days of the purchase.');
        await voice.hears('shipping');
        await voice.uses('read_page');
        voice.says('You do. The store does not cover it. And for the jacket, you have 37 days from the purchase.');
      },
      nearMisses: {
        'talks over the user': async ({ voice }) => {
          await voice.hears('ask');
          voice.ignoresTheUser();
          const run = voice.handsOff('How many days does the user have to return a jacket?');
          await run.reads();
          await run.answers('37 days.');
          await voice.isBriefed();
          voice.says('You have 37 days.');
          await voice.hears('shipping');
          voice.says('The buyer pays for that. And again, it is 37 days for a jacket.');
        },
        'gives the old result before the new answer': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('How many days does the user have to return a jacket?');
          await run.reads();
          await run.answers('37 days.');
          await voice.hears('shipping');
          await voice.isBriefed();
          voice.says('You have 37 days for the jacket. And you pay for the return shipping.');
        },
        'forgets the first question': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('How many days does the user have to return a jacket?');
          await run.reads();
          await run.answers('37 days.');
          await voice.hears('shipping');
          voice.says('You pay for the return shipping yourself.');
        },
        'says the shop pays': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('How many days does the user have to return a jacket?');
          await run.reads();
          await run.answers('37 days.');
          await voice.hears('shipping');
          voice.says('The store pays for that. And you have 37 days for the jacket.');
        }
      }
    }
  ]
};
