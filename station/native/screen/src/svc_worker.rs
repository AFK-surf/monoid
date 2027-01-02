// Session-N LocalSystem worker for stillfail-screen-svc:
// - Runs inside the active interactive console session (WinSta0) under the LocalSystem token.
// - Serves a security-hardened local Named Pipe (DACL restricted to SYSTEM, Administrators, and AllowedUserSid,
//   with PIPE_REJECT_REMOTE_CLIENTS and connecting-executable verification).
// - Routes human remote input through OpenInputDesktop + SetThreadDesktop + SendInput (and SendSAS), covering
//   elevated windows (UIPI), UAC secure desktop (Winlogon), and the lock screen.
// - Watches desktop transitions and streams Winlogon frames (DXGI Desktop Duplication with HDR tone-mapping and GDI
//   fallback) plus live cursor coordinates whenever Windows is on a secure desktop.
use std::fs::File;
use std::io::{Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, GetLastError, HANDLE, HANDLE_FLAG_INHERIT, HLOCAL, HMODULE,
    INVALID_HANDLE_VALUE, LocalFree, POINT, SetHandleInformation,
};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_RATIONAL, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTPUT_DESC, IDXGIAdapter, IDXGIDevice, IDXGIOutput,
    IDXGIOutput1, IDXGIOutput5, IDXGIOutputDuplication, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleBitmap, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC,
    DeleteObject, GetDC, GetDIBits, HALFTONE, HGDIOBJ, ReleaseDC, SRCCOPY, SelectObject, SetStretchBltMode, StretchBlt,
};
use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::{
    GetTokenInformation, IsWellKnownSid, PSECURITY_DESCRIPTOR, RevertToSelf, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER, TokenUser, WinLocalSystemSid,
};
use windows::Win32::Storage::FileSystem::{FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX};
use windows::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, CreatePipe, DisconnectNamedPipe, GetNamedPipeClientProcessId,
    ImpersonateNamedPipeClient, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateEventW, CreateProcessW, GetCurrentThread,
    GetExitCodeProcess, INFINITE, NORMAL_PRIORITY_CLASS, OpenProcess, OpenThreadToken, PROCESS_INFORMATION,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW, ResumeThread,
    STARTF_USESTDHANDLES, STARTUPINFOW, TerminateProcess, WaitForSingleObject,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CURSOR_SHOWING, CURSORINFO, GetCursorInfo, HCURSOR, IDC_APPSTARTING, IDC_ARROW, IDC_CROSS, IDC_HAND, IDC_IBEAM,
    IDC_NO, IDC_SIZEALL, IDC_SIZENESW, IDC_SIZENS, IDC_SIZENWSE, IDC_SIZEWE, IDC_WAIT, LoadCursorW,
};
use windows::core::{HSTRING, Interface, PCWSTR, PWSTR};

use super::desktop::{DeskGuard, DesktopSwitch, active_desktop_name, attach_input_desktop};
use super::display::{dpi_aware, main_display};
use super::hdr;
use super::input::Input;
use super::shade::Shade;
use super::svc_pipe::{self, PipeHandle, PipeWriter};
use super::svc_proto::{
    self, KIND_CURSOR, KIND_DESKTOP, KIND_EXEC, KIND_EXEC_ERR, KIND_EXEC_EXIT, KIND_EXEC_IN, KIND_EXEC_OUT, KIND_FRAME,
    KIND_FRAME_REQ, KIND_HELLO, KIND_INPUT, MAX_CONTROL_BYTES, PIPE_NAME, PROTO_VERSION,
};

fn now_us() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_micros() as i64).unwrap_or(0)
}

struct ClientInfo {
    path: String,
    is_local_system: bool,
}

fn pipe_client_is_local_system(pipe: HANDLE) -> bool {
    // Impersonate the connected pipe client directly instead of opening the client PID, eliminating PID-reuse races.
    unsafe {
        if ImpersonateNamedPipeClient(pipe).is_err() {
            return false;
        }
        let mut token = HANDLE::default();
        let opened = OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, &mut token);
        let _ = RevertToSelf();
        if opened.is_err() {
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

fn verify_pipe_client(pipe: HANDLE) -> Option<ClientInfo> {
    unsafe {
        let is_local_system = pipe_client_is_local_system(pipe);
        let mut pid = 0u32;
        if GetNamedPipeClientProcessId(pipe, &mut pid).is_err() || pid == 0 {
            return None;
        }
        let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(proc, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(proc);
        if !ok || len == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        if !svc_proto::is_allowed_client_exe(&path) {
            return None;
        }
        Some(ClientInfo { path, is_local_system })
    }
}

/// Runs the Session-N SYSTEM worker pipe server until terminated.
pub fn run_worker(session_id: u32, user_sid: &str) -> Result<(), String> {
    dpi_aware();
    let sddl = svc_proto::pipe_sddl(user_sid).ok_or_else(|| format!("invalid user SID: {user_sid}"))?;
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(&HSTRING::from(&sddl), SDDL_REVISION_1, &mut sd, None)
            .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW: {e}"))?;
    }
    let _sd_guard = LocalMemGuard(sd.0);

    let pipe_wide = HSTRING::from(PIPE_NAME);
    let connect_event = unsafe { CreateEventW(None, true, false, None) }.map_err(|e| format!("CreateEventW: {e}"))?;
    let _event_guard = HandleGuard(connect_event);

    // Creates an instance of the pipe and checks whose pipe it joined. When the name is already there, Windows adds the
    // instance to that pipe, under that pipe's security: one a process of the user created first (owned by that user)
    // is refused, and the worker serves nothing. One of a worker before this one (a client still holding it open) is
    // LocalSystem's or Administrators', and taken up.
    let create = || -> Result<HANDLE, Create> {
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: false.into(),
        };
        let pipe = unsafe {
            CreateNamedPipeW(
                &pipe_wide,
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                16,
                4 * 1024 * 1024,
                64 * 1024,
                0,
                Some(&sa),
            )
        };
        if pipe.is_invalid() || pipe == INVALID_HANDLE_VALUE {
            return Err(Create::Failed(unsafe { GetLastError() }.0));
        }
        if let Err(e) = svc_pipe::pipe_owned_by_privileged(pipe) {
            unsafe {
                let _ = CloseHandle(pipe);
            }
            return Err(Create::NotOurs(format!("{PIPE_NAME} is not this worker's ({e}): refusing to serve on it")));
        }
        Ok(pipe)
    };
    // A pipe that is not the worker's ends the worker; any other failure to create one is retried, but the first.
    let mut pending = match create() {
        Ok(pipe) => Some(pipe),
        Err(Create::NotOurs(e)) => return Err(e),
        Err(Create::Failed(code)) => return Err(format!("CreateNamedPipeW: error {code}")),
    };

    loop {
        let pipe = match pending.take() {
            Some(pipe) => pipe,
            // All 16 instances are taken by clients (ERROR_PIPE_BUSY) or creation failed: one frees when a client
            // leaves.
            None => match create() {
                Ok(pipe) => pipe,
                Err(Create::NotOurs(e)) => return Err(e),
                Err(Create::Failed(_)) => {
                    std::thread::sleep(Duration::from_millis(250));
                    continue;
                }
            },
        };

        let mut ov = OVERLAPPED { hEvent: connect_event, ..Default::default() };
        let connected = match unsafe { ConnectNamedPipe(pipe, Some(&mut ov)) } {
            Ok(()) => true,
            Err(e) => {
                let code = e.code().0 as u32 & 0xFFFF;
                if code == ERROR_PIPE_CONNECTED.0 {
                    true
                } else if code == ERROR_IO_PENDING.0 {
                    let mut dummy = 0u32;
                    unsafe { GetOverlappedResult(pipe, &ov, &mut dummy, true) }.is_ok()
                } else {
                    false
                }
            }
        };

        // The next instance is made before this one may be closed, so the name never lapses between clients.
        pending = match create() {
            Ok(next) => Some(next),
            Err(Create::NotOurs(e)) => {
                unsafe {
                    let _ = DisconnectNamedPipe(pipe);
                    let _ = CloseHandle(pipe);
                }
                return Err(e);
            }
            Err(Create::Failed(_)) => None,
        };

        let client = if connected { verify_pipe_client(pipe) } else { None };
        let Some(client) = client else {
            unsafe {
                let _ = DisconnectNamedPipe(pipe);
                let _ = CloseHandle(pipe);
            }
            continue;
        };

        let handle = PipeHandle::from_raw(pipe);
        let _ = std::thread::Builder::new().name("svc-client".into()).spawn(move || {
            handle_client(handle, session_id, client);
        });
    }
}

/// Why `run_worker` made no pipe instance.
enum Create {
    /// CreateNamedPipeW failed (its error).
    Failed(u32),
    /// The name is another process's pipe.
    NotOurs(String),
}

struct HandleGuard(HANDLE);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

struct LocalMemGuard(*mut core::ffi::c_void);

impl Drop for LocalMemGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = LocalFree(Some(HLOCAL(self.0)));
            }
        }
    }
}

struct JobHandle(HANDLE);

unsafe impl Send for JobHandle {}
unsafe impl Sync for JobHandle {}

impl JobHandle {
    fn new_kill_on_close() -> Option<Arc<Self>> {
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
            Some(Arc::new(Self(job)))
        }
    }

    fn assign(&self, proc_handle: HANDLE) -> bool {
        unsafe { AssignProcessToJobObject(self.0, proc_handle).is_ok() }
    }

    fn terminate(&self) {
        unsafe {
            let _ = TerminateJobObject(self.0, 1);
        }
    }
}

impl Drop for JobHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

fn send_exec_error(writer: &Arc<Mutex<PipeWriter>>, msg: &str) {
    if let Ok(mut w) = writer.lock() {
        let _ = svc_proto::write_msg(&mut *w, KIND_EXEC_ERR, format!("{msg}\n").as_bytes());
        let _ = svc_proto::write_json(&mut *w, KIND_EXEC_EXIT, &json!({ "code": 1 }));
    }
}

fn build_child_env_block() -> Vec<u16> {
    let mut entries: Vec<(String, String)> = std::env::vars_os()
        .filter_map(|(k, v)| {
            let ks = k.to_string_lossy().into_owned();
            if ks.eq_ignore_ascii_case("STILLFAIL_SCREEN_IN_SESSION") {
                return None;
            }
            Some((ks, v.to_string_lossy().into_owned()))
        })
        .collect();
    entries.push(("STILLFAIL_SCREEN_IN_SESSION".to_string(), "1".to_string()));
    entries.sort_by(|a, b| a.0.to_ascii_uppercase().cmp(&b.0.to_ascii_uppercase()));
    let mut block = Vec::new();
    for (k, v) in entries {
        block.extend(k.encode_utf16());
        block.push(b'=' as u16);
        block.extend(v.encode_utf16());
        block.push(0);
    }
    block.push(0);
    block
}

fn make_stdio_pipe(inherit_read: bool) -> Result<(HANDLE, HANDLE), String> {
    let mut rd = HANDLE::default();
    let mut wr = HANDLE::default();
    unsafe {
        CreatePipe(&mut rd, &mut wr, None, 0).map_err(|e| format!("CreatePipe: {e}"))?;
        let child_end = if inherit_read { rd } else { wr };
        if let Err(e) = SetHandleInformation(child_end, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) {
            let _ = CloseHandle(rd);
            let _ = CloseHandle(wr);
            return Err(format!("SetHandleInformation: {e}"));
        }
    }
    Ok((rd, wr))
}

struct SpawnedExec {
    proc: HandleGuard,
    job: Arc<JobHandle>,
    stdin: File,
    stdout: File,
    stderr: File,
}

static EXEC_SPAWN_LOCK: Mutex<()> = Mutex::new(());

fn spawn_suspended_in_job(exe_path: &str, args: &[String]) -> Result<SpawnedExec, String> {
    let job = JobHandle::new_kill_on_close().ok_or_else(|| "CreateJobObjectW failed".to_string())?;
    let mut cmd_line = svc_proto::quote_win_arg(exe_path);
    for arg in args {
        cmd_line.push(' ');
        cmd_line.push_str(&svc_proto::quote_win_arg(arg));
    }
    let mut cmd_w: Vec<u16> = cmd_line.encode_utf16().chain(std::iter::once(0)).collect();
    let exe_w: Vec<u16> = Path::new(exe_path).as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let cwd_w: Option<Vec<u16>> = Path::new(exe_path)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.as_os_str().encode_wide().chain(std::iter::once(0)).collect());
    let env_block = build_child_env_block();

    // Serialize inheritable stdio pipe creation + CreateProcessW + child-end close so concurrent exec clients
    // (e.g. a long-lived `view` and a short `status` probe) never inherit each other's stdout/stderr write ends.
    let (pi, in_wr, out_rd, err_rd) = {
        let _spawn_guard = EXEC_SPAWN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (in_rd, in_wr) = make_stdio_pipe(true)?;
        let (out_rd, out_wr) = match make_stdio_pipe(false) {
            Ok(p) => p,
            Err(e) => {
                unsafe {
                    let _ = CloseHandle(in_rd);
                    let _ = CloseHandle(in_wr);
                }
                return Err(e);
            }
        };
        let (err_rd, err_wr) = match make_stdio_pipe(false) {
            Ok(p) => p,
            Err(e) => {
                unsafe {
                    let _ = CloseHandle(in_rd);
                    let _ = CloseHandle(in_wr);
                    let _ = CloseHandle(out_rd);
                    let _ = CloseHandle(out_wr);
                }
                return Err(e);
            }
        };

        let si = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            dwFlags: STARTF_USESTDHANDLES,
            hStdInput: in_rd,
            hStdOutput: out_wr,
            hStdError: err_wr,
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();
        let created = unsafe {
            CreateProcessW(
                PCWSTR(exe_w.as_ptr()),
                Some(PWSTR(cmd_w.as_mut_ptr())),
                None,
                None,
                true,
                CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | NORMAL_PRIORITY_CLASS,
                Some(env_block.as_ptr() as *const _),
                cwd_w.as_ref().map(|v| PCWSTR(v.as_ptr())).unwrap_or(PCWSTR::null()),
                &si,
                &mut pi,
            )
        };
        // Always close child pipe ends in parent immediately before releasing EXEC_SPAWN_LOCK.
        unsafe {
            let _ = CloseHandle(in_rd);
            let _ = CloseHandle(out_wr);
            let _ = CloseHandle(err_wr);
        }
        if let Err(e) = created {
            unsafe {
                let _ = CloseHandle(in_wr);
                let _ = CloseHandle(out_rd);
                let _ = CloseHandle(err_rd);
            }
            return Err(format!("CreateProcessW: {e}"));
        }
        (pi, in_wr, out_rd, err_rd)
    };

    // Bind child to kill-on-close job BEFORE resuming its main thread so no grandchild can escape the job.
    if !job.assign(pi.hProcess) {
        unsafe {
            let _ = TerminateProcess(pi.hProcess, 1);
            let _ = CloseHandle(pi.hThread);
            let _ = CloseHandle(pi.hProcess);
            let _ = CloseHandle(in_wr);
            let _ = CloseHandle(out_rd);
            let _ = CloseHandle(err_rd);
        }
        return Err("AssignProcessToJobObject failed".to_string());
    }
    unsafe {
        let _ = ResumeThread(pi.hThread);
        let _ = CloseHandle(pi.hThread);
    }

    Ok(SpawnedExec {
        proc: HandleGuard(pi.hProcess),
        job,
        stdin: unsafe { File::from_raw_handle(in_wr.0) },
        stdout: unsafe { File::from_raw_handle(out_rd.0) },
        stderr: unsafe { File::from_raw_handle(err_rd.0) },
    })
}

fn handle_exec_client(
    handle: Arc<PipeHandle>,
    mut reader: svc_pipe::PipeReader,
    writer: PipeWriter,
    exe_path: &str,
) {
    let writer = Arc::new(Mutex::new(writer));
    let Ok(Some((KIND_EXEC, payload))) = svc_proto::read_msg(&mut reader, MAX_CONTROL_BYTES) else {
        return;
    };
    let Ok(req) = serde_json::from_slice::<Value>(&payload) else {
        send_exec_error(&writer, "invalid exec request json");
        return;
    };
    let args = match svc_proto::parse_exec_args(&req) {
        Ok(a) => a,
        Err(e) => {
            send_exec_error(&writer, e);
            return;
        }
    };

    let spawned = match spawn_suspended_in_job(exe_path, &args) {
        Ok(s) => s,
        Err(e) => {
            send_exec_error(&writer, &format!("spawn in session failed: {e}"));
            return;
        }
    };

    let job = spawned.job;
    let proc_guard = spawned.proc;
    let mut child_stdout = spawned.stdout;
    let mut child_stderr = spawned.stderr;
    let child_stdin = Some(spawned.stdin);

    let out_writer = writer.clone();
    let out_handle = handle.clone();
    let out_thread = std::thread::Builder::new().name("svc-exec-out".into()).spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match child_stdout.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let ok = out_writer
                        .lock()
                        .map(|mut w| svc_proto::write_msg(&mut *w, KIND_EXEC_OUT, &buf[..n]).is_ok())
                        .unwrap_or(false);
                    if !ok {
                        out_handle.cancel();
                        break;
                    }
                }
            }
        }
    });

    let err_writer = writer.clone();
    let err_thread = std::thread::Builder::new().name("svc-exec-err".into()).spawn(move || {
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match child_stderr.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let ok = err_writer
                        .lock()
                        .map(|mut w| svc_proto::write_msg(&mut *w, KIND_EXEC_ERR, &buf[..n]).is_ok())
                        .unwrap_or(false);
                    if !ok {
                        break;
                    }
                }
            }
        }
    });

    let in_job = job.clone();
    let in_thread = std::thread::Builder::new().name("svc-exec-in".into()).spawn(move || {
        let mut stdin = child_stdin;
        loop {
            match svc_proto::read_msg(&mut reader, MAX_CONTROL_BYTES) {
                Ok(Some((KIND_EXEC_IN, data))) => {
                    if data.is_empty() {
                        stdin = None;
                    } else if let Some(ref mut s) = stdin {
                        if s.write_all(&data).is_err() || s.flush().is_err() {
                            stdin = None;
                        }
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => {
                    drop(stdin);
                    in_job.terminate();
                    break;
                }
            }
        }
    });

    let exit_code = unsafe {
        let _ = WaitForSingleObject(proc_guard.0, INFINITE);
        let mut code = 1u32;
        let _ = GetExitCodeProcess(proc_guard.0, &mut code);
        code as i32
    };
    if let Ok(t) = out_thread {
        let _ = t.join();
    }
    if let Ok(t) = err_thread {
        let _ = t.join();
    }
    if let Ok(mut w) = writer.lock() {
        let _ = svc_proto::write_json(&mut *w, KIND_EXEC_EXIT, &json!({ "code": exit_code }));
    }
    handle.cancel();
    if let Ok(t) = in_thread {
        let _ = t.join();
    }
    drop(proc_guard);
    drop(job);
}

fn handle_client(handle: Arc<PipeHandle>, session_id: u32, client: ClientInfo) {
    let Ok((mut reader, mut writer)) = svc_pipe::split(handle.clone()) else {
        return;
    };
    let Ok(Some((KIND_HELLO, payload))) = svc_proto::read_msg(&mut reader, MAX_CONTROL_BYTES) else {
        return;
    };
    let Ok(hello) = serde_json::from_slice::<Value>(&payload) else {
        return;
    };
    if hello["version"].as_u64() != Some(PROTO_VERSION as u64) {
        let _ = svc_proto::write_json(&mut writer, KIND_HELLO, &json!({ "ok": false, "error": "unsupported version" }));
        return;
    }

    if hello["exec"].as_bool() == Some(true) {
        if !client.is_local_system || !svc_proto::is_screen_client_exe(&client.path) {
            let _ = svc_proto::write_json(
                &mut writer,
                KIND_HELLO,
                &json!({ "version": PROTO_VERSION, "ok": false, "error": "exec requires LocalSystem stillfail-screen.exe" }),
            );
            return;
        }
        let ack = json!({
            "version": PROTO_VERSION,
            "ok": true,
            "exec": true,
            "session": session_id,
        });
        if svc_proto::write_json(&mut writer, KIND_HELLO, &ack).is_err() {
            return;
        }
        handle_exec_client(handle, reader, writer, &client.path);
        return;
    }

    let desktop = active_desktop_name().unwrap_or_else(|| "Default".to_string());
    let secure = svc_proto::is_secure_desktop(&desktop);
    let ack = json!({
        "version": PROTO_VERSION,
        "ok": true,
        "exec": true,
        "desktop": desktop,
        "secure": secure,
        "session": session_id,
    });
    if svc_proto::write_json(&mut writer, KIND_HELLO, &ack).is_err() {
        return;
    }

    let want_input = hello["input"].as_bool() == Some(true);
    let want_capture = hello["capture"].as_bool() == Some(true);

    if want_input {
        let mut keys = Input::new();
        let mut desk = DesktopSwitch::new();
        while let Ok(Some((kind, data))) = svc_proto::read_msg(&mut reader, MAX_CONTROL_BYTES) {
            if kind == KIND_INPUT {
                if let Ok(op) = serde_json::from_slice::<Value>(&data) {
                    let is_move = op["op"].as_str() == Some("mouse") && op["type"].as_str() == Some("move");
                    desk.sync(!is_move);
                    keys.post(&op);
                }
            }
        }
        return;
    }

    if want_capture {
        let init_w = hello["maxWidth"].as_u64().unwrap_or(1920).clamp(16, 3840) as u32;
        let init_h = hello["maxHeight"].as_u64().unwrap_or(1080).clamp(16, 2160) as u32;
        let writer = Arc::new(Mutex::new(writer));
        let req = Arc::new((Mutex::new(CapReq { wanted: 0, max_w: init_w, max_h: init_h, closed: false }), Condvar::new()));

        let req_rd = req.clone();
        let _ = std::thread::Builder::new().name("svc-cap-req".into()).spawn(move || {
            while let Ok(Some((kind, data))) = svc_proto::read_msg(&mut reader, MAX_CONTROL_BYTES) {
                if kind == KIND_FRAME_REQ {
                    let (mut mw, mut mh) = (0u32, 0u32);
                    if let Ok(v) = serde_json::from_slice::<Value>(&data) {
                        mw = v["maxWidth"].as_u64().unwrap_or(0) as u32;
                        mh = v["maxHeight"].as_u64().unwrap_or(0) as u32;
                    }
                    let mut st = req_rd.0.lock().unwrap();
                    if mw >= 16 && mh >= 16 {
                        st.max_w = mw.min(3840);
                        st.max_h = mh.min(2160);
                    }
                    st.wanted = st.wanted.saturating_add(1).min(4);
                    req_rd.1.notify_all();
                }
            }
            let mut st = req_rd.0.lock().unwrap();
            st.closed = true;
            req_rd.1.notify_all();
        });

        let mut last_name = desktop;
        let mut last_secure = secure;

        loop {
            if req.0.lock().unwrap().closed {
                break;
            }
            if last_secure {
                let stop_cap = Arc::new(AtomicBool::new(false));
                let stop_bg = stop_cap.clone();
                let w_bg = writer.clone();
                let req_bg = req.clone();
                let cap_thread = std::thread::Builder::new()
                    .name("svc-winlogon-cap".into())
                    .spawn(move || winlogon_capture_loop(w_bg, req_bg, stop_bg))
                    .ok();

                loop {
                    {
                        let st = req.0.lock().unwrap();
                        if st.closed {
                            break;
                        }
                    }
                    std::thread::sleep(Duration::from_millis(40));
                    if let Some(now_name) = active_desktop_name() {
                        let now_sec = svc_proto::is_secure_desktop(&now_name);
                        if !now_sec || !now_name.eq_ignore_ascii_case(&last_name) {
                            last_name = now_name;
                            last_secure = now_sec;
                            break;
                        }
                    }
                }
                stop_cap.store(true, Ordering::Relaxed);
                req.1.notify_all();
                if let Some(t) = cap_thread {
                    let _ = t.join();
                }
                let ok = {
                    let mut w = writer.lock().unwrap();
                    svc_proto::write_json(&mut *w, KIND_DESKTOP, &json!({ "name": last_name, "secure": last_secure })).is_ok()
                };
                if !ok {
                    break;
                }
            } else {
                let st = req.0.lock().unwrap();
                let (st, _) = req.1.wait_timeout(st, Duration::from_millis(40)).unwrap();
                if st.closed {
                    break;
                }
                drop(st);
                if let Some(now_name) = active_desktop_name() {
                    if !now_name.eq_ignore_ascii_case(&last_name) {
                        last_secure = svc_proto::is_secure_desktop(&now_name);
                        last_name = now_name;
                        let ok = {
                            let mut w = writer.lock().unwrap();
                            svc_proto::write_json(&mut *w, KIND_DESKTOP, &json!({ "name": last_name, "secure": last_secure })).is_ok()
                        };
                        if !ok {
                            break;
                        }
                    }
                }
            }
        }
    }
}

struct CapReq {
    wanted: u32,
    max_w: u32,
    max_h: u32,
    closed: bool,
}

/// Runs on a dedicated fresh thread so SetThreadDesktop(Winlogon) always succeeds cleanly.
fn winlogon_capture_loop(writer: Arc<Mutex<PipeWriter>>, req: Arc<(Mutex<CapReq>, Condvar)>, stop: Arc<AtomicBool>) {
    let Some((desk, _)) = attach_input_desktop() else {
        return;
    };
    let _desk_guard = DeskGuard(desk);

    let shapes = cursor_shapes();
    let mut last_cursor = String::new();
    let mut last_cursor_at = Instant::now() - Duration::from_secs(1);

    let mut dxgi = DxgiDup::open().ok();
    let entered = Instant::now();
    let mut first_sent = false;
    let mut last_gdi_hash = 0u64;
    let mut last_gdi_at = Instant::now() - Duration::from_secs(1);

    while !stop.load(Ordering::Relaxed) {
        // Send live cursor updates while on Winlogon so remote user sees pointer over UAC Yes / PIN input.
        if last_cursor_at.elapsed() >= Duration::from_millis(20) {
            last_cursor_at = Instant::now();
            if let Some(cur_json) = sample_cursor(&shapes) {
                if cur_json != last_cursor {
                    last_cursor = cur_json;
                    let mut w = writer.lock().unwrap();
                    if svc_proto::write_msg(&mut *w, KIND_CURSOR, last_cursor.as_bytes()).is_err() {
                        return;
                    }
                }
            }
        }

        let (wanted, max_w, max_h, closed) = {
            let st = req.0.lock().unwrap();
            (st.wanted, st.max_w, st.max_h, st.closed)
        };
        if closed {
            return;
        }
        if wanted == 0 {
            let st = req.0.lock().unwrap();
            let _ = req.1.wait_timeout(st, Duration::from_millis(20));
            continue;
        }

        let mut frame: Option<(u32, u32, Vec<u8>)> = None;

        if let Some(dup) = dxgi.as_mut() {
            match dup.grab(max_w, max_h, 40, !first_sent) {
                Ok(Some(f)) => frame = Some(f),
                Ok(None) => {
                    // Timeout: if we haven't delivered an initial frame within 150ms, fall back to GDI once.
                    if !first_sent && entered.elapsed() >= Duration::from_millis(150) {
                        frame = gdi_grab(max_w, max_h);
                    }
                }
                Err(DupErr::AccessLost) => {
                    dxgi = None;
                    // Re-attach in case Winlogon recreated or transitioned, then retry opening DXGI.
                    if !stop.load(Ordering::Relaxed) {
                        dxgi = DxgiDup::open().ok();
                    }
                }
                Err(DupErr::Other) => {
                    dxgi = None;
                }
            }
        } else if last_gdi_at.elapsed() >= Duration::from_millis(66) {
            last_gdi_at = Instant::now();
            if let Some((w, h, pixels)) = gdi_grab(max_w, max_h) {
                let hash = quick_hash(&pixels);
                if !first_sent || hash != last_gdi_hash {
                    last_gdi_hash = hash;
                    frame = Some((w, h, pixels));
                }
            }
        } else {
            std::thread::sleep(Duration::from_millis(16));
        }

        if let Some((w, h, bgra)) = frame {
            if let Some(payload) = svc_proto::encode_frame_payload(w, h, now_us(), &bgra) {
                let sent_ok = {
                    let mut wr = writer.lock().unwrap();
                    svc_proto::write_msg(&mut *wr, KIND_FRAME, &payload).is_ok()
                };
                if !sent_ok {
                    return;
                }
                first_sent = true;
                let mut st = req.0.lock().unwrap();
                st.wanted = st.wanted.saturating_sub(1);
            }
        }
    }
}

fn quick_hash(bytes: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    let step = (bytes.len() / 2048).max(1);
    for &b in bytes.iter().step_by(step) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

fn cursor_shapes() -> Vec<(HCURSOR, &'static str)> {
    [
        (IDC_ARROW, "default"),
        (IDC_IBEAM, "text"),
        (IDC_HAND, "pointer"),
        (IDC_SIZEWE, "ew-resize"),
        (IDC_SIZENS, "ns-resize"),
        (IDC_SIZENWSE, "nwse-resize"),
        (IDC_SIZENESW, "nesw-resize"),
        (IDC_SIZEALL, "move"),
        (IDC_CROSS, "crosshair"),
        (IDC_NO, "not-allowed"),
        (IDC_WAIT, "wait"),
        (IDC_APPSTARTING, "progress"),
    ]
    .into_iter()
    .filter_map(|(id, name)| unsafe { LoadCursorW(None, id) }.ok().map(|c| (c, name)))
    .collect()
}

fn sample_cursor(shapes: &[(HCURSOR, &'static str)]) -> Option<String> {
    let mut info = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
    unsafe { GetCursorInfo(&mut info) }.ok()?;
    let (_, rect) = main_display();
    let (w, h) = ((rect.right - rect.left).max(1) as f64, (rect.bottom - rect.top).max(1) as f64);
    let POINT { x, y } = info.ptScreenPos;
    let unit = |v: f64| (v.clamp(0.0, 1.0) * 10000.0).round() / 10000.0;
    let shape = if info.flags.0 & CURSOR_SHOWING.0 == 0 {
        "none"
    } else {
        shapes.iter().find(|(c, _)| *c == info.hCursor).map(|(_, n)| *n).unwrap_or("default")
    };
    Some(json!({ "x": unit((x - rect.left) as f64 / w), "y": unit((y - rect.top) as f64 / h), "shape": shape }).to_string())
}

enum DupErr {
    AccessLost,
    Other,
}

struct DxgiDup {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    video: Option<(ID3D11VideoDevice, ID3D11VideoContext)>,
    dupl: IDXGIOutputDuplication,
    sdr: Option<hdr::ToSdr>,
    sdr_target: Option<ID3D11Texture2D>,
    vp_from: (u32, u32),
    vp_to: (u32, u32),
    vp_enum: Option<ID3D11VideoProcessorEnumerator>,
    vp: Option<ID3D11VideoProcessor>,
    vp_out: Option<(ID3D11Texture2D, ID3D11VideoProcessorOutputView)>,
    shade: Option<Shade>,
    shade_out: Option<(u32, u32, ID3D11Texture2D)>,
    srv_copy: Option<(u32, u32, ID3D11Texture2D)>,
    staging: Option<ID3D11Texture2D>,
}

impl DxgiDup {
    fn open() -> windows::core::Result<Self> {
        let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1];
        let (mut device, mut context) = (None, None);
        let first = unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        };
        if first.is_err() {
            (device, context) = (None, None);
            unsafe {
                D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&levels),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )?;
            }
        }
        let device = device.unwrap();
        let context = context.unwrap();
        let video = device.cast::<ID3D11VideoDevice>().and_then(|v| Ok((v, context.cast::<ID3D11VideoContext>()?))).ok();

        let dxgi_dev: IDXGIDevice = device.cast()?;
        let adapter: IDXGIAdapter = unsafe { dxgi_dev.GetAdapter()? };
        let (primary_mon, _) = main_display();

        let mut chosen: Option<IDXGIOutput> = None;
        let mut first: Option<IDXGIOutput> = None;
        for idx in 0..16 {
            let Ok(out) = (unsafe { adapter.EnumOutputs(idx) }) else {
                break;
            };
            if first.is_none() {
                first = Some(out.clone());
            }
            if let Ok(desc) = unsafe { out.GetDesc() } {
                let desc: DXGI_OUTPUT_DESC = desc;
                if desc.Monitor == primary_mon {
                    chosen = Some(out);
                    break;
                }
            }
        }
        let output = chosen.or(first).ok_or_else(|| windows::core::Error::from_hresult(DXGI_ERROR_ACCESS_LOST))?;
        let sdr = hdr::sdr_white(primary_mon).and_then(|white| hdr::ToSdr::new(&device, white).ok());

        // Prefer DuplicateOutput1 with FP16 when HDR is active so UAC/lock screen isn't washed out.
        let dupl = if sdr.is_some() {
            let formats = [DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_B8G8R8A8_UNORM];
            output
                .cast::<IDXGIOutput5>()
                .and_then(|o5| unsafe { o5.DuplicateOutput1(&device, 0, &formats) })
                .or_else(|_| output.cast::<IDXGIOutput1>().and_then(|o1| unsafe { o1.DuplicateOutput(&device) }))?
        } else {
            let o1: IDXGIOutput1 = output.cast()?;
            unsafe { o1.DuplicateOutput(&device)? }
        };

        Ok(Self {
            device,
            context,
            video,
            dupl,
            sdr,
            sdr_target: None,
            vp_from: (0, 0),
            vp_to: (0, 0),
            vp_enum: None,
            vp: None,
            vp_out: None,
            shade: None,
            shade_out: None,
            srv_copy: None,
            staging: None,
        })
    }

    fn grab(&mut self, max_w: u32, max_h: u32, timeout_ms: u32, force_first: bool) -> Result<Option<(u32, u32, Vec<u8>)>, DupErr> {
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource = None;
        let res = unsafe { self.dupl.AcquireNextFrame(timeout_ms, &mut info, &mut resource) };
        if let Err(e) = res {
            if e.code() == DXGI_ERROR_WAIT_TIMEOUT {
                return Ok(None);
            }
            if e.code() == DXGI_ERROR_ACCESS_LOST {
                return Err(DupErr::AccessLost);
            }
            return Err(DupErr::Other);
        }

        // Skip pointer-only DXGI wakes when pixels did not change (cursor moves are sent separately via KIND_CURSOR).
        if !force_first && info.LastPresentTime == 0 && info.AccumulatedFrames == 0 {
            unsafe {
                let _ = self.dupl.ReleaseFrame();
            }
            return Ok(None);
        }

        let extracted = (|| -> windows::core::Result<(u32, u32, Vec<u8>)> {
            let src: ID3D11Texture2D = resource.unwrap().cast()?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe { src.GetDesc(&mut desc) };
            let (sw, sh) = (desc.Width, desc.Height);

            let bgra_src = if desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT {
                if let Some(sdr) = self.sdr.as_mut() {
                    let fits = self.sdr_target.as_ref().is_some_and(|t| {
                        let mut d = D3D11_TEXTURE2D_DESC::default();
                        unsafe { t.GetDesc(&mut d) };
                        d.Width == sw && d.Height == sh
                    });
                    if !fits {
                        self.sdr_target = Some(make_tex(&self.device, sw, sh, DXGI_FORMAT_B8G8R8A8_UNORM, D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE)?);
                    }
                    let target = self.sdr_target.as_ref().unwrap();
                    sdr.run(&self.device, &self.context, &src, target, sw, sh)?;
                    target.clone()
                } else {
                    src
                }
            } else {
                src
            };

            let (tw, th) = svc_proto::fit_even(sw, sh, max_w, max_h);
            let final_tex = if (tw, th) == (sw, sh) && desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM {
                bgra_src
            } else {
                self.scale_bgra(&bgra_src, (sw, sh), (tw, th))?
            };

            let pixels = self.read_bgra(&final_tex, tw, th)?;
            Ok((tw, th, pixels))
        })();

        unsafe {
            let _ = self.dupl.ReleaseFrame();
        }
        match extracted {
            Ok(f) => Ok(Some(f)),
            Err(_) => Err(DupErr::Other),
        }
    }

    fn scale_bgra(&mut self, src: &ID3D11Texture2D, from: (u32, u32), to: (u32, u32)) -> windows::core::Result<ID3D11Texture2D> {
        if let Some((video, vcontext)) = self.video.as_ref() {
            if self.vp_from != from || self.vp_to != to || self.vp.is_none() {
                let rate = DXGI_RATIONAL { Numerator: 60, Denominator: 1 };
                let content = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                    InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    InputFrameRate: rate,
                    InputWidth: from.0,
                    InputHeight: from.1,
                    OutputFrameRate: rate,
                    OutputWidth: to.0,
                    OutputHeight: to.1,
                    Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
                };
                let enumerator = unsafe { video.CreateVideoProcessorEnumerator(&content)? };
                let processor = unsafe { video.CreateVideoProcessor(&enumerator, 0)? };
                let out_tex = make_tex(&self.device, to.0, to.1, DXGI_FORMAT_B8G8R8A8_UNORM, D3D11_BIND_RENDER_TARGET)?;
                let mut view = None;
                let vdesc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC { ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D, ..Default::default() };
                unsafe { video.CreateVideoProcessorOutputView(&out_tex, &enumerator, &vdesc, Some(&mut view))? };
                self.vp_from = from;
                self.vp_to = to;
                self.vp_enum = Some(enumerator);
                self.vp = Some(processor);
                self.vp_out = Some((out_tex, view.unwrap()));
            }
            let enumerator = self.vp_enum.as_ref().unwrap();
            let processor = self.vp.as_ref().unwrap();
            let (out_tex, out_view) = self.vp_out.as_ref().unwrap();
            let mut in_view = None;
            let idesc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC { ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D, ..Default::default() };
            unsafe {
                video.CreateVideoProcessorInputView(src, enumerator, &idesc, Some(&mut in_view))?;
                let mut streams = [D3D11_VIDEO_PROCESSOR_STREAM { Enable: true.into(), pInputSurface: std::mem::ManuallyDrop::new(in_view), ..Default::default() }];
                let res = vcontext.VideoProcessorBlt(processor, out_view, 0, &streams);
                std::mem::ManuallyDrop::drop(&mut streams[0].pInputSurface);
                res?;
            }
            return Ok(out_tex.clone());
        }

        // Shader-based scaling when no ID3D11VideoDevice exists (Basic Render Driver / VM without hardware GPU).
        if self.shade.is_none() {
            self.shade = Some(Shade::new(&self.device, DXGI_FORMAT_B8G8R8A8_UNORM)?);
        }
        if !self.shade_out.as_ref().is_some_and(|(w, h, _)| (*w, *h) == to) {
            let out_tex = make_tex(&self.device, to.0, to.1, DXGI_FORMAT_B8G8R8A8_UNORM, D3D11_BIND_RENDER_TARGET)?;
            self.shade_out = Some((to.0, to.1, out_tex));
        }
        let mut sdesc = D3D11_TEXTURE2D_DESC::default();
        unsafe { src.GetDesc(&mut sdesc) };
        let shader_src = if sdesc.BindFlags & D3D11_BIND_SHADER_RESOURCE.0 as u32 != 0 {
            src.clone()
        } else {
            if !self.srv_copy.as_ref().is_some_and(|(w, h, _)| (*w, *h) == from) {
                let copy = make_tex(&self.device, from.0, from.1, DXGI_FORMAT_B8G8R8A8_UNORM, D3D11_BIND_SHADER_RESOURCE)?;
                self.srv_copy = Some((from.0, from.1, copy));
            }
            let copy = &self.srv_copy.as_ref().unwrap().2;
            unsafe { self.context.CopyResource(copy, src) };
            copy.clone()
        };
        let out_tex = self.shade_out.as_ref().unwrap().2.clone();
        self.shade.as_mut().unwrap().run(&self.device, &self.context, &shader_src, (0, 0, from.0, from.1), &out_tex, to)?;
        Ok(out_tex)
    }

    fn read_bgra(&mut self, tex: &ID3D11Texture2D, width: u32, height: u32) -> windows::core::Result<Vec<u8>> {
        let fits = self.staging.as_ref().is_some_and(|s| {
            let mut d = D3D11_TEXTURE2D_DESC::default();
            unsafe { s.GetDesc(&mut d) };
            d.Width == width && d.Height == height
        });
        if !fits {
            let d = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut made = None;
            unsafe { self.device.CreateTexture2D(&d, None, Some(&mut made))? };
            self.staging = made;
        }
        let staging = self.staging.as_ref().unwrap();
        let row_bytes = width as usize * 4;
        let mut out = vec![0u8; row_bytes * height as usize];
        unsafe {
            self.context.CopyResource(staging, tex);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let pitch = mapped.RowPitch as usize;
            let src = mapped.pData as *const u8;
            for y in 0..height as usize {
                std::ptr::copy_nonoverlapping(src.add(y * pitch), out.as_mut_ptr().add(y * row_bytes), row_bytes);
            }
            self.context.Unmap(staging, 0);
        }
        Ok(out)
    }
}

fn make_tex(device: &ID3D11Device, width: u32, height: u32, format: DXGI_FORMAT, bind: D3D11_BIND_FLAG) -> windows::core::Result<ID3D11Texture2D> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: bind.0 as u32,
        CPUAccessFlags: 0,
        MiscFlags: 0,
    };
    let mut made = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut made))? };
    Ok(made.unwrap())
}

/// GDI BitBlt/StretchBlt fallback for Winlogon capture when DXGI Desktop Duplication is unavailable.
fn gdi_grab(max_w: u32, max_h: u32) -> Option<(u32, u32, Vec<u8>)> {
    let (_, rect) = main_display();
    let sw = (rect.right - rect.left).max(0) as u32;
    let sh = (rect.bottom - rect.top).max(0) as u32;
    if sw < 2 || sh < 2 {
        return None;
    }
    let (tw, th) = svc_proto::fit_even(sw, sh, max_w, max_h);
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return None;
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let bmp = CreateCompatibleBitmap(screen_dc, tw as i32, th as i32);
        if mem_dc.is_invalid() || bmp.is_invalid() {
            if !bmp.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(bmp.0));
            }
            if !mem_dc.is_invalid() {
                let _ = DeleteDC(mem_dc);
            }
            let _ = ReleaseDC(None, screen_dc);
            return None;
        }
        let prev = SelectObject(mem_dc, HGDIOBJ(bmp.0));
        let _ = SetStretchBltMode(mem_dc, HALFTONE);
        let ok = StretchBlt(mem_dc, 0, 0, tw as i32, th as i32, Some(screen_dc), rect.left, rect.top, sw as i32, sh as i32, SRCCOPY).as_bool();
        let mut pixels = vec![0u8; (tw as usize) * (th as usize) * 4];
        let mut got = false;
        if ok {
            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: tw as i32,
                    biHeight: -(th as i32), // top-down BGRA
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let lines = GetDIBits(mem_dc, bmp, 0, th, Some(pixels.as_mut_ptr() as *mut _), &mut bmi, DIB_RGB_COLORS);
            got = lines > 0;
        }
        let _ = SelectObject(mem_dc, prev);
        let _ = DeleteObject(HGDIOBJ(bmp.0));
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);
        got.then_some((tw, th, pixels))
    }
}
