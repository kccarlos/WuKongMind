// Unit tests for @connect host-entry validation against the Public Suffix List, broad-entry handling in
// matching and DNR rules, well-known loopback DNS names, and the review-sheet warnings for each @connect host.

import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGmXhrRedirectRules, GM_XHR_CONNECT_BLOCK_RULE_ID, SSRF_LOCAL_REQUEST_DOMAINS } from '@/background/dnr-redirect-guard';
import { setLocale } from '@/shared/locales/i18n';
import { connectHostRisk, evaluateConnectPolicy, isLocalOrPrivateHost, validateConnectHostEntry } from '@/shared/scripts';
import type { ScriptApprovalRequest } from '@/shared/types/scripts';
import { mountScriptReviewSheet } from '@/sidepanel/views/ScriptReviewSheet';

afterEach(() => {
  setLocale('auto');
  vi.restoreAllMocks();
});

describe('@connect host entries: public suffixes and single labels', () => {
  it('rejects bare public suffixes and single-label names', () => {
    for (const entry of ['com', 'co.uk', 'me.uk', 'com.cn', 'vercel.app', 'github.io', 'herokuapp.com', 'pages.dev', 'intranet', 'com.']) {
      expect(validateConnectHostEntry(entry), entry).toBeNull();
    }
  });

  it('still accepts registrable hosts, localhost and IP literals', () => {
    expect(validateConnectHostEntry('example.com')).toBe('example.com');
    expect(validateConnectHostEntry('api.example.co.uk')).toBe('api.example.co.uk');
    expect(validateConnectHostEntry('my-app.vercel.app')).toBe('my-app.vercel.app');
    expect(validateConnectHostEntry('printer.local')).toBe('printer.local');
    expect(validateConnectHostEntry('example.com.')).toBe('example.com');
    expect(validateConnectHostEntry('localhost')).toBe('localhost');
    expect(validateConnectHostEntry('127.0.0.1')).toBe('127.0.0.1');
    expect(validateConnectHostEntry('[::1]')).toBe('::1');
  });

  it('ignores a bare public suffix from a parsed userscript header when matching', () => {
    const viaCom = evaluateConnectPolicy({
      targetUrl: 'https://anything.com/x',
      pageUrl: 'https://example.org/',
      connectHosts: ['com']
    });
    expect(viaCom.allowed).toBe(false);
    const viaPrivateSuffix = evaluateConnectPolicy({
      targetUrl: 'https://attacker.github.io/x',
      pageUrl: 'https://example.org/',
      connectHosts: ['github.io']
    });
    expect(viaPrivateSuffix.allowed).toBe(false);
    const exact = evaluateConnectPolicy({
      targetUrl: 'https://api.example.com/x',
      pageUrl: 'https://example.org/',
      connectHosts: ['com', 'example.com']
    });
    expect(exact.allowed).toBe(true);
  });

  it('does not put a bare public suffix in the DNR allow-list', () => {
    const built = buildGmXhrRedirectRules({
      extensionId: 'abcdefghijklmnopabcdefghijklmnop',
      startUrl: new URL('https://api.example.com/x'),
      pageUrl: 'https://example.org/',
      connectHosts: ['com', 'example.com'],
      confirmBeforeWrites: false,
      sendCookies: false,
      hasAuthorizationHeader: false
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const block = built.rules.find(rule => rule.id === GM_XHR_CONNECT_BLOCK_RULE_ID);
    expect(block?.condition.excludedRequestDomains).toEqual(['example.com']);
  });
});

describe('@connect *: well-known loopback DNS names', () => {
  it('treats loopback helper domains as local, so @connect * does not reach them', () => {
    for (const host of ['localtest.me', 'app.localtest.me', 'lvh.me', '127.0.0.1.nip.io', '10.0.0.1.sslip.io', 'vcap.me']) {
      expect(isLocalOrPrivateHost(host), host).toBe(true);
      expect(
        evaluateConnectPolicy({ targetUrl: `http://${host}/`, pageUrl: 'https://example.org/', connectHosts: ['*'] }).allowed,
        host
      ).toBe(false);
    }
    expect(SSRF_LOCAL_REQUEST_DOMAINS).toEqual(expect.arrayContaining(['localtest.me', 'nip.io', 'sslip.io']));
    expect(isLocalOrPrivateHost('example.me')).toBe(false);
  });

  it('classifies entries for the review sheet', () => {
    expect(connectHostRisk('*')).toBe('any');
    expect(connectHostRisk('self')).toBeNull();
    expect(connectHostRisk('example.com')).toBeNull();
    expect(connectHostRisk('localhost')).toBe('local');
    expect(connectHostRisk('192.168.1.1')).toBe('local');
    expect(connectHostRisk('lvh.me')).toBe('local');
    expect(connectHostRisk('com')).toBe('invalid');
    expect(connectHostRisk('vercel.app')).toBe('invalid');
  });
});

describe('ScriptReviewSheet: every @connect host is shown with warnings for broad ones', () => {
  it('lists each host and flags any, local and ignored entries', () => {
    setLocale('en');
    const win = new Window();
    win.document.write('<!DOCTYPE html><html><body><dialog id="dlg"></dialog></body></html>');
    const doc = win.document as unknown as Document;
    const dlg = doc.getElementById('dlg') as HTMLDialogElement;
    const sheet = mountScriptReviewSheet(dlg, { onDecision: vi.fn() });
    const request: ScriptApprovalRequest = {
      requestId: 'apr-1',
      mode: 'save',
      name: 'Broad Script',
      matchRules: ['https://example.com/*'],
      grants: ['GM_xmlhttpRequest'],
      connectHosts: ['*', 'api.example.com', 'localhost', 'com'],
      unsupportedGrants: [],
      provides: [],
      js: 'console.log(1);',
      css: ''
    };
    sheet.showApproval(request);
    const text = dlg.textContent ?? '';
    expect(text).toContain('DNS rebinding');
    expect(text).toContain('local network (localhost)');
    expect(text).toContain('will be ignored: com');
    const chips = Array.from(dlg.querySelectorAll('code.wk-seal')).map(chip => ({
      text: chip.textContent,
      risky: chip.classList.contains('wk-seal-danger')
    }));
    expect(chips).toEqual(
      expect.arrayContaining([
        { text: '*', risky: true },
        { text: 'api.example.com', risky: false },
        { text: 'localhost', risky: true },
        { text: 'com', risky: true }
      ])
    );
    void win.close();
  });
});
