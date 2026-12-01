// Strict runtime JSON Schema subset validator for Agent tools & WebMCP page tools.
// Pure shared module: zero DOM globals, zero chrome.* calls.

export const SCHEMA_VALIDATOR_LIMITS = Object.freeze({
  maxPayloadBytes: 64 * 1024,
  maxPayloadDepth: 8,
  maxSchemaDepth: 4,
  maxSchemaChars: 4_000,
  maxArrayLength: 1_000,
  maxObjectKeys: 256
} as const);

export const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export type SchemaCoverage = 'noSchema' | 'checked' | 'checkedInPart';

export interface ValidateSchemaOptions {
  /** Override max UTF-8 payload size in bytes (default 64 KiB; file_write/run_js/script_save may pass higher cap). */
  maxPayloadBytes?: number;
  /** Override max value nesting depth (default 8). */
  maxPayloadDepth?: number;
  /** Override max schema recursion depth (default 4). */
  maxSchemaDepth?: number;
  /** Enforce maxSchemaChars on untrusted external schemas (default false for built-in schemas). */
  enforceSchemaSizeLimit?: boolean;
  /** Root path label in error messages (default 'arguments'). */
  rootPath?: string;
  /** Reject unknown properties even when schema omits `additionalProperties` (default false). */
  defaultRejectUnknown?: boolean;
}

export interface SchemaValidationIssue {
  readonly path: string;
  readonly code:
    | 'INVALID_ROOT'
    | 'PROTO_POLLUTION_KEY'
    | 'PAYLOAD_TOO_LARGE'
    | 'MAX_DEPTH_EXCEEDED'
    | 'TOO_MANY_KEYS'
    | 'TOO_MANY_ITEMS'
    | 'INVALID_TYPE'
    | 'INVALID_ENUM'
    | 'MISSING_REQUIRED'
    | 'UNKNOWN_PROPERTY'
    | 'MIN_LENGTH'
    | 'MAX_LENGTH'
    | 'MINIMUM'
    | 'MAXIMUM'
    | 'MIN_ITEMS'
    | 'MAX_ITEMS'
    | 'INVALID_NUMBER';
  readonly message: string;
}

export type SchemaValidationResult<T = Record<string, unknown>> =
  | { readonly valid: true; readonly value: T }
  | { readonly valid: false; readonly error: string; readonly issues: readonly SchemaValidationIssue[] };

const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'description',
  'title',
  'default',
  '$schema'
]);

// Matches a raw JSON object property key token (`"__proto__":`, `"constructor":`, `"prototype":`).
// Used as a fast pre-parse check in parseSafeToolArgumentsJson before JSON.parse executes,
// alongside a post-parse recursive walk that confirms actual object keys (ignoring string values).
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function measureUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function unicodeCodePointLength(text: string): number {
  let count = 0;
  for (const _cp of text) {
    count += 1;
  }
  return count;
}

function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepJsonEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.hasOwn(b, key) || !deepJsonEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Iteratively detects `__proto__`, `constructor`, or `prototype` as OWN keys at ANY nesting depth
 * (across objects and objects nested inside arrays) without overflowing the call stack.
 */
export function findPrototypePollutionKey(value: unknown, path = 'arguments', maxDepth = Number.POSITIVE_INFINITY): string | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }

  const visited = new WeakSet<object>();
  const stack: Array<{ current: object; currentPath: string; depth: number }> = [{ current: value, currentPath: path, depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) {
      break;
    }
    const { current, currentPath, depth } = frame;
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (depth > maxDepth) {
      continue;
    }

    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const next = current[i];
        if (next !== null && typeof next === 'object') {
          stack.push({ current: next, currentPath: `${currentPath}[${i}]`, depth: depth + 1 });
        }
      }
      continue;
    }

    const ownNames = Object.getOwnPropertyNames(current);
    for (const key of ownNames) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        return `${currentPath}.${key}`;
      }
    }
    for (let i = ownNames.length - 1; i >= 0; i -= 1) {
      const key = ownNames[i];
      if (key === undefined) {
        continue;
      }
      const next = (current as Record<string, unknown>)[key];
      if (next !== null && typeof next === 'object') {
        stack.push({ current: next, currentPath: `${currentPath}.${key}`, depth: depth + 1 });
      }
    }
  }

  return null;
}

/**
 * Safely parses raw JSON tool arguments, rejecting oversized inputs, malformed JSON,
 * non-object roots, excessive nesting depth, and forbidden prototype pollution keys.
 */
export function parseSafeToolArgumentsJson(
  rawJson: string,
  options: Pick<ValidateSchemaOptions, 'maxPayloadBytes' | 'maxPayloadDepth'> = {}
): SchemaValidationResult<Record<string, unknown>> {
  const maxBytes = options.maxPayloadBytes ?? SCHEMA_VALIDATOR_LIMITS.maxPayloadBytes;
  const maxDepth = options.maxPayloadDepth ?? SCHEMA_VALIDATOR_LIMITS.maxPayloadDepth;

  if (typeof rawJson !== 'string') {
    const issue: SchemaValidationIssue = {
      path: 'arguments',
      code: 'INVALID_ROOT',
      message: 'Tool arguments JSON must be a string.'
    };
    return { valid: false, error: issue.message, issues: [issue] };
  }

  const trimmed = rawJson.trim();
  if (trimmed.length === 0) {
    return { valid: true, value: {} };
  }

  const byteLength = measureUtf8Bytes(trimmed);
  if (byteLength > maxBytes) {
    const issue: SchemaValidationIssue = {
      path: 'arguments',
      code: 'PAYLOAD_TOO_LARGE',
      message: `Tool arguments payload (${byteLength} bytes) exceeds maximum allowed size (${maxBytes} bytes).`
    };
    return { valid: false, error: issue.message, issues: [issue] };
  }

  let parsed: unknown;
  let detectedForbiddenKey: string | null = null;
  try {
    parsed = JSON.parse(trimmed, (key, val: unknown) => {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        detectedForbiddenKey = key;
      }
      return val;
    });
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'Malformed JSON';
    const issue: SchemaValidationIssue = {
      path: 'arguments',
      code: 'INVALID_ROOT',
      message: `Malformed tool arguments JSON: ${detail}`
    };
    return { valid: false, error: issue.message, issues: [issue] };
  }

  if (detectedForbiddenKey !== null) {
    const issue: SchemaValidationIssue = {
      path: `arguments.${detectedForbiddenKey}`,
      code: 'PROTO_POLLUTION_KEY',
      message: `Forbidden property key '${detectedForbiddenKey}' is not allowed in tool arguments.`
    };
    return { valid: false, error: issue.message, issues: [issue] };
  }

  return validateToolArguments(parsed, null, {
    maxPayloadBytes: maxBytes,
    maxPayloadDepth: maxDepth
  });
}

/**
 * Inspects whether a JSON Schema uses only keywords checked by validateToolArguments.
 */
export function inspectSchemaCoverage(schema: unknown, schemaJson?: string): SchemaCoverage {
  if (!isPlainObject(schema)) {
    return 'noSchema';
  }
  const keys = Object.keys(schema);
  if (keys.length === 0) {
    return 'noSchema';
  }
  if (typeof schemaJson === 'string' && schemaJson.length > SCHEMA_VALIDATOR_LIMITS.maxSchemaChars) {
    return 'checkedInPart';
  }

  let partial = false;
  const walk = (node: Record<string, unknown>, depth: number): void => {
    if (depth > SCHEMA_VALIDATOR_LIMITS.maxSchemaDepth) {
      partial = true;
      return;
    }
    for (const key of Object.keys(node)) {
      if (!SUPPORTED_SCHEMA_KEYWORDS.has(key)) {
        partial = true;
      }
    }
    if (isPlainObject(node.properties)) {
      for (const propSchema of Object.values(node.properties)) {
        if (isPlainObject(propSchema)) {
          walk(propSchema, depth + 1);
        } else {
          partial = true;
        }
      }
    }
    if (isPlainObject(node.items)) {
      walk(node.items, depth + 1);
    } else if (node.items !== undefined) {
      partial = true;
    }
    if (typeof node.additionalProperties !== 'undefined' && typeof node.additionalProperties !== 'boolean') {
      partial = true;
    }
  };

  walk(schema, 0);
  return partial ? 'checkedInPart' : 'checked';
}

function checkStructureAndClone(
  value: unknown,
  path: string,
  depth: number,
  maxDepth: number,
  visited: WeakSet<object>,
  issues: SchemaValidationIssue[]
): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      issues.push({
        path,
        code: 'INVALID_NUMBER',
        message: `Invalid number at '${path}': non-finite numbers (NaN/Infinity) are not allowed.`
      });
    }
    return value;
  }
  if (typeof value === 'undefined') {
    return undefined;
  }
  if (typeof value !== 'object') {
    issues.push({
      path,
      code: 'INVALID_TYPE',
      message: `Unsupported value type '${typeof value}' at '${path}'.`
    });
    return undefined;
  }

  if (visited.has(value)) {
    issues.push({
      path,
      code: 'MAX_DEPTH_EXCEEDED',
      message: `Circular reference detected at '${path}'.`
    });
    return undefined;
  }
  if (depth > maxDepth) {
    issues.push({
      path,
      code: 'MAX_DEPTH_EXCEEDED',
      message: `Value nesting depth at '${path}' exceeds maximum allowed depth (${maxDepth}).`
    });
    return undefined;
  }

  visited.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > SCHEMA_VALIDATOR_LIMITS.maxArrayLength) {
        issues.push({
          path,
          code: 'TOO_MANY_ITEMS',
          message: `Array at '${path}' has ${value.length} items (maximum ${SCHEMA_VALIDATOR_LIMITS.maxArrayLength}).`
        });
        return [];
      }
      const cloned: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        cloned.push(checkStructureAndClone(value[i], `${path}[${i}]`, depth + 1, maxDepth, visited, issues));
      }
      return cloned;
    }

    if (!isPlainObject(value)) {
      issues.push({
        path,
        code: 'INVALID_TYPE',
        message: `Value at '${path}' must be a plain JSON object.`
      });
      return undefined;
    }

    const ownNames = Object.getOwnPropertyNames(value);
    if (ownNames.length > SCHEMA_VALIDATOR_LIMITS.maxObjectKeys) {
      issues.push({
        path,
        code: 'TOO_MANY_KEYS',
        message: `Object at '${path}' has ${ownNames.length} keys (maximum ${SCHEMA_VALIDATOR_LIMITS.maxObjectKeys}).`
      });
      return {};
    }

    const clean: Record<string, unknown> = {};
    for (const key of ownNames) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        issues.push({
          path: `${path}.${key}`,
          code: 'PROTO_POLLUTION_KEY',
          message: `Forbidden property key '${key}' at '${path}.${key}'.`
        });
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable) {
        continue;
      }
      const rawChild = value[key];
      if (rawChild === undefined) {
        continue;
      }
      const clonedChild = checkStructureAndClone(rawChild, `${path}.${key}`, depth + 1, maxDepth, visited, issues);
      Object.defineProperty(clean, key, {
        value: clonedChild,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return clean;
  } finally {
    visited.delete(value);
  }
}

function validateValueAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  schemaDepth: number,
  maxSchemaDepth: number,
  defaultRejectUnknown: boolean,
  issues: SchemaValidationIssue[]
): void {
  if (schemaDepth > maxSchemaDepth) {
    return;
  }

  const expectedType = typeof schema.type === 'string' ? schema.type.toLowerCase() : undefined;

  if (expectedType !== undefined) {
    switch (expectedType) {
      case 'string':
        if (typeof value !== 'string') {
          issues.push({
            path,
            code: 'INVALID_TYPE',
            message: `Parameter '${path}' must be a string.`
          });
          return;
        }
        break;
      case 'integer':
        if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
          issues.push({
            path,
            code: 'INVALID_TYPE',
            message: `Parameter '${path}' must be an integer.`
          });
          return;
        }
        break;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          issues.push({
            path,
            code: 'INVALID_TYPE',
            message: `Parameter '${path}' must be a finite number.`
          });
          return;
        }
        break;
      case 'boolean':
        if (typeof value !== 'boolean') {
          issues.push({
            path,
            code: 'INVALID_TYPE',
            message: `Parameter '${path}' must be a boolean.`
          });
          return;
        }
        break;
      case 'array':
        if (!Array.isArray(value)) {
          issues.push({
            path,
            code: 'INVALID_TYPE',
            message: `Parameter '${path}' must be an array.`
          });
          return;
        }
        break;
      case 'object':
        if (!isPlainObject(value)) {
          issues.push({
            path,
            code: 'INVALID_TYPE',
            message: `Parameter '${path}' must be an object.`
          });
          return;
        }
        break;
      default:
        break;
    }
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some(allowed => deepJsonEqual(value, allowed));
    if (!matched) {
      issues.push({
        path,
        code: 'INVALID_ENUM',
        message: `Parameter '${path}' must be one of: ${schema.enum.map(v => JSON.stringify(v)).join(', ')}.`
      });
    }
  }

  if (typeof value === 'string') {
    const length = unicodeCodePointLength(value);
    if (typeof schema.minLength === 'number' && Number.isFinite(schema.minLength) && length < schema.minLength) {
      issues.push({
        path,
        code: 'MIN_LENGTH',
        message: `Parameter '${path}' must be at least ${schema.minLength} character(s) long.`
      });
    }
    if (typeof schema.maxLength === 'number' && Number.isFinite(schema.maxLength) && length > schema.maxLength) {
      issues.push({
        path,
        code: 'MAX_LENGTH',
        message: `Parameter '${path}' must be at most ${schema.maxLength} character(s) long.`
      });
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && Number.isFinite(schema.minimum) && value < schema.minimum) {
      issues.push({
        path,
        code: 'MINIMUM',
        message: `Parameter '${path}' must be >= ${schema.minimum}.`
      });
    }
    if (typeof schema.maximum === 'number' && Number.isFinite(schema.maximum) && value > schema.maximum) {
      issues.push({
        path,
        code: 'MAXIMUM',
        message: `Parameter '${path}' must be <= ${schema.maximum}.`
      });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && Number.isFinite(schema.minItems) && value.length < schema.minItems) {
      issues.push({
        path,
        code: 'MIN_ITEMS',
        message: `Parameter '${path}' must have at least ${schema.minItems} item(s).`
      });
    }
    if (typeof schema.maxItems === 'number' && Number.isFinite(schema.maxItems) && value.length > schema.maxItems) {
      issues.push({
        path,
        code: 'MAX_ITEMS',
        message: `Parameter '${path}' must have at most ${schema.maxItems} item(s).`
      });
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        validateValueAgainstSchema(value[i], schema.items, `${path}[${i}]`, schemaDepth + 1, maxSchemaDepth, defaultRejectUnknown, issues);
      }
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
    const required = Array.isArray(schema.required) ? schema.required : [];

    for (const reqKey of required) {
      if (typeof reqKey !== 'string') {
        continue;
      }
      if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined || value[reqKey] === null) {
        issues.push({
          path: `${path}.${reqKey}`,
          code: 'MISSING_REQUIRED',
          message: `Missing required parameter '${reqKey}'.`
        });
      }
    }

    const rejectUnknown =
      schema.additionalProperties === false
      || (schema.additionalProperties === undefined && defaultRejectUnknown && properties !== undefined);

    for (const key of Object.keys(value)) {
      if (properties && Object.hasOwn(properties, key)) {
        const propSchema = properties[key];
        if (isPlainObject(propSchema)) {
          validateValueAgainstSchema(
            value[key],
            propSchema,
            `${path}.${key}`,
            schemaDepth + 1,
            maxSchemaDepth,
            defaultRejectUnknown,
            issues
          );
        }
      } else if (rejectUnknown) {
        issues.push({
          path: `${path}.${key}`,
          code: 'UNKNOWN_PROPERTY',
          message: `Unknown parameter '${key}'.`
        });
      }
    }
  }
}

/**
 * Validates tool arguments against size limits, depth limits, prototype pollution defenses,
 * non-finite number bans, and JSON Schema constraints, returning a safe cloned plain object.
 */
export function validateToolArguments(
  argumentsValue: unknown,
  schema?: Record<string, unknown> | null,
  options: ValidateSchemaOptions = {}
): SchemaValidationResult<Record<string, unknown>> {
  const maxPayloadBytes = options.maxPayloadBytes ?? SCHEMA_VALIDATOR_LIMITS.maxPayloadBytes;
  const maxPayloadDepth = options.maxPayloadDepth ?? SCHEMA_VALIDATOR_LIMITS.maxPayloadDepth;
  const maxSchemaDepth = options.maxSchemaDepth ?? SCHEMA_VALIDATOR_LIMITS.maxSchemaDepth;
  const rootPath = options.rootPath ?? 'arguments';
  const defaultRejectUnknown = options.defaultRejectUnknown ?? false;

  if (!isPlainObject(argumentsValue)) {
    const issue: SchemaValidationIssue = {
      path: rootPath,
      code: 'INVALID_ROOT',
      message: `Tool arguments (${rootPath}) must be a plain JSON object.`
    };
    return { valid: false, error: issue.message, issues: [issue] };
  }

  // Fast bounded check for prototype pollution BEFORE JSON.stringify (which may omit non-enumerable __proto__).
  const protoHit = findPrototypePollutionKey(argumentsValue, rootPath, maxPayloadDepth);
  if (protoHit !== null) {
    const issue: SchemaValidationIssue = {
      path: protoHit,
      code: 'PROTO_POLLUTION_KEY',
      message: `Forbidden property key detected at '${protoHit}'.`
    };
    return { valid: false, error: issue.message, issues: [issue] };
  }

  // Structural validation + safe clone (catches cycles, depth, non-plain objects, NaN/Infinity, key/item counts).
  const structuralIssues: SchemaValidationIssue[] = [];
  const cloned = checkStructureAndClone(argumentsValue, rootPath, 1, maxPayloadDepth, new WeakSet<object>(), structuralIssues);
  if (structuralIssues.length > 0 || !isPlainObject(cloned)) {
    const first = structuralIssues[0] ?? {
      path: rootPath,
      code: 'INVALID_ROOT' as const,
      message: `Invalid tool arguments at '${rootPath}'.`
    };
    return { valid: false, error: first.message, issues: structuralIssues.length > 0 ? structuralIssues : [first] };
  }

  // Measure UTF-8 serialized byte size after structural safety check.
  const serialized = JSON.stringify(cloned);
  const byteLength = measureUtf8Bytes(serialized);
  if (byteLength > maxPayloadBytes) {
    const issue: SchemaValidationIssue = {
      path: rootPath,
      code: 'PAYLOAD_TOO_LARGE',
      message: `Tool arguments payload (${byteLength} bytes) exceeds maximum allowed size (${maxPayloadBytes} bytes).`
    };
    return { valid: false, error: issue.message, issues: [issue] };
  }

  if (schema && isPlainObject(schema)) {
    let effectiveSchemaDepth = maxSchemaDepth;
    if (options.enforceSchemaSizeLimit) {
      let oversized = false;
      try {
        const serializedSchema = JSON.stringify(schema);
        oversized = typeof serializedSchema !== 'string' || serializedSchema.length > SCHEMA_VALIDATOR_LIMITS.maxSchemaChars;
      } catch {
        oversized = true;
      }
      if (oversized) {
        effectiveSchemaDepth = Math.min(maxSchemaDepth, 2);
      }
    }
    const schemaIssues: SchemaValidationIssue[] = [];
    validateValueAgainstSchema(cloned, schema, rootPath, 0, effectiveSchemaDepth, defaultRejectUnknown, schemaIssues);
    if (schemaIssues.length > 0) {
      const first = schemaIssues[0];
      return {
        valid: false,
        error: first?.message ?? `Invalid arguments at '${rootPath}'.`,
        issues: schemaIssues
      };
    }
  }

  return { valid: true, value: cloned };
}
