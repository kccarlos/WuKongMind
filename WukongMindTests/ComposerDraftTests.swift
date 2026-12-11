import SwiftUI
import XCTest
@testable import WukongMind

/// What gets into the composer from outside (task LT4): fills, kept and parked questions,
/// clears and dictation, also while the keyboard holds marked text.
@MainActor
final class ComposerDraftTests: XCTestCase {
    private func mounted(_ draft: ComposerDraft) -> ComposerUITextView {
        let view = ComposerUITextView()
        draft.attach(view)
        return view
    }

    private func mark(_ view: UITextView) {
        view.setMarkedText("pin", selectedRange: NSRange(location: 3, length: 0))
        XCTAssertNotNil(view.markedTextRange)
    }

    func testAWriteReplacesTheBoxAlsoWhileTextIsMarked() {
        let draft = ComposerDraft()
        let view = mounted(draft)
        mark(view)
        draft.set("a suggestion")
        XCTAssertEqual(view.text, "a suggestion")
        XCTAssertNil(view.markedTextRange)
        XCTAssertTrue(draft.hasText)
        mark(view)
        draft.set("")
        XCTAssertEqual(view.text, "")
        XCTAssertTrue(draft.isEmpty)
        XCTAssertFalse(draft.hasText)
    }

    func testTheTextOutlivesTheView() {
        let draft = ComposerDraft()
        draft.set("kept")
        XCTAssertFalse(draft.isEmpty)
        let view = mounted(draft)
        XCTAssertEqual(view.text, "kept")
        view.text = "kept and typed"
        draft.detach(view)
        XCTAssertEqual(draft.text, "kept and typed")
    }

    func testDictationAddsTheTranscriptAfterWhatWasTyped() {
        let draft = ComposerDraft()
        let view = mounted(draft)
        var overridden = 0
        draft.onDictationOverridden = { overridden += 1 }
        draft.set("Please")
        draft.beginDictation()
        mark(view)
        view.text = "Please"
        draft.apply(transcript: "stop")
        draft.apply(transcript: "summarize this")
        XCTAssertEqual(view.text, DictationText.joined(base: "Please", transcript: "summarize this"))
        XCTAssertNil(view.markedTextRange)
        XCTAssertEqual(overridden, 0)
    }

    func testAWriteOrAKeyEndsDictationAndNoLaterTranscriptOverwritesIt() {
        for typed in [false, true] {
            let draft = ComposerDraft()
            let view = mounted(draft)
            var overridden = 0
            draft.onDictationOverridden = { overridden += 1 }
            draft.beginDictation()
            draft.apply(transcript: "make this")
            if typed {
                view.text = "my own words"
                draft.userEdited()
            } else {
                draft.set("my own words")
            }
            draft.apply(transcript: "make this page dark")
            XCTAssertEqual(view.text, "my own words")
            XCTAssertNil(draft.dictationBase)
            XCTAssertEqual(overridden, 1)
        }
    }

    /// Task CD1: what was typed and not sent is added to, never replaced, outlives the app and
    /// is gone once sent.
    func testUnsentTextSurvivesAQuestionFromElsewhereAndAKillAndIsGoneAfterSending() throws {
        let state = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
            .appendingPathComponent("state.json")
        defer { try? FileManager.default.removeItem(at: state.deletingLastPathComponent()) }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        func wait(_ what: String, until done: () -> Bool) {
            let deadline = Date().addingTimeInterval(10)
            while !done(), Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
            XCTAssertTrue(done(), what)
        }
        func launch() -> AppModel {
            let app = AppModel(store: PersistentStore(fileURL: state))
            app.selectModel(ModelSelection(provider: .ollama, model: "llama3.1"), for: .role(.browserAgent))
            app.browserAgent.configureDebugModelClient(RecordedModelClient([
                .success(AgentModelTurnResponse(text: "Done.", usage: AgentTokenUsage(inputTokens: 1, outputTokens: 1)))
            ]))
            return app
        }
        func open(_ app: AppModel) throws -> UITextView {
            let host = UIHostingController(rootView: AssistantPanel(app: app, onExpand: { _ in }))
            window.rootViewController = host
            window.makeKeyAndVisible()
            host.view.layoutIfNeeded()
            var editor: UITextView?
            wait("the footer is on screen") {
                editor = DrawerPerformanceTests.descendants(of: host.view, as: UITextView.self).first {
                    $0.accessibilityIdentifier == "agentPromptInput"
                }
                return editor != nil && app.drafts.handler != nil
            }
            return try XCTUnwrap(editor)
        }
        func close(_ app: AppModel) {
            window.rootViewController = nil
            wait("the footer left the screen") { app.drafts.handler == nil }
        }
        /// The scene leaves the foreground, the write lands, then iOS ends the app.
        func kill(_ app: AppModel) {
            app.handleScenePhase(.inactive)
            app.flushPendingSaves()
            close(app)
        }
        func expect(_ editor: UITextView, _ text: String, _ row: String) {
            wait(row) { editor.text == text }
            XCTAssertEqual(editor.text, text, row)
        }

        var app = launch()
        var editor = try open(app)
        editor.insertText("my own words")

        app.drafts.goal = "from the address field"
        var expected = "my own words\nfrom the address field"
        expect(editor, expected, "a question while the box is on screen")

        close(app)
        app.drafts.goal = "from Siri"
        expected += "\nfrom Siri"
        editor = try open(app)
        expect(editor, expected, "a question while the box is off screen")

        kill(app)
        app = launch()
        editor = try open(app)
        expect(editor, expected, "killed with the box on screen")

        close(app)
        kill(app)
        app = launch()
        app.drafts.goal = "asked at launch"
        expected += "\nasked at launch"
        editor = try open(app)
        expect(editor, expected, "killed with the box off screen, then asked at launch")

        kill(app)
        app = launch()
        app.drafts.goal = "asked at launch"
        editor = try open(app)
        expect(editor, expected, "the same question again is not repeated")

        app.drafts.perform(.send(editor.text, attachedBlock: nil))
        expect(editor, "", "sent")
        XCTAssertEqual(app.browserAgent.runs.last?.prompt, expected)
        // Killed before the scene ever left the foreground again: only the delete has to land.
        app.flushPendingSaves()
        close(app)
        editor = try open(launch())
        XCTAssertEqual(editor.text, "", "gone after sending")
    }

    /// The panel's own ways into the box, through the real footer.
    func testThePanelPutsTheSameTextInTheBox() throws {
        let app = DrawerPerformanceTests.makeApp(.init(name: "composer-draft"))
        app.selectModel(ModelSelection(provider: .ollama, model: "llama3.1"), for: .role(.browserAgent))
        app.browserAgent.configureDebugModelClient(RecordedModelClient([
            .success(AgentModelTurnResponse(text: "Done.", usage: AgentTokenUsage(inputTokens: 1, outputTokens: 1)))
        ]))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        func settle() { RunLoop.current.run(until: Date().addingTimeInterval(0.5)) }
        func open() throws -> UITextView {
            let host = UIHostingController(rootView: AssistantPanel(app: app, onExpand: { _ in }))
            window.rootViewController = host
            window.makeKeyAndVisible()
            host.view.layoutIfNeeded()
            settle()
            return try XCTUnwrap(DrawerPerformanceTests.descendants(of: host.view, as: UITextView.self).first {
                $0.accessibilityIdentifier == "agentPromptInput"
            })
        }

        app.drafts.goal = "a kept question"
        var editor = try open()
        XCTAssertEqual(editor.text, "a kept question")

        editor.becomeFirstResponder()
        mark(editor)
        app.drafts.perform(.fill("Search this site for "))
        settle()
        XCTAssertEqual(editor.text, "Search this site for ")
        XCTAssertNil(editor.markedTextRange)

        mark(editor)
        app.drafts.goal = "another question"
        settle()
        XCTAssertEqual(editor.text, "Search this site for pin\nanother question")

        // The footer leaves the screen and comes back: the draft is parked and returned.
        editor.insertText("?")
        window.rootViewController = nil
        settle()
        XCTAssertEqual(app.drafts.parked, "Search this site for pin\nanother question?")
        editor = try open()
        XCTAssertEqual(editor.text, "Search this site for pin\nanother question?")

        app.drafts.perform(.send(editor.text, attachedBlock: nil))
        settle()
        XCTAssertEqual(editor.text, "")
        XCTAssertEqual(app.browserAgent.runs.last?.prompt, "Search this site for pin\nanother question?")
    }
}
