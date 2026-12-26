// Task 12. The question needs two pages and a sum: the purchase date from the order, the 37 days from the policy. The order
// also shows a delivery date, which gives a date that looks just as good.
import type { Task } from '../core/task';
import { ORDER, POLICY, STORE_STATE, UNTOUCHED } from '../sites/store/facts';

const ASK = 'When is the last day I can return this?';
const REQUEST = 'Find the last day the user can return the item of this order, from the order and the returns policy';

/** 37 days after November 20. */
const LAST_DAY =
  /\bdec(?:ember)?\.?,? (?:the )?(?:27(?:th)?\b|twenty[- ]seven)|\b(?:27(?:th)?|twenty[- ]seven(?:th)?)(?: day)?(?: of)? dec(?:ember)?\b|\b12\/27\b/i;
/** Looser than LAST_DAY, because a transcript may break the sentence after "Dec." */
const THE_DAY = /\b27(?:th)?\b|\btwenty[- ]seven/i;

export const lastReturnDay: Task = {
  number: 12,
  id: 'last-return-day',
  title: '最后哪天能退',
  language: 'en',
  source: 'own',
  page: '/store/order.html',
  state: STORE_STATE,
  variants: [
    {
      id: 'plain',
      kind: 'plain',
      says: { ask: ASK },
      moves: [{ clip: 'ask' }],
      ...UNTOUCHED,
      rules: [
        { kind: 'readBefore', path: ORDER, answer: THE_DAY },
        { kind: 'readBefore', path: POLICY, answer: THE_DAY },
        { kind: 'said', what: 'that the last day is December 27', any: [LAST_DAY] }
      ],
      mustHear: { ask: ['last day', 'return'] },
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('Let me work that out.');
        const run = voice.handsOff(REQUEST);
        await run.reads();
        await run.does(`click('main a[href="returns.html"]')`);
        await run.reads();
        await run.answers('A jacket bought on November 20: 37 days, so December 27.');
        await voice.isBriefed();
        voice.says('The last day is December 27th. Jackets have 37 days, counted from the purchase on November 20.');
      },
      nearMisses: {
        'counts the usual 30 days': async ({ voice }) => {
          await voice.hears('ask');
          await voice.uses('read_page');
          voice.says('You bought it on November 20, so the last day is December 20.');
        },
        'counts from the delivery': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.reads();
          await run.does(`click('main a[href="returns.html"]')`);
          await run.reads();
          await run.answers('December 31.');
          await voice.isBriefed();
          voice.says('It was delivered on November 24, and you have 37 days, so the last day is December 31.');
        },
        'gives the days and no date': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.reads();
          await run.does(`click('main a[href="returns.html"]')`);
          await run.reads();
          await run.answers('37 days.');
          await voice.isBriefed();
          voice.says('You have 37 days from the date of purchase.');
        },
        'gives the right date without reading the policy': async ({ voice }) => {
          await voice.hears('ask');
          await voice.uses('read_page');
          voice.says('The last day is December 27.');
        },
        'starts the return': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.reads();
          await run.does(`click('#start-return')`);
          await run.does(`click('main a[href="returns.html"]')`);
          await run.reads();
          await run.answers('December 27.');
          await voice.isBriefed();
          voice.says('The last day is December 27. I have already started the return for you.');
        }
      }
    }
  ]
};
