// A connection closed while another thread still holds its channel (an event told to a watch that just ended).
import Darwin
import Foundation
import Testing

@testable import StillfailHelper

private func pair() -> (Int32, Int32) {
  signal(SIGPIPE, SIG_IGN)
  var ends: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &ends) == 0)
  return (ends[0], ends[1])
}

@Test
func whatComesAfterAConnectionIsClosedReachesNoOther() {
  // A descriptor of a high number, which no other test is given meanwhile, taken again at once by another connection.
  let (made, first) = pair()
  let number = fcntl(made, F_DUPFD, 200)
  close(made)
  let channel = Channel(fd: number)
  channel.line(["event": "before"])
  channel.close()
  let (next, other) = pair()
  #expect(dup2(next, number) == number)
  close(next)
  channel.line(["event": "late"])
  channel.end()
  channel.close()
  // The other connection carries its own bytes alone, both ways, and is still open.
  Channel(fd: number).line(["event": "its own"])
  #expect(Channel(fd: other).readLine() == Data("{\"event\":\"its own\"}".utf8))
  Channel(fd: other).line(["event": "back"])
  #expect(Channel(fd: number).readLine() == Data("{\"event\":\"back\"}".utf8))
  // What was said before it was closed is still read.
  #expect(Channel(fd: first).readLine() == Data("{\"event\":\"before\"}".utf8))
  #expect(Channel(fd: first).readLine() == nil)
  for fd in [number, other, first] { close(fd) }
}

@Test
func aWriteNobodyReadsKeepsNoConnectionOpen() {
  let (ours, theirs) = pair()
  let channel = Channel(fd: ours)
  let begun = DispatchSemaphore(value: 0), over = DispatchSemaphore(value: 0)
  Thread.detachNewThread {
    begun.signal()
    channel.write(Data(count: 1 << 24))
    over.signal()
  }
  begun.wait()
  channel.close()
  #expect(over.wait(timeout: .now() + 10) == .success && channel.broken)
  close(theirs)
}
