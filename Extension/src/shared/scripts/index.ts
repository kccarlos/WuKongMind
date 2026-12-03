// Shared userscript engine barrel exports (pure shared layer — zero DOM/chrome side effects).

export type {
  GMAiErrorCode,
  GmAiLimits,
  GmAiUsageToday,
  GmMethod,
  GmXhrRequest,
  GmXhrResponse,
  ScriptApprovalDecision,
  ScriptApprovalRequest,
  ScriptAvailableUpdate,
  ScriptErrorKind,
  ScriptErrorRecord,
  ScriptExecutionEnvironment,
  ScriptHeaderLine,
  ScriptImportPreview,
  ScriptImportWarning,
  ScriptInjectionTime,
  ScriptMenuCommand,
  ScriptRepairContext,
  ScriptRepairTarget,
  ScriptRequireFetched,
  ScriptRequirePin,
  ScriptSource,
  ScriptUnsupportedItem,
  ScriptUpdateDiff,
  ScriptVerificationResult,
  ScriptVersionOrigin,
  UserScriptMetadata,
  UserScriptRecord,
  UserScriptVersion
} from '../types/scripts';
export { GM_AI_ERROR_CODES, GM_METHODS } from '../types/scripts';

export type { ConnectEvaluationResult, ConnectHostRisk, ParsedIPv6 } from './connect-policy';
export {
  connectHostRisk,
  evaluateConnectPolicy,
  formatIPv4Uint32,
  isLocalOrPrivateHost,
  isPrivateOrReservedIPv4,
  isPrivateOrReservedIPv6,
  isSameSiteHost,
  isSameSiteUrl,
  normalizeConnectHost,
  parseIPv4ToUint32,
  parseIPv6,
  scriptRegistrableDomain,
  validateConnectHop,
  validateConnectHostEntry,
  WELL_KNOWN_LOOPBACK_DNS_SUFFIXES
} from './connect-policy';

export type {
  BuildUserScriptBundleOptions,
  GmLifecycleEnvelope,
  GmLifecycleErrorPayload,
  GmLifecycleEventType,
  GmLifecycleLoadPayload,
  GmLifecycleMenuPayload,
  GmRpcEnvelope
} from './gm-protocol';
export {
  buildRegisteredScriptId,
  buildScriptWorldId,
  buildUserScriptBundle,
  canonicalizeJson,
  formatUngrantedError,
  formatUnsupportedGmError,
  GM_LIFECYCLE_MESSAGE_TYPE,
  GM_RPC_MESSAGE_TYPE,
  GM_STORE_MAX_BYTES,
  GM_VALUE_MAX_BYTES,
  GMAiError,
  hasAnyGmApiGrant,
  hasAnyValueReadGrant,
  isGMAiErrorCode,
  isGmLifecycleEnvelope,
  isGmRpcEnvelope,
  isMethodGranted,
  isWukongRegisteredScriptId,
  KNOWN_UNSUPPORTED_GM_GRANTS,
  measureSchemaDepth,
  REGISTERED_SCRIPT_ID_PREFIX,
  resolvesToPageWorld,
  SCRIPT_ERROR_STACK_MAX_CHARS,
  SCRIPT_WORLD_ID_PREFIX,
  stripCodeFences,
  SUPPORTED_GM_GRANTS,
  UNSUPPORTED_GM_FUNCTIONS,
  UNSUPPORTED_GM_OBJECT_METHODS,
  validateGMAiSchema
} from './gm-protocol';

export type {
  ChromeUserScriptMatchSpec,
  HostRule,
  MatchPatternErrorCode,
  ParsedMatchPattern,
  PortRule
} from './match-patterns';
export {
  collapseWildcardStars,
  excludeVetoesDomain,
  getManagerHostLabel,
  isBroadEverySiteRule,
  isValidMatchPattern,
  MatchPatternError,
  matchesDomainFilter,
  matchesUrlRules,
  matchParsedPatternAgainstDomain,
  matchParsedPatternAgainstUrl,
  matchRuleOrGlobAgainstUrl,
  matchWildcardGlob,
  parseMatchPattern,
  toChromeMatchPatterns,
  tryParseMatchPattern
} from './match-patterns';

export type {
  ParsedUserScript,
  ParseUserScriptOptions,
  SerializeUserScriptOptions,
  UserScriptParseErrorCode
} from './userscript-parser';
export {
  canonicalizeInstallUrl,
  collectUnsupportedItems,
  compareVersions,
  createEmptyMetadata,
  decodeHeaderValue,
  encodeHeaderValue,
  generateScriptSlug,
  isValidScriptId,
  normalizeRunAt,
  parseExternalUserScript,
  parseUserScript,
  replaceMetadataLines,
  serializeUserScript,
  singleLineHeaderFragment,
  stripUntrustedWukongLines,
  UserScriptParseError
} from './userscript-parser';
