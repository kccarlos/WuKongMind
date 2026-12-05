import { describe, expect, it } from 'vitest';
import {
  evaluateProviderConsent,
  getProviderPolicy,
  isConsentExempt,
  isLoopbackBaseUrl,
  permitsProviderRequests,
  recordProviderConsent
} from '@/shared/safety/ai-consent';
import {
  AUDIT_EVENT_KINDS,
  AUDIT_LIMITS,
  clipAuditText,
  createConfirmAuditEntry,
  createFetchAuditEntry,
  createScriptAIAuditEntry,
  createScriptRequestAuditEntry,
  createStateAuditEntry,
  createStepAuditEntry,
  createTaskEndAuditEntry,
  createTaskStartAuditEntry,
  createToolTrialAuditEntry,
  isToolCallAuditKind,
  redactAuditText,
  redactEmbeddedUrls,
  redactUrlQuerySecrets
} from '@/shared/safety/audit';
import {
  buildMailtoUrl,
  buildOutputReportDraft,
  buildOutputReportSubject,
  getReportReasonI18nKey,
  isValidReportReason,
  REPORT_PROMPT_LIMIT,
  REPORT_REASONS,
  REPORT_TEXT_LIMIT
} from '@/shared/safety/report';
import { createTermsAcceptance, needsTermsAcceptance, TERMS_VERSION } from '@/shared/safety/terms';
import type { LocalConsentState } from '@/shared/types/config';

describe('Terms of Use (safety/terms.ts)', () => {
  it('enforces TERMS_VERSION = 1 and acceptance checks', () => {
    expect(TERMS_VERSION).toBe(1);
    expect(needsTermsAcceptance(0)).toBe(true);
    expect(needsTermsAcceptance(-1)).toBe(true);
    expect(needsTermsAcceptance(undefined)).toBe(true);
    expect(needsTermsAcceptance(null)).toBe(true);
    expect(needsTermsAcceptance(Number.NaN)).toBe(true);
    expect(needsTermsAcceptance(1)).toBe(false);
    expect(needsTermsAcceptance(2)).toBe(false);

    const fixed = new Date('2026-12-01T10:00:00.000Z');
    expect(createTermsAcceptance(fixed)).toEqual({
      acceptedVersion: 1,
      acceptedAt: '2026-12-01T10:00:00.000Z'
    });
  });
});

describe('Per-provider AI Data Consent (safety/ai-consent.ts)', () => {
  it('exempts chromeBuiltin and loopback-only ollama/lmstudio, requiring consent for LAN & cloud hosts', () => {
    const loopbackUrls = [
      '',
      undefined,
      null,
      'http://localhost:11434',
      'http://127.0.0.1:1234/v1',
      'http://127.0.0.2:11434',
      'http://[::1]:11434',
      'http://[0:0:0:0:0:0:0:1]:11434',
      'localhost:11434'
    ];
    for (const url of loopbackUrls) {
      expect(isLoopbackBaseUrl(url), `Expected loopback: ${String(url)}`).toBe(true);
      expect(isConsentExempt('ollama', url)).toBe(true);
      expect(isConsentExempt('lmstudio', url)).toBe(true);
    }

    const nonLoopbackUrls = [
      'http://192.168.1.20:11434',
      'http://10.0.0.2:11434',
      'http://172.16.0.5:11434',
      'http://my-mac.local:11434',
      'http://localhost.evil.com:11434',
      'http://127.0.0.1.evil.com:11434',
      'http://127.0.0.256:11434',
      'https://ollama.example.com'
    ];
    for (const url of nonLoopbackUrls) {
      expect(isLoopbackBaseUrl(url), `Expected non-loopback: ${url}`).toBe(false);
      expect(isConsentExempt('ollama', url)).toBe(false);
      expect(isConsentExempt('lmstudio', url)).toBe(false);
    }

    expect(isConsentExempt('chromeBuiltin')).toBe(true);
    expect(isConsentExempt('openai', 'http://localhost:11434')).toBe(false);
    expect(isConsentExempt('anthropic', 'http://127.0.0.1:8080')).toBe(false);
    expect(isConsentExempt('gemini', '')).toBe(false);
  });

  it('tracks allowed/declined decisions and persists declined tombstone instead of deleting', () => {
    const empty: LocalConsentState = { providers: {}, voice: {} };
    expect(evaluateProviderConsent('chromeBuiltin', empty)).toBe('not_needed');
    expect(evaluateProviderConsent('openai', empty)).toBe('undecided');
    expect(permitsProviderRequests('undecided')).toBe(false);
    expect(permitsProviderRequests('not_needed')).toBe(true);

    const t1 = new Date('2026-12-01T10:00:00.000Z');
    const allowed = recordProviderConsent(empty, 'openai', 'allowed', t1);
    expect(evaluateProviderConsent('openai', allowed)).toBe('allowed');
    expect(permitsProviderRequests('allowed')).toBe(true);

    const t2 = new Date('2026-12-01T11:00:00.000Z');
    const declined = recordProviderConsent(allowed, 'openai', 'declined', t2);
    expect(declined.providers.openai).toEqual({
      status: 'declined',
      timestamp: '2026-12-01T11:00:00.000Z'
    });
    expect(evaluateProviderConsent('openai', declined)).toBe('declined');
    expect(permitsProviderRequests('declined')).toBe(false);
  });

  it('returns policy links for all 9 cloud providers and null for local/built-in providers', () => {
    const cloudIds = ['openrouter', 'openai', 'anthropic', 'gemini', 'vertexai', 'groq', 'xai', 'deepseek', 'nvidia'] as const;
    for (const id of cloudIds) {
      const policy = getProviderPolicy(id);
      expect(policy, `Missing policy for ${id}`).not.toBeNull();
      expect(policy?.termsUrl).toMatch(/^https:\/\//);
      expect(policy?.privacyUrl).toMatch(/^https:\/\//);
    }
    expect(getProviderPolicy('chromeBuiltin')).toBeNull();
    expect(getProviderPolicy('ollama')).toBeNull();
    expect(getProviderPolicy('lmstudio')).toBeNull();
  });
});

describe('Output reporting (safety/report.ts)', () => {
  it('supports all 7 report reasons, enforces 4,000-char cap, redacts secrets, and encodes mailto with %20', () => {
    expect(REPORT_REASONS).toEqual(['inaccurate', 'harassment', 'hate', 'sexual', 'violence', 'illegal', 'other']);
    for (const r of REPORT_REASONS) {
      expect(isValidReportReason(r)).toBe(true);
      expect(getReportReasonI18nKey(r)).toBe(`report.reason.${r}`);
    }
    expect(isValidReportReason('spam')).toBe(false);

    const longOutput = `Header Bearer supersecretbearertoken123456 https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSySecretKey123456789012345678901234 ${'x'.repeat(REPORT_TEXT_LIMIT + 500)}`;
    const draft = buildOutputReportDraft(
      {
        feature: 'agent_answer',
        siteUrl: 'https://forum.example.org/?api_key=my-secret-key',
        pageTitle: 'Test topic',
        pageUrl: 'https://forum.example.org/t/1?key=secret123',
        model: 'gpt-4o-mini',
        question: 'Q'.repeat(REPORT_PROMPT_LIMIT + 100),
        text: longOutput
      },
      'inaccurate',
      'User note with sk-ant-1234567890abcdef123456',
      {
        recipient: 'safety@example.org',
        appVersion: '0.1.0',
        secrets: ['my-secret-key']
      }
    );

    expect(draft.subject).toBe('WukongMind report: AI agent answer on forum.example.org');
    expect(draft.truncated).toBe(true);
    expect(draft.body).toContain('[truncated]');
    expect(draft.body).not.toContain('supersecretbearertoken123456');
    expect(draft.body).not.toContain('AIzaSySecretKey123456789012345678901234');
    expect(draft.body).not.toContain('my-secret-key');
    expect(draft.body).not.toContain('secret123');
    expect(draft.body).not.toContain('sk-ant-1234567890abcdef123456');
    expect(draft.mailtoUrl).toMatch(/^mailto:safety@example\.org\?subject=WukongMind%20report/);
    expect(draft.mailtoUrl).not.toContain('+');
    expect(draft.clipboardText).toContain('To: safety@example.org');

    expect(buildMailtoUrl('REPORT_EMAIL_TBD', 'S', 'B')).toBeNull();
    expect(buildMailtoUrl('', 'S', 'B')).toBeNull();
    expect(
      buildOutputReportSubject({
        feature: 'summary',
        siteUrl: 'not-a-url',
        pageTitle: 'T',
        model: 'm',
        text: 'x'
      })
    ).toBe('WukongMind report: AI summary');
  });

  it('R1 & R3: redacts short Bearer/Basic credentials in report drafts and blocks mailto URI parameter injection', () => {
    const draft = buildOutputReportDraft(
      {
        feature: 'agent_answer',
        model: 'gpt-5',
        siteUrl: 'https://example.com',
        pageTitle: 'T',
        text: 'Header: Bearer sk-secret123 and Authorization: Basic dXNlcjpwYXNz'
      },
      'other',
      ''
    );
    expect(draft.body).not.toContain('sk-secret123');
    expect(draft.body).not.toContain('dXNlcjpwYXNz');

    const badRecipients = [
      'test@example.com?bcc=evil.org',
      'test@example.com#frag',
      'test&evil@example.com',
      'test?bcc=evil@example.com',
      'test@example.com\r\nBcc: evil@example.com',
      'test@example.com ',
      'test..bad@example.com',
      '.bad@example.com',
      'a@b',
      'a@b.c'
    ];
    for (const bad of badRecipients) {
      if (bad === 'test@example.com ') {
        // Trimmed valid email is allowed
        expect(buildMailtoUrl(bad, 'S', 'B')).toBe('mailto:test@example.com?subject=S&body=B');
      } else {
        expect(buildMailtoUrl(bad, 'S', 'B'), `Expected null for ${JSON.stringify(bad)}`).toBeNull();
      }
    }
    expect(buildMailtoUrl('test with space@example.com', 'S', 'B')).toBeNull();
  });
});

describe('Audit Log (safety/audit.ts)', () => {
  it('supports all 9 kinds, clipping, secret/cookie/?key= redaction, and http_request extraction', () => {
    expect(AUDIT_EVENT_KINDS).toEqual(['task', 'step', 'fetch', 'confirm', 'state', 'end', 'scriptRequest', 'scriptAI', 'toolTrial']);

    expect(isToolCallAuditKind('step')).toBe(true);
    expect(isToolCallAuditKind('scriptRequest')).toBe(true);
    expect(isToolCallAuditKind('scriptAI')).toBe(true);
    expect(isToolCallAuditKind('toolTrial')).toBe(true);
    expect(isToolCallAuditKind('task')).toBe(false);
    expect(isToolCallAuditKind('end')).toBe(false);

    expect(clipAuditText('abcdef', 3)).toBe('abc');

    // Redacts both https:// and wss:// Gemini ?key= URLs while preserving host/path
    expect(
      redactUrlQuerySecrets('https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyAbcdef123456789012345678901234&page=1')
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models?key=[REDACTED]&page=1');
    expect(
      redactUrlQuerySecrets(
        'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent?key=secretVal'
      )
    ).toBe(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent?key=[REDACTED]'
    );

    const redacted = redactAuditText('Authorization: Bearer my-super-secret-bearer-token\nCookie: sid=topsecretvalue123\nmy-custom-key', {
      secrets: ['my-custom-key'],
      cookies: [{ name: 'sid', value: 'topsecretvalue123' }]
    });
    expect(redacted).not.toContain('my-super-secret-bearer-token');
    expect(redacted).not.toContain('topsecretvalue123');
    expect(redacted).not.toContain('my-custom-key');

    const now = new Date('2026-12-01T12:34:56.000Z');
    const e1 = createTaskStartAuditEntry({
      taskId: 't1',
      prompt: 'P'.repeat(AUDIT_LIMITS.maxPromptChars + 50),
      pageUrl: 'https://example.com/?token=secret',
      time: now
    });
    expect(e1.kind).toBe('task');
    expect(e1.dayKey).toBe('2026-12-01');
    expect(e1.timestamp).toBe(now.getTime());
    expect(e1.prompt?.length).toBe(AUDIT_LIMITS.maxPromptChars);
    expect(e1.pageUrl).toBe('https://example.com/?token=[REDACTED]');

    const e2 = createStepAuditEntry({
      taskId: 't1',
      step: 1,
      tool: 'http_request',
      argumentsJson: JSON.stringify({ method: 'post', url: 'https://api.example.com/v1?api_key=abc', body: 'B'.repeat(5000) }),
      resultSummary: 'S'.repeat(800),
      isError: false,
      time: now
    });
    expect(e2.kind).toBe('step');
    expect(e2.method).toBe('POST');
    expect(e2.url).toBe('https://api.example.com/v1?api_key=[REDACTED]');
    expect(e2.arguments?.length).toBe(AUDIT_LIMITS.maxArgumentChars);
    expect(e2.resultSummary?.length).toBe(AUDIT_LIMITS.maxSummaryChars);

    const e3 = createFetchAuditEntry({ taskId: 't1', url: 'https://example.com/a?key=k1', time: now });
    expect(e3.kind).toBe('fetch');
    expect(e3.tool).toBe('wukong.fetch');
    expect(e3.url).toBe('https://example.com/a?key=[REDACTED]');

    const e4 = createConfirmAuditEntry({ taskId: 't1', tool: 'run_js', question: 'Run?', answer: 'allowed', time: now });
    expect(e4.kind).toBe('confirm');

    const e5 = createStateAuditEntry({ taskId: 't1', stateDigest: 'links=10', time: now });
    expect(e5.kind).toBe('state');

    const e6 = createTaskEndAuditEntry({ taskId: 't1', outcome: 'completed', steps: 2, tokens: 300, durationMs: 420, time: now });
    expect(e6.kind).toBe('end');

    const e7 = createScriptRequestAuditEntry({
      scriptId: 's1',
      scriptName: 'Helper',
      method: 'get',
      url: 'https://api.example.com/data?key=secret',
      status: 200,
      time: now
    });
    expect(e7.kind).toBe('scriptRequest');
    expect(e7.taskId).toBe('script:2026-12-01:s1');
    expect(e7.url).toBe('https://api.example.com/data?key=[REDACTED]');

    const e8 = createScriptAIAuditEntry({
      scriptId: 's1',
      scriptName: 'Helper',
      isMap: true,
      itemsAsked: 5,
      itemsFromCache: 2,
      durationMs: 120,
      resultCode: 'ok',
      time: now
    });
    expect(e8.kind).toBe('scriptAI');
    expect(e8.tool).toBe('GM_ai.map');

    const e9 = createToolTrialAuditEntry({
      host: 'example.com',
      tool: 'read_topic',
      argumentsJson: '{"url":"https://example.com/t/1?key=secret"}',
      durationMs: 85,
      resultBytes: 1024,
      time: now
    });
    expect(e9.kind).toBe('toolTrial');
    expect(e9.taskId).toBe('trial:2026-12-01:example.com');
    expect(e9.arguments).not.toContain('key=secret');
  });

  it('R1 & R4: redacts short Bearer/Basic in audit entries and strips URL userinfo passwords & hash-fragment tokens', () => {
    const auditRedacted = redactAuditText('Authorization: Bearer sk-secret123 | Authorization: Basic dXNlcjpwYXNz | Cookie: a=1; b=2');
    expect(auditRedacted).not.toContain('sk-secret123');
    expect(auditRedacted).not.toContain('dXNlcjpwYXNz');
    expect(auditRedacted).not.toContain('a=1');
    expect(auditRedacted).not.toContain('b=2');

    const stepEntry = createStepAuditEntry({
      taskId: 't-r1',
      step: 1,
      tool: 'http_request',
      argumentsJson: '{}',
      resultSummary: 'Bearer sk-secret123 ok',
      isError: false
    });
    expect(stepEntry.resultSummary).not.toContain('sk-secret123');

    expect(redactUrlQuerySecrets('https://admin:superpass@example.com/a?x=1')).toBe('https://admin:[REDACTED]@example.com/a?x=1');
    expect(redactUrlQuerySecrets('https://secretuser@example.com/a?x=1')).toBe('https://[REDACTED]@example.com/a?x=1');
    expect(redactUrlQuerySecrets('https://example.com/cb#access_token=tok123456789')).toBe(
      'https://example.com/cb#access_token=[REDACTED]'
    );
    expect(redactUrlQuerySecrets('https://example.com/cb#access_token=tok1&id_token=id2&key=k3&state=ok')).toBe(
      'https://example.com/cb#access_token=[REDACTED]&id_token=[REDACTED]&key=[REDACTED]&state=[REDACTED]'
    );
    expect(redactUrlQuerySecrets('wss://u:p@example.com/ws?api_key=k9#token=t8')).toBe(
      'wss://u:[REDACTED]@example.com/ws?api_key=[REDACTED]#token=[REDACTED]'
    );
  });
});

describe('redactEmbeddedUrls: every URL in a tool result', () => {
  it('keeps punctuation that ends a sentence or a bracket outside the redacted URL', () => {
    expect(redactEmbeddedUrls('See (https://a.example/t?code=1).')).toBe('See (https://a.example/t?code=[REDACTED]).');
    expect(redactEmbeddedUrls('Go to https://a.example/t?code=1, then [https://a.example/u?token=2]!')).toBe(
      'Go to https://a.example/t?code=[REDACTED], then [https://a.example/u?token=[REDACTED]]!'
    );
  });

  it('redacts a secret value that only starts with the redaction marker, and leaves a whole marker alone', () => {
    expect(redactUrlQuerySecrets('https://bad host/x?token=[REDACTED]abc123')).toBe('https://bad host/x?token=[REDACTED]');
    expect(redactUrlQuerySecrets('https://a.example/cb#access_token=[REDACTED]abc123')).toBe(
      'https://a.example/cb#access_token=[REDACTED]'
    );
    expect(redactAuditText('call ?token=[REDACTED]abc123 and #secret=[REDACTED]zz')).toBe('call ?token=[REDACTED] and #secret=[REDACTED]');
    expect(redactUrlQuerySecrets('https://u:[REDACTED]pw@bad host/')).not.toContain('pw@');
    for (const done of [
      'https://bad host/x?token=[REDACTED]&page=2',
      'https://bad host/x?token=[REDACTED]',
      'https://u:[REDACTED]@a.example/x#secret=[REDACTED]',
      'call ?token=[REDACTED] then "?auth=[REDACTED]"'
    ]) {
      const once = redactAuditText(done);
      expect(once).toBe(done);
      expect(redactAuditText(once)).toBe(once);
    }
  });

  it('keeps a closing bracket that belongs to the URL, so an already-redacted last value is not doubled', () => {
    const line = '{"url":"https://a.example/x?refresh_token=[REDACTED]","n":1} https://a.example/y#access_token=[REDACTED]';
    expect(redactEmbeddedUrls(line)).toBe(line);
    expect(redactEmbeddedUrls('[https://a.example/u?password=[REDACTED]]')).toBe('[https://a.example/u?password=[REDACTED]]');
    expect(redactEmbeddedUrls('(https://a.example/u?q=[1])')).toBe('(https://a.example/u?q=[1])');
  });

  it('redacts passwords and codes in URL headers, receipt lines and JSON fields, keeping other query values', () => {
    const text = [
      'URL: https://bank.example/otp?user=dana&pw=S3cret-Hunter2%21&lang=en',
      'url: https://bank.example/dashboard?code=481516',
      '[{"tab_id":"1","title":"Bank","url":"https://bank.example/next?passcode=1234"}]',
      'Navigated to https://bank.example/reset?token=tok-abcdef',
      'A plain line without a URL: password=visible-in-page-text'
    ].join('\n');
    const out = redactEmbeddedUrls(text);
    expect(out).toContain('URL: https://bank.example/otp?user=dana&pw=[REDACTED]&lang=en');
    expect(out).toContain('url: https://bank.example/dashboard?code=[REDACTED]');
    expect(out).toContain('"url":"https://bank.example/next?passcode=[REDACTED]"');
    expect(out).toContain('Navigated to https://bank.example/reset?token=[REDACTED]');
    expect(out).not.toMatch(/S3cret|481516|1234|tok-abcdef/);
    expect(out).toContain('A plain line without a URL: password=visible-in-page-text');
  });
});

describe('sensitive query keys are matched after normalising the name', () => {
  it.each(['pw', 'pwd', 'pass', 'passwd', 'passcode', 'pin'])('treats the short key %s as sensitive', key => {
    expect(redactUrlQuerySecrets(`https://a.example/login?${key}=hunter2`)).toBe(`https://a.example/login?${key}=[REDACTED]`);
  });

  it.each([
    'user[password]',
    'login[password]',
    'j_password',
    'new_password',
    'password_confirmation',
    'verification_code',
    'otp_code',
    'auth_code',
    'access-token',
    'session.id',
    'api.key'
  ])('redacts the compound key %s', key => {
    const out = redactUrlQuerySecrets(`https://a.example/form?${encodeURIComponent(key)}=hunter2&keep=yes`);
    expect(out).not.toContain('hunter2');
    expect(out).toContain('keep=yes');
  });

  it('redacts a percent-encoded key in the query and in the fragment', () => {
    expect(redactUrlQuerySecrets('https://a.example/f?user%5Bpassword%5D=hunter2')).not.toContain('hunter2');
    expect(redactUrlQuerySecrets('https://a.example/cb#%63ode=481516&view=1')).not.toContain('481516');
    expect(redactUrlQuerySecrets('https://a.example/cb#%63ode=481516&view=1')).toContain('view=1');
  });

  it.each([
    'country_code',
    'zip_code',
    'promo_code',
    'us_state',
    'sort_key',
    'pageToken',
    'nextPageToken',
    'page_token',
    'continuation-token',
    'cursor_token',
    'footprint',
    'tokenizer'
  ])('keeps the ordinary key %s (filters and next-page links)', key => {
    expect(redactUrlQuerySecrets(`https://a.example/s?${key}=abc123`)).toBe(`https://a.example/s?${key}=abc123`);
  });

  it.each([
    'code',
    'state',
    'key',
    'pin',
    'oauth_state',
    'client_key',
    'reset_code',
    'magic_code',
    'confirm_pin',
    'accessToken',
    'csrftoken',
    'otp'
  ])('still redacts %s', key => {
    expect(redactUrlQuerySecrets(`https://a.example/cb?${key}=abc123`)).not.toContain('abc123');
  });

  it.each(['sessionid', 'jsessionid', 'PHPSESSID', 'ASPSESSIONID', 'user_sessid', 'jwt', 'ticket', 'SAMLResponse', 'login_hint'])(
    'redacts the session, token or identity key %s',
    key => {
      expect(redactUrlQuerySecrets(`https://a.example/cb?${key}=abc123&keep=yes`)).toBe(`https://a.example/cb?${key}=[REDACTED]&keep=yes`);
    }
  );

  it('keeps ordinary keys that merely contain a short sensitive word', () => {
    expect(redactUrlQuerySecrets('https://a.example/s?q=shoes&page=2&sort=price')).toBe('https://a.example/s?q=shoes&page=2&sort=price');
    expect(redactUrlQuerySecrets('https://a.example/s?spinner=on&compass=1')).toBe('https://a.example/s?spinner=on&compass=1');
  });
});
