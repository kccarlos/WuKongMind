// 7-metric PageStateSnapshot before/after comparison and trusted PageFeedback formatting.
// Pure shared module: zero DOM globals, zero chrome.* calls.

import type { PageFeedbackReport, PageStateSnapshot, ToolNote } from '../types/agent';
import { TOOL_NOTES } from './untrusted-content';

export const PAGE_FEEDBACK_RULES = Object.freeze({
  dropRatio: 0.5,
  minimumText: 50,
  minimumHeight: 100,
  minimumLinks: 2,
  minimumFormControls: 2,
  settlePollMs: 250,
  settleStableMs: 1_000,
  settleCapMs: 4_000
} as const);

export const PAGE_FEEDBACK_WARNING_PREFIX = 'Page may be broken · ';

/** Locale-independent integer formatting with US thousands commas (e.g. 12400 -> "12,400"). */
export function formatGroupedInteger(value: number): string {
  const rounded = Number.isFinite(value) ? Math.trunc(value) : 0;
  const negative = rounded < 0;
  const digits = String(Math.abs(rounded));
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return negative ? `-${grouped}` : grouped;
}

function droppedByMoreThanHalf(before: number, after: number, minimum: number): boolean {
  return before >= minimum && after < before * PAGE_FEEDBACK_RULES.dropRatio;
}

/** Emits human-readable diff segments for all 7 PageStateSnapshot metrics in canonical order. */
export function formatPageChanges(before: PageStateSnapshot, after: PageStateSnapshot): string[] {
  const changes: string[] = [];

  if (after.textLength !== before.textLength) {
    changes.push(`text ${formatGroupedInteger(before.textLength)} → ${formatGroupedInteger(after.textLength)}`);
  }
  if (after.documentHeight !== before.documentHeight) {
    changes.push(`height ${formatGroupedInteger(before.documentHeight)} → ${formatGroupedInteger(after.documentHeight)}`);
  }
  if (after.isScrollable !== before.isScrollable) {
    changes.push(`scrollable ${before.isScrollable ? 'yes' : 'no'} → ${after.isScrollable ? 'yes' : 'no'}`);
  }
  if (after.linkCount !== before.linkCount) {
    changes.push(`links ${formatGroupedInteger(before.linkCount)} → ${formatGroupedInteger(after.linkCount)}`);
  }
  if (after.formControlCount !== before.formControlCount) {
    changes.push(`form controls ${formatGroupedInteger(before.formControlCount)} → ${formatGroupedInteger(after.formControlCount)}`);
  }
  if (after.visibleImageCount !== before.visibleImageCount) {
    changes.push(`images ${formatGroupedInteger(before.visibleImageCount)} → ${formatGroupedInteger(after.visibleImageCount)}`);
  }
  if (after.pageErrorCount !== before.pageErrorCount) {
    changes.push(`page errors ${formatGroupedInteger(before.pageErrorCount)} → ${formatGroupedInteger(after.pageErrorCount)}`);
  }

  return changes;
}

/** Compares before/after PageStateSnapshots using exact WukongMind PageFeedback rules. */
export function comparePageSnapshots(before: PageStateSnapshot, after: PageStateSnapshot | null): PageFeedbackReport {
  if (after === null) {
    const changesLine = "Page changes: not compared, the page couldn't be read after the change.";
    return {
      before,
      after: null,
      reasons: [],
      urlChanged: false,
      isWarning: false,
      warningLine: null,
      changesLine,
      changesNote: changesLine
    };
  }

  const urlChanged = after.url !== before.url;
  if (urlChanged) {
    return {
      before,
      after,
      reasons: [],
      urlChanged: true,
      isWarning: false,
      warningLine: null,
      changesLine: `Page changes: not compared, the page address changed to ${after.url}.`,
      // Never embed untrusted page URLs inside the trusted ToolNote header!
      changesNote: 'Page changes: not compared, the page address changed (the new address is at the end of the result).'
    };
  }

  const reasons: string[] = [];

  if (droppedByMoreThanHalf(before.textLength, after.textLength, PAGE_FEEDBACK_RULES.minimumText)) {
    reasons.push(
      `visible text dropped from ${formatGroupedInteger(before.textLength)} to ${formatGroupedInteger(after.textLength)} characters`
    );
  }
  if (droppedByMoreThanHalf(before.documentHeight, after.documentHeight, PAGE_FEEDBACK_RULES.minimumHeight)) {
    reasons.push(
      `page height dropped from ${formatGroupedInteger(before.documentHeight)} to ${formatGroupedInteger(after.documentHeight)}`
    );
  }
  if (before.isScrollable && !after.isScrollable) {
    reasons.push('the page can no longer scroll');
  }
  if (droppedByMoreThanHalf(before.linkCount, after.linkCount, PAGE_FEEDBACK_RULES.minimumLinks)) {
    reasons.push(`links dropped from ${formatGroupedInteger(before.linkCount)} to ${formatGroupedInteger(after.linkCount)}`);
  }
  if (droppedByMoreThanHalf(before.formControlCount, after.formControlCount, PAGE_FEEDBACK_RULES.minimumFormControls)) {
    reasons.push(
      `form controls dropped from ${formatGroupedInteger(before.formControlCount)} to ${formatGroupedInteger(after.formControlCount)}`
    );
  }
  if (after.pageErrorCount > before.pageErrorCount) {
    const diff = after.pageErrorCount - before.pageErrorCount;
    reasons.push(diff === 1 ? 'a new page error appeared' : `${formatGroupedInteger(diff)} new page errors appeared`);
  }

  const isWarning = reasons.length > 0;
  const warningLine = isWarning ? `The page may be broken: ${reasons.join('; ')}.` : null;
  const changes = formatPageChanges(before, after);
  const changesLine = changes.length === 0 ? 'Page changes: none' : `Page changes: ${changes.join('; ')}`;

  return {
    before,
    after,
    reasons,
    urlChanged: false,
    isWarning,
    warningLine,
    changesLine,
    changesNote: changesLine
  };
}

/** Appends untrusted `New page address:` to raw tool output (inside `<untrusted_web_content>`) when URL changed. */
export function decorateOutputWithPageFeedback(output: string, report: PageFeedbackReport): string {
  if (!report.urlChanged || report.after === null) {
    return output;
  }
  const suffix = `New page address: ${report.after.url}`;
  return output.length === 0 ? suffix : `${output}\n\n${suffix}`;
}

/** Builds WeakSet-sealed trusted ToolNotes for a PageFeedbackReport (never including untrusted URLs). */
export function buildPageFeedbackNotes(report: PageFeedbackReport): ToolNote[] {
  const changesNote =
    report.changesNote
    ?? (report.after === null
      ? "Page changes: not compared, the page couldn't be read after the change."
      : report.urlChanged
        ? 'Page changes: not compared, the page address changed (the new address is at the end of the result).'
        : 'Page changes: none');
  const warningLine =
    report.warningLine !== undefined
      ? report.warningLine
      : report.isWarning && report.reasons.length > 0
        ? `The page may be broken: ${report.reasons.join('; ')}.`
        : null;
  return TOOL_NOTES.pageFeedback({ warningLine, changesNote });
}

/** Prefixes tool row summary with `"Page may be broken · "` when a PageFeedback warning triggered. */
export function prefixSummaryWithPageFeedback(summary: string, report: PageFeedbackReport): string {
  if (!report.isWarning) {
    return summary;
  }
  if (summary.startsWith(PAGE_FEEDBACK_WARNING_PREFIX)) {
    return summary;
  }
  return `${PAGE_FEEDBACK_WARNING_PREFIX}${summary}`;
}
