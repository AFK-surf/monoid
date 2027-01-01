// What a simulator's views share of its input beside the buttons (SimulatorButtons.swift), and a view's wheel bursts.
import Foundation

/// Which view of a simulator last gave it input. An agent's view pastes through `simctl pbcopy`, which takes up to
/// seconds outside any lock; a person who takes the simulator from another view meanwhile is never held back by it,
/// and the agent's ⌘V, once the text is on the pasteboard, is sent only if no other view gave input since its paste
/// began (it would land in whatever the person picked). The ⌘V's four keys and another view's next input take turns
/// here, so their keys never interleave.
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
  private var generation: UInt64 = 0
  private var last: UInt64?
  private var held = false
  private var waiting: [CheckedContinuation<Void, Never>] = []

  /// `viewID` gives the simulator input: a view other than the last one moves the generation on. Answers it.
  func input(viewID: UInt64) async -> UInt64 {
    await take()
    defer { give() }
    if last != viewID {
      generation &+= 1
      last = viewID
    }
    return generation
  }

  /// `send` run in the turn, only while no other view gave input since `generation`; whether it ran.
  func ifStill(_ generation: UInt64, viewID: UInt64, _ send: @Sendable () async -> Void) async -> Bool {
    await take()
    defer { give() }
    guard self.generation == generation, last == viewID else { return false }
    await send()
    return true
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
