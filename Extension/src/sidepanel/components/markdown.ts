// Safe Markdown rendering via `marked`, strict DOM allowlist sanitization (zero raw untrusted innerHTML),
// clickable Jade Seal citation chips ([S1], #1, [1]), and rAF-batched streaming MarkdownScheduler.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { Marked } from 'marked';

const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'A',
  'BLOCKQUOTE',
  'BR',
  'CODE',
  'DEL',
  'EM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HR',
  'LI',
  'OL',
  'P',
  'PRE',
  'SPAN',
  'STRONG',
  'SUB',
  'SUP',
  'TABLE',
  'TBODY',
  'TD',
  'TH',
  'THEAD',
  'TR',
  'UL'
]);

const DROP_WITH_CONTENT_TAGS: ReadonlySet<string> = new Set([
  'SCRIPT',
  'STYLE',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'APPLET',
  'NOSCRIPT',
  'SVG',
  'MATH',
  'TEMPLATE',
  'TEXTAREA',
  'TITLE',
  'HEAD'
]);

const SKIP_CITATION_ANCESTORS: ReadonlySet<string> = new Set(['A', 'CODE', 'PRE', 'BUTTON']);

// A bracket seal ([1], [S1]) sits tight after the cited word, with no space before the punctuation that follows.
// A bare #N post reference is prose and keeps its spaces.
const PUNCTUATION_AFTER_SEAL = /^\s+(?=[.,;:!?)\]。，；：！？）、])/;

const CITATION_REGEX = /\[S(\d+)(?:#(\d+))?\]|\[(\d{1,3})\]|(?<![A-Za-z0-9_/])#(\d{1,4})\b/g;

export interface CitationReference {
  readonly label: string;
  readonly index: number;
  readonly postNumber?: number;
  /** The quoted words (or else the sentence) just before the seal: what to look for on the cited page. */
  readonly passage?: string;
}

export interface RenderMarkdownOptions {
  readonly onCitationClick?: (ref: CitationReference) => void;
}

interface ParsedAllowedHref {
  readonly href: string;
  readonly isExternalHttp: boolean;
}

function parseAllowedHref(rawHref: string | null | undefined): ParsedAllowedHref | null {
  if (typeof rawHref !== 'string') {
    return null;
  }
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('//')) {
    return null;
  }
  // Reject any control characters / whitespace obfuscation anywhere in the href.
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return null;
    }
  }
  if (trimmed.startsWith('#')) {
    return trimmed.length > 1 ? { href: trimmed, isExternalHttp: false } : null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return { href: parsed.href, isExternalHttp: true };
    }
    if (parsed.protocol === 'mailto:') {
      return { href: trimmed, isExternalHttp: false };
    }
    return null;
  } catch {
    return null;
  }
}

export function isAllowedHref(rawHref: string | null | undefined): boolean {
  return parseAllowedHref(rawHref) !== null;
}

function sanitizeNode(sourceNode: Node, targetDoc: Document): Node | null {
  if (sourceNode.nodeType === 3 /* TEXT_NODE */) {
    return targetDoc.createTextNode(sourceNode.textContent ?? '');
  }
  if (sourceNode.nodeType !== 1 /* ELEMENT_NODE */) {
    return null;
  }

  const el = sourceNode as Element;
  const tag = el.tagName.toUpperCase();

  if (DROP_WITH_CONTENT_TAGS.has(tag)) {
    return null;
  }

  if (!ALLOWED_TAGS.has(tag)) {
    // Unwrap non-dangerous unknown tags by keeping sanitized child nodes, dropping attributes.
    const frag = targetDoc.createDocumentFragment();
    for (const child of Array.from(el.childNodes)) {
      const safeChild = sanitizeNode(child, targetDoc);
      if (safeChild) {
        frag.appendChild(safeChild);
      }
    }
    return frag;
  }

  const out = targetDoc.createElement(tag.toLowerCase());

  if (tag === 'A') {
    const allowed = parseAllowedHref(el.getAttribute('href'));
    if (allowed) {
      out.setAttribute('href', allowed.href);
      if (allowed.isExternalHttp) {
        out.setAttribute('target', '_blank');
        out.setAttribute('rel', 'noopener noreferrer');
      }
    }
    const title = el.getAttribute('title');
    if (typeof title === 'string' && title.trim().length > 0) {
      out.setAttribute('title', title.trim().slice(0, 200));
    }
  } else if (tag === 'TD' || tag === 'TH') {
    const align = el.getAttribute('align')?.toLowerCase();
    if (align === 'left' || align === 'center' || align === 'right') {
      out.setAttribute('align', align);
    }
  }

  for (const child of Array.from(el.childNodes)) {
    const safeChild = sanitizeNode(child, targetDoc);
    if (safeChild) {
      out.appendChild(safeChild);
    }
  }

  return out;
}

// Raw HTML embedded in model output never reaches the HTML parser with its original attributes: Chromium checks
// inline event handler attributes (onerror, onclick, ...) against the page CSP as soon as the parser sets them,
// even inside an inert detached document, so parsing them logs CSP violations in the side panel. Allowlisted
// tags are rebuilt with only the attributes the sanitizer keeps; every other tag (img, script, iframe, comments,
// ...) is escaped and rendered as literal text.
const RAW_HTML_TAG_REGEX = /<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
const RAW_HTML_ATTR_REGEX = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const RAW_HTML_KEPT_ATTRIBUTES: Readonly<Record<string, ReadonlySet<string>>> = {
  A: new Set(['href', 'title']),
  TD: new Set(['align']),
  TH: new Set(['align'])
};

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeHtmlAttributeValue(value: string): string {
  // Keep existing entities (e.g. &amp; in hrefs); only neutralize characters that could break out of the quotes.
  return value.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function rebuildAllowedRawTag(tag: string, isClosing: boolean, rawAttributes: string): string {
  const lower = tag.toLowerCase();
  if (isClosing) {
    return `</${lower}>`;
  }
  const kept = RAW_HTML_KEPT_ATTRIBUTES[tag];
  let attributes = '';
  if (kept) {
    for (const match of rawAttributes.matchAll(RAW_HTML_ATTR_REGEX)) {
      const name = (match[1] ?? '').toLowerCase();
      const value = match[2] ?? match[3] ?? match[4];
      if (kept.has(name) && value !== undefined) {
        attributes += ` ${name}="${escapeHtmlAttributeValue(value)}"`;
      }
    }
  }
  return `<${lower}${attributes}>`;
}

export function neutralizeRawHtml(rawHtml: string): string {
  let output = '';
  let lastIndex = 0;
  for (const match of rawHtml.matchAll(RAW_HTML_TAG_REGEX)) {
    const index = match.index ?? 0;
    output += rawHtml.slice(lastIndex, index).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const tag = (match[2] ?? '').toUpperCase();
    output += ALLOWED_TAGS.has(tag) ? rebuildAllowedRawTag(tag, match[1] === '/', match[3] ?? '') : escapeHtmlText(match[0]);
    lastIndex = index + match[0].length;
  }
  output += rawHtml.slice(lastIndex).replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return output;
}

const safeMarked = new Marked({
  gfm: true,
  breaks: false,
  async: false,
  renderer: {
    html({ text }) {
      return neutralizeRawHtml(text);
    }
  }
});

function parseInertHtmlBody(rawHtml: string, doc: Document): Node | null {
  // Parsing inside an inert detached HTMLDocument ensures scripts/img/event handlers never execute.
  if (doc.implementation && typeof doc.implementation.createHTMLDocument === 'function') {
    const inertDoc = doc.implementation.createHTMLDocument('');
    inertDoc.body.innerHTML = rawHtml;
    return inertDoc.body;
  }
  const tpl = doc.createElement('template');
  tpl.innerHTML = rawHtml;
  return tpl.content;
}

/** The last quoted span of the sentence ending at `end`, else that sentence; '' when there is none. */
function passageBefore(text: string, end: number): string {
  const sentence = (
    text
      .slice(0, end)
      .split(/[.!?。！？\n]\s*(?=\S)/)
      .pop() ?? ''
  ).trim();
  const quotes = [...sentence.matchAll(/[“"「]([^”"」]{8,})[”"」]/g)];
  return (quotes.at(-1)?.[1] ?? sentence).trim();
}

function linkifyCitationsInTree(root: DocumentFragment, doc: Document, onCitationClick?: (ref: CitationReference) => void): void {
  const walk = (node: Node): void => {
    if (node.nodeType === 1) {
      const tag = (node as Element).tagName.toUpperCase();
      if (SKIP_CITATION_ANCESTORS.has(tag)) {
        return;
      }
    }

    const children = Array.from(node.childNodes);
    for (const child of children) {
      if (child.nodeType === 3) {
        const text = child.textContent ?? '';
        CITATION_REGEX.lastIndex = 0;
        if (!CITATION_REGEX.test(text)) {
          continue;
        }
        CITATION_REGEX.lastIndex = 0;
        const replacement = doc.createDocumentFragment();
        let lastIndex = 0;
        let prevWasBracket = false;
        let match = CITATION_REGEX.exec(text);
        while (match !== null) {
          if (match.index > lastIndex) {
            const before = text.slice(lastIndex, match.index);
            const afterSeal = prevWasBracket ? before.replace(PUNCTUATION_AFTER_SEAL, '') : before;
            const tight = match[0].startsWith('[') && afterSeal.trim();
            replacement.appendChild(doc.createTextNode(tight ? afterSeal.trimEnd() : afterSeal));
          }

          const fullLabel = match[0];
          const sourceNum = match[1] ?? match[3] ?? match[4] ?? '1';
          const postNum = match[2] ? Number.parseInt(match[2], 10) : match[4] ? Number.parseInt(match[4], 10) : undefined;
          const passage = passageBefore(text, match.index);
          const ref: CitationReference = {
            label: fullLabel,
            ...(passage ? { passage } : {}),
            index: Number.parseInt(sourceNum, 10),
            ...(postNum !== undefined && Number.isFinite(postNum) ? { postNumber: postNum } : {})
          };

          const chip = doc.createElement('button');
          chip.type = 'button';
          chip.className = 'wk-seal wk-seal-jade wk-citation-chip';
          chip.textContent = fullLabel;
          chip.setAttribute('data-citation-index', String(ref.index));
          if (ref.postNumber !== undefined) {
            chip.setAttribute('data-citation-post', String(ref.postNumber));
          }
          chip.setAttribute('aria-label', `Citation ${fullLabel}`);
          if (onCitationClick) {
            chip.addEventListener('click', () => {
              onCitationClick(ref);
            });
          }
          replacement.appendChild(chip);

          prevWasBracket = fullLabel.startsWith('[');
          lastIndex = match.index + fullLabel.length;
          match = CITATION_REGEX.exec(text);
        }

        if (lastIndex < text.length) {
          replacement.appendChild(
            doc.createTextNode(prevWasBracket ? text.slice(lastIndex).replace(PUNCTUATION_AFTER_SEAL, '') : text.slice(lastIndex))
          );
        }
        node.replaceChild(replacement, child);
      } else if (child.nodeType === 1) {
        walk(child);
      }
    }
  };

  walk(root);
}

export function sanitizeHtmlToFragment(rawHtml: string, doc: Document = document, options: RenderMarkdownOptions = {}): DocumentFragment {
  const output = doc.createDocumentFragment();
  if (!rawHtml) {
    return output;
  }
  const sourceRoot = parseInertHtmlBody(rawHtml, doc);
  if (!sourceRoot) {
    return output;
  }
  for (const child of Array.from(sourceRoot.childNodes)) {
    const safeNode = sanitizeNode(child, doc);
    if (safeNode) {
      output.appendChild(safeNode);
    }
  }
  linkifyCitationsInTree(output, doc, options.onCitationClick);
  return output;
}

export function renderSafeMarkdown(container: HTMLElement, markdown: string, options: RenderMarkdownOptions = {}): void {
  const doc = container.ownerDocument ?? document;
  const trimmed = markdown ?? '';
  if (!trimmed) {
    container.replaceChildren();
    return;
  }
  const rawHtml = safeMarked.parse(trimmed, { async: false });
  const fragment = sanitizeHtmlToFragment(typeof rawHtml === 'string' ? rawHtml : '', doc, options);
  container.replaceChildren(fragment);
}

const STREAM_ENTER_CLASS = 'wk-stream-enter';

/**
 * Renders a growing streamed answer in place: blocks already shown keep their element (a growing block gets new
 * children, so its entry fade is not restarted) and only blocks appended at the end fade in.
 */
export function renderStreamingMarkdown(container: HTMLElement, markdown: string, options: RenderMarkdownOptions = {}): void {
  const doc = container.ownerDocument ?? document;
  const rawHtml = markdown ? safeMarked.parse(markdown, { async: false }) : '';
  const next = Array.from(sanitizeHtmlToFragment(typeof rawHtml === 'string' ? rawHtml : '', doc, options).childNodes);
  const shown = Array.from(container.childNodes);
  next.forEach((node, i) => {
    const old = shown[i];
    if (old && isElement(old) && isElement(node) && sameShell(old, node)) {
      old.replaceChildren(...Array.from(node.childNodes));
      return;
    }
    if (!old) {
      if (isElement(node)) {
        node.classList.add(STREAM_ENTER_CLASS);
      }
      container.append(node);
      return;
    }
    old.replaceWith(node);
  });
  for (const extra of shown.slice(next.length)) {
    extra.remove();
  }
}

const isElement = (node: Node): node is Element => node.nodeType === 1;

/** Same tag and attributes, ignoring the entry class this renderer added. */
function sameShell(shown: Element, next: Element): boolean {
  const bare = shown.cloneNode(false) as Element;
  bare.classList.remove(STREAM_ENTER_CLASS);
  if (!bare.classList.length) {
    bare.removeAttribute('class');
  }
  return bare.isEqualNode(next.cloneNode(false));
}

export function isNearBottom(scrollEl: HTMLElement, thresholdPx: number = 48): boolean {
  const remaining = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  return remaining <= thresholdPx;
}

export interface MarkdownSchedulerOptions {
  readonly scrollContainer?: HTMLElement | null;
  readonly requestFrame?: (cb: () => void) => number;
  readonly cancelFrame?: (id: number) => void;
}

/**
 * Coalesces streaming markdown deltas to at most one DOM render per animation frame
 * and preserves user scroll position unless already near bottom.
 */
export class MarkdownScheduler {
  private readonly pending = new Map<HTMLElement, { markdown: string; options?: RenderMarkdownOptions }>();
  private readonly scrollContainer: HTMLElement | null;
  private readonly requestFrame: (cb: () => void) => number;
  private readonly cancelFrame: (id: number) => void;
  private frameId: number | null = null;

  constructor(options: MarkdownSchedulerOptions = {}) {
    this.scrollContainer = options.scrollContainer ?? null;
    this.requestFrame =
      options.requestFrame
      ?? (cb =>
        typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame(cb) : Number(setTimeout(cb, 16)));
    this.cancelFrame =
      options.cancelFrame
      ?? (id => {
        if (typeof globalThis.cancelAnimationFrame === 'function') {
          globalThis.cancelAnimationFrame(id);
        } else {
          clearTimeout(id);
        }
      });
  }

  schedule(container: HTMLElement, markdown: string, options?: RenderMarkdownOptions): void {
    this.pending.set(container, { markdown, options });
    if (this.frameId === null) {
      this.frameId = this.requestFrame(() => {
        this.frameId = null;
        this.flush();
      });
    }
  }

  flush(): void {
    if (this.pending.size === 0) {
      return;
    }
    const shouldScroll = this.scrollContainer ? isNearBottom(this.scrollContainer) : false;
    const entries = Array.from(this.pending.entries());
    this.pending.clear();
    for (const [container, entry] of entries) {
      renderStreamingMarkdown(container, entry.markdown, entry.options);
    }
    if (shouldScroll && this.scrollContainer) {
      this.scrollContainer.scrollTop = this.scrollContainer.scrollHeight;
    }
  }

  dispose(): void {
    if (this.frameId !== null) {
      this.cancelFrame(this.frameId);
      this.frameId = null;
    }
    this.pending.clear();
  }
}
