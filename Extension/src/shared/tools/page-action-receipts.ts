// What a page action tells the model it did. The extension's tools and the iPhone app's page script share these texts.

import type { ScrollResult } from '../types/messages';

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
