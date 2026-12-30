import AppKit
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

private func makeSocketPair() throws -> (Int32, Int32) {
  var fds: [Int32] = [0, 0]
  guard socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0 else {
    throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
  }
  var one: Int32 = 1
  _ = setsockopt(fds[0], SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
  _ = setsockopt(fds[1], SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
  return (fds[0], fds[1])
}

private func makeInput(
  allowed: @escaping () -> Bool = { true },
  gamepadMouse: Bool = false,
  bounds: CGRect = CGRect(x: 0, y: 0, width: 1000, height: 800),
  cursor: @escaping () -> CGPoint = { CGPoint(x: 200, y: 300) },
  coordinator: ScreenInputHoldCoordinator = ScreenInputHoldCoordinator(),
  recorder: EventRecorder
) throws -> (ScreenInput, FileHandle) {
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  let input = ScreenInput(
    channel: Channel(fd: sink.fileDescriptor),
    displayID: 0,
    gamepadMouse: gamepadMouse,
    coordinator: coordinator
  )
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
  let coordinator = ScreenInputHoldCoordinator()
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer { try? sink.close() }

  let customBounds = CGRect(x: 3000, y: 100, width: 800, height: 600)
  let customCursor = CGPoint(x: 3400, y: 400)
  let firstReleaseEntered = DispatchSemaphore(value: 0)
  let gate = DispatchSemaphore(value: 0)
  let stopped = DispatchSemaphore(value: 0)
  let stopQueue = DispatchQueue(label: "test.screenview.stop")
  let lock = NSLock()
  var armGate = false
  var gateTripped = false
  var gateWaitOk = false
  var stopReturned = false
  var releaseAllCalls = 0
  var curtainCalls = 0
  var displayCalls = 0
  var order: [String] = []

  var eventsAtStopReturn: [DeliveredEvent] = []
  var eventsAfterSecondStop: [DeliveredEvent] = []
  var timerStillRunning = true

  try autoreleasepool {
    let view = ScreenView(
      channel: Channel(fd: sink.fileDescriptor),
      options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90, "gamepadMouse": true],
      coordinator: coordinator
    )
    view.counted = true
    view.onDisplayOfItsOwn = true
    view.endCurtain = {
      lock.withLock {
        curtainCalls += 1
        order.append("endCurtain")
      }
    }
    view.endVirtualDisplay = {
      lock.withLock {
        displayCalls += 1
        order.append("endVirtualDisplay")
      }
    }
    view.displayBounds = { _ in customBounds }
    view.input.isInputAllowed = { [weak view] in
      if view?.input.isStopped == true {
        lock.withLock { releaseAllCalls += 1 }
      }
      return true
    }
    view.input.currentLocation = { customCursor }
    view.input.deliver = { event, flags in
      let shouldWait = lock.withLock { () -> Bool in
        if armGate && !gateTripped && event.type == .leftMouseUp {
          gateTripped = true
          return true
        }
        return false
      }
      if shouldWait {
        firstReleaseEntered.signal()
        let ok = gate.wait(timeout: .now() + .seconds(3)) == .success
        lock.withLock { gateWaitOk = ok }
      }
      lock.withLock {
        if armGate && event.type == .keyUp && event.getIntegerValueField(.keyboardEventKeycode) == 0x35 {
          order.append("releaseAllDone")
        }
      }
      recorder.append(event, flags: flags)
    }

    view.input.queue.sync {
      view.input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0, "relative": true])
      view.input.perform(["op": "key", "keycode": 0, "down": true])
      view.input.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2), "lx": 0.8])
      recorder.reset()
      lock.withLock { armGate = true }
    }

    stopQueue.async {
      view.stop()
      lock.withLock { stopReturned = true }
      eventsAtStopReturn = recorder.events.filter { $0.type != .leftMouseDragged }
      timerStillRunning = view.input.pads.isTicking
      recorder.reset()
      view.stop()
      eventsAfterSecondStop = recorder.events
      stopped.signal()
    }

    try #require(firstReleaseEntered.wait(timeout: .now() + .seconds(3)) == .success)
    #expect(lock.withLock { !stopReturned })
    gate.signal()
    try #require(stopped.wait(timeout: .now() + .seconds(3)) == .success)
  }

  #expect(lock.withLock { gateWaitOk })
  try #require(eventsAtStopReturn.count == 3)
  #expect(eventsAtStopReturn[0].type == .leftMouseUp)
  #expect(eventsAtStopReturn[0].location == customCursor)
  #expect(eventsAtStopReturn[1].type == .keyUp && eventsAtStopReturn[1].keycode == 0)
  #expect(eventsAtStopReturn[2].type == .keyUp && eventsAtStopReturn[2].keycode == 0x35)
  #expect(!timerStillRunning)
  #expect(eventsAfterSecondStop.isEmpty)
  lock.withLock {
    #expect(releaseAllCalls == 1)
    #expect(curtainCalls == 1)
    #expect(displayCalls == 1)
    #expect(order == ["releaseAllDone", "endCurtain", "endVirtualDisplay"])
  }
}

@Test
func invalidKeycodesDoNotCrashAndNSNumberKeycodeWorks() throws {
  let recorder = EventRecorder()
  let (input, sink) = try makeInput(recorder: recorder)
  defer { try? sink.close() }

  let invalidValues: [Any?] = [
    nil,
    NSNull(),
    "0",
    "55",
    true,
    false,
    NSNumber(value: true),
    NSNumber(value: false),
    0.75,
    55.0,
    55.9,
    -0.5,
    Double.nan,
    Double.infinity,
    -Double.infinity,
    NSDecimalNumber(string: "-1"),
    -1,
    NSNumber(value: -42),
    Int(UInt16.max) + 1,
    NSNumber(value: 70_000),
    Int64.max,
  ]

  let invalidJSONPayloads = [
    #"{"op":"key","keycode":55.0,"down":true}"#,
    #"{"op":"key","keycode":1e0,"down":true}"#,
    #"{"op":"key","keycode":1.0000000000000000001,"down":true}"#,
    #"{"op":"key","keycode":-1e-999,"down":true}"#,
  ]

  input.queue.sync {
    input.perform(["op": "key", "down": true])
    for value in invalidValues {
      #expect(ScreenInput.parseKeycode(value) == nil)
      if let value {
        input.perform(["op": "key", "keycode": value, "down": true])
      }
    }
    for json in invalidJSONPayloads {
      let obj = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
      #expect(obj != nil)
      if let obj {
        #expect(ScreenInput.parseKeycode(obj["keycode"]) == nil)
        input.perform(obj)
      }
    }
    #expect(recorder.events.isEmpty)

    let validCases: [(Any, CGKeyCode)] = [
      (0, 0),
      (12, 12),
      (NSNumber(value: 55), 55),
      (65535, 65535),
    ]
    for (raw, expected) in validCases {
      #expect(ScreenInput.parseKeycode(raw) == expected)
    }

    // JSONSerialization decoded integers must also pass.
    let jsonObj = try? JSONSerialization.jsonObject(with: Data(#"{"op":"key","keycode":0,"down":true}"#.utf8)) as? [String: Any]
    if let jsonObj {
      #expect(ScreenInput.parseKeycode(jsonObj["keycode"]) == 0)
      input.perform(jsonObj)
    }
    input.perform(["op": "key", "keycode": NSNumber(value: 12), "down": true])
    input.perform(["op": "key", "keycode": 65535, "down": true])
    recorder.reset()
    input.releaseAll()
  }

  let events = recorder.events
  try #require(events.count == 3)
  #expect(events[0].type == .keyUp && events[0].keycode == 0)
  #expect(events[1].type == .keyUp && events[1].keycode == 12)
  #expect(events[2].type == .keyUp && events[2].keycode == 65535)
}

@Test
func dualSocketpairCrossConnectionTakeoverIsolatesReleases() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let (aServer, aClient) = try makeSocketPair()
  let (bServer, bClient) = try makeSocketPair()
  let serverA = Channel(fd: aServer)
  let serverB = Channel(fd: bServer)
  let clientA = Channel(fd: aClient)
  let clientB = Channel(fd: bClient)
  defer {
    serverA.close()
    serverB.close()
    clientA.close()
    clientB.close()
  }

  let recA = EventRecorder()
  let recB = EventRecorder()
  let aDownSem = DispatchSemaphore(value: 0)
  let bReadySem = DispatchSemaphore(value: 0)
  let aDoneSem = DispatchSemaphore(value: 0)
  let bDoneSem = DispatchSemaphore(value: 0)

  let viewA = ScreenView(
    channel: serverA,
    options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  let viewB = ScreenView(
    channel: serverB,
    options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  viewA.displayBounds = { _ in CGRect(x: 0, y: 0, width: 1000, height: 800) }
  viewB.displayBounds = { _ in CGRect(x: 1000, y: 0, width: 1000, height: 800) }
  viewA.input.isInputAllowed = { true }
  viewB.input.isInputAllowed = { true }
  viewA.input.deliver = { e, f in
    recA.append(e, flags: f)
    if recA.events.count == 3 { aDownSem.signal() }
  }
  viewB.input.deliver = { e, f in
    recB.append(e, flags: f)
    if recB.events.count == 6 { bReadySem.signal() }
  }

  DispatchQueue.global().async { viewA.run(); aDoneSem.signal() }
  DispatchQueue.global().async { viewB.run(); bDoneSem.signal() }

  let shift = CGEventFlags.maskShift.rawValue
  clientA.sendJSON(3, ["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 0])
  clientA.sendJSON(3, ["op": "key", "keycode": 0, "down": true, "flags": shift])
  clientA.sendJSON(3, ["op": "key", "keycode": 56, "down": true, "flags": shift])
  try #require(aDownSem.wait(timeout: .now() + .seconds(3)) == .success)

  // B performs fallback explicit ups and re-acquires all three inputs.
  clientB.sendJSON(3, ["op": "mouse", "type": "up", "x": 0.5, "y": 0.5, "button": 0])
  clientB.sendJSON(3, ["op": "key", "keycode": 0, "down": false])
  clientB.sendJSON(3, ["op": "key", "keycode": 56, "down": false])
  clientB.sendJSON(3, ["op": "mouse", "type": "down", "x": 0.5, "y": 0.5, "button": 0])
  clientB.sendJSON(3, ["op": "key", "keycode": 0, "down": true, "flags": shift])
  clientB.sendJSON(3, ["op": "key", "keycode": 56, "down": true, "flags": shift])
  try #require(bReadySem.wait(timeout: .now() + .seconds(3)) == .success)

  recA.reset()
  clientA.close()
  try #require(aDoneSem.wait(timeout: .now() + .seconds(3)) == .success)
  #expect(recA.events.isEmpty)

  recB.reset()
  let expectedBPoint = viewB.input.point(0.5, 0.5)
  clientB.close()
  try #require(bDoneSem.wait(timeout: .now() + .seconds(3)) == .success)

  let bEvents = recB.events
  try #require(bEvents.count == 3)
  #expect(bEvents[0].type == .leftMouseUp)
  #expect(abs(bEvents[0].location.x - expectedBPoint.x) < 1e-4)
  #expect(abs(bEvents[0].location.y - expectedBPoint.y) < 1e-4)
  #expect(bEvents[1].type == .keyUp && bEvents[1].keycode == 0 && bEvents[1].flags == shift)
  #expect(bEvents[2].type == .flagsChanged && bEvents[2].keycode == 56 && bEvents[2].flags == 0)
}

@Test
func directTakeoverPartialOwnershipPreservesOtherViewsModifiers() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
  let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  let shift = CGEventFlags.maskShift.rawValue
  let cmd = CGEventFlags.maskCommand.rawValue
  let alt = CGEventFlags.maskAlternate.rawValue

  inputA.queue.sync {
    inputA.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0])
    inputA.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 2])
    inputA.perform(["op": "key", "keycode": 0, "down": true])
    inputA.perform(["op": "key", "keycode": 11, "down": true])
    inputA.perform(["op": "key", "keycode": 56, "down": true, "flags": shift])
    inputA.perform(["op": "key", "keycode": 55, "down": true, "flags": shift | cmd])
  }

  inputB.queue.sync {
    // B directly takes over leftMouse & CmdL, explicitly releases KeyA, and holds AltL.
    inputB.perform(["op": "mouse", "type": "down", "x": 0.6, "y": 0.6, "button": 0])
    inputB.perform(["op": "key", "keycode": 55, "down": true, "flags": cmd])
    inputB.perform(["op": "key", "keycode": 0, "down": false])
    inputB.perform(["op": "key", "keycode": 58, "down": true, "flags": cmd | alt])
  }

  recA.reset()
  inputA.queue.sync { inputA.releaseAll() }

  let aEvents = recA.events
  try #require(aEvents.count == 3)
  #expect(aEvents[0].type == .rightMouseUp)
  #expect(aEvents[0].flags == (shift | cmd | alt))
  #expect(aEvents[1].type == .keyUp && aEvents[1].keycode == 11)
  #expect(aEvents[1].flags == (shift | cmd | alt))
  #expect(aEvents[2].type == .flagsChanged && aEvents[2].keycode == 56)
  #expect(aEvents[2].flags == (cmd | alt))
}

@Test
func concurrentReleaseAllAndTakeoverDownNeverInterleaveStaleUpAfterDown() throws {
  let iterations = 80
  for _ in 0..<iterations {
    let coordinator = ScreenInputHoldCoordinator()
    let traceLock = NSLock()
    var trace: [String] = []
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    inputA.deliver = { event, _ in
      let label: String
      if event.type == .leftMouseUp { label = "A_mouseUp" }
      else if event.type == .keyUp && event.getIntegerValueField(.keyboardEventKeycode) == 0 { label = "A_keyUp" }
      else { return }
      traceLock.withLock { trace.append(label) }
    }
    inputB.deliver = { event, _ in
      let label: String
      if event.type == .leftMouseDown { label = "B_mouseDown" }
      else if event.type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 0 { label = "B_keyDown" }
      else { return }
      traceLock.withLock { trace.append(label) }
    }

    inputA.queue.sync {
      inputA.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 0])
      inputA.perform(["op": "key", "keycode": 0, "down": true])
    }
    traceLock.withLock { trace.removeAll() }

    let start = DispatchGroup()
    let done = DispatchGroup()
    start.enter()
    done.enter()
    inputA.queue.async {
      start.wait()
      inputA.releaseAll()
      done.leave()
    }
    done.enter()
    inputB.queue.async {
      start.wait()
      inputB.perform(["op": "mouse", "type": "down", "x": 0.7, "y": 0.7, "button": 0])
      inputB.perform(["op": "key", "keycode": 0, "down": true])
      done.leave()
    }
    start.leave()
    try #require(done.wait(timeout: .now() + .seconds(3)) == .success)

    let snapshot = traceLock.withLock { trace }
    let bMouseIdx = try #require(snapshot.firstIndex(of: "B_mouseDown"))
    let bKeyIdx = try #require(snapshot.firstIndex(of: "B_keyDown"))
    if let aMouseIdx = snapshot.firstIndex(of: "A_mouseUp") {
      #expect(aMouseIdx < bMouseIdx)
    }
    if let aKeyIdx = snapshot.firstIndex(of: "A_keyUp") {
      #expect(aKeyIdx < bKeyIdx)
    }
  }
}

@Test
func stopTimeoutDefersCurtainAndVirtualDisplayUntilReleaseAllCompletes() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer { try? sink.close() }

  let orderLock = NSLock()
  var order: [String] = []
  var curtainCalls = 0
  var displayCalls = 0
  var gateWaitOk = false
  let releaseEntered = DispatchSemaphore(value: 0)
  let gate = DispatchSemaphore(value: 0)
  let teardownDone = DispatchSemaphore(value: 0)
  let stopDone = DispatchSemaphore(value: 0)

  let view = ScreenView(
    channel: Channel(fd: sink.fileDescriptor),
    options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  view.counted = true
  view.onDisplayOfItsOwn = true
  view.releaseWaitTimeout = 0.05
  view.endCurtain = {
    orderLock.withLock {
      curtainCalls += 1
      order.append("endCurtain")
    }
  }
  view.endVirtualDisplay = {
    orderLock.withLock {
      displayCalls += 1
      order.append("endVirtualDisplay")
    }
    teardownDone.signal()
  }
  view.input.isInputAllowed = { true }
  view.input.deliver = { event, _ in
    if event.type == .leftMouseUp {
      releaseEntered.signal()
      let ok = gate.wait(timeout: .now() + .seconds(3)) == .success
      orderLock.withLock {
        gateWaitOk = ok
        order.append("releaseAll")
      }
    }
  }

  view.input.queue.sync {
    view.input.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 0])
  }

  DispatchQueue.global().async {
    view.stop()
    stopDone.signal()
  }

  try #require(releaseEntered.wait(timeout: .now() + .seconds(3)) == .success)
  try #require(stopDone.wait(timeout: .now() + .seconds(3)) == .success)
  #expect(orderLock.withLock { curtainCalls == 0 && displayCalls == 0 })

  gate.signal()
  try #require(teardownDone.wait(timeout: .now() + .seconds(3)) == .success)

  orderLock.withLock {
    #expect(gateWaitOk)
    #expect(curtainCalls == 1)
    #expect(displayCalls == 1)
    #expect(order == ["releaseAll", "endCurtain", "endVirtualDisplay"])
  }
}

@Test @MainActor
func stopOnMainThreadDefersCurtainAndVirtualDisplayWithoutDeadlock() throws {
  #expect(Thread.isMainThread)
  let coordinator = ScreenInputHoldCoordinator()
  let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer { try? sink.close() }

  let orderLock = NSLock()
  var order: [String] = []
  var curtainCalls = 0
  var displayCalls = 0
  var waitCalls = 0
  var gateWaitOk = false
  let releaseEntered = DispatchSemaphore(value: 0)
  let gate = DispatchSemaphore(value: 0)
  let teardownDone = DispatchSemaphore(value: 0)

  let view = ScreenView(
    channel: Channel(fd: sink.fileDescriptor),
    options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  view.counted = true
  view.onDisplayOfItsOwn = true
  view.waitForRelease = { sem, timeout in
    orderLock.withLock { waitCalls += 1 }
    return sem.wait(timeout: .now() + timeout)
  }
  view.endCurtain = {
    orderLock.withLock {
      curtainCalls += 1
      order.append("endCurtain")
    }
  }
  view.endVirtualDisplay = {
    orderLock.withLock {
      displayCalls += 1
      order.append("endVirtualDisplay")
    }
    teardownDone.signal()
  }
  view.input.isInputAllowed = { true }
  view.input.deliver = { event, _ in
    if event.type == .leftMouseUp {
      releaseEntered.signal()
      let ok = gate.wait(timeout: .now() + .seconds(3)) == .success
      orderLock.withLock {
        gateWaitOk = ok
        order.append("releaseAll")
      }
    }
  }

  view.input.queue.sync {
    view.input.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 0])
  }

  // Must not block main thread waiting for releaseAll().
  view.stop()
  #expect(orderLock.withLock { waitCalls == 0 && curtainCalls == 0 && displayCalls == 0 })

  try #require(releaseEntered.wait(timeout: .now() + .seconds(3)) == .success)
  gate.signal()
  try #require(teardownDone.wait(timeout: .now() + .seconds(3)) == .success)

  orderLock.withLock {
    #expect(waitCalls == 0)
    #expect(gateWaitOk)
    #expect(curtainCalls == 1)
    #expect(displayCalls == 1)
    #expect(order == ["releaseAll", "endCurtain", "endVirtualDisplay"])
  }
}

@Test
func directAndDualGamepadOverlapDeduplicatesAndProtectsTakeover() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
  let (inputB, sinkB) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recB)
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  // Part 1: Direct leftMouse + direct Esc + gamepad 0 & 1 holding A(left) + X(Esc) release exactly once each.
  inputA.queue.sync {
    inputA.perform(["op": "mouse", "type": "down", "x": 0.3, "y": 0.3, "button": 0])
    inputA.perform(["op": "key", "keycode": 0x35, "down": true])
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2)])
    inputA.perform(["op": "gamepad", "index": 1, "connected": true, "buttons": (1 << 0) | (1 << 2)])
    // Disconnecting only pad 0 must not prematurely release while pad 1 still holds A+X.
    recA.reset()
    inputA.perform(["op": "gamepad", "index": 0, "connected": false])
    #expect(recA.events.isEmpty)

    recA.reset()
    inputA.releaseAll()
  }

  let deduped = recA.events
  try #require(deduped.count == 2)
  #expect(deduped[0].type == .leftMouseUp)
  #expect(deduped[1].type == .keyUp && deduped[1].keycode == 0x35)

  // Part 2: A's gamepad holds A+X, B takes them over, then A's setMouse(false) and releaseAll() emit 0 events.
  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2)])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "down", "x": 0.6, "y": 0.6, "button": 0])
    inputB.perform(["op": "key", "keycode": 0x35, "down": true])
  }

  recA.reset()
  inputA.queue.sync {
    inputA.pads.setMouse(false)
    inputA.releaseAll()
  }
  #expect(recA.events.isEmpty)

  // B still cleanly owns and releases both.
  recB.reset()
  inputB.queue.sync { inputB.releaseAll() }
  let bEvents = recB.events
  try #require(bEvents.count == 2)
  #expect(bEvents[0].type == .leftMouseUp)
  #expect(bEvents[1].type == .keyUp && bEvents[1].keycode == 0x35)

  // Part 3: A's gamepad holds A+X, B takes them over, then A receives connected:false -> emits 0 events.
  inputA.queue.sync {
    inputA.pads.setMouse(true)
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2)])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "down", "x": 0.6, "y": 0.6, "button": 0])
    inputB.perform(["op": "key", "keycode": 0x35, "down": true])
  }

  recA.reset()
  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": false])
  }
  #expect(recA.events.isEmpty)

  recB.reset()
  inputB.queue.sync { inputB.releaseAll() }
  let bEventsAfterDisconnect = recB.events
  try #require(bEventsAfterDisconnect.count == 2)
  #expect(bEventsAfterDisconnect[0].type == .leftMouseUp)
  #expect(bEventsAfterDisconnect[1].type == .keyUp && bEventsAfterDisconnect[1].keycode == 0x35)

  // Part 4: Releasing LB while RB still maps to keycode 0x30 (Tab) must not release 0x30 early.
  inputA.queue.sync {
    let lb = 1 << PadButton.lb.rawValue
    let rb = 1 << PadButton.rb.rawValue
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": lb | rb])
    recA.reset()
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": rb])
    #expect(recA.events.isEmpty)

    recA.reset()
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
  }
  let tabEvents = recA.events
  try #require(tabEvents.count == 1)
  #expect(tabEvents[0].type == .keyUp && tabEvents[0].keycode == 0x30)

  // Part 5: A gamepad connected:true, buttons:0 must not release B's taken-over leftMouse/Esc.
  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2)])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "down", "x": 0.6, "y": 0.6, "button": 0])
    inputB.perform(["op": "key", "keycode": 0x35, "down": true])
  }
  recA.reset()
  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
  }
  #expect(recA.events.isEmpty)
  recB.reset()
  inputB.queue.sync { inputB.releaseAll() }
  let bEventsAfterButtonZero = recB.events
  try #require(bEventsAfterButtonZero.count == 2)
  #expect(bEventsAfterButtonZero[0].type == .leftMouseUp)
  #expect(bEventsAfterButtonZero[1].type == .keyUp && bEventsAfterButtonZero[1].keycode == 0x35)

  // Part 6: Single gamepad releasing LB+RB in one frame emits exactly 1 keyUp(0x30).
  inputA.queue.sync {
    let lb = 1 << PadButton.lb.rawValue
    let rb = 1 << PadButton.rb.rawValue
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": lb | rb])
    recA.reset()
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
  }
  let bothReleased = recA.events
  try #require(bothReleased.count == 1)
  #expect(bothReleased[0].type == .keyUp && bothReleased[0].keycode == 0x30)

  // Part 7: After B fallback up (and direct leftMouse takeover), A's stale stick move() is suppressed;
  // a fresh stick packet from open A emits mouseMoved (not leftMouseDragged/leftMouseUp).
  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 0, "lx": 0.8])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "up", "x": 0.6, "y": 0.6, "button": 0])
  }
  recA.reset()
  inputA.queue.sync {
    inputA.pads.move()
  }
  #expect(recA.events.isEmpty)
  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 0, "lx": 0.85])
    inputA.pads.move()
    inputA.releaseAll()
  }
  let moveEvents = recA.events
  try #require(!moveEvents.isEmpty)
  #expect(moveEvents[0].type == .mouseMoved)
  #expect(moveEvents.allSatisfy { $0.type != .leftMouseDragged && $0.type != .leftMouseUp })

  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 0, "lx": 0.8])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "down", "x": 0.6, "y": 0.6, "button": 0])
  }
  recA.reset()
  inputA.queue.sync {
    inputA.pads.move()
  }
  #expect(recA.events.isEmpty)
  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 0, "lx": 0.85])
    inputA.pads.move()
    inputA.releaseAll()
  }
  let takeoverMoveEvents = recA.events
  try #require(!takeoverMoveEvents.isEmpty)
  #expect(takeoverMoveEvents[0].type == .mouseMoved)
  #expect(takeoverMoveEvents.allSatisfy { $0.type != .leftMouseDragged && $0.type != .leftMouseUp })
  inputB.queue.sync { inputB.releaseAll() }
}

@Test
func defaultSharedCoordinatorIsUsedAndCleanedUpAcrossDualSockets() throws {
  let (aServer, aClient) = try makeSocketPair()
  let (bServer, bClient) = try makeSocketPair()
  let serverA = Channel(fd: aServer)
  let serverB = Channel(fd: bServer)
  let clientA = Channel(fd: aClient)
  let clientB = Channel(fd: bClient)
  defer {
    serverA.close()
    serverB.close()
    clientA.close()
    clientB.close()
  }

  let viewA = ScreenView(channel: serverA, options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90])
  let viewB = ScreenView(channel: serverB, options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90])
  #expect(viewA.input.coordinator === ScreenInputHoldCoordinator.shared)
  #expect(viewB.input.coordinator === ScreenInputHoldCoordinator.shared)

  let recA = EventRecorder()
  let recB = EventRecorder()
  let aDown = DispatchSemaphore(value: 0)
  let bDown = DispatchSemaphore(value: 0)
  let aDone = DispatchSemaphore(value: 0)
  let bDone = DispatchSemaphore(value: 0)
  viewA.input.isInputAllowed = { true }
  viewB.input.isInputAllowed = { true }
  viewA.input.deliver = { e, f in
    recA.append(e, flags: f)
    if recA.events.count == 1 { aDown.signal() }
  }
  viewB.input.deliver = { e, f in
    recB.append(e, flags: f)
    if recB.events.count == 1 { bDown.signal() }
  }
  DispatchQueue.global().async { viewA.run(); aDone.signal() }
  DispatchQueue.global().async { viewB.run(); bDone.signal() }

  clientA.sendJSON(3, ["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 0])
  try #require(aDown.wait(timeout: .now() + .seconds(3)) == .success)
  clientB.sendJSON(3, ["op": "mouse", "type": "down", "x": 0.7, "y": 0.7, "button": 0])
  try #require(bDown.wait(timeout: .now() + .seconds(3)) == .success)

  recA.reset()
  clientA.close()
  try #require(aDone.wait(timeout: .now() + .seconds(3)) == .success)
  #expect(recA.events.isEmpty)

  recB.reset()
  clientB.close()
  try #require(bDone.wait(timeout: .now() + .seconds(3)) == .success)
  try #require(recB.events.count == 1)
  #expect(recB.events[0].type == .leftMouseUp)
}

@Test
func fallbackMouseUpAndPasteClearPriorOwnership() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
  let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  inputA.queue.sync {
    inputA.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0])
    inputA.perform(["op": "key", "keycode": 0x09, "down": true])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "up", "x": 0.5, "y": 0.5, "button": 0])
    inputB.paste()
  }
  recA.reset()
  inputA.queue.sync { inputA.releaseAll() }
  #expect(recA.events.isEmpty)
}

@Test
func unicodeTextAndTypeLockedAreAtomicPerChunkAndClearKeyZero() throws {
  for mode in ["text", "typeLocked"] {
    let coordinator = ScreenInputHoldCoordinator()
    let traceLock = NSLock()
    var trace: [String] = []
    var aSawLocked = false
    var armProbe = false
    let bDownEntered = DispatchSemaphore(value: 0)
    let aEnteredReleaseAll = DispatchSemaphore(value: 0)
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    inputA.isInputAllowed = {
      let armed = traceLock.withLock { armProbe }
      if armed {
        let locked = coordinator.isLocked
        traceLock.withLock { aSawLocked = locked }
        aEnteredReleaseAll.signal()
      }
      return true
    }
    inputA.deliver = { event, _ in
      if event.type == .keyUp && event.getIntegerValueField(.keyboardEventKeycode) == 0 {
        traceLock.withLock { trace.append("A_up0") }
      }
    }
    inputB.deliver = { event, _ in
      guard event.getIntegerValueField(.keyboardEventKeycode) == 0 else { return }
      if event.type == .keyDown {
        traceLock.withLock { trace.append("B_down0") }
        bDownEntered.signal()
        #expect(aEnteredReleaseAll.wait(timeout: .now() + .seconds(3)) == .success)
      } else if event.type == .keyUp {
        traceLock.withLock { trace.append("B_up0") }
      }
    }

    inputA.queue.sync {
      inputA.perform(["op": "key", "keycode": 0, "down": true])
    }
    traceLock.withLock {
      trace.removeAll()
      armProbe = true
    }

    let done = DispatchGroup()
    done.enter()
    inputB.queue.async {
      if mode == "text" {
        inputB.perform(["op": "text", "text": "z"])
      } else {
        inputB.typeLocked("z")
      }
      done.leave()
    }
    try #require(bDownEntered.wait(timeout: .now() + .seconds(3)) == .success)

    done.enter()
    inputA.queue.async {
      inputA.releaseAll()
      done.leave()
    }
    try #require(done.wait(timeout: .now() + .seconds(3)) == .success)

    let (sawLocked, snapshot) = traceLock.withLock { (aSawLocked, trace) }
    // B holds coordinator.lock across down0 -> up0 (verified cross-thread with zero wall-clock sleep),
    // and A sees keycode 0 already cleared after B releases the lock.
    #expect(sawLocked)
    #expect(snapshot == ["B_down0", "B_up0"])
  }
}

@Test
func explicitModifierUpPreservesOtherViewsModifiers() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
  let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  let shift = CGEventFlags.maskShift.rawValue
  let cmd = CGEventFlags.maskCommand.rawValue
  let alt = CGEventFlags.maskAlternate.rawValue

  inputA.queue.sync {
    inputA.perform(["op": "key", "keycode": 56, "down": true, "flags": shift])
  }
  inputB.queue.sync {
    inputB.perform(["op": "key", "keycode": 55, "down": true, "flags": cmd])
    inputB.perform(["op": "key", "keycode": 58, "down": true, "flags": cmd | alt])
    inputB.perform(["op": "key", "keycode": 60, "down": true, "flags": cmd | alt | shift])
  }
  recA.reset()
  inputA.queue.sync {
    inputA.perform(["op": "key", "keycode": 56, "down": false, "flags": 0])
  }

  let events = recA.events
  try #require(events.count == 1)
  #expect(events[0].type == .flagsChanged && events[0].keycode == 56)
  #expect(events[0].flags == (cmd | alt | shift))
}

@Test
func releaseAllUsesCurrentCursorWhenAnotherViewMovedMouse() throws {
  let coordinator = ScreenInputHoldCoordinator()
  var liveCursor = CGPoint(x: 100, y: 100)
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(
    bounds: CGRect(x: 0, y: 0, width: 1000, height: 800),
    cursor: { liveCursor },
    coordinator: coordinator,
    recorder: recA
  )
  let (inputB, sinkB) = try makeInput(
    bounds: CGRect(x: 1000, y: 0, width: 1000, height: 800),
    cursor: { liveCursor },
    coordinator: coordinator,
    recorder: recB
  )
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  inputA.queue.sync {
    inputA.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 2])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    liveCursor = CGPoint(x: 1500, y: 400)
  }

  recA.reset()
  inputA.queue.sync { inputA.releaseAll() }

  let events = recA.events
  try #require(events.count == 1)
  #expect(events[0].type == .rightMouseUp)
  #expect(events[0].location == CGPoint(x: 1500, y: 400))
}

@Test
func gamepadReleaseDoesNotClobberLastMouseOwner() throws {
  let modes = ["disconnect", "buttonsZero", "setMouseOff"]
  for mode in modes {
    let coordinator = ScreenInputHoldCoordinator()
    var liveCursor = CGPoint(x: 200, y: 240)
    let recA = EventRecorder()
    let recB = EventRecorder()
    let sinkA = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
    let sinkB = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    let viewA = ScreenView(
      channel: Channel(fd: sinkA.fileDescriptor),
      options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90, "gamepadMouse": true],
      coordinator: coordinator
    )
    let viewB = ScreenView(
      channel: Channel(fd: sinkB.fileDescriptor),
      options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90],
      coordinator: coordinator
    )
    viewA.displayBounds = { _ in CGRect(x: 0, y: 0, width: 1000, height: 800) }
    viewB.displayBounds = { _ in CGRect(x: 1000, y: 0, width: 1000, height: 800) }
    viewA.input.isInputAllowed = { true }
    viewB.input.isInputAllowed = { true }
    viewA.input.currentLocation = { liveCursor }
    viewB.input.currentLocation = { liveCursor }
    viewA.input.deliver = { e, f in recA.append(e, flags: f) }
    viewB.input.deliver = { e, f in recB.append(e, flags: f) }

    viewA.input.queue.sync {
      viewA.input.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 1])
      viewA.input.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.3, "button": 0])
    }
    viewB.input.queue.sync {
      viewB.input.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
      liveCursor = CGPoint(x: 1500, y: 400)
    }

    recA.reset()
    viewA.input.queue.sync {
      switch mode {
      case "disconnect":
        viewA.input.perform(["op": "gamepad", "index": 0, "connected": false])
      case "buttonsZero":
        viewA.input.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
      default:
        viewA.input.pads.setMouse(false)
      }
    }
    let stopped = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      viewA.stop()
      stopped.signal()
    }
    try #require(stopped.wait(timeout: .now() + .seconds(3)) == .success)

    let events = recA.events
    try #require(events.count == 2)
    let rightUp = try #require(events.first { $0.type == .rightMouseUp })
    let leftUp = try #require(events.first { $0.type == .leftMouseUp })
    #expect(rightUp.location == CGPoint(x: 1500, y: 400))
    #expect(leftUp.location == CGPoint(x: 1500, y: 400))
  }
}

@Test
func scrollWithoutPointerMoveDoesNotClobberLastMouseOwner() throws {
  let coordinator = ScreenInputHoldCoordinator()
  var liveCursor = CGPoint(x: 100, y: 100)
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(
    bounds: CGRect(x: 0, y: 0, width: 1000, height: 800),
    cursor: { liveCursor },
    coordinator: coordinator,
    recorder: recA
  )
  let (inputB, sinkB) = try makeInput(
    bounds: CGRect(x: 1000, y: 0, width: 1000, height: 800),
    cursor: { liveCursor },
    coordinator: coordinator,
    recorder: recB
  )
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  inputA.queue.sync {
    inputA.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    liveCursor = CGPoint(x: 1500, y: 400)
  }
  // Same (0.1, 0.1) as A's last pointer -> needMove == false, must not update lastMouseOwner.
  inputA.queue.sync {
    inputA.perform(["op": "scroll", "x": 0.1, "y": 0.1, "dx": 0, "dy": 10])
    recA.reset()
    inputA.releaseAll()
  }

  let events = recA.events
  try #require(events.count == 1)
  #expect(events[0].type == .leftMouseUp)
  #expect(events[0].location == CGPoint(x: 1500, y: 400))
}

@Test
func p1ControlledOrderBlocksStaleDownAcrossAllSevenInputs() throws {
  struct InputCase {
    let label: String
    let downOp: [String: Any]
    let upOp: [String: Any]
    let matchesUp: (DeliveredEvent) -> Bool
  }

  let shift = CGEventFlags.maskShift.rawValue
  let cmd = CGEventFlags.maskCommand.rawValue
  let cases: [InputCase] = [
    InputCase(
      label: "leftMouse",
      downOp: ["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 0],
      upOp: ["op": "mouse", "type": "up", "x": 0.5, "y": 0.5, "button": 0],
      matchesUp: { $0.type == .leftMouseUp }
    ),
    InputCase(
      label: "rightMouse",
      downOp: ["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 2],
      upOp: ["op": "mouse", "type": "up", "x": 0.5, "y": 0.5, "button": 2],
      matchesUp: { $0.type == .rightMouseUp }
    ),
    InputCase(
      label: "middleMouse",
      downOp: ["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 1],
      upOp: ["op": "mouse", "type": "up", "x": 0.5, "y": 0.5, "button": 1],
      matchesUp: { $0.type == .otherMouseUp }
    ),
    InputCase(
      label: "KeyA",
      downOp: ["op": "key", "keycode": 0, "down": true],
      upOp: ["op": "key", "keycode": 0, "down": false],
      matchesUp: { $0.type == .keyUp && $0.keycode == 0 }
    ),
    InputCase(
      label: "KeyV",
      downOp: ["op": "key", "keycode": 9, "down": true],
      upOp: ["op": "key", "keycode": 9, "down": false],
      matchesUp: { $0.type == .keyUp && $0.keycode == 9 }
    ),
    InputCase(
      label: "ShiftL",
      downOp: ["op": "key", "keycode": 56, "down": true, "flags": shift],
      upOp: ["op": "key", "keycode": 56, "down": false, "flags": 0],
      matchesUp: { $0.type == .flagsChanged && $0.keycode == 56 }
    ),
    InputCase(
      label: "CmdL",
      downOp: ["op": "key", "keycode": 55, "down": true, "flags": cmd],
      upOp: ["op": "key", "keycode": 55, "down": false, "flags": 0],
      matchesUp: { $0.type == .flagsChanged && $0.keycode == 55 }
    ),
  ]

  for testCase in cases {
    let coordinator = ScreenInputHoldCoordinator()
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer)
    let serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient)
    let clientB = Channel(fd: bClient)
    defer {
      serverA.close()
      serverB.close()
      clientA.close()
      clientB.close()
    }

    let recA = EventRecorder()
    let recB = EventRecorder()
    let gateLock = NSLock()
    var pausedOnce = false
    let aPaused = DispatchSemaphore(value: 0)
    let aResume = DispatchSemaphore(value: 0)
    let bReady = DispatchSemaphore(value: 0)
    let aDone = DispatchSemaphore(value: 0)
    let bDone = DispatchSemaphore(value: 0)

    let viewA = ScreenView(
      channel: serverA,
      options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
      coordinator: coordinator
    )
    let viewB = ScreenView(
      channel: serverB,
      options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
      coordinator: coordinator
    )
    viewA.displayBounds = { _ in CGRect(x: 0, y: 0, width: 1000, height: 800) }
    viewB.displayBounds = { _ in CGRect(x: 0, y: 0, width: 1000, height: 800) }
    viewA.input.isInputAllowed = {
      let shouldPause = gateLock.withLock {
        if !pausedOnce {
          pausedOnce = true
          return true
        }
        return false
      }
      if shouldPause {
        aPaused.signal()
        _ = aResume.wait(timeout: .now() + .seconds(3))
      }
      return true
    }
    viewB.input.isInputAllowed = { true }
    viewA.input.deliver = { e, f in recA.append(e, flags: f) }
    viewB.input.deliver = { e, f in
      recB.append(e, flags: f)
      if recB.events.count == 2 { bReady.signal() }
    }

    DispatchQueue.global().async { viewA.run(); aDone.signal() }
    DispatchQueue.global().async { viewB.run(); bDone.signal() }

    clientA.sendJSON(3, testCase.downOp)
    try #require(aPaused.wait(timeout: .now() + .seconds(3)) == .success, Comment(rawValue: testCase.label))

    clientB.sendJSON(3, testCase.upOp)
    clientB.sendJSON(3, testCase.downOp)
    try #require(bReady.wait(timeout: .now() + .seconds(3)) == .success, Comment(rawValue: testCase.label))

    aResume.signal()
    viewA.input.queue.sync {}
    #expect(recA.events.isEmpty, Comment(rawValue: "A emitted events before close for \(testCase.label)"))

    clientA.close()
    try #require(aDone.wait(timeout: .now() + .seconds(3)) == .success, Comment(rawValue: testCase.label))
    #expect(recA.events.isEmpty, Comment(rawValue: "A emitted events for \(testCase.label)"))

    recB.reset()
    clientB.close()
    try #require(bDone.wait(timeout: .now() + .seconds(3)) == .success, Comment(rawValue: testCase.label))
    try #require(recB.events.count == 1, Comment(rawValue: "B release count for \(testCase.label)"))
    #expect(testCase.matchesUp(recB.events[0]), Comment(rawValue: "B release type for \(testCase.label)"))
  }
}

@Test
func p1NaturalTextBacklogAndEnterDownTruncatedAfterTakeover() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let (aServer, aClient) = try makeSocketPair()
  let (bServer, bClient) = try makeSocketPair()
  let serverA = Channel(fd: aServer)
  let serverB = Channel(fd: bServer)
  let clientA = Channel(fd: aClient)
  let clientB = Channel(fd: bClient)
  defer {
    serverA.close()
    serverB.close()
    clientA.close()
    clientB.close()
  }

  let stateLock = NSLock()
  var isInputAllowedCalls = 0
  var recordAfterB = false
  var aEventsAfterB: [DeliveredEvent] = []
  let aBacklogPaused = DispatchSemaphore(value: 0)
  let aResume = DispatchSemaphore(value: 0)
  let aFrameAck = DispatchSemaphore(value: 0)
  let bReady = DispatchSemaphore(value: 0)
  let aDone = DispatchSemaphore(value: 0)
  let bDone = DispatchSemaphore(value: 0)
  let recB = EventRecorder()

  let viewA = ScreenView(
    channel: serverA,
    options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  let viewB = ScreenView(
    channel: serverB,
    options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  // Pause A on text #2's isInputAllowed() so coordinator.lock is free for B while A's 24×1000B text + Enter.down sit queued.
  viewA.input.isInputAllowed = {
    let shouldPause = stateLock.withLock {
      isInputAllowedCalls += 1
      return isInputAllowedCalls == 2
    }
    if shouldPause {
      aBacklogPaused.signal()
      _ = aResume.wait(timeout: .now() + .seconds(3))
    }
    return true
  }
  viewB.input.isInputAllowed = { true }
  viewA.input.deliver = { event, flags in
    stateLock.withLock {
      if recordAfterB {
        aEventsAfterB.append(DeliveredEvent(
          type: event.type,
          flags: flags,
          eventFlags: event.flags.rawValue,
          keycode: event.getIntegerValueField(.keyboardEventKeycode),
          button: event.getIntegerValueField(.mouseEventButtonNumber),
          clickState: event.getIntegerValueField(.mouseEventClickState),
          location: event.location,
          userData: event.getIntegerValueField(.eventSourceUserData)
        ))
      }
    }
  }
  viewB.input.deliver = { e, f in
    recB.append(e, flags: f)
    if recB.events.count == 3 { bReady.signal() }
  }

  DispatchQueue.global().async { viewA.run(); aDone.signal() }
  DispatchQueue.global().async { viewB.run(); bDone.signal() }

  // Drain serverA responses until message 3 (frame) confirms all prior input ops were read and posted onto A.input.queue.
  DispatchQueue.global().async {
    while let (kind, _) = clientA.message(limit: 1 << 20) {
      if kind == 3 {
        aFrameAck.signal()
        return
      }
    }
  }

  let longText = String(repeating: "a", count: 1000)
  for _ in 0..<24 {
    clientA.sendJSON(3, ["op": "text", "text": longText])
  }
  clientA.sendJSON(3, ["op": "key", "keycode": 36, "down": true])
  clientA.send(1, Data())

  try #require(aBacklogPaused.wait(timeout: .now() + .seconds(3)) == .success)
  try #require(aFrameAck.wait(timeout: .now() + .seconds(3)) == .success)

  clientB.sendJSON(3, ["op": "key", "keycode": 36, "down": false])
  clientB.sendJSON(3, ["op": "key", "keycode": 36, "down": true])
  clientB.sendJSON(3, ["op": "key", "keycode": 0, "down": true])
  try #require(bReady.wait(timeout: .now() + .seconds(3)) == .success)

  stateLock.withLock { recordAfterB = true }
  aResume.signal()
  viewA.input.queue.sync {}
  #expect(stateLock.withLock { aEventsAfterB.isEmpty })

  clientA.close()
  try #require(aDone.wait(timeout: .now() + .seconds(3)) == .success)

  #expect(stateLock.withLock { aEventsAfterB.isEmpty })

  recB.reset()
  clientB.close()
  try #require(bDone.wait(timeout: .now() + .seconds(3)) == .success)

  let bEvents = recB.events
  try #require(bEvents.count == 2)
  #expect(bEvents.contains { $0.type == .keyUp && $0.keycode == 36 })
  #expect(bEvents.contains { $0.type == .keyUp && $0.keycode == 0 })
}

@Test
func p1PostReleaseWaitTimeoutTruncatesQueuedBacklog() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let sinkA = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  let sinkB = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  let recA = EventRecorder()
  let recB = EventRecorder()
  let queueBlocked = DispatchSemaphore(value: 0)
  let queueGate = DispatchSemaphore(value: 0)
  let stopDone = DispatchSemaphore(value: 0)
  let teardownDone = DispatchSemaphore(value: 0)

  let viewA = ScreenView(
    channel: Channel(fd: sinkA.fileDescriptor),
    options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  let (inputB, _) = (ScreenInput(channel: Channel(fd: sinkB.fileDescriptor), displayID: 0, coordinator: coordinator), sinkB)
  viewA.counted = true
  viewA.onDisplayOfItsOwn = true
  viewA.releaseWaitTimeout = 0.02
  viewA.endCurtain = {}
  viewA.endVirtualDisplay = { teardownDone.signal() }
  viewA.input.isInputAllowed = { true }
  viewA.input.deliver = { e, f in recA.append(e, flags: f) }
  inputB.isInputAllowed = { true }
  inputB.deliver = { e, f in recB.append(e, flags: f) }

  viewA.input.queue.async {
    queueBlocked.signal()
    _ = queueGate.wait(timeout: .now() + .seconds(3))
  }
  try #require(queueBlocked.wait(timeout: .now() + .seconds(3)) == .success)

  viewA.post(["op": "key", "keycode": 0, "down": true])
  viewA.post(["op": "text", "text": "z"])

  DispatchQueue.global().async {
    viewA.stop()
    stopDone.signal()
  }
  try #require(stopDone.wait(timeout: .now() + .seconds(3)) == .success)

  inputB.queue.sync {
    inputB.perform(["op": "key", "keycode": 0, "down": true])
  }

  queueGate.signal()
  try #require(teardownDone.wait(timeout: .now() + .seconds(3)) == .success)
  #expect(recA.events.isEmpty)

  recB.reset()
  inputB.queue.sync { inputB.releaseAll() }
  try #require(recB.events.count == 1)
  #expect(recB.events[0].type == .keyUp && recB.events[0].keycode == 0)
}

@Test
func p1LegitimateRetakeoverByOpenViewSucceeds() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let (aServer, aClient) = try makeSocketPair()
  let (bServer, bClient) = try makeSocketPair()
  let serverA = Channel(fd: aServer)
  let serverB = Channel(fd: bServer)
  let clientA = Channel(fd: aClient)
  let clientB = Channel(fd: bClient)
  defer {
    serverA.close()
    serverB.close()
    clientA.close()
    clientB.close()
  }

  let recA = EventRecorder()
  let recB = EventRecorder()
  let aDown = DispatchSemaphore(value: 0)
  let bReady = DispatchSemaphore(value: 0)
  let aRetake = DispatchSemaphore(value: 0)
  let aDone = DispatchSemaphore(value: 0)
  let bDone = DispatchSemaphore(value: 0)

  let viewA = ScreenView(
    channel: serverA,
    options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  let viewB = ScreenView(
    channel: serverB,
    options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
    coordinator: coordinator
  )
  viewA.input.isInputAllowed = { true }
  viewB.input.isInputAllowed = { true }
  viewA.input.deliver = { e, f in
    recA.append(e, flags: f)
    let count = recA.events.count
    if count == 1 { aDown.signal() }
    if count == 3 { aRetake.signal() }
  }
  viewB.input.deliver = { e, f in
    recB.append(e, flags: f)
    if recB.events.count == 2 { bReady.signal() }
  }

  DispatchQueue.global().async { viewA.run(); aDone.signal() }
  DispatchQueue.global().async { viewB.run(); bDone.signal() }

  clientA.sendJSON(3, ["op": "key", "keycode": 0, "down": true])
  try #require(aDown.wait(timeout: .now() + .seconds(3)) == .success)

  clientB.sendJSON(3, ["op": "key", "keycode": 0, "down": false])
  clientB.sendJSON(3, ["op": "key", "keycode": 0, "down": true])
  try #require(bReady.wait(timeout: .now() + .seconds(3)) == .success)

  clientA.sendJSON(3, ["op": "key", "keycode": 0, "down": false])
  clientA.sendJSON(3, ["op": "key", "keycode": 0, "down": true])
  try #require(aRetake.wait(timeout: .now() + .seconds(3)) == .success)

  recB.reset()
  clientB.close()
  try #require(bDone.wait(timeout: .now() + .seconds(3)) == .success)
  #expect(recB.events.isEmpty)

  recA.reset()
  clientA.close()
  try #require(aDone.wait(timeout: .now() + .seconds(3)) == .success)
  try #require(recA.events.count == 1)
  #expect(recA.events[0].type == .keyUp && recA.events[0].keycode == 0)
}

@Test
func p2SameConnectionDirectAndGamepadOverlapDualOrderAndFallbackUp() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
  let (inputB, sinkB) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recB)
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  // Order 1: gamepad disconnect -> direct up (total 2 ups, not 4).
  inputA.queue.sync {
    inputA.perform(["op": "mouse", "type": "down", "x": 0.3, "y": 0.3, "button": 0])
    inputA.perform(["op": "key", "keycode": 0x35, "down": true])
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2)])
    recA.reset()
    inputA.perform(["op": "gamepad", "index": 0, "connected": false])
    #expect(recA.events.isEmpty)
    inputA.perform(["op": "mouse", "type": "up", "x": 0.3, "y": 0.3, "button": 0])
    inputA.perform(["op": "key", "keycode": 0x35, "down": false])
  }
  let order1 = recA.events
  try #require(order1.count == 2)
  #expect(order1[0].type == .leftMouseUp)
  #expect(order1[1].type == .keyUp && order1[1].keycode == 0x35)

  // Order 2: direct up -> gamepad buttons:0 (no premature release; total 2 ups).
  inputA.queue.sync {
    inputA.perform(["op": "mouse", "type": "down", "x": 0.3, "y": 0.3, "button": 0])
    inputA.perform(["op": "key", "keycode": 0x35, "down": true])
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2)])
    recA.reset()
    inputA.perform(["op": "mouse", "type": "up", "x": 0.3, "y": 0.3, "button": 0])
    inputA.perform(["op": "key", "keycode": 0x35, "down": false])
    #expect(recA.events.isEmpty)
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
  }
  let order2 = recA.events
  try #require(order2.count == 2)
  #expect(order2[0].type == .leftMouseUp)
  #expect(order2[1].type == .keyUp && order2[1].keycode == 0x35)

  // Order 3: cross-connection fallback up clears both direct and gamepad ownership on A.
  inputA.queue.sync {
    inputA.perform(["op": "mouse", "type": "down", "x": 0.3, "y": 0.3, "button": 0])
    inputA.perform(["op": "key", "keycode": 0x35, "down": true])
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 0) | (1 << 2)])
  }
  recB.reset()
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "up", "x": 0.6, "y": 0.6, "button": 0])
    inputB.perform(["op": "key", "keycode": 0x35, "down": false])
  }
  try #require(recB.events.count == 2)
  #expect(recB.events[0].type == .leftMouseUp)
  #expect(recB.events[1].type == .keyUp && recB.events[1].keycode == 0x35)

  recA.reset()
  inputA.queue.sync {
    inputA.releaseAll()
  }
  #expect(recA.events.isEmpty)
}

@Test
func p2GamepadRightStickScrollSerializedAndSuppressedAfterStopOrTakeover() throws {
  // Part A: deliver runs under coordinator.lock and does not overwrite lastMouseOwner.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    var liveCursor = CGPoint(x: 100, y: 100)
    let recA = EventRecorder()
    let sinkA = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
    let sinkB = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }
    let viewA = ScreenView(
      channel: Channel(fd: sinkA.fileDescriptor),
      options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90, "gamepadMouse": true],
      coordinator: coordinator
    )
    let (inputB, _) = (ScreenInput(channel: Channel(fd: sinkB.fileDescriptor), displayID: 0, coordinator: coordinator), sinkB)
    viewA.displayBounds = { _ in CGRect(x: 0, y: 0, width: 1000, height: 800) }
    viewA.input.isInputAllowed = { true }
    viewA.input.currentLocation = { liveCursor }
    inputB.area = { CGRect(x: 1000, y: 0, width: 1000, height: 800) }
    inputB.isInputAllowed = { true }
    inputB.currentLocation = { liveCursor }
    inputB.deliver = { _, _ in }

    let lockCheck = NSLock()
    var blockedOnce = false
    let scrollEntered = DispatchSemaphore(value: 0)
    let scrollRelease = DispatchSemaphore(value: 0)
    viewA.input.deliver = { event, flags in
      if event.type == .scrollWheel {
        let shouldBlock = lockCheck.withLock {
          if !blockedOnce {
            blockedOnce = true
            return true
          }
          return false
        }
        if shouldBlock {
          scrollEntered.signal()
          _ = scrollRelease.wait(timeout: .now() + .seconds(3))
        }
      }
      recA.append(event, flags: flags)
    }

    viewA.input.queue.sync {
      viewA.input.perform(["op": "mouse", "type": "down", "x": 0.1, "y": 0.1, "button": 0])
    }
    inputB.queue.sync {
      inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
      liveCursor = CGPoint(x: 1500, y: 400)
    }

    viewA.input.queue.async {
      viewA.input.perform(["op": "gamepad", "index": 0, "connected": true, "rx": 1.0, "ry": 1.0])
      viewA.input.pads.move()
    }
    try #require(scrollEntered.wait(timeout: .now() + .seconds(3)) == .success)
    #expect(coordinator.isLocked)
    scrollRelease.signal()

    viewA.input.queue.sync {
      viewA.input.perform(["op": "gamepad", "index": 0, "connected": false])
      recA.reset()
      viewA.input.releaseAll()
    }
    let upEvents = recA.events
    try #require(upEvents.count == 1)
    #expect(upEvents[0].type == .leftMouseUp)
    #expect(upEvents[0].location == CGPoint(x: 1500, y: 400))
  }

  // Part B: suppressed after B takeover.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "rx": 1.0, "ry": 1.0])
      recA.reset()
    }
    inputB.queue.sync {
      inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    }
    recA.reset()
    inputA.queue.sync {
      inputA.pads.move()
      inputA.releaseAll()
    }
    #expect(recA.events.filter { $0.type == .scrollWheel }.isEmpty)
  }

  // Part C: suppressed after view.stop() marks stopped (even before releaseAll drains blocked queue).
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let sinkA = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
    defer { try? sinkA.close() }
    let viewA = ScreenView(
      channel: Channel(fd: sinkA.fileDescriptor),
      options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90, "gamepadMouse": true],
      coordinator: coordinator
    )
    viewA.counted = true
    viewA.onDisplayOfItsOwn = true
    viewA.releaseWaitTimeout = 0.02
    let teardownDone = DispatchSemaphore(value: 0)
    viewA.endCurtain = {}
    viewA.endVirtualDisplay = { teardownDone.signal() }
    viewA.input.isInputAllowed = { true }
    viewA.input.deliver = { e, f in recA.append(e, flags: f) }

    viewA.input.queue.sync {
      viewA.input.perform(["op": "gamepad", "index": 0, "connected": true, "rx": 1.0, "ry": 1.0])
    }
    let queueBlocked = DispatchSemaphore(value: 0)
    let queueGate = DispatchSemaphore(value: 0)
    viewA.input.queue.async {
      queueBlocked.signal()
      _ = queueGate.wait(timeout: .now() + .seconds(3))
    }
    try #require(queueBlocked.wait(timeout: .now() + .seconds(3)) == .success)

    let stopDone = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      viewA.stop()
      stopDone.signal()
    }
    try #require(stopDone.wait(timeout: .now() + .seconds(3)) == .success)

    recA.reset()
    viewA.input.pads.move()
    #expect(recA.events.filter { $0.type == .scrollWheel }.isEmpty)

    queueGate.signal()
    try #require(teardownDone.wait(timeout: .now() + .seconds(3)) == .success)
  }
}

@Test
func p1SupersededOpenViewReleasesOwnUntouchedHoldsWithoutHurtingTakeover() throws {
  let shift = CGEventFlags.maskShift.rawValue

  // Sub-scenario A: B emits only unrelated input (mouse move + ShiftL.down).
  // A's queued releases for its own untouched holds still release cleanly (with B's cursor & Shift bit).
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer)
    let serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient)
    let clientB = Channel(fd: bClient)
    defer {
      serverA.close()
      serverB.close()
      clientA.close()
      clientB.close()
    }

    var liveCursor = CGPoint(x: 200, y: 240)
    let recA = EventRecorder()
    let recB = EventRecorder()
    let lock = NSLock()
    var allowPause = false
    var pausedOnce = false
    let aDown = DispatchSemaphore(value: 0)
    let aReleasePaused = DispatchSemaphore(value: 0)
    let aReleaseResume = DispatchSemaphore(value: 0)
    let aFrameAck = DispatchSemaphore(value: 0)
    let bReady = DispatchSemaphore(value: 0)
    let aDone = DispatchSemaphore(value: 0)
    let bDone = DispatchSemaphore(value: 0)

    let viewA = ScreenView(
      channel: serverA,
      options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90, "gamepadMouse": true],
      coordinator: coordinator
    )
    let viewB = ScreenView(
      channel: serverB,
      options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
      coordinator: coordinator
    )
    viewA.displayBounds = { _ in CGRect(x: 0, y: 0, width: 1000, height: 800) }
    viewB.displayBounds = { _ in CGRect(x: 1000, y: 0, width: 1000, height: 800) }
    viewA.input.currentLocation = { liveCursor }
    viewB.input.currentLocation = { liveCursor }
    viewA.input.isInputAllowed = {
      let shouldPause = lock.withLock {
        if allowPause && !pausedOnce {
          pausedOnce = true
          return true
        }
        return false
      }
      if shouldPause {
        aReleasePaused.signal()
        _ = aReleaseResume.wait(timeout: .now() + .seconds(3))
      }
      return true
    }
    viewB.input.isInputAllowed = { true }
    viewA.input.deliver = { e, f in
      recA.append(e, flags: f)
      if recA.events.count == 3 { aDown.signal() }
    }
    viewB.input.deliver = { e, f in
      if e.type == .mouseMoved {
        liveCursor = CGPoint(x: 1500, y: 400)
      }
      recB.append(e, flags: f)
      if recB.events.count == 2 { bReady.signal() }
    }

    DispatchQueue.global().async { viewA.run(); aDone.signal() }
    DispatchQueue.global().async { viewB.run(); bDone.signal() }

    DispatchQueue.global().async {
      while let (kind, _) = clientA.message(limit: 1 << 20) {
        if kind == 3 {
          aFrameAck.signal()
          return
        }
      }
    }

    clientA.sendJSON(3, ["op": "key", "keycode": 0, "down": true])
    clientA.sendJSON(3, ["op": "mouse", "type": "down", "x": 0.2, "y": 0.3, "button": 0])
    clientA.sendJSON(3, ["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 2])
    try #require(aDown.wait(timeout: .now() + .seconds(3)) == .success)

    lock.withLock { allowPause = true }
    clientA.sendJSON(3, ["op": "key", "keycode": 0, "down": false])
    clientA.sendJSON(3, ["op": "mouse", "type": "up", "x": 0.2, "y": 0.3, "button": 0])
    clientA.sendJSON(3, ["op": "gamepad", "index": 0, "connected": false])
    clientA.send(1, Data())
    try #require(aReleasePaused.wait(timeout: .now() + .seconds(3)) == .success)
    try #require(aFrameAck.wait(timeout: .now() + .seconds(3)) == .success)

    // B moves mouse to (1500, 400) and holds ShiftL(56) without touching A's holds.
    clientB.sendJSON(3, ["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    clientB.sendJSON(3, ["op": "key", "keycode": 56, "down": true, "flags": shift])
    try #require(bReady.wait(timeout: .now() + .seconds(3)) == .success)

    recA.reset()
    aReleaseResume.signal()
    viewA.input.queue.sync {}

    let aReleased = recA.events
    try #require(aReleased.count == 3)
    let keyAUp = try #require(aReleased.first { $0.type == .keyUp && $0.keycode == 0 })
    #expect(keyAUp.flags == shift)
    let leftUp = try #require(aReleased.first { $0.type == .leftMouseUp })
    #expect(leftUp.location == CGPoint(x: 1500, y: 400))
    #expect(leftUp.flags == shift)
    #expect(aReleased.contains { $0.type == .keyUp && $0.keycode == 0x35 })

    recB.reset()
    clientB.close()
    try #require(bDone.wait(timeout: .now() + .seconds(3)) == .success)
    try #require(recB.events.count == 1)
    #expect(recB.events[0].type == .flagsChanged && recB.events[0].keycode == 56 && recB.events[0].flags == 0)

    recA.reset()
    clientA.close()
    try #require(aDone.wait(timeout: .now() + .seconds(3)) == .success)
    #expect(recA.events.isEmpty)
  }

  // Sub-scenario B: B takes over KeyA while A's KeyA.up is paused.
  // A's stale KeyA.up must emit 0 events and leave B's KeyA intact until B closes.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer)
    let serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient)
    let clientB = Channel(fd: bClient)
    defer {
      serverA.close()
      serverB.close()
      clientA.close()
      clientB.close()
    }

    let recA = EventRecorder()
    let recB = EventRecorder()
    let lock = NSLock()
    var allowPause = false
    var pausedOnce = false
    let aDown = DispatchSemaphore(value: 0)
    let aReleasePaused = DispatchSemaphore(value: 0)
    let aReleaseResume = DispatchSemaphore(value: 0)
    let aFrameAck = DispatchSemaphore(value: 0)
    let bReady = DispatchSemaphore(value: 0)
    let aDone = DispatchSemaphore(value: 0)
    let bDone = DispatchSemaphore(value: 0)

    let viewA = ScreenView(
      channel: serverA,
      options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
      coordinator: coordinator
    )
    let viewB = ScreenView(
      channel: serverB,
      options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
      coordinator: coordinator
    )
    viewA.input.isInputAllowed = {
      let shouldPause = lock.withLock {
        if allowPause && !pausedOnce {
          pausedOnce = true
          return true
        }
        return false
      }
      if shouldPause {
        aReleasePaused.signal()
        _ = aReleaseResume.wait(timeout: .now() + .seconds(3))
      }
      return true
    }
    viewB.input.isInputAllowed = { true }
    viewA.input.deliver = { e, f in
      recA.append(e, flags: f)
      if recA.events.count == 1 { aDown.signal() }
    }
    viewB.input.deliver = { e, f in
      recB.append(e, flags: f)
      if recB.events.count == 2 { bReady.signal() }
    }

    DispatchQueue.global().async { viewA.run(); aDone.signal() }
    DispatchQueue.global().async { viewB.run(); bDone.signal() }

    DispatchQueue.global().async {
      while let (kind, _) = clientA.message(limit: 1 << 20) {
        if kind == 3 {
          aFrameAck.signal()
          return
        }
      }
    }

    clientA.sendJSON(3, ["op": "key", "keycode": 0, "down": true])
    try #require(aDown.wait(timeout: .now() + .seconds(3)) == .success)

    lock.withLock { allowPause = true }
    clientA.sendJSON(3, ["op": "key", "keycode": 0, "down": false])
    clientA.send(1, Data())
    try #require(aReleasePaused.wait(timeout: .now() + .seconds(3)) == .success)
    try #require(aFrameAck.wait(timeout: .now() + .seconds(3)) == .success)

    clientB.sendJSON(3, ["op": "key", "keycode": 0, "down": false])
    clientB.sendJSON(3, ["op": "key", "keycode": 0, "down": true])
    try #require(bReady.wait(timeout: .now() + .seconds(3)) == .success)

    recA.reset()
    aReleaseResume.signal()
    viewA.input.queue.sync {}
    #expect(recA.events.isEmpty)

    // A stale mouse move queued before B's takeover must also emit 0 events.
    let staleMoveSeq = viewA.input.openedSeq
    viewA.input.queue.sync {
      viewA.input.perform(["op": "mouse", "type": "move", "x": 0.1, "y": 0.1], seq: staleMoveSeq)
    }
    #expect(recA.events.isEmpty)

    recB.reset()
    clientB.close()
    try #require(bDone.wait(timeout: .now() + .seconds(3)) == .success)
    try #require(recB.events.count == 1)
    #expect(recB.events[0].type == .keyUp && recB.events[0].keycode == 0)

    recA.reset()
    clientA.close()
    try #require(aDone.wait(timeout: .now() + .seconds(3)) == .success)
    #expect(recA.events.isEmpty)
  }
}

@Test
func p1SingleConnectionFireAndCloseDeliversAllInputs() throws {
  let coordinator = ScreenInputHoldCoordinator()
  // Seed prior activity from another view B so newly opened A proves openedSeq > prior latestDeliveredSeq.
  let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
  defer { try? sinkB.close() }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "move", "x": 0.1, "y": 0.1])
  }

  let scenarios: [(name: String, ops: [[String: Any]], expectedCount: Int)] = [
    (
      "click",
      [
        ["op": "mouse", "type": "move", "x": 0.3, "y": 0.4],
        ["op": "mouse", "type": "down", "x": 0.3, "y": 0.4, "button": 0],
        ["op": "mouse", "type": "up", "x": 0.3, "y": 0.4, "button": 0],
      ],
      3
    ),
    (
      "enter",
      [
        ["op": "key", "keycode": 36, "down": true],
        ["op": "key", "keycode": 36, "down": false],
      ],
      2
    ),
    (
      "text40",
      [["op": "text", "text": String(repeating: "a", count: 40)]],
      4
    ),
    (
      "text2000",
      [["op": "text", "text": String(repeating: "b", count: 2000)]],
      200
    ),
  ]

  for iteration in 0..<5 {
    for scenario in scenarios {
      let (serverFd, clientFd) = try makeSocketPair()
      let server = Channel(fd: serverFd)
      let client = Channel(fd: clientFd)
      defer {
        server.close()
        client.close()
      }

      let rec = EventRecorder()
      let done = DispatchSemaphore(value: 0)
      let view = ScreenView(
        channel: server,
        options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90],
        coordinator: coordinator
      )
      if scenario.name == "text2000" { view.releaseWaitTimeout = 10.0 }
      view.input.isInputAllowed = { true }
      view.input.deliver = { e, f in rec.append(e, flags: f) }
      DispatchQueue.global().async { view.run(); done.signal() }

      for op in scenario.ops {
        client.sendJSON(3, op)
      }
      client.close()
      try #require(done.wait(timeout: .now() + .seconds(3)) == .success, Comment(rawValue: "\(scenario.name)#\(iteration)"))
      #expect(rec.events.count == scenario.expectedCount, Comment(rawValue: "\(scenario.name)#\(iteration)"))
    }
  }
}

@Test
func p1GamepadTakeTOCTOUPreventsTimerLeakAndStateCorruption() throws {
  // Sequence A: markStopped() fires inside currentLocation() during press(.a) -> timer must not start.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    defer { try? sinkA.close() }

    let lock = NSLock()
    var stoppedOnce = false
    inputA.currentLocation = {
      let shouldStop = lock.withLock {
        if !stoppedOnce {
          stoppedOnce = true
          return true
        }
        return false
      }
      if shouldStop { inputA.markStopped() }
      return CGPoint(x: 200, y: 300)
    }

    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 0, "lx": 0.8])
      #expect(!inputA.pads.isTicking)
    }
  }

  // Sequence B: B delivers a higher seq inside A's currentLocation() during press(.a) ->
  // 0 events, no timer leak, no resurrected stick axis after unrelated direct key, and fresh A rising edge works.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    let lock = NSLock()
    var tookOverOnce = false
    inputA.currentLocation = {
      let shouldTakeOver = lock.withLock {
        if !tookOverOnce {
          tookOverOnce = true
          return true
        }
        return false
      }
      if shouldTakeOver {
        inputB.queue.sync {
          inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
        }
      }
      return CGPoint(x: 200, y: 300)
    }

    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 0, "lx": 0.8])
      #expect(recA.events.isEmpty)
      #expect(!inputA.pads.isTicking)

      inputA.perform(["op": "key", "keycode": 0, "down": true])
      recA.reset()
      inputA.pads.move()
      #expect(recA.events.isEmpty)

      recA.reset()
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 0])
      #expect(recA.events.count == 1)
      #expect(recA.events.first?.type == .leftMouseDown)
    }
  }
}

@Test
func p2ReleasingOwnHoldDoesNotTruncateOtherViewsTextOrGamepad() throws {
  let coordinator = ScreenInputHoldCoordinator()
  var liveCursor = CGPoint(x: 200, y: 240)
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(
    gamepadMouse: true,
    bounds: CGRect(x: 0, y: 0, width: 1000, height: 800),
    cursor: { liveCursor },
    coordinator: coordinator,
    recorder: recA
  )
  let (inputB, sinkB) = try makeInput(
    gamepadMouse: true,
    bounds: CGRect(x: 1000, y: 0, width: 1000, height: 800),
    cursor: { liveCursor },
    coordinator: coordinator,
    recorder: recB
  )
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  // A holds KeyZ(6), leftMouse at (0.2, 0.3), rightMouse at (0.2, 0.3), and gamepad Esc(0x35).
  inputA.queue.sync {
    inputA.perform(["op": "key", "keycode": 6, "down": true])
    inputA.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.3, "button": 0])
    inputA.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.3, "button": 2])
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 2])
  }

  // B moves cursor to (1500, 400) and pushes left stick; pre-allocate B's text ops BEFORE A releases.
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    liveCursor = CGPoint(x: 1500, y: 400)
    inputB.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.8])
  }
  let bTextSeqs = (0..<5).map { _ in inputB.allocateInputSeq() }

  // A releases its own KeyZ, leftMouse, and gamepad Esc with HIGHER seqs than B's queued text/stick.
  recA.reset()
  inputA.queue.sync {
    inputA.perform(["op": "key", "keycode": 6, "down": false])
    inputA.perform(["op": "mouse", "type": "up", "x": 0.2, "y": 0.3, "button": 0])
    inputA.perform(["op": "gamepad", "index": 0, "connected": false])
  }
  let aEvents = recA.events
  try #require(aEvents.count == 3)
  #expect(aEvents.contains { $0.type == .keyUp && $0.keycode == 6 })
  let aLeftUp = try #require(aEvents.first { $0.type == .leftMouseUp })
  #expect(aLeftUp.location == CGPoint(x: 1500, y: 400))
  #expect(aEvents.contains { $0.type == .keyUp && $0.keycode == 0x35 })

  // B's earlier-sequenced text ops and left-stick moves must deliver with 0 truncation.
  recB.reset()
  inputB.queue.sync {
    for seq in bTextSeqs {
      inputB.perform(["op": "text", "text": "hello"], seq: seq)
    }
    inputB.pads.move()
  }
  let bTextEvents = recB.events.filter { $0.type == .keyDown || $0.type == .keyUp }
  #expect(bTextEvents.count == 10)
  #expect(recB.events.contains { $0.type == .mouseMoved })

  // A's remaining rightMouse still releases at B's liveCursor, proving A's leftMouseUp did not clobber lastMouseOwner.
  recA.reset()
  inputA.queue.sync {
    inputA.releaseAll()
  }
  try #require(recA.events.count == 1)
  #expect(recA.events[0].type == .rightMouseUp)
  #expect(recA.events[0].location == CGPoint(x: 1500, y: 400))
}

@Test
func p2LeftStickTakeoverBlocksStaleClickWhileRightStickScrollDoesNotAdvanceOrder() throws {
  // Part A: B's left-stick move advances order and blocks A's earlier-sequenced leftMouseDown.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recB)
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    let staleSeq = inputA.allocateInputSeq()
    inputB.queue.sync {
      inputB.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.8])
      inputB.pads.move()
    }
    #expect(recB.events.contains { $0.type == .mouseMoved })

    recA.reset()
    inputA.queue.sync {
      inputA.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 0], seq: staleSeq)
    }
    #expect(recA.events.isEmpty)
  }

  // Part B: A's right-stick scroll does not advance order, so B's earlier-sequenced op still delivers.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    let earlierSeq = inputB.allocateInputSeq()
    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "rx": 1.0, "ry": 1.0])
      inputA.pads.move()
    }
    #expect(recA.events.contains { $0.type == .scrollWheel })

    recB.reset()
    inputB.queue.sync {
      inputB.perform(["op": "key", "keycode": 0, "down": true], seq: earlierSeq)
    }
    try #require(recB.events.count == 1)
    #expect(recB.events[0].type == .keyDown && recB.events[0].keycode == 0)
  }
}

@Test
func p1SingleViewTimeoutAbortsQueuedBacklogAndClipboardDropPredicate() throws {
  // Part A: single view (no view B) stop() timeout sets aborted and drops queued backlog.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let sink = try FileHandle(forWritingTo: URL(fileURLWithPath: "/dev/null"))
    defer { try? sink.close() }

    let rec = EventRecorder()
    let queueBlocked = DispatchSemaphore(value: 0)
    let queueGate = DispatchSemaphore(value: 0)
    let stopDone = DispatchSemaphore(value: 0)
    let teardownDone = DispatchSemaphore(value: 0)

    let view = ScreenView(
      channel: Channel(fd: sink.fileDescriptor),
      options: ["synthetic": "still", "maxWidth": 160, "maxHeight": 90],
      coordinator: coordinator
    )
    view.counted = true
    view.onDisplayOfItsOwn = true
    view.releaseWaitTimeout = 0.02
    view.endCurtain = {}
    view.endVirtualDisplay = { teardownDone.signal() }
    view.input.isInputAllowed = { true }
    view.input.deliver = { e, f in rec.append(e, flags: f) }

    view.input.queue.async {
      queueBlocked.signal()
      _ = queueGate.wait(timeout: .now() + .seconds(3))
    }
    try #require(queueBlocked.wait(timeout: .now() + .seconds(3)) == .success)

    view.post(["op": "key", "keycode": 0, "down": true])
    view.post(["op": "text", "text": "z"])

    DispatchQueue.global().async {
      view.stop()
      stopDone.signal()
    }
    try #require(stopDone.wait(timeout: .now() + .seconds(3)) == .success)
    #expect(view.input.isAborted)

    queueGate.signal()
    try #require(teardownDone.wait(timeout: .now() + .seconds(3)) == .success)
    #expect(rec.events.isEmpty)
  }

  // Part B: all 5 Clipboard.shouldDropSet state combinations.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    let seqA = inputA.allocateInputSeq()
    // 1) Single-connection EOF without takeover -> allow.
    inputA.markStopped()
    #expect(!Clipboard.shouldDropSet(input: inputA, paste: true, seq: seqA))

    // 2) Aborted -> drop.
    inputA.markAborted()
    #expect(Clipboard.shouldDropSet(input: inputA, paste: false, seq: seqA))

    // 3) Stopped + B delivered after A.openedSeq -> drop.
    let (inputC, sinkC) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer { try? sinkC.close() }
    let seqC = inputC.allocateInputSeq()
    inputC.markStopped()
    inputB.queue.sync {
      inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    }
    #expect(Clipboard.shouldDropSet(input: inputC, paste: false, seq: seqC))

    // 4) Open view, paste == true, superseded -> drop.
    let (inputD, sinkD) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer { try? sinkD.close() }
    let seqD = inputD.allocateInputSeq()
    inputB.queue.sync {
      inputB.perform(["op": "mouse", "type": "move", "x": 0.6, "y": 0.6])
    }
    #expect(Clipboard.shouldDropSet(input: inputD, paste: true, seq: seqD))

    // 5) Open view, paste == false, superseded -> drop (consistent with commitClipboardWrite).
    #expect(Clipboard.shouldDropSet(input: inputD, paste: false, seq: seqD))
  }
}

@Test
func p1GamepadTickStoppedAndSupersededPreservesCarryAndNeverResurrects() throws {
  // Part A: markStopped() during isInputAllowed() blocks tick emission; B takeover during isInputAllowed() blocks emission and preserves carry/wheel.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    defer {
      try? sinkA.close()
    }

    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.5, "ry": 1.0])
    }
    recA.reset()
    inputA.isInputAllowed = {
      inputA.markStopped()
      return true
    }
    inputA.queue.sync {
      inputA.pads.move()
    }
    #expect(recA.events.isEmpty)
    #expect(!inputA.pads.isTicking)

    // Fresh view for takeover during isInputAllowed(): verify 0 events and carry.x.rest == 0.
    let coord2 = ScreenInputHoldCoordinator()
    let recA2 = EventRecorder()
    let (inputA2, sinkA2) = try makeInput(gamepadMouse: true, coordinator: coord2, recorder: recA2)
    let (inputB2, sinkB2) = try makeInput(coordinator: coord2, recorder: EventRecorder())
    defer {
      try? sinkA2.close()
      try? sinkB2.close()
    }
    inputA2.queue.sync {
      inputA2.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.5, "ry": 1.0])
    }
    recA2.reset()
    let lock = NSLock()
    var tookOver = false
    inputA2.isInputAllowed = {
      let fire = lock.withLock {
        if !tookOver {
          tookOver = true
          return true
        }
        return false
      }
      if fire {
        inputB2.queue.sync {
          inputB2.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
        }
      }
      return true
    }
    inputA2.queue.sync {
      inputA2.pads.move()
    }
    #expect(recA2.events.isEmpty)
    #expect(inputA2.carry.x.rest == 0.0)
    #expect(inputA2.carry.y.rest == 0.0)
    #expect(!inputA2.pads.isTicking)
  }

  // Part B: B takes over then A presses unrelated direct key Z -> old 60 Hz stick MUST NOT resurrect
  // (both when a tick ran in between and when both ops ran between ticks).
  for runIntermediateTick in [true, false] {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.8, "ry": 1.0])
    }
    inputB.queue.sync {
      inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    }
    if runIntermediateTick {
      recA.reset()
      inputA.queue.sync { inputA.pads.move() }
      #expect(recA.events.isEmpty)
      #expect(!inputA.pads.isTicking)
    }

    // A presses unrelated direct key Z (switches latestOwner back to A; prevOtherOwnerSeq remembers B).
    inputA.queue.sync {
      inputA.perform(["op": "key", "keycode": 6, "down": true])
    }
    recA.reset()
    inputA.queue.sync {
      inputA.pads.move()
    }
    #expect(recA.events.isEmpty, Comment(rawValue: "intermediateTick=\(runIntermediateTick)"))
    #expect(!inputA.pads.isTicking, Comment(rawValue: "intermediateTick=\(runIntermediateTick)"))

    // A fresh gamepad packet with newer seq restarts the timer and moves again.
    recA.reset()
    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.9, "ry": 1.0])
      #expect(inputA.pads.isTicking)
      inputA.pads.move()
      inputA.releaseAll()
    }
    #expect(recA.events.contains { $0.type == .mouseMoved })
    #expect(recA.events.contains { $0.type == .scrollWheel })
  }

  // Part C: takeover inside delta (while coordinator.lock would block B) -> test lock-protected check using B move before lock.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }
    let staleSeq = inputA.allocateInputSeq()
    inputB.queue.sync {
      inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    }
    inputA.queue.sync {
      let accepted = inputA.performGamepadMove(
        to: CGPoint(x: 300, y: 300),
        delta: { (dx: 10, dy: 0) },
        mouseMask: 0,
        seq: staleSeq
      )
      #expect(!accepted)
    }
    #expect(recA.events.isEmpty)
  }

  // Part D (Opus R3 P2 #2): pure right-stick scroll (lx == 0, ly == 0) stopped during isInputAllowed()
  // must emit 0 scrollWheel events and stop the timer (kills rejectIfStopped: false mutant).
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    defer { try? sinkA.close() }

    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "rx": 1.0, "ry": 1.0])
    }
    recA.reset()
    inputA.isInputAllowed = {
      inputA.markStopped()
      return true
    }
    inputA.queue.sync {
      inputA.pads.move()
    }
    #expect(recA.events.filter { $0.type == .scrollWheel }.isEmpty)
    #expect(recA.events.isEmpty)
    #expect(!inputA.pads.isTicking)
  }

  // Part E (Astra R2 P1-2): multi-gamepad takeover clears stale sticks and cached `at` in take()
  // before reading `was` or overwriting `lastOpSeq`.
  do {
    // Sub-scenario 1: disconnect pad 1 only -> cancels pad 0 stale sticks/timer, releases X(0x35) without advancing order.
    let coordinator = ScreenInputHoldCoordinator()
    var liveCursor = CGPoint(x: 200, y: 300)
    let recA = EventRecorder()
    let recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(
      gamepadMouse: true,
      bounds: CGRect(x: 0, y: 0, width: 1200, height: 800),
      cursor: { liveCursor },
      coordinator: coordinator,
      recorder: recA
    )
    let (inputB, sinkB) = try makeInput(
      bounds: CGRect(x: 0, y: 0, width: 1200, height: 800),
      cursor: { liveCursor },
      coordinator: coordinator,
      recorder: recB
    )
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 1, "connected": true, "buttons": 1 << 2])
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.5, "ry": 1.0])
      inputA.pads.move()

      inputB.queue.sync {
        liveCursor = CGPoint(x: 899.1, y: 639.2)
        inputB.perform(["op": "mouse", "type": "move", "x": 0.75, "y": 0.8])
      }
      let bTextSeq = inputB.allocateInputSeq()

      recA.reset()
      inputA.perform(["op": "gamepad", "index": 1, "connected": false])
      #expect(recA.events.count == 1)
      #expect(recA.events.first?.type == .keyUp && recA.events.first?.keycode == 0x35)
      #expect(!inputA.pads.isTicking)

      recA.reset()
      inputA.pads.move()
      #expect(recA.events.isEmpty)

      recB.reset()
      inputB.queue.sync {
        inputB.perform(["op": "text", "text": "ok"], seq: bTextSeq)
      }
      #expect(recB.events.count == 2)
    }
  }

  do {
    // Sub-scenario 2: fresh pad 0 stick packet after takeover starts from B's live cursor, not stale `at`.
    let coordinator = ScreenInputHoldCoordinator()
    var liveCursor = CGPoint(x: 200, y: 300)
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(
      gamepadMouse: true,
      bounds: CGRect(x: 0, y: 0, width: 1200, height: 800),
      cursor: { liveCursor },
      coordinator: coordinator,
      recorder: recA
    )
    let (inputB, sinkB) = try makeInput(
      bounds: CGRect(x: 0, y: 0, width: 1200, height: 800),
      cursor: { liveCursor },
      coordinator: coordinator,
      recorder: EventRecorder()
    )
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 1, "connected": true, "buttons": 1 << 2])
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.5, "ry": 1.0])
      inputA.pads.move()

      inputB.queue.sync {
        liveCursor = CGPoint(x: 899.1, y: 639.2)
        inputB.perform(["op": "mouse", "type": "move", "x": 0.75, "y": 0.8])
      }

      recA.reset()
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 0.5])
      inputA.pads.move()
      inputA.releaseAll()
    }
    let moveEvent = try #require(recA.events.first { $0.type == .mouseMoved })
    #expect(moveEvent.location.x > 900)
  }

  // Part F (Astra R3): B takes over while A's take() is paused inside releaseOwnedGamepadKey's isInputAllowed().
  for disconnect in [true, false] {
    let coordinator = ScreenInputHoldCoordinator()
    var liveCursor = CGPoint(x: 200, y: 300)
    let recA = EventRecorder()
    let recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(
      gamepadMouse: true,
      bounds: CGRect(x: 0, y: 0, width: 1200, height: 800),
      cursor: { liveCursor },
      coordinator: coordinator,
      recorder: recA
    )
    let (inputB, sinkB) = try makeInput(
      bounds: CGRect(x: 0, y: 0, width: 1200, height: 800),
      cursor: { liveCursor },
      coordinator: coordinator,
      recorder: recB
    )
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    let bBlocked = DispatchSemaphore(value: 0)
    let bReleaseMove = DispatchSemaphore(value: 0)
    let bMoved = DispatchSemaphore(value: 0)
    let bReleaseText = DispatchSemaphore(value: 0)
    let bTextDone = DispatchSemaphore(value: 0)
    let allowLock = NSLock()
    var armReleasePause = false
    var armedAllowCalls = 0

    inputB.deliver = { e, f in
      recB.append(e, flags: f)
      if e.type == .mouseMoved {
        bMoved.signal()
      }
    }
    inputA.isInputAllowed = {
      let shouldPause = allowLock.withLock {
        guard armReleasePause else { return false }
        armedAllowCalls += 1
        return armedAllowCalls == 2
      }
      if shouldPause {
        bReleaseMove.signal()
        _ = bMoved.wait(timeout: .now() + .seconds(3))
      }
      return true
    }

    inputB.queue.async {
      bBlocked.signal()
      _ = bReleaseMove.wait(timeout: .now() + .seconds(3))
      liveCursor = CGPoint(x: 899.1, y: 639.2)
    }
    try #require(bBlocked.wait(timeout: .now() + .seconds(3)) == .success)

    try inputA.queue.sync {
      if disconnect {
        inputA.perform(["op": "gamepad", "index": 1, "connected": true, "buttons": 1 << 2])
        inputA.perform(["op": "gamepad", "index": 0, "connected": true, "lx": 1.0, "ry": 1.0])
      } else {
        inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 2, "lx": 1.0, "ry": 1.0])
      }
      inputA.pads.move()

      inputB.post(["op": "mouse", "type": "move", "x": 0.9, "y": 0.8])
      if disconnect {
        inputB.queue.async { _ = bReleaseText.wait(timeout: .now() + .seconds(3)) }
        inputB.post(["op": "text", "text": "B"])
        inputB.queue.async { bTextDone.signal() }
      }

      allowLock.withLock { armReleasePause = true }
      recA.reset()
      if disconnect {
        inputA.perform(["op": "gamepad", "index": 1, "connected": false])
        #expect(recA.events.count == 1)
        #expect(recA.events.first?.type == .keyUp && recA.events.first?.keycode == 0x35)
        #expect(!inputA.pads.isTicking)

        recA.reset()
        inputA.pads.move()
        #expect(recA.events.isEmpty)

        bReleaseText.signal()
        try #require(bTextDone.wait(timeout: .now() + .seconds(3)) == .success)
        #expect(recB.events.filter { $0.type == .keyDown || $0.type == .keyUp }.count == 2)
      } else {
        inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0, "lx": 1.0])
        recA.reset()
        inputA.pads.move()
        let moveEvent = try #require(recA.events.first { $0.type == .mouseMoved })
        #expect(moveEvent.location.x > 900)
        inputA.releaseAll()
      }
    }
  }
}

@Test
func p1ClipboardSetAtomicAdmissionAndGenerationGuardsPaste() throws {
  let boardName = NSPasteboard.Name("fail.still.helper.test.\(UUID().uuidString)")
  let board = NSPasteboard(name: boardName)
  defer { board.releaseGlobally() }

  func textPayload(_ text: String, paste: Bool) -> Data {
    Data([paste ? 1 : 0, 1]) + Data(text.utf8)
  }

  // Race A: aborted and stopped+superseded clipboard writes must not touch the pasteboard.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    let clipA = Clipboard(channel: inputA.channel, input: inputA)
    clipA.pasteboard = board
    clipA.isScreenLocked = { false }
    board.clearContents()
    board.setString("initial", forType: .string)

    inputA.markAborted()
    clipA.set(textPayload("from-aborted-A", paste: false))
    inputA.queue.sync {}
    #expect(board.string(forType: .string) == "initial")

    let (inputC, sinkC) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer { try? sinkC.close() }
    let clipC = Clipboard(channel: inputC.channel, input: inputC)
    clipC.pasteboard = board
    clipC.isScreenLocked = { false }
    let gateBlocked = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    inputC.queue.async {
      gateBlocked.signal()
      _ = gateRelease.wait(timeout: .now() + .seconds(3))
    }
    try #require(gateBlocked.wait(timeout: .now() + .seconds(3)) == .success)

    clipC.set(textPayload("from-stopped-C", paste: false))
    inputC.markStopped()
    inputB.queue.sync {
      inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    }
    gateRelease.signal()
    inputC.queue.sync {}
    #expect(board.string(forType: .string) == "initial")
  }

  // Single-connection EOF without takeover must still write the pasteboard.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let (inputSolo, sinkSolo) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer { try? sinkSolo.close() }
    let clipSolo = Clipboard(channel: inputSolo.channel, input: inputSolo)
    clipSolo.pasteboard = board
    clipSolo.isScreenLocked = { false }
    let gateBlocked = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    inputSolo.queue.async {
      gateBlocked.signal()
      _ = gateRelease.wait(timeout: .now() + .seconds(3))
    }
    try #require(gateBlocked.wait(timeout: .now() + .seconds(3)) == .success)
    clipSolo.set(textPayload("from-solo-eof", paste: false))
    inputSolo.markStopped()
    gateRelease.signal()
    inputSolo.queue.sync {}
    #expect(board.string(forType: .string) == "from-solo-eof")
  }

  // Race B: A's stale set(EOF) cannot overwrite B's board, and C advancing clipboardGeneration cancels B's pending ⌘V.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    let (inputC, sinkC) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
      try? sinkC.close()
    }

    let clipA = Clipboard(channel: inputA.channel, input: inputA)
    let clipB = Clipboard(channel: inputB.channel, input: inputB)
    let clipC = Clipboard(channel: inputC.channel, input: inputC)
    clipA.pasteboard = board
    clipB.pasteboard = board
    clipC.pasteboard = board
    clipA.isScreenLocked = { false }
    clipB.isScreenLocked = { false }
    clipC.isScreenLocked = { false }

    let aBlocked = DispatchSemaphore(value: 0)
    let aRelease = DispatchSemaphore(value: 0)
    inputA.queue.async {
      aBlocked.signal()
      _ = aRelease.wait(timeout: .now() + .seconds(3))
    }
    try #require(aBlocked.wait(timeout: .now() + .seconds(3)) == .success)

    clipA.set(textPayload("stale-A", paste: false))
    inputA.markStopped()

    let bPastePaused = DispatchSemaphore(value: 0)
    let bPasteResume = DispatchSemaphore(value: 0)
    inputB.isInputAllowed = {
      bPastePaused.signal()
      _ = bPasteResume.wait(timeout: .now() + .seconds(3))
      return true
    }
    clipB.set(textPayload("fresh-B", paste: true))
    try #require(bPastePaused.wait(timeout: .now() + .seconds(3)) == .success)

    // Release A while B is paused in paste.isInputAllowed: board must stay "fresh-B".
    aRelease.signal()
    inputA.queue.sync {}
    #expect(board.string(forType: .string) == "fresh-B")

    // Resume B without C interfering: B pastes "fresh-B" with ⌘V (down + up).
    bPasteResume.signal()
    inputB.queue.sync {}
    #expect(recB.events.count == 2)
    #expect(recB.events.allSatisfy { $0.keycode == 0x09 })

    // Now test generation mismatch: C writes after B wrote and before B's paste finishes -> B emits 0 ⌘V.
    recB.reset()
    let bPastePaused2 = DispatchSemaphore(value: 0)
    let bPasteResume2 = DispatchSemaphore(value: 0)
    inputB.isInputAllowed = {
      bPastePaused2.signal()
      _ = bPasteResume2.wait(timeout: .now() + .seconds(3))
      return true
    }
    clipB.set(textPayload("second-B", paste: true))
    try #require(bPastePaused2.wait(timeout: .now() + .seconds(3)) == .success)

    clipC.set(textPayload("override-C", paste: false))
    inputC.queue.sync {}
    #expect(board.string(forType: .string) == "override-C")

    bPasteResume2.signal()
    inputB.queue.sync {}
    #expect(recB.events.isEmpty)
  }

  // Race C (Opus R3 P2 #1): commitClipboardWrite itself rejects under coordinator.lock when B advanced seq.
  do {
    let coordinator = ScreenInputHoldCoordinator()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: EventRecorder())
    defer {
      try? sinkA.close()
      try? sinkB.close()
    }

    board.clearContents()
    board.setString("baseline", forType: .string)
    let staleSeq = inputA.allocateInputSeq()
    inputB.queue.sync {
      inputB.perform(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5])
    }

    var writeInvoked = false
    let gen = coordinator.commitClipboardWrite(
      owner: inputA.ownerID,
      openedSeq: inputA.openedSeq,
      seq: staleSeq,
      isStopped: { inputA.isStopped },
      isAborted: { inputA.isAborted }
    ) {
      writeInvoked = true
      board.clearContents()
      board.setString("stale-commit", forType: .string)
      return true
    }
    #expect(gen == nil)
    #expect(!writeInvoked)
    #expect(board.string(forType: .string) == "baseline")
  }
}

@Test
func p1OwnReleasePreservesOtherViewsShiftAcrossKeyMouseAndGamepad() throws {
  let coordinator = ScreenInputHoldCoordinator()
  let shift = CGEventFlags.maskShift.rawValue
  let recA = EventRecorder()
  let recB = EventRecorder()
  let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
  let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
  defer {
    try? sinkA.close()
    try? sinkB.close()
  }

  // A holds KeyZ(6), leftMouse, gamepad B(rightMouse), and gamepad X(Esc 0x35).
  inputA.queue.sync {
    inputA.perform(["op": "key", "keycode": 6, "down": true])
    inputA.perform(["op": "mouse", "type": "down", "x": 0.2, "y": 0.2, "button": 0])
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << 1) | (1 << 2)])
  }

  // B ONLY holds ShiftL(56) without moving the mouse.
  let bSeq = inputB.allocateInputSeq()
  inputB.queue.sync {
    inputB.perform(["op": "key", "keycode": 56, "down": true, "flags": shift], seq: bSeq)
  }

  // A releases KeyZ, leftMouse, and disconnects gamepad -> all 4 releases must carry B's Shift bit.
  recA.reset()
  inputA.queue.sync {
    inputA.perform(["op": "key", "keycode": 6, "down": false])
    inputA.perform(["op": "mouse", "type": "up", "x": 0.2, "y": 0.2, "button": 0])
    inputA.perform(["op": "gamepad", "index": 0, "connected": false])
  }

  let events = recA.events
  try #require(events.count == 4)
  for event in events {
    #expect((event.flags & shift) == shift)
  }
  #expect(events.contains { $0.type == .keyUp && $0.keycode == 6 })
  #expect(events.contains { $0.type == .leftMouseUp })
  #expect(events.contains { $0.type == .rightMouseUp })
  #expect(events.contains { $0.type == .keyUp && $0.keycode == 0x35 })

  // A's own releases must not have overtaken B's latestOwner.
  #expect(!coordinator.isSuperseded(owner: inputB.ownerID, seq: bSeq))
}
