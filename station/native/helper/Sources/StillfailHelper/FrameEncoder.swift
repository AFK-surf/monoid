// Hardware H.264 encoder for arbitrary JPEG frames (`frames.encode`): decodes baseline even-sized JPEGs on Apple
// hardware via VTDecompressionSession directly into NV12 IOSurfaces (falling back to ImageIO -> pooled BGRA
// CVPixelBuffer for odd/progressive JPEGs) and encodes them with a pipelined VideoToolbox H.264 session into
// length-prefixed AVCC frames. Requires no Screen Recording permission — pure image-to-video transcoding for remote
// browser tabs.
//
// After the JSON request line (`{ token, op: "frames.encode", codec: "h264", width?, height?, bitrate?, fps? }`),
// the connection carries Channel frames both ways:
//   in   1 frame     8 bytes timestamp (µs, big-endian), then JPEG bytes
//        2 control   JSON { bitrate?: Int, keyframe?: Bool, close?: Bool }
//   out  1 info      JSON { ok: true, codec: "h264", encoder: String, hardware: Bool } or { error: String }
//        2 config    JSON { codec: "h264", width: Int, height: Int, avcc: <base64> } (before first frame & on resize)
//        3 video     1 byte flags (bit 0: keyframe), 8 bytes timestamp (µs, big-endian), then AVCC payload
//        4 error     JSON { error: String }
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import VideoToolbox

final class FrameEncoder {
  static let maxFrameBytes = 16 << 20
  static let defaultBitrate = 4_000_000
  static let minBitrate = 200_000
  static let maxBitrate = 25_000_000
  static let defaultFps = 60
  static let maxInFlight = 2
  static let ratePeak = 1.15
  static let vbvWindowSec = 0.25

  let channel: Channel
  let queue = DispatchQueue(label: "fail.still.helper.frame-encoder", qos: .userInteractive)

  private var session: VTCompressionSession?
  private var sessionSize = (0, 0)
  private var sessionGen = 0
  private var decSession: VTDecompressionSession?
  private var decFormat: CMVideoFormatDescription?
  private var decSize = (0, 0)
  private var pool: CVPixelBufferPool?
  private var poolSize = (0, 0)
  private var bitrate: Int
  private let fps: Int
  private var encoderName = ""
  private var isHardware = true
  private var lastAvcc = Data()
  private var forceKey = true
  private var lastBuffer: CVPixelBuffer?
  private var pendingJpeg: (Data, Int64)?
  private var lastTs: Int64 = 0
  private var ended = false
  private var inFlight = 0

  private let srgbSpace = CGColorSpace(name: CGColorSpace.sRGB)!

  private let colorProperties: [(CFString, CFString)] = [
    (kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2),
    (kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_sRGB),
    (kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2),
  ]

  private let colorAttachments: [(CFString, CFString)] = [
    (kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2),
    (kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_sRGB),
    (kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2),
  ]

  init(channel: Channel, options: [String: Any]) {
    self.channel = channel
    let rawBitrate = (options["bitrate"] as? NSNumber)?.intValue ?? FrameEncoder.defaultBitrate
    self.bitrate = min(FrameEncoder.maxBitrate, max(FrameEncoder.minBitrate, rawBitrate))
    let rawFps = (options["fps"] as? NSNumber)?.intValue ?? FrameEncoder.defaultFps
    self.fps = min(120, max(1, rawFps))
    let initW = Self.even((options["width"] as? NSNumber)?.intValue ?? 0)
    let initH = Self.even((options["height"] as? NSNumber)?.intValue ?? 0)
    if initW >= 16 && initH >= 16 {
      _ = queue.sync { makeSession(initW, initH) }
    }
  }

  private static func even(_ v: Int) -> Int {
    v <= 0 ? 0 : max(2, v & ~1)
  }

  func run() {
    let info: [String: Any] = queue.sync {
      if encoderName.isEmpty {
        // Probe capability with a tiny session only if no initial dimensions were given.
        if makeSession(64, 64) {
          invalidateSession()
        } else {
          return ["error": "no H.264 encoder available"]
        }
      }
      return ["ok": true, "codec": "h264", "encoder": encoderName, "hardware": isHardware]
    }
    channel.sendJSON(1, info)
    if info["error"] != nil { return }

    while let (kind, payload) = channel.message(limit: FrameEncoder.maxFrameBytes) {
      switch kind {
      case 1:
        guard payload.count > 8 else { continue }
        let ts = payload.withUnsafeBytes { Int64(bitPattern: UInt64(bigEndian: $0.loadUnaligned(as: UInt64.self))) }
        let jpeg = payload.subarray(in: 8..<payload.count)
        queue.async { [self] in
          if ended { return }
          if inFlight >= Self.maxInFlight {
            // Single-slot latest-frame overwrite: keep VideoToolbox pipelined without queueing latency.
            pendingJpeg = (jpeg, ts)
            return
          }
          handleJpeg(jpeg, ts: ts)
        }
      case 2:
        guard let control = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] else { continue }
        if (control["close"] as? Bool) == true {
          stop()
          return
        }
        let nextBitrate = (control["bitrate"] as? NSNumber)?.intValue
        let wantKey = (control["keyframe"] as? Bool) == true
        queue.async { [self] in
          if ended { return }
          if let nextBitrate {
            updateBitrate(nextBitrate)
          }
          if wantKey {
            requestKeyframe()
          }
        }
      default:
        break
      }
    }
    stop()
  }

  private func stop() {
    queue.sync {
      if ended { return }
      ended = true
      invalidateSession()
      invalidateDecoder()
      pool = nil
      poolSize = (0, 0)
      lastBuffer = nil
      pendingJpeg = nil
    }
  }

  private func invalidateSession() {
    sessionGen &+= 1
    inFlight = 0
    if let s = session {
      VTCompressionSessionInvalidate(s)
    }
    session = nil
    sessionSize = (0, 0)
    lastAvcc = Data()
  }

  private func invalidateDecoder() {
    if let d = decSession {
      VTDecompressionSessionInvalidate(d)
    }
    decSession = nil
    decFormat = nil
    decSize = (0, 0)
  }

  private func updateBitrate(_ bits: Int) {
    let clamped = min(FrameEncoder.maxBitrate, max(FrameEncoder.minBitrate, bits))
    bitrate = clamped
    if let s = session {
      Self.applyRate(s, clamped)
    }
  }

  private func requestKeyframe() {
    forceKey = true
    if inFlight >= Self.maxInFlight { return }
    if let pending = pendingJpeg {
      pendingJpeg = nil
      handleJpeg(pending.0, ts: pending.1)
      return
    }
    // If idle with a cached pixel buffer (static browser page), immediately re-encode an IDR frame.
    if inFlight == 0, let buffer = lastBuffer {
      let ts = lastTs + 1
      lastTs = ts
      encode(buffer, ts: ts)
    }
  }

  private func handleJpeg(_ jpeg: Data, ts: Int64) {
    guard let buffer = decodeJpegHardware(jpeg) ?? decodeJpegImageIO(jpeg) else { return }
    lastBuffer = buffer
    let clampedTs = max(lastTs + 1, ts)
    lastTs = clampedTs
    encode(buffer, ts: clampedTs)
  }

  /// Parse baseline SOF0 JPEG dimensions directly from header bytes; returns nil for progressive/exotic JPEGs.
  private static func baselineJpegSize(_ jpeg: Data) -> (Int, Int)? {
    let n = jpeg.count
    guard n >= 11 else { return nil }
    return jpeg.withUnsafeBytes { raw -> (Int, Int)? in
      guard let p = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return nil }
      guard p[0] == 0xFF, p[1] == 0xD8 else { return nil }
      var i = 2
      while i + 3 < n {
        if p[i] != 0xFF { return nil }
        while i < n && p[i] == 0xFF { i += 1 }
        if i >= n { return nil }
        let marker = p[i]
        i += 1
        if marker == 0xD9 || marker == 0xDA { return nil }
        if marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7) { continue }
        guard i + 1 < n else { return nil }
        let segLen = (Int(p[i]) << 8) | Int(p[i + 1])
        guard segLen >= 2, i + segLen <= n else { return nil }
        if marker == 0xC0 {
          guard segLen >= 7 else { return nil }
          let h = (Int(p[i + 3]) << 8) | Int(p[i + 4])
          let w = (Int(p[i + 5]) << 8) | Int(p[i + 6])
          return (w >= 2 && h >= 2) ? (w, h) : nil
        }
        if marker == 0xC2 { return nil }
        i += segLen
      }
      return nil
    }
  }

  private func ensureDecoder(_ width: Int, _ height: Int) -> Bool {
    if decSession != nil && decFormat != nil && decSize == (width, height) { return true }
    invalidateDecoder()
    var fmt: CMVideoFormatDescription?
    guard CMVideoFormatDescriptionCreate(
      allocator: nil,
      codecType: kCMVideoCodecType_JPEG,
      width: Int32(width),
      height: Int32(height),
      extensions: nil,
      formatDescriptionOut: &fmt
    ) == noErr, let format = fmt else { return false }
    let decSpec: [CFString: Any] = [
      kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder: true,
    ]
    let decAttrs: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
      kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any],
    ]
    var made: VTDecompressionSession?
    guard VTDecompressionSessionCreate(
      allocator: nil,
      formatDescription: format,
      decoderSpecification: decSpec as CFDictionary,
      imageBufferAttributes: decAttrs as CFDictionary,
      outputCallback: nil,
      decompressionSessionOut: &made
    ) == noErr, let made else { return false }
    decSession = made
    decFormat = format
    decSize = (width, height)
    return true
  }

  /// Decode baseline even-sized JPEGs on hardware media engine straight to an NV12 IOSurface (~1.8 ms at 1600x1200).
  private func decodeJpegHardware(_ jpeg: Data) -> CVPixelBuffer? {
    guard let (w, h) = Self.baselineJpegSize(jpeg), (w & 1) == 0, (h & 1) == 0 else { return nil }
    guard ensureDecoder(w, h), let dec = decSession, let fmt = decFormat else { return nil }
    var block: CMBlockBuffer?
    let count = jpeg.count
    guard CMBlockBufferCreateWithMemoryBlock(
      allocator: nil,
      memoryBlock: nil,
      blockLength: count,
      blockAllocator: kCFAllocatorDefault,
      customBlockSource: nil,
      offsetToData: 0,
      dataLength: count,
      flags: 0,
      blockBufferOut: &block
    ) == kCMBlockBufferNoErr, let blk = block else { return nil }
    let copied = jpeg.withUnsafeBytes { raw -> OSStatus in
      guard let base = raw.baseAddress else { return kCMBlockBufferBadPointerParameterErr }
      return CMBlockBufferReplaceDataBytes(with: base, blockBuffer: blk, offsetIntoDestination: 0, dataLength: count)
    }
    guard copied == kCMBlockBufferNoErr else { return nil }
    var sample: CMSampleBuffer?
    var sampleSize = count
    guard CMSampleBufferCreateReady(
      allocator: nil,
      dataBuffer: blk,
      formatDescription: fmt,
      sampleCount: 1,
      sampleTimingEntryCount: 0,
      sampleTimingArray: nil,
      sampleSizeEntryCount: 1,
      sampleSizeArray: &sampleSize,
      sampleBufferOut: &sample
    ) == noErr, let sb = sample else { return nil }
    var outBuffer: CVPixelBuffer?
    var infoFlags = VTDecodeInfoFlags()
    let status = VTDecompressionSessionDecodeFrame(dec, sampleBuffer: sb, flags: [], infoFlagsOut: &infoFlags) { st, _, imageBuffer, _, _ in
      if st == noErr { outBuffer = imageBuffer }
    }
    return status == noErr ? outBuffer : nil
  }

  /// Fallback CPU decode via Apple ImageIO into a reused BGRA CVPixelBuffer from `pool` (odd/progressive JPEGs).
  private func decodeJpegImageIO(_ jpeg: Data) -> CVPixelBuffer? {
    guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { return nil }
    let w = Self.even(image.width)
    let h = Self.even(image.height)
    guard w >= 2, h >= 2 else { return nil }

    if pool == nil || poolSize != (w, h) {
      let attrs: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey: w,
        kCVPixelBufferHeightKey: h,
        kCVPixelBufferCGImageCompatibilityKey: true,
        kCVPixelBufferCGBitmapContextCompatibilityKey: true,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any],
      ]
      pool = nil
      guard CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &pool) == kCVReturnSuccess else { return nil }
      poolSize = (w, h)
    }
    guard let pool else { return nil }
    var pixelBuffer: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pixelBuffer) == kCVReturnSuccess, let buffer = pixelBuffer else { return nil }

    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let base = CVPixelBufferGetBaseAddress(buffer),
      let ctx = CGContext(
        data: base,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
        space: srgbSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
      )
    else { return nil }
    ctx.interpolationQuality = (w == image.width && h == image.height) ? .none : .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))

    for (key, value) in colorAttachments {
      CVBufferSetAttachment(buffer, key, value, .shouldPropagate)
    }
    return buffer
  }

  /// Adaptive max QP by target bitrate (aligned with Track 3): crisp text on healthy links,
  /// relaxes QP ceiling on weak links (< 1.5 Mbps) so VideoToolbox stays within target bitrate.
  static func maxQP(for bits: Int) -> Int {
    if bits >= 3_000_000 { return 38 }
    if bits >= 1_500_000 { return 42 }
    return 48
  }

  private static func applyRate(_ session: VTCompressionSession, _ bits: Int) {
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bits as CFTypeRef)
    // Tight VBV: DataRateLimits = [bytesAllowedInWindow, windowSeconds].
    let bytesInWindow = max(16_384.0, (Double(bits) / 8.0) * ratePeak * vbvWindowSec)
    let limits = [NSNumber(value: bytesInWindow), NSNumber(value: vbvWindowSec)] as CFArray
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: limits)
    if #available(macOS 13.0, *) {
      VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP, value: maxQP(for: bits) as CFTypeRef)
    }
  }

  private func makeSession(_ width: Int, _ height: Int) -> Bool {
    invalidateSession()
    let lowLatency: [CFString: Any] = [
      kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true,
      kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true,
    ]
    let hardware: [CFString: Any] = [
      kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true,
    ]
    let tries: [(String, Bool, [CFString: Any])] = [
      ("VideoToolbox H.264 (hardware, low latency)", true, lowLatency),
      ("VideoToolbox H.264 (hardware)", true, hardware),
      ("VideoToolbox H.264 (software)", false, [:]),
    ]
    let profiles: [CFString] = [
      kVTProfileLevel_H264_High_AutoLevel,
      kVTProfileLevel_H264_ConstrainedHigh_AutoLevel,
      kVTProfileLevel_H264_Main_AutoLevel,
      kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel,
      kVTProfileLevel_H264_Baseline_AutoLevel,
    ]

    for (name, hw, spec) in tries {
      var made: VTCompressionSession?
      let status = VTCompressionSessionCreate(
        allocator: nil,
        width: Int32(width),
        height: Int32(height),
        codecType: kCMVideoCodecType_H264,
        encoderSpecification: spec as CFDictionary,
        imageBufferAttributes: nil,
        compressedDataAllocator: nil,
        outputCallback: nil,
        refcon: nil,
        compressionSessionOut: &made
      )
      guard status == noErr, let made else { continue }
      let set = { (key: CFString, value: Any) in VTSessionSetProperty(made, key: key, value: value as CFTypeRef) }
      _ = set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue!)
      _ = set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse!)
      _ = set(kVTCompressionPropertyKey_MaxFrameDelayCount, 0)
      for p in profiles where set(kVTCompressionPropertyKey_ProfileLevel, p) == noErr { break }
      Self.applyRate(made, bitrate)
      _ = set(kVTCompressionPropertyKey_ExpectedFrameRate, fps)
      // Explicit large GOP (~1h / 999999 frames): on Apple Silicon VideoToolbox, leaving these unset or 0
      // falls back to a 0.5-2s automatic IDR interval; explicit large values yield true on-demand keyframes.
      _ = set(kVTCompressionPropertyKey_MaxKeyFrameInterval, 999_999)
      _ = set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 3600)
      for (key, value) in colorProperties { _ = set(key, value) }
      VTCompressionSessionPrepareToEncodeFrames(made)
      session = made
      sessionSize = (width, height)
      encoderName = name
      isHardware = hw
      forceKey = true
      return true
    }
    return false
  }

  private func encode(_ buffer: CVPixelBuffer, ts: Int64) {
    let w = CVPixelBufferGetWidth(buffer)
    let h = CVPixelBufferGetHeight(buffer)
    if session == nil || sessionSize != (w, h) {
      guard makeSession(w, h) else {
        channel.sendJSON(4, ["error": "failed to create H.264 encoder session for \(w)x\(h)"])
        return
      }
    }
    guard let current = session else { return }
    let key = forceKey
    forceKey = false
    let gen = sessionGen
    inFlight += 1
    let props: CFDictionary? = key ? ([kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue!] as CFDictionary) : nil
    // Fixed clamped frame duration avoids VFR first-frame bitrate explosion.
    let duration = CMTime(value: 1, timescale: Int32(fps))
    let status = VTCompressionSessionEncodeFrame(
      current,
      imageBuffer: buffer,
      presentationTimeStamp: CMTime(value: ts, timescale: 1_000_000),
      duration: duration,
      frameProperties: props,
      infoFlagsOut: nil
    ) { [weak self] status, _, sample in
      guard let self else { return }
      self.queue.async {
        guard !self.ended, gen == self.sessionGen else { return }
        self.encoded(status, sample, ts, askedKey: key)
      }
    }
    if status != noErr {
      inFlight = max(0, inFlight - 1)
      forceKey = forceKey || key
    }
  }

  private func encoded(_ status: OSStatus, _ sample: CMSampleBuffer?, _ ts: Int64, askedKey: Bool) {
    inFlight = max(0, inFlight - 1)
    if ended { return }
    defer {
      if !ended, inFlight < Self.maxInFlight, let next = pendingJpeg {
        pendingJpeg = nil
        handleJpeg(next.0, ts: next.1)
      }
    }
    guard status == noErr, let sample, let block = CMSampleBufferGetDataBuffer(sample) else {
      forceKey = forceKey || askedKey
      return
    }
    if let format = CMSampleBufferGetFormatDescription(sample),
      let atoms = CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any],
      let avcC = atoms["avcC"] as? Data, avcC != lastAvcc
    {
      lastAvcc = avcC
      let dims = CMVideoFormatDescriptionGetDimensions(format)
      channel.sendJSON(2, [
        "codec": "h264",
        "width": Int(dims.width),
        "height": Int(dims.height),
        "avcc": avcC.base64EncodedString(),
      ])
    }
    var key = true
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]],
      let notSync = attachments.first?[kCMSampleAttachmentKey_NotSync] as? Bool
    {
      key = !notSync
    }
    let length = CMBlockBufferGetDataLength(block)
    guard length > 0 else { return }
    var payload = Data(count: 9 + length)
    payload[0] = key ? 1 : 0
    var be = UInt64(bitPattern: ts).bigEndian
    payload.replaceSubrange(1..<9, with: Data(bytes: &be, count: 8))
    payload.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) in
      _ = CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: raw.baseAddress! + 9)
    }
    channel.send(3, payload)
  }
}

private extension Data {
  func subarray(in range: Range<Int>) -> Data {
    Data(self[range])
  }
}
