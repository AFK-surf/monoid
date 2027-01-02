// Session 0 -> active interactive session trampoline and LocalSystem identity helpers.
//
// When stillfail-station runs as NT AUTHORITY\SYSTEM in Session 0 (unattended Windows VM / Task Scheduler / service),
// stillfail-screen.exe inherits Session 0 where WinSta0\Default, DWM, DisplayConfig, SendInput, and GetCursorInfo
// cannot reach the interactive desktop.
//
// Re-entry uses two mechanisms in order:
//   1. Direct `CreateProcessAsUserW` into the active interactive session (fast path when not inside a non-breakaway
//      Session 0 Job Object, e.g. when the station runs as a Windows service).
//   2. LocalSystem-only `KIND_EXEC` trampoline over `StillfailScreenService` (`stillfail-screen-svc.exe --worker`,
//      which runs outside Task Scheduler / runner Job Objects in the active interactive session). When running as
//      LocalSystem and the service is absent or predates `KIND_EXEC`, `stillfail-screen-svc.exe install` is invoked
//      automatically under a named mutex (preserving any existing `AllowedUserSid`).

#[cfg(windows)]
use std::io::{Read, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use std::process::Command;
#[cfg(windows)]
use std::sync::Arc;
#[cfg(windows)]
use std::time::{Duration, Instant};

#[cfg(windows)]
use serde_json::{Value, json};
#[cfg(windows)]
use windows::Win32::Foundation::{
    CloseHandle, ERROR_SERVICE_DOES_NOT_EXIST, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, LUID,
    SetHandleInformation, WAIT_ABANDONED, WAIT_OBJECT_0,
};
#[cfg(windows)]
use windows::Win32::Security::{
    AdjustTokenPrivileges, DuplicateTokenEx, GetTokenInformation, IsWellKnownSid, LUID_AND_ATTRIBUTES,
    LookupPrivilegeValueW, SE_PRIVILEGE_ENABLED, SecurityImpersonation, SetTokenInformation, TOKEN_ADJUST_DEFAULT,
    TOKEN_ADJUST_PRIVILEGES, TOKEN_ADJUST_SESSIONID, TOKEN_ALL_ACCESS, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE,
    TOKEN_PRIVILEGES, TOKEN_QUERY, TOKEN_USER, TokenPrimary, TokenSessionId, TokenUser, WinLocalSystemSid,
};
#[cfg(windows)]
use windows::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
#[cfg(windows)]
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock, GetCommandLineW};
#[cfg(windows)]
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject,
};
#[cfg(windows)]
use windows::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ, RegCloseKey, RegGetValueW, RegOpenKeyExW,
};
#[cfg(windows)]
use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSQueryUserToken};
#[cfg(windows)]
use windows::Win32::System::Services::{
    CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO,
    SERVICE_QUERY_STATUS, SERVICE_STATUS_PROCESS, SERVICE_STOPPED,
};
#[cfg(windows)]
use windows::Win32::System::Threading::{
    CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateMutexW,
    CreateProcessAsUserW, GetCurrentProcess, GetCurrentProcessId, GetExitCodeProcess, INFINITE, NORMAL_PRIORITY_CLASS,
    OpenProcessToken, PROCESS_INFORMATION, ReleaseMutex, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOW,
    TerminateProcess, WaitForSingleObject,
};
#[cfg(windows)]
use windows::core::{BOOL, HSTRING, PWSTR};

#[cfg(windows)]
use super::desktop::active_interactive_session;
#[cfg(windows)]
use super::svc_pipe::{self, PipeHandle, PipeReader, PipeWriter};
#[cfg(windows)]
use super::svc_proto::{
    self, INSTALL_EXE, KIND_EXEC, KIND_EXEC_ERR, KIND_EXEC_EXIT, KIND_EXEC_IN, KIND_EXEC_OUT, KIND_HELLO,
    MAX_CONTROL_BYTES, MAX_MSG_BYTES, PIPE_NAME, PROTO_VERSION, REG_SUBKEY, REG_USER_SID, SERVICE_NAME,
};

#[cfg(windows)]
const IN_SESSION_ENV: &str = "STILLFAIL_SCREEN_IN_SESSION";
#[cfg(windows)]
const NO_AUTO_SVC_ENV: &str = "STILLFAIL_SCREEN_NO_AUTO_SVC";
#[cfg(windows)]
const INSTALL_MUTEX_NAME: &str = r"Global\StillfailScreenServiceInstall";

#[cfg(windows)]
pub fn current_session_id() -> Option<u32> {
    let mut sid = 0u32;
    unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut sid).ok()? };
    Some(sid)
}

#[cfg(windows)]
pub fn is_local_system() -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        let mut buf = vec![0u8; needed.max(64) as usize];
        let ok = GetTokenInformation(token, TokenUser, Some(buf.as_mut_ptr() as *mut _), buf.len() as u32, &mut needed).is_ok();
        let _ = CloseHandle(token);
        if !ok {
            return false;
        }
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        IsWellKnownSid(user.User.Sid, WinLocalSystemSid).as_bool()
    }
}

#[cfg(windows)]
fn enable_privileges(token: HANDLE) {
    for name in ["SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege", "SeTcbPrivilege"] {
        unsafe {
            let mut luid = LUID::default();
            if LookupPrivilegeValueW(None, &HSTRING::from(name), &mut luid).is_ok() {
                let tp = TOKEN_PRIVILEGES {
                    PrivilegeCount: 1,
                    Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_ENABLED }],
                };
                let _ = AdjustTokenPrivileges(token, false, Some(&tp), 0, None, None);
            }
        }
    }
}

#[cfg(windows)]
fn emit_session_error(subcommand: Option<&str>, message: &str) -> ! {
    match subcommand {
        Some("status") => {
            println!("{}", json!({ "ok": true, "display": { "id": 0, "width": 0, "height": 0 }, "capture": false, "error": message }));
            std::process::exit(0);
        }
        Some("scale") | Some("resolution") => {
            println!("{}", json!({ "error": message }));
            std::process::exit(0);
        }
        Some("view") => {
            let out = super::Out::new();
            out.json(1, json!({ "error": message, "code": "display" }));
            out.json(4, json!({ "stopped": message }));
            std::process::exit(0);
        }
        _ => {
            eprintln!("{message}");
            std::process::exit(1);
        }
    }
}

#[cfg(windows)]
fn make_kill_on_close_job() -> Option<HANDLE> {
    unsafe {
        let job = CreateJobObjectW(None, None).ok()?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .is_err()
        {
            let _ = CloseHandle(job);
            return None;
        }
        Some(job)
    }
}

#[cfg(windows)]
fn ensure_inheritable(handle: HANDLE) {
    if !handle.is_invalid() && handle != INVALID_HANDLE_VALUE {
        unsafe {
            let _ = SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT);
        }
    }
}

#[cfg(windows)]
fn read_existing_allowed_user_sid() -> Option<String> {
    unsafe {
        let mut key = HKEY::default();
        if RegOpenKeyExW(HKEY_LOCAL_MACHINE, &HSTRING::from(REG_SUBKEY), Some(0), KEY_READ, &mut key).is_err() {
            return None;
        }
        let mut bytes = 0u32;
        let ok = RegGetValueW(key, None, &HSTRING::from(REG_USER_SID), RRF_RT_REG_SZ, None, None, Some(&mut bytes)).is_ok()
            && bytes >= 2;
        let mut out = None;
        if ok {
            let mut buf = vec![0u16; (bytes as usize + 1) / 2];
            if RegGetValueW(
                key,
                None,
                &HSTRING::from(REG_USER_SID),
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut _),
                Some(&mut bytes),
            )
            .is_ok()
            {
                let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
                let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
                if svc_proto::is_valid_sid(&s) {
                    out = Some(s);
                }
            }
        }
        let _ = RegCloseKey(key);
        out
    }
}

#[cfg(windows)]
struct MutexGuard {
    handle: HANDLE,
    owned: bool,
}

#[cfg(windows)]
impl MutexGuard {
    fn lock(name: &str, timeout_ms: u32) -> Option<Self> {
        let handle = unsafe { CreateMutexW(None, false, &HSTRING::from(name)) }.ok()?;
        let wait = unsafe { WaitForSingleObject(handle, timeout_ms) };
        let owned = wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED;
        if !owned {
            unsafe {
                let _ = CloseHandle(handle);
            }
            return None;
        }
        Some(Self { handle, owned })
    }
}

#[cfg(windows)]
impl Drop for MutexGuard {
    fn drop(&mut self) {
        unsafe {
            if self.owned {
                let _ = ReleaseMutex(self.handle);
            }
            let _ = CloseHandle(self.handle);
        }
    }
}

#[cfg(windows)]
enum ExecPipeErr {
    /// Service responded `ok: true` to HELLO, but is an older build without `KIND_EXEC`.
    NeedsUpgrade(String),
    /// Pipe connect or handshake I/O failure (service absent, stopped, busy, or worker restarting).
    ConnectFailed(String),
}

#[cfg(windows)]
impl ExecPipeErr {
    fn into_message(self) -> String {
        match self {
            Self::NeedsUpgrade(s) | Self::ConnectFailed(s) => s,
        }
    }
}

#[cfg(windows)]
enum ServiceInstallState {
    NotInstalled,
    Stopped,
    Active,
    Unknown,
}

#[cfg(windows)]
fn query_service_install_state() -> ServiceInstallState {
    unsafe {
        let Ok(scm) = OpenSCManagerW(None, None, SC_MANAGER_CONNECT) else {
            return ServiceInstallState::Unknown;
        };
        let state = match OpenServiceW(scm, &HSTRING::from(SERVICE_NAME), SERVICE_QUERY_STATUS) {
            Ok(svc) => {
                let mut status = SERVICE_STATUS_PROCESS::default();
                let mut needed = 0u32;
                let bytes = std::slice::from_raw_parts_mut(
                    &mut status as *mut _ as *mut u8,
                    std::mem::size_of::<SERVICE_STATUS_PROCESS>(),
                );
                let st = if QueryServiceStatusEx(svc, SC_STATUS_PROCESS_INFO, Some(bytes), &mut needed).is_ok() {
                    if status.dwCurrentState == SERVICE_STOPPED {
                        ServiceInstallState::Stopped
                    } else {
                        ServiceInstallState::Active
                    }
                } else {
                    ServiceInstallState::Unknown
                };
                let _ = CloseServiceHandle(svc);
                st
            }
            Err(e) if (e.code().0 as u32 & 0xFFFF) == ERROR_SERVICE_DOES_NOT_EXIST.0 => {
                ServiceInstallState::NotInstalled
            }
            Err(_) => ServiceInstallState::Unknown,
        };
        let _ = CloseServiceHandle(scm);
        state
    }
}

#[cfg(windows)]
fn connect_exec_pipe() -> Result<(Arc<PipeHandle>, PipeReader, PipeWriter), ExecPipeErr> {
    let handle = svc_pipe::connect(PIPE_NAME).map_err(|e| ExecPipeErr::ConnectFailed(format!("pipe connect: {e}")))?;
    let (mut reader, mut writer) =
        svc_pipe::split(handle.clone()).map_err(|e| ExecPipeErr::ConnectFailed(format!("pipe split: {e}")))?;
    let hello = json!({
        "version": PROTO_VERSION,
        "exec": true,
        "input": false,
        "capture": false,
    });
    svc_proto::write_json(&mut writer, KIND_HELLO, &hello)
        .map_err(|e| ExecPipeErr::ConnectFailed(format!("pipe hello write: {e}")))?;
    let Some((KIND_HELLO, payload)) = svc_proto::read_msg(&mut reader, MAX_CONTROL_BYTES)
        .map_err(|e| ExecPipeErr::ConnectFailed(format!("pipe hello read: {e}")))?
    else {
        return Err(ExecPipeErr::ConnectFailed("service closed pipe during handshake".to_string()));
    };
    let ack: Value =
        serde_json::from_slice(&payload).map_err(|e| ExecPipeErr::ConnectFailed(format!("pipe hello json: {e}")))?;
    if ack["ok"].as_bool() != Some(true) {
        let msg = ack["error"].as_str().unwrap_or("service rejected exec handshake");
        return Err(ExecPipeErr::ConnectFailed(msg.to_string()));
    }
    if ack["exec"].as_bool() != Some(true) {
        return Err(ExecPipeErr::NeedsUpgrade(
            "installed StillfailScreenService does not support Session 0 exec trampoline".to_string(),
        ));
    }
    Ok((handle, reader, writer))
}

#[cfg(windows)]
fn install_and_connect_exec_pipe(first_err: String) -> Result<(Arc<PipeHandle>, PipeReader, PipeWriter), String> {
    let sibling = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join(INSTALL_EXE)))
        .filter(|p| p.is_file())
        .ok_or_else(|| format!("{first_err}; {INSTALL_EXE} not found beside stillfail-screen.exe"))?;
    let sid = read_existing_allowed_user_sid().unwrap_or_else(|| "S-1-5-18".to_string());
    let out = Command::new(&sibling)
        .args(["install", "--user-sid", &sid])
        .creation_flags(CREATE_NO_WINDOW.0)
        .output()
        .map_err(|e| format!("failed to run {}: {e}", sibling.display()))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stdout.is_empty() { stdout } else { stderr };
        return Err(format!("StillfailScreenService auto-install failed: {detail}"));
    }
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut last_err = first_err;
    while Instant::now() < deadline {
        match connect_exec_pipe() {
            Ok(conn) => return Ok(conn),
            Err(e) => {
                last_err = e.into_message();
                std::thread::sleep(Duration::from_millis(150));
            }
        }
    }
    Err(format!("StillfailScreenService started but worker pipe did not come ready: {last_err}"))
}

#[cfg(windows)]
fn ensure_service_exec_pipe() -> Result<(Arc<PipeHandle>, PipeReader, PipeWriter), String> {
    let first_err = match connect_exec_pipe() {
        Ok(conn) => return Ok(conn),
        Err(e) => e,
    };
    if std::env::var_os(NO_AUTO_SVC_ENV).is_some() || !is_local_system() {
        return Err(first_err.into_message());
    }
    let Some(_guard) = MutexGuard::lock(INSTALL_MUTEX_NAME, 15_000) else {
        // Never run concurrent `install` without holding the mutex; retry connecting once and surface the error.
        return connect_exec_pipe().map_err(|e| format!("timed out waiting for StillfailScreenService install mutex: {}", e.into_message()));
    };
    let retry_err = match connect_exec_pipe() {
        Ok(conn) => return Ok(conn),
        Err(e) => e,
    };

    // Only install/reinstall when the service is absent, stopped (no active views to disrupt), or explicitly an older
    // build without `KIND_EXEC`. Never stop/reinstall a running service on a transient pipe/handshake failure (e.g.
    // concurrent PIPE_BUSY or worker session switch), as `install` stops the service and kills all active views.
    match retry_err {
        ExecPipeErr::NeedsUpgrade(msg) => install_and_connect_exec_pipe(msg),
        ExecPipeErr::ConnectFailed(mut last_err) => match query_service_install_state() {
            ServiceInstallState::NotInstalled | ServiceInstallState::Stopped => {
                install_and_connect_exec_pipe(last_err)
            }
            ServiceInstallState::Active | ServiceInstallState::Unknown => {
                let deadline = Instant::now() + Duration::from_secs(4);
                while Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(150));
                    match connect_exec_pipe() {
                        Ok(conn) => return Ok(conn),
                        Err(ExecPipeErr::NeedsUpgrade(msg)) => return install_and_connect_exec_pipe(msg),
                        Err(ExecPipeErr::ConnectFailed(e)) => last_err = e,
                    }
                }
                Err(format!("StillfailScreenService is running but worker pipe is unavailable: {last_err}"))
            }
        },
    }
}

#[cfg(windows)]
fn relaunch_via_service(is_view: bool) -> Result<i32, String> {
    let (_handle, mut reader, mut writer) = ensure_service_exec_pipe()?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let req = json!({ "args": args });
    svc_proto::write_json(&mut writer, KIND_EXEC, &req).map_err(|e| format!("exec request failed: {e}"))?;

    let _in_thread = std::thread::Builder::new().name("session-exec-in".into()).spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => {
                    let _ = svc_proto::write_msg(&mut writer, KIND_EXEC_IN, &[]);
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    let _ = svc_proto::write_msg(&mut writer, KIND_EXEC_IN, &[]);
                    break;
                }
                Ok(n) => {
                    if svc_proto::write_msg(&mut writer, KIND_EXEC_IN, &buf[..n]).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let mut stdout = std::io::stdout().lock();
    let mut stderr = std::io::stderr().lock();
    loop {
        match svc_proto::read_msg(&mut reader, MAX_MSG_BYTES) {
            Ok(Some((KIND_EXEC_OUT, data))) => {
                if stdout.write_all(&data).is_err() || stdout.flush().is_err() {
                    return Ok(0);
                }
            }
            Ok(Some((KIND_EXEC_ERR, data))) => {
                let _ = stderr.write_all(&data);
                let _ = stderr.flush();
            }
            Ok(Some((KIND_EXEC_EXIT, data))) => {
                let code = serde_json::from_slice::<Value>(&data)
                    .ok()
                    .and_then(|v| v["code"].as_i64())
                    .unwrap_or(0) as i32;
                return Ok(code);
            }
            Ok(Some(_)) => {}
            Ok(None) => return Ok(if is_view { 0 } else { 1 }),
            Err(_) => return Ok(if is_view { 0 } else { 1 }),
        }
    }
}

#[cfg(windows)]
fn try_direct_relaunch(target_session: u32, is_view: bool) -> Result<i32, String> {
    unsafe {
        let mut self_tok = HANDLE::default();
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_PRIVILEGES | TOKEN_ADJUST_SESSIONID | TOKEN_ASSIGN_PRIMARY,
            &mut self_tok,
        )
        .map_err(|e| format!("Session 0 OpenProcessToken failed: {e}"))?;
        enable_privileges(self_tok);
        let mut primary = HANDLE::default();
        let dup = DuplicateTokenEx(self_tok, TOKEN_ALL_ACCESS, None, SecurityImpersonation, TokenPrimary, &mut primary);
        let _ = CloseHandle(self_tok);
        dup.map_err(|e| format!("Session 0 DuplicateTokenEx failed: {e}"))?;
        if let Err(e) = SetTokenInformation(
            primary,
            TokenSessionId,
            &target_session as *const u32 as *const _,
            std::mem::size_of::<u32>() as u32,
        ) {
            let _ = CloseHandle(primary);
            return Err(format!("cannot enter interactive session {target_session}: {e}"));
        }

        let h_in = GetStdHandle(STD_INPUT_HANDLE).unwrap_or(HANDLE::default());
        let h_out = GetStdHandle(STD_OUTPUT_HANDLE).unwrap_or(HANDLE::default());
        let h_err = GetStdHandle(STD_ERROR_HANDLE).unwrap_or(HANDLE::default());
        ensure_inheritable(h_in);
        ensure_inheritable(h_out);
        ensure_inheritable(h_err);

        let cmd_ptr = GetCommandLineW();
        let mut cmd_template = Vec::new();
        if !cmd_ptr.0.is_null() {
            let mut p = cmd_ptr.0;
            while *p != 0 {
                cmd_template.push(*p);
                p = p.add(1);
            }
        }
        cmd_template.push(0);
        let mut desktop_w: Vec<u16> = "winsta0\\default".encode_utf16().chain(std::iter::once(0)).collect();

        let si = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            lpDesktop: PWSTR(desktop_w.as_mut_ptr()),
            dwFlags: STARTF_USESTDHANDLES,
            hStdInput: h_in,
            hStdOutput: h_out,
            hStdError: h_err,
            ..Default::default()
        };

        let mut in_job = BOOL(0);
        let _ = IsProcessInJob(GetCurrentProcess(), None, &mut in_job);
        let base_flags = CREATE_NO_WINDOW | NORMAL_PRIORITY_CLASS | CREATE_SUSPENDED;
        let attempts: &[windows::Win32::System::Threading::PROCESS_CREATION_FLAGS] = if in_job.as_bool() {
            &[base_flags | CREATE_BREAKAWAY_FROM_JOB, base_flags]
        } else {
            &[base_flags]
        };

        let mut pi = PROCESS_INFORMATION::default();
        let mut last_err = None;
        for &flags in attempts {
            let mut cmd_w = cmd_template.clone();
            match CreateProcessAsUserW(
                Some(primary),
                None,
                Some(PWSTR(cmd_w.as_mut_ptr())),
                None,
                None,
                true,
                flags,
                None,
                None,
                &si,
                &mut pi,
            ) {
                Ok(()) => {
                    last_err = None;
                    break;
                }
                Err(e) => last_err = Some(e),
            }
        }
        let _ = CloseHandle(primary);
        if let Some(e) = last_err {
            return Err(format!("CreateProcessAsUserW into session {target_session}: {e}"));
        }

        let job = make_kill_on_close_job();
        if let Some(j) = job {
            let _ = AssignProcessToJobObject(j, pi.hProcess);
        }
        let _ = ResumeThread(pi.hThread);
        let _ = CloseHandle(pi.hThread);

        if is_view {
            let mut lost_since: Option<Instant> = None;
            loop {
                if WaitForSingleObject(pi.hProcess, 500) == WAIT_OBJECT_0 {
                    break;
                }
                match active_interactive_session() {
                    Some(now) if now == target_session => {
                        lost_since = None;
                    }
                    Some(_) => {
                        let _ = TerminateProcess(pi.hProcess, 0);
                        let _ = WaitForSingleObject(pi.hProcess, 2_000);
                        break;
                    }
                    None => {
                        let since = *lost_since.get_or_insert_with(Instant::now);
                        if since.elapsed() >= Duration::from_secs(3) {
                            let _ = TerminateProcess(pi.hProcess, 0);
                            let _ = WaitForSingleObject(pi.hProcess, 2_000);
                            break;
                        }
                    }
                }
            }
        } else {
            let _ = WaitForSingleObject(pi.hProcess, INFINITE);
        }

        let mut code = 0u32;
        let _ = GetExitCodeProcess(pi.hProcess, &mut code);
        let _ = CloseHandle(pi.hProcess);
        if let Some(j) = job {
            let _ = CloseHandle(j);
        }
        Ok(code as i32)
    }
}

/// If running in Session 0, re-launches the current executable into the active interactive session and exits with the
/// child's exit code. Returns immediately when already in an interactive session (Session > 0).
#[cfg(windows)]
pub fn maybe_relaunch_in_active_session() {
    if std::env::var_os(IN_SESSION_ENV).is_some() {
        return;
    }
    if current_session_id() != Some(0) {
        return;
    }
    let subcmd = std::env::args().nth(1);
    let is_view = subcmd.as_deref() == Some("view");

    let Some(target_session) = active_interactive_session() else {
        emit_session_error(subcmd.as_deref(), "no active interactive Windows session");
    };

    // Single-threaded entry at start of main(): set recursion guard inherited by direct child.
    unsafe {
        std::env::set_var(IN_SESSION_ENV, "1");
    }

    match try_direct_relaunch(target_session, is_view) {
        Ok(code) => std::process::exit(code),
        Err(direct_err) => match relaunch_via_service(is_view) {
            Ok(code) => std::process::exit(code),
            Err(svc_err) => emit_session_error(
                subcmd.as_deref(),
                &format!("failed to enter interactive session {target_session} ({direct_err}; service fallback: {svc_err})"),
            ),
        },
    }
}

/// Launches `explorer.exe /select,"<path>"` under the active interactive session's logged-in user token,
/// never as LocalSystem. Silently does nothing if no user is logged into the session.
#[cfg(windows)]
pub fn reveal_as_session_user(path: &str) {
    let Some(sid) = current_session_id().filter(|&s| s != 0) else {
        return;
    };
    unsafe {
        let mut user_tok = HANDLE::default();
        if WTSQueryUserToken(sid, &mut user_tok).is_err() {
            return;
        }
        let mut env: *mut core::ffi::c_void = std::ptr::null_mut();
        let has_env = CreateEnvironmentBlock(&mut env, Some(user_tok), false).is_ok() && !env.is_null();
        let cmd = format!("explorer.exe /select,\"{path}\"");
        let mut cmd_w: Vec<u16> = cmd.encode_utf16().chain(std::iter::once(0)).collect();
        let mut desktop_w: Vec<u16> = "winsta0\\default".encode_utf16().chain(std::iter::once(0)).collect();
        let si = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            lpDesktop: PWSTR(desktop_w.as_mut_ptr()),
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();
        let flags = if has_env {
            NORMAL_PRIORITY_CLASS | CREATE_UNICODE_ENVIRONMENT
        } else {
            NORMAL_PRIORITY_CLASS
        };
        if CreateProcessAsUserW(
            Some(user_tok),
            None,
            Some(PWSTR(cmd_w.as_mut_ptr())),
            None,
            None,
            false,
            flags,
            has_env.then_some(env as *const _),
            None,
            &si,
            &mut pi,
        )
        .is_ok()
        {
            let _ = CloseHandle(pi.hThread);
            let _ = CloseHandle(pi.hProcess);
        }
        if has_env {
            let _ = DestroyEnvironmentBlock(env);
        }
        let _ = CloseHandle(user_tok);
    }
}
