import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { renderSafeMarkdown } from '@/sidepanel/components/markdown';
import { createSourcesListElement } from '@/sidepanel/components/ResultCards';
import { mountSuggestionRow } from '@/sidepanel/components/SuggestionRow';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');
const SIDEPANEL_CSS = read('src/sidepanel/sidepanel.css');
const SETTINGS_CSS = read('src/settings/settings.css');
const TOKENS_CSS = read('src/shared/design/tokens.css');

const makeDoc = () => new Window().document as unknown as Document;

/** The declarations of the first rule whose selector list is exactly `selector`. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css)?.[1] ?? '';
}

describe('citation seals sit tight after the cited word', () => {
  const render = (markdown: string) => {
    const doc = makeDoc();
    const el = doc.createElement('p');
    renderSafeMarkdown(el, markdown);
    return el;
  };

  it('drops the space before the seal and the space before the punctuation after it', () => {
    const el = render('It explains how the site is laid out [1] , and why [2]. Done [3] ; ok');
    expect(el.querySelectorAll('.wk-citation-chip')).toHaveLength(3);
    expect(el.textContent?.trim()).toBe('It explains how the site is laid out[1], and why[2]. Done[3]; ok');
  });

  it('keeps the space after a seal that is followed by a word', () => {
    expect(render('A claim [1] and more').textContent?.trim()).toBe('A claim[1] and more');
  });

  it('keeps the space before a bare #N post reference', () => {
    expect(render('It has accepted answer #2 by bob.').textContent?.trim()).toBe('It has accepted answer #2 by bob.');
  });

  it('leaves two seals in a row apart', () => {
    expect(render('A claim [1] [2] end').textContent?.trim()).toBe('A claim[1] [2] end');
  });
});

describe('suggestion row above the composer', () => {
  it('shows at most two seals, never a scrolling row', () => {
    const doc = makeDoc();
    const el = doc.createElement('section');
    const row = mountSuggestionRow(el, { onFillComposer: () => {}, onSubmitPrompt: () => {} });
    row.update({ url: 'https://example.com/a', title: 'A', host: 'example.com', kind: 'ordinaryPage', adapter: null }, []);
    expect(el.querySelectorAll('button')).toHaveLength(2);
    const css = rule(SIDEPANEL_CSS, '.wk-suggestions');
    expect(css).toContain('flex-wrap: wrap');
    expect(css).not.toMatch(/overflow-x|nowrap/);
  });

  it('puts "Ask the forum" in the top two on a thread', () => {
    const doc = makeDoc();
    const el = doc.createElement('section');
    const row = mountSuggestionRow(el, { onFillComposer: () => {}, onSubmitPrompt: () => {} });
    row.update(
      {
        url: 'https://f.example/t/1',
        title: 'T',
        host: 'f.example',
        kind: 'forumThread',
        siteId: 'discourse',
        adapter: 'discourse',
        topicId: '1',
        isFollowing: false
      },
      []
    );
    const ids = Array.from(el.querySelectorAll('button')).map(b => b.dataset.suggestionId);
    expect(ids).toEqual(['summarize-thread', 'search-site']);
  });
});

describe('source row keeps its open-in-tab icon on the same line', () => {
  it('wraps the title in a truncating span next to the icon', () => {
    const section = createSourcesListElement([{ url: 'https://example.com/a', title: 'A very long source title' }], makeDoc());
    const link = section?.querySelector('.wk-source-link');
    expect(link?.querySelector(':scope > .wk-source-title')?.textContent).toBe('A very long source title');
    expect(link?.querySelector(':scope > svg')).not.toBeNull();
    const css = rule(SIDEPANEL_CSS, '.wk-source-link');
    expect(css).toContain('display: flex');
    expect(rule(SIDEPANEL_CSS, '.wk-source-title')).toContain('text-overflow: ellipsis');
  });
});

describe('headings follow the 13px density scale', () => {
  it('maps the headline token to the answer size on the side panel and embedded Settings', () => {
    expect(rule(TOKENS_CSS, ':root[data-surface="sidepanel"],\n  :root[data-embedded="true"]')).toContain(
      '--type-headline-size: var(--type-answer-size)'
    );
    expect(rule(SETTINGS_CSS, ':root[data-embedded="true"] .wk-type-title')).toContain('--type-headline-size');
  });

  it('truncates the This page popover title to one line', () => {
    const popover = read('src/sidepanel/views/ThisPagePopover.ts');
    expect(popover).toMatch(/heading\.className = 'wk-type-headline wk-truncate'/);
  });
});

describe('embedded Settings tabs', () => {
  it('wrap instead of clipping, so every tab stays reachable', () => {
    const css = rule(SETTINGS_CSS, ':root[data-embedded="true"] .wk-settings-nav-list');
    expect(css).not.toMatch(/nowrap|overflow-x/);
  });
});

describe('page popover host', () => {
  it('has no underline while the popover is open unless it has keyboard focus', () => {
    expect(SIDEPANEL_CSS).toMatch(
      /:root:has\(\.wk-this-page-popover:popover-open[^{]*\.wk-sp-site:not\(:focus-visible\) \.wk-sp-site-name/
    );
  });
});
