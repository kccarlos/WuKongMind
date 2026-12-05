import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG
} from '@/shared/types/config';
import type { StoredTaskRecord } from '@/shared/types/agent';
import type { SidePanelChromeApiLike } from '@/sidepanel/rpc';
import { initSidePanel } from '@/sidepanel/sidepanel';
import { reconcileChildren, TurnNodes } from '@/sidepanel/transcript-nodes';

// A long conversation must not rebuild (or re-parse the markdown of) every finished turn on each update.

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const newDoc = (): Document => {
  const win = new Window();
  cleanups.push(() => void win.close());
  return win.document as unknown as Document;
};

describe('TurnNodes', () => {
  it('reuses a node while its key matches, rebuilds when the key changes, and always builds with a null key', () => {
    const doc = newDoc();
    const nodes = new TurnNodes();
    const build = vi.fn(() => doc.createElement('div'));
    const a = nodes.get('a', 'k1', build);
    nodes.commit();
    expect(nodes.get('a', 'k1', build)).toBe(a);
    expect(build).toHaveBeenCalledTimes(1);
    nodes.commit();
    const a2 = nodes.get('a', 'k2', build);
    expect(a2).not.toBe(a);
    nodes.commit();
    expect(nodes.get('a', null, build)).not.toBe(a2);
    expect(nodes.get('a', null, build)).not.toBe(a2);
    expect(build).toHaveBeenCalledTimes(4);
  });

  it('forgets turns a render did not ask for, so a cleared conversation does not come back', () => {
    const doc = newDoc();
    const nodes = new TurnNodes();
    const a = nodes.get('a', 'k', () => doc.createElement('div'));
    nodes.commit();
    nodes.commit();
    expect(nodes.get('a', 'k', () => doc.createElement('div'))).not.toBe(a);
  });
});

describe('reconcileChildren', () => {
  const ids = (parent: Element): string[] => [...parent.children].map(el => el.id);

  it('appends and removes without detaching the nodes that stay', () => {
    const doc = newDoc();
    const parent = doc.createElement('div');
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => Object.assign(doc.createElement('div'), { id })) as HTMLElement[];
    reconcileChildren(parent, [a, b, c] as HTMLElement[]);
    expect(ids(parent)).toEqual(['a', 'b', 'c']);

    const removeSpy = vi.spyOn(parent, 'insertBefore');
    reconcileChildren(parent, [a, c, d] as HTMLElement[]);
    expect(ids(parent)).toEqual(['a', 'c', 'd']);
    // Only the new node was inserted: a and c never left the document (their entry animation and focus survive).
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy.mock.calls[0]?.[0]).toBe(d);
  });

  it('follows a new order and an emptied list', () => {
    const doc = newDoc();
    const parent = doc.createElement('div');
    const [a, b, c] = ['a', 'b', 'c'].map(id => Object.assign(doc.createElement('div'), { id })) as HTMLElement[];
    reconcileChildren(parent, [a, b, c] as HTMLElement[]);
    reconcileChildren(parent, [c, a, b] as HTMLElement[]);
    expect(ids(parent)).toEqual(['c', 'a', 'b']);
    reconcileChildren(parent, []);
    expect(parent.children.length).toBe(0);
  });
});

const HTML = readFileSync(resolve(import.meta.dirname, '..', '..', 'src/sidepanel/sidepanel.html'), 'utf8');

const task = (id: string, status: StoredTaskRecord['status'], answer?: string, steps = 1): StoredTaskRecord =>
  ({
    id,
    conversationId: 'conv-1',
    resourceKey: 'tab:7',
    tabId: 7,
    status,
    phase: 'done',
    statusText: '',
    limits: {},
    summary: {
      id: `${id}-run`,
      taskId: id,
      tabId: 7,
      prompt: `Question ${id}`,
      status: status === 'completed' ? 'completed' : 'running',
      origin: 'typed',
      pageUrl: 'https://example.com/page',
      stepCount: steps,
      usage: { inputTokens: 1, outputTokens: 1 },
      ...(answer ? { answer } : {}),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    steps: Array.from({ length: steps }, (_, i) => ({
      toolCallId: `${id}-tc-${i}`,
      toolName: 'read_page',
      argumentsSummary: '{}',
      resultSummary: 'ok',
      isError: false,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z'
    })),
    cookiesScrubbed: true,
    touchedHosts: [],
    createdAt: Date.now(),
    updatedAt: steps,
    startedAt: Date.now(),
    completedAt: Date.now()
  }) as unknown as StoredTaskRecord;

describe('Side panel transcript on a long conversation', () => {
  it('keeps finished run cards in place across updates and rebuilds only the live run', async () => {
    const win = new Window();
    win.document.write(HTML);
    const doc = win.document as unknown as Document;
    const tasks = new Map<string, StoredTaskRecord>();
    const listeners: Array<(m: unknown, sender: unknown, send: (r?: unknown) => void) => unknown> = [];
    const config = {
      general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1 },
      roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } },
      safety: { ...DEFAULT_SYNC_SAFETY_CONFIG },
      voice: { ...DEFAULT_SYNC_VOICE_CONFIG },
      consent: { ...DEFAULT_LOCAL_CONSENT_STATE },
      flags: { ...DEFAULT_LOCAL_FLAGS_STATE, onboardingCompleted: true },
      providers: { openai: { hasApiKey: true } }
    };
    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-long-convo',
        sendMessage: vi.fn(async (msg: unknown) => {
          const { action, payload } = msg as { action: string; payload?: { taskId?: string } };
          switch (action) {
            case 'getConfig':
              return { success: true, data: config };
            case 'getPageContext':
              return { success: true, data: { tabId: 7, url: 'https://example.com/page', title: 'Page', host: 'example.com' } };
            case 'getTask':
              return { success: true, data: { task: tasks.get(payload?.taskId ?? '') ?? null } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn((l: (typeof listeners)[number]) => void listeners.push(l)), removeListener: vi.fn() }
      }
    };
    const handle = initSidePanel({ doc, search: '?tabId=7', chrome: chromeMock, hasHostPermissionFn: async () => true });
    cleanups.push(() => {
      handle.dispose();
      void win.close();
    });
    await handle.ready;
    const slot = doc.getElementById('messages-slot') as HTMLElement;
    const emit = (message: unknown): void => {
      for (const l of listeners) l(message, {}, () => {});
    };
    const update = async (t: StoredTaskRecord, count: number): Promise<void> => {
      tasks.set(t.id, t);
      emit({ action: 'taskUpdated', task: t.summary });
      await vi.waitFor(() => {
        const card = slot.querySelector<HTMLElement>(`.wk-task-turn[data-task-id="${t.id}"]`);
        expect(slot.querySelectorAll('.wk-task-turn').length).toBe(count);
        expect(card?.querySelectorAll('[data-testid="tool-row"]').length).toBe(t.steps.length);
      });
    };

    await update(task('t1', 'completed', '**First** answer'), 1);
    await update(task('t2', 'completed', 'Second answer'), 2);
    const first = slot.querySelector('.wk-task-turn[data-task-id="t1"]');
    const firstAnswer = first?.querySelector('.wk-answer-card');
    expect(firstAnswer?.querySelector('strong')?.textContent).toBe('First');

    // A live run adds steps: the finished cards stay the very same nodes, the live one is rebuilt each time.
    await update(task('t3', 'running', undefined, 1), 3);
    const live1 = slot.querySelector('.wk-task-turn[data-task-id="t3"]');
    await update(task('t3', 'running', undefined, 2), 3);
    const live2 = slot.querySelector('.wk-task-turn[data-task-id="t3"]');
    expect(live2).not.toBe(live1);
    expect(slot.querySelector('.wk-task-turn[data-task-id="t1"]')).toBe(first);
    expect(first?.querySelector('.wk-answer-card')).toBe(firstAnswer);
    expect([...slot.children].map(el => (el as HTMLElement).dataset.taskId)).toEqual(['t1', 't2', 't3']);

    // Streaming goes to the live run's body only.
    emit({ action: 'taskStream', taskId: 't3', delta: 'Strea' });
    emit({ action: 'taskStream', taskId: 't3', delta: 'ming' });
    await vi.waitFor(() => expect(live2?.querySelector('.wk-markdown')?.textContent).toContain('Streaming'));
    expect(slot.querySelector('.wk-task-turn[data-task-id="t1"]')).toBe(first);

    // The live run finishes: it is rebuilt with its answer card, the runs before it stay.
    const second = slot.querySelector('.wk-task-turn[data-task-id="t2"]');
    await update(task('t3', 'completed', 'Third answer', 2), 3);
    await vi.waitFor(() =>
      expect(slot.querySelector('.wk-task-turn[data-task-id="t3"] .wk-answer-card')?.textContent).toContain('Third answer')
    );
    expect(slot.querySelector('.wk-task-turn[data-task-id="t1"]')).toBe(first);
    expect(slot.querySelector('.wk-task-turn[data-task-id="t2"]')).toBe(second);

    // A finished run whose summary changes later (its tabs grouped) is rebuilt even though updatedAt did not move.
    const grouped = task('t1', 'completed', '**First** answer');
    grouped.summary = { ...grouped.summary, openedTabIds: [11], tabGroupId: 5 };
    tasks.set('t1', grouped);
    emit({ action: 'taskUpdated', task: grouped.summary });
    await vi.waitFor(() => expect(slot.querySelector('.wk-task-turn[data-task-id="t1"]')).not.toBe(first));
    expect(slot.querySelector('.wk-task-turn[data-task-id="t2"]')).toBe(second);
    expect([...slot.children].map(el => (el as HTMLElement).dataset.taskId)).toEqual(['t1', 't2', 't3']);
  });
});
