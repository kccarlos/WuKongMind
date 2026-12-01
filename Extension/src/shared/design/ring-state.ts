// Pure six-state Gold Ring resolver and motion contract (docs/wukongmind/design-motion.md).

export const AGENT_RING_STATES = ['idle', 'working', 'needsYou', 'done', 'failed', 'unavailable'] as const;
export type AgentRingState = (typeof AGENT_RING_STATES)[number];

export type AgentRingMotion = 'still' | 'turning' | 'closeGap';

export type AgentRunStatus = 'idle' | 'running' | 'completed' | 'failed' | 'stepLimitReached' | 'stopped';

export const RING_TURN_PERIOD_MS = 1100;
export const RING_DONE_CLOSE_DURATION_MS = 250;
export const RING_DONE_CHECK_FADE_MS = 120;
export const RING_WORKING_ARC_FRACTION = 0.74;

export interface AgentRingStateInput {
  isAvailable: boolean;
  hasPendingConfirmation: boolean;
  runStatus: AgentRunStatus;
  lastRunId?: string | null;
  seenRunId?: string | null;
  hasActiveResearch?: boolean;
  hasReadyAnswer?: boolean;
}

export interface RingMotionOptions {
  panelVisible: boolean;
  reduceMotion: boolean;
}

export interface RingStateMeta {
  readonly state: AgentRingState;
  readonly strokeToken: '--gold' | '--warning' | '--ink-faint';
  readonly trackToken: '--hairline' | null;
  readonly glyph: 'none' | 'question' | 'check' | 'exclamation';
  readonly glyphToken: '--gold-ink' | '--warning' | null;
  readonly i18nKey: string | null;
  readonly defaultAriaValue: string | null;
  readonly isInteractive: boolean;
  readonly announcesWhenPanelClosed: boolean;
}

export const RING_STATE_META: Readonly<Record<AgentRingState, RingStateMeta>> = {
  idle: {
    state: 'idle',
    strokeToken: '--gold',
    trackToken: null,
    glyph: 'none',
    glyphToken: null,
    i18nKey: null,
    defaultAriaValue: null,
    isInteractive: true,
    announcesWhenPanelClosed: false
  },
  working: {
    state: 'working',
    strokeToken: '--gold',
    trackToken: '--hairline',
    glyph: 'none',
    glyphToken: null,
    i18nKey: 'ring.state.working',
    defaultAriaValue: 'Working',
    isInteractive: true,
    announcesWhenPanelClosed: false
  },
  needsYou: {
    state: 'needsYou',
    strokeToken: '--gold',
    trackToken: null,
    glyph: 'question',
    glyphToken: '--gold-ink',
    i18nKey: 'ring.state.needsYou',
    defaultAriaValue: 'Needs your answer',
    isInteractive: true,
    announcesWhenPanelClosed: true
  },
  done: {
    state: 'done',
    strokeToken: '--gold',
    trackToken: null,
    glyph: 'check',
    glyphToken: '--gold-ink',
    i18nKey: 'ring.state.done',
    defaultAriaValue: 'Answer ready',
    isInteractive: true,
    announcesWhenPanelClosed: true
  },
  failed: {
    state: 'failed',
    strokeToken: '--warning',
    trackToken: null,
    glyph: 'exclamation',
    glyphToken: '--warning',
    i18nKey: 'ring.state.failed',
    defaultAriaValue: 'Stopped with a problem',
    isInteractive: true,
    announcesWhenPanelClosed: true
  },
  unavailable: {
    state: 'unavailable',
    strokeToken: '--ink-faint',
    trackToken: null,
    glyph: 'none',
    glyphToken: null,
    i18nKey: null,
    defaultAriaValue: null,
    isInteractive: false,
    announcesWhenPanelClosed: false
  }
};

export function resolveAgentRingState(input: AgentRingStateInput): AgentRingState {
  if (!input.isAvailable) {
    return 'unavailable';
  }
  if (input.hasPendingConfirmation) {
    return 'needsYou';
  }
  if (input.runStatus === 'running' || input.hasActiveResearch === true) {
    return 'working';
  }

  const hasUnseenRun = input.lastRunId != null && input.lastRunId !== input.seenRunId;
  if (hasUnseenRun) {
    if (input.runStatus === 'completed') {
      return 'done';
    }
    if (input.runStatus === 'failed' || input.runStatus === 'stepLimitReached') {
      return 'failed';
    }
  }

  if (input.hasReadyAnswer === true) {
    return 'done';
  }

  return 'idle';
}

export function resolveAgentRingMotion(state: AgentRingState, options: RingMotionOptions): AgentRingMotion {
  if (options.reduceMotion || options.panelVisible) {
    return 'still';
  }
  if (state === 'working') {
    return 'turning';
  }
  if (state === 'done') {
    return 'closeGap';
  }
  return 'still';
}

export function getRingAccessibilityValue(state: AgentRingState, translate?: (key: string) => string): string | null {
  if (typeof state !== 'string' || !Object.hasOwn(RING_STATE_META, state)) {
    return null;
  }
  const meta = RING_STATE_META[state];
  if (meta.i18nKey == null) {
    return null;
  }
  if (translate) {
    return translate(meta.i18nKey);
  }
  return meta.defaultAriaValue;
}
