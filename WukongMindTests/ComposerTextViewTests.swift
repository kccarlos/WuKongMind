import SwiftUI
import XCTest
@testable import WukongMind

/// The composer's box (task LT4): its height, its Return key and its focus.
@MainActor
final class ComposerTextViewTests: XCTestCase {
    private var window: UIWindow!
    private var sent = 0

    override func setUp() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        sent = 0
    }

    override func tearDown() async throws {
        window.isHidden = true
        window.rootViewController = nil
    }

    private func settle() {
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))
    }

    /// Runs the main loop until the state is there; the limit only ends a test that fails.
    private func wait(for what: String, _ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) {
        let limit = Date().addingTimeInterval(10)
        while !condition(), Date() < limit {
            RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertTrue(condition(), "Still waiting for \(what).", file: file, line: line)
    }

    private func host(_ draft: ComposerDraft, isRunning: Bool = false, room: CGFloat? = nil) throws -> UITextView {
        let box = VStack {
            Spacer()
            AssistantComposer(draft: draft, isRunning: isRunning, onSend: { [weak self] in self?.sent += 1 }, onStop: {})
                .frame(maxHeight: room)
                .padding(14)
        }
        let host = UIHostingController(rootView: box)
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        settle()
        return try XCTUnwrap(DrawerPerformanceTests.descendants(of: host.view, as: UITextView.self).first)
    }

    /// What the keyboard's Return does: the delegate is asked, and the line goes in if it agrees.
    /// `insertText` alone does not ask it.
    private func pressReturn(_ editor: UITextView) {
        if editor.delegate?.textView?(editor, shouldChangeTextIn: editor.selectedRange, replacementText: "\n") != false {
            editor.insertText("\n")
        }
        settle()
    }

    func testTheBoxGrowsFromOneToFiveLinesAndShrinksBack() throws {
        let draft = ComposerDraft()
        let editor = try host(draft)
        let one = editor.bounds.height
        let font = try XCTUnwrap(editor.font)
        func tall(_ lines: CGFloat) -> CGFloat { lines * font.lineHeight + (lines - 1) * font.leading + editor.textContainerInset.top + editor.textContainerInset.bottom }
        XCTAssertEqual(one, tall(1), accuracy: 1)
        editor.insertText("a\nb\nc".replacingOccurrences(of: "\n", with: "\u{2028}"))
        settle()
        XCTAssertEqual(editor.bounds.height, tall(3), accuracy: 1)
        XCTAssertEqual(editor.contentOffset.y, 0, "The first line must stay in view")
        draft.set(Array(repeating: "line", count: 12).joined(separator: "\n"))
        settle()
        let five = editor.bounds.height
        XCTAssertEqual(five, tall(5), accuracy: 1)
        draft.set(String(repeating: "a long book ", count: 20_000))
        settle()
        XCTAssertEqual(editor.bounds.height, five, accuracy: 1)
        draft.set("")
        settle()
        XCTAssertEqual(editor.bounds.height, one, accuracy: 1)
    }

    func testReturnSendsWhateverTheSize() throws {
        for text in ["hello", String(repeating: "a", count: 200_000)] {
            let draft = ComposerDraft()
            let editor = try host(draft)
            draft.set(text)
            pressReturn(editor)
            XCTAssertEqual(editor.textStorage.length, text.utf16.count, "Return must not add a line")
        }
        XCTAssertEqual(sent, 2)
    }

    func testReturnWithOnlySpacesDoesNothing() throws {
        let draft = ComposerDraft()
        let editor = try host(draft)
        editor.insertText("  ")
        pressReturn(editor)
        XCTAssertEqual(editor.text, "  ")
        XCTAssertEqual(sent, 0)
        XCTAssertFalse(draft.hasText)
        XCTAssertFalse(draft.isEmpty)
    }

    func testReturnSendsWhileARunIsGoing() throws {
        let editor = try host(ComposerDraft(), isRunning: true)
        editor.insertText("next")
        pressReturn(editor)
        XCTAssertEqual(editor.text, "next", "Return must not add a line")
        XCTAssertEqual(sent, 1)
    }

    func testReturnThatCommitsMarkedTextDoesNotSend() throws {
        let editor = try host(ComposerDraft())
        editor.becomeFirstResponder()
        editor.setMarkedText("pin", selectedRange: NSRange(location: 3, length: 0))
        XCTAssertNotNil(editor.markedTextRange)
        let allowed = editor.delegate?.textView?(editor, shouldChangeTextIn: editor.selectedRange, replacementText: "\n")
        XCTAssertEqual(allowed, true, "The input method keeps its Return")
        XCTAssertEqual(sent, 0)
    }

    func testAPastedNewLineNeverSends() throws {
        let editor = try host(ComposerDraft())
        editor.becomeFirstResponder()
        editor.insertText("question")
        for pasted in ["\n", "one\ntwo\n"] {
            UIPasteboard.general.string = pasted
            editor.paste(nil)
            settle()
        }
        XCTAssertEqual(editor.text, "question\none\ntwo\n")
        XCTAssertEqual(sent, 0)
    }

    /// Largest text with the keyboard up: less room than the lines need.
    func testWithLittleRoomTheTextScrollsInTheBox() throws {
        let draft = ComposerDraft()
        draft.set(Array(repeating: "line", count: 5).joined(separator: "\n"))
        let editor = try host(draft, room: 60)
        XCTAssertLessThanOrEqual(editor.bounds.height, 60.5)
        XCTAssertGreaterThan(editor.contentSize.height, editor.bounds.height)
    }

    func testFocusAskedBeforeTheViewExistsIsApplied() throws {
        let draft = ComposerDraft()
        draft.set("kept")
        draft.isFocused = true
        let editor = try host(draft)
        XCTAssertTrue(editor.isFirstResponder)
        XCTAssertTrue(draft.isFocused)
        XCTAssertEqual(editor.text, "kept")
    }

    func testFocusAndFirstResponderFollowEachOther() throws {
        let draft = ComposerDraft()
        let editor = try host(draft)
        XCTAssertFalse(editor.isFirstResponder)
        draft.isFocused = true
        settle()
        XCTAssertTrue(editor.isFirstResponder)
        draft.isFocused = false
        settle()
        XCTAssertFalse(editor.isFirstResponder)
        editor.becomeFirstResponder()
        settle()
        XCTAssertTrue(draft.isFocused)
        editor.resignFirstResponder()
        settle()
        XCTAssertFalse(draft.isFocused)
        XCTAssertFalse(editor.isFirstResponder)
    }

    /// Taking the keyboard inside SwiftUI's own update froze the app (`applyFocusAfterUpdate`).
    func testTheKeyboardIsTakenAndGivenUpAfterTheUpdate() throws {
        let draft = ComposerDraft()
        let editor = try XCTUnwrap(host(draft) as? ComposerUITextView)
        for wants in [true, false] {
            draft.isFocused = wants
            window.rootViewController?.view.setNeedsLayout()
            window.rootViewController?.view.layoutIfNeeded()
            XCTAssertEqual(editor.wantsFocus, wants, "The update did not run.")
            XCTAssertEqual(editor.isFirstResponder, !wants, "Changed inside the update.")
            wait(for: "the keyboard \(wants ? "taken" : "given up")") { editor.isFirstResponder == wants }
        }
    }

    func testTheBoxKeepsItsNameAndKeyboard() throws {
        let editor = try host(ComposerDraft())
        XCTAssertEqual(editor.accessibilityIdentifier, "agentPromptInput")
        XCTAssertEqual(editor.accessibilityLabel, "Ask the Agent…")
        XCTAssertEqual(editor.returnKeyType, .send)
        XCTAssertTrue(editor.adjustsFontForContentSizeCategory)
        XCTAssertEqual(editor.font, .preferredFont(forTextStyle: .subheadline))
    }
}
