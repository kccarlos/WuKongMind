// BrowserAgent loop, tool definitions, trusted ToolNote brand, PageFeedback, and task records.

import type { AgentRunStatus } from '../design/ring-state';
import type { AgentMode, SiteRule } from './config';
import type { AIMessage, AIWireExchange, ProviderId } from './providers';
import type { ForumShape, SiteId } from './sites';

export type ToolParameterType = 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';

export interface ToolParameterSchema {
  name: string;
  type: ToolParameterType;
  description: string;
  enumValues?: string[];
  itemsType?: ToolParameterType;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  /** For type 'object': its typed properties; no others are accepted. */
  properties?: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  parameters?: ToolParameterSchema[];
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArgumentsJson?: string;
  thoughtSignature?: string;
}

export interface AgentImage {
  mediaType: string;
  data: string;
}

declare const TOOL_NOTE_BRAND: unique symbol;

export interface ToolNote {
  readonly text: string;
  readonly [TOOL_NOTE_BRAND]: true;
}

export interface PageStateSnapshot {
  url: string;
  textLength: number;
  documentHeight: number;
  isScrollable: boolean;
  linkCount: number;
  formControlCount: number;
  visibleImageCount: number;
  pageErrorCount: number;
}

export interface PageFeedbackReport {
  before: PageStateSnapshot;
  after: PageStateSnapshot | null;
  reasons: string[];
  urlChanged: boolean;
  isWarning: boolean;
  warningLine?: string | null;
  changesLine?: string;
  changesNote?: string;
}

export interface ToolResult {
  toolCallId: string;
  toolName: string;
  content: string;
  summary: string;
  isError: boolean;
  images?: AgentImage[];
  notes?: ToolNote[];
  savedPath?: string;
  isRanged?: boolean;
  pageFeedback?: PageFeedbackReport;
  shape?: ForumShape;
  openedTabId?: number;
  touchedUrls?: string[];
  durationMs?: number;
  truncated?: boolean;
}

export interface AgentTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export type AgentRunOrigin = 'typed' | 'voice' | 'shortcut';

export interface SourceCitation {
  title: string;
  url: string;
  postNumber?: number;
  cited?: boolean;
}

/** A follow-up the model offered with `suggest_next`, kept after the safety filter; a click sends `prompt`. */
export interface NextStep {
  readonly label: string;
  readonly prompt: string;
  readonly kind: 'ask' | 'act';
}

export interface AgentRunSummary {
  id: string;
  taskId: string;
  tabId?: number;
  prompt: string;
  status: AgentRunStatus;
  origin: AgentRunOrigin;
  providerId?: ProviderId;
  modelId?: string;
  pageUrl?: string;
  pageTitle?: string;
  stepCount: number;
  usage: AgentTokenUsage;
  answer?: string;
  error?: string;
  sources?: SourceCitation[];
  nextSteps?: readonly NextStep[];
  /** Tabs this run opened, for its tab group and "Close tabs". */
  openedTabIds?: number[];
  /** The run's Chrome tab group, once `tabGroups` is granted. */
  tabGroupId?: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

/** What the user does themselves when the agent hands a step over (design-chrome-extension.md section B, Your step). */
/** 'handover': the model asked for the step itself with `ask_user_step`; the others come from a gated tool call. */
export type YourStepKind = 'password' | 'code' | 'payment' | 'permission' | 'prompt' | 'private' | 'handover';
export const YOUR_STEP_KINDS: readonly YourStepKind[] = ['password', 'code', 'payment', 'permission', 'prompt', 'private', 'handover'];

export type ConfirmationKind =
  | 'write'
  | 'send_cross_site'
  | 'cookie_cross_site'
  | 'cookies_get'
  | 'page_tool'
  | 'notify'
  | `your_step_${YourStepKind}`;

/** What an Ask card says in plain words: the tool's verb, the element's role and short name, and the text or option. */
export interface ConfirmationAction {
  verb: 'click' | 'type' | 'select_option' | 'press_key';
  role?: string;
  name?: string;
  /** A second name the page gives the element (aria-label) when it differs from the one drawn on it. */
  alias?: string;
  /** The name is only what the page says: nothing with that name is drawn on the element. */
  unseen?: boolean;
  value?: string;
}

export interface ConfirmationRequest {
  requestId: string;
  taskId: string;
  kind: ConfirmationKind;
  toolName: string;
  title: string;
  detail: string;
  pageUrl?: string;
  targetUrl?: string;
  argumentsPreview?: string;
  action?: ConfirmationAction;
  /** The live card offers "Allow for this task on <site>" (registrable domain); never persisted. */
  taskGrantSite?: string;
  /** What the grant covers, for the button's words: page actions, requests, or this one kind of action. */
  taskGrantKind?: 'page' | 'request' | 'other';
  createdAt: string;
}

export type PageContextKind = 'forumThread' | 'forumList' | 'learnedThread' | 'learnedList' | 'unknownThread' | 'ordinaryPage';

export interface PageContext {
  tabId?: number;
  url: string;
  title: string;
  host: string;
  kind: PageContextKind;
  siteId?: SiteId;
  siteUrl?: string;
  siteName?: string;
  topicId?: string;
  isFollowing?: boolean;
  matchingScriptsCount?: number;
  hasScriptErrors?: boolean;
  hasLearnedReader?: boolean;
  pageToolsCount?: number;
}

export interface AgentTaskStepRecord {
  stepNumber: number;
  toolCallId: string;
  toolName: string;
  argumentsJson: string;
  resultSummary: string;
  isError: boolean;
  truncated: boolean;
  savedPath?: string;
  durationMs?: number;
  notes?: string[];
  startedAt: string;
  finishedAt?: string;
}

export interface AgentTaskRecord {
  id: string;
  conversationId?: string;
  summary: AgentRunSummary;
  steps: AgentTaskStepRecord[];
  wireExchanges?: AIWireExchange[];
  createdAt: string;
  updatedAt: string;
}

export type TaskLifecycleStatus = 'queued' | 'running' | 'waiting_user_action' | 'completed' | 'failed' | 'cancelled';

export interface TaskLimitsSnapshot {
  browserAgentMaxSteps: number;
  browserAgentTruncationLimit: number;
  agentMaxTopicReads: number;
  agentReadLimit: number;
  forumContextLimit: number;
  summaryBatchLimit: number;
  agentMode: AgentMode;
  /** Missing in tasks stored before site rules. */
  siteRules?: Record<string, SiteRule>;
  agentSaveScriptsWithoutAsking: boolean;
  agentShareCookieValues: boolean;
  agentPageToolsEnabled: boolean;
  developerMode: boolean;
}

export interface AgentCheckpoint {
  messages: AIMessage[];
  stepCount: number;
  usage: AgentTokenUsage;
  pendingToolCall?: ToolCall;
  resolvedDecision?: {
    requestId: string;
    allow: boolean;
  };
  /** Sites (and tabs) whose content the task had read when the checkpoint was taken; see TaskContentSources. */
  contentSources?: Array<{ site: string; tabId?: number }>;
}

export interface StoredTaskRecord {
  id: string;
  conversationId: string;
  resourceKey: string;
  clientRequestId?: string;
  tabId?: number;
  status: TaskLifecycleStatus;
  phase: string;
  statusText: string;
  limits: TaskLimitsSnapshot;
  summary: AgentRunSummary;
  steps: AgentTaskStepRecord[];
  /** Voice runs only, by step number: each step that may change something, in words, from the moment it starts. */
  startedActions?: Record<number, string>;
  wireExchanges?: AIWireExchange[];
  checkpoint?: AgentCheckpoint;
  pendingRequestId?: string;
  cookiesScrubbed: boolean;
  touchedHosts: string[];
  exportTrace?: unknown;
  error?: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number;
  completedAt: number;
  [key: string]: unknown;
}

export interface ConversationRecord {
  id: string;
  tabId?: number;
  pageUrl?: string;
  pageTitle?: string;
  host?: string;
  lastContextUrl?: string;
  messages: AIMessage[];
  lastTaskId?: string;
  /** Kept by the user: History retention never deletes it. Absent on records from before the flag. */
  kept?: boolean;
  createdAt: number;
  updatedAt: number;
  [key: string]: unknown;
}

export interface SavedAnswerRecord {
  id: string;
  taskId: string;
  conversationId?: string;
  host: string;
  siteUrl: string;
  pageUrl?: string;
  pageTitle?: string;
  prompt: string;
  answer: string;
  sources: SourceCitation[];
  providerId?: ProviderId;
  modelId?: string;
  createdAt: number;
  [key: string]: unknown;
}
