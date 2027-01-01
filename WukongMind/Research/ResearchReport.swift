import Foundation

/// What the app checks in the report of a research, whatever the model wrote: an address that was never read says so.
enum ResearchReport {
    /// A Markdown link's or a bare address.
    private static let address = try! NSRegularExpression(
        pattern: #"\]\(<?(https?://(?:[^\s()<>]|\([^\s()<>]*\))+)>?(?:\s+"[^"]*")?\)|(?<![(<\[\w])<?(https?://(?:[^\s()<>\[\]]|\([^\s()<>]*\))+)>?"#, options: .caseInsensitive
    )

    static var notReadMark: String {
        String(localized: "(not read)", comment: "After a link in the report of a research: the page was never opened. Keep the brackets")
    }

    static func marked(_ text: String, pages: [ResearchPage]) -> String {
        var result = text
        for match in address.matches(in: text, range: NSRange(text.startIndex..., in: text)).reversed() {
            let link = Range(match.range(at: 1), in: text), bare = Range(match.range(at: 2), in: text)
            guard let found = link ?? bare, var end = Range(match.range, in: text)?.upperBound else { continue }
            var raw = String(text[found])
            if link == nil {
                // The full stop after a bare address is the sentence's.
                while let last = raw.last, ".,;:!?。，；：！？、".contains(last) { raw.removeLast(); end = text.index(before: end) }
            }
            guard let url = URL(string: raw), !isRead(url, pages: pages), !text[end...].hasPrefix(" " + notReadMark) else { continue }
            result.insert(contentsOf: " " + notReadMark, at: result.index(result.startIndex, offsetBy: text.distance(from: text.startIndex, to: end)))
        }
        return result
    }

    static func page(for url: URL, in pages: [ResearchPage]) -> ResearchPage? {
        let key = ResearchLinks.key(url)
        let found = pages.filter { page in
            [page.asked, page.url].contains { address in
                guard let read = URL(string: address).map(ResearchLinks.key) else { return false }
                // A post of a thread that was read is at the thread's address and a number.
                return read == key || (isThread(read) && key.hasPrefix(read + "/") && key.dropFirst(read.count + 1).allSatisfy(\.isNumber))
            }
        }
        // An address that failed may have led to one that was read later.
        return found.first { $0.outcome != .failed } ?? found.first
    }

    /// A Discourse topic, `/t/slug/12` or `/t/12`. Under any other address a number is another page.
    private static func isThread(_ key: String) -> Bool {
        key.range(of: #"^https?://[^?#]+/t/(?:[^/?#]+/)?[0-9]+$"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func isRead(_ url: URL, pages: [ResearchPage]) -> Bool {
        page(for: url, in: pages).map { $0.outcome != .failed } ?? false
    }
}

extension ResearchSummary {
    /// "Page read", "Could not open" or "Not read", for a source of its report.
    func state(of url: URL) -> String {
        ResearchReport.page(for: url, in: pages)?.stateText
            ?? String(localized: "Not read", comment: "State of a source of a research's report: the page was never opened")
    }
}

extension ResearchRecord {
    /// For a chat that goes on from the saved report: what its pages said, as web content. Nil when there are no notes.
    var notesForChat: String? {
        let pages = summary.pages.filter { notes[$0.asked] != nil }.map { ResearchDesk.text(of: $0, notes: notes[$0.asked]) }
        guard !pages.isEmpty else { return nil }
        return "Notes of the pages read for it:\n" + UntrustedWebContent.wrap(pages.joined(separator: "\n\n"), toolName: ResearchTool.read) + "\n\n"
    }
}
