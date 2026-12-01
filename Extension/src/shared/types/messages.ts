// Cross-context messaging envelopes, broadcast events, and UserScript RPC types.

import type { AgentRunSummary, ConfirmationRequest } from './agent';
import type { ConsentRequest } from './safety';
import type { GmMethod, ScriptApprovalRequest } from './scripts';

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
  | 'builtinSummarizeResult';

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
}

export type BroadcastEvent =
  | { action: 'taskStream'; taskId: string; delta: string; stepIndex?: number }
  | { action: 'taskUpdated'; task: AgentRunSummary }
  | { action: 'confirmationRequested'; request: ConfirmationRequest }
  | { action: 'consentRequested'; request: ConsentRequest }
  | { action: 'scriptApprovalRequested'; request: ScriptApprovalRequest }
  | { action: 'scriptImportRequested'; url: string }
  | { action: 'userScriptsUpdated'; host?: string }
  | { action: 'watchUpdated'; watchedId: string }
  | { action: 'builtinSummarizeRequest'; requestId: string; text: string; options: BuiltinSummarizeOptions };

export type BroadcastAction = BroadcastEvent['action'];

export interface UserScriptRpcMessage {
  type: 'gm_rpc';
  scriptId: string;
  worldId: string;
  nonce: string;
  method: GmMethod;
  args: unknown[];
}
