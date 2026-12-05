// Replayable Developer Mode Task JSON export (`wukongmind-task` v1) with canonical sorted keys,
// 25 MB middle-turn raw-request pruning, deep secret/cookie/query scrubbing, and fail-closed verification.
// Layer: services (imports ONLY from services/ and shared/; zero DOM globals, zero background/ imports).

import { expandKnownSecretsForUrl, redactWireBody, redactWireHeaders, redactWireUrl, scrubThinkingFromWireBody } from '@/services/ai/wire';
import { redactAuditText, redactUrlQuerySecrets } from '@/shared/safety/audit';
import { FORBIDDEN_PROTO_KEYS, findPrototypePollutionKey } from '@/shared/tools/schema-validator';
import { sortJsonValue } from '@/shared/tools/tool-definitions';
import type { KnownCookie } from '@/shared/tools/untrusted-content';
import {
  containsKnownCookie,
  createToolNote,
  formatToolResultWithNotes,
  REDACTED_COOKIE_MARKER,
  redactCookieValues,
  redactSecrets
} from '@/shared/tools/untrusted-content';
import type {
  AgentImage,
  AIContentPart,
  AIMessage,
  AIWireExchange,
  ForumShape,
  ProviderId,
  ToolCall,
  ToolDefinition
} from '@/shared/types';

export const TASK_EXPORT_FORMAT = 'wukongmind-task' as const;
export const TASK_EXPORT_VERSION = 1 as const;
export const TASK_EXPORT_MAX_BYTES = 25 * 1024 * 1024;

export type TaskExportErrorCode = 'NOT_FOUND' | 'INVALID_FORMAT' | 'COOKIES_REMAIN' | 'KEY_REMAINS';

export class TaskExportError extends Error {
  readonly code: TaskExportErrorCode;

  constructor(code: TaskExportErrorCode, message: string) {
    super(message);
    this.name = 'TaskExportError';
    this.code = code;
  }
}

export interface TaskExportAppInfo {
  version: string;
  build?: string;
  platform: 'chrome-extension';
}

export interface TaskExportRawRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body: string;
  truncated?: boolean;
}

export interface TaskExportRawResponse {
  status?: number;
  headers?: Record<string, string>;
  body: string;
  truncated?: boolean;
}

export interface TaskExportToolResult {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArgumentsJson?: string;
  output: string;
  isError: boolean;
  durationMs?: number;
  wasTruncated: boolean;
  totalCharacterCount: number;
  savedPath?: string;
  resultSummary: string;
  images: AgentImage[];
  shape?: ForumShape;
  notes?: string[];
}

export interface TaskExportTurnResponse {
  text: string;
  toolCalls: ToolCall[];
  stopReason?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

export interface TaskExportTurn {
  turn: number;
  system_hash: string;
  tool_set_hash: string;
  history_count: number;
  page_url?: string;
  model?: string;
  raw_request?: TaskExportRawRequest;
  raw_response?: TaskExportRawResponse;
  response?: TaskExportTurnResponse;
  tool_results: TaskExportToolResult[];
}

export interface TaskExportSummary {
  taskId: string;
  prompt: string;
  providerId?: ProviderId;
  modelId?: string;
  startedAt: string;
  turnCount: number;
  stepCount: number;
}

export interface TaskExportStepSummary {
  turn: number;
  callId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  summary: string;
  isError: boolean;
  durationMs?: number;
}

export interface TaskExportWireExchangeSummary {
  turn: number;
  method: string;
  url: string;
  status?: number;
}

export interface TaskExportDocument {
  format: typeof TASK_EXPORT_FORMAT;
  version: typeof TASK_EXPORT_VERSION;
  app: TaskExportAppInfo;
  exported_at: string;
  task_id: string;
  prompt: string;
  provider?: ProviderId;
  model?: string;
  step_limit?: number;
  truncation_limit?: number;
  start_page_url?: string;
  systems: Record<string, string>;
  tool_sets: Record<string, ToolDefinition[]>;
  history: AIMessage[];
  turns: TaskExportTurn[];
  omitted_raw_requests: number[];
  summary: TaskExportSummary;
  steps: TaskExportStepSummary[];
  wireExchanges: TaskExportWireExchangeSummary[];
}

export interface TaskExportTraceInput {
  taskId: string;
  prompt: string;
  provider?: ProviderId;
  model?: string;
  stepLimit?: number;
  truncationLimit?: number;
  startPageUrl?: string;
  startedAt: string;
  cookiesScrubbed: boolean;
  touchedHosts?: readonly string[];
  systems: Readonly<Record<string, string>>;
  toolSets: Readonly<Record<string, readonly ToolDefinition[]>>;
  startHistory: readonly AIMessage[];
  turns: readonly TaskExportTurn[];
}

export interface BuildTaskExportOptions {
  secrets?: readonly string[];
  /** Pass `null` when cookies could not be read -> fail-closed COOKIES_REMAIN refusal. */
  cookies?: readonly KnownCookie[] | null;
  app: TaskExportAppInfo;
  now?: () => Date;
  maxBytes?: number;
}

export interface TaskExportArtifact {
  readonly filename: string;
  readonly json: string;
  readonly byteLength: number;
  readonly document: TaskExportDocument;
  readonly startHost: string | null;
}

export { containsKnownCookie };

const COOKIE_OBJECT_KEY_NAMES = new Set(['cookie', 'set-cookie']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function measureUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function parseHost(rawUrl?: string): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function expandExportSecrets(secrets: readonly string[]): string[] {
  const base = expandKnownSecretsForUrl(secrets);
  if (base.length === 0) {
    return [];
  }
  const expanded = new Set<string>();
  for (const secret of base) {
    if (!secret) {
      continue;
    }
    expanded.add(secret);
    const jsonSingle = JSON.stringify(secret).slice(1, -1);
    if (jsonSingle) {
      expanded.add(jsonSingle);
      if (jsonSingle !== secret) {
        const jsonDouble = JSON.stringify(jsonSingle).slice(1, -1);
        if (jsonDouble) {
          expanded.add(jsonDouble);
        }
      }
    }
  }
  return [...expanded].sort((a, b) => b.length - a.length);
}

const MAX_DEEP_SCRUB_TRAVERSAL_DEPTH = 32;
const MAX_DEEP_SCRUB_JSON_PARSE_DEPTH = 4;

function scrubStringValue(
  value: string,
  expandedSecrets: readonly string[],
  cookies: readonly KnownCookie[],
  depth: number,
  jsonParseDepth: number
): string {
  if (!value) {
    return value;
  }

  // If the string itself encodes JSON (e.g., raw wire body or serialized tool arguments),
  // recursively scrub its parsed JSON structure so nested cookie keys / {name, value} objects are scrubbed too.
  const trimmed = value.trim();
  if (
    depth < MAX_DEEP_SCRUB_TRAVERSAL_DEPTH
    && jsonParseDepth < MAX_DEEP_SCRUB_JSON_PARSE_DEPTH
    && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const scrubbedParsed = deepScrubValue(parsed, expandedSecrets, cookies, depth + 1, jsonParseDepth + 1);
      const reserialized = JSON.stringify(scrubbedParsed);
      return scrubPlainString(reserialized, expandedSecrets, cookies);
    } catch {
      // Not valid JSON; fall through to plain string scrubbing.
    }
  }

  return scrubPlainString(value, expandedSecrets, cookies);
}

function scrubPlainString(value: string, expandedSecrets: readonly string[], cookies: readonly KnownCookie[]): string {
  let output = redactAuditText(value, { secrets: expandedSecrets, cookies });
  const wireRes = redactWireBody(output, {
    knownSecrets: expandedSecrets,
    maxChars: Number.MAX_SAFE_INTEGER
  });
  output = wireRes.body;
  output = redactSecrets(output, expandedSecrets, { scrubPatterns: true });
  if (cookies.length > 0) {
    output = redactCookieValues(output, cookies, false);
  }
  return output;
}

function looksLikeCookieEntryObject(record: Record<string, unknown>): boolean {
  if (typeof record.name !== 'string' || typeof record.value !== 'string') {
    return false;
  }
  const cookieHints = ['domain', 'path', 'httpOnly', 'httponly', 'secure', 'sameSite', 'samesite', 'expirationDate', 'expires', 'session'];
  return cookieHints.some(hint => Object.hasOwn(record, hint));
}

function deepScrubValue(
  value: unknown,
  expandedSecrets: readonly string[],
  cookies: readonly KnownCookie[],
  depth = 0,
  jsonParseDepth = 0
): unknown {
  if (typeof value === 'string') {
    return scrubStringValue(value, expandedSecrets, cookies, depth, jsonParseDepth);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_DEEP_SCRUB_TRAVERSAL_DEPTH) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => deepScrubValue(item, expandedSecrets, cookies, depth + 1, jsonParseDepth));
  }
  if (!isPlainObject(value)) {
    return value;
  }

  const isCookieEntry = looksLikeCookieEntryObject(value);
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (COOKIE_OBJECT_KEY_NAMES.has(lowerKey)) {
      continue;
    }
    const rawChild = value[key];
    if (rawChild === undefined) {
      continue;
    }
    if (isCookieEntry && key === 'value') {
      Object.defineProperty(clean, key, {
        value: REDACTED_COOKIE_MARKER,
        enumerable: true,
        writable: true,
        configurable: true
      });
      continue;
    }
    const scrubbedChild =
      (lowerKey === 'url' || lowerKey === 'page_url' || lowerKey === 'start_page_url') && typeof rawChild === 'string'
        ? scrubPlainString(redactWireUrl(redactUrlQuerySecrets(rawChild, expandedSecrets), expandedSecrets), expandedSecrets, cookies)
        : lowerKey === 'headers' && isPlainObject(rawChild)
          ? scrubHeadersObject(rawChild, expandedSecrets, cookies)
          : deepScrubValue(rawChild, expandedSecrets, cookies, depth + 1, jsonParseDepth);

    Object.defineProperty(clean, key, {
      value: scrubbedChild,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return clean;
}

function scrubHeadersObject(
  headers: Record<string, unknown>,
  expandedSecrets: readonly string[],
  cookies: readonly KnownCookie[]
): Record<string, string> {
  const stringMap: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      continue;
    }
    const lower = key.toLowerCase();
    if (COOKIE_OBJECT_KEY_NAMES.has(lower)) {
      continue;
    }
    if (typeof val === 'string') {
      stringMap[key] = val;
    } else if (val !== undefined && val !== null) {
      stringMap[key] = String(val);
    }
  }
  const redacted = redactWireHeaders(stringMap, expandedSecrets);
  const output: Record<string, string> = {};
  for (const [key, val] of Object.entries(redacted)) {
    if (COOKIE_OBJECT_KEY_NAMES.has(key.toLowerCase())) {
      continue;
    }
    output[key] = scrubPlainString(val, expandedSecrets, cookies);
  }
  return output;
}

function reconstructReplayHistory(
  startHistory: readonly AIMessage[],
  turns: readonly TaskExportTurn[],
  expandedSecrets: readonly string[],
  cookies: readonly KnownCookie[]
): AIMessage[] {
  const history: AIMessage[] = startHistory.map(msg => deepScrubValue(msg, expandedSecrets, cookies) as AIMessage);

  for (const turn of turns) {
    if (turn.response) {
      const parts: AIContentPart[] = [];
      if (turn.response.text) {
        parts.push({ type: 'text', text: turn.response.text });
      }
      for (const call of turn.response.toolCalls) {
        parts.push({
          type: 'tool_call',
          id: call.id,
          name: call.name,
          arguments: call.arguments,
          ...(call.rawArgumentsJson !== undefined ? { rawArgumentsJson: call.rawArgumentsJson } : {}),
          ...(call.thoughtSignature !== undefined ? { thoughtSignature: call.thoughtSignature } : {})
        });
      }
      if (parts.length > 0) {
        history.push({
          role: 'assistant',
          content: parts.length === 1 && parts[0]?.type === 'text' ? parts[0].text : parts
        });
      }
    }

    if (turn.tool_results.length > 0) {
      const resultParts: AIContentPart[] = turn.tool_results.map(r => {
        const notes = (r.notes ?? []).map(text => createToolNote(text));
        const wrappedContent = formatToolResultWithNotes(r.name, r.output, notes, {
          secrets: expandedSecrets,
          cookies,
          shareCookieValues: false,
          scrubPatterns: true
        });
        return {
          type: 'tool_result',
          toolCallId: r.callId,
          toolName: r.name,
          content: wrappedContent,
          isError: r.isError,
          ...(r.images.length > 0 ? { images: r.images } : {})
        };
      });
      history.push({ role: 'tool', content: resultParts });
    }
  }

  return history;
}

/** Formats deterministic task export filename: `wukong-task-YYYY-MM-DD-<slug>.json`. */
export function formatTaskExportFilename(prompt: string, date: Date): string {
  const day = date.toISOString().slice(0, 10);
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w.length > 0)
    .slice(0, 6);

  let slug = words.join('-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (slug.length > 40) {
    slug = slug.slice(0, 40).replace(/-+$/, '');
  }
  if (!slug) {
    slug = 'task';
  }
  return `wukong-task-${day}-${slug}.json`;
}

/** Converts an `AIWireExchange` into redacted export `{ raw_request, raw_response }` blocks. */
export function wireExchangeToExportRaw(
  exchange: AIWireExchange,
  knownSecrets: readonly string[] = []
): { raw_request: TaskExportRawRequest; raw_response: TaskExportRawResponse } {
  const expandedSecrets = expandExportSecrets(knownSecrets);
  const reqBody = redactWireBody(scrubThinkingFromWireBody(exchange.requestBody), { knownSecrets: expandedSecrets });
  const resBody = redactWireBody(scrubThinkingFromWireBody(exchange.responseBody), { knownSecrets: expandedSecrets });

  const raw_request: TaskExportRawRequest = {
    url: redactWireUrl(exchange.url, expandedSecrets),
    method: exchange.method.toUpperCase(),
    ...(exchange.requestHeaders ? { headers: scrubHeadersObject(exchange.requestHeaders, expandedSecrets, []) } : {}),
    body: reqBody.body,
    ...(exchange.requestBodyTruncated || reqBody.truncated ? { truncated: true } : {})
  };

  const raw_response: TaskExportRawResponse = {
    ...(exchange.status !== undefined ? { status: exchange.status } : {}),
    ...(exchange.responseHeaders ? { headers: scrubHeadersObject(exchange.responseHeaders, expandedSecrets, []) } : {}),
    body: resBody.body,
    ...(exchange.responseBodyTruncated || resBody.truncated ? { truncated: true } : {})
  };

  return { raw_request, raw_response };
}

/** Fail-closed post-scrub verification asserting zero supplied secrets or cookies survive in serialized JSON. */
export function verifyExportRedacted(serializedJson: string, secrets: readonly string[] = [], cookies: readonly KnownCookie[] = []): void {
  const expandedSecrets = expandExportSecrets(secrets);
  for (const secret of expandedSecrets) {
    const trimmed = secret.trim();
    if (!trimmed) {
      continue;
    }
    const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
    if (serializedJson.includes(trimmed) || (jsonEscaped !== trimmed && serializedJson.includes(jsonEscaped))) {
      throw new TaskExportError('KEY_REMAINS', 'Refused to export task: a configured secret remained in the serialized output.');
    }
  }

  if (cookies.length > 0 && containsKnownCookie(serializedJson, cookies)) {
    throw new TaskExportError('COOKIES_REMAIN', 'Refused to export task: a browser cookie value remained in the serialized output.');
  }
}

/** Builds a replayable, deterministically key-sorted, fail-closed redacted TaskExportDocument + JSON string. */
export function buildTaskExport(trace: TaskExportTraceInput, options: BuildTaskExportOptions): TaskExportArtifact {
  // Fail-closed: refuse unscrubbed task traces or failed cookie lookups.
  if (trace.cookiesScrubbed !== true || options.cookies === null) {
    throw new TaskExportError('COOKIES_REMAIN', 'Refused to export task because browser cookies could not be verified as scrubbed.');
  }

  const nowDate = options.now ? options.now() : new Date();
  const maxBytes = options.maxBytes ?? TASK_EXPORT_MAX_BYTES;
  const rawSecrets = (options.secrets ?? []).map(s => s.trim()).filter(s => s.length > 0);
  const expandedSecrets = expandExportSecrets(rawSecrets);
  const cookies = options.cookies ?? [];

  const scrubbedPrompt = scrubPlainString(trace.prompt, expandedSecrets, cookies);
  const scrubbedStartPageUrl = trace.startPageUrl
    ? scrubPlainString(redactWireUrl(redactUrlQuerySecrets(trace.startPageUrl, expandedSecrets), expandedSecrets), expandedSecrets, cookies)
    : undefined;

  const scrubbedSystems: Record<string, string> = {};
  for (const [hash, sysPrompt] of Object.entries(trace.systems)) {
    if (!FORBIDDEN_PROTO_KEYS.has(hash)) {
      scrubbedSystems[hash] = scrubPlainString(sysPrompt, expandedSecrets, cookies);
    }
  }

  const scrubbedToolSets: Record<string, ToolDefinition[]> = {};
  for (const [hash, defs] of Object.entries(trace.toolSets)) {
    if (!FORBIDDEN_PROTO_KEYS.has(hash)) {
      scrubbedToolSets[hash] = deepScrubValue(defs, expandedSecrets, cookies) as ToolDefinition[];
    }
  }

  const scrubbedTurns: TaskExportTurn[] = trace.turns.map(turn => {
    const scrubbedTurn = deepScrubValue(turn, expandedSecrets, cookies) as TaskExportTurn;
    return {
      ...scrubbedTurn,
      tool_results: Array.isArray(scrubbedTurn.tool_results) ? scrubbedTurn.tool_results : []
    };
  });

  const history = reconstructReplayHistory(trace.startHistory, scrubbedTurns, expandedSecrets, cookies);

  const flattenedSteps: TaskExportStepSummary[] = scrubbedTurns.flatMap(turn =>
    turn.tool_results.map(result => ({
      turn: turn.turn,
      callId: result.callId,
      toolName: result.name,
      arguments: result.arguments,
      summary: result.resultSummary,
      isError: result.isError,
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
    }))
  );

  const buildDocument = (turnsForDoc: TaskExportTurn[], omittedRawRequests: number[]): TaskExportDocument => {
    const wireExchanges: TaskExportWireExchangeSummary[] = turnsForDoc.flatMap(turn => {
      if (turn.raw_request === undefined) {
        return [];
      }
      return [
        {
          turn: turn.turn,
          method: turn.raw_request.method,
          url: turn.raw_request.url,
          ...(turn.raw_response?.status !== undefined ? { status: turn.raw_response.status } : {})
        }
      ];
    });

    return {
      format: TASK_EXPORT_FORMAT,
      version: TASK_EXPORT_VERSION,
      app: {
        version: options.app.version,
        ...(options.app.build ? { build: options.app.build } : {}),
        platform: options.app.platform
      },
      exported_at: nowDate.toISOString(),
      task_id: trace.taskId,
      prompt: scrubbedPrompt,
      ...(trace.provider ? { provider: trace.provider } : {}),
      ...(trace.model ? { model: trace.model } : {}),
      ...(trace.stepLimit !== undefined ? { step_limit: trace.stepLimit } : {}),
      ...(trace.truncationLimit !== undefined ? { truncation_limit: trace.truncationLimit } : {}),
      ...(scrubbedStartPageUrl ? { start_page_url: scrubbedStartPageUrl } : {}),
      systems: scrubbedSystems,
      tool_sets: scrubbedToolSets,
      history,
      turns: turnsForDoc,
      omitted_raw_requests: omittedRawRequests,
      summary: {
        taskId: trace.taskId,
        prompt: scrubbedPrompt,
        ...(trace.provider ? { providerId: trace.provider } : {}),
        ...(trace.model ? { modelId: trace.model } : {}),
        startedAt: trace.startedAt,
        turnCount: scrubbedTurns.length,
        stepCount: flattenedSteps.length
      },
      steps: flattenedSteps,
      wireExchanges
    };
  };

  let document = sortJsonValue(buildDocument(scrubbedTurns, []));
  let json = JSON.stringify(document, null, 2);
  let byteLength = measureUtf8Bytes(json);

  // Enforce 25 MB size budget by pruning middle-turn raw_request payloads first (preserving first & last turn).
  if (byteLength > maxBytes && scrubbedTurns.length > 2) {
    const omitted: number[] = [];
    const prunedTurns = scrubbedTurns.map((turn, idx) => {
      if (idx > 0 && idx < scrubbedTurns.length - 1 && turn.raw_request !== undefined) {
        omitted.push(turn.turn);
        const { raw_request: _dropped, ...rest } = turn;
        return rest;
      }
      return turn;
    });

    document = sortJsonValue(buildDocument(prunedTurns, omitted));
    json = JSON.stringify(document, null, 2);
    byteLength = measureUtf8Bytes(json);
  }

  // Fail-closed post-serialization verification.
  verifyExportRedacted(json, rawSecrets, cookies);

  return {
    filename: formatTaskExportFilename(scrubbedPrompt, nowDate),
    json,
    byteLength,
    document,
    startHost: parseHost(scrubbedStartPageUrl)
  };
}

/** Parses and validates a previously exported `wukongmind-task` v1 JSON string. */
export function parseTaskExport(rawJson: string): TaskExportDocument {
  let detectedProtoKey = false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson, (key, val: unknown) => {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        detectedProtoKey = true;
      }
      return val;
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Invalid JSON';
    throw new TaskExportError('INVALID_FORMAT', `Failed to parse task export JSON: ${msg}`);
  }

  if (detectedProtoKey || findPrototypePollutionKey(parsed) !== null) {
    throw new TaskExportError('INVALID_FORMAT', 'Task export contains forbidden prototype keys.');
  }

  if (!isPlainObject(parsed)) {
    throw new TaskExportError('INVALID_FORMAT', 'Task export root must be a JSON object.');
  }
  if (parsed.format !== TASK_EXPORT_FORMAT || parsed.version !== TASK_EXPORT_VERSION) {
    throw new TaskExportError(
      'INVALID_FORMAT',
      `Unsupported task export format/version: ${String(parsed.format)} v${String(parsed.version)}.`
    );
  }
  if (
    typeof parsed.task_id !== 'string'
    || typeof parsed.prompt !== 'string'
    || !Array.isArray(parsed.turns)
    || !Array.isArray(parsed.history)
    || !Array.isArray(parsed.omitted_raw_requests)
  ) {
    throw new TaskExportError('INVALID_FORMAT', 'Task export is missing required top-level fields.');
  }

  return parsed as unknown as TaskExportDocument;
}
