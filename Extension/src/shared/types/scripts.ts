// Userscript records, metadata, version history, approval sheets, and GM_* RPC contracts.

import type { PageFeedbackReport } from './agent';
import type { SiteToolSlot } from './sites';

export type ScriptInjectionTime = 'document-start' | 'document-end';
export type ScriptExecutionEnvironment = 'isolated' | 'page';

export type ScriptSource = { kind: 'agent'; userPrompt?: string } | { kind: 'imported'; installUrl?: string };

export type ScriptErrorKind = 'script' | 'api' | 'service';

export interface ScriptErrorRecord {
  scriptId: string;
  scriptName: string;
  kind: ScriptErrorKind;
  message: string;
  line?: number;
  stack?: string;
  afterLoad: boolean;
  loadId?: string;
  url?: string;
  occurredAt: string;
  count: number;
}

export interface ScriptHeaderLine {
  key: string;
  value: string;
}

export interface ScriptRequirePin {
  url: string;
  sha256: string;
  sizeBytes: number;
}

export interface UserScriptMetadata {
  lines: ScriptHeaderLine[];
  authorVersion?: string;
  runAtText?: string;
  installUrl?: string;
  sourceHost?: string;
  upstreamHash?: string;
  locallyChanged: boolean;
  grants: string[];
  connectHosts: string[];
  requireUrls: string[];
  requirePins?: ScriptRequirePin[];
  excludePatterns: string[];
  injectInto?: 'page' | 'content' | 'auto';
  provides: SiteToolSlot[];
  threadMatches: string[];
  listMatches: string[];
  testUrls: string[];
  description?: string;
  author?: string;
  namespace?: string;
  homepage?: string;
  downloadUrl?: string;
  updateUrl?: string;
  supportUrl?: string;
  icon?: string;
}

export type ScriptVersionOrigin =
  | { kind: 'saved-by-agent'; userPrompt?: string }
  | { kind: 'changed-by-agent'; userPrompt?: string }
  | { kind: 'edited-by-user' }
  | { kind: 'restored'; fromVersion: number }
  | { kind: 'imported' }
  | { kind: 'updated' };

export interface UserScriptVersion {
  id?: string;
  scriptId: string;
  version: number;
  name: string;
  matchRules: string[];
  js: string;
  css: string;
  injectionTime: ScriptInjectionTime;
  environment: ScriptExecutionEnvironment;
  savedAt: string;
  createdAt?: number;
  origin?: ScriptVersionOrigin;
  metadata: UserScriptMetadata;
}

export interface UserScriptRecord {
  id: string;
  worldId: string;
  name: string;
  matchRules: string[];
  js: string;
  css: string;
  injectionTime: ScriptInjectionTime;
  environment: ScriptExecutionEnvironment;
  enabled: boolean;
  disabledReason?: string;
  consecutiveLoadErrors: number;
  source: ScriptSource;
  version: number;
  createdAt: string;
  updatedAt: string;
  metadata: UserScriptMetadata;
  errors: ScriptErrorRecord[];
  updateAvailable?: boolean;
  latestVersion?: string;
}

export interface ScriptApprovalRequest {
  requestId: string;
  taskId?: string;
  mode: 'save' | 'update' | 'import';
  scriptId?: string;
  name: string;
  matchRules: string[];
  grants: string[];
  connectHosts: string[];
  unsupportedGrants: string[];
  provides: SiteToolSlot[];
  js: string;
  css: string;
  previousJs?: string;
  previousCss?: string;
  sourceHost?: string;
  installUrl?: string;
  requireSizes?: Array<{ url: string; sizeBytes: number }>;
  warnings?: string[];
}

export const GM_METHODS = [
  'GM_addStyle',
  'GM_getValue',
  'GM_setValue',
  'GM_deleteValue',
  'GM_listValues',
  'GM_xmlhttpRequest',
  'GM_registerMenuCommand',
  'GM_unregisterMenuCommand',
  'GM_ai',
  'GM_ai_map',
  'GM_log'
] as const;

export type GmMethod = (typeof GM_METHODS)[number];

export const GM_AI_ERROR_CODES = ['off', 'no_model', 'limit', 'too_long', 'timeout', 'invalid_output', 'provider'] as const;
export type GMAiErrorCode = (typeof GM_AI_ERROR_CODES)[number];

export interface ScriptMenuCommand {
  commandId: string;
  scriptId: string;
  scriptName: string;
  tabId: number;
  docToken: string;
  title: string;
  registeredAt: number;
}

export interface ScriptUnsupportedItem {
  kind: 'grant' | 'include' | 'exclude' | 'run_at';
  value: string;
  message: string;
}

export interface ScriptUpdateDiff {
  oldVersion?: string;
  newVersion?: string;
  changedHost?: { oldHost: string; newHost: string };
  locallyChanged: boolean;
  addedConnects: string[];
  removedConnects: string[];
  addedMatches: string[];
  removedMatches: string[];
  addedGrants: string[];
  removedGrants: string[];
  addedLibraries: string[];
  removedLibraries: string[];
  turnedOn: boolean;
  changedEnvironment: boolean;
  changedLineCount: number;
}

export interface ScriptRequireFetched {
  url: string;
  sha256: string;
  sizeBytes: number;
  code: string;
}

export interface ScriptImportWarning {
  code: 'every_site' | 'connect_all' | 'gm_ai' | 'page_world' | 'host_changed' | 'unsupported_grant' | 'duplicate_name' | 'widened';
  message: string;
  danger: boolean;
}

export interface ScriptImportPreview {
  mode: 'create' | 'update';
  existingScriptId?: string;
  installUrl: string;
  finalUrl: string;
  sourceHost: string;
  upstreamHash: string;
  rawSource: string;
  candidate: Omit<UserScriptRecord, 'id' | 'worldId' | 'createdAt' | 'updatedAt' | 'errors'>;
  requires: ScriptRequireFetched[];
  unsupportedItems: ScriptUnsupportedItem[];
  warnings: ScriptImportWarning[];
  diff?: ScriptUpdateDiff;
  duplicateNameHost?: string;
}

export interface ScriptAvailableUpdate {
  scriptId: string;
  scriptName: string;
  checkUrl: string;
  downloadUrl: string;
  currentVersion?: string;
  newVersion?: string;
  upstreamHash: string;
  checkedAt: string;
  changedHost?: { oldHost: string; newHost: string };
}

export interface ScriptRepairTarget {
  scriptId: string;
  scriptName: string;
  preRepairVersion: number;
  preRepairEnabled: boolean;
}

export interface ScriptRepairContext {
  prompt: string;
  target: ScriptRepairTarget;
  contextText: string;
  sourceOmitted: boolean;
}

export interface ScriptVerificationResult {
  verified: boolean;
  appliedToCurrentPage: boolean;
  blocked: boolean;
  blockedReason?: string;
  blockedByRuntimeError?: boolean;
  runtimeError?: {
    kind: ScriptErrorKind;
    message: string;
    line?: number;
    stack?: string;
  };
  serviceFailure?: string;
  verificationNote?: string;
  pageFeedback?: PageFeedbackReport;
}

export interface ScriptApprovalDecision {
  approved: boolean;
  turnOn?: boolean;
}

export interface GmXhrRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  data?: string | null;
  timeout?: number;
  responseType?: '' | 'text' | 'json' | 'arraybuffer';
  anonymous?: boolean;
}

export interface GmXhrResponse {
  status: number;
  statusText: string;
  responseText: string;
  response: unknown;
  responseHeaders: string;
  finalUrl: string;
  readyState: 4;
  responseArrayBufferBase64?: string;
}

export interface GmAiLimits {
  callsPerScriptPerMinute: number;
  callsPerScriptPerDay: number;
  callsAllScriptsPerDay: number;
  tokensAllScriptsPerDay: number;
  concurrentCallsPerPage: number;
  maxPromptChars: number;
  maxItemChars: number;
  maxBatchItems: number;
  maxBatchChars: number;
  maxSchemaDepth: number;
  maxOutputTokensSingle: number;
  maxOutputTokensMap: number;
  timeoutMs: number;
  maxCacheEntriesPerScript: number;
  cacheTtlMs: number;
}

export interface GmAiUsageToday {
  dayKey: string;
  calls: number;
  cacheHits: number;
}
