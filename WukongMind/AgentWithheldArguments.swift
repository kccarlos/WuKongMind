import Foundation

// What the model types or chooses for the person may be private, and history, records, the audit log and exports are kept.
// They hold its length only, as in the extension (withheldArguments in agent-loop.ts). The model is told so in its prompt.

extension AgentModelToolCall {
    /// The argument that may hold the person's private words, by tool: the extension's PRIVATE_ARGUMENTS.
    static let privateArguments = ["type": "text", "select_option": "option"]
    static var withheldPlaceholder: Regex<Substring> { #/\[withheld(?:: \d+ chars)?\]/# }

    /// The call as it is kept and shown: what was typed or chosen is only its length. The real call goes to the page once.
    var withheld: AgentModelToolCall {
        guard let key = Self.privateArguments[name] else { return self }
        var kept = self
        if rawArgumentsJSON != nil { kept.rawArgumentsJSON = #"{"\#(key)":"[withheld]"}"# }
        if let value = arguments[key] {
            kept.arguments[key] = .string(value.stringValue.map { "[withheld: \($0.count) chars]" } ?? "[withheld]")
        }
        return kept
    }
}

enum WithheldArguments {
    /// A provider's raw answer for the task record, without what a call in it types or chooses. Providers name a call's
    /// arguments `input`, `args` or `arguments`, the last as JSON in a string. An answer that holds such a call but can't be
    /// read as JSON is left out whole.
    static func inResponse(_ body: String) -> String {
        guard body.contains(#/"name"\s*:\s*"(?:type|select_option)"/#) else { return body }
        guard let data = body.data(using: .utf8), let json = try? JSONDecoder().decode(JSONValue.self, from: data) else {
            return "[withheld: \(body.count) chars]"
        }
        let kept = without(json)
        guard kept != json, let encoded = try? JSONEncoder().encode(kept) else { return body }
        return String(decoding: encoded, as: UTF8.self)
    }

    private static func without(_ value: JSONValue) -> JSONValue {
        switch value {
        case .array(let items): return .array(items.map(without))
        case .object(var fields):
            if case .string(let name)? = fields["name"], AgentModelToolCall.privateArguments[name] != nil {
                for key in ["input", "args", "arguments"] {
                    switch fields[key] {
                    case .object(let arguments)?:
                        fields[key] = .object(AgentModelToolCall(id: "", name: name, arguments: arguments).withheld.arguments)
                    case .string(let raw)?:
                        let call = AgentModelToolCall(id: "", name: name, arguments: (try? JSONValue.parseObjectJSON(raw)) ?? [:], rawArgumentsJSON: raw)
                        fields[key] = .string(call.arguments.isEmpty ? call.withheld.rawArgumentsJSON ?? "" : JSONValue.encodeCompactJSON(call.withheld.arguments))
                    default: break
                    }
                }
            }
            return .object(fields.mapValues(without))
        default: return value
        }
    }
}
