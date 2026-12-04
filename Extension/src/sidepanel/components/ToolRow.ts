// Expandable ToolRow component (`data-testid="tool-row"`).
// Dev Mode OFF: plain-language verb ONLY (zero raw snake_case code names, zero `\d+ ms`).
// Dev Mode ON: includes raw tool code name AND elapsed `\d+ ms` duration.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { LOCALES, t } from '@/shared/locales/i18n';
import type { AgentTaskStepRecord } from '@/shared/types/agent';

const KNOWN_TOOL_VERB_KEYS: ReadonlySet<string> = new Set([
  'read_page',
  'click',
  'type',
  'select_option',
  'press_key',
  'hover',
  'scroll',
  'run_js',
  'inject_css',
  'wait_for',
  'screenshot',
  'network_log',
  'navigate',
  'reload_page',
  'tabs',
  'http_request',
  'cookies_get',
  'file_read',
  'file_write',
  'notify',
  'script_save',
  'script_list',
  'script_read',
  'script_update',
  'script_delete',
  'search_forum',
  'search_comments',
  'list_latest',
  'read_topic',
  'summarize_topic',
  'read_aloud',
  'watch_topic',
  'page_tools_list',
  'page_tool_call',
  'site_learning_report'
]);

const KNOWN_SNAKE_TOOL_REGEX = new RegExp(
  `\\b(?:${Array.from(KNOWN_TOOL_VERB_KEYS)
    .filter(name => name.includes('_'))
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})\\b`,
  'g'
);

const TAB_ACTIONS: ReadonlySet<string> = new Set(['open', 'close', 'switch', 'read']);

export function getPlainToolVerb(toolName: string, argumentsJson = ''): string {
  if (toolName === 'tabs') {
    // Only the action matters here; the arguments may be malformed or missing.
    const action = /"action"\s*:\s*"([a-z]+)"/.exec(argumentsJson)?.[1] ?? '';
    return t(TAB_ACTIONS.has(action) ? `sidepanel.tool.verb.tabs_${action}` : 'sidepanel.tool.verb.tabs');
  }
  if (KNOWN_TOOL_VERB_KEYS.has(toolName)) {
    return t(`sidepanel.tool.verb.${toolName}`);
  }
  if (toolName.startsWith('site.') || toolName.startsWith('script.')) {
    return t('sidepanel.tool.verb.page_tool_call');
  }
  return t('sidepanel.tool.verb.generic');
}

function codeWords(code: string): string {
  const key = `sidepanel.tool.code.${code}`;
  if (Object.hasOwn(LOCALES.en, key)) {
    return t(key);
  }
  const words = code.toLowerCase().replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function sanitizeSummaryForNonDev(summary: string, toolName: string): string {
  if (!summary) {
    return '';
  }
  // Ensure Dev Mode OFF never leaks raw snake_case tool names or millisecond timings in visible summary.
  let cleaned = summary
    .replace(/\b\d+\s*ms\b/gi, '')
    .replace(KNOWN_SNAKE_TOOL_REGEX, '')
    .trim();
  if (toolName.includes('_')) {
    const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`\\b${escaped}\\b`, 'g'), '').trim();
  }
  // A bare error code reads as words; tab ids mean nothing to the user.
  cleaned = cleaned.replace(/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/, code => codeWords(code)).replace(/\btab \d+\b/gi, 'tab');
  cleaned = cleaned.replace(/\s{2,}/g, ' ').replace(/^[\s·:-]+|[\s·:-]+$/g, '');
  return cleaned;
}

export interface ToolRowOptions {
  readonly developerMode: boolean;
  readonly isActive?: boolean;
  readonly onInspectWire?: () => void;
}

export function createToolRowElement(step: AgentTaskStepRecord, options: ToolRowOptions, doc: Document = document): HTMLDetailsElement {
  const details = doc.createElement('details');
  details.className = 'wk-tool-row';
  details.setAttribute('data-testid', 'tool-row');
  if (step.isError) {
    details.dataset.error = 'true';
  }

  const summary = doc.createElement('summary');
  summary.className = 'wk-tool-row-summary';

  const statusDot = doc.createElement('span');
  statusDot.className = 'wk-tool-dot';
  statusDot.setAttribute('aria-hidden', 'true');
  if (options.isActive) {
    statusDot.dataset.state = 'working';
  } else if (step.isError) {
    statusDot.dataset.state = 'error';
  } else {
    statusDot.dataset.state = 'done';
  }
  summary.appendChild(statusDot);

  const verbEl = doc.createElement('span');
  verbEl.className = 'wk-tool-verb';
  verbEl.textContent = getPlainToolVerb(step.toolName, step.argumentsJson);
  summary.appendChild(verbEl);

  if (options.developerMode) {
    const codeName = doc.createElement('code');
    codeName.className = 'wk-seal wk-tool-code-name';
    codeName.textContent = step.toolName;
    summary.appendChild(codeName);

    const durationMs =
      typeof step.durationMs === 'number' && Number.isFinite(step.durationMs) ? Math.max(0, Math.round(step.durationMs)) : 0;
    const durEl = doc.createElement('span');
    durEl.className = 'wk-tool-duration wk-tabular';
    durEl.textContent = `${durationMs} ms`;
    summary.appendChild(durEl);
  }

  const shortResultText = options.developerMode ? step.resultSummary : sanitizeSummaryForNonDev(step.resultSummary, step.toolName);

  if (shortResultText) {
    const resultPreview = doc.createElement('span');
    resultPreview.className = 'wk-tool-preview';
    resultPreview.textContent = shortResultText;
    summary.appendChild(resultPreview);
  }

  details.appendChild(summary);

  const body = doc.createElement('div');
  body.className = 'wk-tool-row-body';

  if (options.developerMode && step.argumentsJson) {
    const argsHeading = doc.createElement('p');
    argsHeading.className = 'wk-type-caption wk-tool-detail-heading';
    argsHeading.textContent = t('sidepanel.tool.argsLabel');
    body.appendChild(argsHeading);

    const argsPre = doc.createElement('pre');
    argsPre.className = 'wk-code-block';
    const argsCode = doc.createElement('code');
    argsCode.textContent = step.argumentsJson;
    argsPre.appendChild(argsCode);
    body.appendChild(argsPre);
  }

  const resHeading = doc.createElement('p');
  resHeading.className = 'wk-type-caption wk-tool-detail-heading';
  resHeading.textContent = t('sidepanel.tool.resultLabel');
  body.appendChild(resHeading);

  const resPre = doc.createElement('pre');
  resPre.className = 'wk-code-block';
  const resCode = doc.createElement('code');
  resCode.textContent = shortResultText || t('common.done');
  resPre.appendChild(resCode);
  body.appendChild(resPre);

  if (options.developerMode && options.onInspectWire) {
    const wireBtn = doc.createElement('button');
    wireBtn.type = 'button';
    wireBtn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    wireBtn.textContent = t('sidepanel.tool.rawWire');
    wireBtn.addEventListener('click', () => {
      options.onInspectWire?.();
    });
    body.appendChild(wireBtn);
  }

  details.appendChild(body);
  return details;
}
