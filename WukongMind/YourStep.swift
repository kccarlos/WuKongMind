import Foundation

/// What the person must do themselves for a tool call: the Swift port of `yourStepOf` in
/// Extension/src/shared/tools/action-class.ts. The shared table Extension/test/fixtures/your-step-cases.json pins
/// both ports. Not wired into the gate yet.
///
/// iOS acts on pages only through `run_js`, `page_tool_call`, `http_request`, `navigate` and the voice
/// `open_link` (a click on a link), so only those branches are ported. The page-typing tools (`type`, `select_option`,
/// `press_key`, `hover`) do not exist on iOS. `run_js`'s own code check (`codeStep`) and its plain-read allowlist
/// come later: until then every `run_js` on a checkout, consent or sign-in page is handed over (the safe side).
enum YourStepKind: String, CaseIterable, Sendable {
    case password, code, payment, permission, prompt, `private`, handover
}

struct YourStepContext: Sendable {
    /// URL of the page the task works on; "" when unknown.
    var pageURL: String
    /// The tab's live URLs (current and pending) when known; they are judged before `pageURL`.
    var liveURLs: [String] = []
    /// For a link: `YourStep.linkTarget(words:href:)`.
    var target: String?
    /// The task has read content from another site than the page: a later GET may carry it out.
    var readBeyondPage = false
}

enum YourStep {
    /// The kind the call hands over, or nil when it is not a Your step call. `open_link` is judged as a click on
    /// the link in `context.target`. An unknown tool name acts on the page, as in the extension.
    static func of(tool: String, args: [String: JSONValue], context: YourStepContext) -> YourStepKind? {
        if tool == "http_request" {
            return writesOverHTTP(args, context: context) ? urlStep(args["url"]?.stringValue ?? "") : nil
        }
        if exempt.contains(tool) { return nil }
        // On a checkout, consent or sign-in page (judged on the live tab URL) everything but a plain read is the user's step.
        let pages = context.liveURLs.isEmpty ? [context.pageURL] : context.liveURLs
        let pageStep = pages.lazy.compactMap(urlStep).first
        let onSignIn = pages.contains { loginURL.test($0) }
        if tool == BrowseToolName.openLink {
            let target = judgedTarget(context.target ?? "")
            let field = stepFields.first { $0.pattern.test(target) }?.kind
            return field ?? triggerStep(target) ?? pageStep ?? (onSignIn ? .password : nil)
        }
        if tool == "run_js" {
            return pageStep ?? (onSignIn ? .password : nil)
        }
        return pageStep
    }

    /// A link as the page bridge describes it to `yourStepOf`: tag, href, words.
    static func linkTarget(words: String, href: String) -> String { "a \(href) \(words)" }

    /// Tools that never act on a page, or that move or read it like `navigate` and `read_page`: never handed over.
    /// The extension's page-free and read sets, plus the voice tools that move the reader's page.
    static let exempt: Set<String> = [
        "file_read", "file_write", "file_list", "notify", "script_list", "script_read", "script_save", "script_update",
        "script_delete", "navigate", "tabs", "cookies_get",
        "read_page", "screenshot", "network_log", "wait_for", "scroll", "inject_css", "reload_page",
        "search_forum", "search_comments", "list_latest", "read_topic", "summarize_topic", "read_aloud", "watch_topic",
        "page_tools_list", "site_learning_report",
        BrowseToolName.openPage, BrowseToolName.open, BrowseToolName.move, BrowseToolName.focus, BrowseToolName.readPost
    ]

    // MARK: Rules

    private static func urlStep(_ text: String) -> YourStepKind? {
        paymentURL.test(text) ? .payment : consentURL.test(text) ? .permission : nil
    }

    /// What a button, link or form in `target` would do: pay, consent, or lead to a checkout, consent or sign-in page.
    private static func triggerStep(_ target: String) -> YourStepKind? {
        let consent = consentWords.test(target) || agreeWords.test(target)
        let button = payWords.test(target) ? YourStepKind.payment : consent ? .permission : urlStep(target)
        return button ?? (loginURL.test(target) ? .password : nil)
    }

    /// A request that is not a plain GET or HEAD to the page's own site, or that may carry data out.
    private static func writesOverHTTP(_ args: [String: JSONValue], context: YourStepContext) -> Bool {
        let method = (args["method"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased())
            .flatMap { $0.isEmpty ? nil : $0 } ?? "GET"
        let headers = (args["headers"]?.objectValue ?? [:]).keys.map { $0.lowercased() }
        let sendsCookies = args["send_cookies"] == .bool(true) || headers.contains("cookie")
        let overridesMethod = headers.contains { $0.hasPrefix("x-method") || $0.hasPrefix("x-http-method") }
        let isRead = (method == "GET" || method == "HEAD") && args["body"] == nil && !sendsCookies && !overridesMethod
        // A GET can carry data in its URL, so it goes ahead unasked only to the page's own site.
        let url = args["url"]?.stringValue ?? ""
        return !(isRead && !context.readBeyondPage && sameSite(url, context.pageURL))
    }

    private static func sameSite(_ a: String, _ b: String) -> Bool {
        guard let first = URL(string: a), let second = URL(string: b), first.scheme?.lowercased() == second.scheme?.lowercased() else { return false }
        return AgentSite.sameSite(first, second)
    }

    // MARK: The click target

    /// The target as the extension judges a click: Hangul recomposed, fillers as blanks, invisible characters dropped,
    /// the raw text plus a copy with look-alike letters folded to Latin, plus a copy with identifiers split into words.
    static func judgedTarget(_ text: String) -> String {
        let raw = String(String.UnicodeScalarView(
            text.precomposedStringWithCompatibilityMapping.unicodeScalars
                .map { fillers.contains($0.value) ? " " : $0 }
                .filter { !$0.properties.isDefaultIgnorableCodePoint }
        ))
        return withWords("\(raw) \(foldLookalikes(raw))")
    }

    /// The text plus its split copy when that differs: `confirm_purchase`, `confirmPurchase` and `i-agree` become words.
    private static func withWords(_ text: String) -> String {
        let split = splitIdentifiers.replace(in: text) { token in
            var out = upperRun.replace(in: token, with: "$1 $2")
            out = lowerThenUpper.replace(in: out, with: "$1 $2")
            return separators.replace(in: out, with: " ")
        }
        return split == text ? text : "\(text) \(split)"
    }

    /// Letters that look Latin, folded word by word, only in words with a Latin letter or only look-alikes.
    private static func foldLookalikes(_ text: String) -> String {
        var out = ""
        var word = String.UnicodeScalarView()
        func flush() {
            let hasLatin = word.contains { ($0.value | 0x20) >= 0x61 && ($0.value | 0x20) <= 0x7a }
            let onlyLookalikes = word.allSatisfy { !$0.properties.generalCategory.isLetter || lookalikes[$0] != nil }
            out += String(String.UnicodeScalarView(word.map { hasLatin || onlyLookalikes ? lookalikes[$0] ?? $0 : $0 }))
            word = String.UnicodeScalarView()
        }
        var inSeparator = false
        for scalar in text.unicodeScalars {
            let separator = scalar.properties.isWhitespace || scalar.properties.generalCategory.isPunctuation
            if separator != inSeparator { flush() }
            inSeparator = separator
            word.append(scalar)
        }
        flush()
        return out
    }

    // MARK: Word lists, copied exactly from action-class.ts

    private static let fillers: Set<UInt32> = [0x115F, 0x1160, 0x3164, 0xFFA0]
    private static let lookalikeFrom = "АВЕКМНОРСТХаеорсухіјѕΑΒΕΖΗΙΚΜΝΟΡΤΥΧαορικντυχεһԁԀսӏӀҮүІЈЅϲϹϳԛԝԜɡɑıȷօհոցՏՕᎪᏴᏟᎬᏀᎻᎫᏦᏞᎷᎮᏚᎢᏙᎳᏔᏃϱϰ"
    private static let lookalikeTo = "ABEKMHOPCTXaeopcyxijsABEZHIKMNOPTYXaopikvtuxehdDulIYyIJScCjqwWgaijohngSOABCEGHJKLMPSTVWWZpk"
    private static let lookalikes: [Unicode.Scalar: Unicode.Scalar] = {
        var map: [Unicode.Scalar: Unicode.Scalar] = [:]
        for (from, to) in zip(lookalikeFrom.unicodeScalars, lookalikeTo.unicodeScalars) where map[from] == nil { map[from] = to }
        return map
    }()

    private static let stepFields: [(kind: YourStepKind, pattern: Pattern)] = [
        (.password, Pattern(#"pass(word|wd)|\bpwd\b|密码|密碼"#)),
        (.code, Pattern(#"one-time-code|\botp\b|verification[-_ ]?code|\b(2fa|totp)\b|验证码|驗證碼"#)),
        (.payment, Pattern(#"\bcc-(number|csc|exp|name|type)|card-?number|\b(cvc|cvv)\b"#))
    ]
    private static let payWords = Pattern(
        #"\b(pay|buy|purchase|check\s*out|place\s+(your\s+)?order|confirm\s+(order|purchase|payment)|subscribe|donate|book\s+now|(complete|submit)\s+order|order\s+now|continue\s+to\s+payment|jetzt\s+kaufen|zahlungspflichtig\s+bestellen|comprar)\b|購入|注文を確定|결제|구매|支付|付款|购买|購買|结账|結帳|下单|下單|提交订单|提交訂單"#)
    private static let consentWords = Pattern(#"\b(authori[sz]e|grant)\b|allow access|授权|授權"#)
    private static let agreeWords = Pattern(#"\bagree\b|同意"#)
    private static let paymentURL = Pattern(
        #"/(checkout|pay|payment|payments|purchase)\b|\bpaypal\.com|checkout\.stripe\.com|\bpay\.google\.com|\balipay\.com"#)
    private static let consentURL = Pattern(#"/o/oauth2/|/oauth2?/(authorize|auth)\b|/consent\b"#)
    private static let loginURL = Pattern(#"/(log-?in|sign-?in|sign_in)\b"#)

    private static let splitIdentifiers = Pattern(#"\S+"#)
    private static let upperRun = Pattern(#"(\p{Lu}+)(\p{Lu}\p{Ll})"#, caseInsensitive: false)
    private static let lowerThenUpper = Pattern(#"([\p{Ll}0-9])(\p{Lu})"#, caseInsensitive: false)
    private static let separators = Pattern(#"[_-]+"#)
}

/// A pattern compiled once. JavaScript's `\b` and `/i` are the reference: a word boundary here is an ASCII one (ICU's
/// would not split "Pay" from a following "é" or CJK letter, which the extension does).
private struct Pattern {
    private let regex: NSRegularExpression

    init(_ source: String, caseInsensitive: Bool = true) {
        let word = "A-Za-z0-9_"
        let boundary = "(?:(?<![\(word)])(?=[\(word)])|(?<=[\(word)])(?![\(word)]))"
        regex = try! NSRegularExpression(
            pattern: source.replacingOccurrences(of: #"\b"#, with: boundary),
            options: caseInsensitive ? [.caseInsensitive] : [])
    }

    func test(_ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    func replace(in text: String, with template: String) -> String {
        regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: template)
    }

    func replace(in text: String, with transform: (String) -> String) -> String {
        let string = text as NSString
        var out = ""
        var last = 0
        for match in regex.matches(in: text, range: NSRange(location: 0, length: string.length)) {
            out += string.substring(with: NSRange(location: last, length: match.range.location - last))
            out += transform(string.substring(with: match.range))
            last = match.range.location + match.range.length
        }
        return out + string.substring(from: last)
    }
}

private extension Unicode.GeneralCategory {
    var isLetter: Bool {
        switch self {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter: true
        default: false
        }
    }

    var isPunctuation: Bool {
        switch self {
        case .connectorPunctuation, .dashPunctuation, .openPunctuation, .closePunctuation, .initialPunctuation, .finalPunctuation,
             .otherPunctuation: true
        default: false
        }
    }
}
