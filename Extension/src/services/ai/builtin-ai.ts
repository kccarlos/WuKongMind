// Chrome 138+ Built-in AI adapter (Summarizer & LanguageModel Prompt API).
// Strict-TS zero-any guards, SW-safe (never assumes window/document), with SW->document Summarizer bridge.

import type {
  AgentTokenUsage,
  AIMessage,
  AIRequest,
  AIStreamEvent,
  BuiltInAIAvailability,
  BuiltInAIStatus,
  BuiltinSummarizeOptions,
  BuiltinSummarizeRequestEvent,
  BuiltinSummarizeResultPayload,
  ModelInfo
} from '@/shared/types';
import { AIProviderError } from '@/shared/types';
import { isRecord, sanitizeErrorMessage } from './errors';

export type SummarizerNamespace = Pick<typeof Summarizer, 'availability' | 'create'>;
export type LanguageModelNamespace = Pick<typeof LanguageModel, 'availability' | 'create'> & Partial<Pick<typeof LanguageModel, 'params'>>;

export interface BuiltInAIGlobals {
  readonly Summarizer?: SummarizerNamespace;
  readonly LanguageModel?: LanguageModelNamespace;
}

export interface BuiltInRuntimeMessaging {
  sendMessage: (message: unknown) => Promise<unknown>;
}

export interface BuiltInAIAvailabilityOptions {
  globals?: BuiltInAIGlobals;
  summarizerOptions?: SummarizerCreateCoreOptions;
  languageModelOptions?: LanguageModelCreateCoreOptions;
  probeDocumentSummarizer?: () => Promise<BuiltInAIAvailability>;
}

export interface BuiltInAIAdapterOptions {
  globals?: BuiltInAIGlobals;
  runtime?: BuiltInRuntimeMessaging | null;
  summarizeTimeoutMs?: number;
  onDownloadProgress?: (progress: number) => void;
  defaultOutputLanguage?: string;
}

export const BUILTIN_AI_MODELS: readonly ModelInfo[] = Object.freeze([
  {
    id: 'automatic',
    displayName: 'Automatic (On-device)',
    supportsTools: false,
    supportsImages: false,
    supportsImageInput: false
  },
  {
    id: 'summarizer',
    displayName: 'Chrome Summarizer (On-device)',
    supportsTools: false,
    supportsImages: false,
    supportsImageInput: false
  },
  {
    id: 'language-model',
    displayName: 'Chrome Prompt API (On-device)',
    supportsTools: false,
    supportsImages: false,
    supportsImageInput: false
  }
]);

const DEFAULT_SUMMARIZE_TIMEOUT_MS = 60_000;

interface PendingSummarizeRequest {
  resolve: (summary: string) => void;
  reject: (error: AIProviderError) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort: () => void;
}

let summarizeRequestSeq = 0;

function nextSummarizeRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  summarizeRequestSeq += 1;
  return `builtin_sum_${Date.now()}_${summarizeRequestSeq}`;
}

function isSummarizerNamespace(value: unknown): value is SummarizerNamespace {
  if (typeof value !== 'function' && (typeof value !== 'object' || value === null)) {
    return false;
  }
  const candidate = value as Partial<SummarizerNamespace>;
  return typeof candidate.availability === 'function' && typeof candidate.create === 'function';
}

function isLanguageModelNamespace(value: unknown): value is LanguageModelNamespace {
  if (typeof value !== 'function' && (typeof value !== 'object' || value === null)) {
    return false;
  }
  const candidate = value as Partial<LanguageModelNamespace>;
  return typeof candidate.availability === 'function' && typeof candidate.create === 'function';
}

export function resolveBuiltInAIGlobals(override?: BuiltInAIGlobals): BuiltInAIGlobals {
  if (override) {
    return {
      Summarizer: isSummarizerNamespace(override.Summarizer) ? override.Summarizer : undefined,
      LanguageModel: isLanguageModelNamespace(override.LanguageModel) ? override.LanguageModel : undefined
    };
  }
  const g = globalThis as Record<string, unknown>;
  const rawSummarizer = 'Summarizer' in globalThis ? g.Summarizer : undefined;
  const rawLanguageModel = 'LanguageModel' in globalThis ? g.LanguageModel : undefined;
  return {
    Summarizer: isSummarizerNamespace(rawSummarizer) ? rawSummarizer : undefined,
    LanguageModel: isLanguageModelNamespace(rawLanguageModel) ? rawLanguageModel : undefined
  };
}

function normalizeAvailability(value: unknown): BuiltInAIAvailability {
  if (value === 'available' || value === 'downloadable' || value === 'downloading' || value === 'unavailable') {
    return value;
  }
  // Map legacy Chromium origin-trial values defensively if encountered.
  if (value === 'readily') {
    return 'available';
  }
  if (value === 'after-download') {
    return 'downloadable';
  }
  return 'unavailable';
}

export async function checkBuiltInAvailability(options: BuiltInAIAvailabilityOptions = {}): Promise<BuiltInAIStatus> {
  const globals = resolveBuiltInAIGlobals(options.globals);

  let summarizer: BuiltInAIAvailability = 'unavailable';
  if (globals.Summarizer) {
    try {
      const raw = await globals.Summarizer.availability(options.summarizerOptions);
      summarizer = normalizeAvailability(raw);
    } catch {
      summarizer = 'unavailable';
    }
  }
  if (summarizer === 'unavailable' && options.probeDocumentSummarizer) {
    try {
      summarizer = normalizeAvailability(await options.probeDocumentSummarizer());
    } catch {
      summarizer = 'unavailable';
    }
  }

  let languageModel: BuiltInAIAvailability = 'unavailable';
  if (globals.LanguageModel) {
    try {
      const raw = await globals.LanguageModel.availability(options.languageModelOptions);
      languageModel = normalizeAvailability(raw);
    } catch {
      languageModel = 'unavailable';
    }
  }

  return { summarizer, languageModel };
}

function attachDownloadMonitor(onProgress: (progress: number) => void): CreateMonitorCallback {
  return (monitor: CreateMonitor): void => {
    monitor.addEventListener('downloadprogress', (ev: ProgressEvent) => {
      const ratio = ev.total > 0 ? ev.loaded / ev.total : ev.loaded;
      if (Number.isFinite(ratio)) {
        const clamped = Math.min(1, Math.max(0, ratio));
        try {
          onProgress(clamped);
        } catch {
          // Ignore progress listener errors.
        }
      }
    });
  };
}

function normalizeBuiltInError(error: unknown): AIProviderError {
  if (error instanceof AIProviderError) {
    return error;
  }
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? sanitizeErrorMessage(error.message) : 'Chrome Built-in AI error.';

  if (name === 'AbortError' || /\baborted\b/i.test(message)) {
    return new AIProviderError('Chrome Built-in AI request aborted.', {
      code: 'ABORTED',
      providerId: 'chromeBuiltin',
      retryable: false,
      cause: error
    });
  }
  if (name === 'NotAllowedError' || name === 'InvalidStateError') {
    return new AIProviderError(
      'Chrome Built-in AI requires user activation to download the on-device model. Try again from a user click.',
      {
        code: 'BUILTIN_AI_DOWNLOAD_REQUIRED',
        providerId: 'chromeBuiltin',
        retryable: false,
        cause: error
      }
    );
  }
  if (name === 'NotSupportedError') {
    return new AIProviderError(`Chrome Built-in AI does not support this language or configuration: ${message}`, {
      code: 'UNSUPPORTED_LANGUAGE',
      providerId: 'chromeBuiltin',
      retryable: false,
      cause: error
    });
  }
  if (name === 'QuotaExceededError') {
    return new AIProviderError(`Chrome Built-in AI input exceeded context window: ${message}`, {
      code: 'CONTEXT_LENGTH_EXCEEDED',
      providerId: 'chromeBuiltin',
      retryable: false,
      cause: error
    });
  }
  return new AIProviderError(message || 'Chrome Built-in AI is unavailable.', {
    code: 'BUILTIN_AI_UNAVAILABLE',
    providerId: 'chromeBuiltin',
    retryable: false,
    cause: error
  });
}

function mapBridgeError(errorMessage: string, code?: string): AIProviderError {
  const safe = sanitizeErrorMessage(errorMessage || 'Chrome Built-in Summarizer failed.');
  switch (code) {
    case 'BUILTIN_AI_NO_DOCUMENT':
    case 'BUILTIN_AI_UNAVAILABLE':
    case 'BUILTIN_AI_DOWNLOAD_REQUIRED':
    case 'UNSUPPORTED_LANGUAGE':
    case 'ABORTED':
    case 'TIMEOUT':
    case 'CONTEXT_LENGTH_EXCEEDED':
      return new AIProviderError(safe, {
        code,
        providerId: 'chromeBuiltin',
        retryable: code === 'TIMEOUT'
      });
    default:
      return new AIProviderError(safe, {
        code: 'BUILTIN_AI_UNAVAILABLE',
        providerId: 'chromeBuiltin',
        retryable: false
      });
  }
}

function extractMessageText(message: AIMessage): string {
  if (typeof message.content === 'string') {
    return message.content;
  }
  const chunks: string[] = [];
  for (const part of message.content) {
    if (part.type === 'text') {
      chunks.push(part.text);
    } else if (part.type === 'tool_result') {
      chunks.push(part.content);
    }
  }
  return chunks.join('\n');
}

function hasVisionInput(messages: readonly AIMessage[]): boolean {
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      continue;
    }
    for (const part of msg.content) {
      if (part.type === 'image') {
        return true;
      }
      if (part.type === 'tool_result' && part.images && part.images.length > 0) {
        return true;
      }
    }
  }
  return false;
}

function assertBuiltInCapabilities(request: AIRequest): void {
  if (request.signal?.aborted) {
    throw new AIProviderError('Chrome Built-in AI request aborted.', {
      code: 'ABORTED',
      providerId: 'chromeBuiltin',
      retryable: false
    });
  }
  if (request.tools && request.tools.length > 0) {
    throw new AIProviderError('Chrome Built-in AI does not support tool calling. Select a tool-capable provider for the Agent role.', {
      code: 'UNSUPPORTED_CAPABILITY',
      providerId: 'chromeBuiltin',
      retryable: false
    });
  }
  if (hasVisionInput(request.messages)) {
    throw new AIProviderError('Chrome Built-in AI does not support image input. Select a vision-capable provider.', {
      code: 'UNSUPPORTED_CAPABILITY',
      providerId: 'chromeBuiltin',
      retryable: false
    });
  }
}

/**
 * Resolves paired topK and temperature for LanguageModel.create().
 * Chrome throws a TypeError if only one of topK or temperature is provided without the other.
 */
export async function resolveLanguageModelSampling(
  lm: LanguageModelNamespace,
  requestedTemperature?: number,
  requestedTopK?: number
): Promise<{ topK: number; temperature: number } | Record<string, never>> {
  const hasTemp = requestedTemperature !== undefined && Number.isFinite(requestedTemperature);
  const hasTopK = requestedTopK !== undefined && Number.isFinite(requestedTopK);

  if (!hasTemp && !hasTopK) {
    return {};
  }

  let defaultTopK = 3;
  let maxTopK = 128;
  let defaultTemperature = 1;
  let maxTemperature = 2;

  if (typeof lm.params === 'function') {
    try {
      const params = await lm.params();
      if (Number.isFinite(params.defaultTopK) && params.defaultTopK >= 1) {
        defaultTopK = Math.trunc(params.defaultTopK);
      }
      if (Number.isFinite(params.maxTopK) && params.maxTopK >= 1) {
        maxTopK = Math.trunc(params.maxTopK);
      }
      if (Number.isFinite(params.defaultTemperature) && params.defaultTemperature >= 0) {
        defaultTemperature = params.defaultTemperature;
      }
      if (Number.isFinite(params.maxTemperature) && params.maxTemperature > 0) {
        maxTemperature = params.maxTemperature;
      }
    } catch {
      // Fall back to safe Chrome defaults if params() fails.
    }
  }

  const rawTemp = hasTemp ? requestedTemperature : defaultTemperature;
  const rawTopK = hasTopK ? Math.trunc(requestedTopK) : defaultTopK;
  const temperature = Math.min(maxTemperature, Math.max(0, rawTemp));
  const topK = Math.min(maxTopK, Math.max(1, rawTopK));

  return { topK, temperature };
}

function isReadableStream(value: unknown): value is ReadableStream<string> {
  return typeof value === 'object' && value !== null && typeof (value as ReadableStream<string>).getReader === 'function';
}

function isAsyncIterable(value: unknown): value is AsyncIterable<string> {
  return (
    typeof value === 'object'
    && value !== null
    && Symbol.asyncIterator in value
    && typeof (value as AsyncIterable<string>)[Symbol.asyncIterator] === 'function'
  );
}

function createBuiltinAbortError(): AIProviderError {
  return new AIProviderError('Chrome Built-in AI stream aborted.', {
    code: 'ABORTED',
    providerId: 'chromeBuiltin',
    retryable: false
  });
}

async function swallowPromiseRejection(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // Intentionally swallowed to prevent unhandledRejection on late settlement after abort.
  }
}

async function closeAsyncIteratorSafely(iterator: AsyncIterator<string>): Promise<void> {
  if (typeof iterator.return !== 'function') {
    return;
  }
  try {
    await iterator.return();
  } catch {
    // Ignore iterator cleanup errors on abort or early exit.
  }
}

async function* iterateTextStream(stream: ReadableStream<string> | AsyncIterable<string>, signal?: AbortSignal): AsyncGenerator<string> {
  const throwIfAborted = (): void => {
    if (signal?.aborted) {
      throw createBuiltinAbortError();
    }
  };

  throwIfAborted();

  if (isReadableStream(stream)) {
    const reader = stream.getReader();
    const onAbort = (): void => {
      void reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        throwIfAborted();
        const { value, done } = await reader.read();
        throwIfAborted();
        if (done) {
          break;
        }
        if (typeof value === 'string' && value.length > 0) {
          yield value;
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      try {
        reader.releaseLock();
      } catch {
        // Ignore release errors.
      }
    }
    return;
  }

  if (isAsyncIterable(stream)) {
    const iterator = stream[Symbol.asyncIterator]();
    let completed = false;
    let closed = false;
    const closeOnce = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      void closeAsyncIteratorSafely(iterator);
    };

    let onAbort: (() => void) | undefined;
    let abortPromise: Promise<never> | undefined;
    if (signal) {
      abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          closeOnce();
          reject(createBuiltinAbortError());
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      });
      void swallowPromiseRejection(abortPromise);
    }

    try {
      while (true) {
        throwIfAborted();
        const nextPromise = Promise.resolve(iterator.next());
        void swallowPromiseRejection(nextPromise);
        const step = abortPromise ? await Promise.race([nextPromise, abortPromise]) : await nextPromise;
        throwIfAborted();
        if (step.done) {
          completed = true;
          break;
        }
        if (typeof step.value === 'string' && step.value.length > 0) {
          yield step.value;
        }
      }
    } catch (error: unknown) {
      if (signal?.aborted) {
        closeOnce();
        throw createBuiltinAbortError();
      }
      throw error;
    } finally {
      if (onAbort) {
        signal?.removeEventListener('abort', onAbort);
      }
      if (!completed) {
        closeOnce();
      }
    }
  }
}

function readLanguageModelUsage(session: LanguageModel): AgentTokenUsage | undefined {
  const rawUsage =
    typeof session.contextUsage === 'number' && Number.isFinite(session.contextUsage)
      ? session.contextUsage
      : typeof session.inputUsage === 'number' && Number.isFinite(session.inputUsage)
        ? session.inputUsage
        : undefined;
  if (rawUsage === undefined) {
    return undefined;
  }
  return {
    inputTokens: Math.max(0, Math.trunc(rawUsage)),
    outputTokens: 0
  };
}

export class BuiltInAIAdapter {
  private readonly options: BuiltInAIAdapterOptions;
  private readonly pendingSummaries = new Map<string, PendingSummarizeRequest>();

  constructor(options: BuiltInAIAdapterOptions = {}) {
    this.options = options;
  }

  private resolveRuntime(): BuiltInRuntimeMessaging | null {
    if (this.options.runtime !== undefined) {
      return this.options.runtime;
    }
    return typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function'
      ? { sendMessage: msg => chrome.runtime.sendMessage(msg) }
      : null;
  }

  async checkAvailability(overrides?: BuiltInAIAvailabilityOptions): Promise<BuiltInAIStatus> {
    const globals = overrides?.globals ?? this.options.globals;
    const resolvedGlobals = resolveBuiltInAIGlobals(globals);
    let probeDocumentSummarizer = overrides?.probeDocumentSummarizer;

    const hasExplicitSummarizerOverride = Boolean(overrides?.globals?.Summarizer || this.options.globals?.Summarizer);
    if ((!resolvedGlobals.Summarizer || !hasExplicitSummarizerOverride) && !probeDocumentSummarizer) {
      const runtime = this.resolveRuntime();
      if (runtime) {
        const probeTimeoutMs = Math.min(2_500, this.options.summarizeTimeoutMs ?? DEFAULT_SUMMARIZE_TIMEOUT_MS);
        probeDocumentSummarizer = async (): Promise<BuiltInAIAvailability> => {
          let timer: ReturnType<typeof setTimeout> | null = null;
          try {
            const response = await Promise.race<unknown>([
              (async () => {
                try {
                  return await runtime.sendMessage({
                    action: 'builtinSummarizerAvailability',
                    ...(overrides?.summarizerOptions ? { options: overrides.summarizerOptions } : {})
                  });
                } catch {
                  return undefined;
                }
              })(),
              new Promise<undefined>(resolve => {
                timer = setTimeout(() => resolve(undefined), probeTimeoutMs);
              })
            ]);
            if (isRecord(response)) {
              const rawStatus =
                typeof response.status === 'string'
                  ? response.status
                  : typeof response.availability === 'string'
                    ? response.availability
                    : undefined;
              if (rawStatus !== undefined) {
                return normalizeAvailability(rawStatus);
              }
            }
            return 'unavailable';
          } catch {
            return 'unavailable';
          } finally {
            if (timer !== null) {
              clearTimeout(timer);
            }
          }
        };
      }
    }

    return checkBuiltInAvailability({
      globals,
      summarizerOptions: overrides?.summarizerOptions,
      languageModelOptions: overrides?.languageModelOptions,
      probeDocumentSummarizer
    });
  }

  handleBuiltinSummarizeResult(payload: BuiltinSummarizeResultPayload): boolean {
    const entry = this.pendingSummaries.get(payload.requestId);
    if (!entry) {
      return false;
    }
    this.pendingSummaries.delete(payload.requestId);
    clearTimeout(entry.timer);
    entry.cleanupAbort();

    if (payload.ok) {
      entry.resolve(payload.summary);
    } else {
      entry.reject(mapBridgeError(payload.error, payload.code));
    }
    return true;
  }

  pendingSummaryCount(): number {
    return this.pendingSummaries.size;
  }

  async *streamSummarize(
    text: string,
    summarizeOptions: BuiltinSummarizeOptions = {},
    signal?: AbortSignal
  ): AsyncGenerator<AIStreamEvent> {
    if (signal?.aborted) {
      throw new AIProviderError('Chrome Built-in Summarizer aborted.', {
        code: 'ABORTED',
        providerId: 'chromeBuiltin',
        retryable: false
      });
    }

    const globals = resolveBuiltInAIGlobals(this.options.globals);
    if (globals.Summarizer) {
      let emitted = false;
      try {
        for await (const ev of this.runDirectSummarizer(globals.Summarizer, text, summarizeOptions, signal)) {
          if (ev.type === 'text_delta') {
            emitted = true;
          }
          yield ev;
        }
        return;
      } catch (error: unknown) {
        const canDelegateToDocument =
          !emitted
          && !this.options.globals?.Summarizer
          && error instanceof AIProviderError
          && error.code === 'BUILTIN_AI_UNAVAILABLE'
          && this.resolveRuntime() !== null;
        if (!canDelegateToDocument) {
          throw error;
        }
      }
    }

    const summary = await this.requestDocumentSummary(text, summarizeOptions, signal);
    if (summary.length > 0) {
      yield { type: 'text_delta', text: summary };
    }
    yield { type: 'done', stopReason: 'stop' };
  }

  private async *runDirectSummarizer(
    summarizerApi: SummarizerNamespace,
    text: string,
    options: BuiltinSummarizeOptions,
    signal?: AbortSignal
  ): AsyncGenerator<AIStreamEvent> {
    const coreOpts: SummarizerCreateCoreOptions = {
      ...(options.type ? { type: options.type } : { type: 'key-points' }),
      ...(options.format ? { format: options.format } : { format: 'markdown' }),
      ...(options.length ? { length: options.length } : { length: 'medium' }),
      ...(options.expectedInputLanguages ? { expectedInputLanguages: options.expectedInputLanguages } : {}),
      ...(options.outputLanguage
        ? { outputLanguage: options.outputLanguage }
        : this.options.defaultOutputLanguage
          ? { outputLanguage: this.options.defaultOutputLanguage }
          : {})
    };

    let availability: BuiltInAIAvailability;
    try {
      availability = normalizeAvailability(await summarizerApi.availability(coreOpts));
    } catch (error: unknown) {
      throw normalizeBuiltInError(error);
    }

    if (availability === 'unavailable') {
      throw new AIProviderError('Chrome Built-in Summarizer is unavailable on this device or language.', {
        code: 'BUILTIN_AI_UNAVAILABLE',
        providerId: 'chromeBuiltin',
        retryable: false
      });
    }

    let session: Summarizer | null = null;
    try {
      session = await summarizerApi.create({
        ...coreOpts,
        ...(options.sharedContext ? { sharedContext: options.sharedContext } : {}),
        ...(signal ? { signal } : {}),
        ...(this.options.onDownloadProgress ? { monitor: attachDownloadMonitor(this.options.onDownloadProgress) } : {})
      });

      const summarizeCallOpts: SummarizerSummarizeOptions = {
        ...(options.context ? { context: options.context } : {}),
        ...(signal ? { signal } : {})
      };

      if (typeof session.summarizeStreaming === 'function') {
        const stream = session.summarizeStreaming(text, summarizeCallOpts);
        for await (const chunk of iterateTextStream(stream, signal)) {
          yield { type: 'text_delta', text: chunk };
        }
      } else {
        const result = await session.summarize(text, summarizeCallOpts);
        if (signal?.aborted) {
          throw new AIProviderError('Chrome Built-in AI stream aborted.', {
            code: 'ABORTED',
            providerId: 'chromeBuiltin',
            retryable: false
          });
        }
        if (result.length > 0) {
          yield { type: 'text_delta', text: result };
        }
      }

      yield { type: 'done', stopReason: 'stop' };
    } catch (error: unknown) {
      throw normalizeBuiltInError(error);
    } finally {
      if (session) {
        try {
          session.destroy();
        } catch {
          // Ignore destroy cleanup errors.
        }
      }
    }
  }

  private async requestDocumentSummary(text: string, options: BuiltinSummarizeOptions, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw new AIProviderError('Chrome Built-in Summarizer request aborted.', {
        code: 'ABORTED',
        providerId: 'chromeBuiltin',
        retryable: false
      });
    }

    const runtime = this.resolveRuntime();

    if (!runtime) {
      throw new AIProviderError('Chrome Built-in Summarizer requires an open extension page (Side Panel).', {
        code: 'BUILTIN_AI_NO_DOCUMENT',
        providerId: 'chromeBuiltin',
        retryable: false
      });
    }

    const requestId = nextSummarizeRequestId();
    const timeoutMs = this.options.summarizeTimeoutMs ?? DEFAULT_SUMMARIZE_TIMEOUT_MS;

    const pendingPromise = new Promise<string>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        cleanupAbort();
        this.pendingSummaries.delete(requestId);
      };

      const onAbort = (): void => {
        cleanup();
        reject(
          new AIProviderError('Chrome Built-in Summarizer request aborted.', {
            code: 'ABORTED',
            providerId: 'chromeBuiltin',
            retryable: false
          })
        );
      };

      const cleanupAbort = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(
          new AIProviderError(`Chrome Built-in Summarizer timed out after ${timeoutMs}ms.`, {
            code: 'TIMEOUT',
            providerId: 'chromeBuiltin',
            retryable: true
          })
        );
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      this.pendingSummaries.set(requestId, {
        resolve,
        reject,
        timer,
        cleanupAbort
      });
    });

    const message: BuiltinSummarizeRequestEvent = {
      action: 'builtinSummarizeRequest',
      requestId,
      text,
      options
    };

    void (async () => {
      try {
        const directReply = await runtime.sendMessage(message);
        if (isRecord(directReply)) {
          if (directReply.ok === true && typeof directReply.summary === 'string') {
            this.handleBuiltinSummarizeResult({ requestId, ok: true, summary: directReply.summary });
          } else if (directReply.ok === false && typeof directReply.error === 'string') {
            this.handleBuiltinSummarizeResult({
              requestId,
              ok: false,
              error: directReply.error,
              code: typeof directReply.code === 'string' ? directReply.code : undefined
            });
          } else if (directReply.success === true && isRecord(directReply.data) && typeof directReply.data.summary === 'string') {
            this.handleBuiltinSummarizeResult({ requestId, ok: true, summary: directReply.data.summary });
          } else if (directReply.success === false && typeof directReply.error === 'string') {
            this.handleBuiltinSummarizeResult({
              requestId,
              ok: false,
              error: directReply.error,
              code: typeof directReply.code === 'string' ? directReply.code : undefined
            });
          }
        }
      } catch (sendError: unknown) {
        const errMsg = sendError instanceof Error ? sendError.message : String(sendError ?? '');
        if (/receiving end does not exist|message port closed/i.test(errMsg)) {
          this.handleBuiltinSummarizeResult({
            requestId,
            ok: false,
            error: 'Chrome Built-in Summarizer requires an open extension page (Side Panel).',
            code: 'BUILTIN_AI_NO_DOCUMENT'
          });
        } else {
          this.handleBuiltinSummarizeResult({
            requestId,
            ok: false,
            error: sanitizeErrorMessage(errMsg || 'Failed to reach Chrome Built-in Summarizer document host.'),
            code: 'BUILTIN_AI_NO_DOCUMENT'
          });
        }
      }
    })();

    return await pendingPromise;
  }

  async *streamLanguageModel(request: AIRequest): AsyncGenerator<AIStreamEvent> {
    assertBuiltInCapabilities(request);

    const globals = resolveBuiltInAIGlobals(this.options.globals);
    const lm = globals.LanguageModel;
    if (!lm) {
      throw new AIProviderError('Chrome Built-in LanguageModel API is unavailable in this browser.', {
        code: 'BUILTIN_AI_UNAVAILABLE',
        providerId: 'chromeBuiltin',
        retryable: false
      });
    }

    const lang = this.options.defaultOutputLanguage ?? 'en';
    const expectedInputs: LanguageModelExpected[] = [{ type: 'text', languages: [lang] }];
    const expectedOutputs: LanguageModelExpected[] = [{ type: 'text', languages: [lang] }];
    const availabilityOpts: LanguageModelCreateCoreOptions = {
      expectedInputs,
      expectedOutputs
    };

    let availability: BuiltInAIAvailability;
    try {
      availability = normalizeAvailability(await lm.availability(availabilityOpts));
    } catch (error: unknown) {
      throw normalizeBuiltInError(error);
    }

    if (availability === 'unavailable') {
      throw new AIProviderError('Chrome Built-in LanguageModel is unavailable on this device.', {
        code: 'BUILTIN_AI_UNAVAILABLE',
        providerId: 'chromeBuiltin',
        retryable: false
      });
    }

    const sampling = await resolveLanguageModelSampling(lm, request.temperature, request.topK);

    // Split messages into history (for initialPrompts) and trailing promptInput.
    const lastMsg = request.messages[request.messages.length - 1];
    let historySource: readonly AIMessage[];
    let promptInput: string;
    if (lastMsg && lastMsg.role === 'user') {
      historySource = request.messages.slice(0, -1);
      promptInput = extractMessageText(lastMsg);
    } else {
      historySource = request.messages;
      promptInput = '';
    }

    const historyMessages: LanguageModelMessage[] = [];
    for (const msg of historySource) {
      const content = extractMessageText(msg);
      if (content.length === 0) {
        continue;
      }
      historyMessages.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content
      });
    }

    const trimmedSystem = request.systemPrompt.trim();
    const initialPrompts: LanguageModelCreateOptions['initialPrompts'] =
      trimmedSystem.length > 0
        ? [{ role: 'system', content: trimmedSystem }, ...historyMessages]
        : historyMessages.length > 0
          ? historyMessages
          : undefined;

    let session: LanguageModel | null = null;
    try {
      const createOpts: LanguageModelCreateOptions = {
        expectedInputs,
        expectedOutputs,
        ...sampling,
        ...(initialPrompts ? { initialPrompts } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        ...(this.options.onDownloadProgress ? { monitor: attachDownloadMonitor(this.options.onDownloadProgress) } : {})
      };

      session = await lm.create(createOpts);

      const promptOptions: LanguageModelPromptOptions = {
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.jsonSchema ? { responseConstraint: request.jsonSchema } : {})
      };

      const stream = session.promptStreaming(promptInput, promptOptions);
      for await (const chunk of iterateTextStream(stream, request.signal)) {
        yield { type: 'text_delta', text: chunk };
      }

      const usage = readLanguageModelUsage(session);
      if (usage) {
        yield { type: 'usage', usage };
      }
      yield {
        type: 'done',
        stopReason: 'stop',
        ...(usage ? { usage } : {})
      };
    } catch (error: unknown) {
      throw normalizeBuiltInError(error);
    } finally {
      if (session) {
        try {
          session.destroy();
        } catch {
          // Ignore destroy cleanup errors.
        }
      }
    }
  }

  async *streamChat(request: AIRequest): AsyncGenerator<AIStreamEvent> {
    assertBuiltInCapabilities(request);

    const modelId = (request.modelId || 'automatic').trim().toLowerCase();
    const summaryText = request.messages.map(extractMessageText).filter(Boolean).join('\n\n');
    const sharedContext = request.systemPrompt.trim() || undefined;

    if (modelId === 'summarizer' || modelId === 'builtin-summarizer') {
      if (request.jsonSchema) {
        throw new AIProviderError('Chrome Built-in Summarizer does not support structured JSON schemas.', {
          code: 'UNSUPPORTED_CAPABILITY',
          providerId: 'chromeBuiltin',
          retryable: false
        });
      }
      // Explicit 'summarizer' model MUST NOT silently fall back to LanguageModel.
      yield* this.streamSummarize(summaryText, { sharedContext }, request.signal);
      return;
    }

    if (modelId === 'language-model') {
      yield* this.streamLanguageModel(request);
      return;
    }

    // 'automatic': try Summarizer first for summary role when no jsonSchema is requested,
    // falling back to LanguageModel if Summarizer is unavailable or no document is open.
    if (request.role === 'summary' && !request.jsonSchema) {
      let emittedText = false;
      try {
        for await (const event of this.streamSummarize(summaryText, { sharedContext }, request.signal)) {
          if (event.type === 'text_delta') {
            emittedText = true;
          }
          yield event;
        }
        return;
      } catch (error: unknown) {
        const canFallback =
          !emittedText
          && error instanceof AIProviderError
          && (error.code === 'BUILTIN_AI_UNAVAILABLE' || error.code === 'BUILTIN_AI_NO_DOCUMENT');
        if (!canFallback) {
          throw error;
        }
      }
    }

    yield* this.streamLanguageModel(request);
  }
}

const defaultBuiltInAIAdapter = new BuiltInAIAdapter();

export function handleBuiltinSummarizeResult(payload: BuiltinSummarizeResultPayload): boolean {
  return defaultBuiltInAIAdapter.handleBuiltinSummarizeResult(payload);
}

export function getDefaultBuiltInAIAdapter(): BuiltInAIAdapter {
  return defaultBuiltInAIAdapter;
}
