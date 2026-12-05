// Evaluation only: drives the real unpacked extension in Chromium while an outside model answers every model turn
// through the relay (relay-server.ts). The driver itself is steered by command files so the evaluator can play the
// user too: `<run>/cmd-N.json` in, `<run>/cmd-N.out.json` out. See README.md in this folder.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Page, test } from 'playwright/test';
import type { MockSuite } from '../../e2e/fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../../e2e/helpers/extension-harness';
import { readIdbStore, seedConfiguredAgent } from '../../e2e/helpers/scenario-helpers';
import { type EvalPagesServer, startEvalPages } from './pages';
import { type RelayServer, startRelayServer } from './relay-server';

type Command =
  | { op: 'start'; mode?: 'ask' | 'auto'; allowSite?: boolean; theme?: 'light' | 'dark'; userScripts?: boolean }
  | { op: 'open'; path: string }
  | { op: 'ask'; prompt: string }
  | { op: 'select'; selector: string }
  | { op: 'shot'; name: string; target?: 'panel' | 'page' | 'both' }
  | { op: 'panelText' }
  | { op: 'pageText' }
  | { op: 'pageEval'; js: string }
  | { op: 'panelEval'; js: string }
  | { op: 'clickPanel'; selector: string }
  | { op: 'fillPage'; selector: string; value: string }
  | { op: 'clickPage'; selector: string }
  | { op: 'idb'; store: string }
  | { op: 'pagesLog' }
  | { op: 'wait'; ms: number }
  | { op: 'stop' }
  | { op: 'quit' };

const RUN_DIR = resolve(process.env.EVAL_RUN_DIR ?? join(process.cwd(), 'test-results', 'eval-run'));

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

test('model-driven eval session', async () => {
  test.setTimeout(0);
  mkdirSync(RUN_DIR, { recursive: true });
  const relay: RelayServer = await startRelayServer(join(RUN_DIR, 'relay'));
  const pages: EvalPagesServer = await startEvalPages(Number(process.env.EVAL_PAGES_PORT ?? 0));
  writeFileSync(join(RUN_DIR, 'driver.json'), JSON.stringify({ relay: relay.origin, pages: pages.origin, pid: process.pid }, null, 2));

  let harness: ExtensionHarness | null = null;
  let target: { page: Page; tabId: number } | null = null;
  let panel: Page | null = null;

  const stopHarness = async (): Promise<void> => {
    if (harness) {
      await harness.close().catch(() => {});
    }
    harness = null;
    target = null;
    panel = null;
  };

  const requirePanel = (): Page => {
    if (!panel) {
      throw new Error('no side panel: run start and open first');
    }
    return panel;
  };
  const requirePage = (): Page => {
    if (!target) {
      throw new Error('no target tab: run open first');
    }
    return target.page;
  };

  const run = async (cmd: Command): Promise<unknown> => {
    switch (cmd.op) {
      case 'start': {
        await stopHarness();
        harness = await launchExtensionContext({ dismissOnboarding: true, colorScheme: cmd.theme ?? 'light' });
        const fakeSuite = { ai: { origin: relay.origin } } as unknown as MockSuite;
        await seedConfiguredAgent(harness, fakeSuite, {
          includeOpenAi: false,
          includeAnthropic: true,
          roles: {
            agent: { providerId: 'anthropic', modelId: 'claude-relay-eval' },
            summary: { providerId: 'anthropic', modelId: 'claude-relay-eval' },
            scripts: { providerId: 'anthropic', modelId: 'claude-relay-eval' }
          },
          safety: {
            agentMode: cmd.mode ?? 'auto',
            ...(cmd.allowSite === false ? {} : { siteRules: { '127.0.0.1': 'allow' } })
          },
          general: { theme: cmd.theme ?? 'light' }
        });
        // Off by default, as on a fresh install: run_js needs Chrome's "Allow User Scripts" toggle.
        const userScripts = cmd.userScripts ? await harness.tryEnableAllowUserScripts() : undefined;
        return { ok: true, extensionId: harness.extensionId, userScripts };
      }
      case 'open': {
        if (!harness) {
          throw new Error('run start first');
        }
        const tab = await harness.openTargetTab(pages.url(cmd.path), { waitUntil: 'load' });
        target = { page: tab.page, tabId: tab.tabId };
        panel = await harness.openSidePanel(tab.tabId, { viewport: { width: 420, height: 900 } });
        return { ok: true, tabId: tab.tabId };
      }
      case 'ask': {
        const sp = requirePanel();
        await sp.getByTestId('composer-input').fill(cmd.prompt);
        await sp.getByTestId('composer-send').click();
        return { ok: true };
      }
      case 'select': {
        const pg = requirePage();
        await pg.bringToFront();
        const text = await pg.evaluate(sel => {
          const el = document.querySelector(sel);
          if (!el) {
            return null;
          }
          const range = document.createRange();
          range.selectNodeContents(el);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          return selection?.toString() ?? '';
        }, cmd.selector);
        return { ok: text !== null, text };
      }
      case 'shot': {
        const which = cmd.target ?? 'panel';
        const out: string[] = [];
        mkdirSync(join(RUN_DIR, 'shots'), { recursive: true });
        if (which !== 'page') {
          const file = join(RUN_DIR, 'shots', `${cmd.name}-panel.png`);
          await requirePanel().screenshot({ path: file, fullPage: true });
          out.push(file);
        }
        if (which !== 'panel') {
          const file = join(RUN_DIR, 'shots', `${cmd.name}-page.png`);
          await requirePage().screenshot({ path: file });
          out.push(file);
        }
        return { ok: true, files: out };
      }
      case 'panelText':
        // biome-ignore lint/performance/useDomNodeTextContent: the evaluator wants the rendered text, as a user sees it.
        return { ok: true, text: await requirePanel().evaluate(() => document.body.innerText) };
      case 'pageText': {
        const pg = target?.page;
        // biome-ignore lint/performance/useDomNodeTextContent: the evaluator wants the rendered text, as a user sees it.
        return { ok: true, url: pg?.url(), text: pg ? await pg.evaluate(() => document.body.innerText) : null };
      }
      case 'pageEval':
        // biome-ignore lint/security/noGlobalEval: evaluator-written snippets against local fixture pages only.
        return { ok: true, value: await requirePage().evaluate(js => eval(js), cmd.js) };
      case 'panelEval':
        // biome-ignore lint/security/noGlobalEval: evaluator-written snippets against the extension's own panel only.
        return { ok: true, value: await requirePanel().evaluate(js => eval(js), cmd.js) };
      case 'clickPanel':
        await requirePanel().locator(cmd.selector).first().click();
        return { ok: true };
      case 'clickPage':
        await requirePage().locator(cmd.selector).first().click();
        return { ok: true };
      case 'fillPage':
        await requirePage().locator(cmd.selector).first().fill(cmd.value);
        return { ok: true };
      case 'idb':
        return { ok: true, rows: await readIdbStore(requirePanel(), cmd.store) };
      case 'pagesLog':
        return { ok: true, log: pages.log };
      case 'wait':
        await delay(cmd.ms);
        return { ok: true };
      case 'stop':
        await stopHarness();
        return { ok: true };
      case 'quit':
        return { ok: true, quit: true };
    }
  };

  for (let n = 1; ; n += 1) {
    const cmdPath = join(RUN_DIR, `cmd-${n}.json`);
    while (!existsSync(cmdPath)) {
      await delay(200);
    }
    await delay(50);
    let result: unknown;
    let cmd: Command | null = null;
    try {
      cmd = JSON.parse(readFileSync(cmdPath, 'utf8')) as Command;
      result = await run(cmd);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    writeFileSync(join(RUN_DIR, `cmd-${n}.out.json`), `${JSON.stringify(result, null, 2)}\n`);
    if (cmd?.op === 'quit') {
      break;
    }
  }
  await stopHarness();
  await relay.close();
  await pages.close();
});
