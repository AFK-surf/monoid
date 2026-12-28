// The helper starting itself again (Daemon.startAgainWhereWaiting): what is begun meanwhile, how it ends where that does
// not work, and the lock the one after it finds free.
import AppKit
import Foundation
import Testing

@testable import StillfailHelper

@Test
func theNextOfThisAppFindsTheLockFree() throws {
  // (macOS says the next one opened once it is up, which it is only with the lock: waiting for each other, both went)
  let path = NSTemporaryDirectory() + "helper-\(UUID().uuidString).lock"
  let held = open(path, O_CREAT | O_RDWR, 0o600), next = open(path, O_RDWR)
  defer { close(held); close(next); unlink(path) }
  #expect(flock(held, LOCK_EX | LOCK_NB) == 0 && flock(next, LOCK_EX | LOCK_NB) != 0)
  let daemon = Daemon(socketPath: path + ".sock", token: "t")
  daemon.lockHeld = held
  var free: Bool?
  daemon.opens = { _, configuration, _ in
    free = flock(next, LOCK_EX | LOCK_NB) == 0 && configuration.environment["STILLFAIL_HELPER_TAKEOVER"] == "1"
  }
  daemon.reopen()
  #expect(free == true)
}

/// A helper whose starting again goes on step by step as the test says; `ask` is one request on a socket of its own.
private final class Made {
  let directory = "/tmp/h-\(UUID().uuidString.prefix(8))"
  let daemon: Daemon
  var steps: [() -> Void] = []
  var deadlines: [() -> Void] = []
  var updated = 0, began = 0, ended: [String?] = []
  var fails = false
  private let listening = socket(AF_UNIX, SOCK_STREAM, 0)

  init() {
    try! FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
    daemon = Daemon(socketPath: directory + "/s", token: "t")
    daemon.apart = { [unowned self] in steps.append($0) }
    daemon.after = { [unowned self] _, end in deadlines.append(end) }
    daemon.updates = { [unowned self] in
      updated += 1
      if fails { throw HelperError("no room") }
    }
    daemon.again = { [unowned self] _ in began += 1 }
    daemon.ends = { [unowned self] in ended.append($0) }
    var address = unixAddress(directory + "/s")!
    let bound = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listening, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    precondition(bound == 0 && listen(listening, 4) == 0)
  }
  deinit {
    close(listening)
    try? FileManager.default.removeItem(atPath: directory)
  }

  /// The answer's first message: a JSON line, or (`framed`) a view's first, `kind length JSON`.
  func ask(_ request: [String: Any], framed: Bool = false) -> [String: Any]? {
    let ours = socket(AF_UNIX, SOCK_STREAM, 0)
    defer { close(ours) }
    var address = unixAddress(directory + "/s")!
    let connected = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(ours, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    precondition(connected == 0)
    let channel = Channel(fd: ours)
    channel.line(request.merging(["token": "t"]) { $1 })
    // (nothing more is said: a view begun ends)
    shutdown(ours, SHUT_WR)
    daemon.serve(accept(listening, nil, nil))
    var said = Data()
    var bytes = [UInt8](repeating: 0, count: 4096)
    while case let n = read(ours, &bytes, bytes.count), n > 0 { said.append(contentsOf: bytes[0..<n]) }
    guard let begins = framed ? said.firstIndex(of: UInt8(ascii: "{")) : said.startIndex else { return nil }
    return (try? JSONSerialization.jsonObject(with: said[begins...])) as? [String: Any]
  }
  func codes() -> [String?] {
    [
      ask(["op": "qcc.run"])?["code"] as? String,
      ask(["op": "screen.view", "synthetic": "still", "maxWidth": 64, "maxHeight": 64], framed: true)?["code"] as? String,
      ask(["op": "simulator.view", "udid": UUID().uuidString], framed: true)?["code"] as? String,
    ]
  }
}

@Test
func nothingBeginsOnceItIsToStartAgain() {
  let made = Made()
  #expect(made.ask(["op": "qcc.run"])?["code"] as? String == "caller")
  // Nothing goes on through it: judged so, and the version waiting is about to be put in its place.
  made.daemon.whenIdle(update: true)
  #expect(made.steps.count == 1)
  // What comes between that and its end is told to ask the next one, not begun and ended with it.
  #expect(made.codes() == ["restart", "restart", "restart"])
  // (which process that is: it answers until it goes, and is not the one to ask again)
  #expect(made.ask(["op": "simulator.view", "udid": UUID().uuidString], framed: true)?["pid"] as? Int == Int(getpid()))
  made.steps.removeFirst()()
  #expect(made.updated == 1 && made.began == 1)
  #expect(made.codes() == ["restart", "restart", "restart"])
  // (asked again meanwhile: one start again at a time)
  made.daemon.whenIdle(grant: true)
  #expect(made.steps.isEmpty)
}

@Test
func aHelperThatCouldNotBeReplacedServesOn() {
  let made = Made()
  made.fails = true
  made.daemon.whenIdle(update: true)
  made.steps.removeFirst()()
  #expect(made.began == 0 && made.steps.isEmpty)
  #expect(made.ask(["op": "qcc.run"])?["code"] as? String == "caller")
  // (its deadline is of the start again that is over)
  made.deadlines.removeFirst()()
  #expect(made.ended.isEmpty)
  // Told to take a grant up while it tried: done then, whether it can be replaced or not.
  made.daemon.whenIdle(update: true)
  made.daemon.whenIdle(grant: true)
  made.steps.removeFirst()()
  #expect(made.began == 0 && made.steps.count == 1)
  made.steps.removeFirst()()
  #expect(made.began == 1)
}

@Test
func aHelperNotOpenedAgainEndsForTheNextToStart() {
  let made = Made()
  made.daemon.opens = { _, _, done in done(nil, HelperError("no such app")) }
  made.daemon.reopen()
  #expect(made.ended.count == 1 && made.ended[0]?.contains("no such app") == true)
  // macOS never says: its deadline ends it.
  made.daemon.whenIdle(grant: true)
  made.steps.removeFirst()()
  #expect(made.began == 1 && made.deadlines.count == 1)
  made.deadlines.removeFirst()()
  #expect(made.ended.count == 2 && made.ended[1] != nil)
}
