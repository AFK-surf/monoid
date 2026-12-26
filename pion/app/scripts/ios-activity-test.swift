import Foundation

// Test the types shared by the app and the extension without a simulator, App ID or APNs key.
@main enum ActivityTests {
    typealias Row = ChatActivity.Row
    typealias State = ChatActivity.ContentState
    typealias Reading = FollowedChats.Reading

    static func launchCases() throws {
        var chats = FollowedChats(account: "alice", workspace: "ws", group: "one", expires: 100_000)
        let a = chats.add(station: "ws/st", session: "a")!
        let b = chats.add(station: "ws/st", session: "b")!
        let failed = Row(id: a.id, number: a.number, phase: .failed, since: 10)
        let running = Row(id: b.id, number: b.number, phase: .running, since: 5)
        let readings = [
            Reading(id: a.id, phase: .failed, station: "ws/st", session: "a", since: 10, title: nil),
            Reading(id: b.id, phase: .running, station: "ws/st", session: "b", since: 5, title: nil),
        ]

        // The app terminated with two chats. APNs finished the last one while the app was gone.
        let stored = try JSONDecoder().decode(FollowedChats.self, from: JSONEncoder().encode(chats))
        precondition(!stored.ended)
        let result = stored.resultOnLaunch(account: "alice", workspace: "ws", now: 100, group: "one", visible: [failed])!
        precondition(result.ended && result.restorable(account: "alice", workspace: "ws", now: 101, live: nil))
        precondition(result.tap(a.id, account: "alice", workspace: "ws", now: 101)?["session"] as? String == "a")
        precondition(result.tap(b.id, account: "alice", workspace: "ws", now: 101) == nil)
        precondition(result.tap(a.id, account: "alice", workspace: "ws", now: 60_100) == nil)
        precondition(stored.resultOnLaunch(account: "bob", workspace: "ws", now: 100, group: "one", visible: [failed]) == nil)
        precondition(stored.resultOnLaunch(account: "alice", workspace: "ws", now: 100, group: "other", visible: [failed]) == nil)
        precondition(stored.resultOnLaunch(account: "alice", workspace: "ws", now: 100_000, group: "one", visible: [failed]) == nil)

        // A confirmed failure can be removed at once. An opened row in a pending watch must
        // wait for confirmation. Neither order may remove the other chat or a later failure.
        precondition(chats.openedFailure(a.id, rows: [failed, running]))
        let waiting = chats.apply([], previous: [failed, running], now: 110)
        precondition(!chats.openedFailure(a.id, rows: waiting))
        precondition(!chats.openedFailure(b.id, rows: waiting))
        let stillWaiting = chats.apply([], previous: waiting, now: 120)
        let confirmed = chats.apply(readings, previous: stillWaiting, now: 130)
        precondition(confirmed == [running] && chats.targets.map(\.id) == [b.id])
        let later = Reading(id: b.id, phase: .failed, station: "ws/st", session: "b", since: 140, title: nil)
        precondition(chats.apply([later], previous: confirmed, now: 140).first?.phase == .failed)
    }

    static func turnCases() {
        var chats = FollowedChats(account: "alice", workspace: "ws", group: "one", expires: 100_000)
        let chat = chats.add(station: "ws/st", session: "b")!
        let tag = chat.tag(workspace: "ws", agent: "c")
        var rows: [Row] = []
        for order: Int64 in [2, 4] {
            let both = Reading(id: chat.id, phase: .running, station: "ws/st", session: "b", since: 5, title: nil,
                               agents: ["b": "run", "c": "run"], agentTurns: ["c": order], turn: nil)
            let next = chats.apply([both], previous: rows, now: 50)
            precondition(chats.targets[0].agentOrders == [tag: order])
            precondition(rows.isEmpty || next == rows)
            rows = next
        }
        let single = Reading(id: chat.id, phase: .running, station: "ws/st", session: "b", since: 5, title: nil,
                             agents: nil, agentTurns: nil, turn: 3_533_400_000_000)
        rows = chats.apply([single], previous: rows, now: 51)
        precondition(chats.targets[0].agentOrders == nil && chats.targets[0].turn == 3_533_400_000_000)
        let legacy = Reading(id: chat.id, phase: .running, station: "ws/st", session: "b", since: 5, title: nil)
        _ = chats.apply([legacy], previous: rows, now: 52)
        precondition(chats.targets[0].turn == nil)
    }

    static func main() throws {
        turnCases()
        try launchCases()
        var chats = FollowedChats(account: "alice", workspace: "ws", group: "one", expires: 100_000)
        precondition(chats.add(station: "other/st", session: "k") == nil)
        let a = chats.add(station: "ws/st", session: "k")!
        precondition(chats.add(station: "ws/st", session: "k") == nil)
        let b = chats.add(station: "ws/new", session: "k")!
        precondition(a.tag(workspace: "ws") == "5c4a302ccbd352f6fe74162609f70ed1a4013fa032d7a8bb3f8ba21237d7d002")
        let key = "chat:c-" + String(repeating: "a", count: 32)
        let c = chats.add(station: "ws/st", session: key)!
        precondition(chats.add(station: "ws/new", session: key) == nil)
        precondition(c.tag(workspace: "ws") == "9708d41f9bf857cd9cb3c1a1f9ecd922601091ed1705352826130e8897423c44")
        let link = ChatActivity(scheme: "app.activity", group: chats.group).url(a.id)!
        precondition(link.absoluteString == "app.activity://follow/" + a.id)
        let secret = "Private title"
        let running = Reading(id: a.id, phase: .running, station: "ws/new", session: "k", since: 5, title: secret)
        let reply = Reading(id: c.id, phase: .reply, station: "ws/new", session: key, since: nil, title: secret,
                            agents: [key: "block", "another": "run"])
        // Both ends temporarily appeared in the list. Keep one route and its original row number.
        let rows = chats.apply([running, reply], previous: [], now: 50)
        precondition(chats.targets.map(\.id) == [a.id, c.id] && !chats.targets.contains(b))
        let agents = chats.targets[1].agents!
        precondition(agents[c.tag(workspace: "ws")] == .reply && agents.values.contains(.running))
        precondition(agents.keys.allSatisfy { $0.count == 64 })
        precondition(chats.targets[0].station == "ws/new" && rows[0].since == 5 && rows[1].since == 50)
        precondition(rows.allSatisfy { $0.title == nil })
        chats.targets[1].titles = true
        let enabled = chats.apply([running, reply], previous: rows, now: 51)
        precondition(enabled[1].title == secret && enabled[1].since == 50)
        precondition(State(rows: enabled).displayed(stale: true).allSatisfy { $0.phase == .unavailable && $0.title == nil })
        let waiting = chats.apply([], previous: enabled, now: 52)
        precondition(waiting.count == 2 && waiting.allSatisfy { $0.phase == .unavailable && $0.title == nil })
        let revoked = Reading(id: a.id, phase: nil, station: nil, session: nil, since: nil, title: secret)
        let recovered = chats.apply([revoked, reply], previous: waiting, now: 53)
        precondition(recovered.count == 1 && recovered[0].phase == .reply && chats.targets.map(\.id) == [c.id])
        let foreign = Reading(id: c.id, phase: .reply, station: "elsewhere/st", session: key, since: nil, title: secret)
        precondition(chats.apply([foreign], previous: recovered, now: 54).isEmpty && chats.targets.isEmpty)

        let mixed = ChatActivity.Phase.allCases.enumerated().map { i, phase in
            Row(id: String(i), number: i, phase: phase, since: 10)
        } + [Row(id: "older", number: 9, phase: .reply, since: 2)]
        let active = State(rows: mixed.reversed())
        precondition(!active.finished && active.visible.map(\.phase) == [.approval, .reply, .reply, .attention, .failed, .running, .unavailable])
        precondition(active.visible[1].id == "older")
        let final = State(rows: mixed.filter { $0.phase.terminal })
        precondition(final.finished && final.displayed(stale: true).map(\.phase) == [.failed, .done])
        let payload = #"{"rows":[{"id":"opaque","number":2,"phase":"running","since":853}],"version":2000}"#
        let remote = try JSONDecoder().decode(State.self, from: Data(payload.utf8))
        precondition(remote.rows[0].title == nil && remote.version == 2000)
        for i in 1...FollowedChats.limit {
            let entry = chats.add(station: "ws/st", session: "task-\(i)")!
            precondition(entry.number == i + 3)
            chats.targets[i - 1].titles = true
        }
        precondition(chats.add(station: "ws/st", session: "extra") == nil)
        let readings = chats.targets.map { item in
            Reading(id: item.id, phase: .running, station: item.station, session: item.session, since: 3,
                    title: "x" + String(repeating: "测试😀", count: 60))
        }
        let all = chats.apply(readings, previous: [], now: 55)
        precondition(all.allSatisfy { $0.title!.utf8.count <= 96 && !$0.title!.contains("�") })
        let json = try JSONEncoder().encode(State(rows: all))
        precondition(json.count < 4096 && !String(decoding: json, as: UTF8.self).contains("task-"))
        let saved = try JSONDecoder().decode(FollowedChats.self, from: JSONEncoder().encode(chats))
        precondition(saved == chats)
        precondition(!chats.restorable(account: "bob", workspace: "ws", now: 100, live: "one"))
        precondition(!chats.restorable(account: "alice", workspace: "other", now: 100, live: "one"))
        precondition(!chats.restorable(account: "alice", workspace: "ws", now: 100, live: nil))
        precondition(chats.restorable(account: "alice", workspace: "ws", now: 100, live: "one"))
        chats.end(now: 100)
        let group = chats.tap("one", account: "alice", workspace: "ws", now: 101)
        precondition(group?["event"] as? String == "list")
        let items = group?["items"] as! [[String: Any]]
        precondition(items.count == FollowedChats.limit && items[2]["title"] == nil)
        let third = items[2]["id"] as! String
        let opened = chats.tap(third, account: "alice", workspace: "ws", now: 60_099)
        precondition(opened?["session"] as? String == chats.targets[2].session)
        precondition(chats.tap("one", account: "bob", workspace: "ws", now: 101) == nil)
        precondition(chats.tap(third, account: "alice", workspace: "other", now: 101) == nil)
        precondition(chats.tap("one", account: "alice", workspace: "ws", now: 60_100) == nil)
        precondition(chats.tap(third, account: "alice", workspace: "ws", now: 60_100) == nil)
        precondition(chats.restorable(account: "alice", workspace: "ws", now: 60_099, live: nil))
        precondition(!chats.restorable(account: "alice", workspace: "ws", now: 60_100, live: nil))
        print("Live Activity state, handoff, privacy and lifecycle passed")
    }
}
