import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, getToolMessageByCallId, seedConfiguredAgent } from '../helpers/scenario-helpers';

// A styled checkbox or radio hides its <input> and draws a <label>: the label is the only thing to click. Its click
// goes through when the control cannot take one itself, and the receipt reports the control's new state; a visible
// control's label is still refused (its own ref is the target), and a disabled one is refused as disabled.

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

test.describe('F62 — Labels of hidden checkboxes and radios', () => {
  test('T1-F62-01: a hidden box ticks through its label, a visible one is refused, a disabled one reads disabled', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/hidden-label-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the lab.'] });
      await askAndWaitForDone(sp, 'What is here?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);
      for (const id of ['wrap-label', 'express-label', 'news-label', 'gold-label']) {
        expect(ref(id), id).toBeGreaterThan(0);
      }
      // The hidden inputs have no ref of their own: the label is the only way to them.
      expect(read).not.toMatch(/<input id="(wrap|express|gold)"/);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-wrap', name: 'click', arguments: { ref: ref('wrap-label') } },
          { id: 'tc-express', name: 'click', arguments: { ref: ref('express-label') } },
          { id: 'tc-news', name: 'click', arguments: { ref: ref('news-label') } },
          { id: 'tc-gold', name: 'click', arguments: { ref: ref('gold-label') } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Ticked what could be ticked.'] });
      await askAndWaitForDone(sp, 'Add gift wrap, express, newsletter and gold support', 40_000);
      const result = (id: string): string => getToolMessageByCallId(suite.ai.requests[3]?.json, id) ?? '';
      // The receipt names the box the label changed.
      expect(result('tc-wrap')).toContain('control: checkbox "Gift wrap", name "wrap" (clicked through its label)\nchecked: yes (was no)');
      expect(result('tc-wrap')).not.toContain('NOT_TARGET');
      expect(result('tc-express')).toContain('control: radio "Express delivery", name "speed"');
      expect(result('tc-express')).toContain('checked: yes (was no)');
      // A visible box is clicked by its own ref: the label is refused and nothing changes.
      expect(result('tc-news')).toContain('NOT_TARGET');
      expect(result('tc-news')).toContain('use the ref of that <input>');
      // A disabled box is reported as disabled, never as ticked.
      expect(result('tc-gold')).toContain('NOT_ENABLED');
      expect(result('tc-gold')).toContain('disabled');
      expect(result('tc-gold')).not.toContain('checked: yes');
      await expect(tab.page.locator('#wrap')).toBeChecked();
      await expect(tab.page.locator('#express')).toBeChecked();
      await expect(tab.page.locator('#news')).not.toBeChecked();
      await expect(tab.page.locator('#gold')).not.toBeChecked();
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
