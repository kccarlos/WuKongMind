import Foundation

// The run_js branch of the cross-site judge: the extension's page-world `codeMaySendOffPage(code) || classifyCode(code) === 'write'`
// (Extension/src/shared/tools/action-class.ts), applied in both worlds on iOS, whose isolated world has no CSP fence. The
// patterns are copied from there one for one; a lookbehind that JS leaves unbounded is bounded (ICU requires it).
// shortcut: judged on the code text before it runs, so it is not complete (see classifyCode's list of what it misses).
extension CrossSiteJudge {
    /// True when run_js code may send data off the page (network, navigation, forms, markup that loads URLs) or change
    /// the page, so its own handlers may send. Code that is not a string counts as sending.
    static func codeMaySendOffPage(_ code: String?) -> Bool {
        guard let code else { return true }
        return matchesAny(code, sendPatterns) || writesPage(code)
    }

    private static func rx(_ pattern: String, ignoreCase: Bool = false) -> NSRegularExpression {
        // Every pattern compiles: CrossSiteJudgeFixtureTests runs all of them on every call that reads only.
        // swiftlint:disable:next force_try
        try! NSRegularExpression(pattern: pattern, options: ignoreCase ? .caseInsensitive : [])
    }

    private static func test(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    private static let sendPatterns: [NSRegularExpression] = [
        rx(##"\.(submit|requestSubmit|click)\b(?!-)"##),
        rx(##"type\s*=\s*["']?submit"##, ignoreCase: true),
        rx(##"(?<!wukong\.)\bfetch(Later)?\b"##),
        rx(##"\b(eval|Function)\b|\bset(Timeout|Interval)\b(?!\s*\()"##),
        rx(##"\b(XMLHttpRequest|sendBeacon|WebSocket|EventSource|RTCPeerConnection|WebTransport|postMessage|serviceWorker)\b"##),
        rx(##"\blocation\s*=(?!=)"##),
        rx(##"\blocation\s*\.\s*(\w+\s*=(?!=)|assign\b|replace\b)"##),
        rx(##"\bopen\s*\("##),
        rx(##"\b(window|self|globalThis|top|parent|opener)\s*\.\s*open\b"##),
        rx(##"\.(src|href|action|formAction|srcset|srcdoc|poster|ping|codebase|baseVal)\s*=(?!=)"##),
        rx(##"(?<!\bstyle\s{0,20})\.background\s*=(?!=)|\.data\s*=\s*["'`]"##),
        rx(##"setAttribute(NS)?\s*\(\s*["'`](src|href|action|formaction|srcset|srcdoc|style|poster|data|ping|background|codebase|manifest|xlink:href|on\w+)["'`]"##, ignoreCase: true),
        rx(##"setAttribute(NS)?\s*\(\s*[^"'`\s]"##),
        rx(##"Object\.(assign|defineProperty|defineProperties)\s*\(\s*(?!\{)"##),
        rx(##"\bnew\s+(Audio|Worker|SharedWorker|CSSStyleSheet)\b"##),
        rx(##"\bimportScripts\b"##),
        rx(##"\.(innerHTML|outerHTML)\s*\+?=(?!=)"##),
        rx(##"\b(insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe|execCommand)\b"##),
        rx(##"\bdocument\s*\.\s*(write|writeln)\b"##),
        rx(##"createElement(NS)?\s*\([^)]*?["'`](script|iframe|frame|object|embed|link|meta|base|portal|image|use)["'`]"##, ignoreCase: true),
        rx(##"createElement(NS)?\s*\(\s*[^"'`\s]"##),
        rx(##"\burl\s*\("##),
        rx(##"(?<!new\s{1,20})\bURL\s*\("##),
        rx(##"\bimage-set\s*\(|@import\b"##, ignoreCase: true),
        rx(##"\b(cssText|insertRule|replaceSync|adoptedStyleSheets)\b"##),
        rx(##"\bdispatchEvent\b"##),
        rx(##"\.on[A-Za-z]+\s*(\(|\.\s*(call|apply|bind)\b)"##),
        rx(##"^(?=[\s\S]*\bparseFromString\b)(?=[\s\S]*\b(append|prepend|appendChild|insertBefore|replaceChildren|replaceWith|before|after|adoptNode|importNode)\s*\()"##),
        rx(##"\b(setHTML|parseHTML)\b"##),
        rx(##"\baddModule\b"##),
        rx(##"\.(trigger(Handler)?|ajax|getJSON|getScript)\s*\(|(\$|\bjQuery)\s*\.\s*get\s*\(|\.load\s*\(\s*[^)\s]"##),
        rx(##"\bnavigation\s*\.\s*navigate\b"##),
        rx(##"\b(window|self|globalThis|document|location|navigator|top|parent|frames|opener)\s*(\?\.)?\s*\["##),
        rx(##"\]\s*(\?\.)?\s*\("##),
        rx(##"\[\s*["'`](fetch|src|href|action|srcset|srcdoc|poster|ping|data|location|open|innerHTML|outerHTML|cookie|submit|click)["'`]\s*\]"##),
        rx(##"\b(eval|import)\s*\("##),
        rx(##"\b(Async|AsyncGenerator|Generator)?Function\s*\("##),
        rx(##"\bconstructor\s*[([]|["'`]constructor["'`]"##),
        rx(##"\bReflect\s*\.\s*(get|set|apply|construct)\b"##),
        rx(##"\bset(Timeout|Interval|Immediate)\s*\(\s*["'`]"##),
        rx(##"\bString\s*\.\s*(fromCharCode|fromCodePoint)\b"##),
        rx(##"(^|[;{}):\n\r\u2028\u2029/]|\belse|\bdo)\s*with(\s|\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*)*\("##)
    ]

    private static let writePatterns: [NSRegularExpression] = sendPatterns + [
        rx(##"\bDataTransfer\b"##),
        rx(##"document\.cookie\s*=(?!=)"##),
        rx(##"\.setItem\s*\("##),
        rx(##"\.value\s*=(?!=)"##),
        rx(##"\.(checked|selected|selectedIndex|default(Value|Checked|Selected))\s*=(?!=)"##),
        rx(##"^(?=[\s\S]*(textarea|contenteditable))(?=[\s\S]*\.(textContent|innerText)\s*=(?!=))"##, ignoreCase: true),
        rx(##"\bgetOwnPropertyDescriptor\b|\.set\s*\.\s*call\b"##),
        rx(##"setAttribute\s*\(\s*["'`]value"##, ignoreCase: true)
    ]

    // A computed key built with +, matched with string contents blanked so CSS selectors such as '[data-id="' + id + '"]' do not count.
    private static let builtKey = rx(##"\[[^\]]*["'`]\s*\+"##)
    private static let stringLiteral = rx(##"(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1"##)
    private static let stringOrComment = rx(##"//[^\n]*|/\*[\s\S]*?\*/|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1"##)
    private static let escapes = rx(##"\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})"##, ignoreCase: true)
    private static let writeWordsEnglish = rx(##"\b(submit|send|delete|post|publish|reply|upload|unsubscribe|transfer)\b"##, ignoreCase: true)
    private static let writeWordsChinese = rx(##"提交|发送|發送|送出|删除|刪除|发布|發布|發佈|回复|回覆|上传|上傳|转账|轉帳|确认|確認"##)
    private static let payWords = rx(##"\b(pay|buy|purchase|check\s*out|place\s+(your\s+)?order|confirm\s+(order|purchase|payment)|subscribe|donate|book\s+now|(complete|submit)\s+order|order\s+now|continue\s+to\s+payment|jetzt\s+kaufen|zahlungspflichtig\s+bestellen|comprar)\b|購入|注文を確定|결제|구매|支付|付款|购买|購買|结账|結帳|下单|下單|提交订单|提交訂單"##, ignoreCase: true)
    private static let consentWords = rx(##"\b(authori[sz]e|grant)\b|allow access|授权|授權"##, ignoreCase: true)
    private static let actingCall = rx(##"(?:^|[^\w$])(click|press|tap|submit|confirm|choose|select|buy|pay|purchase|checkout|order|authori[sz]e|grant|allow)\w*\s*\("##, ignoreCase: true)

    // Changes the page or submits: the send patterns plus typed values, storage and cookies, or a button named for a change.
    private static func writesPage(_ code: String) -> Bool {
        if test(writeWordsEnglish, code) || test(writeWordsChinese, code) || matchesAny(code, writePatterns) { return true }
        // A page helper named for acting on a payment or consent word may pay or grant: ask first.
        return (test(payWords, code) || test(consentWords, code)) && test(actingCall, decodeEscapes(code))
    }

    private static func matchesAny(_ code: String, _ patterns: [NSRegularExpression]) -> Bool {
        [code, decodeEscapes(code)].contains { text in
            patterns.contains { test($0, text) }
                || test(builtKey, replacing(stringLiteral, in: text, with: "$1$1"))
                || hasStringTimer(text)
        }
    }

    private static func replacing(_ regex: NSRegularExpression, in text: String, with template: String) -> String {
        regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: template)
    }

    // The code with \u, \u{} and \x escapes decoded, so fe\u0074ch( reads as fetch(.
    private static func decodeEscapes(_ code: String) -> String {
        var result = code as NSString
        for match in escapes.matches(in: code, range: NSRange(location: 0, length: result.length)).reversed() {
            let digits = (1...3).lazy.map { match.range(at: $0) }.first { $0.location != NSNotFound }!
            guard let point = UInt32(result.substring(with: digits), radix: 16), let scalar = Unicode.Scalar(point) else { continue }
            result = result.replacingCharacters(in: match.range, with: String(Character(scalar))) as NSString
        }
        return result as String
    }

    // MARK: String timers

    private static let timerCall = rx(##"\bset(?:Timeout|Interval)\s*\(\s*(?!function\b|async\s*(?:\(|[\w$]+\s*=>|function\b)|\([^()]*\)\s*=>|[\w$]+\s*=>)(?:([\w$]+)\s*[,)])?"##)
    private static let timerCallTail = rx(##"\bset(?:Timeout|Interval)\s*\(\s*$"##)
    private static let commaOrParenHead = rx(##"^\s*[,)]"##)
    private static let functionKeywordTail = rx(##"\bfunction\s*\*?\s*$"##)
    private static let declarationTail = rx(##"\b(const|let|var)\s+$"##)
    private static let functionValue = rx(##"^\s*=\s*(async\s*)?(\([^()]*\)\s*=>|[\w$]+\s*=>|function\b)"##)
    private static let dotTail = rx(##"\.\s*$"##)
    private static let callHead = rx(##"^\s*\("##)
    private static let promiseExecutor = rx(##"\bnew\s+Promise\s*\(\s*(async\s*)?(function\b[^(]*)?$"##)
    private static let arrowHead = rx(##"^\s*=>"##)
    private static let functionBeforeParen = rx(##"function\b[^(]*$"##)

    private static func identifier(_ name: String) -> NSRegularExpression {
        rx("(?<![\\w$])\(NSRegularExpression.escapedPattern(for: name))(?![\\w$])")
    }

    // A timer whose callback is not a function written in the code may run a string: setTimeout(s, 0). Comments, strings
    // and templates are blanked first; a name that also appears inside one counts as a string.
    private static func hasStringTimer(_ text: String) -> Bool {
        let code = replacing(stringOrComment, in: text, with: " ")
        func count(_ source: String, _ name: String) -> Int {
            identifier(name).numberOfMatches(in: source, range: NSRange(location: 0, length: (source as NSString).length))
        }
        func timerCount(_ source: String) -> Int { count(source, "setTimeout") + count(source, "setInterval") }
        // A regex literal or a quote inside a template placeholder can pair quotes wrongly and blank a timer call itself.
        if timerCount(text) > timerCount(code) { return true }
        let nsCode = code as NSString
        return timerCall.matches(in: code, range: NSRange(location: 0, length: nsCode.length)).contains { match in
            let nameRange = match.range(at: 1)
            guard nameRange.location != NSNotFound else { return true }
            let name = nsCode.substring(with: nameRange)
            return count(text, name) != count(code, name) || !isFunctionName(code, name, match.range.location)
        }
    }

    // A name passed to a timer is a function only when the code binds it exactly once, as a function declaration, a const,
    // let or var holding a function, or a parameter of an inline new Promise(...) executor that encloses the timer, and
    // otherwise only calls it or passes it to timers. Any other use (reassigned, shadowed, a property) counts as a string.
    private static func isFunctionName(_ code: String, _ name: String, _ timerAt: Int) -> Bool {
        let nsCode = code as NSString
        var bindings = 0
        for match in identifier(name).matches(in: code, range: NSRange(location: 0, length: nsCode.length)) {
            let at = match.range.location
            let before = nsCode.substring(to: at) as NSString
            let after = nsCode.substring(from: at + match.range.length) as NSString
            let open = before.range(of: "(", options: .backwards).location
            let close = after.range(of: ")").location
            let lastClose = before.range(of: ")", options: .backwards).location
            let inList = open != NSNotFound && open > (lastClose == NSNotFound ? -1 : lastClose)
                && close != NSNotFound && !after.substring(to: close).contains("(")
            let pre = inList ? before.substring(to: open) : ""
            let afterList = inList ? after.substring(from: close + 1) : ""
            if test(timerCallTail, before as String) && test(commaOrParenHead, after as String) {
                continue
            } else if test(functionKeywordTail, before as String) || (test(declarationTail, before as String) && test(functionValue, after as String)) {
                bindings += 1
            } else if !test(dotTail, before as String) && test(callHead, after as String) {
                continue
            } else if test(promiseExecutor, before as String) && test(arrowHead, after as String) {
                bindings += enclosesTimer(code, at + match.range.length, timerAt) ? 1 : 2
            } else if inList && test(promiseExecutor, pre) && (test(functionBeforeParen, pre) || test(arrowHead, afterList)) {
                bindings += enclosesTimer(code, at + match.range.length + close + 1, timerAt) ? 1 : 2
            } else {
                return false
            }
        }
        return bindings == 1
    }

    // True when the code between a parameter list and the timer stays inside that function's body.
    private static func enclosesTimer(_ code: String, _ from: Int, _ to: Int) -> Bool {
        guard from < to else { return true }
        var depth = 0
        var opened = false
        for char in (code as NSString).substring(with: NSRange(location: from, length: to - from)) {
            depth += "([{".contains(char) ? 1 : ")]}".contains(char) ? -1 : 0
            opened = opened || depth > 0
            if depth < 0 || (depth == 0 && (opened || char == "," || char == ";")) { return false }
        }
        return true
    }
}
