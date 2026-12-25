// What this process may do, and which process macOS asks about for it.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import IOKit

enum Status {
  static func inputAllowed() -> Bool {
    Control.now() == .everyApp
  }

  /// Whether this Mac is showing its lock screen: its password field ignores ⌘V and shares no pasteboard.
  static func screenLocked() -> Bool {
    if let session = CGSessionCopyCurrentDictionary() as? [String: Any],
       (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true {
      return true
    }
    let root = IORegistryGetRootEntry(kIOMainPortDefault)
    if root != 0 {
      defer { IOObjectRelease(root) }
      if let locked = IORegistryEntryCreateCFProperty(root, "IOConsoleLocked" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? Bool,
         locked {
        return true
      }
    }
    return false
  }

  /// This process's grants as macOS has them now, the main display, and who macOS asks about.
  static func now() -> [String: Any] {
    let control = Control.now()
    return [
      "capture": CGPreflightScreenCaptureAccess(),
      "control": control == .everyApp,
      // (macOS 27.3 on, Control.swift)
      "controlChosen": control == .chosenApps,
      "microphone": Files.microphone(),
      "responsible": responsible(),
      "display": display(CGMainDisplayID()),
      "app": Bundle.main.bundlePath,
      "files": Files.grants(),
    ]
  }

  /// Where the deadline of a look waits: a queue of its own. The shared one gives it no thread while other work holds
  /// all the threads it may have.
  private static let deadlines = DispatchQueue(label: "fail.still.helper.status-deadline")

  /// The grants as a process started now would have them: asked of a new process (this executable's `status`), as a
  /// running one keeps what it had when it started. Its parent's (this app's) are what it reports. nil where that
  /// process says nothing by `deadline`, which ends it.
  static func fresh(
    executable: String? = Bundle.main.executablePath, arguments: [String] = ["status"], deadline: TimeInterval = 5
  ) -> [String: Any]? {
    guard let executable else { return nil }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    do {
      try process.run()
    } catch {
      return nil
    }
    // timer: macOS's permission daemon may not answer it.
    let late = DispatchWorkItem { if process.isRunning { kill(process.processIdentifier, SIGKILL) } }
    deadlines.asyncAfter(deadline: .now() + deadline, execute: late)
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    late.cancel()
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  }

  /// The process macOS asks about for this one: LaunchServices made this app its own; a process started by another
  /// is that one's (the station's launcher, under launchd).
  static func responsible() -> [String: Any] {
    typealias Responsible = @convention(c) (pid_t) -> pid_t
    var pid = getpid()
    if let handle = dlopen(nil, RTLD_NOW), let symbol = dlsym(handle, "responsibility_get_pid_responsible_for_pid") {
      pid = unsafeBitCast(symbol, to: Responsible.self)(getpid())
    }
    var path = executablePath(pid) ?? ""
    // An app's process: it is the app that System Settings lists.
    if let range = path.range(of: ".app/Contents/MacOS/") { path = String(path[..<range.lowerBound]) + ".app" }
    var name = (path as NSString).lastPathComponent
    if name.hasSuffix(".app") {
      name = (Bundle(path: path)?.object(forInfoDictionaryKey: "CFBundleName") as? String) ?? String(name.dropLast(4))
    }
    return ["pid": Int(pid), "path": path, "name": name]
  }

  static func executablePath(_ pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: 4096)
    if proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 { return String(cString: buffer) }
    // A process whose file was moved away since (updated in place): its executable path as it was started.
    var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
    var size = 0
    if sysctl(&mib, 3, nil, &size, nil, 0) != 0 || size <= 4 { return nil }
    var args = [UInt8](repeating: 0, count: size)
    if sysctl(&mib, 3, &args, &size, nil, 0) != 0 { return nil }
    guard let end = args[4..<size].firstIndex(of: 0) else { return nil }
    return String(decoding: args[4..<end], as: UTF8.self)
  }

  static func display(_ id: CGDirectDisplayID) -> [String: Any] {
    let bounds = CGDisplayBounds(id)
    let mode = CGDisplayCopyDisplayMode(id)
    return [
      "id": Int(id),
      "width": mode?.pixelWidth ?? Int(bounds.width),
      "height": mode?.pixelHeight ?? Int(bounds.height),
      "points": ["x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height],
    ]
  }
}
