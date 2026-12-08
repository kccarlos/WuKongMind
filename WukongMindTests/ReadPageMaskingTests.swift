import Foundation
import UIKit
import WebKit
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// A real WKWebView holding one HTML page, read the way the agent's read_page tool reads it (structure mode).
@MainActor
final class ReadPageHarness: NSObject, WKNavigationDelegate {
    private var continuation: CheckedContinuation<Void, Error>?
    private let webView: WKWebView
    private let window: UIWindow

    init(html: String) async throws {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844), configuration: config)
        window = UIWindow(frame: webView.frame)
        super.init()
        webView.navigationDelegate = self
        let controller = UIViewController()
        controller.view.addSubview(webView)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            continuation = cont
            webView.loadHTMLString("<html><body>" + html + "</body></html>", baseURL: URL(string: "https://fixture.local/form"))
        }
    }

    #if canImport(WukongMind)
    func structure() async throws -> String {
        try await AgentBridge(webView: webView).readPage(mode: .structure, selector: nil, maxLength: 400_000)
    }

    static func structure(of html: String) async throws -> String {
        let page = try await ReadPageHarness(html: html)
        defer { page.close() }
        return try await page.structure()
    }
    #endif

    func close() {
        webView.navigationDelegate = nil
        window.isHidden = true
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        MainActor.assumeIsolated { finish(nil) }
    }

    nonisolated func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        MainActor.assumeIsolated { finish(error) }
    }

    nonisolated func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        MainActor.assumeIsolated { finish(error) }
    }

    private func finish(_ error: Error?) {
        guard let cont = continuation else { return }
        continuation = nil
        if let error { cont.resume(throwing: error) } else { cont.resume() }
    }
}

/// read_page hides what a person would not want a model to see: one-time codes, card and ID numbers, tokens and
/// passwords, by what the field is called, not only by type=password. The two lists sit side by side: every field in
/// mustHide must show "[masked]" and never its value; every field in mustStayVisible must show its value.
final class ReadPageMaskingTests: XCTestCase {
    #if canImport(WukongMind)
    private let mustHide: [String] = [
        #"type="password""#,
        #"autocomplete="one-time-code""#,
        #"autocomplete="cc-number""#,
        #"autocomplete="cc-csc""#,
        #"autocomplete="cc-exp""#,
        #"autocomplete="cc-name""#,
        #"name="otp""#,
        #"name="totp_code""#,
        #"id="otpCode""#,
        #"name="sms_code""#,
        #"name="cvv""#,
        #"id="cvc2""#,
        #"name="card_number""#,
        #"name="cardNumber""#,
        #"name="credit-card""#,
        #"name="ssn""#,
        #"name="social_security""#,
        #"name="pin""#,
        #"name="api_token""#,
        #"name="accessToken""#,
        #"name="csrf-token""#,
        #"name="routing_number""#,
        #"name="iban""#,
        #"name="newPassword""#,
        #"name="pwd""#,
        #"aria-label="Verification code""#,
        #"placeholder="Security code""#,
        #"aria-label="Mot de passe""#,
        #"aria-label="Contraseña""#,
        #"aria-label="验证码""#,
        #"name="o&#8203;tp""#,
        #"name="ｏｔｐ""#,
        #"inputmode="numeric" maxlength="6""#,
        #"name="f1" value="4111 1111 1111 1111""#,
        #"name="f2" value="123-45-6789""#,
        #"name="code" maxlength="8""#,
        #"name="token""#,
        #"name="accesstoken""#,
        #"name="sessiontoken""#,
        #"name="csrftoken""#,
        #"name="authtoken""#,
        #"id="reset_token""#,
        #"name="id_token""#,
        #"name="api_key""#,
        #"name="private_key""#,
        #"name="passphrase""#,
    ]

    private let mustStayVisible: [String] = [
        #"name="country_code""#,
        #"name="pageToken""#,
        #"name="sort_key""#,
        #"aria-label="Country code" maxlength="4""#,
        #"name="country-code" maxlength="5""#,
        #"aria-label="Area code" maxlength="4""#,
        #"name="page_token""#,
        #"name="monkey""#,
        #"name="pagetoken""#,
        #"name="nextpagetoken""#,
        #"name="tokenizer""#,
        #"name="secretary""#,
        #"name="laptop""#,
        #"name="next_page_token""#,
        #"name="ticket_id""#,
        #"name="city""#,
        #"name="email""#,
        #"name="q" type="search""#,
        #"name="spinner""#,
        #"name="compass""#,
        #"name="passage""#,
        #"name="hotpot""#,
        #"name="shipping""#,
        #"name="zip" aria-label="Zip code" maxlength="5""#,
        #"name="f3" aria-label="Order number" value="123456789""#,
        #"name="f4" value="4111111111111112""#,
        #"name="rating" maxlength="1" pattern="[0-9]""#,
    ]

    /// Each high-signal stem alone, joined to another word in every common way, and plural: one rule must catch them all.
    private var generatedMustHide: [String] {
        let stems = ["token", "secret", "otp", "cvv", "cvc", "ssn"]
        return stems.flatMap { stem -> [String] in
            var names = [stem, "zz_\(stem)", "zz\(stem)", "zz\(stem.prefix(1).uppercased() + stem.dropFirst())", "\(stem)_zz"]
            if stem == "token" || stem == "secret" { names += ["\(stem)s", "zz_\(stem)s"] }
            return names.map { #"name="\#($0)""# }
        }
    }

    private func input(_ attrs: String, _ index: Int) -> String {
        attrs.contains(" value=") ? "<input \(attrs)>" : "<input \(attrs) value=\"V\(index)X\">"
    }

    /// What a visible field shows: its own preset value, else the marker the test gave it.
    private func marker(_ attrs: String, _ index: Int) -> String {
        guard let range = attrs.range(of: #"value=""#) else { return "V\(index)X" }
        return String(attrs[range.upperBound...].prefix { $0 != "\"" })
    }

    @MainActor
    func testSensitiveFieldsAreMaskedAndOrdinaryOnesStayVisible() async throws {
        let hide = mustHide + generatedMustHide
        let all = hide + mustStayVisible
        let out = try await ReadPageHarness.structure(of: all.enumerated().map { "<p>" + input($0.element, $0.offset) + "</p>" }.joined())
        for (index, attrs) in all.enumerated() {
            if index < hide.count {
                XCTAssertFalse(out.contains(marker(attrs, index)), "must be hidden: \(attrs)")
            } else {
                XCTAssertTrue(out.contains(marker(attrs, index)), "must stay visible: \(attrs)")
            }
        }
        XCTAssertGreaterThanOrEqual(out.components(separatedBy: "[masked]").count - 1, hide.count)
    }

    @MainActor
    func testTextareaAndEditableHostsDoNotLeakThroughTheirLabel() async throws {
        let out = try await ReadPageHarness.structure(of: """
            <textarea name="otp">LEAKTEXTAREA</textarea><textarea name="notes">KEEPTEXTAREA</textarea>
            <div contenteditable="true" id="otp">LEAKEDITABLE</div><div contenteditable="true" id="notes">KEEPEDITABLE</div>
            <div contenteditable="plaintext-only" id="otp2">LEAKPLAIN</div><div contenteditable="" id="otp3">LEAKEMPTY</div>
            """)
        XCTAssertFalse(out.contains("LEAKTEXTAREA"))
        XCTAssertFalse(out.contains("LEAKEDITABLE"))
        XCTAssertFalse(out.contains("LEAKPLAIN"))
        XCTAssertFalse(out.contains("LEAKEMPTY"))
        XCTAssertTrue(out.contains("KEEPTEXTAREA"))
        XCTAssertTrue(out.contains("KEEPEDITABLE"))
    }

    @MainActor
    func testCodeBoxRunsAreMaskedAndLoneBoxesAreNot() async throws {
        func boxes(_ count: Int, _ attrs: String, join: String = "") -> String {
            "<div>" + (0..<count).map { "<input \(attrs) value=\"B\($0)Z\">" }.joined(separator: join) + "</div>"
        }
        let hidden = [
            boxes(6, #"maxlength="1""#),
            boxes(6, #"maxlength="1" inputmode="numeric""#, join: "<span>-</span>"),
            boxes(4, #"maxlength="1""#, join: "<input type=\"hidden\">"),
            boxes(2, #"maxlength="1" inputmode="numeric""#),
            "<div>" + (0..<6).map { "<label>Digit \($0 + 1)</label><input maxlength=\"1\" value=\"B\($0)Z\">" }.joined() + "</div>",
            "<div>" + (0..<4).map { "<label>Character <input maxlength=\"1\" value=\"B\($0)Z\"></label>" }.joined() + "</div>",
        ]
        let visible = [
            boxes(1, #"maxlength="1" inputmode="numeric""#),
            boxes(2, #"maxlength="1" type="text""#),
            boxes(3, #"maxlength="1" type="text""#),
            "<div><input maxlength=\"1\" inputmode=\"numeric\" value=\"B0Z\"><input name=\"note\"><input maxlength=\"1\" inputmode=\"numeric\" value=\"B1Z\"></div>",
        ]
        for html in hidden {
            let out = try await ReadPageHarness.structure(of: html)
            XCTAssertFalse(out.contains("B0Z"), "must be hidden: \(html)")
            XCTAssertTrue(out.contains("[masked]"), html)
        }
        for html in visible {
            let out = try await ReadPageHarness.structure(of: html)
            XCTAssertTrue(out.contains("B0Z"), "must stay visible: \(html)")
        }
    }

    /// Timing of read_page on a long page full of fields; the numbers are printed so before and after can be compared.
    @MainActor
    func testReadPageTimingOnALongPage() async throws {
        let row = { (i: Int) in
            "<tr><td><a href=\"/p/\(i)\">Item \(i)</a></td><td><input name=\"qty\(i)\" value=\"\(i)\"></td><td><input name=\"code\(i)\" maxlength=\"6\" value=\"A\(i)\"><input type=\"text\" name=\"city\(i)\" value=\"Town \(i)\"></td></tr>"
        }
        let html = "<table>" + (0..<1_500).map(row).joined() + "</table>"
        let page = try await ReadPageHarness(html: html)
        defer { page.close() }
        var samples: [Double] = []
        for _ in 0..<7 {
            let start = Date()
            _ = try await page.structure()
            samples.append(Date().timeIntervalSince(start) * 1000)
        }
        samples.sort()
        print("READ_PAGE_TIMING fields=4500 read_ms median=\(Int(samples[3])) min=\(Int(samples[0])) max=\(Int(samples[6]))")
    }
    #endif
}
