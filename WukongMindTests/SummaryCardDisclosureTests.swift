import XCTest
@testable import WukongMind

final class SummaryCardDisclosureTests: XCTestCase {
    private let older = UUID(), newest = UUID()

    func testOnlyTheNewestCardIsOpenAndATapWins() {
        let table: [(String, UUID, [UUID: Bool], Bool)] = [
            ("newest", newest, [:], true),
            ("older", older, [:], false),
            ("newest collapsed by a tap", newest, [newest: false], false),
            ("older opened by a tap", older, [older: true], true)
        ]
        for (label, row, choices, open) in table {
            XCTAssertEqual(SummaryCardDisclosure.isOpen(row: row, newest: newest, choices: choices), open, label)
        }
        XCTAssertFalse(SummaryCardDisclosure.isOpen(row: newest, newest: UUID(), choices: [:]), "a newer card collapses this one")
    }

    func testWhileWritingTheLineIsTheLastFinishedSentence() {
        let table: [(String, String, String?)] = [
            ("nothing yet", "", nil),
            ("mid sentence", "Readers like the new theme", nil),
            ("tail is not shown", "Readers like the theme. They ask for dark", "Readers like the theme."),
            ("heading and bold", "## Overview\n**Main point.** More to", "Main point."),
            ("list marker and citation", "- Prices rose [#12]. Next", "Prices rose."),
            ("CJK", "大家喜欢新主题。还有", "大家喜欢新主题。"),
            ("version number is not an end", "Uses 2.5 mostly", nil)
        ]
        for (label, text, line) in table {
            XCTAssertEqual(SummaryCardDisclosure.newestSentence(in: text), line, label)
        }
    }

    func testCollapsedTakeawayIsTheFirstBodySentenceCut() {
        XCTAssertEqual(SummaryCardDisclosure.takeaway(from: "## Overview\nA short thread. Second."), "A short thread.")
        XCTAssertNil(SummaryCardDisclosure.takeaway(from: "## Overview\n"))
        let long = String(repeating: "word ", count: 60)
        XCTAssertLessThanOrEqual(SummaryCardDisclosure.takeaway(from: long)?.count ?? 999, 141)
    }

    /// A running `summarize_topic` is a card in the run (collapsed, writing), and the top above the bubble stays empty.
    func testARunningSummarizeTopicRendersInTheRunNotAboveTheBubble() {
        var row = BrowserAgentToolCallRow(callID: "c", runID: UUID(), stepNumber: 1, toolName: "summarize_topic",
                                          argumentSummary: "Dark mode", argumentsJSON: "{\"url\":\"https://example.com/t/1\"}")
        row.isRunning = true
        XCTAssertEqual(BrowserAgentRunsView.capabilityEntry(for: row), .writing(id: row.id, title: "Dark mode", arguments: row.argumentsJSON))
        row.isError = true
        XCTAssertNil(BrowserAgentRunsView.capabilityEntry(for: row), "a failed call leaves no card")
        row.isError = false
        row.toolName = "read_topic"
        XCTAssertNil(BrowserAgentRunsView.capabilityEntry(for: row))

        let out = SummaryPresentation.resolve(.init(jobState: .running, hasStreamText: true, cardRow: .pending(row.id), hasConversation: true))
        XCTAssertEqual(out.top, .none)
        XCTAssertEqual(out.card, .running(rowID: row.id))
    }
}
