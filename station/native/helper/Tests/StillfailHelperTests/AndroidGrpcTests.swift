import CoreMedia
import CoreVideo
import Darwin
import Foundation
import Testing
import VideoToolbox
@testable import StillfailHelper

// MARK: - Deterministic Fake HTTP/2 (h2c) Emulator Server

private final class FakeH2CEmulatorServer: @unchecked Sendable {
  let listener: Int32
  let port: UInt16
  private let lock = NSLock()
  private(set) var receivedSettings: [(UInt16, UInt32)] = []
  private(set) var receivedHeadersPayload: [UInt8] = []
  private(set) var receivedRequestBody: [UInt8] = []
  private(set) var receivedPingAck: [UInt8]?
  private(set) var receivedWindowUpdates: [(UInt32, UInt32)] = []
  private var acceptedFd: Int32 = -1
  private let done = DispatchSemaphore(value: 0)
  private let script: (Int32, UInt32, FakeH2CEmulatorServer) -> Void

  init(script: @escaping (Int32, UInt32, FakeH2CEmulatorServer) -> Void) throws {
    self.script = script
    let s = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard s >= 0 else { throw NSError(domain: "fake-h2c", code: Int(errno)) }
    var one: Int32 = 1
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
    setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let bound = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(s, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bound == 0, Darwin.listen(s, 4) == 0 else {
      Darwin.close(s)
      throw NSError(domain: "fake-h2c", code: Int(errno))
    }
    var sin = sockaddr_in()
    var slen = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &sin) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.getsockname(s, $0, &slen)
      }
    }
    self.listener = s
    self.port = UInt16(bigEndian: sin.sin_port)
    Thread.detachNewThread { [weak self] in self?.run() }
  }

  func stop() {
    lock.lock()
    let fd = acceptedFd
    acceptedFd = -1
    lock.unlock()
    if fd >= 0 {
      _ = Darwin.shutdown(fd, SHUT_RDWR)
      _ = Darwin.close(fd)
    }
    _ = Darwin.shutdown(listener, SHUT_RDWR)
    _ = Darwin.close(listener)
    _ = done.wait(timeout: .now() + 2)
  }

  private func run() {
    defer { done.signal() }
    let c = Darwin.accept(listener, nil, nil)
    guard c >= 0 else { return }
    var one: Int32 = 1
    setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
    setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    lock.lock()
    acceptedFd = c
    lock.unlock()
    defer {
      lock.lock()
      let stillMine = acceptedFd == c
      if stillMine { acceptedFd = -1 }
      lock.unlock()
      if stillMine { _ = Darwin.close(c) }
    }

    guard let preface = Self.readExact(c, 24),
      String(decoding: preface, as: UTF8.self) == "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"
    else { return }

    // Read frames until we receive the request DATA frame with END_STREAM.
    var requestStream: UInt32 = 0
    while true {
      guard let frame = Self.readFrame(c) else { return }
      switch frame.type {
      case 0x04: // SETTINGS
        if (frame.flags & 0x01) == 0 {
          var parsed: [(UInt16, UInt32)] = []
          var i = 0
          while i + 6 <= frame.payload.count {
            let id = (UInt16(frame.payload[i]) << 8) | UInt16(frame.payload[i + 1])
            let val = (UInt32(frame.payload[i + 2]) << 24) | (UInt32(frame.payload[i + 3]) << 16)
              | (UInt32(frame.payload[i + 4]) << 8) | UInt32(frame.payload[i + 5])
            parsed.append((id, val))
            i += 6
          }
          lock.lock(); receivedSettings = parsed; lock.unlock()
          Self.sendFrame(c, type: 0x04, flags: 0x01, stream: 0, payload: [])
        }
      case 0x08: // WINDOW_UPDATE
        if frame.payload.count == 4 {
          let inc = (UInt32(frame.payload[0]) << 24) | (UInt32(frame.payload[1]) << 16)
            | (UInt32(frame.payload[2]) << 8) | UInt32(frame.payload[3])
          lock.lock(); receivedWindowUpdates.append((frame.stream, inc)); lock.unlock()
        }
      case 0x01: // HEADERS
        requestStream = frame.stream
        lock.lock(); receivedHeadersPayload = frame.payload; lock.unlock()
      case 0x00: // DATA
        requestStream = frame.stream
        if frame.payload.count >= 5 {
          lock.lock(); receivedRequestBody.append(contentsOf: frame.payload[5...]); lock.unlock()
        }
        if (frame.flags & 0x01) != 0 {
          script(c, requestStream, self)
          return
        }
      default:
        break
      }
    }
  }

  func drainUntilPingAck(_ fd: Int32) {
    while let f = Self.readFrame(fd) {
      if f.type == 0x06 && (f.flags & 0x01) != 0 {
        lock.lock(); receivedPingAck = f.payload; lock.unlock()
        return
      }
    }
  }

  static func readExact(_ fd: Int32, _ n: Int) -> [UInt8]? {
    var buf = [UInt8](repeating: 0, count: n)
    var off = 0
    while off < n {
      let got = buf.withUnsafeMutableBufferPointer { Darwin.read(fd, $0.baseAddress! + off, n - off) }
      if got < 0 && errno == EINTR { continue }
      if got <= 0 { return nil }
      off += got
    }
    return buf
  }

  static func readFrame(_ fd: Int32) -> (type: UInt8, flags: UInt8, stream: UInt32, payload: [UInt8])? {
    guard let head = readExact(fd, 9) else { return nil }
    let len = (Int(head[0]) << 16) | (Int(head[1]) << 8) | Int(head[2])
    let type = head[3]
    let flags = head[4]
    let sid = ((UInt32(head[5]) & 0x7f) << 24) | (UInt32(head[6]) << 16) | (UInt32(head[7]) << 8) | UInt32(head[8])
    let payload = len > 0 ? (readExact(fd, len) ?? []) : []
    return (type, flags, sid, payload)
  }

  static func sendFrame(_ fd: Int32, type: UInt8, flags: UInt8, stream: UInt32, payload: [UInt8]) {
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
    if !payload.isEmpty { frame.replaceSubrange(9..<(9 + payload.count), with: payload) }
    frame.withUnsafeBytes { raw in
      var off = 0
      while off < raw.count {
        let n = Darwin.write(fd, raw.baseAddress! + off, raw.count - off)
        if n < 0 && errno == EINTR { continue }
        if n <= 0 { return }
        off += n
      }
    }
  }

  static func grpcFrame(_ proto: [UInt8]) -> [UInt8] {
    let n = UInt32(proto.count)
    var out: [UInt8] = [0, UInt8((n >> 24) & 0xff), UInt8((n >> 16) & 0xff), UInt8((n >> 8) & 0xff), UInt8(n & 0xff)]
    out.append(contentsOf: proto)
    return out
  }

  static func sendPaddedData(_ fd: Int32, stream: UInt32, chunk: [UInt8], padLen: UInt8, endStream: Bool = false) {
    var payload: [UInt8] = [padLen]
    payload.append(contentsOf: chunk)
    payload.append(contentsOf: repeatElement(0, count: Int(padLen)))
    let flags: UInt8 = 0x08 | (endStream ? 0x01 : 0x00)
    sendFrame(fd, type: 0x00, flags: flags, stream: stream, payload: payload)
  }
}

// MARK: - Protobuf Test Encoder

private func varint(_ v: UInt64) -> [UInt8] {
  var x = v
  var out: [UInt8] = []
  while x >= 0x80 {
    out.append(UInt8((x & 0x7f) | 0x80))
    x >>= 7
  }
  out.append(UInt8(x))
  return out
}

private func fieldVarint(_ f: UInt64, _ v: UInt64) -> [UInt8] {
  varint((f << 3) | 0) + varint(v)
}

private func fieldBytes(_ f: UInt64, _ b: [UInt8]) -> [UInt8] {
  varint((f << 3) | 2) + varint(UInt64(b.count)) + b
}

private func encodeTestImage(
  pixelFormat: UInt64 = 2,
  width: Int,
  height: Int,
  emuRotation: Int = 0,
  folded: (Int, Int, Int, Int)? = nil,
  pixels: [UInt8],
  seq: UInt32 = 1,
  timestampUs: UInt64 = 123_456
) -> [UInt8] {
  var fmt = fieldVarint(1, pixelFormat) + fieldVarint(3, UInt64(width)) + fieldVarint(4, UInt64(height))
  if emuRotation != 0 {
    fmt += fieldBytes(2, fieldVarint(1, UInt64(emuRotation)))
  }
  if let fd = folded {
    let fdb = fieldVarint(1, UInt64(fd.0)) + fieldVarint(2, UInt64(fd.1)) + fieldVarint(3, UInt64(fd.2)) + fieldVarint(4, UInt64(fd.3))
    fmt += fieldBytes(7, fdb)
  }
  return fieldBytes(1, fmt) + fieldBytes(4, pixels) + fieldVarint(5, UInt64(seq)) + fieldVarint(6, timestampUs)
}

/// Builds a 4-quadrant upright RGB888 image (TL=Red, TR=Green, BL=Blue, BR=White) rotated counter-clockwise
/// by `cwTurns` so rotating it `cwTurns` clockwise yields upright TL=Red, TR=Green, BL=Blue, BR=White.
private func makeQuadrantRGB888(uprightW: Int, uprightH: Int, emuRotation: Int, uiRotation: Int) -> (Int, Int, [UInt8]) {
  let cwTurns = (emuRotation - uiRotation) & 3
  let ccwTurns = (4 - cwTurns) & 3
  let (outW, outH) = ccwTurns % 2 == 1 ? (uprightH, uprightW) : (uprightW, uprightH)
  var buf = [UInt8](repeating: 0, count: outW * outH * 3)
  for y in 0..<outH {
    for x in 0..<outW {
      // Map (x, y) in emulator buffer to (ux, uy) in upright image after rotating cwTurns clockwise.
      let ux: Int
      let uy: Int
      switch cwTurns {
      case 1: ux = outH - 1 - y; uy = x
      case 2: ux = outW - 1 - x; uy = outH - 1 - y
      case 3: ux = y; uy = outW - 1 - x
      default: ux = x; uy = y
      }
      let color: (UInt8, UInt8, UInt8)
      if uy < uprightH / 2 {
        color = ux < uprightW / 2 ? (255, 0, 0) : (0, 255, 0)
      } else {
        color = ux < uprightW / 2 ? (0, 0, 255) : (255, 255, 255)
      }
      let i = (y * outW + x) * 3
      buf[i] = color.0
      buf[i + 1] = color.1
      buf[i + 2] = color.2
    }
  }
  return (outW, outH, buf)
}

private func writeTempDiscovery(contents: String, mode: mode_t = 0o600) throws -> String {
  let path = FileManager.default.temporaryDirectory.appendingPathComponent("android-disc-\(UUID().uuidString).ini").path
  FileManager.default.createFile(atPath: path, contents: Data(contents.utf8))
  chmod(path, mode)
  return path
}

private func makeSocketPair() throws -> (Channel, Channel) {
  var fds: [Int32] = [-1, -1]
  guard socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0 else {
    throw NSError(domain: "socketpair", code: Int(errno))
  }
  return (Channel(fd: fds[0]), Channel(fd: fds[1]))
}

private func parseJSON(_ data: Data) -> [String: Any] {
  (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
}

private func decodeH264Frame(avcC: Data, sample: Data) -> CVPixelBuffer? {
  var formatDesc: CMFormatDescription?
  let atomKey = "avcC" as CFString
  let extensions: [CFString: Any] = [
    kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms: [atomKey: avcC] as [CFString: Any]
  ]
  guard CMVideoFormatDescriptionCreate(
    allocator: nil,
    codecType: kCMVideoCodecType_H264,
    width: 1,
    height: 1,
    extensions: extensions as CFDictionary,
    formatDescriptionOut: &formatDesc
  ) == noErr, let desc = formatDesc else { return nil }

  // Parse SPS/PPS directly from avcC for reliable VideoToolbox decoding.
  let bytes = [UInt8](avcC)
  guard bytes.count >= 7 else { return nil }
  let numSPS = Int(bytes[5] & 0x1f)
  var off = 6
  var paramSets: [[UInt8]] = []
  for _ in 0..<numSPS {
    guard off + 2 <= bytes.count else { return nil }
    let l = (Int(bytes[off]) << 8) | Int(bytes[off + 1]); off += 2
    guard off + l <= bytes.count else { return nil }
    paramSets.append(Array(bytes[off..<(off + l)])); off += l
  }
  guard off < bytes.count else { return nil }
  let numPPS = Int(bytes[off]); off += 1
  for _ in 0..<numPPS {
    guard off + 2 <= bytes.count else { return nil }
    let l = (Int(bytes[off]) << 8) | Int(bytes[off + 1]); off += 2
    guard off + l <= bytes.count else { return nil }
    paramSets.append(Array(bytes[off..<(off + l)])); off += l
  }
  var vtDesc: CMVideoFormatDescription?
  let nalLen = Int32((bytes[4] & 0x03) + 1)
  let okDesc = paramSets.withUnsafeBufferPointers { ptrs, sizes in
    CMVideoFormatDescriptionCreateFromH264ParameterSets(
      allocator: nil,
      parameterSetCount: ptrs.count,
      parameterSetPointers: ptrs,
      parameterSetSizes: sizes,
      nalUnitHeaderLength: nalLen,
      formatDescriptionOut: &vtDesc
    )
  }
  let finalDesc = (okDesc == noErr && vtDesc != nil) ? vtDesc! : desc

  var session: VTDecompressionSession?
  let dstAttrs: [CFString: Any] = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA]
  guard VTDecompressionSessionCreate(
    allocator: nil,
    formatDescription: finalDesc,
    decoderSpecification: nil,
    imageBufferAttributes: dstAttrs as CFDictionary,
    outputCallback: nil,
    decompressionSessionOut: &session
  ) == noErr, let decoder = session else { return nil }
  defer { VTDecompressionSessionInvalidate(decoder) }

  var block: CMBlockBuffer?
  let raw = [UInt8](sample)
  guard CMBlockBufferCreateWithMemoryBlock(
    allocator: nil, memoryBlock: nil, blockLength: raw.count, blockAllocator: nil,
    customBlockSource: nil, offsetToData: 0, dataLength: raw.count, flags: 0, blockBufferOut: &block
  ) == noErr, let blk = block else { return nil }
  raw.withUnsafeBytes { _ = CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: blk, offsetIntoDestination: 0, dataLength: raw.count) }

  var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
  var sampleBuf: CMSampleBuffer?
  var size = raw.count
  guard CMSampleBufferCreateReady(
    allocator: nil, dataBuffer: blk, formatDescription: finalDesc, sampleCount: 1,
    sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1,
    sampleSizeArray: &size, sampleBufferOut: &sampleBuf
  ) == noErr, let sb = sampleBuf else { return nil }

  var decoded: CVPixelBuffer?
  var infoFlags = VTDecodeInfoFlags()
  let st = VTDecompressionSessionDecodeFrame(decoder, sampleBuffer: sb, flags: [], infoFlagsOut: &infoFlags) { status, _, buf, _, _ in
    if status == noErr { decoded = buf }
  }
  guard st == noErr else { return nil }
  VTDecompressionSessionWaitForAsynchronousFrames(decoder)
  return decoded
}

private extension Array where Element == [UInt8] {
  func withUnsafeBufferPointers<R>(_ body: ([UnsafePointer<UInt8>], [Int]) -> R) -> R {
    func recurse(_ idx: Int, _ ptrs: [UnsafePointer<UInt8>], _ sizes: [Int]) -> R {
      if idx == count { return body(ptrs, sizes) }
      return self[idx].withUnsafeBufferPointer { buf in
        recurse(idx + 1, ptrs + [buf.baseAddress!], sizes + [buf.count])
      }
    }
    return recurse(0, [], [])
  }
}

private func quadrantRGB(_ buf: CVPixelBuffer, qx: Int, qy: Int) -> (Double, Double, Double) {
  CVPixelBufferLockBaseAddress(buf, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(buf, .readOnly) }
  let w = CVPixelBufferGetWidth(buf)
  let h = CVPixelBufferGetHeight(buf)
  let stride = CVPixelBufferGetBytesPerRow(buf)
  let base = CVPixelBufferGetBaseAddress(buf)!.assumingMemoryBound(to: UInt8.self)
  let cx = qx == 0 ? w / 4 : (3 * w) / 4
  let cy = qy == 0 ? h / 4 : (3 * h) / 4
  let p = base + cy * stride + cx * 4
  return (Double(p[2]), Double(p[1]), Double(p[0])) // BGRA -> RGB
}

private func matchesRGB(_ actual: (Double, Double, Double), _ expected: (Double, Double, Double)) -> Bool {
  abs(actual.0 - expected.0) < 40 && abs(actual.1 - expected.1) < 40 && abs(actual.2 - expected.2) < 40
}

private func containsSubsequence(_ haystack: [UInt8], _ needle: [UInt8]) -> Bool {
  guard !needle.isEmpty && haystack.count >= needle.count else { return false }
  for i in 0...(haystack.count - needle.count) where Array(haystack[i..<(i + needle.count)]) == needle {
    return true
  }
  return false
}

// MARK: - 1. h2c zero HPACK, auth never-indexed, framing & wrong token

@Test
func h2cZeroHpackAuthAndFraming() throws {
  let secretToken = "SUPER_SECRET_TOKEN_XYZ_987"
  let msgPayload = encodeTestImage(width: 2, height: 2, pixels: [UInt8](repeating: 0xab, count: 12), seq: 7)
  let framed = FakeH2CEmulatorServer.grpcFrame(msgPayload)
  let mid = framed.count / 2
  let pingPayload: [UInt8] = [1, 2, 3, 4, 5, 6, 7, 8]

  let server = try FakeH2CEmulatorServer { fd, sid, srv in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x06, flags: 0, stream: 0, payload: pingPayload)
    srv.drainUntilPingAck(fd)
    FakeH2CEmulatorServer.sendPaddedData(fd, stream: sid, chunk: Array(framed[0..<mid]), padLen: 5)
    FakeH2CEmulatorServer.sendPaddedData(fd, stream: sid, chunk: Array(framed[mid...]), padLen: 3)
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x01, flags: 0x05, stream: sid, payload: [0x88]) // HEADERS+END_STREAM
  }
  defer { server.stop() }

  let client = try AndroidGrpcClient(port: server.port, token: secretToken)
  let sid = try client.startStreamScreenshot(side: 1920)
  var got: [AndroidGrpcImage] = []
  var endErr: Error?
  do {
    try client.streamMessages(stream: sid, stopCheck: { false }) { buf in
      got.append(AndroidGrpcProto.decodeImage(buf))
    }
  } catch {
    endErr = error
  }
  client.close()

  #expect(server.receivedSettings.contains(where: { $0.0 == 0x01 && $0.1 == 0 }))
  #expect(server.receivedWindowUpdates.contains(where: { $0.0 == 0 && $0.1 == AndroidGrpcClient.initialWindowSize }))
  #expect(server.receivedPingAck == pingPayload)
  // authorization header uses never-indexed literal prefix (0x1f, 0x08 for static index 23).
  #expect(containsSubsequence(server.receivedHeadersPayload, [0x1f, 0x08]))
  // Request ImageFormat must specify RGB888 (field 1 = 2) and never include transport (field 6, tag 0x32).
  #expect(server.receivedRequestBody.starts(with: [0x08, 0x02]))
  #expect(!server.receivedRequestBody.contains(0x32))
  #expect(got.count == 1)
  #expect(got[0].width == 2 && got[0].height == 2 && got[0].seq == 7 && got[0].pixelLen == 12)
  #expect(endErr != nil)
  #expect(!String(describing: endErr!).contains(secretToken))

  // Wrong token path: immediate HEADERS+END_STREAM -> 0 frames, token not in error.
  let badServer = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x01, flags: 0x05, stream: sid, payload: [0x00, 0x01, 0x61])
  }
  defer { badServer.stop() }
  let badClient = try AndroidGrpcClient(port: badServer.port, token: secretToken)
  let badSid = try badClient.startStreamScreenshot(side: 1280)
  var badCount = 0
  var badErr: Error?
  do {
    try badClient.streamMessages(stream: badSid, stopCheck: { false }) { _ in badCount += 1 }
  } catch {
    badErr = error
  }
  badClient.close()
  #expect(badCount == 0)
  #expect(badErr != nil)
  #expect(!String(describing: badErr!).contains(secretToken))
  #expect(String(describing: AndroidGrpcError.eof).contains("eof") || String(describing: AndroidGrpcError.eof).contains("closed"))

  // A11: Zero-length gRPC DATA message ending right after the 5-byte header delivers callback immediately (including with END_STREAM).
  let zeroSrv = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0x01, stream: sid, payload: [0, 0, 0, 0, 0])
  }
  defer { zeroSrv.stop() }
  let zeroClient = try AndroidGrpcClient(port: zeroSrv.port, token: secretToken)
  let zeroSid = try zeroClient.startStreamScreenshot(side: 1280)
  var zeroCalls = 0
  var zeroErr: Error?
  do {
    try zeroClient.streamMessages(stream: zeroSid, stopCheck: { false }) { buf in
      #expect(buf.count == 0)
      zeroCalls += 1
    }
  } catch {
    zeroErr = error
  }
  zeroClient.close()
  #expect(zeroCalls == 1)
  if case .truncatedMessage = zeroErr as? AndroidGrpcError {
    Issue.record("zero-length gRPC message with END_STREAM must not fail as truncatedMessage")
  }

  // A6: Invalid PING frame (wrong length or non-zero stream) fails with protocolError.
  for (pingStream, pingBody) in [(UInt32(0), [UInt8](repeating: 1, count: 4)), (UInt32(1), [UInt8](repeating: 1, count: 8))] {
    let pingSrv = try FakeH2CEmulatorServer { fd, _, _ in
      FakeH2CEmulatorServer.sendFrame(fd, type: 0x06, flags: 0, stream: pingStream, payload: pingBody)
      while FakeH2CEmulatorServer.readFrame(fd) != nil {}
    }
    defer { pingSrv.stop() }
    let pingClient = try AndroidGrpcClient(port: pingSrv.port, token: secretToken)
    let pingSid = try pingClient.startStreamScreenshot(side: 1280)
    var pingErr: Error?
    do {
      try pingClient.streamMessages(stream: pingSid, stopCheck: { false }) { _ in }
    } catch {
      pingErr = error
    }
    pingClient.close()
    guard case .protocolError? = pingErr as? AndroidGrpcError else {
      Issue.record("expected protocolError for invalid PING stream=\(pingStream) len=\(pingBody.count), got \(String(describing: pingErr))")
      continue
    }
  }
}

// MARK: - 2. Token discovery & TLS guard

@Test
func androidViewTokenAndTlsGuard() throws {
  let secret = "SECRET_TOKEN_SHOULD_NOT_LEAK"
  let dir = FileManager.default.temporaryDirectory
  let good = try writeTempDiscovery(contents: "grpc.port=8554\ngrpc.token=\(secret)\n", mode: 0o600)
  let spaced = try writeTempDiscovery(contents: "  grpc.port = 8554 \r\n  grpc.token = a=b=c  \r\n", mode: 0o600)
  let crlfTls = try writeTempDiscovery(contents: "grpc.cer=/tmp/a.cer\r\ngrpc.token=\(secret)\r\n", mode: 0o600)
  let badMode = try writeTempDiscovery(contents: "grpc.port=8554\ngrpc.token=\(secret)\n", mode: 0o644)
  let tlsCert = try writeTempDiscovery(contents: "grpc.port=8554\ngrpc.cer=/tmp/a.cer\ngrpc.token=\(secret)\n", mode: 0o600)
  let tlsCA = try writeTempDiscovery(contents: "grpc.port=8554\ngrpc.ca=/tmp/ca.pem\ngrpc.token=\(secret)\n", mode: 0o600)
  let missing = try writeTempDiscovery(contents: "grpc.port=8554\n", mode: 0o600)
  let noPort = try writeTempDiscovery(contents: "grpc.token=\(secret)\n", mode: 0o600)
  let sym = dir.appendingPathComponent("android-disc-sym-\(UUID().uuidString).ini").path
  #expect(symlink(good, sym) == 0)
  defer {
    for p in [good, spaced, crlfTls, badMode, tlsCert, tlsCA, missing, noPort, sym] { try? FileManager.default.removeItem(atPath: p) }
  }

  #expect(try AndroidView.readDiscoveryToken(path: good, expectedPort: 8554) == secret)
  #expect(try AndroidView.readDiscoveryToken(path: spaced, expectedPort: 8554) == "a=b=c")

  for (path, port, expectedCode) in [
    (sym, UInt16(8554), "android_token"),
    (badMode, UInt16(8554), "android_token"),
    (tlsCert, UInt16(8554), "android_tls"),
    (tlsCA, UInt16(8554), "android_tls"),
    (crlfTls, UInt16(8554), "android_tls"),
    (missing, UInt16(8554), "android_token"),
    (noPort, UInt16(8554), "android_token"),
    (good, UInt16(8555), "android_token"),
  ] {
    do {
      _ = try AndroidView.readDiscoveryToken(path: path, expectedPort: port)
      Issue.record("expected failure for \(path) port=\(port)")
    } catch let err as AndroidViewFailure {
      #expect(err.code == expectedCode)
      #expect(!err.description.contains(secret))
    }
  }
}

// MARK: - 3. Odd width RGB888, truncation, and zero dimensions

@Test
func androidViewRgb888OddWidthAndTruncation() throws {
  let token = "tok-odd"

  // 3a. Odd width 991x1920 produces even-aligned 990x1920 valid H.264.
  let oddW = 991, oddH = 1920
  let oddPixels = [UInt8](repeating: 0x80, count: oddW * oddH * 3)
  let oddFrame = FakeH2CEmulatorServer.grpcFrame(encodeTestImage(width: oddW, height: oddH, pixels: oddPixels))
  let server = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: oddFrame)
    // Hold stream open until client cancels/closes.
    while FakeH2CEmulatorServer.readFrame(fd) != nil {}
  }
  defer { server.stop() }
  let disc = try writeTempDiscovery(contents: "grpc.port=\(server.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: disc) }

  let (serverSide, clientSide) = try makeSocketPair()
  let view = AndroidView(channel: serverSide, options: ["side": 1920, "uiWidth": 1080, "uiHeight": 2092, "uiRotation": 0], port: server.port, discoveryPath: disc)
  let runDone = DispatchSemaphore(value: 0)
  Thread.detachNewThread { view.run(); runDone.signal() }

  let openMsg = try #require(clientSide.message())
  #expect(openMsg.0 == 1)
  let openJSON = parseJSON(openMsg.1)
  #expect((openJSON["width"] as? Int) == 990)
  #expect((openJSON["height"] as? Int) == 1920)
  #expect((openJSON["codec"] as? String) == "h264")
  clientSide.send(1, Data()) // request next frame
  var gotConfig = false
  var gotFrame = false
  while !(gotConfig && gotFrame), let (kind, payload) = clientSide.message() {
    if kind == 2 {
      let w = Int(UInt32(payload[0]) << 24 | UInt32(payload[1]) << 16 | UInt32(payload[2]) << 8 | UInt32(payload[3]))
      let h = Int(UInt32(payload[4]) << 24 | UInt32(payload[5]) << 16 | UInt32(payload[6]) << 8 | UInt32(payload[7]))
      #expect(w == 990 && h == 1920)
      gotConfig = true
    } else if kind == 3 {
      #expect(payload.count > 9)
      gotFrame = true
    }
  }
  #expect(gotConfig && gotFrame)
  _ = Darwin.close(clientSide.fd)
  _ = runDone.wait(timeout: .now() + 5)
  _ = Darwin.close(serverSide.fd)

  // 3b. Empty 0x0 frames (display inactive/off) are ignored before AND after open without failing.
  let emptyFrame = FakeH2CEmulatorServer.grpcFrame(encodeTestImage(width: 0, height: 0, pixels: []))
  let validAfterEmpty = FakeH2CEmulatorServer.grpcFrame(encodeTestImage(width: 96, height: 96, pixels: [UInt8](repeating: 0x55, count: 96 * 96 * 3)))
  let emptySrv = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: emptyFrame)
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: validAfterEmpty)
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: emptyFrame)
    while FakeH2CEmulatorServer.readFrame(fd) != nil {}
  }
  defer { emptySrv.stop() }
  let emptyDisc = try writeTempDiscovery(contents: "grpc.port=\(emptySrv.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: emptyDisc) }
  let (se, ce) = try makeSocketPair()
  let ve = AndroidView(channel: se, options: ["side": 1280], port: emptySrv.port, discoveryPath: emptyDisc)
  let de = DispatchSemaphore(value: 0)
  Thread.detachNewThread { ve.run(); de.signal() }
  let openAfterEmpty = try #require(ce.message())
  #expect(openAfterEmpty.0 == 1 && parseJSON(openAfterEmpty.1)["error"] == nil)
  #expect((parseJSON(openAfterEmpty.1)["width"] as? Int) == 96)
  // Static/post-open empty frame must not stop the view: request a frame and ensure H.264 arrives.
  ce.send(1, Data())
  var gotPostEmptyFrame = false
  while let (k, p) = ce.message() {
    if k == 4 && parseJSON(p)["stopped"] != nil { Issue.record("unexpected stopped after 0x0 frame"); break }
    if k == 3 { gotPostEmptyFrame = true; break }
  }
  #expect(gotPostEmptyFrame)
  _ = Darwin.close(ce.fd)
  _ = de.wait(timeout: .now() + 5)
  _ = Darwin.close(se.fd)

  // 3c. Truncated payload fails with android_frame.
  let badFrame = FakeH2CEmulatorServer.grpcFrame(encodeTestImage(width: 16, height: 16, pixels: [UInt8](repeating: 0, count: 10)))
  let badSrv = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: badFrame)
    while FakeH2CEmulatorServer.readFrame(fd) != nil {}
  }
  defer { badSrv.stop() }
  let badDisc = try writeTempDiscovery(contents: "grpc.port=\(badSrv.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: badDisc) }
  let (s2, c2) = try makeSocketPair()
  let v2 = AndroidView(channel: s2, options: ["side": 1280], port: badSrv.port, discoveryPath: badDisc)
  let d2 = DispatchSemaphore(value: 0)
  Thread.detachNewThread { v2.run(); d2.signal() }
  let errMsg = try #require(c2.message())
  #expect(errMsg.0 == 1)
  #expect((parseJSON(errMsg.1)["code"] as? String) == "android_frame")
  _ = Darwin.close(c2.fd)
  _ = d2.wait(timeout: .now() + 5)
  _ = Darwin.close(s2.fd)
}

@Test
func androidViewMalformedProtobufDoesNotTrap() throws {
  // Huge varints (e.g. negative int32 encoded as 10-byte two's-complement UInt64.max) and 11-byte varint.
  let cases: [[UInt8]] = [
    fieldBytes(1, fieldVarint(1, 2) + fieldVarint(3, UInt64.max) + fieldVarint(4, 16)),
    fieldBytes(1, fieldVarint(1, 2) + fieldVarint(3, 16) + fieldVarint(4, 16) + fieldBytes(7, fieldVarint(3, UInt64.max))),
    fieldBytes(1, fieldVarint(1, 2) + fieldVarint(3, 16) + fieldVarint(4, 16) + fieldBytes(2, fieldVarint(1, UInt64.max))),
    [0x0a, 0x02, 0x18] + Array(repeating: 0x80, count: 11) + [0x01],
  ]
  for raw in cases {
    let decoded = raw.withUnsafeBufferPointer { AndroidGrpcProto.decodeImage($0) }
    #expect(decoded.malformed)
  }

  let token = "tok-bad-pb"
  let badFrame = FakeH2CEmulatorServer.grpcFrame(cases[0])
  let srv = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: badFrame)
    while FakeH2CEmulatorServer.readFrame(fd) != nil {}
  }
  defer { srv.stop() }
  let disc = try writeTempDiscovery(contents: "grpc.port=\(srv.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: disc) }
  let (s, c) = try makeSocketPair()
  let v = AndroidView(channel: s, options: ["side": 1280], port: srv.port, discoveryPath: disc)
  let d = DispatchSemaphore(value: 0)
  Thread.detachNewThread { v.run(); d.signal() }
  let err = try #require(c.message())
  #expect(err.0 == 1 && (parseJSON(err.1)["code"] as? String) == "android_frame")
  _ = Darwin.close(c.fd)
  _ = d.wait(timeout: .now() + 5)
  _ = Darwin.close(s.fd)
}

// MARK: - 4. All 8 rotation combinations + static op 10 re-rotation

@Test(.timeLimit(.minutes(1)))
func androidViewRotationAll8Cases() throws {
  let token = "tok-rot"

  let expected: [(Int, Int, (Double, Double, Double))] = [
    (0, 0, (255, 0, 0)),
    (1, 0, (0, 255, 0)),
    (0, 1, (0, 0, 255)),
    (1, 1, (255, 255, 255)),
  ]

  for emuRot in [0, 3] {
    for uiRot in 0...3 {
      let (uw, uh) = uiRot % 2 == 1 ? (160, 96) : (96, 160)
      let (fw, fh, pixels) = makeQuadrantRGB888(uprightW: uw, uprightH: uh, emuRotation: emuRot, uiRotation: uiRot)
      let frame = FakeH2CEmulatorServer.grpcFrame(encodeTestImage(width: fw, height: fh, emuRotation: emuRot, pixels: pixels))
      let server = try FakeH2CEmulatorServer { fd, sid, _ in
        FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: frame)
        while FakeH2CEmulatorServer.readFrame(fd) != nil {}
      }
      defer { server.stop() }
      let disc = try writeTempDiscovery(contents: "grpc.port=\(server.port)\ngrpc.token=\(token)\n", mode: 0o600)
      defer { try? FileManager.default.removeItem(atPath: disc) }

      let (s, c) = try makeSocketPair()
      let view = AndroidView(channel: s, options: ["side": 1280, "uiWidth": uw, "uiHeight": uh, "uiRotation": uiRot], port: server.port, discoveryPath: disc)
      let done = DispatchSemaphore(value: 0)
      Thread.detachNewThread { view.run(); done.signal() }

      let openMsg = try #require(c.message())
      #expect(openMsg.0 == 1)
      let openJSON = parseJSON(openMsg.1)
      #expect((openJSON["width"] as? Int) == uw)
      #expect((openJSON["height"] as? Int) == uh)
      c.send(1, Data())
      var avcC: Data?
      var sample: Data?
      while avcC == nil || sample == nil, let (k, p) = c.message() {
        if k == 2 { avcC = p.subdata(in: 8..<p.count) }
        if k == 3 { sample = p.subdata(in: 9..<p.count) }
      }
      let avcCData = try #require(avcC)
      let sampleData = try #require(sample)
      let decoded = try #require(decodeH264Frame(avcC: avcCData, sample: sampleData))
      for (qx, qy, exp) in expected {
        #expect(matchesRGB(quadrantRGB(decoded, qx: qx, qy: qy), exp), "emuRot=\(emuRot) uiRot=\(uiRot) q=(\(qx),\(qy)) got=\(quadrantRGB(decoded, qx: qx, qy: qy))")
      }

      // Static screen op 10 rotation update: change uiRot -> (uiRot + 1) & 3 with NO new gRPC frame!
      if emuRot == 0 && uiRot == 0 {
        c.send(1, Data()) // request next frame
        c.sendJSON(10, ["rotation": 1, "width": 160, "height": 96])
        var newAvcC = avcC
        var newSample: Data?
        while newSample == nil, let (k, p) = c.message() {
          if k == 2 { newAvcC = p.subdata(in: 8..<p.count) }
          if k == 3 { newSample = p.subdata(in: 9..<p.count) }
        }
        let newAvcCData = try #require(newAvcC)
        let newSampleData = try #require(newSample)
        let rotBuf = try #require(decodeH264Frame(avcC: newAvcCData, sample: newSampleData))
        // Original buffer (upright at uiRot=0) rotated by (0 - 1) & 3 = 3 (CCW90):
        // TL=Green, TR=White, BL=Red, BR=Blue.
        #expect(CVPixelBufferGetWidth(rotBuf) == 160 && CVPixelBufferGetHeight(rotBuf) == 96)
        #expect(matchesRGB(quadrantRGB(rotBuf, qx: 0, qy: 0), (0, 255, 0)))
        #expect(matchesRGB(quadrantRGB(rotBuf, qx: 1, qy: 0), (255, 255, 255)))
        #expect(matchesRGB(quadrantRGB(rotBuf, qx: 0, qy: 1), (255, 0, 0)))
        #expect(matchesRGB(quadrantRGB(rotBuf, qx: 1, qy: 1), (0, 0, 255)))
      }

      _ = Darwin.close(c.fd)
      _ = done.wait(timeout: .now() + 5)
      _ = Darwin.close(s.fd)
    }
  }
}

// MARK: - 5. Dual-panel Pixel Fold vs single-panel 7.6in Foldable

@Test(.timeLimit(.minutes(1)))
func androidViewFoldedDualVsSinglePanel() throws {
  let token = "tok-fold"

  // 5a. Pixel Fold dual-panel (portrait and rotated landscape) keeps streaming.
  let foldPixels = [UInt8](repeating: 0x40, count: 96 * 184 * 3)
  let dualFrame = FakeH2CEmulatorServer.grpcFrame(
    encodeTestImage(width: 96, height: 184, folded: (1080, 2092, 0, 0), pixels: foldPixels)
  )
  let dualSrv = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: dualFrame)
    while FakeH2CEmulatorServer.readFrame(fd) != nil {}
  }
  defer { dualSrv.stop() }
  let dualDisc = try writeTempDiscovery(contents: "grpc.port=\(dualSrv.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: dualDisc) }
  let (s1, c1) = try makeSocketPair()
  let v1 = AndroidView(channel: s1, options: ["side": 1920, "uiWidth": 1080, "uiHeight": 2092, "uiRotation": 0], port: dualSrv.port, discoveryPath: dualDisc, foldedGrace: 0)
  let d1 = DispatchSemaphore(value: 0)
  Thread.detachNewThread { v1.run(); d1.signal() }
  let m1 = try #require(c1.message())
  #expect(m1.0 == 1 && parseJSON(m1.1)["error"] == nil)
  // Consume the initial portrait frame before sending op 10 (B6).
  c1.send(1, Data())
  var sawInitialFrame = false
  while let (k, p) = c1.message() {
    if k == 4 && parseJSON(p)["stopped"] != nil { Issue.record("unexpected stopped event before rotation") }
    if k == 3 { sawInitialFrame = true; break }
  }
  #expect(sawInitialFrame)
  // Rotate UI to landscape with swapped dims (2092, 1080): still matches folded (1080, 2092, 0, 0).
  c1.send(1, Data())
  c1.sendJSON(10, ["rotation": 1, "width": 2092, "height": 1080])
  var sawLandscapeConfig = false
  var sawRotatedFrame = false
  while !(sawLandscapeConfig && sawRotatedFrame), let (k, p) = c1.message() {
    if k == 4 && parseJSON(p)["stopped"] != nil { Issue.record("unexpected stopped event for Pixel Fold") }
    if k == 2 && p.count >= 8 {
      let cw = Int(UInt32(p[0]) << 24 | UInt32(p[1]) << 16 | UInt32(p[2]) << 8 | UInt32(p[3]))
      let ch = Int(UInt32(p[4]) << 24 | UInt32(p[5]) << 16 | UInt32(p[6]) << 8 | UInt32(p[7]))
      if cw > ch { sawLandscapeConfig = true }
    }
    if k == 3 && sawLandscapeConfig { sawRotatedFrame = true }
  }
  #expect(sawLandscapeConfig && sawRotatedFrame)
  _ = Darwin.close(c1.fd)
  _ = d1.wait(timeout: .now() + 5)
  _ = Darwin.close(s1.fd)

  // 5b. Single-panel 7.6in Foldable mismatch -> android_folded (before open AND non-zero offset).
  for fdSpec in [(884, 2208, 0, 0), (1768, 2208, 10, 0)] {
    let singleFrame = FakeH2CEmulatorServer.grpcFrame(
      encodeTestImage(width: 100, height: 120, folded: fdSpec, pixels: [UInt8](repeating: 0, count: 100 * 120 * 3))
    )
    let singleSrv = try FakeH2CEmulatorServer { fd, sid, _ in
      FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: singleFrame)
      while FakeH2CEmulatorServer.readFrame(fd) != nil {}
    }
    defer { singleSrv.stop() }
    let singleDisc = try writeTempDiscovery(contents: "grpc.port=\(singleSrv.port)\ngrpc.token=\(token)\n", mode: 0o600)
    defer { try? FileManager.default.removeItem(atPath: singleDisc) }
    let (s2, c2) = try makeSocketPair()
    let v2 = AndroidView(channel: s2, options: ["side": 1920, "uiWidth": 1768, "uiHeight": 2208, "uiRotation": 0], port: singleSrv.port, discoveryPath: singleDisc, foldedGrace: 0)
    let d2 = DispatchSemaphore(value: 0)
    Thread.detachNewThread { v2.run(); d2.signal() }
    let m2 = try #require(c2.message())
    #expect(m2.0 == 1)
    try #require((parseJSON(m2.1)["code"] as? String) == "android_folded")
    _ = Darwin.close(c2.fd)
    _ = d2.wait(timeout: .now() + 5)
    _ = Darwin.close(s2.fd)
  }

  // 5c. Mid-stream mismatch after open with foldedGrace=0 emits stopped event (kind 4, code android_folded).
  let f1 = FakeH2CEmulatorServer.grpcFrame(encodeTestImage(width: 96, height: 120, pixels: [UInt8](repeating: 0x20, count: 96 * 120 * 3), seq: 1))
  let f2 = FakeH2CEmulatorServer.grpcFrame(encodeTestImage(width: 96, height: 120, folded: (884, 2208, 0, 0), pixels: [UInt8](repeating: 0x20, count: 96 * 120 * 3), seq: 2))
  let didOpenSem = DispatchSemaphore(value: 0)
  let midSrv = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: f1)
    _ = didOpenSem.wait(timeout: .now() + 5)
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: f2)
    while FakeH2CEmulatorServer.readFrame(fd) != nil {}
  }
  defer { midSrv.stop() }
  let midDisc = try writeTempDiscovery(contents: "grpc.port=\(midSrv.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: midDisc) }
  let (s3, c3) = try makeSocketPair()
  let v3 = AndroidView(channel: s3, options: ["side": 1920, "uiWidth": 1768, "uiHeight": 2208, "uiRotation": 0], port: midSrv.port, discoveryPath: midDisc, foldedGrace: 0)
  let d3 = DispatchSemaphore(value: 0)
  Thread.detachNewThread { v3.run(); d3.signal() }
  let m3Open = try #require(c3.message())
  #expect(m3Open.0 == 1 && parseJSON(m3Open.1)["error"] == nil)
  didOpenSem.signal()
  var sawFoldedStop = false
  while let (k, p) = c3.message() {
    if k == 4 && (parseJSON(p)["code"] as? String) == "android_folded" {
      sawFoldedStop = true
      break
    }
  }
  #expect(sawFoldedStop)
  _ = Darwin.close(c3.fd)
  _ = d3.wait(timeout: .now() + 5)
  _ = Darwin.close(s3.fd)
}

// MARK: - 6. R2 regressions: A6 stop() with peer stopped reading, A7 android_frame conversion failure

@Test(.timeLimit(.minutes(1)))
func androidViewStopReturnsWhenPeerStopsReading() throws {
  let token = "tok-a6"
  let releaseSrv = DispatchSemaphore(value: 0)
  let filledWrite = DispatchSemaphore(value: 0)
  let hitWriteTimeout = LockedFlag()
  let bytesWritten = LockedInt()
  let srv = try FakeH2CEmulatorServer { fd, _, _ in
    // Causal proof that the client's reader thread is blocked inside write() sending PING ACKs:
    // the server stops reading immediately after handshake and floods valid 8-byte PING frames.
    // The client answers PINGs inline on its reader thread; once its send buffer fills, the reader
    // thread blocks in write() and stops draining incoming PINGs, filling the client's recv buffer
    // and then the server's send buffer until Darwin.write fails with EAGAIN/EWOULDBLOCK.
    var tv = timeval(tv_sec: 0, tv_usec: 100_000)
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    var pingFrame = [UInt8](repeating: 0, count: 17)
    pingFrame[2] = 8
    pingFrame[3] = 0x06
    for i in 9..<17 { pingFrame[i] = 0x42 }
    var burst = [UInt8]()
    burst.reserveCapacity(17 * 512)
    for _ in 0..<512 { burst.append(contentsOf: pingFrame) }
    var wrote = 0
    let maxBytes = 64 * 1024 * 1024
    burst.withUnsafeBytes { raw in
      while wrote < maxBytes {
        var off = 0
        var timedOut = false
        while off < raw.count {
          let n = Darwin.write(fd, raw.baseAddress! + off, raw.count - off)
          if n < 0 && errno == EINTR { continue }
          if n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
            timedOut = true
            break
          }
          if n <= 0 { return }
          off += n
          wrote += n
        }
        if timedOut {
          bytesWritten.set(wrote)
          hitWriteTimeout.set()
          filledWrite.signal()
          break
        }
      }
    }
    _ = releaseSrv.wait(timeout: .now() + 10)
  }
  defer { releaseSrv.signal(); srv.stop() }
  let disc = try writeTempDiscovery(contents: "grpc.port=\(srv.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: disc) }
  let (s, c) = try makeSocketPair()
  let v = AndroidView(channel: s, options: ["side": 1280, "uiWidth": 1080, "uiHeight": 2400, "uiRotation": 0], port: srv.port, discoveryPath: disc)
  let done = DispatchSemaphore(value: 0)
  Thread.detachNewThread { v.run(); done.signal() }
  #expect(filledWrite.wait(timeout: .now() + 10) == .success)
  #expect(hitWriteTimeout.value)
  #expect(bytesWritten.value >= 1_000_000)
  let t0 = DispatchTime.now().uptimeNanoseconds
  v.stop()
  let elapsedSec = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e9
  #expect(elapsedSec < 3.0)
  releaseSrv.signal()
  _ = Darwin.close(c.fd)
  #expect(done.wait(timeout: .now() + 5) == .success)
  _ = Darwin.close(s.fd)
}

private final class LockedFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var flag = false
  func set() { lock.lock(); flag = true; lock.unlock() }
  var value: Bool { lock.lock(); defer { lock.unlock() }; return flag }
}

private final class LockedInt: @unchecked Sendable {
  private let lock = NSLock()
  private var v = 0
  func set(_ next: Int) { lock.lock(); v = next; lock.unlock() }
  var value: Int { lock.lock(); defer { lock.unlock() }; return v }
}

@Test(.timeLimit(.minutes(1)))
func androidViewConvertFailureReportsAndroidFrame() throws {
  let token = "tok-a7"
  let hugePixels = [UInt8](repeating: 0x33, count: 200_000 * 1 * 3)
  let hugeFrame = FakeH2CEmulatorServer.grpcFrame(
    encodeTestImage(width: 200_000, height: 1, pixels: hugePixels)
  )

  // Before open: returns error message (kind 1) with code "android_frame".
  let srvBefore = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: hugeFrame)
    while FakeH2CEmulatorServer.readFrame(fd) != nil {}
  }
  defer { srvBefore.stop() }
  let discBefore = try writeTempDiscovery(contents: "grpc.port=\(srvBefore.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: discBefore) }
  let (s1, c1) = try makeSocketPair()
  var rcvTv1 = timeval(tv_sec: 5, tv_usec: 0)
  _ = setsockopt(c1.fd, SOL_SOCKET, SO_RCVTIMEO, &rcvTv1, socklen_t(MemoryLayout<timeval>.size))
  let v1 = AndroidView(channel: s1, options: ["side": 1280, "uiWidth": 1080, "uiHeight": 2400, "uiRotation": 0], port: srvBefore.port, discoveryPath: discBefore, firstFrameTimeout: 2.0)
  let d1 = DispatchSemaphore(value: 0)
  Thread.detachNewThread { v1.run(); d1.signal() }
  let m1 = try #require(c1.message())
  #expect(m1.0 == 1)
  let j1 = parseJSON(m1.1)
  #expect(j1["error"] != nil)
  #expect((j1["code"] as? String) == "android_frame")
  _ = Darwin.close(c1.fd)
  _ = d1.wait(timeout: .now() + 5)
  _ = Darwin.close(s1.fd)

  // After open: emits stopped event (kind 4) with code "android_frame".
  let okFrame = FakeH2CEmulatorServer.grpcFrame(
    encodeTestImage(width: 96, height: 120, pixels: [UInt8](repeating: 0x20, count: 96 * 120 * 3), seq: 1)
  )
  let openedSem = DispatchSemaphore(value: 0)
  let srvAfter = try FakeH2CEmulatorServer { fd, sid, _ in
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: okFrame)
    _ = openedSem.wait(timeout: .now() + 5)
    FakeH2CEmulatorServer.sendFrame(fd, type: 0x00, flags: 0, stream: sid, payload: hugeFrame)
    while FakeH2CEmulatorServer.readFrame(fd) != nil {}
  }
  defer { srvAfter.stop() }
  let discAfter = try writeTempDiscovery(contents: "grpc.port=\(srvAfter.port)\ngrpc.token=\(token)\n", mode: 0o600)
  defer { try? FileManager.default.removeItem(atPath: discAfter) }
  let (s2, c2) = try makeSocketPair()
  var rcvTv2 = timeval(tv_sec: 5, tv_usec: 0)
  _ = setsockopt(c2.fd, SOL_SOCKET, SO_RCVTIMEO, &rcvTv2, socklen_t(MemoryLayout<timeval>.size))
  let v2 = AndroidView(channel: s2, options: ["side": 1280, "uiWidth": 1080, "uiHeight": 2400, "uiRotation": 0], port: srvAfter.port, discoveryPath: discAfter, firstFrameTimeout: 2.0)
  let d2 = DispatchSemaphore(value: 0)
  Thread.detachNewThread { v2.run(); d2.signal() }
  let m2Open = try #require(c2.message())
  #expect(m2Open.0 == 1 && parseJSON(m2Open.1)["error"] == nil)
  openedSem.signal()
  var sawFrameStop = false
  while let (k, p) = c2.message() {
    if k == 4 {
      let j = parseJSON(p)
      if j["stopped"] != nil && (j["code"] as? String) == "android_frame" {
        sawFrameStop = true
        break
      }
    }
  }
  #expect(sawFrameStop)
  _ = Darwin.close(c2.fd)
  _ = d2.wait(timeout: .now() + 5)
  _ = Darwin.close(s2.fd)
}
