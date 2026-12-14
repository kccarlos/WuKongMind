// ==UserScript==
// @name Dark reader & clean layout
// @match *://chronicle.example.org/*
// @run-at document-end
// @version 1
// @wukong-revision 1
// @wukong-id dark-reader-clean-layout-b091de
// @wukong-environment isolated
// @wukong-enabled true
// @wukong-source agent
// @wukong-prompt Keep this dark theme and clean layout on every visit
// @wukong-created-at 2026-11-21T02:42:00.822Z
// @wukong-updated-at 2026-11-21T02:42:00.822Z
// ==/UserScript==
// ==WukongCSS==
(() => {
  const css = "html, body, header.masthead, article {\n  background: #0f172a !important;\n  color: #e2e8f0 !important;\n}\n.sidebar, #newsletter-aside {\n  display: none !important;\n}\narticle {\n  max-width: 68ch;\n  margin-inline: auto;\n}";
  if (typeof CSSStyleSheet !== "undefined" && document.adoptedStyleSheets) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } else {
    const style = document.createElement("style");
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }
})();
// ==/WukongCSS==
document.documentElement.dataset.theme = 'dark';
