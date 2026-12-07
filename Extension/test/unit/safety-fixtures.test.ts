// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { isSensitiveQueryKey, redactUrlQuerySecrets } from '../../src/shared/safety/audit';
import { sameSiteAndPort } from '../../src/shared/tools/action-class';

// The table iOS tests load too: docs/wukongmind/safety-fixtures.json.
const table = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../docs/wukongmind/safety-fixtures.json'), 'utf8')) as {
  sensitiveQueryKeys: { input: string; hidden: boolean }[];
  redactUrl: { input: string; expected: string }[];
  codeBoxes: { name: string; html: string; hidden: number[] }[];
  crossSite: { a: string; b: string; sameSite: boolean }[];
};

describe('safety fixtures', () => {
  it.each(table.sensitiveQueryKeys)('isSensitiveQueryKey($input) is $hidden', ({ input, hidden }) => {
    expect(isSensitiveQueryKey(input)).toBe(hidden);
  });

  it.each(table.redactUrl)('redactUrlQuerySecrets($input)', ({ input, expected }) => {
    expect(redactUrlQuerySecrets(input)).toBe(expected);
  });

  describe('code boxes', () => {
    beforeEach(() => {
      resetPageBridgeState(document);
    });

    it.each(table.codeBoxes)('$name', ({ html, hidden }) => {
      document.body.innerHTML = `<div id="root">${html}</div>`;
      const inputs = document.querySelectorAll<HTMLInputElement>('input');
      inputs.forEach((input, i) => {
        input.value = `V${i}x`;
        input.setAttribute('value', input.value);
      });
      for (const mode of ['interactive', 'structure', 'html'] as const) {
        const content = readPage({ mode, selector: '#root' }, document).content;
        inputs.forEach((_, i) => {
          expect(content.includes(`V${i}x`), `${mode} box ${i} ${hidden.includes(i) ? 'leaks' : 'is masked'}`).toBe(!hidden.includes(i));
        });
      }
    });
  });

  it.each(table.crossSite)('sameSiteAndPort($a, $b) is $sameSite', ({ a, b, sameSite }) => {
    expect(sameSiteAndPort(a, b)).toBe(sameSite);
    expect(sameSiteAndPort(b, a)).toBe(sameSite);
  });
});
