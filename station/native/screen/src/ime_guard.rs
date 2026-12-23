// State machine that temporarily closes an active Windows IME around Unicode text injection.
//
// Some CJK TSF IMEs (such as WeType PC / wetype_tip.dll) intercept SendInput(KEYEVENTF_UNICODE)
// VK_PACKET events as VK_PROCESSKEY, dropping non-ASCII text and hijacking ASCII into composition.
// Closing the target window's IME via WM_IME_CONTROL lets Unicode events pass through intact.
// Because SendInput is queued asynchronously while SendMessageTimeoutW runs synchronously ahead of
// the input queue, restoring must wait DRAIN_MS after the last Unicode send.
use std::time::{Duration, Instant};

pub const WM_IME_CONTROL: u32 = 0x0283;
pub const IMC_GETOPENSTATUS: usize = 0x0005;
pub const IMC_SETOPENSTATUS: usize = 0x0006;

/// Minimum delay after the last Unicode SendInput before restoring IME so queued VK_PACKET events drain first.
pub const DRAIN_MS: u64 = 100;
/// Idle timeout after the last Unicode text event before automatically restoring the IME.
pub const IDLE_RESTORE_MS: u64 = 1500;

const MOD_CTRL_L: u8 = 1 << 0;
const MOD_CTRL_R: u8 = 1 << 1;
const MOD_ALT_L: u8 = 1 << 2;
const MOD_ALT_R: u8 = 1 << 3;
const MOD_META_L: u8 = 1 << 4;
const MOD_META_R: u8 = 1 << 5;

pub trait ImeOps {
    fn current_ime_wnd(&self) -> Option<usize>;
    fn is_open(&self, ime_wnd: usize) -> bool;
    fn set_open(&self, ime_wnd: usize, open: bool) -> bool;
    fn is_window(&self, ime_wnd: usize) -> bool;
    fn sleep(&self, dur: Duration);
}

/// Returns true for AT Set 1 scan codes of printable or CJK keys that should restore IME when typed physically.
pub fn is_printable_ime_key(scan: u16, ext: bool) -> bool {
    if ext || scan == 0 {
        return false;
    }
    matches!(
        scan,
        0x02..=0x0d
            | 0x10..=0x1b
            | 0x1e..=0x29
            | 0x2b..=0x35
            | 0x39
            | 0x56
            | 0x70
            | 0x73
            | 0x79
            | 0x7b
            | 0x7d
            | 0x7e
    )
}

fn modifier_bit(scan: u16, ext: bool) -> u8 {
    match (scan, ext) {
        (0x1d, false) => MOD_CTRL_L,
        (0x1d, true) => MOD_CTRL_R,
        (0x38, false) => MOD_ALT_L,
        (0x38, true) => MOD_ALT_R,
        (0x5b, true) => MOD_META_L,
        (0x5c, true) => MOD_META_R,
        _ => 0,
    }
}

pub struct ImeGuard<O: ImeOps> {
    ops: O,
    suspended: Option<usize>,
    last_unicode_at: Option<Instant>,
    held_mods: u8,
}

impl<O: ImeOps> ImeGuard<O> {
    pub fn new(ops: O) -> Self {
        Self { ops, suspended: None, last_unicode_at: None, held_mods: 0 }
    }

    /// Ensures the foreground window's IME is closed before sending KEYEVENTF_UNICODE input.
    /// Returns true when a window is suspended and the idle restore timer should be armed or refreshed.
    pub fn before_unicode_text(&mut self, now: Instant) -> bool {
        let cur = self.ops.current_ime_wnd();
        if let Some(prev) = self.suspended {
            if Some(prev) != cur {
                self.restore_now(now);
            }
        }
        let Some(wnd) = cur else {
            return false;
        };
        if self.suspended == Some(wnd) {
            if self.ops.is_open(wnd) {
                let _ = self.ops.set_open(wnd, false);
            }
            self.last_unicode_at = Some(now);
            return true;
        }
        if self.ops.is_open(wnd) && self.ops.set_open(wnd, false) {
            self.suspended = Some(wnd);
            self.last_unicode_at = Some(now);
            return true;
        }
        false
    }

    /// Records when Unicode events were submitted so drain and idle timers start after SendInput.
    pub fn mark_unicode_sent(&mut self, now: Instant) {
        if self.suspended.is_some() {
            self.last_unicode_at = Some(now);
        }
    }

    /// Tracks non-shift modifiers and restores a suspended IME before physical printable key presses.
    pub fn before_key(&mut self, scan: u16, ext: bool, down: bool, now: Instant) {
        let bit = modifier_bit(scan, ext);
        if bit != 0 {
            if down {
                self.held_mods |= bit;
            } else {
                self.held_mods &= !bit;
            }
        }
        if down && self.suspended.is_some() && self.held_mods == 0 && is_printable_ime_key(scan, ext) {
            self.restore_now(now);
        }
    }

    /// Restores the suspended IME once idle for IDLE_RESTORE_MS, or returns the remaining wait time.
    pub fn poll_idle(&mut self, now: Instant) -> Option<Duration> {
        if self.suspended.is_none() {
            return None;
        }
        let idle = Duration::from_millis(IDLE_RESTORE_MS);
        let since = self.last_unicode_at.map(|t| now.saturating_duration_since(t)).unwrap_or(idle);
        if since < idle {
            return Some(idle - since);
        }
        self.restore_now(now);
        None
    }

    /// Waits out any remaining drain window and restores the suspended IME if its window still exists.
    pub fn restore_now(&mut self, now: Instant) {
        let Some(wnd) = self.suspended.take() else {
            return;
        };
        let last = self.last_unicode_at.take();
        if !self.ops.is_window(wnd) {
            return;
        }
        if let Some(t) = last {
            let drain = Duration::from_millis(DRAIN_MS);
            let elapsed = now.saturating_duration_since(t);
            if elapsed < drain {
                self.ops.sleep(drain - elapsed);
            }
        }
        if self.ops.is_window(wnd) {
            let _ = self.ops.set_open(wnd, true);
        }
    }

    pub fn is_suspended(&self) -> bool {
        self.suspended.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::rc::Rc;

    #[derive(Default)]
    struct FakeState {
        current: Option<usize>,
        open: HashMap<usize, bool>,
        alive: HashMap<usize, bool>,
        fail_close: bool,
        set_calls: Vec<(usize, bool)>,
        sleeps: Vec<Duration>,
    }

    #[derive(Clone)]
    struct FakeImeOps(Rc<RefCell<FakeState>>);

    impl FakeImeOps {
        fn new(current: Option<usize>, windows: &[(usize, bool)]) -> (Self, Rc<RefCell<FakeState>>) {
            let mut st = FakeState { current, ..Default::default() };
            for &(wnd, is_open) in windows {
                st.open.insert(wnd, is_open);
                st.alive.insert(wnd, true);
            }
            let rc = Rc::new(RefCell::new(st));
            (Self(rc.clone()), rc)
        }
    }

    impl ImeOps for FakeImeOps {
        fn current_ime_wnd(&self) -> Option<usize> {
            self.0.borrow().current
        }

        fn is_open(&self, ime_wnd: usize) -> bool {
            *self.0.borrow().open.get(&ime_wnd).unwrap_or(&false)
        }

        fn set_open(&self, ime_wnd: usize, open: bool) -> bool {
            let mut st = self.0.borrow_mut();
            st.set_calls.push((ime_wnd, open));
            if !open && st.fail_close {
                return false;
            }
            st.open.insert(ime_wnd, open);
            true
        }

        fn is_window(&self, ime_wnd: usize) -> bool {
            *self.0.borrow().alive.get(&ime_wnd).unwrap_or(&false)
        }

        fn sleep(&self, dur: Duration) {
            self.0.borrow_mut().sleeps.push(dur);
        }
    }

    #[test]
    fn closes_once_and_reuses_suspended_state_for_burst() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();

        assert!(guard.before_unicode_text(t0));
        guard.mark_unicode_sent(t0 + Duration::from_millis(2));
        assert!(guard.is_suspended());
        assert!(guard.before_unicode_text(t0 + Duration::from_millis(20)));
        guard.mark_unicode_sent(t0 + Duration::from_millis(22));

        let s = st.borrow();
        assert_eq!(s.set_calls, vec![(10, false)]);
        assert_eq!(s.open.get(&10), Some(&false));
        assert!(s.sleeps.is_empty());
    }

    #[test]
    fn already_closed_ime_is_noop() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, false)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();

        assert!(!guard.before_unicode_text(t0));
        assert!(!guard.is_suspended());
        assert!(st.borrow().set_calls.is_empty());
        assert!(st.borrow().sleeps.is_empty());
    }

    #[test]
    fn reopened_ime_on_same_window_is_reclosed() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();

        assert!(guard.before_unicode_text(t0));
        st.borrow_mut().open.insert(10, true);
        assert!(guard.before_unicode_text(t0 + Duration::from_millis(50)));

        let s = st.borrow();
        assert_eq!(s.set_calls, vec![(10, false), (10, false)]);
        assert_eq!(s.open.get(&10), Some(&false));
    }

    #[test]
    fn switching_window_restores_old_and_handles_new() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true), (20, true), (30, false)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();

        assert!(guard.before_unicode_text(t0));
        guard.mark_unicode_sent(t0);

        // Switch to window 20 (open): old window 10 restored after DRAIN_MS, new window 20 closed.
        st.borrow_mut().current = Some(20);
        assert!(guard.before_unicode_text(t0 + Duration::from_millis(40)));
        assert!(guard.is_suspended());
        {
            let s = st.borrow();
            assert_eq!(s.set_calls, vec![(10, false), (10, true), (20, false)]);
            assert_eq!(s.sleeps, vec![Duration::from_millis(60)]);
            assert_eq!(s.open.get(&10), Some(&true));
            assert_eq!(s.open.get(&20), Some(&false));
        }

        // Switch to window 30 (already closed): old window 20 restored, suspended cleared.
        st.borrow_mut().current = Some(30);
        assert!(!guard.before_unicode_text(t0 + Duration::from_millis(200)));
        assert!(!guard.is_suspended());
        let s = st.borrow();
        assert_eq!(s.set_calls, vec![(10, false), (10, true), (20, false), (20, true)]);
        assert_eq!(s.sleeps, vec![Duration::from_millis(60)]);
        assert_eq!(s.open.get(&20), Some(&true));
        assert_eq!(s.open.get(&30), Some(&false));
    }

    #[test]
    fn control_navigation_shift_and_ctrl_shortcuts_do_not_restore() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();
        assert!(guard.before_unicode_text(t0));

        // Backspace, Enter, Tab, Escape, ArrowLeft (ext), ShiftLeft, F5
        for &(scan, ext) in &[(0x0e, false), (0x1c, false), (0x0f, false), (0x01, false), (0x4b, true), (0x2a, false), (0x3f, false)] {
            guard.before_key(scan, ext, true, t0 + Duration::from_millis(10));
            guard.before_key(scan, ext, false, t0 + Duration::from_millis(15));
        }
        // Ctrl+C
        guard.before_key(0x1d, false, true, t0 + Duration::from_millis(20));
        guard.before_key(0x2e, false, true, t0 + Duration::from_millis(25));
        guard.before_key(0x2e, false, false, t0 + Duration::from_millis(30));

        assert!(guard.is_suspended());
        assert_eq!(st.borrow().set_calls, vec![(10, false)]);
    }

    #[test]
    fn printable_key_restores_respecting_drain_window() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();

        assert!(guard.before_unicode_text(t0));
        guard.mark_unicode_sent(t0 + Duration::from_millis(10));
        // KeyA pressed 30ms after mark_unicode_sent -> sleeps remaining 70ms.
        guard.before_key(0x1e, false, true, t0 + Duration::from_millis(40));
        assert!(!guard.is_suspended());
        assert_eq!(st.borrow().set_calls, vec![(10, false), (10, true)]);
        assert_eq!(st.borrow().sleeps, vec![Duration::from_millis(70)]);

        // Second cycle: KeyA pressed after DRAIN_MS elapsed -> no sleep.
        assert!(guard.before_unicode_text(t0 + Duration::from_millis(200)));
        guard.mark_unicode_sent(t0 + Duration::from_millis(200));
        guard.before_key(0x1e, false, true, t0 + Duration::from_millis(350));
        assert!(!guard.is_suspended());
        assert_eq!(st.borrow().set_calls, vec![(10, false), (10, true), (10, false), (10, true)]);
        assert_eq!(st.borrow().sleeps, vec![Duration::from_millis(70)]);
    }

    #[test]
    fn releasing_ctrl_allows_subsequent_printable_key_to_restore() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();
        assert!(guard.before_unicode_text(t0));

        guard.before_key(0x1d, false, true, t0 + Duration::from_millis(10));
        guard.before_key(0x1e, false, true, t0 + Duration::from_millis(15));
        guard.before_key(0x1e, false, false, t0 + Duration::from_millis(20));
        assert!(guard.is_suspended());

        guard.before_key(0x1d, false, false, t0 + Duration::from_millis(25));
        guard.before_key(0x1e, false, true, t0 + Duration::from_millis(150));
        assert!(!guard.is_suspended());
        assert_eq!(st.borrow().set_calls, vec![(10, false), (10, true)]);
    }

    #[test]
    fn poll_idle_waits_then_restores_without_sleep() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();

        assert_eq!(guard.poll_idle(t0), None);
        assert!(guard.before_unicode_text(t0));
        guard.mark_unicode_sent(t0 + Duration::from_millis(100));

        assert_eq!(guard.poll_idle(t0 + Duration::from_millis(600)), Some(Duration::from_millis(1000)));
        assert!(guard.is_suspended());

        assert_eq!(guard.poll_idle(t0 + Duration::from_millis(1600)), None);
        assert!(!guard.is_suspended());
        let s = st.borrow();
        assert_eq!(s.set_calls, vec![(10, false), (10, true)]);
        assert!(s.sleeps.is_empty());
    }

    #[test]
    fn restore_skips_destroyed_window() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true)]);
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();

        assert!(guard.before_unicode_text(t0));
        st.borrow_mut().alive.insert(10, false);
        guard.restore_now(t0 + Duration::from_millis(5));

        assert!(!guard.is_suspended());
        let s = st.borrow();
        assert_eq!(s.set_calls, vec![(10, false)]);
        assert!(s.sleeps.is_empty());
    }

    #[test]
    fn failed_close_does_not_mark_suspended() {
        let (ops, st) = FakeImeOps::new(Some(10), &[(10, true)]);
        st.borrow_mut().fail_close = true;
        let mut guard = ImeGuard::new(ops);
        let t0 = Instant::now();

        assert!(!guard.before_unicode_text(t0));
        assert!(!guard.is_suspended());
        assert_eq!(st.borrow().set_calls, vec![(10, false)]);
    }
}
