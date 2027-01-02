// Active input desktop inspection and thread attachment (Default <-> Winlogon),
// shared by stillfail-screen (when running as LocalSystem in an interactive session)
// and stillfail-screen-svc.
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::RemoteDesktop::{
    WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW, WTSActive, WTSEnumerateSessionsW, WTSFreeMemory,
    WTSGetActiveConsoleSessionId,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_READOBJECTS, GetUserObjectInformationW, HDESK, OpenInputDesktop, SetThreadDesktop, UOI_NAME,
};

/// Returns the active interactive Windows session ID (active console when WTSActive, active WTS/RDP session when
/// console is disconnected/inactive, falling back to the console session if none are WTSActive).
pub fn active_interactive_session() -> Option<u32> {
    let console = unsafe { WTSGetActiveConsoleSessionId() };
    let mut list: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
    let mut count = 0u32;
    let mut sessions = Vec::new();
    unsafe {
        if WTSEnumerateSessionsW(Some(WTS_CURRENT_SERVER_HANDLE), 0, 1, &mut list, &mut count).is_ok() && !list.is_null() {
            let slice = std::slice::from_raw_parts(list, count as usize);
            for s in slice {
                sessions.push((s.SessionId, s.State == WTSActive));
            }
            WTSFreeMemory(list as *mut _);
        }
    }
    super::svc_proto::pick_interactive_session(console, &sessions)
}

pub fn desktop_name_of(desk: HDESK) -> Option<String> {
    let mut buf = [0u16; 128];
    let mut needed = 0u32;
    unsafe {
        GetUserObjectInformationW(
            HANDLE(desk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr() as *mut _),
            (buf.len() * 2) as u32,
            Some(&mut needed),
        )
        .ok()?;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..end]))
}

/// Reads the name of the session's active input desktop (e.g. "Default", "Winlogon").
pub fn active_desktop_name() -> Option<String> {
    unsafe {
        let desk = OpenInputDesktop(Default::default(), false, DESKTOP_READOBJECTS).ok()?;
        let name = desktop_name_of(desk);
        let _ = CloseDesktop(desk);
        name
    }
}

/// Whether the active input desktop is currently a secure desktop (e.g. Winlogon / UAC / lock screen).
#[allow(dead_code)]
pub fn is_input_desktop_secure() -> bool {
    active_desktop_name().is_some_and(|name| super::svc_proto::is_secure_desktop(&name))
}

/// Opens the active input desktop with desktop-switch/write/read rights and attaches the calling thread to it.
/// Note: the calling thread must not own any windows or hooks, or `SetThreadDesktop` will fail with ERROR_BUSY.
pub fn attach_input_desktop() -> Option<(HDESK, String)> {
    const DESKTOP_ALL_SPECIFIC: u32 = 0x01FF;
    const MAXIMUM_ALLOWED: u32 = 0x0200_0000;
    unsafe {
        let desk = OpenInputDesktop(
            Default::default(),
            false,
            windows::Win32::System::StationsAndDesktops::DESKTOP_ACCESS_FLAGS(DESKTOP_ALL_SPECIFIC),
        )
        .or_else(|_| {
            OpenInputDesktop(
                Default::default(),
                false,
                windows::Win32::System::StationsAndDesktops::DESKTOP_ACCESS_FLAGS(MAXIMUM_ALLOWED),
            )
        })
        .ok()?;
        let name = desktop_name_of(desk).unwrap_or_default();
        if SetThreadDesktop(desk).is_err() {
            let _ = CloseDesktop(desk);
            return None;
        }
        Some((desk, name))
    }
}

/// RAII wrapper for an `HDESK` handle.
pub struct DeskGuard(pub HDESK);

impl Drop for DeskGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseDesktop(self.0);
            }
        }
    }
}

/// Keeps the calling thread (which must own no windows/hooks) attached to the current active input desktop.
pub struct DesktopSwitch {
    desk: Option<HDESK>,
    name: String,
    last_check: Instant,
}

impl DesktopSwitch {
    pub fn new() -> Self {
        let mut s = Self { desk: None, name: String::new(), last_check: Instant::now() - Duration::from_secs(1) };
        s.sync(true);
        s
    }

    pub fn sync(&mut self, force: bool) {
        if !force && self.last_check.elapsed() < Duration::from_millis(25) {
            return;
        }
        self.last_check = Instant::now();
        let Some(now) = active_desktop_name() else {
            return;
        };
        if now.eq_ignore_ascii_case(&self.name) && self.desk.is_some() {
            return;
        }
        if let Some((new_desk, actual)) = attach_input_desktop() {
            if let Some(old) = self.desk.replace(new_desk) {
                unsafe {
                    let _ = CloseDesktop(old);
                }
            }
            self.name = actual;
        }
    }
}

impl Drop for DesktopSwitch {
    fn drop(&mut self) {
        if let Some(d) = self.desk.take() {
            unsafe {
                let _ = CloseDesktop(d);
            }
        }
    }
}
