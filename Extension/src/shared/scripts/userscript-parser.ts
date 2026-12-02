// Lossless .user.js parser & serializer preserving standard Tampermonkey headers,
// @wukong-* metadata headers, unknown headers verbatim, and ==WukongCSS== blocks.
// Layer: shared (pure, zero DOM/chrome side effects).

import type {
  ScriptExecutionEnvironment,
  ScriptHeaderLine,
  ScriptInjectionTime,
  ScriptRequirePin,
  ScriptSource,
  ScriptUnsupportedItem,
  ScriptVersionOrigin,
  UserScriptMetadata,
  UserScriptRecord
} from '../types/scripts';
import type { SiteToolSlot } from '../types/sites';
import { isValidMatchPattern, parseMatchPattern, tryParseMatchPattern } from './match-patterns';

const VALID_SITE_TOOL_SLOTS = new Set<SiteToolSlot>(['read_topic', 'list_latest', 'search_forum']);
const VALID_SCRIPT_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

export type UserScriptParseErrorCode =
  | 'missingHeader'
  | 'malformedUserScript'
  | 'emptyName'
  | 'missingMatchRules'
  | 'invalidMatchRule'
  | 'emptyBody';

export class UserScriptParseError extends Error {
  readonly code: UserScriptParseErrorCode;

  constructor(code: UserScriptParseErrorCode, message: string) {
    super(message);
    this.name = 'UserScriptParseError';
    this.code = code;
  }
}

export interface ParsedUserScript {
  readonly id?: string;
  readonly name: string;
  readonly matchRules: string[];
  readonly includeFallbacks: string[];
  readonly js: string;
  readonly css: string;
  readonly injectionTime: ScriptInjectionTime;
  readonly environment: ScriptExecutionEnvironment;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly source: ScriptSource;
  readonly version: number;
  readonly versionOrigin?: ScriptVersionOrigin;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly metadata: UserScriptMetadata;
}

export interface ParseUserScriptOptions {
  readonly fallbackId?: string;
  readonly fallbackName?: string;
  readonly isSyncedPayload?: boolean;
  readonly isExternal?: boolean;
  readonly strictMatchRules?: boolean;
}

export interface SerializeUserScriptOptions {
  readonly includeWukongHeaders?: boolean;
  readonly includeRequirePins?: boolean;
  readonly versionOrigin?: ScriptVersionOrigin;
}

/** Encodes a header value so newlines, Unicode line separators, and leading/trailing spaces round-trip losslessly. */
export function encodeHeaderValue(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? '';
    const isEdgeSpace = ch === ' ' && (i === 0 || i === value.length - 1);
    if (isEdgeSpace) {
      out += '\\x20';
    } else if (ch === '\\') {
      out += '\\\\';
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (ch === '\u2028') {
      out += '\\u2028';
    } else if (ch === '\u2029') {
      out += '\\u2029';
    } else {
      out += ch;
    }
  }
  return out;
}

/** Decodes escape sequences produced by `encodeHeaderValue`. */
export function decodeHeaderValue(encoded: string): string {
  let out = '';
  let i = 0;
  while (i < encoded.length) {
    const ch = encoded[i] ?? '';
    if (ch !== '\\' || i + 1 >= encoded.length) {
      out += ch;
      i += 1;
      continue;
    }
    const next = encoded[i + 1] ?? '';
    if (next === '\\') {
      out += '\\';
      i += 2;
    } else if (next === 'n') {
      out += '\n';
      i += 2;
    } else if (next === 'r') {
      out += '\r';
      i += 2;
    } else if (next === 't') {
      out += '\t';
      i += 2;
    } else if (next === 'x' && i + 3 < encoded.length) {
      const hex = encoded.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
      } else {
        out += `\\${next}`;
        i += 2;
      }
    } else if (next === 'u' && i + 5 < encoded.length) {
      const hex = encoded.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 6;
      } else {
        out += `\\${next}`;
        i += 2;
      }
    } else {
      out += `\\${next}`;
      i += 2;
    }
  }
  return out;
}

/** Collapses line separators in raw header keys/values to single spaces for safe single-line emission. */
export function singleLineHeaderFragment(text: string): string {
  return text.replace(/\r\n|\r|\n|\u2028|\u2029/g, ' ');
}

function encodeSingleLineJsonString(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function isValidScriptId(id: string): boolean {
  if (!id || id === '.' || id === '..') {
    return false;
  }
  return VALID_SCRIPT_ID_REGEX.test(id);
}

/** Generates a deterministic-style slug + 6-hex suffix matching WukongMind's ID rules. */
export function generateScriptSlug(name: string, existingIds?: ReadonlySet<string>, randomHex?: () => string): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'script';

  const makeHex6 = (): string => {
    if (randomHex) {
      return randomHex().slice(0, 6);
    }
    const bytes = new Uint8Array(3);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < 3; i += 1) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  };

  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = `${base}-${makeHex6()}`;
    if (!existingIds?.has(candidate)) {
      return candidate;
    }
  }

  const fallbackUuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${makeHex6()}`;
  return `${base}-${fallbackUuid}`;
}

/** Canonicalizes an import install URL (lowercased scheme + host, default ports removed, #fragment stripped). */
export function canonicalizeInstallUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  parsed.hash = '';
  const scheme = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const isDefaultPort = (scheme === 'https:' && parsed.port === '443') || (scheme === 'http:' && parsed.port === '80');
  const portSuffix = parsed.port && !isDefaultPort ? `:${parsed.port}` : '';
  return `${scheme}//${host}${portSuffix}${parsed.pathname}${parsed.search}`;
}

/** Normalizes `@run-at` text into WukongMind's two injection timings. */
export function normalizeRunAt(rawRunAt: string | undefined): { injectionTime: ScriptInjectionTime; runAtText?: string } {
  const trimmed = (rawRunAt ?? '').trim();
  if (!trimmed) {
    return { injectionTime: 'document-end' };
  }
  const lowered = trimmed.toLowerCase();
  if (lowered === 'document-start') {
    return {
      injectionTime: 'document-start',
      ...(trimmed !== 'document-start' ? { runAtText: trimmed } : {})
    };
  }
  return {
    injectionTime: 'document-end',
    ...(lowered !== 'document-end' ? { runAtText: trimmed } : {})
  };
}

interface HeaderBlockMatch {
  readonly startMarkerStart: number;
  readonly headerBodyStart: number;
  readonly headerBodyEnd: number;
  readonly endMarkerEnd: number;
}

/** Finds line-anchored `// ==UserScript==` and `// ==/UserScript==` markers so they cannot be spoofed inline. */
function findHeaderBlock(normalizedText: string): HeaderBlockMatch | null {
  const lines = normalizedText.split('\n');
  let offset = 0;
  let startLineIdx = -1;
  let startMarkerStart = -1;
  let headerBodyStart = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const lineStart = offset;
    const lineEnd = offset + line.length;
    const trimmed = line.replace(/^[ \t]+|[ \t]+$/g, '');

    if (startLineIdx === -1) {
      if (trimmed === '// ==UserScript==') {
        startLineIdx = i;
        startMarkerStart = lineStart;
        headerBodyStart = lineEnd + (i < lines.length - 1 ? 1 : 0);
      }
    } else if (trimmed === '// ==/UserScript==') {
      const headerBodyEnd = Math.max(headerBodyStart, lineStart - 1);
      const endMarkerEnd = lineEnd;
      return {
        startMarkerStart,
        headerBodyStart,
        headerBodyEnd,
        endMarkerEnd
      };
    }

    offset = lineEnd + 1;
  }

  return null;
}

/**
 * Strips EVERY `// @wukong-*` directive line inside the `// ==UserScript==` header block.
 * MUST be run on all externally imported `.user.js` sources before parsing so remote scripts
 * cannot spoof `@wukong-id`, `@wukong-source agent`, `@wukong-enabled true`, `@wukong-provides`, etc.
 */
export function stripUntrustedWukongLines(source: string): string {
  const normalized = source.replace(/\r\n/g, '\n');
  const block = findHeaderBlock(normalized);
  if (!block) {
    return normalized;
  }

  const before = normalized.slice(0, block.headerBodyStart);
  const headerBody = normalized.slice(block.headerBodyStart, block.headerBodyEnd);
  const after = normalized.slice(block.headerBodyEnd);

  const filteredLines = headerBody
    .replace(/\r/g, '\n')
    .split('\n')
    .filter(line => {
      const trimmed = line.replace(/^[ \t]+|[ \t]+$/g, '');
      if (!trimmed.startsWith('//')) {
        return true;
      }
      const afterSlashes = trimmed.slice(2).replace(/^[ \t]+/, '');
      if (!afterSlashes.startsWith('@')) {
        return true;
      }
      const sepMatch = /[ \t]/.exec(afterSlashes);
      const key = (sepMatch ? afterSlashes.slice(0, sepMatch.index) : afterSlashes).toLowerCase();
      return !key.startsWith('@wukong-');
    });

  return `${before}${filteredLines.join('\n')}${after}`;
}

function parseBoolHeader(raw: string, key: string): boolean {
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'true' || lowered === '1' || lowered === 'yes') {
    return true;
  }
  if (lowered === 'false' || lowered === '0' || lowered === 'no') {
    return false;
  }
  throw new UserScriptParseError('malformedUserScript', `Invalid boolean value "${raw}" for ${key}.`);
}

function parseVersionOrigin(raw: string, prompt?: string): ScriptVersionOrigin | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed === 'saved-by-agent') {
    return { kind: 'saved-by-agent', ...(prompt ? { userPrompt: prompt } : {}) };
  }
  if (trimmed === 'changed-by-agent') {
    return { kind: 'changed-by-agent', ...(prompt ? { userPrompt: prompt } : {}) };
  }
  if (trimmed === 'edited-by-user') {
    return { kind: 'edited-by-user' };
  }
  if (trimmed === 'imported') {
    return { kind: 'imported' };
  }
  if (trimmed === 'updated') {
    return { kind: 'updated' };
  }
  if (trimmed.startsWith('restored:')) {
    const num = Number.parseInt(trimmed.slice('restored:'.length), 10);
    if (Number.isInteger(num) && num >= 1) {
      return { kind: 'restored', fromVersion: num };
    }
  }
  return undefined;
}

function parseRequirePinLine(raw: string): ScriptRequirePin | null {
  const trimmed = raw.trim();
  const firstSpace = trimmed.indexOf(' ');
  if (firstSpace <= 0) {
    return null;
  }
  const sha256 = trimmed.slice(0, firstSpace).toLowerCase();
  const rest = trimmed.slice(firstSpace + 1).trimStart();
  const secondSpace = rest.indexOf(' ');
  if (secondSpace <= 0) {
    return null;
  }
  const sizeStr = rest.slice(0, secondSpace);
  const encodedUrl = rest.slice(secondSpace + 1).trim();
  const sizeBytes = Number.parseInt(sizeStr, 10);
  if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isFinite(sizeBytes) || sizeBytes < 0 || !encodedUrl) {
    return null;
  }
  return {
    url: decodeHeaderValue(encodedUrl),
    sha256,
    sizeBytes
  };
}

const WUKONG_CSS_START = '// ==WukongCSS==\n';
const WUKONG_CSS_END = '\n// ==/WukongCSS==';

function extractCssAndJs(body: string): { css: string; js: string } {
  if (!body.startsWith(WUKONG_CSS_START)) {
    return { css: '', js: body };
  }
  const endIdx = body.indexOf(WUKONG_CSS_END);
  if (endIdx < 0) {
    throw new UserScriptParseError('malformedUserScript', 'Unterminated // ==WukongCSS== block.');
  }
  const cssBlock = body.slice(WUKONG_CSS_START.length, endIdx);
  const blockLines = cssBlock.split('\n');
  let cssLiteral: string | null = null;
  for (const line of blockLines) {
    if (line.startsWith('  const css = ') && line.endsWith(';')) {
      cssLiteral = line.slice('  const css = '.length, -1);
      break;
    }
  }
  if (cssLiteral === null) {
    throw new UserScriptParseError('malformedUserScript', 'Missing CSS literal inside // ==WukongCSS== block.');
  }
  let parsedCss: unknown;
  try {
    parsedCss = JSON.parse(cssLiteral);
  } catch {
    throw new UserScriptParseError('malformedUserScript', 'Invalid JSON CSS literal inside // ==WukongCSS== block.');
  }
  if (typeof parsedCss !== 'string') {
    throw new UserScriptParseError('malformedUserScript', 'CSS literal inside // ==WukongCSS== block must be a string.');
  }

  let remainder = body.slice(endIdx + WUKONG_CSS_END.length);
  if (remainder.startsWith('\n')) {
    remainder = remainder.slice(1);
  }
  return { css: parsedCss, js: remainder };
}

/** Creates an empty `UserScriptMetadata` object with clean defaults. */
export function createEmptyMetadata(partial: Partial<UserScriptMetadata> = {}): UserScriptMetadata {
  return {
    lines: partial.lines ? [...partial.lines] : [],
    ...(partial.authorVersion !== undefined ? { authorVersion: partial.authorVersion } : {}),
    ...(partial.runAtText !== undefined ? { runAtText: partial.runAtText } : {}),
    ...(partial.installUrl !== undefined ? { installUrl: partial.installUrl } : {}),
    ...(partial.sourceHost !== undefined ? { sourceHost: partial.sourceHost } : {}),
    ...(partial.upstreamHash !== undefined ? { upstreamHash: partial.upstreamHash } : {}),
    locallyChanged: partial.locallyChanged ?? false,
    grants: partial.grants ? [...partial.grants] : [],
    connectHosts: partial.connectHosts ? [...partial.connectHosts] : [],
    requireUrls: partial.requireUrls ? [...partial.requireUrls] : [],
    ...(partial.requirePins !== undefined ? { requirePins: [...partial.requirePins] } : {}),
    excludePatterns: partial.excludePatterns ? [...partial.excludePatterns] : [],
    ...(partial.injectInto !== undefined ? { injectInto: partial.injectInto } : {}),
    provides: partial.provides ? [...partial.provides] : [],
    threadMatches: partial.threadMatches ? [...partial.threadMatches] : [],
    listMatches: partial.listMatches ? [...partial.listMatches] : [],
    testUrls: partial.testUrls ? [...partial.testUrls] : [],
    ...(partial.description !== undefined ? { description: partial.description } : {}),
    ...(partial.author !== undefined ? { author: partial.author } : {}),
    ...(partial.namespace !== undefined ? { namespace: partial.namespace } : {}),
    ...(partial.homepage !== undefined ? { homepage: partial.homepage } : {}),
    ...(partial.downloadUrl !== undefined ? { downloadUrl: partial.downloadUrl } : {}),
    ...(partial.updateUrl !== undefined ? { updateUrl: partial.updateUrl } : {}),
    ...(partial.supportUrl !== undefined ? { supportUrl: partial.supportUrl } : {}),
    ...(partial.icon !== undefined ? { icon: partial.icon } : {})
  };
}

/** Replaces all lines matching a case-insensitive key (e.g. `@grant`, `@connect`) at the first occurrence or end. */
export function replaceMetadataLines(lines: readonly ScriptHeaderLine[], key: string, values: readonly string[]): ScriptHeaderLine[] {
  const targetLower = key.toLowerCase();
  const next: ScriptHeaderLine[] = [];
  let inserted = false;

  const newEntries: ScriptHeaderLine[] = values.map(v => ({ key, value: encodeHeaderValue(v) }));

  for (const line of lines) {
    if (line.key.toLowerCase() === targetLower) {
      if (!inserted) {
        next.push(...newEntries);
        inserted = true;
      }
      continue;
    }
    next.push(line);
  }

  if (!inserted && newEntries.length > 0) {
    next.push(...newEntries);
  }

  return next;
}

/** Parses a complete `.user.js` file (including `@wukong-*` headers and `// ==WukongCSS==`). */
export function parseUserScript(source: string, options: ParseUserScriptOptions = {}): ParsedUserScript {
  const normalized = source.replace(/\r\n/g, '\n');
  const block = findHeaderBlock(normalized);
  if (!block) {
    throw new UserScriptParseError('missingHeader', 'Missing // ==UserScript== ... // ==/UserScript== header block.');
  }

  const headerLinesRaw = normalized.slice(block.headerBodyStart, block.headerBodyEnd).replace(/\r/g, '\n').split('\n');
  let body = normalized.slice(block.endMarkerEnd);
  if (body.startsWith('\n')) {
    body = body.slice(1);
  }

  const keptLines: ScriptHeaderLine[] = [];
  let name: string | undefined;
  const matchRules: string[] = [];
  const includeFallbacks: string[] = [];
  const grants: string[] = [];
  const connectHosts: string[] = [];
  const requireUrls: string[] = [];
  const requirePins: ScriptRequirePin[] = [];
  const excludePatterns: string[] = [];
  const provides: SiteToolSlot[] = [];
  const providesSet = new Set<SiteToolSlot>();
  const threadMatches: string[] = [];
  const listMatches: string[] = [];
  const testUrls: string[] = [];

  let versionText: string | undefined;
  let wukongRevision: number | undefined;
  let wukongId: string | undefined;
  let wukongEnvironment: ScriptExecutionEnvironment | undefined;
  let wukongEnabled = true;
  let wukongDisabledReason: string | undefined;
  let wukongSourceKind: 'agent' | 'imported' | undefined;
  let wukongPrompt: string | undefined;
  let wukongVersionOriginRaw: string | undefined;
  let wukongVersionPrompt: string | undefined;
  let wukongCreatedAt: string | undefined;
  let wukongUpdatedAt: string | undefined;
  let installUrl: string | undefined;
  let sourceHost: string | undefined;
  let upstreamHash: string | undefined;
  let locallyChanged = false;
  let injectInto: 'page' | 'content' | 'auto' | undefined;
  let runAtRaw: string | undefined;

  let description: string | undefined;
  let author: string | undefined;
  let namespace: string | undefined;
  let homepage: string | undefined;
  let downloadUrl: string | undefined;
  let updateUrl: string | undefined;
  let supportUrl: string | undefined;
  let icon: string | undefined;

  for (const rawLine of headerLinesRaw) {
    const trimmed = rawLine.replace(/^[ \t]+|[ \t]+$/g, '');
    if (!trimmed.startsWith('//')) {
      continue;
    }
    const afterSlashes = trimmed.slice(2).replace(/^[ \t]+/, '');
    if (!afterSlashes.startsWith('@')) {
      continue;
    }

    const sepMatch = /[ \t]/.exec(afterSlashes);
    const writtenKey = sepMatch ? afterSlashes.slice(0, sepMatch.index) : afterSlashes;
    const rawValue = sepMatch ? afterSlashes.slice(sepMatch.index + 1).replace(/^[ \t]+|[ \t]+$/g, '') : '';
    const key = writtenKey.toLowerCase();
    const decoded = decodeHeaderValue(rawValue);

    switch (key) {
      case '@name': {
        if (name === undefined && decoded.trim()) {
          name = decoded.trim();
        } else {
          keptLines.push({ key: writtenKey, value: rawValue });
        }
        break;
      }
      case '@match': {
        if (decoded.trim()) {
          matchRules.push(decoded.trim());
        }
        break;
      }
      case '@include': {
        if (decoded.trim()) {
          includeFallbacks.push(decoded.trim());
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@exclude':
      case '@exclude-match': {
        if (decoded.trim()) {
          excludePatterns.push(decoded.trim());
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@run-at': {
        if (runAtRaw === undefined && decoded.trim()) {
          runAtRaw = decoded.trim();
        }
        break;
      }
      case '@grant': {
        if (decoded.trim() && decoded.trim().toLowerCase() !== 'none') {
          grants.push(decoded.trim());
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@connect': {
        if (decoded.trim()) {
          connectHosts.push(decoded.trim());
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@require': {
        if (decoded.trim()) {
          requireUrls.push(decoded.trim());
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@inject-into': {
        if (injectInto === undefined && decoded.trim()) {
          const val = decoded.trim().toLowerCase();
          if (val === 'page' || val === 'content' || val === 'auto') {
            injectInto = val;
          }
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@version': {
        if (versionText === undefined && decoded.trim()) {
          versionText = decoded.trim();
        }
        break;
      }
      case '@namespace': {
        if (namespace === undefined && decoded.trim()) {
          namespace = decoded.trim();
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@description': {
        if (description === undefined && decoded.trim()) {
          description = decoded.trim();
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@author': {
        if (author === undefined && decoded.trim()) {
          author = decoded.trim();
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@homepage':
      case '@homepageurl': {
        if (homepage === undefined && decoded.trim()) {
          homepage = decoded.trim();
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@downloadurl': {
        if (downloadUrl === undefined && decoded.trim()) {
          downloadUrl = decoded.trim();
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@updateurl': {
        if (updateUrl === undefined && decoded.trim()) {
          updateUrl = decoded.trim();
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@supporturl': {
        if (supportUrl === undefined && decoded.trim()) {
          supportUrl = decoded.trim();
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@icon': {
        if (icon === undefined && decoded.trim()) {
          icon = decoded.trim();
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@wukong-revision': {
        const rev = Number.parseInt(decoded.trim(), 10);
        if (!Number.isInteger(rev) || rev < 1) {
          throw new UserScriptParseError('malformedUserScript', `Invalid @wukong-revision "${decoded}".`);
        }
        wukongRevision = rev;
        break;
      }
      case '@wukong-id': {
        const candidateId = decoded.trim();
        if (!isValidScriptId(candidateId)) {
          throw new UserScriptParseError('malformedUserScript', `Invalid @wukong-id "${candidateId}".`);
        }
        wukongId = candidateId;
        break;
      }
      case '@wukong-environment': {
        const env = decoded.trim().toLowerCase();
        if (env !== 'isolated' && env !== 'page') {
          throw new UserScriptParseError('malformedUserScript', `Invalid @wukong-environment "${decoded}".`);
        }
        wukongEnvironment = env;
        break;
      }
      case '@wukong-enabled': {
        wukongEnabled = parseBoolHeader(decoded, '@wukong-enabled');
        break;
      }
      case '@wukong-disabled-reason': {
        if (decoded.trim()) {
          wukongDisabledReason = decoded.trim();
        }
        break;
      }
      case '@wukong-source': {
        wukongSourceKind = decoded.trim().toLowerCase() === 'agent' ? 'agent' : 'imported';
        break;
      }
      case '@wukong-prompt': {
        if (decoded) {
          wukongPrompt = decoded;
        }
        break;
      }
      case '@wukong-version-origin': {
        if (decoded.trim()) {
          wukongVersionOriginRaw = decoded.trim();
        }
        break;
      }
      case '@wukong-version-prompt': {
        if (decoded) {
          wukongVersionPrompt = decoded;
        }
        break;
      }
      case '@wukong-created-at': {
        if (decoded.trim()) {
          wukongCreatedAt = decoded.trim();
        }
        break;
      }
      case '@wukong-updated-at': {
        if (decoded.trim()) {
          wukongUpdatedAt = decoded.trim();
        }
        break;
      }
      case '@wukong-install-url': {
        if (decoded.trim()) {
          installUrl = decoded.trim();
        }
        break;
      }
      case '@wukong-source-host': {
        if (decoded.trim()) {
          sourceHost = decoded.trim().toLowerCase();
        }
        break;
      }
      case '@wukong-upstream-hash': {
        if (decoded.trim()) {
          upstreamHash = decoded.trim().toLowerCase();
        }
        break;
      }
      case '@wukong-locally-changed': {
        locallyChanged = parseBoolHeader(decoded, '@wukong-locally-changed');
        break;
      }
      case '@wukong-require-pin': {
        const pin = parseRequirePinLine(rawValue);
        if (pin) {
          requirePins.push(pin);
        }
        break;
      }
      case '@wukong-provides': {
        const tokens = decoded
          .split(/[\s,]+/)
          .map(t => t.trim())
          .filter(Boolean);
        for (const token of tokens) {
          if (VALID_SITE_TOOL_SLOTS.has(token as SiteToolSlot) && !providesSet.has(token as SiteToolSlot)) {
            providesSet.add(token as SiteToolSlot);
            provides.push(token as SiteToolSlot);
          }
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@wukong-thread-match': {
        if (decoded.trim()) {
          threadMatches.push(decoded.trim());
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@wukong-list-match': {
        if (decoded.trim()) {
          listMatches.push(decoded.trim());
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      case '@wukong-test-url': {
        if (decoded.trim()) {
          testUrls.push(decoded.trim());
        }
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
      default: {
        // Preserve ALL unknown headers (including @noframes, @resource, @antifeature, localized @name:zh-CN, etc.) verbatim in order.
        keptLines.push({ key: writtenKey, value: rawValue });
        break;
      }
    }
  }

  const resolvedName = name ?? options.fallbackName ?? options.fallbackId ?? 'Imported Script';
  if (!resolvedName.trim()) {
    throw new UserScriptParseError('emptyName', 'Userscript @name cannot be empty.');
  }

  // Fallback to valid @include patterns only when @match is absent
  let effectiveMatchRules = [...matchRules];
  if (effectiveMatchRules.length === 0 && includeFallbacks.length > 0) {
    effectiveMatchRules = includeFallbacks.filter(rule => isValidMatchPattern(rule));
  }

  if (options.strictMatchRules !== false) {
    if (effectiveMatchRules.length === 0) {
      throw new UserScriptParseError('missingMatchRules', 'Userscript must declare at least one valid @match rule.');
    }
    for (const rule of effectiveMatchRules) {
      try {
        parseMatchPattern(rule);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new UserScriptParseError('invalidMatchRule', msg);
      }
    }
  }

  const { css, js } = extractCssAndJs(body);
  if (!css.trim() && !js.trim()) {
    throw new UserScriptParseError('emptyBody', 'Userscript must contain non-empty JavaScript or CSS.');
  }

  // Disambiguate @version vs @wukong-revision
  let resolvedRevision = 1;
  if (wukongRevision !== undefined && wukongRevision >= 1) {
    resolvedRevision = wukongRevision;
  } else if (versionText) {
    if (/^[1-9]\d*$/.test(versionText)) {
      resolvedRevision = Number.parseInt(versionText, 10);
    } else {
      const majorMatch = /^([1-9]\d*)\./.exec(versionText);
      if (majorMatch?.[1]) {
        resolvedRevision = Number.parseInt(majorMatch[1], 10);
      }
    }
  }

  let authorVersion: string | undefined;
  if (versionText) {
    const isLegacyRevisionOnly = !options.isSyncedPayload && !options.isExternal && versionText === String(resolvedRevision) && !installUrl;
    if (!isLegacyRevisionOnly) {
      authorVersion = versionText;
    }
  }

  const { injectionTime, runAtText } = normalizeRunAt(runAtRaw);
  const environment: ScriptExecutionEnvironment = wukongEnvironment ?? (injectInto === 'page' ? 'page' : 'isolated');
  const sourceValue: ScriptSource =
    wukongSourceKind === 'agent'
      ? { kind: 'agent', ...(wukongPrompt ? { userPrompt: wukongPrompt } : {}) }
      : { kind: 'imported', ...(installUrl ? { installUrl } : {}) };

  const versionOrigin = wukongVersionOriginRaw ? parseVersionOrigin(wukongVersionOriginRaw, wukongVersionPrompt) : undefined;

  const metadata = createEmptyMetadata({
    lines: keptLines,
    authorVersion,
    runAtText,
    installUrl,
    sourceHost,
    upstreamHash,
    locallyChanged,
    grants,
    connectHosts,
    requireUrls,
    ...(requirePins.length > 0 ? { requirePins } : {}),
    excludePatterns,
    injectInto,
    provides,
    threadMatches,
    listMatches,
    testUrls,
    description,
    author,
    namespace,
    homepage,
    downloadUrl,
    updateUrl,
    supportUrl,
    icon
  });

  return {
    ...(wukongId ? { id: wukongId } : {}),
    name: resolvedName,
    matchRules: effectiveMatchRules,
    includeFallbacks,
    js,
    css,
    injectionTime,
    environment,
    enabled: wukongEnabled,
    ...(wukongEnabled ? {} : wukongDisabledReason ? { disabledReason: wukongDisabledReason } : {}),
    source: sourceValue,
    version: resolvedRevision,
    ...(versionOrigin ? { versionOrigin } : {}),
    ...(wukongCreatedAt ? { createdAt: wukongCreatedAt } : {}),
    ...(wukongUpdatedAt ? { updatedAt: wukongUpdatedAt } : {}),
    metadata
  };
}

/** Parses an untrusted external `.user.js` file after stripping all `@wukong-*` directives. */
export function parseExternalUserScript(source: string, options: ParseUserScriptOptions = {}): ParsedUserScript {
  const sanitized = stripUntrustedWukongLines(source);
  const parsed = parseUserScript(sanitized, { ...options, isExternal: true });
  return {
    ...parsed,
    id: undefined,
    enabled: false,
    disabledReason: undefined,
    source: { kind: 'imported' },
    version: 1,
    metadata: {
      ...parsed.metadata,
      locallyChanged: false
    }
  };
}

function serializeVersionOrigin(origin: ScriptVersionOrigin): { originValue: string; prompt?: string } {
  switch (origin.kind) {
    case 'saved-by-agent':
      return { originValue: 'saved-by-agent', ...(origin.userPrompt ? { prompt: origin.userPrompt } : {}) };
    case 'changed-by-agent':
      return { originValue: 'changed-by-agent', ...(origin.userPrompt ? { prompt: origin.userPrompt } : {}) };
    case 'edited-by-user':
      return { originValue: 'edited-by-user' };
    case 'restored':
      return { originValue: `restored:${origin.fromVersion}` };
    case 'imported':
      return { originValue: 'imported' };
    case 'updated':
      return { originValue: 'updated' };
  }
}

/** Serializes a `UserScriptRecord` losslessly back to `.user.js` format (with `// ==WukongCSS==` when CSS is present). */
export function serializeUserScript(
  record: Pick<
    UserScriptRecord,
    | 'id'
    | 'name'
    | 'matchRules'
    | 'js'
    | 'css'
    | 'injectionTime'
    | 'environment'
    | 'enabled'
    | 'disabledReason'
    | 'source'
    | 'version'
    | 'createdAt'
    | 'updatedAt'
    | 'metadata'
  >,
  options: SerializeUserScriptOptions = {}
): string {
  const includeWukong = options.includeWukongHeaders !== false;
  const headerLines: string[] = ['// ==UserScript=='];

  headerLines.push(`// @name ${encodeHeaderValue(record.name)}`);
  for (const rule of record.matchRules) {
    headerLines.push(`// @match ${encodeHeaderValue(rule)}`);
  }

  const runAtMapped = record.metadata.runAtText ? normalizeRunAt(record.metadata.runAtText).injectionTime : undefined;
  const runAtValue =
    record.metadata.runAtText && runAtMapped === record.injectionTime ? encodeHeaderValue(record.metadata.runAtText) : record.injectionTime;
  headerLines.push(`// @run-at ${runAtValue}`);

  const versionHeader = record.metadata.authorVersion ?? String(record.version);
  headerLines.push(`// @version ${encodeHeaderValue(versionHeader)}`);

  // Emit all preserved metadata lines verbatim in original order (grants, connects, requires, excludes, unknown headers, etc.).
  for (const line of record.metadata.lines) {
    const safeKey = singleLineHeaderFragment(line.key).trim();
    if (!safeKey.startsWith('@') || /\s/.test(safeKey)) {
      continue;
    }
    const safeVal = singleLineHeaderFragment(line.value);
    headerLines.push(safeVal.length > 0 ? `// ${safeKey} ${safeVal}` : `// ${safeKey}`);
  }

  if (includeWukong) {
    headerLines.push(`// @wukong-revision ${Math.max(1, Math.trunc(record.version))}`);
    if (record.id && isValidScriptId(record.id)) {
      headerLines.push(`// @wukong-id ${record.id}`);
    }
    headerLines.push(`// @wukong-environment ${record.environment}`);
    headerLines.push(`// @wukong-enabled ${record.enabled ? 'true' : 'false'}`);
    if (!record.enabled && record.disabledReason) {
      headerLines.push(`// @wukong-disabled-reason ${encodeHeaderValue(record.disabledReason)}`);
    }
    headerLines.push(`// @wukong-source ${record.source.kind}`);
    if (record.source.kind === 'agent' && record.source.userPrompt) {
      headerLines.push(`// @wukong-prompt ${encodeHeaderValue(record.source.userPrompt)}`);
    }
    if (options.versionOrigin) {
      const ser = serializeVersionOrigin(options.versionOrigin);
      headerLines.push(`// @wukong-version-origin ${encodeHeaderValue(ser.originValue)}`);
      if (ser.prompt) {
        headerLines.push(`// @wukong-version-prompt ${encodeHeaderValue(ser.prompt)}`);
      }
    }
    if (record.createdAt) {
      headerLines.push(`// @wukong-created-at ${encodeHeaderValue(record.createdAt)}`);
    }
    if (record.updatedAt) {
      headerLines.push(`// @wukong-updated-at ${encodeHeaderValue(record.updatedAt)}`);
    }
    if (record.metadata.installUrl) {
      headerLines.push(`// @wukong-install-url ${encodeHeaderValue(record.metadata.installUrl)}`);
    }
    if (record.metadata.sourceHost) {
      headerLines.push(`// @wukong-source-host ${encodeHeaderValue(record.metadata.sourceHost.toLowerCase())}`);
    }
    if (record.metadata.upstreamHash) {
      headerLines.push(`// @wukong-upstream-hash ${encodeHeaderValue(record.metadata.upstreamHash.toLowerCase())}`);
    }
    if (record.metadata.locallyChanged) {
      headerLines.push('// @wukong-locally-changed true');
    }
    if (options.includeRequirePins && record.metadata.requirePins) {
      for (const pin of record.metadata.requirePins) {
        const safeHash = encodeHeaderValue(pin.sha256).replace(/ /g, '\\x20');
        const safeSize = Number.isFinite(pin.sizeBytes) ? Math.max(0, Math.trunc(pin.sizeBytes)) : 0;
        headerLines.push(`// @wukong-require-pin ${safeHash} ${safeSize} ${encodeHeaderValue(pin.url)}`);
      }
    }
  }

  headerLines.push('// ==/UserScript==');

  const bodyParts: string[] = [];
  if (record.css.length > 0) {
    bodyParts.push(
      [
        '// ==WukongCSS==',
        '(() => {',
        `  const css = ${encodeSingleLineJsonString(record.css)};`,
        '  if (typeof CSSStyleSheet !== "undefined" && document.adoptedStyleSheets) {',
        '    const sheet = new CSSStyleSheet();',
        '    sheet.replaceSync(css);',
        '    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];',
        '  } else {',
        '    const style = document.createElement("style");',
        '    style.textContent = css;',
        '    (document.head || document.documentElement).appendChild(style);',
        '  }',
        '})();',
        '// ==/WukongCSS=='
      ].join('\n')
    );
  }
  if (record.js.length > 0) {
    bodyParts.push(record.js);
  }

  return `${headerLines.join('\n')}\n${bodyParts.join('\n')}`;
}

/** Collects unsupported grants, invalid @include / @exclude patterns, and normalized @run-at notes for import review. */
export function collectUnsupportedItems(parsed: ParsedUserScript, supportedGrants: ReadonlySet<string>): ScriptUnsupportedItem[] {
  const items: ScriptUnsupportedItem[] = [];

  for (const grant of parsed.metadata.grants) {
    if (!supportedGrants.has(grant)) {
      items.push({
        kind: 'grant',
        value: grant,
        message: `${grant} is not supported in WukongMind.`
      });
    }
  }

  for (const inc of parsed.includeFallbacks) {
    if (!tryParseMatchPattern(inc)) {
      items.push({
        kind: 'include',
        value: inc,
        message: `@include pattern "${inc}" is not a supported match pattern.`
      });
    }
  }

  for (const ex of parsed.metadata.excludePatterns) {
    if (!tryParseMatchPattern(ex)) {
      items.push({
        kind: 'exclude',
        value: ex,
        message: `@exclude pattern "${ex}" is not a supported match pattern.`
      });
    }
  }

  if (parsed.metadata.runAtText) {
    items.push({
      kind: 'run_at',
      value: parsed.metadata.runAtText,
      message: `Runs at ${parsed.injectionTime === 'document-start' ? 'document start' : 'document end'}.`
    });
  }

  return items;
}

/**
 * Compares two userscript `@version` strings (e.g. `1.2.0`, `v1.2.1-beta.2`, `2026_04_01`).
 * Returns negative if `a < b`, 0 if equal, positive if `a > b`.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (raw: string): { core: string[]; pre: string[] | null } => {
    const cleaned = raw.trim().replace(/^[vV]/, '').replace(/\+.*$/, '');
    const dashIdx = cleaned.indexOf('-');
    const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
    const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : null;
    const core = coreStr.split(/[._]/).filter(Boolean);
    const pre = preStr ? preStr.split(/[.-]/).filter(Boolean) : null;
    return { core, pre };
  };

  const pa = parse(a);
  const pb = parse(b);
  const maxCore = Math.max(pa.core.length, pb.core.length);

  for (let i = 0; i < maxCore; i += 1) {
    const segA = pa.core[i] ?? '0';
    const segB = pb.core[i] ?? '0';
    const isNumA = /^\d+$/.test(segA);
    const isNumB = /^\d+$/.test(segB);
    if (isNumA && isNumB) {
      const biA = BigInt(segA);
      const biB = BigInt(segB);
      if (biA !== biB) {
        return biA < biB ? -1 : 1;
      }
    } else if (segA !== segB) {
      return segA < segB ? -1 : 1;
    }
  }

  // Release > prerelease (1.0.0 > 1.0.0-beta.1)
  if (!pa.pre && !pb.pre) {
    return 0;
  }
  if (!pa.pre && pb.pre) {
    return 1;
  }
  if (pa.pre && !pb.pre) {
    return -1;
  }

  const preA = pa.pre ?? [];
  const preB = pb.pre ?? [];
  const maxPre = Math.max(preA.length, preB.length);
  for (let i = 0; i < maxPre; i += 1) {
    const segA = preA[i];
    const segB = preB[i];
    if (segA === undefined) {
      return -1;
    }
    if (segB === undefined) {
      return 1;
    }
    const isNumA = /^\d+$/.test(segA);
    const isNumB = /^\d+$/.test(segB);
    if (isNumA && isNumB) {
      const biA = BigInt(segA);
      const biB = BigInt(segB);
      if (biA !== biB) {
        return biA < biB ? -1 : 1;
      }
    } else if (segA !== segB) {
      return segA < segB ? -1 : 1;
    }
  }
  return 0;
}
