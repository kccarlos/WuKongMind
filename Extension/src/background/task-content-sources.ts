// Tracks which sites and tabs have fed content into the current agent task, so tools that can carry data out of a
// page (run_js) ask first after the task has read another site or another tab, in both agent modes.
// Layer: background (zero DOM globals, zero .then() chains).

import { sameSite, siteOfUrl } from './tools/http-client';

export interface TaskContentSource {
  /** `https://example.com`-style site (scheme + registrable domain), or OTHER_TABS_SITE. */
  readonly site: string;
  /** Tab the content was read from, when it came from a page in a tab. */
  readonly tabId?: number;
}

/** Marker for results that list every open tab (titles and URLs of other sites). */
export const OTHER_TABS_SITE = '*';

// Tools whose results never carry another page's content back to the model.
const NON_READING_TOOLS: ReadonlySet<string> = new Set([
  'navigate',
  'reload_page',
  'inject_css',
  'notify',
  'read_aloud',
  'file_write',
  'script_save',
  'script_update',
  'script_delete',
  'watch_topic'
]);

// Tools that read the page in the task's current tab.
const TAB_BOUND_TOOLS: ReadonlySet<string> = new Set([
  'read_page',
  'click',
  'type',
  'select_option',
  'press_key',
  'hover',
  'scroll',
  'run_js',
  'wait_for',
  'screenshot',
  'network_log',
  'page_tools_list',
  'page_tool_call'
]);

// Read on `source`, judged for `target`: the same site, or an http read for the https page of that domain (an
// HSTS-upgraded tab). Not the other way: data read over TLS stays beyond a plaintext page of the same domain.
function sameOwner(source: string, target: string): boolean {
  return source === target || (source.startsWith('http://') && target === `https://${source.slice('http://'.length)}`);
}

export class TaskContentSources {
  private readonly sources = new Map<string, TaskContentSource>();

  constructor(initial?: readonly TaskContentSource[]) {
    for (const source of initial ?? []) {
      this.add(source);
    }
  }

  private add(source: TaskContentSource): void {
    if (!source.site) {
      return;
    }
    this.sources.set(`${source.site}|${source.tabId ?? ''}`, source.tabId !== undefined ? { ...source } : { site: source.site });
  }

  /** Records what a finished tool call read. `at` is the task's tab and page URL when the call started. */
  record(
    toolName: string,
    args: Record<string, unknown>,
    result: { readonly isError?: boolean; readonly touchedUrls?: readonly string[] },
    at: { readonly tabId?: number; readonly pageUrl?: string }
  ): void {
    if (result.isError || NON_READING_TOOLS.has(toolName)) {
      return;
    }
    if (toolName === 'tabs') {
      if (args.action === 'list' || args.action === 'open') {
        this.add({ site: OTHER_TABS_SITE });
      }
      return;
    }
    const tabBound = TAB_BOUND_TOOLS.has(toolName);
    if (tabBound && at.pageUrl) {
      this.add({ site: siteOfUrl(at.pageUrl), ...(at.tabId !== undefined ? { tabId: at.tabId } : {}) });
    }
    for (const url of result.touchedUrls ?? []) {
      const onTaskTab = tabBound && at.tabId !== undefined && sameSite(url, at.pageUrl);
      this.add({ site: siteOfUrl(url), ...(onTaskTab ? { tabId: at.tabId } : {}) });
    }
  }

  /**
   * True when the task has read content from a site other than `target.url`'s, or from a tab other than `target.tabId`.
   * An http read counts as the https page's own site: Chrome upgrades HSTS sites (reddit.com) while a tool may still
   * name the http URL. An https read stays beyond an http page.
   */
  hasReadBeyond(target: { readonly tabId?: number; readonly url: string }): boolean {
    const targetSite = siteOfUrl(target.url);
    for (const source of this.sources.values()) {
      if (!sameOwner(source.site, targetSite)) {
        return true;
      }
      if (source.tabId !== undefined && target.tabId !== undefined && source.tabId !== target.tabId) {
        return true;
      }
    }
    return false;
  }

  snapshot(): TaskContentSource[] {
    return [...this.sources.values()].map(source => ({ ...source }));
  }
}
