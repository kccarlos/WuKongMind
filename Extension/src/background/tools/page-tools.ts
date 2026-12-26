// Dual-world WebMCP PageToolClient + 3 M4b Page/Learning Agent Tools (`page_tools_list`, `page_tool_call`, `site_learning_report`).
// Layer: background (ZERO DOM globals, ZERO .then() chains, strict Chrome 138+ MV3 compliance).

import { isRestrictedBrowserUrl, isUserScriptsAvailable, normalizeSiteHost } from '@/shared/permissions';
import { matchesUrlRules, resolvesToPageWorld, toChromeMatchPatterns } from '@/shared/scripts';
import { getBuiltInToolDefinition, stableSerializeToolValue } from '@/shared/tools/tool-definitions';
import type { PageFacts, SiteToolSlot, ToolDefinition, UserScriptRecord } from '@/shared/types';
import {
  formatPrefixedToolName,
  isValidScriptId,
  isValidToolName,
  MAX_DESC_CHARS,
  MAX_RESPONSE_BYTES,
  MAX_SCHEMA_CHARS,
  MAX_TITLE_CHARS,
  MAX_TOOLS_PER_PAGE,
  type PageToolCallResult,
  type PageToolDescriptor,
  PageToolSchema,
  type PageToolSnapshot,
  type PageToolSource,
  PULL_TIMEOUT_MS,
  parsePrefixedToolName,
  TOOL_TIMEOUT_MS,
  WEBMCP_BRIDGE_SYMBOL_KEY,
  WEBMCP_MAIN_CONTENT_SCRIPT_ID,
  WEBMCP_SHIM_SCRIPT_FILE,
  WEBMCP_WORLD_SCRIPT_ID_PREFIX,
  type WebMcpCallResult,
  type WebMcpNormalizedAnnotations,
  type WebMcpPulledToolEntry,
  type WebMcpPullResult
} from '@/shared/types/webmcp';
import {
  TOOL_DECLINED_MESSAGE,
  type ToolExecutionContext,
  type ToolGroupRegistration,
  type ToolHandler,
  type ToolHandlerOutput
} from '../tool-registry';
import {
  assertTabAccessible,
  type ChromeScriptingApiLike,
  type ChromeToolsApi,
  isAbortLikeError,
  mapHostAccessError,
  raceWithSignal,
  resolveChromeToolsApi
} from './page-bridge-client';

const VALID_SLOTS = new Set<SiteToolSlot>(['read_topic', 'list_latest', 'search_forum']);
const MAX_ARGS_PREVIEW_CHARS = 500;

export interface ChromeScriptingContentRegistrationApiLike extends ChromeScriptingApiLike {
  getRegisteredContentScripts?: (filter?: { ids?: string[] }) => Promise<Array<{ id: string }>>;
  registerContentScripts?: (
    scripts: Array<{
      id: string;
      matches: string[];
      js?: string[];
      runAt?: 'document_start' | 'document_end' | 'document_idle';
      world?: 'MAIN' | 'ISOLATED';
      persistAcrossSessions?: boolean;
    }>
  ) => Promise<void>;
  unregisterContentScripts?: (filter?: { ids?: string[] }) => Promise<void>;
}

export interface ChromeUserScriptsExtendedApiLike {
  getScripts?: (filter?: chrome.userScripts.UserScriptFilter) => Promise<chrome.userScripts.RegisteredUserScript[]>;
  register?: (scripts: chrome.userScripts.RegisteredUserScript[]) => Promise<void>;
  update?: (scripts: chrome.userScripts.RegisteredUserScript[]) => Promise<void>;
  unregister?: (filter?: chrome.userScripts.UserScriptFilter) => Promise<void>;
  configureWorld?: (properties: chrome.userScripts.WorldProperties) => Promise<void>;
  execute?: <T = unknown>(injection: chrome.userScripts.UserScriptInjection) => Promise<chrome.userScripts.InjectionResult<T>[]>;
}

export interface PageToolChromeApi extends Omit<ChromeToolsApi, 'scripting' | 'userScripts'> {
  scripting?: ChromeScriptingContentRegistrationApiLike;
  userScripts?: ChromeUserScriptsExtendedApiLike;
}

export interface PageToolClientLike {
  ensureMainWorldShim(tabId: number): Promise<void>;
  ensureUserScriptWorldShim(tabId: number, worldId: string): Promise<void>;
  syncPersistentShims(enabled: boolean, scripts?: readonly UserScriptRecord[]): Promise<void>;
  collectTools(
    tabId: number,
    scripts?: readonly UserScriptRecord[],
    options?: { includeLearnedSlots?: boolean; signal?: AbortSignal }
  ): Promise<PageToolSnapshot>;
  callTool(
    tabId: number,
    target: { source: PageToolSource; ownerId: string | null; worldId?: string; name: string },
    args: Record<string, unknown>,
    options?: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal }
  ): Promise<PageToolCallResult>;
  clearScriptTools(tabId: number, scriptId: string, worldId?: string): Promise<void>;
  getTabMeta(tabId: number): Promise<{ url: string; title: string }>;
  readPagePlainText(tabId: number, signal?: AbortSignal): Promise<string>;
  executeUserScriptCode(tabId: number, worldId: string, code: string): Promise<{ ok: boolean; error?: string }>;
}

export interface SiteLearningReportInput {
  readonly host: string;
  readonly slot: SiteToolSlot;
  readonly outcome: 'gave_up' | 'not_applicable';
  readonly reason: string;
  readonly taskId?: string;
}

export type SiteLearningReportResult =
  | {
      readonly ok: true;
      readonly host: string;
      readonly slot: SiteToolSlot;
      readonly outcome: 'gave_up' | 'not_applicable';
      readonly status: 'failed' | 'notApplicable';
    }
  | { readonly ok: false; readonly error: string; readonly summary: string };

export interface PageToolsDeps {
  readonly pageToolClient: PageToolClientLike;
  readonly listMatchingScripts: (url: string) => Promise<readonly UserScriptRecord[]>;
  readonly reportLearningOutcome: (input: SiteLearningReportInput) => Promise<SiteLearningReportResult>;
}

interface GlobalWebMcpHostLike {
  [key: symbol]:
    | {
        pull?: () => Promise<WebMcpPullResult> | WebMcpPullResult;
        call?: (owner: string | null, name: string, argsJSON: string, timeoutMs?: number, maxBytes?: number) => Promise<WebMcpCallResult>;
        clearOwner?: (owner: string | null) => number;
        clearAll?: () => number;
      }
    | undefined;
}

// Serialized into MAIN world via chrome.scripting.executeScript — MUST NOT reference bare `window` or `document` or outer bindings.
async function pullWebMcpToolsInWorld(symbolKey: string): Promise<WebMcpPullResult | null> {
  const sym = Symbol.for(symbolKey);
  const host = globalThis as unknown as GlobalWebMcpHostLike;
  const api = host[sym];
  if (!api || typeof api.pull !== 'function') {
    return null;
  }
  return await api.pull();
}

// Serialized into MAIN world via chrome.scripting.executeScript — MUST NOT reference bare `window` or `document` or outer bindings.
async function callWebMcpToolInWorld(
  symbolKey: string,
  owner: string | null,
  name: string,
  argsJSON: string,
  timeoutMs: number,
  maxBytes: number
): Promise<WebMcpCallResult> {
  const sym = Symbol.for(symbolKey);
  const host = globalThis as unknown as GlobalWebMcpHostLike;
  const api = host[sym];
  if (!api || typeof api.call !== 'function') {
    return { ok: false, code: 'detached', error: 'WebMCP shim is not available in this page.' };
  }
  return await api.call(owner, name, argsJSON, timeoutMs, maxBytes);
}

// Serialized into ISOLATED world via chrome.scripting.executeScript — uses globalThis.document safely without bare `document`.
function readPagePlainTextInWorld(): string {
  const g = globalThis as unknown as {
    document?: { body?: { textContent?: string } | null; documentElement?: { textContent?: string } | null };
  };
  const body = g.document?.body;
  if (body && typeof body.textContent === 'string' && body.textContent.trim().length > 0) {
    return body.textContent;
  }
  return g.document?.documentElement?.textContent ?? '';
}

function buildUserScriptPullCode(): string {
  const key = JSON.stringify(WEBMCP_BRIDGE_SYMBOL_KEY);
  return `(async () => {
    const api = globalThis[Symbol.for(${key})];
    if (!api || typeof api.pull !== 'function') return null;
    return await api.pull();
  })()`;
}

function buildUserScriptCallCode(owner: string | null, name: string, argsJSON: string, timeoutMs: number, maxBytes: number): string {
  const key = JSON.stringify(WEBMCP_BRIDGE_SYMBOL_KEY);
  return `(async () => {
    const api = globalThis[Symbol.for(${key})];
    if (!api || typeof api.call !== 'function') {
      return { ok: false, code: 'detached', error: 'WebMCP shim is not available in script world.' };
    }
    return await api.call(${JSON.stringify(owner)}, ${JSON.stringify(name)}, ${JSON.stringify(argsJSON)}, ${Math.trunc(timeoutMs)}, ${Math.trunc(maxBytes)});
  })()`;
}

function buildUserScriptClearCode(owner: string | null): string {
  const key = JSON.stringify(WEBMCP_BRIDGE_SYMBOL_KEY);
  return `(() => {
    const api = globalThis[Symbol.for(${key})];
    if (!api) return 0;
    if (typeof api.clearOwner === 'function') return api.clearOwner(${JSON.stringify(owner)});
    if (typeof api.clearAll === 'function') return api.clearAll();
    return 0;
  })()`;
}

function normalizeAnnotations(raw: WebMcpPulledToolEntry['annotations']): WebMcpNormalizedAnnotations {
  return {
    readOnlyHint: Boolean(raw?.readOnlyHint),
    untrustedContentHint: Boolean(raw?.untrustedContentHint),
    consequentialHint: Boolean(raw?.consequentialHint)
  };
}

function parseSchemaJson(schemaJSON: string | null | undefined): Record<string, unknown> | undefined {
  if (typeof schemaJSON !== 'string' || schemaJSON.length === 0 || schemaJSON.length > MAX_SCHEMA_CHARS) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(schemaJSON);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed schema JSON treated as no schema.
  }
  return undefined;
}

function sanitizePulledDescriptor(source: PageToolSource, ownerId: string | null, entry: WebMcpPulledToolEntry): PageToolDescriptor | null {
  if (!isValidToolName(entry.name)) {
    return null;
  }
  if (source === 'script' && (!ownerId || !isValidScriptId(ownerId))) {
    return null;
  }
  const titleRaw = typeof entry.title === 'string' ? entry.title.trim() : '';
  const title = titleRaw ? titleRaw.slice(0, MAX_TITLE_CHARS) : undefined;
  const description = typeof entry.description === 'string' ? entry.description.slice(0, MAX_DESC_CHARS) : '';
  const inputSchema = parseSchemaJson(entry.schemaJSON);
  const inputSchemaJSON = inputSchema && typeof entry.schemaJSON === 'string' ? entry.schemaJSON : undefined;
  const schemaCoverage = PageToolSchema.inspect(inputSchema, inputSchemaJSON);
  const prefixedName = formatPrefixedToolName(source, entry.name, ownerId);

  return {
    prefixedName,
    source,
    ownerId,
    name: entry.name,
    ...(title ? { title } : {}),
    description,
    ...(inputSchema ? { inputSchema } : {}),
    ...(inputSchemaJSON ? { inputSchemaJSON } : {}),
    schemaCoverage,
    annotations: normalizeAnnotations(entry.annotations)
  };
}

function sanitizeWorldRegistrationId(scriptId: string): string {
  const safe = scriptId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 96);
  return `${WEBMCP_WORLD_SCRIPT_ID_PREFIX}${safe || 'script'}`;
}

export class PageToolClient implements PageToolClientLike {
  private readonly chromeOverride?: PageToolChromeApi;
  private cachedShimCode: string | null = null;

  constructor(options: { chrome?: PageToolChromeApi } = {}) {
    this.chromeOverride = options.chrome;
  }

  private getApi(): PageToolChromeApi | undefined {
    return resolveChromeToolsApi(this.chromeOverride as ChromeToolsApi | undefined) as PageToolChromeApi | undefined;
  }

  /**
   * Loads the built extension-local `webmcp-shim.js` bundle as inline `code` for `chrome.userScripts.register`
   * at `document_start`, avoiding Chromium's async `{ file }` race on fast local/cached loads in custom
   * `USER_SCRIPT` worlds. Falls back to `{ file: WEBMCP_SHIM_SCRIPT_FILE }` when asset fetch is unavailable.
   */
  private async resolveUserScriptShimSource(api: PageToolChromeApi | undefined): Promise<{ code: string } | { file: string }> {
    if (this.cachedShimCode) {
      return { code: this.cachedShimCode };
    }
    const getUrl = api?.runtime?.getURL;
    if (typeof getUrl === 'function' && typeof globalThis.fetch === 'function') {
      try {
        const assetUrl = getUrl(WEBMCP_SHIM_SCRIPT_FILE);
        if (typeof assetUrl === 'string' && assetUrl.startsWith('chrome-extension://')) {
          const resp = await globalThis.fetch(assetUrl);
          if (resp.ok) {
            const text = await resp.text();
            if (text.trim().length > 0) {
              this.cachedShimCode = text;
              return { code: text };
            }
          }
        }
      } catch {
        // Fall back to extension file reference if asset fetch is unavailable.
      }
    }
    return { file: WEBMCP_SHIM_SCRIPT_FILE };
  }

  async getTabMeta(tabId: number): Promise<{ url: string; title: string }> {
    const api = this.getApi();
    if (!api?.tabs?.get) {
      return { url: '', title: '' };
    }
    const tab = await api.tabs.get(tabId);
    return {
      url: tab.url ?? tab.pendingUrl ?? '',
      title: tab.title ?? ''
    };
  }

  async ensureMainWorldShim(tabId: number): Promise<void> {
    const api = this.getApi();
    const tab = await assertTabAccessible(tabId, api as ChromeToolsApi | undefined);
    if (!api?.scripting?.executeScript) {
      throw new Error('Browser scripting API is unavailable.');
    }
    try {
      await api.scripting.executeScript({
        target: { tabId },
        files: [WEBMCP_SHIM_SCRIPT_FILE],
        world: 'MAIN'
      });
    } catch (error: unknown) {
      throw mapHostAccessError(error, tab.url);
    }
  }

  async ensureUserScriptWorldShim(tabId: number, worldId: string): Promise<void> {
    const api = this.getApi();
    if (!api?.userScripts?.execute || !(await isUserScriptsAvailable(api))) {
      return;
    }
    if (api.userScripts.configureWorld) {
      await api.userScripts.configureWorld({ worldId, messaging: true });
    }
    await api.userScripts.execute({
      target: { tabId, frameIds: [0] },
      world: 'USER_SCRIPT',
      worldId,
      js: [{ file: WEBMCP_SHIM_SCRIPT_FILE }]
    });
  }

  /**
   * Registers/unregisters persistent `document_start` WebMCP shims under the `wk-webmcp-*` prefix
   * (strictly disjoint from ScriptManager's `wk-script-*` prefix).
   */
  async syncPersistentShims(enabled: boolean, scripts: readonly UserScriptRecord[] = []): Promise<void> {
    const api = this.getApi();

    // 1. MAIN world content script registration via chrome.scripting.registerContentScripts
    const scripting = api?.scripting;
    if (scripting?.getRegisteredContentScripts && scripting.registerContentScripts && scripting.unregisterContentScripts) {
      try {
        const existing = await scripting.getRegisteredContentScripts({ ids: [WEBMCP_MAIN_CONTENT_SCRIPT_ID] });
        const hasMain = existing.some(item => item.id === WEBMCP_MAIN_CONTENT_SCRIPT_ID);
        if (!enabled) {
          if (hasMain) {
            await scripting.unregisterContentScripts({ ids: [WEBMCP_MAIN_CONTENT_SCRIPT_ID] });
          }
        } else if (!hasMain) {
          await scripting.registerContentScripts([
            {
              id: WEBMCP_MAIN_CONTENT_SCRIPT_ID,
              matches: ['http://*/*', 'https://*/*'],
              js: [WEBMCP_SHIM_SCRIPT_FILE],
              runAt: 'document_start',
              world: 'MAIN',
              persistAcrossSessions: true
            }
          ]);
        }
      } catch {
        // Ignore if host permissions or dynamic scripting registration are not currently granted.
      }
    }

    // 2. Per-script USER_SCRIPT world shim registrations under `wk-webmcp-world-*`
    const userScripts = api?.userScripts;
    if (userScripts && (await isUserScriptsAvailable(api))) {
      try {
        const existing = (await userScripts.getScripts?.()) ?? [];
        const existingIds = existing
          .map(entry => (entry as { id?: unknown }).id)
          .filter((id): id is string => typeof id === 'string' && id.startsWith(WEBMCP_WORLD_SCRIPT_ID_PREFIX));

        if (!enabled) {
          if (existingIds.length > 0 && userScripts.unregister) {
            await userScripts.unregister({ ids: existingIds });
          }
          return;
        }

        const shimSource = await this.resolveUserScriptShimSource(api);

        const desired = new Map<
          string,
          {
            script: UserScriptRecord;
            reg: chrome.userScripts.RegisteredUserScript;
            updateReg: chrome.userScripts.RegisteredUserScript;
          }
        >();
        for (const script of scripts) {
          if (!script.enabled || resolvesToPageWorld(script) || script.matchRules.length === 0) {
            continue;
          }
          const compiled = toChromeMatchPatterns(script.matchRules, script.metadata.excludePatterns);
          if (compiled.matches.length === 0) {
            continue;
          }
          const regId = sanitizeWorldRegistrationId(script.id);
          const excludeMatches = compiled.excludeMatches ?? [];
          const includeGlobs = compiled.includeGlobs ?? [];
          const excludeGlobs = compiled.excludeGlobs ?? [];
          const reg: chrome.userScripts.RegisteredUserScript = {
            id: regId,
            matches: compiled.matches,
            ...(excludeMatches.length > 0 ? { excludeMatches } : {}),
            ...(includeGlobs.length > 0 ? { includeGlobs } : {}),
            ...(excludeGlobs.length > 0 ? { excludeGlobs } : {}),
            js: [shimSource],
            runAt: 'document_start',
            world: 'USER_SCRIPT',
            worldId: script.worldId
          };
          const updateReg: chrome.userScripts.RegisteredUserScript = {
            id: regId,
            matches: compiled.matches,
            excludeMatches,
            includeGlobs,
            excludeGlobs,
            js: [shimSource],
            runAt: 'document_start',
            world: 'USER_SCRIPT',
            worldId: script.worldId
          };
          desired.set(regId, { script, reg, updateReg });
        }

        const toRemove = existingIds.filter(id => !desired.has(id));
        if (toRemove.length > 0 && userScripts.unregister) {
          await userScripts.unregister({ ids: toRemove });
        }

        const existingSet = new Set(existingIds);
        for (const [regId, { script, reg, updateReg }] of desired.entries()) {
          try {
            if (userScripts.configureWorld) {
              await userScripts.configureWorld({ worldId: script.worldId, messaging: true });
            }
            if (existingSet.has(regId)) {
              if (userScripts.update) {
                try {
                  await userScripts.update([updateReg]);
                } catch {
                  if (userScripts.unregister) {
                    try {
                      await userScripts.unregister({ ids: [regId] });
                    } catch {
                      // Registration may already be stale/removed; proceed to register.
                    }
                  }
                  if (userScripts.register) {
                    await userScripts.register([reg]);
                  }
                }
              } else if (userScripts.unregister && userScripts.register) {
                await userScripts.unregister({ ids: [regId] });
                await userScripts.register([reg]);
              }
            } else if (userScripts.register) {
              await userScripts.register([reg]);
            }
          } catch {
            // Isolate per-script shim registration errors so one incompatible script never poisons the batch.
          }
        }
      } catch {
        // Graceful degradation if userScripts registration is unavailable.
      }
    }
  }

  async collectTools(
    tabId: number,
    scripts: readonly UserScriptRecord[] = [],
    options: { includeLearnedSlots?: boolean; signal?: AbortSignal } = {}
  ): Promise<PageToolSnapshot> {
    const api = this.getApi();
    const tab = await assertTabAccessible(tabId, api as ChromeToolsApi | undefined);
    const pageUrl = tab.url ?? tab.pendingUrl ?? '';
    const includeLearnedSlots = options.includeLearnedSlots ?? false;

    const collected: PageToolDescriptor[] = [];
    let droppedCount = 0;
    let nativeModelContextDetected = false;
    let siteCount = 0;
    let scriptCount = 0;

    // 1. Collect script worlds FIRST (sorted by scriptId for deterministic precedence & cap ordering).
    const sortedScripts = [...scripts]
      .filter(s => s.enabled && (!pageUrl || matchesUrlRules(pageUrl, s.matchRules, s.metadata.excludePatterns)))
      .toSorted((a, b) => a.id.localeCompare(b.id));

    const userScriptsReady = Boolean(api?.userScripts?.execute) && (await isUserScriptsAvailable(api));
    if (userScriptsReady && api?.userScripts?.execute && sortedScripts.length > 0) {
      for (const script of sortedScripts) {
        try {
          const execPromise = api.userScripts.execute({
            target: { tabId, frameIds: [0] },
            world: 'USER_SCRIPT',
            worldId: script.worldId,
            js: [{ code: buildUserScriptPullCode() }]
          });
          const results = await raceWithSignal(execPromise, options.signal, PULL_TIMEOUT_MS);
          const pull = results[0]?.result as WebMcpPullResult | null | undefined;
          if (!pull || !Array.isArray(pull.tools)) {
            continue;
          }
          droppedCount += Math.max(0, pull.droppedCount ?? 0);
          const providedSlots = new Set<string>(script.metadata.provides);
          for (const entry of pull.tools) {
            if (!includeLearnedSlots && providedSlots.has(entry.name) && VALID_SLOTS.has(entry.name as SiteToolSlot)) {
              continue;
            }
            const descriptor = sanitizePulledDescriptor('script', script.id, entry);
            if (!descriptor) {
              droppedCount += 1;
              continue;
            }
            if (collected.length >= MAX_TOOLS_PER_PAGE) {
              droppedCount += 1;
              continue;
            }
            collected.push(descriptor);
            scriptCount += 1;
          }
        } catch (error: unknown) {
          if (isAbortLikeError(error, options.signal)) {
            throw error;
          }
          // Skip unavailable script world without failing page tool discovery.
        }
      }
    }

    // 2. Collect MAIN world (site.*) tools.
    if (api?.scripting?.executeScript) {
      await this.ensureMainWorldShim(tabId);
      try {
        const execPromise = api.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          func: pullWebMcpToolsInWorld as (...args: unknown[]) => unknown,
          args: [WEBMCP_BRIDGE_SYMBOL_KEY]
        });
        const results = await raceWithSignal(execPromise, options.signal, PULL_TIMEOUT_MS);
        const pull = results[0]?.result as WebMcpPullResult | null | undefined;
        if (pull) {
          if (pull.nativeModelContextDetected || pull.nativePresent) {
            nativeModelContextDetected = true;
          }
          droppedCount += Math.max(0, pull.droppedCount ?? 0);
          if (Array.isArray(pull.tools)) {
            for (const entry of pull.tools) {
              const descriptor = sanitizePulledDescriptor('site', null, entry);
              if (!descriptor) {
                droppedCount += 1;
                continue;
              }
              if (collected.length >= MAX_TOOLS_PER_PAGE) {
                droppedCount += 1;
                continue;
              }
              collected.push(descriptor);
              siteCount += 1;
            }
          }
        }
      } catch (error: unknown) {
        if (isAbortLikeError(error, options.signal)) {
          throw error;
        }
        throw mapHostAccessError(error, pageUrl);
      }
    }

    return {
      tools: collected,
      droppedCount,
      nativeModelContextDetected,
      siteCount,
      scriptCount
    };
  }

  async callTool(
    tabId: number,
    target: { source: PageToolSource; ownerId: string | null; worldId?: string; name: string },
    args: Record<string, unknown>,
    options: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {}
  ): Promise<PageToolCallResult> {
    const api = this.getApi();
    const timeoutMs = options.timeoutMs ?? TOOL_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
    const argsJSON = JSON.stringify(args ?? {});

    const startedAt = Date.now();

    if (target.source === 'script') {
      if (!target.worldId || !api?.userScripts?.execute || !(await isUserScriptsAvailable(api))) {
        return {
          ok: false,
          code: 'detached',
          error: 'User script world is unavailable for page tool execution.',
          durationMs: Date.now() - startedAt
        };
      }
      try {
        const execPromise = api.userScripts.execute({
          target: { tabId, frameIds: [0] },
          world: 'USER_SCRIPT',
          worldId: target.worldId,
          js: [{ code: buildUserScriptCallCode(null, target.name, argsJSON, timeoutMs, maxBytes) }]
        });
        const results = await raceWithSignal(execPromise, options.signal, timeoutMs + 1_500);
        const first = results[0];
        if (first?.error) {
          return { ok: false, code: 'threw', error: String(first.error), durationMs: Date.now() - startedAt };
        }
        const callResult = first?.result as WebMcpCallResult | undefined;
        if (!callResult || typeof callResult.ok !== 'boolean') {
          return { ok: false, code: 'detached', error: 'Script tool did not return a valid result.', durationMs: Date.now() - startedAt };
        }
        return callResult;
      } catch (error: unknown) {
        if (isAbortLikeError(error, options.signal)) {
          throw error;
        }
        const errCode = (error as { code?: unknown })?.code;
        if (errCode === 'TIMEOUT') {
          return { ok: false, code: 'timeout', error: `Tool timed out after ${timeoutMs} ms.`, durationMs: Date.now() - startedAt };
        }
        return {
          ok: false,
          code: 'threw',
          error: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - startedAt
        };
      }
    }

    // MAIN world (site.*)
    if (!api?.scripting?.executeScript) {
      return { ok: false, code: 'detached', error: 'Browser scripting API is unavailable.', durationMs: Date.now() - startedAt };
    }
    try {
      const execPromise = api.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: callWebMcpToolInWorld as (...args: unknown[]) => unknown,
        args: [WEBMCP_BRIDGE_SYMBOL_KEY, null, target.name, argsJSON, timeoutMs, maxBytes]
      });
      const results = await raceWithSignal(execPromise, options.signal, timeoutMs + 1_500);
      const callResult = results[0]?.result as WebMcpCallResult | undefined;
      if (!callResult || typeof callResult.ok !== 'boolean') {
        return { ok: false, code: 'detached', error: 'Page tool did not return a valid result.', durationMs: Date.now() - startedAt };
      }
      return callResult;
    } catch (error: unknown) {
      if (isAbortLikeError(error, options.signal)) {
        throw error;
      }
      const errCode = (error as { code?: unknown })?.code;
      if (errCode === 'TIMEOUT') {
        return { ok: false, code: 'timeout', error: `Tool timed out after ${timeoutMs} ms.`, durationMs: Date.now() - startedAt };
      }
      return {
        ok: false,
        code: 'threw',
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt
      };
    }
  }

  async clearScriptTools(tabId: number, scriptId: string, worldId?: string): Promise<void> {
    const api = this.getApi();
    if (!worldId || !api?.userScripts?.execute || !(await isUserScriptsAvailable(api))) {
      return;
    }
    try {
      await api.userScripts.execute({
        target: { tabId, frameIds: [0] },
        world: 'USER_SCRIPT',
        worldId,
        js: [{ code: buildUserScriptClearCode(scriptId) }]
      });
      await api.userScripts.execute({
        target: { tabId, frameIds: [0] },
        world: 'USER_SCRIPT',
        worldId,
        js: [{ code: buildUserScriptClearCode(null) }]
      });
    } catch {
      // Best-effort cleanup.
    }
  }

  async readPagePlainText(tabId: number, signal?: AbortSignal): Promise<string> {
    const api = this.getApi();
    if (!api?.scripting?.executeScript) {
      return '';
    }
    try {
      const execPromise = api.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: readPagePlainTextInWorld
      });
      const results = await raceWithSignal(execPromise, signal, PULL_TIMEOUT_MS);
      const text = results[0]?.result;
      return typeof text === 'string' ? text : '';
    } catch (error: unknown) {
      if (isAbortLikeError(error, signal)) {
        throw error;
      }
      return '';
    }
  }

  async executeUserScriptCode(tabId: number, worldId: string, code: string): Promise<{ ok: boolean; error?: string }> {
    const api = this.getApi();
    if (!api?.userScripts?.execute || !(await isUserScriptsAvailable(api))) {
      return { ok: false, error: 'Chrome Allow User Scripts is not enabled.' };
    }
    try {
      await this.ensureUserScriptWorldShim(tabId, worldId);
      const results = await api.userScripts.execute({
        target: { tabId, frameIds: [0] },
        world: 'USER_SCRIPT',
        worldId,
        js: [{ code }]
      });
      const first = results[0];
      if (first?.error) {
        return { ok: false, error: String(first.error) };
      }
      return { ok: true };
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

// ---------------------------------------------------------------------------
// 3 M4b Page & Learning Agent Tools
// ---------------------------------------------------------------------------

function requireBuiltInDefinition(name: string): ToolDefinition {
  const def = getBuiltInToolDefinition(name);
  if (!def) {
    throw new Error(`Missing built-in tool definition for '${name}'.`);
  }
  return def;
}

function isPageToolsEnabled(ctx: ToolExecutionContext): boolean {
  return Boolean(ctx.limits.agentPageToolsEnabled && ctx.config.safety.agentPageToolsEnabled);
}

function formatArgsPreview(args: Record<string, unknown>): string {
  const json = stableSerializeToolValue(args);
  if (json.length <= MAX_ARGS_PREVIEW_CHARS) {
    return json;
  }
  return `${json.slice(0, MAX_ARGS_PREVIEW_CHARS)}…`;
}

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function buildMinimalFacts(url: string, title: string): PageFacts {
  return {
    url,
    title,
    meta: {},
    links: {},
    elements: {},
    matches: [],
    htmlClass: '',
    bodyClass: '',
    looksLikeThread: false
  };
}

/** Creates the M4b `page_tools` tool group registering `page_tools_list`, `page_tool_call`, and `site_learning_report`. */
export function createPageToolsGroup(deps: PageToolsDeps): ToolGroupRegistration {
  const { pageToolClient, listMatchingScripts, reportLearningOutcome } = deps;

  const pageToolsListHandler: ToolHandler = {
    name: 'page_tools_list',
    group: 'page_tools',
    surface: 'text',
    definition: requireBuiltInDefinition('page_tools_list'),
    isVisible: ctx => ctx.agentPageToolsEnabled,
    async execute(_args, ctx): Promise<ToolHandlerOutput> {
      if (!isPageToolsEnabled(ctx)) {
        return {
          content: 'Error: Page tools are turned off in Settings.',
          summary: 'Page tools disabled',
          isError: true
        };
      }
      if (ctx.tabId === undefined) {
        return {
          content: 'Error: No active browser tab is open.',
          summary: 'No active tab',
          isError: true
        };
      }
      try {
        const meta = await pageToolClient.getTabMeta(ctx.tabId);
        const pageUrl = meta.url || ctx.pageContext.url;
        if (pageUrl && isRestrictedBrowserUrl(pageUrl)) {
          return {
            content: `Error: Cannot inspect page tools on restricted browser page (${pageUrl}).`,
            summary: 'Restricted page',
            isError: true
          };
        }
        const scripts = pageUrl ? await listMatchingScripts(pageUrl) : [];
        const snapshot = await pageToolClient.collectTools(ctx.tabId, scripts, {
          includeLearnedSlots: false,
          signal: ctx.signal
        });

        const formattedTools = snapshot.tools.map(tool => {
          const entry: Record<string, unknown> = {
            name: tool.prefixedName,
            source: tool.source,
            description: tool.description,
            annotations: {
              readOnlyHint: tool.annotations.readOnlyHint,
              untrustedContentHint: tool.annotations.untrustedContentHint,
              consequentialHint: tool.annotations.consequentialHint
            },
            input_schema: tool.schemaCoverage === 'noSchema' ? 'no schema' : (tool.inputSchema ?? 'no schema')
          };
          if (tool.title) {
            entry.title = tool.title;
          }
          if (tool.schemaCoverage === 'checkedInPart') {
            entry.schema_check = 'arguments checked in part';
          }
          return entry;
        });

        const payload: Record<string, unknown> = {
          count: formattedTools.length,
          tools: formattedTools
        };
        if (snapshot.droppedCount > 0) {
          payload.dropped_count = snapshot.droppedCount;
        }
        if (snapshot.nativeModelContextDetected) {
          payload.native_model_context_detected = true;
        }

        const count = formattedTools.length;
        return {
          content: stableSerializeToolValue(payload),
          summary: count === 1 ? '1 page tool' : `${count} page tools`,
          ...(pageUrl ? { touchedUrls: [pageUrl] } : {})
        };
      } catch (error: unknown) {
        if (isAbortLikeError(error, ctx.signal)) {
          throw error;
        }
        return {
          content: `Error: ${error instanceof Error ? error.message : String(error)}`,
          summary: 'Failed to list page tools',
          isError: true
        };
      }
    }
  };

  const pageToolCallHandler: ToolHandler = {
    name: 'page_tool_call',
    group: 'page_tools',
    surface: 'text',
    definition: requireBuiltInDefinition('page_tool_call'),
    ownsWriteConfirmation: true,
    isVisible: ctx => ctx.agentPageToolsEnabled,
    async execute(args, ctx): Promise<ToolHandlerOutput> {
      if (!isPageToolsEnabled(ctx)) {
        return {
          content: 'Error: Page tools are turned off in Settings.',
          summary: 'Page tools disabled',
          isError: true
        };
      }
      if (ctx.tabId === undefined) {
        return {
          content: 'Error: No active browser tab is open.',
          summary: 'No active tab',
          isError: true
        };
      }

      const rawName = typeof args.name === 'string' ? args.name.trim() : '';
      const parsedName = parsePrefixedToolName(rawName);
      if (!parsedName) {
        return {
          content: `Error: Invalid page tool name '${rawName}'. Expected 'site.<name>' or 'script.<id>.<name>'.`,
          summary: 'Invalid page tool name',
          isError: true
        };
      }

      const rawArguments = args.arguments === undefined ? {} : args.arguments;
      const baseValidation = PageToolSchema.validateAlways(rawArguments);
      if (!baseValidation.ok) {
        return {
          content: `Error: Invalid arguments for '${parsedName.prefixedName}': ${baseValidation.error}`,
          summary: 'Invalid tool arguments',
          isError: true
        };
      }

      try {
        const initialMeta = await pageToolClient.getTabMeta(ctx.tabId);
        const pageUrl = initialMeta.url || ctx.pageContext.url;
        const scripts = pageUrl ? await listMatchingScripts(pageUrl) : [];
        const snapshot = await pageToolClient.collectTools(ctx.tabId, scripts, {
          includeLearnedSlots: false,
          signal: ctx.signal
        });

        const tool = snapshot.tools.find(t => t.prefixedName === parsedName.prefixedName);
        if (!tool) {
          return {
            content: `Error: No page tool named '${parsedName.prefixedName}' is registered on the current page.`,
            summary: 'Page tool not found',
            isError: true
          };
        }

        // Validate arguments against the tool's declared JSON Schema BEFORE asking user or calling the page.
        const schemaValidation = PageToolSchema.validate(baseValidation.value, tool.inputSchema, tool.inputSchemaJSON);
        if (!schemaValidation.ok || !schemaValidation.value) {
          return {
            content: `Error: Invalid arguments for '${tool.prefixedName}': ${schemaValidation.error ?? 'Schema validation failed.'}`,
            summary: 'Schema validation failed',
            isError: true
          };
        }

        // Pre-confirmation URL-change race check.
        const beforeAskMeta = await pageToolClient.getTabMeta(ctx.tabId);
        if (beforeAskMeta.url !== initialMeta.url) {
          return {
            content: `Error: The page changed before '${tool.prefixedName}' could run.`,
            summary: 'Page changed',
            isError: true
          };
        }

        const host = normalizeSiteHost(initialMeta.url || ctx.pageContext.url || ctx.pageContext.host) ?? 'this site';
        const argsPreview = formatArgsPreview(schemaValidation.value);

        // Confirmation policy:
        // - `site.*` tools ALWAYS ask confirmation, in both modes, EVEN WHEN `readOnlyHint` is true!
        // - `script.*` tools (the user's saved scripts) ask iff Ask mode decided to ask and `!tool.annotations.readOnlyHint`.
        const mustConfirm = tool.source === 'site' ? true : ctx.writeDecision !== 'go' && !tool.annotations.readOnlyHint;

        if (mustConfirm) {
          const title =
            tool.source === 'site' ? `Allow ${host} to run its page tool “${tool.name}”?` : `Run script tool “${tool.name}” on ${host}?`;
          const detail =
            tool.source === 'site'
              ? `${tool.prefixedName}(${argsPreview})\nPage claims (unverified): readOnlyHint=${tool.annotations.readOnlyHint ? 'yes' : 'no'}, consequentialHint=${tool.annotations.consequentialHint ? 'yes' : 'no'}`
              : `${tool.prefixedName}(${argsPreview})`;

          const approved = await ctx.askConfirmation({
            kind: 'page_tool',
            toolName: 'page_tool_call',
            title,
            detail,
            ...(initialMeta.url ? { pageUrl: initialMeta.url } : {}),
            argumentsPreview: argsPreview
          });
          if (!approved) {
            return {
              content: TOOL_DECLINED_MESSAGE,
              summary: 'Declined',
              isError: true,
              declined: true
            };
          }
        }

        // Post-confirmation URL-change race guard (refuse execution if the tab navigated while waiting).
        const afterAskMeta = await pageToolClient.getTabMeta(ctx.tabId);
        if (afterAskMeta.url !== initialMeta.url || (initialMeta.url === '' && afterAskMeta.title !== initialMeta.title)) {
          return {
            content: `Error: The page changed while waiting for confirmation; did not run '${tool.prefixedName}'.`,
            summary: 'Page changed during confirmation',
            isError: true
          };
        }

        // Re-check live settings in case page tools or userscripts were turned off while waiting for confirmation.
        const latestConfig = await ctx.configStore.loadConfig();
        if (!ctx.limits.agentPageToolsEnabled || !latestConfig.safety.agentPageToolsEnabled) {
          return {
            content: 'Error: Page tools are turned off.',
            summary: 'Page tools disabled',
            isError: true
          };
        }
        if (tool.source === 'script' && !latestConfig.safety.browserScriptsEnabled) {
          return {
            content: 'Error: Userscripts are turned off in Settings.',
            summary: 'Userscripts disabled',
            isError: true
          };
        }

        const ownerScript = tool.source === 'script' ? scripts.find(s => s.id === tool.ownerId) : undefined;
        await ctx.noteStarted?.();
        const callResult = await pageToolClient.callTool(
          ctx.tabId,
          {
            source: tool.source,
            ownerId: tool.ownerId,
            ...(ownerScript ? { worldId: ownerScript.worldId } : {}),
            name: tool.name
          },
          schemaValidation.value,
          {
            timeoutMs: TOOL_TIMEOUT_MS,
            maxBytes: MAX_RESPONSE_BYTES,
            signal: ctx.signal
          }
        );

        if (!callResult.ok) {
          return {
            content: `Error: ${callResult.error}`,
            summary: callResult.code === 'timeout' ? 'Page tool timed out' : 'Page tool failed',
            isError: true,
            ...(initialMeta.url ? { touchedUrls: [initialMeta.url] } : {})
          };
        }

        return {
          content: callResult.json,
          summary: `${tool.prefixedName} (${callResult.bytes} bytes)`,
          ...(initialMeta.url ? { touchedUrls: [initialMeta.url] } : {})
        };
      } catch (error: unknown) {
        if (isAbortLikeError(error, ctx.signal)) {
          throw error;
        }
        return {
          content: `Error: ${error instanceof Error ? error.message : String(error)}`,
          summary: 'Page tool call error',
          isError: true
        };
      }
    }
  };

  const siteLearningReportHandler: ToolHandler = {
    name: 'site_learning_report',
    group: 'page_tools',
    surface: 'text',
    definition: requireBuiltInDefinition('site_learning_report'),
    isVisible: ctx => ctx.agentPageToolsEnabled && ctx.browserScriptsEnabled,
    async execute(args, ctx): Promise<ToolHandlerOutput> {
      if (!isPageToolsEnabled(ctx)) {
        return {
          content: 'Error: Page tools are turned off in Settings.',
          summary: 'Page tools disabled',
          isError: true
        };
      }

      const rawSlot = typeof args.slot === 'string' ? args.slot.trim() : '';
      if (!VALID_SLOTS.has(rawSlot as SiteToolSlot)) {
        return {
          content: "Error: Invalid 'slot'. Expected one of: read_topic, list_latest, search_forum.",
          summary: 'Invalid slot',
          isError: true
        };
      }
      const slot = rawSlot as SiteToolSlot;

      const rawOutcome = typeof args.outcome === 'string' ? args.outcome.trim() : '';
      if (rawOutcome !== 'gave_up' && rawOutcome !== 'not_applicable') {
        return {
          content: "Error: Invalid 'outcome'. Expected 'gave_up' or 'not_applicable'.",
          summary: 'Invalid outcome',
          isError: true
        };
      }
      const outcome = rawOutcome;

      const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
      if (!reason) {
        return {
          content: "Error: 'reason' must be a non-empty string.",
          summary: 'Missing reason',
          isError: true
        };
      }

      const pageUrl = ctx.pageContext.url.trim();
      if (!pageUrl || !isHttpUrl(pageUrl)) {
        return {
          content: 'Error: Open an http or https page of the site first.',
          summary: 'No http(s) page open',
          isError: true
        };
      }

      // Refuse on built-in forums (checking both PageContext.siteId and SiteRegistry.recognize).
      let isBuiltInForum = Boolean(ctx.pageContext.siteId);
      if (!isBuiltInForum) {
        try {
          const parsedUrl = new URL(pageUrl);
          const recognized = ctx.sites.recognize(parsedUrl, buildMinimalFacts(pageUrl, ctx.pageContext.title));
          if (recognized) {
            isBuiltInForum = true;
          }
        } catch {
          // Ignore URL parse error.
        }
      }
      if (isBuiltInForum) {
        return {
          content: 'Error: This site already has a built-in forum adapter.',
          summary: 'Built-in forum',
          isError: true
        };
      }

      const host = normalizeSiteHost(pageUrl);
      if (!host) {
        return {
          content: 'Error: Open an http or https page of the site first.',
          summary: 'Invalid site host',
          isError: true
        };
      }

      const report = await reportLearningOutcome({
        host,
        slot,
        outcome,
        reason,
        taskId: ctx.taskId
      });

      if (!report.ok) {
        return {
          content: `Error: ${report.error}`,
          summary: report.summary,
          isError: true
        };
      }

      return {
        content: stableSerializeToolValue({
          host: report.host,
          slot: report.slot,
          outcome: report.outcome,
          status: report.status
        }),
        summary: `${report.slot}: ${report.outcome}`,
        touchedUrls: [pageUrl]
      };
    }
  };

  return {
    id: 'page_tools',
    handlers: [pageToolsListHandler, pageToolCallHandler, siteLearningReportHandler]
  };
}
