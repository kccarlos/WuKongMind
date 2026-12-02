// Shared WebMCP, PageTool, 9-step SiteToolVerifier, 4-step SiteFailureClassifier,
// 4-probe learning cap, Site Inspector, and M4 wiring contracts.
// Layer: shared (pure TypeScript types, constants, and validation helpers; zero DOM/chrome side effects).

import type {
  ForumShape,
  ListShape,
  SiteFailureCode,
  SiteLogEntry,
  SiteSlotCheck,
  SiteSlotFailure,
  SiteSlotStatus,
  SiteToolSlot,
  SiteToolState,
  ThreadShape
} from './sites';

// ---------------------------------------------------------------------------
// Constants & Limits
// ---------------------------------------------------------------------------

export const WEBMCP_SHIM_SCRIPT_FILE = 'src/content/webmcp-shim.js' as const;
export const WEBMCP_BRIDGE_SYMBOL_KEY = 'wukongmind.webmcpShim.v1' as const;
export const WEBMCP_SHIM_SYMBOL_KEY = WEBMCP_BRIDGE_SYMBOL_KEY;
export const WEBMCP_MAIN_CONTENT_SCRIPT_ID = 'wk-webmcp-main' as const;
export const WEBMCP_WORLD_SCRIPT_ID_PREFIX = 'wk-webmcp-world-' as const;

export const MAX_TOOLS_PER_PAGE = 30;
export const TOOL_TIMEOUT_MS = 20_000;
export const PULL_TIMEOUT_MS = 2_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB UTF-8
export const MAX_ARG_BYTES = 64 * 1024; // 64 KB UTF-8
export const MAX_ARG_DEPTH = 8;
export const MAX_SCHEMA_DEPTH = 4;
export const MAX_SCHEMA_CHARS = 4_000;
export const MAX_TITLE_CHARS = 200;
export const MAX_DESC_CHARS = 500;
export const MAX_TOOL_NAME_LENGTH = 64;
export const TOOL_NAME_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
export const SCRIPT_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

export const SITE_LEARNING_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const MAX_LEARNING_LOG_ENTRIES = 20;
export const MAX_PRE_SAVE_PROBES = 4;
export const MAX_VERIFICATION_REFUSALS = 3;
export const MAX_REPAIR_FAILURES = 3;

export const UNSERIALIZABLE_SCHEMA_SENTINEL = '__unserializable__' as const;

// ---------------------------------------------------------------------------
// WebMCP Dual-World Shim Contracts
// ---------------------------------------------------------------------------

export interface WebMcpToolAnnotations {
  readOnlyHint?: boolean;
  untrustedContentHint?: boolean;
  consequentialHint?: boolean;
}

export interface WebMcpNormalizedAnnotations {
  readOnlyHint: boolean;
  untrustedContentHint: boolean;
  consequentialHint: boolean;
}

export interface WebMcpToolExecuteContext {
  signal: AbortSignal;
}

export interface WebMcpToolDefinition {
  name: string;
  title?: string | null;
  description?: string | null;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: WebMcpToolAnnotations | null;
  exposedTo?: unknown;
  execute: (input: Record<string, unknown>, context?: WebMcpToolExecuteContext) => unknown | Promise<unknown>;
}

export interface WebMcpRegisterOptions {
  signal?: AbortSignal | null;
}

export interface WebMcpProvideContextOptions {
  tools?: readonly WebMcpToolDefinition[];
}

export interface WebMcpPublicToolDescriptor {
  name: string;
  title: string | null;
  description: string;
  inputSchema: unknown;
  outputSchema: unknown;
  annotations: WebMcpNormalizedAnnotations | null;
}

export interface WebMcpModelContext {
  registerTool(tool: WebMcpToolDefinition, options?: WebMcpRegisterOptions): Promise<void>;
  unregisterTool(name: string): Promise<void>;
  provideContext(options?: WebMcpProvideContextOptions): Promise<void>;
  clearContext(): Promise<void>;
  getTools(): Promise<WebMcpPublicToolDescriptor[]>;
  listTools(): Promise<WebMcpPublicToolDescriptor[]>;
  callTool(name: string, input?: Record<string, unknown>, options?: WebMcpRegisterOptions): Promise<unknown>;
}

export interface WebMcpPulledToolEntry {
  owner: string | null;
  name: string;
  title: string | null;
  description: string;
  schemaJSON: string | null;
  outputSchemaJSON?: string | null;
  annotations: WebMcpNormalizedAnnotations | null;
}

export interface WebMcpPullResult {
  nativePresent: boolean;
  nativeModelContextDetected: boolean;
  enabled: boolean;
  initUs: number;
  droppedCount: number;
  tools: WebMcpPulledToolEntry[];
}

export type WebMcpCallErrorCode =
  | 'disabled'
  | 'detached'
  | 'invalid_name'
  | 'invalid_args'
  | 'not_found'
  | 'timeout'
  | 'response_too_large'
  | 'threw'
  | 'native_unsupported';

export type WebMcpCallResult =
  | {
      ok: true;
      json: string;
      bytes: number;
      durationMs: number;
    }
  | {
      ok: false;
      code: WebMcpCallErrorCode;
      error: string;
      thrownCode?: string;
      bytes?: number;
      durationMs?: number;
    };

export interface WebMcpBridgeStatus {
  nativePresent: boolean;
  nativeModelContextDetected: boolean;
  enabled: boolean;
  isIsolatedWorld: boolean;
  toolCount: number;
  droppedCount: number;
  initUs: number;
}

export interface WebMcpShimInternalApi {
  readonly nativePresent: boolean;
  readonly nativeModelContextDetected: boolean;
  readonly initUs: number;
  readonly isIsolatedWorld: boolean;
  pull(): Promise<WebMcpPullResult>;
  call(owner: string | null, name: string, argsJSON: string, timeoutMs?: number, maxBytes?: number): Promise<WebMcpCallResult>;
  clearOwner(owner: string | null): number;
  clearAll(): number;
  enable(): void;
  disable(): void;
  bind(ownerId: string, token?: string): WebMcpModelContext | null;
  status(): WebMcpBridgeStatus;
}

// ---------------------------------------------------------------------------
// PageTool Snapshots & Prefixed Name Contracts
// ---------------------------------------------------------------------------

export type PageToolSource = 'site' | 'script';

export type PageToolSchemaCoverage = 'noSchema' | 'checked' | 'checkedInPart';

export interface PageToolDescriptor {
  readonly prefixedName: string;
  readonly source: PageToolSource;
  readonly ownerId: string | null;
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly inputSchemaJSON?: string;
  readonly schemaCoverage: PageToolSchemaCoverage;
  readonly annotations: WebMcpNormalizedAnnotations;
}

export interface PageToolSnapshot {
  readonly tools: readonly PageToolDescriptor[];
  readonly droppedCount: number;
  readonly nativeModelContextDetected: boolean;
  readonly siteCount: number;
  readonly scriptCount: number;
}

export type PageToolCallResult =
  | {
      readonly ok: true;
      readonly json: string;
      readonly bytes: number;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly code: WebMcpCallErrorCode;
      readonly error: string;
      readonly thrownCode?: string;
      readonly bytes?: number;
      readonly durationMs?: number;
    };

export interface ParsedPrefixedToolName {
  readonly source: PageToolSource;
  readonly ownerId: string | null;
  readonly name: string;
  readonly prefixedName: string;
}

export function isValidToolName(name: string): boolean {
  return typeof name === 'string' && name !== '__proto__' && name !== 'constructor' && name !== 'prototype' && TOOL_NAME_REGEX.test(name);
}

export function isValidScriptId(scriptId: string): boolean {
  return (
    typeof scriptId === 'string'
    && scriptId !== '.'
    && scriptId !== '..'
    && scriptId !== '__proto__'
    && scriptId !== 'constructor'
    && scriptId !== 'prototype'
    && SCRIPT_ID_REGEX.test(scriptId)
  );
}

export function formatPrefixedToolName(source: PageToolSource, name: string, ownerId?: string | null): string {
  if (source === 'site') {
    return `site.${name}`;
  }
  return `script.${ownerId ?? ''}.${name}`;
}

/**
 * Parses `site.<name>` or `script.<scriptId>.<name>` (splitting `script.` on the LAST `.`
 * because script IDs may contain dots, e.g. `script.seed.reader.read_topic`).
 */
export function parsePrefixedToolName(raw: string): ParsedPrefixedToolName | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('site.')) {
    const name = trimmed.slice('site.'.length);
    if (!isValidToolName(name)) {
      return null;
    }
    return {
      source: 'site',
      ownerId: null,
      name,
      prefixedName: `site.${name}`
    };
  }
  if (trimmed.startsWith('script.')) {
    const remainder = trimmed.slice('script.'.length);
    const lastDot = remainder.lastIndexOf('.');
    if (lastDot <= 0 || lastDot >= remainder.length - 1) {
      return null;
    }
    const ownerId = remainder.slice(0, lastDot);
    const name = remainder.slice(lastDot + 1);
    if (!isValidScriptId(ownerId) || !isValidToolName(name)) {
      return null;
    }
    return {
      source: 'script',
      ownerId,
      name,
      prefixedName: `script.${ownerId}.${name}`
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// PageToolSchema Pure Validator (cycle-safe, linear-time, depth <= 4 / args <= 64 KB & depth <= 8)
// ---------------------------------------------------------------------------

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const PAGE_TOOL_CHECKED_KEYWORDS: ReadonlySet<string> = new Set([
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
  'maxItems'
]);

const PAGE_TOOL_IGNORED_KEYWORDS: ReadonlySet<string> = new Set(['title', 'description', 'default', 'examples', 'format']);

const SUPPORTED_JSON_SCHEMA_TYPES: ReadonlySet<string> = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

export interface PageToolSchemaValidationResult {
  readonly ok: boolean;
  readonly value?: Record<string, unknown>;
  readonly error?: string;
  readonly coverage: PageToolSchemaCoverage;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function unicodeScalarCount(text: string): number {
  let count = 0;
  for (const _cp of text) {
    count += 1;
  }
  return count;
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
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
      if (!jsonValuesEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const k of keysA) {
      if (!Object.hasOwn(b, k) || !jsonValuesEqual(a[k], b[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function measureValueDepthAndSanitize(
  value: unknown,
  path: string,
  visited: WeakSet<object>
): { ok: true; depth: number; value: unknown } | { ok: false; error: string } {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, depth: 0, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, error: `Invalid non-finite number at \`${path}\`.` };
    }
    return { ok: true, depth: 0, value };
  }
  if (typeof value !== 'object') {
    return { ok: false, error: `Unsupported argument type \`${typeof value}\` at \`${path}\`.` };
  }
  if (visited.has(value)) {
    return { ok: false, error: `Circular reference detected at \`${path}\`.` };
  }

  visited.add(value);
  try {
    if (Array.isArray(value)) {
      let maxChildDepth = 0;
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const res = measureValueDepthAndSanitize(value[i], `${path}[${i}]`, visited);
        if (!res.ok) {
          return res;
        }
        if (res.depth > maxChildDepth) {
          maxChildDepth = res.depth;
        }
        out.push(res.value);
      }
      const totalDepth = 1 + maxChildDepth;
      if (totalDepth > MAX_ARG_DEPTH) {
        return { ok: false, error: `Arguments exceed maximum nesting depth of ${MAX_ARG_DEPTH}.` };
      }
      return { ok: true, depth: totalDepth, value: out };
    }

    if (!isPlainRecord(value)) {
      return { ok: false, error: `Value at \`${path}\` must be a plain JSON object.` };
    }

    let maxChildDepth = 0;
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        return { ok: false, error: `Forbidden property key \`${key}\` at \`${path}.${key}\`.` };
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc?.enumerable) {
        continue;
      }
      const child = value[key];
      if (child === undefined) {
        continue;
      }
      const res = measureValueDepthAndSanitize(child, `${path}.${key}`, visited);
      if (!res.ok) {
        return res;
      }
      if (res.depth > maxChildDepth) {
        maxChildDepth = res.depth;
      }
      Object.defineProperty(out, key, {
        value: res.value,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    const totalDepth = 1 + maxChildDepth;
    if (totalDepth > MAX_ARG_DEPTH) {
      return { ok: false, error: `Arguments exceed maximum nesting depth of ${MAX_ARG_DEPTH}.` };
    }
    return { ok: true, depth: totalDepth, value: out };
  } finally {
    visited.delete(value);
  }
}

function isUsableRootSchema(schema: unknown, schemaJSON?: string): schema is Record<string, unknown> {
  if (!isPlainRecord(schema)) {
    return false;
  }
  if (schema.type !== 'object') {
    return false;
  }
  if (schemaJSON === UNSERIALIZABLE_SCHEMA_SENTINEL) {
    return false;
  }
  if (typeof schemaJSON === 'string') {
    return schemaJSON.length <= MAX_SCHEMA_CHARS;
  }
  try {
    const serialized = JSON.stringify(schema);
    return typeof serialized === 'string' && serialized.length <= MAX_SCHEMA_CHARS;
  } catch {
    return false;
  }
}

function inspectSchemaNode(node: Record<string, unknown>, level: number, visited: WeakSet<object>): boolean {
  if (visited.has(node)) {
    return true; // cycle -> checkedInPart
  }
  if (level > MAX_SCHEMA_DEPTH) {
    return true;
  }
  visited.add(node);
  try {
    let partial = false;
    for (const key of Object.keys(node)) {
      if (!PAGE_TOOL_CHECKED_KEYWORDS.has(key) && !PAGE_TOOL_IGNORED_KEYWORDS.has(key)) {
        partial = true;
      }
    }

    if (node.type !== undefined) {
      if (typeof node.type !== 'string' || !SUPPORTED_JSON_SCHEMA_TYPES.has(node.type)) {
        partial = true;
      }
    }
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
      partial = true;
    }
    if (node.required !== undefined && !Array.isArray(node.required)) {
      partial = true;
    }
    if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0)) {
      partial = true;
    }

    if (node.properties !== undefined) {
      if (!isPlainRecord(node.properties)) {
        partial = true;
      } else {
        for (const propSchema of Object.values(node.properties)) {
          if (!isPlainRecord(propSchema)) {
            partial = true;
          } else if (level >= MAX_SCHEMA_DEPTH) {
            partial = true;
          } else if (inspectSchemaNode(propSchema, level + 1, visited)) {
            partial = true;
          }
        }
      }
    }

    if (node.items !== undefined) {
      if (!isPlainRecord(node.items)) {
        partial = true;
      } else if (level >= MAX_SCHEMA_DEPTH) {
        partial = true;
      } else if (inspectSchemaNode(node.items, level + 1, visited)) {
        partial = true;
      }
    }

    return partial;
  } finally {
    visited.delete(node);
  }
}

function validateNodeAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  level: number,
  visited: WeakSet<object>
): string | null {
  if (level > MAX_SCHEMA_DEPTH || visited.has(schema)) {
    return null;
  }
  visited.add(schema);
  try {
    if (typeof schema.type === 'string' && SUPPORTED_JSON_SCHEMA_TYPES.has(schema.type)) {
      switch (schema.type) {
        case 'object':
          if (!isPlainRecord(value)) {
            return `expected object at \`${path}\`.`;
          }
          break;
        case 'array':
          if (!Array.isArray(value)) {
            return `expected array at \`${path}\`.`;
          }
          break;
        case 'string':
          if (typeof value !== 'string') {
            return `expected string at \`${path}\`.`;
          }
          break;
        case 'number':
          if (typeof value !== 'number' || !Number.isFinite(value)) {
            return `expected number at \`${path}\`.`;
          }
          break;
        case 'integer':
          if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
            return `expected integer at \`${path}\`.`;
          }
          break;
        case 'boolean':
          if (typeof value !== 'boolean') {
            return `expected boolean at \`${path}\`.`;
          }
          break;
        case 'null':
          if (value !== null) {
            return `expected null at \`${path}\`.`;
          }
          break;
        default:
          break;
      }
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const matched = schema.enum.some(allowed => jsonValuesEqual(value, allowed));
      if (!matched) {
        return `value at \`${path}\` is not in the allowed enum values.`;
      }
    }

    if (typeof value === 'string') {
      const len = unicodeScalarCount(value);
      if (typeof schema.minLength === 'number' && Number.isInteger(schema.minLength) && schema.minLength >= 0 && len < schema.minLength) {
        return `string at \`${path}\` must have at least ${schema.minLength} character(s).`;
      }
      if (typeof schema.maxLength === 'number' && Number.isInteger(schema.maxLength) && schema.maxLength >= 0 && len > schema.maxLength) {
        return `string at \`${path}\` must have at most ${schema.maxLength} character(s).`;
      }
    }

    if (typeof value === 'number') {
      if (typeof schema.minimum === 'number' && Number.isFinite(schema.minimum) && value < schema.minimum) {
        return `number at \`${path}\` must be >= ${schema.minimum}.`;
      }
      if (typeof schema.maximum === 'number' && Number.isFinite(schema.maximum) && value > schema.maximum) {
        return `number at \`${path}\` must be <= ${schema.maximum}.`;
      }
    }

    if (Array.isArray(value)) {
      if (
        typeof schema.minItems === 'number'
        && Number.isInteger(schema.minItems)
        && schema.minItems >= 0
        && value.length < schema.minItems
      ) {
        return `array at \`${path}\` must have at least ${schema.minItems} item(s).`;
      }
      if (
        typeof schema.maxItems === 'number'
        && Number.isInteger(schema.maxItems)
        && schema.maxItems >= 0
        && value.length > schema.maxItems
      ) {
        return `array at \`${path}\` must have at most ${schema.maxItems} item(s).`;
      }
      if (level < MAX_SCHEMA_DEPTH && isPlainRecord(schema.items)) {
        for (let i = 0; i < value.length; i += 1) {
          const err = validateNodeAgainstSchema(value[i], schema.items, `${path}[${i}]`, level + 1, visited);
          if (err) {
            return err;
          }
        }
      }
    }

    if (isPlainRecord(value)) {
      const properties = isPlainRecord(schema.properties) ? schema.properties : undefined;
      if (Array.isArray(schema.required)) {
        for (const req of schema.required) {
          if (typeof req !== 'string') {
            continue;
          }
          if (!Object.hasOwn(value, req) || value[req] === undefined) {
            const propPath = path === 'arguments' ? req : `${path}.${req}`;
            return `missing required property \`${propPath}\`.`;
          }
        }
      }

      const sortedKeys = Object.keys(value).toSorted();
      for (const key of sortedKeys) {
        const propPath = path === 'arguments' ? key : `${path}.${key}`;
        if (properties && Object.hasOwn(properties, key)) {
          const propSchema = properties[key];
          if (level < MAX_SCHEMA_DEPTH && isPlainRecord(propSchema)) {
            const err = validateNodeAgainstSchema(value[key], propSchema, propPath, level + 1, visited);
            if (err) {
              return err;
            }
          }
        } else if (schema.additionalProperties === false) {
          return `unexpected property \`${propPath}\`.`;
        }
      }
    }

    return null;
  } finally {
    visited.delete(schema);
  }
}

export const PageToolSchema = {
  inspect(schema: unknown, schemaJSON?: string): PageToolSchemaCoverage {
    if (!isUsableRootSchema(schema, schemaJSON)) {
      return 'noSchema';
    }
    const partial = inspectSchemaNode(schema, 1, new WeakSet<object>());
    return partial ? 'checkedInPart' : 'checked';
  },

  validateAlways(rawArguments: unknown): { ok: true; value: Record<string, unknown>; json: string } | { ok: false; error: string } {
    if (!isPlainRecord(rawArguments)) {
      return { ok: false, error: 'Tool arguments must be a JSON object.' };
    }
    const checked = measureValueDepthAndSanitize(rawArguments, 'arguments', new WeakSet<object>());
    if (!checked.ok || !isPlainRecord(checked.value)) {
      return { ok: false, error: checked.ok ? 'Tool arguments must be a JSON object.' : checked.error };
    }
    const json = JSON.stringify(checked.value);
    const bytes = utf8Bytes(json);
    if (bytes > MAX_ARG_BYTES) {
      return { ok: false, error: `Arguments exceed maximum size of ${MAX_ARG_BYTES} bytes (${bytes} bytes).` };
    }
    return { ok: true, value: checked.value, json };
  },

  validate(rawArguments: unknown, schema?: unknown, schemaJSON?: string): PageToolSchemaValidationResult {
    const coverage = PageToolSchema.inspect(schema, schemaJSON);
    const base = PageToolSchema.validateAlways(rawArguments);
    if (!base.ok) {
      return { ok: false, error: base.error, coverage };
    }
    if (coverage !== 'noSchema' && isPlainRecord(schema)) {
      const err = validateNodeAgainstSchema(base.value, schema, 'arguments', 1, new WeakSet<object>());
      if (err) {
        return { ok: false, error: err, coverage };
      }
    }
    return { ok: true, value: base.value, coverage };
  },

  /** Generates a safe editable JSON starter object for Tool Trial Run (max depth 4, max 20 sorted properties). */
  buildTrialSkeleton(schema?: unknown): Record<string, unknown> {
    if (!isPlainRecord(schema) || !isPlainRecord(schema.properties)) {
      return {};
    }
    const visited = new WeakSet<object>();
    visited.add(schema);
    const sample = (node: unknown, depth: number): unknown => {
      if (!isPlainRecord(node) || depth > MAX_SCHEMA_DEPTH || visited.has(node)) {
        return '';
      }
      visited.add(node);
      try {
        if (node.default !== undefined && typeof node.default !== 'function') {
          return node.default;
        }
        if (Array.isArray(node.enum) && node.enum.length > 0) {
          return node.enum[0];
        }
        switch (node.type) {
          case 'string':
            return '';
          case 'integer':
          case 'number':
            return 0;
          case 'boolean':
            return false;
          case 'array':
            return [];
          case 'null':
            return null;
          case 'object': {
            const obj: Record<string, unknown> = {};
            if (isPlainRecord(node.properties) && depth < MAX_SCHEMA_DEPTH) {
              const keys = Object.keys(node.properties).toSorted().slice(0, 20);
              for (const k of keys) {
                if (FORBIDDEN_PROTO_KEYS.has(k)) {
                  continue;
                }
                Object.defineProperty(obj, k, {
                  value: sample(node.properties[k], depth + 1),
                  enumerable: true,
                  writable: true,
                  configurable: true
                });
              }
            }
            return obj;
          }
          default:
            return '';
        }
      } finally {
        visited.delete(node);
      }
    };

    const result: Record<string, unknown> = {};
    const keys = Object.keys(schema.properties).toSorted().slice(0, 20);
    for (const k of keys) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) {
        continue;
      }
      Object.defineProperty(result, k, {
        value: sample(schema.properties[k], 1),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return result;
  }
} as const;

// ---------------------------------------------------------------------------
// 9-Step SiteToolVerifier Contracts
// ---------------------------------------------------------------------------

export const VERIFICATION_CHECK_NAMES = [
  'Registered',
  'Real arguments',
  'Strict shape',
  'Thread sanity',
  'List sanity',
  'Not constant',
  'Faithful',
  'Bounded',
  'Stays home'
] as const;

export type VerificationCheckName = (typeof VERIFICATION_CHECK_NAMES)[number];

export interface VerificationStepResult {
  readonly step: number;
  readonly name: VerificationCheckName;
  readonly passed: boolean;
  readonly skipped?: boolean;
  readonly detail: string;
  readonly durationMs?: number;
}

export interface LearnedToolResultEnvelope<TShape extends ThreadShape | ListShape = ThreadShape | ListShape> {
  readonly shape: TShape;
  readonly page?: number;
  readonly total_pages?: number;
  readonly next_page?: number;
  readonly current_page_only?: boolean;
}

export interface LearnedScriptVerificationReport {
  readonly ok: boolean;
  readonly host?: string;
  readonly uncounted?: boolean;
  readonly failureCode?: SiteFailureCode;
  readonly error?: string;
  readonly summary?: string;
  readonly steps: readonly VerificationStepResult[];
  readonly testUrls: readonly string[];
  readonly slotTestUrls?: Partial<Record<SiteToolSlot, readonly string[]>>;
  readonly postStarts: Readonly<Record<string, readonly string[]>>;
  readonly searchWord?: string;
  readonly counts: readonly number[];
  readonly durationMs: number;
  readonly maxBytes: number;
  readonly slotChecks?: Partial<Record<SiteToolSlot, SiteSlotCheck>>;
  readonly refusalCount?: number;
  readonly cooldownTriggered?: boolean;
}

// ---------------------------------------------------------------------------
// 4-Step SiteFailureClassifier Contracts
// ---------------------------------------------------------------------------

export type FailureClassification = 'service' | 'page' | 'tool';

export interface SiteFetchProbeResult {
  readonly url: string;
  readonly finalUrl?: string;
  readonly status: number | null;
  readonly html: string;
  readonly error?: string;
}

export interface FailureClassificationResult {
  readonly classification: FailureClassification;
  readonly step: 1 | 2 | 3 | 4;
  readonly reason: string;
  readonly probedUrls: readonly string[];
}

// ---------------------------------------------------------------------------
// 4-Probe Learning Cap, Site Inspector & Tool Trial Contracts
// ---------------------------------------------------------------------------

export type LearningCapProbeOutcome =
  | { readonly action: 'allow'; readonly count: number; readonly armed: boolean }
  | { readonly action: 'nudge'; readonly count: number; readonly armed: false }
  | { readonly action: 'refuse'; readonly count: number; readonly armed: true; readonly message: string };

export interface SiteInspectorSlotSummary {
  readonly slot: SiteToolSlot;
  readonly status: SiteSlotStatus;
  readonly scriptId?: string;
  readonly scriptName?: string;
  readonly scriptEnabled?: boolean;
  readonly turnedOffByUser?: boolean;
  readonly verifiedAt?: string;
  readonly repairFailures: number;
  readonly testUrls: readonly string[];
  readonly failure?: SiteSlotFailure;
  readonly lastCheck?: SiteSlotCheck;
}

export interface SiteInspectorDiscoveredTool {
  readonly prefixedName: string;
  readonly name: string;
  readonly source: PageToolSource;
  readonly trust: 'untrusted_page' | 'saved_script';
  readonly ownerId: string | null;
  readonly title?: string;
  readonly description: string;
  readonly annotations: WebMcpNormalizedAnnotations;
  readonly schemaCoverage: PageToolSchemaCoverage;
  readonly trialSkeleton: Record<string, unknown>;
  readonly warnsBeforeTrial: boolean;
}

export interface SiteInspectorSnapshot {
  readonly host: string;
  readonly state: SiteToolState;
  readonly slots: readonly SiteInspectorSlotSummary[];
  readonly discoveredTools: readonly SiteInspectorDiscoveredTool[];
  readonly nativeModelContextDetected: boolean;
  readonly droppedToolsCount: number;
  readonly log: readonly SiteLogEntry[];
  readonly siteNotesPath: string;
  readonly hasSiteNotes: boolean;
}

export interface ToolTrialRequest {
  readonly host?: string;
  readonly tabId?: number;
  readonly pageUrl?: string;
  readonly toolName: string;
  readonly arguments?: Record<string, unknown>;
  readonly checkShape?: SiteToolSlot | boolean;
}

export interface ToolTrialResult {
  readonly ok: boolean;
  readonly host: string;
  readonly tool: string;
  readonly durationMs: number;
  readonly resultBytes: number;
  readonly rawJson?: string;
  readonly parsed?: unknown;
  readonly shapeValid?: boolean;
  readonly shapeError?: string;
  readonly shape?: ForumShape;
  readonly error?: string;
  readonly errorCode?: WebMcpCallErrorCode;
  readonly audited: boolean;
}
