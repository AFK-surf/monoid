import Foundation
import Testing

@testable import StillfailHelper

@Test
func tuneSocketSendBufferRaisesUnixSocketpairCapacity() {
  var fds: [Int32] = [-1, -1]
  let rc = socketpair(AF_UNIX, SOCK_STREAM, 0, &fds)
  #expect(rc == 0)
  defer {
    if fds[0] >= 0 { close(fds[0]) }
    if fds[1] >= 0 { close(fds[1]) }
  }
  Daemon.tuneSocketSendBuffer(fds[0])
  var val: Int32 = 0
  var len = socklen_t(MemoryLayout<Int32>.size)
  let got = getsockopt(fds[0], SOL_SOCKET, SO_SNDBUF, &val, &len)
  #expect(got == 0)
  #expect(val > 8192)

  let fl = fcntl(fds[0], F_GETFL, 0)
  #expect(fl >= 0)
  #expect(fcntl(fds[0], F_SETFL, fl | O_NONBLOCK) == 0)

  let payload = Data((0..<65_536).map { UInt8($0 & 0xFF) })
  let written = payload.withUnsafeBytes { raw -> Int in
    write(fds[0], raw.baseAddress!, raw.count)
  }
  #expect(written > 8192)

  var received = Data()
  var chunk = [UInt8](repeating: 0, count: 65_536)
  while received.count < written {
    let n = chunk.withUnsafeMutableBytes { raw -> Int in
      read(fds[1], raw.baseAddress!, min(raw.count, written - received.count))
    }
    #expect(n > 0)
    if n <= 0 { break }
    received.append(contentsOf: chunk[0..<n])
  }
  #expect(received == payload.prefix(written))
}
