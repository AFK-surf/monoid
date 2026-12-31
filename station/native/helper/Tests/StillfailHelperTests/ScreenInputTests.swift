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

private final class CallCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  func increment() { lock.withLock { count += 1 } }
  var value: Int { lock.withLock { count } }
}

private func waitFor(_ semaphore: DispatchSemaphore, seconds: Int = 10) -> Bool {
  semaphore.wait(timeout: .now() + .seconds(seconds)) == .success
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

private func makeSyntheticView(
  channel: Channel,
  coordinator: ScreenInputHoldCoordinator,
  gamepadMouse: Bool = false,
  bounds: CGRect = CGRect(x: 0, y: 0, width: 1000, height: 800),
  cursor: @escaping () -> CGPoint = { CGPoint(x: 200, y: 300) },
  recorder: EventRecorder
) -> ScreenView {
  let view = ScreenView(
    channel: channel,
    options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90, "gamepadMouse": gamepadMouse],
    coordinator: coordinator
  )
  view.displayBounds = { _ in bounds }
  view.input.isInputAllowed = { true }
  view.input.currentLocation = cursor
  view.input.deliver = { event, flags in recorder.append(event, flags: flags) }
  return view
}

private func startViewThread(_ view: ScreenView) -> DispatchSemaphore {
  let done = DispatchSemaphore(value: 0)
  Thread.detachNewThread {
    view.run()
    done.signal()
  }
  return done
}

private func mouseOp(_ type: String, x: Double = 0.2, y: Double = 0.2, button: Int = 0, relative: Bool = false, flags: UInt64 = 0) -> [String: Any] {
  var op: [String: Any] = ["op": "mouse", "type": type, "x": x, "y": y, "button": button, "flags": flags]
  if relative { op["relative"] = true }
  return op
}

private func keyOp(_ keycode: Int, down: Bool, flags: UInt64 = 0) -> [String: Any] {
  ["op": "key", "keycode": keycode, "down": down, "flags": flags]
}

@Suite(.serialized)
struct ScreenInputTests {
  // MARK: - 1. Single-view release semantics & parsing

  @Test
  func releaseAllOrdersMouseThenNonModifiersThenAllEightModifiers() throws {
    let recorder = EventRecorder()
    let (input, sink) = try makeInput(recorder: recorder)
    defer { try? sink.close() }

    let shift = CGEventFlags.maskShift.rawValue
    let ctrl = CGEventFlags.maskControl.rawValue
    let opt = CGEventFlags.maskAlternate.rawValue
    let cmd = CGEventFlags.maskCommand.rawValue
    let fn = CGEventFlags.maskSecondaryFn.rawValue
    let allMods = shift | ctrl | opt | cmd

    input.perform(mouseOp("down", x: 0.25, y: 0.5, button: 0, flags: shift))
    input.perform(mouseOp("down", x: 0.25, y: 0.5, button: 2, flags: shift))
    input.perform(mouseOp("down", x: 0.25, y: 0.5, button: 1, flags: shift))
    input.perform(keyOp(0, down: true, flags: allMods | fn))
    let modKeys: [Int] = [56, 60, 59, 62, 58, 61, 55, 54]
    for code in modKeys { input.perform(keyOp(code, down: true, flags: allMods)) }

    recorder.reset()
    input.releaseAll()
    let events = recorder.events
    try #require(events.count == 12)

    // Mouse buttons first (left=0, right=1, center=2 in CoreGraphics) with all modifiers still active.
    #expect(events[0].type == .leftMouseUp && events[0].button == 0 && events[0].clickState == 1)
    #expect(events[1].type == .rightMouseUp && events[1].button == 1 && events[1].clickState == 1)
    #expect(events[2].type == .otherMouseUp && events[2].button == 2 && events[2].clickState == 1)
    for idx in 0..<3 {
      #expect(events[idx].flags == allMods)
      #expect(events[idx].userData == Curtain.mark)
    }

    // Non-modifier key next with all modifiers + non-modifier extra flags.
    #expect(events[3].type == .keyUp && events[3].keycode == 0)
    #expect(events[3].flags == (allMods | fn))

    // All 8 modifier keys released in order, clearing each bit once neither side remains held.
    let expectedFlags: [UInt64] = [
      allMods,
      ctrl | opt | cmd,
      ctrl | opt | cmd,
      opt | cmd,
      opt | cmd,
      cmd,
      cmd,
      0,
    ]
    for (offset, code) in modKeys.enumerated() {
      let ev = events[4 + offset]
      #expect(ev.type == .flagsChanged)
      #expect(ev.keycode == Int64(code))
      #expect(ev.flags == expectedFlags[offset])
    }
  }

  @Test
  func releaseAllDeduplicatesSkipsReleasedAndIsIdempotent() throws {
    let recorder = EventRecorder()
    let (input, sink) = try makeInput(recorder: recorder)
    defer { try? sink.close() }

    input.perform(mouseOp("down", button: 0))
    input.perform(mouseOp("down", button: 0))
    input.perform(mouseOp("down", button: 2))
    input.perform(mouseOp("up", button: 2))
    input.perform(keyOp(0, down: true))
    input.perform(keyOp(0, down: true))
    input.perform(keyOp(1, down: true))
    input.perform(keyOp(1, down: false))
    input.perform(keyOp(56, down: true, flags: CGEventFlags.maskShift.rawValue))

    recorder.reset()
    input.releaseAll()
    let first = recorder.events
    try #require(first.count == 3)
    #expect(first[0].type == .leftMouseUp)
    #expect(first[1].type == .keyUp && first[1].keycode == 0)
    #expect(first[2].type == .flagsChanged && first[2].keycode == 56)

    recorder.reset()
    input.releaseAll()
    #expect(recorder.events.isEmpty)
  }

  @Test
  func releaseAllPreservesNegativeOriginAndSentinelPointer() throws {
    let recorder = EventRecorder()
    let negBounds = CGRect(x: -1440, y: -900, width: 1440, height: 900)
    let (input, sink) = try makeInput(bounds: negBounds, cursor: { CGPoint(x: -700, y: -400) }, recorder: recorder)
    defer { try? sink.close() }

    input.perform(mouseOp("down", x: 0.0, y: 0.0, button: 0))
    recorder.reset()
    input.releaseAll()
    try #require(recorder.events.count == 1)
    #expect(recorder.events[0].location.x == -1440 && recorder.events[0].location.y == -900)

    // Explicit (-1, -1) pointer on a negative-origin display must not be treated as unset.
    let sentinel = CGPoint(x: -1, y: -1)
    input.pointer = sentinel
    input.perform(mouseOp("down", x: 0.5, y: 0.5, button: 0))
    input.pointer = sentinel
    recorder.reset()
    input.releaseAll()
    try #require(recorder.events.count == 1)
    #expect(recorder.events[0].location == sentinel)
  }

  @Test
  func releaseAllTracksRelativeTransitionsOnMoveClampAndPartialUp() throws {
    let recorder = EventRecorder()
    let bounds = CGRect(x: 0, y: 0, width: 1000, height: 800)
    var liveCursor = CGPoint(x: 1200, y: -50)
    let (input, sink) = try makeInput(bounds: bounds, cursor: { liveCursor }, recorder: recorder)
    defer { try? sink.close() }

    func releaseAt() throws -> CGPoint {
      recorder.reset()
      input.releaseAll()
      return try #require(recorder.events.first).location
    }

    // Relative down clamps to live cursor bounds.
    input.perform(mouseOp("down", x: 0.1, y: 0.1, button: 0, relative: true))
    let clamped = try releaseAt()
    #expect(clamped.x < bounds.maxX && clamped.x >= 999 && clamped.y == 0)

    // Relative move while holding switches release location to clamped live cursor.
    liveCursor = CGPoint(x: 420, y: 310)
    input.perform(mouseOp("down", x: 0.1, y: 0.1, button: 0, relative: false))
    input.perform(mouseOp("move", x: 0.8, y: 0.8, relative: true))
    #expect(try releaseAt() == CGPoint(x: 420, y: 310))

    // Partial up keeping right button switches mode to the up's relative flag.
    input.perform(mouseOp("down", x: 0.2, y: 0.2, button: 0, relative: true))
    input.perform(mouseOp("down", x: 0.2, y: 0.2, button: 2, relative: true))
    input.perform(mouseOp("up", x: 0.6, y: 0.4, button: 0, relative: false))
    let partial = try releaseAt()
    #expect(abs(partial.x - 0.6 * 999) < 1 && abs(partial.y - 0.4 * 799) < 1)
  }

  @Test
  func releaseAllWithoutPermissionClearsInputsAndCancelsGamepadTimer() throws {
    let recorder = EventRecorder()
    var allowed = true
    let (input, sink) = try makeInput(allowed: { allowed }, gamepadMouse: true, recorder: recorder)
    defer {
      input.queue.sync { input.releaseAll() }
      try? sink.close()
    }

    input.queue.sync {
      input.perform(mouseOp("down", button: 0))
      input.perform(keyOp(0, down: true))
      input.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << PadButton.x.rawValue, "lx": 0.9])
      #expect(input.pads.isTicking)

      allowed = false
      recorder.reset()
      input.releaseAll()
      #expect(recorder.events.isEmpty)
      #expect(!input.pads.isTicking)

      allowed = true
      recorder.reset()
      input.releaseAll()
      #expect(recorder.events.isEmpty)
    }
  }

  @Test
  func invalidKeycodesDoNotCrashAndNSNumberKeycodeWorks() throws {
    let recorder = EventRecorder()
    let (input, sink) = try makeInput(recorder: recorder)
    defer { try? sink.close() }

    let invalid: [Any] = [
      true, false, 1.5, -1, 65536, "a", NSNull(),
      Double.nan, Double.infinity, NSDecimalNumber(string: "12"),
    ]
    for bad in invalid {
      #expect(ScreenInput.parseKeycode(bad) == nil)
      input.perform(["op": "key", "keycode": bad, "down": true])
    }
    input.perform(["op": "key", "keycode": NSNumber(value: 0), "down": true])
    input.perform(["op": "key", "keycode": NSNumber(value: 12), "down": true])
    input.perform(["op": "key", "keycode": NSNumber(value: 65535), "down": true])

    recorder.reset()
    input.releaseAll()
    let events = recorder.events
    try #require(events.count == 3)
    #expect(events[0].type == .keyUp && events[0].keycode == 0)
    #expect(events[1].type == .keyUp && events[1].keycode == 12)
    #expect(events[2].type == .keyUp && events[2].keycode == 65535)
  }

  // MARK: - 2. ScreenView.stop() teardown & idempotence

  @Test
  func screenViewStopDrainsSynchronouslyPreservesAreaAndIsIdempotent() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let (serverFd, clientFd) = try makeSocketPair()
    let server = Channel(fd: serverFd)
    let client = Channel(fd: clientFd)
    defer { server.close(); client.close() }

    let recorder = EventRecorder()
    let view = makeSyntheticView(channel: server, coordinator: coordinator, recorder: recorder)
    let curtainCount = CallCounter()
    let vdCount = CallCounter()
    view.counted = true
    view.onDisplayOfItsOwn = true
    view.endCurtain = { curtainCount.increment() }
    view.endVirtualDisplay = { vdCount.increment() }

    let ready = DispatchSemaphore(value: 0)
    view.input.deliver = { e, f in
      recorder.append(e, flags: f)
      if recorder.events.count == 2 { ready.signal() }
    }
    let done = startViewThread(view)
    client.sendJSON(3, mouseOp("down", x: 0.3, y: 0.4, button: 0))
    client.sendJSON(3, keyOp(0, down: true))
    try #require(waitFor(ready))

    recorder.reset()
    view.stop()
    view.stop()
    client.close()
    try #require(waitFor(done))

    #expect(view.input.isStopping)
    #expect(curtainCount.value == 1)
    #expect(vdCount.value == 1)
    #expect(recorder.events.count == 2)
    #expect(recorder.events[0].type == .leftMouseUp)
    #expect(recorder.events[1].type == .keyUp && recorder.events[1].keycode == 0)
    #expect(view.area().width == 1000)
  }

  @Test
  func stopTimeoutDefersCurtainAndVirtualDisplayUntilReleaseAllCompletes() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let (serverFd, clientFd) = try makeSocketPair()
    let server = Channel(fd: serverFd)
    let client = Channel(fd: clientFd)
    defer { server.close(); client.close() }

    let recorder = EventRecorder()
    let view = makeSyntheticView(channel: server, coordinator: coordinator, recorder: recorder)
    let curtainCount = CallCounter()
    let vdCount = CallCounter()
    let deferredDone = DispatchSemaphore(value: 0)
    view.counted = true
    view.onDisplayOfItsOwn = true
    view.endCurtain = { curtainCount.increment() }
    view.endVirtualDisplay = {
      vdCount.increment()
      deferredDone.signal()
    }
    view.waitForRelease = { _, _ in .timedOut }

    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    view.input.queue.async {
      gateEntered.signal()
      _ = waitFor(gateRelease)
    }
    try #require(waitFor(gateEntered))

    // Queue an op behind the stalled queue; timeout marks aborted so it is dropped on drain.
    view.input.post(keyOp(0, down: true))
    view.stop()
    #expect(view.input.isAborted)
    #expect(curtainCount.value == 0)
    #expect(vdCount.value == 0)

    gateRelease.signal()
    try #require(waitFor(deferredDone))
    #expect(curtainCount.value == 1)
    #expect(vdCount.value == 1)
    #expect(recorder.events.isEmpty)
  }

  @Test @MainActor
  func stopOnMainThreadDefersCurtainAndVirtualDisplayWithoutDeadlock() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let (serverFd, clientFd) = try makeSocketPair()
    let server = Channel(fd: serverFd)
    let client = Channel(fd: clientFd)
    defer { server.close(); client.close() }

    let recorder = EventRecorder()
    let view = makeSyntheticView(channel: server, coordinator: coordinator, recorder: recorder)
    let curtainCount = CallCounter()
    let vdCount = CallCounter()
    let deferredDone = DispatchSemaphore(value: 0)
    view.counted = true
    view.onDisplayOfItsOwn = true
    view.endCurtain = { curtainCount.increment() }
    view.endVirtualDisplay = {
      vdCount.increment()
      deferredDone.signal()
    }

    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    view.input.queue.async {
      gateEntered.signal()
      _ = waitFor(gateRelease)
    }
    try #require(waitFor(gateEntered))

    view.stop()
    #expect(curtainCount.value == 0)
    #expect(vdCount.value == 0)

    gateRelease.signal()
    try #require(waitFor(deferredDone))
    #expect(curtainCount.value == 1)
    #expect(vdCount.value == 1)
  }

  // MARK: - 3. Dual active views concurrent input (P2-1 regression)

  @Test
  func dualActiveViewsDeliverConcurrentInputsWithoutDropping() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    defer {
      inputA.releaseAll()
      inputB.releaseAll()
      try? sinkA.close()
      try? sinkB.close()
    }

    // Both views remain open (not stopping). Interleave down/move/scroll/text across A and B.
    let rounds = 10
    for i in 0..<rounds {
      inputA.perform(mouseOp("move", x: Double(i) * 0.05, y: 0.2))
      inputB.perform(mouseOp("move", x: Double(i) * 0.05, y: 0.7))
      inputA.perform(["op": "scroll", "x": 0.2, "y": 0.2, "dx": 0.0, "dy": 10.0])
      inputB.perform(["op": "scroll", "x": 0.7, "y": 0.7, "dx": 0.0, "dy": -10.0])
      inputA.perform(["op": "text", "text": "a"])
      inputB.perform(["op": "text", "text": "b"])
    }
    // Hold distinct keys and mouse buttons concurrently on A and B.
    inputA.perform(mouseOp("down", button: 0))
    inputB.perform(mouseOp("down", button: 2))
    inputA.perform(keyOp(0, down: true)) // KeyA
    inputB.perform(keyOp(1, down: true)) // KeyS

    #expect(recA.events.filter { $0.type == .scrollWheel }.count == rounds)
    #expect(recB.events.filter { $0.type == .scrollWheel }.count == rounds)
    #expect(recA.events.filter { $0.type == .leftMouseDown }.count == 1)
    #expect(recB.events.filter { $0.type == .rightMouseDown }.count == 1)
    #expect(recA.events.filter { $0.type == .keyDown && $0.keycode == 0 }.count == rounds + 1)
    #expect(recB.events.filter { $0.type == .keyDown && $0.keycode == 0 }.count == rounds)
    #expect(recB.events.filter { $0.type == .keyDown && $0.keycode == 1 }.count == 1)
    #expect(recA.events.filter { $0.type == .mouseMoved }.count >= rounds)
    #expect(recB.events.filter { $0.type == .mouseMoved }.count >= rounds)

    // Disconnecting A releases only A's left button & KeyA; B's right button & KeyS stay held.
    recA.reset()
    recB.reset()
    inputA.releaseAll()
    #expect(recA.events.map(\.type) == [.leftMouseUp, .keyUp])
    #expect(recA.events[1].keycode == 0)

    inputB.releaseAll()
    #expect(recB.events.map(\.type) == [.rightMouseUp, .keyUp])
    #expect(recB.events[1].keycode == 1)
  }

  // MARK: - 4. Cross-connection takeover & ownership isolation

  @Test
  func dualSocketpairCrossConnectionTakeoverIsolatesReleases() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer), serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient), clientB = Channel(fd: bClient)
    defer { serverA.close(); serverB.close(); clientA.close(); clientB.close() }

    let recA = EventRecorder(), recB = EventRecorder()
    let aReady = DispatchSemaphore(value: 0), bReady = DispatchSemaphore(value: 0)
    let viewA = makeSyntheticView(channel: serverA, coordinator: coordinator, recorder: recA)
    let viewB = makeSyntheticView(channel: serverB, coordinator: coordinator, bounds: CGRect(x: 1000, y: 0, width: 1000, height: 800), recorder: recB)
    viewA.input.deliver = { e, f in recA.append(e, flags: f); if recA.events.count == 3 { aReady.signal() } }
    viewB.input.deliver = { e, f in recB.append(e, flags: f); if recB.events.count == 6 { bReady.signal() } }
    let aDone = startViewThread(viewA), bDone = startViewThread(viewB)

    let shift = CGEventFlags.maskShift.rawValue
    clientA.sendJSON(3, mouseOp("down", x: 0.2, y: 0.2, button: 0))
    clientA.sendJSON(3, keyOp(0, down: true, flags: shift))
    clientA.sendJSON(3, keyOp(56, down: true, flags: shift))
    try #require(waitFor(aReady))

    clientB.sendJSON(3, mouseOp("up", x: 0.5, y: 0.5, button: 0))
    clientB.sendJSON(3, keyOp(0, down: false))
    clientB.sendJSON(3, keyOp(56, down: false))
    clientB.sendJSON(3, mouseOp("down", x: 0.5, y: 0.5, button: 0))
    clientB.sendJSON(3, keyOp(0, down: true, flags: shift))
    clientB.sendJSON(3, keyOp(56, down: true, flags: shift))
    try #require(waitFor(bReady))

    recA.reset()
    clientA.close()
    try #require(waitFor(aDone))
    #expect(recA.events.isEmpty)

    recB.reset()
    clientB.close()
    try #require(waitFor(bDone))
    try #require(recB.events.count == 3)
    #expect(recB.events[0].type == .leftMouseUp)
    #expect(recB.events[1].type == .keyUp && recB.events[1].keycode == 0)
    #expect(recB.events[2].type == .flagsChanged && recB.events[2].keycode == 56)
  }

  @Test
  func defaultSharedCoordinatorIsUsedAndCleanedUpAcrossDualSockets() throws {
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer), serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient), clientB = Channel(fd: bClient)
    defer { serverA.close(); serverB.close(); clientA.close(); clientB.close() }

    let recA = EventRecorder(), recB = EventRecorder()
    let aReady = DispatchSemaphore(value: 0), bReady = DispatchSemaphore(value: 0)
    let viewA = ScreenView(channel: serverA, options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90])
    let viewB = ScreenView(channel: serverB, options: ["synthetic": "still", "codec": "jpeg", "maxWidth": 160, "maxHeight": 90])
    #expect(viewA.input.coordinator === ScreenInputHoldCoordinator.shared)
    #expect(viewB.input.coordinator === ScreenInputHoldCoordinator.shared)
    viewA.input.isInputAllowed = { true }
    viewB.input.isInputAllowed = { true }
    viewA.input.deliver = { e, f in recA.append(e, flags: f); if recA.events.count == 1 { aReady.signal() } }
    viewB.input.deliver = { e, f in recB.append(e, flags: f); if recB.events.count == 1 { bReady.signal() } }
    let aDone = startViewThread(viewA), bDone = startViewThread(viewB)

    clientA.sendJSON(3, keyOp(0, down: true))
    try #require(waitFor(aReady))
    clientB.sendJSON(3, keyOp(0, down: true))
    try #require(waitFor(bReady))

    recA.reset()
    clientA.close()
    try #require(waitFor(aDone))
    #expect(recA.events.isEmpty)

    recB.reset()
    clientB.close()
    try #require(waitFor(bDone))
    try #require(recB.events.count == 1)
    #expect(recB.events[0].type == .keyUp && recB.events[0].keycode == 0)
  }

  @Test
  func ownReleasePreservesOtherViewsShiftAcrossAllFourPathsAndReleaseAll() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recB)
    defer {
      inputA.queue.sync { inputA.releaseAll() }
      inputB.queue.sync { inputB.releaseAll() }
      try? sinkA.close()
      try? sinkB.close()
    }

    let shift = CGEventFlags.maskShift.rawValue
    // B holds only Shift and never touches the mouse.
    inputB.queue.sync { inputB.perform(keyOp(56, down: true, flags: shift)) }

    // 1. Direct mouse up, 2. Direct key up, 3. Gamepad mouse up, 4. Gamepad key up.
    inputA.queue.sync {
      inputA.perform(mouseOp("down", button: 0))
      inputA.perform(keyOp(0, down: true))
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": (1 << PadButton.b.rawValue) | (1 << PadButton.x.rawValue)])
      recA.reset()
      inputA.perform(mouseOp("up", button: 0))
      inputA.perform(keyOp(0, down: false))
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
    }
    try #require(recA.events.count == 4)
    for ev in recA.events {
      #expect((ev.flags & shift) == shift)
    }

    // Also verify releaseAll() preserves B's Shift on mouse/non-mod/mod releases.
    inputA.queue.sync {
      inputA.perform(mouseOp("down", button: 0))
      inputA.perform(keyOp(0, down: true))
      inputA.perform(keyOp(59, down: true, flags: CGEventFlags.maskControl.rawValue))
      recA.reset()
      inputA.releaseAll()
    }
    try #require(recA.events.count == 3)
    for ev in recA.events {
      #expect((ev.flags & shift) == shift)
    }

    // Explicit ShiftL up by A when B holds ShiftR (60) must keep maskShift set.
    inputB.queue.sync { inputB.perform(keyOp(60, down: true, flags: shift)) }
    inputA.queue.sync {
      inputA.perform(keyOp(56, down: true, flags: shift))
      recA.reset()
      inputA.perform(keyOp(56, down: false))
    }
    try #require(recA.events.count == 1)
    #expect((recA.events[0].flags & shift) == shift)
  }

  @Test
  func releaseAllUsesCurrentCursorWhenAnotherViewMovedMouse() throws {
    let coordinator = ScreenInputHoldCoordinator()
    var liveCursor = CGPoint(x: 640, y: 480)
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(cursor: { liveCursor }, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(cursor: { liveCursor }, coordinator: coordinator, recorder: recB)
    defer {
      inputA.releaseAll()
      inputB.releaseAll()
      try? sinkA.close()
      try? sinkB.close()
    }

    inputA.perform(mouseOp("down", x: 0.1, y: 0.1, button: 0))
    inputB.perform(mouseOp("move", x: 0.9, y: 0.9))
    liveCursor = CGPoint(x: 777, y: 555)
    recA.reset()
    inputA.perform(mouseOp("up", x: 0.1, y: 0.1, button: 0))
    try #require(recA.events.count == 1)
    #expect(recA.events[0].location == liveCursor)

    inputA.perform(mouseOp("down", x: 0.1, y: 0.1, button: 0))
    inputB.perform(mouseOp("move", x: 0.8, y: 0.8))
    liveCursor = CGPoint(x: 333, y: 222)
    recA.reset()
    inputA.releaseAll()
    try #require(recA.events.count == 1)
    #expect(recA.events[0].location == liveCursor)
  }

  @Test
  func gamepadReleaseAndScrollWithoutMoveDoNotClobberLastMouseOwner() throws {
    let coordinator = ScreenInputHoldCoordinator()
    var liveCursor = CGPoint(x: 500, y: 400)
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, cursor: { liveCursor }, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(gamepadMouse: true, cursor: { liveCursor }, coordinator: coordinator, recorder: recB)
    defer {
      inputA.queue.sync { inputA.releaseAll() }
      inputB.queue.sync { inputB.releaseAll() }
      try? sinkA.close()
      try? sinkB.close()
    }

    // Part 1: plain scroll with needMove == false and lastMouseRelative == false must not emit mouseMoved or clobber lastMouseOwner.
    inputA.queue.sync { inputA.perform(mouseOp("down", x: 0.2, y: 0.2, button: 0)) }
    inputB.queue.sync { inputB.perform(mouseOp("move", x: 0.8, y: 0.8)) }
    recA.reset()
    inputA.queue.sync { inputA.perform(["op": "scroll", "x": 0.2, "y": 0.2, "dx": 0.0, "dy": 12.0]) }
    #expect(recA.events.filter { $0.type == .mouseMoved }.isEmpty)
    liveCursor = CGPoint(x: 612, y: 318)
    recA.reset()
    inputA.queue.sync { inputA.releaseAll() }
    try #require(recA.events.count == 1)
    #expect(recA.events[0].location == liveCursor)

    // Part 2: gamepad button release and right-stick scroll do not clobber lastMouseOwner.
    inputA.queue.sync { inputA.perform(mouseOp("down", x: 0.2, y: 0.2, button: 0)) }
    inputB.queue.sync { inputB.perform(mouseOp("move", x: 0.8, y: 0.8)) }
    inputA.queue.sync { inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << PadButton.b.rawValue]) }
    inputB.queue.sync { inputB.perform(mouseOp("move", x: 0.8, y: 0.8)) }
    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
      _ = inputA.performGamepadScroll(at: nil, delta: (wx: 0, wy: 12))
    }
    liveCursor = CGPoint(x: 704, y: 392)
    recA.reset()
    inputA.queue.sync { inputA.releaseAll() }
    try #require(recA.events.count == 1)
    #expect(recA.events[0].location == liveCursor)
  }

  @Test
  func fallbackMouseUpAndPasteClearPriorOwnership() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    defer { try? sinkA.close(); try? sinkB.close() }

    inputA.perform(mouseOp("down", button: 0))
    inputA.perform(keyOp(0x09, down: true)) // KeyV
    inputB.perform(mouseOp("up", button: 0))
    inputB.paste()

    recA.reset()
    inputA.releaseAll()
    #expect(recA.events.isEmpty)
  }

  @Test
  func unicodeTextAndTypeLockedAreAtomicPerChunkAndClearKeyZero() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    defer {
      inputA.releaseAll()
      inputB.releaseAll()
      try? sinkA.close()
      try? sinkB.close()
    }

    // Hold keycode 0 (KeyA) on A, then verify B's text and typeLocked hold coordinator.lock per chunk and clear key 0.
    inputB.deliver = { event, flags in
      #expect(coordinator.isLocked)
      recB.append(event, flags: flags)
    }
    inputA.perform(keyOp(0, down: true))
    inputB.perform(["op": "text", "text": String(repeating: "é", count: 25)])
    for chunkStart in stride(from: 0, to: recB.events.count, by: 2) {
      #expect(recB.events[chunkStart].type == .keyDown)
      #expect(recB.events[chunkStart + 1].type == .keyUp)
    }
    recA.reset()
    inputA.releaseAll()
    #expect(recA.events.isEmpty)

    // Surrogate pair and CR/LF handling in typeLocked.
    inputA.perform(keyOp(0, down: true))
    recB.reset()
    inputB.typeLocked("a\r\n😀b")
    let pairs = stride(from: 0, to: recB.events.count, by: 2).map { (recB.events[$0], recB.events[$0 + 1]) }
    #expect(pairs.count == 3) // 'a', '😀', 'b' (CR/LF skipped)
    recA.reset()
    inputA.releaseAll()
    #expect(recA.events.isEmpty)
  }

  @Test
  func concurrentReleaseAllAndTakeoverDownNeverInterleaveStaleUpAfterDown() throws {
    let coordinator = ScreenInputHoldCoordinator()
    for _ in 0..<20 {
      let recA = EventRecorder(), recB = EventRecorder()
      let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
      let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
      defer {
        inputA.releaseAll()
        inputB.releaseAll()
        try? sinkA.close()
        try? sinkB.close()
      }

      inputA.perform(keyOp(0, down: true))
      let lock = NSLock()
      var order: [String] = []
      inputA.deliver = { e, f in
        recA.append(e, flags: f)
        lock.withLock { order.append("A:\(e.type.rawValue)") }
      }
      inputB.deliver = { e, f in
        recB.append(e, flags: f)
        lock.withLock { order.append("B:\(e.type.rawValue)") }
      }

      let group = DispatchGroup()
      group.enter()
      DispatchQueue(label: "stress.a").async { inputA.releaseAll(); group.leave() }
      group.enter()
      DispatchQueue(label: "stress.b").async { inputB.perform(keyOp(0, down: true)); group.leave() }
      #expect(group.wait(timeout: .now() + .seconds(10)) == .success)

      let snapshot = lock.withLock { order }
      if let bDown = snapshot.firstIndex(of: "B:\(CGEventType.keyDown.rawValue)"),
         let aUp = snapshot.firstIndex(of: "A:\(CGEventType.keyUp.rawValue)") {
        #expect(aUp < bDown)
      }
    }
  }

  // MARK: - 5. Teardown fence (R2 P1 + single-connection fire-and-close)

  @Test
  func singleConnectionFireAndCloseDeliversAllInputsEvenAfterOtherViewActivity() throws {
    let coordinator = ScreenInputHoldCoordinator()
    // Prior activity from another view B before A opens must not fence A when A closes immediately.
    let recB = EventRecorder()
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    defer { try? sinkB.close() }
    inputB.queue.sync { inputB.perform(mouseOp("move", x: 0.4, y: 0.4)) }

    let (serverFd, clientFd) = try makeSocketPair()
    let server = Channel(fd: serverFd), client = Channel(fd: clientFd)
    defer { server.close(); client.close() }

    let recA = EventRecorder()
    let viewA = makeSyntheticView(channel: server, coordinator: coordinator, recorder: recA)
    viewA.releaseWaitTimeout = 10
    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    let aStopping = DispatchSemaphore(value: 0)
    viewA.waitForRelease = { sem, timeout in
      aStopping.signal()
      return sem.wait(timeout: .now() + timeout)
    }
    viewA.input.queue.async {
      gateEntered.signal()
      _ = waitFor(gateRelease)
    }
    try #require(waitFor(gateEntered))
    let done = startViewThread(viewA)

    client.sendJSON(3, mouseOp("down", x: 0.2, y: 0.3, button: 0))
    client.sendJSON(3, mouseOp("up", x: 0.2, y: 0.3, button: 0))
    client.sendJSON(3, keyOp(36, down: true))
    client.sendJSON(3, keyOp(36, down: false))
    client.sendJSON(3, ["op": "text", "text": String(repeating: "x", count: 40)])
    client.sendJSON(3, ["op": "text", "text": String(repeating: "y", count: 2000)])
    client.close()
    // Ensure isStopping == true before A's first queued op executes.
    try #require(waitFor(aStopping))
    #expect(viewA.input.isStopping)
    gateRelease.signal()
    try #require(waitFor(done))

    #expect(recA.events.filter { $0.type == .leftMouseDown }.count == 1)
    #expect(recA.events.filter { $0.type == .leftMouseUp }.count == 1)
    #expect(recA.events.filter { $0.type == .keyDown && $0.keycode == 36 }.count == 1)
    #expect(recA.events.filter { $0.type == .keyUp && $0.keycode == 36 }.count == 1)
    // 40 chars = 2 chunks, 2000 chars = 100 chunks -> 102 keyDown + 102 keyUp.
    #expect(recA.events.filter { $0.type == .keyDown && $0.keycode == 0 }.count == 102)
    #expect(recA.events.filter { $0.type == .keyUp && $0.keycode == 0 }.count == 102)

    // Opus P2-1: B's tail finishes AFTER A opens; A's subsequent Enter + immediate close still delivers 2/2.
    let (s2, c2) = try makeSocketPair()
    let srv2 = Channel(fd: s2), cli2 = Channel(fd: c2)
    defer { srv2.close(); cli2.close() }
    let rec2 = EventRecorder()
    let view2 = makeSyntheticView(channel: srv2, coordinator: coordinator, recorder: rec2)
    view2.releaseWaitTimeout = 10
    let d2 = startViewThread(view2)
    inputB.queue.sync {
      inputB.perform(mouseOp("move", x: 0.7, y: 0.7))
      inputB.markStopping()
    }
    cli2.sendJSON(3, keyOp(36, down: true))
    cli2.sendJSON(3, keyOp(36, down: false))
    cli2.close()
    try #require(waitFor(d2))
    #expect(rec2.events.count == 2)
    #expect(rec2.events.map(\.type) == [.keyDown, .keyUp])
  }

  @Test
  func stoppingViewFencedAcrossAllSevenInputsAfterTakeover() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer), serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient), clientB = Channel(fd: bClient)
    defer { serverA.close(); serverB.close(); clientA.close(); clientB.close() }

    let recA = EventRecorder(), recB = EventRecorder()
    let viewA = makeSyntheticView(channel: serverA, coordinator: coordinator, recorder: recA)
    let viewB = makeSyntheticView(channel: serverB, coordinator: coordinator, recorder: recB)
    let aStopping = DispatchSemaphore(value: 0)
    viewA.waitForRelease = { sem, timeout in
      aStopping.signal()
      return sem.wait(timeout: .now() + timeout)
    }
    let aDone = startViewThread(viewA), bDone = startViewThread(viewB)

    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    viewA.input.queue.async {
      gateEntered.signal()
      _ = waitFor(gateRelease)
    }
    try #require(waitFor(gateEntered))

    // Queue all 7 input kinds on A before stopping: left/right/center mouse, KeyA, KeyV, ShiftL, CmdL.
    clientA.sendJSON(3, mouseOp("down", button: 0))
    clientA.sendJSON(3, mouseOp("down", button: 2))
    clientA.sendJSON(3, mouseOp("down", button: 1))
    clientA.sendJSON(3, keyOp(0, down: true))
    clientA.sendJSON(3, keyOp(0x09, down: true))
    clientA.sendJSON(3, keyOp(56, down: true, flags: CGEventFlags.maskShift.rawValue))
    clientA.sendJSON(3, keyOp(55, down: true, flags: CGEventFlags.maskCommand.rawValue))

    // B takes over those inputs while A is paused.
    let bReady = DispatchSemaphore(value: 0)
    viewB.input.deliver = { e, f in
      recB.append(e, flags: f)
      if recB.events.count == 7 { bReady.signal() }
    }
    clientB.sendJSON(3, mouseOp("down", button: 0))
    clientB.sendJSON(3, mouseOp("down", button: 2))
    clientB.sendJSON(3, mouseOp("down", button: 1))
    clientB.sendJSON(3, keyOp(0, down: true))
    clientB.sendJSON(3, keyOp(0x09, down: true))
    clientB.sendJSON(3, keyOp(56, down: true, flags: CGEventFlags.maskShift.rawValue))
    clientB.sendJSON(3, keyOp(55, down: true, flags: CGEventFlags.maskCommand.rawValue))
    try #require(waitFor(bReady))

    // Wait until viewA.run() reads EOF, marks stopping, and enters stop()'s wait before releasing the gate.
    clientA.close()
    try #require(waitFor(aStopping))
    #expect(viewA.input.isStopping)
    gateRelease.signal()
    try #require(waitFor(aDone))
    #expect(recA.events.isEmpty)

    // B closing still releases all 7 holds normally.
    recB.reset()
    clientB.close()
    try #require(waitFor(bDone))
    #expect(recB.events.count == 7)
  }

  @Test
  func stoppingViewTextAndEnterBacklogTruncatedAfterTakeover() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer), serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient), clientB = Channel(fd: bClient)
    defer { serverA.close(); serverB.close(); clientA.close(); clientB.close() }

    let recA = EventRecorder(), recB = EventRecorder()
    let viewA = makeSyntheticView(channel: serverA, coordinator: coordinator, recorder: recA)
    let viewB = makeSyntheticView(channel: serverB, coordinator: coordinator, recorder: recB)
    let aStopping = DispatchSemaphore(value: 0)
    viewA.waitForRelease = { sem, timeout in
      aStopping.signal()
      return sem.wait(timeout: .now() + timeout)
    }
    let aDone = startViewThread(viewA), bDone = startViewThread(viewB)

    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    viewA.input.queue.async {
      gateEntered.signal()
      _ = waitFor(gateRelease)
    }
    try #require(waitFor(gateEntered))

    let chunk = String(repeating: "z", count: 1000)
    for _ in 0..<24 { clientA.sendJSON(3, ["op": "text", "text": chunk]) }
    clientA.sendJSON(3, keyOp(36, down: true))

    let bReady = DispatchSemaphore(value: 0)
    viewB.input.deliver = { e, f in
      recB.append(e, flags: f)
      if recB.events.count == 2 { bReady.signal() }
    }
    clientB.sendJSON(3, keyOp(0, down: true))
    clientB.sendJSON(3, keyOp(36, down: true))
    try #require(waitFor(bReady))

    clientA.close()
    try #require(waitFor(aStopping))
    #expect(viewA.input.isStopping)
    gateRelease.signal()
    try #require(waitFor(aDone))
    #expect(recA.events.isEmpty)

    recB.reset()
    clientB.close()
    try #require(waitFor(bDone))
    #expect(recB.events.count == 2)
    #expect(Set(recB.events.map(\.keycode)) == Set([0, 36]))
  }

  @Test
  func lateReaderStoppingViewCannotStealOrReleaseOtherViewsHolds() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer), serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient), clientB = Channel(fd: bClient)
    defer { serverA.close(); serverB.close(); clientA.close(); clientB.close() }

    let recA = EventRecorder(), recB = EventRecorder()
    let viewA = makeSyntheticView(channel: serverA, coordinator: coordinator, recorder: recA)
    let viewB = makeSyntheticView(channel: serverB, coordinator: coordinator, recorder: recB)
    let aStopping = DispatchSemaphore(value: 0)
    viewA.waitForRelease = { sem, timeout in
      aStopping.signal()
      return sem.wait(timeout: .now() + timeout)
    }
    let bReady = DispatchSemaphore(value: 0)
    viewB.input.deliver = { e, f in
      recB.append(e, flags: f)
      if recB.events.count == 8 { bReady.signal() }
    }
    let bDone = startViewThread(viewB)

    // B holds all 8 inputs (3 mouse buttons + 5 keys) before A's reader thread starts.
    clientB.sendJSON(3, mouseOp("down", button: 0))
    clientB.sendJSON(3, mouseOp("down", button: 2))
    clientB.sendJSON(3, mouseOp("down", button: 1))
    clientB.sendJSON(3, keyOp(0, down: true))
    clientB.sendJSON(3, keyOp(0x09, down: true))
    clientB.sendJSON(3, keyOp(56, down: true, flags: CGEventFlags.maskShift.rawValue))
    clientB.sendJSON(3, keyOp(55, down: true, flags: CGEventFlags.maskCommand.rawValue))
    clientB.sendJSON(3, keyOp(36, down: true))
    try #require(waitFor(bReady))

    // Pause A's input queue and pre-fill A's socket before launching A's reader thread.
    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    viewA.input.queue.async {
      gateEntered.signal()
      _ = waitFor(gateRelease)
    }
    try #require(waitFor(gateEntered))

    clientA.sendJSON(3, mouseOp("down", button: 0))
    clientA.sendJSON(3, mouseOp("down", button: 2))
    clientA.sendJSON(3, mouseOp("down", button: 1))
    clientA.sendJSON(3, keyOp(0, down: true))
    clientA.sendJSON(3, keyOp(0x09, down: true))
    clientA.sendJSON(3, keyOp(56, down: true, flags: CGEventFlags.maskShift.rawValue))
    clientA.sendJSON(3, keyOp(55, down: true, flags: CGEventFlags.maskCommand.rawValue))
    let chunk = String(repeating: "z", count: 1000)
    for _ in 0..<4 { clientA.sendJSON(3, ["op": "text", "text": chunk]) }
    clientA.sendJSON(3, keyOp(36, down: true))
    clientA.sendJSON(3, mouseOp("up", button: 0))
    clientA.sendJSON(3, keyOp(36, down: false))

    let aDone = startViewThread(viewA)
    clientA.close()
    try #require(waitFor(aStopping))
    #expect(viewA.input.isStopping)
    gateRelease.signal()
    try #require(waitFor(aDone))
    #expect(recA.events.isEmpty)

    recB.reset()
    clientB.close()
    try #require(waitFor(bDone))
    #expect(recB.events.count == 8)
  }

  @Test
  func sameOwnerRepeatActivityFencesStoppingViewBacklog() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recB = EventRecorder()
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    defer {
      inputB.queue.sync { inputB.releaseAll() }
      try? sinkB.close()
    }
    // B is already lastActivityOwner before A opens.
    inputB.queue.sync { inputB.perform(mouseOp("move", x: 0.3, y: 0.3)) }

    let (serverFd, clientFd) = try makeSocketPair()
    let server = Channel(fd: serverFd), client = Channel(fd: clientFd)
    defer { server.close(); client.close() }
    let recA = EventRecorder()
    let viewA = makeSyntheticView(channel: server, coordinator: coordinator, recorder: recA)
    let aStopping = DispatchSemaphore(value: 0)
    viewA.waitForRelease = { sem, timeout in
      aStopping.signal()
      return sem.wait(timeout: .now() + timeout)
    }
    let aDone = startViewThread(viewA)

    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    viewA.input.queue.async {
      gateEntered.signal()
      _ = waitFor(gateRelease)
    }
    try #require(waitFor(gateEntered))

    // A queues input behind the gate and hits EOF before the same owner B becomes active again.
    client.sendJSON(3, mouseOp("down", x: 0.2, y: 0.2, button: 0))
    client.sendJSON(3, keyOp(36, down: true))
    client.close()
    try #require(waitFor(aStopping))
    #expect(viewA.input.isStopping)
    inputB.queue.sync { inputB.perform(mouseOp("move", x: 0.6, y: 0.6)) }
    gateRelease.signal()
    try #require(waitFor(aDone))
    #expect(recA.events.isEmpty)
  }

  @Test
  func abaInterleavingAndMidBacklogTakeoverFenceStoppingView() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    defer {
      inputA.queue.sync { inputA.releaseAll() }
      inputB.queue.sync { inputB.releaseAll() }
      try? sinkA.close()
      try? sinkB.close()
    }

    // A -> B -> A while open, then A stops with queued backlog: otherEpoch > baselineEpoch fences everything.
    inputA.queue.sync { inputA.perform(keyOp(36, down: true)) }
    inputB.queue.sync { inputB.perform(keyOp(36, down: true)) }
    inputA.queue.sync {
      inputA.perform(mouseOp("move", x: 0.5, y: 0.5))
      inputA.perform(["op": "text", "text": "ab"]) // 2 UTF-16 units -> 1 chunk delivered while still open
    }
    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    inputA.queue.async { gateEntered.signal(); _ = waitFor(gateRelease) }
    try #require(waitFor(gateEntered))

    recA.reset()
    inputA.post(keyOp(36, down: false))
    inputA.post(["op": "text", "text": String(repeating: "x", count: 40)])
    inputA.post(["op": "mouse", "type": "move", "x": 0.5, "y": 0.5, "relative": true, "dx": 0.25, "dy": 0.25])
    inputA.post(["op": "gamepadMode", "mouse": false])
    inputA.markStopping()
    gateRelease.signal()
    inputA.queue.sync {
      #expect(recA.events.isEmpty)
      #expect(inputA.carry.x.rest == 0)
      #expect(inputA.pads.allowMouse)
    }

    recB.reset()
    inputB.queue.sync { inputB.releaseAll() }
    try #require(recB.events.count == 1)
    #expect(recB.events[0].type == .keyUp && recB.events[0].keycode == 36)
  }

  @Test
  func clipboardSetNonPastingRecordsActivityAndFencePreventsOverwrite() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }

    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(coordinator: coordinator, recorder: recB)
    defer {
      inputA.queue.sync { inputA.releaseAll() }
      inputB.queue.sync { inputB.releaseAll() }
      try? sinkA.close()
      try? sinkB.close()
    }
    let clipA = Clipboard(channel: inputA.channel, input: inputA)
    let clipB = Clipboard(channel: inputB.channel, input: inputB)
    clipA.pasteboard = { board }
    clipB.pasteboard = { board }

    let gateEntered = DispatchSemaphore(value: 0)
    let gateRelease = DispatchSemaphore(value: 0)
    inputA.queue.async { gateEntered.signal(); _ = waitFor(gateRelease) }
    try #require(waitFor(gateEntered))

    clipA.set(Data([0, 1]) + Data("A".utf8))
    inputA.post(keyOp(36, down: true))
    clipB.set(Data([0, 1]) + Data("B".utf8))
    inputB.queue.sync {}

    inputA.markStopping()
    gateRelease.signal()
    inputA.queue.sync {}
    #expect(board.string(forType: .string) == "B")
    #expect(recA.events.isEmpty)
  }

  @Test
  func postReleaseWaitTimeoutAbortsSingleAndDualViewBacklog() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let (aServer, aClient) = try makeSocketPair()
    let (bServer, bClient) = try makeSocketPair()
    let serverA = Channel(fd: aServer), serverB = Channel(fd: bServer)
    let clientA = Channel(fd: aClient), clientB = Channel(fd: bClient)
    defer { serverA.close(); serverB.close(); clientA.close(); clientB.close() }

    let recA = EventRecorder(), recB = EventRecorder()
    let viewA = makeSyntheticView(channel: serverA, coordinator: coordinator, recorder: recA)
    let viewB = makeSyntheticView(channel: serverB, coordinator: coordinator, recorder: recB)
    viewA.waitForRelease = { _, _ in .timedOut }
    viewB.waitForRelease = { _, _ in .timedOut }

    let gateAEntered = DispatchSemaphore(value: 0)
    let gateARelease = DispatchSemaphore(value: 0)
    viewA.input.queue.async { gateAEntered.signal(); _ = waitFor(gateARelease) }
    try #require(waitFor(gateAEntered))

    // Single-view backlog aborted on timeout.
    viewA.input.post(["op": "text", "text": String(repeating: "a", count: 40)])
    viewA.input.post(keyOp(36, down: true))
    viewA.stop()
    #expect(viewA.input.isAborted)
    gateARelease.signal()
    viewA.input.queue.sync {}
    #expect(recA.events.isEmpty)

    // Second view backlog also aborted on timeout without blocking other views.
    let gateBEntered = DispatchSemaphore(value: 0)
    let gateBRelease = DispatchSemaphore(value: 0)
    viewB.input.queue.async { gateBEntered.signal(); _ = waitFor(gateBRelease) }
    try #require(waitFor(gateBEntered))
    viewB.input.post(mouseOp("down", button: 0))
    viewB.stop()
    #expect(viewB.input.isAborted)
    gateBRelease.signal()
    viewB.input.queue.sync {}
    #expect(recB.events.isEmpty)
  }

  // MARK: - 6. Gamepad overlap, stick mask, right-stick scroll & timer safety

  @Test
  func directAndDualGamepadOverlapDeduplicatesAndProtectsTakeover() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recB)
    defer {
      inputA.queue.sync { inputA.releaseAll() }
      inputB.queue.sync { inputB.releaseAll() }
      try? sinkA.close()
      try? sinkB.close()
    }

    // Two controllers both press LB (0x30) + RB (0x30): releasing one keeps Tab held until both release.
    let lb = 1 << PadButton.lb.rawValue
    let rb = 1 << PadButton.rb.rawValue
    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": lb])
      inputA.perform(["op": "gamepad", "index": 1, "connected": true, "buttons": rb])
      recA.reset()
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
      #expect(recA.events.isEmpty)
      inputA.perform(["op": "gamepad", "index": 1, "connected": true, "buttons": 0])
    }
    try #require(recA.events.count == 1)
    #expect(recA.events[0].type == .keyUp && recA.events[0].keycode == 0x30)

    // Left stick drag uses effectiveMask intersected with ownership; takeover clears drag mask.
    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << PadButton.a.rawValue, "lx": 0.9])
      recA.reset()
      inputA.pads.move()
    }
    try #require(recA.events.contains { $0.type == .leftMouseDragged })

    inputB.queue.sync { inputB.perform(mouseOp("down", button: 0)) }
    inputA.queue.sync {
      recA.reset()
      inputA.pads.move()
    }
    #expect(recA.events.contains { $0.type == .mouseMoved })
    #expect(!recA.events.contains { $0.type == .leftMouseDragged })
  }

  @Test
  func sameConnectionDirectAndGamepadOverlapDualOrderAndFallbackUp() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    let (inputB, sinkB) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recB)
    defer {
      inputA.queue.sync { inputA.releaseAll() }
      inputB.queue.sync { inputB.releaseAll() }
      try? sinkA.close()
      try? sinkB.close()
    }

    inputA.queue.sync {
      // Order 1: direct down + gamepad down -> gamepad disconnect keeps hold -> direct up releases.
      inputA.perform(mouseOp("down", button: 0))
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << PadButton.a.rawValue])
      recA.reset()
      inputA.perform(["op": "gamepad", "index": 0, "connected": false])
      #expect(recA.events.isEmpty)
      inputA.perform(mouseOp("up", button: 0))
      #expect(recA.events.count == 1 && recA.events[0].type == .leftMouseUp)

      // Order 2: direct key down + gamepad X down -> direct key up keeps hold -> gamepad buttons:0 releases.
      inputA.perform(keyOp(0x35, down: true)) // Escape
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << PadButton.x.rawValue])
      recA.reset()
      inputA.perform(keyOp(0x35, down: false))
      #expect(recA.events.isEmpty)
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
      #expect(recA.events.count == 1 && recA.events[0].type == .keyUp && recA.events[0].keycode == 0x35)

      // Order 3: direct mouse down + gamepad A down -> direct mouse up keeps hold -> gamepad buttons:0 releases.
      inputA.perform(mouseOp("down", button: 0))
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << PadButton.a.rawValue])
      recA.reset()
      inputA.perform(mouseOp("up", button: 0))
      #expect(recA.events.isEmpty)
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 0])
      #expect(recA.events.count == 1 && recA.events[0].type == .leftMouseUp)

      // Cross-connection fallback up clears both direct and gamepad sources on A.
      inputA.perform(mouseOp("down", button: 0))
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << PadButton.a.rawValue])
    }
    inputB.queue.sync { inputB.perform(mouseOp("up", button: 0)) }
    inputA.queue.sync {
      recA.reset()
      inputA.releaseAll()
      #expect(recA.events.isEmpty)
    }
  }

  @Test
  func gamepadRightStickScrollSerializedAndSuppressedAfterStopWithoutClobbering() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder(), recB = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    defer {
      inputA.queue.sync { inputA.releaseAll() }
      try? sinkA.close()
    }
    // A establishes prior activity before B opens so B's openedEpoch follows A's mouse down.
    inputA.queue.sync { inputA.perform(mouseOp("down", x: 0.1, y: 0.1, button: 0)) }

    let (inputB, sinkB) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recB)
    defer {
      inputB.queue.sync { inputB.releaseAll() }
      try? sinkB.close()
    }
    inputB.queue.sync { inputB.perform(mouseOp("move", x: 0.8, y: 0.8)) }

    var sawLockHeld = false
    inputA.queue.sync {
      inputA.deliver = { e, f in
        if coordinator.isLocked { sawLockHeld = true }
        recA.append(e, flags: f)
      }
      #expect(inputA.performGamepadScroll(at: nil, delta: (wx: 0, wy: 24)))
    }
    #expect(sawLockHeld)

    // Verify B's stopping view is NOT fenced merely by A's right-stick scroll.
    inputB.queue.sync {
      inputB.markStopping()
      recB.reset()
      inputB.perform(keyOp(36, down: true))
    }
    #expect(recB.events.count == 1)

    // Stopped view's right-stick scroll is rejected and stops the timer.
    inputA.queue.sync {
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "ry": 0.9])
      #expect(inputA.pads.isTicking)
      inputA.markStopping()
      recA.reset()
      inputA.pads.move()
      #expect(recA.events.isEmpty)
      #expect(!inputA.pads.isTicking)
    }
  }

  @Test
  func gamepadTakeHittingMarkStoppingPreventsTimerLeak() throws {
    let coordinator = ScreenInputHoldCoordinator()
    let recA = EventRecorder()
    let (inputA, sinkA) = try makeInput(gamepadMouse: true, coordinator: coordinator, recorder: recA)
    defer {
      inputA.queue.sync { inputA.releaseAll() }
      try? sinkA.close()
    }

    // Trigger markStopping() inside currentLocation() during press(.a) so commit rejects timer start.
    var triggerStop = true
    inputA.queue.sync {
      inputA.currentLocation = {
        if triggerStop {
          triggerStop = false
          inputA.markStopping()
        }
        return CGPoint(x: 200, y: 300)
      }
      inputA.perform(["op": "gamepad", "index": 0, "connected": true, "buttons": 1 << PadButton.a.rawValue, "lx": 0.9])
      #expect(!inputA.pads.isTicking)
      #expect(inputA.isStopping)
    }
  }
}
