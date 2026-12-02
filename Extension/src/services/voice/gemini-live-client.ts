// Gemini Live (gemini-3.8-live) bidirectional WebSocket client with setup handshake,
// 16kHz PCM16 upload, 24kHz audio + transcription events, barge-in interruption,
// toolCall / toolCallCancellation with 1.5s/turnComplete hold, goAway + resumption reconnect,
// cost guards (20s idle / 15m session / 30m daily), and strict ?key= secret scrubbing.
// Layer: services (zero DOM dependencies, zero .then() chains).

import type {
  LiveFunctionCall,
  LiveServerMessage,
  LiveToolResponseItem,
  LiveTranscription,
  LiveUsage,
  VoiceBriefingKind,
  VoiceEndReason,
  VoiceProviderId,
  VoiceScheduling,
  VoiceSessionState,
  VoiceSettings,
  VoiceToolDefinition
} from '@/shared/types/voice';
import {
  buildGeminiLiveModelName,
  buildGeminiLiveWebSocketUrl,
  classifyLiveClose,
  decodeLiveServerFrame,
  encodeLiveAudioFrame,
  encodeLiveAudioStreamEndFrame,
  encodeLiveBriefingFrame,
  encodeLiveClientContentFrame,
  encodeLiveSetupFrame,
  encodeLiveTextFrame,
  encodeLiveToolResponseFrame,
  isLiveServerMessageEmpty,
  scrubVoiceSecrets
} from '@/shared/voice/live-protocol';
import {
  clampVoiceIdleTimeout,
  clampVoiceLimitMinutes,
  DEFAULT_VOICE_DAILY_LIMIT_MINUTES,
  DEFAULT_VOICE_SESSION_LIMIT_MINUTES,
  normalizeVoiceSettings,
  VOICE_LIMIT_GRACE_MS,
  VOICE_RESUMPTION_WINDOW_MS,
  VOICE_USAGE_FLUSH_INTERVAL_MS,
  VOICE_USAGE_MAX_TICK_DELTA_SECONDS
} from '@/shared/voice/voice-settings';

export const LIVE_CONNECT_TIMEOUT_MS = 20_000;
export const LIVE_TOOL_RESPONSE_HOLD_MS = 1_500;
export const LIVE_TICK_INTERVAL_MS = 100;
export const LIVE_GOODBYE_MIN_MS = 500;
export const LIVE_GOODBYE_MAX_MS = 8_000;
export const LIVE_MAX_RECONNECT_ATTEMPTS = 3;
export const LIVE_SPEECH_PEAK_THRESHOLD = 512;
export const LIVE_SPEECH_RMS_DBFS_THRESHOLD = -42;
export const LIVE_SPEECH_HOLD_MS = 1_500;

/** Detects whether a little-endian Int16 PCM frame carries speech energy above background silence. */
export function detectPcm16Speech(pcm16Bytes: Uint8Array): boolean {
  const sampleCount = Math.floor(pcm16Bytes.byteLength / 2);
  if (sampleCount === 0) {
    return false;
  }
  const view = new DataView(pcm16Bytes.buffer, pcm16Bytes.byteOffset, sampleCount * 2);
  let maxAbs = 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true);
    const abs = sample < 0 ? -sample : sample;
    if (abs > maxAbs) {
      maxAbs = abs;
    }
    sumSq += sample * sample;
  }
  if (maxAbs >= LIVE_SPEECH_PEAK_THRESHOLD) {
    return true;
  }
  const rmsNorm = Math.sqrt(sumSq / sampleCount) / 32_768;
  if (rmsNorm <= 0) {
    return false;
  }
  return 20 * Math.log10(rmsNorm) > LIVE_SPEECH_RMS_DBFS_THRESHOLD;
}

export interface LiveWebSocketLike {
  readonly readyState: number;
  binaryType?: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason?: string; wasClean?: boolean }) => void) | null;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type LiveWebSocketFactory = (url: string) => LiveWebSocketLike;

export interface LiveToolCallResult {
  readonly response: Record<string, unknown>;
  readonly scheduling?: VoiceScheduling;
  readonly isEndTool?: boolean;
  readonly handOffStarted?: boolean;
}

export type LiveToolCallHandler = (call: LiveFunctionCall, signal: AbortSignal) => Promise<LiveToolCallResult>;

export type GeminiLiveEvent =
  | { readonly type: 'state'; readonly state: VoiceSessionState; readonly previous: VoiceSessionState }
  | { readonly type: 'setupComplete'; readonly generation: number }
  | { readonly type: 'audio'; readonly chunksBase64: readonly string[] }
  | { readonly type: 'inputTranscription'; readonly transcription: LiveTranscription; readonly accumulated: string }
  | { readonly type: 'outputTranscription'; readonly transcription: LiveTranscription; readonly accumulated: string }
  | { readonly type: 'interrupted' }
  | { readonly type: 'turnComplete' }
  | { readonly type: 'toolCall'; readonly call: LiveFunctionCall }
  | { readonly type: 'toolCallCancelled'; readonly ids: readonly string[] }
  | { readonly type: 'goAway'; readonly timeLeftSeconds: number }
  | { readonly type: 'resumptionUpdate'; readonly handle?: string; readonly resumable: boolean }
  | { readonly type: 'usage'; readonly usage: LiveUsage }
  | { readonly type: 'error'; readonly message: string; readonly code?: number }
  | { readonly type: 'ended'; readonly reason: VoiceEndReason; readonly detail?: string };

export interface GeminiLiveClientOptions {
  readonly provider: VoiceProviderId;
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly vertexProject?: string;
  readonly vertexRegion?: string;
  readonly model?: string;
  readonly settings?: Partial<VoiceSettings>;
  readonly systemInstruction?: string;
  readonly tools?: readonly VoiceToolDefinition[];
  readonly customVocabulary?: readonly string[];
  readonly resumptionHandle?: string;
  readonly todayUsedSeconds?: number;
  readonly signal?: AbortSignal;
  readonly webSocketFactory?: LiveWebSocketFactory;
  readonly now?: () => number;
  readonly tickIntervalMs?: number;
  readonly connectTimeoutMs?: number;
  readonly toolResponseHoldMs?: number;
  readonly isExternalPlaybackActive?: () => boolean;
  readonly onEvent?: (event: GeminiLiveEvent) => void;
  readonly onToolCall?: LiveToolCallHandler;
  readonly onRecordUsage?: (deltaSeconds: number, sessionTotalSeconds: number) => Promise<void> | void;
}

interface PendingToolExecution {
  readonly call: LiveFunctionCall;
  readonly controller: AbortController;
  readonly calledAt: number;
  readonly turnAtCall: number;
  completedResult?: LiveToolCallResult;
  cancelled: boolean;
}

const WS_OPEN = 1;

function defaultWebSocketFactory(url: string): LiveWebSocketLike {
  return new WebSocket(url) as unknown as LiveWebSocketLike;
}

export class GeminiLiveClient {
  private readonly provider: VoiceProviderId;
  private readonly apiKey: string;
  private readonly baseUrl?: string;
  private readonly vertexProject?: string;
  private readonly vertexRegion?: string;
  private readonly modelName: string;
  private readonly settings: VoiceSettings;
  private readonly systemInstruction?: string;
  private readonly tools: readonly VoiceToolDefinition[];
  private readonly customVocabulary: readonly string[];
  private readonly webSocketFactory: LiveWebSocketFactory;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly connectTimeoutMs: number;
  private readonly toolResponseHoldMs: number;
  private readonly isExternalPlaybackActive: () => boolean;
  private readonly onEvent?: (event: GeminiLiveEvent) => void;
  private readonly onToolCall?: LiveToolCallHandler;
  private readonly onRecordUsage?: (deltaSeconds: number, sessionTotalSeconds: number) => Promise<void> | void;
  private readonly externalSignal?: AbortSignal;
  private readonly knownSecrets: readonly string[];

  private ws: LiveWebSocketLike | null = null;
  private state: VoiceSessionState = 'idle';
  private setupDone = false;
  private disposed = false;
  private muted = false;
  private modelSpeaking = false;
  private audioStreamActive = false;
  private audioSentThisTurn = false;
  private lastSpeechAt = 0;
  private handOffRunning = false;

  private turnCompleteCount = 0;
  private connectionGeneration = 0;
  private reconnectAttempts = 0;
  private briefingSequence = 0;

  private resumptionHandle?: string;
  private resumptionSavedAt = 0;

  private baseTodayUsedSeconds: number;
  private connectedSeconds = 0;
  private unflushedSeconds = 0;
  private lastUsageTickAt = 0;
  private lastUsageFlushedAt = 0;
  private lastActivityAt = 0;

  private limitReached: 'sessionLimit' | 'dailyLimit' | null = null;
  private limitReachedAt = 0;
  private endRequestedAt: number | null = null;
  private goAwayReconnectAt: number | null = null;

  private inputTranscriptBuffer = '';
  private outputTranscriptBuffer = '';

  private readonly pendingTools = new Map<string, PendingToolExecution>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private setupDeferred: PromiseWithResolvers<void> | null = null;
  private abortListener: (() => void) | null = null;

  constructor(options: GeminiLiveClientOptions) {
    this.provider = options.provider;
    this.apiKey = options.apiKey.trim();
    this.baseUrl = options.baseUrl;
    this.vertexProject = options.vertexProject;
    this.vertexRegion = options.vertexRegion;
    this.modelName = buildGeminiLiveModelName({
      provider: options.provider,
      model: options.model,
      baseUrl: options.baseUrl,
      vertexProject: options.vertexProject,
      vertexRegion: options.vertexRegion
    });
    this.settings = normalizeVoiceSettings(options.settings);
    this.systemInstruction = options.systemInstruction;
    this.tools = options.tools ?? [];
    this.customVocabulary = options.customVocabulary ?? [];
    this.resumptionHandle = options.resumptionHandle?.trim() || undefined;
    if (this.resumptionHandle) {
      this.resumptionSavedAt = (options.now ?? (() => Date.now()))();
    }
    this.baseTodayUsedSeconds = Math.max(0, options.todayUsedSeconds ?? 0);
    this.externalSignal = options.signal;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.now = options.now ?? (() => Date.now());
    this.tickIntervalMs = Math.max(20, Math.trunc(options.tickIntervalMs ?? LIVE_TICK_INTERVAL_MS));
    this.connectTimeoutMs = Math.max(500, Math.trunc(options.connectTimeoutMs ?? LIVE_CONNECT_TIMEOUT_MS));
    this.toolResponseHoldMs = Math.max(0, Math.trunc(options.toolResponseHoldMs ?? LIVE_TOOL_RESPONSE_HOLD_MS));
    this.isExternalPlaybackActive = options.isExternalPlaybackActive ?? (() => false);
    this.onEvent = options.onEvent;
    this.onToolCall = options.onToolCall;
    this.onRecordUsage = options.onRecordUsage;
    this.knownSecrets = this.apiKey ? [this.apiKey] : [];
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  getConnectedSeconds(): number {
    return this.connectedSeconds;
  }

  getTodayUsedSeconds(): number {
    return this.baseTodayUsedSeconds + this.unflushedSeconds;
  }

  getResumptionHandle(): string | undefined {
    if (!this.resumptionHandle) {
      return undefined;
    }
    if (this.now() - this.resumptionSavedAt > VOICE_RESUMPTION_WINDOW_MS) {
      this.resumptionHandle = undefined;
      return undefined;
    }
    return this.resumptionHandle;
  }

  isMuted(): boolean {
    return this.muted;
  }

  isSpeaking(): boolean {
    return this.modelSpeaking || this.isExternalPlaybackActive();
  }

  setHandOffRunning(running: boolean): void {
    this.handOffRunning = running;
    if (running) {
      this.lastActivityAt = this.now();
    }
  }

  setMuted(muted: boolean): void {
    if (this.disposed || this.muted === muted) {
      return;
    }
    this.muted = muted;
    if (muted && this.audioStreamActive) {
      this.sendAudioStreamEnd();
    }
    if (this.setupDone) {
      this.setState(muted ? 'muted' : this.isSpeaking() ? 'speaking' : 'listening');
    }
  }

  async connect(): Promise<void> {
    if (this.disposed) {
      throw new Error('GeminiLiveClient has already been closed.');
    }
    if (this.state === 'connecting' || this.setupDone) {
      return;
    }
    if (this.externalSignal?.aborted) {
      await this.finish('user');
      return;
    }

    // Pre-start daily limit check: NEVER open a WebSocket if daily cap is already exhausted.
    const dailyLimitMinutes = clampVoiceLimitMinutes(this.settings.dailyLimitMinutes, DEFAULT_VOICE_DAILY_LIMIT_MINUTES);
    const dailyLimitSeconds = dailyLimitMinutes > 0 ? dailyLimitMinutes * 60 : null;
    if (dailyLimitSeconds !== null && this.baseTodayUsedSeconds >= dailyLimitSeconds) {
      await this.finish('dailyLimit', 'Daily voice limit reached.');
      return;
    }

    if (this.externalSignal && !this.abortListener) {
      this.abortListener = () => {
        void this.close('user');
      };
      this.externalSignal.addEventListener('abort', this.abortListener, { once: true });
    }

    this.startTickLoop();
    await this.openSocket(this.getResumptionHandle());
  }

  sendAudioChunk(pcm16Bytes: Uint8Array, hasSpeech?: boolean): boolean {
    if (!this.setupDone || this.disposed || this.muted || !this.ws || this.ws.readyState !== WS_OPEN) {
      return false;
    }
    if (pcm16Bytes.byteLength === 0) {
      return false;
    }
    this.audioStreamActive = true;
    const speechDetected = hasSpeech ?? detectPcm16Speech(pcm16Bytes);
    if (speechDetected) {
      const currentNow = this.now();
      this.audioSentThisTurn = true;
      this.lastSpeechAt = currentNow;
      this.lastActivityAt = currentNow;
    }
    this.safeSend(encodeLiveAudioFrame(pcm16Bytes));
    return true;
  }

  sendAudioStreamEnd(): boolean {
    if (!this.setupDone || this.disposed || !this.ws || this.ws.readyState !== WS_OPEN) {
      return false;
    }
    this.audioStreamActive = false;
    this.audioSentThisTurn = false;
    this.lastSpeechAt = 0;
    this.safeSend(encodeLiveAudioStreamEndFrame());
    return true;
  }

  sendText(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || !this.setupDone || this.disposed || !this.ws || this.ws.readyState !== WS_OPEN) {
      return false;
    }
    this.lastActivityAt = this.now();
    this.setState('thinking');
    this.safeSend(encodeLiveTextFrame(trimmed));
    return true;
  }

  sendContextNote(text: string, turnComplete = false): boolean {
    const trimmed = text.trim();
    if (!trimmed || !this.setupDone || this.disposed || !this.ws || this.ws.readyState !== WS_OPEN) {
      return false;
    }
    this.safeSend(encodeLiveClientContentFrame(trimmed, turnComplete));
    return true;
  }

  sendBriefing(kind: VoiceBriefingKind, payload: Record<string, unknown>, scheduling: VoiceScheduling = 'WHEN_IDLE'): boolean {
    if (!this.setupDone || this.disposed || !this.ws || this.ws.readyState !== WS_OPEN) {
      return false;
    }
    this.briefingSequence += 1;
    const effectiveScheduling: VoiceScheduling = scheduling === 'INTERRUPT' && this.isSpeaking() ? 'WHEN_IDLE' : scheduling;
    this.lastActivityAt = this.now();
    this.safeSend(encodeLiveBriefingFrame(this.briefingSequence, kind, payload, effectiveScheduling));
    return true;
  }

  async close(reason: VoiceEndReason = 'user', detail?: string): Promise<void> {
    await this.finish(reason, detail);
  }

  private async openSocket(resumptionHandle?: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.detachSocket(1000, 'Reconnecting');
    this.setupDone = false;
    this.setState('connecting');

    const wsUrl = buildGeminiLiveWebSocketUrl({
      provider: this.provider,
      apiKey: this.apiKey,
      baseUrl: this.baseUrl,
      vertexProject: this.vertexProject,
      vertexRegion: this.vertexRegion
    });

    // Preserve any existing unsettled connect() deferred across pre-setup retries (e.g. 1008 expired resumptionHandle).
    const existingDeferred = this.setupDeferred;
    const deferred = existingDeferred ?? Promise.withResolvers<void>();
    this.setupDeferred = deferred;

    let socket: LiveWebSocketLike;
    try {
      socket = this.webSocketFactory(wsUrl);
    } catch (error: unknown) {
      const safe = this.scrubError(error);
      this.emit({ type: 'error', message: safe });
      // Detach setupDeferred before awaiting finish() so an unattached deferred.promise is never rejected prematurely.
      this.setupDeferred = null;
      await this.finish('error', safe);
      if (existingDeferred) {
        existingDeferred.reject(new Error(safe));
        return;
      }
      throw new Error(safe);
    }

    this.ws = socket;
    if ('binaryType' in socket) {
      socket.binaryType = 'arraybuffer';
    }

    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      if (this.ws === socket && !this.setupDone) {
        const msg = 'Gemini Live connection timed out waiting for setupComplete.';
        this.emit({ type: 'error', message: msg });
        void this.finish('error', msg);
      }
    }, this.connectTimeoutMs);

    const handleUsed = resumptionHandle;

    socket.onopen = () => {
      if (this.ws !== socket || this.disposed) {
        return;
      }
      const setupFrame = encodeLiveSetupFrame({
        model: this.modelName,
        voiceName: this.settings.voiceName,
        systemInstruction: this.systemInstruction,
        tools: this.tools,
        customVocabulary: this.customVocabulary,
        ...(handleUsed ? { resumptionHandle: handleUsed } : {})
      });
      this.safeSend(setupFrame);
    };

    socket.onmessage = event => {
      if (this.ws !== socket || this.disposed) {
        return;
      }
      void this.handleRawMessage(event.data);
    };

    socket.onerror = event => {
      if (this.ws !== socket || this.disposed) {
        return;
      }
      const safe = this.scrubError(event);
      this.emit({ type: 'error', message: safe });
    };

    socket.onclose = event => {
      if (this.ws !== socket) {
        return;
      }
      void this.handleSocketClose(event.code, event.reason ?? '', handleUsed !== undefined);
    };

    return deferred.promise;
  }

  private async handleRawMessage(raw: unknown): Promise<void> {
    let payload: string | ArrayBuffer | Uint8Array | null = null;
    if (typeof raw === 'string' || raw instanceof ArrayBuffer || raw instanceof Uint8Array) {
      payload = raw;
    } else if (typeof Blob !== 'undefined' && raw instanceof Blob) {
      payload = await raw.arrayBuffer();
    }
    if (payload === null) {
      return;
    }

    const msg = decodeLiveServerFrame(payload);
    if (!msg) {
      return;
    }
    if (isLiveServerMessageEmpty(msg)) {
      return;
    }

    this.processServerMessage(msg);
  }

  private processServerMessage(msg: LiveServerMessage): void {
    const currentNow = this.now();

    if (msg.setupComplete) {
      this.clearConnectTimer();
      this.setupDone = true;
      this.reconnectAttempts = 0;
      this.goAwayReconnectAt = null;
      this.lastUsageTickAt = currentNow;
      this.lastUsageFlushedAt = currentNow;
      this.lastActivityAt = currentNow;
      this.setState(this.muted ? 'muted' : 'listening');
      this.emit({ type: 'setupComplete', generation: this.connectionGeneration });
      this.setupDeferred?.resolve();
      this.setupDeferred = null;
    }

    if (msg.resumption) {
      // On Vertex, do not overwrite handle after the first resumed generation.
      const allowSave = this.provider !== 'vertex' || this.connectionGeneration === 0;
      if (allowSave && msg.resumption.resumable && msg.resumption.handle) {
        this.resumptionHandle = msg.resumption.handle;
        this.resumptionSavedAt = currentNow;
      } else if (!msg.resumption.resumable) {
        this.resumptionHandle = undefined;
      }
      this.emit({
        type: 'resumptionUpdate',
        ...(msg.resumption.handle ? { handle: msg.resumption.handle } : {}),
        resumable: msg.resumption.resumable
      });
    }

    if (msg.usage) {
      this.emit({ type: 'usage', usage: msg.usage });
    }

    if (msg.interrupted) {
      this.modelSpeaking = false;
      this.outputTranscriptBuffer = '';
      this.lastActivityAt = currentNow;
      this.emit({ type: 'interrupted' });
      if (this.setupDone) {
        this.setState(this.muted ? 'muted' : 'listening');
      }
    }

    if (msg.inputTranscription) {
      this.lastActivityAt = currentNow;
      this.inputTranscriptBuffer = msg.inputTranscription.finished
        ? `${this.inputTranscriptBuffer}${msg.inputTranscription.text}`.trim()
        : `${this.inputTranscriptBuffer}${msg.inputTranscription.text}`;
      this.emit({
        type: 'inputTranscription',
        transcription: msg.inputTranscription,
        accumulated: this.inputTranscriptBuffer
      });
      if (msg.inputTranscription.finished) {
        this.inputTranscriptBuffer = '';
      }
    }

    if (msg.audioChunksBase64.length > 0) {
      this.modelSpeaking = true;
      this.lastActivityAt = currentNow;
      if (this.setupDone) {
        this.setState('speaking');
      }
      this.emit({ type: 'audio', chunksBase64: msg.audioChunksBase64 });
    }

    if (msg.outputTranscription) {
      this.lastActivityAt = currentNow;
      this.outputTranscriptBuffer = msg.outputTranscription.finished
        ? `${this.outputTranscriptBuffer}${msg.outputTranscription.text}`.trim()
        : `${this.outputTranscriptBuffer}${msg.outputTranscription.text}`;
      this.emit({
        type: 'outputTranscription',
        transcription: msg.outputTranscription,
        accumulated: this.outputTranscriptBuffer
      });
      if (msg.outputTranscription.finished) {
        this.outputTranscriptBuffer = '';
      }
    }

    if (msg.cancelledCalls.length > 0) {
      for (const id of msg.cancelledCalls) {
        const pending = this.pendingTools.get(id);
        if (pending) {
          pending.cancelled = true;
          pending.controller.abort();
          this.pendingTools.delete(id);
        }
      }
      this.emit({ type: 'toolCallCancelled', ids: msg.cancelledCalls });
    }

    if (msg.toolCalls.length > 0) {
      this.lastActivityAt = currentNow;
      if (this.setupDone && !this.modelSpeaking) {
        this.setState('thinking');
      }
      for (const call of msg.toolCalls) {
        this.emit({ type: 'toolCall', call });
        void this.dispatchIncomingToolCall(call);
      }
    }

    if (msg.turnComplete) {
      this.turnCompleteCount += 1;
      this.modelSpeaking = false;
      this.audioStreamActive = false;
      this.audioSentThisTurn = false;
      this.lastSpeechAt = 0;
      this.inputTranscriptBuffer = '';
      this.outputTranscriptBuffer = '';
      this.lastActivityAt = currentNow;
      this.emit({ type: 'turnComplete' });
      this.flushReadyToolResponses();
      if (this.setupDone && this.pendingTools.size === 0) {
        this.setState(this.muted ? 'muted' : 'listening');
      }
    }

    if (msg.goAwaySeconds !== undefined) {
      this.emit({ type: 'goAway', timeLeftSeconds: msg.goAwaySeconds });
      const delayMs = Math.max(0, (msg.goAwaySeconds - 5) * 1_000);
      this.goAwayReconnectAt = currentNow + delayMs;
    }
  }

  private async dispatchIncomingToolCall(call: LiveFunctionCall): Promise<void> {
    if (this.disposed) {
      return;
    }
    const controller = new AbortController();
    const pending: PendingToolExecution = {
      call,
      controller,
      calledAt: this.now(),
      turnAtCall: this.turnCompleteCount,
      cancelled: false
    };
    this.pendingTools.set(call.id, pending);

    if (!this.onToolCall) {
      pending.completedResult = {
        response: {
          status: 'unavailable',
          spokenResult: `Tool '${call.name}' has no active handler.`
        },
        scheduling: 'WHEN_IDLE'
      };
      this.flushReadyToolResponses();
      return;
    }

    try {
      const result = await this.onToolCall(call, controller.signal);
      if (pending.cancelled || controller.signal.aborted || this.disposed) {
        this.pendingTools.delete(call.id);
        return;
      }
      pending.completedResult = result;
      if (result.handOffStarted) {
        this.handOffRunning = true;
      }
      if (result.isEndTool || call.name === 'end') {
        this.endRequestedAt = this.now();
      }
      this.flushReadyToolResponses();
    } catch (error: unknown) {
      if (pending.cancelled || controller.signal.aborted || this.disposed) {
        this.pendingTools.delete(call.id);
        return;
      }
      const safeMessage = this.scrubError(error);
      pending.completedResult = {
        response: {
          status: 'failed',
          spokenResult: safeMessage
        },
        scheduling: 'WHEN_IDLE'
      };
      this.flushReadyToolResponses();
    }
  }

  private flushReadyToolResponses(): void {
    if (!this.setupDone || this.disposed || !this.ws || this.ws.readyState !== WS_OPEN) {
      return;
    }
    const currentNow = this.now();
    const readyItems: LiveToolResponseItem[] = [];
    const sentIds: string[] = [];

    for (const [id, pending] of this.pendingTools.entries()) {
      if (pending.cancelled) {
        this.pendingTools.delete(id);
        continue;
      }
      if (!pending.completedResult) {
        continue;
      }
      const heldEnough = this.turnCompleteCount > pending.turnAtCall || currentNow - pending.calledAt >= this.toolResponseHoldMs;
      if (!heldEnough) {
        continue;
      }
      let scheduling: VoiceScheduling = pending.completedResult.scheduling ?? 'WHEN_IDLE';
      if (scheduling === 'INTERRUPT' && this.isSpeaking()) {
        scheduling = 'WHEN_IDLE';
      }
      readyItems.push({
        id: pending.call.id,
        name: pending.call.name,
        response: pending.completedResult.response,
        scheduling
      });
      sentIds.push(id);
    }

    if (readyItems.length === 0) {
      return;
    }

    for (const id of sentIds) {
      this.pendingTools.delete(id);
    }
    this.lastActivityAt = currentNow;
    this.safeSend(encodeLiveToolResponseFrame(readyItems));
  }

  private async handleSocketClose(code: number, rawReason: string, usedResumptionHandle: boolean): Promise<void> {
    this.clearConnectTimer();
    this.ws = null;
    const wasSetUp = this.setupDone;
    this.setupDone = false;

    if (this.disposed) {
      return;
    }

    const classified = classifyLiveClose(code, rawReason, this.knownSecrets);

    if (classified.isNormal) {
      await this.finish('user');
      return;
    }

    // Drop stale resumption handle when session expired/not found and reconnect fresh.
    if (classified.isSessionGone && usedResumptionHandle) {
      this.resumptionHandle = undefined;
      if (this.reconnectAttempts < LIVE_MAX_RECONNECT_ATTEMPTS) {
        this.reconnectAttempts += 1;
        await this.flushUsage();
        this.connectionGeneration += 1;
        this.scheduleReconnect(undefined);
        return;
      }
    }

    if (classified.isRefusal || (!wasSetUp && !usedResumptionHandle)) {
      const msg = classified.safeReason
        ? `Gemini Live closed (${classified.code}): ${classified.safeReason}`
        : `Gemini Live closed with code ${classified.code}.`;
      this.emit({ type: 'error', message: msg, code: classified.code });
      this.setupDeferred?.reject(new Error(msg));
      this.setupDeferred = null;
      await this.finish('error', msg);
      return;
    }

    // Retryable unexpected disconnect after setup or with valid resumption handle.
    const handle = this.getResumptionHandle();
    if (this.reconnectAttempts < LIVE_MAX_RECONNECT_ATTEMPTS && (handle || classified.isRetryable)) {
      this.reconnectAttempts += 1;
      await this.flushUsage();
      this.connectionGeneration += 1;
      this.scheduleReconnect(handle);
      return;
    }

    const msg = classified.safeReason
      ? `Gemini Live disconnected (${classified.code}): ${classified.safeReason}`
      : `Gemini Live disconnected (${classified.code}).`;
    this.emit({ type: 'error', message: msg, code: classified.code });
    this.setupDeferred?.reject(new Error(msg));
    this.setupDeferred = null;
    await this.finish('error', msg);
  }

  private async reconnectSocket(handle?: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    try {
      await this.openSocket(handle);
    } catch {
      // Error already surfaced via emit & finish in openSocket.
    }
  }

  private scheduleReconnect(handle?: string): void {
    if (this.disposed) {
      return;
    }
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed) {
        return;
      }
      void this.reconnectSocket(handle);
    }, 50);
  }

  private startTickLoop(): void {
    if (this.tickTimer !== null) {
      return;
    }
    this.tickTimer = setInterval(() => {
      void this.onTick();
    }, this.tickIntervalMs);
  }

  private isQuiet(): boolean {
    if (this.audioSentThisTurn && this.lastSpeechAt > 0 && this.now() - this.lastSpeechAt >= LIVE_SPEECH_HOLD_MS) {
      this.audioSentThisTurn = false;
    }
    return !this.isSpeaking() && !this.audioSentThisTurn && this.pendingTools.size === 0;
  }

  private async onTick(): Promise<void> {
    if (this.disposed || !this.setupDone) {
      return;
    }
    const currentNow = this.now();

    // Release any held tool responses whose 1.5s hold elapsed.
    this.flushReadyToolResponses();

    // 1. Meter connected time (clamped to <= 5s per tick to prevent sleep/wake spikes).
    if (this.lastUsageTickAt > 0) {
      const deltaSeconds = Math.min(VOICE_USAGE_MAX_TICK_DELTA_SECONDS, Math.max(0, (currentNow - this.lastUsageTickAt) / 1_000));
      this.connectedSeconds += deltaSeconds;
      this.unflushedSeconds += deltaSeconds;
    }
    this.lastUsageTickAt = currentNow;

    if (currentNow - this.lastUsageFlushedAt >= VOICE_USAGE_FLUSH_INTERVAL_MS) {
      await this.flushUsage();
    }

    // 2. Check model-requested end tool completion.
    if (this.endRequestedAt !== null) {
      const elapsed = currentNow - this.endRequestedAt;
      if ((this.isQuiet() && elapsed >= LIVE_GOODBYE_MIN_MS) || elapsed >= LIVE_GOODBYE_MAX_MS) {
        await this.finish('model');
        return;
      }
    }

    // 3. Check goAway scheduled reconnect or graceful teardown.
    if (this.goAwayReconnectAt !== null && currentNow >= this.goAwayReconnectAt) {
      this.goAwayReconnectAt = null;
      const handle = this.getResumptionHandle();
      if (handle) {
        await this.flushUsage();
        this.connectionGeneration += 1;
        await this.reconnectSocket(handle);
      } else {
        await this.finish('goAway', 'Server requested session close.');
      }
      return;
    }

    // 4. Cost guard: session limit & daily cap with 60s quiet-finish grace.
    const sessionLimitMinutes = clampVoiceLimitMinutes(this.settings.sessionLimitMinutes, DEFAULT_VOICE_SESSION_LIMIT_MINUTES);
    const sessionLimitSeconds = sessionLimitMinutes > 0 ? sessionLimitMinutes * 60 : null;
    const dailyLimitMinutes = clampVoiceLimitMinutes(this.settings.dailyLimitMinutes, DEFAULT_VOICE_DAILY_LIMIT_MINUTES);
    const dailyLimitSeconds = dailyLimitMinutes > 0 ? dailyLimitMinutes * 60 : null;

    if (this.limitReached === null) {
      if (sessionLimitSeconds !== null && this.connectedSeconds >= sessionLimitSeconds) {
        this.limitReached = 'sessionLimit';
        this.limitReachedAt = currentNow;
      } else if (dailyLimitSeconds !== null && this.getTodayUsedSeconds() >= dailyLimitSeconds) {
        this.limitReached = 'dailyLimit';
        this.limitReachedAt = currentNow;
      }
    }

    if (this.limitReached !== null) {
      if (this.isQuiet() || currentNow - this.limitReachedAt >= VOICE_LIMIT_GRACE_MS) {
        await this.finish(
          this.limitReached,
          this.limitReached === 'sessionLimit' ? 'Session time limit reached.' : 'Daily voice limit reached.'
        );
        return;
      }
    }

    // 5. Idle timeout guard (resets while speaking, pending tools, or handing off).
    if (!this.isQuiet() || this.handOffRunning) {
      this.lastActivityAt = currentNow;
    } else {
      const idleTimeoutMs = clampVoiceIdleTimeout(this.settings.idleTimeoutSeconds) * 1_000;
      if (this.lastActivityAt > 0 && currentNow - this.lastActivityAt >= idleTimeoutMs) {
        await this.finish('idle', 'Session ended after inactivity.');
      }
    }
  }

  private async flushUsage(): Promise<void> {
    if (this.unflushedSeconds <= 0) {
      return;
    }
    const delta = this.unflushedSeconds;
    this.unflushedSeconds = 0;
    this.baseTodayUsedSeconds += delta;
    this.lastUsageFlushedAt = this.now();
    if (this.onRecordUsage) {
      try {
        await this.onRecordUsage(delta, this.connectedSeconds);
      } catch {
        // Usage persistence errors must never crash live audio.
      }
    }
  }

  private async finish(reason: VoiceEndReason, detail?: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.setupDone = false;
    this.modelSpeaking = false;
    this.clearTimers();

    if (this.externalSignal && this.abortListener) {
      this.externalSignal.removeEventListener('abort', this.abortListener);
      this.abortListener = null;
    }

    for (const pending of this.pendingTools.values()) {
      pending.cancelled = true;
      pending.controller.abort();
    }
    this.pendingTools.clear();

    this.detachSocket(1000, reason === 'error' ? 'Closing after error' : 'Session ended');
    await this.flushUsage();

    const safeDetail = detail ? scrubVoiceSecrets(detail, this.knownSecrets) : undefined;
    this.setState(reason === 'error' ? 'error' : 'ended');
    this.emit({ type: 'ended', reason, ...(safeDetail ? { detail: safeDetail } : {}) });

    if (this.setupDeferred) {
      this.setupDeferred.reject(new Error(safeDetail ?? `Voice session ended (${reason}).`));
      this.setupDeferred = null;
    }
  }

  private detachSocket(code: number, reason: string): void {
    const socket = this.ws;
    this.ws = null;
    if (!socket) {
      return;
    }
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      if (socket.readyState === 0 || socket.readyState === WS_OPEN) {
        socket.close(code, reason);
      }
    } catch {
      // Ignore close errors on already-closed sockets.
    }
  }

  private safeSend(frame: string): void {
    const socket = this.ws;
    if (!socket || socket.readyState !== WS_OPEN) {
      return;
    }
    try {
      socket.send(frame);
    } catch (error: unknown) {
      const safe = this.scrubError(error);
      this.emit({ type: 'error', message: safe });
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearConnectTimer();
    this.clearReconnectTimer();
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private setState(next: VoiceSessionState): void {
    if (this.state === next) {
      return;
    }
    const previous = this.state;
    this.state = next;
    this.emit({ type: 'state', state: next, previous });
  }

  private emit(event: GeminiLiveEvent): void {
    if (!this.onEvent) {
      return;
    }
    try {
      this.onEvent(event);
    } catch {
      // Listener errors must never destabilize the WebSocket loop.
    }
  }

  private scrubError(error: unknown): string {
    if (error instanceof Error) {
      return scrubVoiceSecrets(error.message || error.name, this.knownSecrets);
    }
    if (typeof error === 'string') {
      return scrubVoiceSecrets(error, this.knownSecrets);
    }
    if (typeof error === 'object' && error !== null && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
      return scrubVoiceSecrets((error as { message: string }).message, this.knownSecrets);
    }
    return 'Gemini Live WebSocket error.';
  }
}
