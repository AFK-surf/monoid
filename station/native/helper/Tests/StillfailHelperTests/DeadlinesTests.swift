// The Helper's deadlines (Deadlines.swift) come when other work holds every thread of the shared queue.
import Foundation
import Testing

@testable import StillfailHelper

/// `body` while the shared queue has no thread left: more work than it may have threads, ahead of whatever is given to
/// it next, and all of it standing still until `body` is done.
private func withTheSharedQueueHeld(_ body: () throws -> Void) rethrows {
  let gate = DispatchSemaphore(value: 0)
  for _ in 0..<512 {
    DispatchQueue.global().async {
      gate.wait()
      gate.signal()
    }
  }
  defer { gate.signal() }
  try body()
}

/// Whether `signalled` is signalled long before anything here would end by itself.
private func comes(_ signalled: DispatchSemaphore) -> Bool { signalled.wait(timeout: .now() + 10) == .success }

/// Whether `work` ends, in a thread of its own.
private func ends(_ work: @escaping @Sendable () -> Void) -> Bool {
  let ended = DispatchSemaphore(value: 0)
  Thread.detachNewThread {
    work()
    ended.signal()
  }
  return comes(ended)
}

/// Whether `work` ends, in a task of its own.
private func finishes(_ work: @escaping @Sendable () async -> Void) -> Bool {
  let ended = DispatchSemaphore(value: 0)
  Task.detached {
    await work()
    ended.signal()
  }
  return comes(ended)
}

@Test
func aLookAtTheGrantsEndsWhileTheSharedQueueIsHeld() {
  withTheSharedQueueHeld {
    #expect(ends { _ = Status.fresh(executable: "/bin/sleep", arguments: ["60"], deadline: 0.1) })
  }
}

@Test
func anAgentDesktopCommandEndsWhileTheSharedQueueIsHeld() {
  withTheSharedQueueHeld {
    #expect(ends { _ = Ui.run(["60"], executable: URL(fileURLWithPath: "/bin/sleep"), limit: 0.1) })
  }
}

@Test
func aFileSearchEndsWhileTheSharedQueueIsHeld() {
  withTheSharedQueueHeld {
    #expect(ends { _ = Files.spotlight("q", within: "/", most: 1, finder: ["/bin/sh", "-c", "exec sleep 60"], limit: 0.1) })
  }
}

@Test
func aSimulatorsCommandIsGivenUpOnWhileTheSharedQueueIsHeld() {
  withTheSharedQueueHeld {
    #expect(finishes { _ = await SimulatorView.runOutput("/bin/sleep", ["60"], timeout: 0.1) })
  }
}

@Test
func aSimulatorsPasteEndsWhileTheSharedQueueIsHeld() {
  withTheSharedQueueHeld {
    #expect(finishes { _ = await SimulatorView.piped("text", "/bin/sleep", ["60"], limit: 0.1) })
  }
}

@Test
func aSimulatorsCommandThatOutlivesItsEndIsKilledWhileTheSharedQueueIsHeld() {
  // The command keeps the FIFO open as long as it lives, so its end is the FIFO's.
  let fifo = NSTemporaryDirectory() + "deadline-\(UUID().uuidString).fifo"
  #expect(mkfifo(fifo, 0o600) == 0)
  defer { unlink(fifo) }
  let up = DispatchSemaphore(value: 0), gone = DispatchSemaphore(value: 0)
  Thread.detachNewThread {
    let fd = open(fifo, O_RDONLY)
    var byte: UInt8 = 0
    if read(fd, &byte, 1) == 1 { up.signal() }
    while read(fd, &byte, 1) > 0 {}
    close(fd)
    gone.signal()
  }
  withTheSharedQueueHeld {
    let script = "trap '' TERM; exec 3>\(fifo); echo up >&3; while :; do sleep 1 3>&-; done"
    let command = Task.detached { await SimulatorView.runOutput("/bin/sh", ["-c", script], timeout: 60) }
    #expect(comes(up))
    command.cancel()
    #expect(comes(gone))
  }
}

@Test
func aHelperNotStartedAgainEndsWhileTheSharedQueueIsHeld() {
  let ended = DispatchSemaphore(value: 0)
  let daemon = Daemon(socketPath: NSTemporaryDirectory() + "deadline-\(UUID().uuidString).sock", token: "t")
  withTheSharedQueueHeld {
    daemon.after(0.1) { ended.signal() }
    #expect(comes(ended))
  }
}
