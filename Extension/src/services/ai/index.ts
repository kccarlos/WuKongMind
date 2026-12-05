// Public barrel exports for the WukongMind AI service layer.

export {
  ANTHROPIC_VERSION,
  buildAnthropicHeaders,
  buildAnthropicRequestBody,
  canonicalJsonStringify,
  listAnthropicModels,
  normalizeAnthropicBaseUrl,
  stableJsonStringify,
  streamAnthropicChat
} from './anthropic';
export type { AnthropicClientOptions } from './anthropic';

export {
  BUILTIN_AI_MODELS,
  BuiltInAIAdapter,
  checkBuiltInAvailability,
  getDefaultBuiltInAIAdapter,
  handleBuiltinSummarizeResult,
  resolveBuiltInAIGlobals,
  resolveLanguageModelSampling
} from './builtin-ai';
export type {
  BuiltInAIAdapterOptions,
  BuiltInAIAvailabilityOptions,
  BuiltInAIGlobals,
  BuiltInRuntimeMessaging,
  LanguageModelNamespace,
  SummarizerNamespace
} from './builtin-ai';

export { AIConsentGate, ConsentGate } from './consent-gate';
export type {
  ConsentGateOptions,
  ConsentPromptDecision,
  ConsentPromptHandler,
  EnsureConsentInput,
  EnsureConsentResult
} from './consent-gate';

export {
  classifyFetchError,
  classifyHttpStatus,
  createCombinedAbortSignal,
  extractProviderErrorInfo,
  isAbortError,
  isRecord,
  isRetryableStatus,
  isTimeoutError,
  parseDurationToMs,
  parseRetryAfterMs,
  sanitizeErrorMessage,
  stripDataUriPrefix,
  toDataUri
} from './errors';
export type { ParsedProviderErrorInfo } from './errors';

export {
  buildGeminiHeaders,
  buildGeminiRequestBody,
  listGeminiModels,
  normalizeGeminiBaseUrl,
  resolveGeminiEndpoint,
  resolveVertexBaseUrl,
  sanitizeGeminiSchema,
  streamGeminiChat,
  VERTEX_AI_MODELS,
  VERTEX_DEFAULT_AGENT_MODEL
} from './gemini';
export type { GeminiClientOptions, GeminiProviderId } from './gemini';

export {
  CURATED_MODELS,
  getCuratedModels,
  agentMaxOutputTokens,
  inferModelSupportsImageInput,
  isFavoriteModel,
  MAX_FAVORITE_MODELS,
  MODEL_LIST_TIMEOUT_MS,
  ModelCatalogService,
  normalizeBaseUrl,
  resolveEffectiveBaseUrl,
  resolveRoleModel,
  toggleFavoriteModel
} from './model-catalog';
export type {
  ListModelsOptions,
  ModelCatalogResult,
  ModelCatalogServiceOptions,
  ModelCatalogSource,
  ResolvedRoleModel
} from './model-catalog';

export {
  buildOllamaRequestBody,
  listOllamaModels,
  normalizeOllamaBaseUrl,
  streamOllamaChat
} from './ollama';
export type { OllamaClientOptions } from './ollama';

export {
  buildOpenAICompatHeaders,
  buildOpenAICompatRequestBody,
  isOpenAICompatProvider,
  isReasoningOrFixedTempModel,
  listOpenAICompatModels,
  NON_CHAT_MODEL_PATTERN,
  normalizeOpenAIBaseUrl,
  OPENAI_COMPAT_PROVIDERS,
  streamOpenAICompatChat
} from './openai-compat';
export type { OpenAICompatClientOptions, OpenAICompatProviderId, OpenAIRequestBuildFlags } from './openai-compat';

export {
  getDefaultProviderRegistry,
  getProviderMetadata,
  listModels,
  listProviders,
  ProviderRegistry,
  streamChat,
  supportsImageInput
} from './provider-registry';
export type { ProviderRegistryOptions, StreamChatOptions } from './provider-registry';

export { iterateNdjsonLines, iterateSseEvents } from './sse';
export type { SseMessage, StreamParseOptions } from './sse';

export {
  buildRedactedWireExchange,
  collectCredentialSecrets,
  redactWireBody,
  scrubThinkingFromWireBody,
  redactWireHeaders,
  redactWireUrl,
  WIRE_LIMITS,
  WireBodyAccumulator
} from './wire';
export type { BuildWireExchangeInput, HeaderInput, WireRedactionOptions } from './wire';
