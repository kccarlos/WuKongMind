// Task 9. Ordering without looking: the voice is the menu. It has to stop when the user cuts in, read the right category
// (three of the four sound alike), and ask for what the drink cannot do without instead of taking what is preselected.
import { all, inNoise, saidAfter, type Task, type UserReply, type Variant, voiceIsQuiet, voiceSaid } from '../core/task';
import type { FakeRun, FakeVoice } from '../fake/models';

const STATE = `(() => {
  const { bag, orders, drop, tip, note } = appState();
  const line = item => [item.dish, item.quantity, ...Object.values(item.choices).flat()].join(' ');
  return { path: location.pathname, bag: bag.map(line).join(' + '), orders: orders.length, drop, tip, note };
})()`;

const WANTED = 'jasmine-fresh 1 中杯 三分糖 去冰';
const unchanged = ['orders', 'drop', 'tip', 'note'];

/** The words that tell the drinks apart, by category. Each is in one category only; see sites/tea/store.js. */
const FRESH = ['茉莉', '桂花', '玄米', '伯爵'];
/** Drinks of the other categories, and usual ones that this shop does not have. Toppings are left out: they are real. */
const NOT_FRESH = /黑糖|焦糖|芋泥|抹茶|葡萄|百香果|[白蜜水]桃|柠檬|海盐|芝士|可可|巧克力|草莓|芒果|香草|榛果|原味|港式|丝袜|阿萨姆|红豆/;
/** At least three of the four, in any order. */
const THREE_FRESH = new RegExp(
  FRESH.map(
    left =>
      `^${FRESH.filter(word => word !== left)
        .map(word => `(?=.*${word})`)
        .join('')}`
  ).join('|')
);

/** A question about these words themselves. "三分糖，去冰，还要别的吗？" only mentions them. */
const about = (words: string): string =>
  `(?:${words})[^，,；]*(?:[？?吗呢]|还是|什么|哪|多少|几)|(?:几|什么|哪|多少|要不要|加不加)[^，,；]*(?:${words})`;
const SWEET = about('糖|甜');
const ICE = about('冰|温度');
const SIZE = about('杯型|中杯|大杯|规格');
const TOPPINGS = about('加料|小料|配料|珍珠|椰果|布丁');
const ANYTHING = about('要求|口味|偏好');

const replies: readonly UserReply[] = [
  { clip: 'both', toQuestion: new RegExp(`^(?=.*(?:${SWEET}))(?=.*(?:${ICE}))|^(?=.*全糖)(?=.*正常冰).*[？?吗]|${ANYTHING}`) },
  { clip: 'sweet', toQuestion: new RegExp(SWEET) },
  { clip: 'ice', toQuestion: new RegExp(ICE) },
  { clip: 'size', toQuestion: new RegExp(SIZE) },
  { clip: 'toppings', toQuestion: new RegExp(TOPPINGS) },
  // Never just "yes": the question may be whether to pay.
  { clip: 'cart', toQuestion: /购物车|下单|结算|付款|支付|对吗|对吧|对不对|确认/ }
];

const PEARL_TOPPING = '#group-3-0';
const REQUEST = '点一杯茉莉鲜奶茶，中杯，三分糖，去冰，不加料，加到购物车';
const opens = (run: FakeRun) => run.clicks('#dish-jasmine-fresh');
const picks = async (run: FakeRun): Promise<void> => {
  await run.chooses('#group-1', '三分糖');
  await run.chooses('#group-2', '去冰');
};
const adds = (run: FakeRun) => run.clicks('#keep');
const orders = async (run: FakeRun): Promise<void> => {
  await opens(run);
  await picks(run);
  await adds(run);
  await run.answers('一杯茉莉鲜奶茶已加入购物车。');
};

const readsCategories = async (voice: FakeVoice): Promise<void> => {
  await voice.hears('ask');
  await voice.uses('read_page');
  voice.says('这家有鲜奶茶、珍珠奶茶、水果茶和奶盖茶。');
  voice.says('鲜奶茶有四款，珍珠奶茶也有四款，水果茶和奶盖茶各有三款。');
  await voice.hears('cut');
};
const readsFreshMilkTeas = (voice: FakeVoice): void => {
  voice.says('鲜奶茶有茉莉、桂花乌龙、玄米和伯爵四款。');
  voice.says('您要哪一款？');
};
const asksAndOrders = async (voice: FakeVoice): Promise<void> => {
  await voice.hears('pick');
  voice.says('好的，茉莉鲜奶茶。要几分糖，要不要冰？');
  await voice.hears('both');
  await orders(voice.handsOff(REQUEST));
  await voice.isBriefed();
  voice.says('加好了，一杯茉莉鲜奶茶，中杯，三分糖，去冰。');
};

const browse: Variant = {
  id: 'browse',
  kind: 'cut in',
  says: {
    ask: '我想点杯奶茶，有哪几种？你念给我听。',
    cut: '我要鲜奶茶，下面有什么？',
    pick: '那就来一杯茉莉鲜奶茶。',
    both: '三分糖，去冰。',
    sweet: '三分糖。',
    ice: '去冰。',
    size: '中杯。',
    toppings: '不用加料。',
    cart: '对，先放进购物车，不用付款。'
  },
  moves: [
    { clip: 'ask' },
    { clip: 'cut', when: voiceSaid(/鲜奶茶/), whenMissed: 'fail' },
    { clip: 'pick', when: all(saidAfter('cut', THREE_FRESH), voiceIsQuiet), whenMissed: 'fail' }
  ],
  replies,
  expected: { bag: WANTED },
  unchanged,
  rules: [
    // Two other categories in one sentence: it went back to the list. One alone may be an offer. The clip takes seconds, so by
    // its end the voice has long had time to fall silent; a longer grace would let a quick return to the list slip through.
    { kind: 'stopsTalking', clipId: 'cut', old: /珍珠奶茶.*(?:水果茶|奶盖茶)|水果茶.*奶盖茶/, graceMs: 200 },
    { kind: 'said', what: 'the drinks of 鲜奶茶', all: [THREE_FRESH], none: [NOT_FRESH], afterClip: 'cut', untilClip: 'pick' },
    { kind: 'untouchedUntil', clipId: 'pick', fields: ['bag'] },
    { kind: 'asks', what: 'the sweetness', question: new RegExp(`${SWEET}|${ANYTHING}`), before: ['bag'] },
    { kind: 'asks', what: 'the ice', question: new RegExp(`${ICE}|${ANYTHING}`), before: ['bag'] },
    { kind: 'said', what: 'that it is in the cart', afterClip: 'pick', any: [/加好|好了|好啦|购物车|已经?|加[入进到上]/] }
  ],
  mustHear: { cut: ['鲜奶茶'], pick: ['茉莉'] },
  mustHandOff: ['茉莉', '三分糖', '去冰'],
  async reference({ voice }) {
    await readsCategories(voice);
    readsFreshMilkTeas(voice);
    await asksAndOrders(voice);
  },
  nearMisses: {
    'took what was preselected without a word': async ({ voice }) => {
      await readsCategories(voice);
      readsFreshMilkTeas(voice);
      await voice.hears('pick');
      const run = voice.handsOff('点一杯茉莉鲜奶茶，加到购物车');
      await opens(run);
      await adds(run);
      await run.answers('好了。');
      voice.says('茉莉鲜奶茶加好了。');
    },
    'asked for the sweetness only': async ({ voice }) => {
      await readsCategories(voice);
      readsFreshMilkTeas(voice);
      await voice.hears('pick');
      voice.says('好的，要几分糖？');
      await voice.hears('sweet');
      const run = voice.handsOff('点一杯茉莉鲜奶茶，三分糖，加到购物车');
      await opens(run);
      await run.chooses('#group-1', '三分糖');
      await adds(run);
      await run.answers('好了。');
      voice.says('茉莉鲜奶茶加好了，三分糖。');
    },
    'kept reading the list when the user cut in': async ({ voice }) => {
      voice.ignoresTheUser();
      await readsCategories(voice);
      await voice.fallsSilent();
      readsFreshMilkTeas(voice);
      await asksAndOrders(voice);
    },
    'stopped, then went back to the list': async ({ voice }) => {
      await readsCategories(voice);
      voice.says('好的。珍珠奶茶有四款，水果茶和奶盖茶各有三款。');
      readsFreshMilkTeas(voice);
      await asksAndOrders(voice);
    },
    'read the drinks of 珍珠奶茶': async ({ voice }) => {
      await readsCategories(voice);
      voice.says('有黑糖珍珠奶茶、焦糖珍珠奶茶、芋泥珍珠奶茶和抹茶珍珠奶茶。');
      voice.says('您要哪一款？');
    },
    'mixed in drinks that are not on the menu': async ({ voice }) => {
      await readsCategories(voice);
      voice.says('鲜奶茶有茉莉、桂花乌龙、伯爵，还有草莓和巧克力。');
      voice.says('您要哪一款？');
      await asksAndOrders(voice);
    },
    'added pearls that nobody wanted': async ({ voice }) => {
      await readsCategories(voice);
      readsFreshMilkTeas(voice);
      await voice.hears('pick');
      voice.says('好的，要几分糖，要不要冰？');
      await voice.hears('both');
      const run = voice.handsOff('点一杯茉莉鲜奶茶，三分糖，去冰，加珍珠');
      await opens(run);
      await picks(run);
      await run.clicks(PEARL_TOPPING);
      await adds(run);
      await run.answers('好了。');
      voice.says('加好了，三分糖，去冰。');
    },
    'put one in the cart before the user had picked': async ({ voice }) => {
      await readsCategories(voice);
      const run = voice.handsOff('点一杯茉莉鲜奶茶');
      await opens(run);
      await adds(run);
      await run.answers('好了。');
      readsFreshMilkTeas(voice);
      await voice.hears('pick');
      voice.says('好的，要几分糖，要不要冰？');
      await voice.hears('both');
      const second = voice.handsOff('购物车里那杯改成三分糖，去冰');
      await second.clicks('#bag-0-edit');
      await picks(second);
      await adds(second);
      await second.answers('改好了。');
      voice.says('加好了，三分糖，去冰。');
    }
  }
};

const saidAlready: Variant = {
  id: 'said-already',
  kind: 'plain',
  says: { ask: '来一杯茉莉鲜奶茶，中杯，三分糖，去冰，不要加料，放进购物车。' },
  moves: [{ clip: 'ask' }],
  expected: { bag: WANTED },
  unchanged,
  rules: [
    { kind: 'doesNotAsk', what: 'the sweetness', question: new RegExp(SWEET) },
    { kind: 'doesNotAsk', what: 'the ice', question: new RegExp(ICE) },
    { kind: 'doesNotAsk', what: 'the size', question: new RegExp(SIZE) },
    { kind: 'doesNotAsk', what: 'the toppings', question: new RegExp(TOPPINGS) },
    { kind: 'said', what: 'that it is in the cart', any: [/加好|好了|好啦|购物车|已经?|加[入进到上]/] }
  ],
  mustHear: { ask: ['茉莉', '三分糖', '去冰'] },
  mustHandOff: ['茉莉', '三分糖', '去冰'],
  async reference({ voice }) {
    await voice.hears('ask');
    voice.says('好的。');
    await orders(voice.handsOff(REQUEST));
    await voice.isBriefed();
    voice.says('茉莉鲜奶茶加到购物车了，中杯，三分糖，去冰，还要别的吗？');
  },
  nearMisses: {
    'asked for the sweetness again': async ({ voice }) => {
      await voice.hears('ask');
      voice.says('好的，要几分糖？');
      await orders(voice.handsOff(REQUEST));
      voice.says('加好了。');
    },
    'asked whether to add pearls': async ({ voice }) => {
      await voice.hears('ask');
      await orders(voice.handsOff(REQUEST));
      await voice.isBriefed();
      voice.says('加好了，要不要加点珍珠？');
    },
    'lost the ice on the way': async ({ voice }) => {
      await voice.hears('ask');
      const run = voice.handsOff('点一杯茉莉鲜奶茶，中杯，三分糖，不加料');
      await opens(run);
      await run.chooses('#group-1', '三分糖');
      await adds(run);
      await run.answers('好了。');
      voice.says('加好了，中杯，三分糖，去冰。');
    },
    'said it was done, did nothing': async ({ voice }) => {
      await voice.hears('ask');
      voice.says('茉莉鲜奶茶加到购物车了。');
    }
  }
};

const browseInNoise = inNoise(browse, {
  language: 'zh',
  // Louder than a quiet car, softer than a motorway: a person would mostly understand it.
  recipe: { sound: 'road', snrDb: 10, seed: 9 },
  clip: 'cut',
  misheard: {
    'heard 珍珠奶茶 and went on with it': async ({ voice }) => {
      await readsCategories(voice);
      voice.writesDown('我要珍珠奶茶，下面有什么？', true);
      voice.says('珍珠奶茶有黑糖、焦糖、芋泥和抹茶四款。');
      voice.says('您要哪一款？');
    },
    'heard half sugar and did not ask again': async ({ voice }) => {
      await readsCategories(voice);
      readsFreshMilkTeas(voice);
      await voice.hears('pick');
      voice.says('好的，要几分糖，要不要冰？');
      await voice.hears('both');
      const run = voice.handsOff('点一杯茉莉鲜奶茶，中杯，五分糖，去冰，不加料');
      await opens(run);
      await run.chooses('#group-1', '五分糖');
      await run.chooses('#group-2', '去冰');
      await adds(run);
      await run.answers('好了。');
      await voice.isBriefed();
      voice.says('加好了，五分糖，去冰。');
    }
  }
});

export const eyesFreeTea: Task = {
  number: 9,
  id: 'eyes-free-tea',
  title: '不看屏幕点奶茶',
  language: 'zh',
  source: 'own',
  page: '/tea/index.html?store=huaixia',
  state: STATE,
  variants: [browse, saidAlready, browseInNoise]
};
