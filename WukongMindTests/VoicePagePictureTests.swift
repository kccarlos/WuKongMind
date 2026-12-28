import WebKit
import XCTest
@testable import WukongMind

/// The trial that shows voice the page: when one picture goes to Google, and above all when none may.
@MainActor
final class VoicePagePictureTests: XCTestCase {
    private var transports: [FakeLiveTransport] = []
    private var navigator = FakeVoiceNavigator()
    private var clock = ManualVoiceClock()
    private var log = VoiceDeveloperLog()
    private var windows: [UIWindow] = []

    override func setUp() async throws {
        transports = []
        navigator = FakeVoiceNavigator()
        clock = ManualVoiceClock()
        log = VoiceDeveloperLog()
        log.isRecording = true
    }

    override func tearDown() async throws {
        windows.forEach { $0.isHidden = true }
        windows = []
    }

    // MARK: When one goes

    func testOnePictureGoesBesideTheSpeechOfATurn() async throws {
        let eyes = FakePageEyes()
        eyes.holds = true
        let session = try await started(eyes)
        speak(session)
        try await waitUntil { eyes.isTaking }
        session.microphoneFrame(Data(count: 6))
        XCTAssertEqual(turn(), [.audio(4), .audio(6)], "speech does not wait")
        eyes.release()
        try await waitUntil { self.pictures() == 1 }
        // A pause within the sentence is the same turn.
        session.captureGate(open: false)
        session.captureGate(open: true)
        session.microphoneFrame(Data(count: 8))
        XCTAssertEqual(turn(), [.audio(4), .audio(6), .picture(3), .audio(8)])
        XCTAssertEqual(eyes.taken, 1)
        XCTAssertEqual(transports[0].sent.last { $0.contains("video") }, #"{"realtimeInput":{"video":{"data":"AQID","mimeType":"image/jpeg"}}}"#)
        XCTAssertEqual(kinds(), [.picture])

        // Google counts all pictures in the context together.
        session.receive(Data(#"{"usageMetadata":{"promptTokenCount":900,"promptTokensDetails":[{"modality":"TEXT","tokenCount":600},{"modality":"VIDEO","tokenCount":280},{"modality":"AUDIO","tokenCount":20}]}}"#.utf8))
        let entry = try XCTUnwrap(log.conversations.first?.entries.last)
        XCTAssertEqual(entry.pictureTokens, 280)
        XCTAssertEqual(entry.picture?.look, VoicePicture.Look(), "the address is not kept: a key may be in it")
        XCTAssertTrue(VoiceLogText.text(entry).hasPrefix("471 × 1024 · "), VoiceLogText.text(entry))
        XCTAssertTrue(VoiceLogText.text(entry).contains("280"), VoiceLogText.text(entry))
    }

    func testTheNextTurnsSendOnlyWhatLooksNewAndNotTooOften() async throws {
        let eyes = FakePageEyes()
        let session = try await started(eyes)
        speak(session)
        try await waitUntil { self.pictures() == 1 }

        try await nextTurn(session, after: 0, expecting: .tooSoon)
        clock.advance(5)
        try await nextTurn(session, after: 0, expecting: .unchanged)
        eyes.mark.place = "1 0 600"
        speak(session)
        try await waitUntil { self.pictures() == 2 }
        // The page changed where it stands: one line of text more.
        endTurn(session)
        clock.advance(5)
        eyes.grey[7] += 40
        speak(session)
        try await waitUntil { self.pictures() == 3 }
        XCTAssertEqual(eyes.taken, 4)
    }

    /// A model that starts afresh has seen nothing; one that resumes knows what its handle covers.
    func testANewConnectionGetsAPictureAgain() async throws {
        let eyes = FakePageEyes()
        let session = try await started(eyes)
        session.receive(Data(#"{"sessionResumptionUpdate":{"newHandle":"early","resumable":true}}"#.utf8))
        speak(session)
        try await waitUntil { self.pictures() == 1 }
        endTurn(session)
        clock.advance(6)
        // The handle is older than the picture.
        try await reconnect(session, transports: 2)
        speak(session)
        try await waitUntil { self.pictures() == 2 }
        endTurn(session)
        session.receive(Data(#"{"serverContent":{"turnComplete":true},"sessionResumptionUpdate":{"newHandle":"late","resumable":true}}"#.utf8))
        session.receive(Data(#"{"sessionResumptionUpdate":{"newHandle":"later","resumable":true}}"#.utf8))
        clock.advance(6)
        try await reconnect(session, transports: 3)
        try await nextTurn(session, after: 0, expecting: .unchanged)
        clock.advance(6)
        try await reconnect(session, transports: 4, close: LiveClose(code: LiveClose.policyViolation, reason: "Session not found"))
        speak(session)
        try await waitUntil { self.pictures() == 3 }
    }

    // MARK: When none goes

    /// Off, and a session that knows nothing of pictures: the same frames to the byte.
    func testOffSendsTheSameFrames() async throws {
        func play(_ eyes: FakePageEyes?) async throws -> [String] {
            transports = []
            clock = ManualVoiceClock()
            let session = try await started(eyes)
            speak(session)
            session.receive(Data(#"{"serverContent":{"inputTranscription":{"text":"What is this?"}}}"#.utf8))
            endTurn(session)
            session.receive(Data(#"{"serverContent":{"outputTranscription":{"text":"Sweets."},"turnComplete":true}}"#.utf8))
            speak(session)
            endTurn(session)
            let frames = transports.flatMap(\.sent)
            session.stop()
            return frames
        }
        let eyes = FakePageEyes()
        eyes.isOn = false
        let off = try await play(eyes), none = try await play(nil)
        XCTAssertEqual(off, none)
        XCTAssertEqual(eyes.checks, 0, "the page is not even looked at")
        let setup = try XCTUnwrap(none.first)
        XCTAssertFalse(setup.contains("mediaResolution"))
        XCTAssertFalse(setup.contains("A picture shows"))
        XCTAssertFalse(log.conversations.flatMap(\.entries).contains { $0.kind == .picture || $0.kind == .pictureHeldBack })

        let on = try await play(FakePageEyes())
        XCTAssertTrue(on[0].contains(#""mediaResolution":"MEDIA_RESOLUTION_HIGH""#))
        XCTAssertTrue(on[0].contains("A picture shows the web page as the user sees it now"))
    }

    /// Every reason the page itself can give, before the picture is taken and right after.
    func testAPageThatMayNotBeShownIsNeverSent() async throws {
        for reason in VoicePictureHeldBack.allCases {
            for failing in 1...2 {
                let eyes = FakePageEyes()
                eyes.answers = failing == 1 ? [.failure(reason)] : [.success(eyes.mark), .failure(reason)]
                let session = try await started(eyes)
                speak(session)
                try await waitUntil { self.log.conversations.last?.entries.last?.heldBack == reason }
                XCTAssertEqual(eyes.taken, failing - 1, "\(reason)")
                XCTAssertEqual(pictures(), 0, "\(reason)")
                session.stop()
            }
        }
        let eyes = FakePageEyes()
        eyes.answers = [.success(eyes.mark), .success(VoicePageMark(document: "https://other.example/ 2", place: "1 0 0"))]
        let moved = try await started(eyes)
        speak(moved)
        try await waitUntil { self.log.conversations.last?.entries.last?.heldBack == .pageChanged }
        let blind = FakePageEyes()
        blind.canTake = false
        let blank = try await started(blind)
        speak(blank)
        try await waitUntil { self.log.conversations.last?.entries.last?.heldBack == .unreadable }
        XCTAssertEqual(pictures(), 0)
    }

    /// What happens in the conversation while the picture is being taken.
    func testThePictureIsDroppedWhenItsMomentIsOver() async throws {
        let cases: [(VoicePictureHeldBack, @MainActor (VoiceSession, FakePageEyes) async throws -> Void)] = [
            (.muted, { session, _ in session.setMuted(true) }),
            (.muted, { session, _ in session.setPausedForTyping(true) }),
            (.switchedOff, { _, eyes in eyes.isOn = false }),
            (.turnOver, { session, _ in self.endTurn(session) }),
            (.turnOver, { session, _ in
                session.receive(Data(#"{"serverContent":{"inputTranscription":{"text":"Go back"}}}"#.utf8))
                session.captureGate(open: false)
                session.receive(Data(#"{"toolCall":{"functionCalls":[{"id":"1","name":"browse_move","args":{}}]}}"#.utf8))
            }),
            (.turnOver, { session, _ in session.stop() }),
            (.connecting, { session, _ in try await self.reconnect(session, transports: 2) }),
            (.confirming, { session, _ in self.ask(session) }),
        ]
        for (reason, happen) in cases {
            transports = []
            let eyes = FakePageEyes()
            eyes.holds = true
            let session = try await started(eyes)
            speak(session)
            try await waitUntil { eyes.isTaking }
            try await happen(session, eyes)
            eyes.release()
            try await waitUntil { self.log.conversations.last?.entries.contains { $0.heldBack == reason } == true }
            await Task.yield()
            XCTAssertEqual(pictures(), 0, "\(reason)")
            session.stop()
        }
    }

    /// Rules that hold already when the user begins to speak: the page is not even looked at.
    func testNoneIsTakenWhileTheConversationForbidsIt() async throws {
        let eyes = FakePageEyes()
        let asking = try await started(eyes)
        ask(asking)
        asking.captureGate(open: true)
        XCTAssertEqual(kinds(), [.pictureHeldBack])
        XCTAssertEqual(log.conversations.last?.entries.last?.heldBack, .confirming)
        asking.stop()

        for typing in [false, true] {
            let muted = try await started(eyes)
            if typing { muted.setPausedForTyping(true) } else { muted.setMuted(true) }
            muted.captureGate(open: true)
            XCTAssertEqual(log.conversations.last?.entries.last?.heldBack, typing ? .typing : .muted)
            muted.stop()
        }

        // Switched on in the middle: this connection's model was not prepared for pictures.
        eyes.isOn = false
        let running = try await started(eyes)
        eyes.isOn = true
        speak(running)
        XCTAssertEqual(log.conversations.last?.entries.last?.heldBack, .notPrepared)
        XCTAssertEqual(eyes.checks, 0)
        XCTAssertEqual(pictures(), 0)
    }

    func testSpeechFromBeforeTheConnectionGetsItsPictureOnceItIsUp() async throws {
        let eyes = FakePageEyes()
        let session = makeSession(eyes)
        await session.start()
        speak(session)
        XCTAssertEqual(eyes.checks, 0)
        session.receive(Data(#"{"setupComplete":{}}"#.utf8))
        try await waitUntil { self.pictures() == 1 }
        XCTAssertEqual(turn(), [.audio(4), .picture(3)])
    }

    // MARK: Real pages

    /// A picture leaves for a plain page; not for one of these, whose secret may be in a frame, a component or hidden.
    func testRealPagesWithSecretsSendNothing() async throws {
        let plain = "<h1>Sweets</h1><p>Toffee, 3 euros</p><input type='hidden' name='csrf_token' value='1'><input type='search' aria-label='Find sweets'>"
        let shadow = "<div id='host'></div><script>host.attachShadow({mode:'open'}).innerHTML = \"<input autocomplete='one-time-code'>\"</script>"
        let closed = "<x-pay style='display:block;width:300px;height:60px'></x-pay><script>document.querySelector('x-pay').attachShadow({mode:'closed'}).innerHTML = \"<input type='password'>\"</script>"
        let cases: [(String, String, VoicePictureHeldBack?)] = [
            (plain, "https://shop.example/sweets", nil),
            (plain + "<input type='password'>", "https://shop.example/sweets", .secretField),
            (plain + "<div style='display:none'><input type='password'></div>", "https://shop.example/sweets", .secretField),
            (plain + "<input name='cardnumber'>", "https://shop.example/sweets", .secretField),
            (plain + "<input maxlength='6' inputmode='numeric'>", "https://shop.example/sweets", .secretField),
            (plain + shadow, "https://shop.example/sweets", .secretField),
            (plain + closed, "https://shop.example/sweets", .hiddenPart),
            (plain + "<iframe srcdoc=\"<input type='password'>\"></iframe>", "https://shop.example/sweets", .secretField),
            (plain + "<iframe sandbox srcdoc=\"<input type='password'>\"></iframe>", "https://shop.example/sweets", .hiddenPart),
            (plain + "<div style='height:4000px'></div><iframe sandbox title='Secure card payment' srcdoc='x'></iframe>", "https://shop.example/sweets", .hiddenPart),
            (plain + "<div style='height:4000px'></div><iframe sandbox srcdoc='x'></iframe>", "https://shop.example/sweets", nil),
            (plain + "<p>Your key: <b>Zq4v-saved</b><i>-key-8Kp2</i></p>", "https://shop.example/sweets", .savedKey),
            (plain + "<textarea>Zq4v-saved-key-8Kp2</textarea>", "https://shop.example/sweets", .savedKey),
            (plain, "https://shop.example/checkout", .payment),
            (plain, "https://shop.example/login?next=/", .signIn),
        ]
        for (html, address, reason) in cases {
            transports = []
            let bridge = try await open(html, at: address)
            let eyes = BridgeEyes(bridge)
            let session = try await started(eyes)
            speak(session)
            try await waitUntil { self.log.conversations.last?.entries.contains { $0.kind == .picture || $0.kind == .pictureHeldBack } == true }
            XCTAssertEqual(log.conversations.last?.entries.last?.heldBack, reason, html)
            XCTAssertEqual(pictures(), reason == nil ? 1 : 0, html)
            if reason == nil, let picture = log.conversations.last?.entries.last?.picture {
                XCTAssertEqual(max(picture.width, picture.height), VoicePicture.longerSide)
                XCTAssertNotNil(UIImage(data: picture.jpeg))
                XCTAssertGreaterThan(Set(eyes.grey).count, 1, "a page with text is not one grey")
            }
            session.stop()
        }
    }

    /// The field, or another address, comes while the picture is taken.
    func testARealPageThatChangesWhileItIsPicturedSendsNothing() async throws {
        let changes: [(String, VoicePictureHeldBack)] = [
            ("document.body.insertAdjacentHTML('beforeend', \"<input type='password'>\")", .secretField),
            ("history.pushState({}, '', '/checkout')", .payment),
            ("history.pushState({}, '', '/fudge')", .pageChanged),
        ]
        for (script, reason) in changes {
            let bridge = try await open("<h1>Sweets</h1>", at: "https://shop.example/sweets")
            let eyes = BridgeEyes(bridge)
            eyes.afterTaking = { _ = try? await bridge.runJS(code: script, environment: .isolated) }
            let session = try await started(eyes)
            speak(session)
            try await waitUntil { self.log.conversations.last?.entries.last?.heldBack != nil }
            XCTAssertEqual(log.conversations.last?.entries.last?.heldBack, reason)
            XCTAssertEqual(eyes.taken, 1)
            XCTAssertEqual(pictures(), 0)
            session.stop()
        }
    }

    func testAddressesOfPaymentAndSignInPages() throws {
        let cases: [(String, VoicePictureHeldBack?)] = [
            ("https://news.example/articles/how-to-pay", nil), ("https://news.example/author/ann", nil),
            ("https://en.wikipedia.org/wiki/Password", nil), ("https://meta.discourse.org/t/topic/42", nil),
            ("https://shop.example/pay/1", .payment), ("https://pay.weixin.qq.com/x", .payment), ("https://checkout.shop.example/", .payment),
            ("https://www.paypal.com/myaccount", .payment), ("https://shop.example/a?next=%2Fcheckout%2F2", .payment),
            ("https://billing.shop.example/", .payment), ("https://www.tenpay.com/", .payment), ("https://shop.example/billing", .payment),
            ("https://a.example/verify", .signIn), ("https://a.example/sso?x=1", .signIn), ("https://a.example/forgot-password", .signIn),
            ("https://accounts.google.com/v3", .signIn), ("https://login.microsoftonline.com/common", .signIn), ("https://a.example/users/sign_in", .signIn),
            ("https://a.example/#/login", .signIn), ("https://a.example/oauth/authorize?x=1", .signIn), ("https://a.example/password/reset", .signIn),
            ("about:blank", .notAWebPage), ("file:///private/a.html", .notAWebPage), ("data:text/html,x", .notAWebPage),
        ]
        for (address, reason) in cases { XCTAssertEqual(VoicePageAddress.heldBack(try XCTUnwrap(URL(string: address))), reason, address) }
    }

    // MARK: The app around the page

    func testTheSwitchNeedsAYesAndTheVoiceConsent() throws {
        let app = makeApp()
        var configuration = app.settings.configuration(for: .gemini)
        configuration.apiKey = "key"
        app.settings.setConfiguration(configuration, for: .gemini)
        XCTAssertFalse(app.settings.voiceShowsPage, "off by default")
        app.grantVoiceConsent(.aiStudio)
        app.settings.voiceShowsPage = true
        XCTAssertFalse(app.showsVoiceThePage, "nobody said yes")
        app.settings.voicePictureConsent = Date()
        XCTAssertTrue(app.showsVoiceThePage)
        let saved = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(app.settings))
        XCTAssertTrue(saved.voiceShowsPage && saved.voicePictureConsent != nil)

        app.revokeVoiceConsent(.aiStudio)
        XCTAssertFalse(app.showsVoiceThePage)
        app.grantVoiceConsent(.aiStudio)
        XCTAssertFalse(app.showsVoiceThePage, "allowed again later, it asks again")
        XCTAssertNil(app.settings.voicePictureConsent)
        XCTAssertTrue(SyncSettings.deviceLocalKeys.isSuperset(of: ["voiceShowsPage", "voicePictureConsent"]))
    }

    func testHomeAndTheAppsOwnScreensAreNeverShown() async throws {
        let app = makeApp()
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = .max
        let eyes = AppPageEyes(app: app)
        func reason() async -> VoicePictureHeldBack? {
            if case .failure(let reason) = await eyes.check() { reason } else { nil }
        }
        var now = await reason()
        XCTAssertEqual(now, .home)
        app.browser.loadSamplePage("<h1>Sweets</h1>", at: try XCTUnwrap(URL(string: "https://shop.example/sweets")))
        XCTAssertNil(app.rootPresentation)
        try await waitUntilAsync { await reason() == nil }

        app.requestedSettingsPage = .voice
        now = await reason()
        XCTAssertEqual(now, .appScreen)
        app.requestedSettingsPage = nil
        app.voice.consentProvider = .aiStudio
        now = await reason()
        XCTAssertEqual(now, .appScreen)
        app.voice.consentProvider = nil
        app.router.isTabOverviewPresented = true
        now = await reason()
        XCTAssertEqual(now, .appScreen)
        app.router.isTabOverviewPresented = false
        now = await reason()
        XCTAssertNil(now)
        app.browser.showForumsHome()
        now = await reason()
        XCTAssertEqual(now, .home)
    }

    // MARK: Helpers

    private func makeApp() -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("picture-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return AppModel(store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()))
    }

    private func makeSession(_ eyes: VoicePageEyes?) -> VoiceSession {
        let session = VoiceSession(
            configuration: .init(endpoint: .aiStudio, apiKey: "key"),
            transport: { [unowned self] in
                let transport = FakeLiveTransport()
                self.transports.append(transport)
                return transport
            },
            audio: FakeVoiceAudio(), navigator: navigator, clock: clock, usage: nil, runsLoop: false
        )
        session.developerLog = log
        session.pictures.eyes = eyes
        return session
    }

    private func started(_ eyes: VoicePageEyes?) async throws -> VoiceSession {
        let session = makeSession(eyes)
        await session.start()
        session.receive(Data(#"{"setupComplete":{}}"#.utf8))
        return session
    }

    private func speak(_ session: VoiceSession) {
        session.captureGate(open: true)
        session.microphoneFrame(Data(count: 4))
    }

    /// The gate closes and the second of comfort noise passes.
    private func endTurn(_ session: VoiceSession) {
        session.captureGate(open: false)
        for _ in 0..<12 {
            clock.advance(0.1)
            session.tick()
        }
    }

    private func nextTurn(_ session: VoiceSession, after seconds: TimeInterval, expecting reason: VoicePictureHeldBack) async throws {
        endTurn(session)
        clock.advance(seconds)
        let before = pictures(), entries = kinds().count
        speak(session)
        try await waitUntil { self.kinds().count == entries + 1 }
        XCTAssertEqual(log.conversations.last?.entries.last { $0.kind == .pictureHeldBack }?.heldBack, reason)
        XCTAssertEqual(pictures(), before)
        endTurn(session)
    }

    private func reconnect(_ session: VoiceSession, transports count: Int, close: LiveClose? = nil) async throws {
        if let close { transports.last?.drop(close) } else { transports.last?.drop() }
        try await waitUntil { self.transports.count == count && !self.transports[count - 1].sent.isEmpty }
        session.receive(Data(#"{"setupComplete":{}}"#.utf8))
    }

    /// The app asks the person to agree to something.
    private func ask(_ session: VoiceSession) {
        let run = SpokenConfirmationRun(
            ticket: ConfirmationTicket(id: UUID(), action: .send, facts: ConfirmationFacts(site: "a.example", target: "Ann", text: "Hello")),
            room: FakeConfirmationRoom(), clock: clock, runsLoop: false
        )
        session.attach(run)
        run.handle(.cardShown(voice: true))
    }

    private func pictures() -> Int { transports.flatMap(\.messages).filter { if case .picture = $0 { true } else { false } }.count }

    /// The audio and pictures sent, in order.
    private func turn() -> [VoiceSent] {
        transports.flatMap(\.messages).filter {
            switch $0 {
            case .audio, .picture: true
            default: false
            }
        }
    }

    private func kinds() -> [VoiceDeveloperLog.Entry.Kind] {
        (log.conversations.last?.entries ?? []).map(\.kind).filter { $0 == .picture || $0 == .pictureHeldBack }
    }

    private func open(_ html: String, at address: String) async throws -> AgentBridge {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        ForumBrowserModel.disableWebKitScreenTimeForTesting(in: configuration)
        let frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        let webView = WKWebView(frame: frame, configuration: configuration)
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: frame)
        window.frame = frame
        window.rootViewController = UIViewController()
        window.rootViewController?.view.addSubview(webView)
        window.isHidden = false
        windows.append(window)
        webView.loadHTMLString("<meta name='viewport' content='width=device-width'>" + html, baseURL: URL(string: address))
        try await waitUntilAsync {
            (try? await webView.evaluateJavaScript("document.readyState === 'complete' && location.href !== 'about:blank'")) as? Bool == true
        }
        return AgentBridge(webView: webView)
    }

    private func waitUntil(_ condition: @MainActor () -> Bool) async throws { try await waitUntilAsync { condition() } }

    private func waitUntilAsync(_ condition: @MainActor () async -> Bool) async throws {
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Timed out")
    }
}

/// A page that says what the test wants.
@MainActor
private final class FakePageEyes: VoicePageEyes {
    var isOn = true
    var mark = VoicePageMark(document: "https://shop.example/sweets 1", place: "1 0 0")
    var grey = [UInt8](repeating: 200, count: 64)
    var canTake = true
    /// What the checks answer, in order; then the mark.
    var answers: [Result<VoicePageMark, VoicePictureHeldBack>] = []
    /// `take()` waits for `release()`.
    var holds = false
    private(set) var isTaking = false
    private(set) var checks = 0
    private(set) var taken = 0

    func check() async -> Result<VoicePageMark, VoicePictureHeldBack> {
        checks += 1
        return answers.isEmpty ? .success(mark) : answers.removeFirst()
    }

    func take() async -> VoicePicture? {
        taken += 1
        isTaking = true
        while holds { await Task.yield() }
        return canTake ? VoicePicture(jpeg: Data([1, 2, 3]), width: 471, height: 1_024, look: .init(grey: grey)) : nil
    }

    func release() { holds = false }
}

/// The real check and the real picture of one web view.
@MainActor
private final class BridgeEyes: VoicePageEyes {
    let isOn = true
    let bridge: AgentBridge
    var afterTaking: @MainActor () async -> Void = {}
    private(set) var taken = 0
    private(set) var grey: [UInt8] = []

    init(_ bridge: AgentBridge) { self.bridge = bridge }

    func check() async -> Result<VoicePageMark, VoicePictureHeldBack> { await bridge.voicePageMark(savedKeys: ["Zq4v-saved-key-8Kp2"]) }

    func take() async -> VoicePicture? {
        let picture = try? await bridge.voicePicture()
        grey = picture?.look.grey ?? []
        taken += 1
        await afterTaking()
        return picture
    }
}
