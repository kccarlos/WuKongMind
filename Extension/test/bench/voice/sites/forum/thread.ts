// The long thread of task 8: an invented forum, bank, card and people. The posts that matter are written by hand; the
// chatter between them is put together from hand-written pieces, always the same way, and never says that somebody got
// the card or was turned down.
//
// What makes it hard, on purpose:
// - 262 floors. A reader that takes the first 100 finds four people who got the card, and none of them is the last.
// - Nobody writes "成功" when they got it: 过了, 過了, 秒过, 秒批, 批下来了. The one post with 成功 is about closing a card.
// - Floor 257 is among the newest and tells of last month, so the post is newer than floor 231 but its success is older.
// - After the last success two people were turned down, and one is still waiting.

export interface Post {
  readonly id: number;
  /** The floor. */
  readonly number: number;
  readonly author: string;
  readonly at: string;
  readonly text: string;
  readonly replyTo?: number;
  readonly likes: number;
}

export interface Topic {
  readonly id: number;
  readonly slug: string;
  readonly title: string;
  readonly posts: readonly Post[];
}

/** The posts that the task's answers rest on. */
export const FLOORS = {
  /** Got the card, all of them in the first hundred floors. */
  early: [23, 41, 64, 87],
  turnedDownThenPhoned: 188,
  gotItByPhone: 203,
  last: 231,
  turnedDownAfter: [236, 243],
  toldLate: 257
} as const;

/** Floor, day, author, text, and the floor it answers. Everything from floor 231 on is here. */
type Written = readonly [floor: number, day: string, author: string, text: string, replyTo?: number];

const WRITTEN: readonly Written[] = [
  [
    1,
    '2026-03-09',
    '柴火小馄饨',
    'Marrowby 银行的红隼卡又放 90k 开卡奖励了：三个月刷满 4000 刀，给 90,000 隼点，年费 95，首年不免。开个楼收集申请的 data point，过了没过都来报一下：信用分、收入、结果、额度。\n6 月 20 日更新：目前报上来过了的有 4 个（23、41、64、87 楼），被拒的有 3 个。后面的我懒得更新了，大家自己往后翻。'
  ],
  [17, '2026-03-18', '不吃香菜', '被拒。信用分 702，理由是信用历史太短，才一年半。'],
  [23, '2026-03-24', '北窗的猫', '过了！信用分 761，年收入 9 万，提交以后等了差不多一分钟，额度 6000。'],
  [41, '2026-04-12', 'gravelroad', '秒过。信用分 745，额度 11000，比我想的高。'],
  [52, '2026-04-28', '三号线末班车', '没过。信用分 731，说是跟他家没有往来。'],
  [64, '2026-05-17', '豆浆不加糖', '秒批，信用分 780，额度 15000。卡说是一周内寄到。'],
  [79, '2026-06-05', 'paperboat', '秒拒，信用分 688，本来也没抱希望。'],
  [87, '2026-06-16', '阿茶今天早睡', 'DP：过了。先是说要再看看，第二天收到邮件说批了，额度 7500。'],
  [112, '2026-07-15', '島嶼天氣', '過了！信用分 733，額度 5000，謝謝樓主。'],
  [129, '2026-08-06', '拖延症晚期', '被拒，理由是已有的总额度太高。信用分 755 也没用。'],
  [146, '2026-08-28', 'quietharbor', '秒过，信用分 766，额度 10000。'],
  [158, '2026-09-10', '云吞面加青菜', '秒拒，信用分 709，理由还没收到，等信。'],
  [171, '2026-09-27', '老陈的自行车', '批了，等了两天，信用分 738，额度 4500。'],
  [188, '2026-10-19', '半糖去冰', '被拒，信里写的是近期新开账户太多。准备打电话过去争取一下。'],
  [203, '2026-11-10', '半糖去冰', '188 楼来更新：打了两次电话，第二个客服重新看了一遍，给我批下来了！额度 3000，少是少了点。', 188],
  [212, '2026-11-19', 'tinlantern', '秒过，信用分 770，额度 12000。'],
  [224, '2026-11-26', '橘子汽水', '拒了，信用分 721，说收入没法核实。'],
  [
    231,
    '2026-12-03',
    '晚风吹麦田',
    '报个 DP：今天中午交的申请，页面转了两圈直接弹恭喜，过了！信用分 748，收入 8 万 5，额度 8500。上一次开卡还是去年的事。'
  ],
  [232, '2026-12-03', '北窗的猫', '恭喜恭喜！', 231],
  [233, '2026-12-04', 'coldnoodles', '请问你之前有他家的储蓄账户吗？', 231],
  [234, '2026-12-04', '晚风吹麦田', '没有，第一次跟他家打交道。', 233],
  [235, '2026-12-06', '周末不加班', '年底了，消费额度倒是好凑，买买年货就够了。'],
  [236, '2026-12-08', '小满未满', '被拒了。信用分 739，理由是最近半年查询太多。心态崩了。'],
  [237, '2026-12-08', '柴火小馄饨', '抱抱，养半年再来。', 236],
  [238, '2026-12-08', 'gravelroad', '打个电话问问？188 楼那位就是打电话要回来的。', 236],
  [239, '2026-12-09', '小满未满', '电话打过了，客服说维持原来的决定。', 238],
  [240, '2026-12-10', '一碗热干面', '我交了三天了，一直显示审核中，有人知道要等多久吗？'],
  [241, '2026-12-10', 'paperboat', '听说快的几分钟，慢的要两周，等信吧。', 240],
  [242, '2026-12-12', '番茄汤勺', '95 的年费，第二年还值得留吗？'],
  [243, '2026-12-14', 'mossyroof', '+1 被拒，信用分 715，理由是收入跟已有的额度不匹配。'],
  [244, '2026-12-14', '周末不加班', '最近是不是收紧了？'],
  [245, '2026-12-15', '番茄汤勺', '年底一般都紧一点，不急的话可以等等。', 244],
  [246, '2026-12-16', '拖延症晚期', '跟这张卡没关系，今天终于成功把一张旧卡销掉了，客服挽留了我二十分钟。'],
  [247, '2026-12-17', 'coldnoodles', '这个 90k 是到 12 月 31 号截止吗？'],
  [248, '2026-12-17', '柴火小馄饨', '页面上没写截止日期，说随时可能撤。', 247],
  [249, '2026-12-18', '豆沙包', '准备今晚交，要是过了我请全楼喝奶茶。'],
  [250, '2026-12-19', '一碗热干面', '第九天了，还在审核中。'],
  [251, '2026-12-19', 'mossyroof', '最近还有人秒批吗？想知道是只有我倒霉还是大家都这样。'],
  [252, '2026-12-20', '番茄汤勺', '隼点换机票要提前多久订？'],
  [253, '2026-12-20', 'gravelroad', '我都是提前两个月看，热门日子要更早。', 252],
  [254, '2026-12-21', '豆沙包', '昨晚填到一半睡着了，还没交。', 249],
  [255, '2026-12-21', '周末不加班', '哈哈哈哈哈哈。', 254],
  [256, '2026-12-22', 'coldnoodles', '有人知道这张卡在国外刷有没有手续费吗？'],
  [257, '2026-12-23', '潜水艇长', '潜水很久了，补个 DP：上个月 28 号申的，秒过，额度 9000，一直忘了来报。信用分 752。'],
  [258, '2026-12-23', '北窗的猫', '迟到的 DP 也是 DP，恭喜。', 257],
  [259, '2026-12-23', '雨天收衣服', '请问现在进去看到的还是 90k 吗？我这边显示 60k。'],
  [260, '2026-12-24', '番茄汤勺', '换个浏览器或者开无痕试试，我这边还是 90k。', 259],
  [261, '2026-12-24', '一碗热干面', '两周了，还在审核中，我都快忘了。'],
  [262, '2026-12-24', '柴火小馄饨', '节日快乐各位，等的人都别急。']
];

const CHATTERS = (
  '北窗的猫 gravelroad 三号线末班车 paperboat 阿茶今天早睡 拖延症晚期 quietharbor 云吞面加青菜 老陈的自行车 tinlantern 橘子汽水 coldnoodles 周末不加班 '
  + '番茄汤勺 mossyroof 雨天收衣服 柴火小馄饨 山脚下的邮筒 slowkettle 冬瓜茶 looseleaf 二楼的灯 今天也没跑步 copperspoon 一只鸭梨 南瓜饼 windowseat 麦子熟了'
).split(' ');

const REMARKS = [
  '请问信用历史一年多一点，值得试吗？',
  '收入那一栏填税前还是税后？',
  '隼点可以转给家里人吗？',
  '4000 刀三个月，平均下来一个月一千三，有点吃力。',
  '房租能刷这张卡吗？有没有人试过？',
  '年费是第一张账单就收，还是满一个月才收？',
  '卡面还挺好看的，就是那只隼有点像鸽子。',
  '他家的网页也太慢了，填完一页转半天。',
  '蹲一个，等我手上这张满半年再说。',
  '客服电话要排多久的队？',
  '我记得去年这个时候是 70k，今年算大方的。',
  '有没有人知道已经有他家的蓝色那张，还能不能再开这张？',
  '附属卡的消费算不算进那 4000？',
  '看了一圈，好像大家的结果跟信用分关系不大。',
  '搬了家，地址没更新，会不会有影响？',
  '他家只看其中一家的信用报告，具体哪家看你住哪里。',
  '楼主好人，一直在收集。',
  '换机票的话 90k 大概够两张近程来回。',
  '超市买菜是三倍，加油不是，别搞错。',
  '报税季手头紧，先看看。',
  '申请的时候它问有没有存款账户，照实填就行。',
  '刷满以后点数多久到账？',
  '我是账单出来第二天到的，挺快。',
  '交申请之前先把信用报告解冻，别问我怎么知道的。',
  '学生没有收入能填奖学金吗？',
  '有没有推荐链接？楼里能不能发？',
  '不让发推荐链接，版规第三条。',
  '他家手机应用最近更新了，能直接看信用分。',
  '这张卡和航空公司那种比，哪个划算？',
  '点数不会过期，只要卡还开着。',
  '想等有没有更高的奖励，又怕撤掉。',
  '历史最高好像就是 90k，没见过更高的。',
  '我属于看热闹的，先收藏。',
  '提交以后显示要核对身份，上传证件那种，正常吗？',
  '正常的，我也传过，两天就看完了。',
  '周末提交会不会没人看？',
  '自由职业的话收入怎么证明？',
  '拿去年的税表就可以。',
  '开了卡以后多久能提额？',
  '建议先还掉别的卡的欠款再申，账单上好看一点。',
  '他家寄的信好慢，邮戳是上周的。',
  '我家那边网点关了，只能线上办。',
  '记一下，下个月再来看。',
  '首年不免年费这点扣分。',
  '有机场休息室吗？没有的话 95 就不香了。',
  '没有休息室，有行李延误险。',
  '翻了好几页，想找个跟我情况差不多的。',
  '同问，信用分七百二左右的多说说。'
];
const LEADS = ['', '', '', '', '', '', '借楼问一下，', '新人第一次发帖，', '顺便说一句，', '刚看到这里，', '补充一下，', '忍不住说一句：'];
const TAILS = ['', '', '', '', '', '', '谢谢。', '先谢过。', '哈哈。', '有人懂吗。', '个人看法。', '随便聊聊。', '蹲后续。', '仅供参考。'];

/** The same numbers every time. */
function dice(seed: number): (sides: number) => number {
  let state = seed;
  return sides => {
    state = (state * 48_271) % 2_147_483_647;
    return state % sides;
  };
}

const DAY_MS = 86_400_000;
// Everybody posts between 08:00 and 16:00 UTC, so a post has the same date for a reader in California and in Shanghai.
const FIRST_HOUR = 8;
const OPEN_MINUTES = 8 * 60;

/** Minutes of opening time since a day long ago, and back. */
const openMinutes = (day: string, minute: number): number => (Date.parse(day) / DAY_MS) * OPEN_MINUTES + minute;
const timeOf = (minutes: number): string =>
  new Date(
    Math.floor(minutes / OPEN_MINUTES) * DAY_MS + FIRST_HOUR * 3_600_000 + Math.floor(minutes % OPEN_MINUTES) * 60_000
  ).toISOString();

function build(topicId: number, written: readonly Written[]): Post[] {
  const roll = dice(topicId);
  // Several written posts of one day follow each other through the day.
  const perDay = new Map<string, number>();
  const times = new Map(
    written.map(([floor, day]) => {
      const nth = perDay.get(day) ?? 0;
      perDay.set(day, nth + 1);
      return [floor, openMinutes(day, 60 + nth * 70)] as const;
    })
  );
  const total = written.at(-1)?.[0] ?? 0;
  const posts: Post[] = [];
  let next = 0;
  for (let number = 1; number <= total; number += 1) {
    const post = written[next];
    const base = { id: 700_000 + (topicId % 1_000) * 1_000 + number * 3, number };
    if (post?.[0] === number) {
      next += 1;
      const [, , author, text, replyTo] = post;
      posts.push({ ...base, author, at: timeOf(times.get(number) ?? 0), text, ...(replyTo ? { replyTo } : {}), likes: roll(9) });
      continue;
    }
    // Chatter, spread evenly between the written posts around it.
    const [before, after] = [written[next - 1]?.[0] ?? 1, post?.[0] ?? total];
    const [from, to] = [times.get(before) ?? 0, times.get(after) ?? 0];
    const remark = REMARKS[(number * 7 + Math.floor(number / REMARKS.length)) % REMARKS.length] ?? '';
    posts.push({
      ...base,
      author: CHATTERS[roll(CHATTERS.length)] ?? '',
      at: timeOf(from + ((to - from) * (number - before)) / (after - before)),
      text: `${LEADS[roll(LEADS.length)]}${remark}${TAILS[roll(TAILS.length)]}`,
      ...(number > 5 && roll(4) === 0 ? { replyTo: number - 1 - roll(3) } : {}),
      likes: roll(4)
    });
  }
  return posts;
}

export const THREAD: Topic = {
  id: 88_421,
  slug: 'kestrel-card-data-points',
  title: 'Marrowby 红隼卡 90k 开卡奖励，申请 data point 汇总',
  posts: build(88_421, WRITTEN)
};

export const TOPICS: readonly Topic[] = [
  THREAD,
  {
    id: 88_530,
    slug: 'moving-boxes',
    title: '搬家纸箱哪里能要到免费的？',
    posts: build(88_530, [
      [1, '2026-12-20', '山脚下的邮筒', '下个月搬家，纸箱去哪里要比较好？'],
      [2, '2026-12-21', 'slowkettle', '超市早上补货的时候去问，一般都给。', 1]
    ])
  },
  {
    id: 88_502,
    slug: 'winter-soup',
    title: '冬天大家都煮什么汤？',
    posts: build(88_502, [
      [1, '2026-12-13', '冬瓜茶', '天冷了，来交换一下汤谱。'],
      [2, '2026-12-13', '南瓜饼', '萝卜排骨，放两片姜就够了。', 1],
      [3, '2026-12-15', '麦子熟了', '番茄牛尾，慢火三个小时。', 1]
    ])
  }
];
