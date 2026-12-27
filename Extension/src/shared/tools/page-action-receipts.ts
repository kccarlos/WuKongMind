// What a page action tells the model it did. The extension's tools and the iPhone app's page script share these texts.

import type {
  ClickExpect,
  ClickResult,
  PageActionResult,
  ReactionReceipt,
  ScrollResult,
  SelectOptionResult,
  TypeResult
} from '../types/messages';
import { cleanLabelText } from './clean-label-text';

// The reached line when the page unloaded before the receipt: a url_contains-only expectation is judged on the
// destination URL (as the bridge would have); text and element checks need the new page, so they stay unknown.
function lostReceiptReached(expect: unknown, url: string): string {
  if (!expect || typeof expect !== 'object') {
    return '';
  }
  const { url_contains: urlContains, ...rest } = expect as { url_contains?: unknown };
  const onlyUrl = typeof urlContains === 'string' && urlContains && Object.keys(rest).length === 0;
  return onlyUrl && url.includes(urlContains)
    ? '\nreached: yes (the page navigated to a URL containing it)'
    : '\nreached: unknown; read the page to check';
}

const REACTIONS = ['navigation', 'dom', 'focus'];

const STATE_NAMES = ['checked', 'value', 'aria-checked', 'aria-selected', 'aria-expanded'];

// The control's states the action changed, one line each: `checked: yes (was no)`, `value: "wifi" (was "")`. Page text
// is quoted; an unknown name is dropped.
function stateLines(r: ReactionReceipt): string[] {
  const changes = (Array.isArray(r.changed) ? r.changed : []).filter(c => STATE_NAMES.includes(c?.name));
  return changes.map(({ name, now, was }) =>
    name === 'checked'
      ? `checked: ${now === 'yes' ? 'yes' : 'no'} (was ${was === 'yes' ? 'yes' : 'no'})`
      : `${name}: ${JSON.stringify(String(now))} (was ${JSON.stringify(String(was))})`
  );
}

// The state, reacted and reached lines of any action that reports a ReactionReceipt, e.g. ['clicking', 'click']. A
// changed state is a visible reaction; the advice to read before acting again only when nothing changed and `advise`.
export function reactionLines(r: ReactionReceipt, [doing, noun]: [string, string], advise = true): string[] {
  const states = stateLines(r);
  const quiet = advise ? ` (it may still be loading; read the page before ${doing} again)` : '';
  const reacted = REACTIONS.includes(r.reacted)
    ? `yes (${r.reacted})`
    : states.length
      ? 'yes (state changed)'
      : `no change seen within 0.5 s${quiet}`;
  const reached = r.reached ? (r.reachedBefore ? `yes (already true before the ${noun})` : 'yes') : `no (${(r.missing ?? []).join(', ')})`;
  return [...states, `reacted: ${reacted}`, ...(r.reached === undefined ? [] : [`reached: ${reached}`])];
}

// The box a label click reached: its type (checkbox or radio only), label and name attribute, quoted page text.
function controlLine(c: ClickResult['control']): string[] {
  if (!c || !['checkbox', 'radio'].includes(c.type)) return [];
  const name = cleanLabelText(c.name, 60);
  return [
    `control: ${c.type} ${JSON.stringify(cleanLabelText(c.label, 60) ?? '')}${name ? `, name ${JSON.stringify(name)}` : ''} (clicked through its label)`
  ];
}

export function formatClickReceipt(r: ClickResult): string {
  return [
    'dispatched: yes (pointerdown, mousedown, pointerup, mouseup, click at its centre)',
    ...controlLine(r.control),
    ...reactionLines(r, ['clicking', 'click']),
    ...(r.changedDuringClick ? ['the element is different after the click; read the page again'] : []),
    `url: ${r.url}`
  ].join('\n');
}

// Never repeats the typed text: the field may hold something private the classifier did not recognise.
export function formatTypeReceipt(r: TypeResult, submit: boolean): string {
  const read = r.matches
    ? 'filled, read back matches'
    : `read back does not match; the field now holds ${r.readBack === undefined ? '[masked]' : JSON.stringify(r.readBack)}`;
  const cut = r.cut ? `; typed ${r.cut.typed} of ${r.cut.requested} characters: the field takes at most ${r.cut.maxLength}` : '';
  const value = `${read}${cut}`;
  const held = r.notSubmitted ? `Enter was not sent: ${r.notSubmitted}` : 'the page handled Enter itself or the field is not in a form';
  return [
    `dispatched: yes (focus, beforeinput, input, change${submit ? ', Enter' : ''})`,
    `value: ${value}`,
    ...(submit ? [`submitted: ${r.submitted ? 'yes (Enter)' : `no: ${held}`}`] : []),
    `reacted: ${r.reacted === 'none' ? 'no: nothing on the page changed within half a second' : `yes (${r.reacted})`}`,
    `url: ${r.url}`
  ].join('\n');
}

const NOT_KEPT_NEXT = {
  // The iPhone app has no press_key.
  noKeys:
    'next: read the page to see what the list expects; type the text into its field and pick it from the suggestions, or ask the user to choose',
  combobox:
    'next: this list belongs to a combobox, whose options often answer keys, not clicks: focus its input (click it), then press_key ArrowDown until the option is highlighted and Enter; or type the text and pick it from the suggestions',
  listbox: 'next: focus the list and use press_key ArrowDown and Enter, or read the page to see what it expects',
  native: 'next: the page changed it back; read the page to see why (another field or a rule may refuse this choice)'
};

// Option text is page text: quoted, so it cannot add receipt lines. A choice the page did not keep is never `selected:`.
export function formatSelectReceipt(r: SelectOptionResult, hasPressKey = true): string {
  const selected = r.byValue ? `matched by value; visible text ${JSON.stringify(r.selected)}` : JSON.stringify(r.selected);
  if (!r.matches) {
    const shows = r.now === undefined ? 'no chosen option' : JSON.stringify(r.now);
    const next =
      !hasPressKey && (r.combobox || r.now === undefined)
        ? NOT_KEPT_NEXT.noKeys
        : r.combobox
          ? NOT_KEPT_NEXT.combobox
          : r.now === undefined
            ? NOT_KEPT_NEXT.listbox
            : NOT_KEPT_NEXT.native;
    const chosen = `chosen: no; the page did not keep ${selected}; it now shows ${shows}`;
    return [chosen, next, ...reactionLines(r, ['choosing', 'choice'], false), `url: ${r.url}`].join('\n');
  }
  return [`selected: ${selected}`, 'kept: yes', ...reactionLines(r, ['choosing', 'choice'], false), `url: ${r.url}`].join('\n');
}

/** The step row's words for an action: how the page reacted; with no visible reaction just the verb. */
export function actionSummary(verb: string, result: PageActionResult): string {
  const receipt = result as unknown as Partial<ReactionReceipt & SelectOptionResult>;
  if (receipt.matches === false && 'selected' in result) {
    return 'Not chosen';
  }
  const state = stateLines(receipt as ReactionReceipt).length > 0;
  const shown = receipt.reacted && REACTIONS.includes(receipt.reacted) ? receipt.reacted : state ? 'state' : '';
  return shown ? `${verb} (${shown})` : verb;
}

/** The receipt when the page unloaded before it could answer: whether the action went out is not known. */
export function formatLostReceipt(why: string, url: string, { reacts, expect }: { reacts: boolean; expect?: unknown }): string {
  const lines = reacts
    ? `dispatched: unknown\nreacted: unknown (${why})${lostReceiptReached(expect, url)}`
    : `dispatched: unknown (${why})`;
  return `${lines}\nurl: ${url}`;
}

/** click's `expect` argument for the page: only non-empty strings and element_gone: true are passed on. */
export function expectOf(raw: unknown): { expect?: ClickExpect } {
  const entries = Object.entries(raw ?? {}).filter(([key, value]) =>
    key === 'element_gone' ? value === true : typeof value === 'string' && value
  );
  return entries.length > 0 ? { expect: Object.fromEntries(entries) as ClickExpect } : {};
}

export function formatScrollReceipt(r: ScrollResult, ref: unknown): string {
  const screens = (px: number): string => (px / Math.max(1, r.viewport)).toFixed(1);
  const where = r.container ? `on the container (ref ${String(ref)})` : 'on the page';
  const end = r.direction === 'down' ? 'end' : 'top';
  const scrolled =
    r.moved > 0
      ? `${r.direction} ${r.moved} px (${screens(r.moved)} screens) ${where}`
      : `0 px ${r.atEnd ? `(already at the ${end})` : where}`;
  const grew = `yes (elements ${r.elementsBefore} → ${r.elementsAfter}, height ${r.heightBefore} → ${r.heightAfter} px); scroll again for more`;
  const flat =
    "the page itself does not scroll; read_page mode 'interactive' marks containers that do with 'scrolls:'; pass that container's ref";
  return [
    `scrolled: ${scrolled}`,
    ...(r.pageScrolls === false ? [flat] : []),
    `position: ${screens(r.above)} screens above, ${screens(r.below)} below`,
    `reached the ${end}: ${r.atEnd ? 'yes' : 'no'}`,
    `new content: ${r.newContent ? grew : 'none within 1 s'}`,
    `url: ${r.url}`
  ].join('\n');
}

/** The step row's words for a scroll, e.g. 'Scrolled down'. */
export function scrollVerb(direction: unknown, amount: string): string {
  return `Scrolled ${String(amount === 'to_end' ? 'down' : amount === 'to_top' ? 'up' : direction)}`;
}

/** What an action answers for a ref when its page had no interactive read yet. */
export const NO_REFS = Object.freeze({
  content:
    "Error: UNKNOWN_REF: there is no interactive read of this tab yet. Call read_page with mode 'interactive' first and use a ref from it.",
  summary: 'No interactive read yet',
  isError: true
});

/** An action the page refused or failed: its typed code, when it has one, and the reason. */
export function pageActionError(message: string, code: unknown, noun: string): { content: string; summary: string; isError: true } {
  const typed = typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : '';
  return { content: `Error: ${typed ? `${typed}: ` : ''}${message}`, summary: typed || `${noun} failed`, isError: true };
}
