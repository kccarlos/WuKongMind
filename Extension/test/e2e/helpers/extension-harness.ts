import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type BrowserContext, type ConsoleMessage, type Page, type Worker, chromium } from 'playwright/test';
import { EXTENSION_PAGE_PATHS, TEST_IDS } from './selectors';

export const EXTENSION_DIST_DIR = resolve(import.meta.dirname, '..', '..', '..', 'dist');

export type StorageAreaName = 'local' | 'sync' | 'session';

export interface LaunchExtensionOptions {
  readonly distDir?: string;
  readonly headless?: boolean;
  readonly hostResolverRules?: readonly string[];
  readonly extraHostPermissions?: readonly string[];
  readonly extraPermissions?: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly fakeMediaStream?: boolean;
  readonly locale?: string;
  readonly colorScheme?: 'light' | 'dark';
  /** 2 for screenshots people will look at (docs). */
  readonly deviceScaleFactor?: number;
  readonly serviceWorkerTimeoutMs?: number;
  readonly installReadyTimeoutMs?: number;
  readonly waitForInstallReady?: boolean;
  readonly dismissOnboarding?: boolean;
  readonly enableUserScripts?: boolean;
}

export interface TargetTabHandle {
  readonly page: Page;
  readonly tabId: number;
  readonly url: string;
}

export interface OpenSidePanelOptions {
  readonly theme?: 'light' | 'dark';
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
}

export interface OpenSettingsOptions {
  readonly embedded?: boolean;
  readonly section?: string;
  readonly theme?: 'light' | 'dark';
  readonly viewport?: { readonly width: number; readonly height: number };
}

export interface OpenOnboardingOptions {
  readonly reuseAutoOpened?: boolean;
  readonly theme?: 'light' | 'dark';
}

export interface StorageSeedPatch {
  readonly local?: Readonly<Record<string, unknown>>;
  readonly sync?: Readonly<Record<string, unknown>>;
  readonly session?: Readonly<Record<string, unknown>>;
}

export interface AllowUserScriptsResult {
  readonly available: boolean;
  readonly toggled: boolean;
  readonly alreadyEnabled: boolean;
  readonly reason?: string;
}

export interface DynamicDnrRuleSnapshot {
  readonly id: number;
  readonly priority?: number;
  readonly action: {
    readonly type: string;
    readonly requestHeaders?: ReadonlyArray<{
      readonly header: string;
      readonly operation: string;
      readonly value?: string;
    }>;
  };
  readonly condition: {
    readonly initiatorDomains?: readonly string[];
    readonly requestDomains?: readonly string[];
    readonly resourceTypes?: readonly string[];
  };
}

export interface ExtensionHarness {
  readonly context: BrowserContext;
  readonly extensionId: string;
  readonly distDir: string;
  readonly userDataDir: string;
  readonly pageErrors: string[];
  readonly consoleErrors: string[];
  getServiceWorker(timeoutMs?: number): Promise<Worker>;
  urlFor(relativePath: string, query?: Readonly<Record<string, string | number | boolean | undefined>>): string;
  waitForInstallReady(timeoutMs?: number): Promise<void>;
  waitForAutoOnboardingPage(timeoutMs?: number): Promise<Page | null>;
  openTargetTab(url: string, options?: { readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<TargetTabHandle>;
  openSidePanel(tabId?: number, options?: OpenSidePanelOptions): Promise<Page>;
  openSettings(options?: OpenSettingsOptions): Promise<Page>;
  openOnboarding(options?: OpenOnboardingOptions): Promise<Page>;
  openMicPermission(): Promise<Page>;
  sendMessage<T = unknown>(action: string, payload?: unknown, page?: Page): Promise<T>;
  seedStorage(patch: StorageSeedPatch): Promise<void>;
  readStorage<T extends Record<string, unknown> = Record<string, unknown>>(
    area?: StorageAreaName,
    keys?: string | string[] | null
  ): Promise<T>;
  clearStorage(areas?: readonly StorageAreaName[]): Promise<void>;
  getDynamicDnrRules(): Promise<DynamicDnrRuleSnapshot[]>;
  tryEnableAllowUserScripts(): Promise<AllowUserScriptsResult>;
  clearRecordedErrors(): void;
  close(): Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => {
    setTimeout(resolveDelay, ms);
  });
}

function prepareDistDirectory(
  sourceDistDir: string,
  extraHostPermissions?: readonly string[],
  extraPermissions?: readonly string[]
): { readonly activeDistDir: string; readonly tempDistDir: string | null } {
  const manifestPath = join(sourceDistDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Extension dist/manifest.json not found at ${manifestPath}. Build the extension before running E2E tests.`);
  }

  const hasExtraHosts = Boolean(extraHostPermissions && extraHostPermissions.length > 0);
  const hasExtraPerms = Boolean(extraPermissions && extraPermissions.length > 0);
  if (!hasExtraHosts && !hasExtraPerms) {
    return { activeDistDir: sourceDistDir, tempDistDir: null };
  }

  const tempDistDir = mkdtempSync(join(tmpdir(), 'wk-e2e-dist-'));
  try {
    cpSync(sourceDistDir, tempDistDir, { recursive: true });

    const copyManifestPath = join(tempDistDir, 'manifest.json');
    const parsed = JSON.parse(readFileSync(copyManifestPath, 'utf8')) as {
      permissions?: string[];
      host_permissions?: string[];
      [key: string]: unknown;
    };
    if (hasExtraHosts && extraHostPermissions) {
      const existingHosts = Array.isArray(parsed.host_permissions) ? parsed.host_permissions : [];
      parsed.host_permissions = Array.from(new Set([...existingHosts, ...extraHostPermissions]));
    }
    if (hasExtraPerms && extraPermissions) {
      const existingPerms = Array.isArray(parsed.permissions) ? parsed.permissions : [];
      parsed.permissions = Array.from(new Set([...existingPerms, ...extraPermissions]));
    }
    writeFileSync(copyManifestPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');

    return { activeDistDir: tempDistDir, tempDistDir };
  } catch (err) {
    rmSync(tempDistDir, { recursive: true, force: true });
    throw err;
  }
}

async function discoverServiceWorker(context: BrowserContext, timeoutMs: number): Promise<Worker> {
  const existing = context.serviceWorkers().find(worker => worker.url().startsWith('chrome-extension://'));
  if (existing) {
    return existing;
  }

  const deadline = Date.now() + timeoutMs;
  const waitPromise = context
    .waitForEvent('serviceworker', {
      predicate: worker => worker.url().startsWith('chrome-extension://'),
      timeout: timeoutMs
    })
    .catch(() => null);

  while (Date.now() < deadline) {
    const found = context.serviceWorkers().find(worker => worker.url().startsWith('chrome-extension://'));
    if (found) {
      return found;
    }
    const raced = await Promise.race([waitPromise, delay(100).then(() => 'tick' as const)]);
    if (raced !== 'tick' && raced !== null) {
      return raced;
    }
  }

  const finalCheck = context.serviceWorkers().find(worker => worker.url().startsWith('chrome-extension://'));
  if (finalCheck) {
    return finalCheck;
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for MV3 extension service worker.`);
}

export async function launchExtensionContext(options: LaunchExtensionOptions = {}): Promise<ExtensionHarness> {
  const sourceDistDir = options.distDir ?? EXTENSION_DIST_DIR;
  let tempDistDir: string | null = null;
  let userDataDir: string | null = null;
  let context: BrowserContext | null = null;
  let closed = false;

  const cleanupDirs = (): void => {
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true });
    }
    if (tempDistDir) {
      rmSync(tempDistDir, { recursive: true, force: true });
    }
  };

  try {
    const prepared = prepareDistDirectory(sourceDistDir, options.extraHostPermissions, options.extraPermissions);
    const activeDistDir = prepared.activeDistDir;
    tempDistDir = prepared.tempDistDir;
    const createdUserDataDir = mkdtempSync(join(tmpdir(), 'wk-e2e-profile-'));
    userDataDir = createdUserDataDir;
    const args: string[] = [
      `--disable-extensions-except=${activeDistDir}`,
      `--load-extension=${activeDistDir}`,
      '--no-first-run',
      '--no-default-browser-check'
    ];

    if (options.hostResolverRules && options.hostResolverRules.length > 0) {
      args.push(`--host-resolver-rules=${options.hostResolverRules.join(', ')}`, '--ignore-certificate-errors');
    }

    if (options.fakeMediaStream) {
      args.push('--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream');
    }

    if (options.locale) {
      args.push(`--lang=${options.locale}`);
    }

    if (options.extraArgs && options.extraArgs.length > 0) {
      args.push(...options.extraArgs);
    }

    const headless = options.headless ?? process.env.E2E_HEADED !== '1';
    const launchConfig = {
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' as const }),
      headless,
      args,
      ...(options.locale ? { locale: options.locale } : {}),
      ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}),
      ...(options.deviceScaleFactor ? { deviceScaleFactor: options.deviceScaleFactor } : {})
    };

    context = await chromium.launchPersistentContext(createdUserDataDir, launchConfig);

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const attachedPages = new WeakSet<Page>();

    const attachPageListeners = (page: Page): void => {
      if (attachedPages.has(page)) {
        return;
      }
      attachedPages.add(page);
      page.on('pageerror', err => {
        pageErrors.push(`[${page.url()}] ${err.message}`);
      });
      page.on('console', (msg: ConsoleMessage) => {
        if (msg.type() === 'error') {
          consoleErrors.push(`[${page.url()}] ${msg.text()}`);
        }
      });
    };

    for (const existingPage of context.pages()) {
      attachPageListeners(existingPage);
    }
    context.on('page', attachPageListeners);

    const swTimeout = options.serviceWorkerTimeoutMs ?? 15_000;
    let activeSw = await discoverServiceWorker(context, swTimeout);
    const extensionId = new URL(activeSw.url()).host;
    if (!/^[a-p]{32}$/.test(extensionId)) {
      throw new Error(`Unexpected extensionId parsed from service worker URL: ${activeSw.url()}`);
    }

    const liveContext = context;

    const getServiceWorker = async (timeoutMs = 10_000): Promise<Worker> => {
      const current = liveContext.serviceWorkers().find(worker => worker.url().startsWith(`chrome-extension://${extensionId}/`));
      if (current) {
        activeSw = current;
        return current;
      }
      activeSw = await discoverServiceWorker(liveContext, timeoutMs);
      return activeSw;
    };

    const urlFor = (relativePath: string, query?: Readonly<Record<string, string | number | boolean | undefined>>): string => {
      const normalized = relativePath.replace(/^\/+/, '');
      const targetUrl = new URL(`chrome-extension://${extensionId}/${normalized}`);
      if (query) {
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined) {
            targetUrl.searchParams.set(key, String(value));
          }
        }
      }
      return targetUrl.toString();
    };

    const getDynamicDnrRules = async (): Promise<DynamicDnrRuleSnapshot[]> => {
      const sw = await getServiceWorker();
      return sw.evaluate(async () => {
        const rules = await chrome.declarativeNetRequest.getDynamicRules();
        return rules.map(rule => ({
          id: rule.id,
          priority: rule.priority,
          action: {
            type: rule.action.type,
            requestHeaders: rule.action.requestHeaders?.map(header => ({
              header: header.header,
              operation: header.operation,
              ...(header.value !== undefined ? { value: header.value } : {})
            }))
          },
          condition: {
            ...(rule.condition.initiatorDomains ? { initiatorDomains: rule.condition.initiatorDomains } : {}),
            ...(rule.condition.requestDomains ? { requestDomains: rule.condition.requestDomains } : {}),
            ...(rule.condition.resourceTypes ? { resourceTypes: rule.condition.resourceTypes } : {})
          }
        }));
      });
    };

    const waitForAutoOnboardingPage = async (timeoutMs = 3_000): Promise<Page | null> => {
      const onboardingSuffix = `/${EXTENSION_PAGE_PATHS.onboarding}`;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = liveContext.pages().find(page => page.url().includes(onboardingSuffix));
        if (found) {
          await found.waitForLoadState('domcontentloaded').catch(() => {});
          return found;
        }
        await delay(100);
      }
      return null;
    };

    const waitForInstallReady = async (timeoutMs = options.installReadyTimeoutMs ?? 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const sw = await getServiceWorker(2_000);
          const ready = await sw.evaluate(async () => {
            const [rules, behavior] = await Promise.all([
              chrome.declarativeNetRequest.getDynamicRules({ ruleIds: [1] }),
              chrome.sidePanel.getPanelBehavior()
            ]);
            const dnrRule = rules[0];
            const domains = dnrRule?.condition?.requestDomains ?? [];
            const hasLocalhost = domains.includes('localhost') && domains.includes('127.0.0.1');
            return Boolean(dnrRule && hasLocalhost && behavior.openPanelOnActionClick === true);
          });
          if (ready) {
            return;
          }
        } catch {
          // Retry until SW settles.
        }
        await delay(100);
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for MV3 extension installation (DNR rule #1 + sidePanel behavior).`);
    };

    const openTargetTab = async (
      url: string,
      tabOptions?: { readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }
    ): Promise<TargetTabHandle> => {
      const swBefore = await getServiceWorker();
      const existingTabIds = await swBefore.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        return tabs.map(tab => tab.id).filter((id): id is number => typeof id === 'number');
      });

      const page = await liveContext.newPage();
      await page.goto(url, { waitUntil: tabOptions?.waitUntil ?? 'domcontentloaded' });
      const resolvedUrl = page.url();

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const sw = await getServiceWorker();
        const tabId = await sw.evaluate(
          async ({ targetUrl, priorIds }) => {
            const priorSet = new Set(priorIds);
            const allTabs = await chrome.tabs.query({});
            const newTabs = allTabs.filter(tab => {
              if (typeof tab.id !== 'number' || priorSet.has(tab.id)) {
                return false;
              }
              const tabUrl = tab.url ?? tab.pendingUrl ?? '';
              return !tabUrl.startsWith('chrome-extension://');
            });

            const exactMatch = newTabs.find(tab => tab.url === targetUrl);
            if (exactMatch && typeof exactMatch.id === 'number') {
              return exactMatch.id;
            }

            let normalizedTarget: string | null = null;
            try {
              const targetParsed = new URL(targetUrl);
              normalizedTarget = `${targetParsed.origin}${targetParsed.pathname}${targetParsed.search}`;
            } catch {
              normalizedTarget = null;
            }

            if (normalizedTarget !== null) {
              for (const tab of newTabs) {
                if (typeof tab.id !== 'number' || typeof tab.url !== 'string') {
                  continue;
                }
                try {
                  const parsed = new URL(tab.url);
                  if (`${parsed.origin}${parsed.pathname}${parsed.search}` === normalizedTarget) {
                    return tab.id;
                  }
                } catch {
                  // Ignore non-URL tab values.
                }
              }
            }

            if (newTabs.length === 1) {
              const onlyTab = newTabs[0];
              if (
                onlyTab
                && typeof onlyTab.id === 'number'
                && typeof onlyTab.url === 'string'
                && onlyTab.url.length > 0
                && (onlyTab.url !== 'about:blank' || targetUrl === 'about:blank')
              ) {
                return onlyTab.id;
              }
            }

            return null;
          },
          { targetUrl: resolvedUrl, priorIds: existingTabIds }
        );

        if (typeof tabId === 'number') {
          return { page, tabId, url: resolvedUrl };
        }
        await delay(100);
      }

      throw new Error(`Unable to resolve Chrome tabId for opened target tab: ${resolvedUrl}`);
    };

    const openSidePanel = async (tabId?: number, sidePanelOptions?: OpenSidePanelOptions): Promise<Page> => {
      const page = await liveContext.newPage();
      await page.setViewportSize(sidePanelOptions?.viewport ?? { width: 440, height: 760 });
      const targetUrl = urlFor(EXTENSION_PAGE_PATHS.sidepanel, {
        ...sidePanelOptions?.query,
        ...(tabId !== undefined ? { tabId } : {}),
        ...(sidePanelOptions?.theme ? { theme: sidePanelOptions.theme } : {})
      });
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await page.getByTestId(TEST_IDS.sidepanelRoot).waitFor({ state: 'attached', timeout: 10_000 });
      return page;
    };

    const openSettings = async (settingsOptions?: OpenSettingsOptions): Promise<Page> => {
      const page = await liveContext.newPage();
      const defaultViewport = settingsOptions?.embedded ? { width: 440, height: 760 } : { width: 960, height: 760 };
      await page.setViewportSize(settingsOptions?.viewport ?? defaultViewport);
      const targetUrl = urlFor(EXTENSION_PAGE_PATHS.settings, {
        ...(settingsOptions?.embedded ? { embedded: '1' } : {}),
        ...(settingsOptions?.section ? { section: settingsOptions.section } : {}),
        ...(settingsOptions?.theme ? { theme: settingsOptions.theme } : {})
      });
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await page.getByTestId(TEST_IDS.settingsRoot).waitFor({ state: 'attached', timeout: 10_000 });
      return page;
    };

    const openOnboarding = async (onboardingOptions?: OpenOnboardingOptions): Promise<Page> => {
      if (onboardingOptions?.reuseAutoOpened !== false) {
        const autoPage = await waitForAutoOnboardingPage(1_500);
        if (autoPage) {
          await autoPage.getByTestId(TEST_IDS.onboardingRoot).waitFor({ state: 'attached', timeout: 10_000 });
          return autoPage;
        }
      }
      const page = await liveContext.newPage();
      const targetUrl = urlFor(EXTENSION_PAGE_PATHS.onboarding, {
        ...(onboardingOptions?.theme ? { theme: onboardingOptions.theme } : {})
      });
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await page.getByTestId(TEST_IDS.onboardingRoot).waitFor({ state: 'attached', timeout: 10_000 });
      return page;
    };

    const openMicPermission = async (): Promise<Page> => {
      const page = await liveContext.newPage();
      await page.goto(urlFor(EXTENSION_PAGE_PATHS.micPermission), { waitUntil: 'domcontentloaded' });
      await page.getByTestId(TEST_IDS.micPermissionRoot).waitFor({ state: 'attached', timeout: 10_000 });
      return page;
    };

    const sendMessage = async <T = unknown>(action: string, payload?: unknown, page?: Page): Promise<T> => {
      let targetPage = page ?? liveContext.pages().find(p => p.url().startsWith(`chrome-extension://${extensionId}/`) && !p.isClosed());
      let createdTempPage = false;

      if (!targetPage) {
        targetPage = await openMicPermission();
        createdTempPage = true;
      }

      try {
        const message = payload === undefined ? { action } : { action, payload };
        return await targetPage.evaluate(async msg => {
          return chrome.runtime.sendMessage(msg);
        }, message);
      } finally {
        if (createdTempPage) {
          await targetPage.close().catch(() => {});
        }
      }
    };

    const seedStorage = async (patch: StorageSeedPatch): Promise<void> => {
      const sw = await getServiceWorker();
      await sw.evaluate(async data => {
        if (data.local && Object.keys(data.local).length > 0) {
          await chrome.storage.local.set(data.local);
        }
        if (data.sync && Object.keys(data.sync).length > 0) {
          await chrome.storage.sync.set(data.sync);
        }
        if (data.session && Object.keys(data.session).length > 0) {
          await chrome.storage.session.set(data.session);
        }
      }, patch);
    };

    const readStorage = async <T extends Record<string, unknown> = Record<string, unknown>>(
      area: StorageAreaName = 'local',
      keys: string | string[] | null = null
    ): Promise<T> => {
      const sw = await getServiceWorker();
      return sw.evaluate(
        async ({ areaName, keyFilter }) => {
          const storageArea = chrome.storage[areaName];
          const result = keyFilter === null ? await storageArea.get(null) : await storageArea.get(keyFilter);
          return result;
        },
        { areaName: area, keyFilter: keys }
      ) as Promise<T>;
    };

    const clearStorage = async (areas: readonly StorageAreaName[] = ['local', 'sync', 'session']): Promise<void> => {
      const sw = await getServiceWorker();
      await sw.evaluate(
        async areaList => {
          for (const areaName of areaList) {
            await chrome.storage[areaName].clear();
          }
        },
        [...areas]
      );
    };

    const checkUserScriptsInSw = async (): Promise<boolean> => {
      const sw = await getServiceWorker();
      return sw.evaluate(async () => {
        try {
          if (!chrome.userScripts || typeof chrome.userScripts.getScripts !== 'function') {
            return false;
          }
          await chrome.userScripts.getScripts();
          return true;
        } catch {
          return false;
        }
      });
    };

    const tryEnableAllowUserScripts = async (): Promise<AllowUserScriptsResult> => {
      if (await checkUserScriptsInSw()) {
        return { available: true, toggled: false, alreadyEnabled: true };
      }

      const extPage = await liveContext.newPage();
      try {
        await extPage.goto(`chrome://extensions/?id=${extensionId}`, { waitUntil: 'domcontentloaded' });
        const toggle = extPage.locator('#allow-user-scripts #crToggle');
        const visible = await toggle
          .waitFor({ state: 'visible', timeout: 5_000 })
          .then(() => true)
          .catch(() => false);

        if (!visible) {
          return {
            available: false,
            toggled: false,
            alreadyEnabled: false,
            reason: '#allow-user-scripts #crToggle not found on chrome://extensions'
          };
        }

        const isChecked = await toggle.evaluate(el => Boolean((el as HTMLElement & { checked?: boolean }).checked));
        if (!isChecked) {
          await toggle.click();
        }

        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (await checkUserScriptsInSw()) {
            return { available: true, toggled: !isChecked, alreadyEnabled: false };
          }
          await delay(150);
        }

        return {
          available: false,
          toggled: !isChecked,
          alreadyEnabled: false,
          reason: 'Allow User Scripts toggle clicked, but chrome.userScripts.getScripts() remained unavailable'
        };
      } finally {
        await extPage.close().catch(() => {});
      }
    };

    const clearRecordedErrors = (): void => {
      pageErrors.length = 0;
      consoleErrors.length = 0;
    };

    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await liveContext.close();
      } catch {
        // Ensure temp profile/dist cleanup still runs even if context already closed.
      } finally {
        cleanupDirs();
      }
    };

    if (options.waitForInstallReady !== false) {
      await waitForInstallReady();
    }

    if (options.dismissOnboarding) {
      const onboardingPage = await waitForAutoOnboardingPage(1_500);
      if (onboardingPage && !onboardingPage.isClosed()) {
        await onboardingPage.close().catch(() => {});
      }
    }

    if (options.enableUserScripts) {
      await tryEnableAllowUserScripts();
    }

    return {
      context: liveContext,
      extensionId,
      distDir: activeDistDir,
      userDataDir: createdUserDataDir,
      pageErrors,
      consoleErrors,
      getServiceWorker,
      urlFor,
      waitForInstallReady,
      waitForAutoOnboardingPage,
      openTargetTab,
      openSidePanel,
      openSettings,
      openOnboarding,
      openMicPermission,
      sendMessage,
      seedStorage,
      readStorage,
      clearStorage,
      getDynamicDnrRules,
      tryEnableAllowUserScripts,
      clearRecordedErrors,
      close
    };
  } catch (err) {
    if (context) {
      await context.close().catch(() => {});
    }
    cleanupDirs();
    throw err;
  }
}
