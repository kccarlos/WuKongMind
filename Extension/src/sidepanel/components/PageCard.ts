// Page card (`data-testid="page-card"`): page kind, title, at most two actions from the suggestion rules.
// The first action is the gold primary; clicking runs exactly what the matching suggestion chip runs.
// Layer: sidepanel (zero background imports).

import { t } from '@/shared/locales/i18n';
import type { PageContext } from '@/shared/types/agent';
import type { UserScriptRecord } from '@/shared/types/scripts';
import { type SuggestionRowCallbacks, computeSuggestions, runSuggestion } from './SuggestionRow';

type CardPageContext = (PageContext & { adapter?: string | null }) | null | undefined;

export function pageKindLabel(ctx: CardPageContext): string {
  if (!ctx) return t('sidepanel.pageCard.kind.page');
  const isTopic = Boolean(ctx.topicId) || ctx.kind === 'forumThread' || ctx.kind === 'learnedThread';
  if (isTopic && ctx.siteId === 'hackernews') return t('sidepanel.pageCard.kind.hnStory');
  if (isTopic && ctx.siteId !== 'wordpress') return t('sidepanel.pageCard.kind.topic', { site: ctx.siteName || ctx.host });
  // shortcut: an ordinary http(s) page below the site root counts as an article (no DOM check); upgrade when page facts carry og:type.
  const isArticle = isTopic || (ctx.kind === 'ordinaryPage' && /^https?:\/\/[^/]+\/[^?#]/.test(ctx.url));
  return t(isArticle ? 'sidepanel.pageCard.kind.article' : 'sidepanel.pageCard.kind.page');
}

export interface PageCardView {
  update(pageContext: CardPageContext, scripts?: readonly UserScriptRecord[]): void;
}

export function mountPageCard(container: HTMLElement, callbacks: SuggestionRowCallbacks): PageCardView {
  const doc = container.ownerDocument ?? document;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, testId?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    node.className = className;
    if (testId) node.dataset.testid = testId;
    return node;
  };

  return {
    update(pageContext, scripts = []) {
      const kind = el('p', 'wk-type-caption wk-muted wk-page-card-kind', 'page-card-kind');
      kind.textContent = pageKindLabel(pageContext);
      const title = el('h2', 'wk-type-subheadline wk-line-clamp-2 wk-page-card-title', 'page-card-title');
      title.textContent = pageContext?.title || pageContext?.host || t('sidepanel.thisPage');
      title.title = title.textContent;
      title.id = 'page-card-title';
      const actions = el('div', 'wk-page-card-actions');
      for (const [index, chip] of computeSuggestions(pageContext, scripts).slice(0, 2).entries()) {
        const btn = el('button', `wk-btn ${index === 0 ? 'wk-btn-primary' : 'wk-btn-secondary'}`, 'page-card-action');
        btn.type = 'button';
        btn.textContent = chip.label;
        btn.dataset.suggestionId = chip.id;
        btn.addEventListener('click', () => runSuggestion(chip, callbacks));
        actions.appendChild(btn);
      }
      const note = el('p', 'wk-type-footnote wk-muted wk-page-card-note');
      note.textContent = t('sidepanel.pageCard.note');
      container.replaceChildren(kind, title, actions, note);
      container.removeAttribute('aria-busy');
    }
  };
}
