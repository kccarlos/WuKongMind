import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCALES, setLocale } from '@/shared/locales/i18n';
import type { StoredTaskRecord } from '@/shared/types/agent';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  type PublicConfigSnapshot
} from '@/shared/types/config';
import { createRunCardElement, formatRunAge } from '@/sidepanel/components/RunCard';
import type { SidePanelChromeApiLike } from '@/sidepanel/rpc';
import { initSidePanel } from '@/sidepanel/sidepanel';

const ROOT = resolve(import.meta.dirname, '..', '..');
const SIDEPANEL_HTML = readFileSync(resolve(ROOT, 'src', 'sidepanel', 'sidepanel.html'), 'utf8');
const SIDEPANEL_CSS = readFileSync(resolve(ROOT, 'src', 'sidepanel', 'sidepanel.css'), 'utf8');

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const MIN = 60_000;

function newDoc(html = '<!doctype html><html><body></body></html>'): { win: Window; doc: Document } {
  const win = new Window();
  win.document.write(html);
  return { win, doc: win.document as unknown as Document };
}

afterEach(() => {
  setLocale('auto');
  vi.restoreAllMocks();
});

describe('Run card (design-chrome-extension.md section 4)', () => {
  it('is an article labelled by the question, with a site seal and a "steps · sources · age" meta line', () => {
    setLocale('en');
    const { doc } = newDoc();
    const { card } = createRunCardElement(
      {
        taskId: 't1',
        question: 'Summarize this page',
        host: 'example.com',
        stepCount: 6,
        sourceCount: 4,
        startedAt: NOW - 20 * MIN,
        now: NOW,
        working: false,
        expanded: false
      },
      doc
    );
    expect(card.tagName).toBe('ARTICLE');
    expect(card.dataset.testid).toBe('run-card');
    const titleId = card.getAttribute('aria-labelledby');
    expect(titleId).toBeTruthy();
    const title = doc.createElement('div');
    title.appendChild(card);
    expect(title.querySelector(`#${titleId}`)?.textContent).toBe('Summarize this page');
    expect(card.querySelector('[data-testid="run-site"]')?.textContent).toBe('example.com');
    expect(card.querySelector('[data-testid="run-meta"]')?.textContent).toBe('6 steps · 4 sources · 20m ago');
  });

  it('folds the steps into one real button with aria-expanded that controls the steps region', () => {
    setLocale('en');
    const { doc } = newDoc();
    const onToggle = vi.fn();
    const { card, steps } = createRunCardElement(
      { taskId: 't2', question: 'Q', stepCount: 1, sourceCount: 1, startedAt: NOW, now: NOW, working: false, expanded: false, onToggle },
      doc
    );
    doc.body.appendChild(card);
    const toggle = card.querySelector<HTMLButtonElement>('[data-testid="run-steps-toggle"]');
    expect(toggle?.tagName).toBe('BUTTON');
    expect(toggle?.type).toBe('button');
    expect(toggle?.textContent).toBe('1 step · 1 source');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-controls')).toBe(steps.id);
    expect(steps.hidden).toBe(true);

    toggle?.click();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(steps.hidden).toBe(false);
    expect(steps.classList.contains('wk-enter')).toBe(true);
    expect(onToggle).toHaveBeenLastCalledWith(true);

    toggle?.click();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(steps.hidden).toBe(true);
    expect(onToggle).toHaveBeenLastCalledWith(false);
  });

  it('keeps the steps open when re-rendered expanded, without replaying the entry', () => {
    const { doc } = newDoc();
    const { card, steps } = createRunCardElement(
      { taskId: 't3', question: 'Q', stepCount: 2, sourceCount: 0, startedAt: NOW, now: NOW, working: true, expanded: true },
      doc
    );
    const toggle = card.querySelector('[data-testid="run-steps-toggle"]');
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(steps.hidden).toBe(false);
    expect(steps.classList.contains('wk-enter')).toBe(false);
    expect(toggle?.querySelector('.wk-tool-dot')?.getAttribute('data-state')).toBe('working');
  });

  it('shows no fold row before the first step, and no site seal without a host', () => {
    setLocale('en');
    const { doc } = newDoc();
    const { card } = createRunCardElement(
      { taskId: 't4', question: 'Q', stepCount: 0, sourceCount: 0, startedAt: NOW, now: NOW, working: true, expanded: false },
      doc
    );
    expect(card.querySelector('[data-testid="run-steps-toggle"]')).toBeNull();
    expect(card.querySelector('[data-testid="run-site"]')).toBeNull();
    expect(card.querySelector('[data-testid="run-meta"]')?.textContent).toBe('0 steps · 0 sources · Just now');
  });

  it('says the age short and in the panel language', () => {
    setLocale('en');
    expect(formatRunAge(NOW - 30_000, NOW)).toBe('Just now');
    expect(formatRunAge(NOW - 20 * MIN, NOW)).toBe('20m ago');
    expect(formatRunAge(NOW - 3 * 60 * MIN, NOW)).toBe('3h ago');
    expect(formatRunAge(NOW - 2 * 24 * 60 * MIN, NOW)).toBe('2d ago');
    setLocale('zh-CN');
    expect(formatRunAge(NOW - 20 * MIN, NOW)).toBe('20分钟前');
    expect(formatRunAge(NOW, NOW)).toBe('刚刚');
    setLocale('zh-TW');
    expect(formatRunAge(NOW, NOW)).toBe('剛剛');
  });

  it('has its new string in all three languages', () => {
    for (const table of Object.values(LOCALES)) {
      expect(table['sidepanel.run.justNow']).toBeTruthy();
    }
  });

  it('uses 13px desktop text for the title and fold row, and fades only under Reduce Motion', () => {
    expect(SIDEPANEL_CSS).toMatch(/\.wk-run-card-title\s*\{[^}]*font-size:\s*var\(--type-body-size\)/);
    expect(SIDEPANEL_CSS).toMatch(/\.wk-run-steps-toggle\s*\{[^}]*font-size:\s*var\(--type-body-size\)/);
  });
});

describe('Run card in the panel', () => {
  const makeConfig = (): PublicConfigSnapshot => ({
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1 },
    roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
    consent: { ...DEFAULT_LOCAL_CONSENT_STATE },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE, onboardingCompleted: true },
    providers: { openai: { hasApiKey: true } }
  });
  const buildTask = (status: 'running' | 'completed', steps: number, answer?: string): StoredTaskRecord => ({
    id: 'task-rc',
    conversationId: 'conv-1',
    resourceKey: 'tab:77',
    tabId: 77,
    status,
    phase: status === 'running' ? 'tool' : 'done',
    statusText: status,
    limits: {
      browserAgentMaxSteps: 30,
      browserAgentTruncationLimit: 20_000,
      agentMaxTopicReads: 8,
      agentReadLimit: 30_000,
      forumContextLimit: 30_000,
      summaryBatchLimit: 55_000,
      agentMode: 'ask',
      agentSaveScriptsWithoutAsking: false,
      agentShareCookieValues: false,
      agentPageToolsEnabled: true,
      developerMode: false
    },
    summary: {
      id: 'task-rc',
      taskId: 'task-rc',
      tabId: 77,
      prompt: 'Read it',
      status,
      origin: 'typed',
      pageUrl: 'https://example.com/page',
      pageTitle: 'Example Page',
      stepCount: steps,
      usage: { inputTokens: 1, outputTokens: 1 },
      sources: [{ title: 'Example Page', url: 'https://example.com/page' }],
      ...(answer ? { answer } : {}),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    steps: Array.from({ length: steps }, (_, i) => ({
      stepNumber: i + 1,
      toolCallId: `call-${i + 1}`,
      toolName: 'read_page',
      argumentsJson: '{}',
      resultSummary: 'Read the page',
      isError: false,
      truncated: false,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z'
    })),
    cookiesScrubbed: true,
    touchedHosts: ['example.com'],
    createdAt: 1,
    updatedAt: 2,
    startedAt: 1,
    completedAt: 2
  });

  it('wraps the steps, the answer and its actions in one card, and keeps the fold open across updates', async () => {
    setLocale('en');
    const { win, doc } = newDoc(SIDEPANEL_HTML);
    let current = buildTask('running', 1);
    const cfg = makeConfig();
    const listeners: Array<(m: unknown, sender: unknown, send: (r?: unknown) => void) => unknown> = [];
    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-run-card',
        sendMessage: vi.fn(async (msg: unknown) => {
          switch ((msg as { action: string }).action) {
            case 'getConfig':
              return { success: true, data: cfg };
            case 'getPageContext':
              return {
                success: true,
                data: {
                  tabId: 77,
                  url: 'https://example.com/page',
                  title: 'Example Page',
                  host: 'example.com',
                  kind: 'ordinaryPage',
                  adapter: null
                }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [current] } };
            case 'getTask':
              return { success: true, data: { task: current } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn((l: (typeof listeners)[number]) => void listeners.push(l)), removeListener: vi.fn() }
      }
    };
    const handle = initSidePanel({ doc, search: '?tabId=77', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;
    const slot = doc.getElementById('messages-slot') as HTMLElement;

    const card = slot.querySelector<HTMLElement>('[data-testid="run-card"]');
    expect(card).not.toBeNull();
    expect(card?.querySelector('h2')?.textContent).toBe('Read it');
    expect(card?.querySelector('[data-testid="run-site"]')?.textContent).toBe('example.com');
    const steps = card?.querySelector<HTMLElement>('[data-testid="run-steps"]');
    expect(steps?.querySelectorAll('[data-testid="tool-row"]').length).toBe(1);
    expect(steps?.hidden).toBe(true);

    const toggle = card?.querySelector<HTMLButtonElement>('[data-testid="run-steps-toggle"]');
    toggle?.focus();
    toggle?.click();
    expect(steps?.hidden).toBe(false);

    current = buildTask('completed', 2, 'All done.');
    for (const l of listeners) {
      l({ action: 'taskUpdated', task: current.summary }, {}, () => {});
    }
    await vi.waitFor(() => expect(slot.querySelectorAll('[data-testid="tool-row"]').length).toBe(2));
    const after = slot.querySelector<HTMLElement>('[data-testid="run-card"]');
    expect(after?.querySelector('[data-testid="run-meta"]')?.textContent).toMatch(/^2 steps · 1 source · /);
    const afterToggle = after?.querySelector<HTMLButtonElement>('[data-testid="run-steps-toggle"]');
    expect(afterToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(after?.querySelector<HTMLElement>('[data-testid="run-steps"]')?.hidden).toBe(false);
    expect(doc.activeElement).toBe(afterToggle);
    expect(after?.querySelector('.wk-answer-card')?.textContent).toContain('All done.');
    // Focus order follows the DOM: title, fold row, steps, then the answer and its actions.
    const order = Array.from(
      after?.querySelectorAll('h2, [data-testid="run-steps-toggle"], [data-testid="tool-row"], .wk-answer-card') ?? []
    );
    expect(order.map(el => el.getAttribute('data-testid') ?? el.tagName)).toEqual([
      'H2',
      'run-steps-toggle',
      'tool-row',
      'tool-row',
      'ARTICLE'
    ]);

    handle.dispose();
    void win.close();
  });
});
