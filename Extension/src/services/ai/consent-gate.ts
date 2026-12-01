// Per-provider AI data consent gate delegating to M1 safety policy and ConfigStore.

import { ConfigStore } from '@/services/storage/config-store';
import { evaluateProviderConsent, isConsentExempt, permitsProviderRequests } from '@/shared/safety/ai-consent';
import { createConfirmAuditEntry, redactUrlQuerySecrets } from '@/shared/safety/audit';
import type { AuditLogEntry, ConsentRequest, ModelRole, ProviderId } from '@/shared/types';
import { AIProviderError, PROVIDER_DEFAULTS } from '@/shared/types';

export type ConsentPromptDecision = 'allowed' | 'declined' | 'dismissed';

export type ConsentPromptHandler = (request: ConsentRequest, signal?: AbortSignal) => Promise<ConsentPromptDecision>;

export interface ConsentGateOptions {
  configStore?: Pick<ConfigStore, 'getConsent' | 'setProviderConsent'>;
  onConsentRequired?: ConsentPromptHandler;
  recordAudit?: (entry: AuditLogEntry) => Promise<void> | void;
  now?: () => Date;
}

export interface EnsureConsentInput {
  providerId: ProviderId;
  baseUrl?: string;
  role?: ModelRole;
  reason?: string;
  taskId?: string;
  signal?: AbortSignal;
  onConsentRequired?: ConsentPromptHandler;
}

export interface EnsureConsentResult {
  status: 'not_needed' | 'allowed';
  prompted: boolean;
}

let consentRequestSeq = 0;

function nextConsentRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  consentRequestSeq += 1;
  return `consent_${Date.now()}_${consentRequestSeq}`;
}

async function awaitWithAbort<T>(promise: Promise<T>, providerId: ProviderId, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    throw new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} consent prompt aborted.`, {
      code: 'ABORTED',
      providerId,
      retryable: false
    });
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = (): void => {
      reject(
        new AIProviderError(`${PROVIDER_DEFAULTS[providerId].displayName} consent prompt aborted.`, {
          code: 'ABORTED',
          providerId,
          retryable: false
        })
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

type SettledPromptResult =
  | { readonly ok: true; readonly decision: ConsentPromptDecision }
  | { readonly ok: false; readonly error: unknown };

interface PendingProviderPrompt {
  readonly request: ConsentRequest;
  readonly firstHandler: ConsentPromptHandler;
  readonly sharedController: AbortController;
  sharedPromise?: Promise<SettledPromptResult>;
  sharedWaiters: number;
  activeCallers: number;
  persistPromise?: Promise<void>;
}

export class ConsentGate {
  private readonly configStore: Pick<ConfigStore, 'getConsent' | 'setProviderConsent'>;
  private readonly defaultHandler?: ConsentPromptHandler;
  private readonly recordAudit?: (entry: AuditLogEntry) => Promise<void> | void;
  private readonly now: () => Date;
  private readonly pendingPrompts = new Map<ProviderId, PendingProviderPrompt>();

  constructor(options: ConsentGateOptions = {}) {
    this.configStore = options.configStore ?? new ConfigStore();
    this.defaultHandler = options.onConsentRequired;
    this.recordAudit = options.recordAudit;
    this.now = options.now ?? (() => new Date());
  }

  async ensureConsent(input: EnsureConsentInput): Promise<EnsureConsentResult> {
    const { providerId, baseUrl, role, reason, taskId, signal } = input;
    const displayName = PROVIDER_DEFAULTS[providerId].displayName;

    // Fast path: chromeBuiltin and strict loopback local servers are exempt.
    if (isConsentExempt(providerId, baseUrl)) {
      return { status: 'not_needed', prompted: false };
    }

    if (signal?.aborted) {
      throw new AIProviderError(`${displayName} request aborted before consent check.`, {
        code: 'ABORTED',
        providerId,
        retryable: false
      });
    }

    const consentState = await this.configStore.getConsent();
    const status = evaluateProviderConsent(providerId, consentState, baseUrl);

    if (permitsProviderRequests(status)) {
      return {
        status: status === 'not_needed' ? 'not_needed' : 'allowed',
        prompted: false
      };
    }

    if (status === 'declined') {
      throw new AIProviderError(`Data sharing consent for ${displayName} was declined. Change it in Settings to continue.`, {
        code: 'CONSENT_DECLINED',
        providerId,
        retryable: false
      });
    }

    // Status is 'undecided': check for an interactive prompt handler.
    const handler = input.onConsentRequired ?? this.defaultHandler;
    if (!handler) {
      throw new AIProviderError(`User consent is required before sending data to ${displayName}.`, {
        code: 'CONSENT_REQUIRED',
        providerId,
        retryable: false
      });
    }

    const decision = await this.promptCoalesced(providerId, {
      baseUrl,
      role,
      reason,
      taskId,
      signal,
      handler
    });

    if (decision === 'allowed') {
      return { status: 'allowed', prompted: true };
    }

    if (decision === 'declined') {
      throw new AIProviderError(`Data sharing consent for ${displayName} was declined. Change it in Settings to continue.`, {
        code: 'CONSENT_DECLINED',
        providerId,
        retryable: false
      });
    }

    throw new AIProviderError(`User consent is required before sending data to ${displayName}.`, {
      code: 'CONSENT_REQUIRED',
      providerId,
      retryable: false
    });
  }

  private async promptCoalesced(
    providerId: ProviderId,
    params: {
      baseUrl?: string;
      role?: ModelRole;
      reason?: string;
      taskId?: string;
      signal?: AbortSignal;
      handler: ConsentPromptHandler;
    }
  ): Promise<ConsentPromptDecision> {
    const existing = this.pendingPrompts.get(providerId);

    // Same handler coalescing: invoke the shared handler once and isolate per-caller AbortSignals.
    if (existing && params.handler === existing.firstHandler && existing.sharedPromise && !existing.sharedController.signal.aborted) {
      existing.sharedWaiters += 1;
      existing.activeCallers += 1;
      try {
        const outcome = await awaitWithAbort(existing.sharedPromise, providerId, params.signal);
        if (!outcome.ok) {
          throw outcome.error;
        }
        return outcome.decision;
      } finally {
        existing.sharedWaiters -= 1;
        existing.activeCallers -= 1;
        if (params.signal?.aborted && existing.sharedWaiters === 0 && !existing.sharedController.signal.aborted) {
          existing.sharedController.abort();
        }
        if (existing.activeCallers === 0 && this.pendingPrompts.get(providerId) === existing) {
          this.pendingPrompts.delete(providerId);
        }
      }
    }

    // Distinct per-task handler (e.g., TaskService concurrent tasks for the same provider):
    // reuse the existing ConsentRequest ID so InteractionGate suspends & tracks each task independently,
    // while deduplicating consent persistence and confirm auditing across all waiting tasks.
    if (existing) {
      existing.activeCallers += 1;
      try {
        const outcomePromise = this.invokeHandlerAndPersist(providerId, existing, params.handler, params.taskId, params.signal);
        const outcome = await awaitWithAbort(outcomePromise, providerId, params.signal);
        if (!outcome.ok) {
          throw outcome.error;
        }
        return outcome.decision;
      } finally {
        existing.activeCallers -= 1;
        if (existing.activeCallers === 0 && this.pendingPrompts.get(providerId) === existing) {
          this.pendingPrompts.delete(providerId);
        }
      }
    }

    const sanitizedBaseUrl = params.baseUrl?.trim() ? redactUrlQuerySecrets(params.baseUrl.trim()) : undefined;
    const request: ConsentRequest = {
      requestId: nextConsentRequestId(),
      providerId,
      ...(sanitizedBaseUrl ? { baseUrl: sanitizedBaseUrl } : {}),
      ...(params.role ? { role: params.role } : {}),
      ...(params.reason ? { reason: params.reason } : {})
    };

    const entry: PendingProviderPrompt = {
      request,
      firstHandler: params.handler,
      sharedController: new AbortController(),
      sharedWaiters: 1,
      activeCallers: 1
    };
    this.pendingPrompts.set(providerId, entry);
    entry.sharedPromise = this.invokeHandlerAndPersist(providerId, entry, params.handler, params.taskId, entry.sharedController.signal);

    try {
      const outcome = await awaitWithAbort(entry.sharedPromise, providerId, params.signal);
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.decision;
    } finally {
      entry.sharedWaiters -= 1;
      entry.activeCallers -= 1;
      if (params.signal?.aborted && entry.sharedWaiters === 0 && !entry.sharedController.signal.aborted) {
        entry.sharedController.abort();
      }
      if (entry.activeCallers === 0 && this.pendingPrompts.get(providerId) === entry) {
        this.pendingPrompts.delete(providerId);
      }
    }
  }

  private async persistDecisionOnce(
    providerId: ProviderId,
    entry: PendingProviderPrompt,
    decision: 'allowed' | 'declined',
    taskId?: string
  ): Promise<void> {
    if (!entry.persistPromise) {
      entry.persistPromise = (async () => {
        const nowDate = this.now();
        await this.configStore.setProviderConsent(providerId, decision, nowDate.toISOString());
        if (this.recordAudit) {
          const auditEntry = createConfirmAuditEntry({
            taskId: taskId ?? `consent:${providerId}`,
            tool: 'ai_consent',
            question: `Allow sending data to ${PROVIDER_DEFAULTS[providerId].displayName}?`,
            answer: decision,
            time: nowDate
          });
          try {
            await this.recordAudit(auditEntry);
          } catch {
            // Audit logging failures must never break consent persistence.
          }
        }
      })();
    }
    await entry.persistPromise;
  }

  private async invokeHandlerAndPersist(
    providerId: ProviderId,
    entry: PendingProviderPrompt,
    handler: ConsentPromptHandler,
    taskId?: string,
    signal?: AbortSignal
  ): Promise<SettledPromptResult> {
    try {
      const decision = await handler(entry.request, signal);
      if (decision === 'allowed' || decision === 'declined') {
        await this.persistDecisionOnce(providerId, entry, decision, taskId);
      }
      return { ok: true, decision };
    } catch (error: unknown) {
      return { ok: false, error };
    }
  }
}

export { ConsentGate as AIConsentGate };
