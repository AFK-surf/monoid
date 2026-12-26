import CryptoKit
import Foundation

// The routing table is private to the app. No account identifiers, station addresses or session
// keys belong in ActivityAttributes, widget URLs or the ActivityKit content state.
struct FollowedChats: Codable, Equatable {
    struct Target: Codable, Equatable {
        let id: String
        let number: Int
        var station: String
        var session: String
        var titles = false
        var agents: [String: ChatActivity.Phase]?
        var openedWhileWaiting: Bool?
        var agentOrders: [String: Int64]?
        var turn: Int64?

        // Keep a global chat's identity across handoffs. Local session keys are Station-specific.
        func tag(workspace: String, agent: String? = nil) -> String {
            let session = agent ?? self.session
            let global = session.range(of: "^chat:c-[0-9a-f]{32}$", options: .regularExpression) != nil
            let path = (global ? workspace : station) + "/" + session
            return SHA256.hash(data: Data(path.utf8)).map { String(format: "%02x", $0) }.joined()
        }
    }

    static let limit = 8
    let account: String
    let workspace: String
    let group: String
    var expires: Int64
    var targets: [Target] = []
    var next = 1
    var ended = false

    mutating func end(now: Int64) {
        ended = true
        expires = min(expires, now + 60_000)
    }

    // A user may dismiss while the app isn't running. Only a short-lived final result can still
    // open a chat without a corresponding active ActivityKit object.
    func restorable(account: String, workspace: String, now: Int64, live: String?) -> Bool {
        matches(account: account, workspace: workspace, now: now) &&
            (ended ? expires <= now + 60_000 : group == live)
    }

    // APNs can end the activity before the host has set its local ended flag.
    func resultOnLaunch(account: String, workspace: String, now: Int64, group: String,
                        visible: [ChatActivity.Row]) -> FollowedChats? {
        guard self.group == group, matches(account: account, workspace: workspace, now: now) else { return nil }
        var result = self
        result.retain(visible)
        result.end(now: now)
        return result
    }

    // Navigation and the first confirmed watch can arrive in either order after launch.
    mutating func openedFailure(_ id: String, rows: [ChatActivity.Row]) -> Bool {
        guard let index = targets.firstIndex(where: { $0.id == id }),
              let row = rows.first(where: { $0.id == id }) else { return false }
        if row.phase == .unavailable { targets[index].openedWhileWaiting = true }
        return row.phase == .failed
    }

    mutating func retain(_ rows: [ChatActivity.Row]) {
        targets.removeAll { item in !rows.contains { $0.id == item.id } }
    }

    func matches(account: String, workspace: String, now: Int64) -> Bool {
        self.account == account && self.workspace == workspace && now < expires
    }

    // These routes stay inside the app. A final result can still open the full list
    // after the active selection (and its watchers) have gone away.
    var items: [[String: Any]] {
        targets.map { ["id": $0.id, "number": $0.number, "station": $0.station, "session": $0.session, "titles": $0.titles] }
    }

    func tap(_ key: String, account: String, workspace: String, now: Int64) -> [String: Any]? {
        guard matches(account: account, workspace: workspace, now: now) else { return nil }
        if key == group { return ["event": "list", "group": group, "items": items] }
        guard let target = targets.first(where: { $0.id == key }) else { return nil }
        return ["event": "open", "id": key, "account": account, "workspace": workspace,
                "station": target.station, "session": target.session]
    }

    func index(_ station: String, _ session: String) -> Int? {
        targets.firstIndex { $0.station == station && $0.session == session }
    }

    mutating func add(station: String, session: String) -> Target? {
        guard !ended, targets.count < Self.limit, station.hasPrefix(workspace + "/"), station.count > workspace.count + 1,
              !session.isEmpty, index(station, session) == nil else { return nil }
        let target = Target(id: UUID().uuidString, number: next, station: station, session: session)
        guard !targets.contains(where: { $0.tag(workspace: workspace) == target.tag(workspace: workspace) }) else { return nil }
        next += 1
        targets.append(target)
        return target
    }

    // A snapshot comes from chatWatch, already scoped and redacted by the client core.
    // Deliberately decode only these fields. Neither the latest message nor the live tool text is used.
    struct Reading: Decodable {
        let id: String
        let phase: ChatActivity.Phase?
        let station: String?
        let session: String?
        let since: Int64?
        let title: String?
        var agents: [String: String]?
        let agentTurns: [String: Int64]?
        let turn: Int64?
    }

    mutating func apply(_ readings: [Reading], previous: [ChatActivity.Row], now: Int64) -> [ChatActivity.Row] {
        var kept: [Target] = []
        var rows: [ChatActivity.Row] = []
        for var target in targets {
            let old = previous.first { $0.id == target.id }
            guard let value = readings.first(where: { $0.id == target.id }) else {
                // Waiting for the core after launch or a reconnection. Do not replay private data.
                if kept.contains(where: { $0.station == target.station && $0.session == target.session }) { continue }
                kept.append(target)
                rows.append(.init(id: target.id, number: target.number, phase: .unavailable, since: 0))
                continue
            }
            // An explicit loss of authorization or a missing chat drops both the row and the link.
            guard let phase = value.phase else { continue }
            if target.openedWhileWaiting == true, phase != .unavailable {
                if phase == .failed { continue }
                // A later, unrelated failure still needs attention.
                target.openedWhileWaiting = nil
            }
            if let station = value.station, let session = value.session, !station.isEmpty, !session.isEmpty {
                guard station.hasPrefix(workspace + "/") else { continue }
                target.station = station
                target.session = session
            }
            // The old and new Station may have been selected before the handoff was received.
            if kept.contains(where: { $0.station == target.station && $0.session == target.session }) { continue }
            target.agentOrders = nil
            target.turn = nil
            if let agents = value.agents, !agents.isEmpty {
                var orders: [String: Int64] = [:]
                var states: [String: ChatActivity.Phase] = [:]
                for (key, badge) in agents.prefix(32) {
                    let state: ChatActivity.Phase
                    switch badge {
                    case "run": state = .running
                    case "block": state = phase == .approval || phase == .reply ? phase : .attention
                    case "failed": state = .failed
                    default: state = .done
                    }
                    let tag = target.tag(workspace: workspace, agent: key)
                    states[tag] = state
                    if let order = value.agentTurns?[key], order > 0, order <= 9_007_199_254_740_991 {
                        orders[tag] = order
                    }
                }
                target.agents = states
                target.agentOrders = orders.isEmpty ? nil : orders
            } else {
                target.agents = nil
                if let order = value.turn, order > 0, order <= 9_007_199_254_740_991 {
                    target.turn = order
                }
            }
            let start = value.since ?? 0
            let since = start > 0 && start <= now ? start : (old?.phase == phase ? old?.since ?? now : now)
            var row = ChatActivity.Row(id: target.id, number: target.number, phase: phase, since: since)
            if target.titles, phase != .unavailable, let title = value.title, !title.isEmpty {
                // Bound the UTF-8 size even for a single grapheme with many combining marks.
                var bytes = title.utf8.prefix(96)
                while !bytes.isEmpty && String(bytes: bytes, encoding: .utf8) == nil { bytes = bytes.dropLast() }
                row.title = String(bytes: bytes, encoding: .utf8)
            }
            kept.append(target)
            rows.append(row)
        }
        targets = kept
        return rows
    }
}

extension FollowedChats.Reading {
    init(id: String, phase: ChatActivity.Phase?, station: String?, session: String?,
         since: Int64?, title: String?, agents: [String: String]? = nil) {
        self.init(id: id, phase: phase, station: station, session: session, since: since,
                  title: title, agents: agents, agentTurns: nil, turn: nil)
    }
}
