// Each desktop view selects its own capture source. A display and a window can have the same numeric id.
import AppKit
@preconcurrency import ScreenCaptureKit

enum DesktopPick {
  case display(CGDirectDisplayID)
  case window(CGWindowID?)
  case refresh
  case reframe
}

struct DesktopDisplay: Equatable {
  let id: CGDirectDisplayID
  let name: String
  var bounds: CGRect = .zero

  var info: [String: Any] { ["id": Int(id), "name": name] }

  /// NSScreen gives one name per extended desktop. Put the main display first and number identical monitors.
  @MainActor static func available(_ displays: [SCDisplay]) -> [DesktopDisplay] {
    let screens = NSScreen.screens.compactMap { screen -> DesktopDisplay? in
      guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32,
        CGDisplayMirrorsDisplay(id) == kCGNullDirectDisplay else { return nil }
      return DesktopDisplay(id: id, name: screen.localizedName, bounds: CGDisplayBounds(id))
    }
    return choices(screens, captured: Set(displays.map(\.displayID)), main: CGMainDisplayID())
  }

  static func choices(_ screens: [DesktopDisplay], captured: Set<CGDirectDisplayID>, main: CGDirectDisplayID) -> [DesktopDisplay] {
    let available = screens.filter { captured.contains($0.id) }.sorted {
      if ($0.id == main) != ($1.id == main) { return $0.id == main }
      return $0.id < $1.id
    }
    return available.prefix(16).enumerated().map { index, screen in
      DesktopDisplay(id: screen.id, name: "\(index + 1) · \(screen.name)", bounds: screen.bounds)
    }
  }

  /// For a spanning window, use the display that contains most of it. The main display wins a tie
  /// and also receives windows outside the current desktop.
  static func owner(of frame: CGRect, in displays: [DesktopDisplay]) -> CGDirectDisplayID? {
    var best = displays.first?.id
    var area: CGFloat = 0
    for display in displays {
      let overlap = frame.intersection(display.bounds)
      if !overlap.isNull && overlap.width * overlap.height > area {
        area = overlap.width * overlap.height
        best = display.id
      }
    }
    return best
  }

  static func resolve(_ current: CGDirectDisplayID, in displays: [DesktopDisplay]) -> CGDirectDisplayID? {
    displays.contains { $0.id == current } ? current : displays.first?.id
  }
}
