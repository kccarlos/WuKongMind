// Barrel exports for shared WukongMind domain contracts.

export type {
  AgentCheckpoint,
  AgentImage,
  AgentRunOrigin,
  AgentRunSummary,
  AgentTaskRecord,
  AgentTaskStepRecord,
  AgentTokenUsage,
  ConfirmationKind,
  ConfirmationRequest,
  ConversationRecord,
  PageContext,
  PageContextKind,
  PageFeedbackReport,
  PageStateSnapshot,
  SavedAnswerRecord,
  SourceCitation,
  StoredTaskRecord,
  TaskLifecycleStatus,
  TaskLimitsSnapshot,
  ToolCall,
  ToolDefinition,
  ToolNote,
  ToolParameterSchema,
  ToolParameterType,
  ToolResult
} from './agent';

export {
  CONFIG_LIMIT_RANGES,
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  LOCAL_STORAGE_KEYS,
  SESSION_STORAGE_KEYS,
  SUPPORTED_LOCALES,
  SYNC_STORAGE_KEYS
} from './config';
export type {
  ActiveVoiceSessionState,
  ExtensionConfig,
  ForumRequestPace,
  LocalConsentState,
  LocalFlagsState,
  LocalSecretsMap,
  LocalStorageKey,
  LocalePreference,
  ModelCatalogCacheEntry,
  PendingConfirmationState,
  ProviderSecrets,
  PublicConfigSnapshot,
  PublicProviderStatus,
  SessionStorageKey,
  SupportedLocale,
  SyncGeneralConfig,
  SyncRolesConfig,
  SyncSafetyConfig,
  SyncStorageKey,
  SyncVoiceConfig,
  ThemePreference
} from './config';

export type {
  BroadcastAction,
  BroadcastEvent,
  BuiltinSummarizeOptions,
  BuiltinSummarizeRequestEvent,
  BuiltinSummarizeResultPayload,
  InjectCssRequest,
  InjectCssResult,
  MessageAction,
  MessageRequest,
  MessageResponse,
  NetworkLogEntry,
  NetworkLogQuery,
  PageBridgeAction,
  PageBridgeRequest,
  PageBridgeResponse,
  ReadPageMode,
  ReadPageRequest,
  ReadPageResult,
  RequestEnvelope,
  ResponseEnvelope,
  SpaNavigationEvent,
  SpaNavigationSource,
  UserScriptRpcMessage,
  WaitForRequest,
  WaitForResult,
  WaitForState
} from './messages';

export { AIProviderError, PROVIDER_DEFAULTS, PROVIDER_IDS } from './providers';
export type {
  AIContentPart,
  AIMessage,
  AIProviderAdapter,
  AIProviderErrorCode,
  AIProviderErrorOptions,
  AIRequest,
  AIStreamEvent,
  AIWireExchange,
  BuiltInAIAvailability,
  BuiltInAIStatus,
  FavoriteModel,
  ModelInfo,
  ModelRole,
  ModelSelection,
  ProviderCredentials,
  ProviderId,
  ProviderMeta,
  ProviderMetadata
} from './providers';

export { AUDIT_EVENT_KINDS, REPORT_REASONS, TERMS_VERSION } from './safety';
export type {
  AuditEventKind,
  AuditLogEntry,
  ConsentRequest,
  OutputReportDraft,
  OutputReportFeature,
  OutputReportTarget,
  ProviderConsentRecord,
  ProviderConsentStatus,
  ProviderPolicyInfo,
  ReportReason,
  TermsAcceptance
} from './safety';

export { GM_AI_ERROR_CODES, GM_METHODS } from './scripts';
export type {
  GMAiErrorCode,
  GmMethod,
  ScriptApprovalRequest,
  ScriptErrorKind,
  ScriptErrorRecord,
  ScriptExecutionEnvironment,
  ScriptHeaderLine,
  ScriptInjectionTime,
  ScriptRequirePin,
  ScriptSource,
  ScriptVersionOrigin,
  UserScriptMetadata,
  UserScriptRecord,
  UserScriptVersion
} from './scripts';

export { SITE_IDS, SITE_TOOL_SLOTS } from './sites';
export type {
  ForumShape,
  ListHit,
  ListItem,
  ListShape,
  PageFactKeys,
  PageFacts,
  PageFeedLink,
  PostItem,
  ReadTopicArgs,
  RecognizedSite,
  SearchCommentsArgs,
  SearchForumArgs,
  SiteAdapter,
  SiteFailureCode,
  SiteId,
  SiteLogEntry,
  SiteLogEventKind,
  SiteSlotCheck,
  SiteSlotFailure,
  SiteSlotState,
  SiteSlotStatus,
  SiteToolSlot,
  SiteToolState,
  SiteVerificationStepResult,
  ThreadPost,
  ThreadShape,
  WatchedTopic
} from './sites';

export type {
  LiveFunctionCall,
  LiveResumption,
  LiveServerMessage,
  LiveTranscription,
  LiveUsage,
  TtsEngine,
  VoiceAnswerLength,
  VoiceEyesFree,
  VoiceProviderId,
  VoiceScheduling,
  VoiceSessionState,
  VoiceSettings,
  VoiceToolBehavior,
  VoiceToolDefinition
} from './voice';
