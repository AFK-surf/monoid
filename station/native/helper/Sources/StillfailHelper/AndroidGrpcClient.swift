// Minimal zero-dependency HTTP/2 (h2c prior knowledge) + protobuf client for Android Emulator gRPC
// (EmulatorController.streamScreenshot, inline RGB888 only). Sends SETTINGS(HEADER_TABLE_SIZE=0) and
// skips response HEADERS/CONTINUATION payloads without HPACK decoding. Never passes MMAP transport
// and never includes tokens or INI text in errors.
import Darwin
import Foundation

enum AndroidGrpcError: Error, CustomStringConvertible, Equatable {
  case connectFailed(Int32)
  case ioError(Int32)
  case eof
  case protocolError(String)
  case streamEnded(String)
  case compressedMessage
  case oversizeMessage
  case truncatedMessage

  var description: String {
    switch self {
    case .connectFailed(let e): return "gRPC connect failed (errno \(e))"
    case .ioError(let e): return "gRPC I/O failed (errno \(e))"
    case .eof: return "gRPC connection closed"
    case .protocolError(let why): return "gRPC protocol error: \(why)"
    case .streamEnded(let why): return "gRPC stream ended: \(why)"
    case .compressedMessage: return "gRPC compressed messages are not supported"
    case .oversizeMessage: return "gRPC message exceeded size limit"
    case .truncatedMessage: return "gRPC message truncated"
    }
  }
}

struct AndroidFoldedDisplay: Equatable {
  var width: Int = 0
  var height: Int = 0
  var xOffset: Int = 0
  var yOffset: Int = 0

  var isActive: Bool { width > 0 || height > 0 || xOffset != 0 || yOffset != 0 }
}

struct AndroidGrpcImage {
  var pixelFormat: Int = 0
  var width: Int = 0
  var height: Int = 0
  var rotation: Int = 0
  var folded: AndroidFoldedDisplay?
  var seq: UInt32 = 0
  var timestampUs: UInt64 = 0
  var pixelOffset: Int = 0
  var pixelLen: Int = 0
  var malformed: Bool = false
}

enum AndroidGrpcProto {
  static let imageFormatRGB888: UInt64 = 2

  /// Converts a protobuf varint to non-negative `Int` without trapping on values above `Int.max`
  /// (e.g. negative int32 encoded as a 10-byte two's-complement varint).
  static func nonNegativeInt(_ v: UInt64) -> Int? {
    guard v <= UInt64(Int.max) else { return nil }
    return Int(v)
  }

  /// Encodes `ImageFormat { format: RGB888, width: side, height: side }` with no `transport` field (inline only).
  static func encodeImageFormatRGB888(side: Int) -> Data {
    var w = ProtoWriter()
    w.fieldVarint(1, imageFormatRGB888)
    let dim = UInt64(max(0, side))
    w.fieldVarint(3, dim)
    w.fieldVarint(4, dim)
    return w.data
  }

  static func decodeImage(_ buf: UnsafeBufferPointer<UInt8>) -> AndroidGrpcImage {
    var out = AndroidGrpcImage()
    guard let base = buf.baseAddress else { return out }
    var r = ProtoReader(base: base, count: buf.count)
    while let (f, w) = r.readTag() {
      switch (f, w) {
      case (1, 2):
        guard let (s, l) = r.readSlice() else { out.malformed = true; return out }
        decodeFormat(base: base + s, count: l, into: &out)
        if out.malformed { return out }
      case (4, 2):
        guard let (s, l) = r.readSlice() else { out.malformed = true; return out }
        out.pixelOffset = s
        out.pixelLen = l
      case (5, 0):
        guard let v = r.readVarint() else { out.malformed = true; return out }
        out.seq = UInt32(truncatingIfNeeded: v)
      case (6, 0):
        guard let v = r.readVarint() else { out.malformed = true; return out }
        out.timestampUs = v
      default:
        if !r.skip(w) { out.malformed = true; return out }
      }
    }
    if r.failed { out.malformed = true }
    return out
  }

  private static func decodeFormat(base: UnsafePointer<UInt8>, count: Int, into out: inout AndroidGrpcImage) {
    var fr = ProtoReader(base: base, count: count)
    while let (ff, fw) = fr.readTag() {
      switch (ff, fw) {
      case (1, 0):
        guard let v = fr.readVarint(), let n = nonNegativeInt(v) else { out.malformed = true; return }
        out.pixelFormat = n
      case (2, 2):
        guard let (rs, rl) = fr.readSlice() else { out.malformed = true; return }
        var rr = ProtoReader(base: base + rs, count: rl)
        while let (rf, rw) = rr.readTag() {
          if rf == 1 && rw == 0 {
            guard let v = rr.readVarint(), let n = nonNegativeInt(v) else { out.malformed = true; return }
            out.rotation = n
          } else if !rr.skip(rw) {
            out.malformed = true; return
          }
        }
        if rr.failed { out.malformed = true; return }
      case (3, 0):
        guard let v = fr.readVarint(), let n = nonNegativeInt(v) else { out.malformed = true; return }
        out.width = n
      case (4, 0):
        guard let v = fr.readVarint(), let n = nonNegativeInt(v) else { out.malformed = true; return }
        out.height = n
      case (7, 2):
        guard let (fs, fl) = fr.readSlice() else { out.malformed = true; return }
        var fd = AndroidFoldedDisplay()
        var fdr = ProtoReader(base: base + fs, count: fl)
        while let (fdf, fdw) = fdr.readTag() {
          switch (fdf, fdw) {
          case (1, 0):
            guard let v = fdr.readVarint(), let n = nonNegativeInt(v) else { out.malformed = true; return }
            fd.width = n
          case (2, 0):
            guard let v = fdr.readVarint(), let n = nonNegativeInt(v) else { out.malformed = true; return }
            fd.height = n
          case (3, 0):
            guard let v = fdr.readVarint(), let n = nonNegativeInt(v) else { out.malformed = true; return }
            fd.xOffset = n
          case (4, 0):
            guard let v = fdr.readVarint(), let n = nonNegativeInt(v) else { out.malformed = true; return }
            fd.yOffset = n
          default:
            if !fdr.skip(fdw) { out.malformed = true; return }
          }
        }
        if fdr.failed { out.malformed = true; return }
        if fd.isActive { out.folded = fd }
      default:
        if !fr.skip(fw) { out.malformed = true; return }
      }
    }
    if fr.failed { out.malformed = true }
  }
}

private struct ProtoWriter {
  var data = Data()

  mutating func varint(_ v: UInt64) {
    var x = v
    while x >= 0x80 {
      data.append(UInt8((x & 0x7f) | 0x80))
      x >>= 7
    }
    data.append(UInt8(x))
  }

  mutating func fieldVarint(_ f: UInt64, _ v: UInt64) {
    if v == 0 { return }
    varint((f << 3) | 0)
    varint(v)
  }
}

private struct ProtoReader {
  let base: UnsafePointer<UInt8>
  let count: Int
  var pos = 0
  var failed = false

  mutating func readVarint() -> UInt64? {
    var result: UInt64 = 0
    var shift: UInt64 = 0
    while pos < count && shift <= 63 {
      let b = base[pos]
      pos += 1
      if shift == 63 && b > 1 { failed = true; return nil }
      result |= UInt64(b & 0x7f) << shift
      if (b & 0x80) == 0 { return result }
      shift += 7
    }
    failed = true
    return nil
  }

  mutating func readTag() -> (UInt64, UInt64)? {
    guard pos < count else { return nil }
    guard let key = readVarint() else { return nil }
    return (key >> 3, key & 7)
  }

  mutating func readSlice() -> (Int, Int)? {
    guard let len = readVarint(), len <= UInt64(count - pos) else { failed = true; return nil }
    let start = pos
    pos += Int(len)
    return (start, Int(len))
  }

  mutating func skip(_ wire: UInt64) -> Bool {
    switch wire {
    case 0: return readVarint() != nil
    case 1:
      guard count - pos >= 8 else { return false }
      pos += 8
      return true
    case 2: return readSlice() != nil
    case 5:
      guard count - pos >= 4 else { return false }
      pos += 4
      return true
    default: return false
    }
  }
}

final class AndroidGrpcClient {
  static let streamScreenshotPath = "/android.emulation.control.EmulatorController/streamScreenshot"
  static let maxMessageBytes = 64 * 1024 * 1024
  static let maxFrameReadBytes = 16 * 1024 * 1024
  static let initialWindowSize: UInt32 = 16 * 1024 * 1024
  static let maxFrameSize: UInt32 = 1024 * 1024
  static let flowControlThreshold: UInt32 = 4 * 1024 * 1024

  private let fd: Int32
  private let authority: String
  private let bearer: String
  private var nextStreamId: UInt32 = 1
  private let fdLock = NSLock()
  private var didShutdown = false
  private var didClose = false

  init(port: UInt16, token: String) throws {
    let s = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard s >= 0 else { throw AndroidGrpcError.connectFailed(errno) }
    var one: Int32 = 1
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
    setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    var rcvBuf: Int32 = 4 * 1024 * 1024
    setsockopt(s, SOL_SOCKET, SO_RCVBUF, &rcvBuf, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = port.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let rc = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.connect(s, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard rc == 0 else {
      let e = errno
      Darwin.close(s)
      throw AndroidGrpcError.connectFailed(e)
    }
    fd = s
    authority = "127.0.0.1:\(port)"
    bearer = "Bearer \(token)"
    do {
      try sendPreface()
    } catch {
      shutdown()
      close()
      throw error
    }
  }

  /// Unblocks any blocked `read`/`write` without releasing the fd number until `close()`.
  func shutdown() {
    fdLock.lock()
    let shouldShutdown = !didShutdown && !didClose
    if shouldShutdown { didShutdown = true }
    fdLock.unlock()
    if shouldShutdown { _ = Darwin.shutdown(fd, SHUT_RDWR) }
  }

  func close() {
    fdLock.lock()
    let shouldClose = !didClose
    if shouldClose {
      didShutdown = true
      didClose = true
    }
    fdLock.unlock()
    if shouldClose { _ = Darwin.close(fd) }
  }

  deinit {
    close()
  }

  private func writeAll(_ ptr: UnsafeRawPointer, _ count: Int) throws {
    var off = 0
    while off < count {
      let n = Darwin.write(fd, ptr + off, count - off)
      if n < 0 {
        if errno == EINTR { continue }
        throw AndroidGrpcError.ioError(errno)
      }
      if n == 0 { throw AndroidGrpcError.eof }
      off += n
    }
  }

  private func readExact(into dst: UnsafeMutablePointer<UInt8>, count: Int) throws {
    var off = 0
    while off < count {
      let got = Darwin.read(fd, dst + off, count - off)
      if got < 0 {
        if errno == EINTR { continue }
        throw AndroidGrpcError.ioError(errno)
      }
      if got == 0 { throw AndroidGrpcError.eof }
      off += got
    }
  }

  private func sendFrame(type: UInt8, flags: UInt8, stream: UInt32, payload: [UInt8]) throws {
    var frame = [UInt8](repeating: 0, count: 9 + payload.count)
    let len = payload.count
    frame[0] = UInt8((len >> 16) & 0xff)
    frame[1] = UInt8((len >> 8) & 0xff)
    frame[2] = UInt8(len & 0xff)
    frame[3] = type
    frame[4] = flags
    let s = stream & 0x7fff_ffff
    frame[5] = UInt8((s >> 24) & 0xff)
    frame[6] = UInt8((s >> 16) & 0xff)
    frame[7] = UInt8((s >> 8) & 0xff)
    frame[8] = UInt8(s & 0xff)
    if !payload.isEmpty {
      frame.replaceSubrange(9..<(9 + payload.count), with: payload)
    }
    try frame.withUnsafeBytes { try writeAll($0.baseAddress!, $0.count) }
  }

  private func sendPreface() throws {
    let preface = Array("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n".utf8)
    try preface.withUnsafeBytes { try writeAll($0.baseAddress!, $0.count) }
    var settings: [UInt8] = []
    func add(_ id: UInt16, _ val: UInt32) {
      settings.append(UInt8(id >> 8))
      settings.append(UInt8(id & 0xff))
      settings.append(UInt8((val >> 24) & 0xff))
      settings.append(UInt8((val >> 16) & 0xff))
      settings.append(UInt8((val >> 8) & 0xff))
      settings.append(UInt8(val & 0xff))
    }
    add(0x01, 0) // HEADER_TABLE_SIZE = 0 (no dynamic HPACK table)
    add(0x04, Self.initialWindowSize)
    add(0x05, Self.maxFrameSize)
    try sendFrame(type: 0x04, flags: 0, stream: 0, payload: settings)
    try sendWindowUpdate(stream: 0, increment: Self.initialWindowSize)
  }

  func sendWindowUpdate(stream: UInt32, increment: UInt32) throws {
    let v = increment & 0x7fff_ffff
    try sendFrame(type: 0x08, flags: 0, stream: stream, payload: [
      UInt8((v >> 24) & 0xff), UInt8((v >> 16) & 0xff), UInt8((v >> 8) & 0xff), UInt8(v & 0xff),
    ])
  }

  func sendCancel(stream: UInt32) {
    _ = try? sendFrame(type: 0x03, flags: 0, stream: stream, payload: [0, 0, 0, 8])
  }

  private static func hpackInt(_ out: inout [UInt8], mask: UInt8, bits: Int, val: Int) {
    let maxP = (1 << bits) - 1
    if val < maxP {
      out.append(mask | UInt8(val))
    } else {
      out.append(mask | UInt8(maxP))
      var v = val - maxP
      while v >= 128 {
        out.append(UInt8((v & 0x7f) | 0x80))
        v >>= 7
      }
      out.append(UInt8(v))
    }
  }

  private static func hpackStr(_ out: inout [UInt8], _ s: String) {
    let b = Array(s.utf8)
    hpackInt(&out, mask: 0x00, bits: 7, val: b.count)
    out.append(contentsOf: b)
  }

  static func encodeRequestHeaders(path: String, authority: String, bearer: String) -> [UInt8] {
    var h: [UInt8] = []
    h.append(0x83) // :method POST
    h.append(0x86) // :scheme http
    hpackInt(&h, mask: 0x00, bits: 4, val: 4); hpackStr(&h, path)
    hpackInt(&h, mask: 0x00, bits: 4, val: 1); hpackStr(&h, authority)
    hpackInt(&h, mask: 0x00, bits: 4, val: 31); hpackStr(&h, "application/grpc")
    h.append(0x00); hpackStr(&h, "te"); hpackStr(&h, "trailers")
    // authorization (static index 23) as literal never-indexed (0x10).
    hpackInt(&h, mask: 0x10, bits: 4, val: 23); hpackStr(&h, bearer)
    return h
  }

  func startStreamScreenshot(side: Int) throws -> UInt32 {
    let body = AndroidGrpcProto.encodeImageFormatRGB888(side: side)
    let sid = nextStreamId
    nextStreamId += 2
    let headers = Self.encodeRequestHeaders(path: Self.streamScreenshotPath, authority: authority, bearer: bearer)
    try sendFrame(type: 0x01, flags: 0x04, stream: sid, payload: headers)
    var grpc = [UInt8](repeating: 0, count: 5 + body.count)
    let n = UInt32(body.count)
    grpc[1] = UInt8((n >> 24) & 0xff)
    grpc[2] = UInt8((n >> 16) & 0xff)
    grpc[3] = UInt8((n >> 8) & 0xff)
    grpc[4] = UInt8(n & 0xff)
    body.copyBytes(to: &grpc[5], count: body.count)
    try sendFrame(type: 0x00, flags: 0x01, stream: sid, payload: grpc)
    return sid
  }

  func streamMessages(
    stream sid: UInt32,
    stopCheck: () -> Bool,
    onMessage: (UnsafeBufferPointer<UInt8>) throws -> Void
  ) throws {
    var head = [UInt8](repeating: 0, count: 9)
    var scratch = [UInt8](repeating: 0, count: 64 * 1024)
    var grpcHeader = [UInt8](repeating: 0, count: 5)
    var grpcHeaderFilled = 0
    var msgBuf = [UInt8]()
    var msgExpected = -1
    var msgFilled = 0
    var connAcc: UInt32 = 0
    var streamAcc: UInt32 = 0

    while !stopCheck() {
      try head.withUnsafeMutableBufferPointer { try readExact(into: $0.baseAddress!, count: 9) }
      let len = (Int(head[0]) << 16) | (Int(head[1]) << 8) | Int(head[2])
      let type = head[3]
      let flags = head[4]
      let stream = ((UInt32(head[5]) & 0x7f) << 24) | (UInt32(head[6]) << 16) | (UInt32(head[7]) << 8) | UInt32(head[8])

      if type == 0x00 && stream == sid {
        let padded = (flags & 0x08) != 0
        var padLen = 0
        var dataLeft = len
        if padded {
          guard dataLeft > 0 else { throw AndroidGrpcError.protocolError("empty padded DATA") }
          var p: UInt8 = 0
          try readExact(into: &p, count: 1)
          padLen = Int(p)
          guard padLen <= dataLeft - 1 else { throw AndroidGrpcError.protocolError("invalid DATA padding") }
          dataLeft -= 1 + padLen
        }
        while dataLeft > 0 {
          if msgExpected < 0 {
            let need = min(dataLeft, 5 - grpcHeaderFilled)
            try grpcHeader.withUnsafeMutableBufferPointer {
              try readExact(into: $0.baseAddress! + grpcHeaderFilled, count: need)
            }
            grpcHeaderFilled += need
            dataLeft -= need
            if grpcHeaderFilled == 5 {
              guard grpcHeader[0] == 0 else { throw AndroidGrpcError.compressedMessage }
              let mlen64 = (UInt64(grpcHeader[1]) << 24) | (UInt64(grpcHeader[2]) << 16) | (UInt64(grpcHeader[3]) << 8) | UInt64(grpcHeader[4])
              guard mlen64 <= UInt64(Self.maxMessageBytes) else { throw AndroidGrpcError.oversizeMessage }
              let mlen = Int(mlen64)
              if msgBuf.count < mlen { msgBuf = [UInt8](repeating: 0, count: mlen) }
              msgExpected = mlen
              msgFilled = 0
              grpcHeaderFilled = 0
              if mlen == 0 {
                try onMessage(UnsafeBufferPointer<UInt8>(start: nil, count: 0))
                msgExpected = -1
                if stopCheck() { return }
              }
            }
          } else {
            let need = min(dataLeft, msgExpected - msgFilled)
            if need > 0 {
              try msgBuf.withUnsafeMutableBufferPointer {
                try readExact(into: $0.baseAddress! + msgFilled, count: need)
              }
              msgFilled += need
              dataLeft -= need
            }
            if msgFilled == msgExpected {
              try msgBuf.withUnsafeBufferPointer { ptr in
                try onMessage(UnsafeBufferPointer(start: ptr.baseAddress, count: msgExpected))
              }
              msgExpected = -1
              msgFilled = 0
              if stopCheck() {
                sendCancel(stream: sid)
                return
              }
            }
          }
        }
        if padLen > 0 {
          if scratch.count < padLen { scratch = [UInt8](repeating: 0, count: padLen) }
          try scratch.withUnsafeMutableBufferPointer { try readExact(into: $0.baseAddress!, count: padLen) }
        }
        if len > 0 {
          connAcc += UInt32(len)
          streamAcc += UInt32(len)
          if connAcc >= Self.flowControlThreshold {
            try sendWindowUpdate(stream: 0, increment: connAcc)
            connAcc = 0
          }
          if streamAcc >= Self.flowControlThreshold {
            try sendWindowUpdate(stream: sid, increment: streamAcc)
            streamAcc = 0
          }
        }
        if (flags & 0x01) != 0 {
          if msgExpected >= 0 || grpcHeaderFilled > 0 { throw AndroidGrpcError.truncatedMessage }
          throw AndroidGrpcError.streamEnded("END_STREAM")
        }
        continue
      }

      guard len <= Self.maxFrameReadBytes else { throw AndroidGrpcError.protocolError("frame too large") }
      if len > scratch.count { scratch = [UInt8](repeating: 0, count: len) }
      if len > 0 {
        try scratch.withUnsafeMutableBufferPointer { try readExact(into: $0.baseAddress!, count: len) }
      }
      switch type {
      case 0x04: // SETTINGS
        if (flags & 0x01) == 0 { try sendFrame(type: 0x04, flags: 0x01, stream: 0, payload: []) }
      case 0x06: // PING
        guard len == 8 && stream == 0 else {
          throw AndroidGrpcError.protocolError("invalid PING frame")
        }
        if (flags & 0x01) == 0 { try sendFrame(type: 0x06, flags: 0x01, stream: 0, payload: Array(scratch[0..<len])) }
      case 0x07: // GOAWAY
        throw AndroidGrpcError.streamEnded("GOAWAY")
      case 0x03: // RST_STREAM
        if stream == sid { throw AndroidGrpcError.streamEnded("RST_STREAM") }
      case 0x01: // HEADERS (zero HPACK decoding; END_STREAM ends the stream)
        if stream == sid && (flags & 0x01) != 0 { throw AndroidGrpcError.streamEnded("HEADERS END_STREAM") }
      case 0x00: // DATA on another stream
        if len > 0 {
          connAcc += UInt32(len)
          if connAcc >= Self.flowControlThreshold {
            try sendWindowUpdate(stream: 0, increment: connAcc)
            connAcc = 0
          }
        }
      default:
        break
      }
    }
  }
}
