import Foundation
import XCTest
@testable import WukongMind

/// The person's suggestion list across devices: one settings unit.
@MainActor
final class SuggestionSyncTests: CloudSyncTestCase {
    private func texts(_ device: Device) -> [String]? {
        device.app.settings.suggestions.map { $0.map { $0.text ?? $0.id } }
    }

    /// Changes `device`'s list as Settings does, stamped `seconds` from now.
    private func edit(_ device: Device, at seconds: TimeInterval, _ change: ([SuggestionEntry]?) throws -> [SuggestionEntry]?) rethrows {
        device.app.settings.suggestions = try change(device.app.settings.suggestions)
        device.app.flushPendingSaves()
        device.sync.clock = { Date().addingTimeInterval(seconds) }
    }

    func testAnEditAnEmptyListAndRestoreDefaultsReachTheOtherDeviceAndStay() async throws {
        var a = try makeDevice()
        var b = try makeDevice()
        await sync(a, b)

        try edit(a, at: 2) { try SuggestionList.adding("Translate this", to: $0).get() }
        await sync(a, b)
        let added = SuggestionList.builtIns.map(\.rawValue) + ["Translate this"]
        XCTAssertEqual(texts(b), added, "an edit reaches the other device")
        b = relaunch(b)
        XCTAssertEqual(texts(b), added, "a relaunch keeps it")

        // Concurrent edits: the last edited whole list wins.
        edit(a, at: 4) { SuggestionList.deleting([0], from: $0) }
        edit(b, at: 6) { _ in [] }
        await sync(a, b, a)
        XCTAssertEqual(texts(a), [], "an empty list reaches the other device")
        XCTAssertEqual(texts(b), [], "and is not undone")
        a = relaunch(a)
        XCTAssertEqual(texts(a), [], "an empty list is not the defaults after a relaunch")

        edit(a, at: 8) { _ in SuggestionList.defaults }
        await sync(a, b, a)
        let restored = SuggestionList.builtIns.map(\.rawValue)
        XCTAssertEqual(texts(a), restored, "Restore Defaults is not undone")
        XCTAssertEqual(texts(b), restored, "Restore Defaults reaches the other device")
        let settled = await writes { await sync(a, b) }
        XCTAssertEqual(settled, 0)
    }

    func testADeviceThatNeverCustomizedUploadsNothingAndErasesNothing() async throws {
        XCTAssertNil(try SyncSchema.settingsUnits(AppSettings())["suggestions"])
        let a = try makeDevice()
        await sync(a)
        XCTAssertFalse(try XCTUnwrap(serverPlaintexts()["settings"]).contains("suggestions"))

        let b = try makeDevice()
        await sync(b)
        edit(b, at: 2) { _ in [SuggestionEntry(id: "own", text: "Mine"), SuggestionEntry(id: "fromANewerVersion")] }
        await sync(b)
        a.app.settings.systemPrompt = "From A"
        a.app.flushPendingSaves()
        a.sync.clock = { Date().addingTimeInterval(4) }
        await sync(a, b)
        for device in [a, b] {
            XCTAssertEqual(texts(device), ["Mine", "fromANewerVersion"], "an unknown id is kept")
            XCTAssertEqual(device.app.settings.systemPrompt, "From A")
        }
        let settled = await writes { await sync(a, b) }
        XCTAssertEqual(settled, 0)

        // A version that does not know the key writes the record without it.
        var settings = AppSettings()
        settings.suggestions = [SuggestionEntry(id: "own", text: "Mine")]
        let date = Date(timeIntervalSince1970: 1_000)
        func record(_ units: [String: JSONValue], at date: Date) -> SyncRecord {
            SyncRecord(kind: .settings, id: "settings", fields: units, stamps: units.mapValues { _ in date }, deletedAt: nil)
        }
        let known = record(try SyncSchema.settingsUnits(settings), at: date)
        let older = record(try SyncSchema.settingsUnits(AppSettings()), at: date.addingTimeInterval(60))
        XCTAssertNotNil(SyncMerge.merge(known, older).fields?["suggestions"])
        XCTAssertNotNil(SyncMerge.merge(older, known).fields?["suggestions"])
    }

    func testAMalformedListLosesOnlyTheList() throws {
        var local = AppSettings()
        local.systemPrompt = "Kept"
        local.suggestions = [SuggestionEntry(id: "own", text: "Mine")]
        let malformed: [(String, JSONValue)] = [
            ("not a list", .string("summarize")),
            ("not entries", .array([.int(1)])),
            ("an entry without an id", .array([.object(["text": .string("a")])])),
        ]
        for (name, value) in malformed {
            var object = try XCTUnwrap(SyncCoding.json(local).objectValue)
            object["suggestions"] = value
            let decoded = try SyncCoding.decode(AppSettings.self, from: .object(object))
            XCTAssertNil(decoded.suggestions, name)
            XCTAssertEqual(decoded.systemPrompt, "Kept", name)

            let units: [String: JSONValue] = ["suggestions": value, "systemPrompt": .string("Synced")]
            let applied = try SyncSchema.applying(settingsUnits: units, to: local)
            XCTAssertNil(applied.suggestions, name)
            XCTAssertEqual(applied.systemPrompt, "Synced", "\(name): synced settings still apply")
        }
    }
}
