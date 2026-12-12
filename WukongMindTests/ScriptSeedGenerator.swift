import Foundation
@testable import WukongMind

/// Builds a deterministic `Scripts` directory for tests, the way `HistorySeedGenerator` builds a history file
/// (docs/wukongmind/design-scripts-page.md, "speed gates"): the files are written with the app's own
/// `toUserScriptFileContent`, in the layout `ScriptStore.reloadFromDisk` reads (`<id>.user.js`,
/// `versions/<id>/v<n>.user.js`, `<id>.require/`), so `ScriptStore(directoryURL:)` opens it as is.
/// The same seed and spec always give the same files.
enum ScriptSeedGenerator {
    struct Spec: Equatable {
        var sites: Int
        var scripts: Int
        /// Scripts that match every site (`*://*/*`).
        var allSites: Int
        /// Site scripts that provide learned reading tools (`@wukong-provides`).
        var withTools: Int
        /// Site scripts turned off after repeated errors.
        var failing: Int
        /// Archived versions per script; the current version is one more.
        var oldVersions: Int
        /// Site scripts with one pinned `@require` library on disk.
        var withRequire: Int

        /// The design's gate fixture: 100 sites, 300 scripts, 5 old versions each.
        static let full = Spec(sites: 100, scripts: 300, allSites: 20, withTools: 30, failing: 10, oldVersions: 5, withRequire: 10)
        /// A few scripts, for the "does it grow with the script count" comparison.
        static let small = Spec(sites: 10, scripts: 10, allSites: 0, withTools: 0, failing: 0, oldVersions: 0, withRequire: 0)
    }

    static func host(_ site: Int) -> String { "site\(site).example.com" }
    static func scriptID(_ index: Int) -> String { String(format: "seed-%04d", index) }

    /// Roles by index: all-site scripts first, then tools, failing and require; the rest are plain site scripts.
    /// Every site gets a script, the others match one to three sites.
    static func build(into directory: URL, spec: Spec, seed: UInt64) throws {
        precondition(spec.allSites + spec.withTools + spec.failing + spec.withRequire <= spec.scripts)
        precondition(spec.sites >= 1)
        let fm = FileManager.default
        try? fm.removeItem(at: directory)
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        var rng = SplitMix64(seed: seed)
        let epoch = Date(timeIntervalSince1970: 1_700_000_000)
        let toolsEnd = spec.allSites + spec.withTools
        let failingEnd = toolsEnd + spec.failing
        let requireEnd = failingEnd + spec.withRequire

        for index in 0..<spec.scripts {
            let id = scriptID(index)
            let first = index % spec.sites
            var sites = [first]
            if index >= spec.allSites {
                for _ in 0..<rng.next(below: 3) {
                    let extra = rng.next(below: spec.sites)
                    if !sites.contains(extra) { sites.append(extra) }
                }
            }
            var script = UserScript(
                id: id,
                name: "Seed script \(index) \(words[rng.next(below: words.count)])",
                matchRules: index < spec.allSites ? ["*://*/*"] : sites.map { "https://\(host($0))/*" },
                js: "// seed \(index)\n" + String(repeating: "document.body.dataset.s\(index) = \"\(index)\";\n", count: 12),
                css: index % 4 == 0 ? "body { --seed-\(index): 1; }" : "",
                injectionTime: .defaultTime,
                environment: .defaultEnvironment,
                isEnabled: true,
                source: .imported,
                version: spec.oldVersions + 1,
                createdAt: epoch.addingTimeInterval(Double(index)),
                updatedAt: epoch.addingTimeInterval(Double(index) + 1000)
            )
            let libraries: [ScriptLoadedLibrary]
            if (failingEnd..<requireEnd).contains(index) {
                let url = "https://cdn.example.com/lib-\(index).js"
                let code = "window.seedLib\(index) = true;\n"
                libraries = [ScriptLoadedLibrary(
                    meta: ScriptRequiredLibrary(url: url, sha256: ScriptStore.sha256Hex(Data(code.utf8)), sizeBytes: code.utf8.count),
                    code: code
                )]
                script.metadata.lines.append(.init(key: "@require", value: url))
            } else {
                libraries = []
            }
            if (spec.allSites..<toolsEnd).contains(index) {
                let site = host(first)
                script.metadata.setProvides(["read_topic", "list_latest"])
                script.metadata.setThreadMatches(["https://\(site)/t/*"])
                script.metadata.setListMatches(["https://\(site)/latest*"])
                script.metadata.setTestURLs(["https://\(site)/t/1"])
            }
            if (toolsEnd..<failingEnd).contains(index) {
                script.isEnabled = false
                script.disabledReason = "Turned off after errors on 3 page loads in a row: seed failure"
            }
            try write(script, to: directory.appendingPathComponent("\(id).user.js"))
            try writeRequire(libraries, to: directory.appendingPathComponent("\(id).require", isDirectory: true))
            let versionsDirectory = directory.appendingPathComponent("versions/\(id)", isDirectory: true)
            if spec.oldVersions > 0 { try fm.createDirectory(at: versionsDirectory, withIntermediateDirectories: true) }
            for version in 0..<spec.oldVersions {
                var old = script
                old.version = version + 1
                old.js = "// seed \(index) v\(version + 1)\n" + script.js
                old.updatedAt = epoch.addingTimeInterval(Double(index + version))
                try write(old, to: versionsDirectory.appendingPathComponent("v\(version + 1).user.js"))
            }
        }
    }

    private static func write(_ script: UserScript, to url: URL) throws {
        try Data(script.toUserScriptFileContent().utf8).write(to: url, options: .atomic)
    }

    private static func writeRequire(_ libraries: [ScriptLoadedLibrary], to directory: URL) throws {
        guard !libraries.isEmpty else { return }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for (index, library) in libraries.enumerated() {
            try Data(library.code.utf8).write(to: directory.appendingPathComponent("\(index).js"), options: .atomic)
        }
        try JSONEncoder().encode(libraries.map(\.meta)).write(to: directory.appendingPathComponent("manifest.json"), options: .atomic)
    }

    private static let words = ["dark", "quote", "wide", "reader", "sticky", "compact", "images", "fold", "badge", "keys"]
}

/// A small seeded generator (SplitMix64), so output never depends on the system's random source.
private struct SplitMix64 {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
    mutating func next(below bound: Int) -> Int { Int(next() % UInt64(bound)) }
}
