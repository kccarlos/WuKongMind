import { describe, expect, it, vi } from 'vitest';
import { BuiltInAIAdapter, checkBuiltInAvailability, resolveLanguageModelSampling } from '@/services/ai';
import type { LanguageModelNamespace, SummarizerNamespace } from '@/services/ai';
import type { AIRequest, AIStreamEvent, BuiltinSummarizeRequestEvent } from '@/shared/types';

function makeStringStream(chunks: string[]): ReadableStream<string> {
  let idx = 0;
  return new ReadableStream<string>({
    pull(controller) {
      const next = chunks[idx];
      idx += 1;
      if (next !== undefined) {
        controller.enqueue(next);
      } else {
        controller.close();
      }
    }
  });
}

async function collectEvents(iter: AsyncIterable<AIStreamEvent>): Promise<AIStreamEvent[]> {
  const out: AIStreamEvent[] = [];
  for await (const ev of iter) {
    out.push(ev);
  }
  return out;
}

describe('Chrome Built-in AI adapter', () => {
  it('checkBuiltInAvailability never throws when globals are absent or availability() throws', async () => {
    expect(await checkBuiltInAvailability({ globals: {} })).toEqual({
      summarizer: 'unavailable',
      languageModel: 'unavailable'
    });

    const throwingSummarizer = {
      availability: vi.fn(async () => {
        throw new Error('Blocked');
      }),
      create: vi.fn()
    } as unknown as SummarizerNamespace;

    const okLm = {
      availability: vi.fn(async () => 'downloadable' as const),
      create: vi.fn()
    } as unknown as LanguageModelNamespace;

    expect(
      await checkBuiltInAvailability({
        globals: { Summarizer: throwingSummarizer, LanguageModel: okLm }
      })
    ).toEqual({ summarizer: 'unavailable', languageModel: 'downloadable' });
  });

  it('rejects tools and image inputs with UNSUPPORTED_CAPABILITY', async () => {
    const adapter = new BuiltInAIAdapter({ globals: {} });

    await expect(
      collectEvents(
        adapter.streamChat({
          providerId: 'chromeBuiltin',
          modelId: 'automatic',
          role: 'agent',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ name: 'read_page', description: 'Read', inputSchema: { type: 'object', properties: {} } }]
        })
      )
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });

    await expect(
      collectEvents(
        adapter.streamChat({
          providerId: 'chromeBuiltin',
          modelId: 'automatic',
          role: 'summary',
          systemPrompt: '',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'look' },
                { type: 'image', mediaType: 'image/png', data: 'iVBOR==' }
              ]
            }
          ]
        })
      )
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
  });

  it('executes Summarizer directly in document context, streams deltas, destroys session on success & error, and maps errors', async () => {
    const destroy = vi.fn();
    const summarizerApi = {
      availability: vi.fn(async () => 'available' as const),
      create: vi.fn(async () => ({
        summarizeStreaming: vi.fn(() => makeStringStream(['Bullet 1\n', 'Bullet 2'])),
        summarize: vi.fn(),
        destroy
      }))
    } as unknown as SummarizerNamespace;

    const adapter = new BuiltInAIAdapter({ globals: { Summarizer: summarizerApi } });
    const events = await collectEvents(
      adapter.streamChat({
        providerId: 'chromeBuiltin',
        modelId: 'summarizer',
        role: 'summary',
        systemPrompt: 'Focus on dates',
        messages: [{ role: 'user', content: 'Long text' }]
      })
    );

    expect(events.filter(e => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: 'Bullet 1\n' },
      { type: 'text_delta', text: 'Bullet 2' }
    ]);
    expect(destroy).toHaveBeenCalledTimes(1);

    // NotAllowedError maps to BUILTIN_AI_DOWNLOAD_REQUIRED.
    const notAllowedErr = new Error('Requires user gesture');
    notAllowedErr.name = 'NotAllowedError';
    const downloadSummarizer = {
      availability: vi.fn(async () => 'downloadable' as const),
      create: vi.fn(async () => {
        throw notAllowedErr;
      })
    } as unknown as SummarizerNamespace;

    const downloadAdapter = new BuiltInAIAdapter({ globals: { Summarizer: downloadSummarizer } });
    await expect(
      collectEvents(
        downloadAdapter.streamChat({
          providerId: 'chromeBuiltin',
          modelId: 'summarizer',
          role: 'summary',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'text' }]
        })
      )
    ).rejects.toMatchObject({ code: 'BUILTIN_AI_DOWNLOAD_REQUIRED', retryable: false });
  });

  it('bridges Summarizer from SW via builtinSummarizeRequest + handleBuiltinSummarizeResult, direct reply, NO_DOCUMENT, timeout, and abort', async () => {
    // 1. Async correlated result via handleBuiltinSummarizeResult
    const sentMsgs: BuiltinSummarizeRequestEvent[] = [];
    const adapter = new BuiltInAIAdapter({
      globals: {},
      summarizeTimeoutMs: 500,
      runtime: {
        sendMessage: vi.fn(async (msg: unknown) => {
          const ev = msg as BuiltinSummarizeRequestEvent;
          sentMsgs.push(ev);
          queueMicrotask(() => {
            adapter.handleBuiltinSummarizeResult({
              requestId: ev.requestId,
              ok: true,
              summary: 'Document-summarized result'
            });
          });
          return undefined;
        })
      }
    });

    const events = await collectEvents(
      adapter.streamChat({
        providerId: 'chromeBuiltin',
        modelId: 'summarizer',
        role: 'summary',
        systemPrompt: 'Short',
        messages: [{ role: 'user', content: 'Article body' }]
      })
    );
    expect(sentMsgs[0]?.action).toBe('builtinSummarizeRequest');
    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'Document-summarized result' }]);
    expect(adapter.pendingSummaryCount()).toBe(0);

    // 2. Receiving end does not exist -> immediate BUILTIN_AI_NO_DOCUMENT
    const noDocAdapter = new BuiltInAIAdapter({
      globals: {},
      runtime: {
        sendMessage: vi.fn(async () => {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        })
      }
    });
    await expect(
      collectEvents(
        noDocAdapter.streamChat({
          providerId: 'chromeBuiltin',
          modelId: 'summarizer',
          role: 'summary',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'Article' }]
        })
      )
    ).rejects.toMatchObject({ code: 'BUILTIN_AI_NO_DOCUMENT', retryable: false });

    // 3. Abort cleans up pending map
    const ac = new AbortController();
    const abortAdapter = new BuiltInAIAdapter({
      globals: {},
      summarizeTimeoutMs: 5000,
      runtime: {
        sendMessage: vi.fn(async () => {
          ac.abort();
          return undefined;
        })
      }
    });
    await expect(
      collectEvents(
        abortAdapter.streamChat({
          providerId: 'chromeBuiltin',
          modelId: 'summarizer',
          role: 'summary',
          systemPrompt: '',
          signal: ac.signal,
          messages: [{ role: 'user', content: 'Article' }]
        })
      )
    ).rejects.toMatchObject({ code: 'ABORTED', retryable: false });
    expect(abortAdapter.pendingSummaryCount()).toBe(0);

    // 4. Timeout rejects with TIMEOUT
    const timeoutAdapter = new BuiltInAIAdapter({
      globals: {},
      summarizeTimeoutMs: 25,
      runtime: { sendMessage: vi.fn(async () => undefined) }
    });
    await expect(
      collectEvents(
        timeoutAdapter.streamChat({
          providerId: 'chromeBuiltin',
          modelId: 'summarizer',
          role: 'summary',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'Article' }]
        })
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(timeoutAdapter.pendingSummaryCount()).toBe(0);
  });

  it('always pairs topK and temperature via LanguageModel.params() (never passing only one), streams deltas, and destroys session', async () => {
    const paramsMock = vi.fn(async () => ({
      defaultTopK: 5,
      maxTopK: 64,
      defaultTemperature: 0.8,
      maxTemperature: 1.5
    }));
    const destroy = vi.fn();
    let capturedCreateOpts: LanguageModelCreateOptions | undefined;
    let capturedPromptOpts: LanguageModelPromptOptions | undefined;

    const lmApi = {
      availability: vi.fn(async () => 'available' as const),
      params: paramsMock,
      create: vi.fn(async (opts?: LanguageModelCreateOptions) => {
        capturedCreateOpts = opts;
        return {
          contextUsage: 120,
          contextWindow: 4096,
          promptStreaming: vi.fn((_input: LanguageModelPrompt, pOpts?: LanguageModelPromptOptions) => {
            capturedPromptOpts = pOpts;
            return makeStringStream(['{"ok":', 'true}']);
          }),
          destroy
        };
      })
    } as unknown as LanguageModelNamespace;

    // Paired check helper directly:
    expect(await resolveLanguageModelSampling(lmApi, undefined, undefined)).toEqual({});
    expect(await resolveLanguageModelSampling(lmApi, 0.4, undefined)).toEqual({ topK: 5, temperature: 0.4 });
    expect(await resolveLanguageModelSampling(lmApi, undefined, 10)).toEqual({ topK: 10, temperature: 0.8 });
    expect(await resolveLanguageModelSampling(lmApi, 99, 999)).toEqual({ topK: 64, temperature: 1.5 });

    const adapter = new BuiltInAIAdapter({ globals: { LanguageModel: lmApi }, runtime: null });
    const req: AIRequest = {
      providerId: 'chromeBuiltin',
      modelId: 'automatic',
      role: 'summary',
      systemPrompt: 'Return JSON',
      temperature: 0.5,
      jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      messages: [
        { role: 'user', content: 'Earlier question' },
        { role: 'assistant', content: 'Earlier answer' },
        { role: 'user', content: 'Final question' }
      ]
    };

    const events = await collectEvents(adapter.streamChat(req));
    expect(capturedCreateOpts?.topK).toBe(5);
    expect(capturedCreateOpts?.temperature).toBe(0.5);
    expect(capturedCreateOpts?.initialPrompts).toEqual([
      { role: 'system', content: 'Return JSON' },
      { role: 'user', content: 'Earlier question' },
      { role: 'assistant', content: 'Earlier answer' }
    ]);
    expect(capturedPromptOpts?.responseConstraint).toEqual({ type: 'object', properties: { ok: { type: 'boolean' } } });
    expect(events.filter(e => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: '{"ok":' },
      { type: 'text_delta', text: 'true}' }
    ]);
    expect(events.find(e => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: { inputTokens: 120, outputTokens: 0 }
    });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('falls back from Summarizer to LanguageModel for automatic summary, but NEVER for explicit summarizer', async () => {
    const lmApi = {
      availability: vi.fn(async () => 'available' as const),
      create: vi.fn(async () => ({
        contextUsage: 10,
        promptStreaming: vi.fn(() => makeStringStream(['LM fallback summary'])),
        destroy: vi.fn()
      }))
    } as unknown as LanguageModelNamespace;

    const adapter = new BuiltInAIAdapter({ globals: { LanguageModel: lmApi }, runtime: null });

    const autoEvents = await collectEvents(
      adapter.streamChat({
        providerId: 'chromeBuiltin',
        modelId: 'automatic',
        role: 'summary',
        systemPrompt: '',
        messages: [{ role: 'user', content: 'Summarize this' }]
      })
    );
    expect(autoEvents.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'LM fallback summary' }]);

    await expect(
      collectEvents(
        adapter.streamChat({
          providerId: 'chromeBuiltin',
          modelId: 'summarizer',
          role: 'summary',
          systemPrompt: '',
          messages: [{ role: 'user', content: 'Summarize this' }]
        })
      )
    ).rejects.toMatchObject({ code: 'BUILTIN_AI_NO_DOCUMENT' });
  });

  it('rejects promptly on timeout and abort with zero unhandledRejection even when runtime.sendMessage hangs forever', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Timeout while runtime.sendMessage never settles
      const timeoutAdapter = new BuiltInAIAdapter({
        globals: {},
        summarizeTimeoutMs: 25,
        runtime: { sendMessage: vi.fn(() => new Promise<unknown>(() => {})) }
      });

      const startedAt = Date.now();
      await expect(
        collectEvents(
          timeoutAdapter.streamChat({
            providerId: 'chromeBuiltin',
            modelId: 'summarizer',
            role: 'summary',
            systemPrompt: '',
            messages: [{ role: 'user', content: 'Hang timeout test' }]
          })
        )
      ).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });
      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(timeoutAdapter.pendingSummaryCount()).toBe(0);

      // 2. Abort while runtime.sendMessage never settles (and late rejection afterward is safely ignored)
      let rejectLateSend: ((err: Error) => void) | undefined;
      const ac = new AbortController();
      const abortAdapter = new BuiltInAIAdapter({
        globals: {},
        summarizeTimeoutMs: 5000,
        runtime: {
          sendMessage: vi.fn(
            () =>
              new Promise<unknown>((_resolve, reject) => {
                rejectLateSend = reject;
              })
          )
        }
      });

      setTimeout(() => ac.abort(), 15);
      await expect(
        collectEvents(
          abortAdapter.streamChat({
            providerId: 'chromeBuiltin',
            modelId: 'summarizer',
            role: 'summary',
            systemPrompt: '',
            signal: ac.signal,
            messages: [{ role: 'user', content: 'Hang abort test' }]
          })
        )
      ).rejects.toMatchObject({ code: 'ABORTED', retryable: false });
      expect(abortAdapter.pendingSummaryCount()).toBe(0);

      // Simulate late sendMessage failure after abort — must not trigger unhandledRejection.
      rejectLateSend?.(new Error('Late port closed'));
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('throws ABORTED and destroys session on mid-stream abort for LanguageModel ReadableStream, direct Summarizer, and AsyncIterable', async () => {
    // 1. LanguageModel ReadableStream mid-stream abort while suspended in reader.read()
    const lmDestroy = vi.fn();
    let lmController: ReadableStreamDefaultController<string> | undefined;
    const lmStream = new ReadableStream<string>({
      start(controller) {
        lmController = controller;
        controller.enqueue('first chunk');
      }
    });
    const lmApi = {
      availability: vi.fn(async () => 'available' as const),
      create: vi.fn(async () => ({
        contextUsage: 10,
        promptStreaming: vi.fn(() => lmStream),
        destroy: lmDestroy
      }))
    } as unknown as LanguageModelNamespace;

    const lmAc = new AbortController();
    const lmAdapter = new BuiltInAIAdapter({ globals: { LanguageModel: lmApi }, runtime: null });
    const lmEvents: AIStreamEvent[] = [];
    await expect(async () => {
      for await (const ev of lmAdapter.streamChat({
        providerId: 'chromeBuiltin',
        modelId: 'language-model',
        role: 'summary',
        systemPrompt: '',
        signal: lmAc.signal,
        messages: [{ role: 'user', content: 'Stream me' }]
      })) {
        lmEvents.push(ev);
        if (ev.type === 'text_delta') {
          setTimeout(() => lmAc.abort(), 10);
        }
      }
    }).rejects.toMatchObject({ code: 'ABORTED', providerId: 'chromeBuiltin', retryable: false });

    expect(lmController).toBeDefined();
    expect(lmEvents).toEqual([{ type: 'text_delta', text: 'first chunk' }]);
    expect(lmEvents.some(e => e.type === 'done')).toBe(false);
    expect(lmDestroy).toHaveBeenCalledTimes(1);

    // 2. Direct Summarizer ReadableStream mid-stream abort
    const sumDestroy = vi.fn();
    const sumStream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue('partial bullet');
      }
    });
    const summarizerApi = {
      availability: vi.fn(async () => 'available' as const),
      create: vi.fn(async () => ({
        summarizeStreaming: vi.fn(() => sumStream),
        summarize: vi.fn(),
        destroy: sumDestroy
      }))
    } as unknown as SummarizerNamespace;

    const sumAc = new AbortController();
    const sumAdapter = new BuiltInAIAdapter({ globals: { Summarizer: summarizerApi } });
    const sumEvents: AIStreamEvent[] = [];
    await expect(async () => {
      for await (const ev of sumAdapter.streamSummarize('Long text', {}, sumAc.signal)) {
        sumEvents.push(ev);
        if (ev.type === 'text_delta') {
          setTimeout(() => sumAc.abort(), 10);
        }
      }
    }).rejects.toMatchObject({ code: 'ABORTED', providerId: 'chromeBuiltin', retryable: false });

    expect(sumEvents).toEqual([{ type: 'text_delta', text: 'partial bullet' }]);
    expect(sumEvents.some(e => e.type === 'done')).toBe(false);
    expect(sumDestroy).toHaveBeenCalledTimes(1);

    // 3. AsyncIterable branch mid-stream abort after final yielded chunk
    const iterAc = new AbortController();
    const iterDestroy = vi.fn();
    const asyncIterableLm = {
      availability: vi.fn(async () => 'available' as const),
      create: vi.fn(async () => ({
        promptStreaming: vi.fn(() => ({
          async *[Symbol.asyncIterator]() {
            yield 'chunk-1';
            iterAc.abort();
          }
        })),
        destroy: iterDestroy
      }))
    } as unknown as LanguageModelNamespace;

    const iterAdapter = new BuiltInAIAdapter({ globals: { LanguageModel: asyncIterableLm }, runtime: null });
    const iterEvents: AIStreamEvent[] = [];
    await expect(async () => {
      for await (const ev of iterAdapter.streamChat({
        providerId: 'chromeBuiltin',
        modelId: 'language-model',
        role: 'summary',
        systemPrompt: '',
        signal: iterAc.signal,
        messages: [{ role: 'user', content: 'hi' }]
      })) {
        iterEvents.push(ev);
      }
    }).rejects.toMatchObject({ code: 'ABORTED', providerId: 'chromeBuiltin', retryable: false });

    expect(iterEvents).toEqual([{ type: 'text_delta', text: 'chunk-1' }]);
    expect(iterEvents.some(e => e.type === 'done')).toBe(false);
    expect(iterDestroy).toHaveBeenCalledTimes(1);
  });

  it('aborts promptly when an AsyncIterable stalls in iterator.next(), calls iterator.return() and session.destroy(), with zero unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const destroy = vi.fn();
      let rejectStalledNext: ((err: Error) => void) | undefined;
      const returnFn = vi.fn(async () => {
        throw new Error('Late iterator return cleanup failure');
      });

      let callCount = 0;
      const stalledIterable: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              callCount += 1;
              if (callCount === 1) {
                return Promise.resolve({ value: 'chunk-1', done: false });
              }
              return new Promise<IteratorResult<string>>((_resolve, reject) => {
                rejectStalledNext = reject;
              });
            },
            return: returnFn
          };
        }
      };

      const lmApi = {
        availability: vi.fn(async () => 'available' as const),
        create: vi.fn(async () => ({
          promptStreaming: vi.fn(() => stalledIterable),
          destroy
        }))
      } as unknown as LanguageModelNamespace;

      const ac = new AbortController();
      const adapter = new BuiltInAIAdapter({ globals: { LanguageModel: lmApi }, runtime: null });
      const gen = adapter.streamChat({
        providerId: 'chromeBuiltin',
        modelId: 'language-model',
        role: 'summary',
        systemPrompt: '',
        signal: ac.signal,
        messages: [{ role: 'user', content: 'stalled stream' }]
      });

      const first = await gen.next();
      expect(first).toEqual({ done: false, value: { type: 'text_delta', text: 'chunk-1' } });

      const startedAt = Date.now();
      const secondPromise = gen.next();
      ac.abort();

      await expect(secondPromise).rejects.toMatchObject({
        code: 'ABORTED',
        providerId: 'chromeBuiltin',
        retryable: false
      });
      expect(Date.now() - startedAt).toBeLessThan(250);
      expect(returnFn).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledTimes(1);

      // Simulate late rejection of the abandoned stalled next() promise — must not trigger unhandledRejection.
      rejectStalledNext?.(new Error('Late stalled next rejection'));
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
