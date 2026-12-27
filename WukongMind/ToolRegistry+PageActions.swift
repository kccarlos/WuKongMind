import Foundation

/// The extension's page actions as tools. Names, texts and parameters are the extension's
/// (Extension/src/shared/tools/tool-definitions.ts), without the clauses on tools the app does not have;
/// docs/wukongmind/page-action-cases.json holds them for the tests of both sides.
extension ToolRegistry {
    static let refParameter = ToolParameterSchema(
        name: "ref",
        type: .integer,
        description: "The number in [ref] from your latest read_page mode 'interactive' output.",
        minimum: 1
    )

    /// A read: it changes nothing and sends nothing, so it asks nothing.
    static func makeScrollTool(bridge: AgentPageDriving) -> AgentTool {
        var container = refParameter
        container.description = "Optional: a scrolling container. \(refParameter.description) Leave out to scroll the page."
        return AgentTool(
            definition: AgentToolDefinition(
                name: "scroll",
                description: """
                Scroll the page, or a scrolling container by its ref from read_page mode 'interactive' (lines marked 'scrolls:'; \
                a ref inside one scrolls that container). It waits up to 1 s for content the scroll loads. The receipt says how far \
                it moved, what is above and below, whether the end was reached and whether new content appeared: on lazy-loading \
                lists, repeat until the end is reached with no new content, then read the page.
                """,
                parameters: [
                    ToolParameterSchema(name: "direction", type: .string, description: "down or up.", enumValues: ["down", "up"]),
                    ToolParameterSchema(
                        name: "amount",
                        type: .string,
                        description: "page (most of a screen, the default), half, or to_end / to_top (all the way, whatever direction says).",
                        enumValues: ["page", "half", "to_end", "to_top"]
                    ),
                    container
                ],
                required: ["direction"]
            ),
            summarizeArguments: { args in
                [args["direction"]?.stringValue, args["amount"]?.stringValue, args["ref"]?.strictIntValue.map { "[\($0)]" }]
                    .compactMap { $0 }.joined(separator: " · ")
            },
            execute: { try await runPageAction("scroll", arguments: $0, bridge: bridge) }
        )
    }

    /// The extension's `click`, `type` and `select_option`. `act` judges, asks and runs them; `execute` is never reached.
    static func pageActionTools() -> [AgentTool] {
        func tool(_ definition: AgentToolDefinition) -> AgentTool {
            AgentTool(
                definition: definition,
                // Never what is typed or chosen: it may be private, and this line is kept.
                summarizeArguments: { args in
                    [args["ref"]?.strictIntValue.map { "[\($0)]" }, args["submit"] == .bool(true) ? "Enter" : nil].compactMap { $0 }.joined(separator: " · ")
                },
                execute: { _ in ToolExecutionOutput(content: "Error: \(definition.name) can't run without asking.", summary: "Not run", isError: true) }
            )
        }
        return [
            tool(AgentToolDefinition(name: "click", description: """
            Click an element by its ref from read_page mode 'interactive'. It first checks that the element is still on the page, \
            visible, enabled, not covered and not moving; a failed check is an error naming it and nothing is clicked. The receipt says \
            whether the click was dispatched, whether the page reacted (DOM change, focus or navigation) and, with expect, whether the \
            expected result was reached. A stale or unknown ref fails: read the page again.
            """, parameters: [
                refParameter,
                ToolParameterSchema(name: "expect", type: .object, description: "Optional result to check after the click.", properties: [
                    ToolParameterSchema(name: "url_contains", type: .string, description: "Text the page URL should contain afterwards.", minLength: 1),
                    ToolParameterSchema(name: "text_appears", type: .string, description: "Visible text that should appear on the page.", minLength: 1),
                    ToolParameterSchema(name: "element_gone", type: .boolean, description: "True when the clicked element should disappear.")
                ])
            ], required: ["ref"])),
            tool(AgentToolDefinition(name: "type", description: """
            Type text into a text field or editable area by its ref from read_page mode 'interactive', with the same checks as click \
            (and not read-only). Adds to what the field holds unless clear is true; submit presses Enter afterwards. The receipt says \
            whether the value read back matches; it never repeats the text. Password, code, card and other private fields, and sign-in, \
            checkout and consent pages, are the user's step.
            """, parameters: [
                refParameter,
                ToolParameterSchema(name: "text", type: .string, description: "The text to type."),
                ToolParameterSchema(name: "clear", type: .boolean, description: "Replace what the field holds instead of adding to it."),
                ToolParameterSchema(name: "submit", type: .boolean, description: "Press Enter after typing (submits a search or form).")
            ], required: ["ref", "text"])),
            tool(AgentToolDefinition(name: "select_option", description: """
            Choose an option in a dropdown (<select>) or an ARIA listbox by its ref from read_page mode 'interactive' (the select, the \
            listbox or one of its options), with the same checks as click. option is the option's visible text or its value (each exact, \
            then ignoring case and spacing). The receipt says which option was chosen and whether the page reacted; an unknown option \
            lists the available ones. Card expiry, security-question and other private selects, and checkout, consent and sign-in pages \
            or forms, are the user's step.
            """, parameters: [
                refParameter,
                ToolParameterSchema(name: "option", type: .string, description: "The option's visible text, or its value.")
            ], required: ["option", "ref"]))
        ]
    }

    static func runPageAction(
        _ action: String, arguments: [String: JSONValue], bridge: AgentPageDriving
    ) async throws -> ToolExecutionOutput {
        output(of: try await bridge.pageAction(action, arguments: arguments))
    }

    static func output(of reply: PageActionReply) -> ToolExecutionOutput {
        var content = reply.content
        if !reply.openedTabs.isEmpty { content += "\nOpened background tab: \(reply.openedTabs.map(\.id).joined(separator: ", "))" }
        return ToolExecutionOutput(
            content: content, summary: reply.summary, isError: reply.isError == true,
            openedTabID: reply.openedTabs.last?.id,
            touchedURLs: ([reply.url] + reply.openedTabs.map(\.url)).compactMap { $0 }.filter { !$0.isEmpty }
        )
    }

    /// `click`, `type` or `select_option`: judged on the element and the live page first, then handed over, asked about, or
    /// run. The model's arguments decide none of that, and no argument can say that the person agreed.
    func act(_ tool: String, arguments: [String: JSONValue], started: ContinuousClock.Instant) async throws -> ToolDispatchResult {
        let summary = argumentSummary(for: tool, arguments: arguments)
        let kept = JSONValue.encodeCompactJSON(AgentModelToolCall(id: "", name: tool, arguments: arguments).withheld.arguments)
        func result(_ output: ToolExecutionOutput) async -> ToolDispatchResult {
            await makeResult(
                toolName: tool, argumentSummary: summary, argumentsJSON: kept, rawOutput: output.content, summary: output.summary,
                isError: output.isError, duration: Self.secondsElapsed(since: started), notes: output.notes,
                openedTabID: output.openedTabID, touchedURLs: output.touchedURLs
            )
        }
        guard let pageActions else {
            return await result(ToolExecutionOutput(content: "Error: \(tool) can't run without asking.", summary: "Not run", isError: true))
        }
        switch try await pageActions.run(tool, arguments: arguments) {
        case .done(let output):
            return await result(output)
        case .declined:
            return await result(ToolExecutionOutput(content: Self.declinedMessage, summary: "Declined", isError: true))
        case .handedOver(let kind):
            return await makeResult(
                toolName: tool, argumentSummary: kind.heading, argumentsJSON: "{}", rawOutput: "", summary: "You did this step",
                isError: false, duration: Self.secondsElapsed(since: started), notes: [.yourStepDone], handedOver: true
            )
        }
    }
}

/// What stands between a model's `click`, `type` or `select_option` and the page: the rules of the extension's
/// `ToolRegistry.dispatch`. The page script judges the element with the extension's own code (action-class.ts).
struct PageActionGate: Sendable {
    static let tools: Set<String> = ["click", "type", "select_option"]
    /// What the model gets for a history placeholder it sends back as text: the extension's WITHHELD_PLACEHOLDER_MESSAGE.
    static let withheldMessage = "Error: That is a placeholder from the history: the earlier text is not available to you. Ask the user for it, or read it from the page."

    static let pressSendMessage = "Error: Enter here would send the message. Nothing was typed. Type it with submit left out, then click the send button: the user confirms the send there."

    enum Outcome: Sendable {
        case done(ToolExecutionOutput)
        case declined
        case handedOver(YourStepKind)
    }

    var bridge: AgentPageDriving
    var confirmations: AgentConfirmationGate
    /// "Ask before changes". Off, an action that stays on the page's site runs unasked, as in the extension's Auto.
    var confirmBeforeWrites: Bool
    var state: @MainActor @Sendable () -> AgentRunCrossSiteState?

    func run(_ tool: String, arguments: [String: JSONValue]) async throws -> Outcome {
        let text = AgentModelToolCall.privateArguments[tool].flatMap { arguments[$0]?.stringValue }
        if text?.contains(AgentModelToolCall.withheldPlaceholder) == true {
            return .done(ToolExecutionOutput(content: Self.withheldMessage, summary: "Withheld text not typed", isError: true))
        }
        // Without the run's state nothing is known about what was read before: it counts as read beyond the page.
        let run = await MainActor.run { state() }
        let page = await bridge.currentPageMetadata().url
        let reply = try await bridge.pageAction("judge", arguments: arguments.merging([
            "act": .string(tool), "readBeyondPage": .bool(run?.readBeyondPage(pageURL: page) ?? true)
        ]) { $1 })
        guard let judgement = reply.judgement else { return .done(ToolRegistry.output(of: reply)) }

        // An unknown kind is still the person's step.
        if let step = judgement.step { return try await handOver(tool, YourStepKind(rawValue: step) ?? .handover, judgement) }
        // Unasked only with "Ask before changes" off; then a send or a delete is an action like any other.
        let sends = judgement.leaves || confirmBeforeWrites ? judgement.sends : nil
        if let sends {
            // Enter goes through the page's own code, where the facts can't be compared in the same turn as the send.
            guard tool == "click" else {
                return .done(ToolExecutionOutput(content: Self.pressSendMessage, summary: "Not typed", isError: true))
            }
            guard let facts = reply.facts.flatMap(ConfirmationFacts.init), let ref = arguments["ref"]?.strictIntValue else {
                // Nobody can agree to what the app can't show.
                return try await handOver(tool, .handover, judgement)
            }
            // Either way held for five seconds; on this site the page is read again there. The click below compares once more in its own turn.
            let answer = judgement.leaves
                ? try await askCrossSite(tool, judgement, detail: [PageActionWords.question(sends, facts.target), facts.text], offersGrant: false)
                : try await confirmations.askToAct(tool: tool, action: sends == .delete ? .delete : .send, facts: facts, pageURL: judgement.pageUrl) { [bridge] in
                    (try? await bridge.sendFacts(ref: Int(ref))).flatMap(ConfirmationFacts.init)
                }
            guard answer != .deny else { return .declined }
        } else {
            guard try await isAllowed(tool, judgement, text: text, run: run) else { return .declined }
        }

        // The page checks the element, its site and these rules once more, in the same turn as the action.
        let receipt = try await bridge.pageAction(tool, arguments: arguments.merging([
            "target": .string(judgement.target), "pageUrl": .string(judgement.pageUrl)
        ]) { $1 }, expecting: sends == nil ? nil : reply.facts)
        return .done(ToolRegistry.output(of: receipt))
    }

    private func handOver(_ tool: String, _ kind: YourStepKind, _ judgement: PageActionJudgement) async throws -> Outcome {
        do {
            try await confirmations.askToContinue(tool: tool, kind: kind, label: PageActionWords.step(tool, judgement.label))
        } catch is CancellationError {
            throw YourStepStopped(kind: kind)
        }
        return .handedOver(kind)
    }

    /// Asks when the rules say so. A grant covers clicks, typing and choices on one site until the run ends; one given over
    /// https never covers plain http.
    private func isAllowed(_ tool: String, _ judgement: PageActionJudgement, text: String?, run: AgentRunCrossSiteState?) async throws -> Bool {
        guard judgement.leaves || confirmBeforeWrites else { return true }
        let site = run == nil ? "" : judgement.grantSite
        func key(_ plaintext: Bool) -> String { "page|\(site)|\(plaintext ? "http" : "https")" }
        if let run, !site.isEmpty, run.isAllowed(key(true)) || (!judgement.plaintext && run.isAllowed(key(false))) { return true }

        let question = PageActionWords.question(tool, judgement.label)
        let answer = judgement.leaves
            ? try await askCrossSite(tool, judgement, detail: [question, text ?? ""], offersGrant: !site.isEmpty)
            : try await confirmations.askPageAction(tool: tool, question: question, detail: text, site: site.isEmpty ? nil : site)
        if answer == .task { run?.allow(key(judgement.plaintext)) }
        return answer != .deny
    }

    private func askCrossSite(_ tool: String, _ judgement: PageActionJudgement, detail: [String], offersGrant: Bool) async throws -> AgentAnswer {
        let receiver = judgement.receivers.count > 1
            ? String(localized: "several sites", comment: "Cross-site card: the receiver when the call names two or more hosts")
            : judgement.receivers.first ?? String(localized: "another site", comment: "Cross-site card: the receiver when the host is not known")
        return try await confirmations.askCrossSite(
            tool: tool, receiver: receiver, pageURL: judgement.pageUrl,
            detail: detail.filter { !$0.isEmpty }.joined(separator: "\n"), offersGrant: offersGrant
        )
    }
}

/// The plain words for an action on an element: the extension's action-label.ts. Names are page text, shown as text only.
enum PageActionWords {
    /// A send or a delete, with the receiver or the thing deleted as the page has it.
    static func question(_ sends: PageActionJudgement.Sends, _ target: String) -> String {
        switch sends {
        case .send: String(localized: "Send to \(target)?", comment: "Heading of the card before the Agent presses Send on a page. The placeholder is the receiver")
        case .delete: String(localized: "Delete \(target)?", comment: "Heading of the card before the Agent deletes something on a page. The placeholder is what is deleted")
        }
    }

    static func question(_ tool: String, _ label: PageActionJudgement.Label) -> String {
        let element = named(label)
        return switch tool {
        case "type": String(localized: "Type into \(element)?", comment: "Confirmation card: the Agent wants to type into a field. The placeholder is the field, for example “Full name” or: the text field")
        case "select_option": String(localized: "Choose an option in \(element)?", comment: "Confirmation card: the Agent wants to choose in a menu. The placeholder is the menu, for example “Country” or: the menu")
        default: String(localized: "Click \(element)?", comment: "Confirmation card: the Agent wants to click an element. The placeholder is the element, for example “Show more” or: the button")
        }
    }

    /// The Your step card's heading, in the element's own words; nil when it has none, and the card then names the kind.
    static func step(_ tool: String, _ label: PageActionJudgement.Label) -> String? {
        guard let name = label.name.flatMap({ YourStepLabel.clean($0, limit: YourStepLabel.linkMaxChars) }) else { return nil }
        return switch tool {
        case "type": String(localized: "Enter “\(name)”", comment: "Your step card heading: the person fills in this field on the page. The placeholder is the field's own label")
        case "select_option": String(localized: "Choose “\(name)”", comment: "Your step card heading: the person chooses in this menu on the page. The placeholder is the menu's own label")
        default: String(localized: "Press “\(name)”", comment: "Your step card heading: the person presses this button on the page. The placeholder is the button's own words")
        }
    }

    private static func named(_ label: PageActionJudgement.Label) -> String {
        let role = word(label.role)
        guard let name = label.name else { return role }
        if label.unseen == true {
            return String(localized: "\(role) the page calls “\(name)” (nothing visible)", comment: "Confirmation card: an element without visible words. The arguments are its kind, for example: the button, and the name in the page's code")
        }
        if let alias = label.alias {
            return String(localized: "“\(name)” (labelled “\(alias)”)", comment: "Confirmation card: an element whose visible words differ from the name in the page's code. The arguments are the words and the name")
        }
        return String(localized: "“\(name)”", comment: "Confirmation card: an element's visible words, in quotes")
    }

    private static func word(_ role: String) -> String {
        switch role {
        case "button": String(localized: "the button", comment: "Confirmation card: an element without a name")
        case "link": String(localized: "the link", comment: "Confirmation card: an element without a name")
        case "textbox": String(localized: "the text field", comment: "Confirmation card: an element without a name")
        case "checkbox": String(localized: "the checkbox", comment: "Confirmation card: an element without a name")
        case "radio": String(localized: "the option button", comment: "Confirmation card: a radio button without a name")
        case "combobox": String(localized: "the menu", comment: "Confirmation card: a dropdown without a name")
        default: String(localized: "the page element", comment: "Confirmation card: an element without a name")
        }
    }
}
