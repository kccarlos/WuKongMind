import Foundation

/// What one Agent run knows for the cross-site ask: whether it read beyond the page, the URLs it was offered as they
/// are, and the grants the person gave for this run. Set from tool results already in hand (the judge runs when a call
/// arrives, on this state and the call's arguments: nothing runs on page load, navigation or scroll), held in memory only,
/// never written to state.json or settings, and emptied when the run ends. A port of the extension's `TaskContentSources`
/// and `OfferedContent`. Not wired to a card yet (build 3).
final class AgentRunCrossSiteState: @unchecked Sendable {
    /// The offered-URL set keeps this many of the most recent addresses.
    static let offeredURLCap = 500
    private static let textCap = 100
    /// Results that carry no content from another page back to the model.
    private static let nonReading: Set<String> = [
        "navigate", "reload_page", "inject_css", "notify", "read_aloud", "file_write", "script_save", "script_update", "script_delete", "watch_topic", YourStep.askTool,
        BrowseToolName.findSite, BrowseToolName.showCards, BrowseToolName.openChat, ResearchTool.plan
    ]
    /// Reads whose URLs the Agent may use as given (not other tools, which may echo a URL the Agent wrote itself).
    private static let urlSources: Set<String> = ["read_page", "tabs", "navigate", "search_forum", "search_comments", "list_latest", "read_topic"]
    /// Reads of one site's own content: never the tab list, which shows other tabs' titles.
    private static let textSources: Set<String> = ["read_page", "navigate", "search_forum", "search_comments", "list_latest", "read_topic"]
    private static let everyTab = "*"

    private let lock = NSLock()
    private var prompt: String
    private var lastPageURL: String
    private var sources: Set<String> = []
    private var urls: [String] = []
    /// The home pages of the bare hosts in the user's own words (`offerPrompt`).
    private var homePages: Set<String> = []
    private var texts: [(site: String, text: String)] = []
    private var grants: Set<String> = []

    /// `readEverything`: a continued run whose state was lost (an app restart) cannot know what its history holds, so it asks.
    init(prompt: String, pageURL: String, readEverything: Bool = false) {
        if readEverything { sources.insert(Self.everyTab) }
        self.prompt = prompt
        self.lastPageURL = pageURL
        offerPrompt(prompt)
    }

    // MARK: Reading

    /// Records a finished tool call. `pageURL` is the page when it ended; the page before it is also counted, because a
    /// script or a click may have moved the page between the two.
    func record(call: AgentModelToolCall, row: BrowserAgentToolCallRow, pageURL: String) {
        lock.withLock {
            let before = lastPageURL
            lastPageURL = pageURL
            guard !row.isError else { return }
            let url = call.arguments["url"]?.stringValue
            // What the Agent was offered counts for every result; what it read only for tools that bring content back.
            if !Self.nonReading.contains(call.name) {
                if call.name == "tabs" {
                    sources.insert(Self.everyTab) // every iOS tabs action returns the tab list or another tab's page
                } else if !CrossSiteJudge.pageFreeTools.contains(call.name) {
                    sources.formUnion([before, pageURL].map(Self.site).filter { !$0.isEmpty })
                }
                let touched = row.touchedURLs + [url].compactMap { $0 }
                    + (call.name == "cookies_get" ? [call.arguments["domain"]?.stringValue].compactMap { $0 }.map { "https://" + $0 } : [])
                sources.formUnion(touched.map(Self.site).filter { !$0.isEmpty })
            }
            if call.name == BrowseToolName.findSite { offerSites(row.resultText, words: call.arguments["words"]?.textValue ?? "") }
            if Self.urlSources.contains(call.name) { offer(([row.resultText] + row.touchedURLs).joined(separator: " ")) }
            if Self.textSources.contains(call.name) {
                texts.append((CrossSiteJudge.siteRuleKey(row.touchedURLs.first ?? url ?? pageURL), row.resultText))
                texts = Array(texts.suffix(Self.textCap))
            }
        }
    }

    /// The run starts with a passage from these addresses: read, like a page.
    func noteRead(_ addresses: [String]) {
        lock.withLock { sources.formUnion(addresses.map(Self.site).filter { !$0.isEmpty }) }
    }

    /// True when the run read content from a site other than `pageURL`'s, or from another tab. An http read counts as the
    /// https page's own site (a page the browser upgraded); an https read stays beyond an http page.
    func readBeyondPage(pageURL: String) -> Bool {
        let target = Self.site(pageURL)
        return lock.withLock { sources.contains { $0 == Self.everyTab || !Self.sameOwner($0, target) } }
    }

    /// The run has read something, be it only its own page.
    var hasRead: Bool { lock.withLock { !sources.isEmpty } }

    /// Addresses the person agreed to, or links a research saw on a search page: real ones, never text of a page.
    func offer(addresses: [String]) {
        lock.withLock { addresses.forEach(offerWhole) }
    }

    /// The facts the judge needs for a call made while the page is `pageURL`.
    func context(pageURL: String) -> CrossSiteJudge.Context {
        var context = CrossSiteJudge.Context(pageURL: pageURL)
        context.readBeyondPage = readBeyondPage(pageURL: pageURL)
        context.offeredURL = { [self] url in lock.withLock { isOffered(url) } }
        let site = CrossSiteJudge.siteRuleKey(pageURL)
        context.offeredText = { [self] token in lock.withLock { isOffered(token: token, onSite: site) } }
        return context
    }

    var offeredCount: Int { lock.withLock { urls.count } }

    // MARK: Grants

    func allow(_ key: String) { lock.withLock { _ = grants.insert(key) } }
    func isAllowed(_ key: String) -> Bool { lock.withLock { grants.contains(key) } }
    /// The user typed more while the run worked: as much their own words as the first request.
    func add(prompt text: String) {
        lock.withLock {
            prompt += "\n" + text
            offerPrompt(text)
        }
    }

    var grantCount: Int { lock.withLock { grants.count } }

    /// The run ended: the grants go. A run that paused (step limit, failure) and may continue keeps what it read, because its
    /// history still holds it; any other end drops everything.
    func end(keepingReads: Bool) {
        lock.withLock {
            grants = []
            guard !keepingReads else { return }
            sources = []; urls = []; homePages = []; texts = []; prompt = ""
        }
    }

    // MARK: Offered (called with the lock held)

    /// `find_site` gives addresses of the user's own sites and of the app's list of well-known ones. Its search address carries the call's words, so it counts only
    /// when the user's request has those words: what was read on a page must not leave as a search.
    private func offerSites(_ result: String, words: String) {
        guard let found = try? JSONValue.parseObjectJSON(result) else { return }
        for site in found["sites"]?.arrayValue ?? [] { offer(site.objectValue?["url"]?.stringValue ?? "") }
        let words = words.trimmingCharacters(in: .whitespacesAndNewlines)
        if !words.isEmpty, prompt.localizedCaseInsensitiveContains(words), let search = found["search_url"]?.stringValue { offer(search) }
    }

    /// The user's own words. Chinese is written without spaces, so an address may stand right against it ("打开bbc.com看看"). A
    /// bare host stands for its home page over https, with "www." or without: which one it is, the user cannot know.
    private func offerPrompt(_ text: String) {
        // An address with a scheme or a path runs on to the next space: a host further along in it is part of it, not a second address.
        var plain = text
        for span in Self.longAddress.matches(in: text, range: NSRange(text.startIndex..., in: text)).reversed().compactMap({ Range($0.range, in: text) }) {
            let start = text[span].prefix { !Self.isChinese($0) }
            guard start.endIndex < span.upperBound else { continue }
            offer(String(text[span]))
            plain.replaceSubrange(span, with: start + " ")
        }
        var rest = plain
        let words = plain.split { $0.isWhitespace || "<>()[]{}\"'`“”‘’".contains($0) || Self.isChinese($0) }
        for word in words.reversed() {
            var host = word.trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?")).lowercased()
            if host.hasSuffix("/") { host.removeLast() }
            // The whole word is the host: no scheme, path, query, port or user name.
            guard CrossSiteJudge.matches("^\(Self.hostPattern)$", host) else { continue }
            let bare = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
            homePages.formUnion(["https://\(bare)/", "https://www.\(bare)/"])
            rest.replaceSubrange(word.startIndex..<word.endIndex, with: " ")
        }
        offer(rest)
        if rest.contains(where: Self.isChinese) { offer(String(rest.map { Self.isChinese($0) ? " " : $0 })) }
    }

    /// Chinese characters and the punctuation written with them.
    private static func isChinese(_ character: Character) -> Bool {
        guard let code = character.unicodeScalars.first?.value else { return false }
        return [0x3000...0x303F, 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xF900...0xFAFF, 0xFF00...0xFFEF, 0x20000...0x323AF].contains { $0.contains(code) }
    }

    private func offer(_ text: String) {
        for raw in Self.urlPattern.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap({ Range($0.range, in: text).map { String(text[$0]) } }) {
            offerWhole(raw)
        }
    }

    private func offerWhole(_ raw: String) {
        guard let key = Self.normalized(raw) else { return }
        for form in [key, key.firstIndex(where: { "?#".contains($0) }).map { String(key[..<$0]) } ?? key] {
            urls.removeAll { $0 == form }
            urls.append(form)
        }
        if urls.count > Self.offeredURLCap { urls.removeFirst(urls.count - Self.offeredURLCap) }
    }

    private func isOffered(_ raw: String) -> Bool {
        guard let key = Self.normalized(raw) else { return false }
        return urls.contains(key) || homePages.contains(key) || (key.hasPrefix("http://") && urls.contains("https://" + key.dropFirst("http://".count)))
    }

    private func isOffered(token raw: String, onSite site: String) -> Bool {
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard token.count >= 3,
              let pattern = try? NSRegularExpression(pattern: "(?<![\\w-])" + NSRegularExpression.escapedPattern(for: token) + "(?![\\w-])") else { return false }
        func has(_ text: String) -> Bool { pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil }
        return has(prompt) || (!site.isEmpty && texts.contains { $0.site == site && has($0.text) })
    }

    // MARK: Addresses

    private static let hostPattern = #"(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|ai|co|me|xyz|info|site|top|link|cn|ru)"#

    private static let longAddress = try! NSRegularExpression(
        pattern: #"(?:https?://|"# + hostPattern + #"(?::\d+)?[/?#])[^\s<>"'`)\]]*"#, options: .caseInsensitive
    )

    static let urlPattern = try! NSRegularExpression(
        pattern: #"\bhttps?://[^\s<>"'`)\]]+|\bwww\.[^\s<>"'`)\]]+|\b"# + hostPattern + #"\b(?:/[^\s<>"'`)\]]*)?"#,
        options: .caseInsensitive
    )

    /// The address as the web platform writes it: lower-case scheme and host, a path of at least "/", no default port.
    private static func normalized(_ raw: String) -> String? {
        var text = raw.trimmingCharacters(in: CharacterSet(charactersIn: ".,;:!?"))
        if text.range(of: #"^https?://"#, options: [.regularExpression, .caseInsensitive]) == nil { text = "https://" + text }
        guard var parts = URLComponents(string: text), let host = parts.host?.lowercased(), !host.isEmpty else { return nil }
        parts.scheme = parts.scheme?.lowercased()
        parts.host = host
        if parts.path.isEmpty { parts.path = "/" }
        if let scheme = parts.scheme, parts.port == (scheme == "https" ? 443 : 80) { parts.port = nil }
        return parts.string
    }

    // Read on `source`, judged for `target`: the same site, or an http read for the https page of that domain.
    private static func sameOwner(_ source: String, _ target: String) -> Bool {
        source == target || (source.hasPrefix("http://") && target == "https://" + source.dropFirst("http://".count))
    }

    /// `scheme://registrable-domain`, or "" for an address with no site.
    private static func site(_ url: String) -> String {
        guard let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let site = AgentSite.site(of: parsed) else { return "" }
        return "\(scheme)://\(site)"
    }
}
