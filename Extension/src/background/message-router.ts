// Prototype-safe MV3 runtime message router, async/await respondAsync helper, and safe broadcast.
// Zero DOM globals, zero .then() chains (chrome-extensions Skill Rule 5).

import { redactUrlQuerySecrets } from '@/shared/safety/audit';
import type { BroadcastEvent, MessageRequest, MessageResponse } from '@/shared/types/messages';

export type MessageRouteHandler<TReq extends MessageRequest = MessageRequest, TRes = unknown> = (
  request: TReq,
  sender: chrome.runtime.MessageSender
) => Promise<TRes> | TRes;

export type MessageRouteMap = Readonly<Record<string, MessageRouteHandler>>;

export type RuntimeMessageListener = (
  request: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: MessageResponse) => void
) => boolean;

export interface BroadcastRuntimeApi {
  sendMessage: (message: unknown) => Promise<unknown> | undefined;
}

const MAX_ERROR_MESSAGE_LENGTH = 500;
const IGNORED_BROADCAST_ERRORS = /receiving end does not exist|message port closed before a response/i;
const EMBEDDED_URL_REGEX = /(?:https?|wss?):\/\/[^\s"'<>]+/gi;
const PARTIAL_URL_SECRET_REGEX = /([?&#](?:key|api_key|apikey|access_token|id_token|token|auth|secret)=)(?!\[REDACTED)([^&#\s"'<>]+)/gi;
const COOKIE_HEADER_LINE_REGEX = /\b((?:set-)?cookie)\s*:\s*[^\r\n]+/gi;
const COOKIE_ASSIGN_REGEX = /\b((?:set-)?cookie)\s*=\s*(?!\[REDACTED)[^\s,]+/gi;
const AUTH_HEADER_REGEX = /\b(authorization)\s*[:=]\s*(?:(bearer|basic|token|digest|apikey)\s+)?(?!\[REDACTED)[^\s;,]+/gi;
const BEARER_SECRET_REGEX = /\b(Bearer\s+)(?!\[REDACTED)[A-Za-z0-9._~+/-]+=*/gi;
const API_KEY_HEADER_REGEX = /\b(x-(?:goog-)?api-key)\s*[:=]\s*(?!\[REDACTED)[^\s;,]+/gi;
const KNOWN_KEY_SECRET_REGEX = /(?:sk-ant-|sk-or-v1-|sk-proj-|sk-|AIza|gsk_|xai-|nvapi-)[A-Za-z0-9_-]{8,}/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function sanitizeErrorMessage(error: unknown): string {
  let raw = '';
  if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === 'string') {
    raw = error;
  }

  const firstLine = (raw.split(/\r?\n/)[0] ?? '').replace(/\s+at\s+.*$/, '');
  const redacted = firstLine
    .replace(EMBEDDED_URL_REGEX, url => redactUrlQuerySecrets(url).replaceAll('[REDACTED_API_KEY]', '[REDACTED]'))
    .replace(PARTIAL_URL_SECRET_REGEX, '$1[REDACTED]')
    .replace(COOKIE_HEADER_LINE_REGEX, '$1: [REDACTED]')
    .replace(COOKIE_ASSIGN_REGEX, '$1=[REDACTED]')
    .replace(AUTH_HEADER_REGEX, (_, header: string, scheme?: string) =>
      scheme ? `${header}: ${scheme} [REDACTED]` : `${header}: [REDACTED]`
    )
    .replace(BEARER_SECRET_REGEX, '$1[REDACTED]')
    .replace(API_KEY_HEADER_REGEX, '$1: [REDACTED]')
    .replace(KNOWN_KEY_SECRET_REGEX, '[REDACTED]')
    .trim();

  if (!redacted) {
    return 'Unexpected error';
  }
  return redacted.length <= MAX_ERROR_MESSAGE_LENGTH ? redacted : redacted.slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

function extractErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string' && code.trim().length > 0) {
      return code.trim();
    }
  }
  return undefined;
}

function safeSendResponse<T>(sendResponse: (response: MessageResponse<T>) => void, payload: MessageResponse<T>): void {
  try {
    sendResponse(payload);
  } catch {
    // Message channel may have closed before the async handler completed.
  }
}

export function respondAsync<T>(handler: () => Promise<T> | T, sendResponse: (response: MessageResponse<T>) => void): true {
  // Async IIFE executes synchronously up to the first await, preserving user-gesture
  // propagation across runtime.onMessage for chrome.permissions.request() (Rule 20).
  void (async () => {
    try {
      const data = await handler();
      safeSendResponse(sendResponse, { success: true, data });
    } catch (error: unknown) {
      const code = extractErrorCode(error);
      safeSendResponse(sendResponse, {
        success: false,
        error: sanitizeErrorMessage(error),
        ...(code ? { code } : {})
      });
    }
  })();
  return true;
}

export function createMessageRouter(routes: MessageRouteMap): RuntimeMessageListener {
  return (request, sender, sendResponse) => {
    if (!isPlainObject(request)) {
      return false;
    }
    if (!Object.hasOwn(request, 'action')) {
      return false;
    }
    const action = request.action;
    if (typeof action !== 'string' || action.length === 0) {
      return false;
    }
    if (!Object.hasOwn(routes, action)) {
      return false;
    }
    const handler = routes[action];
    if (typeof handler !== 'function') {
      return false;
    }
    return respondAsync(() => handler(request as unknown as MessageRequest, sender), sendResponse);
  };
}

export async function broadcast(event: BroadcastEvent, runtimeApi?: BroadcastRuntimeApi): Promise<void> {
  const api = runtimeApi ?? (typeof chrome !== 'undefined' ? chrome.runtime : undefined);
  if (!api || typeof api.sendMessage !== 'function') {
    return;
  }
  try {
    await api.sendMessage(event);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    if (IGNORED_BROADCAST_ERRORS.test(msg)) {
      return;
    }
    console.warn('WukongMind: broadcast failed:', sanitizeErrorMessage(error));
  }
}
