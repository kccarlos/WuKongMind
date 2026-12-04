import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import { setLocale } from '@/shared/locales/i18n';
import { mountSiteInspectorView } from '@/sidepanel/views/DeveloperViews';
import { mountHistoryView } from '@/sidepanel/views/HistoryView';
import { changeView } from '@/sidepanel/view-motion';

setLocale('en');

const SNAPSHOT = {
  host: 'example.test',
  state: 'unknown',
  slots: [],
  discoveredTools: [],
  nativeModelContextDetected: false,
  droppedToolsCount: 0,
  log: [],
  siteNotesPath: '',
  hasSiteNotes: false
} as never;

const makeDoc = (reduced: boolean): Document => {
  const win = new Window({ url: 'https://example.test/' });
  const doc = win.document as unknown as Document;
  Object.defineProperty(win, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({ matches: query.includes('reduce') ? reduced : false, media: query })
  });
  return doc;
};

/** Spies on Element.animate for one element (happy-dom has no Web Animations). */
const spyAnimate = (el: Element) => {
  const animate = vi.fn();
  Object.defineProperty(el, 'animate', { configurable: true, value: animate });
  return animate;
};

describe('changeView — main view switches update at once and fade the incoming view in', () => {
  it('runs the update synchronously, then fades the incoming view from transparent with the motion tokens', () => {
    const doc = makeDoc(false);
    doc.documentElement.style.setProperty('--motion-quick', '180ms');
    doc.documentElement.style.setProperty('--motion-ease-out', 'cubic-bezier(0.2, 0.8, 0.2, 1)');
    const drawer = doc.createElement('aside');
    doc.body.appendChild(drawer);
    const animate = spyAnimate(drawer);
    const order: string[] = [];
    changeView(
      doc,
      () => order.push('update'),
      () => {
        order.push('entering');
        return drawer;
      }
    );
    expect(order).toEqual(['update', 'entering']);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    expect(animate.mock.calls[0]?.[1]).toMatchObject({ duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
    // No fill: nothing stays behind once the fade ends.
    expect(animate.mock.calls[0]?.[1]).not.toHaveProperty('fill');
  });

  it('fades each element of a collection (History fades its contents, not the opaque drawer)', () => {
    const doc = makeDoc(false);
    const drawer = doc.createElement('aside');
    drawer.append(doc.createElement('div'), doc.createElement('div'));
    const spies = Array.from(drawer.children).map(child => spyAnimate(child));
    const drawerSpy = spyAnimate(drawer);
    changeView(
      doc,
      () => {},
      () => drawer.children
    );
    for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);
    expect(drawerSpy).not.toHaveBeenCalled();
  });

  it('only updates under Reduce Motion', () => {
    const doc = makeDoc(true);
    const drawer = doc.createElement('aside');
    const animate = spyAnimate(drawer);
    const update = vi.fn();
    changeView(doc, update, () => drawer);
    expect(update).toHaveBeenCalledTimes(1);
    expect(animate).not.toHaveBeenCalled();
  });

  it('only updates when matchMedia or Element.animate is missing', () => {
    const doc = makeDoc(false);
    Object.defineProperty(doc.defaultView, 'matchMedia', { configurable: true, value: undefined });
    const update = vi.fn();
    const drawer = doc.createElement('aside');
    const animate = spyAnimate(drawer);
    changeView(doc, update, () => drawer);
    expect(update).toHaveBeenCalledTimes(1);
    expect(animate).not.toHaveBeenCalled();

    const doc2 = makeDoc(false);
    const update2 = vi.fn();
    expect(() => changeView(doc2, update2, () => null)).not.toThrow();
    expect(update2).toHaveBeenCalledTimes(1);
  });
});

describe('Drawers route open/close through the view switch and keep their focus callbacks', () => {
  const emptyHistory = { savedAnswers: [], conversations: [], watched: [] };

  it('History closes through changeView; the chat fades in and onClose (focus return) runs synchronously, once', () => {
    const doc = makeDoc(false);
    const container = doc.createElement('aside');
    const app = doc.createElement('main');
    doc.body.append(app, container);
    const animate = spyAnimate(app);
    const onClose = vi.fn();
    const view = mountHistoryView(container, {
      onClose,
      onOpenConversation: vi.fn(),
      onDeleteSavedAnswer: vi.fn(),
      onDeleteConversation: vi.fn(),
      onUnfollowTopic: vi.fn(),
      changeView: update => changeView(doc, update, () => app)
    });
    view.open(emptyHistory);
    expect(container.hidden).toBe(false);

    const KeyboardEventCtor = (doc.defaultView as unknown as typeof globalThis).KeyboardEvent;
    doc.dispatchEvent(new KeyboardEventCtor('keydown', { key: 'Escape' }));
    expect(container.hidden).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(animate).toHaveBeenCalledTimes(1);
    view.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    view.dispose();
  });

  it('History without a changeView callback closes as before', () => {
    const doc = makeDoc(false);
    const container = doc.createElement('aside');
    doc.body.appendChild(container);
    const onClose = vi.fn();
    const view = mountHistoryView(container, {
      onClose,
      onOpenConversation: vi.fn(),
      onDeleteSavedAnswer: vi.fn(),
      onDeleteConversation: vi.fn(),
      onUnfollowTopic: vi.fn()
    });
    view.open(emptyHistory);
    view.close();
    expect(container.hidden).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    view.dispose();
  });

  it('Site Inspector closes through changeView', () => {
    const doc = makeDoc(false);
    const container = doc.createElement('aside');
    const app = doc.createElement('main');
    doc.body.append(app, container);
    const animate = spyAnimate(app);
    const onClose = vi.fn();
    const view = mountSiteInspectorView(container, {
      onClose,
      onTrialTool: vi.fn(),
      onForgetSite: vi.fn(),
      changeView: update => changeView(doc, update, () => app)
    });
    view.open(SNAPSHOT);
    view.close();
    expect(container.hidden).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(animate).toHaveBeenCalledTimes(1);
    view.dispose();
  });
});

describe('Motion CSS contract', () => {
  const css = readFileSync(resolve(__dirname, '../../src/sidepanel/sidepanel.css'), 'utf8');
  const noPreference = css.slice(css.indexOf('/* View and popover motion */'));

  it('keeps view, popover, dialog and drawer motion inside a no-preference media block', () => {
    expect(noPreference).toContain('@media (prefers-reduced-motion: no-preference)');
    for (const needle of ['[popover]', 'dialog', '::backdrop', '@starting-style', 'allow-discrete', 'scale: 0.97']) {
      expect(noPreference).toContain(needle);
    }
  });

  it('uses only motion tokens up to --motion-smooth (no raw durations)', () => {
    const block = noPreference.slice(0, noPreference.indexOf('/* End view and popover motion */'));
    expect(block).not.toMatch(/\b\d+m?s\b/);
    expect(block).not.toContain('--motion-done-close');
  });
});
