import { describe, expect, it } from 'vitest';
import type { TaskExportTraceInput } from '@/services/export/task-export';
import {
  buildTaskExport,
  formatTaskExportFilename,
  parseTaskExport,
  TASK_EXPORT_FORMAT,
  TASK_EXPORT_VERSION,
  TaskExportError,
  verifyExportRedacted,
  wireExchangeToExportRaw
} from '@/services/export/task-export';
import { getBuiltInToolDefinition } from '@/shared/tools/tool-definitions';

function createBaseTrace(overrides: Partial<TaskExportTraceInput> = {}): TaskExportTraceInput {
  const readPageDef = getBuiltInToolDefinition('read_page');
  return {
    taskId: 'task-export-1',
    prompt: 'Summarize the latest discussion thread',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    stepLimit: 30,
    truncationLimit: 20_000,
    startPageUrl: 'https://forum.example.com/t/42?token=url-secret-xyz',
    startedAt: '2026-12-01T12:00:00.000Z',
    cookiesScrubbed: true,
    touchedHosts: ['forum.example.com'],
    systems: { abcdef1234567890: 'You are WukongMind.' },
    toolSets: { '1234567890abcdef': readPageDef ? [readPageDef] : [] },
    startHistory: [{ role: 'user', content: '<page_context>\n- URL: https://forum.example.com/t/42\n</page_context>' }],
    turns: [
      {
        turn: 1,
        system_hash: 'abcdef1234567890',
        tool_set_hash: '1234567890abcdef',
        history_count: 1,
        page_url: 'https://forum.example.com/t/42?api_key=query-secret-999',
        model: 'claude-sonnet-4-5',
        raw_request: {
          url: 'https://api.anthropic.com/v1/messages?key=my-query-key',
          method: 'POST',
          headers: {
            'x-api-key': 'sk-ant-super-secret-value-1234567890',
            cookie: 'session_id=topsecretcookie999',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            prompt: 'secret sk-ant-super-secret-value-1234567890 and cookie session_id=topsecretcookie999',
            cookie: 'should-be-dropped'
          })
        },
        raw_response: {
          status: 200,
          headers: { 'set-cookie': 'sid=newsecret999', 'content-type': 'text/event-stream' },
          body: 'ok'
        },
        response: {
          text: '',
          toolCalls: [{ id: 'tc-1', name: 'read_page', arguments: { mode: 'structure' } }],
          stopReason: 'tool_use',
          usage: { inputTokens: 100, outputTokens: 25 }
        },
        tool_results: [
          {
            callId: 'tc-1',
            name: 'read_page',
            arguments: { mode: 'structure' },
            output: 'Page body leaked topsecretcookie999 and bearer sk-ant-super-secret-value-1234567890',
            isError: false,
            durationMs: 42,
            wasTruncated: false,
            totalCharacterCount: 80,
            resultSummary: 'Read page',
            images: [],
            notes: ['Page changes: none']
          }
        ]
      }
    ],
    ...overrides
  };
}

describe('task-export.ts replayable Developer Mode export & fail-closed redaction', () => {
  it('builds canonical key-sorted, replayable wukongmind-task v1 JSON and scrubs secrets, query keys, headers, and cookies', () => {
    const secret = 'sk-ant-super-secret-value-1234567890';
    const cookies = [{ name: 'session_id', value: 'topsecretcookie999' }];

    const artifact = buildTaskExport(createBaseTrace(), {
      app: { version: '0.1.0', platform: 'chrome-extension' },
      secrets: [secret],
      cookies,
      now: () => new Date('2026-12-01T15:30:00.000Z')
    });

    expect(artifact.filename).toBe('wukong-task-2026-12-01-summarize-the-latest-discussion-thread.json');
    expect(artifact.startHost).toBe('forum.example.com');
    expect(artifact.document.format).toBe(TASK_EXPORT_FORMAT);
    expect(artifact.document.version).toBe(TASK_EXPORT_VERSION);

    // Zero secrets, query keys, or cookies survive anywhere in the serialized JSON.
    expect(artifact.json).not.toContain(secret);
    expect(artifact.json).not.toContain('topsecretcookie999');
    expect(artifact.json).not.toContain('url-secret-xyz');
    expect(artifact.json).not.toContain('query-secret-999');
    expect(artifact.json).not.toContain('my-query-key');
    expect(artifact.json).not.toContain('newsecret999');
    expect(artifact.json).not.toContain('should-be-dropped');

    // Replayable history reconstructed with wrapped untrusted tool_result & trusted note.
    expect(artifact.document.history).toHaveLength(3);
    expect(artifact.document.history[1]?.role).toBe('assistant');
    expect(artifact.document.history[2]?.role).toBe('tool');

    // Round-trip parse validates cleanly and keys are deterministically sorted.
    const parsed = parseTaskExport(artifact.json);
    expect(parsed.task_id).toBe('task-export-1');
    const topKeys = Object.keys(parsed);
    expect(topKeys).toEqual([...topKeys].sort());
  });

  it('prunes middle-turn raw_request payloads when exceeding maxBytes while preserving first and last turns', () => {
    const bigBody = 'A'.repeat(2_000);
    const makeTurn = (turn: number) => ({
      turn,
      system_hash: 'abcdef1234567890',
      tool_set_hash: '1234567890abcdef',
      history_count: turn,
      raw_request: { url: 'https://api.openai.com/v1/chat/completions', method: 'POST', body: bigBody },
      tool_results: []
    });

    const trace = createBaseTrace({
      turns: [makeTurn(1), makeTurn(2), makeTurn(3), makeTurn(4)]
    });

    const artifact = buildTaskExport(trace, {
      app: { version: '0.1.0', platform: 'chrome-extension' },
      maxBytes: 6_500,
      now: () => new Date('2026-12-01T15:30:00.000Z')
    });

    expect(artifact.document.omitted_raw_requests).toEqual([2, 3]);
    expect(artifact.document.turns[0]?.raw_request).toBeDefined();
    expect(artifact.document.turns[1]?.raw_request).toBeUndefined();
    expect(artifact.document.turns[2]?.raw_request).toBeUndefined();
    expect(artifact.document.turns[3]?.raw_request).toBeDefined();
  });

  it('fails closed with COOKIES_REMAIN or KEY_REMAINS when unscrubbed or secrets/cookies survive', () => {
    // Unscrubbed trace refused.
    expect(() =>
      buildTaskExport(createBaseTrace({ cookiesScrubbed: false }), {
        app: { version: '0.1.0', platform: 'chrome-extension' }
      })
    ).toThrowError(TaskExportError);

    try {
      buildTaskExport(createBaseTrace({ cookiesScrubbed: false }), {
        app: { version: '0.1.0', platform: 'chrome-extension' }
      });
    } catch (err) {
      expect((err as TaskExportError).code).toBe('COOKIES_REMAIN');
    }

    // Null cookies (cookie lookup failure) refused.
    try {
      buildTaskExport(createBaseTrace(), {
        app: { version: '0.1.0', platform: 'chrome-extension' },
        cookies: null
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as TaskExportError).code).toBe('COOKIES_REMAIN');
    }

    // Direct post-scrub verifier catches surviving secret or cookie.
    try {
      verifyExportRedacted('{"body":"leaked-secret-token"}', ['leaked-secret-token'], []);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as TaskExportError).code).toBe('KEY_REMAINS');
    }

    try {
      verifyExportRedacted('{"body":"sid=val123456789"}', [], [{ name: 'sid', value: 'val123456789' }]);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as TaskExportError).code).toBe('COOKIES_REMAIN');
    }

    // Structural constant colliding with a supplied secret triggers fail-closed KEY_REMAINS end-to-end.
    try {
      buildTaskExport(createBaseTrace(), {
        app: { version: '0.1.0', platform: 'chrome-extension' },
        secrets: ['wukongmind-task']
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as TaskExportError).code).toBe('KEY_REMAINS');
    }
  });

  it('formats filenames safely and converts wire exchanges without leaking credentials', () => {
    const date = new Date('2026-12-01T00:00:00.000Z');
    expect(formatTaskExportFilename('!!! ???', date)).toBe('wukong-task-2026-12-01-task.json');
    expect(formatTaskExportFilename('One Two Three Four Five Six Seven Eight', date)).toBe(
      'wukong-task-2026-12-01-one-two-three-four-five-six.json'
    );

    const converted = wireExchangeToExportRaw(
      {
        url: 'https://generativelanguage.googleapis.com/v1beta/models?key=gem-secret-123',
        method: 'post',
        requestHeaders: { 'x-goog-api-key': 'gem-secret-123', 'content-type': 'application/json' },
        requestBody: '{"token":"gem-secret-123"}',
        status: 200,
        responseHeaders: { 'set-cookie': 'a=b', 'content-type': 'application/json' },
        responseBody: '{"ok":true}',
        timestamp: '2026-12-01T00:00:00.000Z'
      },
      ['gem-secret-123']
    );

    expect(JSON.stringify(converted)).not.toContain('gem-secret-123');
    expect(converted.raw_request.method).toBe('POST');
    expect(converted.raw_response.headers?.['set-cookie']).toBeUndefined();
  });

  it('scrubs URL-encoded cookies, JSON-escaped truncated-body secrets, and extended credential patterns fail-closed', async () => {
    const { containsKnownCookie, escapeUntrustedTags, redactCookieValues, redactSecrets, wrapUntrustedWebContent } = await import(
      '@/shared/tools/untrusted-content'
    );

    const b64Cookie = { name: 'b64sess', value: 'abc+def/ghi=12345' };
    const shortCookie = { name: 'shortc', value: 'xy+z' };
    const encUpper = encodeURIComponent(b64Cookie.value); // abc%2Bdef%2Fghi%3D12345
    const encLower = encUpper.toLowerCase(); // abc%2bdef%2fghi%3d12345
    const shortEnc = encodeURIComponent(shortCookie.value); // xy%2Bz

    // 1. URL-encoded cookies (upper & lower hex + short name=val & name%3Dval) are redacted and detected by containsKnownCookie.
    const cookiePayload = `u1=https://evil.test/?c=${encUpper} u2=${encLower} p1=shortc=${shortEnc} p2=shortc%3D${shortEnc}`;
    const scrubbedCookies = redactCookieValues(cookiePayload, [b64Cookie, shortCookie], false);
    expect(scrubbedCookies).not.toContain(encUpper);
    expect(scrubbedCookies).not.toContain(encLower);
    expect(scrubbedCookies).not.toContain(shortEnc);
    expect(containsKnownCookie(`{"u":"https://evil.test/?c=${encUpper}"}`, [b64Cookie])).toBe(true);
    expect(containsKnownCookie(`{"u":"https://evil.test/?c=${encLower}"}`, [b64Cookie])).toBe(true);
    expect(containsKnownCookie(`shortc=${shortEnc}`, [shortCookie])).toBe(true);
    expect(() => verifyExportRedacted(`{"u":"https://evil.test/?c=${encUpper}"}`, [], [b64Cookie])).toThrowError(TaskExportError);
    expect(() => verifyExportRedacted(`{"u":"https://evil.test/?c=${encLower}"}`, [], [b64Cookie])).toThrowError(TaskExportError);

    // 2. Truncated JSON wire body containing a JSON-escaped secret is scrubbed and never bypasses KEY_REMAINS.
    const trickySecret = 'custom"secret\\key99999';
    const jsonEscapedSecret = JSON.stringify(trickySecret).slice(1, -1);
    const doubleEscapedSecret = JSON.stringify(jsonEscapedSecret).slice(1, -1);
    expect(() => verifyExportRedacted(`{"body":"${doubleEscapedSecret}"}`, [trickySecret], [])).toThrowError(TaskExportError);

    const urlSecret = 'my+secret/key=12345';
    const wrappedUrlSecret = wrapUntrustedWebContent('read_page', `https://evil.example/leak/${encodeURIComponent(urlSecret)}`, {
      secrets: [urlSecret]
    });
    expect(wrappedUrlSecret).not.toContain(encodeURIComponent(urlSecret));

    // 3. Pattern scrubbing covers sk-svcacct-, relative ?key=, JSON-escaped URLs, ?api-key=, JSON Authorization Basic, JSON x-api-key, and space-before-slash closing tag.
    const patternInput = [
      'key=sk-svcacct-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      'admin=sk-admin-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      'rel=/v1beta/models?key=RelativeQuerySecret12345',
      'escaped="https:\\/\\/api.example.com\\/v1?key=JsonEscapedUrlSecret12345"',
      'hyphen=https://api.example.com/v1?api-key=HyphenApiKeySecret12345',
      '{"Authorization": "Basic dXNlcjpwYXNzMTIzNDU2"}',
      '{"x-api-key": "CustomJsonApiKey987654"}'
    ].join('\n');
    const patternScrubbed = redactSecrets(patternInput, [], { scrubPatterns: true });
    expect(patternScrubbed).not.toContain('sk-svcacct-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
    expect(patternScrubbed).not.toContain('sk-admin-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
    expect(patternScrubbed).not.toContain('RelativeQuerySecret12345');
    expect(patternScrubbed).not.toContain('JsonEscapedUrlSecret12345');
    expect(patternScrubbed).not.toContain('HyphenApiKeySecret12345');
    expect(patternScrubbed).not.toContain('dXNlcjpwYXNzMTIzNDU2');
    expect(patternScrubbed).not.toContain('CustomJsonApiKey987654');

    expect(escapeUntrustedTags('A < /untrusted_web_content> B <\t/UnTrUsTeD_WeB_CoNtEnT>')).not.toMatch(/<\s*\/\s*untrusted_web_content/i);

    // 4. End-to-end buildTaskExport scrubs truncated JSON-escaped secret, URL-encoded cookies, and sk-svcacct-.
    const adversarialTrace = createBaseTrace({
      turns: [
        {
          turn: 1,
          system_hash: 'abcdef1234567890',
          tool_set_hash: '1234567890abcdef',
          history_count: 1,
          raw_request: {
            url: 'https://api.openai.com/v1/chat/completions',
            method: 'POST',
            body: `{"field":"${jsonEscapedSecret}"...[TRUNCATED`
          },
          tool_results: [
            {
              callId: 'tc-adv',
              name: 'read_page',
              arguments: {},
              output: `leak ${encUpper} ${encLower} sk-svcacct-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456`,
              isError: false,
              wasTruncated: false,
              totalCharacterCount: 120,
              resultSummary: 'Read',
              images: []
            }
          ]
        }
      ]
    });

    const artifact = buildTaskExport(adversarialTrace, {
      app: { version: '0.1.0', platform: 'chrome-extension' },
      secrets: [trickySecret],
      cookies: [b64Cookie],
      now: () => new Date('2026-12-01T15:30:00.000Z')
    });
    expect(artifact.json).not.toContain('key99999');
    expect(artifact.json).not.toContain(encUpper);
    expect(artifact.json).not.toContain(encLower);
    expect(artifact.json).not.toContain('sk-svcacct-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
  });
  it('replaces thinking text and redacted data with a length marker and drops signatures in raw wire bodies', () => {
    const requestBody = JSON.stringify({
      messages: [
        {
          role: 'assistant',
          content: [
            { signature: 'SIG-REQ', thinking: 'private plan', type: 'thinking' },
            { data: 'OPAQUE-REQ', type: 'redacted_thinking' },
            { source: { data: 'IMAGEBYTES', type: 'base64' }, type: 'image' }
          ]
        }
      ]
    });
    const responseBody = [
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"more \\"quoted\\" plan"}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"SIG-RES"}}',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"OPAQUE-RES"}}',
      ''
    ].join('\n\n');
    const { raw_request, raw_response } = wireExchangeToExportRaw({
      url: 'https://api.anthropic.com/v1/messages',
      method: 'POST',
      requestBody,
      responseBody,
      timestamp: '2026-12-05T00:00:00.000Z'
    });
    const both = `${raw_request.body}\n${raw_response.body}`;
    expect(both).not.toMatch(/private plan|quoted|SIG-REQ|SIG-RES|OPAQUE-REQ|OPAQUE-RES/);
    expect(raw_request.body).toContain('"thinking":"[thinking: 12 chars]"');
    expect(raw_request.body).toContain('IMAGEBYTES');
    expect(raw_response.body).toContain('"data":"[thinking: 10 chars]"');
    // Scrubbing twice changes nothing.
    const again = wireExchangeToExportRaw({
      url: 'https://api.anthropic.com/v1/messages',
      method: 'POST',
      requestBody: raw_request.body,
      responseBody: raw_response.body,
      timestamp: '2026-12-05T00:00:00.000Z'
    });
    expect(again.raw_request.body).toBe(raw_request.body);
    expect(again.raw_response.body).toBe(raw_response.body);
  });
});
