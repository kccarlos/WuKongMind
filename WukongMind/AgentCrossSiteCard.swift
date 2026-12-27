import SwiftUI

/// The cross-site card (design-cross-site-ask.md, "The ask card"; boards CrossSiteAsk and CrossSiteAskDark): who receives
/// page data and what, with Allow once, Allow for this task on that site (only when a grant can apply) and Don't allow.
/// Stop, the composer's ring, cancels it. The host and the preview are never translated and never links.
struct AgentCrossSiteCard: View {
    let confirmation: AgentConfirmation
    let gate: AgentConfirmationGate
    @ScaledMetric(relativeTo: .caption) private var glyphSize: CGFloat = 14
    private var receiver: String { confirmation.sendsTo ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            AgentCardKicker(behind: gate.waitingBehind) {
                Label {
                    Text("Another site", comment: "Cross-site card kicker above the heading")
                } icon: {
                    Image(systemName: "arrow.up.right.square")
                        .font(.system(size: glyphSize, weight: .semibold))
                }
            }
            Text(confirmation.question)
                .font(.headline)
                .foregroundStyle(DCTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("agentCrossSiteHeading")
            Text(Self.intro(page: confirmation.pageHost, receiver: receiver))
                .font(.footnote)
                .foregroundStyle(DCTheme.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
            if let detail = confirmation.detail, !detail.isEmpty {
                Text(verbatim: detail)
                    .font(.caption.monospaced())
                    .foregroundStyle(DCTheme.inkMuted)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(DCTheme.spacingS)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(DCTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: DCTheme.radiusMd, style: .continuous))
                    .accessibilityIdentifier("agentCrossSitePreview")
            }
            Group {
                Button {
                    gate.tap(confirmation.id, .once)
                } label: {
                    Text("Allow once", comment: "Cross-site card button: let this one send go ahead").frame(maxWidth: .infinity)
                }
                .buttonStyle(DCButtonStyle(role: .primary, fullWidth: true))
                .accessibilityIdentifier("agentCrossSiteOnce")
                if confirmation.offersGrant {
                    Button {
                        gate.tap(confirmation.id, .task)
                    } label: {
                        Text("Allow for this task on \(receiver)", comment: "Cross-site card button: allow sends to this host until the run ends. The placeholder is a host name")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(DCButtonStyle(role: .secondary, fullWidth: true))
                    .accessibilityIdentifier("agentCrossSiteTask")
                }
                Button {
                    gate.tap(confirmation.id, .deny)
                } label: {
                    Text("Don't allow", comment: "Confirmation card button that stops the Agent from going ahead").frame(maxWidth: .infinity)
                }
                .buttonStyle(DCButtonStyle(role: .quiet, fullWidth: true))
                .accessibilityIdentifier("agentCrossSiteDeny")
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
        .accessibilityLabel(Text("Asking first: this sends data to \(receiver)", comment: "VoiceOver label of the cross-site card; the argument is the receiving host"))
        .accessibilityIdentifier("agentCrossSiteCard")
        .onAppear {
            // The run is paused: say why, without moving focus.
            AccessibilityNotification.Announcement(
                String(localized: "This sends data to \(receiver), another site. Allow once, allow for this task, or don't allow.", comment: "VoiceOver announcement when the cross-site card appears; the argument is the receiving host")
            ).post()
        }
    }

    /// The sentence above the preview; the "You are on" half is left out when the receiver is the page's own host.
    static func intro(page: String?, receiver: String) -> String {
        guard let page, page != receiver else {
            return String(localized: "\(receiver) is a different site and will receive:", comment: "Cross-site card line above the preview; the argument is the receiving host")
        }
        return String(localized: "You are on \(page). \(receiver) is a different site and will receive:", comment: "Cross-site card line above the preview; the arguments are the page's host and the receiving host")
    }
}
