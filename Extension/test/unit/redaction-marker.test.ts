import { describe, expect, it } from 'vitest';
import { sanitizeErrorMessage } from '@/background/message-router';
import { EXTENDED_URL_SECRET_PARAM, redactWireHeaders } from '@/services/ai/wire';
import { redactAuditText } from '@/shared/safety/audit';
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

  it('redacts a token glued after several markers, and any residue after a marker', () => {
    expectLeakRedacted(redact, 'sent Bearer [REDACTED][REDACTED]SECRET99', 'SECRET99');
    expectLeakRedacted(redact, 'sent Bearer [REDACTED]ab', 'ab ');
    expect(redact('sent Bearer [REDACTED]ab')).toBe('sent Bearer [REDACTED]');
  });

  it('redacts every shared URL secret key', () => {
    for (const key of ['token', 'password', 'sig', 'signature', 'jwt', 'client_secret', 'refresh_token', 'x-api-key', 'authorization']) {
      expectLeakRedacted(redact, `failed /a?${key}=abc123xyz here`, 'abc123xyz');
    }
  });

  it('leaves already-redacted values and ordinary text unchanged', () => {
    expectUnchangedAndIdempotent(redact, [
      ...QUERY_REDACTED('token'),
      'sent cookie=[REDACTED] ok',
      'sent authorization: Bearer [REDACTED]',
      'sent authorization: [REDACTED_API_KEY]',
      'sent Bearer [REDACTED] ok',
      'sent x-api-key: [REDACTED] ok',
      'sent Bearer [REDACTED][REDACTED] ok',
      ...QUERY_REDACTED('sig'),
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

  it('redacts a token glued after several markers, and any residue after a marker', () => {
    expectLeakRedacted(redact, 'Bearer [REDACTED][REDACTED]SECRET99', 'SECRET99');
    expectLeakRedacted(redact, 'Bearer [REDACTED_API_KEY][cookie]SECRET99 ok', 'SECRET99');
    expect(redact('Bearer [REDACTED]ab ok')).toBe('Bearer [REDACTED_API_KEY] ok');
  });

  it('accepts the `=` header forms', () => {
    expectLeakRedacted(redact, 'authorization=Bearer tok12345', 'tok12345');
    expectLeakRedacted(redact, 'authorization=tok12345', 'tok12345');
    expectLeakRedacted(redact, 'x-api-key=key42abc', 'key42abc');
    expectLeakRedacted(redact, 'x-goog-api-key = key42abc', 'key42abc');
    expectLeakRedacted(redact, 'see /a?q=1&x-api-key: key42abc', 'key42abc');
  });

  it('redacts every shared URL secret key', () => {
    for (const key of ['token', 'password', 'passwd', 'sig', 'signature', 'jwt', 'client_secret', 'session_token', 'oauth_token']) {
      expectLeakRedacted(redact, `see /a?${key}=abc123xyz`, 'abc123xyz');
    }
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
      'Bearer [REDACTED][REDACTED] ok',
      'authorization=[REDACTED_API_KEY]',
      'authorization=Bearer [REDACTED_API_KEY]',
      'x-goog-api-key=[REDACTED_API_KEY]',
      'see /a?x=1&x-goog-api-key=[REDACTED_API_KEY]&sig=[REDACTED_API_KEY]&ok=yes',
      ...QUERY_REDACTED('sig'),
      ...QUERY_REDACTED('password'),
      ...ORDINARY
    ]);
  });
});

describe('?authorization= as a URL parameter', () => {
  const redactors: [string, Redact][] = [
    ['untrusted-content', text => redactSecrets(text, [], { scrubPatterns: true })],
    ['audit', text => redactAuditText(text)],
    ['router', text => sanitizeErrorMessage(new Error(text))]
  ];

  it.each(redactors)('%s redacts it inside and outside a URL', (_, redact) => {
    expectLeakRedacted(redact, 'see https://h.test/?authorization=SECRET99abc ok', 'SECRET99abc');
    expectLeakRedacted(redact, 'see /a?x=1&authorization=SECRET99abc ok', 'SECRET99abc');
    expectLeakRedacted(redact, 'see /a#authorization=SECRET99abc', 'SECRET99abc');
    expectLeakRedacted(redact, 'see /a?authorization=[REDACTED]SECRET99abc', 'SECRET99abc');
  });

  it.each(redactors)('%s leaves an already-redacted value unchanged', (_, redact) => {
    expectUnchangedAndIdempotent(redact, ['see /a?x=1&authorization=[REDACTED]&ok=yes', 'see /a?authorization=[REDACTED]']);
  });
});
