import UIKit
import WebKit

// MARK: - Reading the PDF the tab shows

extension AgentBridge {
    /// The open file is dropped this long after its last read; a 50 MB file is not kept for a tab nobody asks about.
    nonisolated static let openPDFLifetime: Duration = .seconds(120)

    /// A part of the PDF in the tab; nil when the tab shows a web page.
    func readPDF(pages: PDFPageRange?, maxLength: Int?) async throws -> PDFPagesText? {
        guard try await showsPDF() else { return nil }
        return try await pdfReader().read(pages, maxLength: maxLength ?? PDFTextReader.defaultPartLength)
    }

    /// The PDF's words without page marks, for reading aloud; nil on a web page.
    func readPDFWords(maxLength: Int) async throws -> String? {
        guard try await showsPDF() else { return nil }
        return try await pdfReader().read(nil, maxLength: maxLength, marksPages: false).text
    }

    func showsPDF() async throws -> Bool {
        let type = try await callAsyncJS(
            script: "return document.contentType;", arguments: [:], world: Self.isolatedWorld, timeout: Self.defaultJSTimeout
        )
        return type as? String == "application/pdf"
    }

    private func pdfReader() async throws -> PDFTextReader {
        defer { scheduleClosingPDF() }
        if let openPDF { return openPDF }
        let document = documentNumber
        let reader = try await PDFTextReader.open(try await shownFile())
        // Another page came while the file was read: its text is not this page's.
        guard document == documentNumber else { throw PDFTextError.unavailable }
        openPDF = reader
        return reader
    }

    /// The file the web view loaded and shows. Never asks the site again: a second request could bring another file, or
    /// do something twice.
    private func shownFile() async throws -> Data {
        guard let webView else { throw AgentBridgeError.webViewUnavailable }
        if let size = try await cachedSize() {
            guard size <= PDFTextReader.maxBytes else { throw PDFTextError.tooLarge }
        }
        let archive: Data? = try? await withCheckedThrowingContinuation { continuation in
            webView.createWebArchiveData { continuation.resume(with: $0) }
        }
        let url = webView.url?.absoluteString
        if let archive, let file = await Task.detached(priority: .userInitiated, operation: { Self.file(in: archive, of: url) }).value {
            return file
        }
        return try await printedCopy(of: webView)
    }

    /// Takes the file out of WebKit's memory, which also puts it into the page's archive, and gives its size. Nil when
    /// WebKit no longer has it, or the site keeps the page from reading itself (`Content-Security-Policy: sandbox`).
    private func cachedSize() async throws -> Int? {
        try await callAsyncJS(
            script: """
            try {
              const response = await fetch(location.href, { cache: "only-if-cached", mode: "same-origin" });
              return response.ok ? (await response.blob()).size : null;
            } catch (_) { return null; }
            """,
            arguments: [:], world: Self.isolatedWorld, timeout: Self.defaultJSTimeout
        ) as? Int
    }

    /// The PDF in a web archive of its tab: the page itself, or what the page embeds, by the iOS version.
    nonisolated static func file(in archive: Data, of url: String?) -> Data? {
        guard let plist = try? PropertyListSerialization.propertyList(from: archive, format: nil) as? [String: Any] else { return nil }
        let parts = [plist["WebMainResource"] as? [String: Any]].compactMap { $0 } + (plist["WebSubresources"] as? [[String: Any]] ?? [])
        return parts.first { part in
            part["WebResourceMIMEType"] as? String == "application/pdf" && part["WebResourceURL"] as? String == url
                && (part["WebResourceData"] as? Data)?.prefix(1_024).range(of: Data("%PDF".utf8)) != nil
        }?["WebResourceData"] as? Data
    }

    /// The second way: the pages as the web view prints them, one sheet for each, with their text.
    private func printedCopy(of webView: WKWebView) async throws -> Data {
        let printer = SheetPrinter()
        printer.addPrintFormatter(webView.viewPrintFormatter(), startingAtPageAt: 0)
        let count = printer.numberOfPages
        guard count > 0 else { throw PDFTextError.unavailable }
        let data = NSMutableData()
        // Drawn page by page with pauses, so a long file does not hold the main thread; not UIKit's shared context, which
        // other drawing could change in between.
        guard let consumer = CGDataConsumer(data: data), let context = CGContext(consumer: consumer, mediaBox: nil, nil) else {
            throw PDFTextError.unavailable
        }
        printer.prepare(forDrawingPages: NSRange(location: 0, length: count))
        for index in 0..<count {
            try Task.checkCancellation()
            var sheet = SheetPrinter.sheet
            context.beginPage(mediaBox: &sheet)
            context.translateBy(x: 0, y: sheet.height)
            context.scaleBy(x: 1, y: -1)
            UIGraphicsPushContext(context)
            printer.drawPage(at: index, in: sheet)
            UIGraphicsPopContext()
            context.endPage()
            guard data.length <= PDFTextReader.maxBytes else { throw PDFTextError.tooLarge }
            await Task.yield()
        }
        context.closePDF()
        return data as Data
    }

    private func scheduleClosingPDF() {
        closingPDF?.cancel()
        closingPDF = Task { [weak self] in
            try? await Task.sleep(for: Self.openPDFLifetime)
            guard !Task.isCancelled else { return }
            self?.openPDF = nil
        }
    }

    /// Another document is in the web view, or none.
    func forgetPDF() {
        documentNumber += 1
        closingPDF?.cancel()
        closingPDF = nil
        openPDF = nil
    }
}

private final class SheetPrinter: UIPrintPageRenderer {
    static let sheet = CGRect(x: 0, y: 0, width: 612, height: 792)
    override var paperRect: CGRect { Self.sheet }
    override var printableRect: CGRect { Self.sheet }
}
