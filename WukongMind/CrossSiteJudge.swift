import Foundation

/// Whether a tool call could send page data to a site other than the page's own, and what an "Allow for this task"
/// grant for it would be keyed by. A port of the iOS-relevant branches of the extension's `callLeavesPageSite`,
/// `grantSiteOfCall` and `grantIsPlaintext` (Extension/src/shared/tools/action-class.ts); the shared table
/// docs/wukongmind/safety-fixtures.json keeps the two in step. Pure functions on the call's arguments and URLs:
/// nothing runs on page load, navigation or scroll. Not wired into any tool yet.
enum CrossSiteJudge {
    struct Context {
        /// The URL of the page the run works on; "" when unknown.
        var pageURL: String
        /// The run has read content from another site or tab: every later send asks, wherever it goes.
        var readBeyondPage = false
        /// A URL the person's prompt, a page the Agent read or its tab list gave it as is.
        var offeredURL: (String) -> Bool = { _ in false }
        /// A token (a topic id) that appeared in the same places.
        var offeredText: (String) -> Bool = { _ in false }
    }

    /// Tools that open or move the reader's page by id or name. Like navigate, they ask for text that was not offered, and after
    /// a read beyond the page. `open_link`, `open_page` and `read_post` are no longer declared; their rows stay in the shared table.
    private static let readerTools: Set<String> = ["open_link", "open_page", "browse_open", "browse_move", "browse_focus", "read_post"]
    private static let readerTextFields = ["target", "topic_id", "user"]
    private static let readTools: Set<String> = [
        "read_page", "screenshot", "network_log", "wait_for", "scroll", "inject_css", "reload_page", "cookies_get", "file_read", "file_write",
        "file_list", "search_forum", "search_comments", "list_latest", "read_topic", "summarize_topic", "read_aloud", "watch_topic",
        "script_list", "script_read", "page_tools_list", "site_learning_report"
    ]
    private static let sentFields: [String: [String]] = [
        "search_forum": ["query", "category", "after", "before"],
        "search_comments": ["query", "category", "after", "before"],
        "read_topic": ["query"]
    ]
    private static let urlReadTools: Set<String> = ["read_topic", "summarize_topic", "read_aloud", "watch_topic"]
    /// Tools that never act on the current page: the sites they touch come from their arguments only.
    static let pageFreeTools: Set<String> = [
        "file_read", "file_write", "file_list", "notify", "script_list", "script_read", "script_save", "script_update", "script_delete",
        "navigate", "tabs", "http_request", "cookies_get", YourStep.askTool,
        BrowseToolName.findSite, BrowseToolName.showCards, BrowseToolName.openChat,
        // `ResearchDesk` takes each address it opens through the gate itself, as a `navigate`.
        ResearchTool.plan, ResearchTool.read
    ]
    /// Stands for every site, for scripts that match all URLs or connect anywhere.
    private static let everySite = "*"

    // MARK: Targets

    /// The URLs and hosts a call reads or acts on (the extension's `siteTargetsOfToolCall`).
    static func targets(tool: String, args: [String: JSONValue], pageURLs: [String]) -> [String] {
        var result = pageFreeTools.contains(tool) ? [] : pageURLs
        if let url = args["url"]?.stringValue { result.append(url) }
        if tool == "cookies_get", let domain = args["domain"]?.stringValue { result.append(domain) }
        if tool == "script_save" || tool == "script_update" {
            for key in ["match_rules", "connect", "test_urls"] {
                result += (args[key]?.arrayValue ?? []).compactMap(\.stringValue).map(scriptTargetHost)
            }
        }
        return result.filter { !$0.isEmpty }
    }

    // The host of a userscript @match pattern or @connect entry; `everySite` for a wildcard.
    private static func scriptTargetHost(_ pattern: String) -> String {
        let trimmed = pattern.trimmingCharacters(in: .whitespaces)
        var host = firstMatch(#"^[^:/]*://([^/]*)"#, in: trimmed) ?? String(trimmed.split(separator: "/", omittingEmptySubsequences: false).first ?? "")
        if host.hasPrefix("*.") { host.removeFirst(2) }
        return trimmed == "<all_urls>" || host.contains("*") ? everySite : host
    }

    // MARK: Leaves the page's site

    static func leavesPageSite(tool: String, args: [String: JSONValue], targets: [String], context: Context) -> Bool {
        func onSite(_ url: String) -> Bool { url == context.pageURL || AgentSite.sameSiteAndPort(url, context.pageURL) }
        func goesThere(_ url: String) -> Bool { !onSite(url) || namedInQuery(url).contains { !onSite($0) } }
        let url = args["url"]?.stringValue ?? ""
        if tool == "navigate" || tool == "tabs" {
            // The tools refuse anything but http(s) and about:blank themselves.
            guard matches(#"^https?://[^/]"#, url.trimmingCharacters(in: .whitespacesAndNewlines), .caseInsensitive) else { return false }
            // After reading another site or tab, even a same-site path can carry what was read.
            if context.readBeyondPage { return !context.offeredURL(url) }
            return onSite(url) ? goesThere(url) : !context.offeredURL(url)
        }
        if readerTools.contains(tool) {
            let named = readerTextFields.compactMap { args[$0]?.textValue?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            return context.readBeyondPage || named.contains { !context.offeredText($0) && !context.offeredURL($0) }
        }
        if readTools.contains(tool) { return context.readBeyondPage && readSendsSomething(tool, args, context) }
        if targets.isEmpty { return false }
        if context.readBeyondPage || !targets.allSatisfy(onSite) || (!url.isEmpty && goesThere(url)) { return true }
        // A snippet that passes the plain-read check cannot write or send, even where a selector holds a word like post.
        // Both worlds are judged as the extension's page world: iOS's isolated world is not fenced by the page CSP.
        if tool == "run_js" { return args["code"]?.stringValue.map { !YourStep.isPlainRead($0) && (YourStep.codeMaySendOffPage($0) || YourStep.codeActs($0)) } ?? true }
        return false
    }

    // Free text in a read tool's fields, a URL not offered, or an id that did not appear in what the Agent was offered.
    private static func readSendsSomething(_ tool: String, _ args: [String: JSONValue], _ context: Context) -> Bool {
        let text = (sentFields[tool] ?? []).contains { !(args[$0]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) }
        let url = urlReadTools.contains(tool) && args["url"]?.stringValue.map { !context.offeredURL($0) } == true
        let id = args["topic_id"]?.textValue?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty.map { !context.offeredText($0) } ?? false
        return text || url || id
    }

    // MARK: Grants

    /// The one registrable domain a grant for this call is keyed by, or "" when none applies: no site or two sites, a
    /// call that leaves while its only visible site is the page's own, script saves and every
    /// call once the run has read beyond the page.
    static func grantSite(tool: String, args: [String: JSONValue], targets: [String], context: Context, leavesPageSite: Bool) -> String {
        if context.readBeyondPage || tool.hasPrefix("script_") || tool == "run_js" { return "" }
        let sites = Set(grantURLs(args, targets).map { $0 == everySite ? "" : siteRuleKey($0) })
        guard sites.count == 1, let site = sites.first, !site.isEmpty, !AgentSite.isSharedSuffix(site) else { return "" }
        return leavesPageSite && site == siteRuleKey(context.pageURL) ? "" : site
    }

    /// The hosts that would receive the call's data, in order and without repeats: the call's URL, every host a `run_js`
    /// snippet names, and a script's off-site targets. The page's own site is not a receiver of a script (design-cross-site-ask.md,
    /// "Who receives what"). Empty when the call names none; a wildcard script target is reported as `*`.
    static func receivers(tool: String, args: [String: JSONValue], targets: [String], pageURL: String) -> [String] {
        var hosts: [String] = []
        if let url = args["url"]?.stringValue, let host = URL(string: url.trimmingCharacters(in: .whitespacesAndNewlines))?.host { hosts.append(host) }
        let pageSite = siteRuleKey(pageURL)
        func offSite(_ host: String) -> Bool { host == everySite || siteRuleKey(host) != pageSite }
        if tool == "run_js", let code = args["code"]?.stringValue {
            // The URL parser decides the host, so userinfo (`page.example@evil.example`) and template holes (`${h}`) are not mistaken for one.
            hosts += allMatches(#"(?:https?|wss?)://[^/\s'"`?#\\]+"#, in: code, group: 0, orWhole: false).compactMap { URL(string: $0)?.host }.filter(offSite)
        }
        if tool.hasPrefix("script_") {
            hosts += targets.filter { $0 != args["url"]?.stringValue }.filter(offSite)
        }
        var seen = Set<String>()
        return hosts.map { $0.lowercased() }.filter { seen.insert($0).inserted }
    }

    /// True when the call may travel over plain http (a target is http or ws, or a query names one). A grant made over
    /// https never covers such a call; one made over http also covers https.
    static func grantIsPlaintext(args: [String: JSONValue], targets: [String]) -> Bool {
        let leadsTo = args["url"]?.stringValue.map { [$0] } ?? []
        return (targets + leadsTo).contains { matches(#"^(http|ws):"#, $0.trimmingCharacters(in: .whitespacesAndNewlines), .caseInsensitive) }
            || leadsTo.contains { matches(#"(?:^|[^a-z0-9+.-])(?:http|ws)://"#, decodedPathAndQuery($0), .caseInsensitive) }
    }

    // Every target, the URL the call names and every host named in its query or fragment.
    private static func grantURLs(_ args: [String: JSONValue], _ targets: [String]) -> [String] {
        let leadsTo = args["url"]?.stringValue.map { [$0] } ?? []
        return targets + leadsTo + leadsTo.flatMap(namedInQuery)
    }

    /// The key site rules use: the registrable domain of a URL or bare host, or "" when there is none.
    static func siteRuleKey(_ urlOrHost: String) -> String {
        let raw = String(urlOrHost.trimmingCharacters(in: .whitespacesAndNewlines).drop { $0 == "." })
        guard let host = URL(string: raw.contains("://") ? raw : "http://\(raw)").flatMap({ ConnectHostPolicy.extractHost(from: $0) }),
              let site = AgentSite.registrableDomain(of: host), matches(#"^[a-z0-9.:-]+$"#, site) else { return "" }
        return site
    }

    // MARK: Names in a query (an open redirect)

    // The URLs and hosts named in a URL's path, query and fragment, decoded up to three times, as URLs with the outer scheme.
    private static func namedInQuery(_ url: String) -> [String] {
        guard let scheme = URL(string: url)?.scheme?.lowercased() else { return [] }
        let text = decodedPathAndQuery(url)
        let hosts = allMatches(#"(?:\b[a-z][a-z0-9+.-]*:)?//([^\s/?#&"'<>\\]+)|\bwww\.[^\s/?#&"'<>\\]+"#, in: text, group: 1, orWhole: true)
        let bare = allMatches(#"=((?:[a-z0-9-]+\.)+[a-z]{2,})(?=[/&#]|$)"#, in: text, group: 1, orWhole: false)
            .filter { !matches(#"\.(html?|php|aspx?|jsp|pdf|txt|csv|json|xml|js|css|png|jpe?g|gif|svg|webp|docx?|xlsx?|mp[34])$"#, $0, .caseInsensitive) }
        return (hosts + bare).map { "\(scheme)://\($0)/" }
    }

    private static func decodedPathAndQuery(_ url: String) -> String {
        guard let parts = URLComponents(string: url), URL(string: url) != nil else { return "" }
        var text = "\(parts.percentEncodedPath) \(parts.percentEncodedQuery.map { "?" + $0 } ?? "")\(parts.percentEncodedFragment.map { "#" + $0 } ?? "")"
        for _ in 0..<3 where matches(#"%[0-9a-f]{2}"#, text, .caseInsensitive) {
            guard let decoded = text.replacingOccurrences(of: "+", with: " ").removingPercentEncoding else { break }
            text = decoded
        }
        return text
    }

    // MARK: Regex helpers

    static func matches(_ pattern: String, _ text: String, _ options: NSRegularExpression.Options = []) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return false }
        return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    private static func firstMatch(_ pattern: String, in text: String) -> String? {
        allMatches(pattern, in: text, group: 1, orWhole: false).first
    }

    private static func allMatches(_ pattern: String, in text: String, group: Int, orWhole: Bool) -> [String] {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return [] }
        return regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { match in
            let range = match.range(at: group)
            return Range(range.location == NSNotFound ? (orWhole ? match.range : range) : range, in: text).map { String(text[$0]) }
        }
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}
