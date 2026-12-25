import Foundation
import Testing
@testable import StillfailHelper

private func macOS(_ major: Int, _ minor: Int) -> OperatingSystemVersion {
  OperatingSystemVersion(majorVersion: major, minorVersion: minor, patchVersion: 0)
}

/// What macOS 27.3 answers this app, asked in each way, as the grant is given and taken back (26C62).
private struct Asked {
  var plain = false
  var everyApp = false
  /// A process's first answer, kept until it ends.
  var posts = false

  func control(on version: OperatingSystemVersion, asksEveryApp: Bool = true) -> Control {
    Control.now(on: version, plain: { plain }, everyApp: asksEveryApp ? { everyApp } : nil, posts: { posts })
  }
}

@Test(arguments: [macOS(27, 3), macOS(27, 4), macOS(28, 0)])
func controlIsSaidOnlyWhereInputReachesEveryApp(_ version: OperatingSystemVersion) {
  // One process all along: it started with no grant.
  var asked = Asked()
  #expect(asked.control(on: version) == .no)
  asked.plain = true
  #expect(asked.control(on: version) == .chosenApps)
  asked.everyApp = true
  #expect(asked.control(on: version) == .everyApp)
  // Narrowed again, then taken back.
  asked.everyApp = false
  #expect(asked.control(on: version) == .chosenApps)
  asked.plain = false
  #expect(asked.control(on: version) == .no)
}

@Test
func whereMacOSHasNoQuestionForEveryAppTheRightToPostSaysIt() {
  let version = macOS(27, 3)
  #expect(Asked(plain: true).control(on: version, asksEveryApp: false) == .chosenApps)
  #expect(Asked(plain: true, posts: true).control(on: version, asksEveryApp: false) == .everyApp)
  // Taken back: the right to post is still said to a process that had it.
  #expect(Asked(plain: false, posts: true).control(on: version, asksEveryApp: false) == .no)
  // Given to a process that started without it: a new one says so, and this one starts again.
  #expect(Daemon.grantedSince(started: (true, false), startedFiles: [:], fresh: ["capture": true, "control": true]))
}

@Test
func upToMacOS27_2EitherAnswerIsEveryApp() {
  for version in [macOS(14, 0), macOS(27, 2)] {
    #expect(Asked().control(on: version) == .no)
    #expect(Asked(plain: true).control(on: version) == .everyApp)
    #expect(Asked(posts: true).control(on: version) == .everyApp)
  }
}

@Test
func theStatusSaysWhichOfTheTwoItIs() {
  let status = Status.now(), control = Control.now()
  #expect(status["control"] as? Bool == (control == .everyApp))
  #expect(status["controlChosen"] as? Bool == (control == .chosenApps))
}
