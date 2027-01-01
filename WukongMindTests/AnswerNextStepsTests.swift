import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The app's own next steps, from the shape of a finished answer. On the run itself: `NextStepsLoopTests`.
final class AnswerNextStepsTests: XCTestCase {
    private typealias Steps = AnswerNextSteps
    private let filler = String(repeating: "The ferry leaves the old harbor at nine. ", count: 6)

    private func steps(_ answer: String, after question: String = "What's new") -> [String] {
        AnswerNextSteps.steps(after: question, answer: answer)
    }

    func testStepsFollowTheAnswersShape() {
        let links = "- [Night ferries](https://a.example/1) is long.\n- **[Winter tides](https://a.example/2)** is short.\n"
        XCTAssertEqual(steps(filler + "\n\n" + links), [Steps.summarizeFirst, Steps.compare, Steps.more])
        XCTAssertEqual(steps(filler + "\n\n1. [A](https://a.example/1)\n2) [B](https://a.example/2)").first, Steps.summarizeFirst)
        XCTAssertEqual(
            steps(filler + "\n\n" + links + "\n| a | b |\n| --- | --- |\n| 1 | 2 |"), [Steps.summarizeFirst, Steps.more], "it is compared already"
        )
        // Sentences with their sources are not a list of results.
        XCTAssertEqual(steps(filler + "\n\n- It is late [S1](https://a.example/1)\n- [S2](https://a.example/2) says so\n- [S1](https://a.example/1) too"), [Steps.more])
        XCTAssertEqual(steps(filler), [Steps.more])
        XCTAssertEqual(steps(String(repeating: filler, count: 6)), [Steps.shorter])
        XCTAssertEqual(steps(String(repeating: "渡轮九点从老港出发。", count: 12)), [Steps.more])
    }

    func testNoStepsWhereTheyWouldNotHelp() {
        XCTAssertEqual(steps(""), [])
        XCTAssertEqual(steps("Done."), [])
        XCTAssertEqual(steps("See [it](https://a.example/" + String(repeating: "x", count: 400) + ")."), [], "an address is not text")
        XCTAssertEqual(steps(filler + "Which one do you **mean?**"), [])
        XCTAssertEqual(steps(filler + "你要哪一个？"), [])
        XCTAssertEqual(steps(filler, after: Steps.shorter), [])
        XCTAssertEqual(steps(String(repeating: filler, count: 6), after: Steps.more), [])
    }
}
