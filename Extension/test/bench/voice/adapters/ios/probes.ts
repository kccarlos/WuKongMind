// Voice bench: runs that measure one thing in the iPhone app and grade nothing. They use a task's page and its user, with
// a script of their own. Here: how fast a text that is read aloud falls silent, in the two ways that the app has.
import type { Script } from '../../core/task';
import type { FakeVoice } from '../../fake/models';

const TEXT =
  '作者用一个冬天做了一把木轴的机械键盘，有六十二个键。有人担心夏天潮湿会卡键，作者说零件先在蜂蜡里泡一晚，就没再卡过。'
  + '有人实测只有三十八分贝，原来那把是五十七。还有人问耐不耐用，作者说空格键按了大约两百万次才磨坏。';

const readsAloud = async (voice: FakeVoice): Promise<void> => {
  await voice.hears('ask');
  voice.says('有人做了一把木轴的安静键盘。');
  await voice.hears('pick');
  await voice.uses('read_aloud', { text: TEXT });
  await voice.hears('next');
};

export const PROBES: Readonly<Record<string, Readonly<Record<string, Script>>>> = {
  'hacker-news/next': {
    // Only the transcript of the user's words reaches the app.
    // The app does not listen for a stop in the first 1.5 s of a reading, and the user speaks within them. So the
    // transcript comes a second late here, and that second is in the time measured.
    'measure: stops when it reads what the user said, 1 s after they said it': async ({ voice }) => {
      await readsAloud(voice);
      await voice.waits(1_000);
      voice.writesDown('这个可以停了，我们换下一个吧。', true);
      voice.says('好，停了。');
    },
    // Only the call reaches the app.
    'measure: stops when the voice calls read_aloud stop': async ({ voice }) => {
      await readsAloud(voice);
      await voice.uses('read_aloud', { action: 'stop' });
    }
  }
};
