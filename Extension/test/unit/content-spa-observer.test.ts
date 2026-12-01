// @vitest-environment happy-dom

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_BRIDGE_REQ_EVENT, NETWORK_BRIDGE_RES_EVENT } from '../../src/content/network-hook-core';
import {
  type NavigationLike,
  type SpaObserverWindowLike,
  createSpaObserver,
  installSpaObserver
} from '../../src/content/spa-observer-core';
import type { SpaNavigationEvent } from '../../src/shared/types/messages';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..', '..');

class MockNavigation extends EventTarget implements NavigationLike {
  currentEntry: { url: string } | null = null;
}

describe('content/spa-observer-core', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('detects history.pushState, replaceState, popstate, and hashchange transitions with same-URL deduplication and clean dispose', () => {
    window.history.replaceState({}, '', '/start');
    const events: SpaNavigationEvent[] = [];
    const sentMessages: Array<{ action: 'spaNavigated'; payload: SpaNavigationEvent }> = [];

    const origPush = window.history.pushState;
    const origReplace = window.history.replaceState;

    const observer = createSpaObserver({
      win: window,
      onNavigate: evt => events.push(evt),
      sendMessage: msg => {
        sentMessages.push(msg);
      }
    });

    expect(observer.usingNavigationApi).toBe(false);
    expect(observer.currentUrl).toContain('/start');

    window.history.pushState({}, '', '/page-1');
    // Duplicate pushState to same URL must be deduplicated
    window.history.pushState({}, '', '/page-1');
    window.history.replaceState({}, '', '/page-2');
    window.location.hash = '#section-a';
    window.dispatchEvent(new Event('hashchange'));
    // Second hashchange on identical URL must be deduplicated
    window.dispatchEvent(new Event('hashchange'));

    expect(events.map(e => e.source)).toEqual(['pushState', 'replaceState', 'hashchange']);
    expect(events[0]?.fromUrl).toContain('/start');
    expect(events[0]?.toUrl).toContain('/page-1');
    expect(events[1]?.toUrl).toContain('/page-2');
    expect(events[2]?.toUrl).toContain('#section-a');
    expect(sentMessages).toHaveLength(3);
    expect(sentMessages[0]?.action).toBe('spaNavigated');

    // Clean teardown restores original history methods and stops firing
    observer.dispose();
    expect(observer.isDisposed).toBe(true);
    expect(window.history.pushState).toBe(origPush);
    expect(window.history.replaceState).toBe(origReplace);

    window.history.pushState({}, '', '/after-dispose');
    expect(events).toHaveLength(3);
  });

  it('uses Chrome 138+ Navigation API when available without double-firing alongside pushState/popstate/hashchange', () => {
    const nav = new MockNavigation();
    let currentHref = 'https://spa.example.com/home';
    nav.currentEntry = { url: currentHref };

    const target = new EventTarget();
    const fakeWin: SpaObserverWindowLike = {
      location: {
        get href() {
          return currentHref;
        }
      },
      document: { title: 'SPA App' },
      navigation: nav,
      history: {
        pushState(_data, _unused, url) {
          if (url) {
            currentHref = new URL(String(url), currentHref).href;
            nav.currentEntry = { url: currentHref };
            // Browser fires Navigation API currententrychange synchronously during pushState
            nav.dispatchEvent(new Event('currententrychange'));
            nav.dispatchEvent(new Event('navigatesuccess'));
          }
        },
        replaceState(_data, _unused, url) {
          if (url) {
            currentHref = new URL(String(url), currentHref).href;
            nav.currentEntry = { url: currentHref };
            nav.dispatchEvent(new Event('currententrychange'));
          }
        }
      },
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target)
    };

    const events: SpaNavigationEvent[] = [];
    const observer = createSpaObserver({
      win: fakeWin,
      notifyRuntime: false,
      onNavigate: evt => events.push(evt)
    });

    expect(observer.usingNavigationApi).toBe(true);

    // Fires currententrychange + navigatesuccess + pushState wrapper -> MUST emit EXACTLY ONCE!
    fakeWin.history?.pushState({}, '', '/thread/42');
    target.dispatchEvent(new Event('popstate'));
    target.dispatchEvent(new Event('hashchange'));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      fromUrl: 'https://spa.example.com/home',
      toUrl: 'https://spa.example.com/thread/42',
      source: 'navigation'
    });

    observer.dispose();
  });

  it('installs idempotently and safely swallows disconnected chrome.runtime.sendMessage rejections', async () => {
    let sendCalls = 0;
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: async () => {
          sendCalls += 1;
          throw new Error('Extension context invalidated.');
        }
      }
    });

    window.history.replaceState({}, '', '/runtime-start');
    const h1 = installSpaObserver(window);
    const h2 = installSpaObserver(window);
    expect(h1).toBe(h2);

    // Must not throw or produce an unhandled rejection when sendMessage rejects
    window.history.pushState({}, '', '/runtime-next');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(sendCalls).toBe(1);

    h1.dispose();
  });
});

describe('Vite dist/ content script IIFE contract (MAIN-world safety)', () => {
  const contentBundles = ['dist/src/content/page-bridge.js', 'dist/src/content/network-hook.js', 'dist/src/content/spa-observer.js'];

  it('emits clean anonymous IIFEs with zero var _ = clobbering and zero ESM import statements when dist/ is built', () => {
    const builtPaths = contentBundles.map(rel => join(EXTENSION_ROOT, rel));
    const existing = builtPaths.filter(p => existsSync(p));
    if (existing.length === 0) {
      // Allow pre-build unit test runs; post-build verification checks all 3 files.
      return;
    }

    expect(existing).toHaveLength(contentBundles.length);
    for (const filePath of existing) {
      const code = readFileSync(filePath, 'utf8').trimStart();
      expect(
        code.startsWith('(function(') || code.startsWith('(function ()') || code.startsWith('(function()'),
        `Expected anonymous IIFE in ${filePath}`
      ).toBe(true);
      expect(code, `Found window._ clobbering var _ = in ${filePath}`).not.toMatch(/^\s*var\s+_\s*=/m);
      expect(code, `Found ESM import statement in ${filePath}`).not.toMatch(/^\s*import\s+/m);
    }
  });

  it('keeps all 3 built dist/src/content/*.js IIFEs strictly idempotent across separate re-injections with zero global leaks (H1)', async () => {
    const networkHookPath = join(EXTENSION_ROOT, 'dist/src/content/network-hook.js');
    const pageBridgePath = join(EXTENSION_ROOT, 'dist/src/content/page-bridge.js');
    const spaObserverPath = join(EXTENSION_ROOT, 'dist/src/content/spa-observer.js');
    if (!existsSync(networkHookPath) || !existsSync(pageBridgePath) || !existsSync(spaObserverPath)) {
      return;
    }

    const lodashSentinel = { sentinel: 'lodash' };

    // 1. network-hook.js double injection in isolated VM
    {
      const code = readFileSync(networkHookPath, 'utf8');
      const docTarget = new EventTarget();
      const winTarget = new EventTarget();
      class MockXhr extends EventTarget {
        open(): void {}
        send(): void {}
        getResponseHeader(): string | null {
          return null;
        }
      }
      const origFetch: typeof fetch = async () => new Response('ok', { status: 200, headers: { 'content-length': '2' } });
      const ctxObj: Record<string, unknown> = {
        _: lodashSentinel,
        location: { href: 'https://vm.example.com/start' },
        document: docTarget,
        fetch: origFetch,
        XMLHttpRequest: MockXhr,
        CustomEvent,
        Event,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        Response,
        Headers,
        performance,
        setTimeout,
        clearTimeout,
        addEventListener: winTarget.addEventListener.bind(winTarget),
        removeEventListener: winTarget.removeEventListener.bind(winTarget),
        dispatchEvent: winTarget.dispatchEvent.bind(winTarget)
      };
      ctxObj.window = ctxObj;
      ctxObj.globalThis = ctxObj;
      const context = vm.createContext(ctxObj);
      const keysBefore = Object.keys(ctxObj).toSorted();

      vm.runInContext(code, context);
      const wrappedFetch1 = ctxObj.fetch;
      const wrappedXhrOpen1 = MockXhr.prototype.open;
      const wrappedXhrSend1 = MockXhr.prototype.send;
      expect(wrappedFetch1).not.toBe(origFetch);

      // Capture an entry between injection #1 and injection #2
      await (ctxObj.fetch as typeof fetch)('https://vm.example.com/api/item?token=VM_SECRET');

      // Re-inject a second independent IIFE closure into the same window
      vm.runInContext(code, context);
      expect(ctxObj.fetch).toBe(wrappedFetch1);
      expect(MockXhr.prototype.open).toBe(wrappedXhrOpen1);
      expect(MockXhr.prototype.send).toBe(wrappedXhrSend1);

      // Query via bridge: MUST receive exactly 1 response with preserved entry (NOT wiped!)
      const responses: Array<Record<string, unknown>> = [];
      const onRes = (ev: Event): void => {
        responses.push(JSON.parse((ev as CustomEvent<string>).detail) as Record<string, unknown>);
      };
      docTarget.addEventListener(NETWORK_BRIDGE_RES_EVENT, onRes);
      docTarget.dispatchEvent(
        new CustomEvent(NETWORK_BRIDGE_REQ_EVENT, {
          detail: JSON.stringify({ v: 1, requestId: 'vm-req-1', op: 'get' })
        })
      );
      docTarget.removeEventListener(NETWORK_BRIDGE_RES_EVENT, onRes);

      expect(responses).toHaveLength(1);
      const entries = (responses[0]?.entries ?? []) as Array<{ url: string }>;
      expect(entries).toHaveLength(1);
      expect(entries[0]?.url).toBe('https://vm.example.com/api/item?token=[REDACTED]');
      expect(ctxObj._).toBe(lodashSentinel);
      expect(Object.keys(ctxObj).toSorted()).toEqual(keysBefore);
    }

    // 2. page-bridge.js double injection in isolated VM
    {
      const code = readFileSync(pageBridgePath, 'utf8');
      const listeners: unknown[] = [];
      const docObj: Record<string, unknown> = {
        defaultView: {
          addEventListener: () => {},
          removeEventListener: () => {}
        }
      };
      const ctxObj: Record<string, unknown> = {
        _: lodashSentinel,
        document: docObj,
        chrome: {
          runtime: {
            onMessage: {
              addListener: (fn: unknown) => {
                listeners.push(fn);
              },
              removeListener: () => {}
            }
          }
        }
      };
      ctxObj.window = ctxObj;
      ctxObj.globalThis = ctxObj;
      const context = vm.createContext(ctxObj);
      const keysBefore = Object.keys(ctxObj).toSorted();

      vm.runInContext(code, context);
      vm.runInContext(code, context);

      expect(listeners).toHaveLength(1);
      expect(ctxObj._).toBe(lodashSentinel);
      expect(Object.keys(ctxObj).toSorted()).toEqual(keysBefore);
    }

    // 3. spa-observer.js double injection in isolated VM
    {
      const code = readFileSync(spaObserverPath, 'utf8');
      let href = 'https://vm.example.com/a';
      const sentMessages: unknown[] = [];
      const winTarget = new EventTarget();
      const historyObj = {
        pushState(_d: unknown, _u: string, next?: string | URL | null) {
          if (next) {
            href = new URL(String(next), href).href;
          }
        },
        replaceState(_d: unknown, _u: string, next?: string | URL | null) {
          if (next) {
            href = new URL(String(next), href).href;
          }
        }
      };
      const ctxObj: Record<string, unknown> = {
        _: lodashSentinel,
        location: {
          get href() {
            return href;
          }
        },
        document: { title: 'VM Page' },
        history: historyObj,
        addEventListener: winTarget.addEventListener.bind(winTarget),
        removeEventListener: winTarget.removeEventListener.bind(winTarget),
        chrome: {
          runtime: {
            sendMessage: async (msg: unknown) => {
              sentMessages.push(msg);
            }
          }
        }
      };
      ctxObj.window = ctxObj;
      ctxObj.globalThis = ctxObj;
      const context = vm.createContext(ctxObj);
      const keysBefore = Object.keys(ctxObj).toSorted();

      vm.runInContext(code, context);
      const wrappedPush1 = historyObj.pushState;
      const wrappedReplace1 = historyObj.replaceState;

      vm.runInContext(code, context);
      expect(historyObj.pushState).toBe(wrappedPush1);
      expect(historyObj.replaceState).toBe(wrappedReplace1);

      historyObj.pushState({}, '', '/b');
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(sentMessages).toHaveLength(1);
      expect(ctxObj._).toBe(lodashSentinel);
      expect(Object.keys(ctxObj).toSorted()).toEqual(keysBefore);
    }
  });
});
