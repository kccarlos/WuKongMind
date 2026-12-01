// BrowserAgent loop, tool definitions, trusted ToolNote brand, PageFeedback, and task records.

import type { AgentRunStatus } from '../design/ring-state';
import type { AIWireExchange, ProviderId } from './providers';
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
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export type ConfirmationKind = 'write' | 'cookie_cross_site' | 'cookies_get' | 'page_tool' | 'notify';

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
