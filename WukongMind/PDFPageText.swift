import Foundation
import PDFKit

// MARK: - The text of a PDF open in the tab
//
// - `PDFPageRange`      the `pages` argument of `read_page` and `tabs`
// - `PDFTextReader`     opens the file and takes the text out, page by page, off the main thread
// - `PDFPagesText`      one part of it, with the numbers the app's note is made from
//
// AgentBridge+PDF.swift gets the file's bytes from the web view.

/// "12", "3-8", or "10-" for page 10 and as many after it as fit.
struct PDFPageRange: Equatable, Sendable {
    var first: Int
    var last: Int?

    init(first: Int, last: Int? = nil) {
        self.first = first
        self.last = last
    }

    /// Nil for anything else, and for page 0 or a range that runs backwards.
    init?(_ text: String) {
        let parts = text.replacingOccurrences(of: "–", with: "-").split(separator: "-", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
        guard let start = parts.first.flatMap({ Int($0) }), start >= 1, parts.count <= 2 else { return nil }
        first = start
        if parts.count == 1 {
            last = start
        } else if !parts[1].isEmpty {
            guard let end = Int(parts[1]), end >= start else { return nil }
            last = end
        }
    }
}

enum PDFTextError: LocalizedError, Equatable, Sendable {
    case tooLarge
    case locked
    case broken
    case unavailable
    case noSuchPage(Int, count: Int)
    case notAPDF

    var errorDescription: String? {
        switch self {
        case .tooLarge:
            "This PDF is larger than \(PDFTextReader.maxBytes / 1_000_000) MB, too large for the app to read. Tell the user."
        case .locked:
            "This PDF is protected with a password, so the app can't read its text. Tell the user; don't ask for the password."
        case .broken:
            "This PDF is damaged and can't be read. Tell the user."
        case .unavailable:
            "The browser didn't give the PDF's contents. Reload the page once, then tell the user if it still fails."
        case .noSuchPage(let page, let count):
            "There is no page \(page): this PDF has \(count) \(count == 1 ? "page" : "pages")."
        case .notAPDF:
            "'pages' is only for a PDF, and this page is not one. Leave it out."
        }
    }
}

struct PDFPagesText: Equatable, Sendable {
    /// Each page after a "[Page n]" line.
    var text: String
    var first: Int
    var last: Int
    var pageCount: Int
    /// Pages in the part where no words were found.
    var emptyPages: [Int] = []
    /// Pages whose words were recognized in a picture (`PDFPageScan`).
    var scannedPages: [Int] = []
    /// The page that was cut because it alone is longer than a part may be.
    var cutPage: Int?

    var summary: String { first == last ? "PDF page \(first) of \(pageCount)" : "PDF pages \(first)-\(last) of \(pageCount)" }
}

/// Keeps the file open between reads: a long PDF is read in several parts.
actor PDFTextReader {
    static let maxBytes = 50_000_000
    /// About as much as one part of a long page.
    static let defaultPartLength = 12_000

    private let document: PDFDocument
    private let scan: @Sendable (PDFPage) -> String

    init(data: Data, scan: @escaping @Sendable (PDFPage) -> String = PDFPageScan.words) throws {
        guard data.count <= Self.maxBytes else { throw PDFTextError.tooLarge }
        guard let document = PDFDocument(data: data) else { throw PDFTextError.broken }
        guard !document.isLocked else { throw PDFTextError.locked }
        guard document.pageCount > 0 else { throw PDFTextError.broken }
        self.document = document
        self.scan = scan
    }

    /// Opening a long file takes a moment: never on the main thread.
    nonisolated static func open(_ data: Data) async throws -> PDFTextReader {
        try await Task.detached(priority: .userInitiated) { try PDFTextReader(data: data) }.value
    }

    /// The pages of `range` (default: from page 1) that fit into `maxLength` characters, at least one.
    /// `marksPages` false: the plain words, for reading aloud.
    func read(_ range: PDFPageRange?, maxLength: Int, marksPages: Bool = true) throws -> PDFPagesText {
        let count = document.pageCount
        let first = range?.first ?? 1
        guard first <= count else { throw PDFTextError.noSuchPage(first, count: count) }
        let wanted = min(range?.last ?? count, count)
        var part = PDFPagesText(text: "", first: first, last: first, pageCount: count)
        if first == 1, marksPages, let title = Self.title(of: document) { part.text = "Title: \(title)\n\n" }
        var length = part.text.count
        var pictures = 0
        for number in first...wanted {
            try Task.checkCancellation()
            // PDFKit leaves a lot of autoreleased memory behind for each page.
            var body = autoreleasepool { Self.cleaned(document.page(at: number - 1)?.string ?? "") }
            let isPicture = body.isEmpty
            if isPicture {
                if pictures < (marksPages ? PDFPageScan.pagesPerPart : PDFPageScan.pagesForReadingAloud) {
                    pictures += 1
                    body = autoreleasepool { document.page(at: number - 1).map { Self.cleaned(scan($0)) } ?? "" }
                } else if marksPages {
                    break
                }
            }
            var section = (marksPages ? "[Page \(number)]\n" + (body.isEmpty ? "(no text on this page)" : body) : body) + "\n\n"
            let size = section.count
            if length + size > maxLength {
                guard number == first else { break }
                section = String(section.prefix(max(1, maxLength - length)))
                part.cutPage = number
            }
            if body.isEmpty { part.emptyPages.append(number) } else if isPicture { part.scannedPages.append(number) }
            part.text += section
            part.last = number
            length += size
            if part.cutPage != nil { break }
        }
        part.text = part.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return part
    }

    private static func title(of document: PDFDocument) -> String? {
        let raw = document.documentAttributes?[PDFDocumentAttribute.titleAttribute] as? String ?? ""
        let title = raw.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return title.isEmpty ? nil : String(title.prefix(200))
    }

    /// Without the null and replacement characters some fonts give, and without long runs of empty lines.
    private static func cleaned(_ text: String) -> String {
        text.replacingOccurrences(of: "\u{0}", with: "")
            .replacingOccurrences(of: #"[ \t]+\n"#, with: "\n", options: .regularExpression)
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
