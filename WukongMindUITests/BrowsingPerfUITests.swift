import Foundation
import Network
import XCTest

/// Browsing perf baseline: writes one "wukongmind-perf/1" JSON (the Chrome extension's perf bench schema,
/// docs/wukongmind/bench/baseline-perf.json) with five metrics, each the median of 3 samples:
/// - launch.coldStartMs: cold launch to the address bar hittable (as LaunchPerfUITests).
/// - linkOpen.firstPaintMs: touch down on a link to the first display frame after didFinish.
/// - tabSwitch.firstFrameMs: touch down on an overview card to the first frame after the switch is applied.
/// - keystroke.busyMsPerKey: main-thread busy time per typed key in the address bar (as AddressBarPerfUITests).
/// - scroll.hitchMs: total duration of display-link gaps longer than 34 ms (hitches) in a swipe's window on a long local page.
/// Times from touches come from PerfTimeline (touch event down to a `PerfProbe.mark`'s next frame).
/// Prints the JSON as one `BROWSING-PERF-JSON |` line and attaches it as browsing-perf.json.
final class BrowsingPerfUITests: DCUITestCase {
    override var disablesAnimations: Bool { false }

    private let runs = 3
    private var samples: [String: [Double]] = [:]

    private func record(_ name: String, _ value: Double) {
        samples[name, default: []].append(value)
    }

    /// The closed `perfTimeline` window as fields (`m:`/`f:`/`g:` ... ms from the touch down).
    private func timeline(_ app: XCUIApplication) -> (n: Int, fields: [String: String]) {
        let element = any(app, "perfTimeline")
        guard element.waitForExistence(timeout: 10) else { return (0, [:]) }
        var fields: [String: String] = [:]
        for token in element.label.split(separator: " ") {
            let parts = token.split(separator: "=", maxSplits: 1)
            if parts.count == 2 {
                fields[String(parts[0])] = String(parts[1])
            } else if token.hasPrefix("g:") {
                // A display-link gap is "g:<at>+<duration>" (no "="): keyed by its start.
                let gap = token.dropFirst(2).split(separator: "+", maxSplits: 1)
                if gap.count == 2 { fields["g:" + gap[0]] = String(gap[1]) }
            }
        }
        return (Int(fields["n"] ?? "") ?? 0, fields)
    }

    /// Waits for the next window after `previous` that has `key` (it closes 3 s after the touch up).
    private func nextWindow(_ app: XCUIApplication, after previous: Int, has key: String, timeout: TimeInterval = 12) -> [String: String]? {
        var found: [String: String]?
        _ = wait(timeout: timeout) {
            let window = timeline(app)
            guard window.n > previous, window.fields[key] != nil else { return false }
            found = window.fields
            return true
        }
        return found
    }

    private func requireWindow(_ app: XCUIApplication, after previous: Int, has key: String) -> [String: String] {
        let window = nextWindow(app, after: previous, has: key)
        XCTAssertNotNil(window, "No perfTimeline window with \(key) after n=\(previous)")
        return window ?? [:]
    }

    private func ms(_ fields: [String: String], _ key: String) -> Double {
        Double(fields[key] ?? "") ?? .nan
    }

    func testBrowsingPerfJSON() throws {
        try skipUnlessPhone("Browsing perf targets the iPhone simulator.")
        let started = Date()
        let server = PerfPageServer()
        try server.start()
        defer { server.stop() }

        // 1. Cold launch to usable.
        for _ in 0..<runs {
            let app = XCUIApplication()
            app.launchArguments = ["-dc-skip-onboarding", "-dc-forums-home", "-dc-seed-forums"]
            let start = DispatchTime.now().uptimeNanoseconds
            app.launch()
            XCTAssertTrue(waitForHittable(app.buttons["browserTitle"], timeout: 20), "browserTitle not hittable")
            record("launch.coldStartMs", Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
            app.terminate()
        }

        // 1b. The same launch with a 100,000-page history file in place (design-page-history section 7): the store is
        // opened on the first visit, never at launch, so this must match launch.coldStartMs.
        let historyFile = FileManager.default.temporaryDirectory.appendingPathComponent("perf-history-\(UUID().uuidString).sqlite")
        try HistorySeedGenerator.build(at: historyFile, seed: 42, pages: 100_000)
        defer { try? FileManager.default.removeItem(at: historyFile) }
        for _ in 0..<runs {
            let app = XCUIApplication()
            app.launchArguments = ["-dc-skip-onboarding", "-dc-forums-home", "-dc-seed-forums", "-dc-history-file", historyFile.path]
            let start = DispatchTime.now().uptimeNanoseconds
            app.launch()
            XCTAssertTrue(waitForHittable(app.buttons["browserTitle"], timeout: 20), "browserTitle not hittable")
            record("launch.coldStartHistory100kMs", Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
            app.terminate()
        }

        // 2. Keystroke latency in the address bar.
        let typing = launch(["-dc-perf-probe", "-dc-forums-home", "-dc-seed-forums"])
        let title = typing.buttons["browserTitle"]
        XCTAssertTrue(waitForBarItem(title, timeout: 15) && waitForHittable(title, timeout: 5), "browserTitle not ready")
        tapBarItem(title)
        let field = typing.textFields["addressField"]
        XCTAssertTrue(field.waitForExistence(timeout: 5), "addressField did not appear")
        XCTAssertTrue(typing.keyboards.firstMatch.waitForExistence(timeout: 5), "Keyboard did not appear")
        func busyMs() -> Int {
            let probe = any(typing, "perfAddressProbeState")
            XCTAssertTrue(probe.waitForExistence(timeout: 10), "perfAddressProbeState is missing (-dc-perf-probe)")
            return probe.label.split(separator: " ")
                .first { $0.hasPrefix("busy_ms=") }.flatMap { Int($0.dropFirst("busy_ms=".count)) } ?? -1
        }
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        for round in 0..<runs {
            let before = busyMs()
            let word = "swift\(round)"
            for ch in word { field.typeText(String(ch)) }
            RunLoop.current.run(until: Date().addingTimeInterval(1.5))
            record("keystroke.busyMsPerKey", Double(busyMs() - before) / Double(word.count))
        }
        typing.terminate()

        // 2b. The same typing with the 100,000-page history file: each keystroke also starts one history lookup
        // (design-page-history section 6), which must cost the main thread nothing a person would feel.
        let typingHistory = launch(["-dc-perf-probe", "-dc-forums-home", "-dc-seed-forums", "-dc-history-file", historyFile.path])
        let historyTitle = typingHistory.buttons["browserTitle"]
        XCTAssertTrue(waitForBarItem(historyTitle, timeout: 15) && waitForHittable(historyTitle, timeout: 5), "browserTitle not ready")
        tapBarItem(historyTitle)
        let historyField = typingHistory.textFields["addressField"]
        XCTAssertTrue(historyField.waitForExistence(timeout: 5), "addressField did not appear")
        XCTAssertTrue(typingHistory.keyboards.firstMatch.waitForExistence(timeout: 5), "Keyboard did not appear")
        func historyBusyMs() -> Int {
            let probe = any(typingHistory, "perfAddressProbeState")
            XCTAssertTrue(probe.waitForExistence(timeout: 10), "perfAddressProbeState is missing (-dc-perf-probe)")
            return probe.label.split(separator: " ")
                .first { $0.hasPrefix("busy_ms=") }.flatMap { Int($0.dropFirst("busy_ms=".count)) } ?? -1
        }
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        for round in 0..<runs {
            let before = historyBusyMs()
            // "host1…" starts the seeded hosts, so every key answers with history rows that publish and clear.
            let word = "host1\(round)"
            for ch in word { historyField.typeText(String(ch)) }
            RunLoop.current.run(until: Date().addingTimeInterval(1.5))
            record("keystroke.busyMsPerKeyHistory100k", Double(historyBusyMs() - before) / Double(word.count))
        }
        typingHistory.terminate()

        // 2c. The same typing with 2,000 saved pages as well (design-bookmarks.md section 7): the one lookup now asks
        // history and the bookmarks, which must cost the main thread no more than 1 ms a key over the run above.
        let bookmarksFile = FileManager.default.temporaryDirectory.appendingPathComponent("perf-bookmarks-\(UUID().uuidString).json")
        let seeded = (0..<2_000).map { i in
            ["url": "https://host\(i).example.test/page", "title": "Saved page \(i)", "addedAt": Double(i)] as [String: Any]
        }
        try JSONSerialization.data(withJSONObject: seeded).write(to: bookmarksFile)
        defer { try? FileManager.default.removeItem(at: bookmarksFile) }
        let typingBookmarks = launch(["-dc-perf-probe", "-dc-forums-home", "-dc-seed-forums", "-dc-history-file", historyFile.path, "-dc-bookmarks-file", bookmarksFile.path])
        let bookmarksTitle = typingBookmarks.buttons["browserTitle"]
        XCTAssertTrue(waitForBarItem(bookmarksTitle, timeout: 15) && waitForHittable(bookmarksTitle, timeout: 5), "browserTitle not ready")
        tapBarItem(bookmarksTitle)
        let bookmarksField = typingBookmarks.textFields["addressField"]
        XCTAssertTrue(bookmarksField.waitForExistence(timeout: 5), "addressField did not appear")
        XCTAssertTrue(typingBookmarks.keyboards.firstMatch.waitForExistence(timeout: 5), "Keyboard did not appear")
        func bookmarksBusyMs() -> Int {
            let probe = any(typingBookmarks, "perfAddressProbeState")
            XCTAssertTrue(probe.waitForExistence(timeout: 10), "perfAddressProbeState is missing (-dc-perf-probe)")
            return probe.label.split(separator: " ")
                .first { $0.hasPrefix("busy_ms=") }.flatMap { Int($0.dropFirst("busy_ms=".count)) } ?? -1
        }
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        for round in 0..<runs {
            let before = bookmarksBusyMs()
            // "host1…" starts both the seeded history hosts and the saved ones, so every key answers with both lists.
            let word = "host1\(round)"
            for ch in word { bookmarksField.typeText(String(ch)) }
            RunLoop.current.run(until: Date().addingTimeInterval(1.5))
            record("keystroke.busyMsPerKeyBookmarks2k", Double(bookmarksBusyMs() - before) / Double(word.count))
        }
        typingBookmarks.terminate()

        // 3. Link open, tab switch and scroll on local long pages.
        // -dc-seed-open-tabs: a sample launch, so no tabs are restored from earlier runs (the cards are t1, t2).
        let app = launch(["-dc-perf-probe", "-dc-seed-open-tabs", "1", "-dc-open", server.url(1)])
        showBrowser(in: app)
        var n = timeline(app).n
        for page in 2...(runs + 1) {
            let link = app.webViews.links["Next Perf Page"].firstMatch
            XCTAssertTrue(waitForHittable(link, timeout: 15), "Next link is not hittable on page \(page - 1)")
            link.tap()
            let window = requireWindow(app, after: n, has: "f:nav.finish")
            n = Int(window["n"] ?? "") ?? n + 1
            record("linkOpen.firstPaintMs", ms(window, "f:nav.finish"))
            XCTAssertTrue(app.webViews.staticTexts["Perf Page \(page)"].waitForExistence(timeout: 10), "Page \(page) did not show")
        }

        let newTab = app.webViews.links["Open Perf Tab"].firstMatch
        XCTAssertTrue(waitForHittable(newTab, timeout: 10), "Open Perf Tab link is not hittable")
        newTab.tap()
        XCTAssertTrue(app.webViews.staticTexts["Perf Page 1"].waitForExistence(timeout: 15), "The new tab did not open in front")
        for id in ["t1", "t2", "t1"] {
            let tabs = app.buttons["browserTabsButton"].firstMatch
            XCTAssertTrue(tabs.waitForExistence(timeout: 10), "Tabs button missing")
            let card = any(app, "tabOverviewCard-\(id)")
            tabs.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            XCTAssertTrue(card.waitForExistence(timeout: 20), "Card \(id) missing")
            RunLoop.current.run(until: Date().addingTimeInterval(4))
            n = timeline(app).n
            card.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            let window = nextWindow(app, after: n, has: "f:tab.switch", timeout: 25)
            XCTAssertNotNil(window, "No tab.switch window for card \(id); last perfTimeline: \(any(app, "perfTimeline").label) (was n=\(n))")
            record("tabSwitch.firstFrameMs", ms(window ?? [:], "f:tab.switch"))
            XCTAssertTrue(waitForGone(any(app, "tabOverview"), timeout: 15), "Overview did not close")
        }

        RunLoop.current.run(until: Date().addingTimeInterval(1))
        let web = app.webViews.firstMatch
        for round in 0..<runs {
            n = timeline(app).n
            if round % 2 == 0 { web.swipeUp(velocity: .fast) } else { web.swipeDown(velocity: .fast) }
            let window = requireWindow(app, after: n, has: "busy_ms")
            let hitch = window.filter { $0.key.hasPrefix("g:") }
                .reduce(0.0) { $0 + (Double($1.value) ?? 0) }
            record("scroll.hitchMs", hitch)
        }
        app.terminate()

        let json = try perfJSON(started: started)
        print("BROWSING-PERF-JSON | " + json)
        attachText(json, named: "browsing-perf.json")
    }

    /// History open (design-history-page.md section 9) at 100,000 page visits: what the list adds, from its task starting
    /// to the first frame after the first 50 rows are published, must stay under 100 ms. The touch-down total (it includes
    /// the sheet presenting) is printed; the iPhone number for the whole span comes from device-check.sh.
    func testHistoryOpenFirstRows100k() throws {
        try skipUnlessPhone("History open perf targets the iPhone.")
        let historyFile = FileManager.default.temporaryDirectory.appendingPathComponent("perf-history-open-\(UUID().uuidString).sqlite")
        try HistorySeedGenerator.build(at: historyFile, seed: 42, pages: 100_000)
        defer { try? FileManager.default.removeItem(at: historyFile) }
        var samples: [Double] = []
        for _ in 0..<runs {
            let app = launch(["-dc-perf-probe", "-dc-forums-home", "-dc-seed-forums", "-dc-history-file", historyFile.path])
            let history = app.buttons["homeHistory"]
            XCTAssertTrue(waitForHittable(history, timeout: 20), "Home has no History button.")
            let n = timeline(app).n
            history.tap()
            let window = requireWindow(app, after: n, has: "f:history.rows")
            // From the list's task starting (the mark's own time) to the first frame with the first 50 rows: what the
            // list adds to the sheet's presentation, which the touch-down total below includes.
            samples.append(ms(window, "f:history.rows") - ms(window, "m:history.start"))
            print("HISTORY-OPEN-M | \(window.filter { $0.key.hasPrefix("m:history") })")
            print("HISTORY-OPEN-TOUCH | touchToFirstRowsMs=\(ms(window, "f:history.rows")) listStartMs=\(ms(window, "m:history.start"))")
            app.terminate()
        }
        let median = samples.sorted()[samples.count / 2]
        print("HISTORY-OPEN-PERF | firstRowsMs=\(samples.map { String(format: "%.0f", $0) }.joined(separator: ",")) median=\(String(format: "%.0f", median))")
        XCTAssertLessThan(median, 100, "History took \(median) ms from opening to its first rows at 100,000 visits.")
    }

    private func perfJSON(started: Date) throws -> String {
        let specs: [(name: String, kind: String, description: String, ratio: Double, abs: Double)] = [
            ("launch.coldStartMs", "ms", "Cold launch to the address bar hittable", 1, 500),
            ("launch.coldStartHistory100kMs", "ms", "Cold launch to the address bar hittable with a 100,000-page history file", 1, 500),
            ("keystroke.busyMsPerKeyHistory100k", "ms", "Main-thread busy time per address-bar keystroke with a 100,000-page history file", 1, 20),
            ("keystroke.busyMsPerKeyBookmarks2k", "ms", "Main-thread busy time per address-bar keystroke with a 100,000-page history file and 2,000 bookmarks", 1, 20),
            ("linkOpen.firstPaintMs", "ms", "Touch down on a link to the first frame after didFinish, local page", 1, 100),
            ("tabSwitch.firstFrameMs", "ms", "Touch down on a tab overview card to the first frame after the switch", 1, 100),
            ("keystroke.busyMsPerKey", "ms", "Main-thread busy time per address-bar keystroke", 1, 20),
            ("scroll.hitchMs", "ms", "Total duration of display-link gaps longer than 34 ms in a swipe on a long local page", 1, 100)
        ]
        var metrics: [String: Any] = [:]
        for spec in specs {
            let values = samples[spec.name] ?? []
            XCTAssertEqual(values.count, runs, "\(spec.name) has \(values.count) samples")
            XCTAssertTrue(values.allSatisfy { $0.isFinite }, "\(spec.name) has a non-finite sample: \(values)")
            let sorted = values.sorted()
            let middle = sorted.count / 2
            let median = sorted.isEmpty ? 0 : (sorted.count % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2)
            let round2: (Double) -> Double = { ($0 * 100).rounded() / 100 }
            metrics[spec.name] = [
                "kind": spec.kind, "value": round2(median), "samples": values.map(round2),
                "description": spec.description, "tolerance": ["ratio": spec.ratio, "abs": spec.abs]
            ] as [String: Any]
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let now = Date()
        #if targetEnvironment(simulator)
        let target = "simulator"
        #else
        let target = "device"
        #endif
        let result: [String: Any] = [
            "schema": "wukongmind-perf/1",
            "extensionCommit": "ios",
            "browserVersion": "iOS \(UIDevice.current.systemVersion) \(target)",
            "startedAt": formatter.string(from: started),
            "finishedAt": formatter.string(from: now),
            "durationMs": Int(now.timeIntervalSince(started) * 1000),
            "runs": runs,
            "configs": ["default"],
            "metrics": metrics,
            "details": [String: Any]()
        ]
        let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .withoutEscapingSlashes])
        return String(decoding: data, as: UTF8.self)
    }
}

/// Serves `/p/<n>`: a long page (80 paragraphs) with a link to the next page and one that opens page 1 in a new tab.
private final class PerfPageServer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "BrowsingPerfUITests.Server")
    private var listener: NWListener?
    private var port: UInt16 = 0

    func url(_ page: Int) -> String { "http://127.0.0.1:\(port)/p/\(page)" }

    func start() throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: params)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready, .failed: ready.signal()
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 5)
        guard let port = listener.port?.rawValue else {
            listener.cancel()
            throw URLError(.cannotConnectToHost)
        }
        self.listener = listener
        self.port = port
    }

    func stop() {
        listener?.cancel()
        listener = nil
    }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, _, _ in
            guard let data, let request = String(data: data, encoding: .utf8) else {
                conn.cancel()
                return
            }
            let path = request.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
            let page = Int(path.split(separator: "/").last ?? "") ?? 1
            let paragraphs = (1...80).map { "<p>Paragraph \($0) of perf page \(page): ferries cross the harbor every twenty minutes.</p>" }
            let body = """
            <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
            <title>Perf Page \(page)</title></head><body>
            <h1>Perf Page \(page)</h1>
            <p><a href="/p/\(page + 1)">Next Perf Page</a></p>
            <p><a href="/p/1" target="_blank" rel="noopener">Open Perf Tab</a></p>
            \(paragraphs.joined(separator: "\n"))
            </body></html>
            """
            let bytes = Data(body.utf8)
            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(bytes.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
            let queue = self.queue
            conn.send(content: Data(header.utf8) + bytes, isComplete: true, completion: .contentProcessed { _ in
                queue.asyncAfter(deadline: .now() + .milliseconds(200)) { conn.cancel() }
            })
        }
    }
}
