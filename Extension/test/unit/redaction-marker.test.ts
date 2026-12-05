import { describe, expect, it } from 'vitest';
import { sanitizeErrorMessage } from '@/background/message-router';
import { redactNetworkUrl } from '@/content/network-hook-core';
import { EXTENDED_URL_SECRET_PARAM, redactWireHeaders } from '@/services/ai/wire';
import { redactSecrets } from '@/shared/tools/untrusted-content';

// A value is skipped as already redacted only when it is a whole marker; text glued after the marker is a secret.
type Redact = (text: string) => string;

const ORDINARY = [
  'Price [REDACTED] list: a=1&b=2, see https://example.com/path?page=2#top',
  'The [cookie] jar and the token docs, version 2.',
  'mailto user@example.com about [REDACTED_API_KEY] rotation'
];

function expectUnchangedAndIdempotent(redact: Redact, inputs: readonly string[]): void {
  for (const input of inputs) {
    expect(redact(input), input).toBe(input);
    expect(redact(redact(input)), input).toBe(input);
  }
}

function expectLeakRedacted(redact: Redact, input: string, leak: string): void {
  const once = redact(input);
  expect(once, input).not.toContain(leak);
  expect(redact(once), input).toBe(once);
}

const QUERY_REDACTED = (key: string): string[] => [
  `see /a?${key}=[REDACTED]&page=2 now`,
  `see /a?${key}=[REDACTED]`,
  `"/a?${key}=[REDACTED]"`,
  `see /a#${key}=[REDACTED] now`,
  `see /a?${key}=[REDACTED_API_KEY]&x=1`,
  `see /a?${key}=[REDACTED_COOKIE]`,
  `see /a?${key}=[cookie] now`
];

describe('wire.ts URL secret params', () => {
  const extended: Redact = text => text.replace(EXTENDED_URL_SECRET_PARAM, '$1[REDACTED]');
  // `location` is not a secret header name, so its value goes through ALL_URL_SECRET_PARAM.
  const header: Redact = text => redactWireHeaders({ location: text }).location ?? '';

  it('EXTENDED_URL_SECRET_PARAM redacts a secret right after a whole marker', () => {
    expectLeakRedacted(extended, 'x ?sig=[REDACTED]abc123 y', 'abc123');
    expectLeakRedacted(extended, 'x #client_secret=[REDACTED_API_KEY]zz9 y', 'zz9');
  });

  it('ALL_URL_SECRET_PARAM redacts a secret right after a whole marker', () => {
    expectLeakRedacted(header, 'x ?password=[REDACTED]abc123 y', 'abc123');
    expectLeakRedacted(header, 'x &sig=[cookie]zz9', 'zz9');
  });

  it('leaves already-redacted values and ordinary text unchanged', () => {
    expectUnchangedAndIdempotent(extended, [...QUERY_REDACTED('sig'), ...QUERY_REDACTED('password'), ...ORDINARY]);
    expectUnchangedAndIdempotent(header, [...QUERY_REDACTED('sig'), ...QUERY_REDACTED('password'), ...ORDINARY]);
  });
});

describe('message-router sanitizeErrorMessage', () => {
  const redact: Redact = text => sanitizeErrorMessage(new Error(text));

  it('redacts a secret right after a whole marker', () => {
    expectLeakRedacted(redact, 'failed ?token=[REDACTED]abc123 here', 'abc123');
    expectLeakRedacted(redact, 'failed #secret=[REDACTED]zz9', 'zz9');
    expectLeakRedacted(redact, 'sent cookie=[REDACTED]sess42', 'sess42');
    expectLeakRedacted(redact, 'sent authorization: Bearer [REDACTED]tok42', 'tok42');
    expectLeakRedacted(redact, 'sent Bearer [REDACTED]abcdef12', 'abcdef12');
    expectLeakRedacted(redact, 'sent x-api-key: [REDACTED_API_KEY]key42', 'key42');
  });

  it('leaves already-redacted values and ordinary text unchanged', () => {
    expectUnchangedAndIdempotent(redact, [
      ...QUERY_REDACTED('token'),
      'sent cookie=[REDACTED] ok',
      'sent authorization: Bearer [REDACTED]',
      'sent authorization: [REDACTED_API_KEY]',
      'sent Bearer [REDACTED] ok',
      'sent x-api-key: [REDACTED] ok',
      ...ORDINARY
    ]);
  });
});

describe('untrusted-content redactSecrets patterns', () => {
  const redact: Redact = text => redactSecrets(text, [], { scrubPatterns: true });

  it('redacts a secret right after a whole marker', () => {
    expectLeakRedacted(redact, 'see /a?token=[REDACTED]abc123', 'abc123');
    expectLeakRedacted(redact, 'see https://a.test/b#secret=[REDACTED]zz9', 'zz9');
    expectLeakRedacted(redact, 'see https://u:[REDACTED]pw42@a.test/', 'pw42');
    expectLeakRedacted(redact, 'see https://[REDACTED]pw42@a.test/', 'pw42');
    expectLeakRedacted(redact, 'Authorization: Bearer [REDACTED]tok42', 'tok42');
    expectLeakRedacted(redact, 'Bearer [REDACTED_API_KEY]abcdef12', 'abcdef12');
    expectLeakRedacted(redact, 'x-api-key: [REDACTED]key42', 'key42');
  });

  it('leaves already-redacted values and ordinary text unchanged', () => {
    expectUnchangedAndIdempotent(redact, [
      ...QUERY_REDACTED('token'),
      'see https://u:[REDACTED]@a.test/ and https://[REDACTED_API_KEY]@a.test/',
      'Authorization: Bearer [REDACTED]',
      'Authorization: Bearer [REDACTED_API_KEY]',
      'Authorization: [REDACTED_API_KEY]',
      'Bearer [REDACTED_API_KEY] ok',
      'x-api-key: [REDACTED_API_KEY]',
      ...ORDINARY
    ]);
  });
});

describe('network-hook-core URL redaction', () => {
  it('redacts an encoded Bearer secret right after a whole marker', () => {
    expect(redactNetworkUrl('https://a.test/b?q=Bearer%20[REDACTED]abcdef123')).not.toContain('abcdef123');
    expect(redactNetworkUrl('https://a.test/b?q=Bearer%20%5BREDACTED%5Dabcdef123')).not.toContain('abcdef123');
    expect(redactNetworkUrl('https://a.test/b#q=Bearer+%5BREDACTED%5Dabcdef123')).not.toContain('abcdef123');
  });

  it('leaves an already-redacted Bearer value unchanged', () => {
    for (const url of ['https://a.test/b?q=Bearer%20%5BREDACTED%5D', 'https://a.test/b?q=Bearer%20%5BREDACTED%5D&page=2']) {
      expect(redactNetworkUrl(url)).toBe(url);
      expect(redactNetworkUrl(redactNetworkUrl(url))).toBe(url);
    }
  });
});
