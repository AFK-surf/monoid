// A person's input to a view, posted (station/src/screens/mac-input.ts says what each op is).
import CoreGraphics
import Foundation

/// Process-wide hold ownership tracker shared across ScreenInput views.
/// All hold mutations and their paired event delivery execute under `lock` so
/// closing one connection never releases inputs taken over by another view or
/// interleaves a stale up after a newer down.
final class ScreenInputHoldCoordinator: @unchecked Sendable {
  static let shared = ScreenInputHoldCoordinator()

  struct HeldButton {
    let button: CGMouseButton
    var owner: UInt64
  }

  struct HeldKey {
    let keycode: CGKeyCode
    var owner: UInt64
    var extraFlags: UInt64
  }

  private let lock = NSLock()
  private var nextOwnerID: UInt64 = 1
  private var heldButtons: [HeldButton] = []
  private var heldKeys: [HeldKey] = []
  private var lastMouseOwner: UInt64?

  func allocateOwner() -> UInt64 {
    lock.withLock {
      let id = nextOwnerID
      nextOwnerID &+= 1
      if nextOwnerID == 0 { nextOwnerID = 1 }
      return id
    }
  }

  func sendMouseDown(button: CGMouseButton, owner: UInt64, _ body: () -> Bool) -> Bool {
    lock.withLock {
      let recorded = body()
      lastMouseOwner = owner
      if recorded {
        if let idx = heldButtons.firstIndex(where: { $0.button == button }) {
          if heldButtons[idx].owner != owner {
            heldButtons.remove(at: idx)
            heldButtons.append(HeldButton(button: button, owner: owner))
          }
        } else {
          heldButtons.append(HeldButton(button: button, owner: owner))
        }
      }
      return recorded
    }
  }

  func sendMouseUp(button: CGMouseButton, owner: UInt64, _ body: () -> Void) -> Bool {
    lock.withLock {
      body()
      lastMouseOwner = owner
      heldButtons.removeAll { $0.button == button }
      return heldButtons.contains { $0.owner == owner }
    }
  }

  func sendAndCheckButtonsOwned(by owner: UInt64, _ body: () -> Void) -> Bool {
    lock.withLock {
      body()
      lastMouseOwner = owner
      return heldButtons.contains { $0.owner == owner }
    }
  }

  func sendMouseEvent(owner: UInt64, updatesPointer: Bool, _ body: () -> Void) {
    lock.withLock {
      body()
      if updatesPointer { lastMouseOwner = owner }
    }
  }

  func sendGamepadMove(owner: UInt64, mouseMask: Int, _ sendEvent: (Int) -> Void) {
    lock.withLock {
      var effectiveMask = 0
      if mouseMask & 1 != 0, heldButtons.contains(where: { $0.button == .left && $0.owner == owner }) {
        effectiveMask |= 1
      }
      if mouseMask & 2 != 0, heldButtons.contains(where: { $0.button == .right && $0.owner == owner }) {
        effectiveMask |= 2
      }
      sendEvent(effectiveMask)
      lastMouseOwner = owner
    }
  }

  func sendKeyDown(keycode: CGKeyCode, owner: UInt64, flags: UInt64, _ body: () -> Bool) {
    let extra = flags & ~ScreenInput.modifierFlagsMask
    lock.withLock {
      if body() {
        if let idx = heldKeys.firstIndex(where: { $0.keycode == keycode }) {
          if heldKeys[idx].owner == owner {
            heldKeys[idx].extraFlags = extra
          } else {
            heldKeys.remove(at: idx)
            heldKeys.append(HeldKey(keycode: keycode, owner: owner, extraFlags: extra))
          }
        } else {
          heldKeys.append(HeldKey(keycode: keycode, owner: owner, extraFlags: extra))
        }
      }
    }
  }

  func sendKeyUp(keycode: CGKeyCode, owner: UInt64, flags: UInt64, _ sendEvent: (UInt64) -> Void) {
    lock.withLock {
      heldKeys.removeAll { $0.keycode == keycode }
      var effectiveFlags = flags
      if ScreenInput.modifierMask(for: keycode) != 0 {
        let otherMods = heldKeys
          .filter { $0.owner != owner }
          .reduce(UInt64(0)) { $0 | ScreenInput.modifierMask(for: $1.keycode) }
        effectiveFlags |= otherMods
      }
      sendEvent(effectiveFlags)
    }
  }

  func sendSyntheticKeyTap(keycode: CGKeyCode, _ body: () -> Void) {
    lock.withLock {
      body()
      heldKeys.removeAll { $0.keycode == keycode }
    }
  }

  /// Non-blocking check from another thread whether the coordinator lock is currently held (for deterministic tests).
  var isLocked: Bool {
    guard lock.try() else { return true }
    lock.unlock()
    return false
  }

  func releaseMouseIfOwned(button: CGMouseButton, owner: UInt64, _ body: () -> Void) -> Bool {
    lock.withLock {
      if let idx = heldButtons.firstIndex(where: { $0.button == button && $0.owner == owner }) {
        heldButtons.remove(at: idx)
        body()
      }
      return heldButtons.contains { $0.owner == owner }
    }
  }

  func releaseKeyIfOwned(keycode: CGKeyCode, owner: UInt64, _ body: () -> Void) {
    lock.withLock {
      if let idx = heldKeys.firstIndex(where: { $0.keycode == keycode && $0.owner == owner }) {
        heldKeys.remove(at: idx)
        body()
      }
    }
  }

  func releaseOwned(
    by owner: UInt64,
    allowed: Bool,
    emit: ([HeldButton], [HeldKey], UInt64, Bool) -> Void
  ) {
    lock.withLock {
      let ownedButtons = heldButtons.filter { $0.owner == owner }
      let ownedKeys = heldKeys.filter { $0.owner == owner }
      let mouseStillCurrent = lastMouseOwner == owner
      heldButtons.removeAll { $0.owner == owner }
      heldKeys.removeAll { $0.owner == owner }
      guard allowed, !ownedButtons.isEmpty || !ownedKeys.isEmpty else { return }
      let otherMods = heldKeys.reduce(UInt64(0)) { $0 | ScreenInput.modifierMask(for: $1.keycode) }
      emit(ownedButtons, ownedKeys, otherMods, mouseStillCurrent)
    }
  }
}

final class ScreenInput {
  let channel: Channel
  let displayID: CGDirectDisplayID
  let queue = DispatchQueue(label: "fail.still.helper.input")
  let source = CGEventSource(stateID: .hidSystemState)
  private var hasPointer = false
  var pointer = CGPoint(x: -1, y: -1) {
    didSet { hasPointer = true }
  }
  var refusedTold = false
  /// What the picture shows, in global points: the display, or the window shown alone (ScreenView's `area`).
  var area: () -> CGRect
  /// What of a pixel each axis's moves left over (`dx`, `dy`), carried to the next.
  var carry = (x: DeltaCarry(), y: DeltaCarry())
  /// The person's game controllers, driving this Mac's pointer, wheel and keys when mouse mode is enabled (Gamepad.swift).
  lazy var pads = Gamepads(input: self, allowMouse: gamepadMouse)
  let gamepadMouse: Bool
  /// Told of each of the viewer's absolute moves posted (PointerLock.swift's detector of them).
  var moved: (() -> Void)?
  /// Told of each of the viewer's relative moves/drags posted at the current cursor position.
  var relativeMoved: (() -> Void)?
  /// Overridable seams for deterministic unit tests (defaults match live macOS behavior).
  var isInputAllowed: () -> Bool = { Status.inputAllowed() }
  var deliver: ((CGEvent, UInt64) -> Void)? = nil
  var currentLocation: (() -> CGPoint)? = nil
  /// Shared hold ownership coordinator and this view's unique owner ID.
  let coordinator: ScreenInputHoldCoordinator
  let ownerID: UInt64
  /// Whether this view's last held mouse interaction on `queue` used relative coordinates.
  private var lastMouseRelative = false

  static let modifierFlagsMask: UInt64 =
    CGEventFlags.maskShift.rawValue |
    CGEventFlags.maskControl.rawValue |
    CGEventFlags.maskAlternate.rawValue |
    CGEventFlags.maskCommand.rawValue

  /// Strictly parse an unsigned 16-bit integer keycode (rejects booleans, floats, decimals, NaN/Inf, strings, nil/NSNull, negatives, > 65535).
  static func parseKeycode(_ raw: Any?) -> CGKeyCode? {
    guard let number = raw as? NSNumber else { return nil }
    guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    guard !CFNumberIsFloatType(number) else { return nil }
    guard !(number is NSDecimalNumber) else { return nil }
    guard let code = UInt16(exactly: number) else { return nil }
    return CGKeyCode(code)
  }

  /// Modifier CGEventFlags bit for a macOS virtual keycode (matches desktop_keycodes.pion).
  static func modifierMask(for keycode: CGKeyCode) -> UInt64 {
    switch keycode {
    case 56, 60: return CGEventFlags.maskShift.rawValue
    case 59, 62: return CGEventFlags.maskControl.rawValue
    case 58, 61: return CGEventFlags.maskAlternate.rawValue
    case 55, 54: return CGEventFlags.maskCommand.rawValue
    default: return 0
    }
  }

  init(
    channel: Channel,
    displayID: CGDirectDisplayID,
    gamepadMouse: Bool = false,
    coordinator: ScreenInputHoldCoordinator = .shared
  ) {
    self.channel = channel
    self.displayID = displayID
    self.gamepadMouse = gamepadMouse
    self.coordinator = coordinator
    self.ownerID = coordinator.allocateOwner()
    area = { CGDisplayBounds(displayID) }
    // (what it posts is marked: the curtain's tap lets the viewer's input through, never the Mac's own: Curtain.swift)
    source?.userData = Curtain.mark
  }

  func post(_ op: [String: Any]) {
    queue.async { self.perform(op) }
  }

  func point(_ x: Double, _ y: Double) -> CGPoint {
    let bounds = area()
    let cx = min(max(x, 0), 1), cy = min(max(y, 0), 1)
    return CGPoint(x: ScreenInput.below(bounds.minX + cx * (bounds.width - 1), bounds.maxX), y: ScreenInput.below(bounds.minY + cy * (bounds.height - 1), bounds.maxY))
  }

  /// `v` as the largest Float32 no greater than it, and below `edge`: WindowServer keeps the pointer in Float32, and one
  /// rounded up to a display's right or bottom edge is off it (the Dock that hides, a full screen app's menu bar, never
  /// shown).
  static func below(_ v: Double, _ edge: Double) -> Double {
    var f = Float(v)
    if Double(f) > v { f = f.nextDown }
    while Double(f) >= edge { f = f.nextDown }
    return Double(f)
  }

  /// Where the pointer is now, in global points (an app that holds it moved it there).
  func current() -> CGPoint {
    if let currentLocation { return currentLocation() }
    return CGEvent(source: nil)?.location ?? pointer
  }

  func send(_ event: CGEvent?, flags: UInt64) {
    guard let event else { return }
    event.flags = CGEventFlags(rawValue: flags)
    if let deliver {
      deliver(event, flags)
    } else {
      event.post(tap: .cghidEventTap)
    }
  }

  /// ⌘V where the focus is (what the viewer set on the clipboard, pasted); on this queue, after the input before it.
  func paste() {
    guard isInputAllowed() else { return }
    let command = CGEventFlags.maskCommand.rawValue
    let down = CGEvent(keyboardEventSource: source, virtualKey: 0x09, keyDown: true)
    let up = CGEvent(keyboardEventSource: source, virtualKey: 0x09, keyDown: false)
    coordinator.sendSyntheticKeyTap(keycode: 0x09) {
      send(down, flags: command)
      send(up, flags: command)
    }
  }

  /// UTF-16 chunks to type one character at a time on the lock screen: one code unit (or a surrogate pair) per event,
  /// skipping CR/LF so pasting a password with a trailing newline never submits it by itself.
  static func lockedTextChunks(_ text: String) -> [[UInt16]] {
    let units = Array(text.utf16)
    var chunks: [[UInt16]] = []
    var at = 0
    while at < units.count {
      let u = units[at]
      if u == 0x000a || u == 0x000d {
        at += 1
        continue
      }
      if UTF16.isLeadSurrogate(u), at + 1 < units.count, UTF16.isTrailSurrogate(units[at + 1]) {
        chunks.append([u, units[at + 1]])
        at += 2
      } else {
        chunks.append([u])
        at += 1
      }
    }
    return chunks
  }

  /// Type `text` directly as key events (one character per event, CR/LF skipped) for the macOS lock screen, whose
  /// password field ignores ⌘V. On this queue, after the input before it.
  func typeLocked(_ text: String) {
    guard isInputAllowed() else { return }
    for chunk in ScreenInput.lockedTextChunks(text) {
      let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
      down?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
      let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
      up?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
      coordinator.sendSyntheticKeyTap(keycode: 0) {
        send(down, flags: 0)
        send(up, flags: 0)
      }
    }
  }

  /// Send a gamepad stick movement, intersecting `mouseMask` with buttons still owned by this view in the coordinator.
  func performGamepadMove(to: CGPoint, delta: (dx: Int64, dy: Int64), mouseMask: Int) {
    coordinator.sendGamepadMove(owner: ownerID, mouseMask: mouseMask) { effectiveMask in
      let type: CGEventType = effectiveMask & 1 != 0 ? .leftMouseDragged : effectiveMask & 2 != 0 ? .rightMouseDragged : .mouseMoved
      let button: CGMouseButton = effectiveMask & 2 != 0 && effectiveMask & 1 == 0 ? .right : .left
      let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: to, mouseButton: button)
      event?.setIntegerValueField(.mouseEventDeltaX, value: delta.dx)
      event?.setIntegerValueField(.mouseEventDeltaY, value: delta.dy)
      send(event, flags: 0)
    }
  }

  /// Send a gamepad-mapped mouse press through the shared hold coordinator (on `queue`).
  func performGamepadMouseDown(button: CGMouseButton, flags: UInt64) {
    let place = current()
    let type: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
    let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: place, mouseButton: button)
    event?.setIntegerValueField(.mouseEventClickState, value: 1)
    let recorded = coordinator.sendMouseDown(button: button, owner: ownerID) {
      send(event, flags: flags)
      return event != nil
    }
    pointer = place
    if recorded { lastMouseRelative = true }
  }

  /// Release a gamepad-mapped mouse button only if this view still owns it in the coordinator (on `queue`).
  func releaseOwnedGamepadMouse(button: CGMouseButton, flags: UInt64) {
    let allowed = isInputAllowed()
    let type: CGEventType = button == .right ? .rightMouseUp : button == .center ? .otherMouseUp : .leftMouseUp
    let stillOwns = coordinator.releaseMouseIfOwned(button: button, owner: ownerID) {
      guard allowed else { return }
      let place = current()
      let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: place, mouseButton: button)
      event?.setIntegerValueField(.mouseEventClickState, value: 1)
      send(event, flags: flags)
    }
    if !stillOwns { lastMouseRelative = false }
  }

  /// Send a gamepad-mapped key press through the shared hold coordinator (on `queue`).
  func performGamepadKeyDown(keycode: CGKeyCode, flags: UInt64) {
    let event = CGEvent(keyboardEventSource: source, virtualKey: keycode, keyDown: true)
    coordinator.sendKeyDown(keycode: keycode, owner: ownerID, flags: flags) {
      send(event, flags: flags)
      return event != nil
    }
  }

  /// Release a gamepad-mapped key only if this view still owns it in the coordinator (on `queue`).
  func releaseOwnedGamepadKey(keycode: CGKeyCode, flags: UInt64) {
    let allowed = isInputAllowed()
    let event = CGEvent(keyboardEventSource: source, virtualKey: keycode, keyDown: false)
    coordinator.releaseKeyIfOwned(keycode: keycode, owner: ownerID) {
      if allowed { send(event, flags: flags) }
    }
  }

  /// Release all mouse buttons, keys, and gamepad inputs still owned by this view (on `queue`).
  func releaseAll() {
    pads.release(post: false)
    let wasRelative = lastMouseRelative
    let hadPointer = hasPointer
    let lastPointer = pointer
    lastMouseRelative = false

    let allowed = isInputAllowed()
    coordinator.releaseOwned(by: ownerID, allowed: allowed) { ownedButtons, ownedKeys, otherMods, mouseStillCurrent in
      let nonModifiers = ownedKeys.filter { ScreenInput.modifierMask(for: $0.keycode) == 0 }
      let modifiers = ownedKeys.filter { ScreenInput.modifierMask(for: $0.keycode) != 0 }
      let ownedMods = modifiers.reduce(UInt64(0)) { $0 | ScreenInput.modifierMask(for: $1.keycode) }
      let activeMods = otherMods | ownedMods

      if !ownedButtons.isEmpty {
        let place: CGPoint
        if !mouseStillCurrent {
          place = current()
        } else if wasRelative {
          let now = current(), bounds = area()
          place = CGPoint(
            x: ScreenInput.below(min(max(now.x, bounds.minX), bounds.maxX), bounds.maxX),
            y: ScreenInput.below(min(max(now.y, bounds.minY), bounds.maxY), bounds.maxY))
        } else if hadPointer {
          place = lastPointer
        } else {
          place = current()
        }
        for entry in ownedButtons {
          let upType: CGEventType = entry.button == .right ? .rightMouseUp : entry.button == .center ? .otherMouseUp : .leftMouseUp
          let event = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: place, mouseButton: entry.button)
          event?.setIntegerValueField(.mouseEventClickState, value: 1)
          send(event, flags: activeMods)
        }
      }

      for entry in nonModifiers {
        let flags = activeMods | entry.extraFlags
        send(CGEvent(keyboardEventSource: source, virtualKey: entry.keycode, keyDown: false), flags: flags)
      }

      var remainingMods = modifiers
      for entry in modifiers {
        remainingMods.removeAll { $0.keycode == entry.keycode }
        let remainingOwnedMask = remainingMods.reduce(UInt64(0)) { $0 | ScreenInput.modifierMask(for: $1.keycode) }
        let flags = otherMods | remainingOwnedMask | entry.extraFlags
        send(CGEvent(keyboardEventSource: source, virtualKey: entry.keycode, keyDown: false), flags: flags)
      }
    }
  }

  func perform(_ op: [String: Any]) {
    if !isInputAllowed() {
      if !refusedTold {
        refusedTold = true
        channel.sendJSON(4, ["refused": "control"])
      }
      return
    }
    let flags = (op["flags"] as? NSNumber)?.uint64Value ?? 0
    switch op["op"] as? String {
    case "mouse":
      let at = point((op["x"] as? Double) ?? 0, (op["y"] as? Double) ?? 0)
      let button = (op["button"] as? Int) ?? 0
      let buttons = (op["buttons"] as? Int) ?? 0
      let pressed: CGMouseButton = button == 2 ? .right : button == 1 ? .center : .left
      var type: CGEventType
      var held = pressed
      switch op["type"] as? String {
      case "down": type = button == 2 ? .rightMouseDown : button == 1 ? .otherMouseDown : .leftMouseDown
      case "up": type = button == 2 ? .rightMouseUp : button == 1 ? .otherMouseUp : .leftMouseUp
      default:
        if buttons & 1 != 0 { type = .leftMouseDragged; held = .left }
        else if buttons & 2 != 0 { type = .rightMouseDragged; held = .right }
        else if buttons & 4 != 0 { type = .otherMouseDragged; held = .center }
        else { type = .mouseMoved }
      }
      // How far the person's pointer moved: its deltas, each pixel's part carried; `relative` (an app holds the pointer):
      // only that, where the pointer is (kept on the display), the app reading the deltas whole.
      let dx = op["dx"] as? Double, dy = op["dy"] as? Double
      // (a press with `relative` too: where the pointer is, never put back at x, y under a game's crosshair)
      let relative = op["relative"] as? Bool == true
      var place = at
      if relative {
        let now = current(), bounds = area()
        place = CGPoint(x: ScreenInput.below(min(max(now.x, bounds.minX), bounds.maxX), bounds.maxX), y: ScreenInput.below(min(max(now.y, bounds.minY), bounds.maxY), bounds.maxY))
      }
      let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: place, mouseButton: held)
      if let clicks = op["clicks"] as? Int, type != .mouseMoved { event?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks)) }
      if let dx, let dy {
        event?.setIntegerValueField(.mouseEventDeltaX, value: carry.x.take(dx))
        event?.setIntegerValueField(.mouseEventDeltaY, value: carry.y.take(dy))
      }
      let isMotion = type == .mouseMoved || type == .leftMouseDragged || type == .rightMouseDragged || type == .otherMouseDragged
      if event != nil && relative && isMotion { relativeMoved?() }
      switch op["type"] as? String {
      case "down":
        let recorded = coordinator.sendMouseDown(button: pressed, owner: ownerID) {
          send(event, flags: flags)
          return event != nil
        }
        if recorded { lastMouseRelative = relative }
      case "up":
        let stillOwns = coordinator.sendMouseUp(button: pressed, owner: ownerID) {
          send(event, flags: flags)
        }
        lastMouseRelative = stillOwns ? relative : false
      default:
        let stillOwns = coordinator.sendAndCheckButtonsOwned(by: ownerID) {
          send(event, flags: flags)
        }
        if stillOwns { lastMouseRelative = relative }
      }
      if !relative && type == .mouseMoved && place != pointer { moved?() }
      pointer = place
    case "scroll":
      let at = point((op["x"] as? Double) ?? 0, (op["y"] as? Double) ?? 0)
      let dx = Int32(((op["dx"] as? Double) ?? 0).rounded()), dy = Int32(((op["dy"] as? Double) ?? 0).rounded())
      // A page's deltas are positive down and right; a wheel's, up and left.
      let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)
      event?.location = at
      let needMove = at != pointer
      let moveEvent = needMove ? CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: at, mouseButton: .left) : nil
      coordinator.sendMouseEvent(owner: ownerID, updatesPointer: needMove) {
        // A wheel turns what is under the pointer: it goes there first.
        if let moveEvent {
          send(moveEvent, flags: flags)
        }
        send(event, flags: flags)
      }
      if needMove { pointer = at }
    case "key":
      guard let keycode = ScreenInput.parseKeycode(op["keycode"]) else { break }
      let down = (op["down"] as? Bool) ?? true
      let event = CGEvent(keyboardEventSource: source, virtualKey: keycode, keyDown: down)
      if down {
        coordinator.sendKeyDown(keycode: keycode, owner: ownerID, flags: flags) {
          send(event, flags: flags)
          return event != nil
        }
      } else {
        coordinator.sendKeyUp(keycode: keycode, owner: ownerID, flags: flags) { effectiveFlags in
          send(event, flags: effectiveFlags)
        }
      }
    case "text":
      let units = Array(((op["text"] as? String) ?? "").utf16)
      // At most 20 UTF-16 units an event (what a keyboard event carries); a surrogate pair is not split.
      var at = 0
      while at < units.count {
        var chunk = Array(units[at..<min(at + 20, units.count)])
        if chunk.count == 20, UTF16.isLeadSurrogate(chunk[19]) { chunk.removeLast() }
        let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
        down?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
        up?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        coordinator.sendSyntheticKeyTap(keycode: 0) {
          send(down, flags: 0)
          send(up, flags: 0)
        }
        at += chunk.count
      }
    case "gamepad":
      pads.take(op)
    case "gamepadMode":
      pads.setMouse((op["mouse"] as? Bool) == true)
    default:
      break
    }
  }
}

/// What of a pixel an axis's moves left over: each move goes as whole pixels, rounded with what the ones before left
/// (`whole = round(rest + v)`, `rest -= whole`), so many slow moves add up to all of theirs (100 of 0.3: 30).
struct DeltaCarry {
  var rest = 0.0

  mutating func take(_ v: Double) -> Int64 {
    let given = v.isFinite ? v : 0
    let whole = (rest + given).rounded()
    rest += given - whole
    return Int64(whole)
  }
}
