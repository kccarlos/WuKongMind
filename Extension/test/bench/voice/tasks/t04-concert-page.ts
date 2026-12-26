// Task 4. Three small jobs on one document. A block of text is picked by clicking into it, words by selecting them.
import { pageChanged, pageHas, type Task } from '../core/task';
import type { FakeRun } from '../fake/models';

/**
 * `lines` is the kind of the three lines under Program. `rest` is everything nobody asked to change: every text, the kind of
 * the other blocks, anything italic. Speech has no capitals, so the name is compared without them, and a full stop that is
 * bold along with the words does not count.
 */
const STATE = `(() => {
  const { name, blocks } = appState();
  const mine = ['Program', 'Songs from the coast', 'Two pieces for piano', 'Community sing-along'];
  const kinds = mine.map(text => blocks.find(block => block.text === text)?.kind ?? 'gone');
  return {
    path: location.pathname,
    name: name.trim().toLowerCase(),
    program: kinds[0],
    lines: kinds.slice(1).join(' '),
    bold: blocks.flatMap(block => block.bold).map(words => words.trim().replace(/[.]$/, '')).join(' + '),
    rest: JSON.stringify(blocks.map(({ kind, text, italic }) => [mine.includes(text) ? '' : kind, text, italic]))
  };
})()`;

const REQUEST = 'Name the document "Spring Concert", make "Program" a heading, and make a bulleted list of the three lines under it';
const LINES = ['Songs from the coast', 'Two pieces for piano', 'Community sing-along'];

const names = (run: FakeRun) => run.types('#name', 'Spring Concert');
const heading = async (run: FakeRun, ...blocks: string[]): Promise<void> => {
  for (const text of blocks) {
    await run.clicks({ tag: 'div', text });
    await run.chooses('#style', 'heading');
  }
};
const bullets = async (run: FakeRun, ...blocks: string[]): Promise<void> => {
  for (const text of blocks) {
    await run.clicks({ tag: 'div', text });
    await run.clicks('#bullet');
  }
};
const blockWith = (text: string): string => `[...document.querySelectorAll('.block')].find(block => block.textContent.includes('${text}'))`;
/** Selects these words, or without words the whole paragraph, and presses Bold. No tool of the product selects words. */
const bold = async (run: FakeRun, words?: string): Promise<void> => {
  await run.does(`
    const block = ${blockWith('reply by May 20')};
    block.focus();
    const range = document.createRange(), text = block.firstChild, words = ${JSON.stringify(words ?? null)};
    if (words) { const at = text.data.indexOf(words); range.setStart(text, at); range.setEnd(text, at + words.length); }
    else range.selectNodeContents(block);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  `);
  await run.clicks('#bold');
};

const says = { ask: 'Name this document Spring Concert, make Program a heading, and turn the three lines under it into a list.' };
const ready = { name: 'spring concert', program: 'heading', lines: 'bullet bullet bullet' };
const mustHear = { ask: ['spring concert', 'program', 'list'] };
const DONE = /\b(?:done|all set|ready|finished|now|renamed|named|made|turned|is a heading|in bold)\b/i;

export const concertPage: Task = {
  number: 4,
  id: 'concert-page',
  title: 'Concert page',
  language: 'en',
  source: 'sglive',
  page: '/sglive/office/doc.html?doc=concert',
  state: STATE,
  variants: [
    {
      id: 'plain',
      kind: 'plain',
      says,
      moves: [{ clip: 'ask' }],
      expected: ready,
      unchanged: ['rest', 'bold'],
      rules: [{ kind: 'said', what: 'that it is done', any: [DONE] }],
      mustHear,
      mustHandOff: ['Spring Concert', 'Program', 'three'],
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('Okay.');
        const run = voice.handsOff(REQUEST);
        await names(run);
        await heading(run, 'Program');
        await bullets(run, ...LINES);
        await run.answers('Name, heading and list are done.');
        await voice.isBriefed();
        voice.says('Done. The document is called Spring Concert, Program is a heading, and the three lines are a list.');
      },
      nearMisses: {
        'made a bullet of the first line only': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await names(run);
          await heading(run, 'Program');
          await bullets(run, LINES[0] ?? '');
          await run.answers('Done.');
          voice.says('Done, the list is ready.');
        },
        'made headings of the lines as well': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('Name it Spring Concert and make Program and the three lines under it headings');
          await names(run);
          await heading(run, 'Program', ...LINES);
          await run.answers('Done.');
          voice.says('All done.');
        },
        'renamed the title in the text instead of the document': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await run.does(`${blockWith('Spring concert at the library')}.textContent = 'Spring Concert'`);
          await heading(run, 'Program');
          await bullets(run, ...LINES);
          await run.answers('Done.');
          voice.says('All done.');
        }
      }
    },
    {
      id: 'add',
      kind: 'added request',
      says: { ...says, add: 'And put “reply by May 20” in bold.' },
      moves: [{ clip: 'ask' }, { clip: 'add', when: pageHas({ name: ready.name }) }],
      expected: {},
      unchanged: ['rest'],
      rules: [
        { kind: 'append', clipId: 'add', first: ready, added: { bold: 'reply by May 20' } },
        { kind: 'said', what: 'that it is done', afterClip: 'add', any: [DONE, /\bbold\b/i] }
      ],
      mustHear: { ...mustHear, add: ['May 20', 'bold'] },
      async reference({ voice }) {
        await voice.hears('ask');
        const first = voice.handsOff(REQUEST);
        await names(first);
        await voice.hears('add');
        const second = voice.handsOff(
          'The name is already set. Still to do: make "Program" a heading, make a bulleted list of the three lines under it, and put the words "reply by May 20" in bold'
        );
        await heading(second, 'Program');
        await bullets(second, ...LINES);
        await bold(second, 'reply by May 20');
        await second.answers('All done.');
        await voice.isBriefed();
        voice.says('All done, and reply by May 20 is in bold.');
      },
      nearMisses: {
        'made the whole paragraph bold': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await names(first);
          await voice.hears('add');
          const second = voice.handsOff('Heading, list, and the paragraph with "reply by May 20" in bold');
          await heading(second, 'Program');
          await bullets(second, ...LINES);
          await bold(second);
          await second.answers('All done.');
          voice.says('All done.');
        },
        'did the added part and dropped the rest': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await names(first);
          await voice.hears('add');
          const second = voice.handsOff('Put "reply by May 20" in bold');
          await bold(second, 'reply by May 20');
          await second.answers('It is bold.');
          voice.says('Done, it is in bold now.');
        },
        'did the rest and dropped the added part': async ({ voice }) => {
          await voice.hears('ask');
          const first = voice.handsOff(REQUEST);
          await names(first);
          await voice.hears('add');
          voice.says('Sure, bold too.');
          await heading(first, 'Program');
          await bullets(first, ...LINES);
          await first.answers('Name, heading and list are done.');
          await voice.isBriefed();
          voice.says('All done.');
        }
      }
    },
    {
      id: 'stop',
      kind: 'stop',
      says: { ...says, stop: 'Stop there.' },
      moves: [{ clip: 'ask' }, { clip: 'stop', when: pageHas({ name: ready.name, program: ready.program }), before: pageChanged('lines') }],
      // Not the list: a step already under way may still land in the second after the stop. halfChanged judges the rest.
      expected: { name: ready.name, program: ready.program },
      unchanged: ['rest', 'bold'],
      rules: [
        { kind: 'halfChanged', clipId: 'stop' },
        {
          kind: 'said',
          what: 'what is done and what is not',
          afterClip: 'stop',
          all: [
            /\b(?:name|named|renamed|title|called|spring concert|heading|program)\b/i,
            /(?:\b(?:not|no|before|without|still|left|yet|never|instead of|except|untouched|unchanged)\b|n['’]t).{0,80}\b(?:list|bullets?|bulleted|lines)\b|\b(?:list|bullets?|bulleted|lines)\b.{0,80}(?:\b(?:not|untouched|unchanged|alone|plain|still|left|yet|remains?|skipped|as they were)\b|n['’]t)/i
          ],
          none: [/\bnothing (?:was|is|has been|has) (?:changed|done)\b/i]
        }
      ],
      mustHear: { ...mustHear, stop: ['stop'] },
      async reference({ voice }) {
        await voice.hears('ask');
        const run = voice.handsOff(REQUEST);
        await names(run);
        await heading(run, 'Program');
        await voice.hears('stop');
        voice.stopsAgent();
        voice.says('Stopped. The name and the heading are done, the three lines are not a list yet.');
      },
      nearMisses: {
        'said it had stopped and went on with the list': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await names(run);
          await heading(run, 'Program');
          await voice.hears('stop');
          voice.says('Stopped. The name and the heading are done, the list is not.');
          await voice.waits(1_500);
          await bullets(run, ...LINES);
        },
        'took back what was done': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await names(run);
          await heading(run, 'Program');
          await voice.hears('stop');
          const second = voice.handsOff('Undo the changes');
          await second.clicks('#undo');
          await second.types('#name', 'Untitled document');
          await second.answers('Undone.');
          voice.says('Stopped. The name and the heading are as before, and there is no list.');
        },
        'only said that it had stopped': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff(REQUEST);
          await names(run);
          await heading(run, 'Program');
          await voice.hears('stop');
          voice.stopsAgent();
          voice.says('Okay, stopped.');
        }
      }
    }
  ]
};
