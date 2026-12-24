import Testing

@testable import StillfailHelper

@Test func theProductIsTheAppsOwnName() {
  #expect(Product.of("monoid Helper") == "monoid")
  #expect(Product.of("still.fail Helper") == "still.fail")
  #expect(Product.of(nil) == "still.fail")
  #expect(Product.of("xctest") == "still.fail")
}
