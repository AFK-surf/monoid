// The product this Helper is of (still.fail, monoid): scripts/native.ts makes one of each, the same but for their names.
import Foundation

enum Product {
  /// Its name, from the app's own ("monoid Helper"); still.fail outside a bundle (tests).
  static let name = of(Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String)

  static func of(_ app: String?) -> String {
    guard let app, app.hasSuffix(" Helper"), app.count > 7 else { return "still.fail" }
    return String(app.dropLast(7))
  }
}
