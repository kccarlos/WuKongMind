// Gemini Live bidirectional voice and read-aloud TTS contracts.
// Preserves all 14 M1 base exports and all 11 VoiceSettings fields; M5 additions are strictly append-only.

export type VoiceProviderId = 'aistudio' | 'vertex';
export type VoiceAnswerLength = 'short' | 'normal' | 'detailed';
export type VoiceEyesFree = 'auto' | 'on' | 'off';
export type TtsEngine = 'automatic' | 'google' | 'ondevice';
export type VoiceSessionState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'muted' | 'error' | 'ended';

export interface VoiceSettings {
  provider: VoiceProviderId;
  voiceName: string;
  answerLength: VoiceAnswerLength;
  eyesFree: VoiceEyesFree;
  ttsEngine: TtsEngine;
  ttsVoice: string;
  idleTimeoutSeconds: number;
  sessionLimitMinutes: number;
  dailyLimitMinutes: number;
  groundsOnScreenReference: boolean;
  groundsOnDwell: boolean;
}

export type VoiceScheduling = 'INTERRUPT' | 'WHEN_IDLE' | 'SILENT';
export type VoiceToolBehavior = 'BLOCKING' | 'NON_BLOCKING';

export interface VoiceToolDefinition {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  behavior: VoiceToolBehavior;
}

export interface LiveTranscription {
  text: string;
  finished: boolean;
}

export interface LiveFunctionCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LiveUsage {
  promptTokens: number;
  responseTokens: number;
  totalTokens: number;
}

export interface LiveResumption {
  handle?: string;
  resumable: boolean;
}

export interface LiveServerMessage {
  setupComplete: boolean;
  audioChunksBase64: string[];
  inputTranscription?: LiveTranscription;
  outputTranscription?: LiveTranscription;
  interrupted: boolean;
  generationComplete: boolean;
  turnComplete: boolean;
  toolCalls: LiveFunctionCall[];
  cancelledCalls: string[];
  goAwaySeconds?: number;
  resumption?: LiveResumption;
  usage?: LiveUsage;
}

// --- M5 Append-Only Voice & TTS Extensions ---

export interface VoiceCatalogEntry {
  readonly name: string;
  readonly style: string;
}

export type VoiceEndReason = 'user' | 'idle' | 'sessionLimit' | 'dailyLimit' | 'model' | 'goAway' | 'error';

export type VoiceBriefingKind = 'agent progress' | 'agent answer' | 'agent ended' | 'context';

export interface VoiceDailyUsageData {
  secondsByDay: Record<string, number>;
  lastSessionSeconds: number;
}

export interface VoiceUsageSnapshot {
  readonly dateKey: string;
  readonly usedSeconds: number;
  readonly dailyLimitSeconds: number | null;
  readonly remainingSeconds: number | null;
  readonly exceeded: boolean;
}

export interface VoiceSchemaValidationIssue {
  readonly path: string;
  readonly reason: string;
}

export interface LiveSetupConfig {
  readonly model: string;
  readonly voiceName?: string;
  readonly systemInstruction?: string;
  readonly tools?: readonly VoiceToolDefinition[];
  readonly customVocabulary?: readonly string[];
  readonly resumptionHandle?: string;
  readonly compressionTriggerTokens?: number;
  readonly compressionTargetTokens?: number;
}

export interface LiveToolResponseItem {
  readonly id: string;
  readonly name: string;
  readonly response: Record<string, unknown>;
  readonly scheduling?: VoiceScheduling;
}

export interface VoiceLevelSnapshot {
  readonly input: number;
  readonly output: number;
  readonly rms: number;
  readonly dbfs: number;
}

export interface TtsSynthesizedAudio {
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly text: string;
  readonly pcm16Base64: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly durationSeconds: number;
}

export type TtsEngineResolution = 'google' | 'ondevice' | 'needsKey';

export type VoiceRuntimeEvent =
  | {
      readonly action: 'ttsPlaybackStarted';
      readonly playbackId: string;
      readonly taskId?: string;
      readonly title: string;
      readonly engine: 'google' | 'ondevice';
      readonly voice: string;
      readonly estimatedMinutes: number;
      readonly totalChunks: number;
      readonly text?: string;
      readonly chunks?: readonly string[];
      readonly sourceUrl?: string;
    }
  | {
      readonly action: 'ttsAudioChunk';
      readonly playbackId: string;
      readonly chunk: TtsSynthesizedAudio;
    }
  | {
      readonly action: 'ttsPlaybackDone';
      readonly playbackId: string;
    }
  | {
      readonly action: 'ttsPlaybackError';
      readonly playbackId: string;
      readonly error: string;
      readonly code?: string;
    }
  | {
      readonly action: 'ttsPlaybackStopped';
      readonly playbackId?: string;
    }
  | {
      readonly action: 'voiceBriefing';
      readonly sessionId: string;
      readonly kind: VoiceBriefingKind;
      readonly scheduling: VoiceScheduling;
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly action: 'micPermissionResult';
      readonly granted: boolean;
      readonly error?: string;
    };

export interface VoiceToolDispatchRequest {
  readonly sessionId: string;
  readonly callId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly tabId?: number;
  /** Hand-offs only: the transcript of what the user said in this turn, when there is one. */
  readonly heardWords?: string;
  /** Hand-offs only: the last few things said before this turn, oldest first. */
  readonly earlierTurns?: readonly VoiceTurn[];
}

export interface VoiceTurn {
  readonly speaker: 'user' | 'assistant';
  readonly text: string;
}

export interface VoiceToolDispatchResponse {
  readonly callId: string;
  readonly name: string;
  readonly spokenResult: string;
  readonly scheduling: VoiceScheduling;
  readonly isError: boolean;
  readonly responsePayload?: Record<string, unknown>;
}

export interface VoiceSessionBootstrap {
  readonly sessionId: string;
  readonly provider: VoiceProviderId;
  readonly wsUrl: string;
  readonly model: string;
  readonly settings: VoiceSettings;
  readonly voiceDeclarations: readonly VoiceToolDefinition[];
  readonly systemInstruction: string;
  readonly customVocabulary: readonly string[];
  readonly usage: VoiceUsageSnapshot;
  readonly tabId?: number;
  readonly vertexProject?: string;
  readonly vertexRegion?: string;
}
