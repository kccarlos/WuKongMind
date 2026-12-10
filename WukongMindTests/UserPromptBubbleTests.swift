import SwiftUI
import XCTest
@testable import WukongMind

@MainActor
final class UserPromptBubbleTests: XCTestCase {
    func testOnlyALongPromptIsCut() {
        let fits = String(repeating: "a", count: 2_000)
        XCTAssertNil(UserPromptBubble.preview(of: ""))
        XCTAssertNil(UserPromptBubble.preview(of: fits))
        XCTAssertEqual(UserPromptBubble.preview(of: fits + "b"), fits + "…")
        // The cut lands between characters, never inside one.
        let wide = String(repeating: "👨‍👩‍👧‍👦书", count: 1_001)
        XCTAssertEqual(UserPromptBubble.preview(of: wide), String(repeating: "👨‍👩‍👧‍👦书", count: 1_000) + "…")
    }

    /// Return sends; a draft over 50,000 bytes is not recounted on every key, so there it only breaks the line.
    func testReturnSendsUpToTheLargeDraftLimit() throws {
        for (length, sends) in [(50_000 - 1, 1), (50_000, 0)] {
            var sent = 0
            struct Box: View {
                @State var draft: String
                @FocusState var focused: Bool
                let onSend: () -> Void
                var body: some View {
                    AssistantComposer(draft: $draft, focused: $focused, isRunning: false, onSend: onSend, onStop: {})
                        .onAppear { focused = true }
                }
            }
            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            defer { window.isHidden = true }
            let host = UIHostingController(rootView: Box(draft: String(repeating: "a", count: length)) { sent += 1 })
            window.rootViewController = host
            window.makeKeyAndVisible()
            RunLoop.current.run(until: Date().addingTimeInterval(1))
            let editor = try XCTUnwrap(DrawerPerformanceTests.descendants(of: host.view, as: UITextView.self).first)
            editor.selectedRange = NSRange(location: length, length: 0)
            editor.insertText("\n")
            RunLoop.current.run(until: Date().addingTimeInterval(1))
            XCTAssertEqual(sent, sends, "\(length) bytes")
        }
    }

    func testTheWholeTextIsInThePieces() {
        let lines = String(repeating: "one line of a book 😕\r\n", count: 500)
        let unbroken = String(repeating: "x", count: 4_001)
        for text in ["", "short", lines, unbroken] {
            let pieces = FullTextSheet.pieces(of: text)
            XCTAssertEqual(pieces.joined(), text)
            XCTAssertTrue(pieces.allSatisfy { $0.count <= 2_000 })
        }
        XCTAssertTrue(FullTextSheet.pieces(of: lines).dropLast().allSatisfy { $0.last?.isNewline == true })
        XCTAssertEqual(FullTextSheet.pieces(of: unbroken).map(\.count), [2_000, 2_000, 1])
    }
}
