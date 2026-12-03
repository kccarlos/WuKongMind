// Unit tests for keeping the DNR redirect guard's session rules away from unrelated extension traffic:
// direct-first GET/HEAD, guarded retry only on redirects, a capped guard window, and Authorization stripping only
// when the guarded request carries it.

import { describe, expect, it, vi } from 'vitest';
import {
  buildGmXhrRedirectRules,
  buildHttpClientRedirectRules,
  fetchWithRedirectGuard,
  GM_XHR_STRIP_CROSS_SITE_RULE_ID,
  GUARDED_REDIRECT_TIMEOUT_MESSAGE,
  HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID
} from '@/background/dnr-redirect-guard';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const RULE: chrome.declarativeNetRequest.Rule = {
  id: HTTP_CLIENT_STRIP_CROSS_SITE_RULE_ID,
  priority: 30,
  action: { type: 'block' },
  condition: { initiatorDomains: [EXT_ID] }
};

function makeDnr() {
  const calls: chrome.declarativeNetRequest.UpdateRuleOptions[] = [];
  return {
    calls,
    dnr: {
      updateSessionRules: vi.fn(async (opts: chrome.declarativeNetRequest.UpdateRuleOptions) => {
        calls.push(opts);
      })
    }
  };
}

describe('fetchWithRedirectGuard', () => {
  it('answers a non-redirecting GET directly without installing any session rule', async () => {
    const { dnr, calls } = makeDnr();
    const fetchOnce = vi.fn(async (_redirect: RequestRedirect) => new Response('ok', { status: 200 }));
    const res = await fetchWithRedirectGuard({ method: 'GET', rules: [RULE], dnr, extensionId: EXT_ID, fetchOnce });
    expect(res.status).toBe(200);
    expect(fetchOnce).toHaveBeenCalledTimes(1);
    expect(fetchOnce.mock.calls[0]?.[0]).toBe('error');
    expect(calls).toEqual([]);
  });

  it('repeats a redirecting GET under the rules and removes them once headers arrive', async () => {
    const { dnr, calls } = makeDnr();
    const fetchOnce = vi.fn(async (redirect: RequestRedirect) => {
      if (redirect === 'error') {
        throw new TypeError('Failed to fetch');
      }
      expect(calls.at(-1)?.addRules).toEqual([RULE]);
      return new Response('ok', { status: 200 });
    });
    await fetchWithRedirectGuard({ method: 'GET', rules: [RULE], dnr, extensionId: EXT_ID, fetchOnce });
    expect(fetchOnce.mock.calls.map(call => call[0])).toEqual(['error', 'follow']);
    expect(calls.at(-1)).toEqual({ removeRuleIds: [RULE.id] });
  });

  it('sends non-idempotent methods once, under the rules', async () => {
    const { dnr, calls } = makeDnr();
    const fetchOnce = vi.fn(async (_redirect: RequestRedirect) => new Response('ok', { status: 201 }));
    await fetchWithRedirectGuard({ method: 'post', rules: [RULE], dnr, extensionId: EXT_ID, fetchOnce });
    expect(fetchOnce).toHaveBeenCalledTimes(1);
    expect(fetchOnce.mock.calls[0]?.[0]).toBe('follow');
    expect(calls).toHaveLength(2);
  });

  it('does not retry when the caller aborted, or on non-network errors', async () => {
    const { dnr, calls } = makeDnr();
    const controller = new AbortController();
    const aborting = vi.fn(async () => {
      controller.abort();
      throw new TypeError('Failed to fetch');
    });
    await expect(
      fetchWithRedirectGuard({ method: 'GET', rules: [RULE], dnr, extensionId: EXT_ID, signal: controller.signal, fetchOnce: aborting })
    ).rejects.toThrow(TypeError);
    expect(aborting).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(fetchWithRedirectGuard({ method: 'GET', rules: [RULE], dnr, extensionId: EXT_ID, fetchOnce: failing })).rejects.toThrow(
      'boom'
    );
    expect(failing).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });

  it('caps how long the rules stay installed for a slow redirect chain', async () => {
    const { dnr, calls } = makeDnr();
    const fetchOnce = vi.fn(
      (redirect: RequestRedirect, signal: AbortSignal | undefined) =>
        new Promise<Response>((_resolve, reject) => {
          if (redirect === 'error') {
            reject(new TypeError('Failed to fetch'));
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason));
        })
    );
    await expect(
      fetchWithRedirectGuard({ method: 'GET', rules: [RULE], dnr, extensionId: EXT_ID, windowMs: 20, fetchOnce })
    ).rejects.toThrow(GUARDED_REDIRECT_TIMEOUT_MESSAGE);
    expect(calls.at(-1)).toEqual({ removeRuleIds: [RULE.id] });
  });
});

describe('credential-stripping rules only strip Authorization when the guarded request has it', () => {
  const headerNames = (rule: chrome.declarativeNetRequest.Rule | undefined): string[] =>
    (rule?.action.requestHeaders ?? []).map(header => header.header);

  it('http client', () => {
    const cookiesOnly = buildHttpClientRedirectRules({
      extensionId: EXT_ID,
      startUrl: new URL('https://site-a.test/x'),
      startSiteDomain: 'site-a.test',
      stripCredentials: true,
      stripAuthorization: false
    });
    expect(cookiesOnly.ok && headerNames(cookiesOnly.rules[0])).toEqual(['cookie']);
    const withAuth = buildHttpClientRedirectRules({
      extensionId: EXT_ID,
      startUrl: new URL('https://site-a.test/x'),
      startSiteDomain: 'site-a.test',
      stripCredentials: true,
      stripAuthorization: true
    });
    expect(withAuth.ok && headerNames(withAuth.rules[0])).toEqual(['cookie', 'authorization', 'proxy-authorization']);
  });

  it('GM_xmlhttpRequest', () => {
    const base = {
      extensionId: EXT_ID,
      startUrl: new URL('https://public.test/a'),
      pageUrl: 'https://public.test/article',
      connectHosts: ['self'],
      confirmBeforeWrites: false,
      sendCookies: true
    };
    const cookiesOnly = buildGmXhrRedirectRules({ ...base, hasAuthorizationHeader: false });
    const strip = cookiesOnly.ok ? cookiesOnly.rules.find(rule => rule.id === GM_XHR_STRIP_CROSS_SITE_RULE_ID) : undefined;
    expect(headerNames(strip)).toEqual(['cookie']);
    const withAuth = buildGmXhrRedirectRules({ ...base, hasAuthorizationHeader: true });
    const stripAuth = withAuth.ok ? withAuth.rules.find(rule => rule.id === GM_XHR_STRIP_CROSS_SITE_RULE_ID) : undefined;
    expect(headerNames(stripAuth)).toEqual(['cookie', 'authorization', 'proxy-authorization']);
  });
});
