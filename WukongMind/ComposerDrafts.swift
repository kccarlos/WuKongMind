import SwiftUI

/// What the rest of the panel can ask of the composer, which owns its draft.
enum ComposerCommand {
    /// Put text in the box and focus it (a suggestion that fills the box).
    case fill(String)
    /// Edit a spoken sentence in the box; what was in it comes back afterwards.
    case correct(BrowserAgentMessage)
    /// Edit a question that was sent (`QuestionEdit.swift`), the same way.
    case edit(BrowserAgentRun)
    case focus
    case blur
    /// Close the microphone and drop the words heard.
    case stopDictation
    /// Send as the composer's own send would: the microphone closes, the box empties on success.
    case send(String, attachedBlock: String?)
}

/// What the panel's send did with a prompt.
enum ComposerSendOutcome {
    case sent
    /// No provider is set up: the box keeps its text and loses focus.
    case needsProvider
    /// The run limit stopped it: nothing changes.
    case blocked
}

/// A question waiting for the Agent's composer (Siri's Ask a Site, Home's
/// "Search this forum…"): the composer takes it and clears it. The app
/// model holds it without observing it.
///
/// It is also the way into the composer for the panel around it: the footer
/// registers `handler` while it is on screen, so the panel acts on the box
/// without reading the draft (a keystroke re-renders the footer alone).
///
/// What is unsent is written to a small file when the scene leaves the foreground, since
/// iOS may end the app then, and read back when a footer first appears.
@MainActor
final class ComposerDrafts: ObservableObject {
    @Published var goal = ""
    /// The next composer on screen takes the keyboard (New Question); it puts this back.
    @Published var wantsFocus = false
    /// The draft of a footer that left the screen (History is open), for the next one.
    var parked = ""
    /// Set by the footer while it is on screen. Not published.
    var handler: ((ComposerCommand) -> Void)?
    /// The box's text, set with `handler`.
    var boxText: (() -> String)?
    /// Nil keeps nothing (sample launches).
    private let file: URL?
    private let writeQueue: DispatchQueue
    private var isRestored = false

    init(file: URL?, writeQueue: DispatchQueue) {
        self.file = file
        self.writeQueue = writeQueue
    }

    /// `added` goes on its own line after `typed`, unless it is already there.
    static func joined(_ typed: String, _ added: String) -> String {
        if typed.isEmpty { return added }
        return typed.hasSuffix(added) ? typed : typed + "\n" + added
    }

    /// Reads the kept file into `parked`, once. A file that is there and cannot be read is tried again.
    func restore() {
        guard !isRestored, let file else { return }
        do {
            parked = Self.joined(try String(contentsOf: file, encoding: .utf8), parked)
        } catch CocoaError.fileReadNoSuchFile {
        } catch {
            return
        }
        isRestored = true
    }

    /// Keeps what is unsent: the box, or the parked draft, and a question still waiting.
    func save() {
        restore()
        // A file not read yet is not written over.
        guard isRestored, let file else { return }
        let text = Self.joined(boxText?() ?? parked, goal)
        writeQueue.async {
            if text.isEmpty {
                try? FileManager.default.removeItem(at: file)
            } else {
                try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try? Data(text.utf8).write(to: file, options: .atomic)
            }
        }
    }

    /// The box was sent: the kept copy goes with it.
    func discardSaved() {
        guard let file else { return }
        writeQueue.async { try? FileManager.default.removeItem(at: file) }
    }

    func perform(_ command: ComposerCommand) {
        handler?(command)
    }
}
