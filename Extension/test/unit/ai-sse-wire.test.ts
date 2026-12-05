import { describe, expect, it } from 'vitest';
import {
  buildRedactedWireExchange,
  classifyFetchError,
  classifyHttpStatus,
  collectCredentialSecrets,
  extractProviderErrorInfo,
  isRetryableStatus,
  iterateNdjsonLines,
  iterateSseEvents,
  parseRetryAfterMs,
  redactWireBody,
  scrubThinkingFromWireBody,
  redactWireHeaders,
  redactWireUrl,
  sanitizeErrorMessage,
  stripDataUriPrefix,
  toDataUri,
  WireBodyAccumulator
} from '@/services/ai';
import { AIProviderError } from '@/shared/types';

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index];
      index += 1;
      if (next !== undefined) {
        controller.enqueue(next);
      } else {
        controller.close();
      }
    }
  });
}

describe('SSE and NDJSON streaming parsers', () => {
  it('handles 1-byte chunk splits, multi-byte UTF-8 CJK/emoji, split CRLF, comments, multi-line data, and EOF flush', async () => {
    const encoder = new TextEncoder();
    const raw =
      ': OPENROUTER PROCESSING\r\n'
      + 'event: message_start\r\n'
      + 'data: {"text":"你好🌍"}\r\n'
      + '\r\n'
      + 'data: line1\r\n'
      + 'data:line2\n'
      + '\n'
      + 'event: tail\n'
      + 'data: {"final":true}';

    const bytes = encoder.encode(raw);
    // Split every single byte into its own chunk so multi-byte UTF-8 and \r\n are guaranteed to split.
    const singleByteChunks = Array.from(bytes, b => new Uint8Array([b]));

    const rawChunks: string[] = [];
    const events: Array<{ event: string; data: string }> = [];
    for await (const ev of iterateSseEvents(streamFromChunks(singleByteChunks), {
      onRawChunk: chunk => rawChunks.push(chunk)
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      { event: 'message_start', data: '{"text":"你好🌍"}' },
      { event: 'message', data: 'line1\nline2' },
      { event: 'tail', data: '{"final":true}' }
    ]);
    expect(rawChunks.join('')).toBe(raw);
  });

  it('aborts SSE stream cleanly via AbortSignal', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode('data: first\n\n'));
      }
    });

    const received: string[] = [];
    await expect(async () => {
      for await (const ev of iterateSseEvents(stream, { signal: controller.signal })) {
        received.push(ev.data);
        controller.abort();
      }
    }).rejects.toThrow(/aborted/i);
    expect(received).toEqual(['first']);
  });

  it('parses NDJSON lines across split multi-byte UTF-8 and CRLF boundaries including trailing line without newline', async () => {
    const encoder = new TextEncoder();
    const raw = '{"a":"悟空"}\r\n\r\n{"b":"🚀"}\n{"c":3}';
    const bytes = encoder.encode(raw);
    const chunks = Array.from(bytes, b => new Uint8Array([b]));

    const lines: string[] = [];
    for await (const line of iterateNdjsonLines(streamFromChunks(chunks))) {
      lines.push(line);
    }

    expect(lines).toEqual(['{"a":"悟空"}', '{"b":"🚀"}', '{"c":3}']);
  });

  it('aborts mid-chunk without leaking remaining buffered SSE events or NDJSON lines and releases reader lock', async () => {
    const encoder = new TextEncoder();

    const sseAc = new AbortController();
    const sseStream = streamFromChunks([encoder.encode('data: 1\n\ndata: 2\n\ndata: 3\n\n')]);
    const sseReceived: string[] = [];
    await expect(async () => {
      for await (const ev of iterateSseEvents(sseStream, { signal: sseAc.signal })) {
        sseReceived.push(ev.data);
        sseAc.abort();
      }
    }).rejects.toThrow(/aborted/i);
    expect(sseReceived).toEqual(['1']);
    expect(sseStream.locked).toBe(false);

    const ndjsonAc = new AbortController();
    const ndjsonStream = streamFromChunks([encoder.encode('{"n":1}\n{"n":2}\n{"n":3}\n')]);
    const ndjsonReceived: string[] = [];
    await expect(async () => {
      for await (const line of iterateNdjsonLines(ndjsonStream, { signal: ndjsonAc.signal })) {
        ndjsonReceived.push(line);
        ndjsonAc.abort();
      }
    }).rejects.toThrow(/aborted/i);
    expect(ndjsonReceived).toEqual(['{"n":1}']);
    expect(ndjsonStream.locked).toBe(false);
  });

  it('never invokes onRawChunk when AbortSignal aborts in the same microtask turn as chunk enqueue', async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl;
      }
    });

    const ac = new AbortController();
    const rawChunks: string[] = [];
    const events: Array<{ event: string; data: string }> = [];
    const gen = iterateSseEvents(stream, {
      signal: ac.signal,
      onRawChunk: chunk => rawChunks.push(chunk)
    });

    const pendingNext = gen.next();
    streamController?.enqueue(encoder.encode('data: post-abort-secret\n\n'));
    ac.abort();

    await expect(pendingNext).rejects.toThrow(/aborted/i);
    expect(rawChunks).toEqual([]);
    expect(events).toEqual([]);
    expect(stream.locked).toBe(false);
  });
});

describe('Wire capture & secret redaction', () => {
  it('redacts denylisted & heuristic secret headers while preserving safe allowlisted headers', () => {
    const headers = new Headers({
      Authorization: 'Bearer sk-live-secret-12345678901234567890',
      'X-API-Key': 'sk-ant-1234567890abcdef1234567890',
      'x-goog-api-key': 'AIzaSyDummyKeyValue123456789012345678',
      Cookie: 'session=secret-cookie',
      'Set-Cookie': 'sid=abc; HttpOnly',
      'X-Custom-Secret-Token': 'top-secret',
      'X-Session-Sig': 'signed-value',
      'Anthropic-Version': '2023-06-01',
      'Anthropic-Dangerous-Direct-Browser-Access': 'true',
      'Content-Type': 'application/json',
      'X-RateLimit-Remaining': '42',
      Location: 'https://example.com/callback?key=leaked123&ok=1'
    });

    const redacted = redactWireHeaders(headers, ['sk-live-secret-12345678901234567890']);

    expect(redacted.authorization).toBe('[REDACTED]');
    expect(redacted['x-api-key']).toBe('[REDACTED]');
    expect(redacted['x-goog-api-key']).toBe('[REDACTED]');
    expect(redacted.cookie).toBe('[REDACTED]');
    expect(redacted['set-cookie']).toBe('[REDACTED]');
    expect(redacted['x-custom-secret-token']).toBe('[REDACTED]');
    expect(redacted['x-session-sig']).toBe('[REDACTED]');
    expect(redacted['anthropic-version']).toBe('2023-06-01');
    expect(redacted['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(redacted['content-type']).toBe('application/json');
    expect(redacted['x-ratelimit-remaining']).toBe('42');
    expect(redacted.location).toBe('https://example.com/callback?key=[REDACTED]&ok=1');
  });

  it('redacts URL userinfo, query keys, extended params, hash tokens, and ya29 OAuth tokens', () => {
    const url =
      'https://alice:hunter2@api.example.com/v1/models?key=AIzaSy123456789012345678901234567890&x-goog-api-key=secret2&ok=yes#access_token=ya29.a0AfH6SM_secret_token';
    const redacted = redactWireUrl(url, ['hunter2']);
    expect(redacted).not.toContain('hunter2');
    expect(redacted).not.toContain('AIzaSy');
    expect(redacted).not.toContain('secret2');
    expect(redacted).not.toContain('ya29.');
    expect(redacted).toContain('ok=yes');
  });

  it('redacts explicit secrets, provider prefixes, ya29 tokens, and echoed JSON secret fields in bodies', () => {
    const raw = JSON.stringify({
      echo: 'sk-ant-api03-1234567890abcdef1234567890',
      oauth: 'ya29.a0AfH6SM_very_secret_oauth_token',
      api_key: 'custom-inline-secret',
      authorization: 'Bearer my-bearer-token',
      safe: 'hello world'
    });

    const { body, truncated } = redactWireBody(raw, { knownSecrets: ['my-bearer-token'] });
    expect(truncated).toBe(false);
    expect(body).not.toContain('sk-ant-api03');
    expect(body).not.toContain('ya29.');
    expect(body).not.toContain('custom-inline-secret');
    expect(body).not.toContain('my-bearer-token');
    expect(body).toContain('"safe":"hello world"');
  });

  it('prevents boundary-split secret leaks when WireBodyAccumulator truncates streaming responses', () => {
    const secret = 'SUPER_SECRET_TOKEN_XYZ_987654321';
    const maxChars = 100;
    const acc = new WireBodyAccumulator(maxChars);

    // Position the 32-char secret across the 100-char boundary (chars 80..112).
    const prefix = 'A'.repeat(80);
    const suffix = 'B'.repeat(200);
    acc.append(prefix);
    acc.append(secret.slice(0, 15));
    acc.append(secret.slice(15));
    acc.append(suffix);

    const result = acc.finalize([secret]);
    expect(result.truncated).toBe(true);
    expect(result.body).not.toContain('SUPER_SECRET');
    expect(result.body).not.toContain('XYZ_987654321');
    expect(result.body).toContain('[REDACTED_API_KEY]');
    expect(result.body).toContain('[TRUNCATED');

    // Also verify a secret starting at char 95..127 leaks zero raw secret characters.
    const edgeAcc = new WireBodyAccumulator(maxChars);
    edgeAcc.append('Z'.repeat(95) + secret + 'Y'.repeat(50));
    const edgeResult = edgeAcc.finalize([secret]);
    expect(edgeResult.truncated).toBe(true);
    expect(edgeResult.body).not.toContain('SUPER');
    expect(edgeResult.body).not.toContain('987654321');
  });

  it('builds a full redacted AIWireExchange and collects Bearer/accessToken credential variants', () => {
    const secrets = collectCredentialSecrets({ apiKey: 'Bearer my-tok-123', accessToken: 'ya29.token1234567890' });
    expect(secrets).toContain('my-tok-123');
    expect(secrets).toContain('ya29.token1234567890');

    const exchange = buildRedactedWireExchange(
      {
        url: 'https://api.openai.com/v1/chat/completions?api_key=my-tok-123',
        method: 'post',
        requestHeaders: { Authorization: 'Bearer my-tok-123', 'Content-Type': 'application/json' },
        requestBody: '{"msg":"hi","token":"my-tok-123"}',
        status: 429,
        responseHeaders: { 'Retry-After': '5' },
        responseBody: '{"error":"rate limit for my-tok-123"}',
        durationMs: 120,
        providerId: 'openai',
        modelId: 'gpt-4o-mini'
      },
      { knownSecrets: secrets }
    );

    expect(exchange.method).toBe('POST');
    expect(exchange.status).toBe(429);
    expect(exchange.url).not.toContain('my-tok-123');
    expect(exchange.requestHeaders?.authorization).toBe('[REDACTED]');
    expect(exchange.requestBody).not.toContain('my-tok-123');
    expect(exchange.responseBody).not.toContain('my-tok-123');
  });

  it('strips Bearer prefix from accessToken and extraSecrets in collectCredentialSecrets', () => {
    const secrets = collectCredentialSecrets({ accessToken: 'Bearer custom-vertex-opaque-token-12345' }, [
      'Bearer opaque-other-provider-bearer-999'
    ]);
    expect(secrets).toContain('custom-vertex-opaque-token-12345');
    expect(secrets).toContain('opaque-other-provider-bearer-999');
  });

  it('blocks WireBodyAccumulator shrinkage attacks that try to pull a truncated bufferLimit tail into output', () => {
    const secret = 'MY_SUPER_SECRET_KEY_1234567890_TAIL';
    const acc = new WireBodyAccumulator(200);
    acc.append(`{"access_token":"${'B'.repeat(1180)}"} leaked=${secret}`);
    const result = acc.finalize([secret]);

    expect(result.truncated).toBe(true);
    expect(result.body).toContain('[REDACTED]');
    expect(result.body).toContain('[TRUNCATED');
    expect(result.body).not.toContain('MY_SUPER');
    expect(result.body).not.toContain('SECRET');
    expect(result.body).not.toContain('leaked=');
    expect(result.body).not.toContain('BBBB');

    // Also verify unclosed >1300-char JSON secret field truncated at bufferLimit never leaks value bytes.
    const unclosedAcc = new WireBodyAccumulator(200);
    unclosedAcc.append(`{"access_token":"${'Q'.repeat(1500)}"}`);
    const unclosedResult = unclosedAcc.finalize([]);
    expect(unclosedResult.truncated).toBe(true);
    expect(unclosedResult.body).not.toContain('QQQQ');
    expect(unclosedResult.body).toContain('[REDACTED]');
  });

  it('redacts concatenated/plural secret headers, relative redirect URL query secrets, hyphenated api-key/password params, and URL-encoded knownSecrets', () => {
    const redactedHeaders = redactWireHeaders({
      'X-ApiKey': 'unlisted-secret-abc',
      'X-AuthToken': 'unlisted-secret-def',
      'X-ClientSecret': 'unlisted-secret-xyz',
      'X-Session-Tokens': 'unlisted-secret-ghi',
      Location: '/oauth/callback?token=unlisted-loc-token&ok=1'
    });

    expect(redactedHeaders['x-apikey']).toBe('[REDACTED]');
    expect(redactedHeaders['x-authtoken']).toBe('[REDACTED]');
    expect(redactedHeaders['x-clientsecret']).toBe('[REDACTED]');
    expect(redactedHeaders['x-session-tokens']).toBe('[REDACTED]');
    expect(redactedHeaders.location).toBe('/oauth/callback?token=[REDACTED]&ok=1');

    const redactedUrl = redactWireUrl(
      'https://api.example.com/v1?api-key=HYPHEN_SECRET_99&refresh_token=RT_88&password=PW_77&passwd=PW_66&custom=my%2Bsecret%2Fkey%3D123&ok=1',
      ['my+secret/key=123']
    );
    expect(redactedUrl).not.toContain('HYPHEN_SECRET_99');
    expect(redactedUrl).not.toContain('RT_88');
    expect(redactedUrl).not.toContain('PW_77');
    expect(redactedUrl).not.toContain('PW_66');
    expect(redactedUrl).not.toContain('my%2Bsecret%2Fkey%3D123');
    expect(redactedUrl).toContain('ok=1');
  });

  it('redacts unclosed JSON secret fields even when bufferLimit splits a JSON escape sequence leaving a trailing backslash', () => {
    const prefix = '{"access_token":"';
    const tokenHead = 'SENSITIVE_TOKEN_VALUE_999_';
    const fillerLen = 1224 - prefix.length - tokenHead.length - 1;

    for (const escapeTail of ['\\nmore_secret"}', '\\"more_secret"}', '\\\\more_secret"}', '\\u003dmore_secret"}', '\\/more_secret"}']) {
      const acc = new WireBodyAccumulator(200); // bufferLimit = 1224
      acc.append(`${prefix}${tokenHead}${'B'.repeat(fillerLen)}${escapeTail}`);
      const result = acc.finalize([]);

      expect(result.truncated).toBe(true);
      expect(result.body).toContain('"access_token":"[REDACTED]');
      expect(result.body).not.toContain('SENSITIVE_TOKEN_VALUE_999_');
      expect(result.body).not.toContain('BBBB');
      expect(result.body).not.toContain('more_secret');
    }
  });
});

describe('AI error classification & Retry-After parsing', () => {
  it('classifies retryable vs fatal HTTP statuses and parses Retry-After & Gemini retryDelay', () => {
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(529)).toBe(true);
    expect(isRetryableStatus(401)).toBe(false);
    expect(isRetryableStatus(400)).toBe(false);

    expect(parseRetryAfterMs('12')).toBe(12_000);
    const futureMs = Date.UTC(2026, 11, 1, 12, 0, 10);
    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(parseRetryAfterMs(new Date(futureMs).toUTCString(), nowMs)).toBe(10_000);

    const rateErr = classifyHttpStatus(
      'gemini',
      429,
      JSON.stringify({
        error: {
          message: 'Quota exceeded for key AIzaSySecret12345678901234567890123456',
          details: [{ retryDelay: '7.5s' }]
        }
      })
    );
    expect(rateErr).toBeInstanceOf(AIProviderError);
    expect(rateErr.code).toBe('RATE_LIMITED');
    expect(rateErr.retryable).toBe(true);
    expect(rateErr.retryAfterMs).toBe(7500);
    expect(rateErr.message).not.toContain('AIzaSySecret');

    const authErr = classifyHttpStatus('openai', 401, '{"error":{"message":"Invalid API key"}}');
    expect(authErr.code).toBe('AUTH_ERROR');
    expect(authErr.retryable).toBe(false);

    const ctxErr = classifyHttpStatus(
      'openai',
      400,
      '{"error":{"message":"This model maximum context length is 128000 tokens","code":"context_length_exceeded"}}'
    );
    expect(ctxErr.code).toBe('CONTEXT_LENGTH_EXCEEDED');
    expect(ctxErr.retryable).toBe(false);

    const nonCtxErr = classifyHttpStatus('openai', 400, '{"error":{"message":"max_tokens must be <= 4096"}}');
    expect(nonCtxErr.code).toBe('INVALID_REQUEST');

    const ollama403 = classifyHttpStatus('ollama', 403, 'Forbidden');
    expect(ollama403.code).toBe('FORBIDDEN');
    expect(ollama403.message).toContain('OLLAMA_ORIGINS');

    const openrouterInfo = extractProviderErrorInfo(
      JSON.stringify({
        error: {
          message: 'Provider returned error',
          metadata: { raw: JSON.stringify({ error: { message: 'Upstream model overloaded', code: 'overloaded' } }) }
        }
      })
    );
    expect(openrouterInfo.message).toContain('Upstream model overloaded');
  });

  it('classifies fetch abort, timeout, and network TypeError accurately', () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = classifyFetchError('openai', new Error('AbortError'), controller.signal);
    expect(aborted.code).toBe('ABORTED');
    expect(aborted.retryable).toBe(false);

    const netErr = classifyFetchError('openai', new TypeError('Failed to fetch sk-proj-1234567890abcdef1234567890'));
    expect(netErr.code).toBe('NETWORK_ERROR');
    expect(netErr.retryable).toBe(true);
    expect(netErr.message).not.toContain('sk-proj-');
  });

  it('sanitizes full rawBody before 400-char message and 2000-char rawBody truncation, and sanitizes rawBody in classifyFetchError', () => {
    const secret = 'MY_CUSTOM_SECRET_TOKEN_999999';

    // 400-char cutoff in plain-text error body
    const err401 = classifyHttpStatus('openai', 401, `${'x'.repeat(390)}${secret} tail`, undefined, [secret]);
    expect(err401.message).not.toContain('MY_CUSTOM');
    expect(err401.message).not.toContain('999999');

    // 2000-char cutoff in JSON rawBody
    const err500 = classifyHttpStatus(
      'openai',
      500,
      JSON.stringify({ error: { message: 'short', details: `${'y'.repeat(1946)}${secret}` } }),
      undefined,
      [secret]
    );
    expect(err500.rawBody).toBeDefined();
    expect(err500.rawBody).not.toContain('MY_CUSTOM');
    expect(err500.rawBody).not.toContain('999999');

    // classifyFetchError must sanitize error.rawBody even when error.message is already clean
    const dirtyRawErr = new AIProviderError('OpenAI error (500): Internal server error', {
      code: 'SERVER_ERROR',
      providerId: 'openai',
      retryable: true,
      status: 500,
      rawBody: '{"debug":"leaked OTHER_PROVIDER_KEY_777888999"}'
    });
    const sanitized = classifyFetchError('openai', dirtyRawErr, undefined, ['OTHER_PROVIDER_KEY_777888999']);
    expect(sanitized.rawBody).not.toContain('OTHER_PROVIDER_KEY_777888999');

    // stripDataUriPrefix and toDataUri handle extra MIME parameters before ;base64,
    expect(stripDataUriPrefix('data:image/png;charset=utf-8;base64,AAAA')).toBe('AAAA');
    expect(toDataUri('image/png', 'data:image/png;charset=utf-8;base64,AAAA')).toBe('data:image/png;charset=utf-8;base64,AAAA');
  });

  it('redacts uppercase/lowercase percent-encoded knownSecrets and hyphenated/extended query params in sanitizeErrorMessage and classifyHttpStatus', () => {
    const secret = 'my+secret/key=123';
    const upperEncoded = encodeURIComponent(secret); // my%2Bsecret%2Fkey%3D123
    const lowerEncoded = upperEncoded.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase()); // my%2bsecret%2fkey%3d123

    const rawBody = `Error calling https://api.example.com/v1?api-key=HYPHEN_ERR_SECRET_99&refresh_token=RT_ERR_88&password=PW_ERR_77&passwd=PW_ERR_66&u=${upperEncoded}&l=${lowerEncoded}&ok=1#x-goog-api-key=HASH_KEY_55`;

    const scrubbed = sanitizeErrorMessage(rawBody, [secret]);
    expect(scrubbed).not.toContain('HYPHEN_ERR_SECRET_99');
    expect(scrubbed).not.toContain('RT_ERR_88');
    expect(scrubbed).not.toContain('PW_ERR_77');
    expect(scrubbed).not.toContain('PW_ERR_66');
    expect(scrubbed).not.toContain('HASH_KEY_55');
    expect(scrubbed).not.toContain(upperEncoded);
    expect(scrubbed).not.toContain(lowerEncoded);
    expect(scrubbed).toContain('ok=1');

    const err = classifyHttpStatus('openai', 401, rawBody, undefined, [secret]);
    expect(err.message).not.toContain('HYPHEN_ERR_SECRET_99');
    expect(err.message).not.toContain(upperEncoded);
    expect(err.message).not.toContain(lowerEncoded);
    expect(err.rawBody).toBeDefined();
    expect(err.rawBody).not.toContain('HYPHEN_ERR_SECRET_99');
    expect(err.rawBody).not.toContain('RT_ERR_88');
    expect(err.rawBody).not.toContain('PW_ERR_77');
    expect(err.rawBody).not.toContain('PW_ERR_66');
    expect(err.rawBody).not.toContain(upperEncoded);
    expect(err.rawBody).not.toContain(lowerEncoded);
  });
  it('keeps no thinking text in a captured body cut off mid-thinking (request and SSE response)', () => {
    const plan = 'private plan that runs on and on';
    const request = `{"messages":[{"content":[{"signature":"SIG-1","thinking":"${plan}","type":"thinking"}],"role":"assistant"}]}`;
    const cut = request.indexOf('runs');
    const { body, truncated } = redactWireBody(request, { maxChars: cut });
    expect(truncated).toBe(true);
    expect(body).not.toMatch(/private|SIG-1/);

    const sse = [
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"secret reasoning goes here"}}',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"OPAQUE-DATA-BLOB"}}',
      ''
    ].join('\n\n');
    for (const maxChars of [sse.indexOf('reasoning'), sse.indexOf('DATA')]) {
      const fits = new WireBodyAccumulator(maxChars);
      fits.append(sse);
      expect(fits.finalize().body).not.toMatch(/secret|reasoning|OPAQUE|BLOB/);
    }
    // Longer than the buffer: capture stops at a hard cut inside the thinking value.
    const long = `data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"${'secret '.repeat(400)}"}}\n\n`;
    const overflow = new WireBodyAccumulator(100);
    overflow.append(long);
    expect(overflow.finalize().body).not.toContain('secret');
  });

  it('scrubs thinking from already-stored truncated traces and allows whitespace around colons', () => {
    const stored = '{"content":[{"signature": "SIG-1", "thinking" : "secret plan\n...[TRUNCATED 99 chars]';
    const scrubbed = scrubThinkingFromWireBody(stored);
    expect(scrubbed).not.toMatch(/secret|SIG-1/);
    expect(scrubbed).toContain('...[TRUNCATED 99 chars]');
    const redacted = scrubThinkingFromWireBody('{"type": "redacted_thinking", "data": "OPAQUE');
    expect(redacted).not.toContain('OPAQUE');
    expect(scrubThinkingFromWireBody(scrubbed)).toBe(scrubbed);
  });
});
