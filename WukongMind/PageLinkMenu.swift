import SafariServices
import UIKit
import WebKit

// MARK: - Long press on a link: the system's preview and menu, plus three items

enum PageLinkAction: CaseIterable, Equatable {
    case openInBackground
    case bookmark
    case summarize
}

enum PageLinkMenu {
    /// Only a web page's address gets the items: not javascript:, mailto:, app schemes, or a script file (its tap opens
    /// the script review). Those keep the system's menu alone.
    static func isOffered(for url: URL?) -> Bool {
        guard let url else { return false }
        return ForumBrowserModel.isBrowsableURL(url) && !ScriptImporter.isUserScriptURL(url)
    }

    @MainActor
    static func elements(canOpenTab: Bool, perform: @escaping (PageLinkAction) -> Void) -> UIMenu {
        UIMenu(options: .displayInline, children: PageLinkAction.allCases.map { action in
            let blocked = action == .openInBackground && !canOpenTab
            return UIAction(
                title: title(action),
                subtitle: blocked ? BrowserTabs.personTabLimitMessage : nil,
                image: UIImage(systemName: symbol(action)),
                attributes: blocked ? .disabled : []
            ) { _ in perform(action) }
        })
    }

    static func title(_ action: PageLinkAction) -> String {
        switch action {
        case .openInBackground: String(localized: "Open in Background Tab", comment: "Link menu: opens the link in a new tab behind this one")
        case .bookmark: String(localized: "Bookmark Link", comment: "Link menu: saves the link's page as a bookmark")
        case .summarize: String(localized: "Summarize Link", comment: "Link menu: opens the link and summarizes it")
        }
    }

    private static func symbol(_ action: PageLinkAction) -> String {
        switch action {
        case .openInBackground: "plus.square.on.square"
        case .bookmark: "bookmark"
        case .summarize: "text.alignleft"
        }
    }
}

extension ForumBrowserModel {
    @objc(webView:contextMenuConfigurationForElement:completionHandler:)
    func webView(
        _ webView: WKWebView,
        contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
        completionHandler: @escaping (UIContextMenuConfiguration?) -> Void
    ) {
        // nil: the system's own preview and menu.
        guard PageLinkMenu.isOffered(for: elementInfo.linkURL), let url = elementInfo.linkURL,
              let canOpenTab = linkMenuCanOpenTab?() else { return completionHandler(nil) }
        // Without a preview of our own WebKit shows only the link's words. This is the one it shows by itself: same look,
        // same "Hide preview", loaded by the system outside the app.
        let preview = { SFSafariViewController(url: url) }
        completionHandler(UIContextMenuConfiguration(identifier: nil, previewProvider: preview) { suggested in
            UIMenu(children: suggested + [PageLinkMenu.elements(canOpenTab: canOpenTab) { [weak self] in self?.onLinkAction?($0, url) }])
        })
    }

    /// A tap on the preview opens the link here, as "Open" does.
    @objc(webView:contextMenuForElement:willCommitWithAnimator:)
    func webView(
        _ webView: WKWebView,
        contextMenuForElement elementInfo: WKContextMenuElementInfo,
        willCommitWithAnimator animator: any UIContextMenuInteractionCommitAnimating
    ) {
        guard PageLinkMenu.isOffered(for: elementInfo.linkURL), let url = elementInfo.linkURL else { return }
        animator.preferredCommitStyle = .dismiss
        animator.addCompletion { [weak self] in self?.load(url) }
    }
}

extension AppModel {
    /// Connects a tab's link menu. Called once, when the tab is made.
    static func installLinkMenu(on browser: ForumBrowserModel, appBox: WeakBox<AppModel>) {
        browser.linkMenuCanOpenTab = { [weak appBox] in appBox?.value?.tabs.canOpenTab }
        browser.onLinkAction = { [weak appBox, weak browser] action, url in
            guard let app = appBox?.value, let browser else { return }
            Task { await app.performLinkAction(action, url: url, in: browser) }
        }
    }

    func performLinkAction(_ action: PageLinkAction, url: URL, in browser: ForumBrowserModel) async {
        guard PageLinkMenu.isOffered(for: url) else { return }
        switch action {
        case .openInBackground:
            openInBackgroundTab(url, from: browser)
        case .bookmark:
            await addBookmark(url: url, title: await browser.linkText(of: url))
        case .summarize:
            // The share extension's and the "Summarize Link" shortcut's way; on a page that is no forum thread they only
            // open it, so the Agent is asked there.
            guard tabs.isCurrent(browser) else { return }
            let from = browser.currentURL
            perform(.summarize(url))
            linkToSummarize = (url, from, tabs.currentTabID)
        }
    }

    /// Another tab reports its page in front while a link waits for its summary: the summary is dropped, so only the tab
    /// the link opened in can ever send it. True when it was.
    func dropsLinkSummaryOfOtherTab() -> Bool {
        guard let waiting = linkToSummarize, waiting.tabID != tabs.currentTabID else { return false }
        linkToSummarize = nil
        return true
    }

    /// An ordinary page has loaded at `url` while `link` waits for its summary. True: keep waiting, that is still the page
    /// the link was on.
    func continueLinkSummary(_ link: URL, sawLink: Bool, at url: URL) -> Bool {
        guard let waiting = linkToSummarize, waiting.link == link else { return false }
        if let from = waiting.from, PageContext.samePage(from, url), !PageContext.samePage(from, link) {
            // Back there after the link was seen: it did not open (a failure, a download).
            if sawLink { linkToSummarize = nil }
            return !sawLink
        }
        linkToSummarize = nil
        if sawLink { askAgentFromAddressBar(PageSuggestion.summarize.text, in: browser) }
        return false
    }

    private func openInBackgroundTab(_ url: URL, from browser: ForumBrowserModel) {
        let source = tabs.tabs.first { $0.browser === browser }?.id
        guard let tab = tabs.openTab(url: url, after: source, inFront: false) else {
            presentToast(TabClosedToastState(message: BrowserTabs.personTabLimitMessage))
            return
        }
        presentToast(TabClosedToastState(
            message: String(localized: "Opened in a background tab.", comment: "Toast after Open in Background Tab"),
            action: .init(
                title: String(localized: "Show", comment: "Button on an opened-tab tool row that switches to that tab"),
                run: { [weak self, id = tab.id] in
                    self?.dismissTabClosedToast()
                    self?.switchToTabFromUI(id: id)
                }
            )
        ))
    }
}

extension ForumBrowserModel {
    /// The words of the page's link to `url`, for the bookmark's title; "" when it has none (a picture, or a link in a frame).
    func linkText(of url: URL) async -> String {
        guard let webView = existingWebView else { return "" }
        let script = """
        for (const link of document.links) {
          if (link.href !== url) continue;
          const text = (link.innerText || link.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
          if (text) return text.slice(0, 300);
        }
        return "";
        """
        return await webView.bounded(BrowseScript.timeout) {
            webView.callAsyncJavaScript(script, arguments: ["url": url.absoluteString], in: nil, in: BrowseScript.world, completionHandler: $0)
        } as? String ?? ""
    }
}
