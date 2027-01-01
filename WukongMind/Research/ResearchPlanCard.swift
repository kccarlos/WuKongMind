import SwiftUI

/// The plan of a research: what will be searched, how much it may cost, and Start. To change more than taking a search
/// out, the person says so in the chat box: there is no second one here.
struct ResearchPlanCard: View {
    let confirmation: AgentConfirmation
    let plan: ResearchPlan
    let gate: AgentConfirmationGate
    @ScaledMetric(relativeTo: .caption) private var glyphSize: CGFloat = 14

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            AgentCardKicker(behind: gate.waitingBehind) {
                Label {
                    Text("Research plan", comment: "Small line on top of the plan card of a research")
                } icon: {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.system(size: glyphSize, weight: .semibold))
                }
            }
            Text(verbatim: plan.question)
                .font(.headline)
                .foregroundStyle(DCTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("researchQuestion")
            VStack(spacing: 0) {
                ForEach(plan.searches, id: \.self) { search in
                    if search != plan.searches.first { Divider().overlay(DCTheme.hairline) }
                    row(search)
                }
            }
            .padding(.leading, DCTheme.spacingS)
            .background(DCTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
            VStack(alignment: .leading, spacing: DCTheme.spacingXS) {
                Text("Up to \(plan.pages) pages with \(plan.engine)", comment: "Plan card of a research: how many pages it opens at most, and the search engine")
                Text("About \(plan.tokens) tokens on \(plan.model), stops at \(plan.tokenLimit)", comment: "Plan card of a research: what it will use. Placeholders: a number of tokens, the model's name, the limit")
                if ResearchFeature.searchRule == .askEachTime {
                    Text("Each search asks you again first.", comment: "Plan card of a research: before each search goes to the search engine, a card asks")
                }
                Text("Keep WukongMind open. It pauses when you leave.", comment: "Plan card of a research: it goes on only while the app is on screen")
            }
            .font(.footnote)
            .foregroundStyle(DCTheme.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: DCTheme.spacingS) { answers(fullWidth: false) }
                VStack(spacing: DCTheme.spacingS) { answers(fullWidth: true) }
            }
            .disabled(gate.takesTaps != confirmation.id)
        }
        .padding(DCTheme.spacingM)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous)
                .strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("researchPlanCard")
        .onAppear {
            // The run is paused: tell VoiceOver users why.
            AccessibilityNotification.Announcement(confirmation.question).post()
        }
    }

    private func row(_ search: String) -> some View {
        HStack(spacing: DCTheme.spacingS) {
            Text(verbatim: search)
                .font(.subheadline)
                .foregroundStyle(DCTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, DCTheme.spacingS)
                .frame(maxWidth: .infinity, alignment: .leading)
            if plan.searches.count > 1 {
                Button {
                    plan.remove(search)
                } label: {
                    Image(systemName: "xmark")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(DCTheme.inkMuted)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Remove the search \(search)", comment: "VoiceOver: takes one search out of the plan of a research"))
                .accessibilityIdentifier("researchRemoveSearch")
            }
        }
        .frame(minHeight: 44)
    }

    @ViewBuilder
    private func answers(fullWidth: Bool) -> some View {
        Button {
            gate.tap(confirmation.id, .once)
        } label: {
            Text("Start", comment: "Plan card of a research: button that starts it")
        }
        .buttonStyle(DCButtonStyle(role: .primary, fullWidth: fullWidth))
        .accessibilityIdentifier("researchStart")
        Button {
            gate.tap(confirmation.id, .deny)
        } label: {
            Text("Not now", comment: "Plan card of a research: button that leaves it")
        }
        .buttonStyle(DCButtonStyle(role: .secondary, fullWidth: fullWidth))
        .accessibilityIdentifier("researchNotNow")
    }
}
