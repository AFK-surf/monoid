// A person's input, posted with SendInput (station/src/screens/win-input.ts says what each op is): the pointer at its
// place on the main display (in the virtual desktop's absolute units), wheels in their own units, keys by their scan
// code (where they are on the keyboard, whatever its layout) or virtual key, text as Unicode.
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::Value;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{
    GUITHREADINFO, GetForegroundWindow, GetGUIThreadInfo, GetSystemMetrics, GetWindowThreadProcessId, IsWindow,
    SMTO_ABORTIFHUNG, SMTO_BLOCK, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    SendMessageTimeoutW,
};
use windows::core::{s, w};

use super::display::main_display;
use super::ime_guard::{IMC_GETOPENSTATUS, IMC_SETOPENSTATUS, ImeGuard, ImeOps, WM_IME_CONTROL};
use super::mouse::{Carry, absolute};

fn imm_get_default_ime_wnd(hwnd: HWND) -> HWND {
    static FUNC: OnceLock<Option<unsafe extern "system" fn(HWND) -> HWND>> = OnceLock::new();
    let f = *FUNC.get_or_init(|| unsafe {
        let module = LoadLibraryW(w!("imm32.dll")).ok()?;
        let proc = GetProcAddress(module, s!("ImmGetDefaultIMEWnd"))?;
        Some(std::mem::transmute(proc))
    });
    match f {
        Some(func) => unsafe { func(hwnd) },
        None => HWND::default(),
    }
}

struct WinImeOps;

impl ImeOps for WinImeOps {
    fn current_ime_wnd(&self) -> Option<usize> {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.0.is_null() {
                return None;
            }
            let tid = GetWindowThreadProcessId(fg, None);
            let mut ime = HWND::default();
            if tid != 0 {
                let mut gti = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
                if GetGUIThreadInfo(tid, &mut gti).is_ok() && !gti.hwndFocus.0.is_null() {
                    ime = imm_get_default_ime_wnd(gti.hwndFocus);
                }
            }
            if ime.0.is_null() {
                ime = imm_get_default_ime_wnd(fg);
            }
            (!ime.0.is_null()).then_some(ime.0 as usize)
        }
    }

    fn is_window(&self, ime_wnd: usize) -> bool {
        unsafe { IsWindow(Some(HWND(ime_wnd as *mut _))).as_bool() }
    }

    fn is_open(&self, ime_wnd: usize) -> bool {
        let mut res = 0usize;
        let ok = unsafe {
            SendMessageTimeoutW(
                HWND(ime_wnd as *mut _),
                WM_IME_CONTROL,
                WPARAM(IMC_GETOPENSTATUS),
                LPARAM(0),
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                50,
                Some(&mut res),
            )
        }
        .0 != 0;
        ok && res != 0
    }

    fn set_open(&self, ime_wnd: usize, open: bool) -> bool {
        let mut res = 0usize;
        unsafe {
            SendMessageTimeoutW(
                HWND(ime_wnd as *mut _),
                WM_IME_CONTROL,
                WPARAM(IMC_SETOPENSTATUS),
                LPARAM(if open { 1 } else { 0 }),
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                50,
                Some(&mut res),
            )
        }
        .0 != 0
    }

    fn sleep(&self, dur: Duration) {
        std::thread::sleep(dur);
    }
}

struct ImeShared {
    guard: ImeGuard<WinImeOps>,
    shutdown: bool,
}

struct WinImeController {
    shared: Arc<(Mutex<ImeShared>, Condvar)>,
    idle_thread: Option<JoinHandle<()>>,
}

impl WinImeController {
    fn new() -> Self {
        Self {
            shared: Arc::new((Mutex::new(ImeShared { guard: ImeGuard::new(WinImeOps), shutdown: false }), Condvar::new())),
            idle_thread: None,
        }
    }

    fn ensure_thread(&mut self) {
        if self.idle_thread.is_some() {
            return;
        }
        let shared = self.shared.clone();
        self.idle_thread = std::thread::Builder::new()
            .name("ime-restore".into())
            .spawn(move || {
                let (lock, cvar) = &*shared;
                let mut st = lock.lock().unwrap();
                while !st.shutdown {
                    match st.guard.poll_idle(Instant::now()) {
                        Some(wait) => {
                            let (next, _) = cvar.wait_timeout(st, wait).unwrap();
                            st = next;
                        }
                        None => {
                            st = cvar.wait(st).unwrap();
                        }
                    }
                }
            })
            .ok();
    }

    fn before_unicode_text(&mut self) {
        let armed = {
            let (lock, cvar) = &*self.shared;
            let mut st = lock.lock().unwrap();
            let armed = st.guard.before_unicode_text(Instant::now());
            if armed {
                cvar.notify_all();
            }
            armed
        };
        if armed {
            self.ensure_thread();
        }
    }

    fn after_unicode_text(&mut self) {
        let (lock, cvar) = &*self.shared;
        let mut st = lock.lock().unwrap();
        st.guard.mark_unicode_sent(Instant::now());
        if st.guard.is_suspended() {
            cvar.notify_all();
        }
    }

    fn before_key(&mut self, scan: u16, ext: bool, down: bool) {
        let (lock, _) = &*self.shared;
        let mut st = lock.lock().unwrap();
        st.guard.before_key(scan, ext, down, Instant::now());
    }
}

impl Drop for WinImeController {
    fn drop(&mut self) {
        {
            let (lock, cvar) = &*self.shared;
            let mut st = lock.lock().unwrap();
            st.shutdown = true;
            st.guard.restore_now(Instant::now());
            cvar.notify_all();
        }
        if let Some(t) = self.idle_thread.take() {
            let _ = t.join();
        }
    }
}

pub struct Input {
    /// Where the pointer was put last, in the virtual desktop's units.
    pointer: Option<(i32, i32)>,
    /// What of a pixel the relative moves left over, each axis.
    carry: (Carry, Carry),
    /// Temporarily suspends active CJK IMEs during Unicode text injection.
    ime: WinImeController,
}

fn send(inputs: &[INPUT]) {
    if !inputs.is_empty() {
        unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    }
}

fn mouse(dx: i32, dy: i32, data: i32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
}

fn key(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
}

/// A key down or up: by its scan code where it has one (`ext`: an E0 key), else its virtual key.
fn press(vk: u16, scan: u16, ext: bool, down: bool) -> INPUT {
    let up = if down { KEYBD_EVENT_FLAGS(0) } else { KEYEVENTF_KEYUP };
    if scan != 0 {
        key(0, scan, KEYEVENTF_SCANCODE | up | if ext { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) })
    } else {
        key(vk, 0, up)
    }
}

impl Input {
    pub fn new() -> Input {
        Input { pointer: None, carry: (Carry::default(), Carry::default()), ime: WinImeController::new() }
    }

    /// 0..1 of the main display → the virtual desktop's absolute units (0..65535 over all displays), the least that
    /// lands on the pixel it is in (mouse.rs `absolute`).
    fn place(x: f64, y: f64) -> (i32, i32) {
        let display = main_display().1;
        let (w, h) = ((display.right - display.left) as f64, (display.bottom - display.top) as f64);
        let px = display.left as f64 + x.clamp(0.0, 1.0) * (w - 1.0).max(0.0);
        let py = display.top as f64 + y.clamp(0.0, 1.0) * (h - 1.0).max(0.0);
        let (vx, vy, vw, vh) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)) };
        (absolute(px, vx, vw), absolute(py, vy, vh))
    }

    fn moved(&mut self, x: f64, y: f64) -> INPUT {
        let at = Input::place(x, y);
        self.pointer = Some(at);
        mouse(at.0, at.1, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)
    }

    pub fn post(&mut self, op: &Value) {
        let num = |k: &str| op[k].as_f64().unwrap_or(0.0);
        match op["op"].as_str() {
            // An app holds the pointer (`relative`): only how far it moved, as a mouse's own move (never
            // MOUSEEVENTF_MOVE_NOCOALESCE: one game's camera turned upside down with it).
            Some("mouse") if op["relative"].as_bool() == Some(true) && op["type"].as_str() == Some("move") => {
                let (dx, dy) = (self.carry.0.take(num("dx")), self.carry.1.take(num("dy")));
                if dx != 0 || dy != 0 {
                    send(&[mouse(dx, dy, 0, MOUSEEVENTF_MOVE)]);
                }
            }
            Some("mouse") => {
                // (a press with `relative`: where the pointer is, never put back at x, y under a game's crosshair)
                let mut inputs = if op["relative"].as_bool() == Some(true) { Vec::new() } else { vec![self.moved(num("x"), num("y"))] };
                let button = op["button"].as_u64().unwrap_or(0);
                let (down, up) = match button {
                    1 => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
                    2 => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
                    _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
                };
                match op["type"].as_str() {
                    Some("down") => inputs.push(mouse(0, 0, 0, down)),
                    Some("up") => inputs.push(mouse(0, 0, 0, up)),
                    _ => {}
                }
                send(&inputs);
            }
            Some("wheel") => {
                let at = Input::place(num("x"), num("y"));
                let mut inputs = Vec::new();
                // A wheel turns what is under the pointer: it goes there first.
                if self.pointer != Some(at) {
                    inputs.push(self.moved(num("x"), num("y")));
                }
                let (dx, dy) = (num("dx") as i32, num("dy") as i32);
                if dy != 0 {
                    inputs.push(mouse(0, 0, dy, MOUSEEVENTF_WHEEL));
                }
                if dx != 0 {
                    inputs.push(mouse(0, 0, dx, MOUSEEVENTF_HWHEEL));
                }
                send(&inputs);
            }
            Some("key") => {
                let (vk, scan) = (op["vk"].as_u64().unwrap_or(0) as u16, op["scan"].as_u64().unwrap_or(0) as u16);
                let (ext, down) = (op["ext"].as_bool().unwrap_or(false), op["down"].as_bool().unwrap_or(true));
                self.ime.before_key(scan, ext, down);
                send(&[press(vk, scan, ext, down)]);
            }
            Some("text") => self.text(op["text"].as_str().unwrap_or("")),
            Some("paste") => self.paste(),
            Some("nudge") => self.nudge(),
            Some("sas") => send_sas(),
            _ => {}
        }
    }

    /// Text as typed: each UTF-16 unit as a Unicode key (a surrogate pair is two, as Windows takes it), a newline as
    /// Enter, a tab as Tab.
    pub fn text(&mut self, text: &str) {
        let mut inputs = Vec::new();
        let mut has_unicode = false;
        for c in text.chars() {
            match c {
                '\r' => {}
                '\n' => inputs.extend([key(VK_RETURN.0, 0, KEYBD_EVENT_FLAGS(0)), key(VK_RETURN.0, 0, KEYEVENTF_KEYUP)]),
                '\t' => inputs.extend([key(VK_TAB.0, 0, KEYBD_EVENT_FLAGS(0)), key(VK_TAB.0, 0, KEYEVENTF_KEYUP)]),
                c => {
                    has_unicode = true;
                    let mut units = [0u16; 2];
                    for &unit in c.encode_utf16(&mut units).iter() {
                        inputs.extend([key(0, unit, KEYEVENTF_UNICODE), key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)]);
                    }
                }
            }
        }
        if inputs.is_empty() {
            return;
        }
        if has_unicode {
            self.ime.before_unicode_text();
        }
        send(&inputs);
        if has_unicode {
            self.ime.after_unicode_text();
        }
    }

    /// Ctrl+V where the focus is (what the viewer set on the clipboard, pasted).
    pub fn paste(&mut self) {
        send(&[press(0, 0x1d, false, true), press(0, 0x2f, false, true), press(0, 0x2f, false, false), press(0, 0x1d, false, false)]);
    }

    /// The display woken (as a person moving the mouse does): one that went to sleep is captured black.
    pub fn nudge(&mut self) {
        send(&[mouse(0, 0, 0, MOUSEEVENTF_MOVE)]);
    }
}

/// Triggers Ctrl+Alt+Del (Secure Attention Sequence) via sas.dll when called from a SYSTEM service/worker.
pub fn send_sas() {
    unsafe {
        if let Ok(module) = LoadLibraryW(w!("sas.dll")) {
            if let Some(proc) = GetProcAddress(module, s!("SendSAS")) {
                let func: extern "system" fn(i32) = std::mem::transmute(proc);
                func(0); // FALSE = as service
            }
        }
    }
}
