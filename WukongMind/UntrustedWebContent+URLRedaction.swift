import Foundation

/// Swift port of the extension's URL secret rules (Extension/src/shared/safety/audit.ts: isSensitiveQueryKey,
/// redactUrlQuerySecrets, redactEmbeddedUrls). The shared table docs/wukongmind/safety-fixtures.json pins both ports.
/// `scrubToolText` is the one scrub every tool result passes at dispatch.
extension UntrustedWebContent {
    private static let sensitiveQueryKeyList = [
        "key", "api_key", "apikey", "access_token", "id_token", "refresh_token", "token", "auth", "secret",
        "client_secret", "code", "state", "otp", "password", "passwd", "passcode", "pass", "pwd", "pw", "pin",
        "session", "sid", "sig", "signature", "email", "jwt", "ticket", "samlresponse", "login_hint"
    ]
    private static let sensitiveQueryKeys = Set(sensitiveQueryKeyList)
    /// Stems that make any key sensitive wherever they appear in it (j_password, newPasswd, JSESSIONID).
    private static let sensitiveKeyStems = ["password", "passwd", "pwd", "passcode", "secret", "sessid", "sessionid"]
    /// Words that are secret only alone or beside an auth word (oauth_state, reset_code): country_code, sort_key stay.
    private static let weakKeyParts: Set<String> = ["code", "state", "key", "pin", "jwt", "ticket", "samlresponse"]
    private static let authKeyParts: Set<String> = [
        "auth", "oauth", "access", "api", "client", "verify", "verification", "reset", "login", "otp", "magic", "confirm"
    ]

    /// One whole redaction marker: [REDACTED], [REDACTED_API_KEY], [REDACTED_COOKIE] or [cookie].
    private static let wholeMarker = #"\[(?:REDACTED(?:_API_KEY|_COOKIE)?|cookie)\]"#
    private static let paginationToken = regex(
        #"^(?:(?:next|prev|previous)[_-]?)?(?:page|continuation|cursor)[_-]?token\z|^(?:next|prev)[_-]?token\z"#)
    private static let camelBoundary = regex(#"([a-z0-9])([A-Z])"#)
    /// A secret key's value in a URL or text. A value is skipped only when it is a whole marker, so
    /// `token=[REDACTED]abc123` still loses `abc123`.
    private static let urlSecretParam = regex(
        "((?:[?&#]|&amp;|&#38;)(?:\(sensitiveQueryKeyList.joined(separator: "|")))=)(?!(?:\(wholeMarker))+(?![^&#\\s\"'<>]|\(wholeMarker)))([^&#\\s\"'<>]+)",
        caseInsensitive: true)
    private static let urlUserinfo = regex(
        "((?:https?|wss?)://)(?:([^/\\s:@]*):(?!\(wholeMarker)@)([^/\\s@]+)|(?!\(wholeMarker)@)([^/\\s:@]+))@",
        caseInsensitive: true)
    private static let embeddedURL = regex(#"(?:https?://[^\s"'<>]+|wss?://[^\s"'<>]+)"#, caseInsensitive: true)
    private static let httpScheme = regex(#"^(https?|wss?)://"#, caseInsensitive: true)
    private static let hashParam = regex(#"(^|[&?])([^&=?]+)=([^&]*)"#)

    private static let anyMarker = regex(wholeMarker)

    /// True when a URL the model sends carries a redaction marker (also percent-encoded): the model echoed a
    /// scrubbed URL, and sending it would hit the site with the literal marker.
    static func containsRedactionMarker(_ url: String) -> Bool {
        for text in [url, url.removingPercentEncoding ?? url] {
            if anyMarker.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil { return true }
        }
        return false
    }

    private static func regex(_ pattern: String, caseInsensitive: Bool = false) -> NSRegularExpression {
        // The patterns are constants; a typo is a programmer error found by the first test run.
        try! NSRegularExpression(pattern: pattern, options: caseInsensitive ? [.caseInsensitive] : [])
    }

    private static func replacing(_ regex: NSRegularExpression, in text: String, _ transform: (NSTextCheckingResult, NSString) -> String) -> String {
        let source = text as NSString
        var output = ""
        var cursor = 0
        for match in regex.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            output += source.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            output += transform(match, source)
            cursor = match.range.location + match.range.length
        }
        return output + source.substring(from: cursor)
    }

    private static func decodeKey(_ key: String) -> String {
        key.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? key
    }

    /// JavaScript's encodeURIComponent: everything but letters, digits and -_.!~*'() is percent-encoded.
    private static func encodeURIComponent(_ text: String) -> String {
        var allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        allowed.insert(charactersIn: "-_.!~*'()")
        return text.addingPercentEncoding(withAllowedCharacters: allowed) ?? text
    }

    /// Whether a query or fragment key names a secret. Decoded, camelCase split and lower-cased: a sensitive stem
    /// anywhere (password, secret), a name ending in token (csrftoken, accessToken) unless it is a next-page cursor,
    /// an exact sensitive key, or a part split on `_ - . [ ]` that is a sensitive key (user[password], session.id).
    /// code, state, key and pin count as parts only beside an auth word (verification_code), so shop filters keep working.
    static func isSensitiveQueryKey(_ rawKey: String) -> Bool {
        let decoded = decodeKey(rawKey).trimmingCharacters(in: .whitespacesAndNewlines)
        let key = decoded.lowercased()
        let whole = NSRange(location: 0, length: (key as NSString).length)
        if paginationToken.firstMatch(in: key, range: whole) != nil { return false }
        if sensitiveQueryKeys.contains(key) || key.hasSuffix("token") || sensitiveKeyStems.contains(where: key.contains) {
            return true
        }
        let spaced = camelBoundary.stringByReplacingMatches(
            in: decoded, range: NSRange(location: 0, length: (decoded as NSString).length), withTemplate: "$1_$2")
        let separators = CharacterSet(charactersIn: "_-.[]").union(.whitespacesAndNewlines)
        let parts = spaced.lowercased().components(separatedBy: separators).filter { !$0.isEmpty }
        if parts.contains(where: { sensitiveQueryKeys.contains($0) && !weakKeyParts.contains($0) }) { return true }
        return parts.contains(where: weakKeyParts.contains) && parts.contains(where: authKeyParts.contains)
    }

    /// A fragment written as key=value pairs (OAuth implicit returns): each sensitive value is redacted.
    private static func redactHashParams(_ hash: String) -> String {
        guard hash.contains("=") else { return hash }
        let body = replacing(hashParam, in: String(hash.dropFirst())) { match, source in
            let key = source.substring(with: match.range(at: 2))
            guard isSensitiveQueryKey(key) else { return source.substring(with: match.range) }
            return source.substring(with: match.range(at: 1)) + key + "=[REDACTED]"
        }
        return "#" + body
    }

    private static func redactSecretParams(_ text: String) -> String {
        urlSecretParam.stringByReplacingMatches(
            in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: "$1[REDACTED]")
    }

    /// Redacts userinfo passwords, sensitive query and fragment values, then the known `secrets` and `cookies`, in one URL.
    /// A string that is not an http(s) or ws(s) URL gets the same patterns by text.
    static func redactURLQuerySecrets(_ rawURL: String, secrets: [String] = [], cookies: [KnownCookie] = []) -> String {
        guard !rawURL.isEmpty else { return rawURL }
        var output = rawURL
        let whole = NSRange(location: 0, length: (rawURL as NSString).length)
        if let scheme = httpScheme.firstMatch(in: rawURL, range: whole) {
            output = redactParsedURL(rawURL, schemeLength: scheme.range.length)
        } else {
            output = replacing(urlUserinfo, in: output) { match, source in
                let proto = source.substring(with: match.range(at: 1))
                let user = match.range(at: 2).location == NSNotFound ? "" : source.substring(with: match.range(at: 2))
                return user.isEmpty ? "\(proto)[REDACTED]@" : "\(proto)\(user):[REDACTED]@"
            }
        }
        output = redactSecretParams(output)
        output = redactSecrets(in: output, secrets: secrets)
        return redactCookieValues(in: output, cookies: cookies)
    }

    /// Splits scheme://[userinfo@]host/path?query#hash by hand (a lenient parse: a host with a space still splits) and
    /// rewrites it only when something is hidden, so a clean URL comes back byte for byte.
    private static func redactParsedURL(_ rawURL: String, schemeLength: Int) -> String {
        let scheme = String(rawURL.prefix(schemeLength))
        var rest = Substring(rawURL.dropFirst(schemeLength))
        var hash = ""
        if let index = rest.firstIndex(of: "#") {
            hash = String(rest[index...])
            rest = rest[..<index]
        }
        var query: Substring?
        if let index = rest.firstIndex(of: "?") {
            query = rest[rest.index(after: index)...]
            rest = rest[..<index]
        }
        let authorityEnd = rest.firstIndex(of: "/") ?? rest.endIndex
        var authority = rest[..<authorityEnd]
        var path = String(rest[authorityEnd...])
        if path.isEmpty { path = "/" }

        var mutated = false
        var userinfo = ""
        if let at = authority.lastIndex(of: "@") {
            let credentials = authority[..<at]
            authority = authority[authority.index(after: at)...]
            mutated = true
            if let colon = credentials.firstIndex(of: ":") {
                let user = credentials[..<colon]
                userinfo = user.isEmpty ? "[REDACTED]@" : "\(user):[REDACTED]@"
            } else {
                userinfo = "[REDACTED]@"
            }
        }

        var pairs: [String] = []
        for segment in (query ?? "").split(separator: "&", omittingEmptySubsequences: true) {
            let name: Substring
            let value: Substring
            if let eq = segment.firstIndex(of: "=") {
                name = segment[..<eq]
                value = segment[segment.index(after: eq)...]
            } else {
                name = segment
                value = ""
            }
            // A separator written as an HTML entity (outerHTML turns & into &amp;) leaves "amp;" or "#38;" on the key.
            let entity = ["amp;", "#38;"].first { name.hasPrefix($0) && pairs.count > 0 } ?? ""
            let key = decodeKey(String(name.dropFirst(entity.count)))
            if isSensitiveQueryKey(key) {
                mutated = true
                pairs.append("\(entity)\(encodeURIComponent(key))=[REDACTED]")
            } else {
                let decodedValue = decodeKey(String(value))
                pairs.append("\(entity)\(encodeURIComponent(key))=\(encodeURIComponent(decodedValue))")
            }
        }

        let redactedHash = hash.isEmpty ? "" : redactSecretParams(redactHashParams(hash))
        if redactedHash != hash { mutated = true }
        guard mutated else { return rawURL }
        let search = pairs.isEmpty ? "" : "?" + pairs.joined(separator: "&")
        return scheme + userinfo + authority + path + search + redactedHash
    }

    /// The one scrub for tool output (the extension's `scrubText`): the user's secrets, then URL secrets in every URL,
    /// then known cookie values. Idempotent: each marker it writes is left alone on a second pass.
    static func scrubToolText(_ text: String, secrets: [String], cookies: [KnownCookie]) -> String {
        guard !text.isEmpty else { return text }
        // Cookies first too: the URL pass percent-encodes query values of a rewritten URL, which would hide a cookie
        // value holding / = : from the second pass.
        let known = redactCookieValues(in: redactSecrets(in: text, secrets: secrets), cookies: cookies)
        return redactCookieValues(in: redactEmbeddedURLs(in: known, secrets: secrets), cookies: cookies)
    }

    /// Redacts sensitive query and fragment values in every URL in a tool result (read_page's URL header, receipts,
    /// navigate and tabs JSON, summaries). Page text outside URLs is left alone.
    static func redactEmbeddedURLs(in text: String, secrets: [String] = [], cookies: [KnownCookie] = []) -> String {
        replacing(embeddedURL, in: text) { match, source in
            let found = source.substring(with: match.range)
            // Sentence and bracket punctuation after a URL is not part of it. A closing bracket stays when it pairs
            // with one inside the URL (`?token=[REDACTED]`), so it is not added a second time. The bracket counts
            // are taken once and kept up to date as characters drop, so the trim is linear in the match.
            let characters = Array(found)
            var counts: [Character: Int] = [:]
            for character in characters where "()[]".contains(character) { counts[character, default: 0] += 1 }
            var end = characters.count
            while end > 0 {
                let last = characters[end - 1]
                let open: Character? = last == ")" ? "(" : last == "]" ? "[" : nil
                let isPunctuation = ".,;:!?".contains(last)
                let unpaired = open.map { counts[last, default: 0] > counts[$0, default: 0] } ?? false
                guard isPunctuation || unpaired else { break }
                if open != nil { counts[last, default: 0] -= 1 }
                end -= 1
            }
            return redactURLQuerySecrets(String(characters[..<end]), secrets: secrets, cookies: cookies) + String(characters[end...])
        }
    }
}
