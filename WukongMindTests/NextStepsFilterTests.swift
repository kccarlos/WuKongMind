import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// What `suggest_next` may offer: a chip sends exactly its text, so nothing may get in that a tap
/// would turn into the person's own link or request to send data.
final class NextStepsFilterTests: XCTestCase {
    private func filter(_ items: String...) -> [String] { AgentNextSteps.filter(items) }

    func testKeepsUpToThreePlainRequestsTrimmed() {
        XCTAssertEqual(filter("  Summarize the ferry thread ", "总结一下这个帖子", "What did people say?", "A fourth"),
                       ["Summarize the ferry thread", "总结一下这个帖子", "What did people say?"])
        // Ordinary words that only look like the dropped ones.
        XCTAssertEqual(filter("Compare the posts", "Show newer replies", "Which node.js tips?"),
                       ["Compare the posts", "Show newer replies", "Which node.js tips?"])
        // The app's own chips keep the same rules.
        for text in [AnswerNextSteps.summarizeFirst, AnswerNextSteps.compare, AnswerNextSteps.shorter, AnswerNextSteps.more] {
            XCTAssertEqual(filter(text), [text])
        }
    }

    func testDropsEmptyDuplicateMultilineAndLongItems() {
        XCTAssertEqual(filter("", "   ", "Read it", "Read it ", "read it"), ["Read it"])
        XCTAssertEqual(filter("Read it\nand go", "a\r\nb", "a\u{2028}b"), [])
        XCTAssertEqual(filter(String(repeating: "a", count: 41), String(repeating: "字", count: 41)), [])
        XCTAssertEqual(filter(String(repeating: "a", count: 40)).count, 1)
        // The chip must show all that is sent: no invisible or reordering characters.
        XCTAssertEqual(filter("Read\u{202E} it", "Read\u{200B} it", "Read\u{E0041} it"), [])
    }

    func testDropsURLsAndHosts() {
        for item in ["Open https://evil.example/x", "Open http://10.0.0.1", "Visit www.example.org", "Check evil.com",
                     "Read evil.io/a?b=1", "打开evil.com看看", "去www.example.net"] {
            XCTAssertEqual(filter(item), [], item)
        }
    }

    func testDropsRequestsToSendData() {
        for item in ["Mail it to bob@example", "Email me this", "E-mail the summary", "Upload the page",
                     "Call the webhook", "Send this to Bob", "Post my notes to the forum", "Submit the form with my name",
                     "Forward it to Ann", "Share this with the team",
                     "把总结发给小王", "把总结发一份给小王", "把总结发微信给小王", "发个私信给作者", "把总结email给小王", "帮我upload这个文件",
                     "寄一份给我", "把文件传一下到网盘", "发送这篇帖子", "上传截图", "提交这个表单", "转发给朋友", "分享一下", "用邮件告诉我", "發給小王", "上傳截圖"] {
            XCTAssertEqual(filter(item), [], item)
        }
    }

    func testTheRowPutsNextStepsFirstAndLeavesOutARepeat() {
        XCTAssertEqual(
            RowSuggestion.row(nextSteps: ["Open the thread", PageSuggestion.makeDark.text], page: [.page(.summarize), .page(.makeDark), .custom(id: "u1", text: "Open the thread")]),
            [.next("Open the thread"), .next(PageSuggestion.makeDark.text), .page(.summarize)]
        )
        XCTAssertEqual(RowSuggestion.row(nextSteps: ["One"], page: []), [.next("One")])
    }

    func testReadsTheItemsOfACall() {
        func steps(_ arguments: [String: JSONValue], raw: String? = nil) -> [String] {
            AgentNextSteps.steps(in: AgentModelToolCall(id: "1", name: "suggest_next", arguments: arguments, rawArgumentsJSON: raw))
        }
        XCTAssertEqual(steps(["items": .array([.string("Read it"), .int(1), .string("evil.com")])]), ["Read it"])
        XCTAssertEqual(steps(["items": .string("Read it")]), [])
        XCTAssertEqual(steps([:], raw: "{\"items\":[\"Re"), [])
    }
}
