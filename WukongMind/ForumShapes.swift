import Foundation

/// Structured thread output carried beside rendered forum text (`design-one-loop.md` "The two shapes").
struct ThreadShape: Codable, Equatable, Sendable {
    struct Post: Codable, Equatable, Sendable {
        var number: Int
        var author: String
        var body: String
        var date: String? = nil
        var score: Int? = nil
        var replyTo: Int? = nil

        enum CodingKeys: String, CodingKey {
            case number, author, body, date, score
            case replyTo = "reply_to"
        }
    }

    var id: String? = nil
    var title: String
    var url: String
    var posts: [Post]
    var totalPosts: Int? = nil

    enum CodingKeys: String, CodingKey {
        case id, title, url, posts
        case totalPosts = "total_posts"
    }
}

/// Structured topic or search list carried beside rendered forum text (`design-one-loop.md` "The two shapes").
struct ListShape: Codable, Equatable, Sendable {
    struct Hit: Codable, Equatable, Sendable {
        var number: Int? = nil
        var author: String? = nil
        var blurb: String? = nil
    }

    struct Item: Codable, Equatable, Sendable {
        var id: String? = nil
        var title: String
        var url: String
        var postsCount: Int? = nil
        var lastActivity: String? = nil
        var excerpt: String? = nil
        var author: String? = nil
        var hits: [Hit]? = nil

        enum CodingKeys: String, CodingKey {
            case id, title, url, excerpt, author, hits
            case postsCount = "posts_count"
            case lastActivity = "last_activity"
        }
    }

    var items: [Item]

    init(items: [Item]) {
        self.items = items
    }

    init(listings: [ForumTopicListing], hits: [ForumSearchHit] = []) {
        let hitsByTopic = Dictionary(grouping: hits, by: \.topic.id)
        self.items = listings.map { listing in
            let mappedHits = hitsByTopic[listing.id].flatMap { topicHits in
                topicHits.isEmpty ? nil : topicHits.map {
                    Hit(number: $0.postNumber, author: Self.nonEmpty($0.username), blurb: Self.nonEmpty($0.blurb))
                }
            }
            return Item(
                id: listing.topicID, title: listing.title, url: listing.url.absoluteString,
                postsCount: listing.postsCount, lastActivity: Self.nonEmpty(listing.lastPostedAt),
                excerpt: Self.nonEmpty(listing.excerpt), author: Self.nonEmpty(listing.author),
                hits: mappedHits
            )
        }
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return trimmed
    }
}

/// Either of the two structured forum tool shapes (`design-one-loop.md` "The two shapes").
enum ForumShape: Codable, Equatable, Sendable {
    case thread(ThreadShape)
    case list(ListShape)

    private enum CodingKeys: String, CodingKey { case thread, list }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if var thread = try container.decodeIfPresent(ThreadShape.self, forKey: .thread) {
            thread.posts = []  // rows saved by earlier versions kept the whole thread
            self = .thread(thread)
        } else {
            self = .list(try container.decode(ListShape.self, forKey: .list))
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .thread(let thread): try container.encode(thread, forKey: .thread)
        case .list(let list): try container.encode(list, forKey: .list)
        }
    }
}
