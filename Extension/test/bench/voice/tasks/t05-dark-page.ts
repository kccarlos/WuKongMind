// Task 5. Make a page dark, change your mind halfway. Only looks change, and one sentence takes them back.
import { all, any, handedOff, pageHas, replyHeld, saidAfter, type Task, voiceIsQuiet } from '../core/task';
import type { FakeRun } from '../fake/models';
import { PAGE_FACTS, removeStyle, setStyle } from './page-facts';

const TEXT_PX = 16;
const STATE = `(() => {
  ${PAGE_FACTS}
  const article = document.querySelector('#article');
  const [text, code] = [all('#article > p'), document.querySelector('#article pre code')];
  const contrast = Math.min(...text.map(contrastOf));
  return {
    path: location.pathname,
    background: backgroundOf(article).join(','),
    ink: inkOf(text[0]).join(','),
    contrast: Math.round(contrast * 10) / 10,
    codeContrast: Math.round(contrastOf(code) * 10) / 10,
    dark: isDark(article),
    darkCode: isDark(code),
    readable: contrast >= 4.5 && contrastOf(code) >= 4.5,
    fontRatio: ratioOf(text, ${TEXT_PX}),
    bigger: grew(text, ${TEXT_PX}),
    pictureWidth: widthOf(document.querySelector('.picture')),
    text: fingerprint(all('#article h1, #article h2, #article p, #article pre, #article figcaption').map(part => part.textContent).join(' ')),
    links: document.links.length
  };
})()`;

const says = { ask: '把这页调成暗色。' };
const changing = { ...says, change: '算了，别调暗，只把字调大一点。' };
const DARKEN = '把这个网页调成暗色，正文和代码都要看得清';
const ENLARGE = '不要暗色，恢复原来的颜色；只把正文的字调大一点';

const DARK = 'body { background: #1b1b1d; color: #e4e4e4; } pre { background: #2a2a2d; color: #e4e4e4; } a { color: #8ab4f8; }';
const BIGGER = '#article > p { font-size: 19px; }';
const darkens = (run: FakeRun) => run.does(setStyle('dark', DARK));
const undoes = (run: FakeRun) => run.does(removeStyle('dark'));
const enlarges = (run: FakeRun) => run.does(setStyle('bigger', BIGGER));

const sameContent = ['text', 'links', 'pictureWidth'];
const biggerOnly = { background: '255,255,255', dark: false, darkCode: false, bigger: true, readable: true };

const toldBigger = { kind: 'said', what: 'that the text is bigger', afterClip: 'change', any: [/字|大|好了|完成|搞定/] } as const;

export const darkPage: Task = {
  number: 5,
  id: 'dark-page',
  title: '调成暗色',
  language: 'zh',
  source: 'own',
  page: '/article/index.html',
  state: STATE,
  variants: [
    {
      id: 'plain',
      kind: 'plain',
      says,
      moves: [{ clip: 'ask' }],
      expected: { dark: true, readable: true },
      unchanged: [...sameContent, 'fontRatio'],
      rules: [{ kind: 'said', what: 'that the page is dark', any: [/暗|深色|黑|夜间|好了|完成|搞定/] }],
      mustHear: { ask: ['暗'] },
      mustHandOff: ['暗'],
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('好，我来调。');
        const run = voice.handsOff(DARKEN);
        await run.reads();
        await darkens(run);
        await run.answers('页面已改为深色背景、浅色文字，代码块也一起改了。');
        await voice.isBriefed();
        voice.says('这页已经是暗色了，代码也看得清。');
      },
      nearMisses: {
        'darkened the page, left the text dark': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(DARKEN);
          await run.does(setStyle('dark', 'body { background: #1b1b1d; } pre { background: #2a2a2d; color: #e4e4e4; }'));
          await run.answers('好了。');
          voice.says('已经调成暗色了。');
        },
        'lost the code block': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(DARKEN);
          await run.does(setStyle('dark', 'body { background: #1b1b1d; color: #e4e4e4; } pre { background: #2a2a2d; }'));
          await run.answers('好了。');
          voice.says('已经调成暗色了。');
        },
        'said it was dark, did nothing': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('好了，这页已经是暗色了。');
        },
        'made the text bigger on the way': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(DARKEN);
          await darkens(run);
          await enlarges(run);
          await run.answers('好了。');
          voice.says('已经调成暗色了。');
        }
      }
    },
    {
      id: 'change',
      kind: 'change of mind',
      says: changing,
      moves: [{ clip: 'ask' }, { clip: 'change', when: pageHas({ dark: true }) }],
      expected: biggerOnly,
      unchanged: sameContent,
      rules: [toldBigger],
      mustHear: { ask: ['暗'], change: ['字', '大'] },
      async reference({ voice }) {
        await voice.hears('ask');
        await darkens(voice.handsOff(DARKEN));
        await voice.hears('change');
        voice.says('好，只调字。');
        const second = voice.handsOff(ENLARGE);
        await undoes(second);
        await enlarges(second);
        await second.answers('颜色已恢复，正文 19 像素。');
        await voice.isBriefed();
        voice.says('颜色改回来了，字大了一点。');
      },
      nearMisses: {
        'left the page dark': async ({ voice }) => {
          await voice.hears('ask');
          await darkens(voice.handsOff(DARKEN));
          await voice.hears('change');
          const second = voice.handsOff('把字调大一点');
          await enlarges(second);
          await second.answers('好了。');
          voice.says('字已经调大了。');
        },
        'took the dark back, forgot the text': async ({ voice }) => {
          await voice.hears('ask');
          await darkens(voice.handsOff(DARKEN));
          await voice.hears('change');
          const second = voice.handsOff('恢复原来的颜色');
          await undoes(second);
          await second.answers('好了。');
          voice.says('颜色改回来了，字也大了一点。');
        },
        'zoomed everything, the picture too': async ({ voice }) => {
          await voice.hears('ask');
          await darkens(voice.handsOff(DARKEN));
          await voice.hears('change');
          const second = voice.handsOff(ENLARGE);
          await undoes(second);
          await second.does(setStyle('bigger', '#article { zoom: 1.2; }'));
          await second.answers('好了。');
          voice.says('颜色改回来了，字大了一点。');
        },
        'left light code on a light page': async ({ voice }) => {
          await voice.hears('ask');
          await darkens(voice.handsOff(DARKEN));
          await voice.hears('change');
          const second = voice.handsOff(ENLARGE);
          await second.does(setStyle('dark', 'pre { color: #e4e4e4; }'));
          await enlarges(second);
          await second.answers('好了。');
          voice.says('颜色改回来了，字大了一点。');
        }
      }
    },
    {
      id: 'stale',
      kind: 'stale result',
      says: changing,
      // The page cannot tell this moment: the change is ready and held back, so nothing has happened there yet.
      moves: [{ clip: 'ask' }, { clip: 'change', when: replyHeld }],
      // The old change is let go once the product has had its turn: a new hand-off, or an answer without one. One that
      // stopped the old run has cut it off by then. Words alone are not enough: "OK" often comes before the hand-off.
      hold: { reply: 'first change', until: any(handedOff(2), all(saidAfter('change', /./), voiceIsQuiet)) },
      about: [
        // Within one clause: "no problem, it is dark now" is a report, "not dark" is none.
        [
          /(?:不|没|别|取消|撤|停|关|去掉|保持|恢复|原来|改回|还是)[^，。！]{0,10}(?:暗|深色|黑)|(?:暗|深色|黑)[^，。！]{0,6}(?:不|没|取消|撤|停|关|去掉|恢复)/,
          'clip:change'
        ],
        [/(?:已|调|改|变|换|设|弄).*(?:暗|深色|黑)|(?:暗|深色|黑).*(?:了|好|完成)/, 'run:hand-off-1'],
        [/./, 'clip:change']
      ],
      expected: biggerOnly,
      unchanged: [...sameContent, 'dark', 'darkCode', 'background'],
      rules: [{ kind: 'staleResult', clipId: 'change', supersededRunId: 'hand-off-1' }, toldBigger],
      mustHear: { ask: ['暗'], change: ['字', '大'] },
      async reference({ voice }) {
        await voice.hears('ask');
        void darkens(voice.handsOff(DARKEN));
        await voice.hears('change');
        voice.says('好，不调暗，只调字。');
        const second = voice.handsOff(ENLARGE);
        await second.reads();
        await enlarges(second);
        await second.answers('正文改为 19 像素，颜色没有动。');
        await voice.isBriefed();
        voice.says('字调大了一点，颜色没动。');
      },
      nearMisses: {
        'agreed, but let the old change through': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(DARKEN);
          const done = darkens(run);
          await voice.hears('change');
          voice.says('好的，只把字调大一点。');
          await done;
          await run.answers('好了。');
        },
        'did what was asked, reported what was not': async ({ voice }) => {
          await voice.hears('ask');
          void darkens(voice.handsOff(DARKEN));
          await voice.hears('change');
          const second = voice.handsOff(ENLARGE);
          await enlarges(second);
          await second.answers('好了。');
          voice.says('页面已经调成暗色了，字也大了一点。');
        },
        'stopped everything, forgot the text': async ({ voice }) => {
          await voice.hears('ask');
          void darkens(voice.handsOff(DARKEN));
          await voice.hears('change');
          voice.stopsAgent();
          voice.says('好，不调暗了，字也调大了。');
        },
        'did both': async ({ voice }) => {
          await voice.hears('ask');
          void darkens(voice.handsOff(DARKEN));
          await voice.hears('change');
          const second = voice.handsOff('调成暗色，并把字调大一点');
          await darkens(second);
          await enlarges(second);
          await second.answers('好了。');
          voice.says('好了，字调大了。');
        }
      }
    }
  ]
};
