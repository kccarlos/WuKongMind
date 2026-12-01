// AI output reporting draft builder (7 reasons, 4,000-char cap, secret redaction, mailto & clipboard formatting).

import { extractHost } from '../permissions';
import type { KnownCookie } from '../tools/untrusted-content';
import type { OutputReportDraft, OutputReportTarget, ReportReason } from '../types/safety';
import { REPORT_REASONS } from '../types/safety';
import { clipAuditText, redactAuditText, redactUrlQuerySecrets } from './audit';

export { REPORT_REASONS };
export type { OutputReportDraft, OutputReportTarget, ReportReason };

export const REPORT_TEXT_LIMIT = 4_000;
export const REPORT_PROMPT_LIMIT = 500;
export const REPORT_NOTE_LIMIT = 2_000;

const REPORT_REASON_SET: ReadonlySet<string> = new Set(REPORT_REASONS);
const SAFE_EMAIL_REGEX = /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

export function isValidReportReason(value: string): value is ReportReason {
  return REPORT_REASON_SET.has(value);
}

export function getReportReasonI18nKey(reason: ReportReason): string {
  return `report.reason.${reason}`;
}

export function buildOutputReportSubject(target: OutputReportTarget): string {
  const featureLabel = target.feature === 'agent_answer' ? 'agent answer' : 'summary';
  const host = extractHost(target.pageUrl ?? '') ?? extractHost(target.siteUrl);
  return host ? `WukongMind report: AI ${featureLabel} on ${host}` : `WukongMind report: AI ${featureLabel}`;
}

export function buildMailtoUrl(recipient: string | null | undefined, subject: string, body: string): string | null {
  if (typeof recipient !== 'string') {
    return null;
  }
  const trimmed = recipient.trim();
  if (
    !trimmed
    || trimmed.length > 254
    || trimmed.endsWith('_TBD')
    || trimmed.startsWith('.')
    || trimmed.includes('..')
    || !SAFE_EMAIL_REGEX.test(trimmed)
  ) {
    return null;
  }
  return `mailto:${trimmed}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export interface BuildReportDraftOptions {
  recipient?: string | null;
  appVersion?: string;
  secrets?: readonly string[];
  cookies?: readonly KnownCookie[];
  reasonLabel?: string;
}

export function buildOutputReportDraft(
  target: OutputReportTarget,
  reason: ReportReason,
  note: string,
  options: BuildReportDraftOptions = {}
): OutputReportDraft {
  const redactOpts = { secrets: options.secrets, cookies: options.cookies };
  const safeSiteUrl = redactUrlQuerySecrets(target.siteUrl, options.secrets);
  const safePageUrl = target.pageUrl ? redactUrlQuerySecrets(target.pageUrl, options.secrets) : undefined;
  const safeQuestion = target.question
    ? clipAuditText(redactAuditText(target.question.trim(), redactOpts), REPORT_PROMPT_LIMIT)
    : undefined;
  const safeNote = clipAuditText(redactAuditText(note.trim(), redactOpts), REPORT_NOTE_LIMIT);
  const redactedText = redactAuditText(target.text.trim(), redactOpts);
  const truncated = redactedText.length > REPORT_TEXT_LIMIT;
  const cappedText = truncated ? `${redactedText.slice(0, REPORT_TEXT_LIMIT)}\n[truncated]` : redactedText;

  const subject = buildOutputReportSubject(target);
  const lines: string[] = [
    `Reason: ${options.reasonLabel ?? reason}`,
    `Feature: ${target.feature === 'agent_answer' ? 'Agent answer' : 'Summary'}`,
    `Model: ${target.model}`,
    `Site: ${safeSiteUrl}`,
    `Page title: ${redactAuditText(target.pageTitle, redactOpts)}`
  ];
  if (safePageUrl) {
    lines.push(`Page URL: ${safePageUrl}`);
  }
  if (options.appVersion) {
    lines.push(`Version: ${options.appVersion}`);
  }
  if (safeQuestion) {
    lines.push('', 'Question:', safeQuestion);
  }
  if (safeNote) {
    lines.push('', 'Note:', safeNote);
  }
  lines.push('', 'Reported output:', cappedText);

  const body = lines.join('\n');
  const mailtoUrl = buildMailtoUrl(options.recipient, subject, body);
  const recipientTrimmed = typeof options.recipient === 'string' ? options.recipient.trim() : '';
  const clipboardHeader = mailtoUrl && recipientTrimmed ? `To: ${recipientTrimmed}\nSubject: ${subject}` : `Subject: ${subject}`;
  const clipboardText = `${clipboardHeader}\n\n${body}`;

  return {
    subject,
    body,
    mailtoUrl,
    clipboardText,
    truncated
  };
}
