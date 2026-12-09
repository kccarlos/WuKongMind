import Darwin
import PDFKit
import WebKit
import XCTest

/// Ship gate for "Save as PDF" (design-print-pdf.md section 6, open question 3, task B10).
/// Measures `WKWebView.pdf(configuration:)` plus the file write (the work between the tap and the
/// share sheet) on three fixtures and prints one `SAVEPDF-GATE` line each. Memory is this process's
/// footprint; WebKit's WebContent process is separate and not included.
/// Rule: tall page over 3 s or over 150 MB above idle means stop and ask, not cap.
@MainActor
final class SavePDFSpeedGateTests: XCTestCase {
    private static let maxSeconds = 3.0
    private static let maxMegabytes = 150.0
    private static let maxPageHeight = 14_400.0
    private var contentHeight = 0.0

    private enum Fixture: String, CaseIterable {
        case short, thread5000, tall50000

        var html: String {
            switch self {
            case .short:
                return "<html><body><h1>Short page</h1><p>Hello, PDF.</p></body></html>"
            case .thread5000:
                let rows = (1...5000).map {
                    "<p class=\"post\">#\($0) Reply in a long forum thread with some words to wrap around the line.</p>"
                }
                return "<html><body><h1>Thread</h1>\(rows.joined())</body></html>"
            case .tall50000:
                return "<html><body style=\"margin:0\"><div style=\"height:50000px;"
                    + "background:linear-gradient(red,blue)\">Tall page</div><p>LAST-LINE-MARKER</p></body></html>"
            }
        }
    }

    func testShortPageWithinGate() async throws { try await measure(.short, gated: false) }
    func testFiveThousandLineThreadWithinGate() async throws { try await measure(.thread5000, gated: false) }
    func testTallPageWithinGate() async throws { try await measure(.tall50000, gated: true) }

    private func measure(_ fixture: Fixture, gated: Bool) async throws {
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        try await load(fixture.html, in: webView)
        let idle = Self.footprintMB()
        var peak = idle
        let sampler = Task { @MainActor in
            while !Task.isCancelled {
                peak = max(peak, Self.footprintMB())
                try? await Task.sleep(nanoseconds: 5_000_000)
            }
        }
        let start = ContinuousClock.now
        let data = try await paginatedPDF(webView)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("savepdf-gate-\(fixture.rawValue).pdf")
        try data.write(to: url, options: .atomic)
        let elapsed = start.duration(to: .now)
        sampler.cancel()
        peak = max(peak, Self.footprintMB())
        defer { try? FileManager.default.removeItem(at: url) }

        let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
        let above = peak - idle
        print(String(format: "SAVEPDF-GATE fixture=%@ seconds=%.3f peakAboveIdleMB=%.1f idleMB=%.1f pdfBytes=%d",
                     fixture.rawValue, seconds, above, idle, data.count))
        let document = try XCTUnwrap(PDFDocument(data: data))
        print("SAVEPDF-GATE fixture=\(fixture.rawValue) pages=\(document.pageCount)")
        XCTAssertEqual(document.pageCount, Int(ceil(contentHeight / Self.maxPageHeight)))
        if fixture == .tall50000 { XCTAssertTrue(document.string?.contains("LAST-LINE-MARKER") == true) }
        XCTAssertTrue(data.starts(with: Data("%PDF".utf8)))
        if gated {
            XCTAssertLessThanOrEqual(seconds, Self.maxSeconds, "tall page too slow: ask the coordinator (open question 3)")
            XCTAssertLessThanOrEqual(above, Self.maxMegabytes, "tall page too big: ask the coordinator (open question 3)")
        }
    }

    /// One `pdf(configuration:)` per slice of at most 14,400 pt (WebKit cuts a single page there), merged.
    private func paginatedPDF(_ webView: WKWebView) async throws -> Data {
        contentHeight = try await webView.evaluateJavaScript("document.documentElement.scrollHeight") as? Double ?? 0
        let width = try await webView.evaluateJavaScript("document.documentElement.scrollWidth") as? Double ?? 0
        let merged = PDFDocument()
        var y = 0.0
        while y < contentHeight {
            let configuration = WKPDFConfiguration()
            configuration.rect = CGRect(x: 0, y: y, width: width, height: min(Self.maxPageHeight, contentHeight - y))
            let slice = try await webView.pdf(configuration: configuration)
            if let page = PDFDocument(data: slice)?.page(at: 0) { merged.insert(page, at: merged.pageCount) }
            y += Self.maxPageHeight
        }
        return merged.dataRepresentation() ?? Data()
    }

    private func load(_ html: String, in webView: WKWebView) async throws {
        let delegate = LoadWaiter()
        webView.navigationDelegate = delegate
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            delegate.continuation = c
            webView.loadHTMLString(html, baseURL: nil)
        }
        withExtendedLifetime(delegate) {}
    }

    private static func footprintMB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return kr == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : 0
    }
}

private final class LoadWaiter: NSObject, WKNavigationDelegate {
    var continuation: CheckedContinuation<Void, Error>?
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { finish(nil) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(error) }
    private func finish(_ error: Error?) {
        guard let c = continuation else { return }
        continuation = nil
        if let error { c.resume(throwing: error) } else { c.resume() }
    }
}
