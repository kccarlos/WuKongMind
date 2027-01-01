// ISOLATED-world page bridge core: read_page, 7-metric PageStateSnapshot, inject_css, wait_for, extractPageFacts, and runtime message dispatch.

import { BUILTIN_PAGE_FACT_KEYS } from '../shared/sites/index';
import {
  ENTER_MARKS,
  isCheckoutCommitText,
  isSensitiveFieldText,
  isStrongPayOrConsentText,
  isStrongPayText,
  PRIVATE_FIELD_MARK,
  type RefusedUnsentCode,
  yourStepOf,
  yourStepWords
} from '../shared/tools/action-class';
import { cleanLabelText } from '../shared/tools/clean-label-text';
import type { PageStateSnapshot } from '../shared/types/agent';
import type {
  ClickExpect,
  ClickRequest,
  ControlStateChange,
  ControlStateName,
  ClickResult,
  InjectCssRequest,
  InjectCssResult,
  NetworkLogEntry,
  NetworkLogQuery,
  PageActionResult,
  PageBridgeAction,
  PageBridgeResponse,
  PageReaction,
  PressKeyRequest,
  PressKeyResult,
  ReadPageMode,
  ReadPageRequest,
  ReadPageResult,
  ReactionReceipt,
  ScrollRequest,
  ScrollResult,
  SelectOptionRequest,
  SelectOptionResult,
  TypeRequest,
  TypeResult,
  WaitForRequest,
  WaitForResult,
  WaitForState
} from '../shared/types/messages';
import type { PageFactKeys, PageFacts, PageFeedLink } from '../shared/types/sites';
import {
  AGENT_MARKS,
  cursorStops,
  hideAgentCursor,
  moveAgentCursor,
  pressAgentCursor,
  resetAgentCursor,
  restoreAgentCursor,
  stopAgentCursor
} from './agent-cursor';
import { clearNetworkLogViaBridge, queryNetworkLogFromBridge, queryPageErrorCountFromBridge } from './network-hook-core';
import { enterActOf } from './send-facts';

export const DEFAULT_STRUCTURE_MAX_CHARS = 12_000;
export const DEFAULT_TEXT_MAX_CHARS = 20_000;
export const DEFAULT_HTML_MAX_CHARS = 20_000;
// Token budget for interactive reads: about 2k tokens, roughly 150 to 250 element lines.
export const DEFAULT_INTERACTIVE_MAX_CHARS = 8_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
export const MAX_WAIT_TIMEOUT_MS = 60_000;
export const PAGE_FACT_VALUE_LIMIT = 500;
export const PAGE_FACT_CLASS_LIMIT = 2_000;

export type PageBridgeErrorCode =
  | RefusedUnsentCode
  | 'TARGET_CHANGED'
  | 'NOT_TARGET'
  | 'invalidSelector'
  | 'notFound'
  | 'invalidArguments'
  | 'internalError'
  | 'SENSITIVE_FIELD'
  | 'FACTS_CHANGED'
  | 'NOT_SCROLLABLE';

export class PageBridgeError extends Error {
  readonly code: PageBridgeErrorCode;

  constructor(code: PageBridgeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PageBridgeError';
    this.code = code;
  }
}

interface DocumentBridgeState {
  sheets: Map<string, CSSStyleSheet>;
  fallbackStyles: Map<string, HTMLStyleElement>;
  nextStyleId: number;
  isolatedErrorCount: number;
  // Refs from interactive reads: issued once per element, valid only in this document.
  refScope: string;
  refs: Map<number, WeakRef<Element>>;
  refOf: WeakMap<Element, number>;
  nextRef: number;
  lastShown: WeakSet<Element> | null;
}

const PAGE_BRIDGE_SYMBOL = Symbol.for('wukongmind.pageBridge.v1');
const PAGE_BRIDGE_STATE_SYMBOL = Symbol.for('wukongmind.pageBridge.state.v1');

function getInstalledBridge(doc: Document): { dispose: () => void } | undefined {
  if (!Object.hasOwn(doc, PAGE_BRIDGE_SYMBOL)) {
    return undefined;
  }
  const value = (doc as unknown as Record<symbol, unknown>)[PAGE_BRIDGE_SYMBOL];
  return typeof value === 'object' && value !== null ? (value as { dispose: () => void }) : undefined;
}

function getDocState(doc: Document): DocumentBridgeState {
  if (Object.hasOwn(doc, PAGE_BRIDGE_STATE_SYMBOL)) {
    const existing = (doc as unknown as Record<symbol, unknown>)[PAGE_BRIDGE_STATE_SYMBOL];
    if (typeof existing === 'object' && existing !== null) {
      return existing as DocumentBridgeState;
    }
  }
  const state: DocumentBridgeState = {
    sheets: new Map(),
    fallbackStyles: new Map(),
    nextStyleId: 0,
    isolatedErrorCount: 0,
    refScope: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    refs: new Map(),
    refOf: new WeakMap(),
    nextRef: 1,
    lastShown: null
  };
  Object.defineProperty(doc, PAGE_BRIDGE_STATE_SYMBOL, {
    value: state,
    enumerable: false,
    configurable: true,
    writable: true
  });
  return state;
}

export function resetPageBridgeState(doc: Document = document): void {
  const existing = getInstalledBridge(doc);
  if (existing) {
    existing.dispose();
  }
  Reflect.deleteProperty(doc, PAGE_BRIDGE_STATE_SYMBOL);
  resetAgentCursor();
}

const IGNORED_CONTENT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD']);
const BLOCK_TEXT_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIALOG',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TR',
  'UL'
]);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const LANDMARK_TAGS = new Set(['HEADER', 'NAV', 'MAIN', 'ARTICLE', 'SECTION', 'ASIDE', 'FOOTER', 'FORM', 'DIALOG']);
const LANDMARK_ROLES = new Set([
  'banner',
  'navigation',
  'main',
  'article',
  'region',
  'complementary',
  'contentinfo',
  'form',
  'dialog',
  'search'
]);
const CONTROL_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);
const CONTROL_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'listbox',
  'menuitem',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox'
]);
const URL_BEARING_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'cite', 'data', 'background']);
const FEED_MIME_TYPES = new Set(['application/rss+xml', 'application/atom+xml', 'application/feed+json', 'application/json', 'text/xml']);

// Also drops zero-width, bidi-control and soft-hyphen characters and turns control characters into spaces, so page text cannot hide words.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const SPACES_AND_CONTROLS = /[\s\u0000-\u001f\u007f-\u009f]+/g;
export function collapseSpaces(value: string): string {
  return value
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(SPACES_AND_CONTROLS, ' ')
    .trim();
}

function getComputedStyleSafe(el: Element, win: Window | null): CSSStyleDeclaration | null {
  if (!win || typeof win.getComputedStyle !== 'function') {
    return null;
  }
  try {
    return win.getComputedStyle(el);
  } catch {
    return null;
  }
}

function isHiddenBySelf(el: Element, win: Window | null): boolean {
  if (el.hasAttribute('hidden') || el.hasAttribute('inert')) {
    return true;
  }
  if (el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  const style = getComputedStyleSafe(el, win);
  if (style) {
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') {
      return true;
    }
  }
  // Also check inline style defensively when computed style is unavailable or incomplete.
  const inlineStyle = (el.getAttribute('style') ?? '').toLowerCase();
  if (
    /(?:^|;)\s*display\s*:\s*none\b/.test(inlineStyle)
    || /(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)\b/.test(inlineStyle)
    || /(?:^|;)\s*opacity\s*:\s*0(?:\.0+)?\s*(?:;|!important|$)/.test(inlineStyle)
  ) {
    return true;
  }
  return false;
}

function isInsideClosedDetails(el: Element): boolean {
  const parent = el.parentElement;
  if (parent?.tagName !== 'DETAILS') {
    return false;
  }
  if (parent.hasAttribute('open')) {
    return false;
  }
  return el.tagName !== 'SUMMARY';
}

// Walks the composed tree: from the top of a shadow root on to its host.
export function hasHiddenAncestorOrSelf(el: Element, win: Window | null): boolean {
  let current: Element | null = el;
  while (current) {
    if (IGNORED_CONTENT_TAGS.has(current.tagName) || isHiddenBySelf(current, win) || isInsideClosedDetails(current)) {
      return true;
    }
    current = current.parentElement ?? (current.parentNode as ShadowRoot | null)?.host ?? null;
  }
  return false;
}

function isElementVisible(el: Element, win: Window | null, doc: Document): boolean {
  if (!el.isConnected) {
    return false;
  }
  if (hasHiddenAncestorOrSelf(el, win)) {
    return false;
  }
  // Only enforce non-zero bounding rect when a real layout engine is active (happy-dom returns 0x0 for all rects).
  try {
    const bodyRect = doc.body?.getBoundingClientRect?.();
    const hasRealLayout = Boolean(bodyRect && (bodyRect.width > 0 || bodyRect.height > 0));
    if (hasRealLayout) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0 && el.getClientRects().length === 0) {
        return false;
      }
    }
  } catch {
    // Ignore layout inspection errors.
  }
  return true;
}

// With a limit, stops collecting once about `limit` characters (or limit * 8 nodes) were seen.
export function extractVisibleText(root: Node, win: Window | null, limit = Number.POSITIVE_INFINITY): string {
  return withCodeBoxVerdicts(() => runWalk(visibleTextSteps(root, win, limit)));
}

function* visibleTextSteps(root: Node, win: Window | null, limit: number): Walk<string> {
  const chunks: string[] = [];
  let size = 0;
  let visits = 0;
  const live = root.isConnected;
  const watch = tearWatch;
  const seen = watch?.visited ?? new WeakSet<Node>();

  function* walk(node: Node): Walk {
    visits += 1;
    if (size > limit || visits > limit * 8) {
      return;
    }
    if (node.nodeType === 1) {
      yield;
    }
    if ((live && !node.isConnected) || seen.has(node)) {
      return;
    }
    seen.add(node);
    if (node.nodeType === 3) {
      const val = node.nodeValue ?? '';
      if (val) {
        chunks.push(val);
        size += val.trim().length;
      }
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) {
      return;
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      const tag = el.tagName;
      // A textarea's text is its value; a sensitive field's text never leaves it.
      if (
        IGNORED_CONTENT_TAGS.has(tag)
        || tag === 'TEXTAREA'
        || isHiddenBySelf(el, win)
        || isInsideClosedDetails(el)
        || isSensitiveField(el)
      ) {
        return;
      }
      if (tag === 'BR') {
        chunks.push('\n');
        return;
      }
      const isBlock = BLOCK_TEXT_TAGS.has(tag);
      const isCell = tag === 'TD' || tag === 'TH';
      if (isBlock) {
        chunks.push('\n');
      }
      for (const child of Array.from(el.childNodes)) {
        yield* walk(child);
      }
      if (el.shadowRoot) {
        watch?.enterShadow(el.shadowRoot);
        chunks.push('\n');
        for (const shadowChild of Array.from(el.shadowRoot.childNodes)) {
          yield* walk(shadowChild);
        }
      }
      if (isBlock) {
        chunks.push('\n');
      } else if (isCell) {
        chunks.push(' ');
      }
      return;
    }

    // DocumentFragment / ShadowRoot
    for (const child of Array.from(node.childNodes)) {
      yield* walk(child);
    }
  }

  yield* walk(root);

  return chunks
    .join('')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[\t\f\v\u00a0 ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeCssIdent(value: string): string {
  if (typeof globalThis.CSS?.escape === 'function') {
    return globalThis.CSS.escape(value);
  }
  return value.replace(/[^A-Za-z0-9_-]/g, ch => `\\${ch}`);
}

function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isNoisyClassName(cls: string): boolean {
  if (!cls || cls.length > 40) {
    return true;
  }
  // Filter CSS-in-JS / Tailwind arbitrary / hash-like classes.
  if (/^(?:css|sc|emotion|styled)-[a-z0-9]{5,}$/i.test(cls) || /[:[\]/!]/.test(cls)) {
    return true;
  }
  return false;
}

function stableSelector(el: Element): string {
  const id = el.getAttribute('id')?.trim();
  if (id && !/^:r[0-9a-z]+:$/i.test(id)) {
    return `#${escapeCssIdent(id)}`;
  }

  for (const attr of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
    const val = el.getAttribute(attr)?.trim();
    if (val && val.length <= 80) {
      return `[${attr}="${escapeAttrValue(val)}"]`;
    }
  }

  const tag = el.tagName.toLowerCase();
  const name = el.getAttribute('name')?.trim();
  if (name && name.length <= 60) {
    return `${tag}[name="${escapeAttrValue(name)}"]`;
  }

  const ariaLabel = el.getAttribute('aria-label')?.trim();
  if (ariaLabel && ariaLabel.length <= 60) {
    return `${tag}[aria-label="${escapeAttrValue(ariaLabel)}"]`;
  }

  const cleanClasses = Array.from(el.classList)
    .filter(cls => !isNoisyClassName(cls))
    .slice(0, 2);
  let base = cleanClasses.length > 0 ? `${tag}.${cleanClasses.map(escapeCssIdent).join('.')}` : tag;

  const role = el.getAttribute('role')?.trim();
  if (role && cleanClasses.length === 0) {
    base = `${tag}[role="${escapeAttrValue(role)}"]`;
  }

  const parent = el.parentElement;
  if (parent) {
    const sameTagSiblings = Array.from(parent.children).filter(child => child.tagName === el.tagName);
    if (sameTagSiblings.length > 1) {
      const idx = sameTagSiblings.indexOf(el) + 1;
      if (idx > 0) {
        return `${base}:nth-of-type(${idx})`;
      }
    }
  }

  return base;
}

function getDirectText(el: Element): string {
  const parts: string[] = [];
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === 3) {
      const txt = collapseSpaces(node.nodeValue ?? '');
      if (txt) {
        parts.push(txt);
      }
    }
  }
  return parts.join(' ').trim();
}

export function isEditableHost(el: Element): boolean {
  const editable = el.getAttribute('contenteditable');
  return editable !== null && editable !== 'false';
}

// A value shaped like a card number (13-19 digits passing the Luhn check), or a US SSN (both dashes or none) unless
// the field is labelled as a zip, postal, order or tracking number.
function looksLikeSecretValue(value: string, text: string): boolean {
  const digits = value.replace(/[\s-]/g, '');
  if (
    /^(\d{3}-\d{2}-\d{4}|\d{9})$/.test(value.trim())
    && !/zip|postal|\border\b|tracking|(^|[^a-z])(tele|cell)?(phone|mobile|tel)([^a-z]|$)/i.test(text)
  ) {
    return true;
  }
  if (!/^\d{13,19}$/.test(digits)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0;
}

function isNumericField(el: Element): boolean {
  const type = (el as HTMLInputElement).type;
  return (
    el.getAttribute('inputmode') === 'numeric'
    || type === 'tel'
    || type === 'number'
    || /^(\\d|\[0-9\])/.test(el.getAttribute('pattern') ?? '')
  );
}

// One box of a code split character by character.
function isCodeBox(el: Element | null): el is HTMLInputElement {
  return (
    el?.tagName === 'INPUT' && (el as HTMLInputElement).maxLength === 1 && !['checkbox', 'radio'].includes((el as HTMLInputElement).type)
  );
}

// A field's name, id, autocomplete, type, accessible label attributes and label texts, joined.
export function fieldText(el: Element): string {
  const attrs = ['type', 'name', 'id', 'autocomplete', 'aria-label', 'placeholder', 'title'].map(name => el.getAttribute(name) ?? '');
  const labels = Array.from((el as HTMLInputElement).labels ?? [], label => label.textContent ?? '');
  const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
  const root = el.getRootNode() as Document | ShadowRoot;
  const labelledBy = ids.map(id => (root.getElementById?.(id) ?? el.ownerDocument.getElementById(id))?.textContent ?? '');
  return [...attrs, ...labels, ...labelledBy].join(' ');
}

// Code-box verdicts for the read in progress, so a row of n boxes is judged once instead of n times.
let codeBoxVerdicts: WeakMap<Element, boolean> | undefined;

// Hidden, or clipped so nobody sees it: the sr-only / visually-hidden pattern (clipped to nothing, a 1px box, moved off
// screen, indented away), judged by style or by a class name such as `sr-only`, `visually-hidden` or a prefixed form
// (`govuk-visually-hidden`, `u-sr-only`), but not Tailwind's `not-sr-only`. Text drawn at size 0 or in a transparent
// colour is left out by visibleSeparatorText instead.
function isVisuallyHidden(el: Element, win: Window | null): boolean {
  if (
    isHiddenBySelf(el, win)
    || /(?:^|\s)(?!not-sr-only(?:\s|$))(?:[\w-]*-)?(?:sr-only|visually-?hidden|screen-reader-text)(?=\s|$)/i.test(
      el.getAttribute('class') ?? ''
    )
  ) {
    return true;
  }
  const style = getComputedStyleSafe(el, win);
  if (!style) {
    return false;
  }
  const px = (value: string): number => Number.parseFloat(value);
  const rect = /^rect\(\s*([-\d.]+)\D*?[,\s]\s*([-\d.]+)\D*?[,\s]\s*([-\d.]+)\D*?[,\s]\s*([-\d.]+)/.exec(style.clip ?? '');
  const placed = style.position === 'absolute' || style.position === 'fixed';
  return (
    px(style.textIndent) <= -999
    || (placed
      && (Boolean(rect && (Number(rect[3]) <= Number(rect[1]) || Number(rect[2]) <= Number(rect[4])))
        || /^inset\((?:50|100)%\)$/.test(style.clipPath ?? '')
        || px(style.left) <= -999
        || px(style.top) <= -999
        || (px(style.width) <= 1 && px(style.height) <= 1)))
  );
}

// Text drawn at font size 0, or in a transparent colour that no `background-clip: text` background image fills.
function isTextUndrawn(el: Element, win: Window | null): boolean {
  const style = getComputedStyleSafe(el, win);
  if (!style) {
    return false;
  }
  const clip = `${style.backgroundClip ?? ''} ${style.getPropertyValue('-webkit-background-clip')}`;
  const filled = /\btext\b/.test(clip) && (style.backgroundImage || 'none') !== 'none';
  return Number.parseFloat(style.fontSize) === 0 || (/^transparent$|^rgba\(.*,\s*0\)$/.test(style.color ?? '') && !filled);
}

// Text an element draws: without text at size 0 or in a transparent colour (judged on each text's own parent, so a
// font-size 0 whitespace-hack wrapper around visible text still shows it), and without an inline SVG icon's title.
function visibleSeparatorText(node: Node, win: Window | null): string {
  if (node.nodeType === 3) {
    const text = node.textContent ?? '';
    return text.trim() && node.parentElement && isTextUndrawn(node.parentElement, win) ? '' : text;
  }
  const el = node as Element;
  if (el.namespaceURI === 'http://www.w3.org/2000/svg' && ['title', 'desc'].includes(el.localName)) {
    return '';
  }
  return Array.from(node.childNodes, child => visibleSeparatorText(child, win)).join('');
}

// What one sibling in a row of code boxes holds: its box (itself, the only child of a wrapper, or the only visible
// control of a label that wraps it with its text, directly or inside one more element), or else its label (itself or
// a wrapper's only child).
function codeBoxIn(peer: Element | null, wrapped: boolean): HTMLInputElement | null {
  if (!wrapped || !peer) {
    return isCodeBox(peer) ? peer : null;
  }
  if (peer.childElementCount === 1 && isCodeBox(peer.firstElementChild)) {
    return peer.firstElementChild;
  }
  if (peer.tagName !== 'LABEL') {
    return null;
  }
  const controls = Array.from(peer.querySelectorAll('input, select, textarea, button')).filter(
    control => (control as HTMLInputElement).type !== 'hidden'
  );
  const only = controls.length === 1 ? (controls[0] ?? null) : null;
  return isCodeBox(only) && (only.parentElement === peer || only.parentElement?.parentElement === peer) ? only : null;
}

function labelIn(peer: Element): HTMLLabelElement | null {
  const el = peer.tagName === 'LABEL' || peer.childElementCount !== 1 ? peer : (peer.firstElementChild as Element);
  return el.tagName === 'LABEL' ? (el as HTMLLabelElement) : null;
}

// A label's text with digits and spacing removed, so "Digit 1" and "Digit 2" share one key.
function labelKey(label: HTMLLabelElement): string {
  return (label.textContent ?? '')
    .replace(/[\d\s]+/g, ' ')
    .trim()
    .toLowerCase();
}

// Sits between code boxes without ending their run: a hidden input, a label for one of the row's boxes (by `for` or
// by aria-labelledby, on it or on an element inside it), or an element holding no form control whose drawn text is at
// most 2 characters or has no letters or digits (a dash, a slash, a row of dots, an icon, an empty spacer), or is hidden
// or screen-reader-only. A visible label for a field outside the run, or other visible text longer than that, ends the
// run; a visible label for no field is judged with the other labels of its run (judgeCodeBoxSegment).
function isCodeBoxSeparator(el: Element, labelledBy: Set<string>): boolean {
  if (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'hidden') {
    return true;
  }
  if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(el.tagName) || isEditableHost(el)) {
    return false;
  }
  if (el.querySelector('input, select, textarea, button, [contenteditable]')) {
    return false;
  }
  const control = labelIn(el)?.control ?? null;
  const parent = el.parentElement;
  if (isCodeBox(control) && parent && (control.parentElement === parent || control.parentElement?.parentElement === parent)) {
    return true;
  }
  if (labelledBy.size > 0 && [el, ...Array.from(el.querySelectorAll('[id]'))].some(node => labelledBy.has(node.id))) {
    return true;
  }
  const raw = (el.textContent ?? '').trim();
  if (raw.length <= 2 || !/[\p{L}\p{N}]/u.test(raw)) {
    return true;
  }
  const win = el.ownerDocument.defaultView;
  const text = visibleSeparatorText(el, win).trim();
  return text.length <= 2 || !/[\p{L}\p{N}]/u.test(text) || isVisuallyHidden(el, win);
}

// Judges one stretch of a row between real run enders: its boxes and the keys of its visible labels for no field. A
// key's labels form clusters wherever no two neighbours are more than 3 boxes apart. A cluster is per-box ("Digit 1"
// ... "Digit 6") when at least one of its gaps holds exactly one box and at most one more gap holds two or three; when
// it has three or more labels all exactly two boxes apart (every other label screen-reader-only, or one label per two
// boxes); when its labels all sit together with no box between and number about as many as the stretch's boxes; or
// when it is a lone label following a per-box cluster of its key. Repeat labels with no box between are not counted
// as gaps, so one or two labels that joined the run another way (by `for`, or screen-reader-only) or an extra
// unlabelled box still leave a cluster per-box. Per-box labels never end the run; any other label does (a lone
// "Quantity", an "Initial" or "Suffix" label next to the code, or two "Initial N" labels over four boxes). Records
// each run's verdict and returns whether `el` is in a masked run.
function judgeCodeBoxSegment(segment: (HTMLInputElement | string)[], el: HTMLInputElement): boolean {
  type Cluster = { labels: number; ones: number; twos: number; wider: number; prev?: Cluster; perBox?: boolean };
  const last = new Map<string, { boxesAt: number; cluster: Cluster }>();
  const clusters: (Cluster | undefined)[] = [];
  const created: Cluster[] = [];
  let boxes = 0;
  segment.forEach((item, index) => {
    if (typeof item !== 'string') {
      boxes += 1;
      return;
    }
    const seen = last.get(item);
    const gap = seen ? boxes - seen.boxesAt : Number.POSITIVE_INFINITY;
    const cluster = seen && gap <= 3 ? seen.cluster : { labels: 0, ones: 0, twos: 0, wider: 0, prev: seen?.cluster };
    if (cluster.labels === 0) {
      created.push(cluster);
    }
    cluster.labels += 1;
    cluster.ones += gap === 1 ? 1 : 0;
    cluster.twos += gap === 2 ? 1 : 0;
    cluster.wider += gap > 1 && gap <= 3 ? 1 : 0;
    last.set(item, { boxesAt: boxes, cluster });
    clusters[index] = cluster;
  });
  // In creation order, so a lone label's previous cluster is judged before it: one pass, no recursion.
  for (const cluster of created) {
    cluster.perBox =
      (cluster.ones >= 1 && cluster.wider <= cluster.ones + 1)
      || (cluster.ones === 0 && cluster.labels >= 3 && cluster.twos === cluster.wider && cluster.twos === cluster.labels - 1)
      || (cluster.ones === 0 && cluster.wider === 0 && cluster.labels >= Math.max(2, boxes - 1))
      || (cluster.labels === 1 && cluster.prev?.perBox === true);
  }
  let verdict = false;
  let run: HTMLInputElement[] = [];
  for (const [index, item] of [...segment, ''].entries()) {
    if (typeof item !== 'string') {
      run.push(item);
      continue;
    }
    const cluster = clusters[index];
    if (item && cluster?.perBox) {
      continue;
    }
    const code = run.length >= 4 || (run.length >= 2 && run.some(box => isNumericField(box) || isSensitiveFieldText(fieldText(box))));
    for (const box of run) {
      codeBoxVerdicts?.set(box, code);
      verdict ||= box === el && code;
    }
    run = [];
  }
  return verdict;
}

// Two or more code boxes in a run (consecutive siblings, or each the only child of consecutive sibling wrappers or the
// only control of consecutive wrapping labels, with separators allowed between them) hold one code when any box is
// numeric or sensitive, or when there are four or more of them: the whole run is masked. Another form control or real
// content ends the run.
// shortcut: boxes nested deeper than one wrapper (or a label and one element) are not grouped; upgrade if sites nest
// them deeper.
function isInCodeBoxGroup(el: HTMLInputElement): boolean {
  const cached = codeBoxVerdicts?.get(el);
  if (cached !== undefined) {
    return cached;
  }
  try {
    return judgeCodeBoxRow(el);
  } catch {
    // Fail closed: a row the page made impossible to judge is masked.
    codeBoxVerdicts?.set(el, true);
    return true;
  }
}

function judgeCodeBoxRow(el: HTMLInputElement): boolean {
  const outer = el.parentElement?.parentElement;
  const wrapper =
    outer?.tagName === 'LABEL' && codeBoxIn(outer, true) === el
      ? outer
      : el.parentElement && codeBoxIn(el.parentElement, true) === el
        ? el.parentElement
        : null;
  const peers = Array.from((wrapper ? wrapper.parentElement : el.parentElement)?.children ?? []);
  const labelledBy = new Set(
    peers.flatMap(peer => (codeBoxIn(peer, Boolean(wrapper))?.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean))
  );
  let verdict = false;
  let segment: (HTMLInputElement | string)[] = [];
  for (const peer of [...peers, null]) {
    const box = codeBoxIn(peer, Boolean(wrapper));
    if (box) {
      segment.push(box);
      continue;
    }
    if (peer && isCodeBoxSeparator(peer, labelledBy)) {
      continue;
    }
    const label = peer ? labelIn(peer) : null;
    if (label && !label.control) {
      segment.push(labelKey(label));
      continue;
    }
    verdict = judgeCodeBoxSegment(segment, el) || verdict;
    segment = [];
  }
  return verdict;
}

// Runs `read` with code-box verdicts cached for its duration, unless a caller already holds a cache.
function withCodeBoxVerdicts<T>(read: () => T): T {
  if (codeBoxVerdicts) {
    return read();
  }
  codeBoxVerdicts = new WeakMap();
  try {
    return read();
  } finally {
    codeBoxVerdicts = undefined;
  }
}

// A page walk that pauses (yields) before each element it visits; a step is one element visit (text nodes are handled
// within their parent's step). runWalk finishes it in the current task; runWalkInBatches gives the page its main
// thread back every READ_BATCH_STEPS steps or READ_BATCH_MS.
type Walk<T = void> = Generator<void, T, void>;

const READ_BATCH_STEPS = 2_000;
const READ_BATCH_MS = 20;

function runWalk<T>(walk: Walk<T>): T {
  for (;;) {
    const step = walk.next();
    if (step.done) {
      return step.value;
    }
  }
}

// A plain macrotask, queued behind the page's own tasks. Not scheduler.yield(): its continuation runs ahead of
// them, and not setTimeout: background-tab throttling can stretch each pause to a second.
function yieldToPage(): Promise<void> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/** Thrown by runWalkInBatches when `failOnTear` is set and a pause let the page change what the walk had already read. */
class TornWalkError extends Error {
  constructor() {
    super('The page changed what was already read while the read was paused.');
    this.name = 'TornWalkError';
  }
}

// Attributes that can change what is visible (isHiddenBySelf, isInsideClosedDetails and the computed style).
const VISIBILITY_ATTRS = new Set(['hidden', 'inert', 'aria-hidden', 'class', 'style', 'open']);
const OBSERVED = { subtree: true, childList: true, attributes: true, characterData: true };
const isStyleSheetNode = (node: Node | null): boolean => node?.nodeName === 'STYLE' || node?.nodeName === 'LINK';

/**
 * Whether a change made during a pause tears a walk that has read `visited`: it changed a node already read (nodes and
 * text, or an attribute that can hide or show it), a visibility attribute on <html> (menu-open, modal-open, theme and
 * reader-mode classes cascade to everything; <body> is the walk's root, so already read), or a style sheet, which can
 * change what is visible anywhere. A change to a node the walk has not reached yet is read as it is when the walk gets
 * there; nodes added to <html> itself (overlays) do not tear. Not seen, because they make no mutation record: viewport
 * resizes (media queries), adoptedStyleSheets, CSSOM edits (insertRule, CSS-in-JS libraries that use it), and
 * pseudo-classes driven by state rather than attributes (:checked, :hover, :has() over such state).
 */
function tearsWalk(record: MutationRecord, visited: WeakSet<Node>): boolean {
  if (record.type === 'attributes' && !VISIBILITY_ATTRS.has(record.attributeName ?? '') && !isStyleSheetNode(record.target)) {
    return false;
  }
  if (record.type === 'attributes' && record.target === record.target.ownerDocument?.documentElement) {
    return true;
  }
  const changedNodes = record.type === 'childList' ? [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)] : [];
  if (isStyleSheetNode(record.target) || isStyleSheetNode(record.target.parentNode) || changedNodes.some(isStyleSheetNode)) {
    return true;
  }
  return visited.has(record.target);
}

// Set around each batch of a tear-checked walk: its text walk shares the visited set and reports open shadow roots it
// enters, which the document's observer does not reach.
let tearWatch: { visited: WeakSet<Node>; enterShadow(root: ShadowRoot): void } | undefined;

async function runWalkInBatches<T>(walk: Walk<T>, doc: Document, failOnTear = false): Promise<T> {
  // The code-box verdict cache covers this read only: it is set around each batch (never left installed while the page
  // runs) and dropped when the page changed during a pause, so no verdict outlives the DOM it judged.
  let verdicts = new WeakMap<Element, boolean>();
  const visited = new WeakSet<Node>();
  // Records arrive through the callback (delivered before the pause ends) and through takeRecords(), whichever is first.
  let changed = false;
  let torn = false;
  const note = (records: MutationRecord[]): void => {
    for (const record of records) {
      changed = true;
      torn ||= failOnTear && tearsWalk(record, visited);
    }
  };
  const observer = typeof MutationObserver === 'function' ? new MutationObserver(note) : null;
  observer?.observe(doc, OBSERVED);
  const watch =
    failOnTear && observer
      ? {
          visited,
          enterShadow: (root: ShadowRoot) => {
            visited.add(root);
            observer.observe(root, OBSERVED);
          }
        }
      : undefined;
  try {
    for (;;) {
      const outer = codeBoxVerdicts;
      const outerWatch = tearWatch;
      codeBoxVerdicts = outer ?? verdicts;
      tearWatch = watch;
      const started = performance.now();
      let step: IteratorResult<void, T>;
      try {
        let steps = 0;
        do {
          step = walk.next();
          steps += 1;
          // The clock is read after every step: one element can cost a millisecond on a heavy page, and the budget must
          // hold there too. performance.now() is cheap next to a step.
        } while (!step.done && steps < READ_BATCH_STEPS && performance.now() - started < READ_BATCH_MS);
      } finally {
        codeBoxVerdicts = outer;
        tearWatch = outerWatch;
      }
      if (step.done) {
        return step.value;
      }
      await yieldToPage();
      if (observer) {
        note(observer.takeRecords());
      }
      if (changed) {
        verdicts = new WeakMap();
        changed = false;
      }
      if (torn) {
        throw new TornWalkError();
      }
    }
  } finally {
    observer?.disconnect();
    walk.return(undefined as T);
  }
}

// Words that make a field private besides the shared list: the iPhone app's longer one (ios-page-actions.ts).
let morePrivateWords: RegExp | undefined;

export function setMorePrivateWords(words: RegExp | undefined): void {
  morePrivateWords = words;
}

const isPrivateFieldText = (text: string): boolean =>
  isSensitiveFieldText(text) || (morePrivateWords !== undefined && isSensitiveFieldText(text, morePrivateWords));

// A form field or editable host whose value must not reach the model: sensitive words in its attributes or labels, a
// short code field (numeric with 3, 4 or 6 digits, named or labelled "code" with 4 to 8 characters, or one box of a
// split code), or a value shaped like a card number or SSN.
export function isSensitiveField(el: Element): boolean {
  if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && !isEditableHost(el)) {
    return false;
  }
  const field = el as HTMLInputElement;
  const text = fieldText(el);
  const length = field.maxLength;
  const numericCode = isNumericField(el) && ([3, 4, 6].includes(length) || el.getAttribute('pattern') === '\\d{6}');
  const sinNumber = length >= 9 && length <= 11 && /\bsin\b/i.test(text);
  const namedCode = length >= 4 && length <= 8 && /\bcode\b/i.test(text) && !/zip|postal|promo|coupon|discount|gift/i.test(text);
  const values = el.tagName === 'SELECT' ? [] : [field.value ?? '', el.getAttribute('value') ?? ''];
  return (
    numericCode
    || namedCode
    || sinNumber
    || (isCodeBox(el) && isInCodeBoxGroup(el))
    || values.some(value => looksLikeSecretValue(value, text))
    || isPrivateFieldText(text)
  );
}

function describeControl(el: Element): string {
  const attrs: string[] = [];
  const tag = el.tagName;
  const role = el.getAttribute('role')?.trim();
  const sensitive = isSensitiveField(el);

  if (tag === 'INPUT') {
    const inputEl = el as HTMLInputElement;
    const type = (inputEl.getAttribute('type') || 'text').trim().toLowerCase();
    attrs.push(`type=${type}`);
    if (inputEl.disabled || el.hasAttribute('disabled')) {
      attrs.push('disabled');
    }
    if (inputEl.required || el.hasAttribute('required')) {
      attrs.push('required');
    }
    if ((type === 'checkbox' || type === 'radio') && inputEl.checked) {
      attrs.push('checked');
    }
    const rawVal = inputEl.value ?? el.getAttribute('value') ?? '';
    if (sensitive) {
      if (rawVal.length > 0) {
        attrs.push('value=[masked]');
      }
    } else if (rawVal && type !== 'submit' && type !== 'button') {
      attrs.push(`value="${collapseSpaces(rawVal).slice(0, 80)}"`);
    }
  } else if (tag === 'TEXTAREA') {
    const ta = el as HTMLTextAreaElement;
    attrs.push('type=textarea');
    if (ta.disabled || el.hasAttribute('disabled')) {
      attrs.push('disabled');
    }
    if (ta.required || el.hasAttribute('required')) {
      attrs.push('required');
    }
    if (ta.value) {
      attrs.push(sensitive ? 'value=[masked]' : `value="${collapseSpaces(ta.value).slice(0, 80)}"`);
    }
  } else if (tag === 'SELECT') {
    const sel = el as HTMLSelectElement;
    attrs.push('type=select');
    if (sel.disabled || el.hasAttribute('disabled')) {
      attrs.push('disabled');
    }
    if (sel.value) {
      attrs.push(sensitive ? 'value=[masked]' : `value="${collapseSpaces(sel.value).slice(0, 80)}"`);
    }
  } else if (tag === 'BUTTON') {
    const btn = el as HTMLButtonElement;
    attrs.push(`type=${(btn.getAttribute('type') || 'button').trim().toLowerCase()}`);
    if (btn.disabled || el.hasAttribute('disabled')) {
      attrs.push('disabled');
    }
  }

  if (role) {
    attrs.push(`role=${role}`);
  }
  if (el.getAttribute('aria-disabled') === 'true' && !attrs.includes('disabled')) {
    attrs.push('disabled');
  }
  if (el.getAttribute('aria-checked') === 'true' && !attrs.includes('checked')) {
    attrs.push('checked');
  }
  if (sensitive && isEditableHost(el) && el.textContent?.trim()) {
    attrs.push('value=[masked]');
  }

  const label = collapseSpaces(
    el.getAttribute('aria-label')
      || el.getAttribute('placeholder')
      || el.getAttribute('title')
      || (tag === 'INPUT'
        ? (el as HTMLInputElement).value && (el.getAttribute('type') === 'submit' || el.getAttribute('type') === 'button')
          ? (el as HTMLInputElement).value
          : ''
        : '')
      || (sensitive ? '' : extractVisibleText(el, el.ownerDocument.defaultView, 120))
      || ''
  ).slice(0, 120);

  const meta = attrs.length > 0 ? ` (${attrs.join(', ')})` : '';
  const labelPart = label ? ` "${label}"` : '';
  return `[control ${stableSelector(el)}]${meta}${labelPart}`;
}

// Structure lines are cut short; the mark tells the model there is more (read mode 'text' for all of it).
function clipWithMark(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function* structureSteps(
  doc: Document,
  root: Element,
  selectorScope: string | undefined,
  maxChars: number
): Walk<{ content: string; totalChars: number; truncated: boolean; linksCount: number }> {
  const win = doc.defaultView;
  const title = collapseSpaces(doc.title || '') || '(untitled)';
  const url = String(win?.location?.href ?? doc.URL ?? '');
  const lang = doc.documentElement?.lang?.trim() || 'unknown';
  const viewportW = win?.innerWidth ?? doc.documentElement?.clientWidth ?? 0;
  const viewportH = win?.innerHeight ?? doc.documentElement?.clientHeight ?? 0;
  const scrollY = Math.round(win?.scrollY ?? 0);
  const docHeight = computeDocumentHeight(doc);
  const linksCount = doc.querySelectorAll('a[href]').length;

  const lines: string[] = [
    `Page: ${title}`,
    `URL: ${url}`,
    `Lang: ${lang}`,
    `Viewport: ${viewportW}x${viewportH} (scrollY=${scrollY}/${docHeight})`,
    `Links: ${linksCount}`
  ];
  if (selectorScope) {
    lines.push(`Scope: ${selectorScope}`);
  }
  lines.push('---');

  const startEl = root === doc.documentElement && doc.body ? doc.body : root;
  const live = startEl.isConnected;
  const seen = new WeakSet<Element>();

  function* walkElement(el: Element, depth: number): Walk {
    if (depth > 25) {
      return;
    }
    yield;
    if ((live && !el.isConnected) || seen.has(el)) {
      return;
    }
    seen.add(el);
    const tag = el.tagName;
    if (IGNORED_CONTENT_TAGS.has(tag) || isHiddenBySelf(el, win) || isInsideClosedDetails(el)) {
      return;
    }

    const indent = '  '.repeat(Math.min(depth, 8));
    const role = el.getAttribute('role')?.trim().toLowerCase() ?? '';
    const sel = stableSelector(el);

    if (HEADING_TAGS.has(tag)) {
      const text = clipWithMark(collapseSpaces(extractVisibleText(el, win)), 200);
      // A heading that is one link (a product or article title) keeps its target, as a plain link line would.
      const links = el.querySelectorAll('a[href]');
      const href = links.length === 1 ? (links[0]?.getAttribute('href')?.trim() ?? '') : '';
      if (text) {
        lines.push(`${indent}[${tag.toLowerCase()} ${sel}] ${text}${href ? ` -> ${href}` : ''}`);
      }
      return;
    }

    if (tag === 'A' && el.hasAttribute('href')) {
      const href = el.getAttribute('href')?.trim() ?? '';
      const text = collapseSpaces(extractVisibleText(el, win) || el.getAttribute('aria-label') || '').slice(0, 140);
      lines.push(`${indent}[link ${sel}] "${text}" -> ${href}`);
      return;
    }

    if (CONTROL_TAGS.has(tag) || CONTROL_ROLES.has(role) || isSensitiveField(el)) {
      lines.push(`${indent}${describeControl(el)}`);
      return;
    }

    if (tag === 'IMG') {
      const alt = collapseSpaces(el.getAttribute('alt') ?? '');
      if (alt) {
        lines.push(`${indent}[img ${sel}] alt="${alt.slice(0, 140)}"`);
      }
      return;
    }

    const isLandmark = LANDMARK_TAGS.has(tag) || LANDMARK_ROLES.has(role);
    let nextDepth = depth;
    if (isLandmark) {
      const label = collapseSpaces(el.getAttribute('aria-label') ?? '');
      const labelSuffix = label ? ` "${label.slice(0, 80)}"` : '';
      lines.push(`${indent}[${tag.toLowerCase()} ${sel}]${labelSuffix}`);
      nextDepth = depth + 1;
    }

    const directText = getDirectText(el);
    if (directText) {
      const textIndent = '  '.repeat(Math.min(nextDepth, 8));
      lines.push(`${textIndent}[text ${sel}] ${clipWithMark(directText, 240)}`);
    }

    for (const child of Array.from(el.children)) {
      yield* walkElement(child, nextDepth);
    }

    if (el.shadowRoot) {
      const shadowIndent = '  '.repeat(Math.min(nextDepth, 8));
      lines.push(`${shadowIndent}[shadow-root ${sel}]`);
      const shadowTextIndent = '  '.repeat(Math.min(nextDepth + 1, 8));
      for (const shadowChild of Array.from(el.shadowRoot.childNodes)) {
        if (shadowChild.nodeType === 3) {
          const txt = collapseSpaces(shadowChild.nodeValue ?? '');
          if (txt) {
            lines.push(`${shadowTextIndent}[text ${sel}] ${clipWithMark(txt, 240)}`);
          }
        } else if (shadowChild.nodeType === 1) {
          yield* walkElement(shadowChild as Element, nextDepth + 1);
        }
      }
    }
  }

  yield* walkElement(startEl, 0);

  const full = lines.join('\n');
  const totalChars = full.length;
  if (totalChars <= maxChars) {
    return { content: full, totalChars, truncated: false, linksCount };
  }

  const marker = '\n[truncated]';
  if (maxChars <= marker.length) {
    return { content: full.slice(0, maxChars), totalChars, truncated: true, linksCount };
  }
  return {
    content: `${full.slice(0, maxChars - marker.length)}${marker}`,
    totalChars,
    truncated: true,
    linksCount
  };
}

function isDangerousUrlAttrValue(value: string): boolean {
  let compact = '';
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x20) {
      compact += value[i] ?? '';
    }
  }
  const lower = compact.toLowerCase();
  return lower.startsWith('javascript:') || lower.startsWith('vbscript:') || lower.startsWith('data:text/html');
}

// The clone has the live tree's shape, so element i of one is element i of the other: each field is judged on its live
// node (current value, labels, aria-labelledby), then its clone's value, text and options are masked.
function maskSensitiveClone(live: Element, clone: Element): void {
  const liveElements = [live, ...Array.from(live.querySelectorAll('*'))];
  const cloneElements = [clone, ...Array.from(clone.querySelectorAll('*'))];
  cloneElements.forEach((el, i) => {
    const source = liveElements[i];
    if (!source || !isSensitiveField(source)) {
      return;
    }
    if (el.getAttribute('value')) {
      el.setAttribute('value', '[masked]');
    }
    const listId = el.getAttribute('list');
    const datalist = listId ? Array.from(clone.querySelectorAll('datalist')).find(list => list.id === listId) : undefined;
    for (const option of [...Array.from(el.querySelectorAll('option')), ...Array.from(datalist?.querySelectorAll('option') ?? [])]) {
      option.removeAttribute('selected');
      option.removeAttribute('label');
      option.setAttribute('value', '[masked]');
      option.textContent = '[masked]';
    }
    for (const shown of Array.from(el.querySelectorAll('selectedcontent'))) {
      shown.textContent = '[masked]';
    }
    if (el.tagName !== 'SELECT' && el.textContent?.trim()) {
      el.textContent = '[masked]';
    }
  });
}

function sanitizeDetachedClone(clone: Element): string {
  const rootTag = clone.tagName.toUpperCase();
  if (rootTag === 'SCRIPT' || rootTag === 'STYLE' || rootTag === 'NOSCRIPT' || rootTag === 'TEMPLATE') {
    return '';
  }

  for (const dangerous of Array.from(clone.querySelectorAll('script, style, noscript, template'))) {
    dangerous.remove();
  }

  const elements: Element[] = [clone, ...Array.from(clone.querySelectorAll('*'))];
  for (const el of elements) {
    if (el.tagName.toUpperCase() === 'INPUT' && (el.getAttribute('type') ?? '').trim().toLowerCase() === 'password') {
      if (el.hasAttribute('value')) {
        if ((el.getAttribute('value') ?? '').length > 0) {
          el.setAttribute('value', '[masked]');
        } else {
          el.removeAttribute('value');
        }
      }
    }
    for (const attr of Array.from(el.attributes)) {
      const lowerName = attr.name.toLowerCase();
      if (lowerName.startsWith('on') || lowerName === 'srcdoc') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (URL_BEARING_ATTRS.has(lowerName) && isDangerousUrlAttrValue(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }

  return clone.outerHTML;
}

function computeDocumentHeight(doc: Document): number {
  const scrollingHeight = doc.scrollingElement?.scrollHeight ?? 0;
  const bodyHeight = doc.body?.scrollHeight ?? 0;
  const docElHeight = doc.documentElement?.scrollHeight ?? 0;
  return Math.round(Math.max(scrollingHeight, bodyHeight, docElHeight, 0));
}

function isOverflowLocked(value: string | undefined | null): boolean {
  return value === 'hidden' || value === 'clip';
}

export interface CaptureSnapshotOptions {
  pageErrorCount?: number;
  queryMainWorldErrors?: boolean;
}

export function capturePageStateSnapshot(doc: Document = document, options: CaptureSnapshotOptions = {}): PageStateSnapshot {
  return withCodeBoxVerdicts(() => runWalk(snapshotSteps(doc, options)));
}

function* snapshotSteps(doc: Document, options: CaptureSnapshotOptions): Walk<PageStateSnapshot> {
  const win = doc.defaultView;
  const url = String(win?.location?.href ?? doc.URL ?? '');
  const textLength = doc.body ? (yield* visibleTextSteps(doc.body, win, Number.POSITIVE_INFINITY)).length : 0;
  const documentHeight = computeDocumentHeight(doc);
  const viewportHeight = win?.innerHeight || doc.documentElement?.clientHeight || 0;

  const htmlStyle = doc.documentElement ? getComputedStyleSafe(doc.documentElement, win) : null;
  const bodyStyle = doc.body ? getComputedStyleSafe(doc.body, win) : null;
  const htmlOverflowY = htmlStyle?.overflowY || htmlStyle?.overflow || 'visible';
  const bodyOverflowY = bodyStyle?.overflowY || bodyStyle?.overflow || 'visible';

  let isScrollable = documentHeight > viewportHeight + 1;
  if (isOverflowLocked(htmlOverflowY) || (htmlOverflowY === 'visible' && isOverflowLocked(bodyOverflowY))) {
    isScrollable = false;
  }

  const linkCount = doc.querySelectorAll('a[href]').length;
  let formControlCount = doc.querySelectorAll('select, textarea, button').length;
  for (const input of Array.from(doc.querySelectorAll('input'))) {
    const inputType = (input.getAttribute('type') ?? 'text').trim().toLowerCase();
    if (inputType !== 'hidden') {
      formControlCount += 1;
    }
  }

  let visibleImageCount = 0;
  const images = doc.images ? Array.from(doc.images) : Array.from(doc.querySelectorAll('img'));
  for (const img of images) {
    const htmlImg = img as HTMLImageElement;
    if (
      htmlImg.offsetWidth > 0
      && htmlImg.offsetHeight > 0
      && htmlImg.getClientRects().length > 0
      && !hasHiddenAncestorOrSelf(htmlImg, win)
    ) {
      visibleImageCount += 1;
    }
  }

  let pageErrorCount: number;
  if (typeof options.pageErrorCount === 'number' && Number.isFinite(options.pageErrorCount)) {
    pageErrorCount = Math.max(0, Math.floor(options.pageErrorCount));
  } else {
    const state = getDocState(doc);
    const mainWorldCount = options.queryMainWorldErrors !== false ? queryPageErrorCountFromBridge(doc) : null;
    pageErrorCount = Math.max(mainWorldCount ?? 0, state.isolatedErrorCount);
  }

  return {
    url,
    textLength,
    documentHeight,
    isScrollable,
    linkCount,
    formControlCount,
    visibleImageCount,
    pageErrorCount
  };
}

export function readPage(request: ReadPageRequest = {}, doc: Document = document): ReadPageResult {
  return withCodeBoxVerdicts(() => runWalk(readPageSteps(request, doc)));
}

const pendingReads = new WeakMap<Document, Promise<unknown>>();

/**
 * readPage, with the walk split into batches so a big page stays responsive. Output is identical for an unchanged
 * DOM. Reads of one document run one at a time, so interactive refs and "new since last read" marks stay consistent.
 * html mode still runs in one task: its live-to-clone masking pairs elements by position and must not see mutations.
 * A read the background stops waiting for (the 15 s bridge timeout) keeps running, and delays the next queued read.
 * The result's snapshot is taken (torn-checked) before the walk starts, so it can predate changes the walk then sees.
 */
export function readPageInBatches(request: ReadPageRequest = {}, doc: Document = document): Promise<ReadPageResult> {
  const read = async (): Promise<ReadPageResult> => {
    const snapshot = await capturePageStateSnapshotInBatches(doc);
    // The snapshot's last slice and the walk's first would otherwise run in one task.
    await yieldToPage();
    return runWalkInBatches(readPageSteps(request, doc, snapshot), doc);
  };
  const run = (pendingReads.get(doc) ?? Promise.resolve()).then(read, read);
  pendingReads.set(doc, run);
  return run;
}

/** read_page's interactive mode alone, for the iPhone app: it takes no snapshot, which would send events the page can see. */
export function readInteractiveInBatches(
  request: Pick<ReadPageRequest, 'selector' | 'maxChars'> = {},
  doc: Document = document
): Promise<{ content: string; refScope: string }> {
  function* steps(): Walk<{ content: string; refScope: string }> {
    const selector = request.selector?.trim();
    const root = readRoot(selector, doc);
    const maxChars = Math.max(1, Math.floor(request.maxChars ?? DEFAULT_INTERACTIVE_MAX_CHARS));
    const content = root ? (yield* interactiveSteps(doc, root, maxChars, Boolean(selector))).content : '';
    return { content, refScope: getDocState(doc).refScope };
  }
  const read = (): Promise<{ content: string; refScope: string }> => runWalkInBatches(steps(), doc);
  const run = (pendingReads.get(doc) ?? Promise.resolve()).then(read, read);
  pendingReads.set(doc, run);
  return run;
}

const SNAPSHOT_BATCHED_TRIES = 2;
const snapshotStats = { batched: 0, torn: 0, fallback: 0 };

/**
 * How many batched snapshot tries ran, how many were torn, and how many snapshots fell back to one task, since the
 * content script loaded. Cumulative: compare two readings to measure a stretch of work.
 */
export function getSnapshotStats(): { batched: number; torn: number; fallback: number } {
  return { ...snapshotStats };
}

/**
 * capturePageStateSnapshot in batches: its visible-text walk covers the whole page. A snapshot is compared with the
 * next one to tell the agent whether its action broke the page, so it must not mix two versions of a page that swapped
 * its content during a pause: such a walk is restarted, and after SNAPSHOT_BATCHED_TRIES torn tries the snapshot is
 * taken in one task. Not queued behind reads, which can outlive the background's wait.
 */
export async function capturePageStateSnapshotInBatches(doc: Document = document): Promise<PageStateSnapshot> {
  for (let tries = 0; tries < SNAPSHOT_BATCHED_TRIES; tries += 1) {
    snapshotStats.batched += 1;
    try {
      return await runWalkInBatches(snapshotSteps(doc, {}), doc, true);
    } catch (error) {
      if (!(error instanceof TornWalkError)) {
        throw error;
      }
      snapshotStats.torn += 1;
    }
  }
  snapshotStats.fallback += 1;
  return capturePageStateSnapshot(doc);
}

function readRoot(selector: string | undefined, doc: Document): Element | null {
  if (!selector) {
    return doc.documentElement ?? doc.body;
  }
  let root: Element | null;
  try {
    root = doc.querySelector(selector);
  } catch (error) {
    throw new PageBridgeError('invalidSelector', `Invalid CSS selector: ${selector}`, { cause: error });
  }
  if (!root) {
    throw new PageBridgeError('notFound', `No element matched selector: ${selector}`);
  }
  return root;
}

function* readPageSteps(request: ReadPageRequest, doc: Document, preparedSnapshot?: PageStateSnapshot): Walk<ReadPageResult> {
  const mode: ReadPageMode = request.mode ?? 'structure';
  if (mode !== 'structure' && mode !== 'text' && mode !== 'html' && mode !== 'interactive') {
    throw new PageBridgeError('invalidArguments', `Unsupported read_page mode: ${String(mode)}`);
  }

  const defaultMax = mode === 'structure' ? DEFAULT_STRUCTURE_MAX_CHARS : mode === 'text' ? DEFAULT_TEXT_MAX_CHARS : DEFAULT_HTML_MAX_CHARS;
  const rawMaxChars = typeof request.maxChars === 'number' && Number.isFinite(request.maxChars) ? request.maxChars : defaultMax;
  const maxChars = Math.max(1, Math.floor(rawMaxChars));

  const selector = request.selector?.trim();
  const root = readRoot(selector, doc);

  const win = doc.defaultView;
  const url = String(win?.location?.href ?? doc.URL ?? '');
  const title = collapseSpaces(doc.title || '');
  const lang = doc.documentElement?.lang?.trim() || 'unknown';
  const linksCount = doc.querySelectorAll('a[href]').length;
  const snapshot = preparedSnapshot ?? (yield* snapshotSteps(doc, {}));

  if (!root) {
    return {
      url,
      title,
      lang,
      mode,
      content: '',
      truncated: false,
      totalChars: 0,
      linksCount,
      snapshot
    };
  }

  if (mode === 'structure') {
    const built = yield* structureSteps(doc, root, selector, maxChars);
    return {
      url,
      title,
      lang,
      mode,
      content: built.content,
      truncated: built.truncated,
      totalChars: built.totalChars,
      linksCount: built.linksCount,
      snapshot
    };
  }

  if (mode === 'interactive') {
    const budget = Number.isFinite(request.maxChars) ? maxChars : DEFAULT_INTERACTIVE_MAX_CHARS;
    const built = yield* interactiveSteps(doc, root, budget, Boolean(selector));
    return { url, title, lang, mode, ...built, linksCount, snapshot, refScope: getDocState(doc).refScope };
  }

  if (mode === 'text') {
    const textRoot = !selector && doc.body ? doc.body : root;
    const fullText = yield* visibleTextSteps(textRoot, win, Number.POSITIVE_INFINITY);
    const totalChars = fullText.length;
    const truncated = totalChars > maxChars;
    return {
      url,
      title,
      lang,
      mode,
      content: truncated ? fullText.slice(0, maxChars) : fullText,
      truncated,
      totalChars,
      linksCount,
      snapshot
    };
  }

  // mode === 'html' (clone detached node; never mutate live DOM)
  const clone = root.cloneNode(true) as Element;
  maskSensitiveClone(root, clone);
  // What WukongMind draws on <html> is not the page's: out of the copy, after masking, which pairs elements by position.
  for (const mark of Array.from(root.children).flatMap((el, i) => (AGENT_MARKS.has(el) ? [clone.children[i]] : []))) mark?.remove();
  const sanitizedHtml = sanitizeDetachedClone(clone);
  const totalChars = sanitizedHtml.length;
  const truncated = totalChars > maxChars;
  return {
    url,
    title,
    lang,
    mode,
    content: truncated ? sanitizedHtml.slice(0, maxChars) : sanitizedHtml,
    truncated,
    totalChars,
    linksCount,
    snapshot
  };
}

const INTERACTIVE_TAGS = new Set(['BUTTON', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const INTERACTIVE_ROLES = new Set([...CONTROL_ROLES, 'link', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem']);
// Order matters: a label-like value (LABEL_ATTRS) repeating an earlier value is dropped.
const LABEL_ATTRS = new Set(['aria-label', 'placeholder', 'title', 'alt', 'label']);
const INTERACTIVE_ATTRS = 'id type name role aria-label placeholder title alt href aria-expanded aria-checked aria-selected'.split(' ');
const INTERACTIVE_ATTR_LIMIT = 20;
const INTERACTIVE_TEXT_LIMIT = 60;
const FIELD_LABEL_LIMIT = 40;
const READ_OPTION_LIMIT = 12;
const READ_OPTION_TEXT_LIMIT = 30;
// Inside a label these carry values or option lists, not the label's words.
const LABEL_SKIPPED_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'DATALIST']);

// Page text cannot forge ref lines or close a quoted value: these characters print as look-alikes.
const NEUTRAL_CHARS: Readonly<Record<string, string>> = { '<': '‹', '>': '›', '[': '⟦', ']': '⟧', '"': '″' };

function cutValue(value: string, limit: number): string {
  const text = collapseSpaces(value).replace(/[<>[\]"]/g, ch => NEUTRAL_CHARS[ch] ?? ch);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function hasRealLayout(doc: Document): boolean {
  const rect = doc.body?.getBoundingClientRect?.();
  return Boolean(rect && (rect.width > 0 || rect.height > 0));
}

// False for empty boxes, 1px decoys and boxes placed off the page's left or top edge (call only with real layout).
function isBoxed(el: Element, win: Window | null): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1 && rect.right + (win?.scrollX ?? 0) > 0 && rect.bottom + (win?.scrollY ?? 0) > 0;
}

// Top-layer hit test for cursor-only candidates: the centre must hit the element or a descendant when it is on screen.
function isCoveredAtCentre(el: Element, doc: Document): boolean {
  const win = doc.defaultView;
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (!win || x < 0 || y < 0 || x > win.innerWidth || y > win.innerHeight) {
    return false;
  }
  const root = el.getRootNode() as Document | ShadowRoot;
  const hit = typeof root.elementFromPoint === 'function' ? root.elementFromPoint(x, y) : null;
  return hit !== null && !el.contains(hit);
}

function isInteractiveElement(el: Element, style: CSSStyleDeclaration | null, layout: boolean, doc: Document): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT') {
    return (el.getAttribute('type') ?? '').toLowerCase() !== 'hidden';
  }
  if (tag === 'A') {
    return el.hasAttribute('href');
  }
  const role = el.getAttribute('role')?.trim().toLowerCase() ?? '';
  const tabIndex = Number.parseInt(el.getAttribute('tabindex') ?? '', 10);
  if (INTERACTIVE_TAGS.has(tag) || INTERACTIVE_ROLES.has(role) || el.hasAttribute('onclick') || isEditableHost(el) || tabIndex >= 0) {
    return true;
  }
  if (style?.cursor !== 'pointer') {
    return false;
  }
  const parent = el.parentElement;
  const parentCursor = parent ? getComputedStyleSafe(parent, doc.defaultView)?.cursor : undefined;
  return parentCursor !== 'pointer' && !(layout && isCoveredAtCentre(el, doc));
}

// A label's words: its shown text without the fields inside it, the field itself, editor or private host text; bounded.
function labelWords(root: Element, field: Element): string {
  const win = root.ownerDocument.defaultView;
  const layout = hasRealLayout(root.ownerDocument);
  const empty = (el: Element): boolean => {
    const rect = layout ? el.getBoundingClientRect() : null;
    return rect !== null && rect.width === 0 && rect.height === 0;
  };
  const chunks: string[] = [];
  let size = 0;
  let visits = 0;
  const walk = (node: Node): void => {
    visits += 1;
    if (size > FIELD_LABEL_LIMIT * 4 || visits > 400) {
      return;
    }
    if (node.nodeType === 3) {
      chunks.push(node.nodeValue ?? '');
      size += node.nodeValue?.length ?? 0;
      return;
    }
    const el = node as Element;
    const skipped = el === field || LABEL_SKIPPED_TAGS.has(el.tagName) || IGNORED_CONTENT_TAGS.has(el.tagName);
    if (node.nodeType === 1 && !skipped && !isEditableHost(el) && !isHiddenBySelf(el, win) && !empty(el)) {
      for (const child of Array.from(el.childNodes)) walk(child);
    }
  };
  walk(root);
  return collapseSpaces(chunks.join(' '));
}

// The field's name as a screen reader computes it, in short: aria-labelledby, else (without aria-label, which is
// printed already) the <label> elements of a form field. A placeholder is printed as itself.
function fieldLabel(el: Element): string {
  const root = el.getRootNode() as Document | ShadowRoot;
  const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).slice(0, 8);
  const byId = ids.map(id => root.getElementById?.(id) ?? el.ownerDocument.getElementById(id));
  const words = (nodes: (Element | null)[]): string => nodes.map(node => (node ? labelWords(node, el) : '')).join(' ');
  const labelled = collapseSpaces(words(byId));
  // A <label for> pointing at a button is a decoy as often as a name: the button shows its own text.
  const labels = LABEL_SKIPPED_TAGS.has(el.tagName) ? Array.from((el as HTMLInputElement).labels ?? []) : [];
  return labelled || (el.hasAttribute('aria-label') ? '' : collapseSpaces(words(labels)));
}

// The listbox whose options a select-like control offers: itself, or a combobox's shown popup.
function optionOwner(el: Element, win: Window | null): Element | null {
  const role = el.getAttribute('role');
  if (role === 'listbox') {
    return el;
  }
  if (role !== 'combobox') {
    return null;
  }
  const id = (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').split(/\s+/)[0] ?? '';
  const root = el.getRootNode() as Document | ShadowRoot;
  const popup = (id && root.getElementById?.(id)) || el.querySelector('[role=listbox]');
  const shown = popup?.getAttribute('role') === 'listbox' && !popup.closest('[hidden]') && !isHiddenBySelf(popup, win);
  return shown ? popup : null;
}

// Saved cards, account emails and phone numbers sit in plain selects and listboxes: emails, card-like runs (12+ digits),
// phone-like runs (7+ digits, 9+ when only single spaces separate them, never a date or year range) and last-four forms
// ("ending (in|with) 4242", "**** 4242", "...4242", "x4242") are masked. Sizes, prices, zip codes and other short numbers
// stay, so choices remain distinct. Spaces are collapsed first (no-break, thin and zero-width ones cannot split a run)
// and any decimal digit counts (Arabic-Indic, fullwidth). Shortcut: a brand and four digits ("Mastercard 4242") stays.
const DIGIT = '\\p{Nd}';
const DATE_OR_RANGE = new RegExp(
  `^(${DIGIT}{4}[-/.]${DIGIT}{1,2}[-/.]${DIGIT}{1,2}|${DIGIT}{1,2}[-/.]${DIGIT}{1,2}[-/.]${DIGIT}{4}|(?:19|20)${DIGIT}{2}\\s?[-–/]\\s?(?:19|20)${DIGIT}{2})$`,
  'u'
);
const CARD_RUN = new RegExp(`${DIGIT}(?:[ -]?${DIGIT}){11,}`, 'gu');
// "(" counts only at the start of a run, so "Model 3 (2019-2020)" is a model and a year range.
const PHONE_RUN = new RegExp(`\\+?\\(?${DIGIT}(?:[ ).-]{0,2}${DIGIT}){6,}`, 'gu');
const LAST_FOUR = new RegExp(
  `(\\bending(?:\\s+(?:in|with))?\\s+|(?<![\\w\\p{Nd}])[x×]|[•*]{2,}\\s?|(?:\\.{2,}|…)\\s?)${DIGIT}{4}(?!${DIGIT})`,
  'giu'
);
function maskPersonal(text: string): string {
  const phone = (run: string): string => {
    const digits = run.match(/\p{Nd}/gu)?.length ?? 0;
    const spacedOnly = /^[\p{Nd} ]+$/u.test(run);
    return DATE_OR_RANGE.test(run.replace(/^\+?\(/, '')) || (spacedOnly && digits < 9) ? run : '••••';
  };
  return collapseSpaces(text)
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '…@…')
    .replace(CARD_RUN, '••••')
    .replace(PHONE_RUN, phone)
    .replace(LAST_FOUR, '$1••••');
}

// The first options of a select, listbox or open combobox as "text" (value when it differs), then how many more.
// Nothing for a private choice, judged as select_option and type judge it.
function describeOptions(el: Element): string {
  const win = el.ownerDocument.defaultView;
  const native = el.tagName === 'SELECT';
  const owner = native ? el : optionOwner(el, win);
  if (!owner || privateMark(el, false) || privateMark(owner, false)) {
    return '';
  }
  const all = native
    ? Array.from((el as HTMLSelectElement).options)
    : Array.from(owner.querySelectorAll('[role=option]')).filter(o => o.closest('[role=listbox]') === owner);
  const loose = (text: string): string => collapseSpaces(text).toLowerCase();
  const items: string[] = [];
  let more = 0;
  for (const option of all) {
    if (option.closest('[hidden]')) {
      continue;
    }
    if (items.length >= READ_OPTION_LIMIT) {
      more += 1;
    } else if (getComputedStyleSafe(option, win)?.display !== 'none') {
      const text = maskPersonal(optionText(option));
      const value = maskPersonal(native ? (option as HTMLOptionElement).value : '');
      const shownValue = value && loose(value) !== loose(text) ? ` (${cutValue(value, INTERACTIVE_ATTR_LIMIT)})` : '';
      items.push(`"${cutValue(text, READ_OPTION_TEXT_LIMIT)}"${shownValue}`);
    }
  }
  return items.length ? `options: ${[...items, ...(more ? [`+${more} more`] : [])].join(', ')}` : '';
}

function describeInteractive(el: Element, scroll: string, interactive: boolean): string {
  const tagName = el.tagName.toLowerCase();
  const tag = /^[a-z][a-z0-9-]*$/.test(tagName) ? tagName : 'el';
  const parts: string[] = [tag];
  const seen = new Set<string>();
  const add = (name: string, raw: string | null | undefined, limit = INTERACTIVE_ATTR_LIMIT): void => {
    const value = raw ? cutValue(raw, limit) : '';
    if (value && !(LABEL_ATTRS.has(name) && seen.has(value)) && !(name === 'role' && value === tag)) {
      seen.add(value);
      parts.push(`${name}="${value}"`);
    }
  };
  // An option-like line is a choice: its text and names are masked as option lists are.
  const choice = /^(option|menuitemradio|treeitem)$/.test(el.getAttribute('role') ?? '');
  const shown = (text: string): string => (choice ? maskPersonal(text) : text);
  for (const name of INTERACTIVE_ATTRS) {
    const value = el.getAttribute(name);
    add(name, value && shown(value));
  }
  const field = el as HTMLInputElement;
  const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
  const sensitive = isSensitiveField(el);
  const raw = isField || !interactive ? '' : extractVisibleText(el, el.ownerDocument.defaultView, INTERACTIVE_TEXT_LIMIT);
  // Only a field, or an element with no text of its own, is named by a label: a button shows what it says.
  const named = isField || isEditableHost(el) || /^(textbox|searchbox|combobox|listbox)$/.test(el.getAttribute('role') ?? '');
  if (interactive && (named || !raw.trim())) {
    add('label', fieldLabel(el), FIELD_LABEL_LIMIT);
  }
  if (!['checkbox', 'radio'].includes(field.type) && (isField ? field.value : sensitive && el.textContent?.trim())) {
    if (sensitive) {
      parts.push('value=[masked]');
    } else {
      add('value', tag === 'select' ? maskPersonal(field.value) : field.value);
    }
  }
  for (const flag of ['checked', 'selected', 'disabled'] as const) {
    if ((el as unknown as Record<string, unknown>)[flag] === true) {
      parts.push(flag);
    }
  }
  if (!interactive) {
    return `<${parts.join(' ')}>${scroll}`;
  }
  const text = (sensitive ? '' : describeOptions(el)) || (sensitive ? '' : cutValue(shown(raw), INTERACTIVE_TEXT_LIMIT));
  return `${text ? `<${parts.join(' ')}>${text} />` : `<${parts.join(' ')} />`}${scroll}`;
}

function describeScroll(el: Element, style: CSSStyleDeclaration | null): string {
  if (!style || !/^(auto|scroll|overlay)$/.test(style.overflowY) || el === el.ownerDocument.body) {
    return '';
  }
  const { scrollHeight, clientHeight, scrollTop } = el as HTMLElement;
  if (!(clientHeight > 0) || scrollHeight <= clientHeight + 4) {
    return '';
  }
  const pages = (px: number): string => (Math.max(0, px) / clientHeight).toFixed(1);
  return ` scrolls: ${pages(scrollTop)} pages above, ${pages(scrollHeight - clientHeight - scrollTop)} below`;
}

// Cheap match for counting what the budget cut off: no styles, no text.
const INTERACTIVE_SELECTOR =
  'a[href], button, input:not([type=hidden]), select, textarea, summary, [role], [tabindex], [onclick], [contenteditable]';

function* interactiveSteps(
  doc: Document,
  root: Element,
  maxChars: number,
  scoped: boolean
): Walk<{ content: string; totalChars: number; truncated: boolean }> {
  const win = doc.defaultView;
  const state = getDocState(doc);
  const layout = hasRealLayout(doc);
  const viewportH = win?.innerHeight || doc.documentElement?.clientHeight || 1;
  const scrollY = win?.scrollY ?? 0;
  const pages = (px: number): string => (Math.max(0, px) / viewportH).toFixed(1);
  const header = [
    `Page: ${cutValue(doc.title || '(untitled)', 200)}`,
    `URL: ${cutValue(String(win?.location?.href ?? doc.URL ?? ''), 500)}`,
    'Each line is [ref]<tag attributes>text />; *[ref] appeared since your previous read; tabs show nesting. Page text shows < > [ ] " as ‹ › ⟦ ⟧ ″.',
    'label="…" is a field\'s label; options: lists the first options as "text" (value, when it differs).',
    `${pages(scrollY)} pages above`
  ].join('\n');
  const footer = `${pages(computeDocumentHeight(doc) - scrollY - viewportH)} pages below`;
  const budget = maxChars - footer.length - 80;

  for (const [ref, weak] of state.refs) {
    if (!weak.deref()) {
      state.refs.delete(ref);
    }
  }
  // A scoped read adds to what was shown, so the next full read does not mark everything outside the scope as new.
  const previous = state.lastShown;
  const shown = scoped && previous ? previous : new WeakSet<Element>();
  const lines: string[] = [header];
  let used = header.length;
  let full = false;
  let hidden = 0;
  const start = root === doc.documentElement && doc.body ? doc.body : root;
  const live = start.isConnected;
  const seen = new WeakSet<Element>();

  function* walk(el: Element, depth: number): Walk {
    yield;
    // An element the page removed while the read was paused gets no line and no ref; one it moved is walked once.
    if ((live && !el.isConnected) || seen.has(el)) {
      return;
    }
    seen.add(el);
    if (full) {
      hidden += el.matches(INTERACTIVE_SELECTOR) ? 1 : 0;
    } else if (IGNORED_CONTENT_TAGS.has(el.tagName) || isHiddenBySelf(el, win) || isInsideClosedDetails(el)) {
      return;
    }
    let next = depth;
    if (!full) {
      const style = getComputedStyleSafe(el, win);
      const boxed = !layout || isBoxed(el, win);
      const scroll = boxed ? describeScroll(el, style) : '';
      const interactive = boxed && isInteractiveElement(el, style, layout, doc);
      if (scroll || interactive) {
        const ref = state.refOf.get(el) ?? state.nextRef;
        const isNew = previous !== null && !previous.has(el);
        const line = `${'\t'.repeat(Math.min(depth, 8))}${isNew ? '*' : ''}[${ref}]${describeInteractive(el, scroll, interactive)}`;
        if (used + line.length + 1 > budget) {
          full = true;
          hidden += 1;
        } else {
          if (ref === state.nextRef) {
            state.nextRef += 1;
            state.refOf.set(el, ref);
          }
          state.refs.set(ref, new WeakRef(el));
          shown.add(el);
          lines.push(line);
          used += line.length + 1;
          next = depth + 1;
        }
      }
    }
    const children = isSensitiveField(el) ? [] : [...Array.from(el.children), ...Array.from(el.shadowRoot?.children ?? [])];
    for (const child of children) {
      yield* walk(child, next);
    }
  }
  yield* walk(start, 0);
  state.lastShown = shown;

  if (hidden > 0) {
    lines.push(`[truncated: about ${hidden} more elements not shown; read_page with a selector to see them]`);
  }
  lines.push(footer);
  const content = lines.join('\n').slice(0, maxChars);
  return { content, totalChars: used + hidden * 40, truncated: hidden > 0 };
}

function staleOrUnknown(code: 'STALE_REF' | 'UNKNOWN_REF', ref: unknown): PageBridgeError {
  const reason =
    code === 'STALE_REF' ? 'is stale: the page changed, hid it or navigated since it was read' : 'was never shown on this page';
  return new PageBridgeError(
    code,
    `Ref ${String(ref)} ${reason}. Call read_page with mode 'interactive' again and use a ref from that output.`
  );
}

// Resolves a ref from an interactive read to its live, rendered node. `scope` is the read's refScope: every document
// numbers its refs from 1, so a ref alone could name another document's element. Fails closed; never guesses.
export function resolveRef(ref: unknown, scope: string, doc: Document = document): Element {
  const state = getDocState(doc);
  if (scope !== state.refScope) {
    throw staleOrUnknown('STALE_REF', ref);
  }
  const n = typeof ref === 'number' ? ref : typeof ref === 'string' && /^\d+$/.test(ref.trim()) ? Number(ref) : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n >= state.nextRef) {
    throw staleOrUnknown('UNKNOWN_REF', ref);
  }
  const el = state.refs.get(n)?.deref();
  const win = doc.defaultView;
  if (!el?.isConnected || el.ownerDocument !== doc || hasHiddenAncestorOrSelf(el, win) || (hasRealLayout(doc) && !isBoxed(el, win))) {
    throw staleOrUnknown('STALE_REF', ref);
  }
  return el;
}

// Click on a ref (design section A): actionability checks, the pointer sequence at the centre, a receipt.
type ClickCheck = 'connected' | 'visible' | 'enabled' | 'covered' | 'stable';
type ClickPoint = { x: number; y: number };

const CLICK_TEXT_LIMIT = 65_536;
// Elements a click activates or forwards; one above the ref on the composed path would receive the click instead.
// Any a or area counts, so an SVG link (xlink:href) is caught too. Editable content has no activation behaviour.
const ACTIVATING = 'a, area, button, input, select, textarea, summary, label';
export const SHADOW_HOST = /-|^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/;
// A clip-path that leaves nothing: a zero circle or ellipse, or inset() whose top+bottom or left+right reach 100%.
function clipsAll(clip = ''): boolean {
  const inset = /^inset\(([^)]*)\)/.exec(clip)?.[1]?.split(/\s+round\s+/)[0] ?? '';
  const [top = 0, right = top, bottom = top, left = right] = inset
    .split(/\s+/)
    .filter(Boolean)
    .map(v => (v.endsWith('%') ? Number.parseFloat(v) : 0));
  return /^(circle|ellipse)\(\s*0(px|%)?[\s)]/.test(clip) || top + bottom >= 100 || left + right >= 100;
}
export const composedParent = (node: Node): Node | null =>
  (node as Element).assignedSlot ?? (node.nodeType === 11 ? (node as ShadowRoot).host : node.parentNode);

// Text as Your step judges it: NFKD without marks or format characters, but kana voicing marks (U+3099, U+309A)
// recompose so パスワード stays itself; a mark left over is dropped.
export function judgedText(text: string): string {
  return collapseSpaces(
    text
      .normalize('NFKD')
      .replace(/(?![\u3099\u309a])[\p{M}\p{Cf}]/gu, '')
      .normalize('NFKC')
      .replace(/\p{M}/gu, '')
  );
}

/**
 * The element as the Your step check judges it, whole: visible text, every text node (hidden too) and again without
 * text drawn invisibly (a wide variant and a narrow one that skips only exact zeros), every ::marker, ::before and ::after, open shadow roots
 * and slotted nodes, joined with and without spaces and in reverse (word and character order), then labels, alt text,
 * the resolved destinations (href or SVG xlink:href, formaction, owner form action), type, name, autocomplete and the rest. Normalised (NFKD)
 * without marks or format characters (kana recomposed with their voicing marks), never cut; text over 64 KB is refused rather than judged in part.
 */
export function describeClickTarget(el: Element): string {
  const win = el.ownerDocument.defaultView;
  const root = el.getRootNode() as Document | ShadowRoot;
  const attr = (name: string): string => el.getAttribute(name) ?? '';
  const ids = attr('aria-labelledby').split(/\s+/).filter(Boolean);
  const form = root.getElementById?.(attr('form')) ?? (el as HTMLButtonElement).form ?? el.closest('form');
  const resolved = (value: string | null): string =>
    value && URL.canParse(value, el.baseURI) ? new URL(value, el.baseURI).href : (value ?? '');
  const texts: string[] = [];
  const drawn: string[] = [];
  const narrow: string[] = [];
  let size = 0;
  const pseudo = (node: Node, which: string): string => {
    const content = node.nodeType === 1 ? (win?.getComputedStyle(node as Element, which).content ?? '') : '';
    return /^(none|normal)?$/.test(content) ? '' : content;
  };
  const style = (node: Node): CSSStyleDeclaration | undefined =>
    (node.nodeType === 1 ? win?.getComputedStyle(node as Element) : undefined) ?? undefined;
  const alpha = (color = ''): number =>
    color === 'transparent' ? 0 : Number(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/.exec(color)?.[1] ?? 1);
  const layout = hasRealLayout(el.ownerDocument);
  // Text surely drawn invisibly: under 1 px² on screen, or under an ancestor (up to el) with a clip-path that clips to
  // nothing (clipsAll), a combined opacity under 0.1, or a text colour or fill under 0.1 alpha that no visible
  // text-shadow draws (a transparent fill with background-clip: text over a background image is gradient text, shown).
  const invisible = (text: Node): boolean => {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(text);
    const area = Array.from(range.getClientRects()).reduce((sum, r) => sum + r.width * r.height, 0);
    let opacity = 1;
    for (let node = text.parentElement; node; node = node === el ? null : node.parentElement) {
      const s = style(node);
      opacity *= Number(s?.opacity || 1);
      const shadowed = [...(s?.textShadow ?? '').matchAll(/rgba?\([^)]*\)/g)].some(([color]) => alpha(color) >= 0.1);
      const gradient = [s?.backgroundClip, s?.webkitBackgroundClip].includes('text') && (s?.backgroundImage ?? 'none') !== 'none';
      const faded = !shadowed && (alpha(s?.color) < 0.1 || (!gradient && alpha(s?.webkitTextFillColor) < 0.1));
      if (s?.fontSize === '0px' || clipsAll(s?.clipPath) || opacity < 0.1 || faded) {
        return true;
      }
    }
    return layout && area < 1;
  };
  const walk = (node: Node): void => {
    const listStyle = style(node)?.listStyleType ?? '';
    const marker = `${pseudo(node, '::marker')}${/^["']/.test(listStyle) ? listStyle : ''}`;
    texts.push(node.nodeType === 3 ? (node.nodeValue ?? '') : `${marker}${pseudo(node, '::before')}`);
    if (node.nodeType === 3 && !invisible(node)) {
      drawn.push(node.nodeValue ?? '');
    }
    // The narrow variant skips only exact zeros, so a clip-path or gradient text (transparent fill) still reads as shown.
    const own = node.nodeType === 3 && node.parentElement ? style(node.parentElement) : undefined;
    if (node.nodeType === 3 && !(own?.fontSize === '0px' || own?.opacity === '0' || alpha(own?.color) === 0)) {
      narrow.push(node.nodeValue ?? '');
    }
    size += texts[texts.length - 1]?.length ?? 0;
    if (size > CLICK_TEXT_LIMIT) {
      throw new PageBridgeError('NOT_TARGET', "Click not sent: the element's text is too long to check (over 64 KB). Nothing was clicked.");
    }
    const slotted = (node as HTMLSlotElement).assignedNodes?.() ?? [];
    for (const child of [...((node as Element).shadowRoot?.childNodes ?? []), ...slotted, ...node.childNodes]) {
      walk(child);
    }
    texts.push(pseudo(node, '::after'));
  };
  walk(el);
  const shown = texts.join(' ');
  const parts = [
    el.tagName.toLowerCase(),
    extractVisibleText(el, win),
    shown,
    texts.join(''),
    drawn.join(''),
    narrow.join(''),
    shown.split(/\s+/).reverse().join(' '),
    [...shown].reverse().join(''),
    ...ids.map(id => root.getElementById?.(id)?.textContent ?? ''),
    ...Array.from((el as HTMLInputElement).labels ?? [], label => label.textContent ?? ''),
    ...[el, ...Array.from(el.querySelectorAll('img[alt]'))].map(img => img.getAttribute('alt') ?? ''),
    attr('aria-label'),
    attr('form'),
    resolved(el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href')),
    resolved(el.getAttribute('formaction')),
    resolved(form?.getAttribute('action') ?? null),
    ...['type', 'name', 'id', 'autocomplete', 'role', 'value', 'placeholder', 'title'].map(attr)
  ];
  // A label's checkbox or radio is what a click on it may change (unclickableLabelControl): judged with it.
  const control = el.tagName === 'LABEL' ? checkOrRadio((el as HTMLLabelElement).control) : null;
  return judgedText([...parts, control ? describeClickTarget(control) : ''].join(' '));
}

// What the user sees on an Ask card: the element's role and short accessible name. The classifier string (describeClickTarget
// and friends) is a safety check and never shown; this is built separately, so no reversed copy or JSON can reach the card.
const LABEL_LIMIT = 60;
const INPUT_ROLES: Record<string, string> = {
  checkbox: 'checkbox',
  radio: 'radio',
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button'
};

function labelRole(el: Element): string {
  const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0] ?? '';
  const tag = el.localName;
  if (['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox'].includes(explicit)) return explicit;
  if (tag === 'button') return 'button';
  if (tag === 'a') return 'link';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'input') return INPUT_ROLES[(el as HTMLInputElement).type] ?? 'textbox';
  return (tag === 'label' && checkOrRadio((el as HTMLLabelElement).control)?.type.toLowerCase()) || 'element';
}

export function describeLabel(el: Element): { role: string; name?: string; alias?: string; unseen?: true; secret?: true } {
  const role = labelRole(el);
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  // Only what the user can see counts as drawn: the element's own text, or a field's <label>.
  const seen = (node: Element | null | undefined): string =>
    cleanLabelText(node ? extractVisibleText(node, win, LABEL_LIMIT * 4) : '', LABEL_LIMIT) ?? '';
  // An icon or emoji alone is not a name; the accessible name then says what it is.
  const onlyIfWords = (text: string): string => (/[\p{L}\p{N}]/u.test(text) ? text : '');
  const field = el as HTMLInputElement;
  const isField = ['input', 'textarea', 'select'].includes(el.localName);
  const aria = (name: string): string => cleanLabelText(el.getAttribute(name), LABEL_LIMIT) ?? '';
  // A field's <label> or, when empty, its placeholder is drawn on the page; so is an element's own text.
  const drawn = isField
    ? (Array.from(field.labels ?? [], label => seen(label)).find(Boolean) ?? aria('placeholder'))
    : onlyIfWords(seen(el));
  const byIds = (el.getAttribute('aria-labelledby') ?? '')
    .split(/\s+/)
    .map(id => seen(doc.getElementById(id)))
    .filter(Boolean)
    .join(' ');
  const accessible = byIds || aria('aria-label');
  const fallback = [
    el.localName === 'input' && role === 'button' ? (cleanLabelText(field.value, LABEL_LIMIT) ?? '') : '',
    aria('alt'),
    aria('title'),
    aria('placeholder')
  ].find(Boolean);
  const name = drawn || accessible || fallback || '';
  // The page may name an element one thing and draw another: the card shows what is drawn and, beside it, the other name.
  const alias = drawn && onlyIfWords(accessible) && accessible.toLowerCase() !== drawn.toLowerCase() ? accessible : '';
  // A password or one-time-code field: the card masks what is typed into it.
  // Nothing is drawn: the name is only what the page says, and the card must not pass it off as on screen.
  const unseen = !drawn && name;
  return {
    role,
    ...(name ? { name } : {}),
    ...(alias ? { alias } : {}),
    ...(unseen ? { unseen: true as const } : {}),
    ...(isSensitiveField(el) ? { secret: true as const } : {})
  };
}

// One animation frame; a hidden tab runs none, so a short timer stands in.
function nextFrame(win: Window | null): Promise<void> {
  return new Promise(resolve => {
    win?.requestAnimationFrame?.(() => resolve());
    setTimeout(resolve, 100);
  });
}

// The element at the centre, or why the click would not reach the element there.
function coveredReason(el: Element, { x, y }: ClickPoint): string | undefined {
  const hit = (el.getRootNode() as Document | ShadowRoot).elementFromPoint?.(x, y) ?? null;
  if (hit && /^I?FRAME$/.test(hit.tagName)) {
    return 'a frame is at its centre; content in frames is not reachable';
  }
  return hit && el.contains(hit)
    ? undefined
    : hit
      ? `<${hit.tagName.toLowerCase()}> is on top of its centre`
      : 'its centre is outside the window';
}

// The centre of the element. A link on two lines has two boxes, and the centre of both together may lie in neither, on the
// text around the link: then the centre of the first box, as WebDriver takes it.
function centreOf(el: Element): ClickPoint {
  const middle = (box: DOMRect): ClickPoint => ({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
  const centre = middle(el.getBoundingClientRect());
  const boxes = Array.from(el.getClientRects()).filter(box => box.width > 0 && box.height > 0);
  const { x, y } = centre;
  const inside = boxes.some(box => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
  return boxes.length > 1 && !inside ? middle(boxes[0] as DOMRect) : centre;
}

// The point to click in the element as it is now, or the check that fails.
function clickPoint(el: Element, doc: Document): ClickPoint | [ClickCheck, string] {
  if (!el.isConnected) {
    return ['connected', 'the element was removed from the page'];
  }
  const win = doc.defaultView;
  const box = el.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0 || getComputedStyleSafe(el, win)?.visibility === 'hidden') {
    return ['visible', 'it has no visible box on the page'];
  }
  if (el.matches(':disabled') || el.closest('[aria-disabled="true"], [inert]')) {
    return ['enabled', 'it or a container is disabled'];
  }
  const point = centreOf(el);
  const covered = coveredReason(el, point);
  return covered ? ['covered', covered] : point;
}

async function checkClickable(el: Element, doc: Document): Promise<ClickPoint | [ClickCheck, string]> {
  if (el.isConnected) {
    el.scrollIntoView?.({ block: 'center', inline: 'center' });
  }
  const point = clickPoint(el, doc);
  if (Array.isArray(point)) {
    return point;
  }
  const box = el.getBoundingClientRect();
  await nextFrame(doc.defaultView);
  await nextFrame(doc.defaultView);
  const after = el.getBoundingClientRect();
  if (after.left !== box.left || after.top !== box.top || after.width !== box.width || after.height !== box.height) {
    return ['stable', 'it is still moving'];
  }
  return point;
}

const EDITABLE = '[contenteditable]:not([contenteditable="false"])';
const FOCUSABLE = `a[href], area[href], button, input, select, textarea, summary, [tabindex], ${EDITABLE}`;

// Pointer and mouse events in W3C order at the centre, on the judged element itself (never an unjudged child). The
// press focuses the element, or its nearest focusable ancestor, as a real press does.
function dispatchPointerSequence(
  el: Element,
  { x, y }: ClickPoint,
  target: string,
  still = (): boolean => true,
  guard?: ActionGuard
): Element | null {
  const Pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, detail: 1 };
  const pointer = { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  el.dispatchEvent(new Pointer('pointerdown', { ...pointer, buttons: 1 }));
  if (el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }))) {
    ((el.matches(FOCUSABLE) ? el : (el.closest(`[tabindex], ${EDITABLE}`) ?? el)) as HTMLElement).focus?.({ preventScroll: true });
  }
  const focused = el.ownerDocument.activeElement;
  el.dispatchEvent(new Pointer('pointerup', { ...pointer, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
  // A pointer handler may have changed what the click would do (a formaction or tracking href set on pointerdown):
  // judged again first, and text grown past the limit counts as changed.
  let same = false;
  try {
    same = describeClickTarget(el) === target && still();
  } catch {
    // Too long to judge now.
  }
  if (!same) {
    throw new PageBridgeError(
      'TARGET_CHANGED',
      'The element changed while it was pressed: pointer events went out but the click was not sent. Read the page again and click again.'
    );
  }
  guard?.(el);
  el.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
  return focused;
}

/**
 * A caller's own last check: it throws when the action must not happen. It runs with the other checks before anything is
 * sent and, for a click, again in the same turn as the click event, so nothing on the page can change in between.
 */
export type ActionGuard = (el: Element) => void;

/** Clicks a ref once all checks pass. Retries checks only before anything is sent; never clicks twice. */
export async function clickRef(request: ClickRequest, doc: Document = document, guard?: ActionGuard): Promise<ClickResult> {
  const el = resolveRef(request.ref, String(request.scope ?? ''), doc);
  const control = await unclickableLabelControl(el, doc);
  const refuse = (): void => {
    refuseDisabledControl(control);
    refuseOtherReceiver(el, CLICK_WORDS, control);
    guard?.(el);
  };
  refuse();
  const checked = await actionableRef(el, request.ref, request.target ?? '', doc, CLICK_WORDS, describeClickTarget, { refuse });
  // The label must still forward to the box judged: page code may swap it for a look-alike between the checks.
  const sameControl = (): boolean => !control || (el as HTMLLabelElement).control === control;
  if (!sameControl()) {
    throw targetChanged(request.ref, CLICK_WORDS);
  }
  let changedDuringClick = true;
  const receipt = await watchReaction(el, doc, request.expect, () => {
    outlineTarget(el, doc);
    pressAgentCursor();
    let focused: Element | null;
    try {
      focused = dispatchPointerSequence(el, checked, String(request.target), sameControl, guard);
    } catch (error) {
      removeTargetOutline?.();
      throw error;
    }
    // Judged again right after the events: the page's own handlers may have changed it (a formaction set on pointerdown).
    try {
      changedDuringClick = describeClickTarget(el) !== request.target;
    } catch {
      // Too long to judge now: report it as changed.
    }
    return focused;
  });
  const via = control && { type: control.type.toLowerCase(), label: describeLabel(control).name ?? '', name: cutValue(control.name, 100) };
  return { ...receipt, ...(changedDuringClick ? { changedDuringClick } : {}), ...(via ? { control: via } : {}) };
}

const ARIA_STATES = ['aria-checked', 'aria-selected', 'aria-expanded'] as const;

/**
 * The states of the control an action on `target` drives: checked for a checkbox or radio, a
 * select's value (never a private one's), and ARIA checked, selected and expanded. Property changes are not mutations,
 * so a reaction watch would miss them. A wrapper holding exactly one checkbox or radio drives that one, and a label its
 * checkbox or radio (clicked only when that control cannot take the click itself: unclickableLabelControl).
 */
function controlState(target: Element): Partial<Record<ControlStateName, string>> {
  const control = target.tagName === 'LABEL' ? checkOrRadio((target as HTMLLabelElement).control) : null;
  const boxes = target.tagName === 'INPUT' ? [] : target.querySelectorAll('input[type=checkbox], input[type=radio]');
  const el = control ?? (boxes.length === 1 && !target.hasAttribute('aria-checked') ? (boxes[0] as Element) : target);
  const state: Partial<Record<ControlStateName, string>> = {};
  if (el.tagName === 'INPUT' && /^(checkbox|radio)$/i.test((el as HTMLInputElement).type)) {
    state.checked = (el as HTMLInputElement).checked ? 'yes' : 'no';
  }
  if (el.tagName === 'SELECT' && !isSensitiveField(el)) {
    state.value = cutValue(maskPersonal((el as HTMLSelectElement).value), 200);
  }
  for (const name of ARIA_STATES) {
    const value = el.getAttribute(name);
    if (value !== null) state[name] = cutValue(value, 50);
  }
  return state;
}

function stateChanges(was: Partial<Record<ControlStateName, string>>, el: Element): ControlStateChange[] {
  const now = controlState(el);
  const names = [...new Set([...Object.keys(was), ...Object.keys(now)])] as ControlStateName[];
  return names.filter(name => was[name] !== now[name]).map(name => ({ name, now: now[name] ?? '', was: was[name] ?? '' }));
}

/**
 * Runs `act` (which sends an action to `el` and returns the element focused by it) while watching the page: whether it
 * reacted (navigation, a DOM change near `el` or new or removed elements, focus moving away) and, with `expect`,
 * whether the expected result was reached. Any ref action can report this receipt.
 */
async function watchReaction(
  el: Element,
  doc: Document,
  expect: ClickExpect = {},
  act: () => Element | null
): Promise<ReactionReceipt & { url: string }> {
  const win = doc.defaultView;
  const href = (): string => String(win?.location?.href ?? doc.URL);
  const startUrl = href();
  const hasExpect = Boolean(expect.url_contains || expect.text_appears || expect.element_gone);
  // Nodes added or changed since the action: a toast at the end of a page too big to read whole is still found there.
  const added: Node[] = [];
  const shownText = (node: Node): string => {
    const host = node.nodeType === 1 ? (node as Element) : node.parentElement;
    return host?.isConnected && !hasHiddenAncestorOrSelf(host, win) ? extractVisibleText(host, win, 200_000) : '';
  };
  // Each added subtree once: duplicates and nodes inside another added node are not read again.
  const addedRoots = (): Node[] => {
    const seen = new Set(added);
    return [...seen].filter(node => {
      for (let up = node.parentNode; up; up = up.parentNode) if (seen.has(up)) return false;
      return true;
    });
  };
  const missing = (): Array<keyof ClickExpect> => {
    const text = doc.body ? extractVisibleText(doc.body, win, 200_000) : '';
    const gone = !el.isConnected || el.getBoundingClientRect().width <= 0;
    return [
      ...(expect.url_contains && !href().includes(expect.url_contains) ? (['url_contains'] as const) : []),
      ...(expect.text_appears
      && !text.includes(expect.text_appears)
      && !addedRoots().some(node => shownText(node).includes(expect.text_appears ?? ''))
        ? (['text_appears'] as const)
        : []),
      ...(expect.element_gone && !gone ? (['element_gone'] as const) : [])
    ];
  };
  const reachedBefore = hasExpect && missing().length === 0;
  // Changes next to the target and new or removed elements count; text ticks and attribute changes elsewhere do not.
  let mutated = false;
  const note = (records: MutationRecord[]): boolean => {
    let counted = false;
    for (const r of records) {
      const nodes = pageNodes(r);
      if (!nodes) continue;
      const [addedNodes, removedNodes] = nodes;
      added.push(...addedNodes, ...(r.type === 'characterData' ? [r.target] : []));
      counted ||= Boolean(el.parentNode?.contains(r.target)) || [...addedNodes, ...removedNodes].some(node => node.nodeType === 1);
    }
    return counted;
  };
  const observer = new MutationObserver(records => {
    mutated = note(records) || mutated;
  });
  for (const target of [doc, ...collectOpenShadowRoots(doc)]) {
    observer.observe(target, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  const stateBefore = controlState(el);
  try {
    const focused = act();
    const reacted = (): PageReaction => {
      mutated = note(observer.takeRecords()) || mutated;
      return href() !== startUrl ? 'navigation' : mutated ? 'dom' : doc.activeElement !== focused ? 'focus' : 'none';
    };
    // Always wait up to half a second for a reaction, then up to 1.5 s in all for the expected result.
    const start = Date.now();
    while (Date.now() < start + 500 && reacted() === 'none') {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    while (hasExpect && Date.now() < start + 1_500 && missing().length > 0) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const changed = stateChanges(stateBefore, el);
    const result = { reacted: reacted(), url: href(), ...(changed.length ? { changed } : {}) };
    if (!hasExpect) {
      return result;
    }
    const miss = missing();
    return { ...result, reached: miss.length === 0, reachedBefore, missing: miss };
  } finally {
    observer.disconnect();
  }
}

// Words for an action's refusals: 'Click not sent … Nothing was clicked'.
type ActionWords = { noun: string; past: string };
const CLICK_WORDS: ActionWords = { noun: 'Click', past: 'clicked' };

/**
 * Runs the click checks (retried, all before anything is sent), refuses an element other than the one judged, then
 * slides the drawn pointer there. The page goes on during the slide, so every check is repeated after it, in the same
 * task as the action that follows. `refuse` throws for the caller's own reasons, before the slide and after it. `slide`
 * false leaves the pointer where it is.
 */
async function actionableRef(
  el: Element,
  ref: unknown,
  target: string | null,
  doc: Document,
  words: ActionWords,
  describe: (node: Element) => string,
  { slide = true, refuse }: { slide?: boolean; refuse?: () => void } = {}
): Promise<ClickPoint> {
  const stopsBefore = cursorStops();
  // Not stopped, the element judged (null: nothing judged), still on top.
  const judge = (point: ClickPoint): void => {
    if (cursorStops() !== stopsBefore) {
      throw new PageBridgeError('STOPPED', `${words.noun} not sent: the user stopped the agent. Nothing was ${words.past}.`);
    }
    if ((target !== null && describe(el) !== target) || coveredReason(el, point)) {
      throw targetChanged(ref, words);
    }
    refuse?.();
  };
  const tries = 3;
  let checked = await checkClickable(el, doc);
  for (let attempt = 1; ; attempt += 1) {
    if (!Array.isArray(checked)) {
      judge(checked);
      if (!slide) {
        return checked;
      }
      // On the last try the pointer is put in place without a slide, so a restless page gets no less chance than before.
      await moveAgentCursor(checked, doc, { slide: attempt < tries });
      const now = clickPoint(el, doc);
      if (!Array.isArray(now) && now.x === checked.x && now.y === checked.y) {
        judge(now);
        return now;
      }
      checked = Array.isArray(now) ? now : ['stable', 'it moved while the pointer was on its way'];
    }
    if (attempt === tries) {
      const [check, detail] = checked;
      throw new PageBridgeError(
        `NOT_${check.toUpperCase()}` as RefusedUnsentCode,
        `${words.noun} not sent: the '${check}' check failed: ${detail}. Nothing was ${words.past}; read the page again or wait before retrying.`
      );
    }
    await nextFrame(doc.defaultView);
    checked = await checkClickable(el, doc);
  }
}

function checkOrRadio(el: Element | null | undefined): HTMLInputElement | null {
  return el?.tagName === 'INPUT' && /^(checkbox|radio)$/i.test((el as HTMLInputElement).type) ? (el as HTMLInputElement) : null;
}

/**
 * The checkbox or radio a clicked label forwards to, when that control cannot take a click itself: hidden (no ref of
 * its own) or without a visible, uncovered box, as styled boxes are. Null otherwise: a clickable control's own ref is
 * the target, and a label's button, select or text field is never reached through it (a hidden button would act out
 * of sight; a select or field only takes focus, which select_option and type do on their own ref).
 */
async function unclickableLabelControl(el: Element, doc: Document): Promise<HTMLInputElement | null> {
  const control = el.tagName === 'LABEL' ? checkOrRadio((el as HTMLLabelElement).control) : null;
  if (!control) {
    return null;
  }
  const hidden = hasHiddenAncestorOrSelf(control, doc.defaultView);
  const check = hidden ? null : await checkClickable(control, doc);
  return hidden || (Array.isArray(check) && (check[0] === 'visible' || check[0] === 'covered')) ? control : null;
}

// A click on the label of a disabled checkbox or radio would change nothing.
function refuseDisabledControl(control: HTMLInputElement | null): void {
  if (control && (control.matches(':disabled') || control.closest('[aria-disabled="true"], [inert]'))) {
    throw new PageBridgeError(
      'NOT_ENABLED',
      `Click not sent: the ${control.type} this label controls is disabled, so the click would change nothing. Nothing was clicked.`
    );
  }
}

/**
 * Refuses an element another one would receive the event for: an activating ancestor, or an uncheckable closed shadow
 * root. `control` is a label's checkbox or radio that the click may reach through the label (unclickableLabelControl):
 * the control's own ancestors are then checked too.
 */
function refuseOtherReceiver(el: Element, words: ActionWords, control: HTMLInputElement | null = null): void {
  // A synthetic click still activates every ancestor link, button or form control on its composed path, and a label
  // forwards it to its control (one that labels nothing, or the ref itself, forwards nothing). A light child of a
  // shadow host with no slot is in a closed shadow root this walk cannot see into: refused.
  let activated: Element | null = el.tagName === 'LABEL' && !control ? (el as HTMLLabelElement).control : null;
  for (const start of control ? [el, control] : [el]) walk(start);
  function walk(start: Element): void {
    for (let node: Node | null = start; node && !activated; node = composedParent(node)) {
      const host = (node as Element).assignedSlot ? null : node.parentElement;
      const findRoot = globalThis.chrome?.dom?.openOrClosedShadowRoot as ((e: HTMLElement) => ShadowRoot | null) | undefined;
      // Without chrome.dom (Chrome always gives it to content scripts), any element that can host a shadow root may hide
      // one, and body, div and span all can: every action is refused, by design.
      const hosts = host instanceof HTMLElement && (findRoot ? findRoot(host) : SHADOW_HOST.test(host.localName));
      if (hosts) {
        const why = findRoot
          ? 'it is placed in a closed shadow root that cannot be checked'
          : `this browser gives the extension no chrome.dom to check closed shadow roots, so every ${words.noun.toLowerCase()} is refused`;
        throw new PageBridgeError('NOT_TARGET', `${words.noun} not sent: ${why}. Nothing was ${words.past}.`);
      }
      const label = node as HTMLLabelElement;
      const forwards = node.nodeName !== 'LABEL' || (label.control !== null && label.control !== el);
      activated = node !== el && node !== start && node.nodeType === 1 && label.matches(ACTIVATING) && forwards ? label : null;
    }
  }
  if (activated && activated !== el) {
    const name = `<${activated.tagName.toLowerCase()}>`;
    throw new PageBridgeError(
      'NOT_TARGET',
      `${words.noun} not sent: ${name} would receive this ${words.noun.toLowerCase()}. Nothing was ${words.past}; use the ref of that ${name}.`
    );
  }
}

function targetChanged(ref: unknown, words: ActionWords): PageBridgeError {
  return new PageBridgeError(
    'TARGET_CHANGED',
    `Ref ${String(ref)} changed or was covered since it was checked. Nothing was ${words.past}; call read_page with mode 'interactive' again.`
  );
}

// press_key: a fixed allow-list of keys; code equals key for the named ones.
const NAMED_KEYS = new Set('Enter Escape Tab ArrowUp ArrowDown ArrowLeft ArrowRight Home End PageUp PageDown Backspace Delete'.split(' '));
const MODIFIER_FLAGS: Readonly<Record<string, string>> = { ctrl: 'ctrlKey', shift: 'shiftKey', alt: 'altKey', meta: 'metaKey' };
const KEY_WORDS: ActionWords = { noun: 'Key press', past: 'pressed' };
// Input types that never submit their form on Enter.
const NO_IMPLICIT_SUBMIT = /^(button|submit|reset|image|checkbox|radio|file|hidden|range|color)$/;

function keyOf(raw: unknown): { key: string; code: string; printable: boolean } {
  const name = typeof raw === 'string' ? raw : '';
  if (name === 'Space' || name === ' ') return { key: ' ', code: 'Space', printable: true };
  if (NAMED_KEYS.has(name)) return { key: name, code: name, printable: false };
  if ([...name].length === 1 && /^\P{C}$/u.test(name)) {
    const code = /^[a-z]$/i.test(name) ? `Key${name.toUpperCase()}` : /^\d$/.test(name) ? `Digit${name}` : '';
    return { key: name, code, printable: true };
  }
  throw new PageBridgeError(
    'UNSUPPORTED_KEY',
    `Key ${JSON.stringify(name)} is not supported. Use one of ${[...NAMED_KEYS].join(', ')}, Space or a single printable character.`
  );
}

function modifiersOf(raw: unknown): Record<string, boolean> {
  const names = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const unknown = names.find(name => typeof name !== 'string' || !Object.hasOwn(MODIFIER_FLAGS, name));
  if (unknown !== undefined) {
    throw new PageBridgeError('UNSUPPORTED_KEY', `Modifier ${JSON.stringify(unknown)} is not supported. Use ctrl, shift, alt or meta.`);
  }
  return Object.fromEntries(names.map(name => [MODIFIER_FLAGS[name as string], true]));
}

/**
 * The controls a form submits, those linked by form="id" included. Read past the form itself: on `form.elements` a field
 * named "elements" would answer instead and hide the others.
 */
export const formControls = (form: HTMLFormElement | null | undefined): Element[] =>
  form ? Array.from(Reflect.get(Object.getPrototypeOf(form), 'elements', form) as HTMLFormControlsCollection) : [];

/** The form Enter in `el` would submit, and its default button, following HTML's implicit submission rules. */
function implicitSubmission(el: Element): { form: HTMLFormElement; submitter?: HTMLElement } | null {
  const form = el.tagName === 'INPUT' && !NO_IMPLICIT_SUBMIT.test((el as HTMLInputElement).type) ? (el as HTMLInputElement).form : null;
  if (!form) {
    return null;
  }
  const fields = formControls(form) as HTMLInputElement[];
  const submitter = fields.find(field => field.type === 'submit' || field.type === 'image');
  const blocking = fields.filter(field => field.tagName === 'INPUT' && !NO_IMPLICIT_SUBMIT.test(field.type)).length;
  if (submitter ? submitter.matches(':disabled') : blocking > 1) {
    return null;
  }
  return submitter ? { form, submitter } : { form };
}

// Controls a page's Enter handler may submit: the form's (formControls has those linked by form="id"), or without
// a form those after the field in its container, at most 3 levels up and never into a landmark, aside or footer.
const SUBMIT_SCOPE_CONTROLS = 'input, select, textarea, button, [role=button], [contenteditable]:not([contenteditable=false])';

const SCOPE_ATTRS = ['type', 'name', 'id', 'autocomplete', 'aria-label', 'placeholder', 'formaction', 'value'];

// A scope control as Your step needs it: security attributes and labels in full, button text without styles or scripts
// (a long one as its head plus any Your step words in it), only the selected option, normalised like describeClickTarget.
function describeScopeControl(c: Element): string {
  const root = c.getRootNode() as Document | ShadowRoot;
  const attrs = SCOPE_ATTRS.map(name => c.getAttribute(name) ?? '');
  const labelledBy = (c.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => (id && root.getElementById?.(id)?.textContent) || '');
  const labels = [...Array.from((c as HTMLInputElement).labels ?? [], label => label.textContent ?? ''), ...labelledBy];
  const copy = c.querySelector('style, script') ? (c.cloneNode(true) as Element) : c;
  for (const node of copy === c ? [] : Array.from(copy.querySelectorAll('style, script'))) node.remove();
  const raw = (c as HTMLSelectElement).selectedOptions?.[0]?.text ?? (c.matches('button, [role=button]') ? copy.textContent : '');
  const text = judgedText(raw ?? '');
  const short = text.length > 80 ? [text.slice(0, 80), ...yourStepWords(text)].join(' ') : text;
  return judgedText([c.tagName.toLowerCase(), ...attrs, ...labels, short].join(' '));
}

/** The focused element as Your step judges a key press; for Enter, also every control it may submit. */
// select_option uses this with submit, so a choice is judged with the controls after it, as Enter is (an Enter rule). A
// pay button before the select or in a sibling section, or an onchange that navigates or submits another form, stays a
// plain write, as for click.
export function describeKeyTarget(el: Element, submit: boolean): string {
  const root = el === el.ownerDocument.body || el === el.ownerDocument.documentElement;
  if (root || !submit) {
    return root ? el.tagName.toLowerCase() : describeClickTarget(el);
  }
  const form = (el as HTMLInputElement).form ?? el.closest('form');
  // Without a form: only controls after the field, not in another section, article, main or dialog, nor on a fixed
  // layer unless they pay (a cookie banner's "I agree" does not count; a mobile "Place order" bar does).
  const relevant = (c: Element): boolean => {
    const region = c.closest('section, article, main, [role=dialog], [role=alertdialog], [aria-modal=true]');
    if ((region && !region.contains(el)) || !(el.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      return false;
    }
    // An article's own footer or aside holds ads and related links: only checkout commit words count there.
    const furniture = c.closest('article footer, article aside');
    if (furniture && !furniture.contains(el)) {
      return isCheckoutCommitText(describeScopeControl(c));
    }
    for (let n: Element | null = c; n && !n.contains(el); n = n.parentElement) {
      if (getComputedStyleSafe(n, el.ownerDocument.defaultView)?.position === 'fixed') return isStrongPayText(describeScopeControl(c));
    }
    return true;
  };
  let scope: Element[] = form ? [...formControls(form), ...Array.from(form.querySelectorAll(SUBMIT_SCOPE_CONTROLS))] : [];
  // A landmark or dialog holding the field is the last scope; the climb never enters body, header or nav.
  const last = 'article, section, main, aside, footer, [role=dialog], [role=alertdialog], [aria-modal=true]';
  for (let node = el.parentElement, up = 0; !form && node && up < 3 && !node.matches('body, header, nav'); up += 1) {
    const after = Array.from(node.querySelectorAll(SUBMIT_SCOPE_CONTROLS)).filter(relevant);
    scope = after.some(c => c.matches('button, [role=button], input[type=submit]')) ? after : scope;
    node = scope.length || node.matches(last) ? null : node.parentElement;
  }
  // Without a form a page's own Enter handler may pay: strong payment or consent buttons up to 6 levels up count too.
  let wide: Element | null = null;
  for (let node = el.parentElement, up = 0; !form && node && up < 6 && !node.matches('body, header, nav'); up += 1) {
    [wide, node] = [node, node.matches(last) ? null : node.parentElement];
  }
  const buttons = Array.from(wide?.querySelectorAll('button, [role=button], input[type=submit]') ?? []);
  const far = buttons.filter(b => !b.closest('header, nav') && !scope.includes(b) && relevant(b));
  const submitter = implicitSubmission(el)?.submitter;
  // Hidden inputs are not controls the user fills in or presses: their names (account_id) say nothing about Enter.
  const others = [...new Set(scope)].filter(
    c => c !== el && c !== submitter && c.matches(SUBMIT_SCOPE_CONTROLS) && !c.matches('input[type=hidden]')
  );
  const judged = [el, ...(submitter ? [submitter] : [])].map(describeClickTarget);
  const farText = far.map(describeScopeControl).filter(isStrongPayOrConsentText);
  const enter = enterActOf(el);
  const mark = enter ? [ENTER_MARKS[enter]] : [];
  const text = [...judged, form?.getAttribute('action') ?? '', ...others.map(describeScopeControl), ...farText, ...mark].join(' ');
  if (text.length > CLICK_TEXT_LIMIT) {
    throw new PageBridgeError('NOT_TARGET', 'Key press not sent: the form is too long to check (over 64 KB). Nothing was pressed.');
  }
  return text;
}

/** Presses one key on a ref (after the click checks) or on the focused element. Enter in a form field submits it. */
export async function pressKey(request: PressKeyRequest, doc: Document = document): Promise<PressKeyResult> {
  const { key, code, printable } = keyOf(request.key);
  const modifiers = modifiersOf(request.modifiers);
  const submit = key === 'Enter';
  const describe = (node: Element): string => describeKeyTarget(node, submit);
  let el = doc.activeElement ?? doc.documentElement;
  // Without a ref the focused element is judged and re-checked here, but has no visible or covered check.
  if (request.ref === undefined) {
    if (describe(el) !== request.target) {
      throw targetChanged('(focused element)', KEY_WORDS);
    }
  } else {
    el = resolveRef(request.ref, String(request.scope ?? ''), doc);
    const refuse = (): void => refuseOtherReceiver(el, KEY_WORDS);
    refuse();
    await actionableRef(el, request.ref, request.target ?? '', doc, KEY_WORDS, describe, { refuse });
    (el as HTMLElement).focus?.({ preventScroll: true });
  }
  const init = { key, code, bubbles: true, cancelable: true, composed: true, ...modifiers };
  // Judged before keydown; submitted only if keydown left the same form and submitter (Ctrl/Meta+Enter included).
  const planned = submit ? implicitSubmission(el) : null;
  const destination = (s: typeof planned): string => {
    const raw = s?.submitter?.getAttribute('formaction') ?? s?.form.getAttribute('action') ?? '';
    return URL.canParse(raw, el.baseURI) ? new URL(raw, el.baseURI).href : raw;
  };
  const plannedTo = destination(planned);
  if (el !== doc.body && el !== doc.documentElement) {
    outlineTarget(el, doc);
  }
  // Watched like a click: Escape closing a dialog, or Enter submitting a form, shows as a reaction in the receipt.
  let events: string[] = [];
  let moved: unknown;
  let submitted = false;
  const receipt = await watchReaction(el, doc, {}, () => {
    const proceed = el.dispatchEvent(new KeyboardEvent('keydown', init));
    events = ['keydown', ...(proceed && printable ? ['keypress'] : []), 'keyup'];
    if (proceed && printable) el.dispatchEvent(new KeyboardEvent('keypress', init));
    // shortcut: synthetic keys run no default action (text, focus, button press); only Enter's submit is replayed. Upgrade: Precise input.
    const now = planned && proceed ? implicitSubmission(el) : null;
    const same = now?.form === planned?.form && now?.submitter === planned?.submitter ? now : null;
    // A keydown handler that pointed the form somewhere else is judged again: a checkout, consent or sign-in page is the user's.
    moved = same && destination(same) !== plannedTo && yourStepOf('press_key', { key }, { pageUrl: '', target: destination(same) });
    const implicit = moved ? null : same;
    implicit?.form.requestSubmit(implicit.submitter);
    submitted = Boolean(implicit);
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    return doc.activeElement;
  });
  const notSubmitted = 'keydown pointed the form at a checkout, consent or sign-in page; the user submits it.';
  return {
    events,
    key,
    tag: el.tagName.toLowerCase(),
    submitted,
    ...(moved ? { notSubmitted } : {}),
    reacted: receipt.reacted,
    url: receipt.url
  };
}

export function isTextField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  return (
    el.tagName === 'TEXTAREA'
    || (el.tagName === 'INPUT'
      && !/^(button|submit|reset|image|checkbox|radio|file|range|color|hidden)$/i.test((el as HTMLInputElement).type))
  );
}

// The bridge's verdict that the field, or with submit a field of the form Enter submits, is private.
function privateMark(el: Element, submit: boolean): string {
  const form = submit ? ((el as HTMLInputElement).form ?? el.closest('form')) : null;
  const fields = formControls(form).filter(field => !field.matches('input[type=hidden]'));
  // isSensitiveField covers form controls only; a listbox (or an option in one) is judged on its own text signals.
  const listbox = el.closest('[role=listbox]');
  const privateList = listbox !== null && isPrivateFieldText(fieldText(listbox));
  return privateList || [el, ...fields].some(isSensitiveField) ? `${PRIVATE_FIELD_MARK} ` : '';
}

/** type's target: the bridge's verdict, then the field (and with submit its form) as press_key describes it. */
export function describeTypeTarget(el: Element, submit: boolean): string {
  return `${privateMark(el, submit)}${describeKeyTarget(el, submit)}`;
}

// Click's checks plus a writable field; with submit, judged with the form Enter would submit. Text goes to this element.
async function editableRef(request: TypeRequest, doc: Document, refuse: (el: HTMLElement) => void): Promise<HTMLElement> {
  const el = resolveRef(request.ref, String(request.scope ?? ''), doc) as HTMLElement;
  const refuseAny = (): void => {
    if (!(isTextField(el) ? !el.readOnly : el.isContentEditable)) {
      throw new PageBridgeError(
        'NOT_ENABLED',
        "Typing not sent: the 'enabled' check failed: it is read-only or not a text field. Nothing was typed; read the page again or wait before retrying."
      );
    }
    refuse(el);
  };
  const describe = (node: Element): string => describeTypeTarget(node, request.submit === true);
  const words = { noun: 'Typing', past: 'typed' };
  await actionableRef(el, request.ref, request.target ?? '', doc, words, describe, { refuse: refuseAny });
  return el;
}

// type's own watcher (navigation, DOM changes, focus moving off `focused`) that can forget an editor's own edits.
// shortcut: separate from watchReaction, which cannot yet take an async action or ignore the edit itself; upgrade then.
function watchTyping(doc: Document) {
  const win = doc.defaultView;
  const href = (): string => String(win?.location?.href ?? doc.URL);
  const startUrl = href();
  let mutated = false;
  const observer = new MutationObserver(records => {
    mutated = mutated || records.some(r => pageNodes(r) !== null);
  });
  observer.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true });
  const reacted = (focused: Element | null): TypeResult['reacted'] => {
    mutated = mutated || observer.takeRecords().some(r => pageNodes(r) !== null);
    return href() !== startUrl ? 'navigation' : mutated ? 'dom' : doc.activeElement !== focused ? 'focus' : 'none';
  };
  // Waits up to half a second for a reaction, then stops watching.
  const settle = async (focused: Element | null): Promise<TypeResult['reacted']> => {
    const deadline = Date.now() + 500;
    while (Date.now() < deadline && reacted(focused) === 'none') {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const result = reacted(focused);
    observer.disconnect();
    return result;
  };
  const forget = (): void => {
    observer.takeRecords();
    mutated = false;
  };
  return { href, settle, forget };
}

// The setter of the element's native interface, found up the prototype chain: a customized built-in (class X extends
// HTMLSelectElement, is="…") still has it, and a setter the page defined on a subclass never stands in for it.
const NATIVE_INTERFACES = ['HTMLSelectElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLOptionElement'];
function nativeSetter(node: Element, prop: string): ((this: Element, value: unknown) => void) | undefined {
  const win = node.ownerDocument.defaultView as unknown as Record<string, { prototype: object } | undefined> | null;
  const natives = NATIVE_INTERFACES.map(name => win?.[name]?.prototype);
  for (let proto = Object.getPrototypeOf(node); proto; proto = Object.getPrototypeOf(proto)) {
    if (natives.includes(proto)) {
      return Object.getOwnPropertyDescriptor(proto, prop)?.set;
    }
  }
  return undefined;
}

// Sets a property through the native setter (React and Vue watch the instance's value, not this one), then fires a
// bubbling input and change on `target`. False, with no events, when no native setter was found.
function setNatively(
  node: Element,
  prop: string,
  value: unknown,
  target: Element,
  input = new Event('input', { bubbles: true, composed: true })
): boolean {
  const setter = nativeSetter(node, prop);
  setter?.call(node, value);
  if (setter) {
    target.dispatchEvent(input);
    target.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return Boolean(setter);
}

function inputEvent(type: 'beforeinput' | 'input', data: string): Event {
  const init = { bubbles: true, cancelable: type === 'beforeinput', composed: true, inputType: 'insertText', data };
  return typeof InputEvent === 'function' ? new InputEvent(type, init) : new Event(type, init);
}

// Types into a writable field after the click checks: the native value setter (React and Vue see it), or for an editor
// a synthetic beforeinput, then execCommand('insertText'). Never into a sensitive field.
export async function typeRef(request: TypeRequest, doc: Document = document, guard?: ActionGuard): Promise<TypeResult> {
  const text = request.text;
  if (typeof text !== 'string') {
    throw new PageBridgeError('invalidArguments', 'type needs text.');
  }
  const stopsBefore = cursorStops();
  const el = await editableRef(request, doc, node => {
    if (isSensitiveField(node) || looksLikeSecretValue(text, fieldText(node))) {
      throw new PageBridgeError(
        'SENSITIVE_FIELD',
        'This is a password, code, card or other private field or value: the user fills it in. Nothing was typed.'
      );
    }
    guard?.(node);
  });
  const enterBefore = enterActOf(el);
  const field = isTextField(el) ? el : null;
  const current = (): string => (field ? field.value : (el.textContent ?? ''));
  // A person cannot type past maxLength but the value setter can, so the text is cut there (never inside a surrogate
  // pair) and the receipt gives both lengths.
  const room = field && field.maxLength >= 0 ? Math.max(0, field.maxLength - (request.clear ? 0 : current().length)) : text.length;
  const typed = text.slice(0, room).replace(/[\uD800-\uDBFF]$/, '');
  if (field && text && !typed) {
    throw new PageBridgeError(
      'NOT_ENABLED',
      `Typing not sent: the field takes no more characters (maxLength ${field.maxLength}). Nothing was typed.`
    );
  }
  if (field && !nativeSetter(field, 'value')) {
    throw new PageBridgeError('NOT_TARGET', 'Typing not sent: no native value setter was found for this field. Nothing was typed.');
  }
  // Watching starts only once the call will type, so a refused call leaves no observer behind.
  const watch = watchTyping(doc);
  outlineTarget(el, doc);
  (el as HTMLElement).focus?.({ preventScroll: true });
  // Editors add their own spacing and line breaks, so editable text is compared without whitespace.
  const norm = (value: string): string => (field ? value : value.replace(/\s+/g, ''));
  const expected = request.clear ? typed : current() + typed;
  const holds = (): boolean => norm(current()) === norm(expected);
  if (field) {
    if (field.dispatchEvent(inputEvent('beforeinput', typed))) {
      setNatively(field, 'value', expected, field, inputEvent('input', typed));
    }
  } else {
    const selection = doc.getSelection?.();
    selection?.selectAllChildren(el);
    if (!request.clear) {
      selection?.collapseToEnd();
    }
    // An editor that cancels beforeinput inserts the text itself, maybe a frame later: never insert it a second time.
    const taken = !el.dispatchEvent(inputEvent('beforeinput', text));
    if (taken) {
      await nextFrame(doc.defaultView);
      await nextFrame(doc.defaultView);
    }
    if (holds()) {
      el.dispatchEvent(inputEvent('input', text));
    } else if (!taken) {
      doc.execCommand?.('insertText', false, text);
    }
    // The edit's own mutations are not the page reacting.
    watch.forget();
  }
  // Enter through press_key, which runs the checks again. The typed text changes the description (React syncs the value
  // attribute, a page adds a clear button, an editor holds the text), so the field and its form are judged afresh, on the
  // page's current URL and without the field's own value or text: its labels and attributes, the form and the submitter.
  let submitted = false;
  let notSubmitted: string | undefined;
  const enterNow = enterActOf(el);
  const target = request.submit === true ? describeKeyTarget(el, true) : '';
  const form = request.submit === true ? `${privateMark(el, true)}${fieldText(el)} ${target.slice(describeClickTarget(el).length)}` : '';
  if (request.submit === true && cursorStops() !== stopsBefore) {
    notSubmitted = 'the user stopped the agent.';
  } else if (request.submit === true && typed.length < text.length) {
    notSubmitted = 'the text was cut at maxLength, so the field does not hold what was asked.';
  } else if (request.submit === true && yourStepOf('type', { submit: true }, { pageUrl: watch.href(), target: form })) {
    notSubmitted = 'the field or its form now asks for a password, a payment, consent or other private data; the user submits it.';
  } else if (request.submit === true && enterNow && enterNow !== enterBefore && enterBefore !== 'send') {
    // Many a chat shows its send button only now. What was judged before the text went in did not know that.
    notSubmitted = 'the page changed as the text went in, and Enter may now send it; read the page again and click its button.';
  } else if (request.submit === true) {
    try {
      ({ submitted, notSubmitted } = await pressKey({ ref: request.ref, scope: request.scope, target, key: 'Enter' }, doc));
    } catch (error: unknown) {
      if (!(error instanceof PageBridgeError)) {
        throw error;
      }
      notSubmitted = error.message;
    }
  }
  const reacted = await watch.settle(el);
  const matches = holds();
  return {
    dispatched: true,
    reacted,
    matches,
    ...(matches || isSensitiveField(el) || looksLikeSecretValue(current(), fieldText(el)) ? {} : { readBack: current().slice(0, 80) }),
    ...(field && typed.length < text.length ? { cut: { typed: typed.length, requested: text.length, maxLength: field.maxLength } } : {}),
    submitted,
    ...(notSubmitted ? { notSubmitted } : {}),
    url: watch.href()
  };
}

const SELECT_WORDS: ActionWords = { noun: 'Selection', past: 'selected' };
const OPTION_LIST_LIMIT = 10;

function notSelected(code: 'NOT_TARGET' | 'NOT_ENABLED' | 'SENSITIVE_FIELD', why: string): PageBridgeError {
  return new PageBridgeError(code, `Selection not sent: ${why}. Nothing was selected.`);
}

// An option's text as shown (its label attribute wins, as in the dropdown). Page text: untrusted.
function optionText(option: Element): string {
  return collapseSpaces(option.getAttribute('label') ?? option.textContent ?? '');
}

// Chooses an option of a native select (the native setter, then bubbling input and change, as a user's choice fires),
// or clicks an option of an ARIA listbox, after the click checks. The element is judged with the form a change may
// submit. Matched among shown, enabled options by visible text exactly, then ignoring case and spacing, then (native
// only) by value exactly, then ignoring case and spacing. Never in a private select.
// shortcut: no combobox (its options live in a popup the target description does not cover); upgrade by judging the popup.
export async function selectOptionRef(
  request: SelectOptionRequest,
  doc: Document = document,
  guard?: ActionGuard
): Promise<SelectOptionResult> {
  const wanted = request.option;
  if (typeof wanted !== 'string' || !wanted.trim()) {
    throw new PageBridgeError('invalidArguments', 'select_option needs option: the visible text or value of an option.');
  }
  const el = resolveRef(request.ref, String(request.scope ?? ''), doc);
  const role = el.getAttribute('role');
  const native = el.tagName === 'SELECT';
  if (!native && role !== 'listbox' && role !== 'option') {
    const hint = role === 'combobox' ? '; open it, then use the ref of its listbox or option' : '';
    throw notSelected('NOT_TARGET', `it is not a select, a listbox or an option${hint}`);
  }
  const owner = native ? el : (el.closest('[role=listbox]') ?? el);
  const refuse = (): void => {
    refuseOtherReceiver(el, SELECT_WORDS);
    if (owner.getAttribute('aria-readonly') === 'true') {
      throw notSelected('NOT_ENABLED', "the 'enabled' check failed: it is read-only");
    }
    guard?.(el);
  };
  // isSensitiveField covers form controls only; a listbox is judged on the same text signals.
  if (native ? isSensitiveField(el) : isPrivateFieldText(fieldText(owner))) {
    throw notSelected('SENSITIVE_FIELD', 'this is a card, security-question or other private choice: the user makes it');
  }
  refuse();
  const describe = (node: Element): string => describeTypeTarget(node, true);
  // For a listbox the pointer goes straight to the option, below.
  const slide = native || role === 'option';
  const point = await actionableRef(el, request.ref, request.target ?? '', doc, SELECT_WORDS, describe, { slide, refuse });
  // Matched only now, after the checks' waits, so the options are the ones the page shows at the moment of choosing.
  const win = doc.defaultView;
  const options = native
    ? Array.from((el as HTMLSelectElement).options)
    : role === 'option'
      ? [el]
      : Array.from(el.querySelectorAll('[role=option]')).filter(o => o.closest('[role=listbox]') === el);
  const shown = options.filter(o => !o.closest('[hidden]') && getComputedStyleSafe(o, win)?.display !== 'none');
  const usable = (o: Element): boolean => !o.matches(':disabled') && !o.closest('optgroup[disabled], [aria-disabled="true"]');
  const loose = (text: string): string => collapseSpaces(text).toLowerCase();
  const tiers = [
    (o: Element) => optionText(o) === wanted,
    (o: Element) => loose(optionText(o)) === loose(wanted),
    (o: Element) => native && (o as HTMLOptionElement).value === wanted,
    (o: Element) => native && loose((o as HTMLOptionElement).value) === loose(wanted),
    // read_page shows personal numbers masked; the masked text picks its option when it is unique.
    (o: Element) => loose(maskPersonal(optionText(o))) === loose(wanted)
  ];
  const tier = tiers.findIndex(test => shown.some(test));
  const matched = tier < 0 ? [] : shown.filter(tiers[tier] as (o: Element) => boolean);
  // The requested text is never echoed: it would reach the summary, the step record and the export.
  if (matched.length === 0) {
    const texts = shown.map(o => JSON.stringify(cutValue(maskPersonal(optionText(o)), INTERACTIVE_TEXT_LIMIT)));
    const more = texts.length > OPTION_LIST_LIMIT ? `, and ${texts.length - OPTION_LIST_LIMIT} more` : '';
    const listed = `${texts.slice(0, OPTION_LIST_LIMIT).join(', ') || 'none'}${more}`;
    throw new PageBridgeError('UNKNOWN_OPTION', `Selection not sent: no option matches. Options: ${listed}. Nothing was selected.`);
  }
  const enabled = matched.filter(usable);
  const option = enabled[0];
  if (!option) {
    throw notSelected('NOT_ENABLED', "the 'enabled' check failed: that option is disabled");
  }
  if (new Set(enabled.map(o => (native ? (o as HTMLOptionElement).value : o))).size > 1) {
    if (tier === 4) {
      const mine = 'they look the same with personal numbers hidden; this choice is the user’s step: ask them to choose it';
      throw new PageBridgeError(
        'AMBIGUOUS_OPTION',
        `Selection not sent: ${enabled.length} saved entries match, and ${mine}. Nothing was selected.`
      );
    }
    const why = `${enabled.length} options match with different values; give the option's value, or the ref of the listbox option`;
    throw new PageBridgeError('AMBIGUOUS_OPTION', `Selection not sent: ${why}. Nothing was selected.`);
  }
  if (!native) {
    refuseOtherReceiver(option, SELECT_WORDS);
  }
  const selected = maskPersonal(optionText(option)).slice(0, 200);
  const result = { selected, ...(tier === 2 || tier === 3 ? { byValue: true as const } : {}) };
  const value = (option as HTMLOptionElement).value;
  const text = optionText(option);
  const sameOption = (): boolean => optionText(option) === text && (option as HTMLOptionElement).value === value;
  const url = (): string => String(win?.location?.href ?? doc.URL);
  // A browser fires nothing for the option already chosen.
  if (native ? (option as HTMLOptionElement).selected : option.getAttribute('aria-selected') === 'true') {
    return { ...result, matches: true, reacted: 'none', url: url() };
  }
  // Judged again right before choosing, on the page's current URL: the element must still be the one judged, and a page
  // or form that turned into checkout, consent or sign-in is the user's step.
  const rejudge = (): void => {
    const target = el.isConnected ? describe(el) : '';
    if (target !== request.target) {
      throw targetChanged(request.ref, SELECT_WORDS);
    }
    if (yourStepOf('select_option', {}, { pageUrl: url(), target })) {
      throw notSelected('SENSITIVE_FIELD', 'the page or form now asks for a payment, consent, a sign-in or private data; the user chooses');
    }
  };
  if (native) {
    const select = el as HTMLSelectElement;
    const index = (option as HTMLOptionElement).index;
    const receipt = await watchReaction(select, doc, {}, () => {
      outlineTarget(select, doc);
      select.focus({ preventScroll: true });
      // A focus handler may rebuild or rewrite the options: the one matched must still be at its place, as matched.
      if (select.options[index] !== option || !sameOption()) {
        throw targetChanged(request.ref, SELECT_WORDS);
      }
      rejudge();
      result.selected = maskPersonal(optionText(option)).slice(0, 200);
      // A multiple select keeps its other choices.
      const set = select.multiple ? setNatively(option, 'selected', true, select) : setNatively(select, 'selectedIndex', index, select);
      if (!set) {
        throw notSelected('NOT_TARGET', 'no native setter was found for the select, so the choice cannot be made safely');
      }
      return doc.activeElement;
    });
    const matches = (option as HTMLOptionElement).selected;
    const now = select.selectedOptions[0];
    return { ...receipt, ...result, matches, ...(matches || !now ? {} : { now: optionText(now).slice(0, 200) }) };
  }
  // A listbox ref: the option itself must be clickable, and the listbox still the one judged right before the click.
  const refuseOption = {
    refuse: () => {
      refuse();
      refuseOtherReceiver(option, SELECT_WORDS);
    }
  };
  const at = option === el ? point : await actionableRef(option, request.ref, null, doc, SELECT_WORDS, describeClickTarget, refuseOption);
  rejudge();
  const judged = describeClickTarget(option);
  const receipt = await watchReaction(option, doc, {}, () => {
    outlineTarget(option, doc);
    pressAgentCursor();
    // Still connected, in its listbox and as matched once pointerdown's handlers ran.
    const inList = (): boolean => option === owner || option.closest('[role=listbox]') === owner;
    return dispatchPointerSequence(option, at, judged, () => option.isConnected && inList() && sameOption());
  });
  // A combobox holding or controlling the list: its options often answer keys on the input, not clicks.
  const listId = owner.id;
  const controls = (c: Element): boolean =>
    `${c.getAttribute('aria-controls') ?? ''} ${c.getAttribute('aria-owns') ?? ''}`.split(/\s+/).includes(listId);
  const combobox =
    owner.closest('[role=combobox]')
    ?? (listId ? Array.from(doc.querySelectorAll('[role=combobox], input[aria-controls]')).find(controls) : undefined);
  const matches = option.getAttribute('aria-selected') === 'true';
  return { ...receipt, ...result, matches, ...(combobox ? { combobox: true as const } : {}) };
}

/** Moves the pointer onto the judged ref after the click checks: over, enter (on it and every ancestor) and move. */
// shortcut: CSS :hover never matches synthetic events, only script-driven menus open. Upgrade with Precise input.
export async function hoverRef(request: { ref?: unknown; scope?: string }, doc: Document = document): Promise<PageActionResult> {
  const el = resolveRef(request.ref, String(request.scope ?? ''), doc);
  const { x, y } = await actionableRef(el, request.ref, null, doc, { noun: 'Hover', past: 'hovered' }, describeClickTarget);
  const Pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y };
  const pointer = { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  const chain: Element[] = [];
  for (let node: Element | null = el; node; node = node.parentElement) chain.unshift(node);
  outlineTarget(el, doc);
  el.dispatchEvent(new Pointer('pointerover', pointer));
  for (const node of chain) node.dispatchEvent(new Pointer('pointerenter', { ...pointer, bubbles: false, cancelable: false }));
  el.dispatchEvent(new MouseEvent('mouseover', init));
  for (const node of chain) node.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false, cancelable: false }));
  el.dispatchEvent(new Pointer('pointermove', pointer));
  el.dispatchEvent(new MouseEvent('mousemove', init));
  return { url: String(doc.defaultView?.location?.href ?? doc.URL) };
}

const SCROLL_AMOUNTS = new Set(['page', 'half', 'to_end', 'to_top']);
const SCROLL_WAIT_MS = 1000;
const SCROLL_QUIET_MS = 250;

function scrollsY(el: Element, win: Window | null): boolean {
  const overflow = getComputedStyleSafe(el, win)?.overflowY ?? '';
  return /^(auto|scroll|overlay)$/.test(overflow) && el.scrollHeight > el.clientHeight + 1;
}

// Resolves once the subtree has been quiet for a moment after a change, or after the wait when nothing changes.
function settleAfterScroll(target: Node): Promise<void> {
  return new Promise(resolve => {
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      clearTimeout(quiet);
      quiet = setTimeout(done, SCROLL_QUIET_MS);
    });
    const cap = setTimeout(done, SCROLL_WAIT_MS);
    function done(): void {
      observer.disconnect();
      clearTimeout(cap);
      clearTimeout(quiet);
      resolve();
    }
    observer.observe(target, { childList: true, subtree: true });
  });
}

/**
 * Scrolls the page, or the ref's nearest scrolling container, at once (whatever the page's scroll-behavior), then waits
 * briefly for content the scroll loads. No user scripts and no confirmation: scrolling only reads.
 */
export async function scrollPage(request: ScrollRequest, doc: Document = document): Promise<ScrollResult> {
  const amount = request.amount ?? 'page';
  if ((request.direction !== 'down' && request.direction !== 'up') || typeof amount !== 'string' || !SCROLL_AMOUNTS.has(amount)) {
    throw new PageBridgeError('invalidArguments', "Scroll not done: direction is 'down' or 'up'; amount is page, half, to_end or to_top.");
  }
  const win = doc.defaultView;
  const html = doc.scrollingElement ?? doc.documentElement;
  // Some layouts make <body> the page's scroller instead.
  const root = html.scrollHeight <= html.clientHeight + 1 && doc.body && scrollsY(doc.body, win) ? doc.body : html;
  let box: Element | null = root;
  if (request.ref !== undefined) {
    box = resolveRef(request.ref, String(request.scope ?? ''), doc);
    while (box && !scrollsY(box, win)) {
      box = box.parentElement ?? ((box.getRootNode() as ShadowRoot).host || null);
    }
    if (!box || box === html || box === doc.body) {
      const why = 'neither that element nor any container around it scrolls. Leave out ref to scroll the page';
      throw new PageBridgeError('NOT_SCROLLABLE', `Scroll not done: ${why}.`);
    }
  }
  const down = amount === 'to_end' || (amount !== 'to_top' && request.direction === 'down');
  const view = box.clientHeight;
  const watched = box === root ? (doc.body ?? root) : box;
  const elementsBefore = watched.getElementsByTagName('*').length;
  const heightBefore = box.scrollHeight;
  const start = box.scrollTop;
  const step = amount === 'half' ? view / 2 : amount === 'page' ? view * 0.9 : heightBefore;
  const top = Math.round(start + (down ? step : -step));
  if (typeof box.scrollTo === 'function') {
    box.scrollTo({ top, behavior: 'instant' });
  } else {
    box.scrollTop = top;
  }
  const moved = Math.round(Math.abs(box.scrollTop - start));
  await settleAfterScroll(watched);
  const heightAfter = box.scrollHeight;
  const elementsAfter = watched.getElementsByTagName('*').length;
  const above = Math.round(box.scrollTop);
  const below = Math.max(0, Math.round(heightAfter - view - box.scrollTop));
  return {
    moved,
    direction: down ? 'down' : 'up',
    viewport: view,
    above,
    below,
    atEnd: (down ? below : above) <= 1,
    newContent: elementsAfter !== elementsBefore || heightAfter !== heightBefore,
    elementsBefore,
    elementsAfter,
    heightBefore,
    heightAfter,
    ...(box === root ? {} : { container: true as const }),
    ...(box === root && heightBefore <= view + 1 ? { pageScrolls: false as const } : {}),
    url: String(win?.location?.href ?? doc.URL)
  };
}

function collectOpenShadowRoots(doc: Document): ShadowRoot[] {
  const roots: ShadowRoot[] = [];
  const rootEl = doc.documentElement;
  if (!rootEl) {
    return roots;
  }

  const stack: Element[] = [rootEl];
  let visited = 0;
  while (stack.length > 0 && visited < 5_000) {
    const el = stack.pop();
    if (!el) {
      continue;
    }
    visited += 1;
    if (el.shadowRoot) {
      roots.push(el.shadowRoot);
      for (const child of Array.from(el.shadowRoot.children)) {
        stack.push(child);
      }
    }
    for (const child of Array.from(el.children)) {
      stack.push(child);
    }
  }

  return roots;
}

function syncManagedSheetsToRoot(
  target: Document | ShadowRoot,
  managedSet: ReadonlySet<CSSStyleSheet>,
  managedSheets: readonly CSSStyleSheet[]
): boolean {
  if (!('adoptedStyleSheets' in target)) {
    return false;
  }
  const existing = Array.from(target.adoptedStyleSheets ?? []);
  const preserved = existing.filter(sheet => !managedSet.has(sheet));
  target.adoptedStyleSheets = [...preserved, ...managedSheets];
  return true;
}

function removeSheetFromRoot(target: Document | ShadowRoot, sheet: CSSStyleSheet): void {
  if (!('adoptedStyleSheets' in target)) {
    return;
  }
  const existing = Array.from(target.adoptedStyleSheets ?? []);
  const filtered = existing.filter(item => item !== sheet);
  if (filtered.length !== existing.length) {
    target.adoptedStyleSheets = filtered;
  }
}

function findManagedFallbackStyle(doc: Document, id: string): HTMLStyleElement | undefined {
  for (const el of Array.from(doc.querySelectorAll<HTMLStyleElement>('style[data-wukong-css-id]'))) {
    if (el.getAttribute('data-wukong-css-id') === id) {
      return el;
    }
  }
  return undefined;
}

export function injectCss(request: InjectCssRequest, doc: Document = document): InjectCssResult {
  const state = getDocState(doc);
  const isRemove = request.remove === true || request.action === 'remove';

  if (isRemove) {
    const id = request.id?.trim() ?? '';
    if (!id) {
      throw new PageBridgeError('invalidArguments', 'inject_css remove requires a non-empty id.');
    }

    let removed = false;
    let usedFallback = false;
    const sheet = state.sheets.get(id);
    if (sheet) {
      try {
        removeSheetFromRoot(doc, sheet);
        for (const shadow of collectOpenShadowRoots(doc)) {
          removeSheetFromRoot(shadow, sheet);
        }
      } catch {
        // Ignore adoptedStyleSheets errors during removal.
      }
      state.sheets.delete(id);
      removed = true;
    }

    const fallbackEl = state.fallbackStyles.get(id) ?? findManagedFallbackStyle(doc, id);
    if (fallbackEl) {
      fallbackEl.remove();
      state.fallbackStyles.delete(id);
      removed = true;
      usedFallback = !sheet;
    }

    return {
      id,
      applied: false,
      removed,
      method: removed ? (usedFallback ? 'styleElement' : 'adoptedStyleSheets') : 'none',
      appliedRootCount: 0,
      usedFallback
    };
  }

  const id = request.id?.trim() || `wukong-style-${++state.nextStyleId}`;
  const css = request.css ?? '';
  const win = doc.defaultView;

  // Primary path: constructable CSSStyleSheet + adoptedStyleSheets across document and open shadow roots.
  try {
    const StyleSheetCtor = win?.CSSStyleSheet ?? globalThis.CSSStyleSheet;
    if (typeof StyleSheetCtor === 'function' && 'adoptedStyleSheets' in doc) {
      const existingSheet = state.sheets.get(id);
      const sheet = existingSheet ?? new StyleSheetCtor();
      sheet.replaceSync(css);

      const managedSheets = existingSheet ? Array.from(state.sheets.values()) : [...Array.from(state.sheets.values()), sheet];
      const managedSet = new Set(managedSheets);
      let appliedRootCount = 0;

      if (syncManagedSheetsToRoot(doc, managedSet, managedSheets)) {
        appliedRootCount += 1;
      }

      // Commit state.sheets and clear stale fallback ONLY after adoptedStyleSheets succeeds on the document.
      if (!existingSheet) {
        state.sheets.set(id, sheet);
      }
      const staleFallback = state.fallbackStyles.get(id) ?? findManagedFallbackStyle(doc, id);
      if (staleFallback) {
        staleFallback.remove();
        state.fallbackStyles.delete(id);
      }

      for (const shadow of collectOpenShadowRoots(doc)) {
        try {
          if (syncManagedSheetsToRoot(shadow, managedSet, managedSheets)) {
            appliedRootCount += 1;
          }
        } catch {
          // Ignore individual shadow root errors.
        }
      }

      return {
        id,
        applied: true,
        method: 'adoptedStyleSheets',
        appliedRootCount,
        usedFallback: false
      };
    }
  } catch {
    // Fall back cleanly to managed <style> element without mutating state.sheets.
  }

  // Fallback path: managed <style data-wukong-css-id="..."> using textContent (never innerHTML).
  let styleEl = state.fallbackStyles.get(id) ?? findManagedFallbackStyle(doc, id);
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.setAttribute('data-wukong-css-id', id);
  }
  styleEl.textContent = css;
  if (!styleEl.isConnected) {
    const mount = doc.head ?? doc.documentElement ?? doc.body;
    mount?.appendChild(styleEl);
  }
  state.fallbackStyles.set(id, styleEl);

  return {
    id,
    applied: true,
    method: 'styleElement',
    appliedRootCount: 1,
    usedFallback: true
  };
}

function normalizeWaitState(state?: WaitForState): 'present' | 'visible' | 'hidden' | 'removed' | 'interactive' | 'complete' {
  switch (state) {
    case 'attached':
    case 'present':
    case undefined:
      return 'present';
    case 'detached':
    case 'removed':
      return 'removed';
    case 'visible':
      return 'visible';
    case 'hidden':
      return 'hidden';
    case 'interactive':
      return 'interactive';
    case 'complete':
      return 'complete';
    default:
      throw new PageBridgeError('invalidArguments', `Unsupported wait_for state: ${String(state)}`);
  }
}

export async function waitFor(request: WaitForRequest, doc: Document = document, signal?: AbortSignal): Promise<WaitForResult> {
  const selector = request.selector?.trim() || undefined;
  const text = request.text?.trim() || undefined;
  const rawState = request.state;
  const normalizedState = normalizeWaitState(rawState);
  const isDocReadyState = normalizedState === 'interactive' || normalizedState === 'complete';
  const delayMs =
    typeof request.ms === 'number' && Number.isFinite(request.ms) && request.ms > 0 ? Math.min(request.ms, MAX_WAIT_TIMEOUT_MS) : undefined;

  if (!selector && !text && !isDocReadyState && delayMs === undefined) {
    throw new PageBridgeError('invalidArguments', 'wait_for requires at least one of selector, text, state (interactive/complete), or ms.');
  }

  if (selector) {
    try {
      doc.querySelector(selector);
    } catch (error) {
      throw new PageBridgeError('invalidSelector', `Invalid CSS selector: ${selector}`, { cause: error });
    }
  }

  if (signal?.aborted) {
    return {
      matched: false,
      timedOut: false,
      elapsedMs: 0,
      aborted: true,
      ...(selector ? { selector } : {}),
      ...(text ? { text } : {}),
      ...(rawState ? { state: rawState } : {})
    };
  }

  // Pure delay mode: wait_for({ ms })
  if (!selector && !text && !isDocReadyState && delayMs !== undefined) {
    const startedAt = Date.now();
    return new Promise<WaitForResult>(resolve => {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve({
          matched: false,
          timedOut: false,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          aborted: true
        });
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve({
          matched: true,
          timedOut: false,
          elapsedMs: Math.max(0, Date.now() - startedAt)
        });
      }, delayMs);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  const win = doc.defaultView;
  const rawTimeout =
    typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs) ? request.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS;
  const timeoutMs = Math.max(1, Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(rawTimeout)));

  const isConditionMet = (): boolean => {
    if (normalizedState === 'interactive') {
      return doc.readyState === 'interactive' || doc.readyState === 'complete';
    }
    if (normalizedState === 'complete') {
      return doc.readyState === 'complete';
    }

    if (selector) {
      let matches = Array.from(doc.querySelectorAll(selector));
      if (text) {
        matches = matches.filter(el => extractVisibleText(el, win).includes(text));
      }
      if (normalizedState === 'present') {
        return matches.length > 0;
      }
      if (normalizedState === 'removed') {
        return matches.length === 0;
      }
      if (normalizedState === 'visible') {
        return matches.some(el => isElementVisible(el, win, doc));
      }
      // normalizedState === 'hidden'
      return matches.length === 0 || matches.every(el => !isElementVisible(el, win, doc));
    }

    // Text-only wait
    const root = doc.body ?? doc.documentElement;
    const bodyText = root ? extractVisibleText(root, win) : '';
    const contains = text ? bodyText.includes(text) : false;
    if (normalizedState === 'removed' || normalizedState === 'hidden') {
      return !contains;
    }
    return contains;
  };

  // Immediate synchronous check before allocating observers or timers.
  if (isConditionMet()) {
    return {
      matched: true,
      timedOut: false,
      elapsedMs: 0,
      ...(selector ? { selector } : {}),
      ...(text ? { text } : {}),
      ...(rawState ? { state: rawState } : {})
    };
  }

  const startedAt = Date.now();
  return new Promise<WaitForResult>(resolve => {
    let settled = false;
    let observer: MutationObserver | null = null;

    const cleanup = (): void => {
      clearTimeout(timer);
      observer?.disconnect();
      observer = null;
      doc.removeEventListener('readystatechange', onCheck);
      win?.removeEventListener('DOMContentLoaded', onCheck);
      win?.removeEventListener('load', onCheck);
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (matched: boolean, timedOut: boolean, aborted: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        matched,
        timedOut,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        ...(aborted ? { aborted: true } : {}),
        ...(selector ? { selector } : {}),
        ...(text ? { text } : {}),
        ...(rawState ? { state: rawState } : {})
      });
    };

    const onCheck = (): void => {
      if (isConditionMet()) {
        finish(true, false, false);
      }
    };

    const onAbort = (): void => {
      finish(false, false, true);
    };

    const timer = setTimeout(() => {
      finish(false, true, false);
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    if (isDocReadyState) {
      doc.addEventListener('readystatechange', onCheck);
      win?.addEventListener('DOMContentLoaded', onCheck);
      win?.addEventListener('load', onCheck);
    } else {
      const ObserverCtor = win?.MutationObserver ?? globalThis.MutationObserver;
      const observeTarget = doc.documentElement ?? doc;
      if (typeof ObserverCtor === 'function' && observeTarget) {
        observer = new ObserverCtor(onCheck);
        observer.observe(observeTarget, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: Boolean(text)
        });
      }
    }

    // Re-check immediately after attaching listeners to close any synchronous race.
    onCheck();
  });
}

function readPreloadedPath(rawJson: string, dottedPath: string): string | undefined {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    let current: unknown = parsed;
    for (const part of dottedPath.split('.')) {
      if (typeof current === 'string') {
        current = JSON.parse(current) as unknown;
      }
      if (typeof current !== 'object' || current === null || Array.isArray(current)) {
        return undefined;
      }
      const record = current as Record<string, unknown>;
      if (!Object.hasOwn(record, part)) {
        return undefined;
      }
      current = record[part];
    }
    if (typeof current === 'string' || typeof current === 'number' || typeof current === 'boolean') {
      return String(current);
    }
  } catch {
    // Ignore malformed preloaded JSON payloads.
  }
  return undefined;
}

function detectLooksLikeThread(doc: Document): boolean {
  // 1. JSON-LD DiscussionForumPosting / Comment
  for (const script of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    const text = (script.textContent ?? '').slice(0, 200_000);
    if (/DiscussionForumPosting|"@type"\s*:\s*"Comment"/.test(text)) {
      return true;
    }
  }

  // 2. Microdata itemtype
  if (doc.querySelector('[itemtype*="DiscussionForumPosting"], [itemtype$="schema.org/Comment"]')) {
    return true;
  }

  // 3. Known forum generator meta tag
  const generator = doc.querySelector('meta[name="generator"]')?.getAttribute('content') ?? '';
  if (/phpbb|vbulletin|xenforo|discourse|flarum|mybb|invision|simple machines|fluxbb|nodebb|vanilla|discuz|punbb/i.test(generator)) {
    return true;
  }

  // 4. Sibling post structure heuristic (up to 3,000 elements)
  if (!doc.body) {
    return false;
  }
  const candidates = Array.from(doc.body.querySelectorAll('article, li, div, tr, section')).slice(0, 3_000);
  const countsByParentTag = new Map<Element, Map<string, number>>();
  const postishClassPattern = /\b(?:post|comment|reply|message|topic-post|entry)\b/i;

  for (const el of candidates) {
    const parent = el.parentElement;
    if (!parent) {
      continue;
    }
    const textLen = (el.textContent ?? '').trim().length;
    if (textLen < 30) {
      continue;
    }
    const hasAuthor = Boolean(
      el.querySelector('[rel="author"], .author, .username, [data-author], a[href*="/u/"], a[href*="/user/"], a[href*="/users/"]')
    );
    const hasTimestamp = Boolean(el.querySelector('time, [datetime], .timestamp, .post-date, .age'));
    const postish = postishClassPattern.test(el.className || '');

    if ((hasAuthor && hasTimestamp) || (postish && (hasAuthor || hasTimestamp))) {
      let tagMap = countsByParentTag.get(parent);
      if (!tagMap) {
        tagMap = new Map<string, number>();
        countsByParentTag.set(parent, tagMap);
      }
      const next = (tagMap.get(el.tagName) ?? 0) + 1;
      if (next >= 3) {
        return true;
      }
      tagMap.set(el.tagName, next);
    }
  }

  return false;
}

function resolveSafeHttpUrl(rawHref: string | null | undefined, baseUrl: string): string | undefined {
  const trimmed = rawHref?.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // Ignore malformed hrefs.
  }
  return undefined;
}

export function extractPageFacts(doc: Document = document, keys: PageFactKeys = BUILTIN_PAGE_FACT_KEYS): PageFacts {
  const win = doc.defaultView;
  const url = String(win?.location?.href ?? doc.URL ?? '');
  const title = collapseSpaces(doc.title || '').slice(0, PAGE_FACT_VALUE_LIMIT);

  const meta: Record<string, string> = Object.create(null) as Record<string, string>;
  if (keys.meta.length > 0) {
    const allMeta = Array.from(doc.querySelectorAll('meta'));
    for (const name of keys.meta) {
      const el = allMeta.find(node => node.getAttribute('name') === name || node.getAttribute('property') === name);
      if (el) {
        meta[name] = (el.getAttribute('content') ?? '').slice(0, PAGE_FACT_VALUE_LIMIT);
      }
    }
  }

  const links: Record<string, string> = Object.create(null) as Record<string, string>;
  if (keys.links.length > 0) {
    const allLinks = Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel][href]'));
    for (const rel of keys.links) {
      const el = allLinks.find(node => {
        const attr = node.getAttribute('rel') ?? '';
        if (attr === rel) {
          return true;
        }
        return rel.length > 0 && !/\s/.test(rel) && attr.split(/\s+/).includes(rel);
      });
      const rawHref = el?.getAttribute('href');
      if (rawHref) {
        const resolved = resolveSafeHttpUrl(rawHref, url) ?? rawHref.trim();
        links[rel] = resolved.slice(0, PAGE_FACT_VALUE_LIMIT);
      }
    }
  }

  // Structured RSS / Atom / JSON feed discovery
  const feeds: PageFeedLink[] = [];
  const seenFeedHrefs = new Set<string>();
  for (const linkEl of Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel~="alternate"][href]'))) {
    if (feeds.length >= 10) {
      break;
    }
    const rawType = (linkEl.getAttribute('type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!FEED_MIME_TYPES.has(rawType)) {
      continue;
    }
    const href = resolveSafeHttpUrl(linkEl.getAttribute('href'), url);
    if (!href || seenFeedHrefs.has(href)) {
      continue;
    }
    seenFeedHrefs.add(href);
    const feedTitle = linkEl.getAttribute('title')?.trim();
    feeds.push({
      type: rawType,
      href: href.slice(0, PAGE_FACT_VALUE_LIMIT),
      ...(feedTitle ? { title: feedTitle.slice(0, PAGE_FACT_VALUE_LIMIT) } : {})
    });
    if (rawType === 'application/rss+xml' && !Object.hasOwn(links, 'alternate:rss')) {
      links['alternate:rss'] = href.slice(0, PAGE_FACT_VALUE_LIMIT);
    } else if (rawType === 'application/atom+xml' && !Object.hasOwn(links, 'alternate:atom')) {
      links['alternate:atom'] = href.slice(0, PAGE_FACT_VALUE_LIMIT);
    } else if ((rawType === 'application/feed+json' || rawType === 'application/json') && !Object.hasOwn(links, 'alternate:json')) {
      links['alternate:json'] = href.slice(0, PAGE_FACT_VALUE_LIMIT);
    }
    if (!Object.hasOwn(links, 'alternate')) {
      links.alternate = href.slice(0, PAGE_FACT_VALUE_LIMIT);
    }
  }

  const elements: Record<string, Record<string, string>> = Object.create(null) as Record<string, Record<string, string>>;
  for (const [id, attrs] of Object.entries(keys.elements)) {
    const el = doc.getElementById(id) as HTMLElement | null;
    if (!el) {
      continue;
    }
    const record: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const attr of attrs) {
      if (attr.startsWith('preloaded:')) {
        const preloadedRaw = el.dataset?.preloaded ?? el.getAttribute('data-preloaded') ?? '';
        if (preloadedRaw) {
          const val = readPreloadedPath(preloadedRaw, attr.slice('preloaded:'.length));
          if (val !== undefined) {
            record[attr] = val.slice(0, PAGE_FACT_VALUE_LIMIT);
          }
        }
      } else {
        const datasetVal = el.dataset && Object.hasOwn(el.dataset, attr) ? el.dataset[attr] : undefined;
        const kebab = attr.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
        const rawVal = datasetVal ?? el.getAttribute(`data-${kebab}`) ?? el.getAttribute(attr);
        if (rawVal !== null && rawVal !== undefined) {
          record[attr] = rawVal.slice(0, PAGE_FACT_VALUE_LIMIT);
        }
      }
    }
    elements[id] = { ...record };
  }

  const matches: string[] = [];
  for (const selector of keys.selectors) {
    try {
      if (doc.querySelector(selector)) {
        matches.push(selector);
      }
    } catch {
      // Skip invalid selectors defensively.
    }
  }

  const htmlClass = String(doc.documentElement?.className ?? '').slice(0, PAGE_FACT_CLASS_LIMIT);
  const bodyClass = String(doc.body?.className ?? '').slice(0, PAGE_FACT_CLASS_LIMIT);

  const iconEl =
    doc.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"][href], link[rel="apple-touch-icon-precomposed"][href]')
    ?? doc.querySelector<HTMLLinkElement>('link[rel~="icon"][href]');
  const iconUrl = resolveSafeHttpUrl(iconEl?.getAttribute('href'), url);

  return {
    url,
    title,
    meta: { ...meta },
    links: { ...links },
    elements: { ...elements },
    matches,
    htmlClass,
    bodyClass,
    ...(iconUrl ? { iconUrl } : {}),
    looksLikeThread: detectLooksLikeThread(doc),
    ...(feeds.length > 0 ? { feeds } : {})
  };
}

// --- Runtime message dispatch ---

const GOLD_EDGE_ATTR = 'data-wukong-gold-edge';

/** The design-system --gold token (src/shared/design/tokens.css), light and dark. */
export const GOLD_TOKEN = Object.freeze({ light: '#b07f0c', dark: '#e0b040' });

function goldFor(view: Window | null): string {
  return view?.matchMedia?.('(prefers-color-scheme: dark)').matches === true ? GOLD_TOKEN.dark : GOLD_TOKEN.light;
}

// 2px gold inset border that marks the tab the agent works on. All styles are inline and !important so page CSS cannot
// restyle or hide it. Colour is the design-system gold token (src/shared/design/tokens.css: --gold light, dark variant).
export function setGoldEdge(visible: boolean, doc: Document = document): void {
  doc.querySelector(`[${GOLD_EDGE_ATTR}]`)?.remove();
  if (!visible || !doc.documentElement) {
    return;
  }
  const edge = doc.createElement('div');
  edge.setAttribute(GOLD_EDGE_ATTR, '');
  edge.setAttribute('aria-hidden', 'true');
  const styles: Record<string, string> = {
    all: 'initial',
    position: 'fixed',
    inset: '0',
    'box-sizing': 'border-box',
    border: `2px solid ${goldFor(doc.defaultView)}`,
    'pointer-events': 'none',
    'z-index': '2147483647',
    display: 'block'
  };
  for (const [name, value] of Object.entries(styles)) {
    edge.style.setProperty(name, value, 'important');
  }
  doc.documentElement.appendChild(edge);
}

export const TARGET_OUTLINE_MS = 800;
const TARGET_OUTLINE_FADE_MS = 150;
let removeTargetOutline: (() => void) | undefined;

/** Takes the outline of the last action's element off the page. */
export function hideTargetOutline(): void {
  removeTargetOutline?.();
}

// A mutation record's added and removed nodes without the target outline and pointer WukongMind draws and removes on
// <html>; null when the record changed nothing else, so they never count as the page reacting.
function pageNodes(r: MutationRecord): [Node[], Node[]] | null {
  const page = (nodes: NodeList): Node[] => [...nodes].filter(node => !AGENT_MARKS.has(node));
  const nodes: [Node[], Node[]] = [page(r.addedNodes), page(r.removedNodes)];
  return r.type === 'childList' && nodes[0].length + nodes[1].length === 0 ? null : nodes;
}

// Shown just before an action is sent, once its checks passed (design-chrome-extension.md: show the target before
// acting). Click-through and never focused, so it cannot change what the action reaches; it is only a cue and never
// changes the action's result.
function outlineTarget(el: Element, doc: Document): void {
  try {
    showTargetOutline(el.getBoundingClientRect(), doc);
  } catch {
    // No outline.
  }
}

// A brief gold outline around the element the agent just acted on. The host is inert, aria-hidden and styled inline with
// !important; the outline itself sits in a closed shadow root, so page CSS and scripts can neither restyle nor read it,
// and the target is never touched. A 1px hairline that fades in once (still under Reduce Motion); removed after
// TARGET_OUTLINE_MS, on navigation, or before any screenshot (pageBridge.clearTargetOutline). Colour: GOLD_TOKEN.
export function showTargetOutline(rect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>, doc: Document = document): void {
  removeTargetOutline?.();
  const view = doc.defaultView;
  if (!view || !doc.documentElement) {
    return;
  }
  const gold = goldFor(view);
  const host = doc.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('inert', '');
  const styles: Record<string, string> = {
    all: 'initial',
    position: 'fixed',
    left: `${rect.left - 2}px`,
    top: `${rect.top - 2}px`,
    width: `${rect.width + 4}px`,
    height: `${rect.height + 4}px`,
    'pointer-events': 'none',
    'z-index': '2147483647',
    display: 'block'
  };
  for (const [name, value] of Object.entries(styles)) {
    host.style.setProperty(name, value, 'important');
  }
  const box = doc.createElement('div');
  box.style.cssText = `box-sizing: border-box; width: 100%; height: 100%; border: 1px solid ${gold}; border-radius: 4px;`;
  host.attachShadow({ mode: 'closed' }).appendChild(box);
  AGENT_MARKS.add(host);
  doc.documentElement.appendChild(host);
  if (view.matchMedia?.('(prefers-reduced-motion: reduce)').matches !== true) {
    // One fade-in, opacity only and within the 250 ms motion rule (docs/wukongmind/design-motion.md).
    box.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: TARGET_OUTLINE_FADE_MS, easing: 'ease-out' });
  }
  const timer = setTimeout(() => remove(), TARGET_OUTLINE_MS);
  const remove = (): void => {
    clearTimeout(timer);
    view.removeEventListener('pagehide', remove);
    host.remove();
    if (removeTargetOutline === remove) removeTargetOutline = undefined;
  };
  view.addEventListener('pagehide', remove);
  removeTargetOutline = remove;
}

const CITATION_HIGHLIGHT = 'wukong-citation';
const CITATION_HIGHLIGHT_MS = 3_000;
let citationTimer: ReturnType<typeof setTimeout> | undefined;
let citationSheet: CSSStyleSheet | undefined;

// Finds `passage` in the page's visible text, ignoring whitespace differences, and returns its Range.
function findPassageRange(doc: Document, passage: string): Range | null {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode: n => (IGNORED_CONTENT_TAGS.has(n.parentElement?.tagName ?? '') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
  });
  // One whitespace-collapsed string, with each character's node and offset kept so a match maps back to a Range.
  let flat = '';
  const origin: { node: Text; offset: number }[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const raw = n.textContent ?? '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = /\s/.test(raw[i] ?? '') ? ' ' : (raw[i] ?? '');
      if (ch === ' ' && flat.endsWith(' ')) {
        continue;
      }
      flat += ch;
      origin.push({ node: n as Text, offset: i });
    }
  }
  const wanted = passage.replace(/\s+/g, ' ').trim();
  const length = flat.includes(wanted) ? wanted.length : 80;
  const at = flat.indexOf(wanted.slice(0, length));
  const first = origin[at];
  const last = origin[at + Math.min(length, wanted.length) - 1];
  if (!wanted || at < 0 || !first || !last) {
    return null;
  }
  const range = doc.createRange();
  range.setStart(first.node, first.offset);
  range.setEnd(last.node, last.offset + 1);
  return range;
}

// Scrolls a cited passage (or forum post) into view and marks it with the CSS Custom Highlight API, so the page DOM is
// never mutated; the mark fades after a few seconds. Colour: design-system jade wash (tokens.css), dark variant by media.
export function highlightCitation(quote: string | undefined, postNumber: number | undefined, doc: Document = document): { found: boolean } {
  const view = doc.defaultView;
  const post = postNumber === undefined ? null : doc.querySelector(`[data-post-number="${postNumber}"], #post_${postNumber}`);
  let range: Range | null = null;
  if (post) {
    range = doc.createRange();
    range.selectNodeContents(post);
  } else if (quote && doc.body) {
    range = findPassageRange(doc, quote);
  }
  const target = range?.startContainer.parentElement;
  if (!range || !target || !view?.CSS?.highlights || typeof Highlight === 'undefined') {
    return { found: false };
  }
  const reduced = view.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  (post ?? target).scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
  if (!citationSheet) {
    citationSheet = new CSSStyleSheet();
    citationSheet.replaceSync(
      `::highlight(${CITATION_HIGHLIGHT}) { background-color: #dcefeb; color: #1a1612; }
      @media (prefers-color-scheme: dark) { ::highlight(${CITATION_HIGHLIGHT}) { background-color: #12302c; color: #f2ede4; } }`
    );
  }
  const sheet = citationSheet;
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets.filter(item => item !== sheet), sheet];
  view.CSS.highlights.set(CITATION_HIGHLIGHT, new Highlight(range));
  clearTimeout(citationTimer);
  citationTimer = setTimeout(() => {
    view.CSS.highlights.delete(CITATION_HIGHLIGHT);
    doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter(item => item !== sheet);
  }, CITATION_HIGHLIGHT_MS);
  return { found: true };
}

// --- Element picker: a gold outline follows the hovered element; a click picks it, Esc cancels. ---

const PICKER_ATTR = 'data-wukong-element-picker';
const PICKER_TEXT_MAX = 1_500;
const PICKER_HTML_MAX = 2_000;
const PICKER_ATTRS = new Set(['id', 'class', 'href', 'src', 'alt', 'title', 'type', 'name', 'role', 'aria-label', 'placeholder']);
const PICKER_BLOCKED_EVENTS = ['pointerdown', 'mousedown', 'mouseup', 'click'] as const;
let stopPicking: (() => void) | undefined;

export interface PickedElement {
  readonly picked: boolean;
  readonly label?: string;
  readonly description?: string;
  readonly url?: string;
}

function elementLabel(el: Element): string {
  const cls = el.classList[0];
  return `${el.localName}${el.id ? `#${el.id}` : ''}${cls ? `.${cls}` : ''}`;
}

// Shortest selector that matches only this element: its id, else tag:nth-of-type segments joined upward until unique.
function uniqueSelector(el: Element, doc: Document): string {
  const segments: string[] = [];
  for (let node: Element | null = el; node && node !== doc.documentElement; node = node.parentElement) {
    if (node.id && doc.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
      segments.unshift(`#${CSS.escape(node.id)}`);
    } else {
      const same = node.parentElement ? [...node.parentElement.children].filter(child => child.localName === node.localName) : [];
      segments.unshift(same.length > 1 ? `${node.localName}:nth-of-type(${same.indexOf(node) + 1})` : node.localName);
    }
    const selector = segments.join(' > ');
    if (doc.querySelectorAll(selector).length === 1) return selector;
  }
  return segments.join(' > ');
}

function describeElement(el: Element, doc: Document): PickedElement {
  const label = elementLabel(el);
  const clone = el.cloneNode(true) as Element;
  for (const node of [clone, ...clone.querySelectorAll('*')]) {
    for (const attr of [...node.attributes]) if (!PICKER_ATTRS.has(attr.name)) node.removeAttribute(attr.name);
  }
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, PICKER_TEXT_MAX);
  const description = [
    label,
    `selector: ${uniqueSelector(el, doc)}`,
    `role: ${el.getAttribute('role') ?? ''} aria-label: ${el.getAttribute('aria-label') ?? ''}`,
    `text: ${text}`,
    `html: ${clone.outerHTML.slice(0, PICKER_HTML_MAX)}`
  ].join('\n');
  return { picked: true, label, description, url: doc.URL };
}

function pickElement(doc: Document): Promise<PickedElement> {
  stopPicking?.();
  return new Promise(resolve => {
    const view = doc.defaultView ?? window;
    const box = doc.createElement('div');
    box.setAttribute(PICKER_ATTR, '');
    box.setAttribute('aria-hidden', 'true');
    const dark = view.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
    const gold = goldFor(view);
    const tag = doc.createElement('span');
    const styles: Record<string, string> = {
      all: 'initial',
      position: 'fixed',
      'box-sizing': 'border-box',
      border: `2px solid ${gold}`,
      'pointer-events': 'none',
      'z-index': '2147483647',
      display: 'none'
    };
    for (const [name, value] of Object.entries(styles)) box.style.setProperty(name, value, 'important');
    const tagStyles: Record<string, string> = {
      all: 'initial',
      position: 'absolute',
      left: '0',
      top: '0',
      background: gold,
      color: dark ? '#1a1612' : '#ffffff',
      font: '11px/1.4 ui-monospace, monospace',
      padding: '0 4px',
      'pointer-events': 'none'
    };
    for (const [name, value] of Object.entries(tagStyles)) tag.style.setProperty(name, value, 'important');
    box.appendChild(tag);
    doc.documentElement.appendChild(box);

    const move = (event: MouseEvent): void => {
      if (!(event.target instanceof Element)) return;
      const rect = event.target.getBoundingClientRect();
      tag.textContent = elementLabel(event.target);
      for (const [name, value] of Object.entries({ left: rect.left, top: rect.top, width: rect.width, height: rect.height })) {
        box.style.setProperty(name, `${value}px`, 'important');
      }
      box.style.setProperty('display', 'block', 'important');
    };
    const swallow = (event: Event): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const click = (event: MouseEvent): void => {
      swallow(event);
      finish(event.target instanceof Element ? describeElement(event.target, doc) : { picked: false });
    };
    const key = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      swallow(event);
      finish({ picked: false });
    };
    const finish = (result: PickedElement): void => {
      doc.removeEventListener('mousemove', move, true);
      doc.removeEventListener('click', click, true);
      doc.removeEventListener('keydown', key, true);
      for (const type of PICKER_BLOCKED_EVENTS) doc.removeEventListener(type, swallow, true);
      view.removeEventListener('pagehide', cancel);
      box.remove();
      stopPicking = undefined;
      resolve(result);
    };
    const cancel = (): void => finish({ picked: false });
    doc.addEventListener('mousemove', move, true);
    doc.addEventListener('click', click, true);
    doc.addEventListener('keydown', key, true);
    for (const type of PICKER_BLOCKED_EVENTS) if (type !== 'click') doc.addEventListener(type, swallow, true);
    view.addEventListener('pagehide', cancel);
    stopPicking = cancel;
  });
}

type PageBridgeHandler = (payload: unknown, doc: Document) => unknown | Promise<unknown>;

// Pure, so the iPhone app's page script (ios-page-actions.ts) is built without the actions it never offers.
const BRIDGE_HANDLERS: Readonly<Record<PageBridgeAction, PageBridgeHandler>> = /* @__PURE__ */ Object.freeze({
  'pageBridge.ping': () => ({ ready: true }),
  'pageBridge.readPage': (payload, doc) => readPageInBatches((payload as ReadPageRequest | undefined) ?? {}, doc),
  'pageBridge.snapshot': (_payload, doc) => capturePageStateSnapshotInBatches(doc),
  'pageBridge.pageFacts': (payload, doc) => extractPageFacts(doc, (payload as PageFactKeys | undefined) ?? BUILTIN_PAGE_FACT_KEYS),
  'pageBridge.selection': (_payload, doc) => ({
    text: (doc.getSelection()?.toString() ?? '').trim().slice(0, DEFAULT_TEXT_MAX_CHARS),
    url: doc.URL
  }),
  'pageBridge.injectCss': (payload, doc) => {
    if (typeof payload !== 'object' || payload === null) {
      throw new PageBridgeError('invalidArguments', 'pageBridge.injectCss requires a payload object.');
    }
    return injectCss(payload as InjectCssRequest, doc);
  },
  'pageBridge.waitFor': (payload, doc) => {
    if (typeof payload !== 'object' || payload === null) {
      throw new PageBridgeError('invalidArguments', 'pageBridge.waitFor requires a payload object.');
    }
    return waitFor(payload as WaitForRequest, doc);
  },
  'pageBridge.networkLog': (payload, doc): { entries: NetworkLogEntry[]; available: boolean } =>
    queryNetworkLogFromBridge(doc, (payload as NetworkLogQuery | undefined) ?? {}),
  'pageBridge.clearNetworkLog': (_payload, doc) => clearNetworkLogViaBridge(doc),
  'pageBridge.clearTargetOutline': async (_payload, doc) => {
    const drawn = removeTargetOutline !== undefined;
    removeTargetOutline?.();
    // One frame, so the screenshot taken next is of a repainted page.
    if (drawn) await nextFrame(doc.defaultView);
    return { cleared: drawn };
  },
  // Off around a screenshot (answers after a repaint) and when a run ends; `stop` also calls off an action on its way.
  'pageBridge.agentCursor': async (payload, doc) => {
    const { visible, stop } = (payload ?? {}) as { visible?: unknown; stop?: unknown };
    if (visible === true) {
      restoreAgentCursor(doc);
    } else if (stop === true) {
      stopAgentCursor();
    } else if (hideAgentCursor()) {
      await nextFrame(doc.defaultView);
    }
  },
  'pageBridge.goldEdge': (payload, doc) => setGoldEdge((payload as { visible?: unknown } | undefined)?.visible === true, doc),
  'pageBridge.pickElement': (payload, doc) => {
    if ((payload as { cancel?: unknown } | undefined)?.cancel === true) {
      stopPicking?.();
      return { picked: false };
    }
    return pickElement(doc);
  },
  'pageBridge.describeRef': (payload, doc) => {
    // press_key sends `submit`, and may leave out the ref to act on the focused element.
    const { ref, scope, submit, type } = (payload ?? {}) as { ref?: unknown; scope?: unknown; submit?: unknown; type?: unknown };
    if (type === true) {
      return describeTypeTarget(resolveRef(ref, String(scope ?? ''), doc), submit === true);
    }
    if (typeof submit !== 'boolean') {
      return describeClickTarget(resolveRef(ref, String(scope ?? ''), doc));
    }
    const el = ref === undefined ? (doc.activeElement ?? doc.documentElement) : resolveRef(ref, String(scope ?? ''), doc);
    return describeKeyTarget(el, submit);
  },
  // The HTTP status of the document's own load (Navigation Timing); null when the browser does not say, or when a hash
  // or pushState navigation moved the page on from the URL that load was for.
  'pageBridge.navStatus': (_payload, doc) => {
    const view = doc.defaultView;
    const entry = view?.performance?.getEntriesByType?.('navigation')?.[0] as { name?: string; responseStatus?: number } | undefined;
    const current = entry?.name === String(view?.location?.href);
    return current && typeof entry?.responseStatus === 'number' && entry.responseStatus > 0 ? entry.responseStatus : null;
  },
  'pageBridge.labelRef': (payload, doc) => {
    const { ref, scope } = (payload ?? {}) as { ref?: unknown; scope?: unknown };
    // press_key without a ref acts on whatever is focused when it runs: say so, not what is focused now.
    return ref === undefined ? { role: 'focus' } : describeLabel(resolveRef(ref, String(scope ?? ''), doc));
  },
  'pageBridge.click': (payload, doc) => clickRef((payload ?? {}) as ClickRequest, doc),
  'pageBridge.type': (payload, doc) => typeRef((payload ?? {}) as TypeRequest, doc),
  'pageBridge.selectOption': (payload, doc) => selectOptionRef((payload ?? {}) as SelectOptionRequest, doc),
  'pageBridge.pressKey': (payload, doc) => pressKey((payload ?? {}) as PressKeyRequest, doc),
  'pageBridge.hover': (payload, doc) => hoverRef((payload ?? {}) as { ref?: unknown; scope?: string }, doc),
  'pageBridge.scroll': (payload, doc) => scrollPage((payload ?? {}) as ScrollRequest, doc),
  'pageBridge.highlightCitation': (payload, doc) => {
    const { quote, postNumber } = (payload ?? {}) as { quote?: unknown; postNumber?: unknown };
    return highlightCitation(typeof quote === 'string' ? quote : undefined, typeof postNumber === 'number' ? postNumber : undefined, doc);
  }
});

export function isPageBridgeAction(action: unknown): action is PageBridgeAction {
  return typeof action === 'string' && Object.hasOwn(BRIDGE_HANDLERS, action);
}

export async function handlePageBridgeMessage(request: unknown, doc: Document = document): Promise<PageBridgeResponse> {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return { success: false, error: 'Invalid pageBridge message envelope.', code: 'invalidArguments' };
  }
  const envelope = request as { action?: unknown; payload?: unknown };
  if (!isPageBridgeAction(envelope.action)) {
    return { success: false, error: `Unknown pageBridge action: ${String(envelope.action)}`, code: 'invalidArguments' };
  }

  try {
    const handler = BRIDGE_HANDLERS[envelope.action];
    const data = await handler(envelope.payload, doc);
    return { success: true, data };
  } catch (error) {
    if (error instanceof PageBridgeError) {
      return { success: false, error: error.message, code: error.code };
    }
    const message = error instanceof Error ? error.message : String(error ?? 'Page bridge error');
    return { success: false, error: message, code: 'internalError' };
  }
}

export interface PageBridgeHandle {
  readonly installed: boolean;
  dispose(): void;
}

export function installPageBridge(doc: Document = document): PageBridgeHandle {
  const existing = getInstalledBridge(doc);
  if (existing) {
    return { installed: true, dispose: existing.dispose };
  }

  const win = doc.defaultView;
  const state = getDocState(doc);

  const onIsolatedError = (): void => {
    state.isolatedErrorCount += 1;
  };
  win?.addEventListener('error', onIsolatedError, false);
  win?.addEventListener('unhandledrejection', onIsolatedError, false);
  // A page being left takes no more actions: not while it unloads, nor when it comes back from the back/forward cache.
  win?.addEventListener('pagehide', stopAgentCursor);

  const listener = (
    message: unknown,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void
  ): boolean | undefined => {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return undefined;
    }
    const action = (message as { action?: unknown }).action;
    if (!isPageBridgeAction(action)) {
      // Return undefined so unrelated runtime listeners remain unaffected.
      return undefined;
    }

    void (async () => {
      const response = await handlePageBridgeMessage(message, doc);
      try {
        sendResponse(response);
      } catch {
        // Ignore disconnected sender channel errors.
      }
    })();

    return true;
  };

  const hasRuntimeListener = typeof chrome !== 'undefined' && typeof chrome.runtime?.onMessage?.addListener === 'function';
  if (hasRuntimeListener) {
    chrome.runtime.onMessage.addListener(listener);
  }

  let disposed = false;
  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    win?.removeEventListener('error', onIsolatedError, false);
    win?.removeEventListener('unhandledrejection', onIsolatedError, false);
    win?.removeEventListener('pagehide', stopAgentCursor);
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.onMessage?.removeListener === 'function') {
      chrome.runtime.onMessage.removeListener(listener);
    }
    if (getInstalledBridge(doc)?.dispose === dispose) {
      Reflect.deleteProperty(doc, PAGE_BRIDGE_SYMBOL);
    }
  };

  Object.defineProperty(doc, PAGE_BRIDGE_SYMBOL, {
    value: { dispose },
    enumerable: false,
    configurable: true,
    writable: true
  });
  return { installed: true, dispose };
}
