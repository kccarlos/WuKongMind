import type { Locator, Page } from 'playwright/test';

export const EXTENSION_PAGE_PATHS = Object.freeze({
  sidepanel: 'src/sidepanel/sidepanel.html',
  settings: 'src/settings/settings.html',
  onboarding: 'src/onboarding/onboarding.html',
  micPermission: 'src/permissions/mic-permission.html'
} as const);

export const STATIC_ASSET_PATHS = Object.freeze({
  icons: ['icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png'],
  brand: [
    'brand/mark.svg',
    'brand/mark-mono-ink.svg',
    'brand/mark-mono-paper.svg',
    'brand/wave.svg',
    'brand/think.svg',
    'brand/run.svg',
    'brand/search.svg',
    'brand/cheer.svg'
  ]
} as const);

export const GOLD_RING_STATES = ['idle', 'working', 'needsYou', 'done', 'failed', 'unavailable'] as const;
export type GoldRingState = (typeof GOLD_RING_STATES)[number];

export const TEST_IDS = Object.freeze({
  // M1 Baseline root anchors
  sidepanelRoot: 'sidepanel-root',
  settingsRoot: 'settings-root',
  onboardingRoot: 'onboarding-root',
  micPermissionRoot: 'mic-permission-root',

  // Side Panel (PROJECT.md § 6 UI Testability Contract)
  composerInput: 'composer-input',
  composerSend: 'composer-send',
  composerStop: 'composer-stop',
  composerMic: 'composer-mic',
  composerHint: 'composer-hint',
  suggestionRow: 'suggestion-row',
  pageCard: 'page-card',
  goldRing: 'gold-ring',
  thisPageBtn: 'this-page-btn',
  thisPagePopover: 'this-page-popover',
  settingsBtn: 'settings-btn',
  historyBtn: 'history-btn',
  conversationList: 'conversation-list',
  toolRow: 'tool-row',
  confirmationCard: 'confirmation-card',
  consentDialog: 'consent-dialog',
  scriptReviewSheet: 'script-review-sheet',
  listenRow: 'listen-row',
  voiceOverlay: 'voice-overlay',

  // Settings (PROJECT.md § 6 UI Testability Contract)
  settingsNav: 'settings-nav',
  providerSelect: 'provider-select',
  apiKeyInput: 'api-key-input',
  saveSettingsBtn: 'save-settings-btn',
  selectAgentMode: 'select-agent-mode',
  toggleDeveloperMode: 'toggle-developer-mode',
  exportJsonBtn: 'export-json-btn',
  importJsonInput: 'import-json-input',

  // Onboarding (PROJECT.md § 6 UI Testability Contract)
  termsAcceptBtn: 'terms-accept-btn',
  openSidepanelBtn: 'open-sidepanel-btn'
} as const);

export type TestIdKey = keyof typeof TEST_IDS;
export type TestIdValue = (typeof TEST_IDS)[TestIdKey];

export interface ThemeTokenPalette {
  readonly groundHex: string;
  readonly groundRgb: string;
  readonly surfaceHex: string;
  readonly surfaceRgb: string;
  readonly surfaceRaisedHex: string;
  readonly surfaceRaisedRgb: string;
  readonly inkHex: string;
  readonly inkRgb: string;
  readonly goldHex: string;
  readonly goldRgb: string;
  readonly onGoldHex: string;
  readonly onGoldRgb: string;
  readonly goldInkHex: string;
  readonly goldInkRgb: string;
  readonly jadeHex: string;
  readonly jadeRgb: string;
  readonly cinnabarHex: string;
  readonly cinnabarRgb: string;
}

export const DESIGN_TOKENS: Readonly<{ light: ThemeTokenPalette; dark: ThemeTokenPalette }> = Object.freeze({
  light: Object.freeze({
    groundHex: '#f7f3ea',
    groundRgb: 'rgb(247, 243, 234)',
    surfaceHex: '#fffdf8',
    surfaceRgb: 'rgb(255, 253, 248)',
    surfaceRaisedHex: '#efe9dc',
    surfaceRaisedRgb: 'rgb(239, 233, 220)',
    inkHex: '#1a1612',
    inkRgb: 'rgb(26, 22, 18)',
    goldHex: '#b07f0c',
    goldRgb: 'rgb(176, 127, 12)',
    onGoldHex: '#1a1612',
    onGoldRgb: 'rgb(26, 22, 18)',
    goldInkHex: '#8a6200',
    goldInkRgb: 'rgb(138, 98, 0)',
    jadeHex: '#1f6f66',
    jadeRgb: 'rgb(31, 111, 102)',
    cinnabarHex: '#b3321f',
    cinnabarRgb: 'rgb(179, 50, 31)'
  }),
  dark: Object.freeze({
    groundHex: '#14110e',
    groundRgb: 'rgb(20, 17, 14)',
    surfaceHex: '#1f1b16',
    surfaceRgb: 'rgb(31, 27, 22)',
    surfaceRaisedHex: '#2a251e',
    surfaceRaisedRgb: 'rgb(42, 37, 30)',
    inkHex: '#f4eee2',
    inkRgb: 'rgb(244, 238, 226)',
    goldHex: '#e0b040',
    goldRgb: 'rgb(224, 176, 64)',
    onGoldHex: '#1a1612',
    onGoldRgb: 'rgb(26, 22, 18)',
    goldInkHex: '#e8bd55',
    goldInkRgb: 'rgb(232, 189, 85)',
    jadeHex: '#6fd0c2',
    jadeRgb: 'rgb(111, 208, 194)',
    cinnabarHex: '#ff7a5c',
    cinnabarRgb: 'rgb(255, 122, 92)'
  })
});

export const DESIGN_RADII = Object.freeze({
  sm: '6px',
  md: '10px',
  lg: '14px',
  sheet: '28px',
  full: '999px'
} as const);

export const DESIGN_MOTION = Object.freeze({
  quick: '180ms',
  smooth: '240ms',
  doneClose: '250ms',
  doneCheck: '120ms',
  fadeReduced: '150ms',
  ringTurn: '1100ms'
} as const);

export const EXPECTED_LOCALIZED_COPY = Object.freeze({
  en: Object.freeze({
    sidepanelStatusReady: 'Ready.',
    settingsHeading: 'Settings',
    settingsNavLabel: 'Settings sections',
    onboardingHeading: 'Welcome to WukongMind',
    micHeading: 'Microphone access',
    micStatusIdle: 'Allow microphone access to talk with WukongMind.'
  }),
  'zh-CN': Object.freeze({
    sidepanelStatusReady: '就绪。',
    settingsHeading: '设置',
    settingsNavLabel: '设置分区',
    onboardingHeading: '欢迎使用 WukongMind',
    micHeading: '麦克风权限',
    micStatusIdle: '允许麦克风权限即可与 WukongMind 语音对话。'
  }),
  'zh-TW': Object.freeze({
    sidepanelStatusReady: '就緒。',
    settingsHeading: '設定',
    settingsNavLabel: '設定分區',
    onboardingHeading: '歡迎使用 WukongMind',
    micHeading: '麥克風權限',
    micStatusIdle: '允許麥克風權限即可與 WukongMind 語音對話。'
  })
} as const);

export function byTestId(page: Page, testId: TestIdValue): Locator {
  return page.getByTestId(testId);
}

export function goldRingLocator(page: Page, state?: GoldRingState): Locator {
  if (state) {
    return page.locator(`[data-testid="${TEST_IDS.goldRing}"][data-state="${state}"]`);
  }
  return page.getByTestId(TEST_IDS.goldRing);
}

export function sidepanelLocators(page: Page) {
  return {
    root: byTestId(page, TEST_IDS.sidepanelRoot),
    goldRing: byTestId(page, TEST_IDS.goldRing),
    conversationList: byTestId(page, TEST_IDS.conversationList),
    composerInput: byTestId(page, TEST_IDS.composerInput),
    composerSend: byTestId(page, TEST_IDS.composerSend),
    composerStop: byTestId(page, TEST_IDS.composerStop),
    composerMic: byTestId(page, TEST_IDS.composerMic),
    composerHint: byTestId(page, TEST_IDS.composerHint),
    suggestionRow: byTestId(page, TEST_IDS.suggestionRow),
    pageCard: byTestId(page, TEST_IDS.pageCard),
    thisPageBtn: byTestId(page, TEST_IDS.thisPageBtn),
    thisPagePopover: byTestId(page, TEST_IDS.thisPagePopover),
    settingsBtn: byTestId(page, TEST_IDS.settingsBtn),
    historyBtn: byTestId(page, TEST_IDS.historyBtn),
    toolRows: byTestId(page, TEST_IDS.toolRow),
    confirmationCard: byTestId(page, TEST_IDS.confirmationCard),
    consentDialog: byTestId(page, TEST_IDS.consentDialog),
    scriptReviewSheet: byTestId(page, TEST_IDS.scriptReviewSheet),
    listenRow: byTestId(page, TEST_IDS.listenRow),
    voiceOverlay: byTestId(page, TEST_IDS.voiceOverlay)
  };
}

export function settingsLocators(page: Page) {
  return {
    root: byTestId(page, TEST_IDS.settingsRoot),
    nav: byTestId(page, TEST_IDS.settingsNav),
    providerSelect: byTestId(page, TEST_IDS.providerSelect),
    apiKeyInput: byTestId(page, TEST_IDS.apiKeyInput),
    saveSettingsBtn: byTestId(page, TEST_IDS.saveSettingsBtn),
    selectAgentMode: byTestId(page, TEST_IDS.selectAgentMode),
    toggleDeveloperMode: byTestId(page, TEST_IDS.toggleDeveloperMode),
    exportJsonBtn: byTestId(page, TEST_IDS.exportJsonBtn),
    importJsonInput: byTestId(page, TEST_IDS.importJsonInput)
  };
}

/** Picks a provider in Settings by its radio row (the provider select is now only the form's hidden value). */
export async function chooseProvider(page: Page, providerId: string): Promise<void> {
  await page.locator(`[data-testid="provider-radio"][data-provider-id="${providerId}"]`).click();
}

export function onboardingLocators(page: Page) {
  return {
    root: byTestId(page, TEST_IDS.onboardingRoot),
    termsAcceptBtn: byTestId(page, TEST_IDS.termsAcceptBtn),
    openSidepanelBtn: byTestId(page, TEST_IDS.openSidepanelBtn)
  };
}

export function micPermissionLocators(page: Page) {
  return {
    root: byTestId(page, TEST_IDS.micPermissionRoot)
  };
}
