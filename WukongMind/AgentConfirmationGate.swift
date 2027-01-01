import Combine
import Foundation
import Observation
import SwiftUI

// Confirmations (design-m3.md, "Confirmations"): the run pauses on a card under
// the pending ToolRow until the person taps Allow or Don't allow. Stop cancels
// the card.

/// One question waiting for an answer.
struct AgentConfirmation: Identifiable, Equatable, Sendable {
    let id: UUID
    /// The tool asking, for the audit log.
    var tool: String
    /// Plain text, for example "Read 14 cookies for example.org?".
    var question: String
    /// The full URL, shown in `code` style under the question.
    var detail: String?
    /// Set for a Your step: continue-only, never grantable. The question then names the kind, never a label or value.
    var kind: YourStepKind?
    /// The host a cross-site send goes to; set only on the cross-site card (three answers).
    var sendsTo: String? = nil
    /// The page's host, named on the cross-site card ("You are on ...").
    var pageHost: String? = nil
    /// The page a send or a delete was asked on: another page there makes the request void.
    var pageURL: String? = nil
    /// The cross-site card also offers "Allow for this task on <host>".
    var offersGrant = false
    /// A send or a delete on the page itself, as the app read it there.
    var act: Act?
    /// Set for an `ask_user_step`: the model's own instruction, cleaned. It is the card's heading and the tool row's second
    /// line, but never the audit line (that holds `question`, the kind heading).
    var label: String?
    /// Set for the plan of a research: its own card, where searches can be taken out.
    var research: ResearchPlan?

    /// These cards come up over the page by themselves (`ApprovalCardRise`); the ordinary one waits in the conversation.
    var risesOverPage: Bool { kind != nil || isSend }
    /// Something leaves the page or is deleted there: void with its page.
    var isSend: Bool { sendsTo != nil || act != nil }

    struct Act: Equatable, Sendable {
        let action: ConfirmationTicket.Action
        let facts: ConfirmationFacts
    }
}

extension YourStepKind {
    /// The person fills something in: the card's button says so.
    var isFilledIn: Bool {
        switch self {
        case .password, .code, .payment, .private: true
        case .permission, .prompt, .handover: false
        }
    }

    /// The kind fallback heading (design-your-step.md, "Wording"): the card's heading, and the audit line's text.
    var heading: String {
        switch self {
        case .password: String(localized: "Enter your password", comment: "Your step card heading: the person types their own password on the page")
        case .code: String(localized: "Enter the code", comment: "Your step card heading: the person types a verification code on the page")
        case .payment: String(localized: "Complete the payment", comment: "Your step card heading: the person pays on the page themselves")
        case .permission: String(localized: "Grant the permission", comment: "Your step card heading: the person gives consent or a permission on the page")
        case .prompt: String(localized: "Answer the page's prompt", comment: "Your step card heading: the page asked a question in a prompt dialog")
        case .private: String(localized: "Fill in the private field", comment: "Your step card heading: a private field, such as a card or ID number, is the person's to fill in")
        case .handover: String(localized: "Do this step", comment: "Your step card heading when the Agent hands over a step without a more specific kind")
        }
    }

    /// The tool row's second line while the step waits ("Handed to you" over this).
    var shortName: String {
        switch self {
        case .password: String(localized: "Password", comment: "Tool row second line under Handed to you: a password step")
        case .code: String(localized: "Verification code", comment: "Tool row second line under Handed to you: a verification code step")
        case .payment: String(localized: "Payment", comment: "Tool row second line under Handed to you: a payment step")
        case .permission: String(localized: "Permission", comment: "Tool row second line under Handed to you: a consent or permission step")
        case .prompt: String(localized: "Page prompt", comment: "Tool row second line under Handed to you: a question the page asked in a prompt dialog")
        case .private: String(localized: "Private field", comment: "Tool row second line under Handed to you: a private field the person fills in")
        case .handover: String(localized: "Your step", comment: "Tool row second line under Handed to you: a step the Agent handed over")
        }
    }
}

/// What the person answered. A card without the grant offers only `once` and `deny`.
enum AgentAnswer: Sendable { case once, task, deny }

/// An `@Observable` queue of pending confirmations. The tool awaits `ask`; the
/// person sees `current`, one at a time. Every answer, a tap or any other, ends in `finish`,
/// which lets one through per request.
@MainActor
@Observable
final class AgentConfirmationGate {
    private(set) var pending: [AgentConfirmation] = []
    @ObservationIgnored private var continuations: [UUID: CheckedContinuation<AgentAnswer, Error>] = [:]
    /// Called when a confirmation card is queued so chrome can reveal the waiting state.
    @ObservationIgnored var onAsk: ((AgentConfirmation) -> Void)?
    /// Called with the question and the answer ("allowed", "declined", "continued" for a Your step, "stopped", or
    /// "page changed").
    @ObservationIgnored var onAnswer: ((_ tool: String, _ question: String, _ answer: String) -> Void)?
    /// Called when a send became void because its page changed.
    @ObservationIgnored var onVoid: (() -> Void)?
    /// Whether two addresses are one page; the app adds the place in one topic, which some forums write into the address
    /// while the page is scrolled.
    @ObservationIgnored var isSamePage: (URL, URL) -> Bool = PageContext.samePage
    /// Follows the tab's page for `pageChanged`.
    @ObservationIgnored var pageWatch: AnyCancellable?

    /// The one request on screen: the oldest.
    var current: AgentConfirmation? { pending.first }
    /// How many wait behind it.
    var waitingBehind: Int { max(0, pending.count - 1) }

    /// A card just come up takes no taps for this long: the finger was on its way to something else.
    static let tapGuard = Duration.milliseconds(500)
    /// The card of this request is up / was pushed down unanswered.
    @ObservationIgnored var onCardShown: ((UUID) -> Void)?
    @ObservationIgnored var onCardPushedDown: ((UUID) -> Void)?
    /// A yes was tapped. Return true to answer later with `resolve` (a hold before sending); without this hook, or with
    /// false, the tap answers now. A no is never held.
    @ObservationIgnored var onConfirmTapped: ((UUID, AgentAnswer) -> Bool)?
    /// Called when a request is over, however it ended.
    @ObservationIgnored var onEnded: ((UUID) -> Void)?
    /// Holds a yes to a send or a delete for five seconds, and hears a spoken one.
    var desk: ConfirmationDesk?
    /// Reads the facts of a send or a delete on the page again.
    @ObservationIgnored private(set) var rereads: [UUID: @MainActor () async -> ConfirmationFacts?] = [:]
    /// How the guard waits; tests replace it.
    @ObservationIgnored var sleep: @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    /// The request whose card takes taps now.
    private(set) var takesTaps: UUID?
    @ObservationIgnored private var guardTask: Task<Void, Never>?

    /// The card of `id` is up, from now on for the person to read.
    func cardShown(_ id: UUID) {
        guardTask?.cancel()
        takesTaps = nil
        onCardShown?(id)
        guardTask = Task { [weak self, sleep] in
            guard (try? await sleep(Self.tapGuard)) != nil, !Task.isCancelled else { return }
            self?.takesTaps = id
        }
    }

    /// A tap on the card: counts only for the request on screen, once its guard is over.
    func tap(_ id: UUID, _ answer: AgentAnswer) {
        guard takesTaps == id, current?.id == id else { return }
        if answer != .deny, onConfirmTapped?(id, answer) == true { return }
        finish(id, result: .success(answer))
    }

    /// The page went to `url`: a send asked on another page is void. A Your step stays, as doing it often moves the page.
    func pageChanged(to url: URL?) {
        let void = pending.filter { item in
            guard item.isSend, let asked = item.pageURL.flatMap(URL.init(string:)) else { return false }
            guard let url else { return true }
            return !isSamePage(asked, url)
        }
        guard !void.isEmpty else { return }
        for item in void { finish(item.id, result: .failure(CrossSiteGate.pageChanged)) }
        onVoid?()
    }

    /// Waits for the person. Returns true for Allow, false for Don't allow, and
    /// throws `CancellationError` when the run is stopped first.
    func ask(tool: String, question: String, detail: String? = nil) async throws -> Bool {
        try await enqueue(AgentConfirmation(id: UUID(), tool: tool, question: question, detail: detail)) != .deny
    }

    /// The cross-site card: Allow once, Allow for this task (when `offersGrant`) and Don't allow.
    func askCrossSite(tool: String, receiver: String, pageURL: String, detail: String?, offersGrant: Bool) async throws -> AgentAnswer {
        let question = String(localized: "This sends data to \(receiver)", comment: "Confirmation card: the Agent wants to send page data to another site. The placeholder is its host name")
        return try await enqueue(AgentConfirmation(id: UUID(), tool: tool, question: question, detail: detail, sendsTo: receiver, pageHost: URL(string: pageURL)?.host, pageURL: pageURL, offersGrant: offersGrant))
    }

    /// The card before a page action, in plain words: Allow, Allow for this task on `site` (when given) and Don't allow.
    /// `question` goes to the audit log, so what would be typed or chosen is only in `detail`.
    func askPageAction(tool: String, question: String, detail: String?, site: String?) async throws -> AgentAnswer {
        try await enqueue(AgentConfirmation(id: UUID(), tool: tool, question: question, detail: detail, pageHost: site, offersGrant: site != nil))
    }

    /// A send or a delete on the page. `facts` is what the app read there, never what the model says is there; `reread`
    /// reads them again, nil when they are gone. The person agreed to these facts only: the act must compare them once more.
    /// Asked each time: nothing can be allowed for the whole task.
    func askToAct(tool: String, action: ConfirmationTicket.Action, facts: ConfirmationFacts, pageURL: String, reread: @escaping @MainActor () async -> ConfirmationFacts?) async throws -> AgentAnswer {
        let question = PageActionWords.question(action == .delete ? .delete : .send, facts.target)
        let id = UUID()
        rereads[id] = reread
        defer { rereads[id] = nil }
        return try await enqueue(AgentConfirmation(id: id, tool: tool, question: question, detail: facts.text, pageHost: facts.site, pageURL: pageURL, act: .init(action: action, facts: facts)))
    }

    /// Hands a step to the person: waits for Continue and throws `CancellationError` when the run is stopped first.
    /// There is no Deny and nothing to grant.
    func askToContinue(tool: String, kind: YourStepKind, label: String? = nil) async throws {
        _ = try await enqueue(AgentConfirmation(id: UUID(), tool: tool, question: kind.heading, detail: nil, kind: kind, label: label))
    }

    /// The plan of a research. True for Start; `plan` then holds the searches the person left in.
    func askResearch(_ plan: ResearchPlan) async throws -> Bool {
        let question = String(localized: "Start this research?", comment: "Title of the plan card of a research, in the audit log and for voice")
        return try await enqueue(AgentConfirmation(id: UUID(), tool: ResearchTool.plan, question: question, research: plan)) != .deny
    }

    private func enqueue(_ item: AgentConfirmation) async throws -> AgentAnswer {
        try Task.checkCancellation()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<AgentAnswer, Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                pending.append(item)
                continuations[item.id] = continuation
                onAsk?(item)
            }
        } onCancel: {
            Task { @MainActor in self.finish(item.id, result: .failure(CancellationError())) }
        }
    }

    /// An answer that is not a tap on the card.
    func resolve(_ id: UUID, allow: Bool) {
        // A Your step has no Deny: only Continue resolves it.
        if !allow, pending.first(where: { $0.id == id })?.kind != nil { return }
        finish(id, result: .success(allow ? .once : .deny))
    }

    func resolve(_ id: UUID, answer: AgentAnswer) {
        finish(id, result: .success(answer))
    }

    func cancelAll() {
        for item in pending {
            finish(item.id, result: .failure(CancellationError()))
        }
    }

    private func finish(_ id: UUID, result: Result<AgentAnswer, Error>) {
        guard let continuation = continuations.removeValue(forKey: id),
              let index = pending.firstIndex(where: { $0.id == id })
        else { return }
        let item = pending.remove(at: index)
        onEnded?(id)
        switch result {
        case .success(let answer):
            onAnswer?(item.tool, item.question, item.kind != nil ? "continued" : answer == .once ? "allowed" : answer == .task ? "allowed for this task" : "declined")
        case .failure(let error):
            onAnswer?(item.tool, item.question, error is CancellationError ? "stopped" : "page changed")
        }
        continuation.resume(with: result)
    }
}

/// The confirmation card: the ScriptCard's shell with plain text and two Buttons. A Your step has its own card.
struct AgentConfirmationCard: View {
    let confirmation: AgentConfirmation
    let gate: AgentConfirmationGate

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingM) {
            AgentCardsBehind(count: gate.waitingBehind)
                .frame(maxWidth: .infinity, alignment: .trailing)
            Text(confirmation.question)
                .font(.headline)
                .foregroundStyle(DCTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("agentConfirmationQuestion")
            if let detail = confirmation.detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption.monospaced())
                    .foregroundStyle(DCTheme.inkMuted)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Group {
                // Under each other when they don't fit on one line: no word is broken at any text size.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: DCTheme.spacingS) { answers(fullWidth: false) }
                    VStack(spacing: DCTheme.spacingS) { answers(fullWidth: true) }
                }
                if confirmation.offersGrant, let site = confirmation.pageHost {
                    Button {
                        gate.tap(confirmation.id, .task)
                    } label: {
                        Text("Allow typing, clicks and form submits on \(site) for this task", comment: "Confirmation card button: let the Agent act on this site without asking until the run ends. The placeholder is a host name")
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(DCButtonStyle(role: .quiet, fullWidth: true))
                    // The site's name must never be cut, at any text size.
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("agentConfirmTask")
                }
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
        .accessibilityIdentifier("agentConfirmCard")
        .onAppear {
            // The run is paused: tell VoiceOver users why.
            AccessibilityNotification.Announcement(confirmation.question).post()
        }
    }

    @ViewBuilder
    private func answers(fullWidth: Bool) -> some View {
        Button {
            gate.tap(confirmation.id, .once)
        } label: {
            Text("Allow", comment: "Confirmation card button that lets the Agent go ahead")
        }
        .buttonStyle(DCButtonStyle(role: .primary, fullWidth: fullWidth))
        .accessibilityIdentifier("agentConfirmAllow")
        Button {
            gate.tap(confirmation.id, .deny)
        } label: {
            Text("Don't allow", comment: "Confirmation card button that stops the Agent from going ahead")
        }
        .buttonStyle(DCButtonStyle(role: .secondary, fullWidth: fullWidth))
        .accessibilityIdentifier("agentConfirmDeny")
    }
}

/// The card of one request, by its kind. The conversation and the approval drawer both show this.
struct AgentRequestCard: View {
    let confirmation: AgentConfirmation
    let gate: AgentConfirmationGate

    var body: some View {
        if confirmation.kind != nil {
            AgentYourStepCard(confirmation: confirmation, gate: gate)
        } else if confirmation.act != nil {
            AgentActCard(confirmation: confirmation, gate: gate)
        } else if confirmation.sendsTo != nil {
            AgentCrossSiteCard(confirmation: confirmation, gate: gate)
        } else if let plan = confirmation.research {
            ResearchPlanCard(confirmation: confirmation, plan: plan, gate: gate)
        } else {
            AgentConfirmationCard(confirmation: confirmation, gate: gate)
        }
    }
}

/// The small line on top of a card, with "1 more" in the corner when others wait behind it. At large text sizes the
/// corner goes under the line.
struct AgentCardKicker<Title: View>: View {
    let behind: Int
    @ViewBuilder let title: Title

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DCTheme.spacingS) {
                line.fixedSize()
                Spacer(minLength: 0)
                AgentCardsBehind(count: behind).fixedSize()
            }
            VStack(alignment: .leading, spacing: DCTheme.spacingXS) {
                line
                AgentCardsBehind(count: behind)
            }
        }
    }

    private var line: some View {
        title
            .font(.caption.weight(.semibold))
            .foregroundStyle(DCTheme.goldInk)
            .accessibilityHidden(true)
    }
}

/// "1 more": requests that come after this one. Nothing when there is none.
struct AgentCardsBehind: View {
    let count: Int

    var body: some View {
        if count > 0 {
            Text("\(count) more", comment: "Corner of a card that waits for the person's answer: how many more requests come after this one")
                .font(.caption.weight(.semibold))
                .foregroundStyle(DCTheme.inkMuted)
                .accessibilityIdentifier("agentCardsBehind")
        }
    }
}

/// The Your step card (design-your-step.md, "The screen"; board YourStep.dc.html): a kicker, the heading naming the
/// step, one line of help and one button. No Don't allow and no grant: not doing it is Stop, the composer's ring.
/// The person types in the page's own field, never here.
struct AgentYourStepCard: View {
    let confirmation: AgentConfirmation
    let gate: AgentConfirmationGate
    @ScaledMetric(relativeTo: .caption) private var glyphSize: CGFloat = 14
    /// The model's own words when it handed the step over, else the kind's heading.
    private var heading: String { confirmation.label ?? confirmation.question }

    private var help: Text {
        confirmation.kind?.isFilledIn == true
            ? Text("Do it on the page, then press “Done, continue”. The Agent won't see what you type.", comment: "Your step card help line for a password, code, payment or private field; the quoted words are the button's")
            : Text("Do it on the page, then press Continue. The Agent won't see what you type.", comment: "Your step card help line: the person does the step in the page's own field")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingS) {
            AgentCardKicker(behind: gate.waitingBehind) {
                Label {
                    Text("Your step", comment: "Your step card kicker above the heading")
                } icon: {
                    Image(systemName: "hand.raised")
                        .font(.system(size: glyphSize, weight: .semibold))
                }
            }
            Text(heading)
                .font(.headline)
                .foregroundStyle(DCTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
            if confirmation.kind == .handover {
                // Ours, never the model's: the instruction above is the model's text.
                Text("Do this on the page itself. WukongMind never asks you to type a password, PIN or code anywhere else or to send it to anyone.", comment: "Your step card warning under a step the Agent handed over with its own words")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(DCTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            help
                .font(.footnote)
                .foregroundStyle(DCTheme.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                gate.tap(confirmation.id, .once)
            } label: {
                Group {
                    if confirmation.kind?.isFilledIn == true {
                        Text("Done, continue", comment: "Your step card button for a password, code, payment or private field: the person filled it in on the page, the Agent resumes")
                    } else {
                        Text("Continue", comment: "Your step card button: the person did the step, the Agent resumes")
                    }
                }
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(DCButtonStyle(role: .primary, fullWidth: true))
            .accessibilityHint(Text("Resumes the Agent", comment: "VoiceOver hint for the Your step Continue button"))
            .accessibilityIdentifier("agentYourStepContinue")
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
        .accessibilityLabel(Text("Your step: \(heading)", comment: "VoiceOver label of the Your step card; the argument is the step's heading"))
        .accessibilityIdentifier("agentYourStepCard")
        .onAppear {
            // The run is paused: say why, without moving focus (the person is about to explore the page).
            AccessibilityNotification.Announcement(
                String(localized: "Your step. \(heading). Press Continue when you are done.", comment: "VoiceOver announcement when a Your step card appears; the argument is the step's heading")
            ).post()
        }
    }
}
