import Foundation
import OSLog
import UIKit
import WebKit

/// Which JavaScript execution world `AgentBridge` runs in.
///
/// Per `docs/wukongmind/m0-csp-and-worlds.md`, `.isolated` is the default:
/// it has full DOM access, is invisible to page scripts, reaches the isolated
/// reply handler, and is exempt from the page's `unsafe-eval` and `connect-src`
/// CSP checks. `.page` shares JS globals with the page's own scripts.
enum AgentExecutionEnvironment: String, Codable, CaseIterable, Sendable {
    case page
    case isolated

    static let defaultEnvironment: Self = .isolated
}

/// Output format for `read_page`.
enum PageReadMode: String, Codable, CaseIterable, Sendable {
    case structure
    case text
    case html
    /// The clickable and editable elements, each with the ref `scroll` takes. Refs belong to the page open now.
    case interactive

    /// The modes for reading another tab, where refs could not be used.
    static let forOtherTabs: [PageReadMode] = [.structure, .text, .html]
}

/// Current page URL and title reported to the browser agent's system prompt.
struct AgentPageMetadata: Equatable, Sendable {
    var url: String
    var title: String

    static let empty = AgentPageMetadata(url: "", title: "")
}

/// Background tab opened while the Agent's `run_js` ran (`design-browser-bar-tabs-models.md` §2).
struct OpenedBrowserTab: Equatable, Sendable {
    var id: String
    var url: String
}

/// Result of running JavaScript through `AgentBridge.runJS`.
struct JSExecutionResult: Equatable, Sendable {
    /// JSON-encoded return value, or `nil` when the script returned `undefined`.
    var valueJSON: String?
    /// Captured `console.log` / `info` / `warn` / `error` / `debug` lines.
    var consoleOutput: [String]
    /// Runtime or syntax error message when execution threw; `nil` on success.
    var error: String?
    /// Background tabs opened via `window.open` or `target="_blank"` during `runAgentJS`.
    var openedTabs: [OpenedBrowserTab] = []
    /// Another page took the place of the one the script ran in: its value and console lines are lost.
    var pageReplaced = false

    var succeeded: Bool { error == nil }
}

/// Result of injecting or updating a stylesheet via `adoptedStyleSheets`.
struct CSSInjectionResult: Equatable, Sendable {
    var sheetID: String
    var appliedRootCount: Int
}

/// Result of waiting for a selector or a fixed duration.
struct WaitForResult: Equatable, Sendable {
    enum Mode: String, Equatable, Sendable {
        case selector
        case delay
    }

    var mode: Mode
    var matched: Bool
    var elapsedMs: Int
    var selector: String?
}

/// Portion of the page captured by `screenshot`.
enum ScreenshotArea: String, Codable, CaseIterable, Sendable {
    case visible
    case fullPage = "full_page"
}

/// Captured JPEG screenshot and page dimensions from `AgentBridge.screenshot(area:)`.
struct AgentScreenshot: Equatable, Sendable {
    var image: AgentImage
    var url: String
    var widthPt: Int
    var heightPt: Int
    var area: ScreenshotArea
    var wasCapped: Bool
}

/// One rendered `http`/`https` link on the page (the script verifier's page check).
struct PageLink: Equatable, Sendable {
    var text: String
    var url: URL
    var host: String
    var inViewport: Bool = true
}

enum AgentBridgeError: LocalizedError, Equatable, Sendable {
    case webViewUnavailable
    case invalidSelector(String)
    case selectorNotFound(String)
    case javaScriptFailed(String)
    case timedOut(seconds: Double)
    /// The web view shows another document than the one that ran the call.
    case pageReplaced
    case invalidWaitArguments
    case navigationUnavailable
    case screenshotFailed(String)

    var errorDescription: String? {
        switch self {
        case .webViewUnavailable:
            return "The browser web view is not available."
        case .invalidSelector(let selector):
            return "Invalid CSS selector '\(selector)'."
        case .selectorNotFound(let selector):
            return "No element matched selector '\(selector)'."
        case .javaScriptFailed(let message):
            return message
        case .timedOut(let seconds):
            let formatted = seconds.truncatingRemainder(dividingBy: 1) == 0
                ? String(Int(seconds))
                : String(format: "%.1f", seconds)
            return "JavaScript execution timed out after \(formatted)s."
        case .pageReplaced:
            return "The page was replaced by another one before it answered."
        case .invalidWaitArguments:
            return "wait_for requires a non-empty 'selector' or a positive 'ms' duration."
        case .navigationUnavailable:
            return "This browser can't open or reload pages for the agent."
        case .screenshotFailed(let message):
            return message
        }
    }
}

/// Abstraction over `AgentBridge` so `ToolRegistry` and `AgentLoop` can run in
/// pure unit tests without instantiating a `WKWebView` or simulator host.
protocol AgentPageDriving: Sendable {
    func currentPageMetadata() async -> AgentPageMetadata
    func readPage(mode: PageReadMode, selector: String?, maxLength: Int?) async throws -> String
    /// A part of the PDF the tab shows (`AgentBridge+PDF.swift`); nil on a web page.
    func readPDF(pages: PDFPageRange?, maxLength: Int?) async throws -> PDFPagesText?
    /// The languages when the page is shown translated in place (Translation/PageTranslation.swift).
    func pageTranslation() async -> PageTranslation.Pair?
    /// Runs one action of the page script (`AgentBridge+PageActions.swift`).
    /// `expecting`: what the person saw on a send or delete; a click is not sent when the page no longer shows exactly that.
    func pageAction(_ action: String, arguments: [String: JSONValue], expecting: PageSendFacts?) async throws -> PageActionReply
    /// The run ended: nothing of it still acts on the page, and its drawn pointer goes.
    func endPageActions() async
    func runJS(
        code: String,
        environment: AgentExecutionEnvironment,
        timeout: TimeInterval
    ) async throws -> JSExecutionResult
    func injectCSS(css: String, id: String?) async throws -> CSSInjectionResult
    func waitFor(selector: String?, milliseconds: Int?) async throws -> WaitForResult
    /// Page-feedback snapshot (PageFeedback.swift); nil when the page can't
    /// be read, and then no "Page changes" lines are added.
    func pageSnapshot() async -> PageStateSnapshot?
    /// Opens `url` on the browser's one page. `wait: false` returns as soon
    /// as the load starts; otherwise when it finishes, fails or times out.
    func load(_ url: URL, wait: Bool, timeout: TimeInterval) async throws -> AgentNavigationOutcome
    /// Reloads the page, dropping unsaved changes; saved scripts run again.
    func reload(timeout: TimeInterval) async throws -> AgentNavigationOutcome
    /// `runJS` for the Agent's own `run_js` tool only: isolated code also gets
    /// the `wukong.files` helpers. Saved scripts and app code use `runJS`.
    func runAgentJS(
        code: String,
        environment: AgentExecutionEnvironment,
        timeout: TimeInterval
    ) async throws -> JSExecutionResult
    /// Captures a JPEG screenshot of the visible viewport or up to 8 screens.
    func screenshot(area: ScreenshotArea) async throws -> AgentScreenshot
    /// Reads captured page-world `fetch` and XHR traffic, newest first.
    func networkLog(urlFilter: String?, limit: Int, includeBodies: Bool) async throws -> [AgentNetworkEntry]
    /// Reads captured page-world `console.*` lines, newest first.
    func consoleLog() async throws -> [AgentConsoleEntry]
    /// Rendered `http`/`https` links on the page, viewport first, merged by URL, at most 40.
    func pageLinks() async throws -> [PageLink]
}

extension AgentPageDriving {
    func runAgentJS(
        code: String,
        environment: AgentExecutionEnvironment,
        timeout: TimeInterval
    ) async throws -> JSExecutionResult {
        try await runJS(code: code, environment: environment, timeout: timeout)
    }
}

extension AgentPageDriving {
    func pageSnapshot() async -> PageStateSnapshot? { nil }
    func pageTranslation() async -> PageTranslation.Pair? { nil }
    func readPDF(pages: PDFPageRange?, maxLength: Int?) async throws -> PDFPagesText? { nil }

    func load(_ url: URL, wait: Bool, timeout: TimeInterval) async throws -> AgentNavigationOutcome {
        throw AgentBridgeError.navigationUnavailable
    }

    func reload(timeout: TimeInterval) async throws -> AgentNavigationOutcome {
        throw AgentBridgeError.navigationUnavailable
    }

    func screenshot(area: ScreenshotArea) async throws -> AgentScreenshot {
        throw AgentBridgeError.webViewUnavailable
    }

    func networkLog(urlFilter: String?, limit: Int, includeBodies: Bool) async throws -> [AgentNetworkEntry] {
        []
    }

    func endPageActions() async {}

    func pageAction(_ action: String, arguments: [String: JSONValue]) async throws -> PageActionReply {
        try await pageAction(action, arguments: arguments, expecting: nil)
    }

    /// Reads what the button `ref` of the last interactive read would send or delete. Changes nothing; throws for a stale ref.
    func sendFacts(ref: Int) async throws -> PageSendFacts {
        let reply = try await pageAction("facts", arguments: ["ref": .int(Int64(ref))])
        guard let facts = reply.facts else { throw AgentBridgeError.javaScriptFailed(reply.message) }
        return facts
    }

    func pageAction(_ action: String, arguments: [String: JSONValue], expecting: PageSendFacts?) async throws -> PageActionReply {
        throw AgentBridgeError.webViewUnavailable
    }

    func consoleLog() async throws -> [AgentConsoleEntry] { [] }
    func pageLinks() async throws -> [PageLink] { [] }
}

/// How a `navigate` or `reload_page` load ended.
struct AgentNavigationOutcome: Equatable, Sendable {
    var url: String
    var title: String
    /// The main document's HTTP status, when WebKit reported one.
    var status: Int?
    var loadMs: Int
    var timedOut: Bool = false
    /// Set when the load failed (no connection, a bad host); the page may
    /// still show the previous document.
    var failure: String?
    /// Set when the browser intercepted a `.user.js` navigation to open import review.
    var interceptedMessage: String? = nil
    /// `AgentBridge.documentNumber` of what this load put in the web view, as it ended. Nil when nothing was committed:
    /// then the previous document is still there.
    var document: Int? = nil
}

/// The browser that owns the page: awaitable loads and reloads for the
/// agent's `navigate` and `reload_page` (`ForumBrowserModel`).
@MainActor
protocol AgentPageNavigating: AnyObject {
    func agentLoad(_ url: URL, wait: Bool, timeout: TimeInterval) async throws -> AgentNavigationOutcome
    func agentReload(timeout: TimeInterval) async throws -> AgentNavigationOutcome
}

/// Bridges the browser agent's page tools (`read_page`, `run_js`, `inject_css`,
/// `wait_for`) to `WKWebView`.
///
/// Security invariants (`requirements.md` §8 & `m0-csp-and-worlds.md`):
/// - `WKScriptMessageHandlerWithReply` (`wukongAgent`) is registered **only**
///   in `AgentBridge.isolatedWorld`, never in `.page`, so untrusted page JS
///   cannot see or invoke native agent handlers.
/// - CSS injection uses `CSSStyleSheet` + `replaceSync` + `adoptedStyleSheets`
///   across `document` and open shadow roots (never `<style>` or `style=`), so
///   strict `style-src` policies never block it.
/// A still picture of the visible page laid over the web view as its sibling while a full-page capture scrolls it.
/// `takeSnapshot` reads the web content only, so the picture is not in the capture. It blocks touches under it
/// and is never laid for a web view that is not on screen.
@MainActor
final class PageCaptureCover {
    let view: UIImageView

    private init(_ image: UIImage, over webView: WKWebView, in host: UIView) {
        view = UIImageView(image: image)
        view.frame = webView.frame
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.isUserInteractionEnabled = true
        host.insertSubview(view, aboveSubview: webView)
    }

    /// A background tab's web view stays in the host at alpha 0: a picture of it would cover the tab being read.
    static func isOnScreen(_ webView: WKWebView) -> Bool {
        webView.window != nil && webView.superview != nil && !webView.isHidden && webView.alpha > 0
    }

    static func lay(over webView: WKWebView, image: UIImage) -> PageCaptureCover? {
        guard isOnScreen(webView), let host = webView.superview else { return nil }
        return PageCaptureCover(image, over: webView, in: host)
    }

    func removeNow() { view.removeFromSuperview() }

    /// Fades with the quick token; Reduce Motion removes it at once.
    func fadeOut() {
        guard !UIAccessibility.isReduceMotionEnabled else { return removeNow() }
        UIView.animate(withDuration: DCMotion.quickDuration, animations: { self.view.alpha = 0 }, completion: { _ in
            self.view.removeFromSuperview()
        })
    }
}

@MainActor
final class AgentBridge: NSObject, AgentPageDriving {
    nonisolated static let isolatedWorldName = "WukongAgent"
    static let isolatedWorld = WKContentWorld.world(name: isolatedWorldName)
    nonisolated static let messageHandlerName = "wukongAgent"
    nonisolated static let defaultJSTimeout: TimeInterval = 10
    nonisolated static let defaultWaitTimeoutMs = 5_000
    nonisolated static let defaultStructureMaxChars = 12_000

    private static let log = Logger(subsystem: AppIdentity.identifierPrefix, category: "agent-bridge")

    weak var webView: WKWebView?
    /// Optional structured reply router for isolated-world scripts (e.g. M2
    /// userscript `GM_*` calls). Built-in `"ping"` and `"pageInfo"` actions are
    /// always handled even when `replyRouter` is `nil`.
    var replyRouter: (([String: Any]) async throws -> Any?)?
    /// Loads and reloads for `navigate` and `reload_page`; set by the
    /// browser that owns the web view.
    weak var navigator: AgentPageNavigating?
    /// The Agent's workspace, reached by `wukong.files` in isolated `run_js` code.
    var workspace: AgentWorkspace?
    /// Tokens of the `run_js` calls running now; the `files` route accepts only
    /// these, so saved userscripts (same world) and the page world can't use it.
    private var activeCallTokens: Set<String> = []
    private var agentJSCallDepth = 0
    private var savedCanOpenWindows = false
    private var pendingAgentPopupTabs: [OpenedBrowserTab] = []
    private var pageDialogNotes: [String] = []
    /// The calls that end when their document is gone, each with the world it runs in (`documentCommitted`).
    var pageCalls: [String: (world: WKContentWorld, end: () -> Void)] = [:]
    /// True while the Agent's `run_js` tool is executing on this bridge.
    var isRunningAgentJS: Bool { agentJSCallDepth > 0 }
    /// Answers `wukong.fetch(url)` (the native HTTP client, with its cookie, pacing and site rules).
    var fetchHandler: (@Sendable (String) async throws -> String)?
    /// Whether `run_js` (`runAgentJS`) may expose `document.cookie` values (`Settings › Agent › Give cookie values to the model`).
    /// When `nil` or returning `false`, `document.cookie` returns names with `[cookie]` values during `runAgentJS`.
    var shareCookieValuesProvider: (() -> Bool)?

    /// Called before the Agent changes the page or shows a place on it: what covers the page (the Reader) goes.
    var onPageInFront: (() -> Void)?

    /// The document the refs of the last interactive read belong to; a ref of any other document is refused as stale.
    var pageRefScope: String?

    private let replyMessageHandler = AgentReplyMessageHandler()
    private var nextGeneratedSheetIndex = 0
    /// The PDF being read, until the page changes or nobody reads on (`AgentBridge+PDF.swift`).
    var openPDF: PDFTextReader?
    var closingPDF: Task<Void, Never>?
    /// The tab's translation of the page, when its browser has one.
    weak var translation: PageTranslation?
    /// Counts the documents this web view has shown.
    var documentNumber = 0

    init(webView: WKWebView?) {
        self.webView = webView
        super.init()
        replyMessageHandler.bridge = self
        if let webView {
            attach(to: webView)
        }
    }

    func attach(to webView: WKWebView) {
        self.webView = webView
        let controller = webView.configuration.userContentController
        controller.removeScriptMessageHandler(
            forName: Self.messageHandlerName,
            contentWorld: Self.isolatedWorld
        )
        controller.addScriptMessageHandler(
            replyMessageHandler,
            contentWorld: Self.isolatedWorld,
            name: Self.messageHandlerName
        )
        // Page feedback's error counter and page capture buffers (page world, document start).
        controller.addUserScript(
            WKUserScript(
                source: PageFeedbackScripts.errorCounterSource,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true,
                in: .page
            )
        )
        controller.addUserScript(
            WKUserScript(
                source: AgentPageCapture.hookSource,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true,
                in: .page
            )
        )
    }

    func detachWebView() {
        forgetPDF()
        activeCallTokens.removeAll()
        agentJSCallDepth = 0
        pendingAgentPopupTabs.removeAll()
        if let controller = webView?.configuration.userContentController {
            controller.removeScriptMessageHandler(
                forName: Self.messageHandlerName,
                contentWorld: Self.isolatedWorld
            )
        }
        webView = nil
    }

    // MARK: - Screenshot, network log, and console log

    nonisolated static let screenshotTimeout: TimeInterval = 10
    nonisolated static let maxScreenshotPixelWidth = 1_280
    nonisolated static let maxScreenshotPixelHeight = 8_000
    nonisolated static let screenshotJPEGQuality: CGFloat = 0.6
    nonisolated static let maxFullPageScreens = 8

    func networkLog(
        urlFilter: String? = nil,
        limit: Int = AgentPageCapture.defaultNetworkLimit,
        includeBodies: Bool = false
    ) async throws -> [AgentNetworkEntry] {
        try Task.checkCancellation()
        guard let webView else { throw AgentBridgeError.webViewUnavailable }
        let raw: Any?
        if includeBodies {
            raw = try? await callAsyncJS(
                script: AgentPageCapture.readNetworkWithBodiesAsyncScript,
                arguments: [:],
                world: .page,
                timeout: 2
            )
        } else {
            raw = await evaluate(AgentPageCapture.readNetworkScript, in: webView, world: .page)
        }
        return AgentPageCapture.decodeNetwork(
            from: raw,
            urlFilter: urlFilter,
            limit: limit,
            includeBodies: includeBodies
        )
    }

    func consoleLog() async throws -> [AgentConsoleEntry] {
        try Task.checkCancellation()
        guard let webView else { throw AgentBridgeError.webViewUnavailable }
        let raw = await evaluate(AgentPageCapture.readConsoleScript, in: webView, world: .page)
        return AgentPageCapture.decodeConsole(from: raw)
    }

    func screenshot(area: ScreenshotArea = .visible) async throws -> AgentScreenshot {
        try Task.checkCancellation()
        guard let webView else { throw AgentBridgeError.webViewUnavailable }
        let started = ContinuousClock.now
        let meta = await currentPageMetadata()
        // The Agent's drawn pointer and outline are not part of the page.
        await tellPageScript("hide")
        defer { Task { await tellPageScript("show") } }

        let hadZeroBounds = webView.bounds.width < 1 || webView.bounds.height < 1
        let previousFrame = webView.frame
        if hadZeroBounds {
            webView.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
            webView.layoutIfNeeded()
        }
        defer { if hadZeroBounds { webView.frame = previousFrame } }

        let viewportWidth = max(1, webView.bounds.width)
        let viewportHeight = max(1, webView.bounds.height)

        if area == .visible {
            let raw = try await takeViewportSnapshot(of: webView, timeout: try remainingScreenshotBudget(since: started))
            return AgentScreenshot(
                image: try await Task.detached(priority: .userInitiated) { try Self.encodeJPEG(raw) }.value,
                url: meta.url,
                widthPt: Int(viewportWidth.rounded()),
                heightPt: Int(viewportHeight.rounded()),
                area: .visible,
                wasCapped: false
            )
        }

        // The page scrolls under a still picture of what the person sees; every exit takes the picture off.
        var cover: PageCaptureCover?
        if PageCaptureCover.isOnScreen(webView), let still = try? await takeViewportSnapshot(of: webView, timeout: try remainingScreenshotBudget(since: started)) {
            cover = PageCaptureCover.lay(over: webView, image: still)
        }
        defer { cover?.removeNow() }

        let docHeight = await measuredDocumentHeight(of: webView, fallback: viewportHeight)
        let maxHeight = viewportHeight * CGFloat(Self.maxFullPageScreens)
        let wasCapped = docHeight > maxHeight + 0.5
        let targetHeight = min(docHeight, maxHeight)
        let savedOffset = webView.scrollView.contentOffset
        let topInset = min(max(0, webView.scrollView.adjustedContentInset.top), viewportHeight * 0.5)
        let stepHeight = max(1, viewportHeight - topInset)
        let maxDocScrollY = max(0, docHeight - stepHeight)

        var slices: [ScreenshotSlice] = []
        var yCursor: CGFloat = 0
        do {
            while yCursor < targetHeight - 0.5 {
                try Task.checkCancellation()
                let yEnd = min(yCursor + stepHeight, targetHeight)
                let offsetY = await scrollDocument(webView, docX: max(0, savedOffset.x), docY: min(yCursor, maxDocScrollY), topInset: topInset)
                let shot = try await takeViewportSnapshot(of: webView, timeout: try remainingScreenshotBudget(since: started))
                slices.append(ScreenshotSlice(yStart: yCursor, yEnd: yEnd, offsetY: offsetY, image: shot))
                yCursor = yEnd
            }
        } catch {
            webView.scrollView.setContentOffset(savedOffset, animated: false)
            throw error
        }
        webView.scrollView.setContentOffset(savedOffset, animated: false)
        _ = await evaluate(
            Self.scrollScript(x: max(0, savedOffset.x), y: max(0, savedOffset.y + topInset), scale: webView.scrollView.zoomScale),
            in: webView, world: Self.isolatedWorld
        )
        cover?.fadeOut()
        cover = nil

        let nativeScale = max(1.0, webView.window?.screen.scale ?? UITraitCollection.current.displayScale)
        let encoded = try await Task.detached(priority: .userInitiated) {
            try Self.encodeFullPage(
                slices: slices, viewportWidth: viewportWidth, viewportHeight: viewportHeight,
                targetHeight: targetHeight, nativeScale: nativeScale
            )
        }.value
        return AgentScreenshot(
            image: encoded,
            url: meta.url,
            widthPt: Int(viewportWidth.rounded()),
            heightPt: Int(targetHeight.rounded()),
            area: .fullPage,
            wasCapped: wasCapped
        )
    }

    private func remainingScreenshotBudget(since start: ContinuousClock.Instant) throws -> TimeInterval {
        let elapsed = start.duration(to: .now)
        let used = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
        let remaining = Self.screenshotTimeout - used
        if remaining <= 0 { throw AgentBridgeError.timedOut(seconds: Self.screenshotTimeout) }
        return remaining
    }

    private func measuredDocumentHeight(of webView: WKWebView, fallback: CGFloat) async -> CGFloat {
        var height = max(fallback, webView.scrollView.contentSize.height)
        if let raw = try? await callAsyncJS(
            script: """
            const d = document.documentElement, b = document.body;
            return Math.max(d ? d.scrollHeight : 0, d ? d.offsetHeight : 0, b ? b.scrollHeight : 0, b ? b.offsetHeight : 0);
            """,
            arguments: [:],
            world: Self.isolatedWorld,
            timeout: 2
        ), let num = (raw as? NSNumber)?.doubleValue, num.isFinite {
            // The page counts in CSS pixels; without a viewport tag it is shown smaller than that.
            height = max(height, CGFloat(num) * webView.scrollView.zoomScale)
        }
        return height
    }

    /// A Your step is waiting and the drawer sits at its medium detent over the lower half of the page: scrolls the
    /// first password, card or code field into the part that stays visible. Runs once per card, in the isolated world;
    /// it reads no value and does nothing when the page has no such field.
    /// With `visibleShare` (a card covers the rest of the page) the page moves only if the field is covered or off
    /// screen, and only as far as it must.
    func revealPrivateField(visibleShare: CGFloat? = nil) async {
        onPageInFront?()
        guard let webView else { return }
        let move = visibleShare.map {
            """
            const end = innerHeight * \(Double($0)) - 12;
            if (box.top < 0) window.scrollBy(0, box.top - 12);
            else if (box.bottom > end) window.scrollBy(0, Math.min(box.bottom - end, box.top - 12));
            """
        } ?? "if (box.top < 0 || box.bottom > innerHeight * 0.4) window.scrollBy(0, box.top - innerHeight * 0.15);"
        _ = await evaluate(
            """
            (() => {
              const words = /pass|card|cc-|cvv|cvc|otp|one-time|code|pin/i;
              const field = [...document.querySelectorAll('input, textarea')].find(e =>
                e.type !== 'hidden' && (e.type === 'password' || words.test([e.autocomplete, e.name, e.id, e.getAttribute('aria-label')].join(' '))));
              if (!field) return;
              const box = field.getBoundingClientRect();
              \(move)
            })();
            """,
            in: webView, world: Self.isolatedWorld
        )
    }

    /// `x` and `y` are points on screen, `window.scrollTo` takes CSS pixels.
    private static func scrollScript(x: CGFloat, y: CGFloat, scale: CGFloat) -> String {
        "window.scrollTo(\(Int((x / scale).rounded())), \(Int((y / scale).rounded()))); window.scrollY;"
    }

    private func scrollDocument(_ webView: WKWebView, docX: CGFloat, docY: CGFloat, topInset: CGFloat) async -> CGFloat {
        webView.scrollView.setContentOffset(CGPoint(x: docX, y: docY - topInset), animated: false)
        webView.layoutIfNeeded()
        _ = await evaluate(
            Self.scrollScript(x: docX, y: docY, scale: webView.scrollView.zoomScale),
            in: webView, world: Self.isolatedWorld
        )
        try? await Task.sleep(for: .milliseconds(15))
        return webView.scrollView.contentOffset.y
    }

    private func takeViewportSnapshot(of webView: WKWebView, timeout: TimeInterval) async throws -> UIImage {
        try Task.checkCancellation()
        let config = WKSnapshotConfiguration()
        config.afterScreenUpdates = true
        let box = ContinuationBox()
        let raw = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Any?, Error>) in
                box.install(continuation)
                let timeoutTask = Task { @MainActor in
                    let milliseconds = max(1, Int((timeout * 1_000).rounded()))
                    try? await Task.sleep(for: .milliseconds(milliseconds) / WKWebView.boundedLimitDivisor)
                    guard !Task.isCancelled else { return }
                    box.resume(throwing: AgentBridgeError.timedOut(seconds: Self.screenshotTimeout))
                }
                box.timeoutTask = timeoutTask
                webView.takeSnapshot(with: config) { image, error in
                    if let image {
                        box.resume(returning: image)
                    } else {
                        let message = error?.localizedDescription ?? "WKWebView failed to capture a snapshot."
                        box.resume(throwing: AgentBridgeError.screenshotFailed(message))
                    }
                }
            }
        } onCancel: {
            box.cancelImmediately()
        }
        guard let image = raw as? UIImage else {
            throw AgentBridgeError.screenshotFailed("WKWebView returned an empty snapshot.")
        }
        return image
    }

    /// One viewport snapshot placed at `offsetY` and clipped to the page rows `yStart..<yEnd`.
    struct ScreenshotSlice: Sendable {
        var yStart: CGFloat
        var yEnd: CGFloat
        var offsetY: CGFloat
        var image: UIImage
    }

    /// Stitches the slices and encodes the JPEG. Pure image work: callers run it off the main thread.
    nonisolated static func encodeFullPage(
        slices: [ScreenshotSlice], viewportWidth: CGFloat, viewportHeight: CGFloat,
        targetHeight: CGFloat, nativeScale: CGFloat
    ) throws -> AgentImage {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let maxWidthPx = min(CGFloat(maxScreenshotPixelWidth), max(1, (viewportWidth * nativeScale).rounded()))
        let pxPerPt = min(maxWidthPx / viewportWidth, CGFloat(maxScreenshotPixelHeight) / targetHeight)
        let outWidth = min(CGFloat(maxScreenshotPixelWidth), max(1, (viewportWidth * pxPerPt).rounded()))
        let outHeight = min(CGFloat(maxScreenshotPixelHeight), max(1, (targetHeight * pxPerPt).rounded()))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let composite = UIGraphicsImageRenderer(size: CGSize(width: outWidth, height: outHeight), format: format).image { ctx in
            for slice in slices {
                ctx.cgContext.saveGState()
                ctx.cgContext.clip(to: CGRect(
                    x: 0, y: slice.yStart * pxPerPt, width: outWidth, height: (slice.yEnd - slice.yStart) * pxPerPt
                ))
                slice.image.draw(in: CGRect(
                    x: 0, y: slice.offsetY * pxPerPt, width: outWidth, height: viewportHeight * pxPerPt
                ))
                ctx.cgContext.restoreGState()
            }
        }
        guard let jpeg = composite.jpegData(compressionQuality: screenshotJPEGQuality) else {
            throw AgentBridgeError.screenshotFailed("Failed to encode full-page screenshot as JPEG.")
        }
        return AgentImage(mediaType: "image/jpeg", data: jpeg.base64EncodedString())
    }

    private nonisolated static func encodeJPEG(_ image: UIImage) throws -> AgentImage {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let pixelWidth = image.cgImage?.width ?? max(1, Int((image.size.width * image.scale).rounded()))
        let pixelHeight = image.cgImage?.height ?? max(1, Int((image.size.height * image.scale).rounded()))
        let targetImage: UIImage
        if pixelWidth > maxScreenshotPixelWidth || pixelHeight > maxScreenshotPixelHeight {
            let scale = min(
                CGFloat(maxScreenshotPixelWidth) / CGFloat(max(1, pixelWidth)),
                CGFloat(maxScreenshotPixelHeight) / CGFloat(max(1, pixelHeight))
            )
            let outWidth = min(CGFloat(maxScreenshotPixelWidth), max(1, (CGFloat(pixelWidth) * scale).rounded()))
            let outHeight = min(CGFloat(maxScreenshotPixelHeight), max(1, (CGFloat(pixelHeight) * scale).rounded()))
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1.0
            format.opaque = true
            targetImage = UIGraphicsImageRenderer(
                size: CGSize(width: outWidth, height: outHeight),
                format: format
            ).image { _ in
                image.draw(in: CGRect(x: 0, y: 0, width: outWidth, height: outHeight))
            }
        } else {
            targetImage = image
        }
        guard let jpeg = targetImage.jpegData(compressionQuality: screenshotJPEGQuality) else {
            throw AgentBridgeError.screenshotFailed("Failed to encode screenshot as JPEG.")
        }
        return AgentImage(mediaType: "image/jpeg", data: jpeg.base64EncodedString())
    }

    // MARK: - Page feedback and navigation

    func pageSnapshot() async -> PageStateSnapshot? {
        guard let webView else { return nil }
        guard let raw = try? await callAsyncJS(
            script: PageFeedbackScripts.snapshotFunction,
            arguments: [:],
            world: Self.isolatedWorld,
            timeout: 3
        ) else { return nil }
        let errors = await evaluate(PageFeedbackScripts.errorCounterRead, in: webView, world: .page) as? Int ?? 0
        return PageFeedbackScripts.snapshot(from: raw, pageErrorCount: errors)
    }

    func load(_ url: URL, wait: Bool, timeout: TimeInterval) async throws -> AgentNavigationOutcome {
        guard let navigator else { throw AgentBridgeError.navigationUnavailable }
        let outcome = try await navigator.agentLoad(url, wait: wait, timeout: timeout)
        return wait ? await withSettledTitle(outcome) : outcome
    }

    func reload(timeout: TimeInterval) async throws -> AgentNavigationOutcome {
        guard let navigator else { throw AgentBridgeError.navigationUnavailable }
        return await withSettledTitle(try await navigator.agentReload(timeout: timeout))
    }

    /// `webView.title` can lag behind `didFinish` (seen after a redirect):
    /// read the document's title instead.
    private func withSettledTitle(_ outcome: AgentNavigationOutcome) async -> AgentNavigationOutcome {
        guard outcome.title.isEmpty, outcome.failure == nil, let webView else { return outcome }
        var settled = outcome
        if let title = await evaluate("document.title", in: webView, world: Self.isolatedWorld) as? String {
            settled.title = BrowseText.pageTitle(title)
        }
        return settled
    }

    func contentWorld(for environment: AgentExecutionEnvironment) -> WKContentWorld {
        switch environment {
        case .page:
            return .page
        case .isolated:
            return Self.isolatedWorld
        }
    }

    func currentPageMetadata() async -> AgentPageMetadata {
        guard let webView else { return .empty }
        let urlString = webView.url?.absoluteString ?? ""
        let title = BrowseText.pageTitle(webView.title)
        if !urlString.isEmpty || !title.isEmpty {
            return AgentPageMetadata(url: urlString, title: title)
        }
        // Fallback for `loadHTMLString` pages before `webView.title` settles.
        if let raw = try? await callAsyncJS(
            script: "return { url: String(window.location.href || ''), title: String(document.title || '') };",
            arguments: [:],
            world: Self.isolatedWorld,
            timeout: 2
        ) as? [String: Any] {
            let page = AgentPageMetadata(
                url: (raw["url"] as? String) ?? "",
                title: BrowseText.pageTitle(raw["title"] as? String)
            )
            // A web view that never loaded anything says about:blank: that is no page.
            return page.url == "about:blank" && page.title.isEmpty && webView.url == nil ? .empty : page
        }
        return .empty
    }

    // MARK: - run_js

    func runJS(
        code: String,
        environment: AgentExecutionEnvironment = .defaultEnvironment,
        timeout: TimeInterval = AgentBridge.defaultJSTimeout
    ) async throws -> JSExecutionResult {
        try await runJS(code: code, environment: environment, timeout: timeout, withHelpers: false)
    }

    /// A dialog the page opened in a driven tab, for the next tool result. A few are enough to say what happened.
    func recordPageDialog(kind: String, message: String) {
        guard pageDialogNotes.count < 3 else { return }
        pageDialogNotes.append("The page called \(kind)(), answered Cancel: \(message.prefix(500))")
    }

    func takePageDialogNote() -> String? {
        defer { pageDialogNotes.removeAll() }
        return pageDialogNotes.isEmpty ? nil : pageDialogNotes.joined(separator: "\n")
    }

    func recordAgentPopupTab(id: String, url: String) {
        guard isRunningAgentJS else { return }
        pendingAgentPopupTabs.append(OpenedBrowserTab(id: id, url: url))
    }

    func runAgentJS(
        code: String,
        environment: AgentExecutionEnvironment = .defaultEnvironment,
        timeout: TimeInterval = AgentBridge.defaultJSTimeout
    ) async throws -> JSExecutionResult {
        // On every script: what one changes (a field's value, a canvas, something a second later) no cheap check sees.
        onPageInFront?()
        let redactDocumentCookie = !(shareCookieValuesProvider?() ?? false)
        var (result, tabs) = try await collectingPopups {
            try await runJS(
                code: code,
                environment: environment,
                timeout: timeout,
                withHelpers: true,
                redactDocumentCookie: redactDocumentCookie
            )
        }
        result.openedTabs = tabs
        return result
    }

    /// Runs `act` with windows allowed to open, and returns the tabs the page opened during it.
    func collectingPopups<Value>(_ act: () async throws -> Value) async throws -> (Value, [OpenedBrowserTab]) {
        if agentJSCallDepth == 0 {
            savedCanOpenWindows = webView?.configuration.preferences.javaScriptCanOpenWindowsAutomatically ?? false
            webView?.configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
            pendingAgentPopupTabs.removeAll()
        }
        agentJSCallDepth += 1
        defer {
            agentJSCallDepth = max(0, agentJSCallDepth - 1)
            if agentJSCallDepth == 0 {
                webView?.configuration.preferences.javaScriptCanOpenWindowsAutomatically = savedCanOpenWindows
            }
        }
        let value = try await act()
        guard !pendingAgentPopupTabs.isEmpty else { return (value, []) }
        // Yield briefly so WebKit's popup navigation URL commits if `window.open` queued it asynchronously.
        try? await Task.sleep(for: .milliseconds(30))
        defer { pendingAgentPopupTabs.removeAll() }
        return (value, pendingAgentPopupTabs)
    }

    private func runJS(
        code: String,
        environment: AgentExecutionEnvironment,
        timeout: TimeInterval,
        withHelpers: Bool,
        redactDocumentCookie: Bool = false
    ) async throws -> JSExecutionResult {
        let effectiveTimeout = timeout > 0 ? timeout : Self.defaultJSTimeout
        let world = contentWorld(for: environment)
        // The Agent's isolated calls get the workspace helpers and a token valid only until
        // this call returns or times out.
        let token: String? = (withHelpers && environment == .isolated) ? UUID().uuidString : nil
        let wrapped = Self.wrappedExecutionScript(
            userBody: code,
            withHelpers: token != nil,
            redactDocumentCookie: redactDocumentCookie,
            wrapCookiePrototype: environment == .isolated
        )
        if let token { activeCallTokens.insert(token) }
        defer { if let token { activeCallTokens.remove(token) } }

        let raw: Any?
        do {
            raw = try await callAsyncJS(
                script: wrapped,
                arguments: token.map { ["__wukongCallToken": $0] } ?? [:],
                world: world,
                timeout: effectiveTimeout,
                endsWithPage: true
            )
        } catch let cancellation as CancellationError {
            throw cancellation
        } catch let bridgeError as AgentBridgeError {
            switch bridgeError {
            case .webViewUnavailable, .timedOut:
                throw bridgeError
            case .pageReplaced:
                // What looks at the page next should find the new one, not a half of it.
                await waitForLoad()
                return JSExecutionResult(valueJSON: nil, consoleOutput: [], error: nil, pageReplaced: true)
            case .javaScriptFailed(let message):
                return JSExecutionResult(
                    valueJSON: nil,
                    consoleOutput: [],
                    error: message
                )
            default:
                throw bridgeError
            }
        }

        guard let jsonString = raw as? String,
              let data = jsonString.data(using: .utf8),
              let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return JSExecutionResult(valueJSON: nil, consoleOutput: [], error: nil)
        }

        let consoleLines = (payload["console"] as? [String]) ?? []
        let ok = (payload["ok"] as? Bool) ?? false
        if ok {
            let valueJSON = payload["valueJSON"] as? String
            return JSExecutionResult(valueJSON: valueJSON, consoleOutput: consoleLines, error: nil)
        } else {
            let rawError = (payload["error"] as? String) ?? "JavaScript execution failed."
            return JSExecutionResult(valueJSON: nil, consoleOutput: consoleLines, error: rawError)
        }
    }

    /// A page-world failure on the page's Content Security Policy: `run_js` then adds
    /// `ToolNote.pageWorldCSP` (outside the untrusted wrapper; the message itself is page text).
    nonisolated static func isPageWorldCSPError(_ message: String, environment: AgentExecutionEnvironment) -> Bool {
        guard environment == .page else { return false }
        let triggers = ["EvalError", "Load failed", "Content Security Policy", "unsafe-eval"]
        return triggers.contains { message.localizedCaseInsensitiveContains($0) }
    }

    // MARK: - inject_css

    func injectCSS(css: String, id: String? = nil) async throws -> CSSInjectionResult {
        onPageInFront?()
        let trimmedID = id?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let sheetID: String
        if trimmedID.isEmpty {
            nextGeneratedSheetIndex += 1
            sheetID = "wukong-style-\(nextGeneratedSheetIndex)"
        } else {
            sheetID = trimmedID
        }

        let raw = try await callAsyncJS(
            script: Self.injectCSSScript,
            arguments: [
                "css": css,
                "sheetId": sheetID
            ],
            world: Self.isolatedWorld,
            timeout: Self.defaultJSTimeout
        )

        if let dict = raw as? [String: Any] {
            if let errorMessage = dict["error"] as? String, !errorMessage.isEmpty {
                throw AgentBridgeError.javaScriptFailed(errorMessage)
            }
            let count = (dict["appliedRootCount"] as? Int) ?? 1
            return CSSInjectionResult(sheetID: sheetID, appliedRootCount: count)
        }
        return CSSInjectionResult(sheetID: sheetID, appliedRootCount: 1)
    }

    // MARK: - read_page

    func readPage(
        mode: PageReadMode = .structure,
        selector: String? = nil,
        maxLength: Int? = nil
    ) async throws -> String {
        if mode == .interactive { return try await readInteractive(selector: selector, maxLength: maxLength) }
        let normalizedSelector = selector?.trimmingCharacters(in: .whitespacesAndNewlines)
        let selectorArg: Any = (normalizedSelector?.isEmpty == false) ? normalizedSelector! : NSNull()
        let structureBudget = maxLength ?? Self.defaultStructureMaxChars

        let raw = try await callAsyncJS(
            script: Self.readPageScript,
            arguments: [
                "mode": mode.rawValue,
                "selector": selectorArg,
                "structureBudget": max(512, structureBudget)
            ],
            world: Self.isolatedWorld,
            timeout: Self.defaultJSTimeout
        )

        guard let dict = raw as? [String: Any] else {
            throw AgentBridgeError.javaScriptFailed("Failed to read page content.")
        }

        if let errorKind = dict["errorKind"] as? String {
            let sel = normalizedSelector ?? ""
            switch errorKind {
            case "invalidSelector":
                throw AgentBridgeError.invalidSelector(sel)
            case "notFound":
                throw AgentBridgeError.selectorNotFound(sel)
            default:
                let message = (dict["errorMessage"] as? String) ?? "Failed to read page content."
                throw AgentBridgeError.javaScriptFailed(message)
            }
        }

        let content = (dict["content"] as? String) ?? ""
        if let maxLength, maxLength > 0, content.count > maxLength {
            let total = content.count
            return String(content.prefix(maxLength))
                + "\n...[truncated to max_length=\(maxLength), \(total) characters in total]"
        }
        return content
    }

    // MARK: - pageLinks

    nonisolated static let maxPageLinks = 40

    func pageLinks() async throws -> [PageLink] { try await pageLinks(limit: Self.maxPageLinks) }

    func pageLinks(limit: Int) async throws -> [PageLink] {
        try Task.checkCancellation()
        let raw = try await callAsyncJS(
            script: Self.pageLinksScript, arguments: ["limit": limit],
            world: Self.isolatedWorld, timeout: Self.defaultJSTimeout
        )
        guard let items = raw as? [[String: Any]] else { return [] }
        var seen: Set<String> = [], links: [PageLink] = []
        for item in items {
            guard let href = item["href"] as? String, let url = URL(string: href),
                  ForumBrowserModel.isBrowsableURL(url), let host = url.host?.lowercased(), !host.isEmpty else { continue }
            let text = Self.cleanLinkText((item["text"] as? String) ?? "")
            guard !text.isEmpty, seen.insert(url.absoluteString).inserted else { continue }
            links.append(PageLink(text: text, url: url, host: host, inViewport: (item["inViewport"] as? Bool) ?? false))
            if links.count >= limit { break }
        }
        return links
    }

    nonisolated static func cleanLinkText(_ raw: String) -> String {
        let collapsed = raw
            .replacingOccurrences(of: #"https?://([^\s/?#]+)\S*"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return collapsed.count > 140 ? String(collapsed.prefix(139)) + "…" : collapsed
    }

    // MARK: - readablePageText (voice listen / summarize on any page)

    nonisolated static let maxReadablePageChars = 120_000

    func readablePageText(maxLength: Int = AgentBridge.maxReadablePageChars) async throws -> String {
        try Task.checkCancellation()
        if let pdf = try await readPDFWords(maxLength: maxLength) { return pdf }
        let raw = try await callAsyncJS(
            script: Self.readablePageTextScript,
            arguments: ["maxLength": max(1, maxLength)],
            world: Self.isolatedWorld,
            timeout: Self.defaultJSTimeout
        )
        return (raw as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    // MARK: - wait_for

    func waitFor(selector: String? = nil, milliseconds: Int? = nil) async throws -> WaitForResult {
        let trimmedSelector = selector?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let targetSelector = trimmedSelector, !targetSelector.isEmpty {
            let timeoutMs = max(1, min(milliseconds ?? Self.defaultWaitTimeoutMs, 60_000))
            let start = ContinuousClock.now
            var raw: Any?
            var waited = 0
            while true {
                let left = max(1, timeoutMs - waited)
                do {
                    raw = try await callAsyncJS(
                        script: Self.waitForSelectorScript,
                        arguments: ["selector": targetSelector, "timeoutMs": left],
                        world: Self.isolatedWorld,
                        timeout: Double(left) / 1_000.0 + 2.0,
                        endsWithPage: true
                    )
                    break
                } catch AgentBridgeError.pageReplaced {
                    // It only looks, so it goes on looking in the new page, for the time that is left.
                    waited = Int(start.duration(to: .now) / .milliseconds(1))
                }
            }
            guard let dict = raw as? [String: Any] else {
                throw AgentBridgeError.javaScriptFailed("Failed while waiting for selector '\(targetSelector)'.")
            }
            if let errorKind = dict["errorKind"] as? String, errorKind == "invalidSelector" {
                throw AgentBridgeError.invalidSelector(targetSelector)
            }
            let matched = (dict["matched"] as? Bool) ?? false
            let elapsedMs = (dict["elapsedMs"] as? Int).map { waited + $0 } ?? timeoutMs
            return WaitForResult(
                mode: .selector,
                matched: matched,
                elapsedMs: elapsedMs,
                selector: targetSelector
            )
        }

        if let milliseconds, milliseconds > 0 {
            let clampedMs = min(milliseconds, 60_000)
            let start = ContinuousClock.now
            try await Task.sleep(for: .milliseconds(clampedMs))
            let elapsed = start.duration(to: .now)
            let elapsedMs = max(
                clampedMs,
                Int(elapsed.components.seconds * 1_000)
                    + Int(elapsed.components.attoseconds / 1_000_000_000_000_000)
            )
            return WaitForResult(
                mode: .delay,
                matched: true,
                elapsedMs: elapsedMs,
                selector: nil
            )
        }

        throw AgentBridgeError.invalidWaitArguments
    }

    // MARK: - Isolated Reply Handling

    fileprivate func handleIsolatedMessage(
        body: Any,
        isMainFrame: Bool
    ) async -> (Any?, String?) {
        guard isMainFrame else {
            return (nil, "Messages from subframes are not permitted.")
        }
        guard let payload = body as? [String: Any] else {
            return (nil, "Expected an object message payload.")
        }
        let action = (payload["action"] as? String) ?? ""
        switch action {
        case "ping":
            var reply: [String: Any] = [
                "ok": true,
                "world": Self.isolatedWorldName
            ]
            if let echo = payload["echo"] {
                reply["echo"] = echo
            }
            return (reply, nil)
        case "pageInfo":
            let meta = await currentPageMetadata()
            return (["url": meta.url, "title": meta.title], nil)
        case "files":
            return await handleFilesMessage(payload)
        case "fetch":
            return await handleFetchMessage(payload)
        default:
            if let replyRouter {
                do {
                    let value = try await replyRouter(payload)
                    return (value ?? NSNull(), nil)
                } catch {
                    return (nil, error.localizedDescription)
                }
            }
            return (nil, "Unsupported isolated bridge action '\(action)'.")
        }
    }

    /// `wukong.fetch(url)` from an isolated `run_js` call.
    private func handleFetchMessage(_ payload: [String: Any]) async -> (Any?, String?) {
        guard let token = payload["token"] as? String, activeCallTokens.contains(token) else {
            return (nil, "wukong.fetch is only available inside the Agent's run_js.")
        }
        guard let fetchHandler else {
            return (nil, "wukong.fetch is unavailable.")
        }
        guard let url = payload["url"] as? String else {
            return (nil, "wukong.fetch needs a URL.")
        }
        do {
            return (try await fetchHandler(url), nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    /// `wukong.files.write` / `append` from an isolated `run_js` call.
    private func handleFilesMessage(_ payload: [String: Any]) async -> (Any?, String?) {
        guard let token = payload["token"] as? String, activeCallTokens.contains(token) else {
            return (nil, "wukong.files is only available inside the Agent's run_js.")
        }
        guard let workspace else {
            return (nil, "The workspace is unavailable.")
        }
        let op = (payload["op"] as? String) ?? ""
        guard op == "write" || op == "append" else {
            return (nil, "Unsupported wukong.files operation '\(op)'.")
        }
        guard let path = payload["path"] as? String, let text = payload["text"] as? String else {
            return (nil, "wukong.files.\(op) needs a path and text.")
        }
        do {
            let written = try await workspace.write(path: path, content: text, append: op == "append")
            return (["path": written.path, "bytes_written": written.bytesWritten, "size": written.size], nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    // MARK: - Low-level cancellable / timed callAsyncJavaScript

    /// A short read or scroll: nil after 2 s while the page's JavaScript is stuck.
    private func evaluate(_ script: String, in webView: WKWebView, world: WKContentWorld) async -> Any? {
        await webView.bounded(.seconds(2)) {
            webView.evaluateJavaScript(script, in: nil, in: world, completionHandler: $0)
        }
    }

    /// `endsWithPage`: throws `pageReplaced` when another document takes the place of the one that runs the call. WebKit
    /// may keep the old one for Back and then never ends its calls (`documentCommitted`); a later answer is dropped.
    func callAsyncJS(
        script: String,
        arguments: [String: Any],
        world: WKContentWorld,
        timeout: TimeInterval,
        endsWithPage: Bool = false
    ) async throws -> Any? {
        try Task.checkCancellation()
        guard let webView else {
            throw AgentBridgeError.webViewUnavailable
        }
        var script = script, arguments = arguments
        let call = UUID().uuidString
        defer { pageCalls[call] = nil }
        if endsWithPage {
            // The document that runs the call holds its mark. Nothing before `script` on its first line but this, so an
            // error still names the right line.
            arguments["__wukongCall"] = call
            script = "const __wukongMark = Symbol.for(__wukongCall); "
                + "Object.defineProperty(globalThis, __wukongMark, { value: true, configurable: true }); "
                + "try { return await (async () => { \(script)\n})(); } finally { delete globalThis[__wukongMark]; }"
        }

        let box = ContinuationBox()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Any?, Error>) in
                box.install(continuation)
                if endsWithPage { pageCalls[call] = (world, { box.resume(throwing: AgentBridgeError.pageReplaced) }) }

                let timeoutTask = Task { @MainActor in
                    let milliseconds = max(1, Int((timeout * 1_000).rounded()))
                    try? await Task.sleep(for: .milliseconds(milliseconds) / WKWebView.boundedLimitDivisor)
                    guard !Task.isCancelled else { return }
                    box.resume(throwing: AgentBridgeError.timedOut(seconds: timeout))
                }
                box.timeoutTask = timeoutTask

                webView.callAsyncJavaScript(
                    script,
                    arguments: arguments,
                    in: nil,
                    in: world
                ) { result in
                    switch result {
                    case .success(let value):
                        box.resume(returning: value)
                    case .failure(let error):
                        box.resume(throwing: AgentBridgeError.javaScriptFailed(Self.extractJSErrorMessage(error)))
                    }
                }
            }
        } onCancel: {
            box.cancelImmediately()
        }
    }

    private nonisolated static func extractJSErrorMessage(_ error: Error) -> String {
        let nsError = error as NSError
        if let exceptionMessage = nsError.userInfo["WKJavaScriptExceptionMessage"] as? String,
           !exceptionMessage.isEmpty {
            if let line = nsError.userInfo["WKJavaScriptExceptionLineNumber"] as? Int, line > 0 {
                return "JavaScript error (line \(line)): \(exceptionMessage)"
            }
            return exceptionMessage
        }
        return error.localizedDescription
    }
}

// MARK: - Continuation Box & Weak Script Reply Handler

private final class ContinuationBox: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Any?, Error>?
    private var pendingOutcome: Result<Any?, Error>?
    var timeoutTask: Task<Void, Never>?

    func install(_ continuation: CheckedContinuation<Any?, Error>) {
        lock.lock()
        if let pendingOutcome {
            self.pendingOutcome = nil
            let task = timeoutTask
            timeoutTask = nil
            lock.unlock()
            task?.cancel()
            continuation.resume(with: pendingOutcome)
            return
        }
        self.continuation = continuation
        lock.unlock()
    }

    func resume(returning value: Any?) {
        finish(.success(value))
    }

    func resume(throwing error: Error) {
        finish(.failure(error))
    }

    func cancelImmediately() {
        finish(.failure(CancellationError()))
    }

    private func finish(_ result: Result<Any?, Error>) {
        lock.lock()
        let task = timeoutTask
        timeoutTask = nil
        if let continuation {
            self.continuation = nil
            lock.unlock()
            task?.cancel()
            continuation.resume(with: result)
            return
        }
        if pendingOutcome == nil {
            pendingOutcome = result
        }
        lock.unlock()
        task?.cancel()
    }
}

/// Weak wrapper so `WKUserContentController` does not retain `AgentBridge`.
@MainActor
private final class AgentReplyMessageHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var bridge: AgentBridge?

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard let bridge else {
            replyHandler(nil, "Agent bridge is no longer attached.")
            return
        }
        let body = message.body
        let isMainFrame = message.frameInfo.isMainFrame
        Task { @MainActor in
            let (reply, errorMessage) = await bridge.handleIsolatedMessage(
                body: body,
                isMainFrame: isMainFrame
            )
            replyHandler(reply, errorMessage)
        }
    }
}

// MARK: - Injected JavaScript Helpers

extension AgentBridge {
    /// Defined inside each isolated `run_js` call only. `__wukongCallToken` is a
    /// `callAsyncJavaScript` argument, so it never exists outside that call.
    fileprivate static let helpersScript = """
        const wukong = (() => {
          const handler = window.webkit.messageHandlers.wukongAgent;
          const token = __wukongCallToken;
          const files = (op) => (path, text) => handler.postMessage({
            action: "files", op, token, path: String(path), text: String(text)
          });
          const fetchText = (url) => handler.postMessage({ action: "fetch", token, url: String(url) });
          return Object.freeze({
            files: Object.freeze({ write: files("write"), append: files("append") }),
            fetch: fetchText
          });
        })();
        """

    fileprivate static func wrappedExecutionScript(
        userBody: String,
        withHelpers: Bool = false,
        redactDocumentCookie: Bool = false,
        wrapCookiePrototype: Bool = true
    ) -> String {
        let cookieGuardSetup: String
        let cookieGuardTeardown: String
        if redactDocumentCookie {
            cookieGuardSetup = """
            const __wukongRedactCookieString = (raw) => {
              if (typeof raw !== "string" || !raw) return "";
              return raw.split(";").map((part) => {
                const trimmed = part.trim();
                if (!trimmed) return "";
                const eq = trimmed.indexOf("=");
                if (eq === -1) return trimmed;
                const val = trimmed.slice(eq + 1);
                return val.length > 0 ? trimmed.slice(0, eq) + "=\(CookieScrubber.marker)" : trimmed;
              }).filter(Boolean).join("; ");
            };
            const __wukongCookieProto = (typeof Document !== "undefined" && Document.prototype) ? Document.prototype : null;
            const __wukongCookieDesc = __wukongCookieProto ? Object.getOwnPropertyDescriptor(__wukongCookieProto, "cookie") : null;
            const __wukongWrapProto = \(wrapCookiePrototype ? "true" : "false");
            const __wukongHadOwnCookie = typeof document !== "undefined" && Object.prototype.hasOwnProperty.call(document, "cookie");
            const __wukongOwnCookieDesc = __wukongHadOwnCookie ? Object.getOwnPropertyDescriptor(document, "cookie") : null;
            let __wukongWrappedCookieTarget = null;
            if (__wukongCookieDesc && typeof __wukongCookieDesc.get === "function") {
              const __wukongTarget = __wukongWrapProto ? __wukongCookieProto : (typeof document !== "undefined" ? document : null);
              if (__wukongTarget) {
                try {
                  Object.defineProperty(__wukongTarget, "cookie", {
                    configurable: true,
                    enumerable: __wukongCookieDesc.enumerable ?? true,
                    get() {
                      return __wukongRedactCookieString(__wukongCookieDesc.get.call(this));
                    },
                    set(v) {
                      if (typeof __wukongCookieDesc.set === "function") {
                        __wukongCookieDesc.set.call(this, v);
                      }
                    }
                  });
                  __wukongWrappedCookieTarget = __wukongTarget;
                } catch (_) {}
              }
            }
            """
            cookieGuardTeardown = """
              if (__wukongWrappedCookieTarget) {
                try {
                  if (__wukongWrapProto && __wukongCookieDesc) {
                    Object.defineProperty(__wukongCookieProto, "cookie", __wukongCookieDesc);
                  } else if (__wukongHadOwnCookie && __wukongOwnCookieDesc) {
                    Object.defineProperty(document, "cookie", __wukongOwnCookieDesc);
                  } else if (typeof document !== "undefined") {
                    delete document.cookie;
                  }
                } catch (_) {}
              }
            """
        } else {
            cookieGuardSetup = ""
            cookieGuardTeardown = ""
        }
        return """
        \(withHelpers ? helpersScript : "")
        \(cookieGuardSetup)
        const __wukongLogs = [];
        const __wukongFormat = (value) => {
          if (typeof value === "string") return value;
          if (value instanceof Error) return value.stack || value.message || String(value);
          try {
            const encoded = JSON.stringify(value);
            return encoded === undefined ? String(value) : encoded;
          } catch (_) {
            return String(value);
          }
        };
        const __wukongSavedConsole = {};
        for (const level of ["log", "info", "warn", "error", "debug"]) {
          __wukongSavedConsole[level] = console[level];
          console[level] = (...args) => {
            try {
              const prefix = level === "log" ? "" : `[${level}] `;
              __wukongLogs.push(prefix + args.map(__wukongFormat).join(" "));
            } catch (_) {}
            if (typeof __wukongSavedConsole[level] === "function") {
              __wukongSavedConsole[level].apply(console, args);
            }
          };
        }
        const __wukongSerialize = (val) => {
          if (val === undefined) return null;
          try {
            const seen = new WeakSet();
            return JSON.stringify(val, (_key, item) => {
              if (typeof item === "bigint") return item.toString();
              if (typeof item === "object" && item !== null) {
                if (seen.has(item)) return "[Circular]";
                seen.add(item);
                if (typeof Element !== "undefined" && item instanceof Element) {
                  return {
                    tag: item.tagName.toLowerCase(),
                    id: item.id || undefined,
                    className: typeof item.className === "string" && item.className ? item.className : undefined,
                    text: (item.textContent || "").trim().slice(0, 200)
                  };
                }
              }
              return item;
            });
          } catch (_) {
            return JSON.stringify(String(val));
          }
        };
        try {
          const __wukongResult = await (async () => {
        \(userBody)
          })();
          return JSON.stringify({
            ok: true,
            valueJSON: __wukongSerialize(__wukongResult),
            console: __wukongLogs
          });
        } catch (err) {
          const message = err instanceof Error
            ? (err.name && err.message && !err.message.startsWith(err.name)
                ? `${err.name}: ${err.message}`
                : (err.message || String(err)))
            : String(err);
          return JSON.stringify({
            ok: false,
            error: message,
            console: __wukongLogs
          });
        } finally {
        \(cookieGuardTeardown)
          for (const level of Object.keys(__wukongSavedConsole)) {
            console[level] = __wukongSavedConsole[level];
          }
        }
        """
    }

    fileprivate static let injectCSSScript = """
    try {
      const store = (window.__wukongStyleSheets ||= new Map());
      let sheet = store.get(sheetId);
      if (!sheet) {
        sheet = new CSSStyleSheet();
        store.set(sheetId, sheet);
      }
      sheet.replaceSync(css);

      const managedSheets = Array.from(store.values());
      const applyToRoot = (root) => {
        if (!root || !("adoptedStyleSheets" in root)) return 0;
        const existing = Array.from(root.adoptedStyleSheets || []);
        const retained = existing.filter((candidate) => !managedSheets.includes(candidate));
        root.adoptedStyleSheets = retained.concat(managedSheets);
        return 1;
      };

      let appliedRootCount = applyToRoot(document);
      const walkShadows = (node) => {
        if (!node || typeof node.querySelectorAll !== "function") return;
        for (const el of node.querySelectorAll("*")) {
          if (el.shadowRoot) {
            appliedRootCount += applyToRoot(el.shadowRoot);
            walkShadows(el.shadowRoot);
          }
        }
      };
      walkShadows(document.documentElement);
      return { sheetId, appliedRootCount };
    } catch (err) {
      return { error: err instanceof Error ? (err.message || String(err)) : String(err) };
    }
    """

    fileprivate static let waitForSelectorScript = """
    try {
      if (document.querySelector(selector)) {
        return { matched: true, elapsedMs: 0 };
      }
    } catch (_) {
      return { errorKind: "invalidSelector" };
    }

    const startedAt = performance.now();
    return await new Promise((resolve) => {
      let settled = false;
      let observer = null;
      let intervalId = null;
      let timeoutId = null;

      const finish = (matched) => {
        if (settled) return;
        settled = true;
        if (observer) observer.disconnect();
        if (intervalId !== null) clearInterval(intervalId);
        if (timeoutId !== null) clearTimeout(timeoutId);
        resolve({
          matched,
          elapsedMs: Math.max(0, Math.round(performance.now() - startedAt))
        });
      };

      const check = () => {
        try {
          if (document.querySelector(selector)) {
            finish(true);
          }
        } catch (_) {
          finish(false);
        }
      };

      const root = document.documentElement || document;
      if (root) {
        observer = new MutationObserver(check);
        observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true
        });
      }
      intervalId = setInterval(check, 50);
      timeoutId = setTimeout(() => finish(false), timeoutMs);
      check();
    });
    """

    fileprivate static let readPageScript = """
    let root = document.documentElement || document.body;
    if (typeof selector === "string" && selector.length > 0) {
      try {
        root = document.querySelector(selector);
      } catch (_) {
        return { errorKind: "invalidSelector" };
      }
      if (!root) {
        return { errorKind: "notFound" };
      }
    }
    if (!root) {
      return { content: "" };
    }

    if (mode === "html") {
      return { content: root.outerHTML || "" };
    }

    if (mode === "text") {
      const textRoot = (root === document.documentElement && document.body) ? document.body : root;
      let text = (typeof textRoot.innerText === "string" ? textRoot.innerText : textRoot.textContent) || "";
      if (!text.trim() && window.innerWidth === 0 && window.innerHeight === 0) {
        const clone = textRoot.cloneNode(true);
        for (const el of clone.querySelectorAll("script,style,noscript,template,head")) {
          el.remove();
        }
        text = clone.textContent || "";
      }
      return { content: text.replace(/\\n{3,}/g, "\\n\\n").trim() };
    }

    const IGNORED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD"]);
    const LANDMARK_TAGS = new Set(["HEADER", "NAV", "MAIN", "ARTICLE", "SECTION", "ASIDE", "FOOTER", "FORM", "DIALOG"]);
    const LANDMARK_ROLES = new Set(["banner", "navigation", "main", "complementary", "contentinfo", "search", "region", "dialog", "form"]);
    const INTERACTIVE_ROLES = new Set(["button", "link", "tab", "checkbox", "radio", "switch", "menuitem", "option", "combobox", "textbox", "searchbox"]);

    const collapse = (text, cap = 220) => {
      const normalized = String(text || "").replace(/\\s+/g, " ").trim();
      if (normalized.length <= cap) return normalized;
      return normalized.slice(0, cap) + "…";
    };

    const escapeAttr = (val) => String(val).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');

    const isNoisyToken = (token) => {
      if (!token || token.length > 40) return true;
      if (/^(css|sc|jsx|svelte|tw|emotion|styles?)[-_][a-zA-Z0-9_-]{4,}$/.test(token)) return true;
      if (/^_[a-zA-Z0-9_-]{5,}$/.test(token)) return true;
      if (/[A-Z].*[0-9]|[0-9].*[A-Z]/.test(token) && token.length >= 7) return true;
      if (/^[a-f0-9]{7,}$/i.test(token)) return true;
      return false;
    };

    const stableSelector = (el) => {
      if (!el || el.nodeType !== 1) return "";
      const tag = el.tagName.toLowerCase();
      if (el.id && el.id.length <= 64 && !/^:[a-z0-9]+:$/i.test(el.id)) {
        if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(el.id)) {
          return `#${el.id}`;
        }
        return `${tag}[id="${escapeAttr(el.id)}"]`;
      }
      for (const attr of ["data-testid", "data-test", "data-qa", "data-cy"]) {
        const val = el.getAttribute(attr);
        if (val && val.length <= 64) {
          return `${tag}[${attr}="${escapeAttr(val)}"]`;
        }
      }
      const nameAttr = el.getAttribute("name");
      if (nameAttr && nameAttr.length <= 64) {
        return `${tag}[name="${escapeAttr(nameAttr)}"]`;
      }
      const ariaLabel = el.getAttribute("aria-label");
      if (ariaLabel && ariaLabel.length <= 48) {
        return `${tag}[aria-label="${escapeAttr(ariaLabel)}"]`;
      }
      const role = el.getAttribute("role");
      if (typeof el.className === "string" && el.className.trim()) {
        const cleanClasses = el.className
          .trim()
          .split(/\\s+/)
          .filter((cls) => /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(cls) && !isNoisyToken(cls))
          .slice(0, 2);
        if (cleanClasses.length > 0) {
          const base = `${tag}.${cleanClasses.join(".")}`;
          if (el.parentElement) {
            const matches = Array.from(el.parentElement.children).filter((sib) => sib.tagName === el.tagName);
            if (matches.length > 1) {
              const idx = matches.indexOf(el) + 1;
              try {
                if (document.querySelectorAll(base).length > 1) {
                  return `${base}:nth-of-type(${idx})`;
                }
              } catch (_) {}
            }
          }
          return base;
        }
      }
      if (role && role.length <= 32) {
        return `${tag}[role="${escapeAttr(role)}"]`;
      }
      if (el.parentElement) {
        const sameTag = Array.from(el.parentElement.children).filter((sib) => sib.tagName === el.tagName);
        if (sameTag.length > 1) {
          return `${tag}:nth-of-type(${sameTag.indexOf(el) + 1})`;
        }
      }
      return tag;
    };

    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (IGNORED_TAGS.has(el.tagName)) return false;
      if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
      const style = window.getComputedStyle(el);
      if (!style) return true;
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
        return false;
      }
      if (parseFloat(style.opacity || "1") === 0) {
        return false;
      }
      return true;
    };

    const directText = (el) => {
      let parts = [];
      for (const child of el.childNodes) {
        if (child.nodeType === 3) {
          const t = child.nodeValue.replace(/\\s+/g, " ").trim();
          if (t) parts.push(t);
        }
      }
      return parts.join(" ");
    };

    const lines = [];
    lines.push(`Page: ${collapse(document.title || "(untitled)", 160)}`);
    lines.push(`URL: ${window.location.href || ""}`);
    const docHeight = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    lines.push(`Viewport: ${window.innerWidth}x${window.innerHeight} (scrollY=${Math.round(window.scrollY)}/${docHeight})`);
    if (typeof selector === "string" && selector.length > 0) {
      lines.push(`Scope: ${selector}`);
    }
    lines.push("---");

    let charCount = lines.join("\\n").length;
    let truncatedInternally = false;

    const emit = (depth, line) => {
      if (truncatedInternally) return false;
      const indent = "  ".repeat(Math.min(depth, 6));
      const formatted = indent + line;
      if (charCount + formatted.length + 1 > structureBudget) {
        truncatedInternally = true;
        return false;
      }
      lines.push(formatted);
      charCount += formatted.length + 1;
      return true;
    };

    \(AgentBridge.sensitiveFieldScript)

    const describeControl = (el) => {
      const tag = el.tagName.toLowerCase();
      const sel = stableSelector(el);
      const role = el.getAttribute("role");
      const type = (el.getAttribute("type") || "").toLowerCase();
      const sensitive = isSensitiveField(el);
      const label = collapse(
        el.getAttribute("aria-label")
          || (el.labels && el.labels.length ? Array.from(el.labels).map((l) => l.textContent).join(" ") : "")
          || el.getAttribute("placeholder")
          || (sensitive ? "" : el.innerText || el.textContent)
          || "",
        120
      );
      const flags = [];
      if (type) flags.push(`type=${type}`);
      if (role && role !== tag) flags.push(`role=${role}`);
      if (el.disabled || el.getAttribute("aria-disabled") === "true") flags.push("disabled");
      if (el.checked || el.getAttribute("aria-checked") === "true") flags.push("checked");
      if (el.required) flags.push("required");

      if (tag === "input" || tag === "textarea" || tag === "select") {
        if (typeof el.value === "string" && el.value.length > 0) {
          flags.push(sensitive ? "value=[masked]" : `value="${collapse(el.value, 80)}"`);
        }
      }
      const meta = flags.length ? ` (${flags.join(", ")})` : "";
      const textPart = label ? ` "${label}"` : "";
      return `[control ${sel}]${meta}${textPart}`;
    };

    const walk = (el, depth) => {
      if (truncatedInternally || !isVisible(el)) return;
      const tag = el.tagName;
      const lower = tag.toLowerCase();
      const role = (el.getAttribute("role") || "").toLowerCase();

      if (/^H[1-6]$/.test(tag)) {
        const text = collapse(el.innerText || el.textContent || "", 180);
        if (text) emit(depth, `[${lower} ${stableSelector(el)}] ${text}`);
        return;
      }

      if (tag === "A" && el.hasAttribute("href")) {
        const rawHref = el.getAttribute("href") || "";
        const text = collapse(el.innerText || el.textContent || el.getAttribute("aria-label") || "", 140);
        const sel = stableSelector(el);
        emit(depth, `[link ${sel}] "${text || rawHref}" -> ${collapse(rawHref, 160)}`);
        return;
      }

      if (
        tag === "BUTTON"
        || tag === "INPUT"
        || tag === "TEXTAREA"
        || tag === "SELECT"
        || tag === "SUMMARY"
        || INTERACTIVE_ROLES.has(role)
        || (el.getAttribute("contenteditable") !== null && el.getAttribute("contenteditable") !== "false")
      ) {
        emit(depth, describeControl(el));
        return;
      }

      if (tag === "IMG") {
        const alt = collapse(el.getAttribute("alt") || "", 120);
        if (alt) emit(depth, `[img ${stableSelector(el)}] alt="${alt}"`);
        return;
      }

      const isLandmark = LANDMARK_TAGS.has(tag) || LANDMARK_ROLES.has(role);
      let nextDepth = depth;
      if (isLandmark) {
        const label = collapse(el.getAttribute("aria-label") || "", 80);
        const roleNote = role && !LANDMARK_TAGS.has(tag) ? ` role=${role}` : "";
        const labelNote = label ? ` "${label}"` : "";
        if (!emit(depth, `[${lower} ${stableSelector(el)}${roleNote}]${labelNote}`)) return;
        nextDepth = depth + 1;
      } else if (tag === "LI" || tag === "TR" || tag === "ARTICLE") {
        nextDepth = depth + 1;
      }

      const ownText = directText(el);
      if (ownText && el !== document.documentElement && el !== document.body) {
        emit(nextDepth, `[text ${stableSelector(el)}] ${collapse(ownText, 240)}`);
      }

      for (const child of el.children) {
        if (truncatedInternally) break;
        walk(child, nextDepth);
      }
    };

    const startNode = (root === document.documentElement && document.body) ? document.body : root;
    walk(startNode, 0);
    if (truncatedInternally) {
      lines.push("...[structure summary condensed to fit budget; pass selector or mode='text'/'html' for deeper detail]");
    }
    return { content: lines.join("\\n") };
    """

    private static let pageLinksScript = #"""
    const maxLinks = (typeof limit === "number" && limit > 0) ? limit : 40;
    const collapse = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const IGNORED = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD"]);
    const isRendered = (el, rect) => {
      if (!(rect.width > 0 && rect.height > 0)) return false;
      const elStyle = window.getComputedStyle(el);
      if (elStyle && (elStyle.visibility === "hidden" || elStyle.visibility === "collapse" || elStyle.clip === "rect(0px, 0px, 0px, 0px)")) return false;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (IGNORED.has(cur.tagName) || cur.hidden || cur.hasAttribute("inert") || cur.getAttribute("aria-hidden") === "true") return false;
        if (cur.tagName === "DETAILS" && !cur.open && !(cur.querySelector(":scope > summary") || { contains: () => false }).contains(el)) return false;
        const st = cur === el ? elStyle : window.getComputedStyle(cur);
        if (!st) continue;
        if (st.display === "none" || parseFloat(st.opacity || "1") === 0) return false;
        if (cur !== el && cur !== document.body && cur !== document.documentElement) {
          const ox = st.overflowX || st.overflow || "", oy = st.overflowY || st.overflow || "";
          if ((ox === "hidden" || ox === "clip" || oy === "hidden" || oy === "clip")) {
            const cr = cur.getBoundingClientRect();
            if (cr.width <= 0 || cr.height <= 0) return false;
          }
        }
      }
      return true;
    };
    const labelFor = (el) => {
      const primary = collapse(el.innerText);
      if (primary) return { text: primary, fallback: false };
      for (const val of [el.getAttribute("aria-label"), el.getAttribute("title")]) {
        const clean = collapse(val);
        if (clean) return { text: clean, fallback: true };
      }
      const labelledBy = collapse(el.getAttribute("aria-labelledby"));
      if (labelledBy) {
        const joined = collapse(labelledBy.split(/\s+/).map((id) => (document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || "")).join(" "));
        if (joined) return { text: joined, fallback: true };
      }
      const alt = collapse(el.querySelector("img[alt]")?.getAttribute("alt"));
      return alt ? { text: alt, fallback: true } : null;
    };
    const vw = window.innerWidth || 0, vh = window.innerHeight || 0, raw = [], anchors = document.querySelectorAll("a[href]");
    for (let i = 0; i < anchors.length; i++) {
      const el = anchors[i], rawHref = (el.getAttribute("href") || "").trim();
      if (el.tagName?.toUpperCase() !== "A" || (el.getAttribute("role") || "").toLowerCase() === "button" || el.closest("button") || !rawHref || rawHref === "#") continue;
      let resolved;
      try { resolved = new URL(rawHref, document.baseURI); } catch (_) { continue; }
      if ((resolved.protocol !== "http:" && resolved.protocol !== "https:") || !resolved.hostname) continue;
      const rect = el.getBoundingClientRect();
      if (!isRendered(el, rect)) continue;
      const label = labelFor(el);
      if (!label?.text) continue;
      const inViewport = vw > 0 && vh > 0 && rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
      raw.push({ text: label.text.slice(0, 160), fallback: label.fallback, href: resolved.href, inViewport, top: rect.top, left: rect.left, index: i });
    }
    raw.sort((a, b) => a.inViewport !== b.inViewport ? (a.inViewport ? -1 : 1)
      : (a.inViewport && Math.abs(a.top - b.top) > 1 ? a.top - b.top
      : (a.inViewport && Math.abs(a.left - b.left) > 1 ? a.left - b.left : a.index - b.index)));
    const byHref = new Map(), merged = [];
    for (const item of raw) {
      const existing = byHref.get(item.href);
      if (existing) { if (existing.fallback && !item.fallback) { existing.text = item.text; existing.fallback = false; } continue; }
      const entry = { text: item.text, href: item.href, inViewport: item.inViewport, fallback: item.fallback };
      byHref.set(item.href, entry);
      merged.push(entry);
    }
    return merged.slice(0, maxLinks).map(({ text, href, inViewport }) => ({ text, href, inViewport }));
    """#

    private static let readablePageTextScript = #"""
    const limit = (typeof maxLength === "number" && maxLength > 0) ? maxLength : 120000;
    if (!document.body) return "";
    const IGNORED = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "SVG", "CANVAS", "IFRAME", "AUDIO", "VIDEO", "OBJECT", "EMBED", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
    const BLOCKS = new Set(["ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DETAILS", "DIALOG", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "SUMMARY", "TABLE", "TBODY", "THEAD", "TFOOT", "TR", "UL"]);
    const PARAS = new Set(["ARTICLE", "BLOCKQUOTE", "FIGCAPTION", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "P", "PRE", "SECTION"]);
    const CHROME_ROLES = new Set(["navigation", "complementary", "contentinfo", "search", "dialog", "alertdialog"]);
    const isShown = (el) => {
      if (!el || el.nodeType !== 1 || IGNORED.has(el.tagName)) return false;
      if (el.hidden || el.hasAttribute("inert") || el.getAttribute("aria-hidden") === "true") return false;
      const st = window.getComputedStyle(el);
      if (!st) return true;
      return st.display !== "none" && st.visibility !== "hidden" && st.visibility !== "collapse" && parseFloat(st.opacity || "1") !== 0;
    };
    const isVisibleTree = (el) => {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (!isShown(cur)) return false;
        if (cur.tagName === "DETAILS" && !cur.open && cur !== el && !(cur.querySelector(":scope > summary") || { contains: () => false }).contains(el)) return false;
      }
      return true;
    };
    const isChrome = (el, root) => {
      if (el === root || el.querySelector("main, article")) return false;
      const tag = el.tagName, role = (el.getAttribute("role") || "").toLowerCase();
      if (tag === "NAV" || tag === "ASIDE" || tag === "DIALOG" || CHROME_ROLES.has(role)) return true;
      const inArticle = Boolean(el.parentElement && el.parentElement.closest("article"));
      if (tag === "FOOTER" && !inArticle) return true;
      if ((tag === "HEADER" || role === "banner") && !inArticle && !el.querySelector("h1")) return true;
      return false;
    };
    const extract = (root, skipChrome) => {
      if (!root || !isVisibleTree(root)) return "";
      let out = "";
      const pushBreak = (double) => {
        if (!out) return;
        if (double) { if (!out.endsWith("\n\n")) out += out.endsWith("\n") ? "\n" : "\n\n"; }
        else if (!out.endsWith("\n")) out += "\n";
      };
      const walk = (node) => {
        if (out.length >= limit + 4096) return;
        if (node.nodeType === 3) {
          const t = node.nodeValue.replace(/[\t\r\n ]+/g, " ");
          if (t.trim() || (t === " " && out && !/[\s]$/.test(out))) out += t;
          return;
        }
        if (node.nodeType !== 1 || !isShown(node) || (skipChrome && isChrome(node, root))) return;
        const tag = node.tagName;
        if (tag === "BR") { pushBreak(false); return; }
        const disp = window.getComputedStyle(node)?.display || "";
        const isBlock = BLOCKS.has(tag) || disp === "block" || disp === "flex" || disp === "grid" || disp === "list-item" || disp === "table" || disp === "table-row";
        const isPara = PARAS.has(tag);
        if (isBlock) pushBreak(isPara);
        if (tag === "DETAILS" && !node.open) {
          const sum = node.querySelector(":scope > summary");
          if (sum) walk(sum);
        } else {
          for (const child of node.childNodes) walk(child);
        }
        if (tag === "TD" || tag === "TH") { if (out && !/[\s]$/.test(out)) out += " "; }
        else if (isBlock) pushBreak(isPara);
      };
      walk(root);
      const cleaned = out.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
      return cleaned.length > limit ? cleaned.slice(0, limit) : cleaned;
    };
    const bodyText = extract(document.body, true);
    const mains = Array.from(document.querySelectorAll("main, [role='main']")).filter((el) => isVisibleTree(el) && !el.parentElement?.closest("main, [role='main']"));
    const mainRoot = mains.length === 1 ? mains[0] : document.body;
    const mainText = mainRoot === document.body ? bodyText : extract(mainRoot, true);
    const useMain = mainRoot !== document.body && (mainText.length >= 120 || mainText.length >= bodyText.length * 0.4);
    const scope = useMain ? mainRoot : document.body;
    const scopeText = useMain ? mainText : bodyText;
    const articles = Array.from(scope.querySelectorAll("article")).filter((el) => isVisibleTree(el) && !el.parentElement?.closest("article") && !el.closest("nav, aside, footer, dialog"));
    if (articles.length === 1) {
      const artText = extract(articles[0], true);
      if (artText && (artText.length >= 80 || artText.length >= scopeText.length * 0.25)) return artText;
    }
    return scopeText || extract(document.body, false);
    """#
}
