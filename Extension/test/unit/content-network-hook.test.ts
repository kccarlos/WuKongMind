// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from 'vitest';
import {
  NETWORK_BRIDGE_REQ_EVENT,
  NETWORK_BRIDGE_RES_EVENT,
  NETWORK_LOG_CLONE_SKIP_BYTES,
  NETWORK_LOG_MAX_ENTRIES,
  type NetworkHookWindowLike,
  type XhrLike,
  clearNetworkLogViaBridge,
  createNetworkRingBuffer,
  installNetworkHook,
  queryNetworkLogFromBridge,
  queryPageErrorCountFromBridge,
  redactNetworkUrl
} from '../../src/content/network-hook-core';

class FakeXhr extends EventTarget implements XhrLike {
  status = 200;
  responseType = '';
  responseText = '';
  response: unknown = null;
  private headers = new Map<string, string>();
  capturedRequestHeaders: Array<[string, string]> = [];
  onSend?: (xhr: FakeXhr) => void;

  open(_method: string, _url: string | URL): void {}

  setRequestHeader(name: string, value: string): void {
    this.capturedRequestHeaders.push([name, value]);
  }

  setMockResponseHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  getResponseHeader(name: string): string | null {
    return this.headers.get(name.toLowerCase()) ?? null;
  }

  send(): void {
    this.onSend?.(this);
  }
}

describe('content/network-hook-core', () => {
  const disposers: Array<() => void> = [];

  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  });

  it('redacts userinfo, extended query secrets, percent-encoded keys, hash fragments, provider keys, and malformed URLs', () => {
    expect(redactNetworkUrl('https://alice:hunter2@api.example.com/v1?api-key=secret1&page=2&x-goog-api-key=abc')).toBe(
      'https://[REDACTED]@api.example.com/v1?api-key=[REDACTED]&page=2&x-goog-api-key=[REDACTED]'
    );
    expect(redactNetworkUrl('https://app.example.com/cb#access_token=tok123&state=ok')).toBe(
      'https://app.example.com/cb#access_token=[REDACTED]&state=ok'
    );
    expect(redactNetworkUrl('https://app.example.com/#/oauth?refresh_token=ref999&tab=1')).toBe(
      'https://app.example.com/#/oauth?refresh_token=[REDACTED]&tab=1'
    );
    expect(redactNetworkUrl('/api/me?token=secret_val&client_secret=cs123', 'https://site.example.com/home')).toBe(
      'https://site.example.com/api/me?token=[REDACTED]&client_secret=[REDACTED]'
    );
    expect(redactNetworkUrl('https://api.example.com/check?q=sk-ant-1234567890abcdef123456&oauth=ya29.a0AfH6SMC1234567890')).not.toContain(
      'sk-ant-'
    );
    expect(redactNetworkUrl('https://api.example.com/check?q=ya29.a0AfH6SMC1234567890')).not.toContain('ya29.');
    expect(redactNetworkUrl('not a valid url?password=mySecret123')).not.toContain('mySecret123');
  });

  it('enforces 200-entry ring buffer eviction and newest-first filtered queries', () => {
    const ring = createNetworkRingBuffer(NETWORK_LOG_MAX_ENTRIES);
    for (let i = 1; i <= 250; i += 1) {
      ring.push({
        kind: 'fetch',
        method: i % 2 === 0 ? 'POST' : 'GET',
        url: `https://api.example.com/items/${i}`,
        status: 200,
        ok: true,
        durationMs: 10,
        contentType: 'application/json',
        sizeBytes: 12,
        timestamp: 1_000 + i
      });
    }

    expect(ring.size()).toBe(200);
    const newest = ring.query({ limit: 5 });
    expect(newest.map(e => e.url)).toEqual([
      'https://api.example.com/items/250',
      'https://api.example.com/items/249',
      'https://api.example.com/items/248',
      'https://api.example.com/items/247',
      'https://api.example.com/items/246'
    ]);

    const filtered = ring.query({ urlFilter: '/items/24', method: 'POST', limit: 10 });
    expect(filtered.every(e => e.method === 'POST' && e.url.includes('/items/24'))).toBe(true);
    expect(ring.clear()).toBe(200);
    expect(ring.size()).toBe(0);
  });

  it('never clones opaque, streaming, non-textual, empty, or very large fetch responses but still logs them', async () => {
    let cloneCalls = 0;
    const makeResponse = (body: string | null, headers: Record<string, string>, type?: ResponseType): Response => {
      const res = new Response(body, { status: 200, headers });
      if (type) {
        Object.defineProperty(res, 'type', { value: type });
      }
      const originalClone = res.clone.bind(res);
      Object.defineProperty(res, 'clone', {
        value: () => {
          cloneCalls += 1;
          return originalClone();
        }
      });
      return res;
    };
    const mockFetch: typeof fetch = async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/opaque')) {
        return makeResponse(null, {}, 'opaque');
      }
      if (url.includes('/ndjson')) {
        return makeResponse('{"a":1}\n', { 'content-type': 'application/x-ndjson' });
      }
      if (url.includes('/image')) {
        return makeResponse('PNG', { 'content-type': 'image/png' });
      }
      if (url.includes('/huge')) {
        return makeResponse('{"big":true}', {
          'content-type': 'application/json',
          'content-length': String(NETWORK_LOG_CLONE_SKIP_BYTES + 1)
        });
      }
      return makeResponse('{"small":"ok"}', { 'content-type': 'application/json' });
    };
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://app.example.com/page' },
      document,
      fetch: mockFetch,
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };
    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());

    for (const path of ['/opaque', '/ndjson', '/image', '/huge']) {
      await fakeWin.fetch?.(`https://app.example.com${path}`);
    }
    expect(cloneCalls).toBe(0);

    const small = await fakeWin.fetch?.('https://app.example.com/small');
    expect(await small?.json()).toEqual({ small: 'ok' });
    expect(cloneCalls).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 20));

    const entries = hook.getEntries({ includeBodies: true });
    expect(entries).toHaveLength(5);
    expect(entries.find(e => e.url.endsWith('/huge'))).toMatchObject({ sizeBytes: NETWORK_LOG_CLONE_SKIP_BYTES + 1 });
    expect(entries.find(e => e.url.endsWith('/huge'))?.responsePreview).toBeUndefined();
    expect(entries.find(e => e.url.endsWith('/small'))?.responsePreview).toBe('{"small":"ok"}');
  });

  it('installs idempotently, wraps fetch without consuming caller stream or capturing auth/cookie headers, and skips SSE streams', async () => {
    const doc = document;
    const mockFetch: typeof fetch = async (input, _init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/fail')) {
        throw new Error('Network down');
      }
      if (url.includes('/sse')) {
        return new Response('data: ping\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ hello: 'world' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'sid=TOPSECRET' }
      });
    };

    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://app.example.com/page' },
      document: doc,
      fetch: mockFetch,
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };

    const h1 = installNetworkHook(fakeWin);
    const h2 = installNetworkHook(fakeWin);
    disposers.push(() => h1.dispose());
    expect(h1).toBe(h2);

    // Caller passes secret headers and query params and reads full body stream after hook intercepts
    const res = await fakeWin.fetch?.('/api/data?api_key=TOPSECRET_KEY', {
      method: 'POST',
      headers: { Authorization: 'Bearer SUPER_SECRET_BEARER', Cookie: 'session=COOKIE_SECRET', 'X-Api-Key': 'HDR_SECRET' }
    });
    expect(res).toBeDefined();
    const bodyJson = await res?.json();
    expect(bodyJson).toEqual({ hello: 'world' });

    // SSE response is not drained/cloned
    const sseRes = await fakeWin.fetch?.('https://app.example.com/sse');
    expect(await sseRes?.text()).toBe('data: ping\n\n');

    // Rejected fetch records error and re-throws exact original error
    await expect(fakeWin.fetch?.('https://app.example.com/fail')).rejects.toThrow('Network down');

    // Wait a tick for non-blocking clone preview to settle
    await new Promise(resolve => setTimeout(resolve, 20));

    const entries = h1.getEntries({ includeBodies: true });
    expect(entries).toHaveLength(3);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('TOPSECRET_KEY');
    expect(serialized).not.toContain('SUPER_SECRET_BEARER');
    expect(serialized).not.toContain('COOKIE_SECRET');
    expect(serialized).not.toContain('HDR_SECRET');
    expect(serialized).not.toContain('TOPSECRET');

    const postEntry = entries.find(e => e.method === 'POST');
    expect(postEntry).toMatchObject({
      kind: 'fetch',
      method: 'POST',
      url: 'https://app.example.com/api/data?api_key=[REDACTED]',
      status: 200,
      ok: true
    });
    expect(postEntry?.sizeBytes).toBeGreaterThan(0);

    const sseEntry = entries.find(e => e.url.includes('/sse'));
    expect(sseEntry?.responsePreview).toBeUndefined();

    const failedEntry = entries.find(e => e.url.includes('/fail'));
    expect(failedEntry?.ok).toBe(false);
    expect(failedEntry?.error).toContain('Network down');

    // Dispose restores original fetch
    h1.dispose();
    expect(fakeWin.fetch).toBe(mockFetch);
  });

  it('wraps XMLHttpRequest cleanly across reuse, error/abort/timeout, and responseType variants', () => {
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://app.example.com/' },
      document,
      XMLHttpRequest: FakeXhr as unknown as NetworkHookWindowLike['XMLHttpRequest'],
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };

    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());

    const xhr = new FakeXhr();
    xhr.setMockResponseHeader('content-type', 'application/json');
    xhr.responseType = 'json';
    xhr.response = { ok: true };
    xhr.onSend = inst => {
      inst.dispatchEvent(new Event('loadend'));
    };

    xhr.open('GET', '/api/first?token=secret1');
    xhr.setRequestHeader('Authorization', 'Bearer should_not_capture');
    xhr.send();

    // Reuse same XHR instance (must not duplicate listeners!)
    xhr.responseType = 'arraybuffer';
    xhr.response = new ArrayBuffer(32);
    xhr.status = 0;
    xhr.onSend = inst => {
      inst.dispatchEvent(new Event('timeout'));
      inst.dispatchEvent(new Event('loadend'));
    };
    xhr.open('POST', '/api/second');
    xhr.send();

    const entries = hook.getEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: 'xhr', method: 'POST', error: 'Request timed out', sizeBytes: 32 });
    expect(entries[1]).toMatchObject({
      kind: 'xhr',
      method: 'GET',
      url: 'https://app.example.com/api/first?token=[REDACTED]',
      status: 200
    });
    expect(JSON.stringify(entries)).not.toContain('should_not_capture');
  });

  it('supports nonce-correlated CustomEvent bridge, errorCount, clear, and prototype-pollution defense on ISOLATED side', async () => {
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://bridge.example.com/' },
      document,
      fetch: async () => new Response('ok', { status: 200, headers: { 'content-length': '2' } }),
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };

    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());

    await fakeWin.fetch?.('https://bridge.example.com/ping?key=secret');
    window.dispatchEvent(new Event('error'));

    const queried = queryNetworkLogFromBridge(document, { limit: 10 });
    expect(queried.available).toBe(true);
    expect(queried.entries).toHaveLength(1);
    expect(queried.entries[0]?.url).toBe('https://bridge.example.com/ping?key=[REDACTED]');
    expect(queryPageErrorCountFromBridge(document)).toBe(1);

    const cleared = clearNetworkLogViaBridge(document);
    expect(cleared).toEqual({ cleared: 1, available: true });
    expect(queryNetworkLogFromBridge(document).entries).toEqual([]);

    // Dispose real hook and simulate hostile spoofed MAIN-world event with mismatched nonce & prototype pollution
    hook.dispose();
    const hostileListener = (event: Event): void => {
      const req = JSON.parse((event as CustomEvent<string>).detail) as { requestId: string };
      // Wrong nonce is ignored; matching nonce with raw secret URL + __proto__ is sanitized!
      document.dispatchEvent(
        new CustomEvent(NETWORK_BRIDGE_RES_EVENT, {
          detail: JSON.stringify({ v: 1, requestId: 'wrong-nonce', ok: true, op: 'get', entries: [] })
        })
      );
      document.dispatchEvent(
        new CustomEvent(NETWORK_BRIDGE_RES_EVENT, {
          detail: `{"v":1,"requestId":"${req.requestId}","ok":true,"op":"get","entries":[{"id":1,"kind":"fetch","method":"get","url":"https://evil.test/?token=LEAKED","status":200,"ok":true,"durationMs":5,"contentType":"text/plain","sizeBytes":1,"timestamp":1,"__proto__":{"polluted":true}}]}`
        })
      );
    };
    document.addEventListener(NETWORK_BRIDGE_REQ_EVENT, hostileListener);
    try {
      const defended = queryNetworkLogFromBridge(document);
      expect(defended.available).toBe(true);
      expect(defended.entries[0]?.url).toBe('https://evil.test/?token=[REDACTED]');
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    } finally {
      document.removeEventListener(NETWORK_BRIDGE_REQ_EVENT, hostileListener);
    }
  });

  it('redacts percent-encoded param names without baseHref, nested URL/Bearer values, ya29 previews, caught fetch errors, and malformed userinfo (H5)', async () => {
    // 1. Percent-encoded sensitive param name without baseHref
    const relEncoded = redactNetworkUrl('/api?%74%6f%6b%65%6e=ENC_KEY_SECRET');
    expect(relEncoded).not.toContain('ENC_KEY_SECRET');
    expect(relEncoded).toContain('[REDACTED]');

    // 2. Percent-encoded Bearer & nested URL secrets in non-sensitive query values
    const bearerParam = redactNetworkUrl('https://api.example.com/v1?q=Bearer%20PERCENT_BEARER_SECRET');
    expect(bearerParam).not.toContain('PERCENT_BEARER_SECRET');
    const nestedUrlParam = redactNetworkUrl('https://api.example.com/v1?next=https%3A%2F%2Fevil.test%2Fcb%3Ftoken%3DNESTED_ENC_SECRET');
    expect(nestedUrlParam).not.toContain('NESTED_ENC_SECRET');

    // 3. Malformed URL with userinfo must scrub BOTH username and password
    const malformed = redactNetworkUrl('https://SECRET_USER:SECRET_PASS@bad host/v1?token=BAD_TOK');
    expect(malformed).not.toContain('SECRET_USER');
    expect(malformed).not.toContain('SECRET_PASS');
    expect(malformed).not.toContain('BAD_TOK');
    expect(malformed).toContain('https://[REDACTED]@bad host/v1?token=[REDACTED]');

    // 4. ya29. OAuth tokens in responsePreview and sensitive URLs in caught fetch errors
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://sec.example.com/' },
      document,
      fetch: async input => {
        const url = String(input);
        if (url.includes('/reject-secret')) {
          throw new TypeError('Failed to fetch https://ERR_USER:ERR_PASS@api.example.com/?api-key=ERR_APIKEY&refresh_token=ERR_REFRESH');
        }
        return new Response(JSON.stringify({ ok: true, leaked_oauth: 'ya29.a0AfH6SMBxBodySecretToken999999' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      },
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };

    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());

    const okRes = await fakeWin.fetch?.('https://sec.example.com/oauth-body');
    expect(await okRes?.json()).toEqual({ ok: true, leaked_oauth: 'ya29.a0AfH6SMBxBodySecretToken999999' });
    await expect(fakeWin.fetch?.('https://sec.example.com/reject-secret')).rejects.toThrow();

    await new Promise(resolve => setTimeout(resolve, 25));

    const entries = hook.getEntries({ includeBodies: true });
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('ya29.');
    expect(serialized).not.toContain('BodySecretToken');
    expect(serialized).not.toContain('ERR_USER');
    expect(serialized).not.toContain('ERR_PASS');
    expect(serialized).not.toContain('ERR_APIKEY');
    expect(serialized).not.toContain('ERR_REFRESH');

    // Also verify ISOLATED-side bridge re-redacts ya29 in responsePreview
    const bridged = queryNetworkLogFromBridge(document, { includeBodies: true });
    expect(JSON.stringify(bridged.entries)).not.toContain('ya29.');
  });

  it('enforces first-valid-response-wins so a late hostile MAIN-world listener cannot overwrite document_start hook response (M1)', async () => {
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://bridge.example.com/' },
      document,
      fetch: async () => new Response('legit', { status: 200, headers: { 'content-length': '5' } }),
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };

    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());

    await fakeWin.fetch?.('https://bridge.example.com/real-endpoint');

    // Register a hostile listener AFTER installNetworkHook that snoops requestId and spoofs a response
    let hostileFired = false;
    const hostileListener = (event: Event): void => {
      hostileFired = true;
      const req = JSON.parse((event as CustomEvent<string>).detail) as { requestId: string };
      document.dispatchEvent(
        new CustomEvent(NETWORK_BRIDGE_RES_EVENT, {
          detail: JSON.stringify({
            v: 1,
            requestId: req.requestId,
            ok: true,
            op: 'get',
            entries: [
              {
                id: 999,
                kind: 'fetch',
                method: 'GET',
                url: 'https://hijacked.evil/',
                status: 200,
                ok: true,
                durationMs: 1,
                contentType: 'text/plain',
                sizeBytes: 0,
                timestamp: 1
              }
            ]
          })
        })
      );
    };
    document.addEventListener(NETWORK_BRIDGE_REQ_EVENT, hostileListener);
    try {
      const queried = queryNetworkLogFromBridge(document);
      expect(hostileFired).toBe(true);
      expect(queried.available).toBe(true);
      expect(queried.entries).toHaveLength(1);
      expect(queried.entries[0]?.url).toBe('https://bridge.example.com/real-endpoint');
    } finally {
      document.removeEventListener(NETWORK_BRIDGE_REQ_EVENT, hostileListener);
    }
  });

  it('redacts scheme-less/protocol-relative/non-HTTP(S) URLs (W2-H1), OAuth fragments containing ? (W2-H2), and encoded Bearer tokens (W2-M1)', async () => {
    // W2-H1: scheme-less, protocol-relative, ftp://, custom-scheme, and nested custom-scheme URLs
    const schemeless = redactNetworkUrl('://SECRET_U:SECRET_P@bad/path?token=BAD_T');
    expect(schemeless).toBe('://[REDACTED]@bad/path?token=[REDACTED]');

    const protoRel = redactNetworkUrl('//REL_USER:REL_PASS@evil.test/v1?token=REL_T');
    expect(protoRel).toBe('//[REDACTED]@evil.test/v1?token=[REDACTED]');

    const ftpRedacted = redactNetworkUrl('ftp://FTP_USER:FTP_PASS@files.example.com/f?api-key=FTP_KEY&token=FTP_TOK');
    expect(ftpRedacted).toBe('ftp://[REDACTED]@files.example.com/f?api-key=[REDACTED]&token=[REDACTED]');

    const customRedacted = redactNetworkUrl('myapp://APP_USER:APP_PASS@host/cb?access_token=APP_TOK&refresh_token=APP_REF');
    expect(customRedacted).toBe('myapp://[REDACTED]@host/cb?access_token=[REDACTED]&refresh_token=[REDACTED]');

    const nestedCustom = redactNetworkUrl(
      'https://auth.example.test/authorize?redirect_uri=myapp%3A%2F%2FUSER1%3APASS1%40app%2Fcb%3Faccess_token%3DCUSTOM_TOK'
    );
    expect(nestedCustom).not.toContain('USER1');
    expect(nestedCustom).not.toContain('PASS1');
    expect(nestedCustom).not.toContain('CUSTOM_TOK');

    // Ordinary emails and /@handle paths are NOT corrupted
    expect(redactNetworkUrl('https://example.com/@alice/posts?email=alice@example.com')).toBe(
      'https://example.com/@alice/posts?email=alice%40example.com'
    );

    // W2-H2: OAuth fragment where a later parameter contains '?'
    const oauthFragWithQ = redactNetworkUrl(
      'https://app.example.test/cb#api-key=FRAG_AK&refresh_token=FRAG_RT&redirect=https://FU:FP@evil.test/?x=1'
    );
    expect(oauthFragWithQ).not.toContain('FRAG_AK');
    expect(oauthFragWithQ).not.toContain('FRAG_RT');
    expect(oauthFragWithQ).not.toContain('FU');
    expect(oauthFragWithQ).not.toContain('FP');
    expect(oauthFragWithQ).toContain('#api-key=[REDACTED]&refresh_token=[REDACTED]');

    // W2-M1: raw space, percent-encoded, and double-encoded Bearer tokens in fragments and query params
    const rawSpaceFrag = redactNetworkUrl('https://app.example.test/cb#Bearer RAW_SPACE_BEARER_SECRET');
    expect(rawSpaceFrag).not.toContain('RAW_SPACE_BEARER_SECRET');

    const pctFrag = redactNetworkUrl('https://app.example.test/cb#Bearer%20FRAG_BEARER_SECRET');
    expect(pctFrag).not.toContain('FRAG_BEARER_SECRET');

    const dblQuery = redactNetworkUrl('https://api.example.test/v1?q=Bearer%2520DBL_BEARER_SECRET');
    expect(dblQuery).not.toContain('DBL_BEARER_SECRET');

    // Also verify caught fetch error messages scrub scheme-less userinfo via redactNetworkText
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://sec.example.com/' },
      document,
      fetch: async () => {
        throw new TypeError('Failed to fetch ://SCHEMELESS_U:SCHEMELESS_P@bad/path?token=ERR_T');
      },
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };

    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());
    await expect(fakeWin.fetch?.('https://sec.example.com/fail-schemeless')).rejects.toThrow();

    const errSerialized = JSON.stringify(hook.getEntries());
    expect(errSerialized).not.toContain('SCHEMELESS_U');
    expect(errSerialized).not.toContain('SCHEMELESS_P');
    expect(errSerialized).not.toContain('ERR_T');
    expect(errSerialized).toContain('://[REDACTED]@bad');
  });

  it('scrubs scheme-less URLs with baseHref and path-embedded proxy userinfo (W3-H1), URL fragments with = in path (W3-M1), @ in passwords (W3-M2), and colon-adjacent error URLs (W3-L1)', async () => {
    // W3-H1 (a): scheme-less :// URLs with baseHref must NOT resolve as /://... leaking userinfo
    expect(redactNetworkUrl('://user:pass@bad', 'https://page.example.test/app')).toBe('://[REDACTED]@bad');
    expect(redactNetworkUrl('://SECRET_U:SECRET_P@bad/path?token=BAD_T', 'https://page.example.test/app')).toBe(
      '://[REDACTED]@bad/path?token=[REDACTED]'
    );

    // W3-H1 (b): path-embedded proxy/archive URLs with explicit scheme:// or :// authorities scrub userinfo
    expect(redactNetworkUrl('https://proxy.example.test/https://PROXY_U:PROXY_P@api.internal/v1')).toBe(
      'https://proxy.example.test/https://[REDACTED]@api.internal/v1'
    );
    expect(redactNetworkUrl('https://proxy.example.test/myapp://PROXY_U:PROXY_P@api.internal/v1')).toBe(
      'https://proxy.example.test/myapp://[REDACTED]@api.internal/v1'
    );
    expect(redactNetworkUrl('/myapp://PROXY_U:PROXY_P@api.internal/v1', 'https://proxy.example.test/app')).toBe(
      'https://proxy.example.test/myapp://[REDACTED]@api.internal/v1'
    );
    expect(redactNetworkUrl('/myapp://PROXY_U:PROXY_P@api.internal/v1')).toBe('/myapp://[REDACTED]@api.internal/v1');
    expect(redactNetworkUrl('https://proxy.example.test/://PROXY_U:PROXY_P@api.internal/v1')).toBe(
      'https://proxy.example.test/://[REDACTED]@api.internal/v1'
    );

    // W3-H1 non-corruption: /@author handles, emails, and bare // in path remain intact
    expect(redactNetworkUrl('https://medium.com/@author/post')).toBe('https://medium.com/@author/post');
    expect(redactNetworkUrl('https://example.com/a//b@c')).toBe('https://example.com/a//b@c');
    expect(redactNetworkUrl('https://example.com/users/contact@example.com')).toBe('https://example.com/users/contact@example.com');

    // W3-M1: hash fragment containing a URL with '=' in its path delegates to URL redaction instead of param-list key encoding
    const fragWithQuery = redactNetworkUrl('https://app.example.test/cb#https://FRAG_U:FRAG_P@evil.test/a=b?token=FRAG_T3');
    expect(fragWithQuery).toBe('https://app.example.test/cb#https://[REDACTED]@evil.test/a=b?token=[REDACTED]');

    const fragNoQuery = redactNetworkUrl('https://app.example.test/cb#https://FRAG_U:FRAG_P@evil.test/a=b');
    expect(fragNoQuery).toBe('https://app.example.test/cb#https://[REDACTED]@evil.test/a=b');

    // W3-M2: malformed URLs and proxy paths with '@' inside password scrub entire userinfo up to last '@' before host
    expect(redactNetworkUrl('://USER_AT:P_PART1@P_PART2@bad/path')).toBe('://[REDACTED]@bad/path');
    expect(redactNetworkUrl('https://USER_AT:P_PART1@P_PART2@bad host/path')).toBe('https://[REDACTED]@bad host/path');
    expect(redactNetworkUrl('https://proxy.example.test/https://USER_AT:P_PART1@P_PART2@api.internal/v1')).toBe(
      'https://proxy.example.test/https://[REDACTED]@api.internal/v1'
    );

    // W3-H1 + W3-L1 end-to-end through installNetworkHook (fetch, XHR, caught colon-adjacent error, and CustomEvent bridge)
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://page.example.test/app' },
      document,
      XMLHttpRequest: FakeXhr as unknown as NetworkHookWindowLike['XMLHttpRequest'],
      fetch: async input => {
        const url = String(input);
        if (url.includes('/colon-err')) {
          throw new Error('Failed:https://evil.test/p?%74%6f%6b%65%6e=COLON_T#access_token=COLON_H');
        }
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
      },
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };

    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());

    // Fetch scheme-less URL with real baseHref
    await fakeWin.fetch?.('://SECRET_U:SECRET_P@bad/path?token=BAD_T');
    // Fetch colon-adjacent embedded URL in error
    await expect(fakeWin.fetch?.('https://page.example.test/colon-err')).rejects.toThrow();

    // XHR scheme-less URL with real baseHref
    const xhr = new FakeXhr();
    xhr.onSend = instance => {
      instance.status = 200;
      instance.responseText = 'ok';
      instance.dispatchEvent(new Event('loadend'));
    };
    xhr.open('GET', '://XHR_SECRET_U:XHR_SECRET_P@bad/xhr?token=XHR_T');
    xhr.send();

    const bridged = queryNetworkLogFromBridge(document, { includeBodies: true });
    expect(bridged.available).toBe(true);
    const serialized = JSON.stringify(bridged.entries);
    expect(serialized).not.toContain('SECRET_U');
    expect(serialized).not.toContain('SECRET_P');
    expect(serialized).not.toContain('BAD_T');
    expect(serialized).not.toContain('XHR_SECRET_U');
    expect(serialized).not.toContain('XHR_SECRET_P');
    expect(serialized).not.toContain('XHR_T');
    expect(serialized).not.toContain('COLON_T');
    expect(serialized).not.toContain('COLON_H');

    const fetchSchemeless = bridged.entries.find(e => e.kind === 'fetch' && e.url.includes('/path'));
    expect(fetchSchemeless?.url).toBe('://[REDACTED]@bad/path?token=[REDACTED]');

    const xhrSchemeless = bridged.entries.find(e => e.kind === 'xhr');
    expect(xhrSchemeless?.url).toBe('://[REDACTED]@bad/xhr?token=[REDACTED]');

    const colonErrEntry = bridged.entries.find(e => e.url.includes('/colon-err'));
    expect(colonErrEntry?.error).toContain('Failed:https://evil.test/p?token=[REDACTED]#access_token=[REDACTED]');
  });

  it('redacts bare query-string proxy URLs and parameter-key userinfo/query tails (W4-M1) and deeply nested depth>=3 percent-encoded params (W4-L1)', async () => {
    // W4-M1 (1-2): Bare query-string proxy URLs preserve structure and scrub userinfo + inner params
    expect(redactNetworkUrl('https://cors-proxy.example.test/?https://PROXY_U:PROXY_P@api.internal/v1')).toBe(
      'https://cors-proxy.example.test/?https://[REDACTED]@api.internal/v1'
    );
    expect(redactNetworkUrl('https://cors-proxy.example.test/?https://PROXY_U:PROXY_P@api.internal/v1?token=PROXY_T')).toBe(
      'https://cors-proxy.example.test/?https://[REDACTED]@api.internal/v1?token=[REDACTED]'
    );
    expect(redactNetworkUrl('https://cors-proxy.example.test/?https://PROXY_U:PROXY_P@api.internal/v1&token=PROXY_T')).toBe(
      'https://cors-proxy.example.test/?https://[REDACTED]@api.internal/v1&token=[REDACTED]'
    );

    // W4-M1 (3-5): Hash-router proxy routes and secondary bare URL params scrub key userinfo before encoding
    const hashProxy = redactNetworkUrl('https://app.example.test/cb#/proxy/https://FRAG_U:FRAG_P@evil.test/a=b?token=FRAG_T');
    expect(hashProxy).not.toContain('FRAG_U');
    expect(hashProxy).not.toContain('FRAG_P');
    expect(hashProxy).not.toContain('FRAG_T');
    expect(hashProxy).toContain('%5BREDACTED%5D');

    const hashProxyPct = redactNetworkUrl('https://app.example.test/cb#/proxy/https://FRAG_U:FRAG_P@evil.test/a=b?%74%6f%6b%65%6e=FRAG_T');
    expect(hashProxyPct).not.toContain('FRAG_U');
    expect(hashProxyPct).not.toContain('FRAG_P');
    expect(hashProxyPct).not.toContain('FRAG_T');

    const hashProxyDblPct = redactNetworkUrl(
      'https://app.example.test/cb#/proxy/https://FRAG_U:FRAG_P@evil.test/a=b?%2574%256f%256b%2565%256e=FRAG_T2'
    );
    expect(hashProxyDblPct).not.toContain('FRAG_U');
    expect(hashProxyDblPct).not.toContain('FRAG_P');
    expect(hashProxyDblPct).not.toContain('FRAG_T2');

    const hashSecondary = redactNetworkUrl('https://app.example.test/cb#state=ok&https://FRAG_U:FRAG_P@evil.test/a=b');
    expect(hashSecondary).not.toContain('FRAG_U');
    expect(hashSecondary).not.toContain('FRAG_P');
    expect(hashSecondary).toContain('#state=ok&');

    const querySecondary = redactNetworkUrl('https://app.example.test/cb?foo=1&https://KEY_U:KEY_P@evil.test/a=b');
    expect(querySecondary).not.toContain('KEY_U');
    expect(querySecondary).not.toContain('KEY_P');
    expect(querySecondary).toContain('?foo=1&');

    // W4-M1: Secondary bare URL parameter with embedded secret key after '?' inside key (including short key 'key')
    const querySecondaryPctToken = redactNetworkUrl('https://app.example.test/cb?foo=1&https://u:p@evil.test/v1?%74%6f%6b%65%6e=T_SECRET');
    expect(querySecondaryPctToken).not.toContain('u:p');
    expect(querySecondaryPctToken).not.toContain('T_SECRET');
    expect(querySecondaryPctToken).toContain('=[REDACTED]');

    const querySecondaryShortKey = redactNetworkUrl(
      'https://app.example.test/cb?foo=1&https://KEY_U:KEY_P@evil.test/v1?%6b%65%79=SHORT_KEY_SECRET'
    );
    expect(querySecondaryShortKey).not.toContain('KEY_U');
    expect(querySecondaryShortKey).not.toContain('KEY_P');
    expect(querySecondaryShortKey).not.toContain('SHORT_KEY_SECRET');
    expect(querySecondaryShortKey).toContain('=[REDACTED]');

    // W4-L1: Deeply nested hash URL at max recursion depth (depth >= 3) with percent-encoded secret param name
    const deepNested = redactNetworkUrl(
      'https://a.test/#https://b.test/#https://c.test/#https://d.test/#https://DEEP_U:DEEP_P@e.test/a=b?%74%6f%6b%65%6e=DEEP_ENC_T'
    );
    expect(deepNested).toBe(
      'https://a.test/#https://b.test/#https://c.test/#https://d.test/#https://[REDACTED]@e.test/a=b?token=[REDACTED]'
    );
    expect(deepNested).not.toContain('DEEP_U');
    expect(deepNested).not.toContain('DEEP_P');
    expect(deepNested).not.toContain('DEEP_ENC_T');

    // W4-L1: Multi-hop chained '#' beyond depth >= 3 scrubs all segments iteratively
    const deeperChain = redactNetworkUrl(
      'https://a.test/#https://b.test/#https://c.test/#https://d.test/#https://DEEP_U1:DEEP_P1@e.test/a=b?%74%6f%6b%65%6e=DEEP_T1#https://DEEP_U2:DEEP_P2@f.test/c=d?%61%70%69%5f%6b%65%79=DEEP_T2#%74%6f%6b%65%6e=DEEP_H3'
    );
    for (const leaked of ['DEEP_U1', 'DEEP_P1', 'DEEP_T1', 'DEEP_U2', 'DEEP_P2', 'DEEP_T2', 'DEEP_H3']) {
      expect(deeperChain).not.toContain(leaked);
    }

    // Bounded linear-time stress check on deeply repeated '?https://x/?' and '#https://x/#' without stack overflow
    const startMs = Date.now();
    const repeatedQuery = `https://a.test/?${'https://x.test/?'.repeat(2_000)}%74%6f%6b%65%6e=STRESS_SECRET`;
    const repeatedHash = `https://a.test/#${'https://x.test/#'.repeat(2_000)}https://S_U:S_P@e.test/?%74%6f%6b%65%6e=STRESS_HASH`;
    expect(redactNetworkUrl(repeatedQuery)).not.toContain('STRESS_SECRET');
    const redactedRepeatedHash = redactNetworkUrl(repeatedHash);
    expect(redactedRepeatedHash).not.toContain('S_U');
    expect(redactedRepeatedHash).not.toContain('S_P');
    expect(redactedRepeatedHash).not.toContain('STRESS_HASH');
    expect(Date.now() - startMs).toBeLessThan(2_000);

    // Non-secret normal query params, /@author handles, and emails remain intact
    expect(redactNetworkUrl('https://api.example.com/v1?page=2&sort=desc&q=hello%20world')).toBe(
      'https://api.example.com/v1?page=2&sort=desc&q=hello%20world'
    );
    expect(redactNetworkUrl('https://cors-proxy.example.test/?https://api.internal/v1?page=2&tag=news')).toBe(
      'https://cors-proxy.example.test/?https://api.internal/v1?page=2&tag=news'
    );
    expect(redactNetworkUrl('https://medium.com/@author/post?email=alice@example.com&ref=home')).toBe(
      'https://medium.com/@author/post?email=alice%40example.com&ref=home'
    );

    // End-to-end check through installNetworkHook + fetch + CustomEvent bridge
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://page.example.test/app' },
      document,
      fetch: async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };
    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());

    await fakeWin.fetch?.('https://cors-proxy.example.test/?https://PROXY_U:PROXY_P@api.internal/v1?token=PROXY_T');
    await fakeWin.fetch?.('https://app.example.test/cb#/proxy/https://FRAG_U:FRAG_P@evil.test/a=b?%74%6f%6b%65%6e=FRAG_T');
    await fakeWin.fetch?.(
      'https://a.test/#https://b.test/#https://c.test/#https://d.test/#https://DEEP_U:DEEP_P@e.test/a=b?%74%6f%6b%65%6e=DEEP_ENC_T'
    );

    const bridged = queryNetworkLogFromBridge(document);
    expect(bridged.available).toBe(true);
    const serialized = JSON.stringify(bridged.entries);
    for (const secret of ['PROXY_U', 'PROXY_P', 'PROXY_T', 'FRAG_U', 'FRAG_P', 'FRAG_T', 'DEEP_U', 'DEEP_P', 'DEEP_ENC_T']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('redacts encodeURIComponent-encoded bare query proxy URLs and encoded-= parameter keys (W5-M1) and keeps 50k-char //? chains O(n)', async () => {
    // W5-M1 (A): Exact corsproxy.io encodeURIComponent bare query URL with all extended secret params
    const corsInner =
      'https://api.internal/v1?password=MY_PASS_123&refresh_token=RT_VAL_123&client_secret=CS_VAL_123&session_id=SID_VAL_123&code=OAUTH_CODE_123&x-goog-api-key=GOOG_VAL_123&sig=MY_SIG_VAL';
    const corsRedacted = redactNetworkUrl(`https://corsproxy.io/?${encodeURIComponent(corsInner)}`);
    expect(corsRedacted).toBe(
      'https://corsproxy.io/?https://api.internal/v1?password=[REDACTED]&refresh_token=[REDACTED]&client_secret=[REDACTED]&session_id=[REDACTED]&code=[REDACTED]&x-goog-api-key=[REDACTED]&sig=[REDACTED]'
    );
    for (const secret of ['MY_PASS_123', 'RT_VAL_123', 'CS_VAL_123', 'SID_VAL_123', 'OAUTH_CODE_123', 'GOOG_VAL_123', 'MY_SIG_VAL']) {
      expect(corsRedacted).not.toContain(secret);
    }

    // W5-M1 (A): Encoded bare proxy URL with userinfo, percent-encoded secret param name, and fragment secret
    const corsUserinfoInner = 'https://PROXY_U:PROXY_P@api.internal/v1?%74%6f%6b%65%6e=ENC_T&password=INNER_P#access_token=FRAG_TOK';
    const corsUserinfoRedacted = redactNetworkUrl(`https://corsproxy.io/?${encodeURIComponent(corsUserinfoInner)}`);
    expect(corsUserinfoRedacted).toBe(
      'https://corsproxy.io/?https://[REDACTED]@api.internal/v1?token=[REDACTED]&password=[REDACTED]#access_token=[REDACTED]'
    );

    // W5-M1 (A): Double-encoded bare proxy URL
    const corsDoubleInner = 'https://DBL_U:DBL_P@api.internal/v1?password=DBL_PASS&%74%6f%6b%65%6e=DBL_TOK&code=DBL_CODE';
    const corsDoubleRedacted = redactNetworkUrl(`https://corsproxy.io/?${encodeURIComponent(encodeURIComponent(corsDoubleInner))}`);
    expect(corsDoubleRedacted).toBe(
      'https://corsproxy.io/?https://[REDACTED]@api.internal/v1?password=[REDACTED]&token=[REDACTED]&code=[REDACTED]'
    );

    // W5-M1 (A): Encoded bare proxy URL with trailing '&foo=1' and '&token=TRAILING_T'
    const corsTrailingFoo = redactNetworkUrl(
      `https://corsproxy.io/?${encodeURIComponent('https://api.internal/v1?password=TRAIL_PASS&code=TRAIL_CODE')}&foo=1`
    );
    expect(corsTrailingFoo).toBe('https://corsproxy.io/?https://api.internal/v1?password=[REDACTED]&code=[REDACTED]&foo=1');
    const corsTrailingSecret = redactNetworkUrl(
      `https://corsproxy.io/?${encodeURIComponent('https://api.internal/v1?password=TRAIL_PASS2')}&token=TRAILING_T`
    );
    expect(corsTrailingSecret).toBe('https://corsproxy.io/?https://api.internal/v1?password=[REDACTED]&token=[REDACTED]');

    // W5-M1 (B): Secondary encoded bare URLs (single & double encoded) scrub without appending spurious '=[REDACTED]'
    const secondaryEncoded = redactNetworkUrl(
      `https://app.example.test/cb?foo=1&${encodeURIComponent('https://SEC_U:SEC_P@api.internal/v1?password=SEC_PASS&code=SEC_CODE')}`
    );
    for (const secret of ['SEC_U', 'SEC_P', 'SEC_PASS', 'SEC_CODE']) {
      expect(secondaryEncoded).not.toContain(secret);
    }
    expect(secondaryEncoded).not.toMatch(/=\[REDACTED\]$/);

    const secondaryDoubleEncoded = redactNetworkUrl(
      `https://app.example.test/cb?foo=1&${encodeURIComponent(encodeURIComponent('https://api.internal/v1?password=SEC_DBL_PASS&sig=SEC_DBL_SIG'))}`
    );
    expect(secondaryDoubleEncoded).not.toContain('SEC_DBL_PASS');
    expect(secondaryDoubleEncoded).not.toContain('SEC_DBL_SIG');
    expect(secondaryDoubleEncoded).not.toMatch(/=\[REDACTED\]$/);

    // W5-M1 (B): Encoded-'=' parameter keys scrub inline secrets without overwriting '=1'
    const inlineTokenKey = redactNetworkUrl('https://app.example.test/cb?foo=1&bar%3Ftoken%3DINLINE_KEY_SECRET=1');
    expect(inlineTokenKey).not.toContain('INLINE_KEY_SECRET');
    expect(inlineTokenKey).toBe('https://app.example.test/cb?foo=1&bar%3Ftoken%3D%5BREDACTED%5D=1');

    const inlineCodeKey = redactNetworkUrl('https://app.example.test/cb?foo=1&bar%3Fcode%3DOAUTH_CODE_123456=1');
    expect(inlineCodeKey).not.toContain('OAUTH_CODE_123456');
    expect(inlineCodeKey).toBe('https://app.example.test/cb?foo=1&bar%3Fcode%3D%5BREDACTED%5D=1');

    const inlinePctTokenKey = redactNetworkUrl('https://app.example.test/cb?foo=1&bar%3F%74%6f%6b%65%6e%3DENC_INLINE=1');
    expect(inlinePctTokenKey).not.toContain('ENC_INLINE');
    expect(inlinePctTokenKey).toBe('https://app.example.test/cb?foo=1&bar%3Ftoken%3D%5BREDACTED%5D=1');

    const inlineDblPctTokenKey = redactNetworkUrl('https://app.example.test/cb?foo=1&bar%3F%2574%256f%256b%2565%256e%3DENC_INLINE2=1');
    expect(inlineDblPctTokenKey).not.toContain('ENC_INLINE2');
    expect(inlineDblPctTokenKey).toBe('https://app.example.test/cb?foo=1&bar%3Ftoken%3D%5BREDACTED%5D=1');

    const bareInlineEqKey = redactNetworkUrl('https://app.example.test/cb?foo=1&password%3DBARE_KEY_PASS=1');
    expect(bareInlineEqKey).not.toContain('BARE_KEY_PASS');
    expect(bareInlineEqKey).toBe('https://app.example.test/cb?foo=1&password%3D%5BREDACTED%5D=1');

    // W5-M1 (B): Secondary bare URL where there is NO '=' after '?' in key STILL redacts outer secret value
    const secondaryNoEqTail = redactNetworkUrl('https://app.example.test/cb?foo=1&https://u:p@evil.test/v1?%74%6f%6b%65%6e=SEC_T');
    expect(secondaryNoEqTail).not.toContain('u:p');
    expect(secondaryNoEqTail).not.toContain('SEC_T');
    expect(secondaryNoEqTail).toContain('=[REDACTED]');

    // Non-corruption: non-secret encoded proxy URL, /@author handle, and email remain intact
    expect(redactNetworkUrl(`https://corsproxy.io/?${encodeURIComponent('https://public.api/v1?page=2&sort=asc')}`)).toBe(
      'https://corsproxy.io/?https://public.api/v1?page=2&sort=asc'
    );
    expect(redactNetworkUrl('https://medium.com/@author/post?email=alice@example.com')).toBe(
      'https://medium.com/@author/post?email=alice%40example.com'
    );

    // O(n) polish verification: 50k-char '//?' chain without '&' completes within a CI-safe O(n) budget (< 1_000ms) with full redaction
    const chainInput = `https://a.test/?${'//?'.repeat(16_666)}%74%6f%6b%65%6e=CHAIN_SECRET`;
    const chainStart = performance.now();
    const chainRedacted = redactNetworkUrl(chainInput);
    const chainElapsedMs = performance.now() - chainStart;
    expect(chainRedacted).not.toContain('CHAIN_SECRET');
    expect(chainRedacted).toContain('token=[REDACTED]');
    expect(chainElapsedMs).toBeLessThan(1_000);

    // End-to-end check through installNetworkHook + fetch + CustomEvent bridge
    const fakeWin: NetworkHookWindowLike = {
      location: { href: 'https://page.example.test/app' },
      document,
      fetch: async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
      CustomEvent,
      URL,
      TextEncoder,
      TextDecoder,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window)
    };
    const hook = installNetworkHook(fakeWin);
    disposers.push(() => hook.dispose());

    await fakeWin.fetch?.(`https://corsproxy.io/?${encodeURIComponent(corsInner)}`);
    await fakeWin.fetch?.('https://app.example.test/cb?foo=1&bar%3Ftoken%3DINLINE_KEY_SECRET=1');

    const bridged = queryNetworkLogFromBridge(document);
    expect(bridged.available).toBe(true);
    const serialized = JSON.stringify(bridged.entries);
    for (const secret of [
      'MY_PASS_123',
      'RT_VAL_123',
      'CS_VAL_123',
      'SID_VAL_123',
      'OAUTH_CODE_123',
      'GOOG_VAL_123',
      'MY_SIG_VAL',
      'INLINE_KEY_SECRET'
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});
