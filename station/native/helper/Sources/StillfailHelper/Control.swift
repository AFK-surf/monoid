// Whether this app may drive the Mac: post the mouse and the keys.
//
// From macOS 27.3 a person may allow it for single apps alone (Choose Apps). Accessibility's plain answer is yes for
// those too, and what is posted to any other app reaches nothing. macOS has a question of its own for every app, which it
// answers a running process as it is now: a grant given, narrowed or taken back is seen at the next one.
import ApplicationServices
import CoreGraphics
import Foundation

enum Control: Equatable {
  case no
  /// The apps a person chose alone: not granted, and macOS offers every app only as this one is added to its list anew.
  case chosenApps
  case everyApp

  static func now() -> Control { now(plain: AXIsProcessTrusted, everyApp: asksEveryApp, posts: CGPreflightPostEventAccess) }

  /// `everyApp`: macOS's question for every app, nil where it has none. macOS 27.3 and later without it: the right to post
  /// events says it, though a process keeps its first answer to that; this app starts again once a new process has it.
  static func now(
    on version: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion,
    plain: () -> Bool, everyApp: (() -> Bool)?, posts: () -> Bool
  ) -> Control {
    guard (version.majorVersion, version.minorVersion) >= (27, 3) else { return posts() || plain() ? .everyApp : .no }
    guard plain() else { return .no }
    return (everyApp?() ?? posts()) ? .everyApp : .chosenApps
  }

  /// Read by name: neither an older SDK nor an older macOS has the words of the question.
  private static let asksEveryApp: (() -> Bool)? = {
    func word(_ name: String) -> CFString? {
      CFBundleGetBundleWithIdentifier("com.apple.ApplicationServices" as CFString)
        .flatMap { CFBundleGetDataPointerForName($0, name as CFString) }?
        .load(as: CFString?.self)
    }
    guard let target = word("kAXTrustedCheckOptionTargetBundleIdentifier"),
          let every = word("kAXTrustedCheckTargetAllApplications") else { return nil }
    let question = [target: every] as CFDictionary
    return { AXIsProcessTrustedWithOptions(question) }
  }()
}
