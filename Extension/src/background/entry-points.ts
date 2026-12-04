// Desktop entry points: the keyboard shortcut and the right-click menus.
// Both open the side panel synchronously inside the event (sidePanel.open needs the user gesture), then hand the
// request to the panel through chrome.storage.session (see shared/entry-requests.ts). The panel sends any prompt
// through its normal send path, so every permission rule still applies.
// Layer: background (zero DOM, zero .then() chains).

import { type EntryRequest, type EntryRequestKind, entryRequestKey } from '@/shared/entry-requests';
import { t } from '@/shared/locales/i18n';

export const OPEN_PANEL_COMMAND = 'open-side-panel';

type MenuContext = 'selection' | 'link';
type TabLike = { readonly id?: number; readonly windowId?: number } | undefined;

export interface EntryPointsChromeLike {
  contextMenus?: {
    removeAll: () => Promise<void>;
    create: (props: { id: string; title: string; contexts: [MenuContext] }) => unknown;
    onClicked?: { addListener: (cb: (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void) => void };
  };
  commands?: { onCommand?: { addListener: (cb: (command: string, tab?: chrome.tabs.Tab) => void) => void } };
  sidePanel?: { open?: (options: { tabId?: number; windowId?: number }) => Promise<void> };
  storage?: { session?: { set: (items: Record<string, unknown>) => Promise<void> } };
}

const MENUS: ReadonlyArray<readonly [EntryRequestKind, MenuContext]> = [
  ['ask', 'selection'],
  ['explain', 'selection'],
  ['summarize', 'selection'],
  ['translate', 'selection'],
  ['summarizeLink', 'link']
];

/** Called on install and update: removeAll first so reinstalls and updates never duplicate the menus. */
export async function createEntryMenus(api: EntryPointsChromeLike): Promise<void> {
  if (!api.contextMenus) {
    return;
  }
  await api.contextMenus.removeAll();
  for (const [kind, context] of MENUS) {
    // shortcut: titles use the browser language at install time, not the in-app language; re-create them on locale change if users ask.
    api.contextMenus.create({ id: kind, title: t(`entry.menu.${kind}`), contexts: [context] });
  }
}

function openAndHandOver(api: EntryPointsChromeLike, open: { tabId?: number; windowId?: number }, request: EntryRequest): void {
  // No await before sidePanel.open: it must run in the gesture's turn. A restricted page or closed window only rejects.
  void (async () => {
    try {
      await api.sidePanel?.open?.(open);
    } catch {
      // The panel stays closed; the stored request expires unused.
    }
  })();
  void api.storage?.session?.set({ [entryRequestKey(request.tabId)]: request });
}

export function handleEntryMenuClick(
  api: EntryPointsChromeLike,
  info: Pick<chrome.contextMenus.OnClickData, 'menuItemId' | 'selectionText' | 'linkUrl' | 'pageUrl' | 'frameUrl'>,
  tab: TabLike,
  now: () => number = Date.now
): void {
  const kind = MENUS.find(([id]) => id === info.menuItemId)?.[0];
  const tabId = tab?.id;
  if (!kind || typeof tabId !== 'number' || tabId < 0) {
    return;
  }
  // The page and frame the selection came from: site rules are checked on them when the request is sent.
  const sourceUrls = [info.pageUrl, info.frameUrl].filter((url): url is string => typeof url === 'string' && url !== '');
  const payload =
    kind === 'summarizeLink'
      ? { linkUrl: info.linkUrl ?? '' }
      : { selectionText: info.selectionText ?? '', ...(sourceUrls.length > 0 ? { sourceUrls } : {}) };
  openAndHandOver(api, { tabId }, { tabId, kind, ...payload, createdAt: now() });
}

export function handleEntryCommand(api: EntryPointsChromeLike, command: string, tab: TabLike, now: () => number = Date.now): void {
  if (command !== OPEN_PANEL_COMMAND || typeof tab?.id !== 'number' || typeof tab.windowId !== 'number') {
    return;
  }
  openAndHandOver(api, { windowId: tab.windowId }, { tabId: tab.id, kind: 'focus', createdAt: now() });
}

export function registerEntryPoints(api: EntryPointsChromeLike): void {
  api.contextMenus?.onClicked?.addListener((info, tab) => handleEntryMenuClick(api, info, tab));
  api.commands?.onCommand?.addListener((command, tab) => handleEntryCommand(api, command, tab));
}
