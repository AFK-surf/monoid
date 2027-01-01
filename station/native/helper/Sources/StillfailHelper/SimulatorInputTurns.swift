// What a simulator's views share of its input beside the buttons (SimulatorButtons.swift), and a view's wheel bursts.
import Foundation

/// How many steps of input a simulator's views have given it, all together. An agent's view pastes through `simctl
/// pbcopy`, which takes up to seconds outside any lock; a person who takes the simulator from another view meanwhile is
/// never held back by it, and the agent's ⌘V, once the text is on the pasteboard, is sent only if nobody else gave input
/// since its batch began (it would land in whatever the person picked): `SimulatorBatch`. Each step is counted in a
/// turn here, and the ⌘V's four keys are sent in one, so another view's next input never interleaves with them.
final class SimulatorInputTurns: @unchecked Sendable {
  private static let registry = NSLock()
  nonisolated(unsafe) private static var shared: [String: (turns: SimulatorInputTurns, refs: Int)] = [:]

  static func acquire(udid: String) -> SimulatorInputTurns {
    registry.lock()
    defer { registry.unlock() }
    let entry = shared[udid] ?? (SimulatorInputTurns(), 0)
    shared[udid] = (entry.turns, entry.refs + 1)
    return entry.turns
  }

  static func release(udid: String) {
    registry.lock()
    defer { registry.unlock() }
    guard let entry = shared[udid] else { return }
    shared[udid] = entry.refs <= 1 ? nil : (entry.turns, entry.refs - 1)
  }

  private let lock = NSLock()
  private var total: UInt64 = 0
  private var held = false
  private var waiting: [CheckedContinuation<Void, Never>] = []

  /// The steps given so far.
  func current() -> UInt64 {
    lock.withLock { total }
  }

  /// A step of a view that guards nothing (a person's): counted, whatever came before.
  func step() async {
    await take()
    lock.withLock { total &+= 1 }
    give()
  }

  /// A step counted, and `send` run in its turn, only while the steps given are still `expected`; whether it was.
  func step(ifStill expected: UInt64, _ send: @Sendable () async -> Void) async -> Bool {
    await take()
    defer { give() }
    let still = lock.withLock {
      guard total == expected else { return false }
      total &+= 1
      return true
    }
    if still { await send() }
    return still
  }

  private func take() async {
    await withCheckedContinuation { (turn: CheckedContinuation<Void, Never>) in
      lock.lock()
      if held {
        waiting.append(turn)
        lock.unlock()
        return
      }
      held = true
      lock.unlock()
      turn.resume()
    }
  }

  private func give() {
    lock.lock()
    guard !waiting.isEmpty else {
      held = false
      return lock.unlock()
    }
    let next = waiting.removeFirst()
    lock.unlock()
    // (held stays: handed on to the next)
    next.resume()
  }
}

/// An agent's view's batch (the ops up to its next fence): the simulator's steps when it began and those it gave since.
/// The steps given are those two together only while no other view gave any: from the first that another view gives,
/// each op of the batch is refused (said with its fence), and none of its steps counts over that view's.
final class SimulatorBatch: @unchecked Sendable {
  static let takenOver = "another view took over the simulator, so the rest of this input was not sent"
  let turns: SimulatorInputTurns
  private let lock = NSLock()
  private var base: UInt64
  private var own: UInt64 = 0

  init(turns: SimulatorInputTurns) {
    self.turns = turns
    base = turns.current()
  }

  /// A new batch, from the steps given now (as a fence is said back).
  func reset() {
    let now = turns.current()
    lock.withLock {
      base = now
      own = 0
    }
  }

  private var expected: UInt64 { lock.withLock { base &+ own } }
  private func counted() { lock.withLock { own &+= 1 } }

  /// Whether an op of the batch may go: counted as its step if nobody else gave input since the batch began; a release
  /// goes anyway (a key left down would be worse), any other op is refused and said through `queue`.
  func step(release: Bool, queue: SimulatorOpQueue) async -> Bool {
    let mine = await turns.step(ifStill: expected) { self.counted() }
    if !mine && !release { queue.fail(Self.takenOver) }
    return mine || release
  }

  /// A paste of the batch: the text put on the pasteboard (`copy`, seconds, outside every turn) only while nobody else
  /// gave input since the batch began, and ⌘V (`command`) sent in its turn only if still nobody has. Said through
  /// `queue` when it is not sent.
  func paste(queue: SimulatorOpQueue, copy: () async -> Bool, command: @escaping @Sendable () async -> Void) async {
    guard turns.current() == expected else { return queue.fail(Self.takenOver) }
    guard await copy() else {
      if !Task.isCancelled { queue.fail("the simulator did not take the pasted text") }
      return
    }
    let sent = await turns.step(ifStill: expected) {
      self.counted()
      await command()
    }
    if !sent { queue.fail(Self.takenOver) }
  }
}

/// A view's wheel bursts under way: each drag the injector ends once the wheel has stood still a moment, not waited for
/// by the next burst (a person's wheel would lag), but by every other op, a fence and the view's end: a touch or a
/// screenshot after a scroll would meet its finger still down, and an injector closed under it never lifts it.
final class SimulatorScrolls: @unchecked Sendable {
  private let lock = NSLock()
  private var tasks: [Int: Task<Void, Never>] = [:]
  private var next = 0

  func run(_ work: @escaping @Sendable () async -> Void) {
    lock.lock()
    defer { lock.unlock() }
    let id = next
    next += 1
    // (its end waits for the lock held here: it is in `tasks` before it can be taken out)
    tasks[id] = Task { [weak self] in
      await work()
      self?.ended(id)
    }
  }

  /// Until every burst under way has ended; `cancel`: each told to end at once (the injector lifts its finger then).
  func drain(cancel: Bool = false) async {
    lock.lock()
    let running = Array(tasks.values)
    lock.unlock()
    if cancel { running.forEach { $0.cancel() } }
    for task in running { await task.value }
  }

  private func ended(_ id: Int) {
    lock.lock()
    defer { lock.unlock() }
    tasks[id] = nil
  }
}
