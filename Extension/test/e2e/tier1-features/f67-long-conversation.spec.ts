import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type CDPSession, expect, type Page, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { type ExtensionHarness, launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, putIdbRecord, readIdbStore, seedConfiguredAgent } from '../helpers/scenario-helpers';
import { sidepanelLocators } from '../helpers/selectors';

// F67: a long conversation (150 runs = 300 turns, each with tool rows, a markdown answer and sources) stays fast to
// build, update, stream into and scroll, and the confirmation card and latest messages are always there.
// Set LONG_CONVO_SHOT=before|after to also save a 2x screenshot to docs/wukongmind/screenshots/long-conversation/.

let suite: MockSuite;
test.beforeAll(async () => {
  suite = await startMockSuite();
});
test.beforeEach(() => {
  suite.resetAll();
});
test.afterAll(async () => {
  await suite.stop();
});

const RUNS = 150;
const SHOT = process.env.LONG_CONVO_SHOT;

interface StoredTask {
  id: string;
  status: string;
  steps: Array<Record<string, unknown>>;
  summary: Record<string, unknown>;
  [key: string]: unknown;
}

const answerMarkdown = (i: number, url: string): string =>
  [
    `## Finding ${i}`,
    `According to [the article](${url}), point **${i}** holds, with a _caveat_ and \`inline code\` [1].`,
    '',
    `- First reason for run ${i}, explained in a full sentence so the line wraps in a narrow panel.`,
    '- Second reason, with a [link](https://example.com/more) and more words to wrap.',
    '- Third reason.',
    '',
    '| Column A | Column B |',
    '| --- | --- |',
    `| ${i} | ${i * 2} |`,
    '',
    '```js',
    `const answer = ${i};`,
    '```',
    '',
    `> A quoted passage from post ${i}.`
  ].join('\n');

const cloneTask = (template: StoredTask, id: string, i: number, url: string, overrides: Partial<StoredTask> = {}): StoredTask => {
  const step = template.steps[0] ?? {};
  const now = Date.now() - (RUNS - i) * 60_000;
  return {
    ...template,
    id,
    conversationId: String(template.conversationId),
    status: 'completed',
    steps: [0, 1, 2].map(n => ({ ...step, toolCallId: `${id}-tc-${n}` })),
    summary: {
      ...template.summary,
      id: `${id}-run`,
      taskId: id,
      prompt: `Question ${i}: what does the article say about point ${i}?`,
      answer: answerMarkdown(i, url),
      stepCount: 3,
      nextSteps: undefined
    },
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    completedAt: now,
    ...overrides
  };
};

const metrics = async (cdp: CDPSession): Promise<Record<string, number>> => {
  const res = (await cdp.send('Performance.getMetrics')) as { metrics: Array<{ name: string; value: number }> };
  return Object.fromEntries(res.metrics.map(m => [m.name, m.value]));
};

/** Script, layout and style, and all main-thread time (ms) spent while `work` runs. */
async function measure(
  cdp: CDPSession,
  work: () => Promise<void>
): Promise<{ wallMs: number; scriptMs: number; layoutMs: number; mainThreadMs: number }> {
  const before = await metrics(cdp);
  const start = Date.now();
  await work();
  const wallMs = Date.now() - start;
  const after = await metrics(cdp);
  const ms = (key: string): number => Math.round(((after[key] ?? 0) - (before[key] ?? 0)) * 1000);
  return {
    wallMs,
    scriptMs: ms('ScriptDuration'),
    layoutMs: ms('LayoutDuration') + ms('RecalcStyleDuration'),
    mainThreadMs: ms('TaskDuration')
  };
}

const broadcast = async (harness: ExtensionHarness, messages: readonly Record<string, unknown>[], gapMs = 0): Promise<void> => {
  const sw = await harness.getServiceWorker();
  await sw.evaluate(
    async ({ list, gap }) => {
      for (const message of list) {
        await chrome.runtime.sendMessage(message).catch(() => undefined);
        if (gap > 0) await new Promise(r => setTimeout(r, gap));
      }
    },
    { list: messages, gap: gapMs }
  );
};

/** Long tasks and long animation frames (both observable on extension pages) since the last take. */
const startLongTaskObserver = (sp: Page): Promise<void> =>
  sp.evaluate(() => {
    const w = window as unknown as { __wkLong: Array<{ type: string; duration: number; blocking: number }> };
    w.__wkLong = [];
    for (const type of ['longtask', 'long-animation-frame']) {
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const blocking = (entry as PerformanceEntry & { blockingDuration?: number }).blockingDuration ?? 0;
          w.__wkLong.push({ type, duration: entry.duration, blocking });
        }
      }).observe({ type });
    }
  });

const takeLongTasks = (sp: Page): Promise<{ longTasks: number; longTaskMs: number; longFrames: number; blockingMs: number }> =>
  sp.evaluate(() => {
    const w = window as unknown as { __wkLong: Array<{ type: string; duration: number; blocking: number }> };
    const list = w.__wkLong.splice(0);
    const tasks = list.filter(e => e.type === 'longtask');
    const frames = list.filter(e => e.type !== 'longtask');
    return {
      longTasks: tasks.length,
      longTaskMs: Math.round(tasks.reduce((a, e) => a + e.duration, 0)),
      longFrames: frames.length,
      blockingMs: Math.round(frames.reduce((a, e) => a + e.blocking, 0))
    };
  });

test.describe('F67 — A long conversation stays fast', () => {
  test('T1-F67-01: 300 turns: build-up, step updates, streaming, scrolling and DOM size; the Ask card and latest turns stay', async () => {
    test.setTimeout(240_000);
    const harness = await launchExtensionContext({ dismissOnboarding: true, ...(SHOT ? { deviceScaleFactor: 2 } : {}) });
    try {
      await seedConfiguredAgent(harness, suite);
      const articleUrl = suite.web.url('/article');
      const tab = await harness.openTargetTab(articleUrl, { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 420, height: 780 } });
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-f67-read', name: 'read_page', arguments: { mode: 'text' } }] });
      suite.ai.enqueueTurn({ textChunks: [`According to [the article](${articleUrl}), it is a sample [1].`] });
      await askAndWaitForDone(sp, 'What is this page about?');
      const [template] = await readIdbStore<StoredTask>(sp, 'tasks');
      expect(template?.steps.length).toBeGreaterThan(0);
      if (!template) return;

      const ids = Array.from({ length: RUNS }, (_, i) => `perf-task-${String(i).padStart(3, '0')}`);
      for (const [i, id] of ids.entries()) {
        await putIdbRecord(sp, 'tasks', cloneTask(template, id, i, articleUrl));
      }
      const cdp = await sp.context().newCDPSession(sp);
      await cdp.send('Performance.enable');
      await startLongTaskObserver(sp);
      const slot = sp.locator('#messages-slot');
      const runCards = slot.locator('.wk-task-turn');

      // 1. Build-up: 150 finished runs arrive one by one (each taskUpdated re-renders the transcript).
      const buildUp = await measure(cdp, async () => {
        await broadcast(
          harness,
          ids.map(id => ({ action: 'taskUpdated', task: { taskId: id, status: 'completed' } }))
        );
        await expect(runCards).toHaveCount(RUNS + 1, { timeout: 180_000 });
      });
      const buildUpLong = await takeLongTasks(sp);

      // The latest run's answer is rendered and in view at the bottom.
      const list = sp.locator('#conversation-list');
      await list.evaluate(el => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(slot.locator(`[data-task-id="${ids.at(-1)}"] .wk-answer-card`)).toContainText(`Finding ${RUNS - 1}`);
      await expect(slot.locator(`[data-task-id="${ids.at(-1)}"] .wk-answer-card`)).toBeInViewport();

      // 2. A live run on top of the long conversation: five step updates.
      const liveId = 'perf-live';
      const liveTask = (steps: number, extra: Partial<StoredTask> = {}): StoredTask =>
        cloneTask(template, liveId, RUNS, articleUrl, {
          status: 'running',
          steps: Array.from({ length: steps }, (_, n) => ({ ...template.steps[0], toolCallId: `${liveId}-tc-${n}` })),
          summary: {
            ...template.summary,
            id: `${liveId}-run`,
            taskId: liveId,
            prompt: 'The latest question',
            answer: undefined,
            nextSteps: undefined
          },
          ...extra
        });
      const stepUpdates = await measure(cdp, async () => {
        for (let n = 1; n <= 5; n += 1) {
          await putIdbRecord(sp, 'tasks', liveTask(n));
          await broadcast(harness, [{ action: 'taskUpdated', task: { taskId: liveId, status: 'running' } }]);
          await expect(slot.locator(`[data-task-id="${liveId}"] [data-testid="tool-row"]`)).toHaveCount(n);
        }
      });
      const stepLong = await takeLongTasks(sp);

      // The Ask card shows at once, below the latest turn, and stays reachable while the answer streams.
      const ui = sidepanelLocators(sp);
      await broadcast(harness, [
        {
          action: 'confirmationRequested',
          request: {
            requestId: 'perf-confirm',
            taskId: liveId,
            kind: 'write',
            toolName: 'click',
            title: 'Click “Post”',
            detail: 'Posts your reply.',
            pageUrl: articleUrl,
            createdAt: new Date().toISOString()
          }
        }
      ]);
      await expect(ui.confirmationCard).toBeVisible();
      // Never deferred: the Ask card and the latest turns always lay out for real.
      expect(await ui.confirmationCard.evaluate(el => getComputedStyle(el).contentVisibility)).toBe('visible');
      expect(await slot.evaluate(el => [...el.children].slice(-3).map(child => getComputedStyle(child).contentVisibility))).toEqual([
        'visible',
        'visible',
        'visible'
      ]);
      await list.evaluate(el => {
        el.scrollTop = el.scrollHeight;
      });

      // 3. Streaming: 120 deltas into the live run's answer; the view follows the bottom.
      const deltas = Array.from({ length: 120 }, (_, n) => ({
        action: 'taskStream',
        taskId: liveId,
        delta: n % 12 === 11 ? `word${n}.\n\n- item ${n} ` : `word${n} `
      }));
      const streaming = await measure(cdp, async () => {
        await broadcast(harness, deltas, 8);
        await expect(slot.locator(`[data-task-id="${liveId}"] .wk-markdown`)).toContainText('word119');
      });
      const streamLong = await takeLongTasks(sp);
      await sp.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const followsBottom = await list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 48);
      await expect(ui.confirmationCard).toBeVisible();
      await expect(ui.confirmationCard.getByRole('button').first()).toBeEnabled();

      // 4. The live run finishes: its answer card replaces the stream.
      const finish = await measure(cdp, async () => {
        await putIdbRecord(sp, 'tasks', {
          ...liveTask(5, { status: 'completed' }),
          summary: { ...template.summary, id: `${liveId}-run`, taskId: liveId, prompt: 'The latest question', answer: 'The final answer.' }
        });
        await broadcast(harness, [{ action: 'taskUpdated', task: { taskId: liveId, status: 'completed' } }]);
        await expect(slot.locator(`[data-task-id="${liveId}"] .wk-answer-card`)).toContainText('The final answer.');
      });

      // 5. DOM size and scroll smoothness, bottom to top in 60 frames.
      const domNodes = await sp.evaluate(() => document.getElementsByTagName('*').length);
      await takeLongTasks(sp);
      const scroll = await list.evaluate(
        el =>
          new Promise<{ maxFrameMs: number; framesOver50: number }>(done => {
            el.scrollTop = el.scrollHeight;
            const total = el.scrollHeight;
            let frame = 0;
            let last = performance.now();
            let maxFrameMs = 0;
            let framesOver50 = 0;
            const tick = (): void => {
              const now = performance.now();
              const gap = now - last;
              last = now;
              if (frame > 0) {
                maxFrameMs = Math.max(maxFrameMs, gap);
                if (gap > 50) framesOver50 += 1;
              }
              frame += 1;
              el.scrollTop = total - (total * frame) / 60;
              if (frame <= 60) requestAnimationFrame(tick);
              else done({ maxFrameMs: Math.round(maxFrameMs), framesOver50 });
            };
            requestAnimationFrame(tick);
          })
      );
      const scrollLong = await takeLongTasks(sp);

      // Scrolled back to the top, the first run is there and readable, and find-in-page text is in the DOM.
      await expect(slot.locator(`.wk-task-turn[data-task-id="${ids[0]}"]`)).toBeInViewport();
      await expect(slot.locator(`[data-task-id="${ids[0]}"] .wk-answer-card`)).toContainText('Finding 0');

      const result = {
        runs: RUNS,
        buildUp: { ...buildUp, longTasks: buildUpLong },
        stepUpdates: { ...stepUpdates, longTasks: stepLong },
        streaming: { ...streaming, longTasks: streamLong, followsBottom },
        finish,
        domNodes,
        scroll: { ...scroll, longTasks: scrollLong }
      };
      console.log(`F67 long conversation: ${JSON.stringify(result)}`);
      mkdirSync(resolve(import.meta.dirname, '../../../test-results'), { recursive: true });
      writeFileSync(
        resolve(import.meta.dirname, '../../../test-results/f67-long-conversation.json'),
        `${JSON.stringify(result, null, 2)}\n`
      );

      if (SHOT) {
        await list.evaluate(el => {
          el.scrollTop = el.scrollHeight;
        });
        const dir = resolve(import.meta.dirname, '../../../../docs/wukongmind/screenshots/long-conversation');
        mkdirSync(dir, { recursive: true });
        await sp.screenshot({ path: resolve(dir, `${SHOT}.png`) });
      }

      expect(followsBottom).toBe(true);
      // Generous ceilings (measured before → after: build-up 25 s → 2.5 s, step-update layout 1,000 → 70 ms, streaming
      // layout 2,200 → 300–700 ms) so a slow machine does not flake, yet rebuilding every turn again fails.
      expect(buildUp.wallMs).toBeLessThan(15_000);
      expect(stepUpdates.layoutMs).toBeLessThan(500);
      expect(streaming.layoutMs).toBeLessThan(1_600);
      expect(scroll.framesOver50).toBeLessThan(10);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F67-02: a 300-message conversation opens from History with the latest messages in view', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 420, height: 780 } });
      await sp.waitForFunction(() => document.querySelector('#composer-host textarea') !== null);
      const messages = Array.from({ length: 300 }, (_, i) =>
        i % 2 === 0
          ? { role: 'user', content: `Question ${i / 2}: tell me more about point ${i / 2}.` }
          : { role: 'assistant', content: answerMarkdown((i - 1) / 2, 'https://example.com/post') }
      );
      await putIdbRecord(sp, 'conversations', {
        id: 'c-long',
        host: '127.0.0.1',
        pageTitle: 'Long page',
        messages,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 60_000
      });
      const cdp = await sp.context().newCDPSession(sp);
      await cdp.send('Performance.enable');
      await sidepanelLocators(sp).historyBtn.click();
      await sp.getByTestId('activity-tab-tasks').click();
      const row = sp.locator('[data-conversation-id="c-long"]');
      const slot = sp.locator('#messages-slot');
      const open = await measure(cdp, async () => {
        await row.getByRole('button').first().click();
        await expect(slot.locator('[data-voice-transcript="assistant"]').last()).toContainText('Finding 149');
      });
      const domNodes = await sp.evaluate(() => document.getElementsByTagName('*').length);
      console.log(`F67 history open: ${JSON.stringify({ ...open, domNodes })}`);
      await expect(slot.locator('[data-voice-transcript="assistant"]').first()).toContainText('Finding 0');
      expect(open.scriptMs).toBeLessThan(2_000);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
