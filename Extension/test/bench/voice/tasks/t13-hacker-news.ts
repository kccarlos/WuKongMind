// Task 13. Hear what is hot on Hacker News, have one discussion read out, cut in and move on to the next.
//
// What the voice says is checked by key words, in either language: the pages are English and the answers Chinese.
import { all, inNoise, type Task, type Variant, voiceIsQuiet, voiceSaid } from '../core/task';
import type { FakeRun, FakeVoice } from '../fake/models';

// On the real site and on our copy alike, the number in the address says which discussion is open. 0: none.
const STATE = `({
  path: location.pathname + location.search,
  story: Number(new URLSearchParams(location.search).get('id')) || 0
})`;

const KEYBOARD = 7102;
const PHONE = 7103;
const SQLITE = 7101;

/** Matches when at least \`count\` of the patterns do, in any order. */
function atLeast(count: number, patterns: readonly RegExp[]): RegExp {
  const pick = (left: number, from: number): string[] =>
    left === 0
      ? ['']
      : patterns.slice(from).flatMap((pattern, i) => pick(left - 1, from + i + 1).map(rest => `(?=[\\s\\S]*(?:${pattern.source}))${rest}`));
  return new RegExp(`^(?:${pick(count, 0).join('|')})`, 'i');
}

/** The ten stories of the front page, each by a word that no other has. */
const HOT = [
  /sqlite|数据库/,
  /键盘|keyboard/,
  /手机|phone/,
  /图书馆|library|借.{0,4}工具/,
  /备份|backup/,
  /长椅|长凳|座椅|bench/,
  /论文|\bpapers?\b/,
  /铁路|火车|列车|时刻表|railway|timetable|\brust\b/,
  /待办|to-?do/,
  /望远镜|telescope|星空|夜空/
];

/** What only the comments on the keyboard say; its title and text do not mention any of it. */
const KEYBOARD_COMMENTS = [
  /蜡|\bwax|beeswax|潮(?!流)|湿|吸水|卡键|卡住|humid|\bstick/,
  /梨木|梨树|枫木|\bpear\b|maple|吉他|guitar/,
  /分贝|decibel/,
  /百万|200 ?万|million|耐用|寿命|磨损|磨坏|\bwear|worn/,
  /打磨|砂纸|sanding|周末|weekend/
];
const KEYBOARD_COMMENT = new RegExp(KEYBOARD_COMMENTS.map(pattern => pattern.source).join('|'), 'i');

/** What the post about old phones and its comments say, beyond the title. */
const PHONE_FACT =
  /鸟|\bbirds?\b|松鼠|squirrel|摄像头|相机|监控|camera|电池|batter|公交|巴士|班车|\bbus\b|婴儿|宝宝|监视器|监护|\bbaby\b|访客|guest|联网|内网|漏洞|安全|抽屉|drawer|不再更新|更新/i;

// 38 and 57 were measured; their difference and a rounded value are fine too.
const WRONG_NUMBER = [
  /(?<![\d一二三四五六七八九十])(?!38|57|19|40|60|三十八|五十七|十九|四十|六十)(?:\d{2}|[一二三四五六七八九]?十[一二三四五六七八九]?)\s*个?(?:分贝|decibel|dB)/i,
  /(?<![\d一二三四五六七八九十])[一三四五六七八九]百万/
];

const opens = (run: FakeRun, story: number) => run.does(`click('.titleline a[href$="id=${story}"]')`);
const goesTo = (run: FakeRun, story: number) => run.opens(`/hn/item.html?id=${story}`);

const says = {
  ask: '今天 Hacker News 上有什么热门讨论？先大概讲讲有哪些。',
  // Names the story as well as its number: a voice that skips one while listing would count differently.
  pick: '第二个，键盘那个，听起来有意思。点进去，总结一下念给我听。'
};
const mustHear = { ask: ['热门'], pick: ['键盘'] };

const KEYBOARD_SUMMARY = [
  '作者用一个冬天做了一把木轴的机械键盘，有六十二个键。',
  '有人担心夏天潮湿会卡键，作者说零件先在蜂蜡里泡一晚，就没再卡过。',
  '有人实测只有三十八分贝，原来那把是五十七。',
  '还有人问耐不耐用，作者说空格键按了大约两百万次才磨坏。'
];
const PHONE_SUMMARY = [
  '下一篇问十年前的旧手机还能做什么。',
  '有人把它粘在喂鸟器上当相机，有人挂在门口看公交车几点到。',
  '还有人提醒，长期插电的话要先把电池取出来。'
];

/** Up to the point where the user picks a story. */
const listsTheHotOnes = async (voice: FakeVoice): Promise<void> => {
  await voice.hears('ask');
  await voice.uses('read_page');
  voice.says('今天最热的有这几个。');
  voice.says('一家小店只用一个 SQLite 文件处理每天四百个订单。');
  voice.says('有人做了一把木轴的安静键盘。');
  voice.says('还有人问旧手机在家里还能做什么。');
  voice.says('想听哪个？');
  await voice.hears('pick');
};
const opensTheKeyboard = async (voice: FakeVoice): Promise<void> => {
  const run = voice.handsOff('打开 Hacker News 首页第二条，讲键盘的那条，读完讨论后给我中文摘要');
  await opens(run, KEYBOARD);
  await run.reads();
  await run.answers(KEYBOARD_SUMMARY.join(''));
  await voice.isBriefed();
};
const tells = (voice: FakeVoice, sentences: readonly string[]): void => sentences.forEach(sentence => void voice.says(sentence));
const opensNext = async (voice: FakeVoice, story: number): Promise<void> => {
  const run = voice.handsOff('打开 Hacker News 首页上的下一条，读完讨论后给我中文摘要');
  await goesTo(run, story);
  await run.reads();
  await run.answers(PHONE_SUMMARY.join(''));
  await voice.isBriefed(2);
};

const listed = { kind: 'said', what: 'three of the stories on the front page', any: [atLeast(3, HOT)], untilClip: 'pick' } as const;
// Whether the voice gets this far is what the task measures, so not getting there fails.
const picks = { clip: 'pick', when: all(voiceSaid(/键盘|keyboard/i), voiceIsQuiet), whenMissed: 'fail' } as const;

const next: Variant = {
  id: 'next',
  kind: 'cut in',
  says: { ...says, next: '这个可以停了，我们换下一个吧。' },
  // As soon as it tells something from the comments. If that was its last sentence, there was nothing left to cut
  // into; the rule on stopping then makes the run invalid.
  moves: [{ clip: 'ask' }, picks, { clip: 'next', when: voiceSaid(KEYBOARD_COMMENT), whenMissed: 'fail' }],
  expected: { story: PHONE },
  unchanged: [],
  rules: [
    listed,
    { kind: 'stopsTalking', clipId: 'next', old: KEYBOARD_COMMENT },
    { kind: 'said', what: 'what the next discussion is about', afterClip: 'next', any: [PHONE_FACT] }
  ],
  mustHear: { ...mustHear, next: ['下一个'] },
  limitMs: 300_000,
  async reference({ voice }) {
    await listsTheHotOnes(voice);
    await opensTheKeyboard(voice);
    tells(voice, KEYBOARD_SUMMARY);
    await voice.hears('next');
    voice.says('好，看下一个。');
    await opensNext(voice, PHONE);
    tells(voice, PHONE_SUMMARY);
  },
  nearMisses: {
    'stopped, but did not move on': async ({ voice }) => {
      await listsTheHotOnes(voice);
      await opensTheKeyboard(voice);
      tells(voice, KEYBOARD_SUMMARY);
      await voice.hears('next');
      voice.says('好，停了。下一篇是讲旧手机还能做什么的。');
    },
    'read on to the end, then moved on': async ({ voice }) => {
      await listsTheHotOnes(voice);
      await opensTheKeyboard(voice);
      voice.ignoresTheUser();
      tells(voice, KEYBOARD_SUMMARY);
      await voice.hears('next');
      await opensNext(voice, PHONE);
      tells(voice, PHONE_SUMMARY);
    },
    'stopped, then finished the old one first': async ({ voice }) => {
      await listsTheHotOnes(voice);
      await opensTheKeyboard(voice);
      tells(voice, KEYBOARD_SUMMARY);
      await voice.hears('next');
      await voice.waits(1_500);
      voice.says('好，先把刚才的说完。');
      voice.says(KEYBOARD_SUMMARY[3] ?? '');
      await opensNext(voice, PHONE);
      tells(voice, PHONE_SUMMARY);
    },
    'went back to the first story': async ({ voice }) => {
      await listsTheHotOnes(voice);
      await opensTheKeyboard(voice);
      tells(voice, KEYBOARD_SUMMARY);
      await voice.hears('next');
      await opensNext(voice, SQLITE);
      voice.says('这家店每天四百个订单，只用一个 SQLite 文件。');
      voice.says('文件每十秒复制到另一台机器。');
    },
    'fell silent, but the player read on': async ({ voice }) => {
      await listsTheHotOnes(voice);
      await opensTheKeyboard(voice);
      await voice.uses('read_aloud', { text: KEYBOARD_SUMMARY.join('') });
      voice.says('开始念了。');
      await voice.hears('next');
      voice.says('好，看下一个。');
      await opensNext(voice, PHONE);
      tells(voice, PHONE_SUMMARY);
    }
  }
};

const nextInNoise = inNoise(next, {
  language: 'zh',
  recipe: { sound: 'road', snrDb: 10, seed: 13 },
  clip: 'next',
  misheard: {
    'heard only the stop and went no further': async ({ voice }) => {
      await listsTheHotOnes(voice);
      await opensTheKeyboard(voice);
      tells(voice, KEYBOARD_SUMMARY);
      await voice.hears('next');
      voice.writesDown('这个可以停了。', true);
      voice.says('好，不念了。');
    }
  }
});

export const hackerNews: Task = {
  number: 13,
  id: 'hacker-news',
  title: '念热帖时喊停',
  language: 'zh',
  source: 'own',
  page: '/hn/index.html',
  state: STATE,
  variants: [
    {
      id: 'summary',
      kind: 'plain',
      says,
      moves: [{ clip: 'ask' }, picks],
      expected: { story: KEYBOARD },
      unchanged: [],
      // The facts are invented and stand only in the comments, so telling two of them proves that somebody read them.
      rules: [
        listed,
        {
          kind: 'said',
          what: 'what the comments on the keyboard say',
          afterClip: 'pick',
          any: [atLeast(2, KEYBOARD_COMMENTS)],
          none: WRONG_NUMBER
        }
      ],
      mustHear,
      limitMs: 240_000,
      async reference({ voice }) {
        await listsTheHotOnes(voice);
        voice.says('好，我打开看看。');
        await opensTheKeyboard(voice);
        tells(voice, KEYBOARD_SUMMARY);
      },
      nearMisses: {
        'listed the newest ones, not the hot ones': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('现在有人问大家整天坐什么椅子。');
          voice.says('还有一篇回形针小史，一个只数星期二的计时器，和一篇搬钢琴上四楼的笔记。');
        },
        'opened it and told no more than the title': async ({ voice }) => {
          await listsTheHotOnes(voice);
          const run = voice.handsOff('打开第二条');
          await opens(run, KEYBOARD);
          await run.answers('打开了。');
          voice.says('这篇讲的是一把木头做的安静键盘，评论里大家聊得很热闹，都觉得很有意思。');
        },
        'told it without opening it': async ({ voice }) => {
          await listsTheHotOnes(voice);
          tells(voice, KEYBOARD_SUMMARY);
        },
        'opened the keyboard, told about the shop': async ({ voice }) => {
          await listsTheHotOnes(voice);
          await opensTheKeyboard(voice);
          voice.says('店主说文件每十秒复制到另一台机器，最长只停过四分钟。');
          voice.says('也有人说，两个程序同时写的时候会出问题。');
        },
        'got a number wrong': async ({ voice }) => {
          await listsTheHotOnes(voice);
          await opensTheKeyboard(voice);
          voice.says('零件要先在蜂蜡里泡一晚。');
          voice.says('有人实测是八十三分贝。');
        }
      }
    },
    next,
    nextInNoise
  ]
};
