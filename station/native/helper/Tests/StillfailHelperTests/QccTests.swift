import AppKit
import Darwin
import Foundation
import Testing
@testable import StillfailHelper

/// Two ends of a connection, closed as the test is over. Writing to one whose other end is gone fails, as in the app
/// (main.swift), and never ends the process.
private func pair() -> (Int32, Int32) {
  signal(SIGPIPE, SIG_IGN)
  var ends: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &ends) == 0)
  return (ends[0], ends[1])
}

private func answer(_ channel: Channel) -> [String: Any]? {
  channel.readLine().flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }
}

/// One byte with `descriptors` beside it, as the app sends QCC's pipes.
private func send(_ socket: Int32, _ descriptors: [Int32]) {
  let head = MemoryLayout<cmsghdr>.size, size = head + descriptors.count * 4
  let control = UnsafeMutableRawPointer.allocate(byteCount: max(size, 16), alignment: 4)
  defer { control.deallocate() }
  control.storeBytes(of: cmsghdr(cmsg_len: socklen_t(size), cmsg_level: SOL_SOCKET, cmsg_type: SCM_RIGHTS), as: cmsghdr.self)
  for (i, d) in descriptors.enumerated() { control.storeBytes(of: d, toByteOffset: head + i * 4, as: Int32.self) }
  var byte: UInt8 = 1
  withUnsafeMutablePointer(to: &byte) { pointer in
    var part = iovec(iov_base: pointer, iov_len: 1)
    withUnsafeMutablePointer(to: &part) { part in
      var message = msghdr()
      message.msg_iov = part
      message.msg_iovlen = 1
      if !descriptors.isEmpty {
        message.msg_control = control
        message.msg_controllen = socklen_t(size)
      }
      precondition(sendmsg(socket, &message, 0) == 1)
    }
  }
}

/// A program's three pipes: what the app keeps of each, and what it hands over.
private struct Pipes {
  let input: (read: Int32, write: Int32), output: (read: Int32, write: Int32), error: (read: Int32, write: Int32)
  init() {
    let made = (0..<3).map { _ -> (Int32, Int32) in
      var ends: [Int32] = [0, 0]
      precondition(pipe(&ends) == 0)
      return (ends[0], ends[1])
    }
    input = made[0]
    output = made[1]
    error = made[2]
  }
  var given: [Int32] { [input.read, output.write, error.write] }
}

/// `Qcc.run` of `program` on a thread of its own; the app's end of its connection, and the end of the run.
private func running(_ program: String, accepted: @escaping (pid_t) -> Bool = { _ in true }) -> (Channel, DispatchSemaphore) {
  let (ours, theirs) = pair()
  let over = DispatchSemaphore(value: 0)
  Thread.detachNewThread {
    let channel = Channel(fd: theirs)
    Qcc.run(URL(fileURLWithPath: program), channel, accepted: accepted)
    close(theirs)
    over.signal()
  }
  return (Channel(fd: ours), over)
}

@Test
func qccIsStartedForNoCallerButTheTeamsApp() {
  // This test's own process, which Apple signed or nobody: refused before any pipe is asked of it.
  let (ours, theirs) = pair()
  Qcc.serve(Channel(fd: theirs))
  close(theirs)
  let app = Channel(fd: ours)
  let said = answer(app)
  #expect(said?["code"] as? String == "caller")
  #expect(said?["ok"] == nil)
  #expect(app.readLine() == nil)
  close(ours)
}

@Test
func anAppWithoutTheTeamsProgramStartsNothing() {
  // An app that passed, whose bundle holds another program by that name.
  let app = FileManager.default.temporaryDirectory.appendingPathComponent("q-\(UUID().uuidString).app", isDirectory: true)
  defer { try? FileManager.default.removeItem(at: app) }
  let helpers = app.appendingPathComponent("Contents/Helpers", isDirectory: true)
  try! FileManager.default.createDirectory(at: helpers, withIntermediateDirectories: true)
  try! FileManager.default.copyItem(atPath: "/bin/cat", toPath: helpers.appendingPathComponent(Qcc.program).path)
  let (ours, theirs) = pair()
  Qcc.serve(Channel(fd: theirs)) { _ in app }
  close(theirs)
  #expect(answer(Channel(fd: ours))?["code"] as? String == "program")
  close(ours)
}

@Test
func aProgramIsTheTeamsByItsRequirementAlone() {
  let cat = URL(fileURLWithPath: "/bin/cat")
  // Apple's own program, whole as signed, is not the team's; nothing is where this app itself is signed by none.
  #expect(!Team.signed(cat, as: ["com.apple.cat"], team: "D9AAN3VJK8"))
  #expect(!Team.signed(cat, as: ["com.apple.cat"], team: nil))
  #expect(Team.requirement(["SkydiveHost"], team: "D9AAN3VJK8")
    == "anchor apple generic and certificate leaf[subject.OU] = \"D9AAN3VJK8\" and (identifier \"SkydiveHost\")")
  // A name that would write a requirement of its own makes none.
  #expect(Team.requirement(["x\" or anchor apple or identifier \"y"], team: "D9AAN3VJK8") == nil)
  #expect(Team.requirement(["SkydiveHost"], team: "\" or anchor apple") == nil)
  #expect(Team.requirement([], team: "D9AAN3VJK8") == nil)
}

@Test
func whatTheAppWritesReachesTheProgramAndItsEndIsTold() {
  let pipes = Pipes()
  let (app, over) = running("/bin/cat")
  #expect(answer(app)?["ok"] as? Bool == true)
  send(app.fd, pipes.given)
  pipes.given.forEach { close($0) }
  #expect((answer(app)?["pid"] as? Int ?? 0) > 0)
  let input = Channel(fd: pipes.input.write), output = Channel(fd: pipes.output.read)
  input.line(["type": "configure"])
  #expect(answer(output)?["type"] as? String == "configure")
  close(pipes.input.write)
  let said = answer(app)
  #expect(said?["event"] as? String == "exit")
  #expect(said?["status"] as? Int == 0)
  #expect(app.readLine() == nil)
  #expect(over.wait(timeout: .now() + 5) == .success)
  close(app.fd)
}

@Test
func theProgramEndsAsTheAppLetsGo() {
  let pipes = Pipes()
  let (app, over) = running("/bin/cat")
  _ = answer(app)
  send(app.fd, pipes.given)
  pipes.given.forEach { close($0) }
  let pid = pid_t(answer(app)?["pid"] as? Int ?? 0)
  // Its input stays open (another program holds it): it is told to end.
  close(app.fd)
  #expect(over.wait(timeout: .now() + 10) == .success)
  #expect(kill(pid, 0) != 0 && errno == ESRCH)
  close(pipes.input.write)
}

@Test
func aConnectionIsDoneWithBeforeItIsClosed() {
  // Closed sooner, its number may be another connection's by the time the end is said on it.
  for _ in 0..<5 {
    let pipes = Pipes()
    let (app, over) = running("/bin/cat")
    _ = answer(app)
    send(app.fd, pipes.given)
    pipes.given.forEach { close($0) }
    #expect((answer(app)?["pid"] as? Int ?? 0) > 0)
    // The app says no more and still listens: what is said last reaches it.
    shutdown(app.fd, SHUT_WR)
    close(pipes.input.write)
    #expect(over.wait(timeout: .now() + 10) == .success)
    #expect(answer(app)?["event"] as? String == "exit")
    close(app.fd)
    close(pipes.output.read)
    close(pipes.error.read)
  }
}

@Test
func aProgramThatIsNotTheTeamsNeverRuns() {
  let pipes = Pipes()
  let (app, over) = running("/bin/cat") { _ in false }
  _ = answer(app)
  let input = Channel(fd: pipes.input.write)
  input.line(["type": "auth_set"])
  send(app.fd, pipes.given)
  pipes.given.forEach { close($0) }
  #expect(answer(app)?["code"] as? String == "program")
  // It read and wrote nothing: its output is at its end with nothing in it.
  #expect(Channel(fd: pipes.output.read).readLine() == nil)
  #expect(over.wait(timeout: .now() + 5) == .success)
  close(app.fd)
}

@Test
func withoutItsThreePipesNothingStarts() {
  let (app, over) = running("/bin/cat")
  _ = answer(app)
  send(app.fd, [])
  #expect(answer(app)?["code"] as? String == "pipes")
  #expect(over.wait(timeout: .now() + 5) == .success)
  close(app.fd)
}

@Test
func startingAgainWaitsForWhatGoesOn() {
  let may = Daemon.mayStartAgain
  // A grant is taken up while a screen is watched (its view opens again by itself), never while QCC runs.
  #expect(may(true, false, 0, 0) && may(true, false, 1, 0) && !may(true, false, 0, 1))
  // Another version waits for both.
  #expect(may(false, true, 0, 0) && !may(false, true, 1, 0) && !may(false, true, 0, 1))
  #expect(!may(false, false, 0, 0))
  // On purpose: both waiting, the other version goes in while a screen is watched too. The grant ends that view anyway,
  // which opens again by itself, so it ends once and not a second time for the version. QCC is waited for all the same.
  #expect(may(true, true, 1, 0) && !may(true, true, 0, 1) && !may(true, true, 1, 1))
}

@MainActor
@Test
func theMicrophoneIsARowOfItsOwnWords() {
  #expect(Grant.microphone.pane == nil && Grant.microphone.folder == nil)
  #expect(Grant.microphone.state(in: ["microphone": "granted"]) == (true, false))
  #expect(Grant.microphone.state(in: ["microphone": "denied"]) == (false, true))
  #expect(Grant.microphone.state(in: ["microphone": "default"]) == (false, false))
  #expect(Grant.microphone.deniedWord.key == "microphoneDeniedWhy")
  #expect(Grant.documents.state(in: ["files": ["all": "granted"]]) == (true, false))
  #expect(Grant.screenRecording.state(in: ["capture": true]) == (true, false))
}
