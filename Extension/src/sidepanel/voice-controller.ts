// Side Panel voice controller: mic permission bootstrap + tab fallback, static AudioWorklet 16kHz PCM capture,
// 24kHz Web Audio low-latency playback queue with instant barge-in flush, GeminiLiveClient session lifecycle,
// 6-state Gold Ring + amplitude meters, toolCall background routing, Web Speech dictation fallback, and TTS playback.
// Layer: sidepanel (imports ONLY sidepanel, services, shared; ZERO background imports; ZERO .then() chains).

import { GeminiLiveClient, type GeminiLiveEvent, type LiveWebSocketFactory } from '@/services/voice/gemini-live-client';
import {
  type BrowserSpeechRecognitionConstructor,
  type BrowserSpeechSynthesisLike,
  type BrowserSpeechUtteranceConstructor,
  WebSpeechDictation,
  WebSpeechTts
} from '@/services/voice/web-speech';
import type { AgentRingState } from '@/shared/design/ring-state';
import type {
  LiveFunctionCall,
  VoiceEndReason,
  VoiceLevelSnapshot,
  VoiceRuntimeEvent,
  VoiceSessionBootstrap,
  VoiceSessionState,
  VoiceToolDispatchResponse,
  VoiceTurn
} from '@/shared/types/voice';
import { t } from '@/shared/locales/i18n';
import { decodeBase64Bytes, GEMINI_LIVE_PCM_OUTPUT_RATE, scrubVoiceSecrets } from '@/shared/voice/live-protocol';

export const VOICE_WORKLET_MODULE_PATH = 'src/worklets/pcm-capture-worklet.js';
export const VOICE_WORKLET_PROCESSOR_NAME = 'wukong-pcm-capture';
export const VOICE_MIC_PERMISSION_PATH = 'src/permissions/mic-permission.html';
export const VOICE_MIC_PERMISSION_CHANNEL = 'wukongmind-mic-permission';

export interface VoiceAudioTrackLike {
  stop(): void;
}

export interface VoiceMediaStreamLike {
  getTracks(): readonly VoiceAudioTrackLike[];
}

export interface VoiceAudioBufferLike {
  getChannelData(channel: number): Float32Array;
  readonly duration: number;
}

export interface VoiceAudioBufferSourceLike {
  buffer: VoiceAudioBufferLike | null;
  readonly playbackRate?: { value: number };
  onended: (() => void) | null;
  connect(destination: unknown): void;
  disconnect(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface VoiceGainNodeLike {
  readonly gain: { value: number };
  connect(destination: unknown): void;
  disconnect(): void;
}

export interface VoiceAudioWorkletPortLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface VoiceAudioWorkletNodeLike {
  readonly port: VoiceAudioWorkletPortLike;
  connect(destination: unknown): void;
  disconnect(): void;
}

export interface VoiceAudioSourceNodeLike {
  connect(destination: unknown): void;
  disconnect(): void;
}

export interface VoiceAudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  readonly sampleRate: number;
  readonly destination: unknown;
  readonly audioWorklet?: {
    addModule(moduleUrl: string): Promise<void>;
  };
  resume?(): Promise<void>;
  suspend?(): Promise<void>;
  close(): Promise<void>;
  createGain?(): VoiceGainNodeLike;
  createMediaStreamSource(stream: VoiceMediaStreamLike): VoiceAudioSourceNodeLike;
  createBuffer(channels: number, length: number, sampleRate: number): VoiceAudioBufferLike;
  createBufferSource(): VoiceAudioBufferSourceLike;
}

export interface VoiceRuntimeMessageEnvelope<T = unknown> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
  readonly code?: string;
}

export interface VoiceControllerChromeLike {
  runtime?: {
    getURL?: (path: string) => string;
    sendMessage?: (message: unknown) => Promise<unknown>;
    onMessage?: {
      addListener: (cb: (message: unknown) => void) => void;
      removeListener: (cb: (message: unknown) => void) => void;
    };
  };
  tabs?: {
    create?: (props: { url: string; active?: boolean }) => Promise<{ id?: number }>;
  };
}

export type VoiceControllerEvent =
  | { readonly type: 'state'; readonly state: VoiceSessionState; readonly ringState: AgentRingState }
  | { readonly type: 'levels'; readonly levels: VoiceLevelSnapshot }
  | { readonly type: 'transcript'; readonly speaker: 'user' | 'assistant'; readonly text: string; readonly finished: boolean }
  | { readonly type: 'dictation'; readonly text: string; readonly isFinal: boolean }
  /** Live voice has no key to use, so dictation started in its place. */
  | { readonly type: 'dictationFallback' }
  | { readonly type: 'micPermissionRequired'; readonly tabOpened: boolean; readonly message: string }
  | {
      readonly type: 'ttsState';
      readonly playbackId?: string;
      readonly status: 'started' | 'playing' | 'paused' | 'ended' | 'stopped' | 'error';
      readonly title?: string;
      readonly engine?: 'google' | 'ondevice';
      readonly error?: string;
    }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'ended'; readonly reason: VoiceEndReason; readonly detail?: string };

export interface VoiceControllerDeps {
  readonly chrome?: VoiceControllerChromeLike;
  readonly getUserMedia?: (constraints: MediaStreamConstraints) => Promise<VoiceMediaStreamLike>;
  readonly queryMicPermission?: () => Promise<'granted' | 'denied' | 'prompt' | 'unknown'>;
  readonly createAudioContext?: (options?: { sampleRate?: number }) => VoiceAudioContextLike;
  readonly createWorkletNode?: (ctx: VoiceAudioContextLike, name: string) => VoiceAudioWorkletNodeLike;
  readonly webSocketFactory?: LiveWebSocketFactory;
  readonly recognitionConstructor?: BrowserSpeechRecognitionConstructor | null;
  readonly speechSynthesis?: BrowserSpeechSynthesisLike | null;
  readonly utteranceConstructor?: BrowserSpeechUtteranceConstructor | null;
  readonly autoOpenMicPermissionTab?: boolean;
  readonly onEvent?: (event: VoiceControllerEvent) => void;
  readonly now?: () => number;
}

/** Maps VoiceSessionState to the 6-state WukongMind Gold Ring state. */
export function mapVoiceStateToRingState(state: VoiceSessionState): AgentRingState {
  switch (state) {
    case 'connecting':
    case 'listening':
    case 'thinking':
    case 'speaking':
      return 'working';
    case 'error':
      return 'failed';
    case 'idle':
    case 'muted':
    case 'ended':
      return 'idle';
  }
}

/** Converts little-endian 24kHz PCM16 bytes into Float32 samples [-1, 1] and computes peak level. */
export function decodePcm16LeToFloat32(bytes: Uint8Array): { readonly samples: Float32Array; readonly peak: number } {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const samples = new Float32Array(sampleCount);
  if (sampleCount === 0) {
    return { samples, peak: 0 };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  let maxAbs = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const int16 = view.getInt16(i * 2, true);
    const abs = int16 < 0 ? -int16 : int16;
    if (abs > maxAbs) {
      maxAbs = abs;
    }
    samples[i] = int16 / 32_768;
  }
  return {
    samples,
    peak: Math.min(1, maxAbs / 32_768)
  };
}

/**
 * Low-latency gapless 24kHz PCM16 Web Audio playback queue supporting instant barge-in flush.
 */
export class Pcm24kPlaybackQueue {
  private readonly ctx: VoiceAudioContextLike;
  private readonly sampleRate: number;
  private readonly activeSources = new Set<VoiceAudioBufferSourceLike>();
  private nextPlayTime = 0;
  private lastPeak = 0;
  private playbackRate = 1;
  private onDrainCallback?: () => void;

  constructor(ctx: VoiceAudioContextLike, sampleRate: number = GEMINI_LIVE_PCM_OUTPUT_RATE, onDrain?: () => void) {
    this.ctx = ctx;
    this.sampleRate = sampleRate;
    this.onDrainCallback = onDrain;
  }

  isPlaying(): boolean {
    return this.activeSources.size > 0;
  }

  getActiveNodeCount(): number {
    return this.activeSources.size;
  }

  getLastPeak(): number {
    return this.activeSources.size > 0 ? this.lastPeak : 0;
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  setPlaybackRate(rate: number): void {
    const clamped = Number.isFinite(rate) ? Math.min(2.0, Math.max(0.5, rate)) : 1;
    this.playbackRate = clamped;
    for (const source of this.activeSources) {
      if (source.playbackRate) {
        source.playbackRate.value = clamped;
      }
    }
  }

  enqueueBase64(base64Pcm16: string, chunkSampleRate: number = this.sampleRate): number {
    const bytes = decodeBase64Bytes(base64Pcm16);
    if (!bytes || bytes.byteLength < 2) {
      return 0;
    }
    return this.enqueuePcmBytes(bytes, chunkSampleRate);
  }

  enqueuePcmBytes(bytes: Uint8Array, chunkSampleRate: number = this.sampleRate): number {
    const { samples, peak } = decodePcm16LeToFloat32(bytes);
    if (samples.length === 0) {
      return 0;
    }

    const rate = chunkSampleRate > 0 ? chunkSampleRate : this.sampleRate;
    const audioBuffer = this.ctx.createBuffer(1, samples.length, rate);
    audioBuffer.getChannelData(0).set(samples);

    const source = this.ctx.createBufferSource();
    source.buffer = audioBuffer;
    if (source.playbackRate) {
      source.playbackRate.value = this.playbackRate;
    }
    source.connect(this.ctx.destination);

    const now = this.ctx.currentTime;
    const startAt = Math.max(now, this.nextPlayTime);
    const rawDuration = audioBuffer.duration > 0 ? audioBuffer.duration : samples.length / rate;
    const duration = rawDuration / this.playbackRate;
    this.nextPlayTime = startAt + duration;
    this.lastPeak = peak;

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      try {
        source.disconnect();
      } catch {
        // Ignore disconnect errors on finished nodes.
      }
      if (this.activeSources.size === 0) {
        this.lastPeak = 0;
        this.onDrainCallback?.();
      }
    };

    try {
      source.start(startAt);
    } catch (error: unknown) {
      this.activeSources.delete(source);
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // Ignore cleanup errors.
      }
      throw error;
    }
    return peak;
  }

  /** Immediately halts and disconnects every scheduled source node (used on barge-in / stop). */
  flush(): number {
    const count = this.activeSources.size;
    for (const source of this.activeSources) {
      source.onended = null;
      try {
        source.stop(0);
      } catch {
        // Ignore already-stopped source nodes.
      }
      try {
        source.disconnect();
      } catch {
        // Ignore already-disconnected source nodes.
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
    this.lastPeak = 0;
    return count;
  }
}

function defaultResolveChrome(override?: VoiceControllerChromeLike): VoiceControllerChromeLike | undefined {
  if (override) {
    return override;
  }
  return (globalThis as unknown as { chrome?: VoiceControllerChromeLike }).chrome;
}

async function defaultQueryMicPermission(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'> {
  try {
    if (typeof navigator === 'undefined' || !navigator.permissions || typeof navigator.permissions.query !== 'function') {
      return 'unknown';
    }
    const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
    if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
      return status.state;
    }
  } catch {
    // Some Chromium environments reject microphone permission query; fall back to getUserMedia.
  }
  return 'unknown';
}

function defaultGetUserMedia(constraints: MediaStreamConstraints): Promise<VoiceMediaStreamLike> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return Promise.reject(new DOMException('Microphone capture is unavailable.', 'NotSupportedError'));
  }
  return navigator.mediaDevices.getUserMedia(constraints);
}

function defaultCreateAudioContext(options?: { sampleRate?: number }): VoiceAudioContextLike {
  const Ctor =
    (
      globalThis as unknown as {
        AudioContext?: new (opts?: { sampleRate?: number }) => VoiceAudioContextLike;
        webkitAudioContext?: new (opts?: { sampleRate?: number }) => VoiceAudioContextLike;
      }
    ).AudioContext
    ?? (globalThis as unknown as { webkitAudioContext?: new (opts?: { sampleRate?: number }) => VoiceAudioContextLike }).webkitAudioContext;
  if (!Ctor) {
    throw new Error('AudioContext is unavailable in this environment.');
  }
  return new Ctor(options);
}

function defaultCreateWorkletNode(ctx: VoiceAudioContextLike, name: string): VoiceAudioWorkletNodeLike {
  const Ctor = (
    globalThis as unknown as {
      AudioWorkletNode?: new (context: VoiceAudioContextLike, processorName: string) => VoiceAudioWorkletNodeLike;
    }
  ).AudioWorkletNode;
  if (!Ctor) {
    throw new Error('AudioWorkletNode is unavailable in this environment.');
  }
  return new Ctor(ctx, name);
}

function isMicPermissionDeniedError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError' || error.name === 'PermissionDismissedError';
  }
  if (error instanceof Error) {
    return /NotAllowedError|PermissionDenied|permission denied|not allowed/i.test(`${error.name} ${error.message}`);
  }
  return false;
}

function dictationErrorMessage(code: string): string {
  if (code === 'audio-capture') {
    return t('voice.dictationNoMic');
  }
  if (code === 'network') {
    return t('voice.dictationNetwork');
  }
  return t('voice.dictationFailed', { code });
}

function isVoiceRuntimeEvent(value: unknown): value is VoiceRuntimeEvent {
  if (typeof value !== 'object' || value === null || !('action' in value)) {
    return false;
  }
  const action = (value as { action: unknown }).action;
  return (
    action === 'ttsPlaybackStarted'
    || action === 'ttsAudioChunk'
    || action === 'ttsPlaybackDone'
    || action === 'ttsPlaybackError'
    || action === 'ttsPlaybackStopped'
    || action === 'voiceBriefing'
    || action === 'micPermissionResult'
  );
}

/** A transcript this soon after a reading starts is still the request for it, not a cut-in. */
const TTS_BARGE_IN_GRACE_MS = 1_500;
/** Enough to see what a "yes" answers; the Agent's voice context is small. */
const EARLIER_TURNS_KEPT = 4;
const EARLIER_TURN_MAX_CHARS = 300;

export class VoiceController {
  private readonly chromeApi?: VoiceControllerChromeLike;
  private readonly getUserMedia: (constraints: MediaStreamConstraints) => Promise<VoiceMediaStreamLike>;
  private readonly queryMicPermission: () => Promise<'granted' | 'denied' | 'prompt' | 'unknown'>;
  private readonly createAudioContext: (options?: { sampleRate?: number }) => VoiceAudioContextLike;
  private readonly createWorkletNode: (ctx: VoiceAudioContextLike, name: string) => VoiceAudioWorkletNodeLike;
  private readonly webSocketFactory?: LiveWebSocketFactory;
  private readonly dictation: WebSpeechDictation;
  private readonly webSpeechTts: WebSpeechTts;
  private readonly autoOpenMicPermissionTab: boolean;
  private readonly onEvent?: (event: VoiceControllerEvent) => void;
  private readonly now: () => number;

  private state: VoiceSessionState = 'idle';
  private starting = false;
  private stopping = false;
  private sessionId: string | null = null;
  private tabId?: number;
  private pendingRetryOptions?: {
    readonly tabId?: number;
    readonly fallbackToDictation?: boolean;
    readonly onDictationResult?: (text: string, isFinal: boolean) => void;
  };
  private pendingMicGrant = false;

  private liveClient: GeminiLiveClient | null = null;
  private captureStream: VoiceMediaStreamLike | null = null;
  private captureAudioCtx: VoiceAudioContextLike | null = null;
  private captureSourceNode: VoiceAudioSourceNodeLike | null = null;
  private captureWorkletNode: VoiceAudioWorkletNodeLike | null = null;
  private captureSilenceGain: VoiceGainNodeLike | null = null;

  private playbackAudioCtx: VoiceAudioContextLike | null = null;
  private playbackQueue: Pcm24kPlaybackQueue | null = null;

  private ttsAudioCtx: VoiceAudioContextLike | null = null;
  private ttsPlaybackQueue: Pcm24kPlaybackQueue | null = null;
  private activeTtsPlaybackId: string | null = null;
  private activeTtsEngine: 'google' | 'ondevice' | null = null;
  private ttsSynthesisDone = false;
  private ttsPaused = false;
  private ttsStartedAt = 0;
  /** What the user said in this turn; words that come once the model replies are the next turn's if they cut it off. */
  private heard = { words: '', duringReply: '', replying: false, cutOff: false };
  /** The assistant's words in this turn; they join `earlierTurns` with the user's when the turn ends. */
  private replyWords = '';
  private earlierTurns: readonly VoiceTurn[] = [];
  private ttsRate = 1;

  private levels: VoiceLevelSnapshot = { input: 0, output: 0, rms: 0, dbfs: -120 };
  private runtimeListener: ((msg: unknown) => void) | null = null;
  private broadcastChannel: BroadcastChannel | null = null;

  constructor(deps: VoiceControllerDeps = {}) {
    this.chromeApi = defaultResolveChrome(deps.chrome);
    this.getUserMedia = deps.getUserMedia ?? defaultGetUserMedia;
    this.queryMicPermission = deps.queryMicPermission ?? defaultQueryMicPermission;
    this.createAudioContext = deps.createAudioContext ?? defaultCreateAudioContext;
    this.createWorkletNode = deps.createWorkletNode ?? defaultCreateWorkletNode;
    this.webSocketFactory = deps.webSocketFactory;
    this.dictation = new WebSpeechDictation({
      recognitionConstructor: deps.recognitionConstructor
    });
    this.webSpeechTts = new WebSpeechTts({
      synthesis: deps.speechSynthesis,
      utteranceConstructor: deps.utteranceConstructor
    });
    this.autoOpenMicPermissionTab = deps.autoOpenMicPermissionTab ?? true;
    this.onEvent = deps.onEvent;
    this.now = deps.now ?? (() => Date.now());

    this.attachRuntimeListeners();
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  getRingState(): AgentRingState {
    return mapVoiceStateToRingState(this.state);
  }

  getLevels(): VoiceLevelSnapshot {
    return this.levels;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  isDictationAvailable(): boolean {
    return this.dictation.isAvailable();
  }

  isDictationActive(): boolean {
    return this.dictation.isActive();
  }

  /**
   * Starts a Gemini Live voice session, or falls back to Web Speech dictation when `fallbackToDictation` is requested
   * and no Gemini/Vertex key is configured. Guarded by transitional state locking against rapid double-clicks.
   */
  async startLiveSession(options?: {
    readonly tabId?: number;
    readonly fallbackToDictation?: boolean;
    readonly onDictationResult?: (text: string, isFinal: boolean) => void;
  }): Promise<{ readonly ok: boolean; readonly mode?: 'live' | 'dictation'; readonly error?: string }> {
    if (this.starting || this.stopping) {
      return { ok: false, error: 'Voice session transition already in progress.' };
    }
    if (this.liveClient && this.state !== 'idle' && this.state !== 'ended' && this.state !== 'error') {
      return { ok: true, mode: 'live' };
    }

    this.starting = true;
    this.tabId = options?.tabId;
    this.setState('connecting');
    let sessionApiKey = '';

    try {
      // 1. Check mic permission state before opening any WebSocket.
      const permState = await this.queryMicPermission();
      if (permState === 'denied') {
        const message = 'Microphone permission was denied. Allow microphone access in Chrome settings or the permission tab.';
        this.setState('error');
        this.emit({ type: 'error', message });
        const tabOpened = await this.maybeOpenMicPermissionTab(options);
        this.emit({ type: 'micPermissionRequired', tabOpened, message });
        return { ok: false, error: message };
      }

      // 2. Request live microphone stream BEFORE opening any WebSocket (guarantees 0 WS on NotAllowedError).
      let stream: VoiceMediaStreamLike;
      try {
        stream = await this.getUserMedia({ audio: true });
      } catch (error: unknown) {
        if (isMicPermissionDeniedError(error)) {
          const message = 'Microphone permission is required to start voice. Allow microphone access to continue.';
          this.setState('error');
          this.emit({ type: 'error', message });
          const tabOpened = await this.maybeOpenMicPermissionTab(options);
          this.emit({ type: 'micPermissionRequired', tabOpened, message });
          return { ok: false, error: message };
        }
        const safeErr = scrubVoiceSecrets(error instanceof Error ? error.message : 'Unable to access microphone.');
        this.setState('error');
        this.emit({ type: 'error', message: safeErr });
        return { ok: false, error: safeErr };
      }

      this.captureStream = stream;

      // 3. Bootstrap session config, credentials & voice tool declarations from background SW.
      const bootstrapRes = await this.sendBackgroundMessage<VoiceSessionBootstrap>({
        action: 'startVoice',
        payload: { tabId: options?.tabId }
      });

      if (!bootstrapRes.success || !bootstrapRes.data) {
        this.teardownCaptureMedia();
        const errCode = bootstrapRes.code;
        // Only a missing key falls back: dictation sends audio to another service, so it never stands in for a missing consent.
        if (options?.fallbackToDictation && errCode === 'NO_VOICE_KEY') {
          this.setState('idle');
          const dictResult = this.startDictation({
            onInterim: text => options.onDictationResult?.(text, false),
            onFinal: text => options.onDictationResult?.(text, true)
          });
          if (dictResult.ok) {
            this.emit({ type: 'dictationFallback' });
            return { ok: true, mode: 'dictation' };
          }
        }
        const notAllowed = errCode === 'CONSENT_REQUIRED' || errCode === 'voice_consent_required';
        const safeErr = notAllowed ? t('voice.notAllowed') : scrubVoiceSecrets(bootstrapRes.error || 'Unable to start voice session.');
        this.setState('error');
        this.emit({ type: 'error', message: safeErr });
        return { ok: false, error: safeErr };
      }

      const bootstrap = bootstrapRes.data;
      this.sessionId = bootstrap.sessionId;
      this.heard = { words: '', duringReply: '', replying: false, cutOff: false };
      this.replyWords = '';
      this.earlierTurns = [];
      this.tabId = bootstrap.tabId ?? options?.tabId;

      // Extract API key immediately so any error during AudioContext / Worklet / WS init scrubs it reliably.
      const parsedWsUrl = new URL(bootstrap.wsUrl);
      const apiKey = parsedWsUrl.searchParams.get('key') ?? '';
      sessionApiKey = apiKey;
      parsedWsUrl.searchParams.delete('key');

      // 4. Initialize 24kHz playback AudioContext + queue and 16kHz AudioWorklet capture pipeline.
      this.playbackAudioCtx = this.createAudioContext({ sampleRate: GEMINI_LIVE_PCM_OUTPUT_RATE });
      await this.playbackAudioCtx.resume?.();
      this.playbackQueue = new Pcm24kPlaybackQueue(this.playbackAudioCtx, GEMINI_LIVE_PCM_OUTPUT_RATE, () => {
        this.updateLevels({ output: 0 });
      });

      await this.startAudioWorkletCapture(stream);

      // 5. Connect GeminiLiveClient using bootstrap WS URL (with ?key= scrubbed from all errors).
      const client = new GeminiLiveClient({
        provider: bootstrap.provider,
        apiKey,
        baseUrl: parsedWsUrl.toString(),
        model: bootstrap.model,
        ...(bootstrap.vertexProject ? { vertexProject: bootstrap.vertexProject } : {}),
        ...(bootstrap.vertexRegion ? { vertexRegion: bootstrap.vertexRegion } : {}),
        settings: bootstrap.settings,
        systemInstruction: bootstrap.systemInstruction,
        tools: bootstrap.voiceDeclarations,
        customVocabulary: bootstrap.customVocabulary,
        todayUsedSeconds: bootstrap.usage.usedSeconds,
        webSocketFactory: this.webSocketFactory,
        now: this.now,
        isExternalPlaybackActive: () => this.playbackQueue?.isPlaying() ?? false,
        onEvent: event => this.handleLiveClientEvent(event),
        onToolCall: (call, signal) => this.handleLiveToolCall(call, signal),
        onRecordUsage: async (deltaSeconds, sessionTotalSeconds) => {
          await this.sendBackgroundMessage({
            action: 'voiceRecordUsage',
            payload: { deltaSeconds, sessionTotalSeconds }
          });
        }
      });

      this.liveClient = client;
      await client.connect();
      if (this.liveClient !== client) {
        return { ok: false, error: 'Voice session ended before becoming active.' };
      }
      return { ok: true, mode: 'live' };
    } catch (error: unknown) {
      const knownSecrets = sessionApiKey ? [sessionApiKey] : [];
      const safeErr = scrubVoiceSecrets(error instanceof Error ? error.message : 'Voice session failed to start.', knownSecrets);
      const failedSessionId = this.sessionId;
      this.liveClient = null;
      this.sessionId = null;
      await this.cleanupSessionResources();
      if (failedSessionId && !this.stopping) {
        await this.sendBackgroundMessage({
          action: 'stopVoice',
          payload: { sessionId: failedSessionId, reason: 'error' }
        });
      }
      this.setState('error');
      this.emit({ type: 'error', message: safeErr });
      return { ok: false, error: safeErr };
    } finally {
      this.starting = false;
    }
  }

  async stopLiveSession(reason: VoiceEndReason = 'user'): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    try {
      const activeSessionId = this.sessionId;
      const client = this.liveClient;
      this.liveClient = null;
      if (client) {
        await client.close(reason);
      }
      await this.cleanupSessionResources();
      if (activeSessionId) {
        await this.sendBackgroundMessage({
          action: 'stopVoice',
          payload: { sessionId: activeSessionId, reason }
        });
      }
      this.sessionId = null;
      this.setState('ended');
    } finally {
      this.stopping = false;
    }
  }

  setMuted(muted: boolean): void {
    this.liveClient?.setMuted(muted);
    this.captureWorkletNode?.port.postMessage({ type: 'setMuted', muted });
    if (muted) {
      this.updateLevels({ input: 0, rms: 0, dbfs: -120 });
    }
  }

  sendTypedTurn(text: string): boolean {
    const sent = this.liveClient?.sendText(text) ?? false;
    if (sent && this.playbackQueue?.isPlaying()) {
      this.playbackQueue.flush();
      this.updateLevels({ output: 0 });
    }
    return sent;
  }

  /** Starts Web Speech dictation fallback (0 WebSockets). */
  startDictation(callbacks?: {
    readonly lang?: string;
    readonly onInterim?: (text: string) => void;
    readonly onFinal?: (text: string) => void;
    readonly onError?: (error: string) => void;
    readonly onEnd?: (finalText: string) => void;
  }): { readonly ok: boolean; readonly error?: string } {
    const res = this.dictation.start(
      {
        onStart: () => this.setState('listening'),
        onInterim: text => {
          this.emit({ type: 'dictation', text, isFinal: false });
          callbacks?.onInterim?.(text);
        },
        onFinal: text => {
          this.emit({ type: 'dictation', text, isFinal: true });
          callbacks?.onFinal?.(text);
        },
        onError: err => {
          if (err === 'aborted') {
            return;
          }
          this.setState('error');
          if (err === 'not-allowed' || err === 'service-not-allowed') {
            // Side panels cannot show Chrome's mic prompt, so point the user at mic-permission.html.
            this.emit({ type: 'micPermissionRequired', tabOpened: false, message: t('voice.dictationMicBlocked') });
          } else {
            this.emit({ type: 'error', message: dictationErrorMessage(err) });
          }
          callbacks?.onError?.(err);
        },
        onEnd: finalText => {
          this.setState('idle');
          callbacks?.onEnd?.(finalText);
        }
      },
      callbacks?.lang
    );

    if (!res.ok) {
      return { ok: false, error: res.message };
    }
    return { ok: true };
  }

  stopDictation(): void {
    this.dictation.stop();
  }

  private lastGoogleTtsPlaybackId: string | null = null;
  private lastGoogleTtsChunks: Array<{ pcm16Base64: string; sampleRate: number }> = [];
  private lastOnDeviceTtsPlaybackId: string | null = null;
  private lastOnDeviceTtsChunks: string[] = [];

  private startOnDevicePlayback(playbackId: string, chunks: readonly string[]): void {
    this.webSpeechTts.setRate(this.ttsRate);
    const res = this.webSpeechTts.speak(chunks, {
      callbacks: {
        onStart: () => {
          this.emit({ type: 'ttsState', playbackId, status: 'playing', engine: 'ondevice' });
        },
        onEnd: () => {
          if (this.activeTtsPlaybackId === playbackId) {
            this.activeTtsPlaybackId = null;
            this.activeTtsEngine = null;
            this.ttsPaused = false;
          }
          this.emit({ type: 'ttsState', playbackId, status: 'ended', engine: 'ondevice' });
        },
        onError: err => {
          if (this.activeTtsPlaybackId === playbackId) {
            this.activeTtsPlaybackId = null;
            this.activeTtsEngine = null;
            this.lastOnDeviceTtsPlaybackId = null;
            this.lastOnDeviceTtsChunks = [];
            this.ttsPaused = false;
          }
          this.emit({ type: 'ttsState', playbackId, status: 'error', engine: 'ondevice', error: err });
        }
      }
    });
    if (!res.ok) {
      if (this.activeTtsPlaybackId === playbackId) {
        this.activeTtsPlaybackId = null;
        this.activeTtsEngine = null;
        this.lastOnDeviceTtsPlaybackId = null;
        this.lastOnDeviceTtsChunks = [];
        this.ttsPaused = false;
      }
      this.emit({
        type: 'ttsState',
        playbackId,
        status: 'error',
        engine: 'ondevice',
        error: res.message
      });
      return;
    }
    // By the Web Speech spec cancel() keeps the paused state, so a new reading must lift an earlier pause.
    this.webSpeechTts.resume();
  }

  /** Stops any active Side Panel TTS playback (Gemini 24kHz audio or Web Speech synthesis). */
  stopTtsPlayback(): void {
    this.ttsPlaybackQueue?.flush();
    this.webSpeechTts.stop();
    const id = this.activeTtsPlaybackId ?? this.lastGoogleTtsPlaybackId ?? this.lastOnDeviceTtsPlaybackId ?? undefined;
    this.activeTtsPlaybackId = null;
    this.activeTtsEngine = null;
    this.lastGoogleTtsPlaybackId = null;
    this.lastGoogleTtsChunks = [];
    this.lastOnDeviceTtsPlaybackId = null;
    this.lastOnDeviceTtsChunks = [];
    this.ttsSynthesisDone = false;
    this.ttsPaused = false;
    this.emit({ type: 'ttsState', playbackId: id, status: 'stopped' });
  }

  pauseTtsPlayback(): void {
    if (this.activeTtsEngine === 'ondevice') {
      this.ttsPaused = true;
      this.webSpeechTts.pause();
      this.emit({ type: 'ttsState', playbackId: this.activeTtsPlaybackId ?? undefined, status: 'paused', engine: 'ondevice' });
      return;
    }
    if (this.activeTtsEngine === 'google') {
      this.ttsPaused = true;
      void this.ttsAudioCtx?.suspend?.();
      this.emit({ type: 'ttsState', playbackId: this.activeTtsPlaybackId ?? undefined, status: 'paused', engine: 'google' });
    }
  }

  /** The user spoke over the read-aloud player: pause it, so one click resumes. No-op when nothing plays. */
  private pauseTtsForBargeIn(): void {
    if (!this.ttsPaused) {
      this.pauseTtsPlayback();
    }
  }

  resumeTtsPlayback(): void {
    const wasPaused = this.ttsPaused;
    this.ttsPaused = false;
    if (this.activeTtsEngine === 'ondevice') {
      this.webSpeechTts.resume();
      this.emit({ type: 'ttsState', playbackId: this.activeTtsPlaybackId ?? undefined, status: 'playing', engine: 'ondevice' });
      return;
    }
    if (this.activeTtsEngine === 'google' && (this.ttsAudioCtx || wasPaused)) {
      void this.ttsAudioCtx?.resume?.();
      this.emit({ type: 'ttsState', playbackId: this.activeTtsPlaybackId ?? undefined, status: 'playing', engine: 'google' });
      return;
    }
    // Replay retained Google TTS audio if playback ended naturally and user clicks Play again.
    if (!this.activeTtsPlaybackId && this.lastGoogleTtsPlaybackId && this.lastGoogleTtsChunks.length > 0) {
      const replayId = this.lastGoogleTtsPlaybackId;
      const firstSampleRate = this.lastGoogleTtsChunks[0]?.sampleRate || GEMINI_LIVE_PCM_OUTPUT_RATE;
      if (!this.ttsAudioCtx) {
        this.ttsAudioCtx = this.createAudioContext({ sampleRate: firstSampleRate });
        this.ttsPlaybackQueue = new Pcm24kPlaybackQueue(this.ttsAudioCtx, firstSampleRate, () => {
          if (this.activeTtsPlaybackId) {
            this.completeGoogleTtsIfDrained(this.activeTtsPlaybackId);
          }
        });
      }
      this.ttsPlaybackQueue?.setPlaybackRate(this.ttsRate);
      this.activeTtsPlaybackId = replayId;
      this.activeTtsEngine = 'google';
      this.ttsSynthesisDone = true;
      void this.ttsAudioCtx.resume?.();
      for (const chunk of this.lastGoogleTtsChunks) {
        this.ttsPlaybackQueue?.enqueueBase64(chunk.pcm16Base64, chunk.sampleRate);
      }
      this.emit({ type: 'ttsState', playbackId: replayId, status: 'playing', engine: 'google' });
      return;
    }
    // Replay retained on-device TTS chunks if playback ended naturally and user clicks Play again.
    if (!this.activeTtsPlaybackId && this.lastOnDeviceTtsPlaybackId && this.lastOnDeviceTtsChunks.length > 0) {
      const replayId = this.lastOnDeviceTtsPlaybackId;
      this.activeTtsPlaybackId = replayId;
      this.activeTtsEngine = 'ondevice';
      this.ttsPaused = false;
      this.webSpeechTts.stop();
      this.startOnDevicePlayback(replayId, this.lastOnDeviceTtsChunks);
    }
  }

  setTtsRate(rate: number): void {
    const clamped = Number.isFinite(rate) ? Math.min(2.0, Math.max(0.5, rate)) : 1;
    this.ttsRate = clamped;
    this.webSpeechTts.setRate(clamped);
    this.ttsPlaybackQueue?.setPlaybackRate(clamped);
  }

  private completeGoogleTtsIfDrained(playbackId: string): void {
    if (
      this.activeTtsPlaybackId === playbackId
      && this.activeTtsEngine === 'google'
      && this.ttsSynthesisDone
      && !this.ttsPlaybackQueue?.isPlaying()
    ) {
      this.activeTtsPlaybackId = null;
      this.activeTtsEngine = null;
      this.ttsSynthesisDone = false;
      this.ttsPaused = false;
      this.emit({ type: 'ttsState', playbackId, status: 'ended', engine: 'google' });
    }
  }

  /** Processes runtime broadcast events from background or mic-permission tab (also exposed for direct testing). */
  handleRuntimeEvent(event: unknown): void {
    if (!isVoiceRuntimeEvent(event)) {
      return;
    }

    switch (event.action) {
      case 'micPermissionResult': {
        if (event.granted && this.pendingMicGrant) {
          this.pendingMicGrant = false;
          const retryOptions = this.pendingRetryOptions;
          this.pendingRetryOptions = undefined;
          void this.startLiveSession(retryOptions);
        }
        break;
      }
      case 'voiceBriefing': {
        if (this.sessionId && event.sessionId === this.sessionId && this.liveClient) {
          if (event.kind === 'agent answer' || event.kind === 'agent ended') {
            this.liveClient.setHandOffRunning(false);
          }
          this.liveClient.sendBriefing(event.kind, event.payload, event.scheduling);
        }
        break;
      }
      case 'ttsPlaybackStarted': {
        this.activeTtsPlaybackId = event.playbackId;
        this.activeTtsEngine = event.engine;
        this.lastGoogleTtsPlaybackId = event.engine === 'google' ? event.playbackId : null;
        this.lastGoogleTtsChunks = [];
        this.lastOnDeviceTtsPlaybackId = null;
        this.lastOnDeviceTtsChunks = [];
        this.ttsSynthesisDone = false;
        this.ttsPaused = false;
        this.ttsStartedAt = this.now();
        this.ttsPlaybackQueue?.flush();
        this.webSpeechTts.stop();
        if (event.engine === 'google') {
          void this.ttsAudioCtx?.resume?.();
        }
        this.emit({
          type: 'ttsState',
          playbackId: event.playbackId,
          status: 'started',
          title: event.title,
          engine: event.engine
        });

        if (event.engine === 'ondevice') {
          const chunks = event.chunks && event.chunks.length > 0 ? event.chunks : event.text ? [event.text] : [];
          if (chunks.length > 0) {
            this.lastOnDeviceTtsPlaybackId = event.playbackId;
            this.lastOnDeviceTtsChunks = [...chunks];
            this.startOnDevicePlayback(event.playbackId, this.lastOnDeviceTtsChunks);
          }
        }
        break;
      }
      case 'ttsAudioChunk': {
        if (this.activeTtsPlaybackId !== event.playbackId) {
          return;
        }
        if (!this.ttsAudioCtx) {
          const sampleRate = event.chunk.sampleRate || GEMINI_LIVE_PCM_OUTPUT_RATE;
          this.ttsAudioCtx = this.createAudioContext({ sampleRate });
          this.ttsPlaybackQueue = new Pcm24kPlaybackQueue(this.ttsAudioCtx, sampleRate, () => {
            if (this.activeTtsPlaybackId) {
              this.completeGoogleTtsIfDrained(this.activeTtsPlaybackId);
            }
          });
          this.ttsPlaybackQueue.setPlaybackRate(this.ttsRate);
          if (this.ttsPaused) {
            void this.ttsAudioCtx.suspend?.();
          }
        }
        if (!this.ttsPaused) {
          void this.ttsAudioCtx.resume?.();
        }
        this.lastGoogleTtsChunks.push({
          pcm16Base64: event.chunk.pcm16Base64,
          sampleRate: event.chunk.sampleRate || GEMINI_LIVE_PCM_OUTPUT_RATE
        });
        this.ttsPlaybackQueue?.enqueueBase64(event.chunk.pcm16Base64, event.chunk.sampleRate);
        if (!this.ttsPaused) {
          this.emit({ type: 'ttsState', playbackId: event.playbackId, status: 'playing', engine: 'google' });
        }
        break;
      }
      case 'ttsPlaybackDone': {
        if (this.activeTtsPlaybackId === event.playbackId) {
          this.ttsSynthesisDone = true;
          if (this.activeTtsEngine === 'google') {
            this.completeGoogleTtsIfDrained(event.playbackId);
          } else if (!this.ttsPlaybackQueue?.isPlaying()) {
            const engine = this.activeTtsEngine ?? 'google';
            this.activeTtsPlaybackId = null;
            this.activeTtsEngine = null;
            this.ttsSynthesisDone = false;
            this.ttsPaused = false;
            this.emit({ type: 'ttsState', playbackId: event.playbackId, status: 'ended', engine });
          }
        }
        break;
      }
      case 'ttsPlaybackError': {
        if (this.activeTtsPlaybackId === event.playbackId || !event.playbackId) {
          this.ttsPlaybackQueue?.flush();
          this.webSpeechTts.stop();
          this.activeTtsPlaybackId = null;
          this.activeTtsEngine = null;
          this.lastGoogleTtsPlaybackId = null;
          this.lastGoogleTtsChunks = [];
          this.lastOnDeviceTtsPlaybackId = null;
          this.lastOnDeviceTtsChunks = [];
          this.ttsSynthesisDone = false;
          this.ttsPaused = false;
        }
        this.emit({ type: 'ttsState', playbackId: event.playbackId, status: 'error', error: event.error });
        break;
      }
      case 'ttsPlaybackStopped': {
        if (!event.playbackId || event.playbackId === this.activeTtsPlaybackId) {
          this.stopTtsPlayback();
        }
        break;
      }
    }
  }

  async dispose(): Promise<void> {
    this.detachRuntimeListeners();
    this.dictation.abort();
    this.stopTtsPlayback();
    this.ttsPaused = false;
    if (this.ttsAudioCtx) {
      const ctx = this.ttsAudioCtx;
      this.ttsAudioCtx = null;
      this.ttsPlaybackQueue = null;
      try {
        await ctx.close();
      } catch {
        // Ignore close errors.
      }
    }
    await this.stopLiveSession('user');
  }

  private async startAudioWorkletCapture(stream: VoiceMediaStreamLike): Promise<void> {
    const audioCtx = this.createAudioContext();
    this.captureAudioCtx = audioCtx;
    await audioCtx.resume?.();

    const workletUrl = this.chromeApi?.runtime?.getURL?.(VOICE_WORKLET_MODULE_PATH) ?? VOICE_WORKLET_MODULE_PATH;
    if (!audioCtx.audioWorklet || typeof audioCtx.audioWorklet.addModule !== 'function') {
      throw new Error('AudioWorklet is unavailable in this browser context.');
    }
    await audioCtx.audioWorklet.addModule(workletUrl);

    const source = audioCtx.createMediaStreamSource(stream);
    const workletNode = this.createWorkletNode(audioCtx, VOICE_WORKLET_PROCESSOR_NAME);

    workletNode.port.onmessage = event => {
      const data = event.data as
        | { type?: string; buffer?: ArrayBuffer; peak?: number; rms?: number; dbfs?: number }
        | ArrayBuffer
        | undefined;
      if (!data) {
        return;
      }
      if (data instanceof ArrayBuffer) {
        this.liveClient?.sendAudioChunk(new Uint8Array(data));
        return;
      }
      if (data.type === 'pcm' && data.buffer instanceof ArrayBuffer) {
        this.updateLevels({
          input: typeof data.peak === 'number' ? data.peak : 0,
          rms: typeof data.rms === 'number' ? data.rms : 0,
          dbfs: typeof data.dbfs === 'number' ? data.dbfs : -120
        });
        this.liveClient?.sendAudioChunk(new Uint8Array(data.buffer));
      }
    };

    source.connect(workletNode);
    // Route worklet through a 0-gain sink to audioCtx.destination so Chromium's Web Audio pull graph drives process().
    if (typeof audioCtx.createGain === 'function') {
      const silenceGain = audioCtx.createGain();
      silenceGain.gain.value = 0;
      workletNode.connect(silenceGain);
      silenceGain.connect(audioCtx.destination);
      this.captureSilenceGain = silenceGain;
    } else {
      workletNode.connect(audioCtx.destination);
    }
    this.captureSourceNode = source;
    this.captureWorkletNode = workletNode;
  }

  private handleLiveClientEvent(event: GeminiLiveEvent): void {
    switch (event.type) {
      case 'state':
        this.setState(event.state);
        break;
      case 'audio': {
        this.noteModelReply();
        let maxPeak = 0;
        for (const chunkBase64 of event.chunksBase64) {
          const peak = this.playbackQueue?.enqueueBase64(chunkBase64, GEMINI_LIVE_PCM_OUTPUT_RATE) ?? 0;
          if (peak > maxPeak) {
            maxPeak = peak;
          }
        }
        this.updateLevels({ output: maxPeak });
        break;
      }
      case 'interrupted': {
        if (this.heard.replying) {
          this.keepTurn(this.heard.words);
        }
        // The cut-off turn still sends its 'turnComplete', which must not drop the words that cut it off.
        this.heard = {
          words: this.heard.replying ? this.heard.duringReply : this.heard.words,
          duringReply: '',
          replying: false,
          cutOff: true
        };
        // Instant barge-in flush: immediately stop all queued 24kHz AudioBufferSourceNodes!
        this.playbackQueue?.flush();
        this.updateLevels({ output: 0 });
        this.pauseTtsForBargeIn();
        break;
      }
      case 'turnComplete':
        if (!this.heard.cutOff) {
          this.keepTurn(`${this.heard.words}${this.heard.duringReply}`);
        }
        this.heard = { words: this.heard.cutOff ? this.heard.words : '', duringReply: '', replying: false, cutOff: false };
        break;
      case 'toolCall':
        this.noteModelReply();
        break;
      case 'inputTranscription':
        this.heard[this.heard.replying ? 'duringReply' : 'words'] += event.transcription.text;
        // The model's turn is usually over while the player reads, so a cut-in often comes without 'interrupted'.
        if (event.transcription.text.trim() && this.now() - this.ttsStartedAt >= TTS_BARGE_IN_GRACE_MS) {
          this.pauseTtsForBargeIn();
        }
        this.emit({
          type: 'transcript',
          speaker: 'user',
          text: event.transcription.text,
          finished: event.transcription.finished
        });
        break;
      case 'outputTranscription':
        this.noteModelReply();
        this.replyWords += event.transcription.text;
        this.emit({
          type: 'transcript',
          speaker: 'assistant',
          text: event.transcription.text,
          finished: event.transcription.finished
        });
        break;
      case 'error':
        this.emit({ type: 'error', message: event.message });
        break;
      case 'ended': {
        const endedSessionId = this.sessionId;
        this.liveClient = null;
        this.sessionId = null;
        void this.cleanupSessionResources();
        if (!this.stopping && endedSessionId) {
          void this.sendBackgroundMessage({
            action: 'stopVoice',
            payload: { sessionId: endedSessionId, reason: event.reason }
          });
        }
        this.emit({ type: 'ended', reason: event.reason, ...(event.detail ? { detail: event.detail } : {}) });
        break;
      }
      default:
        break;
    }
  }

  private keepTurn(userWords: string): void {
    const said: VoiceTurn[] = [
      { speaker: 'user', text: userWords.trim() },
      // Its end, where a question is.
      { speaker: 'assistant', text: this.replyWords.trim() }
    ];
    this.replyWords = '';
    this.earlierTurns = [
      ...this.earlierTurns,
      ...said.filter(turn => turn.text).map(turn => ({ ...turn, text: turn.text.slice(-EARLIER_TURN_MAX_CHARS) }))
    ].slice(-EARLIER_TURNS_KEPT);
  }

  private noteModelReply(): void {
    this.heard.replying = true;
    this.heard.cutOff = false;
  }

  private async handleLiveToolCall(
    call: LiveFunctionCall,
    signal: AbortSignal
  ): Promise<{
    readonly response: Record<string, unknown>;
    readonly scheduling: 'INTERRUPT' | 'WHEN_IDLE' | 'SILENT';
    readonly isEndTool?: boolean;
    readonly handOffStarted?: boolean;
  }> {
    if (signal.aborted) {
      throw new DOMException('Voice tool call aborted.', 'AbortError');
    }

    const handsOff = call.name === 'hand_off_to_agent';
    const heardWords = handsOff ? `${this.heard.words}${this.heard.duringReply}`.trim() : '';
    const res = await this.sendBackgroundMessage<VoiceToolDispatchResponse>({
      action: 'voiceDispatchTool',
      payload: {
        sessionId: this.sessionId ?? '',
        callId: call.id,
        name: call.name,
        args: call.args,
        tabId: this.tabId,
        ...(heardWords ? { heardWords } : {}),
        ...(handsOff && this.earlierTurns.length > 0 ? { earlierTurns: this.earlierTurns } : {})
      }
    });

    if (signal.aborted) {
      throw new DOMException('Voice tool call aborted.', 'AbortError');
    }

    if (!res.success || !res.data) {
      return {
        response: {
          status: 'failed',
          spokenResult: scrubVoiceSecrets(res.error || `Tool '${call.name}' failed.`)
        },
        scheduling: 'WHEN_IDLE'
      };
    }

    const data = res.data;
    const responseObj: Record<string, unknown> = data.responsePayload
      ? { ...data.responsePayload, spokenResult: data.spokenResult }
      : {
          status: data.isError ? 'failed' : 'done',
          spokenResult: data.spokenResult
        };

    return {
      response: responseObj,
      scheduling: data.scheduling,
      isEndTool: call.name === 'end',
      handOffStarted: call.name === 'hand_off_to_agent' && !data.isError && data.scheduling === 'SILENT'
    };
  }

  private async maybeOpenMicPermissionTab(options?: {
    readonly tabId?: number;
    readonly fallbackToDictation?: boolean;
    readonly onDictationResult?: (text: string, isFinal: boolean) => void;
  }): Promise<boolean> {
    if (!this.autoOpenMicPermissionTab) {
      return false;
    }
    this.pendingMicGrant = true;
    this.pendingRetryOptions = options;

    // Prefer background helper (reuses existing open mic-permission tab); fall back to chrome.tabs.create.
    const bgRes = await this.sendBackgroundMessage<{ opened: boolean }>({
      action: 'voiceOpenMicPermission'
    });
    if (bgRes.success && bgRes.data?.opened) {
      return true;
    }

    if (this.chromeApi?.tabs?.create && this.chromeApi.runtime?.getURL) {
      try {
        await this.chromeApi.tabs.create({
          url: this.chromeApi.runtime.getURL(VOICE_MIC_PERMISSION_PATH),
          active: true
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private async sendBackgroundMessage<T>(message: unknown): Promise<VoiceRuntimeMessageEnvelope<T>> {
    const sendMessage = this.chromeApi?.runtime?.sendMessage;
    if (typeof sendMessage !== 'function') {
      return { success: false, error: 'Extension runtime messaging is unavailable.' };
    }
    try {
      const raw = await sendMessage(message);
      if (typeof raw === 'object' && raw !== null && 'success' in raw) {
        return raw as VoiceRuntimeMessageEnvelope<T>;
      }
      return { success: false, error: 'Invalid response from extension background.' };
    } catch (error: unknown) {
      return {
        success: false,
        error: scrubVoiceSecrets(error instanceof Error ? error.message : 'Background messaging failed.')
      };
    }
  }

  private teardownCaptureMedia(): void {
    if (this.captureWorkletNode) {
      this.captureWorkletNode.port.onmessage = null;
      try {
        this.captureWorkletNode.port.postMessage({ type: 'stop' });
      } catch {
        // Ignore postMessage errors on closed ports.
      }
      try {
        this.captureWorkletNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.captureWorkletNode = null;
    }

    if (this.captureSilenceGain) {
      try {
        this.captureSilenceGain.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.captureSilenceGain = null;
    }

    if (this.captureSourceNode) {
      try {
        this.captureSourceNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.captureSourceNode = null;
    }

    if (this.captureStream) {
      for (const track of this.captureStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors.
        }
      }
      this.captureStream = null;
    }
  }

  private async cleanupSessionResources(): Promise<void> {
    this.teardownCaptureMedia();
    this.playbackQueue?.flush();
    this.playbackQueue = null;
    this.updateLevels({ input: 0, output: 0, rms: 0, dbfs: -120 });

    if (this.captureAudioCtx) {
      const ctx = this.captureAudioCtx;
      this.captureAudioCtx = null;
      try {
        await ctx.close();
      } catch {
        // Ignore AudioContext close errors.
      }
    }
    if (this.playbackAudioCtx) {
      const ctx = this.playbackAudioCtx;
      this.playbackAudioCtx = null;
      try {
        await ctx.close();
      } catch {
        // Ignore AudioContext close errors.
      }
    }
  }

  private attachRuntimeListeners(): void {
    const onMessage = this.chromeApi?.runtime?.onMessage;
    if (onMessage && !this.runtimeListener) {
      this.runtimeListener = (msg: unknown) => {
        this.handleRuntimeEvent(msg);
      };
      onMessage.addListener(this.runtimeListener);
    }

    if (typeof BroadcastChannel === 'function' && !this.broadcastChannel) {
      try {
        const channel = new BroadcastChannel(VOICE_MIC_PERMISSION_CHANNEL);
        channel.onmessage = event => {
          this.handleRuntimeEvent(event.data);
        };
        this.broadcastChannel = channel;
      } catch {
        // Ignore restricted BroadcastChannel environments.
      }
    }
  }

  private detachRuntimeListeners(): void {
    const onMessage = this.chromeApi?.runtime?.onMessage;
    if (onMessage && this.runtimeListener) {
      onMessage.removeListener(this.runtimeListener);
      this.runtimeListener = null;
    }
    if (this.broadcastChannel) {
      this.broadcastChannel.onmessage = null;
      this.broadcastChannel.close();
      this.broadcastChannel = null;
    }
  }

  private setState(next: VoiceSessionState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    this.emit({ type: 'state', state: next, ringState: mapVoiceStateToRingState(next) });
  }

  private updateLevels(patch: Partial<VoiceLevelSnapshot>): void {
    this.levels = {
      ...this.levels,
      ...patch
    };
    this.emit({ type: 'levels', levels: this.levels });
  }

  private emit(event: VoiceControllerEvent): void {
    if (!this.onEvent) {
      return;
    }
    try {
      this.onEvent(event);
    } catch {
      // Listener errors must never destabilize voice playback/capture.
    }
  }
}
