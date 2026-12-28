import SwiftUI
import UIKit
import WebKit
import XCTest
@testable import WukongMind

/// The page zooms to and from its card in the tab overview as one picture: nothing on it moves against the rest.
@MainActor
final class TabOverviewZoomTests: XCTestCase {
    /// Reads, on every display frame, where the page's bottom edge and the bar stand from the page's top, in the page's own points.
    private final class Reader: NSObject {
        struct Frame {
            var scale: CGFloat
            var pageBottom: CGFloat
            /// Nil while the bar is a pill, which has no UIKit view.
            var bar: CGFloat?
        }

        private(set) var frames: [Frame] = []
        /// How many display frames in a row showed the same picture.
        private(set) var stillFrames = 0
        private let window: UIWindow
        private var link: CADisplayLink?

        init(window: UIWindow) { self.window = window }

        func start() {
            link = CADisplayLink(target: self, selector: #selector(tick))
            link?.add(to: .main, forMode: .common)
        }

        func stop() { link?.invalidate() }

        /// Forgets what was seen: the next frame is the first.
        func reset() {
            frames = []
            stillFrames = 0
        }

        /// Every animation has ended with the page at `scale`: ten frames in a row show the same picture.
        func rests(at scale: CGFloat) -> Bool {
            guard stillFrames >= 10, let last = frames.last else { return false }
            return abs(last.scale - scale) < 0.001
        }

        @objc private func tick() {
            guard let frame = now() else { return stillFrames = 0 }
            let same = frames.last.map {
                abs($0.scale - frame.scale) < 0.0001 && abs($0.pageBottom - frame.pageBottom) < 0.01
                    && abs(($0.bar ?? 0) - (frame.bar ?? 0)) < 0.01
            } ?? false
            stillFrames = same ? stillFrames + 1 : 0
            frames.append(frame)
        }

        func now() -> Frame? {
            guard let web = find(WKWebView.self, in: window), web.bounds.width > 0 else { return nil }
            let page = shown(web)
            let scale = page.width / web.bounds.width
            let bar = find(BrowserTabsButton.ControlView.self, in: window).map { (shown($0).midY - page.minY) / scale }
            return Frame(scale: scale, pageBottom: page.height / scale, bar: bar)
        }

        func find<V: UIView>(_ type: V.Type, in view: UIView) -> V? {
            if let hit = view as? V { return hit }
            for sub in view.subviews { if let hit = find(type, in: sub) { return hit } }
            return nil
        }

        /// Through the presentation layers: what is on the screen, not where an animation ends.
        private func shown(_ view: UIView) -> CGRect {
            var layer = view.layer
            var rect = layer.bounds
            while layer !== window.layer, let parent = layer.superlayer {
                rect = (layer.presentation() ?? layer).convert(rect, to: parent.presentation() ?? parent)
                layer = parent
            }
            return rect
        }
    }

    private enum WayOut: CaseIterable { case sameCard, otherCard, done, newTab }

    func testBottomBarKeepsItsPlaceOnThePage() async throws {
        for way in WayOut.allCases { try await check(way, bar: .bottom) }
    }

    func testTopBarKeepsItsPlaceOnThePage() async throws {
        for way in [WayOut.otherCard, .done] { try await check(way, bar: .top) }
    }

    func testSplitLayoutKeepsItsPlaceOnThePage() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "The split layout is the iPad's.")
        for way in WayOut.allCases { try await check(way, bar: .bottom, size: CGSize(width: 1_210, height: 834)) }
    }

    private func check(_ way: WayOut, bar: BrowserBarPosition, size: CGSize? = nil) async throws {
        let name = "\(way), \(bar)"
        let app = DrawerPerformanceTests.makeApp(.init(name: "tab-zoom", runs: 0))
        app.settings.hasCompletedOnboarding = true
        app.acceptTerms()
        app.settings.browserBarPosition = bar
        while app.tabs.tabs.count < 4 { _ = app.tabs.openTab(inFront: false) }
        for tab in app.tabs.tabs {
            tab.browser.simulatePageUpdateForTesting(url: try XCTUnwrap(URL(string: "https://example.com/page")), title: "Page")
        }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        if let size { window.frame = CGRect(origin: .zero, size: size) }
        window.rootViewController = UIHostingController(rootView: ContentView(app: app))
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }
        let reader = Reader(window: window)
        reader.start()
        defer { reader.stop() }
        try await wait { reader.rests(at: 1) && reader.now()?.bar != nil }
        let rest = try XCTUnwrap(reader.now())
        XCTAssertEqual(rest.scale, 1, accuracy: 0.001, name)

        reader.reset()
        app.presentTabOverview(reduceMotion: false)
        // With Reduce Motion on, the page does not zoom.
        let still = UIAccessibility.isReduceMotionEnabled
        try await wait { reader.stillFrames >= 10 && (still || (reader.frames.last?.scale ?? 1) <= 0.501) }
        switch way {
        case .sameCard: app.selectTabFromOverview(id: app.tabs.currentTabID, reduceMotion: false)
        case .otherCard: app.selectTabFromOverview(id: app.tabs.tabs[3].id, reduceMotion: false)
        case .done: app.dismissTabOverview(reduceMotion: false)
        case .newTab: app.openNewTabFromUI(reduceMotion: false)
        }
        try await wait { reader.rests(at: 1) && (way == .newTab || reader.now()?.bar != nil) }
        reader.stop()
        XCTAssertFalse(app.router.isTabOverviewPresented, name)

        XCTAssertGreaterThan(reader.frames.count, 5, name)
        let restBar = try XCTUnwrap(rest.bar)
        let moved = reader.frames.compactMap(\.bar).map { abs($0 - restBar) }.max() ?? 0
        XCTAssertLessThan(moved, 1, "\(name): the bar moved on the page")
        // A new tab opens on Home, which covers its page: that page ends above the home indicator.
        guard way != .newTab else { return }
        XCTAssertEqual(reader.now()?.bar ?? 0, restBar, accuracy: 0.01, name)
        let page = reader.frames.map { abs($0.pageBottom - rest.pageBottom) }.max() ?? 0
        XCTAssertLessThan(page, 1, "\(name): the page's bottom edge moved on the page")
    }

    private func wait(file: StaticString = #filePath, line: UInt = #line, for condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(20)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), file: file, line: line)
    }
}
