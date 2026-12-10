import SwiftUI
import XCTest
@testable import WukongMind

/// A pasted book (1 MB) in the composer and the chat: the longest the main thread is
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

    private func step(_ name: String, settle: TimeInterval = 1, until done: () -> Bool = { true }, _ action: () -> Void) {
        let meter = StallMeter()
        meter.start()
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        action()
        CATransaction.flush()
        let deadline = Date().addingTimeInterval(60)
        repeat { RunLoop.current.run(until: Date().addingTimeInterval(settle)) } while !done() && Date() < deadline
        XCTAssertTrue(done(), "\(name) did not finish")
        let stall = meter.stop()
        print(String(format: "PASTE\t%@\tstall_ms\t%.1f", name, stall))
        XCTAssertLessThan(stall, Self.limit, "\(name) stalled the main thread")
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

    /// The control: what a plain multi-line field costs with the same text.
    func testPlainFieldWithABook() throws {
        struct Plain: View {
            @State private var text = ""
            var body: some View { TextField("", text: $text, axis: .vertical).lineLimit(1...5) }
        }
        let window = makeWindow()
        defer { window.isHidden = true }
        let view = host(Plain(), in: window)
        let editor = try XCTUnwrap(DrawerPerformanceTests.descendants(of: view, as: UITextView.self).first)
        editor.becomeFirstResponder()
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        step("plain_paste") { editor.insertText(Self.book(lineBreaks: true)) }
        step("plain_key") { editor.insertText("a") }
    }

    func testBookWithLineBreaks() throws { try pasteSendReopen(Self.book(lineBreaks: true), "lines") }

    func testBookInOneLine() throws { try pasteSendReopen(Self.book(lineBreaks: false), "one_line") }

    private func pasteSendReopen(_ book: String, _ name: String) throws {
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
        let view = host(panel(), in: window)
        let editor = try XCTUnwrap(DrawerPerformanceTests.descendants(of: view, as: UITextView.self).first)
        editor.becomeFirstResponder()
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        XCTAssertTrue(editor.isFirstResponder)

        step("\(name)_paste") { editor.insertText(book) }
        XCTAssertEqual(editor.text.utf16.count, book.utf16.count)
        step("\(name)_key") { editor.insertText("a") }
        step("\(name)_send", until: { !app.browserAgent.isRunning }) {
            app.drafts.perform(.send(book, attachedBlock: nil))
        }
        XCTAssertEqual(app.browserAgent.runs.last?.prompt.utf16.count, book.utf16.count)
        window.rootViewController = nil
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        step("\(name)_reopen") { _ = host(panel(), in: window) }
        step("\(name)_show_all") { _ = host(FullTextSheet(text: book), in: window) }
    }
}
