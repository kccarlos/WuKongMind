import { describe, expect, it, vi } from 'vitest';
import { buildAnthropicRequestBody, canonicalJsonStringify, listAnthropicModels, streamAnthropicChat } from '@/services/ai';
import type { AIRequest, AIStreamEvent } from '@/shared/types';
import { AIProviderError } from '@/shared/types';

function makeSseResponse(chunks: string[], status = 200): Response {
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
    status,
    headers: { 'Content-Type': 'text/event-stream' }
  });
}

describe('Anthropic AI client', () => {
  it('canonicalJsonStringify produces byte-identical sorted keys recursively while preserving array order', () => {
    const a = {
      z: 1,
      a: [
        { y: 2, x: 3 },
        { b: 4, a: 5 }
      ],
      m: undefined
    };
    const b = {
      a: [
        { x: 3, y: 2 },
        { a: 5, b: 4 }
      ],
      z: 1
    };
    expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b));
    expect(canonicalJsonStringify(a)).toBe('{"a":[{"x":3,"y":2},{"a":5,"b":4}],"z":1}');

    const withProto = JSON.parse('{"__proto__":{"polluted":true},"b":2,"a":1}') as Record<string, unknown>;
    expect(canonicalJsonStringify(withProto)).toBe('{"__proto__":{"polluted":true},"a":1,"b":2}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('places cache_control on last tool, system block, and newest turn ONLY; coalesces roles; enforces is_error image guard', () => {
    const req: AIRequest = {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      role: 'agent',
      systemPrompt: 'System instructions',
      temperature: 0.3,
      messages: [
        { role: 'user', content: 'Turn 1' },
        { role: 'user', content: '   ' }, // Empty text must be dropped!
        {
          role: 'assistant',
          content: [{ type: 'tool_call', id: 'toolu_1', name: 'screenshot', arguments: { area: 'visible' } }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'toolu_1',
              toolName: 'screenshot',
              content: 'Failed with screenshot',
              isError: true,
              images: [{ mediaType: 'image/jpeg', data: 'data:image/jpeg;base64,/9j/test==' }]
            }
          ]
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Turn 2' },
            { type: 'image', mediaType: 'image/png', data: 'iVBOR==' }
          ]
        }
      ],
      tools: [
        { name: 'read_page', description: 'Read', inputSchema: { type: 'object', properties: {} } },
        { name: 'screenshot', description: 'Capture', inputSchema: { type: 'object', properties: {} } }
      ]
    };

    const body = buildAnthropicRequestBody(req);

    // Tools: cache_control ONLY on last tool.
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[0]?.cache_control).toBeUndefined();
    expect(tools[1]?.cache_control).toEqual({ type: 'ephemeral' });

    // System: block array with cache_control.
    expect(body.system).toEqual([{ type: 'text', text: 'System instructions', cache_control: { type: 'ephemeral' } }]);

    // Messages: tool_result + trailing user message coalesced into one user turn; Turn 1 has NO cache_control.
    const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[0]?.content).toEqual([{ type: 'text', text: 'Turn 1' }]);
    expect(messages[0]?.content[0]?.cache_control).toBeUndefined();

    // Critical is_error + image guard: must be false when images are present, and data URI prefix stripped.
    const toolResultBlock = messages[2]?.content[0];
    expect(toolResultBlock?.type).toBe('tool_result');
    expect(toolResultBlock?.is_error).toBe(false);
    const toolResultContent = toolResultBlock?.content as Array<Record<string, unknown>>;
    expect((toolResultContent[1]?.source as Record<string, unknown>)?.data).toBe('/9j/test==');

    // Only the very last block of the last message has cache_control.
    expect(messages[2]?.content[0]?.cache_control).toBeUndefined();
    expect(messages[2]?.content[1]?.cache_control).toBeUndefined();
    expect(messages[2]?.content[2]?.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('sends required Anthropic headers, streams text/tool_use/cache usage, ignores thinking_delta, and captures redacted wire', async () => {
    let capturedHeaders: Record<string, string> = {};
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"output_tokens":1,"cache_creation_input_tokens":20,"cache_read_input_tokens":100}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"secret thoughts"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello "}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_99","name":"read_page","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"mode\\":"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"structure\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":33}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ]);
    });

    const events: AIStreamEvent[] = [];
    for await (const ev of streamAnthropicChat(
      {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        role: 'agent',
        systemPrompt: 'Sys',
        recordWire: true,
        messages: [{ role: 'user', content: 'Hi' }]
      },
      { apiKey: 'sk-ant-api03-secret12345678901234567890' },
      { fetchImpl }
    )) {
      events.push(ev);
    }

    expect(capturedHeaders['x-api-key']).toBe('sk-ant-api03-secret12345678901234567890');
    expect(capturedHeaders['anthropic-version']).toBe('2023-06-01');
    expect(capturedHeaders['anthropic-dangerous-direct-browser-access']).toBe('true');

    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'Hello ' }]);
    expect(events.filter(e => e.type === 'tool_call')).toEqual([
      { type: 'tool_call', call: { id: 'toolu_99', name: 'read_page', arguments: { mode: 'structure' } } }
    ]);
    expect(events.find(e => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 170, outputTokens: 33, cacheReadTokens: 100, cacheWriteTokens: 20 }
    });
    expect(events.find(e => e.type === 'done')).toMatchObject({ type: 'done', stopReason: 'tool_use' });

    const wire = events.find(e => e.type === 'wire');
    expect(wire?.type).toBe('wire');
    if (wire?.type === 'wire') {
      expect(wire.exchange.requestHeaders?.['x-api-key']).toBe('[REDACTED]');
      expect(wire.exchange.requestHeaders?.['anthropic-dangerous-direct-browser-access']).toBe('true');
    }
  });

  it('classifies mid-stream Anthropic overloaded_error as retryable SERVER_ERROR and lists /v1/models', async () => {
    const errFetch = vi.fn(async () =>
      makeSseResponse(['event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'])
    );

    await expect(async () => {
      for await (const _ev of streamAnthropicChat(
        {
          providerId: 'anthropic',
          modelId: 'claude-sonnet-4-6',
          role: 'summary',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'hi' }]
        },
        { apiKey: 'sk-ant-test' },
        { fetchImpl: errFetch }
      )) {
        // drain
      }
    }).rejects.toMatchObject({
      name: 'AIProviderError',
      code: 'SERVER_ERROR',
      retryable: true,
      status: 529
    });

    const modelsFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.anthropic.com/v1/models?limit=1000');
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      expect(hdrs['anthropic-dangerous-direct-browser-access']).toBe('true');
      return new Response(
        JSON.stringify({
          data: [
            { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', created_at: '2026-09-01T00:00:00Z', type: 'model' },
            { id: 'ignored-item', type: 'other' }
          ]
        }),
        { status: 200 }
      );
    });

    const models = await listAnthropicModels({ apiKey: 'sk-ant-test' }, { fetchImpl: modelsFetch });
    expect(models).toEqual([
      {
        id: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        createdAt: '2026-09-01T00:00:00Z',
        supportsTools: true,
        supportsImages: true,
        supportsImageInput: true
      }
    ]);
  });

  it('throws MISSING_API_KEY when apiKey is empty', async () => {
    await expect(listAnthropicModels({})).rejects.toBeInstanceOf(AIProviderError);
    await expect(listAnthropicModels({})).rejects.toMatchObject({ code: 'MISSING_API_KEY', retryable: false });
  });
  it('captures thinking (with its signature) and redacted_thinking blocks as thinking events, never as answer text', async () => {
    const fetchImpl = vi.fn(async () =>
      makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Plan: read "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"the page."}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"EqQBCkYIBRgCIkB"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"x9z=="}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"ENCRYPTED+/="}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Reading."}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ])
    );
    const events: AIStreamEvent[] = [];
    for await (const ev of streamAnthropicChat(
      {
        providerId: 'anthropic',
        modelId: 'claude-opus-5-5',
        role: 'agent',
        systemPrompt: 'Sys',
        messages: [{ role: 'user', content: 'Hi' }]
      },
      { apiKey: 'sk-ant-api03-secret12345678901234567890' },
      { fetchImpl }
    )) {
      events.push(ev);
    }
    expect(events.filter(e => e.type === 'thinking')).toEqual([
      { type: 'thinking', part: { type: 'thinking', thinking: 'Plan: read the page.', signature: 'EqQBCkYIBRgCIkBx9z==' } },
      { type: 'thinking', part: { type: 'redacted_thinking', data: 'ENCRYPTED+/=' } }
    ]);
    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'Reading.' }]);
    // Thinking comes before the text it preceded on the wire.
    expect(events.findIndex(e => e.type === 'thinking')).toBeLessThan(events.findIndex(e => e.type === 'text_delta'));
  });

  it('replays thinking and redacted_thinking blocks unchanged and in place, and never marks them for caching', () => {
    const body = buildAnthropicRequestBody({
      providerId: 'anthropic',
      modelId: 'claude-opus-5-5',
      role: 'agent',
      systemPrompt: 'Sys',
      messages: [
        { role: 'user', content: 'Go' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: 'SIG1' },
            { type: 'redacted_thinking', data: 'OPAQUE' },
            { type: 'text', text: 'Reading.' },
            { type: 'tool_call', id: 'toolu_1', name: 'read_page', arguments: {} }
          ]
        },
        { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'toolu_1', toolName: 'read_page', content: 'ok', isError: false }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'Done?', signature: 'SIG2' }] }
      ]
    }) as { messages: Array<{ role: string; content: Record<string, unknown>[] }> };
    expect(body.messages[1]?.content.slice(0, 2)).toEqual([
      { type: 'thinking', thinking: '', signature: 'SIG1' },
      { type: 'redacted_thinking', data: 'OPAQUE' }
    ]);
    // An empty thinking text (display "omitted") is still replayed: the signature carries the reasoning.
    expect(body.messages[3]?.content).toEqual([{ type: 'thinking', thinking: 'Done?', signature: 'SIG2' }]);
    expect(JSON.stringify(body.messages)).not.toMatch(/"(?:redacted_)?thinking"[^}]*cache_control/);
  });
});
