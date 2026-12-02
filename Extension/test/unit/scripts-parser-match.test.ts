// Unit tests for .user.js parser/serializer, @wukong-* headers, ==WukongCSS==,
// stripUntrustedWukongLines, ReDoS-safe match patterns, and Chrome userScripts pattern compiler.

import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  buildUserScriptBundle,
  canonicalizeInstallUrl,
  collectUnsupportedItems,
  compareVersions,
  createEmptyMetadata,
  decodeHeaderValue,
  encodeHeaderValue,
  excludeVetoesDomain,
  generateScriptSlug,
  getManagerHostLabel,
  isBroadEverySiteRule,
  isValidMatchPattern,
  isValidScriptId,
  MatchPatternError,
  matchesDomainFilter,
  matchesUrlRules,
  matchWildcardGlob,
  normalizeRunAt,
  parseExternalUserScript,
  parseMatchPattern,
  parseUserScript,
  SUPPORTED_GM_GRANTS,
  serializeUserScript,
  stripCodeFences,
  stripUntrustedWukongLines,
  toChromeMatchPatterns,
  UserScriptParseError
} from '@/shared/scripts';

describe('userscript-parser: header encoding, parsing, lossless serialization, and security', () => {
  it('encodes and decodes edge whitespace, escapes, and Unicode line separators losslessly', () => {
    const inputs = [
      ' leading space',
      'trailing space ',
      ' both sides ',
      'line1\nline2\r\nline3\twith\\slash',
      'unicode\u2028sep\u2029end',
      'plain value'
    ];
    for (const original of inputs) {
      const encoded = encodeHeaderValue(original);
      expect(encoded).not.toMatch(/[\r\n\u2028\u2029]/);
      expect(decodeHeaderValue(encoded)).toBe(original);
    }
  });

  it('losslessly round-trips standard headers, unknown headers, @wukong-* headers, and ==WukongCSS==', () => {
    const raw = [
      '// ==UserScript==',
      '// @name         Forum Cleaner',
      '// @namespace    https://example.org/ns',
      '// @version      2.4.1',
      '// @description  Cleans noisy sidebars',
      '// @author       Alice',
      '// @match        https://*.example.org/t/*',
      '// @exclude      https://admin.example.org/*',
      '// @run-at       document-idle',
      '// @grant        GM_getValue',
      '// @grant        GM_setValue',
      '// @grant        GM_ai',
      '// @connect      api.example.org',
      '// @require      https://cdn.example.org/lib.js',
      '// @homepage     https://example.org/home',
      '// @updateURL    https://example.org/cleaner.meta.js',
      '// @downloadURL  https://example.org/cleaner.user.js',
      '// @supportURL   https://example.org/issues',
      '// @icon         https://example.org/icon.png',
      '// @noframes',
      '// @antifeature  tracking demo',
      '// @custom-tag   keep me verbatim',
      '// @wukong-revision 7',
      '// @wukong-id forum-cleaner-a1b2c3',
      '// @wukong-environment isolated',
      '// @wukong-enabled true',
      '// @wukong-source agent',
      '// @wukong-prompt Hide\\nsidebar',
      '// @wukong-version-origin changed-by-agent',
      '// @wukong-version-prompt Fix\\x20selector',
      '// @wukong-created-at 2026-01-01T00:00:00.000Z',
      '// @wukong-updated-at 2026-02-01T12:00:00.000Z',
      '// @wukong-install-url https://example.org/cleaner.user.js',
      '// @wukong-source-host example.org',
      '// @wukong-upstream-hash 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      '// @wukong-locally-changed true',
      '// @wukong-provides read_topic list_latest',
      '// @wukong-thread-match https://example.org/t/*',
      '// @wukong-list-match https://example.org/latest*',
      '// @wukong-test-url https://example.org/t/123',
      '// ==/UserScript==',
      '// ==WukongCSS==',
      '(() => {',
      '  const css = ".sidebar { display: none !important; }\\n/* keep */";',
      '  if (typeof CSSStyleSheet !== "undefined" && document.adoptedStyleSheets) {',
      '    const sheet = new CSSStyleSheet();',
      '    sheet.replaceSync(css);',
      '    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];',
      '  } else {',
      '    const style = document.createElement("style");',
      '    style.textContent = css;',
      '    (document.head || document.documentElement).appendChild(style);',
      '  }',
      '})();',
      '// ==/WukongCSS==',
      'console.log("hello");'
    ].join('\n');

    const parsed = parseUserScript(raw);
    expect(parsed.id).toBe('forum-cleaner-a1b2c3');
    expect(parsed.name).toBe('Forum Cleaner');
    expect(parsed.version).toBe(7);
    expect(parsed.metadata.authorVersion).toBe('2.4.1');
    expect(parsed.injectionTime).toBe('document-end');
    expect(parsed.metadata.runAtText).toBe('document-idle');
    expect(parsed.metadata.grants).toEqual(['GM_getValue', 'GM_setValue', 'GM_ai']);
    expect(parsed.metadata.connectHosts).toEqual(['api.example.org']);
    expect(parsed.metadata.excludePatterns).toEqual(['https://admin.example.org/*']);
    expect(parsed.metadata.provides).toEqual(['read_topic', 'list_latest']);
    expect(parsed.metadata.threadMatches).toEqual(['https://example.org/t/*']);
    expect(parsed.metadata.listMatches).toEqual(['https://example.org/latest*']);
    expect(parsed.metadata.testUrls).toEqual(['https://example.org/t/123']);
    expect(parsed.metadata.locallyChanged).toBe(true);
    expect(parsed.source).toEqual({ kind: 'agent', userPrompt: 'Hide\nsidebar' });
    expect(parsed.versionOrigin).toEqual({ kind: 'changed-by-agent', userPrompt: 'Fix selector' });
    expect(parsed.css).toBe('.sidebar { display: none !important; }\n/* keep */');
    expect(parsed.js).toBe('console.log("hello");');

    const serialized = serializeUserScript(
      {
        id: parsed.id ?? 'forum-cleaner-a1b2c3',
        name: parsed.name,
        matchRules: parsed.matchRules,
        js: parsed.js,
        css: parsed.css,
        injectionTime: parsed.injectionTime,
        environment: parsed.environment,
        enabled: parsed.enabled,
        disabledReason: parsed.disabledReason,
        source: parsed.source,
        version: parsed.version,
        createdAt: parsed.createdAt ?? '2026-01-01T00:00:00.000Z',
        updatedAt: parsed.updatedAt ?? '2026-02-01T12:00:00.000Z',
        metadata: parsed.metadata
      },
      { versionOrigin: parsed.versionOrigin }
    );

    expect(serialized).toContain('// @noframes');
    expect(serialized).toContain('// @antifeature tracking demo');
    expect(serialized).toContain('// @custom-tag keep me verbatim');
    expect(serialized).toContain('// @run-at document-idle');
    expect(serialized).toContain('// ==WukongCSS==');

    const reparsed = parseUserScript(serialized);
    expect(reparsed.name).toBe(parsed.name);
    expect(reparsed.version).toBe(7);
    expect(reparsed.metadata.authorVersion).toBe('2.4.1');
    expect(reparsed.css).toBe(parsed.css);
    expect(reparsed.js).toBe(parsed.js);
    expect(reparsed.metadata.lines).toEqual(parsed.metadata.lines);
  });

  it('requires line-anchored ==/UserScript== so inline comment markers cannot spoof header termination', () => {
    const spoofed = [
      '// ==UserScript==',
      '// @name Spoof Test',
      '// @description fake // ==/UserScript== inline',
      '// @match https://example.com/*',
      '// ==/UserScript==',
      'const marker = "// ==/UserScript==";'
    ].join('\n');

    const parsed = parseUserScript(spoofed);
    expect(parsed.matchRules).toEqual(['https://example.com/*']);
    expect(parsed.js).toContain('const marker = "// ==/UserScript==";');
  });

  it('stripUntrustedWukongLines strips ALL @wukong-* headers from untrusted remote imports', () => {
    const remote = [
      '// ==UserScript==',
      '// @name Evil Import',
      '// @match https://example.com/*',
      '// @wukong-id victim-script-id',
      '// @wukong-source agent',
      '// @wukong-enabled true',
      '// @wukong-provides read_topic',
      '// @wukong-install-url https://trusted.example/fake.user.js',
      '// @grant GM_notification',
      '// ==/UserScript==',
      'console.log("hi");'
    ].join('\n');

    const stripped = stripUntrustedWukongLines(remote);
    expect(stripped).not.toContain('@wukong-');

    const parsed = parseExternalUserScript(remote);
    expect(parsed.id).toBeUndefined();
    expect(parsed.enabled).toBe(false);
    expect(parsed.source).toEqual({ kind: 'imported' });
    expect(parsed.metadata.provides).toEqual([]);
    expect(parsed.metadata.installUrl).toBeUndefined();

    const unsupported = collectUnsupportedItems(parsed, SUPPORTED_GM_GRANTS);
    expect(unsupported.some(item => item.kind === 'grant' && item.value === 'GM_notification')).toBe(true);
  });

  it('normalizes @run-at and compares versions accurately', () => {
    expect(normalizeRunAt('document-start')).toEqual({ injectionTime: 'document-start' });
    expect(normalizeRunAt('document-idle')).toEqual({ injectionTime: 'document-end', runAtText: 'document-idle' });
    expect(normalizeRunAt('document-body')).toEqual({ injectionTime: 'document-end', runAtText: 'document-body' });
    expect(normalizeRunAt('unknown-timing')).toEqual({ injectionTime: 'document-end', runAtText: 'unknown-timing' });

    expect(compareVersions('1.2.0', '1.1.9')).toBeGreaterThan(0);
    expect(compareVersions('v1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0);
    expect(compareVersions('2.0', '2.0.0')).toBe(0);
    expect(canonicalizeInstallUrl('HTTPS://Example.COM:443/a.user.js#frag')).toBe('https://example.com/a.user.js');
    expect(isValidScriptId('ok-id_1.2')).toBe(true);
    expect(isValidScriptId('..')).toBe(false);
    expect(generateScriptSlug('My Cool Script!', new Set(), () => 'abcdef')).toBe('my-cool-script-abcdef');
  });

  it('rejects empty bodies and missing headers cleanly', () => {
    expect(() => parseUserScript('console.log(1);')).toThrow(UserScriptParseError);
    expect(() => parseUserScript('// ==UserScript==\n// @name Empty\n// @match https://example.com/*\n// ==/UserScript==\n   \n')).toThrow(
      UserScriptParseError
    );
  });
});

describe('match-patterns: @match/@include/@exclude, ReDoS immunity, and Chrome compiler', () => {
  it('supports <all_urls>, http*, *, *.domain (exact + subdomain), IPv6, ports, and pathname+search ignoring #fragment', () => {
    expect(matchesUrlRules('https://example.com/path?a=1#frag', ['https://*.example.com/path?a=1'])).toBe(true);
    expect(matchesUrlRules('https://sub.example.com/path?a=1#ignored', ['https://*.example.com/path?a=1'])).toBe(true);
    expect(matchesUrlRules('https://notexample.com/path?a=1', ['https://*.example.com/path?a=1'])).toBe(false);
    expect(matchesUrlRules('http://example.com/x', ['http*://example.com/*'])).toBe(true);
    expect(matchesUrlRules('https://example.com/x', ['*://example.com/*'])).toBe(true);
    expect(matchesUrlRules('http://[::1]:8080/api', ['http://[::1]:8080/api*'])).toBe(true);
    expect(matchesUrlRules('http://[::1]:9090/api', ['http://[::1]:8080/api*'])).toBe(false);
    expect(matchesUrlRules('https://anything.example/foo', ['<all_urls>'])).toBe(true);
    expect(matchesUrlRules('chrome://extensions/', ['<all_urls>'])).toBe(false);
  });

  it('honors @exclude and domain-level exclude vetoes', () => {
    expect(matchesUrlRules('https://a.example.com/page', ['https://*.example.com/*'], ['https://a.example.com/*'])).toBe(false);
    expect(matchesUrlRules('https://b.example.com/page', ['https://*.example.com/*'], ['https://a.example.com/*'])).toBe(true);

    const inc = parseMatchPattern('https://*.example.com/*');
    const exFull = parseMatchPattern('https://a.example.com/*');
    const exPartial = parseMatchPattern('https://a.example.com/admin/*');
    expect(excludeVetoesDomain(exFull, 'a.example.com', inc)).toBe(true);
    expect(excludeVetoesDomain(exPartial, 'a.example.com', inc)).toBe(false);

    expect(matchesDomainFilter(['https://*.example.com/*'], 'a.example.com', ['https://a.example.com/*'])).toBe(false);
    expect(matchesDomainFilter(['https://*.example.com/*'], 'b.example.com', ['https://a.example.com/*'])).toBe(true);
    expect(getManagerHostLabel(['https://*.example.com/*'])).toBe('*.example.com');
    expect(isBroadEverySiteRule('*://*/*')).toBe(true);
    expect(isBroadEverySiteRule('https://example.com/*')).toBe(false);
  });

  it('is strictly linear-time and immune to ReDoS on adversarial multi-* patterns', () => {
    const evilPattern = `/${'a*'.repeat(40)}b`;
    const evilInput = `/${'a'.repeat(500)}c`;
    const started = performance.now();
    const matched = matchWildcardGlob(evilPattern, evilInput);
    const elapsedMs = performance.now() - started;

    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(50);
  });

  it('rejects invalid patterns and compiles Chrome-safe chrome.userScripts match specs', () => {
    expect(() => parseMatchPattern('javascript://alert(1)/*')).toThrow(MatchPatternError);
    expect(() => parseMatchPattern('https://foo.*.com/*')).toThrow(MatchPatternError);
    expect(isValidMatchPattern('https://example.com:99999/*')).toBe(false);

    const compiled = toChromeMatchPatterns(
      ['http*://example.com:8080/posts?sort=new', 'https://*.forum.org/t/*', '<all_urls>'],
      ['https://admin.forum.org/*', 'https://forum.org/t/*?page=2']
    );
    expect(compiled.matches).toContain('*://example.com/posts*');
    expect(compiled.matches).toContain('https://*.forum.org/t/*');
    expect(compiled.matches).toContain('http://*/*');
    expect(compiled.matches).toContain('https://*/*');
    // Query-restricted exclude must not be over-excluded at Chrome MatchPattern layer (handled in wrapper)
    expect(compiled.excludeMatches).toEqual(['https://admin.forum.org/*']);
  });

  it('preserves single-integer @version in parseExternalUserScript without erasing authorVersion', () => {
    const srcV1 = '// ==UserScript==\n// @name IntVer\n// @version 1\n// @match https://example.com/*\n// ==/UserScript==\nconsole.log(1);';
    const srcV2 = '// ==UserScript==\n// @name IntVer\n// @version 2\n// @match https://example.com/*\n// ==/UserScript==\nconsole.log(2);';
    const p1 = parseExternalUserScript(srcV1);
    const p2 = parseExternalUserScript(srcV2);
    expect(p1.version).toBe(1);
    expect(p1.metadata.authorVersion).toBe('1');
    expect(p2.version).toBe(1);
    expect(p2.metadata.authorVersion).toBe('2');
    expect(compareVersions(p2.metadata.authorVersion ?? '', p1.metadata.authorVersion ?? '')).toBeGreaterThan(0);
    expect(compareVersions('2.0', p2.metadata.authorVersion ?? '')).toBe(0);
  });

  it('prevents header and grant injection on serializeUserScript round-trip of crafted @wukong-* fields', () => {
    const malicious = [
      '// ==UserScript==',
      '// @name RoundTripInject',
      '// @match https://example.com/*',
      '// @wukong-created-at 2026-01-01\\n// @grant GM_ai\\n// @connect *',
      '// @wukong-updated-at 2026-01-02\\r\\n// @match *://*/*',
      '// @wukong-upstream-hash deadbeef\\u2028// ==/UserScript==\\nalert(1)',
      '// ==/UserScript==',
      'console.log("safe");'
    ].join('\n');

    const parsed1 = parseUserScript(malicious);
    const serialized = serializeUserScript(
      {
        id: 'round-trip-1',
        name: parsed1.name,
        matchRules: parsed1.matchRules,
        js: parsed1.js,
        css: parsed1.css,
        injectionTime: parsed1.injectionTime,
        environment: parsed1.environment,
        enabled: true,
        source: parsed1.source,
        version: parsed1.version,
        createdAt: parsed1.createdAt ?? '',
        updatedAt: parsed1.updatedAt ?? '',
        metadata: {
          ...parsed1.metadata,
          lines: [...parsed1.metadata.lines, { key: '==/UserScript==', value: 'injected' }],
          requirePins: [{ url: 'https://cdn.example.com/a.js', sha256: 'dead\n// @grant GM_xmlhttpRequest', sizeBytes: 10 }]
        }
      },
      { includeRequirePins: true }
    );

    expect(serialized).not.toMatch(/\u2028|\u2029/);
    const parsed2 = parseUserScript(serialized);
    expect(parsed2.metadata.grants).toEqual([]);
    expect(parsed2.metadata.connectHosts).toEqual([]);
    expect(parsed2.matchRules).toEqual(['https://example.com/*']);
    expect(parsed2.js).toBe('console.log("safe");');
  });

  it('strictly validates bracketed IPv6 hosts in parseMatchPattern and toChromeMatchPatterns', () => {
    const invalidPatterns = [
      'https://[not:valid:ipv6:::zzz]/*',
      'https://[:::1]/*',
      'https://[fe80::1%25eth0]/*',
      'https://[fe80::1%eth0]/*',
      'https://[::1.]/*'
    ];
    for (const pat of invalidPatterns) {
      expect(isValidMatchPattern(pat), `Expected invalid IPv6 match pattern to fail: ${pat}`).toBe(false);
      expect(() => parseMatchPattern(pat)).toThrow(MatchPatternError);
    }
    expect(toChromeMatchPatterns(invalidPatterns).matches).toEqual([]);

    expect(isValidMatchPattern('https://[::1]/*')).toBe(true);
    expect(isValidMatchPattern('http://[2001:db8::1]:8080/api/*')).toBe(true);
    expect(toChromeMatchPatterns(['https://[::1]/*']).matches).toEqual(['https://[::1]/*']);
  });

  it('vetoes exact subdomain match rule paired with identical exact subdomain exclude in matchesDomainFilter', () => {
    expect(matchesDomainFilter(['https://sub.example.com/*'], 'example.com', ['https://sub.example.com/*'])).toBe(false);
    expect(matchesDomainFilter(['https://sub.example.com/*'], 'example.com', ['https://other.example.com/*'])).toBe(true);
    expect(matchesDomainFilter(['https://*.sub.example.com/*'], 'example.com', ['https://*.sub.example.com/*'])).toBe(false);
  });

  it('strips code fences in strictly linear time (ReDoS-immune on 60k-char unclosed fence)', () => {
    expect(stripCodeFences('```json\n{"ok":true}\n```')).toBe('{"ok":true}');
    expect(stripCodeFences('```json {"ok":true}```')).toBe('{"ok":true}');
    expect(stripCodeFences('Result:\n```json\n{"a":1}\n```\nDone')).toBe('{"a":1}');

    const adversarial = `\`\`\`json ${' '.repeat(30_000)}\n${'x'.repeat(30_000)}`;
    const started = performance.now();
    const out = stripCodeFences(adversarial);
    const elapsedMs = performance.now() - started;
    expect(out).toBe(adversarial);
    expect(elapsedMs).toBeLessThan(20);
  });

  it('enforces glob @exclude patterns containing :// inside generated bundle and isolates user var declarations', () => {
    const runBundle = (url: string, js: string, excludePatterns: string[]): { ran: boolean; lifecycleEvents: string[] } => {
      const lifecycleEvents: string[] = [];
      let ran = false;
      const bundle = buildUserScriptBundle({
        script: {
          id: 'glob-test',
          worldId: 'wk-world-glob-test',
          name: 'Glob Test',
          matchRules: ['https://*.example.com/*'],
          js,
          css: '',
          version: 1,
          environment: 'isolated',
          metadata: createEmptyMetadata({ excludePatterns })
        },
        rpcNonce: 'nonce-1',
        extensionVersion: '1.0.0',
        seededValues: [],
        isPageWorld: false
      });

      const sandbox: Record<string, unknown> = {
        URL,
        TextEncoder,
        console,
        location: { href: url },
        __markRan: () => {
          ran = true;
        },
        chrome: {
          runtime: {
            sendMessage: (msg: { event?: string }, cb?: (res: unknown) => void) => {
              if (msg.event) {
                lifecycleEvents.push(msg.event);
              }
              cb?.({ ok: true });
            }
          }
        }
      };
      sandbox.globalThis = sandbox;
      vm.runInNewContext(bundle, sandbox);
      return { ran, lifecycleEvents };
    };

    // Glob @exclude patterns with :// must prevent execution inside bundle
    expect(runBundle('https://foo.example.com/secret', '__markRan();', ['https://*.example.com*']).ran).toBe(false);
    expect(runBundle('https://foo.example.com/secret', '__markRan();', ['http*://foo.*.com/*']).ran).toBe(false);
    // Non-excluded URL runs normally
    expect(runBundle('https://bar.example.com/public', '__markRan();', ['http*://foo.*.com/*']).ran).toBe(true);

    // User JS declaring `var failed = 1` + early `return;` must compile, run, and emit `load`
    const varFailedRes = runBundle('https://bar.example.com/public', 'var failed = 1; if (failed === 1) { __markRan(); return; }', []);
    expect(varFailedRes.ran).toBe(true);
    expect(varFailedRes.lifecycleEvents).toContain('load');
  });
});
