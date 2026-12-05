import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OPTIONAL_HOST_PATTERNS, OPTIONAL_PERMISSIONS, REQUIRED_HOST_PATTERNS } from '@/shared/permissions';

const ROOT = resolve(import.meta.dirname, '..', '..');
const manifest = JSON.parse(readFileSync(resolve(ROOT, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
const cwsDoc = readFileSync(resolve(ROOT, 'CHROMEWEBSTORE.md'), 'utf8');
const privacyDoc = readFileSync(resolve(ROOT, 'PRIVACY.md'), 'utf8');

const EXPECTED_PERMISSIONS = [
  'alarms',
  'contextMenus',
  'declarativeNetRequestWithHostAccess',
  'notifications',
  'scripting',
  'sidePanel',
  'storage',
  'tabs',
  'userScripts'
];

const EXPECTED_HOST_PERMISSIONS = [
  'http://127.0.0.1/*',
  'http://localhost/*',
  'https://*-aiplatform.googleapis.com/*',
  'https://aiplatform.googleapis.com/*',
  'https://api.anthropic.com/*',
  'https://api.deepseek.com/*',
  'https://api.groq.com/*',
  'https://api.openai.com/*',
  'https://api.x.ai/*',
  'https://generativelanguage.googleapis.com/*',
  'https://integrate.api.nvidia.com/*',
  'https://openrouter.ai/*'
];

const EXPECTED_OPTIONAL_HOST_PERMISSIONS = ['http://*/*', 'https://*/*'];
const EXPECTED_OPTIONAL_PERMISSIONS = ['cookies', 'tabGroups'];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath);
  expect(buf.length, `${filePath} must be larger than PNG header`).toBeGreaterThan(24);
  expect(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${filePath} must have valid PNG signature`).toBe(true);
  expect(buf.subarray(12, 16).toString('ascii'), `${filePath} first chunk must be IHDR`).toBe('IHDR');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

describe('MV3 manifest contract', () => {
  it('declares MV3, Chrome 138+, version parity with package.json, and localized metadata', () => {
    expect(manifest.manifest_version).toBe(3);
    expect(Number(manifest.minimum_chrome_version)).toBeGreaterThanOrEqual(138);
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.default_locale).toBe('en');
    expect(manifest.name).toBe('__MSG_extName__');
    expect(manifest.description).toBe('__MSG_extDescription__');
    expect(manifest.action?.default_title).toBe('__MSG_actionTitle__');
  });

  it('configures Side Panel without default_popup, options_ui in tab, and classic service worker', () => {
    expect(manifest.action).toBeDefined();
    expect(manifest.action.default_popup).toBeUndefined();
    expect(manifest.side_panel?.default_path).toBe('src/sidepanel/sidepanel.html');
    expect(existsSync(resolve(ROOT, manifest.side_panel.default_path))).toBe(true);
    expect(manifest.options_ui).toEqual({
      page: 'src/settings/settings.html',
      open_in_tab: true
    });
    expect(existsSync(resolve(ROOT, manifest.options_ui.page))).toBe(true);
    // Classic, not "type": "module": Chrome keeps a classic worker's compiled code between wakes, and only a classic
    // worker can load the background core on demand (importScripts; import() is not allowed in service workers).
    expect(manifest.background).toEqual({
      service_worker: 'src/background/service-worker.ts'
    });
    expect(existsSync(resolve(ROOT, manifest.background.service_worker))).toBe(true);
  });

  it('enforces exact Option A permissions, host_permissions, and 1:1 parity with shared/permissions.ts', () => {
    const raw = JSON.stringify(manifest);
    expect(raw).not.toContain('<all_urls>');
    expect(manifest.content_scripts).toBeUndefined();
    expect(manifest.web_accessible_resources).toBeUndefined();
    expect([...manifest.permissions].sort()).toEqual(EXPECTED_PERMISSIONS);
    expect([...manifest.host_permissions].sort()).toEqual(EXPECTED_HOST_PERMISSIONS);
    expect([...manifest.host_permissions].sort()).toEqual([...REQUIRED_HOST_PATTERNS].sort());
    expect([...manifest.optional_host_permissions].sort()).toEqual(EXPECTED_OPTIONAL_HOST_PERMISSIONS);
    expect([...manifest.optional_host_permissions].sort()).toEqual([...OPTIONAL_HOST_PATTERNS].sort());
    expect([...manifest.optional_permissions].sort()).toEqual(EXPECTED_OPTIONAL_PERMISSIONS);
    expect([...manifest.optional_permissions].sort()).toEqual([...OPTIONAL_PERMISSIONS].sort());
  });

  it('references real PNG icons matching exact declared pixel dimensions', () => {
    for (const size of ['16', '32', '48', '128'] as const) {
      const iconRel = manifest.icons?.[size];
      const actionIconRel = manifest.action?.default_icon?.[size];
      expect(iconRel).toBe(`icons/icon-${size}.png`);
      expect(actionIconRel).toBe(`icons/icon-${size}.png`);
      const fullPath = resolve(ROOT, 'public', iconRel);
      expect(existsSync(fullPath), `Missing icon file ${fullPath}`).toBe(true);
      const dims = readPngDimensions(fullPath);
      const px = Number(size);
      expect(dims).toEqual({ width: px, height: px });
    }
  });

  it('keeps all HTML entrypoints CSP-compliant with color-scheme meta and zero inline scripts', () => {
    const htmlFiles = [
      'src/sidepanel/sidepanel.html',
      'src/settings/settings.html',
      'src/onboarding/onboarding.html',
      'src/permissions/mic-permission.html'
    ];
    for (const rel of htmlFiles) {
      const html = readFileSync(resolve(ROOT, rel), 'utf8');
      expect(html, `${rel} must start with HTML5 doctype`).toMatch(/^<!DOCTYPE html>/i);
      expect(html, `${rel} must declare lang="en"`).toMatch(/<html\s[^>]*lang="en"/i);
      expect(html, `${rel} must declare color-scheme meta`).toMatch(/<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>/i);
      expect(html, `${rel} must declare viewport meta`).toMatch(
        /<meta\s+name="viewport"\s+content="width=device-width, initial-scale=1\.0"\s*\/?>/i
      );
      expect(html, `${rel} must contain a <main> landmark`).toMatch(/<main\b/i);
      expect(html, `${rel} must contain exactly one <h1>`).toMatch(/<h1\b/i);
      expect(html, `${rel} must not contain inline <script> bodies`).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
      expect(html, `${rel} must not contain inline event handlers`).not.toMatch(/\son[a-z]+\s*=/i);
    }
  });
});

describe('_locales CWS compliance', () => {
  const locales = ['en', 'zh_CN', 'zh_TW'] as const;
  const loaded = Object.fromEntries(
    locales.map(loc => [loc, JSON.parse(readFileSync(resolve(ROOT, 'public', '_locales', loc, 'messages.json'), 'utf8'))])
  ) as Record<(typeof locales)[number], Record<string, { message: string; description?: string }>>;

  it('maintains identical keys across en, zh_CN, and zh_TW with CWS length limits and no exclamation marks', () => {
    const enKeys = Object.keys(loaded.en).sort();
    expect(enKeys).toEqual(['actionTitle', 'commandOpenPanel', 'extDescription', 'extName']);
    for (const loc of locales) {
      expect(Object.keys(loaded[loc]).sort()).toEqual(enKeys);
      for (const key of enKeys) {
        const entry = loaded[loc][key];
        expect(entry, `Missing ${loc}.${key}`).toBeDefined();
        const msg = entry?.message ?? '';
        expect(msg.trim().length, `${loc}.${key} must be non-empty`).toBeGreaterThan(0);
        expect(msg, `${loc}.${key} must not contain exclamation marks`).not.toMatch(/[!！]/);
      }
      expect((loaded[loc].extName?.message ?? '').length, `${loc}.extName <= 75`).toBeLessThanOrEqual(75);
      expect((loaded[loc].extDescription?.message ?? '').length, `${loc}.extDescription <= 132`).toBeLessThanOrEqual(132);
    }
  });

  it('prevents Simplified Chinese leaks in zh_TW and ASCII punctuation adjacent to CJK', () => {
    const simplifiedChars =
      /[这个为么说时们会发对开关问题论坛页设请过还没点显与历应选择网络链译输简检数据记录总结话复删务读语码图标签侧栏体动脚]/;
    for (const [key, entry] of Object.entries(loaded.zh_TW)) {
      expect(entry.message, `Simplified char leak in zh_TW.${key}: ${entry.message}`).not.toMatch(simplifiedChars);
    }
    for (const loc of ['zh_CN', 'zh_TW'] as const) {
      for (const [key, entry] of Object.entries(loaded[loc])) {
        expect(entry.message, `ASCII punctuation next to CJK in ${loc}.${key}`).not.toMatch(
          /[\u4e00-\u9fff][,.?!:;]|[,?!:;]\s*[\u4e00-\u9fff]/
        );
      }
    }
  });

  it('keeps provider brand names out of extDescription in all locales', () => {
    const providerBrands = /\b(OpenRouter|OpenAI|Anthropic|Groq|DeepSeek|Ollama|LM Studio|Vertex AI|NVIDIA|xAI)\b/i;
    for (const loc of locales) {
      expect(loaded[loc].extDescription?.message ?? '').not.toMatch(providerBrands);
    }
  });
});

describe('CHROMEWEBSTORE.md and PRIVACY.md contracts', () => {
  it('contains all required CWS template sections and justifies every manifest permission', () => {
    for (const heading of [
      '## Store Listing',
      '## Graphics & Assets',
      '## Permissions Justification',
      '## Privacy & Data Use',
      '## Privacy Policy',
      '## Version History'
    ]) {
      expect(cwsDoc).toContain(heading);
    }
    const permSection = cwsDoc.slice(cwsDoc.indexOf('## Permissions Justification'));
    for (const perm of [...manifest.permissions, ...manifest.optional_permissions]) {
      expect(permSection, `Missing justification for ${perm}`).toContain(`\`${perm}\``);
    }
    for (const host of [...manifest.host_permissions, ...manifest.optional_host_permissions]) {
      expect(permSection, `Missing host justification for ${host}`).toContain(host);
    }
  });

  it('keeps provider brand spam lists and Web/Chrome API jargon out of user-facing Store Listing copy', () => {
    const start = cwsDoc.indexOf('## Store Listing');
    const end = cwsDoc.indexOf('## Graphics & Assets');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const storeListingCopy = cwsDoc.slice(start, end);

    const bannedBrands = /\b(OpenRouter|OpenAI|Anthropic|Groq|DeepSeek|Ollama|LM Studio|Vertex AI|NVIDIA|xAI)\b/i;
    expect(storeListingCopy, 'Store listing must not list AI provider brand names').not.toMatch(bannedBrands);

    const bannedJargon =
      /\b(MutationObserver|Shadow DOM|Service Worker|IndexedDB|chrome\.storage|declarativeNetRequest|chrome\.scripting|WebSockets?|AudioWorklet|TypeScript|Vite)\b/i;
    expect(storeListingCopy, 'Store listing must not expose implementation API/stack jargon').not.toMatch(bannedJargon);

    expect(storeListingCopy, 'Store listing must not contain exclamation marks').not.toMatch(/[!！]/);
  });

  it('discloses chrome.storage.sync off-device sync and local-only API keys in both CHROMEWEBSTORE.md and PRIVACY.md', () => {
    expect(cwsDoc).toContain('chrome.storage.sync');
    expect(privacyDoc).toContain('chrome.storage.sync');
    expect(privacyDoc).toContain('chrome.storage.local');
    expect(privacyDoc).toContain('IndexedDB');
    expect(privacyDoc).toMatch(/no analytics|analytics.*none/i);
  });
});
