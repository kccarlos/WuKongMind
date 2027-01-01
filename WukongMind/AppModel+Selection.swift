import UIKit

// MARK: - Ask and Explain on selected page text

extension AppModel {
    /// Connects a tab's text menu and its quote. Called once, when the tab is made.
    static func installSelectionActions(on browser: ForumBrowserModel, appBox: WeakBox<AppModel>) {
        browser.quotes.watch(browser.$currentURL.dropFirst()) { [weak appBox] quoted, now in
            PageContext.samePage(quoted, now) || appBox?.value?.isSameTopic(quoted, now) == true
        }
        browser.onSelectionAction = { [weak appBox, weak browser] action in
            guard let app = appBox?.value, let browser else { return }
            Task { await app.performSelectionAction(action, in: browser) }
        }
    }

    func performSelectionAction(_ action: PageSelectionAction, in browser: ForumBrowserModel) async {
        guard let webView = browser.shownWebView, let url = webView.url, ForumBrowserModel.isBrowsableURL(url) else { return }
        let title = BrowseText.pageTitle(webView.title)
        guard let passage = await PageSelection.read(in: webView, lastFrame: webView === browser.existingWebView ? browser.quotes.selectionFrame : nil) else {
            presentToast(TabClosedToastState(message: String(
                localized: "Couldn't read the selected text.",
                comment: "Toast after Ask or Explain on selected page text that the page does not give"
            )))
            return
        }
        let quote = PageQuote(
            passage: passage, url: url, title: title,
            secrets: browserAgentRuntimeConfig.redactedSecrets,
            cookies: await knownCookies(of: [url, passage.frameURL].compactMap { $0 }, in: browser)
        )
        // The person went on while the page answered.
        guard tabs.isCurrent(browser), !browser.showsForumsHome, webView.url == url else { return }
        use(quote, for: action, in: browser)
    }

    func use(_ quote: PageQuote, for action: PageSelectionAction, in browser: ForumBrowserModel) {
        browser.setEditingAddress(false)
        panelRoute = .topic
        showAIView()
        guard action == .explain else {
            browser.quotes.set(quote, focus: true)
            return
        }
        let prompt = String(localized: "Explain this passage.", comment: "The question sent when Explain is tapped on selected page text")
        let isReady = isProviderReady(for: .browserAgent)
        guard isReady, !browserAgent.isRunning, browserAgent.checkRunStartGate() else {
            // Not possible now: the question waits in the box, with its passage.
            browser.quotes.set(quote, focus: false)
            drafts.goal = prompt
            if !isReady { router.pendingProviderSetup = true }
            return
        }
        browserAgent.send(prompt, context: nil, quote: quote)
    }

    /// The cookie values to take out of the passage: the same ones as for a page the Agent reads.
    private func knownCookies(of urls: [URL], in browser: ForumBrowserModel) async -> [KnownCookie] {
        guard !settings.agentShareCookieValues, !usesDirectForumRequests else { return [] }
        let hosts = urls.compactMap(\.host)
        return await browser.configuredWebsiteDataStore.httpCookieStore.allCookies()
            .filter { cookie in hosts.contains { AgentCookies.domainMatches(cookieDomain: cookie.domain, host: $0) } }
            .map { KnownCookie(name: $0.name, value: $0.value) }
    }
}
