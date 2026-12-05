import { describe, expect, it, vi } from 'vitest';
import {
  buildOpenAICompatHeaders,
  buildOpenAICompatRequestBody,
  isReasoningOrFixedTempModel,
  listOpenAICompatModels,
  normalizeOpenAIBaseUrl,
  streamOpenAICompatChat
} from '@/services/ai';
import type { AIRequest, AIStreamEvent } from '@/shared/types';
import { AIProviderError } from '@/shared/types';

function makeSseResponse(chunks: string[], init?: ResponseInit): Response {
  const encoder = new TextEncoder();
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[idx];
      idx += 1;
      if (next !== undefined) {
        controller.enqueue(encoder.encode(next));
      } else {
        controller.close();
      }
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
    ...init
  });
}

async function collectEvents(iter: AsyncIterable<AIStreamEvent>): Promise<AIStreamEvent[]> {
  const events: AIStreamEvent[] = [];
  for await (const ev of iter) {
    events.push(ev);
  }
  return events;
}

describe('OpenAI-compatible providers', () => {
  it('normalizes base URLs (LM Studio /v1) and builds provider-specific headers (OpenRouter, NVIDIA, LM Studio)', () => {
    expect(normalizeOpenAIBaseUrl('lmstudio', 'http://localhost:1234')).toBe('http://localhost:1234/v1');
    expect(normalizeOpenAIBaseUrl('lmstudio', 'http://localhost:1234/v1/')).toBe('http://localhost:1234/v1');

    const orHeaders = buildOpenAICompatHeaders('openrouter', { apiKey: 'sk-or-v1-test' }, true);
    expect(orHeaders.Authorization).toBe('Bearer sk-or-v1-test');
    expect(orHeaders['HTTP-Referer']).toBe('https://github.com/kccarlos/WuKongMind');
    expect(orHeaders['X-Title']).toBe('WukongMind');
    expect(orHeaders.Accept).toBe('text/event-stream');

    const nvHeaders = buildOpenAICompatHeaders('nvidia', { apiKey: 'nvapi-test' }, true);
    expect(nvHeaders.Accept).toBe('text/event-stream');

    const lmHeaders = buildOpenAICompatHeaders('lmstudio', {}, true);
    expect(lmHeaders.Authorization).toBeUndefined();
  });

  it('detects reasoning / fixed-temperature models accurately', () => {
    expect(isReasoningOrFixedTempModel('o3-mini')).toBe(true);
    expect(isReasoningOrFixedTempModel('gpt-5.4-mini')).toBe(true);
    expect(isReasoningOrFixedTempModel('deepseek/deepseek-reasoner')).toBe(true);
    expect(isReasoningOrFixedTempModel('grok-4.3')).toBe(true);
    expect(isReasoningOrFixedTempModel('grok-4.20-0309-non-reasoning')).toBe(false);
    expect(isReasoningOrFixedTempModel('gpt-4o-mini')).toBe(false);
  });

  it('streams text deltas, assembles split incremental tool_calls, attaches vision images, and parses usage + cached tokens', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Checking "}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_page","arguments":"{\\"mo"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"de\\":\\"text\\"}"}},{"index":1,"id":"call_2","function":{"name":"tabs","arguments":"{bad"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":25,"prompt_tokens_details":{"cached_tokens":40}}}\n\n',
        'data: [DONE]\n\n'
      ]);
    });

    const request: AIRequest = {
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      role: 'agent',
      systemPrompt: 'You are WukongMind.',
      temperature: 0.2,
      maxTokens: 1024,
      recordWire: true,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this' },
            { type: 'image', mediaType: 'image/jpeg', data: '/9j/abc==' }
          ]
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_call', id: 'call_0', name: 'screenshot', arguments: { area: 'visible' } }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'call_0',
              toolName: 'screenshot',
              content: 'Captured.',
              isError: false,
              images: [{ mediaType: 'image/png', data: 'iVBOR==' }]
            }
          ]
        }
      ],
      tools: [
        {
          name: 'read_page',
          description: 'Read page',
          inputSchema: { type: 'object', properties: { mode: { type: 'string' } } }
        }
      ]
    };

    const events = await collectEvents(streamOpenAICompatChat(request, { apiKey: 'sk-proj-secret12345678901234567890' }, { fetchImpl }));

    const capturedBody = capturedBodies[0];
    expect(capturedBody).toBeDefined();
    expect(capturedBody?.stream_options).toEqual({ include_usage: true });
    expect(capturedBody?.temperature).toBe(0.2);
    expect(capturedBody?.max_tokens).toBe(1024);

    // Tool result screenshot must be followed by a synthetic user message with image_url.
    const msgs = capturedBody?.messages as Array<Record<string, unknown>>;
    expect(msgs.some(m => m.role === 'tool' && m.tool_call_id === 'call_0')).toBe(true);
    const lastMsg = msgs[msgs.length - 1];
    expect(lastMsg?.role).toBe('user');
    expect(JSON.stringify(lastMsg?.content)).toContain('data:image/png;base64,iVBOR==');

    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'Checking ' }]);
    const toolCalls = events.filter(e => e.type === 'tool_call');
    expect(toolCalls).toEqual([
      { type: 'tool_call', call: { id: 'call_1', name: 'read_page', arguments: { mode: 'text' } } },
      { type: 'tool_call', call: { id: 'call_2', name: 'tabs', arguments: {}, rawArgumentsJson: '{bad' } }
    ]);
    expect(events.find(e => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 40 }
    });

    const wireEv = events.find(e => e.type === 'wire');
    expect(wireEv?.type).toBe('wire');
    if (wireEv?.type === 'wire') {
      expect(wireEv.exchange.requestHeaders?.authorization).toBe('[REDACTED]');
      expect(wireEv.exchange.requestBody).not.toContain('sk-proj-secret');
    }
  });

  it('uses max_completion_tokens & omits temperature for OpenAI reasoning models, and omits stream_options for NVIDIA/LM Studio', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    });

    await collectEvents(
      streamOpenAICompatChat(
        {
          providerId: 'openai',
          modelId: 'o3',
          role: 'agent',
          systemPrompt: '',
          temperature: 0.5,
          maxTokens: 2048,
          messages: [{ role: 'user', content: 'hi' }]
        },
        { apiKey: 'sk-test' },
        { fetchImpl }
      )
    );
    expect(bodies[0]?.temperature).toBeUndefined();
    expect(bodies[0]?.max_tokens).toBeUndefined();
    expect(bodies[0]?.max_completion_tokens).toBe(2048);

    await collectEvents(
      streamOpenAICompatChat(
        {
          providerId: 'nvidia',
          modelId: 'meta/llama-3.3-70b-instruct',
          role: 'summary',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'hi' }]
        },
        { apiKey: 'nvapi-test' },
        { fetchImpl }
      )
    );
    expect(bodies[1]?.stream_options).toBeUndefined();
  });

  it('retries once dropping stream_options or stepping down response_format on 400/422, and emits wire on HTTP error', async () => {
    let callCount = 0;
    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (callCount === 1) {
        return new Response('{"error":{"message":"Extra inputs are not permitted: stream_options"}}', { status: 422 });
      }
      if (callCount === 2) {
        return new Response('{"error":{"message":"response_format json_schema is unsupported"}}', { status: 400 });
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"},"finish_reason":"stop"}],"x_groq":{"usage":{"prompt_tokens":10,"completion_tokens":5}}}\n\n',
        'data: [DONE]\n\n'
      ]);
    });

    const events = await collectEvents(
      streamOpenAICompatChat(
        {
          providerId: 'groq',
          modelId: 'llama-3.1-8b-instant',
          role: 'scripts',
          systemPrompt: '',
          jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          messages: [{ role: 'user', content: 'go' }]
        },
        { apiKey: 'gsk_test12345678901234567890' },
        { fetchImpl }
      )
    );

    expect(callCount).toBe(3);
    expect(seenBodies[0]?.stream_options).toEqual({ include_usage: true });
    expect(seenBodies[1]?.stream_options).toBeUndefined();
    expect((seenBodies[2]?.response_format as Record<string, unknown>)?.type).toBe('json_object');
    expect(events.find(e => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 5 }
    });

    // Verify wire event is emitted even on HTTP 500 error when recordWire: true.
    const failingFetch = vi.fn(async () => new Response('{"error":{"message":"Upstream failure"}}', { status: 500 }));
    const capturedEvents: AIStreamEvent[] = [];
    let caughtError: unknown;
    try {
      for await (const ev of streamOpenAICompatChat(
        {
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
          role: 'summary',
          systemPrompt: '',
          recordWire: true,
          messages: [{ role: 'user', content: 'hi' }]
        },
        { apiKey: 'sk-deepseek-secret' },
        { fetchImpl: failingFetch }
      )) {
        capturedEvents.push(ev);
      }
    } catch (err: unknown) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(AIProviderError);
    expect((caughtError as AIProviderError).code).toBe('SERVER_ERROR');
    expect((caughtError as AIProviderError).retryable).toBe(true);
    expect(capturedEvents.some(e => e.type === 'wire' && e.exchange.status === 500)).toBe(true);
  });

  it('lists and filters OpenRouter (public, no key) and OpenAI /models accurately', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('openrouter.ai')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'openai/gpt-4o',
                name: 'GPT-4o',
                context_length: 128000,
                architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }
              },
              {
                id: 'openai/text-embedding-3-large',
                architecture: { input_modalities: ['text'], output_modalities: ['embeddings'] }
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: 'gpt-4o-mini', created: 200 },
            { id: 'gpt-3.5-turbo-instruct', created: 300 },
            { id: 'dall-e-3', created: 400 },
            { id: 'o3-mini', created: 500 }
          ]
        }),
        { status: 200 }
      );
    });

    const orModels = await listOpenAICompatModels('openrouter', {}, { fetchImpl });
    expect(orModels).toHaveLength(1);
    expect(orModels[0]).toMatchObject({
      id: 'openai/gpt-4o',
      supportsImages: true,
      supportsImageInput: true,
      contextWindow: 128000
    });

    const oaModels = await listOpenAICompatModels('openai', { apiKey: 'sk-test' }, { fetchImpl });
    expect(oaModels.map(m => m.id)).toEqual(['o3-mini', 'gpt-4o-mini']);
  });

  it('handles omitted delta.tool_calls index, repeated function.name chunks, and preserves mixed tool_result + text/image parts', async () => {
    // 1. Omitted index + repeated function.name across chunks
    const fetchImpl = vi.fn(async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","type":"function","function":{"name":"tool_a","arguments":"{\\"x\\":1}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_b","type":"function","function":{"name":"tool_b","arguments":"{\\"y\\":2}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"call_c","function":{"name":"read_page","arguments":"{\\"mode\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"function":{"name":"read_page","arguments":"\\"text\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n'
      ])
    );

    const events = await collectEvents(
      streamOpenAICompatChat(
        {
          providerId: 'groq',
          modelId: 'llama-3.1-8b-instant',
          role: 'agent',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'run tools' }]
        },
        { apiKey: 'gsk_test12345678901234567890' },
        { fetchImpl }
      )
    );

    expect(events.filter(e => e.type === 'tool_call')).toEqual([
      { type: 'tool_call', call: { id: 'call_a', name: 'tool_a', arguments: { x: 1 } } },
      { type: 'tool_call', call: { id: 'call_b', name: 'tool_b', arguments: { y: 2 } } },
      { type: 'tool_call', call: { id: 'call_c', name: 'read_page', arguments: { mode: 'text' } } }
    ]);

    // 2. Mixed AIMessage with tool_result + trailing <page_context> text (and screenshot image)
    const body = buildOpenAICompatRequestBody(
      'openai',
      {
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        role: 'agent',
        systemPrompt: '',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                toolCallId: 'c1',
                toolName: 'read_page',
                content: 'ok',
                isError: false,
                images: [{ mediaType: 'image/png', data: 'iVBOR==' }]
              },
              { type: 'text', text: '<page_context>url: https://example.com</page_context>' }
            ]
          }
        ]
      },
      { includeStreamOptions: false, responseFormatMode: 'none' }
    );
    const msgs = body.messages as Array<Record<string, unknown>>;
    expect(msgs).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '<page_context>url: https://example.com</page_context>' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBOR==' } }
        ]
      }
    ]);

    // Pure text + tool_result without images emits concise string user message
    const textOnlyBody = buildOpenAICompatRequestBody(
      'openai',
      {
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        role: 'agent',
        systemPrompt: '',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'tool_result', toolCallId: 'c2', toolName: 'read_page', content: 'ok', isError: false },
              { type: 'text', text: '<page_context>url: https://example.com</page_context>' }
            ]
          }
        ]
      },
      { includeStreamOptions: false, responseFormatMode: 'none' }
    );
    expect(textOnlyBody.messages).toEqual([
      { role: 'tool', tool_call_id: 'c2', content: 'ok' },
      { role: 'user', content: '<page_context>url: https://example.com</page_context>' }
    ]);
  });

  it('supports combined 7-attempt fallback chain and emits wire before JSON.parse on malformed non-streaming 200 JSON', async () => {
    // 1. Combined fallback: stream_options(400) + json_schema(400) + json_object(400) + 3x 402 max_tokens step-down -> 7th succeeds
    let attempts = 0;
    const chainFetch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('{"error":{"message":"unknown field stream_options"}}', { status: 400 });
      }
      if (attempts === 2) {
        return new Response('{"error":{"message":"json_schema unsupported"}}', { status: 400 });
      }
      if (attempts === 3) {
        return new Response('{"error":{"message":"response_format unsupported"}}', { status: 400 });
      }
      if (attempts >= 4 && attempts <= 6) {
        return new Response('{"error":{"message":"max_tokens exceeds credits"}}', { status: 402 });
      }
      return makeSseResponse(['data: {"choices":[{"delta":{"content":"finally ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    });

    const chainEvents = await collectEvents(
      streamOpenAICompatChat(
        {
          providerId: 'openrouter',
          modelId: 'openai/gpt-4o-mini',
          role: 'agent',
          systemPrompt: '',
          maxTokens: 8192,
          jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          messages: [{ role: 'user', content: 'hi' }]
        },
        { apiKey: 'sk-or-v1-test1234567890' },
        { fetchImpl: chainFetch }
      )
    );
    expect(attempts).toBe(7);
    expect(chainEvents.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'finally ok' }]);

    // 2. Non-streaming 200 OK with invalid JSON still emits redacted wire event before throwing STREAM_PARSE_ERROR
    const badJsonFetch = vi.fn(
      async () => new Response('{not valid json', { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    const badJsonEvents: AIStreamEvent[] = [];
    let caught: unknown;
    try {
      for await (const ev of streamOpenAICompatChat(
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          role: 'summary',
          systemPrompt: '',
          recordWire: true,
          messages: [{ role: 'user', content: 'hi' }]
        },
        { apiKey: 'sk-proj-secret1234567890123456' },
        { fetchImpl: badJsonFetch }
      )) {
        badJsonEvents.push(ev);
      }
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AIProviderError);
    expect((caught as AIProviderError).code).toBe('STREAM_PARSE_ERROR');
    expect(badJsonEvents.some(e => e.type === 'wire' && e.exchange.responseBody === '{not valid json')).toBe(true);
  });

  it('keeps Call 2+ intact when omitted-index continuation chunks omit id and repeat or stream function.name (Twists 1B-1D + new calls + multi-call batches)', async () => {
    const runStream = async (chunks: string[]) => {
      const fetchImpl = vi.fn(async () => makeSseResponse(chunks));
      const events = await collectEvents(
        streamOpenAICompatChat(
          {
            providerId: 'groq',
            modelId: 'llama-3.1-8b-instant',
            role: 'agent',
            systemPrompt: '',
            messages: [{ role: 'user', content: 'run tools' }]
          },
          { apiKey: 'gsk_test12345678901234567890' },
          { fetchImpl }
        )
      );
      return events.filter(e => e.type === 'tool_call').map(e => e.call);
    };

    // Twist 1B: Call 0 complete, Call 1 partial JSON args, Chunk 3 omits index & id and repeats function.name
    const calls1B = await runStream([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","type":"function","function":{"name":"tool_a","arguments":"{\\"x\\":1}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_b","type":"function","function":{"name":"tool_b","arguments":"{\\"y\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"tool_b","arguments":"2}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n'
    ]);
    expect(calls1B).toEqual([
      { id: 'call_a', name: 'tool_a', arguments: { x: 1 } },
      { id: 'call_b', name: 'tool_b', arguments: { y: 2 } }
    ]);

    // Twist 1C: Call 1 header with empty arguments, Chunk 3 omits index & id and repeats function.name
    const calls1C = await runStream([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","type":"function","function":{"name":"tool_a","arguments":"{\\"x\\":1}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_b","type":"function","function":{"name":"tool_b","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"tool_b","arguments":"{\\"y\\":2}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n'
    ]);
    expect(calls1C).toEqual([
      { id: 'call_a', name: 'tool_a', arguments: { x: 1 } },
      { id: 'call_b', name: 'tool_b', arguments: { y: 2 } }
    ]);

    // Twist 1D: Call 1 streams function.name in pieces ("read_" then "page") without index or id on chunk 3
    const calls1D = await runStream([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","type":"function","function":{"name":"tool_a","arguments":"{\\"x\\":1}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_b","type":"function","function":{"name":"read_","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"page","arguments":"{\\"mode\\":\\"text\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n'
    ]);
    expect(calls1D).toEqual([
      { id: 'call_a', name: 'tool_a', arguments: { x: 1 } },
      { id: 'call_b', name: 'read_page', arguments: { mode: 'text' } }
    ]);

    // Brand-new omitted-index & omitted-id calls after previous call is complete, plus multi-call batch
    const callsSequentialAndBatch = await runStream([
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"tool_a","arguments":"{\\"x\\":1}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"tool_b","arguments":"{\\"y\\":2}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"tool_c","arguments":"{\\"z\\":"}},{"function":{"name":"tool_d","arguments":"{\\"w\\":4}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"function":{"arguments":"3}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n'
    ]);
    expect(callsSequentialAndBatch).toEqual([
      { id: 'call-0', name: 'tool_a', arguments: { x: 1 } },
      { id: 'call-1', name: 'tool_b', arguments: { y: 2 } },
      { id: 'call-2', name: 'tool_c', arguments: { z: 3 } },
      { id: 'call-3', name: 'tool_d', arguments: { w: 4 } }
    ]);
  });
  it('steps max_tokens down from large budgets (16k to 1k) on a 402 or a 400/422 that names the token limit', async () => {
    const sent: number[] = [];
    const limitFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens: number };
      sent.push(body.max_tokens);
      if (body.max_tokens > 8192) {
        return new Response('{"error":{"message":"max_tokens exceeds credits"}}', { status: 402 });
      }
      if (body.max_tokens > 4096) {
        return new Response('{"error":{"message":"Invalid max_tokens value, the valid range of max_tokens is [1, 4096]"}}', {
          status: 400
        });
      }
      return makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    });
    const events = await collectEvents(
      streamOpenAICompatChat(
        {
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
          role: 'agent',
          systemPrompt: '',
          maxTokens: 32_000,
          messages: [{ role: 'user', content: 'hi' }]
        },
        { apiKey: 'sk-test1234567890abcdef' },
        { fetchImpl: limitFetch }
      )
    );
    expect(sent).toEqual([32_000, 16_384, 8192, 4096]);
    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'ok' }]);
  });

  it('does not step max_tokens down when the provider says the parameter itself is not supported', async () => {
    const limitFetch = vi.fn(
      async () =>
        new Response('{"error":{"message":"Unsupported parameter: \'max_tokens\' is not supported with this model."}}', { status: 400 })
    );
    await expect(
      collectEvents(
        streamOpenAICompatChat(
          {
            providerId: 'openai',
            modelId: 'gpt-4o',
            role: 'agent',
            systemPrompt: '',
            maxTokens: 16_384,
            messages: [{ role: 'user', content: 'hi' }]
          },
          { apiKey: 'sk-test1234567890abcdef' },
          { fetchImpl: limitFetch }
        )
      )
    ).rejects.toBeInstanceOf(AIProviderError);
    expect(limitFetch).toHaveBeenCalledTimes(1);
  });

  it('sends no thinking blocks to OpenAI-compatible providers', () => {
    const body = buildOpenAICompatRequestBody(
      'openrouter',
      {
        providerId: 'openrouter',
        modelId: 'openai/gpt-5',
        role: 'agent',
        systemPrompt: '',
        messages: [
          { role: 'user', content: 'Go' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'secret plan', signature: 'SIG' },
              { type: 'redacted_thinking', data: 'OPAQUE' },
              { type: 'text', text: 'Reading.' }
            ]
          }
        ]
      },
      { includeStreamOptions: false, responseFormatMode: 'none' }
    );
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('secret plan');
    expect(serialized).not.toContain('SIG');
    expect(serialized).not.toContain('OPAQUE');
    expect(serialized).toContain('Reading.');
  });
});

describe('OpenRouter prompt caching for Anthropic models', () => {
  const flags = { includeStreamOptions: true, responseFormatMode: 'none' as const };
  const request = (modelId: string, messages: AIRequest['messages']): AIRequest => ({
    providerId: 'openrouter',
    modelId,
    role: 'agent',
    systemPrompt: 'You are an agent.',
    messages
  });
  const toolTurn: AIRequest['messages'] = [
    { role: 'user', content: 'Read it' },
    { role: 'assistant', content: [{ type: 'tool_call', id: 'c1', name: 'read_page', arguments: {} }] },
    { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c1', toolName: 'read_page', content: 'PAGE', isError: false }] }
  ];
  const marker = { type: 'ephemeral' };

  it('marks the system prompt and the last message block for anthropic/* models', () => {
    const body = buildOpenAICompatRequestBody('openrouter', request('anthropic/claude-sonnet-4.5', toolTurn), flags);
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({ role: 'system', content: [{ type: 'text', text: 'You are an agent.', cache_control: marker }] });
    expect(messages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: [{ type: 'text', text: 'PAGE', cache_control: marker }]
    });
    // Only the last message: earlier ones keep their plain string form (the cached prefix stays byte-identical).
    expect(messages[1]).toEqual({ role: 'user', content: 'Read it' });
    expect(JSON.stringify(body).match(/cache_control/g)).toHaveLength(2);
  });

  it('marks the last part of a multi-part (image) last message', () => {
    const body = buildOpenAICompatRequestBody(
      'openrouter',
      request('anthropic/claude-opus-4.1', [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', mediaType: 'image/png', data: 'AAAA' }
          ]
        }
      ]),
      flags
    );
    const last = (body.messages as Array<{ content: Array<Record<string, unknown>> }>).at(-1);
    expect(last?.content[0]?.cache_control).toBeUndefined();
    expect(last?.content[1]?.cache_control).toEqual(marker);
  });

  it('adds no markers for non-Anthropic models or other providers', () => {
    for (const [providerId, modelId] of [
      ['openrouter', 'openai/gpt-4o'],
      ['openrouter', 'google/gemini-2.5-pro'],
      ['openai', 'gpt-4o']
    ] as const) {
      const body = buildOpenAICompatRequestBody(providerId, { ...request(modelId, toolTurn), providerId }, flags);
      expect(JSON.stringify(body)).not.toContain('cache_control');
    }
  });

  it('parses OpenRouter cache read and write token counts', async () => {
    const fetchImpl = vi.fn(async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":800,"cache_write_tokens":300}}}\n\n',
        'data: [DONE]\n\n'
      ])
    );
    const events = await collectEvents(
      streamOpenAICompatChat(request('anthropic/claude-sonnet-4.5', toolTurn), { apiKey: 'sk-or-test' }, { fetchImpl })
    );
    const done = events.find(event => event.type === 'done');
    expect(done?.type === 'done' && done.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 5,
      cacheReadTokens: 800,
      cacheWriteTokens: 300
    });
  });
});

describe('OpenRouter prompt caching for Anthropic models', () => {
  const flags = { includeStreamOptions: true, responseFormatMode: 'none' as const };
  const request = (modelId: string, messages: AIRequest['messages']): AIRequest => ({
    providerId: 'openrouter',
    modelId,
    role: 'agent',
    systemPrompt: 'You are an agent.',
    messages
  });
  const toolTurn: AIRequest['messages'] = [
    { role: 'user', content: 'Read it' },
    { role: 'assistant', content: [{ type: 'tool_call', id: 'c1', name: 'read_page', arguments: {} }] },
    { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c1', toolName: 'read_page', content: 'PAGE', isError: false }] }
  ];
  const marker = { type: 'ephemeral' };

  it('marks the system prompt and the last message block for anthropic/* models', () => {
    const body = buildOpenAICompatRequestBody('openrouter', request('anthropic/claude-sonnet-4.5', toolTurn), flags);
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toEqual({ role: 'system', content: [{ type: 'text', text: 'You are an agent.', cache_control: marker }] });
    expect(messages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: [{ type: 'text', text: 'PAGE', cache_control: marker }]
    });
    // Only the last message: earlier ones keep their plain string form (the cached prefix stays byte-identical).
    expect(messages[1]).toEqual({ role: 'user', content: 'Read it' });
    expect(JSON.stringify(body).match(/cache_control/g)).toHaveLength(2);
  });

  it('marks the last part of a multi-part (image) last message', () => {
    const body = buildOpenAICompatRequestBody(
      'openrouter',
      request('anthropic/claude-opus-4.1', [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', mediaType: 'image/png', data: 'AAAA' }
          ]
        }
      ]),
      flags
    );
    const last = (body.messages as Array<{ content: Array<Record<string, unknown>> }>).at(-1);
    expect(last?.content[0]?.cache_control).toBeUndefined();
    expect(last?.content[1]?.cache_control).toEqual(marker);
  });

  it('adds no markers for non-Anthropic models or other providers', () => {
    for (const [providerId, modelId] of [
      ['openrouter', 'openai/gpt-4o'],
      ['openrouter', 'google/gemini-2.5-pro'],
      ['openai', 'gpt-4o']
    ] as const) {
      const body = buildOpenAICompatRequestBody(providerId, { ...request(modelId, toolTurn), providerId }, flags);
      expect(JSON.stringify(body)).not.toContain('cache_control');
    }
  });

  it('parses OpenRouter cache read and write token counts', async () => {
    const fetchImpl = vi.fn(async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":800,"cache_write_tokens":300}}}\n\n',
        'data: [DONE]\n\n'
      ])
    );
    const events = await collectEvents(
      streamOpenAICompatChat(request('anthropic/claude-sonnet-4.5', toolTurn), { apiKey: 'sk-or-test' }, { fetchImpl })
    );
    const done = events.find(event => event.type === 'done');
    expect(done?.type === 'done' && done.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 5,
      cacheReadTokens: 800,
      cacheWriteTokens: 300
    });
  });
});
