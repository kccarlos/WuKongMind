import AVFoundation
import Foundation

/// Reads a ticket out with the phone's own voice, through the voice session's playback: the echo canceller then knows
/// the sound, and the end of the reading is the end of what was heard, not of what was queued.
@MainActor
final class ConfirmationReader {
    /// 24 kHz PCM16 of the text in that language; throws when no voice speaks it.
    typealias Synthesis = @MainActor (_ text: String, _ language: String) async throws -> Data

    private let audio: VoiceAudioIO
    private let clock: VoiceClock
    private let appLanguage: String
    private let synthesis: Synthesis
    private var serial = 0

    init(audio: VoiceAudioIO, clock: VoiceClock = SystemVoiceClock(), appLanguage: String = AppLanguage.current, synthesis: @escaping Synthesis = ConfirmationReader.systemSpeech) {
        self.audio = audio
        self.clock = clock
        self.appLanguage = appLanguage
        self.synthesis = synthesis
    }

    /// True only when all of it was played.
    func read(_ text: String) async -> Bool {
        serial += 1
        let mine = serial
        guard let language = Self.language(for: text, appLanguage: appLanguage),
              let pcm = try? await synthesis(text, language), !pcm.isEmpty, mine == serial
        else { return false }
        let length = Double(pcm.count / 2) / VoiceAudioFormat.playbackRate
        let began = clock.now
        audio.play(pcm)
        while audio.isPlaying {
            try? await clock.sleep(for: 0.05)
            guard mine == serial else { return false }
            if clock.now.timeIntervalSince(began) > length * 1.5 + 5 {
                stop()
                return false
            }
        }
        // A phone call or an interruption empties the playback early: not all of it was heard. (Playback may run 5 % fast.)
        return mine == serial && clock.now.timeIntervalSince(began) >= length * 0.9
    }

    func stop() {
        serial += 1
        audio.flushPlayback()
    }

    /// One voice that says every letter of the text, or nil. A voice skips letters it doesn't know without a word,
    /// and the person would agree to something they never heard. Chinese, Japanese and Korean voices also read Latin.
    static func language(for text: String, appLanguage: String) -> String? {
        var hasHan = false, hasKana = false, hasHangul = false
        for scalar in text.unicodeScalars where scalar.properties.isAlphabetic {
            switch scalar.value {
            case ..<0x250, 0x1E00...0x1EFF: continue
            case 0x3040...0x30FF, 0x31F0...0x31FF: hasKana = true
            case 0x3005...0x3007, 0x3400...0x9FFF, 0xF900...0xFAFF, 0x20000...0x3FFFF: hasHan = true
            case 0x1100...0x11FF, 0x3130...0x318F, 0xAC00...0xD7AF: hasHangul = true
            // Emoji such as Ⓜ count as letters too.
            case _ where scalar.properties.isEmoji: continue
            default: return nil
            }
        }
        switch (hasHan, hasKana, hasHangul) {
        case (_, true, false): return "ja"
        case (false, false, true): return "ko"
        case (true, false, false): return appLanguage.hasPrefix("zh") ? appLanguage : "zh-Hans"
        case (false, false, false): return appLanguage
        default: return nil
        }
    }

    static func systemSpeech(_ text: String, language: String) async throws -> Data {
        let engine = SystemSpeechEngine(appLanguage: language)
        guard engine.pick != nil else { throw PodcastSpeechError.synthesis("no voice for \(language)") }
        let url = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString).\(engine.fileExtension)")
        defer { try? FileManager.default.removeItem(at: url) }
        _ = try await engine.synthesize([PodcastTurn(speaker: .a, text: text)], to: url)
        let file = try AVAudioFile(forReading: url)
        guard file.length > 0,
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: VoiceAudioFormat.playbackRate, channels: 1, interleaved: true),
              let input = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              let converter = AVAudioConverter(from: file.processingFormat, to: format),
              let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(file.length) * format.sampleRate / file.processingFormat.sampleRate) + 1024)
        else { throw PodcastSpeechError.synthesis("empty") }
        try file.read(into: input)
        var given = false
        var error: NSError?
        converter.convert(to: output, error: &error) { _, status in
            status.pointee = given ? .endOfStream : .haveData
            defer { given = true }
            return given ? nil : input
        }
        guard error == nil, output.frameLength > 0, let samples = output.int16ChannelData else { throw PodcastSpeechError.synthesis("conversion") }
        return Data(bytes: samples[0], count: Int(output.frameLength) * 2)
    }
}
