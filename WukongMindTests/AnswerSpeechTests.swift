import XCTest
@testable import WukongMind

/// What Listen says of an Agent answer, and what a saved answer hands to Copy, Share and Listen.
final class AnswerSpeechTests: XCTestCase {
    /// As the speech engine gets it.
    private func spoken(_ markdown: String) -> String {
        PodcastSpeechCheck.speakable(AnswerSpeech.text(of: markdown))
    }

    func testAnAnswerIsReadWithoutSymbolsOrCitations() {
        let cases: [(markdown: String, spoken: String, line: UInt)] = [
            // Citations in their forms; a link inside a sentence keeps its words.
            ("It wears out [S1](https://a.example/t/1/14) [S2](https://a.example/t/2).", "It wears out.", #line),
            ("Swap the drive ([N100 boards](https://a.example/t/3), [eMMC](https://a.example/t/2)).", "Swap the drive.", #line),
            ("The fix works #37 ; three agree [4]【5】.", "The fix works; three agree.", #line),
            ("See [the guide](https://a.example/guide) first.", "See the guide first.", #line),
            ("![A chart](https://a.example/c.png)\n\nUp **12%** in *May*.", "Up 12% in May.", #line),
            // A table row by row, each value with its column.
            ("| Phone | Price | Note |\n|---|---|---|\n| Pixel | $799 | |\n| iPhone [S1](https://a.example) | **$999** | new |",
             "Pixel, Price: $799.\niPhone, Price: $999, Note: new.", #line),
            // Code is named; a command that is only words is said.
            ("Run `brew upgrade` or `a && b | c`:\n\n```sh\nfor f in *; do echo \"$f\"; done\n```",
             "Run brew upgrade or :\n(There is code here; see the answer.)", #line),
            // Headings and list items end, so they do not run together; snake_case stays whole.
            ("## Price\n\n- cheap\n- my_file_name\n\n---\n\n## 价格\n\n很便宜", "Price.\ncheap.\nmy_file_name.\n价格。\n很便宜。", #line)
        ]
        for item in cases { XCTAssertEqual(spoken(item.markdown), item.spoken, line: item.line) }
        XCTAssertEqual(AnswerSpeech.text(of: "---\n\n[S1](https://a.example)"), "", "nothing to say")
    }

    func testASavedAnswerHandsOverTheAnswerAndItsFollowUps() {
        var run = AgentRun(siteURL: "https://a.example", goal: "Which one?", provider: .ollama, model: "m")
        XCTAssertEqual(SavedAnswerView.fullText(of: run), "", "a failed run has no actions")
        run.initialAnswer = "The first."
        run.answer = "Yes, still."
        run.followUps = [ChatMessage(role: .user, content: "Sure?"), ChatMessage(role: .assistant, content: "Yes, still.")]
        XCTAssertEqual(SavedAnswerView.fullText(of: run), "The first.\n\nSure?\n\nYes, still.")
    }

    /// Messages stalls on a long inline text: over the limit Share gives a file.
    func testALongSavedAnswerIsSharedAsAFile() async throws {
        let limit = TopicExportFile.inlineCharacterLimit
        for count in [limit - 1, limit] {
            let text = String(repeating: "答", count: count)
            let delivery = try await SavedAnswerActions.delivery(of: text)
            XCTAssertEqual(delivery, .text(text, slug: "answer"))
        }
        let long = String(repeating: "答", count: limit + 1)
        guard case .file(let url) = try await SavedAnswerActions.delivery(of: long) else { return XCTFail("The text itself is shared.") }
        XCTAssertEqual(url.lastPathComponent, "wukongmind-answer.txt")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), long)
        TopicExportFile.removeTemporaryFile(at: url)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path))
    }
}
