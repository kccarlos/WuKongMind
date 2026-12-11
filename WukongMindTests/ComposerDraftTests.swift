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
        XCTAssertEqual(editor.text, "another question")

        // The footer leaves the screen and comes back: the draft is parked and returned.
        editor.insertText("?")
        window.rootViewController = nil
        settle()
        XCTAssertEqual(app.drafts.parked, "another question?")
        editor = try open()
        XCTAssertEqual(editor.text, "another question?")

        app.drafts.perform(.send(editor.text, attachedBlock: nil))
        settle()
        XCTAssertEqual(editor.text, "")
        XCTAssertEqual(app.browserAgent.runs.last?.prompt, "another question?")
    }
}
