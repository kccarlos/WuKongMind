import PDFKit
import Vision

/// Words out of a PDF page that is only a picture, on the device.
enum PDFPageScan {
    /// About a second each on an iPhone: a part stops after this many, and the Agent reads on if it needs more.
    static let pagesPerPart = 5
    /// Reading aloud takes the whole file at once and can't ask for the next part: after this many, only pages with text.
    static let pagesForReadingAloud = 20
    /// The longest side of the drawn page in pixels: small print stays readable, and the picture stays small in memory.
    private static let side: CGFloat = 2_400

    static func words(on page: PDFPage) -> String {
        guard let image = draw(page) else { return "" }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        // Chinese first: its reader knows Latin letters as well, the English one no Chinese.
        request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
        request.automaticallyDetectsLanguage = true
        try? VNImageRequestHandler(cgImage: image).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }

    /// The page on white, upright as a reader shows it.
    static func draw(_ page: PDFPage) -> CGImage? {
        guard let ref = page.pageRef else { return nil }
        var size = ref.getBoxRect(.cropBox).size
        if ref.rotationAngle % 180 != 0 { size = CGSize(width: size.height, height: size.width) }
        guard size.width >= 1, size.height >= 1 else { return nil }
        let scale = side / max(size.width, size.height)
        let width = max(1, Int(size.width * scale)), height = max(1, Int(size.height * scale))
        guard let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) else { return nil }
        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.scaleBy(x: scale, y: scale)
        context.concatenate(ref.getDrawingTransform(.cropBox, rect: CGRect(origin: .zero, size: size), rotate: 0, preserveAspectRatio: true))
        context.drawPDFPage(ref)
        return context.makeImage()
    }
}
