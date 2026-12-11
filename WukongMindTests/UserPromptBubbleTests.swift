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
