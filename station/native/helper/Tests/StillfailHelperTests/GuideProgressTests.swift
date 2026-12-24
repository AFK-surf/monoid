import CoreGraphics
import Testing
@testable import PermissionFlow

// What was on screen as each page was gone through on macOS 27.3 (26C62), by an app with no grant.
private func settings(_ width: CGFloat, _ height: CGFloat, layer: Int = 0) -> GuideWindow {
  GuideWindow(owner: "com.apple.systempreferences", layer: layer, size: CGSize(width: width, height: height))
}

private let list = settings(740, 625)
private let menu = GuideWindow(owner: "com.apple.settings.PrivacySecurity.extension", layer: 101, size: CGSize(width: 292, height: 267))
private let chooser = settings(880, 448, layer: 8)
private let pathField = settings(460, 215, layer: 8)
private let choice = settings(540, 302)
private let warnings = settings(540, 651)
private let password = settings(260, 370)
private let chosenApps = settings(460, 327)
private let quit = settings(260, 190)
/// What is said of the button the pointer rests on, of a line and of several.
private let hints = [settings(180, 26, layer: 102), settings(240, 74, layer: 102)]
/// Something as large as the + menu, in front of all.
private let floating = settings(300, 260, layer: 101)
private let message = GuideWindow(
  owner: "com.apple.accessibility.universalAccessAuthWarn", layer: 0, size: CGSize(width: 461, height: 181))

/// A guide told what is on screen as often as it is in the app, on a clock of its own.
private struct Walk {
  var progress: GuideProgress
  var now = 0.0

  init(_ pane: PermissionFlowPane) { progress = GuideProgress(pane: pane) }

  /// The step after `windows` were up for that long.
  @discardableResult
  mutating func see(_ windows: [GuideWindow], for seconds: Double = 1) -> Int {
    for _ in 0..<Int(seconds * 30) {
      now += 1.0 / 30
      progress.follow(windows, at: now)
    }
    return progress.step
  }

  /// A look at the grants that began now.
  mutating func look(_ granted: Bool) { progress.looked(granted: granted, began: now) }
}

@Test
func theControlPagesStepsFollowWhatIsUpInFrontOfItsList() {
  var walk = Walk(.accessibility)
  #expect(walk.see([list]) == 0)
  #expect(walk.see([menu, list]) == 0)
  #expect(walk.see([pathField, chooser, list]) == 0)
  // (none is up for a moment between two dialogs)
  walk.see([list], for: 0.3)
  #expect(walk.see([choice, list]) == 1)
  // The same window grows into the warnings: a size on its way says nothing of its own.
  for height in stride(from: CGFloat(302), through: 651, by: 20) {
    let before = walk.progress.step
    #expect(walk.see([settings(540, height), list], for: 0.04) >= before)
  }
  #expect(walk.see([warnings, list]) == 2)
  #expect(walk.see([password, warnings, list]) == 2)
  // Back from the password: the warnings are still to be answered.
  #expect(walk.see([warnings, list]) == 2)
  #expect(walk.see([password, warnings, list]) == 2)
  // The password taken, all is closed; until a look at the grants from after that, nobody knows which way.
  #expect(walk.see([list], for: 2) == 2)
  #expect(!walk.progress.isDone)
  walk.look(true)
  walk.see([list], for: 0.1)
  #expect(walk.progress.isDone)
  #expect(walk.progress.isFinishing(at: walk.now))
  walk.see([list])
  #expect(!walk.progress.isFinishing(at: walk.now))
}

@Test(arguments: [[choice, list], [warnings, list], [password, warnings, list]])
func givenUpItsStepsGoBackToTheList(_ up: [GuideWindow]) {
  var walk = Walk(.accessibility)
  walk.see([list])
  #expect(walk.see(up) > 0)
  walk.see([list])
  walk.look(false)
  #expect(walk.see([list], for: 0.1) == 0)
  // macOS's message of an earlier page, never answered, is still there.
  #expect(walk.see(up + [message]) > 0)
  walk.see([list, message])
  walk.look(false)
  #expect(walk.see([list, message], for: 0.1) == 0)
}

@Test
func aGrantIsDoneOnlyAsANewProcessHasItAndNothingIsAsked() {
  // Every dialog of the way gone through, for another app say: no step says the grant is there.
  var walk = Walk(.accessibility)
  for up in [[list], [menu, list], [choice, list], [warnings, list], [password, warnings, list], [list]] {
    walk.see(up)
    #expect(!walk.progress.isDone)
  }
  walk.look(false)
  walk.see([list])
  #expect(!walk.progress.isDone && walk.progress.step == 0)
  // Given, and still asked whether to quit: that is a step to do.
  var screen = Walk(.screenRecording)
  screen.see([message, list])
  screen.see([list])
  screen.look(true)
  screen.see([quit, list], for: 3)
  #expect(!screen.progress.isDone && screen.progress.step == 2)
  #expect(screen.progress.isFinishing(at: screen.now))
  screen.see([list])
  #expect(screen.progress.isDone)
  // Taken back.
  screen.look(false)
  #expect(!screen.progress.isDone && !screen.progress.isFinishing(at: screen.now))
}

@Test
func theScreensStepsFollowMacOSsMessageAndTheQuestionToQuit() {
  var walk = Walk(.screenRecording)
  #expect(walk.see([list]) == 0)
  #expect(walk.see([message, list]) == 0)
  // Behind System Settings, where macOS leaves it whatever is pressed, the list's switch is next; in front again, it is.
  #expect(walk.see([list, message], for: 0.1) == 1)
  #expect(walk.see([message, list]) == 0)
  #expect(walk.see([list, message]) == 1)
  #expect(walk.see([quit, list, message]) == 2)
  // Let go of without the grant: back to the switch.
  walk.see([list, message])
  walk.look(false)
  #expect(walk.see([list, message], for: 0.1) == 1)
  #expect(walk.see([list]) == 1)
  #expect(walk.see([chooser, list]) == 1)
  // The password a locked list asks for is no question to quit.
  #expect(walk.see([password, list]) == 1)
  #expect(walk.see([quit, list]) == 2)
  walk.look(true)
  walk.see([list])
  #expect(walk.progress.isDone)
}

@Test
func theScreensFirstStepIsOverWhereMacOSHasNoMessage() {
  var walk = Walk(.screenRecording)
  #expect(walk.see([list], for: 5) == 0)
  walk.progress.asked(at: walk.now)
  #expect(walk.see([list], for: 1.5) == 0)
  #expect(walk.see([list], for: 1) == 1)
}

@Test
func aStepPickedByHandStaysUntilSomethingElseComesUp() {
  var walk = Walk(.accessibility)
  walk.see([list])
  walk.progress.choose(2)
  // System Settings moved, resized, its page scrolled.
  #expect(walk.see([list], for: 5) == 2)
  #expect(walk.see([settings(740, 480)], for: 5) == 2)
  #expect(walk.see([choice, list]) == 1)
  walk.progress.choose(0)
  #expect(walk.see([choice, list], for: 5) == 0)
  #expect(walk.see([warnings, list]) == 2)
}

@Test
func aStepPickedByHandStaysAsMacOSsMessageDoesNotCome() {
  var walk = Walk(.screenRecording)
  walk.see([list])
  walk.progress.asked(at: walk.now)
  walk.progress.choose(2)
  // The time for the message is over, and nothing came up.
  #expect(walk.see([list], for: 5) == 2)
  // Something does.
  #expect(walk.see([message, list]) == 0)
  #expect(walk.see([list, message]) == 1)
}

@Test
func aStepPickedByHandAfterAllWasClosedStays() {
  var walk = Walk(.accessibility)
  for up in [[list], [choice, list], [warnings, list]] { walk.see(up) }
  walk.see([list], for: 0.2)
  walk.progress.choose(1)
  walk.see([list])
  walk.look(false)
  #expect(walk.see([list], for: 5) == 1)
  #expect(walk.see([warnings, list]) == 2)
}

@Test
func whatFloatsOverADialogLeavesItsStep() {
  for over in hints + [floating] {
    var walk = Walk(.accessibility)
    walk.see([list])
    #expect(walk.see([choice, list]) == 1)
    #expect(walk.see([over, choice, list]) == 1)
    #expect(walk.see([warnings, list]) == 2)
    #expect(walk.see([over, warnings, list]) == 2)
    #expect(walk.see([over, password, warnings, list]) == 2)
    // One picked by hand too.
    walk.progress.choose(0)
    #expect(walk.see([over, warnings, list]) == 0)
    // The wrong button, and the chooser its list of apps opens.
    walk.see([choice, list])
    walk.see([chosenApps, list])
    for up in [[over, chosenApps, list], [pathField, chooser, chosenApps, list], [chosenApps, list]] {
      #expect(walk.see(up) == 1 && walk.progress.isAstray)
    }
    var screen = Walk(.screenRecording)
    screen.see([message, list])
    #expect(screen.see([quit, list, message]) == 2)
    #expect(screen.see([over, quit, list, message]) == 2)
  }
}

@Test
func aHintOverTheListIsNothingUp() {
  for hint in hints {
    // macOS's message is still to come.
    var screen = Walk(.screenRecording)
    screen.see([list])
    #expect(screen.see([hint, list]) == 0)
    // Given: every step stays shown done.
    screen.look(true)
    screen.see([list])
    #expect(screen.progress.isDone)
    screen.see([hint, list], for: 0.1)
    #expect(screen.progress.isDone)
  }
  // The + menu and the chooser are the first step's of the one page, and the list's of the other.
  for up in [[menu, list], [chooser, list], [pathField, chooser, list]] {
    var control = Walk(.accessibility), screen = Walk(.screenRecording)
    control.see([choice, list])
    #expect(control.see(up) == 0)
    screen.see([list])
    #expect(screen.see(up) == 1)
  }
}

@Test
func aLookThatFindsNothingNewChangesNothing() {
  var walk = Walk(.accessibility)
  for up in [[list], [choice, list], [warnings, list], [list]] { walk.see(up) }
  walk.look(false)
  walk.see([list])
  let before = walk.progress
  walk.now += 1
  walk.look(false)
  #expect(walk.progress == before)
}

@Test
func anAppNotKnownYetIsAskedForAgain() {
  var asked = 0
  var said: String?
  var owners = WindowOwners { _ in
    asked += 1
    return said
  }
  // Its window is there before macOS says whose it is.
  #expect(owners.owner(of: 7) == nil)
  said = "com.apple.systempreferences"
  #expect(owners.owner(of: 7) == said)
  // Once known, never asked for again.
  #expect(owners.owner(of: 7) == said)
  #expect(asked == 2)
}

@Test
func aStepSkippedByHandIsNotShownDone() {
  var walk = Walk(.accessibility)
  func done() -> [Int] { (0..<3).filter { walk.progress.isPassed($0) } }
  walk.see([list])
  walk.progress.choose(2)
  #expect(done() == [])
  walk.see([choice, list])
  #expect(done() == [0])
  walk.see([warnings, list])
  #expect(done() == [0, 1])
  // Back to an earlier one to read it: what was done stays done.
  walk.progress.choose(0)
  #expect(done() == [1])
}

@Test
func whatIsNotKnownMovesNothing() {
  var walk = Walk(.accessibility)
  walk.see([list])
  // A password asked for elsewhere (an app taken out of the list), dialogs of other pages, System Settings away.
  for up in [[password, list], [settings(460, 327), list], [settings(620, 500), list], [settings(300, 150), list], [], [message, list]] {
    #expect(walk.see(up) == 0)
  }
  walk.see([choice, list])
  for up in [[password, list], [settings(620, 500), list], []] { #expect(walk.see(up) == 1) }
  // Panes whose dialogs were not measured are not followed.
  var other = Walk(.fullDiskAccess)
  for up in [[list], [choice, list], [warnings, list]] { #expect(other.see(up) == 0) }
}

@Test
func theWrongButtonOfTheChoiceIsSaidAtItsStep() {
  var walk = Walk(.accessibility)
  walk.see([list])
  walk.see([chosenApps, list])
  #expect(!walk.progress.isAstray)
  walk.see([choice, list])
  walk.see([list], for: 0.2)
  #expect(!walk.progress.isAstray)
  #expect(walk.see([chosenApps, list]) == 1)
  #expect(walk.progress.isAstray)
  // Done, with no app chosen: macOS asks by itself to take the app out of the list.
  walk.see([list], for: 0.2)
  #expect(walk.see([settings(260, 354), list]) == 1)
  #expect(walk.progress.isAstray)
  #expect(walk.see([list]) == 0)
  #expect(!walk.progress.isAstray)
  // The right button after all.
  walk.see([choice, list])
  walk.see([chosenApps, list])
  walk.see([choice, list])
  #expect(!walk.progress.isAstray)
}

@Test
func aGrantForChosenAppsAloneIsNeverShownDone() {
  var walk = Walk(.accessibility)
  for up in [[list], [choice, list], [chosenApps, list], [password, chosenApps, list]] { walk.see(up) }
  // macOS says the grant is had, though it is for the apps chosen; and its message for the screen comes in front.
  walk.look(true)
  for up in [[chosenApps, list], [message, chosenApps, list], [message, list], [list]] {
    walk.see(up)
    #expect(!walk.progress.isDone)
    #expect(!walk.progress.isFinishing(at: walk.now))
  }
  // Every app after all.
  walk.look(false)
  walk.see([choice, list])
  walk.see([warnings, list])
  walk.look(true)
  walk.see([list])
  #expect(walk.progress.isDone)
}

@Test(arguments: [CGFloat(280), 302, 338, 380])
func aLongerChoiceIsStillTheChoice(_ height: CGFloat) {
  var walk = Walk(.accessibility)
  walk.see([list])
  #expect(walk.see([settings(540, height), list]) == 1)
}
