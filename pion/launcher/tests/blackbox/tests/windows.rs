#![cfg(windows)]

//! The no-Node tests run the launcher directly or through stillfail-station-w with a Rust stand-in for the Pion station.
//! The Node tests cover the launcher run as Windows' scheduled task runs it (stillfail-station-w, its child stillfail-station), with the
//! stand-in for the station's Node side (fixtures/main.js) on a real Node ($STILLFAIL_NODE, else `node` on PATH): an
//! update whose release has another launcher, handed over to it (run_windows.rs `renew`) as the installer does it
//! (install-windows.ts: the release moved aside, the new one put in its place, `handover` asked on the launcher's
//! pipe). What these tests decide is the code's, not the machine's speed's: they wait for what the processes do.

use std::io::{BufRead, BufReader, Read, Write};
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

fn node() -> String {
    std::env::var("STILLFAIL_NODE").unwrap_or_else(|_| "node".to_string())
}

/// A test's directory: data, and a release (app) with the stand-in and the launchers built, `extra` bytes after the
/// launcher's (another launcher to the one before it, as an update's).
struct Station {
    dir: PathBuf,
    data: PathBuf,
    app: PathBuf,
    wrapper: Option<Child>,
}

fn release(app: &Path, extra: &[u8]) {
    std::fs::create_dir_all(app.join("station")).unwrap();
    std::fs::create_dir_all(app.join(IN_APP)).unwrap();
    std::fs::copy(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/main.js"), app.join("station/main.js")).unwrap();
    let mut launcher = std::fs::read(launcher()).unwrap();
    // (bytes past a program's end are its own: another program to a hash, the same to Windows)
    launcher.extend_from_slice(extra);
    std::fs::write(app.join(IN_APP).join("stillfail-station.exe"), launcher).unwrap();
    std::fs::copy(wrapper(), app.join(IN_APP).join("stillfail-station-w.exe")).unwrap();
}

impl Station {
    fn new(name: &str) -> Station {
        let station = Self::empty(name);
        release(&station.app, b"");
        station
    }

    fn empty(name: &str) -> Station {
        let dir = std::env::temp_dir().join(format!("launcher-win-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (data, app) = (dir.join("data"), dir.join("app"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("config.json"), r#"{"http":{"port":0}}"#).unwrap();
        Station { dir, data, app, wrapper: None }
    }

    /// stillfail-station-w, as the scheduled task starts it.
    fn start(&mut self) {
        let child = Command::new(self.app.join(IN_APP).join("stillfail-station-w.exe"))
            .args(["run", "--app", self.app.to_str().unwrap(), "--data", self.data.to_str().unwrap(), "--port", "0"])
            .env("STILLFAIL_NODE", node())
            .env_remove("STILLFAIL_STATION_ENGINE")
            .env_remove("STILLFAIL_STATION_ENGINE_STRICT")
            .env_remove("STILLFAIL_STATION_PION")
            .env_remove("STILLFAIL_DATA")
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        self.wrapper = Some(child);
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
                panic!("{what}: not so\nstillfail.log:\n{}\nfake.log:\n{}", self.file("stillfail.log"), self.file("fake.log"));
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

    /// The launcher's own ports (`--launcher-ports` as Node was given them): the MCP endpoint's, the loopback port's.
    fn ports(&self) -> (u16, u16) {
        let log = self.file("fake.log");
        let given = log.split_whitespace().skip_while(|w| *w != "--launcher-ports").nth(1).unwrap().to_string();
        let mut ports = given.split(',').map(|p| p.parse::<u16>().unwrap());
        (ports.next().unwrap(), ports.next().unwrap())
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

#[test]
fn an_update_with_another_launcher_hands_it_the_ports_the_node_and_the_lock_and_the_task_s_process_follows_it() {
    let mut station = Station::new("renew");
    station.start();
    station.until("the station serving", |s| s.said().is_some_and(|j| j["version"] == "0.1.0"));
    let first = station.said().unwrap()["pid"].as_u64().unwrap();
    let (mcp, admin) = station.ports();
    let node_before = answer(admin);
    assert!(node_before.ends_with(" admin"), "{node_before}");

    // The update, as install-windows.ts does it: the release moved aside (its launcher runs on from there), the new
    // one in its place, with another launcher, and a Node that says another version.
    std::fs::rename(&station.app, station.dir.join("app.old-1")).unwrap();
    release(&station.app, b"another launcher");
    std::fs::write(station.data.join("fake.conf"), "version=0.2.0\n").unwrap();
    station.ask(first, "handover");

    station.until("handed over through the release's launcher", |s| s.said().is_some_and(|j| j["version"] == "0.2.0"));
    let said = station.said().unwrap();
    let second = said["pid"].as_u64().unwrap();
    assert_ne!(second, first, "another launcher: {said}");
    assert_eq!(said["renewedFrom"].as_u64(), Some(first), "{said}");
    // The same ports, now carried by the new launcher to the new Node.
    let node_after = answer(admin);
    assert_ne!(node_after, node_before);
    assert!(answer(mcp).ends_with(" mcp"));
    // The launcher before ended (RENEWED), the task's process following the new one.
    station.until("the launcher before gone", |_| !alive(first));
    let wrapper = station.wrapper.as_mut().unwrap();
    assert!(wrapper.try_wait().unwrap().is_none(), "the task's process follows the new launcher");
    // The data directory's lock is the new one's: another launcher on it is refused.
    let held = Command::new(launcher())
        .args(["run", "--app", station.app.to_str().unwrap(), "--data", station.data.to_str().unwrap(), "--port", "0"])
        .env("STILLFAIL_NODE", node())
        .env_remove("STILLFAIL_STATION_ENGINE")
        .env_remove("STILLFAIL_STATION_ENGINE_STRICT")
        .env_remove("STILLFAIL_STATION_PION")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(held.code(), Some(3), "held by the new launcher");

    // A stop asked of the new launcher: it ends 0, and the task's process with it.
    station.ask(second, "stop");
    let wrapper = station.wrapper.as_mut().unwrap();
    let started = Instant::now();
    let status = loop {
        if let Some(status) = wrapper.try_wait().unwrap() {
            break status;
        }
        assert!(started.elapsed() < Duration::from_secs(120), "the task's process did not end\n{}", station.file("stillfail.log"));
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(status.code(), Some(0), "{}", station.file("stillfail.log"));
    let lines: Vec<String> = BufReader::new(station.file("stillfail.log").as_bytes()).lines().map_while(Result::ok).collect();
    assert!(lines.iter().any(|l| l.contains("takes the place of launcher")), "{lines:?}");
}

#[test]
fn under_a_task_s_process_that_does_not_follow_a_launcher_hands_over_as_before() {
    let mut station = Station::new("norenew");
    // (stillfail-station alone, as a stillfail-station-w from before runs it: not FOLLOWED)
    let child = Command::new(station.app.join(IN_APP).join("stillfail-station.exe"))
        .args(["run", "--app", station.app.to_str().unwrap(), "--data", station.data.to_str().unwrap(), "--port", "0"])
        .env("STILLFAIL_NODE", node())
        .env_remove("STILLFAIL_STATION_ENGINE")
        .env_remove("STILLFAIL_STATION_ENGINE_STRICT")
        .env_remove("STILLFAIL_STATION_PION")
        .env_remove("STILLFAIL_LAUNCHER_FOLLOWED")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(std::fs::OpenOptions::new().create(true).append(true).open(station.data.join("stillfail.log")).unwrap())
        .spawn()
        .unwrap();
    station.wrapper = Some(child);
    station.until("the station serving", |s| s.said().is_some_and(|j| j["version"] == "0.1.0"));
    let first = station.said().unwrap()["pid"].as_u64().unwrap();
    std::fs::rename(&station.app, station.dir.join("app.old-1")).unwrap();
    release(&station.app, b"another launcher");
    std::fs::write(station.data.join("fake.conf"), "version=0.2.0\n").unwrap();
    station.ask(first, "handover");
    station.until("handed over", |s| s.said().is_some_and(|j| j["version"] == "0.2.0"));
    let said = station.said().unwrap();
    assert_eq!(said["pid"].as_u64(), Some(first), "the same launcher: {said}");
    assert!(said.get("renewedFrom").is_none(), "{said}");
    station.ask(first, "stop");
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
        self.until("launcher stopped", |_| !alive(pid));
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
    s.until("no engine available", |s| s.event("engine_self_heal_waiting").is_some());
    let breaker = s.file(BREAKER);
    assert_eq!(s.json(BREAKER)["fallbackEngine"], "none");
    assert_eq!(s.said().unwrap()["pid"], pid);
    assert!(s.file("starts").starts_with("16817\n16818\n16818\n16818\n16817\n16817\n16817\n"));
    s.until("first retry failed", |s| s.event("engine_self_heal_retry_failed").is_some());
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
    station.until("first launcher exited", |_| !alive(first));
    assert!(station.wrapper.as_mut().unwrap().try_wait().unwrap().is_none());

    let held = station.pion_command(launcher()).stdout(Stdio::null()).stderr(Stdio::null()).status().unwrap();
    assert_eq!(held.code(), Some(3), "the new launcher holds station.lock");
    station.ask(second, "stop");
    station.until("wrapper stopped", |_| !alive(second));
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
    s.until("no engine available", |s| s.event("engine_self_heal_waiting").is_some());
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
