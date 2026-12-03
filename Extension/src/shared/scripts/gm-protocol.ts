// Chrome 138+ userScripts ID builders, GM_* RPC & lifecycle envelopes, grant validation,
// GMAiError, 4-level JSON schema validator, and pure string-template userscript wrapper generator.
// Layer: shared (pure, zero DOM/chrome side effects, zero eval/new Function/string setTimeout).

import type { GMAiErrorCode, GmMethod, ScriptErrorKind, ScriptExecutionEnvironment, UserScriptRecord } from '../types/scripts';
import { GM_AI_ERROR_CODES, GM_METHODS } from '../types/scripts';

export const GM_RPC_MESSAGE_TYPE = 'gm_rpc' as const;
export const GM_LIFECYCLE_MESSAGE_TYPE = 'gm_lifecycle' as const;
export const REGISTERED_SCRIPT_ID_PREFIX = 'wk-script-' as const;
export const SCRIPT_WORLD_ID_PREFIX = 'wk-world-' as const;

export const GM_VALUE_MAX_BYTES = 100 * 1024; // 100 KB per value
export const GM_STORE_MAX_BYTES = 256 * 1024; // 256 KB per script
export const SCRIPT_ERROR_STACK_MAX_CHARS = 2_000;

export const SUPPORTED_GM_GRANTS = new Set<string>([
  'GM_addStyle',
  'GM_getValue',
  'GM_setValue',
  'GM_deleteValue',
  'GM_listValues',
  'GM_xmlhttpRequest',
  'GM_registerMenuCommand',
  'GM_unregisterMenuCommand',
  'GM_ai',
  'GM_info',
  'GM_log',
  'GM.addStyle',
  'GM.getValue',
  'GM.setValue',
  'GM.deleteValue',
  'GM.listValues',
  'GM.xmlHttpRequest',
  'GM.info'
]);

export const UNSUPPORTED_GM_FUNCTIONS = [
  'GM_notification',
  'GM_openInTab',
  'GM_setClipboard',
  'GM_getResourceText',
  'GM_getResourceURL',
  'GM_download',
  'GM_cookie',
  'GM_addElement',
  'GM_addValueChangeListener',
  'GM_removeValueChangeListener',
  'GM_getTab',
  'GM_saveTab',
  'GM_getTabs'
] as const;

export const UNSUPPORTED_GM_OBJECT_METHODS = [
  'notification',
  'openInTab',
  'setClipboard',
  'getResourceText',
  'getResourceUrl',
  'getResourceURL',
  'download',
  'cookie',
  'addElement',
  'addValueChangeListener',
  'removeValueChangeListener',
  'getTab',
  'saveTab',
  'getTabs'
] as const;

export const KNOWN_UNSUPPORTED_GM_GRANTS: ReadonlySet<string> = new Set<string>([
  ...UNSUPPORTED_GM_FUNCTIONS,
  'unsafeWindow',
  'window.close',
  'window.focus',
  'window.onurlchange',
  ...UNSUPPORTED_GM_OBJECT_METHODS.map(method => `GM.${method}`)
]);

const GM_METHOD_SET = new Set<string>(GM_METHODS);
const GM_AI_ERROR_CODE_SET = new Set<string>(GM_AI_ERROR_CODES);

function sanitizeChromeIdSegment(rawId: string): string {
  const cleaned = rawId
    .replace(/[^A-Za-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'default';
}

/** Builds a Chrome 138+ compliant registered script ID (alphanumeric/hyphen, NEVER leading '_'). */
export function buildRegisteredScriptId(scriptId: string): string {
  return `${REGISTERED_SCRIPT_ID_PREFIX}${sanitizeChromeIdSegment(scriptId)}`;
}

/** Builds a Chrome 138+ compliant isolated USER_SCRIPT worldId (alphanumeric/hyphen, NEVER leading '_'). */
export function buildScriptWorldId(scriptId: string): string {
  return `${SCRIPT_WORLD_ID_PREFIX}${sanitizeChromeIdSegment(scriptId)}`;
}

export function isWukongRegisteredScriptId(id: string): boolean {
  return id.startsWith(REGISTERED_SCRIPT_ID_PREFIX);
}

/** Determines whether a script runs in the page's MAIN world vs a dedicated isolated USER_SCRIPT world. */
export function resolvesToPageWorld(record: {
  environment: ScriptExecutionEnvironment;
  metadata: { injectInto?: 'page' | 'content' | 'auto'; grants: readonly string[] };
}): boolean {
  if (record.metadata.injectInto === 'page') {
    return true;
  }
  if (record.metadata.injectInto === 'content' || record.metadata.injectInto === 'auto') {
    return false;
  }
  if (record.metadata.grants.length > 0) {
    return false;
  }
  return record.environment === 'page';
}

export function formatUngrantedError(fnName: string): string {
  return `${fnName} needs @grant ${fnName}`;
}

export function formatUnsupportedGmError(fnName: string): string {
  return `${fnName} is not supported in WukongMind`;
}

/** Checks whether a script's `@grant` list permits calling a specific `GmMethod`. */
export function isMethodGranted(grants: readonly string[], method: GmMethod): boolean {
  if (method === 'GM_addStyle' || method === 'GM_log') {
    return true;
  }
  const set = new Set(grants);
  switch (method) {
    case 'GM_getValue':
      return set.has('GM_getValue') || set.has('GM.getValue');
    case 'GM_setValue':
      return set.has('GM_setValue') || set.has('GM.setValue');
    case 'GM_deleteValue':
      return set.has('GM_deleteValue') || set.has('GM.deleteValue');
    case 'GM_listValues':
      return set.has('GM_listValues') || set.has('GM.listValues');
    case 'GM_xmlhttpRequest':
      return set.has('GM_xmlhttpRequest') || set.has('GM.xmlHttpRequest');
    case 'GM_registerMenuCommand':
      return set.has('GM_registerMenuCommand');
    case 'GM_unregisterMenuCommand':
      return set.has('GM_unregisterMenuCommand') || set.has('GM_registerMenuCommand');
    case 'GM_ai':
    case 'GM_ai_map':
      return set.has('GM_ai');
  }
}

export function hasAnyValueReadGrant(grants: readonly string[]): boolean {
  return isMethodGranted(grants, 'GM_getValue') || isMethodGranted(grants, 'GM_listValues');
}

export function hasAnyGmApiGrant(grants: readonly string[]): boolean {
  return (
    isMethodGranted(grants, 'GM_getValue')
    || isMethodGranted(grants, 'GM_setValue')
    || isMethodGranted(grants, 'GM_deleteValue')
    || isMethodGranted(grants, 'GM_listValues')
    || isMethodGranted(grants, 'GM_xmlhttpRequest')
    || isMethodGranted(grants, 'GM_registerMenuCommand')
    || isMethodGranted(grants, 'GM_ai')
  );
}

/** Service-classified error thrown by `GM_ai` / `GM_ai.map`. Never counts toward 3-load auto-disable. */
export class GMAiError extends Error {
  readonly code: GMAiErrorCode;
  readonly __wukongErrorKind: 'service' = 'service';

  constructor(code: GMAiErrorCode, message: string) {
    super(message);
    this.name = 'GMAiError';
    this.code = code;
  }
}

export function isGMAiErrorCode(value: unknown): value is GMAiErrorCode {
  return typeof value === 'string' && GM_AI_ERROR_CODE_SET.has(value);
}

export interface GmRpcEnvelope {
  readonly type: typeof GM_RPC_MESSAGE_TYPE;
  readonly scriptId: string;
  readonly worldId: string;
  readonly nonce: string;
  readonly method: GmMethod;
  readonly args: unknown[];
  readonly loadId?: string;
}

export type GmLifecycleEventType = 'error' | 'load' | 'settled' | 'menu_register' | 'menu_unregister' | 'gm_ai_started';

export interface GmLifecycleErrorPayload {
  readonly kind: ScriptErrorKind;
  readonly message: string;
  readonly line?: number;
  readonly stack?: string;
  readonly afterLoad: boolean;
  readonly loadId: string;
  readonly url?: string;
}

export interface GmLifecycleLoadPayload {
  readonly loadId: string;
  readonly docToken: string;
  readonly url?: string;
}

export interface GmLifecycleMenuPayload {
  readonly commandId: string;
  readonly title?: string;
  readonly docToken: string;
}

export interface GmLifecycleEnvelope {
  readonly type: typeof GM_LIFECYCLE_MESSAGE_TYPE;
  readonly scriptId: string;
  readonly worldId: string;
  readonly nonce: string;
  readonly event: GmLifecycleEventType;
  readonly payload: Record<string, unknown>;
}

const GM_LIFECYCLE_EVENTS = new Set<string>(['error', 'load', 'settled', 'menu_register', 'menu_unregister', 'gm_ai_started']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isGmRpcEnvelope(value: unknown): value is GmRpcEnvelope {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.type === GM_RPC_MESSAGE_TYPE
    && typeof value.scriptId === 'string'
    && typeof value.worldId === 'string'
    && typeof value.nonce === 'string'
    && typeof value.method === 'string'
    && GM_METHOD_SET.has(value.method)
    && Array.isArray(value.args)
    && (value.loadId === undefined || (typeof value.loadId === 'string' && value.loadId.length <= 256))
  );
}

export function isGmLifecycleEnvelope(value: unknown): value is GmLifecycleEnvelope {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.type === GM_LIFECYCLE_MESSAGE_TYPE
    && typeof value.scriptId === 'string'
    && typeof value.worldId === 'string'
    && typeof value.nonce === 'string'
    && typeof value.event === 'string'
    && GM_LIFECYCLE_EVENTS.has(value.event)
    && isPlainRecord(value.payload)
  );
}

/** Deterministic canonical JSON stringification with recursively sorted object keys. */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalizeJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val !== undefined) {
      entries.push(`${JSON.stringify(key)}:${canonicalizeJson(val)}`);
    }
  }
  return `{${entries.join(',')}}`;
}

function isFenceTagChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) // 0-9
    || (code >= 0x41 && code <= 0x5a) // A-Z
    || (code >= 0x61 && code <= 0x7a) // a-z
    || code === 0x5f // _
    || code === 0x2d // -
  );
}

/** Strips optional markdown code fences around JSON output returned by models (strictly O(N), ReDoS-immune). */
export function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes('```')) {
    return trimmed;
  }

  // Case 1 & 2: Full fenced block spanning the entire trimmed string
  if (trimmed.startsWith('```') && trimmed.endsWith('```') && trimmed.length >= 6) {
    let i = 3;
    const endFenceStart = trimmed.length - 3;
    while (i < endFenceStart && isFenceTagChar(trimmed.charCodeAt(i))) {
      i += 1;
    }
    const afterTag = i;
    while (i < endFenceStart && (trimmed.charCodeAt(i) === 0x20 || trimmed.charCodeAt(i) === 0x09)) {
      i += 1;
    }
    if (i < endFenceStart && (trimmed.charCodeAt(i) === 0x0a || (trimmed.charCodeAt(i) === 0x0d && trimmed.charCodeAt(i + 1) === 0x0a))) {
      const bodyStart = trimmed.charCodeAt(i) === 0x0d ? i + 2 : i + 1;
      if (bodyStart <= endFenceStart && trimmed.charCodeAt(endFenceStart - 1) === 0x0a) {
        const bodyEnd = endFenceStart >= 2 && trimmed.charCodeAt(endFenceStart - 2) === 0x0d ? endFenceStart - 2 : endFenceStart - 1;
        if (bodyEnd >= bodyStart) {
          return trimmed.slice(bodyStart, bodyEnd).trim();
        }
      }
    }
    if (i > afterTag && i <= endFenceStart) {
      return trimmed.slice(i, endFenceStart).trim();
    }
  }

  // Case 3: Embedded multiline fenced block
  let searchFrom = 0;
  while (searchFrom < trimmed.length) {
    const openIdx = trimmed.indexOf('```', searchFrom);
    if (openIdx < 0) {
      break;
    }
    let i = openIdx + 3;
    while (i < trimmed.length && isFenceTagChar(trimmed.charCodeAt(i))) {
      i += 1;
    }
    while (i < trimmed.length && (trimmed.charCodeAt(i) === 0x20 || trimmed.charCodeAt(i) === 0x09)) {
      i += 1;
    }
    if (i < trimmed.length && (trimmed.charCodeAt(i) === 0x0a || (trimmed.charCodeAt(i) === 0x0d && trimmed.charCodeAt(i + 1) === 0x0a))) {
      const bodyStart = trimmed.charCodeAt(i) === 0x0d ? i + 2 : i + 1;
      let closeSearch = bodyStart;
      while (closeSearch < trimmed.length) {
        const closeIdx = trimmed.indexOf('```', closeSearch);
        if (closeIdx < 0) {
          return trimmed;
        }
        if (closeIdx > bodyStart && trimmed.charCodeAt(closeIdx - 1) === 0x0a) {
          const bodyEnd = closeIdx >= 2 && trimmed.charCodeAt(closeIdx - 2) === 0x0d ? closeIdx - 2 : closeIdx - 1;
          if (bodyEnd >= bodyStart) {
            return trimmed.slice(bodyStart, bodyEnd).trim();
          }
        }
        closeSearch = closeIdx + 3;
      }
      return trimmed;
    }
    searchFrom = Math.max(i, openIdx + 3);
  }

  return trimmed;
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return a === b;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonDeepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.hasOwn(recB, key) || !jsonDeepEqual(recA[key], recB[key])) {
      return false;
    }
  }
  return true;
}

function matchesSchemaType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
    default:
      return true;
  }
}

export const MAX_AI_SCHEMA_DEPTH = 4;

/**
 * Measures 1-based nesting depth of a JSON Schema (properties/items): root=1, root->a=2, ..., root->a->b->c->d=5.
 * Guards against cyclic object graphs and bails early at `maxDepthCap` (default `MAX_AI_SCHEMA_DEPTH + 1`)
 * so cycles or pathological nesting never trigger a stack overflow and are rejected as exceeding the depth limit.
 */
export function measureSchemaDepth(
  schema: unknown,
  depth = 1,
  seen: WeakSet<object> = new WeakSet(),
  maxDepthCap = MAX_AI_SCHEMA_DEPTH + 1
): number {
  if (!isPlainRecord(schema)) {
    return depth;
  }
  if (depth >= maxDepthCap) {
    return depth;
  }
  if (seen.has(schema)) {
    return maxDepthCap;
  }
  seen.add(schema);
  try {
    let maxDepth = depth;
    if (isPlainRecord(schema.properties)) {
      for (const propSchema of Object.values(schema.properties)) {
        maxDepth = Math.max(maxDepth, measureSchemaDepth(propSchema, depth + 1, seen, maxDepthCap));
        if (maxDepth >= maxDepthCap) {
          return maxDepth;
        }
      }
    }
    if (isPlainRecord(schema.items)) {
      maxDepth = Math.max(maxDepth, measureSchemaDepth(schema.items, depth + 1, seen, maxDepthCap));
      if (maxDepth >= maxDepthCap) {
        return maxDepth;
      }
    }
    return maxDepth;
  } finally {
    seen.delete(schema);
  }
}

/**
 * Validates a parsed JSON value against a `GM_ai` JSON Schema up to `maxDepth = 4` levels (depths 0..3).
 * Rejects schemas nested beyond `maxDepth` rather than silently skipping deeper levels.
 * Returns `null` when valid or a descriptive error string when invalid.
 */
export function validateGMAiSchema(value: unknown, schema: unknown, depth = 0, maxDepth = 4): string | null {
  if (!isPlainRecord(schema)) {
    return null;
  }
  if (depth >= maxDepth) {
    return `Schema nesting exceeds maximum depth of ${maxDepth}.`;
  }

  if (typeof schema.type === 'string') {
    if (!matchesSchemaType(value, schema.type)) {
      return `Expected type '${schema.type}'.`;
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type.filter((t): t is string => typeof t === 'string');
    if (allowed.length > 0 && !allowed.some(t => matchesSchemaType(value, t))) {
      return `Expected one of types [${allowed.join(', ')}].`;
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some(candidate => jsonDeepEqual(value, candidate))) {
      return 'Value is not in the allowed enum.';
    }
  }

  if (isPlainRecord(schema.properties) && Object.keys(schema.properties).length > 0) {
    if (depth + 1 >= maxDepth) {
      return `Schema nesting exceeds maximum depth of ${maxDepth}.`;
    }
    if (isPlainRecord(value)) {
      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          if (typeof reqKey === 'string' && !Object.hasOwn(value, reqKey)) {
            return `Missing required property '${reqKey}'.`;
          }
        }
      }
      for (const [propName, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(value, propName)) {
          const propErr = validateGMAiSchema(value[propName], propSchema, depth + 1, maxDepth);
          if (propErr) {
            return `Property '${propName}': ${propErr}`;
          }
        }
      }
    }
  } else if (isPlainRecord(value) && Array.isArray(schema.required)) {
    for (const reqKey of schema.required) {
      if (typeof reqKey === 'string' && !Object.hasOwn(value, reqKey)) {
        return `Missing required property '${reqKey}'.`;
      }
    }
  }

  if (isPlainRecord(schema.items)) {
    if (depth + 1 >= maxDepth) {
      return `Schema nesting exceeds maximum depth of ${maxDepth}.`;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const itemErr = validateGMAiSchema(value[i], schema.items, depth + 1, maxDepth);
        if (itemErr) {
          return `Item[${i}]: ${itemErr}`;
        }
      }
    }
  }

  return null;
}

export interface BuildUserScriptBundleOptions {
  readonly script: Pick<UserScriptRecord, 'id' | 'worldId' | 'name' | 'matchRules' | 'js' | 'css' | 'version' | 'environment' | 'metadata'>;
  readonly rpcNonce: string;
  readonly extensionVersion: string;
  readonly seededValues: Record<string, string> | ReadonlyArray<readonly [string, string]>;
  readonly requireCodes?: readonly string[];
  readonly isPageWorld: boolean;
  readonly isVerificationRun?: boolean;
  readonly verificationToken?: string;
}

function safeJsonEmbed(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/<\/script/gi, '<\\/script');
}

/**
 * Generates a self-contained pure JS userscript wrapper string for `chrome.userScripts.register()` / `execute()`.
 * Uses ZERO `eval`, ZERO `new Function`, ZERO string `setTimeout` (100% Biome `no-dynamic-code.grit` clean).
 */
export function buildUserScriptBundle(options: BuildUserScriptBundleOptions): string {
  const { script, rpcNonce, extensionVersion, seededValues, requireCodes = [], isPageWorld } = options;

  const grants = script.metadata.grants;
  const effectiveSeededEntries: Array<readonly [string, string]> = hasAnyValueReadGrant(grants)
    ? Array.isArray(seededValues)
      ? [...seededValues]
      : Object.entries(seededValues)
    : [];
  const gmInfoObject = {
    script: {
      name: script.name,
      version: script.metadata.authorVersion ?? String(script.version),
      namespace: script.metadata.namespace ?? '',
      matches: [...script.matchRules],
      grant: [...grants]
    },
    scriptHandler: 'WukongMind',
    version: extensionVersion
  };

  const configLiteral = safeJsonEmbed({
    scriptId: script.id,
    worldId: script.worldId,
    name: script.name,
    nonce: isPageWorld ? '' : rpcNonce,
    matchRules: script.matchRules,
    excludePatterns: script.metadata.excludePatterns,
    grants,
    css: script.css,
    gmInfo: gmInfoObject,
    seededValueEntries: effectiveSeededEntries,
    isPageWorld,
    isVerificationRun: Boolean(options.isVerificationRun),
    verificationToken: options.verificationToken ?? '',
    maxValueBytes: GM_VALUE_MAX_BYTES,
    maxStoreBytes: GM_STORE_MAX_BYTES,
    maxStackChars: SCRIPT_ERROR_STACK_MAX_CHARS
  });

  const requirePrefix = requireCodes.length > 0 ? `${requireCodes.join('\n;\n')}\n;\n` : '';
  const unsupportedNamesLiteral = safeJsonEmbed(UNSUPPORTED_GM_FUNCTIONS);
  const unsupportedGmObjectMethodsLiteral = safeJsonEmbed(UNSUPPORTED_GM_OBJECT_METHODS);

  // Build pure template-literal IIFE wrapper. Always terminates interpolated user JS with a literal newline!
  return `(function() {
  'use strict';
  const __CFG = ${configLiteral};
  const __UNSUPPORTED_NAMES = ${unsupportedNamesLiteral};
  const __UNSUPPORTED_GM_OBJECT_METHODS = ${unsupportedGmObjectMethodsLiteral};
  const __STATE_KEY = '__wukongScriptRuntime_' + __CFG.scriptId;

  function __collapseStars(pat) {
    let out = '';
    let prev = false;
    for (let i = 0; i < pat.length; i += 1) {
      const c = pat[i];
      if (c === '*') {
        if (!prev) {
          out += '*';
          prev = true;
        }
      } else {
        out += c;
        prev = false;
      }
    }
    return out;
  }

  function __matchGlob(pattern, input) {
    const pat = __collapseStars(pattern);
    let p = 0;
    let s = 0;
    let star = -1;
    let match = 0;
    while (s < input.length) {
      if (p < pat.length && pat[p] === input[s]) {
        p += 1;
        s += 1;
      } else if (p < pat.length && pat[p] === '*') {
        star = p;
        match = s;
        p += 1;
      } else if (star !== -1) {
        p = star + 1;
        match += 1;
        s = match;
      } else {
        return false;
      }
    }
    while (p < pat.length && pat[p] === '*') {
      p += 1;
    }
    return p === pat.length;
  }

  function __defaultPort(scheme) {
    if (scheme === 'http' || scheme === 'ws') return 80;
    if (scheme === 'https' || scheme === 'wss') return 443;
    return null;
  }

  const __ALLOWED_SCHEMES = new Set(['http', 'https', 'file', 'ws', 'wss']);

  function __matchStrictPattern(trimmed, urlObj, scheme, host, pathAndQuery) {
    if (trimmed === '<all_urls>') {
      return { parsed: true, matched: __ALLOWED_SCHEMES.has(scheme) };
    }
    const sep = trimmed.indexOf('://');
    if (sep <= 0) return { parsed: false, matched: false };
    const sp = trimmed.slice(0, sep).toLowerCase();
    let allowedSchemes;
    if (sp === '*' || sp === 'http*') {
      allowedSchemes = ['http', 'https'];
    } else if (__ALLOWED_SCHEMES.has(sp)) {
      allowedSchemes = [sp];
    } else {
      return { parsed: false, matched: false };
    }
    const after = trimmed.slice(sep + 3);
    const slash = after.indexOf('/');
    if (slash < 0) return { parsed: false, matched: false };
    const rawAuth = after.slice(0, slash);
    const patPath = after.slice(slash);
    if (sp === 'file' && (rawAuth === '' || rawAuth === '*')) {
      return { parsed: true, matched: allowedSchemes.includes(scheme) && __matchGlob(patPath, pathAndQuery) };
    }
    if (!rawAuth || /\\s/.test(rawAuth) || rawAuth.includes('@')) {
      return { parsed: false, matched: false };
    }
    let patHost = rawAuth.toLowerCase();
    let patPort = null;
    if (patHost.startsWith('[')) {
      const endB = patHost.indexOf(']');
      if (endB <= 1) return { parsed: false, matched: false };
      const rem = patHost.slice(endB + 1);
      patHost = patHost.slice(1, endB);
      if (!patHost || patHost.includes('*') || patHost.includes('%') || !patHost.includes(':')) {
        return { parsed: false, matched: false };
      }
      if (rem) {
        if (!rem.startsWith(':')) return { parsed: false, matched: false };
        patPort = rem.slice(1);
      }
    } else {
      const cIdx = patHost.indexOf(':');
      if (cIdx >= 0) {
        if (patHost.indexOf(':', cIdx + 1) >= 0) return { parsed: false, matched: false };
        patPort = patHost.slice(cIdx + 1);
        patHost = patHost.slice(0, cIdx);
      }
      if (!patHost) return { parsed: false, matched: false };
      if (patHost !== '*') {
        const hostBody = patHost.startsWith('*.') ? patHost.slice(2) : patHost;
        if (!hostBody || hostBody.includes('*') || hostBody.startsWith('.') || hostBody.endsWith('.') || hostBody.includes('..')) {
          return { parsed: false, matched: false };
        }
      }
    }
    if (patPort !== null && patPort !== '*') {
      if (!/^\\d+$/.test(patPort)) return { parsed: false, matched: false };
      const numericPort = Number(patPort);
      if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
        return { parsed: false, matched: false };
      }
    }
    if (!allowedSchemes.includes(scheme)) return { parsed: true, matched: false };
    if (patHost === '*') {
      if (scheme !== 'file' && !host) return { parsed: true, matched: false };
    } else if (patHost.startsWith('*.')) {
      const base = patHost.slice(2);
      if (host !== base && !host.endsWith('.' + base)) return { parsed: true, matched: false };
    } else if (host !== patHost) {
      return { parsed: true, matched: false };
    }
    if (patPort !== null && patPort !== '*') {
      const effPort = urlObj.port ? Number(urlObj.port) : __defaultPort(scheme);
      if (effPort !== Number(patPort)) return { parsed: true, matched: false };
    }
    return { parsed: true, matched: __matchGlob(patPath, pathAndQuery) };
  }

  function __matchOnePattern(rawPattern, urlObj) {
    const trimmed = String(rawPattern || '').trim();
    if (!trimmed) return false;
    const scheme = urlObj.protocol.replace(/:$/, '').toLowerCase();
    if (!__ALLOWED_SCHEMES.has(scheme)) return false;
    const host = urlObj.hostname.replace(/^\\[|\\]$/g, '').toLowerCase().replace(/\\.+$/, '');
    const pathAndQuery = (urlObj.pathname || '/') + (urlObj.search || '');
    const strict = __matchStrictPattern(trimmed, urlObj, scheme, host, pathAndQuery);
    if (strict.parsed) {
      return strict.matched;
    }
    if (trimmed.startsWith('/') && trimmed.endsWith('/') && trimmed.length >= 2) {
      return false;
    }
    const fullNoHash = urlObj.protocol + '//' + urlObj.host + pathAndQuery;
    return __matchGlob(trimmed, fullNoHash);
  }

  function __matchesUrl(rawUrl) {
    let urlObj;
    try {
      urlObj = new URL(rawUrl);
    } catch {
      return false;
    }
    let inc = false;
    for (let i = 0; i < __CFG.matchRules.length; i += 1) {
      if (__matchOnePattern(__CFG.matchRules[i], urlObj)) {
        inc = true;
        break;
      }
    }
    if (!inc) return false;
    for (let i = 0; i < __CFG.excludePatterns.length; i += 1) {
      if (__matchOnePattern(__CFG.excludePatterns[i], urlObj)) {
        return false;
      }
    }
    return true;
  }

  function __deepFreeze(obj) {
    if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
      Object.freeze(obj);
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i += 1) {
        __deepFreeze(obj[keys[i]]);
      }
    }
    return obj;
  }

  function __utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).byteLength;
    }
    return str.length;
  }

  function __storeTotalBytes(mapObj) {
    const keys = Array.from(mapObj.keys());
    if (keys.length === 0) return 2;
    let total = 2 + (keys.length - 1);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      total += __utf8Bytes(JSON.stringify(k)) + 1 + __utf8Bytes(mapObj.get(k) || 'null');
    }
    return total;
  }

  const __grantSet = new Set(__CFG.grants || []);
  function __hasGrant(method) {
    if (method === 'GM_addStyle' || method === 'GM_log') return true;
    if (method === 'GM_getValue') return __grantSet.has('GM_getValue') || __grantSet.has('GM.getValue');
    if (method === 'GM_setValue') return __grantSet.has('GM_setValue') || __grantSet.has('GM.setValue');
    if (method === 'GM_deleteValue') return __grantSet.has('GM_deleteValue') || __grantSet.has('GM.deleteValue');
    if (method === 'GM_listValues') return __grantSet.has('GM_listValues') || __grantSet.has('GM.listValues');
    if (method === 'GM_xmlhttpRequest') return __grantSet.has('GM_xmlhttpRequest') || __grantSet.has('GM.xmlHttpRequest');
    if (method === 'GM_registerMenuCommand') return __grantSet.has('GM_registerMenuCommand');
    if (method === 'GM_unregisterMenuCommand') return __grantSet.has('GM_unregisterMenuCommand') || __grantSet.has('GM_registerMenuCommand');
    if (method === 'GM_ai' || method === 'GM_ai_map') return __grantSet.has('GM_ai');
    return false;
  }

  function __makeApiError(message) {
    const err = new Error(message);
    err.__wukongErrorKind = 'api';
    return err;
  }

  function __makeServiceError(code, message) {
    const err = new Error(message);
    err.name = 'GMAiError';
    err.code = code;
    err.__wukongErrorKind = 'service';
    return err;
  }

  const __serviceCodes = new Set(['off', 'no_model', 'limit', 'too_long', 'timeout', 'invalid_output', 'provider']);
  const __reportedErrors = new WeakSet();
  let __mainLoadDepth = 0;
  let __loadId = Math.random().toString(36).slice(2) + '-' + Date.now();
  let __docToken = 'doc-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  let __nextMenuId = 0;
  const __menuCallbacks = new Map();
  const __adoptedSheets = new Set();

  function __sendRuntimeMessage(msg) {
    if (__CFG.isPageWorld) {
      return Promise.reject(__makeApiError('GM bridge is unavailable in page world'));
    }
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
      return Promise.reject(__makeApiError('Extension messaging is unavailable'));
    }
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, response => {
          const lastErr = chrome.runtime && chrome.runtime.lastError;
          if (lastErr) {
            reject(new Error(lastErr.message || 'Messaging failed'));
            return;
          }
          resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function __emitLifecycle(event, payload) {
    if (__CFG.isPageWorld) return;
    __sendRuntimeMessage({
      type: '${GM_LIFECYCLE_MESSAGE_TYPE}',
      scriptId: __CFG.scriptId,
      worldId: __CFG.worldId,
      nonce: __CFG.nonce,
      event,
      payload: Object.assign({ loadId: __loadId, docToken: __docToken, url: typeof location !== 'undefined' ? location.href : '' }, payload || {})
    }).catch(() => {});
  }

  async function __callRpc(method, args) {
    const res = await __sendRuntimeMessage({
      type: '${GM_RPC_MESSAGE_TYPE}',
      scriptId: __CFG.scriptId,
      worldId: __CFG.worldId,
      nonce: __CFG.nonce,
      method,
      args,
      loadId: __loadId
    });
    if (!res || res.ok !== true) {
      if (res && res.errorKind === 'service' && res.errorCode && __serviceCodes.has(res.errorCode)) {
        throw __makeServiceError(res.errorCode, res.error || 'AI service error');
      }
      const err = new Error((res && res.error) || 'GM RPC failed');
      err.__wukongErrorKind = (res && res.errorKind) || 'api';
      throw err;
    }
    return res.value;
  }

  function __classifyError(err) {
    if (err && typeof err === 'object') {
      if (err.__wukongErrorKind === 'service' || err.name === 'GMAiError' || __serviceCodes.has(err.code)) {
        return 'service';
      }
      if (err.__wukongErrorKind === 'api') {
        return 'api';
      }
    }
    const msg = err && typeof err === 'object' && typeof err.message === 'string' ? err.message : String(err);
    if (msg.includes('needs @grant') || msg.includes('is not supported in WukongMind') || msg.includes('is not in @connect')) {
      return 'api';
    }
    return 'script';
  }

  function __extractLine(err) {
    if (!err || typeof err !== 'object' || typeof err.stack !== 'string') return undefined;
    const m = /:(\\d+):\\d+/.exec(err.stack);
    return m && m[1] ? Number(m[1]) : undefined;
  }

  function __extractErrorInfo(err) {
    const kind = __classifyError(err);
    const message = err && typeof err === 'object' && typeof err.message === 'string' ? err.message : String(err);
    const rawStack = err && typeof err === 'object' && typeof err.stack === 'string' ? err.stack.trim() : '';
    const stack = rawStack ? rawStack.slice(0, __CFG.maxStackChars) : undefined;
    return {
      kind,
      message,
      line: __extractLine(err),
      stack
    };
  }

  function __reportCaught(err, overrideAfterLoad) {
    if (err && typeof err === 'object') {
      if (__reportedErrors.has(err)) return;
      __reportedErrors.add(err);
    }
    const info = __extractErrorInfo(err);
    const afterLoad = typeof overrideAfterLoad === 'boolean' ? overrideAfterLoad : __mainLoadDepth <= 0;
    __emitLifecycle('error', {
      kind: info.kind,
      message: info.message,
      line: info.line,
      stack: info.stack,
      afterLoad
    });
  }

  function __applyAdoptedSheet(cssText) {
    const text = String(cssText == null ? '' : cssText);
    if (typeof CSSStyleSheet !== 'undefined' && typeof document !== 'undefined' && document.adoptedStyleSheets) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text);
      __adoptedSheets.add(sheet);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      return sheet;
    }
    return null;
  }

  function __clearAdoptedSheets() {
    if (typeof document !== 'undefined' && document.adoptedStyleSheets) {
      const kept = [];
      for (let i = 0; i < document.adoptedStyleSheets.length; i += 1) {
        const s = document.adoptedStyleSheets[i];
        if (!__adoptedSheets.has(s)) {
          kept.push(s);
        }
      }
      document.adoptedStyleSheets = kept;
    }
    for (const sheet of __adoptedSheets) {
      try { sheet.replaceSync(''); } catch {}
    }
    __adoptedSheets.clear();
  }

  function __retireMenuCommands() {
    for (const cmdId of __menuCallbacks.keys()) {
      __emitLifecycle('menu_unregister', { commandId: cmdId });
    }
    __menuCallbacks.clear();
  }

  // Sync value store hydrated from IDB before execution (entries array preserves __proto__ safely).
  const __values = new Map(__CFG.seededValueEntries || []);

  const GM_info = __deepFreeze(__CFG.gmInfo);

  function GM_addStyle(cssText) {
    return __applyAdoptedSheet(cssText);
  }

  function GM_log(...args) {
    if (typeof console !== 'undefined' && typeof console.log === 'function') {
      console.log('[' + __CFG.name + ']', ...args);
    }
  }

  function __requireGrant(fnName, method) {
    if (__CFG.isPageWorld || !__hasGrant(method)) {
      throw __makeApiError(fnName + ' needs @grant ' + fnName);
    }
  }

  function GM_getValue(key, defaultValue) {
    __requireGrant('GM_getValue', 'GM_getValue');
    const k = String(key);
    return __values.has(k) ? JSON.parse(__values.get(k)) : defaultValue;
  }

  function GM_setValue(key, value) {
    __requireGrant('GM_setValue', 'GM_setValue');
    const k = String(key);
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new TypeError('GM_setValue value must be JSON-serializable');
    }
    if (__utf8Bytes(serialized) > __CFG.maxValueBytes) {
      throw __makeApiError('GM_setValue value exceeds the 100 KB limit');
    }
    const hadPrev = __values.has(k);
    const prev = __values.get(k);
    __values.set(k, serialized);
    if (__storeTotalBytes(__values) > __CFG.maxStoreBytes) {
      if (hadPrev) __values.set(k, prev);
      else __values.delete(k);
      throw __makeApiError('Script values exceed the 256 KB limit');
    }
    __callRpc('GM_setValue', [k, value]).catch(err => {
      if (hadPrev) __values.set(k, prev);
      else __values.delete(k);
      __reportCaught(err, true);
    });
  }

  function GM_deleteValue(key) {
    __requireGrant('GM_deleteValue', 'GM_deleteValue');
    const k = String(key);
    const hadPrev = __values.has(k);
    const prev = __values.get(k);
    __values.delete(k);
    __callRpc('GM_deleteValue', [k]).catch(err => {
      if (hadPrev) __values.set(k, prev);
      __reportCaught(err, true);
    });
  }

  function GM_listValues() {
    __requireGrant('GM_listValues', 'GM_listValues');
    return Array.from(__values.keys());
  }

  function __wrapCallback(fn) {
    if (typeof fn !== 'function') return fn;
    return function(...args) {
      try {
        return fn.apply(this, args);
      } catch (err) {
        __reportCaught(err, true);
        throw err;
      }
    };
  }

  function __executeXhr(details, isPromiseMode) {
    const fnName = isPromiseMode ? 'GM.xmlHttpRequest' : 'GM_xmlhttpRequest';
    __requireGrant(fnName, 'GM_xmlhttpRequest');
    const opts = details && typeof details === 'object' ? details : {};
    const rt = opts.responseType == null ? '' : String(opts.responseType);
    if (rt !== '' && rt !== 'text' && rt !== 'json' && rt !== 'arraybuffer') {
      const err = __makeApiError('GM_xmlhttpRequest does not support responseType "' + rt + '".');
      if (isPromiseMode) return Promise.reject(err);
      if (typeof opts.onerror === 'function') {
        queueMicrotask(() => __wrapCallback(opts.onerror)({ status: 0, statusText: '', responseText: '', response: null, responseHeaders: '', finalUrl: String(opts.url || ''), readyState: 4, error: err.message }));
        return { abort() {} };
      }
      throw err;
    }
    if (opts.data != null && typeof opts.data !== 'string') {
      const err = __makeApiError('GM_xmlhttpRequest supports text request bodies only; binary uploads are not supported.');
      if (isPromiseMode) return Promise.reject(err);
      throw err;
    }
    if (typeof opts.onprogress === 'function' || opts.upload != null) {
      const err = __makeApiError('GM_xmlhttpRequest progress events are not supported.');
      if (isPromiseMode) return Promise.reject(err);
      throw err;
    }
    let resolvedUrl = String(opts.url || '');
    try {
      if (typeof location !== 'undefined' && location.href) {
        resolvedUrl = new URL(resolvedUrl, location.href).href;
      }
    } catch {}
    let aborted = false;
    const reqPayload = {
      method: opts.method || 'GET',
      url: resolvedUrl,
      headers: opts.headers || {},
      data: opts.data == null ? null : opts.data,
      timeout: typeof opts.timeout === 'number' ? opts.timeout : undefined,
      responseType: rt,
      anonymous: Boolean(opts.anonymous)
    };
    const promise = (async () => {
      try {
        const res = await __callRpc('GM_xmlhttpRequest', [reqPayload]);
        if (aborted) return res;
        let parsedResp = res.response;
        if (rt === 'arraybuffer' && typeof res.responseArrayBufferBase64 === 'string') {
          const bin = atob(res.responseArrayBufferBase64);
          const buf = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
          parsedResp = buf.buffer;
        }
        const finalObj = Object.freeze({
          status: res.status,
          statusText: res.statusText || '',
          responseText: res.responseText || '',
          response: parsedResp,
          responseHeaders: res.responseHeaders || '',
          finalUrl: res.finalUrl || resolvedUrl,
          readyState: 4
        });
        if (!isPromiseMode && typeof opts.onload === 'function') {
          __wrapCallback(opts.onload)(finalObj);
        }
        return finalObj;
      } catch (err) {
        if (aborted) return undefined;
        const msg = err && err.message ? err.message : String(err);
        const errObj = Object.freeze({
          status: 0,
          statusText: '',
          responseText: '',
          response: null,
          responseHeaders: '',
          finalUrl: resolvedUrl,
          readyState: 4,
          error: msg
        });
        if (isPromiseMode) {
          throw err;
        }
        if (msg.toLowerCase().includes('timed out') && typeof opts.ontimeout === 'function') {
          __wrapCallback(opts.ontimeout)(errObj);
        } else if (typeof opts.onerror === 'function') {
          __wrapCallback(opts.onerror)(errObj);
        } else {
          __reportCaught(err, true);
        }
        return errObj;
      }
    })();
    const abort = () => {
      if (aborted) return;
      aborted = true;
      if (typeof opts.onabort === 'function') {
        __wrapCallback(opts.onabort)({ status: 0, statusText: '', responseText: '', response: null, responseHeaders: '', finalUrl: resolvedUrl, readyState: 4 });
      }
    };
    if (isPromiseMode) {
      promise.abort = abort;
      return promise;
    }
    return { abort };
  }

  function GM_xmlhttpRequest(details) {
    return __executeXhr(details, false);
  }

  function GM_registerMenuCommand(title, callback) {
    __requireGrant('GM_registerMenuCommand', 'GM_registerMenuCommand');
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    if (!cleanTitle || typeof callback !== 'function') {
      throw new TypeError('GM_registerMenuCommand requires a non-empty title and a callback function.');
    }
    const cmdId = 'cmd-' + (++__nextMenuId) + '-' + __docToken;
    __menuCallbacks.set(cmdId, __wrapCallback(callback));
    __emitLifecycle('menu_register', { commandId: cmdId, title: cleanTitle });
    return cmdId;
  }

  function GM_unregisterMenuCommand(commandId) {
    __requireGrant('GM_unregisterMenuCommand', 'GM_unregisterMenuCommand');
    const id = String(commandId || '');
    if (__menuCallbacks.delete(id)) {
      __emitLifecycle('menu_unregister', { commandId: id });
    }
  }

  async function GM_ai(prompt, format) {
    __requireGrant('GM_ai', 'GM_ai');
    if (format !== undefined && format !== null && format !== 'text' && format !== 'json' && (typeof format !== 'object' || Array.isArray(format))) {
      throw __makeServiceError('invalid_output', 'GM_ai format must be undefined, "text", "json", or a JSON Schema object.');
    }
    __emitLifecycle('gm_ai_started', { isMap: false });
    return __callRpc('GM_ai', [String(prompt == null ? '' : prompt), format === undefined ? null : format]);
  }

  GM_ai.map = async function(items, instruction, format) {
    __requireGrant('GM_ai', 'GM_ai_map');
    if (!Array.isArray(items)) {
      throw __makeServiceError('invalid_output', 'GM_ai.map items must be an array of { id, text } objects.');
    }
    if (format !== undefined && format !== null && format !== 'text' && format !== 'json' && (typeof format !== 'object' || Array.isArray(format))) {
      throw __makeServiceError('invalid_output', 'GM_ai format must be undefined, "text", "json", or a JSON Schema object.');
    }
    __emitLifecycle('gm_ai_started', { isMap: true });
    return __callRpc('GM_ai_map', [items, String(instruction == null ? '' : instruction), format === undefined ? null : format]);
  };

  const __gmApi = {
    info: GM_info,
    addStyle: async cssText => GM_addStyle(cssText),
    getValue: async (key, defaultValue) => {
      if (__CFG.isPageWorld || !__hasGrant('GM_getValue')) throw __makeApiError('GM.getValue needs @grant GM.getValue');
      const k = String(key);
      return __values.has(k) ? JSON.parse(__values.get(k)) : defaultValue;
    },
    setValue: async (key, value) => {
      if (__CFG.isPageWorld || !__hasGrant('GM_setValue')) throw __makeApiError('GM.setValue needs @grant GM.setValue');
      const k = String(key);
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new TypeError('GM.setValue value must be JSON-serializable');
      if (__utf8Bytes(serialized) > __CFG.maxValueBytes) throw __makeApiError('GM_setValue value exceeds the 100 KB limit');
      const hadPrev = __values.has(k);
      const prev = __values.get(k);
      __values.set(k, serialized);
      if (__storeTotalBytes(__values) > __CFG.maxStoreBytes) {
        if (hadPrev) __values.set(k, prev);
        else __values.delete(k);
        throw __makeApiError('Script values exceed the 256 KB limit');
      }
      try {
        await __callRpc('GM_setValue', [k, value]);
      } catch (err) {
        if (hadPrev) __values.set(k, prev);
        else __values.delete(k);
        throw err;
      }
    },
    deleteValue: async key => {
      if (__CFG.isPageWorld || !__hasGrant('GM_deleteValue')) throw __makeApiError('GM.deleteValue needs @grant GM.deleteValue');
      const k = String(key);
      const hadPrev = __values.has(k);
      const prev = __values.get(k);
      __values.delete(k);
      try {
        await __callRpc('GM_deleteValue', [k]);
      } catch (err) {
        if (hadPrev) __values.set(k, prev);
        throw err;
      }
    },
    listValues: async () => {
      if (__CFG.isPageWorld || !__hasGrant('GM_listValues')) throw __makeApiError('GM.listValues needs @grant GM.listValues');
      return Array.from(__values.keys());
    },
    xmlHttpRequest: details => __executeXhr(details, true)
  };
  for (let i = 0; i < __UNSUPPORTED_GM_OBJECT_METHODS.length; i += 1) {
    const mName = __UNSUPPORTED_GM_OBJECT_METHODS[i];
    __gmApi[mName] = function() {
      throw __makeApiError('GM.' + mName + ' is not supported in WukongMind');
    };
  }
  const GM = Object.freeze(__gmApi);

  // Unsupported GM_* stubs throwing exact error message.
  const __unsupportedStubs = {};
  for (let i = 0; i < __UNSUPPORTED_NAMES.length; i += 1) {
    const uName = __UNSUPPORTED_NAMES[i];
    __unsupportedStubs[uName] = function() {
      throw __makeApiError(uName + ' is not supported in WukongMind');
    };
  }
  const {
    GM_notification,
    GM_openInTab,
    GM_setClipboard,
    GM_getResourceText,
    GM_getResourceURL,
    GM_download,
    GM_cookie,
    GM_addElement,
    GM_addValueChangeListener,
    GM_removeValueChangeListener,
    GM_getTab,
    GM_saveTab,
    GM_getTabs
  } = __unsupportedStubs;

  if (!__CFG.isPageWorld) {
    try {
      Object.defineProperty(globalThis, 'unsafeWindow', {
        configurable: true,
        get() {
          throw __makeApiError('unsafeWindow is not supported in WukongMind');
        }
      });
    } catch {}
  }

  // Isolated-world error capture wrapping (does NOT intercept page errors or other scripts).
  if (!__CFG.isPageWorld && typeof window !== 'undefined' && !globalThis.__wukongWorldWrapped) {
    globalThis.__wukongWorldWrapped = true;
    const __origSetTimeout = window.setTimeout.bind(window);
    const __origSetInterval = window.setInterval.bind(window);
    const __origRAF = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : null;
    const __origAddEL = EventTarget.prototype.addEventListener;
    const __origRemoveEL = EventTarget.prototype.removeEventListener;
    const __listenerMap = new WeakMap();

    window.setTimeout = function(handler, timeout, ...args) {
      return __origSetTimeout(typeof handler === 'function' ? __wrapCallback(handler) : handler, timeout, ...args);
    };
    window.setInterval = function(handler, timeout, ...args) {
      return __origSetInterval(typeof handler === 'function' ? __wrapCallback(handler) : handler, timeout, ...args);
    };
    if (__origRAF) {
      window.requestAnimationFrame = function(cb) {
        return __origRAF(__wrapCallback(cb));
      };
    }

    EventTarget.prototype.addEventListener = function(type, listener, options) {
      if (listener && (typeof listener === 'function' || typeof listener === 'object')) {
        let wrapped = __listenerMap.get(listener);
        if (!wrapped) {
          wrapped = typeof listener === 'function'
            ? __wrapCallback(listener)
            : {
                handleEvent(ev) {
                  try {
                    return listener.handleEvent(ev);
                  } catch (err) {
                    __reportCaught(err, true);
                    throw err;
                  }
                }
              };
          __listenerMap.set(listener, wrapped);
        }
        return __origAddEL.call(this, type, wrapped, options);
      }
      return __origAddEL.call(this, type, listener, options);
    };

    EventTarget.prototype.removeEventListener = function(type, listener, options) {
      const wrapped = listener && (typeof listener === 'function' || typeof listener === 'object')
        ? __listenerMap.get(listener) || listener
        : listener;
      return __origRemoveEL.call(this, type, wrapped, options);
    };

    function __wrapObserver(name) {
      const Orig = window[name];
      if (typeof Orig !== 'function') return;
      function WrappedObserver(cb, ...rest) {
        if (!new.target) {
          throw new TypeError("Failed to construct '" + name + "': Please use the 'new' operator");
        }
        return new Orig(__wrapCallback(cb), ...rest);
      }
      WrappedObserver.prototype = Orig.prototype;
      Object.setPrototypeOf(WrappedObserver, Orig);
      window[name] = WrappedObserver;
    }
    __wrapObserver('MutationObserver');
    __wrapObserver('IntersectionObserver');
    __wrapObserver('ResizeObserver');

    // Scoped unhandledrejection: ONLY capture promises created in this isolated world.
    __origAddEL.call(window, 'unhandledrejection', ev => {
      if (ev && ev.promise instanceof Promise) {
        __reportCaught(ev.reason, true);
      }
    });

    // Disallow window.close / window.focus inside userscripts.
    try {
      window.close = function() { throw __makeApiError('window.close is not supported in WukongMind'); };
      window.focus = function() { throw __makeApiError('window.focus is not supported in WukongMind'); };
    } catch {}
  }

  function __runUserBody() {
    if (typeof location !== 'undefined' && !__matchesUrl(location.href)) {
      return null;
    }
    if (__CFG.css) {
      __applyAdoptedSheet(__CFG.css);
    }
    __mainLoadDepth += 1;
    let __wk_failed = false;
    let __wk_caughtError = null;
    try {
      (function() {
${requirePrefix}${script.js}
      }).call(typeof window !== 'undefined' ? window : globalThis);
    } catch (err) {
      __wk_failed = true;
      __wk_caughtError = __extractErrorInfo(err);
      __reportCaught(err, false);
    } finally {
      __mainLoadDepth -= 1;
    }
    if (!__wk_failed) {
      __emitLifecycle('load', {});
    }
    return __wk_caughtError;
  }

  globalThis[__STATE_KEY] = {
    invokeMenuCommand(commandId) {
      const fn = __menuCallbacks.get(commandId);
      if (typeof fn !== 'function') return false;
      fn();
      return true;
    },
    reexecuteForSpa() {
      __retireMenuCommands();
      __clearAdoptedSheets();
      __loadId = Math.random().toString(36).slice(2) + '-' + Date.now();
      __docToken = 'doc-' + Math.random().toString(36).slice(2) + '-' + Date.now();
      __runUserBody();
    },
    cleanup() {
      __retireMenuCommands();
      __clearAdoptedSheets();
    }
  };

  const __wk_runError = __runUserBody();
  if (__CFG.isVerificationRun && __wk_runError) {
    return { __wukongVerificationError: __wk_runError };
  }
})();
`;
}
