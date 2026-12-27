import CoreVideo
import Foundation
import Testing
import VideoToolbox
@testable import StillfailHelper

@Test
func maxInFlightDefaultsToOneAndOnlyAllowsTwoOnHighResHighRefreshAve() {
  #expect(ScreenView.defaultMaxInFlight == 1)

  // <= 60 fps always stays at 1, even above 2560x1440 or on non-low-latency paths.
  #expect(ScreenView.effectiveMaxInFlight(width: 1920, height: 1080, fps: 60, lowLatency: true) == 1)
  #expect(ScreenView.effectiveMaxInFlight(width: 2560, height: 1440, fps: 60, lowLatency: true) == 1)
  #expect(ScreenView.effectiveMaxInFlight(width: 3522, height: 1980, fps: 60, lowLatency: false) == 1)
  #expect(ScreenView.effectiveMaxInFlight(width: 3840, height: 2160, fps: 60, lowLatency: false) == 1)

  // <= 2560x1440 at > 60 fps still uses rtvc with maxInFlight = 1.
  #expect(ScreenView.effectiveMaxInFlight(width: 1920, height: 1080, fps: 120, lowLatency: true) == 1)
  #expect(ScreenView.effectiveMaxInFlight(width: 2560, height: 1440, fps: 120, lowLatency: false) == 1)

  // > 2560x1440 at > 60 fps allows 2 only on the non-low-latency ave path.
  #expect(ScreenView.effectiveMaxInFlight(width: 3522, height: 1980, fps: 120, lowLatency: true) == 1)
  #expect(ScreenView.effectiveMaxInFlight(width: 3522, height: 1980, fps: 120, lowLatency: false) == 2)
  #expect(ScreenView.effectiveMaxInFlight(width: 3840, height: 2160, fps: 90, lowLatency: false) == 2)
}

@Test
func prefersAvePathAndEncoderAttemptsSkipLowLatencyAbove1440pAnd60Fps() {
  #expect(!ScreenView.prefersAvePath(width: 2560, height: 1440, fps: 120))
  #expect(!ScreenView.prefersAvePath(width: 3522, height: 1980, fps: 60))
  #expect(ScreenView.prefersAvePath(width: 2562, height: 1440, fps: 61))
  #expect(ScreenView.prefersAvePath(width: 3522, height: 1980, fps: 120))
  #expect(ScreenView.prefersAvePath(width: 3840, height: 2160, fps: 90))

  let rtvcAttempts = ScreenView.encoderAttempts(h265: true, try444: true, preferAve: false)
  #expect(rtvcAttempts.first?.lowLatency == true)
  #expect(rtvcAttempts.contains { $0.kind == "h265" && $0.lowLatency && $0.full444 })
  #expect(rtvcAttempts.contains { $0.kind == "h265" && $0.lowLatency && !$0.full444 })
  #expect(rtvcAttempts.contains { $0.kind == "h264" && $0.lowLatency })

  let aveAttempts = ScreenView.encoderAttempts(h265: true, try444: true, preferAve: true)
  #expect(!aveAttempts.contains { $0.lowLatency })
  #expect(aveAttempts.first == ScreenView.EncoderAttempt(kind: "h265", name: "hardware", lowLatency: false, hardware: true, full444: true))
  #expect(aveAttempts.contains(ScreenView.EncoderAttempt(kind: "h265", name: "hardware", lowLatency: false, hardware: true, full444: false)))
  #expect(aveAttempts.contains(ScreenView.EncoderAttempt(kind: "h264", name: "hardware", lowLatency: false, hardware: true, full444: false)))
  #expect(aveAttempts.last == ScreenView.EncoderAttempt(kind: "h264", name: "software", lowLatency: false, hardware: false, full444: false))
}

@Test
func dataRateLimitsRelaxVbvOnAvePath() {
  let tight = ScreenView.dataRateLimits(bits: 8_000_000, relaxedVBV: false)
  #expect(tight.window == 0.25)
  #expect(tight.bytes == 287_500.0)

  let tightFloor = ScreenView.dataRateLimits(bits: 1_000_000, relaxedVBV: false)
  #expect(tightFloor.window == 0.25)
  #expect(tightFloor.bytes == 64_000.0)

  let relaxed = ScreenView.dataRateLimits(bits: 8_000_000, relaxedVBV: true)
  #expect(relaxed.window == 1.0)
  #expect(relaxed.bytes == 1_500_000.0)

  let relaxedFloor = ScreenView.dataRateLimits(bits: 1_000_000, relaxedVBV: true)
  #expect(relaxedFloor.window == 1.0)
  #expect(relaxedFloor.bytes == 256_000.0)
}

@Test
func maxQPAdaptsByPixelDensityAcrossResolutionsAndBitrates() {
  // 1080p (1920x1080 = 2,073,600 px): preserves existing behavior at regular bitrates.
  #expect(ScreenView.maxQP(for: 1_500_000, width: 1920, height: 1080) == 42)
  #expect(ScreenView.maxQP(for: 2_000_000, width: 1920, height: 1080) == 42)
  #expect(ScreenView.maxQP(for: 4_000_000, width: 1920, height: 1080) == 38)
  #expect(ScreenView.maxQP(for: 8_000_000, width: 1920, height: 1080) == 38)
  #expect(ScreenView.maxQP(for: 800_000, width: 1920, height: 1080) == 51)

  // 1440p (2560x1440 = 3,686,400 px):
  #expect(ScreenView.maxQP(for: 1_500_000, width: 2560, height: 1440) == 51)
  #expect(ScreenView.maxQP(for: 2_000_000, width: 2560, height: 1440) == 48)
  #expect(ScreenView.maxQP(for: 4_000_000, width: 2560, height: 1440) == 42)
  #expect(ScreenView.maxQP(for: 8_000_000, width: 2560, height: 1440) == 38)

  // 3.5K (3522x1980 = 6,973,560 px): low bitrates relax to 51 to avoid +77%~115% overshoot.
  #expect(ScreenView.maxQP(for: 1_500_000, width: 3522, height: 1980) == 51)
  #expect(ScreenView.maxQP(for: 2_000_000, width: 3522, height: 1980) == 51)
  #expect(ScreenView.maxQP(for: 4_000_000, width: 3522, height: 1980) == 48)
  #expect(ScreenView.maxQP(for: 8_000_000, width: 3522, height: 1980) == 42)
  #expect(ScreenView.maxQP(for: 12_000_000, width: 3522, height: 1980) == 38)

  // FrameEncoder shares the same pixel-density policy.
  #expect(FrameEncoder.maxQP(for: 2_000_000, width: 3522, height: 1980) == 51)
  #expect(FrameEncoder.maxQP(for: 4_000_000, width: 1920, height: 1080) == 38)
  #expect(FrameEncoder.maxQP(for: 2_000_000, width: 0, height: 0) == 42)
}

@Test
func sessionSwitchesBetweenAveAndRtvcAcrossResolutionThreshold() throws {
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer { try? sink.close() }
  let view = ScreenView(
    channel: Channel(fd: sink.fileDescriptor),
    options: ["codec": "h265", "fps": 120, "synthetic": "still", "maxWidth": 3522, "maxHeight": 1980]
  )
  defer {
    view.queue.sync {
      view.ended = true
      if let session = view.session {
        VTCompressionSessionInvalidate(session)
        view.session = nil
      }
    }
  }

  try view.queue.sync {
    try #require(view.makeSession(3522, 1980))
    #expect(view.sessionPreferAve)
    #expect(!view.sessionLowLatency)
    #expect(view.maxInFlight == 2)
    #expect(!view.encoder.contains("low latency"))

    // Dropping below 2560x1440 rebuilds onto the low-latency path with maxInFlight = 1.
    try #require(view.makeSession(1920, 1080))
    #expect(!view.sessionPreferAve)
    #expect(!view.sessionRelaxedVBV)
    #expect(view.maxInFlight == 1)

    // Still refinement keeps stillQP = 28 intact.
    let session = try #require(view.session)
    view.setFiner(true, session)
    #expect(view.finer)
    view.setFiner(false, session)
    #expect(!view.finer)
  }
}
