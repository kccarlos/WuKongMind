// Dual-world WebMCP shim core (MAIN & USER_SCRIPT worlds).
// Pure content layer: imports ONLY from shared/types/webmcp.ts, zero .then() chains,
// cross-IIFE Symbol.for idempotency, tamper-resistant intrinsic capture, and
// non-destructive Chrome 146–159+ native WebMCP coexistence.

import {
  MAX_ARG_BYTES,
  MAX_ARG_DEPTH,
  MAX_DESC_CHARS,
  MAX_RESPONSE_BYTES,
  MAX_SCHEMA_CHARS,
  MAX_TITLE_CHARS,
  MAX_TOOLS_PER_PAGE,
  PULL_TIMEOUT_MS,
  TOOL_NAME_REGEX,
  TOOL_TIMEOUT_MS,
  UNSERIALIZABLE_SCHEMA_SENTINEL,
  WEBMCP_BRIDGE_SYMBOL_KEY,
  type WebMcpBridgeStatus,
  type WebMcpCallResult,
  type WebMcpModelContext,
  type WebMcpNormalizedAnnotations,
  type WebMcpProvideContextOptions,
  type WebMcpPublicToolDescriptor,
  type WebMcpPulledToolEntry,
  type WebMcpPullResult,
  type WebMcpRegisterOptions,
  type WebMcpShimInternalApi,
  type WebMcpToolAnnotations,
  type WebMcpToolDefinition
} from '../shared/types/webmcp';

export const WEBMCP_SHIM_SYMBOL = Symbol.for(WEBMCP_BRIDGE_SYMBOL_KEY);

export interface WebMcpWindowLike {
  document?: object | null;
  navigator?: object | null;
  Document?: { prototype: object };
  Navigator?: { prototype: object };
  chrome?: { runtime?: { id?: string; sendMessage?: unknown } };
  Promise?: PromiseConstructor;
  AbortController?: typeof AbortController;
  TextEncoder?: typeof TextEncoder;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  performance?: { now?: () => number };
  JSON?: typeof JSON;
  Object?: typeof Object;
  Array?: typeof Array;
  Map?: typeof Map;
  WeakSet?: typeof WeakSet;
  Number?: typeof Number;
  String?: typeof String;
  TypeError?: typeof TypeError;
  Error?: typeof Error;
}

export interface InstallWebMcpShimOptions {
  /** Explicit world override; if omitted, auto-detected via chrome.runtime.sendMessage presence. */
  readonly isIsolatedWorld?: boolean;
  /** Optional default owner ID for USER_SCRIPT per-script worlds. */
  readonly defaultOwner?: string | null;
  /** Optional secret token required by api.bind(ownerId, token). */
  readonly bindToken?: string;
  /** Defaults to false (non-configurable tamper-proof descriptors). Tests may pass true for teardown. */
  readonly configurableForTest?: boolean;
}

export interface WebMcpShimHandle {
  readonly api: WebMcpShimInternalApi;
  readonly alreadyInstalled: boolean;
}

interface StoredToolRecord {
  readonly owner: string | null;
  readonly name: string;
  readonly title: string | null;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly schemaJSON: string | null;
  readonly outputSchema: unknown;
  readonly outputSchemaJSON: string | null;
  readonly annotations: WebMcpNormalizedAnnotations | null;
  readonly execute: WebMcpToolDefinition['execute'];
}

interface NativeModelContextLike {
  getTools?: () => unknown;
  listTools?: () => unknown;
  callTool?: (name: string, input?: Record<string, unknown>, options?: { signal?: AbortSignal }) => unknown;
}

interface CapturedShimIntrinsics {
  readonly defineProperty: typeof Object.defineProperty;
  readonly getOwnPropertyDescriptor: typeof Object.getOwnPropertyDescriptor;
  readonly getOwnPropertyNames: typeof Object.getOwnPropertyNames;
  readonly getPrototypeOf: typeof Object.getPrototypeOf;
  readonly create: typeof Object.create;
  readonly objectProto: object;
  readonly hasOwn: (target: object, prop: PropertyKey) => boolean;
  readonly isArray: typeof Array.isArray;
  readonly arrayPush: <T>(arr: T[], item: T) => number;
  readonly WeakSetCtor: typeof WeakSet;
  readonly weakSetHas: (set: WeakSet<object>, val: object) => boolean;
  readonly weakSetAdd: (set: WeakSet<object>, val: object) => WeakSet<object>;
  readonly weakSetDelete: (set: WeakSet<object>, val: object) => boolean;
  readonly numberIsFinite: (value: unknown) => boolean;
  readonly toStringSafe: (value: unknown) => string;
  readonly makeDataDesc: (value: unknown, enumerable: boolean, writable: boolean, configurable: boolean) => PropertyDescriptor;
  readonly makeGetterDesc: (getter: () => unknown, enumerable: boolean, configurable: boolean) => PropertyDescriptor;
}

const INSTALLED_SHIMS = new WeakMap<object, WebMcpShimHandle>();

function isForbiddenArgKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function normalizeAnnotations(
  raw: WebMcpToolAnnotations | null | undefined,
  hasOwn: (target: object, prop: PropertyKey) => boolean
): WebMcpNormalizedAnnotations | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return {
    readOnlyHint: hasOwn(raw, 'readOnlyHint') ? Boolean(raw.readOnlyHint) : false,
    untrustedContentHint: hasOwn(raw, 'untrustedContentHint') ? Boolean(raw.untrustedContentHint) : false,
    consequentialHint: hasOwn(raw, 'consequentialHint') ? Boolean(raw.consequentialHint) : false
  };
}

function sanitizeTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length <= MAX_TITLE_CHARS ? trimmed : trimmed.slice(0, MAX_TITLE_CHARS);
}

function sanitizeDescription(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.length <= MAX_DESC_CHARS ? raw : raw.slice(0, MAX_DESC_CHARS);
}

function safeSerializeSchema(raw: unknown, stringify: typeof JSON.stringify): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  try {
    const serialized = stringify(raw);
    if (typeof serialized !== 'string') {
      return null;
    }
    return serialized;
  } catch {
    return UNSERIALIZABLE_SCHEMA_SENTINEL;
  }
}

function clipPulledSchema(schemaJSON: string | null): string | null {
  if (schemaJSON === null || schemaJSON === UNSERIALIZABLE_SCHEMA_SENTINEL) {
    return null;
  }
  if (schemaJSON.length > MAX_SCHEMA_CHARS) {
    return null;
  }
  return schemaJSON;
}

function hasNonConfigurableModelContext(
  target: object | null | undefined,
  getOwnPropertyDescriptor: typeof Object.getOwnPropertyDescriptor
): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }
  try {
    const desc = getOwnPropertyDescriptor(target, 'modelContext');
    return Boolean(desc && desc.configurable === false);
  } catch {
    return false;
  }
}

function detectNativeModelContext(
  win: WebMcpWindowLike,
  getOwnPropertyDescriptor: typeof Object.getOwnPropertyDescriptor
): { detected: boolean; context: NativeModelContextLike | null } {
  try {
    const doc = win.document as { modelContext?: unknown } | null | undefined;
    if (doc && typeof doc === 'object' && 'modelContext' in doc && doc.modelContext != null && typeof doc.modelContext === 'object') {
      return { detected: true, context: doc.modelContext as NativeModelContextLike };
    }
  } catch {
    return { detected: true, context: null };
  }

  try {
    const nav = win.navigator as { modelContext?: unknown } | null | undefined;
    if (nav && typeof nav === 'object' && 'modelContext' in nav && nav.modelContext != null && typeof nav.modelContext === 'object') {
      return { detected: true, context: nav.modelContext as NativeModelContextLike };
    }
  } catch {
    return { detected: true, context: null };
  }

  if (
    hasNonConfigurableModelContext(win.Document?.prototype, getOwnPropertyDescriptor)
    || hasNonConfigurableModelContext(win.Navigator?.prototype, getOwnPropertyDescriptor)
    || hasNonConfigurableModelContext(win.document, getOwnPropertyDescriptor)
    || hasNonConfigurableModelContext(win.navigator, getOwnPropertyDescriptor)
  ) {
    return { detected: true, context: null };
  }

  return { detected: false, context: null };
}

function safeDefineGetter(
  target: object | null | undefined,
  prop: string | symbol,
  getter: () => unknown,
  enumerable: boolean,
  configurable: boolean,
  intrinsics: Pick<CapturedShimIntrinsics, 'defineProperty' | 'getOwnPropertyDescriptor' | 'makeGetterDesc'>
): boolean {
  if (!target || typeof target !== 'object') {
    return false;
  }
  try {
    const existing = intrinsics.getOwnPropertyDescriptor(target, prop);
    if (existing && !existing.configurable) {
      return false;
    }
    intrinsics.defineProperty(target, prop, intrinsics.makeGetterDesc(getter, enumerable, configurable));
    return true;
  } catch {
    return false;
  }
}

function validateToolObject(tool: unknown, TypeErrorCtor: typeof TypeError): asserts tool is WebMcpToolDefinition {
  if (
    !tool
    || typeof tool !== 'object'
    || typeof (tool as { name?: unknown }).name !== 'string'
    || (tool as { name: string }).name.length === 0
    || typeof (tool as { execute?: unknown }).execute !== 'function'
  ) {
    throw new TypeErrorCtor('Invalid WebMCP tool');
  }
}

function extractThrownCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return undefined;
}

function formatThrownMessage(error: unknown, toStringSafe: (value: unknown) => string): string {
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  try {
    return toStringSafe(error);
  } catch {
    return 'Unknown error';
  }
}

function sanitizeCallArgValue(
  value: unknown,
  path: string,
  visited: WeakSet<object>,
  intrinsics: CapturedShimIntrinsics
): { ok: true; depth: number; value: unknown } | { ok: false; error: string } {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, depth: 0, value };
  }
  if (typeof value === 'number') {
    return intrinsics.numberIsFinite(value) ? { ok: true, depth: 0, value } : { ok: false, error: `Non-finite number at '${path}'.` };
  }
  if (typeof value !== 'object') {
    return { ok: false, error: `Unsupported argument type '${typeof value}' at '${path}'.` };
  }
  if (intrinsics.weakSetHas(visited, value)) {
    return { ok: false, error: `Circular reference at '${path}'.` };
  }
  intrinsics.weakSetAdd(visited, value);
  try {
    if (intrinsics.isArray(value)) {
      let maxChild = 0;
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const res = sanitizeCallArgValue(value[i], `${path}[${i}]`, visited, intrinsics);
        if (!res.ok) {
          return res;
        }
        if (res.depth > maxChild) {
          maxChild = res.depth;
        }
        intrinsics.arrayPush(out, res.value);
      }
      const depth = 1 + maxChild;
      if (depth > MAX_ARG_DEPTH) {
        return { ok: false, error: `Arguments exceed maximum nesting depth of ${MAX_ARG_DEPTH}.` };
      }
      return { ok: true, depth, value: out };
    }
    const proto = intrinsics.getPrototypeOf(value);
    if (proto !== intrinsics.objectProto && proto !== null) {
      return { ok: false, error: `Value at '${path}' must be a plain JSON object.` };
    }
    let maxChild = 0;
    const out: Record<string, unknown> = {};
    const propNames = intrinsics.getOwnPropertyNames(value);
    for (let i = 0; i < propNames.length; i += 1) {
      const key = propNames[i];
      if (key === undefined) {
        continue;
      }
      if (isForbiddenArgKey(key)) {
        return { ok: false, error: `Forbidden argument property '${key}'.` };
      }
      const desc = intrinsics.getOwnPropertyDescriptor(value, key);
      if (!desc?.enumerable) {
        continue;
      }
      const child = (value as Record<string, unknown>)[key];
      if (child === undefined) {
        continue;
      }
      const res = sanitizeCallArgValue(child, `${path}.${key}`, visited, intrinsics);
      if (!res.ok) {
        return res;
      }
      if (res.depth > maxChild) {
        maxChild = res.depth;
      }
      intrinsics.defineProperty(out, key, intrinsics.makeDataDesc(res.value, true, true, true));
    }
    const depth = 1 + maxChild;
    if (depth > MAX_ARG_DEPTH) {
      return { ok: false, error: `Arguments exceed maximum nesting depth of ${MAX_ARG_DEPTH}.` };
    }
    return { ok: true, depth, value: out };
  } finally {
    intrinsics.weakSetDelete(visited, value);
  }
}

/**
 * Installs the dual-world WebMCP shim onto `win` (idempotent across separate IIFE closures).
 * Never clobbers native Chrome 146–159+ `document.modelContext` / `navigator.modelContext`.
 * Never leaks any enumerable global onto `window`.
 */
export function installWebMcpShim(win: WebMcpWindowLike, options: InstallWebMcpShimOptions = {}): WebMcpShimHandle {
  const existingHandle = INSTALLED_SHIMS.get(win as object);
  if (existingHandle) {
    return { api: existingHandle.api, alreadyInstalled: true };
  }

  const hostObj = win as Record<PropertyKey, unknown>;
  if (WEBMCP_SHIM_SYMBOL in hostObj && hostObj[WEBMCP_SHIM_SYMBOL]) {
    const existingApi = hostObj[WEBMCP_SHIM_SYMBOL] as WebMcpShimInternalApi;
    const handle: WebMcpShimHandle = { api: existingApi, alreadyInstalled: true };
    INSTALLED_SHIMS.set(win as object, handle);
    return handle;
  }

  // Capture tamper-resistant intrinsics once at install time before page code runs.
  const _Promise = win.Promise ?? Promise;
  const _promiseResolve = _Promise.resolve.bind(_Promise);
  const _promiseReject = _Promise.reject.bind(_Promise);
  const _promiseRace = _Promise.race.bind(_Promise);
  const _setTimeout = (win.setTimeout ?? setTimeout).bind(win.setTimeout ? win : globalThis);
  const _clearTimeout = (win.clearTimeout ?? clearTimeout).bind(win.clearTimeout ? win : globalThis);
  const _AbortController = win.AbortController ?? AbortController;
  const _TextEncoder = win.TextEncoder ?? TextEncoder;
  const _encoder = new _TextEncoder();
  const _encode = _TextEncoder.prototype.encode.bind(_encoder);
  const _JSON = win.JSON ?? JSON;
  const _stringify = _JSON.stringify.bind(_JSON);
  const _parse = _JSON.parse.bind(_JSON);
  const _Object = win.Object ?? Object;
  const _defineProperty = _Object.defineProperty.bind(_Object);
  const _getOwnPropertyDescriptor = _Object.getOwnPropertyDescriptor.bind(_Object);
  const _getOwnPropertyNames = _Object.getOwnPropertyNames.bind(_Object);
  const _getPrototypeOf = _Object.getPrototypeOf.bind(_Object);
  const _create = _Object.create.bind(_Object);
  const _objectProto = _Object.prototype;
  const _hasOwnProp = Function.prototype.call.bind(_objectProto.hasOwnProperty) as (target: object, prop: PropertyKey) => boolean;
  const _hasOwn: (target: object, prop: PropertyKey) => boolean =
    typeof _Object.hasOwn === 'function' ? _Object.hasOwn.bind(_Object) : _hasOwnProp;
  const _Array = win.Array ?? Array;
  const _isArray = _Array.isArray.bind(_Array);
  const _arrayPush = Function.prototype.call.bind(_Array.prototype.push) as <T>(arr: T[], item: T) => number;
  const _Map = win.Map ?? Map;
  const _WeakSet = win.WeakSet ?? WeakSet;
  const _weakSetHas = Function.prototype.call.bind(_WeakSet.prototype.has) as (set: WeakSet<object>, val: object) => boolean;
  const _weakSetAdd = Function.prototype.call.bind(_WeakSet.prototype.add) as (set: WeakSet<object>, val: object) => WeakSet<object>;
  const _weakSetDelete = Function.prototype.call.bind(_WeakSet.prototype.delete) as (set: WeakSet<object>, val: object) => boolean;
  const _NumberIsFinite = (win.Number ?? Number).isFinite.bind(win.Number ?? Number);
  const _String = win.String ?? String;
  const _TypeError = win.TypeError ?? TypeError;
  const _Error = win.Error ?? Error;
  const _toolNameTest = TOOL_NAME_REGEX.test.bind(TOOL_NAME_REGEX);
  const isValidToolNameSafe = (name: string): boolean => typeof name === 'string' && !isForbiddenArgKey(name) && _toolNameTest(name);
  const perfNow = typeof win.performance?.now === 'function' ? win.performance.now.bind(win.performance) : () => Date.now();

  const makeDataDesc = (value: unknown, enumerable: boolean, writable: boolean, configurableFlag: boolean): PropertyDescriptor => {
    const desc = _create(null) as PropertyDescriptor;
    desc.value = value;
    desc.enumerable = enumerable;
    desc.writable = writable;
    desc.configurable = configurableFlag;
    return desc;
  };

  const makeGetterDesc = (getter: () => unknown, enumerable: boolean, configurableFlag: boolean): PropertyDescriptor => {
    const desc = _create(null) as PropertyDescriptor;
    desc.get = getter;
    desc.enumerable = enumerable;
    desc.configurable = configurableFlag;
    return desc;
  };

  const intrinsics: CapturedShimIntrinsics = {
    defineProperty: _defineProperty,
    getOwnPropertyDescriptor: _getOwnPropertyDescriptor,
    getOwnPropertyNames: _getOwnPropertyNames,
    getPrototypeOf: _getPrototypeOf,
    create: _create,
    objectProto: _objectProto,
    hasOwn: _hasOwn,
    isArray: _isArray,
    arrayPush: _arrayPush,
    WeakSetCtor: _WeakSet,
    weakSetHas: _weakSetHas,
    weakSetAdd: _weakSetAdd,
    weakSetDelete: _weakSetDelete,
    numberIsFinite: _NumberIsFinite,
    toStringSafe: _String,
    makeDataDesc,
    makeGetterDesc
  };

  const startedAt = perfNow();

  const detectedIsolated = Boolean(
    typeof win.chrome === 'object'
      && win.chrome !== null
      && typeof win.chrome.runtime === 'object'
      && win.chrome.runtime !== null
      && typeof win.chrome.runtime.sendMessage === 'function'
  );
  const isIsolatedWorld = options.isIsolatedWorld ?? detectedIsolated;
  const configurable = Boolean(options.configurableForTest);
  const defaultOwner = typeof options.defaultOwner === 'string' && options.defaultOwner.length > 0 ? options.defaultOwner : null;
  const requiredBindToken = typeof options.bindToken === 'string' ? options.bindToken : undefined;

  // Detect native Chrome 146–159+ WebMCP BEFORE touching any prototype or instance property.
  const nativeCheck = detectNativeModelContext(win, _getOwnPropertyDescriptor);
  const nativePresent = nativeCheck.detected;
  const nativeCtx = nativeCheck.context;

  // Private closure state (bound Map methods + captured size getter resist prototype tampering on Map.prototype).
  const entries = new _Map<string, StoredToolRecord>();
  const mapGet = _Map.prototype.get.bind(entries);
  const mapSet = _Map.prototype.set.bind(entries);
  const mapDelete = _Map.prototype.delete.bind(entries);
  const mapClear = _Map.prototype.clear.bind(entries);
  const mapForEach = _Map.prototype.forEach.bind(entries);
  const mapSizeDesc = _getOwnPropertyDescriptor(_Map.prototype, 'size');
  const mapSizeGet = mapSizeDesc && typeof mapSizeDesc.get === 'function' ? (mapSizeDesc.get.bind(entries) as () => number) : null;
  let trackedEntryCount = 0;

  const getEntryCount = (): number => (mapSizeGet ? mapSizeGet() : trackedEntryCount);

  const setEntry = (key: string, rec: StoredToolRecord): void => {
    const existed = mapGet(key) !== undefined;
    mapSet(key, rec);
    if (!existed) {
      trackedEntryCount += 1;
    }
  };

  const deleteEntry = (key: string): boolean => {
    const removed = mapDelete(key);
    if (removed && trackedEntryCount > 0) {
      trackedEntryCount -= 1;
    }
    return removed;
  };

  const clearAllEntries = (): number => {
    const count = getEntryCount();
    mapClear();
    trackedEntryCount = 0;
    return count;
  };

  let enabled = true;
  let droppedCount = 0;

  const entryKey = (owner: string | null, name: string): string => `${owner ?? ''}\0${name}`;

  const clearEntriesForOwner = (owner: string | null): number => {
    const keysToDelete: string[] = [];
    mapForEach((rec, key) => {
      if ((rec.owner ?? null) === (owner ?? null)) {
        _arrayPush(keysToDelete, key);
      }
    });
    for (let i = 0; i < keysToDelete.length; i += 1) {
      const key = keysToDelete[i];
      if (key !== undefined) {
        deleteEntry(key);
      }
    }
    return keysToDelete.length;
  };

  const registerRecord = (owner: string | null, tool: WebMcpToolDefinition, registerOptions?: WebMcpRegisterOptions): void => {
    if (!enabled) {
      return;
    }
    const signal =
      registerOptions && typeof registerOptions === 'object' && _hasOwn(registerOptions, 'signal') ? registerOptions.signal : undefined;
    if (signal?.aborted) {
      return;
    }
    if (!isValidToolNameSafe(tool.name)) {
      droppedCount += 1;
      return;
    }

    const key = entryKey(owner, tool.name);
    const alreadyExists = mapGet(key) !== undefined;
    if (!alreadyExists && getEntryCount() >= MAX_TOOLS_PER_PAGE) {
      droppedCount += 1;
      return;
    }

    const rawTitle = _hasOwn(tool, 'title') ? tool.title : undefined;
    const rawDescription = _hasOwn(tool, 'description') ? tool.description : undefined;
    const rawInputSchema = _hasOwn(tool, 'inputSchema') ? tool.inputSchema : null;
    const rawOutputSchema = _hasOwn(tool, 'outputSchema') ? tool.outputSchema : null;
    const rawAnnotations = _hasOwn(tool, 'annotations') ? tool.annotations : null;

    const schemaJSON = safeSerializeSchema(rawInputSchema, _stringify);
    const outputSchemaJSON = safeSerializeSchema(rawOutputSchema, _stringify);
    const rec: StoredToolRecord = {
      owner,
      name: tool.name,
      title: sanitizeTitle(rawTitle),
      description: sanitizeDescription(rawDescription),
      inputSchema: rawInputSchema ?? null,
      schemaJSON,
      outputSchema: rawOutputSchema ?? null,
      outputSchemaJSON,
      annotations: normalizeAnnotations(rawAnnotations, _hasOwn),
      execute: tool.execute
    };
    setEntry(key, rec);

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener(
        'abort',
        () => {
          // Identity-guarded delete so a stale signal never clobbers a replacement registration.
          if (mapGet(key) === rec) {
            deleteEntry(key);
          }
        },
        { once: true }
      );
    }
  };

  const getPublicDescriptorsForOwner = (owner: string | null): WebMcpPublicToolDescriptor[] => {
    if (!enabled) {
      return [];
    }
    const out: WebMcpPublicToolDescriptor[] = [];
    mapForEach(rec => {
      if ((rec.owner ?? null) === (owner ?? null)) {
        _arrayPush(out, {
          name: rec.name,
          title: rec.title,
          description: rec.description,
          inputSchema: rec.inputSchema,
          outputSchema: rec.outputSchema,
          annotations: rec.annotations ? { ...rec.annotations } : null
        });
      }
    });
    return out;
  };

  const makeContext = (owner: string | null): WebMcpModelContext => {
    const getTools = (): Promise<WebMcpPublicToolDescriptor[]> => _promiseResolve(getPublicDescriptorsForOwner(owner));

    const ctx: WebMcpModelContext = {
      registerTool(tool: WebMcpToolDefinition, registerOptions?: WebMcpRegisterOptions): Promise<void> {
        try {
          validateToolObject(tool, _TypeError);
          registerRecord(owner, tool, registerOptions);
          return _promiseResolve(undefined);
        } catch (err: unknown) {
          return _promiseReject(err);
        }
      },

      unregisterTool(name: string): Promise<void> {
        if (typeof name === 'string' && name.length > 0) {
          const key = entryKey(owner, name);
          const rec = mapGet(key);
          if (rec && (rec.owner ?? null) === (owner ?? null)) {
            deleteEntry(key);
          }
        }
        return _promiseResolve(undefined);
      },

      provideContext(provideOptions?: WebMcpProvideContextOptions): Promise<void> {
        try {
          const tools =
            provideOptions && typeof provideOptions === 'object' && _hasOwn(provideOptions, 'tools') && provideOptions.tools !== undefined
              ? provideOptions.tools
              : [];
          if (!_isArray(tools)) {
            throw new _TypeError('Invalid WebMCP provideContext tools list');
          }
          for (let i = 0; i < tools.length; i += 1) {
            validateToolObject(tools[i], _TypeError);
          }
          clearEntriesForOwner(owner);
          for (let i = 0; i < tools.length; i += 1) {
            const tool = tools[i];
            if (tool) {
              registerRecord(owner, tool);
            }
          }
          return _promiseResolve(undefined);
        } catch (err: unknown) {
          return _promiseReject(err);
        }
      },

      clearContext(): Promise<void> {
        clearEntriesForOwner(owner);
        return _promiseResolve(undefined);
      },

      getTools,
      listTools: getTools,

      async callTool(name: string, input?: Record<string, unknown>, callOptions?: WebMcpRegisterOptions): Promise<unknown> {
        if (!enabled) {
          throw new _Error('WebMCP modelContext is disabled.');
        }
        if (typeof name !== 'string' || !isValidToolNameSafe(name)) {
          throw new _TypeError('Invalid WebMCP tool name.');
        }
        const rec = mapGet(entryKey(owner, name));
        if (!rec) {
          throw new _Error(`WebMCP tool '${name}' is not registered.`);
        }
        const ac = new _AbortController();
        const externalSignal =
          callOptions && typeof callOptions === 'object' && _hasOwn(callOptions, 'signal') ? callOptions.signal : undefined;
        if (externalSignal?.aborted) {
          ac.abort();
        } else if (externalSignal && typeof externalSignal.addEventListener === 'function') {
          externalSignal.addEventListener('abort', () => ac.abort(), { once: true });
        }
        const safeInput = input && typeof input === 'object' && !_isArray(input) ? input : {};
        return await rec.execute(safeInput, { signal: ac.signal });
      }
    };

    return ctx;
  };

  const rootCtx = makeContext(defaultOwner);

  if (!nativePresent) {
    const docProtoOk = safeDefineGetter(win.Document?.prototype, 'modelContext', () => rootCtx, true, configurable, intrinsics);
    if (!docProtoOk) {
      safeDefineGetter(win.document, 'modelContext', () => rootCtx, true, configurable, intrinsics);
    }

    const navProtoOk = safeDefineGetter(win.Navigator?.prototype, 'modelContext', () => rootCtx, true, configurable, intrinsics);
    if (!navProtoOk) {
      safeDefineGetter(win.navigator, 'modelContext', () => rootCtx, true, configurable, intrinsics);
    }
  }

  if (isIsolatedWorld) {
    // Always define non-enumerable globalThis.modelContext in USER_SCRIPT worlds so learned readers
    // calling bare `modelContext.registerTool(...)` work cleanly even when Chrome 146+ exposes a native
    // `navigator.modelContext` in USER_SCRIPT worlds, without leaking onto Object.keys(window).
    safeDefineGetter(win as object, 'modelContext', () => rootCtx, false, configurable, intrinsics);
  }

  const initUs = Math.max(0, Math.round((perfNow() - startedAt) * 1_000));

  const pullNativeTools = async (): Promise<{ tools: WebMcpPulledToolEntry[]; nativeDropped: number }> => {
    if (!nativeCtx) {
      return { tools: [], nativeDropped: 0 };
    }
    const getter =
      typeof nativeCtx.getTools === 'function'
        ? nativeCtx.getTools.bind(nativeCtx)
        : typeof nativeCtx.listTools === 'function'
          ? nativeCtx.listTools.bind(nativeCtx)
          : null;
    if (!getter) {
      return { tools: [], nativeDropped: 0 };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const pullTimeoutToken = _create(null) as object;
    try {
      const timeoutPromise = new _Promise<never>((_, reject) => {
        timer = _setTimeout(() => reject(pullTimeoutToken), PULL_TIMEOUT_MS);
      });
      const rawTools = await _promiseRace([(async () => await getter())(), timeoutPromise]);
      if (!_isArray(rawTools)) {
        return { tools: [], nativeDropped: 0 };
      }
      const tools: WebMcpPulledToolEntry[] = [];
      let nativeDropped = 0;
      for (let i = 0; i < rawTools.length; i += 1) {
        const item = rawTools[i];
        if (!item || typeof item !== 'object') {
          nativeDropped += 1;
          continue;
        }
        const candidate = item as Record<string, unknown>;
        const name = typeof candidate.name === 'string' ? candidate.name : '';
        if (!isValidToolNameSafe(name)) {
          nativeDropped += 1;
          continue;
        }
        if (tools.length >= MAX_TOOLS_PER_PAGE) {
          nativeDropped += 1;
          continue;
        }
        const rawSchemaJSON = safeSerializeSchema(_hasOwn(candidate, 'inputSchema') ? candidate.inputSchema : null, _stringify);
        const rawOutSchemaJSON = safeSerializeSchema(_hasOwn(candidate, 'outputSchema') ? candidate.outputSchema : null, _stringify);
        const rawAnn = _hasOwn(candidate, 'annotations') ? (candidate.annotations as WebMcpToolAnnotations | null | undefined) : null;
        _arrayPush(tools, {
          owner: null,
          name,
          title: sanitizeTitle(_hasOwn(candidate, 'title') ? candidate.title : null),
          description: sanitizeDescription(_hasOwn(candidate, 'description') ? candidate.description : ''),
          schemaJSON: clipPulledSchema(rawSchemaJSON),
          outputSchemaJSON: clipPulledSchema(rawOutSchemaJSON),
          annotations: normalizeAnnotations(rawAnn, _hasOwn)
        });
      }
      return { tools, nativeDropped };
    } catch {
      return { tools: [], nativeDropped: 0 };
    } finally {
      if (timer !== null) {
        _clearTimeout(timer);
      }
    }
  };

  const executeWithBounds = async (
    runner: (signal: AbortSignal) => Promise<unknown>,
    timeoutMs: number,
    maxBytes: number
  ): Promise<WebMcpCallResult> => {
    const safeTimeoutMs = _NumberIsFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : TOOL_TIMEOUT_MS;
    const safeMaxBytes = _NumberIsFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : MAX_RESPONSE_BYTES;
    const callStart = perfNow();
    const ac = new _AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutToken = _create(null) as object;

    const timeoutPromise = new _Promise<never>((_, reject) => {
      timer = _setTimeout(() => {
        ac.abort();
        reject(timeoutToken);
      }, safeTimeoutMs);
    });

    try {
      const val = await _promiseRace([runner(ac.signal), timeoutPromise]);
      const serialized = _stringify(val === undefined ? null : val);
      const json = typeof serialized === 'string' ? serialized : 'null';
      const bytes = _encode(json).byteLength;
      const durationMs = Math.max(0, Math.round(perfNow() - callStart));
      if (bytes > safeMaxBytes) {
        return {
          ok: false,
          code: 'response_too_large',
          error: `Tool response (${bytes} bytes) exceeded the ${safeMaxBytes} byte limit.`,
          bytes,
          durationMs
        };
      }
      return { ok: true, json, bytes, durationMs };
    } catch (err: unknown) {
      const durationMs = Math.max(0, Math.round(perfNow() - callStart));
      if (err === timeoutToken) {
        return {
          ok: false,
          code: 'timeout',
          error: `Tool timed out after ${safeTimeoutMs} ms.`,
          durationMs
        };
      }
      const thrownCode = extractThrownCode(err);
      return {
        ok: false,
        code: 'threw',
        error: formatThrownMessage(err, _String),
        ...(thrownCode ? { thrownCode } : {}),
        durationMs
      };
    } finally {
      if (timer !== null) {
        _clearTimeout(timer);
      }
    }
  };

  const api: WebMcpShimInternalApi = {
    get nativePresent(): boolean {
      return nativePresent;
    },
    get nativeModelContextDetected(): boolean {
      return nativePresent;
    },
    get initUs(): number {
      return initUs;
    },
    get isIsolatedWorld(): boolean {
      return isIsolatedWorld;
    },

    async pull(): Promise<WebMcpPullResult> {
      if (!enabled) {
        return {
          nativePresent,
          nativeModelContextDetected: nativePresent,
          enabled: false,
          initUs,
          droppedCount,
          tools: []
        };
      }

      if (nativePresent && !isIsolatedWorld) {
        const nativeRes = await pullNativeTools();
        return {
          nativePresent: true,
          nativeModelContextDetected: true,
          enabled: true,
          initUs,
          droppedCount: droppedCount + nativeRes.nativeDropped,
          tools: nativeRes.tools
        };
      }

      const tools: WebMcpPulledToolEntry[] = [];
      let localDropped = droppedCount;
      mapForEach(rec => {
        if (!isValidToolNameSafe(rec.name)) {
          localDropped += 1;
          return;
        }
        if (tools.length >= MAX_TOOLS_PER_PAGE) {
          localDropped += 1;
          return;
        }
        _arrayPush(tools, {
          owner: rec.owner,
          name: rec.name,
          title: rec.title,
          description: rec.description,
          schemaJSON: clipPulledSchema(rec.schemaJSON),
          outputSchemaJSON: clipPulledSchema(rec.outputSchemaJSON),
          annotations: rec.annotations ? { ...rec.annotations } : null
        });
      });

      return {
        nativePresent,
        nativeModelContextDetected: nativePresent,
        enabled: true,
        initUs,
        droppedCount: localDropped,
        tools
      };
    },

    async call(
      owner: string | null,
      name: string,
      argsJSON: string,
      timeoutMs = TOOL_TIMEOUT_MS,
      maxBytes = MAX_RESPONSE_BYTES
    ): Promise<WebMcpCallResult> {
      if (!enabled) {
        return { ok: false, code: 'disabled', error: 'Page tools are disabled.' };
      }
      if (typeof name !== 'string' || !isValidToolNameSafe(name)) {
        return { ok: false, code: 'invalid_name', error: `Invalid page tool name '${_String(name)}'.` };
      }

      let rawArgs: unknown;
      try {
        const trimmed = typeof argsJSON === 'string' ? argsJSON.trim() : '';
        rawArgs = trimmed.length > 0 ? _parse(trimmed) : {};
      } catch (err: unknown) {
        return { ok: false, code: 'invalid_args', error: `Invalid tool arguments JSON: ${formatThrownMessage(err, _String)}` };
      }

      if (!rawArgs || typeof rawArgs !== 'object' || _isArray(rawArgs)) {
        return { ok: false, code: 'invalid_args', error: 'Tool arguments must be a JSON object.' };
      }

      const checked = sanitizeCallArgValue(rawArgs, 'arguments', new _WeakSet<object>(), intrinsics);
      if (!checked.ok || !checked.value || typeof checked.value !== 'object' || _isArray(checked.value)) {
        return { ok: false, code: 'invalid_args', error: checked.ok ? 'Tool arguments must be a JSON object.' : checked.error };
      }
      const normalizedArgsJson = _stringify(checked.value);
      const argBytes = _encode(normalizedArgsJson).byteLength;
      if (argBytes > MAX_ARG_BYTES) {
        return {
          ok: false,
          code: 'invalid_args',
          error: `Arguments exceed maximum size of ${MAX_ARG_BYTES} bytes (${argBytes} bytes).`
        };
      }
      const validatedArgsValue = checked.value as Record<string, unknown>;

      if (nativePresent && !isIsolatedWorld) {
        const nativeCallTool = nativeCtx?.callTool;
        if (typeof nativeCallTool === 'function' && (owner === null || owner === '')) {
          return await executeWithBounds(
            async signal => await nativeCallTool.call(nativeCtx, name, validatedArgsValue, { signal }),
            timeoutMs,
            maxBytes
          );
        }
        return {
          ok: false,
          code: 'native_unsupported',
          error: 'Native browser WebMCP tools cannot be invoked through the extension shim.'
        };
      }

      const normalizedOwner = typeof owner === 'string' && owner.length > 0 ? owner : null;
      const rec = mapGet(entryKey(normalizedOwner, name)) ?? (normalizedOwner === null ? mapGet(entryKey(defaultOwner, name)) : undefined);
      if (!rec) {
        return { ok: false, code: 'not_found', error: `No page tool named '${name}' is registered.` };
      }

      return await executeWithBounds(async signal => await rec.execute(validatedArgsValue, { signal }), timeoutMs, maxBytes);
    },

    clearOwner(owner: string | null): number {
      return clearEntriesForOwner(typeof owner === 'string' && owner.length > 0 ? owner : null);
    },

    clearAll(): number {
      const count = clearAllEntries();
      droppedCount = 0;
      return count;
    },

    enable(): void {
      enabled = true;
    },

    disable(): void {
      enabled = false;
      clearAllEntries();
      droppedCount = 0;
    },

    bind(ownerId: string, token?: string): WebMcpModelContext | null {
      if (!enabled) {
        return null;
      }
      if (requiredBindToken !== undefined && token !== requiredBindToken) {
        return null;
      }
      if (typeof ownerId !== 'string' || ownerId.trim().length === 0) {
        return null;
      }
      return makeContext(ownerId);
    },

    status(): WebMcpBridgeStatus {
      return {
        nativePresent,
        nativeModelContextDetected: nativePresent,
        enabled,
        isIsolatedWorld,
        toolCount: getEntryCount(),
        droppedCount,
        initUs
      };
    }
  };

  try {
    _defineProperty(win as object, WEBMCP_SHIM_SYMBOL, makeDataDesc(api, false, false, configurable));
  } catch {
    // Ignore if target global object is non-extensible.
  }

  const handle: WebMcpShimHandle = { api, alreadyInstalled: false };
  INSTALLED_SHIMS.set(win as object, handle);
  return handle;
}
