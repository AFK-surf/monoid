import Foundation
import Testing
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
      releaseHub: { hub.release(udid: udid) }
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
    releaseHub: { hub.release(udid: udid) }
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
  let r1 = hub.acquire(udid: udid)
  let r2 = hub.acquire(udid: udid)
  #expect(r1.coordinator === r2.coordinator)
  #expect(r1.viewID != r2.viewID)
  #expect(hub.refCount(udid: udid) == 2)
  hub.release(udid: udid)
  #expect(hub.refCount(udid: udid) == 1)
  hub.release(udid: udid)
  #expect(hub.refCount(udid: udid) == 0)
  let r3 = hub.acquire(udid: udid)
  #expect(r3.coordinator !== r1.coordinator)
  #expect(r3.viewID != r1.viewID && r3.viewID != r2.viewID)
  hub.release(udid: udid)
  #expect(hub.refCount(udid: udid) == 0)
}
