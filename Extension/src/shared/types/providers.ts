// AI provider identifiers, defaults, and streaming request/event contracts.

import type { AgentTokenUsage, ToolCall, ToolDefinition } from './agent';

export const PROVIDER_IDS = [
  'chromeBuiltin',
  'openrouter',
  'openai',
  'anthropic',
  'gemini',
  'vertexai',
  'groq',
  'xai',
  'deepseek',
  'nvidia',
  'ollama',
  'lmstudio'
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export type ModelRole = 'agent' | 'summary' | 'scripts';

export type BuiltInAIAvailability = 'available' | 'downloadable' | 'downloading' | 'unavailable';

export interface BuiltInAIStatus {
  summarizer: BuiltInAIAvailability;
  languageModel: BuiltInAIAvailability;
}

export interface ProviderMeta {
  readonly id: ProviderId;
  readonly displayName: string;
  /** Hand-kept default, only for providers without a model list endpoint; '' means "pick from the live list". */
  readonly defaultModel: string;
  readonly defaultBaseUrl: string;
  readonly requiresApiKey: boolean;
  readonly isBuiltIn: boolean;
  readonly isLocalServer: boolean;
  readonly supportsToolCalling: boolean;
  readonly supportsImageInput: boolean;
  readonly hostPatterns: readonly string[];
}

export const PROVIDER_DEFAULTS: Readonly<Record<ProviderId, ProviderMeta>> = Object.freeze({
  chromeBuiltin: Object.freeze({
    id: 'chromeBuiltin',
    displayName: 'Chrome Built-in AI',
    defaultModel: 'automatic',
    defaultBaseUrl: '',
    requiresApiKey: false,
    isBuiltIn: true,
    isLocalServer: false,
    supportsToolCalling: false,
    supportsImageInput: false,
    hostPatterns: []
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    displayName: 'OpenRouter',
    defaultModel: '',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['https://openrouter.ai/*']
  }),
  openai: Object.freeze({
    id: 'openai',
    displayName: 'OpenAI',
    defaultModel: '',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['https://api.openai.com/*']
  }),
  anthropic: Object.freeze({
    id: 'anthropic',
    displayName: 'Anthropic',
    defaultModel: '',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['https://api.anthropic.com/*']
  }),
  gemini: Object.freeze({
    id: 'gemini',
    displayName: 'Google Gemini',
    defaultModel: '',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['https://generativelanguage.googleapis.com/*']
  }),
  vertexai: Object.freeze({
    id: 'vertexai',
    displayName: 'Google Vertex AI',
    defaultModel: 'gemini-4-argon',
    defaultBaseUrl: 'https://aiplatform.googleapis.com/v1',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['https://aiplatform.googleapis.com/*', 'https://*-aiplatform.googleapis.com/*']
  }),
  groq: Object.freeze({
    id: 'groq',
    displayName: 'Groq',
    defaultModel: '',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: false,
    hostPatterns: ['https://api.groq.com/*']
  }),
  xai: Object.freeze({
    id: 'xai',
    displayName: 'xAI Grok',
    defaultModel: '',
    defaultBaseUrl: 'https://api.x.ai/v1',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['https://api.x.ai/*']
  }),
  deepseek: Object.freeze({
    id: 'deepseek',
    displayName: 'DeepSeek',
    defaultModel: '',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: false,
    hostPatterns: ['https://api.deepseek.com/*']
  }),
  nvidia: Object.freeze({
    id: 'nvidia',
    displayName: 'NVIDIA NIM',
    defaultModel: '',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    requiresApiKey: true,
    isBuiltIn: false,
    isLocalServer: false,
    supportsToolCalling: true,
    supportsImageInput: false,
    hostPatterns: ['https://integrate.api.nvidia.com/*']
  }),
  ollama: Object.freeze({
    id: 'ollama',
    displayName: 'Ollama',
    defaultModel: '',
    defaultBaseUrl: 'http://localhost:11434',
    requiresApiKey: false,
    isBuiltIn: false,
    isLocalServer: true,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['http://localhost/*', 'http://127.0.0.1/*']
  }),
  lmstudio: Object.freeze({
    id: 'lmstudio',
    displayName: 'LM Studio',
    defaultModel: '',
    defaultBaseUrl: 'http://localhost:1234/v1',
    requiresApiKey: false,
    isBuiltIn: false,
    isLocalServer: true,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['http://localhost/*', 'http://127.0.0.1/*']
  })
});

export type ProviderMetadata = ProviderMeta;

export interface ProviderCredentials {
  apiKey?: string;
  baseUrl?: string;
  vertexProject?: string;
  vertexRegion?: string;
  accessToken?: string;
  vertexAuthMode?: 'api_key' | 'bearer';
}

export type AIProviderErrorCode =
  | 'CONSENT_REQUIRED'
  | 'CONSENT_DECLINED'
  | 'MISSING_API_KEY'
  | 'INVALID_CONFIG'
  | 'UNSUPPORTED_PROVIDER'
  | 'UNSUPPORTED_CAPABILITY'
  | 'UNSUPPORTED_LANGUAGE'
  | 'BUILTIN_AI_UNAVAILABLE'
  | 'BUILTIN_AI_DOWNLOAD_REQUIRED'
  | 'BUILTIN_AI_NO_DOCUMENT'
  | 'RATE_LIMITED'
  | 'AUTH_ERROR'
  | 'FORBIDDEN'
  | 'PAYMENT_REQUIRED'
  | 'NOT_FOUND'
  | 'MODEL_NOT_FOUND'
  | 'CONTEXT_LENGTH_EXCEEDED'
  | 'INVALID_REQUEST'
  | 'SERVER_ERROR'
  | 'HTTP_ERROR'
  | 'NETWORK_ERROR'
  | 'STREAM_PARSE_ERROR'
  | 'TIMEOUT'
  | 'ABORTED';

export interface AIProviderErrorOptions {
  code: AIProviderErrorCode;
  providerId: ProviderId;
  retryable?: boolean;
  status?: number;
  retryAfterMs?: number;
  rawBody?: string;
  cause?: unknown;
}

export class AIProviderError extends Error {
  readonly code: AIProviderErrorCode;
  readonly providerId: ProviderId;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly rawBody?: string;

  constructor(message: string, options: AIProviderErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AIProviderError';
    this.code = options.code;
    this.providerId = options.providerId;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.rawBody = options.rawBody;
  }
}

export interface ModelSelection {
  providerId: ProviderId;
  modelId: string;
}

export interface FavoriteModel {
  providerId: ProviderId;
  modelId: string;
}

export interface ModelInfo {
  id: string;
  displayName?: string;
  createdAt?: string;
  supportsTools?: boolean;
  supportsImages?: boolean;
  supportsImageInput?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  recommended?: boolean;
  isFallback?: boolean;
}

export type AIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: string; data: string }
  | {
      type: 'tool_call';
      id: string;
      name: string;
      arguments: Record<string, unknown>;
      rawArgumentsJson?: string;
      thoughtSignature?: string;
    }
  | {
      type: 'tool_result';
      toolCallId: string;
      toolName: string;
      content: string;
      isError: boolean;
      images?: Array<{ mediaType: string; data: string }>;
    }
  // Anthropic reasoning, replayed byte-for-byte within a run (the signature binds it) and to Anthropic only.
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

export type AIThinkingPart = Extract<AIContentPart, { type: 'thinking' | 'redacted_thinking' }>;

export interface AIMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string | AIContentPart[];
}

export function isThinkingPart(part: AIContentPart): part is AIThinkingPart {
  return part.type === 'thinking' || part.type === 'redacted_thinking';
}

/**
 * The history without thinking parts (other providers, saved conversations): a message left empty is dropped, and one
 * left with a single text part becomes plain text, the form a reply without thinking has.
 */
export function withoutThinking(messages: readonly AIMessage[]): AIMessage[] {
  const out: AIMessage[] = [];
  for (const msg of messages) {
    if (typeof msg.content === 'string' || !msg.content.some(isThinkingPart)) {
      out.push(msg);
      continue;
    }
    const content = msg.content.filter(part => !isThinkingPart(part));
    const only = content.length === 1 ? content[0] : undefined;
    if (content.length > 0) {
      out.push({ ...msg, content: only?.type === 'text' ? only.text : content });
    }
  }
  return out;
}

// Anthropic (`model_context_window_exceeded`: the context filled up mid-reply), OpenAI-compatible and Ollama, Gemini.
const OUTPUT_LIMIT_STOPS = new Set(['max_tokens', 'model_context_window_exceeded', 'length', 'MAX_TOKENS']);

/** A stop reason saying the reply was cut off by a token limit, so its last block may be incomplete. */
export function isOutputLimitStop(stopReason?: string): boolean {
  return stopReason !== undefined && OUTPUT_LIMIT_STOPS.has(stopReason);
}

export interface AIWireExchange {
  url: string;
  method: string;
  requestHeaders?: Record<string, string>;
  requestBody: string;
  requestBodyTruncated?: boolean;
  status?: number;
  responseHeaders?: Record<string, string>;
  responseBody: string;
  responseBodyTruncated?: boolean;
  durationMs?: number;
  timestamp: string;
  providerId?: ProviderId;
  modelId?: string;
}

export interface AIRequest {
  providerId: ProviderId;
  modelId: string;
  role: ModelRole;
  systemPrompt: string;
  messages: AIMessage[];
  tools?: ToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  topK?: number;
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  recordWire?: boolean;
  credentials?: ProviderCredentials;
  taskId?: string;
}

export type AIStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'thinking'; part: AIThinkingPart }
  | { type: 'usage'; usage: AgentTokenUsage }
  | { type: 'wire'; exchange: AIWireExchange }
  | { type: 'done'; stopReason?: string; usage?: AgentTokenUsage }
  | { type: 'error'; error: string; code?: string; retryable?: boolean; status?: number };

export interface AIProviderAdapter {
  streamChat(request: AIRequest, credentials: ProviderCredentials): AsyncIterable<AIStreamEvent>;
  listModels(credentials: ProviderCredentials, signal?: AbortSignal): Promise<ModelInfo[]>;
}
