import Foundation
import os
import SwiftUI
import UIKit

// MARK: - CloudSyncController API (for the UI)
//
// `app.cloudSync` (constructed in `AppModel.init`) syncs forums, summaries,
// chats, agent runs, watched topics and settings through the user's private
// CloudKit database (container from Info.plist `DCCloudKitContainer`, zone
// `WukongMind`). It is on by default whenever an iCloud account is available.
// API keys sync separately through iCloud Keychain (Persistence.swift).
//
//     @MainActor final class CloudSyncController: ObservableObject {
//         enum Status: Equatable {
//             case off                  // user turned sync off on this device
//             case noAccount            // not signed into iCloud
//             case restricted           // iCloud restricted (parental controls, MDM),
//                                       // or iCloud turned off for the app
//             case unavailable(String)  // unsigned build, temporarily unavailable, …
//             case syncing
//             case upToDate
//             case error(String)
//         }
//         @Published private(set) var status: Status
//         @Published private(set) var lastSyncedAt: Date?
//         @Published private(set) var isEnabled: Bool   // device-local (UserDefaults), default true
//         func setEnabled(_ enabled: Bool)  // off: stop, keep local data; on: start (joins/merges)
//         func syncNow()                    // fetch, then send
//         func deleteCloudData() async throws
//             // deletes the zone: the iCloud copy is gone for every device (local
//             // data stays everywhere; other devices that sync stop syncing too),
//             // then turns sync off on this device
//     }
//
// How it works: `CloudSyncTransport` (CKSyncEngine in `CloudKitTransport`,
// only in builds with `CLOUDKIT_ENABLED`) fetches and sends records. Fetched
// records land in the engine's mirror; after every fetch, and ~2 s after a
// local save, a *pass* merges app state, mirror and baseline
// (`CloudSyncEngine`), applies remote changes (`AppModel.applyRemote`) and
// queues the records whose merged content differs from the server's copy.
// The transport then builds CloudKit records from that outbox. See
// docs/SYNC.md for the record model and merge rules.
//
// Local deletes are noticed at save time (records gone since the last save,
// minus pruned ones and remote deletes being applied; the rules are in
// docs/wukongmind/sync-states.md) and logged with their real time in
// `cloudsync-deletions.json` until a pass has turned them into tombstones. Turning sync off (or signing out) clears the log.
//
// Without `CLOUDKIT_ENABLED` (builds made with DC_ENABLE_CLOUDKIT=NO, CI, unit tests) there is no
// transport and `status` is `.unavailable("This build doesn't include iCloud")`.
// DEBUG: `-dc-cloudkit-probe` prints the account status and a zone round trip
// (CloudKit builds only). Sync stays off under `-dc-sample` and `-ui-test-*`
// so sample data never reaches iCloud.
@MainActor
final class CloudSyncController: ObservableObject, CloudSyncTransportDelegate {
    enum Status: Equatable {
        case off
        case noAccount
        case restricted
        case unavailable(String)
        case syncing
        case upToDate
        case error(String)
    }

    @Published private(set) var status: Status = .off
    @Published private(set) var lastSyncedAt: Date?
    @Published private(set) var isEnabled: Bool

    static let enabledKey = "cloudSync.enabled"
    static let lastSyncedKey = "cloudSync.lastSyncedAt"
    nonisolated static let unsignedBuildReason = String(localized: "This build doesn't include iCloud", comment: "iCloud sync status: this build of the app was made without CloudKit (sync has no transport), so iCloud can't be used")

    let engine: CloudSyncEngine
    let transport: CloudSyncTransport?
    private let unavailableReason: String
    private let files: CloudSyncFiles?
    private let defaults: UserDefaults?
    private weak var model: AppModel?
    private let logger = Logger(subsystem: AppIdentity.identifierPrefix, category: "CloudSync")

    private var accountStatus: CloudAccountStatus?
    private var isFetching = false
    private var isSending = false
    /// Last fetch/send failure (cleared by the next clean send).
    private var lastError: String?
    /// Records that couldn't be read (newer app version, corrupt).
    private var unreadableMessage: String?
    /// The mirror is complete (a fetch finished since the last reset).
    private var hasCompletedFetch = false
    /// Bumped whenever the transport starts or stops: a fetch that spans a
    /// restart doesn't complete the mirror.
    private var transportStarts = 0
    /// A pass ran since the transport started (the outbox is current).
    private var hasPassedSinceStart = false
    private var startTask: Task<Void, Never>?
    private var resetTask: Task<Void, Never>?
    private var passTask: Task<Void, Never>?
    private var debounceTask: Task<Void, Never>?
    private var isApplying = false
    /// Bumped whenever syncing stops or starts over: a pass that began before
    /// neither applies nor commits.
    private var activation = 0
    /// Record keys ("kind/id") the app held at the last save, to notice deletes.
    private var knownRecordKeys: Set<String> = []
    /// Local deletes with the time they happened, until a pass has turned
    /// them into tombstones (persisted: a delete made just before the app is
    /// killed keeps its real time).
    private(set) var deletionLog: [String: Date] = [:]
    /// Records evicted here (not deleted), with the time, until the baseline
    /// holds their pruned mark (`cloudsync-pruned.json`).
    private var prunedLog: [String: Date] = [:]
    /// The saved state could not be loaded: nothing here is the app's data,
    /// so sync does not start and leaves its files alone.
    private var isHeld = false

    /// Debounced passes and foreground/background work (off in unit tests,
    /// which call `performSync()` directly).
    var schedulesAutomatically: Bool
    var debounceDelay: Duration = .seconds(2)
    var clock: () -> Date = Date.init
    /// Records the last pass queued to send (tests).
    private(set) var lastPassQueued = 0
    private(set) var passCount = 0

    init(
        transport: CloudSyncTransport?,
        unavailableReason: String = CloudSyncController.unsignedBuildReason,
        files: CloudSyncFiles?,
        defaults: UserDefaults?,
        schedulesAutomatically: Bool = true
    ) {
        self.transport = transport
        self.unavailableReason = unavailableReason
        self.files = files
        self.defaults = defaults
        self.schedulesAutomatically = schedulesAutomatically
        engine = CloudSyncEngine(baselineURL: files?.baseline, mirrorDirectory: files?.mirror)
        isEnabled = defaults?.object(forKey: Self.enabledKey) as? Bool ?? true
        lastSyncedAt = defaults?.object(forKey: Self.lastSyncedKey) as? Date
        deletionLog = Self.readLog(files?.deletions)
        prunedLog = Self.readLog(files?.pruned)
        transport?.delegate = self
        transport?.onAccountChanged = { [weak self] in
            guard let self, self.isEnabled else { return }
            self.startTask = Task { await self.start() }
        }
        refreshStatus()
    }

    /// The app's controller for a store: CloudKit for the app's own store in
    /// a CloudKit build; an inert one otherwise (tests inject their own).
    static func makeDefault(for store: PersistentStore) -> CloudSyncController {
        let files = CloudSyncFiles(store: store)
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if AppModel.loadsOnlySamplePage || arguments.contains(where: { $0.hasPrefix("-ui-test-") }) {
            return CloudSyncController(
                transport: nil, unavailableReason: String(localized: "Sync is off for sample data"),
                files: nil, defaults: nil, schedulesAutomatically: false
            )
        }
        #endif
        guard store.usesDefaultLocation, !AppModel.isRunningTests else {
            return CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false)
        }
        #if CLOUDKIT_ENABLED
        let transport = CloudKitTransport(containerIdentifier: CloudKitTransport.containerIdentifier)
        #if DEBUG
        if arguments.contains("-dc-cloudkit-probe") {
            Task { await CloudKitTransport.probe(containerIdentifier: CloudKitTransport.containerIdentifier) }
        }
        #endif
        return CloudSyncController(transport: transport, files: files, defaults: .standard)
        #else
        return CloudSyncController(transport: nil, files: files, defaults: .standard)
        #endif
    }

    /// Called at the end of `AppModel.init`; starts syncing when enabled.
    func attach(_ model: AppModel) {
        self.model = model
        knownRecordKeys = model.syncRecordKeys(waitingForScripts: false)
        switch model.stateLoadFailure {
        case .unreadable, .undecodable(copy: nil):
            isHeld = true
        case .undecodable:
            // The app started empty: join as a new device, so the server's copy
            // wins. The baseline goes now, before any save of the empty state.
            stopAndForget()
            if let url = files?.baseline { try? FileManager.default.removeItem(at: url) }
        case nil:
            break
        }
        guard isEnabled, transport != nil else { return }
        startTask = Task { await start() }
    }

    /// Scripts found by the background scan are records the app already had, so a later delete is noticed.
    func noteScriptsLoaded(_ ids: [String]) {
        knownRecordKeys.formUnion(ids.map { SyncRecord.recordKey(kind: .script, id: $0) })
    }

    // MARK: Public actions

    func setEnabled(_ enabled: Bool) {
        guard enabled != isEnabled else { return }
        isEnabled = enabled
        defaults?.set(enabled, forKey: Self.enabledKey)
        if enabled {
            startTask = Task { await start() }
        } else {
            stopAndForget()
        }
        refreshStatus()
    }

    /// Sync off on this device (also when already off: forgets server state).
    private func disable() {
        isEnabled = false
        defaults?.set(false, forKey: Self.enabledKey)
        stopAndForget()
    }

    func syncNow() {
        guard isEnabled, transport != nil else { return }
        status = .syncing
        Task { await performSync() }
    }

    func deleteCloudData() async throws {
        guard let transport else { throw CloudTransportError(failure: .other(unavailableReason)) }
        do {
            try await transport.deleteZone()
        } catch let error as CloudTransportError where error.failure == .zoneNotFound {
            // Nothing in iCloud: done.
        }
        disable()
    }

    // MARK: Start and stop

    /// Checks the account and starts the transport (from its saved state).
    func start() async {
        await resetTask?.value
        guard isEnabled, !isHeld, let transport else {
            refreshStatus()
            return
        }
        let account = await transport.accountStatus()
        guard isEnabled else { return }
        accountStatus = account
        guard account == .available else {
            if transport.isRunning, account == .noAccount || account == .restricted {
                // The account went away without a sign-out event. (A status
                // that is only temporarily unknown keeps the sync state.)
                stopAndForget()
            }
            refreshStatus()
            return
        }
        if !transport.isRunning {
            activation += 1
            hasPassedSinceStart = false
            lastError = nil
            transportStarts += 1
            transport.start(state: readState())
            if !(await engine.baseline.zoneSaved) { transport.queueZoneSave() }
            hasCompletedFetch = await engine.isMirrorComplete
        }
        refreshStatus()
        if schedulesAutomatically {
            Task { await performSync() }
        }
    }

    /// Stops the transport and forgets the server state (baseline, mirror,
    /// transport state, deletion log). Local data stays.
    private func stopAndForget() {
        activation += 1
        debounceTask?.cancel()
        debounceTask = nil
        transportStarts += 1
        transport?.stop()
        removeState()
        forgetLogs()
        hasCompletedFetch = false
        hasPassedSinceStart = false
        isFetching = false
        isSending = false
        lastError = nil
        unreadableMessage = nil
        let engine = engine
        let previous = resetTask
        resetTask = Task { await previous?.value; await engine.reset() }
        refreshStatus()
    }

    /// Another iCloud account: forget the old one's server state and join
    /// the new account's zone with this device's data.
    private func restartForAccount(_ user: String) async {
        activation += 1
        transport?.stop()
        removeState()
        forgetLogs()
        hasCompletedFetch = false
        hasPassedSinceStart = false
        await engine.reset(accountID: user)
        transportStarts += 1
        transport?.start(state: nil)
        transport?.queueZoneSave()
        refreshStatus()
        if schedulesAutomatically {
            Task { await fetchAndComplete() }
        }
    }

    // MARK: Status

    private func refreshStatus() {
        status = computeStatus()
    }

    private func computeStatus() -> Status {
        guard isEnabled else { return .off }
        guard transport != nil else { return .unavailable(unavailableReason) }
        switch accountStatus {
        case .noAccount: return .noAccount
        case .restricted: return .restricted
        case .temporarilyUnavailable: return .unavailable(String(localized: "iCloud is temporarily unavailable."))
        case .couldNotDetermine: return .unavailable(String(localized: "Couldn’t check your iCloud account."))
        case nil, .available: break
        }
        if let message = lastError ?? unreadableMessage { return .error(message) }
        if accountStatus == nil || isFetching || isSending || !hasCompletedFetch { return .syncing }
        return .upToDate
    }

    private func noteError(_ error: Error) {
        let failure = (error as? CloudTransportError)?.failure ?? .other(error.localizedDescription)
        noteFailure(failure)
    }

    private func noteFailure(_ failure: CloudSendFailure) {
        switch failure {
        case .notAuthenticated:
            accountStatus = .noAccount
        case .retryLater, .serverRecordChanged, .zoneNotFound, .unknownItem:
            break
        case .quotaExceeded, .other:
            lastError = failure.message
            logger.error("Sync failed: \(failure.message, privacy: .public)")
        }
        refreshStatus()
    }

    private func markSynced() {
        let now = clock()
        lastSyncedAt = now
        defaults?.set(now, forKey: Self.lastSyncedKey)
    }

    // MARK: Scheduling

    /// `AppModel.save()` calls this after every local save.
    func localDataDidChange() {
        guard !isApplying else { return }
        noteLocalDeletions()
        guard isEnabled, transport?.isRunning == true, schedulesAutomatically else { return }
        debounceTask?.cancel()
        debounceTask = Task { [weak self, debounceDelay] in
            try? await Task.sleep(for: debounceDelay)
            guard !Task.isCancelled else { return }
            await self?.performPass()
        }
    }

    /// Logs records that left the app since the last save (not pruned ones,
    /// not remote deletes being applied) with the time of the delete.
    private func noteLocalDeletions() {
        guard let model else { return }
        let current = model.syncRecordKeys()
        let removed = knownRecordKeys.subtracting(current)
        knownRecordKeys = current
        guard !removed.isEmpty, isEnabled, transport?.isRunning == true else { return }
        let now = clock()
        updateDeletionLog { log in
            for key in removed { log[key] = now }
        }
    }

    private func updateDeletionLog(_ change: (inout [String: Date]) -> Void) {
        let before = deletionLog
        change(&deletionLog)
        guard deletionLog != before else { return }
        writeLog(deletionLog, to: files?.deletions)
    }

    /// False when the log is not on disk.
    @discardableResult
    private func writeLog(_ log: [String: Date], to url: URL?) -> Bool {
        guard let url else { return true }
        do {
            if log.isEmpty {
                if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
            } else {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try SyncCoding.data(log).write(to: url, options: .atomic)
            }
            return true
        } catch {
            return false
        }
    }

    private static func readLog(_ url: URL?) -> [String: Date] {
        guard let url, let data = try? Data(contentsOf: url) else { return [:] }
        return (try? SyncCoding.makeDecoder().decode([String: Date].self, from: data)) ?? [:]
    }

    private func forgetLogs() {
        updateDeletionLog { $0 = [:] }
        prunedLog = [:]
        writeLog(prunedLog, to: files?.pruned)
    }

    /// A delete by the user of History items ("s:" topic key, "a:" run id). An archived one is not in the app, so
    /// the save diff cannot see it go.
    func noteDeleted(itemKeys: [String]) {
        guard isEnabled, !isHeld, transport != nil else { return }
        let now = clock()
        updateDeletionLog { log in
            for key in itemKeys {
                let id = String(key.dropFirst(2))
                switch key.prefix(2) {
                case "s:": log[SyncRecord.recordKey(kind: .session, id: id)] = now
                case "a:": log[SyncRecord.recordKey(kind: .run, id: id)] = now
                default: break
                }
            }
        }
        localDataDidChange()
    }

    /// Eviction calls this before the records leave the app (and so before
    /// state.json is written without them): they are not deleted (no
    /// tombstone). False when that could not be recorded: keep them.
    func notePruned(kind: SyncKind, ids: [String]) -> Bool {
        guard !ids.isEmpty else { return true }
        let keys = ids.map { SyncRecord.recordKey(kind: kind, id: $0) }
        if isEnabled, !isHeld, transport != nil {
            var log = prunedLog
            let now = clock()
            for key in keys { log[key] = now }
            guard writeLog(log, to: files?.pruned) else { return false }
            prunedLog = log
        }
        knownRecordKeys.subtract(keys)
        updateDeletionLog { log in
            for key in keys { log.removeValue(forKey: key) }
        }
        return true
    }

    func handleScenePhase(_ phase: ScenePhase) {
        guard isEnabled, let transport, schedulesAutomatically else { return }
        switch phase {
        case .active:
            Task {
                if !transport.isRunning { await start() }
                guard transport.isRunning else { return }
                await fetchAndComplete()
            }
        case .background:
            debounceTask?.cancel()
            debounceTask = nil
            guard transport.isRunning else { return }
            // Send what changed before the app is suspended.
            let backgroundTask = BackgroundTaskHandle()
            backgroundTask.begin()
            Task {
                await performPass()
                try? await transport.sendChanges()
                backgroundTask.end()
            }
        default:
            break
        }
    }

    // MARK: Sync

    /// Fetch, merge, send (Sync now; tests).
    func performSync() async {
        await startTask?.value
        guard isEnabled, let transport else { return }
        if !transport.isRunning { await start() }
        guard transport.isRunning else { return }
        await fetchAndComplete()
        await performPass()
        guard transport.isRunning else { return }
        do {
            try await transport.sendChanges()
        } catch {
            noteError(error)
        }
    }

    /// Fetches. When the mirror isn't complete yet (joining, re-listing, after
    /// a purge) and the fetch succeeded, it is now: merge. Only a fetch this
    /// controller starts reports its errors (CKSyncEngine's `didFetchChanges`
    /// carries none), so only this completes the mirror — never a fetch that
    /// failed offline, which would look like an empty zone.
    func fetchAndComplete() async {
        guard let transport, transport.isRunning else { return }
        let starts = transportStarts
        do {
            try await transport.fetchChanges()
        } catch {
            noteError(error)
            return
        }
        guard starts == transportStarts, isEnabled, transport.isRunning, !hasCompletedFetch else { return }
        let engine = engine, now = clock()
        await enqueue { await engine.finishFetch(now: now) }
        hasCompletedFetch = true
        if lastError == nil { markSynced() }
        refreshStatus()
        await performPass()
        await noteUnreadable()
    }

    /// Runs one pass (after any pass or event already being handled).
    func performPass() async {
        await enqueue { [weak self] in await self?.runPass() }
    }

    /// Serializes passes and the handling of fetched/sent records.
    private func enqueue(_ operation: @escaping @MainActor () async -> Void) async {
        let previous = passTask
        let task = Task { @MainActor in
            await previous?.value
            await operation()
        }
        passTask = task
        await task.value
        if passTask == task { passTask = nil }
    }

    private func runPass() async {
        await resetTask?.value
        guard let model, let transport, isEnabled, transport.isRunning else { return }
        let activation = activation
        guard await engine.isMirrorComplete, activation == self.activation else { return }
        if await engine.needsRelisting(now: clock()) {
            await relist()
            return
        }
        passCount += 1
        lastPassQueued = 0
        // iOS has no Keychain change notifications: keys that arrived via
        // iCloud Keychain are picked up here.
        model.reloadProviderKeysFromKeychain()
        var local = model.syncLocalState()
        local.deletions = deletionLog
        local.pruned = prunedLog
        let plan = await engine.plan(local: local, now: clock())
        guard activation == self.activation else { return }
        isApplying = true
        let skipped = plan.changes.isEmpty ? [] : model.applyRemote(plan.changes)
        model.scriptStore.retryUnresolvedSyncedLibraries()
        isApplying = false
        // Remote deletes just applied aren't local deletes.
        knownRecordKeys = model.syncRecordKeys()
        // The baseline never holds a record state.json may not: after a kill
        // that would read as a delete.
        guard await model.stateIsSaved(), activation == self.activation else { return }
        let result = await engine.commit(plan, skipped: skipped)
        guard !result.stale, activation == self.activation else { return }
        hasPassedSinceStart = true
        if result.saved {
            updateDeletionLog { log in
                for (key, date) in plan.handledDeletions where log[key] == date {
                    log.removeValue(forKey: key)
                }
            }
            // A key noted again since the plan has a newer time and stays.
            let left = prunedLog.filter { plan.handledPruned[$0.key] != $0.value }
            if left != prunedLog {
                prunedLog = left
                writeLog(left, to: files?.pruned)
            }
        }
        transport.unqueue(result.cancelled)
        transport.queue(saves: result.saves, deletes: result.deletes)
        lastPassQueued = result.saves.count + result.deletes.count
        if !skipped.isEmpty, schedulesAutomatically {
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(2))
                await self?.performPass()
            }
        }
    }

    /// Long absence: fetch the whole zone again from scratch; records that
    /// don't come back were deleted while this device was away.
    private func relist() async {
        guard let transport else { return }
        activation += 1
        await engine.beginRelisting()
        hasCompletedFetch = false
        transportStarts += 1
        transport.stop()
        removeState()
        transport.start(state: nil)
        if !(await engine.baseline.zoneSaved) { transport.queueZoneSave() }
        refreshStatus()
        if schedulesAutomatically {
            // Not awaited: this runs inside the pass queue.
            Task { await fetchAndComplete() }
        }
    }

    // MARK: Transport events

    func transport(handle event: CloudSyncEvent) async {
        guard isEnabled, let transport, transport.isRunning else { return }
        switch event {
        case .stateUpdate(let data):
            writeState(data)
        case .accountChange(let change):
            await handleAccountChange(change)
        case .zoneDeleted(let reason):
            await handleZoneDeleted(reason)
        case .fetchedRecords(let modified, let deleted):
            let engine = engine
            await enqueue { await engine.ingest(modified: modified, deleted: deleted) }
            await noteUnreadable()
        case .sentRecords(let saved, let failed, let deleted, let failedDeletes):
            await enqueue { [weak self] in
                await self?.handleSent(saved: saved, failed: failed, deleted: deleted, failedDeletes: failedDeletes)
            }
        case .sentZone(let failure):
            if let failure {
                noteFailure(failure)
            } else {
                await engine.setZoneSaved(true)
            }
        case .willFetch:
            isFetching = true
            refreshStatus()
        case .didFetch(let failure):
            isFetching = false
            if let failure {
                noteFailure(failure)
            } else if hasCompletedFetch {
                // Steady state (pushes, scheduled fetches): merge what came.
                // A join or re-listing completes only in `fetchAndComplete`,
                // where a failed fetch is known to have failed.
                if lastError == nil { markSynced() }
                await performPass()
                await noteUnreadable()
            }
            refreshStatus()
        case .willSend:
            isSending = true
            refreshStatus()
        case .didSend:
            isSending = false
            if lastError == nil { markSynced() }
            refreshStatus()
        }
    }

    func transport(outgoingFor names: [String]) async -> CloudOutgoing {
        // After a launch the transport may send before the first pass has
        // rebuilt the outbox from the saved state.
        if !hasPassedSinceStart, hasCompletedFetch { await performPass() }
        return await engine.outgoing(for: names)
    }

    private func handleAccountChange(_ change: CloudAccountChange) async {
        switch change {
        case .signIn(let user):
            accountStatus = .available
            let previous = await engine.baseline.accountID
            if let previous, previous != user {
                await restartForAccount(user)
            } else {
                await engine.setAccountID(user)
            }
        case .signOut:
            // Local data stays; the next sign-in joins from scratch.
            accountStatus = .noAccount
            stopAndForget()
        case .switchAccounts(let user):
            accountStatus = .available
            await restartForAccount(user)
        }
        refreshStatus()
    }

    private func handleZoneDeleted(_ reason: CloudZoneDeletionReason) async {
        switch reason {
        case .deleted:
            // "Delete iCloud Data" on another device: the copy in iCloud is
            // meant to be gone, so this device stops syncing too instead of
            // uploading everything again. Local data stays.
            logger.info("Sync zone deleted by another device; turning sync off here.")
            disable()
        case .purged, .encryptedDataReset:
            // iCloud data removed in Settings, or encryption keys reset: upload
            // this device's data again (it wins over what was there).
            activation += 1
            let engine = engine
            let accountID = await engine.baseline.accountID
            await enqueue { await engine.reset(fresh: true, accountID: accountID) }
            hasCompletedFetch = false
            hasPassedSinceStart = false
            transport?.queueZoneSave()
            refreshStatus()
            if schedulesAutomatically {
                Task { await fetchAndComplete() }
            }
        }
    }

    private func handleSent(
        saved: [CloudRecord],
        failed: [String: CloudSendFailure],
        deleted: [String],
        failedDeletes: [String: CloudSendFailure]
    ) async {
        guard let transport else { return }
        var requeue = await engine.didSave(saved)
        await engine.didDelete(deleted)
        var conflicts = false
        var zoneMissing = false
        for (name, failure) in failed.sorted(by: { $0.key < $1.key }) {
            switch failure {
            case .serverRecordChanged(let server):
                await engine.conflict(name: name, server: server)
                conflicts = true
            case .zoneNotFound:
                zoneMissing = true
                if await engine.forgetServerCopy(name: name) { requeue.append(name) }
            case .unknownItem:
                if await engine.forgetServerCopy(name: name) { requeue.append(name) }
            case .quotaExceeded, .notAuthenticated, .retryLater, .other:
                noteFailure(failure)
            }
        }
        for (name, failure) in failedDeletes.sorted(by: { $0.key < $1.key }) {
            switch failure {
            case .unknownItem, .zoneNotFound:
                await engine.didDelete([name])
            default:
                noteFailure(failure)
            }
        }
        if zoneMissing {
            await engine.setZoneSaved(false)
            transport.queueZoneSave()
        }
        let hardFailure = (Array(failed.values) + Array(failedDeletes.values)).contains {
            if case .other = $0 { return true }
            return $0 == .quotaExceeded
        }
        if !hardFailure, lastError != nil {
            lastError = nil
            refreshStatus()
        }
        transport.queue(saves: requeue, deletes: [])
        // Merge what the other device saved and queue the result.
        if conflicts { await runPass() }
    }

    private func noteUnreadable() async {
        let count = await engine.unreadable.count
        unreadableMessage = switch count {
        case 0: nil
        default: String(localized: "\(count) synced items couldn’t be read and were skipped.", comment: "iCloud sync status. Plural: 1 synced item couldn’t be read and was skipped.")
        }
        refreshStatus()
    }

    // MARK: Transport state

    private func readState() -> Data? {
        guard let url = files?.state else { return nil }
        return try? Data(contentsOf: url)
    }

    private func writeState(_ data: Data) {
        guard let url = files?.state else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
    }

    private func removeState() {
        guard let url = files?.state else { return }
        try? FileManager.default.removeItem(at: url)
    }
}

/// Where the controller keeps its files (beside `state.json`).
struct CloudSyncFiles {
    /// Merge baseline (`cloudsync.json`).
    var baseline: URL
    /// Serialized transport state: CKSyncEngine change tokens and pending
    /// changes (`cloudsync-state.json`).
    var state: URL
    /// Local deletes not yet turned into tombstones (`cloudsync-deletions.json`).
    var deletions: URL
    /// The server's records as last fetched (`cloudsync-records/`).
    var mirror: URL
    /// Evictions the baseline does not hold yet (`cloudsync-pruned.json`).
    var pruned: URL

    init(directory: URL) {
        baseline = directory.appendingPathComponent("cloudsync.json")
        state = directory.appendingPathComponent("cloudsync-state.json")
        deletions = directory.appendingPathComponent("cloudsync-deletions.json")
        mirror = directory.appendingPathComponent("cloudsync-records", isDirectory: true)
        pruned = directory.appendingPathComponent("cloudsync-pruned.json")
    }

    init(store: PersistentStore) {
        self.init(directory: store.directoryURL)
    }
}

/// A `beginBackgroundTask` that ends exactly once (work finished or time up).
@MainActor
private final class BackgroundTaskHandle {
    private var identifier = UIBackgroundTaskIdentifier.invalid

    func begin() {
        identifier = UIApplication.shared.beginBackgroundTask(withName: "iCloud sync") { [weak self] in
            MainActor.assumeIsolated { self?.end() }
        }
    }

    func end() {
        guard identifier != .invalid else { return }
        UIApplication.shared.endBackgroundTask(identifier)
        identifier = .invalid
    }
}
