import Foundation
import SimNative

/// Serializes hardware button operations (`hid` and momentary named buttons) per `(page, usage)` across all
/// `SimulatorView` connections targeting the same simulator UDID, enforcing per-epoch monotonic sequence ordering,
/// cross-epoch hold protection, a per-button hold floor, bounded history, insertion-order disconnect release, and
/// safe quiescent epoch reclamation.
actor SimulatorButtonCoordinator {
  static let maxTrackedKeys = 256
  static let maxTrackedEpochs = 64

  private struct HeldButton {
    let viewID: UInt64
    let epoch: String?
    let downAt: ContinuousClock.Instant
    let order: UInt64
  }

  /// Synchronous lock-protected registry of open views and their declared Station button epochs so
  /// `SimulatorButtonHub.acquire` registers a view before returning and `finishView` can prove when
  /// an epoch has zero remaining open views.
  private final class ViewEpochRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var openViewEpochs: [UInt64: String] = [:]
    private var untaggedOpenViews: Set<UInt64> = []
    private var registeredEpochs: Set<String> = []

    func register(viewID: UInt64, epoch: String?) {
      lock.lock()
      defer { lock.unlock() }
      if let epoch, !epoch.isEmpty {
        openViewEpochs[viewID] = epoch
        registeredEpochs.insert(epoch)
      } else {
        untaggedOpenViews.insert(viewID)
      }
    }

    func unregister(viewID: UInt64) {
      lock.lock()
      defer { lock.unlock() }
      openViewEpochs.removeValue(forKey: viewID)
      untaggedOpenViews.remove(viewID)
    }

    func quiescentEpochs(candidates: Set<String>, heldEpochs: Set<String>) -> Set<String> {
      lock.lock()
      defer { lock.unlock() }
      guard untaggedOpenViews.isEmpty else { return [] }
      let activeEpochs = Set(openViewEpochs.values)
      var reclaimed: Set<String> = []
      for ep in candidates {
        if registeredEpochs.contains(ep) && !activeEpochs.contains(ep) && !heldEpochs.contains(ep) {
          reclaimed.insert(ep)
          registeredEpochs.remove(ep)
        }
      }
      if !registeredEpochs.isEmpty {
        registeredEpochs = registeredEpochs.filter { activeEpochs.contains($0) || heldEpochs.contains($0) }
      }
      return reclaimed
    }
  }

  private let minHold: Duration
  private let now: @Sendable () -> ContinuousClock.Instant
  private let sleepUntil: @Sendable (ContinuousClock.Instant) async throws -> Void
  private let onWaiterQueued: (@Sendable () -> Void)?
  private let viewEpochs = ViewEpochRegistry()

  private var busyKeys: Set<UInt64> = []
  private var waiters: [UInt64: [CheckedContinuation<Void, Never>]] = [:]
  private var held: [UInt64: HeldButton] = [:]
  private var nextHoldOrder: UInt64 = 0
  private var autoReleasedByDisconnect: [UInt64: String] = [:]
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

  nonisolated func registerOpenView(viewID: UInt64, epoch: String?) {
    viewEpochs.register(viewID: viewID, epoch: epoch)
  }

  nonisolated func unregisterOpenView(viewID: UInt64) {
    viewEpochs.unregister(viewID: viewID)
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
      autoReleasedByDisconnect[key] = nil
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
      let order: UInt64
      if let existing = held[key], existing.viewID == viewID {
        order = existing.order
      } else {
        order = nextHoldOrder
        nextHoldOrder &+= 1
      }
      held[key] = HeldButton(viewID: viewID, epoch: epoch, downAt: now(), order: order)
      recordSeq(key: key, epoch: epoch, seq: seq)
    } else {
      if let current = held[key] {
        if epoch == nil {
          if current.viewID != viewID {
            return
          }
        } else if current.epoch != epoch {
          recordSeq(key: key, epoch: epoch, seq: seq)
          return
        }
      } else if let ep = epoch, !ep.isEmpty, autoReleasedByDisconnect[key] == ep {
        autoReleasedByDisconnect[key] = nil
        recordSeq(key: key, epoch: ep, seq: seq)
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
    autoReleasedByDisconnect[key] = nil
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

  /// Releases any holds still owned by `viewID` in FIFO insertion order, clears per-view teardown state,
  /// unregisters the view, and reclaims any epochs now proven quiescent.
  /// Sequence history for active or untagged-coexisting epochs stays intact (bounded by `maxTrackedKeys`)
  /// so a closing view never revives an older press still stalled behind another open view's queue.
  func finishView(
    viewID: UInt64,
    send: @escaping @Sendable (UInt32, UInt32, Bool) async -> Void
  ) async {
    let ownedKeys = held
      .compactMap { $0.value.viewID == viewID ? ($0.key, $0.value.order) : nil }
      .sorted { $0.1 < $1.1 }
      .map(\.0)
    for key in ownedKeys {
      await acquireTurn(key)
      if let current = held[key], current.viewID == viewID {
        held[key] = nil
        if let ep = current.epoch, !ep.isEmpty {
          recordAutoReleased(key: key, epoch: ep)
        }
        let page = UInt32(key >> 32)
        let usage = UInt32(key & 0xFFFF_FFFF)
        await send(page, usage, false)
      }
      releaseTurn(key)
    }
    stoppedViews.remove(viewID)
    sleepHandles[viewID] = nil
    viewEpochs.unregister(viewID: viewID)
    reclaimQuiescentEpochs()
  }

  private static func buttonKey(page: UInt32, usage: UInt32) -> UInt64 {
    (UInt64(page) << 32) | UInt64(usage)
  }

  private func admitEpoch(epoch: String?, seq: Int64?) -> Bool {
    guard let epoch, !epoch.isEmpty, let seq, seq > 0 else { return true }
    if admittedEpochs.contains(epoch) { return true }
    if admittedEpochs.count >= Self.maxTrackedEpochs {
      reclaimQuiescentEpochs()
    }
    guard admittedEpochs.count < Self.maxTrackedEpochs else { return false }
    admittedEpochs.insert(epoch)
    return true
  }

  private func reclaimQuiescentEpochs() {
    var candidates = admittedEpochs
    candidates.formUnion(evictedFloor.keys)
    candidates.formUnion(autoReleasedByDisconnect.values)
    let heldEpochs = Set(held.values.compactMap { $0.epoch })
    let reclaimed = viewEpochs.quiescentEpochs(candidates: candidates, heldEpochs: heldEpochs)
    guard !reclaimed.isEmpty else { return }
    admittedEpochs.subtract(reclaimed)
    for ep in reclaimed {
      evictedFloor.removeValue(forKey: ep)
    }
    autoReleasedByDisconnect = autoReleasedByDisconnect.filter { !reclaimed.contains($0.value) }
    for key in Array(lastSeq.keys) {
      guard var perEpoch = lastSeq[key] else { continue }
      for ep in reclaimed {
        perEpoch.removeValue(forKey: ep)
      }
      if perEpoch.isEmpty {
        lastSeq.removeValue(forKey: key)
      } else {
        lastSeq[key] = perEpoch
      }
    }
    seqKeyOrder.removeAll { lastSeq[$0] == nil }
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

  private func recordAutoReleased(key: UInt64, epoch: String) {
    autoReleasedByDisconnect[key] = epoch
    if autoReleasedByDisconnect.count > Self.maxTrackedKeys {
      if let victim = autoReleasedByDisconnect.keys.first(where: { $0 != key && held[$0] == nil }) {
        autoReleasedByDisconnect.removeValue(forKey: victim)
      }
    }
  }

  private func evictExcessKeys() {
    while seqKeyOrder.count > Self.maxTrackedKeys {
      guard let idx = seqKeyOrder.firstIndex(where: { held[$0] == nil && !busyKeys.contains($0) }) else {
        break
      }
      let dropped = seqKeyOrder.remove(at: idx)
      autoReleasedByDisconnect.removeValue(forKey: dropped)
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
/// A `{op: "fence", id}` is said back through `fenced` as the queue reaches it, every op before it done (`beforeFence`
/// waits for what goes on behind its op: a wheel's burst), with the first failure an op said since the last fence
/// (`fail`); never once the queue has stopped, when what was before it may not have been. `dropsAfterFailure` (a view
/// whose client fences its input): after a failure, the ops that are not releases are dropped until the next fence, so
/// what was cut short is not finished in part.
final class SimulatorOpQueue: @unchecked Sendable {
  /// The longest fence id said back: a client names its fences, and nothing longer is needed for that.
  static let fenceIDMax = 128
  private let lock = NSLock()
  private var stopped = false
  private var continuation: AsyncStream<[String: Any]>.Continuation?
  private var consumerTask: Task<Void, Never>?
  private var activeOp: Task<Void, Never>?
  private var fenced: @Sendable (String, String?) -> Void = { _, _ in }
  private var beforeFence: @Sendable () async -> Void = {}
  private var failure: String?
  private var drops = false

  var dropsAfterFailure: Bool {
    get { lock.withLock { drops } }
    set { lock.withLock { drops = newValue } }
  }

  /// An op failed (not cancelled): said with the next fence.
  func fail(_ reason: String) {
    lock.withLock { if failure == nil { failure = reason } }
  }

  func start(
    perform: @escaping @Sendable ([String: Any]) async -> Void,
    fenced: @escaping @Sendable (String, String?) -> Void = { _, _ in },
    beforeFence: @escaping @Sendable () async -> Void = {}
  ) {
    let (stream, cont) = AsyncStream<[String: Any]>.makeStream()
    let accepted: Bool = {
      lock.lock()
      defer { lock.unlock() }
      if stopped { return false }
      continuation = cont
      self.fenced = fenced
      self.beforeFence = beforeFence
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
    releaseHub: @escaping @Sendable () async -> Void
  ) async {
    let consumer = stop()
    await coordinator.beginStop(viewID: viewID)
    await consumer?.value
    await coordinator.finishView(viewID: viewID, send: sendRelease)
    await close()
    await releaseHub()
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

  /// The id a fence op is said back by; nil for a fence whose id is missing, empty or too long (dropped unsaid).
  static func fenceID(_ op: [String: Any]) -> String? {
    guard let id = op["id"] as? String, !id.isEmpty, id.utf8.count <= fenceIDMax else { return nil }
    return id
  }

  private func run(_ op: [String: Any], perform: @escaping @Sendable ([String: Any]) async -> Void) async {
    if op["op"] as? String == "fence" {
      // (one with no id it can be said back by is dropped, the failure kept for the next)
      guard let id = Self.fenceID(op) else { return }
      let wait = lock.withLock { stopped ? nil : beforeFence }
      guard let wait else { return }
      await wait()
      let said: (@Sendable (String, String?) -> Void, String?)? = {
        lock.lock()
        defer { lock.unlock() }
        if stopped { return nil }
        let failed = failure
        failure = nil
        return (fenced, failed)
      }()
      if let said { said.0(id, said.1) }
      return
    }
    if !Self.isReleaseOp(op), lock.withLock({ drops && failure != nil }) { return }
    if Self.isReleaseOp(op) {
      await perform(op)
      return
    }
    guard let child = beginChild(perform, op: op) else { return }
    await child.value
    endChild(child)
  }
}

/// Wraps a single `HIDInjector` (and therefore a single `DTUHIDKeys` XPC connection) per simulator UDID so
/// hardware button events sent across concurrent `SimulatorView` connections stay FIFO-ordered at `dtuhidd`.
actor SharedSimulatorButtonInjector {
  private let setupTransport: @Sendable (String, String) async throws -> Void
  private let sendHIDTransport: @Sendable (UInt32, UInt32, Bool) async -> Void
  private let sendButtonTransport: @Sendable (String, String) async -> Void
  private let closeTransport: @Sendable () async -> Void
  private var ready = false
  private var setupTask: Task<Void, Error>?
  private var generation: UInt64 = 0

  init() {
    let injector = HIDInjector()
    self.setupTransport = { udid, duoHelper in try await injector.setup(deviceUDID: udid, duoHelper: duoHelper) }
    self.sendHIDTransport = { page, usage, down in await injector.sendHardwareButton(page: page, usage: usage, down: down) }
    self.sendButtonTransport = { button, udid in await injector.sendButton(button: button, deviceUDID: udid) }
    self.closeTransport = { await injector.close() }
  }

  init(
    setup: @escaping @Sendable (String, String) async throws -> Void = { _, _ in },
    sendHardwareButton: @escaping @Sendable (UInt32, UInt32, Bool) async -> Void,
    sendButton: @escaping @Sendable (String, String) async -> Void = { _, _ in },
    close: @escaping @Sendable () async -> Void = {}
  ) {
    self.setupTransport = setup
    self.sendHIDTransport = sendHardwareButton
    self.sendButtonTransport = sendButton
    self.closeTransport = close
  }

  func ensureReady(deviceUDID: String, duoHelper: String) async throws {
    if ready { return }
    let gen = generation
    let task: Task<Void, Error>
    if let existing = setupTask {
      task = existing
    } else {
      let setupFn = setupTransport
      let created = Task {
        try await setupFn(deviceUDID, duoHelper)
      }
      setupTask = created
      task = created
    }
    do {
      try await task.value
      guard generation == gen else {
        throw CancellationError()
      }
      ready = true
      if setupTask == task {
        setupTask = nil
      }
    } catch {
      if generation == gen && setupTask == task {
        setupTask = nil
      }
      throw error
    }
  }

  func sendHardwareButton(page: UInt32, usage: UInt32, down: Bool) async {
    await sendHIDTransport(page, usage, down)
  }

  func sendButton(button: String, deviceUDID: String) async {
    await sendButtonTransport(button, deviceUDID)
  }

  func close() async {
    generation &+= 1
    let task = setupTask
    setupTask = nil
    task?.cancel()
    ready = false
    await closeTransport()
  }
}

/// Refcounted per-UDID registry of `SimulatorButtonCoordinator` and `SharedSimulatorButtonInjector` instances
/// so concurrent views share one ordered button channel and closed simulators release hub ownership and Duo teardown.
final class SimulatorButtonHub: @unchecked Sendable {
  static let shared = SimulatorButtonHub()

  private let lock = NSLock()
  private let makeInjector: @Sendable () -> SharedSimulatorButtonInjector
  private var entries: [String: (coordinator: SimulatorButtonCoordinator, injector: SharedSimulatorButtonInjector, refs: Int)] = [:]
  private var nextViewID: UInt64 = 1

  init(makeInjector: @escaping @Sendable () -> SharedSimulatorButtonInjector = { SharedSimulatorButtonInjector() }) {
    self.makeInjector = makeInjector
  }

  func acquire(
    udid: String,
    epoch: String? = nil
  ) -> (coordinator: SimulatorButtonCoordinator, injector: SharedSimulatorButtonInjector, viewID: UInt64) {
    let normalizedEpoch = (epoch?.isEmpty == false) ? epoch : nil
    lock.lock()
    let id = nextViewID
    nextViewID &+= 1
    let coordinator: SimulatorButtonCoordinator
    let injector: SharedSimulatorButtonInjector
    if var entry = entries[udid] {
      entry.refs += 1
      entries[udid] = entry
      coordinator = entry.coordinator
      injector = entry.injector
    } else {
      coordinator = SimulatorButtonCoordinator()
      injector = makeInjector()
      entries[udid] = (coordinator: coordinator, injector: injector, refs: 1)
    }
    coordinator.registerOpenView(viewID: id, epoch: normalizedEpoch)
    lock.unlock()
    return (coordinator, injector, id)
  }

  @discardableResult
  func release(udid: String) -> SharedSimulatorButtonInjector? {
    lock.lock()
    defer { lock.unlock() }
    guard var entry = entries[udid] else { return nil }
    entry.refs -= 1
    if entry.refs <= 0 {
      entries[udid] = nil
      return entry.injector
    }
    entries[udid] = entry
    return nil
  }

  func refCount(udid: String) -> Int {
    lock.lock()
    defer { lock.unlock() }
    return entries[udid]?.refs ?? 0
  }
}
