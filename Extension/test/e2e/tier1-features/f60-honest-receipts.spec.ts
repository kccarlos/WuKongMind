import { expect, test } from 'playwright/test';
import { type MockSuite, startMockSuite } from '../fixtures';
import { launchExtensionContext } from '../helpers/extension-harness';
import { askAndWaitForDone, assertNoHarnessErrors, getToolMessageByCallId, seedConfiguredAgent } from '../helpers/scenario-helpers';

// Eval round 2, new findings 1 and 2: a receipt reports the control's own state change (checked, a select's value) as
// a reaction instead of advising a second click, and a combobox suggestion that did not stick is never "selected:".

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

test.describe('F60 — Honest receipts: state changes and choices that did not stick', () => {
  test('T1-F60-01: a checkbox click and a kept select choice report the new state, with no advice to act again', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/receipts-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the lab.'] });
      await askAndWaitForDone(sp, 'What is here?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);
      expect(ref('tax')).toBeGreaterThan(0);
      expect(ref('ship-label')).toBeGreaterThan(0);
      expect(ref('stock-row')).toBeGreaterThan(0);

      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-box', name: 'click', arguments: { ref: ref('tax') } },
          { id: 'tc-conn', name: 'select_option', arguments: { ref: ref('conn'), option: 'Wi-Fi' } },
          { id: 'tc-label', name: 'click', arguments: { ref: ref('ship-label') } },
          { id: 'tc-row', name: 'click', arguments: { ref: ref('stock-row') } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Ticked and chose.'] });
      await askAndWaitForDone(sp, 'Show tax and pick Wi-Fi', 40_000);
      const result = (id: string): string => getToolMessageByCallId(suite.ai.requests[3]?.json, id) ?? '';
      expect(result('tc-box')).toContain('checked: yes (was no)');
      expect(result('tc-box')).toMatch(/reacted: yes \(/);
      expect(result('tc-box')).not.toContain('again');
      expect(result('tc-conn')).toContain('selected: "Wi-Fi"\nkept: yes\nvalue: "wifi" (was "")');
      expect(result('tc-conn')).not.toContain('again');
      // A label's text forwards the click to its box, so the box's own ref is asked for and nothing is clicked.
      expect(result('tc-label')).toContain('NOT_TARGET');
      expect(result('tc-label')).toContain('use the ref of that <input>');
      // A clickable row around one box reports that box's state.
      expect(result('tc-row')).toContain('checked: yes (was no)');
      expect(result('tc-row')).not.toContain('again');
      await expect(tab.page.locator('#ship')).not.toBeChecked();
      await expect(tab.page.locator('#stock')).toBeChecked();
      await expect(tab.page.locator('#tax')).toBeChecked();
      await expect(tab.page.locator('#conn')).toHaveValue('wifi');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });

  test('T1-F60-02: a combobox suggestion that did not stick reads "chosen: no" and names the key fallback, which works', async () => {
    const harness = await launchExtensionContext({ dismissOnboarding: true });
    try {
      await seedConfiguredAgent(harness, suite, { safety: { agentMode: 'auto' } });
      const tab = await harness.openTargetTab(suite.web.url('/receipts-lab'), { waitUntil: 'load' });
      const sp = await harness.openSidePanel(tab.tabId);
      suite.ai.enqueueTurn({ toolCalls: [{ id: 'tc-read', name: 'read_page', arguments: { mode: 'interactive' } }] });
      suite.ai.enqueueTurn({ textChunks: ['Read the lab.'] });
      await askAndWaitForDone(sp, 'What is here?');
      const read = getToolMessageByCallId(suite.ai.requests[1]?.json, 'tc-read') ?? '';
      const ref = (id: string): number => Number(read.match(new RegExp(`\\[(\\d+)\\]<\\w+ id="${id}"`))?.[1]);
      expect(ref('airports')).toBeGreaterThan(0);

      suite.ai.enqueueTurn({
        toolCalls: [{ id: 'tc-pick', name: 'select_option', arguments: { ref: ref('airports'), option: 'Zurich Airport' } }]
      });
      suite.ai.enqueueTurn({ textChunks: ['Tried the list.'] });
      await askAndWaitForDone(sp, 'Pick Zurich Airport', 40_000);
      const pick = getToolMessageByCallId(suite.ai.requests[3]?.json, 'tc-pick') ?? '';
      expect(pick).not.toMatch(/^selected:/m);
      expect(pick).toContain('chosen: no; the page did not keep "Zurich Airport"');
      expect(pick).toMatch(/^next: .*combobox.*press_key ArrowDown.*Enter/m);
      await expect(tab.page.locator('#zrh')).toHaveAttribute('aria-selected', 'false');

      // The fallback the receipt names chooses it.
      suite.ai.enqueueTurn({
        toolCalls: [
          { id: 'tc-down', name: 'press_key', arguments: { key: 'ArrowDown', ref: ref('airport') } },
          { id: 'tc-enter', name: 'press_key', arguments: { key: 'Enter', ref: ref('airport') } }
        ]
      });
      suite.ai.enqueueTurn({ textChunks: ['Chose Zurich Airport.'] });
      await askAndWaitForDone(sp, 'Use the keys', 40_000);
      await expect(tab.page.locator('#zrh')).toHaveAttribute('aria-selected', 'true');
      await expect(tab.page.locator('#airport')).toHaveValue('Zurich Airport');
      assertNoHarnessErrors(harness);
    } finally {
      await harness.close();
    }
  });
});
