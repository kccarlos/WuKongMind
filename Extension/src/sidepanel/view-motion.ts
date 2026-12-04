// Main view switches (chat ↔ History/Activity, Site Inspector, embedded Settings): the DOM changes at once, so focus
// and clicks work from the first frame, and the view that comes in fades up from transparent (a drawer over the
// chat on open, the chat on close). Not the View Transitions API: Chrome hit-tests the root element for the whole
// transition, so the panel would ignore clicks while it ran. Under Reduce Motion it is the same opacity fade, with the shorter reduced token.
// Layer: sidepanel (zero background imports).

const FALLBACK_DURATION_MS = 180;
const FALLBACK_REDUCED_DURATION_MS = 150;
const FALLBACK_EASING = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

const toMs = (value: string): number => {
  const trimmed = value.trim();
  const n = Number.parseFloat(trimmed);
  if (!Number.isFinite(n)) return Number.NaN;
  return trimmed.endsWith('ms') ? n : trimmed.endsWith('s') ? n * 1000 : n;
};

/** Returns the fade, if one runs. */
export function changeView(doc: Document, update: () => void, entering: () => Element | null | undefined): Animation | undefined {
  update();
  const view = doc.defaultView;
  if (!view?.matchMedia) {
    return undefined;
  }
  const el = entering();
  if (!el || typeof el.animate !== 'function') {
    return undefined;
  }
  const tokens = view.getComputedStyle(doc.documentElement);
  const duration = toMs(tokens.getPropertyValue('--motion-quick'));
  const easing = tokens.getPropertyValue('--motion-ease-out').trim();
  return el.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: Number.isFinite(duration)
      ? duration
      : view.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? FALLBACK_REDUCED_DURATION_MS
        : FALLBACK_DURATION_MS,
    easing: easing || FALLBACK_EASING
  });
}
