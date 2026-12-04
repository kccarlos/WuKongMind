// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNetworkHook } from '../../src/content/network-hook-core';
import {
  PageBridgeError,
  capturePageStateSnapshot,
  extractPageFacts,
  handlePageBridgeMessage,
  injectCss,
  installPageBridge,
  readPage,
  resetPageBridgeState,
  waitFor
} from '../../src/content/page-bridge-core';

describe('content/page-bridge-core', () => {
  beforeEach(() => {
    document.documentElement.lang = 'en';
    document.documentElement.className = '';
    document.head.replaceChildren();
    document.body.replaceChildren();
    document.title = 'Test Page';
    document.adoptedStyleSheets = [];
    resetPageBridgeState(document);
  });

  afterEach(() => {
    resetPageBridgeState(document);
    vi.unstubAllGlobals();
  });

  it('marks cut structure text and keeps the target of a link inside a heading', () => {
    const h2 = document.createElement('h2');
    const link = document.createElement('a');
    link.setAttribute('href', '/shop/terra-15');
    link.textContent = 'Terra 15';
    h2.appendChild(link);
    const p = document.createElement('p');
    p.textContent = `${'word '.repeat(60)}end`;
    const short = document.createElement('p');
    short.textContent = 'Short paragraph.';
    document.body.append(h2, p, short);

    const res = readPage({ mode: 'structure' }, document);
    expect(res.content).toContain('[h2 h2] Terra 15 -> /shop/terra-15');
    const cutLine = res.content.split('\n').find(line => line.includes('word word'));
    expect(cutLine?.endsWith('…')).toBe(true);
    expect(cutLine).not.toContain('end');
    expect(res.content).toMatch(/\] Short paragraph\.$/m);
  });

  it('reads page structure with landmarks, headings, links, password masking, open shadow DOM, scoping, and truncation', () => {
    const main = document.createElement('main');
    const h1 = document.createElement('h1');
    h1.textContent = 'Dashboard';
    const link = document.createElement('a');
    link.href = 'https://example.com/docs';
    link.textContent = 'Docs';
    const pw = document.createElement('input');
    pw.type = 'password';
    pw.name = 'secret_pw';
    pw.value = 'SuperSecret123!';
    const hiddenDiv = document.createElement('div');
    hiddenDiv.hidden = true;
    hiddenDiv.textContent = 'Should not appear';

    const host = document.createElement('div');
    host.id = 'shadow-host';
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowBtn = document.createElement('button');
    shadowBtn.textContent = 'Shadow Action';
    shadow.appendChild(shadowBtn);

    main.append(h1, link, pw, hiddenDiv, host);
    document.body.appendChild(main);

    const res = readPage({ mode: 'structure' }, document);
    expect(res.mode).toBe('structure');
    expect(res.content).toContain('Page: Test Page');
    expect(res.content).toContain('[h1 h1] Dashboard');
    expect(res.content).toContain('[link a] "Docs" -> https://example.com/docs');
    expect(res.content).toContain('value=[masked]');
    expect(res.content).not.toContain('SuperSecret123!');
    expect(res.content).not.toContain('Should not appear');
    expect(res.content).toContain('[shadow-root #shadow-host]');
    expect(res.content).toContain('Shadow Action');
    expect(res.snapshot.linkCount).toBe(1);

    // Deterministic truncation
    const truncated = readPage({ mode: 'structure', maxChars: 60 }, document);
    expect(truncated.truncated).toBe(true);
    expect(truncated.content.length).toBeLessThanOrEqual(60);

    // Selector errors
    expect(() => readPage({ selector: '[invalid' }, document)).toThrowError(PageBridgeError);
    expect(() => readPage({ selector: '#does-not-exist' }, document)).toThrowError(PageBridgeError);
  });

  it('extracts visible text skipping script/style/noscript/template/hidden and sanitizes html without mutating live DOM', () => {
    const container = document.createElement('section');
    container.id = 'article';
    const p = document.createElement('p');
    p.textContent = 'Visible paragraph.';
    const script = document.createElement('script');
    script.textContent = 'window.evil = true;';
    const noscript = document.createElement('noscript');
    noscript.textContent = 'No JS text';
    const hidden = document.createElement('span');
    hidden.setAttribute('hidden', '');
    hidden.textContent = 'Hidden text';
    const badLink = document.createElement('a');
    badLink.setAttribute('href', 'javascript:alert(1)');
    badLink.setAttribute('onclick', 'steal()');
    badLink.textContent = 'Click';
    const iframe = document.createElement('iframe');
    iframe.setAttribute('srcdoc', '<script>x()</script>');

    container.append(p, script, noscript, hidden, badLink, iframe);
    document.body.appendChild(container);

    const textRes = readPage({ mode: 'text', selector: '#article' }, document);
    expect(textRes.content).toContain('Visible paragraph.');
    expect(textRes.content).toContain('Click');
    expect(textRes.content).not.toContain('window.evil');
    expect(textRes.content).not.toContain('No JS text');
    expect(textRes.content).not.toContain('Hidden text');

    const htmlRes = readPage({ mode: 'html', selector: '#article' }, document);
    expect(htmlRes.content).toContain('Visible paragraph.');
    expect(htmlRes.content).not.toContain('<script');
    expect(htmlRes.content).not.toContain('<noscript');
    expect(htmlRes.content).not.toContain('onclick');
    expect(htmlRes.content).not.toContain('javascript:');
    expect(htmlRes.content).not.toContain('srcdoc');

    // Live DOM remained completely untouched!
    expect(container.querySelector('script')).not.toBeNull();
    expect(badLink.getAttribute('onclick')).toBe('steal()');
    expect(iframe.getAttribute('srcdoc')).toBe('<script>x()</script>');
  });

  it('captures exact 7-metric PageStateSnapshot including overflow lock, visible images, form controls, and bridged pageErrorCount', () => {
    const hook = installNetworkHook(window);
    try {
      const a = document.createElement('a');
      a.href = 'https://example.com';
      a.textContent = 'Example link';
      const hiddenInput = document.createElement('input');
      hiddenInput.type = 'hidden';
      const textInput = document.createElement('input');
      textInput.type = 'text';
      const btn = document.createElement('button');
      btn.textContent = 'Submit';
      const img = document.createElement('img');
      img.src = 'https://example.com/a.png';
      Object.defineProperty(img, 'offsetWidth', { value: 120, configurable: true });
      Object.defineProperty(img, 'offsetHeight', { value: 80, configurable: true });

      document.body.append(a, hiddenInput, textInput, btn, img);
      Object.defineProperty(document.documentElement, 'scrollHeight', { value: 2_000, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

      // Simulate uncaught page error in MAIN world
      window.dispatchEvent(new Event('error'));
      window.dispatchEvent(new Event('unhandledrejection'));

      const snap = capturePageStateSnapshot(document);
      expect(snap.linkCount).toBe(1);
      expect(snap.formControlCount).toBe(2); // excludes type="hidden"
      expect(snap.visibleImageCount).toBe(1);
      expect(snap.documentHeight).toBe(2_000);
      expect(snap.isScrollable).toBe(true);
      expect(snap.textLength).toBeGreaterThan(0);
      expect(snap.pageErrorCount).toBe(2);

      // Overflow hidden locks scrollability
      document.documentElement.style.overflowY = 'hidden';
      const lockedSnap = capturePageStateSnapshot(document, { pageErrorCount: 0 });
      expect(lockedSnap.isScrollable).toBe(false);
      expect(lockedSnap.pageErrorCount).toBe(0);
    } finally {
      document.documentElement.style.overflowY = '';
      hook.dispose();
    }
  });

  it('injects, idempotently replaces, and removes CSS via adoptedStyleSheets (including open Shadow DOM) with <style> fallback', () => {
    const existingSheet = new CSSStyleSheet();
    existingSheet.replaceSync('body { margin: 0; }');
    document.adoptedStyleSheets = [existingSheet];

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);

    const first = injectCss({ id: 'theme', css: 'body { color: black; }' }, document);
    expect(first).toMatchObject({ id: 'theme', applied: true, method: 'adoptedStyleSheets', appliedRootCount: 2, usedFallback: false });
    expect(document.adoptedStyleSheets).toHaveLength(2);
    expect(document.adoptedStyleSheets[0]).toBe(existingSheet);
    expect(shadow.adoptedStyleSheets).toHaveLength(1);

    // Idempotent replace does NOT duplicate sheets
    const second = injectCss({ id: 'theme', css: 'body { color: gold; }' }, document);
    expect(second.appliedRootCount).toBe(2);
    expect(document.adoptedStyleSheets).toHaveLength(2);
    expect(shadow.adoptedStyleSheets).toHaveLength(1);

    // Remove cleans up document & shadow root while keeping host sheet
    const removed = injectCss({ id: 'theme', remove: true }, document);
    expect(removed).toMatchObject({ id: 'theme', applied: false, removed: true });
    expect(document.adoptedStyleSheets).toEqual([existingSheet]);
    expect(shadow.adoptedStyleSheets).toEqual([]);

    // Fallback path when adoptedStyleSheets setter throws
    const origDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'adoptedStyleSheets');
    Object.defineProperty(document, 'adoptedStyleSheets', {
      configurable: true,
      get() {
        throw new Error('Blocked');
      },
      set() {
        throw new Error('Blocked');
      }
    });
    try {
      const fb = injectCss({ id: 'fallback-1', css: 'p { font-size: 14px; }' }, document);
      expect(fb).toMatchObject({ id: 'fallback-1', applied: true, method: 'styleElement', usedFallback: true });
      const styleEl = document.querySelector('style[data-wukong-css-id="fallback-1"]');
      expect(styleEl?.textContent).toBe('p { font-size: 14px; }');

      const fbRemoved = injectCss({ id: 'fallback-1', action: 'remove' }, document);
      expect(fbRemoved).toMatchObject({ removed: true, method: 'styleElement', usedFallback: true });
      expect(document.querySelector('style[data-wukong-css-id="fallback-1"]')).toBeNull();
    } finally {
      if (origDesc) {
        Object.defineProperty(document, 'adoptedStyleSheets', origDesc);
      } else {
        delete (document as { adoptedStyleSheets?: unknown }).adoptedStyleSheets;
      }
    }
  });

  it('waits for immediate match, async MutationObserver match, removal, timeout, and AbortSignal', async () => {
    const existing = document.createElement('div');
    existing.id = 'already-there';
    existing.textContent = 'Ready now';
    document.body.appendChild(existing);

    // Immediate match
    const immediate = await waitFor({ selector: '#already-there', text: 'Ready' }, document);
    expect(immediate).toMatchObject({ matched: true, timedOut: false, elapsedMs: 0 });

    // Async mutation match
    const asyncPromise = waitFor({ selector: '.dynamic-item', state: 'visible', timeoutMs: 2_000 }, document);
    setTimeout(() => {
      const el = document.createElement('div');
      el.className = 'dynamic-item';
      el.textContent = 'Appeared';
      document.body.appendChild(el);
    }, 15);
    const asyncRes = await asyncPromise;
    expect(asyncRes.matched).toBe(true);
    expect(asyncRes.timedOut).toBe(false);

    // Timeout
    const timedOut = await waitFor({ selector: '#never-appears', timeoutMs: 30 }, document);
    expect(timedOut).toMatchObject({ matched: false, timedOut: true });

    // AbortSignal
    const controller = new AbortController();
    const abortPromise = waitFor({ selector: '#also-never', timeoutMs: 5_000 }, document, controller.signal);
    controller.abort();
    const aborted = await abortPromise;
    expect(aborted).toMatchObject({ matched: false, timedOut: false, aborted: true });
  });

  it('extracts PageFacts including Discourse/WordPress/Reddit markers, RSS/Atom/JSON feeds, and looksLikeThread', () => {
    const gen = document.createElement('meta');
    gen.name = 'generator';
    gen.content = 'Discourse 3.4.0';
    const rss = document.createElement('link');
    rss.rel = 'alternate';
    rss.type = 'application/rss+xml';
    rss.href = 'https://forum.example.com/latest.rss';
    rss.title = 'Latest RSS';
    const jsonFeed = document.createElement('link');
    jsonFeed.rel = 'alternate';
    jsonFeed.type = 'application/feed+json';
    jsonFeed.href = 'https://forum.example.com/feed.json';
    const setup = document.createElement('meta');
    setup.id = 'data-discourse-setup';
    setup.setAttribute('data-base-uri', '/forum');
    const preloaded = document.createElement('div');
    preloaded.id = 'data-preloaded';
    preloaded.setAttribute('data-preloaded', JSON.stringify({ currentUser: JSON.stringify({ username: 'alice' }) }));
    const ld = document.createElement('script');
    ld.type = 'application/ld+json';
    ld.textContent = JSON.stringify({ '@type': 'DiscussionForumPosting', headline: 'Topic' });

    document.head.append(gen, rss, jsonFeed, setup, ld);
    document.body.appendChild(preloaded);

    const facts = extractPageFacts(document);
    expect(facts.meta.generator).toBe('Discourse 3.4.0');
    expect(facts.elements['data-discourse-setup']?.baseUri).toBe('/forum');
    expect(facts.elements['data-preloaded']?.['preloaded:currentUser.username']).toBe('alice');
    expect(facts.feeds).toHaveLength(2);
    expect(facts.links['alternate:rss']).toBe('https://forum.example.com/latest.rss');
    expect(facts.links['alternate:json']).toBe('https://forum.example.com/feed.json');
    expect(facts.looksLikeThread).toBe(true);
  });

  it('reports the frame URL with a selection and a picked element, so site rules can be checked on send', async () => {
    document.body.innerHTML = '<p id="p">Hello there</p>';
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('p') as HTMLElement);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    expect(await handlePageBridgeMessage({ action: 'pageBridge.selection' }, document)).toEqual({
      success: true,
      data: { text: 'Hello there', url: document.URL }
    });

    const picking = handlePageBridgeMessage({ action: 'pageBridge.pickElement' }, document);
    document.getElementById('p')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(await picking).toMatchObject({ success: true, data: { picked: true, url: document.URL } });
  });

  it('dispatches runtime messages idempotently and ignores non-pageBridge messages', async () => {
    const pingRes = await handlePageBridgeMessage({ action: 'pageBridge.ping' }, document);
    expect(pingRes).toEqual({ success: true, data: { ready: true } });

    const listeners: Array<
      (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void) => boolean | undefined
    > = [];
    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: (
            fn: (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void) => boolean | undefined
          ) => {
            listeners.push(fn);
          },
          removeListener: (
            fn: (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void) => boolean | undefined
          ) => {
            const idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
          }
        }
      }
    });

    const handle1 = installPageBridge(document);
    const handle2 = installPageBridge(document);
    expect(handle1.installed).toBe(true);
    expect(handle2.installed).toBe(true);
    // Idempotent: only 1 listener registered
    expect(listeners).toHaveLength(1);

    const listener = listeners[0];
    expect(listener).toBeDefined();
    if (listener) {
      // Unrelated action returns undefined so other listeners handle it
      expect(listener({ action: 'getConfig' }, {}, () => {})).toBeUndefined();

      // Recognized pageBridge action returns true and responds asynchronously
      const response = await new Promise<unknown>(resolve => {
        const keptOpen = listener({ action: 'pageBridge.ping' }, {}, resolve);
        expect(keptOpen).toBe(true);
      });
      expect(response).toEqual({ success: true, data: { ready: true } });
    }

    handle1.dispose();
    expect(listeners).toHaveLength(0);
  });

  it('strips <template> XSS payloads and masks password input values in html mode without mutating live DOM (H2, H3)', () => {
    const root = document.createElement('div');
    root.id = 'live-root';

    const tpl = document.createElement('template');
    tpl.id = 'tpl1';
    const tplScript = document.createElement('script');
    tplScript.textContent = "alert('tpl')";
    const tplImg = document.createElement('img');
    tplImg.setAttribute('src', 'x');
    tplImg.setAttribute('onerror', "alert('tpl_err')");
    const tplLink = document.createElement('a');
    tplLink.setAttribute('href', "javascript:alert('tpl_js')");
    tplLink.textContent = 't';
    tpl.content.append(tplScript, tplImg, tplLink);

    const pwLower = document.createElement('input');
    pwLower.id = 'pw1';
    pwLower.setAttribute('type', 'password');
    pwLower.setAttribute('value', 's3cr3t_html_pw');

    const pwUpper = document.createElement('input');
    pwUpper.id = 'pw2';
    pwUpper.setAttribute('type', 'PASSWORD');
    pwUpper.setAttribute('value', 's3cr3t_upper_pw');

    const safeP = document.createElement('p');
    safeP.textContent = 'Safe body';

    root.append(tpl, pwLower, pwUpper, safeP);
    document.body.appendChild(root);

    const htmlRes = readPage({ mode: 'html', selector: '#live-root' }, document);
    expect(htmlRes.content).toContain('Safe body');
    expect(htmlRes.content).not.toContain('<template');
    expect(htmlRes.content).not.toContain("alert('tpl')");
    expect(htmlRes.content).not.toContain('onerror');
    expect(htmlRes.content).not.toContain('javascript:');
    expect(htmlRes.content).not.toContain('s3cr3t_html_pw');
    expect(htmlRes.content).not.toContain('s3cr3t_upper_pw');
    expect(htmlRes.content).toContain('value="[masked]"');

    // Direct selector on <template> returns empty string
    const directTpl = readPage({ mode: 'html', selector: '#tpl1' }, document);
    expect(directTpl.content).toBe('');

    // Live DOM untouched
    expect(root.querySelector('#tpl1')).not.toBeNull();
    expect(pwLower.getAttribute('value')).toBe('s3cr3t_html_pw');
  });

  it('handles special CSS IDs and non-writable adoptedStyleSheets rollback cleanly in injectCss fallback (H4, M2)', () => {
    const origDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'adoptedStyleSheets');
    Object.defineProperty(document, 'adoptedStyleSheets', {
      configurable: true,
      get() {
        return [];
      },
      set() {
        throw new TypeError('read-only');
      }
    });

    try {
      const specialIds = ['a"b]c', 'a\\b"c]d', 'x[data-foo="1"]', 'line1"\nline2]c'];
      for (const id of specialIds) {
        const applied = injectCss({ id, css: 'body { opacity: 0.9; }' }, document);
        expect(applied).toMatchObject({ id, applied: true, method: 'styleElement', usedFallback: true });

        const replaced = injectCss({ id, css: 'body { opacity: 0.8; }' }, document);
        expect(replaced).toMatchObject({ id, applied: true, method: 'styleElement', usedFallback: true });

        const matching = Array.from(document.querySelectorAll('style[data-wukong-css-id]')).filter(
          el => el.getAttribute('data-wukong-css-id') === id
        );
        expect(matching).toHaveLength(1);
        expect(matching[0]?.textContent).toBe('body { opacity: 0.8; }');

        const removed = injectCss({ id, remove: true }, document);
        expect(removed).toMatchObject({ id, applied: false, removed: true, method: 'styleElement', usedFallback: true });
      }
      expect(document.querySelectorAll('style[data-wukong-css-id]')).toHaveLength(0);
    } finally {
      if (origDesc) {
        Object.defineProperty(document, 'adoptedStyleSheets', origDesc);
      } else {
        delete (document as { adoptedStyleSheets?: unknown }).adoptedStyleSheets;
      }
    }
  });

  it('validates waitFor state (M3), guards maxChars NaN (M4), counts case-insensitive hidden inputs & hidden-ancestor images (M5), and includes ShadowRoot direct text (L1)', async () => {
    // M3: unknown state rejected cleanly
    const badWait = await handlePageBridgeMessage(
      { action: 'pageBridge.waitFor', payload: { selector: '#never-exists', state: 'bogus_state', timeoutMs: 30 } },
      document
    );
    expect(badWait).toMatchObject({ success: false, code: 'invalidArguments' });

    // M4 + L1: structure mode with maxChars: NaN + direct text node in ShadowRoot
    const host = document.createElement('div');
    host.id = 'direct-shadow-host';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(document.createTextNode('SHADOW_DIRECT_TEXT_NODE'));
    const p = document.createElement('p');
    p.textContent = 'Normal text';
    document.body.append(p, host);

    const nanRes = readPage({ mode: 'structure', maxChars: Number.NaN }, document);
    expect(nanRes.truncated).toBe(false);
    expect(nanRes.content).toContain('Normal text');
    expect(nanRes.content).toContain('SHADOW_DIRECT_TEXT_NODE');

    // M5: uppercase <input type="HIDDEN"> excluded & <img> inside display:none / opacity:0 ancestors excluded
    const upperHidden = document.createElement('input');
    upperHidden.setAttribute('type', 'HIDDEN');
    const visibleInput = document.createElement('input');
    visibleInput.setAttribute('type', 'text');

    const makeImg = (): HTMLImageElement => {
      const img = document.createElement('img');
      img.src = 'https://example.com/pic.png';
      Object.defineProperty(img, 'offsetWidth', { value: 100, configurable: true });
      Object.defineProperty(img, 'offsetHeight', { value: 100, configurable: true });
      return img;
    };

    const visibleImg = makeImg();
    const hiddenParent = document.createElement('div');
    hiddenParent.setAttribute('style', 'display: none');
    hiddenParent.appendChild(makeImg());
    const opacityParent = document.createElement('div');
    opacityParent.setAttribute('style', 'opacity: 0');
    opacityParent.appendChild(makeImg());

    document.body.append(upperHidden, visibleInput, visibleImg, hiddenParent, opacityParent);

    const snap = capturePageStateSnapshot(document, { pageErrorCount: 0 });
    expect(snap.formControlCount).toBe(1);
    expect(snap.visibleImageCount).toBe(1);
  });

  it('safely extracts custom PageFactKeys meta/links containing quotes, brackets, and newlines without throwing DOMException (W2-L1)', () => {
    const specialMeta = document.createElement('meta');
    specialMeta.setAttribute('name', 'a"b]c');
    specialMeta.setAttribute('content', 'meta-val-1');

    const nlMeta = document.createElement('meta');
    nlMeta.setAttribute('property', 'line1\nline2');
    nlMeta.setAttribute('content', 'meta-val-2');

    const specialLink = document.createElement('link');
    specialLink.setAttribute('rel', 'x"y]z');
    specialLink.setAttribute('href', 'https://example.com/special');

    const tokenLink = document.createElement('link');
    tokenLink.setAttribute('rel', 'prev canonical');
    tokenLink.setAttribute('href', 'https://example.com/canon');

    document.head.append(specialMeta, nlMeta, specialLink, tokenLink);

    const facts = extractPageFacts(document, {
      meta: ['a"b]c', 'line1\nline2', 'missing"key]'],
      links: ['x"y]z', 'canonical', 'missing"rel]'],
      elements: {},
      selectors: []
    });

    expect(facts.meta['a"b]c']).toBe('meta-val-1');
    expect(facts.meta['line1\nline2']).toBe('meta-val-2');
    expect(facts.links['x"y]z']).toBe('https://example.com/special');
    expect(facts.links.canonical).toBe('https://example.com/canon');
  });
});
