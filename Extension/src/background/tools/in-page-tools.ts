// F11 In-Page Agent Tools: read_page, run_js, inject_css, wait_for, screenshot, network_log.
// Layer: background (zero DOM globals, zero .then() chains).

import { USER_SCRIPTS_REQUIRED_SUMMARY, buildExtensionsSettingsUrl, isUserScriptsAvailable } from '@/shared/permissions';
import { blockedSiteOf, siteBlockedReason } from '@/shared/tools/action-class';
import { cleanLabelText } from '@/shared/tools/clean-label-text';
import { comparePageSnapshots } from '@/shared/tools/page-feedback';
import { getBuiltInToolDefinition, stableSerializeToolValue } from '@/shared/tools/tool-definitions';
import { redactCookieValues, redactSecrets, TOOL_NOTES } from '@/shared/tools/untrusted-content';
import type {
  AgentImage,
  InjectCssResult,
  NetworkLogEntry,
  PageFeedbackReport,
  PageStateSnapshot,
  ReadPageMode,
  ReadPageResult,
  ToolDefinition,
  ToolNote,
  WaitForResult
} from '@/shared/types';
import type {
  ClickExpect,
  ClickResult,
  PageActionResult,
  PageBridgeRequest,
  PressKeyResult,
  ReactionReceipt,
  ScrollResult,
  SelectOptionResult,
  TypeResult
} from '@/shared/types/messages';
import {
  ASK_USER_STEP_TOOL,
  formatSavedOutputNotice,
  SAVE_TO_PREVIEW_LENGTH,
  TOOL_DECLINED_MESSAGE,
  type ToolExecutionContext,
  type ToolGroupRegistration,
  type ToolHandler,
  type ToolHandlerOutput
} from '../tool-registry';
import { AgentHttpClient } from './http-client';
import {
  abortableDelay,
  assertTabAccessible,
  captureTabSnapshot,
  type ChromeToolsApi,
  ensureNetworkHook,
  isAbortLikeError,
  raceWithSignal,
  resolveChromeToolsApi,
  sendPageBridgeMessage,
  stripDataUrlPrefix,
  uint8ArrayToBase64,
  withAgentMarksHidden
} from './page-bridge-client';
import { buildRunJsWrapper, isPageWorldCspError, RunJsBridge } from './run-js-bridge';

export const MAX_FULL_PAGE_SCREENS = 8;
export const DEFAULT_CAPTURE_PACING_MS = 550;
const RUN_JS_MAX_ARG_BYTES = 512 * 1024;
const RUN_JS_CONFIRM_PREVIEW_CHARS = 600;
const INJECT_CSS_MAX_ARG_BYTES = 512 * 1024;

export interface InPageToolsDeps {
  chrome?: ChromeToolsApi;
  httpClient?: AgentHttpClient;
  runJsBridge?: RunJsBridge;
  fullPageCaptureDelayMs?: number;
}

interface ScrollMetrics {
  scrollWidth: number;
  scrollHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  scrollX: number;
  scrollY: number;
  devicePixelRatio: number;
}

interface ScrollPageGlobal {
  innerWidth?: number;
  innerHeight?: number;
  scrollX?: number;
  scrollY?: number;
  devicePixelRatio?: number;
  scrollTo?: (x: number, y: number) => void;
  document?: {
    documentElement?: { scrollWidth?: number; scrollHeight?: number; clientWidth?: number; clientHeight?: number };
    body?: { scrollWidth?: number; scrollHeight?: number };
  };
}

function requireBuiltInDefinition(name: string): ToolDefinition {
  const def = getBuiltInToolDefinition(name);
  if (!def) {
    throw new Error(`Missing built-in tool definition for '${name}'.`);
  }
  return def;
}

function extractHost(url?: string): string[] {
  if (!url) {
    return [];
  }
  try {
    const parsed = new URL(url);
    return parsed.hostname ? [parsed.hostname.toLowerCase()] : [];
  } catch {
    return [];
  }
}

async function scrubForWorkspaceSave(text: string, urls: readonly string[], ctx: ToolExecutionContext): Promise<string> {
  const secrets = ctx.collectKnownSecrets();
  let scrubbed = redactSecrets(text, secrets, { scrubPatterns: true });
  if (!ctx.limits.agentShareCookieValues) {
    const hosts = new Set<string>();
    if (ctx.pageContext.host) {
      hosts.add(ctx.pageContext.host.toLowerCase());
    }
    for (const url of urls) {
      for (const host of extractHost(url)) {
        hosts.add(host);
      }
    }
    if (hosts.size > 0) {
      try {
        const cookies = await ctx.collectKnownCookies([...hosts]);
        if (cookies.length > 0) {
          scrubbed = redactCookieValues(scrubbed, cookies, false);
        }
      } catch {
        // Proceed with secret-redacted text if cookie lookup fails.
      }
    }
  }
  return scrubbed;
}

// Executed inside page via chrome.scripting.executeScript (no bare window/document globals in SW source).
function readScrollMetricsInPage(): ScrollMetrics {
  const g = globalThis as unknown as ScrollPageGlobal;
  const docEl = g.document?.documentElement;
  const body = g.document?.body;
  const viewportWidth = Math.max(1, Math.round(g.innerWidth ?? docEl?.clientWidth ?? 1280));
  const viewportHeight = Math.max(1, Math.round(g.innerHeight ?? docEl?.clientHeight ?? 720));
  const scrollWidth = Math.max(viewportWidth, Math.round(docEl?.scrollWidth ?? 0), Math.round(body?.scrollWidth ?? 0));
  const scrollHeight = Math.max(viewportHeight, Math.round(docEl?.scrollHeight ?? 0), Math.round(body?.scrollHeight ?? 0));
  return {
    scrollWidth,
    scrollHeight,
    viewportWidth,
    viewportHeight,
    scrollX: Math.round(g.scrollX ?? 0),
    scrollY: Math.round(g.scrollY ?? 0),
    devicePixelRatio: Math.max(1, Number(g.devicePixelRatio ?? 1))
  };
}

function scrollPageToInPage(x: number, y: number): { scrollX: number; scrollY: number } {
  const g = globalThis as unknown as ScrollPageGlobal;
  if (typeof g.scrollTo === 'function') {
    g.scrollTo(x, y);
  }
  return {
    scrollX: Math.round(g.scrollX ?? x),
    scrollY: Math.round(g.scrollY ?? y)
  };
}

function base64ToBlob(base64: string, mediaType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mediaType });
}

async function stitchScreenshotTiles(
  tiles: readonly { image: AgentImage; yOffsetCss: number }[],
  totalHeightCss: number,
  viewportHeightCss: number
): Promise<AgentImage | null> {
  if (tiles.length === 0) {
    return null;
  }
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap !== 'function') {
    return null;
  }

  const bitmaps: Array<{ bitmap: ImageBitmap; yOffsetCss: number }> = [];
  try {
    for (const tile of tiles) {
      const blob = base64ToBlob(tile.image.data, tile.image.mediaType);
      const bitmap = await createImageBitmap(blob);
      bitmaps.push({ bitmap, yOffsetCss: tile.yOffsetCss });
    }
    const first = bitmaps[0]?.bitmap;
    if (!first) {
      return null;
    }
    const scale = first.height / Math.max(1, viewportHeightCss);
    const canvasWidth = first.width;
    const canvasHeight = Math.max(first.height, Math.round(totalHeightCss * scale));
    const canvas = new OffscreenCanvas(canvasWidth, canvasHeight);
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) {
      return null;
    }

    for (const item of bitmaps) {
      const drawY = Math.round(item.yOffsetCss * scale);
      ctx2d.drawImage(item.bitmap, 0, drawY);
    }

    const stitchedBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    const bytes = new Uint8Array(await stitchedBlob.arrayBuffer());
    return {
      mediaType: 'image/jpeg',
      data: uint8ArrayToBase64(bytes)
    };
  } catch {
    return null;
  } finally {
    for (const item of bitmaps) {
      try {
        item.bitmap.close();
      } catch {
        // Ignore bitmap close errors.
      }
    }
  }
}

// The reached line when the page unloaded before the receipt: a url_contains-only expectation is judged on the
// destination URL (as the bridge would have); text and element checks need the new page, so they stay unknown.
function lostReceiptReached(expect: unknown, url: string): string {
  if (!expect || typeof expect !== 'object') {
    return '';
  }
  const { url_contains: urlContains, ...rest } = expect as { url_contains?: unknown };
  const onlyUrl = typeof urlContains === 'string' && urlContains && Object.keys(rest).length === 0;
  return onlyUrl && url.includes(urlContains)
    ? '\nreached: yes (the page navigated to a URL containing it)'
    : '\nreached: unknown; read the page to check';
}

const NO_REFS_YET =
  "Error: UNKNOWN_REF: there is no interactive read of this tab yet. Call read_page with mode 'interactive' first and use a ref from it.";
// Chrome's errors when the page unloads (navigates) before the bridge replies.
const RECEIPT_LOST = /message channel closed|back\/forward cache|receiving end does not exist/i;

const REACTIONS = ['navigation', 'dom', 'focus'];

const STATE_NAMES = ['checked', 'value', 'aria-checked', 'aria-selected', 'aria-expanded'];

// The control's states the action changed, one line each: `checked: yes (was no)`, `value: "wifi" (was "")`. Page text
// is quoted; an unknown name is dropped.
function stateLines(r: ReactionReceipt): string[] {
  const changes = (Array.isArray(r.changed) ? r.changed : []).filter(c => STATE_NAMES.includes(c?.name));
  return changes.map(({ name, now, was }) =>
    name === 'checked'
      ? `checked: ${now === 'yes' ? 'yes' : 'no'} (was ${was === 'yes' ? 'yes' : 'no'})`
      : `${name}: ${JSON.stringify(String(now))} (was ${JSON.stringify(String(was))})`
  );
}

// The state, reacted and reached lines of any action that reports a ReactionReceipt, e.g. ['clicking', 'click']. A
// changed state is a visible reaction; the advice to read before acting again only when nothing changed and `advise`.
function reactionLines(r: ReactionReceipt, [doing, noun]: [string, string], advise = true): string[] {
  const states = stateLines(r);
  const quiet = advise ? ` (it may still be loading; read the page before ${doing} again)` : '';
  const reacted = REACTIONS.includes(r.reacted)
    ? `yes (${r.reacted})`
    : states.length
      ? 'yes (state changed)'
      : `no change seen within 0.5 s${quiet}`;
  const reached = r.reached ? (r.reachedBefore ? `yes (already true before the ${noun})` : 'yes') : `no (${(r.missing ?? []).join(', ')})`;
  return [...states, `reacted: ${reacted}`, ...(r.reached === undefined ? [] : [`reached: ${reached}`])];
}

// The box a label click reached: its type (checkbox or radio only), label and name attribute, quoted page text.
function controlLine(c: ClickResult['control']): string[] {
  if (!c || !['checkbox', 'radio'].includes(c.type)) return [];
  const name = cleanLabelText(c.name, 60);
  return [
    `control: ${c.type} ${JSON.stringify(cleanLabelText(c.label, 60) ?? '')}${name ? `, name ${JSON.stringify(name)}` : ''} (clicked through its label)`
  ];
}

function formatClickReceipt(r: ClickResult): string {
  return [
    'dispatched: yes (pointerdown, mousedown, pointerup, mouseup, click at its centre)',
    ...controlLine(r.control),
    ...reactionLines(r, ['clicking', 'click']),
    ...(r.changedDuringClick ? ['the element is different after the click; read the page again'] : []),
    `url: ${r.url}`
  ].join('\n');
}

// Never repeats the typed text: the field may hold something private the classifier did not recognise.
function formatTypeReceipt(r: TypeResult, submit: boolean): string {
  const read = r.matches
    ? 'filled, read back matches'
    : `read back does not match; the field now holds ${r.readBack === undefined ? '[masked]' : JSON.stringify(r.readBack)}`;
  const cut = r.cut ? `; typed ${r.cut.typed} of ${r.cut.requested} characters: the field takes at most ${r.cut.maxLength}` : '';
  const value = `${read}${cut}`;
  const held = r.notSubmitted ? `Enter was not sent: ${r.notSubmitted}` : 'the page handled Enter itself or the field is not in a form';
  return [
    `dispatched: yes (focus, beforeinput, input, change${submit ? ', Enter' : ''})`,
    `value: ${value}`,
    ...(submit ? [`submitted: ${r.submitted ? 'yes (Enter)' : `no: ${held}`}`] : []),
    `reacted: ${r.reacted === 'none' ? 'no: nothing on the page changed within half a second' : `yes (${r.reacted})`}`,
    `url: ${r.url}`
  ].join('\n');
}

const NOT_KEPT_NEXT = {
  combobox:
    'next: this list belongs to a combobox, whose options often answer keys, not clicks: focus its input (click it), then press_key ArrowDown until the option is highlighted and Enter; or type the text and pick it from the suggestions',
  listbox: 'next: focus the list and use press_key ArrowDown and Enter, or read the page to see what it expects',
  native: 'next: the page changed it back; read the page to see why (another field or a rule may refuse this choice)'
};

// Option text is page text: quoted, so it cannot add receipt lines. A choice the page did not keep is never `selected:`.
function formatSelectReceipt(r: SelectOptionResult): string {
  const selected = r.byValue ? `matched by value; visible text ${JSON.stringify(r.selected)}` : JSON.stringify(r.selected);
  if (!r.matches) {
    const shows = r.now === undefined ? 'no chosen option' : JSON.stringify(r.now);
    const next = r.combobox ? NOT_KEPT_NEXT.combobox : r.now === undefined ? NOT_KEPT_NEXT.listbox : NOT_KEPT_NEXT.native;
    const chosen = `chosen: no; the page did not keep ${selected}; it now shows ${shows}`;
    return [chosen, next, ...reactionLines(r, ['choosing', 'choice'], false), `url: ${r.url}`].join('\n');
  }
  return [`selected: ${selected}`, 'kept: yes', ...reactionLines(r, ['choosing', 'choice'], false), `url: ${r.url}`].join('\n');
}

function formatKeyReceipt(r: PressKeyResult): string {
  const submitted = r.submitted
    ? 'yes (form.requestSubmit(), as a real Enter in a form field does)'
    : `no${r.notSubmitted ? `: ${r.notSubmitted}` : ''}`;
  return [
    `dispatched: yes (${r.events.join(', ')} ${JSON.stringify(r.key)} on <${r.tag}>)`,
    ...(r.key === 'Enter' ? [`submitted: ${submitted}`] : []),
    ...reactionLines(r, ['pressing', 'key press']),
    `url: ${r.url}`
  ].join('\n');
}

function formatHoverReceipt(r: PageActionResult): string {
  const events = 'pointerover, pointerenter, mouseover, mouseenter, pointermove, mousemove';
  return [`dispatched: yes (${events} at its centre)`, `url: ${r.url}`].join('\n');
}

function formatScrollReceipt(r: ScrollResult, ref: unknown): string {
  const screens = (px: number): string => (px / Math.max(1, r.viewport)).toFixed(1);
  const where = r.container ? `on the container (ref ${String(ref)})` : 'on the page';
  const end = r.direction === 'down' ? 'end' : 'top';
  const scrolled =
    r.moved > 0
      ? `${r.direction} ${r.moved} px (${screens(r.moved)} screens) ${where}`
      : `0 px ${r.atEnd ? `(already at the ${end})` : where}`;
  const grew = `yes (elements ${r.elementsBefore} → ${r.elementsAfter}, height ${r.heightBefore} → ${r.heightAfter} px); scroll again for more`;
  const flat =
    "the page itself does not scroll; read_page mode 'interactive' marks containers that do with 'scrolls:'; pass that container's ref";
  return [
    `scrolled: ${scrolled}`,
    ...(r.pageScrolls === false ? [flat] : []),
    `position: ${screens(r.above)} screens above, ${screens(r.below)} below`,
    `reached the ${end}: ${r.atEnd ? 'yes' : 'no'}`,
    `new content: ${r.newContent ? grew : 'none within 1 s'}`,
    `url: ${r.url}`
  ].join('\n');
}

const NO_REFS: ToolHandlerOutput = { content: NO_REFS_YET, summary: 'No interactive read yet', isError: true };

/**
 * `ask_user_step`: the model hands a step to the user. `ToolRegistry.dispatch` shows the Your step card for it and
 * never calls `execute`; reaching it means the registry was bypassed, so it fails closed.
 */
export const askUserStepHandler: ToolHandler = {
  name: ASK_USER_STEP_TOOL,
  group: 'in_page',
  surface: 'text',
  definition: requireBuiltInDefinition(ASK_USER_STEP_TOOL),
  async execute() {
    return { content: 'Error: ask_user_step is handled by WukongMind.', summary: 'Not handed over', isError: true };
  }
};

export function createInPageToolGroup(deps: InPageToolsDeps = {}): ToolGroupRegistration {
  const httpClient = deps.httpClient ?? new AgentHttpClient();
  const runJsBridge = deps.runJsBridge ?? new RunJsBridge();
  const captureDelayMs = deps.fullPageCaptureDelayMs ?? DEFAULT_CAPTURE_PACING_MS;
  // Each tab's ref scope from its last interactive read; a ref from another document then fails closed.
  const refScopes = new Map<number, string>();
  // A navigation already makes old refs stale (a new document has a new scope); a closed tab's entry is dropped.
  // The tab-close listener exists only while a scope is held: a listener wakes the service worker on every tab close.
  const onTabRemoved = (tabId: number): void => {
    refScopes.delete(tabId);
    if (refScopes.size === 0) {
      globalThis.chrome?.tabs?.onRemoved?.removeListener?.(onTabRemoved);
    }
  };
  const setRefScope = (tabId: number, scope: string): void => {
    if (refScopes.size === 0) {
      globalThis.chrome?.tabs?.onRemoved?.addListener(onTabRemoved);
    }
    refScopes.set(tabId, scope);
  };

  const readPageHandler: ToolHandler = {
    name: 'read_page',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('read_page'),
    async execute(args, ctx) {
      if (ctx.tabId === undefined) {
        return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
      }
      const api = resolveChromeToolsApi(deps.chrome);
      const mode = (typeof args.mode === 'string' ? args.mode : 'structure') as ReadPageMode;
      const selector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined;
      const maxChars = typeof args.max_length === 'number' ? Math.trunc(args.max_length) : undefined;
      const saveTo = typeof args.save_to === 'string' && args.save_to.trim() ? args.save_to.trim() : undefined;

      const result = await sendPageBridgeMessage<ReadPageResult>(
        ctx.tabId,
        {
          action: 'pageBridge.readPage',
          payload: {
            mode,
            ...(selector ? { selector } : {}),
            ...(maxChars !== undefined ? { maxChars } : {})
          }
        },
        api,
        ctx.signal
      );

      const touchedUrls = result.url ? [result.url] : [];
      const summary = `${result.content.length} chars (${result.mode})`;
      if (result.refScope) {
        setRefScope(ctx.tabId, result.refScope);
      }

      // The tab may have reached a blocked site since the registry's check: never save it to the workspace.
      const blocked = blockedSiteOf(touchedUrls, ctx.limits.siteRules);
      if (saveTo && blocked !== undefined) {
        return { content: `Error: ${siteBlockedReason(blocked)}`, summary: `Blocked on ${blocked}`, isError: true, touchedUrls };
      }

      if (saveTo) {
        const scrubbed = await scrubForWorkspaceSave(result.content, touchedUrls, ctx);
        const written = await ctx.workspace.writeFile(saveTo, scrubbed, { mode: 'overwrite' });
        return {
          content: formatSavedOutputNotice(written.path, scrubbed, SAVE_TO_PREVIEW_LENGTH),
          summary: `${summary} (saved to ${written.path})`,
          savedPath: written.path,
          touchedUrls
        };
      }

      return {
        content: result.content,
        summary,
        touchedUrls
      };
    }
  };

  // The refs given in `refs` with the tab's scope from its last interactive read; undefined when there was none.
  function withScope(ctx: ToolExecutionContext, refs: Record<string, unknown>): Record<string, unknown> | undefined {
    const given = Object.fromEntries(Object.entries(refs).filter(([, value]) => value !== undefined));
    if (Object.keys(given).length === 0) {
      return {};
    }
    // Without a tab, runPageAction says so.
    const scope = ctx.tabId === undefined ? '' : refScopes.get(ctx.tabId);
    return scope === undefined ? undefined : { ...given, scope };
  }

  // The element as the page describes it for the permission check. '' makes the action fail closed in the page: the
  // ref is stale, or '' is not the element (TARGET_CHANGED).
  async function describeOnPage(ctx: ToolExecutionContext, payload: Record<string, unknown> | undefined): Promise<string> {
    if (ctx.tabId === undefined || payload === undefined) {
      return '';
    }
    try {
      const api = resolveChromeToolsApi(deps.chrome);
      return await sendPageBridgeMessage<string>(ctx.tabId, { action: 'pageBridge.describeRef', payload }, api, ctx.signal);
    } catch (error: unknown) {
      if (isAbortLikeError(error, ctx.signal)) {
        throw error;
      }
      return '';
    }
  }

  // The element's role and short name for the Ask card; nothing (a generic card) when the page cannot say.
  async function labelOnPage(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>
  ): Promise<{ role?: string; name?: string; alias?: string; unseen?: boolean; secret?: boolean } | undefined> {
    const refs = withScope(ctx, { ref: args.ref });
    if (ctx.tabId === undefined || refs === undefined) {
      return undefined;
    }
    try {
      const api = resolveChromeToolsApi(deps.chrome);
      return await sendPageBridgeMessage<{ role?: string; name?: string; alias?: string; unseen?: boolean; secret?: boolean }>(
        ctx.tabId,
        { action: 'pageBridge.labelRef', payload: refs },
        api,
        ctx.signal
      );
    } catch (error: unknown) {
      if (isAbortLikeError(error, ctx.signal)) {
        throw error;
      }
      return undefined;
    }
  }

  // Sends one action to the page bridge and returns its receipt, or its typed error, as text.
  async function runPageAction<T extends PageActionResult>(
    ctx: ToolExecutionContext,
    request: PageBridgeRequest | undefined,
    [verb, noun]: [string, string],
    format: (result: T) => string,
    reacts = false
  ): Promise<ToolHandlerOutput> {
    if (ctx.tabId === undefined) {
      return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
    }
    if (!request) {
      return NO_REFS;
    }
    const api = resolveChromeToolsApi(deps.chrome);
    // A navigation already pending before a watched action may unload the page whether or not it was sent.
    const pendingBefore = reacts ? (await api?.tabs?.get?.(ctx.tabId))?.pendingUrl : undefined;
    try {
      const result = await sendPageBridgeMessage<T>(ctx.tabId, request, api, ctx.signal);
      // A navigation the action started may not have committed: its destination counts as touched (blocked-site check).
      const next = (await api?.tabs?.get?.(ctx.tabId))?.pendingUrl;
      const content = `${format(result)}${next ? `\nnavigating to: ${next}` : ''}`;
      const reacted = (result as Partial<ReactionReceipt>).reacted;
      // The step row shows how the page reacted; with no visible reaction just the verb ("Typed (none)" read as nothing typed).
      const state = stateLines(result as unknown as ReactionReceipt).length > 0;
      const shown = reacted && REACTIONS.includes(reacted) ? reacted : state ? 'state' : '';
      const notKept = (result as Partial<SelectOptionResult>).matches === false && 'selected' in result;
      const summary = notKept ? 'Not chosen' : shown ? `${verb} (${shown})` : verb;
      return { content, summary, touchedUrls: [result.url, ...(next ? [next] : [])] };
    } catch (error: unknown) {
      if (isAbortLikeError(error, ctx.signal)) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (RECEIPT_LOST.test(message)) {
        const tab = await api?.tabs?.get?.(ctx.tabId);
        const url = tab?.pendingUrl ?? tab?.url ?? '';
        const why = pendingBefore
          ? `the page was already navigating before the ${noun.toLowerCase()}`
          : 'the page navigated away before the receipt came back';
        const expected = lostReceiptReached((request.payload as { expect?: unknown } | undefined)?.expect, url);
        const lines = reacts ? `dispatched: unknown\nreacted: unknown (${why})${expected}` : `dispatched: unknown (${why})`;
        return { content: `${lines}\nurl: ${url}`, summary: `${verb} (navigation)`, touchedUrls: url ? [url] : [] };
      }
      const code = (error as { code?: unknown }).code;
      const typed = typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : '';
      return { content: `Error: ${typed ? `${typed}: ` : ''}${message}`, summary: typed || `${noun} failed`, isError: true };
    }
  }

  const clickHandler: ToolHandler = {
    name: 'click',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('click'),
    describeLabel: (args, ctx) => labelOnPage(ctx, args),
    describeTarget: (args, ctx) => describeOnPage(ctx, withScope(ctx, { ref: args.ref })),
    async execute(args, ctx) {
      const refs = withScope(ctx, { ref: args.ref });
      // The schema types expect; only non-empty strings and element_gone: true are passed on.
      const entries = Object.entries(args.expect ?? {}).filter(([key, value]) =>
        key === 'element_gone' ? value === true : typeof value === 'string' && value
      );
      const expect = entries.length > 0 ? { expect: Object.fromEntries(entries) as ClickExpect } : {};
      const payload = refs && { ...refs, target: ctx.actionTarget ?? '', ...expect };
      const request = payload && ({ action: 'pageBridge.click', payload } as const);
      return runPageAction<ClickResult>(ctx, request, ['Clicked', 'Click'], formatClickReceipt, true);
    }
  };

  const pressKeyHandler: ToolHandler = {
    name: 'press_key',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('press_key'),
    describeLabel: (args, ctx) => labelOnPage(ctx, args),
    // Without a ref the focused element is judged; for Enter, with the form it would submit.
    describeTarget: (args, ctx) => {
      const refs = withScope(ctx, { ref: args.ref });
      return describeOnPage(ctx, refs && { ...refs, submit: args.key === 'Enter' });
    },
    async execute(args, ctx) {
      const refs = withScope(ctx, { ref: args.ref });
      const modifiers = args.modifiers === undefined ? {} : { modifiers: args.modifiers };
      const payload = refs && { ...refs, key: args.key, target: ctx.actionTarget ?? '', ...modifiers };
      const request = payload && ({ action: 'pageBridge.pressKey', payload } as const);
      return runPageAction<PressKeyResult>(ctx, request, ['Pressed', 'Key press'], formatKeyReceipt, true);
    }
  };

  const typeHandler: ToolHandler = {
    name: 'type',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('type'),
    describeLabel: (args, ctx) => labelOnPage(ctx, args),
    // With submit, the field is judged with the form Enter would submit; type asks for the bridge's private-field verdict.
    describeTarget: (args, ctx) => {
      const refs = withScope(ctx, { ref: args.ref });
      return describeOnPage(ctx, refs && { ...refs, submit: args.submit === true, type: true });
    },
    async execute(args, ctx) {
      const refs = withScope(ctx, { ref: args.ref });
      const options = { ...(args.clear === true ? { clear: true } : {}), ...(args.submit === true ? { submit: true } : {}) };
      const payload = refs && { ...refs, text: args.text, target: ctx.actionTarget ?? '', ...options };
      const request = payload && ({ action: 'pageBridge.type', payload } as const);
      const format = (r: TypeResult): string => formatTypeReceipt(r, args.submit === true);
      return runPageAction<TypeResult>(ctx, request, ['Typed', 'Typing'], format);
    }
  };

  const selectOptionHandler: ToolHandler = {
    name: 'select_option',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('select_option'),
    describeLabel: (args, ctx) => labelOnPage(ctx, args),
    // Judged as type is with submit (pages often submit on change): with its form and the bridge's private-field verdict.
    describeTarget: (args, ctx) => {
      const refs = withScope(ctx, { ref: args.ref });
      return describeOnPage(ctx, refs && { ...refs, submit: true, type: true });
    },
    async execute(args, ctx) {
      const refs = withScope(ctx, { ref: args.ref });
      const payload = refs && { ...refs, target: ctx.actionTarget ?? '', option: args.option };
      const request = payload && ({ action: 'pageBridge.selectOption', payload } as const);
      return runPageAction<SelectOptionResult>(ctx, request, ['Selected', 'Selection'], formatSelectReceipt, true);
    }
  };

  const hoverHandler: ToolHandler = {
    name: 'hover',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('hover'),
    async execute(args, ctx) {
      const refs = withScope(ctx, { ref: args.ref }) as { ref: unknown; scope: string } | undefined;
      const request = refs && ({ action: 'pageBridge.hover', payload: refs } as const);
      return runPageAction<PageActionResult>(ctx, request, ['Hovered', 'Hover'], formatHoverReceipt);
    }
  };

  // A read: no ref scrolls the page, so no interactive read is needed first.
  const scrollHandler: ToolHandler = {
    name: 'scroll',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('scroll'),
    async execute(args, ctx) {
      const refs = withScope(ctx, { ref: args.ref });
      const amount = typeof args.amount === 'string' ? args.amount : 'page';
      const direction = amount === 'to_end' ? 'down' : amount === 'to_top' ? 'up' : args.direction;
      const request = refs && ({ action: 'pageBridge.scroll', payload: { ...refs, direction: args.direction, amount } } as const);
      let grew = false;
      const format = (r: ScrollResult): string => {
        grew = r.newContent;
        return formatScrollReceipt(r, args.ref);
      };
      const out = await runPageAction<ScrollResult>(ctx, request, [`Scrolled ${String(direction)}`, 'Scroll'], format);
      return grew ? { ...out, summary: `${out.summary} (new content)` } : out;
    }
  };

  const refActionHandlers = [clickHandler, typeHandler, selectOptionHandler, pressKeyHandler, hoverHandler, scrollHandler];

  const runJsHandler: ToolHandler = {
    name: 'run_js',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('run_js'),
    capturesPageFeedback: true,
    maxArgumentBytes: RUN_JS_MAX_ARG_BYTES,
    ownsWriteConfirmation: true,
    async execute(args, ctx) {
      const rawCode = typeof args.code === 'string' ? args.code : '';
      if (rawCode.trim().length === 0) {
        return {
          content: "Error: Invalid arguments for 'run_js': code must not be empty or whitespace-only.",
          summary: 'Empty code',
          isError: true
        };
      }
      if (ctx.tabId === undefined) {
        return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
      }

      const api = resolveChromeToolsApi(deps.chrome);
      const tab = await assertTabAccessible(ctx.tabId, api);
      const tabUrl = tab.url ?? ctx.pageContext.url ?? '';

      const available = await isUserScriptsAvailable(api);
      if (!available || !api?.userScripts?.execute) {
        const settingsUrl = buildExtensionsSettingsUrl(api?.runtime?.id);
        return {
          content: `Error: User scripts are not enabled in Chrome. Open ${settingsUrl} and turn on "Allow User Scripts" so WukongMind can run JavaScript safely on pages.`,
          summary: USER_SCRIPTS_REQUIRED_SUMMARY,
          isError: true,
          touchedUrls: tabUrl ? [tabUrl] : []
        };
      }

      // Exfiltration guard: page-injected instructions could make the agent read another tab or site and then run code
      // here that sends it away (navigation, forms, images, or any network call in the page world). In both modes, ask
      // before running code once the task has read anything beyond this tab's site. One card also covers Ask mode writes.
      const readBeyond = Boolean(tabUrl && ctx.hasReadContentBeyond?.({ tabId: ctx.tabId, url: tabUrl }));
      if (readBeyond || ctx.writeDecision !== 'go') {
        let targetHost = tabUrl;
        try {
          targetHost = new URL(tabUrl).host || tabUrl;
        } catch {
          // Keep the raw URL in the prompt.
        }
        const allowed = await ctx.askConfirmation({
          kind: 'write',
          toolName: 'run_js',
          title: readBeyond
            ? `Run JavaScript on ${targetHost}? This task has read content from another tab or site.`
            : `Run JavaScript on ${targetHost}? It may change something on the page.`,
          detail: rawCode.length > RUN_JS_CONFIRM_PREVIEW_CHARS ? `${rawCode.slice(0, RUN_JS_CONFIRM_PREVIEW_CHARS)}…` : rawCode,
          ...(tabUrl ? { pageUrl: tabUrl, targetUrl: tabUrl } : {})
        });
        if (!allowed) {
          return {
            content: TOOL_DECLINED_MESSAGE,
            summary: TOOL_DECLINED_MESSAGE,
            isError: true,
            declined: true,
            touchedUrls: tabUrl ? [tabUrl] : []
          };
        }
      }

      const environment = args.environment === 'page' ? 'page' : 'isolated';
      const timeoutSeconds = typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? args.timeout : 10;
      const timeoutMs = Math.max(100, Math.round(timeoutSeconds * 1000));
      const saveTo = typeof args.save_to === 'string' && args.save_to.trim() ? args.save_to.trim() : undefined;

      let fallbackBefore: PageStateSnapshot | null = null;
      if (!ctx.capturePageSnapshot) {
        fallbackBefore = await captureTabSnapshot(ctx.tabId, api);
      }

      let sessionToken: string | undefined;
      let sessionTouchedUrls: string[] = [];
      let isolatedWorld: { worldId: string; release: () => void } | undefined;

      if (environment === 'isolated') {
        isolatedWorld = await runJsBridge.acquireWorld(api.userScripts, tabUrl);
        const session = runJsBridge.createSession({
          tabId: ctx.tabId,
          taskId: ctx.taskId,
          pageUrl: tabUrl,
          // In Auto, wukong.fetch reaches another site only after the user allowed this run_js (eval finding 3).
          confirmBeforeWrites: ctx.limits.agentMode !== 'auto' || ctx.writeDecision === 'go',
          siteRules: ctx.limits.siteRules,
          shareCookieValues: ctx.limits.agentShareCookieValues,
          workspace: ctx.workspace,
          httpClient,
          recordAudit: entry => ctx.recordAudit(entry),
          collectKnownSecrets: () => ctx.collectKnownSecrets(),
          collectKnownCookies: hosts => ctx.collectKnownCookies(hosts),
          signal: ctx.signal
        });
        sessionToken = session.token;
        sessionTouchedUrls = session.touchedUrls;
      }

      const wrapped = buildRunJsWrapper(rawCode, sessionToken ? { token: sessionToken } : {});
      let injectionResults: Array<{ frameId?: number; result?: unknown; error?: string }>;
      try {
        await ctx.noteStarted?.();
        const execPromise =
          environment === 'isolated'
            ? api.userScripts.execute({
                target: { tabId: ctx.tabId },
                world: 'USER_SCRIPT',
                worldId: isolatedWorld?.worldId,
                js: [{ code: wrapped }]
              })
            : api.userScripts.execute({
                target: { tabId: ctx.tabId },
                world: 'MAIN',
                js: [{ code: wrapped }]
              });

        injectionResults = await raceWithSignal(execPromise, ctx.signal, timeoutMs);
      } catch (error: unknown) {
        if (isAbortLikeError(error, ctx.signal)) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        const notes: ToolNote[] = isPageWorldCspError(message, environment) ? [TOOL_NOTES.pageWorldCSP()] : [];
        const touchedUrls = [...new Set([tabUrl, ...sessionTouchedUrls].filter(Boolean))];
        let fallbackFeedback: PageFeedbackReport | undefined;
        if (fallbackBefore !== null) {
          const fallbackAfter = await captureTabSnapshot(ctx.tabId, api);
          fallbackFeedback = comparePageSnapshots(fallbackBefore, fallbackAfter);
        }
        return {
          content: `Error: ${message}`,
          summary: message.slice(0, 120),
          isError: true,
          ...(notes.length > 0 ? { notes } : {}),
          ...(fallbackFeedback ? { pageFeedback: fallbackFeedback } : {}),
          touchedUrls
        };
      } finally {
        if (sessionToken) {
          runJsBridge.disposeSession(sessionToken);
        }
        isolatedWorld?.release();
      }

      const touchedUrls = [...new Set([tabUrl, ...sessionTouchedUrls].filter(Boolean))];
      let fallbackFeedback: PageFeedbackReport | undefined;
      if (fallbackBefore !== null) {
        const fallbackAfter = await captureTabSnapshot(ctx.tabId, api);
        fallbackFeedback = comparePageSnapshots(fallbackBefore, fallbackAfter);
      }

      const first = injectionResults[0];
      if (!first) {
        return {
          content: 'Error: Script execution returned no result.',
          summary: 'No execution result',
          isError: true,
          ...(fallbackFeedback ? { pageFeedback: fallbackFeedback } : {}),
          touchedUrls
        };
      }

      if (first.error) {
        const notes: ToolNote[] = isPageWorldCspError(first.error, environment) ? [TOOL_NOTES.pageWorldCSP()] : [];
        return {
          content: `Error: ${first.error}`,
          summary: first.error.slice(0, 120),
          isError: true,
          ...(notes.length > 0 ? { notes } : {}),
          ...(fallbackFeedback ? { pageFeedback: fallbackFeedback } : {}),
          touchedUrls
        };
      }

      const payload = first.result as
        | { ok?: boolean; isString?: boolean; valueJson?: string; error?: string; consoleLines?: string[] }
        | undefined;

      const consoleLines = Array.isArray(payload?.consoleLines)
        ? payload.consoleLines.filter((line): line is string => typeof line === 'string')
        : [];
      const consoleBlock = consoleLines.length > 0 ? `\n\nConsole:\n${consoleLines.join('\n')}` : '';

      if (payload?.ok !== true) {
        const errMsg = payload?.error ?? 'Script execution failed.';
        const notes: ToolNote[] = isPageWorldCspError(errMsg, environment) ? [TOOL_NOTES.pageWorldCSP()] : [];
        return {
          content: `Error: ${errMsg}${consoleBlock}`,
          summary: errMsg.slice(0, 120),
          isError: true,
          ...(notes.length > 0 ? { notes } : {}),
          ...(fallbackFeedback ? { pageFeedback: fallbackFeedback } : {}),
          touchedUrls
        };
      }

      const valueDisplay = typeof payload.valueJson === 'string' ? payload.valueJson : 'undefined';

      if (saveTo) {
        let rawSaveText = valueDisplay;
        if (payload.isString === true) {
          try {
            const parsed = JSON.parse(valueDisplay) as unknown;
            if (typeof parsed === 'string') {
              rawSaveText = parsed;
            }
          } catch {
            // Keep raw valueDisplay if JSON parse fails.
          }
        }
        const scrubbed = await scrubForWorkspaceSave(rawSaveText, touchedUrls, ctx);
        const written = await ctx.workspace.writeFile(saveTo, scrubbed, { mode: 'overwrite' });
        const notice = formatSavedOutputNotice(written.path, scrubbed, SAVE_TO_PREVIEW_LENGTH);
        return {
          content: `${notice}${consoleBlock}`,
          summary: `saved to ${written.path}`,
          savedPath: written.path,
          ...(fallbackFeedback ? { pageFeedback: fallbackFeedback } : {}),
          touchedUrls
        };
      }

      return {
        content: `${valueDisplay}${consoleBlock}`,
        summary: environment === 'page' ? 'Ran JS (page world)' : 'Ran JS (isolated)',
        ...(fallbackFeedback ? { pageFeedback: fallbackFeedback } : {}),
        touchedUrls
      };
    }
  };

  const injectCssHandler: ToolHandler = {
    name: 'inject_css',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('inject_css'),
    capturesPageFeedback: true,
    maxArgumentBytes: INJECT_CSS_MAX_ARG_BYTES,
    async execute(args, ctx) {
      const css = typeof args.css === 'string' ? args.css : '';
      if (css.trim().length === 0) {
        return {
          content: "Error: Invalid arguments for 'inject_css': css must not be empty or whitespace-only.",
          summary: 'Empty CSS',
          isError: true
        };
      }
      if (ctx.tabId === undefined) {
        return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
      }

      const api = resolveChromeToolsApi(deps.chrome);
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;

      let fallbackBefore: PageStateSnapshot | null = null;
      if (!ctx.capturePageSnapshot) {
        fallbackBefore = await captureTabSnapshot(ctx.tabId, api);
      }

      const res = await sendPageBridgeMessage<InjectCssResult>(
        ctx.tabId,
        {
          action: 'pageBridge.injectCss',
          payload: {
            css,
            ...(id ? { id } : {})
          }
        },
        api,
        ctx.signal
      );

      let fallbackFeedback: PageFeedbackReport | undefined;
      if (fallbackBefore !== null) {
        const fallbackAfter = await captureTabSnapshot(ctx.tabId, api);
        fallbackFeedback = comparePageSnapshots(fallbackBefore, fallbackAfter);
      }

      const rootLabel = res.appliedRootCount === 1 ? '1 root' : `${res.appliedRootCount} roots`;
      return {
        content: `Applied stylesheet '${res.id}' across ${rootLabel} via ${res.method}.`,
        summary: `Applied '${res.id}' (${css.length} chars)`,
        ...(fallbackFeedback ? { pageFeedback: fallbackFeedback } : {})
      };
    }
  };

  const waitForHandler: ToolHandler = {
    name: 'wait_for',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('wait_for'),
    async execute(args, ctx) {
      const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
      const ms = typeof args.ms === 'number' && Number.isFinite(args.ms) ? Math.trunc(args.ms) : undefined;

      if (!selector && (ms === undefined || ms <= 0)) {
        return {
          content: "Error: Invalid arguments for 'wait_for': provide a non-empty 'selector' or a positive 'ms' duration.",
          summary: 'Missing selector or ms',
          isError: true
        };
      }

      // Pure delay mode: abort-aware timer directly in Service Worker.
      if (!selector && ms !== undefined) {
        const elapsed = await abortableDelay(ms, ctx.signal);
        return {
          content: `Waited ${elapsed} ms.`,
          summary: `Waited ${elapsed} ms`
        };
      }

      if (ctx.tabId === undefined) {
        return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
      }

      const api = resolveChromeToolsApi(deps.chrome);
      const timeoutMs = ms ?? 5_000;
      const result = await sendPageBridgeMessage<WaitForResult>(
        ctx.tabId,
        {
          action: 'pageBridge.waitFor',
          payload: {
            selector,
            timeoutMs
          }
        },
        api,
        ctx.signal
      );

      if (result.matched) {
        return {
          content: `Matched selector '${selector}' after ${result.elapsedMs} ms.`,
          summary: `Matched '${selector}'`
        };
      }

      return {
        content: stableSerializeToolValue({
          elapsedMs: result.elapsedMs,
          matched: false,
          message: `Timeout after ${result.elapsedMs} ms: selector '${selector}' not found.`,
          selector,
          timedOut: true
        }),
        summary: `Timed out waiting for '${selector}'`,
        isError: true
      };
    }
  };

  const screenshotHandler: ToolHandler = {
    name: 'screenshot',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('screenshot'),
    isVisible(visCtx) {
      return visCtx.supportsImageInput;
    },
    async execute(args, ctx) {
      if (!ctx.supportsImageInput) {
        return {
          content: 'Error: The active AI model does not support image input.',
          summary: 'Image input not supported',
          isError: true
        };
      }
      if (ctx.tabId === undefined) {
        return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
      }

      const api = resolveChromeToolsApi(deps.chrome);
      const area = args.area === 'full_page' ? 'full_page' : 'visible';
      const tab = await assertTabAccessible(ctx.tabId, api);
      const tabUrl = tab.url ?? ctx.pageContext.url ?? '';

      let temporarilyActivated = false;
      let previousActiveTabId: number | undefined;

      const ensureTargetTabActiveForCapture = async (): Promise<void> => {
        if (tab.active || temporarilyActivated) {
          return;
        }
        if (!api?.tabs?.update || ctx.tabId === undefined) {
          return;
        }
        if (ctx.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        try {
          if (api.tabs.query) {
            const activeTabs = await api.tabs.query(
              tab.windowId !== undefined ? { windowId: tab.windowId, active: true } : { active: true, lastFocusedWindow: true }
            );
            const activeTab = activeTabs.find(t => typeof t.id === 'number' && t.id !== ctx.tabId);
            previousActiveTabId = activeTab?.id;
          }
          await api.tabs.update(ctx.tabId, { active: true });
          temporarilyActivated = true;
        } catch {
          temporarilyActivated = false;
          previousActiveTabId = undefined;
        }
        if (temporarilyActivated) {
          await abortableDelay(120, ctx.signal);
        }
      };

      const captureSingleVisible = async (): Promise<AgentImage> => {
        if (ctx.captureScreenshot && !temporarilyActivated) {
          const img = await ctx.captureScreenshot();
          if (img) {
            return img;
          }
        }
        if (!tab.active && !temporarilyActivated) {
          await ensureTargetTabActiveForCapture();
        }
        if (!tab.active && !temporarilyActivated) {
          throw new Error('Cannot capture screenshot because the target tab is not currently visible (active in its window).');
        }
        if (!api?.tabs?.captureVisibleTab) {
          throw new Error('Browser screenshot capture API is unavailable.');
        }
        const dataUrl = await withAgentMarksHidden(ctx.tabId, api, () =>
          api.tabs?.captureVisibleTab?.(tab.windowId, { format: 'jpeg', quality: 80 })
        );
        if (typeof dataUrl !== 'string' || !dataUrl.trim()) {
          throw new Error('Screenshot capture returned empty image data.');
        }
        const parsed = stripDataUrlPrefix(dataUrl);
        return {
          mediaType: parsed.mediaType || 'image/jpeg',
          data: parsed.data
        };
      };

      try {
        if (area === 'visible') {
          const image = await captureSingleVisible();
          return {
            content: `Screenshot of ${tabUrl}, visible`,
            summary: 'Captured visible screenshot',
            images: [image],
            touchedUrls: tabUrl ? [tabUrl] : []
          };
        }

        // Full-page capture: query metrics, scroll up to 8 screens, stitch, and always restore scroll position.
        if (!api?.scripting?.executeScript) {
          const fallback = await captureSingleVisible();
          return {
            content: `Screenshot of ${tabUrl}, visible (full-page capture unavailable without scripting API)`,
            summary: 'Captured visible screenshot',
            images: [fallback],
            touchedUrls: tabUrl ? [tabUrl] : []
          };
        }

        const metricsRun = await api.scripting.executeScript({
          target: { tabId: ctx.tabId },
          func: readScrollMetricsInPage
        });
        const metrics = metricsRun[0]?.result as ScrollMetrics | undefined;
        if (!metrics || metrics.scrollHeight <= metrics.viewportHeight) {
          const image = await captureSingleVisible();
          return {
            content: `Screenshot of ${tabUrl}, ${metrics?.viewportWidth ?? 0}×${metrics?.viewportHeight ?? 0} pt, full page`,
            summary: 'Captured full-page screenshot',
            images: [image],
            touchedUrls: tabUrl ? [tabUrl] : []
          };
        }

        const maxHeight = metrics.viewportHeight * MAX_FULL_PAGE_SCREENS;
        const wasCapped = metrics.scrollHeight > maxHeight;
        const targetHeight = Math.min(metrics.scrollHeight, maxHeight);
        const offsets: number[] = [];
        for (let y = 0; y < targetHeight; y += metrics.viewportHeight) {
          offsets.push(y);
          if (offsets.length >= MAX_FULL_PAGE_SCREENS) {
            break;
          }
        }

        const tiles: Array<{ image: AgentImage; yOffsetCss: number }> = [];
        let lastActualY = -1;
        try {
          for (let i = 0; i < offsets.length; i += 1) {
            if (ctx.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            const y = offsets[i] ?? 0;
            const scrollRun = await api.scripting.executeScript({
              target: { tabId: ctx.tabId },
              func: scrollPageToInPage as (...fnArgs: unknown[]) => unknown,
              args: [metrics.scrollX, y]
            });
            const scrollRes = scrollRun[0]?.result as { scrollX?: number; scrollY?: number } | undefined;
            const actualY =
              typeof scrollRes?.scrollY === 'number' && Number.isFinite(scrollRes.scrollY) ? Math.max(0, Math.round(scrollRes.scrollY)) : y;
            if (i > 0 && actualY <= lastActualY) {
              break;
            }
            if (i > 0 && captureDelayMs > 0) {
              await abortableDelay(captureDelayMs, ctx.signal);
            }
            const tileImage = await captureSingleVisible();
            tiles.push({ image: tileImage, yOffsetCss: actualY });
            lastActualY = actualY;
          }
        } finally {
          try {
            await api.scripting.executeScript({
              target: { tabId: ctx.tabId },
              func: scrollPageToInPage as (...fnArgs: unknown[]) => unknown,
              args: [metrics.scrollX, metrics.scrollY]
            });
          } catch {
            // Best-effort scroll restoration if tab navigated or closed.
          }
        }

        const stitched = await stitchScreenshotTiles(tiles, targetHeight, metrics.viewportHeight);
        const finalImage = stitched ?? tiles[0]?.image;
        if (!finalImage) {
          return {
            content: 'Error: Failed to capture any screenshot tiles.',
            summary: 'Screenshot failed',
            isError: true,
            touchedUrls: tabUrl ? [tabUrl] : []
          };
        }

        const capNote = wasCapped ? ` (capped at ${MAX_FULL_PAGE_SCREENS} screen heights)` : '';
        const stitchNote = stitched ? '' : ' (returned top viewport frame; canvas stitching unavailable)';
        return {
          content: `Screenshot of ${tabUrl}, ${metrics.viewportWidth}×${targetHeight} pt, full page${capNote}${stitchNote}`,
          summary: wasCapped ? 'Captured full-page screenshot (capped)' : 'Captured full-page screenshot',
          images: [finalImage],
          touchedUrls: tabUrl ? [tabUrl] : []
        };
      } finally {
        if (temporarilyActivated && previousActiveTabId !== undefined && api?.tabs?.update) {
          try {
            await api.tabs.update(previousActiveTabId, { active: true });
          } catch {
            // Best-effort restoration of previously active tab.
          }
        }
      }
    }
  };

  const networkLogHandler: ToolHandler = {
    name: 'network_log',
    group: 'in_page',
    surface: 'text',
    definition: requireBuiltInDefinition('network_log'),
    async execute(args, ctx) {
      if (ctx.tabId === undefined) {
        return { content: 'Error: No active browser tab is attached to this task.', summary: 'No active tab', isError: true };
      }

      const api = resolveChromeToolsApi(deps.chrome);
      const urlFilter = typeof args.url_filter === 'string' && args.url_filter.trim() ? args.url_filter.trim() : undefined;
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.min(200, Math.max(1, Math.trunc(args.limit))) : 50;
      const includeBodies = args.include_bodies === true;

      const queryPayload = {
        ...(urlFilter ? { urlFilter } : {}),
        limit,
        includeBodies
      };

      let response = await sendPageBridgeMessage<{ entries: NetworkLogEntry[]; available: boolean }>(
        ctx.tabId,
        { action: 'pageBridge.networkLog', payload: queryPayload },
        api,
        ctx.signal
      );

      let newlyAttached = false;
      if (!response.available) {
        await ensureNetworkHook(ctx.tabId, api);
        newlyAttached = true;
        response = await sendPageBridgeMessage<{ entries: NetworkLogEntry[]; available: boolean }>(
          ctx.tabId,
          { action: 'pageBridge.networkLog', payload: queryPayload },
          api,
          ctx.signal
        );
      }

      const entries = Array.isArray(response.entries) ? response.entries.slice(0, limit) : [];
      const touchedUrls = entries.map(e => e.url).filter(u => typeof u === 'string' && /^https?:\/\//i.test(u));

      if (entries.length === 0) {
        if (newlyAttached) {
          return {
            content:
              'Network capture is now attached to this page (0 requests recorded so far). Requests made before this call were not recorded because WukongMind records network traffic from page load only in Developer Mode; fetch/XHR traffic from now on will be captured. Trigger the traffic again on this page, then call network_log to inspect it.',
            summary: '0 (hook attached)',
            touchedUrls
          };
        }
        return {
          content: urlFilter ? `No network requests matching "${urlFilter}".` : 'No network requests recorded on this page yet.',
          summary: '0 requests',
          touchedUrls
        };
      }

      const lines = entries.map(entry => JSON.stringify(entry));
      return {
        content: lines.join('\n'),
        summary: `${entries.length} ${entries.length === 1 ? 'request' : 'requests'}`,
        touchedUrls
      };
    }
  };

  return {
    id: 'in_page',
    handlers: [
      readPageHandler,
      ...refActionHandlers,
      runJsHandler,
      injectCssHandler,
      waitForHandler,
      askUserStepHandler,
      screenshotHandler,
      networkLogHandler
    ]
  };
}
