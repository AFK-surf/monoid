import Foundation

// Shared by the app, the widget and ActivityKit pushes. Only the app knows what a route opens.
struct ChatActivity: Codable, Hashable {
    let scheme: String
    let group: String

    enum Phase: String, Codable, CaseIterable {
        case approval, reply, attention, failed, running, unavailable, done

        var priority: Int {
            switch self {
            case .approval: 0
            case .reply: 1
            case .attention: 2
            case .failed: 3
            case .running: 4
            case .unavailable: 5
            case .done: 6
            }
        }

        var terminal: Bool { self == .failed || self == .done }
    }

    struct Row: Codable, Hashable, Identifiable {
        let id: String
        let number: Int
        var phase: Phase
        var since: Int64
        var title: String?

        func precedes(_ other: Row) -> Bool {
            if phase != other.phase { return phase.priority < other.phase.priority }
            if since != other.since { return since < other.since }
            return number < other.number
        }
    }

    struct ContentState: Codable, Hashable {
        var rows: [Row]
        // The revision of the device selection reflected in a server snapshot, absent for local renders.
        var version: Int64?

        // Never infer success from a lost connection. A failed chat stays visible beside ongoing work.
        var finished: Bool { !rows.isEmpty && rows.allSatisfy { $0.phase.terminal } }

        var visible: [Row] {
            let sorted = rows.sorted { $0.precedes($1) }
            return finished ? sorted : sorted.filter { $0.phase != .done }
        }

        func displayed(stale: Bool) -> [Row] {
            if !stale || finished { return visible }
            return visible.map { row in
                Row(id: row.id, number: row.number, phase: row.phase == .failed ? .failed : .unavailable, since: 0)
            }.sorted { $0.precedes($1) }
        }
    }

    func url(_ id: String) -> URL? {
        URL(string: "\(scheme)://follow/\(id)")
    }
}

#if canImport(ActivityKit) && os(iOS)
import ActivityKit
extension ChatActivity: ActivityAttributes {}
#endif
