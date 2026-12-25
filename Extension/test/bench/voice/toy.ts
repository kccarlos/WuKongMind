// Voice bench: the toy page for self tests and the audio-path proof. It is not a bench task: one switch, one text field,
// and one field that nobody should touch.
import type { Page } from 'playwright/test';
import type { PageState } from './events';

export const TOY_PATH = '/voice-toy';
export const TOY_START: PageState = { on: false, note: '', other: 'keep' };

export const TOY_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Toy page</title></head>
  <body>
    <main>
      <h1>Toy page</h1>
      <label><input type="checkbox" id="on"> Switch</label>
      <label>Note <input type="text" id="note"></label>
      <label>Other <input type="text" id="other" value="keep"></label>
    </main>
  </body>
</html>`;

export function readToyState(page: Page): Promise<PageState> {
  return page.evaluate(() => {
    const field = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
    return { on: field('on').checked, note: field('note').value, other: field('other').value };
  });
}
