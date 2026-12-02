// Structured conversation cards: SourcesList, AnswerCard, SummaryCard, ForumListingCard, ScriptCard.
// Uses Jade Seals for website-sourced content, sanitized Markdown, and Developer Mode cache metrics.
// Layer: sidepanel (zero background imports, zero .then() chains).

import type { TaskExportToolResult } from '@/services/export/task-export';
import { t } from '@/shared/locales/i18n';
import type { AgentTaskStepRecord, AgentTokenUsage, SourceCitation, StoredTaskRecord } from '@/shared/types/agent';
import type { OutputReportTarget } from '@/shared/types/safety';
import type { UserScriptRecord } from '@/shared/types/scripts';
import { createIcon } from './icons';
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
  heading.textContent = t('sidepanel.card.sourcesTitle');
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
    link.textContent = src.title || src.url;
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
  readonly onCopy?: (text: string) => void;
  readonly onReadAloud?: (text: string, title?: string) => void;
  readonly onReport?: (target: OutputReportTarget) => void;
  readonly onInspectWire?: () => void;
  readonly onExportTask?: () => void;
}

export function createAnswerCardElement(options: AnswerCardOptions, doc: Document = document): HTMLElement {
  const article = doc.createElement('article');
  article.className = 'wk-answer-card';
  article.dataset.cardKind = 'answer';

  const body = doc.createElement('div');
  body.className = 'wk-markdown';
  renderSafeMarkdown(body, options.answer, {
    onCitationClick: ref => highlightSourceForCitation(article, ref)
  });
  article.appendChild(body);

  if (options.sources && options.sources.length > 0) {
    const sourcesEl = createSourcesListElement(options.sources, doc);
    if (sourcesEl) {
      article.appendChild(sourcesEl);
    }
  }

  const footer = doc.createElement('div');
  footer.className = 'wk-card-actions';

  if (options.onCopy) {
    const copyBtn = doc.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    copyBtn.appendChild(createIcon('copy', doc, 15));
    const span = doc.createElement('span');
    span.textContent = t('common.copy');
    copyBtn.appendChild(span);
    copyBtn.addEventListener('click', () => {
      options.onCopy?.(options.answer);
    });
    footer.appendChild(copyBtn);
  }

  if (options.onReadAloud) {
    const readBtn = doc.createElement('button');
    readBtn.type = 'button';
    readBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    readBtn.appendChild(createIcon('play', doc, 15));
    const span = doc.createElement('span');
    span.textContent = t('sidepanel.suggestion.readAloud');
    readBtn.appendChild(span);
    readBtn.addEventListener('click', () => {
      options.onReadAloud?.(options.answer, options.reportTarget.pageTitle);
    });
    footer.appendChild(readBtn);
  }

  if (options.onReport) {
    const reportBtn = doc.createElement('button');
    reportBtn.type = 'button';
    reportBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    reportBtn.appendChild(createIcon('flag', doc, 15));
    const span = doc.createElement('span');
    span.textContent = t('report.title.answer');
    reportBtn.appendChild(span);
    reportBtn.addEventListener('click', () => {
      options.onReport?.(options.reportTarget);
    });
    footer.appendChild(reportBtn);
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
      const wireBtn = doc.createElement('button');
      wireBtn.type = 'button';
      wireBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
      wireBtn.textContent = t('sidepanel.tool.rawWire');
      wireBtn.addEventListener('click', () => {
        options.onInspectWire?.();
      });
      footer.appendChild(wireBtn);
    }

    if (options.onExportTask) {
      const exportBtn = doc.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
      exportBtn.textContent = t('sidepanel.exportTask');
      exportBtn.addEventListener('click', () => {
        options.onExportTask?.();
      });
      footer.appendChild(exportBtn);
    }
  }

  if (footer.childNodes.length > 0) {
    article.appendChild(footer);
  }

  return article;
}

export interface SummaryCardOptions {
  readonly title?: string;
  readonly summaryMarkdown: string;
  readonly sources?: readonly SourceCitation[];
  readonly reportTarget: OutputReportTarget;
  readonly onCopy?: (text: string) => void;
  readonly onReadAloud?: (text: string, title?: string) => void;
  readonly onReport?: (target: OutputReportTarget) => void;
}

export function createSummaryCardElement(options: SummaryCardOptions, doc: Document = document): HTMLElement {
  const card = doc.createElement('article');
  card.className = 'wk-card wk-summary-card';
  card.dataset.cardKind = 'summary';

  const header = doc.createElement('div');
  header.className = 'wk-card-jade-header';

  const titleEl = doc.createElement('h2');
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

  if (options.onCopy) {
    const copyBtn = doc.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    copyBtn.textContent = t('common.copy');
    copyBtn.addEventListener('click', () => {
      options.onCopy?.(options.summaryMarkdown);
    });
    actions.appendChild(copyBtn);
  }

  if (options.onReadAloud) {
    const listenBtn = doc.createElement('button');
    listenBtn.type = 'button';
    listenBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    listenBtn.textContent = t('sidepanel.suggestion.readAloud');
    listenBtn.addEventListener('click', () => {
      options.onReadAloud?.(options.summaryMarkdown, options.title || options.reportTarget.pageTitle);
    });
    actions.appendChild(listenBtn);
  }

  if (options.onReport) {
    const reportBtn = doc.createElement('button');
    reportBtn.type = 'button';
    reportBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    reportBtn.textContent = t('report.title.summary');
    reportBtn.addEventListener('click', () => {
      options.onReport?.(options.reportTarget);
    });
    actions.appendChild(reportBtn);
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
  const heading = doc.createElement('h2');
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
