import SwiftUI

/// The card of a send or a delete on the page (docs/wukongmind/design-spoken-confirmation.md): the whole site name, who
/// gets it or what goes, and every character, as the app read them there. Names and text are never translated and never links.
struct AgentActCard: View {
    let confirmation: AgentConfirmation
    let gate: AgentConfirmationGate
    @ScaledMetric(relativeTo: .caption) private var glyphSize: CGFloat = 14

    private var isDelete: Bool { confirmation.act?.action == .delete }

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            AgentCardKicker(behind: gate.waitingBehind) {
                Label {
                    if isDelete {
                        Text("Delete", comment: "Card button: let the Agent delete this on the page")
                    } else {
                        Text("Send", comment: "Card button: let the Agent press Send on the page")
                    }
                } icon: {
                    Image(systemName: isDelete ? "trash" : "paperplane")
                        .font(.system(size: glyphSize, weight: .semibold))
                }
            }
            Text(confirmation.question)
                .font(.headline)
                .foregroundStyle(DCTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("agentActHeading")
            // Never cut short: the whole host is what tells two sites apart.
            Text(verbatim: confirmation.pageHost ?? "")
                .font(.footnote)
                .foregroundStyle(DCTheme.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("agentActSite")
            Text(verbatim: confirmation.detail ?? "")
                .font(.body)
                .foregroundStyle(DCTheme.ink)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(DCTheme.spacingS)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(DCTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
                .accessibilityIdentifier("agentActText")
            AgentAnswerArea(confirmation: confirmation, gate: gate) {
                Button {
                    gate.tap(confirmation.id, .once)
                } label: {
                    Group {
                        if isDelete {
                            Text("Delete", comment: "Card button: let the Agent delete this on the page")
                        } else {
                            Text("Send", comment: "Card button: let the Agent press Send on the page")
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(DCButtonStyle(role: .primary, fullWidth: true))
                .accessibilityIdentifier("agentActYes")
                Button {
                    gate.tap(confirmation.id, .deny)
                } label: {
                    Text("Don't allow", comment: "Confirmation card button that stops the Agent from going ahead").frame(maxWidth: .infinity)
                }
                .buttonStyle(DCButtonStyle(role: .quiet, fullWidth: true))
                .accessibilityIdentifier("agentActNo")
            }
        }
        .padding(DCTheme.spacingM)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DCTheme.surface, in: RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DCTheme.radiusLg, style: .continuous)
                .strokeBorder(DCTheme.hairline, lineWidth: DCTheme.hairlineWidth)
        }
        .accessibilityElement(children: .contain)
    }
}

/// The card's answers; after a yes, the one button that takes it back until it is done.
struct AgentAnswerArea<Answers: View>: View {
    let confirmation: AgentConfirmation
    let gate: AgentConfirmationGate
    @ViewBuilder let answers: Answers

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) { content }
            .onDisappear { gate.desk?.cardGone(confirmation.id) }
    }

    @ViewBuilder private var content: some View {
        let run = gate.desk?.run(for: confirmation.id)
        if let run, run.phase.isAnswered || run.isOver {
            VStack(alignment: .leading, spacing: DCTheme.spacingS) {
                Text(verbatim: ConfirmationDesk.holding(run.ticket.action))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(DCTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("agentHolding")
                Button {
                    gate.desk?.holdBack()
                } label: {
                    Text("Hold back", comment: "Card button in the five seconds before a send or a delete the user agreed to: stops it").frame(maxWidth: .infinity)
                }
                .buttonStyle(DCButtonStyle(role: .primary, fullWidth: true))
                .accessibilityIdentifier("agentHoldBack")
            }
            .background { ScrolledIntoView() }
        } else {
            if let run, let hint = ConfirmationDesk.hint(for: run) {
                Text(verbatim: hint)
                    .font(.footnote)
                    .foregroundStyle(DCTheme.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("agentAnswerHint")
            }
            Group { answers }
                .disabled(gate.takesTaps != confirmation.id)
        }
    }
}

/// Scrolls to itself when it comes up. A long text or large type leaves the card's end below the edge, and the one button
/// that takes a yes back must not have to be looked for in five seconds.
private struct ScrolledIntoView: UIViewRepresentable {
    func makeUIView(context: Context) -> Marker {
        let view = Marker()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: Marker, context: Context) {}

    final class Marker: UIView {
        override func layoutSubviews() {
            super.layoutSubviews()
            // After the pass that also gives the card its new height.
            DispatchQueue.main.async { [weak self] in self?.reveal() }
        }

        private func reveal() {
            guard window != nil else { return }
            var view = superview
            while let next = view, !(next is UIScrollView) { view = next.superview }
            guard let scroll = view as? UIScrollView else { return }
            scroll.layoutIfNeeded()
            scroll.scrollRectToVisible(convert(bounds, to: scroll).insetBy(dx: 0, dy: -DCTheme.spacingM), animated: false)
        }
    }
}
