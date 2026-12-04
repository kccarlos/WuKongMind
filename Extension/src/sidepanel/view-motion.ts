// Main view switches (chat ↔ History/Activity, Site Inspector, embedded Settings): the DOM changes at once, so focus
// and clicks work from the first frame, and the view that comes in fades up from transparent (a drawer over the
// chat on open, the chat on close; History's contents only, as the chat leaves the DOM under it). Not the View Transitions API: Chrome hit-tests the root element for the whole
// transition, so the panel would ignore clicks while it ran. Nothing moves under Reduce Motion.
// Layer: sidepanel (zero background imports).

const FALLBACK_DURATION_MS = 180;
const FALLBACK_EASING = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

const toMs = (value: string): number => {
  const trimmed = value.trim();
  const n = Number.parseFloat(trimmed);
  if (!Number.isFinite(n)) return Number.NaN;
  return trimmed.endsWith('ms') ? n : trimmed.endsWith('s') ? n * 1000 : n;
};

export function changeView(doc: Document, update: () => void, entering: () => Element | Iterable<Element> | null | undefined): void {
  update();
  const view = doc.defaultView;
  if (view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches !== false) {
    return;
  }
  const targets = entering();
  const els = targets == null ? [] : Symbol.iterator in targets ? Array.from(targets as Iterable<Element>) : [targets as Element];
  const tokens = view.getComputedStyle(doc.documentElement);
  const duration = toMs(tokens.getPropertyValue('--motion-quick'));
  const easing = tokens.getPropertyValue('--motion-ease-out').trim();
  for (const el of els) {
    if (typeof el.animate === 'function') {
      el.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: Number.isFinite(duration) ? duration : FALLBACK_DURATION_MS,
        easing: easing || FALLBACK_EASING
      });
    }
  }
}
