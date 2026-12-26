import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale, t } from '@/shared/locales/i18n';
import {
  DEFAULT_LOCAL_CONSENT_STATE,
  DEFAULT_LOCAL_FLAGS_STATE,
  DEFAULT_SYNC_GENERAL_CONFIG,
  DEFAULT_SYNC_ROLES_CONFIG,
  DEFAULT_SYNC_SAFETY_CONFIG,
  DEFAULT_SYNC_VOICE_CONFIG,
  type PublicConfigSnapshot
} from '@/shared/types/config';
import type { AgentTaskStepRecord, PageContext, StoredTaskRecord } from '@/shared/types/agent';
import type { UserScriptRecord } from '@/shared/types/scripts';
import { createComposer } from '@/sidepanel/components/Composer';
import { isAgentConfigAvailable, mountGoldRing } from '@/sidepanel/components/GoldRing';
import { isAllowedHref, isNearBottom, MarkdownScheduler, neutralizeRawHtml, renderSafeMarkdown } from '@/sidepanel/components/markdown';
import {
  createAnswerCardElement,
  createForumListingCardElement,
  createScriptCardElement,
  createSummaryCardElement,
  extractForumListingItems,
  extractSummaryCardData,
  findExportToolResultForStep
} from '@/sidepanel/components/ResultCards';
import { computeSuggestions, mountSuggestionRow } from '@/sidepanel/components/SuggestionRow';
import { createToolRowElement } from '@/sidepanel/components/ToolRow';
import { mountUndoToast, UNDO_WINDOW_MS, UndoSlot } from '@/sidepanel/components/UndoToast';
import { parseTargetTabId, type SidePanelChromeApiLike } from '@/sidepanel/rpc';
import { initSidePanel } from '@/sidepanel/sidepanel';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..', '..');
const SIDEPANEL_HTML = readFileSync(resolve(EXTENSION_ROOT, 'src', 'sidepanel', 'sidepanel.html'), 'utf8');
const SIDEPANEL_CSS = readFileSync(resolve(EXTENSION_ROOT, 'src', 'sidepanel', 'sidepanel.css'), 'utf8');

function createDoc(html: string = SIDEPANEL_HTML): { win: Window; doc: Document } {
  const win = new Window();
  win.document.write(html);
  return { win, doc: win.document as unknown as Document };
}

function makeConfig(overrides: Partial<PublicConfigSnapshot> = {}): PublicConfigSnapshot {
  return {
    general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1, ...overrides.general },
    roles: {
      ...DEFAULT_SYNC_ROLES_CONFIG,
      agent: { providerId: 'openai', modelId: 'gpt-4o-mini' },
      ...overrides.roles
    },
    safety: { ...DEFAULT_SYNC_SAFETY_CONFIG, ...overrides.safety },
    voice: { ...DEFAULT_SYNC_VOICE_CONFIG, ...overrides.voice },
    consent: { ...DEFAULT_LOCAL_CONSENT_STATE, ...overrides.consent },
    flags: { ...DEFAULT_LOCAL_FLAGS_STATE, onboardingCompleted: true, ...overrides.flags },
    providers:
      overrides.providers !== undefined
        ? overrides.providers
        : {
            openai: { hasApiKey: true }
          }
  };
}

function makeScript(overrides: Partial<UserScriptRecord> = {}): UserScriptRecord {
  return {
    id: overrides.id ?? 'script-1',
    worldId: overrides.worldId ?? 'wk_world_1',
    name: overrides.name ?? 'Dark Reader',
    matchRules: overrides.matchRules ?? ['https://example.com/*'],
    js: overrides.js ?? 'console.log("ok");',
    css: overrides.css ?? '',
    injectionTime: overrides.injectionTime ?? 'document-end',
    environment: overrides.environment ?? 'isolated',
    enabled: overrides.enabled ?? true,
    consecutiveLoadErrors: overrides.consecutiveLoadErrors ?? 0,
    source: overrides.source ?? { kind: 'agent' },
    version: overrides.version ?? 2,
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

describe('M6b Side Panel HTML, CSS & ?tabId contracts', () => {
  it('preserves #status, single 120x120 mascot, zero sparkle emoji, and strict CSS invariants', () => {
    const { win, doc } = createDoc();
    expect(doc.documentElement.getAttribute('data-surface')).toBe('sidepanel');
    expect(doc.querySelector('[data-testid="sidepanel-root"]')).not.toBeNull();
    expect(doc.querySelector('[data-testid="conversation-list"] #status')?.textContent).toBe('Ready.');

    const mascots = doc.querySelectorAll('img[src*="brand/"], [data-mascot]');
    expect(mascots.length).toBe(1);
    const mascotImg = mascots[0] as HTMLImageElement;
    expect(Number(mascotImg.getAttribute('width'))).toBeGreaterThanOrEqual(40);
    expect(Number(mascotImg.getAttribute('height'))).toBeGreaterThanOrEqual(40);
    expect(SIDEPANEL_HTML).not.toContain('✨');
    expect(SIDEPANEL_CSS).not.toMatch(/(linear|radial|conic)-gradient\s*\(/i);
    expect(SIDEPANEL_CSS).not.toMatch(/pico(\.min)?\.css/i);
    expect(SIDEPANEL_CSS).not.toMatch(/0\.01ms/i);
    expect(SIDEPANEL_CSS).toMatch(/dialog\.wk-dialog\s*\{[\s\S]*background-color:\s*var\(--surface\)/);
    expect(SIDEPANEL_CSS).toMatch(/\[popover\]\s*\{[\s\S]*background-color:\s*var\(--surface\)/);
    expect(SIDEPANEL_CSS).not.toContain('.wk-this-page-popover:not([hidden])');
    expect(SIDEPANEL_CSS).toContain('.wk-this-page-popover[data-fallback-open="true"]');
    expect(SIDEPANEL_CSS).toContain('.wk-overflow-menu[data-fallback-open="true"]');
    void win.close();
  });

  it('parses strictly positive integer ?tabId= values and rejects invalid/negative/float values', () => {
    expect(parseTargetTabId('?tabId=42')).toBe(42);
    expect(parseTargetTabId('?theme=dark&tabId=105')).toBe(105);
    expect(parseTargetTabId('?tabId=0')).toBeUndefined();
    expect(parseTargetTabId('?tabId=-5')).toBeUndefined();
    expect(parseTargetTabId('?tabId=notanumber')).toBeUndefined();
    expect(parseTargetTabId('?tabId=3.14')).toBeUndefined();
    expect(parseTargetTabId('')).toBeUndefined();
  });
});

describe('M6b Safe Markdown sanitizer, citations & rAF scheduler', () => {
  it('strips XSS payloads (<script>, <iframe>, img[onerror], javascript:, data:, vbscript:) and hardens external links', () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body><div id="out"></div></body></html>');
    const out = doc.getElementById('out') as HTMLElement;

    const payload = [
      '# Safe Heading',
      '<script>window.__xss = 1;</script>',
      '<iframe src="https://evil.test"></iframe>',
      '<img src=x onerror="window.__xss=2">',
      '<a href="javascript:alert(1)" onclick="alert(2)">Bad JS Link</a>',
      '<a href="data:text/html,<script>alert(1)</script>">Bad Data Link</a>',
      '<a href="vbscript:msgbox(1)">Bad VB Link</a>',
      '[Good Link](https://example.com/path) and [UpperHTTPS](HTTPS://example.com/upper) and [MixedHttp](Http://example.com/mixed) and citation [S1] and #2'
    ].join('\n\n');

    const clickedRefs: Array<{ label: string; index: number }> = [];
    renderSafeMarkdown(out, payload, {
      onCitationClick: ref => clickedRefs.push({ label: ref.label, index: ref.index })
    });

    expect(out.querySelector('script')).toBeNull();
    expect(out.querySelector('iframe')).toBeNull();
    expect(out.querySelector('img')).toBeNull();
    expect(out.querySelector('[onerror]')).toBeNull();
    expect(out.querySelector('[onclick]')).toBeNull();
    expect(out.innerHTML).not.toMatch(/javascript:|vbscript:|data:text\/html/i);

    const links = Array.from(out.querySelectorAll('a'));
    for (const label of ['Good Link', 'UpperHTTPS', 'MixedHttp']) {
      const link = links.find(a => a.textContent === label);
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    }
    const goodLink = links.find(a => a.textContent === 'Good Link');
    expect(goodLink?.getAttribute('href')).toBe('https://example.com/path');

    const chips = out.querySelectorAll<HTMLButtonElement>('.wk-citation-chip');
    expect(chips.length).toBe(2);
    chips[0]?.click();
    chips[1]?.click();
    expect(clickedRefs).toEqual([
      { label: '[S1]', index: 1 },
      { label: '#2', index: 2 }
    ]);

    expect(isAllowedHref('https://example.com')).toBe(true);
    expect(isAllowedHref('http://localhost:8080')).toBe(true);
    expect(isAllowedHref('mailto:test@example.com')).toBe(true);
    expect(isAllowedHref('#section-1')).toBe(true);
    expect(isAllowedHref('javascript:alert(1)')).toBe(false);
    expect(isAllowedHref('//evil.com/x')).toBe(false);
    expect(isAllowedHref('data:image/svg+xml,<svg/>')).toBe(false);

    void win.close();
  });

  it('renders disallowed raw HTML as literal text and never hands event-handler attributes to the HTML parser', () => {
    const payload = '<img src=x onerror="window.__xss=2"><script>window.__xss=3</script><p onclick="x()">Safe reply</p>';
    const neutralized = neutralizeRawHtml(payload);
    expect(neutralized).not.toMatch(/<img|<script|<p [^>]/i);
    expect(neutralized).toContain('<p>Safe reply</p>');
    expect(neutralizeRawHtml('<a href="https://example.com/?a=1&amp;b=2" onclick="x()" title="T">L</a>')).toBe(
      '<a href="https://example.com/?a=1&amp;b=2" title="T">L</a>'
    );
    expect(neutralizeRawHtml('<a href="data:text/html,<script>alert(1)</script>">D</a>')).toBe(
      '<a href="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;">D</a>'
    );

    const { win, doc } = createDoc('<!DOCTYPE html><html><body><div id="out"></div></body></html>');
    const out = doc.getElementById('out') as HTMLElement;
    renderSafeMarkdown(out, `${payload}\n\nInline <img src=y onerror="alert(1)"> text`);
    expect(out.querySelector('img, script, [onerror], [onclick]')).toBeNull();
    expect(out.textContent).toContain('<img src=x onerror="window.__xss=2">');
    expect(out.textContent).toContain('<script>window.__xss=3</script>');
    expect(out.textContent).toContain('Safe reply');
    expect(out.textContent).toContain('Inline <img src=y onerror="alert(1)"> text');
    void win.close();
  });

  it('canonicalizes WHATWG special-scheme http/https links without // and enforces target="_blank" rel="noopener noreferrer"', () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body><div id="out"></div></body></html>');
    const out = doc.getElementById('out') as HTMLElement;

    const payload = [
      '<a href="https:evil.example/a">NoSlash</a>',
      '<a href="HTTP:/evil.example/b">SingleSlash</a>',
      '<a href="https:\\evil.example/c">Backslash</a>',
      '<a href="#local-anchor">Anchor</a>',
      '<a href="mailto:help@example.com">Mail</a>'
    ].join('\n\n');

    renderSafeMarkdown(out, payload);

    const links = Array.from(out.querySelectorAll('a'));
    const expectedExternal: ReadonlyArray<{ label: string; canonicalHref: string }> = [
      { label: 'NoSlash', canonicalHref: 'https://evil.example/a' },
      { label: 'SingleSlash', canonicalHref: 'http://evil.example/b' },
      { label: 'Backslash', canonicalHref: 'https://evil.example/c' }
    ];

    for (const item of expectedExternal) {
      const link = links.find(a => a.textContent === item.label);
      expect(link).toBeDefined();
      expect(link?.getAttribute('href')).toBe(item.canonicalHref);
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    }

    const anchor = links.find(a => a.textContent === 'Anchor');
    expect(anchor?.getAttribute('href')).toBe('#local-anchor');
    expect(anchor?.getAttribute('target')).toBeNull();
    expect(anchor?.getAttribute('rel')).toBeNull();

    const mail = links.find(a => a.textContent === 'Mail');
    expect(mail?.getAttribute('href')).toBe('mailto:help@example.com');
    expect(mail?.getAttribute('target')).toBeNull();
    expect(mail?.getAttribute('rel')).toBeNull();

    void win.close();
  });

  it('batches streaming deltas via MarkdownScheduler to 1 render per animation frame', () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body><div id="scroll"><div id="target"></div></div></body></html>');
    const scrollEl = doc.getElementById('scroll') as HTMLElement;
    const target = doc.getElementById('target') as HTMLElement;

    const queued: Array<() => void> = [];
    const scheduler = new MarkdownScheduler({
      scrollContainer: scrollEl,
      requestFrame: cb => {
        queued.push(cb);
        return queued.length;
      },
      cancelFrame: () => {}
    });

    scheduler.schedule(target, 'Hello');
    scheduler.schedule(target, 'Hello **world**');
    expect(queued.length).toBe(1);
    expect(target.textContent).toBe('');

    queued[0]?.();
    expect(target.querySelector('strong')?.textContent).toBe('world');
    expect(isNearBottom(scrollEl)).toBe(true);

    scheduler.dispose();
    void win.close();
  });
});

describe('M6b GoldRing, Composer, SuggestionRow, ToolRow, ResultCards & UndoToast', () => {
  it('handles all 6 GoldRing states and treats local providers as available without API key', () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body><span id="ring"></span></body></html>');
    const ringEl = doc.getElementById('ring') as HTMLElement;
    const ring = mountGoldRing(ringEl);

    for (const st of ['idle', 'working', 'needsYou', 'done', 'failed', 'unavailable'] as const) {
      ring.setState(st, { panelVisible: false, reduceMotion: false });
      expect(ringEl.dataset.state).toBe(st);
    }

    ring.setState('working', { panelVisible: false, reduceMotion: false });
    expect(ringEl.dataset.motion).toBe('turning');

    ring.setState('working', { panelVisible: false, reduceMotion: true });
    expect(ringEl.dataset.motion).toBe('still');

    expect(isAgentConfigAvailable(makeConfig({ roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: null } }))).toBe(false);
    expect(
      isAgentConfigAvailable(
        makeConfig({ roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: { providerId: 'openai', modelId: 'gpt-4o-mini' } }, providers: {} })
      )
    ).toBe(false);
    expect(
      isAgentConfigAvailable(
        makeConfig({ roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: { providerId: 'ollama', modelId: 'llama3.2' } }, providers: {} })
      )
    ).toBe(true);
    expect(
      isAgentConfigAvailable(
        makeConfig({ roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: { providerId: 'lmstudio', modelId: 'local' } }, providers: {} })
      )
    ).toBe(true);

    ring.dispose();
    void win.close();
  });

  it('enforces IME-safe Enter, whitespace no-op, synchronous double-submit lock, and Stop visibility in Composer', async () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body><div id="host"></div></body></html>');
    const host = doc.getElementById('host') as HTMLElement;

    let resolveSubmit!: () => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>(resolvePromise => {
          resolveSubmit = resolvePromise;
        })
    );
    const onStop = vi.fn();
    const onMicClick = vi.fn();

    const composer = createComposer(host, { onSubmit, onStop, onMicClick });
    expect(composer.stopButton.hidden).toBe(true);

    // Whitespace-only is strict no-op
    composer.setValue('   \n\t  ');
    composer.sendButton.click();
    expect(onSubmit).not.toHaveBeenCalled();

    // IME composing Enter MUST NOT submit
    composer.setValue('你好');
    const composingEv = new win.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
    composer.input.dispatchEvent(composingEv as unknown as KeyboardEvent);
    expect(onSubmit).not.toHaveBeenCalled();

    // Safari keyCode 229 Enter MUST NOT submit
    const kc229Ev = new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(kc229Ev, 'keyCode', { value: 229 });
    composer.input.dispatchEvent(kc229Ev as unknown as KeyboardEvent);
    expect(onSubmit).not.toHaveBeenCalled();

    // Rapid double-submit triggers ONLY 1 submission synchronously before await
    composer.sendButton.click();
    composer.sendButton.click();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('你好');
    expect(composer.isSubmitting()).toBe(true);

    composer.setWorking(true);
    expect(composer.stopButton.hidden).toBe(false);
    expect(composer.sendButton.hidden).toBe(true);

    composer.stopButton.click();
    expect(onStop).toHaveBeenCalledTimes(1);

    resolveSubmit();
    composer.setWorking(false);
    expect(composer.stopButton.hidden).toBe(true);
    expect(composer.sendButton.hidden).toBe(false);

    composer.dispose();
    void win.close();
  });

  it('computes context-aware SuggestionRow chips (broken script, forum topic, ordinary page) with prefix vs direct behavior', () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body><section id="row"></section></body></html>');
    const rowEl = doc.getElementById('row') as HTMLElement;
    const filled: string[] = [];
    const submitted: Array<{ prompt: string; repairScriptId?: string }> = [];

    const row = mountSuggestionRow(rowEl, {
      onFillComposer: text => filled.push(text),
      onSubmitPrompt: (prompt, opts) => submitted.push({ prompt, repairScriptId: opts?.repairScriptId })
    });

    // Ordinary page: no "Follow this discussion", 1-4 enabled chips
    const ordinaryCtx: PageContext & { adapter: null } = {
      url: 'https://example.com/article',
      title: 'Article',
      host: 'example.com',
      kind: 'ordinaryPage',
      adapter: null
    };
    row.update(ordinaryCtx, []);
    const ordinaryBtns = Array.from(rowEl.querySelectorAll('button'));
    expect(ordinaryBtns.length).toBeGreaterThanOrEqual(1);
    expect(ordinaryBtns.length).toBeLessThanOrEqual(4);
    expect(ordinaryBtns.every(b => !b.disabled)).toBe(true);
    expect(ordinaryBtns.some(b => /follow this discussion/i.test(b.textContent ?? ''))).toBe(false);

    // Forum topic page: summarize / follow / search… (ellipsis fills, direct submits)
    const forumCtx: PageContext & { adapter: 'discourse' } = {
      url: 'https://forum.example.com/t/caching/42',
      title: 'Caching Topic',
      host: 'forum.example.com',
      kind: 'forumThread',
      siteId: 'discourse',
      adapter: 'discourse',
      topicId: '42',
      isFollowing: false
    };
    row.update(forumCtx, []);
    const forumBtns = Array.from(rowEl.querySelectorAll('button'));
    const searchBtn = forumBtns.find(b => /search/i.test(b.textContent ?? ''));
    expect(searchBtn?.textContent).toMatch(/…$/);
    searchBtn?.click();
    expect(filled.length).toBe(1);
    expect(submitted.length).toBe(0);

    const summarizeBtn = forumBtns.find(b => /summarize/i.test(b.textContent ?? ''));
    summarizeBtn?.click();
    expect(submitted.length).toBe(1);

    // Broken script priority: script error produces /looks broken/i chip, service-only error does NOT
    const serviceOnlyScript = makeScript({
      id: 'svc',
      matchRules: ['https://example.com/*'],
      errors: [{ scriptId: 'svc', scriptName: 'Svc', kind: 'service', message: '500', afterLoad: true, occurredAt: '', count: 1 }]
    });
    expect(computeSuggestions(ordinaryCtx, [serviceOnlyScript]).some(c => /looks broken/i.test(c.label))).toBe(false);

    const brokenScript = makeScript({
      id: 'brk',
      matchRules: ['https://example.com/*'],
      errors: [{ scriptId: 'brk', scriptName: 'Brk', kind: 'script', message: 'TypeError', afterLoad: true, occurredAt: '', count: 1 }]
    });
    row.update(ordinaryCtx, [brokenScript]);
    const fixChip = Array.from(rowEl.querySelectorAll('button')).find(b => /looks broken/i.test(b.textContent ?? ''));
    expect(fixChip).toBeDefined();
    fixChip?.click();
    expect(submitted[submitted.length - 1]?.repairScriptId).toBe('brk');

    // Hidden while working
    row.setWorking(true);
    expect(rowEl.hidden).toBe(true);

    void win.close();
  });

  it('strictly gates raw tool code names and ms durations in ToolRow by Developer Mode', () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body></body></html>');
    const step: AgentTaskStepRecord = {
      stepNumber: 1,
      toolCallId: 'tc-1',
      toolName: 'read_page',
      argumentsJson: '{"mode":"structure"}',
      resultSummary: 'Captured main article text (read_page in 142 ms)',
      isError: false,
      truncated: false,
      durationMs: 142,
      startedAt: '2026-01-01T00:00:00.000Z'
    };

    const nonDevRow = createToolRowElement(step, { developerMode: false }, doc);
    expect(nonDevRow.getAttribute('data-testid')).toBe('tool-row');
    expect(nonDevRow.textContent).toContain('Read page');
    expect(nonDevRow.textContent).not.toContain('read_page');
    expect(nonDevRow.textContent).not.toMatch(/\d+\s*ms/);

    const devRow = createToolRowElement(step, { developerMode: true }, doc);
    expect(devRow.textContent).toContain('read_page');
    expect(devRow.textContent).toMatch(/142\s*ms/);

    // Dev Mode OFF also strips OTHER known snake_case tool names referenced in resultSummary
    const crossToolStep: AgentTaskStepRecord = {
      ...step,
      toolName: 'http_request',
      resultSummary: 'Fetched data via http_request and read_page helper after run_js in 55 ms'
    };
    const crossNonDev = createToolRowElement(crossToolStep, { developerMode: false }, doc);
    expect(crossNonDev.textContent).not.toContain('http_request');
    expect(crossNonDev.textContent).not.toContain('read_page');
    expect(crossNonDev.textContent).not.toContain('run_js');
    expect(crossNonDev.textContent).not.toMatch(/\d+\s*ms/);

    void win.close();
  });

  it('renders SummaryCard, AnswerCard (with Dev Mode cache usage), ForumListingCard, and ScriptCard with rollback', () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body></body></html>');

    const summaryCard = createSummaryCardElement(
      {
        title: 'Caching Discussion',
        summaryMarkdown: 'Key points from #1 and #2.',
        sources: [{ title: 'Post 1', url: 'https://forum.example.com/t/1', postNumber: 1 }],
        reportTarget: {
          feature: 'summary',
          siteUrl: 'https://forum.example.com',
          pageTitle: 'Caching Discussion',
          model: 'gpt-4o-mini',
          text: 'Key points from #1 and #2.'
        },
        onReport: vi.fn()
      },
      doc
    );
    expect(summaryCard.textContent).toContain('Caching Discussion');
    expect(summaryCard.querySelectorAll('.wk-citation-chip').length).toBe(2);
    expect(summaryCard.querySelector('button[aria-label="Report this summary"]')).not.toBeNull();

    const answerCard = createAnswerCardElement(
      {
        answer: 'Answer with [S1] citation.',
        sources: [{ title: 'Source One', url: 'https://example.com/doc' }],
        usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 96, cacheWriteTokens: 48 },
        developerMode: true,
        reportTarget: {
          feature: 'agent_answer',
          siteUrl: 'https://example.com',
          pageTitle: 'Doc',
          model: 'gpt-4o-mini',
          text: 'Answer with [S1] citation.'
        },
        onReport: vi.fn()
      },
      doc
    );
    expect(answerCard.querySelector('a[href="https://example.com/doc"]')).not.toBeNull();
    expect(answerCard.textContent).toContain('96');
    expect(answerCard.textContent).toContain('48');

    const items = extractForumListingItems({
      stepNumber: 1,
      toolCallId: 'c1',
      toolName: 'list_latest',
      argumentsJson: '{}',
      resultSummary: JSON.stringify({
        items: [{ title: 'Mock Discourse Discussion on Caching', url: 'https://forum.example.com/t/10' }]
      }),
      isError: false,
      truncated: false,
      startedAt: ''
    });
    const forumCard = createForumListingCardElement('Latest', items, doc);
    expect(forumCard?.textContent).toContain('Mock Discourse Discussion on Caching');

    // Real backend exportTrace extraction for ForumListingCard & SummaryCard (and bare count rejection)
    const bareStep: AgentTaskStepRecord = {
      stepNumber: 1,
      toolCallId: 'call-list',
      toolName: 'list_latest',
      argumentsJson: '{}',
      resultSummary: '2 threads',
      isError: false,
      truncated: false,
      startedAt: ''
    };
    expect(extractForumListingItems(bareStep, null)).toEqual([]);

    const trace = {
      turns: [
        {
          turn: 1,
          tool_results: [
            {
              callId: 'call-list',
              name: 'list_latest',
              arguments: {},
              output: '- id 10: Mock Discourse Discussion on Caching — 5 posts — https://forum.example.com/t/10',
              isError: false,
              wasTruncated: false,
              totalCharacterCount: 90,
              resultSummary: '2 threads',
              images: [],
              shape: {
                kind: 'list' as const,
                list: {
                  items: [
                    { title: 'Mock Discourse Discussion on Caching', url: 'https://forum.example.com/t/10', postsCount: 5 },
                    { title: 'MV3 User Scripts Isolation Tips', url: 'https://forum.example.com/t/11', postsCount: 3 }
                  ]
                }
              }
            },
            {
              callId: 'call-sum',
              name: 'summarize_topic',
              arguments: { topic_id: '10' },
              output:
                'Summary of Mock Discourse Discussion on Caching (https://forum.example.com/t/10), 5 posts:\n\n- Cache headers matter #1\n- Revalidate safely #2',
              isError: false,
              wasTruncated: false,
              totalCharacterCount: 150,
              resultSummary: 'Mock Discourse Discussion on Caching',
              images: [],
              shape: {
                kind: 'thread' as const,
                thread: {
                  title: 'Mock Discourse Discussion on Caching',
                  url: 'https://forum.example.com/t/10',
                  posts: [],
                  totalPosts: 5
                }
              }
            }
          ]
        }
      ]
    };

    const listToolRes = findExportToolResultForStep(trace, bareStep);
    const tracedItems = extractForumListingItems(bareStep, listToolRes);
    expect(tracedItems.map(i => i.title)).toEqual(['Mock Discourse Discussion on Caching', 'MV3 User Scripts Isolation Tips']);

    const sumStep: AgentTaskStepRecord = {
      stepNumber: 2,
      toolCallId: 'call-sum',
      toolName: 'summarize_topic',
      argumentsJson: '{"topic_id":"10"}',
      resultSummary: 'Mock Discourse Discussion on Caching',
      isError: false,
      truncated: false,
      startedAt: ''
    };
    const sumToolRes = findExportToolResultForStep(trace, sumStep);
    const sumData = extractSummaryCardData(
      sumStep,
      { summary: { pageTitle: 'Fallback Title' } as StoredTaskRecord['summary'] },
      sumToolRes
    );
    expect(sumData).toEqual({
      title: 'Mock Discourse Discussion on Caching',
      summaryMarkdown: '- Cache headers matter #1\n- Revalidate safely #2'
    });

    const onRollback = vi.fn();
    const scriptCard = createScriptCardElement(
      {
        script: makeScript({ id: 'sc-9', name: 'Fix Header', version: 2 }),
        rollbackTargetVersion: 1,
        onRollback
      },
      doc
    );
    const undoBtn = Array.from(scriptCard.querySelectorAll('button')).find(b => /undo/i.test(b.textContent ?? ''));
    undoBtn?.click();
    expect(onRollback).toHaveBeenCalledWith('sc-9', 1);

    void win.close();
  });

  it('implements 8,000ms UndoToast with pause/resume, expiry commit, and Ctrl/Cmd+Z ignoring text inputs', () => {
    let nowMs = 1_000;
    const timerBox: { fn: (() => void) | null; delay: number } = { fn: null, delay: 0 };

    const slot = new UndoSlot({
      now: () => nowMs,
      setTimeout: (fn, ms) => {
        timerBox.fn = fn;
        timerBox.delay = ms;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {
        timerBox.fn = null;
      }
    });

    const onUndo = vi.fn();
    const onExpire = vi.fn();
    slot.offer({ message: 'Deleted', onUndo, onExpire });
    expect(timerBox.delay).toBe(UNDO_WINDOW_MS);
    expect(slot.getState()).toBe('pending');

    // Pause after 3s -> 5s remaining
    nowMs += 3_000;
    slot.pause();
    expect(slot.getState()).toBe('paused');
    expect(slot.getRemainingMs()).toBe(5_000);

    // Resume schedules remaining 5,000ms
    nowMs += 10_000;
    slot.resume();
    expect(slot.getState()).toBe('pending');
    expect(timerBox.delay).toBe(5_000);

    // Expire fires onExpire
    timerBox.fn?.();
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(onUndo).not.toHaveBeenCalled();

    // DOM UndoToast Ctrl/Cmd+Z ignores textarea and triggers outside input
    const { win, doc } = createDoc('<!DOCTYPE html><html><body><textarea id="ta"></textarea><div id="toast"></div></body></html>');
    const toastEl = doc.getElementById('toast') as HTMLElement;
    const ta = doc.getElementById('ta') as HTMLTextAreaElement;
    const toast = mountUndoToast(toastEl);
    const undoCb = vi.fn();
    toast.offer({ message: 'Removed script', onUndo: undoCb });
    expect(toastEl.hidden).toBe(false);
    expect(toastEl.getAttribute('role')).toBe('status');
    expect(toastEl.getAttribute('data-toast')).toBe('undo');

    // Ctrl+Z inside textarea is ignored
    const inTextareaEv = new win.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    ta.dispatchEvent(inTextareaEv as unknown as KeyboardEvent);
    expect(undoCb).not.toHaveBeenCalled();

    // Ctrl+Z on document triggers Undo
    const docEv = new win.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    doc.body.dispatchEvent(docEv as unknown as KeyboardEvent);
    expect(undoCb).toHaveBeenCalledTimes(1);
    expect(toastEl.hidden).toBe(true);

    toast.dispose();
    void win.close();
  });
});

describe('M6b initSidePanel integration (?tabId, Terms gate, Embedded Settings, Resumable hydration)', () => {
  it('propagates ?tabId=, gates tasks behind Terms v1, unlocks on accept, and opens/closes embedded Settings iframe', async () => {
    const { win, doc } = createDoc();
    let currentConfig = makeConfig({ general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 0 } });
    const sentMessages: Array<{ action: string; payload?: unknown }> = [];

    const hydratedTask: StoredTaskRecord = {
      id: 'task-hydrated',
      conversationId: 'conv-1',
      resourceKey: 'tab:77',
      tabId: 77,
      status: 'completed',
      phase: 'done',
      statusText: 'Done',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask',
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id: 'task-hydrated',
        taskId: 'task-hydrated',
        tabId: 77,
        prompt: 'What is on this page?',
        status: 'completed',
        origin: 'typed',
        pageUrl: 'https://example.com/page',
        pageTitle: 'Example Page',
        stepCount: 1,
        usage: { inputTokens: 10, outputTokens: 20 },
        answer: 'Persisted answer from reload.',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: ['example.com'],
      createdAt: 1,
      updatedAt: 2,
      startedAt: 1,
      completedAt: 2
    };

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-test-id',
        getURL: p => `chrome-extension://ext-test-id/${p}`,
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string; payload?: Record<string, unknown> };
          sentMessages.push(req);
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: currentConfig };
            case 'getPageContext':
              return {
                success: true,
                data: {
                  tabId: 77,
                  url: 'https://example.com/page',
                  title: 'Example Page',
                  host: 'example.com',
                  kind: 'ordinaryPage',
                  adapter: null
                }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [hydratedTask] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            case 'updateSyncConfig':
              currentConfig = makeConfig({ general: { ...currentConfig.general, termsVersionAccepted: 1 } });
              return { success: true, data: currentConfig };
            case 'updateFlags':
              return { success: true, data: { flags: { ...currentConfig.flags, onboardingCompleted: true } } };
            case 'startTask':
              return { success: true, data: { taskId: 'task-new', task: hydratedTask, summary: hydratedTask.summary } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({
      doc,
      search: '?tabId=77&theme=dark',
      chrome: chromeMock,
      hasHostPermissionFn: async () => true
    });
    await handle.ready;

    expect(doc.documentElement.dataset.targetTabId).toBe('77');
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(sentMessages.some(m => m.action === 'getPageContext' && (m.payload as { tabId?: number })?.tabId === 77)).toBe(true);
    expect(doc.querySelector('[data-testid="conversation-list"]')?.textContent).toContain('Persisted answer from reload.');

    // Terms v1 gate blocks submission
    const termsBtn = doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
    expect(termsBtn).not.toBeNull();
    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    const sendBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-send"]') as HTMLButtonElement;
    input.value = 'Blocked prompt';
    sendBtn.click();
    expect(sentMessages.some(m => m.action === 'startTask')).toBe(false);

    // Clicking Terms accept persists v1 + onboardingCompleted and unlocks composer
    termsBtn?.click();
    await vi.waitFor(() => {
      expect(sentMessages.some(m => m.action === 'updateSyncConfig')).toBe(true);
      expect(sentMessages.some(m => m.action === 'updateFlags')).toBe(true);
      expect(doc.querySelector('[data-testid="terms-accept-btn"]')).toBeNull();
    });

    // Embedded Settings drawer opens iframe with ?embedded=1&theme=dark and clears src on close
    const settingsBtn = doc.querySelector<HTMLButtonElement>('[data-testid="settings-btn"]');
    settingsBtn?.click();
    const iframe = doc.querySelector<HTMLIFrameElement>('iframe.wk-settings-iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.src).toContain('settings.html?embedded=1&theme=dark');
    expect(iframe?.title.length).toBeGreaterThan(0);

    const closeSettingsBtn = doc.querySelector<HTMLButtonElement>('#settings-drawer button[aria-label="Close"]');
    closeSettingsBtn?.click();
    expect(doc.querySelector('iframe.wk-settings-iframe')).toBeNull();
    expect(iframe?.getAttribute('src')).toBeNull();

    handle.dispose();
    void win.close();
  });

  it.each([
    { termsVersionAccepted: 0, sendDisabledOnceLoaded: true },
    { termsVersionAccepted: 1, sendDisabledOnceLoaded: false }
  ])(
    'keeps Send disabled until getConfig answers, then applies the Terms gate before page data loads (terms=$termsVersionAccepted)',
    async ({ termsVersionAccepted, sendDisabledOnceLoaded }) => {
      const { win, doc } = createDoc();
      let answerConfig = (): void => undefined;
      const configAnswered = new Promise<void>(resolveConfig => {
        answerConfig = resolveConfig;
      });
      const chromeMock: SidePanelChromeApiLike = {
        runtime: {
          id: 'ext-test-id',
          getURL: p => `chrome-extension://ext-test-id/${p}`,
          sendMessage: vi.fn(async (msg: unknown) => {
            const req = msg as { action: string };
            if (req.action === 'getConfig') {
              await configAnswered;
              return { success: true, data: makeConfig({ general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted } }) };
            }
            if (req.action === 'getPageContext') {
              // A slow target tab: page data never arrives during this test.
              return await new Promise(() => undefined);
            }
            return { success: true, data: {} };
          }),
          onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
        }
      };

      const handle = initSidePanel({ doc, search: '?tabId=77', chrome: chromeMock, hasHostPermissionFn: async () => true });
      const sendBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-send"]') as HTMLButtonElement;
      expect(sendBtn.disabled).toBe(true);

      await vi.waitFor(() => {
        expect(chromeMock.runtime?.sendMessage).toHaveBeenCalledWith({ action: 'getConfig' });
      });
      expect(sendBtn.disabled).toBe(true);

      answerConfig();
      await vi.waitFor(() => {
        expect(sendBtn.disabled).toBe(sendDisabledOnceLoaded);
      });

      handle.dispose();
      void win.close();
    }
  );

  it('falls back to Web Speech dictation into composer-input with 0 WebSockets when no Gemini/Vertex key is configured', async () => {
    const { win, doc } = createDoc();
    const wsFactory = vi.fn();
    const recHolder: { current: FakeRecognition | null } = { current: null };

    class FakeRecognition {
      lang = '';
      continuous = false;
      interimResults = true;
      onstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        recHolder.current = this;
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    }

    const cfg = makeConfig({ providers: { openai: { hasApiKey: true } } });
    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-dict',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: cfg };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({
      doc,
      search: '',
      chrome: chromeMock,
      hasHostPermissionFn: async () => true,
      voiceDeps: {
        webSocketFactory: wsFactory,
        recognitionConstructor: FakeRecognition as never
      }
    });
    await handle.ready;

    const micBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-mic"]');
    micBtn?.click();

    await vi.waitFor(() => {
      expect(recHolder.current).not.toBeNull();
    });

    recHolder.current?.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Summarize this page' } }]
    });
    recHolder.current?.onend?.();

    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');
    expect(input?.value).toBe('Summarize this page');
    expect(wsFactory).not.toHaveBeenCalled();
    expect(doc.querySelector('[data-testid="gold-ring"]')?.getAttribute('data-state')).toBe('idle');

    handle.dispose();
    void win.close();
  });

  it('keeps gold-ring idle on fresh pre-onboarding install and transitions to unavailable after Terms v1 accept', async () => {
    const { win, doc } = createDoc();
    let cfg = makeConfig({
      general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 0 },
      roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: null },
      providers: {}
    });

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-fresh',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: cfg };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            case 'updateSyncConfig':
              cfg = makeConfig({
                general: { ...cfg.general, termsVersionAccepted: 1 },
                roles: { ...DEFAULT_SYNC_ROLES_CONFIG, agent: null },
                providers: {}
              });
              return { success: true, data: cfg };
            case 'updateFlags':
              return { success: true, data: {} };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({ doc, search: '', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;

    expect(doc.querySelector('[data-testid="gold-ring"]')?.getAttribute('data-state')).toBe('idle');
    const acceptBtn = doc.querySelector<HTMLButtonElement>('[data-testid="terms-accept-btn"]');
    expect(acceptBtn).not.toBeNull();
    acceptBtn?.click();

    await vi.waitFor(() => {
      expect(doc.querySelector('[data-testid="gold-ring"]')?.getAttribute('data-state')).toBe('unavailable');
    });

    handle.dispose();
    void win.close();
  });

  it('prevents double-click race on broken-script chip, refreshes scripts on terminal startTask, and matches ScriptCard by argumentsJson', async () => {
    const { win, doc } = createDoc();
    const unrelatedScript = makeScript({
      id: 'script-other',
      name: 'Other Domain Script',
      matchRules: ['https://other.example/*'],
      version: 1
    });
    const brokenScript = makeScript({
      id: 'script-target',
      name: 'Target Helper',
      matchRules: ['https://example.com/*'],
      version: 2,
      errors: [
        {
          scriptId: 'script-target',
          scriptName: 'Target Helper',
          kind: 'script',
          message: 'Boom',
          afterLoad: true,
          occurredAt: '',
          count: 1
        }
      ]
    });

    let currentScripts = [unrelatedScript, brokenScript];
    let resolveRepairCtx!: (val: unknown) => void;
    let startTaskCount = 0;

    const terminalRepairTask: StoredTaskRecord = {
      id: 'task-repair-1',
      conversationId: 'conv-r1',
      resourceKey: 'tab:1',
      status: 'completed',
      phase: 'done',
      statusText: 'Done',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask',
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id: 'task-repair-1',
        taskId: 'task-repair-1',
        prompt: 'Fix script',
        status: 'completed',
        origin: 'typed',
        pageUrl: 'https://example.com/page',
        pageTitle: 'Ex',
        stepCount: 1,
        usage: { inputTokens: 10, outputTokens: 10 },
        answer: 'Updated script.',
        createdAt: '',
        updatedAt: ''
      },
      steps: [
        {
          stepNumber: 1,
          toolCallId: 'sc-call-1',
          toolName: 'script_update',
          argumentsJson: JSON.stringify({ script_id: 'script-target', name: 'Target Helper' }),
          resultSummary: 'Updated Target Helper',
          isError: false,
          truncated: false,
          startedAt: ''
        }
      ],
      cookiesScrubbed: true,
      touchedHosts: ['example.com'],
      createdAt: 1,
      updatedAt: 2,
      startedAt: 1,
      completedAt: 2
    };

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-repair',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: makeConfig() };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com/page', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: currentScripts } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            case 'buildScriptRepairContext':
              return await new Promise(resolvePromise => {
                resolveRepairCtx = resolvePromise;
              });
            case 'startTask':
              startTaskCount += 1;
              currentScripts = [unrelatedScript, { ...brokenScript, version: 3, errors: [] }];
              return { success: true, data: { taskId: 'task-repair-1', task: terminalRepairTask, summary: terminalRepairTask.summary } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({ doc, search: '', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;

    const fixChip = Array.from(doc.querySelectorAll<HTMLButtonElement>('#suggestion-row button')).find(b =>
      /looks broken/i.test(b.textContent ?? '')
    );
    expect(fixChip).toBeDefined();

    // Synchronous double-click MUST trigger only 1 task
    fixChip?.click();
    fixChip?.click();

    await vi.waitFor(() => {
      expect(typeof resolveRepairCtx).toBe('function');
    });

    resolveRepairCtx({
      success: true,
      data: {
        repairContext: {
          prompt: 'Repair Target Helper',
          target: { scriptId: 'script-target', scriptName: 'Target Helper', preRepairVersion: 2, preRepairEnabled: true }
        }
      }
    });

    await vi.waitFor(() => {
      const card = doc.querySelector<HTMLElement>('[data-card-kind="script"]');
      expect(card).not.toBeNull();
      expect(card?.dataset.scriptId).toBe('script-target');
      expect(card?.textContent).toContain('Target Helper');
      expect(card?.textContent).not.toContain('Other Domain Script');
    });
    expect(startTaskCount).toBe(1);

    handle.dispose();
    void win.close();
  });

  it('transitions gold-ring immediately to idle on composer-stop and stops in-flight startTask RPCs', async () => {
    const { win, doc } = createDoc();
    let resolveStartTask!: (val: unknown) => void;
    const stopCalls: Array<Record<string, unknown>> = [];

    const runningTask: StoredTaskRecord = {
      id: 'task-inflight',
      conversationId: 'conv-s1',
      resourceKey: 'tab:1',
      status: 'running',
      phase: 'running',
      statusText: 'Working',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask',
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id: 'task-inflight',
        taskId: 'task-inflight',
        prompt: 'Long task',
        status: 'running',
        origin: 'typed',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '',
        updatedAt: ''
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1,
      updatedAt: 1,
      startedAt: 1,
      completedAt: 0
    };

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-stop',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string; payload?: Record<string, unknown> };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: makeConfig() };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            case 'startTask':
              return await new Promise(resolvePromise => {
                resolveStartTask = resolvePromise;
              });
            case 'stopTask':
              stopCalls.push(req.payload ?? {});
              return { success: true, data: { stopped: true } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({ doc, search: '', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;

    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    const sendBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-send"]') as HTMLButtonElement;
    const stopBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]') as HTMLButtonElement;
    const ring = doc.querySelector('[data-testid="gold-ring"]');

    input.value = 'Long running task';
    sendBtn.click();
    expect(ring?.getAttribute('data-state')).toBe('working');

    // Wait until startTask RPC is genuinely in flight, then click Stop
    await vi.waitFor(() => {
      expect(typeof resolveStartTask).toBe('function');
    });
    stopBtn.click();
    expect(ring?.getAttribute('data-state')).toBe('idle');

    // Now resolve startTask: must dispatch stopTask and stay idle (NOT working)
    resolveStartTask({ success: true, data: { taskId: 'task-inflight', task: runningTask, summary: runningTask.summary } });

    await vi.waitFor(() => {
      expect(stopCalls).toEqual([{ taskId: 'task-inflight', reason: 'user_stop' }]);
    });
    expect(ring?.getAttribute('data-state')).toBe('idle');

    // Second run: startTask resolves while running, then clicking Stop must leave 'working' synchronously
    const firstResolver = resolveStartTask;
    const runningTask2: StoredTaskRecord = {
      ...runningTask,
      id: 'task-running-2',
      summary: { ...runningTask.summary, id: 'task-running-2', taskId: 'task-running-2', status: 'running' }
    };
    input.value = 'Second running task';
    sendBtn.click();
    await vi.waitFor(() => {
      expect(resolveStartTask).not.toBe(firstResolver);
    });
    resolveStartTask({ success: true, data: { taskId: 'task-running-2', task: runningTask2, summary: runningTask2.summary } });
    await vi.waitFor(() => {
      expect(doc.querySelector('[data-task-id="task-running-2"]')).not.toBeNull();
    });
    expect(ring?.getAttribute('data-state')).toBe('working');

    stopBtn.click();
    expect(ring?.getAttribute('data-state')).toBe('idle');
    await vi.waitFor(() => {
      expect(stopCalls).toContainEqual({ taskId: 'task-running-2', reason: 'user_stop' });
    });

    handle.dispose();
    void win.close();
  });

  it('prevents multi-chunk Web Speech dictation word duplication and keeps gold-ring idle during/after dictation', async () => {
    const { win, doc } = createDoc();
    const recHolder: { current: FakeMultiRecognition | null } = { current: null };

    class FakeMultiRecognition {
      lang = '';
      continuous = false;
      interimResults = true;
      onstart: (() => void) | null = null;
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        recHolder.current = this;
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    }

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-multi-dict',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: makeConfig({ providers: { openai: { hasApiKey: true } } }) };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({
      doc,
      search: '',
      chrome: chromeMock,
      hasHostPermissionFn: async () => true,
      voiceDeps: {
        recognitionConstructor: FakeMultiRecognition as never
      }
    });
    await handle.ready;

    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    const ring = doc.querySelector('[data-testid="gold-ring"]');
    const micBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-mic"]');

    input.value = 'Note:';
    micBtn?.click();

    await vi.waitFor(() => {
      expect(recHolder.current).not.toBeNull();
    });
    // Ring stays idle during dictation onstart
    expect(ring?.getAttribute('data-state')).toBe('idle');
    expect(doc.querySelector('[data-testid="voice-overlay"] [role="status"]')?.textContent).toBe(t('voice.dictationNoKey'));

    // Emit two final chunks cumulatively (matching WebSpeechDictation behavior)
    recHolder.current?.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Hello' } }]
    });
    expect(input.value).toBe('Note: Hello');
    expect(ring?.getAttribute('data-state')).toBe('idle');

    recHolder.current?.onresult?.({
      resultIndex: 1,
      results: [
        { isFinal: true, 0: { transcript: 'Hello' } },
        { isFinal: true, 0: { transcript: 'world' } }
      ]
    });
    expect(input.value).toBe('Note: Hello world');
    expect(ring?.getAttribute('data-state')).toBe('idle');

    recHolder.current?.onend?.();
    handle.dispose();
    void win.close();
  });

  it('preserves VoiceOverlay mic permission action button on NotAllowedError and hydrates real todayUsedSeconds', async () => {
    const { win, doc } = createDoc();
    const sentActions: string[] = [];

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-voice-perm',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string };
          sentActions.push(req.action);
          switch (req.action) {
            case 'getConfig':
              return {
                success: true,
                data: makeConfig({
                  providers: { gemini: { hasApiKey: true } },
                  consent: {
                    providers: { gemini: { status: 'allowed', timestamp: '2026-12-01T00:00:00.000Z' } },
                    voice: { aistudio: '2026-12-01T00:00:00.000Z' }
                  },
                  voice: { ...DEFAULT_SYNC_VOICE_CONFIG, dailyLimitMinutes: 30 }
                })
              };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            case 'voiceSessionStatus':
              return { success: true, data: { usage: { usedSeconds: 420, limitMinutes: 30 } } };
            case 'startVoice':
              return {
                success: true,
                data: {
                  sessionId: 'vs-1',
                  provider: 'gemini',
                  wsUrl: 'wss://mock.example/live',
                  model: 'gemini-live',
                  settings: DEFAULT_SYNC_VOICE_CONFIG,
                  voiceDeclarations: [],
                  systemInstruction: 'hi',
                  customVocabulary: [],
                  usage: { usedSeconds: 420, limitMinutes: 30, remainingSeconds: 1380, reachedLimit: false, dateKey: '2026-01-01' }
                }
              };
            case 'voiceOpenMicPermission':
              return { success: true, data: { opened: true } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({
      doc,
      search: '',
      chrome: chromeMock,
      hasHostPermissionFn: async () => true,
      voiceDeps: {
        getUserMedia: async () => {
          throw new DOMException('Permission denied', 'NotAllowedError');
        },
        queryMicPermission: async () => 'denied'
      }
    });
    await handle.ready;

    const micBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-mic"]');
    micBtn?.click();

    await vi.waitFor(() => {
      const overlay = doc.querySelector<HTMLElement>('[data-testid="voice-overlay"]');
      expect(overlay?.hidden).toBe(false);
      const micPermBtn = Array.from(overlay?.querySelectorAll('button') ?? []).find(b =>
        /microphone permission/i.test(b.textContent ?? '')
      );
      expect(micPermBtn).toBeDefined();
      expect(micPermBtn?.hidden).toBe(false);
    });
    expect(sentActions).toContain('voiceSessionStatus');
    expect(doc.querySelector('[data-testid="voice-overlay"]')?.textContent).toContain('23 min left today');

    handle.dispose();
    void win.close();
  });

  it('says why in the Dictating card when a live start finds no key and falls back to dictation', async () => {
    const { win, doc } = createDoc();
    class IdleRecognition {
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      start(): void {
        this.onstart?.();
      }
      stop(): void {
        this.onend?.();
      }
      abort(): void {
        this.onend?.();
      }
    }
    const allowedAt = '2026-12-01T00:00:00.000Z';
    const handle = initSidePanel({
      doc,
      search: '',
      chrome: {
        runtime: {
          id: 'ext-voice-fallback',
          sendMessage: vi.fn(async (msg: unknown) => {
            const { action } = msg as { action: string };
            if (action === 'getConfig') {
              return {
                success: true,
                data: makeConfig({
                  providers: { gemini: { hasApiKey: true } },
                  consent: { providers: { gemini: { status: 'allowed', timestamp: allowedAt } }, voice: { aistudio: allowedAt } }
                })
              };
            }
            // The key went away after the panel read its config.
            return action === 'startVoice' ? { success: false, error: 'No key', code: 'NO_VOICE_KEY' } : { success: true, data: {} };
          }),
          onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
        }
      },
      hasHostPermissionFn: async () => true,
      voiceDeps: {
        getUserMedia: async () => ({ getTracks: () => [] }),
        queryMicPermission: async () => 'granted',
        recognitionConstructor: IdleRecognition as never
      }
    });
    await handle.ready;
    doc.querySelector<HTMLButtonElement>('[data-testid="composer-mic"]')?.click();

    const overlay = doc.querySelector<HTMLElement>('[data-testid="voice-overlay"]');
    await vi.waitFor(() => {
      expect(overlay?.hidden).toBe(false);
      expect(overlay?.textContent).toContain(t('voice.dictating'));
      expect(overlay?.querySelector('[role="status"]')?.textContent).toBe(t('voice.dictationNoKey'));
    });
    handle.dispose();
    void win.close();
  });

  it('resolves hydrated tasks dynamically in overflow menu Raw wire & Export task buttons and refreshes transcript on Dev Mode change', async () => {
    const { win, doc } = createDoc();
    let devModeEnabled = true;

    const hydratedTask: StoredTaskRecord = {
      id: 'task-dev-hydrated',
      conversationId: 'conv-dev',
      resourceKey: 'tab:5',
      tabId: 5,
      status: 'completed',
      phase: 'done',
      statusText: 'Done',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask',
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: true
      },
      summary: {
        id: 'task-dev-hydrated',
        taskId: 'task-dev-hydrated',
        tabId: 5,
        prompt: 'Inspect wire',
        status: 'completed',
        origin: 'typed',
        pageUrl: 'https://example.com',
        pageTitle: 'Ex',
        stepCount: 1,
        usage: { inputTokens: 10, outputTokens: 10 },
        answer: 'Done.',
        createdAt: '',
        updatedAt: ''
      },
      steps: [
        {
          stepNumber: 1,
          toolCallId: 'tc-dev',
          toolName: 'read_page',
          argumentsJson: '{}',
          resultSummary: 'Read ok',
          isError: false,
          truncated: false,
          durationMs: 33,
          startedAt: ''
        }
      ],
      wireExchanges: [
        {
          url: 'https://api.openai.com/v1/responses',
          method: 'POST',
          requestHeaders: { Authorization: 'Bearer sk-hidden' },
          requestBody: '{"input":"hi"}',
          status: 200,
          responseHeaders: {},
          responseBody: '{"ok":true}',
          durationMs: 33,
          timestamp: '2026-01-01T00:00:00.000Z'
        }
      ],
      cookiesScrubbed: true,
      touchedHosts: ['example.com'],
      createdAt: 1,
      updatedAt: 2,
      startedAt: 1,
      completedAt: 2
    };

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-dev-overflow',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string };
          switch (req.action) {
            case 'getConfig':
              return {
                success: true,
                data: makeConfig({ general: { ...DEFAULT_SYNC_GENERAL_CONFIG, termsVersionAccepted: 1, developerMode: devModeEnabled } })
              };
            case 'getPageContext':
              return {
                success: true,
                data: { tabId: 5, url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [hydratedTask] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({ doc, search: '?tabId=5', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;

    // Overflow menu buttons must resolve the hydrated task (not stale null)
    const overflowMenu = doc.getElementById('overflow-menu') as HTMLElement;
    const wireBtn = Array.from(overflowMenu.querySelectorAll('button')).find(b => /raw wire/i.test(b.textContent ?? ''));
    expect(wireBtn).toBeDefined();
    wireBtn?.click();

    const wireModal = doc.querySelector<HTMLDialogElement>('[data-testid="wire-modal"]');
    expect(wireModal?.textContent).toContain('/v1/responses');
    expect(wireModal?.textContent).not.toContain('sk-hidden');

    const exportBtn = Array.from(overflowMenu.querySelectorAll('button')).find(b => /export task/i.test(b.textContent ?? ''));
    expect(exportBtn).toBeDefined();
    exportBtn?.click();
    const exportDialog = doc.querySelector<HTMLDialogElement>('[data-testid="task-export-dialog"]');
    expect(exportDialog?.open || exportDialog?.hasAttribute('open')).toBe(true);

    // Turning Dev Mode OFF and calling refreshState re-renders transcript to hide raw tool names
    expect(doc.querySelector('[data-testid="tool-row"]')?.textContent).toContain('read_page');
    devModeEnabled = false;
    await handle.refreshState();
    expect(doc.querySelector('[data-testid="tool-row"]')?.textContent).not.toContain('read_page');

    handle.dispose();
    void win.close();
  });

  it('transitions gold-ring immediately to idle (never done) when stopping Turn 2 in flight after Turn 1 completed', async () => {
    const { win, doc } = createDoc();
    let startCallCount = 0;
    let resolveTurn2Start!: (val: unknown) => void;
    const stopCalls: Array<Record<string, unknown>> = [];

    const makeTaskRecord = (
      id: string,
      status: StoredTaskRecord['status'],
      summaryStatus: StoredTaskRecord['summary']['status']
    ): StoredTaskRecord => ({
      id,
      conversationId: 'conv-multi',
      resourceKey: 'tab:1',
      status,
      phase: status === 'completed' ? 'done' : 'running',
      statusText: status === 'completed' ? 'Done' : 'Working',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask',
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt for ${id}`,
        status: summaryStatus,
        origin: 'typed',
        stepCount: 1,
        usage: { inputTokens: 10, outputTokens: 10 },
        answer: status === 'completed' ? 'Turn 1 answer.' : undefined,
        createdAt: '',
        updatedAt: ''
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1,
      updatedAt: 2,
      startedAt: 1,
      completedAt: status === 'completed' ? 2 : 0
    });

    const completedTurn1 = makeTaskRecord('task-turn-1', 'completed', 'completed');
    const runningTurn2 = makeTaskRecord('task-turn-2', 'running', 'running');

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-turn2-stop',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string; payload?: Record<string, unknown> };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: makeConfig() };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            case 'startTask':
              startCallCount += 1;
              if (startCallCount === 1) {
                return { success: true, data: { taskId: 'task-turn-1', task: completedTurn1, summary: completedTurn1.summary } };
              }
              return await new Promise(resolvePromise => {
                resolveTurn2Start = resolvePromise;
              });
            case 'stopTask':
              stopCalls.push(req.payload ?? {});
              return { success: true, data: { stopped: true } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({ doc, search: '', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;

    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    const sendBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-send"]') as HTMLButtonElement;
    const stopBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]') as HTMLButtonElement;
    const ring = doc.querySelector('[data-testid="gold-ring"]');

    // Turn 1 completes -> gold-ring is 'done'
    input.value = 'First question';
    sendBtn.click();
    await vi.waitFor(() => {
      expect(ring?.getAttribute('data-state')).toBe('done');
    });

    // Turn 2 submitted -> startTask is in flight -> click Stop -> MUST transition IMMEDIATELY to 'idle' (never 'done')
    input.value = 'Second question';
    sendBtn.click();
    expect(ring?.getAttribute('data-state')).toBe('working');
    await vi.waitFor(() => {
      expect(typeof resolveTurn2Start).toBe('function');
    });

    stopBtn.click();
    expect(ring?.getAttribute('data-state')).toBe('idle');

    // When Turn 2's in-flight startTask resolves, stopTask fires for Turn 2 and ring stays 'idle'
    resolveTurn2Start({ success: true, data: { taskId: 'task-turn-2', task: runningTurn2, summary: runningTurn2.summary } });
    await vi.waitFor(() => {
      expect(stopCalls).toEqual([{ taskId: 'task-turn-2', reason: 'user_stop' }]);
    });
    expect(ring?.getAttribute('data-state')).toBe('idle');

    handle.dispose();
    void win.close();
  });

  it('cancels stale stopped Task 1 without clobbering active Task 2 when Stop is followed immediately by a new submission', async () => {
    const { win, doc } = createDoc();
    const startResolvers: Array<(val: unknown) => void> = [];
    const stopCalls: Array<Record<string, unknown>> = [];

    const makeRunningTask = (id: string): StoredTaskRecord => ({
      id,
      conversationId: 'conv-race',
      resourceKey: 'tab:1',
      status: 'running',
      phase: 'running',
      statusText: 'Working',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask',
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id,
        taskId: id,
        prompt: `Prompt ${id}`,
        status: 'running',
        origin: 'typed',
        stepCount: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: '',
        updatedAt: ''
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: [],
      createdAt: 1,
      updatedAt: 1,
      startedAt: 1,
      completedAt: 0
    });

    const staleTask1 = makeRunningTask('stale-task-1');
    const activeTask2 = makeRunningTask('active-task-2');
    const staleTask3 = makeRunningTask('stale-task-3');
    const activeTask4 = makeRunningTask('active-task-4');

    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-race',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string; payload?: Record<string, unknown> };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: makeConfig() };
            case 'getPageContext':
              return {
                success: true,
                data: { url: 'https://example.com', title: 'Ex', host: 'example.com', kind: 'ordinaryPage', adapter: null }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            case 'startTask':
              return await new Promise(resolvePromise => {
                startResolvers.push(resolvePromise);
              });
            case 'stopTask':
              stopCalls.push(req.payload ?? {});
              return { success: true, data: { stopped: true } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({ doc, search: '', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;

    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    const sendBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-send"]') as HTMLButtonElement;
    const stopBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]') as HTMLButtonElement;
    const ring = doc.querySelector('[data-testid="gold-ring"]');

    // Case A: Stale Task 1 resolves BEFORE Task 2 resolves
    input.value = 'Task one';
    sendBtn.click();
    await vi.waitFor(() => {
      expect(startResolvers.length).toBe(1);
    });
    stopBtn.click();
    expect(ring?.getAttribute('data-state')).toBe('idle');

    input.value = 'Task two';
    sendBtn.click();
    expect(ring?.getAttribute('data-state')).toBe('working');
    await vi.waitFor(() => {
      expect(startResolvers.length).toBe(2);
    });

    startResolvers[0]?.({ success: true, data: { taskId: 'stale-task-1', task: staleTask1, summary: staleTask1.summary } });
    await vi.waitFor(() => {
      expect(stopCalls).toEqual([{ taskId: 'stale-task-1', reason: 'user_stop' }]);
    });
    expect(ring?.getAttribute('data-state')).toBe('working');

    startResolvers[1]?.({ success: true, data: { taskId: 'active-task-2', task: activeTask2, summary: activeTask2.summary } });
    await vi.waitFor(() => {
      expect(doc.querySelector('[data-task-id="active-task-2"]')).not.toBeNull();
    });
    expect(ring?.getAttribute('data-state')).toBe('working');
    expect(doc.querySelector('[data-task-id="stale-task-1"]')).toBeNull();

    // Stop active-task-2 cleanly
    stopBtn.click();
    await vi.waitFor(() => {
      expect(stopCalls).toEqual([
        { taskId: 'stale-task-1', reason: 'user_stop' },
        { taskId: 'active-task-2', reason: 'user_stop' }
      ]);
    });

    // Case B: Active Task 4 resolves FIRST, then stale Task 3 resolves -> Task 4 MUST keep activeTaskId & working state
    input.value = 'Task three';
    sendBtn.click();
    await vi.waitFor(() => {
      expect(startResolvers.length).toBe(3);
    });
    stopBtn.click();
    input.value = 'Task four';
    sendBtn.click();
    await vi.waitFor(() => {
      expect(startResolvers.length).toBe(4);
    });

    startResolvers[3]?.({ success: true, data: { taskId: 'active-task-4', task: activeTask4, summary: activeTask4.summary } });
    await vi.waitFor(() => {
      expect(doc.querySelector('[data-task-id="active-task-4"]')).not.toBeNull();
    });

    startResolvers[2]?.({ success: true, data: { taskId: 'stale-task-3', task: staleTask3, summary: staleTask3.summary } });
    await vi.waitFor(() => {
      expect(stopCalls).toContainEqual({ taskId: 'stale-task-3', reason: 'user_stop' });
    });
    expect(ring?.getAttribute('data-state')).toBe('working');
    expect(doc.querySelector('[data-task-id="stale-task-3"]')).toBeNull();

    // Stopping now MUST target active-task-4, proving activeTaskId stayed bound to Task 4
    stopBtn.click();
    await vi.waitFor(() => {
      expect(stopCalls).toContainEqual({ taskId: 'active-task-4', reason: 'user_stop' });
    });
    expect(ring?.getAttribute('data-state')).toBe('idle');

    handle.dispose();
    void win.close();
  });

  it('page card shows kind, title and two actions; a title-only tab update re-renders it without a full page-data refresh', async () => {
    const { win, doc } = createDoc();
    const sent: string[] = [];
    let onUpdated: ((tabId: number, info: { status?: string; title?: string }) => void) | undefined;
    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-test-id',
        getURL: p => `chrome-extension://ext-test-id/${p}`,
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string };
          sent.push(req.action);
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: makeConfig() };
            case 'getPageContext':
              return {
                success: true,
                data: {
                  tabId: 5,
                  url: 'https://example.com/post',
                  title: 'First title',
                  host: 'example.com',
                  kind: 'ordinaryPage',
                  adapter: null
                }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      },
      tabs: {
        onUpdated: {
          addListener: (fn: typeof onUpdated) => {
            onUpdated = fn;
          },
          removeListener: vi.fn()
        } as unknown as typeof chrome.tabs.onUpdated
      }
    };

    const handle = initSidePanel({ doc, search: '?tabId=5', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;
    const card = () => doc.querySelector('[data-testid="page-card"]') as HTMLElement;
    expect(card().querySelector('[data-testid="page-card-kind"]')?.textContent).toBe('Article');
    expect(card().querySelector('[data-testid="page-card-title"]')?.textContent).toBe('First title');
    const actions = card().querySelectorAll('[data-testid="page-card-action"]');
    expect(actions.length).toBe(2);
    expect(card().querySelectorAll('[data-testid="page-card-action"].wk-btn-primary').length).toBe(1);
    expect(doc.getElementById('site-name')?.textContent).toBe('example.com');

    const before = sent.length;
    onUpdated?.(5, { title: 'Second title' });
    expect(card().querySelector('[data-testid="page-card-title"]')?.textContent).toBe('Second title');
    expect(sent.length).toBe(before);

    onUpdated?.(5, { status: 'complete' });
    await vi.waitFor(() => expect(sent.slice(before)).toContain('getPageContext'));

    handle.dispose();
    void win.close();
  });
});

describe('M6b Trilingual hydration & live locale switch ([CHAL6-1] regression)', () => {
  const SIMPLIFIED_LEAK_TERMS = [
    '设置',
    '侧边',
    '脚本',
    '总结',
    '麦克风',
    '权限',
    '语言',
    '确认',
    '导出',
    '导入',
    '网络',
    '隐私',
    '关闭',
    '开启',
    '历史',
    '错误',
    '加载',
    '继续',
    '切换',
    '允许',
    '拒绝',
    '密钥',
    '撤销',
    '正在朗读',
    '浏览器语音',
    '静音麦克风',
    '结束语音',
    '打开麦克风权限页'
  ] as const;

  function collectDomLocaleCorpus(doc: Document): string {
    const attrTexts = Array.from(doc.querySelectorAll('[aria-label], [title], [placeholder]'))
      .map(el => `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''} ${el.getAttribute('placeholder') ?? ''}`)
      .join('\n');
    return `${doc.body.textContent ?? ''}\n${attrTexts}`;
  }

  function createLocaleSidePanelChrome(initialLocale: 'en' | 'zh-CN' | 'zh-TW'): {
    chromeApi: SidePanelChromeApiLike;
    storageListeners: Array<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void>;
    installGlobalChrome: (uiLanguage: string) => () => void;
  } {
    let storedLocale: string = initialLocale;
    const storageListeners: Array<(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void> = [];

    const chromeApi: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-locale-test',
        getURL: p => `chrome-extension://ext-locale-test/${p.replace(/^\//, '')}`,
        sendMessage: vi.fn(async (rawMsg: unknown) => {
          const msg = (rawMsg ?? {}) as { action?: string };
          switch (msg.action) {
            case 'getConfig':
              return {
                success: true,
                data: makeConfig({
                  general: { ...DEFAULT_SYNC_GENERAL_CONFIG, locale: storedLocale as 'en' | 'zh-CN' | 'zh-TW', termsVersionAccepted: 1 }
                })
              };
            case 'getPageContext':
              return {
                success: true,
                data: { tabId: 9, url: 'https://example.com/article', title: 'Article', host: 'example.com', kind: 'generic' }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      },
      tabs: { query: vi.fn(async () => [{ id: 9, active: true, url: 'https://example.com/article' } as unknown as chrome.tabs.Tab]) },
      permissions: { contains: vi.fn(async () => true), request: vi.fn(async () => true), remove: vi.fn(async () => true) }
    };

    const installGlobalChrome = (uiLanguage: string): (() => void) => {
      const prevChrome = (globalThis as Record<string, unknown>).chrome;
      (globalThis as Record<string, unknown>).chrome = {
        i18n: {
          getUILanguage: () => uiLanguage
        },
        storage: {
          sync: {
            get: vi.fn(async () => ({
              wk_sync_general: {
                locale: storedLocale,
                theme: 'light'
              }
            }))
          },
          onChanged: {
            addListener: (cb: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
              storageListeners.push(cb);
            },
            removeListener: (cb: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
              const idx = storageListeners.indexOf(cb);
              if (idx >= 0) {
                storageListeners.splice(idx, 1);
              }
            }
          }
        }
      };
      return () => {
        if (prevChrome === undefined) {
          delete (globalThis as Record<string, unknown>).chrome;
        } else {
          (globalThis as Record<string, unknown>).chrome = prevChrome;
        }
      };
    };

    return {
      chromeApi,
      storageListeners,
      installGlobalChrome: uiLanguage => {
        const restore = installGlobalChrome(uiLanguage);
        return () => {
          storedLocale = initialLocale;
          restore();
        };
      }
    };
  }

  it('re-localizes VoiceOverlay, ListenRow, UndoToast, and ConfirmationCard on en-US -> zh-TW hydration with zero stale English or Simplified leaks (T1-F05-05)', async () => {
    const { win, doc } = createDoc();
    const { chromeApi, installGlobalChrome } = createLocaleSidePanelChrome('zh-TW');
    const restoreChrome = installGlobalChrome('en-US');

    setLocale('auto');
    let handle: ReturnType<typeof initSidePanel> | null = null;
    try {
      handle = initSidePanel({ doc, search: '?tabId=9', chrome: chromeApi });
      await handle.ready;

      expect(doc.documentElement.lang).toBe('zh-TW');
      expect(doc.getElementById('status')?.textContent).toBe('就緒。');

      const voiceOverlay = doc.getElementById('voice-overlay') as HTMLElement;
      expect(voiceOverlay.getAttribute('aria-label')).toBe('語音工作階段');
      expect(voiceOverlay.textContent).toContain('連線中…');
      expect(voiceOverlay.textContent).toContain('靜音麥克風');
      expect(voiceOverlay.textContent).toContain('結束語音');
      expect(voiceOverlay.textContent).toContain('開啟麥克風權限頁');
      expect(voiceOverlay.textContent).toContain('傳送');
      const voiceInput = voiceOverlay.querySelector<HTMLInputElement>('input[type="text"]');
      expect(voiceInput?.placeholder).toBe('在語音期間輸入訊息…');
      expect(voiceInput?.getAttribute('aria-label')).toBe('在語音期間輸入訊息…');

      const listenRow = doc.getElementById('listen-row') as HTMLElement;
      expect(listenRow.textContent).toContain('正在朗讀');
      expect(listenRow.textContent).toContain('瀏覽器語音');
      expect(listenRow.querySelector('.wk-listen-play-btn')?.getAttribute('aria-label')).toBe('暫停');
      expect(listenRow.querySelector('.wk-listen-speed')?.getAttribute('aria-label')).toBe('播放速度');
      expect(listenRow.querySelector('.wk-listen-seek')?.getAttribute('aria-label')).toBe('播放進度');
      expect(listenRow.querySelector('.wk-listen-stop-btn')?.getAttribute('aria-label')).toBe('停止播放');

      const undoToast = doc.getElementById('undo-toast') as HTMLElement;
      const undoBtn = undoToast.querySelector<HTMLButtonElement>('.wk-undo-toast-btn');
      expect(undoBtn?.textContent).toBe('復原');
      expect(undoBtn?.getAttribute('aria-label')).toBe('復原');

      const confirmCard = doc.getElementById('confirmation-card') as HTMLElement;
      expect(confirmCard.getAttribute('aria-label')).toBe('確認動作');

      const corpus = collectDomLocaleCorpus(doc);
      for (const staleEnglish of [
        'Mute microphone',
        'End voice',
        'Open microphone permission',
        'Type a message while in voice',
        'Reading aloud',
        'Browser voice',
        'Confirm action',
        'Playback speed',
        'Playback position'
      ]) {
        expect(corpus, `Stale English "${staleEnglish}" after zh-TW hydration`).not.toContain(staleEnglish);
      }
      for (const simplified of SIMPLIFIED_LEAK_TERMS) {
        expect(corpus, `Simplified Chinese leak "${simplified}" after zh-TW hydration`).not.toContain(simplified);
      }
    } finally {
      handle?.dispose();
      restoreChrome();
      void win.close();
    }
  });

  it('re-localizes all Side Panel surfaces on live zh-CN -> zh-TW chrome.storage.onChanged switch with zero Simplified Chinese leaks (T4-W03-04)', async () => {
    const { win, doc } = createDoc();
    const { chromeApi, storageListeners, installGlobalChrome } = createLocaleSidePanelChrome('zh-CN');
    const restoreChrome = installGlobalChrome('zh-CN');

    setLocale('auto');
    let handle: ReturnType<typeof initSidePanel> | null = null;
    try {
      handle = initSidePanel({ doc, search: '?tabId=9', chrome: chromeApi });
      await handle.ready;

      expect(doc.documentElement.lang).toBe('zh-CN');
      expect(doc.getElementById('confirmation-card')?.getAttribute('aria-label')).toBe('确认操作');
      expect(doc.getElementById('undo-toast')?.textContent).toContain('撤销');
      expect(doc.getElementById('voice-overlay')?.textContent).toContain('静音麦克风');
      expect(doc.getElementById('listen-row')?.textContent).toContain('正在朗读');

      // Open embedded Settings drawer while in zh-CN so live locale switch also updates open drawer chrome.
      (doc.getElementById('settings-btn') as HTMLButtonElement | null)?.click();
      const settingsDrawer = doc.getElementById('settings-drawer') as HTMLElement;
      expect(settingsDrawer.hidden).toBe(false);
      expect(settingsDrawer.textContent).toContain('设置');

      // Trigger live switch zh-CN -> zh-TW via chrome.storage.onChanged.
      const changes = {
        wk_sync_general: {
          oldValue: { locale: 'zh-CN', theme: 'light' },
          newValue: { locale: 'zh-TW', theme: 'light' }
        }
      };
      for (const listener of [...storageListeners]) {
        listener(changes, 'sync');
      }

      expect(doc.documentElement.lang).toBe('zh-TW');
      expect(doc.getElementById('status')?.textContent).toBe('就緒。');
      expect(doc.getElementById('confirmation-card')?.getAttribute('aria-label')).toBe('確認動作');
      expect(doc.getElementById('undo-toast')?.textContent).toContain('復原');
      expect(doc.getElementById('voice-overlay')?.getAttribute('aria-label')).toBe('語音工作階段');
      expect(doc.getElementById('listen-row')?.textContent).toContain('正在朗讀');
      expect(doc.getElementById('listen-row')?.textContent).toContain('瀏覽器語音');
      expect(settingsDrawer.textContent).toContain('設定');
      expect(settingsDrawer.querySelector('button[aria-label="關閉"]')).not.toBeNull();
      expect(settingsDrawer.querySelector('iframe')?.title).toBe('WukongMind 設定');

      const corpus = collectDomLocaleCorpus(doc);
      for (const simplified of SIMPLIFIED_LEAK_TERMS) {
        expect(corpus, `Simplified Chinese leak "${simplified}" after live zh-CN -> zh-TW switch`).not.toContain(simplified);
      }
    } finally {
      handle?.dispose();
      restoreChrome();
      void win.close();
    }
  });
});

describe('Motion: new messages enter, restored ones do not, streamed blocks fade in', () => {
  it('fades in a new streamed block once and updates a growing block in place without restarting it', () => {
    const { win, doc } = createDoc('<!DOCTYPE html><html><body><div id="target"></div></body></html>');
    const target = doc.getElementById('target') as HTMLElement;
    const queued: Array<() => void> = [];
    const scheduler = new MarkdownScheduler({
      requestFrame: cb => queued.push(cb),
      cancelFrame: () => {}
    });
    const flush = (markdown: string): void => {
      scheduler.schedule(target, markdown);
      queued.shift()?.();
    };

    flush('First');
    const first = target.querySelector('p');
    expect(first?.classList.contains('wk-stream-enter')).toBe(true);

    flush('First paragraph **grows**');
    expect(target.querySelector('p')).toBe(first);
    expect(first?.textContent).toBe('First paragraph grows');
    expect(first?.querySelector('strong')?.textContent).toBe('grows');

    flush('First paragraph **grows**\n\n- item');
    expect(target.querySelector('p')).toBe(first);
    expect(target.querySelector('ul')?.classList.contains('wk-stream-enter')).toBe(true);
    expect(target.querySelectorAll('p, ul').length).toBe(2);

    flush('Rewritten');
    expect(target.querySelectorAll('p, ul').length).toBe(1);
    expect(target.textContent?.trim()).toBe('Rewritten');

    scheduler.dispose();
    void win.close();
  });

  it('marks a newly sent message with wk-enter but never the turns restored on reload', async () => {
    const { win, doc } = createDoc();
    const restoredTask: StoredTaskRecord = {
      id: 'task-restored',
      conversationId: 'conv-1',
      resourceKey: 'tab:77',
      tabId: 77,
      status: 'completed',
      phase: 'done',
      statusText: 'Done',
      limits: {
        browserAgentMaxSteps: 30,
        browserAgentTruncationLimit: 20_000,
        agentMaxTopicReads: 8,
        agentReadLimit: 30_000,
        forumContextLimit: 30_000,
        summaryBatchLimit: 55_000,
        agentMode: 'ask',
        agentSaveScriptsWithoutAsking: false,
        agentShareCookieValues: false,
        agentPageToolsEnabled: true,
        developerMode: false
      },
      summary: {
        id: 'task-restored',
        taskId: 'task-restored',
        tabId: 77,
        prompt: 'What is on this page?',
        status: 'completed',
        origin: 'typed',
        pageUrl: 'https://example.com/page',
        pageTitle: 'Example Page',
        stepCount: 1,
        usage: { inputTokens: 10, outputTokens: 20 },
        answer: 'Restored answer.',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: ['example.com'],
      createdAt: 1,
      updatedAt: 2,
      startedAt: 1,
      completedAt: 2
    };
    const cfg = makeConfig();
    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-motion',
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { action: string };
          switch (req.action) {
            case 'getConfig':
              return { success: true, data: cfg };
            case 'getPageContext':
              return {
                success: true,
                data: {
                  tabId: 77,
                  url: 'https://example.com/page',
                  title: 'Example Page',
                  host: 'example.com',
                  kind: 'ordinaryPage',
                  adapter: null
                }
              };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [restoredTask] } };
            case 'listPendingConfirmations':
              return { success: true, data: { confirmations: [] } };
            case 'listPendingScriptApprovals':
              return { success: true, data: { approvals: [] } };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() }
      }
    };

    const handle = initSidePanel({ doc, search: '?tabId=77', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;

    const slot = doc.getElementById('messages-slot') as HTMLElement;
    expect(slot.textContent).toContain('Restored answer.');
    expect(slot.querySelectorAll('.wk-enter').length).toBe(0);

    const input = doc.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]') as HTMLTextAreaElement;
    input.value = 'A new question';
    input.dispatchEvent(new win.Event('input') as unknown as Event);
    doc.querySelector<HTMLButtonElement>('[data-testid="composer-send"]')?.click();

    // The restored question is its run card's title; the new one is a bubble until its run starts.
    await vi.waitFor(() => {
      expect(slot.querySelectorAll('.wk-user-bubble').length).toBe(1);
    });
    const restoredCard = slot.querySelector('[data-task-id="task-restored"]');
    expect(restoredCard?.querySelector('h2')?.textContent).toBe('What is on this page?');
    const bubble = slot.querySelector('.wk-user-bubble');
    expect(bubble?.textContent).toBe('A new question');
    expect(bubble?.classList.contains('wk-enter')).toBe(true);
    expect(restoredCard?.classList.contains('wk-enter')).toBe(false);

    handle.dispose();
    void win.close();
  });
});

describe('Motion: agent steps and cards enter once, restored ones do not', () => {
  const step = (n: number): StoredTaskRecord['steps'][number] => ({
    stepNumber: n,
    toolCallId: `call-${n}`,
    toolName: 'read_page',
    argumentsJson: '{}',
    resultSummary: 'Read the page',
    isError: false,
    truncated: false,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z'
  });
  const buildTask = (status: 'running' | 'completed', steps: number, answer?: string): StoredTaskRecord => ({
    id: 'task-m',
    conversationId: 'conv-1',
    resourceKey: 'tab:77',
    tabId: 77,
    status,
    phase: status === 'running' ? 'tool' : 'done',
    statusText: status,
    limits: {
      browserAgentMaxSteps: 30,
      browserAgentTruncationLimit: 20_000,
      agentMaxTopicReads: 8,
      agentReadLimit: 30_000,
      forumContextLimit: 30_000,
      summaryBatchLimit: 55_000,
      agentMode: 'ask',
      agentSaveScriptsWithoutAsking: false,
      agentShareCookieValues: false,
      agentPageToolsEnabled: true,
      developerMode: false
    },
    summary: {
      id: 'task-m',
      taskId: 'task-m',
      tabId: 77,
      prompt: 'Read it',
      status,
      origin: 'typed',
      pageUrl: 'https://example.com/page',
      pageTitle: 'Example Page',
      stepCount: steps,
      usage: { inputTokens: 1, outputTokens: 1 },
      ...(answer ? { answer } : {}),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    steps: Array.from({ length: steps }, (_, i) => step(i + 1)),
    cookiesScrubbed: true,
    touchedHosts: ['example.com'],
    createdAt: 1,
    updatedAt: 2,
    startedAt: 1,
    completedAt: 2
  });

  it('animates a step, the result card and a live confirmation card, but not the ones restored on open', async () => {
    const { win, doc } = createDoc();
    let current = buildTask('running', 1);
    const cfg = makeConfig();
    const listeners: Array<(m: unknown, sender: unknown, send: (r?: unknown) => void) => unknown> = [];
    const pageContext = {
      tabId: 77,
      url: 'https://example.com/page',
      title: 'Example Page',
      host: 'example.com',
      kind: 'ordinaryPage',
      adapter: null
    };
    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-motion-steps',
        sendMessage: vi.fn(async (msg: unknown) => {
          switch ((msg as { action: string }).action) {
            case 'getConfig':
              return { success: true, data: cfg };
            case 'getPageContext':
              return { success: true, data: pageContext };
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [current] } };
            case 'getTask':
              return { success: true, data: { task: current } };
            case 'listPendingConfirmations':
              return {
                success: true,
                data: {
                  confirmations: [
                    { requestId: 'req-old', taskId: 'task-m', kind: 'write', toolName: 'page_click', title: 'Restored ask', createdAt: 1 }
                  ]
                }
              };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn((l: (typeof listeners)[number]) => void listeners.push(l)), removeListener: vi.fn() }
      }
    };
    const handle = initSidePanel({ doc, search: '?tabId=77', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;
    const slot = doc.getElementById('messages-slot') as HTMLElement;
    const card = doc.getElementById('confirmation-card') as HTMLElement;
    expect(slot.querySelectorAll('[data-testid="tool-row"]').length).toBe(1);
    expect(slot.querySelectorAll('.wk-enter').length).toBe(0);
    expect(card.hidden).toBe(false);
    expect(card.classList.contains('wk-enter')).toBe(false);

    current = buildTask('completed', 2, 'All done.');
    for (const l of listeners) {
      l({ action: 'taskUpdated', task: current.summary }, {}, () => {});
    }
    await vi.waitFor(() => expect(slot.querySelectorAll('[data-testid="tool-row"]').length).toBe(2));
    const rows = slot.querySelectorAll('[data-testid="tool-row"]');
    expect(rows[0]?.classList.contains('wk-enter')).toBe(false);
    expect(rows[1]?.classList.contains('wk-enter')).toBe(true);
    expect(slot.querySelector('.wk-task-turn')?.classList.contains('wk-enter')).toBe(false);
    expect(slot.querySelector('.wk-answer-card')?.classList.contains('wk-enter')).toBe(true);

    for (const l of listeners) {
      l(
        {
          action: 'confirmationRequested',
          request: { requestId: 'req-new', taskId: 'task-m', kind: 'write', toolName: 'page_click', createdAt: 2 }
        },
        {},
        () => {}
      );
    }
    expect(card.hidden).toBe(false);
    expect(card.classList.contains('wk-enter')).toBe(true);
    card.querySelector<HTMLButtonElement>('.wk-btn-primary')?.click();
    expect(card.hidden).toBe(true);
    expect(card.classList.contains('wk-enter')).toBe(false);

    handle.dispose();
    void win.close();
  });
});

describe('Stop clears a pending Ask card', () => {
  const task = (status: 'running' | 'completed' | 'cancelled' | 'failed'): StoredTaskRecord =>
    ({
      id: 'task-s',
      conversationId: 'conv-s',
      resourceKey: 'tab:77',
      tabId: 77,
      status,
      phase: status === 'running' ? 'tool' : 'done',
      statusText: status,
      summary: {
        id: 'task-s',
        taskId: 'task-s',
        tabId: 77,
        prompt: 'Click it',
        status,
        origin: 'typed',
        pageUrl: 'https://example.com/page',
        pageTitle: 'Example Page',
        stepCount: 0,
        usage: { inputTokens: 1, outputTokens: 1 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      steps: [],
      cookiesScrubbed: true,
      touchedHosts: ['example.com'],
      createdAt: 1,
      updatedAt: 2,
      startedAt: 1
    }) as unknown as StoredTaskRecord;

  async function boot(initial: StoredTaskRecord, pendingTaskId = 'task-s') {
    const { win, doc } = createDoc();
    let current = initial;
    const listeners: Array<(m: unknown, sender: unknown, send: (r?: unknown) => void) => unknown> = [];
    const sent: string[] = [];
    const msgs: Array<{ action: string; [k: string]: unknown }> = [];
    const chromeMock: SidePanelChromeApiLike = {
      runtime: {
        id: 'ext-stop-card',
        sendMessage: vi.fn(async (msg: unknown) => {
          const action = (msg as { action: string }).action;
          sent.push(action);
          msgs.push(msg as { action: string });
          switch (action) {
            case 'getConfig':
              return { success: true, data: makeConfig() };
            case 'getPageContext':
              return {
                success: true,
                data: {
                  tabId: 77,
                  url: 'https://example.com/page',
                  title: 'Example Page',
                  host: 'example.com',
                  kind: 'ordinaryPage',
                  adapter: null
                }
              };
            case 'startTask':
              return new Promise(() => {});
            case 'listScripts':
              return { success: true, data: { scripts: [] } };
            case 'listMenuCommands':
              return { success: true, data: { commands: [] } };
            case 'checkUserScripts':
              return { success: true, data: { available: true } };
            case 'listTasks':
              return { success: true, data: { tasks: [current] } };
            case 'getTask':
              return { success: true, data: { task: current } };
            case 'listPendingConfirmations':
              return {
                success: true,
                data: {
                  confirmations: [
                    { requestId: 'req-1', taskId: pendingTaskId, kind: 'write', toolName: 'page_click', title: 'Ask', createdAt: 1 }
                  ]
                }
              };
            default:
              return { success: true, data: {} };
          }
        }),
        onMessage: { addListener: vi.fn((l: (typeof listeners)[number]) => void listeners.push(l)), removeListener: vi.fn() }
      }
    };
    const handle = initSidePanel({ doc, search: '?tabId=77', chrome: chromeMock, hasHostPermissionFn: async () => true });
    await handle.ready;
    const card = doc.getElementById('confirmation-card') as HTMLElement;
    const emit = (m: unknown): void => {
      for (const l of listeners) {
        l(m, {}, () => {});
      }
    };
    return {
      win,
      doc,
      handle,
      card,
      sent,
      msgs,
      emit,
      setTask: (t: StoredTaskRecord) => {
        current = t;
      }
    };
  }

  it('hides the card, disarms its buttons and focuses the composer when Stop is pressed', async () => {
    const { win, doc, handle, card, sent } = await boot(task('running'));
    expect(card.hidden).toBe(false);
    const allow = card.querySelector<HTMLButtonElement>('.wk-btn-primary') as HTMLButtonElement;
    doc.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]')?.click();
    await vi.waitFor(() => expect(card.hidden).toBe(true));
    expect(card.querySelector('button')).toBeNull();
    expect(doc.activeElement).toBe(doc.querySelector('[data-testid="composer-input"], textarea'));
    expect(doc.getElementById('status')?.textContent).toBe('Stopped. The step waiting for you was not done.');
    allow.click();
    expect(sent).not.toContain('resolveConfirmation');
    handle.dispose();
    void win.close();
  });

  it('hides the card when its task ends or fails while the card is pending', async () => {
    const { win, handle, card, emit, setTask, sent } = await boot(task('running'));
    expect(card.hidden).toBe(false);
    const failed = task('failed');
    setTask(failed);
    emit({ action: 'taskUpdated', task: failed.summary });
    await vi.waitFor(() => expect(card.hidden).toBe(true));
    expect(sent).not.toContain('resolveConfirmation');
    handle.dispose();
    void win.close();
  });

  it('does not show a restored card for a run that has already stopped', async () => {
    const { win, handle, card, sent } = await boot(task('cancelled'));
    expect(card.hidden).toBe(true);
    expect(card.querySelector('button')).toBeNull();
    expect(sent).not.toContain('resolveConfirmation');
    handle.dispose();
    void win.close();
  });

  it("keeps another run's card when Stop stops this run", async () => {
    const { win, handle, card, msgs, doc } = await boot(task('running'), 'task-other');
    expect(card.hidden).toBe(false);
    doc.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]')?.click();
    await vi.waitFor(() => expect(msgs.some(m => m.action === 'stopTask')).toBe(true));
    expect(card.hidden).toBe(false);
    expect(card.querySelector('button')).not.toBeNull();
    expect(msgs.find(m => m.action === 'stopTask')).toMatchObject({ payload: { taskId: 'task-s' } });
    handle.dispose();
    void win.close();
  });

  it("stops the card's own run when the panel has no active task, so the background stops waiting", async () => {
    const { win, handle, card, msgs, doc } = await boot(task('completed'), 'task-other');
    expect(card.hidden).toBe(false);
    // A run is starting (no task id yet) while the card of another task is up.
    (doc.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement).value = 'Go';
    doc.querySelector<HTMLButtonElement>('[data-testid="composer-send"]')?.click();
    await vi.waitFor(() => expect(msgs.some(m => m.action === 'startTask')).toBe(true));
    doc.querySelector<HTMLButtonElement>('[data-testid="composer-stop"]')?.click();
    await vi.waitFor(() => expect(card.hidden).toBe(true));
    expect(msgs.find(m => m.action === 'stopTask')).toMatchObject({ payload: { taskId: 'task-other' } });
    handle.dispose();
    void win.close();
  });
});
