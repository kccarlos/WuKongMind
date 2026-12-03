// Direct fetch SSE streaming client for Google Gemini Developer API and Google Vertex AI.

import type { AgentTokenUsage, AIMessage, AIRequest, AIStreamEvent, ModelInfo, ProviderCredentials } from '@/shared/types';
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
import { iterateSseEvents } from './sse';
import { buildRedactedWireExchange, collectCredentialSecrets, WireBodyAccumulator } from './wire';

export type GeminiProviderId = 'gemini' | 'vertexai';

export const VERTEX_DEFAULT_AGENT_MODEL = 'gemini-4-argon';

export const VERTEX_AI_MODELS: readonly ModelInfo[] = Object.freeze([
  { id: 'gemini-4-argon', displayName: 'Gemini 4 Argon', supportsTools: true, supportsImages: true, supportsImageInput: true },
  { id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', supportsTools: true, supportsImages: true, supportsImageInput: true },
  { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportsTools: true, supportsImages: true, supportsImageInput: true },
  { id: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportsTools: true, supportsImages: true, supportsImageInput: true },
  { id: 'gemini-3.7-flash', displayName: 'Gemini 3.7 Flash', supportsTools: true, supportsImages: true, supportsImageInput: true },
  { id: 'gemini-3.6-flash', displayName: 'Gemini 3.6 Flash', supportsTools: true, supportsImages: true, supportsImageInput: true },
  { id: 'gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', supportsTools: true, supportsImages: true, supportsImageInput: true },
  {
    id: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash Lite',
    supportsTools: true,
    supportsImages: true,
    supportsImageInput: true
  },
  {
    id: 'gemini-3.1-pro-preview',
    displayName: 'Gemini 3.1 Pro Preview',
    supportsTools: true,
    supportsImages: true,
    supportsImageInput: true
  },
  {
    id: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash Lite',
    supportsTools: true,
    supportsImages: true,
    supportsImageInput: true
  },
  {
    id: 'gemini-3-flash-preview',
    displayName: 'Gemini 3 Flash Preview',
    supportsTools: true,
    supportsImages: true,
    supportsImageInput: true
  },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportsTools: true, supportsImages: true, supportsImageInput: true },
  { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportsTools: true, supportsImages: true, supportsImageInput: true },
  { id: 'gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash Lite', supportsTools: true, supportsImages: true, supportsImageInput: true }
]);

const UNSUPPORTED_GEMINI_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$id',
  '$defs',
  'default',
  'examples',
  'title',
  'const'
]);

export interface GeminiClientOptions {
  fetchImpl?: typeof fetch;
  knownSecrets?: readonly string[];
  now?: () => number;
  timeoutMs?: number;
}

export function normalizeGeminiBaseUrl(rawBaseUrl?: string): string {
  return (rawBaseUrl?.trim() || PROVIDER_DEFAULTS.gemini.defaultBaseUrl).replace(/\/+$/, '');
}

/**
 * Resolves Google Vertex AI base URL across all 3 supported modes:
 * 1. Explicit full /projects/{project}/locations/{region} URL in baseUrl
 * 2. Structured vertexProject + vertexRegion ('global' -> aiplatform.googleapis.com, regional -> {region}-aiplatform.googleapis.com)
 * 3. Express mode (default: https://aiplatform.googleapis.com/v1)
 */
export function resolveVertexBaseUrl(credentials: ProviderCredentials): string {
  const rawBase = (credentials.baseUrl ?? '').trim().replace(/\/+$/, '');
  const project = (credentials.vertexProject ?? '').trim();
  const region = (credentials.vertexRegion ?? '').trim();

  if (rawBase && /\/projects\/[^/]+\/locations\/[^/]+/i.test(rawBase)) {
    return rawBase.replace(/\/publishers\/google$/i, '');
  }

  const defaultVertexBase = PROVIDER_DEFAULTS.vertexai.defaultBaseUrl.replace(/\/+$/, '');

  if (project) {
    const loc = (region || 'global').toLowerCase();
    if (rawBase && rawBase.toLowerCase() !== defaultVertexBase.toLowerCase()) {
      const stripped = rawBase.replace(/\/publishers\/google$/i, '');
      return `${stripped}/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(loc)}`;
    }
    const host = loc === 'global' ? 'https://aiplatform.googleapis.com' : `https://${encodeURIComponent(loc)}-aiplatform.googleapis.com`;
    return `${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(loc)}`;
  }

  const base = rawBase || PROVIDER_DEFAULTS.vertexai.defaultBaseUrl;
  return base.replace(/\/publishers\/google$/i, '');
}

export function resolveGeminiEndpoint(
  providerId: GeminiProviderId,
  credentials: ProviderCredentials,
  modelId: string,
  action: 'streamGenerateContent' | 'countTokens'
): string {
  const normalizedModel = modelId.trim().replace(/^models\//i, '');
  const encodedModel = encodeURIComponent(normalizedModel);
  const suffix = action === 'streamGenerateContent' ? ':streamGenerateContent?alt=sse' : `:${action}`;
  if (providerId === 'vertexai') {
    const base = resolveVertexBaseUrl(credentials);
    return `${base}/publishers/google/models/${encodedModel}${suffix}`;
  }
  const base = normalizeGeminiBaseUrl(credentials.baseUrl);
  return `${base}/models/${encodedModel}${suffix}`;
}

export function buildGeminiHeaders(
  providerId: GeminiProviderId,
  credentials: ProviderCredentials,
  isPost: boolean
): Record<string, string> {
  const headers: Record<string, string> = isPost
    ? {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream'
      }
    : {
        Accept: 'application/json'
      };

  const accessToken = credentials.accessToken?.trim() ?? '';
  const apiKey = credentials.apiKey?.trim() ?? '';

  if (providerId === 'vertexai') {
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken.replace(/^bearer\s+/i, '')}`;
      return headers;
    }
    if (credentials.vertexAuthMode === 'bearer' || /^bearer\s+/i.test(apiKey) || apiKey.startsWith('ya29.')) {
      const token = apiKey.replace(/^bearer\s+/i, '').trim();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      return headers;
    }
    if (apiKey) {
      headers['x-goog-api-key'] = apiKey;
    }
    return headers;
  }

  // Gemini Developer API ALWAYS uses x-goog-api-key header — NEVER ?key= in URL.
  if (apiKey) {
    headers['x-goog-api-key'] = apiKey;
  }
  return headers;
}

/**
 * Recursively strips schema keywords unsupported by Gemini / Vertex AI's OpenAPI-subset Schema.
 */
export function sanitizeGeminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeGeminiSchema);
  }
  if (!isRecord(value)) {
    return value;
  }

  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, entry] of Object.entries(value)) {
    if (UNSUPPORTED_GEMINI_SCHEMA_KEYS.has(key) || entry === undefined) {
      continue;
    }
    if (key === 'properties' && isRecord(entry)) {
      const sanitizedProps = Object.create(null) as Record<string, unknown>;
      for (const [propName, propSchema] of Object.entries(entry)) {
        sanitizedProps[propName] = sanitizeGeminiSchema(propSchema);
      }
      out.properties = sanitizedProps;
    } else {
      out[key] = sanitizeGeminiSchema(entry);
    }
  }
  return out;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: Record<string, unknown>[];
}

function convertMessagesForGemini(messages: readonly AIMessage[]): GeminiContent[] {
  const contents: GeminiContent[] = [];

  for (const msg of messages) {
    const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
    const parts: Record<string, unknown>[] = [];

    if (typeof msg.content === 'string') {
      if (msg.content.length > 0) {
        parts.push({ text: msg.content });
      }
    } else {
      for (const part of msg.content) {
        if (part.type === 'text') {
          if (part.text.length > 0) {
            parts.push({ text: part.text });
          }
        } else if (part.type === 'image') {
          parts.push({
            inlineData: {
              mimeType: part.mediaType || 'image/png',
              data: stripDataUriPrefix(part.data)
            }
          });
        } else if (part.type === 'tool_call') {
          const fcPart: Record<string, unknown> = {
            functionCall: {
              name: part.name,
              args: part.arguments
            }
          };
          if (part.thoughtSignature) {
            fcPart.thoughtSignature = part.thoughtSignature;
          }
          parts.push(fcPart);
        } else if (part.type === 'tool_result') {
          parts.push({
            functionResponse: {
              name: part.toolName,
              response: {
                result: part.content,
                is_error: Boolean(part.isError)
              }
            }
          });
          if (part.images && part.images.length > 0) {
            for (const img of part.images) {
              parts.push({
                inlineData: {
                  mimeType: img.mediaType || 'image/png',
                  data: stripDataUriPrefix(img.data)
                }
              });
            }
          }
        }
      }
    }

    if (parts.length === 0) {
      continue;
    }

    const previous = contents[contents.length - 1];
    if (previous && previous.role === role) {
      previous.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  return contents;
}

export function buildGeminiRequestBody(request: AIRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    contents: convertMessagesForGemini(request.messages)
  };

  if (request.systemPrompt.trim().length > 0) {
    body.systemInstruction = {
      parts: [{ text: request.systemPrompt }]
    };
  }

  if (request.tools && request.tools.length > 0) {
    const declarations = request.tools.map(tool => {
      const sanitized = sanitizeGeminiSchema(tool.inputSchema);
      const decl: Record<string, unknown> = {
        name: tool.name,
        description: tool.description
      };
      if (isRecord(sanitized)) {
        const props = isRecord(sanitized.properties) ? sanitized.properties : undefined;
        const isObjectType = typeof sanitized.type === 'string' && sanitized.type.toLowerCase() === 'object';
        const isEmptyObjectSchema = Object.keys(sanitized).length === 0 || (isObjectType && (!props || Object.keys(props).length === 0));
        // Gemini / Vertex rejects {} or { type: "object", properties: {} } on 0-arg tools.
        if (!isEmptyObjectSchema) {
          decl.parameters = sanitized;
        }
      }
      return decl;
    });
    body.tools = [{ functionDeclarations: declarations }];
  }

  const generationConfig: Record<string, unknown> = {};
  if (request.temperature !== undefined) {
    generationConfig.temperature = request.temperature;
  }
  if (request.topK !== undefined) {
    generationConfig.topK = request.topK;
  }
  if (request.maxTokens !== undefined) {
    generationConfig.maxOutputTokens = request.maxTokens;
  }
  if (request.jsonSchema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = sanitizeGeminiSchema(request.jsonSchema);
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  return body;
}

export async function* streamGeminiChat(
  request: AIRequest,
  credentials: ProviderCredentials,
  options: GeminiClientOptions = {}
): AsyncGenerator<AIStreamEvent> {
  const providerId: GeminiProviderId = request.providerId === 'vertexai' ? 'vertexai' : 'gemini';
  const hasAuth = Boolean(credentials.apiKey?.trim() || credentials.accessToken?.trim());
  if (!hasAuth) {
    throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} credentials are missing.`, {
      code: 'MISSING_API_KEY',
      providerId,
      retryable: false
    });
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const knownSecrets = collectCredentialSecrets(credentials, options.knownSecrets);
  const url = resolveGeminiEndpoint(providerId, credentials, request.modelId, 'streamGenerateContent');
  const headers = buildGeminiHeaders(providerId, credentials, true);
  const requestBody = JSON.stringify(buildGeminiRequestBody(request));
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
    throw classifyFetchError(providerId, error, request.signal, knownSecrets);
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
            providerId,
            modelId: request.modelId
          },
          { knownSecrets }
        )
      };
    }
    throw classifyHttpStatus(providerId, response.status, errorBody, response.headers, knownSecrets, now());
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
  let callIndex = 0;
  let lastUsage: AgentTokenUsage | undefined;
  let finishReason: string | undefined;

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

      if (isRecord(parsed.error)) {
        const status = typeof parsed.error.code === 'number' ? parsed.error.code : 500;
        if (wireAccumulator) {
          yield {
            type: 'wire',
            exchange: buildRedactedWireExchange(
              {
                url,
                method: 'POST',
                requestHeaders: headers,
                requestBody,
                status,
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
        throw classifyHttpStatus(providerId, status, JSON.stringify({ error: parsed.error }), response.headers, knownSecrets, now());
      }

      if (isRecord(parsed.usageMetadata)) {
        const um = parsed.usageMetadata;
        const cached = typeof um.cachedContentTokenCount === 'number' ? um.cachedContentTokenCount : undefined;
        lastUsage = {
          inputTokens: Number(um.promptTokenCount ?? 0),
          outputTokens: Number(um.candidatesTokenCount ?? 0),
          ...(cached !== undefined ? { cacheReadTokens: cached } : {})
        };
      }

      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
      if (candidates.length === 0 && isRecord(parsed.promptFeedback) && typeof parsed.promptFeedback.blockReason === 'string') {
        const reason = sanitizeErrorMessage(parsed.promptFeedback.blockReason, knownSecrets);
        throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} blocked the prompt: ${reason}`, {
          code: 'INVALID_REQUEST',
          providerId,
          retryable: false
        });
      }

      const firstCandidate = isRecord(candidates[0]) ? candidates[0] : undefined;
      if (!firstCandidate) {
        continue;
      }

      if (typeof firstCandidate.finishReason === 'string' && firstCandidate.finishReason.length > 0) {
        finishReason = firstCandidate.finishReason;
      }

      const content = isRecord(firstCandidate.content) ? firstCandidate.content : undefined;
      const parts = content && Array.isArray(content.parts) ? content.parts : [];

      for (const rawPart of parts) {
        if (!isRecord(rawPart)) {
          continue;
        }

        // Handle functionCall even if a part carries thought metadata alongside it.
        if (isRecord(rawPart.functionCall)) {
          const fc = rawPart.functionCall;
          const name = typeof fc.name === 'string' ? fc.name : '';
          const id = typeof fc.id === 'string' && fc.id.length > 0 ? fc.id : `gemini-call-${callIndex}`;
          callIndex += 1;
          const args = isRecord(fc.args) ? fc.args : {};
          const rawSig =
            typeof rawPart.thoughtSignature === 'string'
              ? rawPart.thoughtSignature
              : typeof rawPart.thought_signature === 'string'
                ? rawPart.thought_signature
                : undefined;

          yield {
            type: 'tool_call',
            call: {
              id,
              name,
              arguments: args,
              ...(rawSig ? { thoughtSignature: rawSig } : {})
            }
          };
          continue;
        }

        // Skip internal reasoning/thought summary text parts so chain-of-thought never leaks into answers.
        if (rawPart.thought === true) {
          continue;
        }

        if (typeof rawPart.text === 'string' && rawPart.text.length > 0) {
          yield { type: 'text_delta', text: rawPart.text };
        }
      }
    }
  } catch (error: unknown) {
    throw classifyFetchError(providerId, error, request.signal, knownSecrets);
  }

  if (lastUsage) {
    yield { type: 'usage', usage: lastUsage };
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
    ...(finishReason ? { stopReason: finishReason } : {}),
    ...(lastUsage ? { usage: lastUsage } : {})
  };
}

export async function listGeminiModels(
  providerId: GeminiProviderId,
  credentials: ProviderCredentials,
  options: GeminiClientOptions & { signal?: AbortSignal } = {}
): Promise<ModelInfo[]> {
  // Vertex AI has no API-key-readable /models endpoint; return the curated 14-model list directly.
  if (providerId === 'vertexai') {
    return VERTEX_AI_MODELS.map(model => ({ ...model }));
  }

  const apiKey = credentials.apiKey?.trim() ?? '';
  if (!apiKey) {
    throw new AIProviderError('Google Gemini API key is missing.', {
      code: 'MISSING_API_KEY',
      providerId: 'gemini',
      retryable: false
    });
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const knownSecrets = collectCredentialSecrets(credentials, options.knownSecrets);
  const baseUrl = normalizeGeminiBaseUrl(credentials.baseUrl);
  const url = `${baseUrl}/models?pageSize=1000`;
  const headers = buildGeminiHeaders('gemini', credentials, false);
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
      throw new AIProviderError('Google Gemini model list timed out.', {
        code: 'TIMEOUT',
        providerId: 'gemini',
        retryable: true,
        cause: error
      });
    }
    throw classifyFetchError('gemini', error, options.signal, knownSecrets);
  }

  try {
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw classifyHttpStatus('gemini', response.status, errorText, response.headers, knownSecrets);
    }

    const payload = (await response.json()) as unknown;
    const rawModels = isRecord(payload) && Array.isArray(payload.models) ? payload.models : [];
    const seen = new Set<string>();
    const models: ModelInfo[] = [];

    for (const item of rawModels) {
      if (!isRecord(item)) {
        continue;
      }
      const methods = Array.isArray(item.supportedGenerationMethods) ? item.supportedGenerationMethods : null;
      if (methods && !methods.includes('generateContent')) {
        continue;
      }
      const rawName = typeof item.name === 'string' ? item.name.trim() : '';
      const id = rawName.replace(/^models\//, '');
      if (!id || seen.has(id) || NON_CHAT_MODEL_PATTERN.test(id)) {
        continue;
      }
      seen.add(id);

      const displayName = typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : undefined;
      const contextWindow = typeof item.inputTokenLimit === 'number' && item.inputTokenLimit > 0 ? item.inputTokenLimit : undefined;
      const maxOutputTokens = typeof item.outputTokenLimit === 'number' && item.outputTokenLimit > 0 ? item.outputTokenLimit : undefined;

      models.push({
        id,
        ...(displayName ? { displayName } : {}),
        supportsTools: true,
        supportsImages: true,
        supportsImageInput: true,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {})
      });
    }

    return models;
  } finally {
    combined.cleanup();
  }
}
