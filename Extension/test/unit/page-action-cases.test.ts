// @vitest-environment happy-dom

// The table the iPhone app's tests run too: docs/wukongmind/page-action-cases.json.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { readPage, resetPageBridgeState } from '../../src/content/page-bridge-core';
import { getBuiltInToolDefinition } from '../../src/shared/tools/tool-definitions';

const table = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../docs/wukongmind/page-action-cases.json'), 'utf8')) as {
  tools: { name: string; description: string; appLeavesOut: string[]; inputSchema?: unknown }[];
  reads: { name: string; html: string; shows: string[]; hides: string[]; appOnly?: boolean }[];
};

beforeEach(() => {
  document.body.replaceChildren();
  resetPageBridgeState(document);
});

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
});
