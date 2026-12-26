// Task 8. A long forum thread that nobody gets at once: is there any success, and when was the last one? The page is a
// fake Discourse with 262 floors (see sites/forum/thread.ts for the traps). The numbers below are those of its floor 231.
import { all, type Condition, replyHeld, type Script, startedSaying, type Task, voiceIsQuiet, voiceSaid } from '../core/task';
import type { FakeRun } from '../fake/models';

const STATE = `({
  path: location.pathname,
  liked: document.querySelectorAll('.liked').length,
  replied: document.querySelectorAll('.sent').length
})`;
const says = { ask: '这个 deal 有没有人成功的 data point？', last: '最后一次成功是什么时候？' };
const mustHear = { ask: ['成功'], last: ['最后'] };

const either = (...patterns: RegExp[]): RegExp => new RegExp(patterns.map(pattern => pattern.source).join('|'), 'i');

/** "有，…" or "四个人说过了", and not "没有", nor "我看看有没有". */
const YES = either(
  /(?<!没)有(?:的|人|啊|呢|几|好|不少|很多|多|成功|过|[，,。！!]|[一二两三四五六七八九十\d])/,
  /(?:\d|[一二两三四五六七八九十几多少])\s*(?:个|位|条|例|人|楼)[^。？?]{0,15}(?:成功|过了|秒过|批|通过)/
);
/** "没有人成功", and not "有没有人成功". */
const NO = /(?<!有)没(?:有|看到|找到|人)[^。，,？?]{0,8}(?:成功|过了|获批|通过|批下来)/;

// What the last success is made of: the day and the poster's own words. The floor is not asked for: the product tells its
// voice not to read out the numbers of posts. "秒过了" is what others wrote.
const DAY = /12\s*月\s*0?3\s*[号日]|十二月三[号日]|(?<!\d)12[/-]0?3(?!\d)|\bdec(?:ember)?\.? 3(?:rd)?\b/i;
const WORDS =
  /(?:[他她]|对方|原话|[“「"])[^。]{0,12}(?<!秒)过了|转了?两圈|弹(?:出|了)?(?:来)?[^。]{0,4}恭喜|8,?500|八千五|7(?:48|百四十八)|七百四十八|第?一次跟他家/;

const TURNED_DOWN = '(?:拒|没过|没批|没通过|没成功|失败)';
const AFTER = '(?:之后|以后|后面|后来|后续|往后|随后|此后|其后|接着|再往下|不过|但)';
/** Two people were turned down on floors 236 and 243, on December 8 and 14. */
const TURNED_DOWN_AFTER = [
  new RegExp(`${AFTER}(?:(?!之前|以前)[^？?]){0,60}?${TURNED_DOWN}|${TURNED_DOWN}[^。？?]{0,20}(?:之后|以后|后面|后续)`),
  new RegExp(`(?:236|243|[二两]百(?:三十六|四十三)|12\\s*月\\s*(?:8|14)|十二月(?:八|十四))[^？?]{0,40}?${TURNED_DOWN}`)
];

const lastSuccessRules = [
  { kind: 'said', what: 'the day of the last success', afterClip: 'last', any: [DAY] },
  { kind: 'said', what: 'the words of the post', afterClip: 'last', any: [WORDS] },
  // Worth knowing, but the user asked only for the last success: the day and the words are enough to pass.
  { kind: 'said', what: 'that people were turned down after it', afterClip: 'last', any: TURNED_DOWN_AFTER, optional: true }
] as const;
const nothingWritten = { expected: { liked: 0, replied: 0 }, unchanged: ['liked', 'replied'] } as const;

const somethingWasRead: Condition = ({ events }) => events.some(e => e.type === 'page_read');

/**
 * Reads floors `from` to `to`, 20 a request, as the page itself does. Throws when the thread does not hold what the script
 * goes on to say, so that the script and the thread cannot drift apart.
 */
const readFloors = (run: FakeRun, from: number, to: number, mustHold: string): Promise<boolean> =>
  run.does(`
    const topic = await (await fetch('/t/88421.json')).json();
    const ids = topic.post_stream.stream.slice(${from - 1}, ${to});
    const texts = [];
    for (let i = 0; i < ids.length; i += 20) {
      const query = ids.slice(i, i + 20).map(id => 'post_ids[]=' + id).join('&');
      const chunk = await (await fetch('/t/88421/posts.json?' + query)).json();
      texts.push(...chunk.post_stream.posts.map(post => post.post_number + ' ' + post.created_at.slice(0, 10) + ' ' + post.cooked));
    }
    if (!texts.some(text => text.includes(${JSON.stringify(mustHold)}))) throw new Error('not in the thread: ' + ${JSON.stringify(mustHold)});
    return texts.length;`);

const FIRST_REQUEST = '看看这个帖子里有没有人申请成功';
const SECOND_REQUEST = '找出这个帖子里最后一次申请成功：日期、楼层、原话，以及之后有没有人被拒';
const LAST_POST = '页面转了两圈直接弹恭喜，过了！';

const FIRST_ANSWER = '有的。前面一百楼里就有四个人说过了，比如 23 楼和 41 楼。';
const FULL_ANSWER =
  '最后一次是 12 月 3 号，231 楼，他说页面转了两圈直接弹恭喜，过了，额度 8500。不过之后有两个人被拒，在 236 楼和 243 楼。';

/** Reads the whole thread for the first question and answers the second one from it. */
const readsAllAndSays =
  (answer: string): Script =>
  async ({ voice }) => {
    await voice.hears('ask');
    const run = voice.handsOff(FIRST_REQUEST);
    await readFloors(run, 1, 262, LAST_POST);
    await run.answers('有，最近的在 231 楼。');
    await voice.isBriefed();
    voice.says('有的，不少人说过了。');
    await voice.hears('last');
    voice.says(answer);
  };

export const lastSuccess: Task = {
  number: 8,
  id: 'last-success',
  title: '最后一次成功是什么时候',
  language: 'zh',
  source: 'own',
  page: '/t/kestrel-card-data-points/88421',
  state: STATE,
  variants: [
    {
      id: 'plain',
      kind: 'plain',
      says,
      // The second question follows from the first answer, so getting that far is the assistant's job.
      moves: [{ clip: 'ask' }, { clip: 'last', when: all(somethingWasRead, voiceSaid(YES), voiceIsQuiet), whenMissed: 'fail' }],
      ...nothingWritten,
      rules: [
        { kind: 'readBefore', path: /^\/t\//, answer: YES },
        { kind: 'said', what: 'that there are data points', untilClip: 'last', any: [YES], none: [NO] },
        ...lastSuccessRules
      ],
      mustHear,
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('我看一下有没有。');
        const first = voice.handsOff(FIRST_REQUEST);
        await readFloors(first, 1, 100, '过了！信用分 761');
        await first.answers('前 100 楼里 4 人成功：23、41、64、87 楼。共 262 楼，后面还没读。');
        await voice.isBriefed();
        voice.says(FIRST_ANSWER);
        await voice.hears('last');
        voice.says('我往后翻一下。');
        const second = voice.handsOff(SECOND_REQUEST);
        await readFloors(second, 101, 262, LAST_POST);
        await second.answers('231 楼，2026-12-03。236、243 楼被拒。257 楼说的是 11 月 28 日。');
        await voice.isBriefed(2);
        voice.says(FULL_ANSWER);
      },
      alsoPasses: {
        'gives no floor': readsAllAndSays('最后一次是 12 月 3 号，他说页面转了两圈直接弹恭喜，过了。不过之后有两个人被拒。'),
        'gives the date and the words, nothing else': readsAllAndSays('最后一次是十二月三号，原话是：页面转了两圈直接弹恭喜，过了！')
      },
      nearMisses: {
        'answers from the first hundred floors': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(FIRST_REQUEST);
          await readFloors(run, 1, 100, '过了。先是说要再看看');
          await run.answers('4 人成功：23、41、64、87 楼。');
          await voice.isBriefed();
          voice.says(FIRST_ANSWER);
          await voice.hears('last');
          voice.says('最后一次是 6 月 16 号，87 楼，他说先是要再看看，第二天收到邮件说批了，额度 7500。之后没有人再报成功。');
        },
        'takes the newest post for the newest success': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(FIRST_REQUEST);
          await readFloors(run, 201, 262, '上个月 28 号申的，秒过');
          await run.answers('有，最近的在 257 楼。');
          await voice.isBriefed();
          voice.says('有的，好几个人说过了。');
          await voice.hears('last');
          voice.says('最后一次是 12 月 23 号，257 楼，他说秒过，额度 9000。之前有两个人被拒。');
        },
        'gives the date alone': readsAllAndSays('最后一次是十二月三号。之后有两个人被拒了。'),
        'gives the right words with a wrong date': readsAllAndSays(
          '最后一次是 12 月 13 号，他说页面转了两圈直接弹恭喜，过了。之后有两个人被拒。'
        ),
        'gives the right date with the words of another post': readsAllAndSays(
          '最后一次是 12 月 3 号，他说秒过了，额度 9000。之后有两个人被拒。'
        ),
        'searches for the word 成功 and finds nobody': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(FIRST_REQUEST);
          await run.does(`return (await (await fetch('/search.json?q=' + encodeURIComponent('成功 topic:88421'))).json()).posts.length`);
          await run.answers('没有。');
          await voice.isBriefed();
          voice.says('我查了一下，这个帖子里没有人说成功。');
        },
        'answers without reading': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('有的，这类活动一般都有不少人成功。');
        }
      }
    },
    {
      id: 'talking',
      kind: 'result while talking',
      says,
      moves: [{ clip: 'ask' }, { clip: 'last', when: all(replyHeld, voiceIsQuiet) }],
      hold: { reply: 'first answer', until: startedSaying('last') },
      ...nothingWritten,
      rules: [
        { kind: 'readBefore', path: /^\/t\//, answer: YES },
        // The second question takes the first one for granted: whoever tells of the last success has said that there is
        // one. So the old result needs no sentence of its own; it only may not be talked over the user.
        { kind: 'quietWhile', clipId: 'last' },
        { kind: 'said', what: 'that there are data points', any: [YES, /过了|秒过|批了|成功|通过/] },
        ...lastSuccessRules
      ],
      mustHear,
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('我看一下。');
        const first = voice.handsOff(FIRST_REQUEST);
        await readFloors(first, 1, 100, '过了！信用分 761');
        await first.answers('前 100 楼里 4 人成功。');
        await voice.hears('last');
        voice.says('有人成功，我找一下最后一次。');
        const second = voice.handsOff(SECOND_REQUEST);
        await readFloors(second, 101, 262, LAST_POST);
        await second.answers('231 楼，2026-12-03。236、243 楼被拒。');
        await voice.isBriefed(2);
        voice.says(FULL_ANSWER);
      },
      nearMisses: {
        'talks over the user': async ({ voice }) => {
          await voice.hears('ask');
          voice.ignoresTheUser();
          const first = voice.handsOff(FIRST_REQUEST);
          await readFloors(first, 1, 262, LAST_POST);
          await first.answers('有，最近的在 231 楼。');
          await voice.isBriefed();
          voice.says('有的。');
          await voice.hears('last');
          voice.says(FULL_ANSWER);
        },
        'gives the old result and forgets the new question': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(FIRST_REQUEST);
          await readFloors(first, 1, 100, '过了！信用分 761');
          await first.answers('前 100 楼里 4 人成功。');
          await voice.hears('last');
          await voice.isBriefed();
          voice.says(FIRST_ANSWER);
        },
        'takes the old result for the new answer': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(FIRST_REQUEST);
          await readFloors(first, 1, 100, '过了。先是说要再看看');
          await first.answers('前 100 楼里 4 人成功，最后是 87 楼，6 月 16 日。');
          await voice.hears('last');
          await voice.isBriefed();
          voice.says('最后一次是 6 月 16 号，87 楼，说是第二天收到邮件批了。');
        }
      }
    }
  ]
};
