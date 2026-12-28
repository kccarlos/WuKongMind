import Foundation

/// The words of a site in the Agent's page context (model-facing English, not
/// localized). `SiteAdapter.voice`.
struct VoiceSiteProfile: Sendable, Equatable {
    /// The language rule's sentence on searching in the forum's language.
    var languageHint: String
}

/// What a site tells the voice session: its platform name, for the forum
/// screen note.
struct VoiceSite: Sendable, Equatable {
    /// The platform's proper noun ("Discourse", "Hacker News"); empty for the fallback.
    var platformName = ""
}

extension SiteRegistry {
    /// The voice setup of a page on a site of `kind`; the fallback when the
    /// kind is unknown or has no adapter.
    func voiceSite(for kind: SiteKind?) -> VoiceSite {
        kind.flatMap(adapter(for:)).map { VoiceSite(platformName: $0.recognizer.platformName) } ?? voiceFallback
    }

    var voiceFallback: VoiceSite { VoiceSite() }
}
