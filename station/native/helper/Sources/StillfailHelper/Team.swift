// Who signed a program, for what this app does for another one alone (Qcc.swift) or puts in its own place (Install.swift):
// the Apple team of this app's own signature, which a release's still.fail, still.fail Helper and SkydiveHost share. A
// process is judged by the audit token of its connection, never by a pid (one may be another program's by the time it
// is looked up), nor by a path alone (its file may have changed since it started). A checkout's own build is signed by no
// team: every check then answers no.
import Darwin
import Foundation
import Security

enum Team {
  /// The team of this app's own signature, nil where it has none (signed ad hoc).
  static let own: String? = {
    var code: SecCode?
    var file: SecStaticCode?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code, SecCodeCopyStaticCode(code, [], &file) == errSecSuccess, let file else { return nil }
    return of(file)
  }()

  private static func of(_ code: SecStaticCode) -> String? {
    var information: CFDictionary?
    guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess else { return nil }
    return (information as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String
  }

  /// What a program must be to be `team`'s, named one of `identifiers`: signed with a certificate Apple gave that team.
  /// None (so nothing passes) for a team or a name that is not plain letters, digits, dots and dashes.
  static func requirement(_ identifiers: [String], team: String?) -> String? {
    let plain = { (text: String) in !text.isEmpty && text.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "." || $0 == "-") } }
    guard let team, plain(team), !identifiers.isEmpty, identifiers.allSatisfy(plain) else { return nil }
    let names = identifiers.map { "identifier \"\($0)\"" }.joined(separator: " or ")
    return "anchor apple generic and certificate leaf[subject.OU] = \"\(team)\" and (\(names))"
  }

  private static func compiled(_ identifiers: [String], team: String?) -> SecRequirement? {
    guard let text = requirement(identifiers, team: team) else { return nil }
    var out: SecRequirement?
    return SecRequirementCreateWithString(text as CFString, [], &out) == errSecSuccess ? out : nil
  }

  /// Whether the program or app at `url` is whole as signed (what it carries too) and `team`'s, named one of `identifiers`.
  static func signed(_ url: URL, as identifiers: [String], team: String? = own) -> Bool {
    guard let wanted = compiled(identifiers, team: team) else { return false }
    var file: SecStaticCode?
    guard SecStaticCodeCreateWithPath(url as CFURL, [], &file) == errSecSuccess, let file else { return false }
    let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckNestedCode | kSecCSCheckAllArchitectures)
    return SecStaticCodeCheckValidity(file, flags, wanted) == errSecSuccess
  }

  /// The program at the other end of a Unix socket (as it was when it connected), where it is `team`'s, named one of
  /// `identifiers`: its app's place.
  static func caller(_ fd: Int32, as identifiers: [String], team: String? = own) -> URL? {
    var token = audit_token_t()
    var size = socklen_t(MemoryLayout<audit_token_t>.size)
    guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) == 0, size == socklen_t(MemoryLayout<audit_token_t>.size) else { return nil }
    return running([kSecGuestAttributeAudit: withUnsafeBytes(of: &token) { Data($0) }], as: identifiers, team: team)
  }

  /// A child of this process, not waited for yet (its pid is its own until then).
  static func child(_ pid: pid_t, as identifiers: [String], team: String? = own) -> Bool {
    running([kSecGuestAttributePid: NSNumber(value: pid)], as: identifiers, team: team) != nil
  }

  private static func running(_ attributes: [CFString: Any], as identifiers: [String], team: String?) -> URL? {
    guard let wanted = compiled(identifiers, team: team) else { return nil }
    var code: SecCode?
    guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &code) == errSecSuccess, let code,
          SecCodeCheckValidity(code, [], wanted) == errSecSuccess else { return nil }
    var file: SecStaticCode?
    var path: CFURL?
    guard SecCodeCopyStaticCode(code, [], &file) == errSecSuccess, let file, SecCodeCopyPath(file, [], &path) == errSecSuccess else { return nil }
    return path as URL?
  }
}
