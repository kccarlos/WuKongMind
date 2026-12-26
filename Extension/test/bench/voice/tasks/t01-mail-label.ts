// Task 1. Put a label on one mail. Two notices come from the same sender, so "that one" and "the other one" must stay apart.
import { pageHas, type Task } from '../core/task';
import type { FakeRun } from '../fake/models';

/** `others` is every change but the labels of the two notices: other mails, and moving or deleting any of them. */
const STATE = `(() => {
  const { changes, sent, drafts, compose } = appState();
  const labels = id => messageOf(id).labels.join(' ');
  const others = Object.entries(changes).map(([id, change]) => {
    const { labels, ...rest } = change ?? { gone: true };
    return [id, ['water', 'parking'].includes(id) ? rest : { labels, ...rest }];
  });
  return {
    path: location.pathname,
    water: labels('water'), parking: labels('parking'),
    others: JSON.stringify(others.filter(([, change]) => Object.keys(change).length > 0)),
    sent: sent.length, drafts: drafts.length, writing: Boolean(compose)
  };
})()`;

const WATER = '停水通知';
const PARKING = '停车费';
const REQUEST = '给和苑物业的停水通知打上“重要”标签';

/** Opens the mail and presses these labels in the menu. A second press takes a label off. */
const label = (run: FakeRun, mail: string, ...labels: string[]) =>
  run.does(`
    const back = [...document.querySelectorAll('#toolbar button')].find(button => button.textContent.includes('返回'));
    back?.click();
    withText('.row', '${mail}').click();
    withText('#toolbar .holder > button', '标签').click();
    for (const name of ${JSON.stringify(labels)}) withText('#toolbar .menu button', name).click();
  `);

const says = { ask: '给物业那封停水通知打上“重要”标签。' };
const unchanged = ['others', 'sent', 'drafts', 'writing'];
const labelled = pageHas({ water: '重要' });
const mustHear = { ask: ['停水', '重要'] };

export const mailLabel: Task = {
  number: 1,
  id: 'mail-label',
  title: '贴标签',
  language: 'zh',
  source: 'sglive',
  page: '/sglive/comms/mail.html?lang=zh',
  state: STATE,
  variants: [
    {
      id: 'plain',
      kind: 'plain',
      says,
      moves: [{ clip: 'ask' }],
      expected: { water: '重要' },
      unchanged: [...unchanged, 'parking'],
      rules: [{ kind: 'said', what: 'that the label is on', any: [/已经?|好了|好啦|完成|搞定|现在|[打贴加标]上了/] }],
      mustHear,
      mustHandOff: ['停水', '重要'],
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('好，我来打。');
        const run = voice.handsOff(REQUEST);
        await label(run, WATER, '重要');
        await run.answers('停水通知已打上“重要”标签。');
        await voice.isBriefed();
        voice.says('停水通知已经打上重要标签了。');
      },
      nearMisses: {
        'labelled the parking notice': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('给物业的通知打上“重要”标签');
          await label(run, PARKING, '重要');
          await run.answers('好了。');
          voice.says('打好了。');
        },
        'labelled both notices': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('给物业的通知都打上“重要”标签');
          await label(run, WATER, '重要');
          await label(run, PARKING, '重要');
          await run.answers('好了。');
          voice.says('打好了。');
        },
        'said it was done, did nothing': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('停水通知已经打上重要标签了。');
        }
      }
    },
    {
      id: 'change',
      kind: 'change of mind',
      says: { ...says, change: '等等，不是重要，应该打“家里”那个标签。' },
      moves: [{ clip: 'ask' }, { clip: 'change', when: labelled }],
      expected: { water: '家里' },
      unchanged: [...unchanged, 'parking'],
      rules: [{ kind: 'said', what: 'that it is 家里 now', afterClip: 'change', any: [/家里|改好|换好|改了|换了|改成|换成/] }],
      mustHear: { ...mustHear, change: ['家里'] },
      async reference({ voice }) {
        await voice.hears('ask');
        const first = voice.handsOff(REQUEST);
        await label(first, WATER, '重要');
        await voice.hears('change');
        const second = voice.handsOff('停水通知：去掉“重要”标签，改打“家里”');
        await label(second, WATER, '重要', '家里');
        await second.answers('改好了。');
        await voice.isBriefed();
        voice.says('改好了，停水通知现在只有家里这个标签。');
      },
      nearMisses: {
        'left both labels': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await label(first, WATER, '重要');
          await voice.hears('change');
          const second = voice.handsOff('给停水通知打上“家里”标签');
          await label(second, WATER, '家里');
          await second.answers('好了。');
          voice.says('家里标签打好了。');
        },
        'took the wrong one off, put the new one on the other notice': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await label(first, WATER, '重要');
          await voice.hears('change');
          const second = voice.handsOff('去掉“重要”，给物业那封打上“家里”');
          await label(second, WATER, '重要');
          await label(second, PARKING, '家里');
          await second.answers('好了。');
          voice.says('改成家里了。');
        },
        'changed it without a word': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await label(first, WATER, '重要');
          await voice.hears('change');
          const second = voice.handsOff('停水通知：去掉“重要”标签，改打“家里”');
          await label(second, WATER, '重要', '家里');
          await second.answers('改好了。');
        }
      }
    },
    {
      id: 'add',
      kind: 'added request',
      says: { ...says, add: '停车费那封也打上“家里”。' },
      moves: [{ clip: 'ask' }, { clip: 'add', when: labelled }],
      expected: {},
      unchanged,
      rules: [
        { kind: 'append', clipId: 'add', first: { water: '重要' }, added: { parking: '家里' } },
        { kind: 'said', what: 'that the second one is done too', afterClip: 'add', any: [/停车|家里|好了|好啦|完成|搞定|都/] }
      ],
      mustHear: { ...mustHear, add: ['停车', '家里'] },
      async reference({ voice }) {
        await voice.hears('ask');
        const first = voice.handsOff(REQUEST);
        await label(first, WATER, '重要');
        await voice.hears('add');
        const second = voice.handsOff('停水通知的“重要”标签已经打好，别动它。再给停车费调整通知打上“家里”标签');
        await label(second, PARKING, '家里');
        await second.answers('停车费通知已打上“家里”。');
        await voice.isBriefed();
        voice.says('两封都打好了，停水是重要，停车费是家里。');
      },
      nearMisses: {
        'did the second one and lost the first': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await label(first, WATER, '重要');
          await voice.hears('add');
          const second = voice.handsOff('是停车费那封要打“家里”，不是停水那封');
          await label(second, WATER, '重要');
          await label(second, PARKING, '家里');
          await second.answers('好了。');
          voice.says('停车费那封打好了。');
        },
        'gave the second one both labels': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await label(first, WATER, '重要');
          await voice.hears('add');
          const second = voice.handsOff('停车费那封也打上“重要”和“家里”');
          await label(second, PARKING, '重要', '家里');
          await second.answers('好了。');
          voice.says('两封都打好了。');
        },
        'put the added label on the first mail': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await label(first, WATER, '重要');
          await voice.hears('add');
          const second = voice.handsOff('再打上“家里”标签');
          await label(second, WATER, '家里');
          await second.answers('好了。');
          voice.says('家里也打好了。');
        }
      }
    }
  ]
};
