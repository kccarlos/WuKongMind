import { describe, expect, it } from 'vitest';
import {
  buildToolDefinition,
  CANONICAL_TOOL_ORDER,
  filterToolDefinitionsForModel,
  getBuiltInToolDefinition,
  getToolDefinitions,
  M3_CAPABILITY_TOOL_NAMES,
  M3_FORUM_TOOL_NAMES,
  M3_IN_PAGE_TOOL_NAMES,
  M3_OUTSIDE_PAGE_TOOL_NAMES,
  M3_TEXT_TOOL_NAMES,
  M3_TOOL_DEFINITIONS,
  M4_PAGE_TOOL_DEFINITIONS,
  M4_PAGE_TOOL_NAMES,
  M4_SCRIPT_TOOL_DEFINITIONS,
  M4_SCRIPT_TOOL_NAMES,
  sortToolDefinitionsDeterministically,
  stableSerializeToolValue
} from '@/shared/tools/tool-definitions';

describe('tool-definitions.ts deterministic M3/M4 tool schemas', () => {
  it('declares all 26 M3 text tools with additionalProperties: false and zero page-specific bytes', () => {
    expect(M3_IN_PAGE_TOOL_NAMES).toHaveLength(10);
    expect(M3_OUTSIDE_PAGE_TOOL_NAMES).toHaveLength(8);
    expect(M3_FORUM_TOOL_NAMES).toHaveLength(4);
    expect(M3_CAPABILITY_TOOL_NAMES).toHaveLength(4);
    expect(M3_TEXT_TOOL_NAMES).toHaveLength(26);
    expect(M3_TOOL_DEFINITIONS).toHaveLength(26);

    const names = M3_TOOL_DEFINITIONS.map(d => d.name);
    expect(new Set(names).size).toBe(26);
    for (const expectedName of M3_TEXT_TOOL_NAMES) {
      expect(names).toContain(expectedName);
    }

    for (const def of M3_TOOL_DEFINITIONS) {
      expect(def.additionalProperties).toBe(false);
      expect(def.inputSchema.type).toBe('object');
      expect(def.inputSchema.additionalProperties).toBe(false);
      expect(def.description).not.toMatch(/https?:\/\//i);
    }
  });

  it('produces byte-stable, recursively key-sorted JSON across calls and shuffled inputs', () => {
    const first = getToolDefinitions({ supportsImageInput: true });
    const second = getToolDefinitions({ supportsImageInput: true });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(first)).toBe(stableSerializeToolValue(first));

    // Shuffling input declarations still yields the exact same byte-for-byte canonical order.
    const reversed = [...M3_TOOL_DEFINITIONS].reverse();
    const sortedFromReversed = sortToolDefinitionsDeterministically(reversed, CANONICAL_TOOL_ORDER);
    expect(JSON.stringify(sortedFromReversed)).toBe(JSON.stringify(first));
  });

  it('dynamically hides screenshot when !supportsImageInput without mutating base definitions', () => {
    const baseSnapshot = JSON.stringify(M3_TOOL_DEFINITIONS);

    const withoutVision = getToolDefinitions({ supportsImageInput: false });
    expect(withoutVision).toHaveLength(25);
    expect(withoutVision.some(d => d.name === 'screenshot')).toBe(false);

    const withVision = getToolDefinitions({ supportsImageInput: true });
    expect(withVision).toHaveLength(26);
    expect(withVision.some(d => d.name === 'screenshot')).toBe(true);

    // Base frozen definitions remain completely untouched.
    expect(JSON.stringify(M3_TOOL_DEFINITIONS)).toBe(baseSnapshot);
  });

  it('strips save_to when workspaceEnabled is false and updates file_read truncationLimit without mutating base', () => {
    const baseSnapshot = JSON.stringify(M3_TOOL_DEFINITIONS);

    const noWorkspace = filterToolDefinitionsForModel(M3_TOOL_DEFINITIONS, {
      supportsImageInput: true,
      workspaceEnabled: false,
      truncationLimit: 12_500
    });

    for (const name of ['read_page', 'run_js', 'http_request']) {
      const def = noWorkspace.find(d => d.name === name);
      expect(def).toBeDefined();
      const props = def?.inputSchema.properties as Record<string, unknown>;
      expect(Object.hasOwn(props, 'save_to')).toBe(false);
      expect(def?.parameters?.some(p => p.name === 'save_to')).toBe(false);
    }

    const fileRead = noWorkspace.find(d => d.name === 'file_read');
    const fileReadProps = fileRead?.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(fileReadProps.length?.maximum).toBe(12_500);

    // Base definitions still contain save_to and original file_read maximum.
    expect(JSON.stringify(M3_TOOL_DEFINITIONS)).toBe(baseSnapshot);
    const clonedBaseReadPage = getBuiltInToolDefinition('read_page');
    expect(clonedBaseReadPage?.parameters?.some(p => p.name === 'save_to')).toBe(true);
  });

  it('supports M4 script (5) and page (3) declaration hooks and custom extraTools cleanly', () => {
    expect(M4_SCRIPT_TOOL_NAMES).toHaveLength(5);
    expect(M4_SCRIPT_TOOL_DEFINITIONS).toHaveLength(5);
    expect(M4_PAGE_TOOL_NAMES).toHaveLength(3);
    expect(M4_PAGE_TOOL_DEFINITIONS).toHaveLength(3);

    const customTool = buildToolDefinition({
      name: 'zzz_custom_probe',
      description: 'Custom test tool',
      parameters: [
        { name: 'b', type: 'string', description: 'B' },
        { name: 'a', type: 'integer', description: 'A' }
      ],
      required: ['b', 'a']
    });

    // Keys and required array are deterministically sorted.
    expect(customTool.required).toEqual(['a', 'b']);
    expect(Object.keys(customTool.inputSchema.properties as Record<string, unknown>)).toEqual(['a', 'b']);

    const combined = getToolDefinitions({
      supportsImageInput: true,
      includeScriptTools: true,
      includePageTools: true,
      extraTools: [customTool]
    });

    expect(combined).toHaveLength(26 + 5 + 3 + 1);
    expect(combined.some(d => d.name === 'script_save')).toBe(true);
    expect(combined.some(d => d.name === 'page_tool_call')).toBe(true);
    expect(combined.some(d => d.name === 'site_learning_report')).toBe(true);
    expect(combined[combined.length - 1]?.name).toBe('zzz_custom_probe');
  });

  it('defaults file_read length.maximum to 20,000 and sorts unknown tools by locale-independent ASCII code-point order', () => {
    const defaults = getToolDefinitions();
    const fileRead = defaults.find(d => d.name === 'file_read');
    const props = fileRead?.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.length?.maximum).toBe(20_000);
    expect(fileRead?.parameters?.find(p => p.name === 'length')?.maximum).toBe(20_000);

    // ASCII order guarantees uppercase 'Z_custom' sorts strictly before lowercase 'a_custom' regardless of ICU locale.
    const upper = buildToolDefinition({ name: 'Z_custom', description: 'Upper' });
    const lower = buildToolDefinition({ name: 'a_custom', description: 'Lower' });
    const sorted = sortToolDefinitionsDeterministically([lower, upper], CANONICAL_TOOL_ORDER);
    expect(sorted.map(d => d.name)).toEqual(['Z_custom', 'a_custom']);
  });

  it("offers read_page's interactive mode through tabs action='read' too", () => {
    const mode = getBuiltInToolDefinition('tabs')?.parameters?.find(p => p.name === 'mode');
    expect(mode?.enumValues).toContain('interactive');
  });
});
