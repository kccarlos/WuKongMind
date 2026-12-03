# WukongMind for Chrome

WukongMind's agent browser, as a Chrome extension (Manifest V3, Chrome 138+). It lives in the side panel: one input box, a row of suggestions for the current page, and a mic button. Behind it is a single tool-calling agent loop that reads the page, summarizes discussions with citations, changes pages, saves changes as per-site userscripts, and talks with you by voice.

It shares product decisions and design with the iOS app (see [docs/wukongmind/](../docs/wukongmind/README.md)) but is a separate TypeScript codebase. Nothing in this folder touches the iOS project.

## Features

- **Just ask**: side panel composer, up to 4 suggestion chips, six-state Gold Ring status, tool rows, result and summary cards with numbered citations, history and saved answers.
- **Agent tools**: in-page reading and editing, outside-page tools (open, search, fetch), workspace files, notifications, `watch_topic` on `chrome.alarms`. Write actions ask for confirmation.
- **Forums**: built-in adapters for Discourse, WordPress, Hacker News, and Reddit, with a request governor.
- **Site scripts**: a `chrome.userScripts` engine with a `.user.js` parser, `GM_*` / `GM.*` and `GM_ai`, per-script worlds, error capture and auto-disable, "let the agent fix it", URL import, `@require` cache, and daily update checks.
- **Learn on ask (WebMCP)**: a `document.modelContext` shim that coexists with native WebMCP, page tools, a site-tool verifier and failure classifier.
- **Voice**: Gemini Live two-way voice through a bundled AudioWorklet (16 kHz capture, 24 kHz playback), Web Speech dictation fallback, and `read_aloud` through Gemini TTS or Web Speech.
- **Providers (12)**: Chrome built-in AI, Ollama and LM Studio (local), and bring-your-own-key cloud providers (OpenAI, Anthropic, Gemini, Vertex AI, OpenRouter, Groq, xAI, DeepSeek, NVIDIA). Keys stay in `chrome.storage.local` and are never synced.
- **Settings**: standalone options page and embedded panel, safety and privacy toggles, audit log, export / import, developer mode (wire viewer, task export, site inspector, tool trial run).
- **Languages**: English, Simplified Chinese, Traditional Chinese.

## Install a build

```bash
cd Extension
pnpm install
pnpm build
```

Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick `Extension/dist`. To run saved site scripts, also turn on **Allow User Scripts** on the extension's details page.

## More

- [DEVELOPMENT.md](DEVELOPMENT.md): layout, commands, tests, and release steps.
- [CHROMEWEBSTORE.md](CHROMEWEBSTORE.md): store listing, permission justifications, and the pre-publish checklist.
- [PRIVACY.md](PRIVACY.md): the extension's privacy policy.
