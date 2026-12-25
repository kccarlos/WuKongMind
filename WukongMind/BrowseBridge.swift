import Foundation
import SwiftUI
import WebKit

/// The browser bridge (`window.__wukongmindBrowse`): moves and marks posts on a
/// topic page for the navigation layer (AppModel+Navigation.swift). The
/// script is the site's (`PageBridgeProfile.bridgeInstaller`; Discourse's is
/// `DiscourseDOM`); this is the Swift side of its interface.
///
/// It runs as a user script, main frame only, in its own content world, so
/// page scripts can neither call it nor fake its messages. It inspects
/// `article[id^="post_"]` inside `[data-post-number]`, the author's
/// `a[data-user-card]`, and the `.cooked` body via MutationObserver +
/// requestAnimationFrame.
///
/// - `scrollToPost(n, smooth)` "shown" or "missing" (not rendered:
///                       Discourse cloaks far-off posts; the app then loads
///                       `/t/slug/id/N`)
/// - `highlight([n], flash)` marks posts (re-applied when Discourse
///                       re-renders); returns the numbers marked now. `flash`
///                       (a citation jump) strokes one post in, holds and
///                       fades back to the mark, once, when it renders
/// - `clearHighlight()`
/// - `visible()`         posts in the viewport, `{number, username, excerpt}`
/// - `postText(n)`       `{number, username, text}` of a rendered post, or null
/// - `setInsets(bottom)` page area covered by the app's overlay (result cards)
///
/// After scrolling or re-rendering settles (250 ms) it posts
/// `{url, visible, highlighted}` to the `wukongmindBrowse` handler, which feeds
/// `PageContext.visiblePosts` and `highlightedPosts`.
enum BrowseScript {
    static let world = WKContentWorld.world(name: "WukongMindBrowse")
    static let messageName = "wukongmindBrowse"
    /// Longest a bridge call may take; a busy or hung page answers nil.
    static let timeout: Duration = .seconds(2)
}

/// A post currently visible in the browser viewport.
struct VisiblePost: Codable, Equatable, Identifiable {
    var number: Int
    var username: String
    var excerpt: String

    var id: Int { number }
}

/// A rendered post's plain text, from the bridge or from `/posts.json`.
struct BrowsePostText: Codable, Equatable {
    var number: Int
    var username: String
    var text: String
}

/// What `scrollToPost` found.
enum BrowseScrollOutcome: String, Equatable {
    /// Scrolled to it.
    case shown
    /// Not rendered (or cloaked): load `/t/slug/id/N` instead.
    case missing
    /// The page is not a topic, or the bridge didn't answer in time.
    case unavailable
}

/// The bridge's scroll report, as decoded on the Swift side.
struct BrowseBridgeReport: Equatable {
    var url: URL
    var visible: [Int]
    var highlighted: [Int]
}

// MARK: - Typed bridge calls

extension ForumBrowserModel {
    /// Scrolls the rendered post into view under Discourse's header; a
    /// citation jump (`pendingJump`) scrolls smoothly unless Reduce Motion.
    func scrollToPost(_ number: Int, anchor: String? = nil) async -> BrowseScrollOutcome {
        let smooth = pendingJump?.number == number && !UIAccessibility.isReduceMotionEnabled
        if number >= 1, (number == 1 || anchor != nil), let script = pageBridge?.anchorScrollScript,
           webView.url.map(Self.isBrowsableURL) == true {
            let value = await callBrowseScript(script, arguments: ["anchor": anchor ?? "", "number": number, "smooth": smooth], world: .page)
            return value.flatMap(BrowseScrollOutcome.init(rawValue:)) ?? .unavailable
        }
        guard number >= 1,
              let value = await callBridge("return b.scrollToPost(n, smooth);", arguments: ["n": number, "smooth": smooth])
        else {
            return .unavailable
        }
        return BrowseScrollOutcome(rawValue: value) ?? .unavailable
    }

    /// Marks posts on the page (and on the next load of this topic, see
    /// `highlightAfterLoad`). Returns the numbers marked now; posts not
    /// rendered yet are marked when they appear.
    @discardableResult
    func highlight(_ numbers: [Int], flash: PostFlash? = nil) async -> [Int] {
        let flashArgument: [String: Any] = flash.map {
            ["number": $0.number, "light": $0.lightColor, "dark": $0.darkColor, "width": Double($0.width)]
        } ?? ["number": 0]
        guard let json = await callBridge(
            "return JSON.stringify(b.highlight(numbers, flash));",
            arguments: ["numbers": numbers, "flash": flashArgument]
        ),
              let marked = try? JSONDecoder().decode([Int].self, from: Data(json.utf8))
        else {
            return []
        }
        return marked
    }

    func clearHighlight() async {
        pendingHighlight = nil
        _ = await callBridge("return JSON.stringify(b.clearHighlight());")
    }

    /// Posts in the viewport now.
    func postsOnScreen() async -> [VisiblePost] {
        #if DEBUG
        if let visiblePostsOverride { return visiblePostsOverride }
        #endif
        guard let json = await callBridge("return JSON.stringify(b.visible());"),
              let posts = try? JSONDecoder().decode([VisiblePost].self, from: Data(json.utf8))
        else {
            return []
        }
        // One post per number: the page chooses them, and lists key on them.
        var seen = Set<Int>()
        return posts.filter { seen.insert($0.number).inserted }
    }

    /// The plain text of a rendered post; nil when it is not rendered, cloaked
    /// or hidden.
    func postText(_ number: Int) async -> BrowsePostText? {
        guard let json = await callBridge("return JSON.stringify(b.postText(n));", arguments: ["n": number]),
              let post = try? JSONDecoder().decode(BrowsePostText?.self, from: Data(json.utf8))
        else {
            return nil
        }
        return post
    }

    /// The height the app's overlay covers at the bottom of the page, so
    /// `visible()` leaves those posts out.
    func setCoveredBottomInset(_ inset: CGFloat) {
        guard coveredBottomInset != inset else { return }
        coveredBottomInset = inset
        Task { _ = await callBridge("return String(b.setInsets(bottom));", arguments: ["bottom": Double(inset)]) }
    }

    /// Highlights `numbers` once topic `topicID` is on screen, also after a
    /// full page load (which starts a fresh bridge). Cleared by
    /// `clearHighlight()` or by leaving the topic.
    func highlightAfterLoad(_ numbers: [Int], topicID: String, anchor: String? = nil) {
        // A citation jump strokes its post once as it shows.
        var flash: PostFlash?
        if let jump = pendingJump, numbers == [jump.number] {
            flash = PostFlash(number: jump.number)
            pendingJump = nil
        }
        pendingHighlight = PendingHighlight(topicID: topicID, numbers: numbers, flash: flash, anchor: anchor)
        // Another topic is still showing while the load starts: the next
        // topic change applies it.
        if anchor == nil, pageContext.topic?.topicID == topicID { applyPendingHighlight() }
    }

    /// Re-sends the pending highlight when the page shows its topic.
    func applyPendingHighlight(afterLoad: Bool = false) {
        guard let pending = pendingHighlight else { return }
        if let anchor = pending.anchor, let number = pending.numbers.first {
            guard afterLoad, !webView.isLoading else { return }
            guard pageContext.topic?.topicID == pending.topicID else {
                pendingHighlight = nil
                return
            }
            // Consume before suspending: route and load notifications can both arrive.
            pendingHighlight = nil
            let pageURL = webView.url
            Task {
                guard webView.url == pageURL, pendingHighlight == nil else { return }
                _ = await scrollToPost(number, anchor: anchor)
            }
            return
        }
        guard pageContext.state == .topic, let topic = pageContext.topic else { return }
        guard topic.topicID == pending.topicID else {
            // The reader went to another topic: the mark stays behind.
            if !isLoading { pendingHighlight = nil }
            return
        }
        Task {
            let marked = await highlight(pending.numbers, flash: pending.flash)
            // Flashed once it rendered: a later re-apply only marks.
            if let flash = pending.flash, marked.contains(flash.number), pendingHighlight?.flash == flash {
                pendingHighlight?.flash = nil
            }
        }
    }

    /// Runs `body` with `b` bound to the bridge, in the bridge's world. Nil
    /// when the page is not a topic, the bridge is missing, the call fails or
    /// it takes longer than `BrowseScript.timeout`.
    private func callBridge(_ body: String, arguments: [String: Any] = [:]) async -> String? {
        guard pageBridge?.bridgeInstaller != nil, pageContext.state == .topic else { return nil }
        let script = "const b = window.__wukongmindBrowse; if (!b) return null; \(body)"
        return await callBrowseScript(script, arguments: arguments, world: BrowseScript.world)
    }

    private func callBrowseScript(_ script: String, arguments: [String: Any], world: WKContentWorld) async -> String? {
        #if DEBUG
        scriptSpy?(script)
        #endif
        guard webView.url.map(Self.isBrowsableURL) == true else { return nil }
        return await webView.bounded(BrowseScript.timeout) {
            webView.callAsyncJavaScript(script, arguments: arguments, in: nil, in: world, completionHandler: $0)
        } as? String
    }

    /// Decodes a `wukongmindBrowse` message (pure, for tests).
    nonisolated static func bridgeReport(from body: Any) -> BrowseBridgeReport? {
        guard let body = body as? [String: Any],
              let url = (body["url"] as? String).flatMap(URL.init(string:))
        else {
            return nil
        }
        func numbers(_ key: String) -> [Int] {
            (body[key] as? [Any] ?? []).compactMap { ($0 as? NSNumber)?.intValue }.filter { $0 > 0 }
        }
        return BrowseBridgeReport(url: url, visible: numbers("visible"), highlighted: numbers("highlighted"))
    }
}

/// A highlight to re-apply after the next load of its topic.
struct PendingHighlight: Equatable {
    var topicID: String
    var numbers: [Int]
    var flash: PostFlash?
    var anchor: String? = nil
}

extension WKWebView {
    /// Divides every `bounded` limit: stuck-page tests shorten the real limits instead of waiting them out.
    /// Always 1 in the app.
    @MainActor static var boundedLimitDivisor = 1

    /// A WebKit JavaScript call that returns within `timeout`: nil then or on error. WebKit cannot stop the
    /// call, so while the page's JavaScript is stuck a task group would wait for it; the late answer is dropped.
    @MainActor
    func bounded(
        _ timeout: Duration, _ start: (@escaping @MainActor @Sendable (Result<Any, Error>) -> Void) -> Void
    ) async -> Any? {
        await withCheckedContinuation { (continuation: CheckedContinuation<Any?, Never>) in
            var pending: CheckedContinuation<Any?, Never>? = continuation
            let finish: @MainActor (Any?) -> Void = { pending?.resume(returning: $0); pending = nil }
            start { finish(try? $0.get()) }
            Task { @MainActor in
                try? await Task.sleep(for: timeout / Self.boundedLimitDivisor)
                finish(nil)
            }
        }
    }
}

/// Receives the bridge's scroll reports. Registered in the bridge's content
/// world only, so the page's own scripts can't post to it.
final class BrowseMessageHandler: NSObject, WKScriptMessageHandler {
    weak var browser: ForumBrowserModel?

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.frameInfo.isMainFrame else { return }
        if let body = message.body as? [String: Any],
           let raw = body["formEditing"],
           let editing = (raw as? Bool) ?? (raw as? NSNumber)?.boolValue {
            Task { @MainActor [weak browser] in
                browser?.setPageFormInputFocused(editing)
            }
            return
        }
        guard let report = ForumBrowserModel.bridgeReport(from: message.body) else {
            return
        }
        Task { @MainActor [weak browser] in
            browser?.handleBridgeReport(report)
        }
    }
}

/// A citation jump in progress (AppModel.jumpToCitation): the next scroll to
/// this post is smooth and its highlight flashes.
struct PostJump: Equatable {
    var number: Int
}

/// The citation jump's stroke (DCTheme.postHighlight*), resolved for the page.
struct PostFlash: Equatable {
    var number: Int
    var lightColor: String
    var darkColor: String
    var width: CGFloat

    @MainActor
    init(number: Int) {
        let highContrast = UIAccessibility.isDarkerSystemColorsEnabled
        self.number = number
        lightColor = DCTheme.postHighlightStroke.cssHex(dark: false, highContrast: highContrast)
        darkColor = DCTheme.postHighlightStroke.cssHex(dark: true, highContrast: highContrast)
        width = DCTheme.postHighlightStrokeWidth(highContrast: highContrast)
    }
}
