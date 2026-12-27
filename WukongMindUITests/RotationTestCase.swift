import UIKit
import XCTest

/// One reading of the screen, real turns, and the rules for the bar, for the rotation tests.
class RotationTestCase: DCUITestCase {
    override var disablesAnimations: Bool { false }

    override func setUpWithError() throws {
        // One launch checks several places: report all of them.
        continueAfterFailure = true
    }

    // MARK: What is on screen

    /// One reading of the accessibility tree: every frame from the same moment.
    struct Look {
        var window: CGRect = .zero
        var page: CGRect = .zero
        var keyboard: CGRect = .zero
        var frames: [String: [CGRect]] = [:]
        var words: [String: String] = [:]
        var posts: [(number: Int, y: CGFloat)] = []

        func frame(_ id: String) -> CGRect { frames[id]?.first ?? .zero }
        func count(_ id: String) -> Int { frames[id]?.count ?? 0 }
        var isLandscape: Bool { window.width > window.height }
        /// A simulator with a hardware keyboard has one below the screen or of no height.
        var showsKeyboard: Bool { keyboard.intersection(window).height > 100 }
        /// The bar's page column: beside the panel in the split layout.
        var column: CGRect { frames["aiPanel"] == nil ? window : page }
        /// The post at the top of what the reader sees.
        var topPost: Int? { posts.filter { $0.y >= page.minY + 40 }.min { $0.y < $1.y }?.number }
        var debug: String { words["browserBarDebugState"] ?? "" }

        func debugValue(_ name: String) -> Double? {
            debug.split(separator: " ").first { $0.hasPrefix(name + "=") }.flatMap { Double($0.dropFirst(name.count + 1)) }
        }
    }

    static let ids: Set<String> = [
        "browserBar", "browserTitle", "forumSwitcher", "browserReload", "aiButton", "browserChromeStrip", "browserBack",
        "browserForward", "browserTabsButton", "aiPanelToggle", "aiPanel", "panelResizeHandle", "addressField", "addressCancel",
        "addressSuggestions", "drawerState", "drawerHeader", "home", "homeBackToPage", "tabOverview", "tabOverviewDone",
        "tabOverviewNewTab", "tabOverviewCard-t1", "browserBarDebugState",
        "voiceBand", "voiceWords", "voiceLine", "voiceTranscript", "addressVoice", "drawerVoiceEnd", "drawerVoiceMute", "wukong",
    ]

    func look(_ app: XCUIApplication) -> Look {
        var seen = Look()
        guard let root = try? app.snapshot() else { return seen }
        func walk(_ node: XCUIElementSnapshot) {
            switch node.elementType {
            case .window where seen.window == .zero: seen.window = node.frame
            case .webView where seen.page == .zero: seen.page = node.frame
            case .keyboard: seen.keyboard = node.frame
            default: break
            }
            if Self.ids.contains(node.identifier) {
                // SwiftUI can give a container's identifier to its only child too: the same place counts once.
                if !(seen.frames[node.identifier] ?? []).contains(node.frame) {
                    seen.frames[node.identifier, default: []].append(node.frame)
                }
                seen.words[node.identifier] = (node.value as? String).flatMap { $0.isEmpty ? nil : $0 } ?? node.label
            }
            if node.label.hasPrefix("Post #"), let number = Int(node.label.dropFirst(6).prefix { $0.isNumber }) {
                seen.posts.append((number, node.frame.minY))
            }
            node.children.forEach(walk)
        }
        walk(root)
        return seen
    }

    /// Waits until two readings in a row agree, and returns that place.
    @discardableResult
    func settled(_ app: XCUIApplication, where ready: (Look) -> Bool = { _ in true }) -> Look {
        var last = look(app)
        _ = wait(timeout: 12) {
            let next = look(app)
            defer { last = next }
            return ready(next) && next.frames == last.frames && next.page == last.page && next.window == last.window && next.keyboard == last.keyboard
        }
        return last
    }

    @discardableResult
    func turn(_ app: XCUIApplication, to orientation: UIDeviceOrientation) -> Look {
        XCUIDevice.shared.orientation = orientation
        return settled(app) { $0.isLandscape == orientation.isLandscape }
    }

    /// Turns the device while `gesture` still has its finger down (the timer fires inside XCTest's own wait).
    func turn(to orientation: UIDeviceOrientation, during gesture: () -> Void) {
        let timer = Timer(timeInterval: 2, repeats: false) { _ in XCUIDevice.shared.orientation = orientation }
        RunLoop.main.add(timer, forMode: .common)
        gesture()
    }

    /// The page's own scroll place, 0 at its top.
    func checkPlace(_ seen: Look, _ offset: Double, _ name: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(seen.debugValue("offsetY") ?? -1, offset, accuracy: 1, "\(name): the page moved.", file: file, line: line)
    }

    /// Every frame in the log and a picture, when a screenshot directory was asked for.
    func note(_ name: String, _ seen: Look) {
        guard ProcessInfo.processInfo.environment["DC_SCREENSHOT_DIR"] != nil else { return }
        func text(_ rect: CGRect) -> String {
            String(format: "(%.0f,%.0f %.0fx%.0f)", rect.minX, rect.minY, rect.width, rect.height)
        }
        var line = "ROT| \(name) | window \(text(seen.window)) page \(text(seen.page)) keyboard \(text(seen.keyboard)) top post \(seen.topPost ?? 0)"
        for id in seen.frames.keys.sorted() where id != "browserBarDebugState" {
            line += " | \(id) " + seen.frames[id]!.map(text).joined(separator: "+")
        }
        print(line + " | " + seen.debug + " | field \(seen.words["addressField"] ?? "-") drawer \(seen.words["drawerState"] ?? "-")")
        // The turn's animation goes on after the frames are final.
        var last = XCUIScreen.main.screenshot().pngRepresentation
        _ = wait(timeout: 3) {
            let next = XCUIScreen.main.screenshot().pngRepresentation
            defer { last = next }
            return next == last
        }
        capture(name)
    }

    // MARK: Rules for the bar

    enum Shape { case full, pill }

    /// One bar, whole on screen, centred on its page column, its buttons inside it side by side.
    func checkBar(_ seen: Look, _ shape: Shape, _ name: String, file: StaticString = #filePath, line: UInt = #line) {
        note(name, seen)
        let isSplit = !isPhone && seen.window.width >= 850
        let id = shape == .full ? "browserBar" : "browserChromeStrip"
        XCTAssertEqual(seen.count(id), 1, "\(name): \(id) shows \(seen.count(id)) times.", file: file, line: line)
        // The full bar's parts stay in the tree, unseen, behind the pill.
        XCTAssertEqual(seen.count("browserChromeStrip"), shape == .full ? 0 : 1, "\(name): the pill.", file: file, line: line)
        let bar = seen.frame(id)
        XCTAssertEqual(bar.midX, seen.column.midX, accuracy: 1.5, "\(name): \(bar) is not centred on \(seen.column).", file: file, line: line)
        XCTAssertTrue(seen.window.contains(bar), "\(name): \(bar) is cut off by \(seen.window).", file: file, line: line)
        if isSplit {
            XCTAssertLessThan(bar.minY, 90, "\(name): the split bar stands at the top.", file: file, line: line)
        } else {
            let gap = seen.window.maxY - bar.maxY
            XCTAssertTrue((7.5...38).contains(gap), "\(name): the bar stands \(gap) pt over the bottom edge.", file: file, line: line)
        }
        guard shape == .full else { return }
        let row = isSplit
            ? ["browserBack", "browserForward", "forumSwitcher", "browserReload", "browserTabsButton", "aiPanelToggle"]
            : ["forumSwitcher", "browserReload", "aiButton"]
        // Not in the row: once the bar has shrunk, the name reports the whole field as its place.
        XCTAssertEqual(seen.count("browserTitle"), 1, "\(name): the address.", file: file, line: line)
        var right = bar.minX - 1
        for button in row {
            XCTAssertEqual(seen.count(button), 1, "\(name): \(button) shows \(seen.count(button)) times.", file: file, line: line)
            let place = seen.frame(button)
            XCTAssertGreaterThanOrEqual(place.minX, right - 1, "\(name): \(button) overlaps its neighbour.", file: file, line: line)
            XCTAssertLessThanOrEqual(place.maxX, bar.maxX + 1, "\(name): \(button) leaves the bar.", file: file, line: line)
            right = place.maxX
        }
        for other in ["aiButton", "aiPanelToggle", "browserBack"] where !row.contains(other) {
            XCTAssertEqual(seen.count(other), 0, "\(name): \(other) belongs to the other layout.", file: file, line: line)
        }
    }

    /// The same frames as a fresh launch in this position.
    func compare(_ seen: Look, _ fresh: Look, _ name: String, file: StaticString = #filePath, line: UInt = #line) {
        for id in Set(seen.frames.keys).union(fresh.frames.keys) where id != "browserBarDebugState" {
            let (a, b) = (seen.frame(id), fresh.frame(id))
            let same = abs(a.minX - b.minX) <= 1 && abs(a.minY - b.minY) <= 1 && abs(a.maxX - b.maxX) <= 1 && abs(a.maxY - b.maxY) <= 1
            XCTAssertTrue(same, "\(name): \(id) stands at \(a), after a fresh launch at \(b).", file: file, line: line)
        }
        for inset in ["insetTop", "insetBottom", "adjustedBottom"] {
            XCTAssertEqual(seen.debugValue(inset), fresh.debugValue(inset), "\(name): the page's \(inset).", file: file, line: line)
        }
    }

    // MARK: Launches and gestures

    let fixture = ["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic"]

    func launchLong(_ orientation: UIDeviceOrientation = .portrait, extra: [String] = []) -> XCUIApplication {
        let app = launch(fixture + extra, orientation: orientation)
        XCTAssertTrue(wait(timeout: 20) {
            let seen = look(app)
            return (seen.debugValue("maxOffsetY") ?? 0) > 500 && seen.debugValue("atRest") == 1
        }, "The long page did not load.")
        return app
    }

    func drag(_ app: XCUIApplication, from: CGFloat, to: CGFloat, hold: TimeInterval = 0.35) {
        let page = app.webViews.firstMatch
        page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: from)).press(
            forDuration: 0.06, thenDragTo: page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: to)),
            withVelocity: .default, thenHoldForDuration: hold
        )
    }

    func makePill(_ app: XCUIApplication, _ name: String) {
        drag(app, from: 0.7, to: 0.3)
        XCTAssertTrue(app.buttons["browserChromeStrip"].waitForExistence(timeout: 8), "\(name): no pill after scrolling.")
        settled(app) { $0.debugValue("atRest") == 1 }
    }
}
