import Foundation
import QuickLook
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// What a finished download opens in (design-downloads.md, 4.4 and 4.5).
enum DownloadPresentation: Hashable, Identifiable {
    var id: Self { self }

    case quickLook(URL)
    case share(URL)
    /// The Files picker at the folder (Show in Files, when `shareddocuments://` is refused).
    case folder(URL)
}

enum DownloadOpen {
    /// Types that are never shown by the app: they get the share sheet only, so nothing is rendered or run.
    private static let shareOnly: Set<String> = [
        "ipa", "mobileconfig", "html", "htm", "xhtml", "js", "mjs", "sh", "command", "py", "rb", "pl", "php", "app", "pkg"
    ]

    /// Quick Look for a file it can show, the share sheet for the rest and for the types above.
    static func presentation(
        for file: URL, canPreview: (URL) -> Bool = { QLPreviewController.canPreview($0 as NSURL) }
    ) -> DownloadPresentation {
        let type = UTType(filenameExtension: file.pathExtension)
        let isCode = type.map { $0.conforms(to: .html) || $0.conforms(to: .sourceCode) || $0.conforms(to: .executable) } ?? false
        if shareOnly.contains(file.pathExtension.lowercased()) || isCode { return .share(file) }
        return canPreview(file) ? .quickLook(file) : .share(file)
    }

    /// `shareddocuments://<path>`, which opens the Files app at that folder.
    static func filesURL(for folder: URL) -> URL? {
        URL(string: "shareddocuments://" + (folder.path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ""))
    }
}

extension AppModel {
    /// The shared toast slot's three download moments: started (3 s), finished with Open and failed (5 s).
    func showDownloadToast(_ event: DownloadEvent) {
        switch event {
        case .started(let name):
            presentToast(
                TabClosedToastState(
                    message: String(
                        localized: "Downloading \(name)",
                        comment: "Toast when a file download starts; the argument is the file name"
                    ),
                    symbol: "arrow.down.circle",
                    accentSymbol: true
                ),
                duration: .seconds(3)
            )
        case .finished(_, let file):
            presentToast(TabClosedToastState(
                message: String(
                    localized: "Downloaded \(file.lastPathComponent)",
                    comment: "Toast when a file download finishes; the argument is the file name"
                ),
                action: .init(
                    title: String(localized: "Open", comment: "Button on the toast after a download finished; opens the file"),
                    run: { [weak self] in self?.openDownload(file) },
                    accessibilityLabel: String(
                        localized: "Open \(file.lastPathComponent)",
                        comment: "VoiceOver label of the toast's Open button after a download; the argument is the file name"
                    )
                ),
                symbol: "checkmark.circle"
            ))
        case .failed(let name):
            presentToast(TabClosedToastState(
                message: String(
                    localized: "Couldn't download \(name)",
                    comment: "Toast when a file download failed; the argument is the file name"
                ),
                action: .init(
                    title: String(localized: "Downloads", comment: "Downloads sheet title and page menu row"),
                    run: { [weak self] in self?.openDownloads() }
                ),
                symbol: "exclamationmark.triangle"
            ))
        }
    }

    /// The Downloads sheet (the page menu's row, the failed toast's button).
    func openDownloads() {
        browser.setEditingAddress(false)
        router.item = .downloads
    }

    /// Open: Quick Look or the share sheet over the app.
    func openDownload(_ file: URL) {
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        router.item = .download(DownloadOpen.presentation(for: file))
    }

    /// Show in Files: the Files app at the folder, or the picker at it when the system refuses.
    func showDownloadInFiles(folder: URL = DownloadFileName.folder, refused: @escaping (DownloadPresentation) -> Void) {
        guard let url = DownloadOpen.filesURL(for: folder) else { return }
        openExternalURL(url) { opened in
            if !opened { refused(.folder(folder)) }
        }
    }
}

/// The root sheet for `RootPresentation.download`.
struct DownloadPresentationView: View {
    let presentation: DownloadPresentation
    let onDismiss: () -> Void

    var body: some View {
        switch presentation {
        case .quickLook(let file): QuickLookSheet(file: file, onDismiss: onDismiss).ignoresSafeArea()
        case .share(let file): PageShareSheet(items: [file])
        case .folder(let folder): WorkspaceFilesPicker(directoryURL: folder, onDismiss: onDismiss)
        }
    }
}

private struct QuickLookSheet: UIViewControllerRepresentable {
    let file: URL
    let onDismiss: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(file: file) }

    /// In a navigation controller, which gives Quick Look its Share and Markup bar; a sheet has no Done of its own.
    func makeUIViewController(context: Context) -> UINavigationController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        controller.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { _ in onDismiss() })
        controller.navigationItem.leftBarButtonItem?.accessibilityIdentifier = "quickLookDone"
        return UINavigationController(rootViewController: controller)
    }

    func updateUIViewController(_ controller: UINavigationController, context: Context) {}

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let file: URL
        init(file: URL) { self.file = file }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { file as NSURL }
    }
}
