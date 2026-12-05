# Privacy Policy — WukongMind Chrome Extension

> Last Updated: 2026-12-01

## 1. Overview

WukongMind Chrome Extension is open-source software maintained in the `kccarlos/WuKongMind` repository under the Apache-2.0 license.

**The developer collects no data from this extension.** There are no WukongMind backend servers, no user accounts, no analytics, no telemetry, no crash-reporting SDKs, and no advertising. All network requests go directly from your browser to the AI providers, local model servers, or websites you explicitly choose to interact with.

## 2. Permissions and Site Access

WukongMind uses Chrome's least-privilege optional permission model:

- **AI Provider & Localhost Host Permissions (Required)**:
  - Cloud AI API endpoints (`https://openrouter.ai/*`, `https://api.openai.com/*`, `https://api.anthropic.com/*`, `https://generativelanguage.googleapis.com/*`, `https://aiplatform.googleapis.com/*`, `https://*-aiplatform.googleapis.com/*`, `https://api.groq.com/*`, `https://api.x.ai/*`, `https://api.deepseek.com/*`, `https://integrate.api.nvidia.com/*`) — contacted ONLY after you configure that provider and approve its AI data consent prompt.
  - Local model servers (`http://localhost/*`, `http://127.0.0.1/*`) — connects to local servers such as Ollama or LM Studio on your own machine.
- **Optional Website Access (`https://*/*`, `http://*/*`)**:
  - Not granted at install. Requested one site at a time when you ask WukongMind to read, summarize, customize, or run scripts on a site, or optionally for all sites via an explicit Settings switch. You can review and revoke granted sites at any time in Settings.
- **Optional Cookie Access (`cookies`)**:
  - Disabled by default and never requested at install. Requested only if you manually turn on "Give cookie values to the model" in Settings and approve Chrome's prompt. Even when enabled, every cookie read requires your explicit per-request confirmation.
- **Optional Tab Groups (`tabGroups`)**:
  - Never requested at install. Requested only when you click "Group tabs" on a run that opened tabs. Once allowed, tabs the agent opens for a run go into one yellow tab group named after the request; nothing is read or sent because of it.
- **Core Extension Permissions**:
  - `sidePanel`, `contextMenus` (right-click "Ask WukongMind", "Explain", "Summarize", "Translate" and "Summarize this link"; used only when you click one), `storage`, `alarms`, `scripting`, `userScripts` (requires Chrome 138+ and your explicit "Allow User Scripts" toggle), `tabs`, `notifications`, and `declarativeNetRequestWithHostAccess` (used solely to remove the `Origin` header on extension-initiated requests to `localhost`, `127.0.0.1`, and user-allowed custom local model servers so local AI servers accept browser requests; it never inspects, blocks, or modifies web page traffic).
- **Keyboard Command (`commands` manifest key, no permission prompt)**:
  - One command that opens the side panel and focuses its input box. It has no default key; you choose one in `chrome://extensions/shortcuts` if you want it.

## 3. How Data Is Stored

WukongMind separates data across four Chrome storage tiers:

1. **Synced Preferences (`chrome.storage.sync`)**:
   - Stores **non-sensitive preferences only**: UI language, theme, Developer Mode toggle, Terms of Use acceptance version, model role selections (provider/model IDs, favorites, custom model IDs), safety toggles and numeric limits, and voice/speech preferences.
   - When Chrome Sync is enabled in your browser, Chrome transmits these non-sensitive preferences through Google's sync servers so your settings follow your Chrome profile across devices.
   - **API keys, cookies, conversation transcripts, browsing URLs, and userscript source code are NEVER stored in `chrome.storage.sync`.**
2. **Local Device Storage (`chrome.storage.local`)**:
   - Stores provider API keys, custom server URLs, per-provider AI data consent timestamps, voice consent state, and local setup flags.
   - Stored strictly on your device and never synced. Note that Chrome does not encrypt `chrome.storage.local` at rest; anyone with access to your OS user account or Chrome profile could read stored keys. You can remove keys in Settings or uninstall the extension at any time.
3. **Session Storage (`chrome.storage.session`)**:
   - Stores an ephemeral 10-minute cache of available model lists (keyed by a one-way SHA-256 hash of credentials, never the raw key), pending confirmation prompts, active live-voice session state, and, for up to a minute, the text or link you sent from the right-click menu until the side panel picks it up. Cleared automatically when Chrome closes.
4. **Local Database (`IndexedDB`, database `wukongmind_db`)**:
   - Stores conversations, saved answers, resumable task records, userscripts and version history, SHA-256-pinned `@require` script libraries, per-script `GM_*` values, SHA-256-keyed `GM_ai` response cache (cache keys are hashes; raw page text is not persisted), thread summary cache, learned site states, followed discussions, local audit log (with API keys redacted), and workspace text files. Stored solely on your device.

## 4. Network Endpoints and Third-Party Services

Data leaves your device ONLY to the services you explicitly enable or interact with:

- **Bring-Your-Own-Key (BYOK) AI Providers**: Contacted only after you configure an API key and approve the per-provider consent prompt. Your prompts, relevant page context, and (when using vision-capable models) requested screenshots are sent directly to your chosen provider under their privacy policy:
  - OpenRouter: https://openrouter.ai/privacy
  - OpenAI: https://openai.com/privacy/
  - Anthropic: https://www.anthropic.com/privacy
  - Google Gemini & Vertex AI: https://policies.google.com/privacy
  - Groq: https://groq.com/privacy-policy/
  - xAI: https://x.ai/legal/privacy-policy
  - DeepSeek: https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html
  - NVIDIA NIM: https://www.nvidia.com/en-us/about-nvidia/privacy-policy/
- **Local AI Servers**: Ollama (`localhost:11434`), LM Studio (`localhost:1234`), or a custom LAN server you explicitly enter and allow. Content stays on your computer or local network.
- **Chrome Built-in AI**: Uses Chrome's on-device `Summarizer` and `LanguageModel` APIs where supported; runs locally without sending content to external servers.
- **Live Voice and Read Aloud**: While a live voice session is active, microphone audio and page context are sent directly to your configured Google Gemini endpoint. `read_aloud` uses either your configured Google Gemini TTS endpoint or Chrome's built-in speech synthesis.
- **Websites You Allow**: Discourse, WordPress REST APIs, Reddit (using your browser session when you allow the site), Hacker News (including Algolia's public HN Search API at `https://hn.algolia.com/api/v1/`), and any website where you ask WukongMind to read, customize, or run scripts.
- **URL Script Imports and Update Checks**: HTTPS-only requests sent without cookies, strictly for script URLs you explicitly choose to import or update.

## 5. What WukongMind Does NOT Collect

- No personally identifiable information (name, email, phone, address).
- No browsing history tracking or background monitoring of unvisited or unapproved sites.
- No analytics, usage metrics, telemetry, or crash reports.
- No accounts, login credentials, or developer-hosted databases.

## 6. Data Retention, Backup, and Your Controls

- **Export & Import**: Export or import your settings, scripts, and data as JSON or `.user.js` files. Exports never silently include API keys.
- **Per-Site Controls**: View and revoke granted host permissions, disable individual userscripts, or activate the global userscript kill-switch at any time in Settings.
- **History cleanup**: Conversations are kept forever unless you choose a limit (7, 30 or 90 days) in Settings → Sync & Backup. The choice applies to that device only; it is not synced or included in backups. With a limit, conversations not updated for that long are deleted automatically; conversations you Keep are never deleted automatically.
- **Audit Log & Deletion**: Inspect or clear the local audit log, delete saved conversations/answers, remove API keys in Settings, or uninstall the extension to remove all local storage and IndexedDB data.

## 7. Changes and Contact

Material changes to this policy will be reflected in the "Last Updated" date above and published in the repository.

- Support: https://kccarlos.github.io/WuKongMind/support/
- Issues & privacy questions: https://github.com/kccarlos/WuKongMind/issues
