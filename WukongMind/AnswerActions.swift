import SwiftUI

/// Reads an Agent answer aloud; a second tap pauses it.
struct AnswerListenButton: View {
    let app: AppModel
    /// The run the answer belongs to.
    let id: UUID
    let question: String
    let answer: String

    var body: some View {
        ReadAloudButton(
            podcast: app.podcast, id: Self.readID(id), title: answerTitle(question),
            text: AnswerSpeech.text(of: answer), compact: true
        )
        .modifier(AnswerIcon())
    }

    static func readID(_ id: UUID) -> String { "answer-\(id.uuidString)" }
}

/// Shown only when the answer is in another language than the one the user reads in.
struct AnswerTranslateButton: View {
    let app: AppModel
    let question: String
    let answer: String

    var body: some View {
        DirectTranslateButton(
            app: app, readingLanguage: ReadingLanguage.resolved(app.settings.readingLanguage),
            title: answerTitle(question), text: PostCitations.stripped(answer), compact: true
        )
        .modifier(AnswerIcon())
    }
}

/// Listen, and a menu with Copy and Share, at the top of a saved answer.
struct SavedAnswerActions: View {
    let app: AppModel
    let run: AgentRun
    /// What Listen reads.
    let text: String
    /// What Copy and Share take: the text and its list of sources.
    let sharedText: String
    @State private var share = AnswerShare()

    var body: some View {
        HStack(spacing: 2) {
            AnswerListenButton(app: app, id: run.id, question: run.goal, answer: text)
            Menu {
                Button {
                    UIPasteboard.general.string = sharedText
                    DCHaptics.success()
                } label: {
                    Label(String(localized: "Copy", comment: "Button to copy an AI answer"), systemImage: "doc.on.doc")
                }
                .accessibilityIdentifier("copySavedAnswer")
                Button { share.start(sharedText, app: app) } label: {
                    Label(String(localized: "Share", comment: "Button to share an AI answer"), systemImage: "square.and.arrow.up")
                }
                .accessibilityIdentifier("shareSavedAnswer")
            } label: {
                Image(systemName: "ellipsis")
                    .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(share.isPreparing)
            .background(share.anchor)
            .modifier(AnswerIcon(styled: false))
            .accessibilityLabel(String(localized: "Answer actions", comment: "Accessibility label for an AI answer's menu"))
            .accessibilityIdentifier("savedAnswerMenu")
        }
    }

    static func delivery(of text: String) async throws -> ExportDelivery {
        try await Task.detached(priority: .userInitiated) { try TopicExportFile.prepare(text: text, slug: "answer") }.value
    }
}

/// The menu under an answer in the chat: Copy, Share and Report.
struct AnswerMenu: View {
    let app: AppModel
    let run: BrowserAgentRun
    let reply: String
    @State private var share = AnswerShare()

    var body: some View {
        Menu {
            Button {
                UIPasteboard.general.string = reply
                DCHaptics.success()
            } label: {
                Label(String(localized: "Copy", comment: "Button to copy an AI answer"), systemImage: "doc.on.doc")
            }
            .accessibilityIdentifier("copyAgentAnswer")

            Button { share.start(reply, app: app) } label: {
                Label(String(localized: "Share", comment: "Button to share an AI answer"), systemImage: "square.and.arrow.up")
            }
            .accessibilityIdentifier("shareAgentAnswer")

            Divider()

            Button {
                if let target = app.agentAnswerReportTarget(for: run, reply: reply) {
                    app.reportAIOutput(target)
                }
            } label: {
                Label(String(localized: "Report this answer", comment: "Answer menu action to report objectionable or inaccurate AI output"), systemImage: "flag")
            }
            .accessibilityIdentifier("reportAgentAnswer")
        } label: {
            Image(systemName: "ellipsis")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(minWidth: DCTheme.controlHeight, minHeight: DCTheme.controlHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(share.isPreparing)
        .background(share.anchor)
        .accessibilityLabel(String(localized: "Answer actions", comment: "Accessibility label for an AI answer's menu"))
        .accessibilityIdentifier("agentAnswerMenu")
    }
}

/// Shares an answer from a menu. A long one goes out as a text file, like a long summary: Messages stalls on the
/// text itself.
@MainActor @Observable
private final class AnswerShare {
    @ObservationIgnored let anchor = ExportShareAnchor()
    private(set) var isPreparing = false

    func start(_ text: String, app: AppModel) {
        guard !isPreparing else { return }
        isPreparing = true
        Task {
            do {
                anchor.present(try await SavedAnswerActions.delivery(of: text))
            } catch {
                app.presentError(error.localizedDescription)
            }
            isPreparing = false
        }
    }
}

/// The question's first line, also for a pasted book.
private func answerTitle(_ question: String) -> String { CapabilityReadAloud.textTitle(String(question.prefix(300))) }

private struct AnswerIcon: ViewModifier {
    var styled = true

    func body(content: Content) -> some View {
        Group {
            if styled { content.buttonStyle(DCIconButtonStyle()) } else { content }
        }
        .font(.subheadline)
        .foregroundStyle(DCTheme.inkMuted)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

/// An answer as it is read out: a table row by row, code named and not spelled, no citations.
enum AnswerSpeech {
    static func text(of markdown: String) -> String {
        let codeNote = String(localized: "(There is code here; see the answer.)", comment: "Read aloud: said instead of a code block in an Agent answer")
        return MarkdownParser.parse(markdown).flatMap { block -> [String] in
            switch block {
            case .heading(_, let text), .paragraph(let text), .quote(let text): text.components(separatedBy: "\n").map(inline)
            case .unorderedList(let items), .orderedList(let items): items.map(inline)
            case .code: [codeNote]
            case .table(let headers, let rows): rows.map { row($0, headers: headers.map(inline)) }
            case .rule: []
            }
        }
        .filter { $0.contains { $0.isLetter || $0.isNumber } }
        .map(closed)
        .joined(separator: "\n")
    }

    /// "Pixel, Price: 799, Weight: 190 g": the first cell names the row.
    private static func row(_ cells: [String], headers: [String]) -> String {
        cells.enumerated().compactMap { index, cell in
            let cell = inline(cell)
            guard !cell.isEmpty else { return nil }
            guard index > 0, headers.indices.contains(index), !headers[index].isEmpty else { return cell }
            return "\(headers[index]): \(cell)"
        }
        .joined(separator: ", ")
    }

    private static func inline(_ text: String) -> String {
        var result = PostCitations.stripped(text)
        for (pattern, template) in [
            // Pictures, links that only point at a source, and bare numbers in brackets.
            (#"!\[[^\]]*\]\([^)]*\)"#, ""),
            (#"[(（]\s*(\[[^\]]*\]\([^)]*\)[\s,;，；、]*)+[)）]"#, ""),
            (#"\[[#S]?\d+\]\([^)]*\)"#, ""),
            (#"\[\d+\](?!\()|【\d+】"#, ""),
            // A command or a name in code is a word; anything with symbols is not read.
            (#"`([\p{L}\p{N}][\p{L}\p{N} ._-]{0,40})`"#, "$1"),
            (#"(?<![\p{L}\p{N}])[*_]{1,3}(?=\S)|(?<=\S)[*_]{1,3}(?![\p{L}\p{N}])|~~"#, ""),
            (#"[ \t]+([.,;:!?。，；：！？])"#, "$1")
        ] {
            result = result.replacingOccurrences(of: pattern, with: template, options: .regularExpression)
        }
        return result.trimmingCharacters(in: .whitespaces)
    }

    /// With a full stop, so that a heading or a list item does not run into the next one.
    private static func closed(_ line: String) -> String {
        guard let last = line.last, last.isLetter || last.isNumber else { return line }
        let isChinese = last.unicodeScalars.first.map { (0x3400...0x9FFF).contains($0.value) } ?? false
        return line + (isChinese ? "。" : ".")
    }
}
