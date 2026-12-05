// One agent run as a card (design-chrome-extension.md section 4): the question as the title, a site seal, a meta
// line "6 steps · 4 sources · 20m ago", then the steps folded into one button row. The caller fills `steps` with
// the tool rows and appends the answer, result cards and actions to `card`.
// Layer: sidepanel (zero background imports).

import { getLocale, intlLocale, t, tn } from '@/shared/locales/i18n';
import { createIcon } from './icons';

/** Where the run is: from the task's lifecycle status (a cancelled run is stopped). */
export type RunState = 'working' | 'done' | 'failed' | 'stopped';

export interface RunCardOptions {
  readonly taskId: string;
  readonly question: string;
  readonly host?: string;
  readonly stepCount: number;
  readonly sourceCount: number;
  readonly startedAt: number;
  readonly now: number;
  readonly state: RunState;
  /** Whether the steps show; the panel remembers it per run across re-renders. */
  readonly expanded: boolean;
  readonly onToggle?: (expanded: boolean) => void;
}

export interface RunCardParts {
  readonly card: HTMLElement;
  readonly steps: HTMLElement;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const relativeFormats = new Map<string, Intl.RelativeTimeFormat>();

/** "20m ago" / "20分钟前"; under a minute "Just now". */
export function formatRunAge(startedAt: number, now: number): string {
  const age = Math.max(0, now - startedAt);
  if (age < MINUTE) {
    return t('sidepanel.run.justNow');
  }
  const locale = intlLocale(getLocale()) ?? 'en';
  let format = relativeFormats.get(locale);
  if (!format) {
    format = new Intl.RelativeTimeFormat(locale, { style: 'narrow', numeric: 'always' });
    relativeFormats.set(locale, format);
  }
  if (age < HOUR) return format.format(-Math.floor(age / MINUTE), 'minute');
  if (age < DAY) return format.format(-Math.floor(age / HOUR), 'hour');
  return format.format(-Math.floor(age / DAY), 'day');
}

// No sources, no "0 sources": the steps may have read pages without citing any.
const counts = (steps: number, sources: number): string =>
  sources > 0 ? `${tn('common.count.step', steps)} · ${tn('common.count.source', sources)}` : tn('common.count.step', steps);

/** The meta line: "6 steps · 4 sources · 20m ago". */
export const runMetaText = (options: Pick<RunCardOptions, 'stepCount' | 'sourceCount' | 'startedAt' | 'now'>): string =>
  `${counts(options.stepCount, options.sourceCount)} · ${formatRunAge(options.startedAt, options.now)}`;

/** Element ids from the run id, which comes from the background (letters, digits, dashes); anything else is dropped. */
const idPart = (taskId: string): string => taskId.replace(/[^a-zA-Z0-9_-]/g, '');

export function createRunCardElement(options: RunCardOptions, doc: Document = document): RunCardParts {
  const id = idPart(options.taskId);
  const card = doc.createElement('article');
  card.className = 'wk-card wk-run-card';
  card.dataset.testid = 'run-card';
  card.setAttribute('aria-labelledby', `wk-run-title-${id}`);

  const header = doc.createElement('header');
  header.className = 'wk-run-card-header';
  const title = doc.createElement('h2');
  title.className = 'wk-run-card-title wk-line-clamp-2';
  title.id = `wk-run-title-${id}`;
  title.textContent = options.question;
  // The title clamps at two lines; the full question stays in the heading and shows on hover.
  title.title = options.question;
  header.appendChild(title);

  const meta = doc.createElement('div');
  meta.className = 'wk-run-meta';
  if (options.host) {
    const site = doc.createElement('span');
    site.className = 'wk-seal wk-run-site';
    site.dataset.testid = 'run-site';
    site.textContent = options.host;
    meta.appendChild(site);
  }
  const line = doc.createElement('span');
  line.className = 'wk-type-caption wk-muted wk-tabular';
  line.dataset.testid = 'run-meta';
  line.textContent = runMetaText(options);
  meta.appendChild(line);
  header.appendChild(meta);
  card.appendChild(header);

  const steps = doc.createElement('div');
  steps.className = 'wk-run-steps';
  steps.id = `wk-run-steps-${id}`;
  steps.dataset.testid = 'run-steps';
  steps.hidden = !options.expanded;

  if (options.stepCount > 0) {
    const toggle = doc.createElement('button');
    toggle.type = 'button';
    toggle.className = 'wk-run-steps-toggle';
    toggle.dataset.testid = 'run-steps-toggle';
    toggle.dataset.taskId = options.taskId;
    toggle.setAttribute('aria-controls', steps.id);
    toggle.setAttribute('aria-expanded', String(options.expanded));
    // The state is in the name, and the mark tells it by shape too. A still mark: the header ring is the one turning ring.
    toggle.setAttribute('aria-label', `${counts(options.stepCount, options.sourceCount)} · ${t(`sidepanel.run.state.${options.state}`)}`);
    const dot = doc.createElement('span');
    dot.className = 'wk-tool-dot';
    dot.dataset.state = options.state === 'failed' ? 'error' : options.state;
    dot.setAttribute('aria-hidden', 'true');
    const label = doc.createElement('span');
    label.className = 'wk-run-steps-label';
    label.textContent = counts(options.stepCount, options.sourceCount);
    const chevron = createIcon('chevron', doc, 16);
    chevron.classList.add('wk-run-chevron');
    toggle.append(dot, label, chevron);
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      steps.hidden = !open;
      // Opening fades the steps in (a rise too, unless Reduce Motion swaps wk-enter for a plain fade).
      steps.classList.toggle('wk-enter', open);
      options.onToggle?.(open);
    });
    card.appendChild(toggle);
  }
  card.appendChild(steps);
  return { card, steps };
}
