import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MASCOT_POSE_META } from '@/shared/design/mascot';
import { RING_STATE_META } from '@/shared/design/ring-state';
import { en } from '@/shared/locales/en';
import { getLocale, intlLocale, LOCALES, localizeDocument, resolveLocale, setLocale, t, tn } from '@/shared/locales/i18n';
import { zhCN } from '@/shared/locales/zh-CN';
import { zhTW } from '@/shared/locales/zh-TW';

const ROOT = resolve(import.meta.dirname, '..', '..');

const PLACEHOLDER_REGEX = /\{([a-zA-Z0-9_]+)\}/g;
const SIMPLIFIED_CHAR_REGEX =
  /[这个为么说时们会发对开关问题论坛页设请过还没点显与历应选择网络链译输简检数据记录总结话复删务读语码图标签侧栏体动脚执运确认准备错误麦风欢询仅条权隐写继续无连试报骚扰胁违启闭传]/;
const ASCII_PUNCT_ADJACENT_CJK = /[\u4e00-\u9fff][,.?!:;]|[,?!:;]\s*[\u4e00-\u9fff]/;

function extractPlaceholders(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(PLACEHOLDER_REGEX)) {
    if (match[1]) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

describe('Trilingual i18n dictionaries', () => {
  it('maintains exact key parity between zh-CN and zh-TW and covers all non-.one en keys', () => {
    const enKeys = Object.keys(en);
    const enNonSingular = enKeys.filter(k => !k.endsWith('.one')).sort();
    const zhCNKeys = Object.keys(zhCN).sort();
    const zhTWKeys = Object.keys(zhTW).sort();

    expect(zhCNKeys).toEqual(enNonSingular);
    expect(zhTWKeys).toEqual(enNonSingular);

    for (const key of enKeys) {
      if (key.endsWith('.one')) {
        const otherKey = `${key.slice(0, -4)}.other`;
        expect(Object.hasOwn(en, otherKey), `Missing ${otherKey} for ${key}`).toBe(true);
      }
    }
  });

  it('has non-empty values, identical placeholders, and ZERO exclamation marks across all 3 locales', () => {
    for (const [localeName, table] of Object.entries(LOCALES)) {
      for (const [key, value] of Object.entries(table)) {
        expect(value.trim().length, `${localeName}.${key} must be non-empty`).toBeGreaterThan(0);
        expect(value, `${localeName}.${key} must not contain exclamation marks`).not.toMatch(/[!！]/);
        const enValue = en[key as keyof typeof en];
        if (enValue !== undefined) {
          expect(extractPlaceholders(value), `Placeholder mismatch on ${localeName}.${key}`).toEqual(extractPlaceholders(enValue));
        }
      }
    }
  });

  it('prevents Simplified Chinese character leaks in zh-TW and ASCII punctuation adjacent to CJK', () => {
    for (const [key, value] of Object.entries(zhTW)) {
      expect(value, `Simplified leak in zh-TW.${key}: "${value}"`).not.toMatch(SIMPLIFIED_CHAR_REGEX);
    }
    for (const [localeName, table] of [
      ['zh-CN', zhCN],
      ['zh-TW', zhTW]
    ] as const) {
      for (const [key, value] of Object.entries(table)) {
        expect(value, `ASCII punctuation next to CJK in ${localeName}.${key}: "${value}"`).not.toMatch(ASCII_PUNCT_ADJACENT_CJK);
      }
    }
  });

  it('defines all ring-state.ts and mascot.ts i18n keys in all 3 locales', () => {
    const requiredKeys: string[] = [];
    for (const meta of Object.values(RING_STATE_META)) {
      if (meta.i18nKey) {
        requiredKeys.push(meta.i18nKey);
      }
    }
    for (const meta of Object.values(MASCOT_POSE_META)) {
      requiredKeys.push(meta.i18nAltKey);
    }

    for (const key of requiredKeys) {
      expect(Object.hasOwn(en, key), `Missing en.${key}`).toBe(true);
      expect(Object.hasOwn(zhCN, key), `Missing zh-CN.${key}`).toBe(true);
      expect(Object.hasOwn(zhTW, key), `Missing zh-TW.${key}`).toBe(true);
    }
  });

  it('validates public/_locales/*/messages.json parity and 132-char CWS description limit', () => {
    const dirs = ['en', 'zh_CN', 'zh_TW'] as const;
    const files = dirs.map(
      d => JSON.parse(readFileSync(resolve(ROOT, 'public', '_locales', d, 'messages.json'), 'utf8')) as Record<string, { message: string }>
    );
    const baseKeys = Object.keys(files[0] ?? {}).sort();
    for (let i = 0; i < dirs.length; i += 1) {
      const content = files[i] ?? {};
      expect(Object.keys(content).sort()).toEqual(baseKeys);
      expect((content.extDescription?.message ?? '').length).toBeLessThanOrEqual(132);
    }
  });
});

describe('i18n runtime (resolveLocale, t, tn, setLocale, localizeDocument)', () => {
  afterEach(() => {
    setLocale('auto');
  });

  it('resolves BCP-47 tags accurately', () => {
    expect(resolveLocale('zh')).toBe('zh-CN');
    expect(resolveLocale('zh-CN')).toBe('zh-CN');
    expect(resolveLocale('zh-SG')).toBe('zh-CN');
    expect(resolveLocale('zh-Hans')).toBe('zh-CN');
    expect(resolveLocale('zh-Hans-CN')).toBe('zh-CN');
    expect(resolveLocale('zh-TW')).toBe('zh-TW');
    expect(resolveLocale('zh_TW')).toBe('zh-TW');
    expect(resolveLocale('zh-HK')).toBe('zh-TW');
    expect(resolveLocale('zh-MO')).toBe('zh-TW');
    expect(resolveLocale('zh-Hant')).toBe('zh-TW');
    expect(resolveLocale('zh-Hant-TW')).toBe('zh-TW');
    expect(resolveLocale('en')).toBe('en');
    expect(resolveLocale('en-US')).toBe('en');
    expect(resolveLocale('ja')).toBe('en');
    expect(resolveLocale('de-DE')).toBe('en');
    expect(resolveLocale('zhx')).toBe('en');
    expect(resolveLocale('')).toBe('en');
    expect(resolveLocale(null)).toBe('en');
    expect(resolveLocale(undefined)).toBe('en');
  });

  it('formats t(), tn(), setLocale(), and intlLocale() with prototype-safe lookups', () => {
    setLocale('en');
    expect(getLocale()).toBe('en');
    expect(intlLocale()).toBeUndefined();
    expect(t('consent.title', { provider: 'OpenAI' })).toBe('Allow sending to OpenAI');
    expect(tn('common.count.step', 1)).toBe('1 step');
    expect(tn('common.count.step', 0)).toBe('0 steps');
    expect(tn('common.count.step', 3)).toBe('3 steps');

    setLocale('zh-CN');
    expect(intlLocale()).toBe('zh-CN');
    expect(t('consent.title', { provider: 'OpenAI' })).toBe('允许发送至 OpenAI');
    expect(tn('common.count.step', 1)).toBe('1 步');

    setLocale('zh-TW');
    expect(intlLocale()).toBe('zh-TW');
    expect(t('consent.title', { provider: 'OpenAI' })).toBe('允許傳送至 OpenAI');
    expect(tn('common.count.step', 1)).toBe('1 步');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(t('toString')).toBe('toString');
    expect(t('nonexistent.key')).toBe('nonexistent.key');
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it('localizes DOM safely via textContent/setAttribute only (never innerHTML) including <template>', () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    doc.documentElement.innerHTML = `
      <head><title data-i18n="settings.title">Old</title></head>
      <body>
        <h1 data-i18n="settings.heading">Old heading</h1>
        <nav data-i18n-attr="aria-label:settings.navLabel;title:settings.title"></nav>
        <input data-i18n-attr="placeholder:sidepanel.composer.placeholder;onclick:app.name">
        <template id="tpl"><span data-i18n="common.save">Old save</span></template>
      </body>
    `;

    localizeDocument(doc, 'zh-TW');

    expect(doc.documentElement.lang).toBe('zh-TW');
    expect(doc.title).toBe(zhTW['settings.title']);
    expect(doc.querySelector('h1')?.textContent).toBe(zhTW['settings.heading']);
    expect(doc.querySelector('nav')?.getAttribute('aria-label')).toBe(zhTW['settings.navLabel']);
    expect(doc.querySelector('nav')?.getAttribute('title')).toBe(zhTW['settings.title']);
    expect(doc.querySelector('input')?.getAttribute('placeholder')).toBe(zhTW['sidepanel.composer.placeholder']);
    // Dangerous event attributes via data-i18n-attr must be ignored.
    expect(doc.querySelector('input')?.getAttribute('onclick')).toBeNull();

    const tpl = doc.querySelector('template') as HTMLTemplateElement;
    expect(tpl.content.querySelector('span')?.textContent).toBe(zhTW['common.save']);

    // Verify no HTML interpretation happens even if a key is missing and looks like markup.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const host = doc.createElement('div');
    host.setAttribute('data-i18n', '<img src=x onerror=alert(1)>');
    doc.body.appendChild(host);
    localizeDocument(doc, 'en');
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(warnSpy).toHaveBeenCalled();

    // R5d: calling localizeDocument directly on a single Element localizes root itself and descendants.
    const singleEl = doc.createElement('button');
    singleEl.setAttribute('data-i18n', 'common.save');
    singleEl.setAttribute('data-i18n-attr', 'aria-label:common.save;onclick:app.name;srcdoc:app.name');
    singleEl.textContent = 'Old';
    localizeDocument(singleEl, 'zh-TW');
    expect(singleEl.textContent).toBe(zhTW['common.save']);
    expect(singleEl.getAttribute('aria-label')).toBe(zhTW['common.save']);
    expect(singleEl.getAttribute('onclick')).toBeNull();
    expect(singleEl.getAttribute('srcdoc')).toBeNull();

    void win.close();
  });

  it('ensures all 4 HTML entrypoints tag every visible text node and reference valid i18n keys', () => {
    const htmlFiles = [
      'src/sidepanel/sidepanel.html',
      'src/settings/settings.html',
      'src/onboarding/onboarding.html',
      'src/permissions/mic-permission.html'
    ];

    for (const rel of htmlFiles) {
      const html = readFileSync(resolve(ROOT, rel), 'utf8');
      const win = new Window();
      win.document.write(html);
      const doc = win.document as unknown as Document;

      // Verify every data-i18n key exists in all 3 locales.
      for (const el of doc.querySelectorAll('[data-i18n]')) {
        const key = el.getAttribute('data-i18n')?.trim() ?? '';
        expect(Object.hasOwn(en, key), `${rel}: unknown data-i18n key "${key}"`).toBe(true);
        expect(Object.hasOwn(zhCN, key), `${rel}: missing zh-CN key "${key}"`).toBe(true);
        expect(Object.hasOwn(zhTW, key), `${rel}: missing zh-TW key "${key}"`).toBe(true);
      }

      // Verify every data-i18n-attr key exists in all 3 locales.
      for (const el of doc.querySelectorAll('[data-i18n-attr]')) {
        const spec = el.getAttribute('data-i18n-attr') ?? '';
        for (const pair of spec.split(';')) {
          const trimmed = pair.trim();
          if (!trimmed) {
            continue;
          }
          const [, key] = trimmed.split(':').map(s => s.trim());
          expect(key && Object.hasOwn(en, key), `${rel}: unknown data-i18n-attr key "${key}"`).toBe(true);
        }
      }

      // Verify ZERO untagged visible text nodes in <head><title> or <body>.
      const untagged: string[] = [];
      const walk = (node: Node): void => {
        if (node.nodeType === 3) {
          const text = node.textContent?.trim() ?? '';
          if (text.length > 0) {
            const parent = node.parentElement;
            const tag = parent?.tagName.toLowerCase();
            if (tag !== 'script' && tag !== 'style') {
              const hasI18n = parent?.closest('[data-i18n]') !== null;
              if (!hasI18n) {
                untagged.push(`${tag ?? 'node'}: "${text}"`);
              }
            }
          }
          return;
        }
        for (const child of Array.from(node.childNodes)) {
          walk(child);
        }
      };
      walk(doc.documentElement);
      expect(untagged, `${rel} contains untagged visible text nodes`).toEqual([]);

      void win.close();
    }
  });
});
