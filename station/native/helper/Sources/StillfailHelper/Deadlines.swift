// Where this app's deadlines wait.
import Foundation

enum Deadlines {
  /// A queue of its own: the shared one (`DispatchQueue.global()`) gives a deadline no thread while other work holds all
  /// the threads it may have, and what was to be ended is then waited for. What it runs is short and waits for nothing
  /// (a signal sent, a waiter told, this process ended): one that stood still here would keep back every other's.
  static let queue = DispatchQueue(label: "fail.still.helper.deadlines")
}
