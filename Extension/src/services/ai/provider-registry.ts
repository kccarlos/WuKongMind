// Unified AI Provider Registry orchestrating all 12 providers, consent gate,
// wire redaction, model catalog, Built-in AI, and 3-role resolution (PROJECT.md § 3).

import { ConfigStore } from '@/services/storage/config-store';
import type {
  AIRequest,
  AIStreamEvent,
  AuditLogEntry,
  BuiltInAIStatus,
  BuiltinSummarizeResultPayload,
  ExtensionConfig,
  ModelInfo,
  ModelRole,
  ProviderCredentials,
  ProviderId,
  ProviderMeta
} from '@/shared/types';
import { AIProviderError, PROVIDER_DEFAULTS, PROVIDER_IDS, withoutThinking } from '@/shared/types';
import { streamAnthropicChat } from './anthropic';
import type { BuiltInAIAvailabilityOptions } from './builtin-ai';
import { BuiltInAIAdapter, getDefaultBuiltInAIAdapter } from './builtin-ai';
import type { ConsentPromptHandler } from './consent-gate';
import { ConsentGate } from './consent-gate';
import { classifyFetchError } from './errors';
import { streamGeminiChat } from './gemini';
import type { ListModelsOptions, ModelCatalogResult, ResolvedRoleModel } from './model-catalog';
import { inferModelSupportsImageInput, ModelCatalogService, resolveEffectiveBaseUrl, resolveRoleModel } from './model-catalog';
import { streamOllamaChat } from './ollama';
import { streamOpenAICompatChat } from './openai-compat';
import { collectCredentialSecrets } from './wire';

const PROVIDER_ID_SET = new Set<string>(PROVIDER_IDS);

export interface ProviderRegistryOptions {
  configStore?: ConfigStore;
  consentGate?: ConsentGate;
  modelCatalog?: ModelCatalogService;
  builtInAI?: BuiltInAIAdapter;
  fetchImpl?: typeof fetch;
  onConsentRequired?: ConsentPromptHandler;
  recordAudit?: (entry: AuditLogEntry) => Promise<void> | void;
  now?: () => number;
  /** Wait before the one retry of an overloaded (529) provider; default 1.5 s. */
  retryDelayMs?: number;
}

export interface StreamChatOptions {
  credentials?: ProviderCredentials;
  knownSecrets?: readonly string[];
  onConsentRequired?: ConsentPromptHandler;
  taskId?: string;
}

function assertValidProviderId(providerId: string): asserts providerId is ProviderId {
  if (!PROVIDER_ID_SET.has(providerId)) {
    throw new AIProviderError(`Unsupported AI provider "${providerId}".`, {
      code: 'UNSUPPORTED_PROVIDER',
      providerId: 'openrouter',
      retryable: false
    });
  }
}

export class ProviderRegistry {
  private readonly configStore: ConfigStore;
  private readonly consentGate: ConsentGate;
  private readonly modelCatalog: ModelCatalogService;
  private readonly builtInAI: BuiltInAIAdapter;
  private readonly fetchImpl?: typeof fetch;
  private readonly now?: () => number;
  private readonly retryDelayMs: number;

  constructor(options: ProviderRegistryOptions = {}) {
    this.retryDelayMs = options.retryDelayMs ?? 1_500;
    this.configStore = options.configStore ?? new ConfigStore();
    this.consentGate =
      options.consentGate
      ?? new ConsentGate({
        configStore: this.configStore,
        onConsentRequired: options.onConsentRequired,
        recordAudit: options.recordAudit,
        now: options.now ? () => new Date(options.now?.() ?? Date.now()) : undefined
      });
    this.modelCatalog =
      options.modelCatalog
      ?? new ModelCatalogService({
        configStore: this.configStore,
        fetchImpl: options.fetchImpl
      });
    this.builtInAI = options.builtInAI ?? new BuiltInAIAdapter();
    this.fetchImpl = options.fetchImpl;
    this.now = options.now;
  }

  listProviders(): readonly ProviderMeta[] {
    return PROVIDER_IDS.map(id => PROVIDER_DEFAULTS[id]);
  }

  getProviderMetadata(providerId: ProviderId): ProviderMeta {
    assertValidProviderId(providerId);
    return PROVIDER_DEFAULTS[providerId];
  }

  supportsImageInput(providerId: ProviderId, modelId?: string, modelInfo?: ModelInfo): boolean {
    assertValidProviderId(providerId);
    return inferModelSupportsImageInput(providerId, modelId, modelInfo);
  }

  async checkBuiltInAvailability(options?: BuiltInAIAvailabilityOptions): Promise<BuiltInAIStatus> {
    return this.builtInAI.checkAvailability(options);
  }

  handleBuiltinSummarizeResult(payload: BuiltinSummarizeResultPayload): boolean {
    return this.builtInAI.handleBuiltinSummarizeResult(payload);
  }

  async resolveRole(role: ModelRole, config?: ExtensionConfig): Promise<ResolvedRoleModel> {
    const loaded = config ?? (await this.configStore.loadConfig());
    const selection =
      role === 'agent' ? loaded.roles.agent : role === 'summary' ? loaded.roles.summary : (loaded.roles.scripts ?? loaded.roles.summary);
    const builtInStatus = selection?.providerId === 'chromeBuiltin' ? await this.builtInAI.checkAvailability() : undefined;
    return resolveRoleModel(loaded.roles, loaded.secrets, role, { builtInStatus });
  }

  async listModels(providerId: ProviderId, credentials?: ProviderCredentials, options?: ListModelsOptions): Promise<ModelCatalogResult> {
    assertValidProviderId(providerId);
    let resolvedCredentials = credentials;
    if (!resolvedCredentials) {
      const secrets = await this.configStore.getSecrets();
      resolvedCredentials = secrets[providerId] ?? {};
    }
    return this.modelCatalog.listModels(providerId, resolvedCredentials, options);
  }

  async invalidateModelCatalog(providerId?: ProviderId): Promise<void> {
    await this.modelCatalog.invalidate(providerId);
  }

  /**
   * Streams the reply, retrying once after a short wait when the provider says it is overloaded (HTTP 529) before any
   * text or tool call reached the caller. A second 529, or any other error, is reported as it is.
   */
  async *streamChat(request: AIRequest, options: StreamChatOptions = {}): AsyncGenerator<AIStreamEvent> {
    // The status decides; the text is read only when the error carries none and does not rule out a retry.
    const isOverload = (e: { error: string; retryable?: boolean; status?: number }) =>
      e.status === 529 || (e.status === undefined && e.retryable !== false && /overload|\b529\b/i.test(e.error));
    for (let attempt = 0; ; attempt += 1) {
      let delivered = false;
      let overloaded = false;
      // Usage and wire events of the first attempt wait until it delivers, so a retried attempt is not counted twice.
      const held: AIStreamEvent[] = [];
      try {
        for await (const event of this.streamChatOnce(request, options)) {
          if (event.type === 'error' && attempt === 0 && !delivered && isOverload(event)) {
            overloaded = true;
            break;
          }
          if (attempt === 0 && !delivered && (event.type === 'usage' || event.type === 'wire')) {
            held.push(event);
            continue;
          }
          delivered ||= event.type === 'text_delta' || event.type === 'tool_call';
          yield* held.splice(0);
          yield event;
        }
      } catch (error: unknown) {
        if (delivered || attempt > 0 || !(error instanceof AIProviderError) || error.status !== 529) {
          yield* held;
          throw error;
        }
        overloaded = true;
      }
      if (!overloaded) {
        yield* held;
        return;
      }
      await this.waitBeforeRetry(request.signal);
    }
  }

  // The retry delay; a stop during the wait ends it at once.
  private waitBeforeRetry(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', stop);
        resolve();
      }, this.retryDelayMs);
      if (signal?.aborted) {
        stop();
        return;
      }
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  private async *streamChatOnce(anyRequest: AIRequest, options: StreamChatOptions): AsyncGenerator<AIStreamEvent> {
    assertValidProviderId(anyRequest.providerId);
    // Thinking blocks are Anthropic's own: replayed to it, never sent to another provider.
    const request = anyRequest.providerId === 'anthropic' ? anyRequest : { ...anyRequest, messages: withoutThinking(anyRequest.messages) };

    // Load stored credentials unless explicitly provided on options or request.
    const allSecrets = await this.configStore.getSecrets();
    const credentials: ProviderCredentials = options.credentials ?? request.credentials ?? allSecrets[request.providerId] ?? {};
    const effectiveBaseUrl = resolveEffectiveBaseUrl(request.providerId, credentials);

    // Enforce AI data consent gate BEFORE building any headers or calling fetch().
    await this.consentGate.ensureConsent({
      providerId: request.providerId,
      baseUrl: effectiveBaseUrl || undefined,
      role: request.role,
      taskId: options.taskId ?? request.taskId,
      signal: request.signal,
      onConsentRequired: options.onConsentRequired
    });

    // Collect all configured API keys so wire capture & error messages never leak any secret.
    const configuredKeys: string[] = [];
    for (const secret of Object.values(allSecrets)) {
      if (secret?.apiKey?.trim()) {
        configuredKeys.push(secret.apiKey.trim());
      }
    }
    const knownSecrets = collectCredentialSecrets(credentials, [...configuredKeys, ...(options.knownSecrets ?? [])]);

    const clientOptions = {
      fetchImpl: this.fetchImpl,
      knownSecrets,
      now: this.now
    };

    try {
      switch (request.providerId) {
        case 'chromeBuiltin':
          yield* this.builtInAI.streamChat(request);
          return;
        case 'anthropic':
          yield* streamAnthropicChat(request, credentials, clientOptions);
          return;
        case 'gemini':
        case 'vertexai':
          yield* streamGeminiChat(request, credentials, clientOptions);
          return;
        case 'ollama':
          yield* streamOllamaChat(request, credentials, clientOptions);
          return;
        case 'openrouter':
        case 'openai':
        case 'groq':
        case 'xai':
        case 'deepseek':
        case 'nvidia':
        case 'lmstudio':
          yield* streamOpenAICompatChat(request, credentials, clientOptions);
          return;
      }
    } catch (error: unknown) {
      throw classifyFetchError(request.providerId, error, request.signal, knownSecrets);
    }
  }
}

let defaultRegistry: ProviderRegistry | null = null;

export function getDefaultProviderRegistry(): ProviderRegistry {
  if (!defaultRegistry) {
    defaultRegistry = new ProviderRegistry({
      builtInAI: getDefaultBuiltInAIAdapter()
    });
  }
  return defaultRegistry;
}

export function listProviders(): readonly ProviderMeta[] {
  return getDefaultProviderRegistry().listProviders();
}

export function getProviderMetadata(providerId: ProviderId): ProviderMeta {
  return getDefaultProviderRegistry().getProviderMetadata(providerId);
}

export function supportsImageInput(providerId: ProviderId, modelId?: string, modelInfo?: ModelInfo): boolean {
  return getDefaultProviderRegistry().supportsImageInput(providerId, modelId, modelInfo);
}

export function streamChat(request: AIRequest, options?: StreamChatOptions): AsyncIterable<AIStreamEvent> {
  return getDefaultProviderRegistry().streamChat(request, options);
}

export async function listModels(
  providerId: ProviderId,
  credentials?: ProviderCredentials,
  options?: ListModelsOptions
): Promise<ModelInfo[]> {
  const result = await getDefaultProviderRegistry().listModels(providerId, credentials, options);
  return result.models;
}
