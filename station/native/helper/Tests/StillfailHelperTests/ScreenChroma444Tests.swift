import CoreVideo
import Foundation
import Testing
import VideoToolbox
@testable import StillfailHelper

private let hasHardwareHEVC: Bool = {
  var session: VTCompressionSession?
  let spec: [CFString: Any] = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true]
  let status = VTCompressionSessionCreate(
    allocator: nil, width: 1280, height: 720, codecType: kCMVideoCodecType_HEVC,
    encoderSpecification: spec as CFDictionary, imageBufferAttributes: nil, compressedDataAllocator: nil,
    outputCallback: nil, refcon: nil, compressionSessionOut: &session)
  guard status == noErr, let session else { return false }
  defer { VTCompressionSessionInvalidate(session) }
  return VTCompressionSessionPrepareToEncodeFrames(session) == noErr
}()

private let hasHardwareHEVC444: Bool = {
  // Omit EnableLowLatencyRateControl: hevc.rtvc returns noErr even for unsupported profiles, while ave.hevc validates them.
  var session: VTCompressionSession?
  let spec: [CFString: Any] = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true]
  let attrs: [CFString: Any] = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange]
  let status = VTCompressionSessionCreate(
    allocator: nil, width: 1280, height: 720, codecType: kCMVideoCodecType_HEVC,
    encoderSpecification: spec as CFDictionary, imageBufferAttributes: attrs as CFDictionary, compressedDataAllocator: nil,
    outputCallback: nil, refcon: nil, compressionSessionOut: &session)
  guard status == noErr, let session else { return false }
  defer { VTCompressionSessionInvalidate(session) }
  guard VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: ScreenView.hevcMain444) == noErr else {
    return false
  }
  return VTCompressionSessionPrepareToEncodeFrames(session) == noErr
}()

private func runAndCollectConfigs(
  options: [String: Any],
  body: (ScreenView) throws -> Void
) throws -> (full: Bool, codec: String, configs: [Data]) {
  let result = try runAndCollectMessages(options: options, body: body)
  let configs = result.messages.compactMap { kind, payload in
    kind == 2 && payload.count > 8 ? Data(payload.dropFirst(8)) : nil
  }
  return (result.full, result.codec, configs)
}

@Test(.enabled(if: hasHardwareHEVC444))
func hevc444EmitsRangeExtensions444Config() throws {
  let result = try runAndCollectConfigs(
    options: ["codec": "h265", "chroma": "444", "synthetic": "still", "maxWidth": 1280, "maxHeight": 720]
  ) { view in
    try view.queue.sync {
      try #require(view.makeSession(1280, 720))
      let session = try #require(view.session)
      view.wanted = 1
      view.took(view.picture(1280, 720), 1)
      try #require(VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid) == noErr)
    }
    view.queue.sync {
      #expect(view.inFlight == 0)
    }
  }
  #expect(result.codec == "h265")
  try #require(result.full)
  let hvcc = try #require(result.configs.last)
  try #require(hvcc.count > 16)
  #expect((hvcc[1] & 0x1f) == 4)
  #expect((hvcc[16] & 0x03) == 3)
}

@Test(.enabled(if: hasHardwareHEVC))
func hevcWithout444Emits420Config() throws {
  let result = try runAndCollectConfigs(
    options: ["codec": "h265", "synthetic": "still", "maxWidth": 1280, "maxHeight": 720]
  ) { view in
    try view.queue.sync {
      try #require(view.makeSession(1280, 720))
      let session = try #require(view.session)
      view.wanted = 1
      view.took(view.picture(1280, 720), 1)
      try #require(VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid) == noErr)
    }
    view.queue.sync {
      #expect(view.inFlight == 0)
    }
  }
  try #require(result.codec == "h265")
  #expect(!result.full)
  let hvcc = try #require(result.configs.last)
  try #require(hvcc.count > 16)
  #expect((hvcc[16] & 0x03) == 1)
}

@Test(.enabled(if: hasHardwareHEVC444))
func hevc444KeepsRangeExtensions444AfterRegionResize() throws {
  let region = [0.1, 0.1, 0.7, 0.7]
  let result = try runAndCollectConfigs(
    options: ["codec": "h265", "chroma": "444", "synthetic": "still", "maxWidth": 1280, "maxHeight": 720]
  ) { view in
    view.moved(CGRect(x: 0, y: 0, width: 1920, height: 1080))
    try view.queue.sync {
      try #require(view.makeSession(1920, 1080))
      let first = try #require(view.session)
      view.wanted = 1
      view.took(view.picture(1920, 1080), 1)
      try #require(VTCompressionSessionCompleteFrames(first, untilPresentationTimeStamp: .invalid) == noErr)
    }
    try view.queue.sync {
      #expect(view.inFlight == 0)
      #expect(view.full)
      view.region = region
      view.wanted = 1
      view.took(view.picture(1920, 1080), 2)
      let resized = try #require(view.session)
      #expect(view.size.0 == 1280 && view.size.1 == 720)
      try #require(VTCompressionSessionCompleteFrames(resized, untilPresentationTimeStamp: .invalid) == noErr)
    }
    view.queue.sync {
      #expect(view.inFlight == 0)
      #expect(view.toldRegion == region)
    }
  }
  #expect(result.codec == "h265")
  try #require(result.full)
  try #require(result.configs.count >= 2)
  let hvcc = try #require(result.configs.last)
  try #require(hvcc.count > 16)
  #expect((hvcc[1] & 0x1f) == 4)
  #expect((hvcc[16] & 0x03) == 3)
}

private final class MessageRecorder: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [(UInt8, Data)] = []

  func append(_ kind: UInt8, _ payload: Data) {
    lock.lock()
    items.append((kind, payload))
    lock.unlock()
  }

  var all: [(UInt8, Data)] {
    lock.lock()
    defer { lock.unlock() }
    return items
  }
}

private func runAndCollectMessages(
  options: [String: Any],
  body: (ScreenView) throws -> Void
) throws -> (full: Bool, codec: String, encoder: String, messages: [(UInt8, Data)]) {
  let pipe = Pipe()
  let reader = Channel(fd: pipe.fileHandleForReading.fileDescriptor)
  let recorder = MessageRecorder()
  let group = DispatchGroup()
  group.enter()
  DispatchQueue.global().async {
    defer { group.leave() }
    while let (kind, payload) = reader.message(limit: 16 << 20) {
      recorder.append(kind, payload)
    }
    // Drain any remaining bytes to EOF so the writer never blocks even after an oversized message.
    while reader.read(upTo: 65536) != nil {}
  }
  let view = ScreenView(channel: Channel(fd: pipe.fileHandleForWriting.fileDescriptor), options: options)
  let snapshot: (Bool, String, String)
  do {
    try body(view)
    snapshot = view.queue.sync {
      let s = (view.full, view.codec, view.encoder)
      view.ended = true
      if let session = view.session {
        VTCompressionSessionInvalidate(session)
        view.session = nil
      }
      return s
    }
  } catch {
    view.queue.sync {
      view.ended = true
      if let session = view.session {
        VTCompressionSessionInvalidate(session)
        view.session = nil
      }
    }
    try? pipe.fileHandleForWriting.close()
    group.wait()
    try? pipe.fileHandleForReading.close()
    throw error
  }
  try? pipe.fileHandleForWriting.close()
  group.wait()
  try? pipe.fileHandleForReading.close()
  return (snapshot.0, snapshot.1, snapshot.2, recorder.all)
}

private func makeSyntheticHVCC(chromaFormatIDC: UInt8) -> Data {
  let profileIDC: UInt8 = chromaFormatIDC == 3 ? 4 : 1
  return Data([
    1,
    profileIDC,
    0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
    120,
    0xF0, 0x00,
    0xFC,
    0xFC | (chromaFormatIDC & 0x03),
    0xF8, 0xF8,
    0x00, 0x00,
    0x0F,
    0x00,
  ])
}

private func makeSyntheticHEVCSample(hvcc: Data, width: Int32 = 1280, height: Int32 = 720) throws -> CMSampleBuffer {
  let extensions: [CFString: Any] = [
    kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms: ["hvcC": hvcc]
  ]
  var format: CMVideoFormatDescription?
  try #require(
    CMVideoFormatDescriptionCreate(
      allocator: nil,
      codecType: kCMVideoCodecType_HEVC,
      width: width,
      height: height,
      extensions: extensions as CFDictionary,
      formatDescriptionOut: &format
    ) == noErr
  )
  let formatDescription = try #require(format)

  let bytes: [UInt8] = [0, 0, 0, 1, 0x26, 0x01, 0x00, 0x00]
  var block: CMBlockBuffer?
  try #require(
    CMBlockBufferCreateWithMemoryBlock(
      allocator: nil,
      memoryBlock: nil,
      blockLength: bytes.count,
      blockAllocator: nil,
      customBlockSource: nil,
      offsetToData: 0,
      dataLength: bytes.count,
      flags: 0,
      blockBufferOut: &block
    ) == noErr
  )
  let blockBuffer = try #require(block)
  try #require(CMBlockBufferAssureBlockMemory(blockBuffer) == noErr)
  try #require(
    bytes.withUnsafeBytes { raw in
      CMBlockBufferReplaceDataBytes(
        with: raw.baseAddress!,
        blockBuffer: blockBuffer,
        offsetIntoDestination: 0,
        dataLength: raw.count
      )
    } == noErr
  )

  var timing = CMSampleTimingInfo(
    duration: CMTime(value: 1, timescale: 60),
    presentationTimeStamp: CMTime(value: 1, timescale: 1_000_000),
    decodeTimeStamp: .invalid
  )
  var sampleSize = bytes.count
  var sample: CMSampleBuffer?
  try #require(
    CMSampleBufferCreateReady(
      allocator: nil,
      dataBuffer: blockBuffer,
      formatDescription: formatDescription,
      sampleCount: 1,
      sampleTimingEntryCount: 1,
      sampleTimingArray: &timing,
      sampleSizeEntryCount: 1,
      sampleSizeArray: &sampleSize,
      sampleBufferOut: &sample
    ) == noErr
  )
  return try #require(sample)
}

@Test
func isHevc444ConfigChecksChromaFormatIDCAndSliceBounds() {
  let hvcc444 = makeSyntheticHVCC(chromaFormatIDC: 3)
  let hvcc422 = makeSyntheticHVCC(chromaFormatIDC: 2)
  let hvcc420 = makeSyntheticHVCC(chromaFormatIDC: 1)
  let hvcc400 = makeSyntheticHVCC(chromaFormatIDC: 0)

  #expect(ScreenView.isHevc444Config(hvcc444))
  let prefixed = Data([0, 0, 0, 0, 0, 0, 0, 0]) + hvcc444
  let sliced = prefixed[8...]
  #expect(sliced.startIndex == 8)
  #expect(ScreenView.isHevc444Config(sliced))

  #expect(!ScreenView.isHevc444Config(hvcc422))
  #expect(!ScreenView.isHevc444Config(hvcc420))
  #expect(!ScreenView.isHevc444Config(hvcc400))
  #expect(!ScreenView.isHevc444Config(Data()))
  #expect(!ScreenView.isHevc444Config(Data(repeating: 0xFF, count: 16)))
}

@Test
func encodedClears444WhenSameOrNew420ConfigArrives() throws {
  let hvcc420 = makeSyntheticHVCC(chromaFormatIDC: 1)
  let sample420 = try makeSyntheticHEVCSample(hvcc: hvcc420)
  let resultSame420 = try runAndCollectMessages(
    options: ["codec": "h265", "chroma": "444", "synthetic": "still", "maxWidth": 1280, "maxHeight": 720]
  ) { view in
    view.queue.sync {
      view.codec = "h265"
      view.full = true
      view.encoder = "hardware, low latency, HEVC_Main444_AutoLevel, 4:4:4, 3000000 bps"
      view.lastConfig = hvcc420
      view.inFlight = 1
      view.encoded(noErr, sample420, 1, true, nil)
      #expect(view.inFlight == 0)
    }
  }
  #expect(!resultSame420.full)
  #expect(resultSame420.messages.filter { $0.0 == 2 }.isEmpty)
  #expect(resultSame420.messages.filter { $0.0 == 3 }.count == 1)

  let resultNew420 = try runAndCollectMessages(
    options: ["codec": "h265", "chroma": "444", "synthetic": "still", "maxWidth": 1280, "maxHeight": 720]
  ) { view in
    view.queue.sync {
      view.codec = "h265"
      view.full = true
      view.encoder = "hardware, low latency, HEVC_Main444_AutoLevel, 4:4:4, 3000000 bps"
      view.inFlight = 1
      view.encoded(noErr, sample420, 1, true, nil)
      #expect(view.inFlight == 0)
    }
  }
  #expect(!resultNew420.full)
  #expect(resultNew420.messages.filter { $0.0 == 2 }.count == 1)
  #expect(resultNew420.messages.filter { $0.0 == 3 }.count == 1)

  let hvcc444 = makeSyntheticHVCC(chromaFormatIDC: 3)
  let sample444 = try makeSyntheticHEVCSample(hvcc: hvcc444)
  let result444 = try runAndCollectMessages(
    options: ["codec": "h265", "chroma": "444", "synthetic": "still", "maxWidth": 1280, "maxHeight": 720]
  ) { view in
    view.queue.sync {
      view.codec = "h265"
      view.full = true
      view.encoder = "hardware, low latency, HEVC_Main444_AutoLevel, 4:4:4, 3000000 bps"
      view.lastConfig = hvcc444
      view.inFlight = 1
      view.encoded(noErr, sample444, 1, true, nil)
      #expect(view.inFlight == 0)
    }
  }
  #expect(result444.full)
  #expect(result444.messages.filter { $0.0 == 2 }.isEmpty)
  #expect(result444.messages.filter { $0.0 == 3 }.count == 1)
}

@Test(.enabled(if: hasHardwareHEVC))
func hevc444FallbackLatchesAcrossMakeSession() throws {
  let hvcc420 = makeSyntheticHVCC(chromaFormatIDC: 1)
  let sample420 = try makeSyntheticHEVCSample(hvcc: hvcc420)
  let result = try runAndCollectMessages(
    options: ["codec": "h265", "chroma": "444", "synthetic": "still", "maxWidth": 1280, "maxHeight": 720]
  ) { view in
    try view.queue.sync {
      // Simulate an initial session that accepted Main444 then emitted 4:2:0, then rebuild for a resize.
      view.codec = "h265"
      view.full = true
      view.encoder = "hardware, low latency, HEVC_Main444_AutoLevel, 4:4:4, 3000000 bps"
      view.lastConfig = hvcc420
      view.inFlight = 1
      view.encoded(noErr, sample420, 1, true, nil)
      try #require(!view.full)
      try #require(view.makeSession(1280, 720))
      let session = try #require(view.session)
      view.wanted = 1
      view.took(view.picture(1280, 720), 2)
      try #require(VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid) == noErr)
    }
    view.queue.sync {
      #expect(view.inFlight == 0)
    }
  }
  #expect(result.codec == "h265")
  #expect(!result.full)
  #expect(!result.encoder.contains("4:4:4"))
  let configPayload = try #require(result.messages.last { $0.0 == 2 && $0.1.count > 8 }?.1)
  let hvcc = Data(configPayload.dropFirst(8))
  try #require(hvcc.count > 16)
  #expect((hvcc[16] & 0x03) == 1)
}

private func makeTestPixelBuffer(width: Int, height: Int, format: OSType) throws -> CVPixelBuffer {
  let attrs: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any]]
  var made: CVPixelBuffer?
  let status = CVPixelBufferCreate(nil, width, height, format, attrs as CFDictionary, &made)
  try #require(status == kCVReturnSuccess)
  return try #require(made)
}

private func withSimulatorView(
  options: [String: Any],
  udid: String = "00000000-0000-0000-0000-000000000000",
  body: (SimulatorView) throws -> Void
) throws {
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer { try? sink.close() }
  let view = SimulatorView(
    channel: Channel(fd: sink.fileDescriptor),
    options: options,
    udid: udid
  )
  defer {
    view.queue.sync {
      view.ended = true
      if let session = view.session {
        VTCompressionSessionInvalidate(session)
        view.session = nil
      }
    }
    view.transferring.withLock {
      if let rotation = view.rotation {
        VTPixelRotationSessionInvalidate(rotation)
        view.rotation = nil
      }
      if let transfer = view.transfer {
        VTPixelTransferSessionInvalidate(transfer)
        view.transfer = nil
      }
    }
  }
  try body(view)
}

@Test
func simulatorScaledPreservesBGRAForChroma444BeforeMakeSessionAndFallsBackToNV12() throws {
  let bgra = try makeTestPixelBuffer(width: 160, height: 90, format: kCVPixelFormatType_32BGRA)
  try withSimulatorView(
    options: ["codec": "h265", "chroma": "444", "maxWidth": 160, "maxHeight": 90]
  ) { view in
    let initial = try #require(view.scaled(bgra))
    #expect(CVPixelBufferGetPixelFormatType(initial.0) == kCVPixelFormatType_32BGRA)

    // Simulate makeSession() falling back directly to 4:2:0 (full assigned false from false still fires didSet).
    view.queue.sync { view.full = false }
    let fallenBack = try #require(view.scaled(bgra))
    #expect(CVPixelBufferGetPixelFormatType(fallenBack.0) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)

    view.queue.sync { view.full = true }
    let enabled = try #require(view.scaled(bgra))
    #expect(CVPixelBufferGetPixelFormatType(enabled.0) == kCVPixelFormatType_32BGRA)

    view.queue.sync { view.full = false }
    let cleared = try #require(view.scaled(bgra))
    #expect(CVPixelBufferGetPixelFormatType(cleared.0) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
  }

  try withSimulatorView(
    options: ["codec": "h265", "maxWidth": 160, "maxHeight": 90]
  ) { view in
    let initial = try #require(view.scaled(bgra))
    #expect(CVPixelBufferGetPixelFormatType(initial.0) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
  }

  try withSimulatorView(
    options: ["codec": "h264", "chroma": "444", "maxWidth": 160, "maxHeight": 90]
  ) { view in
    let initial = try #require(view.scaled(bgra))
    #expect(CVPixelBufferGetPixelFormatType(initial.0) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
  }
}

@Test
func simulatorRotatedRebuildsPoolWhenPixelFormatChanges() throws {
  let bgra = try makeTestPixelBuffer(width: 160, height: 90, format: kCVPixelFormatType_32BGRA)
  let nv12 = try makeTestPixelBuffer(width: 160, height: 90, format: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)

  try withSimulatorView(
    options: ["codec": "h265", "chroma": "444", "maxWidth": 90, "maxHeight": 160]
  ) { view in
    let r1 = try #require(view.rotated(bgra, 1))
    #expect(CVPixelBufferGetWidth(r1) == 90 && CVPixelBufferGetHeight(r1) == 160)
    #expect(CVPixelBufferGetPixelFormatType(r1) == kCVPixelFormatType_32BGRA)

    let r2 = try #require(view.rotated(nv12, 1))
    #expect(CVPixelBufferGetWidth(r2) == 90 && CVPixelBufferGetHeight(r2) == 160)
    #expect(CVPixelBufferGetPixelFormatType(r2) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)

    let r3 = try #require(view.rotated(bgra, 1))
    #expect(CVPixelBufferGetWidth(r3) == 90 && CVPixelBufferGetHeight(r3) == 160)
    #expect(CVPixelBufferGetPixelFormatType(r3) == kCVPixelFormatType_32BGRA)

    view.scaling.withLock { view.turn = 1 }
    let s1 = try #require(view.scaled(bgra))
    #expect(CVPixelBufferGetWidth(s1.0) == 90 && CVPixelBufferGetHeight(s1.0) == 160)
    #expect(CVPixelBufferGetPixelFormatType(s1.0) == kCVPixelFormatType_32BGRA)

    view.queue.sync { view.full = false }
    let s2 = try #require(view.scaled(bgra))
    #expect(CVPixelBufferGetWidth(s2.0) == 90 && CVPixelBufferGetHeight(s2.0) == 160)
    #expect(CVPixelBufferGetPixelFormatType(s2.0) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
  }
}
