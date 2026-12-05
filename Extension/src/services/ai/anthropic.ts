// Direct fetch SSE streaming client for Anthropic (/v1/messages and /v1/models).

import type { AgentTokenUsage, AIMessage, AIRequest, AIStreamEvent, ModelInfo, ProviderCredentials, ToolCall } from '@/shared/types';
import { AIProviderError, PROVIDER_DEFAULTS } from '@/shared/types';
import {
  classifyFetchError,
  classifyHttpStatus,
  createCombinedAbortSignal,
  isRecord,
  sanitizeErrorMessage,
  stripDataUriPrefix
} from './errors';
import { iterateSseEvents } from './sse';
import { buildRedactedWireExchange, collectCredentialSecrets, WireBodyAccumulator } from './wire';

export const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;

export interface AnthropicClientOptions {
  fetchImpl?: typeof fetch;
  knownSecrets?: readonly string[];
  now?: () => number;
  timeoutMs?: number;
}

function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeys);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = sortJsonKeys(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministic recursive key-sorted JSON serialization guaranteeing byte-stable
 * Anthropic prompt cache prefixes across turns.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(sortJsonKeys(value));
}

export { canonicalJsonStringify as stableJsonStringify };

export function normalizeAnthropicBaseUrl(rawBaseUrl?: string): string {
  return (rawBaseUrl?.trim() || PROVIDER_DEFAULTS.anthropic.defaultBaseUrl).replace(/\/+$/, '');
}

function isAnthropicFixedTemperatureModel(modelId: string): boolean {
  const normalized = modelId
    .trim()
    .toLowerCase()
    .replace(/^anthropic\//, '');
  return /^claude-(?:sonnet-5|opus-5|fable-5|opus-4[.-][78])(?:[.-]|$)/.test(normalized);
}

export function buildAnthropicHeaders(apiKey: string, isPost: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true'
  };
  if (isPost) {
    headers['Content-Type'] = 'application/json';
    headers.Accept = 'text/event-stream';
  } else {
    headers.Accept = 'application/json';
  }
  return headers;
}

type AnthropicContentBlock = Record<string, unknown>;

interface AnthropicWireMessage {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}

function convertMessagesForAnthropic(messages: readonly AIMessage[]): AnthropicWireMessage[] {
  const result: AnthropicWireMessage[] = [];

  for (const msg of messages) {
    const role: 'user' | 'assistant' = msg.role === 'assistant' ? 'assistant' : 'user';
    const blocks: AnthropicContentBlock[] = [];

    if (typeof msg.content === 'string') {
      if (msg.content.trim().length > 0) {
        blocks.push({ type: 'text', text: msg.content });
      }
    } else {
      for (const part of msg.content) {
        if (part.type === 'text') {
          if (part.text.trim().length > 0) {
            blocks.push({ type: 'text', text: part.text });
          }
        } else if (part.type === 'image') {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: part.mediaType || 'image/png',
              data: stripDataUriPrefix(part.data)
            }
          });
        } else if (part.type === 'thinking' || part.type === 'redacted_thinking') {
          // Unchanged and in place: the API checks the signature (or the encrypted data) against the block it sent.
          blocks.push(
            part.type === 'thinking'
              ? { type: 'thinking', thinking: part.thinking, signature: part.signature }
              : { type: 'redacted_thinking', data: part.data }
          );
        } else if (part.type === 'tool_call') {
          blocks.push({
            type: 'tool_use',
            id: part.id,
            name: part.name,
            input: part.arguments
          });
        } else if (part.type === 'tool_result') {
          const images = part.images ?? [];
          // Anthropic rejects is_error: true when paired with non-text (image) blocks.
          const isError = Boolean(part.isError) && images.length === 0;
          if (images.length === 0) {
            blocks.push({
              type: 'tool_result',
              tool_use_id: part.toolCallId,
              content: part.content,
              is_error: isError
            });
          } else {
            const nested: AnthropicContentBlock[] = [];
            if (part.content.trim().length > 0) {
              nested.push({ type: 'text', text: part.content });
            }
            for (const img of images) {
              nested.push({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: img.mediaType || 'image/png',
                  data: stripDataUriPrefix(img.data)
                }
              });
            }
            blocks.push({
              type: 'tool_result',
              tool_use_id: part.toolCallId,
              content: nested,
              is_error: isError
            });
          }
        }
      }
    }

    if (blocks.length === 0) {
      continue;
    }

    const previous = result[result.length - 1];
    if (previous && previous.role === role) {
      previous.content.push(...blocks);
    } else {
      result.push({ role, content: blocks });
    }
  }

  // Place cache_control ONLY on the last content block of the newest turn.
  const lastMessage = result[result.length - 1];
  if (lastMessage && lastMessage.content.length > 0) {
    const lastBlock = lastMessage.content[lastMessage.content.length - 1];
    if (lastBlock && lastBlock.type !== 'thinking' && lastBlock.type !== 'redacted_thinking') {
      lastBlock.cache_control = { type: 'ephemeral' };
    }
  }

  return result;
}

export function buildAnthropicRequestBody(request: AIRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.modelId,
    stream: true,
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS
  };

  if (request.temperature !== undefined && !isAnthropicFixedTemperatureModel(request.modelId)) {
    body.temperature = request.temperature;
  }

  if (request.tools && request.tools.length > 0) {
    const tools = request.tools.map((tool, idx) => {
      const entry: Record<string, unknown> = {
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema
      };
      if (idx === (request.tools?.length ?? 0) - 1) {
        entry.cache_control = { type: 'ephemeral' };
      }
      return entry;
    });
    body.tools = tools;
  }

  let effectiveSystemPrompt = request.systemPrompt.trim();
  if (request.jsonSchema && (!request.tools || request.tools.length === 0)) {
    const schemaInstruction = `Respond strictly with valid JSON matching this schema:\n${canonicalJsonStringify(request.jsonSchema)}`;
    effectiveSystemPrompt = effectiveSystemPrompt ? `${effectiveSystemPrompt}\n\n${schemaInstruction}` : schemaInstruction;
  }

  if (effectiveSystemPrompt.length > 0) {
    body.system = [
      {
        type: 'text',
        text: effectiveSystemPrompt,
        cache_control: { type: 'ephemeral' }
      }
    ];
  }

  body.messages = convertMessagesForAnthropic(request.messages);
  return body;
}

interface PendingAnthropicBlock {
  type: string;
  id: string;
  name: string;
  jsonBuf: string;
  initialInput?: Record<string, unknown>;
  // thinking: its text and signature; redacted_thinking: its encrypted data (in `text`).
  text: string;
  signature: string;
}

function finalizeAnthropicToolBlock(index: number, block: PendingAnthropicBlock): ToolCall {
  const rawJson = block.jsonBuf.trim();
  if (rawJson.length === 0) {
    return {
      id: block.id || `toolu-${index}`,
      name: block.name,
      arguments: block.initialInput ?? {}
    };
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (isRecord(parsed)) {
      return {
        id: block.id || `toolu-${index}`,
        name: block.name,
        arguments: parsed
      };
    }
    return {
      id: block.id || `toolu-${index}`,
      name: block.name,
      arguments: {},
      rawArgumentsJson: block.jsonBuf
    };
  } catch {
    return {
      id: block.id || `toolu-${index}`,
      name: block.name,
      arguments: {},
      rawArgumentsJson: block.jsonBuf
    };
  }
}

function classifyAnthropicStreamError(errorObj: Record<string, unknown>, knownSecrets: readonly string[]): AIProviderError {
  const errType = typeof errorObj.type === 'string' ? errorObj.type : '';
  const errMessage = typeof errorObj.message === 'string' ? errorObj.message : 'Anthropic stream error';
  const safeMessage = sanitizeErrorMessage(errMessage, knownSecrets);

  if (errType === 'overloaded_error') {
    return new AIProviderError(`Anthropic overloaded: ${safeMessage}`, {
      code: 'SERVER_ERROR',
      providerId: 'anthropic',
      retryable: true,
      status: 529
    });
  }
  if (errType === 'rate_limit_error') {
    return new AIProviderError(`Anthropic rate limited: ${safeMessage}`, {
      code: 'RATE_LIMITED',
      providerId: 'anthropic',
      retryable: true,
      status: 429
    });
  }
  if (errType === 'authentication_error') {
    return new AIProviderError(`Anthropic authentication error: ${safeMessage}`, {
      code: 'AUTH_ERROR',
      providerId: 'anthropic',
      retryable: false,
      status: 401
    });
  }
  if (errType === 'permission_error') {
    return new AIProviderError(`Anthropic permission error: ${safeMessage}`, {
      code: 'FORBIDDEN',
      providerId: 'anthropic',
      retryable: false,
      status: 403
    });
  }
  if (errType === 'not_found_error') {
    return new AIProviderError(`Anthropic not found: ${safeMessage}`, {
      code: 'NOT_FOUND',
      providerId: 'anthropic',
      retryable: false,
      status: 404
    });
  }
  return new AIProviderError(`Anthropic error: ${safeMessage}`, {
    code: 'INVALID_REQUEST',
    providerId: 'anthropic',
    retryable: false
  });
}

export async function* streamAnthropicChat(
  request: AIRequest,
  credentials: ProviderCredentials,
  options: AnthropicClientOptions = {}
): AsyncGenerator<AIStreamEvent> {
  const apiKey = credentials.apiKey?.trim() ?? '';
  if (!apiKey) {
    throw new AIProviderError('Anthropic API key is missing.', {
      code: 'MISSING_API_KEY',
      providerId: 'anthropic',
      retryable: false
    });
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const knownSecrets = collectCredentialSecrets(credentials, options.knownSecrets);
  const baseUrl = normalizeAnthropicBaseUrl(credentials.baseUrl);
  const url = `${baseUrl}/messages`;
  const headers = buildAnthropicHeaders(apiKey, true);
  const requestBody = canonicalJsonStringify(buildAnthropicRequestBody(request));
  const startedAt = now();

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: requestBody,
      signal: request.signal
    });
  } catch (error: unknown) {
    throw classifyFetchError('anthropic', error, request.signal, knownSecrets);
  }

  if (!response.ok) {
    let errorBody = '';
    try {
      errorBody = await response.text();
    } catch {
      // Ignore secondary error while reading error response body.
    }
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
            responseBody: errorBody,
            durationMs: Math.max(0, now() - startedAt),
            providerId: 'anthropic',
            modelId: request.modelId
          },
          { knownSecrets }
        )
      };
    }
    throw classifyHttpStatus('anthropic', response.status, errorBody, response.headers, knownSecrets, now());
  }

  if (!response.body) {
    throw new AIProviderError('Anthropic returned an empty response body.', {
      code: 'STREAM_PARSE_ERROR',
      providerId: 'anthropic',
      retryable: false,
      status: response.status
    });
  }

  const wireAccumulator = request.recordWire ? new WireBodyAccumulator() : null;
  const blocks = new Map<number, PendingAnthropicBlock>();
  const usage: AgentTokenUsage = { inputTokens: 0, outputTokens: 0 };
  let hasUsage = false;
  let stopReason: string | undefined;
  let emittedDone = false;

  const emitWire = (): AIStreamEvent | null => {
    if (!wireAccumulator) {
      return null;
    }
    return {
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
          providerId: 'anthropic',
          modelId: request.modelId
        },
        { knownSecrets }
      )
    };
  };

  try {
    for await (const sse of iterateSseEvents(response.body, {
      signal: request.signal,
      onRawChunk: wireAccumulator ? chunk => wireAccumulator.append(chunk) : undefined
    })) {
      const trimmed = sse.data.trim();
      if (!trimmed || trimmed === '[DONE]') {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch (parseErr: unknown) {
        throw new AIProviderError('Failed to parse Anthropic SSE payload as JSON.', {
          code: 'STREAM_PARSE_ERROR',
          providerId: 'anthropic',
          retryable: false,
          cause: parseErr
        });
      }

      if (!isRecord(parsed)) {
        continue;
      }

      const eventType = typeof parsed.type === 'string' ? parsed.type : sse.event;

      if (eventType === 'ping') {
        continue;
      }

      if (eventType === 'error') {
        const errorObj = isRecord(parsed.error) ? parsed.error : parsed;
        const wireEvent = emitWire();
        if (wireEvent) {
          yield wireEvent;
        }
        throw classifyAnthropicStreamError(errorObj, knownSecrets);
      }

      if (eventType === 'message_start') {
        const message = isRecord(parsed.message) ? parsed.message : undefined;
        const msgUsage = message && isRecord(message.usage) ? message.usage : undefined;
        if (msgUsage) {
          hasUsage = true;
          const baseInput = typeof msgUsage.input_tokens === 'number' ? msgUsage.input_tokens : 0;
          const cacheWrite = typeof msgUsage.cache_creation_input_tokens === 'number' ? msgUsage.cache_creation_input_tokens : undefined;
          const cacheRead = typeof msgUsage.cache_read_input_tokens === 'number' ? msgUsage.cache_read_input_tokens : undefined;
          usage.inputTokens = baseInput + (cacheWrite ?? 0) + (cacheRead ?? 0);
          usage.outputTokens = typeof msgUsage.output_tokens === 'number' ? msgUsage.output_tokens : usage.outputTokens;
          if (cacheRead !== undefined) {
            usage.cacheReadTokens = cacheRead;
          }
          if (cacheWrite !== undefined) {
            usage.cacheWriteTokens = cacheWrite;
          }
        }
        continue;
      }

      if (eventType === 'content_block_start') {
        const index = typeof parsed.index === 'number' ? parsed.index : blocks.size;
        const blockObj = isRecord(parsed.content_block) ? parsed.content_block : undefined;
        if (!blockObj) {
          continue;
        }
        const blockType = typeof blockObj.type === 'string' ? blockObj.type : 'text';
        const id = typeof blockObj.id === 'string' ? blockObj.id : '';
        const name = typeof blockObj.name === 'string' ? blockObj.name : '';
        const initialInput =
          blockType === 'tool_use' && isRecord(blockObj.input) && Object.keys(blockObj.input).length > 0 ? blockObj.input : undefined;
        const text = blockType === 'redacted_thinking' ? blockObj.data : blockObj.thinking;
        const signature = typeof blockObj.signature === 'string' ? blockObj.signature : '';
        blocks.set(index, { type: blockType, id, name, jsonBuf: '', initialInput, text: typeof text === 'string' ? text : '', signature });

        if (blockType === 'text' && typeof blockObj.text === 'string' && blockObj.text.length > 0) {
          yield { type: 'text_delta', text: blockObj.text };
        }
        continue;
      }

      if (eventType === 'content_block_delta') {
        const index = typeof parsed.index === 'number' ? parsed.index : 0;
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (!delta) {
          continue;
        }
        const deltaType = typeof delta.type === 'string' ? delta.type : '';
        if (deltaType === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          yield { type: 'text_delta', text: delta.text };
        } else if (deltaType === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const block = blocks.get(index);
          if (block) {
            block.jsonBuf += delta.partial_json;
          }
        } else if (deltaType === 'thinking_delta' || deltaType === 'signature_delta') {
          // Reasoning is collected for replay, never yielded as visible text.
          const block = blocks.get(index);
          if (block && typeof delta.thinking === 'string') {
            block.text += delta.thinking;
          }
          if (block && typeof delta.signature === 'string') {
            block.signature += delta.signature;
          }
        }
        continue;
      }

      if (eventType === 'content_block_stop') {
        const index = typeof parsed.index === 'number' ? parsed.index : 0;
        const block = blocks.get(index);
        if (block) {
          blocks.delete(index);
          if (block.type === 'tool_use') {
            yield { type: 'tool_call', call: finalizeAnthropicToolBlock(index, block) };
          } else if (block.type === 'thinking' && block.signature) {
            yield { type: 'thinking', part: { type: 'thinking', thinking: block.text, signature: block.signature } };
          } else if (block.type === 'redacted_thinking' && block.text) {
            yield { type: 'thinking', part: { type: 'redacted_thinking', data: block.text } };
          }
        }
        continue;
      }

      if (eventType === 'message_delta') {
        const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
        if (delta && typeof delta.stop_reason === 'string') {
          stopReason = delta.stop_reason;
        }
        const deltaUsage = isRecord(parsed.usage) ? parsed.usage : undefined;
        if (deltaUsage && typeof deltaUsage.output_tokens === 'number' && Number.isFinite(deltaUsage.output_tokens)) {
          hasUsage = true;
          usage.outputTokens = deltaUsage.output_tokens;
        }
        continue;
      }

      if (eventType === 'message_stop') {
        for (const [idx, pending] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
          if (pending.type === 'tool_use') {
            yield { type: 'tool_call', call: finalizeAnthropicToolBlock(idx, pending) };
          }
        }
        blocks.clear();

        if (hasUsage) {
          yield { type: 'usage', usage: { ...usage } };
        }
        const wireEvent = emitWire();
        if (wireEvent) {
          yield wireEvent;
        }
        yield {
          type: 'done',
          ...(stopReason ? { stopReason } : {}),
          ...(hasUsage ? { usage: { ...usage } } : {})
        };
        emittedDone = true;
        break;
      }
    }
  } catch (error: unknown) {
    throw classifyFetchError('anthropic', error, request.signal, knownSecrets);
  }

  if (!emittedDone) {
    for (const [idx, pending] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
      if (pending.type === 'tool_use') {
        yield { type: 'tool_call', call: finalizeAnthropicToolBlock(idx, pending) };
      }
    }
    blocks.clear();
    if (hasUsage) {
      yield { type: 'usage', usage: { ...usage } };
    }
    const wireEvent = emitWire();
    if (wireEvent) {
      yield wireEvent;
    }
    yield {
      type: 'done',
      ...(stopReason ? { stopReason } : {}),
      ...(hasUsage ? { usage: { ...usage } } : {})
    };
  }
}

export async function listAnthropicModels(
  credentials: ProviderCredentials,
  options: AnthropicClientOptions & { signal?: AbortSignal } = {}
): Promise<ModelInfo[]> {
  const apiKey = credentials.apiKey?.trim() ?? '';
  if (!apiKey) {
    throw new AIProviderError('Anthropic API key is missing.', {
      code: 'MISSING_API_KEY',
      providerId: 'anthropic',
      retryable: false
    });
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const knownSecrets = collectCredentialSecrets(credentials, options.knownSecrets);
  const baseUrl = normalizeAnthropicBaseUrl(credentials.baseUrl);
  const url = `${baseUrl}/models?limit=1000`;
  const headers = buildAnthropicHeaders(apiKey, false);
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
      throw new AIProviderError('Anthropic model list request timed out.', {
        code: 'TIMEOUT',
        providerId: 'anthropic',
        retryable: true,
        cause: error
      });
    }
    throw classifyFetchError('anthropic', error, options.signal, knownSecrets);
  }

  try {
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw classifyHttpStatus('anthropic', response.status, errorText, response.headers, knownSecrets);
    }

    const payload = (await response.json()) as unknown;
    const rawItems = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
    const seen = new Set<string>();
    const models: ModelInfo[] = [];

    for (const item of rawItems) {
      if (!isRecord(item)) {
        continue;
      }
      if (item.type !== undefined && item.type !== 'model') {
        continue;
      }
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      models.push({
        id,
        ...(typeof item.display_name === 'string' && item.display_name.trim() ? { displayName: item.display_name.trim() } : {}),
        ...(typeof item.created_at === 'string' ? { createdAt: item.created_at } : {}),
        supportsTools: true,
        supportsImages: true,
        supportsImageInput: true
      });
    }
    return models;
  } finally {
    combined.cleanup();
  }
}
