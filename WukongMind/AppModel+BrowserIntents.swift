import Foundation

/// Ask the Agent, Search the Web and Open Link (System/BrowserIntents.swift). Each opens its own tab: the page, the chat
/// and a run the person has open stay.
extension AppModel {
    func openLinkFromSystem(_ url: URL) {
        // During the walkthrough: its last step opens the link.
        guard acceptsSystemWork else { return handle(IncomingLinkRequest(url: url)) }
        openInOwnTab(url)
    }

    func searchFromSystem(_ words: String) {
        guard let url = webSearchURL(query: words) else { return }
        openLinkFromSystem(url)
    }

    /// The question goes to the Agent once the page is there, or at once in an empty tab. Not ready (no model, the walkthrough, three runs going, a page
    /// that does not load): it waits in the box of its tab.
    func askAgentFromSystem(_ question: String, about link: URL?) {
        guard acceptsSystemWork else {
            drafts.goal = question
            if let link { handle(IncomingLinkRequest(url: link)) }
            return
        }
        guard let tab = openInOwnTab(link) else {
            drafts.goal = question
            return
        }
        assistantMode = .browserAgent
        requestAssistant()
        guard isProviderReady(for: .browserAgent) else {
            drafts.goal = question
            needsProviderSetup = .browserAgent
            return
        }
        let load = tab.browser.loadCount
        Task { @MainActor [weak tab] in
            if link != nil { await tab?.browser.waitUntilSettled() }
            guard let tab else { return }
            let session = tab.agentSession
            // Only about the page that was asked for, or without one. Otherwise the question stays with its tab, wherever the
            // person is now.
            let isThere = link == nil ? tab.browser.loadCount == load : tab.browser.finishedLoad == load
            if isThere, !session.isRunning, session.checkRunStartGate() {
                session.send(question, origin: .shortcut)
            } else {
                session.keepInBox(question)
            }
        }
    }

    /// A new tab in front, or the one in front when it is empty or 30 are open. Without an address the tab stays empty and gets
    /// a chat. Nil with 30 open and no use for the one in front: a run is going in it, or its page would be in the way.
    @discardableResult
    private func openInOwnTab(_ url: URL?) -> BrowserTab? {
        // A sheet or the tab overview would hide the page.
        router.item = nil
        requestedSettingsPage = nil
        if router.isTabOverviewPresented { dismissTabOverview() }
        let front = tabs.currentTab
        let hasPage = front.browser.currentURL != nil
        if hasPage || homeHasChat || front.agentSession.isRunning, tabs.canOpenTab {
            tabs.openTab(url: url, inFront: true)
        } else if front.agentSession.isRunning || (hasPage && url == nil) {
            presentToast(TabClosedToastState(message: BrowserTabs.personTabLimitMessage))
            return nil
        } else if let url {
            front.browser.load(url)
        }
        if url == nil { router.homeChatTabID = tabs.currentTabID }
        panelRoute = .topic
        return tabs.currentTab
    }
}
