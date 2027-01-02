// An agent's simulator picture (`codec: "jpeg"` with `fences: true`, SimulatorView.swift): each ask (message 1) is answered with the
// device's framebuffer as it is once the ask is taken, sampled then (FrameCapture `sampleNow`), one picture an ask, in
// the order asked. Never what was kept from before the ask (`latest`, still new to ScreenView's pump while nobody asked)
// nor a picture still on its way from the capture's queue: those reach `took`, which sends nothing while no ask is
// owed (`wanted` is raised only with the sample that answers it). A picture that cannot be had now (no live surface, a
// turn that does not settle, an encoder that fails) is never answered with an older one: the view says why (message 4
// `{error, code: "picture"}`) and ends, and its client opens another. A key frame asked (message 2) changes nothing
// here: every JPEG is whole. The info says `freshKeyframe: true`, which a client reads before it keeps a view for
// pictures asked later. Video views and a person's JPEG preview (no fences) are as ScreenView's.
import CoreVideo
import Foundation
import SimNative

/// A sampled picture handed from the capture's queue: scaled into a buffer of the view's own, the part it shows, and the
/// device's screen size it was read at.
final class SimulatorSample: @unchecked Sendable {
  private let lock = NSLock()
  private var got: (CVPixelBuffer, [Double]?, (Int, Int))?

  func keep(_ value: (CVPixelBuffer, [Double]?, (Int, Int))) {
    lock.withLock { got = value }
  }

  var value: (CVPixelBuffer, [Double]?, (Int, Int))? { lock.withLock { got } }
}

extension SimulatorView {
  /// How long a sample waits for a turn to settle (settleTurn holds the picture at most about 3 s).
  static let freshHeldWaits = 40

  /// The framebuffer now, scaled as the view's pictures are; nil where it cannot be had now.
  func sampleFramebuffer() async -> (CVPixelBuffer, [Double]?, (Int, Int))? {
    // (while it turns its picture is held: the sample is of the device once it stands, as the held one would be)
    for _ in 0..<Self.freshHeldWaits where isHeld() {
      try? await Task.sleep(for: .milliseconds(100))
      if Task.isCancelled { return nil }
    }
    if isHeld() { return nil }
    let box = SimulatorSample()
    let had = await capture.sampleNow { [weak self] buffer in
      guard let self, let got = self.scaled(buffer) else { return false }
      box.keep((got.0, got.1, (CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer))))
      return true
    }
    return had ? box.value : nil
  }

  func isHeld() -> Bool {
    scaling.lock()
    defer { scaling.unlock() }
    return held
  }

  /// An ask taken, on `queue`: sampled for at once unless an earlier one's sample is under way (it asks again for the
  /// next as it is answered).
  func askFresh() {
    if ended { return }
    freshAsks += 1
    if freshAsks == 1 { sampleForAsk() }
  }

  /// On `queue`: a sample for the oldest ask not answered, off it (the capture's actor), answered back on it.
  func sampleForAsk() {
    background { [weak self] in
      guard let self else { return }
      let got = await self.freshSample()
      self.queue.async { self.answerAsk(got) }
    }
  }

  /// On `queue`: the oldest ask answered with `got` alone, or the view ended where there is none.
  func answerAsk(_ got: (CVPixelBuffer, [Double]?, (Int, Int))?) {
    // (a view stopped meanwhile answers nothing more, and sends no picture it kept)
    guard !ended, freshAsks > 0 else {
      freshDone?()
      return
    }
    guard let got else { return failFresh("the simulator's screen could not be read now") }
    freshAsks -= 1
    screen = got.2
    latestPart = got.1
    latest = got.0
    latestAt = now()
    fresh = true
    still = false
    wanted += 1
    pumpJPEG()
    // (not sent: a picture that would not encode is not made up for by a later one, which no ask is owed)
    if wanted > 0 { return failFresh("the simulator's picture could not be encoded") }
    freshDone?()
    if freshAsks > 0 { sampleForAsk() }
  }

  /// On `queue`: nothing more answered on this view; its client is told and opens another.
  func failFresh(_ why: String) {
    freshAsks = 0
    wanted = 0
    fresh = false
    channel.sendJSON(4, ["error": why, "code": "picture"])
    channel.end()
    freshDone?()
  }
}
