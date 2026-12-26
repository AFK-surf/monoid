import ActivityKit
import Foundation
import UIKit

// The shell calls on its own thread. Copy the borrowed UTF-8 before returning and run all
// ActivityKit operations on the main actor. A tap can arrive before the first workspace.
typealias ChatEventSink = @convention(c) (UnsafePointer<UInt8>, Int) -> Void

@_cdecl("sf_activity_receive")
func receiveChatActivity(_ bytes: UnsafePointer<UInt8>, _ count: Int, _ sink: @escaping ChatEventSink) {
    let data = Data(bytes: bytes, count: count)
    DispatchQueue.main.async {
        ChatActivityHost.shared.receive(data, sink: sink)
    }
}

@MainActor
private final class ChatActivityHost {
    typealias Live = Activity<ChatActivity>
    static let shared = ChatActivityHost()
    private let routesKey = "followedChatRoutes"
    private let scheme = (Bundle.main.bundleIdentifier ?? "") + ".activity"
    private var sink: ChatEventSink?
    private var current: Live?
    private var selection: FollowedChats?
    private var scope: (account: String, workspace: String)?
    private var rows: [ChatActivity.Row] = []
    private var observing: Task<Void, Never>?
    private var tokens: Task<Void, Never>?
    private var changes: Task<Void, Never>?
    private var retry: Task<Void, Never>?
    private var attempts = 0
    private var sandbox = false
    private var pendingUpdate: Task<Void, Never>?
    private var pendingURL: String?
    private var launchRoutes: FollowedChats?
    private var pushToken: String?
    private var lastRegistration: Data?
    private var revision: Int64 = 0

    private init() {
        NotificationCenter.default.addObserver(self, selector: #selector(active),
                                               name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    @objc private func active() {
        guard let live = current else { return }
        if live.activityState == .dismissed || live.activityState == .ended {
            return finish(alreadyEnded: true, keepRoutes: live.activityState == .ended)
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled, (selection?.expires ?? 0) > now else { return finish() }
        if lastRegistration == nil { register() }
    }

    private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    private func post(_ value: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
        data.withUnsafeBytes { bytes in
            if let p = bytes.bindMemory(to: UInt8.self).baseAddress { sink?(p, bytes.count) }
        }
    }

    private func publish(_ notice: String? = nil) {
        var event: [String: Any] = ["event": "selection", "group": selection?.group ?? "",
                                    "items": selection?.items ?? []]
        if let notice { event["notice"] = notice }
        post(event)
    }

    private func save(_ value: FollowedChats?) {
        launchRoutes = nil
        selection = value
        if let value {
            UserDefaults.standard.set(try? JSONEncoder().encode(value), forKey: routesKey)
        } else {
            UserDefaults.standard.removeObject(forKey: routesKey)
        }
    }

    private func saved() -> FollowedChats? {
        guard let data = UserDefaults.standard.data(forKey: routesKey) else { return nil }
        return try? JSONDecoder().decode(FollowedChats.self, from: data)
    }

    func receive(_ data: Data, sink: @escaping ChatEventSink) {
        self.sink = sink
        guard let command = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        let account = command["account"] as? String ?? ""
        let workspace = command["workspace"] as? String ?? ""
        switch command["action"] as? String {
        case "scope":
            sandbox = command["sandbox"] as? Bool == true
            setScope(account, workspace)
        case "registered":
            if (command["revision"] as? NSNumber)?.int64Value == revision {
                registered(command["ok"] as? Bool == true)
            }
        case "opened":
            guard let id = command["id"] as? String, var routes = selection else { return }
            if routes.openedFailure(id, rows: rows) { return remove(id) }
            if routes != selection { save(routes) }
        case "open":
            if let url = command["url"] as? String { open(url) }
        case "toggle", "titles":
            guard let station = command["station"] as? String, let session = command["session"] as? String,
                  !account.isEmpty, !workspace.isEmpty,
                  scope?.account == account, scope?.workspace == workspace else { return publish("unavailable") }
            toggle(account, workspace, station, session, titles: command["action"] as? String == "titles")
        case "update":
            guard let group = command["group"] as? String, var selection, group == selection.group,
                  let data = try? JSONSerialization.data(withJSONObject: command["rows"] ?? []),
                  let input = try? JSONDecoder().decode([FollowedChats.Reading].self, from: data) else { return }
            let next = selection.apply(input, previous: rows, now: now)
            if next.isEmpty { return finish() }
            let content = ChatActivity.ContentState(rows: next)
            if content.finished {
                save(selection)
                return finish(content)
            }
            let visible = content.visible
            selection.retain(visible)
            if self.selection != selection { save(selection); publish() }
            update(visible)
        default: break
        }
    }

    private func setScope(_ account: String, _ workspace: String) {
        guard !account.isEmpty, !workspace.isEmpty else {
            pendingURL = nil
            scope = nil
            finish()
            for live in Live.activities { Task { await live.end(nil, dismissalPolicy: .immediate) } }
            return
        }
        if scope?.account != account || scope?.workspace != workspace {
            if scope != nil { finish() }
            scope = (account, workspace)
        }
        if current == nil {
            var stored = saved()
            for live in Live.activities {
                if current == nil, live.activityState == .ended,
                   let result = stored?.resultOnLaunch(account: account, workspace: workspace, now: now,
                                                       group: live.attributes.group, visible: live.content.state.visible) {
                    stored = result
                    save(result)
                    selection = nil
                    continue
                }
                if live.activityState == .dismissed, live.attributes.group == stored?.group {
                    save(nil)
                    stored = nil
                    continue
                }
                guard current == nil, var saved = stored, !saved.ended,
                      saved.restorable(account: account, workspace: workspace, now: now, live: live.attributes.group),
                      live.activityState == .active || live.activityState == .stale else {
                    Task { await live.end(nil, dismissalPolicy: .immediate) }
                    continue
                }
                let state = live.content.state
                if state.version != nil { saved.retain(state.visible) }
                save(saved)
                rows = state.visible.filter { row in saved.targets.contains { $0.id == row.id } }
                observe(live)
            }
            if current == nil, let saved = stored, !saved.restorable(account: account, workspace: workspace, now: now, live: nil) {
                save(nil)
                // A remote end can remove the activity before iOS launches the app for its last tap.
                // Keep a one-minute lookup in memory only. Never restore a dismissed subscription.
                if !saved.ended, saved.matches(account: account, workspace: workspace, now: now) {
                    var routes = saved
                    routes.end(now: now)
                    launchRoutes = routes
                }
            }
        }
        publish()
        if let url = pendingURL { pendingURL = nil; open(url) }
    }

    private func open(_ raw: String) {
        guard let url = URL(string: raw), url.scheme == scheme, url.host == "follow" else { return }
        guard let scope else { pendingURL = raw; return }
        guard let routes = saved() ?? launchRoutes,
              let event = routes.tap(url.lastPathComponent, account: scope.account, workspace: scope.workspace, now: now)
        else { return }
        post(event)
    }

    private func toggle(_ account: String, _ workspace: String, _ station: String, _ session: String, titles: Bool) {
        var value = selection ?? FollowedChats(account: account, workspace: workspace,
                                               group: UUID().uuidString, expires: now + 8 * 3600_000)
        if let index = value.index(station, session) {
            let id = value.targets[index].id
            if !titles { return remove(id) }
            value.targets[index].titles.toggle()
            save(value)
            if !value.targets[index].titles {
                update(rows.map { row in
                    var r = row
                    if r.id == id { r.title = nil }
                    return r
                })
            }
            return publish()
        }
        guard !titles, let item = value.add(station: station, session: session) else { return publish("limit") }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return publish("disabled") }
        let next = rows + [ChatActivity.Row(id: item.id, number: item.number, phase: .unavailable, since: 0)]
        if current == nil {
            let attributes = ChatActivity(scheme: scheme, group: value.group)
            #if targetEnvironment(simulator)
            let push: PushType? = nil
            #else
            let push: PushType? = .token
            #endif
            do {
                let live = try Live.request(attributes: attributes, content: content(next), pushType: push)
                rows = next
                save(value)
                observe(live)
            } catch { return publish("unavailable") }
        } else {
            save(value)
            update(next)
        }
        publish("started")
    }

    private func remove(_ key: String) {
        guard var selection else { return }
        selection.targets.removeAll { $0.id == key }
        let next = rows.filter { $0.id != key }
        if next.isEmpty { return finish() }
        save(selection)
        let state = ChatActivity.ContentState(rows: next)
        if state.finished { return finish(state) }
        update(next)
        publish()
    }

    private func observe(_ live: Live) {
        current = live
        observing = Task {
            for await state in live.activityStateUpdates {
                guard !Task.isCancelled, current?.id == live.id else { return }
                if state == .dismissed || state == .ended {
                    finish(alreadyEnded: true, keepRoutes: state == .ended)
                    return
                }
            }
        }
        changes = Task {
            for await update in live.contentUpdates {
                guard !Task.isCancelled, current?.id == live.id else { return }
                // A late remote update must not remove a chat followed after this push was sent.
                guard let version = update.state.version, version >= revision, var selection else { continue }
                let next = update.state.visible.filter { row in selection.targets.contains { $0.id == row.id } }
                guard !next.isEmpty else { continue }
                rows = next
                selection.retain(next)
                if self.selection != selection { save(selection); publish() }
            }
        }
        if let data = live.pushToken {
            pushToken = data.map { String(format: "%02x", $0) }.joined()
            register()
        }
        tokens = Task {
            for await data in live.pushTokenUpdates {
                guard !Task.isCancelled, current?.id == live.id else { return }
                pushToken = data.map { String(format: "%02x", $0) }.joined()
                register()
            }
        }
    }

    private func content(_ rows: [ChatActivity.Row]) -> ActivityContent<ChatActivity.ContentState> {
        .init(state: .init(rows: rows), staleDate: Date().addingTimeInterval(15 * 60))
    }

    private func update(_ next: [ChatActivity.Row]) {
        guard let live = current else { return }
        register(next)
        guard rows != next || live.activityState == .stale else { return }
        rows = next
        pendingUpdate?.cancel()
        pendingUpdate = Task {
            guard !Task.isCancelled, current?.id == live.id else { return }
            await live.update(content(next))
        }
    }

    private func finish(_ final: ChatActivity.ContentState? = nil, alreadyEnded: Bool = false, keepRoutes: Bool = false) {
        observing?.cancel()
        tokens?.cancel()
        changes?.cancel()
        retry?.cancel()
        pendingUpdate?.cancel()
        register([])
        let live = current
        current = nil
        rows = []
        pushToken = nil
        lastRegistration = nil
        if final != nil || keepRoutes, let routes = selection {
            // Allow a tap during the short result window without keeping historical routes indefinitely.
            var recent = routes
            recent.end(now: now)
            save(recent)
            selection = nil
        } else { save(nil) }
        publish()
        if let live, !alreadyEnded {
            Task {
                let result = final.map { ActivityContent(state: $0, staleDate: nil) }
                await live.end(result, dismissalPolicy: final == nil ? .immediate : .after(Date().addingTimeInterval(60)))
            }
        }
    }

    // Push registrations are separate from notification tokens. No user text crosses this boundary.
    private func register(_ next: [ChatActivity.Row]? = nil) {
        guard let selection, let pushToken else { return }
        let entries: [[String: Any]] = (next ?? rows).compactMap { row in
            guard let item = selection.targets.first(where: { $0.id == row.id }) else { return nil }
            let digest = item.tag(workspace: selection.workspace)
            var entry: [String: Any] = ["id": row.id, "number": row.number, "phase": row.phase.rawValue,
                                        "since": row.since, "tag": digest]
            if let agents = item.agents, !agents.isEmpty {
                entry["agents"] = agents.mapValues { $0.rawValue }
                if let orders = item.agentOrders, !orders.isEmpty {
                    let sortedTags = agents.keys.sorted()
                    entry["turns"] = sortedTags.map { tag -> Any in
                        if let order = orders[tag] { return order }
                        return NSNull()
                    }
                }
            } else if let turn = item.turn {
                entry["turn"] = turn
            }
            return entry
        }
        let body: [String: Any] = ["kind": "liveactivity", "token": pushToken, "sandbox": sandbox,
                                   "app": Bundle.main.bundleIdentifier ?? "", "group": selection.group,
                                   "expires": selection.expires, "rows": entries]
        guard let json = try? JSONSerialization.data(withJSONObject: body, options: .sortedKeys),
              lastRegistration != json else { return }
        retry?.cancel()
        attempts = 0
        lastRegistration = json
        revision = max(revision + 1, now)
        sendRegistration(body, selection)
    }

    private func sendRegistration(_ body: [String: Any], _ selection: FollowedChats) {
        post(["event": "register", "account": selection.account, "workspace": selection.workspace,
              "revision": revision, "registration": body])
    }

    // A token can arrive before the first authenticated request, or while offline. Retry only
    // this version, with a bound. Rotation, a membership change and dismissal cancel the retry.
    private func registered(_ ok: Bool) {
        retry?.cancel()
        guard !ok, current != nil, lastRegistration != nil else { return }
        guard attempts < 5 else { lastRegistration = nil; return }
        let delay = 2 << attempts
        attempts += 1
        retry = Task {
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard !Task.isCancelled, let selection, selection.expires > now,
                  let data = lastRegistration,
                  let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            sendRegistration(body, selection)
        }
    }
}
