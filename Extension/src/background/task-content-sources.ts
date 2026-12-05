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

// A site without its scheme: `https://example.com` and `http://example.com` are one owner.
function ownerOf(site: string): string {
  return site.replace(/^https?:\/\//, '');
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
   * http and https of one registrable domain count as one site: Chrome upgrades HSTS sites (reddit.com) while a tool
   * may still name the http URL, and both belong to the same owner.
   */
  hasReadBeyond(target: { readonly tabId?: number; readonly url: string }): boolean {
    const targetOwner = ownerOf(siteOfUrl(target.url));
    for (const source of this.sources.values()) {
      if (ownerOf(source.site) !== targetOwner) {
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
