// The Helper's deadlines (Deadlines.swift) come when other work holds every thread of the shared queue.
import Foundation
import Testing

@testable import StillfailHelper

/// `body` while the shared queue has no thread left: more work than it may have threads, ahead of whatever is given to
/// it next, and all of it standing still until `body` is done. All of it is over when this returns.
private func withTheSharedQueueHeld(_ body: () async -> Void) async {
  let holds = 512, gate = DispatchSemaphore(value: 0), held = DispatchGroup()
  for _ in 0..<holds { DispatchQueue.global().async(group: held) { gate.wait() } }
  await body()
  for _ in 0..<holds { gate.signal() }
  await withCheckedContinuation { over in
    held.notify(queue: DispatchQueue(label: "deadlines-tests.over")) { over.resume() }
  }
}

/// Whether `signalled` is signalled long before anything here would end by itself. It is waited for in a thread of its
/// own: Swift has one a core for all tasks, and the tests beside these need them.
private func comes(_ signalled: DispatchSemaphore) async -> Bool {
  await withCheckedContinuation { said in
    Thread.detachNewThread { said.resume(returning: signalled.wait(timeout: .now() + 10) == .success) }
  }
}

/// Whether `work` ends, in a thread of its own.
private func ends(_ work: @escaping @Sendable () -> Void) async -> Bool {
  let ended = DispatchSemaphore(value: 0)
  Thread.detachNewThread {
    work()
    ended.signal()
  }
  return await comes(ended)
}

/// Where a task runs apart from all others, so that it never waits for a thread they hold.
@available(macOS 15.0, *)
private final class Apart: TaskExecutor {
  static let one = Apart()
  private let queue = DispatchQueue(label: "deadlines-tests.task")

  func enqueue(_ job: consuming ExecutorJob) {
    let job = UnownedJob(job)
    queue.async { job.runSynchronously(on: self.asUnownedTaskExecutor()) }
  }
}

/// Whether `work` ends, in a task of its own.
@available(macOS 15.0, *)
private func finishes(_ work: @escaping @Sendable () async -> Void) async -> Bool {
  let ended = DispatchSemaphore(value: 0)
  Task.detached(executorPreference: Apart.one) {
    await work()
    ended.signal()
  }
  return await comes(ended)
}

/// One at a time: each holds the queue that the tests beside them use too.
@Suite(.serialized)
struct DeadlinesTests {
  @Test
  func aLookAtTheGrantsEndsWhileTheSharedQueueIsHeld() async {
    await withTheSharedQueueHeld {
      #expect(await ends { _ = Status.fresh(executable: "/bin/sleep", arguments: ["60"], deadline: 0.1) })
    }
  }

  @Test
  func anAgentDesktopCommandEndsWhileTheSharedQueueIsHeld() async {
    await withTheSharedQueueHeld {
      #expect(await ends { _ = Ui.run(["60"], executable: URL(fileURLWithPath: "/bin/sleep"), limit: 0.1) })
    }
  }

  @Test
  func aFileSearchEndsWhileTheSharedQueueIsHeld() async {
    await withTheSharedQueueHeld {
      #expect(await ends { _ = Files.spotlight("q", within: "/", most: 1, finder: ["/bin/sh", "-c", "exec sleep 60"], limit: 0.1) })
    }
  }

  @available(macOS 15.0, *)
  @Test
  func aSimulatorsCommandIsGivenUpOnWhileTheSharedQueueIsHeld() async {
    await withTheSharedQueueHeld {
      #expect(await finishes { _ = await SimulatorView.runOutput("/bin/sleep", ["60"], timeout: 0.1) })
    }
  }

  @available(macOS 15.0, *)
  @Test
  func aSimulatorsPasteEndsWhileTheSharedQueueIsHeld() async {
    await withTheSharedQueueHeld {
      #expect(await finishes { _ = await SimulatorView.piped("text", "/bin/sleep", ["60"], limit: 0.1) })
    }
  }

  @available(macOS 15.0, *)
  @Test
  func aSimulatorsCommandThatOutlivesItsEndIsKilledWhileTheSharedQueueIsHeld() async {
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
    await withTheSharedQueueHeld {
      let script = "trap '' TERM; exec 3>\(fifo); echo up >&3; while :; do sleep 1 3>&-; done"
      let command = Task.detached(executorPreference: Apart.one) {
        await SimulatorView.runOutput("/bin/sh", ["-c", script], timeout: 60)
      }
      #expect(await comes(up))
      command.cancel()
      #expect(await comes(gone))
    }
  }

  @Test
  func aHelperNotStartedAgainEndsWhileTheSharedQueueIsHeld() async {
    let ended = DispatchSemaphore(value: 0)
    let daemon = Daemon(socketPath: NSTemporaryDirectory() + "deadline-\(UUID().uuidString).sock", token: "t")
    await withTheSharedQueueHeld {
      daemon.after(0.1) { ended.signal() }
      #expect(await comes(ended))
    }
  }

  @Test
  func aFileSearchWithNoFinderFindsNothing() {
    #expect(Files.spotlight("q", within: "/", most: 1, finder: []) == [])
  }
}
