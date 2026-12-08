import Foundation
import WebKit

/// What a site can hold, in the three groups a person understands.
/// Cookies sign you in, site storage is data the site keeps, cache is saved copies of pages.
enum WebsiteDataKind: CaseIterable, Hashable {
    case cookies, siteStorage, cache

    /// The WebKit types this kind stands for.
    var webKitTypes: Set<String> {
        switch self {
        case .cookies:
            [WKWebsiteDataTypeCookies]
        case .siteStorage:
            // Everything WebKit stores that is neither a cookie nor cache, so removing a site leaves nothing behind.
            WKWebsiteDataStore.allWebsiteDataTypes()
                .subtracting([WKWebsiteDataTypeCookies, WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache])
        case .cache:
            [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]
        }
    }

    static func webKitTypes(for kinds: Set<WebsiteDataKind>) -> Set<String> {
        kinds.reduce(into: Set<String>()) { $0.formUnion($1.webKitTypes) }
    }
}

/// One row of website data: a site name and the kinds it holds. WebKit reports no sizes or counts.
struct WebsiteDataSite: Identifiable, Equatable {
    let name: String
    let kinds: Set<WebsiteDataKind>
    var id: String { name }

    init(name: String, kinds: Set<WebsiteDataKind>) {
        self.name = name
        self.kinds = kinds
    }

    init(name: String, webKitTypes: Set<String>) {
        self.init(name: name, kinds: Set(WebsiteDataKind.allCases.filter { !$0.webKitTypes.isDisjoint(with: webKitTypes) }))
    }
}

/// Reads and removes what websites stored. Created only when a screen needs it.
@MainActor
protocol WebsiteDataClient {
    /// Every site that holds data of some kind, sorted A to Z.
    func records() async throws -> [WebsiteDataSite]
    /// Removes the given kinds for these sites.
    func remove(records: [WebsiteDataSite], kinds: Set<WebsiteDataKind>) async
    /// Removes the given kinds for every site, for data modified since the date.
    func remove(kinds: Set<WebsiteDataKind>, since date: Date) async
}

@MainActor
struct LiveWebsiteDataClient: WebsiteDataClient {
    let store: WKWebsiteDataStore

    func records() async throws -> [WebsiteDataSite] {
        let records = await store.dataRecords(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes())
        return records
            .map { WebsiteDataSite(name: $0.displayName, webKitTypes: $0.dataTypes) }
            .filter { !$0.kinds.isEmpty }
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    func remove(records: [WebsiteDataSite], kinds: Set<WebsiteDataKind>) async {
        let types = WebsiteDataKind.webKitTypes(for: kinds)
        let names = Set(records.map(\.name))
        guard !types.isEmpty, !names.isEmpty else { return }
        let matches = await store.dataRecords(ofTypes: types).filter { names.contains($0.displayName) }
        await store.removeData(ofTypes: types, for: matches)
    }

    func remove(kinds: Set<WebsiteDataKind>, since date: Date) async {
        let types = WebsiteDataKind.webKitTypes(for: kinds)
        guard !types.isEmpty else { return }
        await store.removeData(ofTypes: types, modifiedSince: date)
    }
}
