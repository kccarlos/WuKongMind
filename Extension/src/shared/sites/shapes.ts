// Pure forum site shapes, zero-DOM HTML-to-text sanitization, URL helpers, and block formatters.

import type {
  ForumShape,
  ListHit,
  ListItem,
  ListShape,
  PageFactKeys,
  PageFacts,
  PageFeedLink,
  PostItem,
  ReadTopicArgs,
  RecognizedSite,
  SearchCommentsArgs,
  SearchForumArgs,
  SiteAdapter,
  SiteId,
  ThreadPost,
  ThreadShape
} from '../types/sites';
import { SITE_IDS } from '../types/sites';

export { SITE_IDS };
export type {
  ForumShape,
  ListHit,
  ListItem,
  ListShape,
  PageFactKeys,
  PageFacts,
  PageFeedLink,
  PostItem,
  ReadTopicArgs,
  RecognizedSite,
  SearchCommentsArgs,
  SearchForumArgs,
  SiteAdapter,
  SiteId,
  ThreadPost,
  ThreadShape
};

export const BLOCK_SEPARATOR = '\n\n\n';
export const DEFAULT_THREAD_PAGE_SIZE = 100;

export type ForumAdapterErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_URL'
  | 'LOGIN_REQUIRED'
  | 'CHALLENGE'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'
  | 'COMMENTS_UNAVAILABLE'
  | 'UNSUPPORTED'
  | 'ABORTED';

export interface ForumAdapterErrorOptions {
  status?: number;
  retryable?: boolean;
  needsUserAction?: boolean;
  retryAfterMs?: number;
  cause?: unknown;
}

export class ForumAdapterError extends Error {
  readonly code: ForumAdapterErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly needsUserAction: boolean;
  readonly retryAfterMs: number;

  constructor(code: ForumAdapterErrorCode, message: string, options: ForumAdapterErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ForumAdapterError';
    this.code = code;
    this.status = options.status ?? 0;
    this.retryable = options.retryable ?? false;
    this.needsUserAction = options.needsUserAction ?? false;
    this.retryAfterMs = options.retryAfterMs ?? 0;
  }
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const BASE_PATH_PATTERN = /^(\/[A-Za-z0-9._~-]+)*$/;

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return LOCAL_HOSTNAMES.has(lower);
}

export function isAllowedSiteProtocol(url: URL, allowPublicHttp = false): boolean {
  if (url.protocol === 'https:') {
    return true;
  }
  if (url.protocol === 'http:') {
    return allowPublicHttp || isLoopbackHost(url.hostname);
  }
  return false;
}

export function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function normalizeBasePath(value: string | null | undefined): string {
  const trimmed = String(value ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (!trimmed || trimmed === '/') {
    return '';
  }
  const prefixed = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (!BASE_PATH_PATTERN.test(prefixed)) {
    return '';
  }
  const segments = prefixed.split('/').filter(Boolean);
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      return '';
    }
  }
  return prefixed;
}

export function hasBasePathPrefix(pathname: string, basePath: string): boolean {
  if (!basePath) {
    return true;
  }
  return pathname === basePath || pathname.startsWith(`${basePath}/`);
}

export function parseSiteUrl(siteUrl: string): { origin: string; basePath: string } | null {
  const trimmed = String(siteUrl ?? '').trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  const rawPath = parsed.pathname.replace(/\/+$/, '');
  const normalized = normalizeBasePath(rawPath);
  if (rawPath !== normalized) {
    return null;
  }
  return { origin: parsed.origin, basePath: normalized };
}

export function normalizeSiteUrl(siteUrl: string): string {
  const parsed = parseSiteUrl(siteUrl);
  if (!parsed) {
    return '';
  }
  return `${parsed.origin}${parsed.basePath}`;
}

export function siteUrlFromPageUrl(url: URL | string, basePath = ''): string {
  let parsed: URL;
  try {
    parsed = url instanceof URL ? url : new URL(url);
  } catch {
    return '';
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) {
    return '';
  }
  const normalizedBasePath = normalizeBasePath(basePath);
  if (!hasBasePathPrefix(parsed.pathname, normalizedBasePath)) {
    return '';
  }
  return `${parsed.origin}${normalizedBasePath}`;
}

export function isSameForumUrl(targetUrl: URL | string, siteUrl: string): boolean {
  const site = parseSiteUrl(siteUrl);
  if (!site) {
    return false;
  }
  let target: URL;
  try {
    target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return false;
  }
  if (target.username || target.password) {
    return false;
  }
  if (target.origin === 'null' || target.origin !== site.origin) {
    return false;
  }
  return hasBasePathPrefix(target.pathname, site.basePath);
}

const ZERO_ENTITY_PATTERN = /&#(?:0+|x0+);/gi;

export function clampFiniteInt(value: number | undefined, fallback: number, min: number, max?: number): number {
  const candidate = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  const lowerBounded = Math.max(min, candidate);
  return max !== undefined ? Math.min(max, lowerBounded) : lowerBounded;
}

function stripControlAndSpace(value: string): string {
  const withoutNullEntities = value.replace(ZERO_ENTITY_PATTERN, '');
  let out = '';
  for (let i = 0; i < withoutNullEntities.length; i += 1) {
    const code = withoutNullEntities.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) {
      out += withoutNullEntities[i] ?? '';
    }
  }
  return out;
}

function hasDisallowedControlOrNullEntity(value: string): boolean {
  if (/&#(?:0+|x0+);/i.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x00 || code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return true;
    }
  }
  return false;
}

export function resolveRelativeUrl(rawHref: string, baseUrl: string): string {
  const trimmed = String(rawHref ?? '').trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return '';
  }
  const compact = stripControlAndSpace(trimmed);
  if (/^(?:javascript|vbscript|data):/i.test(compact) || hasDisallowedControlOrNullEntity(trimmed)) {
    return '';
  }
  try {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const resolved = new URL(trimmed, base);
    if ((resolved.protocol !== 'http:' && resolved.protocol !== 'https:') || !resolved.hostname) {
      return '';
    }
    if (resolved.username || resolved.password) {
      return '';
    }
    return resolved.href;
  } catch {
    return '';
  }
}

function normalizeHttpHref(rawHref: string, baseUrl?: string): string {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return '';
  }
  const compact = stripControlAndSpace(trimmed);
  if (/^(?:javascript|vbscript|data):/i.test(compact) || hasDisallowedControlOrNullEntity(trimmed)) {
    return '';
  }
  try {
    let resolved: URL;
    if (/^https?:\/\//i.test(compact)) {
      resolved = new URL(trimmed);
    } else if (baseUrl) {
      const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
      resolved = new URL(trimmed, base);
    } else {
      return '';
    }
    if ((resolved.protocol !== 'http:' && resolved.protocol !== 'https:') || !resolved.hostname) {
      return '';
    }
    if (resolved.username || resolved.password) {
      return '';
    }
    return resolved.href;
  } catch {
    return '';
  }
}

export function createEmptyPageFacts(url: string, partial: Partial<PageFacts> = {}): PageFacts {
  return {
    url: partial.url ?? url,
    title: partial.title ?? '',
    meta: partial.meta ?? {},
    links: partial.links ?? {},
    elements: partial.elements ?? {},
    matches: partial.matches ?? [],
    htmlClass: partial.htmlClass ?? '',
    bodyClass: partial.bodyClass ?? '',
    ...(partial.iconUrl !== undefined ? { iconUrl: partial.iconUrl } : {}),
    looksLikeThread: partial.looksLikeThread ?? false,
    ...(partial.feeds !== undefined ? { feeds: partial.feeds } : {})
  };
}

// Single-pass HTML entity map (Map avoids Object.prototype collisions completely).
const NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['ldquo', '\u201c'],
  ['rdquo', '\u201d'],
  ['hellip', '\u2026'],
  ['laquo', '\u00ab'],
  ['raquo', '\u00bb'],
  ['copy', '\u00a9'],
  ['reg', '\u00ae'],
  ['trade', '\u2122'],
  ['deg', '\u00b0'],
  ['euro', '\u20ac'],
  ['pound', '\u00a3'],
  ['cent', '\u00a2'],
  ['times', '\u00d7'],
  ['bull', '\u2022'],
  ['sol', '/'],
  ['num', '#'],
  ['lpar', '('],
  ['rpar', ')']
]);

const ENTITY_PATTERN = /&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi;

export function decodeEntities(value: string | null | undefined): string {
  const raw = String(value ?? '');
  if (!raw.includes('&')) {
    return raw;
  }
  return raw.replace(ENTITY_PATTERN, (match, body: string) => {
    if (body.startsWith('#')) {
      const isHex = body.startsWith('#x') || body.startsWith('#X');
      const code = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    const decoded = NAMED_ENTITIES.get(body.toLowerCase());
    return decoded ?? match;
  });
}

function isTagBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isTagStartChar(ch: string | undefined): boolean {
  if (!ch) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === '!' || ch === '?';
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

// Single-pass linear HTML attribute tokenizer that respects quoted value boundaries.
function visitHtmlAttributes(attrs: string, visitor: (name: string, value: string) => boolean): void {
  const len = attrs.length;
  let i = 0;

  while (i < len) {
    while (i < len && (isAsciiWhitespaceCode(attrs.charCodeAt(i)) || attrs[i] === '/')) {
      i += 1;
    }
    if (i >= len) {
      break;
    }

    const nameStart = i;
    while (i < len) {
      const ch = attrs[i];
      if (ch === '=' || ch === '/' || ch === '>' || isAsciiWhitespaceCode(attrs.charCodeAt(i))) {
        break;
      }
      i += 1;
    }

    if (i === nameStart) {
      // Stray '=' or '>' without an attribute name; advance to guarantee O(N) progress.
      i += 1;
      continue;
    }

    const name = attrs.slice(nameStart, i).toLowerCase();

    while (i < len && isAsciiWhitespaceCode(attrs.charCodeAt(i))) {
      i += 1;
    }

    let value = '';
    let validValue = true;
    if (i < len && attrs[i] === '=') {
      i += 1;
      while (i < len && isAsciiWhitespaceCode(attrs.charCodeAt(i))) {
        i += 1;
      }
      const quote = attrs[i];
      if (quote === '"' || quote === "'") {
        const endQuote = attrs.indexOf(quote, i + 1);
        if (endQuote === -1) {
          // Unclosed quote runs to end of tag attributes; stop scanning without matching subsequent tokens.
          validValue = false;
          i = len;
        } else {
          value = attrs.slice(i + 1, endQuote);
          i = endQuote + 1;
        }
      } else {
        const valStart = i;
        while (i < len && !isAsciiWhitespaceCode(attrs.charCodeAt(i)) && attrs[i] !== '>') {
          i += 1;
        }
        value = attrs.slice(valStart, i);
      }
    }

    if (validValue && visitor(name, value)) {
      return;
    }
  }
}

function extractHtmlAttribute(attrs: string, attrName: string): string {
  const target = attrName.toLowerCase();
  let found = '';
  visitHtmlAttributes(attrs, (name, value) => {
    if (name === target) {
      found = value;
      return true;
    }
    return false;
  });
  return found;
}

function hasMetaClassAttr(attrs: string): boolean {
  let matched = false;
  visitHtmlAttributes(attrs, (name, value) => {
    if (name === 'class') {
      const tokens = value.toLowerCase().split(/\s+/);
      if (tokens.includes('meta')) {
        matched = true;
        return true;
      }
    }
    return false;
  });
  return matched;
}

function protectDecodedText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function stripHtmlCommentsLinear(input: string): string {
  const first = input.indexOf('<!--');
  if (first === -1) {
    return input;
  }
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    const start = input.indexOf('<!--', cursor);
    if (start === -1) {
      chunks.push(input.slice(cursor));
      break;
    }
    if (start > cursor) {
      chunks.push(input.slice(cursor, start));
    }
    const end = input.indexOf('-->', start + 4);
    if (end === -1) {
      // Unclosed comment strips through EOF in O(N).
      break;
    }
    cursor = end + 3;
  }
  return chunks.join('');
}

const DANGEROUS_TAG_NAMES = ['script', 'style', 'noscript', 'template'] as const;

function matchDangerousTagAt(lower: string, pos: number, isClosing: boolean): (typeof DANGEROUS_TAG_NAMES)[number] | null {
  const offset = isClosing ? pos + 2 : pos + 1;
  for (const name of DANGEROUS_TAG_NAMES) {
    if (lower.startsWith(name, offset) && isTagBoundaryChar(lower[offset + name.length])) {
      return name;
    }
  }
  return null;
}

function stripDangerousTagsLinear(input: string): string {
  if (!input.includes('<')) {
    return input;
  }
  const lower = input.toLowerCase();
  const len = lower.length;
  if (!lower.includes('<script') && !lower.includes('<style') && !lower.includes('<noscript') && !lower.includes('<template')) {
    return input;
  }
  const chunks: string[] = [];
  let lastCopied = 0;
  let search = 0;

  while (search < len) {
    const lt = lower.indexOf('<', search);
    if (lt === -1) {
      break;
    }
    const ch = lower.charCodeAt(lt + 1);
    if (ch !== 115 && ch !== 110 && ch !== 116) {
      search = lt + 1;
      continue;
    }
    const tag = matchDangerousTagAt(lower, lt, false);
    if (!tag) {
      search = lt + 1;
      continue;
    }

    if (lt > lastCopied) {
      chunks.push(input.slice(lastCopied, lt));
    }
    const openGt = lower.indexOf('>', lt + 1 + tag.length);
    if (openGt === -1) {
      // Malformed unclosed opening tag (e.g. "Hello <script alert(1)") strips through EOF.
      return chunks.join('');
    }

    const nestable = tag === 'noscript' || tag === 'template';
    let depth = 1;
    let scan = openGt + 1;
    let closedEnd = -1;

    while (scan < len) {
      const nextLt = lower.indexOf('<', scan);
      if (nextLt === -1) {
        break;
      }
      if (lower[nextLt + 1] === '/' && matchDangerousTagAt(lower, nextLt, true) === tag) {
        const closeGt = lower.indexOf('>', nextLt + 2 + tag.length);
        if (closeGt === -1) {
          break;
        }
        depth -= 1;
        scan = closeGt + 1;
        if (depth === 0) {
          closedEnd = scan;
          break;
        }
        continue;
      }
      if (nestable && matchDangerousTagAt(lower, nextLt, false) === tag) {
        const nestedGt = lower.indexOf('>', nextLt + 1 + tag.length);
        if (nestedGt === -1) {
          break;
        }
        if (lower[nestedGt - 1] !== '/') {
          depth += 1;
        }
        scan = nestedGt + 1;
        continue;
      }
      scan = nextLt + 1;
    }

    if (closedEnd === -1) {
      // Unclosed dangerous element strips through EOF in O(N).
      return chunks.join('');
    }
    lastCopied = closedEnd;
    search = closedEnd;
  }

  if (lastCopied === 0) {
    return input;
  }
  if (lastCopied < input.length) {
    chunks.push(input.slice(lastCopied));
  }
  return chunks.join('');
}

function stripDiscourseMetaDivsLinear(input: string): string {
  if (!input.includes('<') || !input.includes('>')) {
    return input;
  }
  const lower = input.toLowerCase();
  const len = lower.length;
  const stack: Array<{ start: number; isMeta: boolean }> = [];
  const ranges: Array<[number, number]> = [];
  let pos = 0;

  while (pos < len) {
    const lt = lower.indexOf('<', pos);
    if (lt === -1) {
      break;
    }
    if (lower[lt + 1] === '/' && lower.startsWith('div', lt + 2) && isTagBoundaryChar(lower[lt + 5])) {
      const gt = lower.indexOf('>', lt + 5);
      if (gt === -1) {
        break;
      }
      const frame = stack.pop();
      if (frame?.isMeta) {
        ranges.push([frame.start, gt + 1]);
      }
      pos = gt + 1;
      continue;
    }
    if (lower.startsWith('div', lt + 1) && isTagBoundaryChar(lower[lt + 4])) {
      const gt = lower.indexOf('>', lt + 4);
      if (gt === -1) {
        break;
      }
      if (lower[gt - 1] !== '/') {
        const attrs = input.slice(lt + 4, gt);
        stack.push({ start: lt, isMeta: hasMetaClassAttr(attrs) });
      }
      pos = gt + 1;
      continue;
    }
    pos = lt + 1;
  }

  if (ranges.length === 0) {
    return input;
  }

  ranges.sort((a, b) => a[0] - b[0]);
  const chunks: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start >= cursor) {
      if (start > cursor) {
        chunks.push(input.slice(cursor, start));
      }
      cursor = end;
    } else if (end > cursor) {
      cursor = end;
    }
  }
  if (cursor < input.length) {
    chunks.push(input.slice(cursor));
  }
  return chunks.join('');
}

function stripHtmlTagsLinear(input: string): string {
  if (!input.includes('<') || !input.includes('>')) {
    return input;
  }
  const chunks: string[] = [];
  let lastCopied = 0;
  let search = 0;
  while (search < input.length) {
    const lt = input.indexOf('<', search);
    if (lt === -1) {
      break;
    }
    const next = input[lt + 1];
    const isTag = next === '/' ? isTagStartChar(input[lt + 2]) : isTagStartChar(next);
    if (!isTag) {
      search = lt + 1;
      continue;
    }
    const gt = input.indexOf('>', lt + 1);
    if (gt === -1) {
      break;
    }
    if (lt > lastCopied) {
      chunks.push(input.slice(lastCopied, lt));
    }
    lastCopied = gt + 1;
    search = gt + 1;
  }
  if (lastCopied === 0) {
    return input;
  }
  if (lastCopied < input.length) {
    chunks.push(input.slice(lastCopied));
  }
  return chunks.join('');
}

function convertLinksLinear(input: string, options: HtmlToTextOptions): string {
  if (!input.includes('<') || !input.includes('>')) {
    return input;
  }
  const lower = input.toLowerCase();
  const len = lower.length;
  if (!lower.includes('</a')) {
    return input;
  }
  const chunks: string[] = [];
  let lastCopied = 0;
  let search = 0;

  while (search < len) {
    const lt = lower.indexOf('<', search);
    if (lt === -1) {
      break;
    }
    if (lower[lt + 1] !== 'a' || !isTagBoundaryChar(lower[lt + 2])) {
      search = lt + 1;
      continue;
    }
    const openGt = lower.indexOf('>', lt + 2);
    if (openGt === -1) {
      break;
    }

    let closeStart = -1;
    let closeEnd = -1;
    let closeScan = openGt + 1;
    while (closeScan < len) {
      const candidate = lower.indexOf('</a', closeScan);
      if (candidate === -1) {
        break;
      }
      if (isTagBoundaryChar(lower[candidate + 3])) {
        const closeGt = lower.indexOf('>', candidate + 3);
        if (closeGt !== -1) {
          closeStart = candidate;
          closeEnd = closeGt + 1;
        }
        break;
      }
      closeScan = candidate + 3;
    }

    if (closeStart === -1) {
      break;
    }

    if (lt > lastCopied) {
      chunks.push(input.slice(lastCopied, lt));
    }
    const attrs = input.slice(lt + 2, openGt);
    const inner = input.slice(openGt + 1, closeStart);
    const rawHref = decodeEntities(extractHtmlAttribute(attrs, 'href')).trim();
    const label = stripHtmlTagsLinear(inner).trim();

    if (!rawHref) {
      chunks.push(inner);
    } else {
      const resolvedHref = normalizeHttpHref(rawHref, options.baseUrl);
      const decodedLabel = decodeEntities(label);
      if (
        resolvedHref
        && label.length > 0
        && decodedLabel !== resolvedHref
        && decodedLabel !== rawHref
        && `${decodedLabel}/` !== resolvedHref
      ) {
        chunks.push(`${inner} (${protectDecodedText(resolvedHref)})`);
      } else {
        chunks.push(inner);
      }
    }

    lastCopied = closeEnd;
    search = closeEnd;
  }

  if (lastCopied === 0) {
    return input;
  }
  if (lastCopied < input.length) {
    chunks.push(input.slice(lastCopied));
  }
  return chunks.join('');
}

function convertImagesLinear(input: string): string {
  if (!input.includes('<') || !input.includes('>')) {
    return input;
  }
  const lower = input.toLowerCase();
  const len = lower.length;
  if (!lower.includes('<img')) {
    return input;
  }
  const chunks: string[] = [];
  let lastCopied = 0;
  let search = 0;

  while (search < len) {
    const lt = lower.indexOf('<img', search);
    if (lt === -1) {
      break;
    }
    if (!isTagBoundaryChar(lower[lt + 4])) {
      search = lt + 4;
      continue;
    }
    const gt = lower.indexOf('>', lt + 4);
    if (gt === -1) {
      break;
    }
    if (lt > lastCopied) {
      chunks.push(input.slice(lastCopied, lt));
    }
    const attrs = input.slice(lt + 4, gt);
    const alt = decodeEntities(extractHtmlAttribute(attrs, 'alt')).replace(/\s+/g, ' ').trim();
    chunks.push(alt ? `[image: ${protectDecodedText(alt)}]` : '[image]');
    lastCopied = gt + 1;
    search = gt + 1;
  }

  if (lastCopied === 0) {
    return input;
  }
  if (lastCopied < input.length) {
    chunks.push(input.slice(lastCopied));
  }
  return chunks.join('');
}

const BLOCK_BOUNDARY_TAGS = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'table',
  'tr',
  'pre',
  'figure',
  'section',
  'article',
  'aside'
]);

function convertSimpleTagsLinear(input: string): string {
  if (!input.includes('<') || !input.includes('>')) {
    return input;
  }
  const lower = input.toLowerCase();
  const len = lower.length;
  const chunks: string[] = [];
  let lastCopied = 0;
  let search = 0;

  while (search < len) {
    const lt = lower.indexOf('<', search);
    if (lt === -1) {
      break;
    }
    const isClosing = lower[lt + 1] === '/';
    const nameStart = isClosing ? lt + 2 : lt + 1;
    let nameEnd = nameStart;
    while (nameEnd < len) {
      const code = lower.charCodeAt(nameEnd);
      if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
        nameEnd += 1;
      } else {
        break;
      }
    }
    if (nameEnd === nameStart || !isTagBoundaryChar(lower[nameEnd])) {
      search = Math.max(nameEnd, lt + 1);
      continue;
    }
    const tag = lower.slice(nameStart, nameEnd);
    let replacement: string | null = null;
    if (!isClosing && tag === 'br') {
      replacement = '\n';
    } else if (!isClosing && tag === 'li') {
      replacement = '\n- ';
    } else if (isClosing && (tag === 'td' || tag === 'th')) {
      replacement = ' | ';
    } else if (BLOCK_BOUNDARY_TAGS.has(tag)) {
      replacement = '\n\n';
    }

    if (replacement === null) {
      search = nameEnd;
      continue;
    }

    const gt = lower.indexOf('>', nameEnd);
    if (gt === -1) {
      break;
    }

    if (lt > lastCopied) {
      chunks.push(input.slice(lastCopied, lt));
    }
    chunks.push(replacement);
    lastCopied = gt + 1;
    search = gt + 1;
  }

  if (lastCopied === 0) {
    return input;
  }
  if (lastCopied < input.length) {
    chunks.push(input.slice(lastCopied));
  }
  return chunks.join('');
}

function convertBlockquotesLinear(input: string): string {
  if (!input.includes('<') || !input.includes('>')) {
    return input;
  }
  const lower = input.toLowerCase();
  const len = lower.length;
  if (!lower.includes('</blockquote')) {
    return input;
  }

  const buffers: string[][] = [[]];
  let lastCopied = 0;
  let search = 0;

  while (search < len) {
    const lt = lower.indexOf('<', search);
    if (lt === -1) {
      break;
    }

    const isClose = lower[lt + 1] === '/' && lower.startsWith('blockquote', lt + 2) && isTagBoundaryChar(lower[lt + 12]);
    const isOpen = !isClose && lower.startsWith('blockquote', lt + 1) && isTagBoundaryChar(lower[lt + 11]);
    if (!isOpen && !isClose) {
      search = lt + 1;
      continue;
    }

    const gt = lower.indexOf('>', lt + (isClose ? 12 : 11));
    if (gt === -1) {
      break;
    }

    const current = buffers[buffers.length - 1];
    if (lt > lastCopied && current) {
      current.push(input.slice(lastCopied, lt));
    }
    lastCopied = gt + 1;
    search = gt + 1;

    if (isOpen) {
      if (buffers.length <= 10) {
        buffers.push([]);
      }
    } else if (buffers.length > 1) {
      const innerChunks = buffers.pop() ?? [];
      const cleaned = tidyWhitespace(stripHtmlTagsLinear(innerChunks.join('')));
      const parent = buffers[buffers.length - 1];
      if (!cleaned) {
        parent?.push('\n\n');
      } else {
        const quoted = cleaned
          .split('\n')
          .map(line => {
            if (!line) {
              return '>';
            }
            return line.startsWith('>') ? `>${line}` : `> ${line}`;
          })
          .join('\n');
        parent?.push(`\n\n${quoted}\n\n`);
      }
    }
  }

  const tail = buffers[buffers.length - 1];
  if (lastCopied < input.length && tail) {
    tail.push(input.slice(lastCopied));
  }
  return buffers.map(parts => parts.join('')).join('');
}

export interface HtmlToTextOptions {
  baseUrl?: string;
  stripDiscourseMeta?: boolean;
}

function convertHtmlFragment(html: string, options: HtmlToTextOptions): string {
  let text = html.replace(/\r\n?/g, '\n');

  // Linear-time comment & dangerous/non-content element stripping (strictly O(N), balanced nesting).
  text = stripHtmlCommentsLinear(text);
  text = stripDangerousTagsLinear(text);

  // Optionally strip Discourse lightbox .meta caption divs (balanced <div> depth, strictly O(N)).
  if (options.stripDiscourseMeta) {
    text = stripDiscourseMetaDivsLinear(text);
  }

  // Convert links and images in linear time, protecting decoded attributes against double-decoding.
  text = convertLinksLinear(text, options);
  text = convertImagesLinear(text);

  // Line breaks, list items, table cells, and block boundaries in linear time.
  text = convertSimpleTagsLinear(text);

  // Nested blockquotes up to depth 10 in a single linear pass.
  text = convertBlockquotesLinear(text);

  // Strip remaining HTML tags in linear time (preserves standalone "1 < 2" and "<3").
  text = stripHtmlTagsLinear(text);

  return text;
}

function tidyWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v\u00a0 ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function htmlToText(html: string | null | undefined, options: HtmlToTextOptions = {}): string {
  const raw = String(html ?? '');
  if (!raw) {
    return '';
  }
  const stripped = convertHtmlFragment(raw, options);
  // Decode entities ONCE at the very end so &lt;script&gt; or &amp;#038; is never double-decoded or parsed as HTML.
  const decoded = decodeEntities(stripped);
  return tidyWhitespace(decoded);
}

export function oneLineText(value: string | null | undefined, maxLength?: number): string {
  const collapsed = decodeEntities(String(value ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLength !== undefined && maxLength >= 0 && collapsed.length > maxLength) {
    return collapsed.slice(0, maxLength);
  }
  return collapsed;
}

export function oneLineHtml(html: string | null | undefined, maxLength?: number): string {
  const collapsed = htmlToText(html).replace(/\s+/g, ' ').trim();
  if (maxLength !== undefined && maxLength >= 0 && collapsed.length > maxLength) {
    return collapsed.slice(0, maxLength);
  }
  return collapsed;
}

export function sanitizeBody(body: string | null | undefined): string {
  return String(body ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function formatAuthorToken(name: string | null | undefined): string {
  const cleaned = String(name ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  return cleaned || 'anonymous';
}

export function unixSecondsToIso(seconds: number | null | undefined): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  const date = new Date(Math.round(seconds * 1000));
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return date.toISOString();
}

export function wpGmtToIso(raw: string | null | undefined): string | undefined {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return undefined;
  }
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed) ? trimmed : `${trimmed}Z`;
  const parsed = new Date(withZone);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }
  return parsed.toISOString();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatUtcTimestamp(raw?: string | number | Date): string {
  if (raw === undefined || raw === null || raw === '') {
    return '';
  }
  let date: Date;
  if (raw instanceof Date) {
    date = raw;
  } else if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return '';
    }
    const ms = raw > 1e12 ? raw : raw * 1000;
    date = new Date(ms);
  } else {
    const trimmed = raw.trim();
    if (!trimmed) {
      return '';
    }
    const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed) ? `${trimmed}Z` : trimmed;
    date = new Date(normalized);
  }
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())} UTC`;
}

export function formatPostBlock(post: ThreadPost): string {
  const author = formatAuthorToken(post.author);
  const timestamp = formatUtcTimestamp(post.date) || '1970-01-01 00:00:00 UTC';
  const header = `${author} | ${timestamp} | #${post.number}`;
  const cleanBody = sanitizeBody(post.body) || '(no text)';
  const needsReplyPrefix = post.replyTo !== undefined && post.replyTo > 0 && !cleanBody.startsWith('[Reply to #');
  const body = needsReplyPrefix ? `[Reply to #${post.replyTo}]\n${cleanBody}` : cleanBody;
  return `${header}\n${body}`;
}

export function filterThreadPosts(posts: readonly ThreadPost[], query: string): ThreadPost[] {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized || posts.length === 0) {
    return [...posts];
  }
  const terms = [...new Set(normalized.split(' ').filter(Boolean))];
  if (terms.length === 0) {
    return [...posts];
  }

  const opening = posts[0];
  const scored: Array<{ post: ThreadPost; score: number; index: number }> = [];

  for (let i = 1; i < posts.length; i += 1) {
    const post = posts[i];
    if (!post) {
      continue;
    }
    const haystack = `${post.author}\n${post.body}`.toLowerCase();
    let distinctMatches = 0;
    for (const term of terms) {
      if (haystack.includes(term)) {
        distinctMatches += 1;
      }
    }
    if (distinctMatches === 0) {
      continue;
    }
    const phraseBonus = terms.length > 1 && haystack.includes(normalized) ? terms.length : 0;
    scored.push({ post, score: distinctMatches + phraseBonus, index: i });
  }

  const orderedReplies = scored.toSorted((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index)).map(entry => entry.post);
  return opening ? [opening, ...orderedReplies] : orderedReplies;
}

export interface FormatThreadOptions {
  page?: number;
  pageSize?: number;
  query?: string;
  maxChars?: number;
}

/** Says that `thread.posts` is only part of the thread; names later pages only where the site's reader can fetch them. */
export function formatPartialThreadLine(thread: ThreadShape): string | undefined {
  const first = thread.posts[0];
  const last = thread.posts.at(-1);
  if (!thread.hasMore || !first || !last) {
    return undefined;
  }
  const total = thread.totalPosts !== undefined ? ` of ${thread.totalPosts}` : '';
  const line = `Loaded posts #${first.number}\u2013#${last.number}${total}; this is not the whole thread.`;
  if (thread.siteId !== 'discourse' && thread.siteId !== 'wordpress') {
    return line;
  }
  const loadedPages = thread.page ?? Math.max(1, Math.floor(thread.posts.length / DEFAULT_THREAD_PAGE_SIZE));
  const nextPage = loadedPages + 1;
  const lastPage = Math.ceil((thread.totalPosts ?? 0) / DEFAULT_THREAD_PAGE_SIZE);
  return `${line} Use page=${nextPage}${lastPage > nextPage ? `..${lastPage}` : ''} for later posts.`;
}

export function formatThreadShape(thread: ThreadShape, options: FormatThreadOptions = {}): string {
  const headerLines: string[] = [];
  if (thread.title.trim()) {
    headerLines.push(`Topic: ${thread.title.trim()}`);
  }
  headerLines.push(`URL: ${thread.url}`);
  const partialLine = formatPartialThreadLine(thread);
  if (partialLine) {
    headerLines.push(partialLine);
  }

  const trimmedQuery = options.query?.trim() ?? '';
  let selectedPosts: ThreadPost[];

  if (trimmedQuery) {
    const filtered = filterThreadPosts(thread.posts, trimmedQuery);
    const matchCount = Math.max(0, filtered.length - (thread.posts.length > 0 ? 1 : 0));
    headerLines.push(`Showing: ${matchCount} matching ${matchCount === 1 ? 'post' : 'posts'} for "${trimmedQuery}", best matches first`);
    selectedPosts = filtered;
  } else if (options.page !== undefined) {
    const pageSize = clampFiniteInt(options.pageSize, DEFAULT_THREAD_PAGE_SIZE, 1);
    const totalPages = Math.max(1, Math.ceil(thread.posts.length / pageSize));
    const page = clampFiniteInt(options.page, 1, 1, totalPages);
    if (totalPages > 1) {
      headerLines.push(`Showing: page ${page} of ${totalPages}`);
    }
    const start = (page - 1) * pageSize;
    selectedPosts = thread.posts.slice(start, start + pageSize);
  } else {
    selectedPosts = thread.posts;
  }

  const header = headerLines.join('\n');
  const blocks = selectedPosts.map(post => formatPostBlock(post));
  const full = blocks.length > 0 ? `${header}\n\n${blocks.join(BLOCK_SEPARATOR)}` : header;

  if (typeof options.maxChars === 'number' && Number.isFinite(options.maxChars) && options.maxChars > 0 && full.length > options.maxChars) {
    const marker = '\n[truncated]';
    const budget = Math.max(0, Math.floor(options.maxChars) - marker.length);
    return `${full.slice(0, budget)}${marker}`;
  }

  return full;
}

export interface FormatListOptions {
  limit?: number;
  hitsPerTopic?: number;
  singleTopicHits?: number;
}

export function formatListShape(list: ListShape, options: FormatListOptions = {}): string {
  if (list.items.length === 0) {
    return 'No topics found.';
  }
  const limit = clampFiniteInt(options.limit, 20, 1);
  const hitsPerTopic = clampFiniteInt(options.hitsPerTopic, 3, 1);
  const singleTopicHits = clampFiniteInt(options.singleTopicHits, 30, 1);
  const items = list.items.slice(0, limit);
  const perTopic = items.length === 1 ? singleTopicHits : hitsPerTopic;

  const lines: string[] = [];
  for (const item of items) {
    const facts: string[] = [];
    if (item.postsCount !== undefined) {
      facts.push(`${item.postsCount} posts`);
    }
    if (item.lastActivity) {
      facts.push(`last activity ${item.lastActivity.slice(0, 10)}`);
    }
    const titlePrefix = item.id ? `- id ${item.id}: ${item.title}` : `- ${item.title}`;
    const factsPart = facts.length > 0 ? ` \u2014 ${facts.join(', ')}` : '';
    let entry = `${titlePrefix}${factsPart} \u2014 ${item.url}`;

    if (item.hits && item.hits.length > 0) {
      for (const hit of item.hits.slice(0, perTopic)) {
        const headParts: string[] = [];
        if (hit.number !== undefined) {
          headParts.push(`#${hit.number}`);
        }
        if (hit.author) {
          headParts.push(`@${hit.author}`);
        }
        const head = headParts.join(' ');
        const blurb = (hit.blurb ?? '').trim().slice(0, 160);
        if (head || blurb) {
          entry += `\n  ${head}${head && blurb ? ': ' : ''}${blurb}`;
        }
      }
    } else if (item.excerpt?.trim()) {
      entry += `\n  ${item.excerpt.trim().slice(0, 200)}`;
    }

    lines.push(entry);
  }

  return lines.join('\n');
}
