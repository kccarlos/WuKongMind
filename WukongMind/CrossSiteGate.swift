import Foundation

/// The cross-site ask (docs/wukongmind/design-cross-site-ask.md): the one place `ToolRegistry.dispatch` asks before a call
/// that could send page data to a site other than the page's own. It runs only when a tool call arrives, on the call's
/// arguments, the tab's live URL and the run's in-memory state: URL parsing and string tests, nothing on page load,
/// navigation or scroll. Cards are one per call: a Your step call is handed over before this gate with its own card, the cookie card is the
/// request's own, and a cross-site card, answered or granted, replaces the ordinary write card.
struct CrossSiteGate: Sendable {
    /// What the call may still need after the gate.
    struct Pass: Sendable {
        /// A cross-site card was answered with Allow, or a grant covers the call: no write card on top.
        var settled = false
        /// Redirects must stay on the call's site: true for an unasked or granted request, false after Allow once.
        var confine = true
    }

    /// The pass of the call being dispatched, for the tools whose own cards or redirects follow the gate. Nil without a gate.
    @TaskLocal static var pass: Pass?

    /// The error for a redirect that left the site (the extension's wording).
    static let redirectError = "The request was redirected to another site without asking the user. Call http_request with that URL directly so the user can be asked"

    struct Refusal: LocalizedError {
        var message: String
        var errorDescription: String? { message }
    }

    var state: @MainActor @Sendable () -> AgentRunCrossSiteState?
    var pageURL: @Sendable () async -> String
    var confirmations: AgentConfirmationGate?
    /// "Save scripts without asking": with it off the script approval card is the one card of a save.
    var scriptsSaveWithoutAsking: Bool

    /// Nil when the person declined (or nothing can ask): the call must not run.
    func check(tool: String, args: [String: JSONValue]) async throws -> Pass? {
        let page = await pageURL()
        let run = await MainActor.run { state() } ?? AgentRunCrossSiteState(prompt: "", pageURL: page, readEverything: true)
        let context = run.context(pageURL: page)
        let targets = CrossSiteJudge.targets(tool: tool, args: args, pageURLs: page.isEmpty ? [] : [page])
        guard CrossSiteJudge.leavesPageSite(tool: tool, args: args, targets: targets, context: context) else { return Pass() }
        // A Your step is handed over before this gate (ToolRegistry.dispatch), with its own card.
        // The login card is the request's own and has no grant; a script save shows its approval card unless that is off.
        if tool == "http_request", (try? ToolRegistry.parseHTTPRequest(args)).flatMap({
            ToolRegistry.confirmationFor(request: $0, pageURL: URL(string: page), confirmBeforeWrites: false)
        })?.reason == .crossSiteCookies { return Pass(confine: false) }
        // A new script's approval card is the one card of the save; an update asks here, as it may change only its test URLs.
        if tool == "script_save", !scriptsSaveWithoutAsking { return Pass(confine: false) }

        let site = CrossSiteJudge.grantSite(tool: tool, args: args, targets: targets, context: context, leavesPageSite: true)
        let plaintext = CrossSiteJudge.grantIsPlaintext(args: args, targets: targets)
        func key(_ plaintext: Bool) -> String { [tool == "http_request" ? "requests" : "tool:\(tool)", site, plaintext ? "http" : "https"].joined(separator: "|") }
        if !site.isEmpty, run.isAllowed(key(true)) || (!plaintext && run.isAllowed(key(false))) { return Pass(settled: true) }

        let url = args["url"]?.stringValue
        let hosts = CrossSiteJudge.receivers(tool: tool, args: args, targets: targets, pageURL: page)
        // Never the page's own host: a call that names no host goes somewhere unseen.
        let receiver = hosts.count > 1 || hosts.first == "*" ? String(localized: "several sites", comment: "Cross-site card: the receiver when the call names two or more hosts")
            : hosts.first ?? String(localized: "another site", comment: "Cross-site card: the receiver when the host is not known")
        let preview = url.map { UntrustedWebContent.redactURLQuerySecrets($0) } ?? args["code"]?.stringValue.map { String($0.prefix(200)) }
        let detail = [(args["method"]?.stringValue ?? (tool == "http_request" ? "GET" : "")).uppercased(), preview].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
            + (preview == nil ? " \(tool) \(args["name"]?.stringValue ?? "")" : "")
        guard let confirmations else { return nil }
        let answer = try await confirmations.askCrossSite(tool: tool, receiver: receiver, detail: detail, offersGrant: !site.isEmpty)
        if answer == .deny { return nil }
        // The page can change while the card is open: the answer was for the site it showed.
        guard CrossSiteJudge.siteRuleKey(await pageURL()) == CrossSiteJudge.siteRuleKey(page) else { throw Refusal(message: "The page changed while waiting for confirmation; nothing was sent.") }
        if answer == .task { run.allow(key(plaintext)) }
        return Pass(settled: true, confine: answer == .task)
    }
}
