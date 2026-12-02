// Strict Gemini Live OpenAPI-subset VoiceSchema converter and 1007-violation validator.
// Layer: shared (pure functions).

import type { ToolDefinition } from '../types/agent';
import type { VoiceSchemaValidationIssue, VoiceToolBehavior, VoiceToolDefinition } from '../types/voice';

const VALID_UPPERCASE_TYPES = new Set(['OBJECT', 'STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY']);

// Keywords unsupported or known to trigger Gemini Live WebSocket close 1007.
const STRIPPED_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$id',
  '$defs',
  'definitions',
  'default',
  'examples',
  'title',
  'const',
  'pattern',
  'format',
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'minItems',
  'maxItems',
  'uniqueItems',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf'
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeSchemaType(rawType: unknown): string | undefined {
  if (typeof rawType !== 'string') {
    return undefined;
  }
  const upper = rawType.trim().toUpperCase();
  return VALID_UPPERCASE_TYPES.has(upper) ? upper : undefined;
}

/**
 * Recursively converts a JSON Schema node into Gemini Live's strict OpenAPI-subset VoiceSchema:
 * - Uppercases all `type` values (`OBJECT`, `STRING`, `NUMBER`, `INTEGER`, `BOOLEAN`, `ARRAY`)
 * - Strips `additionalProperties` and unsupported JSON Schema keywords
 * - Strips empty `properties: {}` on `OBJECT` schemas and empty `required: []`
 * - Sorts keys deterministically for cache/wire stability
 */
export function toVoiceSchema(rawSchema: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(rawSchema)) {
    return undefined;
  }

  const normalizedType = normalizeSchemaType(rawSchema.type);
  const out: Record<string, unknown> = {};

  if (normalizedType) {
    out.type = normalizedType;
  }

  if (typeof rawSchema.description === 'string' && rawSchema.description.trim().length > 0) {
    out.description = rawSchema.description;
  }

  if (Array.isArray(rawSchema.enum) && rawSchema.enum.length > 0) {
    const stringValues = rawSchema.enum.filter((v): v is string => typeof v === 'string');
    if (stringValues.length > 0) {
      out.enum = [...stringValues];
    }
  }

  if (typeof rawSchema.minLength === 'number' && Number.isFinite(rawSchema.minLength) && rawSchema.minLength >= 0) {
    out.minLength = Math.trunc(rawSchema.minLength);
  }
  if (typeof rawSchema.maxLength === 'number' && Number.isFinite(rawSchema.maxLength) && rawSchema.maxLength >= 0) {
    out.maxLength = Math.trunc(rawSchema.maxLength);
  }
  if (typeof rawSchema.minimum === 'number' && Number.isFinite(rawSchema.minimum)) {
    out.minimum = Number.isInteger(rawSchema.minimum) ? Math.trunc(rawSchema.minimum) : rawSchema.minimum;
  }
  if (typeof rawSchema.maximum === 'number' && Number.isFinite(rawSchema.maximum)) {
    out.maximum = Number.isInteger(rawSchema.maximum) ? Math.trunc(rawSchema.maximum) : rawSchema.maximum;
  }

  if (normalizedType === 'ARRAY' || rawSchema.items !== undefined) {
    const convertedItems = toVoiceSchema(rawSchema.items);
    if (convertedItems && Object.keys(convertedItems).length > 0) {
      if (typeof convertedItems.description !== 'string' || convertedItems.description.length === 0) {
        convertedItems.description = 'An item.';
      }
      out.items = convertedItems;
    } else if (normalizedType === 'ARRAY') {
      out.items = { type: 'STRING', description: 'An item.' };
    }
  }

  if (isPlainRecord(rawSchema.properties)) {
    const convertedProps: Record<string, unknown> = {};
    const sortedPropNames = Object.keys(rawSchema.properties).sort();
    for (const propName of sortedPropNames) {
      const converted = toVoiceSchema(rawSchema.properties[propName]);
      if (converted && Object.keys(converted).length > 0) {
        convertedProps[propName] = converted;
      }
    }
    if (Object.keys(convertedProps).length > 0) {
      out.properties = convertedProps;
    }
  }

  if (Array.isArray(rawSchema.required) && isPlainRecord(out.properties)) {
    const validProps = out.properties;
    const req = rawSchema.required.filter((item): item is string => typeof item === 'string' && Object.hasOwn(validProps, item));
    if (req.length > 0) {
      out.required = [...new Set(req)].sort();
    }
  }

  // Strip any leftover disallowed keys defensively.
  for (const key of Object.keys(out)) {
    if (STRIPPED_SCHEMA_KEYS.has(key)) {
      delete out[key];
    }
  }

  return sortObjectKeys(out);
}

function sortObjectKeys(record: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const val = record[key];
    if (isPlainRecord(val)) {
      sorted[key] = sortObjectKeys(val);
    } else if (Array.isArray(val)) {
      sorted[key] = val.map(item => (isPlainRecord(item) ? sortObjectKeys(item) : item));
    } else {
      sorted[key] = val;
    }
  }
  return sorted;
}

/**
 * Converts a ToolDefinition (or raw name/description/inputSchema) into a Gemini Live VoiceToolDefinition:
 * - Always defaults `behavior` to `'NON_BLOCKING'`
 * - Omits `parameters` entirely when the object schema has no properties (prevents WS 1007 close)
 */
export function toolDefinitionToVoiceDeclaration(
  def: Pick<ToolDefinition, 'name' | 'description' | 'inputSchema'>,
  options?: {
    readonly description?: string;
    readonly parameters?: Record<string, unknown>;
    readonly behavior?: VoiceToolBehavior;
  }
): VoiceToolDefinition {
  const rawParams = options?.parameters ?? def.inputSchema;
  const converted = toVoiceSchema(rawParams);
  const hasProperties = converted !== undefined && isPlainRecord(converted.properties) && Object.keys(converted.properties).length > 0;

  return {
    name: def.name,
    description: options?.description ?? def.description,
    behavior: options?.behavior ?? 'NON_BLOCKING',
    ...(hasProperties ? { parameters: converted } : {})
  };
}

function validateSchemaNode(node: unknown, path: string, issues: VoiceSchemaValidationIssue[]): void {
  if (!isPlainRecord(node)) {
    return;
  }

  if (Object.hasOwn(node, 'additionalProperties')) {
    issues.push({
      path: `${path}.additionalProperties`,
      reason: 'additionalProperties is forbidden in Gemini Live schemas (triggers 1007)'
    });
  }

  if (node.type !== undefined) {
    if (typeof node.type !== 'string' || !VALID_UPPERCASE_TYPES.has(node.type)) {
      issues.push({
        path: `${path}.type`,
        reason: `Schema type must be an uppercase Gemini Live OpenAPI type, got "${String(node.type)}"`
      });
    }
  }

  if (Object.hasOwn(node, 'properties')) {
    if (!isPlainRecord(node.properties) || Object.keys(node.properties).length === 0) {
      issues.push({ path: `${path}.properties`, reason: 'OBJECT schema must not contain empty properties: {} (triggers 1007)' });
    } else {
      for (const [propName, propVal] of Object.entries(node.properties)) {
        validateSchemaNode(propVal, `${path}.properties.${propName}`, issues);
      }
    }
  }

  if (Object.hasOwn(node, 'items')) {
    validateSchemaNode(node.items, `${path}.items`, issues);
  }
}

/**
 * Validates an array of VoiceToolDefinitions against every known Gemini Live WS 1007 constraint.
 * Returns an empty array when all declarations are strictly compliant.
 */
export function validateVoiceDeclarations(declarations: readonly VoiceToolDefinition[]): VoiceSchemaValidationIssue[] {
  const issues: VoiceSchemaValidationIssue[] = [];
  const seenNames = new Set<string>();

  for (const decl of declarations) {
    const basePath = decl.name || '<unnamed>';
    if (!decl.name?.trim()) {
      issues.push({ path: basePath, reason: 'Declaration name must be non-empty' });
    } else if (seenNames.has(decl.name)) {
      issues.push({ path: basePath, reason: `Duplicate declaration name "${decl.name}"` });
    } else {
      seenNames.add(decl.name);
    }

    if (decl.behavior !== 'NON_BLOCKING') {
      issues.push({
        path: `${basePath}.behavior`,
        reason: `Voice declaration behavior must be "NON_BLOCKING", got "${String(decl.behavior)}"`
      });
    }

    if (decl.parameters !== undefined) {
      if (!isPlainRecord(decl.parameters) || Object.keys(decl.parameters).length === 0) {
        issues.push({
          path: `${basePath}.parameters`,
          reason: 'Empty parameters: {} is forbidden; omit parameters on zero-argument tools (triggers 1007)'
        });
      } else {
        if (
          decl.parameters.type === 'OBJECT'
          && (!isPlainRecord(decl.parameters.properties) || Object.keys(decl.parameters.properties).length === 0)
        ) {
          issues.push({
            path: `${basePath}.parameters`,
            reason: 'Top-level OBJECT parameters must declare at least one property; otherwise omit parameters'
          });
        }
        validateSchemaNode(decl.parameters, `${basePath}.parameters`, issues);
      }
    }
  }

  return issues;
}
