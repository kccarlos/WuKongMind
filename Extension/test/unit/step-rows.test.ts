// @vitest-environment happy-dom

// Step rows speak plain words (finding 10): error codes read as words, tab ids are never shown, opening a tab does not
// read "Checked browser tabs", and "0 sources" is not shown. The 'sources' count is in run-card.test.ts.

import { afterEach, describe, expect, it } from 'vitest';
import { LOCALES, setLocale } from '@/shared/locales/i18n';
import { createRunCardElement } from '@/sidepanel/components/RunCard';
import { createToolRowElement, getPlainToolVerb } from '@/sidepanel/components/ToolRow';

afterEach(() => {
  setLocale('auto');
  document.body.replaceChildren();
});

describe('locale keys', () => {
  it('every new key exists in all three locales', () => {
    for (const key of Object.keys(LOCALES.en).filter(k => /^(sidepanel\.tool\.code\.|sidepanel\.tool\.verb\.tabs_)/.test(k))) {
      expect(LOCALES['zh-CN'][key], key).toBeTruthy();
      expect(LOCALES['zh-TW'][key], key).toBeTruthy();
    }
  });
});

const step = (toolName: string, resultSummary: string, argumentsJson = '{}', isError = false) =>
  ({
    stepNumber: 1,
    toolCallId: 'c',
    toolName,
    argumentsJson,
    resultSummary,
    isError,
    truncated: false,
    startedAt: '2026-12-04T00:00:00.000Z'
  }) as const;
const rowText = (s: ReturnType<typeof step>) =>
  createToolRowElement(s, { developerMode: false }, document).querySelector('summary')?.textContent ?? '';

describe('step rows', () => {
  it('raw error codes read as words', () => {
    const row = rowText(step('select_option', 'UNKNOWN_OPTION', '{}', true));
    expect(row).toContain('No option matches');
    expect(row).not.toContain('UNKNOWN_OPTION');
    expect(rowText(step('click', 'STALE_REF', '{}', true))).toContain('Page changed');
    expect(rowText(step('click', 'SOME_NEW_CODE', '{}', true))).toContain('Some new code');
  });

  it('never shows tab ids', () => {
    const row = rowText(step('tabs', 'Read tab 87463740 (1200 chars)', '{"action":"read","tab_id":87463740}'));
    expect(row).not.toMatch(/\d{5,}/);
    expect(row).toContain('1200 chars');
  });

  it('opening a tab reads "Opened a tab", not "Checked browser tabs"; list still checks', () => {
    expect(rowText(step('tabs', 'Opened', '{"action":"open","url":"https://a.test"}'))).toContain('Opened a tab');
    expect(rowText(step('tabs', 'Opened', '{"action":"open","url":"https://a.test"}'))).not.toContain('Checked browser tabs');
    expect(rowText(step('tabs', '3 tabs', '{"action":"list"}'))).toContain('Checked browser tabs');
    expect(getPlainToolVerb('tabs')).toBe('Checked browser tabs');
  });

  it('shows no sources when there are none, and the count when there are', () => {
    const meta = (sourceCount: number) =>
      createRunCardElement(
        {
          taskId: 'a',
          question: 'q',
          stepCount: 3,
          sourceCount,
          startedAt: 0,
          now: 5000,
          state: 'done',
          expanded: false,
          onToggle: () => undefined
        },
        document
      ).card.querySelector('[data-testid="run-meta"]')?.textContent ?? '';
    expect(meta(0)).toMatch(/^3 steps · /);
    expect(meta(0)).not.toContain('source');
    expect(meta(2)).toContain('2 sources');
  });
});
