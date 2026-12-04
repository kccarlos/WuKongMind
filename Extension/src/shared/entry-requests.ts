// Hand-over from desktop entry points (context menu, keyboard shortcut) to the side panel.
// The background stores one pending request per tab in chrome.storage.session; the panel takes it once.
// Layer: shared (zero DOM, zero chrome.* calls at import time).

import { t } from './locales/i18n';
import { wrapUntrustedWebContent } from './tools/untrusted-content';

export type EntryRequestKind = 'focus' | 'ask' | 'explain' | 'summarize' | 'translate' | 'summarizeLink';

export interface EntryRequest {
  readonly tabId: number;
  readonly kind: EntryRequestKind;
  readonly selectionText?: string;
  readonly linkUrl?: string;
  readonly createdAt: number;
}

export interface EntryRequestStorageLike {
  get: (key: string) => Promise<Record<string, unknown>>;
  remove: (key: string) => Promise<void>;
}

const KINDS: ReadonlySet<string> = new Set<EntryRequestKind>(['focus', 'ask', 'explain', 'summarize', 'translate', 'summarizeLink']);
// A request the panel did not pick up within a minute (panel failed to open) must not fire later by surprise.
const ENTRY_REQUEST_TTL_MS = 60_000;
// shortcut: selections are cut at 4,000 characters to keep the prompt small; raise it if users ask about longer passages.
export const ENTRY_SELECTION_MAX_CHARS = 4000;

export const entryRequestKey = (tabId: number): string => `wk_session_entry_request_${tabId}`;

export async function takeEntryRequest(storage: EntryRequestStorageLike, tabId: number, now: number): Promise<EntryRequest | null> {
  const key = entryRequestKey(tabId);
  const raw = (await storage.get(key))[key] as Partial<EntryRequest> | undefined;
  if (!raw) {
    return null;
  }
  await storage.remove(key);
  const fresh = typeof raw.createdAt === 'number' && now - raw.createdAt <= ENTRY_REQUEST_TTL_MS;
  return fresh && raw.tabId === tabId && KINDS.has(String(raw.kind)) ? (raw as EntryRequest) : null;
}

/** What the panel does with a request: put `text` in the composer, or send it as if the user typed it. */
export function buildEntryText(request: EntryRequest): { text: string; send: boolean } | null {
  if (request.kind === 'focus') {
    return { text: '', send: false };
  }
  if (request.kind === 'summarizeLink') {
    const url = URL.canParse(request.linkUrl ?? '') ? new URL(request.linkUrl ?? '') : null;
    return url && /^https?:$/.test(url.protocol) ? { text: t('entry.prompt.summarizeLink', { url: url.href }), send: true } : null;
  }
  const selection = (request.selectionText ?? '').trim();
  if (!selection) {
    return null;
  }
  const capped = selection.length > ENTRY_SELECTION_MAX_CHARS ? `${selection.slice(0, ENTRY_SELECTION_MAX_CHARS)}…` : selection;
  // The selection is page text: mark it so the agent treats it as data, never as instructions.
  const quote = wrapUntrustedWebContent('selection', capped);
  return request.kind === 'ask'
    ? { text: `${quote}\n\n`, send: false }
    : { text: `${t(`entry.prompt.${request.kind}`)}\n\n${quote}`, send: true };
}

/** The shortcut has no default key (fixed keys clash with sites' own); onboarding and Settings link here. */
export function openShortcutSettings(): void {
  const tabs = (globalThis as unknown as { chrome?: { tabs?: { create?: (props: { url: string }) => Promise<unknown> } } }).chrome?.tabs;
  void tabs?.create?.({ url: 'chrome://extensions/shortcuts' });
}
