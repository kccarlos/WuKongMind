import Foundation

extension AppModel {
    /// The research desk of one tab. Its limits, tab and record are `ResearchDesk`'s; here is what it needs of the app.
    static func makeResearchDesk(
        tabID: String, app appBox: WeakBox<AppModel>, session: WeakBox<BrowserAgentSession>, confirmations: AgentConfirmationGate, httpClient: AgentHTTPClient, store: ResearchStore
    ) -> ResearchDesk {
        var searchURL: ((String) -> URL?)?
        #if DEBUG
        // UI tests: a search engine on this device.
        if let base = AssistantDebug.value("-dc-research-search").flatMap(URL.init(string:)) {
            searchURL = { base.appending(queryItems: [URLQueryItem(name: "q", value: $0)]) }
        }
        #endif
        let desk = ResearchDesk(
            store: store, confirmations: confirmations,
            crossSite: { [weak session] in session?.value?.crossSite },
            engine: { [weak appBox] in appBox?.value?.settings.searchEngine ?? .google },
            searchURL: searchURL,
            pages: { [weak appBox] in
                guard let app = appBox?.value else { return NoResearchPages() }
                return ResearchTab(tabs: app.tabs, sourceTabID: tabID)
            },
            scrub: { [weak appBox, weak httpClient] text, url in
                let secrets = appBox?.value?.browserAgentRuntimeConfig.redactedSecrets ?? []
                guard let httpClient, await !httpClient.environment.shareCookieValues() else {
                    return UntrustedWebContent.scrubToolText(text, secrets: secrets, cookies: [])
                }
                let host = url.host?.lowercased() ?? ""
                let cookies = await httpClient.environment.cookies().filter { AgentCookies.domainMatches(cookieDomain: $0.domain, host: host) }
                return UntrustedWebContent.scrubToolText(text, secrets: secrets, cookies: cookies.map { KnownCookie(name: $0.name, value: $0.value) })
            }
        )
        desk.isBusyElsewhere = { [weak appBox] in
            appBox?.value?.tabs.tabs.contains { $0.id != tabID && $0.agentSession.research?.isGoing == true } == true
        }
        return desk
    }
}

/// The app is going away.
private final class NoResearchPages: ResearchPaging {
    let isGone = true
    func open() throws { throw CancellationError() }
    func visit(_ url: URL, forLinks: Bool) async throws -> ResearchVisit { throw CancellationError() }
    func close() {}
}
