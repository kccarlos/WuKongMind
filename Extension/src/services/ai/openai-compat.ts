// Direct fetch SSE streaming client for OpenAI-compatible providers:
// OpenRouter, OpenAI, Groq, xAI Grok, DeepSeek, NVIDIA NIM, and LM Studio.

import type {
  AgentTokenUsage,
  AIMessage,
  AIRequest,
  AIStreamEvent,
  ModelInfo,
  ProviderCredentials,
  ProviderId,
  ToolCall
} from '@/shared/types';
import { AIProviderError, DEFAULT_SYNC_ROLES_CONFIG, PROVIDER_DEFAULTS } from '@/shared/types';
import { canonicalJsonStringify } from './anthropic';
import { classifyFetchError, classifyHttpStatus, createCombinedAbortSignal, isRecord, sanitizeErrorMessage, toDataUri } from './errors';
import { iterateSseEvents } from './sse';
import { buildRedactedWireExchange, collectCredentialSecrets, WireBodyAccumulator } from './wire';

export const OPENAI_COMPAT_PROVIDERS = ['openrouter', 'openai', 'groq', 'xai', 'deepseek', 'nvidia', 'lmstudio'] as const;
export type OpenAICompatProviderId = (typeof OPENAI_COMPAT_PROVIDERS)[number];

const OPENAI_COMPAT_SET = new Set<string>(OPENAI_COMPAT_PROVIDERS);

const PROVIDERS_SENDING_STREAM_OPTIONS = new Set<OpenAICompatProviderId>(['openai', 'openrouter', 'groq', 'xai', 'deepseek']);

export const NON_CHAT_MODEL_PATTERN =
  /(^|[^a-z])(embed\w*|tts|whisper|transcribe|audio|realtime|live|image|images|imagine|dall-e|sora|video|veo|imagen|lyria|moderation|guard|rerank|computer-use|aqa|babbage|davinci)([^a-z]|$)/i;

export interface OpenAICompatClientOptions {
  fetchImpl?: typeof fetch;
  knownSecrets?: readonly string[];
  now?: () => number;
  timeoutMs?: number;
}

export function isOpenAICompatProvider(providerId: ProviderId): providerId is OpenAICompatProviderId {
  return OPENAI_COMPAT_SET.has(providerId);
}

export function normalizeOpenAIBaseUrl(providerId: OpenAICompatProviderId, rawBaseUrl?: string): string {
  const fallback = PROVIDER_DEFAULTS[providerId].defaultBaseUrl;
  let base = (rawBaseUrl?.trim() || fallback).replace(/\/+$/, '');
  if (providerId === 'lmstudio' && !/\/v1$/i.test(base)) {
    base = `${base}/v1`;
  }
  return base;
}

export function isReasoningOrFixedTempModel(modelId: string): boolean {
  const stripped = modelId
    .trim()
    .toLowerCase()
    .replace(/^(?:openai|anthropic|deepseek|x-ai|xai)\//, '')
    .replace(/:[^:]+$/, '');

  if (/^o\d+(?:-|$)/.test(stripped)) {
    return true;
  }
  if (/^codex(?:-|$)/.test(stripped)) {
    return true;
  }
  if (stripped.startsWith('gpt-4o-search-preview') || stripped.startsWith('gpt-4o-mini-search-preview')) {
    return true;
  }
  const gptMatch = /^gpt-([5-9]|\d{2,})(?:\.(\d+))?(?:-(.+))?$/.exec(stripped);
  if (gptMatch) {
    const minor = gptMatch[2];
    const variant = gptMatch[3] ?? '';
    if (minor === undefined && variant.startsWith('chat')) {
      return false;
    }
    return true;
  }
  if (/^deepseek-(?:r1|reasoner)(?:-|$)/.test(stripped)) {
    return true;
  }
  if (/^grok-3-mini(?:-|$)/.test(stripped)) {
    return true;
  }
  if (/^grok-([4-9]|\d{2,})(?:[.-]|$)/.test(stripped) && !stripped.includes('non-reasoning')) {
    return true;
  }
  if (/^claude-(?:sonnet-5|opus-5|fable-5|opus-4[.-][78])(?:[.-]|$)/.test(stripped)) {
    return true;
  }
  return false;
}

function usesMaxCompletionTokens(providerId: OpenAICompatProviderId, modelId: string): boolean {
  if (providerId !== 'openai') {
    return false;
  }
  const stripped = modelId
    .trim()
    .toLowerCase()
    .replace(/^openai\//, '');
  return /^o\d+(?:-|$)/.test(stripped) || /^gpt-([5-9]|\d{2,})(?:[.-]|$)/.test(stripped);
}

export function buildOpenAICompatHeaders(
  providerId: OpenAICompatProviderId,
  credentials: ProviderCredentials,
  isPost: boolean
): Record<string, string> {
  const headers: Record<string, string> = isPost
    ? {
        'Content-Type': 'application/json',
        // NVIDIA NIM buffers the full SSE stream unless Accept: text/event-stream is present.
        Accept: 'text/event-stream'
      }
    : {
        Accept: 'application/json'
      };

  const apiKey = credentials.apiKey?.trim() ?? '';
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  if (providerId === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/kccarlos/WuKongMind';
    headers['X-Title'] = 'WukongMind';
  }

  return headers;
}

function convertMessagesForOpenAI(systemPrompt: string, messages: readonly AIMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (systemPrompt.trim().length > 0) {
    out.push({ role: 'system', content: systemPrompt });
  }

  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      out.push({ role: msg.role, content: msg.content });
      continue;
    }

    if (msg.role === 'assistant') {
      const textSegments: string[] = [];
      const toolCalls: Record<string, unknown>[] = [];
      for (const part of msg.content) {
        if (part.type === 'text' && part.text.length > 0) {
          textSegments.push(part.text);
        } else if (part.type === 'tool_call') {
          toolCalls.push({
            id: part.id,
            type: 'function',
            function: {
              name: part.name,
              arguments: part.rawArgumentsJson ?? canonicalJsonStringify(part.arguments)
            }
          });
        }
      }
      const combinedText = textSegments.join('');
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content: combinedText.length === 0 && toolCalls.length > 0 ? null : combinedText
      };
      if (toolCalls.length > 0) {
        entry.tool_calls = toolCalls;
      }
      out.push(entry);
      continue;
    }

    const toolResults = msg.content.filter(part => part.type === 'tool_result');
    if (toolResults.length > 0) {
      const attachedImages: Array<{ mediaType: string; data: string }> = [];
      for (const res of toolResults) {
        out.push({
          role: 'tool',
          tool_call_id: res.toolCallId,
          content: res.content
        });
        if (res.images && res.images.length > 0) {
          attachedImages.push(...res.images);
        }
      }

      const trailingParts: Record<string, unknown>[] = [];
      const trailingTexts: string[] = [];
      let hasTrailingImage = attachedImages.length > 0;

      for (const part of msg.content) {
        if (part.type === 'text' && part.text.length > 0) {
          trailingTexts.push(part.text);
          trailingParts.push({ type: 'text', text: part.text });
        } else if (part.type === 'image') {
          hasTrailingImage = true;
          trailingParts.push({
            type: 'image_url',
            image_url: { url: toDataUri(part.mediaType, part.data) }
          });
        }
      }

      if (attachedImages.length > 0) {
        if (trailingTexts.length === 0) {
          trailingParts.unshift({ type: 'text', text: 'Tool screenshot(s) attached.' });
        }
        for (const img of attachedImages) {
          trailingParts.push({
            type: 'image_url',
            image_url: { url: toDataUri(img.mediaType, img.data) }
          });
        }
      }

      if (hasTrailingImage) {
        out.push({ role: 'user', content: trailingParts });
      } else if (trailingTexts.length > 0) {
        out.push({ role: 'user', content: trailingTexts.join('') });
      }
      continue;
    }

    const hasImage = msg.content.some(part => part.type === 'image');
    if (!hasImage) {
      const text = msg.content
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map(part => part.text)
        .join('');
      out.push({ role: msg.role, content: text });
    } else {
      const contentParts: Record<string, unknown>[] = [];
      for (const part of msg.content) {
        if (part.type === 'text') {
          contentParts.push({ type: 'text', text: part.text });
        } else if (part.type === 'image') {
          contentParts.push({
            type: 'image_url',
            image_url: { url: toDataUri(part.mediaType, part.data) }
          });
        }
      }
      out.push({ role: 'user', content: contentParts });
    }
  }

  return out;
}

const CACHE_MARKER = Object.freeze({ type: 'ephemeral' });

// OpenRouter passes Anthropic prompt caching through only with explicit cache_control on content parts.
export function isOpenRouterAnthropicModel(modelId: string): boolean {
  return /^~?anthropic\//i.test(modelId.trim());
}

function markedParts(content: unknown): Record<string, unknown>[] | undefined {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content, cache_control: CACHE_MARKER }] : undefined;
  }
  if (Array.isArray(content) && content.length > 0) {
    const parts = content as Record<string, unknown>[];
    return [...parts.slice(0, -1), { ...parts[parts.length - 1], cache_control: CACHE_MARKER }];
  }
  return undefined;
}

/**
 * Two breakpoints, as on the direct Anthropic path: the system prompt (Anthropic renders tools before it, so tools and
 * system are cached together) and the last block of the newest message (the whole history). Earlier messages keep
 * their plain form, so the next request's prefix is byte-identical up to the previous breakpoint.
 */
function addOpenRouterCacheMarkers(messages: Record<string, unknown>[]): void {
  const first = messages[0];
  if (first?.role === 'system') {
    const parts = markedParts(first.content);
    if (parts) {
      messages[0] = { ...first, content: parts };
    }
  }
  const lastIndex = messages.length - 1;
  const last = messages[lastIndex];
  if (lastIndex > 0 && last) {
    const parts = markedParts(last.content);
    if (parts) {
      messages[lastIndex] = { ...last, content: parts };
    }
  }
}

type ResponseFormatMode = 'json_schema' | 'json_object' | 'none';

export interface OpenAIRequestBuildFlags {
  includeStreamOptions: boolean;
  responseFormatMode: ResponseFormatMode;
  maxTokensOverride?: number;
}

/** Output room for the thoughts of a model that always thinks: they count against the same limit as the answer. */
const THINKING_ROOM = 16_384;

function isOpenRouterDefaultModel(providerId: OpenAICompatProviderId, modelId: string): boolean {
  return providerId === 'openrouter' && modelId === DEFAULT_SYNC_ROLES_CONFIG.summary.modelId;
}

/** The output limit the first attempt asks for. */
function firstTokenLimit(providerId: OpenAICompatProviderId, request: AIRequest): number | undefined {
  const { maxTokens, modelId } = request;
  return maxTokens !== undefined && isOpenRouterDefaultModel(providerId, modelId) ? maxTokens + THINKING_ROOM : maxTokens;
}

export function buildOpenAICompatRequestBody(
  providerId: OpenAICompatProviderId,
  request: AIRequest,
  flags: OpenAIRequestBuildFlags
): Record<string, unknown> {
  let effectiveSystemPrompt = request.systemPrompt;
  if (request.jsonSchema && flags.responseFormatMode === 'json_object') {
    const schemaNote = `Respond strictly with a valid JSON object matching this schema:\n${canonicalJsonStringify(request.jsonSchema)}`;
    effectiveSystemPrompt = effectiveSystemPrompt.trim() ? `${effectiveSystemPrompt}\n\n${schemaNote}` : schemaNote;
  }

  const body: Record<string, unknown> = {
    model: request.modelId,
    stream: true,
    messages: convertMessagesForOpenAI(effectiveSystemPrompt, request.messages)
  };

  if (flags.includeStreamOptions) {
    body.stream_options = { include_usage: true };
  }

  if (providerId === 'openrouter' && isOpenRouterAnthropicModel(request.modelId)) {
    addOpenRouterCacheMarkers(body.messages as Record<string, unknown>[]);
  }

  // The default model always thinks, and at the most when nothing is said. Its maker fixes the temperature.
  const isDefaultModel = isOpenRouterDefaultModel(providerId, request.modelId);
  if (isDefaultModel) {
    body.reasoning = { effort: 'low' };
  }

  if (request.temperature !== undefined && !isDefaultModel && !isReasoningOrFixedTempModel(request.modelId)) {
    body.temperature = request.temperature;
  }

  const effectiveMaxTokens = flags.maxTokensOverride ?? firstTokenLimit(providerId, request);
  if (effectiveMaxTokens !== undefined) {
    if (usesMaxCompletionTokens(providerId, request.modelId)) {
      body.max_completion_tokens = effectiveMaxTokens;
    } else {
      body.max_tokens = effectiveMaxTokens;
    }
  }

  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema
      }
    }));
  }

  if (request.jsonSchema && flags.responseFormatMode !== 'none') {
    if (flags.responseFormatMode === 'json_schema') {
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'wukong_output',
          strict: false,
          schema: request.jsonSchema
        }
      };
    } else {
      body.response_format = { type: 'json_object' };
    }
  }

  return body;
}

const TOKEN_BUDGET_STEPS = [16_384, 8192, 4096, 2048, 1024];

/** Smaller max_tokens to retry with when a provider refuses the budget (credits or the model's output limit). */
function buildTokenBudgetStepDown(requested?: number): number[] {
  return TOKEN_BUDGET_STEPS.filter(value => (requested === undefined ? value <= 4096 : value < requested));
}

interface PendingOpenAIToolCall {
  id: string;
  name: string;
  argsText: string;
  parsedObj?: Record<string, unknown>;
}

function extractOpenAIUsage(chunk: Record<string, unknown>): AgentTokenUsage | undefined {
  const xGroq = isRecord(chunk.x_groq) ? chunk.x_groq : undefined;
  const rawUsage = isRecord(chunk.usage) ? chunk.usage : xGroq && isRecord(xGroq.usage) ? xGroq.usage : undefined;
  if (!rawUsage) {
    return undefined;
  }
  const promptDetails = isRecord(rawUsage.prompt_tokens_details) ? rawUsage.prompt_tokens_details : undefined;
  const cacheRead =
    promptDetails && typeof promptDetails.cached_tokens === 'number'
      ? promptDetails.cached_tokens
      : typeof rawUsage.prompt_cache_hit_tokens === 'number'
        ? rawUsage.prompt_cache_hit_tokens
        : undefined;

  // OpenRouter reports Anthropic cache writes next to cached (read) tokens.
  const cacheWrite = promptDetails && typeof promptDetails.cache_write_tokens === 'number' ? promptDetails.cache_write_tokens : undefined;

  return {
    inputTokens: Number(rawUsage.prompt_tokens ?? 0),
    outputTokens: Number(rawUsage.completion_tokens ?? 0),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {})
  };
}

function finalizePendingOpenAICall(index: number, entry: PendingOpenAIToolCall): ToolCall {
  const id = entry.id || `call-${index}`;
  if (entry.parsedObj) {
    return { id, name: entry.name, arguments: entry.parsedObj };
  }
  const trimmed = entry.argsText.trim();
  if (trimmed.length === 0) {
    return { id, name: entry.name, arguments: {} };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isRecord(parsed)) {
      return { id, name: entry.name, arguments: parsed };
    }
    return { id, name: entry.name, arguments: {}, rawArgumentsJson: entry.argsText };
  } catch {
    return { id, name: entry.name, arguments: {}, rawArgumentsJson: entry.argsText };
  }
}

function isCompleteJsonObject(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return false;
  }
  try {
    return isRecord(JSON.parse(trimmed) as unknown);
  } catch {
    return false;
  }
}

function resolveOmittedToolCallIndex(
  pendingCalls: Map<number, PendingOpenAIToolCall>,
  pos: number,
  chunkCallCount: number,
  rawId: string,
  rawName: string,
  usedInChunk: ReadonlySet<number>
): number {
  if (rawId) {
    for (const [existingIdx, existingEntry] of pendingCalls.entries()) {
      if (existingEntry.id === rawId) {
        return existingIdx;
      }
    }
  }

  if (pos === 0 && chunkCallCount === 1 && !rawId && pendingCalls.size > 0) {
    const latestIdx = Math.max(...pendingCalls.keys());
    const latest = pendingCalls.get(latestIdx);
    if (!latest) {
      return latestIdx;
    }
    const latestComplete = Boolean(latest.name && (latest.parsedObj !== undefined || isCompleteJsonObject(latest.argsText)));
    if (rawName.length > 0 && latestComplete) {
      return latestIdx + 1;
    }
    return latestIdx;
  }

  if (usedInChunk.has(pos)) {
    return Math.max(-1, ...pendingCalls.keys()) + 1;
  }

  const existing = pendingCalls.get(pos);
  if (!existing) {
    return pos;
  }

  const hasDistinctId = Boolean(existing.id && rawId && existing.id !== rawId);
  const startsNewCallAfterComplete = Boolean(
    existing.name
      && (existing.parsedObj !== undefined || isCompleteJsonObject(existing.argsText))
      && (rawId.length > 0 || rawName.length > 0)
  );
  if (hasDistinctId || startsNewCallAfterComplete) {
    return Math.max(-1, ...pendingCalls.keys()) + 1;
  }

  return pos;
}

function applyOpenAIChunkDelta(
  chunk: Record<string, unknown>,
  pendingCalls: Map<number, PendingOpenAIToolCall>,
  state: { finishReason?: string; lastUsage?: AgentTokenUsage },
  providerId: OpenAICompatProviderId,
  knownSecrets: readonly string[]
): string[] {
  if (isRecord(chunk.error)) {
    const rawMsg = typeof chunk.error.message === 'string' ? chunk.error.message : 'Provider stream error';
    const status = typeof chunk.error.code === 'number' ? chunk.error.code : undefined;
    throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} stream error: ${sanitizeErrorMessage(rawMsg, knownSecrets)}`, {
      code: status === 429 ? 'RATE_LIMITED' : status && status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR',
      providerId,
      retryable: status === 429 || (status !== undefined && status >= 500),
      status
    });
  }

  const usage = extractOpenAIUsage(chunk);
  if (usage) {
    state.lastUsage = usage;
  }

  const textDeltas: string[] = [];
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
  if (!firstChoice) {
    return textDeltas;
  }

  if (typeof firstChoice.finish_reason === 'string' && firstChoice.finish_reason.length > 0) {
    state.finishReason = firstChoice.finish_reason;
  }

  const delta = isRecord(firstChoice.delta) ? firstChoice.delta : isRecord(firstChoice.message) ? firstChoice.message : undefined;
  if (!delta) {
    return textDeltas;
  }

  if (typeof delta.content === 'string' && delta.content.length > 0) {
    textDeltas.push(delta.content);
  }

  if (Array.isArray(delta.tool_calls)) {
    const usedInChunk = new Set<number>();
    for (let pos = 0; pos < delta.tool_calls.length; pos += 1) {
      const rawCall = delta.tool_calls[pos];
      if (!isRecord(rawCall)) {
        continue;
      }
      const rawId = typeof rawCall.id === 'string' && rawCall.id.length > 0 ? rawCall.id : '';
      const fn = isRecord(rawCall.function) ? rawCall.function : undefined;
      const rawName = fn && typeof fn.name === 'string' && fn.name.length > 0 ? fn.name : '';

      let idx: number;
      if (typeof rawCall.index === 'number') {
        idx = rawCall.index;
      } else {
        idx = resolveOmittedToolCallIndex(pendingCalls, pos, delta.tool_calls.length, rawId, rawName, usedInChunk);
      }
      usedInChunk.add(idx);

      const entry = pendingCalls.get(idx) ?? { id: '', name: '', argsText: '' };

      if (rawId) {
        entry.id = rawId;
      }

      if (fn) {
        if (typeof fn.name === 'string' && fn.name.length > 0 && fn.name !== entry.name) {
          entry.name = !entry.name || fn.name.startsWith(entry.name) ? fn.name : entry.name + fn.name;
        }
        if (typeof fn.arguments === 'string') {
          entry.argsText += fn.arguments;
        } else if (isRecord(fn.arguments)) {
          entry.parsedObj = fn.arguments;
        }
      }

      pendingCalls.set(idx, entry);
    }
  }

  return textDeltas;
}

export async function* streamOpenAICompatChat(
  request: AIRequest,
  credentials: ProviderCredentials,
  options: OpenAICompatClientOptions = {}
): AsyncGenerator<AIStreamEvent> {
  const providerId = request.providerId;
  if (!isOpenAICompatProvider(providerId)) {
    throw new AIProviderError(`Provider "${providerId}" is not OpenAI-compatible.`, {
      code: 'UNSUPPORTED_PROVIDER',
      providerId,
      retryable: false
    });
  }

  const apiKey = credentials.apiKey?.trim() ?? '';
  if (PROVIDER_DEFAULTS[providerId].requiresApiKey && !apiKey) {
    throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} API key is missing.`, {
      code: 'MISSING_API_KEY',
      providerId,
      retryable: false
    });
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const knownSecrets = collectCredentialSecrets(credentials, options.knownSecrets);
  const baseUrl = normalizeOpenAIBaseUrl(providerId, credentials.baseUrl);
  const url = `${baseUrl}/chat/completions`;
  const headers = buildOpenAICompatHeaders(providerId, credentials, true);

  let includeStreamOptions = PROVIDERS_SENDING_STREAM_OPTIONS.has(providerId);
  let responseFormatMode: ResponseFormatMode = request.jsonSchema ? (providerId === 'deepseek' ? 'json_object' : 'json_schema') : 'none';
  const stepDownQueue = buildTokenBudgetStepDown(firstTokenLimit(providerId, request));
  let maxTokensOverride: number | undefined;

  let response: Response | null = null;
  let requestBody = '';
  let startedAt = now();
  let lastErrorText = '';
  let lastResponseHeaders: Headers | undefined;
  let lastStatus: number | undefined;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    startedAt = now();
    requestBody = JSON.stringify(
      buildOpenAICompatRequestBody(providerId, request, {
        includeStreamOptions,
        responseFormatMode,
        maxTokensOverride
      })
    );

    let candidate: Response;
    try {
      candidate = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: requestBody,
        signal: request.signal
      });
    } catch (error: unknown) {
      throw classifyFetchError(providerId, error, request.signal, knownSecrets);
    }

    if (candidate.ok) {
      response = candidate;
      break;
    }

    lastStatus = candidate.status;
    lastResponseHeaders = candidate.headers;
    lastErrorText = await candidate.text().catch(() => '');

    if ((candidate.status === 400 || candidate.status === 422) && includeStreamOptions) {
      if (/stream_options|extra_forbidden|extra inputs are not permitted|unknown field/i.test(lastErrorText)) {
        includeStreamOptions = false;
        continue;
      }
    }

    if ((candidate.status === 400 || candidate.status === 422) && responseFormatMode !== 'none') {
      if (/response_format|json_schema|structured output/i.test(lastErrorText)) {
        responseFormatMode = responseFormatMode === 'json_schema' ? 'json_object' : 'none';
        continue;
      }
    }

    const refusesBudget = candidate.status === 402 || candidate.status === 400 || candidate.status === 422;
    const namesBudget = /max_tokens|max_completion_tokens|max output/i.test(lastErrorText);
    // "max_tokens is not supported" is about the parameter, not its size: a smaller value would be refused too.
    if (refusesBudget && namesBudget && !/not supported|unsupported/i.test(lastErrorText) && stepDownQueue.length > 0) {
      maxTokensOverride = stepDownQueue.shift();
      continue;
    }

    break;
  }

  if (!response) {
    const status = lastStatus ?? 500;
    if (request.recordWire) {
      yield {
        type: 'wire',
        exchange: buildRedactedWireExchange(
          {
            url,
            method: 'POST',
            requestHeaders: headers,
            requestBody,
            status,
            responseHeaders: lastResponseHeaders,
            responseBody: lastErrorText,
            durationMs: Math.max(0, now() - startedAt),
            providerId,
            modelId: request.modelId
          },
          { knownSecrets }
        )
      };
    }
    throw classifyHttpStatus(providerId, status, lastErrorText, lastResponseHeaders, knownSecrets, now());
  }

  const pendingCalls = new Map<number, PendingOpenAIToolCall>();
  const state: { finishReason?: string; lastUsage?: AgentTokenUsage } = {};
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';

  // Non-streaming JSON fallback if an OpenAI-compatible server responds with application/json.
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const rawText = await response.text();
    if (request.recordWire) {
      yield {
        type: 'wire',
        exchange: buildRedactedWireExchange(
          {
            url,
            method: 'POST',
            requestHeaders: headers,
            requestBody,
            status: response.status,
            responseHeaders: response.headers,
            responseBody: rawText,
            durationMs: Math.max(0, now() - startedAt),
            providerId,
            modelId: request.modelId
          },
          { knownSecrets }
        )
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch (parseErr: unknown) {
      throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} returned invalid JSON.`, {
        code: 'STREAM_PARSE_ERROR',
        providerId,
        retryable: false,
        cause: parseErr
      });
    }
    if (isRecord(parsed)) {
      const texts = applyOpenAIChunkDelta(parsed, pendingCalls, state, providerId, knownSecrets);
      for (const text of texts) {
        yield { type: 'text_delta', text };
      }
    }
    for (const [idx, entry] of [...pendingCalls.entries()].sort((a, b) => a[0] - b[0])) {
      yield { type: 'tool_call', call: finalizePendingOpenAICall(idx, entry) };
    }
    if (state.lastUsage) {
      yield { type: 'usage', usage: state.lastUsage };
    }
    yield {
      type: 'done',
      ...(state.finishReason ? { stopReason: state.finishReason } : {}),
      ...(state.lastUsage ? { usage: state.lastUsage } : {})
    };
    return;
  }

  if (!response.body) {
    throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} returned an empty response body.`, {
      code: 'STREAM_PARSE_ERROR',
      providerId,
      retryable: false,
      status: response.status
    });
  }

  const wireAccumulator = request.recordWire ? new WireBodyAccumulator() : null;

  try {
    for await (const sse of iterateSseEvents(response.body, {
      signal: request.signal,
      onRawChunk: wireAccumulator ? chunk => wireAccumulator.append(chunk) : undefined
    })) {
      const trimmed = sse.data.trim();
      if (!trimmed) {
        continue;
      }
      if (trimmed === '[DONE]') {
        break;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch (parseErr: unknown) {
        throw new AIProviderError(`Failed to parse ${PROVIDER_DEFAULTS[providerId].displayName} SSE chunk as JSON.`, {
          code: 'STREAM_PARSE_ERROR',
          providerId,
          retryable: false,
          cause: parseErr
        });
      }

      if (!isRecord(parsed)) {
        continue;
      }

      const texts = applyOpenAIChunkDelta(parsed, pendingCalls, state, providerId, knownSecrets);
      for (const text of texts) {
        yield { type: 'text_delta', text };
      }
    }
  } catch (error: unknown) {
    if (wireAccumulator && error instanceof AIProviderError) {
      yield {
        type: 'wire',
        exchange: buildRedactedWireExchange(
          {
            url,
            method: 'POST',
            requestHeaders: headers,
            requestBody,
            status: response.status,
            responseHeaders: response.headers,
            responseBody: wireAccumulator,
            durationMs: Math.max(0, now() - startedAt),
            providerId,
            modelId: request.modelId
          },
          { knownSecrets }
        )
      };
    }
    throw classifyFetchError(providerId, error, request.signal, knownSecrets);
  }

  for (const [idx, entry] of [...pendingCalls.entries()].sort((a, b) => a[0] - b[0])) {
    yield { type: 'tool_call', call: finalizePendingOpenAICall(idx, entry) };
  }

  if (state.lastUsage) {
    yield { type: 'usage', usage: state.lastUsage };
  }

  if (wireAccumulator) {
    yield {
      type: 'wire',
      exchange: buildRedactedWireExchange(
        {
          url,
          method: 'POST',
          requestHeaders: headers,
          requestBody,
          status: response.status,
          responseHeaders: response.headers,
          responseBody: wireAccumulator,
          durationMs: Math.max(0, now() - startedAt),
          providerId,
          modelId: request.modelId
        },
        { knownSecrets }
      )
    };
  }

  yield {
    type: 'done',
    ...(state.finishReason ? { stopReason: state.finishReason } : {}),
    ...(state.lastUsage ? { usage: state.lastUsage } : {})
  };
}

function toIsoDate(value: unknown): { iso?: string; epochMs?: number } {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return { iso: new Date(ms).toISOString(), epochMs: ms };
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return { iso: new Date(parsed).toISOString(), epochMs: parsed };
    }
    return { iso: value.trim() };
  }
  return {};
}

export async function listOpenAICompatModels(
  providerId: OpenAICompatProviderId,
  credentials: ProviderCredentials,
  options: OpenAICompatClientOptions & { signal?: AbortSignal } = {}
): Promise<ModelInfo[]> {
  const apiKey = credentials.apiKey?.trim() ?? '';
  // OpenRouter /models is public without an API key; LM Studio is local and optional-key.
  if (PROVIDER_DEFAULTS[providerId].requiresApiKey && providerId !== 'openrouter' && !apiKey) {
    throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} API key is missing.`, {
      code: 'MISSING_API_KEY',
      providerId,
      retryable: false
    });
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const knownSecrets = collectCredentialSecrets(credentials, options.knownSecrets);
  const baseUrl = normalizeOpenAIBaseUrl(providerId, credentials.baseUrl);
  const isDefaultOpenAIEndpoint =
    providerId === 'openai' && baseUrl.toLowerCase() === PROVIDER_DEFAULTS.openai.defaultBaseUrl.replace(/\/+$/, '').toLowerCase();
  const url = `${baseUrl}/models`;
  const headers = buildOpenAICompatHeaders(providerId, credentials, false);
  const combined = createCombinedAbortSignal(options.signal, options.timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: combined.signal
    });
  } catch (error: unknown) {
    combined.cleanup();
    if (combined.isTimedOut()) {
      throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} model list timed out.`, {
        code: 'TIMEOUT',
        providerId,
        retryable: true,
        cause: error
      });
    }
    throw classifyFetchError(providerId, error, options.signal, knownSecrets);
  }

  try {
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw classifyHttpStatus(providerId, response.status, errorText, response.headers, knownSecrets);
    }

    const payload = (await response.json()) as unknown;
    const rawItems = isRecord(payload) && Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
    const seen = new Set<string>();
    const entries: Array<{ model: ModelInfo; epochMs?: number; order: number }> = [];

    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      if (!isRecord(item)) {
        continue;
      }
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id || seen.has(id)) {
        continue;
      }

      if (providerId === 'groq' && item.active === false) {
        continue;
      }

      if (isDefaultOpenAIEndpoint) {
        if (!/^(?:gpt-|o\d|chatgpt-)/i.test(id) || /instruct/i.test(id)) {
          continue;
        }
      }

      if (NON_CHAT_MODEL_PATTERN.test(id)) {
        continue;
      }

      let supportsImages: boolean | undefined;
      if (providerId === 'openrouter' && isRecord(item.architecture)) {
        const inputMods = Array.isArray(item.architecture.input_modalities) ? item.architecture.input_modalities : null;
        const outputMods = Array.isArray(item.architecture.output_modalities) ? item.architecture.output_modalities : null;
        if (inputMods && !inputMods.includes('text')) {
          continue;
        }
        if (outputMods && !outputMods.includes('text')) {
          continue;
        }
        if (inputMods) {
          supportsImages = inputMods.includes('image');
        }
      }

      seen.add(id);
      const displayName =
        typeof item.display_name === 'string' && item.display_name.trim()
          ? item.display_name.trim()
          : typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : undefined;
      const dateInfo = toIsoDate(item.created ?? item.created_at);
      const contextWindow = typeof item.context_length === 'number' && item.context_length > 0 ? item.context_length : undefined;

      entries.push({
        model: {
          id,
          ...(displayName ? { displayName } : {}),
          ...(dateInfo.iso ? { createdAt: dateInfo.iso } : {}),
          supportsTools: true,
          ...(supportsImages !== undefined ? { supportsImages, supportsImageInput: supportsImages } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {})
        },
        epochMs: dateInfo.epochMs,
        order: i
      });
    }

    entries.sort((a, b) => {
      if (a.epochMs !== undefined && b.epochMs !== undefined) {
        if (b.epochMs !== a.epochMs) {
          return b.epochMs - a.epochMs;
        }
        return a.order - b.order;
      }
      if (a.epochMs !== undefined) {
        return -1;
      }
      if (b.epochMs !== undefined) {
        return 1;
      }
      return a.model.id.localeCompare(b.model.id);
    });

    return entries.map(entry => entry.model);
  } finally {
    combined.cleanup();
  }
}
