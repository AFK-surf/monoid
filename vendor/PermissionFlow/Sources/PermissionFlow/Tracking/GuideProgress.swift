#if os(macOS)
import CoreGraphics
import Foundation

/// stillfail: a window as any app may know it, with no grant: whose it is, its level and its size. Never its title or what
/// is in it.
struct GuideWindow: Equatable {
    /// Its app's bundle identifier.
    var owner: String
    var layer: Int = 0
    var size: CGSize
}

/// stillfail: which step of the 27.3 guide a person is at, by what System Settings has up in front of its window. How it
/// looks is elsewhere (PickerGuideView.swift). After egoist/mygo's guide (#4168: a step for what is up, only a change of
/// it moves the guide, so a step a person picked stays) and AccessGuide's (`Flow.swift`: the step held over the moment
/// between two dialogs), both MIT; the sizes are measured on macOS 27.3 (26C62).
///
/// It is a hint: what is up in front says where a person is, never that the grant was given. That is the host's word
/// alone (`granted`), as a new process has it. A window it does not know moves nothing.
struct GuideProgress: Equatable {
    /// The step to do now, from 0.
    private(set) var step = 0
    /// Every step is done: macOS has the grant, and System Settings asks nothing more.
    var isDone: Bool { doneSince != nil }
    /// Some apps were chosen where the step is to take every app: what came up after the choice says so, until the list is
    /// back (with none chosen, macOS asks by itself to take the app out of it, with a password).
    private(set) var isAstray = false
    /// The last dialog known was the list of the apps it may control: a grant had then may be for those alone, which macOS's
    /// plain answer does not tell from one for every app. Such a grant is never shown as the steps done.
    private var choseApps = false

    private let pane: PermissionFlowPane
    /// The step what was up last stood for: only another one moves the guide.
    private var seen: Int?
    /// The step was picked by hand, and nothing came up since.
    private var isPicked = false
    private var granted = false
    /// When System Settings last closed what it had up, nothing being up since.
    private var quietSince: TimeInterval?
    private var doneSince: TimeInterval?
    /// When the last look at the grants that has ended began.
    private var lookedAt: TimeInterval = -.infinity
    /// When macOS was asked for the grant, and whether its own message for that is over.
    private var askedAt: TimeInterval?
    private var messageCame = false

    /// Between two dialogs none is up for up to 0.3 s: the step is held for longer than that.
    static let hold: TimeInterval = 0.7
    /// macOS's message comes at once: later than this, there is none to answer.
    static let messageWait: TimeInterval = 2
    /// How long every step is shown done before the guide goes on to another pane.
    static let doneBeat: TimeInterval = 0.8

    /// Lower than this, what floats is no + menu (267) and no chooser (448).
    private static let hintHeight: CGFloat = 120

    init(pane: PermissionFlowPane) {
        self.pane = pane
    }

    /// The steps it can tell apart are those of the two panes measured.
    private var isFollowed: Bool { pane == .accessibility || pane == .screenRecording }

    /// What is on screen now, front to back.
    mutating func follow(_ windows: [GuideWindow], at now: TimeInterval) {
        // (macOS's message for the screen, not answered, may be left over from another page)
        let windows = pane == .screenRecording ? windows : windows.filter { $0.owner != Self.message }
        let front = Self.front(windows)
        if front?.first == nil || front?.first?.owner == Self.message {
            quietSince = quietSince ?? now
        } else {
            quietSince = nil
        }
        defer { finish(at: now) }
        guard isFollowed, let front else { return }
        if pane == .accessibility, let first = front.first, first.layer == 0, !Self.isAlert(first) {
            choseApps = Self.isChosenApps(first)
            isAstray = seen == 1 && choseApps
        }
        guard front.isEmpty else {
            isPicked = false
            if front[0].owner == Self.message, pane == .screenRecording { messageCame = true }
            if let step = step(for: front) { see(step) }
            return
        }
        // Nothing is up: before the first dialog, between two, after the last, or given up. macOS's message stays up behind
        // System Settings, its Open System Settings pressed or not: the app is in the list by then, its switch next.
        let rest = restStep(at: now)
        if let seen, rest < seen {
            guard let quietSince, now - quietSince >= Self.hold else { return }
            // (the last one closed with the grant given, or not: a look at the grants from after that says which)
            guard seen < 2 || lookedAt > quietSince else { return }
        }
        see(rest)
    }

    /// Whether a step is shown done: what was up says a person is past it. One they skipped by picking a later step is not.
    func isPassed(_ step: Int) -> Bool {
        step != self.step && step < seen ?? 0
    }

    /// Picked by the person: it stays until something else comes up.
    mutating func choose(_ step: Int) {
        guard !isDone else { return }
        self.step = max(0, step)
        isPicked = true
    }

    /// macOS is asked for the grant, for which it has a message of its own.
    mutating func asked(at now: TimeInterval) {
        askedAt = now
    }

    /// The grant as a new process has it, by a look that began at `began`.
    mutating func looked(granted: Bool, began: TimeInterval) {
        self.granted = granted
        // (only the first look after all was closed is asked for: a later one that finds the same changes nothing)
        if let quietSince, lookedAt <= quietSince { lookedAt = began }
        if !granted { doneSince = nil }
    }

    /// Whether the guide should still be shown for the grant just had: its steps are not shown done for a beat yet. Never
    /// for a grant they are not shown done for.
    func isFinishing(at now: TimeInterval) -> Bool {
        guard granted, !choseApps else { return false }
        return doneSince.map { now - $0 < Self.doneBeat } ?? true
    }

    private mutating func see(_ step: Int) {
        guard step != seen else { return }
        seen = step
        isAstray = false
        // (time alone never takes a person off the step they picked)
        if !isPicked { self.step = step }
    }

    private mutating func finish(at now: TimeInterval) {
        guard granted, !choseApps, let quietSince, now - quietSince >= Self.hold else {
            doneSince = nil
            return
        }
        doneSince = doneSince ?? now
    }

    /// The step with nothing up: the list, before the + is pressed or the app switched on.
    private func restStep(at now: TimeInterval) -> Int {
        guard pane == .screenRecording else { return 0 }
        return messageCame || askedAt.map { now - $0 >= Self.messageWait } == true ? 1 : 0
    }

    private static let settings = "com.apple.systempreferences"
    private static let privacyExtension = "com.apple.settings.PrivacySecurity.extension"
    /// macOS's own message that an app asks for the screen.
    private static let message = "com.apple.accessibility.universalAccessAuthWarn"
    /// Whose windows are looked at.
    static let owners: Set<String> = [settings, privacyExtension, message]

    /// What is up in front of System Settings' window, front to back; nil where that window is not on screen. What floats
    /// over a dialog it knows is left out (the dialog says the step), as is what is said of a button the pointer rests on.
    private static func front(_ windows: [GuideWindow]) -> [GuideWindow]? {
        let windows = windows.filter {
            owners.contains($0.owner) && $0.size.width >= 80 && $0.size.height >= ($0.layer == 0 ? 24 : hintHeight)
        }
        // Its dialogs are always in front of it.
        guard let main = windows.lastIndex(where: {
            $0.owner == settings && $0.layer == 0 && $0.size.width > 600 && $0.size.height > 240
        }) else { return nil }
        let front = windows[..<main]
        let under = front.drop { $0.layer != 0 }
        let isKnown = under.first.map { protection($0) != nil || isChosenApps($0) || isAlert($0) } ?? false
        return Array(isKnown ? under : front)
    }

    /// The step what is up stands for; nil where that is not known.
    private func step(for front: [GuideWindow]) -> Int? {
        guard let first = front.first else { return nil }
        // The + menu, and the file chooser with its path field, are not at the level of windows.
        let adding = first.layer != 0
        switch pane {
        case .accessibility:
            if adding { return 0 }
            // The password is asked for over the warnings; elsewhere it is for something else.
            return Self.protection(first) ?? (Self.isAlert(first) && front.dropFirst().compactMap(Self.protection).first == 2 ? 2 : nil)
        case .screenRecording:
            if first.owner == Self.message { return 0 }
            if adding { return 1 }
            // Quit now or later: wider than high, where a password's is higher.
            return Self.isAlert(first) && first.size.width > first.size.height ? 2 : nil
        default:
            return nil
        }
    }

    /// 1 for the choice between every app and some (540 x 302, more in a language with longer words), 2 for the warnings the
    /// same window grows into (540 x 651).
    private static func protection(_ window: GuideWindow) -> Int? {
        guard window.owner == settings, window.layer == 0, (500...580).contains(window.size.width) else { return nil }
        let shape = window.size.height / window.size.width
        return shape < 0.72 ? 1 : shape > 0.86 ? 2 : nil
    }

    /// The apps the app may control, had with the blue button of the choice (460 x 327).
    private static func isChosenApps(_ window: GuideWindow) -> Bool {
        window.owner == settings && window.layer == 0 && (400..<500).contains(window.size.width)
    }

    private static func isAlert(_ window: GuideWindow) -> Bool {
        window.owner == settings && window.layer == 0 && window.size.width < 340
    }
}
#endif
