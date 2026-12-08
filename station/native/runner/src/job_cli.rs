//! Native `stillfail-job` command (`notify`, `screen`, `show`) dispatched when `stillfail-runner` is invoked as
//! `stillfail-job` / `stillfail-job.exe`.
//!
//! On Windows, installing `stillfail-runner.exe` as `<data>/jobs/bin/stillfail-job.exe` lets every runtime (Node
//! `execFileSync`, Python `subprocess.run`, Go `exec.Command`, Rust `Command::new`, PowerShell, cmd and Git Bash)
//! invoke `stillfail-job` directly without `shell: true`, without `.cmd` metacharacter quoting bugs, and without
//! depending on Git Bash or `curl`.

use std::ffi::{OsStr, OsString};
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::Value;

const USAGE: &str = "usage: stillfail-job notify <words> | stillfail-job screen <command>... | stillfail-job show <command>...";
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const CTRL_GIVE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
const UNHEARD_LIMIT: u32 = 60;

/// True when this process was invoked as `stillfail-job` (or `stillfail-job.exe`), by `argv[0]` or its own image
/// path.
pub fn is_invoked_as_job_cli(argv0: Option<&OsStr>) -> bool {
    if argv0.and_then(|p| Path::new(p).file_stem()).is_some_and(|s| s.eq_ignore_ascii_case("stillfail-job")) {
        return true;
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(OsStr::to_os_string))
        .is_some_and(|s| s.eq_ignore_ascii_case("stillfail-job"))
}

pub fn run(args: &[OsString]) -> i32 {
    match args.first().and_then(|s| s.to_str()) {
        Some("notify") => run_notify(&args[1..]),
        Some(how @ ("screen" | "show")) => run_screen(how, &args[1..]),
        _ => {
            eprintln!("{USAGE}");
            2
        }
    }
}

fn run_notify(args: &[OsString]) -> i32 {
    let url = std::env::var("STILLFAIL_JOB_NOTIFY").unwrap_or_default();
    if url.is_empty() {
        eprintln!("stillfail-job notify: STILLFAIL_JOB_NOTIFY is not set");
        return 1;
    }
    let token = std::env::var("STILLFAIL_JOB_TOKEN").unwrap_or_default();
    let body = if !args.is_empty() {
        join_notify_args(args).into_bytes()
    } else {
        let mut buf = Vec::new();
        if let Err(e) = io::stdin().read_to_end(&mut buf) {
            eprintln!("stillfail-job notify: failed to read stdin: {e}");
            return 1;
        }
        buf
    };
    match http_post(&url, &token, &body, HTTP_TIMEOUT) {
        Ok(resp) if (200..300).contains(&resp.status) => 0,
        Ok(resp) => {
            let detail = String::from_utf8_lossy(&resp.body);
            let detail = detail.trim();
            if detail.is_empty() {
                eprintln!("stillfail-job notify: HTTP {}", resp.status);
            } else {
                eprintln!("stillfail-job notify: HTTP {}: {detail}", resp.status);
            }
            1
        }
        Err(e) => {
            eprintln!("stillfail-job notify: {e}");
            1
        }
    }
}

fn join_notify_args(args: &[OsString]) -> String {
    let mut out = String::new();
    for (i, arg) in args.iter().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        out.push_str(&arg.to_string_lossy());
    }
    out
}

fn run_screen(how: &str, cmd_args: &[OsString]) -> i32 {
    if cmd_args.is_empty() {
        eprintln!("usage: stillfail-job {how} <command>...");
        return 2;
    }
    let screen_url = std::env::var("STILLFAIL_JOB_SCREEN").unwrap_or_default();
    if screen_url.is_empty() {
        return spawn_and_wait(&cmd_args[0], &cmd_args[1..]);
    }
    let token = std::env::var("STILLFAIL_JOB_TOKEN").unwrap_or_default();
    let pid = std::process::id();
    let mut stderr = io::stderr().lock();
    let acquired = acquire_screen(
        how,
        pid,
        |body| http_post(&screen_url, &token, body, HTTP_TIMEOUT),
        std::thread::sleep,
        &mut stderr,
    );
    drop(stderr);
    let has_claim = match acquired {
        Ok(claimed) => claimed,
        Err(code) => return code,
    };

    if how == "show" {
        if has_claim {
            let _ = http_post(&screen_url, &token, format!("give {pid}").as_bytes(), HTTP_TIMEOUT);
        }
        return spawn_and_wait(&cmd_args[0], &cmd_args[1..]);
    }

    let guard = if has_claim { Some(ScreenGuard::arm(screen_url, token, pid)) } else { None };
    let code = spawn_and_wait(&cmd_args[0], &cmd_args[1..]);
    if let Some(guard) = guard {
        guard.give_once(HTTP_TIMEOUT);
    }
    code
}

/// Polls `/jobs/screen` with `take <pid>` until granted, errored, or unreachable for 60 consecutive attempts.
/// Returns `Ok(true)` when the station granted the screen, `Ok(false)` when falling back after a minute without an
/// answer, or `Err(1)` when the station explicitly rejected the request.
fn acquire_screen<F, S, W>(how: &str, pid: u32, mut post: F, mut sleep: S, err: &mut W) -> Result<bool, i32>
where
    F: FnMut(&[u8]) -> Result<HttpResponse, String>,
    S: FnMut(Duration),
    W: Write,
{
    let take = format!("take {pid}");
    let mut told = false;
    let mut was = String::new();
    let mut unheard: u32 = 0;

    loop {
        match post(take.as_bytes()) {
            Ok(resp) if !resp.body.is_empty() => {
                if let Ok(json) = serde_json::from_slice::<Value>(&resp.body) {
                    match json.get("screen").and_then(Value::as_str) {
                        Some("yours") => return Ok(true),
                        Some("waiting") => {
                            unheard = 0;
                            let who = json
                                .get("who")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("another task has it");
                            if !told || who != was {
                                let _ = writeln!(err, "stillfail-job {how}: waiting for the screen ({who})");
                                told = true;
                                was.clear();
                                was.push_str(who);
                            }
                        }
                        _ if json.get("error").is_some() => {
                            let said = String::from_utf8_lossy(&resp.body);
                            let _ = writeln!(err, "stillfail-job screen: {}", said.trim());
                            return Err(1);
                        }
                        _ => {
                            unheard += 1;
                            if unheard >= UNHEARD_LIMIT {
                                let _ = writeln!(
                                    err,
                                    "stillfail-job screen: the station has not answered for a minute; running it without waiting for the screen"
                                );
                                return Ok(false);
                            }
                        }
                    }
                } else {
                    unheard += 1;
                    if unheard >= UNHEARD_LIMIT {
                        let _ = writeln!(
                            err,
                            "stillfail-job screen: the station has not answered for a minute; running it without waiting for the screen"
                        );
                        return Ok(false);
                    }
                }
            }
            _ => {
                unheard += 1;
                if unheard >= UNHEARD_LIMIT {
                    let _ = writeln!(
                        err,
                        "stillfail-job screen: the station has not answered for a minute; running it without waiting for the screen"
                    );
                    return Ok(false);
                }
            }
        }
        sleep(Duration::from_secs(1));
    }
}

struct ScreenClaim {
    url: String,
    token: String,
    pid: u32,
    given: AtomicBool,
}

static ACTIVE_SCREEN_CLAIM: OnceLock<ScreenClaim> = OnceLock::new();

struct ScreenGuard;

impl ScreenGuard {
    fn arm(url: String, token: String, pid: u32) -> Self {
        let _ = ACTIVE_SCREEN_CLAIM.set(ScreenClaim { url, token, pid, given: AtomicBool::new(false) });
        #[cfg(windows)]
        {
            // SAFETY: `ctrl_handler` has the Win32 `PHANDLER_ROUTINE` signature and only uses static atomic state.
            unsafe {
                windows_sys::Win32::System::Console::SetConsoleCtrlHandler(Some(ctrl_handler), 1);
            }
        }
        ScreenGuard
    }

    fn give_once(&self, timeout: Duration) {
        release_active_screen(timeout);
    }
}

impl Drop for ScreenGuard {
    fn drop(&mut self) {
        release_active_screen(HTTP_TIMEOUT);
    }
}

fn release_active_screen(timeout: Duration) {
    if let Some(claim) = ACTIVE_SCREEN_CLAIM.get()
        && !claim.given.swap(true, Ordering::SeqCst)
    {
        let body = format!("give {}", claim.pid);
        let _ = http_post(&claim.url, &claim.token, body.as_bytes(), timeout);
    }
}

#[cfg(windows)]
unsafe extern "system" fn ctrl_handler(_ctrl_type: u32) -> i32 {
    release_active_screen(CTRL_GIVE_TIMEOUT);
    // Let Windows proceed with its default termination handler.
    0
}

fn spawn_and_wait(program: &OsStr, args: &[OsString]) -> i32 {
    #[cfg(windows)]
    let mut cmd = crate::sys::prepare_job_command(program, args);
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = std::process::Command::new(program);
        c.args(args);
        c
    };

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            eprintln!("stillfail-job: {}: {e}", program.to_string_lossy());
            return match e.kind() {
                io::ErrorKind::NotFound => 127,
                io::ErrorKind::PermissionDenied => 126,
                _ => 1,
            };
        }
    };
    match child.wait() {
        Ok(status) => {
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                status.code().or_else(|| status.signal().map(|s| 128 + s)).unwrap_or(1)
            }
            #[cfg(not(unix))]
            {
                status.code().unwrap_or(1)
            }
        }
        Err(e) => {
            eprintln!("stillfail-job: wait failed: {e}");
            1
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct HttpUrl {
    host: String,
    port: u16,
    path: String,
    bracketed: bool,
}

impl HttpUrl {
    fn host_header(&self) -> String {
        let host = if self.bracketed { format!("[{}]", self.host) } else { self.host.clone() };
        if self.port == 80 { host } else { format!("{host}:{}", self.port) }
    }
}

fn parse_http_url(raw: &str) -> Result<HttpUrl, String> {
    if raw.chars().any(|c| c.is_control() || c.is_ascii_whitespace()) {
        return Err("invalid URL: contains whitespace or control characters".into());
    }
    let rest = raw
        .get(..7)
        .filter(|prefix| prefix.eq_ignore_ascii_case("http://"))
        .map(|_| &raw[7..])
        .ok_or_else(|| format!("unsupported URL scheme (expected http://): {raw}"))?;

    let split = rest.find(['/', '?']).unwrap_or(rest.len());
    let authority = &rest[..split];
    let path = if split == rest.len() {
        "/".to_string()
    } else if rest.as_bytes()[split] == b'?' {
        format!("/{}", &rest[split..])
    } else {
        rest[split..].to_string()
    };

    if authority.is_empty() {
        return Err(format!("missing host in URL: {raw}"));
    }

    let (host, port, bracketed) = if let Some(after_open) = authority.strip_prefix('[') {
        let close = after_open.find(']').ok_or_else(|| format!("unclosed IPv6 host in URL: {raw}"))?;
        let host = &after_open[..close];
        let tail = &after_open[close + 1..];
        let port = if tail.is_empty() {
            80
        } else if let Some(p) = tail.strip_prefix(':') {
            p.parse::<u16>().map_err(|_| format!("invalid port in URL: {raw}"))?
        } else {
            return Err(format!("invalid host in URL: {raw}"));
        };
        (host.to_string(), port, true)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p.parse::<u16>().map_err(|_| format!("invalid port in URL: {raw}"))?;
        (h.to_string(), port, false)
    } else {
        (authority.to_string(), 80, false)
    };

    if host.is_empty() {
        return Err(format!("missing host in URL: {raw}"));
    }
    Ok(HttpUrl { host, port, path, bracketed })
}

#[derive(Debug, PartialEq, Eq)]
struct HttpResponse {
    status: u16,
    body: Vec<u8>,
}

fn http_post(url: &str, token: &str, body: &[u8], timeout: Duration) -> Result<HttpResponse, String> {
    let parsed = parse_http_url(url)?;
    let addrs: Vec<_> = (parsed.host.as_str(), parsed.port)
        .to_socket_addrs()
        .map_err(|e| format!("failed to resolve {}:{}: {e}", parsed.host, parsed.port))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("no addresses resolved for {}:{}", parsed.host, parsed.port));
    }

    let mut last_err = None;
    let mut stream = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(s) => {
                stream = Some(s);
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }
    let mut stream = stream.ok_or_else(|| {
        format!(
            "failed to connect to {}:{}: {}",
            parsed.host,
            parsed.port,
            last_err.map(|e| e.to_string()).unwrap_or_else(|| "unknown error".into())
        )
    })?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let clean_token: String = token.chars().filter(|&c| c != '\r' && c != '\n').collect();
    let head = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        parsed.path,
        parsed.host_header(),
        clean_token,
        body.len(),
    );
    stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body)).and_then(|_| stream.flush()).map_err(|e| format!("write failed: {e}"))?;

    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let keep = n.min(MAX_RESPONSE_BYTES.saturating_sub(raw.len()));
                raw.extend_from_slice(&buf[..keep]);
                if raw.len() >= MAX_RESPONSE_BYTES {
                    break;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("read failed: {e}")),
        }
    }
    parse_http_response(&raw)
}

fn parse_http_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let (head_bytes, body_bytes) = if let Some(pos) = find_subslice(raw, b"\r\n\r\n") {
        (&raw[..pos], &raw[pos + 4..])
    } else if let Some(pos) = find_subslice(raw, b"\n\n") {
        (&raw[..pos], &raw[pos + 2..])
    } else {
        return Err("malformed HTTP response: missing header terminator".into());
    };

    let head = String::from_utf8_lossy(head_bytes);
    let mut lines = head.lines();
    let status_line = lines.next().ok_or_else(|| "malformed HTTP response: empty".to_string())?;
    let mut parts = status_line.split_whitespace();
    let proto = parts.next().unwrap_or("");
    if !proto.starts_with("HTTP/") {
        return Err(format!("malformed HTTP status line: {status_line}"));
    }
    let status = parts
        .next()
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("invalid HTTP status code: {status_line}"))?;

    let mut chunked = false;
    for line in lines {
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("transfer-encoding")
            && value.to_ascii_lowercase().split(',').any(|v| v.trim() == "chunked")
        {
            chunked = true;
        }
    }

    let body = if chunked { decode_chunked(body_bytes)? } else { body_bytes.to_vec() };
    Ok(HttpResponse { status, body })
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn decode_chunked(mut input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let Some(crlf) = find_subslice(input, b"\r\n") else {
            return Err("malformed chunked response: missing size terminator".into());
        };
        let size_line = std::str::from_utf8(&input[..crlf]).map_err(|_| "invalid chunk size encoding".to_string())?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16).map_err(|_| format!("invalid chunk size: {size_hex}"))?;
        input = &input[crlf + 2..];
        if size == 0 {
            break;
        }
        if input.len() < size + 2 {
            return Err("truncated chunked response".into());
        }
        out.extend_from_slice(&input[..size]);
        if &input[size..size + 2] != b"\r\n" {
            return Err("malformed chunked response: missing chunk terminator".into());
        }
        input = &input[size + 2..];
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ipv4_ipv6_and_query_urls() {
        assert_eq!(
            parse_http_url("http://127.0.0.1:43210/jobs/notify").unwrap(),
            HttpUrl { host: "127.0.0.1".into(), port: 43210, path: "/jobs/notify".into(), bracketed: false }
        );
        assert_eq!(
            parse_http_url("http://[::1]:8080/jobs/screen?x=1").unwrap(),
            HttpUrl { host: "::1".into(), port: 8080, path: "/jobs/screen?x=1".into(), bracketed: true }
        );
        assert_eq!(
            parse_http_url("http://localhost").unwrap(),
            HttpUrl { host: "localhost".into(), port: 80, path: "/".into(), bracketed: false }
        );
        assert_eq!(parse_http_url("http://[::1]:8080/a").unwrap().host_header(), "[::1]:8080");
        assert!(parse_http_url("https://127.0.0.1/a").is_err());
        assert!(parse_http_url("http://127.0.0.1/a\r\nX-Bad: 1").is_err());
        assert!(parse_http_url("http://127.0.0.1/a HTTP/1.1").is_err());
        assert!(parse_http_url("http://127.0.0.1/a\tb").is_err());
        assert!(parse_http_url("http://127.0.0.1/a\x00b").is_err());
    }

    #[test]
    fn parses_plain_and_chunked_http_responses() {
        let plain = b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        assert_eq!(parse_http_response(plain).unwrap(), HttpResponse { status: 200, body: b"{\"ok\":true}".to_vec() });

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"scr\r\nb\r\neen\":\"yours\"}\r\n0\r\n\r\n";
        let chunked_fixed = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"scr\r\nd\r\neen\":\"yours\"}\r\n0\r\n\r\n";
        assert!(parse_http_response(chunked).is_err());
        assert_eq!(
            parse_http_response(chunked_fixed).unwrap(),
            HttpResponse { status: 200, body: b"{\"screen\":\"yours\"}".to_vec() }
        );
    }

    #[test]
    fn joins_notify_args_verbatim_with_single_spaces() {
        let args: Vec<OsString> = ["PR #10794", "100% & \"ok\" ^ <done>\nnext"].into_iter().map(OsString::from).collect();
        assert_eq!(join_notify_args(&args), "PR #10794 100% & \"ok\" ^ <done>\nnext");
    }

    #[test]
    fn acquire_screen_dedups_waiting_messages_and_handles_holder_change() {
        let mut replies = vec![
            Ok(HttpResponse { status: 200, body: br#"{"screen":"waiting","place":1,"who":"shots (a)"}"#.to_vec() }),
            Ok(HttpResponse { status: 200, body: br#"{"screen":"waiting","place":1,"who":"shots (a)"}"#.to_vec() }),
            Ok(HttpResponse { status: 200, body: br#"{"screen":"waiting","place":1,"who":"build (b)"}"#.to_vec() }),
            Ok(HttpResponse { status: 200, body: br#"{"screen":"yours"}"#.to_vec() }),
        ]
        .into_iter();
        let mut sleeps = 0;
        let mut err = Vec::new();
        let claimed = acquire_screen(
            "screen",
            42,
            |body| {
                assert_eq!(body, b"take 42");
                replies.next().unwrap()
            },
            |_| sleeps += 1,
            &mut err,
        )
        .unwrap();
        assert!(claimed);
        assert_eq!(sleeps, 3);
        assert_eq!(
            String::from_utf8(err).unwrap(),
            "stillfail-job screen: waiting for the screen (shots (a))\nstillfail-job screen: waiting for the screen (build (b))\n"
        );
    }

    #[test]
    fn acquire_screen_exits_on_station_error_and_falls_back_after_minute_unheard() {
        let mut err = Vec::new();
        let res = acquire_screen(
            "screen",
            7,
            |_| Ok(HttpResponse { status: 400, body: br#"{"error":"unknown job"}"#.to_vec() }),
            |_| {},
            &mut err,
        );
        assert_eq!(res, Err(1));
        assert_eq!(String::from_utf8(err).unwrap(), "stillfail-job screen: {\"error\":\"unknown job\"}\n");

        let mut err = Vec::new();
        let mut tries = 0;
        let res = acquire_screen(
            "screen",
            7,
            |_| {
                tries += 1;
                Err("connection refused".into())
            },
            |_| {},
            &mut err,
        )
        .unwrap();
        assert!(!res);
        assert_eq!(tries, UNHEARD_LIMIT);
        assert!(String::from_utf8(err).unwrap().contains("has not answered for a minute"));
    }

    #[test]
    fn detects_job_cli_argv0() {
        assert!(is_invoked_as_job_cli(Some(OsStr::new("stillfail-job"))));
        assert!(is_invoked_as_job_cli(Some(OsStr::new("stillfail-job.exe"))));
        assert!(is_invoked_as_job_cli(Some(OsStr::new("/tmp/jobs/bin/STILLFAIL-JOB.EXE"))));
        #[cfg(windows)]
        assert!(is_invoked_as_job_cli(Some(OsStr::new("C:\\Users\\x\\.stillfail\\jobs\\bin\\STILLFAIL-JOB.EXE"))));
        assert!(!is_invoked_as_job_cli(Some(OsStr::new("stillfail-runner.exe"))));
    }
}
