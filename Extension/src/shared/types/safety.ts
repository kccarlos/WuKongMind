// Safety, Terms of Use, AI data consent, output reporting, and audit log contracts.

import type { ModelRole, ProviderId } from './providers';

export const TERMS_VERSION = 1;

export interface TermsAcceptance {
  acceptedVersion: number;
  acceptedAt?: string;
}

export type ProviderConsentStatus = 'not_needed' | 'undecided' | 'allowed' | 'declined';

export interface ProviderConsentRecord {
  status: 'allowed' | 'declined';
  timestamp: string;
}

export interface ProviderPolicyInfo {
  readonly termsUrl: string;
  readonly privacyUrl: string;
  readonly noteKey?: string;
}

export interface ConsentRequest {
  requestId: string;
  providerId: ProviderId;
  baseUrl?: string;
  role?: ModelRole;
  reason?: string;
}

export const REPORT_REASONS = ['inaccurate', 'harassment', 'hate', 'sexual', 'violence', 'illegal', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export type OutputReportFeature = 'summary' | 'agent_answer';

export interface OutputReportTarget {
  feature: OutputReportFeature;
  siteUrl: string;
  pageTitle: string;
  pageUrl?: string;
  model: string;
  question?: string;
  text: string;
}

export interface OutputReportDraft {
  subject: string;
  body: string;
  mailtoUrl: string | null;
  clipboardText: string;
  truncated: boolean;
}

export const AUDIT_EVENT_KINDS = ['task', 'step', 'fetch', 'confirm', 'state', 'end', 'scriptRequest', 'scriptAI', 'toolTrial'] as const;

export type AuditEventKind = (typeof AUDIT_EVENT_KINDS)[number];

export interface AuditLogEntry {
  id: string;
  kind: AuditEventKind;
  timestamp: number;
  time: string;
  dayKey: string;
  taskId: string;
  step?: number;
  tool?: string;
  durationMs?: number;
  arguments?: string;
  resultSummary?: string;
  isError?: boolean;
  truncated?: boolean;
  savedPath?: string;
  warning?: string;
  pageUrl?: string;
  url?: string;
  method?: string;
  question?: string;
  answer?: string;
  prompt?: string;
  model?: string;
  provider?: string;
  outcome?: string;
  steps?: number;
  tokens?: number;
  scriptId?: string;
  scriptName?: string;
  status?: number;
  itemsAsked?: number;
  itemsFromCache?: number;
  tokensIn?: number;
  tokensOut?: number;
  stateDigest?: string;
}
