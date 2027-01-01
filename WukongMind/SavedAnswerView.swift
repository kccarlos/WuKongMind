import SwiftUI

/// A saved answer, read-only: the forum or site seal and the date, the
/// question as the title, the answer with its citation chips, then the numbered
/// sources. There is no composer. An old Research run also shows its
/// follow-up questions and answers, or why it has no answer. Layout follows
/// `docs/wukongmind/design/unified-canvas/PhoneSavedAnswer.dc.html`.
struct SavedAnswerView: View {
    let run: AgentRun
    /// The seal's text: the forum's name, or the site's host.
    let siteName: String
    let parse: AgentSources.Parse
    var backTitle: LocalizedStringKey = "History"
    let onBack: () -> Void
    /// A tapped source: the caller opens it in the browser.
    let onOpenSource: ([AgentSources.Source], AgentSources.Source) -> Void
    /// Any other link in the answer opens in the app's browser.
    var onOpenLink: (URL) -> Void = { _ in }
    /// The saved topics, for an old Research run's sources (it has no snapshot).
    var sessions: [String: TopicSession] = [:]
    /// For Listen, Copy and Share; without it the page has none.
    var app: AppModel?
    /// Goes on with this answer in a chat; nil shows no Continue button.
    var onContinue: (() async -> Void)?
    @State private var isContinuing = false

    /// The answer under the question: a Research run's first answer (its
    /// follow-up answers come after), else the saved text.
    static func mainAnswer(of run: AgentRun) -> String {
        run.loop == .research && !run.initialAnswer.isEmpty ? run.initialAnswer : run.answer
    }

    /// What Listen takes: the answer, then the follow-up questions and answers.
    static func fullText(of run: AgentRun) -> String {
        ([mainAnswer(of: run)] + run.followUps.map(\.content)).filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// An Agent answer's sources snapshot; a Research run's sources rebuilt
    /// from its answers and the topics it read, as its old panel did.
    static func sources(of run: AgentRun, sessions: [String: TopicSession], parse: AgentSources.Parse) -> [AgentSources.Source] {
        switch run.loop {
        // An ordinary page's answer saved before its links were kept has none: take them from its text.
        case .agent: run.sources.isEmpty
            ? AgentSources.extract(from: mainAnswer(of: run), visits: [], parse: parse)
            : run.sources.compactMap(\.source)
        case .research: AgentSources.extract(from: mainAnswer(of: run), run: run, sessions: sessions, parse: parse)
        }
    }

    private var sources: [AgentSources.Source] { Self.sources(of: run, sessions: sessions, parse: parse) }

    /// "Answer · 12 Nov"; there is no "read-only" in it.
    static func subtitle(for date: Date) -> String {
        let day = date.formatted(.dateTime.day().month(.abbreviated))
        return String(localized: "Answer · \(day)", comment: "Saved answer subtitle; the placeholder is the date, such as 12 Nov")
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Button {
                    DCHaptics.tap()
                    onBack()
                } label: {
                    HStack(spacing: 2) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 17, weight: .semibold))
                        Text(backTitle)
                            .font(.body)
                    }
                    .foregroundStyle(DCTheme.goldInk)
                    .frame(minHeight: 44)
                    .padding(.trailing, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("savedAnswerBack")
                Spacer(minLength: 0)
                let text = Self.fullText(of: run)
                if let app, !text.isEmpty { SavedAnswerActions(app: app, run: run, text: text, sharedText: text + AgentSources.list(of: sources)) }
            }
            .padding(.horizontal, 12)
            if let app {
                ReadAloudControls(podcast: app.podcast, id: AnswerListenButton.readID(run.id))
                    .padding(.horizontal, 16)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 8) {
                        DCSeal(text: siteName, variant: .outline)
                        Text(Self.subtitle(for: run.createdAt))
                            .font(.caption)
                            .foregroundStyle(DCTheme.inkMuted)
                    }
                    .accessibilityElement(children: .combine)

                    let question = HomeRecent.headline(of: run.goal)
                    Text(verbatim: question.title)
                        .font(.system(.title, weight: .bold))
                        .foregroundStyle(DCTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("savedAnswerQuestion")
                    if question.isCut { ShowAllButton(text: run.goal) }

                    MarkdownView(AgentSources.annotate(Self.mainAnswer(of: run), sources: sources, parse: parse))
                        .font(.subheadline)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("savedAnswerText")

                    // A run that failed or was stopped says why.
                    if run.result != .completed, !run.error.isEmpty {
                        Label(run.error, systemImage: "exclamationmark.triangle.fill")
                            .font(.subheadline)
                            .foregroundStyle(DCTheme.danger)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("savedAnswerError")
                    }

                    ForEach(run.followUps) { message in
                        followUp(message)
                    }

                    if !sources.isEmpty {
                        DCSourcesList(sources: sources, research: run.research) { source in
                            onOpenSource(sources, source)
                        }
                        .padding(.top, 4)
                        .accessibilityIdentifier("savedAnswerSources")
                    }
                    if let research = run.research {
                        ResearchPagesFold(summary: research, onOpenURL: onOpenLink)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 4)
                .padding(.bottom, 24)
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .environment(\.openURL, OpenURLAction { url in
                guard ForumBrowserModel.isBrowsableURL(url) else { return .systemAction }
                if let source = AgentSources.source(for: url, in: sources, parse: parse) {
                    onOpenSource(sources, source)
                    return .handled
                }
                onOpenLink(url)
                return .handled
            })
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { continueBar }
        .background(DCTheme.pageBackground)
        .toolbar(.hidden, for: .navigationBar)
        // A container: without it the identifier below replaces those of the buttons.
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("savedAnswerView")
    }

    @ViewBuilder private var continueBar: some View {
        if let onContinue {
            Button {
                DCHaptics.tap()
                isContinuing = true
                Task {
                    await onContinue()
                    isContinuing = false
                }
            } label: {
                Label(String(localized: "Continue", comment: "Saved answer button: goes on with it in a chat"), systemImage: "bubble.left.and.text.bubble.right")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(DCActionButtonStyle())
            .disabled(isContinuing)
            .accessibilityHint(Text("Opens a tab with this answer in the chat", comment: "Accessibility hint of Continue on a saved answer"))
            .accessibilityIdentifier("savedAnswerContinue")
            .frame(maxWidth: 720)
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .background(DCTheme.pageBackground)
        }
    }

    /// A Research run's follow-up: the question in bold, the answer with its chips.
    @ViewBuilder
    private func followUp(_ message: ChatMessage) -> some View {
        if message.role == .user {
            let question = UserPromptBubble.preview(of: message.content)
            Text(verbatim: question ?? message.content)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(DCTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .padding(.top, 6)
                .accessibilityIdentifier("savedAnswerFollowUpQuestion")
            if question != nil { ShowAllButton(text: message.content) }
        } else {
            MarkdownView(AgentSources.annotate(message.content, sources: sources, parse: parse))
                .font(.subheadline)
                .textSelection(.enabled)
                .accessibilityIdentifier("savedAnswerFollowUpAnswer")
        }
    }
}
