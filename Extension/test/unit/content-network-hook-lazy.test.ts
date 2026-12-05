// @vitest-environment happy-dom

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Spy on the shared redactor so the tests can prove redaction runs at read time, not on the page's request path.
const redactSpy = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../src/shared/tools/untrusted-content', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/shared/tools/untrusted-content')>();
  return {
    ...actual,
    redactSecrets: (...args: Parameters<typeof actual.redactSecrets>) => {
      redactSpy.calls += 1;
      return actual.redactSecrets(...args);
    }
  };
});

import {
  type NetworkHookWindowLike,
  type XhrLike,
  boundedJsonPrefix,
  installNetworkHook,
  queryNetworkLogFromBridge
} from '../../src/content/network-hook-core';
import type { NetworkLogEntry } from '../../src/shared/types/messages';

const GOLDEN_PATH = join(import.meta.dirname, '_fixtures', 'network-log-golden.json');

class FakeXhr extends EventTarget implements XhrLike {
  status = 200;
  responseType = '';
  responseText = '';
  response: unknown = null;
  headers = new Map<string, string>();
  onSend?: (xhr: FakeXhr) => void;
  open(_method: string, _url: string | URL): void {}
  getResponseHeader(name: string): string | null {
    return this.headers.get(name.toLowerCase()) ?? null;
  }
  send(): void {
    this.onSend?.(this);
  }
}

const SECRET_URLS = [
  'https://alice:hunter2@api.example.com/v1?api-key=secret1&page=2&x-goog-api-key=abc',
  'https://app.example.com/cb#access_token=tok123&state=ok',
  'https://app.example.com/#/oauth?refresh_token=ref999&tab=1',
  '/api/me?token=secret_val&client_secret=cs123',
  'https://api.example.com/check?q=sk-ant-1234567890abcdef123456&oauth=ya29.a0AfH6SMC1234567890',
  'not a valid url?password=mySecret123',
  '/api?%74%6f%6b%65%6e=ENC_KEY_SECRET',
  'https://api.example.com/v1?next=https%3A%2F%2Fevil.test%2Fcb%3Ftoken%3DNESTED_ENC_SECRET',
  'https://SECRET_USER:SECRET_PASS@bad host/v1?token=BAD_TOK',
  '//cdn.example.com/x?Authorization=Bearer%20abc.def.ghi',
  `https://api.example.com/long?pad=${'a'.repeat(9_000)}&token=LONG_URL_SECRET`
];

/** Bodies that place secrets at the preview boundaries (2,000 chars) and the scan boundary (16,384 chars). */
const BODIES = [
  '{"small":"ok"}',
  JSON.stringify({ ok: true, leaked_oauth: 'ya29.a0AfH6SMBxBodySecretToken999999' }),
  `${'x'.repeat(1_980)} Bearer sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV ${'y'.repeat(100)}`,
  `${'z'.repeat(16_370)} sk-ant-api03-SCANBOUNDARYSECRET0123456789 tail`,
  `${'q'.repeat(40_000)} api_key=FAR_AWAY_SECRET`
];

function baseWin(overrides: Partial<NetworkHookWindowLike>): NetworkHookWindowLike {
  return {
    location: { href: 'https://site.example.com/home?session=PAGE_SECRET' },
    document,
    CustomEvent,
    URL,
    TextEncoder,
    TextDecoder,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    ...overrides
  };
}

function stable(entries: NetworkLogEntry[]): Array<Partial<NetworkLogEntry>> {
  return entries.map(({ durationMs: _d, timestamp: _t, isoTimestamp: _i, ...rest }) => rest);
}

/** Drives the same fetch and XHR traffic through a fresh hook; the page navigates mid-run to check base-href capture. */
async function runTraffic(): Promise<{ direct: Array<Partial<NetworkLogEntry>>; bridged: Array<Partial<NetworkLogEntry>> }> {
  const location = { href: 'https://site.example.com/home?session=PAGE_SECRET' };
  let n = 0;
  const win = baseWin({
    location,
    XMLHttpRequest: FakeXhr as unknown as NetworkHookWindowLike['XMLHttpRequest'],
    fetch: async input => {
      const url = String(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
      if (url.includes('fail')) {
        throw new TypeError(`Failed to fetch https://ERR_USER:ERR_PASS@api.example.com/?api-key=ERR_APIKEY`);
      }
      const body = BODIES[n % BODIES.length] ?? '';
      n += 1;
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  const hook = installNetworkHook(win);
  try {
    for (const [i, url] of SECRET_URLS.entries()) {
      if (i === 5) {
        location.href = 'https://other.example.org/next/page';
      }
      const res = await win.fetch?.(url);
      await res?.text();
    }
    await expect(win.fetch?.('https://api.example.com/fail?token=F')).rejects.toThrow();

    const XhrCtor = win.XMLHttpRequest as unknown as typeof FakeXhr;
    for (const [i, url] of SECRET_URLS.entries()) {
      const xhr = new XhrCtor();
      const body = BODIES[i % BODIES.length] ?? '';
      if (i % 3 === 0) {
        xhr.responseType = 'json';
        xhr.response = { body, n: i, nested: [1, null, true, { k: 'token=XHR_JSON_SECRET' }] };
        xhr.headers.set('content-type', 'application/json');
        // Without Content-Length the size of a large JSON response is now a capped lower bound (tested separately).
        xhr.headers.set('content-length', String(new TextEncoder().encode(JSON.stringify(xhr.response)).byteLength));
      } else {
        xhr.responseText = body;
        xhr.headers.set('content-type', i % 3 === 1 ? 'text/plain' : 'application/json');
        if (i % 2 === 0) {
          xhr.headers.set('content-length', String(body.length));
        }
      }
      xhr.onSend = inst => inst.dispatchEvent(new Event('loadend'));
      xhr.open('POST', url);
      xhr.send();
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    const direct = stable(hook.getEntries({ includeBodies: true, limit: 200 }));
    const bridged = stable(queryNetworkLogFromBridge(document, { includeBodies: true, limit: 200 }).entries);
    return { direct, bridged };
  } finally {
    hook.dispose();
  }
}

describe('content/network-hook-core lazy redaction', () => {
  const disposers: Array<() => void> = [];
  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  });

  it('produces network_log output identical to the eager-redaction implementation for the same traffic', async () => {
    const actual = await runTraffic();
    if (process.env.RECORD_NETWORK_GOLDEN === '1') {
      writeFileSync(GOLDEN_PATH, `${JSON.stringify(actual, null, 2)}\n`);
    }
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as typeof actual;
    expect(actual.direct).toEqual(golden.direct);
    expect(actual.bridged).toEqual(golden.bridged);
    const serialized = JSON.stringify(actual);
    for (const secret of ['hunter2', 'tok123', 'ref999', 'secret_val', 'mySecret123', 'ENC_KEY_SECRET', 'NESTED_ENC_SECRET']) {
      expect(serialized).not.toContain(secret);
    }
    for (const secret of ['SECRET_PASS', 'BAD_TOK', 'LONG_URL_SECRET', 'ERR_PASS', 'ERR_APIKEY', 'BodySecretToken', 'SCANBOUNDARY']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('runs no redaction on the request path and redacts once, at read time', async () => {
    const win = baseWin({
      XMLHttpRequest: FakeXhr as unknown as NetworkHookWindowLike['XMLHttpRequest'],
      fetch: async () =>
        new Response('key sk-ant-api03-BODYSECRET0123456789ABCD', { status: 200, headers: { 'content-type': 'text/plain' } })
    });
    const hook = installNetworkHook(win);
    disposers.push(() => hook.dispose());

    redactSpy.calls = 0;
    const res = await win.fetch?.('https://api.example.com/a?token=URL_SECRET');
    await res?.text();
    const xhr = new (win.XMLHttpRequest as unknown as typeof FakeXhr)();
    xhr.responseText = 'Bearer sk-ant-api03-XHRSECRET0123456789ABCD';
    xhr.headers.set('content-type', 'text/plain');
    xhr.onSend = inst => inst.dispatchEvent(new Event('loadend'));
    xhr.open('GET', 'https://api.example.com/b?api_key=XHR_URL_SECRET');
    xhr.send();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(redactSpy.calls).toBe(0);

    const first = JSON.stringify(hook.getEntries({ includeBodies: true }));
    expect(redactSpy.calls).toBeGreaterThan(0);
    for (const secret of ['URL_SECRET', 'BODYSECRET', 'XHRSECRET', 'XHR_URL_SECRET']) {
      expect(first).not.toContain(secret);
    }
    const afterFirst = redactSpy.calls;
    expect(JSON.stringify(hook.getEntries({ includeBodies: true }))).toBe(first);
    expect(redactSpy.calls).toBe(afterFirst);
  });

  it('never encodes, stringifies or reads past the cap of a large XHR body', () => {
    const encode = vi.fn();
    class CountingEncoder {
      encode(text: string): Uint8Array {
        encode(text.length);
        return new TextEncoder().encode(text);
      }
    }
    // Spy before install: the hook captures JSON.stringify as a native intrinsic.
    const stringify = vi.spyOn(JSON, 'stringify');
    const win = baseWin({
      TextEncoder: CountingEncoder as unknown as typeof TextEncoder,
      XMLHttpRequest: FakeXhr as unknown as NetworkHookWindowLike['XMLHttpRequest']
    });
    const hook = installNetworkHook(win);
    disposers.push(() => hook.dispose());
    const XhrCtor = win.XMLHttpRequest as unknown as typeof FakeXhr;

    const big = `${'a'.repeat(2_000_000)}`;
    const textXhr = new XhrCtor();
    textXhr.responseText = big;
    textXhr.headers.set('content-type', 'text/plain');
    textXhr.onSend = inst => inst.dispatchEvent(new Event('loadend'));
    textXhr.open('GET', 'https://api.example.com/big-text');
    textXhr.send();

    const jsonXhr = new XhrCtor();
    jsonXhr.responseType = 'json';
    jsonXhr.response = { rows: Array.from({ length: 50_000 }, (_, i) => ({ i, name: `row-${i}` })) };
    jsonXhr.headers.set('content-type', 'application/json');
    jsonXhr.onSend = inst => inst.dispatchEvent(new Event('loadend'));
    jsonXhr.open('GET', 'https://api.example.com/big-json');
    jsonXhr.send();
    const stringifiedLengths = stringify.mock.results.map(r => (typeof r.value === 'string' ? r.value.length : 0));
    stringify.mockRestore();

    expect(encode).not.toHaveBeenCalled();
    expect(Math.max(0, ...stringifiedLengths)).toBeLessThanOrEqual(20_000);

    const entries = hook.getEntries({ includeBodies: true });
    const text = entries.find(e => e.url.endsWith('/big-text'));
    expect(text?.sizeBytes).toBe(big.length);
    expect(text?.responsePreview).toBe('a'.repeat(2_000));
    const json = entries.find(e => e.url.endsWith('/big-json'));
    expect(json?.responsePreview?.startsWith('{"rows":[{"i":0,"name":"row-0"},{"i":1,')).toBe(true);
    expect(json?.responsePreview?.length).toBe(2_000);
  });

  it('boundedJsonPrefix matches the prefix of JSON.stringify for JSON values at every cap', () => {
    const values: unknown[] = [
      null,
      42,
      Number.NaN,
      'plain',
      'emoji 😀 and "quotes"\n',
      [],
      {},
      [1, undefined, () => 1, 'x', [null, [true]]],
      { a: 1, skip: undefined, fn: () => 1, b: { c: ['d', { e: 'f😀g' }] }, '': 'empty-key', 'k"q': 2 },
      { long: 'L'.repeat(500), list: Array.from({ length: 40 }, (_, i) => ({ i })) }
    ];
    for (const value of values) {
      const full = JSON.stringify(value);
      for (const cap of [1, 2, 3, 7, 16, 33, 100, 1_000, 10_000]) {
        expect(boundedJsonPrefix(value, cap)).toBe(full.slice(0, cap));
      }
    }
  });
});
