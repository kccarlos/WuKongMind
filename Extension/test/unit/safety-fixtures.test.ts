// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { isSensitiveQueryKey, redactUrlQuerySecrets } from '../../src/shared/safety/audit';
import {
  callLeavesPageSite,
  grantIsPlaintext,
  grantSiteOfCall,
  sameSiteAndPort,
  siteTargetsOfToolCall
} from '../../src/shared/tools/action-class';

// The table iOS tests load too: docs/wukongmind/safety-fixtures.json.
const table = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../docs/wukongmind/safety-fixtures.json'), 'utf8')) as {
  sensitiveQueryKeys: { input: string; hidden: boolean }[];
  redactUrl: { input: string; expected: string }[];
  codeBoxes: { name: string; html: string; hidden: number[] }[];
  crossSite: { a: string; b: string; sameSite: boolean }[];
  leavesSite: (CallRow & { leaves: boolean; iosOnly?: boolean; extensionLeaves?: boolean })[];
  grantKey: (CallRow & { site: string; plaintext: boolean })[];
};

interface CallRow {
  name: string;
  tool: string;
  args: Record<string, unknown>;
  pageUrl: string;
  readBeyondPage?: boolean;
  offered?: string[];
  offeredText?: string[];
}

// The call as the registry judges it: targets from the page URL alone, offered sets from the row.
const judged = (row: CallRow) => {
  const context = {
    pageUrl: row.pageUrl,
    readBeyondPage: row.readBeyondPage === true,
    offeredUrl: (url: string) => row.offered?.includes(url) === true,
    offeredText: (text: string) => row.offeredText?.includes(text) === true
  };
  const targets = siteTargetsOfToolCall(row.tool, row.args, [row.pageUrl]);
  return { context, targets, leaves: callLeavesPageSite(row.tool, row.args, targets, context) };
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

  // Rows for tools the extension does not have (iosOnly, no extensionLeaves) run in Swift only.
  const extensionRows = table.leavesSite.filter(row => !row.iosOnly || row.extensionLeaves !== undefined);

  it('keeps every leavesSite row that the extension can judge', () => {
    expect(table.leavesSite.length).toBeGreaterThan(60);
    expect(extensionRows.length).toBeGreaterThan(60);
    expect(table.leavesSite.some(row => row.leaves) && table.leavesSite.some(row => !row.leaves)).toBe(true);
  });

  it.each(extensionRows)('callLeavesPageSite: $name', row => {
    expect(judged(row).leaves).toBe(row.extensionLeaves ?? row.leaves);
  });

  it.each(table.grantKey)('grantSiteOfCall and grantIsPlaintext: $name', row => {
    const { context, targets, leaves } = judged(row);
    expect(grantSiteOfCall(row.tool, row.args, targets, context, leaves)).toBe(row.site);
    expect(grantIsPlaintext(row.tool, row.args, targets, context)).toBe(row.plaintext);
  });
});
