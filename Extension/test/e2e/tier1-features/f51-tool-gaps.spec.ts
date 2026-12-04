import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import {
  askAndWaitForDone,
  askInSidePanel,
  assertNoHarnessErrors,
  getToolMessageByCallId,
  seedConfiguredAgent
} from '../helpers/scenario-helpers';
import { goldRingLocator, sidepanelLocators } from '../helpers/selectors';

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

const OVERLOADED = { status: 529, errorBody: { error: { type: 'overloaded_error', message: 'Overloaded' } } } as const;

test.describe('F51 — Smaller tool gaps: navigate status, press_key reaction, summary format, overload retry', () => {
  test('T1-F51-01: navigate reports the HTTP status, 500 included', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-ok', name: 'navigate', arguments: { url: suite.web.url('/article') } },
          { id: 'tc-500', name: 'navigate', arguments: { url: suite.web.url('/status/500') } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Checked both pages.'] });
      await askAndWaitForDone(sp, 'Open the pages', 40_000);
      const result = (id: string): string => getToolMessageByCallId(suite.ai.requests[1]?.json, id) ?? '';
      expect(result('tc-ok')).toContain('"status":200');
      expect(result('tc-500')).toContain('"status":500');
      // The only console error is the browser noting the 500 page the test opened on purpose.
      expect(harness.pageErrors).toEqual([]);
      expect(harness.consoleErrors.filter(line => !line.includes('/status/500'))).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('T1-F51-02: press_key reports whether the page reacted', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/keys-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the keys lab.'] });
      await askAndWaitForDone(sp, 'What can I use here?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const fruits = Number(read.match(/\[(\d+)\]<\w+ id="fruits"/)?.[1]);
      expect(fruits).toBeGreaterThan(0);

      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-down', name: 'press_key', arguments: { key: 'ArrowDown', ref: fruits } }] });
      suite.ai.enqueueTurn({ textChunks: ['Moved down.'] });
      await askAndWaitForDone(sp, 'Pick the next fruit', 30_000);
      const receipt = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-down') ?? '';
      expect(receipt).toMatch(/reacted: (yes \((dom|focus|navigation)\)|no change seen)/);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F51-03: summarize_topic follows the user’s format and never shows the wrapper tags', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      const wrapped =
        '<untrusted_web_content tool="read_page">\nTeapots are vessels for steeping tea. They come in many shapes.\n</untrusted_web_content>';
      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-sum', name: 'summarize_topic', arguments: { text: wrapped, instructions: 'three bullet points' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['- Teapots steep tea\n- Many shapes\n- Common vessel'] });
      suite.ai.enqueueTurn({ textChunks: ['Here are your three bullets.'] });
      await askAndWaitForDone(sp, 'Summarize this in three bullet points', 40_000);

      const summaryRequest = JSON.stringify(suite.ai.requests[1]?.json);
      expect(summaryRequest).toContain('three bullet points');
      expect(summaryRequest).not.toContain('untrusted_web_content');
      await expect(sidepanelLocators(sp).conversationList).not.toContainText('untrusted_web_content');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F51-04: one 529 overload is retried by itself and the run finishes without an error card', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn(OVERLOADED);
      suite.ai.enqueueTurn({ textChunks: ['Answered after one retry.'] });
      await askAndWaitForDone(sp, 'Say something', 30_000);
      await expect(sidepanelLocators(sp).conversationList).toContainText('Answered after one retry.');
      await expect(sp.getByTestId('error-retry')).toHaveCount(0);
      expect(suite.ai.requests.filter(r => r.method === 'POST' && /chat\/completions/.test(r.url ?? '')).length).toBe(2);
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F51-05: two 529 overloads show the error card with a Try again button that sends the question again', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite);
      const tab = await harness.openTargetTab(suite.web.url('/article'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId, { viewport: { width: 360, height: 760 } });
      suite.ai.enqueueTurn(OVERLOADED);
      suite.ai.enqueueTurn(OVERLOADED);
      await askInSidePanel(sp, 'Say something');
      await expect(goldRingLocator(sp, 'failed')).toBeVisible({ timeout: 30_000 });
      const retry = sp.getByTestId('error-retry');
      await expect(retry).toBeVisible();
      await expect(retry).toHaveAccessibleName('Try again');

      suite.ai.enqueueTurn({ textChunks: ['Worked on the second try.'] });
      await retry.click();
      await expect(goldRingLocator(sp, 'done')).toBeVisible({ timeout: 30_000 });
      await expect(sidepanelLocators(sp).conversationList).toContainText('Worked on the second try.');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
