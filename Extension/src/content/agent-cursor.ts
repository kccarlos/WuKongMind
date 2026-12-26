// The pointer WukongMind draws in the page while the agent works: it slides to the element an action is about to reach,
// so the user can watch where the agent is and what it presses. It is a picture only. The real events are sent by
// page-bridge-core.ts, which repeats its checks after the slide.
//
// - Drawn in a closed shadow root on <html> and lifted into the top layer (popover), so it shows above a page's modal
//   dialog. Click-through, aria-hidden and styled through CSSOM, which page CSS cannot override and a strict CSP allows.
// - Page scripts see one empty element: where the pointer is stays inside the closed root.
// - It never waits for a hidden tab or under Reduce Motion: there it is simply put in place.

export interface CursorPoint {
  readonly x: number;
  readonly y: number;
}

/** Slide times: the design system's --motion-fast, --motion-quick and --motion-smooth (src/shared/design/tokens.css). */
export const CURSOR_SLIDE_MS = Object.freeze({ near: 120, middle: 180, far: 240 });
/** The design system's --motion-ease-out: most of the way at once, then a calm arrival. */
export const CURSOR_EASING = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
export const CURSOR_PRESS_MS = CURSOR_SLIDE_MS.far;
/** With no action for this long it goes away by itself, in case the background that would hide it is gone. */
export const CURSOR_IDLE_MS = 60_000;

const NEAR_PX = 200;
const FAR_PX = 600;
// Closer than this it is already there (the next key or click on the same element).
const SAME_PLACE_PX = 2;

/** An arrowhead on Wukong's staff: --gold (dark), --ink, --surface and --cinnabar, readable on any page colour. */
export const CURSOR_COLORS = Object.freeze({ gold: '#e0b040', ink: '#1a1612', paper: '#fffdf8', cinnabar: '#b3321f' });
export const CURSOR_SIZE = 32;
const VIEW_BOX = 28;
/** Where the arrow's point is in the drawing; this spot lies on the action's point. */
export const CURSOR_TIP = Object.freeze({ x: (3.5 / VIEW_BOX) * CURSOR_SIZE, y: (2.5 / VIEW_BOX) * CURSOR_SIZE });
const HEAD = 'M4 3L9.6 21.4L13 13L21.4 9.6Z';
const STAFF = 'M13.6 13.6L24 24';
const STAFF_CAP = 'M21.1 21.1L24 24';
const { gold, ink, paper, cinnabar } = CURSOR_COLORS;
const PATHS: ReadonlyArray<{ d: string; stroke: string; width: number; fill?: string }> = [
  { d: STAFF, stroke: paper, width: 7 },
  { d: HEAD, stroke: paper, width: 5 },
  { d: STAFF, stroke: ink, width: 4.6 },
  { d: STAFF, stroke: cinnabar, width: 2.2 },
  { d: STAFF_CAP, stroke: gold, width: 2.2 },
  { d: HEAD, stroke: ink, width: 1.6, fill: gold }
];
const RING_PX = 36;

interface Drawn {
  readonly doc: Document;
  readonly host: HTMLElement;
  readonly pointer: HTMLElement;
  readonly ring: HTMLElement;
  remove(): void;
}

/** Hosts WukongMind draws on <html>: the reaction check and html reads leave them out. */
export const AGENT_MARKS = new WeakSet<Node>();

let drawn: Drawn | undefined;
// Where the pointer is, or was before it was hidden, in this document.
let place: (CursorPoint & { readonly doc: Document }) | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let endSlide: (() => void) | undefined;
// Hidden by hideAgentCursor, so restoreAgentCursor may draw it again.
let hiddenForNow = false;
let stops = 0;

function setStyles(el: HTMLElement, styles: Record<string, string>): void {
  for (const [name, value] of Object.entries({ all: 'initial', ...styles })) {
    el.style.setProperty(name, value, 'important');
  }
}

function drawArrow(doc: Document): SVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg') as SVGElement;
  const attributes = { width: CURSOR_SIZE, height: CURSOR_SIZE, viewBox: `0 0 ${VIEW_BOX} ${VIEW_BOX}` };
  for (const [name, value] of Object.entries(attributes)) svg.setAttribute(name, String(value));
  svg.style.setProperty('display', 'block');
  svg.style.setProperty('overflow', 'visible');
  for (const { d, stroke, width, fill } of PATHS) {
    const path = doc.createElementNS(ns, 'path');
    const drawing = { d, stroke, fill: fill ?? 'none', 'stroke-width': width, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' };
    for (const [name, value] of Object.entries(drawing)) path.setAttribute(name, String(value));
    svg.appendChild(path);
  }
  return svg;
}

function draw(doc: Document): Drawn {
  const host = doc.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  setStyles(host, {
    display: 'block',
    position: 'fixed',
    left: '0',
    top: '0',
    width: '0',
    height: '0',
    'pointer-events': 'none',
    'z-index': '2147483647'
  });
  const pointer = doc.createElement('div');
  pointer.setAttribute('popover', 'manual');
  setStyles(pointer, {
    display: 'block',
    position: 'fixed',
    left: '0',
    top: '0',
    width: `${CURSOR_SIZE}px`,
    height: `${CURSOR_SIZE}px`,
    overflow: 'visible',
    'pointer-events': 'none',
    'transform-origin': '0 0'
  });
  const ring = doc.createElement('div');
  setStyles(ring, {
    display: 'block',
    position: 'absolute',
    left: `${CURSOR_TIP.x - RING_PX / 2}px`,
    top: `${CURSOR_TIP.y - RING_PX / 2}px`,
    width: `${RING_PX}px`,
    height: `${RING_PX}px`,
    'box-sizing': 'border-box',
    border: `2px solid ${gold}`,
    outline: `1px solid ${ink}`,
    'border-radius': '999px',
    'pointer-events': 'none',
    opacity: '0'
  });
  pointer.append(ring, drawArrow(doc));
  host.attachShadow({ mode: 'closed' }).appendChild(pointer);
  AGENT_MARKS.add(host);
  doc.documentElement.appendChild(host);
  const remove = (): void => {
    host.remove();
    if (drawn?.host === host) drawn = undefined;
  };
  return { doc, host, pointer, ring, remove };
}

// Above whatever the page put in the top layer since (a modal dialog, a popover, a fullscreen video).
function raise(pointer: HTMLElement): void {
  try {
    pointer.hidePopover?.();
    pointer.showPopover?.();
  } catch {
    // Not in the top layer: still drawn, under modal dialogs only.
  }
}

/** Puts the pointer's tip on a viewport point, sliding there for `ms`. Returns after the browser has taken the start. */
function put(pointer: HTMLElement, { x, y }: CursorPoint, ms: number, scale = 1): void {
  pointer.style.setProperty('transition', ms > 0 ? `transform ${ms}ms ${CURSOR_EASING}` : 'none', 'important');
  pointer.style.setProperty('transform', `translate(${x / scale - CURSOR_TIP.x}px, ${y / scale - CURSOR_TIP.y}px)`, 'important');
}

// How many viewport pixels one of the pointer's own pixels covers: CSS zoom on <html> scales it with the page.
function scaleOf(pointer: HTMLElement): number {
  const { width } = pointer.getBoundingClientRect();
  return width > 0 ? width / CURSOR_SIZE : 1;
}

function reducesMotion(view: Window): boolean {
  return view.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

function slideMs(from: CursorPoint, to: CursorPoint): number {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < SAME_PLACE_PX) {
    return 0;
  }
  return distance < NEAR_PX ? CURSOR_SLIDE_MS.near : distance < FAR_PX ? CURSOR_SLIDE_MS.middle : CURSOR_SLIDE_MS.far;
}

// Resolves when the slide is over, or at once when the tab is hidden (its timers are throttled) or the agent stopped.
function slideOver(doc: Document, ms: number): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => {
      clearTimeout(timer);
      doc.removeEventListener('visibilitychange', done);
      if (endSlide === done) endSlide = undefined;
      resolve();
    };
    const timer = setTimeout(done, ms);
    doc.addEventListener('visibilitychange', done);
    endSlide = done;
  });
}

function show(doc: Document): Drawn {
  if (drawn && (drawn.doc !== doc || !drawn.host.isConnected)) {
    drawn.remove();
  }
  drawn ??= draw(doc);
  hiddenForNow = false;
  raise(drawn.pointer);
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => drawn?.remove(), CURSOR_IDLE_MS);
  return drawn;
}

/**
 * Slides the pointer to a viewport point, or puts it there at once: same place, hidden tab, Reduce Motion, or `slide`
 * false. The page can change meanwhile, so the caller checks its target again after it. The first slide in a document
 * comes in from the right edge, where the side panel is. Never throws: without the pointer the action goes on.
 */
export async function moveAgentCursor(to: CursorPoint, doc: Document, { slide = true } = {}): Promise<void> {
  try {
    const view = doc.defaultView;
    if (!view || !doc.documentElement) {
      return;
    }
    endSlide?.();
    const { pointer } = show(doc);
    const from = place?.doc === doc ? place : { x: view.innerWidth, y: view.innerHeight / 2 };
    const ms = !slide || doc.visibilityState === 'hidden' || reducesMotion(view) ? 0 : slideMs(from, to);
    put(pointer, from, 0);
    // Reading the box also makes the browser take the start position, so the slide begins there.
    const scale = scaleOf(pointer);
    if (scale !== 1) {
      put(pointer, from, 0, scale);
      scaleOf(pointer);
    }
    put(pointer, to, ms, scale);
    place = { x: to.x, y: to.y, doc };
    if (ms > 0) {
      await slideOver(doc, ms);
    }
  } catch {
    // No pointer.
  }
}

/** Marks a press: one ring that opens from the tip and fades. Starts with the real press and never delays it. */
export function pressAgentCursor(): void {
  try {
    const view = drawn?.doc.defaultView;
    if (!drawn || !view) {
      return;
    }
    const { ring } = drawn;
    const set = (name: string, value: string): void => ring.style.setProperty(name, value, 'important');
    set('transition', 'none');
    set('opacity', '1');
    set('transform', reducesMotion(view) ? 'none' : 'scale(0.4)');
    ring.getBoundingClientRect();
    set('transition', `opacity ${CURSOR_PRESS_MS}ms ease-in, transform ${CURSOR_PRESS_MS}ms ${CURSOR_EASING}`);
    set('opacity', '0');
    set('transform', 'none');
  } catch {
    // No ring.
  }
}

/** Takes the pointer off the page; the next slide starts from where it was. Returns whether it was drawn. */
export function hideAgentCursor(): boolean {
  const was = drawn !== undefined;
  clearTimeout(idleTimer);
  drawn?.remove();
  hiddenForNow ||= was;
  return was;
}

/** Draws the pointer again where it was before hideAgentCursor (after a screenshot). */
export function restoreAgentCursor(doc: Document): void {
  if (drawn || !hiddenForNow || place?.doc !== doc) {
    return;
  }
  const { pointer } = show(doc);
  put(pointer, place, 0, scaleOf(pointer));
}

/**
 * The user stopped the agent, or the page is being left: the pointer goes, and an action still on its way sends nothing
 * (see cursorStops).
 */
export function stopAgentCursor(): void {
  stops += 1;
  hideAgentCursor();
  hiddenForNow = false;
  endSlide?.();
}

/** Counts stops, so an action can tell that one came after it began. */
export function cursorStops(): number {
  return stops;
}

/** Forgets everything about the pointer (tests, and a page bridge that is reset). */
export function resetAgentCursor(): void {
  hideAgentCursor();
  hiddenForNow = false;
  endSlide?.();
  place = undefined;
}
