// What the agent was offered as is, for the off-site check (callLeavesPageSite, eval finding 3).
// Layer: background (zero DOM globals).

import { siteRuleKey } from '@/shared/tools/action-class';
import { extractUrls } from './suggest-next';

interface OfferedCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

interface OfferedResult {
  readonly content: string;
  readonly isError?: boolean;
  readonly touchedUrls?: readonly string[];
}

// URLs may come from these results; not other tools, which may echo URLs the agent wrote itself (a file it saved).
const URL_SOURCES = new Set(['read_page', 'tabs', 'navigate', 'search_forum', 'search_comments', 'list_latest', 'read_topic']);
// Tokens (topic ids) only from reads of one site's own content: never the tab list, which shows other tabs' titles.
const TEXT_SOURCES = new Set(['read_page', 'navigate', 'search_forum', 'search_comments', 'list_latest', 'read_topic']);
const PROMPT = '*';
const MIN_TOKEN_LENGTH = 3;

export class OfferedContent {
  private readonly urls = new Set<string>();
  private readonly texts: Array<{ readonly site: string; readonly text: string }> = [];

  constructor(prompt: string) {
    this.offerUrls([prompt]);
    this.texts.push({ site: PROMPT, text: prompt });
  }

  /**
   * Records a tool result. `pageUrl` is the page the call ran on; a navigation's text belongs to where it went, and a
   * forum read with a url to the site of that url.
   */
  record(call: OfferedCall, result: OfferedResult, pageUrl: string): void {
    if (result.isError) {
      return;
    }
    if (URL_SOURCES.has(call.name)) {
      this.offerUrls([result.content, ...(result.touchedUrls ?? [])]);
    }
    if (TEXT_SOURCES.has(call.name)) {
      const url = typeof call.arguments.url === 'string' ? call.arguments.url : '';
      const source = call.name === 'navigate' ? (result.touchedUrls?.[0] ?? url) : url || pageUrl;
      const site = siteRuleKey(source);
      if (site) {
        this.texts.push({ site, text: result.content });
      }
    }
  }

  /** Exact URL, or the same origin and path when the agent's URL adds no query or fragment. */
  isOfferedUrl(raw: string): boolean {
    try {
      return this.urls.has(new URL(raw).href);
    } catch {
      return false;
    }
  }

  /** True when `raw` (3 or more characters) appeared as a whole token in the prompt or in text read on `pageUrl`'s site. */
  isOfferedText(raw: string, pageUrl: string): boolean {
    const token = raw.trim();
    const site = siteRuleKey(pageUrl);
    if (token.length < MIN_TOKEN_LENGTH) {
      return false;
    }
    const pattern = new RegExp(`(?<![\\w-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
    return this.texts.some(entry => (entry.site === PROMPT || (site !== '' && entry.site === site)) && pattern.test(entry.text));
  }

  private offerUrls(texts: readonly string[]): void {
    for (const url of texts.flatMap(extractUrls)) {
      if (url) {
        this.urls.add(url);
        this.urls.add(url.replace(/[?#].*$/, ''));
      }
    }
  }
}
