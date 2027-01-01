import Foundation
import Testing
import XPC
@testable import StillfailHelper

private struct ButtonEvent: Equatable, Sendable {
  let page: UInt32
  let usage: UInt32
  let down: Bool
}

private struct TimedEvent: Equatable, Sendable {
  let event: ButtonEvent
  let at: Duration
}

private final class EventLog: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [ButtonEvent] = []
  private var timedItems: [TimedEvent] = []

  func append(_ page: UInt32, _ usage: UInt32, _ down: Bool) {
    lock.lock()
    items.append(ButtonEvent(page: page, usage: usage, down: down))
    lock.unlock()
  }

  func append(_ page: UInt32, _ usage: UInt32, _ down: Bool, at: Duration) {
    lock.lock()
    let event = ButtonEvent(page: page, usage: usage, down: down)
    items.append(event)
    timedItems.append(TimedEvent(event: event, at: at))
    lock.unlock()
  }

  var events: [ButtonEvent] {
    lock.lock()
    defer { lock.unlock() }
    return items
  }

  var timed: [TimedEvent] {
    lock.lock()
    defer { lock.unlock() }
    return timedItems
  }
}

private final class Signal: @unchecked Sendable {
  private let lock = NSLock()
  private var fired = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func fire() {
    let toResume: [CheckedContinuation<Void, Never>] = {
      lock.lock()
      defer { lock.unlock() }
      fired = true
      let list = waiters
      waiters.removeAll()
      return list
    }()
    for waiter in toResume {
      waiter.resume()
    }
  }

  func wait() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      lock.lock()
      if fired {
        lock.unlock()
        continuation.resume()
        return
      }
      waiters.append(continuation)
      lock.unlock()
    }
  }
}

private final class FakeClock: @unchecked Sendable {
  private let lock = NSLock()
  private let start: ContinuousClock.Instant
  private var current: ContinuousClock.Instant

  init(_ start: ContinuousClock.Instant = .now) {
    self.start = start
    self.current = start
  }

  func now() -> ContinuousClock.Instant {
    lock.lock()
    defer { lock.unlock() }
    return current
  }

  func elapsed() -> Duration {
    lock.lock()
    defer { lock.unlock() }
    return start.duration(to: current)
  }

  func advance(by duration: Duration) {
    lock.lock()
    current = current + duration
    lock.unlock()
  }
}

private final class SleepGate: @unchecked Sendable {
  private let lock = NSLock()
  private var enterWaiters: [CheckedContinuation<Void, Never>] = []
  private var entered = false
  private var resumeWaiters: [CheckedContinuation<Void, Error>] = []
  private var resumed = false
  private var cancelled = false
  private(set) var calls = 0

  func waitToEnter() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      lock.lock()
      if entered {
        lock.unlock()
        continuation.resume()
        return
      }
      enterWaiters.append(continuation)
      lock.unlock()
    }
  }

  private func markEntered() -> [CheckedContinuation<Void, Never>] {
    lock.lock()
    defer { lock.unlock() }
    calls += 1
    entered = true
    let list = enterWaiters
    enterWaiters.removeAll()
    return list
  }

  private func register(_ continuation: CheckedContinuation<Void, Error>) -> Result<Void, Error>? {
    lock.lock()
    defer { lock.unlock() }
    if cancelled || Task.isCancelled {
      return .failure(CancellationError())
    }
    if resumed {
      return .success(())
    }
    resumeWaiters.append(continuation)
    return nil
  }

  func sleep(until _: ContinuousClock.Instant) async throws {
    if Task.isCancelled { throw CancellationError() }
    for waiter in markEntered() {
      waiter.resume()
    }
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        if let immediate = register(continuation) {
          continuation.resume(with: immediate)
        }
      }
    } onCancel: {
      self.cancel()
    }
  }

  func release() {
    let waiters: [CheckedContinuation<Void, Error>] = {
      lock.lock()
      defer { lock.unlock() }
      resumed = true
      let list = resumeWaiters
      resumeWaiters.removeAll()
      return list
    }()
    for waiter in waiters {
      waiter.resume()
    }
  }

  func cancel() {
    let waiters: [CheckedContinuation<Void, Error>] = {
      lock.lock()
      defer { lock.unlock() }
      cancelled = true
      let list = resumeWaiters
      resumeWaiters.removeAll()
      return list
    }()
    for waiter in waiters {
      waiter.resume(throwing: CancellationError())
    }
  }
}

private final class BoolBox: @unchecked Sendable {
  private let lock = NSLock()
  private var stored = false

  var value: Bool {
    get {
      lock.lock()
      defer { lock.unlock() }
      return stored
    }
    set {
      lock.lock()
      stored = newValue
      lock.unlock()
    }
  }
}

private final class StringLog: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []

  func append(_ value: String) {
    lock.lock()
    items.append(value)
    lock.unlock()
  }

  var values: [String] {
    lock.lock()
    defer { lock.unlock() }
    return items
  }
}

@Test
func watchOnlyUpDelayed80msDoesNotFallBehindTakeoverDown() async {
  let clock = FakeClock()
  let gate = SleepGate()
  let queued = Signal()
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock.now() },
    sleepUntil: { try await gate.sleep(until: $0) },
    onWaiterQueued: { queued.fire() }
  )
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send)
  let upA = Task {
    await coordinator.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: send)
  }
  await gate.waitToEnter()
  let downB = Task {
    await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "e1", seq: 3, send: send)
  }
  await queued.wait()
  #expect(log.events == [ButtonEvent(page: 12, usage: 233, down: true)])

  clock.advance(by: .milliseconds(80))
  gate.release()
  await upA.value
  await downB.value

  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
  ])
}

@Test
func socketReorderedArrivalDropsStaleUpWithoutExtraRelease() async {
  let clock = FakeClock()
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock.now() },
    sleepUntil: { _ in }
  )
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "e1", seq: 3, send: send)
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: send)

  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
  ])
}

@Test
func threeStreamDrainUsesPerKeyHoldFloorAndOrdersSameKey() async {
  let clock1 = FakeClock()
  let gate1 = SleepGate()
  let log1 = EventLog()
  let c1 = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock1.now() },
    sleepUntil: { try await gate1.sleep(until: $0) }
  )
  let send1: @Sendable (UInt32, UInt32, Bool) async -> Void = { log1.append($0, $1, $2) }

  await c1.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send1)
  clock1.advance(by: .milliseconds(80))
  await c1.perform(viewID: 2, page: 12, usage: 234, down: true, epoch: "e1", seq: 2, send: send1)
  await c1.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e1", seq: 3, send: send1)
  #expect(gate1.calls == 0)

  let clock2 = FakeClock()
  let gate2 = SleepGate()
  let queued2 = Signal()
  let log2 = EventLog()
  let c2 = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock2.now() },
    sleepUntil: { try await gate2.sleep(until: $0) },
    onWaiterQueued: { queued2.fire() }
  )
  let send2: @Sendable (UInt32, UInt32, Bool) async -> Void = { log2.append($0, $1, $2) }

  await c2.perform(viewID: 2, page: 12, usage: 234, down: true, epoch: "e1", seq: 1, send: send2)
  clock2.advance(by: .milliseconds(40))
  await c2.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 2, send: send2)
  clock2.advance(by: .milliseconds(40))
  let drainX = Task {
    await c2.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e1", seq: 3, send: send2)
  }
  await gate2.waitToEnter()
  let drainY = Task {
    await c2.perform(viewID: 3, page: 12, usage: 234, down: false, epoch: "e1", seq: 4, send: send2)
  }
  await drainY.value
  let downX = Task {
    await c2.perform(viewID: 3, page: 12, usage: 233, down: true, epoch: "e1", seq: 5, send: send2)
  }
  await queued2.wait()
  #expect(log2.events == [
    ButtonEvent(page: 12, usage: 234, down: true),
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 234, down: false),
  ])
  clock2.advance(by: .milliseconds(40))
  gate2.release()
  await drainX.value
  await downX.value

  #expect(log2.events.filter { $0.usage == 233 } == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
  ])
  #expect(log2.events.filter { $0.usage == 234 } == [
    ButtonEvent(page: 12, usage: 234, down: true),
    ButtonEvent(page: 12, usage: 234, down: false),
  ])
}

@Test
func staleDelayedDownIsDroppedAfterNewerUp() async {
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: send)
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send)

  #expect(log.events == [ButtonEvent(page: 12, usage: 233, down: false)])
}

@Test
func multiStationSharedHelperAllowsConcurrentEpochs() async {
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "station-1", seq: 1, send: send)
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "station-1", seq: 2, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "station-2", seq: 1, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "station-2", seq: 2, send: send)
  var seq: Int64 = 3
  for _ in 0..<3 {
    await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "station-1", seq: seq, send: send)
    seq += 1
    await coordinator.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "station-1", seq: seq, send: send)
    seq += 1
  }
  #expect(log.events.count == 10)
}

@Test
func unseenOldEpochUpCannotReleaseLiveHoldAcross70Epochs() async {
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "e2", seq: 1, send: send)
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: send)
  // Same-epoch delayed down from e1 is rejected by its recorded seq within the epoch window.
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send)
  // Even after 70+ distinct other epochs, e2's live hold is never released AND e1's delayed down (seq 1)
  // is NEVER revived (bounded admission keeps e1's history intact instead of evicting it).
  for i in 0..<70 {
    await coordinator.perform(viewID: UInt64(100 + i), page: 12, usage: 233, down: false, epoch: "other-\(i)", seq: 1, send: send)
  }
  #expect(await coordinator.trackedEpochCount <= SimulatorButtonCoordinator.maxTrackedEpochs)
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send)
  #expect(log.events == [ButtonEvent(page: 12, usage: 233, down: true)])
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e2", seq: 2, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "e2", seq: 3, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e2", seq: 4, send: send)
  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
  ])
}

@Test
func compensatingUpEnforcesHoldFloorAndDownAtStartsAfterSend() async {
  let clock = FakeClock()
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock.now() },
    sleepUntil: { deadline in
      let delta = clock.now().duration(to: deadline)
      if delta > .zero { clock.advance(by: delta) }
    }
  )
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { page, usage, down in
    log.append(page, usage, down, at: clock.elapsed())
  }

  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send)
  clock.advance(by: .milliseconds(20))
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "e1", seq: 2, send: send)
  #expect(log.timed == [
    TimedEvent(event: ButtonEvent(page: 12, usage: 233, down: true), at: .zero),
    TimedEvent(event: ButtonEvent(page: 12, usage: 233, down: false), at: .milliseconds(80)),
    TimedEvent(event: ButtonEvent(page: 12, usage: 233, down: true), at: .milliseconds(80)),
  ])

  // Slow down send: 80ms floor starts after send completes, not before.
  let slowClock = FakeClock()
  let slowLog = EventLog()
  let slow = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { slowClock.now() },
    sleepUntil: { deadline in
      let delta = slowClock.now().duration(to: deadline)
      if delta > .zero { slowClock.advance(by: delta) }
    }
  )
  let slowSend: @Sendable (UInt32, UInt32, Bool) async -> Void = { page, usage, down in
    if down { slowClock.advance(by: .milliseconds(50)) }
    slowLog.append(page, usage, down, at: slowClock.elapsed())
  }
  await slow.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: slowSend)
  await slow.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: slowSend)
  #expect(slowLog.timed == [
    TimedEvent(event: ButtonEvent(page: 12, usage: 233, down: true), at: .milliseconds(50)),
    TimedEvent(event: ButtonEvent(page: 12, usage: 233, down: false), at: .milliseconds(130)),
  ])
}

@Test
func cancelledQueuedDownEmitsNothing() async {
  let clock = FakeClock()
  let gate = SleepGate()
  let queued = Signal()
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock.now() },
    sleepUntil: { try await gate.sleep(until: $0) },
    onWaiterQueued: { queued.fire() }
  )
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send)
  let upA = Task {
    await coordinator.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: send)
  }
  await gate.waitToEnter()
  let cancelledDown = Task {
    await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "e1", seq: 3, send: send)
  }
  await queued.wait()
  cancelledDown.cancel()
  gate.release()
  await upA.value
  await cancelledDown.value

  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
  ])
}

@Test
func cancellationDuringReleaseSleepFlushesReleaseAndHandsTurnToSuccessor() async {
  let clock = FakeClock()
  let gate = SleepGate()
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock.now() },
    sleepUntil: { try await gate.sleep(until: $0) }
  )
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  await coordinator.perform(viewID: 1, page: 12, usage: 234, down: true, epoch: "e1", seq: 1, send: send)
  let soleUp = Task {
    await coordinator.perform(viewID: 1, page: 12, usage: 234, down: false, epoch: "e1", seq: 2, send: send)
  }
  await gate.waitToEnter()
  soleUp.cancel()
  await soleUp.value
  #expect(log.events == [
    ButtonEvent(page: 12, usage: 234, down: true),
    ButtonEvent(page: 12, usage: 234, down: false),
  ])

  let gate2 = SleepGate()
  let queued2 = Signal()
  let log2 = EventLog()
  let c2 = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock.now() },
    sleepUntil: { try await gate2.sleep(until: $0) },
    onWaiterQueued: { queued2.fire() }
  )
  let send2: @Sendable (UInt32, UInt32, Bool) async -> Void = { log2.append($0, $1, $2) }
  await c2.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send2)
  let cancelledUp = Task {
    await c2.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: send2)
  }
  await gate2.waitToEnter()
  let successorDown = Task {
    await c2.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "e1", seq: 3, send: send2)
  }
  await queued2.wait()
  cancelledUp.cancel()
  await cancelledUp.value
  await successorDown.value

  #expect(log2.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
  ])
}

@Test
func momentaryNamedButtonSerializesAgainstHidHoldAndDropsStaleSeq() async {
  let clock = FakeClock()
  let events = StringLog()
  let coordinator = SimulatorButtonCoordinator(
    minHold: .milliseconds(80),
    now: { clock.now() },
    sleepUntil: { deadline in
      let delta = clock.now().duration(to: deadline)
      if delta > .zero { clock.advance(by: delta) }
    }
  )

  await coordinator.perform(viewID: 1, page: 0x0C, usage: 0xE9, down: true, epoch: "e1", seq: 1) { _, _, down in
    events.append(down ? "hid-down" : "hid-up")
  }
  await coordinator.performMomentary(
    viewID: 2,
    page: 0x0C,
    usage: 0xE9,
    epoch: "e1",
    seq: 3,
    sendRelease: { _, _, _ in events.append("release-before-tap") },
    sendTap: { events.append("tap-volume-up") }
  )
  await coordinator.performMomentary(
    viewID: 1,
    page: 0x0C,
    usage: 0xE9,
    epoch: "e1",
    seq: 2,
    sendRelease: { _, _, _ in events.append("stale-release") },
    sendTap: { events.append("stale-tap") }
  )
  #expect(events.values == ["hid-down", "release-before-tap", "tap-volume-up"])
}

@Test
func boundedHistoryCapsUnheldKeysPreservesHeldKeyAndProtectsDelayedDownAcrossViewExit() async {
  let coordinator = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { _, _, _ in }

  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 10, send: send)
  for u in 1...10_000 {
    await coordinator.perform(viewID: 1, page: 7, usage: UInt32(u), down: false, epoch: "e1", seq: Int64(u), send: send)
  }
  #expect(await coordinator.trackedHistoryKeyCount <= SimulatorButtonCoordinator.maxTrackedKeys)
  // Held key (12, 233) history was not evicted, so stale seq=5 is still dropped.
  let log = EventLog()
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: "e1", seq: 5, send: { log.append($0, $1, $2) })
  #expect(log.events.isEmpty)

  await coordinator.finishView(viewID: 1, send: { log.append($0, $1, $2) })
  #expect(log.events == [ButtonEvent(page: 12, usage: 233, down: false)])
  #expect(await coordinator.trackedHistoryKeyCount <= SimulatorButtonCoordinator.maxTrackedKeys)

  // View B drains X↑ (seq 2), floods 10,000 distinct other unpaired ups (forcing X's key entry out of lastSeq),
  // and closes while View A still has a stale X↓ (seq 1) delayed behind slow paste: evictedFloor must STILL drop X↓1,
  // while a fresh X↓ (seq 10003) still succeeds!
  let c2 = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let log2 = EventLog()
  let send2: @Sendable (UInt32, UInt32, Bool) async -> Void = { log2.append($0, $1, $2) }
  await c2.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: send2)
  for u in 1...10_000 {
    await c2.perform(viewID: 2, page: 7, usage: UInt32(u), down: false, epoch: "e1", seq: Int64(2 + u), send: { _, _, _ in })
  }
  #expect(await c2.trackedHistoryKeyCount <= SimulatorButtonCoordinator.maxTrackedKeys)
  await c2.finishView(viewID: 2, send: send2)
  await c2.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send2)
  #expect(log2.events == [ButtonEvent(page: 12, usage: 233, down: false)])
  await c2.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 10_003, send: send2)
  #expect(log2.events == [
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
  ])
}

@Test
func opQueueShutdownCancelsStalledPasteDrainsBufferedReleaseAndKeepsHubContinuity() async {
  let hub = SimulatorButtonHub()
  let udid = "TEST-\(UUID().uuidString)"
  let rA = hub.acquire(udid: udid)
  let queue = SimulatorOpQueue()
  let trace = StringLog()
  let pasteStarted = Signal()
  let pasteCancelled = Signal()
  let acquiredB = Signal()
  let sameCoordinator = BoolBox()

  queue.start { op in
    switch op["op"] as? String {
    case "paste":
      pasteStarted.fire()
      do {
        try await withTaskCancellationHandler {
          try await Task.sleep(for: .seconds(30))
        } onCancel: {
          pasteCancelled.fire()
        }
      } catch {}
    case "hid":
      guard let parsed = SimulatorView.parseHIDOp(op) else { return }
      await rA.coordinator.perform(
        viewID: rA.viewID,
        page: parsed.page,
        usage: parsed.usage,
        down: parsed.down,
        epoch: parsed.epoch,
        seq: parsed.seq
      ) { _, _, down in
        trace.append(down ? "down" : "up")
      }
    case "key":
      if let type = op["type"] as? String {
        trace.append("key-\(type)")
      }
    case "touch":
      if let type = op["type"] as? String {
        trace.append("touch-\(type)")
      }
    default:
      break
    }
  }

  queue.yield(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1", "seq": 1])
  queue.yield(["op": "key", "type": "down", "usage": 4])
  queue.yield(["op": "touch", "type": "begin", "x": 0.5, "y": 0.5])
  queue.yield(["op": "paste", "text": "hello"])
  await pasteStarted.wait()
  queue.yield(["op": "key", "type": "up", "usage": 4])
  queue.yield(["op": "touch", "type": "end", "x": 0.5, "y": 0.5])
  queue.yield(["op": "hid", "page": 12, "usage": 233, "down": false, "epoch": "e1", "seq": 2])
  // New presses buffered behind paste must still be dropped during shutdown.
  queue.yield(["op": "key", "type": "down", "usage": 5])
  queue.yield(["op": "hid", "page": 12, "usage": 234, "down": true, "epoch": "e1", "seq": 3])

  let teardown = Task {
    await queue.shutdown(
      coordinator: rA.coordinator,
      viewID: rA.viewID,
      sendRelease: { _, _, _ in trace.append("finish-up") },
      close: {
        #expect(hub.refCount(udid: udid) == 1)
        let rB = hub.acquire(udid: udid)
        sameCoordinator.value = (rB.coordinator === rA.coordinator)
        acquiredB.fire()
        trace.append("close")
      },
      releaseHub: { _ = hub.release(udid: udid) }
    )
  }
  await pasteCancelled.wait()
  await acquiredB.wait()
  await teardown.value

  #expect(sameCoordinator.value)
  #expect(trace.values == ["down", "key-down", "touch-begin", "key-up", "touch-end", "up", "close"])
  #expect(hub.refCount(udid: udid) == 1)
  hub.release(udid: udid)
  #expect(hub.refCount(udid: udid) == 0)

  // Abrupt EOF without buffered A↑ releases owned hold via finishView before close.
  let rC = hub.acquire(udid: udid)
  let q2 = SimulatorOpQueue()
  let trace2 = StringLog()
  let downDone = Signal()
  q2.start { op in
    guard let parsed = SimulatorView.parseHIDOp(op) else { return }
    await rC.coordinator.perform(
      viewID: rC.viewID,
      page: parsed.page,
      usage: parsed.usage,
      down: parsed.down,
      epoch: parsed.epoch,
      seq: parsed.seq
    ) { _, _, down in
      trace2.append(down ? "down" : "up")
      if down { downDone.fire() }
    }
  }
  q2.yield(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1", "seq": 1])
  await downDone.wait()
  await q2.shutdown(
    coordinator: rC.coordinator,
    viewID: rC.viewID,
    sendRelease: { _, _, _ in trace2.append("finish-up") },
    close: { trace2.append("close") },
    releaseHub: { _ = hub.release(udid: udid) }
  )
  #expect(trace2.values == ["down", "finish-up", "close"])
  #expect(hub.refCount(udid: udid) == 0)
}

@Test
func parseHIDOpAndStampValidateExactNumericRangesAndLegacyAbsence() {
  let valid = SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1", "seq": NSNumber(value: Int64.max)])
  #expect(valid?.page == 12)
  #expect(valid?.usage == 233)
  #expect(valid?.down == true)
  #expect(valid?.epoch == "e1")
  #expect(valid?.seq == Int64.max)

  let legacy = SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": false])
  #expect(legacy?.epoch == nil && legacy?.seq == nil)

  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 1.5, "usage": 233, "down": true]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": NSNumber(value: Int64(4_294_967_529)), "down": true]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": -1, "usage": 233, "down": true]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": true, "usage": 233, "down": true]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1", "seq": 1.5]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1", "seq": 0]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1", "seq": -1]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1", "seq": true]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1", "seq": "1"]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": true, "epoch": "e1"]) == nil)
  #expect(SimulatorView.parseHIDOp(["op": "hid", "page": 12, "usage": 233, "down": true, "seq": 1]) == nil)

  #expect(SimulatorView.namedButtonHID("home")?.page == 0x0C && SimulatorView.namedButtonHID("home")?.usage == 0x40)
  #expect(SimulatorView.namedButtonHID("lock")?.usage == 0x30)
  #expect(SimulatorView.namedButtonHID("side_button")?.usage == 0x30)
  #expect(SimulatorView.namedButtonHID("volume_up")?.usage == 0xE9)
  #expect(SimulatorView.namedButtonHID("volume_down")?.usage == 0xEA)
  #expect(SimulatorView.namedButtonHID("keyboard") == nil)
}

@Test
func legacyNilEpochAndSeqWorkAndHubRefcountsCleanUp() async {
  let clock = FakeClock()
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { clock.now() }, sleepUntil: { _ in })
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: nil, seq: nil, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: nil, seq: nil, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: nil, seq: nil, send: send)
  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
  ])

  let hub = SimulatorButtonHub()
  let udid = "TEST-\(UUID().uuidString)"
  let r1 = hub.acquire(udid: udid, epoch: "e1")
  let r2 = hub.acquire(udid: udid, epoch: "e2")
  #expect(r1.coordinator === r2.coordinator)
  #expect(r1.injector === r2.injector)
  #expect(r1.viewID != r2.viewID)
  #expect(hub.refCount(udid: udid) == 2)
  #expect(hub.release(udid: udid) == nil)
  #expect(hub.refCount(udid: udid) == 1)
  let removed = hub.release(udid: udid)
  #expect(removed === r1.injector)
  #expect(hub.refCount(udid: udid) == 0)
  let r3 = hub.acquire(udid: udid, epoch: "e3")
  #expect(r3.coordinator !== r1.coordinator)
  #expect(r3.injector !== r1.injector)
  #expect(r3.viewID != r1.viewID && r3.viewID != r2.viewID)
  let removed3 = hub.release(udid: udid)
  #expect(removed3 === r3.injector)
  #expect(hub.refCount(udid: udid) == 0)
}

@Test
func legacyUntaggedUpChecksViewOwnershipWhileTaggedCrossViewReleaseWorks() async {
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  // Legacy untagged: A↓, B↓ (compensating A↑ + B↓), A↑ must be dropped and keep B held until B↑.
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: nil, seq: nil, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: nil, seq: nil, send: send)
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: false, epoch: nil, seq: nil, send: send)
  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
  ])
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: nil, seq: nil, send: send)
  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
  ])

  // Tagged cross-view release with same epoch and higher seq still releases cleanly.
  let taggedLog = EventLog()
  let taggedSend: @Sendable (UInt32, UInt32, Bool) async -> Void = { taggedLog.append($0, $1, $2) }
  await coordinator.perform(viewID: 10, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: taggedSend)
  await coordinator.perform(viewID: 11, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: taggedSend)
  #expect(taggedLog.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
  ])
}

@Test
func disconnectReleasesInInsertionOrderAndDeduplicatesHandoffUps() async {
  let log = EventLog()
  let coordinator = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  // Register both views under e1 so e1 stays active when A finishes before B drains handoff releases.
  coordinator.registerOpenView(viewID: 1, epoch: "e1")
  coordinator.registerOpenView(viewID: 2, epoch: "e1")

  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send)
  await coordinator.perform(viewID: 1, page: 12, usage: 48, down: true, epoch: "e1", seq: 2, send: send)
  // Same-owner repeat down on 233 preserves its original insertion slot ahead of 48.
  await coordinator.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 3, send: send)
  // finishView(A) releases in exact insertion order: 233↑ then 48↑ (NOT numeric 48↑, 233↑).
  await coordinator.finishView(viewID: 1, send: send)
  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 48, down: true),
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 48, down: false),
  ])

  // B drains handoff ups (seq 5, 6): zero duplicate ups emitted.
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e1", seq: 5, send: send)
  await coordinator.perform(viewID: 2, page: 12, usage: 48, down: false, epoch: "e1", seq: 6, send: send)
  #expect(log.events.count == 5)

  // Delayed 233↓ with seq 4 (strictly newer than original down seq 3, older than deduplicated up seq 5)
  // MUST be dropped, proving deduplication recorded seq 5.
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: true, epoch: "e1", seq: 4, send: send)
  #expect(log.events.count == 5)

  // Subsequent manual unpaired 233↑ (seq 7) still forwards.
  await coordinator.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e1", seq: 7, send: send)
  #expect(log.events == [
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 48, down: true),
    ButtonEvent(page: 12, usage: 233, down: true),
    ButtonEvent(page: 12, usage: 233, down: false),
    ButtonEvent(page: 12, usage: 48, down: false),
    ButtonEvent(page: 12, usage: 233, down: false),
  ])
  await coordinator.finishView(viewID: 2, send: send)
}

@Test
func quiescentEpochReclamationSupports100StationsWithOpenWatcherWhileProtectingActiveEpoch() async {
  let coordinator = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let log = EventLog()
  let send: @Sendable (UInt32, UInt32, Bool) async -> Void = { log.append($0, $1, $2) }

  // Watch-only viewer from e0 stays open across 100 distinct stations e1..e100.
  coordinator.registerOpenView(viewID: 1, epoch: "e0")
  for i in 1...100 {
    let vid = UInt64(100 + i)
    let ep = "e\(i)"
    coordinator.registerOpenView(viewID: vid, epoch: ep)
    await coordinator.perform(viewID: vid, page: 12, usage: 233, down: true, epoch: ep, seq: 1, send: send)
    await coordinator.perform(viewID: vid, page: 12, usage: 233, down: false, epoch: ep, seq: 2, send: send)
    await coordinator.finishView(viewID: vid, send: send)
    #expect(await coordinator.trackedEpochCount <= 2)
  }
  #expect(log.events.count == 200)
  await coordinator.finishView(viewID: 1, send: send)

  // Active epoch protection: A stays open (stalled behind slow paste), B drains X↑2 and finishes.
  // e1 is NOT quiescent because A is still open, so A's delayed X↓1 must still be dropped.
  let c2 = SimulatorButtonCoordinator(minHold: .milliseconds(80), now: { .now }, sleepUntil: { _ in })
  let log2 = EventLog()
  let send2: @Sendable (UInt32, UInt32, Bool) async -> Void = { log2.append($0, $1, $2) }
  c2.registerOpenView(viewID: 1, epoch: "e1")
  c2.registerOpenView(viewID: 2, epoch: "e1")
  await c2.perform(viewID: 2, page: 12, usage: 233, down: false, epoch: "e1", seq: 2, send: send2)
  await c2.finishView(viewID: 2, send: send2)
  #expect(await c2.trackedEpochCount == 1)
  await c2.perform(viewID: 1, page: 12, usage: 233, down: true, epoch: "e1", seq: 1, send: send2)
  #expect(log2.events == [ButtonEvent(page: 12, usage: 233, down: false)])
  await c2.finishView(viewID: 1, send: send2)
  #expect(await c2.trackedEpochCount == 0)
}

private final class XPCReceiverState: @unchecked Sendable {
  private let lock = NSLock()
  var peers: [xpc_connection_t] = []
  var received: [ButtonEvent] = []
  var expectedCount = 0
  let done = Signal()

  func addPeer(_ peer: xpc_connection_t) {
    lock.lock()
    peers.append(peer)
    lock.unlock()
  }

  func record(_ event: ButtonEvent) {
    let fire: Bool = {
      lock.lock()
      defer { lock.unlock() }
      received.append(event)
      return expectedCount > 0 && received.count >= expectedCount
    }()
    if fire {
      done.fire()
    }
  }

  func cancelPeers() {
    let snapshot: [xpc_connection_t] = {
      lock.lock()
      defer { lock.unlock() }
      let copy = peers
      peers.removeAll()
      return copy
    }()
    for peer in snapshot {
      xpc_connection_cancel(peer)
    }
  }

  var events: [ButtonEvent] {
    lock.lock()
    defer { lock.unlock() }
    return received
  }
}

private actor SingleXPCButtonChannel {
  private let connection: xpc_connection_t

  init(connection: xpc_connection_t) {
    self.connection = connection
  }

  func send(page: UInt32, usage: UInt32, down: Bool) {
    let dict = xpc_dictionary_create(nil, nil, 0)
    xpc_dictionary_set_uint64(dict, "page", UInt64(page))
    xpc_dictionary_set_uint64(dict, "usage", UInt64(usage))
    xpc_dictionary_set_bool(dict, "down", down)
    xpc_connection_send_message(connection, dict)
  }
}

@Test
func sharedSingleXPCConnectionDeliversMultiViewButtonsInExactFIFOOrder() async {
  let listenerQueue = DispatchQueue(label: "stillfail.test.xpc.listener")
  let clientQueue = DispatchQueue(label: "stillfail.test.xpc.client")
  let state = XPCReceiverState()

  let rounds = 60
  var expected: [ButtonEvent] = []
  expected.reserveCapacity(rounds * 6)
  for _ in 0..<rounds {
    // Pattern 1: A↓1, A↑2, B↓3, B↑4 on key 233
    expected.append(ButtonEvent(page: 12, usage: 233, down: true))
    expected.append(ButtonEvent(page: 12, usage: 233, down: false))
    expected.append(ButtonEvent(page: 12, usage: 233, down: true))
    expected.append(ButtonEvent(page: 12, usage: 233, down: false))
    // Pattern 2: A↓1, B↑2 (same-key cross-view handoff release on key 233)
    expected.append(ButtonEvent(page: 12, usage: 233, down: true))
    expected.append(ButtonEvent(page: 12, usage: 233, down: false))
  }
  state.expectedCount = expected.count

  let listener = xpc_connection_create(nil, listenerQueue)
  let endpoint = xpc_endpoint_create(listener)
  xpc_connection_set_event_handler(listener) { event in
    guard xpc_get_type(event) == XPC_TYPE_CONNECTION else { return }
    let peer = event
    state.addPeer(peer)
    xpc_connection_set_target_queue(peer, listenerQueue)
    xpc_connection_set_event_handler(peer) { msg in
      guard xpc_get_type(msg) == XPC_TYPE_DICTIONARY else { return }
      if xpc_dictionary_get_bool(msg, "barrier") {
        if let reply = xpc_dictionary_create_reply(msg) {
          xpc_dictionary_set_bool(reply, "ok", true)
          xpc_connection_send_message(peer, reply)
        }
        return
      }
      let page = UInt32(xpc_dictionary_get_uint64(msg, "page"))
      let usage = UInt32(xpc_dictionary_get_uint64(msg, "usage"))
      let down = xpc_dictionary_get_bool(msg, "down")
      state.record(ButtonEvent(page: page, usage: usage, down: down))
    }
    xpc_connection_resume(peer)
  }
  // Hold receiver delivery while all multi-view sends enqueue to exercise real XPC queue backlog deterministically.
  listenerQueue.suspend()
  xpc_connection_resume(listener)

  let client = xpc_connection_create_from_endpoint(endpoint)
  xpc_connection_set_target_queue(client, clientQueue)
  xpc_connection_set_event_handler(client) { _ in }
  xpc_connection_resume(client)

  let channel = SingleXPCButtonChannel(connection: client)
  let hub = SimulatorButtonHub {
    SharedSimulatorButtonInjector(
      sendHardwareButton: { page, usage, down in
        await channel.send(page: page, usage: usage, down: down)
      },
      sendButton: { button, _ in
        if let hid = SimulatorView.namedButtonHID(button) {
          await channel.send(page: hid.page, usage: hid.usage, down: true)
          await channel.send(page: hid.page, usage: hid.usage, down: false)
        }
      }
    )
  }
  let udid = "XPC-TEST-\(UUID().uuidString)"
  let viewA = hub.acquire(udid: udid, epoch: "e1")
  let viewB = hub.acquire(udid: udid, epoch: "e1")
  #expect(viewA.coordinator === viewB.coordinator)
  #expect(viewA.injector === viewB.injector)
  try? await viewA.injector.ensureReady(deviceUDID: udid, duoHelper: "")
  try? await viewB.injector.ensureReady(deviceUDID: udid, duoHelper: "")

  let coordinator = SimulatorButtonCoordinator(minHold: .zero, now: { .now }, sleepUntil: { _ in })
  let sendA: @Sendable (UInt32, UInt32, Bool) async -> Void = { page, usage, down in
    await viewA.injector.sendHardwareButton(page: page, usage: usage, down: down)
  }
  let sendB: @Sendable (UInt32, UInt32, Bool) async -> Void = { page, usage, down in
    await viewB.injector.sendHardwareButton(page: page, usage: usage, down: down)
  }

  var seq: Int64 = 1
  for _ in 0..<rounds {
    await coordinator.perform(viewID: viewA.viewID, page: 12, usage: 233, down: true, epoch: "e1", seq: seq, send: sendA)
    seq += 1
    await coordinator.perform(viewID: viewA.viewID, page: 12, usage: 233, down: false, epoch: "e1", seq: seq, send: sendA)
    seq += 1
    await coordinator.perform(viewID: viewB.viewID, page: 12, usage: 233, down: true, epoch: "e1", seq: seq, send: sendB)
    seq += 1
    await coordinator.perform(viewID: viewB.viewID, page: 12, usage: 233, down: false, epoch: "e1", seq: seq, send: sendB)
    seq += 1

    await coordinator.perform(viewID: viewA.viewID, page: 12, usage: 233, down: true, epoch: "e1", seq: seq, send: sendA)
    seq += 1
    await coordinator.perform(viewID: viewB.viewID, page: 12, usage: 233, down: false, epoch: "e1", seq: seq, send: sendB)
    seq += 1
  }

  listenerQueue.resume()
  await state.done.wait()

  // Flush with a reply barrier on the same connection so any unexpected extra message would already be recorded.
  let barrierDone = Signal()
  let barrier = xpc_dictionary_create(nil, nil, 0)
  xpc_dictionary_set_bool(barrier, "barrier", true)
  xpc_connection_send_message_with_reply(client, barrier, clientQueue) { _ in
    barrierDone.fire()
  }
  await barrierDone.wait()
  #expect(hub.release(udid: udid) == nil)
  let closedInjector = hub.release(udid: udid)
  #expect(closedInjector === viewA.injector)
  await closedInjector?.close()
  xpc_connection_cancel(client)
  state.cancelPeers()
  xpc_connection_cancel(listener)

  let got = state.events
  #expect(got == expected)
  var heldKeys: Set<UInt64> = []
  for ev in got {
    let k = (UInt64(ev.page) << 32) | UInt64(ev.usage)
    if ev.down { heldKeys.insert(k) } else { heldKeys.remove(k) }
  }
  #expect(heldKeys.isEmpty)
}


@Test
func opQueueFenceIsSaidBackInOrderOnlyOnceEveryOpBeforeItIsDone() async {
  let queue = SimulatorOpQueue()
  let trace = StringLog()
  let pasteStarted = Signal()
  let pasteGo = Signal()
  let lastSaid = Signal()
  queue.start(perform: { op in
    switch op["op"] as? String {
    case "paste":
      pasteStarted.fire()
      await pasteGo.wait()
      trace.append("paste")
    case "key":
      trace.append("key-\(op["type"] as? String ?? "")")
    default:
      break
    }
  }, fenced: { id, failed in
    trace.append("fenced-\(id)\(failed.map { ":" + $0 } ?? "")")
    if id == "b" { lastSaid.fire() }
  })
  queue.yield(["op": "key", "type": "down", "usage": 4])
  queue.yield(["op": "paste", "text": "hello"])
  queue.yield(["op": "fence", "id": "a"])
  queue.yield(["op": "key", "type": "up", "usage": 4])
  // (a fence with no id, an empty one or one too long is dropped unsaid, the ops after it run on)
  queue.yield(["op": "fence"])
  queue.yield(["op": "fence", "id": ""])
  queue.yield(["op": "fence", "id": String(repeating: "x", count: SimulatorOpQueue.fenceIDMax + 1)])
  queue.yield(["op": "fence", "id": "b"])
  await pasteStarted.wait()
  // The paste under way holds the fence behind it: nothing said yet.
  #expect(trace.values == ["key-down"])
  pasteGo.fire()
  await lastSaid.wait()
  #expect(trace.values == ["key-down", "paste", "fenced-a", "key-up", "fenced-b"])
  await queue.stop()?.value
}

@Test
func opQueueFenceIsNeverSaidOnceTheQueueHasStopped() async {
  let queue = SimulatorOpQueue()
  let trace = StringLog()
  let pasteStarted = Signal()
  let pasteCancelled = Signal()
  queue.start(perform: { op in
    guard op["op"] as? String == "paste" else { return }
    pasteStarted.fire()
    await withTaskCancellationHandler {
      await pasteCancelled.wait()
    } onCancel: {
      pasteCancelled.fire()
    }
    trace.append("paste-ended")
  }, fenced: { id, _ in trace.append("fenced-\(id)") })
  queue.yield(["op": "paste", "text": "hello"])
  queue.yield(["op": "fence", "id": "behind-paste"])
  await pasteStarted.wait()
  // The connection ends (EOF: SimulatorView.stop): the paste is cut short, so its fence is not said.
  let consumer = queue.stop()
  await pasteCancelled.wait()
  await consumer?.value
  queue.yield(["op": "fence", "id": "after-stop"])
  #expect(trace.values == ["paste-ended"])
}

@Test
func fenceIDsAreBoundedNonEmptyStrings() {
  #expect(SimulatorOpQueue.fenceID(["op": "fence", "id": "f1"]) == "f1")
  #expect(SimulatorOpQueue.fenceID(["op": "fence", "id": String(repeating: "x", count: SimulatorOpQueue.fenceIDMax)]) != nil)
  #expect(SimulatorOpQueue.fenceID(["op": "fence", "id": String(repeating: "x", count: SimulatorOpQueue.fenceIDMax + 1)]) == nil)
  #expect(SimulatorOpQueue.fenceID(["op": "fence", "id": ""]) == nil)
  #expect(SimulatorOpQueue.fenceID(["op": "fence", "id": 7]) == nil)
  #expect(SimulatorOpQueue.fenceID(["op": "fence"]) == nil)
}

@Test
func aFenceWaitsForAWheelBurstUnderWayAndTheNextBurstDoesNot() async {
  let queue = SimulatorOpQueue()
  let scrolls = SimulatorScrolls()
  let trace = StringLog()
  let burstGo = Signal()
  let fenceWaits = Signal()
  let said = Signal()
  queue.start(perform: { op in
    guard op["op"] as? String == "scroll" else { return }
    let n = op["n"] as? Int ?? 0
    trace.append("scroll-\(n)")
    // (as the injector's drag: it ends a moment after the wheel stops, not waited for by the op)
    scrolls.run {
      await burstGo.wait()
      trace.append("lift-\(n)")
    }
  }, fenced: { id, _ in
    trace.append("fenced-\(id)")
    said.fire()
  }, beforeFence: {
    fenceWaits.fire()
    await scrolls.drain()
  })
  queue.yield(["op": "scroll", "n": 1])
  queue.yield(["op": "scroll", "n": 2])
  queue.yield(["op": "fence", "id": "f"])
  await fenceWaits.wait()
  // Both bursts were taken at once; the fence waits for their lifts.
  #expect(trace.values == ["scroll-1", "scroll-2"])
  burstGo.fire()
  await said.wait()
  let got = trace.values
  #expect(got.count == 5 && got.last == "fenced-f" && Set(got[2..<4]) == ["lift-1", "lift-2"])
  await queue.stop()?.value
}

@Test
func aViewsEndLiftsAWheelsFingerBeforeItClosesTheInjector() async {
  let hub = SimulatorButtonHub()
  let udid = "TEST-\(UUID().uuidString)"
  let r = hub.acquire(udid: udid)
  let queue = SimulatorOpQueue()
  let scrolls = SimulatorScrolls()
  let trace = StringLog()
  let burstStarted = Signal()
  let lifted = Signal()
  queue.start(perform: { _ in })
  scrolls.run {
    burstStarted.fire()
    // (the injector's idle wait: told to end at once, it lifts the finger then)
    await withTaskCancellationHandler {
      await lifted.wait()
    } onCancel: {
      lifted.fire()
    }
    trace.append("lift")
  }
  await burstStarted.wait()
  await queue.shutdown(
    coordinator: r.coordinator,
    viewID: r.viewID,
    sendRelease: { _, _, _ in },
    close: {
      await scrolls.drain(cancel: true)
      trace.append("close")
    },
    releaseHub: { _ = hub.release(udid: udid) }
  )
  #expect(trace.values == ["lift", "close"])
}

@Test
func aFailedPasteIsSaidWithTheNextFenceAndWhatFollowsItIsDroppedUntilThen() async {
  let queue = SimulatorOpQueue()
  let trace = StringLog()
  let said = Signal()
  queue.dropsAfterFailure = true
  queue.start(perform: { op in
    let name = op["op"] as? String ?? ""
    let type = op["type"] as? String ?? ""
    trace.append(type.isEmpty ? name : "\(name)-\(type)")
    // (pbcopy failed: no ⌘V)
    if name == "paste", op["text"] as? String == "bad" { queue.fail("the simulator did not take the pasted text") }
  }, fenced: { id, failed in
    trace.append("fenced-\(id)\(failed.map { ":" + $0 } ?? "")")
    if id == "2" { said.fire() }
  })
  queue.yield(["op": "key", "type": "down", "usage": 225])
  queue.yield(["op": "paste", "text": "bad"])
  // Dropped: the rest of the batch; the lift still goes.
  queue.yield(["op": "paste", "text": "next piece"])
  queue.yield(["op": "key", "type": "down", "usage": 4])
  queue.yield(["op": "key", "type": "up", "usage": 225])
  queue.yield(["op": "fence", "id": "1"])
  // The next batch runs, and its fence says no failure.
  queue.yield(["op": "key", "type": "down", "usage": 5])
  queue.yield(["op": "fence", "id": "2"])
  await said.wait()
  #expect(trace.values == [
    "key-down", "paste", "key-up", "fenced-1:the simulator did not take the pasted text", "key-down", "fenced-2",
  ])
  await queue.stop()?.value
}

@Test
func aPersonTakingOverDuringAnAgentsSlowPasteIsNotHeldBackAndTheAgentsCommandVIsNotSent() async {
  let udid = "TEST-\(UUID().uuidString)"
  let turns = SimulatorInputTurns.acquire(udid: udid)
  defer { SimulatorInputTurns.release(udid: udid) }
  let batch = SimulatorBatch(turns: turns)
  let queue = SimulatorOpQueue()
  let trace = StringLog()
  let copying = Signal()
  let copied = Signal()
  let said = Signal()
  queue.dropsAfterFailure = true
  queue.start(perform: { op in
    if op["op"] as? String == "paste" {
      // (`simctl pbcopy`, seconds, outside every turn)
      await batch.paste(queue: queue, copy: {
        copying.fire()
        await copied.wait()
        return true
      }, command: { trace.append("command-v") })
      return
    }
    guard await batch.step(release: SimulatorOpQueue.isReleaseOp(op), queue: queue) else { return }
    trace.append("key-\(op["type"] as? String ?? "")-\(op["usage"] as? Int ?? 0)")
  }, fenced: { id, failed in
    batch.reset()
    trace.append("fenced-\(id)\(failed.map { ":" + $0 } ?? "")")
    said.fire()
  })
  queue.yield(["op": "key", "type": "down", "usage": 4])
  queue.yield(["op": "paste", "text": "hello"])
  queue.yield(["op": "key", "type": "down", "usage": 5])
  queue.yield(["op": "key", "type": "up", "usage": 4])
  queue.yield(["op": "fence", "id": "f"])
  await copying.wait()
  // The person's click from another view goes at once, with the agent's pbcopy still under way.
  await turns.step()
  trace.append("person")
  copied.fire()
  await said.wait()
  // No ⌘V; the key after it dropped, the lift of the one before sent.
  #expect(trace.values == ["key-down-4", "person", "key-up-4", "fenced-f:\(SimulatorBatch.takenOver)"])
  await queue.stop()?.value
}

@Test
func aPersonsSecondClickBetweenAnAgentsPastePiecesStopsTheRestAndANewBatchGoesAgain() async {
  let udid = "TEST-\(UUID().uuidString)"
  let turns = SimulatorInputTurns.acquire(udid: udid)
  defer { SimulatorInputTurns.release(udid: udid) }
  // The person's view clicked before the agent's opened: the same view clicking again must still count.
  await turns.step()
  let batch = SimulatorBatch(turns: turns)
  let queue = SimulatorOpQueue()
  let trace = StringLog()
  let firstDone = Signal()
  let secondGo = Signal()
  let firstSaid = Signal()
  let secondSaid = Signal()
  queue.dropsAfterFailure = true
  queue.start(perform: { op in
    let text = op["text"] as? String ?? ""
    if text == "second" {
      firstDone.fire()
      await secondGo.wait()
    }
    await batch.paste(queue: queue, copy: {
      trace.append("pbcopy-\(text)")
      return true
    }, command: { trace.append("command-v-\(text)") })
  }, fenced: { id, failed in
    batch.reset()
    trace.append("fenced-\(id)\(failed.map { ":" + $0 } ?? "")")
    (id == "f" ? firstSaid : secondSaid).fire()
  })
  queue.yield(["op": "paste", "text": "first"])
  queue.yield(["op": "paste", "text": "second"])
  queue.yield(["op": "fence", "id": "f"])
  await firstDone.wait()
  await turns.step()
  trace.append("person")
  secondGo.fire()
  await firstSaid.wait()
  // The second piece is neither copied nor pasted; the fence says why.
  #expect(trace.values == ["pbcopy-first", "command-v-first", "person", "fenced-f:\(SimulatorBatch.takenOver)"])
  // The next batch begins from the steps given now.
  queue.yield(["op": "paste", "text": "third"])
  queue.yield(["op": "fence", "id": "g"])
  await secondSaid.wait()
  #expect(Array(trace.values.suffix(3)) == ["pbcopy-third", "command-v-third", "fenced-g"])
  await queue.stop()?.value
}
