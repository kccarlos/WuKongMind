// Voice bench: the bench's pages in Node, without a browser. The real HTML, CSS and scripts run in happy-dom; layout and
// painting do not exist there. Good enough to click, choose, type and read the state; a real browser has the last word.
import { createContext, isContext, runInContext } from 'node:vm';
import { Window } from 'happy-dom';
import type { PageState } from '../../core/events';
import { respond } from '../../sites/site';

const LIMIT_MS = 5_000;

/** What happy-dom lacks and the bench's pages use. */
const SHIMS = `
globalThis.Option ??= function (text = '', value = text) { const o = document.createElement('option'); o.textContent = text; o.value = value; return o; };
window.scrollTo = () => {};
globalThis.structuredClone ??= value => JSON.parse(JSON.stringify(value));
document.queryCommandState ??= () => false;
document.execCommand ??= command => {
  const tag = { bold: 'b', italic: 'i' }[command], range = getSelection().rangeCount ? getSelection().getRangeAt(0) : undefined;
  if (!tag || !range || range.collapsed) return false;
  const wrapper = document.createElement(tag);
  wrapper.style.cssText = { bold: 'font-weight: bold', italic: 'font-style: italic' }[command]; // no browser styles here
  wrapper.append(range.extractContents());
  range.insertNode(wrapper);
  return true;
};
`;

export interface SavedStyle {
  readonly name: string;
  readonly css: string;
}

export interface NodePage {
  readonly url: string;
  open(url: string): Promise<void>;
  evaluate(code: string): unknown;
  /** Runs the body of an async function, as the product's run_js does. */
  run(body: string): Promise<unknown>;
  text(): string;
  state(expression: string): PageState;
  /** Styles that the "extension" adds to every page. */
  readonly saved: SavedStyle[];
  close(): Promise<void>;
}

export function createNodePage(): NodePage {
  let window: Window | undefined;
  let opening: Promise<void> | undefined;
  let current = 'about:blank';
  const saved: SavedStyle[] = [];

  const evaluate = (code: string): unknown => {
    if (!window) {
      throw new Error('no page is open');
    }
    return runInContext(code, window as unknown as object, { timeout: LIMIT_MS });
  };

  const load = async (address: string): Promise<void> => {
    const url = new URL(address);
    const page = respond(url);
    if (page.status !== 200) {
      throw new Error(`${url.pathname}: ${page.status}`);
    }
    await window?.happyDOM.abort();
    current = url.href;
    const next = new Window({
      url: url.href,
      settings: { disableCSSFileLoading: true, disableJavaScriptFileLoading: true, handleDisabledFileLoadingAsSuccess: true }
    });
    window = next;
    if (!isContext(next)) {
      createContext(next as unknown as object);
    }
    const scripts: { name: string; code: string }[] = [];
    const body = page.body
      .replace(/<link rel="stylesheet" href="([^"]+)">/g, (_tag, href: string) => `<style>${respond(new URL(href, url)).body}</style>`)
      .replace(/<script(?: src="([^"]+)")?>([\s\S]*?)<\/script>/g, (_tag, src: string | undefined, inline: string) => {
        scripts.push(src ? { name: src, code: respond(new URL(src, url)).body } : { name: `${url.pathname} inline`, code: inline });
        return '';
      });
    // The pages' own requests are answered in this process.
    Object.assign(next, {
      fetch: async (target: string | URL) => {
        const answer = respond(new URL(String(target), url));
        return {
          ok: answer.status === 200,
          status: answer.status,
          text: async () => answer.body,
          json: async () => JSON.parse(answer.body)
        };
      }
    });
    evaluate(SHIMS);
    next.document.write(body);
    for (const { name, css } of saved) {
      const style = next.document.createElement('style');
      style.id = name;
      style.textContent = css;
      next.document.head.append(style);
    }
    for (const { name, code } of scripts) {
      runInContext(code, next as unknown as object, { filename: name, timeout: LIMIT_MS });
    }
    next.document.addEventListener('click', event => {
      const link = (event.target as unknown as Element | null)?.closest?.('a[href]');
      if (link && !event.defaultPrevented) {
        event.preventDefault();
        opening = load(new URL(link.getAttribute('href') ?? '', url).href);
      }
    });
  };

  return {
    saved,
    get url() {
      return current;
    },
    async open(url) {
      await load(url);
    },
    evaluate,
    async run(body) {
      const result = await (evaluate(`(async () => {${body}\n})()`) as Promise<unknown>);
      await opening;
      opening = undefined;
      return result;
    },
    text: () => window?.document.body.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    // Plain data only: objects made inside the page have the page's own prototypes.
    state: expression => JSON.parse(JSON.stringify(evaluate(`(${expression})`))) as PageState,
    async close() {
      await window?.happyDOM.abort();
      window = undefined;
    }
  };
}
