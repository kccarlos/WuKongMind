// Structured conversation cards: SourcesList, AnswerCard, SummaryCard, ForumListingCard, ScriptCard.
// Uses Jade Seals for website-sourced content, sanitized Markdown, and Developer Mode cache metrics.
// Layer: sidepanel (zero background imports, zero .then() chains).

import type { TaskExportToolResult } from '@/services/export/task-export';
import { t } from '@/shared/locales/i18n';
import type { AgentTaskStepRecord, AgentTokenUsage, NextStep, SourceCitation, StoredTaskRecord } from '@/shared/types/agent';
import type { OutputReportTarget } from '@/shared/types/safety';
import type { UserScriptRecord } from '@/shared/types/scripts';
import { createIcon, type IconName } from './icons';
import { type CitationReference, isAllowedHref, renderSafeMarkdown } from './markdown';

export function createSourcesListElement(sources: readonly SourceCitation[], doc: Document = document): HTMLElement | null {
  const validSources = sources.filter(src => isAllowedHref(src.url));
  if (validSources.length === 0) {
    return null;
  }

  const section = doc.createElement('div');
  section.className = 'wk-sources';
  section.dataset.sourcesSection = 'true';

  const heading = doc.createElement('p');
  heading.className = 'wk-type-caption wk-sources-heading';
  heading.textContent = `${t('sidepanel.card.sourcesTitle')} · ${validSources.length}`;
  section.appendChild(heading);

  const list = doc.createElement('ol');
  list.className = 'wk-sources-list';

  for (let i = 0; i < validSources.length; i += 1) {
    const src = validSources[i];
    if (!src) {
      continue;
    }
    const li = doc.createElement('li');
    li.className = 'wk-source-item';
    li.dataset.sourceIndex = String(i + 1);
    if (src.postNumber !== undefined) {
      li.dataset.sourcePost = String(src.postNumber);
    }

    const seal = doc.createElement('span');
    seal.className = 'wk-seal wk-seal-jade';
    seal.textContent = src.postNumber !== undefined ? `#${src.postNumber}` : `S${i + 1}`;
    li.appendChild(seal);

    const link = doc.createElement('a');
    link.className = 'wk-source-link';
    link.href = src.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const linkTitle = doc.createElement('span');
    linkTitle.className = 'wk-source-title';
    linkTitle.textContent = src.title || src.url;
    link.appendChild(linkTitle);
    link.appendChild(createIcon('external', doc, 12));
    li.appendChild(link);

    list.appendChild(li);
  }

  section.appendChild(list);
  return section;
}

function highlightSourceForCitation(card: HTMLElement, ref: CitationReference): void {
  const sourcesRoot = card.querySelector('[data-sources-section]');
  if (!sourcesRoot) {
    return;
  }
  const items = Array.from(sourcesRoot.querySelectorAll<HTMLElement>('.wk-source-item'));
  for (const item of items) {
    item.removeAttribute('data-highlighted');
  }
  const target =
    (ref.postNumber !== undefined ? items.find(el => el.dataset.sourcePost === String(ref.postNumber)) : undefined)
    ?? items.find(el => el.dataset.sourceIndex === String(ref.index))
    ?? items[0];
  if (target) {
    target.dataset.highlighted = 'true';
    target.scrollIntoView?.({ block: 'nearest' });
    const link = target.querySelector<HTMLAnchorElement>('a');
    link?.focus();
  }
}

export interface AnswerCardOptions {
  readonly answer: string;
  readonly sources?: readonly SourceCitation[];
  readonly usage?: AgentTokenUsage;
  readonly developerMode: boolean;
  readonly reportTarget: OutputReportTarget;
  /** Asks the page to scroll to and mark a cited passage; 'off-page' when the source is not the current page. */
  readonly onCitationPassage?: (ref: CitationReference, source: SourceCitation | undefined) => Promise<'found' | 'missing' | 'off-page'>;
  readonly onCopy?: CopyHandler;
  readonly onReadAloud?: (text: string, title?: string) => void;
  readonly onReport?: (target: OutputReportTarget) => void;
  /** Keep: whether the conversation is kept from History cleanup; the button shows only with `onToggleKeep`. */
  readonly kept?: boolean;
  readonly onToggleKeep?: (kept: boolean) => void;
  readonly onInspectWire?: () => void;
  readonly onExportTask?: () => void;
  /** Follow-ups the model offered; shown as seals only when `onNextStep` is given (latest answer, nothing running). */
  readonly nextSteps?: readonly NextStep[];
  readonly onNextStep?: (step: NextStep) => void;
}

/** Seals under an answer. Labels and prompts are model output: textContent only; a click is the same as typing the prompt. */
export function createNextStepsElement(
  steps: readonly NextStep[],
  onPick: (step: NextStep) => void,
  doc: Document = document
): HTMLElement {
  const row = doc.createElement('div');
  row.className = 'wk-next-steps';
  row.dataset.testid = 'next-steps';
  for (const step of steps.slice(0, 3)) {
    const seal = doc.createElement('button');
    seal.type = 'button';
    seal.className = `wk-seal wk-next-step${step.kind === 'act' ? ' wk-next-step-act' : ''}`;
    seal.dataset.testid = 'next-step';
    seal.title = step.prompt;
    if (step.kind === 'act') {
      seal.appendChild(createIcon('wrench', doc, 14));
    }
    seal.appendChild(doc.createTextNode(step.label));
    seal.addEventListener('click', () => onPick(step));
    row.appendChild(seal);
  }
  return row;
}

function createActionButton(doc: Document, icon: IconName, label: string, onClick: () => void): HTMLButtonElement {
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'wk-btn wk-btn-quiet wk-btn-icon';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.appendChild(createIcon(icon, doc, 16));
  btn.addEventListener('click', onClick);
  return btn;
}

/** Resolves false when the clipboard refused the text; the card then shows no confirmation. */
export type CopyHandler = (text: string) => Promise<boolean>;

/** How long the check icon and "Copied." stay, then how long the note's fade-out (--motion-smooth) runs. */
const COPIED_MS = 1400;
const COPIED_FADE_MS = 240;

/** Copy button plus its polite status line; the caller places the status last so the note never shifts the buttons. */
function createCopyAction(doc: Document, text: string, onCopy: CopyHandler): [HTMLButtonElement, HTMLElement] {
  const status = doc.createElement('span');
  status.className = 'wk-type-caption wk-muted wk-copy-status';
  status.dataset.testid = 'copy-status';
  status.setAttribute('role', 'status');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const btn = createActionButton(doc, 'copy', t('common.copy'), () => {
    void (async () => {
      if (!(await onCopy(text))) return;
      clearTimeout(timer);
      btn.replaceChildren(createIcon('check', doc, 16));
      btn.dataset.copied = 'true';
      const note = doc.createElement('span');
      note.className = 'wk-copy-note';
      note.textContent = t('common.copied');
      status.replaceChildren(note);
      timer = setTimeout(() => {
        btn.replaceChildren(createIcon('copy', doc, 16));
        delete btn.dataset.copied;
        note.dataset.leaving = 'true';
        timer = setTimeout(() => status.replaceChildren(), COPIED_FADE_MS);
      }, COPIED_MS);
    })();
  });
  return [btn, status];
}

/** Shows a Keep change on the answer cards under `root`, which all belong to the shown conversation; History rows are left alone. */
export function paintAnswerKeepButtons(
  root: ParentNode,
  change: { conversationId: string; activeConversationId?: string; kept: boolean }
): void {
  if (change.conversationId !== change.activeConversationId) {
    return;
  }
  for (const btn of root.querySelectorAll('[data-testid="answer-keep"]')) {
    btn.setAttribute('aria-pressed', String(change.kept));
  }
}

export function createAnswerCardElement(options: AnswerCardOptions, doc: Document = document): HTMLElement {
  const article = doc.createElement('article');
  article.className = 'wk-answer-card';
  article.dataset.cardKind = 'answer';

  const body = doc.createElement('div');
  body.className = 'wk-markdown';
  renderSafeMarkdown(body, options.answer, {
    onCitationClick: ref => {
      highlightSourceForCitation(article, ref);
      const source = options.sources?.[ref.index - 1];
      void (async () => {
        const result = await options.onCitationPassage?.(ref, source);
        status.textContent = result === 'missing' ? t('sidepanel.card.citationMissing') : '';
      })();
    }
  });
  article.appendChild(body);
  const status = doc.createElement('p');
  status.className = 'wk-type-caption wk-citation-status';
  status.dataset.testid = 'citation-status';
  status.setAttribute('role', 'status');
  article.appendChild(status);

  if (options.sources && options.sources.length > 0) {
    const sourcesEl = createSourcesListElement(options.sources, doc);
    if (sourcesEl) {
      article.appendChild(sourcesEl);
    }
  }

  const footer = doc.createElement('div');
  footer.className = 'wk-card-actions';

  const [copyBtn, copyStatus] = options.onCopy ? createCopyAction(doc, options.answer, options.onCopy) : [];
  if (copyBtn) {
    footer.appendChild(copyBtn);
  }

  if (options.onReadAloud) {
    footer.appendChild(
      createActionButton(doc, 'play', t('sidepanel.suggestion.readAloud'), () =>
        options.onReadAloud?.(options.answer, options.reportTarget.pageTitle)
      )
    );
  }

  if (options.onToggleKeep) {
    const onToggleKeep = options.onToggleKeep;
    const keepBtn = createActionButton(doc, 'bookmark', t('sidepanel.card.keep'), () => {
      const next = keepBtn.getAttribute('aria-pressed') !== 'true';
      keepBtn.setAttribute('aria-pressed', String(next));
      onToggleKeep(next);
    });
    keepBtn.classList.add('wk-keep-btn');
    keepBtn.dataset.testid = 'answer-keep';
    keepBtn.setAttribute('aria-pressed', String(options.kept === true));
    footer.appendChild(keepBtn);
  }

  if (options.onReport) {
    footer.appendChild(createActionButton(doc, 'flag', t('report.title.answer'), () => options.onReport?.(options.reportTarget)));
  }

  if (options.developerMode) {
    const cacheRead = options.usage?.cacheReadTokens;
    const cacheWrite = options.usage?.cacheWriteTokens;
    if ((typeof cacheRead === 'number' && cacheRead > 0) || (typeof cacheWrite === 'number' && cacheWrite > 0)) {
      const cacheSeal = doc.createElement('span');
      cacheSeal.className = 'wk-seal wk-seal-gold wk-tabular';
      cacheSeal.dataset.testid = 'cache-usage';
      cacheSeal.textContent = t('sidepanel.card.cacheUsage', {
        read: cacheRead ?? 0,
        write: cacheWrite ?? 0
      });
      footer.appendChild(cacheSeal);
    }

    if (options.onInspectWire) {
      footer.appendChild(createActionButton(doc, 'code', t('sidepanel.tool.rawWire'), () => options.onInspectWire?.()));
    }

    if (options.onExportTask) {
      footer.appendChild(createActionButton(doc, 'export', t('sidepanel.exportTask'), () => options.onExportTask?.()));
    }
  }

  if (copyStatus) {
    footer.appendChild(copyStatus);
  }

  if (footer.childNodes.length > 0) {
    article.appendChild(footer);
  }

  if (options.nextSteps && options.nextSteps.length > 0 && options.onNextStep) {
    article.appendChild(createNextStepsElement(options.nextSteps, options.onNextStep, doc));
  }

  return article;
}

export interface RunTabsOptions {
  readonly tabIds: readonly number[];
  /** Group and Close actions appear once the run has finished. */
  readonly finished: boolean;
  /** The run's tabs are in its tab group; otherwise "Group tabs" is offered (it asks Chrome for `tabGroups`). */
  readonly grouped: boolean;
  readonly onSwitch: (tabId: number) => void;
  readonly onGroup: () => void;
  readonly onClose: () => void;
}

/** "Working on:" seals for the tabs a run opened (named later by `fillRunTabSeals`), then actions once it finished. */
export function createRunTabsElement(options: RunTabsOptions, doc: Document = document): HTMLElement {
  const row = doc.createElement('div');
  row.className = 'wk-card-actions';
  const seals = doc.createElement('span');
  seals.className = 'wk-run-tab-seals';
  seals.dataset.runTabSeals = 'true';
  seals.hidden = true;
  const caption = doc.createElement('span');
  caption.className = 'wk-type-caption wk-muted';
  caption.textContent = t('sidepanel.runTabs.workingOn');
  seals.appendChild(caption);
  for (const tabId of options.tabIds) {
    const seal = doc.createElement('button');
    seal.type = 'button';
    seal.className = 'wk-seal wk-seal-jade wk-run-tab';
    seal.dataset.testid = 'run-tab-seal';
    seal.dataset.runTabId = String(tabId);
    seal.hidden = true;
    seal.addEventListener('click', () => options.onSwitch(tabId));
    seals.appendChild(seal);
  }
  row.appendChild(seals);
  const add = (testId: string, label: string, onClick: () => void): void => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    btn.dataset.testid = testId;
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    row.appendChild(btn);
  };
  if (options.finished && !options.grouped) {
    add('run-group-tabs', t('sidepanel.runTabs.group'), options.onGroup);
  }
  if (options.finished) {
    add('run-close-tabs', t('sidepanel.runTabs.close'), options.onClose);
  }
  return row;
}

/** A tab's title, or its host when the title is empty or just the URL. Page text: set as textContent only. */
function runTabLabel(tab: { title?: string; url?: string }): string {
  const title = tab.title?.trim();
  if (title && title !== tab.url) {
    return title;
  }
  try {
    return new URL(tab.url ?? '').hostname;
  } catch {
    return '';
  }
}

/** Names each run tab seal under `root` from the open tabs; seals of closed tabs, and empty lines, are hidden. */
export function fillRunTabSeals(root: ParentNode, tabs: readonly { id?: number; title?: string; url?: string }[]): void {
  const open = new Map(tabs.map(tab => [tab.id, tab]));
  for (const line of Array.from(root.querySelectorAll<HTMLElement>('[data-run-tab-seals]'))) {
    let shown = 0;
    for (const seal of Array.from(line.querySelectorAll<HTMLElement>('[data-run-tab-id]'))) {
      const tab = open.get(Number(seal.dataset.runTabId));
      const label = tab ? runTabLabel(tab) : '';
      seal.textContent = label;
      seal.title = label;
      seal.setAttribute('aria-label', t('sidepanel.runTabs.switchTo', { title: label }));
      seal.hidden = !label;
      shown += label ? 1 : 0;
    }
    line.hidden = shown === 0;
  }
}

export interface SummaryCardOptions {
  readonly title?: string;
  readonly summaryMarkdown: string;
  readonly sources?: readonly SourceCitation[];
  readonly reportTarget: OutputReportTarget;
  readonly onCopy?: CopyHandler;
  readonly onReadAloud?: (text: string, title?: string) => void;
  readonly onReport?: (target: OutputReportTarget) => void;
}

export function createSummaryCardElement(options: SummaryCardOptions, doc: Document = document): HTMLElement {
  const card = doc.createElement('article');
  card.className = 'wk-card wk-summary-card';
  card.dataset.cardKind = 'summary';

  const header = doc.createElement('div');
  header.className = 'wk-card-jade-header';

  const titleEl = doc.createElement('h3');
  titleEl.className = 'wk-type-headline';
  titleEl.textContent = options.title || t('sidepanel.card.summaryTitle');
  header.appendChild(titleEl);
  card.appendChild(header);

  const body = doc.createElement('div');
  body.className = 'wk-markdown wk-summary-body';
  renderSafeMarkdown(body, options.summaryMarkdown, {
    onCitationClick: ref => highlightSourceForCitation(card, ref)
  });
  card.appendChild(body);

  if (options.sources && options.sources.length > 0) {
    const sourcesEl = createSourcesListElement(options.sources, doc);
    if (sourcesEl) {
      card.appendChild(sourcesEl);
    }
  }

  const actions = doc.createElement('div');
  actions.className = 'wk-card-actions';

  const [copyBtn, copyStatus] = options.onCopy ? createCopyAction(doc, options.summaryMarkdown, options.onCopy) : [];
  if (copyBtn) {
    actions.appendChild(copyBtn);
  }

  if (options.onReadAloud) {
    actions.appendChild(
      createActionButton(doc, 'play', t('sidepanel.suggestion.readAloud'), () =>
        options.onReadAloud?.(options.summaryMarkdown, options.title || options.reportTarget.pageTitle)
      )
    );
  }

  if (options.onReport) {
    actions.appendChild(createActionButton(doc, 'flag', t('report.title.summary'), () => options.onReport?.(options.reportTarget)));
  }

  if (copyStatus) {
    actions.appendChild(copyStatus);
  }

  card.appendChild(actions);
  return card;
}

export interface ForumListingItem {
  readonly title: string;
  readonly url?: string;
  readonly meta?: string;
}

const BARE_COUNT_SUMMARY_REGEX = /^(?:found\s+)?\d+\s+(?:threads?|topics?|posts?|comments?|items?|results?)\.?$/i;
const EMPTY_LIST_TEXT_REGEX = /^no\s+(?:topics?|threads?|comments?|results?|items?)\s+found\.?$/i;
const SUMMARY_HEADER_PREFIX_REGEX = /^Summary of [^\r\n]+:\r?\n\r?\n/i;

export function findExportToolResultForStep(exportTrace: unknown, step: AgentTaskStepRecord): TaskExportToolResult | null {
  if (!step.toolCallId || typeof exportTrace !== 'object' || exportTrace === null) {
    return null;
  }
  const turns = (exportTrace as { turns?: unknown }).turns;
  if (!Array.isArray(turns)) {
    return null;
  }
  for (const turn of turns) {
    if (typeof turn !== 'object' || turn === null) {
      continue;
    }
    const toolResults = (turn as { tool_results?: unknown }).tool_results;
    if (!Array.isArray(toolResults)) {
      continue;
    }
    for (const candidate of toolResults) {
      if (typeof candidate === 'object' && candidate !== null && (candidate as { callId?: unknown }).callId === step.toolCallId) {
        return candidate as TaskExportToolResult;
      }
    }
  }
  return null;
}

function isBareCountOrEmptySummary(raw: string): boolean {
  const trimmed = raw.trim();
  return !trimmed || BARE_COUNT_SUMMARY_REGEX.test(trimmed) || EMPTY_LIST_TEXT_REGEX.test(trimmed);
}

function parseForumListingItemsFromText(raw: string): ForumListingItem[] {
  const items: ForumListingItem[] = [];
  if (isBareCountOrEmptySummary(raw)) {
    return items;
  }

  // Try structured JSON first if present.
  try {
    const parsed = JSON.parse(raw) as { items?: Array<{ title?: string; url?: string; postsCount?: number }> };
    if (parsed && Array.isArray(parsed.items)) {
      for (const entry of parsed.items) {
        if (entry && typeof entry.title === 'string' && entry.title.trim()) {
          items.push({
            title: entry.title.trim(),
            ...(typeof entry.url === 'string' && isAllowedHref(entry.url) ? { url: entry.url } : {}),
            ...(typeof entry.postsCount === 'number' ? { meta: `${entry.postsCount} posts` } : {})
          });
        }
      }
      if (items.length > 0) {
        return items;
      }
    }
  } catch {
    // Plain-text output; parse structured/bullet lines below.
  }

  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (isBareCountOrEmptySummary(line)) {
      continue;
    }
    const mdLink = /^[-*•\d.)\s]*\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)(.*)$/i.exec(line);
    if (mdLink) {
      const title = mdLink[1]?.trim() ?? '';
      const url = mdLink[2]?.trim() ?? '';
      const meta = mdLink[3]?.trim() ?? '';
      if (title) {
        items.push({ title, ...(isAllowedHref(url) ? { url } : {}), ...(meta ? { meta } : {}) });
        continue;
      }
    }
    // Parse formatListShape lines: "- id 10: Title — 5 posts — https://..." or "- Title — https://..."
    const listShapeLine = /^-\s+(?:id\s+[^:]+:\s*)?(.+?)\s+—\s+(?:(.+?)\s+—\s+)?(https?:\/\/\S+)$/i.exec(line);
    if (listShapeLine) {
      const title = listShapeLine[1]?.trim() ?? '';
      const meta = listShapeLine[2]?.trim() ?? '';
      const url = listShapeLine[3]?.trim() ?? '';
      if (title) {
        items.push({ title, ...(isAllowedHref(url) ? { url } : {}), ...(meta ? { meta } : {}) });
        continue;
      }
    }
    const cleaned = line
      .replace(/^[-*•]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .trim();
    if (cleaned.length >= 4 && !isBareCountOrEmptySummary(cleaned) && items.length < 15) {
      items.push({ title: cleaned });
    }
  }
  return items;
}

export function extractForumListingItems(step: AgentTaskStepRecord, toolResult?: TaskExportToolResult | null): ForumListingItem[] {
  if (toolResult?.shape?.kind === 'list' && Array.isArray(toolResult.shape.list.items)) {
    const shapedItems: ForumListingItem[] = [];
    for (const entry of toolResult.shape.list.items) {
      if (!entry || typeof entry.title !== 'string' || !entry.title.trim()) {
        continue;
      }
      const metaParts: string[] = [];
      if (typeof entry.postsCount === 'number') {
        metaParts.push(`${entry.postsCount} posts`);
      } else if (typeof entry.score === 'number') {
        metaParts.push(`${entry.score} pts`);
      }
      if (entry.author?.trim()) {
        metaParts.push(`@${entry.author.trim()}`);
      }
      shapedItems.push({
        title: entry.title.trim(),
        ...(typeof entry.url === 'string' && isAllowedHref(entry.url) ? { url: entry.url } : {}),
        ...(metaParts.length > 0 ? { meta: metaParts.join(' · ') } : {})
      });
    }
    return shapedItems;
  }

  if (typeof toolResult?.output === 'string' && toolResult.output.trim()) {
    const parsedFromOutput = parseForumListingItemsFromText(toolResult.output);
    if (parsedFromOutput.length > 0) {
      return parsedFromOutput;
    }
  }

  return parseForumListingItemsFromText(step.resultSummary || '');
}

export interface ExtractedSummaryCardData {
  readonly title: string;
  readonly summaryMarkdown: string;
}

export function extractSummaryCardData(
  step: AgentTaskStepRecord,
  task: Pick<StoredTaskRecord, 'summary'>,
  toolResult?: TaskExportToolResult | null
): ExtractedSummaryCardData | null {
  const rawOutput = typeof toolResult?.output === 'string' ? toolResult.output.trim() : '';
  let summaryMarkdown = '';
  if (rawOutput) {
    const stripped = rawOutput.replace(SUMMARY_HEADER_PREFIX_REGEX, '').trim();
    summaryMarkdown = stripped || rawOutput;
  } else if (step.resultSummary?.trim()) {
    summaryMarkdown = step.resultSummary.trim();
  }

  if (!summaryMarkdown) {
    return null;
  }

  const shapeTitle = toolResult?.shape?.kind === 'thread' ? toolResult.shape.thread.title.trim() : '';
  const stepTitle =
    rawOutput && step.resultSummary?.trim() && step.resultSummary.trim() !== summaryMarkdown ? step.resultSummary.trim() : '';
  const title = shapeTitle || stepTitle || task.summary.pageTitle || t('sidepanel.card.summaryTitle');

  return { title, summaryMarkdown };
}

export function createForumListingCardElement(
  title: string,
  items: readonly ForumListingItem[],
  doc: Document = document
): HTMLElement | null {
  if (items.length === 0) {
    return null;
  }

  const card = doc.createElement('article');
  card.className = 'wk-card wk-forum-list-card';
  card.dataset.cardKind = 'forum-list';

  const header = doc.createElement('div');
  header.className = 'wk-card-jade-header';
  const heading = doc.createElement('h3');
  heading.className = 'wk-type-headline';
  heading.textContent = title;
  header.appendChild(heading);
  card.appendChild(header);

  const ul = doc.createElement('ul');
  ul.className = 'wk-forum-list';

  for (const item of items) {
    const li = doc.createElement('li');
    li.className = 'wk-forum-list-item';

    if (item.url && isAllowedHref(item.url)) {
      const a = doc.createElement('a');
      a.href = item.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = item.title;
      li.appendChild(a);
    } else {
      const span = doc.createElement('span');
      span.textContent = item.title;
      li.appendChild(span);
    }

    if (item.meta) {
      const meta = doc.createElement('span');
      meta.className = 'wk-type-caption wk-muted';
      meta.textContent = item.meta;
      li.appendChild(meta);
    }

    ul.appendChild(li);
  }

  card.appendChild(ul);
  return card;
}

export interface ScriptCardOptions {
  readonly script: Pick<UserScriptRecord, 'id' | 'name' | 'enabled' | 'version' | 'matchRules'>;
  readonly rollbackTargetVersion?: number;
  readonly onToggle?: (scriptId: string, enabled: boolean) => Promise<void> | void;
  readonly onRollback?: (scriptId: string, targetVersion: number) => Promise<void> | void;
}

export function createScriptCardElement(options: ScriptCardOptions, doc: Document = document): HTMLElement {
  const card = doc.createElement('article');
  card.className = 'wk-card wk-script-card';
  card.dataset.cardKind = 'script';
  card.dataset.scriptId = options.script.id;

  const row = doc.createElement('div');
  row.className = 'wk-script-card-row';

  const badge = doc.createElement('span');
  badge.className = 'wk-seal wk-seal-gold';
  badge.setAttribute('aria-hidden', 'true');
  badge.textContent = '{}';
  row.appendChild(badge);

  const info = doc.createElement('div');
  info.className = 'wk-script-card-info';

  const title = doc.createElement('p');
  title.className = 'wk-type-headline';
  title.textContent = options.script.name;
  info.appendChild(title);

  const matchRule = options.script.matchRules[0] ?? '';
  if (matchRule) {
    const code = doc.createElement('code');
    code.className = 'wk-type-code wk-muted';
    code.textContent = matchRule;
    info.appendChild(code);
  }

  row.appendChild(info);

  if (options.onToggle) {
    const sw = doc.createElement('input');
    sw.type = 'checkbox';
    sw.role = 'switch';
    sw.className = 'wk-switch';
    sw.checked = options.script.enabled;
    sw.setAttribute('aria-label', options.script.name);
    sw.addEventListener('change', () => {
      void options.onToggle?.(options.script.id, sw.checked);
    });
    row.appendChild(sw);
  }

  card.appendChild(row);

  if (options.onRollback && typeof options.rollbackTargetVersion === 'number' && options.rollbackTargetVersion >= 1) {
    const targetVersion = options.rollbackTargetVersion;
    const actions = doc.createElement('div');
    actions.className = 'wk-card-actions';

    const undoBtn = doc.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
    undoBtn.textContent = t('common.undo');
    undoBtn.setAttribute('aria-label', `${t('common.undo')} ${options.script.name}`);
    undoBtn.addEventListener('click', () => {
      undoBtn.disabled = true;
      void options.onRollback?.(options.script.id, targetVersion);
    });
    actions.appendChild(undoBtn);
    card.appendChild(actions);
  }

  return card;
}
