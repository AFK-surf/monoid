// The window that asks for this app's grants, as Cue's Computer Use has it (PermissionAuthWindow.swift there): a row
// per grant with its state as macOS has it now, Allow opens its System Settings pane with PermissionFlow's floating
// panel beside it holding this app to drag into the list; rows turn granted as macOS records the drop (looked at
// every 0.8 s), and the window closes itself once all are. A grant taken while it was up starts this app again, the
// grant then in effect (Daemon.restart). The words are the station's (`permissions.show` {words}), in its language.
//
// It shows the grants asked for (`grants`): the screen's two, QCC's three (the screen's and the microphone, which macOS
// asks about itself), or the drive's folders (Files.swift). A folder is granted
// by macOS's own prompt, not in System Settings' lists: its Allow has this app open the folder and macOS asks (or, refused
// before, opens Files and Folders, where the app has a switch for it). Asked for more while it is up, it shows them too.
import AppKit
import AVFoundation
import Combine
import PermissionFlow
import SwiftUI

enum Grant: String, CaseIterable, Identifiable {
  case screenRecording = "capture"
  case accessibility = "control"
  case microphone
  case documents, desktop, downloads, removable, network
  var id: String { rawValue }
  /// The System Settings pane it is dragged into; none for a folder (macOS asks).
  var pane: PermissionFlowPane? {
    switch self {
    case .screenRecording: .screenRecording
    case .accessibility: .accessibility
    default: nil
    }
  }
  var folder: FileGrant? { FileGrant(rawValue: rawValue) }
  /// How it is told once refused: which list of System Settings its Allow opens.
  var deniedWord: (key: String, otherwise: String) {
    self == .microphone
      ? ("microphoneDeniedWhy", "Refused before: Allow opens System Settings › Microphone, to switch it on there")
      : ("deniedWhy", "Refused before: Allow opens System Settings › Files and Folders, to switch it on there")
  }
  /// What `fresh` (`Status.fresh()`) says of it: granted, refused, or neither.
  func state(in fresh: [String: Any]) -> (granted: Bool, denied: Bool) {
    if self == .microphone { return (fresh[rawValue] as? String == "granted", fresh[rawValue] as? String == "denied") }
    guard folder != nil else { return ((fresh[rawValue] as? Bool) ?? false, false) }
    let files = fresh["files"] as? [String: String] ?? [:]
    return (files["all"] == "granted" || files[rawValue] == "granted", files[rawValue] == "denied")
  }
  var symbol: String {
    switch self {
    case .screenRecording: "rectangle.dashed.badge.record"
    case .accessibility: "figure.arms.open"
    case .microphone: "mic"
    case .documents: "doc"
    case .desktop: "menubar.dock.rectangle"
    case .downloads: "arrow.down.circle"
    case .removable: "externaldrive"
    case .network: "network"
    }
  }
}

@MainActor
final class Permissions {
  static let shared = Permissions()
  private var windowController: NSWindowController?
  private let model = PermissionsModel()
  private var flow: PermissionFlowController?
  private weak var daemon: Daemon?
  private let delegate = WindowDelegate()
  private var previous: NSRunningApplication?

  var isShown: Bool { windowController != nil }
  /// The grants it shows.
  var asked: [String] { model.asked.map(\.rawValue) }

  func show(words: [String: Any], grants: [String], paths: [String: String] = [:], daemon: Daemon) {
    self.daemon = daemon
    let asked = grants.compactMap(Grant.init(rawValue:))
    if windowController == nil { model.reset() }
    // Up already: what it shows, and what is asked now.
    model.asked = windowController == nil ? asked : model.asked + asked.filter { !model.asked.contains($0) }
    model.paths.merge(paths) { _, new in new }
    model.words.merge(words.compactMapValues { $0 as? String }) { _, new in new }
    if let panel = words["panel"] as? [String: String] { PermissionFlowLocalizer.words = panel }
    let flow = self.flow ?? PermissionFlow.makeController(configuration: .init(promptForAccessibilityTrust: false))
    self.flow = flow
    flow.hasChosenAppsOnly = model.controlChosen
    Self.guide(flow, by: model)
    model.onRowsChanged = { [weak daemon] _ in
      // The station hears of it (the drive's folders readable now).
      daemon?.notify(["event": "grants"])
    }
    model.onAuthorize = { [weak model] grant in
      if let folder = grant.folder {
        Files.ask(folder, path: model?.paths[grant.rawValue])
        return
      }
      if grant == .microphone {
        // (macOS asks by itself: the steps of the grant before it are over)
        flow.closePanel(returnToPreviousApp: false)
        Self.askMicrophone()
        return
      }
      guard let pane = grant.pane else { return }
      flow.resetDroppedApps()
      NSApp.yieldActivation(toApplicationWithBundleIdentifier: "com.apple.systempreferences")
      // This app is what macOS grants: what is dragged in.
      flow.authorize(pane: pane, suggestedAppURLs: [Bundle.main.bundleURL])
    }
    flow.requestAccess = { [weak model] _ in
      guard let model, !model.isGranted(.screenRecording) else { return }
      DispatchQueue.global().async { _ = CGRequestScreenCaptureAccess() }
    }
    // (the dialog comes a moment after the grant: the look that first finds the grant is too early to miss it)
    model.isAnswering = { [weak flow] first in
      flow?.saysSteps == true && (first || flow?.isFinishing == true || Self.settingsHasDialogOpen())
    }
    model.onChosenApps = { [weak flow] in flow?.hasChosenAppsOnly = $0 }
    model.onLooked = { [weak flow] rows, ago in
      flow?.grantsLooked(at: Dictionary(rows.compactMap { row in row.grant.pane.map { ($0, row.granted) } }) { $1 }, began: ago)
    }
    model.isGuiding = { [weak flow] in flow?.isGuiding == true }
    model.onAllGranted = { [weak self] in self?.windowController?.window?.performClose(nil) }

    if let window = windowController?.window {
      model.startPolling()
      NSApp.activate(ignoringOtherApps: true)
      window.makeKeyAndOrderFront(nil)
      return
    }
    previous = NSWorkspace.shared.frontmostApplication
    let host = NSHostingController(rootView: PermissionsView(model: model, onClose: { [weak self] in self?.windowController?.window?.performClose(nil) }))
    let window = Self.makeWindow(contentViewController: host, title: model.word("title", Product.name))
    delegate.closed = { [weak self] in self?.closed() }
    window.delegate = delegate
    let controller = NSWindowController(window: window)
    windowController = controller
    // An accessory app shows a window in front only as a regular one; it is one again once the window closes.
    _ = NSApp.setActivationPolicy(.regular)
    NSApp.activate(ignoringOtherApps: true)
    controller.showWindow(nil)
    model.startPolling()
  }

  /// The guide's steps are the rows the window shows, a window opened anew too: the flow outlives the window.
  static func guide(_ flow: PermissionFlowController, by model: PermissionsModel) {
    model.onRowsShown = { rows in
      flow.guidanceSteps = rows.compactMap { row in row.grant.pane.map { (pane: $0, granted: row.granted) } }
    }
  }

  /// Whether System Settings waits for an answer (its dialogs are windows of their own over its one window).
  private static func settingsHasDialogOpen() -> Bool {
    let settings = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences").map(\.processIdentifier))
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
    return windows.filter { window in
      window[kCGWindowLayer] as? Int == 0 && (window[kCGWindowOwnerPID] as? pid_t).map(settings.contains) == true
    }.count > 1
  }

  /// Normal window level: System Settings and macOS permission prompts are normal-level windows and sheets, so a
  /// floating window would stay above and cover them when a person clicks Allow.
  static let windowLevel: NSWindow.Level = .normal
  static let windowStyleMask: NSWindow.StyleMask = [.titled, .closable, .fullSizeContentView]

  static func makeWindow(contentViewController: NSViewController, title: String) -> NSWindow {
    let window = NSWindow(contentViewController: contentViewController)
    window.title = title
    window.styleMask = Self.windowStyleMask
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.isMovableByWindowBackground = true
    window.isReleasedWhenClosed = false
    window.level = Self.windowLevel
    window.center()
    return window
  }

  private func closed() {
    model.stopPolling()
    windowController = nil
    flow?.closePanel(returnToPreviousApp: false)
    previous?.activate(options: [.activateIgnoringOtherApps])
    previous = nil
    DispatchQueue.main.async { _ = NSApp.setActivationPolicy(.accessory) }
    // Whoever watches hears it is no longer asking (the page stops saying it waits on this Mac), and that a person shut
    // it: macOS's Quit & Reopen, which ends this app with the window up, says neither, and the window is put up again.
    daemon?.notify(["event": "grants", "asking": false])
    // A grant taken while it was up is had once this app starts again.
    let daemon = daemon
    DispatchQueue.global().async {
      if daemon?.grantedSince() == true { daemon?.whenIdle(grant: true) }
    }
  }

  /// macOS's own prompt for the microphone; its list in System Settings once it was refused, as macOS asks but once.
  private static func askMicrophone() {
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
      AVCaptureDevice.requestAccess(for: .audio) { _ in }
    } else if let list = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") {
      NSWorkspace.shared.open(list)
    }
  }
}

private final class WindowDelegate: NSObject, NSWindowDelegate {
  var closed: (() -> Void)?
  func windowWillClose(_: Notification) {
    closed?()
  }
}

@MainActor
final class PermissionsModel: ObservableObject {
  struct Row: Identifiable, Equatable {
    let grant: Grant
    let granted: Bool
    var id: String { grant.rawValue }
  }

  @Published var rows: [Row] = [] {
    didSet { onRowsShown?(rows) }
  }
  @Published var words: [String: String] = [:]
  /// The grants it shows, in order.
  var asked: [Grant] = [] {
    didSet { rows = asked.map { grant in Row(grant: grant, granted: rows.first { $0.grant == grant }?.granted ?? false) } }
  }
  /// A disk's folder for its grant (removable, network): the one macOS asks about.
  var paths: [String: String] = [:]
  /// A folder's grant refused before: its Allow opens System Settings.
  @Published var denied: Set<Grant> = []
  /// Whether macOS allows control for chosen apps alone (macOS 27.3+): not granted, and must be removed before re-adding.
  @Published var controlChosen = false
  var onAuthorize: (@MainActor (Grant) -> Void)?
  /// The rows as they are now and each time they are set.
  var onRowsShown: (([Row]) -> Void)? {
    didSet { onRowsShown?(rows) }
  }
  /// Each look at the grants that was answered, and how many seconds ago it began.
  var onLooked: (([Row], TimeInterval) -> Void)?
  /// Each look: whether it may control the apps a person chose alone, which is not granted.
  var onChosenApps: ((Bool) -> Void)?
  /// A look found a grant given or taken back.
  var onRowsChanged: (([Row]) -> Void)?
  var onAllGranted: (() -> Void)?
  /// The steps of the grant just had are still being followed: macOS says the app must quit to use the screen, and the
  /// steps say to answer Later. They stay, and the window, until that is answered. (Told whether this look is the first to
  /// find a grant.)
  var isAnswering: (Bool) -> Bool = { _ in false }
  /// The guide beside System Settings is up: closed by the person (or gone with System Settings), it is not opened again
  /// for the next grant by itself.
  var isGuiding: () -> Bool = { true }
  private var active: Grant?
  private var timer: Timer?
  /// Which look at the grants is under way; one from before the window closed answers nobody.
  private var looking: Int?
  private var looks = 0
  private var closing: Task<Void, Never>?
  /// The granted rows were shown for their beat: the next look that finds them all closes the window.
  private var beatOver = false
  /// The grants as a new process has them (this one keeps what it started with), looked at off the main thread.
  private let look: (@escaping @MainActor ([String: Any]?) -> Void) -> Void
  private let beat: () async -> Void

  init(
    look: @escaping (@escaping @MainActor ([String: Any]?) -> Void) -> Void = { say in
      DispatchQueue.global().async {
        let fresh = Status.fresh()
        DispatchQueue.main.async { say(fresh) }
      }
    },
    beat: @escaping () async -> Void = { try? await Task.sleep(nanoseconds: 1_200_000_000) }
  ) {
    self.look = look
    self.beat = beat
  }

  func word(_ key: String, _ otherwise: String) -> String {
    words[key] ?? otherwise
  }

  var allGranted: Bool { !rows.isEmpty && rows.allSatisfy(\.granted) }

  func isGranted(_ grant: Grant) -> Bool { rows.contains { $0.grant == grant && $0.granted } }

  func note(for row: Row) -> String {
    if denied.contains(row.grant) { return word(row.grant.deniedWord.key, row.grant.deniedWord.otherwise) }
    if row.grant == .accessibility && !row.granted && controlChosen {
      return word(
        "controlChosenWhy",
        "Only chosen apps were allowed before. In System Settings, select this app and click − to remove it, then add it again and choose Override System Protections"
      )
    }
    return word("\(row.grant.rawValue)Why", "")
  }

  static func isTrueBool(_ value: Any?) -> Bool {
    guard let value else { return false }
    let object = value as AnyObject
    return CFGetTypeID(object) == CFBooleanGetTypeID() && (object as? Bool == true)
  }

  /// For a window opened anew: what an earlier one saw granted may have been taken back since.
  func reset() {
    asked = []
    denied = []
    controlChosen = false
    onChosenApps?(false)
  }

  func authorize(_ grant: Grant) {
    active = grant
    onAuthorize?(grant)
  }

  func startPolling() {
    refresh()
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: 0.8, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.refresh() }
    }
  }

  func stopPolling() {
    active = nil
    timer?.invalidate()
    timer = nil
    looking = nil
    stopClosing()
  }

  private func stopClosing() {
    closing?.cancel()
    closing = nil
    beatOver = false
  }

  func refresh() {
    if looking != nil { return }
    looks += 1
    let round = looks
    looking = round
    let began = ProcessInfo.processInfo.systemUptime
    look { [weak self] fresh in
      guard let self, looking == round else { return }
      looking = nil
      // (no answer is no word of the grants: the rows stay, and close nothing)
      guard let fresh else { return stopClosing() }
      take(fresh, ago: ProcessInfo.processInfo.systemUptime - began)
    }
  }

  private func take(_ fresh: [String: Any], ago: TimeInterval) {
    let next = asked.map { Row(grant: $0, granted: $0.state(in: fresh).granted) }
    denied = Set(asked.filter { $0.state(in: fresh).denied })
    let chosen = !Grant.accessibility.state(in: fresh).granted && Self.isTrueBool(fresh["controlChosen"])
    let rowsChanged = next != rows
    let chosenChanged = chosen != controlChosen
    let first = next.contains { $0.granted && !isGranted($0.grant) }
    if chosenChanged { controlChosen = chosen }
    if rowsChanged { rows = next }
    if rowsChanged || chosenChanged { onRowsChanged?(next) }
    onChosenApps?(chosen)
    onLooked?(next, ago)
    if isAnswering(first) { return stopClosing() }
    // The one being granted is: on to the next missing one (a folder's prompt is a person's own click).
    if let active, next.contains(where: { $0.grant == active && $0.granted }) {
      self.active = nil
      // (the microphone's prompt has no guide a person could have closed)
      if active.pane == nil || isGuiding(), let missing = next.first(where: { !$0.granted && $0.grant.folder == nil }) { authorize(missing.grant) }
    }
    closeWhenAllGranted()
  }

  private func closeWhenAllGranted() {
    guard allGranted else { return stopClosing() }
    if beatOver {
      stopClosing()
      onAllGranted?()
      return
    }
    guard closing == nil else { return }
    closing = Task { @MainActor [weak self] in
      // The granted rows shown for a beat, then the window closes by itself, if a look then still finds them all.
      await self?.beat()
      guard let self, !Task.isCancelled else { return }
      beatOver = true
      refresh()
    }
  }
}

struct PermissionsView: View {
  @ObservedObject var model: PermissionsModel
  let onClose: () -> Void

  var body: some View {
    VStack(spacing: 18) {
      Image(nsImage: NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath))
        .resizable()
        .interpolation(.high)
        .frame(width: 72, height: 72)
        .padding(.top, 10)
      VStack(spacing: 8) {
        Text(model.word("title", "Let \(Product.name) see and control this Mac"))
          .font(.system(size: 20, weight: .bold, design: .rounded))
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
        Text(model.word("subtitle", "Someone asked to see this Mac's screen from the \(Product.name) app."))
          .font(.system(size: 13))
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: 440)
      }
      VStack(spacing: 10) {
        ForEach(model.rows) { row in
          PermissionRow(row: row, model: model) { model.authorize(row.grant) }
        }
      }
      if model.allGranted {
        Label(model.word("done", "Permissions enabled"), systemImage: "checkmark.circle.fill")
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(.green)
      }
    }
    .onExitCommand(perform: onClose)
    .padding(.top, 26)
    .padding(.horizontal, 26)
    .padding(.bottom, 26)
    .frame(width: 500)
  }
}

private struct PermissionRow: View {
  let row: PermissionsModel.Row
  @ObservedObject var model: PermissionsModel
  let onAllow: () -> Void
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: row.grant.symbol)
        .font(.system(size: 22))
        .frame(width: 36, height: 36)
        .opacity(row.granted ? 0.7 : 1)
      VStack(alignment: .leading, spacing: 2) {
        Text(model.word(row.grant.rawValue, row.grant.rawValue.capitalized))
          .font(.system(size: 14, weight: .semibold))
        Text(model.note(for: row))
          .font(.system(size: 11.5))
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer()
      if row.granted {
        Image(systemName: "checkmark").foregroundStyle(.green).font(.system(size: 14, weight: .semibold))
      } else {
        Button(model.word("allow", "Allow"), action: onAllow)
          .buttonStyle(.borderless)
          .font(.system(size: 12, weight: .bold))
          .foregroundStyle(.white)
          .padding(.horizontal, 16)
          .padding(.vertical, 7)
          .background(Capsule(style: .continuous).fill(Color.accentColor))
      }
    }
    .padding(.vertical, 12)
    .padding(.horizontal, 14)
    .background(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .fill(colorScheme == .dark ? Color.white.opacity(0.085) : Color.white.opacity(0.94))
    )
    .overlay(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .stroke(colorScheme == .dark ? Color.white.opacity(0.16) : Color.black.opacity(0.08), lineWidth: 1)
    )
  }
}
