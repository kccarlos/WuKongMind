import ObjectiveC
import WebKit
import XCTest
@testable import WukongMind

/// Every web view a test creates is unloaded when the test ends, and a test whose web view is still alive
/// afterwards is named in the log. A web view that outlives its test keeps a WebContent process until the
/// whole run ends (the unit suite once ended with 73 of them, 7.7 GB). XCTest keeps test-case instances
/// and WebKit keeps a page it is still working on, so each test cannot be trusted to unload its own.
/// Loaded as the test bundle's principal class (NSPrincipalClass in the generated Info.plist).
@objc(WebViewTeardown)
final class WebViewTeardown: NSObject, XCTestObservation {
    private struct Tracked {
        weak var view: WKWebView?
        let test: String
    }

    private static let lock = NSLock()
    private static var tracked: [Tracked] = []
    private static var current = "outside a test"
    private static var kept: Set<ObjectIdentifier> = []

    /// A web view a test class deliberately shares between its tests (and unloads itself when the class ends):
    /// it stays loaded between tests until `unkeep`.
    static func keep(_ view: WKWebView) { lock.withLock { _ = kept.insert(ObjectIdentifier(view)) } }
    static func unkeep(_ view: WKWebView) { lock.withLock { _ = kept.remove(ObjectIdentifier(view)) } }

    override init() {
        super.init()
        let designated = NSSelectorFromString("initWithFrame:configuration:")
        if let original = class_getInstanceMethod(WKWebView.self, designated),
           let tracking = class_getInstanceMethod(WKWebView.self, #selector(WKWebView.trackedInit(frame:configuration:))) {
            method_exchangeImplementations(original, tracking)
        }
        XCTestObservationCenter.shared.addTestObserver(self)
    }

    fileprivate static func track(_ view: WKWebView) {
        lock.lock(); defer { lock.unlock() }
        tracked.append(Tracked(view: view, test: current))
    }

    func testCaseWillStart(_ testCase: XCTestCase) {
        let live = Self.lock.withLock { () -> Int in
            Self.current = testCase.name
            Self.tracked.removeAll { $0.view == nil }  // the list stays as long as the live views, not the whole run
            return Self.tracked.count
        }
        FileHandle.standardError.write(Data("WEBVIEW-LIVE-AT-START \(live) \(testCase.name)\n".utf8))
    }

    /// Runs after the test's tearDown and its teardown blocks.
    func testCaseDidFinish(_ testCase: XCTestCase) {
        let views: [WKWebView] = Self.lock.withLock { Self.tracked.compactMap(\.view).filter { !Self.kept.contains(ObjectIdentifier($0)) } }
        let unload: @MainActor () -> Void = {
            for view in views {
                if let browser = view.navigationDelegate as? ForumBrowserModel {
                    browser.unloadWebView()
                } else {
                    // Not a browser model's view: stop it and cut its delegates. Whoever created it still owns it,
                    // so it is freed only when that owner lets go (a test that keeps one is named at bundle end).
                    view.stopLoading()
                    view.navigationDelegate = nil
                    view.uiDelegate = nil
                    view.scrollView.delegate = nil
                }
                view.removeFromSuperview()
            }
        }
        if Thread.isMainThread { MainActor.assumeIsolated(unload) } else { DispatchQueue.main.sync { MainActor.assumeIsolated(unload) } }
    }

    func testBundleDidFinish(_ testBundle: Bundle) {
        let outlived = Self.lock.withLock { Self.tracked.filter { $0.view != nil }.map(\.test) }
        let counts = Dictionary(outlived.map { ($0, 1) }, uniquingKeysWith: +)
        for (test, count) in counts.sorted(by: { $0.key < $1.key }) {
            FileHandle.standardError.write(Data("WEBVIEW-OUTLIVED-TEST \(count) \(test)\n".utf8))
        }
        FileHandle.standardError.write(Data("WEBVIEW-OUTLIVED-TOTAL \(outlived.count)\n".utf8))
    }
}

extension WKWebView {
    @objc fileprivate func trackedInit(frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        let view = trackedInit(frame: frame, configuration: configuration)  // the original, after the exchange
        WebViewTeardown.track(view)
        return view
    }
}
