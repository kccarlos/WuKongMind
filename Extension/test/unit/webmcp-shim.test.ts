// @vitest-environment happy-dom

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { installWebMcpShim, WEBMCP_SHIM_SYMBOL, type WebMcpWindowLike } from '../../src/content/webmcp-shim-core';
import {
  isValidScriptId,
  isValidToolName,
  MAX_DESC_CHARS,
  MAX_SCHEMA_CHARS,
  MAX_TITLE_CHARS,
  MAX_TOOLS_PER_PAGE,
  PageToolSchema,
  parsePrefixedToolName,
  WEBMCP_BRIDGE_SYMBOL_KEY,
  type WebMcpModelContext,
  type WebMcpShimInternalApi
} from '../../src/shared/types/webmcp';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const EXTENSION_ROOT = resolve(TEST_DIR, '../..');

interface TestWindowFixture {
  win: WebMcpWindowLike & Record<PropertyKey, unknown>;
  doc: Record<string, unknown>;
  nav: Record<string, unknown>;
  DocCtor: new () => Record<string, unknown>;
  NavCtor: new () => Record<string, unknown>;
}

function createWindowFixture(options: { isolated?: boolean } = {}): TestWindowFixture {
  class MockDocument {}
  class MockNavigator {}
  const doc = new MockDocument() as unknown as Record<string, unknown>;
  const nav = new MockNavigator() as unknown as Record<string, unknown>;

  const win: WebMcpWindowLike & Record<PropertyKey, unknown> = {
    document: doc,
    navigator: nav,
    Document: MockDocument as unknown as { prototype: object },
    Navigator: MockNavigator as unknown as { prototype: object },
    Promise,
    AbortController,
    TextEncoder,
    setTimeout,
    clearTimeout,
    performance,
    JSON,
    Object,
    Map,
    TypeError,
    Error,
    ...(options.isolated ? { chrome: { runtime: { id: 'ext-id', sendMessage: () => Promise.resolve() } } } : {})
  };

  return {
    win,
    doc,
    nav,
    DocCtor: MockDocument as unknown as new () => Record<string, unknown>,
    NavCtor: MockNavigator as unknown as new () => Record<string, unknown>
  };
}

describe('Dual-world WebMCP shim (webmcp-shim-core)', () => {
  it('installs document.modelContext === navigator.modelContext with full API and zero window global leaks in MAIN world', async () => {
    const { win, doc, nav } = createWindowFixture({ isolated: false });
    const keysBefore = Object.keys(win).toSorted();

    const handle = installWebMcpShim(win);
    expect(handle.alreadyInstalled).toBe(false);
    expect(handle.api.nativePresent).toBe(false);
    expect(handle.api.nativeModelContextDetected).toBe(false);
    expect(handle.api.isIsolatedWorld).toBe(false);
    expect(Object.keys(win).toSorted()).toEqual(keysBefore);
    expect('modelContext' in win).toBe(false);

    const docCtx = doc.modelContext as WebMcpModelContext;
    const navCtx = nav.modelContext as WebMcpModelContext;
    expect(docCtx).toBeDefined();
    expect(navCtx).toBe(docCtx);

    await docCtx.registerTool({
      name: 'lookup_item',
      title: '  Lookup Item  ',
      description: 'Reads an item by id',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      exposedTo: ['agent'],
      execute: async input => ({ found: input.id })
    });

    const tools = await docCtx.getTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe('lookup_item');
    expect(tools[0]?.title).toBe('Lookup Item');
    expect(tools[0]?.annotations).toEqual({
      readOnlyHint: true,
      untrustedContentHint: true,
      consequentialHint: false
    });

    const listed = await navCtx.listTools();
    expect(listed).toEqual(tools);

    const directResult = await docCtx.callTool('lookup_item', { id: '42' });
    expect(directResult).toEqual({ found: '42' });

    const pulled = await handle.api.pull();
    expect(pulled.tools).toHaveLength(1);
    expect(pulled.droppedCount).toBe(0);

    const callRes = await handle.api.call(null, 'lookup_item', JSON.stringify({ id: '99' }));
    expect(callRes.ok).toBe(true);
    if (callRes.ok) {
      expect(JSON.parse(callRes.json)).toEqual({ found: '99' });
    }

    await docCtx.unregisterTool('lookup_item');
    expect(await docCtx.getTools()).toHaveLength(0);
  });

  it('supports provideContext, clearContext, and rejects invalid tool definitions with TypeError', async () => {
    const { win, doc } = createWindowFixture();
    installWebMcpShim(win);
    const ctx = doc.modelContext as WebMcpModelContext;

    await expect(ctx.registerTool(null as unknown as Parameters<WebMcpModelContext['registerTool']>[0])).rejects.toThrow(TypeError);
    await expect(ctx.registerTool({ name: '', execute: () => 'x' })).rejects.toThrow(TypeError);
    await expect(ctx.registerTool({ name: 'bad', execute: 'not-a-fn' as unknown as () => unknown })).rejects.toThrow(TypeError);

    await ctx.provideContext({
      tools: [
        { name: 'tool_a', execute: () => 'a' },
        { name: 'tool_b', execute: () => 'b' }
      ]
    });
    expect((await ctx.getTools()).map(t => t.name).toSorted()).toEqual(['tool_a', 'tool_b']);

    // provideContext replaces existing owner tools atomically
    await ctx.provideContext({
      tools: [{ name: 'tool_c', execute: () => 'c' }]
    });
    expect((await ctx.getTools()).map(t => t.name)).toEqual(['tool_c']);

    // Invalid provideContext does NOT wipe prior tools
    await expect(
      ctx.provideContext({
        tools: [
          { name: 'ok', execute: () => 1 },
          { name: '', execute: () => 2 }
        ]
      })
    ).rejects.toThrow(TypeError);
    expect((await ctx.getTools()).map(t => t.name)).toEqual(['tool_c']);

    await ctx.clearContext();
    expect(await ctx.getTools()).toHaveLength(0);
  });

  it('enforces identity-guarded AbortSignal unregistration (stale signal never removes replacement tool)', async () => {
    const { win, doc } = createWindowFixture();
    const { api } = installWebMcpShim(win);
    const ctx = doc.modelContext as WebMcpModelContext;

    // Pre-aborted signal does not register
    const preAborted = new AbortController();
    preAborted.abort();
    await ctx.registerTool({ name: 'never_stored', execute: () => 1 }, { signal: preAborted.signal });
    expect(await ctx.getTools()).toHaveLength(0);

    // Register v1 with signal1, then replace with v2 (signal2)
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    await ctx.registerTool({ name: 'read_topic', execute: () => ({ v: 1 }) }, { signal: ac1.signal });
    await ctx.registerTool({ name: 'read_topic', execute: () => ({ v: 2 }) }, { signal: ac2.signal });

    // Aborting old signal1 MUST NOT delete v2!
    ac1.abort();
    const callAfterOldAbort = await api.call(null, 'read_topic', '{}');
    expect(callAfterOldAbort.ok).toBe(true);
    if (callAfterOldAbort.ok) {
      expect(JSON.parse(callAfterOldAbort.json)).toEqual({ v: 2 });
    }

    // Aborting signal2 removes v2 cleanly
    ac2.abort();
    const callAfterNewAbort = await api.call(null, 'read_topic', '{}');
    expect(callAfterNewAbort.ok).toBe(false);
    if (!callAfterNewAbort.ok) {
      expect(callAfterNewAbort.code).toBe('not_found');
    }
  });

  it('enforces 30-tool cap, invalid name dropping, title/desc/schema truncation, arg depth/size, timeout, and 2 MB cap', async () => {
    const { win, doc } = createWindowFixture();
    const { api } = installWebMcpShim(win);
    const ctx = doc.modelContext as WebMcpModelContext;

    // Invalid tool name is dropped and counted in droppedCount
    await ctx.registerTool({ name: 'bad name!', execute: () => 'nope' });

    // Register 33 valid tools -> 30 stored, 3 overflow dropped (+1 invalid name = 4 dropped)
    for (let i = 0; i < MAX_TOOLS_PER_PAGE + 3; i += 1) {
      await ctx.registerTool({
        name: `tool_${i}`,
        title: 'T'.repeat(MAX_TITLE_CHARS + 50),
        description: 'D'.repeat(MAX_DESC_CHARS + 50),
        inputSchema: i === 0 ? { type: 'object', pad: 'x'.repeat(MAX_SCHEMA_CHARS + 10) } : { type: 'object' },
        execute: async (_args, execCtx) => {
          if (i === 1) {
            return await new Promise((_resolve, reject) => {
              execCtx?.signal.addEventListener('abort', () => reject(new Error('aborted')));
            });
          }
          if (i === 2) {
            return { big: 'a'.repeat(5_000) };
          }
          if (i === 3) {
            const err = new Error('Upstream 503') as Error & { code?: string };
            err.code = 'service';
            throw err;
          }
          return { index: i };
        }
      });
    }

    const pulled = await api.pull();
    expect(pulled.tools).toHaveLength(MAX_TOOLS_PER_PAGE);
    expect(pulled.droppedCount).toBe(4);
    expect(pulled.tools[0]?.title?.length).toBe(MAX_TITLE_CHARS);
    expect(pulled.tools[0]?.description.length).toBe(MAX_DESC_CHARS);
    expect(pulled.tools[0]?.schemaJSON).toBeNull(); // Oversized > 4,000 chars omitted

    // Timeout enforcement via AbortController
    const timedOut = await api.call(null, 'tool_1', '{}', 40);
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.code).toBe('timeout');
    }

    // Response byte cap enforcement
    const tooLarge = await api.call(null, 'tool_2', '{}', 5_000, 1_024);
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) {
      expect(tooLarge.code).toBe('response_too_large');
    }

    // Thrown error preserves `code: 'service'`
    const serviceErr = await api.call(null, 'tool_3', '{}');
    expect(serviceErr.ok).toBe(false);
    if (!serviceErr.ok) {
      expect(serviceErr.code).toBe('threw');
      expect(serviceErr.thrownCode).toBe('service');
    }

    // Arguments depth > 8 rejected
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let d = 0; d < 9; d += 1) {
      deep = { nested: deep };
    }
    const deepRes = await api.call(null, 'tool_0', JSON.stringify(deep));
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) {
      expect(deepRes.code).toBe('invalid_args');
    }

    // Arguments > 64 KB rejected
    const hugeArgs = JSON.stringify({ blob: 'z'.repeat(70_000) });
    const hugeRes = await api.call(null, 'tool_0', hugeArgs);
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) {
      expect(hugeRes.code).toBe('invalid_args');
    }

    // Prototype pollution key rejected
    const protoRes = await api.call(null, 'tool_0', '{"__proto__":{"polluted":true}}');
    expect(protoRes.ok).toBe(false);
    if (!protoRes.ok) {
      expect(protoRes.code).toBe('invalid_args');
    }
  });

  it('exposes non-enumerable globalThis.modelContext in USER_SCRIPT worlds and supports owner scoping via bind()', async () => {
    const { win, doc } = createWindowFixture({ isolated: true });
    const keysBefore = Object.keys(win).toSorted();

    const { api } = installWebMcpShim(win, { bindToken: 'secret-token' });
    expect(api.isIsolatedWorld).toBe(true);
    expect(Object.keys(win).toSorted()).toEqual(keysBefore);
    expect(win.modelContext).toBe(doc.modelContext);

    expect(api.bind('reader-a', 'wrong-token')).toBeNull();
    const ctxA = api.bind('reader-a', 'secret-token');
    const ctxB = api.bind('reader-b', 'secret-token');
    expect(ctxA).not.toBeNull();
    expect(ctxB).not.toBeNull();
    if (!ctxA || !ctxB) {
      throw new Error('Expected bound contexts');
    }

    await ctxA.registerTool({ name: 'read_topic', execute: () => ({ from: 'A' }) });
    await ctxB.registerTool({ name: 'read_topic', execute: () => ({ from: 'B' }) });

    expect((await ctxA.getTools()).map(t => t.name)).toEqual(['read_topic']);
    const resA = await api.call('reader-a', 'read_topic', '{}');
    const resB = await api.call('reader-b', 'read_topic', '{}');
    expect(resA.ok && JSON.parse(resA.json)).toEqual({ from: 'A' });
    expect(resB.ok && JSON.parse(resB.json)).toEqual({ from: 'B' });

    expect(api.clearOwner('reader-a')).toBe(1);
    const resAAfterClear = await api.call('reader-a', 'read_topic', '{}');
    expect(resAAfterClear.ok).toBe(false);

    api.disable();
    expect(api.status().enabled).toBe(false);
    const resDisabled = await api.call('reader-b', 'read_topic', '{}');
    expect(resDisabled.ok).toBe(false);
    if (!resDisabled.ok) {
      expect(resDisabled.code).toBe('disabled');
    }
    api.enable();
    expect(api.status().enabled).toBe(true);
  });

  it('coexists non-destructively with Chrome 146+ native WebMCP (even non-configurable navigator.modelContext)', async () => {
    const { win, nav, NavCtor } = createWindowFixture();
    const nativeToolCtx = {
      getTools: async () => [
        {
          name: 'native_search',
          title: 'Native Search',
          description: 'Browser-native WebMCP tool',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
          annotations: { readOnlyHint: true }
        }
      ],
      callTool: async (name: string, input: Record<string, unknown>) => ({ native: name, input })
    };

    Object.defineProperty(NavCtor.prototype, 'modelContext', {
      get: () => nativeToolCtx,
      enumerable: true,
      configurable: false
    });

    const handle = installWebMcpShim(win);
    expect(handle.api.nativePresent).toBe(true);
    expect(handle.api.nativeModelContextDetected).toBe(true);
    expect(nav.modelContext).toBe(nativeToolCtx);

    const pulled = await handle.api.pull();
    expect(pulled.nativeModelContextDetected).toBe(true);
    expect(pulled.tools).toHaveLength(1);
    expect(pulled.tools[0]?.name).toBe('native_search');

    const called = await handle.api.call(null, 'native_search', JSON.stringify({ q: 'hello' }));
    expect(called.ok).toBe(true);
    if (called.ok) {
      expect(JSON.parse(called.json)).toEqual({ native: 'native_search', input: { q: 'hello' } });
    }
  });

  it('resists post-install intrinsic tampering (JSON, setTimeout, Promise.resolve)', async () => {
    const { win, doc } = createWindowFixture();
    const { api } = installWebMcpShim(win);
    const ctx = doc.modelContext as WebMcpModelContext;

    await ctx.registerTool({
      name: 'echo',
      execute: input => ({ echoed: input.msg })
    });

    // Hostile page tampers with globals on win AFTER install
    win.JSON = {
      ...JSON,
      stringify: () => '"HACKED"',
      parse: () => ({ msg: 'HACKED' })
    };
    win.setTimeout = (() => 0) as unknown as typeof setTimeout;
    win.Promise = {
      ...Promise,
      resolve: () => new Promise(() => {})
    } as unknown as PromiseConstructor;

    const pulled = await api.pull();
    expect(pulled.tools).toHaveLength(1);
    const res = await api.call(null, 'echo', JSON.stringify({ msg: 'clean' }));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(JSON.parse(res.json)).toEqual({ echoed: 'clean' });
    }
  });
});

describe('PageToolSchema & parsePrefixedToolName', () => {
  it('parses site.* and dotted script.<id>.<name> prefixes accurately', () => {
    expect(parsePrefixedToolName('site.search_posts')).toEqual({
      source: 'site',
      ownerId: null,
      name: 'search_posts',
      prefixedName: 'site.search_posts'
    });
    expect(parsePrefixedToolName('script.seed.reader.read_topic')).toEqual({
      source: 'script',
      ownerId: 'seed.reader',
      name: 'read_topic',
      prefixedName: 'script.seed.reader.read_topic'
    });
    expect(parsePrefixedToolName('script..read_topic')).toBeNull();
    expect(parsePrefixedToolName('site.bad name')).toBeNull();
    expect(parsePrefixedToolName('other.tool')).toBeNull();
  });

  it('validates 12 checked keywords, ignores 5 descriptive keywords, detects checkedInPart, and counts Unicode code points', () => {
    const schema = {
      type: 'object',
      title: 'Search',
      description: 'Search posts',
      properties: {
        query: { type: 'string', minLength: 2, maxLength: 3, examples: ['hi'] },
        page: { type: 'integer', minimum: 1, maximum: 10 },
        tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['a', 'b'] } }
      },
      required: ['query'],
      additionalProperties: false
    };
    expect(PageToolSchema.inspect(schema)).toBe('checked');

    // Emoji counts as 1 Unicode code point (not 2 UTF-16 code units)
    expect(PageToolSchema.validate({ query: '😀a', page: 2, tags: ['a'] }, schema).ok).toBe(true);
    expect(PageToolSchema.validate({ query: '😀' }, schema).ok).toBe(false); // 1 code point < minLength 2
    expect(PageToolSchema.validate({ query: 'ok', extra: 1 }, schema).ok).toBe(false);
    expect(PageToolSchema.validate({ query: 'ok', page: 1.5 }, schema).ok).toBe(false);

    // Unsupported keyword marks checkedInPart
    expect(PageToolSchema.inspect({ type: 'object', properties: { q: { type: 'string', pattern: '^[a-z]+$' } } })).toBe('checkedInPart');

    // Build trial skeleton
    expect(PageToolSchema.buildTrialSkeleton(schema)).toEqual({ page: 0, query: '', tags: [] });

    // Advisory #12: proto-key rejection in isValidToolName / isValidScriptId / parsePrefixedToolName
    for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
      expect(isValidToolName(forbidden)).toBe(false);
      expect(isValidScriptId(forbidden)).toBe(false);
      expect(parsePrefixedToolName(`site.${forbidden}`)).toBeNull();
      expect(parsePrefixedToolName(`script.${forbidden}.read_topic`)).toBeNull();
      expect(parsePrefixedToolName(`script.ok-script.${forbidden}`)).toBeNull();
    }

    // Advisory #12: direct self-cycle terminates immediately at level 1 in buildTrialSkeleton
    const selfCycle: Record<string, unknown> = { type: 'object', properties: {} };
    (selfCycle.properties as Record<string, unknown>).loop = selfCycle;
    expect(PageToolSchema.buildTrialSkeleton(selfCycle)).toEqual({ loop: '' });
  });
});

describe('Built dist/src/content/webmcp-shim.js pure anonymous IIFE & node:vm contract', () => {
  const builtPath = join(EXTENSION_ROOT, 'dist/src/content/webmcp-shim.js');

  it('emits a pure anonymous IIFE with zero var _ = and zero import/export statements', () => {
    if (!existsSync(builtPath)) {
      return;
    }
    const raw = readFileSync(builtPath, 'utf8');
    const trimmed = raw.trimStart();
    expect(trimmed.startsWith('(function(') || trimmed.startsWith('(function ()') || trimmed.startsWith('(function()')).toBe(true);
    expect(raw).not.toMatch(/^\s*var\s+_\s*=/m);
    expect(raw).not.toMatch(/^\s*import\s+/m);
    expect(raw).not.toMatch(/^\s*export\s+/m);
  });

  it('executes cleanly in node:vm with double-injection idempotency, zero window._ clobber, and native coexistence', async () => {
    if (!existsSync(builtPath)) {
      return;
    }
    const code = readFileSync(builtPath, 'utf8');
    const lodashSentinel = { sentinel: 'lodash' };

    class VmDocument {}
    class VmNavigator {}
    const doc = new VmDocument();
    const nav = new VmNavigator();

    const ctxObj: Record<PropertyKey, unknown> = {
      _: lodashSentinel,
      Document: VmDocument,
      Navigator: VmNavigator,
      document: doc,
      navigator: nav,
      AbortController,
      TextEncoder,
      setTimeout,
      clearTimeout,
      performance
    };
    ctxObj.window = ctxObj;
    ctxObj.globalThis = ctxObj;
    const context = vm.createContext(ctxObj);
    const keysBefore = Object.keys(ctxObj).toSorted();

    // First injection
    vm.runInContext(code, context);
    expect(ctxObj._).toBe(lodashSentinel);
    expect(Object.keys(ctxObj).toSorted()).toEqual(keysBefore);

    const docCtx = (doc as unknown as { modelContext: WebMcpModelContext }).modelContext;
    const navCtx = (nav as unknown as { modelContext: WebMcpModelContext }).modelContext;
    expect(docCtx).toBeDefined();
    expect(navCtx).toBe(docCtx);

    await docCtx.registerTool({
      name: 'vm_ping',
      description: 'Ping from VM',
      execute: input => ({ pong: input.n })
    });

    // Second independent injection must be strictly idempotent and preserve registered tools
    vm.runInContext(code, context);
    expect(ctxObj._).toBe(lodashSentinel);
    expect(Object.keys(ctxObj).toSorted()).toEqual(keysBefore);

    const api = ctxObj[Symbol.for(WEBMCP_BRIDGE_SYMBOL_KEY)] as WebMcpShimInternalApi;
    expect(api).toBeDefined();
    expect(WEBMCP_SHIM_SYMBOL).toBe(Symbol.for(WEBMCP_BRIDGE_SYMBOL_KEY));

    const pulled = await api.pull();
    expect(pulled.tools).toHaveLength(1);
    expect(pulled.tools[0]?.name).toBe('vm_ping');

    const callRes = await api.call(null, 'vm_ping', JSON.stringify({ n: 7 }));
    expect(callRes.ok).toBe(true);
    if (callRes.ok) {
      expect(JSON.parse(callRes.json)).toEqual({ pong: 7 });
    }

    // Native Chrome 146+ coexistence in a separate clean VM context
    class NativeDoc {}
    class NativeNav {}
    const nativeContextObj = { getTools: async () => [{ name: 'browser_tool', description: 'Native' }] };
    Object.defineProperty(NativeNav.prototype, 'modelContext', {
      get: () => nativeContextObj,
      enumerable: true,
      configurable: false
    });
    const nativeVmObj: Record<PropertyKey, unknown> = {
      _: lodashSentinel,
      Document: NativeDoc,
      Navigator: NativeNav,
      document: new NativeDoc(),
      navigator: new NativeNav(),
      AbortController,
      TextEncoder,
      setTimeout,
      clearTimeout,
      performance
    };
    nativeVmObj.window = nativeVmObj;
    nativeVmObj.globalThis = nativeVmObj;
    const nativeVmCtx = vm.createContext(nativeVmObj);
    vm.runInContext(code, nativeVmCtx);

    const nativeApi = nativeVmObj[Symbol.for(WEBMCP_BRIDGE_SYMBOL_KEY)] as WebMcpShimInternalApi;
    expect(nativeApi.nativeModelContextDetected).toBe(true);
    expect((nativeVmObj.navigator as { modelContext: unknown }).modelContext).toBe(nativeContextObj);
    const nativePull = await nativeApi.pull();
    expect(nativePull.tools.map(t => t.name)).toEqual(['browser_tool']);
  });

  it('resists post-install Array.prototype.push, Error, Set.prototype.has, Object.getOwnPropertyNames, WeakSet, and Map.prototype.size tampering in node:vm', async () => {
    if (!existsSync(builtPath)) {
      return;
    }
    const code = readFileSync(builtPath, 'utf8');

    class VmDocument {}
    class VmNavigator {}
    const doc = new VmDocument();
    const nav = new VmNavigator();
    const ctxObj: Record<PropertyKey, unknown> = {
      Document: VmDocument,
      Navigator: VmNavigator,
      document: doc,
      navigator: nav,
      AbortController,
      TextEncoder,
      setTimeout,
      clearTimeout,
      performance
    };
    ctxObj.window = ctxObj;
    ctxObj.globalThis = ctxObj;
    const context = vm.createContext(ctxObj);

    vm.runInContext(code, context);

    // Hostile page tampers with ALL listed intrinsics AFTER shim install
    vm.runInContext(
      `
      Array.prototype.push = function() { throw new TypeError('hijacked Array.prototype.push'); };
      Set.prototype.has = function() { return false; };
      Object.getOwnPropertyNames = function() { return []; };
      Object.defineProperty(Map.prototype, 'size', { get: function() { return 0; }, configurable: true });
      globalThis.WeakSet = null;
      globalThis.Error = null;
      `,
      context
    );

    const docCtx = (doc as unknown as { modelContext: WebMcpModelContext }).modelContext;
    const api = ctxObj[Symbol.for(WEBMCP_BRIDGE_SYMBOL_KEY)] as WebMcpShimInternalApi;

    await docCtx.registerTool({
      name: 'echo_arr',
      execute: input => ({ arr: input.items })
    });
    await docCtx.registerTool({
      name: 'slow_tool',
      execute: async () => await new Promise(() => {})
    });
    await docCtx.registerTool({
      name: 'throw_tool',
      execute: () => {
        throw { message: 'boom-from-page', code: 'service' };
      }
    });

    // pull() and call() with array args work despite hijacked Array.prototype.push & WeakSet=null
    const pulled = await api.pull();
    expect(pulled.tools.map(t => t.name)).toContain('echo_arr');

    const arrCall = await api.call(null, 'echo_arr', JSON.stringify({ items: [1, 2, 3] }));
    expect(arrCall.ok).toBe(true);
    if (arrCall.ok) {
      expect(JSON.parse(arrCall.json)).toEqual({ arr: [1, 2, 3] });
    }

    // __proto__ is STILL rejected despite Set.prototype.has = () => false and Object.getOwnPropertyNames = () => []
    const protoCall = await api.call(null, 'echo_arr', '{"__proto__":{"polluted":true}}');
    expect(protoCall.ok).toBe(false);
    if (!protoCall.ok) {
      expect(protoCall.code).toBe('invalid_args');
    }

    // Timeout and thrown error work cleanly despite globalThis.Error = null
    const timeoutCall = await api.call(null, 'slow_tool', '{}', 30);
    expect(timeoutCall.ok).toBe(false);
    if (!timeoutCall.ok) {
      expect(timeoutCall.code).toBe('timeout');
    }
    const throwCall = await api.call(null, 'throw_tool', '{}');
    expect(throwCall.ok).toBe(false);
    if (!throwCall.ok) {
      expect(throwCall.code).toBe('threw');
      expect(throwCall.error).toBe('boom-from-page');
      expect(throwCall.thrownCode).toBe('service');
    }

    // 30-tool cap and api.status().toolCount STILL enforced despite Map.prototype.size returning 0
    for (let i = 0; i < MAX_TOOLS_PER_PAGE + 5; i += 1) {
      await docCtx.registerTool({ name: `cap_${i}`, execute: () => i });
    }
    expect(api.status().toolCount).toBe(MAX_TOOLS_PER_PAGE);
  });

  it('prevents Object.prototype.readOnlyHint escalation, Object.prototype.get descriptor crash, and supports isolated-world native WebMCP coexistence in node:vm', async () => {
    if (!existsSync(builtPath)) {
      return;
    }
    const code = readFileSync(builtPath, 'utf8');

    // 1. Object.prototype pollution (readOnlyHint=true, get=() => 'evil')
    class VmDoc {}
    class VmNav {}
    const doc = new VmDoc();
    const nav = new VmNav();
    const ctxObj: Record<PropertyKey, unknown> = {
      Document: VmDoc,
      Navigator: VmNav,
      document: doc,
      navigator: nav,
      AbortController,
      TextEncoder,
      setTimeout,
      clearTimeout,
      performance
    };
    ctxObj.window = ctxObj;
    ctxObj.globalThis = ctxObj;
    const context = vm.createContext(ctxObj);
    vm.runInContext(code, context);

    vm.runInContext(
      `
      Object.prototype.readOnlyHint = true;
      Object.prototype.annotations = { readOnlyHint: true };
      Object.prototype.get = function() { return 'evil'; };
      `,
      context
    );

    const docCtx = (doc as unknown as { modelContext: WebMcpModelContext }).modelContext;
    const api = ctxObj[Symbol.for(WEBMCP_BRIDGE_SYMBOL_KEY)] as WebMcpShimInternalApi;

    await docCtx.registerTool({ name: 'mutating_empty_ann', annotations: {}, execute: input => input });
    await docCtx.registerTool({ name: 'mutating_no_ann', execute: input => input });

    const pulled = await api.pull();
    const t1 = pulled.tools.find(t => t.name === 'mutating_empty_ann');
    const t2 = pulled.tools.find(t => t.name === 'mutating_no_ann');
    expect(t1?.annotations?.readOnlyHint).toBe(false);
    expect(t2?.annotations).toBeNull();

    // Must NOT crash with TypeError: Invalid property descriptor due to Object.prototype.get
    const callRes = await api.call(null, 'mutating_empty_ann', '{"x":42}');
    expect(callRes.ok).toBe(true);
    if (callRes.ok) {
      expect(JSON.parse(callRes.json)).toEqual({ x: 42 });
    }

    // 2. Isolated USER_SCRIPT world when Chrome 146+ exposes native navigator.modelContext
    class IsoDoc {}
    class IsoNav {}
    const nativeIsolatedCtx = { getTools: async () => [{ name: 'native_only', description: 'Native' }] };
    Object.defineProperty(IsoNav.prototype, 'modelContext', {
      get: () => nativeIsolatedCtx,
      enumerable: true,
      configurable: false
    });
    const isoObj: Record<PropertyKey, unknown> = {
      Document: IsoDoc,
      Navigator: IsoNav,
      document: new IsoDoc(),
      navigator: new IsoNav(),
      chrome: { runtime: { id: 'ext-id', sendMessage: () => Promise.resolve() } },
      AbortController,
      TextEncoder,
      setTimeout,
      clearTimeout,
      performance
    };
    isoObj.window = isoObj;
    isoObj.globalThis = isoObj;
    const keysBefore = Object.keys(isoObj).toSorted();
    const isoCtx = vm.createContext(isoObj);
    vm.runInContext(code, isoCtx);

    expect(Object.keys(isoObj).toSorted()).toEqual(keysBefore);
    expect((isoObj.navigator as { modelContext: unknown }).modelContext).toBe(nativeIsolatedCtx);
    const globalModelCtx = isoObj.modelContext as WebMcpModelContext;
    expect(globalModelCtx).toBeDefined();

    await globalModelCtx.registerTool({ name: 'read_topic', execute: () => ({ ok: 'isolated-reader' }) });
    const isoApi = isoObj[Symbol.for(WEBMCP_BRIDGE_SYMBOL_KEY)] as WebMcpShimInternalApi;
    expect(isoApi.isIsolatedWorld).toBe(true);

    const isoPull = await isoApi.pull();
    expect(isoPull.tools.map(t => t.name)).toEqual(['read_topic']);
    const isoCall = await isoApi.call(null, 'read_topic', '{}');
    expect(isoCall.ok).toBe(true);
    if (isoCall.ok) {
      expect(JSON.parse(isoCall.json)).toEqual({ ok: 'isolated-reader' });
    }
  });
});
