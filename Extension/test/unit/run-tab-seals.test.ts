import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { createRunTabsElement, fillRunTabSeals } from '@/sidepanel/components/ResultCards';

function render(options: { finished: boolean; grouped?: boolean; switched?: number[] }) {
  const doc = new Window().document as unknown as Document;
  const row = createRunTabsElement(
    {
      tabIds: [1, 2, 3],
      finished: options.finished,
      grouped: options.grouped ?? true,
      onSwitch: id => options.switched?.push(id),
      onGroup: () => {},
      onClose: () => {}
    },
    doc
  );
  doc.body.appendChild(row);
  return { doc, row };
}

const seals = (row: HTMLElement) => Array.from(row.querySelectorAll<HTMLButtonElement>('[data-testid="run-tab-seal"]'));

describe('run tab seals', () => {
  it('names the open tabs by title, falling back to host, and drops closed ones', () => {
    const { row } = render({ finished: false });
    fillRunTabSeals(row, [
      { id: 1, title: 'Hacker News', url: 'https://news.ycombinator.com/' },
      { id: 2, title: '', url: 'https://github.com/trending' },
      { id: 9, title: 'Not this run', url: 'https://example.com/' }
    ]);
    const visible = seals(row).filter(s => !s.hidden);
    expect(row.textContent).toContain('Working on:');
    expect(visible.map(s => s.textContent)).toEqual(['Hacker News', 'github.com']);
    expect(visible.map(s => s.getAttribute('aria-label'))).toEqual(['Switch to Hacker News', 'Switch to github.com']);
    expect(row.querySelector('[data-testid="run-close-tabs"]')).toBeNull();
  });

  it('switches to the tab on click', () => {
    const switched: number[] = [];
    const { row } = render({ finished: true, switched });
    fillRunTabSeals(row, [{ id: 2, title: 'GitHub', url: 'https://github.com/' }]);
    seals(row)
      .find(s => !s.hidden)
      ?.click();
    expect(switched).toEqual([2]);
    expect(row.querySelector('[data-testid="run-close-tabs"]')).not.toBeNull();
  });

  it('shows a page title only as text', () => {
    const { row } = render({ finished: false });
    fillRunTabSeals(row, [{ id: 3, title: '<img src=x onerror=alert(1)>', url: 'https://evil.example/' }]);
    expect(row.querySelector('img')).toBeNull();
    expect(seals(row).find(s => !s.hidden)?.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('hides the line when none of the run tabs is open', () => {
    const { row } = render({ finished: true });
    fillRunTabSeals(row, []);
    expect(row.querySelector<HTMLElement>('[data-run-tab-seals]')?.hidden).toBe(true);
  });
});
