import CoreGraphics
import CoreVideo
import Foundation
import ImageIO
import Testing
@testable import StillfailHelper

// An agent's simulator picture is of the screen as it is once asked (SimulatorFreshPictures.swift): never the picture
// the view kept from before the ask, nor one still on its way from the capture, and never an older one in place of one
// that could not be had. The view's samples here are the test's own (`freshSample`): no capture, no timer.

private func freshPair() -> (Int32, Int32) {
  var ends: [Int32] = [0, 0]
  precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &ends) == 0)
  var one: Int32 = 1
  _ = setsockopt(ends[0], SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
  _ = setsockopt(ends[1], SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
  return (ends[0], ends[1])
}

/// A picture of one colour, as the view's scaled ones are (32BGRA, its own buffer).
private func solid(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> CVPixelBuffer {
  var made: CVPixelBuffer?
  CVPixelBufferCreate(nil, 64, 96, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &made)
  let buffer = made!
  CVPixelBufferLockBaseAddress(buffer, [])
  let row = CVPixelBufferGetBytesPerRow(buffer)
  let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
  for y in 0..<96 {
    for x in 0..<64 {
      let at = y * row + x * 4
      base[at] = b
      base[at + 1] = g
      base[at + 2] = r
      base[at + 3] = 255
    }
  }
  CVPixelBufferUnlockBaseAddress(buffer, [])
  return buffer
}

/// The next picture the view sent (its size said before it skipped), as the colour at its middle.
private func nextPicture(_ reader: Channel) -> (Int, Int, Int)? {
  while let (kind, payload) = reader.message() {
    // (its size, the part it shows, events: not pictures)
    guard kind == 3 else { continue }
    guard payload.count > 9 else { return nil }
    let jpeg = payload.subdata(in: 9..<payload.count)
    guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { return nil }
    var pixel = [UInt8](repeating: 0, count: 4)
    let context = CGContext(
      data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.draw(image, in: CGRect(x: -CGFloat(image.width) / 2, y: -CGFloat(image.height) / 2, width: CGFloat(image.width), height: CGFloat(image.height)))
    return (Int(pixel[0]), Int(pixel[1]), Int(pixel[2]))
  }
  return nil
}

private func isColour(_ got: (Int, Int, Int)?, _ want: (Int, Int, Int)) -> Bool {
  guard let got else { return false }
  return abs(got.0 - want.0) < 48 && abs(got.1 - want.1) < 48 && abs(got.2 - want.2) < 48
}

@Test
func anAgentsPictureIsTheScreenWhenAskedNotOneKeptOrOnItsWay() {
  let (mine, theirs) = freshPair()
  let view = SimulatorView(channel: Channel(fd: mine), options: ["codec": "jpeg", "fences": true], udid: "fresh-test-1")
  let reader = Channel(fd: theirs)
  defer { reader.close(); view.channel.close() }
  let red = solid(255, 0, 0), green = solid(0, 255, 0), blue = solid(0, 0, 255), white = solid(255, 255, 255)
  var samples = [blue, white]
  let taking = NSLock()
  view.freshSample = {
    // A picture of before the ask, on its way from the capture's queue meanwhile: it is not what the ask gets.
    view.queue.sync { view.took(green, 2) }
    return taking.withLock { (samples.removeFirst(), nil, (64, 96)) }
  }
  // Kept from before any ask, and new to ScreenView's pump.
  view.queue.sync { view.took(red, 1) }
  #expect(view.queue.sync { view.fresh && view.wanted == 0 })
  #expect(view.info(64, 96)["freshKeyframe"] as? Bool == true)
  view.keyframe()
  view.next()
  #expect(isColour(nextPicture(reader), (0, 0, 255)), "the ask is answered with the screen as sampled for it")
  // One picture an ask: were anything of before sent too, it would come next, before this one.
  view.keyframe()
  view.next()
  #expect(isColour(nextPicture(reader), (255, 255, 255)), "the next ask gets its own sample, nothing in between")
  #expect(view.queue.sync { view.wanted == 0 && view.freshAsks == 0 })
}

@Test
func asksTakenTogetherAreEachAnsweredWithTheirOwnSampleInOrder() {
  let (mine, theirs) = freshPair()
  let view = SimulatorView(channel: Channel(fd: mine), options: ["codec": "jpeg", "fences": true], udid: "fresh-test-2")
  let reader = Channel(fd: theirs)
  defer { reader.close(); view.channel.close() }
  var samples = [solid(0, 0, 255), solid(255, 255, 255), solid(255, 0, 0)]
  let taking = NSLock()
  view.freshSample = { taking.withLock { (samples.removeFirst(), nil, (64, 96)) } }
  view.queue.sync { view.took(solid(0, 255, 0), 1) }
  view.next()
  view.next()
  view.next()
  #expect(isColour(nextPicture(reader), (0, 0, 255)))
  #expect(isColour(nextPicture(reader), (255, 255, 255)))
  #expect(isColour(nextPicture(reader), (255, 0, 0)))
}

@Test
func aPictureThatCannotBeHadIsNeverAnsweredWithAnOlderOne() {
  let (mine, theirs) = freshPair()
  let view = SimulatorView(channel: Channel(fd: mine), options: ["codec": "jpeg", "fences": true], udid: "fresh-test-3")
  let reader = Channel(fd: theirs)
  defer { reader.close(); view.channel.close() }
  view.freshSample = { nil }
  view.queue.sync { view.took(solid(255, 0, 0), 1) }
  view.next()
  var kinds: [UInt8] = []
  var said: [String: Any]?
  // To the view's end: what it sent, all of it.
  while let (kind, payload) = reader.message() {
    kinds.append(kind)
    if kind == 4 { said = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] }
  }
  #expect(!kinds.contains(3), "no picture: the one kept from before is not sent for it")
  #expect(said?["code"] as? String == "picture")
  #expect(view.queue.sync { view.wanted == 0 && view.freshAsks == 0 && !view.fresh })
}

@Test
func aViewStoppedWhileItSamplesSendsNothing() {
  let (mine, theirs) = freshPair()
  let view = SimulatorView(channel: Channel(fd: mine), options: ["codec": "jpeg", "fences": true], udid: "fresh-test-4")
  let reader = Channel(fd: theirs)
  defer { reader.close(); view.channel.close() }
  let answered = DispatchSemaphore(value: 0)
  view.freshDone = { answered.signal() }
  view.freshSample = {
    view.queue.sync { view.ended = true }
    return (solid(0, 0, 255), nil, (64, 96))
  }
  view.queue.sync { view.took(solid(255, 0, 0), 1) }
  view.next()
  #expect(answered.wait(timeout: .now() + 30) == .success)
  // Its answer was given up on the view's queue before that was told: whatever it had sent would be there now.
  let flags = fcntl(theirs, F_GETFL)
  _ = fcntl(theirs, F_SETFL, flags | O_NONBLOCK)
  var byte: UInt8 = 0
  #expect(read(theirs, &byte, 1) < 0 && errno == EAGAIN, "nothing sent, the picture kept from before neither")
}

@Test
func aVideoViewIsNotSampledAndDoesNotSayItIs() {
  let (mine, theirs) = freshPair()
  let view = SimulatorView(channel: Channel(fd: mine), options: [:], udid: "fresh-test-5")
  defer { Darwin.close(theirs); view.channel.close() }
  #expect(view.info(64, 96)["freshKeyframe"] == nil)
  #expect(view.info(64, 96)["fence"] as? Bool == true)
}

@Test
func aPersonsJPEGPreviewIsNotSampledAndDoesNotSayItIs() {
  let (mine, theirs) = freshPair()
  let view = SimulatorView(channel: Channel(fd: mine), options: ["codec": "jpeg"], udid: "fresh-test-6")
  defer { Darwin.close(theirs); view.channel.close() }
  var sampled = false
  view.freshSample = {
    sampled = true
    return nil
  }
  #expect(view.info(64, 96)["freshKeyframe"] == nil)
  view.next()
  view.keyframe()
  // (a fresh ask is taken on the view's queue: once it has run, none was)
  #expect(view.queue.sync { view.freshAsks == 0 })
  #expect(!sampled)
}
