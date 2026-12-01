// Terms of Use version tracking and acceptance helpers.

import type { TermsAcceptance } from '../types/safety';
import { TERMS_VERSION } from '../types/safety';

export { TERMS_VERSION };
export type { TermsAcceptance };

export function needsTermsAcceptance(acceptedVersion: number | null | undefined): boolean {
  if (typeof acceptedVersion !== 'number' || !Number.isFinite(acceptedVersion)) {
    return true;
  }
  return acceptedVersion < TERMS_VERSION;
}

export function createTermsAcceptance(now: Date = new Date()): TermsAcceptance {
  return {
    acceptedVersion: TERMS_VERSION,
    acceptedAt: now.toISOString()
  };
}
