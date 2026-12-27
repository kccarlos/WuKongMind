// @vitest-environment happy-dom

// The table the iPhone app's tests run too: docs/wukongmind/page-action-cases.json.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AppReply, run } from '../../src/content/ios-page-actions';
import { describeClickTarget, describeTypeTarget, readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { type SendFacts, sendFactsOf } from '../../src/content/send-facts';
import { classifyToolAction, grantSiteOfCall } from '../../src/shared/tools/action-class';
import { getBuiltInToolDefinition } from '../../src/shared/tools/tool-definitions';

const table = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../docs/wukongmind/page-action-cases.json'), 'utf8')) as {
  tools: { name: string; description: string; appLeavesOut: string[]; inputSchema?: unknown }[];
  reads: { name: string; html: string; shows: string[]; hides: string[]; appOnly?: boolean }[];
  judges: {
    name: string;
    html: string;
    act: 'click' | 'type' | 'select_option';
    url: string;
    step?: string;
    sends?: string;
    leaves: boolean;
    grantSite: string;
    receivers?: string[];
    submit?: boolean;
    readBeyondPage?: boolean;
  }[];
  facts: { name: string; html: string; target: string | null; text: string | null; browserOnly?: boolean }[];
};

const setURL = (url: string): void => (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);

beforeEach(() => {
  document.body.replaceChildren();
  resetPageBridgeState(document);
});

// In a browser a field named "elements" stands in for the form's own property; happy-dom keeps the property.
function nameFields(): void {
  for (const form of document.forms) {
    for (const field of form.querySelectorAll<HTMLInputElement>('[name=elements]')) {
      Object.defineProperty(form, 'elements', { configurable: true, value: field });
    }
  }
}

describe('page action cases', () => {
  it.each(table.tools)('$name is declared as the table says', ({ name, description, inputSchema }) => {
    const built = getBuiltInToolDefinition(name);
    expect(built?.description).toBe(description);
    if (inputSchema) expect(built?.inputSchema).toEqual(inputSchema);
  });

  it.each(table.reads.filter(row => !row.appOnly))('interactive read: $name', ({ html, shows, hides }) => {
    document.body.innerHTML = html;
    const { content } = readPage({ mode: 'interactive' });
    for (const text of shows) expect(content).toContain(text);
    for (const text of hides) expect(content).not.toContain(text);
  });

  describe('before an act', () => {
    beforeEach(() => vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } }));
    afterEach(() => {
      vi.unstubAllGlobals();
      setURL('about:blank');
    });

    const target = (): Element => document.getElementById('t') as Element;

    it.each(table.judges)('judge: $name', async ({ html, act, url, submit, readBeyondPage, step, sends, leaves, grantSite, receivers }) => {
      setURL(url);
      document.body.innerHTML = html;
      nameFields();
      const { content, refScope } = readPage({ mode: 'interactive' });
      const ref = Number(
        content
          .split('\n')
          .find(line => line.includes('id="t"'))
          ?.match(/\[(\d+)\]/)?.[1]
      );
      const { judgement } = JSON.parse(await run('judge', { act, ref, scope: refScope, submit, readBeyondPage })) as AppReply;
      expect(judgement).toMatchObject({ leaves, grantSite, ...(receivers ? { receivers } : {}) });
      expect(judgement?.step).toBe(step);
      expect(judgement?.sends).toBe(sends);
      // The extension's registry asks the same question of the same description.
      const described =
        act === 'click' ? describeClickTarget(target()) : describeTypeTarget(target(), act === 'select_option' || submit === true);
      const known = classifyToolAction(act, { submit }, { pageUrl: url, target: described });
      expect(known).toBe(step ? 'yourStep' : 'write');
      if (!leaves && !readBeyondPage) {
        expect(grantSiteOfCall(act, { submit }, [url], { pageUrl: url, target: described }, false)).toBe(grantSite);
      }
    });

    it.each(table.facts.filter(row => !row.browserOnly))('facts: $name', ({ html, target: who, text }) => {
      setURL('https://shop.fixture.local:8443/page');
      document.body.innerHTML = html;
      expect(sendFactsOf(target())).toEqual<SendFacts>({ host: 'shop.fixture.local:8443', target: who, text });
    });
  });
});
