import PDFKit
import SwiftUI
import WebKit

/// Where Save as PDF keeps its one temporary file, and what it is called.
enum PagePDFFile {
    static let folderName = "PagePDF"

    static func folder(in base: URL = FileManager.default.temporaryDirectory) -> URL {
        base.appendingPathComponent(folderName, isDirectory: true)
    }

    /// The page title with `/`, `:` and control characters removed, spaces collapsed, leading dots dropped, cut to 80
    /// characters; the host when that leaves nothing; plus `.pdf`.
    static func fileName(title: String?, host: String?) -> String {
        func clean(_ text: String?) -> String {
            let scalars = (text ?? "").unicodeScalars.map { scalar -> Character in
                scalar == "/" || scalar == ":" || CharacterSet.controlCharacters.contains(scalar) ? " " : Character(scalar)
            }
            let words = String(scalars).split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return String(words.drop { $0 == "." }.prefix(80)).trimmingCharacters(in: .whitespaces)
        }
        let name = [clean(title), clean(host), "Page"].first { !$0.isEmpty }!
        return name + ".pdf"
    }

    /// Empties the folder, then writes `data` as `name`: one file at a time.
    static func write(_ data: Data, name: String, in base: URL = FileManager.default.temporaryDirectory) throws -> URL {
        clean(in: base)
        let folder = folder(in: base)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent(name)
        try data.write(to: url, options: .atomic)
        return url
    }

    static func clean(in base: URL = FileManager.default.temporaryDirectory) {
        try? FileManager.default.removeItem(at: folder(in: base))
    }
}

/// Makes the PDF of a page; a fake stands in for it in tests, because the real one cannot fail on cue.
protocol PagePDFRenderer {
    func pdfData() async throws -> Data
}

extension WKWebView: PagePDFRenderer {
    /// WebKit cuts a single PDF page at this height, so a taller page is made in slices.
    static let maxPDFPageHeight = 14_400.0

    /// The page the way it looks on screen: one PDF page per slice of at most `maxPDFPageHeight`, merged, so nothing is cut.
    func pdfData() async throws -> Data {
        let size = try await evaluateJavaScript("[document.documentElement.scrollWidth, document.documentElement.scrollHeight]") as? [Double] ?? []
        guard size.count == 2, size[1] > Self.maxPDFPageHeight else { return try await pdf(configuration: WKPDFConfiguration()) }
        let merged = PDFDocument()
        var y = 0.0
        while y < size[1] {
            try Task.checkCancellation()
            let configuration = WKPDFConfiguration()
            configuration.rect = CGRect(x: 0, y: y, width: size[0], height: min(Self.maxPDFPageHeight, size[1] - y))
            guard let page = PDFDocument(data: try await pdf(configuration: configuration))?.page(at: 0) else { throw CocoaError(.fileReadCorruptFile) }
            merged.insert(page, at: merged.pageCount)
            y += Self.maxPDFPageHeight
        }
        guard let data = merged.dataRepresentation() else { throw CocoaError(.fileWriteUnknown) }
        return data
    }
}

/// Save as PDF: makes the file, then shows the share sheet. A pill with Cancel appears only after `pillDelay`.
@MainActor
final class PagePDFExport: ObservableObject {
    @Published private(set) var showsPill = false
    @Published private(set) var shareURL: URL?
    @Published var failed = false

    private(set) var task: Task<Void, Never>?
    private var generation = 0

    func start(
        renderer: PagePDFRenderer,
        title: String?,
        host: String?,
        pillDelay: Duration = .seconds(1),
        base: URL = FileManager.default.temporaryDirectory
    ) {
        cancel()
        PagePDFFile.clean(in: base)
        let id = generation
        let pill = Task { [weak self] in
            try? await Task.sleep(for: pillDelay)
            guard !Task.isCancelled, let self, generation == id else { return }
            showsPill = true
            AccessibilityNotification.Announcement(String(localized: "Making PDF…", comment: "Pill over the page while a PDF is being made; also read aloud by VoiceOver")).post()
        }
        task = Task { [weak self] in
            defer { pill.cancel() }
            do {
                let data = try await renderer.pdfData()
                try Task.checkCancellation()
                let url = try PagePDFFile.write(data, name: PagePDFFile.fileName(title: title, host: host), in: base)
                guard let self, generation == id else { return }
                shareURL = url
            } catch is CancellationError {
            } catch {
                guard let self, generation == id else { return }
                failed = true
            }
            guard let self, generation == id else { return }
            showsPill = false
        }
    }

    /// Stops the work; nothing is shared and no file is left.
    func cancel() {
        generation += 1
        task?.cancel()
        task = nil
        showsPill = false
        finishSharing()
    }

    /// The share sheet is gone: the file goes with it.
    func finishSharing() {
        shareURL = nil
        PagePDFFile.clean()
    }
}

/// Shows the pill while the export says so; observing here keeps the page's own view from redrawing with it.
struct PagePDFPillHost: View {
    @ObservedObject var export: PagePDFExport
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            if export.showsPill {
                PagePDFPill(export: export)
                    .transition(DCMotion.slide(.top, reduceMotion: reduceMotion))
            }
        }
        .animation(DCMotion.respecting(reduceMotion, DCMotion.standard), value: export.showsPill)
    }
}

/// "Making PDF…" with Cancel; tapping the body does nothing.
struct PagePDFPill: View {
    @ObservedObject var export: PagePDFExport
    @ScaledMetric private var spinnerGap = DCTheme.spacingM

    var body: some View {
        HStack(spacing: spinnerGap) {
            ProgressView()
                .accessibilityHidden(true)
            Text("Making PDF…", comment: "Pill over the page while a PDF is being made; also read aloud by VoiceOver")
                .font(.subheadline.weight(.semibold))
                .frame(maxWidth: .infinity, alignment: .leading)
            Button { export.cancel() } label: {
                Image(systemName: "xmark").font(.caption.weight(.bold))
            }
            .buttonStyle(DCIconButtonStyle())
            .accessibilityLabel(Text("Cancel", comment: "Stops making the PDF"))
            .accessibilityIdentifier("pdfProgressCancel")
        }
        .padding(.leading, DCTheme.spacingM)
        .padding(.trailing, DCTheme.spacingXS)
        .padding(.vertical, DCTheme.spacingXS)
        .frame(maxWidth: 520)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: DCTheme.cardCornerRadius, style: .continuous))
        .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("pdfProgressPill")
    }
}

extension View {
    /// The share sheet for the finished PDF and the alert for a failure.
    func pagePDFExport(_ export: PagePDFExport) -> some View {
        modifier(PagePDFExportModifier(export: export))
    }
}

private struct PagePDFExportModifier: ViewModifier {
    @ObservedObject var export: PagePDFExport

    func body(content: Content) -> some View {
        content
            .sheet(isPresented: Binding(get: { export.shareURL != nil }, set: { if !$0 { export.finishSharing() } })) {
                if let url = export.shareURL {
                    PageShareSheet(items: [url], excludedActivityTypes: [.print], onFinish: export.finishSharing)
                        #if DEBUG
                        .overlay(alignment: .top) {
                            // `-dc-pdf-debug`: what the sheet carries, for the UI test (the sheet's own list is another process).
                            if AssistantDebug.has("-dc-pdf-debug") {
                                Text(verbatim: "\(url.lastPathComponent) \(String(decoding: ((try? Data(contentsOf: url)) ?? Data()).prefix(4), as: UTF8.self))")
                                    .font(.caption2)
                                    .accessibilityIdentifier("pdfShareItem")
                            }
                        }
                        #endif
                        .presentationDetents([.medium, .large])
                }
            }
            .alert(
                Text("Couldn’t make a PDF", comment: "Alert title when Save as PDF fails"),
                isPresented: $export.failed
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text("This page couldn’t be turned into a PDF. Try again, or use Print and choose Save as PDF.", comment: "Alert message when Save as PDF fails. Print and Save as PDF name the system print dialog's own choices.")
            }
    }
}
