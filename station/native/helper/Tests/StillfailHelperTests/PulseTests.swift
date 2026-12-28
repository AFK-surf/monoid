import Foundation
import Testing
@testable import StillfailHelper

/// A pulse on the test's clock, its questions answered as the test says.
private final class Asked {
  var time: TimeInterval = 100
  var waiting: [() -> Void] = []
  private(set) lazy var pulse = Pulse(now: { [unowned self] in time }, ask: { [unowned self] in waiting.append($0) })

  func passes(_ seconds: TimeInterval) -> Bool {
    time += seconds
    return pulse.beats()
  }
  func answer() { waiting.removeFirst()() }
}

@Test
func aHelperThatAnswersGoesOn() {
  let asked = Asked()
  #expect(asked.pulse.beats())
  // Each answer late but there; the time between two questions is nobody's silence.
  for _ in 0..<20 {
    asked.answer()
    #expect(asked.passes(Pulse.limit * 3))
    #expect(asked.passes(Pulse.limit - 1))
  }
}

@Test
func aHelperStandingStillEndsOnceItsLimitIsOver() {
  let asked = Asked()
  #expect(asked.pulse.beats())
  #expect(asked.passes(Pulse.limit))
  #expect(asked.waiting.count == 1, "one question at a time")
  #expect(!asked.passes(1))
}
