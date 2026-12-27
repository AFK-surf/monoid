import AppKit
import SwiftUI
import Testing
@testable import PermissionFlow
@testable import StillfailHelper

@MainActor
@Test
func permissionsWindowStaysAtNormalLevelSoSystemSettingsAppearsAboveIt() {
  #expect(Permissions.windowLevel == .normal)
  #expect(Permissions.windowStyleMask.contains([.titled, .closable, .fullSizeContentView]))
}

@MainActor
@Test
func floatingDropPanelPlacesBelowSystemSettingsWhenSpaceExists() {
  let screen = CGRect(x: 0, y: 60, width: 2560, height: 1350)
  let settings = CGRect(x: 922, y: 400, width: 715, height: 680)
  let resolved = FloatingDropPanel.resolveTargetFrame(for: settings, in: screen) { _ in 170 }

  #expect(resolved.edge == .below)
  #expect(resolved.frame.intersects(settings) == false)
  #expect(screen.contains(resolved.frame))
  #expect(resolved.frame.maxY == settings.minY)
}

@MainActor
@Test
func floatingDropPanelMovesBesideOrAboveWhenBelowWouldOverlapSystemSettings() {
  // 14" MacBook Pro visible frame with tall centered System Settings: clamping below would overlap System Settings.
  let macBook = CGRect(x: 0, y: 70, width: 1512, height: 875)
  let centered = CGRect(x: 398, y: 140, width: 715, height: 680)
  let right = FloatingDropPanel.resolveTargetFrame(for: centered, in: macBook) { _ in 175 }
  #expect(right.edge == .right)
  #expect(right.frame.intersects(centered) == false)
  #expect(macBook.contains(right.frame))
  #expect(right.frame.width >= 240)

  // System Settings pushed to the right edge: falls back to the left side without overlapping.
  let rightEdge = CGRect(x: 785, y: 140, width: 715, height: 680)
  let left = FloatingDropPanel.resolveTargetFrame(for: rightEdge, in: macBook) { _ in 175 }
  #expect(left.edge == .left)
  #expect(left.frame.intersects(rightEdge) == false)
  #expect(macBook.contains(left.frame))
  #expect(left.frame.width >= 240)

  // Narrow display where neither side fits 240pt, but space exists above System Settings.
  let narrow = CGRect(x: 0, y: 60, width: 960, height: 900)
  let lowSettings = CGRect(x: 120, y: 100, width: 715, height: 520)
  let above = FloatingDropPanel.resolveTargetFrame(for: lowSettings, in: narrow) { _ in 175 }
  #expect(above.edge == .above)
  #expect(above.frame.intersects(lowSettings) == false)
  #expect(narrow.contains(above.frame))

  // Maximized System Settings covering all four sides: stays inside visibleFrame at top-right (above the list area).
  let maximized = CGRect(x: 0, y: 70, width: 1512, height: 875)
  let fallback = FloatingDropPanel.resolveTargetFrame(for: maximized, in: macBook) { _ in 175 }
  #expect(macBook.contains(fallback.frame))
  #expect(fallback.edge == .above)
  #expect(fallback.frame.minY > macBook.midY)

  // Tracking-timeout fallback sits at the bottom center of the visible screen rather than screen center.
  let bottom = FloatingDropPanel.bottomFallbackFrame(in: macBook) { _ in 175 }
  #expect(macBook.contains(bottom))
  #expect(bottom.minY == macBook.minY + 12)
  #expect(abs(bottom.midX - macBook.midX) <= 0.5)
}

@MainActor
@Test
func permissionFlowControllerKeepsPanelHiddenUntilSettingsFrameOrFallbackDeadline() {
  var scheduledDelay: TimeInterval?
  var scheduledAction: (@MainActor () -> Void)?
  var cancelled = false
  var fallbackShownCount = 0
  let controller = PermissionFlowController(
    configuration: .init(promptForAccessibilityTrust: false),
    scheduleFallback: { delay, action in
      scheduledDelay = delay
      scheduledAction = action
      return { cancelled = true }
    },
    presentFallback: { _ in
      fallbackShownCount += 1
    }
  )
  defer { controller.closePanel(returnToPreviousApp: false) }

  controller.showPanel()
  #expect(controller.isPanelVisible == false)
  #expect(scheduledDelay == PermissionFlowController.trackingFallbackDelay)
  #expect(scheduledAction != nil)
  #expect(fallbackShownCount == 0)

  // Advancing to the fallback deadline displays the panel at screen bottom so the user is never stranded.
  scheduledAction?()
  #expect(fallbackShownCount == 1)

  controller.closePanel(returnToPreviousApp: false)
  #expect(cancelled == false)

  // Closing before the deadline cancels the pending fallback timer.
  controller.showPanel()
  #expect(controller.isPanelVisible == false)
  controller.closePanel(returnToPreviousApp: false)
  #expect(cancelled == true)
}

private func macOS(_ major: Int, _ minor: Int, _ patch: Int = 0) -> OperatingSystemVersion {
  OperatingSystemVersion(majorVersion: major, minorVersion: minor, patchVersion: patch)
}

/// A flow at `pane` as macOS `version` has it, System Settings not opened, with this app and the window's steps.
@MainActor
private func flow(_ pane: PermissionFlowPane, on version: OperatingSystemVersion) -> PermissionFlowController {
  let controller = PermissionFlowController(
    configuration: .init(requiredAppURLs: [URL(fileURLWithPath: "/tmp/still.fail Helper.app")]),
    operatingSystemVersion: version,
    scheduleFallback: { _, _ in {} }
  )
  controller.guidanceSteps = [(pane: .screenRecording, granted: pane == .accessibility), (pane: .accessibility, granted: false)]
  controller.currentPane = pane
  return controller
}

@MainActor
@Test(arguments: [PermissionFlowPane.screenRecording, .accessibility])
func theAppIsDraggedIntoTheListUpToMacOS27_2AndChosenFrom27_3(_ pane: PermissionFlowPane) {
  for dragged in [macOS(14, 0), macOS(26, 5), macOS(27, 0), macOS(27, 2), macOS(27, 2, 1)] {
    #expect(flow(pane, on: dragged).pickerGuide == nil)
  }
  for chosen in [macOS(27, 3), macOS(27, 4), macOS(28, 0)] {
    #expect(flow(pane, on: chosen).pickerGuide != nil)
  }
}

// One test of the words: they are the process's, and tests run beside each other.
@MainActor
@Test
func theGuideIsInTheStationsWordsAndNamesThePageAsThisMacOSDoes() throws {
  let before = PermissionFlowLocalizer.words
  defer { PermissionFlowLocalizer.words = before }
  func page(_ version: OperatingSystemVersion) -> String {
    PermissionFlowPane.accessibility.localizedTitle(localeIdentifier: nil, operatingSystemVersion: version)
  }

  PermissionFlowLocalizer.words = [
    "permission_flow.pane.accessibility": "辅助功能",
    "permission_flow.pane.device_control_and_data_access": "设备控制和数据访问",
    "permission_flow.pane.system_and_app_protection_override": "系统与App保护覆盖",
    "permission_flow.picker.accessibility": "点「+」，选 %@。\n点「**覆盖系统保护**」。",
  ]
  #expect(page(macOS(26, 5)) == "辅助功能")
  #expect(page(macOS(27, 2, 1)) == "设备控制和数据访问")
  #expect(page(macOS(27, 3)) == "系统与App保护覆盖")
  let guide = try #require(flow(.accessibility, on: macOS(27, 3)).pickerGuide)
  let steps = guide.steps(appName: "**still.fail** Helper", localeIdentifier: nil)
  #expect(steps.map { String($0.characters) } == ["点「+」，选 **still.fail** Helper。", "点「覆盖系统保护」。"])
  // The button to press stands out, as the app's name does.
  #expect(steps[1].runs.contains { $0.inlinePresentationIntent == .stronglyEmphasized })

  // A station from before the new pages were named: its own word for Accessibility, never English beside its others.
  PermissionFlowLocalizer.words = ["permission_flow.pane.accessibility": "辅助功能"]
  #expect(page(macOS(27, 2)) == "辅助功能")
  #expect(page(macOS(27, 3)) == "辅助功能")

  // The path's button says why to press it, and once pressed where to paste: the control page's + has a menu first.
  PermissionFlowLocalizer.words = [
    "permission_flow.picker.copy_missing": "列表里没有？拷贝应用路径",
    "permission_flow.picker.copied_control": "点「+」›「选取 App…」，按 ⇧⌘G 后粘贴",
    "permission_flow.picker.copied_list": "点「+」，在选取窗口按 ⇧⌘G 后粘贴",
    "permission_flow.picker.failed": "拷贝失败",
    "permission_flow.picker.copy": "拷贝应用路径",
    "permission_flow.picker.paste": "也可以在选取窗口里按 ⇧⌘G，粘贴路径。",
  ]
  func button(_ copied: Bool?, _ pane: PermissionFlowPane = .accessibility) -> String {
    AppPathCopyView.title(copied: copied, pane: pane, localeIdentifier: nil)
  }
  #expect([nil, true, false].map { button($0) } == ["列表里没有？拷贝应用路径", "点「+」›「选取 App…」，按 ⇧⌘G 后粘贴", "拷贝失败"])
  #expect(button(true, .screenRecording) == "点「+」，在选取窗口按 ⇧⌘G 后粘贴")
  // A station from before these: the words it has for the same.
  for key in ["copy_missing", "copied_control", "copied_list"] { PermissionFlowLocalizer.words["permission_flow.picker.\(key)"] = nil }
  #expect([nil, true].map { button($0) } == ["拷贝应用路径", "也可以在选取窗口里按 ⇧⌘G，粘贴路径。"])
}

/// What is up in front of System Settings, as macOS 27.3 has it at each step.
private func windows(_ pane: PermissionFlowPane, at step: Int) -> [GuideWindow] {
  func settings(_ width: CGFloat, _ height: CGFloat) -> GuideWindow {
    GuideWindow(owner: "com.apple.systempreferences", size: CGSize(width: width, height: height))
  }
  let message = GuideWindow(owner: "com.apple.accessibility.universalAccessAuthWarn", size: CGSize(width: 461, height: 181))
  let dialog: [GuideWindow] = switch (pane, step) {
  case (.accessibility, 1): [settings(540, 302)]
  case (.accessibility, 2): [settings(540, 651)]
  case (.screenRecording, 0): [message]
  case (.screenRecording, 2): [settings(260, 190)]
  default: []
  }
  return dialog + [settings(740, 625)]
}

@MainActor
@Test(arguments: [PermissionFlowPane.screenRecording, .accessibility])
func thePanelIsOfOneSizeAtEveryStep(_ pane: PermissionFlowPane) {
  let controller = flow(pane, on: macOS(27, 3))
  var now = 0.0
  controller.now = { now }
  controller.guideForTest()
  defer { controller.closePanel() }
  let panel = FloatingDropPanel(controller: controller)
  defer { panel.close() }
  for width in [CGFloat(360), 330, 258, 222] {
    controller.guideForTest()
    let first = panel.measuredPanelHeight(for: width)
    // In the list for chosen apps alone: its first step says to take it out.
    controller.hasChosenAppsOnly = true
    #expect(panel.measuredPanelHeight(for: width) == first)
    controller.hasChosenAppsOnly = false
    for step in 0..<3 {
      controller.follow(windows(pane, at: step))
      now += 1
      controller.follow(windows(pane, at: step))
      #expect(controller.progress.step == step)
      #expect(panel.measuredPanelHeight(for: width) == first)
    }
    controller.grantsLooked(at: [pane: true], began: 0)
    controller.follow(windows(.fullDiskAccess, at: 0))
    now += 1
    controller.follow(windows(.fullDiskAccess, at: 0))
    #expect(controller.progress.isDone)
    #expect(panel.measuredPanelHeight(for: width) == first)
  }
}

@MainActor
@Test(arguments: [PermissionFlowPane.screenRecording, .accessibility])
func thePanelIsAsTallAsItsStepsAtEveryWidthItIsGiven(_ pane: PermissionFlowPane) {
  func height(_ version: OperatingSystemVersion, _ width: CGFloat) -> CGFloat {
    let controller = flow(pane, on: version)
    let panel = FloatingDropPanel(controller: controller)
    defer { panel.close() }
    let height = panel.measuredPanelHeight(for: width)
    // What it shows, laid out in that width, needs no more than that.
    let shown = NSHostingView(rootView: PermissionFlowPanelView(controller: controller).frame(width: width))
    #expect(shown.fittingSize.height <= height + 0.5)
    return height
  }
  #expect(height(macOS(27, 3), 336) > height(macOS(27, 2), 336))
  #expect(height(macOS(27, 3), 234) > height(macOS(27, 3), 336))
}

/// What a person presses in System Settings while the steps are up, as macOS 27.3 lays it out: the lists right of its
/// sidebar with their + and switches, and its dialogs' buttons, 100 pt inside its window and down to 80 pt below it.
private func pressed(in settings: CGRect) -> [CGRect] {
  [
    CGRect(x: settings.minX + 230, y: settings.minY, width: settings.width - 230, height: settings.height),
    CGRect(x: settings.minX + 100, y: settings.minY - 80, width: settings.width - 200, height: 295),
  ]
}

@MainActor
@Test(arguments: [PermissionFlowPane.screenRecording, .accessibility])
func theStepsNeverCoverWhatIsPressedInSystemSettings(_ pane: PermissionFlowPane) {
  let panel = FloatingDropPanel(controller: flow(pane, on: macOS(27, 3)))
  defer { panel.close() }
  // The height at each width, laid out once.
  var heights: [CGFloat: CGFloat] = [:]
  func height(_ width: CGFloat) -> CGFloat {
    if let known = heights[width] { return known }
    let height = panel.measuredPanelHeight(for: width)
    heights[width] = height
    return height
  }
  let settings = CGSize(width: 740, height: 625)
  // A display 1024 pt wide (its menu bar and Dock left out), a 13" and a 14" MacBook, an external one.
  for screen in [
    CGRect(x: 0, y: 70, width: 1024, height: 673), CGRect(x: 0, y: 70, width: 1280, height: 705),
    CGRect(x: 0, y: 70, width: 1512, height: 875), CGRect(x: -2560, y: 60, width: 2560, height: 1350),
  ] {
    // System Settings at every place it fits, whole points apart.
    for x in stride(from: screen.minX, through: screen.maxX - settings.width, by: 4) {
      for y in stride(from: screen.minY, through: screen.maxY - settings.height, by: 24) {
        let window = CGRect(origin: CGPoint(x: x, y: y), size: settings)
        let placed = FloatingDropPanel.resolveGuideFrame(for: window, in: screen, measureHeight: height)
        #expect(screen.contains(placed.frame), "\(window) in \(screen)")
        for area in pressed(in: window) {
          #expect(!placed.frame.intersects(area), "\(placed.frame) over \(area), System Settings at \(window) in \(screen)")
        }
        #expect(placed.edge == (placed.frame.minX > window.maxX ? .right : .left))
      }
    }
  }
}

@MainActor
@Test
func onANarrowScreenTheStepsLeaveTheDialogsTitleToBeReadWhereThereIsRoom() {
  // System Settings where it opens on a display 1024 pt wide, and the title of the warnings in it.
  let screen = CGRect(x: 0, y: 70, width: 1024, height: 668)
  let window = CGRect(x: 141, y: 60, width: 740, height: 625)
  let title = CGRect(x: window.minX + 100, y: window.maxY - 220, width: window.width - 200, height: 50)
  let panel = FloatingDropPanel(controller: flow(.accessibility, on: macOS(27, 3)))
  defer { panel.close() }
  let placed = FloatingDropPanel.resolveGuideFrame(for: window, in: screen) { panel.measuredPanelHeight(for: $0) }
  #expect(screen.contains(placed.frame))
  #expect(!placed.frame.intersects(title), "\(placed.frame) over \(title)")
}

/// The waits a flow began, each let go of on its own and made due by the test.
@MainActor
private final class Waits {
  private(set) var begun: [(delay: TimeInterval, due: @MainActor () -> Void)] = []
  private(set) var letGo: Set<Int> = []

  func begin(_ delay: TimeInterval, _ due: @escaping @MainActor () -> Void) -> () -> Void {
    let at = begun.count
    begun.append((delay, due))
    return { [unowned self] in letGo.insert(at) }
  }
}

@MainActor
@Test
func macOSIsAskedForTheScreenOnlyWhileItsStepsAreShown() {
  var happened: [String] = []
  func controller(_ version: OperatingSystemVersion, _ waits: Waits) -> PermissionFlowController {
    let controller = PermissionFlowController(
      operatingSystemVersion: version, scheduleFallback: waits.begin, presentFallback: { _ in happened.append("shown") })
    controller.requestAccess = { happened.append("asked \($0)") }
    controller.currentPane = .screenRecording
    return controller
  }

  // System Settings is not found: until the panel is put up without it, its own wait is the only one.
  let waits = Waits()
  let flow = controller(macOS(27, 3), waits)
  flow.showPanel()
  #expect(waits.begun.map(\.delay) == [PermissionFlowController.trackingFallbackDelay])
  waits.begun[0].due()
  #expect(happened == ["shown"])
  #expect(waits.begun.map(\.delay) == [PermissionFlowController.trackingFallbackDelay, PermissionFlowController.requestDelay])
  waits.begun[1].due()
  #expect(happened == ["shown", "asked \(PermissionFlowPane.screenRecording)"])

  // Closed before it was due: the request is let go of, and refused even where it comes all the same.
  happened = []
  flow.showPanel()
  waits.begun[2].due()
  #expect(waits.begun.count == 4 && !waits.letGo.contains(3))
  flow.closePanel()
  #expect(waits.letGo.contains(3))
  waits.begun[3].due()
  #expect(happened == ["shown"])
  #expect(flow.isGuiding == false)

  // Closed before the panel was up: its wait is let go of, and no request's begins.
  flow.showPanel()
  flow.closePanel()
  #expect(waits.letGo.contains(4))
  waits.begun[4].due()
  #expect(waits.begun.count == 5)

  // On to another step before it was due.
  happened = []
  flow.showPanel()
  waits.begun[5].due()
  flow.currentPane = .accessibility
  waits.begun[6].due()
  #expect(happened == ["shown"])
  // (that step's own showing lets go of it too, and asks for nothing)
  flow.showPanel()
  #expect(waits.letGo.contains(6))
  waits.begun[7].due()
  #expect(waits.begun.count == 8)
  flow.closePanel()

  // Up to 27.2 the app is dragged into the list: nothing is asked of macOS.
  let earlier = Waits()
  let dragged = controller(macOS(27, 2), earlier)
  dragged.showPanel()
  earlier.begun[0].due()
  #expect(earlier.begun.count == 1)
  dragged.closePanel()
}

@MainActor
@Test
func theRequestWaitsFromTheFirstTimeThePanelIsBesideSystemSettings() {
  let waits = Waits()
  var asked = 0
  let flow = PermissionFlowController(operatingSystemVersion: macOS(27, 3), scheduleFallback: waits.begin, presentFallback: { _ in })
  flow.requestAccess = { _ in asked += 1 }
  flow.currentPane = .screenRecording
  flow.showPanel()
  defer { flow.closePanel() }
  let settings = CGRect(x: 100, y: 200, width: 715, height: 520)
  flow.presentPanel(for: settings)
  // Its own wait is over with that; the window moved about begins no other.
  #expect(waits.letGo == [0])
  flow.presentPanel(for: settings.offsetBy(dx: 40, dy: 0))
  #expect(waits.begun.map(\.delay) == [PermissionFlowController.trackingFallbackDelay, PermissionFlowController.requestDelay])
  waits.begun[1].due()
  flow.presentPanel(for: settings)
  #expect(waits.begun.count == 2 && asked == 1)
}

/// A window's model whose looks at the grants are answered by the test, and whose beat before closing is over at once.
@MainActor
private final class Looks {
  var waiting: [@MainActor ([String: Any]?) -> Void] = []
  private(set) var closed = 0
  private(set) lazy var model = PermissionsModel(look: { [unowned self] in waiting.append($0) }, beat: {})

  init(_ asked: [Grant]) {
    model.asked = asked
    model.onAllGranted = { [unowned self] in closed += 1 }
  }

  func answer(_ fresh: [String: Any]?) { waiting.removeFirst()(fresh) }

  /// The look that follows the beat, once it is asked for.
  func beatOver() async {
    while waiting.isEmpty { await Task.yield() }
  }
}

@MainActor
@Test
func aGrantTakenBackIsShownSoAndKeepsTheWindowOpen() async {
  let looks = Looks([.screenRecording, .accessibility])
  let all: [String: Any] = ["capture": true, "control": true]
  looks.model.refresh()
  looks.answer(all)
  #expect(looks.model.allGranted)
  // Taken back in the beat before the window closes: the look then finds it, and nothing closes.
  await looks.beatOver()
  #expect(looks.closed == 0)
  looks.answer(["capture": false, "control": true])
  #expect(looks.model.isGranted(.screenRecording) == false)
  #expect(looks.closed == 0)

  // No answer (the process ended at its deadline) says nothing of the grants and closes nothing.
  looks.model.refresh()
  looks.answer(all)
  await looks.beatOver()
  looks.answer(nil)
  #expect(looks.model.allGranted)
  #expect(looks.closed == 0)
  // It is asked again all the same, and what it then hears stands.
  looks.model.refresh()
  looks.answer(["capture": true, "control": false])
  #expect(looks.model.isGranted(.accessibility) == false)
  #expect(looks.closed == 0)

  looks.model.refresh()
  looks.answer(all)
  await looks.beatOver()
  looks.answer(all)
  #expect(looks.closed == 1)
}

@MainActor
@Test
func controlOfChosenAppsAloneIsNoGrant() {
  let looks = Looks([.screenRecording, .accessibility])
  looks.model.words = [
    "captureWhy": "capture note",
    "controlWhy": "control note",
    "controlChosenWhy": "remove first",
  ]
  var chosen: [Bool] = []
  var changed: [[PermissionsModel.Row]] = []
  looks.model.onChosenApps = { chosen.append($0) }
  looks.model.onRowsChanged = { changed.append($0) }
  func look(_ fresh: [String: Any]?) {
    looks.model.refresh()
    looks.answer(fresh)
  }
  look(["capture": false, "control": false, "controlChosen": true])
  #expect(!looks.model.allGranted && looks.closed == 0)
  #expect(looks.model.controlChosen == true)
  #expect(changed.count == 1)
  #expect(looks.model.note(for: looks.model.rows[0]) == "capture note")
  #expect(looks.model.note(for: looks.model.rows[1]) == "remove first")
  // Repeated unchanged state emits nothing.
  look(["capture": false, "control": false, "controlChosen": true])
  #expect(changed.count == 1)
  // Taken out of the list: only controlChosen flips, still notifies once.
  look(["capture": false, "control": false, "controlChosen": false])
  #expect(looks.model.controlChosen == false)
  #expect(changed.count == 2)
  #expect(looks.model.note(for: looks.model.rows[1]) == "control note")
  look(["capture": false, "control": false, "controlChosen": false])
  #expect(changed.count == 2)
  // Back to chosen-only, then both rows and controlChosen change at once: notifies once.
  look(["capture": false, "control": false, "controlChosen": true])
  #expect(looks.model.controlChosen == true)
  #expect(changed.count == 3)
  look(["capture": true, "control": true, "controlChosen": false])
  #expect(looks.model.allGranted)
  #expect(looks.model.controlChosen == false)
  #expect(changed.count == 4)
  #expect(looks.model.note(for: looks.model.rows[1]) == "control note")
  // Stale controlChosen true when granted is ignored.
  look(["capture": true, "control": true, "controlChosen": true])
  #expect(looks.model.controlChosen == false)
  #expect(changed.count == 4)
  #expect(looks.model.note(for: looks.model.rows[1]) == "control note")
  // Non-boolean JSON values are rejected strictly.
  looks.model.asked = [.accessibility]
  changed = []
  for bogus in [1, NSNumber(value: 1), NSNumber(value: 1.0), "true", NSNull()] as [Any] {
    look(["control": false, "controlChosen": bogus])
    #expect(looks.model.controlChosen == false)
    #expect(looks.model.note(for: looks.model.rows[0]) == "control note")
  }
  #expect(changed.count == 1)
  // Reopening clears controlChosen and the reused floating guide before the first reply arrives (or if it is nil).
  let flow = PermissionFlowController(configuration: .init(promptForAccessibilityTrust: false))
  defer { flow.closePanel(returnToPreviousApp: false) }
  looks.model.onChosenApps = { [weak flow] value in
    chosen.append(value)
    flow?.hasChosenAppsOnly = value
  }
  look(["control": false, "controlChosen": true])
  #expect(looks.model.controlChosen == true)
  #expect(flow.hasChosenAppsOnly == true)
  looks.model.refresh()
  looks.model.stopPolling()
  looks.model.reset()
  #expect(looks.model.controlChosen == false)
  #expect(flow.hasChosenAppsOnly == false)
  #expect(looks.model.note(for: .init(grant: .accessibility, granted: false)) == "control note")
  looks.model.asked = [.accessibility]
  looks.answer(["control": false, "controlChosen": true])
  #expect(looks.model.controlChosen == false)
  #expect(flow.hasChosenAppsOnly == false)
  look(nil)
  #expect(looks.model.controlChosen == false)
  #expect(flow.hasChosenAppsOnly == false)
  #expect(chosen == [true, true, false, false, true, false, false, false, false, false, false, false, true, false])
}

@MainActor
@Test
func theStepsOfAGrantStayUntilSystemSettingsIsAnswered() async {
  let looks = Looks([.screenRecording, .accessibility])
  var opened: [Grant] = []
  var dialog = true
  looks.model.onAuthorize = { opened.append($0) }
  looks.model.isAnswering = { first in first || dialog }
  looks.model.authorize(.screenRecording)
  func look(_ capture: Bool, _ control: Bool) {
    looks.model.refresh()
    looks.answer(["capture": capture, "control": control])
  }
  // Allowed: macOS then asks to quit the app. Its steps say to answer Later, so they stay up for that.
  look(true, false)
  #expect(looks.model.isGranted(.screenRecording))
  look(true, false)
  #expect(opened == [.screenRecording])
  dialog = false
  look(true, false)
  #expect(opened == [.screenRecording, .accessibility])
  // The last one's: the window stays for it too.
  dialog = true
  look(true, true)
  look(true, true)
  #expect(looks.waiting.isEmpty && looks.closed == 0)
  dialog = false
  look(true, true)
  await looks.beatOver()
  looks.answer(["capture": true, "control": true])
  #expect(looks.closed == 1)
}

@MainActor
@Test
func aGuideThePersonClosedDoesNotComeBackByItself() {
  for closedWithADialogOpen in [false, true] {
    let looks = Looks([.screenRecording, .accessibility])
    var opened: [Grant] = []
    var guiding = false
    var dialog = closedWithADialogOpen
    looks.model.onAuthorize = {
      opened.append($0)
      guiding = true
    }
    looks.model.isGuiding = { guiding }
    // (as the window has it: an answer is waited for only while the steps are up)
    looks.model.isAnswering = { first in guiding && (first || dialog) }
    func look(_ fresh: [String: Any]) {
      looks.model.refresh()
      looks.answer(fresh)
    }
    looks.model.authorize(.screenRecording)
    if closedWithADialogOpen { look(["capture": true, "control": false]) }
    // Its ×, while a look is under way or macOS still asks to quit the app.
    looks.model.refresh()
    guiding = false
    looks.answer(["capture": true, "control": false])
    dialog = false
    look(["capture": true, "control": false])
    #expect(looks.model.isGranted(.screenRecording))
    #expect(opened == [.screenRecording])
    // The next one is a press of its own Allow, and leads on as before.
    looks.model.authorize(.accessibility)
    #expect(opened == [.screenRecording, .accessibility])
  }
}

/// When the guide is closed, by its × or as System Settings quits.
private enum ClosedEarly: CaseIterable { case whileADialogIsUp, justAfterTheDialog, beforeTheGrantIsSeen }

// The guide's steps are followed only while it is up: closed before they were shown done, they never will be.
@MainActor
@Test(arguments: ClosedEarly.allCases, [Grant.screenRecording, .accessibility])
private func aGuideClosedEarlyHoldsTheWindowNoLonger(_ early: ClosedEarly, _ grant: Grant) async throws {
  let pane = try #require(grant.pane)
  let guide = flow(pane, on: macOS(27, 3))
  var now = 0.0
  guide.now = { now }
  let looks = Looks([grant])
  var dialog = true
  // (as the window has them: Permissions.show)
  looks.model.onAuthorize = { _ in guide.guideForTest() }
  looks.model.isAnswering = { first in guide.saysSteps && (first || guide.isFinishing || dialog) }
  looks.model.onLooked = { rows, ago in guide.grantsLooked(at: [pane: rows[0].granted], began: ago) }
  looks.model.isGuiding = { guide.isGuiding }
  func look() {
    looks.model.refresh()
    looks.answer(["capture": true, "control": true])
  }

  looks.model.authorize(grant)
  guide.follow(windows(pane, at: 2))
  if early != .beforeTheGrantIsSeen { look() }
  if early != .whileADialogIsUp {
    dialog = false
    guide.follow(windows(.fullDiskAccess, at: 0))
    now += GuideProgress.hold / 2
    guide.follow(windows(.fullDiskAccess, at: 0))
  }
  if early != .beforeTheGrantIsSeen {
    // Up, it holds the window.
    look()
    #expect(guide.isFinishing && looks.waiting.isEmpty)
  }

  guide.closePanel()
  look()
  look()
  // The look that follows the beat. (Counted, not waited for: held, the window begins no beat and none would come.)
  for _ in 0..<100 where looks.waiting.isEmpty { await Task.yield() }
  try #require(!looks.waiting.isEmpty, "the window still waits for the guide")
  looks.answer(["capture": true, "control": true])
  #expect(looks.closed == 1)
}

@MainActor
@Test
func aWindowOpenedAnewKeepsNothingAnEarlierOneSaw() {
  let looks = Looks([.screenRecording])
  looks.model.refresh()
  looks.answer(["capture": true])
  #expect(looks.model.allGranted)
  looks.model.refresh()
  looks.model.stopPolling()
  looks.model.reset()
  looks.model.asked = [.screenRecording]
  #expect(looks.model.allGranted == false)
  // The earlier window's look comes only now.
  looks.answer(["capture": true])
  #expect(looks.model.allGranted == false)
  looks.model.stopPolling()
}

@Test
func aLookAtTheGrantsEndsAtItsDeadline() {
  let before = Date()
  #expect(Status.fresh(executable: "/bin/sleep", arguments: ["60"], deadline: 0.1) == nil)
  #expect(Date().timeIntervalSince(before) < 30)
  #expect(Status.fresh(executable: "/bin/echo", arguments: [#"{"capture":true}"#])?["capture"] as? Bool == true)
}

@MainActor
@Test
func thePathIsCopiedAsAChooserTakesIt() {
  let pasteboard = NSPasteboard.withUniqueName()
  defer { pasteboard.releaseGlobally() }
  let app = URL(fileURLWithPath: "/tmp/data dir/still.fail Helper.app")
  #expect(AppPathCopyView.copyPath(app, to: pasteboard))
  #expect(pasteboard.string(forType: .string) == "/tmp/data dir/still.fail Helper.app")
}

@MainActor
@Test
func aWindowOpenedAnewShowsNoStepOfTheGuideAsDone() {
  // The flow is kept from one window to the next.
  let guide = flow(.screenRecording, on: macOS(27, 2))
  let looks = Looks([.screenRecording, .accessibility])
  Permissions.guide(guide, by: looks.model)
  let granted = { guide.guidanceSteps.map(\.granted) }
  #expect(granted() == [false, false])
  looks.model.refresh()
  looks.answer(["capture": true, "control": false])
  #expect(granted() == [true, false])
  looks.model.stopPolling()
  // Taken back while no window was up, and asked again: the first look changes no row.
  looks.model.reset()
  looks.model.asked = [.screenRecording, .accessibility]
  #expect(granted() == [false, false])
  looks.model.refresh()
  looks.answer(["capture": false, "control": false])
  #expect(granted() == [false, false])
  // Another grant asked while the window is up has its step at once.
  looks.model.asked = [.accessibility]
  #expect(guide.guidanceSteps.map(\.pane) == [.accessibility])
}
