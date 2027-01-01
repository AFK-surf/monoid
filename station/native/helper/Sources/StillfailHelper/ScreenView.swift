// A view of the display (`screen.view`, docs/remote-screens.md): ScreenCaptureKit captures it scaled into the view's
// bounds; VideoToolbox encodes H.264 on the hardware encoder (`codec: "h265"`: H.265 where this Mac encodes it, else
// H.264; `codec: "jpeg"`: Core Image each picture as a JPEG of quality 0.8), its colours sRGB (BT.709's primaries) or,
// `gamut: "p3"` (a client that shows a stream tagged so as it is), Display P3's, tagged so in the stream, a picture only once one is asked for and
// only a new one (the screen changed) unless a key frame is asked for; CGEvent posts the input. While a view is open the display is kept on: opening one wakes a display gone to
// sleep (whose capture is black but for the cursor), and it does not go to sleep again until the view ends.
//
// After the request line the connection carries messages (Channel.swift) both ways:
//   in   1 next      (empty)  the next new picture, encoded
//        2 keyframe  (empty)  the next one a key frame, the screen changed or not
//        3 input     JSON     {op:"mouse", type:"move"|"down"|"up", x, y, button, buttons, clicks, flags},
//                             {op:"scroll", x, y, dx, dy, flags}, {op:"key", keycode, down, flags}, {op:"text", text};
//                             x, y are 0..1 of the display, flags CGEventFlags
//        4 clipboard 1 byte flags (bit 0: paste with ⌘V), 1 byte type (1 text, 2 PNG), the bytes: set (Clipboard.swift)
//        5 watch     1 byte       1: say each copy made on the Mac from now on (message 5 out), 0: stop
//        6 reveal    UTF-8        a file's path, shown selected in Finder
//        7 rate      4 bytes      bits a second (big-endian) to encode at from the next frame on (the link carries no
//                                 more: docs/remote-screens.md, "Pace")
//        8 bounds    JSON         {maxWidth, maxHeight, region?}: the pictures from now on fitted into these (a config
//                                 first), of `region` of the display alone ({x, y, w, h}, 0..1 of it: a client zoomed
//                                 in) or, without it, of the whole
//        9 audio     (empty)      the next 20 ms packet of the Mac's system output (a view opened with `audio: true`:
//                                 SystemAudio.swift), sent once there is one
//       10 window    JSON         {displayId: id} for a listed display, or {window: id | null}: one window shown alone from now on (its CGWindowID, one of those
//                                 said in `windows`), or the whole display again; driven, its app comes to the front.
//                                 The pictures are its size (fitted into the bounds), the input and the pointer's place
//                                 0..1 of it
//                          or {previews: request} to take one set of picker thumbnails (0 cancels).
//   out  1 info      JSON     first: {width, height, encoder, codec, regions: true, audio?: true, windows, window?}, or {error, code: "capture"|"restart"|"display"|"encoder"};
//                             `displays` lists the view's displays by id and name, `displayId` the selected one.
//                             `audio` where the system output is captured too; `windows` the apps' windows on the
//                             display ({id, app, title}, in the order they were opened), `window` the one shown alone
//        2 config    4 bytes width, 4 bytes height, then the avcC or hvcC (none for JPEG): before the first frame and
//                             whenever it changes
//        3 frame     1 byte flags (bit 0: key frame), 8 bytes timestamp (µs), then the frame (AVCC or HVCC, or one JPEG)
//        4 event     JSON     {refused: "control"}: input was posted without the grant (macOS drops it);
//                             {windows: [...]} as the windows change (looked at each second); {window: id | null} as the
//                             one shown alone changes (asked, or it closed: the whole display again)
//        5 clipboard 1 byte type (1 text, 2 PNG), the bytes: what was copied, while watched
//        6 cursor    JSON     {x, y, shape} (x, y 0..1 of the display; shape a CSS cursor's name, or "custom:<id>"
//                             for one of an app's own: message 11) as it moves or changes: a video's pictures leave the
//                             pointer out (the client draws it, or shows its own in its shape); a JPEG's have it drawn in
//        7 region    JSON     {region: {x, y, w, h} | null}: the part of the display the frames from the next one on
//                             show, as it was framed (0..1 of the display; null the whole), said before a frame whose
//                             part is another than the last one's (that frame a key frame)
//        8 audio config JSON {codec: "pcm_s16le" | "opus", sampleRate: 48000, channels: 2} after the info, or {error}
//                             (no more audio); `opus` to a view opened with `audioCodec: "opus"` where the Mac encodes it
//        9 audio     8 bytes timestamp (µs, the frames' clock), then 3840 bytes: 960 frames of stereo PCM16 little-endian;
//                             or one Opus packet of those 960 frames
//       11 cursor image       a pointer of an app's own, before the first message 6 that names it on this connection:
//                             1 byte width, 1 byte height (points, 1…128), 1 byte hot spot x, 1 byte y (0…width,
//                             0…height, from the top left), the id's 16 lowercase hex digits, then a PNG (at most 64 KiB)
//       13 preview            request (u32), source (0 display, 1 window), id (u32), JPEG up to 24 KiB.
// The view ends when the connection does. `synthetic: "moving"|"still"` encodes made-up pictures instead of capturing
// (the side test's measurement of the encoder and the link), and with `audio` a made-up tone: never what a person sees.
import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import ImageIO
import CoreVideo
import Foundation
import IOKit.pwr_mgt
@preconcurrency import ScreenCaptureKit
import VideoToolbox

/// A view of the display; SimulatorView.swift's view of a simulator is one too, its pictures and input its own.
class ScreenView: NSObject, SCStreamOutput, SCStreamDelegate {
  let channel: Channel
  // The filter and input coordinates belong to this view. Other views keep their own display.
  private var selectedDisplay: CGDirectDisplayID
  var displayID: CGDirectDisplayID { areaLock.withLock { selectedDisplay } }
  private var displays: [DesktopDisplay] = []
  private var switching = false
  private var pendingPick: DesktopPick?
  private var refreshPending = false
  private var reframePending = false
  var displayBounds: (CGDirectDisplayID) -> CGRect = CGDisplayBounds
  /// The view's bounds: as it opened, then as the station asks (`bounds`).
  var maxWidth: Int
  var maxHeight: Int
  /// The part of the display framed alone as the station asks (x, y, w, h: 0..1 of it); nil the whole.
  var region: [Double]?
  /// The part the last frame encoded shows, and the last said (message 7), as framed.
  var pushedRegion: [Double]?
  var toldRegion: [Double]?
  /// What crops and scales a picture into a buffer of the view's own (a part of the display; a simulator's pictures).
  let transferring = NSLock()
  var transfer: VTPixelTransferSession?
  var pool: CVPixelBufferPool?
  var poolSize = (0, 0)
  var poolFormat: OSType = 0
  /// The most frames a second (the view's 帧率, `fps`: 1…120; none asked, 60): what ScreenCaptureKit captures at most
  /// (`minimumFrameInterval`); the encoder's rate control expects no more than 60 of them (`ExpectedFrameRate`: fewer
  /// than 90 or 120 are often encoded, and each picture's bits would be sized for that many). A display that draws
  /// fewer (60 Hz) gives fewer.
  let fps: Int
  /// The bit rate asked when the view opened, then as the station asks (`rate`); none: the picture's size's.
  var bitrate: Int?
  let synthetic: String?
  /// The Mac's system output asked for too (`audio: true`), and what captures it once it is (never the microphone).
  let audio: Bool
  /// Its packets as Opus (`audioCodec: "opus"`: the viewer decodes it), else PCM16.
  let opus: Bool
  var sound: SystemAudio?
  /// "h264", "h265" (H.264 where this Mac has no encoder of it), or "jpeg": each picture a JPEG of its own (an agent's
  /// view, a client without either).
  let jpeg: Bool
  let hevc: Bool
  /// Text sharp to the pixel asked (`chroma: "444"`, an H.265 view's): captured whole-chroma (BGRA) and encoded HEVC
  /// 4:4:4 where this Mac's encoder takes it (`full`), else 4:2:0 as any (the encoder's name says which).
  let chroma444: Bool
  var full = false {
    didSet { transferring.withLock { transferFull = full } }
  }
  /// Mirror of `full` guarded by `transferring` so `transferred()` reads it safely off `queue`
  /// and keeps BGRA for 4:4:4 frames captured before `makeSession()` runs (every `full` assignment,
  /// including a direct 4:2:0 fallback `false -> false`, updates `transferFull` via `didSet`).
  private(set) var transferFull = false
  /// The pictures in Display P3 (`gamut: "p3"`, a video's only), else in sRGB: never the display's own space (a
  /// wide-gamut display's colours, shown as sRGB, come out washed out).
  let p3: Bool
  /// The pictures' colours as the stream says them (its VUI: colour_primaries 1 or 12, transfer 13, matrix 1, studio
  /// range): sRGB's or Display P3's, as captured; without them a decoder guesses (BT.601's matrix on some, sRGB's
  /// primaries), and a client that honours them shows P3's as P3.
  var colors: [(CFString, CFString)] {
    [
      (kVTCompressionPropertyKey_ColorPrimaries, p3 ? kCVImageBufferColorPrimaries_P3_D65 : kCVImageBufferColorPrimaries_ITU_R_709_2),
      (kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_sRGB),
      (kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2),
    ]
  }
  /// The same as a picture's attachments.
  var colorTags: [(CFString, CFString)] {
    zip([kCVImageBufferColorPrimariesKey, kCVImageBufferTransferFunctionKey, kCVImageBufferYCbCrMatrixKey], colors.map(\.1)).map { ($0, $1) }
  }
  /// What the session encodes: "h264", "h265", or "jpeg".
  var codec = "h264"
  lazy var images = CIContext(options: [.useSoftwareRenderer: false])
  /// Everything below happens on this queue.
  let queue = DispatchQueue(label: "fail.still.helper.screen", qos: .userInteractive)
  let input: ScreenInput
  lazy var clipboard = Clipboard(channel: channel, input: input)
  /// Whether an app holds the pointer, looked at while a video's view lasts (PointerLock.swift).
  let pointerLock: PointerLockWatch
  /// The Mac's virtual microphone while the station watches it (messages 11, 12; Microphone.swift).
  let microphone: ViewMicrophone
  /// It is of a display of the helper's own (VirtualDisplay.swift), counted among its views.
  var onDisplayOfItsOwn = false
  var stream: SCStream?
  var configuration: SCStreamConfiguration?
  /// The made-up pictures' size (`synthetic`), as the bounds have it.
  var syntheticSize = (0, 0)
  var timer: DispatchSourceTimer?
  /// Where the pointer is and its shape, looked at 60 times a second (on the main thread, as AppKit has it); the last said.
  var cursorTimer: DispatchSourceTimer?
  var cursorSaid: [String: Any] = [:]
  var cursorTicks = 0
  var cursorShape = "default"
  /// The picture of the shape looked at last where it is an app's own, and the ids of those said on this connection.
  var cursorImage: CursorShapes.Custom?
  var sentCursorImages: Set<String> = []
  var session: VTCompressionSession?
  var size = (0, 0)
  var encoder = ""
  /// The latest picture, whether it was encoded yet, and when it was captured (µs).
  var latest: CVPixelBuffer?
  var latestAt: Int64 = 0
  var fresh = false
  /// Frames asked for and not given yet; how many are currently in flight in VideoToolbox (up to `maxInFlight`).
  var wanted = 0
  var inFlight = 0
  static let defaultMaxInFlight = 1
  /// Above 2560×1440 (> 3,686,400 px) at > 60 fps, Apple Silicon's `rtvc` low-latency encoder caps throughput at
  /// ~68–76 fps; skipping `EnableLowLatencyRateControl` routes directly to `ave.hevc`/`ave.avc` with relaxed VBV
  /// and allows 2 in-flight frames to keep the hardware pipeline fed.
  static let highResPixelThreshold = 2560 * 1440
  var sessionLowLatency = false
  var sessionHardware = false
  var sessionPreferAve = false
  var sessionRelaxedVBV = false

  struct EncoderAttempt: Equatable {
    let kind: String
    let name: String
    let lowLatency: Bool
    let hardware: Bool
    let full444: Bool
  }

  /// Whether `(width, height, fps)` should prefer `ave` before low-latency `rtvc`.
  static func prefersAvePath(width: Int, height: Int, fps: Int) -> Bool {
    fps > 60 && width > 0 && height > 0 && Int64(width) * Int64(height) > Int64(highResPixelThreshold)
  }

  /// Effective in-flight frame limit: 1 on `rtvc`, software fallback, or ≤60 fps paths (avoiding +10.6–11.5 ms
  /// queueing latency); 2 only on the hardware high-resolution high-refresh `ave` path.
  static func effectiveMaxInFlight(width: Int, height: Int, fps: Int, lowLatency: Bool, hardware: Bool) -> Int {
    (hardware && !lowLatency && prefersAvePath(width: width, height: height, fps: fps)) ? 2 : defaultMaxInFlight
  }

  var maxInFlight: Int {
    ScreenView.effectiveMaxInFlight(
      width: size.0, height: size.1, fps: fps, lowLatency: sessionLowLatency, hardware: sessionHardware)
  }

  /// Ordered encoder creation attempts for `makeSession`.
  /// - When `preferAve` is true, hardware `ave` is tried before low-latency `rtvc` (which remains as a same-codec
  ///   fallback rather than being dropped).
  /// - When `lockedCodec` is non-nil (rebuilding an active session), only candidates matching that negotiated codec
  ///   are returned so a resize never silently switches H.265 -> H.264 (`avcC` into an HEVC decoder).
  static func encoderAttempts(h265: Bool, try444: Bool, preferAve: Bool, lockedCodec: String? = nil) -> [EncoderAttempt] {
    var attempts: [EncoderAttempt] = []
    let allowH265 = lockedCodec == nil ? h265 : (lockedCodec == "h265")
    let allowH264 = lockedCodec == nil || lockedCodec == "h264"
    func appendHardwarePair(kind: String, full444: Bool) {
      let rtvc = EncoderAttempt(kind: kind, name: "hardware, low latency", lowLatency: true, hardware: true, full444: full444)
      let ave = EncoderAttempt(kind: kind, name: "hardware", lowLatency: false, hardware: true, full444: full444)
      if preferAve {
        attempts.append(ave)
        attempts.append(rtvc)
      } else {
        attempts.append(rtvc)
        attempts.append(ave)
      }
    }
    if allowH265 {
      if try444 { appendHardwarePair(kind: "h265", full444: true) }
      appendHardwarePair(kind: "h265", full444: false)
    }
    if allowH264 {
      appendHardwarePair(kind: "h264", full444: false)
      attempts.append(EncoderAttempt(kind: "h264", name: "software", lowLatency: false, hardware: false, full444: false))
    }
    return attempts
  }

  var forceKey = true
  /// Its display's mode changes are followed (`followDisplay`), until it stops.
  var following = false
  /// The key frame asked is of the picture last encoded (the screen at rest, sent again sharper: docs/remote-screens.md
  /// "Still"), and whether the session encodes finer now: its QP tightened to `stillQP` (moving frames capped adaptively
  /// by `maxQP(for:width:height:)`) with at most a gentle `finerRateFactor` rate bump, never blowing the VBV bucket.
  var still = false
  var finer = false
  let stillQP = 28
  static let finerRateFactor = 1.15
  let stillFrom = 4_000_000

  /// Adaptive QP ceiling by pixel density (`bits / (width * height)`, in bits/sec per pixel):
  /// - `>= 1.4` bpp (1080p >= ~2.9 Mbps, 1440p >= ~5.2 Mbps): 38
  /// - `>= 0.7` bpp (1080p >= ~1.45 Mbps, 1440p >= ~2.6 Mbps, 3.5K >= ~4.9 Mbps): 42
  /// - `>= 0.5` bpp (1440p 2 Mbps, 3.5K 4 Mbps): 48
  /// - `< 0.5` bpp (3.5K 1.5–2 Mbps, 1440p 1.5 Mbps): 51 so VideoToolbox stays within target bitrate.
  static func maxQP(for bits: Int, width: Int, height: Int) -> Int {
    let pixels = (width > 0 && height > 0) ? Double(width) * Double(height) : Double(1920 * 1080)
    let bpp = Double(max(0, bits)) / pixels
    if bpp >= 1.4 { return 38 }
    if bpp >= 0.7 { return 42 }
    if bpp >= 0.5 { return 48 }
    return 51
  }
  var lastTs: Int64 = 0
  var lastConfig = Data()
  var tick = 0
  var ended = false
  private let stopLock = NSLock()
  private var releaseScheduled = false
  /// Overridable seams for deterministic teardown unit tests.
  var releaseWaitTimeout: TimeInterval = 2
  var waitForRelease: (DispatchSemaphore, TimeInterval) -> DispatchTimeoutResult = {
    $0.wait(timeout: .now() + $1)
  }
  var endCurtain: () -> Void = { DispatchQueue.main.async { Curtain.shared.ended() } }
  var endVirtualDisplay: () -> Void = { VirtualDisplays.shared.ended() }
  /// Keeps the display on while the view is open (0: none held).
  var awake: IOPMAssertionID = 0
  /// The window shown alone (message 10; `window` as it opened), none: the whole display; its frame in global points as
  /// last looked at, which the input and the pointer go by (`area`), under `areaLock` (the input's queue and the main
  /// thread read it).
  var windowID: CGWindowID?
  var windowFrame: CGRect?
  let areaLock = NSLock()
  /// The windows said last, and what looks at them again each second while the view lasts.
  var windowsSaid: [[String: Any]] = []
  var windowsTimer: DispatchSourceTimer?
  /// The windows as Core Graphics listed them when the said ones were last asked of ScreenCaptureKit (nil: to be
  /// asked at the next look), on `queue`.
  var windowsSeen: [WindowSeen]?

  init(channel: Channel, options: [String: Any], coordinator: ScreenInputHoldCoordinator = .shared) {
    self.channel = channel
    let displayID = (options["display"] as? NSNumber).map { CGDirectDisplayID($0.uint32Value) } ?? CGMainDisplayID()
    selectedDisplay = displayID
    maxWidth = max(16, (options["maxWidth"] as? Int) ?? 1920)
    maxHeight = max(16, (options["maxHeight"] as? Int) ?? 1080)
    fps = min(120, max(1, (options["fps"] as? Int) ?? 60))
    bitrate = options["bitrate"] as? Int
    synthetic = options["synthetic"] as? String
    audio = (options["audio"] as? Bool) == true
    opus = (options["audioCodec"] as? String) == "opus"
    jpeg = (options["codec"] as? String) == "jpeg"
    hevc = (options["codec"] as? String) == "h265"
    chroma444 = hevc && (options["chroma"] as? String) == "444"
    transferFull = chroma444
    p3 = !jpeg && (options["gamut"] as? String) == "p3"
    windowID = (options["window"] as? NSNumber).map { CGWindowID($0.uint32Value) }
    input = ScreenInput(
      channel: channel,
      displayID: displayID,
      gamepadMouse: (options["gamepadMouse"] as? Bool) == true,
      coordinator: coordinator
    )
    pointerLock = PointerLockWatch(channel: channel)
    microphone = ViewMicrophone(say: { said in channel.sendJSON(4, said) })
    super.init()
    input.area = { [weak self] in self?.area() ?? CGDisplayBounds(CGMainDisplayID()) }
    input.moved = { [weak self] in self?.pointerLock.moved() }
    input.relativeMoved = { [weak self] in self?.pointerLock.relativeMoved() }
  }

  /// The window shown alone and its frame as last looked at (none: the whole display).
  func shownWindow() -> (CGWindowID?, CGRect?) {
    areaLock.lock()
    defer { areaLock.unlock() }
    return (windowID, windowFrame)
  }

  /// The window shown alone moved or resized: the input and the pointer go by its new frame.
  @discardableResult
  func moved(_ frame: CGRect, for id: CGWindowID? = nil, on screens: [DesktopDisplay] = []) -> Bool {
    areaLock.withLock {
      guard windowID == id else { return false }
      windowFrame = frame
      guard let owner = DesktopDisplay.owner(of: frame, in: screens), owner != selectedDisplay else { return false }
      selectedDisplay = owner
      return true
    }
  }

  /// What the picture shows, in global points: the window shown alone, else the display.
  func area() -> CGRect {
    areaLock.lock()
    defer { areaLock.unlock() }
    return windowFrame ?? displayBounds(selectedDisplay)
  }

  /// The apps' windows a person would pick among: on screen, of an app (this one's never), in the normal layer, not a
  /// sliver; in the order they were opened (their ids), so a list of them keeps its order as they come and go.
  static func windows(_ content: SCShareableContent) -> [SCWindow] {
    let own = getpid()
    return content.windows.filter { w in
      guard let app = w.owningApplication, app.processID != own else { return false }
      return w.isOnScreen && w.windowLayer == 0 && w.frame.width >= 80 && w.frame.height >= 60
    }.sorted { $0.windowID < $1.windowID }
  }

  /// A desktop with multiple displays groups windows by their location in global points.
  static func said(_ windows: [SCWindow], on displays: [DesktopDisplay]) -> [[String: Any]] {
    windows.map { window in
      var row: [String: Any] = ["id": Int(window.windowID), "app": window.owningApplication?.applicationName ?? "",
                                "title": String((window.title ?? "").prefix(200))]
      if displays.count > 1, let id = DesktopDisplay.owner(of: window.frame, in: displays) { row["displayId"] = Int(id) }
      return row
    }
  }

  /// Change the input frame only once ScreenCaptureKit accepts the filter.
  func select(_ display: CGDirectDisplayID, window: CGWindowID?, frame: CGRect?, on screens: [DesktopDisplay] = []) {
    // The window's display supplies its pixel scale, even when the previous view was on another screen.
    let owner = frame.flatMap { DesktopDisplay.owner(of: $0, in: screens) }
    areaLock.withLock {
      selectedDisplay = owner ?? display
      windowID = window
      windowFrame = frame
    }
  }

  func filter(_ content: SCShareableContent, _ display: SCDisplay, _ window: SCWindow?, preview: Bool = false) -> SCContentFilter {
    if let w = window {
      // (one window alone: never under the curtain's)
      ScreenView.unframedLock.lock()
      ScreenView.unframed[ObjectIdentifier(self)] = nil
      ScreenView.unframedLock.unlock()
      return SCContentFilter(desktopIndependentWindow: w)
    }
    // (this helper's own windows left out, the curtain's whenever they come: the viewer sees the desktop under them,
    // Curtain.swift; those of it on screen now, but the curtain's, shown as before)
    let own = content.applications.filter { $0.processID == getpid() }
    let kept = content.windows.filter { $0.owningApplication?.processID == getpid() && !Curtain.shared.covers($0.windowID) }
    let filter = SCContentFilter(display: display, excludingApplications: own, exceptingWindows: kept)
    if preview { return filter } // A thumbnail never changes the live stream’s curtain tracking.
    areaLock.lock()
    excludedSelf = !own.isEmpty
    areaLock.unlock()
    // (a filter that leaves nothing of this helper out: framed again as the curtain comes)
    ScreenView.unframedLock.lock()
    ScreenView.unframed[ObjectIdentifier(self)] = own.isEmpty && counted ? self : nil
    ScreenView.unframedLock.unlock()
    return filter
  }

  /// It is a view of the Mac's displays (not a simulator's, not a made-up one's): counted by the curtain.
  var counted = false
  /// Its filter leaves this helper out: ScreenCaptureKit lists an app with no window on screen (this one, an
  /// accessory, before the curtain's come) as none, and a filter made then leaves nothing out (under `areaLock`).
  var excludedSelf = false
  /// The views whose filter left nothing of this helper out, framed again once the curtain's windows are up.
  private static let unframedLock = NSLock()
  private static var unframed: [ObjectIdentifier: ScreenView] = [:]

  /// This helper has windows on screen now (the curtain's: Curtain.swift): each view whose filter left it out
  /// framed again without it, once (a view whose filter leaves it out already is left as it is).
  static func helperShown() {
    unframedLock.lock()
    let views = Array(unframed.values)
    unframedLock.unlock()
    for view in views { view.pick(.reframe) }
  }

  /// Until the connection ends: the capture started, the station's asks answered.
  func run() {
    start()
    // A picture on the clipboard is the largest message.
    while let (kind, payload) = channel.message(limit: 2 + Clipboard.pngMax) {
      switch kind {
      case 1: next()
      case 2: keyframe()
      case 3:
        if let op = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] { post(op) }
      case 4: clipboard.set(payload)
      case 5: clipboard.watch(payload)
      case 6: clipboard.reveal(payload)
      case 8:
        if let b = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any], let w = b["maxWidth"] as? Int, let h = b["maxHeight"] as? Int {
          bounds(w, h, region: ScreenView.part(b["region"]))
        }
      case 9: sound?.next()
      case 10:
        if let b = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] {
          if let request = b["previews"] as? UInt32 {
            previews(request)
          } else if let display = b["displayId"] as? UInt32 {
            pick(.display(display))
          } else if let id = b["window"] as? UInt32 {
            pick(.window(id))
          } else if b["window"] is NSNull {
            pick(.window(nil))
          }
        }
      case 11: microphone.watch(payload.first == 1)
      case 12: microphone.feed(payload)
      case 7: if payload.count == 4 { rate(Int(payload.withUnsafeBytes { UInt32(bigEndian: $0.loadUnaligned(as: UInt32.self)) })) }
      default: break
      }
    }
    input.markStopping()
    clipboard.stop()
    stop()
  }

  // Owned by queue. One batch at a time, only the most recent request survives a rapid reopen.
  private var previewRequest: UInt32 = 0
  private var previewRunning = false

  func previews(_ request: UInt32) {
    guard synthetic == nil else { return }
    queue.async {
      // Simulator views also read channel 10. Only a desktop view has a capture list.
      guard !self.ended, request == 0 || !self.displays.isEmpty else { return }
      self.previewRequest = request
      guard request != 0, !self.previewRunning else { return }
      self.previewRunning = true
      self.runPreviews(request)
    }
  }

  private func runPreviews(_ request: UInt32) {
    Task {
      await capturePreviews(request)
      finishPreviews(request)
    }
  }

  private func finishPreviews(_ request: UInt32) {
    queue.sync {
      if !ended, previewRequest != 0, previewRequest != request {
        runPreviews(previewRequest)
      } else {
        previewRequest = 0
        previewRunning = false
      }
    }
  }

  private func capturePreviews(_ request: UInt32) async {
    func current() -> Bool { queue.sync { !ended && previewRequest == request } }
    guard current(), let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else { return }
    func send(_ filter: SCContentFilter, _ size: CGSize, _ id: UInt32, window: Bool) async {
      guard let (width, height) = DesktopPreview.size(size) else { return }
      let config = SCStreamConfiguration()
      config.width = width
      config.height = height
      config.showsCursor = false
      config.ignoreShadowsSingleWindow = true
      guard let picture = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config),
        current(), let packet = DesktopPreview.packet(picture, request: request, window: window, id: id) else { return }
      if current() { channel.send(13, packet) }
    }
    for source in queue.sync(execute: { displays }) {
      guard current() else { return }
      guard let display = content.displays.first(where: { $0.displayID == source.id }) else { continue }
      await send(filter(content, display, nil, preview: true), source.bounds.size, source.id, window: false)
    }
    for window in ScreenView.windows(content).prefix(DesktopPreview.maxWindows) {
      guard current() else { return }
      await send(SCContentFilter(desktopIndependentWindow: window), window.frame.size, window.windowID, window: true)
    }
  }

  /// A person's input, posted.
  func post(_ op: [String: Any]) {
    input.post(op)
  }

  /// The source's size fitted into the view's bounds, never larger, in even pixels (what 4:2:0 encodes).
  func fitted(_ width: Int, _ height: Int) -> (Int, Int) {
    let scale = min(1.0, Double(maxWidth) / Double(width), Double(maxHeight) / Double(height))
    let even = { (v: Double) in max(2, Int(v.rounded()) & ~1) }
    return (even(Double(width) * scale), even(Double(height) * scale))
  }

  /// A part of the display as the station says it (`bounds`' region): x, y, w, h within 0..1, at least a 50th each
  /// way; nil when it says none.
  static func part(_ v: Any?) -> [Double]? {
    guard let r = v as? [String: Any], let x = (r["x"] as? NSNumber)?.doubleValue, let y = (r["y"] as? NSNumber)?.doubleValue,
      let w = (r["w"] as? NSNumber)?.doubleValue, let h = (r["h"] as? NSNumber)?.doubleValue, x.isFinite, y.isFinite, w.isFinite, h.isFinite
    else { return nil }
    let cw = min(1, max(0.02, w)), ch = min(1, max(0.02, h))
    return [min(1 - cw, max(0, x)), min(1 - ch, max(0, y)), cw, ch]
  }

  /// `region` of a picture `width`×`height` in its pixels, on even ones (what 4:2:0 crops at), and that rectangle as
  /// the part of it it is (0..1).
  static func crop(_ region: [Double], _ width: Int, _ height: Int) -> (CGRect, [Double]) {
    let even = { (v: Double) in Double(Int(v.rounded()) & ~1) }
    let x = even(region[0] * Double(width)), y = even(region[1] * Double(height))
    let w = max(2, min(Double(width) - x, even(region[2] * Double(width))))
    let h = max(2, min(Double(height) - y, even(region[3] * Double(height))))
    let r4 = { (v: Double) in (v * 10000).rounded() / 10000 }
    return (CGRect(x: x, y: y, width: w, height: h), [r4(x / Double(width)), r4(y / Double(height)), r4(w / Double(width)), r4(h / Double(height))])
  }

  /// `crop` of `source` (all of it: nil) scaled into a buffer of the view's own `size`: NV12 for the video's encoder,
  /// BGRA for a JPEG or HEVC 4:4:4.
  func transferred(_ source: CVPixelBuffer, crop: CGRect?, to size: (Int, Int)) -> CVPixelBuffer? {
    transferring.lock()
    defer { transferring.unlock() }
    if transfer == nil {
      VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &transfer)
      // NV12 made (a made-up picture's) with the BT.709 matrix the encoder tags; the colours themselves left as they are.
      // (BGRA for a JPEG, and for HEVC 4:4:4, which ignores the matrix; set unconditionally in case a session falls back to 4:2:0.)
      if let transfer, !jpeg {
        VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_DestinationYCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_709_2)
      }
    }
    let format = jpeg || transferFull ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    if pool == nil || poolSize != size || poolFormat != format {
      let attributes: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: format,
        kCVPixelBufferWidthKey: size.0,
        kCVPixelBufferHeightKey: size.1,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any],
      ]
      pool = nil
      CVPixelBufferPoolCreate(nil, nil, attributes as CFDictionary, &pool)
      poolSize = size
      poolFormat = format
    }
    guard let transfer, let pool else { return nil }
    var made: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &made) == kCVReturnSuccess, let picture = made else { return nil }
    // A part: the source's clean aperture (its centre's offset from the picture's, in pixels: right and down) scaled
    // to the whole of ours, the attachment taken off again (the buffer is the capture's, used for its next picture).
    if let crop {
      let w = Double(CVPixelBufferGetWidth(source)), h = Double(CVPixelBufferGetHeight(source))
      let aperture: [CFString: Any] = [
        kCVImageBufferCleanApertureWidthKey: crop.width,
        kCVImageBufferCleanApertureHeightKey: crop.height,
        kCVImageBufferCleanApertureHorizontalOffsetKey: crop.midX - w / 2,
        kCVImageBufferCleanApertureVerticalOffsetKey: crop.midY - h / 2,
      ]
      CVBufferSetAttachment(source, kCVImageBufferCleanApertureKey, aperture as CFDictionary, .shouldNotPropagate)
      VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_ScalingMode, value: kVTScalingMode_CropSourceToCleanAperture)
    } else {
      VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_ScalingMode, value: kVTScalingMode_Normal)
    }
    defer { if crop != nil { CVBufferRemoveAttachment(source, kCVImageBufferCleanApertureKey) } }
    guard VTPixelTransferSessionTransferImage(transfer, from: source, to: picture) == noErr else { return nil }
    return picture
  }

  typealias Framing = (size: (Int, Int), part: [Double]?, crop: CGRect?)

  /// The output size, the part it shows and the crop still needed on the captured picture.
  func framing(_ picture: CVPixelBuffer) -> Framing {
    let width = CVPixelBufferGetWidth(picture), height = CVPixelBufferGetHeight(picture)
    guard let region else { return ((width, height), nil, nil) }
    let (dw, dh) = displayPixels()
    let (rect, part) = ScreenView.crop(region, width, height)
    return (fitted(Int(part[2] * Double(dw)), Int(part[3] * Double(dh))), part, rect)
  }

  private func framed(_ picture: CVPixelBuffer, _ frame: Framing) -> CVPixelBuffer? {
    guard let crop = frame.crop else { return picture }
    return transferred(picture, crop: crop, to: frame.size)
  }

  /// What the picture shows, in its pixels: the display's, or the window's shown alone (its points at the display's
  /// scale).
  func displayPixels(info: (CGDirectDisplayID) -> [String: Any] = Status.display) -> (Int, Int) {
    let (id, frame) = areaLock.withLock { (selectedDisplay, windowFrame) }
    let display = info(id)
    let (dw, dh) = (display["width"] as! Int, display["height"] as! Int)
    guard let frame else { return (dw, dh) }
    let points = displayBounds(id)
    let scale = points.width > 0 ? Double(dw) / Double(points.width) : 1
    return (max(2, Int((Double(frame.width) * scale).rounded())), max(2, Int((Double(frame.height) * scale).rounded())))
  }

  /// The display's capture size for the bounds and the part asked for: fitted whole; with a part, the whole display
  /// at as many pixels as that part fitted needs (its own at most).
  func captureSize() -> (Int, Int) {
    let (dw, dh) = displayPixels()
    guard let region else { return fitted(dw, dh) }
    let (rw, _) = fitted(Int(region[2] * Double(dw)), Int(region[3] * Double(dh)))
    let scale = min(1.0, Double(rw) / (region[2] * Double(dw)))
    let even = { (v: Double) in max(2, Int(v.rounded()) & ~1) }
    return (even(Double(dw) * scale), even(Double(dh) * scale))
  }

  // MARK: capture

  func start() {
    let display = Status.display(displayID)
    if VirtualDisplays.shared.owns(displayID) {
      VirtualDisplays.shared.opened()
      onDisplayOfItsOwn = true
    }
    if let mode = synthetic {
      let (width, height) = fitted(display["width"] as! Int, display["height"] as! Int)
      startSynthetic(width, height, moving: mode != "still")
      return
    }
    // (counted before the view says it opened: a curtain asked as soon as it has is never refused for no view)
    counted = true
    if Thread.isMainThread { Curtain.shared.opened() } else { DispatchQueue.main.sync { Curtain.shared.opened() } }
    wake()
    let started = DispatchSemaphore(value: 0)
    Task {
      defer { started.signal() }
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let shown = content.displays.first(where: { $0.displayID == displayID }) ?? content.displays.first else {
          channel.sendJSON(1, ["error": "no display to capture", "code": "display"])
          return
        }
        // the window asked for alone (its size then), else the display
        let window = ScreenView.windows(content).first { $0.windowID == windowID }
        let filter = self.filter(content, shown, window)
        displays = await DesktopDisplay.available(content.displays)
        select(shown.displayID, window: window?.windowID, frame: window?.frame, on: displays)
        windowsSaid = ScreenView.said(ScreenView.windows(content), on: displays)
        let (width, height) = captureSize()
        let configuration = SCStreamConfiguration()
        configuration.width = width
        configuration.height = height
        // (whole-chroma for 4:4:4: ScreenCaptureKit makes no 4:4:4 YCbCr, the encoder takes BGRA as it is)
        configuration.pixelFormat = chroma444 ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        // The space the stream says it is in (`p3`), not the display's own.
        configuration.colorSpaceName = p3 ? CGColorSpace.displayP3 : CGColorSpace.sRGB
        configuration.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        configuration.queueDepth = 5
        // In a JPEG (an agent's view: the pointer is part of what it sees); a video's pointer goes as message 6.
        configuration.showsCursor = jpeg
        // The system output, as Windows' loopback has it: every app's sound but this one's, never the microphone.
        if audio {
          configuration.capturesAudio = true
          configuration.excludesCurrentProcessAudio = true
          configuration.sampleRate = SystemAudio.rate
          configuration.channelCount = SystemAudio.channels
          if #available(macOS 15.0, *) { configuration.captureMicrophone = false }
        }
        let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        var sound: SystemAudio?
        if audio {
          let made = SystemAudio(channel: channel, opus: opus)
          do {
            try stream.addStreamOutput(made, type: .audio, sampleHandlerQueue: made.queue)
            sound = made
          } catch {
            // The picture without it: the info says no audio, and the station pulls none.
            channel.sendJSON(4, ["audio": error.localizedDescription])
          }
        }
        try await stream.startCapture()
        queue.sync {
          self.stream = stream
          self.configuration = configuration
          self.sound = sound
          self.opened(width, height)
          if !self.jpeg {
            self.followCursor()
            let watch = self.pointerLock
            DispatchQueue.main.async { watch.begin() }
          }
          self.followWindows()
          // (the curtain came up between the capture's listing and now: framed again without this helper)
          if (Curtain.shared.host as? MacCurtainHost)?.covering == true, !self.areaLock.withLock({ self.excludedSelf }), self.shownWindow().0 == nil {
            self.pick(.reframe)
          }
        }
        followDisplay()
      } catch {
        channel.sendJSON(1, ["error": error.localizedDescription, "code": "capture", "capture": CGPreflightScreenCaptureAccess()])
      }
    }
    started.wait()
  }

  func opened(_ width: Int, _ height: Int) {
    if jpeg {
      encoder = "JPEG, quality 0.8"
      codec = "jpeg"
      channel.sendJSON(1, info(width, height))
      channel.sendJSON(4, input.pads.statusEvent)
      sound?.said()
      return pump()
    }
    if !makeSession(width, height) {
      channel.sendJSON(1, ["error": "no H.264 encoder", "code": "encoder"])
      return
    }
    channel.sendJSON(1, info(width, height))
    channel.sendJSON(4, input.pads.statusEvent)
    sound?.said()
    pump()
  }

  /// What the view's first message says it is.
  func info(_ width: Int, _ height: Int) -> [String: Any] {
    var said: [String: Any] = ["width": width, "height": height, "encoder": encoder, "codec": codec, "regions": true, "windows": windowsSaid]
    if sound != nil { said["audio"] = true }
    if let windowID { said["window"] = Int(windowID) }
    if !displays.isEmpty {
      said["displays"] = displays.map(\.info)
      said["displayId"] = Int(displayID)
    }
    return said
  }

  func stop() {
    input.markStopping()
    let (needCurtain, needVirtualDisplay, needRelease) = stopLock.withLock {
      let c = counted
      let v = onDisplayOfItsOwn
      let r = !releaseScheduled
      counted = false
      onDisplayOfItsOwn = false
      releaseScheduled = true
      return (c, v, r)
    }
    if needRelease {
      // (before `queue`: a callback under way waits for nothing of it)
      if following {
        CGDisplayRemoveReconfigurationCallback(displayChanged, Unmanaged.passUnretained(self).toOpaque())
        following = false
      }
      sound?.end()
      pointerLock.end()
      microphone.end()
    }
    if needCurtain {
      ScreenView.unframedLock.lock()
      ScreenView.unframed[ObjectIdentifier(self)] = nil
      ScreenView.unframedLock.unlock()
    }
    let finishTeardown: () -> Void = { [self] in
      if needCurtain { self.endCurtain() }
      if needVirtualDisplay { self.endVirtualDisplay() }
    }
    if needRelease {
      // (what its input and controllers hold let go of, after the input before it, before the curtain or display goes)
      let releaseLock = NSLock()
      var releaseDone = false
      var teardownDeferred = false
      let released = DispatchSemaphore(value: 0)
      input.queue.async { [self] in
        self.input.releaseAll()
        let runTeardown = releaseLock.withLock {
          releaseDone = true
          return teardownDeferred
        }
        released.signal()
        if runTeardown { finishTeardown() }
      }
      let runSyncTeardown: Bool
      if Thread.isMainThread {
        runSyncTeardown = releaseLock.withLock {
          if releaseDone { return true }
          teardownDeferred = true
          return false
        }
      } else {
        let waited = waitForRelease(released, releaseWaitTimeout)
        runSyncTeardown = releaseLock.withLock {
          if waited == .success || releaseDone { return true }
          teardownDeferred = true
          input.markAborted()
          return false
        }
      }
      if runSyncTeardown { finishTeardown() }
    } else if needCurtain || needVirtualDisplay {
      finishTeardown()
    }
    queue.sync {
      ended = true
      timer?.cancel()
      timer = nil
      cursorTimer?.cancel()
      cursorTimer = nil
      windowsTimer?.cancel()
      windowsTimer = nil
      if let session { VTCompressionSessionInvalidate(session) }
      session = nil
      latest = nil
    }
    if let stream {
      let done = DispatchSemaphore(value: 0)
      stream.stopCapture { _ in done.signal() }
      _ = done.wait(timeout: .now() + 2)
    }
    if awake != 0 {
      IOPMAssertionRelease(awake)
      awake = 0
    }
  }

  /// The display woken (as a person touching the Mac does) and kept on until the view ends: a display asleep is
  /// captured black.
  func wake() {
    let reason = "A \(Product.name) view of this screen is open" as CFString
    var activity: IOPMAssertionID = 0
    IOPMAssertionDeclareUserActivity(reason, kIOPMUserActiveLocal, &activity)
    IOPMAssertionCreateWithName(kIOPMAssertPreventUserIdleDisplaySleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), reason, &awake)
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, let buffer = CMSampleBufferGetImageBuffer(sample) else { return }
    // Only a picture that is new: an idle one says the screen did not change.
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
      let raw = attachments.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw), status != .complete
    {
      return
    }
    let pts = CMSampleBufferGetPresentationTimeStamp(sample)
    took(buffer, pts.isValid ? Int64(CMTimeGetSeconds(pts) * 1_000_000) : now())
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    channel.sendJSON(4, ["stopped": error.localizedDescription])
    channel.end()
  }

  /// A new picture: kept as the latest, encoded once one is wanted.
  func took(_ buffer: CVPixelBuffer, _ at: Int64) {
    if ended { return }
    latest = buffer
    latestAt = at
    fresh = true
    still = false
    pump()
  }

  func startSynthetic(_ width: Int, _ height: Int, moving: Bool) {
    // Its sound made up too, where asked: a tone through the same packets and encoder as the Mac's own.
    if audio {
      let made = SystemAudio(channel: channel, opus: opus)
      made.tone(now: now)
      sound = made
    }
    queue.sync {
      self.opened(width, height)
      self.took(self.picture(width, height), self.now())
      guard moving else { return }
      let timer = DispatchSource.makeTimerSource(queue: self.queue)
      timer.schedule(deadline: .now(), repeating: .nanoseconds(1_000_000_000 / fps))
      self.syntheticSize = (width, height)
      timer.setEventHandler { self.took(self.picture(self.syntheticSize.0, self.syntheticSize.1), self.now()) }
      timer.resume()
      self.timer = timer
    }
  }

  func now() -> Int64 { Int64(DispatchTime.now().uptimeNanoseconds / 1000) }

  /// A made-up picture: text-like stripes that scroll (as a page does) and a box that moves, each tick.
  func picture(_ width: Int, _ height: Int) -> CVPixelBuffer {
    var made: CVPixelBuffer?
    let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
    CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, attributes, &made)
    let buffer = made!
    CVPixelBufferLockBaseAddress(buffer, [])
    let context = CGContext(
      data: CVPixelBufferGetBaseAddress(buffer), width: width, height: height, bitsPerComponent: 8,
      bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
    context.setFillColor(CGColor(red: 0.95, green: 0.95, blue: 0.93, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let rows = height / 24 + 1
    for row in 0..<rows {
      let line = row + tick
      context.setFillColor(CGColor(red: 0.2, green: 0.2, blue: 0.25, alpha: 1))
      let length = Double((line * 7919) % (width / 2)) + Double(width) / 4
      // Words: dashes of their own lengths along the line.
      var x = 40.0
      var word = line * 31
      while x < 40 + length {
        let w = Double(20 + (word * 37) % 90)
        context.fill(CGRect(x: x, y: Double(height - 24 - row * 24 + (tick * 6) % 24), width: min(w, 40 + length - x), height: 10))
        x += w + 12
        word += 1
      }
    }
    context.setFillColor(CGColor(red: 0.85, green: 0.3, blue: 0.2, alpha: 1))
    let side = Double(height) / 5
    let x = Double((tick * 8) % max(1, width - Int(side)))
    context.fill(CGRect(x: x, y: Double(height) / 2 - side / 2, width: side, height: side))
    tick += 1
    CVPixelBufferUnlockBaseAddress(buffer, [])
    return buffer
  }

  // MARK: encoding

  /// HEVC Main 4:4:4 (Range Extensions, 8 bits): VideoToolbox names no constant of it in its headers, the encoder of an
  /// Apple silicon Mac takes it by this name where it encodes it (one that does not refuses it: Main then).
  static let hevcMain444 = "HEVC_Main444_AutoLevel" as CFString

  /// Reports whether an HEVC decoder configuration record (`hvcC`) declares 4:4:4 chroma (`chroma_format_idc == 3`).
  static func isHevc444Config(_ hvcc: Data) -> Bool {
    hvcc.count > 16 && (hvcc[hvcc.startIndex + 16] & 0x03) == 3
  }

  /// The profiles a session of `kind` asks for, best first (the first the encoder takes is kept); `full`: 4:4:4 first.
  static func profiles(_ kind: String, full: Bool = false) -> [CFString] {
    if kind == "h265" { return (full ? [hevcMain444] : []) + [kVTProfileLevel_HEVC_Main_AutoLevel] }
    return [
      kVTProfileLevel_H264_High_AutoLevel, kVTProfileLevel_H264_ConstrainedHigh_AutoLevel, kVTProfileLevel_H264_Main_AutoLevel,
      kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel, kVTProfileLevel_H264_Baseline_AutoLevel,
    ]
  }

  func makeSession(_ width: Int, _ height: Int) -> Bool {
    if let session { VTCompressionSessionInvalidate(session) }
    session = nil
    // Hardware with low-latency rate control first (frames come out as they go in), then hardware, then any; H.265
    // (asked for) on the hardware only, H.264 where it is not had (a codec's settings once it is kept: one size's
    // session made anew keeps the codec it had).
    let lowLatency: [CFString: Any] = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true, kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true]
    let hardware: [CFString: Any] = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true]
    let lockedCodec: String? = encoder.isEmpty ? nil : codec
    let h265 = hevc && (lockedCodec == nil || lockedCodec == "h265")
    // Once 4:4:4 falls back to 4:2:0, keep 4:2:0 for subsequent resizes of this view, matching the h265 latch above.
    let try444 = h265 && chroma444 && (encoder.isEmpty || full)
    let preferAve = ScreenView.prefersAvePath(width: width, height: height, fps: fps)
    // hevc.rtvc returns noErr for HEVC_Main444_AutoLevel when imageBufferAttributes is nil yet silently outputs 4:2:0;
    // explicit 444v imageBufferAttributes is required for true 4:4:4 output.
    let fullAttrs: [CFString: Any] = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_444YpCbCr8BiPlanarVideoRange]
    let tries = ScreenView.encoderAttempts(h265: h265, try444: try444, preferAve: preferAve, lockedCodec: lockedCodec)
    for attempt in tries {
      let kind = attempt.kind
      let name = attempt.name
      let specification: [CFString: Any] = attempt.lowLatency ? lowLatency : (attempt.hardware ? hardware : [:])
      let sourceAttributes: [CFString: Any]? = attempt.full444 ? fullAttrs : nil
      var made: VTCompressionSession?
      let status = VTCompressionSessionCreate(
        allocator: nil, width: Int32(width), height: Int32(height), codecType: kind == "h265" ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
        encoderSpecification: specification as CFDictionary, imageBufferAttributes: sourceAttributes as CFDictionary?, compressedDataAllocator: nil,
        outputCallback: nil, refcon: nil, compressionSessionOut: &made)
      guard status == noErr, let made else { continue }
      let set = { (key: CFString, value: Any) in VTSessionSetProperty(made, key: key, value: value as CFTypeRef) }
      _ = set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue!)
      _ = set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse!)
      // Each picture out before the next goes in (an encoder that takes no such setting keeps its own).
      _ = set(kVTCompressionPropertyKey_MaxFrameDelayCount, 0)
      // H.264: High first (CABAC and 8×8 transforms: small text finer at the same rate), still with no frames
      // reordered (no B-frames, above); Constrained High where the low-latency encoder takes only that; then Main, then
      // Baseline (constrained where the system has it). H.265: Main 4:4:4 when sourceAttributes asks for it, else Main.
      var profile = "default"
      let profiles = ScreenView.profiles(kind, full: sourceAttributes != nil)
      for p in profiles
      where set(kVTCompressionPropertyKey_ProfileLevel, p) == noErr {
        profile = p as String
        break
      }
      if sourceAttributes != nil && profile != ScreenView.hevcMain444 as String {
        VTCompressionSessionInvalidate(made)
        continue
      }
      let rate = bitrate ?? max(1_000_000, width * height * 3)
      let relaxedVBV = preferAve && !attempt.lowLatency && attempt.hardware
      ScreenView.setRate(made, rate, relaxedVBV: relaxedVBV)
      // Cap frame QP adaptively by pixel density (bpp) so high/medium links avoid mosaic while narrow links stay within budget.
      _ = set(kVTCompressionPropertyKey_MaxAllowedFrameQP, ScreenView.maxQP(for: rate, width: width, height: height))
      // As many a second as asked (at 120 set for 60, each picture was sized for 60 and twice the rate went).
      _ = set(kVTCompressionPropertyKey_ExpectedFrameRate, fps)
      // Explicit large GOP (~1h / 999999 frames): on Apple Silicon VideoToolbox, leaving these unset or 0
      // falls back to a 0.5-2s automatic IDR interval (8-30 IDR spikes in 15s); explicit large values yield
      // true on-demand keyframes (only on start, config change, or explicit request).
      _ = set(kVTCompressionPropertyKey_MaxKeyFrameInterval, 999_999)
      _ = set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 3600)
      // The pictures' colours in the stream's VUI (as each picture is tagged: `colors`).
      for (key, value) in colors { _ = set(key, value) }
      if VTCompressionSessionPrepareToEncodeFrames(made) != noErr {
        VTCompressionSessionInvalidate(made)
        continue
      }
      finer = false
      session = made
      size = (width, height)
      sessionLowLatency = attempt.lowLatency
      sessionHardware = attempt.hardware
      sessionPreferAve = preferAve
      sessionRelaxedVBV = relaxedVBV
      codec = kind
      full = profile == ScreenView.hevcMain444 as String
      encoder = "\(name), \(profile)\(full ? ", 4:4:4" : ""), \(rate) bps"
      return true
    }
    return false
  }

  private func failEncoder(_ reason: String) {
    ended = true
    channel.sendJSON(4, ["stopped": reason])
    channel.end()
  }

  /// Encodes the latest picture when one is wanted and it is new (or a key frame was asked for).
  func pump() {
    if jpeg { return pumpJPEG() }
    guard !ended, wanted > 0, inFlight < maxInFlight, fresh, let source = latest else { return }
    guard var current = session else {
      if inFlight == 0 && !encoder.isEmpty {
        failEncoder("encoder session unavailable for \(codec)")
      }
      return
    }
    let frame = framing(source)
    if frame.size != size || ScreenView.prefersAvePath(width: frame.size.0, height: frame.size.1, fps: fps) != sessionPreferAve {
      // Drain the old encoder before copying pixels. Its replacement selects the format and encoder path for the frame.
      guard inFlight == 0 else { return }
      guard makeSession(frame.size.0, frame.size.1), let replacement = session else {
        failEncoder("failed to recreate \(codec) encoder for \(frame.size.0)x\(frame.size.1)")
        return
      }
      current = replacement
      forceKey = true
    }
    // Another part of the display: from a key frame (the client's config says the part).
    let part = frame.part
    let key = forceKey || part != pushedRegion
    let wantFiner = key && still && (bitrate ?? 0) >= stillFrom
    // Wait for in-flight frames to drain before toggling QP/rate settings on the session.
    if wantFiner != finer && inFlight > 0 { return }
    guard let picture = framed(source, frame) else { return }
    pushedRegion = part
    wanted -= 1
    inFlight += 1
    fresh = false
    forceKey = false
    setFiner(wantFiner, current)
    still = false
    let prevTs = lastTs
    let ts = max(prevTs + 1, latestAt)
    lastTs = ts
    // Clamp VFR frame duration to [1/fps, 2/fps] so idle gaps never fool VideoToolbox's rate controller into a burst.
    let nominalUs = Int64(max(1, 1_000_000 / max(1, fps)))
    let durUs = prevTs > 0 ? min(nominalUs * 2, max(nominalUs, ts - prevTs)) : nominalUs
    let duration = CMTime(value: durUs, timescale: 1_000_000)
    let properties = key ? [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue!] as CFDictionary : nil
    // The encoder writes the VUI from the picture's own tags over the session's: each the same (a part scaled is
    // tagged BT.709's transfer by the transfer session, the colours left as they are).
    for (key, value) in colorTags { CVBufferSetAttachment(picture, key, value, .shouldPropagate) }
    let status = VTCompressionSessionEncodeFrame(
      current, imageBuffer: picture, presentationTimeStamp: CMTime(value: ts, timescale: 1_000_000), duration: duration,
      frameProperties: properties, infoFlagsOut: nil
    ) { status, _, sample in
      self.queue.async { self.encoded(status, sample, ts, key, part) }
    }
    if status != noErr {
      inFlight = max(0, inFlight - 1)
      wanted += 1
      forceKey = forceKey || key
    }
  }

  func encoded(_ status: OSStatus, _ sample: CMSampleBuffer?, _ ts: Int64, _ asked: Bool, _ part: [Double]?) {
    inFlight = max(0, inFlight - 1)
    if ended { return }
    guard status == noErr, let sample, let block = CMSampleBufferGetDataBuffer(sample) else {
      // Dropped: still owed, and from a key frame if one was asked for (as the part it showed was not said).
      wanted += 1
      forceKey = forceKey || asked
      pushedRegion = toldRegion
      fresh = latest != nil
      return pump()
    }
    tell(part)
    if let format = CMSampleBufferGetFormatDescription(sample),
      let atoms = CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any],
      let avcC = atoms[codec == "h265" ? "hvcC" : "avcC"] as? Data
    {
      if full && codec == "h265" && !ScreenView.isHevc444Config(avcC) {
        full = false
      }
      if avcC != lastConfig {
        lastConfig = avcC
        let dimensions = CMVideoFormatDescriptionGetDimensions(format)
        var config = Data()
        var w = UInt32(dimensions.width).bigEndian, h = UInt32(dimensions.height).bigEndian
        config.append(Data(bytes: &w, count: 4))
        config.append(Data(bytes: &h, count: 4))
        config.append(avcC)
        channel.send(2, config)
      }
    }
    var key = true
    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]],
      let notSync = attachments.first?[kCMSampleAttachmentKey_NotSync] as? Bool
    {
      key = !notSync
    }
    let length = CMBlockBufferGetDataLength(block)
    var payload = Data(count: 9 + length)
    payload[0] = key ? 1 : 0
    var be = UInt64(ts).bigEndian
    payload.replaceSubrange(1..<9, with: Data(bytes: &be, count: 8))
    payload.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) in
      _ = CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: raw.baseAddress! + 9)
    }
    channel.send(3, payload)
    pump()
  }

  /// The part of the display the frame about to go shows (message 7), when it is another than the last one's.
  func tell(_ part: [Double]?) {
    if part == toldRegion { return }
    toldRegion = part
    if let part {
      channel.sendJSON(7, ["region": ["x": part[0], "y": part[1], "w": part[2], "h": part[3]]])
    } else {
      channel.sendJSON(7, ["region": NSNull()])
    }
  }

  /// The latest picture as one JPEG, when one is wanted and it is new (or a key frame was asked for: every one is).
  func pumpJPEG() {
    guard !ended, wanted > 0, fresh, let source = latest else { return }
    let frame = framing(source)
    guard let picture = framed(source, frame) else { return }
    tell(frame.part)
    wanted -= 1
    fresh = false
    forceKey = false
    if frame.size != size {
      size = frame.size
      var config = Data()
      var w = UInt32(size.0).bigEndian, h = UInt32(size.1).bigEndian
      config.append(Data(bytes: &w, count: 4))
      config.append(Data(bytes: &h, count: 4))
      channel.send(2, config)
    }
    let quality = CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String)
    guard let data = images.jpegRepresentation(of: CIImage(cvPixelBuffer: picture), colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!, options: [quality: 0.8]) else {
      wanted += 1
      return
    }
    let ts = max(lastTs + 1, latestAt)
    lastTs = ts
    var payload = Data([1])
    var be = UInt64(ts).bigEndian
    payload.append(Data(bytes: &be, count: 8))
    payload.append(data)
    channel.send(3, payload)
    pumpJPEG()
  }

  // MARK: asks

  func next() {
    queue.async {
      self.wanted += 1
      self.pump()
    }
  }

  /// The pointer said (message 6) as it moves or changes shape, while the view lasts: where it is on the display (0..1),
  /// and its shape as CSS names it (the standard cursors; an app's own "custom:<id>", its picture said first as message
  /// 11 once a connection; any other "default"). A shape is looked at 10 times a second.
  func followCursor() {
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now(), repeating: .milliseconds(16))
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      MainActor.assumeIsolated {
        guard let at = CGEvent(source: nil)?.location else { return }
        let b = self.area()
        guard b.width > 0, b.height > 0 else { return }
        if self.cursorTicks % 6 == 0 { (self.cursorShape, self.cursorImage) = CursorShapes.shape(of: NSCursor.currentSystem) }
        self.cursorTicks += 1
        let x = min(1, max(0, (at.x - b.minX) / b.width)), y = min(1, max(0, (at.y - b.minY) / b.height))
        let said: [String: Any] = ["x": (x * 10000).rounded() / 10000, "y": (y * 10000).rounded() / 10000, "shape": self.cursorShape]
        if NSDictionary(dictionary: said).isEqual(to: self.cursorSaid) { return }
        self.cursorSaid = said
        if let custom = self.cursorImage, !self.sentCursorImages.contains(custom.id) {
          if self.sentCursorImages.count >= CursorShapes.most { self.sentCursorImages.removeAll() }
          self.sentCursorImages.insert(custom.id)
          self.channel.send(11, custom.payload)
        }
        self.channel.sendJSON(6, said)
      }
    }
    timer.resume()
    cursorTimer = timer
  }

  /// ScreenCaptureKit changes filters asynchronously. Keep at most the latest pick and a display refresh
  /// pending so a slow switch cannot overtake a later one.
  func pick(_ pick: DesktopPick) {
    guard synthetic == nil else { return }
    queue.async {
      guard !self.ended else { return }
      switch pick {
      case .refresh: self.refreshPending = true
      case .reframe: self.reframePending = true
      default: self.pendingPick = pick
      }
      self.nextPick()
    }
  }

  private func nextPick() {
    dispatchPrecondition(condition: .onQueue(queue))
    guard !ended, !switching, let stream else { return }
    let pick: DesktopPick
    if reframePending {
      reframePending = false
      pick = .reframe
    } else if refreshPending {
      refreshPending = false
      pick = .refresh
    } else if let pending = pendingPick {
      pendingPick = nil
      pick = pending
    } else { return }
    switching = true
    Task {
      defer {
        queue.sync {
          switching = false
          nextPick()
        }
      }
      guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else { return }
      let current = displayID
      var target = current
      var window: SCWindow?
      switch pick {
      case .reframe:
        guard shownWindow().0 == nil, !areaLock.withLock({ excludedSelf }) else { return }
      case .display(let id):
        guard queue.sync(execute: { displays.contains { $0.id == id } }) else { return }
        target = id
      case .window(let id):
        window = ScreenView.windows(content).first { $0.windowID == id }
      case .refresh:
        let available = await DesktopDisplay.available(content.displays)
        guard let next = DesktopDisplay.resolve(current, in: available) else { return }
        queue.sync {
          self.displays = available
          self.windowsSeen = nil
        }
        if next == current || shownWindow().0 != nil {
          areaLock.withLock { selectedDisplay = next }
          channel.sendJSON(4, ["displays": available.map(\.info), "displayId": Int(next)])
          return
        }
        target = next
      }
      guard let display = content.displays.first(where: { $0.displayID == target }),
        !queue.sync(execute: { ended }) else { return }
      let filter = self.filter(content, display, window)
      if case .reframe = pick, !areaLock.withLock({ excludedSelf }) {
        FileHandle.standardError.write(Data("stillfail-helper: the capture still lists no window of the helper's\n".utf8))
        return
      }
      do {
        try await stream.updateContentFilter(filter)
      } catch {
        channel.sendJSON(4, ["window": error.localizedDescription])
        return
      }
      if case .reframe = pick { return }
      let now = window?.windowID
      queue.sync {
        guard !ended else { return }
        select(target, window: now, frame: window?.frame, on: displays)
        forceKey = true
        region = nil
        bounds(maxWidth, maxHeight, region: nil)
        channel.sendJSON(4, ["displays": displays.map(\.info), "displayId": Int(displayID),
                             "window": now.map { Int($0) as Any } ?? NSNull()])
      }
      if let pid = window?.owningApplication?.processID, Status.inputAllowed() {
        DispatchQueue.main.async { _ = NSRunningApplication(processIdentifier: pid)?.activate() }
      }
    }
  }

  /// The windows looked at each second while the view lasts (macOS tells nothing of them coming, going or moving): said
  /// as they change (message 4 `windows`); the one shown alone followed where it moves or is resized (its capture's
  /// size with it), the whole display again where it closed. Each look is Core Graphics' list of the windows on screen
  /// (`look`: in the process, no WindowServer round trip of ScreenCaptureKit's); ScreenCaptureKit is asked for the
  /// windows said only when a window, app, title or display changed, so a still desktop wakes neither the
  /// WindowServer nor replayd. Called on `queue` (from `start`'s `queue.sync`): a `queue.sync` here again would trap.
  func followWindows() {
    dispatchPrecondition(condition: .onQueue(queue))
    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
    timer.schedule(deadline: .now() + 1, repeating: 1)
    timer.setEventHandler { [weak self] in
      guard let self,
        let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
      else { return }
      let (shown, frame) = self.shownWindow()
      // nil: the view ended (`stop`), its channel closed or closing
      guard let look = self.queue.sync(execute: { () -> WindowsLook? in
        if self.ended { return nil }
        let look = ScreenView.look(infos, own: getpid(), shown: shown, frame: frame, seen: self.windowsSeen, displays: self.displays)
        self.windowsSeen = look.seen
        return look
      }) else { return }
      switch look.shown {
      case .gone:
        if self.shownWindow().0 == shown { self.pick(.window(nil)) }
      case .moved(let now, let resized):
        self.queue.sync {
          guard !self.ended else { return }
          let crossed = self.moved(now, for: shown, on: self.displays)
          if crossed { self.channel.sendJSON(4, ["displayId": Int(self.displayID)]) }
          if resized || crossed { self.bounds(self.maxWidth, self.maxHeight, region: self.region) }
        }
      case .same: break
      }
      guard look.ask else { return }
      Task {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else {
          // asked again at the next look
          self.queue.sync { self.windowsSeen = nil }
          return
        }
        let windows = ScreenView.windows(content)
        let said = self.queue.sync { ScreenView.said(windows, on: self.displays) }
        let changed = self.queue.sync { () -> Bool in
          if self.ended || NSArray(array: said).isEqual(to: self.windowsSaid) { return false }
          self.windowsSaid = said
          return true
        }
        if changed { self.channel.sendJSON(4, ["windows": said]) }
      }
    }
    timer.resume()
    windowsTimer = timer
  }

  /// Refresh the picker when a window appears or disappears, changes app or title, or crosses displays.
  /// Track moves and resizes of the captured window separately so its input coordinates stay correct.
  static func look(_ infos: [[String: Any]], own: pid_t, shown: CGWindowID?, frame: CGRect?, seen: [WindowSeen]?, displays: [DesktopDisplay] = []) -> WindowsLook {
    var now: [WindowSeen] = []
    var shownAt: CGRect?
    for info in infos {
      guard let id = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
        let bounds = info[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
      else { continue }
      if id == shown { shownAt = rect }
      let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
      // As ScreenView.windows picks them (a superset: a window of no app there is here), so nothing said is missed.
      guard (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0, pid != own, rect.width >= 80, rect.height >= 60 else { continue }
      now.append(WindowSeen(
        id: id, pid: pid, displayID: displays.count > 1 ? DesktopDisplay.owner(of: rect, in: displays) : nil,
        title: info[kCGWindowName as String] as? String ?? "", app: info[kCGWindowOwnerName as String] as? String ?? ""))
    }
    now.sort { $0.id < $1.id }
    var step = ShownStep.same
    if shown != nil {
      if let shownAt {
        if shownAt != frame { step = .moved(shownAt, resized: shownAt.size != frame?.size) }
      } else {
        step = .gone
      }
    }
    return WindowsLook(seen: now, ask: now != seen, shown: step)
  }
  /// The pictures from now on fitted into `width`×`height`, of `region` of the display alone (nil: the whole): the
  /// capture asked for the size that takes (its next picture is that size, and the encoder is made anew for it, from a
  /// key frame); another part sent at once, the screen still or not.
  func bounds(_ width: Int, _ height: Int, region: [Double]?) {
    queue.async {
      defer { self.pump() }
      self.maxWidth = max(16, width)
      self.maxHeight = max(16, height)
      if region != self.region {
        self.region = region
        self.forceKey = true
        if self.latest != nil { self.fresh = true }
      }
      let (w, h) = self.captureSize()
      if self.synthetic != nil {
        self.syntheticSize = (w, h)
        return
      }
      guard let stream = self.stream, let configuration = self.configuration else { return }
      if configuration.width == w && configuration.height == h { return }
      configuration.width = w
      configuration.height = h
      stream.updateConfiguration(configuration) { error in
        if let error { self.channel.sendJSON(4, ["bounds": error.localizedDescription]) }
      }
    }
  }

  /// Its display's mode changes followed (a resolution set while it is viewed): `reconfigured` at each.
  func followDisplay() {
    following = CGDisplayRegisterReconfigurationCallback(displayChanged, Unmanaged.passUnretained(self).toOpaque()) == .success
  }

  /// Its display's mode changed: the capture asked for the size that takes now (its pictures from then on that size,
  /// the encoder made anew for them by `pump`, from a key frame with its config), the view going on as it was.
  func reconfigured() {
    queue.async {
      guard !self.ended, let stream = self.stream, let configuration = self.configuration else { return }
      let (w, h) = self.captureSize()
      if configuration.width == w && configuration.height == h { return }
      configuration.width = w
      configuration.height = h
      self.forceKey = true
      stream.updateConfiguration(configuration) { error in
        if let error { self.channel.sendJSON(4, ["display": error.localizedDescription]) }
      }
    }
  }

  /// From the next frame on, about this many bits a second.
  func rate(_ bits: Int) {
    queue.async {
      let clamped = max(100_000, bits)
      self.bitrate = clamped
      if let session = self.session {
        let target = self.finer ? Int(Double(clamped) * ScreenView.finerRateFactor) : clamped
        ScreenView.setRate(session, target, relaxedVBV: self.sessionRelaxedVBV)
        VTSessionSetProperty(
          session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP,
          value: (self.finer ? self.stillQP : ScreenView.maxQP(for: clamped, width: self.size.0, height: self.size.1)) as CFTypeRef)
      }
    }
  }

  /// The pictures from the next on encoded finer (a still one's key frame) or as the moving ones are. Keeps the VBV
  /// bucket intact with an adaptive QP ceiling (`stillQP` vs `maxQP(for:width:height:)`) and at most a gentle `finerRateFactor` bump.
  func setFiner(_ on: Bool, _ session: VTCompressionSession) {
    if on == finer { return }
    finer = on
    let base = bitrate ?? max(1_000_000, size.0 * size.1 * 3)
    VTSessionSetProperty(
      session, key: kVTCompressionPropertyKey_MaxAllowedFrameQP,
      value: (on ? stillQP : ScreenView.maxQP(for: base, width: size.0, height: size.1)) as CFTypeRef)
    if let bitrate {
      ScreenView.setRate(session, on ? Int(Double(bitrate) * ScreenView.finerRateFactor) : bitrate, relaxedVBV: sessionRelaxedVBV)
    }
  }

  /// Tight short-window VBV (`rateWindow` = 0.25s, `ratePeak` = 1.15×) on `rtvc` so a single frame cannot burst 1 s of
  /// budget and starve the next 30 frames into mosaic; relaxed VBV (`aveRateWindow` = 1.0s, `aveRatePeak` = 1.5×) on
  /// high-resolution high-refresh `ave` so tight VBV does not cause ~30% bitrate undershoot.
  static let ratePeak = 1.15
  static let rateWindow = 0.25
  static let minVbvBytes = 64_000.0
  static let aveRatePeak = 1.5
  static let aveRateWindow = 1.0
  static let aveMinVbvBytes = 256_000.0

  static func dataRateLimits(bits: Int, relaxedVBV: Bool) -> (bytes: Double, window: Double) {
    let window = relaxedVBV ? aveRateWindow : rateWindow
    let peak = relaxedVBV ? aveRatePeak : ratePeak
    let floor = relaxedVBV ? aveMinVbvBytes : minVbvBytes
    return (max(Double(bits) / 8.0 * window * peak, floor), window)
  }

  static func setRate(_ session: VTCompressionSession, _ bits: Int, relaxedVBV: Bool = false) {
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bits as CFTypeRef)
    // [bytes, seconds] (an encoder that takes no such limit keeps the average alone).
    let (vbvBytes, window) = dataRateLimits(bits: bits, relaxedVBV: relaxedVBV)
    let limits = [NSNumber(value: vbvBytes), NSNumber(value: window)] as CFArray
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: limits)
  }

  func keyframe() {
    queue.async {
      self.forceKey = true
      // The same picture again, as a key frame, when the screen does not change: encoded finer.
      if self.latest != nil {
        self.still = !self.fresh
        self.fresh = true
      }
      self.pump()
    }
  }
}

/// A display's configuration changed (Core Graphics' callback, `ScreenView.followDisplay`): a mode set on the view's
/// display, once it is done, is the view's to follow.
private func displayChanged(_ display: CGDirectDisplayID, _ flags: CGDisplayChangeSummaryFlags, _ info: UnsafeMutableRawPointer?) {
  guard let info, !flags.contains(.beginConfigurationFlag) else { return }
  let view = Unmanaged<ScreenView>.fromOpaque(info).takeUnretainedValue()
  if flags.contains(.setModeFlag), display == view.displayID { view.reconfigured() }
  if !flags.intersection([.addFlag, .removeFlag, .setModeFlag, .movedFlag, .setMainFlag, .mirrorFlag, .unMirrorFlag, .enabledFlag, .disabledFlag]).isEmpty {
    view.pick(.refresh)
  }
}

/// Moving a window within one display leaves the picker unchanged.
struct WindowSeen: Equatable {
  let id: CGWindowID
  let pid: pid_t
  let displayID: CGDirectDisplayID?
  let title: String
  let app: String
}

/// What became of the window shown alone at a look (`ScreenView.look`).
enum ShownStep: Equatable {
  case same
  /// No longer on screen: the whole display again.
  case gone
  /// At this frame now; `resized`: its size changed too (the capture's with it).
  case moved(CGRect, resized: Bool)
}

/// A look at the windows (`ScreenView.look`): those seen, whether ScreenCaptureKit is asked for the windows said, what
/// became of the one shown alone.
struct WindowsLook: Equatable {
  let seen: [WindowSeen]
  let ask: Bool
  let shown: ShownStep
}

/// The system's standard cursors by the CSS names a client shows them with, told apart by their hot spots and pixels
/// (an NSCursor is made anew each time it is asked for: the same object it never is). Any other (an app's own, one
/// macOS draws itself) is "custom:<id>", its picture said to the client (`Custom`), where it is 1…128 points a side and
/// fits a PNG of 64 KiB; else "default".
@MainActor
enum CursorShapes {
  struct Look: Equatable {
    let hotSpot: NSPoint
    let pixels: Data
  }

  /// A pointer of an app's own: its id (the FNV-1a hash of its pixels, size and hot spot, as 16 lowercase hex digits)
  /// and message 11's payload (its size and hot spot in points, the id, its picture as a PNG).
  struct Custom: Equatable {
    let id: String
    let payload: Data
  }

  /// The most pictures kept here, and said on a connection before it says them again.
  static let most = 64
  static let pngMost = 65536

  static func look(_ cursor: NSCursor) -> Look? {
    guard let image = cursor.image.cgImage(forProposedRect: nil, context: nil, hints: nil), let data = image.dataProvider?.data else { return nil }
    return Look(hotSpot: cursor.hotSpot, pixels: data as Data)
  }

  static let known: [(Look, String)] = [
    (NSCursor.iBeam, "text"), (NSCursor.pointingHand, "pointer"), (NSCursor.resizeLeftRight, "ew-resize"),
    (NSCursor.resizeUpDown, "ns-resize"), (NSCursor.crosshair, "crosshair"), (NSCursor.openHand, "grab"),
    (NSCursor.closedHand, "grabbing"), (NSCursor.operationNotAllowed, "not-allowed"),
    (NSCursor.iBeamCursorForVerticalLayout, "vertical-text"), (NSCursor.arrow, "default"),
  ].compactMap { cursor, name in look(cursor).map { ($0, name) } }

  /// The pictures made, by id: each encoded once, not each time it is looked at.
  static var made: [String: Custom] = [:]

  static func shape(of cursor: NSCursor?) -> (String, Custom?) {
    guard let cursor, let image = cursor.image.cgImage(forProposedRect: nil, context: nil, hints: nil), let data = image.dataProvider?.data else { return ("default", nil) }
    let seen = Look(hotSpot: cursor.hotSpot, pixels: data as Data)
    if let name = known.first(where: { $0.0 == seen })?.1 { return (name, nil) }
    guard let custom = custom(cursor, image: image, pixels: seen.pixels) else { return ("default", nil) }
    return ("custom:\(custom.id)", custom)
  }

  static func custom(_ cursor: NSCursor, image: CGImage, pixels: Data) -> Custom? {
    let size = cursor.image.size
    let w = Int(size.width.rounded()), h = Int(size.height.rounded())
    guard (1...128).contains(w), (1...128).contains(h) else { return nil }
    let hx = min(w, max(0, Int(cursor.hotSpot.x.rounded()))), hy = min(h, max(0, Int(cursor.hotSpot.y.rounded())))
    let head = [UInt8(w), UInt8(h), UInt8(hx), UInt8(hy)]
    let id = String(format: "%016llx", fnv1a(pixels + Data(head)))
    if let made = made[id] { return made }
    let png = NSMutableData()
    guard let out = CGImageDestinationCreateWithData(png as CFMutableData, "public.png" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(out, image, nil)
    guard CGImageDestinationFinalize(out), png.length >= 1, png.length <= pngMost else { return nil }
    let custom = Custom(id: id, payload: Data(head) + Data(id.utf8) + (png as Data))
    if made.count >= most { made.removeAll() }
    made[id] = custom
    return custom
  }

  /// 64-bit FNV-1a.
  static func fnv1a(_ data: Data) -> UInt64 {
    var hash: UInt64 = 0xcbf2_9ce4_8422_2325
    for byte in data {
      hash ^= UInt64(byte)
      hash = hash &* 0x0000_0100_0000_01b3
    }
    return hash
  }
}
