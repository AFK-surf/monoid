// A person's input to a view, posted (station/src/screens/mac-input.ts says what each op is).
import CoreGraphics
import Foundation

/// Process-wide hold ownership tracker shared across ScreenInput views.
/// All hold mutations and their paired event delivery execute under `lock` so
/// closing one connection never releases inputs taken over by another view,
/// while a minimal teardown fence suppresses stale queued ops from a stopping
/// view once another view has been active since it opened.
final class ScreenInputHoldCoordinator: @unchecked Sendable {
  static let shared = ScreenInputHoldCoordinator()

  struct HoldSources: OptionSet {
    let rawValue: UInt8
    static let direct = HoldSources(rawValue: 1 << 0)
    static let gamepad = HoldSources(rawValue: 1 << 1)
  }

  struct HeldButton {
    let button: CGMouseButton
    var owner: UInt64
    var sources: HoldSources
  }

  struct HeldKey {
    let keycode: CGKeyCode
    var owner: UInt64
    var extraFlags: UInt64
    var sources: HoldSources
  }

  struct ViewFence {
    let owner: UInt64
    let baselineEpoch: UInt64
    let isStopping: () -> Bool
    let isAborted: () -> Bool
  }

  private let lock = NSLock()
  private var nextOwnerID: UInt64 = 1
  private var lastActivityOwner: UInt64?
  private var activityEpoch: UInt64 = 0
  private var otherEpoch: UInt64 = 0
  private var heldButtons: [HeldButton] = []
  private var heldKeys: [HeldKey] = []
  private var lastMouseOwner: UInt64?

  var epoch: UInt64 { lock.withLock { activityEpoch } }

  func registerView() -> (owner: UInt64, openedEpoch: UInt64) {
    lock.withLock {
      let id = nextOwnerID
      nextOwnerID &+= 1
      if nextOwnerID == 0 { nextOwnerID = 1 }
      return (id, activityEpoch)
    }
  }

  private func recordActivityLocked(owner: UInt64) {
    if let last = lastActivityOwner, last != owner { otherEpoch = activityEpoch }
    lastActivityOwner = owner
    activityEpoch &+= 1
  }

  private func otherModifiersLocked(excluding owner: UInt64) -> UInt64 {
    heldKeys.filter { $0.owner != owner }.reduce(0) { $0 | ScreenInput.modifierMask(for: $1.keycode) }
  }

  /// Lock order is strictly `coordinator.lock -> ScreenInput.stateLock`.
  private func isFencedLocked(owner: UInt64, baselineEpoch: UInt64, isStopping: () -> Bool, isAborted: () -> Bool) -> Bool {
    if isAborted() { return true }
    guard isStopping(), let lastActivityOwner else { return false }
    let latestOtherEpoch = lastActivityOwner == owner ? otherEpoch : activityEpoch
    return latestOtherEpoch > baselineEpoch
  }

  private func isFencedLocked(_ f: ViewFence) -> Bool {
    isFencedLocked(owner: f.owner, baselineEpoch: f.baselineEpoch, isStopping: f.isStopping, isAborted: f.isAborted)
  }

  func isFenced(owner: UInt64, baselineEpoch: UInt64, isStopping: () -> Bool, isAborted: () -> Bool) -> Bool {
    lock.withLock { isFencedLocked(owner: owner, baselineEpoch: baselineEpoch, isStopping: isStopping, isAborted: isAborted) }
  }

  func recordActivity(fence f: ViewFence) {
    lock.withLock {
      guard !isFencedLocked(f) else { return }
      recordActivityLocked(owner: f.owner)
    }
  }

  private func stoppingTakesButtonLocked(_ button: CGMouseButton, _ f: ViewFence) -> Bool {
    f.isStopping() && heldButtons.contains { $0.button == button && $0.owner != f.owner }
  }

  private func stoppingTakesKeyLocked(_ keycode: CGKeyCode, _ f: ViewFence) -> Bool {
    f.isStopping() && heldKeys.contains { $0.keycode == keycode && $0.owner != f.owner }
  }

  func sendMouseDown(button: CGMouseButton, fence f: ViewFence, source: HoldSources, _ body: () -> Bool) -> (accepted: Bool, recorded: Bool) {
    lock.withLock {
      if isFencedLocked(f) || stoppingTakesButtonLocked(button, f) { return (false, false) }
      let recorded = body()
      lastMouseOwner = f.owner
      recordActivityLocked(owner: f.owner)
      if recorded {
        if let idx = heldButtons.firstIndex(where: { $0.button == button }) {
          if heldButtons[idx].owner == f.owner {
            heldButtons[idx].sources.insert(source)
          } else {
            heldButtons[idx] = HeldButton(button: button, owner: f.owner, sources: source)
          }
        } else {
          heldButtons.append(HeldButton(button: button, owner: f.owner, sources: source))
        }
      }
      return (true, recorded)
    }
  }

  func sendMouseUp(button: CGMouseButton, fence f: ViewFence, _ body: (Bool, UInt64) -> Void) -> (sent: Bool, stillOwns: Bool, mouseStillCurrent: Bool) {
    lock.withLock {
      if isFencedLocked(f) { return (false, false, false) }
      if let idx = heldButtons.firstIndex(where: { $0.button == button }) {
        if heldButtons[idx].owner == f.owner {
          heldButtons[idx].sources.remove(.direct)
          if !heldButtons[idx].sources.isEmpty { return (false, true, false) }
          heldButtons.remove(at: idx)
          let mouseStillCurrent = lastMouseOwner == f.owner
          body(mouseStillCurrent, otherModifiersLocked(excluding: f.owner))
          return (true, heldButtons.contains { $0.owner == f.owner }, mouseStillCurrent)
        }
        if f.isStopping() { return (false, heldButtons.contains { $0.owner == f.owner }, false) }
        heldButtons.remove(at: idx)
      }
      body(true, otherModifiersLocked(excluding: f.owner))
      lastMouseOwner = f.owner
      recordActivityLocked(owner: f.owner)
      return (true, heldButtons.contains { $0.owner == f.owner }, true)
    }
  }

  func sendAndCheckButtonsOwned(fence f: ViewFence, _ body: () -> Void) -> Bool? {
    lock.withLock {
      if isFencedLocked(f) { return nil }
      body()
      lastMouseOwner = f.owner
      recordActivityLocked(owner: f.owner)
      return heldButtons.contains { $0.owner == f.owner }
    }
  }

  @discardableResult
  func sendMouseEvent(
    fence f: ViewFence,
    updatesPointer: Bool,
    updatesOrder: Bool = true,
    rejectIfStopping: Bool = false,
    _ body: () -> Void
  ) -> Bool {
    lock.withLock {
      if rejectIfStopping {
        if f.isStopping() || f.isAborted() { return false }
      } else if isFencedLocked(f) {
        return false
      }
      body()
      if updatesPointer { lastMouseOwner = f.owner }
      if updatesOrder { recordActivityLocked(owner: f.owner) }
      return true
    }
  }

  @discardableResult
  func sendGamepadMove(fence f: ViewFence, mouseMask: Int, _ sendEvent: (Int) -> Void) -> Bool {
    lock.withLock {
      if f.isStopping() || f.isAborted() { return false }
      var effectiveMask = 0
      if mouseMask & 1 != 0, heldButtons.contains(where: { $0.button == .left && $0.owner == f.owner }) { effectiveMask |= 1 }
      if mouseMask & 2 != 0, heldButtons.contains(where: { $0.button == .right && $0.owner == f.owner }) { effectiveMask |= 2 }
      sendEvent(effectiveMask)
      lastMouseOwner = f.owner
      recordActivityLocked(owner: f.owner)
      return true
    }
  }

  @discardableResult
  func sendKeyDown(keycode: CGKeyCode, fence f: ViewFence, source: HoldSources, flags: UInt64, _ body: () -> Bool) -> Bool {
    let extra = flags & ~ScreenInput.modifierFlagsMask
    return lock.withLock {
      if isFencedLocked(f) || stoppingTakesKeyLocked(keycode, f) { return false }
      let recorded = body()
      recordActivityLocked(owner: f.owner)
      if recorded {
        if let idx = heldKeys.firstIndex(where: { $0.keycode == keycode }) {
          if heldKeys[idx].owner == f.owner {
            heldKeys[idx].extraFlags = extra
            heldKeys[idx].sources.insert(source)
          } else {
            heldKeys[idx] = HeldKey(keycode: keycode, owner: f.owner, extraFlags: extra, sources: source)
          }
        } else {
          heldKeys.append(HeldKey(keycode: keycode, owner: f.owner, extraFlags: extra, sources: source))
        }
      }
      return true
    }
  }

  @discardableResult
  func sendKeyUp(keycode: CGKeyCode, fence f: ViewFence, flags: UInt64, _ sendEvent: (UInt64) -> Void) -> Bool {
    lock.withLock {
      if isFencedLocked(f) { return false }
      if let idx = heldKeys.firstIndex(where: { $0.keycode == keycode }) {
        if heldKeys[idx].owner == f.owner {
          heldKeys[idx].sources.remove(.direct)
          if !heldKeys[idx].sources.isEmpty { return false }
          heldKeys.remove(at: idx)
          sendEvent(flags | otherModifiersLocked(excluding: f.owner))
          return true
        }
        if f.isStopping() { return false }
        heldKeys.remove(at: idx)
      }
      sendEvent(flags | otherModifiersLocked(excluding: f.owner))
      recordActivityLocked(owner: f.owner)
      return true
    }
  }

  @discardableResult
  func sendSyntheticKeyTap(keycode: CGKeyCode, fence f: ViewFence, _ body: () -> Void) -> Bool {
    lock.withLock {
      if isFencedLocked(f) || stoppingTakesKeyLocked(keycode, f) { return false }
      body()
      heldKeys.removeAll { $0.keycode == keycode }
      recordActivityLocked(owner: f.owner)
      return true
    }
  }

  /// Non-blocking check from another thread whether the coordinator lock is currently held (for deterministic tests).
  var isLocked: Bool {
    guard lock.try() else { return true }
    lock.unlock()
    return false
  }

  func releaseMouseIfOwned(button: CGMouseButton, fence f: ViewFence, _ body: (UInt64) -> Void) -> Bool? {
    lock.withLock {
      if isFencedLocked(f) { return nil }
      if let idx = heldButtons.firstIndex(where: { $0.button == button && $0.owner == f.owner }) {
        heldButtons[idx].sources.remove(.gamepad)
        if heldButtons[idx].sources.isEmpty {
          heldButtons.remove(at: idx)
          body(otherModifiersLocked(excluding: f.owner))
        }
      }
      return heldButtons.contains { $0.owner == f.owner }
    }
  }

  func releaseKeyIfOwned(keycode: CGKeyCode, fence f: ViewFence, _ body: (UInt64) -> Void) {
    lock.withLock {
      if isFencedLocked(f) { return }
      if let idx = heldKeys.firstIndex(where: { $0.keycode == keycode && $0.owner == f.owner }) {
        heldKeys[idx].sources.remove(.gamepad)
        if heldKeys[idx].sources.isEmpty {
          heldKeys.remove(at: idx)
          body(otherModifiersLocked(excluding: f.owner))
        }
      }
    }
  }

  func releaseOwned(by owner: UInt64, allowed: Bool, emit: ([HeldButton], [HeldKey], UInt64, Bool) -> Void) {
    lock.withLock {
      let ownedButtons = heldButtons.filter { $0.owner == owner }
      let ownedKeys = heldKeys.filter { $0.owner == owner }
      let mouseStillCurrent = lastMouseOwner == owner
      heldButtons.removeAll { $0.owner == owner }
      heldKeys.removeAll { $0.owner == owner }
      guard allowed, !ownedButtons.isEmpty || !ownedKeys.isEmpty else { return }
      emit(ownedButtons, ownedKeys, otherModifiersLocked(excluding: owner), mouseStillCurrent)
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
  /// Shared hold ownership coordinator, this view's unique owner ID, and the activity epoch when it opened.
  let coordinator: ScreenInputHoldCoordinator
  let ownerID: UInt64
  let openedEpoch: UInt64
  /// First coordinator epoch admitted for this view (written/read only on `queue` or its `main.sync`).
  private var firstAdmittedEpoch: UInt64?
  /// Whether this view's last held mouse interaction on `queue` used relative coordinates.
  private var lastMouseRelative = false
  /// Leaf lock protecting `stopping`/`aborted` (lock order: `coordinator.lock -> stateLock`, never reversed).
  private let stateLock = NSLock()
  private var stopping = false
  private var aborted = false

  static let modifierFlagsMask: UInt64 =
    CGEventFlags.maskShift.rawValue |
    CGEventFlags.maskControl.rawValue |
    CGEventFlags.maskAlternate.rawValue |
    CGEventFlags.maskCommand.rawValue

  /// Strictly parse an unsigned 16-bit integer keycode (rejects booleans, floats, decimals, NaN/Inf, strings, nil/NSNull, negatives, > 65535).
  static func parseKeycode(_ raw: Any?) -> CGKeyCode? {
    guard let number = raw as? NSNumber else { return nil }
    guard CFGetTypeID(number) != CFBooleanGetTypeID(), !CFNumberIsFloatType(number), !(number is NSDecimalNumber) else { return nil }
    return UInt16(exactly: number).map { CGKeyCode($0) }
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

  init(channel: Channel, displayID: CGDirectDisplayID, gamepadMouse: Bool = false, coordinator: ScreenInputHoldCoordinator = .shared) {
    self.channel = channel
    self.displayID = displayID
    self.gamepadMouse = gamepadMouse
    self.coordinator = coordinator
    let registration = coordinator.registerView()
    self.ownerID = registration.owner
    self.openedEpoch = registration.openedEpoch
    area = { CGDisplayBounds(displayID) }
    // (what it posts is marked: the curtain's tap lets the viewer's input through, never the Mac's own: Curtain.swift)
    source?.userData = Curtain.mark
  }

  func markStopping() { stateLock.withLock { stopping = true } }
  var isStopping: Bool { stateLock.withLock { stopping } }
  func markAborted() { stateLock.withLock { aborted = true } }
  var isAborted: Bool { stateLock.withLock { aborted } }

  private var baselineEpoch: UInt64 { firstAdmittedEpoch ?? openedEpoch }

  private var fence: ScreenInputHoldCoordinator.ViewFence {
    .init(owner: ownerID, baselineEpoch: baselineEpoch, isStopping: { self.isStopping }, isAborted: { self.isAborted })
  }

  var isFenced: Bool {
    coordinator.isFenced(owner: ownerID, baselineEpoch: baselineEpoch, isStopping: { self.isStopping }, isAborted: { self.isAborted })
  }

  func enqueue(_ body: @escaping () -> Void) {
    let admitted = coordinator.epoch
    queue.async {
      if self.firstAdmittedEpoch == nil { self.firstAdmittedEpoch = admitted }
      body()
    }
  }

  func recordActivity() { coordinator.recordActivity(fence: fence) }

  func post(_ op: [String: Any]) {
    guard !isStopping, !isAborted else { return }
    enqueue { self.perform(op) }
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
    if firstAdmittedEpoch == nil { firstAdmittedEpoch = openedEpoch }
    guard !isFenced, isInputAllowed(), !isFenced else { return }
    let command = CGEventFlags.maskCommand.rawValue
    let down = CGEvent(keyboardEventSource: source, virtualKey: 0x09, keyDown: true)
    let up = CGEvent(keyboardEventSource: source, virtualKey: 0x09, keyDown: false)
    coordinator.sendSyntheticKeyTap(keycode: 0x09, fence: fence) {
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
    if firstAdmittedEpoch == nil { firstAdmittedEpoch = openedEpoch }
    guard !isFenced, isInputAllowed(), !isFenced else { return }
    for chunk in ScreenInput.lockedTextChunks(text) {
      let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
      down?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
      let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
      up?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
      guard coordinator.sendSyntheticKeyTap(keycode: 0, fence: fence, { send(down, flags: 0); send(up, flags: 0) }) else { break }
    }
  }

  /// Send a gamepad stick movement, intersecting `mouseMask` with buttons still owned by this view in the coordinator.
  @discardableResult
  func performGamepadMove(to: CGPoint, delta: () -> (dx: Int64, dy: Int64), mouseMask: Int) -> Bool {
    coordinator.sendGamepadMove(fence: fence, mouseMask: mouseMask) { effectiveMask in
      let d = delta()
      let type: CGEventType = effectiveMask & 1 != 0 ? .leftMouseDragged : effectiveMask & 2 != 0 ? .rightMouseDragged : .mouseMoved
      let button: CGMouseButton = effectiveMask & 2 != 0 && effectiveMask & 1 == 0 ? .right : .left
      let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: to, mouseButton: button)
      event?.setIntegerValueField(.mouseEventDeltaX, value: d.dx)
      event?.setIntegerValueField(.mouseEventDeltaY, value: d.dy)
      send(event, flags: 0)
    }
  }

  /// Send a gamepad right-stick scroll under the coordinator lock without advancing order or overwriting `lastMouseOwner`.
  @discardableResult
  func performGamepadScroll(at: CGPoint?, delta: (wx: Int32, wy: Int32)) -> Bool {
    coordinator.sendMouseEvent(fence: fence, updatesPointer: false, updatesOrder: false, rejectIfStopping: true) {
      let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -delta.wy, wheel2: -delta.wx, wheel3: 0)
      event?.location = at ?? current()
      send(event, flags: 0)
    }
  }

  /// Send a gamepad-mapped mouse press through the shared hold coordinator (on `queue`).
  @discardableResult
  func performGamepadMouseDown(button: CGMouseButton, flags: UInt64) -> Bool {
    let place = current()
    let type: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
    let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: place, mouseButton: button)
    event?.setIntegerValueField(.mouseEventClickState, value: 1)
    let result = coordinator.sendMouseDown(button: button, fence: fence, source: .gamepad) {
      send(event, flags: flags)
      return event != nil
    }
    if result.accepted {
      pointer = place
      if result.recorded { lastMouseRelative = true }
    }
    return result.accepted
  }

  /// Release a gamepad-mapped mouse button only if this view still owns it in the coordinator (on `queue`).
  func releaseOwnedGamepadMouse(button: CGMouseButton, flags: UInt64) {
    let allowed = isInputAllowed()
    let type: CGEventType = button == .right ? .rightMouseUp : button == .center ? .otherMouseUp : .leftMouseUp
    let stillOwns = coordinator.releaseMouseIfOwned(button: button, fence: fence) { otherMods in
      guard allowed else { return }
      let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: current(), mouseButton: button)
      event?.setIntegerValueField(.mouseEventClickState, value: 1)
      send(event, flags: flags | otherMods)
    }
    if let stillOwns, !stillOwns { lastMouseRelative = false }
  }

  /// Send a gamepad-mapped key press through the shared hold coordinator (on `queue`).
  @discardableResult
  func performGamepadKeyDown(keycode: CGKeyCode, flags: UInt64) -> Bool {
    let event = CGEvent(keyboardEventSource: source, virtualKey: keycode, keyDown: true)
    return coordinator.sendKeyDown(keycode: keycode, fence: fence, source: .gamepad, flags: flags) {
      send(event, flags: flags)
      return event != nil
    }
  }

  /// Release a gamepad-mapped key only if this view still owns it in the coordinator (on `queue`).
  func releaseOwnedGamepadKey(keycode: CGKeyCode, flags: UInt64) {
    let allowed = isInputAllowed()
    let event = CGEvent(keyboardEventSource: source, virtualKey: keycode, keyDown: false)
    coordinator.releaseKeyIfOwned(keycode: keycode, fence: fence) { otherMods in
      guard allowed else { return }
      send(event, flags: flags | otherMods)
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
        send(CGEvent(keyboardEventSource: source, virtualKey: entry.keycode, keyDown: false), flags: activeMods | entry.extraFlags)
      }

      var remainingMods = modifiers
      for entry in modifiers {
        remainingMods.removeAll { $0.keycode == entry.keycode }
        let remainingOwnedMask = remainingMods.reduce(UInt64(0)) { $0 | ScreenInput.modifierMask(for: $1.keycode) }
        send(CGEvent(keyboardEventSource: source, virtualKey: entry.keycode, keyDown: false), flags: otherMods | remainingOwnedMask | entry.extraFlags)
      }
    }
  }

  func perform(_ op: [String: Any]) {
    if firstAdmittedEpoch == nil { firstAdmittedEpoch = openedEpoch }
    guard !isFenced else { return }
    if !isInputAllowed() {
      if !isFenced && !refusedTold {
        refusedTold = true
        channel.sendJSON(4, ["refused": "control"])
      }
      return
    }
    guard !isFenced else { return }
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
      let clicks = op["clicks"] as? Int
      if let clicks, type != .mouseMoved { event?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks)) }
      let applyDeltas: (CGEvent?) -> Void = { [self] target in
        guard let dx, let dy, let target else { return }
        target.setIntegerValueField(.mouseEventDeltaX, value: carry.x.take(dx))
        target.setIntegerValueField(.mouseEventDeltaY, value: carry.y.take(dy))
      }
      let isMotion = type == .mouseMoved || type == .leftMouseDragged || type == .rightMouseDragged || type == .otherMouseDragged
      switch op["type"] as? String {
      case "down":
        let result = coordinator.sendMouseDown(button: pressed, fence: fence, source: .direct) {
          applyDeltas(event)
          send(event, flags: flags)
          return event != nil
        }
        if result.accepted {
          if result.recorded { lastMouseRelative = relative }
          pointer = place
        }
      case "up":
        let result = coordinator.sendMouseUp(button: pressed, fence: fence) { mouseStillCurrent, otherMods in
          if mouseStillCurrent {
            applyDeltas(event)
            send(event, flags: flags | otherMods)
          } else {
            let liveEvent = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: current(), mouseButton: held)
            if let clicks { liveEvent?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks)) }
            applyDeltas(liveEvent)
            send(liveEvent, flags: flags | otherMods)
          }
        }
        if result.sent {
          if result.mouseStillCurrent {
            lastMouseRelative = result.stillOwns ? relative : false
            pointer = place
          } else if !result.stillOwns {
            lastMouseRelative = false
          }
        }
      default:
        let stillOwns = coordinator.sendAndCheckButtonsOwned(fence: fence) {
          applyDeltas(event)
          send(event, flags: flags)
        }
        if let stillOwns {
          if event != nil && relative && isMotion { relativeMoved?() }
          if stillOwns { lastMouseRelative = relative }
          if !relative && type == .mouseMoved && place != pointer { moved?() }
          pointer = place
        }
      }
    case "scroll":
      let at = point((op["x"] as? Double) ?? 0, (op["y"] as? Double) ?? 0)
      let dx = Int32(((op["dx"] as? Double) ?? 0).rounded()), dy = Int32(((op["dy"] as? Double) ?? 0).rounded())
      // A page's deltas are positive down and right; a wheel's, up and left.
      let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)
      event?.location = at
      let needMove = at != pointer
      let moveEvent = needMove ? CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: at, mouseButton: .left) : nil
      let accepted = coordinator.sendMouseEvent(fence: fence, updatesPointer: needMove) {
        // A wheel turns what is under the pointer: it goes there first.
        if let moveEvent { send(moveEvent, flags: flags) }
        send(event, flags: flags)
      }
      if accepted && needMove { pointer = at }
    case "key":
      guard let keycode = ScreenInput.parseKeycode(op["keycode"]) else { break }
      let down = (op["down"] as? Bool) ?? true
      let event = CGEvent(keyboardEventSource: source, virtualKey: keycode, keyDown: down)
      if down {
        coordinator.sendKeyDown(keycode: keycode, fence: fence, source: .direct, flags: flags) {
          send(event, flags: flags)
          return event != nil
        }
      } else {
        coordinator.sendKeyUp(keycode: keycode, fence: fence, flags: flags) { send(event, flags: $0) }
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
        guard coordinator.sendSyntheticKeyTap(keycode: 0, fence: fence, { send(down, flags: 0); send(up, flags: 0) }) else { break }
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
