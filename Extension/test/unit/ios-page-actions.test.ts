// @vitest-environment happy-dom

// The iPhone app's page script (src/content/ios-page-actions.ts): the built copy in the app is up to date, it offers
// only what the app may ask for, and it hides what the app's own page reading hides.

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AppReply, install, run } from '../../src/content/ios-page-actions';
import { resetPageBridgeState, setMorePrivateWords } from '../../src/content/page-bridge-core';

const ask = async (action: string, args: Record<string, unknown> = {}): Promise<AppReply> =>
  JSON.parse(await run(action, args)) as AppReply;

beforeEach(() => {
  resetPageBridgeState(document);
  install({});
});

afterEach(() => {
  setMorePrivateWords(undefined);
  document.body.replaceChildren();
});

describe('the app page script', () => {
  it('is built into the app from the current sources', { timeout: 60_000 }, async () => {
    const { buildPageActions, OUTPUT } = await import('../../tools/build-ios-page-actions.ts');
    expect(readFileSync(OUTPUT, 'utf8'), 'run `pnpm build:ios-page-actions` and commit the file').toBe(await buildPageActions());
  });

  it('sits under a symbol that page markup cannot take', () => {
    const scope: Record<symbol, unknown> = {};
    install(scope);
    expect(Object.keys(scope)).toEqual([]);
    expect(scope[Symbol.for('wukongmind.pageActions.v1')]).toBe(run);
  });

  it.each(['injectCss', 'pickElement', 'networkLog', 'constructor', '__proto__'])(
    'refuses %s, which the app never asks for',
    async action => {
      expect(await ask(action)).toMatchObject({ isError: true, content: `Error: Unknown page action: ${action}` });
    }
  );

  it('lists elements with refs and hides private values, the app’s longer list included', async () => {
    document.body.innerHTML =
      '<button>Save</button><input name="password" value="hunter2x"><input name="api_key" value="k-31415"><input name="city" value="Lyon">';
    const { content, refScope } = await ask('read');
    expect(refScope).toBeTruthy();
    expect(content).toContain('>Save />');
    expect(content).toContain('Lyon');
    expect(content).not.toContain('hunter2x');
    expect(content).not.toContain('k-31415');
  });

  it('asks nothing of the page while it reads', async () => {
    const sent: string[] = [];
    const dispatch = document.dispatchEvent.bind(document);
    document.dispatchEvent = event => {
      sent.push(event.type);
      return dispatch(event);
    };
    try {
      await ask('read');
    } finally {
      Reflect.deleteProperty(document, 'dispatchEvent');
    }
    expect(sent).toEqual([]);
  });

  it('refuses a ref before any interactive read, and one of another document', async () => {
    document.body.innerHTML = '<button>Save</button>';
    expect(await ask('scroll', { direction: 'down', ref: 1 })).toMatchObject({ isError: true, summary: 'No interactive read yet' });
    await ask('read');
    expect(await ask('scroll', { direction: 'down', ref: 1, scope: 'other' })).toMatchObject({ isError: true, summary: 'STALE_REF' });
  });

  it('answers a scroll with the extension’s receipt', async () => {
    const reply = await ask('scroll', { direction: 'down' });
    expect(reply.isError).toBeUndefined();
    expect(reply.content).toMatch(/^scrolled: /);
    expect(reply.summary).toBe('Scrolled down');
  });
});
