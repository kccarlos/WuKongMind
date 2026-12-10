import SwiftUI
import XCTest
@testable import WukongMind

/// A pasted book (1 MB) in a bare field and sent to the chat: the longest the main thread is
/// unable to answer, per step. Time limits break on a busy shared runner, so CI skips
/// this suite (scripts/ci/run-tests.sh); run it with
/// `scripts/remote-test.sh -only-testing:WukongMindTests/PastedBookPerformanceTests`.
@MainActor
final class PastedBookPerformanceTests: XCTestCase {
    private static let limit: Double = 250

    /// Pings the main queue from another thread; the longest wait is the stall.
    private final class StallMeter: @unchecked Sendable {
        private let lock = NSLock()
        private var worst: Double = 0
        private var stopped = false

        func start() {
            Thread.detachNewThread { [self] in
                while !(lock.withLock { stopped }) {
                    let sent = DispatchTime.now().uptimeNanoseconds
                    DispatchQueue.main.sync {}
                    let waited = Double(DispatchTime.now().uptimeNanoseconds - sent) / 1_000_000
                    lock.withLock { if !stopped { worst = max(worst, waited) } }
                    usleep(2_000)
                }
            }
        }

        func stop() -> Double {
            lock.withLock {
                stopped = true
                return worst
            }
        }
    }

    @discardableResult
    private func step(_ name: String, limit: Double, until done: () -> Bool = { true }, _ action: () -> Void) -> Double {
        let meter = StallMeter()
        meter.start()
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        action()
        CATransaction.flush()
        let deadline = Date().addingTimeInterval(60)
        repeat { RunLoop.current.run(until: Date().addingTimeInterval(1)) } while !done() && Date() < deadline
        XCTAssertTrue(done(), "\(name) did not finish")
        let stall = meter.stop()
        print(String(format: "PASTE\t%@\tstall_ms\t%.1f", name, stall))
        XCTAssertLessThan(stall, limit, "\(name) stalled the main thread")
        return stall
    }

    private func makeWindow() -> UIWindow {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow()
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        return window
    }

    private func host<V: View>(_ view: V, in window: UIWindow) -> UIView {
        let host = UIHostingController(rootView: view)
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        return host.view
    }

    private static func book(lineBreaks: Bool) -> String {
        let line = "Chapter one — “It was the best of times,” she wrote 😕, 然后继续写下去。 "
            + "The header jumps by a few points and the composer loses focus."
        let count = 1_000_000 / line.utf8.count + 1
        return Array(repeating: line, count: count).joined(separator: lineBreaks ? "\n" : " ")
    }

    /// The controls (task LT3): the book put into a plain SwiftUI field, which is only
    /// printed, and into a bare UIKit text view, which has to meet the limit.
    func testPlainFieldWithABook() throws {
        struct Plain: View {
            @State private var text = ""
            var body: some View { TextField("", text: $text, axis: .vertical).lineLimit(1...5) }
        }
        let book = Self.book(lineBreaks: true)
        var load = [0.0]
        getloadavg(&load, 1)
        print(String(format: "PASTE\tload_1m\t%.1f", load[0]))
        for run in 1...3 {
            for bare in [false, true] {
                let window = makeWindow()
                defer { window.isHidden = true }
                let view: UIView
                if bare {
                    let controller = UIViewController()
                    controller.view.addSubview(UITextView(frame: CGRect(x: 16, y: 100, width: 361, height: 120)))
                    window.rootViewController = controller
                    window.makeKeyAndVisible()
                    view = controller.view
                } else {
                    view = host(Plain(), in: window)
                }
                let editor = try XCTUnwrap(DrawerPerformanceTests.descendants(of: view, as: UITextView.self).first)
                XCTAssertTrue(editor.becomeFirstResponder())
                // A process's first text draw is slow whatever the length.
                editor.insertText("A short question 😕 问")
                RunLoop.current.run(until: Date().addingTimeInterval(0.5))
                editor.text = ""
                editor.delegate?.textViewDidChange?(editor)
                RunLoop.current.run(until: Date().addingTimeInterval(0.5))

                let name = "\(bare ? "uikit" : "swiftui")_run\(run)"
                let limit = bare ? Self.limit : .infinity
                step("\(name)_paste", limit: limit) { editor.insertText(book) }
                XCTAssertEqual(editor.text.utf16.count, book.utf16.count)
                let keys = (1...10).map { key in
                    step("\(name)_key\(key)", limit: limit) { editor.insertText("a") }
                }
                XCTAssertEqual(editor.text.utf16.count, book.utf16.count + 10)
                // The view followed the caret to the end, so the end of the book was laid out.
                XCTAssertGreaterThan(editor.contentOffset.y, 0)
                print(String(format: "PASTE\t%@_keys\tworst_ms\t%.1f\tTextKit2\t%@",
                             name, keys.max() ?? 0, String(editor.textLayoutManager != nil)))
            }
        }
    }

    /// The same book put into the app's own composer (task LT4): the paste and 10 keys after it.
    func testComposerWithABook() throws {
        let book = Self.book(lineBreaks: true)
        var load = [0.0]
        getloadavg(&load, 1)
        print(String(format: "PASTE\tload_1m\t%.1f", load[0]))
        for run in 1...3 {
            let app = DrawerPerformanceTests.makeApp(.init(name: "composer\(run)"))
            let window = makeWindow()
            defer { window.isHidden = true }
            let view = host(AssistantPanel(app: app, onExpand: { _ in }).environment(\.colorScheme, .light), in: window)
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            let editor = try XCTUnwrap(DrawerPerformanceTests.descendants(of: view, as: UITextView.self).first {
                $0.accessibilityIdentifier == "agentPromptInput" || $0.isEditable
            })
            XCTAssertTrue(editor.becomeFirstResponder())
            editor.insertText("A short question 😕 问")
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            editor.selectedRange = NSRange(location: 0, length: editor.textStorage.length)
            editor.deleteBackward()
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))

            let name = "composer_run\(run)"
            step("\(name)_paste", limit: Self.limit) { editor.insertText(book) }
            XCTAssertEqual(editor.text.utf16.count, book.utf16.count)
            let keys = (1...10).map { key in
                step("\(name)_key\(key)", limit: Self.limit) { editor.insertText("a") }
            }
            XCTAssertEqual(editor.text.utf16.count, book.utf16.count + 10)
            XCTAssertGreaterThan(editor.contentOffset.y, 0)
            print(String(format: "PASTE\t%@_keys\tworst_ms\t%.1f\theight\t%.1f",
                         name, keys.max() ?? 0, editor.bounds.height))
        }
    }

    func testBookWithLineBreaks() throws { try measure(Self.book(lineBreaks: true), "lines") }

    func testBookInOneLine() throws { try measure(Self.book(lineBreaks: false), "one_line") }

    /// A short question goes first: a process draws its first text and sends its first run
    /// slowly whatever the length. Its times are printed beside the book's and not limited.
    private func measure(_ book: String, _ name: String) throws {
        try sendReopen("A short question 😕 问", "\(name)_short_first", limit: .infinity)
        try sendReopen(book, name, limit: Self.limit)
    }

    private func sendReopen(_ book: String, _ name: String, limit: Double) throws {
        let app = DrawerPerformanceTests.makeApp(.init(name: name))
        app.selectModel(ModelSelection(provider: .ollama, model: "llama3.1"), for: .role(.browserAgent))
        app.browserAgent.configureDebugModelClient(RecordedModelClient([
            .success(AgentModelTurnResponse(text: "Done.", usage: AgentTokenUsage(inputTokens: 1_000, outputTokens: 20)))
        ]))
        let window = makeWindow()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let panel = { AssistantPanel(app: app, onExpand: { _ in }).environment(\.colorScheme, .light) }
        _ = host(panel(), in: window)
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        // The composer's own send. Putting the book into the box is not timed: its `TextField`
        // stalls on its own (task LT3).
        step("\(name)_send", limit: limit, until: { !app.browserAgent.isRunning }) {
            app.drafts.perform(.send(book, attachedBlock: nil))
        }
        XCTAssertEqual(app.browserAgent.runs.last?.prompt.utf16.count, book.utf16.count)
        window.rootViewController = nil
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        step("\(name)_reopen", limit: limit) { _ = host(panel(), in: window) }
        // The same question reopened from History: its row, then the saved answer.
        var saved = AgentRun(siteURL: DrawerPerformanceTests.siteURL, goal: book, provider: .ollama, model: "llama3.1")
        saved.loop = .agent
        saved.result = .completed
        saved.completedAt = Date()
        saved.answer = "Done."
        saved.followUps = [ChatMessage(role: .user, content: book)]
        app.applyDebugSeed(AssistantDebugSeed(
            forums: app.forums, sessions: [], activities: [], agentRuns: [saved], watchedTopics: [],
            currentTopic: nil, currentForum: nil, pageContext: app.pageContext
        ))
        window.rootViewController = nil
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        step("\(name)_history", limit: limit) { _ = host(HistoryView(app: app), in: window) }
        window.rootViewController = nil
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        step("\(name)_saved_answer", limit: limit) {
            _ = host(SavedAnswerView(run: saved, siteName: "Meta", parse: app.linkParser(for: saved), onBack: {},
                                     onOpenSource: { _, _ in }, onOpenLink: { _ in }), in: window)
        }
        // The sheet opens over the panel; tearing the panel down is not part of it.
        window.rootViewController = nil
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        step("\(name)_show_all", limit: limit) { _ = host(FullTextSheet(text: book), in: window) }
    }
}
