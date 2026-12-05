// Section 9: Language & Appearance (`id="section-appearance"`, `data-section="appearance"`).
// Supports live trilingual switching (auto/en/zh-CN/zh-TW), live theme switching (system/light/dark),
// reading language, and custom instructions.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { applyThemeToDocument } from '@/shared/design/theme';
import { openShortcutSettings } from '@/shared/entry-requests';
import { getLocale, localizeDocument, setLocale, t } from '@/shared/locales/i18n';
import { DEFAULT_SYNC_GENERAL_CONFIG } from '@/shared/types';
import type { LocalePreference, PublicConfigSnapshot, SyncGeneralConfig, ThemePreference } from '@/shared/types';
import type { SettingsContext, SettingsSectionHandle } from '../types';

export interface AppearanceSectionHandle extends SettingsSectionHandle {
  readGeneralPatch(): Partial<SyncGeneralConfig>;
}

const VALID_LOCALES = new Set<LocalePreference>(['auto', 'en', 'zh-CN', 'zh-TW']);
const VALID_THEMES = new Set<ThemePreference>(['system', 'light', 'dark']);

export function createAppearanceSection(ctx: SettingsContext): AppearanceSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-appearance';
  section.dataset.section = 'appearance';
  section.className = 'wk-settings-section';
  section.setAttribute('aria-label', 'Appearance');

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-appearance';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  const grid = doc.createElement('div');
  grid.className = 'wk-field-grid';

  // Language select
  const langField = doc.createElement('div');
  langField.className = 'wk-field';
  const langLabel = doc.createElement('label');
  langLabel.className = 'wk-field-label';
  langLabel.htmlFor = 'wk-appearance-language';
  const langSelect = doc.createElement('select');
  langSelect.id = 'wk-appearance-language';
  langSelect.name = 'locale';
  langSelect.className = 'wk-select';

  const langAutoOpt = doc.createElement('option');
  langAutoOpt.value = 'auto';
  const langEnOpt = doc.createElement('option');
  langEnOpt.value = 'en';
  langEnOpt.textContent = 'English';
  const langZhCnOpt = doc.createElement('option');
  langZhCnOpt.value = 'zh-CN';
  langZhCnOpt.textContent = '简体中文';
  const langZhTwOpt = doc.createElement('option');
  langZhTwOpt.value = 'zh-TW';
  langZhTwOpt.textContent = '繁體中文';
  langSelect.append(langAutoOpt, langEnOpt, langZhCnOpt, langZhTwOpt);
  langField.append(langLabel, langSelect);

  // Theme select
  const themeField = doc.createElement('div');
  themeField.className = 'wk-field';
  const themeLabel = doc.createElement('label');
  themeLabel.className = 'wk-field-label';
  themeLabel.htmlFor = 'wk-appearance-theme';
  const themeSelect = doc.createElement('select');
  themeSelect.id = 'wk-appearance-theme';
  themeSelect.name = 'theme';
  themeSelect.className = 'wk-select';

  const themeSystemOpt = doc.createElement('option');
  themeSystemOpt.value = 'system';
  const themeLightOpt = doc.createElement('option');
  themeLightOpt.value = 'light';
  const themeDarkOpt = doc.createElement('option');
  themeDarkOpt.value = 'dark';
  themeSelect.append(themeSystemOpt, themeLightOpt, themeDarkOpt);
  themeField.append(themeLabel, themeSelect);

  // Reading language input
  const readingField = doc.createElement('div');
  readingField.className = 'wk-field';
  const readingLabel = doc.createElement('label');
  readingLabel.className = 'wk-field-label';
  readingLabel.htmlFor = 'wk-appearance-reading-lang';
  const readingInput = doc.createElement('input');
  readingInput.type = 'text';
  readingInput.id = 'wk-appearance-reading-lang';
  readingInput.name = 'readingLanguage';
  readingInput.className = 'wk-input';
  readingInput.maxLength = 32;
  readingField.append(readingLabel, readingInput);

  grid.append(langField, themeField, readingField);
  section.appendChild(grid);

  const edgeRow = doc.createElement('div');
  edgeRow.className = 'wk-switch-row';
  const edgeCopy = doc.createElement('div');
  edgeCopy.className = 'wk-switch-copy';
  const edgeLabel = doc.createElement('label');
  edgeLabel.className = 'wk-field-label';
  edgeLabel.htmlFor = 'wk-appearance-gold-edge';
  edgeCopy.appendChild(edgeLabel);
  const edgeSwitch = doc.createElement('input');
  edgeSwitch.type = 'checkbox';
  edgeSwitch.id = 'wk-appearance-gold-edge';
  edgeSwitch.name = 'agentGoldEdge';
  edgeSwitch.className = 'wk-switch';
  edgeSwitch.setAttribute('role', 'switch');
  edgeSwitch.setAttribute('data-testid', 'toggle-gold-edge');
  edgeSwitch.checked = DEFAULT_SYNC_GENERAL_CONFIG.agentGoldEdge;
  edgeRow.append(edgeCopy, edgeSwitch);
  section.appendChild(edgeRow);

  // Custom system prompt textarea
  const promptField = doc.createElement('div');
  promptField.className = 'wk-field';
  const promptLabel = doc.createElement('label');
  promptLabel.className = 'wk-field-label';
  promptLabel.htmlFor = 'wk-appearance-system-prompt';
  const promptTextarea = doc.createElement('textarea');
  promptTextarea.id = 'wk-appearance-system-prompt';
  promptTextarea.name = 'systemPrompt';
  promptTextarea.className = 'wk-textarea';
  promptTextarea.maxLength = 1200;
  const promptHint = doc.createElement('p');
  promptHint.id = 'wk-appearance-system-prompt-hint';
  promptHint.className = 'wk-field-hint';
  promptTextarea.setAttribute('aria-describedby', promptHint.id);
  promptField.append(promptLabel, promptTextarea, promptHint);
  section.appendChild(promptField);

  // Keyboard shortcut: Chrome owns the key binding, so this only points there.
  const shortcutRow = doc.createElement('p');
  shortcutRow.className = 'wk-type-footnote';
  const shortcutHint = doc.createElement('span');
  const shortcutBtn = doc.createElement('button');
  shortcutBtn.type = 'button';
  shortcutBtn.className = 'wk-btn wk-btn-quiet';
  shortcutBtn.dataset.testid = 'shortcut-settings-btn';
  shortcutBtn.addEventListener('click', openShortcutSettings);
  shortcutRow.append(shortcutHint, ' ', shortcutBtn);
  section.appendChild(shortcutRow);

  const persistGeneralPatch = async (patch: Partial<SyncGeneralConfig>): Promise<void> => {
    const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', { general: patch });
    if (res.success && res.data) {
      ctx.setConfig(res.data);
    }
  };

  langSelect.addEventListener('change', () => {
    const raw = langSelect.value;
    const locale: LocalePreference = VALID_LOCALES.has(raw as LocalePreference) ? (raw as LocalePreference) : 'auto';
    setLocale(locale);
    const resolved = getLocale();
    localizeDocument(doc, resolved);
    ctx.onLocaleUpdatedLocally();
    void persistGeneralPatch({ locale });
  });

  themeSelect.addEventListener('change', () => {
    const raw = themeSelect.value;
    const theme: ThemePreference = VALID_THEMES.has(raw as ThemePreference) ? (raw as ThemePreference) : 'system';
    applyThemeToDocument(theme, doc);
    void persistGeneralPatch({ theme });
  });

  edgeSwitch.addEventListener('change', () => {
    void persistGeneralPatch({ agentGoldEdge: edgeSwitch.checked });
  });

  readingInput.addEventListener('change', () => {
    void persistGeneralPatch({ readingLanguage: readingInput.value.trim() });
  });

  promptTextarea.addEventListener('change', () => {
    void persistGeneralPatch({ systemPrompt: promptTextarea.value });
  });

  const readGeneralPatch = (): Partial<SyncGeneralConfig> => {
    const locale: LocalePreference = VALID_LOCALES.has(langSelect.value as LocalePreference)
      ? (langSelect.value as LocalePreference)
      : 'auto';
    const theme: ThemePreference = VALID_THEMES.has(themeSelect.value as ThemePreference)
      ? (themeSelect.value as ThemePreference)
      : 'system';
    return {
      locale,
      theme,
      readingLanguage: readingInput.value.trim(),
      agentGoldEdge: edgeSwitch.checked,
      systemPrompt: promptTextarea.value
    };
  };

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.appearance');
    langLabel.textContent = t('settings.appearance.language');
    langAutoOpt.textContent = t('settings.appearance.languageAuto');
    themeLabel.textContent = t('settings.appearance.theme');
    themeSystemOpt.textContent = t('settings.appearance.themeSystem');
    themeLightOpt.textContent = t('settings.appearance.themeLight');
    themeDarkOpt.textContent = t('settings.appearance.themeDark');
    readingLabel.textContent = t('settings.appearance.readingLanguage');
    edgeLabel.textContent = t('settings.appearance.goldEdge');
    promptLabel.textContent = t('settings.appearance.systemPrompt');
    promptHint.textContent = t('settings.appearance.systemPromptHint');
    shortcutHint.textContent = t('entry.shortcutHint');
    shortcutBtn.textContent = t('entry.shortcutAction');
  };

  const hydrate = (config: PublicConfigSnapshot): void => {
    langSelect.value = config.general.locale;
    themeSelect.value = config.general.theme;
    readingInput.value = config.general.readingLanguage;
    edgeSwitch.checked = config.general.agentGoldEdge;
    promptTextarea.value = config.general.systemPrompt;
  };

  updateLabels();

  return {
    id: 'appearance',
    element: section,
    hydrate,
    updateLabels,
    readGeneralPatch
  };
}
