import { describe, expect, it, vi } from 'vitest';
import { buildOllamaRequestBody, listOllamaModels, normalizeOllamaBaseUrl, streamOllamaChat } from '@/services/ai';
import type { AIRequest, AIStreamEvent } from '@/shared/types';
import { AIProviderError } from '@/shared/types';

function makeNdjsonResponse(chunks: string[], status = 200): Response {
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
  return new Response(stream, { status });
}

describe('Ollama AI client', () => {
  it('strips trailing /, /v1, /api, and /api/v1 from base URLs', () => {
    expect(normalizeOllamaBaseUrl()).toBe('http://localhost:11434');
    expect(normalizeOllamaBaseUrl('http://localhost:11434/v1/')).toBe('http://localhost:11434');
    expect(normalizeOllamaBaseUrl('http://127.0.0.1:11434/api')).toBe('http://127.0.0.1:11434');
    expect(normalizeOllamaBaseUrl('http://localhost:11434/api/v1')).toBe('http://localhost:11434');
    expect(normalizeOllamaBaseUrl('http://localhost:11434/api/v1/')).toBe('http://localhost:11434');
  });

  it('encodes JSON-object tool arguments, empty-string assistant content, tool_name, raw base64 images, and format schema', () => {
    const req: AIRequest = {
      providerId: 'ollama',
      modelId: 'llama3.2',
      role: 'agent',
      systemPrompt: 'System',
      maxTokens: 512,
      temperature: 0.1,
      jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe image' },
            { type: 'image', mediaType: 'image/jpeg', data: 'data:image/jpeg;base64,/9j/raw==' }
          ]
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_call', id: 'ollama-call-0', name: 'read_page', arguments: { mode: 'text' } }]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'ollama-call-0',
              toolName: 'read_page',
              content: 'Page body',
              isError: false,
              images: [{ mediaType: 'image/png', data: 'data:image/png;base64,iVBOR==' }]
            }
          ]
        }
      ]
    };

    const body = buildOllamaRequestBody(req);
    expect(body.format).toEqual({ type: 'object', properties: { answer: { type: 'string' } } });
    expect(body.options).toEqual({ num_predict: 512, temperature: 0.1 });

    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[1]).toEqual({ role: 'user', content: 'Describe image', images: ['/9j/raw=='] });
    expect(messages[2]).toEqual({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'ollama-call-0', type: 'function', function: { name: 'read_page', arguments: { mode: 'text' } } }]
    });
    expect(messages[3]).toEqual({ role: 'tool', tool_name: 'read_page', content: 'Page body' });
    expect(messages[4]).toEqual({ role: 'user', content: 'Tool screenshot(s) attached.', images: ['iVBOR=='] });

    // Mixed AIMessage with tool_result + trailing <page_context> text preserves BOTH tool and user messages
    const mixedBody = buildOllamaRequestBody({
      providerId: 'ollama',
      modelId: 'llama3.2',
      role: 'agent',
      systemPrompt: '',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'tool_result', toolCallId: 'c1', toolName: 'read_page', content: 'ok', isError: false },
            { type: 'text', text: '<page_context>url: https://example.com</page_context>' }
          ]
        }
      ]
    });
    expect(mixedBody.messages).toEqual([
      { role: 'tool', tool_name: 'read_page', content: 'ok' },
      { role: 'user', content: '<page_context>url: https://example.com</page_context>' }
    ]);
  });

  it('streams NDJSON text, object & string tool calls, and usage with zero custom headers', async () => {
    let capturedHeaders: Record<string, string> = {};
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('http://localhost:11434/api/chat');
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return makeNdjsonResponse([
        '{"message":{"role":"assistant","content":"Hel"},"done":false}\n',
        '{"message":{"role":"assistant","content":"lo","tool_calls":[{"function":{"name":"read_page","arguments":{"mode":"structure"}}},{"function":{"name":"tabs","arguments":"{\\"action\\":\\"list\\"}"}}]},"done":false}\n',
        '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":42,"eval_count":18}\n'
      ]);
    });

    const events: AIStreamEvent[] = [];
    for await (const ev of streamOllamaChat(
      {
        providerId: 'ollama',
        modelId: 'llama3.2',
        role: 'agent',
        systemPrompt: '',
        recordWire: true,
        messages: [{ role: 'user', content: 'hi' }]
      },
      {},
      { fetchImpl }
    )) {
      events.push(ev);
    }

    // Strictly ONLY Content-Type: application/json for clean DNR compatibility.
    expect(Object.keys(capturedHeaders)).toEqual(['Content-Type']);
    expect(capturedHeaders['Content-Type']).toBe('application/json');

    expect(events.filter(e => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: 'Hel' },
      { type: 'text_delta', text: 'lo' }
    ]);
    expect(events.filter(e => e.type === 'tool_call')).toEqual([
      { type: 'tool_call', call: { id: 'ollama-call-0', name: 'read_page', arguments: { mode: 'structure' } } },
      { type: 'tool_call', call: { id: 'ollama-call-1', name: 'tabs', arguments: { action: 'list' } } }
    ]);
    expect(events.find(e => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 42, outputTokens: 18 }
    });
    expect(events.some(e => e.type === 'wire')).toBe(true);
  });

  it('lists /api/tags with empty headers, filters embeddings, and surfaces helpful 403 & mid-stream errors', async () => {
    const tagsFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('http://localhost:11434/api/tags');
      expect(init?.headers).toEqual({});
      return new Response(
        JSON.stringify({
          models: [{ name: 'llama3.2:latest', modified_at: '2026-10-01T10:00:00Z' }, { name: 'nomic-embed-text:latest' }]
        }),
        { status: 200 }
      );
    });

    const models = await listOllamaModels({ baseUrl: 'http://localhost:11434/v1' }, { fetchImpl: tagsFetch });
    expect(models).toEqual([
      {
        id: 'llama3.2:latest',
        createdAt: '2026-10-01T10:00:00Z',
        supportsTools: true,
        supportsImages: true,
        supportsImageInput: true
      }
    ]);

    const errFetch = vi.fn(async () => makeNdjsonResponse(['{"error":"model \\"missing\\" not found"}\n']));
    await expect(async () => {
      for await (const _ev of streamOllamaChat(
        { providerId: 'ollama', modelId: 'missing', role: 'summary', systemPrompt: '', messages: [{ role: 'user', content: 'hi' }] },
        {},
        { fetchImpl: errFetch }
      )) {
        // drain
      }
    }).rejects.toMatchObject({ code: 'MODEL_NOT_FOUND', retryable: false });

    const forbiddenFetch = vi.fn(async () => new Response('Forbidden', { status: 403 }));
    await expect(listOllamaModels({}, { fetchImpl: forbiddenFetch })).rejects.toBeInstanceOf(AIProviderError);
    await expect(listOllamaModels({}, { fetchImpl: forbiddenFetch })).rejects.toThrow(/OLLAMA_ORIGINS/);
  });
});
