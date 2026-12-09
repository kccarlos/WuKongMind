import Foundation

/// What the cross-site card shows of a send (design-cross-site-ask.md, "Who receives what"; the extension's `sendPreview`):
/// the method and URL once with query secrets redacted, then the body (or, for `run_js`, the code) as plain text, cleaned
/// and cut at 200 characters. A Cookie or Authorization header, or sent cookies, is named, never shown. Page and model text
/// is data: it is shown as text and never as a link.
enum CrossSitePreview {
    static let limit = 200

    static var loginLine: String { String(localized: "With your login there", comment: "Cross-site card preview line: the request carries the person's cookies or an Authorization header; the value is never shown") }

    static func make(tool: String, args: [String: JSONValue]) -> String {
        var lines: [String] = []
        if let url = args["url"]?.stringValue {
            let method = args["method"]?.stringValue?.uppercased() ?? (tool == "http_request" ? "GET" : "")
            lines.append([method, cut(UntrustedWebContent.redactURLQuerySecrets(url.trimmingCharacters(in: .whitespacesAndNewlines)))].filter { !$0.isEmpty }.joined(separator: " "))
        }
        if let text = args["body"]?.stringValue ?? args["code"]?.stringValue, !text.isEmpty { lines.append(clean(text)) }
        let names = (args["headers"]?.objectValue ?? [:]).keys.map { $0.lowercased() }
        if names.contains("cookie") || names.contains("authorization") || args["send_cookies"] == .bool(true) { lines.append(loginLine) }
        return lines.filter { !$0.isEmpty }.joined(separator: "\n")
    }

    /// Redacted, without markup or invisible characters, on one line, cut with an ellipsis.
    private static func clean(_ raw: String) -> String {
        let text = UntrustedWebContent.scrubToolText(raw, secrets: [], cookies: [])
            .replacingOccurrences(of: "<[^>]*>", with: " ", options: .regularExpression)
            .unicodeScalars.map { $0.properties.isWhitespace ? " " : [.format, .control].contains($0.properties.generalCategory) ? "" : String($0) }.joined()
        return cut(text.split(whereSeparator: \.isWhitespace).joined(separator: " "))
    }

    private static func cut(_ text: String) -> String {
        text.count > limit ? String(text.prefix(limit - 1)) + "…" : text
    }
}
