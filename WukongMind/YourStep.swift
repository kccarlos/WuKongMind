import Foundation

/// What the person must do themselves for a tool call: the Swift port of `yourStepOf` in
/// Extension/src/shared/tools/action-class.ts. The shared table Extension/test/fixtures/your-step-cases.json pins
/// both ports. `ToolRegistry.dispatch` asks it through `YourStepHandOver` before a call runs.
///
/// iOS acts on pages only through `run_js`, `page_tool_call`, `http_request`, `navigate` and the voice
/// `open_link` (a click on a link), so only those branches are ported. The page-typing tools (`type`, `select_option`,
/// `press_key`, `hover`) do not exist on iOS. On a checkout, consent or sign-in page a `run_js` that `codeStep` does
/// not name is handed over unless it is a plain read (`isPlainRead`, a token accept list).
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

/// What the registry holds to hand a step over: the call is judged on the tab's live URL, then held on the gate.
struct YourStepHandOver: Sendable {
    let gate: AgentConfirmationGate
    /// The model's own hand-overs (`ask_user_step`) in this run; automatic ones are not counted.
    let handOvers = HandOverCount()
    let pageURL: @Sendable () async -> String
    /// Whether the run read beyond the page's own site (a later GET may carry it out); false when unknown.
    var readBeyondPage: (@MainActor @Sendable (String) -> Bool)?

    func kind(tool: String, args: [String: JSONValue]) async -> YourStepKind? {
        // Tools that never act on a page need neither the page URL nor a judgement.
        guard !YourStep.exempt.contains(tool) else { return nil }
        let url = await pageURL()
        let beyond = await readBeyondPage?(url) ?? false
        return YourStep.of(tool: tool, args: args, context: YourStepContext(pageURL: url, readBeyondPage: beyond))
    }
}

/// How many hand-overs the model asked for in one run: `YourStepHandOver` lives as long as the run's registry.
final class HandOverCount: @unchecked Sendable {
    private let lock = NSLock()
    private var used = 0

    /// Counts one more and returns true while the run is under `YourStep.maxHandOvers`; a refused call is not counted.
    func take() -> Bool {
        lock.withLock {
            guard used < YourStep.maxHandOvers else { return false }
            used += 1
            return true
        }
    }
}

/// Stop ended the run while a Your step was waiting: dispatch throws this instead of a bare `CancellationError` so the
/// loop knows the call was handed over and keeps its arguments out of the audit line. It counts as a cancellation.
struct YourStepStopped: Error {
    let kind: YourStepKind
}

enum YourStep {
    /// The model's own hand-over: the extension's ASK_USER_STEP_TOOL. It never acts on a page, so `of` never judges it;
    /// `ToolRegistry.dispatch` hands it over (kind `handover`) under the cap below.
    static let askTool = "ask_user_step"
    /// The extension's MAX_HAND_OVERS_PER_RUN.
    static let maxHandOvers = 3
    /// What the model sees after the person pressed Continue on an `ask_user_step`: the extension's ASK_USER_STEP_DONE_MESSAGE.
    static let askResumeText = "The user pressed Continue on the step you handed over. Read the page again to see whether it is done before you go on."
    /// The extension's HAND_OVER_LIMIT_MESSAGE.
    static let handOverLimitText = "You have already handed \(maxHandOvers) steps to the user in this run. Do not hand over another: finish what you can and tell the user what is left."
    /// What the model sees after the person did the step and pressed Continue: the extension's `YOUR_STEP_DONE_MESSAGE`.
    static let resumeText = "The user pressed Continue after being asked to do this step on the page themselves; your tool call was not run. Do not repeat it or type into that field. Read the page again to see whether the step is done."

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
            let code = args["code"]?.stringValue
            if let step = code.flatMap(codeStep) { return step }
            guard pageStep != nil || onSignIn else { return nil }
            // A write is always handed over here; the plain-read check can only hand over more, never let a write through.
            let plainRead = code.map { !codeActs($0) && isPlainRead($0) } ?? false
            return plainRead ? nil : (pageStep ?? .password)
        }
        return pageStep
    }

    /// A link as the page bridge describes it to `yourStepOf`: tag, href, words.
    static func linkTarget(words: String, href: String) -> String { "a \(href) \(words)" }

    /// Tools that never act on a page, or that move or read it like `navigate` and `read_page`: never handed over.
    /// The extension's page-free and read sets, plus the tools that move the reader's page or show something over it.
    static let exempt: Set<String> = [
        askTool, "file_read", "file_write", "file_list", "notify", "script_list", "script_read", "script_save", "script_update",
        "script_delete", "navigate", "tabs", "cookies_get",
        "read_page", "screenshot", "network_log", "wait_for", "scroll", "inject_css", "reload_page",
        "search_forum", "search_comments", "list_latest", "read_topic", "summarize_topic", "read_aloud", "watch_topic",
        "page_tools_list", "site_learning_report",
        BrowseToolName.open, BrowseToolName.move, BrowseToolName.focus, BrowseToolName.findSite, BrowseToolName.showCards, BrowseToolName.openChat
    ]

    // MARK: Rules

    /// Fields count when the code changes the page or reads a value; payment and consent words count only when the code
    /// writes, so reading a pricing table or a notice stays a read. Calling a permission or prompt API is always acting.
    static func codeStep(_ code: String) -> YourStepKind? {
        let text = decodeEscapes(code)
        let writes = codeWrites(code)
        if let field = stepFields.first(where: { $0.pattern.test(text) })?.kind, writes || dotValue.test(text) { return field }
        if writes, payWords.test(text) { return .payment }
        if permissionAPIs.test(text) || (writes && consentWords.test(text)) { return .permission }
        return pagePrompt.test(text) ? .prompt : writes ? urlStep(text) : nil
    }

    private static func urlStep(_ text: String) -> YourStepKind? {
        paymentURL.test(text) ? .payment : consentURL.test(text) ? .permission : nil
    }

    /// The page at `address` is a checkout, consent or sign-in page.
    static func pageStep(at address: String) -> YourStepKind? {
        urlStep(address) ?? (loginURL.test(address) ? .password : nil)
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

    // MARK: What run_js code does

    /// `classifyCode` is not 'read': the code writes, or a page helper named for acting is given a pay or consent word.
    static func codeActs(_ code: String) -> Bool {
        codeWrites(code) || ((payWords.test(code) || consentWords.test(code)) && actingCall.test(decodeEscapes(code)))
    }

    /// The extension's `codeMaySendOffPage`: the code, or its escape-decoded copy, may send data off the page.
    static func codeMaySendOffPage(_ code: String) -> Bool { matchesAny(code, sendAPIs) }

    /// `code` for a report, without comments, long numbers and the contents of its strings: they may be text it types. Kept
    /// are those it looks something up by, a selector or a label, without the values that repeat a typed text. `typed` is what
    /// it may put into a field, when it fills one: every other string, wherever it stands. Numbers go then too, short ones
    /// as well, but not an index.
    /// No code when its quotes cannot be paired for sure.
    static func withoutTypedText(_ code: String) -> (code: String?, typed: [String]) {
        let fills = fillsField.test(code)
        var typed: [String] = []
        var isSure = true
        var collecting = true
        func collect(_ text: String) {
            for part in templateValue.replace(in: text, with: "\u{0}").split(separator: "\u{0}") {
                let text = plain(String(part)).trimmingCharacters(in: .whitespaces)
                if text.contains(where: { $0.isLetter || $0.isNumber }), !fieldWords.contains(text) { typed.append(text) }
            }
        }
        func shown(_ token: String) -> String {
            if token.hasPrefix("//") || token.hasPrefix("/*") { return " " }
            if token.hasPrefix("/"), let end = token.lastIndex(of: "/") {
                let body = String(token[token.index(after: token.startIndex)..<end]).replacingOccurrences(of: #"\\[bBsSdDwW][+*]?"#, with: " ", options: .regularExpression)
                return collecting ? token : withoutRepeats(body, of: typed, isText: true).map { "/\($0)\(token[end...])" } ?? token
            }
            guard let quote = token.firstIndex(where: { "\"'`".contains($0) }) else {
                let start = token.firstIndex(where: \.isNumber) ?? token.startIndex
                let head = token[..<start], number = String(token[start...])
                guard fills || number.prefix(while: \.isNumber).count >= 4 else { return token }
                if fills, collecting, head.hasPrefix(".") || number.count >= 3 { typed.append(number) }
                return "\(head)…"
            }
            let head = token[..<quote], text = String(token[token.index(after: quote)...].dropLast())
            // A quote left over, or a template cut at a quote inside its own `${}`.
            if token.count == 1 || (token[quote] == "`" && text.filter { $0 == "{" }.count != text.filter { $0 == "}" }.count) { isSure = false }
            let use = head.trimmingCharacters(in: .whitespacesAndNewlines)
            if fills, collecting, token[quote] == "`" {
                // What a template puts in may be a string of its own.
                for value in templateValue.matches(in: text) {
                    _ = reported.replace(in: "(\((text as NSString).substring(with: value.range).dropFirst(2).dropLast()))", with: shown)
                }
            }
            if use.isEmpty || use.hasPrefix(".value") {
                if fills, collecting { collect(text) }
                return "\(head)…"
            }
            let isText = ["=", "!", "includes", "startsWith", "endsWith"].contains { use.hasPrefix($0) }
            guard !collecting, let kept = withoutRepeats(text, of: typed, isText: isText) else { return token }
            return kept == "…" ? "\(head)…" : "\(head)\(token[quote])\(kept)\(token[quote])"
        }
        _ = reported.replace(in: code, with: shown)
        collecting = false
        typed = Set(typed).sorted { $0.count > $1.count } // A longer text goes first: it may hold a shorter one.
        let result = reported.replace(in: code, with: shown)
        return (isSure ? result : nil, typed)
    }

    /// Whether a result has one of the typed texts, maybe cut short.
    static func repeats(_ typed: [String], in result: String) -> Bool {
        let result = plain(result)
        return typed.contains { has(result, String($0.prefix(12))) }
    }

    /// `lookup` with "…" for each value in it (all of it, when `isText`) that has a typed text or is a part of one, and for
    /// a typed text elsewhere in it. Nil when it has nothing of them.
    private static func withoutRepeats(_ lookup: String, of typed: [String], isText: Bool) -> String? {
        guard !typed.isEmpty else { return nil }
        let before = plain(lookup)
        var text = before
        for typed in typed {
            text = isShort(typed)
                ? text.replacingOccurrences(of: word(typed), with: "…", options: [.regularExpression, .caseInsensitive])
                : text.replacingOccurrences(of: typed, with: "…", options: .caseInsensitive)
        }
        func isPart(_ value: String) -> Bool {
            let value = value.trimmingCharacters(in: .alphanumerics.inverted)
            return !value.isEmpty && typed.contains { has($0, value) }
        }
        if isText, text != before || isPart(text) { return "…" }
        text = lookupValue.replace(in: text) { value in
            guard !value.hasPrefix("["), value.contains("…") || isPart(value) else { return value }
            let quote = value.first.flatMap { "\"'".contains($0) ? String($0) : nil } ?? ""
            return "\(quote)…\(quote)"
        }
        return text == before ? nil : text
    }

    /// A few letters or digits are in many words: they count only as a word of their own.
    private static func isShort(_ text: String) -> Bool { text.utf8.count < 4 }

    private static func word(_ text: String) -> String {
        #"(?<![\p{L}\p{N}_])"# + NSRegularExpression.escapedPattern(for: text) + #"(?![\p{L}\p{N}_])"#
    }

    private static func has(_ text: String, _ part: String) -> Bool {
        text.range(of: isShort(part) ? word(part) : part, options: isShort(part) ? [.regularExpression, .caseInsensitive] : .caseInsensitive) != nil
    }

    /// The text a string literal stands for, also one inside another (a quoted value in a selector), on one line.
    private static func plain(_ literal: String) -> String {
        var text = literal
        for _ in 0..<3 where text.contains("\\") {
            text = decodeEscapes(text).replacingOccurrences(of: #"\\[nrt]"#, with: " ", options: .regularExpression)
                .replacingOccurrences(of: #"\\\n?"#, with: "", options: .regularExpression)
        }
        return text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    }

    private static func codeWrites(_ code: String) -> Bool {
        writeWordsEN.test(code) || writeWordsZH.test(code) || matchesAny(code, writeAPIs)
    }

    /// The code and its escape-decoded copy, against the patterns, a computed key built with +, or a timer given a string.
    private static func matchesAny(_ code: String, _ patterns: [Pattern]) -> Bool {
        [code, decodeEscapes(code)].contains { text in
            patterns.contains { $0.test(text) } || builtKey.test(quoted.replace(in: text, with: "$1$1")) || hasStringTimer(text)
        }
    }

    // MARK: The plain-read check

    /// A token accept list: the code is split into strings, comments, numbers, names and punctuators, and anything outside
    /// the closed sets is not a read. No assignment except `const|let NAME =` at the start or right after a `;`,
    /// no computed access but `[n]`, no templates, escapes, regex literals, braces or `++`. Every property is a known read
    /// and every name a known global, a declared name or an arrow parameter that starts a member chain. Comments are only
    /// whitespace here: no rule reads a line break, so ASI cannot reorder what is checked. Field values are never plain
    /// reads: on these pages they may hold a password, a card number or a code.
    static func isPlainRead(_ code: String) -> Bool {
        let text = code as NSString
        var tokens: [String] = []
        var breakBefore = Set<Int>()
        var sawBreak = false
        var at = 0
        while at < text.length {
            guard let length = token.prefixLength(in: text, at: at) else { return false }
            let piece = text.substring(with: NSRange(location: at, length: length))
            at += length
            if skipped.test(piece) {
                sawBreak = sawBreak || lineBreak.test(piece)
            } else {
                if sawBreak { breakBefore.insert(tokens.count) }
                sawBreak = false
                tokens.append(piece)
            }
        }
        func tok(_ index: Int) -> String? { tokens.indices.contains(index) ? tokens[index] : nil }
        func isId(_ token: String?) -> Bool { token.map(identifierStart.test) ?? false }
        func isName(_ token: String?) -> Bool { isId(token) && !plainKeywords.contains(token!) && token != "const" && token != "let" }

        // The parameters of each arrow, by the index of its `=>`, and where they are declared.
        var arrows: [Int: [String]] = [:]
        var declaredAt = Set<Int>()
        for (i, token) in tokens.enumerated() where token == "=>" {
            var names: [String] = []
            var j = i - 1
            let list = tok(j) == ")"
            if list { j -= 1 }
            while isName(tok(j)) || (list && tok(j) == ",") {
                if tokens[j] != "," {
                    names.append(tokens[j])
                    declaredAt.insert(j)
                }
                if !list { break }
                j -= 1
            }
            if list ? tok(j) != "(" : names.isEmpty { return false }
            arrows[i] = names
        }

        var declared = Set<String>()
        var scopes: [(names: [String], depth: Int)] = []
        func endScopes(_ depth: Int) {
            while let last = scopes.last, last.depth >= depth { scopes.removeLast() }
        }
        var depth = 0
        var i = 0
        while i < tokens.count {
            defer { i += 1 }
            let token = tokens[i]
            let prev = tok(i - 1)
            let next = tok(i + 1)
            // An arrow body ends at a line break (ASI) or a ternary colon, unless the break follows the `=>`.
            if token == ":" || (breakBefore.contains(i) && prev != "=>") { endScopes(depth) }
            if literalStart.test(token) || declaredAt.contains(i) { continue }
            if !isId(token) {
                guard plainPunctuators.contains(token) else { return false }
                switch token {
                case ".", "?.":
                    guard let property = next, readProps.contains(property) else { return false }
                    i += 1
                case "[":
                    // After a value it is member access, only `[n]`; elsewhere an array literal.
                    let member = prev.map { literalStart.test($0) || $0 == ")" || $0 == "]" || (isId($0) && !["return", "typeof", "if"].contains($0)) } ?? false
                    if member && !(next.map(digits.test) == true && tok(i + 2) == "]") { return false }
                    depth += 1
                case "(":
                    depth += 1
                case ")", "]":
                    depth -= 1
                    endScopes(depth + 1)
                case ",", ";":
                    endScopes(depth)
                case "=>":
                    scopes.append((arrows[i] ?? [], depth))
                case "..." where !isName(next):
                    return false
                default:
                    break
                }
                continue
            }
            if token == "const" || token == "let" {
                guard depth == 0, i == 0 || prev == ";", isName(next), tok(i + 2) == "=" else { return false }
                declared.insert(next!)
                i += 2
                continue
            }
            let chain = next == "." || next == "?."
            guard plainKeywords.contains(token) || readNames.contains(token) || declared.contains(token)
                || (chain && scopes.contains { $0.names.contains(token) }) else { return false }
        }
        return true
    }

    /// The code with \u, \u{} and \x escapes decoded, so `fe\u0074ch(` reads as `fetch(`.
    private static func decodeEscapes(_ code: String) -> String {
        escapes.replace(in: code) { match in
            let digits = match.dropFirst(2).filter { $0 != "{" && $0 != "}" }
            guard let point = Int(digits, radix: 16), let scalar = Unicode.Scalar(UInt32(clamping: point)) else { return match }
            return String(scalar)
        }
    }

    /// A timer whose callback is not a function written in the code may run a string: `setTimeout(s, 0)`. Comments,
    /// strings and templates are blanked first; a name that also appears inside one counts as a string.
    private static func hasStringTimer(_ text: String) -> Bool {
        let code = blanked.replace(in: text, with: " ")
        func count(_ source: String, _ name: String) -> Int { Pattern.identifier(name).matches(in: source).count }
        func timers(_ source: String) -> Int { count(source, "setTimeout") + count(source, "setInterval") }
        // A regex literal or a quote inside `${}` can pair quotes wrongly and blank a timer call itself.
        if timers(text) > timers(code) { return true }
        let ns = code as NSString
        return timerCalls.matches(in: code).contains { match in
            let nameRange = match.range(at: 1)
            guard nameRange.location != NSNotFound else { return true }
            let name = ns.substring(with: nameRange)
            return count(text, name) != count(code, name) || !isFunctionName(code, name, timerAt: match.range.location)
        }
    }

    /// A name passed to a timer is a function only when the code binds it exactly once (a function declaration, a const,
    /// let or var holding a function, or a parameter of an inline `new Promise(...)` executor that encloses the timer),
    /// and otherwise only calls it or passes it to timers. Any other use (reassigned, shadowed, a property) is a string.
    private static func isFunctionName(_ code: String, _ name: String, timerAt: Int) -> Bool {
        let ns = code as NSString
        var bindings = 0
        for match in Pattern.identifier(name).matches(in: code) {
            let end = match.range.location + match.range.length
            let before = ns.substring(to: match.range.location), after = ns.substring(from: end)
            let open = (before as NSString).range(of: "(", options: .backwards).location
            let close = (after as NSString).range(of: ")").location
            let lastClose = (before as NSString).range(of: ")", options: .backwards).location
            let inList = open != NSNotFound && (lastClose == NSNotFound || open > lastClose)
                && close != NSNotFound && !(after as NSString).substring(to: close).contains("(")
            if timerOpen.test(before) && listEnd.test(after) {
                continue
            } else if functionKeyword.test(before) || (bindingKeyword.test(before) && functionValue.test(after)) {
                bindings += 1
            } else if !memberDot.test(before) && callParen.test(after) {
                continue
            } else if promiseExecutor.test(before) && arrow.test(after) {
                bindings += enclosesTimer(code, from: end, to: timerAt) ? 1 : 2
            } else if inList, case let pre = ns.substring(to: open), promiseExecutor.test(pre),
                      functionBefore.test(pre) || arrow.test((after as NSString).substring(from: close + 1)) {
                bindings += enclosesTimer(code, from: end + close + 1, to: timerAt) ? 1 : 2
            } else {
                return false
            }
        }
        return bindings == 1
    }

    /// True when the code between a parameter list and the timer stays inside that function's body.
    private static func enclosesTimer(_ code: String, from: Int, to: Int) -> Bool {
        guard to > from else { return true }
        var depth = 0
        var opened = false
        for unit in (code as NSString).substring(with: NSRange(location: from, length: to - from)).utf16 {
            depth += "([{".utf16.contains(unit) ? 1 : ")]}".utf16.contains(unit) ? -1 : 0
            opened = opened || depth > 0
            if depth < 0 || (depth == 0 && (opened || unit == 0x2C || unit == 0x3B)) { return false }
        }
        return true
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

    /// A name or an address with letters made to look like others: the ear can't tell them apart.
    static func hasLookalikes(_ text: String) -> Bool { foldLookalikes(text) != text }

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

    // MARK: Word and API lists, copied exactly from action-class.ts

    // Button and link text that names a change, in the three UI languages (en, zh-CN, zh-TW).
    private static let writeWordsEN = Pattern(#"\b(submit|send|delete|post|publish|reply|upload|unsubscribe|transfer)\b"#)
    private static let writeWordsZH = Pattern(#"提交|发送|發送|送出|删除|刪除|发布|發布|發佈|回复|回覆|上传|上傳|转账|轉帳|确认|確認"#)
    private static let permissionAPIs = Pattern.exact(
        #"\b(requestPermission|getUserMedia|getDisplayMedia|getCurrentPosition|watchPosition|requestStorageAccess)\s*\(|credentials\s*\.\s*(get|create)\s*\("#)
    private static let pagePrompt = Pattern.exact(#"\b(window|self|globalThis)\s*\.\s*prompt\b|(?<![./])\bprompt\s*\("#)
    private static let dotValue = Pattern.exact(#"\.value\b"#)
    // A computed key built with +, matched on the code with string contents blanked so '[data-id="' + id + '"]' does not count.
    private static let builtKey = Pattern.exact(#"\[[^\]]*["'`]\s*\+"#)
    private static let quoted = Pattern.exact(#"(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1"#)
    private static let blanked = Pattern.exact(#"//[^\n]*|/\*[\s\S]*?\*/|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1"#)
    // Comments, regex literals, strings with what they are used for, a quote left over, and long numbers.
    private static let reported = Pattern.exact(
        #"//[^\n]*|/\*[\s\S]*?\*/|(?<=[(,=:!&|?;{>\[]\s{0,8}|return\s{1,8})/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n\[])+/[a-z]*"#
            + #"|(?:\.value[A-Za-z0-9_$.()?]*\s*(?:[!=]==?\s*)?"#
            + #"|(?:querySelector(?:All)?|getElementById|getElementsBy[A-Za-z]+|closest|matches|evaluate|includes|startsWith|endsWith)\(\s*"#
            + #"|[!=]==?\s*)?"#
            + #"(?:(["'])(?:\\[\s\S]|(?!\1)[^\\\n])*\1|`(?:\\[\s\S]|[^`\\])*`)|["'`]"#
            + #"|(?:\.(?:value|valueAsNumber|textContent|innerText|innerHTML)\s*\+?=\s*|[=,(:?+|&]\s*|=>\s*|return\s+|(?<![A-Za-z0-9_$\])])\[\s*)-?\s*\.?[0-9][A-Za-z0-9_.]*"#
            + #"|(?<![A-Za-z0-9_$.])[0-9]{4,}"#)
    private static let fillsField = Pattern.exact(
        #"\.(value|valueAsNumber|textContent|innerText|innerHTML)\s*\+?=(?!=)|\[\s*["'`]value["'`]\s*\]\s*\+?=(?!=)|\.(call|apply)\s*\(|\b(Object\.assign|Reflect\.set)\s*\("#
            + #"|\bsetAttribute\s*\(\s*["'`]value["'`]|\b(insertText|setRangeText|execCommand)\b"#)
    private static let templateValue = Pattern.exact(#"\$\{[^}]*\}"#)
    /// Words of the page's own language that a script which fills a field passes around, and a plain "ok"; not typed text.
    private static let fieldWords: Set<String> = [
        "value", "input", "change", "text", "button", "insertText", "textarea", "select", "option", "form", "submit", "click", "ok"
    ]
    // A value inside a selector or an XPath; with its "[" when it only names the kind of element.
    private static let lookupValue = Pattern.exact(
        #"(?:\[\s*@?(?:type|name|id|class|role|for)\s*[~|^$*]?=\s*)?(?:"[^"]*"|'[^']*'|(?<==)[^\]"'=\s][^\]"']*(?=\]))"#)
    private static let escapes = Pattern(#"\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})"#)
    private static let timerCalls = Pattern.exact(
        #"\bset(?:Timeout|Interval)\s*\(\s*(?!function\b|async\s*(?:\(|[\w$]+\s*=>|function\b)|\([^()]*\)\s*=>|[\w$]+\s*=>)(?:([\w$]+)\s*[,)])?"#)
    private static let timerOpen = Pattern.exact(#"\bset(?:Timeout|Interval)\s*\(\s*$"#)
    private static let listEnd = Pattern.exact(#"^\s*[,)]"#)
    private static let functionKeyword = Pattern.exact(#"\bfunction\s*\*?\s*$"#)
    private static let bindingKeyword = Pattern.exact(#"\b(const|let|var)\s+$"#)
    private static let functionValue = Pattern.exact(#"^\s*=\s*(async\s*)?(\([^()]*\)\s*=>|[\w$]+\s*=>|function\b)"#)
    private static let memberDot = Pattern.exact(#"\.\s*$"#)
    private static let callParen = Pattern.exact(#"^\s*\("#)
    private static let promiseExecutor = Pattern.exact(#"\bnew\s+Promise\s*\(\s*(async\s*)?(function\b[^(]*)?$"#)
    private static let functionBefore = Pattern.exact(#"function\b[^(]*$"#)
    private static let arrow = Pattern.exact(#"^\s*=>"#)
    // A call to a function named for acting (`clickByText(`, `page.press(`), not `querySelector(`.
    private static let actingCall = Pattern(
        #"(?:^|[^A-Za-z0-9_$])(click|press|tap|submit|confirm|choose|select|buy|pay|purchase|checkout|order|authori[sz]e|grant|allow)[A-Za-z0-9_]*\s*\("#)

    // MARK: The plain-read check, a token accept list copied from isPlainRead in action-class.ts

    private static let plainPunctuators: Set<String> = Set(
        ". ?. ( ) , ; => ! && || ?? ? : === !== == != < > <= >= + - * [ ] ...".split(separator: " ").map(String.init))
    private static let plainKeywords: Set<String> = ["return", "if", "typeof", "true", "false", "null"]
    private static let readProps: Set<String> = Set(
        "querySelector querySelectorAll getElementById closest textContent innerText getAttribute checked length map filter find some every trim join slice includes toLowerCase title body href stringify parse from"
            .split(separator: " ").map(String.init))
    private static let readNames: Set<String> = ["document", "JSON", "Array", "String", "Number", "Boolean", "undefined"]
    // JavaScript's \s, spelled out: ICU's would also take U+0085.
    private static let space = #"\t\n\u000b\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"#
    private static let token = Pattern.exact(
        #"[\#(space)]+|//[^\n\r\u2028\u2029]*|/\*[\s\S]*?\*/|(["'])(?:\\[\s\S]|(?!\1)[^\\\n\r])*\1"#
            + #"|[0-9]+(?:\.[0-9]+)?(?![A-Za-z0-9_$.])|[A-Za-z_$][A-Za-z0-9_$]*"#
            + #"|>>>=|\.\.\.|\?\.(?![0-9])|[!=]==|<<=|>>=|>>>|=>|[=!<>]=|&&|\|\||\?\?|\+\+|--|[\-\+\*/%\&\|\^]=|<<|>>|\*\*"#
            + #"|[\-\+\*%\&\|\^~<>=!\?:;,\.\(\)\[\]\{\}]"#)
    private static let skipped = Pattern.exact("^(?:[\(space)]|/[/*])")
    private static let lineBreak = Pattern.exact(#"[\n\r\u2028\u2029]"#)
    private static let literalStart = Pattern.exact(#"^["'0-9]"#)
    private static let digits = Pattern.exact(#"^[0-9]+$"#)
    private static let identifierStart = Pattern.exact(#"^[A-Za-z_$]"#)

    /// Page APIs that send data away from the page: forms, network calls, navigation and new requests.
    private static let sendAPIs: [Pattern] = [
        #"\.(submit|requestSubmit|click)\b(?!-)"#,
        #"(?<!wukong\.)\bfetch(Later)?\b"#,
        // Functions that run code, also when passed by reference (`[s].map(eval)`, `[s, 0].map(setTimeout)`).
        #"\b(eval|Function)\b|\bset(Timeout|Interval)\b(?!\s*\()"#,
        #"\b(XMLHttpRequest|sendBeacon|WebSocket|EventSource|RTCPeerConnection|WebTransport|postMessage|serviceWorker)\b"#,
        #"\blocation\s*=(?!=)"#,
        #"\blocation\s*\.\s*(\w+\s*=(?!=)|assign\b|replace\b)"#,
        #"\bopen\s*\("#,
        #"\b(window|self|globalThis|top|parent|opener)\s*\.\s*open\b"#,
        #"\.(src|href|action|formAction|srcset|srcdoc|poster|ping|codebase|baseVal)\s*=(?!=)"#,
        // ICU wants a bounded look-behind: more than 64 blanks between style and .background count as a write.
        #"(?<!\bstyle\s{0,64})\.background\s*=(?!=)|\.data\s*=\s*["'`]"#,
        #"setAttribute(NS)?\s*\(\s*[^"'`\s]"#,
        #"Object\.(assign|defineProperty|defineProperties)\s*\(\s*(?!\{)"#,
        #"\bnew\s+(Audio|Worker|SharedWorker|CSSStyleSheet)\b"#,
        #"\bimportScripts\b"#,
        #"\.(innerHTML|outerHTML)\s*\+?=(?!=)"#,
        #"\b(insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe|execCommand)\b"#,
        #"\bdocument\s*\.\s*(write|writeln)\b"#,
        #"createElement(NS)?\s*\(\s*[^"'`\s]"#,
        #"\burl\s*\("#,
        #"(?<!new\s{1,64})\bURL\s*\("#,
        #"\b(cssText|insertRule|replaceSync|adoptedStyleSheets)\b"#,
        #"\bdispatchEvent\b"#,
        #"\.on[A-Za-z]+\s*(\(|\.\s*(call|apply|bind)\b)"#,
        #"^(?=[\s\S]*\bparseFromString\b)(?=[\s\S]*\b(append|prepend|appendChild|insertBefore|replaceChildren|replaceWith|before|after|adoptNode|importNode)\s*\()"#,
        #"\b(setHTML|parseHTML)\b"#,
        #"\baddModule\b"#,
        #"\.(trigger(Handler)?|ajax|getJSON|getScript)\s*\(|(\$|\bjQuery)\s*\.\s*get\s*\(|\.load\s*\(\s*[^)\s]"#,
        #"\bnavigation\s*\.\s*navigate\b"#,
        // Obfuscation: code built from strings, imported, or reached by computed names.
        #"\b(window|self|globalThis|document|location|navigator|top|parent|frames|opener)\s*(\?\.)?\s*\["#,
        #"\]\s*(\?\.)?\s*\("#,
        #"\[\s*["'`](fetch|src|href|action|srcset|srcdoc|poster|ping|data|location|open|innerHTML|outerHTML|cookie|submit|click)["'`]\s*\]"#,
        #"\b(eval|import)\s*\("#,
        #"\b(Async|AsyncGenerator|Generator)?Function\s*\("#,
        #"\bconstructor\s*[(\[]|["'`]constructor["'`]"#,
        #"\bReflect\s*\.\s*(get|set|apply|construct)\b"#,
        #"\bset(Timeout|Interval|Immediate)\s*\(\s*["'`]"#,
        #"\bString\s*\.\s*(fromCharCode|fromCodePoint)\b"#,
        // `with` makes any bare name a property the text does not show; matched only where a statement can start.
        #"(^|[;\{\}):\n\r\u2028\u2029/]|\belse|\bdo)\s*with(\s|\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*)*\("#
    ].map(Pattern.exact) + [
        #"type\s*=\s*["']?submit"#,
        #"setAttribute(NS)?\s*\(\s*["'`](src|href|action|formaction|srcset|srcdoc|style|poster|data|ping|background|codebase|manifest|xlink:href|on\w+)["'`]"#,
        #"createElement(NS)?\s*\([^)]*?["'`](script|iframe|frame|object|embed|link|meta|base|portal|image|use)["'`]"#,
        #"\bimage-set\s*\(|@import\b"#
    ].map { Pattern($0) }

    /// Page APIs that submit, send data away, upload, or change what the site stores.
    private static let writeAPIs: [Pattern] = sendAPIs + [
        #"\bDataTransfer\b"#,
        #"document\.cookie\s*=(?!=)"#,
        #"\.setItem\s*\("#,
        #"\.value\s*=(?!=)"#,
        #"\.(checked|selected|selectedIndex|default(Value|Checked|Selected))\s*=(?!=)"#,
        #"\bgetOwnPropertyDescriptor\b|\.set\s*\.\s*call\b"#
    ].map(Pattern.exact) + [
        #"^(?=[\s\S]*(textarea|contenteditable))(?=[\s\S]*\.(textContent|innerText)\s*=(?!=))"#,
        #"setAttribute\s*\(\s*["'`]value"#
    ].map { Pattern($0) }

    private static let splitIdentifiers = Pattern(#"\S+"#)
    private static let upperRun = Pattern(#"(\p{Lu}+)(\p{Lu}\p{Ll})"#, caseInsensitive: false)
    private static let lowerThenUpper = Pattern(#"([\p{Ll}0-9])(\p{Lu})"#, caseInsensitive: false)
    private static let separators = Pattern(#"[_-]+"#)
}

/// A pattern compiled once. JavaScript's `\b` and `/i` are the reference: a word boundary here is an ASCII one (ICU's
/// would not split "Pay" from a following "é" or CJK letter, which the extension does).
private struct Pattern {
    private let regex: NSRegularExpression

    /// A case-sensitive pattern, as a JavaScript regex without the i flag.
    static func exact(_ source: String) -> Pattern { Pattern(source, caseInsensitive: false) }

    /// Every standalone use of a name, `$` included.
    static func identifier(_ name: String) -> Pattern {
        exact(#"(?<![\w$])"# + name.replacingOccurrences(of: "$", with: #"\$"#) + #"(?![\w$])"#)
    }

    init(_ source: String, caseInsensitive: Bool = true) {
        let word = "A-Za-z0-9_"
        let boundary = "(?:(?<![\(word)])(?=[\(word)])|(?<=[\(word)])(?![\(word)]))"
        regex = try! NSRegularExpression(
            pattern: source.replacingOccurrences(of: #"\b"#, with: boundary)
                .replacingOccurrences(of: #"[\w$]"#, with: "[\(word)$]").replacingOccurrences(of: #"\w"#, with: "[\(word)]"),
            options: caseInsensitive ? [.caseInsensitive] : [])
    }

    func matches(in text: String) -> [NSTextCheckingResult] {
        regex.matches(in: text, range: NSRange(location: 0, length: (text as NSString).length))
    }

    /// The length of the match that starts exactly at `offset`, or nil.
    func prefixLength(in text: NSString, at offset: Int) -> Int? {
        regex.firstMatch(in: text as String, options: .anchored, range: NSRange(location: offset, length: text.length - offset))?.range.length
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
