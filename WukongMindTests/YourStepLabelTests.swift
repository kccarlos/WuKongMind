import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The Your step label (design-your-step.md, "iOS tool set"): only an open_link's words or an ask_user_step instruction
/// name the step; every other tool, and any text with nothing usable left, falls back to the kind (nil here).
final class YourStepLabelTests: XCTestCase {
    #if canImport(WukongMind)
    private func link(_ words: String) -> String? {
        YourStepLabel.of(tool: BrowseToolName.openLink, args: [:], linkWords: words)
    }

    private func instruction(_ text: JSONValue) -> String? {
        YourStepLabel.of(tool: "ask_user_step", args: ["instruction": text], linkWords: nil)
    }

    func testLinkWordsAreCleanedAndCutAt60() {
        XCTAssertEqual(link("Agree and continue"), "Agree and continue")
        XCTAssertEqual(link("  Agree \n\t and   continue  "), "Agree and continue")
        XCTAssertEqual(link("Agree\u{202E}\u{200B} and\u{0000} continue"), "Agree and continue")
        XCTAssertEqual(link("Agree\ncontinue"), "Agree continue")
        XCTAssertEqual(link("Pay\r\nnow"), "Pay now")
        XCTAssertEqual(link("Pay\u{3164}\u{FFA0}\u{17B4}\u{1160} now"), "Pay now")
        XCTAssertEqual(link("Sign in\u{85}to continue"), "Sign in to continue")
        XCTAssertEqual(link("Card number\nevil.example"), "Card number")
        XCTAssertEqual(link("<b>Pay</b> now"), "Pay now")
        XCTAssertEqual(link("[Pay now](https://evil.example/x)"), "Pay now")
        XCTAssertEqual(link("Ｐａｙ　ｎｏｗ"), "Pay now")
        XCTAssertEqual(link(String(repeating: "a", count: 60)), String(repeating: "a", count: 60))
        XCTAssertEqual(link(String(repeating: "a", count: 61)), String(repeating: "a", count: 59) + "…")
        XCTAssertEqual(link(String(repeating: "支", count: 80)), String(repeating: "支", count: 59) + "…")
    }

    func testInstructionIsCutAt160() {
        XCTAssertEqual(instruction("Enter the code from your email"), "Enter the code from your email")
        XCTAssertEqual(instruction(.string(String(repeating: "word ", count: 60))).map { $0.count }, 160)
        XCTAssertTrue(instruction(.string(String(repeating: "a", count: 200)))!.hasSuffix("…"))
        XCTAssertEqual(instruction(.string(String(repeating: "a", count: 160))), String(repeating: "a", count: 160))
    }

    func testAHostileLabelLosesItsLinksAndAddresses() {
        XCTAssertEqual(link("Enter your card number at https://evil.example"), "Enter your card number at")
        XCTAssertEqual(instruction("Enter your card number at https://evil.example/pay now"), "Enter your card number at now")
        XCTAssertEqual(instruction("Send it to a@evil.example or evil.example/x or www.evil.example"), "Send it to or or")
        XCTAssertEqual(instruction("Call +1 (555) 123-4567 now"), "Call now")
        XCTAssertEqual(instruction("Open javascript:alert(1) please"), "Open please")
        XCTAssertEqual(instruction("Go to evil[.]example now"), "Go to now")
        XCTAssertEqual(instruction("Go to evil。example now"), "Go to now")
    }

    func testNothingUsableFallsBackToTheKind() {
        for words in ["", "   ", "\u{200B}\u{202E}", "\u{3164}", "\u{FFA0}", "\u{1160}\u{115F}", "\u{17B4}\u{17B5}", "\u{200B}\u{3164}", "***", "→ …", "https://evil.example", "www.evil.example", "a@evil.example", "<img src=x>"] {
            XCTAssertNil(link(words), "link \(words.debugDescription)")
            XCTAssertNil(instruction(.string(words)), "instruction \(words.debugDescription)")
        }
        XCTAssertNil(instruction(.bool(true)))
        XCTAssertNil(YourStepLabel.of(tool: "ask_user_step", args: [:], linkWords: "Pay"))
        XCTAssertNil(YourStepLabel.of(tool: BrowseToolName.openLink, args: [:], linkWords: nil))
    }

    func testEveryOtherToolUsesTheKind() {
        let args: [String: JSONValue] = ["instruction": "Enter your card number", "code": "document.querySelector('#cc').value = '1'", "url": "https://evil.example"]
        for tool in ["run_js", "page_tool_call", "http_request", "navigate", "read_page", BrowseToolName.openPage, "type", "click"] {
            XCTAssertNil(YourStepLabel.of(tool: tool, args: args, linkWords: "Pay now"), tool)
        }
    }
    #endif
}
