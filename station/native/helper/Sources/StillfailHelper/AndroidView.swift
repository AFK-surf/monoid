// A view of an Android Emulator's screen (`android.view`): reads inline RGB888 frames from the emulator's
// loopback gRPC `EmulatorController.streamScreenshot` (AndroidGrpcClient.swift), converts RGB888 -> BGRA
// via Accelerate, scales/converts to even-aligned NV12, rotates by `(emuRot - uiRot) & 3`, and encodes H.264
// with ScreenView's VideoToolbox pipeline. Input stays on scrcpy's control channel; Pion sends UI geometry
// updates as message 10 (`{rotation, width, height}`).
import Accelerate
import CoreVideo
import Darwin
import Foundation

struct AndroidViewFailure: Error, CustomStringConvertible {
  let code: String
  let description: String

  init(_ code: String, _ description: String) {
    self.code = code
    self.description = description
  }
}

struct AndroidUIState: Equatable {
  var width: Int
  var height: Int
  var rotation: Int
}

final class AndroidView: ScreenView {
  static let maxDiscoveryBytes = 64 * 1024
  static let defaultFoldedGrace: TimeInterval = 0.5
  static let defaultFirstFrameTimeout: TimeInterval = 5.0

  let port: UInt16
  let discoveryPath: String
  let side: Int
  let foldedGrace: TimeInterval
  let firstFrameTimeout: TimeInterval

  private var uiState: AndroidUIState
  private var bgraPool: CVPixelBufferPool?
  private var bgraSize = (0, 0)
  /// Last decoded upright-of-emulator BGRA frame, retained for instant static re-rotation on `op 10`.
  private var source: CVPixelBuffer?
  private var sourceRotation = 0
  private var sourceFolded: AndroidFoldedDisplay?
  private var foldedTimer: DispatchWorkItem?

  private let stateLock = NSLock()
  private var stopped = false
  private var didOpen = false
  private var didFail = false
  private var client: AndroidGrpcClient?
  private var activeStream: UInt32 = 0
  private var readerDone: DispatchSemaphore?
  private var pendingFrame: PendingFrame?
  private var drainScheduled = false
  private var startDone: DispatchSemaphore?
  private var firstTimer: DispatchWorkItem?

  private struct PendingFrame {
    let buffer: CVPixelBuffer
    let emuRotation: Int
    let folded: AndroidFoldedDisplay?
    let at: Int64
  }

  init(
    channel: Channel,
    options: [String: Any],
    port: UInt16,
    discoveryPath: String,
    foldedGrace: TimeInterval = AndroidView.defaultFoldedGrace,
    firstFrameTimeout: TimeInterval = AndroidView.defaultFirstFrameTimeout
  ) {
    self.port = port
    self.discoveryPath = discoveryPath
    let reqSide = max(16, (options["side"] as? NSNumber)?.intValue ?? max((options["maxWidth"] as? Int) ?? 1920, (options["maxHeight"] as? Int) ?? 1080))
    self.side = max(2, reqSide & ~1)
    self.foldedGrace = foldedGrace
    if let ms = (options["firstFrameTimeoutMs"] as? NSNumber)?.intValue {
      self.firstFrameTimeout = min(firstFrameTimeout, max(0.1, Double(ms) / 1000.0))
    } else {
      self.firstFrameTimeout = firstFrameTimeout
    }
    self.uiState = AndroidUIState(
      width: max(0, (options["uiWidth"] as? NSNumber)?.intValue ?? 0),
      height: max(0, (options["uiHeight"] as? NSNumber)?.intValue ?? 0),
      rotation: ((options["uiRotation"] as? NSNumber)?.intValue ?? 0) & 3
    )
    var h264Options = options
    h264Options["codec"] = "h264"
    h264Options.removeValue(forKey: "audio")
    h264Options.removeValue(forKey: "chroma")
    h264Options.removeValue(forKey: "gamut")
    super.init(channel: channel, options: h264Options)
  }

  /// Reads `grpc.token` and verifies `grpc.port` from an emulator discovery INI file after validating it is
  /// a private regular file owned by `expectedUID` (never a symlink) and does not configure TLS.
  /// Errors never include token or INI text.
  static func readDiscoveryToken(path: String, expectedPort: UInt16? = nil, expectedUID: uid_t = geteuid()) throws -> String {
    guard !path.isEmpty else { throw AndroidViewFailure("android_token", "missing discovery path") }
    let fd = Darwin.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    guard fd >= 0 else {
      if errno == ELOOP { throw AndroidViewFailure("android_token", "discovery file must not be a symlink") }
      throw AndroidViewFailure("android_token", "discovery file could not be opened")
    }
    defer { _ = Darwin.close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0 else { throw AndroidViewFailure("android_token", "discovery file could not be inspected") }
    guard (st.st_mode & S_IFMT) == S_IFREG else { throw AndroidViewFailure("android_token", "discovery file is not a regular file") }
    guard st.st_uid == expectedUID else { throw AndroidViewFailure("android_token", "discovery file owner mismatch") }
    guard (st.st_mode & 0o077) == 0 else { throw AndroidViewFailure("android_token", "discovery file permissions must be private") }
    guard st.st_size > 0 && st.st_size <= maxDiscoveryBytes else { throw AndroidViewFailure("android_token", "discovery file size is invalid") }
    var data = Data()
    var buf = [UInt8](repeating: 0, count: 4096)
    while true {
      let n = Darwin.read(fd, &buf, buf.count)
      if n < 0 {
        if errno == EINTR { continue }
        throw AndroidViewFailure("android_token", "discovery file could not be read")
      }
      if n == 0 { break }
      if data.count + n > maxDiscoveryBytes { throw AndroidViewFailure("android_token", "discovery file exceeded size limit") }
      data.append(contentsOf: buf[0..<n])
    }
    guard let text = String(data: data, encoding: .utf8) else {
      throw AndroidViewFailure("android_token", "discovery file is not valid UTF-8")
    }
    var token: String?
    var filePort: UInt16?
    for rawLine in text.split(whereSeparator: { $0.isNewline }) {
      guard let eq = rawLine.firstIndex(of: "=") else { continue }
      let key = rawLine[..<eq].trimmingCharacters(in: .whitespaces)
      let value = rawLine[rawLine.index(after: eq)...].trimmingCharacters(in: .whitespaces)
      if (key == "grpc.cer" || key == "grpc.ca") && !value.isEmpty {
        throw AndroidViewFailure("android_tls", "emulator gRPC TLS is not supported")
      } else if key == "grpc.token" && !value.isEmpty {
        token = value
      } else if key == "grpc.port" && !value.isEmpty {
        filePort = UInt16(value)
      }
    }
    if let expectedPort {
      guard let filePort, filePort == expectedPort else {
        throw AndroidViewFailure("android_token", "emulator gRPC port does not match discovery file")
      }
    }
    guard let token else { throw AndroidViewFailure("android_token", "emulator gRPC token is missing") }
    return token
  }

  static func foldedMatches(_ folded: AndroidFoldedDisplay, ui: AndroidUIState) -> Bool {
    guard folded.xOffset == 0 && folded.yOffset == 0 else { return false }
    guard ui.width > 0 && ui.height > 0 else { return false }
    let (ew, eh) = ui.rotation % 2 == 1 ? (ui.height, ui.width) : (ui.width, ui.height)
    return folded.width == ew && folded.height == eh
  }

  override func info(_ width: Int, _ height: Int) -> [String: Any] {
    ["width": width, "height": height, "encoder": encoder, "codec": codec]
  }

  override func post(_ op: [String: Any]) {}

  override func bounds(_ width: Int, _ height: Int, region: [Double]?) {}

  override func meta(_ info: [String: Any]) {
    guard let rotation = (info["rotation"] as? NSNumber)?.intValue,
      let width = (info["width"] as? NSNumber)?.intValue,
      let height = (info["height"] as? NSNumber)?.intValue
    else { return }
    let next = AndroidUIState(width: max(0, width), height: max(0, height), rotation: rotation & 3)
    queue.async {
      guard !self.ended else { return }
      self.uiState = next
      guard self.checkFolded(self.sourceFolded) else { return }
      if let source = self.source, self.isOpened(), !self.ended {
        self.present(source, emuRotation: self.sourceRotation, at: self.now())
      }
    }
  }

  override func start() {
    let token: String
    do {
      token = try Self.readDiscoveryToken(path: discoveryPath, expectedPort: port)
    } catch let err as AndroidViewFailure {
      fail(err.code, err.description)
      return
    } catch {
      fail("android_token", "discovery file could not be read")
      return
    }

    let grpc: AndroidGrpcClient
    let sid: UInt32
    do {
      grpc = try AndroidGrpcClient(port: port, token: token)
      sid = try grpc.startStreamScreenshot(side: side)
    } catch {
      fail("android_grpc", String(describing: error))
      return
    }

    let startSem = DispatchSemaphore(value: 0)
    let readerSem = DispatchSemaphore(value: 0)
    let timer = DispatchWorkItem { [weak self] in
      guard let self else { return }
      if !self.isOpened() && !self.isStopped() {
        self.fail("android_timeout", "emulator showed no picture in time")
      }
    }
    stateLock.lock()
    client = grpc
    activeStream = sid
    startDone = startSem
    readerDone = readerSem
    firstTimer = timer
    stateLock.unlock()

    queue.asyncAfter(deadline: .now() + firstFrameTimeout, execute: timer)

    Thread.detachNewThread { [weak self] in
      defer { readerSem.signal() }
      guard let self else {
        grpc.shutdown()
        grpc.close()
        return
      }
      var streamErr: Error?
      do {
        try grpc.streamMessages(stream: sid, stopCheck: { self.isStopped() }) { msg in
          try self.handleMessage(msg)
        }
      } catch {
        streamErr = error
      }
      if !self.isStopped() {
        if let f = streamErr as? AndroidViewFailure {
          self.fail(f.code, f.description)
        } else if let streamErr {
          self.fail("android_grpc", String(describing: streamErr))
        } else {
          self.fail("android_grpc", "emulator gRPC stream ended")
        }
      }
    }

    startSem.wait()
  }

  override func stop() {
    stateLock.lock()
    stopped = true
    let grpc = client
    let rDone = readerDone
    let sDone = startDone
    let fTimer = firstTimer
    startDone = nil
    firstTimer = nil
    stateLock.unlock()

    fTimer?.cancel()
    // Do not send RST_STREAM concurrently with the reader thread; shutdown unblocks read() safely.
    grpc?.shutdown()
    sDone?.signal()
    // Do not close the fd if the reader thread is still running; AndroidGrpcClient.deinit closes it once all references drop.
    if rDone?.wait(timeout: .now() + 2) == .success {
      grpc?.close()
    }

    queue.sync {
      self.foldedTimer?.cancel()
      self.foldedTimer = nil
      self.source = nil
    }
    super.stop()
  }

  private func isStopped() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return stopped || didFail
  }

  private func isOpened() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return didOpen
  }

  private func fail(_ code: String, _ message: String) {
    stateLock.lock()
    if didFail || stopped {
      stateLock.unlock()
      return
    }
    didFail = true
    let wasOpened = didOpen
    let grpc = client
    let sDone = startDone
    let fTimer = firstTimer
    startDone = nil
    firstTimer = nil
    stateLock.unlock()

    fTimer?.cancel()
    queue.async {
      self.ended = true
      self.foldedTimer?.cancel()
      self.foldedTimer = nil
    }
    grpc?.shutdown()
    if wasOpened {
      channel.sendJSON(4, ["stopped": message, "code": code])
    } else {
      channel.sendJSON(1, ["error": message, "code": code])
    }
    _ = Darwin.shutdown(channel.fd, SHUT_RDWR)
    sDone?.signal()
  }

  private func handleMessage(_ msg: UnsafeBufferPointer<UInt8>) throws {
    let im = AndroidGrpcProto.decodeImage(msg)
    guard !im.malformed else {
      throw AndroidViewFailure("android_frame", "emulator sent a malformed image message")
    }
    // Emulator sends width=0 / height=0 while display is inactive/off (emulator_controller.proto);
    // keep waiting before open (bounded by firstFrameTimeout), or keep the last frame once opened.
    if im.width == 0 || im.height == 0 { return }
    guard im.pixelFormat == 0 || im.pixelFormat == Int(AndroidGrpcProto.imageFormatRGB888) else {
      throw AndroidViewFailure("android_frame", "emulator sent an unexpected pixel format")
    }
    let (rowBytes, rowOverflow) = im.width.multipliedReportingOverflow(by: 3)
    guard !rowOverflow else { throw AndroidViewFailure("android_frame", "frame dimensions overflowed") }
    let (needBytes, sizeOverflow) = rowBytes.multipliedReportingOverflow(by: im.height)
    guard !sizeOverflow, im.pixelLen >= needBytes, let base = msg.baseAddress else {
      throw AndroidViewFailure("android_frame", "emulator sent a truncated RGB888 frame")
    }
    guard let bgra = convertRGB888ToBGRA(base: base + im.pixelOffset, width: im.width, height: im.height, rowBytes: rowBytes) else {
      throw AndroidViewFailure("android_frame", "failed to convert RGB888 frame")
    }
    let frame = PendingFrame(buffer: bgra, emuRotation: im.rotation & 3, folded: im.folded, at: now())

    stateLock.lock()
    pendingFrame = frame
    let shouldSchedule = !drainScheduled
    if shouldSchedule { drainScheduled = true }
    stateLock.unlock()
    if shouldSchedule {
      queue.async { self.drainPending() }
    }
  }

  private func drainPending() {
    stateLock.lock()
    let next = pendingFrame
    pendingFrame = nil
    if next == nil {
      drainScheduled = false
      stateLock.unlock()
      return
    }
    stateLock.unlock()
    if let frame = next, !ended, !isStopped() {
      source = frame.buffer
      sourceRotation = frame.emuRotation
      sourceFolded = frame.folded
      if !checkFolded(frame.folded) { return }
      present(frame.buffer, emuRotation: frame.emuRotation, at: frame.at)
    }
    // Yield the serial queue between frames so op 10, encoder callbacks, and fold timers are never starved.
    stateLock.lock()
    let more = pendingFrame != nil && !stopped && !didFail
    if !more { drainScheduled = false }
    stateLock.unlock()
    if more { queue.async { self.drainPending() } }
  }

  /// Returns false when the view failed immediately for a folded geometry mismatch.
  @discardableResult
  private func checkFolded(_ folded: AndroidFoldedDisplay?) -> Bool {
    guard let folded else {
      foldedTimer?.cancel()
      foldedTimer = nil
      return true
    }
    if Self.foldedMatches(folded, ui: uiState) {
      foldedTimer?.cancel()
      foldedTimer = nil
      return true
    }
    if folded.xOffset != 0 || folded.yOffset != 0 || !isOpened() || foldedGrace <= 0 {
      fail("android_folded", "folded display geometry does not match UI")
      return false
    }
    if foldedTimer == nil {
      let item = DispatchWorkItem { [weak self] in
        guard let self, !self.ended, !self.isStopped() else { return }
        self.foldedTimer = nil
        if let current = self.sourceFolded, !Self.foldedMatches(current, ui: self.uiState) {
          self.fail("android_folded", "folded display geometry does not match UI")
        }
      }
      foldedTimer = item
      queue.asyncAfter(deadline: .now() + foldedGrace, execute: item)
    }
    return true
  }

  private func convertRGB888ToBGRA(base: UnsafePointer<UInt8>, width: Int, height: Int, rowBytes: Int) -> CVPixelBuffer? {
    transferring.lock()
    defer { transferring.unlock() }
    if bgraPool == nil || bgraSize != (width, height) {
      let attrs: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey: width,
        kCVPixelBufferHeightKey: height,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any],
      ]
      bgraPool = nil
      CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &bgraPool)
      bgraSize = (width, height)
    }
    guard let pool = bgraPool else { return nil }
    var made: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &made) == kCVReturnSuccess, let dstBuf = made else { return nil }
    CVPixelBufferLockBaseAddress(dstBuf, [])
    defer { CVPixelBufferUnlockBaseAddress(dstBuf, []) }
    guard let dstPtr = CVPixelBufferGetBaseAddress(dstBuf) else { return nil }
    var src = vImage_Buffer(
      data: UnsafeMutableRawPointer(mutating: base),
      height: vImagePixelCount(height),
      width: vImagePixelCount(width),
      rowBytes: rowBytes
    )
    var dst = vImage_Buffer(
      data: dstPtr,
      height: vImagePixelCount(height),
      width: vImagePixelCount(width),
      rowBytes: CVPixelBufferGetBytesPerRow(dstBuf)
    )
    guard vImageConvert_RGB888toBGRA8888(&src, nil, 255, &dst, false, vImage_Flags(kvImageNoFlags)) == kvImageNoError else {
      return nil
    }
    return dstBuf
  }

  private func present(_ bgra: CVPixelBuffer, emuRotation: Int, at: Int64) {
    let w = CVPixelBufferGetWidth(bgra)
    let h = CVPixelBufferGetHeight(bgra)
    let evenW = max(2, w & ~1)
    let evenH = max(2, h & ~1)
    guard let nv12 = transferred(bgra, crop: nil, to: (evenW, evenH)) else {
      fail("android_frame", "failed to convert frame to NV12")
      return
    }
    let cwTurns = (emuRotation - uiState.rotation) & 3
    guard let out = cwTurns == 0 ? nv12 : rotated(nv12, cwTurns) else {
      fail("android_frame", "failed to rotate frame")
      return
    }

    stateLock.lock()
    if didFail || stopped {
      stateLock.unlock()
      return
    }
    let shouldOpen = !didOpen
    var fTimer: DispatchWorkItem?
    var sDone: DispatchSemaphore?
    if shouldOpen {
      didOpen = true
      fTimer = firstTimer
      firstTimer = nil
      sDone = startDone
      startDone = nil
    }
    stateLock.unlock()
    if shouldOpen {
      fTimer?.cancel()
      opened(CVPixelBufferGetWidth(out), CVPixelBufferGetHeight(out))
      sDone?.signal()
    }
    took(out, at)
  }
}
