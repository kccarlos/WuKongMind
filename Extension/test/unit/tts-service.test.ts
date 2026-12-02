import { describe, expect, it, vi } from 'vitest';
import {
  buildGeminiTtsRequestBody,
  buildGeminiTtsUrl,
  chunkTtsText,
  encodePcm16ToWav,
  parseWavOrPcm16,
  stripTtsText,
  TTS_CHUNK_CHAR_LIMIT,
  TtsService
} from '@/services/voice/tts-service';
import {
  type BrowserSpeechRecognitionEvent,
  type BrowserSpeechRecognitionLike,
  type BrowserSpeechSynthesisLike,
  type BrowserSpeechUtteranceLike,
  WebSpeechDictation,
  WebSpeechTts
} from '@/services/voice/web-speech';
import type { LocalConsentState, LocalSecretsMap } from '@/shared/types';
import { encodeBase64Bytes } from '@/shared/voice/live-protocol';

function makePcm16SampleBytes(samples: number): Uint8Array {
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples; i += 1) {
    view.setInt16(i * 2, Math.round(Math.sin(i / 8) * 16_000), true);
  }
  return bytes;
}

const CONSENTED_GEMINI: LocalConsentState = {
  providers: {
    gemini: { status: 'allowed', timestamp: '2026-12-01T00:00:00Z' }
  },
  voice: { aistudio: '2026-12-01T00:00:00Z' }
};

const EMPTY_CONSENT: LocalConsentState = { providers: {}, voice: {} };

describe('M5 Gemini TTS Service (gemini-3.8-flash-tts) & Audio Codecs', () => {
  it('strips citations/markdown and chunks text on sentence boundaries up to 1,200 chars', () => {
    const stripped = stripTtsText(
      '**Caching guide**: Keep prompts stable (#1, #2) and see [Details](https://example.com) [#3]. Keep 42% and $19.95!\n```js\nconst x = 1;\n```'
    );
    expect(stripped).toContain('Caching guide');
    expect(stripped).toContain('Keep prompts stable');
    expect(stripped).toContain('42%');
    expect(stripped).toContain('$19.95');
    expect(stripped).not.toContain('#1');
    expect(stripped).not.toContain('[#3]');
    expect(stripped).not.toContain('https://example.com');
    expect(stripped).toContain('The text includes code');

    const sentences = Array.from({ length: 40 }, (_, i) => `Sentence number ${i + 1} explains an important detail about caching.`).join(
      ' '
    );
    const chunks = chunkTtsText(sentences, TTS_CHUNK_CHAR_LIMIT, 'en');
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TTS_CHUNK_CHAR_LIMIT);
    }
  });

  it('decodes both RIFF/WAV and raw headerless 24kHz PCM16 responses accurately', () => {
    const rawPcm = makePcm16SampleBytes(240);
    const decodedRaw = parseWavOrPcm16(rawPcm, 'audio/L16;codec=pcm;rate=24000');
    expect(decodedRaw.sampleRate).toBe(24_000);
    expect(decodedRaw.channels).toBe(1);
    expect(decodedRaw.pcm16.byteLength).toBe(480);
    expect(decodedRaw.durationSeconds).toBeCloseTo(0.01, 4);

    const wav = encodePcm16ToWav(rawPcm, 24_000, 1);
    expect(wav.byteLength).toBe(44 + 480);
    const decodedWav = parseWavOrPcm16(wav, 'application/octet-stream');
    expect(decodedWav.sampleRate).toBe(24_000);
    expect(decodedWav.channels).toBe(1);
    expect(decodedWav.pcm16.byteLength).toBe(480);
  });

  it('synthesizes via gemini-3.8-flash-tts with Kore default, x-goog-api-key header, and Vertex URL support', async () => {
    const rawPcm = makePcm16SampleBytes(480);
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? '')
      });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/L16;codec=pcm;rate=24000',
                      data: encodeBase64Bytes(rawPcm)
                    }
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    expect(buildGeminiTtsUrl('vertexai', { vertexProject: 'proj1', vertexRegion: 'us-central1' })).toContain(
      'publishers/google/models/gemini-3.8-flash-tts:generateContent'
    );
    const reqBody = buildGeminiTtsRequestBody('Hello world');
    expect((reqBody.generationConfig as { responseModalities: string[] }).responseModalities).toEqual(['AUDIO']);
    expect((reqBody.generationConfig as { speechConfig: { voiceConfig: { voice: string } } }).speechConfig.voiceConfig.voice).toBe('Kore');

    const service = new TtsService({ fetchImpl });
    const res = await service.synthesize({
      text: 'Welcome to WukongMind audio playback.',
      engine: 'automatic',
      secrets: { gemini: { apiKey: 'mock-gemini-key', baseUrl: 'http://127.0.0.1:41234/v1beta' } },
      consent: CONSENTED_GEMINI
    });

    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.engine).toBe('google');
      expect(res.voice).toBe('Kore');
      expect(res.chunks).toHaveLength(1);
      expect(res.chunks[0]?.sampleRate).toBe(24_000);
    }
    expect(calls[0]?.url).toBe('http://127.0.0.1:41234/v1beta/models/gemini-3.8-flash-tts:generateContent');
    expect(calls[0]?.headers['x-goog-api-key']).toBe('mock-gemini-key');
    expect(calls[0]?.body).toContain('Kore');
    expect(calls[0]?.body).toContain('AUDIO');
  });

  it('retries 429/503 with Retry-After up to bounded attempts and honors AbortSignal', async () => {
    const rawPcm = makePcm16SampleBytes(240);
    const delays: number[] = [];
    let attemptCount = 0;

    const fetchImpl: typeof fetch = async () => {
      attemptCount += 1;
      if (attemptCount === 1) {
        return new Response(JSON.stringify({ error: { code: 429, message: 'Rate limited', details: [{ retryDelay: '3s' }] } }), {
          status: 429,
          headers: { 'Retry-After': '2' }
        });
      }
      if (attemptCount === 2) {
        return new Response(JSON.stringify({ error: { code: 503, message: 'Temporarily unavailable' } }), { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: encodeBase64Bytes(rawPcm) } }] } }]
        }),
        { status: 200 }
      );
    };

    const service = new TtsService({
      fetchImpl,
      maxAttempts: 4,
      baseDelayMs: 500,
      randomImpl: () => 0,
      delayImpl: async ms => {
        delays.push(ms);
      }
    });

    const result = await service.synthesize({
      text: 'Retry test sentence.',
      engine: 'google',
      secrets: { gemini: { apiKey: 'key-1' } },
      consent: CONSENTED_GEMINI
    });

    expect(result.status).toBe('ok');
    expect(attemptCount).toBe(3);
    expect(delays[0]).toBe(2_000); // Honored Retry-After: 2
    expect(delays[1]).toBe(1_000); // Exponential backoff baseDelay * 2^(2-1)

    // AbortSignal cancels immediately.
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(
      service.synthesize({
        text: 'Will abort.',
        engine: 'google',
        secrets: { gemini: { apiKey: 'key-1' } },
        consent: CONSENTED_GEMINI,
        signal: abortCtrl.signal
      })
    ).rejects.toThrow();
  });

  it('enforces strict engine policies: google -> needsKey (NO silent fallback), automatic -> fallback, ondevice -> direct', async () => {
    const fetchSpy = vi.fn();
    const service = new TtsService({ fetchImpl: fetchSpy as unknown as typeof fetch });
    const emptySecrets: LocalSecretsMap = {};

    // Forced 'google' without key -> needsKey (NO silent fallback!)
    const needsKey = await service.synthesize({
      text: 'Hello',
      engine: 'google',
      secrets: emptySecrets,
      consent: EMPTY_CONSENT
    });
    expect(needsKey.status).toBe('needsKey');
    expect(fetchSpy).not.toHaveBeenCalled();

    // 'automatic' without key -> cleanly routes to 'ondevice'
    const autoNoKey = await service.synthesize({
      text: 'Hello automatic',
      engine: 'automatic',
      secrets: emptySecrets,
      consent: EMPTY_CONSENT
    });
    expect(autoNoKey.status).toBe('ondevice');
    expect(fetchSpy).not.toHaveBeenCalled();

    // 'ondevice' even WITH consented key -> never calls network
    const forcedLocal = await service.synthesize({
      text: 'Hello local',
      engine: 'ondevice',
      secrets: { gemini: { apiKey: 'secret' } },
      consent: CONSENTED_GEMINI
    });
    expect(forcedLocal.status).toBe('ondevice');
    expect(fetchSpy).not.toHaveBeenCalled();

    // 'automatic' falls back to 'ondevice' after bounded 503 retries fail.
    let failingAttempts = 0;
    const autoFallbackSvc = new TtsService({
      fetchImpl: async () => {
        failingAttempts += 1;
        return new Response(JSON.stringify({ error: { code: 503, message: 'down' } }), { status: 503 });
      },
      maxAttempts: 3,
      delayImpl: async () => {}
    });
    const autoFallback = await autoFallbackSvc.synthesize({
      text: 'Fallback gracefully.',
      engine: 'automatic',
      secrets: { gemini: { apiKey: 'secret' } },
      consent: CONSENTED_GEMINI
    });
    expect(failingAttempts).toBe(3);
    expect(autoFallback.status).toBe('ondevice');
  });
});

describe('M5 Web Speech Wrappers (Dictation & On-Device TTS)', () => {
  it('returns clean unavailable status when SpeechRecognition or speechSynthesis is absent (never throws)', () => {
    const dict = new WebSpeechDictation({ recognitionConstructor: null });
    expect(dict.isAvailable()).toBe(false);
    expect(dict.start()).toMatchObject({ ok: false, reason: 'unavailable' });

    const tts = new WebSpeechTts({ synthesis: null, utteranceConstructor: null });
    expect(tts.isAvailable()).toBe(false);
    expect(tts.speak('Hello')).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(tts.pause()).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(tts.resume()).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('streams interim/final dictation and plays queued speechSynthesis chunks with rate/pause/resume/stop', () => {
    let recInstance: BrowserSpeechRecognitionLike | null = null;
    class MockRec implements BrowserSpeechRecognitionLike {
      lang = '';
      continuous = false;
      interimResults = true;
      onstart: (() => void) | null = null;
      onresult: ((e: BrowserSpeechRecognitionEvent) => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      start(): void {
        recInstance = this;
        this.onstart?.();
      }
      stop(): void {
        this.onend?.();
      }
      abort(): void {
        this.onend?.();
      }
    }

    const interimLogs: string[] = [];
    const finalLogs: string[] = [];
    const dict = new WebSpeechDictation({ recognitionConstructor: MockRec });
    expect(dict.start({ onInterim: t => interimLogs.push(t), onFinal: t => finalLogs.push(t) })).toEqual({ ok: true });
    (recInstance as BrowserSpeechRecognitionLike | null)?.onresult?.({
      resultIndex: 0,
      results: { length: 1, 0: { isFinal: false, length: 1, 0: { transcript: 'hel' } } }
    });
    (recInstance as BrowserSpeechRecognitionLike | null)?.onresult?.({
      resultIndex: 0,
      results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript: 'hello world' } } }
    });
    dict.stop();
    expect(interimLogs).toEqual(['hel']);
    expect(finalLogs).toEqual(['hello world']);

    const spoken: BrowserSpeechUtteranceLike[] = [];
    let paused = false;
    const mockSynth: BrowserSpeechSynthesisLike = {
      get speaking() {
        return spoken.length > 0;
      },
      get paused() {
        return paused;
      },
      speak(u) {
        spoken.push(u);
        u.onstart?.();
      },
      pause() {
        paused = true;
      },
      resume() {
        paused = false;
      },
      cancel() {
        paused = false;
      }
    };
    class MockUtterance implements BrowserSpeechUtteranceLike {
      text: string;
      lang = '';
      rate = 1;
      pitch = 1;
      volume = 1;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((e: { error?: string }) => void) | null = null;
      constructor(text = '') {
        this.text = text;
      }
    }

    let ended = false;
    const tts = new WebSpeechTts({ synthesis: mockSynth, utteranceConstructor: MockUtterance });
    expect(
      tts.speak(['Chunk one.', 'Chunk two.'], {
        rate: 1.5,
        callbacks: {
          onEnd: () => {
            ended = true;
          }
        }
      })
    ).toEqual({ ok: true });
    expect(spoken).toHaveLength(1);
    expect(spoken[0]?.rate).toBe(1.5);
    tts.pause();
    expect(tts.isPaused()).toBe(true);
    tts.resume();
    expect(tts.isPaused()).toBe(false);
    spoken[0]?.onend?.();
    expect(spoken).toHaveLength(2);
    spoken[1]?.onend?.();
    expect(ended).toBe(true);
  });
});
