import Foundation

/// Serializes hardware button operations (`hid` and momentary named buttons) per `(page, usage)` across all
/// `SimulatorView` connections targeting the same simulator UDID, enforcing per-epoch monotonic sequence ordering,
/// cross-epoch hold protection, a per-button hold floor, and bounded history.
actor SimulatorButtonCoordinator {
  static let maxTrackedKeys = 256
  static let maxTrackedEpochs = 64

  private struct HeldButton {
    let viewID: UInt64
    let epoch: String?
    let downAt: ContinuousClock.Instant
  }

  private let minHold: Duration
  private let now: @Sendable () -> ContinuousClock.Instant
  private let sleepUntil: @Sendable (ContinuousClock.Instant) async throws -> Void
  private let onWaiterQueued: (@Sendable () -> Void)?

  private var busyKeys: Set<UInt64> = []
  private var waiters: [UInt64: [CheckedContinuation<Void, Never>]] = [:]
  private var held: [UInt64: HeldButton] = [:]
  private var lastSeq: [UInt64: [String: Int64]] = [:]
  private var seqKeyOrder: [UInt64] = []
  private var admittedEpochs: Set<String> = []
  private var evictedFloor: [String: Int64] = [:]
  private var stoppedViews: Set<UInt64> = []
  private var sleepHandles: [UInt64: [UInt64: Task<Void, Error>]] = [:]

  var trackedHistoryKeyCount: Int { lastSeq.count }
  var trackedEpochCount: Int { admittedEpochs.count }

  init(
    minHold: Duration = .milliseconds(80),
    now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now },
    sleepUntil: @escaping @Sendable (ContinuousClock.Instant) async throws -> Void = {
      try await Task.sleep(until: $0, clock: .continuous)
    },
    onWaiterQueued: (@Sendable () -> Void)? = nil
  ) {
    self.minHold = minHold
    self.now = now
    self.sleepUntil = sleepUntil
    self.onWaiterQueued = onWaiterQueued
  }

  func perform(
    viewID: UInt64,
    page: UInt32,
    usage: UInt32,
    down: Bool,
    epoch: String? = nil,
    seq: Int64? = nil,
    send: @escaping @Sendable (UInt32, UInt32, Bool) async -> Void
  ) async {
    let key = Self.buttonKey(page: page, usage: usage)
    await acquireTurn(key)
    defer { releaseTurn(key) }

    if down && (Task.isCancelled || stoppedViews.contains(viewID)) {
      return
    }
    if !admitEpoch(epoch: epoch, seq: seq) {
      return
    }
    if isStale(key: key, epoch: epoch, seq: seq) {
      return
    }

    if down {
      if let current = held[key], current.viewID != viewID {
        let deadline = current.downAt + minHold
        if now() < deadline {
          await sleepFloor(viewID: viewID, key: key, deadline: deadline)
        }
        if Task.isCancelled || stoppedViews.contains(viewID) {
          return
        }
        await send(page, usage, false)
        held[key] = nil
        if Task.isCancelled || stoppedViews.contains(viewID) {
          return
        }
      }
      await send(page, usage, true)
      held[key] = HeldButton(viewID: viewID, epoch: epoch, downAt: now())
      recordSeq(key: key, epoch: epoch, seq: seq)
    } else {
      if let current = held[key], current.epoch != epoch {
        recordSeq(key: key, epoch: epoch, seq: seq)
        return
      }
      if let current = held[key], !stoppedViews.contains(viewID) && !Task.isCancelled {
        let deadline = current.downAt + minHold
        if now() < deadline {
          await sleepFloor(viewID: viewID, key: key, deadline: deadline)
        }
      }
      held[key] = nil
      recordSeq(key: key, epoch: epoch, seq: seq)
      await send(page, usage, false)
    }
  }

  func performMomentary(
    viewID: UInt64,
    page: UInt32,
    usage: UInt32,
    epoch: String? = nil,
    seq: Int64? = nil,
    sendRelease: @escaping @Sendable (UInt32, UInt32, Bool) async -> Void,
    sendTap: @escaping @Sendable () async -> Void
  ) async {
    let key = Self.buttonKey(page: page, usage: usage)
    await acquireTurn(key)
    defer { releaseTurn(key) }

    if Task.isCancelled || stoppedViews.contains(viewID) {
      return
    }
    if !admitEpoch(epoch: epoch, seq: seq) {
      return
    }
    if isStale(key: key, epoch: epoch, seq: seq) {
      return
    }
    if let current = held[key] {
      let deadline = current.downAt + minHold
      if now() < deadline {
        await sleepFloor(viewID: viewID, key: key, deadline: deadline)
      }
      if Task.isCancelled || stoppedViews.contains(viewID) {
        return
      }
      await sendRelease(page, usage, false)
      held[key] = nil
      if Task.isCancelled || stoppedViews.contains(viewID) {
        return
      }
    }
    recordSeq(key: key, epoch: epoch, seq: seq)
    await sendTap()
  }

  /// Marks `viewID` as stopping and immediately cancels any in-flight hold-floor sleeps for it so releases flush.
  func beginStop(viewID: UInt64) {
    stoppedViews.insert(viewID)
    if let handles = sleepHandles.removeValue(forKey: viewID) {
      for handle in handles.values {
        handle.cancel()
      }
    }
  }

  /// Releases any holds still owned by `viewID` and clears per-view teardown state.
  /// Sequence history stays intact (bounded by `maxTrackedKeys`) until the hub drops the last view for this UDID,
  /// so a closing view never revives an older press still stalled behind another open view's queue.
  func finishView(
    viewID: UInt64,
    send: @escaping @Sendable (UInt32, UInt32, Bool) async -> Void
  ) async {
    let ownedKeys = held.compactMap { $0.value.viewID == viewID ? $0.key : nil }.sorted()
    for key in ownedKeys {
      await acquireTurn(key)
      if let current = held[key], current.viewID == viewID {
        held[key] = nil
        let page = UInt32(key >> 32)
        let usage = UInt32(key & 0xFFFF_FFFF)
        await send(page, usage, false)
      }
      releaseTurn(key)
    }
    stoppedViews.remove(viewID)
    sleepHandles[viewID] = nil
  }

  private static func buttonKey(page: UInt32, usage: UInt32) -> UInt64 {
    (UInt64(page) << 32) | UInt64(usage)
  }

  private func admitEpoch(epoch: String?, seq: Int64?) -> Bool {
    guard let epoch, !epoch.isEmpty, let seq, seq > 0 else { return true }
    if admittedEpochs.contains(epoch) { return true }
    guard admittedEpochs.count < Self.maxTrackedEpochs else { return false }
    admittedEpochs.insert(epoch)
    return true
  }

  private func isStale(key: UInt64, epoch: String?, seq: Int64?) -> Bool {
    guard let epoch, !epoch.isEmpty, let seq, seq > 0 else { return false }
    if let prev = lastSeq[key]?[epoch] {
      return seq <= prev
    }
    if let floor = evictedFloor[epoch] {
      return seq <= floor
    }
    return false
  }

  private func sleepFloor(viewID: UInt64, key: UInt64, deadline: ContinuousClock.Instant) async {
    guard now() < deadline, !stoppedViews.contains(viewID), !Task.isCancelled else { return }
    let sleepFn = self.sleepUntil
    let sleepTask = Task {
      try await sleepFn(deadline)
    }
    sleepHandles[viewID, default: [:]][key] = sleepTask
    await withTaskCancellationHandler {
      _ = try? await sleepTask.value
    } onCancel: {
      sleepTask.cancel()
    }
    if sleepHandles[viewID]?[key] != nil {
      sleepHandles[viewID]?[key] = nil
      if sleepHandles[viewID]?.isEmpty == true {
        sleepHandles[viewID] = nil
      }
    }
  }

  private func acquireTurn(_ key: UInt64) async {
    if !busyKeys.contains(key) {
      busyKeys.insert(key)
      return
    }
    let notify = onWaiterQueued
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      waiters[key, default: []].append(continuation)
      notify?()
    }
  }

  private func releaseTurn(_ key: UInt64) {
    if var queue = waiters[key], !queue.isEmpty {
      let next = queue.removeFirst()
      waiters[key] = queue.isEmpty ? nil : queue
      next.resume()
    } else {
      busyKeys.remove(key)
    }
  }

  private func recordSeq(key: UInt64, epoch: String?, seq: Int64?) {
    guard let epoch, !epoch.isEmpty, let seq, seq > 0 else { return }
    var perEpoch = lastSeq[key] ?? [:]
    if let prev = perEpoch[epoch], seq <= prev {
      touchKey(key)
      return
    }
    perEpoch[epoch] = seq
    lastSeq[key] = perEpoch
    touchKey(key)
    evictExcessKeys()
  }

  private func touchKey(_ key: UInt64) {
    if let idx = seqKeyOrder.firstIndex(of: key) {
      seqKeyOrder.remove(at: idx)
    }
    seqKeyOrder.append(key)
  }

  private func evictExcessKeys() {
    while seqKeyOrder.count > Self.maxTrackedKeys {
      guard let idx = seqKeyOrder.firstIndex(where: { held[$0] == nil && !busyKeys.contains($0) }) else {
        break
      }
      let dropped = seqKeyOrder.remove(at: idx)
      if let evicted = lastSeq.removeValue(forKey: dropped) {
        for (ep, seq) in evicted where seq > (evictedFloor[ep] ?? 0) {
          evictedFloor[ep] = seq
        }
      }
    }
  }
}

/// Runs a simulator view's ops sequentially while keeping release (`hid`, `down: false`) draining
/// separate from cancellable non-release ops (e.g. a stalled `paste`) during teardown.
final class SimulatorOpQueue: @unchecked Sendable {
  private let lock = NSLock()
  private var stopped = false
  private var continuation: AsyncStream<[String: Any]>.Continuation?
  private var consumerTask: Task<Void, Never>?
  private var activeOp: Task<Void, Never>?

  func start(perform: @escaping @Sendable ([String: Any]) async -> Void) {
    let (stream, cont) = AsyncStream<[String: Any]>.makeStream()
    let accepted: Bool = {
      lock.lock()
      defer { lock.unlock() }
      if stopped { return false }
      continuation = cont
      consumerTask = Task {
        for await op in stream {
          await self.run(op, perform: perform)
        }
      }
      return true
    }()
    if !accepted {
      cont.finish()
    }
  }

  func yield(_ op: [String: Any]) {
    let cont: AsyncStream<[String: Any]>.Continuation? = {
      lock.lock()
      defer { lock.unlock() }
      return stopped ? nil : continuation
    }()
    cont?.yield(op)
  }

  /// Stops accepting new ops, cancels any in-flight non-release op, finishes the stream,
  /// and returns the consumer task so teardown can await buffered `hid` `down: false` flushes.
  func stop() -> Task<Void, Never>? {
    let taken: (AsyncStream<[String: Any]>.Continuation?, Task<Void, Never>?, Task<Void, Never>?) = {
      lock.lock()
      defer { lock.unlock() }
      stopped = true
      let cont = continuation
      continuation = nil
      let op = activeOp
      activeOp = nil
      let consumer = consumerTask
      consumerTask = nil
      return (cont, op, consumer)
    }()
    taken.1?.cancel()
    taken.0?.finish()
    return taken.2
  }

  /// Runs full view teardown in strict order: cancel active non-release op, wake sleeps, drain buffered releases,
  /// release any remaining owned holds, close the injector/capture, and only then release the hub refcount.
  func shutdown(
    coordinator: SimulatorButtonCoordinator,
    viewID: UInt64,
    sendRelease: @escaping @Sendable (UInt32, UInt32, Bool) async -> Void,
    close: @escaping @Sendable () async -> Void,
    releaseHub: @escaping @Sendable () -> Void
  ) async {
    let consumer = stop()
    await coordinator.beginStop(viewID: viewID)
    await consumer?.value
    await coordinator.finishView(viewID: viewID, send: sendRelease)
    await close()
    releaseHub()
  }

  private static func isReleaseOp(_ op: [String: Any]) -> Bool {
    switch op["op"] as? String {
    case "hid":
      return (op["down"] as? Bool) == false
    case "key":
      return (op["type"] as? String) == "up"
    case "touch":
      return (op["type"] as? String) == "end"
    default:
      return false
    }
  }

  private func beginChild(_ perform: @escaping @Sendable ([String: Any]) async -> Void, op: [String: Any]) -> Task<Void, Never>? {
    lock.lock()
    defer { lock.unlock() }
    if stopped { return nil }
    let child = Task {
      await perform(op)
    }
    activeOp = child
    return child
  }

  private func endChild(_ child: Task<Void, Never>) {
    lock.lock()
    defer { lock.unlock() }
    if activeOp == child {
      activeOp = nil
    }
  }

  private func run(_ op: [String: Any], perform: @escaping @Sendable ([String: Any]) async -> Void) async {
    if Self.isReleaseOp(op) {
      await perform(op)
      return
    }
    guard let child = beginChild(perform, op: op) else { return }
    await child.value
    endChild(child)
  }
}

/// Refcounted per-UDID registry of `SimulatorButtonCoordinator` instances so closed simulators release memory.
final class SimulatorButtonHub: @unchecked Sendable {
  static let shared = SimulatorButtonHub()

  private let lock = NSLock()
  private var entries: [String: (coordinator: SimulatorButtonCoordinator, refs: Int)] = [:]
  private var nextViewID: UInt64 = 1

  init() {}

  func acquire(udid: String) -> (coordinator: SimulatorButtonCoordinator, viewID: UInt64) {
    lock.lock()
    defer { lock.unlock() }
    let id = nextViewID
    nextViewID &+= 1
    if var entry = entries[udid] {
      entry.refs += 1
      entries[udid] = entry
      return (entry.coordinator, id)
    }
    let coordinator = SimulatorButtonCoordinator()
    entries[udid] = (coordinator: coordinator, refs: 1)
    return (coordinator, id)
  }

  func release(udid: String) {
    lock.lock()
    defer { lock.unlock() }
    guard var entry = entries[udid] else { return }
    entry.refs -= 1
    if entry.refs <= 0 {
      entries[udid] = nil
    } else {
      entries[udid] = entry
    }
  }

  func refCount(udid: String) -> Int {
    lock.lock()
    defer { lock.unlock() }
    return entries[udid]?.refs ?? 0
  }
}
