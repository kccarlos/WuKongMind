// Pluggable ToolRegistry supporting text tool groups (M3b/M4), voice tool dispatch (M5),
// LearnedSlotDelegate (M4 SiteLearningService), and TtsDelegate (M5 tts-service).
// Layer: background (zero DOM globals, zero .then() chains).

import type { ConsentPromptHandler } from '@/services/ai/consent-gate';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import type { SiteRegistry } from '@/services/sites/site-registry';
import type { ConfigStore } from '@/services/storage/config-store';
import type { WukongDatabase } from '@/services/storage/db';
import type { WorkspaceStore } from '@/services/storage/workspace-store';
import { redactEmbeddedUrls } from '@/shared/safety/audit';
import {
  buildPageFeedbackNotes,
  comparePageSnapshots,
  decorateOutputWithPageFeedback,
  formatGroupedInteger,
  prefixSummaryWithPageFeedback
} from '@/shared/tools/page-feedback';
import {
  blockedSiteOf,
  callLeavesPageSite,
  grantIsPlaintext,
  grantSiteOfCall,
  type TaskGrantKind,
  taskGrantKeyKind,
  classifyToolAction,
  codeMaySendOffPage,
  EVERY_SITE,
  sameSiteAndPort,
  siteBlockedReason,
  siteRuleKey,
  siteTargetsOfToolCall,
  strictestSiteRule,
  type ToolActionClass,
  yourStepOf
} from '@/shared/tools/action-class';
import { validateToolArguments } from '@/shared/tools/schema-validator';
import {
  CANONICAL_TOOL_ORDER,
  filterToolDefinitionsForModel,
  sortJsonValue,
  sortToolDefinitionsDeterministically
} from '@/shared/tools/tool-definitions';
import type { KnownCookie } from '@/shared/tools/untrusted-content';
import {
  formatToolResultWithNotes,
  formatTrustedToolResult,
  isTrustedToolNote,
  redactCookieValues,
  redactSecrets,
  stripInvisibleChars,
  TOOL_NOTES
} from '@/shared/tools/untrusted-content';
import type {
  AgentImage,
  AgentRunOrigin,
  AuditLogEntry,
  BroadcastEvent,
  ConfirmationKind,
  ExtensionConfig,
  ForumShape,
  PageContext,
  PageFeedbackReport,
  PageStateSnapshot,
  ProviderId,
  ReadTopicArgs,
  SiteRule,
  SearchForumArgs,
  SiteToolSlot,
  TaskLimitsSnapshot,
  ToolCall,
  ToolDefinition,
  ToolNote,
  ToolResult,
  VoiceScheduling,
  VoiceTurn,
  VoiceToolDefinition
} from '@/shared/types';
import { actionTitle } from '@/shared/tools/action-label';
import { cleanLabelText } from '@/shared/tools/clean-label-text';
import type { ConfirmationAction, YourStepKind } from '@/shared/types/agent';

export const AUTO_SAVE_PREVIEW_LENGTH = 2_000;
export const SAVE_TO_PREVIEW_LENGTH = 500;
export const RESULTS_FOLDER = 'results';
export const VOICE_RESULT_MAX_CHARS = 8_000;
export const TOOL_DECLINED_MESSAGE = 'The user declined this action.';

/** What the model sees after the user did a Your step themselves and pressed Continue. */
export const YOUR_STEP_DONE_MESSAGE =
  'The user pressed Continue after being asked to do this step on the page themselves; your tool call was not run. Do not repeat it or type into that field. Read the page again to see whether the step is done.';

/** The hand-over tool: only a model call by this name opens a hand-over card (pages register no handlers). */
// The argument that may hold the user's private input, by tool (type's text): history keeps only its length, as
// `[withheld: N chars]`, and that placeholder is never typed or chosen.
export const PRIVATE_ARGUMENTS: Readonly<Record<string, string>> = { type: 'text', select_option: 'option' };
export const WITHHELD_VALUE = /^\[withheld(?:: \d+ chars)?\]$/;
// Anywhere in a value: a placeholder reused with edits around it is refused too.
const WITHHELD_PLACEHOLDER = /\[withheld(?:: \d+ chars)?\]/;
export const WITHHELD_PLACEHOLDER_MESSAGE =
  'Error: That is a placeholder from the history: the earlier text is not available to you. Ask the user for it, or read it from the page.';
export const ASK_USER_STEP_TOOL = 'ask_user_step';
/** What the model sees after the user did a step it handed over with `ask_user_step` and pressed Continue. */
export const ASK_USER_STEP_DONE_MESSAGE =
  'The user pressed Continue on the step you handed over. Read the page again to see whether it is done before you go on.';
export const HAND_OVER_INSTRUCTION_MAX_CHARS = 160;
export const MAX_HAND_OVERS_PER_RUN = 3;
export const HAND_OVER_LIMIT_MESSAGE = `You have already handed ${MAX_HAND_OVERS_PER_RUN} steps to the user in this run. Do not hand over another: finish what you can and tell the user what is left.`;

/**
 * The model-written instruction as the card shows it: one plain line, no markup, links or invisible characters, at most
 * HAND_OVER_INSTRUCTION_MAX_CHARS characters. The card renders it as text only.
 */
export function handOverInstruction(raw: string): string {
  const text = stripInvisibleChars(raw.normalize('NFKC'))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|javascript:|data:)\S*/gi, ' ')
    // No other place to go or write to: emails, bare domains and phone-like digit runs (7 or more digits).
    .replace(/\S+@\S+/g, ' ')
    .replace(/\s*\[\.\]\s*|\s+\.\s+(?=\p{L})|。/gu, '.')
    .replace(/[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}\b\S*/gu, ' ')
    .replace(/\+?\d(?:[\s().-]*\d){6,}/g, ' ')
    .replace(/[<>]|\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length <= HAND_OVER_INSTRUCTION_MAX_CHARS ? text : `${text.slice(0, HAND_OVER_INSTRUCTION_MAX_CHARS - 1).trimEnd()}…`;
}

const YOUR_STEP_WHAT: Record<YourStepKind, string> = {
  password: 'enter your password',
  code: 'enter the code',
  payment: 'complete the payment',
  permission: 'grant the permission',
  prompt: "answer the page's prompt",
  private: 'fill in the private field',
  handover: 'do this step'
};

export type ToolGroupId =
  | 'in_page'
  | 'outside_page'
  | 'workspace'
  | 'forum'
  | 'capabilities'
  | 'scripts'
  | 'page_tools'
  | 'voice_only'
  | (string & {});

export type ToolSurface = 'text' | 'voice' | 'both';

export interface ToolVisibilityContext {
  readonly supportsImageInput: boolean;
  readonly agentPageToolsEnabled: boolean;
  readonly browserScriptsEnabled: boolean;
  readonly workspaceEnabled?: boolean;
  readonly truncationLimit?: number;
  readonly surface: 'text' | 'voice';
}

export interface ToolConfirmationInput {
  readonly kind: ConfirmationKind;
  readonly toolName: string;
  readonly title: string;
  readonly detail: string;
  readonly pageUrl?: string;
  readonly targetUrl?: string;
  readonly argumentsPreview?: string;
  readonly action?: ConfirmationAction;
  /** Set by the registry on write cards it may grant: the card offers "Allow for this task on <site>", which calls grant. */
  readonly taskGrant?: { readonly site: string; readonly kind: TaskGrantKind; readonly grant: () => void };
}

export interface ToolExecutionBudget {
  topicReadsUsed: number;
  readonly maxTopicReads: number;
  /** ask_user_step cards shown in this run (at most MAX_HAND_OVERS_PER_RUN). */
  handOversUsed?: number;
  /** "Allow for this task" grants (`taskGrantKey`), in memory for this run only: never stored, gone when the run ends. */
  taskGrants?: Set<string>;
}

export interface ToolExecutionContext {
  readonly taskId: string;
  readonly conversationId?: string;
  readonly stepNumber: number;
  readonly tabId?: number;
  readonly origin: AgentRunOrigin;
  readonly pageContext: PageContext;
  readonly config: ExtensionConfig;
  readonly limits: TaskLimitsSnapshot;
  readonly signal: AbortSignal;
  readonly budget: ToolExecutionBudget;
  readonly supportsImageInput?: boolean;

  readonly db: WukongDatabase;
  readonly configStore: ConfigStore;
  readonly workspace: WorkspaceStore;
  readonly providers: ProviderRegistry;
  readonly sites: SiteRegistry;

  readonly learnedSlots?: LearnedSlotDelegate;
  readonly tts?: TtsDelegate;

  askConfirmation(input: ToolConfirmationInput): Promise<boolean>;
  authorizeProvider(providerId: ProviderId, baseUrl?: string, reason?: string): Promise<void>;
  readonly onConsentRequired?: ConsentPromptHandler;
  recordAudit(entry: AuditLogEntry): Promise<void>;
  broadcast(event: BroadcastEvent): Promise<void>;
  collectKnownSecrets(): readonly string[];
  collectKnownCookies(hosts: readonly string[]): Promise<readonly KnownCookie[]>;
  registerKnownCookies?(cookies: readonly KnownCookie[]): void;
  capturePageSnapshot?(): Promise<PageStateSnapshot | null>;
  captureScreenshot?(): Promise<AgentImage | null>;
  /**
   * True when this task has already read content from another site or another tab than `target`. Tools that can
   * carry data out of a page (run_js) ask first in that case, in both modes.
   */
  hasReadContentBeyond?(target: { readonly tabId?: number; readonly url: string }): boolean;
  /** True for a URL offered to the agent as is (a page it read, its tab list, the user's prompt); see callLeavesPageSite. */
  isOfferedUrl?(url: string): boolean;
  /** True for a token (a topic id) that appeared in the prompt or in a page or forum result the agent read. */
  isOfferedText?(text: string): boolean;
  /** Called once a call that may change something is allowed and about to run, with what it does ('Click “Save”'). */
  onActionStarted?(action: string): void;
  /**
   * Set by `ToolRegistry.dispatch`. A handler with `ownsWriteConfirmation` calls it right before it acts, past its card
   * and its own refusals: only the handler knows whether it asks, and a stop after this call may have come too late.
   */
  noteStarted?(): Promise<void>;
  /**
   * Set by `ToolRegistry.dispatch` from `decideToolAction`, for handlers with `ownsWriteConfirmation`. Anything but
   * 'go' means ask first, so a handler reached without the registry fails closed.
   */
  readonly writeDecision?: ToolWriteDecision;
  /** Set when the call goes ahead only on a run's "Allow for this task" grant: the call must stay on this site. */
  readonly grantedSite?: string;
  /** With `grantedSite`: false when the grant was made over https, so the call must not go on over plain http. */
  readonly grantedPlaintext?: boolean;
  /** Set by `ToolRegistry.dispatch` from `describeTarget`: the element the permission check judged. */
  readonly actionTarget?: string;
}

export type ToolWriteDecision = 'go' | 'ask';
export type ToolDecision = ToolWriteDecision | 'block' | 'yourStep';

/** The site rule that applies to a call, and whether the call stays on the page's own site with nothing read beyond it. */
export interface ToolSiteContext {
  readonly rule?: SiteRule;
  readonly staysOnPage: boolean;
  /** From `callLeavesPageSite`: the call could send data to another site, so it asks in both modes. Unset counts as staying. */
  readonly leavesPageSite?: boolean;
  /** From `grantSiteOfCall`: the one site a task grant for this call is keyed by; '' or unset means none applies. */
  readonly grantSite?: string;
  /** From `grantIsPlaintext`: the call may travel over plain http, so only a grant made over http covers it. */
  readonly grantPlaintext?: boolean;
}

/** The run's "Allow for this task" grants, as `decideToolAction` looks them up. */
export interface TaskGrants {
  readonly runId: string;
  readonly keys: ReadonlySet<string>;
}

/**
 * A grant's key: one run, one action class, one kind (page actions, requests, or one other tool), one site, and whether
 * it was made on a call that may travel over plain http (`grantIsPlaintext`).
 */
export function taskGrantKey(runId: string, toolName: string, actionClass: ToolActionClass, site: string, plaintext = false): string {
  const kind = taskGrantKeyKind(toolName);
  return JSON.stringify([runId, actionClass, kind === 'other' ? `tool:${toolName}` : kind, site, plaintext ? 'http' : 'https']);
}

// One way, as TaskContentSources judges owners: a grant made over http covers the same site over https too, while one
// made over https never covers a call that may travel over plain http.
function grantCovers(
  grants: TaskGrants,
  toolName: string,
  actionClass: ToolActionClass,
  site: ToolSiteContext & { readonly grantSite: string }
): boolean {
  const key = (plaintext: boolean) => taskGrantKey(grants.runId, toolName, actionClass, site.grantSite, plaintext);
  return grants.keys.has(key(true)) || (site.grantPlaintext !== true && grants.keys.has(key(false)));
}

/**
 * The one decision point for whether a tool call goes ahead, asks first or is refused. Reads only the task's settings
 * snapshot and the sites the call touches, never page text. Block refuses reads too. Allow skips the card only when
 * every site the call touches is Allowed, it stays on the page's site and the task has read nothing from another site
 * or tab, so data never goes to a different site unasked. Your step is handed over in both modes, whatever the rule.
 * Auto acts on its own only while the call stays on the page's site: a call that could send data to another site
 * (`leavesPageSite`) asks in both modes, a navigation the agent built itself included.
 * A run's "Allow for this task" grant turns 'ask' into 'go' only for the same run, action class and `grantSite`, never
 * under a site Ask rule and never for script saves (`grantSite` is '' for them).
 */
export function decideToolAction(
  toolName: string,
  actionClass: ToolActionClass,
  limits: Pick<TaskLimitsSnapshot, 'agentMode' | 'agentSaveScriptsWithoutAsking'>,
  site: ToolSiteContext = { staysOnPage: false },
  grants?: TaskGrants
): ToolDecision {
  const decision = decideWithoutGrant(toolName, actionClass, limits, site);
  return decision === 'ask'
    && !toolName.startsWith('script_')
    && isTaskGrantable(site)
    && grants !== undefined
    && grantCovers(grants, toolName, actionClass, site)
    ? 'go'
    : decision;
}

/** True when a card for this call may offer, and a grant may cover, "Allow for this task" on `site.grantSite`. */
function isTaskGrantable(site: ToolSiteContext): site is ToolSiteContext & { readonly grantSite: string } {
  return Boolean(site.grantSite) && site.rule !== 'ask' && site.rule !== 'block';
}

function decideWithoutGrant(
  toolName: string,
  actionClass: ToolActionClass,
  limits: Pick<TaskLimitsSnapshot, 'agentMode' | 'agentSaveScriptsWithoutAsking'>,
  site: ToolSiteContext
): ToolDecision {
  if (site.rule === 'block') {
    return 'block';
  }
  if (actionClass === 'yourStep') {
    return 'yourStep';
  }
  if (actionClass === 'read') {
    return site.leavesPageSite ? 'ask' : 'go';
  }
  if (site.rule === 'ask') {
    return 'ask';
  }
  if (site.rule === 'allow' && site.staysOnPage) {
    return 'go';
  }
  if (toolName === 'script_save' || toolName === 'script_update') {
    return limits.agentSaveScriptsWithoutAsking ? 'go' : 'ask';
  }
  return limits.agentMode === 'auto' && !site.leavesPageSite ? 'go' : 'ask';
}

/** The plain-language refusal the model sees for a call that touches a blocked site. */
export function siteBlockedMessage(site: string): string {
  return `Error: ${siteBlockedReason(site)}`;
}

// A loading tab counts as the page it is going to as well as the one it shows.
export async function chromeTabUrls(tabId: number): Promise<string[]> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return [tab.url ?? '', tab.pendingUrl ?? ''].filter(Boolean);
  } catch {
    return [];
  }
}

export interface ToolHandlerOutput {
  readonly content: string;
  readonly summary: string;
  readonly isError?: boolean;
  readonly images?: AgentImage[];
  readonly notes?: readonly ToolNote[];
  readonly savedPath?: string;
  readonly isRanged?: boolean;
  readonly pageFeedback?: PageFeedbackReport;
  readonly shape?: ForumShape;
  readonly openedTabId?: number;
  readonly touchedUrls?: readonly string[];
  readonly skipUntrustedWrap?: boolean;
  readonly cookiesScrubbed?: boolean;
  /** The user declined the handler's own card: the model gets TOOL_DECLINED_MESSAGE as a trusted note. */
  readonly declined?: true;
}

export interface ToolHandler {
  readonly name: string;
  readonly group: ToolGroupId;
  readonly surface: ToolSurface;
  readonly definition: ToolDefinition;
  readonly voiceDefinition?: VoiceToolDefinition;
  isVisible?(ctx: ToolVisibilityContext): boolean;
  readonly maxArgumentBytes?: number;
  readonly capturesPageFeedback?: boolean;
  /**
   * The handler shows its own, more specific confirmation card when `ctx.writeDecision` is not 'go'. It must call
   * `ctx.noteStarted` right before it acts.
   */
  readonly ownsWriteConfirmation?: boolean;
  /** The page element the call acts on, as text for the permission check (click: its label, type and form action). */
  describeTarget?(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<string>;
  /** The element's role and short name for the Ask card, apart from `describeTarget` (the safety classifier's input). */
  describeLabel?(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext
  ): Promise<{ role?: string; name?: string; alias?: string; unseen?: boolean; secret?: boolean } | undefined>;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolHandlerOutput>;
  executeVoice?(args: Record<string, unknown>, ctx: VoiceToolExecutionContext): Promise<VoiceToolOutput>;
}

export interface ToolGroupRegistration {
  readonly id: ToolGroupId;
  readonly handlers: readonly ToolHandler[];
}

export interface LearnedSlotCallResult {
  readonly handled: boolean;
  readonly shape?: ForumShape;
  readonly content?: string;
  readonly summary?: string;
  readonly isError?: boolean;
  readonly notes?: readonly ToolNote[];
  readonly touchedUrls?: readonly string[];
}

export interface LearnedSlotDelegate {
  hasVerifiedSlot(host: string, slot: SiteToolSlot): Promise<boolean>;
  invokeSlot(
    slot: SiteToolSlot,
    args: ReadTopicArgs | SearchForumArgs | Record<string, unknown>,
    ctx: ToolExecutionContext
  ): Promise<LearnedSlotCallResult>;
  onToolExecuted?(call: ToolCall, result: ToolResult, ctx: ToolExecutionContext): Promise<readonly ToolNote[] | undefined> | Promise<void>;
}

export interface TtsSpeakRequest {
  readonly taskId: string;
  readonly title: string;
  readonly text: string;
  readonly sourceUrl?: string;
  readonly signal?: AbortSignal;
  readonly authorizeProvider?: (providerId: ProviderId, baseUrl?: string, reason?: string) => Promise<void>;
}

export interface TtsSpeakResult {
  readonly playbackId: string;
  readonly estimatedMinutes: number;
  readonly engine: 'google' | 'ondevice';
  readonly voice: string;
}

export interface TtsDelegate {
  speak(request: TtsSpeakRequest): Promise<TtsSpeakResult>;
  stop(playbackId?: string): Promise<void>;
}

export interface VoiceToolExecutionContext {
  readonly sessionId: string;
  readonly callId?: string;
  readonly tabId?: number;
  readonly pageContext: PageContext;
  readonly signal: AbortSignal;
  readonly taskService: { enqueueFromVoice(prompt: string, tabId?: number): Promise<{ taskId: string }> };
  readonly registry: ToolRegistry;
  /** The user's site rules; Block refuses voice tools on those sites. */
  readonly siteRules?: Readonly<Record<string, SiteRule>>;
  /** What the user said in this turn, as transcribed; missing when no transcript came. */
  readonly heardWords?: string;
  /** What was said before this turn, oldest first: a bare "yes" means nothing without the question it answers. */
  readonly earlierTurns?: readonly VoiceTurn[];
}

export interface VoiceToolOutput {
  readonly spokenResult: string;
  readonly scheduling?: VoiceScheduling;
  readonly isError?: boolean;
  readonly shape?: ForumShape;
}

export interface DispatchedToolResult {
  readonly result: ToolResult;
  readonly rawScrubbedOutput: string;
  readonly totalCharacterCount: number;
  readonly cookiesScrubbed: boolean;
  readonly scrubbedCookies?: readonly KnownCookie[];
}

export interface ToolRegistryOptions {
  canonicalOrder?: readonly string[];
  now?: () => number;
  /** Live URL and pending URL of a tab, for site rules (defaults to chrome.tabs.get). */
  tabUrls?: (tabId: number) => Promise<readonly string[]>;
}

function sanitizePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned : 'unknown';
}

/** Builds deterministic workspace path for auto-saved tool outputs: `results/<safeTaskId>/<step>-<safeTool>.txt`. */
export function buildResultFilePath(taskId: string, stepNumber: number | null | undefined, toolName: string): string {
  const safeTask = sanitizePathSegment(taskId);
  const safeTool = sanitizePathSegment(toolName);
  const stepPart =
    typeof stepNumber === 'number' && Number.isFinite(stepNumber) && stepNumber >= 0
      ? String(Math.trunc(stepNumber)).padStart(2, '0')
      : crypto.randomUUID().slice(0, 8);
  return `${RESULTS_FOLDER}/${safeTask}/${stepPart}-${safeTool}.txt`;
}

/** Formats standard WukongMind workspace saved-output notice with optional preview. */
export function formatSavedOutputNotice(path: string, fullText: string, previewLength: number = AUTO_SAVE_PREVIEW_LENGTH): string {
  const header = `Saved to ${path} (${formatGroupedInteger(fullText.length)} characters).`;
  if (previewLength <= 0 || fullText.length === 0) {
    return header;
  }
  const preview = fullText.slice(0, previewLength);
  return `${header}\nPreview (first ${formatGroupedInteger(preview.length)} characters):\n${preview}`;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') {
      return true;
    }
    const code = (error as { code?: unknown }).code;
    if (code === 'ABORTED') {
      return true;
    }
  }
  return false;
}

function stripAdditionalProperties(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(stripAdditionalProperties);
  }
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'additionalProperties') {
        continue;
      }
      out[key] = stripAdditionalProperties(val);
    }
    return out;
  }
  return node;
}

function toVoiceToolDefinition(handler: ToolHandler): VoiceToolDefinition {
  if (handler.voiceDefinition) {
    const cleanedParams = handler.voiceDefinition.parameters
      ? (stripAdditionalProperties(sortJsonValue(handler.voiceDefinition.parameters)) as Record<string, unknown>)
      : undefined;
    const hasProps =
      cleanedParams
      && typeof cleanedParams.properties === 'object'
      && cleanedParams.properties !== null
      && Object.keys(cleanedParams.properties as Record<string, unknown>).length > 0;
    return {
      name: handler.voiceDefinition.name,
      description: handler.voiceDefinition.description,
      behavior: handler.voiceDefinition.behavior,
      ...(hasProps ? { parameters: cleanedParams } : {})
    };
  }

  const cleanedSchema = stripAdditionalProperties(sortJsonValue(handler.definition.inputSchema)) as Record<string, unknown>;
  const hasProps =
    typeof cleanedSchema.properties === 'object'
    && cleanedSchema.properties !== null
    && Object.keys(cleanedSchema.properties as Record<string, unknown>).length > 0;

  return {
    name: handler.name,
    description: handler.definition.description,
    behavior: 'BLOCKING',
    ...(hasProps ? { parameters: cleanedSchema } : {})
  };
}

function extractHostsFromUrls(urls: readonly string[]): string[] {
  const hosts = new Set<string>();
  for (const raw of urls) {
    try {
      const parsed = new URL(raw);
      if (parsed.hostname) {
        hosts.add(parsed.hostname.toLowerCase());
      }
    } catch {
      // Ignore invalid URLs.
    }
  }
  return [...hosts];
}

export class ToolRegistry {
  private readonly handlers = new Map<string, ToolHandler>();
  private readonly canonicalOrder: readonly string[];
  private readonly now: () => number;
  private readonly tabUrls: (tabId: number) => Promise<readonly string[]>;
  private learnedSlots?: LearnedSlotDelegate;
  private tts?: TtsDelegate;

  constructor(options: ToolRegistryOptions = {}) {
    this.canonicalOrder = options.canonicalOrder ?? CANONICAL_TOOL_ORDER;
    this.now = options.now ?? (() => Date.now());
    this.tabUrls = options.tabUrls ?? chromeTabUrls;
  }

  /**
   * The site rule for a call: the page (as the task knows it and as the tab is now, pending URL included), URL
   * arguments, script targets and a named tab. Allow's "stays on the page" needs the same scheme, port and site.
   * shortcut: rules are snapshotted at task start, and blob:, data: and file: pages get no site key (no rule applies);
   * re-read the rules per call and key those pages by their creator when users ask for it.
   */
  // The plain-words action of an Ask card for the in-page element tools; undefined for any other tool.
  private async confirmationActionOf(
    name: string,
    args: Record<string, unknown>,
    handler: ToolHandler,
    ctx: ToolExecutionContext,
    secrets: readonly string[]
  ): Promise<ConfirmationAction | undefined> {
    const verb = (['click', 'type', 'select_option', 'press_key'] as const).find(known => known === name);
    if (!verb || !handler.describeLabel) {
      return undefined;
    }
    // Redaction first, then the same cleaning as the page's own names: the model's text is just as untrusted.
    const clean = (raw: unknown, limit: number): string | undefined =>
      cleanLabelText(typeof raw === 'string' ? redactSecrets(raw, secrets, { scrubPatterns: true }) : '', limit);
    const label = await handler.describeLabel(args, ctx);
    const modifiers = Array.isArray(args.modifiers) ? args.modifiers.filter(m => typeof m === 'string') : [];
    const raw = verb === 'type' ? args.text : verb === 'select_option' ? args.option : [...modifiers, args.key].join('+');
    // Text typed into a password or code field is never shown on the card.
    const value = label?.secret && verb === 'type' && typeof raw === 'string' && raw ? '••••' : clean(raw, 60);
    const role = clean(label?.role, 20);
    const labelName = clean(label?.name, 60);
    const alias = clean(label?.alias, 60);
    return {
      verb,
      ...(role ? { role } : {}),
      ...(labelName ? { name: labelName } : {}),
      ...(alias ? { alias } : {}),
      ...(label?.unseen && labelName ? { unseen: true } : {}),
      ...(value ? { value } : {})
    };
  }

  private async siteContextFor(
    call: ToolCall,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    readBeyond: boolean
  ): Promise<ToolSiteContext & { readonly blockedSite?: string; readonly targets: readonly string[] }> {
    const rules = ctx.limits.siteRules ?? {};
    const pageUrls = [ctx.pageContext.url, ...(ctx.tabId === undefined ? [] : await this.tabUrls(ctx.tabId))];
    const targets = siteTargetsOfToolCall(call.name, args, pageUrls);
    const namedTab = call.name === 'tabs' && typeof args.tab_id === 'string' ? Number(args.tab_id) : Number.NaN;
    if (Number.isSafeInteger(namedTab)) {
      targets.push(...(await this.tabUrls(namedTab)));
    }
    if (Object.keys(rules).length === 0) {
      return { staysOnPage: false, targets };
    }
    const sites = targets.includes(EVERY_SITE)
      ? [...Object.keys(rules), EVERY_SITE]
      : [...new Set(targets.map(siteRuleKey).filter(Boolean))];
    const pageUrl = ctx.pageContext.url;
    const staysOnPage =
      !readBeyond
      && Boolean(siteRuleKey(pageUrl))
      && targets.length > 0
      && targets.every(target => sameSiteAndPort(target, pageUrl))
      && !(call.name === 'run_js' && codeMaySendOffPage(args.code));
    return {
      rule: strictestSiteRule(sites, rules),
      staysOnPage,
      blockedSite: sites.find(site => Object.hasOwn(rules, site) && rules[site] === 'block'),
      targets
    };
  }

  register(handler: ToolHandler): void {
    this.handlers.set(handler.name, handler);
  }

  registerGroup(group: ToolGroupRegistration): void {
    for (const handler of group.handlers) {
      this.handlers.set(handler.name, handler);
    }
  }

  unregister(name: string): boolean {
    return this.handlers.delete(name);
  }

  unregisterGroup(groupId: ToolGroupId): number {
    let removed = 0;
    for (const [name, handler] of this.handlers.entries()) {
      if (handler.group === groupId) {
        this.handlers.delete(name);
        removed += 1;
      }
    }
    return removed;
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  get(name: string): ToolHandler | undefined {
    return this.handlers.get(name);
  }

  listHandlers(surface?: 'text' | 'voice'): readonly ToolHandler[] {
    const all = [...this.handlers.values()];
    if (!surface) {
      return all;
    }
    return all.filter(h => h.surface === 'both' || h.surface === surface);
  }

  setLearnedSlotDelegate(delegate: LearnedSlotDelegate | undefined): void {
    this.learnedSlots = delegate;
  }

  getLearnedSlotDelegate(): LearnedSlotDelegate | undefined {
    return this.learnedSlots;
  }

  setTtsDelegate(delegate: TtsDelegate | undefined): void {
    this.tts = delegate;
  }

  getTtsDelegate(): TtsDelegate | undefined {
    return this.tts;
  }

  getTextDeclarations(ctx: Omit<ToolVisibilityContext, 'surface'>): ToolDefinition[] {
    const fullCtx: ToolVisibilityContext = { ...ctx, surface: 'text' };
    const visibleDefinitions: ToolDefinition[] = [];

    for (const handler of this.handlers.values()) {
      if (handler.surface !== 'text' && handler.surface !== 'both') {
        continue;
      }
      if (!fullCtx.supportsImageInput && handler.name === 'screenshot') {
        continue;
      }
      if (!fullCtx.agentPageToolsEnabled && handler.group === 'page_tools') {
        continue;
      }
      if (handler.isVisible && !handler.isVisible(fullCtx)) {
        continue;
      }
      visibleDefinitions.push(handler.definition);
    }

    const filtered = filterToolDefinitionsForModel(visibleDefinitions, {
      supportsImageInput: fullCtx.supportsImageInput,
      workspaceEnabled: fullCtx.workspaceEnabled ?? true,
      truncationLimit: fullCtx.truncationLimit
    });

    return sortToolDefinitionsDeterministically(filtered, this.canonicalOrder);
  }

  getVoiceDeclarations(ctx: Omit<ToolVisibilityContext, 'surface'>): VoiceToolDefinition[] {
    const fullCtx: ToolVisibilityContext = { ...ctx, surface: 'voice' };
    const handlers: ToolHandler[] = [];

    for (const handler of this.handlers.values()) {
      if (handler.surface !== 'voice' && handler.surface !== 'both') {
        continue;
      }
      if (!fullCtx.supportsImageInput && handler.name === 'screenshot') {
        continue;
      }
      if (!fullCtx.agentPageToolsEnabled && handler.group === 'page_tools') {
        continue;
      }
      if (handler.isVisible && !handler.isVisible(fullCtx)) {
        continue;
      }
      handlers.push(handler);
    }

    handlers.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return handlers.map(toVoiceToolDefinition);
  }

  async dispatch(call: ToolCall, baseCtx: ToolExecutionContext): Promise<DispatchedToolResult> {
    const startMs = this.now();
    const secrets = baseCtx.collectKnownSecrets();

    const ctx: ToolExecutionContext = {
      ...baseCtx,
      learnedSlots: baseCtx.learnedSlots ?? this.learnedSlots,
      tts: baseCtx.tts ?? this.tts
    };

    const errorResult = (errorText: string, summary: string, isError = true): DispatchedToolResult => ({
      result: {
        toolCallId: call.id,
        toolName: call.name,
        content: formatToolResultWithNotes(call.name, errorText, [], { secrets, scrubPatterns: true }),
        summary,
        isError,
        durationMs: Math.max(0, this.now() - startMs)
      },
      rawScrubbedOutput: errorText,
      totalCharacterCount: errorText.length,
      cookiesScrubbed: true
    });
    // WukongMind's own words (Your step, hand-over, decline) reach the model as a trusted note, never wrapped as page text.
    const trustedResult = (text: string, summary: string, isError: boolean): DispatchedToolResult => {
      const dispatched = errorResult(text, summary, isError);
      dispatched.result.content = formatTrustedToolResult(text);
      return dispatched;
    };

    const handler = this.handlers.get(call.name);
    if (!handler) {
      return errorResult(`Error: Unknown tool '${call.name}'.`, `Unknown tool '${call.name}'`);
    }

    // Normalize LLM-friendly integer IDs (topic_id, tab_id) and array match rules (thread_match, list_match)
    // while strictly rejecting negative numbers, floats, booleans, empty arrays, and non-string items.
    let rawArgsForValidation: unknown = call.arguments;
    if (typeof call.arguments === 'object' && call.arguments !== null && !Array.isArray(call.arguments)) {
      const src = call.arguments as Record<string, unknown>;
      let cloned: Record<string, unknown> | null = null;
      const ensureClone = (): Record<string, unknown> => {
        if (!cloned) {
          cloned = { ...src };
        }
        return cloned;
      };
      for (const idKey of ['topic_id', 'tab_id'] as const) {
        if (Object.hasOwn(src, idKey)) {
          const val = src[idKey];
          if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) {
            ensureClone()[idKey] = String(val);
          }
        }
      }
      if (call.name === 'script_save' || call.name === 'script_update') {
        for (const matchKey of ['thread_match', 'list_match'] as const) {
          if (Object.hasOwn(src, matchKey) && Array.isArray(src[matchKey])) {
            const arr = src[matchKey] as unknown[];
            if (arr.length > 0 && arr.every(item => typeof item === 'string' && item.trim().length > 0)) {
              ensureClone()[matchKey] = arr.map(item => (item as string).trim()).join('\n');
            }
          }
        }
      }
      if (cloned) {
        rawArgsForValidation = cloned;
      }
    }

    // Strict runtime JSON Schema validation before handler execution.
    const validation = validateToolArguments(rawArgsForValidation, handler.definition.inputSchema, {
      maxPayloadBytes: handler.maxArgumentBytes,
      rootPath: call.name
    });
    if (!validation.valid) {
      const errorText = redactSecrets(`Error: Invalid arguments for '${call.name}': ${validation.error}`, secrets, {
        scrubPatterns: true
      });
      return errorResult(errorText, `Invalid arguments for ${call.name}`);
    }
    const privateKey = Object.hasOwn(PRIVATE_ARGUMENTS, call.name) ? PRIVATE_ARGUMENTS[call.name] : undefined;
    const privateValue = privateKey === undefined ? undefined : (validation.value as Record<string, unknown>)[privateKey];
    if (typeof privateValue === 'string' && WITHHELD_PLACEHOLDER.test(privateValue)) {
      return errorResult(WITHHELD_PLACEHOLDER_MESSAGE, 'Withheld text not typed');
    }

    const readBeyond = ctx.hasReadContentBeyond?.({ tabId: ctx.tabId, url: ctx.pageContext.url }) === true;
    const site = await this.siteContextFor(call, validation.value, ctx, readBeyond);
    // Your step is judged on the tab's live URL: a click or the page itself may have moved it since the task looked.
    const liveUrls = ctx.tabId === undefined ? [] : await this.tabUrls(ctx.tabId);
    // Block refuses reads too, so a blocked page is never asked to describe its element.
    const target = site.rule === 'block' ? undefined : await handler.describeTarget?.(validation.value, ctx);
    const offeredUrl = (url: string): boolean => ctx.isOfferedUrl?.(url) === true;
    const offeredText = (text: string): boolean => ctx.isOfferedText?.(text) === true;
    const actionContext = { pageUrl: ctx.pageContext.url, readBeyondPage: readBeyond, liveUrls, target, offeredUrl, offeredText };
    const actionClass = classifyToolAction(call.name, validation.value, actionContext);
    const leavesPageSite = callLeavesPageSite(call.name, validation.value, site.targets, actionContext);
    const grantSite = grantSiteOfCall(call.name, validation.value, site.targets, actionContext, leavesPageSite);
    const grantPlaintext = grantIsPlaintext(call.name, validation.value, site.targets, actionContext);
    const siteContext: ToolSiteContext = { ...site, leavesPageSite, grantSite, grantPlaintext };
    const grants = { runId: ctx.taskId, keys: ctx.budget.taskGrants ?? new Set<string>() };
    const decision = decideToolAction(call.name, actionClass, ctx.limits, siteContext, grants);
    const granted = decision === 'go' && decideToolAction(call.name, actionClass, ctx.limits, siteContext) === 'ask';
    if (decision === 'block') {
      return errorResult(siteBlockedMessage(site.blockedSite ?? ''), `Blocked on ${site.blockedSite ?? ''}`);
    }
    // Your step: the call never runs. The card has only Continue; the run waits until the user did the step. The model
    // can also ask for one itself with ask_user_step; its instruction is shown as plain text under the card's heading.
    const handOver = call.name === ASK_USER_STEP_TOOL;
    if (decision === 'yourStep' || handOver) {
      const step = handOver ? 'handover' : (yourStepOf(call.name, validation.value, actionContext) ?? 'permission');
      const instruction = handOver
        ? handOverInstruction(redactSecrets(String(validation.value.instruction ?? ''), secrets, { scrubPatterns: true }))
        : '';
      if (handOver && !instruction) {
        return errorResult("Error: give ask_user_step a short plain instruction (no links), such as 'Enter the code'.", 'No instruction');
      }
      if (handOver && (ctx.budget.handOversUsed ?? 0) >= MAX_HAND_OVERS_PER_RUN) {
        return trustedResult(HAND_OVER_LIMIT_MESSAGE, 'Hand-over limit reached', true);
      }
      if (handOver) {
        ctx.budget.handOversUsed = (ctx.budget.handOversUsed ?? 0) + 1;
      }
      const continued = await ctx.askConfirmation({
        kind: `your_step_${step}`,
        toolName: call.name,
        title: handOver ? `Your turn: ${instruction}` : `Your turn: ${YOUR_STEP_WHAT[step]} on the page, then press Continue.`,
        detail: instruction,
        ...(ctx.pageContext.url ? { pageUrl: ctx.pageContext.url } : {})
      });
      if (!continued) {
        return trustedResult(TOOL_DECLINED_MESSAGE, TOOL_DECLINED_MESSAGE, true);
      }
      return handOver
        ? trustedResult(ASK_USER_STEP_DONE_MESSAGE, 'You did this step', false)
        : trustedResult(YOUR_STEP_DONE_MESSAGE, 'You did this step', false);
    }
    const writeDecision: ToolWriteDecision = decision;
    let cardAction: ConfirmationAction | undefined;
    const noteStarted = async (): Promise<void> => {
      if (!ctx.onActionStarted || actionClass === 'read') {
        return;
      }
      const action = cardAction ?? (await this.confirmationActionOf(call.name, validation.value, handler, ctx, secrets));
      // Typed text stays out: the field may hold something private.
      const shown = action?.verb === 'type' && action.value ? { ...action, value: '…' } : action;
      ctx.onActionStarted(shown ? actionTitle(shown, 'en') : call.name);
    };
    // The page can change while a card is open: check the site again once the user allows, for every card.
    let blockedAfterAsk: string | undefined;
    // Only this call's write card may offer the grant, keyed by this run, class and site; cookie, page-tool and Your
    // step cards never carry it, and a decision that is already 'go' (Auto, Allow or granted) offers nothing.
    const taskGrant =
      writeDecision === 'ask' && isTaskGrantable(siteContext) && actionClass !== 'yourStep'
        ? {
            site: siteContext.grantSite,
            kind: taskGrantKeyKind(call.name),
            grant: () => {
              ctx.budget.taskGrants ??= new Set();
              ctx.budget.taskGrants.add(taskGrantKey(ctx.taskId, call.name, actionClass, siteContext.grantSite, grantPlaintext));
            }
          }
        : undefined;
    const askConfirmation: ToolExecutionContext['askConfirmation'] = async input => {
      const { taskGrant: _ignored, ...card } = input;
      const offered = (input.kind === 'write' || input.kind === 'send_cross_site') && taskGrant ? { ...card, taskGrant } : card;
      if (!(await ctx.askConfirmation(offered))) {
        return false;
      }
      blockedAfterAsk = (await this.siteContextFor(call, validation.value, ctx, readBeyond)).blockedSite;
      return blockedAfterAsk === undefined;
    };
    if (writeDecision === 'ask' && !handler.ownsWriteConfirmation) {
      const argumentsPreview = redactSecrets(JSON.stringify(validation.value), secrets, { scrubPatterns: true }).slice(0, 500);
      const action = await this.confirmationActionOf(call.name, validation.value, handler, ctx, secrets);
      cardAction = action;
      // A card with a plain action says it in words: no classifier string, reversed text or raw JSON on it.
      const allowed = await askConfirmation({
        kind: 'write',
        toolName: call.name,
        title: action ? actionTitle(action, 'en') : `Allow ${call.name}? It may change something.`,
        detail: action
          ? ''
          : `${target ? `Page element: ${redactSecrets(target, secrets, { scrubPatterns: true }).slice(0, 300)}\n` : ''}${argumentsPreview}`,
        ...(ctx.pageContext.url ? { pageUrl: ctx.pageContext.url } : {}),
        ...(action ? { action } : { argumentsPreview })
      });
      if (blockedAfterAsk !== undefined) {
        return errorResult(siteBlockedMessage(blockedAfterAsk), `Blocked on ${blockedAfterAsk}`);
      }
      if (!allowed) {
        return trustedResult(TOOL_DECLINED_MESSAGE, TOOL_DECLINED_MESSAGE, true);
      }
    }

    const supportsImageInput = ctx.supportsImageInput ?? false;
    let beforeSnapshot: PageStateSnapshot | null = null;
    let beforeImage: AgentImage | null = null;

    if (handler.capturesPageFeedback && ctx.capturePageSnapshot) {
      try {
        beforeSnapshot = await ctx.capturePageSnapshot();
      } catch {
        beforeSnapshot = null;
      }
      if (beforeSnapshot !== null && supportsImageInput && ctx.captureScreenshot) {
        try {
          beforeImage = await ctx.captureScreenshot();
        } catch {
          beforeImage = null;
        }
      }
    }

    if (!handler.ownsWriteConfirmation) {
      await noteStarted();
    }
    let handlerOutput: ToolHandlerOutput;
    try {
      handlerOutput = await handler.execute(validation.value, {
        ...ctx,
        writeDecision,
        askConfirmation,
        noteStarted,
        actionTarget: target,
        ...(granted ? { grantedSite: grantSite, grantedPlaintext: grantPlaintext } : {})
      });
    } catch (error: unknown) {
      if (isAbortError(error, ctx.signal)) {
        throw error;
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeError = redactSecrets(`Error: ${rawMessage}`, secrets, { scrubPatterns: true });
      handlerOutput = {
        content: safeError,
        summary: redactSecrets(rawMessage, secrets, { scrubPatterns: true }).slice(0, 200),
        isError: true
      };
    }

    // One check after the call: a redirect, navigation or script may have reached a blocked site the gate could not
    // see. network_log only lists what the page itself requested.
    const blockedAfter =
      blockedAfterAsk ?? (call.name === 'network_log' ? undefined : blockedSiteOf(handlerOutput.touchedUrls ?? [], ctx.limits.siteRules));
    if (blockedAfter !== undefined) {
      handlerOutput = {
        content: siteBlockedMessage(blockedAfter),
        summary: `Blocked on ${blockedAfter}`,
        isError: true,
        ...(handlerOutput.touchedUrls ? { touchedUrls: handlerOutput.touchedUrls } : {})
      };
    }

    const durationMs = Math.max(0, this.now() - startMs);

    // Collect relevant hosts & cookies for scrubbing (cookies_get handles cookie visibility explicitly itself).
    const shareCookieValues = ctx.limits.agentShareCookieValues === true;
    const isCookiesGet = call.name === 'cookies_get';
    const hostCandidates = new Set<string>();
    if (ctx.pageContext.host) {
      hostCandidates.add(ctx.pageContext.host.toLowerCase());
    }
    const argUrls: string[] = [];
    for (const argVal of Object.values(validation.value)) {
      if (typeof argVal === 'string' && /^https?:\/\//i.test(argVal.trim())) {
        argUrls.push(argVal.trim());
      }
    }
    if (argUrls.length > 0) {
      for (const h of extractHostsFromUrls(argUrls)) {
        hostCandidates.add(h);
      }
    }
    if (handlerOutput.touchedUrls) {
      for (const h of extractHostsFromUrls(handlerOutput.touchedUrls)) {
        hostCandidates.add(h);
      }
    }

    let cookies: readonly KnownCookie[] = [];
    let cookiesScrubbed = handlerOutput.cookiesScrubbed ?? true;
    try {
      cookies = await ctx.collectKnownCookies([...hostCandidates]);
    } catch {
      cookies = [];
      if (!isCookiesGet && !shareCookieValues) {
        cookiesScrubbed = false;
      }
    }

    const scrubText = (text: string): string => {
      let scrubbed = redactEmbeddedUrls(redactSecrets(text, secrets, { scrubPatterns: true }), secrets);
      if (!isCookiesGet && !shareCookieValues && cookies.length > 0) {
        scrubbed = redactCookieValues(scrubbed, cookies, false);
      }
      return scrubbed;
    };

    const rawScrubbedOutput = scrubText(handlerOutput.content);
    const totalCharacterCount = rawScrubbedOutput.length;
    let finalOutput = rawScrubbedOutput;
    let finalSummary = scrubText(handlerOutput.summary);
    let savedPath = handlerOutput.savedPath;
    let truncated = false;

    const notes: ToolNote[] = [];
    if (handlerOutput.notes) {
      for (const note of handlerOutput.notes) {
        if (isTrustedToolNote(note)) {
          notes.push(note);
        }
      }
    }

    // Over-limit truncation & workspace auto-save (skipped when isRanged or already savedPath).
    const truncationLimit = Math.max(500, ctx.limits.browserAgentTruncationLimit);
    if (!handlerOutput.isRanged && !savedPath && totalCharacterCount > truncationLimit) {
      const targetPath = buildResultFilePath(ctx.taskId, ctx.stepNumber, call.name);
      try {
        const written = await ctx.workspace.writeFile(targetPath, rawScrubbedOutput, { mode: 'overwrite' });
        savedPath = written.path;
        const previewLength = Math.min(AUTO_SAVE_PREVIEW_LENGTH, truncationLimit);
        finalOutput = formatSavedOutputNotice(written.path, rawScrubbedOutput, previewLength);
        finalSummary = `${finalSummary} (saved to ${written.path})`;
      } catch {
        finalOutput = `${rawScrubbedOutput.slice(0, truncationLimit)}\n...[truncated, ${totalCharacterCount} characters in total]`;
        truncated = true;
        finalSummary = `${finalSummary} (truncated, ${totalCharacterCount} chars total)`;
      }
    }

    if (savedPath) {
      const readSavedNote = TOOL_NOTES.readSavedFile(savedPath);
      if (!notes.some(n => n.text === readSavedNote.text)) {
        notes.push(readSavedNote);
      }
    }

    // Automatic PageFeedback comparison & decoration.
    let pageFeedback = handlerOutput.pageFeedback;
    const images: AgentImage[] = handlerOutput.images ? [...handlerOutput.images] : [];

    if (!pageFeedback && beforeSnapshot !== null && ctx.capturePageSnapshot) {
      let afterSnapshot: PageStateSnapshot | null = null;
      try {
        afterSnapshot = await ctx.capturePageSnapshot();
      } catch {
        afterSnapshot = null;
      }
      pageFeedback = comparePageSnapshots(beforeSnapshot, afterSnapshot);
    }

    if (pageFeedback) {
      for (const fbNote of buildPageFeedbackNotes(pageFeedback)) {
        notes.push(fbNote);
      }
      finalOutput = scrubText(decorateOutputWithPageFeedback(finalOutput, pageFeedback));
      finalSummary = prefixSummaryWithPageFeedback(finalSummary, pageFeedback);

      if (pageFeedback.isWarning && supportsImageInput && beforeImage && ctx.captureScreenshot) {
        try {
          const afterImage = await ctx.captureScreenshot();
          if (afterImage) {
            images.push(beforeImage, afterImage);
          }
        } catch {
          // Screenshot capture failures must never break tool result delivery.
        }
      }
    }

    const wrapOptions = {
      secrets,
      cookies: isCookiesGet ? [] : cookies,
      shareCookieValues: isCookiesGet ? true : shareCookieValues,
      scrubPatterns: true
    };

    // Only the handler's own flag marks a decline: the same words in page output stay wrapped.
    const declined = handlerOutput.declined === true;
    let modelContent = declined
      ? formatTrustedToolResult(TOOL_DECLINED_MESSAGE)
      : handlerOutput.skipUntrustedWrap && notes.length === 0
        ? finalOutput
        : formatToolResultWithNotes(call.name, finalOutput, notes, wrapOptions);

    const result: ToolResult = {
      toolCallId: call.id,
      toolName: call.name,
      content: modelContent,
      summary: finalSummary,
      isError: handlerOutput.isError === true,
      ...(images.length > 0 ? { images } : {}),
      ...(notes.length > 0 ? { notes } : {}),
      ...(savedPath ? { savedPath } : {}),
      ...(handlerOutput.isRanged ? { isRanged: true } : {}),
      ...(pageFeedback ? { pageFeedback } : {}),
      ...(handlerOutput.shape ? { shape: handlerOutput.shape } : {}),
      ...(handlerOutput.openedTabId !== undefined ? { openedTabId: handlerOutput.openedTabId } : {}),
      ...(handlerOutput.touchedUrls && handlerOutput.touchedUrls.length > 0 ? { touchedUrls: [...handlerOutput.touchedUrls] } : {}),
      durationMs,
      ...(truncated ? { truncated: true } : {})
    };

    // M4 hook: allow SiteLearningService to observe exploration probes & append trusted notes without editing agent-loop.ts.
    if (ctx.learnedSlots?.onToolExecuted) {
      const extraNotes = await ctx.learnedSlots.onToolExecuted(call, result, ctx);
      if (extraNotes && extraNotes.length > 0) {
        for (const extra of extraNotes) {
          if (isTrustedToolNote(extra)) {
            notes.push(extra);
          }
        }
        modelContent = declined ? modelContent : formatToolResultWithNotes(call.name, finalOutput, notes, wrapOptions);
        result.content = modelContent;
        result.notes = [...notes];
      }
    }

    return {
      result,
      rawScrubbedOutput,
      totalCharacterCount,
      cookiesScrubbed,
      scrubbedCookies: cookies
    };
  }

  async dispatchVoice(name: string, args: Record<string, unknown>, ctx: VoiceToolExecutionContext): Promise<VoiceToolOutput> {
    const handler = this.handlers.get(name);
    if (!handler || (handler.surface !== 'voice' && handler.surface !== 'both') || !handler.executeVoice) {
      return {
        spokenResult: `Tool '${name}' is not available in voice mode.`,
        isError: true
      };
    }

    const voiceDef = toVoiceToolDefinition(handler);
    const validationSchema: Record<string, unknown> = voiceDef.parameters ?? {
      type: 'object',
      properties: {},
      additionalProperties: false
    };
    const validation = validateToolArguments(args, validationSchema, {
      maxPayloadBytes: handler.maxArgumentBytes,
      rootPath: name,
      defaultRejectUnknown: true
    });
    if (!validation.valid) {
      return {
        spokenResult: `Invalid arguments for ${name}: ${validation.error}`,
        isError: true
      };
    }

    // Site rules: the page, the live tab and any URL or site named in the arguments. Ending, handing off and opening
    // another page (to leave a blocked one; its target is still checked) work on a blocked page.
    if (ctx.siteRules && Object.keys(ctx.siteRules).length > 0) {
      const pageUrls =
        name === 'end' || name === 'hand_off_to_agent' || name === 'open_page'
          ? []
          : [ctx.pageContext.url, ...(ctx.tabId === undefined ? [] : await this.tabUrls(ctx.tabId))];
      const argUrls = Object.values(validation.value).filter(
        (value): value is string => typeof value === 'string' && !/\s/.test(value.trim())
      );
      const blocked = blockedSiteOf([...pageUrls, ...argUrls], ctx.siteRules);
      if (blocked !== undefined) {
        return { spokenResult: siteBlockedReason(blocked), isError: true };
      }
    }

    const output = await handler.executeVoice(validation.value, ctx);
    const bounded =
      output.spokenResult.length <= VOICE_RESULT_MAX_CHARS
        ? output.spokenResult
        : `${output.spokenResult.slice(0, VOICE_RESULT_MAX_CHARS - 1)}…`;

    return {
      ...output,
      spokenResult: bounded
    };
  }
}
