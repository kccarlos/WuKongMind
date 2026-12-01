import { describe, expect, it, vi } from 'vitest';
import {
  buildGeminiHeaders,
  buildGeminiRequestBody,
  listGeminiModels,
  resolveGeminiEndpoint,
  resolveVertexBaseUrl,
  sanitizeGeminiSchema,
  streamGeminiChat,
  VERTEX_AI_MODELS
} from '@/services/ai';
import type { AIRequest, AIStreamEvent } from '@/shared/types';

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

describe('Google Gemini Developer API & Vertex AI', () => {
  it('resolves all 3 Vertex AI endpoint modes and dual auth headers without ?key= in URL', () => {
    // Mode 1: Express mode
    expect(resolveVertexBaseUrl({})).toBe('https://aiplatform.googleapis.com/v1');
    expect(resolveGeminiEndpoint('vertexai', {}, 'gemini-2.5-flash', 'streamGenerateContent')).toBe(
      'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
    );

    // Mode 2: Project + global
    expect(resolveVertexBaseUrl({ vertexProject: 'my-proj' })).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global'
    );
    expect(
      resolveGeminiEndpoint('vertexai', { vertexProject: 'my-proj', vertexRegion: 'global' }, 'gemini-4-argon', 'streamGenerateContent')
    ).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse'
    );

    // Mode 3: Project + regional (including uppercase normalization)
    expect(resolveVertexBaseUrl({ vertexProject: 'my-proj', vertexRegion: 'us-central1' })).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1'
    );
    expect(resolveVertexBaseUrl({ vertexProject: 'my-proj', vertexRegion: 'GLOBAL' })).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global'
    );
    expect(resolveVertexBaseUrl({ vertexProject: 'my-proj', vertexRegion: 'US-CENTRAL1' })).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1'
    );

    // Leading models/ prefix is stripped cleanly
    expect(resolveGeminiEndpoint('gemini', {}, 'models/gemini-2.5-flash', 'streamGenerateContent')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
    );

    // Explicit full project/locations baseUrl override
    expect(
      resolveVertexBaseUrl({
        baseUrl: 'https://europe-west4-aiplatform.googleapis.com/v1/projects/demo/locations/europe-west4/publishers/google'
      })
    ).toBe('https://europe-west4-aiplatform.googleapis.com/v1/projects/demo/locations/europe-west4');

    // Gemini Developer API uses x-goog-api-key header, NEVER ?key=
    const geminiUrl = resolveGeminiEndpoint(
      'gemini',
      { apiKey: 'AIzaSyTestKey123456789012345678901234' },
      'gemini-2.5-flash',
      'streamGenerateContent'
    );
    expect(geminiUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(geminiUrl).not.toContain('key=');
    expect(buildGeminiHeaders('gemini', { apiKey: 'AIzaSyTest' }, true)['x-goog-api-key']).toBe('AIzaSyTest');

    // Vertex AI Bearer vs API key (never both)
    const vertexBearer1 = buildGeminiHeaders('vertexai', { accessToken: 'ya29.oauth-token' }, true);
    expect(vertexBearer1.Authorization).toBe('Bearer ya29.oauth-token');
    expect(vertexBearer1['x-goog-api-key']).toBeUndefined();

    const vertexBearer2 = buildGeminiHeaders('vertexai', { apiKey: 'ya29.auto-detected-oauth' }, true);
    expect(vertexBearer2.Authorization).toBe('Bearer ya29.auto-detected-oauth');
    expect(vertexBearer2['x-goog-api-key']).toBeUndefined();

    const vertexApiKey = buildGeminiHeaders('vertexai', { apiKey: 'AQ.Ab-express-key' }, true);
    expect(vertexApiKey['x-goog-api-key']).toBe('AQ.Ab-express-key');
    expect(vertexApiKey.Authorization).toBeUndefined();
  });

  it('recursively sanitizes schemas, omits empty 0-arg parameters, round-trips thoughtSignature, and attaches inlineData images', () => {
    const cleaned = sanitizeGeminiSchema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        nested: {
          type: 'object',
          additionalProperties: false,
          default: {},
          properties: {
            items: {
              type: 'array',
              items: { type: 'string', examples: ['a'] }
            }
          }
        }
      }
    });
    expect(JSON.stringify(cleaned)).not.toContain('additionalProperties');
    expect(JSON.stringify(cleaned)).not.toContain('$schema');
    expect(JSON.stringify(cleaned)).not.toContain('examples');

    const req: AIRequest = {
      providerId: 'gemini',
      modelId: 'gemini-3.8-flash',
      role: 'agent',
      systemPrompt: 'System prompt',
      temperature: 0.4,
      maxTokens: 2048,
      jsonSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this' },
            { type: 'image', mediaType: 'image/jpeg', data: 'data:image/jpeg;base64,/9j/raw==' }
          ]
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              id: 'gemini-call-0',
              name: 'read_page',
              arguments: { mode: 'structure' },
              thoughtSignature: 'EqQBCqEB_sig_value'
            }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'gemini-call-0',
              toolName: 'read_page',
              content: 'Page text',
              isError: false,
              images: [{ mediaType: 'image/png', data: 'iVBOR==' }]
            }
          ]
        }
      ],
      tools: [
        { name: 'zero_arg_tool', description: 'No args', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
        { name: 'bare_empty_tool', description: 'Empty schema', inputSchema: {} },
        {
          name: 'sanitized_empty_tool',
          description: 'Sanitizes to empty',
          inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', additionalProperties: false }
        },
        {
          name: 'read_page',
          description: 'Read',
          inputSchema: { type: 'object', additionalProperties: false, properties: { mode: { type: 'string' } } }
        }
      ]
    };

    const body = buildGeminiRequestBody(req);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'System prompt' }] });

    const tools = body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
    expect(tools[0]?.functionDeclarations[0]?.parameters).toBeUndefined();
    expect(tools[0]?.functionDeclarations[1]?.parameters).toBeUndefined();
    expect(tools[0]?.functionDeclarations[2]?.parameters).toBeUndefined();
    expect(tools[0]?.functionDeclarations[3]?.parameters).toEqual({
      type: 'object',
      properties: { mode: { type: 'string' } }
    });

    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[0]?.parts[1]).toEqual({ inlineData: { mimeType: 'image/jpeg', data: '/9j/raw==' } });
    expect(contents[1]?.role).toBe('model');
    expect(contents[1]?.parts[0]).toEqual({
      functionCall: { name: 'read_page', args: { mode: 'structure' } },
      thoughtSignature: 'EqQBCqEB_sig_value'
    });
    expect(contents[2]?.parts[0]).toEqual({
      functionResponse: { name: 'read_page', response: { result: 'Page text', is_error: false } }
    });
    expect(contents[2]?.parts[1]).toEqual({ inlineData: { mimeType: 'image/png', data: 'iVBOR==' } });

    const genConfig = body.generationConfig as Record<string, unknown>;
    expect(genConfig.responseMimeType).toBe('application/json');
    expect(genConfig.responseSchema).toEqual({ type: 'object', properties: { ok: { type: 'boolean' } } });
  });

  it('captures thoughtSignature, skips part.thought === true text, extracts cachedContentTokenCount, and redacts wire', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).not.toContain('key=');
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      expect(hdrs['x-goog-api-key']).toBe('AIzaSyRealSecretKey123456789012345678');
      return makeSseResponse([
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hidden chain of thought","thought":true},{"text":"Visible answer"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"read_page","args":{"mode":"text"}},"thoughtSignature":"sig_roundtrip_1"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":200,"candidatesTokenCount":45,"cachedContentTokenCount":80}}\n\n'
      ]);
    });

    const events: AIStreamEvent[] = [];
    for await (const ev of streamGeminiChat(
      {
        providerId: 'gemini',
        modelId: 'gemini-3.8-flash',
        role: 'agent',
        systemPrompt: '',
        recordWire: true,
        messages: [{ role: 'user', content: 'hi' }]
      },
      { apiKey: 'AIzaSyRealSecretKey123456789012345678' },
      { fetchImpl }
    )) {
      events.push(ev);
    }

    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'Visible answer' }]);
    expect(events.filter(e => e.type === 'tool_call')).toEqual([
      {
        type: 'tool_call',
        call: {
          id: 'gemini-call-0',
          name: 'read_page',
          arguments: { mode: 'text' },
          thoughtSignature: 'sig_roundtrip_1'
        }
      }
    ]);
    expect(events.find(e => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 200, outputTokens: 45, cacheReadTokens: 80 }
    });
    const wire = events.find(e => e.type === 'wire');
    expect(wire?.type).toBe('wire');
    if (wire?.type === 'wire') {
      expect(wire.exchange.requestHeaders?.['x-goog-api-key']).toBe('[REDACTED]');
    }
  });

  it('lists Gemini /v1beta/models with x-goog-api-key header and returns curated Vertex catalog without network fetch', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      expect(hdrs['x-goog-api-key']).toBe('AIzaSyKey');
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              supportedGenerationMethods: ['generateContent'],
              inputTokenLimit: 1048576
            },
            {
              name: 'models/text-embedding-004',
              supportedGenerationMethods: ['embedContent']
            }
          ]
        }),
        { status: 200 }
      );
    });

    const geminiModels = await listGeminiModels('gemini', { apiKey: 'AIzaSyKey' }, { fetchImpl });
    expect(geminiModels).toHaveLength(1);
    expect(geminiModels[0]).toMatchObject({
      id: 'gemini-2.5-flash',
      supportsImages: true,
      supportsImageInput: true,
      contextWindow: 1048576
    });

    const vertexFetch = vi.fn();
    const vertexModels = await listGeminiModels('vertexai', {}, { fetchImpl: vertexFetch });
    expect(vertexFetch).not.toHaveBeenCalled();
    expect(vertexModels.length).toBe(VERTEX_AI_MODELS.length);
    expect(vertexModels[0]?.id).toBe('gemini-4-argon');
  });

  it('preserves own __proto__ keys without prototype mutation in sanitizeGeminiSchema and omits uppercase OBJECT empty parameters', () => {
    const schemaWithProtoProp = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string","additionalProperties":false},"ok":{"type":"number"}}}'
    ) as Record<string, unknown>;
    const sanitized = sanitizeGeminiSchema(schemaWithProtoProp) as Record<string, unknown>;
    expect(Object.getPrototypeOf(sanitized)).toBeNull();
    expect(Object.getPrototypeOf(sanitized.properties)).toBeNull();
    expect((sanitized.properties as Record<string, unknown>).type).toBeUndefined();
    expect(JSON.stringify(sanitized)).toBe('{"type":"object","properties":{"__proto__":{"type":"string"},"ok":{"type":"number"}}}');

    const topLevelProtoSchema = JSON.parse(
      '{"__proto__":{"type":"object","properties":{"pwn":{"type":"string"}}},"description":"desc"}'
    ) as Record<string, unknown>;
    const sanitizedTop = sanitizeGeminiSchema(topLevelProtoSchema) as Record<string, unknown>;
    expect(Object.getPrototypeOf(sanitizedTop)).toBeNull();
    expect(sanitizedTop.type).toBeUndefined();
    expect(sanitizedTop.properties).toBeUndefined();
    expect(JSON.stringify(sanitizedTop)).toBe(
      '{"__proto__":{"type":"object","properties":{"pwn":{"type":"string"}}},"description":"desc"}'
    );

    const body = buildGeminiRequestBody({
      providerId: 'gemini',
      modelId: 'gemini-3.8-flash',
      role: 'agent',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { name: 'upper_empty', description: 'Upper empty', inputSchema: { type: 'OBJECT', properties: {} } },
        { name: 'upper_no_props', description: 'Upper no props', inputSchema: { type: 'OBJECT' } },
        { name: 'upper_with_prop', description: 'Upper with prop', inputSchema: { type: 'OBJECT', properties: { q: { type: 'STRING' } } } }
      ]
    });

    const tools = body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
    expect(tools[0]?.functionDeclarations[0]?.parameters).toBeUndefined();
    expect(tools[0]?.functionDeclarations[1]?.parameters).toBeUndefined();
    expect(tools[0]?.functionDeclarations[2]?.parameters).toEqual({
      type: 'OBJECT',
      properties: { q: { type: 'STRING' } }
    });
  });
});
