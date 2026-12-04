// Deterministic action classes for agent tool calls (design-chrome-extension.md, section B). Pure: same input, same
// class. Best effort by design; the tool registry enforces the result strictly. When unsure, the answer is 'write'.
// Layer: shared (zero DOM globals, zero chrome.* calls).

import { registrableDomainOf } from '@/shared/public-suffix';

/** B3 adds 'yourStep' (payment, password and one-time-code fields, permission prompts): handed over in both modes. */
export type ToolActionClass = 'read' | 'write';

export interface ToolActionContext {
  /** URL of the page the task works on; '' when unknown. */
  readonly pageUrl: string;
}

const READ_TOOLS = new Set([
  'read_page',
  'screenshot',
  'network_log',
  'wait_for',
  // Local styling the user can undo by reloading; nothing leaves the browser.
  'inject_css',
  'navigate',
  'reload_page',
  'tabs',
  // Asks on its own every time, in both modes.
  'cookies_get',
  // The agent's own workspace inside the extension, not the user's sites.
  'file_read',
  'file_write',
  'file_list',
  'search_forum',
  'search_comments',
  'list_latest',
  'read_topic',
  'summarize_topic',
  'read_aloud',
  'watch_topic',
  'script_list',
  'script_read',
  'page_tools_list',
  'site_learning_report'
]);

// Button and link text that names a change, in the three UI languages (en, zh-CN, zh-TW).
const WRITE_WORDS_EN = /\b(submit|send|delete|post|publish|reply|pay|buy|purchase|checkout|upload|unsubscribe|transfer)\b/i;
const WRITE_WORDS_ZH = /提交|发送|發送|送出|删除|刪除|发布|發布|發佈|回复|回覆|支付|付款|购买|購買|结账|結帳|上传|上傳|转账|轉帳|确认|確認/;

// Page APIs that submit, send data away, upload, or change what the site stores.
const WRITE_APIS = [
  /\.(submit|requestSubmit)\s*\(/,
  /type\s*=\s*["']?submit/i,
  /(?<!wukong\.)\bfetch\s*\(/,
  /\b(XMLHttpRequest|sendBeacon|WebSocket|DataTransfer)\b/,
  /document\.cookie\s*=(?!=)/,
  /\.setItem\s*\(/
];

function sameSite(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const domain = registrableDomainOf(ua.hostname);
    return Boolean(domain) && ua.protocol === ub.protocol && domain === registrableDomainOf(ub.hostname);
  } catch {
    return false;
  }
}

function classifyHttpRequest(args: Record<string, unknown>, context: ToolActionContext): ToolActionClass {
  const method = typeof args.method === 'string' ? args.method.trim().toUpperCase() || 'GET' : 'GET';
  const headers = args.headers !== null && typeof args.headers === 'object' ? Object.keys(args.headers) : [];
  const sendsCookies = args.send_cookies === true || headers.some(name => name.toLowerCase() === 'cookie');
  const url = typeof args.url === 'string' ? args.url : '';
  const isRead = (method === 'GET' || method === 'HEAD') && args.body === undefined && !sendsCookies;
  // A GET to another site can carry page data in its URL, so only same-site reads go ahead unasked.
  return isRead && sameSite(url, context.pageUrl) ? 'read' : 'write';
}

function classifyCode(code: unknown): ToolActionClass {
  if (typeof code !== 'string') {
    return 'write';
  }
  // shortcut: run_js is judged from its source text only; when the action layer (section A) reports the resolved
  // target element and its text, classify from that instead.
  const writes = WRITE_WORDS_EN.test(code) || WRITE_WORDS_ZH.test(code) || WRITE_APIS.some(pattern => pattern.test(code));
  return writes ? 'write' : 'read';
}

export function classifyToolAction(toolName: string, args: Record<string, unknown>, context: ToolActionContext): ToolActionClass {
  if (READ_TOOLS.has(toolName)) {
    return 'read';
  }
  if (toolName === 'http_request') {
    return classifyHttpRequest(args, context);
  }
  if (toolName === 'run_js') {
    return classifyCode(args.code);
  }
  // script_save, script_update, script_delete, notify, page_tool_call (page claims are unverified), unknown tools.
  return 'write';
}
