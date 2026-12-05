import { describe, expect, it, vi } from 'vitest';
import { BuiltInAIAdapter, getDefaultProviderRegistry, handleBuiltinSummarizeResult, ProviderRegistry } from '@/services/ai';
import type { LanguageModelNamespace } from '@/services/ai';
import { ConfigStore } from '@/services/storage/config-store';
import type { AIStreamEvent, ProviderId } from '@/shared/types';
import { AIProviderError, PROVIDER_IDS } from '@/shared/types';
import { createFakeStorageHarness } from './_helpers/fake-storage';

function makeStore(): ConfigStore {
  const harness = createFakeStorageHarness();
  return new ConfigStore({
    sync: harness.sync,
    local: harness.local,
    session: harness.session,
    onChanged: harness.onChanged
  });
}

async function collectEvents(iter: AsyncIterable<AIStreamEvent>): Promise<AIStreamEvent[]> {
  const out: AIStreamEvent[] = [];
  for await (const ev of iter) {
    out.push(ev);
  }
  return out;
}

describe('ProviderRegistry', () => {
  it('exposes metadata for all 12 providers and rejects unknown provider IDs', () => {
    const registry = new ProviderRegistry({ configStore: makeStore() });
    const providers = registry.listProviders();
    expect(providers.map(p => p.id)).toEqual([...PROVIDER_IDS]);
    expect(registry.getProviderMetadata('anthropic').displayName).toBe('Anthropic');
    expect(registry.supportsImageInput('anthropic', 'claude-sonnet-4-6')).toBe(true);
    expect(registry.supportsImageInput('chromeBuiltin', 'automatic')).toBe(false);

    expect(() => registry.getProviderMetadata('unknown' as ProviderId)).toThrow(/Unsupported AI provider/);
  });

  it('enforces ConsentGate BEFORE any fetch() call (0 network calls on undecided/declined cloud or remote local servers)', async () => {
    const store = makeStore();
    await store.setProviderSecret('openai', { apiKey: 'sk-proj-secret12345678901234567890' });
    await store.setProviderSecret('ollama', { baseUrl: 'http://192.168.1.99:11434' });

    const fetchImpl = vi.fn();
    const registry = new ProviderRegistry({ configStore: store, fetchImpl });

    // Cloud BYOK undecided -> 0 fetches
    await expect(
      collectEvents(
        registry.streamChat({
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          role: 'agent',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'hi' }]
        })
      )
    ).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    expect(fetchImpl).not.toHaveBeenCalled();

    // Remote LAN Ollama undecided -> 0 fetches
    await expect(
      collectEvents(
        registry.streamChat({
          providerId: 'ollama',
          modelId: 'llama3.2',
          role: 'summary',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'hi' }]
        })
      )
    ).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    expect(fetchImpl).not.toHaveBeenCalled();

    // Declined cloud provider -> 0 fetches
    await store.setProviderConsent('openai', 'declined');
    await expect(
      collectEvents(
        registry.streamChat({
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          role: 'agent',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'hi' }]
        })
      )
    ).rejects.toMatchObject({ code: 'CONSENT_DECLINED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('dispatches across allowed cloud, loopback local, and chromeBuiltin providers while scrubbing ALL configured secrets from wire', async () => {
    const store = makeStore();
    await store.setProviderSecret('openai', { apiKey: 'sk-proj-openai-secret-111111111111' });
    await store.setProviderSecret('anthropic', { apiKey: 'sk-ant-other-provider-222222222222' });
    await store.setProviderConsent('openai', 'allowed');

    const encoder = new TextEncoder();
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('api.openai.com')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"leaked sk-ant-other-provider-222222222222"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
              )
            );
            controller.close();
          }
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      // Loopback Ollama
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"message":{"role":"assistant","content":"local ok"},"done":true}\n'));
          controller.close();
        }
      });
      return new Response(body, { status: 200 });
    });

    const lmApi = {
      availability: vi.fn(async () => 'available' as const),
      create: vi.fn(async () => ({
        contextUsage: 5,
        promptStreaming: vi.fn(
          () =>
            new ReadableStream<string>({
              start(controller) {
                controller.enqueue('builtin ok');
                controller.close();
              }
            })
        ),
        destroy: vi.fn()
      }))
    } as unknown as LanguageModelNamespace;

    const registry = new ProviderRegistry({
      configStore: store,
      fetchImpl,
      builtInAI: new BuiltInAIAdapter({ globals: { LanguageModel: lmApi }, runtime: null })
    });

    // 1. Cloud provider with wire capture scrubs BOTH its own key AND other stored provider keys.
    const openaiEvents = await collectEvents(
      registry.streamChat({
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        role: 'summary',
        systemPrompt: '',
        recordWire: true,
        messages: [{ role: 'user', content: 'hi' }]
      })
    );
    const wire = openaiEvents.find(e => e.type === 'wire');
    expect(wire?.type).toBe('wire');
    if (wire?.type === 'wire') {
      expect(wire.exchange.responseBody).not.toContain('sk-ant-other-provider');
      expect(wire.exchange.requestHeaders?.authorization).toBe('[REDACTED]');
    }

    // 2. Loopback Ollama needs NO consent.
    const ollamaEvents = await collectEvents(
      registry.streamChat({
        providerId: 'ollama',
        modelId: 'llama3.2',
        role: 'summary',
        systemPrompt: '',
        messages: [{ role: 'user', content: 'hi' }]
      })
    );
    expect(ollamaEvents.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'local ok' }]);

    // 3. Built-in AI needs NO consent and runs on-device.
    const builtinEvents = await collectEvents(
      registry.streamChat({
        providerId: 'chromeBuiltin',
        modelId: 'language-model',
        role: 'summary',
        systemPrompt: '',
        messages: [{ role: 'user', content: 'hi' }]
      })
    );
    expect(builtinEvents.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'builtin ok' }]);

    // 4. resolveRole integrates ConfigStore + BuiltInAIAdapter.
    await store.updateRoles({ summary: { providerId: 'chromeBuiltin', modelId: 'automatic' } });
    const resolved = await registry.resolveRole('summary');
    expect(resolved.ready).toBe(true);
    expect(resolved.selection).toEqual({ providerId: 'chromeBuiltin', modelId: 'automatic' });
  });

  it('correlates builtinSummarizeResult on both custom ProviderRegistry and getDefaultProviderRegistry()', async () => {
    // 1. Non-default ProviderRegistry exposes handleBuiltinSummarizeResult()
    const customStore = makeStore();
    let customRegistry: ProviderRegistry | undefined;
    const customAdapter = new BuiltInAIAdapter({
      globals: {},
      summarizeTimeoutMs: 500,
      runtime: {
        sendMessage: vi.fn(async (msg: unknown) => {
          const ev = msg as { requestId: string };
          queueMicrotask(() => {
            expect(customRegistry?.handleBuiltinSummarizeResult({ requestId: ev.requestId, ok: true, summary: 'Custom routed' })).toBe(
              true
            );
          });
          return undefined;
        })
      }
    });
    customRegistry = new ProviderRegistry({ configStore: customStore, builtInAI: customAdapter });

    const customEvents = await collectEvents(
      customRegistry.streamChat({
        providerId: 'chromeBuiltin',
        modelId: 'summarizer',
        role: 'summary',
        systemPrompt: '',
        messages: [{ role: 'user', content: 'Article' }]
      })
    );
    expect(customEvents.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'Custom routed' }]);

    // 2. getDefaultProviderRegistry() correlates with module-exported handleBuiltinSummarizeResult()
    const g = globalThis as Record<string, unknown>;
    const prevChrome = g.chrome;
    const storageHarness = createFakeStorageHarness();
    g.chrome = {
      storage: {
        sync: storageHarness.sync,
        local: storageHarness.local,
        session: storageHarness.session,
        onChanged: storageHarness.onChanged
      },
      runtime: {
        sendMessage: vi.fn(async (msg: unknown) => {
          const ev = msg as { action: string; requestId: string };
          expect(ev.action).toBe('builtinSummarizeRequest');
          queueMicrotask(() => {
            expect(handleBuiltinSummarizeResult({ requestId: ev.requestId, ok: true, summary: 'Default singleton routed' })).toBe(true);
          });
          return undefined;
        })
      }
    };

    try {
      const defaultEvents = await collectEvents(
        getDefaultProviderRegistry().streamChat({
          providerId: 'chromeBuiltin',
          modelId: 'summarizer',
          role: 'summary',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'Singleton article' }]
        })
      );
      expect(defaultEvents.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'Default singleton routed' }]);
    } finally {
      if (prevChrome === undefined) {
        delete g.chrome;
      } else {
        g.chrome = prevChrome;
      }
    }
  });

  it('redacts bare Vertex accessToken and cross-provider Bearer tokens in wire capture and thrown errors', async () => {
    const store = makeStore();
    await store.setProviderSecret('vertexai', { apiKey: 'Bearer opaque-other-provider-bearer-999' });
    await store.setProviderSecret('openai', { apiKey: 'sk-proj-openai-key-1234567890123456' });
    await store.setProviderConsent('vertexai', 'allowed');
    await store.setProviderConsent('openai', 'allowed');

    // 1. Vertex AI accessToken with Bearer prefix echoed bare in 401 response
    const vertexFetch = vi.fn(
      async () =>
        new Response('{"error":{"message":"Invalid token custom-vertex-opaque-token-12345"}}', {
          status: 401
        })
    );
    const vertexRegistry = new ProviderRegistry({ configStore: store, fetchImpl: vertexFetch });
    const vertexEvents: AIStreamEvent[] = [];
    let vertexErr: unknown;
    try {
      for await (const ev of vertexRegistry.streamChat(
        {
          providerId: 'vertexai',
          modelId: 'gemini-2.5-flash',
          role: 'agent',
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'hi' }],
          recordWire: true
        },
        {
          credentials: {
            accessToken: 'Bearer custom-vertex-opaque-token-12345',
            vertexProject: 'proj-a',
            vertexRegion: 'us-central1'
          }
        }
      )) {
        vertexEvents.push(ev);
      }
    } catch (err: unknown) {
      vertexErr = err;
    }

    expect(vertexErr).toBeInstanceOf(AIProviderError);
    expect((vertexErr as AIProviderError).message).not.toContain('custom-vertex-opaque-token-12345');
    const vertexWire = vertexEvents.find(e => e.type === 'wire');
    expect(vertexWire?.type).toBe('wire');
    if (vertexWire?.type === 'wire') {
      expect(vertexWire.exchange.responseBody).not.toContain('custom-vertex-opaque-token-12345');
    }

    // 2. Cross-provider Bearer key echoed bare in OpenAI 500 response
    const openaiFetch = vi.fn(
      async () =>
        new Response('{"error":{"message":"Echo opaque-other-provider-bearer-999"}}', {
          status: 500
        })
    );
    const openaiRegistry = new ProviderRegistry({ configStore: store, fetchImpl: openaiFetch });
    const openaiEvents: AIStreamEvent[] = [];
    let openaiErr: unknown;
    try {
      for await (const ev of openaiRegistry.streamChat({
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        role: 'agent',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        recordWire: true
      })) {
        openaiEvents.push(ev);
      }
    } catch (err: unknown) {
      openaiErr = err;
    }

    expect(openaiErr).toBeInstanceOf(AIProviderError);
    expect((openaiErr as AIProviderError).message).not.toContain('opaque-other-provider-bearer-999');
    const openaiWire = openaiEvents.find(e => e.type === 'wire');
    expect(openaiWire?.type).toBe('wire');
    if (openaiWire?.type === 'wire') {
      expect(openaiWire.exchange.responseBody).not.toContain('opaque-other-provider-bearer-999');
    }
  });
  it('replays thinking blocks to Anthropic only, and strips them for every other provider', async () => {
    const store = makeStore();
    for (const id of ['anthropic', 'openai', 'gemini'] as const) {
      await store.setProviderSecret(id, { apiKey: `key-${id}-1234567890abcdef` });
      await store.setProviderConsent(id, 'allowed');
    }
    const bodies = new Map<string, string>();
    const encoder = new TextEncoder();
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const host = new URL(String(url)).host;
      bodies.set(host, String(init?.body ?? ''));
      const payload = host.includes('anthropic')
        ? 'data: {"type":"message_stop"}\n\n'
        : host.includes('googleapis')
          ? 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n'
          : host.includes('localhost')
            ? '{"message":{"role":"assistant","content":"ok"},"done":true}\n'
            : 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(payload));
            controller.close();
          }
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    });
    const registry = new ProviderRegistry({ configStore: store, fetchImpl });
    const messages = [
      { role: 'user' as const, content: 'Go' },
      {
        role: 'assistant' as const,
        content: [
          { type: 'thinking' as const, thinking: 'secret plan', signature: 'SIG-123' },
          { type: 'text' as const, text: 'Reading.' }
        ]
      },
      { role: 'assistant' as const, content: [{ type: 'redacted_thinking' as const, data: 'OPAQUE-456' }] },
      { role: 'user' as const, content: 'Next' }
    ];
    for (const [providerId, modelId] of [
      ['anthropic', 'claude-opus-5-5'],
      ['openai', 'gpt-5'],
      ['gemini', 'gemini-3-pro'],
      ['ollama', 'llama3.2']
    ] as const) {
      await collectEvents(registry.streamChat({ providerId, modelId, role: 'agent', systemPrompt: '', messages }));
    }
    expect(bodies.get('api.anthropic.com')).toContain('SIG-123');
    expect(bodies.get('api.anthropic.com')).toContain('OPAQUE-456');
    for (const host of ['api.openai.com', 'generativelanguage.googleapis.com', 'localhost:11434']) {
      const body = bodies.get(host) ?? '';
      expect(body).toContain('Reading.');
      expect(body).not.toMatch(/secret plan|SIG-123|OPAQUE-456/);
    }
  });
});
