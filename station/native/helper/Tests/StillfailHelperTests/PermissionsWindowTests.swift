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
    "permission_flow.picker.accessibility": "点「+」，选 %@。",
  ]
  #expect(page(macOS(26, 5)) == "辅助功能")
  #expect(page(macOS(27, 2, 1)) == "设备控制和数据访问")
  #expect(page(macOS(27, 3)) == "系统与App保护覆盖")
  let guide = try #require(flow(.accessibility, on: macOS(27, 3)).pickerGuide)
  #expect(String(guide.instructions(appName: "still.fail Helper", localeIdentifier: nil).characters) == "点「+」，选 still.fail Helper。")

  // A station from before the new pages were named: its own word for Accessibility, never English beside its others.
  PermissionFlowLocalizer.words = ["permission_flow.pane.accessibility": "辅助功能"]
  #expect(page(macOS(27, 2)) == "辅助功能")
  #expect(page(macOS(27, 3)) == "辅助功能")
}

@MainActor
@Test(arguments: [PermissionFlowPane.screenRecording, .accessibility])
func thePanelIsAsTallAsItsGuideAtEveryWidthItIsGiven(_ pane: PermissionFlowPane) {
  func height(_ version: OperatingSystemVersion, _ width: CGFloat) -> CGFloat {
    let controller = flow(pane, on: version)
    let panel = FloatingDropPanel(controller: controller)
    defer { panel.close() }
    // System Settings with its 230 pt sidebar and room below: the panel is `width` wide there.
    panel.prepareLaunch(from: .zero, to: CGRect(x: 0, y: 2000, width: width + 230, height: 600))
    let frame = panel.launchFrame(at: 1)
    // What it shows, laid out in that width, needs no more than that.
    let shown = NSHostingView(rootView: PermissionFlowPanelView(controller: controller).frame(width: frame.width))
    #expect(shown.fittingSize.height <= frame.height + 0.5)
    return frame.height
  }
  #expect(height(macOS(27, 3), 485) > height(macOS(27, 2), 485))
  #expect(height(macOS(27, 3), 240) > height(macOS(27, 3), 485))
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
