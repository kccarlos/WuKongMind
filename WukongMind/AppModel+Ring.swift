import Foundation

// The gold ring with the app behind it. The rules are in RingGesture.swift.

extension AppModel {
    /// What stands inside the ring now. No provider is asked and nothing starts: voice stays off until someone turns
    /// it on, also with a key in Settings.
    var ringFace: RingFace {
        RingFace.resolve(RingFace.Input(
            voiceEnabled: settings.voiceEnabled,
            hasVoiceProvider: voiceProvider != nil,
            microphoneDenied: voice.isMicrophoneDenied,
            minutesLeft: VoiceSettings.limit(settings.voice.dailyLimitMinutes)
                .map { Int((($0 - voice.secondsUsedToday()) / 60).rounded(.up)) }
        ))
    }

    /// The gold ring, tapped while no voice session runs.
    func tapRing(openChat: () -> Void) {
        router.ringTipDone()
        let granted = voiceProvider.map { VoiceConsent.isGranted($0, in: settings) } ?? false
        switch ringFace.action(consentGranted: granted) {
        // `start` turns voice on by itself, so it is called only where voice is on already. It shows the consent page.
        case .startVoice, .askConsent: voice.start()
        case .openChat: openChat()
        case .explain(let reason): voice.explain(reason)
        }
    }
}
