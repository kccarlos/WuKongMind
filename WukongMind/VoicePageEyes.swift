import UIKit
import WebKit

/// The page in front, for the voice model's picture (`VoicePagePicture`).
@MainActor
final class AppPageEyes: VoicePageEyes {
    private weak var app: AppModel?

    init(app: AppModel) { self.app = app }

    var isOn: Bool { app?.showsVoiceThePage ?? false }

    func check() async -> Result<VoicePageMark, VoicePictureHeldBack> {
        guard let app else { return .failure(.unreadable) }
        if let reason = app.hidesPageFromVoice { return .failure(reason) }
        let result = await app.browser.agentBridge.voicePageMark(savedKeys: app.browserAgentRuntimeConfig.redactedSecrets)
        // A screen of the app may have come up meanwhile.
        if let reason = app.hidesPageFromVoice { return .failure(reason) }
        return result
    }

    func take() async -> VoicePicture? {
        try? await app?.browser.agentBridge.voicePicture()
    }
}

extension AppModel {
    /// Trial switch, the person's yes to it, and the voice consent it rests on.
    var showsVoiceThePage: Bool {
        guard settings.voiceShowsPage, settings.voicePictureConsent != nil, let voiceProvider else { return false }
        return VoiceConsent.isGranted(voiceProvider, in: settings)
    }

    /// What is on screen instead of the page. The chat beside or over it is no reason: the picture is the page alone.
    var hidesPageFromVoice: VoicePictureHeldBack? {
        if browser.showsForumsHome { return .home }
        if rootPresentation != nil || router.sheetOnScreen != nil || router.isTabOverviewPresented || presentedError != nil {
            return .appScreen
        }
        if browser.isEditingAddress { return .typing }
        return browser.showsCrashNotice ? .unreadable : nil
    }
}

/// Addresses of pages the voice model gets no picture of.
enum VoicePageAddress {
    static func heldBack(_ url: URL) -> VoicePictureHeldBack? {
        guard ["http", "https"].contains(url.scheme?.lowercased()), let host = url.host()?.lowercased() else { return .notAWebPage }
        let raw = url.absoluteString
        // Also the page an address leads on to, and one written with escapes.
        for address in [raw, raw.removingPercentEncoding ?? raw] {
            switch YourStep.pageStep(at: address) {
            case .payment: return .payment
            case nil: break
            default: return .signIn
            }
            if address.range(of: paymentPath, options: [.regularExpression, .caseInsensitive]) != nil { return .payment }
            if address.range(of: signInPath, options: [.regularExpression, .caseInsensitive]) != nil { return .signIn }
        }
        if host.range(of: #"(^|\.)(pay|payments?|checkout|billing|tenpay)\."#, options: .regularExpression) != nil { return .payment }
        if host.range(of: #"(^|\.)(log-?in|sign-?in|auth|oauth|accounts?|sso|passport|idmsa|appleid)\."#, options: .regularExpression) != nil { return .signIn }
        return nil
    }

    private static let paymentPath = #"/(billing|wallet)(?=[/?#&]|$)"#
    private static let signInPath = #"/(log-?on|sign-?up|register|auth|sso|passwords?/(reset|new|edit|change|forgot)|(reset|forgot|change)[-_]?password|2fa|mfa|otp|verify)(?=[/?#&.]|$)"#
}

extension AgentBridge {
    /// The open page, when nothing on it speaks against a picture. What can't be checked does.
    func voicePageMark(savedKeys: [String]) async -> Result<VoicePageMark, VoicePictureHeldBack> {
        guard let webView, let url = webView.url else { return .failure(.unreadable) }
        if let reason = VoicePageAddress.heldBack(url) { return .failure(reason) }
        guard let page = try? await callAsyncJS(script: Self.voicePageScript, arguments: [:], world: Self.isolatedWorld, timeout: 3) as? [String: Any],
              let found = page["found"] as? String, let address = page["address"] as? String, let opened = page["opened"] as? Double,
              let place = page["place"] as? String, let words = page["words"] as? String
        else { return .failure(.unreadable) }
        switch found {
        case "": break
        case "field": return .failure(.secretField)
        case "part": return .failure(.hiddenPart)
        default: return .failure(.unreadable)
        }
        // Text for the model has saved keys taken out; a picture can't.
        guard UntrustedWebContent.redactSecrets(in: words, secrets: savedKeys) == words else { return .failure(.savedKey) }
        // The address of the page still there, and of the one that is on its way.
        guard let shown = URL(string: address), let now = webView.url else { return .failure(.unreadable) }
        for url in [shown, now] {
            if let reason = VoicePageAddress.heldBack(url) { return .failure(reason) }
        }
        func withoutFragment(_ url: URL) -> Substring { url.absoluteString.prefix { $0 != "#" } }
        guard withoutFragment(shown) == withoutFragment(now) else { return .failure(.pageChanged) }
        return .success(VoicePageMark(document: "\(address) \(opened)", place: place))
    }

    /// The visible part of the page. Only the web view draws it, so no bar, chat, card or keyboard of the app is in it.
    func voicePicture() async throws -> VoicePicture {
        guard let webView, webView.bounds.width > 1, webView.bounds.height > 1 else { throw AgentBridgeError.webViewUnavailable }
        let image = try await takeViewportSnapshot(of: webView, timeout: 5)
        return try await Task.detached(priority: .userInitiated) {
            let jpeg = try Self.jpeg(image, maxWidth: VoicePicture.longerSide, maxHeight: VoicePicture.longerSide)
            return VoicePicture(jpeg: jpeg.data, width: jpeg.width, height: jpeg.height, look: .init(grey: Self.grey(image)))
        }.value
    }

    private nonisolated static func grey(_ image: UIImage) -> [UInt8] {
        let side = VoicePicture.Look.side
        var pixels = [UInt8](repeating: 0, count: side * side)
        guard let picture = image.cgImage, let context = CGContext(
            data: &pixels, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side,
            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else { return [] }
        context.interpolationQuality = .medium
        context.draw(picture, in: CGRect(x: 0, y: 0, width: side, height: side))
        return pixels
    }

    /// `found`: "field" for a field that holds a secret, anywhere on the page, also when it is not shown now; "part" for
    /// a visible part nobody can look into (a frame of another site, a closed component), or a frame named for paying.
    private static let voicePageScript = #"""
    \#(AgentBridge.sensitiveFieldScript)
    const paying = /pay|checkout|stripe|braintree|adyen|klarna|card|3ds|captcha|log-?in|sign-?in|oauth/i;
    const size = (el) => el.getBoundingClientRect();
    const isDrawn = (el) => {
      const style = el.ownerDocument.defaultView.getComputedStyle(el), box = size(el);
      return box.width > 2 && box.height > 2 && style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0;
    };
    const isInView = (el) => {
      const view = el.ownerDocument.defaultView, box = size(el);
      return box.bottom > 0 && box.right > 0 && box.top < view.innerHeight && box.left < view.innerWidth;
    };
    const words = new Set();
    const keep = (text) => { for (const word of (text || "").split(/\s+/)) if (word.length >= 6) words.add(word); };
    const look = (root) => {
      keep(root.body ? root.body.innerText : root.textContent);
      for (const el of root.querySelectorAll("*")) {
        const tag = el.localName;
        const editable = el.getAttribute("contenteditable");
        if (["input", "textarea", "select"].includes(tag) || editable !== null) {
          if (el.type !== "hidden" && isSensitiveField(el)) return "field";
          keep(el.value);
        }
        if (el.shadowRoot) {
          const found = look(el.shadowRoot);
          if (found) return found;
        } else if (tag.includes("-") && el.childNodes.length === 0 && size(el).width >= 60 && size(el).height >= 20 && isDrawn(el) && isInView(el)) {
          return "part";
        }
        if (["iframe", "frame", "object", "embed"].includes(tag)) {
          let inner = null;
          try { inner = el.contentDocument; } catch (error) { inner = null; }
          if (inner) {
            const found = look(inner);
            if (found) return found;
          } else if (isDrawn(el)) {
            const name = [el.src, el.data, el.name, el.id, el.title, el.getAttribute("allow")].join(" ");
            if (isInView(el) || paying.test(name) || isSensitiveFieldText(name)) return "part";
          }
        }
      }
      return "";
    };
    const zoom = window.visualViewport ? [visualViewport.scale, visualViewport.pageLeft, visualViewport.pageTop] : [1, scrollX, scrollY];
    const found = look(document);
    return { found, words: Array.from(words).join("\n"), address: location.href, opened: performance.timeOrigin, place: zoom.map((n) => Math.round(n * 10) / 10).join(" ") };
    """#
}
