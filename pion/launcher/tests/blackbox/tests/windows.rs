#![cfg(windows)]

//! The launcher run directly, or as Windows' scheduled task runs it (stillfail-station-w, its child stillfail-station), with a
//! Rust stand-in for the Pion station and no Node in the release. What these tests decide is the code's, not the
//! machine's speed's: they wait for what the processes do.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::Value;

const IN_APP: &str = "mesh/target/release";

fn launcher() -> String {
    std::env::var("STILLFAIL_LAUNCHER_TEST_BIN")
        .expect("STILLFAIL_LAUNCHER_TEST_BIN must be set to the stillfail-station binary")
}

fn wrapper() -> String {
    std::env::var("STILLFAIL_LAUNCHER_TEST_BIN_W")
        .expect("STILLFAIL_LAUNCHER_TEST_BIN_W must be set to the stillfail-station-w binary")
}

/// A test's directory: data, and a release (app).
struct Station {
    dir: PathBuf,
    data: PathBuf,
    app: PathBuf,
    wrapper: Option<Child>,
}

impl Station {
    fn empty(name: &str) -> Station {
        let dir = std::env::temp_dir().join(format!("launcher-win-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (data, app) = (dir.join("data"), dir.join("app"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("config.json"), r#"{"http":{"port":0}}"#).unwrap();
        Station { dir, data, app, wrapper: None }
    }

    fn file(&self, rel: &str) -> String {
        std::fs::read_to_string(self.data.join(rel)).unwrap_or_default()
    }

    fn said(&self) -> Option<Value> {
        serde_json::from_str(&self.file("run/station.json")).ok()
    }

    /// Done once `what` holds; says what the station said and logged when it does not within long (a test's limit).
    fn until(&self, what: &str, mut f: impl FnMut(&Station) -> bool) {
        let started = Instant::now();
        while !f(self) {
            if started.elapsed() > Duration::from_secs(120) {
                panic!("{what}: not so\nstillfail.log:\n{}", self.file("stillfail.log"));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// `{"op": op}` on the launcher's own pipe (the installer's way).
    fn ask(&self, pid: u64, op: &str) {
        Self::request(pid, op).unwrap();
    }

    fn request(pid: u64, op: &str) -> std::io::Result<()> {
        let mut pipe = std::fs::OpenOptions::new().write(true).open(format!(r"\\.\pipe\stillfail-launcher-{pid}"))?;
        writeln!(pipe, "{{\"op\":\"{op}\"}}")
    }
}

impl Drop for Station {
    fn drop(&mut self) {
        if let Some(mut wrapper) = self.wrapper.take() {
            // Give the launcher a chance to reap the station even if an assertion failed.
            let direct = u64::from(wrapper.id());
            let launcher = self.said().and_then(|j| j["pid"].as_u64()).filter(|&pid| pid != direct);
            if matches!(wrapper.try_wait(), Ok(None))
                && (launcher.is_some_and(|pid| Self::request(pid, "stop").is_ok()) || Self::request(direct, "stop").is_ok())
            {
                let start = Instant::now();
                self.until("launcher cleanup", |_| {
                    !matches!(wrapper.try_wait(), Ok(None)) || start.elapsed() >= Duration::from_secs(5)
                });
            }
            // Closing the launcher also releases its pipe. The stand-in exits on EOF.
            let _ = wrapper.kill();
            let _ = wrapper.wait();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// The serving process reports its pid, optional build, and endpoint.
fn answer(port: u16) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let mut said = String::new();
    stream.read_to_string(&mut said).unwrap();
    said.trim().to_string()
}

fn alive(pid: u64) -> bool {
    let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
}

const BREAKER: &str = "run/engine-circuit-breaker.json";
const PION: &str = "station/stillfail-station-pion.exe";

// Like the shipped station, the same executable reports the BUILD beside its station directory.
// A saved slot must be able to run without the original release.
const STAND_IN: &str = r##"
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::PathBuf;

fn arg(name: &str) -> PathBuf {
    env::args_os().skip_while(|v| v != name).nth(1).unwrap().into()
}

fn serve(reply: String) -> io::Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let _ = stream.write_all(reply.as_bytes());
        }
    });
    Ok(port)
}

fn main() -> io::Result<()> {
    let root = env::current_exe()?;
    let text = fs::read_to_string(root.parent().unwrap().parent().unwrap().join("BUILD"))?;
    let build = text.trim();
    if env::args().nth(1).as_deref() == Some("--version") {
        println!("stillfail-station-pion 0.1.{build} roles:whole commands:status");
        return Ok(());
    }
    let data = arg("--data");
    writeln!(OpenOptions::new().create(true).append(true).open(data.join("starts"))?, "{build}")?;
    if data.join(format!("crash-{build}")).exists() {
        std::process::exit(1);
    }
    let pid = std::process::id();
    let ports = if env::args().any(|a| a == "--launcher-ports") { arg("--launcher-ports") } else { PathBuf::new() };
    writeln!(OpenOptions::new().create(true).append(true).open(data.join("pion-ports"))?, "{pid} {build} {}", ports.display())?;
    let admin = serve(format!("{pid} {build} admin\n"))?;
    let mcp = serve(format!("{pid} {build} mcp\n"))?;
    let mut pipe = OpenOptions::new().read(true).write(true).open(arg("--launcher-pipe"))?;
    writeln!(pipe, r#"{{"ready":true,"version":"0.1.{build}"}}"#)?;
    if data.join(format!("exit-ready-{build}")).exists() {
        pipe.flush()?;
        std::process::exit(1);
    }
    writeln!(pipe, r#"{{"serving":"admin","port":{admin}}}"#)?;
    writeln!(pipe, r#"{{"serving":"mcp","port":{mcp}}}"#)?;
    pipe.flush()?;
    let mut reader = BufReader::new(pipe);
    let mut line = String::new();
    while reader.read_line(&mut line)? > 0 {
        if line.contains(r#""carried""#) {
            write!(OpenOptions::new().create(true).append(true).open(data.join("carried"))?, "{pid} {build} {line}")?;
        }
        if line.contains(r#""hup""#) {
            if let Ok(msg) = fs::read_to_string(data.join("pipe-on-hup")) {
                reader.get_mut().write_all(msg.as_bytes())?;
                reader.get_mut().flush()?;
            }
        }
        if line.contains(r#""handover""#) {
            if env::args().any(|a| a == "--launcher-carries") {
                writeln!(reader.get_mut(), r#"{{"carry":{{"from":{pid},"build":"{build}"}}}}"#)?;
                reader.get_mut().flush()?;
            }
            break;
        }
        if line.contains(r#""stop""#) {
            break;
        }
        if line.contains(r#""drain""#) {
            std::process::exit(1);
        }
        line.clear();
    }
    Ok(())
}
"##;

fn stand_in(dir: &Path) -> &'static [u8] {
    // The first test owns the compiler output. Keep the bytes after its directory goes away.
    static EXE: OnceLock<PathBuf> = OnceLock::new();
    static IMAGE: OnceLock<Vec<u8>> = OnceLock::new();
    IMAGE.get_or_init(|| {
        let exe = EXE.get_or_init(|| {
            let src = dir.join("station.rs");
            let exe = dir.join("stillfail-station-pion.exe");
            std::fs::write(&src, STAND_IN).unwrap();
            assert!(Command::new("rustc").arg("--edition=2021").arg(src).arg("-o").arg(&exe).status().unwrap().success());
            exe
        });
        std::fs::read(exe).unwrap()
    })
}

const UPDATER_STAND_IN: &str = r##"
use std::{fs, io::{self, Write}, path::Path};

fn main() -> io::Result<()> {
    let args: Vec<_> = std::env::args().collect();
    let state = Path::new(&args[args.iter().position(|a| a == "--state-dir").unwrap() + 1]);
    fs::create_dir_all(state)?;
    let mut log = fs::OpenOptions::new().create(true).append(true).open(state.join("calls.log"))?;
    writeln!(log, "{}", args[1..].join("\t"))?;
    let count = state.join("count");
    let call = fs::read_to_string(&count).unwrap_or_default().parse::<u64>().unwrap_or(0);
    fs::write(count, (call + 1).to_string())?;
    match call {
        0 => {
            println!("not-json");
            std::process::exit(1);
        }
        2 => println!("{}", r#"{"ok":true,"update":true,"version":"0.1.16819","env":{"STILLFAIL_ORIGIN":"http://127.0.0.1:9","STILLFAIL_RELEASE_SHA256":"abc"}}"#),
        _ => println!("{}", r#"{"ok":true,"update":false}"#),
    }
    Ok(())
}
"##;

fn updater_stand_in(dir: &Path) -> &'static [u8] {
    static IMAGE: OnceLock<Vec<u8>> = OnceLock::new();
    IMAGE.get_or_init(|| {
        let src = dir.join("updater.rs");
        let exe = dir.join("stillfail-updater.exe");
        std::fs::write(&src, UPDATER_STAND_IN).unwrap();
        assert!(Command::new("rustc").arg("--edition=2021").arg(src).arg("-o").arg(&exe).status().unwrap().success());
        std::fs::read(exe).unwrap()
    })
}

impl Station {
    fn pion_release(&self, build: u32) {
        self.pion_release_with(build, b"");
    }

    /// `extra`: bytes after the launcher's own, another launcher to a hash and the same to Windows, as an update's.
    fn pion_release_with(&self, build: u32, extra: &[u8]) {
        std::fs::create_dir_all(self.app.join("station")).unwrap();
        std::fs::create_dir_all(self.app.join(IN_APP)).unwrap();
        let mut image = std::fs::read(launcher()).unwrap();
        image.extend_from_slice(extra);
        std::fs::write(self.app.join(IN_APP).join("stillfail-station.exe"), image).unwrap();
        std::fs::copy(wrapper(), self.app.join(IN_APP).join("stillfail-station-w.exe")).unwrap();
        std::fs::write(self.app.join("BUILD"), format!("{build}\n")).unwrap();
        std::fs::write(self.app.join("VERSION"), format!("0.1.{build}")).unwrap();
        let mut image = stand_in(&self.dir).to_vec();
        // Windows identifies a release by file size and write time. Make the size distinct too.
        let pad = usize::try_from(build.saturating_sub(16817)).unwrap_or(0);
        image.resize(image.len() + pad, 0);
        std::fs::write(self.app.join(PION), image).unwrap();
        assert!(!self.app.join("node/node.exe").exists() && !self.app.join("station/main.js").exists());
    }

    fn pion_command(&self, exe: impl AsRef<std::ffi::OsStr>) -> Command {
        let mut command = Command::new(exe);
        command
            .args(["run", "--app"]).arg(&self.app).arg("--data").arg(&self.data).args(["--port", "0"])
            .env_remove("STILLFAIL_NODE")
            .env_remove("STILLFAIL_UPDATER_BIN")
            .env_remove("STILLFAIL_CONFIG")
            .env_remove("STILLFAIL_STATION_ENGINE")
            .env_remove("STILLFAIL_STATION_ENGINE_STRICT")
            .env_remove("STILLFAIL_STATION_PION")
            .env_remove("STILLFAIL_LAUNCHER_FOLLOWED")
            .env_remove("STILLFAIL_DATA")
            .env("STILLFAIL_NO_RESCUE", "1")
            .stdin(Stdio::null());
        command
    }

    fn start_pion_wrapped(&mut self) {
        self.wrapper = Some(self.pion_command(self.app.join(IN_APP).join("stillfail-station-w.exe")).spawn().unwrap());
    }

    fn start_pion(&mut self) -> u64 {
        self.start_pion_with_times("backoff=10,backoff_max=20,stable=200,heal_backoff=50,heal_backoff_max=160,heal_retry=500,heal_retry_max=2000")
    }

    fn start_pion_with_times(&mut self, times: &str) -> u64 {
        let child = self.pion_command(self.app.join(IN_APP).join("stillfail-station.exe"))
            .env("STILLFAIL_LAUNCHER_TIMES", times)
            .stderr(std::fs::OpenOptions::new().create(true).append(true).open(self.data.join("stillfail.log")).unwrap())
            .spawn().unwrap();
        let pid = child.id();
        self.wrapper = Some(child);
        u64::from(pid)
    }

    fn pion_ports(&self, build: u32) -> (u16, u16) {
        let log = self.file("pion-ports");
        let build = build.to_string();
        let line = log.lines().rev().find(|line| line.split_whitespace().nth(1) == Some(build.as_str())).expect(&log);
        let (mcp, admin) = line.split_whitespace().nth(2).unwrap().split_once(',').unwrap();
        (mcp.parse().unwrap(), admin.parse().unwrap())
    }

    fn pion_update(&self, first: u64) {
        std::fs::rename(&self.app, self.dir.join("app.old-1")).unwrap();
        self.pion_release_with(16818, b"another pion launcher");
        self.ask(first, "handover");
    }

    fn check_pion_handover(&self, ports: (u16, u16), old: u32) {
        assert_eq!(self.pion_ports(16818), ports);
        let new = pion_answers(ports, 16818);
        assert_ne!(new, old);
        let prefix = format!("{new} 16818 ");
        self.until("new Pion received the old Pion's state", |s| {
            s.file("carried").lines().filter_map(|line| line.strip_prefix(&prefix)).any(|line| {
                serde_json::from_str::<Value>(line).is_ok_and(|msg| {
                    msg["op"] == "carried" && msg["carried"]["from"] == old && msg["carried"]["build"] == "16817"
                })
            })
        });
    }

    fn stop_pion(&mut self) {
        let pid = u64::from(self.wrapper.as_ref().unwrap().id());
        self.ask(pid, "stop");
        self.await_pid_gone("launcher stopped", pid);
        let status = self.wrapper.as_mut().unwrap().wait().unwrap();
        self.wrapper = None;
        assert!(status.success(), "{}", self.file("stillfail.log"));
    }

    fn json(&self, path: &str) -> Value {
        serde_json::from_str(&self.file(path)).unwrap_or_default()
    }

    fn events(&self) -> Vec<Value> {
        self.file("run/launcher-events.jsonl").lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
    }

    fn event(&self, kind: &str) -> Option<Value> {
        self.file("run/launcher-events.jsonl").lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).find(|e| e["kind"] == kind)
    }

    fn await_event(&self, what: &str, kind: &str) {
        self.until(what, |s| s.event(kind).is_some());
    }

    fn serving(&self, pid: u64, version: &str) -> bool {
        self.said().is_some_and(|j| j["pid"] == pid && j["version"] == version && j["startedAt"].as_u64().unwrap_or_default() > 0)
    }

    fn save_pion(&self, pid: u64, version: &str) {
        self.until("Pion serving and saved", |s| s.serving(pid, version) && s.json("run/pion-last-good/meta.json")["version"] == version);
    }

    fn await_pion_said(&self, what: &str, mut pred: impl FnMut(&Value) -> bool) -> Value {
        let mut got = None;
        self.until(what, |s| {
            let Some(j) = s.said() else { return false };
            if pred(&j) {
                got = Some(j);
                true
            } else {
                false
            }
        });
        got.unwrap()
    }

    fn await_pion_serving(&self, what: &str, pid: u64, version: &str) {
        self.await_pion_said(what, |j| j["pid"] == pid && j["version"] == version && j["startedAt"].as_u64().unwrap_or_default() > 0);
    }

    fn await_handoff_failed(&self) {
        self.until("failed handover", |s| s.data.join("run/handoff-failed").exists() && s.event("handoff_failed").is_some());
    }

    fn await_pion_renewed(&self, what: &str, first: u64, version: &str) -> Value {
        self.await_pion_said(what, |j| {
            j["pid"].as_u64().is_some_and(|p| p != first)
                && j["renewedFrom"].as_u64() == Some(first)
                && j["version"] == version
                && j["startedAt"].as_u64().unwrap_or_default() > 0
        })
    }

    fn await_pid_gone(&self, what: &str, pid: u64) {
        self.until(what, |_| !alive(pid));
    }

    fn await_pion_replace(
        &self,
        what: &str,
        first: u64,
        old: u32,
        mut on_poll: impl FnMut(&Station),
        mut ready: impl FnMut(&Station) -> bool,
    ) -> u32 {
        let mut new_pid = None;
        self.until(what, |s| {
            if !ready(s) {
                on_poll(s);
                return false;
            }
            let found = s.file("pion-ports").lines().find_map(|line| {
                let mut parts = line.split_whitespace();
                let pid = parts.next()?.parse::<u32>().ok()?;
                let build = parts.next()?;
                (build == "16817" && pid != old).then_some(pid)
            });
            let Some(new) = found else { return false };
            let prefix = format!("{new} 16817 ");
            let carried = s.file("carried").lines().filter_map(|line| line.strip_prefix(&prefix)).any(|line| {
                serde_json::from_str::<Value>(line).is_ok_and(|msg| {
                    msg["op"] == "carried" && msg["carried"]["from"] == old && msg["carried"]["build"] == "16817"
                })
            });
            if carried
                && s.serving(first, "0.1.16817")
                && !alive(u64::from(old))
                && s.file("stillfail.log").contains(&format!(" {new} has taken over"))
            {
                new_pid = Some(new);
                true
            } else {
                false
            }
        });
        new_pid.unwrap()
    }

    fn upgraded(name: &str) -> Station {
        let mut s = Station::empty(name);
        s.pion_release(16817);
        let pid = s.start_pion();
        s.save_pion(pid, "0.1.16817");
        assert_eq!(s.file("run/pion-last-good/BUILD").trim(), "16817");
        s.stop_pion();
        // The saved executable can be a hard link. Replace the release without writing through it.
        std::fs::rename(&s.app, s.dir.join("old")).unwrap();
        s.pion_release(16818);
        s
    }
}

#[test]
fn windows_new_pion_that_exits_before_it_took_over_is_said_failed_and_the_release_before_serves() {
    let mut s = Station::empty("exit-not-taken");
    s.pion_release(16817);
    std::fs::write(s.data.join("exit-ready-16818"), "1").unwrap();
    let pid = s.start_pion_with_times("backoff=10,backoff_max=20,stable=200,rollback=3000");
    s.await_pion_serving("the first release serving", pid, "0.1.16817");
    let first = s.said().unwrap();
    s.pion_update(pid);
    s.await_handoff_failed();
    let why = s.file("run/handoff-failed");
    assert!(why.contains("did not take over") && why.contains("exited with 1"), "{why}");
    assert_eq!(s.said().unwrap(), first, "not said handed over");
    // What the installer does then: the release before goes back, within the wait for it.
    std::fs::rename(&s.app, s.dir.join("app.failed")).unwrap();
    std::fs::rename(s.dir.join("app.old-1"), &s.app).unwrap();
    s.await_pion_said("the release before serving again", |now| *now != first && now["version"] == "0.1.16817");
    assert_eq!(s.file("starts"), "16817\n16818\n16817\n");
    assert_eq!(s.events().iter().filter(|e| e["kind"] == "handoff_failed").count(), 1);
    s.stop_pion();
}

#[test]
fn windows_a_release_put_back_with_another_launcher_is_left_to_that_one() {
    let mut s = Station::empty("give-back");
    s.pion_release(16817);
    std::fs::write(s.data.join("exit-ready-16818"), "1").unwrap();
    let pid = s.start_pion_with_times("backoff=10,backoff_max=20,stable=200,rollback=3000");
    s.await_pion_serving("the first release serving", pid, "0.1.16817");
    s.pion_update(pid);
    s.await_handoff_failed();
    // The release before goes back, and its launcher is not the one running.
    std::fs::rename(&s.app, s.dir.join("app.failed")).unwrap();
    s.pion_release_with(16817, b"the launcher before");
    // The scheduled task starts that one after a failure.
    let status = s.wrapper.as_mut().unwrap().wait().unwrap();
    assert_eq!(status.code(), Some(1), "{}", s.file("stillfail.log"));
    assert_eq!(s.file("starts"), "16817\n16818\n", "this launcher starts it no station");
    assert!(s.file("stillfail.log").contains("the release has another launcher"), "{}", s.file("stillfail.log"));
}

#[test]
fn windows_default_pion_dual_slot_fallback_without_node() {
    let mut s = Station::upgraded("dual-slot");
    let pid = s.start_pion();
    s.save_pion(pid, "0.1.16818");
    assert_eq!(s.file("run/pion-last-good-prev/BUILD").trim(), "16817");
    std::fs::write(s.data.join("crash-16818"), "1").unwrap();
    s.ask(pid, "drain");
    s.until("previous slot serving", |s| s.serving(pid, "0.1.16817"));
    let record = s.json(BREAKER);
    assert_eq!(record["fallbackEngine"], "pion-prev");
    assert_eq!(record["pionVersion"], "0.1.16818");
    assert_eq!(record["crashes"].as_array().unwrap().len(), 3);
    assert_eq!(s.file("starts"), "16817\n16818\n16818\n16818\n16817\n");
    s.stop_pion();
}

#[test]
fn windows_no_node_same_version_transient_recovery() {
    let mut s = Station::upgraded("self-heal");
    for build in [16817, 16818] {
        std::fs::write(s.data.join(format!("crash-{build}")), "1").unwrap();
    }
    let pid = s.start_pion();
    s.await_event("no engine available", "engine_self_heal_waiting");
    let breaker = s.file(BREAKER);
    assert_eq!(s.json(BREAKER)["fallbackEngine"], "none");
    assert_eq!(s.said().unwrap()["pid"], pid);
    assert!(s.file("starts").starts_with("16817\n16818\n16818\n16818\n16817\n16817\n16817\n"));
    s.await_event("first retry failed", "engine_self_heal_retry_failed");
    let failure = s.event("engine_self_heal_retry_failed").unwrap();
    assert_eq!(failure["delayMs"], 1000);
    assert_eq!(failure["pionVersion"], "0.1.16818");
    assert_eq!(s.file(BREAKER), breaker);
    assert!(s.wrapper.as_mut().unwrap().try_wait().unwrap().is_none());

    std::fs::remove_file(s.data.join("crash-16818")).unwrap();
    s.until("same release stable", |s| {
        s.serving(pid, "0.1.16818") && s.event("engine_self_heal_recovered").is_some_and(|e| e["pionVersion"] == "0.1.16818")
    });
    let trials: Vec<_> = s.file("run/launcher-events.jsonl").lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|e| e["kind"] == "engine_self_heal_retrying" && e["pionVersion"] == "0.1.16818")
        .map(|e| e["at"].as_u64().unwrap()).collect();
    assert!(trials.len() >= 2 && trials[1] >= trials[0] + failure["delayMs"].as_u64().unwrap() - 1, "{trials:?}");
    assert!(!s.data.join(BREAKER).try_exists().unwrap());
    s.stop_pion();
}

// An older launcher's breaker fell back to Node, and config.json names Node too: this launcher waits as with `none`, tries
// the same release again by itself, and serves.
#[test]
fn windows_a_breaker_latched_at_node_heals_itself() {
    let mut s = Station::upgraded("old-node-record");
    for build in [16817, 16818] {
        std::fs::write(s.data.join(format!("crash-{build}")), "1").unwrap();
    }
    let wait = "backoff=10,backoff_max=20,stable=200,heal_backoff=60000,heal_backoff_max=60000,heal_retry=60000,heal_retry_max=60000";
    s.start_pion_with_times(wait);
    s.await_event("no engine available", "engine_self_heal_waiting");
    s.stop_pion();
    let mut record = s.json(BREAKER);
    assert_eq!(record["fallbackEngine"], "none");
    record["fallbackEngine"] = "node".into();
    std::fs::write(s.data.join(BREAKER), record.to_string()).unwrap();
    std::fs::write(s.data.join("config.json"), r#"{"http":{"port":0},"engine":"node"}"#).unwrap();
    let starts = s.file("starts");
    std::fs::remove_file(s.data.join("crash-16818")).unwrap();
    let pid = s.start_pion_with_times("backoff=10,backoff_max=20,stable=200,heal_backoff=60000,heal_backoff_max=60000,heal_retry=300");
    s.until("the same release stable", |s| s.serving(pid, "0.1.16818") && s.event("engine_self_heal_recovered").is_some());
    assert_eq!(s.events().iter().filter(|e| e["kind"] == "engine_self_heal_waiting").count(), 2, "it waited first");
    assert_eq!(s.file("starts"), format!("{starts}16818\n"), "one try");
    assert!(!s.data.join(BREAKER).try_exists().unwrap());
    assert!(s.file("stillfail.log").contains("the setting that picks the station engine \"node\" no longer does anything; starting Pion"));
    s.stop_pion();
}

fn pion_answers((mcp, admin): (u16, u16), build: u32) -> u32 {
    let reply = answer(admin);
    let pid = reply.split_whitespace().next().unwrap().parse::<u32>().unwrap();
    assert_eq!(reply, format!("{pid} {build} admin"));
    assert_eq!(answer(mcp), format!("{pid} {build} mcp"));
    pid
}

#[test]
fn windows_pion_update_with_another_launcher_renews_ports_carry_and_lock_without_node() {
    let mut station = Station::empty("pion-renew");
    station.pion_release_with(16817, b"");
    station.start_pion_wrapped();
    let serving = |s: &Station, version: &str| {
        s.said().is_some_and(|j| j["version"] == version && j["startedAt"].as_u64().unwrap_or_default() > 0)
    };
    let first = station
        .await_pion_said("first Pion serving", |j| j["version"] == "0.1.16817" && j["startedAt"].as_u64().unwrap_or_default() > 0)["pid"]
        .as_u64()
        .unwrap();
    let ports = station.pion_ports(16817);
    let old = pion_answers(ports, 16817);

    station.pion_update(first);
    station.until("new Pion serving", |s| serving(s, "0.1.16818"));
    let said = station.said().unwrap();
    let second = said["pid"].as_u64().unwrap();
    assert_ne!(second, first, "{said}");
    assert_eq!(said["renewedFrom"].as_u64(), Some(first), "{said}");
    station.check_pion_handover(ports, old);
    station.await_pid_gone("first launcher exited", first);
    assert!(station.wrapper.as_mut().unwrap().try_wait().unwrap().is_none());

    let held = station.pion_command(launcher()).stdout(Stdio::null()).stderr(Stdio::null()).status().unwrap();
    assert_eq!(held.code(), Some(3), "the new launcher holds station.lock");
    station.ask(second, "stop");
    station.await_pid_gone("wrapper stopped", second);
    let status = station.wrapper.as_mut().unwrap().wait().unwrap();
    let log = station.file("stillfail.log");
    assert_eq!(status.code(), Some(0), "{log}");
    assert!(log.contains("takes the place of launcher"), "{log}");
    assert!(log.contains("handing over from"), "{log}");
}

#[test]
fn windows_pion_handover_without_renew_preserves_launcher_ports_and_carry_without_node() {
    let mut station = Station::empty("pion-norenew");
    station.pion_release_with(16817, b"");
    let first = station.start_pion();
    station.await_pion_serving("first Pion serving", first, "0.1.16817");
    let ports = station.pion_ports(16817);
    let old = pion_answers(ports, 16817);

    station.pion_update(first);
    station.await_pion_serving("new Pion serving", first, "0.1.16818");
    let said = station.said().unwrap();
    assert_eq!(said["pid"], first, "{said}");
    assert!(said.get("renewedFrom").is_none(), "{said}");
    station.check_pion_handover(ports, old);
    station.stop_pion();
}

#[test]
fn windows_pion_restart_front_hands_over_without_renew() {
    let mut station = Station::empty("pion-restart-front");
    station.pion_release(16817);
    station.start_pion_wrapped();
    let first = station
        .await_pion_said("first Pion serving", |j| j["version"] == "0.1.16817" && j["startedAt"].as_u64().unwrap_or_default() > 0)["pid"]
        .as_u64()
        .unwrap();
    let ports = station.pion_ports(16817);
    let old = pion_answers(ports, 16817);

    // Put another launcher image on disk while STILLFAIL_LAUNCHER_FOLLOWED is set:
    // restartFront must hand over the station without renewing the launcher.
    std::fs::rename(&station.app, station.dir.join("app.old-1")).unwrap();
    station.pion_release_with(16817, b"another pion launcher");

    std::fs::write(station.data.join("pipe-on-hup"), "{\"restartFront\":true}\n").unwrap();
    station.ask(first, "hup");
    let new = station.await_pion_replace(
        "new Pion replaced old Pion via restartFront",
        first,
        old,
        |_| {},
        |_| true,
    );
    assert_eq!(pion_answers(ports, 16817), new);
    let said = station.said().unwrap();
    assert_eq!(said["pid"], first, "{said}");
    assert!(said.get("renewedFrom").is_none(), "{said}");

    // An explicit external handover must still renew into the new launcher image.
    station.ask(first, "handover");
    let renewed = station.await_pion_renewed("external handover renewed launcher", first, "0.1.16817");
    let second = renewed["pid"].as_u64().unwrap();
    assert_ne!(second, first, "{renewed}");
    assert_eq!(renewed["renewedFrom"].as_u64(), Some(first), "{renewed}");
    assert_ne!(pion_answers(ports, 16817), new);
    station.await_pid_gone("first launcher exited", first);
    assert!(station.wrapper.as_mut().unwrap().try_wait().unwrap().is_none());

    station.ask(second, "stop");
    station.await_pid_gone("wrapper stopped", second);
    let status = station.wrapper.as_mut().unwrap().wait().unwrap();
    assert_eq!(status.code(), Some(0), "{}", station.file("stillfail.log"));
}

#[test]
fn windows_pion_mesh_unready_recovers_by_handover() {
    let mut station = Station::empty("pion-mesh-heal");
    std::fs::create_dir_all(station.data.join("mesh")).unwrap();
    std::fs::write(station.data.join("mesh/cloud.json"), r#"{"workspace":"ws-1"}"#).unwrap();
    station.pion_release(16817);
    let first = station.start_pion_with_times("backoff=10,backoff_max=20,stable=5000,mesh_unready=150,heartbeat=10000");
    station.await_pion_serving("first Pion serving", first, "0.1.16817");
    let ports = station.pion_ports(16817);
    let old = pion_answers(ports, 16817);

    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    std::fs::write(
        station.data.join("run/health.json"),
        format!(r#"{{"pid":{old},"updatedAt":{now_ms},"front":"direct","frontAttached":false}}"#),
    )
    .unwrap();
    std::fs::write(station.data.join("pipe-on-hup"), "{\"heartbeat\":true}\n").unwrap();
    let new = station.await_pion_replace(
        "new Pion replaced old Pion after mesh_unready_recover",
        first,
        old,
        |_| {
            let _ = Station::request(first, "hup");
        },
        |s| {
            s.event("mesh_unready_recover").is_some_and(|e| {
                e["pid"] == old && e["level"] == "error" && e["retries"] == 1
            })
        },
    );
    assert_eq!(pion_answers(ports, 16817), new);
    let said = station.said().unwrap();
    assert_eq!(said["pid"], first, "{said}");
    assert!(said.get("renewedFrom").is_none(), "{said}");
    station.stop_pion();
}

#[test]
fn windows_no_node_self_heal_idle_handover_and_drain() {
    let mut s = Station::upgraded("self-heal-idle");
    for build in [16817, 16818] {
        std::fs::write(s.data.join(format!("crash-{build}")), "1").unwrap();
    }
    let started = Instant::now();
    let pid = s.start_pion_with_times("backoff=10,backoff_max=20,stable=200,heal_backoff=60000,heal_backoff_max=60000,heal_retry=60000,heal_retry_max=60000");
    s.await_event("no engine available", "engine_self_heal_waiting");
    let check_idle = |s: &Station| {
        assert_eq!(s.json(BREAKER)["fallbackEngine"], "none");
        let station = s.said().unwrap();
        assert_eq!(station["pid"], pid);
        assert_eq!(station["startedAt"], 0);
        assert_eq!(station["version"], "");
    };
    check_idle(&s);
    s.ask(pid, "drain");
    s.until("idle drain", |s| s.file("run/drained").trim() == "0");

    std::fs::rename(&s.app, s.dir.join("app.old-1")).unwrap();
    s.pion_release(16819);
    std::fs::write(s.app.join(PION), b"broken-pion").unwrap();
    s.ask(pid, "handover");
    s.await_handoff_failed();
    assert!(s.file("run/handoff-failed").contains("cannot run stillfail-station-pion after update"));
    check_idle(&s);

    std::fs::rename(&s.app, s.dir.join("app.old-2")).unwrap();
    s.pion_release(16819);
    s.ask(pid, "handover");
    s.until("new release serving", |s| {
        s.serving(pid, "0.1.16819") && !s.data.join("run/handoff-failed").exists() && !s.data.join(BREAKER).exists()
    });
    assert!(started.elapsed() < Duration::from_secs(60), "handover must precede the first self-heal timer");
    let ports = s.pion_ports(16819);
    pion_answers(ports, 16819);
    s.stop_pion();
}

#[test]
fn windows_no_node_self_heal_updater_plan_and_backoff() {
    let mut s = Station::upgraded("self-heal-plan");
    // Stop the installer before it can run PowerShell or register a scheduled task.
    std::fs::remove_file(s.app.join(IN_APP).join("stillfail-station-w.exe")).unwrap();
    std::fs::create_dir_all(s.data.join("mesh")).unwrap();
    std::fs::write(s.data.join("mesh/cloud.json"), r#"{"origin":"http://127.0.0.1:9"}"#).unwrap();
    std::fs::write(s.app.join("CHANNEL"), "stable\n").unwrap();
    std::fs::create_dir_all(s.app.join("bin")).unwrap();
    std::fs::write(s.app.join("bin/install.en.ps1"), "# stand-in\n").unwrap();
    std::fs::write(s.app.join("station/stillfail-updater.exe"), updater_stand_in(&s.dir)).unwrap();
    for build in [16817, 16818] {
        std::fs::write(s.data.join(format!("crash-{build}")), "1").unwrap();
    }
    s.start_pion_with_times("backoff=10,backoff_max=20,stable=200,heal_backoff=50,heal_backoff_max=160,heal_retry=60000,heal_retry_max=60000");
    s.until("installer unavailable and next check scheduled", |s| {
        let events = s.events();
        events.iter().any(|e| e["kind"] == "engine_self_heal_failed" && e["reason"] == "cannot start self-heal installer")
            && events.iter().filter(|e| e["kind"] == "engine_self_heal_waiting").count() >= 4
    });
    let events = s.events();
    let delays: Vec<_> = events.iter().filter(|e| e["kind"] == "engine_self_heal_waiting")
        .map(|e| e["delayMs"].as_u64().unwrap()).collect();
    assert!(delays.starts_with(&[50, 100, 160, 160]), "{delays:?}");
    assert!(events.iter().any(|e| e["kind"] == "engine_self_heal_failed" && e["reason"] == "stillfail-updater station-plan failed"));
    assert!(events.iter().any(|e| e["kind"] == "engine_self_heal_checked" && e["update"] == false));

    let calls = s.file("run/updater-state/calls.log");
    assert!(calls.lines().count() >= 3, "{calls}");
    let args: Vec<_> = calls.lines().next().unwrap().split('\t').collect();
    let platform = if cfg!(target_arch = "aarch64") { "win32-arm64" } else { "win32-x64" };
    assert_eq!(args[0], "station-plan");
    for (flag, value) in [
        ("--origin", "http://127.0.0.1:9"), ("--platform", platform), ("--channel", "stable"),
        ("--lang", "en"), ("--current-build", "16818"), ("--bad-builds", "16817"),
    ] {
        assert!(args.windows(2).any(|pair| pair == [flag, value]), "{flag} {value}: {args:?}");
    }
    for (flag, name) in [("--script", "install.en.ps1"), ("--work-dir", "updater-work"), ("--state-dir", "updater-state")] {
        assert!(args.windows(2).any(|pair| pair[0] == flag && pair[1].ends_with(name)), "{flag}: {args:?}");
    }
    s.stop_pion();
}

/// The station's task in Task Scheduler, taken away as the test ends.
struct Task(String);

/// (schtasks.exe and the system's own list of processes, never PowerShell: on ARM64 each start of one takes many seconds)
fn schtasks(args: &[&str]) -> String {
    let out = Command::new("schtasks.exe").args(args).output().unwrap();
    assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

impl Drop for Task {
    fn drop(&mut self) {
        for name in [self.0.clone(), format!("{} renamed", self.0)] {
            let _ = Command::new("schtasks.exe").args(["/End", "/TN", &name]).output();
            let _ = Command::new("schtasks.exe").args(["/Delete", "/F", "/TN", &name]).output();
        }
    }
}

/// PROCESSENTRY32W.
#[repr(C)]
struct Entry {
    size: u32,
    usage: u32,
    pid: u32,
    heap: usize,
    module: u32,
    threads: u32,
    parent: u32,
    priority: i32,
    flags: u32,
    name: [u16; 260],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> isize;
    fn Process32FirstW(snapshot: isize, entry: *mut Entry) -> i32;
    fn Process32NextW(snapshot: isize, entry: *mut Entry) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn QueryFullProcessImageNameW(process: isize, flags: u32, name: *mut u16, len: *mut u32) -> i32;
    fn CloseHandle(handle: isize) -> i32;
}

/// Every process: its id, its parent's, and its program's name.
fn processes() -> Vec<(u32, u32, String)> {
    let mut all = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
        assert_ne!(snapshot, -1, "{}", std::io::Error::last_os_error());
        let mut entry: Entry = std::mem::zeroed();
        entry.size = size_of::<Entry>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry);
        while more != 0 {
            let len = entry.name.iter().position(|c| *c == 0).unwrap_or(entry.name.len());
            all.push((entry.pid, entry.parent, String::from_utf16_lossy(&entry.name[..len])));
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
    all
}

/// The path of the program a process runs; none once it ended.
fn image(pid: u32) -> Option<String> {
    let mut name = [0u16; 1024];
    let mut len = name.len() as u32;
    unsafe {
        let process = OpenProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if process == 0 {
            return None;
        }
        let ok = QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut len);
        CloseHandle(process);
        (ok != 0).then(|| String::from_utf16_lossy(&name[..len as usize]))
    }
}

impl Station {
    /// The task `name`, as the installer registers it, that runs this release on `data`.
    fn register(&self, name: &str, data: &str) {
        let xml = format!(
            r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Principals><Principal id="Author"><UserId>{}\{}</UserId><LogonType>InteractiveToken</LogonType></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries></Settings>
<Actions Context="Author"><Exec><Command>{}</Command><Arguments>run --app "{}" --data "{data}"</Arguments></Exec></Actions>
</Task>"#,
            std::env::var("USERDOMAIN").unwrap(),
            std::env::var("USERNAME").unwrap(),
            self.app.join(IN_APP).join("stillfail-station-w.exe").display(),
            self.app.display()
        );
        let file = self.dir.join("task.xml");
        std::fs::write(&file, format!("\u{feff}{xml}").encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<u8>>()).unwrap();
        schtasks(&["/Create", "/TN", name, "/XML", file.to_str().unwrap()]);
    }

    /// Registered and run.
    fn start_task(&self, name: &str) -> Task {
        let task = Task(format!("stillfail launcher test {name} {}", std::process::id()));
        std::fs::write(self.data.join("windows.json"), "{}").unwrap();
        self.register(&task.0, &self.data.display().to_string());
        schtasks(&["/Run", "/TN", &task.0]);
        task
    }

    /// The launcher that serves, another than `before`.
    fn launched(&self, before: u64) -> u64 {
        self.await_pion_said("a launcher serving", |j| {
            j["pid"].as_u64().is_some_and(|p| p != before && alive(p)) && j["startedAt"].as_u64().unwrap_or_default() > 0
        })["pid"].as_u64().unwrap()
    }

    /// The launcher that serves, another than `before`, once the task's program has let it out of its job.
    fn launched_settled(&self, before: u64) -> u64 {
        self.await_pion_said("a restarted launcher settled", |j| {
            j["startedAt"].as_u64().unwrap_or_default() > 0
                && j["pid"].as_u64().is_some_and(|p| {
                    p != before
                        && self.file("stillfail.log").contains(&format!("keeps the launcher it started again (pid {p})"))
                        && alive(p)
                })
        })["pid"].as_u64().unwrap()
    }

    /// The task's program that `launcher` is a child of.
    fn program(&self, launcher: u64) -> u64 {
        processes().iter().find(|(pid, ..)| u64::from(*pid) == launcher).unwrap().1.into()
    }

    /// How many launchers of its release there are.
    fn launchers(&self) -> usize {
        let dir = format!("\\{}\\", self.dir.file_name().unwrap().display());
        processes().iter().filter(|(pid, _, name)| name == "stillfail-station.exe" && image(*pid).is_some_and(|path| path.contains(&dir))).count()
    }

    fn starts(&self) -> usize {
        self.file("starts").lines().count()
    }
}

fn end(pid: u64) {
    assert!(Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output().unwrap().status.success());
}

#[test]
fn windows_task_starts_a_launcher_that_ended_again_until_it_is_turned_off() {
    let s = Station::empty("task");
    s.pion_release(16817);
    let task = s.start_task("kept");
    let first = s.launched(0);
    let program = s.program(first);
    end(first);
    let second = s.launched_settled(first);
    assert_eq!(s.program(second), program, "by the same program");

    // The task ended alone: its launcher runs on, and the task run again goes on with it.
    schtasks(&["/End", "/TN", &task.0]);
    s.await_pid_gone("the task's program ended", program);
    assert!(alive(second));
    schtasks(&["/Run", "/TN", &task.0]);
    s.until("followed", |s| s.file("stillfail.log").contains(&format!("goes on with the launcher that runs already (pid {second})")));
    end(second);
    let third = s.launched(second);
    let program = s.program(third);

    // Registered again under another name, as the installer does: its program is out of the new task's reach. The data
    // directory in it is the same one in other letters.
    let renamed = format!("{} renamed", task.0);
    s.register(&renamed, &s.data.display().to_string().to_uppercase());
    schtasks(&["/Delete", "/F", "/TN", &task.0]);
    end(third);
    let fourth = s.launched(third);
    s.await_pid_gone("the program of the task before", program);
    let program = s.program(fourth);
    assert!(schtasks(&["/Query", "/TN", &renamed, "/FO", "CSV", "/NH"]).contains("\"Running\""));

    // Turned off, as the app stops a station, then its launcher ended: not started again.
    schtasks(&["/Change", "/TN", &renamed, "/DISABLE"]);
    let starts = s.starts();
    end(fourth);
    s.await_pid_gone("the task's program", program);
    assert_eq!(s.starts(), starts, "{}", s.file("stillfail.log"));

    // Stopped the moment a launcher was started again: that one does not stay either.
    schtasks(&["/Change", "/TN", &renamed, "/ENABLE"]);
    schtasks(&["/Run", "/TN", &renamed]);
    let again = s.launched(fourth);
    let program = s.program(again);
    assert_eq!(s.launchers(), 1);
    end(again);
    s.until("started again", |s| s.launchers() > 0);
    schtasks(&["/Change", "/TN", &renamed, "/DISABLE"]);
    schtasks(&["/End", "/TN", &renamed]);
    s.await_pid_gone("the task's program", program);
    // (the launcher that station.json names is the stopping's own to end)
    if let Some(named) = s.said().and_then(|j| j["pid"].as_u64()).filter(|p| alive(*p)) {
        let _ = Command::new("taskkill").args(["/F", "/PID", &named.to_string()]).output();
    }
    s.until("no launcher left", |s| s.launchers() == 0);
    let starts = s.starts();

    // Turned on and run: nothing left holds it back.
    schtasks(&["/Change", "/TN", &renamed, "/ENABLE"]);
    schtasks(&["/Run", "/TN", &renamed]);
    let fifth = s.launched(again);
    let program = s.program(fifth);
    // Stopped as it should: it stays so.
    s.ask(fifth, "stop");
    s.await_pid_gone("the task's program", program);
    assert_eq!(s.starts(), starts + 1);
}

#[test]
fn windows_task_waits_longer_each_time_the_launcher_ends_at_once() {
    let s = Station::empty("task-crash");
    s.pion_release(16817);
    std::fs::write(s.data.join("config.json"), "not a config").unwrap();
    let _task = s.start_task("crash");
    let again = |s: &Station| -> Vec<u32> {
        s.file("stillfail.log").lines().filter_map(|l| l.split("looked at again in ").nth(1)?.split(' ').next()?.parse().ok()).collect()
    };
    s.until("three waits", |s| again(s).len() >= 3);
    assert_eq!(again(&s)[..3], [2000, 4000, 8000]);
    std::fs::write(s.data.join("config.json"), r#"{"http":{"port":0}}"#).unwrap();
    let pid = s.launched_settled(0);
    end(s.program(pid));
    s.ask(pid, "stop");
    s.await_pid_gone("launcher stopped", pid);
}
