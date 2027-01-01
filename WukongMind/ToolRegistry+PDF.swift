import Foundation

// MARK: - `pages`, the PDF part of `read_page` and `tabs` (action 'read')

extension ToolRegistry {
    /// What `save_to` writes of one PDF at most, in characters.
    static let maxSavedPDFLength = 2_000_000

    static let pdfPagesParameter = ToolParameterSchema(
        name: "pages",
        type: .string,
        description: "When the tab shows a PDF, its text comes page by page in place of 'mode'. Only then: '12', '3-8', or '10-' for page 10 and as many after it as fit. Default: from page 1.",
        minLength: 1
    )

    static func pdfPages(_ args: [String: JSONValue], toolName: String) throws -> PDFPageRange? {
        guard let text = args["pages"]?.textValue else { return nil }
        guard let range = PDFPageRange(text) else {
            throw ToolValidationError("Invalid arguments for '\(toolName)': 'pages' must be like '12', '3-8' or '10-'.")
        }
        return range
    }

    /// The asked part of the PDF the tab shows; nil on a web page, where `pages` has no meaning.
    static func readPDF(
        _ args: [String: JSONValue], toolName: String, bridge: AgentPageDriving, maxLength: Int?
    ) async throws -> PDFPagesText? {
        let pages = try pdfPages(args, toolName: toolName)
        if let part = try await bridge.readPDF(pages: pages, maxLength: maxLength) { return part }
        guard pages == nil else { throw PDFTextError.notAPDF }
        return nil
    }
}
