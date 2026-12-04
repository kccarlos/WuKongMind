// @vitest-environment happy-dom

// press_key and hover in the page bridge (design-chrome-extension.md section A): the same refs, checks and
// receipts as click, keys from a fixed allow-list, and Enter's implicit submission.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handlePageBridgeMessage, readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const BOX: Box = { left: 10, top: 20, width: 100, height: 40 };

function setBox(el: Element, box: Box): void {
  vi.spyOn(el, 'getBoundingClientRect').mockImplementation(
    () => ({ ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => box }) as DOMRect
  );
}

function hitTest(fn: (x: number, y: number) => Element | null): void {
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(fn) });
}

function refOf(content: string, needle: string): number {
  const match = content
    .split('\n')
    .find(line => line.includes(needle))
    ?.match(/\[(\d+)\]/);
  if (!match) {
    throw new Error(`No ref for ${needle} in:\n${content}`);
  }
  return Number(match[1]);
}

type BridgeResult = { success: true; data: Record<string, unknown> } | { success: false; error: string; code: string };

async function send(action: string, payload: Record<string, unknown>): Promise<BridgeResult> {
  return handlePageBridgeMessage({ action, payload }, document) as Promise<BridgeResult>;
}

async function describeNow(payload: Record<string, unknown>): Promise<string> {
  const res = await handlePageBridgeMessage({ action: 'pageBridge.describeRef', payload }, document);
  expect(res.success).toBe(true);
  return (res as { data: string }).data;
}

/** What the background would send for a ref: the ref, the read's scope and the described target. */
async function prepare(needle: string, submit = false): Promise<{ ref: number; scope: string; target: string }> {
  const read = readPage({ mode: 'interactive' }, document);
  const ref = refOf(read.content, needle);
  const scope = read.refScope ?? '';
  return { ref, scope, target: await describeNow({ ref, scope, ...(submit ? { submit } : {}) }) };
}

function recordKeys(el: EventTarget): KeyboardEvent[] {
  const seen: KeyboardEvent[] = [];
  for (const type of ['keydown', 'keypress', 'keyup']) {
    el.addEventListener(type, event => seen.push(event as KeyboardEvent));
  }
  return seen;
}

beforeEach(() => {
  document.body.replaceChildren();
  resetPageBridgeState(document);
  history.replaceState(null, '', '/keys-lab');
});

afterEach(() => {
  resetPageBridgeState(document);
  vi.restoreAllMocks();
});

describe('press_key', () => {
  it('focuses the ref after the click checks, then sends keydown and keyup with key and code, no keyCode', async () => {
    document.body.innerHTML = '<ul role="listbox" id="list" tabindex="0"><li>One</li></ul>';
    const list = document.getElementById('list') as HTMLElement;
    const { ref, scope, target } = await prepare('listbox');
    setBox(list, BOX);
    hitTest(() => list);
    const seen = recordKeys(list);

    const res = await send('pageBridge.pressKey', { ref, scope, target, key: 'ArrowDown' });

    expect(res.success).toBe(true);
    expect(document.activeElement).toBe(list);
    expect(seen.map(e => e.type)).toEqual(['keydown', 'keyup']);
    for (const event of seen) {
      expect(event.key).toBe('ArrowDown');
      expect(event.code).toBe('ArrowDown');
      expect(event.keyCode).toBe(0);
      expect(event.bubbles).toBe(true);
      expect(event.cancelable).toBe(true);
      expect(event.composed).toBe(true);
    }
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({
      events: ['keydown', 'keyup'],
      key: 'ArrowDown',
      tag: 'ul',
      submitted: false
    });
  });

  it('sends keypress for printable keys only, with modifiers and the matching code', async () => {
    document.body.innerHTML = '<input id="q" aria-label="Search">';
    const field = document.getElementById('q') as HTMLInputElement;
    field.focus();
    const seen = recordKeys(field);

    const res = await send('pageBridge.pressKey', { target: await describeNow({ submit: false }), key: 'k', modifiers: ['ctrl', 'shift'] });

    expect(res.success).toBe(true);
    expect(seen.map(e => e.type)).toEqual(['keydown', 'keypress', 'keyup']);
    expect(seen[0]).toMatchObject({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false });

    seen.length = 0;
    await send('pageBridge.pressKey', { target: await describeNow({ submit: false }), key: 'Space' });
    expect(seen.map(e => e.type)).toEqual(['keydown', 'keypress', 'keyup']);
    expect(seen[0]).toMatchObject({ key: ' ', code: 'Space' });
  });

  it.each(['F5', 'Control', 'ab', '', 'Enter\n'])('refuses %j as a typed error, sending nothing', async key => {
    document.body.innerHTML = '<input id="q">';
    const field = document.getElementById('q') as HTMLInputElement;
    field.focus();
    const seen = recordKeys(field);
    const res = await send('pageBridge.pressKey', { target: await describeNow({ submit: false }), key });
    expect(res).toMatchObject({ success: false, code: 'UNSUPPORTED_KEY' });
    expect((res as { error: string }).error).toContain('Escape');
    expect(seen).toHaveLength(0);
  });

  it('refuses with TARGET_CHANGED when focus moved since the safety check, sending nothing', async () => {
    document.body.innerHTML = '<input id="a" aria-label="First"><input id="b" aria-label="Second">';
    const first = document.getElementById('a') as HTMLInputElement;
    first.focus();
    const target = await describeNow({ submit: true });
    (document.getElementById('b') as HTMLInputElement).focus();
    const seen = recordKeys(document);
    const res = await send('pageBridge.pressKey', { target, key: 'Enter' });
    expect(res).toMatchObject({ success: false, code: 'TARGET_CHANGED' });
    expect(seen).toHaveLength(0);
  });

  it('a failed check on the ref is a typed error and nothing is pressed', async () => {
    document.body.innerHTML = '<button id="b">Menu</button><div id="overlay"></div>';
    const button = document.getElementById('b') as HTMLElement;
    const { ref, scope, target } = await prepare('Menu');
    setBox(button, BOX);
    hitTest(() => document.getElementById('overlay'));
    const seen = recordKeys(button);
    const res = await send('pageBridge.pressKey', { ref, scope, target, key: 'Enter' });
    expect(res).toMatchObject({ success: false, code: 'NOT_COVERED' });
    expect((res as { error: string }).error).toMatch(/Nothing was pressed/);
    expect(seen).toHaveLength(0);
  });

  it('Enter in a form field submits the form with requestSubmit, which synthetic keys never do', async () => {
    document.body.innerHTML =
      '<form id="f" action="/subscribe"><input id="email" name="email" aria-label="Email"><button>Subscribe</button></form>';
    const form = document.getElementById('f') as HTMLFormElement;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submitted);
    const { ref, scope, target } = await prepare('Email', true);
    setBox(document.getElementById('email') as Element, BOX);
    hitTest(() => document.getElementById('email'));

    const res = await send('pageBridge.pressKey', { ref, scope, target, key: 'Enter' });

    expect(submitted).toHaveBeenCalledTimes(1);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({ submitted: true });
  });

  it('Enter does not submit when the page handled keydown itself, nor from a textarea', async () => {
    document.body.innerHTML =
      '<form id="f"><input id="chat" aria-label="Chat"><textarea id="note" aria-label="Note"></textarea><button>Send</button></form>';
    const form = document.getElementById('f') as HTMLFormElement;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submitted);
    const chat = document.getElementById('chat') as HTMLInputElement;
    chat.addEventListener('keydown', event => event.preventDefault());
    chat.focus();
    const handled = await send('pageBridge.pressKey', { target: await describeNow({ submit: true }), key: 'Enter' });
    (document.getElementById('note') as HTMLTextAreaElement).focus();
    const fromTextarea = await send('pageBridge.pressKey', { target: await describeNow({ submit: true }), key: 'Enter' });

    expect(submitted).not.toHaveBeenCalled();
    expect((handled as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
    expect((fromTextarea as { data: Record<string, unknown> }).data).toMatchObject({ submitted: false });
  });

  it('for Enter, describes the form it would submit: its fields and submit button', async () => {
    document.body.innerHTML =
      '<form action="/pay"><input id="name" name="name" aria-label="Name"><input name="cc" autocomplete="cc-number"><button>Place order</button></form>';
    (document.getElementById('name') as HTMLInputElement).focus();
    const plain = await describeNow({ submit: false });
    const forEnter = await describeNow({ submit: true });
    expect(plain).not.toContain('cc-number');
    expect(forEnter).toContain('cc-number');
    expect(forEnter).toContain('Place order');
  });
});

describe('hover', () => {
  it('runs the click checks, then sends over, enter and move at the centre to the judged element, never a child; enter reaches ancestors', async () => {
    document.body.innerHTML = '<li id="menu"><button id="b"><span id="label">Products</span></button><ul hidden id="sub"></ul></li>';
    const menu = document.getElementById('menu') as HTMLElement;
    const button = document.getElementById('b') as HTMLElement;
    const label = document.getElementById('label') as HTMLElement;
    menu.addEventListener('mouseenter', () => {
      (document.getElementById('sub') as HTMLElement).hidden = false;
    });
    const { ref, scope } = await prepare('Products');
    setBox(button, BOX);
    hitTest(() => label);
    const seen: string[] = [];
    const onLabel = vi.fn();
    label.addEventListener('mouseover', onLabel);
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove', 'click']) {
      button.addEventListener(type, event => seen.push(`${type}:${(event as MouseEvent).clientX},${(event as MouseEvent).clientY}`));
    }

    const res = await send('pageBridge.hover', { ref, scope });

    expect(res.success).toBe(true);
    expect(seen).toEqual([
      'pointerover:60,40',
      'pointerenter:60,40',
      'mouseover:60,40',
      'mouseenter:60,40',
      'pointermove:60,40',
      'mousemove:60,40'
    ]);
    expect((document.getElementById('sub') as HTMLElement).hidden).toBe(false);
    expect((res as { data: Record<string, unknown> }).data).toEqual({ reacted: 'dom', url: expect.stringContaining('/keys-lab') });
    expect(onLabel).not.toHaveBeenCalled();
  });

  it('a covered element is a typed error and nothing is hovered', async () => {
    document.body.innerHTML = '<button id="b">Products</button><div id="overlay"></div>';
    const button = document.getElementById('b') as HTMLElement;
    const { ref, scope } = await prepare('Products');
    setBox(button, BOX);
    hitTest(() => document.getElementById('overlay'));
    const over = vi.fn();
    button.addEventListener('mouseover', over);
    const res = await send('pageBridge.hover', { ref, scope });
    expect(res).toMatchObject({ success: false, code: 'NOT_COVERED' });
    expect((res as { error: string }).error).toMatch(/Nothing was hovered/);
    expect(over).not.toHaveBeenCalled();
  });
});
