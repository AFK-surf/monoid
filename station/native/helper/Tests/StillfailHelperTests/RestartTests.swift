// The helper starting itself again (Daemon.restart): the one after it finds the lock free.
import AppKit
import Foundation
import Testing

@testable import StillfailHelper

@Test
func theNextOfThisAppFindsTheLockFree() throws {
  // (macOS says the next one opened once it is up, which it is only with the lock: waiting for each other, both went)
  let path = NSTemporaryDirectory() + "helper-\(UUID().uuidString).lock"
  let held = open(path, O_CREAT | O_RDWR, 0o600), next = open(path, O_RDWR)
  defer { close(held); close(next); unlink(path) }
  #expect(flock(held, LOCK_EX | LOCK_NB) == 0 && flock(next, LOCK_EX | LOCK_NB) != 0)
  let daemon = Daemon(socketPath: path + ".sock", token: "t")
  daemon.lockHeld = held
  var free: Bool?
  daemon.opens = { _, configuration, _ in
    free = flock(next, LOCK_EX | LOCK_NB) == 0 && configuration.environment["STILLFAIL_HELPER_TAKEOVER"] == "1"
  }
  daemon.reopen()
  #expect(free == true)
}
