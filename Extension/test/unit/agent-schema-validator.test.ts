import { describe, expect, it } from 'vitest';
import {
  findPrototypePollutionKey,
  inspectSchemaCoverage,
  parseSafeToolArgumentsJson,
  SCHEMA_VALIDATOR_LIMITS,
  validateToolArguments
} from '@/shared/tools/schema-validator';

describe('schema-validator.ts strict runtime validation and security defenses', () => {
  const sampleSchema: Record<string, unknown> = {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'count'],
    properties: {
      action: { type: 'string', enum: ['open', 'close', 'read'], minLength: 2 },
      count: { type: 'integer', minimum: 1, maximum: 10 },
      ratio: { type: 'number', minimum: 0, maximum: 1 },
      flag: { type: 'boolean' },
      label: { type: 'string', minLength: 2, maxLength: 4 },
      tags: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', minLength: 1 } },
      nested: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['fast', 'slow'] }
        }
      }
    }
  };

  it('accepts valid arguments and returns a detached safe clone', () => {
    const input = {
      action: 'open',
      count: 3,
      ratio: 0.5,
      flag: true,
      label: '😀🎉', // 2 Unicode code points (4 UTF-16 code units)
      tags: ['alpha', 'beta'],
      nested: { mode: 'fast' }
    };

    const result = validateToolArguments(input, sampleSchema);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.value).toEqual(input);
      expect(result.value).not.toBe(input);
      expect(result.value.nested).not.toBe(input.nested);
    }
  });

  it('rejects unknown properties, missing required fields, bad types, non-finite numbers, and invalid bounds/enums', () => {
    expect(validateToolArguments({ action: 'open', count: 1, extra: true }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'UNKNOWN_PROPERTY' })]
    });

    expect(validateToolArguments({ action: 'open' }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MISSING_REQUIRED' })]
    });

    // Strict integer/boolean/string checks (no coercion).
    expect(validateToolArguments({ action: 'open', count: 1.5 }, sampleSchema).valid).toBe(false);
    expect(validateToolArguments({ action: 'open', count: '1' }, sampleSchema).valid).toBe(false);
    expect(validateToolArguments({ action: 'open', count: 1, flag: 'true' }, sampleSchema).valid).toBe(false);
    expect(validateToolArguments({ action: 'invalid', count: 1 }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'INVALID_ENUM' })]
    });

    // Non-finite numbers rejected.
    expect(validateToolArguments({ action: 'open', count: 1, ratio: Number.NaN }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'INVALID_NUMBER' })]
    });
    expect(validateToolArguments({ action: 'open', count: 1, ratio: Number.POSITIVE_INFINITY }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'INVALID_NUMBER' })]
    });

    // Bounds & Unicode code point length.
    expect(validateToolArguments({ action: 'open', count: 0 }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MINIMUM' })]
    });
    expect(validateToolArguments({ action: 'open', count: 11 }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MAXIMUM' })]
    });
    expect(validateToolArguments({ action: 'open', count: 1, label: '😀' }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MIN_LENGTH' })]
    });
    expect(validateToolArguments({ action: 'open', count: 1, label: 'abcde' }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MAX_LENGTH' })]
    });
    expect(validateToolArguments({ action: 'open', count: 1, tags: [] }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MIN_ITEMS' })]
    });
    expect(validateToolArguments({ action: 'open', count: 1, tags: ['a', 'b', 'c', 'd'] }, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MAX_ITEMS' })]
    });
  });

  it('rejects prototype pollution keys (__proto__, constructor, prototype) at ANY nesting depth and in raw JSON', () => {
    // Own __proto__ via Object.defineProperty at root.
    const rootProto: Record<string, unknown> = { action: 'open', count: 1 };
    Object.defineProperty(rootProto, '__proto__', { value: { polluted: true }, enumerable: true });
    expect(findPrototypePollutionKey(rootProto)).toBe('arguments.__proto__');
    expect(validateToolArguments(rootProto, sampleSchema)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'PROTO_POLLUTION_KEY' })]
    });

    // Deeply nested inside array + object.
    const nestedConstructor = {
      items: [{ ok: true }, { deep: { constructor: { prototype: { admin: true } } } }]
    };
    expect(findPrototypePollutionKey(nestedConstructor)).toBe('arguments.items[1].deep.constructor');
    expect(validateToolArguments(nestedConstructor, null)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'PROTO_POLLUTION_KEY' })]
    });

    const nestedPrototype = { a: { prototype: {} } };
    expect(validateToolArguments(nestedPrototype, null)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'PROTO_POLLUTION_KEY' })]
    });

    // Raw JSON string with "__proto__" key.
    const rawResult = parseSafeToolArgumentsJson('{"nested": [{"__proto__": {"polluted": true}}]}');
    expect(rawResult).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'PROTO_POLLUTION_KEY' })]
    });

    // Valid raw JSON containing the word "__proto__" as a string VALUE (not a key) is allowed.
    const safeStringValue = parseSafeToolArgumentsJson('{"note": "mentions __proto__ safely"}');
    expect(safeStringValue).toEqual({ valid: true, value: { note: 'mentions __proto__ safely' } });
  });

  it('rejects non-plain objects, circular references, excessive depth, and oversized payloads', () => {
    expect(validateToolArguments(null, sampleSchema).valid).toBe(false);
    expect(validateToolArguments([], sampleSchema).valid).toBe(false);
    expect(validateToolArguments(new Date(), sampleSchema).valid).toBe(false);
    expect(validateToolArguments({ d: new Date() }, null).valid).toBe(false);

    // Circular reference.
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(validateToolArguments(cyclic, null)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MAX_DEPTH_EXCEEDED' })]
    });

    // Depth exceeding limit.
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < SCHEMA_VALIDATOR_LIMITS.maxPayloadDepth + 2; i += 1) {
      deep = { child: deep };
    }
    expect(validateToolArguments(deep, null)).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MAX_DEPTH_EXCEEDED' })]
    });

    // Oversized payload.
    const huge = { text: 'x'.repeat(2_000) };
    expect(validateToolArguments(huge, null, { maxPayloadBytes: 512 })).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'PAYLOAD_TOO_LARGE' })]
    });
  });

  it('classifies schema coverage accurately for WebMCP inspection', () => {
    expect(inspectSchemaCoverage(null)).toBe('noSchema');
    expect(inspectSchemaCoverage({})).toBe('noSchema');
    expect(inspectSchemaCoverage(sampleSchema)).toBe('checked');
    expect(inspectSchemaCoverage({ type: 'object', oneOf: [{ type: 'string' }] })).toBe('checkedInPart');
  });

  it('handles 10,000-level deeply nested objects without RangeError stack overflow and guards circular schemas', () => {
    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 10_000; i += 1) {
      deep = { child: deep };
    }

    const result = validateToolArguments(deep, null);
    expect(result).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'MAX_DEPTH_EXCEEDED' })]
    });

    // Direct iterative findPrototypePollutionKey also handles 10,000+ levels without overflowing the stack.
    let deepProto: Record<string, unknown> = {};
    Object.defineProperty(deepProto, '__proto__', { value: { evil: true }, enumerable: true });
    for (let i = 0; i < 10_000; i += 1) {
      deepProto = { next: deepProto };
    }
    expect(findPrototypePollutionKey(deepProto)).toContain('.__proto__');

    // Circular external WebMCP schema with enforceSchemaSizeLimit must never crash JSON.stringify.
    const circularSchema: Record<string, unknown> = {
      type: 'object',
      properties: { q: { type: 'string' } }
    };
    circularSchema.self = circularSchema;
    expect(validateToolArguments({ q: 'hello' }, circularSchema, { enforceSchemaSizeLimit: true }).valid).toBe(true);
    expect(validateToolArguments({ q: 123 }, circularSchema, { enforceSchemaSizeLimit: true }).valid).toBe(false);
  });

  it('normalizes Gemini Live uppercased JSON Schema types (OBJECT, STRING, INTEGER, NUMBER, BOOLEAN, ARRAY)', () => {
    const geminiVoiceSchema: Record<string, unknown> = {
      type: 'OBJECT',
      required: ['query', 'limit'],
      properties: {
        query: { type: 'STRING', minLength: 1 },
        limit: { type: 'INTEGER', minimum: 1, maximum: 50 },
        score: { type: 'NUMBER' },
        verbose: { type: 'BOOLEAN' },
        tags: { type: 'ARRAY', items: { type: 'STRING' } }
      }
    };

    expect(
      validateToolArguments({ query: 'threads', limit: 5, score: 0.75, verbose: true, tags: ['news'] }, geminiVoiceSchema, {
        defaultRejectUnknown: true
      }).valid
    ).toBe(true);

    expect(validateToolArguments({ query: 42, limit: 5 }, geminiVoiceSchema, { defaultRejectUnknown: true })).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'INVALID_TYPE', path: 'arguments.query' })]
    });

    expect(validateToolArguments({ query: 'threads', limit: 1.5 }, geminiVoiceSchema, { defaultRejectUnknown: true })).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'INVALID_TYPE', path: 'arguments.limit' })]
    });

    expect(
      validateToolArguments({ query: 'threads', limit: 5, extra: 'nope' }, geminiVoiceSchema, { defaultRejectUnknown: true })
    ).toMatchObject({
      valid: false,
      issues: [expect.objectContaining({ code: 'UNKNOWN_PROPERTY', path: 'arguments.extra' })]
    });
  });
});
