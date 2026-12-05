// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest';
import { NETWORK_BRIDGE_REQ_EVENT, NETWORK_BRIDGE_RES_EVENT, queryNetworkLogFromBridge } from '@/content/network-hook-core';

// The ISOLATED side re-redacts every entry the page bridge returns; `error` goes through the network-hook text patterns.
function redactViaBridge(error: string): string {
  const respond = (event: Event): void => {
    const req = JSON.parse((event as CustomEvent<string>).detail) as { requestId: string };
    const entry = { id: 1, kind: 'fetch', method: 'GET', url: 'https://a.test/', status: 500, error };
    document.dispatchEvent(
      new CustomEvent(NETWORK_BRIDGE_RES_EVENT, {
        detail: JSON.stringify({ v: 1, requestId: req.requestId, ok: true, op: 'get', entries: [entry] })
      })
    );
  };
  document.addEventListener(NETWORK_BRIDGE_REQ_EVENT, respond);
  try {
    return queryNetworkLogFromBridge(document).entries[0]?.error ?? '';
  } finally {
    document.removeEventListener(NETWORK_BRIDGE_REQ_EVENT, respond);
  }
}

describe('network-hook-core text patterns skip only a whole marker', () => {
  it('redacts a secret right after a whole marker', () => {
    const leaks: [string, string][] = [
      ['failed /a?session_id=[REDACTED]abc123', 'abc123'],
      ['failed /a#session_id=[cookie]abc123', 'abc123'],
      ['sent Bearer%20%5BREDACTED%5Dabcdef123', 'abcdef123'],
      ['sent Bearer%20[REDACTED]abcdef123', 'abcdef123'],
      ['via ftp://[REDACTED]pw42@b.test/', 'pw42'],
      ['sent Bearer%20[REDACTED][REDACTED]SECRET99', 'SECRET99'],
      ['sent Bearer+[REDACTED][REDACTED]SECRET99', 'SECRET99'],
      ['sent Bearer%20%5BREDACTED%5D%5BREDACTED%5DSECRET99', 'SECRET99'],
      ['sent Bearer%20[REDACTED]ab ok', 'ab ok']
    ];
    for (const [input, leak] of leaks) {
      const once = redactViaBridge(input);
      expect(once, input).not.toContain(leak);
      expect(redactViaBridge(once), input).toBe(once);
    }
  });

  it('leaves already-redacted values and ordinary text unchanged', () => {
    for (const input of [
      'failed /a?session_id=[REDACTED]&page=2',
      'failed /a?session_id=[REDACTED]',
      'failed "/a?session_id=[REDACTED_API_KEY]"',
      'failed /a#session_id=[REDACTED_COOKIE] now',
      'failed /a?session_id=[cookie] now',
      'sent Bearer%20%5BREDACTED%5D ok',
      'sent Bearer%20%5BREDACTED%5D%5BREDACTED%5D ok',
      // A parsed URL with any userinfo is rebuilt as `[REDACTED]@`, so only that marker round-trips unchanged here.
      'via ftp://[REDACTED]@b.test/ now',
      'Price [REDACTED] list: a=1&b=2, mail user@example.com'
    ]) {
      expect(redactViaBridge(input), input).toBe(input);
      expect(redactViaBridge(redactViaBridge(input)), input).toBe(input);
    }
  });
});
