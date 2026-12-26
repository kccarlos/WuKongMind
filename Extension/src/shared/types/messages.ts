// Cross-context messaging envelopes, broadcast events, and UserScript RPC types.

import type { AgentRunSummary, ConfirmationRequest, PageStateSnapshot } from './agent';
import type { ConsentRequest } from './safety';
import type { GmMethod, ScriptApprovalRequest, ScriptImportPreview } from './scripts';
import type { PageFactKeys } from './sites';
import type { VoiceRuntimeEvent } from './voice';

export type MessageAction =
  | 'ping'
  | 'getConfig'
  | 'checkUserScripts'
  | 'syncDnrRules'
  | 'getAuditLog'
  | 'updateSyncConfig'
  | 'updateLocalSecrets'
  | 'updateConsent'
  | 'updateFlags'
  | 'exportBackup'
  | 'importBackup'
  | 'getUserScriptsStatus'
  | 'getPageContext'
  | 'getPageSelection'
  | 'highlightCitation'
  | 'pickElement'
  | 'startTask'
  | 'stopTask'
  | 'getTask'
  | 'listTasks'
  | 'resolveConfirmation'
  | 'resolveConsent'
  | 'resolveScriptApproval'
  | 'listScripts'
  | 'toggleScript'
  | 'deleteScript'
  | 'importScriptUrl'
  | 'listModels'
  | 'listAuditLog'
  | 'clearAuditLog'
  | 'toggleWatch'
  | 'listWatched'
  | 'startVoice'
  | 'stopVoice'
  | 'ttsSpeak'
  | 'ttsStop'
  | 'builtinSummarizeResult'
  | 'spaNavigated'
  | 'listConversations'
  | 'getConversation'
  | 'deleteConversation'
  | 'setConversationKept'
  | 'markConversationOpen'
  | 'getHistoryRetention'
  | 'previewHistoryRetention'
  | 'setHistoryRetention'
  | 'listSavedAnswers'
  | 'deleteSavedAnswer'
  | 'exportTask'
  | 'listPendingConfirmations'
  | 'deleteTask'
  | 'groupRunTabs'
  | 'closeRunTabs'
  | 'addWatch'
  | 'removeWatch'
  | 'checkWatchedNow'
  | 'workspaceList'
  | 'workspaceRead'
  | 'workspaceWrite'
  | 'workspaceDelete'
  | 'getScript'
  | 'saveScript'
  | 'updateScript'
  | 'rollbackScript'
  | 'undoDeleteScript'
  | 'clearScriptErrors'
  | 'previewScriptImport'
  | 'confirmScriptImport'
  | 'checkScriptUpdates'
  | 'clearScriptAiCache'
  | 'getScriptMenuCommands'
  | 'listMenuCommands'
  | 'invokeScriptMenuCommand'
  | 'invokeMenuCommand'
  | 'buildScriptRepairContext'
  | 'listPendingScriptApprovals'
  | 'getSiteInspector'
  | 'listSiteStates'
  | 'forgetSite'
  | 'listPageTools'
  | 'runToolTrial'
  | 'voiceDispatchTool'
  | 'voiceGetConfig'
  | 'voiceRecordUsage'
  | 'voiceOpenMicPermission'
  | 'voiceSessionStatus';

export interface RequestEnvelope<A extends MessageAction = MessageAction, P = unknown> {
  action: A;
  payload?: P;
}

export type MessageRequest<A extends MessageAction = MessageAction, P = unknown> = RequestEnvelope<A, P>;

export type ResponseEnvelope<T = unknown> = { success: true; data: T } | { success: false; error: string; code?: string };

export type MessageResponse<T = unknown> = ResponseEnvelope<T>;

export interface BuiltinSummarizeOptions {
  type?: 'key-points' | 'tldr' | 'teaser' | 'headline';
  format?: 'markdown' | 'plain-text';
  length?: 'short' | 'medium' | 'long';
  sharedContext?: string;
  context?: string;
  expectedInputLanguages?: string[];
  outputLanguage?: string;
}

export type BroadcastEvent =
  | { action: 'taskStream'; taskId: string; delta: string; stepIndex?: number }
  | { action: 'taskUpdated'; task: AgentRunSummary }
  | { action: 'confirmationRequested'; request: ConfirmationRequest }
  | { action: 'consentRequested'; request: ConsentRequest }
  | { action: 'scriptApprovalRequested'; request: ScriptApprovalRequest }
  | { action: 'scriptImportRequested'; url: string; preview?: ScriptImportPreview }
  | { action: 'userScriptsUpdated'; host?: string }
  | { action: 'watchUpdated'; watchedId: string }
  | { action: 'builtinSummarizeRequest'; requestId: string; text: string; options: BuiltinSummarizeOptions }
  | VoiceRuntimeEvent;

export type BroadcastAction = BroadcastEvent['action'];

export type BuiltinSummarizeRequestEvent = Extract<BroadcastEvent, { action: 'builtinSummarizeRequest' }>;

export type BuiltinSummarizeResultPayload =
  | { requestId: string; ok: true; summary: string }
  | { requestId: string; ok: false; error: string; code?: string };

export interface UserScriptRpcMessage {
  type: 'gm_rpc';
  scriptId: string;
  worldId: string;
  nonce: string;
  method: GmMethod;
  args: unknown[];
}

export type ReadPageMode = 'structure' | 'text' | 'html' | 'interactive';

export interface ReadPageRequest {
  mode?: ReadPageMode;
  selector?: string;
  maxChars?: number;
}

export interface ReadPageResult {
  url: string;
  title: string;
  lang: string;
  mode: ReadPageMode;
  content: string;
  truncated: boolean;
  totalChars: number;
  linksCount: number;
  snapshot: PageStateSnapshot;
  /** Interactive mode only: the document the refs belong to; resolving a ref with another scope is STALE_REF. */
  refScope?: string;
}

/** scope: the refScope of the read the ref came from. target: the element as the permission check judged it. */
export type ClickExpect = { url_contains?: string; text_appears?: string; element_gone?: boolean };

export type ClickRequest = { ref?: unknown; scope?: string; target?: string; expect?: ClickExpect };

export type PageReaction = 'navigation' | 'dom' | 'focus' | 'none';

/** A control state an action can change without a DOM mutation (checked and a select's value are properties). */
export type ControlStateName = 'checked' | 'value' | 'aria-checked' | 'aria-selected' | 'aria-expanded';

/** One state that differs after the action: checked as yes/no, the others as the page holds them (page text). */
export type ControlStateChange = { name: ControlStateName; now: string; was: string };

/**
 * What the page did after an action. reached, reachedBefore (it already held before) and missing only with expect.
 * changed: the target control's states that differ after the action, when any do.
 */
export type ReactionReceipt = {
  reacted: PageReaction;
  reached?: boolean;
  reachedBefore?: boolean;
  missing?: string[];
  changed?: ControlStateChange[];
};

/** A result means the events were sent; `url` is the page URL after them. */
export type PageActionResult = { url: string };

/**
 * changedDuringClick when the element's description differed right after the events. control: the checkbox or radio a
 * label click reached (its label text and name attribute are page text).
 */
export type ClickResult = PageActionResult &
  ReactionReceipt & { changedDuringClick?: boolean; control?: { type: string; label: string; name: string } };

export interface TypeRequest extends Omit<ClickRequest, 'expect'> {
  text?: unknown;
  /** Replace what the field holds; otherwise the text is added at the end. */
  clear?: boolean;
  /** Press Enter after typing. */
  submit?: boolean;
}

export interface TypeResult {
  dispatched: true;
  reacted: 'navigation' | 'dom' | 'focus' | 'none';
  /** The field's value or text read back holds the typed text. */
  matches: boolean;
  /** What the field holds, only when it does not match and the field is not sensitive. */
  readBack?: string;
  /** Lengths (UTF-16 units) when the field's maxLength cut the text. */
  cut?: { typed: number; requested: number; maxLength: number };
  submitted: boolean;
  /** Why Enter was not sent: a check failed or the field or its form changed after the permission check. */
  notSubmitted?: string;
  url: string;
}

export type SelectOptionRequest = Omit<ClickRequest, 'expect'> & { option?: unknown };

export interface SelectOptionResult extends PageActionResult {
  reacted: PageReaction;
  /** The chosen option's text (page text: untrusted). */
  selected: string;
  /** Matched by its value rather than its text. */
  byValue?: true;
  /** The option is still chosen (aria-selected for a listbox) once the page reacted. */
  matches: boolean;
  /** What the select shows instead, when it does not match. */
  now?: string;
  /** A listbox that a combobox controls (or holds): keys on its input are the fallback when a click does not stick. */
  combobox?: true;
  changed?: ControlStateChange[];
}

/** press_key: without a ref, the focused element. */
export type PressKeyRequest = ClickRequest & { key?: unknown; modifiers?: unknown };

/** `submitted`: Enter in a form field called form.requestSubmit(), as a real Enter would submit. */
/** notSubmitted: why Enter did not submit although the form would have (keydown pointed it at a Your step page). */
export type PressKeyResult = PageActionResult &
  ReactionReceipt & { events: string[]; key: string; tag: string; submitted: boolean; notSubmitted?: string };

export type ScrollRequest = { ref?: unknown; scope?: string; direction?: unknown; amount?: unknown };

/** Pixels moved, the box's height and what is left above and below; counts before and after the wait for loaded content. */
export type ScrollResult = PageActionResult & {
  moved: number;
  direction: 'down' | 'up';
  viewport: number;
  above: number;
  below: number;
  atEnd: boolean;
  newContent: boolean;
  elementsBefore: number;
  elementsAfter: number;
  heightBefore: number;
  heightAfter: number;
  container?: true;
  pageScrolls?: false;
};

export interface InjectCssRequest {
  id?: string;
  css?: string;
  remove?: boolean;
  action?: 'apply' | 'remove';
}

export interface InjectCssResult {
  id: string;
  applied: boolean;
  removed?: boolean;
  method: 'adoptedStyleSheets' | 'styleElement' | 'none';
  appliedRootCount: number;
  usedFallback: boolean;
}

export type WaitForState = 'attached' | 'present' | 'visible' | 'hidden' | 'detached' | 'removed' | 'interactive' | 'complete';

export interface WaitForRequest {
  selector?: string;
  text?: string;
  state?: WaitForState;
  timeoutMs?: number;
  ms?: number;
}

export interface WaitForResult {
  matched: boolean;
  timedOut: boolean;
  elapsedMs: number;
  aborted?: boolean;
  detail?: string;
  selector?: string;
  text?: string;
  state?: WaitForState;
}

export interface NetworkLogEntry {
  id: number;
  kind: 'fetch' | 'xhr';
  method: string;
  url: string;
  status: number;
  ok: boolean;
  durationMs: number;
  contentType: string;
  sizeBytes: number;
  timestamp: number;
  isoTimestamp?: string;
  error?: string;
  responsePreview?: string;
}

export interface NetworkLogQuery {
  limit?: number;
  urlPattern?: string;
  urlFilter?: string;
  method?: string;
  sinceTimestamp?: number;
  includeBodies?: boolean;
  clear?: boolean;
}

export type SpaNavigationSource = 'navigation' | 'pushState' | 'replaceState' | 'popstate' | 'hashchange';

export interface SpaNavigationEvent {
  fromUrl: string;
  toUrl: string;
  title: string;
  source: SpaNavigationSource;
  timestamp: number;
}

export type PageBridgeAction =
  | 'pageBridge.ping'
  | 'pageBridge.readPage'
  | 'pageBridge.snapshot'
  | 'pageBridge.pageFacts'
  | 'pageBridge.selection'
  | 'pageBridge.injectCss'
  | 'pageBridge.waitFor'
  | 'pageBridge.networkLog'
  | 'pageBridge.clearNetworkLog'
  | 'pageBridge.goldEdge'
  | 'pageBridge.clearTargetOutline'
  | 'pageBridge.agentCursor'
  | 'pageBridge.highlightCitation'
  | 'pageBridge.pickElement'
  | 'pageBridge.describeRef'
  | 'pageBridge.navStatus'
  | 'pageBridge.labelRef'
  | 'pageBridge.click'
  | 'pageBridge.type'
  | 'pageBridge.selectOption'
  | 'pageBridge.pressKey'
  | 'pageBridge.hover'
  | 'pageBridge.scroll';

export type PageBridgeRequest =
  | { action: 'pageBridge.ping'; payload?: undefined }
  | { action: 'pageBridge.readPage'; payload?: ReadPageRequest }
  | { action: 'pageBridge.snapshot'; payload?: undefined }
  | { action: 'pageBridge.pageFacts'; payload?: PageFactKeys }
  | { action: 'pageBridge.selection'; payload?: undefined }
  | { action: 'pageBridge.injectCss'; payload: InjectCssRequest }
  | { action: 'pageBridge.waitFor'; payload: WaitForRequest }
  | { action: 'pageBridge.networkLog'; payload?: NetworkLogQuery }
  | { action: 'pageBridge.clearNetworkLog'; payload?: undefined }
  | { action: 'pageBridge.goldEdge'; payload: { visible: boolean } }
  | { action: 'pageBridge.clearTargetOutline'; payload?: undefined }
  | { action: 'pageBridge.agentCursor'; payload: { visible: boolean; stop?: true } }
  | { action: 'pageBridge.highlightCitation'; payload: { quote?: string; postNumber?: number } }
  | { action: 'pageBridge.pickElement'; payload?: { cancel?: boolean } }
  | { action: 'pageBridge.describeRef'; payload: { ref?: unknown; scope?: string; submit?: boolean; type?: boolean } }
  | { action: 'pageBridge.navStatus'; payload?: undefined }
  | { action: 'pageBridge.labelRef'; payload: { ref?: unknown; scope?: string } }
  | { action: 'pageBridge.click'; payload: ClickRequest }
  | { action: 'pageBridge.type'; payload: TypeRequest }
  | { action: 'pageBridge.selectOption'; payload: SelectOptionRequest }
  | { action: 'pageBridge.pressKey'; payload: PressKeyRequest }
  | { action: 'pageBridge.hover'; payload: { ref: unknown; scope: string } }
  | { action: 'pageBridge.scroll'; payload: ScrollRequest };

export type PageBridgeResponse<T = unknown> = ResponseEnvelope<T>;
