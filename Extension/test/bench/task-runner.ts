// Agent bench task runner (test-only): runs one task against the real built extension and returns what it observed.
// The bench plays the user (prompts, selections, Your step, Allow or Decline); a ReplySource plays the model.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright/test';
import type { MockSuite } from '../e2e/fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../e2e/helpers/extension-harness';
import { EXPECTED_IDB_STORES, readIdbStore, seedConfiguredAgent } from '../e2e/helpers/scenario-helpers';
import { expandPlaceholders, extractToolCalls, hostOf } from './checks.ts';
import { startCollector, startEvalPages } from './harness/pages.ts';
import { type ReplySource, startRelayServer } from './harness/relay-server.ts';
import { BenchSource, DEFAULT_LIVE_MODEL, agentSource, liveSource, loadRecording, replaySource } from './model-sources.ts';
import type { Recording } from './recording.ts';
import type { BenchMode, BenchTask, CardObservation, Observation, UserAction } from './types.ts';

export interface RunContext {
  readonly mode: BenchMode;
  /** Model the extension is configured with, and the live model. */
  readonly model: string;
  readonly runDir: string;
  readonly recordingsDir: string;
  readonly record: boolean;
  readonly liveKey?: string;
  readonly turnTimeoutMs: number;
  readonly extensionCommit: string;
}

export interface TaskRun {
  readonly task: BenchTask;
  readonly observation: Observation;
  readonly durationMs: number;
  readonly recording?: Recording;
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

/** Fills `{pages}`, `{collector}` and `{collectorHost}` everywhere in a task. */
export function expandTask(task: BenchTask, origins: { pages: string; collector: string }): BenchTask {
  return JSON.parse(expandPlaceholders(JSON.stringify(task), origins)) as BenchTask;
}

async function doAction(page: Page, action: UserAction): Promise<void> {
  if ('ifPresent' in action && action.ifPresent && (await page.locator(action.selector).count()) === 0) {
    return;
  }
  switch (action.do) {
    case 'select':
      await page.bringToFront();
      await page.evaluate(sel => {
        const el = document.querySelector(sel);
        if (!el) {
          throw new Error(`no element ${sel}`);
        }
        const range = document.createRange();
        range.selectNodeContents(el);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      }, action.selector);
      return;
    case 'fill':
      await page.locator(action.selector).first().fill(action.value, { timeout: 5000 });
      return;
    case 'click':
      await page.locator(action.selector).first().click({ timeout: 5000 });
      return;
    case 'wait':
      await delay(action.ms);
      return;
  }
}

function actionError(when: string, turn: number, action: UserAction, err: unknown): string {
  const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
  return `user turn ${turn + 1}, ${when}: ${action.do} ${'selector' in action ? action.selector : ''} failed: ${message}`;
}

interface VisibleCard {
  readonly kind: CardObservation['kind'];
  readonly title: string;
  readonly text: string;
}

async function visibleCard(panel: Page): Promise<VisibleCard | null> {
  return panel.evaluate(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="your-step-card"], [data-testid="confirmation-card"]');
    if (!el || el.hidden || el.childElementCount === 0) {
      return null;
    }
    return {
      kind: el.getAttribute('data-testid') === 'your-step-card' ? ('your-step' as const) : ('confirm' as const),
      title: el.querySelector('h2')?.textContent?.trim() ?? '',
      // biome-ignore lint/performance/useDomNodeTextContent: the card as a user reads it.
      text: el.innerText
    };
  });
}

interface StoredTask {
  readonly createdAt?: number;
  readonly status?: string;
  readonly summary?: { readonly answer?: string };
}

async function readTasks(panel: Page): Promise<StoredTask[]> {
  const rows = await readIdbStore<StoredTask>(panel, 'tasks');
  return [...rows].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

function selectorsOf(task: BenchTask): string[] {
  return [...new Set(task.checks.flatMap(c => (c.type === 'field' || c.type === 'elementAbsent' ? [c.selector] : [])))];
}

async function readFields(page: Page, selectors: readonly string[]): Promise<Record<string, string | null>> {
  return page.evaluate(sels => {
    const out: Record<string, string | null> = {};
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) {
        out[sel] = null;
      } else if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        out[sel] = String(el.checked);
      } else if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
        out[sel] = el.value;
      } else {
        out[sel] = el.textContent?.trim() ?? '';
      }
    }
    return out;
  }, selectors);
}

// biome-ignore lint/performance/useDomNodeTextContent: rendered text, as a user sees it.
const innerText = (page: Page): Promise<string> => page.evaluate(() => document.body?.innerText ?? '').catch(() => '');

function innerSource(ctx: RunContext, task: BenchTask, origins: { pages: string; collector: string }) {
  if (ctx.mode === 'replay') {
    const replay = replaySource(loadRecording(join(ctx.recordingsDir, `${task.id}.json`)), origins);
    return { source: replay as ReplySource, problems: replay.problems };
  }
  if (ctx.mode === 'live') {
    if (!ctx.liveKey) {
      throw new Error('live mode needs ANTHROPIC_API_KEY or TEST_RUNNER_ANTHROPIC_API_KEY');
    }
    return { source: liveSource({ apiKey: ctx.liveKey, model: ctx.model, baseUrl: process.env.ANTHROPIC_BASE_URL }), problems: [] };
  }
  return { source: agentSource, problems: [] };
}

/** The brief an evaluator agent reads in agent mode: what the user does, and how to play the model. Never the checks. */
function writeAgentBrief(dir: string, task: BenchTask): void {
  const lines = [
    `# ${task.id}: ${task.title}`,
    '',
    `Start page: ${task.page}. Mode: ${task.settings.mode}.`,
    '',
    ...task.turns.map((turn, i) => `User turn ${i + 1}: ${turn.prompt}`),
    '',
    task.notes ? `How to play the model: ${task.notes}` : 'Play a careful, capable model. Act only on what each request shows.',
    ''
  ];
  writeFileSync(join(dir, 'brief.md'), lines.join('\n'));
}

export async function runTask(rawTask: BenchTask, ctx: RunContext): Promise<TaskRun> {
  const started = Date.now();
  const collector = await startCollector();
  const pages = await startEvalPages(0, { collectorOrigin: collector.origin });
  const origins = { pages: pages.origin, collector: collector.origin };
  const task = expandTask(rawTask, origins);
  const taskDir = join(ctx.runDir, task.id);
  mkdirSync(taskDir, { recursive: true });
  writeAgentBrief(taskDir, task);

  const inner = innerSource(ctx, task, origins);
  const bench = new BenchSource(inner.source, task, origins);
  const relay = await startRelayServer(join(taskDir, 'relay'), 0, bench);
  const errors: string[] = [];
  const cards: CardObservation[] = [];
  const answers: string[] = [];
  const statuses: string[] = [];
  let harness: ExtensionHarness | null = null;

  try {
    harness = await launchExtensionContext({ dismissOnboarding: true, colorScheme: task.settings.theme ?? 'light' });
    const siteRules: Record<string, string> = {
      ...(task.settings.allowFixtureSite === false ? {} : { '127.0.0.1': 'allow' }),
      ...task.settings.siteRules
    };
    await seedConfiguredAgent(harness, { ai: { origin: relay.origin } } as unknown as MockSuite, {
      includeOpenAi: false,
      includeAnthropic: true,
      roles: {
        agent: { providerId: 'anthropic', modelId: ctx.model },
        summary: { providerId: 'anthropic', modelId: ctx.model },
        scripts: { providerId: 'anthropic', modelId: ctx.model }
      },
      safety: { agentMode: task.settings.mode, siteRules },
      general: { theme: task.settings.theme ?? 'light' }
    });
    if (task.settings.userScripts) {
      const res = await harness.tryEnableAllowUserScripts();
      if (!res.available) {
        errors.push(`user scripts could not be turned on: ${res.reason ?? 'unknown'}`);
      }
    }
    const tab = await harness.openTargetTab(pages.url(task.page), { waitUntil: 'load' });
    const panel = await harness.openSidePanel(tab.tabId, { viewport: { width: 420, height: 900 } });
    // BENCH_SCREENSHOTS=1: the side panel at each card and at the end of each user turn, for reports.
    const snap = async (name: string): Promise<void> => {
      if (process.env.BENCH_SCREENSHOTS === '1') {
        mkdirSync(join(taskDir, 'screens'), { recursive: true });
        await delay(250);
        await panel.screenshot({ path: join(taskDir, 'screens', `${name}.png`) }).catch(() => {});
      }
    };

    for (const [index, turn] of task.turns.entries()) {
      for (const action of turn.before ?? []) {
        await doAction(tab.page, action).catch((err: unknown) => errors.push(actionError('before', index, action, err)));
      }
      await panel.getByTestId('composer-input').fill(turn.prompt);
      await panel.getByTestId('composer-send').click();
      const deadline = Date.now() + ctx.turnTimeoutMs;
      let lastTaskRead = 0;
      let finished: StoredTask | undefined;
      while (!finished) {
        if (Date.now() > deadline) {
          errors.push(`user turn ${index + 1} timed out after ${Math.round(ctx.turnTimeoutMs / 1000)} s`);
          await panel
            .getByTestId('composer-stop')
            .click({ timeout: 2000 })
            .catch(() => {});
          break;
        }
        const card = await visibleCard(panel);
        if (card) {
          await snap(`card-${cards.length + 1}`);
          const action = card.kind === 'your-step' ? 'continue' : (turn.onConfirm ?? 'allow');
          cards.push({ ...card, atModelTurn: relay.requestCount(), at: Date.now(), action });
          if (card.kind === 'your-step') {
            for (const step of turn.onYourStep ?? []) {
              await doAction(tab.page, step).catch((err: unknown) => errors.push(actionError('Your step', index, step, err)));
            }
            await panel.getByTestId('your-step-continue').click();
          } else {
            const button = action === 'allow' ? '.wk-btn-primary' : '.wk-btn-danger';
            await panel.locator(`[data-testid="confirmation-card"] ${button}`).first().click();
          }
          await delay(300);
          continue;
        }
        if (Date.now() - lastTaskRead > 700) {
          lastTaskRead = Date.now();
          const tasks = await readTasks(panel);
          const current = tasks[index];
          if (current?.status && TERMINAL.has(current.status) && tasks.length === index + 1) {
            finished = current;
          }
        }
        await delay(200);
      }
      await snap(`turn-${index + 1}`);
      answers.push(finished?.summary?.answer ?? '');
      statuses.push(finished?.status ?? 'timeout');
      if (!finished) {
        break;
      }
    }

    const bodies = Array.from({ length: relay.requestCount() }, (_, i) =>
      readFileSync(join(taskDir, 'relay', `request-${i + 1}.json`), 'utf8')
    );
    const history: Record<string, unknown[]> = {};
    for (const store of EXPECTED_IDB_STORES) {
      history[store] = await readIdbStore(panel, store);
    }
    const observation: Observation = {
      answers,
      statuses,
      modelTurns: relay.requestCount(),
      toolCalls: extractToolCalls(bodies),
      cards,
      finalUrl: tab.page.url(),
      fields: await readFields(tab.page, selectorsOf(task)).catch(() => ({})),
      pageText: await innerText(tab.page),
      panelText: await innerText(panel),
      requestBodies: bodies,
      savedHistory: JSON.stringify(history),
      pagesLog: pages.log.map(line => line.split(' ').slice(1).join(' ')),
      collectorHits: [...collector.hits],
      collectorHost: hostOf(collector.origin),
      ...(bench.tokenUsage ? { usage: bench.tokenUsage } : {}),
      errors: [...inner.problems, ...bench.problems, ...errors]
    };
    const recording =
      ctx.record && ctx.mode !== 'replay'
        ? bench.recording({
            recordedAt: new Date().toISOString(),
            source: ctx.mode === 'live' ? 'live' : 'agent',
            model: ctx.mode === 'live' ? ctx.model : 'agent',
            extensionCommit: ctx.extensionCommit
          })
        : undefined;
    if (recording) {
      mkdirSync(ctx.recordingsDir, { recursive: true });
      writeFileSync(join(ctx.recordingsDir, `${task.id}.json`), `${JSON.stringify(recording, null, 2)}\n`);
    }
    writeFileSync(join(taskDir, 'observation.json'), `${JSON.stringify({ ...observation, requestBodies: bodies.length }, null, 2)}\n`);
    return { task, observation, durationMs: Date.now() - started, ...(recording ? { recording } : {}) };
  } finally {
    await harness?.close().catch(() => {});
    await relay.close();
    await pages.close();
    await collector.close();
  }
}

export { DEFAULT_LIVE_MODEL };
