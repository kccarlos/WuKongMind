// M4 Integration Facade (`registerM4Extensions`) wiring M4a Userscripts + M4b WebMCP & Site Learning
// onto ToolRegistry and exposing clean lifecycle hooks & message routes for background.ts.
// Layer: background (ZERO DOM globals, ZERO .then() chains, strict MV3 compliance).

import type { ProviderRegistry } from '@/services/ai/provider-registry';
import { type ConfigStore, SYNC_KEYS } from '@/services/storage/config-store';
import type { WukongDatabase } from '@/services/storage/db';
import type { WorkspaceStore } from '@/services/storage/workspace-store';
import { normalizeSiteHost } from '@/shared/permissions';
import { matchesUrlRules } from '@/shared/scripts';
import { type KnownCookie, TOOL_NOTES } from '@/shared/tools/untrusted-content';
import type { AuditLogEntry, BroadcastEvent, PageContext, PageStateSnapshot, SiteToolSlot, SpaNavigationEvent } from '@/shared/types';
import { SITE_TOOL_SLOTS } from '@/shared/types';
import type { PageContextScriptSummary } from './agent-loop';
import type { MessageRouteMap } from './message-router';
import { type SaveScriptInput, ScriptManager, type ScriptManagerChromeApi, type UpdateScriptInput } from './script-manager';
import { SiteLearningService } from './site-learning';
import type { ToolHandler, ToolRegistry } from './tool-registry';
import { createPageToolsGroup, type PageToolChromeApi, PageToolClient, type PageToolClientLike } from './tools/page-tools';
import { createScriptToolsGroup, type ScriptToolsDeps } from './tools/script-tools';

export interface M4WiringDeps {
  readonly db: WukongDatabase;
  readonly configStore: ConfigStore;
  readonly toolRegistry: ToolRegistry;
  readonly providers?: ProviderRegistry;
  readonly workspace?: WorkspaceStore;
  readonly chrome?: ScriptManagerChromeApi & PageToolChromeApi;
  readonly fetchImpl?: typeof fetch;
  readonly broadcast?: (event: BroadcastEvent) => Promise<void>;
  readonly recordAudit?: (entry: AuditLogEntry) => Promise<void>;
  readonly collectKnownSecrets?: () => readonly string[];
  /** Known secrets once the background's load settles; throws when they cannot be read. */
  readonly waitForKnownSecrets?: () => Promise<readonly string[]>;
  readonly collectKnownCookies?: (hosts: readonly string[]) => Promise<readonly KnownCookie[]>;
  readonly captureSnapshot?: (tabId: number) => Promise<PageStateSnapshot | null>;
  readonly getRepairTarget?: ScriptToolsDeps['getRepairTarget'];
  readonly requestApproval?: ScriptToolsDeps['requestApproval'];
  readonly now?: () => number;
  // Optional pre-constructed overrides for testing:
  readonly scriptManager?: ScriptManager;
  readonly siteLearningService?: SiteLearningService;
  readonly pageToolClient?: PageToolClientLike;
}

export type RegisterM4ExtensionsDeps = M4WiringDeps;

export interface TaskM4ContextEnrichment {
  readonly siteReadingStateLines?: readonly string[];
  readonly matchingScripts?: readonly PageContextScriptSummary[];
  readonly hasSiteNotes?: boolean;
  readonly pageToolsSummary?: { readonly siteCount: number; readonly scriptCount: number };
}

export interface M4ExtensionsHandle {
  readonly scriptManager: ScriptManager;
  readonly siteLearningService: SiteLearningService;
  readonly pageToolClient: PageToolClientLike;

  // MV3 event & background lifecycle hooks:
  readonly handleUserScriptMessage: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void
  ) => boolean;
  restoreRegisteredScripts(): Promise<{ restored: number; available: boolean }>;
  handleAlarm(alarm: { name?: string }): Promise<boolean>;
  handleSpaNavigation(tabId: number, payload: SpaNavigationEvent): Promise<{ executedScriptIds: string[] }>;
  syncKillSwitch(enabled: boolean): Promise<void>;
  handleStorageChanged(changes: Record<string, unknown>, areaName: string): Promise<void>;
  countMatchingScripts(url: string): Promise<number>;

  // PageContext & TaskService `<page_context>` enrichment hooks:
  enrichPageContext(baseContext: PageContext, tabId?: number): Promise<PageContext>;
  buildTaskM4Context(pageContext: PageContext, tabId?: number): Promise<TaskM4ContextEnrichment>;

  // Wraps `network_log` & `run_js` on toolRegistry with pre-execution 4-probe learning cap guard (idempotent):
  installExplorationCapGuards(): void;

  // End-of-run lifecycle hook (tracks repair_3 auto-disable + cleans up per-run learning state):
  finishRun(taskId: string): Promise<{ disabledScriptIds: string[] }>;

  // Drop-in MessageRouteMap for createMessageRouter({ ...m4.routes }):
  readonly routes: MessageRouteMap;

  // Cleanup for tests:
  dispose(): void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function makeCodedError(message: string, code: string): Error {
  const err = new Error(message);
  (err as { code?: string }).code = code;
  return err;
}

function readPayload(request: unknown): Record<string, unknown> {
  if (!isPlainRecord(request)) {
    return {};
  }
  const payload = request.payload;
  return isPlainRecord(payload) ? payload : {};
}

function requireNonEmptyString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw makeCodedError(`Missing required string field '${key}'.`, 'INVALID_ARGUMENT');
  }
  return val.trim();
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function optionalNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function optionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key];
  return typeof val === 'boolean' ? val : undefined;
}

const CAP_GUARDED_SYMBOL = Symbol.for('wukongmind.learningCapGuarded.v1');

function wrapHandlerWithLearningCap(handler: ToolHandler, siteLearningService: SiteLearningService): ToolHandler {
  if ((handler as unknown as Record<PropertyKey, unknown>)[CAP_GUARDED_SYMBOL]) {
    return handler;
  }
  const wrapped: ToolHandler = {
    ...handler,
    async execute(args, ctx) {
      const cap = await siteLearningService.evaluatePreExecutionCap(handler.name, args, ctx);
      if (cap.action === 'refuse') {
        return {
          content: cap.message,
          summary: 'Exploration limit',
          isError: true
        };
      }
      const output = await handler.execute(args, ctx);
      if (cap.action === 'nudge') {
        const existingNotes = output.notes ? [...output.notes] : [];
        if (!existingNotes.some(n => n.text.includes('stop exploring'))) {
          existingNotes.push(TOOL_NOTES.explorationNudge());
        }
        return {
          ...output,
          notes: existingNotes
        };
      }
      return output;
    }
  };
  Object.defineProperty(wrapped, CAP_GUARDED_SYMBOL, { value: true, enumerable: false });
  return wrapped;
}

/**
 * Wires M4a (`ScriptManager` + 5 script tools) and M4b (`PageToolClient` + `SiteLearningService` + 3 page/learning tools)
 * onto `deps.toolRegistry` and returns lifecycle hooks and a drop-in `MessageRouteMap`.
 */
export function registerM4Extensions(deps: M4WiringDeps): M4ExtensionsHandle {
  const now = deps.now ?? (() => Date.now());
  const collectKnownSecrets = deps.collectKnownSecrets ?? (() => []);
  const recordAudit =
    deps.recordAudit
    ?? (async (entry: AuditLogEntry) => {
      await deps.db.putRecord('auditLog', entry);
    });

  const pageToolClient: PageToolClientLike =
    deps.pageToolClient ?? new PageToolClient({ chrome: deps.chrome as PageToolChromeApi | undefined });

  let siteLearningService: SiteLearningService | undefined = deps.siteLearningService;

  const scriptManager: ScriptManager =
    deps.scriptManager
    ?? new ScriptManager({
      db: deps.db,
      configStore: deps.configStore,
      ...(deps.providers ? { providers: deps.providers } : {}),
      ...(deps.chrome ? { chrome: deps.chrome } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.broadcast ? { broadcast: deps.broadcast } : {}),
      recordAudit,
      collectKnownSecrets,
      ...(deps.waitForKnownSecrets ? { waitForKnownSecrets: deps.waitForKnownSecrets } : {}),
      ...(deps.captureSnapshot ? { captureSnapshot: deps.captureSnapshot } : {}),
      now,
      onVerifyLearnedScript: async (candidate, tabId) => {
        if (!siteLearningService) {
          return { ok: true };
        }
        return await siteLearningService.verifyLearnedScript(candidate, tabId);
      },
      onScriptDeleted: async scriptId => {
        await siteLearningService?.handleScriptDeleted(scriptId);
      }
    });

  if (!siteLearningService) {
    siteLearningService = new SiteLearningService({
      db: deps.db,
      configStore: deps.configStore,
      scriptManager,
      pageToolClient,
      ...(deps.workspace ? { workspace: deps.workspace } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      recordAudit,
      collectKnownSecrets,
      ...(deps.waitForKnownSecrets ? { waitForKnownSecrets: deps.waitForKnownSecrets } : {}),
      ...(deps.collectKnownCookies ? { collectKnownCookies: deps.collectKnownCookies } : {}),
      now
    });
  }

  const learningService = siteLearningService;

  // Register all 8 M4 tools: 5 script tools (M4a) + 3 page/learning tools (M4b)
  const scriptToolsGroup = createScriptToolsGroup({
    scriptManager,
    ...(deps.getRepairTarget ? { getRepairTarget: deps.getRepairTarget } : {}),
    ...(deps.requestApproval ? { requestApproval: deps.requestApproval } : {}),
    onVerifyLearnedScript: async (candidate, ctx) => await learningService.verifyLearnedScript(candidate, ctx.tabId, ctx)
  });

  const pageToolsGroup = createPageToolsGroup({
    pageToolClient,
    listMatchingScripts: url => scriptManager.getMatchingScripts(url),
    reportLearningOutcome: input => learningService.reportLearningOutcome(input)
  });

  deps.toolRegistry.registerGroup(scriptToolsGroup);
  deps.toolRegistry.registerGroup(pageToolsGroup);
  deps.toolRegistry.setLearnedSlotDelegate(learningService);

  const installExplorationCapGuards = (): void => {
    for (const watched of ['network_log', 'run_js'] as const) {
      const existing = deps.toolRegistry.get(watched);
      if (existing) {
        deps.toolRegistry.register(wrapHandlerWithLearningCap(existing, learningService));
      }
    }
  };
  installExplorationCapGuards();

  const syncAllShims = async (): Promise<void> => {
    await learningService.syncPersistentShims();
  };

  const finishRun = async (taskId: string): Promise<{ disabledScriptIds: string[] }> => await learningService.finishRun(taskId);

  const restoreRegisteredScripts = async (): Promise<{ restored: number; available: boolean }> => {
    const res = await scriptManager.restoreRegisteredScripts();
    await syncAllShims();
    return res;
  };

  const handleAlarm = async (alarm: { name?: string }): Promise<boolean> => await scriptManager.handleAlarm(alarm);

  const handleSpaNavigation = async (tabId: number, payload: SpaNavigationEvent): Promise<{ executedScriptIds: string[] }> =>
    await scriptManager.handleSpaNavigation(tabId, payload);

  const syncKillSwitch = async (enabled: boolean): Promise<void> => {
    await scriptManager.syncKillSwitch(enabled);
    await syncAllShims();
  };

  const handleStorageChanged = async (changes: Record<string, unknown>, areaName: string): Promise<void> => {
    if (areaName !== 'sync') {
      return;
    }
    if (!Object.hasOwn(changes, SYNC_KEYS.SAFETY)) {
      return;
    }
    const config = await deps.configStore.loadConfig();
    await scriptManager.syncKillSwitch(config.safety.browserScriptsEnabled);
    await syncAllShims();
    // The update-check alarm is no longer re-synced on every service-worker wake, so follow the toggle here.
    await scriptManager.syncUpdateCheckAlarm();
  };

  const countMatchingScripts = async (url: string): Promise<number> => await scriptManager.countMatchingScripts(url);

  const enrichPageContext = async (baseContext: PageContext, tabId?: number): Promise<PageContext> => {
    const effectiveTabId = tabId ?? baseContext.tabId;
    const url = baseContext.url.trim();
    const host = normalizeSiteHost(url || baseContext.host);

    const matchingScripts = url ? await scriptManager.getMatchingScripts(url) : [];
    const hasScriptErrors = matchingScripts.some(s => s.errors.length > 0 || Boolean(s.disabledReason));

    let hasLearnedReader = false;
    let nextKind = baseContext.kind;

    if (host && !baseContext.siteId) {
      const state = await learningService.adoptSyncedReaders(host, matchingScripts);
      if (state) {
        const activeLearnedSlots = SITE_TOOL_SLOTS.filter(slot => {
          const slotState = state.slots[slot];
          if (slotState?.status !== 'learned' || !slotState.scriptId) {
            return false;
          }
          const owner = matchingScripts.find(s => s.id === slotState.scriptId);
          return Boolean(owner?.enabled);
        });
        hasLearnedReader = activeLearnedSlots.length > 0;
        if (hasLearnedReader && url) {
          if (state.threadMatch.length > 0 && matchesUrlRules(url, state.threadMatch, [])) {
            nextKind = 'learnedThread';
          } else if (state.listMatch.length > 0 && matchesUrlRules(url, state.listMatch, [])) {
            nextKind = 'learnedList';
          }
        }
      }
    }

    let pageToolsCount: number | undefined;
    const config = await deps.configStore.loadConfig();
    if (config.safety.agentPageToolsEnabled && effectiveTabId !== undefined) {
      try {
        const snapshot = await pageToolClient.collectTools(effectiveTabId, matchingScripts, { includeLearnedSlots: false });
        pageToolsCount = snapshot.tools.length;
      } catch {
        // Tab may be restricted or detached; leave undefined.
      }
    }

    return {
      ...baseContext,
      kind: nextKind,
      matchingScriptsCount: matchingScripts.length,
      hasScriptErrors,
      hasLearnedReader,
      ...(pageToolsCount !== undefined ? { pageToolsCount } : {})
    };
  };

  const buildTaskM4Context = async (pageContext: PageContext, tabId?: number): Promise<TaskM4ContextEnrichment> => {
    const effectiveTabId = tabId ?? pageContext.tabId;
    const url = pageContext.url.trim();
    const host = normalizeSiteHost(url || pageContext.host);
    const matching = url ? await scriptManager.getMatchingScripts(url) : [];

    const matchingScripts: PageContextScriptSummary[] = matching.map(s => ({
      id: s.id,
      name: s.name,
      version: s.metadata.authorVersion ?? `v${s.version}`,
      enabled: s.enabled
    }));

    let siteReadingStateLines: string[] | undefined;
    if (host && !pageContext.siteId) {
      siteReadingStateLines = await learningService.getPageContextSiteStatus(host, null, matching);
    }

    let hasSiteNotes = false;
    if (host && deps.workspace) {
      try {
        const note = await deps.workspace.readFile(`sites/${host}/notes.md`);
        hasSiteNotes = note !== null;
      } catch {
        hasSiteNotes = false;
      }
    }

    let pageToolsSummary: { readonly siteCount: number; readonly scriptCount: number } | undefined;
    const config = await deps.configStore.loadConfig();
    if (config.safety.agentPageToolsEnabled && effectiveTabId !== undefined) {
      try {
        const snapshot = await pageToolClient.collectTools(effectiveTabId, matching, { includeLearnedSlots: false });
        pageToolsSummary = { siteCount: snapshot.siteCount, scriptCount: snapshot.scriptCount };
      } catch {
        // Ignore restricted/closed tab.
      }
    }

    return {
      ...(siteReadingStateLines ? { siteReadingStateLines } : {}),
      matchingScripts,
      hasSiteNotes,
      ...(pageToolsSummary ? { pageToolsSummary } : {})
    };
  };

  const handleUserScriptMessage = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void
  ): boolean => scriptManager.handleUserScriptMessage(message, sender, sendResponse);

  const listMenuCommandsHandler = (request: unknown) => {
    const payload = readPayload(request);
    const tabId = optionalNumber(payload, 'tabId');
    return { commands: scriptManager.listMenuCommands(tabId) };
  };

  const invokeMenuCommandHandler = async (request: unknown) => {
    const payload = readPayload(request);
    const tabId = optionalNumber(payload, 'tabId');
    if (tabId === undefined) {
      throw makeCodedError("Missing required numeric field 'tabId'.", 'INVALID_ARGUMENT');
    }
    const scriptId = requireNonEmptyString(payload, 'scriptId');
    const commandId = requireNonEmptyString(payload, 'commandId');
    const invoked = await scriptManager.invokeMenuCommand(tabId, scriptId, commandId);
    return { invoked };
  };

  const routes: MessageRouteMap = {
    // --- Existing 6 M4 actions declared in messages.ts ---
    listScripts: async request => {
      const payload = readPayload(request);
      const domain = optionalString(payload, 'domain');
      const enabledOnly = optionalBoolean(payload, 'enabledOnly');
      const scripts = await scriptManager.listScripts({
        ...(domain ? { domain } : {}),
        ...(enabledOnly !== undefined ? { enabledOnly } : {})
      });
      return {
        scripts: scripts.map(script => ({
          ...script,
          ...(script.metadata.authorVersion ? { authorVersion: script.metadata.authorVersion } : {})
        }))
      };
    },

    toggleScript: async request => {
      const payload = readPayload(request);
      const scriptId = requireNonEmptyString(payload, 'scriptId');
      const enabled = optionalBoolean(payload, 'enabled');
      if (enabled === undefined) {
        throw makeCodedError("Missing required boolean field 'enabled'.", 'INVALID_ARGUMENT');
      }
      const script = await scriptManager.toggleScript(scriptId, enabled);
      await learningService.handleScriptToggled(script);
      await syncAllShims();
      return { script };
    },

    deleteScript: async request => {
      const payload = readPayload(request);
      const scriptId = requireNonEmptyString(payload, 'scriptId');
      const res = await scriptManager.deleteScript(scriptId);
      await syncAllShims();
      return res;
    },

    importScriptUrl: async request => {
      const payload = readPayload(request);
      const url = requireNonEmptyString(payload, 'url');
      const existingScriptId = optionalString(payload, 'existingScriptId');
      const mode = optionalString(payload, 'mode');
      const confirmInstall = optionalBoolean(payload, 'confirmInstall');
      const enable = optionalBoolean(payload, 'enable');

      const preview = await scriptManager.previewUrlImport(url, {
        ...(existingScriptId ? { existingScriptId } : {})
      });
      if (mode === 'install' || confirmInstall === true) {
        const script = await scriptManager.installFromImportPreview(preview, {
          ...(enable !== undefined ? { enable } : {})
        });
        await syncAllShims();
        return { script, preview };
      }
      try {
        await deps.broadcast?.({ action: 'scriptImportRequested', url, preview });
      } catch {
        // Best-effort UI broadcast; still return preview to caller.
      }
      return { preview };
    },

    resolveScriptApproval: request => {
      const payload = readPayload(request);
      const requestId = requireNonEmptyString(payload, 'requestId');
      const approved = optionalBoolean(payload, 'approved') ?? optionalBoolean(payload, 'allow');
      if (approved === undefined) {
        throw makeCodedError("Missing required boolean field 'approved' or 'allow'.", 'INVALID_ARGUMENT');
      }
      const turnOn = optionalBoolean(payload, 'turnOn');
      const resolved = scriptManager.resolveScriptApproval(requestId, {
        approved,
        ...(turnOn !== undefined ? { turnOn } : {})
      });
      return { resolved };
    },

    spaNavigated: async (request, sender) => {
      if (sender.frameId !== undefined && sender.frameId !== 0) {
        return { ok: true, executedScriptIds: [] };
      }
      const payload = readPayload(request);
      const tabId = sender.tab?.id ?? optionalNumber(payload, 'tabId');
      if (tabId === undefined) {
        return { ok: true, executedScriptIds: [] };
      }
      const event: SpaNavigationEvent = {
        fromUrl: typeof payload.fromUrl === 'string' ? payload.fromUrl : '',
        toUrl: typeof payload.toUrl === 'string' ? payload.toUrl : (sender.url ?? ''),
        title: typeof payload.title === 'string' ? payload.title : '',
        source:
          payload.source === 'navigation'
          || payload.source === 'pushState'
          || payload.source === 'replaceState'
          || payload.source === 'popstate'
          || payload.source === 'hashchange'
            ? payload.source
            : 'pushState',
        timestamp: optionalNumber(payload, 'timestamp') ?? now()
      };
      const res = await scriptManager.handleSpaNavigation(tabId, event);
      return { ok: true, executedScriptIds: res.executedScriptIds };
    },

    // --- Additional ready-to-wire M4 script / site-inspector / tool-trial routes ---
    getScript: async request => {
      const payload = readPayload(request);
      const scriptId = requireNonEmptyString(payload, 'scriptId');
      const script = await scriptManager.getScript(scriptId);
      if (!script) {
        return { script: null, versions: [], aiUsage: null };
      }
      const versions = await scriptManager.listVersions(scriptId);
      const aiUsage = scriptManager.getScriptAiUsageToday(scriptId);
      return { script, versions, aiUsage };
    },

    saveScript: async request => {
      const payload = readPayload(request);
      const script = await scriptManager.saveScript(payload as unknown as SaveScriptInput);
      await syncAllShims();
      return { script };
    },

    updateScript: async request => {
      const payload = readPayload(request);
      const scriptId = requireNonEmptyString(payload, 'scriptId');
      const { scriptId: _omit, ...patch } = payload;
      const script = await scriptManager.updateScript(scriptId, patch as unknown as UpdateScriptInput);
      await syncAllShims();
      return { script };
    },

    rollbackScript: async request => {
      const payload = readPayload(request);
      const scriptId = requireNonEmptyString(payload, 'scriptId');
      const targetVersion = optionalNumber(payload, 'targetVersion');
      if (targetVersion === undefined) {
        throw makeCodedError("Missing required numeric field 'targetVersion'.", 'INVALID_ARGUMENT');
      }
      const script = await scriptManager.rollbackScript(scriptId, Math.trunc(targetVersion));
      await syncAllShims();
      return { script };
    },

    undoDeleteScript: async request => {
      const payload = readPayload(request);
      const undoToken = requireNonEmptyString(payload, 'undoToken');
      const script = await scriptManager.undoDelete(undoToken);
      await syncAllShims();
      return { script };
    },

    clearScriptErrors: async request => {
      const payload = readPayload(request);
      const scriptId = requireNonEmptyString(payload, 'scriptId');
      const script = await scriptManager.clearErrors(scriptId);
      return { script };
    },

    previewScriptImport: async request => {
      const payload = readPayload(request);
      const url = requireNonEmptyString(payload, 'url');
      const existingScriptId = optionalString(payload, 'existingScriptId');
      const preview = await scriptManager.previewUrlImport(url, {
        ...(existingScriptId ? { existingScriptId } : {})
      });
      return { preview };
    },

    confirmScriptImport: async request => {
      const payload = readPayload(request);
      const url = requireNonEmptyString(payload, 'url');
      const existingScriptId = optionalString(payload, 'existingScriptId');
      const enable = optionalBoolean(payload, 'enable');
      const preview = await scriptManager.previewUrlImport(url, {
        ...(existingScriptId ? { existingScriptId } : {})
      });
      const script = await scriptManager.installFromImportPreview(preview, {
        ...(enable !== undefined ? { enable } : {})
      });
      await syncAllShims();
      return { script, preview };
    },

    checkScriptUpdates: async () => {
      const updates = await scriptManager.checkForUpdates();
      return { updates };
    },

    clearScriptAiCache: async request => {
      const payload = readPayload(request);
      const scriptId = requireNonEmptyString(payload, 'scriptId');
      const cleared = await scriptManager.clearScriptAiCache(scriptId);
      return { cleared };
    },

    getScriptMenuCommands: listMenuCommandsHandler,
    listMenuCommands: listMenuCommandsHandler,
    invokeScriptMenuCommand: invokeMenuCommandHandler,
    invokeMenuCommand: invokeMenuCommandHandler,

    buildScriptRepairContext: async request => {
      const payload = readPayload(request);
      const scriptId = requireNonEmptyString(payload, 'scriptId');
      const currentPageUrl = optionalString(payload, 'currentPageUrl');
      const repairContext = await scriptManager.buildRepairContext(scriptId, currentPageUrl);
      return { repairContext };
    },

    listPendingScriptApprovals: () => ({ approvals: scriptManager.listPendingApprovals() }),

    getSiteInspector: async request => {
      const payload = readPayload(request);
      const tabId = optionalNumber(payload, 'tabId');
      let rawHost = optionalString(payload, 'host') ?? optionalString(payload, 'url');
      if (!rawHost && tabId !== undefined) {
        const meta = await pageToolClient.getTabMeta(tabId);
        rawHost = meta.url;
      }
      if (!rawHost) {
        throw makeCodedError("Missing required 'host', 'url', or 'tabId'.", 'INVALID_ARGUMENT');
      }
      const inspector = await learningService.getSiteInspector(rawHost, tabId);
      return inspector;
    },

    listSiteStates: async () => {
      const sites = await learningService.listSiteStates();
      return { sites };
    },

    forgetSite: async request => {
      const payload = readPayload(request);
      const rawHost = optionalString(payload, 'host') ?? optionalString(payload, 'url');
      if (!rawHost) {
        throw makeCodedError("Missing required 'host' or 'url'.", 'INVALID_ARGUMENT');
      }
      return await learningService.forgetSite(rawHost);
    },

    listPageTools: async request => {
      const payload = readPayload(request);
      const tabId = optionalNumber(payload, 'tabId');
      if (tabId === undefined) {
        throw makeCodedError("Missing required numeric field 'tabId'.", 'INVALID_ARGUMENT');
      }
      const meta = await pageToolClient.getTabMeta(tabId);
      const scripts = meta.url ? await scriptManager.getMatchingScripts(meta.url) : [];
      const snapshot = await pageToolClient.collectTools(tabId, scripts, { includeLearnedSlots: true });
      return snapshot;
    },

    runToolTrial: async request => {
      const payload = readPayload(request);
      const tabId = optionalNumber(payload, 'tabId');
      const toolName = requireNonEmptyString(payload, 'toolName');
      const host = optionalString(payload, 'host');
      const pageUrl = optionalString(payload, 'url') ?? optionalString(payload, 'pageUrl');
      const rawArgs = isPlainRecord(payload.arguments) ? payload.arguments : {};
      const rawCheckShape = payload.checkShape;
      const checkShape: SiteToolSlot | boolean | undefined =
        typeof rawCheckShape === 'boolean'
          ? rawCheckShape
          : typeof rawCheckShape === 'string' && SITE_TOOL_SLOTS.includes(rawCheckShape as SiteToolSlot)
            ? (rawCheckShape as SiteToolSlot)
            : undefined;

      return await learningService.runToolTrial({
        ...(tabId !== undefined ? { tabId } : {}),
        ...(host ? { host } : {}),
        ...(pageUrl ? { pageUrl } : {}),
        toolName,
        arguments: rawArgs,
        ...(checkShape !== undefined ? { checkShape } : {})
      });
    }
  };

  const dispose = (): void => {
    deps.toolRegistry.unregisterGroup('scripts');
    deps.toolRegistry.unregisterGroup('page_tools');
    if (deps.toolRegistry.getLearnedSlotDelegate() === learningService) {
      deps.toolRegistry.setLearnedSlotDelegate(undefined);
    }
  };

  return {
    scriptManager,
    siteLearningService: learningService,
    pageToolClient,
    handleUserScriptMessage,
    restoreRegisteredScripts,
    handleAlarm,
    handleSpaNavigation,
    syncKillSwitch,
    handleStorageChanged,
    countMatchingScripts,
    enrichPageContext,
    buildTaskM4Context,
    installExplorationCapGuards,
    finishRun,
    routes,
    dispose
  };
}
