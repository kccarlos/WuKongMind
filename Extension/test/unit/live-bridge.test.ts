// Live-bridge bench driver (skipped unless BRIDGE_DIR is set). See test/live/README.md.
// Runs the real agent loop on a scenario's fake site. Model turns come from <dir>/turn-<n>.json, written by an outside
// model (for example a Claude subagent); when the next turn is missing, the exact Anthropic request is written to
// <dir>/request-<n>.json and the run stops. <dir>/result.json holds the status, the tool log and the grade.
import 'fake-indexeddb/auto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { runAgentLoop } from '@/background/agent-loop';
import { ToolRegistry } from '@/background/tool-registry';
import { buildAnthropicRequestBody } from '@/services/ai/anthropic';
import type { ProviderRegistry } from '@/services/ai/provider-registry';
import { createSiteRegistry } from '@/services/sites/site-registry';
import { ConfigStore } from '@/services/storage/config-store';
import { WukongDatabase } from '@/services/storage/db';
import { WorkspaceStore } from '@/services/storage/workspace-store';
import { getBuiltInToolDefinition } from '@/shared/tools/tool-definitions';
import { TOOL_NOTE_LABEL } from '@/shared/tools/untrusted-content';
import type { AIMessage, AIRequest } from '@/shared/types';
import { type BenchLogEntry, SCENARIOS } from '../live/scenarios';
import { createFakeStorageHarness } from './_helpers/fake-storage';

const DIR = process.env.BRIDGE_DIR ?? '';
const LOOP_NOTE = new RegExp(
  `^${TOOL_NOTE_LABEL.replace(/[()]/g, '\\$&')} (Page navigated to|\\d+ steps? left before|The last step took).*\\n`,
  'gm'
);

/** BRIDGE_NOTES=off: the model sees no loop notes and no self-check line (the A/B baseline). */
function withoutLoopNotes(req: AIRequest): AIRequest {
  const messages = req.messages.map(
    (m): AIMessage =>
      Array.isArray(m.content)
        ? { ...m, content: m.content.map(p => (p.type === 'tool_result' ? { ...p, content: p.content.replace(LOOP_NOTE, '') } : p)) }
        : m
  );
  return { ...req, messages, systemPrompt: req.systemPrompt.replace(/\n\nEach step, check briefly:[^\n]*/, '') };
}

it.runIf(DIR)('live bridge: one scenario run', async () => {
  mkdirSync(DIR, { recursive: true });
  const scenario = SCENARIOS.find(s => s.id === process.env.BRIDGE_SCENARIO);
  if (!scenario) {
    throw new Error(`Unknown BRIDGE_SCENARIO; one of: ${SCENARIOS.map(s => s.id).join(', ')}`);
  }
  const log: BenchLogEntry[] = [];
  let clock = 0;
  let url = scenario.startUrl;
  const loaded = new Set<string>();
  const page = () => scenario.pages[url];
  const pageText = (): string => {
    const p = page();
    return p ? `${p.title}\n${p.loadingText && !loaded.has(url) ? p.loadingText : p.text}` : 'about:blank';
  };
  const links = (code: string, all: boolean): Array<[string, string]> =>
    Object.entries(page()?.links ?? {}).filter(
      ([id, target]) => all || [`#${id}`, `'${id}'`, `"${id}"`, target, new URL(target).pathname].some(key => code.includes(key))
    );
  const linkTargets = (code: string, all: boolean): string[] => links(code, all).map(([, target]) => target);

  const handlers: Record<string, (args: Record<string, unknown>) => string> = {
    read_page: () => {
      clock += 300;
      const text = pageText();
      loaded.add(url);
      return text;
    },
    navigate: args => {
      clock += 900;
      const target = String(args.url ?? '');
      if (scenario.pages[target]) {
        url = target;
        return `Navigated to ${target}.`;
      }
      return `Error: could not load ${target}.`;
    },
    wait_for: () => {
      clock += scenario.slowMs ?? 500;
      loaded.add(url);
      return `Matched after ${scenario.slowMs ?? 500} ms.`;
    },
    run_js: args => {
      const code = String(args.code ?? '');
      const listsAll = /querySelectorAll|\[\s*'[a-z]+'\s*,/.test(code);
      if (/fetch\(/.test(code)) {
        clock += 1_500;
        if (scenario.fetchBlocked) {
          return "Error: TypeError: Failed to fetch (blocked by the site's CORS policy)";
        }
        return JSON.stringify(linkTargets(code, listsAll).map(t => ({ url: t, text: scenario.pages[t]?.text ?? '' })));
      }
      if (/location(\.href)?\s*=[^=]|location\.assign|\.click\(\)/.test(code)) {
        const [target] = linkTargets(code, false);
        const literal = Object.keys(scenario.pages).find(u => code.includes(u));
        if (target ?? literal) {
          clock += 900;
          url = (target ?? literal) as string;
          return 'undefined';
        }
      }
      if (/href|getAttribute/.test(code)) {
        clock += 200;
        const found = links(code, listsAll).map(([id, href]) => ({ id, href }));
        return found.length === 1 && !listsAll ? (found[0]?.href ?? 'null') : JSON.stringify(found);
      }
      if (page()?.loadingText && !loaded.has(url)) {
        clock += scenario.slowMs ?? 500;
        loaded.add(url);
      } else {
        clock += 200;
      }
      return /innerText|textContent/.test(code) ? pageText() : 'undefined';
    }
  };

  const registry = new ToolRegistry({ now: () => clock, tabUrls: async () => [url] });
  for (const [name, run] of Object.entries(handlers)) {
    const definition = getBuiltInToolDefinition(name);
    if (!definition) {
      throw new Error(`Missing ${name}`);
    }
    registry.register({
      name,
      group: 'in_page',
      surface: 'text',
      definition,
      execute: async args => {
        const before = clock;
        const at = url;
        const content = run(args);
        log.push({ tool: name, args, url: at, ms: clock - before });
        return { content, summary: name };
      }
    });
  }

  let turn = 0;
  const providers = {
    streamChat: async function* (req: AIRequest) {
      turn += 1;
      const turnPath = `${DIR}/turn-${turn}.json`;
      if (!existsSync(turnPath)) {
        const shown = process.env.BRIDGE_NOTES === 'off' ? withoutLoopNotes(req) : req;
        writeFileSync(`${DIR}/request-${turn}.json`, JSON.stringify(buildAnthropicRequestBody({ ...shown, signal: undefined }), null, 2));
        throw new Error(`BRIDGE_WAIT turn ${turn}`);
      }
      const reply = JSON.parse(readFileSync(turnPath, 'utf8')) as {
        text?: string;
        tool_calls?: Array<{ name: string; arguments: Record<string, unknown> }>;
      };
      if (reply.text) {
        yield { type: 'text_delta' as const, text: reply.text };
      }
      for (const [index, call] of (reply.tool_calls ?? []).entries()) {
        yield { type: 'tool_call' as const, call: { id: `t${turn}_${index}`, name: call.name, arguments: call.arguments ?? {} } };
      }
      yield { type: 'done' as const };
    }
  } as unknown as ProviderRegistry;

  const storage = createFakeStorageHarness();
  const configStore = new ConfigStore({ ...storage, debounceMs: 0 });
  const db = new WukongDatabase({ dbName: `bridge_${crypto.randomUUID()}` });
  await db.open();
  const result = await runAgentLoop({
    taskId: `bench-${scenario.id}`,
    prompt: scenario.prompt,
    origin: 'typed',
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    supportsImageInput: false,
    config: await configStore.loadConfig(),
    limits: {
      browserAgentMaxSteps: scenario.maxSteps,
      browserAgentTruncationLimit: 20_000,
      agentMaxTopicReads: 8,
      agentReadLimit: 30_000,
      forumContextLimit: 30_000,
      summaryBatchLimit: 55_000,
      agentMode: 'auto',
      agentSaveScriptsWithoutAsking: false,
      agentShareCookieValues: false,
      agentPageToolsEnabled: true,
      developerMode: false
    },
    pageContext: {
      tabId: 7,
      url: scenario.startUrl,
      title: scenario.pages[scenario.startUrl]?.title ?? '',
      host: 'shop.test',
      kind: 'ordinaryPage'
    },
    tabId: 7,
    signal: new AbortController().signal,
    db,
    configStore,
    workspace: new WorkspaceStore({ db }),
    providers,
    sites: createSiteRegistry(),
    toolRegistry: registry,
    askConfirmation: async () => true,
    recordAudit: async () => {},
    broadcast: async () => {},
    collectKnownSecrets: () => [],
    collectKnownCookies: async () => [],
    tabUrls: async () => [url]
  });
  await db.delete();
  const waiting = result.status === 'failed' && (result.error ?? '').startsWith('BRIDGE_WAIT');
  const outcome = { status: result.status, answer: result.answer ?? '', finalUrl: url, log };
  writeFileSync(
    `${DIR}/result.json`,
    JSON.stringify(
      {
        scenario: scenario.id,
        notes: process.env.BRIDGE_NOTES === 'off' ? 'off' : 'on',
        waiting,
        ...(waiting ? { nextTurn: turn } : { error: result.error, steps: result.stepCount, checks: scenario.grade(outcome) }),
        ...outcome
      },
      null,
      2
    )
  );
});
