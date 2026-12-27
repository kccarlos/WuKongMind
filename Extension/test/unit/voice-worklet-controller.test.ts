import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import { initMicPermission } from '@/permissions/mic-permission';
import type {
  BrowserSpeechRecognitionConstructor,
  BrowserSpeechRecognitionEvent,
  BrowserSpeechRecognitionLike
} from '@/services/voice/web-speech';
import {
  decodePcm16LeToFloat32,
  mapVoiceStateToRingState,
  Pcm24kPlaybackQueue,
  type VoiceAudioBufferLike,
  type VoiceAudioBufferSourceLike,
  type VoiceAudioContextLike,
  VoiceController
} from '@/sidepanel/voice-controller';
import type { VoiceTurn } from '@/shared/types/voice';
import { encodeBase64Bytes } from '@/shared/voice/live-protocol';
import {
  CAPTURE_FRAME_BYTES,
  CAPTURE_FRAME_SAMPLES,
  computeInt16Meters,
  encodeInt16LittleEndian,
  float32ToInt16,
  Pcm16ResamplerChunker
} from '@/worklets/pcm-math';

function createMockAudioContext(): {
  ctx: VoiceAudioContextLike;
  sources: Array<{
    startedAt?: number;
    stopped: boolean;
    disconnected: boolean;
    playbackRate: { value: number };
    triggerEnded: () => void;
  }>;
  addedModules: string[];
  gainNodes: Array<{ gain: { value: number }; connectedTo: unknown[]; disconnected: boolean }>;
  suspendCalls: number;
  resumeCalls: number;
} {
  const sources: Array<{
    startedAt?: number;
    stopped: boolean;
    disconnected: boolean;
    playbackRate: { value: number };
    triggerEnded: () => void;
  }> = [];
  const addedModules: string[] = [];
  const gainNodes: Array<{ gain: { value: number }; connectedTo: unknown[]; disconnected: boolean }> = [];
  const stateObj: { suspendCalls: number; resumeCalls: number; ctxState: 'running' | 'suspended' } = {
    suspendCalls: 0,
    resumeCalls: 0,
    ctxState: 'running'
  };

  const ctx: VoiceAudioContextLike = {
    currentTime: 0,
    get state() {
      return stateObj.ctxState;
    },
    sampleRate: 24_000,
    destination: { __kind: 'destination' },
    audioWorklet: {
      async addModule(url: string) {
        addedModules.push(url);
      }
    },
    async resume() {
      stateObj.resumeCalls += 1;
      stateObj.ctxState = 'running';
    },
    async suspend() {
      stateObj.suspendCalls += 1;
      stateObj.ctxState = 'suspended';
    },
    async close() {},
    createGain() {
      const node = {
        gain: { value: 1 },
        connectedTo: [] as unknown[],
        disconnected: false,
        connect(dest: unknown) {
          node.connectedTo.push(dest);
        },
        disconnect() {
          node.disconnected = true;
        }
      };
      gainNodes.push(node);
      return node;
    },
    createMediaStreamSource() {
      return {
        connect() {},
        disconnect() {}
      };
    },
    createBuffer(_channels: number, length: number, sampleRate: number): VoiceAudioBufferLike {
      const data = new Float32Array(length);
      return {
        duration: length / sampleRate,
        getChannelData: () => data
      };
    },
    createBufferSource(): VoiceAudioBufferSourceLike {
      let endedCb: (() => void) | null = null;
      const record = {
        startedAt: undefined as number | undefined,
        stopped: false,
        disconnected: false,
        playbackRate: { value: 1 },
        triggerEnded: () => {
          endedCb?.();
        }
      };
      sources.push(record);
      return {
        buffer: null,
        playbackRate: record.playbackRate,
        get onended() {
          return endedCb;
        },
        set onended(cb: (() => void) | null) {
          endedCb = cb;
        },
        connect() {},
        disconnect() {
          record.disconnected = true;
        },
        start(when?: number) {
          record.startedAt = when ?? 0;
        },
        stop() {
          record.stopped = true;
        }
      };
    }
  };

  return {
    ctx,
    sources,
    addedModules,
    gainNodes,
    get suspendCalls() {
      return stateObj.suspendCalls;
    },
    get resumeCalls() {
      return stateObj.resumeCalls;
    }
  };
}

describe('M5 Worklet PCM Math (Float32 -> 16kHz Int16 LE, 640-sample frames, meters)', () => {
  it('clips and converts Float32 samples to Int16 LE accurately', () => {
    expect(float32ToInt16(0)).toBe(0);
    expect(float32ToInt16(1)).toBe(32_767);
    expect(float32ToInt16(2.5)).toBe(32_767);
    expect(float32ToInt16(-1)).toBe(-32_768);
    expect(float32ToInt16(-3.0)).toBe(-32_768);
    expect(float32ToInt16(Number.NaN)).toBe(0);

    const le = encodeInt16LittleEndian(new Int16Array([0x1234, -32_768]));
    const bytes = new Uint8Array(le);
    expect(bytes[0]).toBe(0x34);
    expect(bytes[1]).toBe(0x12);
    expect(bytes[2]).toBe(0x00);
    expect(bytes[3]).toBe(0x80);
  });

  it('resamples 48kHz, 44.1kHz, and 16kHz sine inputs into 640-sample (1,280-byte) 16kHz frames with meters', () => {
    // 48kHz -> 16kHz (exact 3:1 ratio): 1,920 samples = 40ms -> 1 full 640-sample frame (1,280 bytes).
    const chunker48 = new Pcm16ResamplerChunker(48_000);
    const sine48 = new Float32Array(1_920 * 2);
    for (let i = 0; i < sine48.length; i += 1) {
      sine48[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48_000);
    }
    const frames48 = chunker48.push(sine48);
    expect(frames48).toHaveLength(2);
    expect(frames48[0]?.samples).toBe(CAPTURE_FRAME_SAMPLES);
    expect(frames48[0]?.buffer.byteLength).toBe(CAPTURE_FRAME_BYTES);
    expect(frames48[0]?.peak).toBeGreaterThan(0.45);
    expect(frames48[0]?.peak).toBeLessThanOrEqual(0.51);
    expect(frames48[0]?.rms).toBeGreaterThan(0.3);
    expect(frames48[0]?.dbfs).toBeGreaterThan(-12);

    // 44.1kHz -> 16kHz in 128-sample AudioWorklet quanta: ~1 second -> ~16,000 samples (~25 frames).
    const chunker44 = new Pcm16ResamplerChunker(44_100);
    let totalSamples44 = 0;
    const totalInput = 44_100;
    for (let offset = 0; offset < totalInput; offset += 128) {
      const quantum = new Float32Array(Math.min(128, totalInput - offset));
      quantum.fill(0.25);
      for (const frame of chunker44.push(quantum)) {
        totalSamples44 += frame.samples;
      }
    }
    const remainder = chunker44.flush();
    if (remainder) {
      totalSamples44 += remainder.samples;
    }
    expect(totalSamples44).toBeGreaterThanOrEqual(15_990);
    expect(totalSamples44).toBeLessThanOrEqual(16_010);

    // 16kHz passthrough + flush.
    const chunker16 = new Pcm16ResamplerChunker(16_000);
    const input16 = new Float32Array(700).fill(-0.5);
    const frames16 = chunker16.push(input16);
    expect(frames16).toHaveLength(1);
    expect(frames16[0]?.samples).toBe(640);
    const flushed16 = chunker16.flush();
    expect(flushed16?.samples).toBe(60);
    expect(flushed16?.buffer.byteLength).toBe(120);

    const silentMeters = computeInt16Meters(new Int16Array(64));
    expect(silentMeters.peak).toBe(0);
    expect(silentMeters.dbfs).toBe(-120);
  });
});

describe('M5 Side Panel VoiceController & 24kHz Playback Queue', () => {
  it('decodes 24kHz PCM16, schedules gapless playback, and flushes all active nodes instantly on barge-in', () => {
    const { ctx, sources } = createMockAudioContext();
    const queue = new Pcm24kPlaybackQueue(ctx, 24_000);

    const pcm = new Uint8Array(encodeInt16LittleEndian(new Int16Array([16_384, -16_384, 8_192, -8_192])));
    const decoded = decodePcm16LeToFloat32(pcm);
    expect(decoded.samples).toHaveLength(4);
    expect(decoded.samples[0]).toBeCloseTo(0.5, 3);
    expect(decoded.peak).toBeCloseTo(0.5, 3);

    const b64 = encodeBase64Bytes(pcm);
    queue.enqueueBase64(b64);
    queue.enqueueBase64(b64);
    expect(queue.isPlaying()).toBe(true);
    expect(queue.getActiveNodeCount()).toBe(2);
    expect(sources[1]?.startedAt).toBeGreaterThan(sources[0]?.startedAt ?? -1);

    const flushed = queue.flush();
    expect(flushed).toBe(2);
    expect(queue.isPlaying()).toBe(false);
    expect(sources.every(s => s.stopped && s.disconnected)).toBe(true);
    expect(mapVoiceStateToRingState('speaking')).toBe('working');
    expect(mapVoiceStateToRingState('error')).toBe('failed');
    expect(mapVoiceStateToRingState('idle')).toBe('idle');
  });

  it('opens zero WebSockets on NotAllowedError and triggers mic-permission.html tab fallback', async () => {
    const wsFactory = vi.fn();
    const sendMessage = vi.fn(async (msg: unknown) => {
      if ((msg as { action?: string }).action === 'voiceOpenMicPermission') {
        return { success: true, data: { opened: true } };
      }
      return { success: false, error: 'unexpected' };
    });
    const events: unknown[] = [];

    const controller = new VoiceController({
      chrome: {
        runtime: {
          getURL: p => `chrome-extension://test/${p}`,
          sendMessage
        }
      },
      queryMicPermission: async () => 'prompt',
      getUserMedia: async () => {
        throw new DOMException('Permission denied', 'NotAllowedError');
      },
      webSocketFactory: wsFactory,
      onEvent: ev => events.push(ev)
    });

    const result = await controller.startLiveSession({ tabId: 7 });
    expect(result.ok).toBe(false);
    expect(wsFactory).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith({ action: 'voiceOpenMicPermission' });
    expect(
      events.some(
        e =>
          (e as { type?: string; tabOpened?: boolean }).type === 'micPermissionRequired'
          && (e as { tabOpened?: boolean }).tabOpened === true
      )
    ).toBe(true);
    await controller.dispose();
  });

  it('falls back to Web Speech dictation when no Gemini key is configured (0 WebSockets)', async () => {
    const wsFactory = vi.fn();
    let createdRec: BrowserSpeechRecognitionLike | null = null;
    class FakeRecognition implements BrowserSpeechRecognitionLike {
      lang = '';
      continuous = false;
      interimResults = true;
      onstart: (() => void) | null = null;
      onresult: ((e: BrowserSpeechRecognitionEvent) => void) | null = null;
      onerror: ((e: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      start(): void {
        createdRec = this;
        this.onstart?.();
      }
      stop(): void {
        this.onend?.();
      }
      abort(): void {
        this.onend?.();
      }
    }

    const trackStop = vi.fn();
    const transcripts: Array<{ text: string; isFinal: boolean }> = [];

    const controller = new VoiceController({
      chrome: {
        runtime: {
          sendMessage: async () => ({ success: false, error: 'No key', code: 'NO_VOICE_KEY' })
        }
      },
      queryMicPermission: async () => 'granted',
      getUserMedia: async () => ({ getTracks: () => [{ stop: trackStop }] }),
      webSocketFactory: wsFactory,
      recognitionConstructor: FakeRecognition
    });

    const result = await controller.startLiveSession({
      fallbackToDictation: true,
      onDictationResult: (text, isFinal) => transcripts.push({ text, isFinal })
    });

    expect(result).toEqual({ ok: true, mode: 'dictation' });
    expect(wsFactory).not.toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(createdRec).not.toBeNull();

    (createdRec as BrowserSpeechRecognitionLike | null)?.onresult?.({
      resultIndex: 0,
      results: {
        length: 1,
        0: { isFinal: true, length: 1, 0: { transcript: 'Summarize this thread' } }
      }
    });
    expect(transcripts).toEqual([{ text: 'Summarize this thread', isFinal: true }]);
    await controller.dispose();
  });

  it('never answers a missing consent with dictation: it reports why voice did not start', async () => {
    for (const code of ['voice_consent_required', 'CONSENT_REQUIRED']) {
      const recognition = vi.fn();
      const controller = new VoiceController({
        chrome: { runtime: { sendMessage: async () => ({ success: false, error: 'refused', code }) } },
        queryMicPermission: async () => 'granted',
        getUserMedia: async () => ({ getTracks: () => [] }),
        recognitionConstructor: recognition as unknown as BrowserSpeechRecognitionConstructor
      });
      const result = await controller.startLiveSession({ fallbackToDictation: true });
      expect(result).toEqual({ ok: false, error: expect.stringContaining('voice audio is not allowed') });
      expect(recognition).not.toHaveBeenCalled();
      await controller.dispose();
    }
  });

  it('D1, D2, D6: connects AudioWorklet -> 0-gain GainNode -> destination, preserves Vertex setup.model, and sends stopVoice on autonomous end', async () => {
    const captureAudio = createMockAudioContext();
    const playbackAudio = createMockAudioContext();
    let audioCtxCalls = 0;

    const workletConnectedTo: unknown[] = [];
    const sentBgMessages: unknown[] = [];
    const sentWsFrames: string[] = [];
    const activeSockets: Array<{
      onopen: ((ev: unknown) => void) | null;
      onmessage: ((ev: { data: unknown }) => void) | null;
      onclose: ((ev: { code: number; reason?: string }) => void) | null;
      readyState: number;
    }> = [];

    const vertexModel = 'projects/proj-alpha/locations/europe-west4/publishers/google/models/gemini-3.8-live';

    const controller = new VoiceController({
      chrome: {
        runtime: {
          getURL: p => `chrome-extension://ext/${p}`,
          sendMessage: async msg => {
            sentBgMessages.push(msg);
            if ((msg as { action?: string }).action === 'startVoice') {
              return {
                success: true,
                data: {
                  sessionId: 'sess-vertex-1',
                  provider: 'vertex',
                  wsUrl:
                    'wss://europe-west4-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent?key=AIzaVertexKey123',
                  model: vertexModel,
                  vertexProject: 'proj-alpha',
                  vertexRegion: 'europe-west4',
                  settings: {
                    provider: 'vertex',
                    voiceName: 'Sulafat',
                    answerLength: 'normal',
                    eyesFree: 'auto',
                    ttsEngine: 'automatic',
                    ttsVoice: 'Kore',
                    idleTimeoutSeconds: 20,
                    sessionLimitMinutes: 15,
                    dailyLimitMinutes: 30,
                    groundsOnScreenReference: true,
                    groundsOnDwell: true
                  },
                  voiceDeclarations: [],
                  systemInstruction: 'Test',
                  customVocabulary: [],
                  usage: { dateKey: '2026-12-01', usedSeconds: 0, dailyLimitSeconds: 1800, remainingSeconds: 1800, exceeded: false },
                  tabId: 5
                }
              };
            }
            return { success: true, data: { stopped: true } };
          }
        }
      },
      queryMicPermission: async () => 'granted',
      getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }),
      createAudioContext: () => {
        audioCtxCalls += 1;
        return audioCtxCalls === 1 ? playbackAudio.ctx : captureAudio.ctx;
      },
      createWorkletNode: () => ({
        port: { onmessage: null, postMessage: vi.fn() },
        connect(dest: unknown) {
          workletConnectedTo.push(dest);
        },
        disconnect: vi.fn()
      }),
      webSocketFactory: () => {
        const sock = {
          readyState: 0,
          binaryType: 'arraybuffer',
          onopen: null as ((ev: unknown) => void) | null,
          onmessage: null as ((ev: { data: unknown }) => void) | null,
          onerror: null as ((ev: unknown) => void) | null,
          onclose: null as ((ev: { code: number; reason?: string }) => void) | null,
          send(data: string | ArrayBuffer | Uint8Array) {
            sentWsFrames.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
          },
          close() {
            sock.readyState = 3;
          }
        };
        activeSockets.push(sock);
        queueMicrotask(() => {
          sock.readyState = 1;
          sock.onopen?.({});
          sock.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
        });
        return sock;
      }
    });

    const res = await controller.startLiveSession({ tabId: 5 });
    expect(res).toEqual({ ok: true, mode: 'live' });

    // D1: exact uncorrupted Vertex setup.model on the wire.
    const setupFrame = JSON.parse(sentWsFrames[0] ?? '{}') as { setup: { model: string } };
    expect(setupFrame.setup.model).toBe(vertexModel);

    // D2: worklet -> 0-gain GainNode -> destination.
    expect(captureAudio.gainNodes).toHaveLength(1);
    const silenceGain = captureAudio.gainNodes[0];
    expect(silenceGain?.gain.value).toBe(0);
    expect(workletConnectedTo[0]).toBe(silenceGain);
    expect(silenceGain?.connectedTo[0]).toBe(captureAudio.ctx.destination);

    // D6: autonomous server goAway (without resumption handle) notifies background stopVoice & disconnects silenceGain.
    activeSockets[0]?.onmessage?.({ data: JSON.stringify({ goAway: { timeLeft: '0s' } }) });
    await vi.waitFor(() => {
      expect(
        sentBgMessages.some(
          m =>
            (m as { action?: string; payload?: { sessionId?: string } }).action === 'stopVoice'
            && (m as { payload?: { sessionId?: string } }).payload?.sessionId === 'sess-vertex-1'
        )
      ).toBe(true);
    });
    expect(silenceGain?.disconnected).toBe(true);

    await controller.dispose();
  });

  it('D10: scrubs raw apiKey from VoiceController startLiveSession catch errors', async () => {
    const events: unknown[] = [];
    const controller = new VoiceController({
      chrome: {
        runtime: {
          sendMessage: async msg => {
            if ((msg as { action?: string }).action === 'startVoice') {
              return {
                success: true,
                data: {
                  sessionId: 'sess-err',
                  provider: 'aistudio',
                  wsUrl: 'wss://generativelanguage.googleapis.com/ws/test?key=AIzaSySECRET_PROBE_12345',
                  model: 'models/gemini-3.8-live',
                  settings: {
                    provider: 'aistudio',
                    voiceName: 'Sulafat',
                    answerLength: 'normal',
                    eyesFree: 'auto',
                    ttsEngine: 'automatic',
                    ttsVoice: 'Kore',
                    idleTimeoutSeconds: 20,
                    sessionLimitMinutes: 15,
                    dailyLimitMinutes: 30,
                    groundsOnScreenReference: true,
                    groundsOnDwell: true
                  },
                  voiceDeclarations: [],
                  systemInstruction: 'Test',
                  customVocabulary: [],
                  usage: { dateKey: '2026-12-01', usedSeconds: 0, dailyLimitSeconds: 1800, remainingSeconds: 1800, exceeded: false }
                }
              };
            }
            return { success: true };
          }
        }
      },
      queryMicPermission: async () => 'granted',
      getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }),
      createAudioContext: () => {
        throw new Error('Audio init crashed while holding AIzaSySECRET_PROBE_12345');
      },
      onEvent: ev => events.push(ev)
    });

    const res = await controller.startLiveSession();
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain('AIzaSySECRET_PROBE_12345');
    expect(res.error).toContain('[REDACTED');
    const errEvent = events.find(e => (e as { type?: string }).type === 'error') as { message?: string } | undefined;
    expect(errEvent).toBeDefined();
    expect(errEvent?.message).toContain('[REDACTED');
    expect(errEvent?.message).not.toContain('AIzaSySECRET_PROBE_12345');
    await controller.dispose();
  });

  it('D7: transitions Google TTS to ended only after queue drains and supports pause, resume, and playbackRate controls', async () => {
    const ttsAudio = createMockAudioContext();
    const events: Array<{ type: string; status?: string; engine?: string; playbackId?: string }> = [];

    const controller = new VoiceController({
      createAudioContext: () => ttsAudio.ctx,
      onEvent: ev => events.push(ev as { type: string; status?: string; engine?: string; playbackId?: string })
    });

    const pcm = new Uint8Array(encodeInt16LittleEndian(new Int16Array(240).fill(4_000)));
    const b64 = encodeBase64Bytes(pcm);

    controller.handleRuntimeEvent({
      action: 'ttsPlaybackStarted',
      playbackId: 'tts-1',
      title: 'Topic',
      engine: 'google',
      voice: 'Kore',
      estimatedMinutes: 1,
      totalChunks: 2
    });

    controller.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-1',
      chunk: { chunkIndex: 0, totalChunks: 2, text: 'Chunk 1', pcm16Base64: b64, sampleRate: 24_000, channels: 1, durationSeconds: 0.01 }
    });

    // Pause, resume, and rate changes apply to Google TTS AudioContext and active + subsequent sources.
    controller.pauseTtsPlayback();
    expect(ttsAudio.suspendCalls).toBe(1);
    expect(events.some(e => e.type === 'ttsState' && e.status === 'paused' && e.engine === 'google')).toBe(true);

    controller.resumeTtsPlayback();
    expect(ttsAudio.resumeCalls).toBeGreaterThanOrEqual(2);

    controller.setTtsRate(1.5);
    expect(ttsAudio.sources[0]?.playbackRate.value).toBe(1.5);

    controller.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-1',
      chunk: { chunkIndex: 1, totalChunks: 2, text: 'Chunk 2', pcm16Base64: b64, sampleRate: 24_000, channels: 1, durationSeconds: 0.01 }
    });
    expect(ttsAudio.sources[1]?.playbackRate.value).toBe(1.5);

    // Synthesis finishes while buffers are still playing -> must NOT emit 'ended' yet.
    controller.handleRuntimeEvent({ action: 'ttsPlaybackDone', playbackId: 'tts-1' });
    expect(events.some(e => e.type === 'ttsState' && e.status === 'ended')).toBe(false);

    // Drain first chunk -> still playing chunk 2.
    ttsAudio.sources[0]?.triggerEnded();
    expect(events.some(e => e.type === 'ttsState' && e.status === 'ended')).toBe(false);

    // Drain final chunk -> now transitions cleanly to 'ended'!
    ttsAudio.sources[1]?.triggerEnded();
    expect(events.some(e => e.type === 'ttsState' && e.status === 'ended' && e.engine === 'google' && e.playbackId === 'tts-1')).toBe(true);

    await controller.dispose();
  });

  it('keeps multi-chunk Google TTS suspended across streaming chunks, setTtsRate, and ttsPlaybackDone until explicit resume and drain', async () => {
    const ttsAudio = createMockAudioContext();
    const events: Array<{ type: string; status?: string; engine?: string; playbackId?: string }> = [];

    const controller = new VoiceController({
      createAudioContext: () => ttsAudio.ctx,
      onEvent: ev => events.push(ev as { type: string; status?: string; engine?: string; playbackId?: string })
    });

    const pcm = new Uint8Array(encodeInt16LittleEndian(new Int16Array(240).fill(4_000)));
    const b64 = encodeBase64Bytes(pcm);

    controller.handleRuntimeEvent({
      action: 'ttsPlaybackStarted',
      playbackId: 'tts-pause-1',
      title: 'Long Article',
      engine: 'google',
      voice: 'Kore',
      estimatedMinutes: 2,
      totalChunks: 3
    });

    controller.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-pause-1',
      chunk: { chunkIndex: 0, totalChunks: 3, text: 'Chunk 1', pcm16Base64: b64, sampleRate: 24_000, channels: 1, durationSeconds: 0.01 }
    });
    expect(ttsAudio.ctx.state).toBe('running');
    expect(ttsAudio.resumeCalls).toBe(1);
    expect(ttsAudio.sources).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-pause-1', status: 'playing', engine: 'google' });

    // User pauses Google TTS playback.
    controller.pauseTtsPlayback();
    expect(ttsAudio.ctx.state).toBe('suspended');
    expect(ttsAudio.suspendCalls).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-pause-1', status: 'paused', engine: 'google' });

    // Adjusting rate while paused updates queued sources without un-pausing.
    controller.setTtsRate(1.5);
    expect(ttsAudio.ctx.state).toBe('suspended');
    expect(ttsAudio.resumeCalls).toBe(1);
    expect(ttsAudio.sources[0]?.playbackRate.value).toBe(1.5);
    expect(events.at(-1)?.status).toBe('paused');

    // Subsequent streaming chunk arrives while paused -> enqueued at 1.5x, context stays suspended, UI stays paused.
    controller.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-pause-1',
      chunk: { chunkIndex: 1, totalChunks: 3, text: 'Chunk 2', pcm16Base64: b64, sampleRate: 24_000, channels: 1, durationSeconds: 0.01 }
    });
    expect(ttsAudio.sources).toHaveLength(2);
    expect(ttsAudio.sources[1]?.playbackRate.value).toBe(1.5);
    expect(ttsAudio.ctx.state).toBe('suspended');
    expect(ttsAudio.resumeCalls).toBe(1);
    expect(events.at(-1)?.status).toBe('paused');

    // Synthesis completes while paused -> must NOT prematurely emit 'ended' while queued audio remains.
    controller.handleRuntimeEvent({ action: 'ttsPlaybackDone', playbackId: 'tts-pause-1' });
    expect(events.some(e => e.status === 'ended')).toBe(false);
    expect(ttsAudio.ctx.state).toBe('suspended');
    expect(events.at(-1)?.status).toBe('paused');

    // User resumes -> context resumes and emits 'playing'.
    controller.resumeTtsPlayback();
    expect(ttsAudio.ctx.state).toBe('running');
    expect(ttsAudio.resumeCalls).toBe(2);
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-pause-1', status: 'playing', engine: 'google' });

    // Drain chunk 0 -> still not ended; drain chunk 1 -> emits 'ended' exactly once.
    ttsAudio.sources[0]?.triggerEnded();
    expect(events.some(e => e.status === 'ended')).toBe(false);

    ttsAudio.sources[1]?.triggerEnded();
    const endedEvents = events.filter(e => e.status === 'ended');
    expect(endedEvents).toHaveLength(1);
    expect(endedEvents[0]).toMatchObject({ type: 'ttsState', playbackId: 'tts-pause-1', status: 'ended', engine: 'google' });

    await controller.dispose();
  });

  it('honors pre-chunk-0 pause and resets ttsPaused across ttsPlaybackStarted, ttsPlaybackError, stopTtsPlayback, and dispose', async () => {
    const ttsAudio = createMockAudioContext();
    const events: Array<{ type: string; status?: string; engine?: string; playbackId?: string }> = [];

    const controller = new VoiceController({
      createAudioContext: () => ttsAudio.ctx,
      onEvent: ev => events.push(ev as { type: string; status?: string; engine?: string; playbackId?: string })
    });

    const pcm = new Uint8Array(encodeInt16LittleEndian(new Int16Array(240).fill(4_000)));
    const b64 = encodeBase64Bytes(pcm);

    // 1. Pre-chunk-0 pause: pause before ttsAudioCtx is lazily created.
    controller.handleRuntimeEvent({
      action: 'ttsPlaybackStarted',
      playbackId: 'tts-pre',
      title: 'Pre-chunk',
      engine: 'google',
      voice: 'Kore',
      estimatedMinutes: 1,
      totalChunks: 1
    });
    controller.pauseTtsPlayback();
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-pre', status: 'paused', engine: 'google' });

    controller.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-pre',
      chunk: { chunkIndex: 0, totalChunks: 1, text: 'Chunk 1', pcm16Base64: b64, sampleRate: 24_000, channels: 1, durationSeconds: 0.01 }
    });
    expect(ttsAudio.ctx.state).toBe('suspended');
    expect(ttsAudio.sources).toHaveLength(1);
    expect(events.at(-1)?.status).toBe('paused');

    // 2. New ttsPlaybackStarted interrupts paused session -> resets ttsPaused and resumes cleanly.
    controller.handleRuntimeEvent({
      action: 'ttsPlaybackStarted',
      playbackId: 'tts-next',
      title: 'Next',
      engine: 'google',
      voice: 'Kore',
      estimatedMinutes: 1,
      totalChunks: 1
    });
    controller.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-next',
      chunk: { chunkIndex: 0, totalChunks: 1, text: 'Next 1', pcm16Base64: b64, sampleRate: 24_000, channels: 1, durationSeconds: 0.01 }
    });
    expect(ttsAudio.ctx.state).toBe('running');
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-next', status: 'playing', engine: 'google' });

    // 3. Pause -> ttsPlaybackError resets ttsPaused for subsequent session.
    controller.pauseTtsPlayback();
    expect(ttsAudio.ctx.state).toBe('suspended');
    controller.handleRuntimeEvent({ action: 'ttsPlaybackError', playbackId: 'tts-next', error: 'Synthesis failed' });
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-next', status: 'error' });

    controller.handleRuntimeEvent({
      action: 'ttsPlaybackStarted',
      playbackId: 'tts-after-err',
      title: 'After Error',
      engine: 'google',
      voice: 'Kore',
      estimatedMinutes: 1,
      totalChunks: 1
    });
    controller.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-after-err',
      chunk: { chunkIndex: 0, totalChunks: 1, text: 'Recover', pcm16Base64: b64, sampleRate: 24_000, channels: 1, durationSeconds: 0.01 }
    });
    expect(ttsAudio.ctx.state).toBe('running');
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-after-err', status: 'playing', engine: 'google' });

    // 4. Pause -> stopTtsPlayback() resets ttsPaused for subsequent session.
    controller.pauseTtsPlayback();
    expect(ttsAudio.ctx.state).toBe('suspended');
    controller.stopTtsPlayback();
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-after-err', status: 'stopped' });

    controller.handleRuntimeEvent({
      action: 'ttsPlaybackStarted',
      playbackId: 'tts-after-stop',
      title: 'After Stop',
      engine: 'google',
      voice: 'Kore',
      estimatedMinutes: 1,
      totalChunks: 1
    });
    controller.handleRuntimeEvent({
      action: 'ttsAudioChunk',
      playbackId: 'tts-after-stop',
      chunk: { chunkIndex: 0, totalChunks: 1, text: 'Fresh', pcm16Base64: b64, sampleRate: 24_000, channels: 1, durationSeconds: 0.01 }
    });
    expect(ttsAudio.ctx.state).toBe('running');
    expect(events.at(-1)).toMatchObject({ type: 'ttsState', playbackId: 'tts-after-stop', status: 'playing', engine: 'google' });

    // 5. Pause -> dispose() completes cleanly without throwing.
    controller.pauseTtsPlayback();
    await controller.dispose();
  });
});

describe('Speaking over read_aloud in a live voice session', () => {
  async function startSessionWithReader() {
    const clock = { now: 1_000_000 };
    const statuses: string[] = [];
    const dispatched: unknown[] = [];
    let receive: (frame: unknown) => void = () => {};
    // As the Web Speech spec says: cancel() empties the queue but leaves the synthesis paused.
    const synthesis = {
      paused: false,
      speaking: false,
      pending: false,
      speak: vi.fn(),
      cancel: vi.fn(),
      pause: () => {
        synthesis.paused = true;
      },
      resume: () => {
        synthesis.paused = false;
      },
      getVoices: () => []
    };
    const controller = new VoiceController({
      now: () => clock.now,
      speechSynthesis: synthesis,
      utteranceConstructor: class {
        text = '';
        lang = '';
        rate = 1;
        pitch = 1;
        volume = 1;
        onstart = null;
        onend = null;
        onerror = null;
      },
      chrome: {
        runtime: {
          getURL: p => `chrome-extension://ext/${p}`,
          sendMessage: async msg => {
            const { action, payload } = msg as { action?: string; payload?: unknown };
            if (action === 'voiceDispatchTool') {
              dispatched.push(payload);
            }
            return action === 'startVoice'
              ? {
                  success: true,
                  data: {
                    sessionId: 'sess-read',
                    provider: 'aistudio',
                    wsUrl: 'wss://generativelanguage.googleapis.com/ws/test?key=test',
                    model: 'models/gemini-3.8-live',
                    settings: {},
                    voiceDeclarations: [],
                    systemInstruction: 'Test',
                    customVocabulary: [],
                    usage: { dateKey: '2026-12-01', usedSeconds: 0, dailyLimitSeconds: 1800, remainingSeconds: 1800, exceeded: false }
                  }
                }
              : { success: true, data: {} };
          }
        }
      },
      queryMicPermission: async () => 'granted',
      getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }),
      createAudioContext: () => createMockAudioContext().ctx,
      createWorkletNode: () => ({ port: { onmessage: null, postMessage: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() }),
      webSocketFactory: () => {
        const sock = {
          readyState: 0,
          binaryType: 'arraybuffer',
          onopen: null as ((ev: unknown) => void) | null,
          onmessage: null as ((ev: { data: unknown }) => void) | null,
          onerror: null,
          onclose: null,
          send: vi.fn(),
          close: vi.fn()
        };
        receive = frame => sock.onmessage?.({ data: JSON.stringify(frame) });
        queueMicrotask(() => {
          sock.readyState = 1;
          sock.onopen?.({});
          receive({ setupComplete: {} });
        });
        return sock;
      },
      onEvent: ev => {
        if (ev.type === 'ttsState') {
          statuses.push(ev.status);
        }
      }
    });
    expect(await controller.startLiveSession()).toEqual({ ok: true, mode: 'live' });

    return {
      clock,
      controller,
      statuses,
      synthesis,
      dispatched,
      receive: (frame: unknown) => receive(frame),
      hear: (text: string) => receive({ serverContent: { inputTranscription: { text, finished: false } } }),
      interrupt: () => receive({ serverContent: { interrupted: true } }),
      read: (playbackId: string) =>
        controller.handleRuntimeEvent({
          action: 'ttsPlaybackStarted',
          playbackId,
          title: 'Topic',
          engine: 'ondevice',
          voice: 'default',
          estimatedMinutes: 1,
          totalChunks: 1,
          chunks: ['A long post.']
        })
    };
  }

  it('sends a hand-off the words of this turn only, those that cut the reply off included', async () => {
    const s = await startSessionWithReader();
    const reply = () => s.receive({ serverContent: { outputTranscription: { text: 'Okay.' } } });
    const turnComplete = () => s.receive({ serverContent: { turnComplete: true } });
    const call = (name: string) => s.receive({ toolCall: { functionCalls: [{ id: `c${s.dispatched.length}`, name, args: {} }] } });

    s.hear('Make it ');
    s.hear('dark');
    call('read_page');
    call('hand_off_to_agent');
    reply();
    turnComplete();
    // No transcript came for this turn: the last turn's words must not stand in for it.
    call('hand_off_to_agent');
    turnComplete();
    // A cut-in: its first words come before the server reports it, and the cut-off turn still completes.
    s.hear('Wait');
    reply();
    s.hear('Never mind. ');
    s.interrupt();
    turnComplete();
    s.hear('Only bigger text');
    call('hand_off_to_agent');

    expect(s.dispatched.map(d => (d as { heardWords?: string }).heardWords)).toEqual([
      undefined,
      'Make it dark',
      undefined,
      'Never mind. Only bigger text'
    ]);
    await s.controller.dispose();
  });

  it('sends a hand-off what was said before this turn, so the question a "yes" answers is known', async () => {
    const s = await startSessionWithReader();
    const reply = (text: string) => s.receive({ serverContent: { outputTranscription: { text } } });
    const turnComplete = () => s.receive({ serverContent: { turnComplete: true } });
    const call = (name: string) => s.receive({ toolCall: { functionCalls: [{ id: `c${s.dispatched.length}`, name, args: {} }] } });

    s.hear('Archive this');
    call('hand_off_to_agent');
    turnComplete();
    s.hear('Is it solved?');
    call('read_page');
    reply(`${'Long. '.repeat(100)}Yes. `);
    reply('Should I follow it?');
    turnComplete();
    s.hear('Yes');
    reply('On it.');
    call('hand_off_to_agent');
    turnComplete();
    // A cut-off reply is kept as far as it was spoken, and once.
    s.hear('What else?');
    reply('There is');
    s.hear('Stop. ');
    s.interrupt();
    turnComplete();
    s.hear('Bigger text');
    call('hand_off_to_agent');

    const earlier = s.dispatched.map(d => (d as { earlierTurns?: VoiceTurn[] }).earlierTurns);
    const asked = `${'Long. '.repeat(100)}Yes. Should I follow it?`.slice(-300);
    expect(earlier).toEqual([
      undefined,
      undefined,
      [
        { speaker: 'user', text: 'Archive this' },
        { speaker: 'user', text: 'Is it solved?' },
        { speaker: 'assistant', text: asked }
      ],
      [
        { speaker: 'user', text: 'Yes' },
        { speaker: 'assistant', text: 'On it.' },
        { speaker: 'user', text: 'What else?' },
        { speaker: 'assistant', text: 'There is' }
      ]
    ]);
    await s.controller.dispose();
  });

  it('pauses the reading once when the user is transcribed, and one resume continues it', async () => {
    const s = await startSessionWithReader();
    s.hear('hello');
    expect(s.statuses).toEqual([]);

    s.read('r1');
    s.clock.now += 5_000;
    s.hear(' ');
    expect(s.synthesis.paused).toBe(false);
    s.hear('stop,');
    s.hear(' next one');
    expect(s.synthesis.paused).toBe(true);
    expect(s.statuses).toEqual(['started', 'playing', 'paused']);

    s.controller.resumeTtsPlayback();
    expect(s.synthesis.paused).toBe(false);
    expect(s.statuses.at(-1)).toBe('playing');
    await s.controller.dispose();
  });

  it('pauses the reading when the server reports an interruption', async () => {
    const s = await startSessionWithReader();
    s.read('r1');
    s.interrupt();
    expect(s.synthesis.paused).toBe(true);
    expect(s.statuses.at(-1)).toBe('paused');
    await s.controller.dispose();
  });

  it('keeps reading when the transcript of the request arrives just after playback starts', async () => {
    const s = await startSessionWithReader();
    s.read('r1');
    s.clock.now += 300;
    s.hear('read it to me');
    expect(s.statuses).toEqual(['started', 'playing']);
    // The same words later are a cut-in, so the guard above is what kept it playing.
    s.clock.now += 5_000;
    s.hear('read it to me');
    expect(s.statuses.at(-1)).toBe('paused');
    await s.controller.dispose();
  });

  it('plays a new reading after the previous one was paused by a cut-in', async () => {
    const s = await startSessionWithReader();
    s.read('r1');
    s.interrupt();
    expect(s.synthesis.paused).toBe(true);
    s.read('r2');
    expect(s.synthesis.paused).toBe(false);
    expect(s.statuses.at(-1)).toBe('playing');
    await s.controller.dispose();
  });
});

describe('Web Speech dictation errors reach the user as plain messages', () => {
  const runDictationError = (code: string): unknown[] => {
    const events: unknown[] = [];
    class FailingRecognition {
      lang = '';
      continuous = false;
      interimResults = true;
      onstart: (() => void) | null = null;
      onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      start(): void {
        this.onerror?.({ error: code });
        this.onend?.();
      }
      stop(): void {}
      abort(): void {}
    }
    const controller = new VoiceController({ recognitionConstructor: FailingRecognition, onEvent: event => events.push(event) });
    expect(controller.startDictation()).toEqual({ ok: true });
    return events;
  };

  it('asks for the microphone permission page on not-allowed instead of showing the raw code', () => {
    const events = runDictationError('not-allowed');
    const prompt = events.find(e => (e as { type: string }).type === 'micPermissionRequired') as { message: string } | undefined;
    expect(prompt?.message).toMatch(/microphone permission page/i);
    expect(events.some(e => (e as { type: string }).type === 'error')).toBe(false);
  });

  it('explains a missing microphone and an unreachable speech service', () => {
    expect(runDictationError('audio-capture')).toContainEqual({
      type: 'error',
      message: expect.stringMatching(/no microphone was found/i)
    });
    expect(runDictationError('network')).toContainEqual({ type: 'error', message: expect.stringMatching(/online speech service/i) });
    expect(runDictationError('language-not-supported')).toContainEqual({
      type: 'error',
      message: expect.stringContaining('language-not-supported')
    });
  });

  it('stays quiet when the user stopped dictation (aborted)', () => {
    const events = runDictationError('aborted');
    expect(events.some(e => ['error', 'micPermissionRequired'].includes((e as { type: string }).type))).toBe(false);
  });
});

describe('M5 mic-permission.ts DOM, Grant, Track Teardown, Broadcast & Denial Behavior', () => {
  const buildMicDom = (): Document => {
    const win = new Window();
    win.document.write(`<!DOCTYPE html>
<html lang="en">
<head><title data-i18n="micPermission.title">Microphone Access — WukongMind</title></head>
<body>
  <main id="mic-permission-app" data-testid="mic-permission-root">
    <span class="wk-ring" data-testid="gold-ring" data-state="idle"></span>
    <h1 data-i18n="micPermission.heading">Microphone access</h1>
    <p id="mic-prompt" data-i18n="micPermission.prompt">Prompt</p>
    <p id="mic-status" role="status" aria-live="polite" data-state="idle" data-i18n="micPermission.status.idle">Idle</p>
    <button id="mic-grant-btn" type="button" data-i18n="micPermission.grant">Allow microphone</button>
    <button id="mic-close-btn" type="button" data-i18n="common.close" hidden>Close</button>
  </main>
</body>
</html>`);
    return win.document as unknown as Document;
  };

  it('does NOT auto-call getUserMedia on load and preserves idle #mic-status until explicit click', async () => {
    const doc = buildMicDom();
    const getUserMedia = vi.fn();
    const sendMessage = vi.fn(async () => undefined);
    const postBroadcast = vi.fn();
    const closeTab = vi.fn();

    const ctrl = initMicPermission(doc, { getUserMedia, sendMessage, postBroadcast, closeTab, search: '?theme=dark' });
    expect(doc.documentElement.dataset.surface).toBe('mic-permission');
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(doc.getElementById('mic-status')?.textContent).toBe('Allow microphone access to talk with WukongMind.');

    // Grant flow stops all tracks in finally and broadcasts granted: true.
    const trackStop = vi.fn();
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop: trackStop }] });

    const granted = await ctrl.requestPermission();
    expect(granted).toBe(true);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(doc.getElementById('mic-status')?.dataset.state).toBe('granted');
    expect(doc.getElementById('mic-status')?.textContent).toContain('granted');
    expect((doc.getElementById('mic-close-btn') as HTMLButtonElement).hidden).toBe(false);
    expect(sendMessage).toHaveBeenCalledWith({ action: 'micPermissionResult', granted: true });
    expect(postBroadcast).toHaveBeenCalledWith({ action: 'micPermissionResult', granted: true });

    ctrl.destroy();
  });

  it('handles NotAllowedError cleanly without throwing and enables retry', async () => {
    const doc = buildMicDom();
    const getUserMedia = vi.fn(async () => {
      throw new DOMException('Denied', 'NotAllowedError');
    });
    const sendMessage = vi.fn(async () => undefined);
    const postBroadcast = vi.fn();

    const ctrl = initMicPermission(doc, { getUserMedia, sendMessage, postBroadcast });
    const granted = await ctrl.requestPermission();
    expect(granted).toBe(false);
    expect(doc.getElementById('mic-status')?.dataset.state).toBe('denied');
    expect(doc.getElementById('mic-status')?.textContent).toContain('denied');
    expect((doc.getElementById('mic-grant-btn') as HTMLButtonElement).disabled).toBe(false);
    expect(sendMessage).toHaveBeenCalledWith({ action: 'micPermissionResult', granted: false, error: 'NotAllowedError' });
    ctrl.destroy();
  });

  it('D14: stops tracks before notifying and keeps granted UI + sendMessage intact even when postBroadcast throws', async () => {
    const doc = buildMicDom();
    const callOrder: string[] = [];
    const trackStop = vi.fn(() => {
      callOrder.push('track.stop');
    });
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: trackStop }] }));
    const postBroadcast = vi.fn(() => {
      callOrder.push('postBroadcast');
      throw new Error('BroadcastChannel blocked');
    });
    const sendMessage = vi.fn(async () => {
      callOrder.push('sendMessage');
    });

    const ctrl = initMicPermission(doc, { getUserMedia, sendMessage, postBroadcast });
    const granted = await ctrl.requestPermission();

    expect(granted).toBe(true);
    expect(callOrder).toEqual(['track.stop', 'postBroadcast', 'sendMessage']);
    expect(doc.getElementById('mic-status')?.dataset.state).toBe('granted');
    expect((doc.getElementById('mic-close-btn') as HTMLButtonElement).hidden).toBe(false);
    expect(sendMessage).toHaveBeenCalledWith({ action: 'micPermissionResult', granted: true });
    ctrl.destroy();
  });
});
