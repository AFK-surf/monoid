// The one copy of this app the programs of a product share on a Mac: a person's still.fail app and still.fail stations
// all carry it, and whichever needs it first puts it here, so what macOS granted it is granted once (monoid's share
// monoid Helper, a place of its own). Its place
// is the person's own, `~/Library/Application Support/still.fail Helper/`: the app, its socket, its token (0600) and its
// locks beside it, none of them any one program's: a station or the app going away leaves it as it is.
//
//   stillfail-helper install   run by the program that carries this copy, from inside it; one JSON line:
//     {shared: true, dir, app, version}   the shared app, this copy's version or a newer one: start it and dial there
//     {shared: false}                     this copy is signed by no team (a checkout's own build): it keeps a place of
//                                         its own, as what is granted here is granted to what the team signs alone
//     {error}                             exit 1
//
// Info.plist's CFBundleVersion says which of two copies is newer, and only goes up (scripts/helper-version.ts refuses a
// change of this app without it). A copy replaces an older one, or one that is not whole as the team signed it, never a
// newer one or one of its own version. While the app runs, the new one waits beside it (`next`), and the running one is
// told (`update`): it puts it in its place and starts again once nobody watches a screen through it and QCC is over
// (Daemon.whenIdle). An app replaced under a running one loses what macOS lets that process do.
//
// Whether one runs is what `helper.lock` says, which the app holds from before it listens until it ends: one that is
// starting, or too busy to answer, answers nothing. Whoever holds both locks took `install.lock` first and only tries for
// `helper.lock`; the app holding that one waits for `install.lock` (`update`) and is waited for by nobody.
import AppKit
import Foundation

struct Install {
  static let identifier = "fail.still.helper"
  /// Its product's, as this copy is named, and so its place: another product's programs share theirs beside it.
  static let name = "\(Product.name) Helper.app"
  static let shared = place(FileManager.default.homeDirectoryForCurrentUser, Product.name)
  static func place(_ home: URL, _ product: String) -> URL {
    home.appendingPathComponent("Library/Application Support/\(product) Helper", isDirectory: true)
  }

  let directory: URL
  /// Whether the app at a place is whole as the team signed it.
  var signed: (URL) -> Bool = { Team.signed($0, as: [identifier]) }
  /// One request to the app running there: its answer, nil where none runs.
  var ask: (URL, [String: Any]) -> [String: Any]? = Install.asked
  /// As one is about to be put in its place (a test's).
  var moving: () -> Void = {}

  var app: URL { directory.appendingPathComponent(Self.name, isDirectory: true) }
  var next: URL { directory.appendingPathComponent("next", isDirectory: true).appendingPathComponent(Self.name, isDirectory: true) }

  /// A copy's version, 0 where it says none.
  static func version(_ app: URL) -> Int {
    guard let data = try? Data(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
          let said = (try? PropertyListSerialization.propertyList(from: data, format: nil)) as? [String: Any] else { return 0 }
    return (said["CFBundleVersion"] as? String).flatMap(Int.init) ?? 0
  }

  /// Which file is at `path`: another one once another version is put there.
  static func file(_ path: String?) -> UInt64? {
    var said = stat()
    guard let path, stat(path, &said) == 0 else { return nil }
    return UInt64(said.st_ino)
  }

  /// The version this process started as (its Info.plist as it was then: the file may be another version's by now).
  static func version(started bundle: Bundle) -> Int {
    (bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String).flatMap(Int.init) ?? 0
  }

  /// The version of a copy that may be used: signed, and there at all.
  private func usable(_ app: URL) -> Int {
    let version = Self.version(app)
    return version > 0 && signed(app) ? version : 0
  }

  /// `copy` in its place where it is newer than what is there: the version that is there then (or waits for the running
  /// app to go).
  func put(_ copy: URL) throws -> Int {
    let mine = usable(copy)
    guard mine > 0 else { throw HelperError("this copy of \(Product.name) Helper is not whole") }
    try prepare()
    return try locked {
      try token()
      let there = usable(app)
      let waiting = max(there, usable(next))
      if waiting < mine { try stage(copy) }
      let newest = max(waiting, mine)
      let running = ask(directory, ["op": "hello"])?["version"] as? Int
      if there < newest {
        // Held until it is in its place, so none starts meanwhile; not to be had, the new one waits for the next time.
        let still = running == nil ? stopped() : nil
        // (let go of by name: a program being started meanwhile holds a copy of every descriptor until it runs, and with
        // it a lock that was only closed)
        defer { if let still { flock(still, LOCK_UN); close(still) } }
        // (none there, or one that is not the team's, is replaced whoever holds the lock: no client starts it or takes
        // what it answers for the Helper's, and it would never put the waiting one in its place, so all would wait for ever)
        if still != nil || there == 0 { try swap() }
      }
      if let running {
        if there == 0 { _ = ask(directory, ["op": "quit"]) } else if running < newest { _ = ask(directory, ["op": "update"]) }
      }
      return newest
    }
  }

  /// The directory, the person's alone and no link to elsewhere.
  private func prepare() throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    var said = stat()
    guard lstat(directory.path, &said) == 0, said.st_mode & S_IFMT == S_IFDIR, said.st_uid == geteuid() else {
      throw HelperError("\(directory.path) is not a directory of this person's")
    }
    chmod(directory.path, 0o700)
  }

  /// One program at a time puts the app there (the app too, as it puts the waiting one in its place).
  func locked<T>(_ body: () throws -> T) throws -> T {
    let fd = open(directory.appendingPathComponent("install.lock").path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { throw HelperError("no install.lock: \(String(cString: strerror(errno)))") }
    defer { close(fd) }
    while flock(fd, LOCK_EX) != 0 {
      guard errno == EINTR else { throw HelperError("install.lock: \(String(cString: strerror(errno)))") }
    }
    return try body()
  }

  /// `helper.lock`, held by whoever closes it: nil while an app here runs or is starting.
  private func stopped() -> Int32? {
    let fd = open(directory.appendingPathComponent("helper.lock").path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { return nil }
    if flock(fd, LOCK_EX | LOCK_NB) == 0 { return fd }
    close(fd)
    return nil
  }

  /// The token whoever dials it gives, made once, readable by this person alone.
  private func token() throws {
    let path = directory.appendingPathComponent("token").path
    let kept = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
    if kept >= 0 {
      defer { close(kept) }
      var byte: UInt8 = 0
      fchmod(kept, 0o600)
      if read(kept, &byte, 1) == 1 { return }
    }
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw HelperError("no random bytes") }
    let written = path + ".\(getpid())"
    unlink(written)
    let fd = open(written, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw HelperError("no token: \(String(cString: strerror(errno)))") }
    let text = Array(bytes.map { String(format: "%02x", $0) }.joined().utf8)
    let whole = write(fd, text, text.count) == text.count
    close(fd)
    guard whole, rename(written, path) == 0 else {
      unlink(written)
      throw HelperError("the token was not written")
    }
  }

  /// `copy` whole beside the app, as `next`.
  private func stage(_ copy: URL) throws {
    let files = FileManager.default
    let making = directory.appendingPathComponent(".staging-\(UUID().uuidString)", isDirectory: true)
    defer { try? files.removeItem(at: making) }
    try files.createDirectory(at: making, withIntermediateDirectories: false)
    let made = making.appendingPathComponent(Self.name, isDirectory: true)
    try files.copyItem(at: copy.resolvingSymlinksInPath(), to: made)
    // The program that carries it was let through by this person already; a copy of its helper is not asked about again.
    if let every = files.enumerator(at: made, includingPropertiesForKeys: nil) {
      for case let file as URL in every { removexattr(file.path, "com.apple.quarantine", XATTR_NOFOLLOW) }
    }
    removexattr(made.path, "com.apple.quarantine", XATTR_NOFOLLOW)
    guard signed(made) else { throw HelperError("the copy of \(Product.name) Helper is not whole") }
    let place = next.deletingLastPathComponent()
    try? files.removeItem(at: place)
    try files.moveItem(at: making, to: place)
  }

  /// The waiting app in its place (held with `locked`).
  func swap() throws {
    let files = FileManager.default
    moving()
    let old = directory.appendingPathComponent(".old-\(UUID().uuidString)", isDirectory: true)
    let had = (try? files.moveItem(at: app, to: old)) != nil
    do {
      try files.moveItem(at: next, to: app)
    } catch {
      if had { try? files.moveItem(at: old, to: app) }
      throw error
    }
    try? files.removeItem(at: next.deletingLastPathComponent())
    try? files.removeItem(at: old)
  }

  /// The running app's own turn: the waiting one, where it is whole and newer, in this one's place.
  func update() throws {
    try locked {
      if usable(next) > Self.version(app) { try swap() }
    }
  }

  /// One request to the app running at `directory`, on its socket.
  static func asked(_ directory: URL, _ request: [String: Any]) -> [String: Any]? {
    guard let token = try? String(contentsOf: directory.appendingPathComponent("token"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
    let path = directory.appendingPathComponent("helper.sock").path
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var limit = timeval(tv_sec: 3, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
    guard var address = unixAddress(path) else { return nil }
    let connected = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard connected == 0 else { return nil }
    let channel = Channel(fd: fd)
    channel.line(request.merging(["token": token]) { _, new in new })
    guard let line = channel.readLine() else { return nil }
    return (try? JSONSerialization.jsonObject(with: line)) as? [String: Any]
  }

  /// `stillfail-helper install`, run from the copy to be put there.
  static func command() -> Never {
    let channel = Channel(fd: 1)
    guard Team.own != nil else {
      channel.line(["shared": false])
      exit(0)
    }
    do {
      let install = Install(directory: shared)
      let version = try install.put(Bundle.main.bundleURL)
      channel.line(["shared": true, "dir": shared.path, "app": install.app.path, "version": version])
      exit(0)
    } catch {
      channel.line(["error": "\(Product.name) Helper was not put in its place: \(error)"])
      exit(1)
    }
  }
}

/// A Unix socket's address, nil for a path too long for one.
func unixAddress(_ path: String) -> sockaddr_un? {
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  let bytes = path.utf8CString
  guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { return nil }
  withUnsafeMutablePointer(to: &address.sun_path) { pointer in
    bytes.withUnsafeBufferPointer { buffer in UnsafeMutableRawPointer(pointer).copyMemory(from: buffer.baseAddress!, byteCount: buffer.count) }
  }
  return address
}
