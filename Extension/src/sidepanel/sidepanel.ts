// WukongMind Side Panel entrypoint & live state orchestrator.
// Coordinates GoldRing, Composer, SuggestionRow, ToolRows, ResultCards, ListenRow, UndoToast,
// ThisPagePopover, HistoryView, ConfirmationCard, ConsentDialog, ScriptReviewSheet, ReportDialog,
// VoiceOverlay (wired to VoiceController), Developer Mode views, Embedded Settings iframe drawer,
// and Chrome Built-in AI Summarizer document bridge.
// Layer: sidepanel (imports ONLY sidepanel, services, shared; ZERO background imports; ZERO .then() chains).

import '../shared/design/tokens.css';
import '../shared/design/base.css';
import './sidepanel.css';

import { resolveMascotUrl } from '@/shared/design/mascot';
import type { AgentRingState, AgentRunStatus } from '@/shared/design/ring-state';
import { hydrateSurfaceThemeAndLocale } from '@/shared/design/theme';
import {
  buildEntryText,
  type EntryRequestStorageLike,
  showEntryQuotes,
  takeEntryRequest,
  wrapEntrySelections
} from '@/shared/entry-requests';
import { localizeDocument, t } from '@/shared/locales/i18n';
import {
  buildExtensionsSettingsUrl,
  hasHostPermission,
  isRestrictedBrowserUrl,
  requestHostPermission,
  USER_SCRIPTS_REQUIRED_SUMMARY
} from '@/shared/permissions';
import { redactAuditText } from '@/shared/safety/audit';
import { needsTermsAcceptance, TERMS_VERSION } from '@/shared/safety/terms';
import { siteRuleKey } from '@/shared/tools/action-class';
import type {
  AgentRunSummary,
  AgentTaskStepRecord,
  ConfirmationRequest,
  ConversationRecord,
  NextStep,
  PageContext,
  SavedAnswerRecord,
  StoredTaskRecord
} from '@/shared/types/agent';
import { agentSwitchPatch } from '@/shared/model-roles';
import type { PendingConfirmationState, PublicConfigSnapshot } from '@/shared/types/config';
import type { ConsentRequest } from '@/shared/types/safety';
import type {
  ScriptApprovalRequest,
  ScriptImportPreview,
  ScriptMenuCommand,
  ScriptRepairContext,
  UserScriptRecord
} from '@/shared/types/scripts';
import type { WatchedTopic } from '@/shared/types/sites';
import type { SiteInspectorSnapshot, ToolTrialResult } from '@/shared/types/webmcp';
import { installBuiltinSummarizerBridge } from './builtin-summarizer-bridge';
import { mountCommandMenu } from './components/CommandMenu';
import { createComposer } from './components/Composer';
import { mountComposerSeals } from './components/ComposerSeals';
import { isAgentConfigAvailable, mountGoldRing } from './components/GoldRing';
import { createIcon } from './components/icons';
import { mountListenRow } from './components/ListenRow';
import { MarkdownScheduler, renderSafeMarkdown } from './components/markdown';
import {
  createAnswerCardElement,
  paintAnswerKeepButtons,
  createRunTabsElement,
  fillRunTabSeals,
  createForumListingCardElement,
  createScriptCardElement,
  createSummaryCardElement,
  extractForumListingItems,
  extractSummaryCardData,
  findExportToolResultForStep
} from './components/ResultCards';
import { mountPageCard } from './components/PageCard';
import { mountSetupCard } from './components/SetupCard';
import { computeCommands, mountSuggestionRow, runSuggestion } from './components/SuggestionRow';
import { createErrorBannerElement, retryIsSafe } from './components/ErrorBanner';
import { createRunCardElement, runMetaText } from './components/RunCard';
import { createToolRowElement } from './components/ToolRow';
import { createUserScriptsNotice } from './components/UserScriptsNotice';
import { mountUndoToast } from './components/UndoToast';
import {
  getExtensionId,
  getSidePanelChrome,
  parseTargetTabId,
  resolveEffectiveTabId,
  type SidePanelChromeApiLike,
  sendSidePanelMessage
} from './rpc';
import { mountConfirmationCard } from './views/ConfirmationCard';
import { getProviderDisplayName, mountConsentDialog } from './views/ConsentDialog';
import { mountDeveloperWireModal, mountSiteInspectorView, mountTaskExportDialog, mountToolTrialDialog } from './views/DeveloperViews';
import { mountHistoryView, unkeptNote } from './views/HistoryView';
import { reconcileChildren, TurnNodes } from './transcript-nodes';
import { changeView } from './view-motion';
import { mountReportDialog } from './views/ReportDialog';
import { mountScriptReviewSheet, type ScriptReviewDecision } from './views/ScriptReviewSheet';
import { filterScriptsForPage, mountThisPagePopover } from './views/ThisPagePopover';
import { mountVoiceOverlay } from './views/VoiceOverlay';
import {
  describeVoiceApiError,
  hasVoiceKey,
  isMicrophoneProblem,
  missingVoiceConsent,
  resolveMicMode
} from '@/shared/voice/voice-requirements';
import { VoiceController, type VoiceControllerDeps, type VoiceControllerEvent } from './voice-controller';

export interface InitSidePanelOptions {
  readonly doc?: Document;
  readonly search?: string;
  readonly chrome?: SidePanelChromeApiLike;
  readonly voiceDeps?: VoiceControllerDeps;
  readonly requestHostPermissionFn?: (url: string) => Promise<boolean>;
  readonly hasHostPermissionFn?: (url: string) => Promise<boolean>;
  readonly triggerDownloadFn?: (filename: string, jsonText: string) => void;
}

export interface SidePanelHandle {
  readonly ready: Promise<void>;
  readonly targetTabId: number | undefined;
  refreshState(): Promise<void>;
  dispose(): void;
}

interface PendingRepairInfo {
  readonly scriptId: string;
  readonly preRepairVersion: number;
}

/** The composer keyboard hint is shown until the user has sent this many messages. */
const HINT_SEND_LIMIT = 3;
/** Rapid tab switches and repeated load events refresh the page data once. */
const TAB_REFRESH_DEBOUNCE_MS = 250;

interface TranscriptTurn {
  readonly kind: 'user' | 'task' | 'voice' | 'notice' | 'error';
  readonly id: string;
  readonly text?: string;
  readonly speaker?: 'user' | 'assistant';
  task?: StoredTaskRecord;
  streamingText?: string;
  repairRollback?: PendingRepairInfo;
}

const hostOf = (url: string | undefined): string | undefined => (url && URL.canParse(url) ? new URL(url).hostname || undefined : undefined);

/** Index into the 8 `forumPalette` site tile colours: FNV-1a over the site host, as `DCTheme.forumTint` on iOS. */
function forumTintIndex(siteUrl: string): number {
  let host = siteUrl;
  try {
    host = new URL(siteUrl).hostname.toLowerCase();
  } catch {
    // Hash the raw string.
  }
  let hash = 2_166_136_261;
  for (const byte of new TextEncoder().encode(host)) {
    hash = Math.imul(hash ^ byte, 16_777_619) >>> 0;
  }
  return hash % 8;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultTriggerDownload(filename: string, jsonText: string, doc: Document): void {
  try {
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = doc.createElement('a');
    link.href = url;
    link.download = filename;
    doc.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors.
      }
    }, 1000);
  } catch {
    // Ignore download failures in non-browser DOMs.
  }
}

function mapTaskLifecycleToRunStatus(task: StoredTaskRecord | null): AgentRunStatus {
  if (!task) {
    return 'idle';
  }
  if (task.summary?.status) {
    return task.summary.status;
  }
  switch (task.status) {
    case 'queued':
    case 'running':
    case 'waiting_user_action':
      return 'running';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'stopped';
    case 'failed':
      return 'failed';
  }
}

function resolveScriptForStep(
  step: AgentTaskStepRecord,
  turn: TranscriptTurn,
  allScripts: readonly UserScriptRecord[],
  pageContext: (PageContext & { adapter?: string | null }) | null
): UserScriptRecord | undefined {
  if (turn.repairRollback?.scriptId) {
    const byRepair = allScripts.find(s => s.id === turn.repairRollback?.scriptId);
    if (byRepair) {
      return byRepair;
    }
  }
  if (step.argumentsJson) {
    try {
      const parsed = JSON.parse(step.argumentsJson) as unknown;
      if (isPlainRecord(parsed)) {
        const rawId =
          typeof parsed.script_id === 'string'
            ? parsed.script_id.trim()
            : typeof parsed.scriptId === 'string'
              ? parsed.scriptId.trim()
              : '';
        if (rawId) {
          const byId = allScripts.find(s => s.id === rawId);
          if (byId) {
            return byId;
          }
        }
        const rawName = typeof parsed.name === 'string' ? parsed.name.trim() : '';
        if (rawName) {
          const byName = allScripts.find(s => s.name === rawName) ?? allScripts.find(s => s.name.toLowerCase() === rawName.toLowerCase());
          if (byName) {
            return byName;
          }
        }
      }
    } catch {
      // Ignore malformed step arguments JSON.
    }
  }
  return filterScriptsForPage(pageContext, allScripts)[0];
}

export function initSidePanel(docOrOptions?: Document | InitSidePanelOptions, searchArg?: string): SidePanelHandle {
  const opts: InitSidePanelOptions =
    docOrOptions && 'documentElement' in docOrOptions ? { doc: docOrOptions, search: searchArg } : (docOrOptions ?? {});

  const doc = opts.doc ?? document;
  const search = opts.search ?? globalThis.location?.search ?? '';
  const chromeApi = getSidePanelChrome(opts.chrome);
  const abortController = new AbortController();

  // 1. Apply surface attribute & valid positive integer ?tabId= synchronously.
  doc.documentElement.dataset.surface = 'sidepanel';
  const explicitTabId = parseTargetTabId(search);
  if (explicitTabId !== undefined) {
    doc.documentElement.dataset.targetTabId = String(explicitTabId);
  } else {
    delete doc.documentElement.dataset.targetTabId;
  }

  // Resolve mascot image URL via chrome.runtime.getURL safely (preserving /brand/wave.svg fallback).
  const emptyMascotEl = doc.getElementById('empty-mascot') as HTMLImageElement | null;
  if (emptyMascotEl) {
    try {
      const getUrl = chromeApi?.runtime?.getURL;
      emptyMascotEl.src = resolveMascotUrl('wave', getUrl ? p => getUrl(p) : undefined);
    } catch {
      // Keep static /brand/wave.svg fallback.
    }
  }

  // Inject crisp inline SVG icons into header buttons (zero <img src="brand/mark.svg"> < 40px!).
  const historyBtn = doc.getElementById('history-btn') as HTMLButtonElement | null;
  const settingsBtn = doc.getElementById('settings-btn') as HTMLButtonElement | null;
  const newConversationBtn = doc.getElementById('new-conversation-btn') as HTMLButtonElement | null;
  const overflowBtn = doc.getElementById('overflow-menu-btn') as HTMLButtonElement | null;
  const thisPageBtn = doc.getElementById('this-page-btn') as HTMLButtonElement | null;
  newConversationBtn?.replaceChildren(createIcon('plus', doc, 16));
  historyBtn?.replaceChildren(createIcon('history', doc, 16));
  settingsBtn?.replaceChildren(createIcon('settings', doc, 16));
  overflowBtn?.replaceChildren(createIcon('more', doc, 16));

  // Initial synchronous localization before async storage hydration so #status is immediately Ready.
  localizeDocument(doc);

  // Locate core DOM anchors.
  const goldRingEl = doc.getElementById('gold-ring') ?? doc.createElement('span');
  // The whole panel: the view that fades in when a drawer closes back to the chat.
  const appEl = doc.getElementById('app');
  const conversationListEl = doc.getElementById('conversation-list') ?? doc.createElement('section');
  const conversationListAnchor = doc.createComment('wk-conversation-list-anchor');
  const detachConversationList = (): void => {
    conversationListEl.hidden = true;
    if (conversationListEl.parentNode) {
      conversationListEl.replaceWith(conversationListAnchor);
    }
  };
  const restoreConversationList = (): void => {
    // Back to the chat: show it even if History closed before its fade finished.
    if (appEl) {
      delete appEl.dataset.viewEnter;
    }
    if (conversationListAnchor.parentNode) {
      conversationListAnchor.replaceWith(conversationListEl);
    }
    conversationListEl.hidden = false;
  };
  const statusEl = doc.getElementById('status');
  const emptyStateEl = doc.getElementById('empty-state');
  const messagesSlotEl = doc.getElementById('messages-slot') ?? doc.createElement('div');
  const noticesSlotEl = doc.getElementById('notices-slot') ?? doc.createElement('div');
  const hostAccessStateEl = doc.getElementById('host-access-state') ?? doc.createElement('section');
  const setupCard = mountSetupCard(
    doc.getElementById('setup-card') ?? doc.createElement('section'),
    doc.getElementById('not-set-up-seal') ?? doc.createElement('button'),
    {
      onSaved: saved => {
        config = saved;
        renderNotices();
        syncRingAndComposer();
      },
      onMoreProviders: () => openEmbeddedSettings('providers')
    }
  );
  const composerHostEl = doc.getElementById('composer-host') ?? doc.createElement('div');
  const suggestionRowEl = doc.getElementById('suggestion-row') ?? doc.createElement('section');
  const pageCardEl = doc.getElementById('page-card') ?? doc.createElement('section');
  const listenRowEl = doc.getElementById('listen-row') ?? doc.createElement('section');
  const voiceOverlayEl = doc.getElementById('voice-overlay') ?? doc.createElement('section');
  const undoToastEl = doc.getElementById('undo-toast') ?? doc.createElement('div');
  const thisPagePopoverEl = doc.getElementById('this-page-popover') ?? doc.createElement('div');
  const overflowMenuEl = doc.getElementById('overflow-menu') ?? doc.createElement('div');
  const confirmationCardEl = doc.getElementById('confirmation-card') ?? doc.createElement('section');
  const historyDrawerEl = doc.getElementById('history-drawer') ?? doc.createElement('aside');
  const siteInspectorDrawerEl = doc.getElementById('site-inspector-drawer') ?? doc.createElement('aside');
  const settingsDrawerEl = doc.getElementById('settings-drawer') ?? doc.createElement('aside');
  const consentDialogEl = (doc.getElementById('consent-dialog') as HTMLDialogElement | null) ?? doc.createElement('dialog');
  const scriptReviewEl = (doc.getElementById('script-review-sheet') as HTMLDialogElement | null) ?? doc.createElement('dialog');
  const reportDialogEl = (doc.getElementById('report-dialog') as HTMLDialogElement | null) ?? doc.createElement('dialog');
  const wireModalEl = (doc.getElementById('wire-modal') as HTMLDialogElement | null) ?? doc.createElement('dialog');
  const toolTrialEl = (doc.getElementById('tool-trial-dialog') as HTMLDialogElement | null) ?? doc.createElement('dialog');
  const taskExportEl = (doc.getElementById('task-export-dialog') as HTMLDialogElement | null) ?? doc.createElement('dialog');

  // Install Built-in AI Summarizer Document Bridge immediately.
  const disposeSummarizerBridge = installBuiltinSummarizerBridge({
    runtime: chromeApi?.runtime ?? null
  });

  // State store
  let config: PublicConfigSnapshot | null = null;
  // False until the first getConfig answers: the Terms gate is unknown, so Send stays disabled instead of
  // showing as enabled and then flipping off under the user's click.
  let configResolved = false;
  let pageContext: (PageContext & { adapter?: string | null }) | null = null;
  let allScripts: UserScriptRecord[] = [];
  let menuCommands: ScriptMenuCommand[] = [];
  let userScriptsAvailable = true;
  let hasHostAccess = true;
  let activeConversationId: string | undefined;
  let activeTaskId: string | null = null;
  let latestCompletedTask: StoredTaskRecord | null = null;
  let isWorking = false;
  let startAttemptSeq = 0;
  let activeStartAttempt = 0;
  let stoppedExplicitly = false;
  let hasPendingGate = false;
  let pendingRepairInfo: PendingRepairInfo | null = null;
  let readAloudNotice = '';
  let dictationBaseText = '';
  let isDictationSession = false;
  let liveStartMicPermissionShown = false;
  let savedAnswersCache: SavedAnswerRecord[] = [];
  let conversationsCache: ConversationRecord[] = [];
  // Conversations the user kept (Keep on an answer or in History); History cleanup never deletes them.
  const keptConversationIds = new Set<string>();
  // Update the shown conversation's answer cards in place, so focus stays on the button.
  const paintKeepButtons = (conversationId: string): void =>
    paintAnswerKeepButtons(doc, { conversationId, activeConversationId, kept: keptConversationIds.has(conversationId) });
  // Days History cleanup keeps conversations on this device; 0 is Forever.
  let historyRetentionDays = 0;
  // Only the latest toggle of a conversation may revert it when the save fails.
  const keepToggleSeq = new Map<string, number>();
  const setConversationKept = async (conversationId: string, kept: boolean): Promise<void> => {
    const seq = (keepToggleSeq.get(conversationId) ?? 0) + 1;
    keepToggleSeq.set(conversationId, seq);
    const apply = (value: boolean): void => {
      if (value) keptConversationIds.add(conversationId);
      else keptConversationIds.delete(conversationId);
      conversationsCache = conversationsCache.map(c => (c.id === conversationId ? { ...c, kept: value } : c));
    };
    apply(kept);
    const res = await sendSidePanelMessage<{ updated: boolean }>('setConversationKept', { conversationId, kept }, chromeApi);
    if ((!res.success || !res.data?.updated) && keepToggleSeq.get(conversationId) === seq) {
      apply(!kept);
      paintKeepButtons(conversationId);
      if (historyView.isOpen()) {
        historyView.updateData({ savedAnswers: savedAnswersCache, conversations: conversationsCache, watched: watchedCache });
      }
    }
  };
  // The conversation shown here: cleanup skips it, and its Keep button shows the stored state.
  const noteOpenConversation = (conversationId: string, kept?: boolean): void => {
    void sendSidePanelMessage('markConversationOpen', { conversationId }, chromeApi);
    if (kept !== undefined) {
      if (kept) keptConversationIds.add(conversationId);
      else keptConversationIds.delete(conversationId);
      return;
    }
    void (async () => {
      const res = await sendSidePanelMessage<{ conversation: ConversationRecord | null }>('getConversation', { conversationId }, chromeApi);
      if (res.success && res.data?.conversation?.kept === true && !keptConversationIds.has(conversationId)) {
        keptConversationIds.add(conversationId);
        paintKeepButtons(conversationId);
      }
    })();
  };
  let watchedCache: WatchedTopic[] = [];
  const turns: TranscriptTurn[] = [];
  const stoppedTaskIds = new Set<string>();
  const streamingBodyByTaskId = new Map<string, HTMLElement>();
  // When each turn, step and result card first showed. Restored ones never animate; a re-render mid-entry resumes the
  // entry where it was.
  const shownAtByKey = new Map<string, number>();
  // Finished turns keep their node across re-renders while what they show is unchanged (transcript-nodes.ts).
  const turnNodes = new TurnNodes();
  /** Runs whose folded steps the user opened; kept across re-renders. */
  const openRunSteps = new Set<string>();
  const stepKey = (taskId: string, step: AgentTaskStepRecord): string => `${taskId}:${step.toolCallId}`;
  const markTurnsRestored = (): void => {
    for (const turn of turns) {
      shownAtByKey.set(turn.id, Number.NEGATIVE_INFINITY);
      if (turn.task?.summary.answer) {
        shownAtByKey.set(`${turn.id}:answer`, Number.NEGATIVE_INFINITY);
      }
      for (const step of turn.task?.steps ?? []) {
        shownAtByKey.set(stepKey(turn.id, step), Number.NEGATIVE_INFINITY);
      }
    }
  };
  const enterOnce = (el: HTMLElement, key: string): HTMLElement => {
    const now = Date.now();
    const shownAt = shownAtByKey.get(key) ?? now;
    shownAtByKey.set(key, shownAt);
    if (shownAt !== Number.NEGATIVE_INFINITY) {
      el.classList.add('wk-enter');
      el.style.setProperty('--wk-enter-delay', `${shownAt - now}ms`);
    }
    return el;
  };

  const markdownScheduler = new MarkdownScheduler({ scrollContainer: conversationListEl });
  const goldRing = mountGoldRing(goldRingEl);
  const undoToast = mountUndoToast(undoToastEl);
  const reportDialog = mountReportDialog(reportDialogEl);
  const wireModal = mountDeveloperWireModal(wireModalEl);

  const isDevMode = (): boolean => config?.general.developerMode === true;
  const isTermsBlocked = (): boolean => (config ? needsTermsAcceptance(config.general.termsVersionAccepted) : false);
  const getLatestTask = (): StoredTaskRecord | null =>
    latestCompletedTask
    ?? turns
      .slice()
      .reverse()
      .find(item => item.kind === 'task' && item.task)?.task
    ?? null;

  const getTabId = async (): Promise<number | undefined> => await resolveEffectiveTabId(explicitTabId, chromeApi);

  const setStatusText = (text: string): void => {
    if (statusEl) {
      statusEl.textContent = text;
    }
  };

  const syncMicState = (): void => {
    const hasKey = hasVoiceKey(config?.providers ?? {});
    const mode = resolveMicMode({ hasKey, dictationAvailable: voiceController.isDictationAvailable() });
    if (hasKey) {
      readAloudNotice = '';
    }
    const onAddKey = hasKey ? undefined : () => openEmbeddedSettings('providers');
    if (mode === 'unavailable') {
      composer.setMicState({ unavailableReason: t('voice.needsKey'), ...(onAddKey ? { onAddKey } : {}) });
    } else if (mode === 'dictation') {
      composer.setMicState({ label: t('voice.micDictation'), ...(readAloudNotice ? { notice: readAloudNotice, onAddKey } : {}) });
    } else {
      composer.setMicState(readAloudNotice ? { notice: readAloudNotice } : null);
    }
  };

  const syncComposerGate = (): void => {
    const termsBlocked = isTermsBlocked();
    composer.setBlocked(!configResolved || termsBlocked, termsBlocked ? t('error.termsNotAccepted') : undefined);
    syncMicState();
  };

  const syncRingAndComposer = (): void => {
    const available = config ? (isTermsBlocked() ? true : isAgentConfigAvailable(config)) : true;
    const latestTask =
      turns
        .slice()
        .reverse()
        .find(item => item.kind === 'task' && item.task)?.task ?? null;
    const runStatus: AgentRunStatus = isWorking ? 'running' : stoppedExplicitly ? 'stopped' : mapTaskLifecycleToRunStatus(latestTask);

    const nextRingState: AgentRingState = goldRing.updateFromInput(
      {
        isAvailable: available,
        hasPendingConfirmation: hasPendingGate,
        runStatus,
        lastRunId: latestTask?.id ?? null,
        seenRunId: null
      },
      { panelVisible: false }
    );

    composer.setWorking(isWorking);
    composerSeals.setConfig(config);
    composer.setHintVisible((config?.flags.sentMessageCount ?? 0) < HINT_SEND_LIMIT);
    syncComposerGate();
    suggestionRow.setWorking(isWorking);
    pageCardEl.hidden = isWorking || turns.length > 0;

    if (nextRingState === 'idle' && stoppedExplicitly) {
      setStatusText(t('sidepanel.status.stopped'));
    } else if (nextRingState === 'idle' && turns.length === 0) {
      setStatusText(t('sidepanel.status.ready'));
    } else if (nextRingState === 'working') {
      setStatusText(t('sidepanel.status.working'));
    } else if (nextRingState === 'needsYou') {
      setStatusText(t('ring.state.needsYou'));
    } else if (nextRingState === 'failed') {
      setStatusText(t('sidepanel.status.failed'));
    } else if (nextRingState === 'done') {
      setStatusText(t('sidepanel.status.done'));
    }
  };

  const renderNotices = (): void => {
    const frag = doc.createDocumentFragment();

    // 1. Terms v1 acceptance gate banner
    if (isTermsBlocked()) {
      const banner = doc.createElement('div');
      banner.className = 'wk-banner wk-banner-warning';
      banner.dataset.notice = 'terms';

      const text = doc.createElement('p');
      text.textContent = t('sidepanel.composer.termsBanner');
      banner.appendChild(text);

      const acceptBtn = doc.createElement('button');
      acceptBtn.type = 'button';
      acceptBtn.className = 'wk-btn wk-btn-primary wk-btn-compact';
      acceptBtn.setAttribute('data-testid', 'terms-accept-btn');
      acceptBtn.textContent = t('sidepanel.composer.termsAction');
      acceptBtn.addEventListener('click', () => {
        acceptBtn.disabled = true;
        void (async () => {
          let accepted = false;
          try {
            const syncRes = await sendSidePanelMessage<PublicConfigSnapshot>(
              'updateSyncConfig',
              { general: { termsVersionAccepted: TERMS_VERSION } },
              chromeApi
            );
            if (syncRes.success && syncRes.data) {
              config = syncRes.data;
              accepted = true;
            } else if (syncRes.success && config) {
              config = { ...config, general: { ...config.general, termsVersionAccepted: TERMS_VERSION } };
              accepted = true;
            }
            // Unblock the composer as soon as the acceptance is saved; the onboarding flag is secondary.
            renderNotices();
            syncRingAndComposer();
            if (accepted) {
              await sendSidePanelMessage('updateFlags', { onboardingCompleted: true }, chromeApi);
            }
          } catch {
            // Fall through: keep the banner so the user can try again.
          } finally {
            if (!accepted) {
              acceptBtn.disabled = false;
            }
          }
        })();
      });
      banner.appendChild(acceptBtn);
      frag.appendChild(banner);
    }

    // 2. Provider setup: the card and the header seal show while no model is configured.
    setupCard.update(config);

    noticesSlotEl.replaceChildren(frag);
    renderHostAccessState();
  };

  // Missing access to the current site owns the panel (the empty state and page card hide via CSS).
  const renderHostAccessState = (): void => {
    const pageUrl = pageContext?.url ?? '';
    hostAccessStateEl.hidden = !pageUrl || isRestrictedBrowserUrl(pageUrl) || hasHostAccess;
    if (hostAccessStateEl.hidden) {
      hostAccessStateEl.replaceChildren();
      return;
    }
    const host = pageContext?.host || pageUrl;

    const title = doc.createElement('h2');
    title.id = 'host-access-title';
    title.className = 'wk-type-headline';
    title.textContent = (pageContext?.adapter ?? pageContext?.siteId) === 'discourse' ? t('sidepanel.hostAccess.discourseFound') : host;

    const why = doc.createElement('p');
    why.textContent = t('sidepanel.hostAccess.why');

    const steps = doc.createElement('ol');
    for (const key of ['sidepanel.hostAccess.step1', 'sidepanel.hostAccess.step2', 'sidepanel.hostAccess.step3'] as const) {
      const step = doc.createElement('li');
      step.textContent = t(key);
      steps.appendChild(step);
    }

    const grantBtn = doc.createElement('button');
    grantBtn.type = 'button';
    grantBtn.className = 'wk-btn wk-btn-primary';
    grantBtn.textContent = t('sidepanel.hostAccess.allow', { host });
    grantBtn.addEventListener('click', () => {
      const reqFn = opts.requestHostPermissionFn ?? (url => requestHostPermission(url, chromeApi?.permissions));
      // MV3 Rule 20: call synchronously before any await!
      const promise = reqFn(pageUrl);
      void (async () => {
        if (await promise) {
          hasHostAccess = true;
          renderNotices();
          await refreshPageData();
        }
      })();
    });

    const note = doc.createElement('p');
    note.className = 'wk-type-footnote wk-muted';
    note.textContent = t('sidepanel.hostAccess.note');

    hostAccessStateEl.replaceChildren(title, why, steps, grantBtn, note);
  };

  const openExtensionDetails = async (): Promise<void> => {
    try {
      await chromeApi?.tabs?.create?.({ url: buildExtensionsSettingsUrl(getExtensionId(chromeApi)) });
    } catch {
      // Chrome refused the tab; nothing else can open chrome:// pages from here.
    }
  };
  const userScriptsNotice = (): HTMLElement | null =>
    userScriptsAvailable ? null : createUserScriptsNotice(doc, () => void openExtensionDetails());

  const copyToClipboard = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Restricted environments refuse the clipboard; the card then shows no confirmation.
      return false;
    }
  };

  const startReadAloud = async (text: string, title?: string): Promise<void> => {
    const clean = text.trim();
    if (!clean) {
      return;
    }
    const res = await sendSidePanelMessage('ttsSpeak', { text: clean, ...(title ? { title } : {}) }, chromeApi);
    readAloudNotice = res.success
      ? ''
      : res.code === 'NEEDS_KEY'
        ? t('voice.readAloudNeedsKey')
        : describeVoiceApiError(res.error, config?.voice.provider ?? 'aistudio');
    syncMicState();
  };

  const refreshRunTabSeals = async (): Promise<void> => {
    if (messagesSlotEl.querySelector('[data-run-tab-id]')) {
      fillRunTabSeals(messagesSlotEl, (await chromeApi?.tabs?.query?.({}).catch(() => [])) ?? []);
    }
  };

  const switchToTab = async (tabId: number): Promise<void> => {
    try {
      const tab = await chromeApi?.tabs?.update?.(tabId, { active: true });
      if (tab?.windowId !== undefined) {
        await chromeApi?.windows?.update?.(tab.windowId, { focused: true });
      }
    } catch {
      await refreshRunTabSeals(); // The tab was closed: drop its seal.
    }
  };

  const renderTranscript = (): void => {
    streamingBodyByTaskId.clear();
    if (emptyStateEl) {
      emptyStateEl.hidden = turns.length > 0;
    }
    pageCardEl.hidden = isWorking || turns.length > 0;

    const nodes: HTMLElement[] = [];
    const devMode = isDevMode();

    const latestTaskTurn = turns.findLast(item => item.kind === 'task');
    const focusedRunToggle = (doc.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-testid="run-steps-toggle"]')?.dataset
      .taskId;
    let question = '';
    const renderedTaskIds = new Set<string>();
    // A question whose run has started shows once, as that run card's title; notices between them go inside the card.
    const foldedQuestionIds = new Set<string>();
    turns.forEach((turn, i) => {
      const next = turns.slice(i + 1).find(item => item.kind !== 'notice');
      if (turn.kind === 'user' && next?.kind === 'task') foldedQuestionIds.add(turn.id);
    });
    let cardNotices: DocumentFragment | null = null;
    for (const turn of turns) {
      if (turn.kind === 'user') {
        question = turn.text ?? '';
        if (foldedQuestionIds.has(turn.id)) {
          cardNotices = doc.createDocumentFragment();
          continue;
        }
        nodes.push(
          turnNodes.get(turn.id, turn.text ?? '', () => {
            const bubble = doc.createElement('div');
            bubble.className = 'wk-user-bubble';
            bubble.textContent = turn.text ?? '';
            return enterOnce(bubble, turn.id);
          })
        );
        continue;
      }

      if (turn.kind === 'voice') {
        nodes.push(
          turnNodes.get(turn.id, turn.text ?? '', () => {
            const el = doc.createElement('div');
            el.className = turn.speaker === 'user' ? 'wk-user-bubble' : 'wk-answer-card';
            el.dataset.voiceTranscript = turn.speaker ?? 'assistant';
            el.textContent = turn.text ?? '';
            return enterOnce(el, turn.id);
          })
        );
        continue;
      }

      if (turn.kind === 'notice') {
        const buildNotice = (): HTMLElement => {
          const notice = doc.createElement('div');
          notice.className = 'wk-banner';
          notice.setAttribute('data-testid', 'run-notice');
          notice.textContent = turn.text ?? '';
          return enterOnce(notice, turn.id);
        };
        if (cardNotices) cardNotices.append(buildNotice());
        else nodes.push(turnNodes.get(turn.id, turn.text ?? '', buildNotice));
        continue;
      }

      if (turn.kind === 'error') {
        nodes.push(
          turnNodes.get(turn.id, turn.text ?? '', () => {
            const err = doc.createElement('div');
            err.className = 'wk-banner wk-banner-danger';
            err.setAttribute('role', 'alert');
            err.textContent = redactAuditText(turn.text ?? t('error.unknown'));
            return enterOnce(err, turn.id);
          })
        );
        continue;
      }

      if (turn.kind === 'task' && turn.task) {
        const task = turn.task;
        const working = task.status === 'running' || task.status === 'queued' || task.status === 'waiting_user_action';
        const failed = task.status === 'failed' || task.summary.status === 'failed' || task.summary.status === 'stepLimitReached';
        renderedTaskIds.add(task.id);
        // A finished run is rebuilt only when something it shows changed; the live run and script cards always are.
        const reuseKey =
          working || task.steps.some(s => s.toolName === 'script_save' || s.toolName === 'script_update')
            ? null
            : [
                task.updatedAt,
                task.status,
                task.steps.length,
                task.wireExchanges?.length ?? 0,
                // Covers the answer, sources, opened tabs and tab group, which can change after the run finished.
                JSON.stringify(task.summary),
                turn.streamingText?.length ?? 0,
                devMode,
                turn === latestTaskTurn ? `latest:${isWorking}` : '',
                task.conversationId ? keptConversationIds.has(task.conversationId) : '',
                userScriptsAvailable,
                question,
                cardNotices?.textContent ?? '',
                task.summary.pageUrl && task.summary.pageTitle ? '' : `${pageContext?.url}|${pageContext?.title}`
              ].join('|');
        const reused = turnNodes.reuse(turn.id, reuseKey);
        if (reused) {
          // The age ticks by the minute: update it in place rather than rebuild the card.
          const metaEl = reused.querySelector('[data-testid="run-meta"]');
          const meta = runMetaText({
            stepCount: task.steps.length,
            sourceCount: task.summary.sources?.length ?? 0,
            startedAt: task.createdAt,
            now: Date.now()
          });
          if (metaEl && metaEl.textContent !== meta) metaEl.textContent = meta;
          nodes.push(reused);
          question = '';
          cardNotices = null;
          continue;
        }
        const { card: taskWrap, steps: stepsEl } = createRunCardElement(
          {
            taskId: task.id,
            question: question || task.summary.prompt,
            host: hostOf(task.summary.pageUrl),
            stepCount: task.steps.length,
            sourceCount: task.summary.sources?.length ?? 0,
            startedAt: task.createdAt,
            now: Date.now(),
            state: working ? 'working' : failed ? 'failed' : task.status === 'cancelled' ? 'stopped' : 'done',
            expanded: openRunSteps.has(task.id),
            onToggle: open => (open ? openRunSteps.add(task.id) : openRunSteps.delete(task.id))
          },
          doc
        );
        question = '';
        if (cardNotices) taskWrap.firstElementChild?.after(cardNotices);
        cardNotices = null;
        taskWrap.classList.add('wk-task-turn');
        taskWrap.dataset.taskId = task.id;

        // Render ToolRows
        let renderedSummaryMarkdown = '';
        const hasWireExchanges = Array.isArray(task.wireExchanges) && task.wireExchanges.length > 0;
        if (Array.isArray(task.steps) && task.steps.length > 0) {
          for (const step of task.steps) {
            const row = createToolRowElement(
              step,
              {
                developerMode: devMode,
                isActive: false,
                onInspectWire: devMode && hasWireExchanges ? () => wireModal.open(task.wireExchanges ?? []) : undefined
              },
              doc
            );
            stepsEl.appendChild(enterOnce(row, stepKey(task.id, step)));
            const notice = step.isError && step.resultSummary === USER_SCRIPTS_REQUIRED_SUMMARY ? userScriptsNotice() : null;
            if (notice) {
              taskWrap.appendChild(notice);
            }

            // Structured ForumListingCard for list_latest / search_forum / search_comments
            if (
              !step.isError
              && (step.toolName === 'list_latest' || step.toolName === 'search_forum' || step.toolName === 'search_comments')
            ) {
              const toolResult = findExportToolResultForStep(task.exportTrace, step);
              const items = extractForumListingItems(step, toolResult);
              const listCard = createForumListingCardElement(t(`sidepanel.tool.verb.${step.toolName}`), items, doc);
              if (listCard) {
                taskWrap.appendChild(listCard);
              }
            }

            // SummaryCard for summarize_topic
            if (!step.isError && step.toolName === 'summarize_topic') {
              const toolResult = findExportToolResultForStep(task.exportTrace, step);
              const summaryData = extractSummaryCardData(step, task, toolResult);
              if (summaryData) {
                renderedSummaryMarkdown = summaryData.summaryMarkdown;
                const summaryCard = createSummaryCardElement(
                  {
                    title: summaryData.title,
                    summaryMarkdown: summaryData.summaryMarkdown,
                    sources: task.summary.sources,
                    reportTarget: {
                      feature: 'summary',
                      siteUrl: task.summary.pageUrl || pageContext?.siteUrl || '',
                      pageTitle: summaryData.title || task.summary.pageTitle || pageContext?.title || '',
                      pageUrl: task.summary.pageUrl || pageContext?.url,
                      model: task.summary.modelId || 'unknown',
                      question: task.summary.prompt,
                      text: summaryData.summaryMarkdown
                    },
                    onCopy: copyToClipboard,
                    onReadAloud: (txt, title) => {
                      void startReadAloud(txt, title);
                    },
                    onReport: target => reportDialog.open(target)
                  },
                  doc
                );
                taskWrap.appendChild(enterOnce(summaryCard, `${turn.id}:answer`));
              }
            }

            // ScriptCard for script_save / script_update (with Undo button on repair/update)
            if (!step.isError && (step.toolName === 'script_save' || step.toolName === 'script_update')) {
              const matchedScript = resolveScriptForStep(step, turn, allScripts, pageContext);
              const rollbackVersion =
                turn.repairRollback?.preRepairVersion
                ?? (step.toolName === 'script_update' && matchedScript && matchedScript.version > 1
                  ? matchedScript.version - 1
                  : undefined);
              if (matchedScript) {
                const scriptCard = createScriptCardElement(
                  {
                    script: matchedScript,
                    rollbackTargetVersion: rollbackVersion,
                    onToggle: async (scriptId, enabled) => {
                      await sendSidePanelMessage('toggleScript', { scriptId, enabled }, chromeApi);
                      await refreshPageData();
                    },
                    onRollback: async (scriptId, targetVersion) => {
                      await sendSidePanelMessage('rollbackScript', { scriptId, targetVersion }, chromeApi);
                      await refreshPageData();
                    }
                  },
                  doc
                );
                taskWrap.appendChild(scriptCard);
              }
            }
          }
        }

        // Answer or streaming content or error
        const finalAnswer = task.summary.answer || turn.streamingText || '';
        const hasSummaryStep = task.steps.some(s => !s.isError && s.toolName === 'summarize_topic');
        if (failed) {
          // Retry sends the same question again; it is offered on the latest run only, not for a step limit, and not once
          // an action step succeeded (a replay could click or submit twice). It is a new run on the current tab: the
          // original selection and picked-element context are not carried over.
          const retryPrompt = question || task.summary.prompt;
          const canRetry = task.summary.status === 'failed' && retryPrompt && turn === latestTaskTurn && retryIsSafe(task.steps);
          taskWrap.appendChild(
            createErrorBannerElement(
              {
                message: redactAuditText(task.error || task.summary.error || t('sidepanel.status.failed')),
                ...(canRetry ? { onRetry: () => void submitTaskPrompt(retryPrompt) } : {})
              },
              doc
            )
          );
        } else if (finalAnswer) {
          if (working) {
            const streamEl = doc.createElement('div');
            streamEl.className = 'wk-markdown';
            renderSafeMarkdown(streamEl, finalAnswer);
            streamingBodyByTaskId.set(task.id, streamEl);
            taskWrap.appendChild(streamEl);
          } else if (
            !hasSummaryStep
            || (finalAnswer.trim() !== renderedSummaryMarkdown.trim()
              && finalAnswer.trim() !== (task.steps.find(s => s.toolName === 'summarize_topic')?.resultSummary ?? '').trim())
          ) {
            const answerCard = createAnswerCardElement(
              {
                answer: finalAnswer,
                sources: task.summary.sources,
                usage: task.summary.usage,
                developerMode: devMode,
                reportTarget: {
                  feature: 'agent_answer',
                  siteUrl: task.summary.pageUrl || pageContext?.siteUrl || '',
                  pageTitle: task.summary.pageTitle || pageContext?.title || '',
                  pageUrl: task.summary.pageUrl || pageContext?.url,
                  model: task.summary.modelId || 'unknown',
                  question: task.summary.prompt,
                  text: finalAnswer
                },
                onCitationPassage: async (ref, source) => {
                  const sameDoc = (a: string, b: string): boolean => a.split('#')[0] === b.split('#')[0];
                  if (!source || !pageContext?.url || !sameDoc(source.url, pageContext.url)) {
                    return 'off-page';
                  }
                  const tabId = await getTabId();
                  const res = await sendSidePanelMessage<{ found: boolean }>(
                    'highlightCitation',
                    { ...(tabId !== undefined ? { tabId } : {}), quote: ref.passage, postNumber: ref.postNumber },
                    chromeApi
                  );
                  return res.success && res.data?.found ? 'found' : 'missing';
                },
                onCopy: copyToClipboard,
                onReadAloud: (txt, title) => {
                  void startReadAloud(txt, title);
                },
                onReport: target => reportDialog.open(target),
                ...(task.conversationId
                  ? {
                      kept: keptConversationIds.has(task.conversationId),
                      onToggleKeep: (kept: boolean) => {
                        void setConversationKept(task.conversationId, kept);
                        paintKeepButtons(task.conversationId);
                      }
                    }
                  : {}),
                onInspectWire: devMode && hasWireExchanges ? () => wireModal.open(task.wireExchanges ?? []) : undefined,
                onExportTask: devMode && hasWireExchanges ? () => taskExportDialog.open(task.id) : undefined,
                ...(turn === latestTaskTurn && !isWorking && task.summary.nextSteps?.length
                  ? {
                      nextSteps: task.summary.nextSteps,
                      onNextStep: (step: NextStep) =>
                        step.label.endsWith('…') ? composer.setValue(step.prompt, { focus: true }) : void submitTaskPrompt(step.prompt)
                    }
                  : {})
              },
              doc
            );
            taskWrap.appendChild(enterOnce(answerCard, `${turn.id}:answer`));
          }
        } else if (task.status === 'running' || task.status === 'queued') {
          const streamEl = doc.createElement('div');
          streamEl.className = 'wk-markdown';
          streamingBodyByTaskId.set(task.id, streamEl);
          taskWrap.appendChild(streamEl);
        }

        const finished = task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled';
        if (task.summary.openedTabIds?.length) {
          const taskId = task.id;
          taskWrap.appendChild(
            createRunTabsElement(
              {
                tabIds: task.summary.openedTabIds,
                finished,
                onSwitch: tabId => void switchToTab(tabId),
                grouped: task.summary.tabGroupId !== undefined,
                onGroup: () => {
                  // MV3 Rule 20: permissions.request runs in the click turn, before any await.
                  const granted = chromeApi?.permissions?.request({ permissions: ['tabGroups'] }) ?? Promise.resolve(false);
                  void (async () => {
                    if (await granted.catch(() => false)) {
                      await sendSidePanelMessage('groupRunTabs', { taskId }, chromeApi);
                    }
                  })();
                },
                onClose: () => void sendSidePanelMessage('closeRunTabs', { taskId }, chromeApi)
              },
              doc
            )
          );
        }

        nodes.push(turnNodes.keep(turn.id, reuseKey, enterOnce(taskWrap, turn.id)));
      }
    }

    reconcileChildren(messagesSlotEl, nodes);
    turnNodes.commit();
    for (const id of openRunSteps) {
      if (!renderedTaskIds.has(id)) openRunSteps.delete(id);
    }
    if (focusedRunToggle) {
      for (const el of messagesSlotEl.querySelectorAll<HTMLElement>('[data-testid="run-steps-toggle"]')) {
        if (el.dataset.taskId === focusedRunToggle) {
          el.focus({ preventScroll: true });
          break;
        }
      }
    }
    void refreshRunTabSeals();
  };

  // Task export confirmation dialog
  const taskExportDialog = mountTaskExportDialog(taskExportEl, {
    onConfirmExport: async taskId => {
      const res = await sendSidePanelMessage<{ filename?: string; json?: string; document?: unknown }>('exportTask', { taskId }, chromeApi);
      if (res.success && res.data) {
        const jsonText = typeof res.data.json === 'string' ? res.data.json : JSON.stringify(res.data.document ?? res.data, null, 2);
        const filename = typeof res.data.filename === 'string' && res.data.filename ? res.data.filename : `wukongmind-task-${taskId}.json`;
        if (opts.triggerDownloadFn) {
          opts.triggerDownloadFn(filename, jsonText);
        } else {
          defaultTriggerDownload(filename, jsonText, doc);
        }
      }
    }
  });

  // ToolTrialDialog + SiteInspectorView
  const toolTrialDialog = mountToolTrialDialog(toolTrialEl, {
    onOpenChange: open => {
      siteInspectorDrawerEl.inert = open;
      if (open) {
        siteInspectorDrawerEl.setAttribute('aria-hidden', 'true');
      } else {
        siteInspectorDrawerEl.removeAttribute('aria-hidden');
      }
    },
    onRunTrial: async (toolName, args, checkShape) => {
      const tabId = await getTabId();
      const res = await sendSidePanelMessage<ToolTrialResult>(
        'runToolTrial',
        {
          ...(tabId !== undefined ? { tabId } : {}),
          ...(pageContext?.host ? { host: pageContext.host } : {}),
          ...(pageContext?.url ? { pageUrl: pageContext.url } : {}),
          toolName,
          arguments: args,
          ...(checkShape !== undefined ? { checkShape } : {})
        },
        chromeApi
      );
      if (res.success && res.data) {
        return res.data;
      }
      return {
        ok: false,
        host: pageContext?.host ?? '',
        tool: toolName,
        durationMs: 0,
        resultBytes: 0,
        error: res.success ? 'Tool trial failed.' : res.error,
        audited: false
      };
    }
  });

  const siteInspectorView = mountSiteInspectorView(siteInspectorDrawerEl, {
    changeView: update => changeView(doc, update, () => appEl),
    onClose: () => {
      composer.input.focus();
    },
    onTrialTool: tool => {
      toolTrialDialog.open(tool);
    },
    onForgetSite: async host => {
      await sendSidePanelMessage('forgetSite', { host }, chromeApi);
      await refreshPageData();
    }
  });

  const openSiteInspector = async (): Promise<void> => {
    if (!isDevMode()) {
      return;
    }
    const tabId = await getTabId();
    const res = await sendSidePanelMessage<SiteInspectorSnapshot>(
      'getSiteInspector',
      {
        ...(tabId !== undefined ? { tabId } : {}),
        ...(pageContext?.host ? { host: pageContext.host } : {}),
        ...(pageContext?.url ? { url: pageContext.url } : {})
      },
      chromeApi
    );
    if (res.success && res.data) {
      const snapshot = res.data;
      changeView(
        doc,
        () => siteInspectorView.open(snapshot),
        () => siteInspectorDrawerEl
      );
    }
  };

  // ConfirmationCard
  const confirmationCard = mountConfirmationCard(confirmationCardEl, {
    onResolve: async (requestId, allow, forTask) => {
      hasPendingGate = false;
      await sendSidePanelMessage('resolveConfirmation', { requestId, allow, forTask }, chromeApi);
      syncRingAndComposer();
    }
  });

  // A card whose run has stopped or ended must not linger: remove it (its buttons go with it) and hand focus to the composer.
  const dismissPendingCard = (taskId?: string): boolean => {
    const cardTaskId = confirmationCard.getCurrentTaskId();
    if (!confirmationCard.getCurrentRequestId() || (taskId && cardTaskId !== taskId)) {
      return false;
    }
    const hadFocus = confirmationCardEl.contains(doc.activeElement);
    confirmationCard.hide();
    hasPendingGate = false;
    if (hadFocus) {
      composer.input.focus();
    }
    return true;
  };

  // ConsentDialog
  const consentDialog = mountConsentDialog(consentDialogEl, {
    onResolve: async (request, decision) => {
      hasPendingGate = false;
      await sendSidePanelMessage('resolveConsent', { requestId: request.requestId, providerId: request.providerId, decision }, chromeApi);
      if (decision === 'declined') {
        const providerName = getProviderDisplayName(request.providerId);
        turns.push({
          kind: 'error',
          id: `consent-declined-${Date.now()}`,
          text: t('error.consentDeclined', { provider: providerName })
        });
        isWorking = false;
        renderTranscript();
      }
      syncRingAndComposer();
    }
  });

  // ScriptReviewSheet
  const scriptReviewSheet = mountScriptReviewSheet(scriptReviewEl, {
    userScriptsNotice,
    onDecision: async (decision: ScriptReviewDecision) => {
      hasPendingGate = false;
      if (decision.kind === 'approval') {
        await sendSidePanelMessage(
          'resolveScriptApproval',
          { requestId: decision.requestId, approved: decision.approved, turnOn: decision.turnOn },
          chromeApi
        );
      } else if (decision.confirmed) {
        await sendSidePanelMessage(
          'confirmScriptImport',
          {
            url: decision.url,
            ...(decision.existingScriptId ? { existingScriptId: decision.existingScriptId } : {}),
            enable: decision.enable
          },
          chromeApi
        );
      }
      await refreshPageData();
      syncRingAndComposer();
    }
  });

  // HistoryView & deferred 8s Undo deletion for Saved Answers / Conversations
  const historyView = mountHistoryView(historyDrawerEl, {
    changeView: update => changeView(doc, update, () => appEl),
    getCurrentHost: () => pageContext?.host ?? '',
    onClose: () => {
      restoreConversationList();
      historyBtn?.focus();
    },
    onOpenConversation: convo => {
      restoreConversationList();
      activeConversationId = convo.id;
      noteOpenConversation(convo.id, convo.kept === true);
      stoppedExplicitly = false;
      turns.length = 0;
      for (let i = 0; i < convo.messages.length; i += 1) {
        const msg = convo.messages[i];
        if (!msg) {
          continue;
        }
        const text = typeof msg.content === 'string' ? msg.content : '';
        if (msg.role === 'user' && text) {
          turns.push({ kind: 'user', id: `hist-u-${i}`, text: showEntryQuotes(text) });
        } else if (msg.role === 'assistant' && text) {
          turns.push({ kind: 'voice', id: `hist-a-${i}`, speaker: 'assistant', text });
        }
      }
      markTurnsRestored();
      renderTranscript();
      syncRingAndComposer();
    },
    onDeleteSavedAnswer: answer => {
      const idx = savedAnswersCache.findIndex(item => item.id === answer.id);
      if (idx === -1) {
        return;
      }
      savedAnswersCache = savedAnswersCache.filter(item => item.id !== answer.id);
      historyView.updateData({
        savedAnswers: savedAnswersCache,
        conversations: conversationsCache,
        watched: watchedCache
      });
      undoToast.offer({
        message: t('sidepanel.toast.answerDeleted'),
        onUndo: () => {
          const restored = [...savedAnswersCache];
          restored.splice(Math.min(idx, restored.length), 0, answer);
          savedAnswersCache = restored;
          historyView.updateData({
            savedAnswers: savedAnswersCache,
            conversations: conversationsCache,
            watched: watchedCache
          });
        },
        onExpire: async () => {
          await sendSidePanelMessage('deleteSavedAnswer', { answerId: answer.id }, chromeApi);
        }
      });
    },
    onDeleteConversation: convo => {
      const idx = conversationsCache.findIndex(item => item.id === convo.id);
      if (idx === -1) {
        return;
      }
      conversationsCache = conversationsCache.filter(item => item.id !== convo.id);
      historyView.updateData({
        savedAnswers: savedAnswersCache,
        conversations: conversationsCache,
        watched: watchedCache
      });
      undoToast.offer({
        message: t('sidepanel.toast.conversationDeleted'),
        onUndo: () => {
          const restored = [...conversationsCache];
          restored.splice(Math.min(idx, restored.length), 0, convo);
          conversationsCache = restored;
          historyView.updateData({
            savedAnswers: savedAnswersCache,
            conversations: conversationsCache,
            watched: watchedCache
          });
        },
        onExpire: async () => {
          await sendSidePanelMessage('deleteConversation', { conversationId: convo.id }, chromeApi);
        }
      });
    },
    onToggleKeepConversation: (convo, kept) => {
      void setConversationKept(convo.id, kept);
      paintKeepButtons(convo.id);
      historyView.updateData({ savedAnswers: savedAnswersCache, conversations: conversationsCache, watched: watchedCache });
      historyView.announce(unkeptNote(convo, { kept, retentionDays: historyRetentionDays, now: Date.now(), activeConversationId }));
      // The list re-renders; keep focus on this row's Keep button.
      historyDrawerEl.querySelector<HTMLElement>(`[data-conversation-id="${CSS.escape(convo.id)}"] [data-testid="activity-keep"]`)?.focus();
    },
    onUnfollowTopic: async topic => {
      await sendSidePanelMessage('removeWatch', { id: topic.id }, chromeApi);
      watchedCache = watchedCache.filter(w => w.id !== topic.id);
      historyView.updateData({
        savedAnswers: savedAnswersCache,
        conversations: conversationsCache,
        watched: watchedCache
      });
      await refreshPageData();
    },
    onReportAnswer: target => reportDialog.open(target)
  });

  // Selections from entry requests whose quote is in the composer; wrapped as untrusted content when the prompt is sent.
  let entrySelections: string[] = [];
  // The pages and frames those selections came from; the background checks site rules on them.
  let entrySourceUrls: string[] = [];

  // Start task helper
  const submitTaskPrompt = async (prompt: string, extra?: { repairScriptId?: string }): Promise<void> => {
    const trimmed = prompt.trim();
    if (!trimmed || isWorking) {
      return;
    }
    if (isTermsBlocked()) {
      composer.releaseSubmitLock();
      renderNotices();
      return;
    }

    // Acquire synchronous working lock & per-attempt sequence token BEFORE any await so rapid double-clicks
    // or stop+resubmit races cannot dispatch duplicate runs or leak stale tasks.
    const attemptId = ++startAttemptSeq;
    activeStartAttempt = attemptId;
    stoppedExplicitly = false;
    isWorking = true;
    syncRingAndComposer();

    let finalPrompt = wrapEntrySelections(trimmed, entrySelections);
    const entrySources = entrySelections.length > 0 ? { entrySourceUrls } : {};
    entrySelections = [];
    entrySourceUrls = [];
    let repairTargetPayload: { scriptId: string; scriptName?: string; preRepairVersion?: number; preRepairEnabled?: boolean } | undefined;

    try {
      if (extra?.repairScriptId) {
        const repairRes = await sendSidePanelMessage<{ repairContext: ScriptRepairContext }>(
          'buildScriptRepairContext',
          { scriptId: extra.repairScriptId, ...(pageContext?.url ? { currentPageUrl: pageContext.url } : {}) },
          chromeApi
        );
        if (activeStartAttempt !== attemptId) {
          return;
        }
        if (repairRes.success && repairRes.data?.repairContext) {
          const repairCtx = repairRes.data.repairContext;
          finalPrompt = repairCtx.contextText ? `${repairCtx.prompt}\n\n${repairCtx.contextText}` : repairCtx.prompt;
          repairTargetPayload = repairCtx.target;
          pendingRepairInfo = {
            scriptId: repairCtx.target.scriptId,
            preRepairVersion: repairCtx.target.preRepairVersion
          };
        }
      }

      // The history shows the tab names; the tab text only travels in the request.
      const attachedTabs = composerSeals.getTabs();
      composerSeals.clearTabs();
      const pickedElement = composerSeals.getElement();
      composerSeals.setElement(null);
      void cancelPicking();
      turns.push({
        kind: 'user',
        id: `u-${Date.now()}`,
        text: [
          trimmed,
          ...attachedTabs.map(tab => `@${tab.title.slice(0, 20)}`),
          ...(pickedElement ? [t('sidepanel.composer.elementSeal', { label: pickedElement.label.slice(0, 24) })] : [])
        ].join(' ')
      });
      if (config && config.flags.sentMessageCount < HINT_SEND_LIMIT) {
        const sentMessageCount = config.flags.sentMessageCount + 1;
        config = { ...config, flags: { ...config.flags, sentMessageCount } };
        void sendSidePanelMessage('updateFlags', { sentMessageCount }, chromeApi);
      }
      renderTranscript();
      syncRingAndComposer();

      const tabId = await getTabId();
      if (activeStartAttempt !== attemptId) {
        return;
      }

      // P9: Refresh bound tab's live pageContext before each turn so <page_context> reflects recent navigations.
      const freshCtxRes = await sendSidePanelMessage<PageContext & { adapter?: string | null }>(
        'getPageContext',
        tabId !== undefined ? { tabId } : {},
        chromeApi
      );
      if (activeStartAttempt !== attemptId) {
        return;
      }
      if (freshCtxRes.success && freshCtxRes.data) {
        pageContext = freshCtxRes.data;
      }

      // P18: Collect recent finished voice transcript turns since the last Agent task turn.
      const voiceContextLines: string[] = [];
      let lastTaskTurnIdx = -1;
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        if (turns[i]?.kind === 'task') {
          lastTaskTurnIdx = i;
          break;
        }
      }
      for (let i = lastTaskTurnIdx + 1; i < turns.length; i += 1) {
        const turn = turns[i];
        const voiceText = typeof turn?.text === 'string' ? turn.text.trim() : '';
        if (turn?.kind === 'voice' && turn.id.startsWith('voice-') && voiceText) {
          const speakerLabel = turn.speaker === 'user' ? 'User (voice)' : 'Assistant (voice)';
          voiceContextLines.push(`${speakerLabel}: ${voiceText}`);
        }
      }

      const clientRequestId = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `req_${Date.now()}`;

      const res = await sendSidePanelMessage<{ taskId: string; task: StoredTaskRecord; summary: AgentRunSummary; blockedSites?: string[] }>(
        'startTask',
        {
          prompt: finalPrompt,
          clientRequestId,
          ...(activeConversationId ? { conversationId: activeConversationId } : {}),
          ...(tabId !== undefined ? { tabId } : {}),
          ...(pageContext ? { pageContext } : {}),
          ...(composerSeals.usesSelection() ? { scope: 'selection' } : {}),
          ...(attachedTabs.length > 0 ? { attachedTabs: attachedTabs.map(tab => tab.id) } : {}),
          ...(pickedElement ? { pickedElement: pickedElement.description, pickedElementUrl: pickedElement.url ?? '' } : {}),
          ...entrySources,
          ...(voiceContextLines.length > 0 ? { voiceContextLines } : {}),
          ...(repairTargetPayload ? { repairTarget: repairTargetPayload } : {})
        },
        chromeApi
      );

      if (activeStartAttempt !== attemptId) {
        if (res.success && res.data?.taskId) {
          stoppedTaskIds.add(res.data.taskId);
          void sendSidePanelMessage('stopTask', { taskId: res.data.taskId, reason: 'user_stop' }, chromeApi);
        }
        return;
      }

      if (!res.success || !res.data) {
        isWorking = false;
        activeStartAttempt = 0;
        pendingRepairInfo = null;
        turns.push({
          kind: 'error',
          id: `err-${Date.now()}`,
          text: res.success ? t('error.unknown') : res.error
        });
        renderTranscript();
        syncRingAndComposer();
        return;
      }

      stoppedExplicitly = false;
      activeTaskId = res.data.taskId;
      const startedConversationId = res.data.task.conversationId;
      if (startedConversationId) {
        noteOpenConversation(startedConversationId, keptConversationIds.has(startedConversationId));
      }
      activeConversationId = startedConversationId || activeConversationId;

      const existingTurn = turns.find(item => item.kind === 'task' && item.id === res.data.taskId);
      if (existingTurn) {
        existingTurn.task = res.data.task;
        if (pendingRepairInfo && !existingTurn.repairRollback) {
          existingTurn.repairRollback = pendingRepairInfo;
        }
      } else {
        turns.push({
          kind: 'task',
          id: res.data.taskId,
          task: res.data.task,
          ...(pendingRepairInfo ? { repairRollback: pendingRepairInfo } : {})
        });
      }

      // Attached content from a blocked site was left out: say so quietly, just above the run.
      if (res.data.blockedSites?.length) {
        const text = t('sidepanel.notice.siteBlocked', { sites: res.data.blockedSites.join(', ') });
        turns.splice(
          turns.findIndex(item => item.kind === 'task' && item.id === res.data?.taskId),
          0,
          { kind: 'notice', id: `n-${res.data.taskId}`, text }
        );
      }

      const terminal = res.data.task.status === 'completed' || res.data.task.status === 'failed' || res.data.task.status === 'cancelled';
      if (terminal) {
        isWorking = false;
        latestCompletedTask = res.data.task;
        activeTaskId = null;
        pendingRepairInfo = null;
        await refreshPageData();
        if (activeStartAttempt !== attemptId) {
          return;
        }
        activeStartAttempt = 0;
      }

      renderTranscript();
      renderOverflowMenu();
      syncRingAndComposer();
    } catch (err: unknown) {
      if (activeStartAttempt !== attemptId) {
        return;
      }
      isWorking = false;
      activeStartAttempt = 0;
      pendingRepairInfo = null;
      turns.push({
        kind: 'error',
        id: `err-${Date.now()}`,
        text: err instanceof Error ? err.message : t('error.unknown')
      });
      renderTranscript();
      syncRingAndComposer();
    }
  };

  // VoiceController + ListenRow + VoiceOverlay wiring
  let listenRow!: ReturnType<typeof mountListenRow>;
  let voiceOverlay!: ReturnType<typeof mountVoiceOverlay>;

  const handleVoiceControllerEvent = (event: VoiceControllerEvent): void => {
    if (event.type === 'ttsState') {
      listenRow.handleTtsEvent(event);
      return;
    }
    if (event.type === 'micPermissionRequired') {
      liveStartMicPermissionShown = true;
    }
    if (event.type === 'dictationFallback') {
      isDictationSession = true;
      voiceOverlay.show({ mode: 'dictation', noteKey: 'voice.dictationNoKey' });
      syncRingAndComposer();
      return;
    }
    const liveProvider = config?.voice.provider ?? 'aistudio';
    const liveFailure = !isDictationSession && !voiceController.isDictationActive();
    if (liveFailure && event.type === 'ended' && event.reason === 'error') {
      voiceOverlay.handleVoiceEvent({ ...event, detail: describeVoiceApiError(event.detail, liveProvider) });
    } else if (liveFailure && event.type === 'error' && !isMicrophoneProblem(event.message)) {
      voiceOverlay.handleVoiceEvent({ ...event, message: describeVoiceApiError(event.message, liveProvider) });
    } else {
      voiceOverlay.handleVoiceEvent(event);
    }

    if (event.type === 'transcript' && event.finished && event.text.trim()) {
      turns.push({
        kind: 'voice',
        id: `voice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        speaker: event.speaker,
        text: event.text.trim()
      });
      renderTranscript();
    } else if (event.type === 'dictation' && event.isFinal && event.text.trim()) {
      const chunk = event.text.trim();
      const joined = dictationBaseText ? `${dictationBaseText} ${chunk}` : chunk;
      composer.setValue(joined, { focus: true });
      voiceOverlay.hide();
      syncRingAndComposer();
    } else if (event.type === 'state') {
      if (voiceController.isDictationActive() || isDictationSession) {
        if (event.state === 'error') {
          isDictationSession = false;
          dictationBaseText = '';
          goldRing.setState('failed');
        } else {
          if (event.state === 'idle' || event.state === 'ended') {
            isDictationSession = false;
            dictationBaseText = '';
          }
          if (!isWorking) {
            syncRingAndComposer();
          }
        }
        return;
      }
      if (event.state === 'connecting' || event.state === 'listening' || event.state === 'thinking' || event.state === 'speaking') {
        goldRing.setState('working');
      } else if (event.state === 'error') {
        goldRing.setState('failed');
      } else if (!isWorking) {
        syncRingAndComposer();
      }
    }
  };

  const voiceController = new VoiceController({
    ...opts.voiceDeps,
    chrome: opts.voiceDeps?.chrome ?? (chromeApi as VoiceControllerDeps['chrome']),
    onEvent: event => {
      opts.voiceDeps?.onEvent?.(event);
      handleVoiceControllerEvent(event);
    }
  });

  listenRow = mountListenRow(listenRowEl, {
    onPause: () => voiceController.pauseTtsPlayback(),
    onResume: () => voiceController.resumeTtsPlayback(),
    onSpeedChange: rate => voiceController.setTtsRate(rate),
    onStop: async () => {
      voiceController.stopTtsPlayback();
      await sendSidePanelMessage('ttsStop', undefined, chromeApi);
    }
  });

  voiceOverlay = mountVoiceOverlay(voiceOverlayEl, {
    onToggleMute: muted => voiceController.setMuted(muted),
    onSendTypedTurn: text => {
      voiceController.sendTypedTurn(text);
    },
    onStop: async () => {
      isDictationSession = false;
      dictationBaseText = '';
      if (voiceController.isDictationActive()) {
        voiceController.stopDictation();
      }
      await voiceController.stopLiveSession('user');
      syncRingAndComposer();
    },
    onOpenMicPermission: async () => {
      await sendSidePanelMessage('voiceOpenMicPermission', undefined, chromeApi);
    }
  });

  /**
   * Asks for voice audio consent if it is missing, before the microphone opens or anything connects.
   * True when the session may start. A no is not stored, so the next press asks again.
   */
  let askingVoiceConsent = false;
  const ensureVoiceConsent = async (): Promise<boolean> => {
    if (askingVoiceConsent) {
      return false;
    }
    askingVoiceConsent = true;
    try {
      // Settings may have withdrawn the consent since this panel loaded its config.
      const fresh = await sendSidePanelMessage<PublicConfigSnapshot>('getConfig', undefined, chromeApi);
      if (fresh.success && fresh.data) {
        config = fresh.data;
      }
      const missing = config ? missingVoiceConsent(config) : null;
      if (!missing) {
        return true;
      }
      // Asking again makes the notice of an earlier no out of date.
      const noticeId = 'voice-not-allowed';
      const oldNotice = turns.findIndex(turn => turn.id === noticeId);
      if (oldNotice >= 0) {
        turns.splice(oldNotice, 1);
        renderTranscript();
      }
      if ((await consentDialog.askVoice(missing)) === 'declined') {
        turns.push({ kind: 'error', id: noticeId, text: t('voice.notAllowed') });
        renderTranscript();
        syncRingAndComposer();
        return false;
      }
      const saved = await sendSidePanelMessage<{ consent: PublicConfigSnapshot['consent'] }>(
        'updateConsent',
        { voiceEndpoint: missing.endpoint, ...(missing.alsoPageContent ? { providerId: missing.providerId, status: 'allowed' } : {}) },
        chromeApi
      );
      if (!saved.success) {
        voiceOverlay.showError(saved.error || t('error.unknown'));
        return false;
      }
      return true;
    } finally {
      askingVoiceConsent = false;
    }
  };

  const handleMicClick = async (): Promise<void> => {
    if (voiceOverlay.isVisible() && voiceController.getState() !== 'idle' && voiceController.getState() !== 'ended') {
      voiceOverlay.hide();
      isDictationSession = false;
      dictationBaseText = '';
      if (voiceController.isDictationActive()) {
        voiceController.stopDictation();
      }
      await voiceController.stopLiveSession('user');
      syncRingAndComposer();
      return;
    }

    const hasGeminiKey = config?.providers.gemini?.hasApiKey === true;
    const hasVertexKey = config?.providers.vertexai?.hasApiKey === true;

    // Dictation fallback when no Gemini/Vertex key is configured (0 WS connections, ring stays idle).
    if (!hasGeminiKey && !hasVertexKey) {
      dictationBaseText = composer.getValue().trim();
      isDictationSession = true;
      // Visible "Dictating…" card with End, live interim text, and room for errors.
      voiceOverlay.show({ mode: 'dictation', noteKey: 'voice.dictationNoKey' });
      const dictRes = voiceController.startDictation({
        onEnd: () => {
          isDictationSession = false;
          dictationBaseText = '';
          // The overlay hides itself on idle unless it shows an error the user must read.
          syncRingAndComposer();
        }
      });
      if (!dictRes.ok) {
        isDictationSession = false;
        dictationBaseText = '';
        voiceOverlay.showError(dictRes.error || t('voice.closedError'));
      }
      return;
    }

    if (!(await ensureVoiceConsent())) {
      return;
    }

    const [tabId, voiceStatusRes] = await Promise.all([
      getTabId(),
      sendSidePanelMessage<{ usage?: { usedSeconds?: number; limitMinutes?: number } }>('voiceSessionStatus', undefined, chromeApi)
    ]);
    const todayUsedSeconds =
      voiceStatusRes.success && typeof voiceStatusRes.data?.usage?.usedSeconds === 'number' ? voiceStatusRes.data.usage.usedSeconds : 0;
    const dailyLimitMinutes =
      (voiceStatusRes.success && typeof voiceStatusRes.data?.usage?.limitMinutes === 'number'
        ? voiceStatusRes.data.usage.limitMinutes
        : undefined)
      ?? config?.voice.dailyLimitMinutes
      ?? 30;

    dictationBaseText = composer.getValue().trim();
    liveStartMicPermissionShown = false;
    voiceOverlay.show({
      dailyLimitMinutes,
      todayUsedSeconds,
      mode: 'live'
    });

    const startRes = await voiceController.startLiveSession({
      tabId,
      fallbackToDictation: true
    });

    if (!startRes.ok) {
      if (!liveStartMicPermissionShown) {
        voiceOverlay.showError(startRes.error || t('voice.closedError'));
      }
    }
  };

  // Composer + SuggestionRow
  const composer = createComposer(composerHostEl, {
    onSubmit: async prompt => {
      await submitTaskPrompt(prompt);
    },
    onStop: async () => {
      const stopId = activeTaskId;
      activeStartAttempt = 0;
      stoppedExplicitly = true;
      isWorking = false;
      activeTaskId = null;
      pendingRepairInfo = null;
      if (stopId) {
        stoppedTaskIds.add(stopId);
      }

      const runningTurn =
        (stopId ? turns.find(item => item.kind === 'task' && item.id === stopId) : undefined)
        ?? turns
          .slice()
          .reverse()
          .find(
            item =>
              item.kind === 'task'
              && item.task
              && (item.task.status === 'running' || item.task.status === 'queued' || item.task.status === 'waiting_user_action')
          );
      if (runningTurn?.task) {
        runningTurn.task = {
          ...runningTurn.task,
          status: 'cancelled',
          summary: { ...runningTurn.task.summary, status: 'stopped' }
        };
        latestCompletedTask = runningTurn.task;
      }

      // Stop only touches this run's card; with no active run (restored panel) it stops the run the card belongs to.
      const stopTarget = stopId ?? confirmationCard.getCurrentTaskId();
      if (stopTarget) {
        stoppedTaskIds.add(stopTarget);
      }
      const clearedCard = stopTarget ? dismissPendingCard(stopTarget) : false;
      composer.setWorking(false);
      syncRingAndComposer();
      setStatusText(t(clearedCard ? 'sidepanel.status.stoppedNothingDone' : 'sidepanel.status.stopped'));
      if (clearedCard) {
        composer.input.focus();
      }
      if (stopTarget) {
        await sendSidePanelMessage('stopTask', { taskId: stopTarget, reason: 'user_stop' }, chromeApi);
      }
    },
    onMicClick: async () => {
      await handleMicClick();
    },
    getLastQuestion: () => turns.findLast(item => item.kind === 'user')?.text
  });
  syncComposerGate();

  // Model seal: switch the agent model through the same config path Settings uses.
  const composerSeals = mountComposerSeals(composer.seals, {
    onPickModel: model => {
      void (async () => {
        // Roles set to "Same as the agent model" in Settings keep following the agent.
        const roles = config ? agentSwitchPatch(config.roles, model) : { agent: model };
        const res = await sendSidePanelMessage<PublicConfigSnapshot>('updateSyncConfig', { roles }, chromeApi);
        if (res.success && res.data) {
          config = res.data;
          renderNotices();
          syncRingAndComposer();
        }
      })();
    },
    onOpenModels: () => openEmbeddedSettings('models')
  });
  // Pick an element: the page-bridge outlines what is hovered; the click becomes a seal. Esc, the button or sending cancels.
  let pickToken = 0;
  const cancelPicking = async (): Promise<void> => {
    if (composer.pickButton.getAttribute('aria-pressed') !== 'true') return;
    pickToken += 1;
    composer.pickButton.setAttribute('aria-pressed', 'false');
    const tabId = await getTabId();
    await sendSidePanelMessage('pickElement', { ...(tabId !== undefined ? { tabId } : {}), cancel: true }, chromeApi);
  };
  composer.pickButton.addEventListener(
    'click',
    () => {
      if (composer.pickButton.getAttribute('aria-pressed') === 'true') {
        void cancelPicking();
        return;
      }
      const mine = ++pickToken;
      composer.pickButton.setAttribute('aria-pressed', 'true');
      void (async () => {
        const tabId = await getTabId();
        const res = await sendSidePanelMessage<{ picked: boolean; label?: string; description?: string; url?: string }>(
          'pickElement',
          tabId !== undefined ? { tabId } : {},
          chromeApi
        );
        if (mine !== pickToken) return;
        composer.pickButton.setAttribute('aria-pressed', 'false');
        if (res.success && res.data?.picked && res.data.label && res.data.description) {
          composerSeals.setElement({ label: res.data.label, description: res.data.description, url: res.data.url ?? '' });
        }
      })();
    },
    { signal: abortController.signal }
  );
  composer.pickButton.ownerDocument.addEventListener('keydown', event => event.key === 'Escape' && void cancelPicking(), {
    signal: abortController.signal
  });
  // Scope seal: the page's selection, read again when the user comes back to the composer.
  // The seal decides whether a send carries `scope: 'selection'`, so it must never show another page's selection:
  // a tab switch or reload clears it at once (resetSelection), and an answer that lands after either is dropped.
  let selectionEpoch = 0;
  const resetSelection = (): void => {
    selectionEpoch += 1;
    composerSeals.setSelectionWords(0);
  };
  const refreshSelection = async (): Promise<void> => {
    const epoch = selectionEpoch;
    const tabId = await getTabId();
    const res = await sendSidePanelMessage<{ words: number }>('getPageSelection', tabId !== undefined ? { tabId } : {}, chromeApi);
    if (epoch !== selectionEpoch || (await getTabId()) !== tabId) return;
    composerSeals.setSelectionWords(res.success ? (res.data?.words ?? 0) : 0);
  };
  composer.input.addEventListener('focus', () => void refreshSelection(), { signal: abortController.signal });

  const suggestionCallbacks = {
    onFillComposer: (text: string) => {
      composer.setValue(text, { focus: true });
    },
    onSubmitPrompt: (prompt: string, extra?: { repairScriptId?: string }) => {
      void submitTaskPrompt(prompt, extra);
    }
  };
  const suggestionRow = mountSuggestionRow(suggestionRowEl, suggestionCallbacks);
  const commandMenu = mountCommandMenu(composer.input, {
    getItems: () => computeCommands(pageContext, allScripts),
    describe: chip => chip.prompt,
    onRun: chip => {
      composer.setValue('');
      runSuggestion(chip, suggestionCallbacks);
    }
  });
  // `@` lists the other tabs of this window; a pick becomes a seal and the `@query` text goes away.
  const AT_QUERY = /(^|\s)@([^\s@]*)$/;
  const tabMenu = mountCommandMenu(composer.input, {
    name: 'tab',
    label: () => t('sidepanel.tabMenu.label'),
    match: value => AT_QUERY.exec(value)?.[2] ?? null,
    getItems: async () => {
      const bound = await getTabId();
      const open = (await chromeApi?.tabs?.query?.({ currentWindow: true })) ?? [];
      return open.flatMap(tab => {
        if (tab.id === undefined || tab.id === bound || tab.url?.startsWith(location.origin)) return [];
        const host = URL.canParse(tab.url ?? '') ? new URL(tab.url ?? '').hostname : '';
        const title = tab.title || host;
        return [{ id: tab.id, title, label: host ? `${title} — ${host}` : title }];
      });
    },
    onRun: tab => {
      composerSeals.addTab(tab);
      composer.setValue(composer.getValue().replace(AT_QUERY, '$1'), { focus: true });
    }
  });
  const pageCard = mountPageCard(pageCardEl, suggestionCallbacks);

  // ThisPagePopover
  const thisPagePopover = mountThisPagePopover(thisPagePopoverEl, {
    requestHostPermissionFn: opts.requestHostPermissionFn ?? (url => requestHostPermission(url, chromeApi?.permissions)),
    onToggleFollow: async () => {
      const tabId = await getTabId();
      await sendSidePanelMessage(
        'toggleWatch',
        {
          ...(tabId !== undefined ? { tabId } : {}),
          ...(pageContext?.url ? { url: pageContext.url } : {}),
          ...(pageContext?.title ? { title: pageContext.title } : {}),
          ...(pageContext?.siteId ? { siteId: pageContext.siteId } : {}),
          ...(pageContext?.siteUrl ? { siteUrl: pageContext.siteUrl } : {}),
          ...(pageContext?.topicId !== undefined ? { topicId: pageContext.topicId } : {})
        },
        chromeApi
      );
      await refreshPageData();
    },
    onCheckWatchNow: async () => {
      await sendSidePanelMessage('checkWatchedNow', {}, chromeApi);
      await refreshPageData();
    },
    onToggleScript: async (scriptId, enabled) => {
      await sendSidePanelMessage('toggleScript', { scriptId, enabled }, chromeApi);
      await refreshPageData();
    },
    onInvokeMenuCommand: async (scriptId, commandId) => {
      const tabId = await getTabId();
      if (tabId === undefined) {
        return;
      }
      await sendSidePanelMessage('invokeMenuCommand', { tabId, scriptId, commandId }, chromeApi);
      await refreshPageData();
    },
    onFixScript: async scriptId => {
      await submitTaskPrompt(t('sidepanel.suggestion.fixBrokenScript'), { repairScriptId: scriptId });
    },
    onDeleteScript: async script => {
      const res = await sendSidePanelMessage<{ deleted: boolean; undoToken?: string }>('deleteScript', { scriptId: script.id }, chromeApi);
      await refreshPageData();
      if (res.success && res.data?.deleted && res.data.undoToken) {
        const undoToken = res.data.undoToken;
        undoToast.offer({
          message: t('sidepanel.toast.scriptDeleted', { name: script.name }),
          onUndo: async () => {
            await sendSidePanelMessage('undoDeleteScript', { undoToken }, chromeApi);
            await refreshPageData();
          }
        });
      }
    },
    onHostPermissionResult: async granted => {
      if (granted) {
        hasHostAccess = true;
        renderNotices();
        await refreshPageData();
      }
    },
    onOpenSiteInspector: async () => {
      await openSiteInspector();
    },
    onOpenExtensionDetails: openExtensionDetails,
    onSetSiteRule: async rule => {
      const site = siteRuleKey(pageContext?.url ?? '');
      if (!site || !config) {
        return;
      }
      const { [site]: _previous, ...others } = config.safety.siteRules ?? {};
      const siteRules = rule ? { ...others, [site]: rule } : others;
      const res = await sendSidePanelMessage<PublicConfigSnapshot>('updateSyncConfig', { safety: { siteRules } }, chromeApi);
      if (res.success && res.data) {
        config = res.data;
      }
      renderThisPagePopoverData();
    }
  });

  // Embedded Settings iframe drawer
  let settingsIframe: HTMLIFrameElement | null = null;
  let settingsBackLabelEl: HTMLSpanElement | null = null;
  let settingsTitleEl: HTMLHeadingElement | null = null;
  let settingsCloseBtnEl: HTMLButtonElement | null = null;

  const updateEmbeddedSettingsLabels = (): void => {
    if (settingsDrawerEl.hidden) {
      return;
    }
    if (settingsBackLabelEl) {
      settingsBackLabelEl.textContent = t('common.back');
    }
    if (settingsTitleEl) {
      settingsTitleEl.textContent = t('settings.heading');
    }
    if (settingsCloseBtnEl) {
      settingsCloseBtnEl.setAttribute('aria-label', t('common.close'));
    }
    if (settingsIframe) {
      settingsIframe.title = t('settings.title');
    }
  };

  const closeEmbeddedSettings = (): void => {
    changeView(doc, closeEmbeddedSettingsNow, () => appEl);
  };

  const closeEmbeddedSettingsNow = (): void => {
    if (settingsDrawerEl.hidden) {
      return;
    }
    if (settingsIframe) {
      settingsIframe.removeAttribute('src');
      settingsIframe = null;
    }
    settingsBackLabelEl = null;
    settingsTitleEl = null;
    settingsCloseBtnEl = null;
    settingsDrawerEl.hidden = true;
    settingsDrawerEl.replaceChildren();
    settingsBtn?.focus();
    void refreshState();
  };

  const openEmbeddedSettings = (section?: string): void => {
    changeView(
      doc,
      () => openEmbeddedSettingsNow(section),
      () => settingsDrawerEl
    );
  };

  const openEmbeddedSettingsNow = (section?: string): void => {
    const frag = doc.createDocumentFragment();

    const header = doc.createElement('div');
    header.className = 'wk-drawer-header';

    const backBtn = doc.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    backBtn.appendChild(createIcon('back', doc, 16));
    const backLabel = doc.createElement('span');
    backLabel.textContent = t('common.back');
    settingsBackLabelEl = backLabel;
    backBtn.appendChild(backLabel);
    backBtn.addEventListener('click', () => closeEmbeddedSettings());

    const title = doc.createElement('h2');
    title.className = 'wk-type-headline';
    title.textContent = t('settings.heading');
    settingsTitleEl = title;

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wk-btn wk-btn-quiet wk-btn-icon';
    closeBtn.setAttribute('aria-label', t('common.close'));
    closeBtn.appendChild(createIcon('close', doc, 16));
    closeBtn.addEventListener('click', () => closeEmbeddedSettings());
    settingsCloseBtnEl = closeBtn;

    header.appendChild(backBtn);
    header.appendChild(title);
    header.appendChild(closeBtn);
    frag.appendChild(header);

    const iframe = doc.createElement('iframe');
    iframe.className = 'wk-settings-iframe';
    iframe.title = t('settings.title');
    const qs = new URLSearchParams({ embedded: '1' });
    const currentTheme = doc.documentElement.dataset.theme;
    if (currentTheme === 'light' || currentTheme === 'dark') {
      qs.set('theme', currentTheme);
    }
    if (section) {
      qs.set('section', section);
    }
    const baseSettingsPath = chromeApi?.runtime?.getURL?.('src/settings/settings.html') ?? '../settings/settings.html';
    iframe.src = `${baseSettingsPath}?${qs.toString()}`;
    settingsIframe = iframe;

    frag.appendChild(iframe);
    settingsDrawerEl.replaceChildren(frag);
    settingsDrawerEl.hidden = false;
  };

  // Overflow ⋯ menu (New conversation, Model switcher, and Dev Mode Wire / Export Task buttons)
  let overflowOpen = false;
  const supportsPopover = typeof (overflowMenuEl as HTMLElement & { showPopover?: () => void }).showPopover === 'function';
  if (!supportsPopover) {
    overflowMenuEl.hidden = true;
    overflowMenuEl.removeAttribute('data-fallback-open');
  }

  const closeOverflowMenu = (): void => {
    if (supportsPopover) {
      try {
        overflowMenuEl.removeAttribute('data-fallback-open');
        (overflowMenuEl as HTMLElement & { hidePopover: () => void }).hidePopover();
        overflowOpen = false;
        return;
      } catch {
        // Fallback below.
      }
    }
    overflowMenuEl.hidden = true;
    overflowMenuEl.removeAttribute('data-fallback-open');
    overflowOpen = false;
  };

  // Header button, Alt+N and the … menu all start a conversation here; the old one stays in History.
  const startNewConversation = (): void => {
    activeConversationId = undefined;
    activeTaskId = null;
    latestCompletedTask = null;
    activeStartAttempt = 0;
    stoppedExplicitly = false;
    isWorking = false;
    turns.length = 0;
    renderTranscript();
    syncRingAndComposer();
    composer.input.focus();
  };

  const renderOverflowMenu = (): void => {
    const frag = doc.createDocumentFragment();

    const newConvoBtn = doc.createElement('button');
    newConvoBtn.type = 'button';
    newConvoBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    newConvoBtn.textContent = t('sidepanel.newConversation');
    newConvoBtn.addEventListener('click', () => {
      closeOverflowMenu();
      startNewConversation();
    });
    frag.appendChild(newConvoBtn);

    // Developer Mode ONLY buttons (MUST NOT exist in DOM when developerMode === false!)
    if (isDevMode()) {
      const wireBtn = doc.createElement('button');
      wireBtn.type = 'button';
      wireBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
      wireBtn.textContent = t('sidepanel.tool.rawWire');
      wireBtn.addEventListener('click', () => {
        closeOverflowMenu();
        const currentTask = getLatestTask();
        wireModal.open(currentTask?.wireExchanges ?? []);
      });
      frag.appendChild(wireBtn);

      const exportBtn = doc.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'wk-btn wk-btn-secondary wk-btn-compact';
      exportBtn.textContent = t('sidepanel.exportTask');
      exportBtn.addEventListener('click', () => {
        closeOverflowMenu();
        const currentTask = getLatestTask();
        if (currentTask) {
          taskExportDialog.open(currentTask.id);
        }
      });
      frag.appendChild(exportBtn);
    }

    overflowMenuEl.replaceChildren(frag);
  };

  const toggleOverflowMenu = (): void => {
    renderOverflowMenu();
    if (supportsPopover) {
      try {
        overflowMenuEl.removeAttribute('data-fallback-open');
        if (overflowOpen) {
          (overflowMenuEl as HTMLElement & { hidePopover: () => void }).hidePopover();
          overflowOpen = false;
        } else {
          (overflowMenuEl as HTMLElement & { showPopover: () => void }).showPopover();
          overflowOpen = true;
        }
        return;
      } catch {
        // Fallback below.
      }
    }
    overflowOpen = !overflowOpen;
    overflowMenuEl.hidden = !overflowOpen;
    if (overflowOpen) {
      overflowMenuEl.setAttribute('data-fallback-open', 'true');
    } else {
      overflowMenuEl.removeAttribute('data-fallback-open');
    }
  };

  const onOverflowToggle = (event: Event): void => {
    overflowOpen = (event as ToggleEvent).newState === 'open';
  };
  overflowMenuEl.addEventListener('toggle', onOverflowToggle);

  // Header button listeners
  // Native popover="auto" light-dismisses on pointerdown before click fires on the trigger button.
  // Record open state on pointerdown so clicking This page while open cleanly closes it instead of re-opening.
  let suppressNextThisPageOpen = false;
  const onThisPagePointerDown = (): void => {
    suppressNextThisPageOpen = thisPagePopover.isOpen();
  };
  const onThisPagePointerCancelOrBlur = (): void => {
    suppressNextThisPageOpen = false;
  };
  const onThisPageClick = (): void => {
    if (suppressNextThisPageOpen) {
      suppressNextThisPageOpen = false;
      if (thisPagePopover.isOpen()) {
        thisPagePopover.close();
      }
      return;
    }
    void (async () => {
      await refreshPageData();
      thisPagePopover.toggle(thisPageBtn);
    })();
  };

  const onHistoryClick = (): void => {
    const fade = changeView(
      doc,
      () => {
        detachConversationList();
        historyView.open(null, 'saved');
      },
      () => historyDrawerEl
    );
    // The chat leaves the DOM as History opens; hide what moves up behind the fading drawer until it is opaque.
    if (fade && appEl) {
      appEl.dataset.viewEnter = 'history';
      const reveal = (): void => {
        delete appEl.dataset.viewEnter;
      };
      fade.onfinish = reveal;
      fade.oncancel = reveal;
    }
    void (async () => {
      const [ansRes, convoRes, watchRes] = await Promise.all([
        sendSidePanelMessage<{ answers: SavedAnswerRecord[] }>('listSavedAnswers', { limit: 100 }, chromeApi),
        sendSidePanelMessage<{ conversations: ConversationRecord[] }>('listConversations', { limit: 50 }, chromeApi),
        sendSidePanelMessage<{ watched: WatchedTopic[] }>('listWatched', undefined, chromeApi),
        (async () => {
          const res = await sendSidePanelMessage<{ days: number }>('getHistoryRetention', undefined, chromeApi);
          historyRetentionDays = res.success && typeof res.data?.days === 'number' ? res.data.days : 0;
        })()
      ]);
      savedAnswersCache = ansRes.success && Array.isArray(ansRes.data?.answers) ? ansRes.data.answers : [];
      conversationsCache = convoRes.success && Array.isArray(convoRes.data?.conversations) ? convoRes.data.conversations : [];
      watchedCache = watchRes.success && Array.isArray(watchRes.data?.watched) ? watchRes.data.watched : [];
      historyView.updateData({
        savedAnswers: savedAnswersCache,
        conversations: conversationsCache,
        watched: watchedCache
      });
    })();
  };

  const onSettingsClick = (): void => {
    openEmbeddedSettings();
  };

  const onOverflowClick = (): void => {
    toggleOverflowMenu();
  };

  thisPageBtn?.addEventListener('pointerdown', onThisPagePointerDown);
  thisPageBtn?.addEventListener('pointercancel', onThisPagePointerCancelOrBlur);
  thisPageBtn?.addEventListener('blur', onThisPagePointerCancelOrBlur);
  thisPageBtn?.addEventListener('click', onThisPageClick);
  const isMac = /mac|iphone|ipad/i.test(doc.defaultView?.navigator?.platform ?? '');
  newConversationBtn?.setAttribute('title', t('sidepanel.newConversationHover', { shortcut: isMac ? '⌥N' : 'Alt+N' }));
  const onNewConversationKey = (event: KeyboardEvent): void => {
    // Alt+N by physical key: Option+N is a dead key on macOS. Not in IME, not with other modifiers, not in History.
    const { altKey, ctrlKey, metaKey, shiftKey, isComposing, repeat, code } = event;
    if (code !== 'KeyN' || !altKey || ctrlKey || metaKey || shiftKey || isComposing || repeat || !conversationListEl.isConnected) {
      return;
    }
    event.preventDefault();
    startNewConversation();
  };
  doc.addEventListener('keydown', onNewConversationKey);
  newConversationBtn?.addEventListener('click', startNewConversation);
  historyBtn?.addEventListener('click', onHistoryClick);
  settingsBtn?.addEventListener('click', onSettingsClick);
  overflowBtn?.addEventListener('click', onOverflowClick);

  const onWindowMessage = (event: MessageEvent): void => {
    if (isPlainRecord(event.data) && event.data.type === 'wukong:closeEmbeddedSettings') {
      closeEmbeddedSettings();
    }
  };
  doc.defaultView?.addEventListener?.('message', onWindowMessage);

  // Header: names the page (site tile, site name, host) instead of the app.
  const siteTileEl = doc.getElementById('site-tile');
  const siteNameEl = doc.getElementById('site-name');
  const siteHostEl = doc.getElementById('site-host');
  const renderPageHeader = (): void => {
    const host = pageContext?.host ?? '';
    const name = pageContext?.siteName || host || t('sidepanel.thisPage');
    if (siteNameEl) siteNameEl.textContent = name;
    if (siteHostEl) siteHostEl.textContent = host === name ? '' : host;
    if (siteTileEl) {
      // shortcut: letter tiles only, no favicon (would need the favicon permission); upgrade if the favicon permission is ever added.
      siteTileEl.textContent = (pageContext?.siteName || host.replace(/^www\./, '') || name).charAt(0).toUpperCase();
      const tint = pageContext?.siteUrl ? forumTintIndex(pageContext.siteUrl) : undefined;
      if (tint === undefined) delete siteTileEl.dataset.tint;
      else siteTileEl.dataset.tint = String(tint);
    }
  };

  // Data refresh helpers
  const renderThisPagePopoverData = (): void => {
    thisPagePopover.render({
      pageContext,
      scripts: allScripts,
      menuCommands,
      developerMode: isDevMode(),
      userScriptsAvailable,
      hasHostAccess,
      siteRule: config?.safety.siteRules?.[siteRuleKey(pageContext?.url ?? '')]
    });
  };

  // Following the active tab stays cheap: each message wakes the service worker. Tab-driven refreshes are debounced,
  // reuse the script list until a userScriptsUpdated broadcast or an explicit refresh, skip menu commands when no
  // script exists, and leave the page selection to composer focus.
  // Stale until the first listScripts answer, so the first refresh (tab-driven or not) always fetches the list.
  let scriptsStale = true;
  const refreshPageData = async (options: { tabDriven?: boolean } = {}): Promise<void> => {
    const tabId = await getTabId();
    const reuseScripts = options.tabDriven === true && !scriptsStale;
    const skipMenu = reuseScripts && allScripts.length === 0;
    const [ctxRes, scriptsRes, menuRes, usRes] = await Promise.all([
      sendSidePanelMessage<PageContext & { adapter?: string | null }>('getPageContext', tabId !== undefined ? { tabId } : {}, chromeApi),
      reuseScripts ? null : sendSidePanelMessage<{ scripts: UserScriptRecord[] }>('listScripts', {}, chromeApi),
      skipMenu
        ? null
        : sendSidePanelMessage<{ commands: ScriptMenuCommand[] }>('listMenuCommands', tabId !== undefined ? { tabId } : {}, chromeApi),
      sendSidePanelMessage<{ available: boolean }>('checkUserScripts', undefined, chromeApi)
    ]);

    const previousPage = pageContext ? `${pageContext.tabId}|${pageContext.url}` : '';
    if (ctxRes.success && ctxRes.data) {
      pageContext = ctxRes.data;
    }
    if (scriptsRes?.success && Array.isArray(scriptsRes.data?.scripts)) {
      allScripts = scriptsRes.data.scripts;
      scriptsStale = false;
    }
    if (skipMenu) {
      menuCommands = [];
    } else if (menuRes?.success && Array.isArray(menuRes.data?.commands)) {
      menuCommands = menuRes.data.commands;
    }
    if (usRes.success && typeof usRes.data?.available === 'boolean') {
      userScriptsAvailable = usRes.data.available;
    }

    const pageUrl = pageContext?.url ?? '';
    if (pageUrl && !isRestrictedBrowserUrl(pageUrl)) {
      const checkPerm = opts.hasHostPermissionFn ?? (url => hasHostPermission(url, chromeApi?.permissions));
      hasHostAccess = await checkPerm(pageUrl);
    } else {
      hasHostAccess = true;
    }

    // A new page has its own selection: read it now if the user is in the composer (or on an explicit refresh),
    // otherwise when the composer next gets focus.
    if ((pageContext ? `${pageContext.tabId}|${pageContext.url}` : '') !== previousPage) {
      if (!options.tabDriven || doc.activeElement === composer.input) void refreshSelection();
      else resetSelection();
    }
    suggestionRow.update(pageContext, allScripts);
    pageCard.update(pageContext, allScripts);
    renderPageHeader();
    renderThisPagePopoverData();
    renderNotices();
  };

  let tabRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleTabRefresh = (): void => {
    clearTimeout(tabRefreshTimer);
    tabRefreshTimer = setTimeout(() => void refreshPageData({ tabDriven: true }), TAB_REFRESH_DEBOUNCE_MS);
  };
  abortController.signal.addEventListener('abort', () => clearTimeout(tabRefreshTimer));

  // Follow the panel's tab: switching tabs (unbound panel) or a finished navigation / title change on it.
  const onTabActivated = (): void => {
    if (explicitTabId === undefined) {
      resetSelection();
      scheduleTabRefresh();
    }
  };
  const onTabUpdated = (tabId: number, info: { status?: string; title?: string }): void => {
    if (info.title !== undefined) {
      void refreshRunTabSeals();
    }
    if (!pageContext || tabId !== pageContext.tabId) return;
    if (info.status === 'complete') {
      resetSelection();
      scheduleTabRefresh();
    } else if (info.title !== undefined) {
      // A title-only change: no scripts, menu commands or access check to reload.
      pageContext = { ...pageContext, title: info.title };
      pageCard.update(pageContext, allScripts);
      renderPageHeader();
    }
  };
  try {
    chromeApi?.tabs?.onActivated?.addListener(onTabActivated);
    chromeApi?.tabs?.onUpdated?.addListener(onTabUpdated);
  } catch {
    // Ignore invalidated context errors.
  }

  const hydrateResumableState = async (): Promise<void> => {
    const tabId = await getTabId();
    const [tasksRes, pendingConfRes, pendingScriptRes] = await Promise.all([
      sendSidePanelMessage<{ tasks: StoredTaskRecord[] }>('listTasks', { limit: 20 }, chromeApi),
      sendSidePanelMessage<{ confirmations: PendingConfirmationState[] }>('listPendingConfirmations', undefined, chromeApi),
      sendSidePanelMessage<{ approvals: ScriptApprovalRequest[] }>('listPendingScriptApprovals', undefined, chromeApi)
    ]);

    if (tasksRes.success && Array.isArray(tasksRes.data?.tasks) && tasksRes.data.tasks.length > 0 && turns.length === 0) {
      const matchingTask =
        (tabId !== undefined ? tasksRes.data.tasks.find(tk => tk.tabId === tabId) : undefined)
        ?? (pageContext?.url ? tasksRes.data.tasks.find(tk => tk.summary.pageUrl === pageContext?.url) : undefined);

      if (matchingTask) {
        activeConversationId = matchingTask.conversationId;
        if (activeConversationId) {
          noteOpenConversation(activeConversationId);
        }
        turns.push({ kind: 'user', id: `hydrated-u-${matchingTask.id}`, text: showEntryQuotes(matchingTask.summary.prompt) });
        turns.push({ kind: 'task', id: matchingTask.id, task: matchingTask });
        markTurnsRestored();
        const running =
          matchingTask.status === 'running' || matchingTask.status === 'queued' || matchingTask.status === 'waiting_user_action';
        isWorking = running;
        activeTaskId = running ? matchingTask.id : null;
        if (!running) {
          latestCompletedTask = matchingTask;
        }
        renderTranscript();
        renderOverflowMenu();
      }
    }

    if (pendingConfRes.success && Array.isArray(pendingConfRes.data?.confirmations)) {
      const pending = pendingConfRes.data.confirmations[0];
      const pendingTask = tasksRes.success ? tasksRes.data?.tasks?.find(tk => tk.id === pending?.taskId) : undefined;
      const runEnded = pendingTask !== undefined && !['running', 'queued', 'waiting_user_action'].includes(pendingTask.status);
      if (pending && !runEnded) {
        hasPendingGate = true;
        if (pending.entryType === 'consent' && pending.providerId) {
          consentDialog.show({
            requestId: pending.requestId,
            providerId: pending.providerId,
            baseUrl: pending.baseUrl,
            role: pending.role,
            reason: pending.reason
          });
        } else {
          confirmationCard.show(
            {
              requestId: pending.requestId,
              taskId: pending.taskId,
              kind: pending.kind ?? 'write',
              toolName: pending.toolName,
              title: pending.title,
              detail: pending.detail,
              pageUrl: pending.pageUrl,
              targetUrl: pending.targetUrl,
              argumentsPreview: pending.argumentsPreview,
              action: pending.action,
              createdAt: pending.createdAt
            },
            { restored: true }
          );
        }
      }
    }

    if (pendingScriptRes.success && Array.isArray(pendingScriptRes.data?.approvals)) {
      const pendingApproval = pendingScriptRes.data.approvals[0];
      if (pendingApproval) {
        hasPendingGate = true;
        scriptReviewSheet.showApproval(pendingApproval);
      }
    }
  };

  const refreshState = async (): Promise<void> => {
    const prevDevMode = isDevMode();
    const cfgRes = await sendSidePanelMessage<PublicConfigSnapshot>('getConfig', undefined, chromeApi);
    if (cfgRes.success && cfgRes.data) {
      config = cfgRes.data;
    }
    configResolved = true;
    // Gate the composer now: refreshPageData waits on the target tab and can take a while.
    syncComposerGate();
    await refreshPageData();
    if (isDevMode() !== prevDevMode) {
      renderTranscript();
    }
    renderOverflowMenu();
    renderNotices();
    syncRingAndComposer();
  };

  // Live broadcast listener from background service worker
  const onBroadcastMessage = (message: unknown): boolean | undefined => {
    if (!isPlainRecord(message) || typeof message.action !== 'string') {
      return undefined;
    }

    switch (message.action) {
      case 'taskStream': {
        const taskId = typeof message.taskId === 'string' ? message.taskId : '';
        const delta = typeof message.delta === 'string' ? message.delta : '';
        if (!taskId || !delta || stoppedTaskIds.has(taskId) || (stoppedExplicitly && !isWorking && activeTaskId !== taskId)) {
          return undefined;
        }
        if (activeTaskId === taskId) {
          stoppedExplicitly = false;
        }
        let turn = turns.find(item => item.kind === 'task' && item.id === taskId);
        if (!turn) {
          turn = {
            kind: 'task',
            id: taskId,
            streamingText: '',
            ...(pendingRepairInfo ? { repairRollback: pendingRepairInfo } : {})
          };
          turns.push(turn);
        } else if (pendingRepairInfo && !turn.repairRollback) {
          turn.repairRollback = pendingRepairInfo;
        }
        turn.streamingText = `${turn.streamingText ?? ''}${delta}`;
        const streamEl = streamingBodyByTaskId.get(taskId);
        if (streamEl) {
          markdownScheduler.schedule(streamEl, turn.streamingText);
        } else {
          renderTranscript();
        }
        return undefined;
      }

      case 'taskUpdated': {
        const summary = isPlainRecord(message.task) ? (message.task as unknown as AgentRunSummary) : null;
        if (!summary?.taskId) {
          return undefined;
        }
        const taskId = summary.taskId;
        if (stoppedTaskIds.has(taskId)) {
          return undefined;
        }
        if (['completed', 'failed', 'cancelled', 'stopped'].includes(summary.status)) {
          dismissPendingCard(taskId);
        }
        void (async () => {
          const fullRes = await sendSidePanelMessage<{ task: StoredTaskRecord | null }>('getTask', { taskId }, chromeApi);
          if (stoppedTaskIds.has(taskId)) {
            return;
          }
          const fullTask = fullRes.success && fullRes.data?.task ? fullRes.data.task : null;
          if (!fullTask) {
            return;
          }
          if (stoppedExplicitly && !isWorking && activeTaskId !== taskId) {
            return;
          }
          if (activeTaskId === taskId) {
            stoppedExplicitly = false;
          }
          let turn = turns.find(item => item.kind === 'task' && item.id === taskId);
          if (!turn) {
            turn = {
              kind: 'task',
              id: taskId,
              task: fullTask,
              ...(pendingRepairInfo ? { repairRollback: pendingRepairInfo } : {})
            };
            turns.push(turn);
          } else {
            turn.task = fullTask;
            if (pendingRepairInfo && !turn.repairRollback) {
              turn.repairRollback = pendingRepairInfo;
            }
          }

          const terminal = fullTask.status === 'completed' || fullTask.status === 'failed' || fullTask.status === 'cancelled';
          if (terminal) {
            const isCurrentRun = activeTaskId === null ? activeStartAttempt === 0 : activeTaskId === taskId;
            if (isCurrentRun) {
              isWorking = false;
              activeStartAttempt = 0;
              activeTaskId = null;
              pendingRepairInfo = null;
            }
            latestCompletedTask = fullTask;
            await refreshPageData();
          }
          renderTranscript();
          renderOverflowMenu();
          syncRingAndComposer();
        })();
        return undefined;
      }

      case 'confirmationRequested': {
        if (isPlainRecord(message.request)) {
          hasPendingGate = true;
          confirmationCard.show(message.request as unknown as ConfirmationRequest);
          syncRingAndComposer();
        }
        return undefined;
      }

      case 'consentRequested': {
        if (isPlainRecord(message.request)) {
          hasPendingGate = true;
          consentDialog.show(message.request as unknown as ConsentRequest);
          syncRingAndComposer();
        }
        return undefined;
      }

      case 'scriptApprovalRequested': {
        if (isPlainRecord(message.request)) {
          hasPendingGate = true;
          scriptReviewSheet.showApproval(message.request as unknown as ScriptApprovalRequest);
          syncRingAndComposer();
        }
        return undefined;
      }

      case 'scriptImportRequested': {
        const url = typeof message.url === 'string' ? message.url : '';
        if (isPlainRecord(message.preview)) {
          hasPendingGate = true;
          scriptReviewSheet.showImportPreview(message.preview as unknown as ScriptImportPreview);
          syncRingAndComposer();
        } else if (url) {
          void (async () => {
            const previewRes = await sendSidePanelMessage<{ preview: ScriptImportPreview }>('previewScriptImport', { url }, chromeApi);
            if (previewRes.success && previewRes.data?.preview) {
              hasPendingGate = true;
              scriptReviewSheet.showImportPreview(previewRes.data.preview);
              syncRingAndComposer();
            }
          })();
        }
        return undefined;
      }

      case 'userScriptsUpdated': {
        scriptsStale = true;
        void (async () => {
          await refreshPageData();
          if (
            turns.some(
              turn =>
                turn.kind === 'task' && turn.task?.steps.some(step => step.toolName === 'script_save' || step.toolName === 'script_update')
            )
          ) {
            renderTranscript();
          }
        })();
        return undefined;
      }

      case 'watchUpdated': {
        void refreshPageData();
        return undefined;
      }

      default:
        return undefined;
    }
  };

  try {
    chromeApi?.runtime?.onMessage?.addListener(onBroadcastMessage);
  } catch {
    // Ignore invalidated context errors.
  }

  // Desktop entry points: take this tab's context-menu or shortcut request once (shared/entry-requests.ts).
  // A prompt goes through submitTaskPrompt like typed text, so every permission rule still applies.
  let takingEntryRequest = false;
  const consumeEntryRequest = async (): Promise<void> => {
    const session = (globalThis as unknown as { chrome?: { storage?: { session?: EntryRequestStorageLike } } }).chrome?.storage?.session;
    const tabId = await getTabId();
    if (!session || tabId === undefined || takingEntryRequest) {
      return;
    }
    takingEntryRequest = true;
    try {
      for (let req = await takeEntryRequest(session, tabId, Date.now()); req; req = await takeEntryRequest(session, tabId, Date.now())) {
        const entry = buildEntryText(req);
        if (entry?.selection) {
          entrySelections.push(entry.selection);
          entrySourceUrls.push(...(req.sourceUrls ?? []));
        }
        if (entry?.send && !isWorking) {
          void submitTaskPrompt(entry.text);
        } else if (entry) {
          composer.setValue(entry.send ? entry.text : `${entry.text}${composer.getValue()}`, { focus: true });
        }
      }
    } finally {
      takingEntryRequest = false;
    }
  };

  // React to live config changes in chrome.storage (e.g., Developer Mode or provider updates in Settings)
  const onStorageChanged = (changes: Record<string, unknown>, areaName: string): void => {
    if (areaName === 'session') {
      void (async () => {
        await ready;
        await consumeEntryRequest();
      })();
      return;
    }
    if (areaName !== 'sync' && areaName !== 'local') {
      return;
    }
    if (
      Object.hasOwn(changes, 'wk_sync_general')
      || Object.hasOwn(changes, 'wk_sync_roles')
      || Object.hasOwn(changes, 'wk_sync_safety')
      || Object.hasOwn(changes, 'wk_sync_voice')
      || Object.hasOwn(changes, 'wk_local_secrets')
      || Object.hasOwn(changes, 'wk_local_flags')
    ) {
      void (async () => {
        await refreshState();
        renderTranscript();
      })();
    }
  };

  let storageOnChanged:
    | {
        addListener: (cb: (changes: Record<string, unknown>, areaName: string) => void) => void;
        removeListener: (cb: (changes: Record<string, unknown>, areaName: string) => void) => void;
      }
    | undefined;
  try {
    storageOnChanged = (
      globalThis as unknown as {
        chrome?: {
          storage?: {
            onChanged?: {
              addListener: (cb: (changes: Record<string, unknown>, areaName: string) => void) => void;
              removeListener: (cb: (changes: Record<string, unknown>, areaName: string) => void) => void;
            };
          };
        };
      }
    ).chrome?.storage?.onChanged;
    storageOnChanged?.addListener(onStorageChanged);
  } catch {
    // Ignore restricted or invalidated MV3 environments.
  }

  // Hydrate theme & locale + initial state asynchronously
  let disposeThemeHydration: (() => void) | null = null;
  const ready = (async (): Promise<void> => {
    disposeThemeHydration = await hydrateSurfaceThemeAndLocale({
      doc,
      search,
      signal: abortController.signal,
      onLocaleChange: () => {
        composer.updateLabels();
        syncMicState();
        composerSeals.render();
        commandMenu.updateLabels();
        tabMenu.updateLabels();
        voiceOverlay.updateLabels();
        listenRow.updateLabels();
        undoToast.updateLabels();
        confirmationCard.updateLabels();
        historyView.updateLabels();
        setupCard.updateLabels();
        siteInspectorView.updateLabels();
        updateEmbeddedSettingsLabels();
        for (const modalEl of [consentDialogEl, scriptReviewEl, reportDialogEl, wireModalEl, toolTrialEl, taskExportEl]) {
          if (!modalEl.open && !modalEl.hasAttribute('open') && modalEl.childNodes.length > 0) {
            modalEl.replaceChildren();
          }
        }
        suggestionRow.update(pageContext, allScripts);
        pageCard.update(pageContext, allScripts);
        renderPageHeader();
        renderThisPagePopoverData();
        renderNotices();
        renderOverflowMenu();
        if (turns.length > 0) {
          turnNodes.clear();
          renderTranscript();
        }
        syncRingAndComposer();
      }
    });
    if (abortController.signal.aborted) {
      return;
    }
    await refreshState();
    await hydrateResumableState();
    syncRingAndComposer();
    await consumeEntryRequest();
  })();

  const dispose = (): void => {
    abortController.abort();
    disposeThemeHydration?.();
    disposeSummarizerBridge();
    markdownScheduler.dispose();
    goldRing.dispose();
    composer.dispose();
    listenRow.dispose();
    undoToast.dispose();
    thisPagePopover.dispose();
    historyView.dispose();
    consentDialog.dispose();
    scriptReviewSheet.dispose();
    reportDialog.dispose();
    toolTrialDialog.dispose();
    wireModal.dispose();
    taskExportDialog.dispose();
    voiceOverlay.dispose();
    siteInspectorView.dispose();
    void voiceController.dispose();

    restoreConversationList();
    thisPageBtn?.removeEventListener('pointerdown', onThisPagePointerDown);
    thisPageBtn?.removeEventListener('pointercancel', onThisPagePointerCancelOrBlur);
    thisPageBtn?.removeEventListener('blur', onThisPagePointerCancelOrBlur);
    thisPageBtn?.removeEventListener('click', onThisPageClick);
    doc.removeEventListener('keydown', onNewConversationKey);
    newConversationBtn?.removeEventListener('click', startNewConversation);
    historyBtn?.removeEventListener('click', onHistoryClick);
    settingsBtn?.removeEventListener('click', onSettingsClick);
    overflowBtn?.removeEventListener('click', onOverflowClick);
    overflowMenuEl.removeEventListener('toggle', onOverflowToggle);
    doc.defaultView?.removeEventListener?.('message', onWindowMessage);

    try {
      chromeApi?.runtime?.onMessage?.removeListener(onBroadcastMessage);
      chromeApi?.tabs?.onActivated?.removeListener(onTabActivated);
      chromeApi?.tabs?.onUpdated?.removeListener(onTabUpdated);
    } catch {
      // Ignore invalidated context errors.
    }
    try {
      storageOnChanged?.removeListener(onStorageChanged);
    } catch {
      // Ignore invalidated context errors.
    }
  };

  return {
    ready,
    targetTabId: explicitTabId,
    refreshState,
    dispose
  };
}

if (typeof document !== 'undefined' && document.getElementById('app')?.getAttribute('data-testid') === 'sidepanel-root') {
  initSidePanel();
}
