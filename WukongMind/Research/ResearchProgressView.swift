import SwiftUI

/// The one row of a research in the chat: how many pages and tokens, and under it the pages. While it reads, Write now;
/// after a stop, Continue.
struct ResearchProgressView: View {
    let run: BrowserAgentRun
    let summary: ResearchSummary
    let isLatest: Bool
    let session: BrowserAgentSession
    let onOpenURL: ((URL) -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            ResearchPagesFold(summary: summary, onOpenURL: onOpenURL)
            if isLatest, run.state.isRunning, let desk = session.research {
                ResearchWriteNow(desk: desk)
            } else if isLatest, case .stopped = run.state, session.canContinueResearch {
                Button {
                    DCHaptics.tap()
                    session.continueResearch()
                } label: {
                    Text("Continue the research", comment: "Button under a research that was stopped: it goes on, without reading its pages again").frame(maxWidth: .infinity)
                }
                .buttonStyle(DCButtonStyle(role: .primary, fullWidth: true))
                .accessibilityIdentifier("researchContinue")
            }
        }
        .padding(.horizontal, DCTheme.spacingM)
        .padding(.vertical, DCTheme.spacingXS)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DCTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
        .accessibilityElement(children: .contain)
    }
}

/// "Read 7 of 20 pages · 120,000 tokens", opening to the pages. Under a saved report too.
struct ResearchPagesFold: View {
    let summary: ResearchSummary
    let onOpenURL: ((URL) -> Void)?
    @State private var showsPages = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            Button {
                DCHaptics.tap()
                withAnimation(DCMotion.respecting(reduceMotion, DCMotion.quick)) { showsPages.toggle() }
            } label: {
                HStack(spacing: DCTheme.spacingS) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .foregroundStyle(DCTheme.goldInk)
                        .accessibilityHidden(true)
                    Text("Read \(summary.readCount) of \(summary.pageLimit) pages · \(summary.tokens) tokens", comment: "Row of a research: how many pages it has read, how many it may open, and the tokens used")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(DCTheme.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                        .contentTransition(.numericText())
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.down")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(DCTheme.inkMuted)
                        .rotationEffect(.degrees(showsPages ? 180 : 0))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: DCTheme.controlHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(showsPages ? Text("Expanded", comment: "VoiceOver value of a row that shows its list") : Text("Collapsed", comment: "VoiceOver value of a row that hides its list"))
            .accessibilityIdentifier("researchProgress")
            if showsPages {
                if summary.pages.isEmpty {
                    Text("No page opened yet", comment: "Under the row of a research, before the first page")
                        .font(.footnote)
                        .foregroundStyle(DCTheme.inkMuted)
                }
                ForEach(summary.pages) { ResearchPageRow(page: $0, onOpenURL: onOpenURL) }
            }
        }
    }
}

/// What is being opened now, and Write now.
private struct ResearchWriteNow: View {
    @ObservedObject var desk: ResearchDesk

    var body: some View {
        if desk.isAsking {
            // The card under the row comes first: it gets the room.
            EmptyView()
        } else if desk.phase == .reading, let run = desk.run {
            ResearchCurrentPage(run: run)
            Button {
                DCHaptics.tap()
                desk.writeNow()
            } label: {
                Text("Write now", comment: "Button while a research reads: stop reading and write the report from what is there").frame(maxWidth: .infinity)
            }
            .buttonStyle(DCButtonStyle(role: .secondary, fullWidth: true))
            .accessibilityHint(Text("Stops reading and writes the report from the pages read so far", comment: "VoiceOver hint of Write now"))
            .accessibilityIdentifier("researchWriteNow")
        } else if case .writing = desk.phase {
            Text("Writing the report", comment: "Under the row of a research that reads no more pages")
                .font(.footnote)
                .foregroundStyle(DCTheme.inkMuted)
                .accessibilityIdentifier("researchWriting")
        }
    }
}

private struct ResearchCurrentPage: View {
    @ObservedObject var run: ResearchRun

    var body: some View {
        // Always there, so the button under it stays where it is.
        Text(verbatim: run.current.flatMap { URL(string: $0)?.host } ?? " ")
            .font(.footnote)
            .foregroundStyle(DCTheme.inkMuted)
            .lineLimit(1)
            .truncationMode(.middle)
            .accessibilityHidden(run.current == nil)
    }
}

/// One page: its title, its site, and whether it was read.
struct ResearchPageRow: View {
    let page: ResearchPage
    let onOpenURL: ((URL) -> Void)?

    var body: some View {
        Button {
            guard let url = URL(string: page.url) else { return }
            DCHaptics.tap()
            onOpenURL?(url)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: DCTheme.spacingS) {
                Image(systemName: page.outcome == .failed ? "xmark" : page.outcome == .read ? "checkmark" : "minus")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(page.outcome == .failed ? DCTheme.warning : DCTheme.inkMuted)
                    .frame(minWidth: 16)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: page.title.isEmpty ? page.url : page.title)
                        .font(.subheadline)
                        .foregroundStyle(DCTheme.ink)
                        .lineLimit(2)
                    Text(verbatim: [URL(string: page.url)?.host ?? "", page.stateText].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.footnote)
                        .foregroundStyle(DCTheme.inkMuted)
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .frame(minHeight: DCTheme.controlHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(onOpenURL == nil)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("researchPage")
    }
}

extension ResearchPage {
    /// "Read", or why it was not.
    var stateText: String {
        switch outcome {
        case .read:
            return sameAs == nil
                ? String(localized: "Page read", comment: "State of a page of a research: it was read")
                : String(localized: "Same text as another page", comment: "State of a page of a research: a copy of an article that was read elsewhere")
        case .nothing: return String(localized: "Nothing on the question", comment: "State of a page of a research: it was read and says nothing about the question")
        case .failed: break
        }
        switch problem.flatMap(ResearchProblem.init(rawValue:)) {
        case .signIn: return String(localized: "Needs a sign-in", comment: "State of a page of a research that could not be read")
        case .wall: return String(localized: "Asks for a sign-in or consent", comment: "State of a page of a research that could not be read")
        case .notFound: return String(localized: "Page not found", comment: "State of a page of a research that could not be read")
        case .slow: return String(localized: "Took too long", comment: "State of a page of a research that could not be read")
        case .empty: return String(localized: "No text on it", comment: "State of a page of a research that could not be read")
        case .noAnswer: return String(localized: "Could not be read", comment: "State of a page of a research: it opened, but the model gave no notes of it")
        default: return String(localized: "Could not open", comment: "State of a page of a research that could not be read")
        }
    }
}
