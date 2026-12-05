// HistoryView & SavedAnswerView drawer for Saved Answers, Conversations, and Watched Discussions.
// Accessible tabs with roving tabindex + arrow key navigation, sanitized markdown, clickable sources,
// and deferred 8s UndoToast deletion for Saved Answers & Conversations.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { createSkeleton } from '@/shared/design/skeleton';
import { t } from '@/shared/locales/i18n';
import { showEntryQuotes } from '@/shared/entry-requests';
import type { ConversationRecord, SavedAnswerRecord } from '@/shared/types/agent';
import type { AIMessage } from '@/shared/types/providers';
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
  /** Keeps or un-keeps a conversation; kept ones are never deleted by History cleanup. */
  readonly onToggleKeepConversation?: (conversation: ConversationRecord, kept: boolean) => void;
  readonly onUnfollowTopic: (topic: WatchedTopic) => Promise<void> | void;
  readonly getCurrentHost?: () => string;
  readonly onReportAnswer?: (target: OutputReportTarget) => void;
  /** Runs a switch back to the chat view (a cross-fade); default runs it at once. */
  readonly changeView?: (update: () => void) => void;
}

export interface HistoryViewHandle {
  readonly element: HTMLElement;
  /** `null` opens the drawer at once with a skeleton until `updateData` brings the lists. */
  open(data: HistoryData | null, initialTab?: HistoryTabId): void;
  updateData(data: HistoryData): void;
  updateLabels(): void;
  close(): void;
  isOpen(): boolean;
  /** A short polite note (e.g. after un-keeping); kept across re-renders until the drawer closes. */
  announce(message: string): void;
  dispose(): void;
}

/** The note after a Keep toggle in History: only when un-keeping a conversation older than this device's limit. */
export function unkeptNote(
  conversation: Pick<ConversationRecord, 'id' | 'updatedAt'>,
  change: { kept: boolean; retentionDays: number; now: number; activeConversationId?: string }
): string {
  const { kept, retentionDays, now } = change;
  if (kept || retentionDays <= 0 || conversation.updatedAt > now - retentionDays * 24 * 60 * 60 * 1000) {
    return '';
  }
  const key = conversation.id === change.activeConversationId ? 'sidepanel.history.unkeptExpiredOpen' : 'sidepanel.history.unkeptExpired';
  return t(key, { days: String(retentionDays) });
}

export function mountHistoryView(container: HTMLElement, callbacks: HistoryViewCallbacks): HistoryViewHandle {
  const doc = container.ownerDocument ?? document;

  container.classList.add('wk-drawer', 'wk-history-view');
  container.hidden = true;

  let activeTab: HistoryTabId = 'saved';
  let query = '';
  let siteFilter = '';
  let selectedAnswer: SavedAnswerRecord | null = null;
  let currentData: HistoryData = { savedAnswers: [], conversations: [], watched: [] };
  let loading = false;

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

  // Activity: one list for Tasks and Saved, with search, site seals and groups by site.
  interface ActivityItem {
    readonly dataAttr: 'answerId' | 'conversationId';
    readonly id: string;
    readonly host: string;
    readonly title: string;
    readonly excerpt: string;
    readonly at: number;
    readonly status: string;
    readonly open: () => void;
    readonly remove: () => void;
    readonly deleteLabel: string;
    /** Conversations only: kept state and its toggle. */
    readonly keep?: { readonly kept: boolean; readonly label: string; readonly toggle: () => void };
  }

  const textOf = (content: AIMessage['content']): string =>
    typeof content === 'string' ? content : content.map(part => (part.type === 'text' ? part.text : '')).join(' ');
  const flat = (text: string): string => showEntryQuotes(text).replace(/\s+/g, ' ').trim();
  const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  const activityItems = (): ActivityItem[] =>
    activeTab === 'saved'
      ? currentData.savedAnswers.map(answer => ({
          dataAttr: 'answerId',
          id: answer.id,
          host: answer.host,
          title: flat(answer.prompt),
          excerpt: flat(answer.answer).slice(0, 240),
          at: answer.createdAt,
          status: t('sidepanel.history.statusSaved'),
          open: () => {
            selectedAnswer = answer;
            render();
          },
          remove: () => callbacks.onDeleteSavedAnswer(answer),
          deleteLabel: `${t('common.delete')} ${answer.prompt}`
        }))
      : currentData.conversations.map(convo => {
          const first = convo.messages.find(m => m.role === 'user');
          const last = convo.messages.findLast(m => m.role === 'assistant');
          const title = flat(first ? textOf(first.content) : '') || convo.pageTitle || convo.host || t('sidepanel.history.tabTasks');
          return {
            dataAttr: 'conversationId',
            id: convo.id,
            host: convo.host ?? '',
            title: title.slice(0, 140),
            excerpt: last ? flat(textOf(last.content)).slice(0, 240) : '',
            at: convo.updatedAt,
            status: t('sidepanel.history.statusMessages', { count: String(convo.messages.length) }),
            open: () => {
              changeView(() => {
                closeNow();
                callbacks.onOpenConversation(convo);
              });
            },
            remove: () => callbacks.onDeleteConversation(convo),
            deleteLabel: `${t('common.delete')} ${title}`,
            ...(callbacks.onToggleKeepConversation
              ? {
                  keep: {
                    kept: convo.kept === true,
                    label: `${t('sidepanel.history.keep')} ${title.slice(0, 140)}`,
                    toggle: () => callbacks.onToggleKeepConversation?.(convo, convo.kept !== true)
                  }
                }
              : {})
          };
        });

  const renderActivity = (panel: HTMLElement): void => {
    const all = activityItems();
    const here = callbacks.getCurrentHost?.() ?? '';
    const hosts = [...new Set(all.map(item => item.host).filter(Boolean))].sort((x, y) => Number(y === here) - Number(x === here));

    const search = doc.createElement('input');
    search.type = 'search';
    search.className = 'wk-input';
    search.dataset.testid = 'activity-search';
    search.placeholder = t('common.search');
    search.setAttribute('aria-label', t('common.search'));
    search.value = query;

    const seals = doc.createElement('div');
    seals.className = 'wk-activity-seals';
    const list = doc.createElement('div');
    list.className = 'wk-activity-list';

    const paint = (): void => {
      for (const seal of seals.children) {
        seal.setAttribute('aria-pressed', String((seal as HTMLElement).dataset.host === siteFilter));
      }
      const needle = query.trim().toLowerCase();
      const shown = all
        .filter(
          item =>
            (!siteFilter || item.host === siteFilter)
            && (!needle || `${item.title} ${item.excerpt} ${item.host}`.toLowerCase().includes(needle))
        )
        .sort((x, y) => y.at - x.at);
      const groups = new Map<string, ActivityItem[]>();
      for (const item of shown) {
        groups.set(item.host, [...(groups.get(item.host) ?? []), item]);
      }
      const ordered = [...groups].sort(([x], [y]) => Number(y === here) - Number(x === here));
      if (ordered.length === 0) {
        const empty = doc.createElement('p');
        empty.className = 'wk-type-footnote wk-muted';
        empty.textContent = t(activeTab === 'saved' ? 'sidepanel.history.emptySaved' : 'sidepanel.history.emptyConversations');
        list.replaceChildren(empty);
        return;
      }
      list.replaceChildren(
        ...ordered.map(([host, items]) => {
          const group = doc.createElement('section');
          group.dataset.testid = 'activity-group';
          const heading = doc.createElement('h3');
          heading.className = 'wk-type-caption wk-muted wk-activity-group-heading';
          heading.textContent = host;
          if (host && host === here) {
            const mark = doc.createElement('span');
            mark.className = 'wk-seal wk-seal-jade';
            mark.textContent = t('sidepanel.history.thisSite');
            heading.append(' ', mark);
          }
          group.appendChild(heading);
          for (const item of items) {
            group.appendChild(renderActivityItem(item));
          }
          return group;
        })
      );
    };

    for (const host of hosts) {
      const seal = doc.createElement('button');
      seal.type = 'button';
      seal.className = 'wk-seal wk-activity-seal';
      seal.dataset.testid = 'activity-site-filter';
      seal.dataset.host = host;
      seal.textContent = host;
      seal.addEventListener('click', () => {
        siteFilter = siteFilter === host ? '' : host;
        paint();
      });
      seals.appendChild(seal);
    }
    search.addEventListener('input', () => {
      query = search.value;
      paint();
    });
    paint();
    panel.append(search, seals, list);
  };

  const renderActivityItem = (item: ActivityItem): HTMLElement => {
    const card = doc.createElement('article');
    card.className = 'wk-card wk-history-item wk-activity-item';
    card.dataset[item.dataAttr] = item.id;
    card.dataset.testid = 'activity-item';

    const openBtn = doc.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'wk-history-open-btn';
    const lines: Array<[string, string, string]> = [
      ['wk-type-subheadline', item.title, ''],
      ['wk-type-caption wk-muted', [timeFormat.format(item.at), item.status].filter(Boolean).join(' · '), ''],
      ['wk-type-footnote wk-muted wk-line-clamp-2', item.excerpt, 'wk-activity-excerpt']
    ];
    for (const [cls, text, extra] of lines) {
      if (!text) continue;
      const p = doc.createElement('p');
      p.className = `${cls} ${extra}`.trim();
      p.textContent = text;
      openBtn.appendChild(p);
    }
    if (item.keep?.kept) {
      const mark = doc.createElement('span');
      mark.className = 'wk-kept-mark';
      mark.dataset.testid = 'activity-kept';
      mark.append(createIcon('bookmark', doc, 12), t('sidepanel.history.kept'));
      openBtn.children[1]?.append(' · ', mark);
    }
    openBtn.addEventListener('click', item.open);

    const keepBtn = doc.createElement('button');
    if (item.keep) {
      keepBtn.type = 'button';
      keepBtn.className = 'wk-btn wk-btn-quiet wk-btn-icon wk-keep-btn';
      keepBtn.dataset.testid = 'activity-keep';
      keepBtn.title = t('sidepanel.history.keep');
      keepBtn.setAttribute('aria-label', item.keep.label);
      keepBtn.setAttribute('aria-pressed', String(item.keep.kept));
      keepBtn.appendChild(createIcon('bookmark', doc, 16));
      keepBtn.addEventListener('click', item.keep.toggle);
    }

    const delBtn = doc.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'wk-btn wk-btn-quiet wk-btn-icon';
    delBtn.title = t('common.delete');
    delBtn.setAttribute('aria-label', item.deleteLabel);
    delBtn.appendChild(createIcon('trash', doc, 16));
    delBtn.addEventListener('click', item.remove);

    card.append(openBtn, ...(item.keep ? [keepBtn] : []), delBtn);
    return card;
  };

  const statusEl = doc.createElement('p');
  statusEl.className = 'wk-type-footnote wk-muted';
  statusEl.dataset.testid = 'history-status';
  statusEl.setAttribute('role', 'status');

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
      { id: 'conversations', label: t('sidepanel.history.tabTasks') },
      { id: 'saved', label: t('sidepanel.history.tabSaved') },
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
      btn.dataset.testid = `activity-tab-${item.id === 'conversations' ? 'tasks' : item.id}`;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.setAttribute('aria-controls', 'wk-history-tabpanel');
      btn.tabIndex = selected ? 0 : -1;
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        activeTab = item.id;
        siteFilter = '';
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
          siteFilter = '';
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

    if (loading) {
      panel.setAttribute('aria-busy', 'true');
      panel.appendChild(createSkeleton(doc));
    } else if (activeTab !== 'following') {
      renderActivity(panel);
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
    frag.appendChild(statusEl);
    container.replaceChildren(frag);
  };

  const changeView = callbacks.changeView ?? ((update: () => void) => update());

  const closeNow = (): void => {
    if (container.hidden) {
      return;
    }
    selectedAnswer = null;
    container.hidden = true;
    container.replaceChildren();
    callbacks.onClose();
  };

  const close = (): void => changeView(closeNow);

  return {
    element: container,
    open(data: HistoryData | null, initialTab: HistoryTabId = 'saved') {
      loading = data === null;
      currentData = data ?? currentData;
      activeTab = initialTab;
      query = '';
      siteFilter = '';
      selectedAnswer = null;
      statusEl.textContent = '';
      container.hidden = false;
      render();
    },
    updateData(data: HistoryData) {
      loading = false;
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
    announce(message: string) {
      statusEl.textContent = message;
    },
    dispose() {
      doc.removeEventListener('keydown', onKeyDown);
    }
  };
}
