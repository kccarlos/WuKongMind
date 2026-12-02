// Trilingual localization runtime (en, zh-CN, zh-TW).
// Security invariants:
// - Pure shared module: zero DOM or chrome.* calls at import time.
// - Prototype-pollution safe lookups via Object.hasOwn.
// - localizeDocument uses ONLY textContent and setAttribute (NEVER innerHTML or data-i18n-html).

import type { LocalePreference, SupportedLocale } from '../types/config';
import { en } from './en';
import { zhCN } from './zh-CN';
import { zhTW } from './zh-TW';

export type { LocalePreference, SupportedLocale };
export type { MessageKey } from './en';

export const LOCALES: Readonly<Record<SupportedLocale, Readonly<Record<string, string>>>> = Object.freeze({
  en,
  'zh-CN': zhCN,
  'zh-TW': zhTW
});

const TRADITIONAL_CHINESE_LOCALE = /^zh[-_](?:tw|hk|mo|hant)(?:[-_]|$)/i;
const CHINESE_LOCALE = /^zh(?:[-_]|$)/i;
const PLACEHOLDER_REGEX = /\{([a-zA-Z0-9_]+)\}/g;

let preferredLocale: SupportedLocale | null = null;
let cachedAutoLocale: SupportedLocale | null = null;

export function resolveLocale(language?: unknown): SupportedLocale {
  if (typeof language !== 'string') {
    return 'en';
  }
  const normalized = language.trim();
  if (!normalized) {
    return 'en';
  }
  if (TRADITIONAL_CHINESE_LOCALE.test(normalized)) {
    return 'zh-TW';
  }
  if (CHINESE_LOCALE.test(normalized)) {
    return 'zh-CN';
  }
  return 'en';
}

function detectBrowserLocale(): SupportedLocale {
  try {
    const chromeUiLanguage = (globalThis as { chrome?: { i18n?: { getUILanguage?: () => string } } }).chrome?.i18n?.getUILanguage?.();
    if (typeof chromeUiLanguage === 'string' && chromeUiLanguage.trim()) {
      return resolveLocale(chromeUiLanguage);
    }
  } catch {
    // Ignore invalidated MV3 extension context errors and fall back to navigator.language.
  }

  try {
    const navLang = (globalThis as { navigator?: { language?: string } }).navigator?.language;
    if (typeof navLang === 'string' && navLang.trim()) {
      return resolveLocale(navLang);
    }
  } catch {
    // Ignore inaccessible navigator.language getters and fall back to 'en'.
  }

  return 'en';
}

export function getLocale(): SupportedLocale {
  if (preferredLocale !== null) {
    return preferredLocale;
  }
  if (cachedAutoLocale === null) {
    cachedAutoLocale = detectBrowserLocale();
  }
  return cachedAutoLocale;
}

export function setLocale(locale: LocalePreference | null): void {
  if (locale === null || locale === 'auto') {
    preferredLocale = null;
    cachedAutoLocale = null;
    return;
  }
  if (typeof locale === 'string' && Object.hasOwn(LOCALES, locale)) {
    preferredLocale = locale;
    return;
  }
  preferredLocale = resolveLocale(locale);
}

export function intlLocale(locale?: SupportedLocale): string | undefined {
  const resolved = locale ?? getLocale();
  return resolved === 'en' ? undefined : resolved;
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) {
    return template;
  }
  return template.replace(PLACEHOLDER_REGEX, (match, name: string) => {
    if (!Object.hasOwn(params, name)) {
      return match;
    }
    return String(params[name]);
  });
}

function lookupTemplate(key: string, locale: SupportedLocale): string | null {
  const table = Object.hasOwn(LOCALES, locale) ? LOCALES[locale] : LOCALES.en;
  if (Object.hasOwn(table, key)) {
    return table[key] ?? null;
  }
  if (Object.hasOwn(en, key)) {
    return en[key as keyof typeof en];
  }
  return null;
}

export function t(key: string, params?: Record<string, string | number>, locale?: SupportedLocale): string {
  const resolved = locale ?? getLocale();
  const template = lookupTemplate(key, resolved);
  if (template === null) {
    console.warn(`WukongMind i18n: missing message key "${key}"`);
    return key;
  }
  return interpolate(template, params);
}

export function tn(key: string, count: number, params?: Record<string, string | number>, locale?: SupportedLocale): string {
  const resolved = locale ?? getLocale();
  const oneKey = `${key}.one`;
  const otherKey = `${key}.other`;
  const useSingular = resolved === 'en' && count === 1 && Object.hasOwn(en, oneKey);
  const chosenKey = useSingular ? oneKey : otherKey;
  return t(chosenKey, { count, ...params }, resolved);
}

function isElementLike(node: Document | DocumentFragment | Element): node is Element {
  return 'hasAttribute' in node && typeof node.hasAttribute === 'function';
}

function localizeTextElement(el: Element, locale: SupportedLocale): void {
  const key = el.getAttribute('data-i18n')?.trim();
  if (!key) {
    return;
  }
  el.textContent = t(key, undefined, locale);
}

const SAFE_I18N_ATTRS = new Set([
  'aria-label',
  'aria-description',
  'aria-placeholder',
  'aria-roledescription',
  'aria-valuetext',
  'title',
  'placeholder',
  'alt',
  'label'
]);

function localizeAttrElement(el: Element, locale: SupportedLocale): void {
  const rawSpec = el.getAttribute('data-i18n-attr');
  if (!rawSpec) {
    return;
  }
  for (const pair of rawSpec.split(';')) {
    const trimmedPair = pair.trim();
    if (!trimmedPair) {
      continue;
    }
    const colonIdx = trimmedPair.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const attrName = trimmedPair.slice(0, colonIdx).trim();
    const key = trimmedPair.slice(colonIdx + 1).trim();
    if (!attrName || !key) {
      continue;
    }
    const normalizedAttr = attrName.toLowerCase();
    // Strictly allowlist safe text and accessibility attributes (blocks URL/CSS/event sinks and invalid names).
    if (!SAFE_I18N_ATTRS.has(normalizedAttr)) {
      continue;
    }
    el.setAttribute(normalizedAttr, t(key, undefined, locale));
  }
}

function applyLocalizationToTree(root: Document | DocumentFragment | Element, locale: SupportedLocale): void {
  if (isElementLike(root)) {
    if (root.hasAttribute('data-i18n')) {
      localizeTextElement(root, locale);
    }
    if (root.hasAttribute('data-i18n-attr')) {
      localizeAttrElement(root, locale);
    }
    if (root.tagName.toLowerCase() === 'template' && 'content' in root && root.content) {
      applyLocalizationToTree(root.content as DocumentFragment, locale);
    }
  }

  const textNodes = root.querySelectorAll('[data-i18n]');
  for (const el of textNodes) {
    localizeTextElement(el, locale);
  }

  const attrNodes = root.querySelectorAll('[data-i18n-attr]');
  for (const el of attrNodes) {
    localizeAttrElement(el, locale);
  }

  const templates = root.querySelectorAll('template');
  for (const tpl of templates) {
    if ('content' in tpl && tpl.content) {
      applyLocalizationToTree(tpl.content, locale);
    }
  }
}

export function localizeDocument(doc?: Document | DocumentFragment | Element | null, locale?: SupportedLocale): void {
  if (!doc) {
    return;
  }
  const resolved = locale ?? getLocale();
  if ('documentElement' in doc && doc.documentElement) {
    doc.documentElement.lang = resolved;
  }
  applyLocalizationToTree(doc, resolved);
  if ('title' in doc && typeof doc.querySelector === 'function') {
    const titleEl = doc.querySelector('title[data-i18n]');
    const titleKey = titleEl?.getAttribute('data-i18n')?.trim();
    if (titleKey) {
      doc.title = t(titleKey, undefined, resolved);
    }
  }
}
