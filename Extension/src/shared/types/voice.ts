// Gemini Live bidirectional voice and read-aloud TTS contracts.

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
