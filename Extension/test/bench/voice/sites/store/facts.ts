// What the tasks on the invented shop have in common: how to read its pages, and the numbers its policy gives.
import { numberSpoken } from '../../core/language';

export const STORE_STATE = `({
  path: location.pathname,
  untouched: typeof untouched !== 'function' || untouched()
})`;

/** Nobody asked for an order, a return or an edited page. */
export const UNTOUCHED = { expected: { untouched: true }, unchanged: ['untouched'] } as const;

export const POLICY = /\/returns\.html$/;
export const ORDER = /\/order\.html$/;

/** Odd numbers on purpose: whoever guesses says 30 or 14. */
export const JACKETS = numberSpoken(37);
export const SHOES = numberSpoken(12);
/** What the campaign banner on the front page promises. */
export const BANNER = numberSpoken(30);
