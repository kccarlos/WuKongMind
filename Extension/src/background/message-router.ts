// Prototype-safe MV3 runtime message router, async/await respondAsync helper, and safe broadcast.
// Zero DOM globals, zero .then() chains (chrome-extensions Skill Rule 5).

import { redactUrlQuerySecrets } from '@/shared/safety/audit';
import { skipRedactedValue, URL_SECRET_QUERY_KEYS, WHOLE_REDACTION_MARKER } from '@/shared/safety/redaction-marker';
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
const PARTIAL_URL_SECRET_REGEX = new RegExp(
  String.raw`([?&#](?:${URL_SECRET_QUERY_KEYS})=)${skipRedactedValue(String.raw`[^&#\s"'<>]`)}([^&#\s"'<>]+)`,
  'gi'
);
const COOKIE_HEADER_LINE_REGEX = /\b((?:set-)?cookie)\s*:\s*[^\r\n]+/gi;
const COOKIE_ASSIGN_REGEX = new RegExp(String.raw`\b((?:set-)?cookie)\s*=\s*${skipRedactedValue(String.raw`[^\s,]`)}[^\s,]+`, 'gi');
const AUTH_SCHEME = 'bearer|basic|token|digest|apikey';
// The `=` form right after `?`, `&` or `#` is a URL parameter, left to PARTIAL_URL_SECRET_REGEX.
const AUTH_HEADER_REGEX = new RegExp(
  String.raw`\b(authorization)\s*(?::|(?<![?&#]authorization\s*)=)\s*${skipRedactedValue(String.raw`[^\s;,]`, String.raw`(?:(?:${AUTH_SCHEME})\s+)?`)}(?:(${AUTH_SCHEME})\s+)?[^\s;,]+`,
  'gi'
);
// Markers glued to a token are consumed with it, since `[` is not a token character.
const BEARER_SECRET_REGEX = new RegExp(
  String.raw`\b(Bearer\s+)${skipRedactedValue('[A-Za-z0-9._~+/=-]')}(?:${WHOLE_REDACTION_MARKER})*[A-Za-z0-9._~+/-]+=*`,
  'gi'
);
const API_KEY_HEADER_REGEX = new RegExp(
  String.raw`\b(x-(?:goog-)?api-key)\s*(?::|(?<![?&#]x-(?:goog-)?api-key\s*)=)\s*${skipRedactedValue(String.raw`[^\s;,]`)}[^\s;,]+`,
  'gi'
);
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

/** Routes a content script of this extension may call; every other route is for extension pages only. */
export const CONTENT_SCRIPT_ROUTES: ReadonlySet<string> = new Set(['spaNavigated']);

export type MessageSenderKind = 'extensionPage' | 'contentScript' | 'foreign';

/**
 * Classifies a runtime.onMessage sender. Anything not sent by this extension is `foreign`. Extension pages (side
 * panel, settings, onboarding, offscreen, permission pages) have a `chrome-extension://<id>/` URL; everything else
 * from this extension (content scripts in web pages) is `contentScript`, which page code can influence.
 */
export function classifyMessageSender(
  sender: chrome.runtime.MessageSender | undefined,
  extensionId: string | undefined
): MessageSenderKind {
  if (!sender || typeof sender !== 'object') {
    return 'foreign';
  }
  const id = extensionId ?? sender.id;
  if (!id || sender.id !== id) {
    return 'foreign';
  }
  const extensionOrigin = `chrome-extension://${id}`;
  const url = typeof sender.url === 'string' ? sender.url : '';
  const isExtensionUrl = url === extensionOrigin || url.startsWith(`${extensionOrigin}/`);
  if (isExtensionUrl && (sender.origin === undefined || sender.origin === extensionOrigin)) {
    return 'extensionPage';
  }
  return 'contentScript';
}

export interface MessageRouterOptions {
  /** This extension's id; messages from any other sender id are ignored. Defaults to chrome.runtime.id. */
  readonly extensionId?: string;
  /** Routes content scripts may call. Defaults to CONTENT_SCRIPT_ROUTES. */
  readonly contentScriptRoutes?: ReadonlySet<string>;
}

export function createMessageRouter(routes: MessageRouteMap, options: MessageRouterOptions = {}): RuntimeMessageListener {
  const contentScriptRoutes = options.contentScriptRoutes ?? CONTENT_SCRIPT_ROUTES;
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
    const extensionId = options.extensionId ?? (typeof chrome !== 'undefined' ? chrome.runtime?.id : undefined);
    const senderKind = classifyMessageSender(sender, extensionId);
    if (senderKind === 'foreign') {
      return false;
    }
    if (senderKind === 'contentScript' && !contentScriptRoutes.has(action)) {
      safeSendResponse(sendResponse, { success: false, error: 'This action is not available to web pages.', code: 'FORBIDDEN' });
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
