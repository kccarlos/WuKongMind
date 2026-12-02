// Six-state WukongMind Gold Ring component (`data-testid="gold-ring"`).
// Consumes pure ring-state.ts contracts and obeys prefers-reduced-motion & one-turning-ring-per-surface.
// Layer: sidepanel (zero background imports, zero .then() chains).

import {
  type AgentRingMotion,
  type AgentRingState,
  type AgentRingStateInput,
  getRingAccessibilityValue,
  RING_STATE_META,
  RING_WORKING_ARC_FRACTION,
  resolveAgentRingMotion,
  resolveAgentRingState
} from '@/shared/design/ring-state';
import { t } from '@/shared/locales/i18n';
import type { PublicConfigSnapshot } from '@/shared/types/config';
import { PROVIDER_DEFAULTS } from '@/shared/types/providers';

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_RADIUS = 8.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const WORKING_DASH = (RING_CIRCUMFERENCE * RING_WORKING_ARC_FRACTION).toFixed(3);
const WORKING_GAP = (RING_CIRCUMFERENCE * (1 - RING_WORKING_ARC_FRACTION)).toFixed(3);

export function isAgentConfigAvailable(config: PublicConfigSnapshot | null | undefined): boolean {
  if (!config) {
    return false;
  }
  const agentRole = config.roles.agent;
  if (!agentRole?.providerId || !agentRole.modelId) {
    return false;
  }
  const meta = Object.hasOwn(PROVIDER_DEFAULTS, agentRole.providerId) ? PROVIDER_DEFAULTS[agentRole.providerId] : undefined;
  if (!meta) {
    return false;
  }
  if (!meta.requiresApiKey) {
    // Local servers (ollama, lmstudio) and chromeBuiltin do not require an API key.
    return true;
  }
  const status = Object.hasOwn(config.providers, agentRole.providerId) ? config.providers[agentRole.providerId] : undefined;
  return status?.hasApiKey === true;
}

export function prefersReducedMotion(win: Window | typeof globalThis = globalThis): boolean {
  try {
    const mm = (win as { matchMedia?: (query: string) => MediaQueryList }).matchMedia;
    if (typeof mm === 'function') {
      return mm('(prefers-reduced-motion: reduce)').matches;
    }
  } catch {
    // Ignore environments without matchMedia.
  }
  return false;
}

export interface GoldRingView {
  readonly element: HTMLElement;
  setState(state: AgentRingState, options?: { panelVisible?: boolean; reduceMotion?: boolean }): void;
  updateFromInput(input: AgentRingStateInput, options?: { panelVisible?: boolean; reduceMotion?: boolean }): AgentRingState;
  getState(): AgentRingState;
  getMotion(): AgentRingMotion;
  dispose(): void;
}

export function mountGoldRing(target: HTMLElement, options: { sizePx?: number } = {}): GoldRingView {
  const doc = target.ownerDocument ?? document;
  const win = doc.defaultView ?? globalThis;
  const sizePx = options.sizePx ?? 24;

  target.classList.add('wk-ring');
  target.style.setProperty('--wk-ring-size', `${sizePx}px`);
  target.setAttribute('role', 'status');

  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 22 22');
  svg.setAttribute('width', String(sizePx));
  svg.setAttribute('height', String(sizePx));
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('wk-ring-svg');

  const track = doc.createElementNS(SVG_NS, 'circle');
  track.setAttribute('cx', '11');
  track.setAttribute('cy', '11');
  track.setAttribute('r', String(RING_RADIUS));
  track.setAttribute('fill', 'none');
  track.setAttribute('stroke-width', '2');
  track.classList.add('wk-ring-track');

  const arc = doc.createElementNS(SVG_NS, 'circle');
  arc.setAttribute('cx', '11');
  arc.setAttribute('cy', '11');
  arc.setAttribute('r', String(RING_RADIUS));
  arc.setAttribute('fill', 'none');
  arc.setAttribute('stroke-width', '2');
  arc.setAttribute('stroke-linecap', 'round');
  arc.classList.add('wk-ring-arc');

  const glyphGroup = doc.createElementNS(SVG_NS, 'g');
  glyphGroup.classList.add('wk-ring-glyph');

  svg.appendChild(track);
  svg.appendChild(arc);
  svg.appendChild(glyphGroup);
  target.replaceChildren(svg);

  let currentState: AgentRingState = 'idle';
  let currentMotion: AgentRingMotion = 'still';
  let lastPanelVisible = false;

  const renderGlyph = (state: AgentRingState): void => {
    glyphGroup.replaceChildren();
    const meta = RING_STATE_META[state];
    if (meta.glyph === 'check') {
      const path = doc.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', 'M7.2 11.2 9.8 13.8 14.8 8.4');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '2');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      glyphGroup.appendChild(path);
    } else if (meta.glyph === 'question') {
      const text = doc.createElementNS(SVG_NS, 'text');
      text.setAttribute('x', '11');
      text.setAttribute('y', '14.5');
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('font-size', '10.5');
      text.setAttribute('font-weight', '700');
      text.setAttribute('fill', 'currentColor');
      text.textContent = '?';
      glyphGroup.appendChild(text);
    } else if (meta.glyph === 'exclamation') {
      const text = doc.createElementNS(SVG_NS, 'text');
      text.setAttribute('x', '11');
      text.setAttribute('y', '14.5');
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('font-size', '11');
      text.setAttribute('font-weight', '700');
      text.setAttribute('fill', 'currentColor');
      text.textContent = '!';
      glyphGroup.appendChild(text);
    }
  };

  const apply = (state: AgentRingState, opts?: { panelVisible?: boolean; reduceMotion?: boolean }): void => {
    currentState = state;
    const panelVisible = opts?.panelVisible ?? lastPanelVisible;
    lastPanelVisible = panelVisible;
    const reduceMotion = opts?.reduceMotion ?? prefersReducedMotion(win);
    const motion = resolveAgentRingMotion(state, { panelVisible, reduceMotion });
    currentMotion = motion;

    const meta = RING_STATE_META[state];
    target.dataset.state = state;
    target.dataset.motion = motion;

    if (meta.trackToken) {
      track.setAttribute('stroke', `var(${meta.trackToken})`);
      track.style.display = '';
    } else {
      track.style.display = 'none';
    }

    if (state === 'working' || state === 'idle') {
      arc.setAttribute('stroke-dasharray', `${WORKING_DASH} ${WORKING_GAP}`);
    } else {
      arc.setAttribute('stroke-dasharray', `${RING_CIRCUMFERENCE.toFixed(3)} 0`);
    }

    renderGlyph(state);

    const a11yValue = getRingAccessibilityValue(state, key => t(key));
    if (a11yValue) {
      target.setAttribute('aria-label', a11yValue);
      target.removeAttribute('aria-hidden');
    } else {
      target.setAttribute('aria-label', t('app.name'));
      target.removeAttribute('aria-hidden');
    }
  };

  let mediaQuery: MediaQueryList | null = null;
  const onMotionChange = (): void => {
    apply(currentState, { panelVisible: lastPanelVisible, reduceMotion: mediaQuery?.matches ?? false });
  };
  try {
    const mm = (win as { matchMedia?: (q: string) => MediaQueryList }).matchMedia;
    if (typeof mm === 'function') {
      mediaQuery = mm('(prefers-reduced-motion: reduce)');
      mediaQuery.addEventListener?.('change', onMotionChange);
    }
  } catch {
    mediaQuery = null;
  }

  apply('idle', { panelVisible: false });

  return {
    element: target,
    setState: apply,
    updateFromInput(input, opts) {
      const next = resolveAgentRingState(input);
      apply(next, opts);
      return next;
    },
    getState: () => currentState,
    getMotion: () => currentMotion,
    dispose() {
      try {
        mediaQuery?.removeEventListener?.('change', onMotionChange);
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}
