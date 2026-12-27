// The helper's Unix socket (main.swift says its requests): listened on as Cue's Computer Use daemon does
// (CommaComputerUseSocketServer.swift: bound under a private name, then renamed into place, so the path never names a
// socket that refuses), each connection one request after the token.
import AppKit
import CoreGraphics
import Foundation

/// Nobody connected for this long: the helper ends (the station starts it again when it needs it).
let IDLE: TimeInterval = 30 * 60

final class Daemon {
  let socketPath: String
  let token: String
  private var server: Int32 = -1
  private let lock = NSLock()
  private var connections = 0
  private var lastSeen = Date()
  /// What this process may do, as it was when it started: a grant since takes effect once it starts again.
  let started: (capture: Bool, control: Bool)
  /// The folder grants as they were when it started (Files.grants()).
  let startedFiles: [String: String]
  /// The station's watches (`watch`), told when a grant changes.
  private var watchers: [Channel] = []
  /// What goes on through this process and ends with it: the screens watched, QCC's programs.
  private var views = 0
  private var programs = 0
  /// To start again once what goes on is over (`whenIdle`): for a grant, or to be replaced by the version waiting.
  private var waiting: (grant: Bool, update: Bool) = (false, false)
  /// Which start again it is on, 0 none: from the judgment that nothing goes on (made under the same `lock`) until this
  /// process ends, or could not and serves on. Nothing that would end with it is begun meanwhile (`during`).
  private var startingAgain = 0
  private var startsAgain = 0
  /// How long starting again may take, its version put in place and macOS's opening of it together.
  static let againLimit: TimeInterval = 30

  init(socketPath: String, token: String) {
    self.socketPath = socketPath
    self.token = token
    started = (CGPreflightScreenCaptureAccess(), Status.inputAllowed())
    startedFiles = Files.grants()
  }

  /// `body` while a screen is watched (`view`) or QCC runs through this process; false, and nothing begun, where it is
  /// starting again: whoever asked asks the next one.
  private func during(view: Bool, _ body: () -> Void) -> Bool {
    lock.lock()
    let begins = startingAgain == 0
    if begins { if view { views += 1 } else { programs += 1 } }
    lock.unlock()
    guard begins else { return false }
    body()
    lock.lock()
    if view { views -= 1 } else { programs -= 1 }
    lock.unlock()
    startAgainWhereWaiting()
    return true
  }
  /// (`pid`: this process, which answers until it goes: whoever asks waits for another)
  private static let startingAgainSaid: [String: Any] = ["error": "\(Product.name) Helper is starting again", "code": "restart", "pid": Int(getpid())]

  /// Whether this app may start again now. For a grant, not while QCC runs, whose program would end with it (a screen's
  /// view is opened again by itself, and wants the grant); to be replaced by another version, with neither going on.
  /// Both waiting, it is replaced too while a screen is watched: the grant ends that view anyway, once instead of twice.
  static func mayStartAgain(grant: Bool, update: Bool, views: Int, programs: Int) -> Bool {
    programs == 0 && (grant || (update && views == 0))
  }

  /// This app again for a grant, or as the version waiting beside it (`Install.update`), at once or as soon as it may.
  func whenIdle(grant: Bool = false, update: Bool = false) {
    lock.lock()
    waiting = (waiting.grant || grant, waiting.update || update)
    lock.unlock()
    startAgainWhereWaiting()
  }

  /// Whether a grant is taken up at once; not while QCC runs, and whoever wants it then is told.
  var startsAgainAtOnce: Bool {
    lock.lock()
    defer { lock.unlock() }
    return Self.mayStartAgain(grant: true, update: false, views: views, programs: programs)
  }
  static let afterQcc = "\(Product.name) Helper uses the new permission after you close Quick control computer on this Mac"

  private func startAgainWhereWaiting() {
    lock.lock()
    let (grant, update) = waiting
    let now = startingAgain == 0 && Self.mayStartAgain(grant: grant, update: update, views: views, programs: programs)
    if now {
      waiting = (false, false)
      startsAgain += 1
      startingAgain = startsAgain
    }
    let turn = startingAgain
    lock.unlock()
    guard now else { return }
    // timer: a deadline, so an app that is not opened again (macOS never says so) ends, for whoever needs it to start
    after(Self.againLimit) { [self] in
      lock.lock()
      let still = startingAgain == turn
      lock.unlock()
      if still { ends("not started again within \(Int(Self.againLimit)) s") }
    }
    apart { [self] in
      // (the one waiting is put in its place by the one it replaces, which is about to end)
      if update {
        do {
          try updates()
        } catch {
          FileHandle.standardError.write(Data("stillfail-helper: not updated: \(error)\n".utf8))
          // Nothing to start again for: it serves on as it is, and takes up what was asked of it meanwhile.
          if !grant {
            lock.lock()
            startingAgain = 0
            lock.unlock()
            startAgainWhereWaiting()
            return
          }
        }
      }
      again(self)
    }
  }

  /// What starting again does outside this class (a test's its own): the work off this thread, its deadline, the version
  /// waiting put in its place, the next process, and this one's end with why.
  var apart: (@escaping () -> Void) -> Void = { DispatchQueue.global().async(execute: $0) }
  var after: (TimeInterval, @escaping () -> Void) -> Void = { Deadlines.queue.asyncAfter(deadline: .now() + $0, execute: $1) }
  var updates: () throws -> Void = { try Install(directory: URL(fileURLWithPath: home, isDirectory: true)).update() }
  var again: (Daemon) -> Void = { daemon in DispatchQueue.main.async { daemon.restart() } }
  var ends: (String?) -> Void = { why in
    if let why { FileHandle.standardError.write(Data("stillfail-helper: \(why)\n".utf8)) }
    exit(0)
  }

  /// Every watch told `event` (a JSON line after its `{ok}`).
  func notify(_ event: [String: Any]) {
    lock.lock()
    let all = watchers
    lock.unlock()
    for channel in all { channel.line(event) }
  }

  func start() throws {
    let directory = (socketPath as NSString).deletingLastPathComponent
    try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let staging = (directory as NSString).appendingPathComponent(".helper-\(getpid())")
    unlink(staging)
    guard socketPath.utf8CString.count <= 104, staging.utf8CString.count <= 104 else { throw HelperError("socket path too long: \(socketPath)") }
    server = socket(AF_UNIX, SOCK_STREAM, 0)
    guard server >= 0 else { throw HelperError("no socket") }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let bytes = staging.utf8CString
    withUnsafeMutablePointer(to: &address.sun_path) { pointer in
      bytes.withUnsafeBufferPointer { buffer in UnsafeMutableRawPointer(pointer).copyMemory(from: buffer.baseAddress!, byteCount: buffer.count) }
    }
    let bound = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard bound == 0, chmod(staging, S_IRUSR | S_IWUSR) == 0, listen(server, 16) == 0, rename(staging, socketPath) == 0 else {
      let why = String(cString: strerror(errno))
      close(server)
      unlink(staging)
      throw HelperError("socket not listened on: \(why)")
    }
    Thread.detachNewThread { [self] in accepting() }
    curtainFollowed(directory)
    let idle = DispatchSource.makeTimerSource(queue: .main)
    idle.schedule(deadline: .now() + 60, repeating: 60)
    idle.setEventHandler { [self] in
      lock.lock()
      let quiet = connections == 0 && Date().timeIntervalSince(lastSeen) > IDLE
      lock.unlock()
      if quiet && !MainActor.assumeIsolated({ Permissions.shared.isShown }) { exit(0) }
    }
    idle.resume()
    idleTimer = idle
    // (this class's lock too: each connection takes it)
    let pulse = Pulse { [self] answer in
      DispatchQueue.main.async { [self] in
        lock.lock()
        lock.unlock()
        answer()
      }
    }
    pulse.follow {
      FileHandle.standardError.write(Data("stillfail-helper: it stood still for \(Int(Pulse.limit)) s: ended, for the next to start\n".utf8))
      Qcc.endAll()
      _exit(70)
    }
  }

  private var idleTimer: DispatchSourceTimer?
  private var signals: [DispatchSourceSignal] = []

  /// The curtain kept beside the socket (speakers a helper before muted put back), its going by itself told on the
  /// station's watch (`{event: "curtain", on: false, reason}`), and taken away as the process is told to end, the
  /// screen locked first.
  private func curtainFollowed(_ directory: String) {
    let curtain = Curtain.shared
    curtain.keep(in: directory)
    curtain.told = { [weak self] reason in self?.notify(["event": "curtain", "on": false, "reason": reason]) }
    for number in [SIGTERM, SIGINT, SIGHUP] {
      signal(number, SIG_IGN)
      // (off the main thread: a main thread that stands still never keeps the process from ending; the speakers are
      // then put back by the next helper, `keep`)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
      source.setEventHandler {
        Qcc.endAll()
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
          Curtain.shared.deactivate(.anyway)
          Curtain.shared.whenDown { done.signal() }
        }
        _ = done.wait(timeout: .now() + 2)
        exit(0)
      }
      source.resume()
      signals.append(source)
    }
  }

  private func accepting() {
    while true {
      let client = accept(server, nil, nil)
      if client < 0 {
        if errno == EINTR || errno == ECONNABORTED { continue }
        // (closed as it ends; with no descriptor left it serves the next once one is free)
        guard errno == EMFILE || errno == ENFILE else { return }
        usleep(100_000)
        continue
      }
      Thread.detachNewThread { [self] in serve(client) }
    }
  }

  // macOS defaults AF_UNIX SO_SNDBUF to 8 KiB, and Unix stream capacity is governed by the sender.
  static func tuneSocketSendBuffer(_ fd: Int32, bytes: Int32 = 1 << 20) {
    var size = bytes
    let len = socklen_t(MemoryLayout<Int32>.size)
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &size, len)
  }

  func serve(_ fd: Int32) {
    lock.lock()
    connections += 1
    lastSeen = Date()
    lock.unlock()
    let channel = Channel(fd: fd)
    defer {
      lock.lock()
      connections -= 1
      lastSeen = Date()
      lock.unlock()
      channel.close()
    }
    // Only a process of this same user is served, whatever the socket's mode lets connect (the defer above closes
    // the connection, once).
    var euid: uid_t = 0
    var egid: gid_t = 0
    guard getpeereid(fd, &euid, &egid) == 0, euid == geteuid() else { return }
    Self.tuneSocketSendBuffer(fd)
    guard let line = channel.readLine(), let request = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return }
    guard let given = request["token"] as? String, same(given, token) else {
      channel.line(["error": "not the station's token"])
      return
    }
    switch request["op"] as? String {
    case "hello":
      channel.line(["ok": true, "v": 1, "pid": Int(getpid()), "app": Bundle.main.bundlePath, "version": Install.version(started: Bundle.main), "capabilities": ["screen", "files", "simulator", "ui", "resolution", "encode", "curtain", "qcc"]])
    case "status":
      var status = Status.fresh() ?? Status.now()
      // (the display a view captures: still.fail's own where there is one, which a new process knows nothing of)
      if let own = VirtualDisplays.shared.id { status["display"] = Status.display(own) }
      status["live"] = ["capture": CGPreflightScreenCaptureAccess(), "control": Status.inputAllowed()]
      let window = DispatchQueue.main.sync { MainActor.assumeIsolated { (Permissions.shared.isShown, Permissions.shared.asked) } }
      status["asking"] = window.0
      // What its window asks for, while it is up.
      status["asked"] = window.0 ? window.1 : []
      channel.line(status)
    case "permissions.show":
      let words = request["words"] as? [String: Any] ?? [:]
      let grants = (request["grants"] as? [String]) ?? [Grant.screenRecording.rawValue, Grant.accessibility.rawValue]
      let paths = request["paths"] as? [String: String] ?? [:]
      DispatchQueue.main.async { MainActor.assumeIsolated { Permissions.shared.show(words: words, grants: grants, paths: paths, daemon: self) } }
      channel.line(["ok": true])
    case "ui":
      // An agent-desktop command (Ui.swift): its arguments, its envelope.
      guard let arguments = request["args"] as? [String] else {
        channel.line(["error": "no arguments", "code": "args"])
        return
      }
      channel.line(Ui.run(arguments))
    case "resolution":
      // A display's resolution (Resolution.swift): read, or set to one of its modes (on the main thread, as the
      // display's configuration is AppKit's too) and read again.
      let display = (request["display"] as? NSNumber).map { CGDirectDisplayID($0.uint32Value) } ?? CGMainDisplayID()
      if let width = (request["width"] as? NSNumber)?.intValue, let height = (request["height"] as? NSNumber)?.intValue {
        let modeID = (request["modeID"] as? NSNumber)?.int32Value
        let hz = (request["hz"] as? NSNumber)?.doubleValue
        channel.line(DispatchQueue.main.sync { Resolution.set(display, width: width, height: height, modeID: modeID, hz: hz) })
      } else {
        channel.line(Resolution.read(display))
      }
    case "curtain":
      // The privacy curtain (Curtain.swift): `{on}` sets it (`words` what the black says; `lock`: the screen locked
      // before it goes, for all but the person driving asking it gone), none reads it.
      if request["on"] as? Bool == false, request["lock"] as? Bool == true {
        // Taken away once the screen locks (kept up where it does not): answered as it came out, waited for here
        // (never on the main thread, whose tap and lock go on meanwhile), 1.5 s at most.
        let locked = DispatchSemaphore(value: 0)
        DispatchQueue.main.sync {
          Curtain.shared.deactivate(.kept, owner: request["owner"] as? String)
          Curtain.shared.whenDown { locked.signal() }
        }
        _ = locked.wait(timeout: .now() + 1.5)
        channel.line(["ok": true, "on": DispatchQueue.main.sync { Curtain.shared.on }])
        return
      }
      let said: [String: Any] = DispatchQueue.main.sync {
        let curtain = Curtain.shared
        // (read: with who holds it, so one whose answer was lost knows whether it is theirs)
        guard let on = request["on"] as? Bool else { return ["ok": true, "on": curtain.on, "owner": curtain.owner ?? NSNull()] }
        let owner = request["owner"] as? String
        if !on {
          // (`owner`: only theirs)
          curtain.deactivate(.plain, owner: owner)
          return ["ok": true, "on": curtain.on]
        }
        switch curtain.activate(words: request["words"] as? String, owner: owner) {
        case .success: return ["ok": true, "on": true]
        // (refused: with it as it is, up still where another's is going as the screen locks)
        case .failure(let refused): return ["error": refused.said, "on": curtain.on]
        }
      }
      channel.line(said)
    case "screen.view":
      // Granted since this process started: it starts again to have it (the station asks again once it is back).
      if !CGPreflightScreenCaptureAccess() && request["synthetic"] == nil {
        let granted = (Status.fresh()?["capture"] as? Bool) ?? false
        if granted && !startsAgainAtOnce {
          whenIdle(grant: true)
          channel.sendJSON(1, ["error": Self.afterQcc, "code": "busy", "capture": granted])
          return
        }
        channel.sendJSON(1, ["error": granted ? "restarting to take Screen Recording" : "Screen Recording is not granted", "code": granted ? "restart" : "capture", "pid": Int(getpid()), "capture": granted])
        if granted { whenIdle(grant: true) }
        return
      }
      // A Mac with no display: one of the helper's own to capture (1920×1080 points, HiDPI), until the view's end.
      var options = request
      if request["synthetic"] == nil, VirtualDisplays.headless() || VirtualDisplays.shared.id != nil {
        if VirtualDisplays.shared.id == nil { _ = VirtualDisplays.shared.show(width: 1920, height: 1080, physical: nil) }
        if let own = VirtualDisplays.shared.id { options["display"] = NSNumber(value: own) }
      }
      if !during(view: true, { ScreenView(channel: channel, options: options).run() }) {
        channel.sendJSON(1, Self.startingAgainSaid.merging(["capture": true]) { $1 })
      }
    case "simulator.view":
      // A booted simulator's screen: nothing of macOS's to grant (SimulatorView.swift).
      guard let udid = request["udid"] as? String, UUID(uuidString: udid) != nil else {
        channel.sendJSON(1, ["error": "no simulator named", "code": "simulator"])
        return
      }
      if !during(view: true, { SimulatorView(channel: channel, options: request, udid: udid).run() }) {
        channel.sendJSON(1, Self.startingAgainSaid)
      }
    case "frames.encode":
      // Pure JPEG -> H.264 hardware encoder (FrameEncoder.swift): no Screen Recording permission needed.
      FrameEncoder(channel: channel, options: request).run()
    case "qcc.run":
      // QCC's program for the still.fail app, which must be the one asking (Qcc.swift).
      if !during(view: false, { Qcc.serve(channel) }) { channel.line(Self.startingAgainSaid) }
    case "watch":
      // The station's watch: open for as long as this process is (its end is how the station learns this one ended).
      channel.line(["ok": true])
      lock.lock()
      watchers.append(channel)
      lock.unlock()
      while channel.readLine() != nil {}
      lock.lock()
      watchers.removeAll { $0 === channel }
      lock.unlock()
    case "restart":
      channel.line(["ok": true])
      whenIdle(grant: true)
    case "update":
      channel.line(["ok": true])
      whenIdle(update: true)
    case "quit":
      // Gone from its path before it answers: whoever asks next starts another. No display of its own left behind,
      // no curtain left up.
      DispatchQueue.main.sync { _ = Curtain.shared.deactivate(.anyway) }
      VirtualDisplays.shared.remove()
      Qcc.endAll()
      unlink(socketPath)
      close(server)
      channel.line(["ok": true])
      DispatchQueue.main.async { Curtain.shared.whenDown { exit(0) } }
    case let op? where Files.serve(op, request, channel, daemon: self):
      break
    default:
      channel.line(["error": "unknown op \(request["op"] ?? "")"])
    }
  }

  /// Whether `fresh` (`Status.fresh()`) has a screen or folder grant this process did not start with.
  static func grantedSince(
    started: (capture: Bool, control: Bool),
    startedFiles: [String: String],
    fresh: [String: Any]
  ) -> Bool {
    if ((fresh["capture"] as? Bool) == true && !started.capture) || ((fresh["control"] as? Bool) == true && !started.control) {
      return true
    }
    guard let files = fresh["files"] as? [String: String] else { return false }
    if files["all"] == "granted" && startedFiles["all"] != "granted" { return true }
    return FileGrant.allCases.contains { grant in
      Files.isGranted(grant, in: files) && !Files.isGranted(grant, in: startedFiles)
    }
  }

  /// A grant taken since it started: whether it starts again to have it.
  func grantedSince() -> Bool {
    guard let fresh = Status.fresh() else { return false }
    return Self.grantedSince(started: started, startedFiles: startedFiles, fresh: fresh)
  }

  /// The lock this process holds and the token its environment gave it (main.swift), and how macOS opens the app again
  /// (a test's its own).
  var lockHeld: Int32 = -1
  var tokenGiven: String?
  var opens: (URL, NSWorkspace.OpenConfiguration, @escaping @Sendable (NSRunningApplication?, Error?) -> Void) -> Void = {
    NSWorkspace.shared.openApplication(at: $0, configuration: $1, completionHandler: $2)
  }

  /// This app again, a new process with the same socket and token (it takes the socket over as it starts), then this
  /// one ends: what macOS granted since is had from then on. The station's process is left as it is.
  private func restart() {
    Qcc.endAll()
    Curtain.shared.deactivate(.anyway)
    Curtain.shared.whenDown { self.reopen() }
  }

  func reopen() {
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.createsNewApplicationInstance = true
    configuration.activates = false
    configuration.addsToRecentItems = false
    // (its token is read from the file beside it, as at its first start: never in an environment but where it was given there)
    configuration.environment = ["STILLFAIL_HELPER_SOCKET": socketPath, "STILLFAIL_HELPER_TAKEOVER": "1"]
    if let tokenGiven { configuration.environment["STILLFAIL_HELPER_TOKEN"] = tokenGiven }
    // Let go of first: macOS says it opened once the new one is up, which it is only with the lock. Each waiting for the
    // other, the new one gave up and both were gone.
    if lockHeld >= 0 { _ = flock(lockHeld, LOCK_UN) }
    // (not opened, it ends too: its lock is let go of, and whoever watches it starts the next)
    opens(Bundle.main.bundleURL, configuration) { [ends] _, error in ends(error.map { "not started again: \($0)" }) }
  }
}

/// Compared in constant time.
func same(_ a: String, _ b: String) -> Bool {
  let x = Array(a.utf8), y = Array(b.utf8)
  guard x.count == y.count else { return false }
  var differ: UInt8 = 0
  for i in 0..<x.count { differ |= x[i] ^ y[i] }
  return differ == 0
}

struct HelperError: Error, CustomStringConvertible {
  let description: String
  init(_ description: String) {
    self.description = description
  }
}
