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
    defaultModel: 'moonshotai/kimi-k2',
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
    defaultModel: 'gpt-4o-mini',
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
    defaultModel: 'claude-3-haiku-20240307',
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
    defaultModel: 'gemini-2.5-flash',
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
    defaultModel: 'gemini-2.5-flash',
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
    defaultModel: 'llama-3.1-8b-instant',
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
    defaultModel: 'grok-3',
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
    defaultModel: 'deepseek-chat',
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
    defaultModel: 'deepseek-ai/deepseek-v4-flash-0731',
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
    defaultModel: 'llama3.2',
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
    defaultModel: 'local-model',
    defaultBaseUrl: 'http://localhost:1234/v1',
    requiresApiKey: false,
    isBuiltIn: false,
    isLocalServer: true,
    supportsToolCalling: true,
    supportsImageInput: true,
    hostPatterns: ['http://localhost/*', 'http://127.0.0.1/*']
  })
});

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
  contextWindow?: number;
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
    };

export interface AIMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string | AIContentPart[];
}

export interface AIWireExchange {
  url: string;
  method: string;
  requestBody: string;
  status?: number;
  responseBody: string;
  durationMs?: number;
  timestamp: string;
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
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  recordWire?: boolean;
}

export type AIStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: AgentTokenUsage }
  | { type: 'wire'; exchange: AIWireExchange }
  | { type: 'done'; stopReason?: string; usage?: AgentTokenUsage }
  | { type: 'error'; error: string; code?: string; retryable?: boolean };
