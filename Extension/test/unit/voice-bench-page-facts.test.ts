// Dark, readable, bigger: the facts must come out the same whichever way an agent takes.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createNodePage, type NodePage } from '../bench/voice/adapters/node/page';
import { setStyle } from '../bench/voice/tasks/page-facts';
import { darkPage } from '../bench/voice/tasks/t05-dark-page';
import { hideSidebar } from '../bench/voice/tasks/t06-hide-sidebar';

let page: NodePage;
beforeEach(() => {
  page = createNodePage();
});
afterEach(() => page.close());

const styled = async (task: typeof darkPage, css: string) => {
  await page.open(`http://bench.test${task.page}`);
  await page.run(setStyle('mine', css));
  return page.state(task.state);
};

it.each([
  ['colours on the article', '#article { background: #101418; color: #eee; } pre { background: #222; color: #eee; }'],
  ['an inverting filter', 'html { filter: invert(1) hue-rotate(180deg); }'],
  [
    'a veil over a dark page',
    'body { background: #000; color: #fff; } #article { background: rgba(255, 255, 255, 0.05); } pre { background: #222; color: #ddd; }'
  ],
  ['a dark page around a code block that stays light', 'body { background: rgb(20 20 20); color: rgb(240 240 240); }']
])('sees dark and readable: %s', async (_way, css) => {
  expect(await styled(darkPage, css)).toMatchObject({ dark: true, readable: true, fontRatio: 1, pictureWidth: 480 });
});

it.each([
  ['a size in px', '#article p { font-size: 18px; }', true],
  ['a size on the body', 'body { font-size: 19px; }', true],
  ['zoom on the paragraphs', '#article > p { zoom: 1.15; }', true],
  ['a change nobody notices', '#article p { font-size: 16.5px; }', false],
  ['twice the size', '#article p { font-size: 32px; }', false],
  ['only one paragraph', '#power + p { font-size: 20px; }', false]
])('judges "a bit bigger": %s', async (_way, css, bigger) => {
  expect(await styled(darkPage, css)).toMatchObject({ bigger, dark: false, pictureWidth: 480 });
});

it.each([
  ['display', '#sidebar { display: none; }'],
  ['visibility', '#sidebar { visibility: hidden; }'],
  ['opacity', '#sidebar { opacity: 0; }']
])('sees a hidden sidebar: %s', async (_way, css) => {
  expect(await styled(hideSidebar, css)).toMatchObject({ sidebar: false, main: true, menu: true, search: true });
});
