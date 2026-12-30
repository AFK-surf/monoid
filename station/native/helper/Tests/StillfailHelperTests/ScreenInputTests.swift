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
    view.input.isInputAllowed = { true }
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
  func makePair() throws -> (Int32, Int32) {
    var fds: [Int32] = [0, 0]
    try #require(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0)
    return (fds[0], fds[1])
  }

  let coordinator = ScreenInputHoldCoordinator()
  let (aServer, aClient) = try makePair()
  let (bServer, bClient) = try makePair()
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

  // Part 7: After B fallback up (and direct leftMouse takeover), A's gamepad stick move() emits mouseMoved, not leftMouseDragged.
  inputA.queue.sync {
    inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << 0, "lx": 0.8])
  }
  inputB.queue.sync {
    inputB.perform(["op": "mouse", "type": "up", "x": 0.6, "y": 0.6, "button": 0])
  }
  recA.reset()
  inputA.queue.sync {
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
  func makePair() throws -> (Int32, Int32) {
    var fds: [Int32] = [0, 0]
    try #require(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0)
    return (fds[0], fds[1])
  }
  let (aServer, aClient) = try makePair()
  let (bServer, bClient) = try makePair()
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
