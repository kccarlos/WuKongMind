// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_INTERACTIVE_MAX_CHARS,
  handlePageBridgeMessage,
  PageBridgeError,
  readPage,
  resetPageBridgeState,
  resolveRef
} from '../../src/content/page-bridge-core';

function interactive(selector?: string, maxChars?: number) {
  return readPage({ mode: 'interactive', ...(selector ? { selector } : {}), ...(maxChars ? { maxChars } : {}) }, document);
}

function refOf(content: string, needle: string): number {
  const line = content.split('\n').find(l => l.includes(needle));
  const match = line?.match(/\*?\[(\d+)\]/);
  if (!match) {
    throw new Error(`No ref line containing ${needle} in:\n${content}`);
  }
  return Number(match[1]);
}

function expectBridgeError(fn: () => unknown, code: string): PageBridgeError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PageBridgeError);
    expect((error as PageBridgeError).code).toBe(code);
    expect((error as PageBridgeError).message).toContain('read_page');
    return error as PageBridgeError;
  }
  throw new Error(`Expected ${code}`);
}

describe('read_page interactive mode and refs', () => {
  beforeEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
    document.title = 'Interactive Page';
    resetPageBridgeState(document);
  });

  afterEach(() => {
    resetPageBridgeState(document);
    vi.restoreAllMocks();
  });

  it('prints one line per interactive element with ref, tag, allow-listed attributes and text', () => {
    document.body.innerHTML = `
      <h1>Heading is not interactive</h1>
      <p>Plain paragraph</p>
      <button aria-label="Submit" data-junk="x" class="btn primary">Submit</button>
      <a href="/docs">Docs</a>
      <input type="text" name="q" placeholder="Search">`;
    const res = interactive();
    expect(res.mode).toBe('interactive');
    expect(res.content).toMatch(/^\[\d+\]<button aria-label=Submit>Submit \/>$/m);
    expect(res.content).toMatch(/^\[\d+\]<a href=\/docs>Docs \/>$/m);
    expect(res.content).toMatch(/^\[\d+\]<input type=text name=q placeholder=Search \/>$/m);
    expect(res.content).not.toContain('Heading is not interactive');
    expect(res.content).not.toContain('Plain paragraph');
    expect(res.content).not.toContain('data-junk');
    expect(res.content).not.toContain('class=');
    expect(res.content).toContain('Page: Interactive Page');
  });

  it('detects interactive elements by tag, ARIA role, tabindex, contenteditable and computed cursor: pointer', () => {
    document.head.innerHTML = '<style>.clicky { cursor: pointer; }</style>';
    document.body.innerHTML = `
      <div role="button">Role button</div>
      <div class="clicky" id="divbtn"><span>Div button</span></div>
      <div tabindex="0">Focusable</div>
      <div contenteditable="true">Editable</div>
      <select name="pick"><option>One</option></select>
      <textarea name="note"></textarea>
      <details><summary>More</summary></details>
      <div>Not interactive</div>
      <input type="hidden" name="token" value="t">`;
    const { content } = interactive();
    for (const needle of [
      'Role button',
      'Div button',
      'Focusable',
      'Editable',
      'select name=pick value=One',
      'textarea name=note',
      'More'
    ]) {
      expect(content).toMatch(new RegExp(`\\[\\d+\\]<[^\\n]*${needle}`));
    }
    expect(content).not.toContain('Not interactive');
    expect(content).not.toContain('token');
    // The span inherits cursor: pointer from its parent; only the outermost pointer element is listed.
    expect(content).not.toMatch(/<span/);
  });

  it('drops a cursor-only candidate that another element covers (top-layer hit test)', () => {
    document.head.innerHTML = '<style>.clicky { cursor: pointer; }</style>';
    document.body.innerHTML =
      '<div class="clicky" id="covered">Covered</div><div class="clicky" id="top">On top</div><div id="overlay"></div>';
    const rect = { x: 0, y: 0, left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(rect);
    const overlay = document.getElementById('overlay');
    const top = document.getElementById('top');
    let calls = 0;
    document.elementFromPoint = () => {
      calls += 1;
      return calls === 1 ? overlay : top;
    };
    const { content } = interactive();
    expect(content).not.toContain('Covered');
    expect(content).toContain('On top');
  });

  it('cuts attribute values to about 20 characters, drops repeated values, masks passwords, shows live state', () => {
    document.body.innerHTML = `
      <a href="https://example.com/a/very/long/path/that/goes/on" title="Same" aria-label="Same">Link</a>
      <input type="password" name="pw" value="SuperSecret123!">
      <input type="checkbox" name="agree" checked>
      <button disabled>Off</button>
      <input type="text" name="city">
      <input type="email" name="email">`;
    (document.querySelector('input[name="city"]') as HTMLInputElement).value = 'Typed by user';
    const { content } = interactive();
    expect(content).toContain('href=https://example.com/…');
    expect(content).not.toContain('goes/on');
    expect(content).toContain('aria-label=Same');
    expect(content).not.toContain('title=Same');
    expect(content).not.toContain('SuperSecret123!');
    expect(content).toMatch(/<input type=checkbox name=agree checked \/>/);
    expect(content).toMatch(/<button disabled>Off \/>/);
    expect(content).toContain('value=Typed by user');
    // Only label-like repeats are dropped: identifying attributes stay.
    expect(content).toContain('<input type=email name=email />');
  });

  it('indents nested interactive elements', () => {
    document.body.innerHTML = '<div role="listitem"><div role="button" id="outer">Row <button id="inner">Delete</button></div></div>';
    const lines = interactive().content.split('\n');
    const outer = lines.find(l => l.includes('id=outer'));
    const inner = lines.find(l => l.includes('id=inner'));
    expect(outer?.startsWith('[')).toBe(true);
    expect(inner?.startsWith('\t[')).toBe(true);
  });

  it('marks elements that appeared since the previous read with *', () => {
    document.body.innerHTML = '<button id="a">First</button>';
    const first = interactive().content;
    expect(first).not.toMatch(/^\t*\*\[/m);
    const refA = refOf(first, 'First');

    const added = document.createElement('button');
    added.textContent = 'Added later';
    document.body.appendChild(added);
    const second = interactive().content;
    expect(second).toMatch(/^\*\[\d+\]<button>Added later \/>$/m);
    expect(second).toMatch(new RegExp(`^\\[${refA}\\]<button id=a>First \\/>$`, 'm'));

    const third = interactive().content;
    expect(third).not.toMatch(/^\t*\*\[/m);
  });

  it('reports pages above/below and scroll containers', () => {
    document.body.innerHTML = '<div id="feed" style="overflow-y: auto"><button>In feed</button></div>';
    const feed = document.getElementById('feed') as HTMLElement;
    Object.defineProperty(feed, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(feed, 'clientHeight', { configurable: true, value: 200 });
    Object.defineProperty(feed, 'scrollTop', { configurable: true, value: 200 });
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 768 * 4 });
    window.scrollTo(0, 768);
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 768 });
    const { content } = interactive();
    const lines = content.split('\n');
    expect(content).toMatch(/1\.0 pages? above/);
    expect(lines.at(-1)).toMatch(/2\.0 pages below/);
    expect(content).toMatch(/\[\d+\]<div id=feed> scrolls: 1\.0 pages above, 3\.0 below/);
    const feedLine = lines.findIndex(l => l.includes('id=feed'));
    expect(lines[feedLine + 1]).toMatch(/^\t\[\d+\]<button>In feed \/>$/);
    Reflect.deleteProperty(window, 'scrollY');
    Reflect.deleteProperty(document.documentElement, 'scrollHeight');
  });

  it('caps output to the token budget and gives refs only to elements it showed', () => {
    expect(DEFAULT_INTERACTIVE_MAX_CHARS).toBeLessThanOrEqual(10_000);
    document.body.innerHTML = Array.from({ length: 600 }, (_, i) => `<button>Button number ${i}</button>`).join('');
    const res = interactive();
    expect(res.content.length).toBeLessThanOrEqual(DEFAULT_INTERACTIVE_MAX_CHARS);
    expect(res.truncated).toBe(true);
    expect(res.content).toMatch(/\d+ more elements not shown/);
    const shown = (res.content.match(/^\[\d+\]/gm) ?? []).length;
    expect(shown).toBeGreaterThan(50);
    expect(shown).toBeLessThan(600);
    const lastShownRef = refOf(res.content, `Button number ${shown - 1}`);
    expect(resolveRef(lastShownRef, document)).toBe(document.querySelectorAll('button')[shown - 1]);
    expectBridgeError(() => resolveRef(lastShownRef + 1, document), 'UNKNOWN_REF');

    const small = interactive(undefined, 300);
    expect(small.content.length).toBeLessThanOrEqual(300);
  });

  it('scopes reading to a selector', () => {
    document.body.innerHTML = '<nav><a href="/x">Outside</a></nav><form id="f"><button>Inside</button></form>';
    const { content } = interactive('#f');
    expect(content).toContain('Inside');
    expect(content).not.toContain('Outside');
  });

  it('resolves shown refs to their node and keeps refs stable across reads', () => {
    document.body.innerHTML = '<button id="a">A</button><button id="b">B</button>';
    const first = interactive();
    const refB = refOf(first.content, 'id=b');
    expect(resolveRef(refB, document)).toBe(document.getElementById('b'));
    expect(resolveRef(String(refB), document, first.refScope)).toBe(document.getElementById('b'));
    document.getElementById('a')?.remove();
    expect(refOf(interactive().content, 'id=b')).toBe(refB);
  });

  it('fails closed: never-shown refs are UNKNOWN_REF, detached nodes are STALE_REF', () => {
    document.body.innerHTML = '<button id="a">A</button><div id="plain">Plain</div>';
    const ref = refOf(interactive().content, 'id=a');
    expectBridgeError(() => resolveRef(999, document), 'UNKNOWN_REF');
    expectBridgeError(() => resolveRef('abc', document), 'UNKNOWN_REF');
    expectBridgeError(() => resolveRef(0, document), 'UNKNOWN_REF');
    document.getElementById('a')?.remove();
    expectBridgeError(() => resolveRef(ref, document), 'STALE_REF');
  });

  it('scopes the ref map to the document: refs from an older document are STALE_REF', () => {
    document.body.innerHTML = '<button id="a">A</button>';
    const old = interactive();
    const ref = refOf(old.content, 'id=a');
    expect(old.refScope).toEqual(expect.any(String));

    // Navigation: the new document starts with an empty map and a new scope.
    resetPageBridgeState(document);
    document.body.innerHTML = '<button id="a">A again</button>';
    expectBridgeError(() => resolveRef(ref, document, old.refScope), 'STALE_REF');
    expectBridgeError(() => resolveRef(ref, document), 'UNKNOWN_REF');
    const fresh = interactive();
    expect(fresh.refScope).not.toBe(old.refScope);
    expectBridgeError(() => resolveRef(ref, document, old.refScope), 'STALE_REF');

    // A second document keeps its own map.
    const other = document.implementation.createHTMLDocument('Other');
    other.body.innerHTML = '<button>Other</button>';
    const otherRead = readPage({ mode: 'interactive' }, other);
    const otherRef = refOf(otherRead.content, 'Other');
    expect(resolveRef(otherRef, other, otherRead.refScope)?.textContent).toBe('Other');
    expectBridgeError(() => resolveRef(otherRef, document, otherRead.refScope), 'STALE_REF');
  });

  it('serves interactive mode through the bridge envelope', async () => {
    document.body.innerHTML = '<button>A</button>';
    const ok = await handlePageBridgeMessage({ action: 'pageBridge.readPage', payload: { mode: 'interactive' } }, document);
    expect(ok.success).toBe(true);
    const bad = await handlePageBridgeMessage({ action: 'pageBridge.readPage', payload: { mode: 'nope' } }, document);
    expect(bad.success).toBe(false);
  });
});
