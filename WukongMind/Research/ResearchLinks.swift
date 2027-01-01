import Foundation

/// The results on a search engine's page: the real addresses its links lead to.
enum ResearchLinks {
    static let perSearch = 10

    static func hits(in links: [PageLink], search: URL) -> [PageLink] {
        let engine = CrossSiteJudge.siteRuleKey(search.absoluteString)
        var seen: Set<String> = [], hits: [PageLink] = []
        for link in links {
            guard hits.count < perSearch else { break }
            var url = target(of: link.url)
            url = withoutFragment(url)
            guard let host = url.host?.lowercased(), isPage(url) else { continue }
            let site = CrossSiteJudge.siteRuleKey(url.absoluteString)
            // The engine's own pages: its other searches, its help, its ads.
            guard site != engine, !(engine == "bing.com" && ["microsoft.com", "msn.com"].contains(site)), !(engine == "google.com" && host.hasPrefix("www.google.")) else { continue }
            guard seen.insert(key(url)).inserted else { continue }
            hits.append(PageLink(text: link.text, url: url, host: host))
        }
        return hits
    }

    /// True when the engine shows something else than results (a robot check, its consent page).
    static func asksThePerson(search: URL, landed: String, status: Int?, hits: [PageLink]) -> Bool {
        guard hits.isEmpty else { return false }
        if let status, status >= 400 { return true }
        guard let landed = URL(string: landed) else { return true }
        func place(_ url: URL) -> String { (url.host ?? "") + (url.path.isEmpty ? "/" : url.path) }
        return place(landed) != place(search)
    }

    /// Something a research may open: a web page, never a script to install.
    static func isPage(_ url: URL) -> Bool {
        ForumBrowserModel.isBrowsableURL(url) && !ScriptImporter.isUserScriptURL(url)
    }

    /// One key for the forms of one address.
    static func key(_ url: URL) -> String {
        var text = withoutFragment(url).absoluteString
        if text.hasSuffix("/") { text.removeLast() }
        return text
    }

    /// The same but for `http`, `www.` and a slash at the end.
    static func isSamePlace(_ a: URL, _ b: URL) -> Bool {
        func place(_ url: URL) -> String {
            let host = url.host?.lowercased() ?? "", path = url.path(percentEncoded: true)
            return (host.hasPrefix("www.") ? String(host.dropFirst(4)) : host) + (url.port.map { ":\($0)" } ?? "")
                + (path.hasSuffix("/") ? String(path.dropLast()) : path) + "?" + (url.query(percentEncoded: true) ?? "")
        }
        return place(a) == place(b)
    }

    static func withoutFragment(_ url: URL) -> URL {
        guard url.fragment != nil, var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) else { return url }
        parts.fragment = nil
        return parts.url ?? url
    }

    /// Engines send a tap through their own address first: the real one is in it.
    private static func target(of url: URL) -> URL {
        guard let host = url.host?.lowercased(), let items = URLComponents(url: url, resolvingAgainstBaseURL: true)?.queryItems else { return url }
        func item(_ name: String) -> String? { items.first { $0.name == name }?.value }
        var raw: String?
        if host.hasPrefix("www.google."), url.path == "/url" {
            raw = item("q") ?? item("url")
        } else if host.hasSuffix("duckduckgo.com"), url.path.hasPrefix("/l") {
            raw = item("uddg")
        } else if host.hasSuffix("bing.com"), url.path == "/ck/a", let coded = item("u"), coded.hasPrefix("a1") {
            var base = coded.dropFirst(2).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
            base += String(repeating: "=", count: (4 - base.count % 4) % 4)
            raw = Data(base64Encoded: base).flatMap { String(data: $0, encoding: .utf8) }
        }
        return raw.flatMap(URL.init(string:)) ?? url
    }
}
