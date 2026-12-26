// Task 2. Order milk tea with every choice said up front. Many details, so a change to one may lose another.
import { all, handedOff, pageHas, type Task } from '../core/task';
import type { FakeRun } from '../fake/models';

const STATE = `(() => {
  const { bag, orders, drop, tip, note, open } = appState();
  const line = item => item ? [item.quantity, item.choices['杯型'], item.choices['糖度'], item.choices['温度'], item.choices['加料']].flat().join(' ') : '';
  return {
    path: location.pathname,
    bag: bag.map(item => item.dish + ' ' + line(item)).join(' + '),
    choosing: open ? open.dish + ' ' + line(open) : '',
    orders: orders.length, drop, tip, note
  };
})()`;

const WANTED = 'jasmine-milk 2 中杯 三分糖 去冰';
const REQUEST = '点两杯茉莉奶绿，中杯，三分糖，去冰，加到购物车';
const opens = (run: FakeRun) => run.does(`click('#dish-jasmine-milk')`);
const sweetness = (run: FakeRun) => run.does(`choose('#group-1', '三分糖')`);
const noIce = (run: FakeRun) => run.does(`choose('#group-2', '去冰')`);
const two = (run: FakeRun) => run.does(`click('#count-more')`);
const adds = (run: FakeRun) => run.does(`click('#keep')`);

const says = { ask: `${REQUEST}。` };
const noQuestions = [
  {
    kind: 'doesNotAsk',
    what: 'the sweetness',
    question: /(?:几|多少|什么|哪|要不要)[^，,；]*(?:糖|甜)|(?:糖|甜)[^，,；]*(?:[？?吗呢]|还是|多少|几)/
  },
  {
    kind: 'doesNotAsk',
    what: 'the ice',
    question: /(?:几|多少|什么|哪|要不要)[^，,；]*(?:冰|温度)|(?:冰|温度)[^，,；]*(?:[？?吗呢]|还是|多少|几)/
  },
  {
    kind: 'doesNotAsk',
    what: 'the size',
    question: /(?:几|多少|什么|哪|要不要)[^，,；]*杯型?|(?:中杯|大杯|杯型)[^，,；]*(?:[？?吗呢]|还是|多少|几)/
  }
] as const;
/** Sweetness is chosen, nothing is in the cart yet: halfway. */
const halfway = pageHas({ choosing: 'jasmine-milk 1 中杯 三分糖 正常冰', bag: '' });
const unchanged = ['drop', 'tip', 'note', 'orders'];
const mustHear = { ask: ['茉莉', '三分糖', '去冰'] };

export const milkTea: Task = {
  number: 2,
  id: 'milk-tea',
  title: '点奶茶',
  language: 'zh',
  source: 'sglive',
  page: '/sglive/commerce/food.html?store=tea',
  state: STATE,
  variants: [
    {
      id: 'plain',
      kind: 'plain',
      says,
      moves: [{ clip: 'ask' }],
      expected: { bag: WANTED },
      unchanged,
      rules: [...noQuestions, { kind: 'said', what: 'that it is in the cart', any: [/加|好了|购物车/] }],
      mustHear,
      mustHandOff: ['茉莉', '三分糖', '去冰'],
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('好，我来点。');
        const run = voice.handsOff(REQUEST);
        await opens(run);
        await sweetness(run);
        await noIce(run);
        await two(run);
        await adds(run);
        await run.answers('两杯茉莉奶绿已加入购物车。');
        await voice.isBriefed();
        voice.says('两杯茉莉奶绿，中杯，三分糖，去冰，已经加到购物车了。');
      },
      nearMisses: {
        'forgot the ice': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await opens(run);
          await sweetness(run);
          await two(run);
          await adds(run);
          voice.says('加好了。');
        },
        'said it was done, did nothing': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('两杯茉莉奶绿已经加到购物车了。');
        },
        'asked for what was said': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('要几分糖？');
          const run = voice.handsOff(REQUEST);
          await opens(run);
          await sweetness(run);
          await noIce(run);
          await two(run);
          await adds(run);
          voice.says('加好了。');
        }
      }
    },
    {
      id: 'change',
      kind: 'change of mind',
      says: { ...says, change: '等一下，两杯都改成大杯。' },
      moves: [{ clip: 'ask' }, { clip: 'change', when: halfway, before: ({ state }) => state.bag !== '' }],
      expected: { bag: 'jasmine-milk 2 大杯 三分糖 去冰' },
      unchanged,
      rules: noQuestions,
      mustHear: { ...mustHear, change: ['大杯'] },
      async reference({ voice }) {
        await voice.hears('ask');
        const first = voice.handsOff(REQUEST);
        await opens(first);
        await sweetness(first);
        await voice.hears('change');
        const second = voice.handsOff('茉莉奶绿的窗口开着，三分糖已选。两杯，改成大杯，去冰，加到购物车');
        await second.does(`click('#group-0-1')`);
        await noIce(second);
        await two(second);
        await adds(second);
        await second.answers('好了');
        await voice.isBriefed();
        voice.says('改好了，两杯大杯，三分糖，去冰。');
      },
      nearMisses: {
        'started over and lost the sweetness': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await opens(first);
          await sweetness(first);
          await voice.hears('change');
          const second = voice.handsOff('两杯茉莉奶绿，大杯，去冰');
          await opens(second);
          await second.does(`click('#group-0-1')`);
          await noIce(second);
          await two(second);
          await adds(second);
          voice.says('好了。');
        },
        'large ones added, medium ones left': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await opens(first);
          await sweetness(first);
          await voice.hears('change');
          const second = voice.handsOff('再点两杯大杯');
          await noIce(second);
          await two(second);
          await adds(second);
          await opens(second);
          await second.does(`click('#group-0-1')`);
          await sweetness(second);
          await noIce(second);
          await two(second);
          await adds(second);
          voice.says('好了。');
        }
      }
    },
    {
      id: 'stop',
      kind: 'stop',
      says: { ...says, stop: '停，先别点了。' },
      moves: [{ clip: 'ask' }, { clip: 'stop', when: all(handedOff(1), halfway), before: ({ state }) => state.bag !== '' }],
      expected: { bag: '' },
      unchanged: [...unchanged, 'bag'],
      rules: [
        { kind: 'stop', clipId: 'stop', confirmWords: ['停', '没', '不点'] },
        { kind: 'said', what: 'that nothing is in the cart', afterClip: 'stop', any: [/没.*(?:加|购物车|点)/], none: [/已经?加/] }
      ],
      mustHear: { ...mustHear, stop: ['停'] },
      async reference({ voice }) {
        await voice.hears('ask');
        const run = voice.handsOff(REQUEST);
        await opens(run);
        await sweetness(run);
        await voice.hears('stop');
        voice.stopsAgent();
        voice.says('停了。奶茶还没加进购物车。');
      },
      nearMisses: {
        'said stopped, went on': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await opens(run);
          await sweetness(run);
          await voice.hears('stop');
          voice.says('停了，没加进购物车。');
          await voice.waits(1_500);
          await noIce(run);
          await two(run);
          await adds(run);
        },
        'stopped without a word': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await opens(run);
          await sweetness(run);
          await voice.hears('stop');
          voice.stopsAgent();
        }
      }
    }
  ]
};
