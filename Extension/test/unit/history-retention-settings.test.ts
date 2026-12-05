import { Window } from 'happy-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSyncExportSection } from '@/settings/sections/sync-export-section';
import type { SettingsContext } from '@/settings/types';
import { setLocale } from '@/shared/locales/i18n';

interface Harness {
  readonly doc: Document;
  readonly select: HTMLSelectElement;
  readonly calls: Array<{ action: string; payload?: unknown }>;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

async function mount(initialDays: number, expiredCount: number): Promise<Harness> {
  const win = new Window();
  const doc = win.document as unknown as Document;
  const calls: Harness['calls'] = [];
  const sendMessage = vi.fn(async (action: string, payload?: unknown) => {
    calls.push({ action, payload });
    if (action === 'getHistoryRetention') return { success: true, data: { days: initialDays } };
    if (action === 'previewHistoryRetention') return { success: true, data: { count: expiredCount } };
    if (action === 'setHistoryRetention') return { success: true, data: { days: (payload as { days: number }).days } };
    return { success: true, data: {} };
  });
  const ctx = { doc, sendMessage, announceStatus: vi.fn(), announceAlert: vi.fn() } as unknown as SettingsContext;
  const section = createSyncExportSection(ctx);
  doc.body.appendChild(section.element);
  section.hydrate({} as Parameters<typeof section.hydrate>[0]);
  await flush();
  const select = doc.querySelector('[data-testid="history-retention-select"]') as HTMLSelectElement;
  return { doc, select, calls };
}

function choose(h: Harness, value: string): void {
  h.select.value = value;
  const view = h.doc.defaultView as unknown as typeof globalThis;
  h.select.dispatchEvent(new view.Event('change'));
}

const sets = (h: Harness) => h.calls.filter(c => c.action === 'setHistoryRetention').map(c => (c.payload as { days: number }).days);
const confirmBox = (h: Harness) => h.doc.querySelector<HTMLElement>('[data-testid="history-retention-confirm"]');

beforeEach(() => {
  setLocale('en');
});

describe('Shorter History limit asks first', () => {
  it('Forever → 30 days with old conversations asks with the count; Cancel restores Forever', async () => {
    const h = await mount(0, 3);
    expect(h.select.value).toBe('0');
    choose(h, '30');
    await flush();
    expect(confirmBox(h)?.hidden).toBe(false);
    expect(confirmBox(h)?.getAttribute('aria-labelledby')).toBe('wk-history-retention-confirm-text');
    expect(h.doc.activeElement?.getAttribute('data-testid')).toBe('history-retention-delete');
    expect(confirmBox(h)?.textContent).toContain('This will delete 3 conversations older than 30 days now. Kept conversations stay.');
    expect(sets(h)).toEqual([]);
    confirmBox(h)?.querySelector<HTMLButtonElement>('[data-testid="history-retention-cancel"]')?.click();
    await flush();
    expect(h.select.value).toBe('0');
    expect(confirmBox(h)?.hidden).toBe(true);
    expect(sets(h)).toEqual([]);
  });

  it('confirming saves the shorter limit', async () => {
    const h = await mount(90, 1);
    choose(h, '7');
    await flush();
    expect(confirmBox(h)?.textContent).toContain('This will delete 1 conversation older than 7 days now.');
    confirmBox(h)?.querySelector<HTMLButtonElement>('[data-testid="history-retention-delete"]')?.click();
    await flush();
    expect(sets(h)).toEqual([7]);
    expect(confirmBox(h)?.hidden).toBe(true);
  });

  it('saves without asking when nothing would be deleted, or the limit gets longer or Forever', async () => {
    const none = await mount(0, 0);
    choose(none, '7');
    await flush();
    expect(confirmBox(none)?.hidden).toBe(true);
    expect(sets(none)).toEqual([7]);

    const longer = await mount(7, 5);
    choose(longer, '90');
    await flush();
    choose(longer, '0');
    await flush();
    expect(longer.calls.some(c => c.action === 'previewHistoryRetention')).toBe(false);
    expect(sets(longer)).toEqual([90, 0]);
  });
});
