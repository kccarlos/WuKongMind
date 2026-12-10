import Foundation
import WebKit

// MARK: - Links, app links and the web user agent
//
// - `LinkPolicy.decide`        what to do with one navigation (pure, unit-tested)
// - `LinkSettings`             "Open links in apps" plus the per-site overrides
// - `LinkPolicy.userAgent`     the iOS Safari user agent every page sees
// - `AppOpenPrompt`            the small "This page wants to open <app>" banner
//
// A tapped https link would otherwise reach iOS Universal Links and jump to
// the site's app (x.com opens the X app). The browser cancels such a tap and
// loads the same URL itself, which never triggers an app link. Public API only.

struct LinkSettings: Equatable {
    /// The global "Open links in apps" switch (off by default).
    var openInApps = false
    /// Per-site overrides: normalized host → open in the app (true) or stay (false).
    var siteOverrides: [String: Bool] = [:]
    /// Per-site layout and text size, applied to each navigation (`SiteViewPolicy`).
    var siteViewOverrides: [String: SiteView] = [:]

    /// The override for a host (or its parent domain), else the global switch.
    func allowsApps(forHost host: String?) -> Bool {
        guard let host = host.flatMap(ContentBlockingRules.normalizedHost) else { return openInApps }
        return SiteHost.value(for: host, in: siteOverrides) ?? openInApps
    }
}

enum SiteHost {
    /// The parent domain ("a.b.com" → "b.com"); nil once two labels remain.
    static func parent(of host: String) -> String? {
        guard let dot = host.firstIndex(of: "."), host[host.index(after: dot)...].contains(".") else { return nil }
        return String(host[host.index(after: dot)...])
    }

    /// The value for a normalized host: its own entry, else the nearest parent domain's.
    static func value<T>(for host: String, in overrides: [String: T]) -> T? {
        var candidate: String? = host
        while let current = candidate {
            if let value = overrides[current] { return value }
            candidate = parent(of: current)
        }
        return nil
    }
}

/// How one site is shown: the other layout than the device's default, and a text size.
struct SiteView: Codable, Equatable {
    var flipsContentMode = false
    var textPercent = 100
}

/// Pure resolver from the per-site overrides to the three WebKit values (no web view needed).
struct SiteViewPolicy: Equatable {
    static let presets = [50, 75, 85, 100, 115, 125, 150, 175, 200, 300]

    struct Resolved: Equatable {
        var contentMode: WKWebpagePreferences.ContentMode
        var userAgent: String
        var pageZoom: CGFloat
    }

    var overrides: [String: SiteView]
    var isPad: Bool

    static func nearestPreset(_ percent: Int) -> Int {
        presets.min { abs($0 - percent) < abs($1 - percent) } ?? 100
    }

    /// The entry for a host (or its parent domain); the defaults when there is none.
    func entry(forHost host: String?) -> SiteView {
        host.flatMap(ContentBlockingRules.normalizedHost).flatMap { SiteHost.value(for: $0, in: overrides) } ?? SiteView()
    }

    /// With no entry: today's behaviour (recommended mode, the device's user agent, zoom 1).
    func view(forHost host: String?) -> Resolved {
        guard let host = host.flatMap(ContentBlockingRules.normalizedHost),
              let site = SiteHost.value(for: host, in: overrides)
        else { return Resolved(contentMode: .recommended, userAgent: LinkPolicy.userAgent(isPad: isPad), pageZoom: 1) }
        let desktop = isPad != site.flipsContentMode
        return Resolved(
            contentMode: desktop ? .desktop : .mobile,
            userAgent: LinkPolicy.userAgent(isPad: desktop),
            pageZoom: CGFloat(site.textPercent) / 100
        )
    }
}

struct AppOpenPrompt: Equatable, Identifiable {
    let id = UUID()
    /// The app's name as the page named it (the scheme, capitalized).
    let appName: String
    /// What Open hands to the system; nil for a plain notice with no Open.
    let url: URL?
    /// A notice's own text (e.g. no app can open this page).
    var message: String?
}

enum LinkPolicy {
    enum Decision: Equatable {
        case allow
        /// Cancel, then load the same URL in this web view (skips Universal Links).
        case reloadInPlace
        /// Cancel and show the prompt; the person decides.
        case promptOpenApp(URL)
        /// Cancel and hand to the system at once (a tapped mailto:, or an
        /// app link while "Open links in apps" is on for the site).
        case openExternally(URL)
        /// A browser-handoff scheme (x-safari-https://…): load its web URL here.
        case loadWebURL(URL)
        case cancel
    }

    struct Navigation {
        var url: URL
        var targetIsMainFrame: Bool
        var isLinkActivated: Bool
        var httpMethod: String?
        /// The page the navigation starts from: the one host both the
        /// setting and the menu's "on this site" switch speak of.
        var pageHost: String?
    }

    /// Schemes the system always handles from a tap, as before.
    static let systemSchemes: Set<String> = ["mailto", "tel", "sms", "facetime", "facetime-audio"]
    static let inPageSchemes: Set<String> = ["about", "blob", "data"]

    static func decide(_ nav: Navigation, settings: LinkSettings) -> Decision {
        let scheme = nav.url.scheme?.lowercased() ?? ""
        if inPageSchemes.contains(scheme) { return .allow }
        if scheme == "http" || scheme == "https" {
            let isGet = (nav.httpMethod ?? "GET").uppercased() == "GET"
            guard nav.targetIsMainFrame, nav.isLinkActivated, isGet else { return .allow }
            return settings.allowsApps(forHost: nav.pageHost ?? nav.url.host) ? .allow : .reloadInPlace
        }
        if scheme.isEmpty || scheme == "javascript" { return .cancel }
        if let web = webURL(fromHandoff: nav.url) {
            // Only the main frame may redirect the tab: an ad iframe may not.
            return nav.targetIsMainFrame ? .loadWebURL(web) : .cancel
        }
        if systemSchemes.contains(scheme) {
            return nav.isLinkActivated ? .openExternally(nav.url) : .cancel
        }
        // An app scheme (twitter://): never opened silently. A tap on a site
        // that is allowed to use apps opens at once; everything else asks.
        // A frame that isn't the page, with no tap, can't raise the banner.
        if !nav.targetIsMainFrame, !nav.isLinkActivated { return .cancel }
        if nav.isLinkActivated, settings.allowsApps(forHost: nav.pageHost ?? nav.url.host) {
            return .openExternally(nav.url)
        }
        return .promptOpenApp(nav.url)
    }

    /// "x-safari-https://x.com/a" (a site asking Safari to take over) → https://x.com/a.
    static func webURL(fromHandoff url: URL) -> URL? {
        guard let scheme = url.scheme?.lowercased() else { return nil }
        for web in ["https", "http"] where scheme == "x-safari-\(web)" {
            var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
            parts?.scheme = web
            return parts?.url
        }
        return nil
    }

    static func appName(forScheme scheme: String?) -> String {
        guard let scheme, !scheme.isEmpty else { return "an app" }
        return scheme.prefix(1).uppercased() + scheme.dropFirst()
    }

    /// Safari's own user agent for this OS, so sites don't mistake the web
    /// view for an in-app browser (WKWebView's default has no Version/Safari).
    static func userAgent(
        osVersion: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion,
        isPad: Bool
    ) -> String {
        let underscored = "\(osVersion.majorVersion)_\(osVersion.minorVersion)"
        let dotted = "\(osVersion.majorVersion).\(osVersion.minorVersion)"
        // iPad Safari asks for the desktop site, so it says Macintosh.
        let platform = isPad
            ? "Macintosh; Intel Mac OS X 10_15_7"
            : "iPhone; CPU iPhone OS \(underscored) like Mac OS X"
        let tail = isPad ? "Safari/605.1.15" : "Mobile/15E148 Safari/604.1"
        return "Mozilla/5.0 (\(platform)) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/\(dotted) \(tail)"
    }
}

// MARK: - Settings › Sites with their own setting

extension AppSettings {
    struct SiteSettingRow: Equatable {
        var host: String
        var summary: String
    }

    /// One row per host that has an app-link or a page-view override, sorted by host;
    /// the summary joins the parts the site has ("Opens apps", "Desktop site", "Text 125%").
    func siteSettingRows(isPad: Bool) -> [SiteSettingRow] {
        Set(appLinkSiteOverrides.keys).union(siteViewOverrides.keys).sorted().compactMap { host in
            var parts: [String] = []
            if let opens = appLinkSiteOverrides[host] {
                parts.append(opens ? String(localized: "Opens apps") : String(localized: "Stays in WukongMind"))
            }
            if let site = siteViewOverrides[host] {
                if site.flipsContentMode {
                    parts.append(isPad ? String(localized: "Mobile site") : String(localized: "Desktop site"))
                }
                if site.textPercent != 100 {
                    parts.append(String(localized: "Text \(site.textPercent)%", comment: "Settings › Sites row: the site's own text size"))
                }
            }
            return parts.isEmpty ? nil : SiteSettingRow(host: host, summary: parts.joined(separator: " · "))
        }
    }

    /// Back to the defaults for the host: every override of it, in both dictionaries.
    mutating func resetSiteSettings(forHost host: String) {
        appLinkSiteOverrides[host] = nil
        siteViewOverrides[host] = nil
    }
}

// MARK: - AppModel API for the UI

extension AppModel {
    var linkSettings: LinkSettings {
        LinkSettings(openInApps: settings.openLinksInApps, siteOverrides: settings.appLinkSiteOverrides, siteViewOverrides: settings.siteViewOverrides)
    }

    /// Whether links to this page's site may open apps (override, else global).
    func opensApps(on url: URL?) -> Bool { linkSettings.allowsApps(forHost: url?.host) }

    /// The per-site switch. Matching the global setting clears the override.
    func setOpensApps(_ opens: Bool, on url: URL?) {
        guard let host = url?.host.flatMap(ContentBlockingRules.normalizedHost) else { return }
        if opens == settings.openLinksInApps {
            settings.appLinkSiteOverrides[host] = nil
        } else {
            settings.appLinkSiteOverrides[host] = opens
        }
    }

    private static var deviceIsPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    var siteViewPolicy: SiteViewPolicy { SiteViewPolicy(overrides: settings.siteViewOverrides, isPad: Self.deviceIsPad) }

    /// The site's layout and text size (its own entry, else its parent domain's).
    func siteView(for url: URL?) -> SiteView { siteViewPolicy.entry(forHost: url?.host) }

    /// Request the desktop (true) or mobile (false) layout for the site.
    func setDesktop(_ desktop: Bool, on url: URL?, isPad: Bool? = nil) {
        let pad = isPad ?? Self.deviceIsPad
        updateSiteView(for: url) { $0.flipsContentMode = desktop != pad }
    }

    /// Text size for the site; clamped to the nearest preset.
    func setTextPercent(_ percent: Int, on url: URL?) {
        updateSiteView(for: url) { $0.textPercent = SiteViewPolicy.nearestPreset(percent) }
    }

    /// Edits start from what the site has now (a parent's entry included). An entry
    /// at the defaults is removed, unless a parent's entry would then apply again.
    private func updateSiteView(for url: URL?, _ edit: (inout SiteView) -> Void) {
        guard let host = url?.host.flatMap(ContentBlockingRules.normalizedHost) else { return }
        var site = siteViewPolicy.entry(forHost: host)
        edit(&site)
        let inherited = SiteHost.parent(of: host).flatMap { SiteHost.value(for: $0, in: settings.siteViewOverrides) }
        settings.siteViewOverrides[host] = site == SiteView() && inherited == nil ? nil : site
    }
}
