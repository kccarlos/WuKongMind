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
    /// The cross-site card also offers "Allow for this task on <host>".
    var offersGrant = false
}

extension YourStepKind {
    /// The kind fallback heading (design-your-step.md, "Wording"). Strings and translations come with the card task.
    var heading: String {
        switch self {
        case .password: "Enter your password"
        case .code: "Enter the code"
        case .payment: "Complete the payment"
        case .permission: "Grant the permission"
        case .prompt: "Answer the page's prompt"
        case .private: "Fill in the private field"
        case .handover: "Do this step"
        }
    }
}

/// What the person answered. A card without the grant offers only `once` and `deny`.
enum AgentAnswer: Sendable { case once, task, deny }

/// An `@Observable` queue of pending confirmations. The tool awaits `ask`; the
/// transcript renders `pending`.
@MainActor
@Observable
final class AgentConfirmationGate {
    private(set) var pending: [AgentConfirmation] = []
    @ObservationIgnored private var continuations: [UUID: CheckedContinuation<AgentAnswer, Error>] = [:]
    /// Called when a confirmation card is queued so chrome can reveal the waiting state.
    @ObservationIgnored var onAsk: ((AgentConfirmation) -> Void)?
    /// Called with the question and the answer ("allowed", "declined", "continued" for a Your step, or "stopped").
    @ObservationIgnored var onAnswer: ((_ tool: String, _ question: String, _ answer: String) -> Void)?

    /// Waits for the person. Returns true for Allow, false for Don't allow, and
    /// throws `CancellationError` when the run is stopped first.
    func ask(tool: String, question: String, detail: String? = nil) async throws -> Bool {
        try await enqueue(AgentConfirmation(id: UUID(), tool: tool, question: question, detail: detail)) != .deny
    }

    /// The cross-site card: Allow once, Allow for this task (when `offersGrant`) and Don't allow.
    func askCrossSite(tool: String, receiver: String, detail: String?, offersGrant: Bool) async throws -> AgentAnswer {
        let question = String(localized: "This sends data to \(receiver)", comment: "Confirmation card: the Agent wants to send page data to another site. The placeholder is its host name")
        return try await enqueue(AgentConfirmation(id: UUID(), tool: tool, question: question, detail: detail, sendsTo: receiver, offersGrant: offersGrant))
    }

    /// Hands a step to the person: waits for Continue and throws `CancellationError` when the run is stopped first.
    /// There is no Deny and nothing to grant.
    func askToContinue(tool: String, kind: YourStepKind) async throws {
        _ = try await enqueue(AgentConfirmation(id: UUID(), tool: tool, question: kind.heading, detail: nil, kind: kind))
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
        switch result {
        case .success(let answer):
            onAnswer?(item.tool, item.question, item.kind != nil ? "continued" : answer == .once ? "allowed" : answer == .task ? "allowed for this task" : "declined")
        case .failure:
            onAnswer?(item.tool, item.question, "stopped")
        }
        continuation.resume(with: result)
    }
}

/// The confirmation card: the ScriptCard's shell with plain text and two Buttons.
struct AgentConfirmationCard: View {
    let confirmation: AgentConfirmation
    let gate: AgentConfirmationGate

    var body: some View {
        VStack(alignment: .leading, spacing: DCTheme.spacingM) {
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
            (confirmation.offersGrant ? AnyLayout(VStackLayout(alignment: .leading, spacing: DCTheme.spacingS)) : AnyLayout(HStackLayout(spacing: DCTheme.spacingS))) {
                if confirmation.kind != nil {
                    Button {
                        gate.resolve(confirmation.id, allow: true)
                    } label: {
                        Text("Continue", comment: "Your step card button: the person did the step, the Agent resumes")
                    }
                    .buttonStyle(DCButtonStyle(role: .primary))
                    .accessibilityIdentifier("agentYourStepContinue")
                } else {
                    Button {
                        gate.resolve(confirmation.id, allow: true)
                    } label: {
                        if confirmation.sendsTo == nil {
                            Text("Allow", comment: "Confirmation card button that lets the Agent go ahead")
                        } else {
                            Text("Allow once", comment: "Cross-site card button: let this one send go ahead")
                        }
                    }
                    .buttonStyle(DCButtonStyle(role: .primary))
                    .accessibilityIdentifier("agentConfirmAllow")
                    if confirmation.offersGrant, let host = confirmation.sendsTo {
                        Button {
                            gate.resolve(confirmation.id, answer: .task)
                        } label: {
                            Text("Allow for this task on \(host)", comment: "Cross-site card button: allow sends to this host until the run ends. The placeholder is a host name")
                        }
                        .buttonStyle(DCButtonStyle(role: .secondary))
                        .accessibilityIdentifier("agentCrossSiteTask")
                    }
                    Button {
                        gate.resolve(confirmation.id, allow: false)
                    } label: {
                        Text("Don't allow", comment: "Confirmation card button that stops the Agent from going ahead")
                    }
                    .buttonStyle(DCButtonStyle(role: .secondary))
                    .accessibilityIdentifier("agentConfirmDeny")
                }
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
        .accessibilityIdentifier("agentConfirmCard")
        .onAppear {
            // The run is paused: tell VoiceOver users why.
            AccessibilityNotification.Announcement(confirmation.question).post()
        }
    }
}
