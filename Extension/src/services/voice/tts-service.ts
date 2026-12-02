// Gemini 3.8 Flash TTS (gemini-3.8-flash-tts) synthesis service with 24kHz RIFF/WAV + raw PCM16 decoding,
// citation/markdown stripping, 1,200-char sentence-boundary chunking, bounded 429/5xx Retry-After retries,
// AbortSignal support, strict 'google' needsKey error (no silent fallback), and 'automatic'/'ondevice' routing.
// Layer: services (zero DOM dependencies, zero .then() chains).

import { extractProviderErrorInfo, isAbortError, parseRetryAfterMs, sanitizeErrorMessage } from '@/services/ai/errors';
import { buildGeminiHeaders, normalizeGeminiBaseUrl, resolveVertexBaseUrl } from '@/services/ai/gemini';
import { evaluateProviderConsent } from '@/shared/safety/ai-consent';
import type { LocalConsentState, LocalSecretsMap, ProviderCredentials } from '@/shared/types';
import type { TtsEngine, TtsSynthesizedAudio, VoiceProviderId } from '@/shared/types/voice';
import { decodeBase64Bytes, encodeBase64Bytes } from '@/shared/voice/live-protocol';
import { DEFAULT_TTS_VOICE, resolveTtsVoiceName } from '@/shared/voice/voice-catalog';
import { resolveTtsEngineChoice, resolveVoiceProviderOrder } from '@/shared/voice/voice-settings';

export const GEMINI_TTS_MODEL = 'gemini-3.8-flash-tts';
export const GEMINI_TTS_DEFAULT_SAMPLE_RATE = 24_000;
export const GEMINI_TTS_DEFAULT_CHANNELS = 1;
export const GEMINI_TTS_STYLE = 'warm, clear and unhurried, like a morning radio host';
export const TTS_CHUNK_CHAR_LIMIT = 1_200;
export const TTS_DEFAULT_MAX_ATTEMPTS = 4; // 1 initial + 3 retries (bounded within 2..5)
export const TTS_DEFAULT_BASE_DELAY_MS = 1_000;
export const TTS_DEFAULT_MAX_DELAY_MS = 30_000;
export const TTS_DEFAULT_TIMEOUT_MS = 180_000;

export const TTS_NEEDS_KEY_MESSAGE = 'Google voices need a Google Gemini or Vertex AI key in Settings.';

const RETRIABLE_TTS_STATUSES = new Set([429, 500, 503, 504]);

const FENCED_CODE_REGEX = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE_REGEX = /`[^`\n]*`/g;
const CITATION_LINK_REGEX = /\[#\d{1,5}\]\([^)]*\)/g;
const BRACKET_CITATION_REGEX =
  /[*_]*(?:\[[^\]\n]*#\d{1,5}[^\]\n]*\]|\([^)\n]*#\d{1,5}[^)\n]*\)|（[^）\n]*#\d{1,5}[^）\n]*）|【[^】\n]*#\d{1,5}[^】\n]*】)[*_]*/g;
const BARE_CITATION_REGEX = /(?<![A-Za-z0-9_&/#])#(\d{1,5})(?!\d)(?![^[\]\n]*\]\()/g;
const MARKDOWN_LINK_REGEX = /!?\[([^\]]*)\]\([^)]*\)/g;
const BARE_URL_REGEX = /https?:\/\/\S+|\bwww\.\S+/gi;

export class TtsNeedsKeyError extends Error {
  readonly code = 'NEEDS_KEY' as const;

  constructor(message: string = TTS_NEEDS_KEY_MESSAGE) {
    super(message);
    this.name = 'TtsNeedsKeyError';
  }
}

export class TtsSynthesisError extends Error {
  readonly status?: number;
  readonly retryable: boolean;

  constructor(message: string, options?: { readonly status?: number; readonly retryable?: boolean; readonly cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'TtsSynthesisError';
    this.status = options?.status;
    this.retryable = options?.retryable ?? false;
  }
}

export interface DecodedPcmAudio {
  readonly pcm16: Uint8Array;
  readonly sampleRate: number;
  readonly channels: number;
  readonly durationSeconds: number;
}

export interface TtsProviderCandidate {
  readonly voiceProvider: VoiceProviderId;
  readonly aiProviderId: 'gemini' | 'vertexai';
  readonly credentials: ProviderCredentials;
}

export interface TtsSynthesizeRequest {
  readonly text: string;
  readonly engine: TtsEngine;
  readonly voiceName?: string;
  readonly preferredProvider?: VoiceProviderId;
  readonly locale?: string;
  readonly secrets: LocalSecretsMap;
  readonly consent: LocalConsentState;
  readonly signal?: AbortSignal;
  readonly onChunk?: (chunk: TtsSynthesizedAudio) => Promise<void> | void;
}

export type TtsSynthesizeResult =
  | {
      readonly status: 'ok';
      readonly engine: 'google';
      readonly voice: string;
      readonly chunks: readonly TtsSynthesizedAudio[];
      readonly totalDurationSeconds: number;
      readonly estimatedMinutes: number;
    }
  | {
      readonly status: 'ondevice';
      readonly engine: 'ondevice';
      readonly voice: string;
      readonly text: string;
      readonly chunks: readonly string[];
      readonly estimatedMinutes: number;
      readonly fallbackReason?: string;
    }
  | {
      readonly status: 'needsKey';
      readonly engine: 'google';
      readonly message: string;
    };

export interface TtsServiceOptions {
  readonly fetchImpl?: typeof fetch;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly timeoutMs?: number;
  readonly delayImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomImpl?: () => number;
  readonly now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strips code blocks, citations (`#1`, `[#2, #3]`), markdown links/formatting, and bare URLs for natural TTS speech. */
export function stripTtsText(raw: string): string {
  if (!raw) {
    return '';
  }
  let text = raw;
  text = text.replace(FENCED_CODE_REGEX, ' (The text includes code; see the topic.) ');
  text = text.replace(INLINE_CODE_REGEX, ' ');
  text = text.replace(CITATION_LINK_REGEX, '');
  text = text.replace(BRACKET_CITATION_REGEX, match => {
    if (!/#\d{1,5}/.test(match)) {
      return match;
    }
    const remainder = match.replace(/#\d{1,5}/g, '').replace(/[\s,、，;；*()[\]（）【】_]/g, '');
    return remainder.length === 0 ? '' : match;
  });
  text = text.replace(BARE_CITATION_REGEX, '');
  text = text.replace(MARKDOWN_LINK_REGEX, '$1');
  text = text.replace(BARE_URL_REGEX, ' ');
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  text = text.replace(/^[ \t]*(?:[-*+•]|\d+\.)[ \t]+/gm, '');
  text = text.replace(/^[ \t]*>[ \t]?/gm, '');
  text = text.replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, '');
  text = text.replace(/\*\*|__|[*_~]|[<>{}[\]]/g, '');
  text = text.replace(/[ \t]+([.,;:!?。，；：！？])/g, '$1');
  text = text.replace(/[ \t]{2,}/g, ' ');
  text = text.replace(/\r\n/g, '\n');
  text = text.replace(/[ \t]*\n[ \t]*/g, '\n');
  text = text.replace(/\n{2,}/g, '\n');
  return text.trim();
}

export function estimateTtsMinutes(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) {
    return 1;
  }
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(Math.max(words / 150, trimmed.length / 900)));
}

function splitSentences(text: string, locale: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      const segmenter = new Intl.Segmenter(locale || 'en', { granularity: 'sentence' });
      const sentences: string[] = [];
      for (const seg of segmenter.segment(text)) {
        const piece = seg.segment.trim();
        if (piece.length > 0) {
          sentences.push(piece);
        }
      }
      if (sentences.length > 0) {
        return sentences;
      }
    } catch {
      // Fallback to regex sentence splitter below.
    }
  }
  return text
    .split(/(?<=[.!?。！？\n])\s+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function splitOversizedSentence(sentence: string, limit: number): string[] {
  const pieces: string[] = [];
  let cursor = 0;
  while (cursor < sentence.length) {
    if (sentence.length - cursor <= limit) {
      pieces.push(sentence.slice(cursor).trim());
      break;
    }
    let end = cursor + limit;
    const lastSpace = sentence.lastIndexOf(' ', end);
    if (lastSpace > cursor + Math.floor(limit * 0.5)) {
      end = lastSpace;
    }
    const piece = sentence.slice(cursor, end).trim();
    if (piece) {
      pieces.push(piece);
    }
    cursor = end;
    while (cursor < sentence.length && sentence[cursor] === ' ') {
      cursor += 1;
    }
  }
  return pieces.filter(Boolean);
}

/** Packs speakable text on sentence boundaries up to `limit` characters (default 1,200). */
export function chunkTtsText(text: string, limit: number = TTS_CHUNK_CHAR_LIMIT, locale: string = 'en'): string[] {
  const cleaned = text.trim();
  if (!cleaned) {
    return [];
  }
  const safeLimit = Math.max(100, Math.trunc(limit));
  const sentences = splitSentences(cleaned, locale);
  const chunks: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    const parts = sentence.length > safeLimit ? splitOversizedSentence(sentence, safeLimit) : [sentence];
    for (const part of parts) {
      if (!current) {
        current = part;
      } else if (current.length + 1 + part.length <= safeLimit) {
        current = `${current} ${part}`;
      } else {
        chunks.push(current);
        current = part;
      }
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return out;
}

function parseSampleRateFromMime(mimeType: string): number {
  const match = /(?:^|;\s*)rate=(\d+)/i.exec(mimeType);
  if (match?.[1]) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed >= 8_000 && parsed <= 96_000) {
      return Math.trunc(parsed);
    }
  }
  return GEMINI_TTS_DEFAULT_SAMPLE_RATE;
}

/**
 * Decodes RIFF/WAVE PCM16 LE or headerless 24kHz PCM16 LE audio bytes (sniff-first: RIFF header wins over MIME).
 */
export function parseWavOrPcm16(bytes: Uint8Array, mimeType: string = ''): DecodedPcmAudio {
  if (bytes.byteLength >= 12 && readAscii(bytes, 0, 4) === 'RIFF' && readAscii(bytes, 8, 4) === 'WAVE') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    let channels = GEMINI_TTS_DEFAULT_CHANNELS;
    let sampleRate = GEMINI_TTS_DEFAULT_SAMPLE_RATE;
    let bitsPerSample = 16;
    let pcmSlice: Uint8Array | null = null;

    while (offset + 8 <= bytes.byteLength) {
      const chunkId = readAscii(bytes, offset, 4);
      const chunkSize = view.getUint32(offset + 4, true);
      const dataStart = offset + 8;

      if (chunkId === 'fmt ' && dataStart + 16 <= bytes.byteLength) {
        channels = view.getUint16(dataStart + 2, true) || 1;
        sampleRate = view.getUint32(dataStart + 4, true) || GEMINI_TTS_DEFAULT_SAMPLE_RATE;
        bitsPerSample = view.getUint16(dataStart + 14, true);
        if (bitsPerSample !== 16) {
          throw new TtsSynthesisError(`Unsupported WAV bitsPerSample: ${bitsPerSample}`);
        }
      } else if (chunkId === 'data') {
        const available = bytes.byteLength - dataStart;
        const effectiveSize = chunkSize === 0 || chunkSize === 0xffffffff || chunkSize > available ? available : chunkSize;
        const evenSize = effectiveSize - (effectiveSize % 2);
        pcmSlice = bytes.subarray(dataStart, dataStart + evenSize);
        break;
      }

      if (chunkSize === 0xffffffff || dataStart + chunkSize > bytes.byteLength) {
        break;
      }
      offset = dataStart + chunkSize + (chunkSize % 2);
    }

    if (!pcmSlice || pcmSlice.byteLength === 0) {
      throw new TtsSynthesisError('WAV response contained no PCM audio data.');
    }

    const durationSeconds = Math.floor(pcmSlice.byteLength / (2 * channels)) / sampleRate;
    return { pcm16: pcmSlice, sampleRate, channels, durationSeconds };
  }

  const lowerMime = mimeType.toLowerCase();
  if (lowerMime && !lowerMime.includes('l16') && !lowerMime.includes('pcm') && !lowerMime.includes('wav')) {
    throw new TtsSynthesisError(`Unsupported TTS audio format: ${mimeType}`);
  }

  const sampleRate = parseSampleRateFromMime(mimeType);
  const evenLength = bytes.byteLength - (bytes.byteLength % 2);
  const pcm16 = evenLength === bytes.byteLength ? bytes : bytes.subarray(0, evenLength);
  const channels = GEMINI_TTS_DEFAULT_CHANNELS;
  const durationSeconds = Math.floor(pcm16.byteLength / (2 * channels)) / sampleRate;
  return { pcm16, sampleRate, channels, durationSeconds };
}

/** Wraps raw PCM16 LE samples in a standard 44-byte RIFF/WAVE header for browser playback. */
export function encodePcm16ToWav(
  pcm16: Uint8Array,
  sampleRate: number = GEMINI_TTS_DEFAULT_SAMPLE_RATE,
  channels: number = GEMINI_TTS_DEFAULT_CHANNELS
): Uint8Array {
  const evenLength = pcm16.byteLength - (pcm16.byteLength % 2);
  const wav = new Uint8Array(44 + evenLength);
  const view = new DataView(wav.buffer);
  const writeStr = (pos: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) {
      wav[pos + i] = value.charCodeAt(i);
    }
  };
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + evenLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, evenLength, true);
  wav.set(pcm16.subarray(0, evenLength), 44);
  return wav;
}

export function buildGeminiTtsUrl(provider: 'gemini' | 'vertexai', credentials: ProviderCredentials): string {
  const encodedModel = encodeURIComponent(GEMINI_TTS_MODEL);
  if (provider === 'vertexai') {
    const base = resolveVertexBaseUrl(credentials);
    return `${base}/publishers/google/models/${encodedModel}:generateContent`;
  }
  const base = normalizeGeminiBaseUrl(credentials.baseUrl);
  return `${base}/models/${encodedModel}:generateContent`;
}

export function buildGeminiTtsRequestBody(text: string, voiceName?: string): Record<string, unknown> {
  const resolvedVoice = resolveTtsVoiceName(voiceName ?? DEFAULT_TTS_VOICE);
  return {
    contents: [
      {
        role: 'user',
        parts: [
          {
            speech_metadata: {
              style: GEMINI_TTS_STYLE
            },
            text
          }
        ]
      }
    ],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          voice: resolvedVoice
        }
      }
    }
  };
}

export function resolveConsentedGoogleTtsCandidates(
  secrets: LocalSecretsMap,
  consent: LocalConsentState,
  preferredProvider: VoiceProviderId = 'aistudio'
): TtsProviderCandidate[] {
  const hasKey = (creds?: ProviderCredentials): boolean =>
    Boolean(creds && ((creds.apiKey && creds.apiKey.trim().length > 0) || (creds.accessToken && creds.accessToken.trim().length > 0)));

  const isConsented = (aiProviderId: 'gemini' | 'vertexai', creds?: ProviderCredentials): boolean => {
    if (!hasKey(creds)) {
      return false;
    }
    const status = evaluateProviderConsent(aiProviderId, consent, creds?.baseUrl);
    return status === 'allowed' || status === 'not_needed';
  };

  const availability: Record<VoiceProviderId, boolean> = {
    aistudio: isConsented('gemini', secrets.gemini),
    vertex: isConsented('vertexai', secrets.vertexai)
  };

  const order = resolveVoiceProviderOrder(preferredProvider, availability);
  const candidates: TtsProviderCandidate[] = [];
  for (const voiceProvider of order) {
    if (voiceProvider === 'aistudio' && secrets.gemini) {
      candidates.push({ voiceProvider: 'aistudio', aiProviderId: 'gemini', credentials: secrets.gemini });
    } else if (voiceProvider === 'vertex' && secrets.vertexai) {
      candidates.push({ voiceProvider: 'vertex', aiProviderId: 'vertexai', credentials: secrets.vertexai });
    }
  }
  return candidates;
}

function decodeGeminiTtsResponseBody(rawJson: unknown): DecodedPcmAudio {
  if (!isRecord(rawJson)) {
    throw new TtsSynthesisError('Gemini TTS returned an invalid JSON response.');
  }
  if (isRecord(rawJson.promptFeedback) && typeof rawJson.promptFeedback.blockReason === 'string') {
    throw new TtsSynthesisError(`Gemini TTS blocked request: ${rawJson.promptFeedback.blockReason}`);
  }
  const candidates = Array.isArray(rawJson.candidates) ? rawJson.candidates : [];
  const firstCandidate = isRecord(candidates[0]) ? candidates[0] : null;
  const content = firstCandidate && isRecord(firstCandidate.content) ? firstCandidate.content : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : [];

  const decodedParts: DecodedPcmAudio[] = [];
  for (const part of parts) {
    if (!isRecord(part)) {
      continue;
    }
    const inline = isRecord(part.inlineData) ? part.inlineData : isRecord(part.inline_data) ? part.inline_data : null;
    if (!inline || typeof inline.data !== 'string' || !inline.data.trim()) {
      continue;
    }
    const mime = typeof inline.mimeType === 'string' ? inline.mimeType : typeof inline.mime_type === 'string' ? inline.mime_type : '';
    const bytes = decodeBase64Bytes(inline.data);
    if (!bytes || bytes.byteLength === 0) {
      continue;
    }
    decodedParts.push(parseWavOrPcm16(bytes, mime));
  }

  if (decodedParts.length === 0) {
    const finishReason = firstCandidate && typeof firstCandidate.finishReason === 'string' ? firstCandidate.finishReason : 'empty';
    throw new TtsSynthesisError(`Gemini TTS returned no audio (${finishReason}).`);
  }

  const first = decodedParts[0];
  if (!first) {
    throw new TtsSynthesisError('Gemini TTS returned no audio (empty).');
  }
  if (decodedParts.length === 1) {
    return first;
  }

  let totalBytes = 0;
  for (const part of decodedParts) {
    if (part.sampleRate !== first.sampleRate || part.channels !== first.channels) {
      throw new TtsSynthesisError('Gemini TTS returned mixed audio formats across parts.');
    }
    totalBytes += part.pcm16.byteLength;
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of decodedParts) {
    merged.set(part.pcm16, offset);
    offset += part.pcm16.byteLength;
  }
  const durationSeconds = Math.floor(merged.byteLength / (2 * first.channels)) / first.sampleRate;
  return {
    pcm16: merged,
    sampleRate: first.sampleRate,
    channels: first.channels,
    durationSeconds
  };
}

async function defaultAbortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('TTS request aborted.', 'AbortError');
  }
  const safeMs = Math.max(0, Math.trunc(ms));
  if (safeMs === 0) {
    return;
  }
  const deferred = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    cleanup();
    deferred.resolve();
  }, safeMs);
  const onAbort = (): void => {
    cleanup();
    deferred.reject(new DOMException('TTS request aborted.', 'AbortError'));
  };
  const cleanup = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  return deferred.promise;
}

export class TtsService {
  private readonly fetchImpl: typeof fetch;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly timeoutMs: number;
  private readonly delayImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomImpl: () => number;
  private readonly now: () => number;

  constructor(options: TtsServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.maxAttempts = Math.min(5, Math.max(1, Math.trunc(options.maxAttempts ?? TTS_DEFAULT_MAX_ATTEMPTS)));
    this.baseDelayMs = Math.max(0, Math.trunc(options.baseDelayMs ?? TTS_DEFAULT_BASE_DELAY_MS));
    this.maxDelayMs = Math.max(this.baseDelayMs, Math.trunc(options.maxDelayMs ?? TTS_DEFAULT_MAX_DELAY_MS));
    this.timeoutMs = Math.max(1_000, Math.trunc(options.timeoutMs ?? TTS_DEFAULT_TIMEOUT_MS));
    this.delayImpl = options.delayImpl ?? defaultAbortableDelay;
    this.randomImpl = options.randomImpl ?? (() => Math.random());
    this.now = options.now ?? (() => Date.now());
  }

  async synthesize(request: TtsSynthesizeRequest): Promise<TtsSynthesizeResult> {
    const speakable = stripTtsText(request.text);
    const voice = resolveTtsVoiceName(request.voiceName);
    const chunks = chunkTtsText(speakable, TTS_CHUNK_CHAR_LIMIT, request.locale ?? 'en');
    const estimatedMinutes = estimateTtsMinutes(speakable);

    if (chunks.length === 0) {
      throw new TtsSynthesisError('There is no speakable text to read aloud.');
    }

    const candidates = resolveConsentedGoogleTtsCandidates(request.secrets, request.consent, request.preferredProvider ?? 'aistudio');
    const resolution = resolveTtsEngineChoice(request.engine, candidates.length > 0);

    // STRICT: when engine === 'google' and no consented key exists, NEVER fall back silently to on-device!
    if (resolution === 'needsKey') {
      return {
        status: 'needsKey',
        engine: 'google',
        message: TTS_NEEDS_KEY_MESSAGE
      };
    }

    if (resolution === 'ondevice') {
      return {
        status: 'ondevice',
        engine: 'ondevice',
        voice,
        text: speakable,
        chunks,
        estimatedMinutes
      };
    }

    const candidate = candidates[0];
    if (!candidate) {
      return {
        status: 'ondevice',
        engine: 'ondevice',
        voice,
        text: speakable,
        chunks,
        estimatedMinutes
      };
    }
    const synthesizedChunks: TtsSynthesizedAudio[] = [];
    let totalDurationSeconds = 0;

    try {
      for (let i = 0; i < chunks.length; i += 1) {
        if (request.signal?.aborted) {
          throw new DOMException('TTS request aborted.', 'AbortError');
        }
        const chunkText = chunks[i];
        if (!chunkText) {
          continue;
        }
        const decoded = await this.synthesizeChunkWithRetry(candidate, chunkText, voice, request.signal);
        const synthesized: TtsSynthesizedAudio = {
          chunkIndex: i,
          totalChunks: chunks.length,
          text: chunkText,
          pcm16Base64: encodeBase64Bytes(decoded.pcm16),
          sampleRate: decoded.sampleRate,
          channels: decoded.channels,
          durationSeconds: decoded.durationSeconds
        };
        synthesizedChunks.push(synthesized);
        totalDurationSeconds += decoded.durationSeconds;
        if (request.onChunk) {
          await request.onChunk(synthesized);
        }
      }
    } catch (error: unknown) {
      if (isAbortError(error) || request.signal?.aborted) {
        throw error;
      }
      // Under 'automatic', fall back cleanly to on-device speech if Google TTS fails after bounded retries.
      // Under 'google', propagate the error without silent fallback.
      if (request.engine === 'automatic' && synthesizedChunks.length === 0) {
        const safeReason = error instanceof Error ? error.message : String(error);
        return {
          status: 'ondevice',
          engine: 'ondevice',
          voice,
          text: speakable,
          chunks,
          estimatedMinutes,
          fallbackReason: safeReason
        };
      }
      throw error;
    }

    const computedMinutes = Math.max(1, Math.ceil(totalDurationSeconds / 60));
    return {
      status: 'ok',
      engine: 'google',
      voice,
      chunks: synthesizedChunks,
      totalDurationSeconds,
      estimatedMinutes: totalDurationSeconds > 0 ? computedMinutes : estimatedMinutes
    };
  }

  private async synthesizeChunkWithRetry(
    candidate: TtsProviderCandidate,
    text: string,
    voice: string,
    signal?: AbortSignal
  ): Promise<DecodedPcmAudio> {
    const url = buildGeminiTtsUrl(candidate.aiProviderId, candidate.credentials);
    const headers = buildGeminiHeaders(candidate.aiProviderId, candidate.credentials, true);
    headers.Accept = 'application/json';
    const body = JSON.stringify(buildGeminiTtsRequestBody(text, voice));
    const knownSecrets = [candidate.credentials.apiKey ?? '', candidate.credentials.accessToken ?? ''].filter(Boolean);

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw new DOMException('TTS request aborted.', 'AbortError');
      }

      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

      try {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          signal: requestSignal
        });

        if (response.ok) {
          const parsed = (await response.json()) as unknown;
          return decodeGeminiTtsResponseBody(parsed);
        }

        const rawBody = await response.text();
        const errInfo = extractProviderErrorInfo(rawBody, knownSecrets);
        const safeMessage = sanitizeErrorMessage(
          `Gemini TTS error (${response.status}): ${errInfo.message || response.statusText || 'Request failed'}`,
          knownSecrets
        );
        const retryable = RETRIABLE_TTS_STATUSES.has(response.status);
        lastError = new TtsSynthesisError(safeMessage, { status: response.status, retryable });

        if (!retryable || attempt >= this.maxAttempts) {
          throw lastError;
        }

        const headerRetryMs = parseRetryAfterMs(response.headers.get('retry-after'), this.now());
        const retryDelayMs = this.computeRetryDelayMs(attempt, headerRetryMs ?? errInfo.retryAfterMs);
        await this.delayImpl(retryDelayMs, signal);
      } catch (error: unknown) {
        if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
          throw error;
        }
        if (error instanceof TtsSynthesisError) {
          if (!error.retryable || attempt >= this.maxAttempts) {
            throw error;
          }
          lastError = error;
          const retryDelayMs = this.computeRetryDelayMs(attempt, undefined);
          await this.delayImpl(retryDelayMs, signal);
          continue;
        }

        const safeMessage = sanitizeErrorMessage(error instanceof Error ? error.message : String(error), knownSecrets);
        const retryable = attempt < this.maxAttempts;
        lastError = new TtsSynthesisError(`Gemini TTS network error: ${safeMessage}`, { retryable, cause: error });
        if (!retryable) {
          throw lastError;
        }
        const retryDelayMs = this.computeRetryDelayMs(attempt, undefined);
        await this.delayImpl(retryDelayMs, signal);
      }
    }

    throw lastError ?? new TtsSynthesisError('Gemini TTS synthesis failed.');
  }

  private computeRetryDelayMs(attempt: number, serverHintMs: number | undefined): number {
    if (serverHintMs !== undefined && Number.isFinite(serverHintMs) && serverHintMs >= 0) {
      return Math.min(this.maxDelayMs, Math.trunc(serverHintMs));
    }
    const jitter = 1 + Math.max(0, Math.min(1, this.randomImpl())) * 0.25;
    const expDelay = this.baseDelayMs * 2 ** (attempt - 1) * jitter;
    return Math.min(this.maxDelayMs, Math.round(expDelay));
  }
}
