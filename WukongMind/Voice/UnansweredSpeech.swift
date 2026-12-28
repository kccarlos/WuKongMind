import Foundation

/// What the user said and the voice model has not taken up yet: neither with a tool call nor with speech of its own
/// that can be heard. After `VoiceSession.Timing.unansweredAfter` the app hands it to the Agent itself.
struct UnansweredSpeech {
    /// Less speech than this says nothing.
    static let audible: TimeInterval = 0.05

    private(set) var words = ""
    private(set) var lastWordAt: Date?
    /// A tool call took it up.
    private var isTaken = false
    /// What the model said since, without the app's briefings.
    private var spokenSeconds: TimeInterval = 0
    private var spokenText = ""

    /// Its words "<no speech detected>" are no answer, whatever they sound like.
    var isAnswered: Bool {
        isTaken || spokenSeconds >= Self.audible && (spokenText.isEmpty || SpokenWords.hasAny(spokenText))
    }

    /// Transcription comes late: until the next sentence, more words belong to what the model has taken up.
    mutating func heard(_ text: String, at now: Date, startsSentence: Bool) {
        guard !isAnswered else { return }
        words += (startsSentence && !words.isEmpty ? " " : "") + text
        if !text.allSatisfy(\.isWhitespace) { lastWordAt = now }
    }

    mutating func modelSpoke(seconds: TimeInterval) { spokenSeconds += seconds }
    mutating func modelSaid(_ text: String) { spokenText += text }

    mutating func modelCalledTool() {
        self = UnansweredSpeech()
        isTaken = true
    }

    /// The user speaks anew, or the model's turn is over. Words still without an answer stay.
    mutating func nextSentence() {
        if isAnswered { self = UnansweredSpeech() }
        spokenSeconds = 0
        spokenText = ""
    }
}

/// The few words the app judges itself. Only whole utterances: anything more is a request.
enum SpokenWords {
    private static let fillers: Set<String> = [
        "um", "umm", "uh", "uhh", "uhm", "hm", "hmm", "mm", "er", "erm", "ah", "eh", "oh", "ok", "okay", "thanks",
        "嗯", "嗯嗯", "啊", "呃", "额", "額", "哦", "喔", "好的", "谢谢", "謝謝", "那个", "那個", "这个", "這個", "就是"
    ]
    private static let goodbyes: Set<String> = [
        "bye", "bye bye", "goodbye", "good bye", "ok bye", "okay bye", "再见", "再見", "拜拜", "好的再见", "好的再見", "好的拜拜"
    ]

    /// Without the transcriber's placeholders ("<noise>").
    static func cleaned(_ text: String) -> String {
        text.replacingOccurrences(of: "<[^>]*(>|$)", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func hasAny(_ text: String) -> Bool { !split(text).isEmpty }
    static func isFiller(_ text: String) -> Bool { split(text).allSatisfy(fillers.contains) }
    static func isGoodbye(_ text: String) -> Bool {
        let words = split(text)
        return goodbyes.contains(words.joined(separator: " ")) || goodbyes.contains(words.joined())
    }

    static func areSame(_ one: String, _ other: String) -> Bool { split(one) == split(other) }

    private static func split(_ text: String) -> [String] {
        cleaned(text).lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
    }
}
