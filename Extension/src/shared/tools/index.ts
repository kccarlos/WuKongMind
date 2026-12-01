// Barrel exports for shared agent tool definitions, safety wrappers, schema validation, and PageFeedback.

export {
  buildPageFeedbackNotes,
  comparePageSnapshots,
  decorateOutputWithPageFeedback,
  formatGroupedInteger,
  formatPageChanges,
  PAGE_FEEDBACK_RULES,
  PAGE_FEEDBACK_WARNING_PREFIX,
  prefixSummaryWithPageFeedback
} from './page-feedback';

export {
  FORBIDDEN_PROTO_KEYS,
  findPrototypePollutionKey,
  inspectSchemaCoverage,
  parseSafeToolArgumentsJson,
  SCHEMA_VALIDATOR_LIMITS,
  validateToolArguments
} from './schema-validator';
export type { SchemaCoverage, SchemaValidationIssue, SchemaValidationResult, ValidateSchemaOptions } from './schema-validator';

export {
  buildToolDefinition,
  CANONICAL_TOOL_ORDER,
  cloneToolDefinition,
  filterToolDefinitionsForModel,
  getBuiltInToolDefinition,
  getToolDefinitions,
  M3_CAPABILITY_TOOL_NAMES,
  M3_FORUM_TOOL_NAMES,
  M3_IN_PAGE_TOOL_NAMES,
  M3_OUTSIDE_PAGE_TOOL_NAMES,
  M3_TEXT_TOOL_NAMES,
  M3_TOOL_DEFINITIONS,
  M4_PAGE_TOOL_DEFINITIONS,
  M4_PAGE_TOOL_NAMES,
  M4_SCRIPT_TOOL_DEFINITIONS,
  M4_SCRIPT_TOOL_NAMES,
  sortJsonValue,
  sortToolDefinitionsDeterministically,
  stableSerializeToolValue
} from './tool-definitions';
export type { M3TextToolName, M4PageToolName, M4ScriptToolName, ToolDeclarationOptions } from './tool-definitions';

export {
  COOKIE_LONG_VALUE_LENGTH,
  containsKnownCookie,
  createToolNote,
  escapeUntrustedTags,
  formatToolResultWithNotes,
  isTrustedToolNote,
  REDACTED_API_KEY_MARKER,
  REDACTED_COOKIE_MARKER,
  redactCookieValues,
  redactSecrets,
  TOOL_NOTE_LABEL,
  TOOL_NOTES,
  UNNUMBERED_HITS_NOTE,
  UNTRUSTED_CLOSING_TAG,
  UNTRUSTED_OPENING_TAG_PREFIX,
  wrapUntrustedWebContent
} from './untrusted-content';
export type { KnownCookie, RedactSecretsOptions, WrapUntrustedOptions } from './untrusted-content';
