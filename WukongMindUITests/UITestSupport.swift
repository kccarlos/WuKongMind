import UIKit
import XCTest

/// Shared launch helpers and waits for the WukongMind UI tests.
///
/// The app keeps its state (`Application Support/WukongMind/state.json`) between
/// launches, so tests never assume a clean slate: they pass DEBUG launch
/// arguments (see `AppModel+Onboarding.swift`, `AppModel+Browse.swift`,
/// `AppModel+Assistant.swift`) and undo what they change.
class DCUITestCase: XCTestCase {
    /// A Discourse forum that is reachable without an account.
    static let forumLatest = "https://meta.discourse.org/latest"
    static let forumHost = "meta.discourse.org"

    /// For what WebKit has to finish first: a page after a launch, a download, the find bar. On the overloaded CI image
    /// (docs/CI.md) those took 15 to 21 s. A wait ends as soon as its condition holds, so a long limit costs nothing.
    static let webKitLimit: TimeInterval = 60

    /// UI tests launch with animations off (faster, steadier). A suite that
    /// tests an animation overrides this.
    var disablesAnimations: Bool { true }

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    override func tearDown() {
        XCUIDevice.shared.orientation = .portrait
        super.tearDown()
    }

    // MARK: Launch

    /// Launches the app past the walkthrough unless the
    /// arguments ask for the walkthrough.
    @discardableResult
    func launch(
        _ arguments: [String] = [],
        orientation: UIDeviceOrientation = .portrait
    ) -> XCUIApplication {
        XCUIDevice.shared.orientation = Self.resolved(orientation)
        let app = XCUIApplication()
        let wantsOnboarding = arguments.contains("-dc-reset")
            || arguments.contains("-dc-onboarding-step")
        app.launchArguments = (wantsOnboarding ? [] : ["-dc-skip-onboarding"]) + ["-dc-keep-done-line"]
            + (disablesAnimations ? ["-dc-no-animations"] : []) + arguments
        app.launch()
        // After a fresh install `launch()` can return with the Home Screen still up; a tap then lands in the opening
        // animation and is lost.
        let homeIcon = XCUIApplication(bundleIdentifier: "com.apple.springboard").icons.firstMatch
        XCTAssertTrue(waitForGone(homeIcon, timeout: 15), "The app never came on screen.")
        return app
    }

    /// Launches on a live Discourse page (skips when the forum is offline).
    @discardableResult
    func launchOnForum(
        _ url: String = DCUITestCase.forumLatest,
        extra: [String] = [],
        orientation: UIDeviceOrientation = .portrait
    ) throws -> XCUIApplication {
        try requireNetwork()
        return launch(["-dc-open", url] + extra, orientation: orientation)
    }

    // MARK: Device

    /// `TEST_RUNNER_DC_UI_ORIENTATION=landscape` (xcodebuild environment):
    /// on iPad, tests that don't ask for an orientation run in landscape
    /// (the split layout) instead of portrait.
    static func resolved(_ orientation: UIDeviceOrientation) -> UIDeviceOrientation {
        guard orientation == .portrait, UIDevice.current.userInterfaceIdiom == .pad,
              ProcessInfo.processInfo.environment["DC_UI_ORIENTATION"] == "landscape" else { return orientation }
        return .landscapeLeft
    }

    var isPhone: Bool {
        UIDevice.current.userInterfaceIdiom == .phone
    }

    /// The bottom bar and the AI drawer: iPhone, and iPad windows narrower
    /// than 850 pt. (The iPad split layout has the top bar and the panel.)
    func usesDrawerLayout(_ app: XCUIApplication) -> Bool {
        isPhone || app.windows.firstMatch.frame.width < 850
    }

    func skipUnlessPad(_ reason: String) throws {
        if isPhone { throw XCTSkip(reason) }
    }

    func skipUnlessPhone(_ reason: String) throws {
        if !isPhone { throw XCTSkip(reason) }
    }

    /// Skips on a real device. A test that needs a file from the Mac (a fixture read from the
    /// source tree) or hands the app a file by path (a seeded history or bookmarks file in the
    /// runner's temp directory) needs the runner and the app to share the Mac's file system;
    /// on a device each has its own sandbox, so the file is not there or the app cannot read it.
    func requireSharedFileSystem() throws {
        #if !targetEnvironment(simulator)
        throw XCTSkip("The test needs files from the Mac or the runner's sandbox, which a device does not have; simulator only.")
        #endif
    }

    // MARK: Keyboard

    /// Taps the centre of a text field and types once it has keyboard focus. Typing before the
    /// field has focus fails with "Neither element nor any descendant has keyboard focus".
    func type(_ text: String, into field: XCUIElement) {
        focus(field)
        field.typeText(text)
    }

    /// Taps the centre of a text field and waits for keyboard focus; fails the test if it never comes.
    func focus(_ field: XCUIElement) {
        let focused = NSPredicate(format: "hasKeyboardFocus == 1")
        field.tap()
        if XCTWaiter().wait(for: [expectation(for: focused, evaluatedWith: field)], timeout: 30) != .completed {
            XCTFail("The field \(field.identifier.isEmpty ? field.debugDescription : field.identifier) (frame \(field.frame)) never got keyboard focus after a tap at its centre.")
        }
    }

    // MARK: Network

    /// Skips the test when meta.discourse.org can't be reached from the host.
    func requireNetwork() throws {
        guard let url = URL(string: "https://\(Self.forumHost)/site/basic-info.json") else { return }
        if fetch(url) == nil {
            throw XCTSkip("\(Self.forumHost) is unreachable; this test needs the network.")
        }
    }

    /// A current topic on meta.discourse.org with at least `minimumPosts`
    /// posts (skips when offline).
    func liveTopic(minimumPosts: Int = 1) throws -> (url: URL, title: String, id: Int) {
        guard let listURL = URL(string: "https://\(Self.forumHost)/latest.json"),
              let data = fetch(listURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = json["topic_list"] as? [String: Any],
              let topics = list["topics"] as? [[String: Any]]
        else {
            throw XCTSkip("\(Self.forumHost) is unreachable; this test needs the network.")
        }
        for topic in topics {
            guard let id = topic["id"] as? Int,
                  let slug = topic["slug"] as? String,
                  let title = topic["title"] as? String,
                  topic["pinned"] as? Bool != true,
                  topic["posts_count"] as? Int ?? 1 >= minimumPosts,
                  let url = URL(string: "https://\(Self.forumHost)/t/\(slug)/\(id)")
            else { continue }
            return (url, title, id)
        }
        throw XCTSkip("No topic found on \(Self.forumHost).")
    }

    /// The post numbers of a live topic's first regular posts (deleted
    /// posts leave gaps in the numbering; small actions are skipped).
    func livePostNumbers(topicID: Int) throws -> [Int] {
        guard let url = URL(string: "https://\(Self.forumHost)/t/\(topicID).json"),
              let data = fetch(url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let stream = json["post_stream"] as? [String: Any],
              let posts = stream["posts"] as? [[String: Any]]
        else {
            throw XCTSkip("\(Self.forumHost) is unreachable; this test needs the network.")
        }
        return posts.compactMap { post in
            post["post_type"] as? Int == 1 ? post["post_number"] as? Int : nil
        }
    }

    private func fetch(_ url: URL, timeout: TimeInterval = 10) -> Data? {
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let done = DispatchSemaphore(value: 0)
        var result: Data?
        URLSession.shared.dataTask(with: request) { data, response, _ in
            if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                result = data
            }
            done.signal()
        }.resume()
        _ = done.wait(timeout: .now() + timeout + 1)
        return result
    }

    // MARK: Navigation

    /// Shows the assistant: the AI drawer (from the bar's AI button, at
    /// medium) or, in the split layout, the AI panel.
    func showAssistant(in app: XCUIApplication) {
        if !usesDrawerLayout(app) {
            if any(app, "aiPanel").exists { return }
            let pill = app.buttons["browserChromeStrip"]
            if pill.exists {
                tapBarItem(pill)
            }
            let toggle = app.buttons["aiPanelToggle"]
            if toggle.waitForExistence(timeout: 5) { toggle.tap() }
            return
        }
        let state = drawerState(in: app)
        if state.waitForExistence(timeout: 3) { return }
        let button = app.buttons["aiButton"]
        if waitForBarItem(button, timeout: 10) { tapBarItem(button) }
        _ = state.waitForExistence(timeout: 10)
    }

    /// Shows the page: on iPhone closes the AI drawer (a sample launch opens
    /// it on its own shortly after launch); in the iPad single-pane layout
    /// the Browse workspace.
    func showBrowser(in app: XCUIApplication) {
        if usesDrawerLayout(app) { closeDrawer(in: app) }
    }

    // MARK: AI drawer (iPhone)

    /// DEBUG readout inside the drawer: `detent=medium|large`. Gone
    /// while the drawer is closed.
    func drawerState(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)["drawerState"].firstMatch
    }

    /// Drags the drawer by its header to a point of the screen's height
    /// (0 top … 1 bottom).
    func dragDrawer(in app: XCUIApplication, to y: CGFloat, settle: TimeInterval = 1) {
        let header = app.descendants(matching: .any)["drawerHeader"].firstMatch
        guard header.waitForExistence(timeout: 5) else { return }
        // On the title, clear of the model pill (a press on it opens its menu).
        let start = header.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: y))
        start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.1)
        RunLoop.current.run(until: Date().addingTimeInterval(settle))
    }

    /// Flicks the drawer down by its header (closes it from any height).
    func flickDrawer(in app: XCUIApplication) {
        let header = app.descendants(matching: .any)["drawerHeader"].firstMatch
        guard header.waitForExistence(timeout: 5) else { return }
        let start = header.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.95))
        start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
        RunLoop.current.run(until: Date().addingTimeInterval(1))
    }

    /// Swipes the drawer down until it closes (from medium a swipe closes
    /// it; from large a slow one may stop at medium first).
    func closeDrawer(in app: XCUIApplication) {
        let state = drawerState(in: app)
        guard state.waitForExistence(timeout: 3) else { return }
        for _ in 0..<4 where state.exists {
            // Wait on the readout going away instead of a fixed 1 s settle.
            dragDrawer(in: app, to: 0.99, settle: 0.1)
            _ = waitForGone(state, timeout: 1.5)
        }
        XCTAssertTrue(waitForGone(state, timeout: 5), "The AI drawer did not close.")
    }

    /// Settings from the forum menu (a sheet in every layout).
    func openSettings(in app: XCUIApplication) {
        if usesDrawerLayout(app) { closeDrawer(in: app) }
        openForumMenu(in: app)
        let item = app.buttons["Settings"].firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 10), "Settings is missing from the forum menu.")
        item.tap()
    }

    /// Leaves Settings opened with `openSettings(in:)` (from its root list):
    /// a sheet in every layout.
    func closeSettings(in app: XCUIApplication) {
        // (iPad sheets don't always report their bar as a navigation bar.)
        let barDone = app.navigationBars.buttons["Done"].firstMatch
        let done = barDone.waitForExistence(timeout: 5) ? barDone : app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        done.tap()
    }

    /// On iPhone the home and page controls live in the
    /// forum menu (the bar's avatar).
    func openBrowserMenuIfCompact(in app: XCUIApplication) {
        openForumMenu(in: app)
    }

    /// iPhone: taps the bar's page menu button to open the forum menu.
    func openForumMenu(in app: XCUIApplication) {
        let avatar = app.buttons["forumSwitcher"]
        if !waitForBarItem(avatar, timeout: 15) { attachTree(app) }
        XCTAssertTrue(avatar.exists, "The bar has no page menu button.")
        tapBarItem(avatar)
        _ = app.buttons["Downloads"].waitForExistence(timeout: 5)
    }

    /// A "Sign in" / "Open account" row in the page menu, which must not exist;
    /// menu rows can lose their identifiers, so the label counts too.
    func forumAccountRow(in app: XCUIApplication) -> XCUIElement {
        // The menu's own buttons only: a web page can have a "Sign in" too.
        app.collectionViews.buttons.matching(NSPredicate(format: "identifier == 'forumMenuAccountOpen' OR label BEGINSWITH 'Sign in' OR label BEGINSWITH 'Open account'")).firstMatch
    }

    /// The Forums home: on iPhone the forum menu's Home item; on iPad the
    /// switcher's All forums.
    func openForumsHomeFromSwitcher(in app: XCUIApplication) {
        openForumMenu(in: app)
        let item = app.buttons["Home"]
        XCTAssertTrue(item.waitForExistence(timeout: 10), "Home is missing from the forum menu.")
        item.tap()
    }

    /// From a launch with `-dc-forums-home` to Home with the browser pane
    /// in front (iPad samples open on the Assistant in one pane).
    @discardableResult
    func openHome(in app: XCUIApplication) -> XCUIElement {
        let home = any(app, "home")
        if !home.waitForExistence(timeout: 15) { showBrowser(in: app) }
        if !home.waitForExistence(timeout: 10) { openForumsHomeFromSwitcher(in: app) }
        XCTAssertTrue(home.waitForExistence(timeout: 10), "Home did not appear.")
        showBrowser(in: app)
        return home
    }

    /// iPhone menus open up from the bottom bar, so tap above them.
    func dismissMenu(in app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: usesDrawerLayout(app) ? 0.12 : 0.95)).tap()
    }

    /// Taps a Settings sub-page's back button (titled after the root).
    func tapNavigationBack(in app: XCUIApplication) {
        let back = app.navigationBars.buttons["Settings"].firstMatch
        if back.waitForExistence(timeout: 5) {
            back.tap()
        } else {
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
    }

    // MARK: iPhone bar

    /// Items in the iPhone's system toolbar report `isHittable == false` (the
    /// toolbar element spans the window), so wait until one is on screen
    /// and tap it by coordinate.
    func waitForBarItem(_ element: XCUIElement, timeout: TimeInterval = 10) -> Bool {
        wait(timeout: timeout) {
            guard element.exists else { return false }
            let frame = element.frame
            return frame.width > 0 && frame.height > 0 && frame.minY >= 0
                && frame.maxY <= XCUIApplication().windows.firstMatch.frame.maxY + 1
        }
    }

    func tapBarItem(_ element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    func pressBarItem(_ element: XCUIElement, duration: TimeInterval) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: duration)
    }

    // MARK: Waits

    /// Lists realize rows lazily; scroll until the element exists and is
    /// hittable (up to a few screens).
    @discardableResult
    func reveal(_ element: XCUIElement, in app: XCUIApplication, swipes: Int = 8) -> Bool {
        if element.waitForExistence(timeout: 2), element.isHittable { return true }
        for _ in 0..<swipes where !(element.exists && element.isHittable) {
            app.swipeUp()
        }
        // Scrolled past it (a short sheet, or under its bar): back down.
        for _ in 0..<2 where !(element.exists && element.isHittable) {
            app.swipeDown(velocity: .slow)
        }
        return element.waitForExistence(timeout: 5) && element.isHittable
    }

    func waitForGone(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        wait(timeout: timeout) { !element.exists }
    }

    func waitForHittable(_ element: XCUIElement, timeout: TimeInterval = 10) -> Bool {
        wait(timeout: timeout) { element.exists && element.isHittable }
    }

    /// Waits until the test can read the web page on screen. The first read makes the system load its accessibility
    /// code in the app and in WebKit's processes; on an overloaded runner the app stands still for over a minute
    /// then, and any query or tap fails with "Timed out while evaluating UI query". `snapshot()` throws instead of
    /// failing the test, so this can simply try again.
    func waitForReadablePage(in app: XCUIApplication, timeout: TimeInterval = 240) -> Bool {
        func webView(in element: XCUIElementSnapshot) -> XCUIElementSnapshot? {
            if element.elementType == .webView { return element }
            return element.children.lazy.compactMap(webView).first
        }
        func hasText(_ element: XCUIElementSnapshot) -> Bool {
            element.elementType == .staticText || element.children.contains(where: hasText)
        }
        return wait(timeout: timeout) {
            guard let screen = try? app.snapshot(), let page = webView(in: screen) else { return false }
            return hasText(page)
        }
    }

    func wait(timeout: TimeInterval, until condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return condition()
    }

    /// The browser bar's address (domain in `label`, host + path in `value`; tap to edit).
    func address(containing text: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", text, text)
        ).firstMatch
    }

    func any(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any)[identifier].firstMatch
    }

    func label(contains text: String) -> NSPredicate {
        NSPredicate(format: "label CONTAINS %@", text)
    }

    func attachText(_ text: String, named name: String) {
        let attachment = XCTAttachment(string: text)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func attachTree(_ app: XCUIApplication, named name: String = "Accessibility tree") {
        let tree = app.debugDescription
        attachText(tree, named: name)
        print("ACCESSIBILITY-TREE-BEGIN \(name)\n\(tree)\nACCESSIBILITY-TREE-END")
    }

    /// `waitForExistence` that records the accessibility tree when it fails.
    func waitOrDump(
        _ element: XCUIElement,
        timeout: TimeInterval,
        in app: XCUIApplication
    ) -> Bool {
        if element.waitForExistence(timeout: timeout) { return true }
        attachTree(app)
        return false
    }

    /// Screenshot attached to the result; also written to
    /// `$DC_SCREENSHOT_DIR` (pass `TEST_RUNNER_DC_SCREENSHOT_DIR`) when set.
    func capture(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let directory = ProcessInfo.processInfo.environment["DC_SCREENSHOT_DIR"] {
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: directory).appendingPathComponent("\(name).png"))
        }
    }

    /// `capture(_:)` only when a screenshot directory was asked for. Tests
    /// that run in CI use it: a screenshot costs seconds on a runner and
    /// nobody reads one from a passing run (XCTest attaches one on failure).
    func captureIfRequested(_ name: String) {
        guard ProcessInfo.processInfo.environment["DC_SCREENSHOT_DIR"] != nil else { return }
        capture(name)
    }
}
