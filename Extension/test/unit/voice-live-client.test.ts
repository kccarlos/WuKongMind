import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiLiveClient, type GeminiLiveEvent, type LiveWebSocketLike } from '@/services/voice/gemini-live-client';

class MockWebSocket implements LiveWebSocketLike {
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason?: string; wasClean?: boolean }) => void) | null = null;

  readonly url: string;
  readonly sentFrames: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(url: string) {
    this.url = url;
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  simulateServerJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  simulateError(message: string): void {
    this.onerror?.(new Error(message));
  }

  simulateClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean: code === 1000 });
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    this.sentFrames.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
  }
}

describe('M5 GeminiLiveClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes setupComplete handshake, streams 16kHz PCM, emits 24kHz audio + transcripts, and handles barge-in interrupt', async () => {
    const sockets: MockWebSocket[] = [];
    const events: GeminiLiveEvent[] = [];

    const client = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-live-key-999',
      baseUrl: 'http://127.0.0.1:45555/v1beta',
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onEvent: ev => events.push(ev)
    });

    const connectPromise = client.connect();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0];
    if (!ws) {
      throw new Error('Expected mock WebSocket');
    }
    expect(ws.url).toContain(
      'ws://127.0.0.1:45555/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=secret-live-key-999'
    );

    ws.simulateOpen();
    expect(ws.sentFrames).toHaveLength(1);
    const setupFrame = JSON.parse(ws.sentFrames[0] ?? '{}') as { setup: { generationConfig: { responseModalities: string[] } } };
    expect(setupFrame.setup.generationConfig.responseModalities).toEqual(['AUDIO']);

    ws.simulateServerJson({ setupComplete: {} });
    await connectPromise;
    expect(client.getState()).toBe('listening');

    // Send 16kHz PCM chunk.
    expect(client.sendAudioChunk(new Uint8Array([10, 20, 30, 40]))).toBe(true);
    expect(ws.sentFrames[1]).toContain('audio/pcm;rate=16000');

    // Receive input transcription, 24kHz audio, output transcription, then barge-in interrupted.
    ws.simulateServerJson({
      serverContent: {
        inputTranscription: { text: 'Summarize this', finished: true },
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQIDBA==' } }] },
        outputTranscription: { text: 'Here is the summary', finished: false }
      }
    });
    expect(client.getState()).toBe('speaking');
    expect(events.some(e => e.type === 'audio' && e.chunksBase64[0] === 'AQIDBA==')).toBe(true);
    expect(events.some(e => e.type === 'inputTranscription' && e.transcription.text === 'Summarize this')).toBe(true);

    ws.simulateServerJson({ serverContent: { interrupted: true } });
    expect(events.some(e => e.type === 'interrupted')).toBe(true);
    expect(client.getState()).toBe('listening');

    await client.close('user');
    expect(client.getState()).toBe('ended');
    expect(ws.closeCalls[0]?.code).toBe(1000);
  });

  it('handles toolCall hold/downgrade, toolCallCancellation AbortController, and hand_off_to_agent SILENT + WHEN_IDLE briefing', async () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    const cancelledSignals: boolean[] = [];

    const client = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-key',
      toolResponseHoldMs: 1_500,
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onToolCall: async (call, signal) => {
        if (call.name === 'slow_tool') {
          await new Promise<void>(resolve => {
            signal.addEventListener(
              'abort',
              () => {
                cancelledSignals.push(true);
                resolve();
              },
              { once: true }
            );
          });
          return { response: { spokenResult: 'never sent' }, scheduling: 'WHEN_IDLE' };
        }
        if (call.name === 'hand_off_to_agent') {
          return {
            response: { status: 'started', spokenResult: 'Started in panel.' },
            scheduling: 'SILENT',
            handOffStarted: true
          };
        }
        return {
          response: { spokenResult: 'Immediate answer.' },
          scheduling: 'INTERRUPT'
        };
      }
    });

    const connectP = client.connect();
    const ws = sockets[0];
    if (!ws) {
      throw new Error('Expected mock WebSocket');
    }
    ws.simulateOpen();
    ws.simulateServerJson({ setupComplete: {} });
    await connectP;

    // 1. toolCallCancellation aborts in-flight slow_tool and never sends toolResponse.
    ws.simulateServerJson({ toolCall: { functionCalls: [{ id: 'c-slow', name: 'slow_tool', args: {} }] } });
    await Promise.resolve();
    ws.simulateServerJson({ toolCallCancellation: { ids: ['c-slow'] } });
    await Promise.resolve();
    expect(cancelledSignals).toEqual([true]);

    // 2. INTERRUPT is downgraded to WHEN_IDLE while model is speaking, and held until 1.5s or turnComplete.
    ws.simulateServerJson({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] }
      }
    });
    ws.simulateServerJson({ toolCall: { functionCalls: [{ id: 'c-fast', name: 'read_page', args: {} }] } });
    await Promise.resolve();
    // Held before turnComplete and before 1.5s.
    expect(ws.sentFrames.some(f => f.includes('c-fast'))).toBe(false);

    vi.advanceTimersByTime(1_600);
    await Promise.resolve();
    const fastRespFrame = ws.sentFrames.find(f => f.includes('c-fast'));
    expect(fastRespFrame).toBeDefined();
    const fastParsed = JSON.parse(fastRespFrame ?? '{}') as {
      toolResponse: { functionResponses: Array<{ scheduling: string; response: { scheduling: string } }> };
    };
    expect(fastParsed.toolResponse.functionResponses[0]?.scheduling).toBe('WHEN_IDLE');
    expect(fastParsed.toolResponse.functionResponses[0]?.response.scheduling).toBe('WHEN_IDLE');

    // 3. hand_off_to_agent sends SILENT ack and later sendBriefing delivers WHEN_IDLE briefing.
    ws.simulateServerJson({
      toolCall: { functionCalls: [{ id: 'c-handoff', name: 'hand_off_to_agent', args: { request: 'Dark mode' } }] }
    });
    await Promise.resolve();
    ws.simulateServerJson({ serverContent: { turnComplete: true } });
    await Promise.resolve();

    const handOffFrame = ws.sentFrames.find(f => f.includes('c-handoff'));
    expect(handOffFrame).toBeDefined();
    expect(JSON.parse(handOffFrame ?? '{}').toolResponse.functionResponses[0].scheduling).toBe('SILENT');

    expect(client.sendBriefing('agent answer', { status: 'answered', answer: 'Enabled dark mode.' }, 'WHEN_IDLE')).toBe(true);
    const briefingFrame = ws.sentFrames.find(f => f.includes('"name":"briefing"'));
    expect(briefingFrame).toBeDefined();
    expect(JSON.parse(briefingFrame ?? '{}').toolResponse.functionResponses[0].scheduling).toBe('WHEN_IDLE');

    await client.close('user');
  });

  it('handles goAway reconnect with resumption handle and enforces 20s idle, 15m session, and 30m daily cost guards', async () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    const events: GeminiLiveEvent[] = [];
    const usageDeltas: number[] = [];

    // 1. Pre-start daily limit check: opens ZERO WebSockets.
    const exhaustedClient = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-daily',
      settings: { dailyLimitMinutes: 30 },
      todayUsedSeconds: 1_800,
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onEvent: ev => events.push(ev)
    });
    await exhaustedClient.connect();
    expect(sockets).toHaveLength(0);
    expect(events.some(e => e.type === 'ended' && e.reason === 'dailyLimit')).toBe(true);

    // 2. goAway triggers graceful reconnect using saved resumptionHandle.
    const resumeClient = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-resume',
      settings: { idleTimeoutSeconds: 20, sessionLimitMinutes: 15, dailyLimitMinutes: 30 },
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onEvent: ev => events.push(ev),
      onRecordUsage: delta => {
        usageDeltas.push(delta);
      }
    });

    const p1 = resumeClient.connect();
    sockets[0]?.simulateOpen();
    sockets[0]?.simulateServerJson({
      setupComplete: {},
      sessionResumptionUpdate: { newHandle: 'handle-xyz', resumable: true }
    });
    await p1;

    sockets[0]?.simulateServerJson({ goAway: { timeLeft: '5s' } });
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
    sockets[1]?.simulateOpen();
    expect(sockets[1]?.sentFrames[0]).toContain('handle-xyz');
    sockets[1]?.simulateServerJson({ setupComplete: {} });

    // 3. Idle timeout triggers after 20s of quietness.
    await vi.advanceTimersByTimeAsync(20_500);
    expect(events.some(e => e.type === 'ended' && e.reason === 'idle')).toBe(true);
    expect(usageDeltas.reduce((a, b) => a + b, 0)).toBeGreaterThan(19);
    expect(resumeClient.getResumptionHandle()).toBe('handle-xyz');

    // 4. Session limit triggers at configured sessionLimitMinutes (1 min = 60s).
    const sessionSockets: MockWebSocket[] = [];
    const sessionEvents: GeminiLiveEvent[] = [];
    const sessionClient = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-session',
      settings: { idleTimeoutSeconds: 600, sessionLimitMinutes: 1, dailyLimitMinutes: 30 },
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        sessionSockets.push(ws);
        return ws;
      },
      onEvent: ev => sessionEvents.push(ev)
    });
    const p2 = sessionClient.connect();
    sessionSockets[0]?.simulateOpen();
    sessionSockets[0]?.simulateServerJson({ setupComplete: {} });
    await p2;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(sessionEvents.some(e => e.type === 'ended' && e.reason === 'sessionLimit')).toBe(true);
  });

  it('scrubs ?key= secrets from WS errors and cleans up completely on AbortSignal', async () => {
    const sockets: MockWebSocket[] = [];
    const events: GeminiLiveEvent[] = [];
    const controller = new AbortController();

    const client = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'AIzaSuperSecretLiveKey12345678901234567',
      signal: controller.signal,
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onEvent: ev => events.push(ev)
    });

    const connectP = client.connect();
    const ws = sockets[0];
    if (!ws) {
      throw new Error('Expected mock WebSocket');
    }
    ws.simulateOpen();
    ws.simulateServerJson({ setupComplete: {} });
    await connectP;

    ws.simulateError('Failed wss://generativelanguage.googleapis.com/ws?key=AIzaSuperSecretLiveKey12345678901234567');
    const errorEvent = events.find(e => e.type === 'error');
    expect(errorEvent).toBeDefined();
    if (errorEvent?.type === 'error') {
      expect(errorEvent.message).not.toContain('AIzaSuperSecretLiveKey12345678901234567');
      expect(errorEvent.message).toContain('[REDACTED');
    }

    controller.abort();
    await Promise.resolve();
    expect(client.getState()).toBe('ended');
    expect(ws.closeCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('D1: preserves pre-qualified Vertex bootstrap.model verbatim in setup frame', async () => {
    const sockets: MockWebSocket[] = [];
    const vertexModel = 'projects/proj-alpha/locations/europe-west4/publishers/google/models/gemini-3.8-live';

    const client = new GeminiLiveClient({
      provider: 'vertex',
      apiKey: 'vertex-secret',
      model: vertexModel,
      baseUrl: 'wss://europe-west4-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    const connectP = client.connect();
    sockets[0]?.simulateOpen();
    const setupParsed = JSON.parse(sockets[0]?.sentFrames[0] ?? '{}') as { setup: { model: string } };
    expect(setupParsed.setup.model).toBe(vertexModel);
    sockets[0]?.simulateServerJson({ setupComplete: {} });
    await connectP;
    await client.close('user');
  });

  it('D3: silent 40ms PCM16 frames still allow 20s idle timeout, immediate sessionLimit quiet-finish, and prompt end goodbye', async () => {
    vi.useFakeTimers();
    const silenceFrame = new Uint8Array(1_280); // 40ms all-zero Int16 PCM

    // 1. 20s idle timeout fires on schedule despite continuous 40ms silence frames.
    const idleSockets: MockWebSocket[] = [];
    const idleEvents: GeminiLiveEvent[] = [];
    const idleClient = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-idle',
      settings: { idleTimeoutSeconds: 20, sessionLimitMinutes: 15, dailyLimitMinutes: 30 },
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        idleSockets.push(ws);
        return ws;
      },
      onEvent: ev => idleEvents.push(ev)
    });
    const pIdle = idleClient.connect();
    idleSockets[0]?.simulateOpen();
    idleSockets[0]?.simulateServerJson({ setupComplete: {} });
    await pIdle;

    let framesSent = 0;
    for (let t = 0; t < 21_000; t += 40) {
      if (idleClient.sendAudioChunk(silenceFrame)) {
        framesSent += 1;
      }
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(framesSent).toBeGreaterThan(100);
    expect(idleEvents.some(e => e.type === 'ended' && e.reason === 'idle')).toBe(true);

    // 2. Session limit triggers quiet-finish promptly at 60s without burning 60s grace.
    const limitSockets: MockWebSocket[] = [];
    const limitEvents: GeminiLiveEvent[] = [];
    const limitClient = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-limit',
      settings: { idleTimeoutSeconds: 600, sessionLimitMinutes: 1, dailyLimitMinutes: 30 },
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        limitSockets.push(ws);
        return ws;
      },
      onEvent: ev => limitEvents.push(ev)
    });
    const pLimit = limitClient.connect();
    limitSockets[0]?.simulateOpen();
    limitSockets[0]?.simulateServerJson({ setupComplete: {} });
    await pLimit;

    for (let t = 0; t < 61_000; t += 100) {
      limitClient.sendAudioChunk(silenceFrame);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(limitEvents.some(e => e.type === 'ended' && e.reason === 'sessionLimit')).toBe(true);

    // 3. Model `end` tool finishes promptly (~500ms) during continuous silence frames instead of hanging 8s.
    const endSockets: MockWebSocket[] = [];
    const endEvents: GeminiLiveEvent[] = [];
    const endClient = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-end',
      toolResponseHoldMs: 0,
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        endSockets.push(ws);
        return ws;
      },
      onEvent: ev => endEvents.push(ev),
      onToolCall: async () => ({ response: { spokenResult: 'Bye' }, scheduling: 'SILENT', isEndTool: true })
    });
    const pEnd = endClient.connect();
    endSockets[0]?.simulateOpen();
    endSockets[0]?.simulateServerJson({ setupComplete: {} });
    await pEnd;

    endSockets[0]?.simulateServerJson({ toolCall: { functionCalls: [{ id: 'c-end', name: 'end', args: {} }] } });
    await Promise.resolve();
    for (let t = 0; t < 1_000; t += 100) {
      endClient.sendAudioChunk(silenceFrame);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(endEvents.some(e => e.type === 'ended' && e.reason === 'model')).toBe(true);

    // 4. Active speech PCM frames keep the session alive past idleTimeoutSeconds.
    const speechFrame = new Uint8Array(1_280);
    const view = new DataView(speechFrame.buffer);
    for (let i = 0; i < 640; i += 1) {
      view.setInt16(i * 2, i % 2 === 0 ? 4_000 : -4_000, true);
    }
    const speechSockets: MockWebSocket[] = [];
    const speechEvents: GeminiLiveEvent[] = [];
    const speechClient = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-speech',
      settings: { idleTimeoutSeconds: 15, sessionLimitMinutes: 15, dailyLimitMinutes: 30 },
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        speechSockets.push(ws);
        return ws;
      },
      onEvent: ev => speechEvents.push(ev)
    });
    const pSpeech = speechClient.connect();
    speechSockets[0]?.simulateOpen();
    speechSockets[0]?.simulateServerJson({ setupComplete: {} });
    await pSpeech;

    for (let t = 0; t < 18_000; t += 1_000) {
      speechClient.sendAudioChunk(speechFrame);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(speechEvents.some(e => e.type === 'ended' && e.reason === 'idle')).toBe(false);
    expect(speechClient.getState()).toBe('listening');
    await speechClient.close('user');
  });

  it('D4: resolves connect() cleanly after 1008 expired resumptionHandle retry without deadlocking', async () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];

    const client = new GeminiLiveClient({
      provider: 'aistudio',
      apiKey: 'secret-retry',
      resumptionHandle: 'stale-handle-123',
      webSocketFactory: url => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      }
    });

    let settled = false;
    const connectP = (async () => {
      await client.connect();
      settled = true;
    })();

    expect(sockets).toHaveLength(1);
    sockets[0]?.simulateOpen();
    expect(sockets[0]?.sentFrames[0]).toContain('stale-handle-123');
    // Server rejects expired resumption handle before setupComplete.
    sockets[0]?.simulateClose(1008, 'Session expired');

    await vi.advanceTimersByTimeAsync(100);
    expect(sockets).toHaveLength(2);
    sockets[1]?.simulateOpen();
    expect(sockets[1]?.sentFrames[0]).not.toContain('stale-handle-123');
    expect(settled).toBe(false);
    sockets[1]?.simulateServerJson({ setupComplete: {} });

    await connectP;
    expect(settled).toBe(true);
    expect(client.getState()).toBe('listening');
    await client.close('user');
  });

  it('D5: rejects connect() cleanly with scrubbed error and zero unhandled rejections on sync webSocketFactory throw', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const client = new GeminiLiveClient({
        provider: 'aistudio',
        apiKey: 'AIzaSyncFactorySecret12345',
        webSocketFactory: url => {
          throw new Error(`Dial failed for ${url}`);
        }
      });

      await expect(client.connect()).rejects.toThrow(/\[REDACTED/);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
      expect(client.getState()).toBe('error');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
