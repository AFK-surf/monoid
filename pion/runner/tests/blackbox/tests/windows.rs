#![cfg(windows)]

//! runner.rs's cases on Windows: small `cmd` and native agents, the runner talked to over its
//! named pipe as a station would. As there, these wait for what the processes do, with no limit of time.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};
use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
use windows_sys::Win32::Storage::FileSystem::FlushFileBuffers;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, INFINITE, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_SYNCHRONIZE, TerminateProcess,
    WaitForSingleObject,
};

fn bin() -> String {
    std::env::var("STILLFAIL_RUNNER_TEST_BIN")
        .expect("STILLFAIL_RUNNER_TEST_BIN must be set to the stillfail-runner binary")
}

/// The runner as a command, Windows on ARM64's ghostty-vt.dll found on its PATH when `GHOSTTY_VT_BIN_DIR` is set.
fn runner_command() -> Command {
    let mut command = Command::new(bin());
    command.env("PATH", runner_path(None));
    command
}

/// PATH for the runner: `extra` first, then Windows on ARM64's ghostty-vt.dll directory, then the test's own PATH.
fn runner_path(extra: Option<&Path>) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(dir) = extra {
        parts.push(dir.display().to_string());
    }
    if let Some(dir) = std::env::var("GHOSTTY_VT_BIN_DIR").ok() {
        parts.push(dir);
    }
    parts.push(std::env::var("PATH").unwrap_or_default());
    parts.join(";")
}

fn tmpdir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("sfr-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

fn alive(pid: i64) -> bool {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        if process.is_null() {
            return false;
        }
        let mut code = 0;
        let ok = GetExitCodeProcess(process, &mut code) != 0;
        CloseHandle(process);
        ok && code == STILL_ACTIVE as u32
    }
}

/// The process that started `pid`.
fn parent(pid: i64) -> i64 {
    let out = runner_command().arg("--ps").output().unwrap();
    let table: Value = serde_json::from_slice(&out.stdout).unwrap();
    table.as_array().unwrap().iter().find(|p| p["pid"] == json!(pid)).unwrap_or_else(|| panic!("pid {pid} not listed"))["ppid"].as_i64().unwrap()
}

/// Leaves nobody a right to open `child`, as Windows does its own processes, this process's right to debug any taken off it.
fn shut(child: &Child) {
    use windows_sys::Win32::Security::*;
    unsafe {
        let mut token = std::ptr::null_mut();
        assert_ne!(OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token), 0);
        let mut debug: TOKEN_PRIVILEGES = std::mem::zeroed();
        debug.PrivilegeCount = 1;
        debug.Privileges[0].Attributes = SE_PRIVILEGE_REMOVED;
        let name: Vec<u16> = "SeDebugPrivilege\0".encode_utf16().collect();
        assert_ne!(LookupPrivilegeValueW(std::ptr::null(), name.as_ptr(), &mut debug.Privileges[0].Luid), 0);
        assert_ne!(AdjustTokenPrivileges(token, 0, &debug, 0, std::ptr::null_mut(), std::ptr::null_mut()), 0);
        CloseHandle(token);
        let mut acl = [0u32; 2];
        assert_ne!(InitializeAcl(acl.as_mut_ptr().cast(), 8, ACL_REVISION as u32), 0);
        let mut sd: SECURITY_DESCRIPTOR = std::mem::zeroed();
        assert_ne!(InitializeSecurityDescriptor((&raw mut sd).cast(), 1), 0);
        assert_ne!(SetSecurityDescriptorDacl((&raw mut sd).cast(), 1, acl.as_ptr().cast(), 0), 0);
        assert_ne!(SetKernelObjectSecurity(child.as_raw_handle() as _, DACL_SECURITY_INFORMATION, (&raw mut sd).cast()), 0);
        let opened = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, child.id());
        assert!(opened.is_null(), "it may be opened still");
    }
}

/// Waits for `pid` to end; one gone already is not found.
fn ends(pid: i64) {
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid as u32);
        if !process.is_null() {
            WaitForSingleObject(process, INFINITE);
            CloseHandle(process);
        }
    }
}

fn kill(pid: i64) {
    kill_with(pid, 1);
}

fn kill_with(pid: i64, code: u32) {
    unsafe {
        let process = OpenProcess(PROCESS_TERMINATE, 0, pid as u32);
        if !process.is_null() {
            TerminateProcess(process, code);
            CloseHandle(process);
        }
    }
}

fn cmd(script: &str) -> Vec<String> {
    ["cmd", "/d", "/c", script].map(String::from).to_vec()
}

struct Runner {
    dir: PathBuf,
    info: Value,
    child: Option<Child>,
}

impl Runner {
    fn start(name: &str, script: &str) -> Runner {
        Runner::start_with(name, &[], &cmd(script))
    }

    fn start_with(name: &str, extra: &[&str], agent: &[String]) -> Runner {
        let dir = tmpdir(name);
        let mut child = runner_command()
            .args(["--dir", dir.to_str().unwrap(), "--id", "a"])
            .args(extra)
            .arg("--")
            .args(agent)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let info = ready_line(child.stdout.take().unwrap());
        Runner { dir, info, child: Some(child) }
    }

    fn pid(&self, key: &str) -> i64 {
        self.info[key].as_i64().unwrap()
    }

    fn connect(&self) -> Client {
        let pipe = OpenOptions::new().read(true).write(true).open(self.info["socket"].as_str().unwrap()).unwrap();
        Client { reader: BufReader::new(pipe.try_clone().unwrap()), writer: pipe, said: None }
    }

    fn files(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.dir).map(|d| d.map(|e| e.unwrap().file_name().into_string().unwrap()).collect()).unwrap_or_default();
        names.sort();
        names
    }

    /// Does `what` while the runner stands still: it finds all of it at once as it goes on.
    fn held<T>(&self, what: impl FnOnce() -> T) -> T {
        let pid = self.pid("runner").to_string();
        let ask = |flag: &str| assert_eq!(runner_command().args([flag, &pid]).status().unwrap().code(), Some(0), "{flag}");
        ask("--suspend");
        let done = what();
        ask("--resume");
        done
    }

    /// Waits for the runner to end, and gives the exit code of the process that started it.
    fn exited(&mut self) -> i32 {
        ends(self.pid("runner"));
        self.child.as_mut().unwrap().wait().unwrap().code().unwrap_or(-1)
    }
}

impl Drop for Runner {
    fn drop(&mut self) {
        kill(self.pid("pid"));
        kill(self.pid("runner"));
        if let Some(child) = self.child.as_mut() {
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn ready_line(stdout: impl std::io::Read) -> Value {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let info: Value = serde_json::from_str(&line).unwrap_or_else(|e| panic!("ready line {line:?}: {e}"));
    assert_eq!(info["ready"], json!(true));
    let mut rest = String::new();
    reader.read_line(&mut rest).unwrap();
    assert_eq!(rest, "", "stdout closes after the ready line");
    info
}

struct Client {
    reader: BufReader<File>,
    writer: File,
    /// What the runner said as it was attached to (where it begins): kept aside, the rest read on past it.
    said: Option<Value>,
}

impl Client {
    fn send(&mut self, message: Value) {
        self.writer.write_all(format!("{message}\n").as_bytes()).unwrap();
    }

    fn recv(&mut self) -> Option<Value> {
        loop {
            let mut line = String::new();
            let message: Value = match self.reader.read_line(&mut line) {
                Ok(0) => return None,
                Ok(_) => serde_json::from_str(&line).unwrap(),
                Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe || e.raw_os_error() == Some(233) => return None,
                Err(e) => panic!("reading from the runner: {e}"),
            };
            if message["op"] != "attached" {
                return Some(message);
            }
            self.said = Some(message);
        }
    }

    /// A pipe has no half close: `leave` asks the runner to end the connection once it has read up to it, which is
    /// what reading to the end after a shutdown is on a socket.
    fn leave(mut self) {
        self.send(json!({"op": "leave"}));
        unsafe { FlushFileBuffers(self.writer.as_raw_handle() as _) };
        while self.recv().is_some() {}
    }

    fn write(&mut self, data: &[u8]) {
        self.send(json!({"op": "write", "data": B64.encode(data)}));
    }

    fn read_until(&mut self, at: &mut [u64; 2], got: &mut [Vec<u8>; 2], stream: usize, want: usize) {
        while got[stream].len() < want {
            let message = self.recv().expect("connection ended");
            assert_eq!(message["op"], "out", "{message}");
            self.take(message, at, got);
        }
    }

    fn take(&mut self, message: Value, at: &mut [u64; 2], got: &mut [Vec<u8>; 2]) {
        let i = match message["stream"].as_str() {
            Some("out") => 0,
            Some("err") => 1,
            other => panic!("stream {other:?}"),
        };
        assert_eq!(message["at"].as_u64().unwrap(), at[i], "offsets run on: {message}");
        let data = B64.decode(message["data"].as_str().unwrap()).unwrap();
        at[i] += data.len() as u64;
        got[i].extend(data);
    }

    fn until_exit(&mut self, mut at: [u64; 2]) -> ([Vec<u8>; 2], Value) {
        let mut got = [vec![], vec![]];
        loop {
            let message = self.recv().expect("connection ended before the exit");
            if message["op"] == "exit" {
                return (got, message);
            }
            assert_eq!(message["op"], "out", "{message}");
            self.take(message, &mut at, &mut got);
        }
    }

    fn handled(&mut self) {
        self.send(json!({"op": "nothing"}));
        let said = self.recv().expect("connection ended");
        assert_eq!(said["error"], "unknown op \"nothing\"", "{said}");
    }
}

#[test]
fn the_ready_line_says_where_everything_is() {
    let runner = Runner::start("ready", "set /p x=");
    let info = &runner.info;
    let dir = runner.dir.to_str().unwrap();
    assert_eq!(info["id"], "a");
    assert_eq!(info["program"], "cmd");
    let socket = info["socket"].as_str().unwrap();
    assert!(socket.starts_with(r"\\.\pipe\stillfail-runner-") && socket.ends_with("-a"), "{socket}");
    assert_eq!(info["out"], format!(r"{dir}\a.out"));
    assert_eq!(info["err"], format!(r"{dir}\a.err"));
    // It is not the process that was started, which ends by now only where its job lets it leave: Task Scheduler's, which
    // GitHub's agent runs in, does not.
    assert_ne!(info["runner"].as_u64().unwrap(), runner.child.as_ref().unwrap().id() as u64);
    assert_eq!(info["pid"], info["pgid"]);
    assert_ne!(info["pid"], info["runner"]);
    let mut on_disk: Value = serde_json::from_str(&fs::read_to_string(runner.dir.join("a.json")).unwrap()).unwrap();
    on_disk["ready"] = json!(true);
    assert_eq!(&on_disk, info);
    // The pipe is no file of the directory.
    assert_eq!(runner.files(), ["a.err", "a.json", "a.out"]);
    assert!(alive(runner.pid("runner")) && alive(runner.pid("pid")));
}

#[test]
fn output_comes_with_its_offsets_then_the_exit_and_again_on_the_next_attach() {
    let runner = Runner::start("offsets", "<nul set /p =abc& 1>&2 <nul set /p =def& ping -n 1 127.0.0.1 >nul& <nul set /p =ghi& 1>&2 <nul set /p =jk& exit /b 3");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, err], exit) = client.until_exit([0, 0]);
    assert_eq!(out, b"abcghi");
    assert_eq!(err, b"defjk");
    assert_eq!(exit, json!({"op": "exit", "code": 3, "signal": null}));
    assert_eq!(fs::read(runner.dir.join("a.out")).unwrap(), b"abcghi");
    assert_eq!(fs::read(runner.dir.join("a.err")).unwrap(), b"defjk");
    let mut again = runner.connect();
    again.send(json!({"op": "attach"}));
    let ([out, err], exit) = again.until_exit([0, 0]);
    assert_eq!((out.as_slice(), err.as_slice()), (&b"abcghi"[..], &b"defjk"[..]));
    assert_eq!(exit["code"], 3);
}

#[test]
fn the_exit_comes_once_the_output_had_its_time_though_a_child_holds_it_open() {
    // `start /b` leaves a ping holding the agent's output open after it exits.
    let runner = Runner::start_with("held", &["--settle-ms", "0"], &cmd("start /b ping -n 600 127.0.0.1& exit /b 0"));
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (_, exit) = client.until_exit([0, 0]);
    assert_eq!(exit["code"], 0);
    client.send(json!({"op": "signal", "signal": "KILL", "group": true}));
}

#[test]
fn a_second_connection_attaching_resumes_from_the_ack() {
    let runner = Runner::start("ack", "echo one& set /p x=& echo two");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 5);
    assert_eq!(got[0], b"one\r\n");
    client.send(json!({"op": "ack", "out": 9, "err": 0}));
    assert_eq!(client.recv().unwrap()["op"], "error", "an ack past the end is refused");
    client.send(json!({"op": "ack", "out": 2, "err": 0}));
    client.leave();

    let mut second = runner.connect();
    second.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([2, 0], [vec![], vec![]]);
    second.read_until(&mut at, &mut got, 0, 3);
    assert_eq!(got[0], b"e\r\n");
    second.send(json!({"op": "ack", "out": 5}));
    second.leave();

    let mut third = runner.connect();
    third.send(json!({"op": "attach"}));
    third.handled();
    third.write(b"go\r\n");
    let ([out, _], exit) = third.until_exit([5, 0]);
    assert_eq!(out, b"two\r\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn what_a_connection_had_sent_is_done_before_the_next_one_is_heard() {
    // The one before is closed as the next one comes, or still open.
    for closed in [true, false] {
        let runner = Runner::start(&format!("late-{closed}"), "echo one& set /p x=& call echo got %x%& set /p y=& call echo got %y%");
        let mut old = runner.connect();
        old.send(json!({"op": "attach"}));
        let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
        old.read_until(&mut at, &mut got, 0, 5);
        old.handled();
        let (mut new, old) = runner.held(|| {
            old.send(json!({"op": "ack", "out": 5, "err": 0, "keep": 2}));
            old.write(b"go\r\n");
            // Asked by the connection for itself: the next one hears nothing of it.
            old.send(json!({"op": "nothing"}));
            old.send(json!({"op": "attach"}));
            // Not whole: its line has no end.
            old.writer.write_all(format!("{}", json!({"op": "write", "data": B64.encode("half\r\n")})).as_bytes()).unwrap();
            (runner.connect(), (!closed).then_some(old))
        });
        new.send(json!({"op": "attach"}));
        let mut line = String::new();
        new.reader.read_line(&mut line).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), json!({"op": "attached", "out": 5, "err": 0, "keep": 2}), "closed: {closed}");
        new.write(b"more\r\n");
        // Each input once and in order, the half one never.
        let ([out, _], exit) = new.until_exit([5, 0]);
        assert_eq!(String::from_utf8(out).unwrap(), "got go\r\ngot more\r\n", "closed: {closed}");
        assert_eq!(exit["code"], 0);
        drop(old);
    }
}

#[test]
fn stdin_is_written_and_closed() {
    let runner = Runner::start("stdin", "set /p x=& call echo %x%& set /p y=& echo end");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.write(b"hello\r\n");
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 7);
    assert_eq!(got[0], b"hello\r\n");
    client.send(json!({"op": "write", "data": "not base64!"}));
    assert_eq!(client.recv().unwrap()["op"], "error");
    client.send(json!({"op": "close_stdin"}));
    let ([out, _], exit) = client.until_exit(at);
    assert_eq!(out, b"end\r\n");
    assert_eq!(exit["code"], 0);
}

// Compile once for the host. Starting PowerShell for each process is slow on Windows on ARM.
fn helper_exe() -> &'static Path {
    static EXE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    EXE.get_or_init(|| {
        let dir = option_env!("CARGO_TARGET_TMPDIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        let exe = dir.join(format!("runner_helper_{}.exe", std::process::id()));
        let src = exe.with_extension("rs");
        fs::write(&src, r#"
use std::io::Write;
use std::process::{Command, Stdio};

#[link(name = "kernel32")]
extern "system" {
    fn VirtualAlloc(address: *mut u8, size: usize, kind: u32, protect: u32) -> *mut u8;
    fn GetStdHandle(which: u32) -> *mut std::ffi::c_void;
    fn WriteFile(
        handle: *mut std::ffi::c_void,
        buffer: *const u8,
        len: u32,
        written: *mut u32,
        overlapped: *mut std::ffi::c_void,
    ) -> i32;
}

fn main() {
    let mode = std::env::args().nth(1).unwrap();
    match mode.as_str() {
        "grandchild-wait" | "grandchild-orphan" => {
            let mut child = Command::new("ping.exe")
                .args(["-n", "600", "127.0.0.1"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn().unwrap();
            println!("{}", child.id());
            std::io::stdout().flush().unwrap();
            if mode == "grandchild-wait" {
                let _ = child.wait();
            }
        }
        "hold-stdio" => {
            std::thread::sleep(std::time::Duration::from_secs(600));
        }
        "grandchild-hold" => {
            // Leave stdout and stderr inherited by the detached grandchild so both pipe write ends stay open.
            let child = Command::new(std::env::current_exe().unwrap())
                .arg("hold-stdio")
                .stdin(Stdio::null())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .spawn().unwrap();
            println!("leader-done {}", child.id());
            std::io::stdout().flush().unwrap();
            std::process::exit(3);
        }
        "zero-then-bulk" => {
            let out = unsafe { GetStdHandle((-11i32) as u32) };
            let mut wrote = 0u32;
            let ok1 = unsafe { WriteFile(out, b"x".as_ptr(), 0, &mut wrote, std::ptr::null_mut()) };
            assert_ne!(ok1, 0);
            let mut stdout = std::io::stdout().lock();
            stdout.write_all(b"ZERO_FIRST\n").unwrap();
            stdout.flush().unwrap();
            let ok2 = unsafe { WriteFile(out, b"x".as_ptr(), 0, &mut wrote, std::ptr::null_mut()) };
            assert_ne!(ok2, 0);
            let bulk = vec![b'x'; 128 * 1024];
            stdout.write_all(&bulk).unwrap();
            stdout.write_all(b"\nZERO_AFTER_BULK\n").unwrap();
            stdout.flush().unwrap();
        }
        "calls" => {
            let mut to = std::net::TcpStream::connect(std::env::args().nth(2).unwrap()).unwrap();
            let _ = std::io::Read::read(&mut to, &mut [0]);
        }
        "alloc-512m" => {
            // The job limits committed memory. Reserve and commit it in one call.
            let p = unsafe { VirtualAlloc(std::ptr::null_mut(), 512 * 1024 * 1024, 0x3000, 0x04) };
            if p.is_null() {
                println!("refused");
            } else {
                unsafe { *p = 1 };
                println!("given");
            }
        }
        _ => panic!("unknown mode {mode}"),
    }
}
"#).unwrap();
        let output = Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
            .args(["--edition", "2021", "-C", "debuginfo=0", "-C", "opt-level=0", "-o"])
            .arg(&exe)
            .arg(&src)
            .output();
        fs::remove_file(src).unwrap();
        let output = output.unwrap();
        assert!(output.status.success(), "rustc: {}", String::from_utf8_lossy(&output.stderr));
        exe
    })
}

/// The agent starts a ping and says its pid.
fn agent_with_grandchild(name: &str) -> (Runner, Client, i64) {
    let agent = [helper_exe().to_str().unwrap().to_owned(), "grandchild-wait".into()];
    let runner = Runner::start_with(name, &[], &agent);
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let mut got = [vec![], vec![]];
    let mut at = [0, 0];
    while !got[0].ends_with(b"\n") {
        let want = got[0].len() + 1;
        client.read_until(&mut at, &mut got, 0, want);
    }
    let grandchild: i64 = String::from_utf8(got[0].clone()).unwrap().trim().parse().unwrap();
    assert!(alive(grandchild));
    (runner, client, grandchild)
}

#[test]
fn signal_to_the_group_takes_the_grandchild_too() {
    let (_runner, mut client, grandchild) = agent_with_grandchild("group");
    client.send(json!({"op": "signal", "signal": "TERM", "group": true}));
    let (_, exit) = client.until_exit([0, 0]);
    assert_eq!(exit, json!({"op": "exit", "code": null, "signal": "TERM"}));
    ends(grandchild);
    client.send(json!({"op": "signal", "signal": "TERM"}));
    assert_eq!(client.recv().unwrap()["error"], "signal: the agent has exited");
    client.send(json!({"op": "signal", "signal": "STOP"}));
    assert_eq!(client.recv().unwrap()["op"], "error");
}

#[test]
fn signal_to_the_agent_alone_leaves_the_grandchild() {
    let (runner, mut client, grandchild) = agent_with_grandchild("alone");
    client.send(json!({"op": "signal", "signal": "KILL", "group": false}));
    let (_, exit) = client.until_exit([0, 0]);
    assert_eq!(exit["signal"], "KILL");
    assert!(alive(grandchild), "only the agent was ended");
    // Its job outlives it: what it started can still be ended through it.
    client.send(json!({"op": "signal", "signal": "KILL", "group": true}));
    ends(grandchild);
    drop(runner);
}

#[test]
fn done_after_the_exit_removes_the_files_and_ends_the_runner() {
    let mut runner = Runner::start("done", "<nul set /p =hi");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], _) = client.until_exit([0, 0]);
    assert_eq!(out, b"hi");
    client.send(json!({"op": "done"}));
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
    assert!(client.recv().is_none());
}

#[test]
fn done_while_running_ends_nothing_and_cleans_up_once_the_agent_exits() {
    let mut runner = Runner::start("done-early", "set /p x=");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.send(json!({"op": "done"}));
    client.handled();
    assert!(alive(runner.pid("pid")));
    assert_eq!(runner.files().len(), 3);
    client.write(b"x\r\n");
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
}

#[test]
fn a_new_connection_replaces_the_old() {
    let runner = Runner::start("replace", "set /p x=& call echo %x%");
    let mut first = runner.connect();
    first.send(json!({"op": "attach"}));
    first.handled();
    let mut second = runner.connect();
    second.send(json!({"op": "attach"}));
    assert!(first.recv().is_none(), "the old connection is closed");
    second.write(b"hi\r\n");
    let ([out, _], exit) = second.until_exit([0, 0]);
    assert_eq!(out, b"hi\r\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn after_the_exit_without_done_it_cleans_up_by_itself() {
    let mut runner = Runner::start_with("linger", &["--linger-ms", "300"], &cmd("exit /b 0"));
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
}

#[test]
fn the_runner_and_its_agent_outlive_the_process_that_started_it() {
    // The starter is killed while the agent runs, as a station crashing would be.
    let dir = tmpdir("parent");
    let mut starter = Command::new("cmd")
        .args(["/d", "/c"])
        // Quoted whole: cmd takes the outer quotes off (more than two quotes in all).
        .raw_arg(format!("\"\"{}\" --dir {} --id a -- cmd /d /c \"set /p x=& call echo got %x%\"& ping -n 600 127.0.0.1 >nul\"", bin(), dir.display()))
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(starter.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let info: Value = serde_json::from_str(&line).unwrap_or_else(|e| panic!("ready line {line:?}: {e}"));
    starter.kill().unwrap();
    starter.wait().unwrap();
    let runner = Runner { dir, info, child: None };
    assert!(alive(runner.pid("runner")));
    assert!(alive(runner.pid("pid")));
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.write(b"hi\r\n");
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(out, b"got hi\r\n");
    assert_eq!(exit["code"], 0);
}

/// A job that ends what is in it as its handle closes and lets out what asks to leave, as std/proc gives each child of a
/// station.
fn station_job(also: u32) -> OwnedHandle {
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        assert!(!job.is_null());
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | also;
        let size = std::mem::size_of_val(&limits) as u32;
        assert_ne!(SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const limits).cast(), size), 0);
        OwnedHandle::from_raw_handle(job as _)
    }
}

const ECHOES: &str = "cmd /d /c \"set /p x=& call echo got %x%\"";

/// A runner of `agent` started by a process in `job`, and its ready line.
fn started_in(job: &OwnedHandle, dir: &Path, agent: &str) -> (Child, Value) {
    // (it waits for its first line before it starts the runner, so that it is in the job by then)
    let mut station = Command::new("cmd")
        .args(["/d", "/c"])
        .raw_arg(format!("\"set /p go=& \"{}\" --dir {} --id a -- {agent}\"", bin(), dir.display()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    assert_ne!(unsafe { AssignProcessToJobObject(job.as_raw_handle() as _, station.as_raw_handle() as _) }, 0);
    station.stdin.take().unwrap().write_all(b"go\r\n").unwrap();
    let mut line = String::new();
    BufReader::new(station.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let info: Value = serde_json::from_str(&line).unwrap_or_else(|e| panic!("ready line {line:?}: {e}"));
    (station, info)
}

#[test]
fn the_runner_and_its_agent_outlive_the_job_a_station_started_it_in() {
    let dir = tmpdir("station-job");
    let job = station_job(JOB_OBJECT_LIMIT_BREAKAWAY_OK);
    let (mut station, info) = started_in(&job, &dir, ECHOES);
    // (the process it started has ended, and well)
    assert_eq!(station.wait().unwrap().code(), Some(0));
    drop(job);
    let runner = Runner { dir, info, child: None };
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.write(b"hi\r\n");
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(out, b"got hi\r\n");
    assert_eq!(exit["code"], 0);
}

/// The process started stays, so that who looks sees the runner end with its station.
#[test]
fn where_the_job_lets_nobody_leave_the_process_started_stays_and_all_end_with_it() {
    let dir = tmpdir("shut-job");
    let job = station_job(0);
    let (mut station, info) = started_in(&job, &dir, ECHOES);
    let [runner, agent] = ["runner", "pid"].map(|key| info[key].as_i64().unwrap());
    let started = parent(runner);
    assert!(alive(started) && parent(started) == i64::from(station.id()), "{started} started {runner}");
    drop(job);
    station.wait().unwrap();
    for pid in [started, runner, agent] {
        ends(pid);
    }
    fs::remove_dir_all(dir).unwrap();
}

/// The process that stayed ends with its runner whatever code that ended with: it is never the next runner, with a second agent.
#[test]
fn the_process_that_stayed_starts_nothing_as_its_runner_ends_with_the_highest_code() {
    let dir = tmpdir("highest");
    let job = station_job(0);
    let calls = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let agent = format!("\"{}\" calls {}", helper_exe().display(), calls.local_addr().unwrap());
    let (mut station, info) = started_in(&job, &dir, &agent);
    let _first = calls.accept().unwrap();
    let (tell, told) = std::sync::mpsc::channel();
    let second = tell.clone();
    std::thread::spawn(move || {
        let _held = calls.accept();
        let _ = second.send("a second agent");
    });
    kill_with(info["runner"].as_i64().unwrap(), u32::MAX);
    std::thread::spawn(move || {
        station.wait().unwrap();
        let _ = tell.send("over");
    });
    assert_eq!(told.recv().unwrap(), "over");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn the_agent_and_what_it_started_end_with_a_runner_that_is_killed() {
    let (runner, _client, grandchild) = agent_with_grandchild("killed");
    kill(runner.pid("runner"));
    ends(runner.pid("pid"));
    ends(grandchild);
}

#[test]
fn a_silent_agent_no_station_comes_back_for_is_ended_with_its_runner() {
    let agent = [helper_exe().to_str().unwrap().to_owned(), "grandchild-wait".into()];
    let mut runner = Runner::start_with("forsaken", &["--linger-ms", "300"], &agent);
    assert_eq!(runner.exited(), 0);
    ends(runner.pid("pid"));
    assert!(runner.files().is_empty(), "{:?}", runner.files());
}

#[test]
fn an_agent_that_never_stops_talking_is_ended_too_once_no_station_comes_back() {
    let mut runner = Runner::start_with("forsaken-loud", &["--linger-ms", "300"], &cmd("for /l %i in (0,0,1) do @echo on and on"));
    assert_eq!(runner.exited(), 0);
    ends(runner.pid("pid"));
    assert!(runner.files().is_empty(), "{:?}", runner.files());
}

#[test]
fn a_start_that_fails_says_why_and_leaves_nothing() {
    let dir = tmpdir("fail");
    let out = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", r"C:\nonexistent\agent.exe"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains(r"cannot start C:\nonexistent\agent.exe"), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    let _ = fs::remove_dir_all(&dir);

    let usage = runner_command().args(["--id", "a", "--", "cmd"]).output().unwrap();
    assert_eq!(usage.status.code(), Some(2));
    let bad = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", r"a\b", "--", "cmd"]).output().unwrap();
    assert_eq!(bad.status.code(), Some(2));
}

#[test]
fn a_pid_taken_by_a_later_process_does_not_hold_the_id() {
    let dir = tmpdir("reused");
    fs::create_dir_all(&dir).unwrap();
    let mut later = Command::new("cmd").args(["/c", "pause"]).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    // As a runner gone long ago left it, its pid given to a process started since.
    fs::write(dir.join("a.json"), json!({ "id": "a", "runner": later.id(), "startedAt": 1 }).to_string()).unwrap();
    let mut child = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", "a", "--"]).args(cmd("set /p x=")).stdout(Stdio::piped()).spawn().unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    assert_ne!(runner.pid("runner"), i64::from(later.id()));
    later.kill().unwrap();
    later.wait().unwrap();
}

/// Windows may give a pid out again at once: its process began when the runner said it did, and is another program's.
#[test]
fn a_pid_another_program_got_at_once_does_not_hold_the_id() {
    let dir = tmpdir("at-once");
    fs::create_dir_all(&dir).unwrap();
    let mut other = Command::new("cmd").args(["/c", "pause"]).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
    fs::write(dir.join("a.json"), json!({ "id": "a", "runner": other.id(), "startedAt": now }).to_string()).unwrap();
    let mut child = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", "a", "--"]).args(cmd("set /p x=")).stdout(Stdio::piped()).spawn().unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    assert_ne!(runner.pid("runner"), i64::from(other.id()));
    assert!(alive(i64::from(other.id())));
    other.kill().unwrap();
    other.wait().unwrap();
}

/// The file a runner gone left stays open elsewhere (a scanner's, say) as the next one writes its own: that one tries for
/// 300 ms, then says no and leaves the file as it was. (That it goes on once the file is let go of: drive_write_win_test.c
/// over the same function, with no clock.)
#[test]
fn a_file_open_elsewhere_is_waited_for() {
    let dir = tmpdir("held");
    fs::create_dir_all(&dir).unwrap();
    let left = json!({ "id": "a", "runner": 0, "startedAt": 1 }).to_string();
    fs::write(dir.join("a.json"), &left).unwrap();
    let held = OpenOptions::new().read(true).share_mode(1).open(dir.join("a.json")).unwrap();
    let began = Instant::now();
    let said = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", "a", "--"]).args(cmd("set /p x=")).output().unwrap();
    // (each of its four waits may end a tick of the system's clock early)
    assert!(began.elapsed() >= Duration::from_millis(230), "given up after {:?}", began.elapsed());
    assert!(!said.status.success() && said.stdout.is_empty(), "{said:?}");
    assert_eq!(fs::read_to_string(dir.join("a.json")).unwrap(), left);
    assert!(!dir.join("a.json.tmp").exists());
    drop(held);
}

/// A system service's, as the pid of a runner gone long ago may be since Windows started again.
#[test]
fn a_pid_nobody_may_open_does_not_hold_the_id() {
    let dir = tmpdir("shut");
    fs::create_dir_all(&dir).unwrap();
    let mut service = Command::new("cmd").args(["/c", "pause"]).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    shut(&service);
    fs::write(dir.join("a.json"), json!({ "id": "a", "runner": service.id(), "startedAt": 1 }).to_string()).unwrap();
    let mut child = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", "a", "--"]).args(cmd("set /p x=")).stdout(Stdio::piped()).spawn().unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    assert_ne!(runner.pid("runner"), i64::from(service.id()));
    service.kill().unwrap();
    service.wait().unwrap();
}

#[test]
fn a_second_runner_for_a_live_id_is_refused() {
    let runner = Runner::start("twice", "set /p x=");
    let out = runner_command().args(["--dir", runner.dir.to_str().unwrap(), "--id", "a", "--", "cmd", "/c", "exit"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("already"));
    assert!(alive(runner.pid("pid")));
    assert_eq!(runner.files().len(), 3);
}

#[test]
fn a_bare_name_is_found_on_path_as_a_shell_would_a_cmd_too() {
    // npm puts `codex` there as `codex.cmd`.
    let bin = tmpdir("pathext-bin");
    fs::create_dir_all(&bin).unwrap();
    // As npm's shims pass them on: `%*`, the arguments as Rust quoted them for cmd.
    fs::write(bin.join("sayit.cmd"), "@echo said %*\r\n").unwrap();
    let dir = tmpdir("pathext");
    let path = runner_path(Some(&bin));
    let mut child = runner_command()
        .args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "sayit", "a b&c"])
        .env("PATH", path)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(String::from_utf8_lossy(&out), "said \"a b&c\"\r\n");
    assert_eq!(exit["code"], 0);
    let _ = fs::remove_dir_all(&bin);
}

/// npm's shim for a package's command, as cmd-shim writes it.
const NPM_SHIM: &str = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\said\\cli.js\" %*\r\n";

#[test]
fn an_npm_shim_runs_its_script_with_node_so_a_newline_in_an_argument_gets_through() {
    // cmd cannot pass a newline (Rust refuses to try); an agent's instructions have them. Vite+'s shim hands on to npm's.
    let bin = tmpdir("shim-bin");
    let npm = bin.join("npm");
    fs::create_dir_all(npm.join("node_modules").join("said")).unwrap();
    fs::write(npm.join("node_modules").join("said").join("cli.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))").unwrap();
    fs::write(npm.join("said.cmd"), NPM_SHIM).unwrap();
    fs::write(bin.join("said.cmd"), format!("@echo off\r\n\"{}\" %*\r\nexit /b %ERRORLEVEL%\r\n", npm.join("said.cmd").display())).unwrap();
    let dir = tmpdir("shim");
    let path = runner_path(Some(&bin));
    let mut child = runner_command()
        .args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "said", "two\nlines", "100%", "\"quoted\""])
        .env("PATH", path)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(String::from_utf8_lossy(&out), r#"["two\nlines","100%","\"quoted\""]"#);
    assert_eq!(exit["code"], 0);
    let _ = fs::remove_dir_all(&bin);
}

#[test]
fn a_bat_call_forwarder_with_comments_and_endlocal_unshims_multiline_args() {
    let bin = tmpdir("bat-shim-bin");
    let npm = bin.join("npm");
    fs::create_dir_all(npm.join("node_modules").join("said")).unwrap();
    fs::write(npm.join("node_modules").join("said").join("cli.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))").unwrap();
    fs::write(npm.join("said.cmd"), NPM_SHIM).unwrap();
    fs::write(
        bin.join("said.bat"),
        format!(
            "@echo off\r\nsetlocal\r\nREM forwarder\r\n:: comment\r\ncall \"{}\" %*\r\nendlocal\r\nexit /b %ERRORLEVEL%\r\n",
            npm.join("said.cmd").display()
        ),
    )
    .unwrap();
    let dir = tmpdir("bat-shim");
    let path = runner_path(Some(&bin));
    let mut child = runner_command()
        .args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "said", "two\nlines", "three\r\nlines"])
        .env("PATH", path)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(String::from_utf8_lossy(&out), r#"["two\nlines","three\r\nlines"]"#);
    assert_eq!(exit["code"], 0);
    let _ = fs::remove_dir_all(&bin);
}

#[test]
fn what_the_starter_holds_inheritable_is_not_held_by_the_runner_or_its_agent() {
    // A pipe's write end the starter has as inheritable (as Node's own stdio is when it starts the runner): Windows hands
    // it down, and the runner (and so its agent) would keep it open while they live.
    let (mut read, write) = std::io::pipe().unwrap();
    unsafe {
        windows_sys::Win32::Foundation::SetHandleInformation(write.as_raw_handle() as _, windows_sys::Win32::Foundation::HANDLE_FLAG_INHERIT, 1)
    };
    let runner = Runner::start("inherit", "set /p x=");
    drop(write);
    // Nobody else holds it: its end comes, though the runner and the agent run on.
    let mut rest = Vec::new();
    std::io::Read::read_to_end(&mut read, &mut rest).unwrap();
    assert!(alive(runner.pid("runner")) && alive(runner.pid("pid")));
}

/// `--job`: a command and what it starts, held as a process group holds them on Unix.
fn job(script: &str) -> Child {
    runner_command().args(["--job", "--", "cmd", "/d", "/c", script]).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap()
}

#[test]
fn a_job_says_what_its_command_says_and_ends_with_its_code() {
    let out = job("echo hi& 1>&2 echo there& exit /b 7").wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(7));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "hi\r\n");
    assert_eq!(String::from_utf8_lossy(&out.stderr), "there\r\n");
}

#[test]
fn a_job_ends_once_what_its_command_left_behind_has_ended_too() {
    // The ping outlives cmd; the job is over once it ends (as a group lives while a member does).
    let started = std::time::Instant::now();
    let out = job("start /b ping -n 3 127.0.0.1 >nul& exit /b 4").wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(4));
    // ping -n 3 takes about two seconds: the job waited for it.
    assert!(started.elapsed() >= std::time::Duration::from_millis(1500), "{:?}", started.elapsed());
}

#[test]
fn ending_a_job_ends_what_its_command_left_behind_whose_parent_is_gone() {
    // The helper exits after it reports the ping's pid. The job still holds the ping.
    let mut runner = runner_command()
        .args(["--job", "--"])
        .arg(helper_exe())
        .arg("grandchild-orphan")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(runner.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let ping: i64 = line.trim().parse().unwrap();
    assert!(alive(ping));
    // What the station does to end a job's group on Windows: end the runner that holds it.
    runner.kill().unwrap();
    runner.wait().unwrap();
    ends(ping);
}

#[test]
fn a_pty_runs_a_program_in_conpty_and_answers_its_screen_and_resize() {
    let runner = Runner::start_with(
        "conpty",
        &["--pty", "60x18"],
        &cmd("echo CONPTY_READY& set /p line=& call echo GOT:%line%"),
    );
    assert_eq!(runner.info["pty"], json!(true));
    assert_eq!(runner.info["cols"], json!(60));
    assert_eq!(runner.info["rows"], json!(18));
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let mut out = Vec::new();
    while !String::from_utf8_lossy(&out).contains("CONPTY_READY") {
        let m = client.recv().unwrap();
        if m["op"] == "out" {
            out.extend(B64.decode(m["data"].as_str().unwrap()).unwrap());
        }
    }
    client.send(json!({"op": "resize", "cols": 72, "rows": 22}));
    client.send(json!({"op": "screen"}));
    let screen = loop {
        let m = client.recv().unwrap();
        if m["op"] == "screen" {
            break m;
        }
        if m["op"] == "out" {
            out.extend(B64.decode(m["data"].as_str().unwrap()).unwrap());
        }
    };
    assert_eq!(screen["cols"], json!(72));
    assert_eq!(screen["rows"], json!(22));
    let snap = String::from_utf8_lossy(&B64.decode(screen["data"].as_str().unwrap()).unwrap()).into_owned();
    assert!(snap.contains("CONPTY_READY"), "{snap:?}");
    client.send(json!({"op": "write", "data": B64.encode(b"hello\r\n")}));
    let ([rest, _], exit) = client.until_exit([out.len() as u64, 0]);
    out.extend(rest);
    assert!(String::from_utf8_lossy(&out).contains("GOT:hello"), "{:?}", String::from_utf8_lossy(&out));
    assert_eq!(exit["code"], 0);
}

#[test]
fn relay_pty_runs_a_program_on_a_conpty_of_the_size_asked_on_the_runners_pipes() {
    // A sign-in's command that reads only from a terminal (platform/windows.ts terminalSoon): its output on the
    // runner's stdout, the runner's stdin typed into it.
    let mut child = runner_command()
        .args(["--relay-pty", "--size", "1000x40"])
        .args(cmd("mode con & set /p line=code: & call echo GOT:%line%"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut out = Vec::new();
    let mut buf = [0u8; 4096];
    // (`mode con` says the columns; the prompt after them ends no line, and comes before anything is typed)
    while !(String::from_utf8_lossy(&out).contains("1000") && String::from_utf8_lossy(&out).contains("code:")) {
        let n = std::io::Read::read(&mut stdout, &mut buf).unwrap();
        assert!(n > 0, "{:?}", String::from_utf8_lossy(&out));
        out.extend_from_slice(&buf[..n]);
    }
    child.stdin.as_mut().unwrap().write_all(b"hello\r\n").unwrap();
    std::io::Read::read_to_end(&mut stdout, &mut out).unwrap();
    assert!(String::from_utf8_lossy(&out).contains("GOT:hello"), "{:?}", String::from_utf8_lossy(&out));
    assert_eq!(child.wait().unwrap().code(), Some(0));
}

/// A job's command fenced to 256 MiB (`STILLFAIL_JOB_MEMORY_LIMIT_BYTES`): it is refused what goes over, where without
/// the variable (the default fence, most of the machine) it is given it.
#[test]
fn a_job_is_refused_memory_over_its_fence() {
    let run = |limit: Option<&str>| {
        let mut command = runner_command();
        command.args(["--job", "--"]).arg(helper_exe()).arg("alloc-512m");
        match limit {
            Some(bytes) => command.env("STILLFAIL_JOB_MEMORY_LIMIT_BYTES", bytes),
            None => command.env_remove("STILLFAIL_JOB_MEMORY_LIMIT_BYTES"),
        };
        let out = command.output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    assert_eq!(run(Some("268435456")), "refused");
    assert_eq!(run(None), "given");
    assert_eq!(run(Some("0")), "given");
}

/// `--ps`: every process with its parent, what it committed and its executable, as the station's memory watch reads them.
#[test]
fn ps_lists_each_process_with_its_parent_memory_and_program() {
    let mut ping = Command::new("ping").args(["-n", "600", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
    let out = runner_command().arg("--ps").output().unwrap();
    let _ = ping.kill();
    let _ = ping.wait();
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    let table: Value = serde_json::from_slice(&out.stdout).unwrap();
    let table = table.as_array().unwrap();
    let find = |pid: u32| table.iter().find(|p| p["pid"] == json!(pid)).unwrap_or_else(|| panic!("pid {pid} not listed"));
    let child = find(ping.id());
    assert_eq!(child["ppid"], json!(std::process::id()));
    assert!(child["bytes"].as_u64().unwrap() > 0, "{child}");
    assert!(child["command"].as_str().unwrap().to_ascii_lowercase().ends_with("\\ping.exe"), "{child}");
    assert!(find(std::process::id())["bytes"].as_u64().unwrap() > 0);
}

/// How many times each thread of `pid` is suspended (taken from SuspendThread's answer, then given back).
fn suspended(pid: u32) -> Vec<u32> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next};
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, SuspendThread, THREAD_SUSPEND_RESUME};
    let mut counts = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        let mut more = Thread32First(snapshot, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if !thread.is_null() {
                    let previous = SuspendThread(thread);
                    assert_ne!(previous, u32::MAX, "thread {} of {pid} not suspended to look", entry.th32ThreadID);
                    counts.push(previous);
                    ResumeThread(thread);
                    CloseHandle(thread);
                }
            }
            more = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    counts
}

/// `--suspend` and `--resume`: every thread of each process held, then let go on (SIGSTOP and SIGCONT elsewhere), the
/// processes of a unit in one call.
#[test]
fn suspend_holds_every_thread_and_resume_lets_them_go() {
    let start = || {
        let mut child = Command::new("ping").args(["-n", "600", "127.0.0.1"]).stdout(Stdio::piped()).spawn().unwrap();
        // Wait until ping finishes loader/Winsock/thread-pool startup and prints its first reply
        // so NtSuspendProcess does not race with concurrent startup thread insertion.
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        let mut seen = 0;
        while out.read_line(&mut line).unwrap() > 0 {
            if line.contains("127.0.0.1") {
                seen += 1;
                if seen == 2 {
                    break;
                }
            }
            line.clear();
        }
        assert_eq!(seen, 2, "ping exited before its first reply");
        (child, out)
    };
    let ((mut a, _a_out), (mut b, _b_out)) = (start(), start());
    let pids = [a.id().to_string(), b.id().to_string()];
    let status = |flag: &str, pids: &[String]| runner_command().arg(flag).args(pids).status().unwrap().code();
    assert_eq!(status("--suspend", &pids), Some(0));
    for pid in [a.id(), b.id()] {
        let held = suspended(pid);
        assert!(!held.is_empty() && held.iter().all(|&n| n >= 1), "{pid}: {held:?}");
    }
    assert_eq!(status("--resume", &pids), Some(0));
    for pid in [a.id(), b.id()] {
        let going = suspended(pid);
        assert!(!going.is_empty() && going.iter().all(|&n| n == 0), "{pid}: {going:?}");
    }
    // One not there fails the call, the others still done.
    let gone = a.id();
    let _ = a.kill();
    let _ = a.wait();
    drop(a);
    let mixed = [gone.to_string(), b.id().to_string()];
    assert_eq!(status("--suspend", &mixed), Some(1));
    let held = suspended(b.id());
    assert!(!held.is_empty() && held.iter().all(|&n| n >= 1), "{held:?}");
    assert_eq!(status("--resume", &[b.id().to_string()]), Some(0));
    let _ = b.kill();
    let _ = b.wait();
    // Never itself nor pid 0; what is not a pid is a usage error.
    assert_eq!(status("--suspend", &["0".to_string()]), Some(1));
    assert_eq!(status("--suspend", &["x".to_string()]), Some(2));
    assert_eq!(status("--suspend", &[]), Some(2));
}

fn open_append_log(path: &Path) -> File {
    const FILE_APPEND_DATA: u32 = 0x0004;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const SHARE_ALL: u32 = 0x0001 | 0x0002 | 0x0004;
    OpenOptions::new()
        .write(true)
        .create(true)
        .access_mode(FILE_APPEND_DATA | SYNCHRONIZE)
        .share_mode(SHARE_ALL)
        .open(path)
        .unwrap()
}

/// `--job-log`: relays child stdout/stderr over a pipe into the caller's pure `FILE_APPEND_DATA`
/// stdout handle so MSYS2/Git Bash works, zero-byte pipe writes are not treated as EOF, in-place
/// truncation leaves zero NUL holes, non-zero exit codes propagate, and a detached grandchild
/// holding the write ends does not stall leader exit.
#[test]
fn job_log_relays_output_across_truncation_and_git_bash() {
    let dir = tmpdir("job-log");
    fs::create_dir_all(&dir).unwrap();

    // 1. Missing child program fails closed with 127 and writes its error to stderr.
    let bad = runner_command()
        .args(["--job-log", "--", "definitely-no-such-program-sfr"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .unwrap();
    assert_eq!(bad.status.code(), Some(127));
    assert!(!bad.stderr.is_empty(), "expected runner error on stderr");

    // 2. Zero-byte WriteFile calls on a pipe must not be treated as EOF (otherwise >=128 KiB hangs or drops).
    let zero_log = dir.join("zero.log");
    let zero_out = open_append_log(&zero_log);
    let zero_err = zero_out.try_clone().unwrap();
    let zero_status = runner_command()
        .args(["--job-log", "--"])
        .arg(helper_exe())
        .arg("zero-then-bulk")
        .stdout(Stdio::from(zero_out))
        .stderr(Stdio::from(zero_err))
        .status()
        .unwrap();
    assert_eq!(zero_status.code(), Some(0));
    let zero_text = fs::read_to_string(&zero_log).unwrap();
    assert!(zero_text.contains("ZERO_FIRST"), "missing ZERO_FIRST in zero.log ({} bytes)", zero_text.len());
    assert!(zero_text.contains("ZERO_AFTER_BULK"), "missing ZERO_AFTER_BULK in zero.log ({} bytes)", zero_text.len());

    // 3. Native child writes before and after in-place truncation (File::set_len(0)) with zero NUL bytes
    //    and exit code 7. Flushing >1 MiB overflows the 64 KiB pipe buffer before `ready` is created, so
    //    waiting on `ready` guarantees `before-trunc` is already logged with zero metadata polling.
    let log = dir.join("job.log");
    fs::write(dir.join("pad.txt"), vec![b'p'; 1024 * 1024]).unwrap();
    let ready = dir.join("ready");
    let wdir: Vec<u16> = dir.display().to_string().encode_utf16().chain(Some(0)).collect();
    let watch = unsafe {
        windows_sys::Win32::Storage::FileSystem::FindFirstChangeNotificationW(
            wdir.as_ptr(),
            0,
            windows_sys::Win32::Storage::FileSystem::FILE_NOTIFY_CHANGE_FILE_NAME,
        )
    };
    assert_ne!(watch, windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE);
    let log_out = open_append_log(&log);
    let log_err = log_out.try_clone().unwrap();
    let mut child = runner_command()
        .current_dir(&dir)
        .args([
            "--job-log",
            "--",
            "cmd",
            "/d",
            "/c",
            "echo before-trunc & type pad.txt & type nul > ready & set /p _= & echo after-trunc & exit /b 7",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log_out))
        .stderr(Stdio::from(log_err))
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !ready.exists() {
        assert!(Instant::now() < deadline, "timed out waiting for ready marker");
        unsafe {
            if WaitForSingleObject(watch, 250) == windows_sys::Win32::Foundation::WAIT_OBJECT_0 {
                windows_sys::Win32::Storage::FileSystem::FindNextChangeNotification(watch);
            }
        }
    }
    unsafe { windows_sys::Win32::Storage::FileSystem::FindCloseChangeNotification(watch) };
    let before_text = fs::read_to_string(&log).unwrap();
    assert!(before_text.contains("before-trunc"), "missing before-trunc before truncate ({} bytes)", before_text.len());
    OpenOptions::new().write(true).open(&log).unwrap().set_len(0).unwrap();
    writeln!(stdin).unwrap();
    drop(stdin);
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(7));
    let after = fs::read(&log).unwrap();
    assert!(!after.contains(&0), "post-truncate log must have zero NUL bytes: {after:?}");
    let after_text = String::from_utf8_lossy(&after);
    assert!(after_text.contains("after-trunc"), "missing after-trunc in {after_text:?}");
    assert!(!after_text.contains("before-trunc"), "stale before-trunc remained in {after_text:?}");

    // 4. Detached grandchild inheriting both stdout and stderr pipe write ends must not block leader exit.
    let gc_log = dir.join("grandchild.log");
    let gc_out = open_append_log(&gc_log);
    let gc_err = gc_out.try_clone().unwrap();
    let started = Instant::now();
    let gc = runner_command()
        .args(["--job-log", "--"])
        .arg(helper_exe())
        .arg("grandchild-hold")
        .stdout(Stdio::from(gc_out))
        .stderr(Stdio::from(gc_err))
        .status()
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(gc.code(), Some(3));
    assert!(elapsed < Duration::from_secs(5), "grandchild stalled --job-log for {elapsed:?}");
    let gc_text = fs::read_to_string(&gc_log).unwrap();
    let hold_pid: i64 = gc_text
        .trim()
        .strip_prefix("leader-done ")
        .unwrap_or_else(|| panic!("missing leader-done pid in {gc_text:?}"))
        .trim()
        .parse()
        .unwrap();
    assert!(alive(hold_pid), "grandchild {hold_pid} must still be alive when --job-log exits");
    kill(hold_pid);
    ends(hold_pid);

    // 5. Git Bash / MSYS2 stdout, stderr, and external utility work with non-zero exit code 9.
    let mut candidates = Vec::new();
    if let Ok(p) = std::env::var("CLAUDE_CODE_GIT_BASH_PATH") {
        candidates.push(PathBuf::from(p));
    }
    candidates.push(PathBuf::from(r"C:\Program Files\Git\bin\sh.exe"));
    candidates.push(PathBuf::from(r"C:\Program Files\Git\usr\bin\sh.exe"));
    let sh = candidates
        .into_iter()
        .find(|p| p.is_file())
        .expect("Git Bash sh.exe must be available on Windows runners");
    let sh_log = dir.join("sh.log");
    let sh_out = open_append_log(&sh_log);
    let sh_err = sh_out.try_clone().unwrap();
    let sh_status = runner_command()
        .args([
            "--job-log",
            "--",
            sh.to_str().unwrap(),
            "-c",
            "echo MSYS_OUT_OK; echo MSYS_ERR_OK >&2; uname -s; exit 9",
        ])
        .stdout(Stdio::from(sh_out))
        .stderr(Stdio::from(sh_err))
        .status()
        .unwrap();
    assert_eq!(sh_status.code(), Some(9));
    let sh_text = fs::read_to_string(&sh_log).unwrap();
    assert!(sh_text.contains("MSYS_OUT_OK"), "missing stdout in {sh_text:?}");
    assert!(sh_text.contains("MSYS_ERR_OK"), "missing stderr in {sh_text:?}");
    assert!(
        sh_text.contains("MINGW") || sh_text.contains("MSYS") || sh_text.contains("CYGWIN"),
        "missing uname output in {sh_text:?}"
    );

    let _ = fs::remove_dir_all(&dir);
}
