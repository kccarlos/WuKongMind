import Foundation

// MARK: - Voice turns that went wrong (developer mode)
//
// The log (`VoiceDeveloperLog`) holds the turns, the store (`VoiceMissStore`) the ones the user marked. A marked turn
// follows the log until its work ends, so it can be marked while the Agent still runs.

extension AppModel {
    /// What the log needs to know about each turn.
    func followTurns(clock: VoiceClock, voiceModel: String) {
        voiceLog.now = { clock.now }
        voiceLog.scene = { [weak self] in
            guard let self else { return .init() }
            let url = hasOpenPage ? (browser.webView.url ?? browser.currentURL)?.absoluteString : nil
            return .init(
                url: url ?? "", title: url == nil ? "" : pageTitle ?? "",
                voiceModel: voiceModel, agentModel: selection(for: .browserAgent).model
            )
        }
        voiceLog.newestRun = { [weak self] in self?.agentHandOff.agent.runs.last { $0.origin == .voice } }
        voiceLog.onTurnChanged = { [weak self] id in
            guard let self, voiceMisses.miss(id) != nil else { return }
            keepVoiceTurn(id)
        }
    }

    /// "This went wrong", and again whenever more of a kept turn is known. The cause and the note stay.
    @discardableResult
    func keepVoiceTurn(_ id: UUID) -> Bool {
        guard var miss = voiceLog.miss(id, run: { id in
            self.tabs.tabs.lazy.compactMap { $0.agentSession.runs.first { $0.id == id } }.first
        }) else { return false }
        let kept = voiceMisses.miss(id)
        (miss.cause, miss.note) = (kept?.cause, kept?.note)
        // Words that came late can forbid a sound that was kept.
        miss.audio = voiceLog.allowsSound(of: id) ? kept?.audio : nil
        return voiceMisses.put(miss, sound: miss.audio == nil ? voiceLog.sound(of: id) : nil)
    }

    /// The user's own words about it; a saved key in them goes too.
    func label(_ miss: VoiceMiss, cause: VoiceMiss.Cause?, note: String) {
        // The rest may have changed since the page opened.
        guard var miss = voiceMisses.miss(miss.id) else { return }
        miss.cause = cause
        miss.note = note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : note
        voiceMisses.put(miss.cleaned(secrets: browserAgentRuntimeConfig.redactedSecrets))
    }
}
