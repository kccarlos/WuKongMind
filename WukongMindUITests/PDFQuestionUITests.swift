import XCTest

/// The summary suggestion on a PDF: the Agent gets the file's text, page by page. The reading itself: `PDFReadingTests`.
final class PDFQuestionUITests: DCUITestCase {
    func testTheSummarySuggestionReadsAPDF() throws {
        let server = FixtureWordPressServer()
        defer { server.stop() }
        try server.start()
        server.toolChatHandler = { messages in
            guard !messages.contains(where: { ($0["role"] as? String) == "tool" }) else {
                return ["message": ["role": "assistant", "content": "The ferry sails on Thursdays (page 2)."], "done": true, "done_reason": "stop"]
            }
            let call: [String: Any] = ["id": "call_1", "function": ["name": "read_page", "arguments": [String: Any]()]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
        let app = launch(["-dc-open", server.baseURL + "/report.pdf", "-dc-fixture-model", server.baseURL])
        showAssistant(in: app)
        let summarize = any(app, "suggestion-summarize")
        XCTAssertTrue(waitOrDump(summarize, timeout: 30, in: app), "No summary suggestion on a PDF.")
        capture("pdf-suggestion")
        summarize.tap()
        XCTAssertTrue(waitOrDump(app.staticTexts["The ferry sails on Thursdays (page 2)."].firstMatch, timeout: 40, in: app), "No answer.")
        // The line may be broken on the page, so only the marks and the words count.
        let sent = (server.modelRequests.last ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
        XCTAssertTrue(sent.contains("[Page 2] 2 The night ferry sails on Thursdays."), String(sent.suffix(600)))
        capture("pdf-answer")
    }
}
