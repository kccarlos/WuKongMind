import SwiftUI
import XCTest
@testable import WukongMind

/// A pasted book (1 MB) sent to the chat: the longest the main thread is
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

    private func step(_ name: String, limit: Double, until done: () -> Bool = { true }, _ action: () -> Void) {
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
