// Document-context bridge for Chrome 138+ Built-in AI `Summarizer` API.
// Service Workers do not expose `globalThis.Summarizer`; Side Panel handles
// `builtinSummarizeRequest` and `builtinSummarizerAvailability` messages safely.
// Layer: sidepanel (zero background imports, zero .then() chains).

import type { BuiltInAIAvailability, BuiltinSummarizeOptions, BuiltinSummarizeResultPayload } from '@/shared/types';

export type DocumentSummarizerNamespace = Pick<typeof Summarizer, 'availability' | 'create'>;

export interface BuiltinSummarizerBridgeRuntime {
  readonly onMessage?: {
    addListener: (listener: (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | undefined) => void;
    removeListener: (
      listener: (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | undefined
    ) => void;
  };
  readonly sendMessage?: (message: unknown) => Promise<unknown>;
}

export interface BuiltinSummarizerBridgeDeps {
  readonly summarizer?: DocumentSummarizerNamespace | null;
  readonly runtime?: BuiltinSummarizerBridgeRuntime | null;
}

export interface BuiltinSummarizerAvailabilityReply {
  readonly available: boolean;
  readonly status: BuiltInAIAvailability;
}

export type BuiltinSummarizeReply =
  | { readonly ok: true; readonly summary: string }
  | { readonly ok: false; readonly error: string; readonly code: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSummarizerNamespace(value: unknown): value is DocumentSummarizerNamespace {
  if (typeof value !== 'function' && (typeof value !== 'object' || value === null)) {
    return false;
  }
  const candidate = value as Partial<DocumentSummarizerNamespace>;
  return typeof candidate.availability === 'function' && typeof candidate.create === 'function';
}

function resolveSummarizer(override?: DocumentSummarizerNamespace | null): DocumentSummarizerNamespace | null {
  if (override !== undefined) {
    return isSummarizerNamespace(override) ? override : null;
  }
  try {
    const raw = (globalThis as Record<string, unknown>).Summarizer;
    return isSummarizerNamespace(raw) ? raw : null;
  } catch {
    return null;
  }
}

function resolveRuntime(override?: BuiltinSummarizerBridgeRuntime | null): BuiltinSummarizerBridgeRuntime | null {
  if (override !== undefined) {
    return override;
  }
  try {
    const rt = (globalThis as unknown as { chrome?: { runtime?: BuiltinSummarizerBridgeRuntime } }).chrome?.runtime;
    return rt ?? null;
  } catch {
    return null;
  }
}

function normalizeAvailability(value: unknown): BuiltInAIAvailability {
  if (value === 'available' || value === 'downloadable' || value === 'downloading' || value === 'unavailable') {
    return value;
  }
  if (value === 'readily') {
    return 'available';
  }
  if (value === 'after-download') {
    return 'downloadable';
  }
  return 'unavailable';
}

function buildCoreOptions(options?: BuiltinSummarizeOptions): SummarizerCreateCoreOptions {
  const core: SummarizerCreateCoreOptions = {
    type: options?.type ?? 'key-points',
    format: options?.format ?? 'markdown',
    length: options?.length ?? 'medium'
  };
  if (Array.isArray(options?.expectedInputLanguages) && options.expectedInputLanguages.length > 0) {
    core.expectedInputLanguages = options.expectedInputLanguages.filter(
      (lang): lang is string => typeof lang === 'string' && lang.trim().length > 0
    );
  }
  if (typeof options?.outputLanguage === 'string' && options.outputLanguage.trim().length > 0) {
    core.outputLanguage = options.outputLanguage.trim();
  }
  return core;
}

function classifySummarizerError(error: unknown): { code: string; message: string } {
  const name = error instanceof Error ? error.name : '';
  const rawMessage =
    error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : 'Chrome Built-in Summarizer failed.';

  if (name === 'AbortError' || /\baborted\b/i.test(rawMessage)) {
    return { code: 'ABORTED', message: 'Chrome Built-in Summarizer request aborted.' };
  }
  if (name === 'NotAllowedError' || name === 'InvalidStateError') {
    return {
      code: 'BUILTIN_AI_DOWNLOAD_REQUIRED',
      message: 'Chrome Built-in AI requires user activation to download the on-device model.'
    };
  }
  if (name === 'NotSupportedError') {
    return {
      code: 'UNSUPPORTED_LANGUAGE',
      message: `Chrome Built-in Summarizer does not support this language or configuration: ${rawMessage}`
    };
  }
  if (name === 'QuotaExceededError') {
    return {
      code: 'CONTEXT_LENGTH_EXCEEDED',
      message: `Chrome Built-in Summarizer input exceeded context limit: ${rawMessage}`
    };
  }
  return { code: 'BUILTIN_AI_UNAVAILABLE', message: rawMessage };
}

export async function queryDocumentSummarizerAvailability(
  options?: BuiltinSummarizeOptions,
  deps: BuiltinSummarizerBridgeDeps = {}
): Promise<BuiltinSummarizerAvailabilityReply> {
  const api = resolveSummarizer(deps.summarizer);
  if (!api) {
    return { available: false, status: 'unavailable' };
  }
  const coreOpts = buildCoreOptions(options);
  try {
    const raw = await api.availability(coreOpts);
    const status = normalizeAvailability(raw);
    return { available: status !== 'unavailable', status };
  } catch {
    return { available: false, status: 'unavailable' };
  }
}

export async function runDocumentSummarizer(
  text: string,
  options?: BuiltinSummarizeOptions,
  deps: BuiltinSummarizerBridgeDeps = {}
): Promise<BuiltinSummarizeReply> {
  const api = resolveSummarizer(deps.summarizer);
  if (!api) {
    return {
      ok: false,
      code: 'BUILTIN_AI_UNAVAILABLE',
      error: 'Chrome Built-in Summarizer API is unavailable in this browser.'
    };
  }

  const coreOpts = buildCoreOptions(options);
  let availability: BuiltInAIAvailability = 'unavailable';
  try {
    availability = normalizeAvailability(await api.availability(coreOpts));
  } catch (error: unknown) {
    const classified = classifySummarizerError(error);
    return { ok: false, code: classified.code, error: classified.message };
  }

  // Strictly refuse to call Summarizer.create() when availability is 'unavailable'.
  if (availability === 'unavailable') {
    return {
      ok: false,
      code: 'BUILTIN_AI_UNAVAILABLE',
      error: 'Chrome Built-in Summarizer is unavailable on this device or language.'
    };
  }

  let summarizer: Summarizer | null = null;
  try {
    const createOpts: SummarizerCreateOptions = {
      ...coreOpts,
      ...(typeof options?.sharedContext === 'string' && options.sharedContext.trim().length > 0
        ? { sharedContext: options.sharedContext }
        : {})
    };
    summarizer = await api.create(createOpts);
    const callOpts: SummarizerSummarizeOptions = {
      ...(typeof options?.context === 'string' && options.context.trim().length > 0 ? { context: options.context } : {})
    };
    const summary = await summarizer.summarize(text, callOpts);
    return { ok: true, summary: typeof summary === 'string' ? summary : String(summary ?? '') };
  } catch (error: unknown) {
    const classified = classifySummarizerError(error);
    return { ok: false, code: classified.code, error: classified.message };
  } finally {
    if (summarizer) {
      try {
        summarizer.destroy();
      } catch {
        // Ignore cleanup errors on already-destroyed summarizer instances.
      }
    }
  }
}

export function createBuiltinSummarizerListener(
  deps: BuiltinSummarizerBridgeDeps = {}
): (message: unknown, sender: unknown, sendResponse: (response?: unknown) => void) => boolean | undefined {
  const runtime = resolveRuntime(deps.runtime);

  return (message: unknown, _sender: unknown, sendResponse: (response?: unknown) => void): boolean | undefined => {
    if (!isPlainRecord(message)) {
      return undefined;
    }

    const action = message.action;
    if (action === 'builtinSummarizerAvailability') {
      const options = isPlainRecord(message.options)
        ? (message.options as BuiltinSummarizeOptions)
        : isPlainRecord(message.payload)
          ? (message.payload as BuiltinSummarizeOptions)
          : undefined;
      void (async () => {
        const reply = await queryDocumentSummarizerAvailability(options, deps);
        try {
          sendResponse(reply);
        } catch {
          // Ignore closed channel responses.
        }
      })();
      return true;
    }

    if (action === 'builtinSummarizeRequest') {
      const requestId = typeof message.requestId === 'string' ? message.requestId : '';
      const text = typeof message.text === 'string' ? message.text : '';
      const options = isPlainRecord(message.options) ? (message.options as BuiltinSummarizeOptions) : undefined;

      void (async () => {
        const result = await runDocumentSummarizer(text, options, deps);
        let directReplied = false;
        try {
          sendResponse(result);
          directReplied = true;
        } catch {
          directReplied = false;
        }

        // Also notify background via builtinSummarizeResult if direct response failed and requestId exists.
        if (!directReplied && requestId && typeof runtime?.sendMessage === 'function') {
          const payload: BuiltinSummarizeResultPayload = result.ok
            ? { requestId, ok: true, summary: result.summary }
            : { requestId, ok: false, error: result.error, code: result.code };
          try {
            await runtime.sendMessage({ action: 'builtinSummarizeResult', payload });
          } catch {
            // Ignore closed SW runtime errors.
          }
        }
      })();
      return true;
    }

    return undefined;
  };
}

export function installBuiltinSummarizerBridge(deps: BuiltinSummarizerBridgeDeps = {}): () => void {
  const runtime = resolveRuntime(deps.runtime);
  const onMessage = runtime?.onMessage;
  if (!onMessage || typeof onMessage.addListener !== 'function') {
    return () => {};
  }

  const listener = createBuiltinSummarizerListener(deps);
  let active = true;
  try {
    onMessage.addListener(listener);
  } catch {
    active = false;
  }

  return () => {
    if (!active) {
      return;
    }
    active = false;
    try {
      onMessage.removeListener?.(listener);
    } catch {
      // Ignore invalidated extension context errors.
    }
  };
}
