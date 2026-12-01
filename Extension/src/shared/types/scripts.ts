// Userscript records, metadata, version history, approval sheets, and GM_* RPC contracts.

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
  scriptId: string;
  version: number;
  name: string;
  matchRules: string[];
  js: string;
  css: string;
  injectionTime: ScriptInjectionTime;
  environment: ScriptExecutionEnvironment;
  savedAt: string;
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
