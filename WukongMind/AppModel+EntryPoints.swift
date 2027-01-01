import Foundation

/// New Search and New Question (System/EntryPoints.swift), from a widget, a control, the Action button or Shortcuts. Only
/// the keyboard comes up: nothing is sent and no provider is asked. Both arrive through `openFromOutside`, so they wait for
/// the app lock.
extension AppModel {
    /// During the walkthrough and under the terms the app only opens.
    var takesEntryPoints: Bool {
        acceptsSystemWork && !needsTermsAcceptance
    }

    func newSearchFromSystem() {
        guard takesEntryPoints, bringEmptyTabForward() else { return }
        drafts.wantsFocus = false
        // An empty chat left there would stand over the address bar.
        router.homeChatTabID = nil
        if router.usesDrawer { router.closeDrawer() }
        browser.focusAddressBar()
        router.addressEditRevision &+= 1
    }

    func newQuestionFromSystem() {
        guard takesEntryPoints, bringEmptyTabForward() else { return }
        browser.setEditingAddress(false)
        router.addressEditRevision &+= 1
        router.homeChatTabID = tabs.currentTabID
        panelRoute = .topic
        assistantMode = .browserAgent
        requestAssistant()
        if isProviderReady(for: .browserAgent) {
            drafts.wantsFocus = true
        } else {
            needsProviderSetup = .browserAgent
        }
    }

    /// The tab in front when nothing was opened or asked in it, else a new one, so tapping a widget again does not pile up
    /// tabs. False with 30 tabs open.
    private func bringEmptyTabForward() -> Bool {
        // A sheet or the tab overview would hide it.
        router.item = nil
        requestedSettingsPage = nil
        if router.isTabOverviewPresented { dismissTabOverview() }
        let front = tabs.currentTab
        if front.browser.currentURL == nil, front.agentSession.runs.isEmpty, !front.agentSession.isRunning { return true }
        front.browser.setEditingAddress(false)
        guard tabs.openTab(inFront: true) != nil else {
            presentToast(TabClosedToastState(message: BrowserTabs.personTabLimitMessage))
            return false
        }
        return true
    }
}
