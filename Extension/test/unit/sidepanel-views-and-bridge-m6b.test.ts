import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '@/shared/locales/i18n';
import type { PageContext, SavedAnswerRecord } from '@/shared/types/agent';
import type { ScriptApprovalRequest, ScriptImportPreview, ScriptMenuCommand, UserScriptRecord } from '@/shared/types/scripts';
import type { SiteInspectorSnapshot } from '@/shared/types/webmcp';
import {
  createBuiltinSummarizerListener,
  installBuiltinSummarizerBridge,
  queryDocumentSummarizerAvailability,
  runDocumentSummarizer
} from '@/sidepanel/builtin-summarizer-bridge';
import { mountListenRow } from '@/sidepanel/components/ListenRow';
import { mountUndoToast } from '@/sidepanel/components/UndoToast';
import { mountConfirmationCard } from '@/sidepanel/views/ConfirmationCard';
import { mountConsentDialog } from '@/sidepanel/views/ConsentDialog';
import {
  mountDeveloperWireModal,
  mountSiteInspectorView,
  mountTaskExportDialog,
  mountToolTrialDialog
} from '@/sidepanel/views/DeveloperViews';
import { mountHistoryView } from '@/sidepanel/views/HistoryView';
import { mountReportDialog, sanitizeMailtoHref } from '@/sidepanel/views/ReportDialog';
import { mountScriptReviewSheet } from '@/sidepanel/views/ScriptReviewSheet';
import { mountThisPagePopover } from '@/sidepanel/views/ThisPagePopover';
import { mountVoiceOverlay } from '@/sidepanel/views/VoiceOverlay';

function makeDoc(): { win: Window; doc: Document } {
  const win = new Window();
  win.document.write('<!DOCTYPE html><html><body><div id="root"></div><dialog id="dlg"></dialog></body></html>');
  return { win, doc: win.document as unknown as Document };
}

function makeScript(overrides: Partial<UserScriptRecord> = {}): UserScriptRecord {
  return {
    id: overrides.id ?? 's1',
    worldId: 'wk_w1',
    name: overrides.name ?? 'Site Helper',
    matchRules: overrides.matchRules ?? ['https://alpha.example/*'],
    js: 'console.log(1);',
    css: '',
    injectionTime: 'document-end',
    environment: 'isolated',
    enabled: overrides.enabled ?? true,
    consecutiveLoadErrors: 0,
    source: { kind: 'agent' },
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    metadata: {
      lines: [],
      locallyChanged: false,
      grants: [],
      connectHosts: [],
      requireUrls: [],
      excludePatterns: [],
      provides: [],
      threadMatches: [],
      listMatches: [],
      testUrls: [],
      ...overrides.metadata
    },
    errors: overrides.errors ?? [],
    ...(overrides.disabledReason ? { disabledReason: overrides.disabledReason } : {})
  };
}

afterEach(() => {
  setLocale('auto');
  vi.restoreAllMocks();
});

describe('M6b ThisPagePopover', () => {
  it('scopes scripts strictly to current page URL, differentiates script/api vs muted service errors, invokes sync host permission, and gates Site Inspector by Dev Mode', () => {
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;

    let syncOrder: string[] = [];
    const reqPerm = vi.fn((url: string) => {
      syncOrder.push(`sync-request:${url}`);
      return Promise.resolve(true);
    });
    const onFixScript = vi.fn();
    const onInvokeMenuCommand = vi.fn();
    const onToggleScript = vi.fn();
    const onDeleteScript = vi.fn();
    const onToggleFollow = vi.fn();
    const onOpenSiteInspector = vi.fn();
    const onOpenExtensionDetails = vi.fn();

    const pop = mountThisPagePopover(root, {
      onOpenExtensionDetails,
      onToggleFollow,
      onCheckWatchNow: vi.fn(),
      onToggleScript,
      onInvokeMenuCommand,
      onFixScript,
      onDeleteScript,
      onOpenSiteInspector,
      requestHostPermissionFn: reqPerm
    });

    const pageContext: PageContext & { adapter: 'discourse' } = {
      tabId: 12,
      url: 'https://alpha.example/t/topic/5',
      title: 'Alpha Topic',
      host: 'alpha.example',
      kind: 'forumThread',
      siteId: 'discourse',
      adapter: 'discourse',
      topicId: '5',
      isFollowing: false
    };

    const alphaScript = makeScript({
      id: 'alpha-script',
      name: 'Alpha Cleaner',
      matchRules: ['https://alpha.example/*'],
      errors: [
        {
          scriptId: 'alpha-script',
          scriptName: 'Alpha Cleaner',
          kind: 'script',
          message: 'ReferenceError',
          afterLoad: true,
          occurredAt: '',
          count: 1
        }
      ]
    });
    const serviceOnlyScript = makeScript({
      id: 'svc-script',
      name: 'AI Translator',
      matchRules: ['https://alpha.example/*'],
      errors: [
        {
          scriptId: 'svc-script',
          scriptName: 'AI Translator',
          kind: 'service',
          message: 'HTTP 500',
          afterLoad: true,
          occurredAt: '',
          count: 1
        }
      ]
    });
    const otherHostScript = makeScript({
      id: 'beta-script',
      name: 'Beta Only Script',
      matchRules: ['https://beta.example/*']
    });
    const cmds: ScriptMenuCommand[] = [
      {
        commandId: 'cmd-1',
        scriptId: 'alpha-script',
        scriptName: 'Alpha Cleaner',
        tabId: 12,
        docToken: 'tok',
        title: 'Reset Layout',
        registeredAt: 1
      }
    ];

    pop.render({
      pageContext,
      scripts: [alphaScript, serviceOnlyScript, otherHostScript],
      menuCommands: cmds,
      developerMode: false,
      userScriptsAvailable: false,
      hasHostAccess: false
    });

    // Strictly scoped: Beta script must NOT appear
    expect(root.textContent).toContain('Alpha Cleaner');
    expect(root.textContent).toContain('AI Translator');
    expect(root.textContent).not.toContain('Beta Only Script');

    // Allow User Scripts notice (page has scripts) offers "Open extension details"; no raw chrome://extensions URL or link
    const usNotice = root.querySelector<HTMLElement>('[data-notice="user-scripts"]');
    expect(usNotice?.textContent).toContain('Enable Allow User Scripts');
    expect(root.textContent).not.toContain('chrome://extensions');
    expect(root.querySelector('a[href^="chrome://"]')).toBeNull();
    Array.from(usNotice?.querySelectorAll('button') ?? [])
      .find(b => b.textContent === 'Open extension details')
      ?.click();
    expect(onOpenExtensionDetails).toHaveBeenCalledTimes(1);

    // Dev Mode OFF: Site Inspector button MUST NOT exist in DOM
    expect(Array.from(root.querySelectorAll('button')).some(b => /site inspector/i.test(b.textContent ?? ''))).toBe(false);

    // Script error row has "Let the Agent fix it"; service-only row has ZERO fix button and muted class (zero cinnabar)
    const alphaLi = root.querySelector<HTMLElement>('li[data-script-id="alpha-script"]');
    const svcLi = root.querySelector<HTMLElement>('li[data-script-id="svc-script"]');
    const fixBtn = Array.from(alphaLi?.querySelectorAll('button') ?? []).find(b => /let the agent fix it/i.test(b.textContent ?? ''));
    expect(fixBtn).toBeDefined();
    fixBtn?.click();
    expect(onFixScript).toHaveBeenCalledWith('alpha-script');

    expect(Array.from(svcLi?.querySelectorAll('button') ?? []).some(b => /fix/i.test(b.textContent ?? ''))).toBe(false);
    const svcNotice = svcLi?.querySelector('.wk-service-notice');
    expect(svcNotice).not.toBeNull();
    expect(svcNotice?.className).not.toContain('cinnabar');

    // GM_registerMenuCommand button matches exact caption
    const cmdBtn = Array.from(alphaLi?.querySelectorAll('button') ?? []).find(b => b.textContent === 'Reset Layout');
    cmdBtn?.click();
    expect(onInvokeMenuCommand).toHaveBeenCalledWith('alpha-script', 'cmd-1');

    // Synchronous host permission request called BEFORE returning from click handler
    syncOrder = [];
    const grantBtn = Array.from(root.querySelectorAll('button')).find(b => /allow access/i.test(b.textContent ?? ''));
    grantBtn?.click();
    expect(syncOrder).toEqual(['sync-request:https://alpha.example/t/topic/5']);

    // Dev Mode ON renders Site Inspector button
    pop.render({
      pageContext,
      scripts: [alphaScript],
      menuCommands: [],
      developerMode: true,
      userScriptsAvailable: true,
      hasHostAccess: true
    });
    const inspBtn = Array.from(root.querySelectorAll('button')).find(b => /site inspector/i.test(b.textContent ?? ''));
    expect(inspBtn).toBeDefined();
    inspBtn?.click();
    expect(onOpenSiteInspector).toHaveBeenCalledTimes(1);

    // Fallback popover attribute toggled strictly in non-native popover mode
    expect(root.getAttribute('data-fallback-open')).toBeNull();
    pop.open();
    expect(root.hidden).toBe(false);
    expect(root.getAttribute('data-fallback-open')).toBe('true');
    pop.close();
    expect(root.hidden).toBe(true);
    expect(root.getAttribute('data-fallback-open')).toBeNull();

    pop.dispose();
    void win.close();
  });
});

describe('M6b ConfirmationCard, ConsentDialog, ScriptReviewSheet, ReportDialog & HistoryView', () => {
  it('resolves ConfirmationCard with allow boolean and ConsentDialog with decision', () => {
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const dlg = doc.getElementById('dlg') as HTMLDialogElement;

    const onConfirm = vi.fn();
    const card = mountConfirmationCard(root, { onResolve: onConfirm });
    card.show({
      requestId: 'req-1',
      taskId: 't-1',
      kind: 'write',
      toolName: 'http_request',
      title: 'Confirm POST',
      detail: 'Submit order',
      targetUrl: 'https://example.com/api/order',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    expect(root.hidden).toBe(false);
    const confirmDeclineBtn = Array.from(root.querySelectorAll('button')).find(b => /don't allow/i.test(b.textContent ?? ''));
    expect(confirmDeclineBtn).toBeDefined();
    expect(confirmDeclineBtn?.textContent).not.toContain('\u2019');
    const allowBtn = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Allow');
    allowBtn?.click();
    expect(onConfirm).toHaveBeenCalledWith('req-1', true);
    expect(root.hidden).toBe(true);

    const onConsent = vi.fn();
    const consent = mountConsentDialog(dlg, { onResolve: onConsent });
    consent.show({ requestId: 'c-1', providerId: 'anthropic' });
    expect(dlg.querySelector('h1')).toBeNull();
    expect(dlg.querySelector('h2')).not.toBeNull();
    expect(dlg.textContent).toContain('Anthropic');
    expect(dlg.querySelector('a[href*="anthropic.com"]')).not.toBeNull();
    const declineBtn = Array.from(dlg.querySelectorAll('button')).find(b => /don't allow/i.test(b.textContent ?? ''));
    expect(declineBtn).toBeDefined();
    expect(declineBtn?.textContent).not.toContain('\u2019');
    declineBtn?.click();
    expect(onConsent).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'c-1', providerId: 'anthropic' }), 'declined');

    consent.dispose();
    void win.close();
  });

  it('takes a voice question as declined when a task asks for its own consent meanwhile, and answers only the task afterwards', async () => {
    const { win, doc } = makeDoc();
    const dlg = doc.getElementById('dlg') as HTMLDialogElement;
    const onResolve = vi.fn();
    const consent = mountConsentDialog(dlg, { onResolve });
    const voice = consent.askVoice({ providerId: 'gemini', alsoPageContent: false });
    expect(dlg.textContent).toContain('Allow voice audio to Google Gemini');

    consent.show({ requestId: 'c-task', providerId: 'openai' });
    await expect(voice).resolves.toBe('declined');
    expect(dlg.textContent).toContain('Allow sending to OpenAI');
    Array.from(dlg.querySelectorAll('button'))
      .find(b => b.textContent === 'Allow')
      ?.click();
    expect(onResolve.mock.calls).toEqual([[expect.objectContaining({ requestId: 'c-task' }), 'allowed']]);

    consent.dispose();
    void win.close();
  });

  it('highlights *://*/*, @connect *, unsupported grants, and upstream host changes in cinnabar in ScriptReviewSheet', () => {
    const { win, doc } = makeDoc();
    const dlg = doc.getElementById('dlg') as HTMLDialogElement;
    const onDecision = vi.fn();
    const sheet = mountScriptReviewSheet(dlg, { onDecision });

    const preview: ScriptImportPreview = {
      mode: 'update',
      existingScriptId: 'sc-1',
      installUrl: 'https://new-cdn.example/script.user.js',
      finalUrl: 'https://new-cdn.example/script.user.js',
      sourceHost: 'new-cdn.example',
      upstreamHash: 'abc',
      rawSource: '// ==UserScript==\n// @name Risky\n// ==/UserScript==\nconsole.log(1);',
      candidate: {
        name: 'Risky Script',
        matchRules: ['*://*/*'],
        js: 'console.log(1);',
        css: '',
        injectionTime: 'document-end',
        environment: 'page',
        enabled: true,
        consecutiveLoadErrors: 0,
        source: { kind: 'imported', installUrl: 'https://new-cdn.example/script.user.js' },
        version: 2,
        metadata: {
          lines: [],
          authorVersion: '2.0',
          locallyChanged: false,
          grants: ['GM_xmlhttpRequest', 'GM_ai'],
          connectHosts: ['*'],
          requireUrls: ['https://cdn.example/lib-helper.js'],
          excludePatterns: [],
          provides: [],
          threadMatches: [],
          listMatches: [],
          testUrls: []
        }
      },
      requires: [{ url: 'https://cdn.example/lib-helper.js', sha256: 'deadbeef', sizeBytes: 2048, code: '' }],
      unsupportedItems: [{ kind: 'grant', value: 'unsafeWindow', message: 'Unsupported' }],
      warnings: [],
      diff: {
        oldVersion: '1.0',
        newVersion: '2.0',
        changedHost: { oldHost: 'old-cdn.example', newHost: 'new-cdn.example' },
        locallyChanged: false,
        addedConnects: ['*'],
        removedConnects: [],
        addedMatches: [],
        removedMatches: [],
        addedGrants: ['GM_ai'],
        removedGrants: [],
        addedLibraries: [],
        removedLibraries: [],
        turnedOn: false,
        changedEnvironment: false,
        changedLineCount: 3
      }
    };

    sheet.showImportPreview(preview);
    expect(dlg.getAttribute('data-testid')).toBe('script-review-sheet');
    expect(dlg.querySelector('h1')).toBeNull();
    expect(dlg.querySelector('h2')).not.toBeNull();
    const riskNodes = dlg.querySelectorAll('.wk-risk-cinnabar');
    expect(riskNodes.length).toBeGreaterThanOrEqual(4);
    expect(dlg.textContent).toContain('old-cdn.example');
    expect(dlg.textContent).toContain('new-cdn.example');
    expect(dlg.textContent).toContain('unsafeWindow');
    expect(dlg.textContent).toContain('lib-helper.js');
    expect(dlg.textContent).toContain('GM_ai');

    const updateBtn = Array.from(dlg.querySelectorAll('button')).find(b => b.textContent === 'Update');
    updateBtn?.click();
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'import', confirmed: true, enable: true, existingScriptId: 'sc-1' })
    );

    sheet.dispose();
    void win.close();
  });

  it('enforces exact 7 radio reasons, 0 selects, <=4000 redaction, and safe mailto in ReportDialog', () => {
    const { win, doc } = makeDoc();
    const dlg = doc.getElementById('dlg') as HTMLDialogElement;
    const onCopy = vi.fn();
    const report = mountReportDialog(dlg, { onCopy });

    report.open({
      feature: 'agent_answer',
      siteUrl: 'https://example.com',
      pageTitle: 'Secret Page',
      pageUrl: 'https://example.com/p?api_key=sk-live-secret1234567890',
      model: 'gpt-4o-mini',
      text: `${'A'.repeat(4500)} Bearer sk-secret-token-9876543210 Cookie: session=supersecret`
    });

    const radios = dlg.querySelectorAll('input[type="radio"]');
    expect(radios.length).toBe(7);
    expect(dlg.querySelectorAll('select').length).toBe(0);

    const draftEl = dlg.querySelector<HTMLTextAreaElement>('textarea[readonly][data-report-draft]');
    expect(draftEl).not.toBeNull();
    expect(dlg.querySelector('h1')).toBeNull();
    expect(dlg.querySelector('h2')).not.toBeNull();
    expect(draftEl?.value.length).toBeLessThanOrEqual(4_000);
    expect(draftEl?.value).not.toContain('sk-live-secret1234567890');
    expect(draftEl?.value).not.toContain('supersecret');
    expect(draftEl?.value).toContain('[truncated]');

    // Verify 6,000-char answer + 1,800-char note STILL obeys strict <= 4,000-char total ceiling
    report.open({
      feature: 'agent_answer',
      siteUrl: 'https://example.com',
      pageTitle: 'Long Report Page',
      pageUrl: 'https://example.com/p?token=secret-token-xyz',
      model: 'gpt-4o-mini',
      question: 'Q'.repeat(400),
      text: `${'B'.repeat(6_000)} Cookie: sid=secretcookie123`
    });
    const noteEl = dlg.querySelector<HTMLTextAreaElement>('textarea[data-report-note]') as HTMLTextAreaElement;
    noteEl.value = 'N'.repeat(1_800);
    noteEl.dispatchEvent(new win.Event('input') as unknown as Event);
    const longDraftEl = dlg.querySelector<HTMLTextAreaElement>('textarea[readonly][data-report-draft]');
    expect(longDraftEl?.value.length).toBeLessThanOrEqual(4_000);
    expect(longDraftEl?.value.endsWith('[truncated]')).toBe(true);
    expect(longDraftEl?.value).not.toContain('secret-token-xyz');
    expect(longDraftEl?.value).not.toContain('secretcookie123');

    const mailLink = dlg.querySelector<HTMLAnchorElement>('a[href^="mailto:"]');
    expect(mailLink).not.toBeNull();
    expect(mailLink?.href).not.toMatch(/[\r\n]|&bcc=/i);

    expect(sanitizeMailtoHref('mailto:a@b.com?subject=hi\r\n&bcc=evil@x.com')).toBe('mailto:a@b.com?subject=hi');
    expect(sanitizeMailtoHref('javascript:alert(1)')).toBeNull();

    const copyBtn = Array.from(dlg.querySelectorAll('button')).find(b => /copy report/i.test(b.textContent ?? ''));
    copyBtn?.click();
    expect(onCopy).toHaveBeenCalledTimes(1);

    report.dispose();
    void win.close();
  });

  it('opens ReportDialog cleanly on >4,000-char emoji answers and >2,000-char emoji notes with zero URIError or lone surrogates', () => {
    const { win, doc } = makeDoc();
    const dlg = doc.getElementById('dlg') as HTMLDialogElement;
    const copied: string[] = [];
    const report = mountReportDialog(dlg, {
      onCopy: text => {
        copied.push(text);
      }
    });

    const hasLoneSurrogate = (str: string): boolean => {
      for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
          if (next < 0xdc00 || next > 0xdfff) {
            return true;
          }
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    const emojiAnswer = `X${'😀'.repeat(3_000)}`;
    const emojiQuestion = `Q${'🚀'.repeat(400)}`;
    expect(() => {
      report.open({
        feature: 'agent_answer',
        siteUrl: 'https://example.com',
        pageTitle: 'Emoji Report Page',
        pageUrl: 'https://example.com/emoji',
        model: 'gpt-4o-mini',
        question: emojiQuestion,
        text: emojiAnswer
      });
    }).not.toThrow();
    expect(report.isOpen()).toBe(true);

    const draftEl = dlg.querySelector<HTMLTextAreaElement>('textarea[readonly][data-report-draft]') as HTMLTextAreaElement;
    expect(draftEl.value.length).toBeLessThanOrEqual(4_000);
    expect(hasLoneSurrogate(draftEl.value)).toBe(false);
    expect(() => encodeURIComponent(draftEl.value)).not.toThrow();

    // Now type a >2,000-char emoji note that straddles report.ts's 2,000-char clip boundary
    const noteEl = dlg.querySelector<HTMLTextAreaElement>('textarea[data-report-note]') as HTMLTextAreaElement;
    noteEl.value = `N${'🎉'.repeat(1_200)}`;
    expect(() => {
      noteEl.dispatchEvent(new win.Event('input') as unknown as Event);
    }).not.toThrow();

    expect(draftEl.value.length).toBeLessThanOrEqual(4_000);
    expect(hasLoneSurrogate(draftEl.value)).toBe(false);
    expect(() => encodeURIComponent(draftEl.value)).not.toThrow();

    const mailLink = dlg.querySelector<HTMLAnchorElement>('a[href^="mailto:"]');
    expect(mailLink).not.toBeNull();
    expect(mailLink?.hidden).toBe(false);
    expect(mailLink?.href).toMatch(/^mailto:safety@wukongmind\.app\?subject=.+&body=.+$/);

    const copyBtn = Array.from(dlg.querySelectorAll('button')).find(b => /copy report/i.test(b.textContent ?? ''));
    copyBtn?.click();
    expect(copied.length).toBe(1);
    expect(hasLoneSurrogate(copied[0] ?? '')).toBe(false);
    expect(copied[0]).toContain(draftEl.value);

    report.dispose();
    void win.close();
  });

  it('renders HistoryView and opens SavedAnswerView with safe markdown & clickable sources', () => {
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const onDeleteSavedAnswer = vi.fn();

    const history = mountHistoryView(root, {
      onClose: vi.fn(),
      onOpenConversation: vi.fn(),
      onDeleteSavedAnswer,
      onDeleteConversation: vi.fn(),
      onUnfollowTopic: vi.fn()
    });

    const answer: SavedAnswerRecord = {
      id: 'ans-1',
      taskId: 't-1',
      host: 'example.com',
      siteUrl: 'https://example.com',
      prompt: 'Explain caching',
      answer: 'Caching stores **responses**.<script>alert(1)</script>',
      sources: [{ title: 'Cache Docs', url: 'https://example.com/cache' }],
      createdAt: 100
    };

    history.open({ savedAnswers: [answer], conversations: [], watched: [] }, 'saved');
    root.querySelector<HTMLButtonElement>('.wk-history-open-btn')?.click();
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('strong')?.textContent).toBe('responses');
    expect(root.querySelector('a[href="https://example.com/cache"]')).not.toBeNull();

    const delBtn = Array.from(root.querySelectorAll('button')).find(b => /delete/i.test(b.textContent ?? ''));
    delBtn?.click();
    expect(onDeleteSavedAnswer).toHaveBeenCalledWith(answer);

    history.dispose();
    void win.close();
  });
});

describe('M6b ListenRow, VoiceOverlay & Developer Mode views', () => {
  it('wires ListenRow play/pause, speed, seek, and cinnabar stop (cancelling speechSynthesis)', () => {
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const cancelSpy = vi.fn();
    (win as unknown as { speechSynthesis: { cancel: () => void } }).speechSynthesis = { cancel: cancelSpy };

    const onPause = vi.fn();
    const onResume = vi.fn();
    const onSpeedChange = vi.fn();
    const onStop = vi.fn();

    const listen = mountListenRow(root, { onPause, onResume, onSpeedChange, onStop });
    expect(listen.isVisible()).toBe(false);

    listen.handleTtsEvent({ type: 'ttsState', status: 'started', title: 'Mock Topic', engine: 'google', playbackId: 'p1' });
    expect(listen.isVisible()).toBe(true);
    expect(root.textContent).toContain('Mock Topic');

    const pauseBtn = root.querySelector<HTMLButtonElement>('.wk-listen-play-btn');
    pauseBtn?.click();
    expect(onPause).toHaveBeenCalledTimes(1);
    pauseBtn?.click();
    expect(onResume).toHaveBeenCalledTimes(1);

    const speedSel = root.querySelector<HTMLSelectElement>('select');
    if (speedSel) {
      speedSel.value = '1.5';
      speedSel.dispatchEvent(new win.Event('change') as unknown as Event);
    }
    expect(onSpeedChange).toHaveBeenCalledWith(1.5);

    const stopBtn = root.querySelector<HTMLButtonElement>('.wk-listen-stop-btn');
    stopBtn?.click();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(listen.isVisible()).toBe(false);

    // Stays hidden on error
    listen.handleTtsEvent({ type: 'ttsState', status: 'error', error: 'No key' });
    expect(listen.isVisible()).toBe(false);

    listen.dispose();
    void win.close();
  });

  it('drives VoiceOverlay meters via CSS vars, shows WS 1007 / mic permission errors, and handles Mute/Stop', () => {
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const onToggleMute = vi.fn();
    const onSendTypedTurn = vi.fn();
    const onStop = vi.fn();
    const onOpenMicPermission = vi.fn();

    const overlay = mountVoiceOverlay(root, { onToggleMute, onSendTypedTurn, onStop, onOpenMicPermission });
    overlay.show({ dailyLimitMinutes: 30, todayUsedSeconds: 60 });
    expect(overlay.isVisible()).toBe(true);

    overlay.handleVoiceEvent({ type: 'levels', levels: { input: 0.65, output: 0.4, rms: 0.3, dbfs: -12 } });
    expect(root.style.getPropertyValue('--wk-voice-input-level')).toBe('65%');
    expect(root.style.getPropertyValue('--wk-voice-output-level')).toBe('40%');

    overlay.handleVoiceEvent({ type: 'micPermissionRequired', tabOpened: true, message: 'Microphone permission denied' });
    expect(root.textContent).toContain('Microphone permission denied');

    overlay.handleVoiceEvent({ type: 'error', message: 'WebSocket closed 1007' });
    expect(root.textContent).toContain('1007');

    const muteBtn = Array.from(root.querySelectorAll('button')).find(b => /mute/i.test(b.textContent ?? ''));
    muteBtn?.click();
    expect(onToggleMute).toHaveBeenCalledWith(true);

    const endBtn = Array.from(root.querySelectorAll('button')).find(b => /end voice/i.test(b.textContent ?? ''));
    endBtn?.click();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(overlay.isVisible()).toBe(false);

    overlay.dispose();
    void win.close();
  });

  it('supports SiteInspector, ToolTrialDialog, DeveloperWireModal (redacted), and TaskExportDialog confirmation', async () => {
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const dlg = doc.getElementById('dlg') as HTMLDialogElement;

    const onTrialTool = vi.fn();
    const onForgetSite = vi.fn();
    const inspector = mountSiteInspectorView(root, { onClose: vi.fn(), onTrialTool, onForgetSite });

    const snap: SiteInspectorSnapshot = {
      host: 'shop.example',
      state: { host: 'shop.example', slots: {}, threadMatch: [], listMatch: [], log: [] },
      slots: [{ slot: 'read_topic', status: 'learned', repairFailures: 0, testUrls: [], scriptName: 'Shop Reader' }],
      discoveredTools: [
        {
          prefixedName: 'site.lookup_order',
          name: 'lookup_order',
          source: 'site',
          trust: 'untrusted_page',
          ownerId: null,
          description: 'Looks up an order',
          annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false },
          schemaCoverage: 'checked',
          trialSkeleton: { orderId: '' },
          warnsBeforeTrial: true
        }
      ],
      nativeModelContextDetected: false,
      droppedToolsCount: 0,
      log: [{ kind: 'learned', slot: 'read_topic', date: '2026-01-01' }],
      siteNotesPath: 'sites/shop.example/notes.md',
      hasSiteNotes: false
    };

    inspector.open(snap);
    expect(root.textContent).toContain('site.lookup_order');
    expect(root.textContent).toContain('read_topic');
    expect(root.textContent).toContain('list_latest');
    expect(root.textContent).toContain('search_forum');

    const tryBtn = Array.from(root.querySelectorAll('button')).find(b => /trial/i.test(b.textContent ?? ''));
    tryBtn?.click();
    expect(onTrialTool).toHaveBeenCalledWith(snap.discoveredTools[0]);

    // ToolTrialDialog
    const onRunTrial = vi.fn(async () => ({
      ok: true,
      host: 'shop.example',
      tool: 'site.lookup_order',
      durationMs: 24,
      resultBytes: 32,
      parsed: { status: 'shipped' },
      audited: true
    }));
    const trial = mountToolTrialDialog(dlg, { onRunTrial });
    const discoveredTool = snap.discoveredTools[0];
    expect(discoveredTool).toBeDefined();
    if (discoveredTool) {
      trial.open(discoveredTool);
    }
    expect(dlg.querySelector('h1')).toBeNull();
    expect(dlg.querySelector('h2')).not.toBeNull();
    const ta = dlg.querySelector<HTMLTextAreaElement>('textarea') as HTMLTextAreaElement;
    expect(ta.readOnly).toBe(false);
    ta.value = '{"orderId":"ORD-7788"}';
    const runBtn = Array.from(dlg.querySelectorAll('button')).find(b => b.textContent === 'Run');
    runBtn?.click();
    await vi.waitFor(() => {
      expect(onRunTrial).toHaveBeenCalledWith('site.lookup_order', { orderId: 'ORD-7788' });
      expect(dlg.textContent).toContain('shipped');
      expect(dlg.textContent).toContain('24 ms');
    });

    // DeveloperWireModal redacts secrets & cookies
    const wire = mountDeveloperWireModal(dlg);
    wire.open([
      {
        url: 'https://api.openai.com/v1/chat/completions?api_key=sk-secret999999999',
        method: 'POST',
        requestHeaders: { Authorization: 'Bearer sk-super-secret-12345', Cookie: 'sid=secretval' },
        requestBody: '{"prompt":"hi"}',
        status: 200,
        responseHeaders: { 'Set-Cookie': 'sid=newsecret' },
        responseBody: '{"ok":true}',
        durationMs: 80,
        timestamp: '2026-01-01T00:00:00.000Z'
      }
    ]);
    expect(dlg.querySelector('h1')).toBeNull();
    expect(dlg.querySelector('h2')).not.toBeNull();
    expect(dlg.textContent).toContain('/v1/chat/completions');
    expect(dlg.textContent).not.toContain('sk-super-secret-12345');
    expect(dlg.textContent).not.toContain('sk-secret999999999');
    expect(dlg.textContent).not.toContain('secretval');

    // TaskExportDialog: Cancel = 0 exports, Export = 1 export
    const onExport = vi.fn();
    const exp = mountTaskExportDialog(dlg, { onConfirmExport: onExport });
    exp.open('task-99');
    expect(dlg.querySelector('h1')).toBeNull();
    expect(dlg.querySelector('h2')).not.toBeNull();
    Array.from(dlg.querySelectorAll('button'))
      .find(b => b.textContent === 'Cancel')
      ?.click();
    expect(onExport).not.toHaveBeenCalled();

    exp.open('task-99');
    Array.from(dlg.querySelectorAll('button'))
      .find(b => b.textContent === 'Export')
      ?.click();
    expect(onExport).toHaveBeenCalledWith('task-99');

    trial.dispose();
    wire.dispose();
    exp.dispose();
    inspector.dispose();
    void win.close();
  });
});

describe('M6b Built-in AI Summarizer document bridge', () => {
  it('checks availability() FIRST and NEVER calls Summarizer.create() when missing or unavailable', async () => {
    const missingAvail = await queryDocumentSummarizerAvailability(undefined, { summarizer: null });
    expect(missingAvail).toEqual({ available: false, status: 'unavailable' });

    const missingRun = await runDocumentSummarizer('Hello', undefined, { summarizer: null });
    expect(missingRun).toEqual(expect.objectContaining({ ok: false, code: 'BUILTIN_AI_UNAVAILABLE' }));

    const createSpy = vi.fn();
    const availabilitySpy = vi.fn(async () => 'unavailable' as const);
    const unavailableRun = await runDocumentSummarizer(
      'Hello',
      { type: 'key-points' },
      { summarizer: { availability: availabilitySpy, create: createSpy } }
    );
    expect(availabilitySpy).toHaveBeenCalledTimes(1);
    expect(createSpy).not.toHaveBeenCalled();
    expect(unavailableRun).toEqual(expect.objectContaining({ ok: false, code: 'BUILTIN_AI_UNAVAILABLE' }));
  });

  it('runs Summarizer.create -> summarize -> ALWAYS calls destroy() in finally, including on DOMException', async () => {
    const destroySpy = vi.fn();
    const summarizeSpy = vi.fn(async () => '- Point 1\n- Point 2');
    const createSpy = vi.fn(async () => ({
      summarize: summarizeSpy,
      destroy: destroySpy
    }));

    const okResult = await runDocumentSummarizer(
      'Long discussion text',
      { type: 'key-points', format: 'markdown', length: 'short' },
      {
        summarizer: {
          availability: async () => 'available',
          create: createSpy as unknown as typeof Summarizer.create
        }
      }
    );
    expect(okResult).toEqual({ ok: true, summary: '- Point 1\n- Point 2' });
    expect(destroySpy).toHaveBeenCalledTimes(1);

    // DOMException (e.g. NotSupportedError for zh-CN) is caught cleanly and destroy() STILL runs
    const destroyOnErrSpy = vi.fn();
    const errResult = await runDocumentSummarizer(
      '中文内容',
      { outputLanguage: 'zh-CN' },
      {
        summarizer: {
          availability: async () => 'available',
          create: (async () => ({
            summarize: async () => {
              throw new DOMException('Language not supported', 'NotSupportedError');
            },
            destroy: destroyOnErrSpy
          })) as unknown as typeof Summarizer.create
        }
      }
    );
    expect(errResult).toEqual(expect.objectContaining({ ok: false, code: 'UNSUPPORTED_LANGUAGE' }));
    expect(destroyOnErrSpy).toHaveBeenCalledTimes(1);
  });

  it('responds asynchronously to chrome.runtime.onMessage builtinSummarizeRequest and builtinSummarizerAvailability', async () => {
    const listeners: Array<(msg: unknown, sender: unknown, sendResponse: (res?: unknown) => void) => boolean | undefined> = [];
    const runtime = {
      onMessage: {
        addListener: vi.fn(cb => listeners.push(cb)),
        removeListener: vi.fn()
      },
      sendMessage: vi.fn(async () => ({ success: true }))
    };

    const destroySpy = vi.fn();
    const dispose = installBuiltinSummarizerBridge({
      runtime,
      summarizer: {
        availability: async () => 'available',
        create: (async () => ({
          summarize: async (txt: string) => `Summary: ${txt}`,
          destroy: destroySpy
        })) as unknown as typeof Summarizer.create
      }
    });

    expect(listeners.length).toBe(1);
    const listener = listeners[0];
    expect(listener).toBeDefined();
    if (!listener) {
      return;
    }

    const availReply = await new Promise<unknown>(resolvePromise => {
      const keepOpen = listener({ action: 'builtinSummarizerAvailability' }, {}, resolvePromise);
      expect(keepOpen).toBe(true);
    });
    expect(availReply).toEqual({ available: true, status: 'available' });

    const sumReply = await new Promise<unknown>(resolvePromise => {
      const keepOpen = listener(
        { action: 'builtinSummarizeRequest', requestId: 'r-1', text: 'Thread body', options: {} },
        {},
        resolvePromise
      );
      expect(keepOpen).toBe(true);
    });
    expect(sumReply).toEqual({ ok: true, summary: 'Summary: Thread body' });
    expect(destroySpy).toHaveBeenCalledTimes(1);

    // Unrelated actions return undefined
    expect(createBuiltinSummarizerListener({ runtime })({ action: 'ping' }, {}, () => {})).toBeUndefined();

    dispose();
    expect(runtime.onMessage.removeListener).toHaveBeenCalledTimes(1);
  });
});

describe('M6b component updateLabels() contracts ([CHAL6-1])', () => {
  it('updates VoiceOverlay labels while preserving muted state, active session state, mode, and quota', () => {
    setLocale('zh-CN');
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;

    const overlay = mountVoiceOverlay(root, {
      onToggleMute: vi.fn(),
      onSendTypedTurn: vi.fn(),
      onStop: vi.fn(),
      onOpenMicPermission: vi.fn()
    });

    overlay.show({ dailyLimitMinutes: 30, todayUsedSeconds: 420, mode: 'live' });
    overlay.handleVoiceEvent({ type: 'state', state: 'listening', ringState: 'working' });
    // Toggle mute ON so muted state must be preserved across locale switch.
    const muteBtn = root.querySelector<HTMLButtonElement>('button[aria-pressed]') as HTMLButtonElement;
    muteBtn.click();
    expect(muteBtn.getAttribute('aria-pressed')).toBe('true');
    expect(muteBtn.textContent).toBe('取消静音');

    setLocale('zh-TW');
    overlay.updateLabels();

    expect(root.getAttribute('aria-label')).toBe('語音工作階段');
    expect(root.querySelector('.wk-voice-state')?.textContent).toBe('聆聽中…');
    expect(root.querySelector('.wk-voice-timer')?.textContent).toContain('23 min left today');
    expect(muteBtn.getAttribute('aria-pressed')).toBe('true');
    expect(muteBtn.textContent).toBe('取消靜音');
    expect(muteBtn.getAttribute('aria-label')).toBe('取消靜音');
    expect(muteBtn.getAttribute('title')).toBe('取消靜音');

    const endBtn = root.querySelector<HTMLButtonElement>('.wk-btn-danger');
    expect(endBtn?.textContent).toBe('結束語音');
    expect(endBtn?.getAttribute('aria-label')).toBe('結束語音');
    expect(endBtn?.getAttribute('title')).toBe('結束語音');

    const typedInput = root.querySelector<HTMLInputElement>('.wk-voice-typed-input');
    expect(typedInput?.placeholder).toBe('在語音期間輸入訊息…');
    expect(typedInput?.getAttribute('aria-label')).toBe('在語音期間輸入訊息…');
    expect(root.querySelector('.wk-voice-typed-form button[type="submit"]')?.textContent).toBe('傳送');

    // Also verify standard i18n error notice updates cleanly on locale switch.
    overlay.handleVoiceEvent({ type: 'ended', reason: 'idle' });
    expect(root.querySelector('.wk-voice-error')?.textContent).toContain('因靜音已暫停語音');
    setLocale('en');
    overlay.updateLabels();
    expect(root.getAttribute('aria-label')).toBe('Voice session');
    expect(root.querySelector('.wk-voice-error')?.textContent).toContain('Voice paused due to silence');

    overlay.dispose();
    void win.close();
  });

  it('updates ListenRow labels while preserving paused state, engine kind, and custom vs default title', () => {
    setLocale('zh-CN');
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;

    const listen = mountListenRow(root, {
      onPause: vi.fn(),
      onResume: vi.fn(),
      onSpeedChange: vi.fn(),
      onStop: vi.fn()
    });

    // Default title + browser engine while hidden -> switch to zh-TW
    setLocale('zh-TW');
    listen.updateLabels();
    expect(root.querySelector('.wk-listen-title')?.textContent).toBe('正在朗讀');
    expect(root.querySelector('.wk-seal-gold')?.textContent).toBe('瀏覽器語音');
    expect(root.querySelector('.wk-listen-speed')?.getAttribute('aria-label')).toBe('播放速度');
    expect(root.querySelector('.wk-listen-seek')?.getAttribute('aria-label')).toBe('播放進度');
    expect(root.querySelector('.wk-listen-stop-btn')?.getAttribute('aria-label')).toBe('停止播放');

    // Active playback with custom title + google engine + paused state
    listen.show({ title: 'Custom Topic Title', engine: 'google', playbackId: 'p-locale' });
    const playPauseBtn = root.querySelector<HTMLButtonElement>('.wk-listen-play-btn') as HTMLButtonElement;
    playPauseBtn.click(); // pause
    expect(playPauseBtn.getAttribute('aria-label')).toBe('播放');

    setLocale('en');
    listen.updateLabels();
    expect(root.querySelector('.wk-listen-title')?.textContent).toBe('Custom Topic Title');
    expect(root.querySelector('.wk-seal-gold')?.textContent).toBe('Google voice');
    expect(playPauseBtn.getAttribute('aria-label')).toBe('Play');
    expect(playPauseBtn.getAttribute('title')).toBe('Play');
    expect(root.querySelector('.wk-listen-speed')?.getAttribute('aria-label')).toBe('Playback speed');
    expect(root.querySelector('.wk-listen-seek')?.getAttribute('aria-label')).toBe('Playback position');
    expect(root.querySelector('.wk-listen-seek')?.getAttribute('title')).toBe('Playback position');
    expect(root.querySelector('.wk-listen-stop-btn')?.getAttribute('aria-label')).toBe('Stop playback');

    listen.dispose();
    void win.close();
  });

  it('updates UndoToast button text & aria-label without disturbing active toast message or countdown timer', () => {
    setLocale('zh-CN');
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;

    let nowMs = 1_000;
    const onUndo = vi.fn();
    const onExpire = vi.fn();
    let scheduledFn: (() => void) | null = null;
    const toast = mountUndoToast(root, {
      now: () => nowMs,
      setTimeout: fn => {
        scheduledFn = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: vi.fn()
    });

    toast.offer({ message: 'Removed answer', onUndo, onExpire });
    nowMs = 3_500;
    expect(toast.slot.getRemainingMs()).toBe(5_500);
    expect(root.querySelector('.wk-undo-toast-btn')?.textContent).toBe('撤销');

    setLocale('zh-TW');
    toast.updateLabels();

    expect(root.hidden).toBe(false);
    expect(root.querySelector('.wk-undo-toast-message')?.textContent).toBe('Removed answer');
    expect(root.querySelector('.wk-undo-toast-btn')?.textContent).toBe('復原');
    expect(root.querySelector('.wk-undo-toast-btn')?.getAttribute('aria-label')).toBe('復原');
    expect(toast.slot.getState()).toBe('pending');
    expect(toast.slot.getRemainingMs()).toBe(5_500);
    expect(onExpire).not.toHaveBeenCalled();
    expect(scheduledFn).not.toBeNull();

    toast.dispose();
    void win.close();
  });

  it('updates ConfirmationCard aria-label and buttons via updateLabels() and show() with strict ASCII apostrophe normalization', () => {
    setLocale('zh-CN');
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;

    const card = mountConfirmationCard(root, { onResolve: vi.fn() });
    expect(root.getAttribute('aria-label')).toBe('确认操作');

    // Switch locale before show() -> show() MUST also refresh aria-label.
    setLocale('zh-TW');
    card.show({
      requestId: 'req-loc',
      taskId: 'task-loc',
      kind: 'write',
      toolName: 'http_request',
      title: 'Confirm write',
      detail: 'POST /items',
      targetUrl: 'https://example.com/items',
      argumentsPreview: '{"ok":true}',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    expect(root.getAttribute('aria-label')).toBe('確認動作');
    expect(root.textContent).toContain('不允許');
    expect(root.textContent).toContain('允許');
    expect(root.textContent).toContain('目標網址');

    // Switch live to English while visible -> ASCII apostrophe normalized ("Don't allow", zero \u2019).
    setLocale('en');
    card.updateLabels();
    expect(root.getAttribute('aria-label')).toBe('Confirm action');
    const declineBtn = root.querySelector<HTMLButtonElement>('.wk-btn-danger');
    const allowBtn = root.querySelector<HTMLButtonElement>('.wk-btn-primary');
    expect(declineBtn?.textContent).toBe("Don't allow");
    expect(declineBtn?.textContent).not.toContain('\u2019');
    expect(allowBtn?.textContent).toBe('Allow');

    card.hide();
    void win.close();
  });
});

describe('M6b modal <dialog> native Escape dismissal & dispose() cleanup ([CHAL8-1])', () => {
  it('clears DOM children on native Escape dismissal across all 6 modals, leaves zero zh-CN leaks after switching to zh-TW, re-opens cleanly in zh-TW, and removes listeners on dispose()', () => {
    setLocale('zh-CN');
    const win = new Window();
    win.document.write(
      '<!DOCTYPE html><html><body>'
        + '<dialog id="d-consent"></dialog>'
        + '<dialog id="d-script"></dialog>'
        + '<dialog id="d-report"></dialog>'
        + '<dialog id="d-wire"></dialog>'
        + '<dialog id="d-trial"></dialog>'
        + '<dialog id="d-export"></dialog>'
        + '</body></html>'
    );
    const doc = win.document as unknown as Document;

    const consentEl = doc.getElementById('d-consent') as HTMLDialogElement;
    const scriptEl = doc.getElementById('d-script') as HTMLDialogElement;
    const reportEl = doc.getElementById('d-report') as HTMLDialogElement;
    const wireEl = doc.getElementById('d-wire') as HTMLDialogElement;
    const trialEl = doc.getElementById('d-trial') as HTMLDialogElement;
    const exportEl = doc.getElementById('d-export') as HTMLDialogElement;

    const onConsentResolve = vi.fn();
    const onScriptDecision = vi.fn();
    const onRunTrial = vi.fn(async () => ({
      ok: true,
      host: 'shop.example',
      tool: 'site.lookup_order',
      durationMs: 12,
      resultBytes: 16,
      parsed: { ok: true },
      audited: true
    }));
    const onConfirmExport = vi.fn();

    const consent = mountConsentDialog(consentEl, { onResolve: onConsentResolve });
    const scriptSheet = mountScriptReviewSheet(scriptEl, { onDecision: onScriptDecision });
    const report = mountReportDialog(reportEl);
    const wire = mountDeveloperWireModal(wireEl);
    const trial = mountToolTrialDialog(trialEl, { onRunTrial });
    const taskExport = mountTaskExportDialog(exportEl, { onConfirmExport });

    const sampleTool = {
      prefixedName: 'site.lookup_order',
      name: 'lookup_order',
      source: 'site' as const,
      trust: 'untrusted_page' as const,
      ownerId: null,
      description: 'Lookup order',
      annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false },
      schemaCoverage: 'checked' as const,
      trialSkeleton: { orderId: '' },
      warnsBeforeTrial: true
    };
    const sampleReport = {
      feature: 'agent_answer' as const,
      siteUrl: 'https://example.com',
      pageTitle: 'Example',
      pageUrl: 'https://example.com/p',
      model: 'gpt-4o-mini',
      text: 'Sample answer'
    };
    const sampleWire = [
      {
        url: 'https://api.openai.com/v1/chat/completions',
        method: 'POST',
        requestHeaders: { Authorization: 'Bearer sk-secret' },
        requestBody: '{"prompt":"hi"}',
        status: 200,
        responseHeaders: {},
        responseBody: '{"ok":true}',
        durationMs: 42,
        timestamp: '2026-01-01T00:00:00.000Z'
      }
    ];
    const sampleApproval: ScriptApprovalRequest = {
      requestId: 'apr-1',
      taskId: 't-1',
      mode: 'save',
      name: 'Site Cleaner',
      matchRules: ['https://example.com/*'],
      grants: [],
      connectHosts: [],
      unsupportedGrants: [],
      provides: [],
      js: 'console.log(1);',
      css: ''
    };

    const simulateNativeEscape = (dialog: HTMLDialogElement): void => {
      let closeEventFired = false;
      const trackClose = (): void => {
        closeEventFired = true;
      };
      dialog.addEventListener('close', trackClose);
      const cancelEvt = new win.Event('cancel', { cancelable: true }) as unknown as Event;
      const notPrevented = dialog.dispatchEvent(cancelEvt);
      if (notPrevented) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
        if (!closeEventFired) {
          dialog.dispatchEvent(new win.Event('close') as unknown as Event);
        }
      }
      dialog.removeEventListener('close', trackClose);
    };

    const collectBodyAndAttrs = (): string => {
      const parts: string[] = [doc.body.textContent ?? ''];
      for (const el of doc.body.querySelectorAll('[aria-label], [title], [placeholder]')) {
        for (const attr of ['aria-label', 'title', 'placeholder']) {
          const val = el.getAttribute(attr);
          if (val) {
            parts.push(val);
          }
        }
      }
      return parts.join('\n');
    };

    // 1. Open all 6 modals in zh-CN
    consent.show({ requestId: 'c-esc', providerId: 'openai' });
    scriptSheet.showApproval(sampleApproval);
    report.open(sampleReport);
    wire.open(sampleWire);
    trial.open(sampleTool);
    taskExport.open('task-esc-1');

    const allDialogs = [consentEl, scriptEl, reportEl, wireEl, trialEl, exportEl];
    for (const dlg of allDialogs) {
      expect(dlg.childNodes.length).toBeGreaterThan(0);
    }

    // 2. Dismiss every modal via native <dialog> Escape (cancel -> native close / 'close' event)
    for (const dlg of allDialogs) {
      simulateNativeEscape(dlg);
    }

    // 3. Switch locale zh-CN -> zh-TW and assert 0 child nodes + 0 Simplified Chinese leaks
    setLocale('zh-TW');
    for (const dlg of allDialogs) {
      expect(dlg.open).toBe(false);
      expect(dlg.hasAttribute('open')).toBe(false);
      expect(dlg.returnValue).toBe('');
      expect(dlg.childNodes.length).toBe(0);
    }
    const leakedSurface = collectBodyAndAttrs();
    for (const forbidden of ['导出', '关闭', '密钥']) {
      expect(leakedSurface).not.toContain(forbidden);
    }
    expect(onConsentResolve).toHaveBeenCalledTimes(1);
    expect(onScriptDecision).toHaveBeenCalledTimes(1);
    expect(onConfirmExport).not.toHaveBeenCalled();

    // 4. Re-open all 6 modals in zh-TW and verify clean zh-TW rendering (zero zh-CN leaks)
    consent.show({ requestId: 'c-tw', providerId: 'openai' });
    scriptSheet.showApproval({ ...sampleApproval, requestId: 'apr-2' });
    report.open(sampleReport);
    wire.open(sampleWire);
    trial.open(sampleTool);
    taskExport.open('task-esc-2');

    for (const dlg of allDialogs) {
      expect(dlg.childNodes.length).toBeGreaterThan(0);
    }
    const reopenedSurface = collectBodyAndAttrs();
    expect(reopenedSurface).toContain('關閉');
    expect(reopenedSurface).toContain('匯出');
    for (const forbidden of ['导出', '关闭', '密钥']) {
      expect(reopenedSurface).not.toContain(forbidden);
    }

    // Verify a late queued 'close' event arriving after synchronous re-open does NOT wipe active open content
    for (const dlg of [reportEl, wireEl, trialEl, exportEl]) {
      const countBefore = dlg.childNodes.length;
      dlg.dispatchEvent(new win.Event('close') as unknown as Event);
      expect(dlg.childNodes.length).toBe(countBefore);
    }

    // 5. Verify dispose() closes & clears the 4 native-close dialogs and removes listeners cleanly
    report.dispose();
    wire.dispose();
    trial.dispose();
    taskExport.dispose();

    for (const dlg of [reportEl, wireEl, trialEl, exportEl]) {
      expect(dlg.open).toBe(false);
      expect(dlg.hasAttribute('open')).toBe(false);
      expect(dlg.childNodes.length).toBe(0);
    }

    consent.close();
    consent.dispose();
    scriptSheet.close();
    scriptSheet.dispose();
    expect(consentEl.childNodes.length).toBe(0);
    expect(scriptEl.childNodes.length).toBe(0);

    // After dispose(), dispatching 'close' on the 4 modals must NOT trigger any removed listener
    for (const dlg of [reportEl, wireEl, trialEl, exportEl]) {
      const marker = doc.createElement('span');
      marker.textContent = 'post-dispose-marker';
      dlg.appendChild(marker);
      dlg.dispatchEvent(new win.Event('close') as unknown as Event);
      expect(dlg.childNodes.length).toBe(1);
      expect(dlg.textContent).toBe('post-dispose-marker');
    }

    void win.close();
  });
});

describe('ConfirmationCard stale handlers', () => {
  it('ignores a click on the buttons of an earlier card once a newer card is showing', () => {
    const { win, doc } = makeDoc();
    const root = doc.getElementById('root') as HTMLElement;
    const onResolve = vi.fn();
    const card = mountConfirmationCard(root, { onResolve });
    const request = (requestId: string) => ({
      requestId,
      taskId: 't-1',
      kind: 'write' as const,
      toolName: 'click',
      title: 'Click',
      detail: '',
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    card.show(request('req-a'));
    const staleAllow = root.querySelector<HTMLButtonElement>('.wk-btn-primary') as HTMLButtonElement;
    card.show(request('req-b'));
    staleAllow.click();
    expect(onResolve).not.toHaveBeenCalled();
    expect(card.getCurrentRequestId()).toBe('req-b');
    root.querySelector<HTMLButtonElement>('.wk-btn-primary')?.click();
    expect(onResolve).toHaveBeenCalledWith('req-b', true);
    void win.close();
  });
});
