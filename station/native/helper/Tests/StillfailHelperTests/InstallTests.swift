import Foundation
import Testing
@testable import StillfailHelper

/// A made-up copy of the app at `version`, in a directory of its own under `root`.
private func copy(_ root: URL, _ name: String, version: Int, mark: String = "") -> URL {
  let app = root.appendingPathComponent(name).appendingPathComponent(Install.name, isDirectory: true)
  try! FileManager.default.createDirectory(at: app.appendingPathComponent("Contents/MacOS"), withIntermediateDirectories: true)
  let plist = try! PropertyListSerialization.data(fromPropertyList: ["CFBundleVersion": String(version)], format: .xml, options: 0)
  try! plist.write(to: app.appendingPathComponent("Contents/Info.plist"))
  try! Data((mark.isEmpty ? "\(version)" : mark).utf8).write(to: app.appendingPathComponent("Contents/MacOS/stillfail-helper"))
  return app
}

private func code(_ app: URL) -> String? {
  try? String(contentsOf: app.appendingPathComponent("Contents/MacOS/stillfail-helper"), encoding: .utf8)
}

private final class Asked: @unchecked Sendable {
  var ops: [String] = []
  var running: Int?
}

private func made(_ body: (URL, Install, Asked) throws -> Void) rethrows {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("install-\(UUID().uuidString)", isDirectory: true)
  defer { try? FileManager.default.removeItem(at: root) }
  let asked = Asked()
  let install = Install(directory: root.appendingPathComponent("shared"), signed: { code($0) != "not the team's" }) { _, request in
    let op = request["op"] as! String
    asked.ops.append(op)
    guard let running = asked.running else { return nil }
    return op == "hello" ? ["ok": true, "version": running] : ["ok": true]
  }
  try body(root, install, asked)
}

@Test
func whoeverComesFirstPutsTheAppAndAnOlderOrEqualCopyLeavesIt() throws {
  try made { (root, install, _) throws in
    #expect(try install.put(copy(root, "app", version: 3, mark: "the app's")) == 3)
    #expect(code(install.app) == "the app's")
    let token = try String(contentsOf: install.directory.appendingPathComponent("token"), encoding: .utf8)
    #expect(token.count == 64)
    // A station's of the same version, or an older one's, changes nothing, the token neither.
    #expect(try install.put(copy(root, "station", version: 3, mark: "a station's")) == 3)
    #expect(try install.put(copy(root, "old", version: 2)) == 3)
    #expect(code(install.app) == "the app's")
    #expect(try String(contentsOf: install.directory.appendingPathComponent("token"), encoding: .utf8) == token)
    // A newer one replaces it, the token the same.
    #expect(try install.put(copy(root, "new", version: 4)) == 4)
    #expect(code(install.app) == "4")
    #expect(try String(contentsOf: install.directory.appendingPathComponent("token"), encoding: .utf8) == token)
    let left = try FileManager.default.contentsOfDirectory(atPath: install.directory.path).sorted()
    #expect(left == ["helper.lock", "install.lock", Install.name, "token"].sorted())
    let modes = ["token", ""].map { (name: String) -> Int? in
      let said = try? FileManager.default.attributesOfItem(atPath: install.directory.appendingPathComponent(name).path)
      return said?[.posixPermissions] as? Int
    }
    #expect(modes == [0o600, 0o700])
  }
}

@Test
func aRunningAppIsReplacedByItselfOnceTold() throws {
  try made { (root, install, asked) throws in
    _ = try install.put(copy(root, "first", version: 2))
    asked.running = 2
    asked.ops = []
    #expect(try install.put(copy(root, "new", version: 3)) == 3)
    // Left as it is under the running app; the new one waits, and the running one is told.
    #expect(code(install.app) == "2" && code(install.next) == "3")
    #expect(asked.ops == ["hello", "update"])
    // One between the two leaves the newer waiting.
    _ = try install.put(copy(root, "between", version: 2, mark: "two again"))
    #expect(code(install.next) == "3")
    // Its own turn (`update`), nothing going on through it any more.
    try install.update()
    #expect(code(install.app) == "3" && code(install.next) == nil)
    // Started again as the new one: nothing more is asked of it.
    asked.running = 3
    asked.ops = []
    #expect(try install.put(copy(root, "same", version: 3)) == 3)
    #expect(asked.ops == ["hello"])
  }
}

@Test
func oneThatWaitedTakesItsPlaceOnceTheAppIsGone() throws {
  try made { (root, install, asked) throws in
    _ = try install.put(copy(root, "first", version: 2))
    asked.running = 2
    _ = try install.put(copy(root, "new", version: 3))
    asked.running = nil
    #expect(try install.put(copy(root, "first again", version: 2)) == 3)
    #expect(code(install.app) == "3")
  }
}

/// `helper.lock` as an app running at `install`'s place holds it, for as long as `body`.
private func holding<T>(_ install: Install, _ body: () throws -> T) rethrows -> T {
  let fd = open(install.directory.appendingPathComponent("helper.lock").path, O_CREAT | O_RDWR, 0o600)
  precondition(fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) == 0)
  defer { close(fd) }
  return try body()
}

@Test
func anAppThatAnswersNothingYetIsNotReplaced() throws {
  try made { (root, install, asked) throws in
    _ = try install.put(copy(root, "first", version: 2))
    // Starting, or too busy to answer: it holds its lock and says nothing.
    asked.running = nil
    try holding(install) { () throws -> Void in
      #expect(try install.put(copy(root, "new", version: 3)) == 3)
      #expect(code(install.app) == "2" && code(install.next) == "3")
      // Its own turn meanwhile, or another program's: nobody waits for the other.
      #expect(try install.put(copy(root, "same", version: 3)) == 3)
      #expect(code(install.app) == "2")
    }
    // Gone: whoever comes next, with whichever version, puts the waiting one in its place.
    #expect(try install.put(copy(root, "first again", version: 2)) == 3)
    #expect(code(install.app) == "3" && code(install.next) == nil)
  }
}

@Test
func noneStartsWhileAnotherVersionIsPutInItsPlace() throws {
  try made { (root, _, _) throws in
    var held: [Bool] = []
    let directory = root.appendingPathComponent("shared")
    let lock = directory.appendingPathComponent("helper.lock").path
    let install = Install(directory: directory, signed: { _ in true }, ask: { _, _ in nil }, moving: {
      let fd = open(lock, O_RDWR)
      defer { close(fd) }
      held.append(flock(fd, LOCK_EX | LOCK_NB) != 0)
    })
    _ = try install.put(copy(root, "first", version: 2))
    _ = try install.put(copy(root, "new", version: 3))
    #expect(held == [true, true])
    let fd = open(lock, O_RDWR)
    #expect(flock(fd, LOCK_EX | LOCK_NB) == 0, "let go of once it is there")
    close(fd)
  }
}

@Test
func aRunningAppPutsTheWaitingOneInItsPlaceWhileAnotherIsBeingPut() throws {
  try made { (root, install, asked) throws in
    _ = try install.put(copy(root, "first", version: 2))
    asked.running = 2
    try holding(install) { () throws -> Void in
      _ = try install.put(copy(root, "new", version: 3))
      // The one holding `helper.lock` waits for `install.lock`, whose holder only tries for the other: both get through.
      let over = DispatchSemaphore(value: 0)
      let newer = copy(root, "newer", version: 4)
      DispatchQueue.global().async {
        try? install.update()
        over.signal()
      }
      _ = try install.put(newer)
      #expect(over.wait(timeout: .now() + 10) == .success)
      #expect(["3", "4"].contains(code(install.app)))
      #expect(Install.version(install.app) == 4 || Install.version(install.next) == 4)
    }
  }
}

@Test
func aCopyThatIsNotTheTeamsIsNeverPutNorKept() throws {
  try made { (root, install, asked) throws in
    #expect(throws: HelperError.self) { _ = try install.put(copy(root, "bad", version: 9, mark: "not the team's")) }
    #expect(!FileManager.default.fileExists(atPath: install.app.path))
    // Changed where it stands, whatever version it says and running or not: replaced at once, the running one ended.
    _ = copy(install.directory.deletingLastPathComponent(), "shared", version: 9, mark: "not the team's")
    asked.running = 9
    asked.ops = []
    let good = copy(root, "good", version: 2)
    #expect(try holding(install) { try install.put(good) } == 2)
    #expect(code(install.app) == "2")
    #expect(asked.ops == ["hello", "quit"])
    // The same where it answers nothing: it would wait for one no client starts or believes.
    try FileManager.default.removeItem(at: install.app)
    _ = copy(install.directory.deletingLastPathComponent(), "shared", version: 9, mark: "not the team's")
    asked.running = nil
    #expect(try holding(install) { try install.put(good) } == 2)
    #expect(code(install.app) == "2")
  }
}

@Test
func programsPuttingItAtOnceLeaveTheNewestWhole() throws {
  try made { (root, install, _) throws in
    let copies = (1...8).map { copy(root, "c\($0)", version: $0) }
    DispatchQueue.concurrentPerform(iterations: copies.count) { _ = try? install.put(copies[$0]) }
    #expect(code(install.app) == "8")
    #expect(Install.version(install.app) == 8)
  }
}

/// still.fail's and monoid's are one identifier: only their places keep the one from being taken for the other.
@Test
func eachProductsHelperHasAPlaceOfItsOwn() throws {
  let home = URL(fileURLWithPath: "/Users/lin")
  let places = ["still.fail", "monoid"].map { Install.place(home, $0).path }
  #expect(places == ["still.fail", "monoid"].map { "/Users/lin/Library/Application Support/\($0) Helper" })
  #expect(Install.shared.lastPathComponent + ".app" == Install.name)
}
