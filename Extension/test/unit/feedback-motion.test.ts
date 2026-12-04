import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '@/shared/locales/i18n';
import type { SavedAnswerRecord } from '@/shared/types/agent';
import type { OutputReportTarget } from '@/shared/types/safety';
import { mountPageCard } from '@/sidepanel/components/PageCard';
import { createAnswerCardElement, createSummaryCardElement } from '@/sidepanel/components/ResultCards';
import { mountHistoryView } from '@/sidepanel/views/HistoryView';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..', '..');
const SIDEPANEL_HTML = readFileSync(resolve(EXTENSION_ROOT, 'src', 'sidepanel', 'sidepanel.html'), 'utf8');
const BASE_CSS = readFileSync(resolve(EXTENSION_ROOT, 'src', 'shared', 'design', 'base.css'), 'utf8');

const target: OutputReportTarget = { feature: 'agent_answer', siteUrl: 'https://example.com', pageTitle: 'Example', model: 'm', text: 'x' };

function makeDoc(html = '<!DOCTYPE html><html><body><div id="root"></div></body></html>'): { win: Window; doc: Document } {
  const win = new Window();
  win.document.write(html);
  return { win, doc: win.document as unknown as Document };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

beforeEach(() => {
  setLocale('en');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Copy confirmation', () => {
  it('swaps the copy icon for a check and announces "Copied." politely, then restores both', async () => {
    vi.useFakeTimers();
    const { win, doc } = makeDoc();
    const onCopy = vi.fn(async () => true);
    const card = createAnswerCardElement({ answer: 'The answer', developerMode: false, reportTarget: target, onCopy }, doc);
    doc.body.appendChild(card);

    const status = card.querySelector<HTMLElement>('[data-testid="copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.textContent).toBe('');

    const copyBtn = card.querySelector<HTMLButtonElement>('button[aria-label="Copy"]');
    copyBtn?.click();
    await flush();

    expect(onCopy).toHaveBeenCalledWith('The answer');
    expect(status?.textContent).toBe('Copied.');
    expect(copyBtn?.dataset.copied).toBe('true');
    expect(copyBtn?.getAttribute('aria-label')).toBe('Copy');

    vi.advanceTimersByTime(2000);
    expect(status?.textContent).toBe('');
    expect(copyBtn?.dataset.copied).toBeUndefined();
    void win.close();
  });

  it('shows no confirmation when the clipboard write fails', async () => {
    const { win, doc } = makeDoc();
    const card = createAnswerCardElement(
      { answer: 'The answer', developerMode: false, reportTarget: target, onCopy: async () => false },
      doc
    );
    card.querySelector<HTMLButtonElement>('button[aria-label="Copy"]')?.click();
    await flush();
    expect(card.querySelector('[data-testid="copy-status"]')?.textContent).toBe('');
    void win.close();
  });

  it('confirms a summary copy the same way', async () => {
    const { win, doc } = makeDoc();
    const card = createSummaryCardElement({ summaryMarkdown: 'Summary', reportTarget: target, onCopy: async () => true }, doc);
    card.querySelector<HTMLButtonElement>('button[aria-label="Copy"]')?.click();
    await flush();
    expect(card.querySelector('[data-testid="copy-status"]')?.textContent).toBe('Copied.');
    void win.close();
  });
});

describe('Skeleton loaders', () => {
  it('the page card starts as a busy skeleton and drops it once the page is known', () => {
    const { win, doc } = makeDoc(SIDEPANEL_HTML);
    const cardEl = doc.getElementById('page-card') as HTMLElement;
    expect(cardEl.getAttribute('aria-busy')).toBe('true');
    expect(cardEl.querySelector('[data-testid="skeleton"]')?.getAttribute('aria-hidden')).toBe('true');

    const card = mountPageCard(cardEl, {} as never);
    card.update({ tabId: 1, url: 'https://example.com/a', title: 'A page', host: 'example.com', kind: 'ordinaryPage' } as never);
    expect(cardEl.hasAttribute('aria-busy')).toBe(false);
    expect(cardEl.querySelector('[data-testid="skeleton"]')).toBeNull();
    expect(cardEl.querySelector('[data-testid="page-card-title"]')?.textContent).toBe('A page');
    void win.close();
  });

  it('Activity opens at once with a busy skeleton and a working close button, then shows the list', () => {
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const onClose = vi.fn();
    const history = mountHistoryView(root, {
      onClose,
      onOpenConversation: vi.fn(),
      onDeleteSavedAnswer: vi.fn(),
      onDeleteConversation: vi.fn(),
      onUnfollowTopic: vi.fn()
    });

    history.open(null, 'saved');
    const panel = root.querySelector<HTMLElement>('[role="tabpanel"]');
    expect(root.hidden).toBe(false);
    expect(panel?.getAttribute('aria-busy')).toBe('true');
    expect(panel?.querySelector('[data-testid="skeleton"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="activity-item"]')).toBeNull();
    expect(root.textContent).not.toContain('No saved');

    const answer: SavedAnswerRecord = {
      id: 'ans-1',
      taskId: 't-1',
      host: 'example.com',
      siteUrl: 'https://example.com',
      prompt: 'Explain caching',
      answer: 'Caching stores responses.',
      sources: [],
      createdAt: 100
    };
    history.updateData({ savedAnswers: [answer], conversations: [], watched: [] });
    const filled = root.querySelector<HTMLElement>('[role="tabpanel"]');
    expect(filled?.hasAttribute('aria-busy')).toBe(false);
    expect(root.querySelector('[data-testid="skeleton"]')).toBeNull();
    expect(root.querySelectorAll('[data-testid="activity-item"]').length).toBe(1);

    history.open(null, 'saved');
    root.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(root.hidden).toBe(true);

    history.dispose();
    void win.close();
  });
});

describe('Press feedback and skeleton styles', () => {
  const motionBlock = BASE_CSS.slice(BASE_CSS.indexOf('@media (prefers-reduced-motion: no-preference)'));

  it('buttons and seal buttons scale down on press only when Reduce Motion is off', () => {
    const pressRule = /:is\(\.wk-btn, button\.wk-seal\):active:not\(:disabled\)\s*\{\s*transform: scale\(0\.96\);/;
    expect(BASE_CSS).toMatch(pressRule);
    expect(motionBlock.slice(0, motionBlock.indexOf('/* Squared Seal'))).toMatch(pressRule);
  });

  it('skeleton blocks are flat hairline fills with no gradient', () => {
    const skeleton = BASE_CSS.slice(BASE_CSS.indexOf('.wk-skeleton-line {'));
    const rule = skeleton.slice(0, skeleton.indexOf('}'));
    expect(rule).toContain('background-color: var(--hairline)');
    expect(rule).not.toMatch(/gradient/);
  });
});
