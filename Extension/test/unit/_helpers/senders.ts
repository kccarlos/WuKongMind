// Realistic runtime.onMessage senders for router tests: the background router only serves this extension's own
// pages, and content scripts (sender in a web page) only for CONTENT_SCRIPT_ROUTES.

export const TEST_EXTENSION_ID = 'wktestextensionidwktestextension';

export const EXTENSION_PAGE_SENDER: chrome.runtime.MessageSender = Object.freeze({
  id: TEST_EXTENSION_ID,
  url: `chrome-extension://${TEST_EXTENSION_ID}/src/sidepanel/sidepanel.html`,
  origin: `chrome-extension://${TEST_EXTENSION_ID}`
});

export function contentScriptSender(tabId: number, url = 'https://example.com/', frameId = 0): chrome.runtime.MessageSender {
  return { id: TEST_EXTENSION_ID, tab: { id: tabId } as chrome.tabs.Tab, url, origin: new URL(url).origin, frameId };
}
