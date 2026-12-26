// QCC's program (SkydiveHost), started by this app for the still.fail app on this Mac, so macOS asks about and grants this
// app alone: what QCC may do is granted once, and a grant takes effect for the next program started, with neither this app
// nor the still.fail app started again.
//
//   qcc.run   → {ok: true}; the app then sends one byte with three descriptors (SCM_RIGHTS): the program's standard
//             input, output and error, which it reads and writes itself: this app never sees what goes through them (a
//             sign-in's tokens among it). → {ok: true, pid}, then {event: "exit", status} as the program ends. The app
//             letting go of the connection ends the program.
//
// The token alone does not do here, as any process of this person can read it: the caller must be the still.fail app, signed
// by this app's own team, judged by its connection's audit token (Team.swift). It names no program: the one started is the
// one in its own bundle, signed by the same team, and what started is checked once more before its first instruction.
import Darwin
import Foundation

enum Qcc {
  /// The Mac apps that may ask (pion/app/variants.json: still.fail and monoid, their betas).
  static let apps = ["fail.still.desktop", "fail.still.desktop.beta", "build.monoid.desktop", "build.monoid.desktop.beta"]
  static let program = "SkydiveHost"

  static func serve(_ channel: Channel, caller: (Int32) -> URL? = { Team.caller($0, as: apps) }) {
    guard let app = caller(channel.fd) else {
      channel.line(["error": "only an app of this Helper's own team may start Quick control computer", "code": "caller"])
      return
    }
    let url = app.appendingPathComponent("Contents/Helpers/\(program)")
    guard Team.signed(url, as: [program]) else {
      channel.line(["error": "the app's \(program) is missing or not signed by its team", "code": "program"])
      return
    }
    run(url, channel) { Team.child($0, as: [program]) }
  }

  /// `url` started with the descriptors the caller sends, `accepted` asked of the process before it runs at all, until
  /// it ends or the caller lets go.
  static func run(_ url: URL, _ channel: Channel, accepted: (pid_t) -> Bool) {
    channel.line(["ok": true])
    let pipes = received(channel.fd)
    guard pipes.count == 3 else {
      pipes.forEach { close($0) }
      channel.line(["error": "no pipes for \(program)", "code": "pipes"])
      return
    }
    let started = spawn(url, pipes)
    pipes.forEach { close($0) }
    guard case .success(let pid) = started else {
      if case .failure(let error) = started { channel.line(["error": "\(program) did not start: \(error)", "code": "start"]) }
      return
    }
    guard accepted(pid) else {
      kill(pid, SIGKILL)
      _ = waitpid(pid, nil, 0)
      channel.line(["error": "\(program) is not the one its team signed", "code": "program"])
      return
    }
    let child = Child(pid)
    kill(pid, SIGCONT)
    channel.line(["ok": true, "pid": Int(pid)])
    let told = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
      let status = child.waited()
      channel.line(["event": "exit", "status": Int(status)])
      // (the read below ends too)
      channel.end()
      told.signal()
    }
    while channel.readLine() != nil {}
    child.end()
    // (the connection is closed after this, and its number is then the next one's: the thread above is done with it)
    told.wait()
  }

  /// One running program: signalled only while it is not reaped, so never another process with its pid.
  final class Child {
    private let pid: pid_t
    private let lock = NSLock()
    private var over = false
    private let ended = DispatchSemaphore(value: 0)

    init(_ pid: pid_t) {
      self.pid = pid
      Qcc.lock.lock()
      Qcc.running[pid] = self
      Qcc.lock.unlock()
    }

    /// Until it ends: its exit status, or the signal that ended it as a negative number.
    func waited() -> Int32 {
      var information = siginfo_t()
      while waitid(P_PID, id_t(pid), &information, WEXITED | WNOWAIT) != 0 && errno == EINTR {}
      var status: Int32 = 0
      lock.lock()
      while waitpid(pid, &status, 0) < 0 && errno == EINTR {}
      over = true
      lock.unlock()
      Qcc.lock.lock()
      Qcc.running[pid] = nil
      Qcc.lock.unlock()
      ended.signal()
      return status & 0x7f == 0 ? (status >> 8) & 0xff : -(status & 0x7f)
    }

    func signalled(_ number: Int32) {
      lock.lock()
      defer { lock.unlock() }
      if !over { killpg(pid, number) }
    }

    /// Its input was closed as the caller let go, which it ends by itself for; told to, then ended, where it does not.
    func end() {
      if ended.wait(timeout: .now() + 0.5) == .success { return }
      signalled(SIGTERM)
      if ended.wait(timeout: .now() + 2) == .success { return }
      signalled(SIGKILL)
      ended.wait()
    }
  }

  private static let lock = NSLock()
  private static var running: [pid_t: Child] = [:]

  /// This app about to end: what it started for QCC ends with it.
  static func endAll() {
    lock.lock()
    let all = Array(running.values)
    lock.unlock()
    for child in all { child.signalled(SIGTERM) }
  }

  /// The descriptors sent with the next byte on `socket`, closed in every program started from here but where given.
  static func received(_ socket: Int32) -> [Int32] {
    let size = 128
    let control = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: MemoryLayout<cmsghdr>.alignment)
    defer { control.deallocate() }
    var byte: UInt8 = 0
    return withUnsafeMutablePointer(to: &byte) { pointer in
      var part = iovec(iov_base: pointer, iov_len: 1)
      return withUnsafeMutablePointer(to: &part) { part in
        var message = msghdr()
        message.msg_iov = part
        message.msg_iovlen = 1
        message.msg_control = control
        message.msg_controllen = socklen_t(size)
        var got = recvmsg(socket, &message, 0)
        while got < 0 && errno == EINTR { got = recvmsg(socket, &message, 0) }
        let head = MemoryLayout<cmsghdr>.size
        guard got == 1, Int(message.msg_controllen) > head else { return [] }
        let said = control.load(as: cmsghdr.self)
        guard said.cmsg_level == SOL_SOCKET, said.cmsg_type == SCM_RIGHTS else { return [] }
        let bytes = min(Int(said.cmsg_len), Int(message.msg_controllen)) - head
        let descriptors = (0..<bytes / 4).map { control.load(fromByteOffset: head + $0 * 4, as: Int32.self) }
        for descriptor in descriptors { _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC) }
        return descriptors
      }
    }
  }

  /// `url` as a process of its own group, stopped before its first instruction, with `pipes` as its standard ones and
  /// nothing else of this app's: no other descriptor, and of its environment only what names the person and their places.
  static func spawn(_ url: URL, _ pipes: [Int32]) -> Result<pid_t, HelperError> {
    var actions: posix_spawn_file_actions_t?
    var attributes: posix_spawnattr_t?
    guard posix_spawn_file_actions_init(&actions) == 0 else { return .failure(HelperError("no memory")) }
    defer { posix_spawn_file_actions_destroy(&actions) }
    guard posix_spawnattr_init(&attributes) == 0 else { return .failure(HelperError("no memory")) }
    defer { posix_spawnattr_destroy(&attributes) }
    for (to, from) in pipes.enumerated() { posix_spawn_file_actions_adddup2(&actions, from, Int32(to)) }
    var every = sigset_t()
    sigfillset(&every)
    var none = sigset_t()
    sigemptyset(&none)
    posix_spawnattr_setsigdefault(&attributes, &every)
    posix_spawnattr_setsigmask(&attributes, &none)
    posix_spawnattr_setpgroup(&attributes, 0)
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_START_SUSPENDED))
    let kept = ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "PATH", "__CF_USER_TEXT_ENCODING"]
    let environment = ProcessInfo.processInfo.environment.filter { kept.contains($0.key) }.map { strdup("\($0.key)=\($0.value)") }
    let arguments = [strdup(url.path)]
    defer { (environment + arguments).forEach { free($0) } }
    var pid: pid_t = 0
    let failed = posix_spawn(&pid, url.path, &actions, &attributes, arguments + [nil], environment + [nil])
    return failed == 0 ? .success(pid) : .failure(HelperError(String(cString: strerror(failed))))
  }
}
