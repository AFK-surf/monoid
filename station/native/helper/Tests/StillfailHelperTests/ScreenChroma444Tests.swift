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

private final class ConfigRecorder: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [Data] = []

  func append(_ hvcc: Data) {
    lock.lock()
    items.append(hvcc)
    lock.unlock()
  }

  var all: [Data] {
    lock.lock()
    defer { lock.unlock() }
    return items
  }
}

private func runAndCollectConfigs(
  options: [String: Any],
  body: (ScreenView) throws -> Void
) throws -> (full: Bool, codec: String, configs: [Data]) {
  let pipe = Pipe()
  let reader = Channel(fd: pipe.fileHandleForReading.fileDescriptor)
  let recorder = ConfigRecorder()
  let group = DispatchGroup()
  group.enter()
  DispatchQueue.global().async {
    defer { group.leave() }
    while let (kind, payload) = reader.message(limit: 16 << 20) {
      if kind == 2, payload.count > 8 {
        recorder.append(Data(payload.dropFirst(8)))
      }
    }
    // Drain any remaining bytes to EOF so the writer never blocks even after an oversized message.
    while reader.read(upTo: 65536) != nil {}
  }
  let view = ScreenView(channel: Channel(fd: pipe.fileHandleForWriting.fileDescriptor), options: options)
  let snapshot: (Bool, String)
  do {
    try body(view)
    snapshot = view.queue.sync {
      let s = (view.full, view.codec)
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
  return (snapshot.0, snapshot.1, recorder.all)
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
