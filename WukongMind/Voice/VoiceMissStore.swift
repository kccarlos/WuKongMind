import Foundation
import Observation
import UIKit

// Voice turns the user marked with "This went wrong" (developer mode), kept as a question set for measuring voice.
// The file's format is shared with the voice bench: add fields, don't change them.

/// One marked turn, as it was heard and what came of it. Times count from the user's last transcribed word.
struct VoiceMiss: Codable, Equatable, Identifiable {
    enum Cause: String, Codable, CaseIterable {
        case misheard, slow, other
        case noReaction = "no_reaction", wrongAction = "wrong_action", didNotStop = "did_not_stop", wrongAnswer = "wrong_answer"
    }

    enum Doer: String, Codable { case voice, app }

    struct Page: Codable, Equatable { var url: String; var title: String }

    struct Call: Codable, Equatable {
        var name: String
        var arguments: [String: JSONValue]
        var status: String
        var ms: Int?
        /// The voice model called it, or the app did it because the model did nothing.
        var by: Doer
    }

    struct Step: Codable, Equatable { var name: String; var status: String }

    struct Timing: Codable, Equatable { var firstSoundMs: Int?; var firstCallMs: Int?; var doneMs: Int? }

    var id: UUID
    var at: Date
    var build: String
    var device: String
    var voiceModel: String
    var agentModel: String
    var page: Page
    var heard: String
    /// What the user corrected it to.
    var meant: String?
    var said: String
    var calls: [Call]
    var agentSteps: [Step]
    var timing: Timing
    var cause: Cause?
    var note: String?
    /// The sound's file name.
    var audio: String?

    private enum CodingKeys: String, CodingKey {
        case id, at, build, device, voiceModel, agentModel, page, heard, meant, said, calls, agentSteps, timing, cause, note, audio
    }

    static var currentBuild: String { "\(TaskExport.currentApp.version) (\(TaskExport.currentApp.build))" }
    @MainActor static var currentDevice: String { UIDevice.current.model }

    // MARK: Secrets

    /// Without the saved keys, and without sentences and addresses that hold what looks like a password, key or code.
    func cleaned(secrets: [String]) -> VoiceMiss {
        func clean(_ text: String) -> String { Self.cleaned(text, secrets: secrets) }
        var miss = self
        miss.page.url = UntrustedWebContent.redactURLQuerySecrets(page.url, secrets: secrets)
        miss.page.title = clean(page.title)
        miss.heard = clean(heard)
        miss.meant = meant.map(clean)
        miss.said = clean(said)
        miss.note = note.map(clean)
        miss.calls = calls.map { call in
            var call = call
            call.arguments = Self.cleaned(call.arguments, secrets: secrets)
            return call
        }
        return miss
    }

    static func cleaned(_ text: String, secrets: [String]) -> String {
        let text = UntrustedWebContent.redactSecrets(in: UntrustedWebContent.redactEmbeddedURLs(in: text, secrets: secrets), secrets: secrets)
        return VoiceChatSecrets.removed(from: text, known: secrets)
    }

    static func cleaned(_ value: JSONValue, secrets: [String]) -> JSONValue {
        switch value {
        case .string(let text): .string(cleaned(text, secrets: secrets))
        case .array(let items): .array(items.map { cleaned($0, secrets: secrets) })
        case .object(let fields): .object(cleaned(fields, secrets: secrets))
        case .null, .bool, .int, .double: value
        }
    }

    static func cleaned(_ fields: [String: JSONValue], secrets: [String]) -> [String: JSONValue] {
        Dictionary(uniqueKeysWithValues: fields.map { name, value in
            (name, UntrustedWebContent.isSensitiveQueryKey(name) ? .string(VoiceChatSecrets.leftOut) : cleaned(value, secrets: secrets))
        })
    }
}

extension VoiceMiss {
    /// `cause` is always there, null until the user chose one; a cause this build does not know reads as none.
    func encode(to encoder: Encoder) throws {
        var box = encoder.container(keyedBy: CodingKeys.self)
        try box.encode(id, forKey: .id)
        try box.encode(at, forKey: .at)
        try box.encode(build, forKey: .build)
        try box.encode(device, forKey: .device)
        try box.encode(voiceModel, forKey: .voiceModel)
        try box.encode(agentModel, forKey: .agentModel)
        try box.encode(page, forKey: .page)
        try box.encode(heard, forKey: .heard)
        try box.encodeIfPresent(meant, forKey: .meant)
        try box.encode(said, forKey: .said)
        try box.encode(calls, forKey: .calls)
        try box.encode(agentSteps, forKey: .agentSteps)
        try box.encode(timing, forKey: .timing)
        try box.encode(cause, forKey: .cause)
        try box.encodeIfPresent(note, forKey: .note)
        try box.encodeIfPresent(audio, forKey: .audio)
    }

    init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        id = try box.decode(UUID.self, forKey: .id)
        at = try box.decode(Date.self, forKey: .at)
        build = try box.decode(String.self, forKey: .build)
        device = try box.decode(String.self, forKey: .device)
        voiceModel = try box.decode(String.self, forKey: .voiceModel)
        agentModel = try box.decode(String.self, forKey: .agentModel)
        page = try box.decode(Page.self, forKey: .page)
        heard = try box.decode(String.self, forKey: .heard)
        meant = try box.decodeIfPresent(String.self, forKey: .meant)
        said = try box.decode(String.self, forKey: .said)
        calls = try box.decode([Call].self, forKey: .calls)
        agentSteps = try box.decode([Step].self, forKey: .agentSteps)
        timing = try box.decode(Timing.self, forKey: .timing)
        cause = try box.decodeIfPresent(String.self, forKey: .cause).flatMap(Cause.init)
        note = try box.decodeIfPresent(String.self, forKey: .note)
        audio = try box.decodeIfPresent(String.self, forKey: .audio)
    }
}

/// `Application Support/WukongMind/VoiceMisses/misses.json`: on this device only, not in sync or the backup. Read on first
/// use. A file that does not decode is moved aside, and one that cannot be read is never overwritten.
@MainActor
@Observable
final class VoiceMissStore {
    static let limit = 200
    static let version = 1

    private struct File: Codable { var version: Int; var turns: [VoiceMiss] }

    @ObservationIgnored let directory: URL
    /// Oldest first; nil until read. Views follow `changes`, so that the first read is none.
    @ObservationIgnored private var loaded: [VoiceMiss]?
    private var changes = 0

    init(directory: URL = VoiceMissStore.defaultDirectory) { self.directory = directory }

    nonisolated static var defaultDirectory: URL {
        // A UI test's fake voice never touches what the user kept.
        if VoiceDebug.isFake { return FileManager.default.temporaryDirectory.appendingPathComponent("VoiceMisses-\(ProcessInfo.processInfo.processIdentifier)", isDirectory: true) }
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("WukongMind/VoiceMisses", isDirectory: true)
    }

    var file: URL { directory.appendingPathComponent("misses.json") }

    /// Newest first.
    var turns: [VoiceMiss] { (read() ?? []).reversed() }

    func miss(_ id: UUID) -> VoiceMiss? { read()?.first { $0.id == id } }

    /// Adds or replaces a turn; past the limit the oldest go. False when it could not be saved.
    @discardableResult
    func put(_ miss: VoiceMiss) -> Bool {
        guard var all = read() else { return false }
        if let index = all.firstIndex(where: { $0.id == miss.id }) {
            guard all[index] != miss else { return true }
            all[index] = miss
        } else {
            all.append(miss)
        }
        all.sort { $0.at < $1.at }
        return write(all.suffix(Self.limit))
    }

    @discardableResult
    func remove(_ ids: Set<UUID>) -> Bool {
        guard let all = read() else { return false }
        return write(all.filter { !ids.contains($0.id) })
    }

    /// Everything as one file, as `misses.json` has it.
    func export() -> Data { (try? Self.encoder.encode(File(version: Self.version, turns: read() ?? []))) ?? Data() }

    // MARK: File

    /// Nil when the file is there but cannot be read; the next call tries again.
    private func read() -> [VoiceMiss]? {
        _ = changes
        if let loaded { return loaded }
        let data: Data
        do {
            data = try Data(contentsOf: file)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            loaded = []
            return []
        } catch {
            return nil
        }
        if let found = try? Self.decoder.decode(File.self, from: data) {
            loaded = found.turns
            return found.turns
        }
        // Its own name each time: an earlier one stays.
        let aside = directory.appendingPathComponent("misses-unreadable-\(UUID().uuidString).json")
        guard (try? FileManager.default.moveItem(at: file, to: aside)) != nil else { return nil }
        loaded = []
        return []
    }

    private func write(_ all: some Collection<VoiceMiss>) -> Bool {
        let all = Array(all)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var folder = directory
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try folder.setResourceValues(values)
            try Self.encoder.encode(File(version: Self.version, turns: all))
                .write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            return false
        }
        loaded = all
        changes += 1
        return true
    }

    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes]
        return encoder
    }()

    private static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }()
}
