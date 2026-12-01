// Direct fetch NDJSON streaming client for Ollama (/api/chat and /api/tags).
// Uses zero custom headers so Chrome's dynamic DNR Origin-stripping rule works cleanly.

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
import { NON_CHAT_MODEL_PATTERN } from './openai-compat';
import { iterateNdjsonLines } from './sse';
import { buildRedactedWireExchange, collectCredentialSecrets, WireBodyAccumulator } from './wire';

export interface OllamaClientOptions {
  fetchImpl?: typeof fetch;
  knownSecrets?: readonly string[];
  now?: () => number;
  timeoutMs?: number;
}

export function normalizeOllamaBaseUrl(rawBaseUrl?: string): string {
  const fallback = PROVIDER_DEFAULTS.ollama.defaultBaseUrl;
  return (rawBaseUrl?.trim() || fallback).replace(/\/+$/, '').replace(/(?:\/api)?\/v1$|\/api$/i, '');
}

function convertMessagesForOllama(systemPrompt: string, messages: readonly AIMessage[]): Record<string, unknown>[] {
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
      const texts: string[] = [];
      const toolCalls: Record<string, unknown>[] = [];
      for (const part of msg.content) {
        if (part.type === 'text' && part.text.length > 0) {
          texts.push(part.text);
        } else if (part.type === 'tool_call') {
          toolCalls.push({
            id: part.id,
            type: 'function',
            function: {
              name: part.name,
              // Ollama expects tool_calls[].function.arguments as a JSON object, NOT a string.
              arguments: part.arguments
            }
          });
        }
      }
      const entry: Record<string, unknown> = {
        role: 'assistant',
        // Ollama expects string content (""), NOT null.
        content: texts.join('')
      };
      if (toolCalls.length > 0) {
        entry.tool_calls = toolCalls;
      }
      out.push(entry);
      continue;
    }

    const toolResults = msg.content.filter(part => part.type === 'tool_result');
    if (toolResults.length > 0) {
      const rawImages: string[] = [];
      for (const res of toolResults) {
        out.push({
          role: 'tool',
          // Ollama matches tool responses via tool_name (not tool_call_id).
          tool_name: res.toolName,
          content: res.content
        });
        if (res.images && res.images.length > 0) {
          for (const img of res.images) {
            rawImages.push(stripDataUriPrefix(img.data));
          }
        }
      }

      const trailingTexts: string[] = [];
      for (const part of msg.content) {
        if (part.type === 'text' && part.text.length > 0) {
          trailingTexts.push(part.text);
        } else if (part.type === 'image') {
          rawImages.push(stripDataUriPrefix(part.data));
        }
      }

      if (trailingTexts.length > 0 || rawImages.length > 0) {
        const userMsg: Record<string, unknown> = {
          role: 'user',
          content: trailingTexts.length > 0 ? trailingTexts.join('') : 'Tool screenshot(s) attached.'
        };
        if (rawImages.length > 0) {
          userMsg.images = rawImages;
        }
        out.push(userMsg);
      }
      continue;
    }

    const texts: string[] = [];
    const images: string[] = [];
    for (const part of msg.content) {
      if (part.type === 'text' && part.text.length > 0) {
        texts.push(part.text);
      } else if (part.type === 'image') {
        // Ollama expects raw base64 strings WITHOUT any data:image/...;base64, prefix.
        images.push(stripDataUriPrefix(part.data));
      }
    }
    const userMsg: Record<string, unknown> = {
      role: 'user',
      content: texts.join('')
    };
    if (images.length > 0) {
      userMsg.images = images;
    }
    out.push(userMsg);
  }

  return out;
}

export function buildOllamaRequestBody(request: AIRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.modelId,
    stream: true,
    messages: convertMessagesForOllama(request.systemPrompt, request.messages)
  };

  const optionsObj: Record<string, unknown> = {};
  if (request.maxTokens !== undefined) {
    optionsObj.num_predict = request.maxTokens;
  }
  if (request.temperature !== undefined) {
    optionsObj.temperature = request.temperature;
  }
  if (request.topK !== undefined) {
    optionsObj.top_k = request.topK;
  }
  if (Object.keys(optionsObj).length > 0) {
    body.options = optionsObj;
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

  if (request.jsonSchema) {
    body.format = request.jsonSchema;
  }

  return body;
}

function parseOllamaToolCall(rawCall: Record<string, unknown>, callIndex: number): ToolCall {
  const fn = isRecord(rawCall.function) ? rawCall.function : {};
  const id = typeof rawCall.id === 'string' && rawCall.id.length > 0 ? rawCall.id : `ollama-call-${callIndex}`;
  const name = typeof fn.name === 'string' ? fn.name : '';
  const rawArgs = fn.arguments;

  if (isRecord(rawArgs)) {
    return { id, name, arguments: rawArgs };
  }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.length === 0) {
      return { id, name, arguments: {} };
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) {
        return { id, name, arguments: parsed };
      }
      return { id, name, arguments: {}, rawArgumentsJson: rawArgs };
    } catch {
      return { id, name, arguments: {}, rawArgumentsJson: rawArgs };
    }
  }
  return { id, name, arguments: {} };
}

export async function* streamOllamaChat(
  request: AIRequest,
  credentials: ProviderCredentials,
  options: OllamaClientOptions = {}
): AsyncGenerator<AIStreamEvent> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const knownSecrets = collectCredentialSecrets(credentials, options.knownSecrets);
  const baseUrl = normalizeOllamaBaseUrl(credentials.baseUrl);
  const url = `${baseUrl}/api/chat`;
  // Strictly send ONLY Content-Type: application/json (zero custom headers for clean DNR compatibility).
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const requestBody = JSON.stringify(buildOllamaRequestBody(request));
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
    throw classifyFetchError('ollama', error, request.signal, knownSecrets);
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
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
            providerId: 'ollama',
            modelId: request.modelId
          },
          { knownSecrets }
        )
      };
    }
    throw classifyHttpStatus('ollama', response.status, errorBody, response.headers, knownSecrets, now());
  }

  if (!response.body) {
    throw new AIProviderError('Ollama returned an empty response body.', {
      code: 'STREAM_PARSE_ERROR',
      providerId: 'ollama',
      retryable: false,
      status: response.status
    });
  }

  const wireAccumulator = request.recordWire ? new WireBodyAccumulator() : null;
  let callIndex = 0;
  let emittedDone = false;
  let lastUsage: AgentTokenUsage | undefined;
  let stopReason: string | undefined;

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
          providerId: 'ollama',
          modelId: request.modelId
        },
        { knownSecrets }
      )
    };
  };

  try {
    for await (const line of iterateNdjsonLines(response.body, {
      signal: request.signal,
      onRawChunk: wireAccumulator ? chunk => wireAccumulator.append(chunk) : undefined
    })) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch (parseErr: unknown) {
        throw new AIProviderError('Failed to parse Ollama NDJSON line as JSON.', {
          code: 'STREAM_PARSE_ERROR',
          providerId: 'ollama',
          retryable: false,
          cause: parseErr
        });
      }

      if (!isRecord(parsed)) {
        continue;
      }

      if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
        const safeErr = sanitizeErrorMessage(parsed.error, knownSecrets);
        const wireEvent = emitWire();
        if (wireEvent) {
          yield wireEvent;
        }
        throw new AIProviderError(`Ollama error: ${safeErr}`, {
          code: /not\s+found/i.test(safeErr) ? 'MODEL_NOT_FOUND' : 'HTTP_ERROR',
          providerId: 'ollama',
          retryable: false
        });
      }

      const message = isRecord(parsed.message) ? parsed.message : undefined;
      if (message) {
        if (typeof message.content === 'string' && message.content.length > 0) {
          yield { type: 'text_delta', text: message.content };
        }
        if (Array.isArray(message.tool_calls)) {
          for (const rawCall of message.tool_calls) {
            if (!isRecord(rawCall)) {
              continue;
            }
            const call = parseOllamaToolCall(rawCall, callIndex);
            callIndex += 1;
            yield { type: 'tool_call', call };
          }
        }
      }

      if (parsed.done === true) {
        if (typeof parsed.done_reason === 'string' && parsed.done_reason.length > 0) {
          stopReason = parsed.done_reason;
        }
        if (typeof parsed.prompt_eval_count === 'number' || typeof parsed.eval_count === 'number') {
          lastUsage = {
            inputTokens: Number(parsed.prompt_eval_count ?? 0),
            outputTokens: Number(parsed.eval_count ?? 0)
          };
          yield { type: 'usage', usage: lastUsage };
        }
        const wireEvent = emitWire();
        if (wireEvent) {
          yield wireEvent;
        }
        yield {
          type: 'done',
          ...(stopReason ? { stopReason } : {}),
          ...(lastUsage ? { usage: lastUsage } : {})
        };
        emittedDone = true;
        break;
      }
    }
  } catch (error: unknown) {
    throw classifyFetchError('ollama', error, request.signal, knownSecrets);
  }

  if (!emittedDone) {
    const wireEvent = emitWire();
    if (wireEvent) {
      yield wireEvent;
    }
    yield {
      type: 'done',
      ...(stopReason ? { stopReason } : {}),
      ...(lastUsage ? { usage: lastUsage } : {})
    };
  }
}

export async function listOllamaModels(
  credentials: ProviderCredentials,
  options: OllamaClientOptions & { signal?: AbortSignal } = {}
): Promise<ModelInfo[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const knownSecrets = collectCredentialSecrets(credentials, options.knownSecrets);
  const baseUrl = normalizeOllamaBaseUrl(credentials.baseUrl);
  const url = `${baseUrl}/api/tags`;
  const combined = createCombinedAbortSignal(options.signal, options.timeoutMs);

  let response: Response;
  try {
    // Empty headers on GET /api/tags for clean DNR compatibility.
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {},
      signal: combined.signal
    });
  } catch (error: unknown) {
    combined.cleanup();
    if (combined.isTimedOut()) {
      throw new AIProviderError('Ollama model list timed out.', {
        code: 'TIMEOUT',
        providerId: 'ollama',
        retryable: true,
        cause: error
      });
    }
    throw classifyFetchError('ollama', error, options.signal, knownSecrets);
  }

  try {
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw classifyHttpStatus('ollama', response.status, errorText, response.headers, knownSecrets);
    }

    const payload = (await response.json()) as unknown;
    const rawModels = isRecord(payload) && Array.isArray(payload.models) ? payload.models : [];
    const seen = new Set<string>();
    const models: ModelInfo[] = [];

    for (const item of rawModels) {
      if (!isRecord(item)) {
        continue;
      }
      const id =
        typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : typeof item.model === 'string' && item.model.trim()
            ? item.model.trim()
            : '';
      if (!id || seen.has(id) || NON_CHAT_MODEL_PATTERN.test(id)) {
        continue;
      }
      seen.add(id);
      models.push({
        id,
        ...(typeof item.modified_at === 'string' ? { createdAt: item.modified_at } : {}),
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
