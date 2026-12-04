// Context-aware SuggestionRow component (`data-testid="suggestion-row"`).
// Renders 1-4 enabled buttons when idle/done, hidden while working, ZERO disabled buttons.
// Priority: (1) broken script chip, (2) forum topic page, (3) forum/learned list, (4) ordinary page.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import { matchesUrlRules } from '@/shared/scripts';
import type { PageContext } from '@/shared/types/agent';
import type { UserScriptRecord } from '@/shared/types/scripts';
import { SITE_IDS } from '@/shared/types/sites';

export interface SuggestionChip {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly isPrefix: boolean;
  readonly repairScriptId?: string;
}

const FORUM_SITE_SET: ReadonlySet<string> = new Set(SITE_IDS);

export function hasActionableScriptError(script: UserScriptRecord): boolean {
  if (script.disabledReason) {
    return true;
  }
  return script.errors.some(err => err.kind === 'script' || err.kind === 'api');
}

export function findMatchingPageScripts(pageUrl: string | undefined, scripts: readonly UserScriptRecord[]): UserScriptRecord[] {
  if (!pageUrl) {
    return [];
  }
  return scripts.filter(script => {
    const excludes = script.metadata?.excludePatterns ?? [];
    return matchesUrlRules(pageUrl, script.matchRules, excludes);
  });
}

function isEllipsisLabel(label: string): boolean {
  const trimmed = label.trim();
  return trimmed.endsWith('…') || trimmed.endsWith('...');
}

function prefixTextFromLabel(label: string): string {
  const stripped = label
    .trim()
    .replace(/(?:…|\.{3})$/, '')
    .trim();
  return stripped ? `${stripped} ` : '';
}

export function computeSuggestions(
  pageContext: (PageContext & { adapter?: string | null }) | null | undefined,
  scripts: readonly UserScriptRecord[] = []
): SuggestionChip[] {
  const chips: SuggestionChip[] = [];

  const matchingScripts = findMatchingPageScripts(pageContext?.url, scripts);
  const brokenScript = matchingScripts.find(hasActionableScriptError);
  if (brokenScript) {
    const label = t('sidepanel.suggestion.fixBrokenScript');
    chips.push({
      id: `fix:${brokenScript.id}`,
      label,
      prompt: label,
      isPrefix: false,
      repairScriptId: brokenScript.id
    });
  }

  const adapter = pageContext?.adapter ?? pageContext?.siteId ?? null;
  const isForumTopic =
    (typeof adapter === 'string' && FORUM_SITE_SET.has(adapter) && Boolean(pageContext?.topicId))
    || pageContext?.kind === 'forumThread'
    || pageContext?.kind === 'learnedThread';

  const isForumList = pageContext?.kind === 'forumList' || pageContext?.kind === 'learnedList';

  if (isForumTopic) {
    const summarizeLabel = t('sidepanel.suggestion.summarizeThread');
    chips.push({
      id: 'summarize-thread',
      label: summarizeLabel,
      prompt: summarizeLabel,
      isPrefix: false
    });

    const searchLabel = t('sidepanel.suggestion.searchSite');
    chips.push({
      id: 'search-site',
      label: searchLabel,
      prompt: prefixTextFromLabel(searchLabel),
      isPrefix: isEllipsisLabel(searchLabel)
    });

    if (!pageContext?.isFollowing && typeof adapter === 'string' && FORUM_SITE_SET.has(adapter)) {
      const followLabel = t('sidepanel.suggestion.followDiscussion');
      chips.push({
        id: 'follow-discussion',
        label: followLabel,
        prompt: followLabel,
        isPrefix: false
      });
    }

    const readAloudLabel = t('sidepanel.suggestion.readAloud');
    chips.push({
      id: 'read-aloud',
      label: readAloudLabel,
      prompt: readAloudLabel,
      isPrefix: false
    });
  } else if (isForumList) {
    const whatsNewLabel = t('sidepanel.suggestion.whatsNew');
    chips.push({
      id: 'whats-new',
      label: whatsNewLabel,
      prompt: whatsNewLabel,
      isPrefix: false
    });

    const searchLabel = t('sidepanel.suggestion.searchSite');
    chips.push({
      id: 'search-site',
      label: searchLabel,
      prompt: prefixTextFromLabel(searchLabel),
      isPrefix: isEllipsisLabel(searchLabel)
    });

    const summarizePageLabel = t('sidepanel.suggestion.summarizePage');
    chips.push({
      id: 'summarize-page',
      label: summarizePageLabel,
      prompt: summarizePageLabel,
      isPrefix: false
    });

    const askAboutLabel = t('sidepanel.suggestion.askAbout');
    chips.push({
      id: 'ask-about',
      label: askAboutLabel,
      prompt: prefixTextFromLabel(askAboutLabel),
      isPrefix: isEllipsisLabel(askAboutLabel)
    });
  } else {
    // Page card order: Summarize, then Make it readable (hide distractions).
    const summarizePageLabel = t('sidepanel.suggestion.summarizePage');
    chips.push({
      id: 'summarize-page',
      label: summarizePageLabel,
      prompt: summarizePageLabel,
      isPrefix: false
    });

    const hideLabel = t('sidepanel.suggestion.hideDistractions');
    chips.push({
      id: 'hide-distractions',
      label: hideLabel,
      prompt: hideLabel,
      isPrefix: false
    });

    const darkLabel = t('sidepanel.suggestion.makeDark');
    chips.push({
      id: 'make-dark',
      label: darkLabel,
      prompt: darkLabel,
      isPrefix: false
    });

    const askAboutLabel = t('sidepanel.suggestion.askAbout');
    chips.push({
      id: 'ask-about',
      label: askAboutLabel,
      prompt: prefixTextFromLabel(askAboutLabel),
      isPrefix: isEllipsisLabel(askAboutLabel)
    });
  }

  // Strictly 1-4 chips max.
  return chips.slice(0, 4);
}

const COMMON_ACTIONS = [
  ['summarize-page', 'sidepanel.suggestion.summarizePage'],
  ['make-dark', 'sidepanel.suggestion.makeDark'],
  ['hide-distractions', 'sidepanel.suggestion.hideDistractions'],
  ['read-aloud', 'sidepanel.suggestion.readAloud']
] as const;

// The `/` menu: the page's rule suggestions, then the common actions not already among them.
export function computeCommands(
  pageContext: (PageContext & { adapter?: string | null }) | null | undefined,
  scripts: readonly UserScriptRecord[] = []
): SuggestionChip[] {
  const chips = computeSuggestions(pageContext, scripts);
  for (const [id, key] of COMMON_ACTIONS) {
    if (!chips.some(chip => chip.id === id)) {
      const label = t(key);
      chips.push({ id, label, prompt: label, isPrefix: false });
    }
  }
  return chips;
}

// Above the composer at most two seals show (design §5), so the row wraps or fits and never scrolls.
const ROW_SEAL_LIMIT = 2;

export interface SuggestionRowCallbacks {
  readonly onFillComposer: (text: string) => void;
  readonly onSubmitPrompt: (prompt: string, options?: { repairScriptId?: string }) => void;
}

// One click path for a chip, shared by the row and the page card.
export function runSuggestion(chip: SuggestionChip, callbacks: SuggestionRowCallbacks): void {
  if (chip.isPrefix || isEllipsisLabel(chip.label)) {
    callbacks.onFillComposer(chip.prompt || prefixTextFromLabel(chip.label));
  } else {
    callbacks.onSubmitPrompt(chip.prompt, chip.repairScriptId ? { repairScriptId: chip.repairScriptId } : undefined);
  }
}

export interface SuggestionRowView {
  readonly element: HTMLElement;
  update(pageContext: (PageContext & { adapter?: string | null }) | null | undefined, scripts?: readonly UserScriptRecord[]): void;
  setWorking(working: boolean): void;
  getChips(): readonly SuggestionChip[];
}

export function mountSuggestionRow(container: HTMLElement, callbacks: SuggestionRowCallbacks): SuggestionRowView {
  const doc = container.ownerDocument ?? document;
  container.classList.add('wk-suggestions');
  container.setAttribute('data-testid', 'suggestion-row');

  let working = false;
  let currentChips: SuggestionChip[] = [];

  const render = (): void => {
    container.replaceChildren();
    container.hidden = working || currentChips.length === 0;
    if (working) {
      return;
    }

    for (const chip of currentChips.slice(0, ROW_SEAL_LIMIT)) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'wk-seal wk-suggestion-chip';
      btn.textContent = chip.label;
      btn.dataset.suggestionId = chip.id;
      btn.addEventListener('click', () => runSuggestion(chip, callbacks));
      container.appendChild(btn);
    }
  };

  currentChips = computeSuggestions(null, []);
  render();

  return {
    element: container,
    update(pageContext, scripts = []) {
      currentChips = computeSuggestions(pageContext, scripts);
      render();
    },
    setWorking(nextWorking: boolean) {
      working = nextWorking;
      render();
    },
    getChips: () => currentChips
  };
}
