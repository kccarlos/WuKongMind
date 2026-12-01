import { describe, expect, it, vi } from 'vitest';
import {
  buildExtensionsSettingsUrl,
  type ChromePermissionsLike,
  extractHost,
  hasHostPermission,
  hostPatternForUrl,
  isRequiredHostPattern,
  isRestrictedBrowserUrl,
  isUserScriptsAvailable,
  listGrantedSiteOrigins,
  normalizeOriginPattern,
  normalizeSiteHost,
  originFromPattern,
  requestHostPermission,
  revokeHostPermission
} from '@/shared/permissions';

describe('permissions helpers', () => {
  it('normalizes valid http/https URLs and rejects invalid, wildcard, and restricted URLs', () => {
    expect(normalizeOriginPattern('https://Example.COM:8443/path/to/page?a=1#h')).toBe('https://example.com/*');
    expect(normalizeOriginPattern('http://localhost:11434/api/tags')).toBe('http://localhost/*');
    expect(normalizeOriginPattern('https://forum.example.org/*')).toBe('https://forum.example.org/*');
    expect(normalizeOriginPattern('http://[::1]:1234/v1')).toBe('http://[::1]/*');
    expect(hostPatternForUrl('https://news.ycombinator.com/item?id=1')).toBe('https://news.ycombinator.com/*');

    expect(normalizeOriginPattern('')).toBeNull();
    expect(normalizeOriginPattern('not a url')).toBeNull();
    expect(normalizeOriginPattern('<all_urls>')).toBeNull();
    expect(normalizeOriginPattern('*://*/*')).toBeNull();
    expect(normalizeOriginPattern('https://*/*')).toBeNull();
    expect(normalizeOriginPattern('https://*.example.com/*')).toBeNull();
    expect(normalizeOriginPattern('chrome://extensions/')).toBeNull();
    expect(normalizeOriginPattern('https://chromewebstore.google.com/detail/foo')).toBeNull();
    expect(hostPatternForUrl('chrome://settings')).toBe('');
  });

  it('extracts origins, hosts, and normalized site hosts cleanly', () => {
    expect(originFromPattern('https://Example.COM/*')).toBe('https://example.com');
    expect(originFromPattern('http://[::1]/*')).toBe('http://[::1]');
    expect(originFromPattern('https://example.com:443/*')).toBeNull();
    expect(originFromPattern('ftp://example.com/*')).toBeNull();

    expect(extractHost('https://WWW.Reddit.com/r/programming')).toBe('www.reddit.com');
    expect(extractHost('http://[::1]:11434')).toBe('::1');
    expect(extractHost('wss://generativelanguage.googleapis.com/ws')).toBe('generativelanguage.googleapis.com');
    expect(extractHost('chrome://extensions')).toBeNull();

    expect(normalizeSiteHost('https://www.Example.org/t/123')).toBe('example.org');
    expect(normalizeSiteHost('www.news.ycombinator.com')).toBe('news.ycombinator.com');
    expect(normalizeSiteHost('[::1]')).toBe('::1');
    expect(normalizeSiteHost('../evil')).toBeNull();
    expect(normalizeSiteHost('a/b')).toBeNull();
    expect(normalizeSiteHost('bad host')).toBeNull();
    expect(normalizeSiteHost('..')).toBeNull();
  });

  it('classifies restricted browser and webstore URLs accurately', () => {
    const restricted = [
      '',
      null,
      undefined,
      'chrome://extensions/',
      'chrome-extension://abcdefghijklmnop/sidepanel.html',
      'chrome-untrusted://print/',
      'devtools://devtools/bundled/inspector.html',
      'edge://settings/',
      'about:blank',
      'view-source:https://example.com',
      'file:///etc/hosts',
      'data:text/html,hi',
      'javascript:alert(1)',
      'https://chromewebstore.google.com/detail/test/abc',
      'https://chromewebstore.google.com./detail/test/abc',
      'https://chrome.google.com/webstore/detail/test/abc',
      'https://chrome.google.com./webstore/detail/test/abc',
      'https://chrome.google.com/en/webstore/category/extensions',
      'https://microsoftedge.microsoft.com/addons/detail/foo',
      'https://microsoftedge.microsoft.com./addons/detail/foo'
    ];
    for (const url of restricted) {
      expect(isRestrictedBrowserUrl(url), `Expected restricted: ${String(url)}`).toBe(true);
    }

    expect(normalizeOriginPattern('https://chromewebstore.google.com./detail/xyz')).toBeNull();
    expect(normalizeOriginPattern('https://example.com./path')).toBe('https://example.com/*');

    const allowed = [
      'https://example.com/',
      'http://localhost:3000/topic/1',
      'https://chrome.google.com/docs',
      'https://microsoftedge.microsoft.com/docs'
    ];
    for (const url of allowed) {
      expect(isRestrictedBrowserUrl(url), `Expected allowed: ${url}`).toBe(false);
    }
  });

  it('recognizes required host patterns including regional Vertex AI hosts', () => {
    expect(isRequiredHostPattern('https://api.openai.com/*')).toBe(true);
    expect(isRequiredHostPattern('http://localhost/*')).toBe(true);
    expect(isRequiredHostPattern('https://us-central1-aiplatform.googleapis.com/*')).toBe(true);
    expect(isRequiredHostPattern('https://europe-west4-aiplatform.googleapis.com/*')).toBe(true);
    expect(isRequiredHostPattern('https://example.com/*')).toBe(false);
  });

  it('detects Chrome 138+ chrome.userScripts availability across all failure modes', async () => {
    // 1. Missing API
    expect(await isUserScriptsAvailable({})).toBe(false);

    // 2. Synchronous getter throw when "Allow User Scripts" is disabled
    const throwingChrome = {};
    Object.defineProperty(throwingChrome, 'userScripts', {
      get() {
        throw new Error('The userScripts API is only available when Allow User Scripts is enabled.');
      }
    });
    expect(await isUserScriptsAvailable(throwingChrome)).toBe(false);

    // 3. Async getScripts() rejection
    expect(
      await isUserScriptsAvailable({
        userScripts: {
          getScripts: async () => {
            throw new Error('Not allowed');
          }
        }
      })
    ).toBe(false);

    // 4. Resolving getScripts()
    expect(
      await isUserScriptsAvailable({
        userScripts: {
          getScripts: async () => []
        }
      })
    ).toBe(true);
  });

  it('builds chrome://extensions settings URLs safely', () => {
    expect(buildExtensionsSettingsUrl('abc123')).toBe('chrome://extensions/?id=abc123');
    expect(buildExtensionsSettingsUrl('  ')).toBe('chrome://extensions/');
    expect(buildExtensionsSettingsUrl()).toBe('chrome://extensions/');
  });

  it('invokes chrome.permissions.request synchronously before any await (Rule 20) and manages grants', async () => {
    let calledSynchronously = false;
    const api: ChromePermissionsLike = {
      contains: vi.fn(async ({ origins }) => origins?.[0] === 'https://example.com/*'),
      request: vi.fn(async () => {
        calledSynchronously = true;
        return true;
      }),
      remove: vi.fn(async () => true),
      getAll: vi.fn(async () => ({
        origins: [
          'https://api.openai.com/*',
          'http://localhost/*',
          'https://us-central1-aiplatform.googleapis.com/*',
          'https://example.com/*',
          'https://forum.test/*'
        ]
      }))
    };

    const reqPromise = requestHostPermission('https://example.com/page', api);
    expect(calledSynchronously).toBe(true);
    expect(await reqPromise).toBe(true);

    expect(await hasHostPermission('https://example.com/foo', api)).toBe(true);
    expect(await hasHostPermission('https://other.com/foo', api)).toBe(false);

    expect(await revokeHostPermission('https://api.openai.com/', api)).toBe(false);
    expect(await revokeHostPermission('https://example.com/', api)).toBe(true);

    expect(await listGrantedSiteOrigins(api)).toEqual(['https://example.com', 'https://forum.test']);
  });
});
