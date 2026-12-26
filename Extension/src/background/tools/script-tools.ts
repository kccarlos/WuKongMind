// M4a Script Agent Tools (`script_save`, `script_list`, `script_read`, `script_update`, `script_delete`).
// Layer: background (ZERO DOM globals, ZERO .then() chains).

import {
  buildScriptWorldId,
  createEmptyMetadata,
  isBroadEverySiteRule,
  KNOWN_UNSUPPORTED_GM_GRANTS,
  parseMatchPattern,
  replaceMetadataLines,
  type ScriptApprovalDecision,
  type ScriptRepairTarget,
  SUPPORTED_GM_GRANTS,
  serializeUserScript,
  validateConnectHostEntry
} from '@/shared/scripts';
import { USER_SCRIPTS_REQUIRED_SUMMARY } from '@/shared/permissions';
import { blockedSiteOfScript, siteBlockedReason } from '@/shared/tools/action-class';
import { buildPageFeedbackNotes, prefixSummaryWithPageFeedback } from '@/shared/tools/page-feedback';
import { getBuiltInToolDefinition, stableSerializeToolValue } from '@/shared/tools/tool-definitions';
import { createToolNote } from '@/shared/tools/untrusted-content';
import type {
  ScriptApprovalRequest,
  ScriptExecutionEnvironment,
  ScriptInjectionTime,
  SiteToolSlot,
  ToolDefinition,
  ToolNote,
  UserScriptRecord
} from '@/shared/types';
import type { LearnedScriptVerificationOutcome, ScriptManager } from '../script-manager';
import {
  TOOL_DECLINED_MESSAGE,
  type ToolExecutionContext,
  type ToolGroupRegistration,
  type ToolHandler,
  type ToolHandlerOutput
} from '../tool-registry';
import { isAbortLikeError } from './page-bridge-client';

export const SCRIPT_TOOL_MAX_ARG_BYTES = 512 * 1024; // 512 KiB

const VALID_SITE_SLOTS = new Set<SiteToolSlot>(['read_topic', 'list_latest', 'search_forum']);

export interface ScriptToolsDeps {
  readonly scriptManager: ScriptManager;
  readonly getRepairTarget?: (ctx: ToolExecutionContext) => ScriptRepairTarget | null | undefined;
  readonly requestApproval?: (
    request: Omit<ScriptApprovalRequest, 'requestId'>,
    ctx: ToolExecutionContext
  ) => Promise<ScriptApprovalDecision>;
  readonly onVerifyLearnedScript?: (candidate: UserScriptRecord, ctx: ToolExecutionContext) => Promise<LearnedScriptVerificationOutcome>;
}

function requireBuiltInDefinition(name: string): ToolDefinition {
  const def = getBuiltInToolDefinition(name);
  if (!def) {
    throw new Error(`Missing built-in tool definition for '${name}'.`);
  }
  return def;
}

function readOptionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  return typeof val === 'string' ? val : undefined;
}

function readOptionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  return typeof val === 'boolean' ? val : undefined;
}

function readOptionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const val = args[key];
  if (!Array.isArray(val)) {
    return undefined;
  }
  return val.filter((item): item is string => typeof item === 'string');
}

function parseSiteSlots(raw: readonly string[] | undefined): SiteToolSlot[] | undefined {
  if (!raw) {
    return undefined;
  }
  const out: SiteToolSlot[] = [];
  const seen = new Set<SiteToolSlot>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (!VALID_SITE_SLOTS.has(trimmed as SiteToolSlot)) {
      throw new Error(`Unsupported learned site slot "${item}". Expected one of: read_topic, list_latest, search_forum.`);
    }
    const slot = trimmed as SiteToolSlot;
    if (!seen.has(slot)) {
      seen.add(slot);
      out.push(slot);
    }
  }
  return out;
}

function validateScriptParameters(input: {
  matchRules?: readonly string[];
  grants?: readonly string[];
  connectHosts?: readonly string[];
}): { matchRules?: string[]; grants?: string[]; unsupportedGrants?: string[]; connectHosts?: string[] } {
  let matchRules: string[] | undefined;
  if (input.matchRules !== undefined) {
    matchRules = input.matchRules.map(r => r.trim()).filter(Boolean);
    if (matchRules.length === 0) {
      throw new Error('At least one valid @match rule is required.');
    }
    for (const rule of matchRules) {
      parseMatchPattern(rule);
    }
  }

  let grants: string[] | undefined;
  let unsupportedGrants: string[] | undefined;
  if (input.grants !== undefined) {
    grants = [];
    unsupportedGrants = [];
    const seen = new Set<string>();
    for (const raw of input.grants) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.toLowerCase() === 'none') {
        continue;
      }
      const isSupported = SUPPORTED_GM_GRANTS.has(trimmed);
      const isKnownUnsupported = KNOWN_UNSUPPORTED_GM_GRANTS.has(trimmed);
      if (!isSupported && !isKnownUnsupported) {
        throw new Error(`${trimmed} is not supported in WukongMind`);
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        grants.push(trimmed);
        if (!isSupported) {
          unsupportedGrants.push(trimmed);
        }
      }
    }
  }

  let connectHosts: string[] | undefined;
  if (input.connectHosts !== undefined) {
    connectHosts = [];
    const seen = new Set<string>();
    for (const raw of input.connectHosts) {
      const validated = validateConnectHostEntry(raw);
      if (!validated) {
        throw new Error(`Invalid @connect host "${raw}".`);
      }
      if (!seen.has(validated)) {
        seen.add(validated);
        connectHosts.push(validated);
      }
    }
  }

  return { matchRules, grants, unsupportedGrants, connectHosts };
}

function buildApprovalWarnings(candidate: {
  matchRules: readonly string[];
  grants: readonly string[];
  connectHosts: readonly string[];
  environment: ScriptExecutionEnvironment;
}): string[] {
  const warnings: string[] = [];
  if (candidate.matchRules.some(isBroadEverySiteRule)) {
    warnings.push('Every site');
  }
  if (candidate.connectHosts.includes('*')) {
    warnings.push('Sends requests to any site');
  }
  if (candidate.grants.includes('GM_ai')) {
    warnings.push('Sends text from the page to your Scripts model');
  }
  if (candidate.environment === 'page') {
    warnings.push("Runs in the page's JavaScript world");
  }
  return warnings;
}

async function ensureUserScriptsReady(
  scriptManager: ScriptManager,
  ctx: ToolExecutionContext
): Promise<{ ok: true } | { ok: false; output: ToolHandlerOutput }> {
  if (!ctx.config.safety.browserScriptsEnabled) {
    const msg = 'Error: Browser scripts are currently turned off in Settings.';
    return { ok: false, output: { content: msg, summary: 'Browser scripts disabled', isError: true } };
  }
  const availability = await scriptManager.checkUserScriptsAvailable();
  if (!availability.available) {
    const msg = `Error: Chrome "Allow User Scripts" is disabled. Open ${availability.settingsUrl} and enable "Allow User Scripts" for WukongMind.`;
    return { ok: false, output: { content: msg, summary: USER_SCRIPTS_REQUIRED_SUMMARY, isError: true } };
  }
  return { ok: true };
}

async function askScriptApproval(
  deps: ScriptToolsDeps,
  request: Omit<ScriptApprovalRequest, 'requestId'>,
  ctx: ToolExecutionContext
): Promise<ScriptApprovalDecision> {
  if (deps.requestApproval) {
    return deps.requestApproval(request, ctx);
  }
  return deps.scriptManager.requestScriptApproval(request, {
    signal: ctx.signal,
    broadcast: ctx.broadcast,
    taskId: ctx.taskId
  });
}

async function runLearnedVerifier(
  deps: ScriptToolsDeps,
  candidate: UserScriptRecord,
  ctx: ToolExecutionContext
): Promise<LearnedScriptVerificationOutcome | null> {
  if (candidate.metadata.provides.length === 0) {
    return null;
  }
  if (deps.onVerifyLearnedScript) {
    return deps.onVerifyLearnedScript(candidate, ctx);
  }
  return deps.scriptManager.runLearnedScriptVerifierHook(candidate, ctx.tabId);
}

/** Creates the M4a `scripts` tool group registering all 5 script agent tools. */
export function createScriptToolsGroup(deps: ScriptToolsDeps): ToolGroupRegistration {
  const { scriptManager } = deps;

  const scriptSaveHandler: ToolHandler = {
    name: 'script_save',
    group: 'scripts',
    surface: 'text',
    definition: requireBuiltInDefinition('script_save'),
    ownsWriteConfirmation: true,
    maxArgumentBytes: SCRIPT_TOOL_MAX_ARG_BYTES,
    isVisible: ctx => ctx.browserScriptsEnabled,
    async execute(args, ctx): Promise<ToolHandlerOutput> {
      try {
        const ready = await ensureUserScriptsReady(scriptManager, ctx);
        if (!ready.ok) {
          return ready.output;
        }

        const name = (readOptionalString(args, 'name') ?? '').trim();
        if (!name) {
          return { content: 'Error: Script name cannot be empty.', summary: 'Invalid script name', isError: true };
        }
        const js = readOptionalString(args, 'js') ?? '';
        const css = readOptionalString(args, 'css') ?? '';
        if (!js.trim() && !css.trim()) {
          return {
            content: 'Error: Script must contain non-empty JavaScript or CSS.',
            summary: 'Empty script body',
            isError: true
          };
        }

        const rawMatchRules = readOptionalStringArray(args, 'match_rules') ?? [];
        const rawGrants = readOptionalStringArray(args, 'grants');
        const rawConnect = readOptionalStringArray(args, 'connect');
        const injectionTime = (readOptionalString(args, 'injection_time') ?? 'document-end') as ScriptInjectionTime;
        const environment = (readOptionalString(args, 'environment') ?? 'isolated') as ScriptExecutionEnvironment;
        const confirmChange = readOptionalBoolean(args, 'confirm_change') ?? false;
        const provides = parseSiteSlots(readOptionalStringArray(args, 'provides')) ?? [];
        const parseMatchList = (key: string): string[] | undefined => {
          if (!Object.hasOwn(args, key) || args[key] === undefined) {
            return undefined;
          }
          const rawVal = args[key];
          if (Array.isArray(rawVal)) {
            return rawVal
              .filter((v): v is string => typeof v === 'string')
              .map(v => v.trim())
              .filter(Boolean);
          }
          if (typeof rawVal === 'string') {
            return rawVal
              .split(/\r?\n/)
              .map(v => v.trim())
              .filter(Boolean);
          }
          return undefined;
        };
        const threadMatches = parseMatchList('thread_match') ?? [];
        const listMatches = parseMatchList('list_match') ?? [];
        const testUrls = readOptionalStringArray(args, 'test_urls') ?? [];

        const validated = validateScriptParameters({
          matchRules: rawMatchRules,
          grants: rawGrants,
          connectHosts: rawConnect
        });
        const matchRules = validated.matchRules ?? [];
        const grants = validated.grants ?? [];
        const unsupportedGrants = validated.unsupportedGrants ?? [];
        const connectHosts = validated.connectHosts ?? [];

        const nowIso = new Date().toISOString();
        const draftSlug =
          name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 24) || 'script';
        const draftSuffix =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID().slice(0, 8)
            : Math.random().toString(36).slice(2, 10);
        const draftId = `draft-${draftSlug}-${draftSuffix}`;
        let draftLines = replaceMetadataLines([], '@grant', grants);
        if (connectHosts.length > 0) {
          draftLines = replaceMetadataLines(draftLines, '@connect', connectHosts);
        }
        if (provides.length > 0) {
          draftLines = replaceMetadataLines(draftLines, '@wukong-provides', [provides.join(' ')]);
        }
        if (threadMatches.length > 0) {
          draftLines = replaceMetadataLines(draftLines, '@wukong-thread-match', threadMatches);
        }
        if (listMatches.length > 0) {
          draftLines = replaceMetadataLines(draftLines, '@wukong-list-match', listMatches);
        }
        if (testUrls.length > 0) {
          draftLines = replaceMetadataLines(draftLines, '@wukong-test-url', testUrls);
        }

        let desiredEnabled = true;
        if (ctx.writeDecision !== 'go') {
          const decision = await askScriptApproval(
            deps,
            {
              mode: 'save',
              name,
              matchRules,
              grants,
              connectHosts,
              unsupportedGrants,
              provides,
              js,
              css,
              warnings: buildApprovalWarnings({ matchRules, grants, connectHosts, environment })
            },
            ctx
          );
          if (!decision.approved) {
            return { content: TOOL_DECLINED_MESSAGE, summary: TOOL_DECLINED_MESSAGE, isError: true, declined: true };
          }
          if (decision.turnOn === false) {
            desiredEnabled = false;
          }
        }

        const draftRecord: UserScriptRecord = {
          id: draftId,
          worldId: buildScriptWorldId(draftId),
          name,
          matchRules,
          js,
          css,
          injectionTime,
          environment,
          enabled: desiredEnabled,
          consecutiveLoadErrors: 0,
          source: { kind: 'agent' },
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          metadata: createEmptyMetadata({
            lines: draftLines,
            grants,
            connectHosts,
            provides,
            threadMatches,
            listMatches,
            testUrls
          }),
          errors: []
        };

        await ctx.noteStarted?.();
        // Optional M4b learned-script verifier hook
        const notes: ToolNote[] = [];
        const learnedOutcome = await runLearnedVerifier(deps, draftRecord, ctx);
        if (learnedOutcome && !learnedOutcome.ok) {
          return {
            content: `Error: ${learnedOutcome.error ?? 'Learned site reader verification failed.'}`,
            summary: 'Learned reader check failed',
            isError: true
          };
        }
        if (learnedOutcome?.notes) {
          for (const n of learnedOutcome.notes) {
            notes.push(createToolNote(n));
          }
        }

        // Verify-before-save on current tab when enabled
        const beforeSnap = ctx.capturePageSnapshot ? await ctx.capturePageSnapshot() : undefined;
        const verification = await scriptManager.verifyScriptOnTab(draftRecord, {
          tabId: ctx.tabId,
          confirmChange,
          beforeSnapshot: beforeSnap,
          signal: ctx.signal
        });
        if (verification.blocked) {
          return {
            content: `Error: ${verification.blockedReason ?? 'Script verification failed.'}`,
            summary: verification.blockedByRuntimeError ? 'Script runtime error' : 'Page layout warning',
            isError: true,
            ...(verification.pageFeedback ? { pageFeedback: verification.pageFeedback } : {})
          };
        }

        const saved = await scriptManager.saveScript({
          name,
          matchRules,
          js,
          css,
          injectionTime,
          environment,
          enabled: desiredEnabled,
          grants,
          connectHosts,
          provides,
          threadMatches,
          listMatches,
          testUrls,
          source: { kind: 'agent' },
          origin: { kind: 'saved-by-agent' }
        });

        if (verification.serviceFailure) {
          await scriptManager.recordRuntimeError({
            scriptId: saved.id,
            kind: 'service',
            message: verification.serviceFailure,
            afterLoad: true,
            url: ctx.pageContext.url
          });
        }

        if (verification.pageFeedback) {
          notes.push(...buildPageFeedbackNotes(verification.pageFeedback));
        }

        const payload = {
          script_id: saved.id,
          name: saved.name,
          version: saved.version,
          match_rules: saved.matchRules,
          injection_time: saved.injectionTime,
          environment: saved.environment,
          grants: saved.metadata.grants,
          connect: saved.metadata.connectHosts,
          enabled: saved.enabled,
          ...(saved.metadata.provides.length > 0 ? { provides: saved.metadata.provides } : {}),
          applied_to_current_page: verification.appliedToCurrentPage,
          verified: verification.verified,
          ...(verification.verificationNote ? { verification_note: verification.verificationNote } : {})
        };

        const baseSummary = `Saved script "${saved.name}" (v${saved.version})`;
        return {
          content: stableSerializeToolValue(payload),
          summary: verification.pageFeedback ? prefixSummaryWithPageFeedback(baseSummary, verification.pageFeedback) : baseSummary,
          ...(notes.length > 0 ? { notes } : {}),
          ...(verification.pageFeedback ? { pageFeedback: verification.pageFeedback } : {})
        };
      } catch (err: unknown) {
        if (isAbortLikeError(err, ctx.signal)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return { content: `Error: ${msg}`, summary: 'Failed to save script', isError: true };
      }
    }
  };

  const scriptListHandler: ToolHandler = {
    name: 'script_list',
    group: 'scripts',
    surface: 'text',
    definition: requireBuiltInDefinition('script_list'),
    isVisible: ctx => ctx.browserScriptsEnabled,
    async execute(args, ctx): Promise<ToolHandlerOutput> {
      try {
        const domain = readOptionalString(args, 'domain')?.trim();
        const scripts = await scriptManager.listScripts(domain ? { domain } : undefined);
        const payload = {
          global_enabled: ctx.config.safety.browserScriptsEnabled,
          count: scripts.length,
          ...(domain ? { domain } : {}),
          scripts: scripts.map(s => ({
            script_id: s.id,
            name: s.name,
            match_rules: s.matchRules,
            enabled: s.enabled,
            version: s.version,
            injection_time: s.injectionTime,
            environment: s.environment,
            source: s.source.kind,
            has_js: s.js.trim().length > 0,
            has_css: s.css.trim().length > 0,
            grants: s.metadata.grants,
            provides: s.metadata.provides,
            ...(s.errors[0] ? { error: s.errors[0].message } : {}),
            ...(s.disabledReason ? { disabled_reason: s.disabledReason } : {})
          }))
        };
        return {
          content: stableSerializeToolValue(payload),
          summary: `Listed ${scripts.length} script${scripts.length === 1 ? '' : 's'}${domain ? ` for ${domain}` : ''}`
        };
      } catch (err: unknown) {
        if (isAbortLikeError(err, ctx.signal)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return { content: `Error: ${msg}`, summary: 'Failed to list scripts', isError: true };
      }
    }
  };

  const scriptReadHandler: ToolHandler = {
    name: 'script_read',
    group: 'scripts',
    surface: 'text',
    definition: requireBuiltInDefinition('script_read'),
    isVisible: ctx => ctx.browserScriptsEnabled,
    async execute(args, ctx): Promise<ToolHandlerOutput> {
      try {
        const scriptId = (readOptionalString(args, 'script_id') ?? '').trim();
        const record = await scriptManager.getScript(scriptId);
        if (!record) {
          return { content: `Error: Script "${scriptId}" not found.`, summary: 'Script not found', isError: true };
        }
        const versions = await scriptManager.listVersions(scriptId);
        const userScriptText = serializeUserScript(record, { includeWukongHeaders: true });

        // Explicitly omit any internal secrets / rpcNonce!
        const payload = {
          script_id: record.id,
          name: record.name,
          match_rules: record.matchRules,
          js: record.js,
          css: record.css,
          injection_time: record.injectionTime,
          environment: record.environment,
          enabled: record.enabled,
          version: record.version,
          grants: record.metadata.grants,
          connect: record.metadata.connectHosts,
          provides: record.metadata.provides,
          ...(record.metadata.threadMatches.length > 0 ? { thread_match: record.metadata.threadMatches[0] } : {}),
          ...(record.metadata.listMatches.length > 0 ? { list_match: record.metadata.listMatches[0] } : {}),
          test_urls: record.metadata.testUrls,
          source: record.source.kind,
          versions: versions.map(v => ({ version: v.version, saved_at: v.savedAt, origin: v.origin?.kind ?? null })),
          user_script: userScriptText,
          ...(record.source.kind === 'agent' && record.source.userPrompt ? { user_prompt: record.source.userPrompt } : {}),
          ...(record.errors[0] ? { error: record.errors[0] } : {}),
          ...(record.disabledReason ? { disabled_reason: record.disabledReason } : {})
        };

        return {
          content: stableSerializeToolValue(payload),
          summary: `Read script "${record.name}" (v${record.version})`
        };
      } catch (err: unknown) {
        if (isAbortLikeError(err, ctx.signal)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return { content: `Error: ${msg}`, summary: 'Failed to read script', isError: true };
      }
    }
  };

  const scriptUpdateHandler: ToolHandler = {
    name: 'script_update',
    group: 'scripts',
    surface: 'text',
    definition: requireBuiltInDefinition('script_update'),
    ownsWriteConfirmation: true,
    maxArgumentBytes: SCRIPT_TOOL_MAX_ARG_BYTES,
    isVisible: ctx => ctx.browserScriptsEnabled,
    async execute(args, ctx): Promise<ToolHandlerOutput> {
      try {
        const ready = await ensureUserScriptsReady(scriptManager, ctx);
        if (!ready.ok) {
          return ready.output;
        }

        const scriptId = (readOptionalString(args, 'script_id') ?? '').trim();
        const existing = await scriptManager.getScript(scriptId);
        if (!existing) {
          return { content: `Error: Script "${scriptId}" not found.`, summary: 'Script not found', isError: true };
        }
        // The registry sees only the new arguments; the script may already run on or connect to a blocked site.
        const blocked = blockedSiteOfScript([...existing.matchRules, ...existing.metadata.connectHosts], ctx.limits.siteRules);
        if (blocked !== undefined) {
          return { content: `Error: ${siteBlockedReason(blocked)}`, summary: `Blocked on ${blocked}`, isError: true };
        }

        const name = readOptionalString(args, 'name');
        const js = readOptionalString(args, 'js');
        const css = readOptionalString(args, 'css');
        const injectionTime = readOptionalString(args, 'injection_time') as ScriptInjectionTime | undefined;
        const environment = readOptionalString(args, 'environment') as ScriptExecutionEnvironment | undefined;
        const enabled = readOptionalBoolean(args, 'enabled');
        const confirmChange = readOptionalBoolean(args, 'confirm_change') ?? false;
        const rawMatchRules = readOptionalStringArray(args, 'match_rules');
        const rawGrants = readOptionalStringArray(args, 'grants');
        const rawConnect = readOptionalStringArray(args, 'connect');
        const provides = parseSiteSlots(readOptionalStringArray(args, 'provides'));
        const parseUpdateMatchList = (key: string): string[] | undefined => {
          if (!Object.hasOwn(args, key) || args[key] === undefined) {
            return undefined;
          }
          const rawVal = args[key];
          if (Array.isArray(rawVal)) {
            return rawVal
              .filter((v): v is string => typeof v === 'string')
              .map(v => v.trim())
              .filter(Boolean);
          }
          if (typeof rawVal === 'string') {
            return rawVal
              .split(/\r?\n/)
              .map(v => v.trim())
              .filter(Boolean);
          }
          return undefined;
        };
        const threadMatches = parseUpdateMatchList('thread_match');
        const listMatches = parseUpdateMatchList('list_match');
        const testUrls = readOptionalStringArray(args, 'test_urls');

        const hasMutableField =
          name !== undefined
          || js !== undefined
          || css !== undefined
          || injectionTime !== undefined
          || environment !== undefined
          || enabled !== undefined
          || rawMatchRules !== undefined
          || rawGrants !== undefined
          || rawConnect !== undefined
          || provides !== undefined
          || threadMatches !== undefined
          || listMatches !== undefined
          || testUrls !== undefined;
        if (!hasMutableField) {
          return {
            content: 'Error: script_update requires at least one field to update.',
            summary: 'No update fields',
            isError: true
          };
        }

        // Learned-reader user-disabled guard: cannot silently re-enable a manually disabled learned reader
        if (existing.metadata.provides.length > 0 && !existing.enabled && !existing.disabledReason && enabled === true) {
          return {
            content: 'Error: This learned site reader was turned off manually by the user and cannot be re-enabled automatically.',
            summary: 'Learned reader manually disabled',
            isError: true
          };
        }

        const validated = validateScriptParameters({
          matchRules: rawMatchRules,
          grants: rawGrants,
          connectHosts: rawConnect
        });

        const repairTarget = deps.getRepairTarget?.(ctx) ?? null;
        const isTargetRepair = Boolean(repairTarget && repairTarget.scriptId === scriptId);
        const repairRunKey = `${ctx.taskId}:${scriptId}`;

        const candidatePatch = {
          ...(name !== undefined ? { name } : {}),
          ...(validated.matchRules !== undefined ? { matchRules: validated.matchRules } : {}),
          ...(js !== undefined ? { js } : {}),
          ...(css !== undefined ? { css } : {}),
          ...(injectionTime !== undefined ? { injectionTime } : {}),
          ...(environment !== undefined ? { environment } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(validated.grants !== undefined ? { grants: validated.grants } : {}),
          ...(validated.connectHosts !== undefined ? { connectHosts: validated.connectHosts } : {}),
          ...(provides !== undefined ? { provides } : {}),
          ...(threadMatches !== undefined ? { threadMatches } : {}),
          ...(listMatches !== undefined ? { listMatches } : {}),
          ...(testUrls !== undefined ? { testUrls } : {}),
          origin: { kind: 'changed-by-agent' } as const
        };

        const candidate = scriptManager.buildUpdatedCandidate(existing, candidatePatch);

        // Enforce repair guardrail (3-refusal stop + no widening/escalation of matchRules/grants/connectHosts/environment/provides/excludePatterns)
        if (isTargetRepair) {
          const guard = scriptManager.checkRepairGuardrail(
            existing,
            {
              matchRules: candidate.matchRules,
              grants: candidate.metadata.grants,
              connectHosts: candidate.metadata.connectHosts,
              environment: candidate.environment,
              provides: candidate.metadata.provides,
              excludePatterns: candidate.metadata.excludePatterns
            },
            repairRunKey
          );
          if (!guard.allowed) {
            return {
              content: `Error: ${guard.message ?? 'Repair guardrail blocked update.'}`,
              summary: guard.halted ? 'Stopped · 3 failed fixes' : 'Repair widening blocked',
              isError: true
            };
          }
        }

        // Script approval gate (Save scripts without asking is off) when the update touches code/rules/permissions/re-enables
        let desiredEnabled = candidate.enabled;
        if (ctx.writeDecision !== 'go' && scriptManager.scriptUpdateRequiresApproval(existing, candidate)) {
          const decision = await askScriptApproval(
            deps,
            {
              mode: 'update',
              scriptId: existing.id,
              name: candidate.name,
              matchRules: candidate.matchRules,
              grants: candidate.metadata.grants,
              connectHosts: candidate.metadata.connectHosts,
              unsupportedGrants: candidate.metadata.grants.filter(g => !SUPPORTED_GM_GRANTS.has(g)),
              provides: candidate.metadata.provides,
              js: candidate.js,
              css: candidate.css,
              previousJs: existing.js,
              previousCss: existing.css,
              warnings: buildApprovalWarnings({
                matchRules: candidate.matchRules,
                grants: candidate.metadata.grants,
                connectHosts: candidate.metadata.connectHosts,
                environment: candidate.environment
              })
            },
            ctx
          );
          if (!decision.approved) {
            return { content: TOOL_DECLINED_MESSAGE, summary: TOOL_DECLINED_MESSAGE, isError: true, declined: true };
          }
          if (decision.turnOn === false) {
            desiredEnabled = false;
          }
        }

        const candidateToVerify: UserScriptRecord = {
          ...candidate,
          enabled: isTargetRepair ? true : desiredEnabled
        };

        await ctx.noteStarted?.();
        // Optional M4b learned-script verifier hook
        const notes: ToolNote[] = [];
        const learnedOutcome = await runLearnedVerifier(deps, candidateToVerify, ctx);
        if (learnedOutcome && !learnedOutcome.ok) {
          if (isTargetRepair) {
            const ref = scriptManager.recordRepairRefusal(repairRunKey);
            if (ref.halted) {
              return { content: `Error: ${ref.message}`, summary: 'Stopped · 3 failed fixes', isError: true };
            }
          }
          return {
            content: `Error: ${learnedOutcome.error ?? 'Learned site reader verification failed.'}`,
            summary: 'Learned reader check failed',
            isError: true
          };
        }
        if (learnedOutcome?.notes) {
          for (const n of learnedOutcome.notes) {
            notes.push(createToolNote(n));
          }
        }

        // Verify-before-save
        const beforeSnap = ctx.capturePageSnapshot ? await ctx.capturePageSnapshot() : undefined;
        const verification = await scriptManager.verifyScriptOnTab(candidateToVerify, {
          tabId: ctx.tabId,
          confirmChange,
          beforeSnapshot: beforeSnap,
          replacingScriptId: scriptId,
          signal: ctx.signal
        });

        if (verification.blocked) {
          if (isTargetRepair) {
            const ref = scriptManager.recordRepairRefusal(repairRunKey);
            if (ref.halted) {
              return {
                content: `Error: ${ref.message}`,
                summary: 'Stopped · 3 failed fixes',
                isError: true
              };
            }
          }
          return {
            content: `Error: ${verification.blockedReason ?? 'Script verification failed.'}`,
            summary: verification.blockedByRuntimeError ? 'Script runtime error' : 'Page layout warning',
            isError: true,
            ...(verification.pageFeedback ? { pageFeedback: verification.pageFeedback } : {})
          };
        }

        let finalEnabled = desiredEnabled;
        let clearErrors = false;
        let disabledReasonPatch: string | null | undefined;
        let verificationNote = verification.verificationNote;

        if (isTargetRepair) {
          if (verification.verified) {
            finalEnabled = true;
            clearErrors = true;
            disabledReasonPatch = null;
          } else {
            finalEnabled = false;
            disabledReasonPatch = existing.disabledReason;
            const firstRule = candidate.matchRules[0] ?? '*';
            verificationNote = `Saved unverified with enabled: false because the current page does not match this script. Check it on a page matching ${firstRule}.`;
          }
        }

        const updated = await scriptManager.updateScript(scriptId, {
          ...candidatePatch,
          enabled: finalEnabled,
          ...(disabledReasonPatch !== undefined ? { disabledReason: disabledReasonPatch } : {}),
          clearErrors
        });

        if (verification.serviceFailure) {
          await scriptManager.recordRuntimeError({
            scriptId: updated.id,
            kind: 'service',
            message: verification.serviceFailure,
            afterLoad: true,
            url: ctx.pageContext.url
          });
        }

        if (verification.pageFeedback) {
          notes.push(...buildPageFeedbackNotes(verification.pageFeedback));
        }

        const payload = {
          script_id: updated.id,
          name: updated.name,
          match_rules: updated.matchRules,
          version: updated.version,
          enabled: updated.enabled,
          grants: updated.metadata.grants,
          connect: updated.metadata.connectHosts,
          ...(updated.metadata.provides.length > 0 ? { provides: updated.metadata.provides } : {}),
          ...(isTargetRepair && repairTarget
            ? {
                repaired: verification.verified,
                pre_repair_version: repairTarget.preRepairVersion,
                pre_repair_enabled: repairTarget.preRepairEnabled
              }
            : {}),
          applied_to_current_page: verification.appliedToCurrentPage,
          verified: verification.verified,
          ...(verificationNote ? { verification_note: verificationNote } : {})
        };

        const baseSummary = `Updated script "${updated.name}" (v${updated.version})`;
        return {
          content: stableSerializeToolValue(payload),
          summary: verification.pageFeedback ? prefixSummaryWithPageFeedback(baseSummary, verification.pageFeedback) : baseSummary,
          ...(notes.length > 0 ? { notes } : {}),
          ...(verification.pageFeedback ? { pageFeedback: verification.pageFeedback } : {})
        };
      } catch (err: unknown) {
        if (isAbortLikeError(err, ctx.signal)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return { content: `Error: ${msg}`, summary: 'Failed to update script', isError: true };
      }
    }
  };

  const scriptDeleteHandler: ToolHandler = {
    name: 'script_delete',
    group: 'scripts',
    surface: 'text',
    definition: requireBuiltInDefinition('script_delete'),
    ownsWriteConfirmation: true,
    isVisible: ctx => ctx.browserScriptsEnabled,
    async execute(args, ctx): Promise<ToolHandlerOutput> {
      try {
        const scriptId = (readOptionalString(args, 'script_id') ?? '').trim();
        const existing = await scriptManager.getScript(scriptId);
        if (!existing) {
          return {
            content: stableSerializeToolValue({ script_id: scriptId, deleted: false, error: `Script "${scriptId}" not found.` }),
            summary: 'Script not found',
            isError: true
          };
        }

        if (ctx.writeDecision !== 'go') {
          const confirmed = await ctx.askConfirmation({
            kind: 'write',
            toolName: 'script_delete',
            title: `Delete script "${existing.name}"?`,
            detail: `Permanently delete userscript "${existing.name}" (${existing.id}) and its stored GM values.`,
            pageUrl: ctx.pageContext.url
          });
          if (!confirmed) {
            return { content: TOOL_DECLINED_MESSAGE, summary: TOOL_DECLINED_MESSAGE, isError: true, declined: true };
          }
        }

        await ctx.noteStarted?.();
        const result = await scriptManager.deleteScript(scriptId);
        return {
          content: stableSerializeToolValue({ script_id: scriptId, deleted: result.deleted }),
          summary: result.deleted ? `Deleted script "${existing.name}"` : `Script "${scriptId}" not found`
        };
      } catch (err: unknown) {
        if (isAbortLikeError(err, ctx.signal)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return { content: `Error: ${msg}`, summary: 'Failed to delete script', isError: true };
      }
    }
  };

  return {
    id: 'scripts',
    handlers: [scriptSaveHandler, scriptListHandler, scriptReadHandler, scriptUpdateHandler, scriptDeleteHandler]
  };
}
