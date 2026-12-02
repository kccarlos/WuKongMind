// HistoryView & SavedAnswerView drawer for Saved Answers, Conversations, and Watched Discussions.
// Accessible tabs with roving tabindex + arrow key navigation, sanitized markdown, clickable sources,
// and deferred 8s UndoToast deletion for Saved Answers & Conversations.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { ConversationRecord, SavedAnswerRecord } from '@/shared/types/agent';
import type { OutputReportTarget } from '@/shared/types/safety';
import type { WatchedTopic } from '@/shared/types/sites';
import { createIcon } from '../components/icons';
import { isAllowedHref, renderSafeMarkdown } from '../components/markdown';
import { createSourcesListElement } from '../components/ResultCards';

export type HistoryTabId = 'saved' | 'conversations' | 'following';

export interface HistoryData {
  readonly savedAnswers: readonly SavedAnswerRecord[];
  readonly conversations: readonly ConversationRecord[];
  readonly watched: readonly WatchedTopic[];
}

export interface HistoryViewCallbacks {
  readonly onClose: () => void;
  readonly onOpenConversation: (conversation: ConversationRecord) => void;
  readonly onDeleteSavedAnswer: (answer: SavedAnswerRecord) => void;
  readonly onDeleteConversation: (conversation: ConversationRecord) => void;
  readonly onUnfollowTopic: (topic: WatchedTopic) => Promise<void> | void;
  readonly onReportAnswer?: (target: OutputReportTarget) => void;
}

export interface HistoryViewHandle {
  readonly element: HTMLElement;
  open(data: HistoryData, initialTab?: HistoryTabId): void;
  updateData(data: HistoryData): void;
  updateLabels(): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

export function mountHistoryView(container: HTMLElement, callbacks: HistoryViewCallbacks): HistoryViewHandle {
  const doc = container.ownerDocument ?? document;

  container.classList.add('wk-drawer', 'wk-history-view');
  container.hidden = true;

  let activeTab: HistoryTabId = 'saved';
  let selectedAnswer: SavedAnswerRecord | null = null;
  let currentData: HistoryData = { savedAnswers: [], conversations: [], watched: [] };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (container.hidden) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (selectedAnswer) {
        selectedAnswer = null;
        render();
      } else {
        close();
      }
    }
  };
  doc.addEventListener('keydown', onKeyDown);

  const renderSavedAnswerDetail = (answer: SavedAnswerRecord): DocumentFragment => {
    const frag = doc.createDocumentFragment();

    const header = doc.createElement('div');
    header.className = 'wk-drawer-header';

    const backBtn = doc.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    backBtn.appendChild(createIcon('back', doc, 16));
    const backSpan = doc.createElement('span');
    backSpan.textContent = t('common.back');
    backBtn.appendChild(backSpan);
    backBtn.addEventListener('click', () => {
      selectedAnswer = null;
      render();
    });

    const title = doc.createElement('h2');
    title.className = 'wk-type-headline wk-truncate';
    title.textContent = answer.prompt || t('sidepanel.card.answerTitle');

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wk-btn wk-btn-quiet wk-btn-icon';
    closeBtn.setAttribute('aria-label', t('common.close'));
    closeBtn.appendChild(createIcon('close', doc, 16));
    closeBtn.addEventListener('click', () => close());

    header.appendChild(backBtn);
    header.appendChild(title);
    header.appendChild(closeBtn);
    frag.appendChild(header);

    const body = doc.createElement('div');
    body.className = 'wk-drawer-body wk-saved-answer-detail';

    const promptCard = doc.createElement('p');
    promptCard.className = 'wk-type-subheadline wk-saved-answer-prompt';
    promptCard.textContent = answer.prompt;
    body.appendChild(promptCard);

    const mdContainer = doc.createElement('div');
    mdContainer.className = 'wk-markdown';
    renderSafeMarkdown(mdContainer, answer.answer);
    body.appendChild(mdContainer);

    if (answer.sources && answer.sources.length > 0) {
      const sourcesEl = createSourcesListElement(answer.sources, doc);
      if (sourcesEl) {
        body.appendChild(sourcesEl);
      }
    }

    const actions = doc.createElement('div');
    actions.className = 'wk-card-actions';

    if (callbacks.onReportAnswer) {
      const reportBtn = doc.createElement('button');
      reportBtn.type = 'button';
      reportBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
      reportBtn.textContent = t('report.title.answer');
      reportBtn.addEventListener('click', () => {
        callbacks.onReportAnswer?.({
          feature: 'agent_answer',
          siteUrl: answer.siteUrl || answer.pageUrl || '',
          pageTitle: answer.pageTitle || answer.host || '',
          pageUrl: answer.pageUrl,
          model: answer.modelId || 'unknown',
          question: answer.prompt,
          text: answer.answer
        });
      });
      actions.appendChild(reportBtn);
    }

    const deleteBtn = doc.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'wk-btn wk-btn-danger wk-btn-compact';
    deleteBtn.textContent = t('common.delete');
    deleteBtn.addEventListener('click', () => {
      selectedAnswer = null;
      callbacks.onDeleteSavedAnswer(answer);
    });
    actions.appendChild(deleteBtn);

    body.appendChild(actions);
    frag.appendChild(body);
    return frag;
  };

  const render = (): void => {
    if (selectedAnswer) {
      container.replaceChildren(renderSavedAnswerDetail(selectedAnswer));
      return;
    }

    const frag = doc.createDocumentFragment();

    const header = doc.createElement('div');
    header.className = 'wk-drawer-header';

    const heading = doc.createElement('h2');
    heading.className = 'wk-type-headline';
    heading.textContent = t('sidepanel.history.title');

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wk-btn wk-btn-quiet wk-btn-icon';
    closeBtn.setAttribute('aria-label', t('common.close'));
    closeBtn.appendChild(createIcon('close', doc, 16));
    closeBtn.addEventListener('click', () => close());

    header.appendChild(heading);
    header.appendChild(closeBtn);
    frag.appendChild(header);

    const tabs: Array<{ id: HistoryTabId; label: string }> = [
      { id: 'saved', label: t('sidepanel.history.tabSaved') },
      { id: 'conversations', label: t('sidepanel.history.tabConversations') },
      { id: 'following', label: t('sidepanel.history.tabFollowing') }
    ];

    const tablist = doc.createElement('div');
    tablist.className = 'wk-tablist';
    tablist.setAttribute('role', 'tablist');
    tablist.setAttribute('aria-label', t('sidepanel.history.title'));

    const tabButtons: HTMLButtonElement[] = [];
    for (let i = 0; i < tabs.length; i += 1) {
      const item = tabs[i];
      if (!item) {
        continue;
      }
      const selected = activeTab === item.id;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.id = `wk-history-tab-${item.id}`;
      btn.className = 'wk-tab';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.setAttribute('aria-controls', 'wk-history-tabpanel');
      btn.tabIndex = selected ? 0 : -1;
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        activeTab = item.id;
        render();
      });
      btn.addEventListener('keydown', ev => {
        let nextIdx = i;
        if (ev.key === 'ArrowRight') {
          nextIdx = (i + 1) % tabs.length;
        } else if (ev.key === 'ArrowLeft') {
          nextIdx = (i - 1 + tabs.length) % tabs.length;
        } else if (ev.key === 'Home') {
          nextIdx = 0;
        } else if (ev.key === 'End') {
          nextIdx = tabs.length - 1;
        } else {
          return;
        }
        ev.preventDefault();
        const nextTab = tabs[nextIdx];
        if (nextTab) {
          activeTab = nextTab.id;
          render();
          container.querySelector<HTMLButtonElement>(`#wk-history-tab-${nextTab.id}`)?.focus();
        }
      });
      tabButtons.push(btn);
      tablist.appendChild(btn);
    }
    frag.appendChild(tablist);

    const panel = doc.createElement('div');
    panel.id = 'wk-history-tabpanel';
    panel.className = 'wk-drawer-body wk-history-list';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `wk-history-tab-${activeTab}`);

    if (activeTab === 'saved') {
      if (currentData.savedAnswers.length === 0) {
        const empty = doc.createElement('p');
        empty.className = 'wk-type-footnote wk-muted';
        empty.textContent = t('sidepanel.history.emptySaved');
        panel.appendChild(empty);
      } else {
        for (const answer of currentData.savedAnswers) {
          const card = doc.createElement('article');
          card.className = 'wk-card wk-history-item';
          card.dataset.answerId = answer.id;

          const openBtn = doc.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'wk-history-open-btn';

          const promptEl = doc.createElement('p');
          promptEl.className = 'wk-type-subheadline';
          promptEl.textContent = answer.prompt;
          openBtn.appendChild(promptEl);

          const snippet = doc.createElement('p');
          snippet.className = 'wk-type-footnote wk-muted wk-line-clamp-2';
          snippet.textContent = answer.answer.slice(0, 180);
          openBtn.appendChild(snippet);

          openBtn.addEventListener('click', () => {
            selectedAnswer = answer;
            render();
          });

          const rowActions = doc.createElement('div');
          rowActions.className = 'wk-card-actions';

          const delBtn = doc.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'wk-btn wk-btn-danger wk-btn-compact';
          delBtn.textContent = t('common.delete');
          delBtn.setAttribute('aria-label', `${t('common.delete')} ${answer.prompt}`);
          delBtn.addEventListener('click', () => {
            callbacks.onDeleteSavedAnswer(answer);
          });
          rowActions.appendChild(delBtn);

          card.appendChild(openBtn);
          card.appendChild(rowActions);
          panel.appendChild(card);
        }
      }
    } else if (activeTab === 'conversations') {
      if (currentData.conversations.length === 0) {
        const empty = doc.createElement('p');
        empty.className = 'wk-type-footnote wk-muted';
        empty.textContent = t('sidepanel.history.emptyConversations');
        panel.appendChild(empty);
      } else {
        for (const convo of currentData.conversations) {
          const card = doc.createElement('article');
          card.className = 'wk-card wk-history-item';
          card.dataset.conversationId = convo.id;

          const firstUserMsg = convo.messages.find(m => m.role === 'user');
          const preview =
            typeof firstUserMsg?.content === 'string'
              ? firstUserMsg.content
              : convo.pageTitle || convo.host || t('sidepanel.history.tabConversations');

          const openBtn = doc.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'wk-history-open-btn';

          const titleEl = doc.createElement('p');
          titleEl.className = 'wk-type-subheadline';
          titleEl.textContent = preview.slice(0, 140);
          openBtn.appendChild(titleEl);

          if (convo.host) {
            const hostEl = doc.createElement('p');
            hostEl.className = 'wk-type-caption wk-muted';
            hostEl.textContent = convo.host;
            openBtn.appendChild(hostEl);
          }

          openBtn.addEventListener('click', () => {
            close();
            callbacks.onOpenConversation(convo);
          });

          const rowActions = doc.createElement('div');
          rowActions.className = 'wk-card-actions';

          const delBtn = doc.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'wk-btn wk-btn-danger wk-btn-compact';
          delBtn.textContent = t('common.delete');
          delBtn.addEventListener('click', () => {
            callbacks.onDeleteConversation(convo);
          });
          rowActions.appendChild(delBtn);

          card.appendChild(openBtn);
          card.appendChild(rowActions);
          panel.appendChild(card);
        }
      }
    } else {
      if (currentData.watched.length === 0) {
        const empty = doc.createElement('p');
        empty.className = 'wk-type-footnote wk-muted';
        empty.textContent = t('sidepanel.history.emptyFollowing');
        panel.appendChild(empty);
      } else {
        for (const topic of currentData.watched) {
          const card = doc.createElement('article');
          card.className = 'wk-card wk-history-item';
          card.dataset.watchedId = topic.id;

          const titleWrap = doc.createElement('div');
          if (isAllowedHref(topic.url)) {
            const a = doc.createElement('a');
            a.href = topic.url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.className = 'wk-type-subheadline';
            a.textContent = topic.title || topic.url;
            titleWrap.appendChild(a);
          } else {
            const p = doc.createElement('p');
            p.className = 'wk-type-subheadline';
            p.textContent = topic.title || topic.url;
            titleWrap.appendChild(p);
          }
          card.appendChild(titleWrap);

          const rowActions = doc.createElement('div');
          rowActions.className = 'wk-card-actions';

          const unfollowBtn = doc.createElement('button');
          unfollowBtn.type = 'button';
          unfollowBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
          unfollowBtn.textContent = t('sidepanel.history.unfollow');
          unfollowBtn.addEventListener('click', () => {
            void callbacks.onUnfollowTopic(topic);
          });
          rowActions.appendChild(unfollowBtn);
          card.appendChild(rowActions);
          panel.appendChild(card);
        }
      }
    }

    frag.appendChild(panel);
    container.replaceChildren(frag);
  };

  const close = (): void => {
    selectedAnswer = null;
    container.hidden = true;
    container.replaceChildren();
    callbacks.onClose();
  };

  return {
    element: container,
    open(data: HistoryData, initialTab: HistoryTabId = 'saved') {
      currentData = data;
      activeTab = initialTab;
      selectedAnswer = null;
      container.hidden = false;
      render();
    },
    updateData(data: HistoryData) {
      currentData = data;
      if (selectedAnswer) {
        selectedAnswer = data.savedAnswers.find(a => a.id === selectedAnswer?.id) ?? null;
      }
      if (!container.hidden) {
        render();
      }
    },
    updateLabels() {
      if (!container.hidden) {
        render();
      } else if (container.childNodes.length > 0) {
        container.replaceChildren();
      }
    },
    close,
    isOpen: () => !container.hidden,
    dispose() {
      doc.removeEventListener('keydown', onKeyDown);
    }
  };
}
