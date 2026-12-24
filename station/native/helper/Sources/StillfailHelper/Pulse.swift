// This app's own way out of standing still. Everything of a Mac's shares this one process and none of them may end it
// (AGENTS.md), so one whose main thread waits for ever would be nobody's to end: it ends itself. macOS then lets its lock
// go, its connections close, and whoever needs it next starts another; until then a station serves its views with its own
// copy, and the still.fail app says QCC cannot start yet.
import Foundation

final class Pulse {
  /// The main thread silent for this long, awake: far past anything it does (its dialogs keep its queue going).
  static let limit: TimeInterval = 60
  static let every: TimeInterval = 10

  private let lock = NSLock()
  private var heard: TimeInterval
  private var asked = false
  private let now: () -> TimeInterval
  private let ask: (@escaping () -> Void) -> Void

  /// `now`: seconds this Mac was awake (one that slept has not been silent). `ask`: runs its answer on what must go on.
  init(
    now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    ask: @escaping (@escaping () -> Void) -> Void
  ) {
    self.now = now
    self.ask = ask
    heard = now()
  }

  /// Whether it still goes on, asked anew once the last was answered.
  func beats() -> Bool {
    lock.lock()
    let silent = asked && now() - heard > Self.limit
    let again = !asked
    // (counted from the question: between two of them nobody was silent)
    if again { asked = true; heard = now() }
    lock.unlock()
    if again {
      ask { [self] in
        lock.lock()
        asked = false
        lock.unlock()
      }
    }
    return !silent
  }

  /// Asked every `every` on a thread of its own (the queues' threads may all wait for the main one), `end` once silent.
  func follow(_ end: @escaping () -> Void) {
    let thread = Thread { [self] in
      // timer: a heartbeat of this process's own main thread.
      while beats() { Thread.sleep(forTimeInterval: Self.every) }
      end()
    }
    thread.qualityOfService = .utility
    thread.start()
  }
}
