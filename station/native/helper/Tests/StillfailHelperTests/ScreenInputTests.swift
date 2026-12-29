import CoreGraphics
import Foundation
import Testing
@testable import StillfailHelper

private struct DeliveredEvent {
  let type: CGEventType
  let flags: UInt64
  let eventFlags: UInt64
  let keycode: Int64
  let button: Int64
  let clickState: Int64
  let location: CGPoint
  let userData: Int64
}

private final class EventRecorder: @unchecked Sendable {
  private let lock = NSLock()
  private var storage: [DeliveredEvent] = []

  func append(_ event: CGEvent, flags: UInt64) {
    let record = DeliveredEvent(
      type: event.type,
      flags: flags,
      eventFlags: event.flags.rawValue,
      keycode: event.getIntegerValueField(.keyboardEventKeycode),
      button: event.getIntegerValueField(.mouseEventButtonNumber),
      clickState: event.getIntegerValueField(.mouseEventClickState),
      location: event.location,
      userData: event.getIntegerValueField(.eventSourceUserData)
    )
    lock.withLock { storage.append(record) }
  }

  var events: [DeliveredEvent] { lock.withLock { storage } }
  func reset() { lock.withLock { storage.removeAll() } }
}

private func makeInput(
  allowed: @escaping () -> Bool = { true },
  gamepadMouse: Bool = false,
  bounds: CGRect = CGRect(x: 0, y: 0, width: 1000, height: 800),
  cursor: @escaping () -> CGPoint = { CGPoint(x: 200, y: 300) },
  recorder: EventRecorder
) throws -> (ScreenInput, FileHandle) {
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  let input = ScreenInput(channel: Channel(fd: sink.fileDescriptor), displayID: 0, gamepadMouse: gamepadMouse)
  input.area = { bounds }
  input.isInputAllowed = allowed
  input.currentLocation = cursor
  input.deliver = { event, flags in recorder.append(event, flags: flags) }
  return (input, sink)
}

@Test
func releaseAllOrdersMouseThenNonModifiersThenAllEightModifiers() throws {
  let recorder = EventRecorder()
  let (input, sink) = try makeInput(recorder: recorder)
  defer { try? sink.close() }

  let shift = CGEventFlags.maskShift.rawValue
  let ctrl = CGEventFlags.maskControl.rawValue
  let alt = CGEventFlags.maskAlternate.rawValue
  let cmd = CGEventFlags.maskCommand.rawValue
  let allMods = shift | ctrl | alt | cmd
  let arrowExtra: UInt64 = 0xA00000

  input.queue.sync {
    input.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.3, "button": 0, "clicks": 2, "flags": shift])
    input.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.3, "button": 2, "clicks": 1, "flags": shift])
    input.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.3, "button": 1, "clicks": 1, "flags": shift])

    // All 8 left/right modifiers: ShiftL(56), CtrlL(59), AltL(58), MetaL(55), ShiftR(60), CtrlR(62), AltR(61), MetaR(54).
    for kc in [56, 59, 58, 55, 60, 62, 61, 54] {
      input.perform(["op": "key", "keycode": kc, "down": true, "flags": allMods])
    }

    // Non-modifiers: KeyA (0) and ArrowLeft (123) with arrow extra flags.
    input.perform(["op": "key", "keycode": 0, "down": true, "flags": allMods])
    input.perform(["op": "key", "keycode": 123, "down": true, "flags": allMods | arrowExtra])

    recorder.reset()
    input.releaseAll()
  }

  let events = recorder.events
  try #require(events.count == 13)

  // Phase 1: mouse ups first (CGMouseButton raw values: left=0, right=1, center=2), marked with Curtain.mark.
  let expectedMouse: [(CGEventType, Int64)] = [(.leftMouseUp, 0), (.rightMouseUp, 1), (.otherMouseUp, 2)]
  for (i, exp) in expectedMouse.enumerated() {
    #expect(events[i].type == exp.0)
    #expect(events[i].button == exp.1)
    #expect(events[i].clickState == 1)
    #expect(events[i].flags == allMods)
    #expect(events[i].eventFlags == allMods)
    #expect(events[i].userData == Curtain.mark)
  }

  // Phase 2: non-modifier key ups next (including keycode 0 KeyA and arrow extra flags).
  #expect(events[3].type == .keyUp && events[3].keycode == 0 && events[3].flags == allMods)
  #expect(events[4].type == .keyUp && events[4].keycode == 123 && events[4].flags == (allMods | arrowExtra))

  // Phase 3: modifier releases (.flagsChanged); left releases keep sibling bit, right releases clear each bit.
  let expectedMods: [(Int64, UInt64)] = [
    (56, allMods),
    (59, allMods),
    (58, allMods),
    (55, allMods),
    (60, ctrl | alt | cmd),
    (62, alt | cmd),
    (61, cmd),
    (54, 0),
  ]
  for (offset, exp) in expectedMods.enumerated() {
    let e = events[5 + offset]
    #expect(e.type == .flagsChanged)
    #expect(e.keycode == exp.0)
    #expect(e.flags == exp.1)
  }
}

@Test
func releaseAllDeduplicatesSkipsReleasedAndIsIdempotent() throws {
  let recorder = EventRecorder()
  let (input, sink) = try makeInput(recorder: recorder)
  defer { try? sink.close() }

  input.queue.sync {
    input.perform(["op": "mouse", "type": "down", "x": 0.5, "y": 0.5, "button": 0])
    input.perform(["op": "mouse", "type": "down", "x": 0.5, "y": 0.5, "button": 0])
    input.perform(["op": "key", "keycode": 0, "down": true])
    input.perform(["op": "key", "keycode": 0, "down": true])
    input.perform(["op": "mouse", "type": "down", "x": 0.5, "y": 0.5, "button": 2])
    input.perform(["op": "mouse", "type": "up", "x": 0.5, "y": 0.5, "button": 2])
    input.perform(["op": "key", "keycode": 1, "down": true])
    input.perform(["op": "key", "keycode": 1, "down": false])

    recorder.reset()
    input.releaseAll()
  }

  let first = recorder.events
  try #require(first.count == 2)
  #expect(first[0].type == .leftMouseUp)
  #expect(first[1].type == .keyUp && first[1].keycode == 0)

  recorder.reset()
  input.queue.sync { input.releaseAll() }
  #expect(recorder.events.isEmpty)
}

@Test
func releaseAllPreservesNegativeOriginAndSentinelPointer() throws {
  let recorder = EventRecorder()
  let negativeBounds = CGRect(x: -1920, y: -1080, width: 1920, height: 1080)
  let (input, sink) = try makeInput(bounds: negativeBounds, cursor: { CGPoint(x: 300, y: 200) }, recorder: recorder)
  defer { try? sink.close() }

  let expectedNeg = input.point(0.5, 0.5)
  input.queue.sync {
    input.perform(["op": "mouse", "type": "down", "x": 0.5, "y": 0.5, "button": 0])
    recorder.reset()
    input.releaseAll()
  }
  let negEvents = recorder.events
  try #require(negEvents.count == 1)
  #expect(negEvents[0].type == .leftMouseUp)
  #expect(negEvents[0].location.x < 0 && negEvents[0].location.y < 0)
  #expect(abs(negEvents[0].location.x - expectedNeg.x) < 1e-4)
  #expect(abs(negEvents[0].location.y - expectedNeg.y) < 1e-4)

  // Exact (-1, -1) sentinel coordinate must be treated as initialized once assigned.
  let sentinelBounds = CGRect(x: -1, y: -1, width: 10, height: 10)
  let (sentinelInput, sentinelSink) = try makeInput(
    bounds: sentinelBounds,
    cursor: { CGPoint(x: 5, y: 5) },
    recorder: recorder
  )
  defer { try? sentinelSink.close() }
  sentinelInput.queue.sync {
    sentinelInput.perform(["op": "mouse", "type": "down", "x": 0, "y": 0, "button": 0])
    recorder.reset()
    sentinelInput.releaseAll()
  }
  let sentinelEvents = recorder.events
  try #require(sentinelEvents.count == 1)
  #expect(sentinelEvents[0].location == CGPoint(x: -1, y: -1))
}

@Test
func releaseAllTracksRelativeTransitionsOnMoveClampAndPartialUp() throws {
  let recorder = EventRecorder()
  let bounds = CGRect(x: 100, y: 100, width: 1000, height: 800)
  var liveCursor = CGPoint(x: 300, y: 350)
  let (input, sink) = try makeInput(bounds: bounds, cursor: { liveCursor }, recorder: recorder)
  defer { try? sink.close() }

  func releaseAt() throws -> CGPoint {
    recorder.reset()
    input.releaseAll()
    let events = recorder.events
    try #require(events.count == 1)
    #expect(events[0].type == .leftMouseUp)
    return events[0].location
  }

  try input.queue.sync {
    // 1) Relative down with out-of-bounds cursor clamps inside bounds.
    liveCursor = CGPoint(x: 1500, y: 50)
    input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0, "relative": true])
    let clamped = try releaseAt()
    #expect(clamped.x < bounds.maxX && abs(clamped.x - ScreenInput.below(bounds.maxX, bounds.maxX)) < 1e-4)
    #expect(clamped.y == bounds.minY)

    // 2) Move switches absolute down -> relative (interior cursor distinct from down and edges).
    liveCursor = CGPoint(x: 300, y: 350)
    input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0, "relative": false])
    input.perform(["op": "mouse", "type": "move", "x": 0.1, "y": 0.1, "buttons": 1, "relative": true])
    liveCursor = CGPoint(x: 420, y: 460)
    #expect(try releaseAt() == CGPoint(x: 420, y: 460))

    // 3) Move switches relative down -> absolute.
    liveCursor = CGPoint(x: 300, y: 350)
    input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0, "relative": true])
    input.perform(["op": "mouse", "type": "move", "x": 0.2, "y": 0.4, "buttons": 1, "relative": false])
    let absMovePt = input.point(0.2, 0.4)
    let fromAbsMove = try releaseAt()
    #expect(abs(fromAbsMove.x - absMovePt.x) < 1e-4 && abs(fromAbsMove.y - absMovePt.y) < 1e-4)

    // 4) Dual-button partial up: absolute -> relative.
    input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0, "relative": false])
    input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 2, "relative": false])
    input.perform(["op": "mouse", "type": "up", "x": 0.1, "y": 0.1, "button": 2, "relative": true])
    liveCursor = CGPoint(x: 300, y: 350)
    #expect(try releaseAt() == CGPoint(x: 300, y: 350))

    // 5) Dual-button partial up: relative -> absolute.
    input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0, "relative": true])
    input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 2, "relative": true])
    input.perform(["op": "mouse", "type": "up", "x": 0.2, "y": 0.4, "button": 2, "relative": false])
    let fromAbsUp = try releaseAt()
    #expect(abs(fromAbsUp.x - absMovePt.x) < 1e-4 && abs(fromAbsUp.y - absMovePt.y) < 1e-4)
  }
}

@Test
func releaseAllWithoutPermissionClearsInputsAndCancelsGamepadTimer() throws {
  let recorder = EventRecorder()
  var allowed = true
  let (input, sink) = try makeInput(allowed: { allowed }, gamepadMouse: true, recorder: recorder)
  defer { try? sink.close() }

  input.queue.sync {
    input.perform(["op": "mouse", "type": "down", "x": 0.25, "y": 0.25, "button": 0])
    input.perform(["op": "key", "keycode": 56, "down": true, "flags": CGEventFlags.maskShift.rawValue])
    input.perform(["op": "key", "keycode": 0, "down": true, "flags": CGEventFlags.maskShift.rawValue])
    // Hold A (bit 0) + X (bit 2) and push stick to start the 60 Hz DispatchSourceTimer.
    input.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2), "lx": 0.8])
    #expect(input.pads.isTicking)

    recorder.reset()
    allowed = false
    input.releaseAll()
    #expect(recorder.events.isEmpty)
    #expect(!input.pads.isTicking)

    // Regaining permission must neither replay cleared holds nor restart the cancelled stick timer.
    allowed = true
    input.releaseAll()
  }

  #expect(recorder.events.isEmpty)
}

@Test
func screenViewStopDrainsSynchronouslyPreservesAreaAndIsIdempotent() throws {
  let recorder = EventRecorder()
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer { try? sink.close() }

  let customBounds = CGRect(x: 3000, y: 100, width: 800, height: 600)
  let customCursor = CGPoint(x: 3400, y: 400)
  let gate = DispatchSemaphore(value: 0)
  let stopped = DispatchSemaphore(value: 0)
  let stopQueue = DispatchQueue(label: "test.screenview.stop")

  var eventsAtStopReturn: [DeliveredEvent] = []
  var eventsAfterSecondStop: [DeliveredEvent] = []

  autoreleasepool {
    let view = ScreenView(
      channel: Channel(fd: sink.fileDescriptor),
      options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90, "gamepadMouse": true]
    )
    view.displayBounds = { _ in customBounds }
    view.input.isInputAllowed = { true }
    view.input.currentLocation = { customCursor }
    view.input.deliver = { event, flags in recorder.append(event, flags: flags) }

    view.input.queue.sync {
      view.input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0, "relative": true])
      view.input.perform(["op": "key", "keycode": 0, "down": true])
      view.input.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2), "lx": 0.8])
      recorder.reset()
    }

    // Block input.queue briefly so stop() must actually wait for releaseAll() instead of returning early.
    view.input.queue.async { _ = gate.wait(timeout: .now() + .seconds(2)) }
    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(30)) { gate.signal() }

    stopQueue.async {
      view.stop()
      eventsAtStopReturn = recorder.events.filter { $0.type != .leftMouseDragged }
      recorder.reset()
      view.stop()
      eventsAfterSecondStop = recorder.events
      stopped.signal()
    }
    _ = stopped.wait(timeout: .now() + .seconds(3))
  }

  try #require(eventsAtStopReturn.count == 4)
  #expect(eventsAtStopReturn[0].type == .leftMouseUp)
  #expect(eventsAtStopReturn[0].location == customCursor)
  #expect(eventsAtStopReturn[1].type == .keyUp && eventsAtStopReturn[1].keycode == 0)
  #expect(eventsAtStopReturn[2].type == .leftMouseUp)
  #expect(eventsAtStopReturn[3].type == .keyUp && eventsAtStopReturn[3].keycode == 0x35)
  #expect(eventsAfterSecondStop.isEmpty)
}

@Test
func invalidKeycodesDoNotCrashAndNSNumberKeycodeWorks() throws {
  let recorder = EventRecorder()
  let (input, sink) = try makeInput(recorder: recorder)
  defer { try? sink.close() }

  input.queue.sync {
    input.perform(["op": "key", "keycode": -1, "down": true])
    input.perform(["op": "key", "keycode": Int(UInt16.max) + 1, "down": true])
    input.perform(["op": "key", "keycode": NSNumber(value: -42), "down": true])
    input.perform(["op": "key", "keycode": NSNumber(value: 70_000), "down": true])
    #expect(recorder.events.isEmpty)

    input.perform(["op": "key", "keycode": NSNumber(value: 12), "down": true])
    recorder.reset()
    input.releaseAll()
  }

  let events = recorder.events
  try #require(events.count == 1)
  #expect(events[0].type == .keyUp && events[0].keycode == 12)
}
