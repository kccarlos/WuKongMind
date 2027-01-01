import SwiftUI
import UIKit

// MARK: - Editing a question that was sent
//
// Edit puts the question back in the box. Sending it takes that turn and all after it out of the chat and out of what
// the model reads (`BrowserAgentSession.replace`). Steps already done on a page stay done; the model is told so.

/// Where a typed question stands in its conversation, and what went with it. Chats saved by older versions have none.
struct RunQuestion: Codable, Equatable, Sendable {
    /// Model turns and chat messages before it.
    var historyCount: Int
    var messageCount: Int
    /// The page the model was last told about before it.
    var contextURL: String?
    /// What the model got before the user's words: a passage, picked tabs, a page report.
    var preface = ""
    /// The pages the preface came from, for the cross-site check.
    var sourceURLs: [String] = []
    /// Tools the turns it replaced had changed something with. Their rows left the chat, what they did did not.
    var earlierTools: [String]?

    static let marker = "The user's message:\n"

    static func preface(of modelPrompt: String?, before prompt: String) -> String {
        guard let modelPrompt, modelPrompt.hasSuffix(marker + prompt) else { return "" }
        return String(modelPrompt.dropLast(marker.count + prompt.count))
    }

    /// Nil when nothing goes with the words.
    func modelPrompt(_ prompt: String) -> String? { preface.isEmpty ? nil : preface + Self.marker + prompt }
}

extension BrowserAgentRun {
    /// Tools that only look, or only move the page. Every other step may have changed something.
    private static let lookingTools: Set<String> = [
        "read_page", "screenshot", "scroll", "wait", "wait_for", "navigate", "reload_page", "network_log", "cookies_get", "file_list",
        "file_read", "script_list", "script_read", "page_tools_list", "search_forum", "search_comments", "list_latest", "read_topic",
        "read_aloud", "summarize_topic", ResearchTool.plan, ResearchTool.read
    ]

    /// The tools of steps that may have changed something, those of turns already replaced too, in order, each once.
    static func changingTools(in runs: some Sequence<BrowserAgentRun>) -> [String] {
        var seen: Set<String> = []
        return runs.flatMap { run in
            (run.question?.earlierTools ?? []) + run.toolCalls.filter { row in
                !lookingTools.contains(row.toolName) && (row.toolName != "tabs" || row.openedTabID != nil)
            }.map(\.toolName)
        }.filter { seen.insert($0).inserted }
    }

    /// For the model, which no longer sees the replaced turns.
    static func replacedNote(for runs: some Sequence<BrowserAgentRun>) -> String? {
        let tools = changingTools(in: runs).filter { $0.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_") } }
        guard !tools.isEmpty else { return nil }
        return """
        The user edited an earlier message and sent it again, below. That message and your work for it are no longer in this \
        conversation, but the steps you had taken were not undone (\(tools.joined(separator: ", "))). They may have taken effect: \
        check before you do the same again.
        """
    }
}

/// What the box holds while it is used to edit something already said, and what was in it before.
struct BoxEdit {
    enum Subject: Equatable {
        case spoken
        case question(note: String)
    }

    /// The message's or the run's.
    let id: UUID
    let subject: Subject
    var kept: String

    var isQuestion: Bool { subject != .spoken }
}

extension BrowserAgentSession {
    /// What sending the edited question does, for the banner.
    func editNote(for run: BrowserAgentRun) -> String {
        guard let index = runs.firstIndex(where: { $0.id == run.id }) else { return "" }
        var lines = [String(localized: "Sending replaces this question and everything after it.", comment: "Over the composer while the user edits a question they sent")]
        if run.quote != nil || run.pickedTabs?.isEmpty == false {
            lines.append(String(localized: "Its selected text and tabs stay with it.", comment: "Over the composer while the user edits a question that had a quoted passage or picked tabs"))
        }
        if !BrowserAgentRun.changingTools(in: runs[index...]).isEmpty {
            lines.append(String(localized: "What the Agent already did on pages is not undone.", comment: "Over the composer while the user edits a question whose run clicked, typed or changed something"))
        }
        return lines.joined(separator: " ")
    }
}

/// Over the box while it holds something already said: what an edit does, and the way out.
struct BoxEditBanner: View {
    let edit: BoxEdit
    /// A run started meanwhile: the question waits for its end.
    let isWaiting: Bool
    let onCancel: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: DCTheme.space2) {
            VStack(alignment: .leading, spacing: DCTheme.space1) {
                title
                    .font(.footnote.weight(.semibold))
                    .accessibilityIdentifier("correctionBanner")
                if case .question(let note) = edit.subject {
                    Text(verbatim: note).font(.caption).accessibilityIdentifier("questionEditNote")
                    if isWaiting {
                        Text("The Agent is busy. Send this when it has finished.", comment: "Under a quoted passage while the Agent works on something else")
                            .font(.caption)
                    }
                }
            }
            .foregroundStyle(DCTheme.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button(action: onCancel) {
                Text("Cancel")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(DCTheme.goldInk)
                    .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight, alignment: .trailing)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("correctionCancel")
        }
        // The box and the keyboard need the room at the largest sizes.
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    }

    private var title: Text {
        edit.isQuestion
            ? Text("Editing your question", comment: "Over the composer while the user edits a question they sent")
            : Text("Editing what you said", comment: "Over the composer while the user corrects a sentence voice misheard")
    }
}

/// The long-press menu of a question that can be edited.
struct QuestionMenu: ViewModifier {
    let text: String
    let session: BrowserAgentSession
    let onEdit: () -> Void
    @State private var selectsText = false

    func body(content: Content) -> some View {
        content
            .contentShape(.contextMenuPreview, DCUserBubbleShape())
            .contextMenu {
                // Reads the run state here, so a run that starts or ends redraws no question.
                EditItem(session: session, onEdit: onEdit)
                Button {
                    UIPasteboard.general.string = text
                    DCHaptics.success()
                } label: {
                    Label(String(localized: "Copy"), systemImage: "doc.on.doc")
                }
                Button { selectsText = true } label: {
                    Label(String(localized: "Select Text", comment: "Menu of a question in the chat: opens its text to select a part of it"), systemImage: "selection.pin.in.out")
                }
            }
            .sheet(isPresented: $selectsText) { FullTextSheet(text: text) }
    }

    private struct EditItem: View {
        let session: BrowserAgentSession
        let onEdit: () -> Void

        var body: some View {
            Button(action: onEdit) {
                Label(String(localized: "Edit", comment: "Menu of a question in the chat: puts it back in the box to change and send again"), systemImage: "pencil")
            }
            .disabled(session.isRunning)
            .accessibilityIdentifier("editQuestion")
        }
    }
}
