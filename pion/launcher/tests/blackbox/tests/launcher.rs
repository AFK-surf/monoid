#![cfg(unix)]

//! The launcher run as launchd runs it, with a stand-in for the Pion station: `station/stillfail-station-pion` is a shell
//! script that becomes fixtures/main.js on the build machine's Node ($STILLFAIL_NODE), which is what these tests call
//! "a Node". The launcher itself starts no Node and looks for none. Each test has its own data directory; the launcher binds its ports
//! where it finds them free (port 0), so no other program can take them first.
//!
//! What these tests decide is the code's, not the machine's speed's: they wait for what the processes do, with no
//! limit of time. The ones whose point is real timing (no gap on the ports, the backoff's gaps) are the side run's
//! (`cargo test -- --ignored`); run.rs's tests have the same logic on a test's clock.

use std::io::{BufRead, BufReader, Read};
use std::net::{TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// The launcher, run once before any test starts it. macOS looks at each new executable the first time it runs, and
/// the tests that start it at once all wait for that look.
fn launcher() -> &'static str {
    static BIN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BIN.get_or_init(|| {
        let bin = std::env::var("STILLFAIL_LAUNCHER_TEST_BIN")
            .expect("STILLFAIL_LAUNCHER_TEST_BIN must be set to the stillfail-station binary");
        assert!(output(Command::new(&bin).arg("handoff-version")).status.success());
        bin
    })
}

fn renew_launcher() -> &'static str {
    static BIN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BIN.get_or_init(|| std::env::var("STILLFAIL_LAUNCHER_TEST_RENEW_BIN").unwrap_or_else(|_| launcher().to_owned()))
}

/// The Node the stand-in runs on (.node-version), where scripts/node-here.sh puts it, unless STILLFAIL_NODE says another.
fn node() -> String {
    let version = include_str!("../../../../../.node-version").trim();
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-arm64",
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        _ => return std::env::var("STILLFAIL_NODE").unwrap_or_else(|_| "node".to_string()),
    };
    std::env::var("STILLFAIL_NODE").unwrap_or_else(|_| {
        let here = format!("{}/.local/node-v{version}-{platform}/bin/node", std::env::var("HOME").unwrap());
        if Path::new(&here).is_file() { here } else { "node".to_string() }
    })
}

/// Held while a socket is made or a process started. On macOS a socket is made close-on-exec only after it is made: a
/// fork from another test thread in between would hand the child (a launcher) a copy of a test's listening socket.
static FORKS: Mutex<()> = Mutex::new(());

fn spawn(command: &mut Command) -> Child {
    let _forks = FORKS.lock().unwrap_or_else(|e| e.into_inner());
    command.spawn().unwrap()
}

fn output(command: &mut Command) -> std::process::Output {
    let _forks = FORKS.lock().unwrap_or_else(|e| e.into_inner());
    command.output().unwrap()
}

fn bind(port: u16) -> std::io::Result<TcpListener> {
    let _forks = FORKS.lock().unwrap_or_else(|e| e.into_inner());
    TcpListener::bind(("127.0.0.1", port))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
}

/// A test's directory: data (with config.json naming the MCP port), app (with the stand-in as its Pion station).
struct Station {
    dir: PathBuf,
    data: PathBuf,
    app: PathBuf,
    /// The loopback port the launcher is given (--port): 0 for one free.
    port: u16,
    launcher: Option<Child>,
}

impl Station {
    fn new(name: &str) -> Station {
        let station = Self::new_no_node(name);
        std::fs::copy(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/main.js"), station.app.join("station/main.js")).unwrap();
        write_exec_script(
            &station.app.join("station/stillfail-station-pion"),
            &format!(
                "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo 'stillfail-station-pion 0.1.0 roles:whole commands:channel'\n  exit 0\nfi\n{}",
                become_main_js(&station)
            ),
        );
        station
    }

    fn new_no_node(name: &str) -> Station {
        let dir = std::env::temp_dir().join(format!("launcher-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (data, app) = (dir.join("data"), dir.join("app"));
        std::fs::create_dir_all(app.join("station")).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("config.json"), r#"{"http":{"port":0}}"#).unwrap();
        assert!(!app.join("node").exists() && !app.join("station/main.js").exists());
        Station { dir, data, app, port: 0, launcher: None }
    }

    fn command(&self, times: &str) -> Command {
        let mut command = Command::new(launcher());
        command
            .env_remove("STILLFAIL_NODE")
            .env("STILLFAIL_LAUNCHER_TIMES", times)
            .env_remove("STILLFAIL_DATA")
            .env_remove("STILLFAIL_PION_READER")
            .env_remove("STILLFAIL_CONFIG")
            // The engine is the test's to choose (config.json, or `.env` on the command): never the shell's.
            .env_remove("STILLFAIL_STATION_ENGINE")
            .env_remove("STILLFAIL_STATION_ENGINE_STRICT")
            .env_remove("STILLFAIL_STATION_PION")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(std::fs::OpenOptions::new().create(true).append(true).open(self.dir.join("launcher.log")).unwrap());
        command
    }

    fn run_args(&self) -> Vec<String> {
        ["run", "--app", self.app.to_str().unwrap(), "--data", self.data.to_str().unwrap(), "--port", &self.port.to_string()].map(String::from).to_vec()
    }

    fn start(&mut self, times: &str) {
        let child = spawn(self.command(times).args(self.run_args()));
        self.launcher = Some(child);
    }

    fn pid(&self) -> i32 {
        self.launcher.as_ref().unwrap().id() as i32
    }

    fn signal(&self, signal: i32) {
        // SAFETY: a signal to the launcher this test started.
        assert_eq!(unsafe { libc::kill(self.pid(), signal) }, 0);
    }

    fn wait(&mut self) -> ExitStatus {
        self.launcher.as_mut().unwrap().wait().unwrap()
    }

    fn conf(&self, text: &str) {
        std::fs::write(self.data.join("fake.conf"), text).unwrap();
    }

    fn file(&self, name: &str) -> Option<String> {
        std::fs::read_to_string(self.data.join("run").join(name)).ok()
    }

    fn station_json(&self) -> Option<Value> {
        self.file("station.json").and_then(|t| serde_json::from_str(&t).ok())
    }

    /// station.json once `version` has taken over.
    fn at_version(&self, version: &str) -> Value {
        until("station.json of the version", || self.station_json().filter(|s| s["version"] == version))
    }

    /// The stand-in's log: (ms, pid, what).
    fn log(&self) -> Vec<(u64, i32, String)> {
        let text = std::fs::read_to_string(self.data.join("fake.log")).unwrap_or_default();
        text.lines()
            .filter_map(|l| {
                let mut parts = l.splitn(3, ' ');
                Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?, parts.next()?.to_string()))
            })
            .collect()
    }

    fn said(&self, pid: i32, what: &str) -> bool {
        self.log().iter().any(|(_, p, w)| *p == pid && w.starts_with(what))
    }

    /// Where in the log `pid` first said `what`: the log is appended to in the order things happened.
    fn said_at(&self, pid: i32, what: &str) -> usize {
        self.log().iter().position(|(_, p, w)| *p == pid && w.starts_with(what)).unwrap()
    }

    fn started(&self) -> Vec<i32> {
        self.log().into_iter().filter(|(_, _, w)| w.starts_with("start")).map(|(_, p, _)| p).collect()
    }

    /// The ports the launcher bound, (MCP, loopback), once a Node serves them.
    fn ports(&self) -> (u16, u16) {
        until("a Node serving the ports", || {
            let log = self.log();
            let (_, _, ports) = log.iter().find(|(_, _, w)| w.starts_with("ports "))?;
            let mut ports = ports.split(' ').skip(1).map(|p| p.parse().unwrap());
            Some((ports.next()?, ports.next()?))
        })
    }

    fn mcp(&self) -> u16 {
        self.ports().0
    }

    fn admin(&self) -> u16 {
        self.ports().1
    }

    /// What station.json says once it is another start's than `first`.
    fn up_after(&self, first: &Value) -> Value {
        until("station.json of a new start", || self.station_json().filter(|s| s != first))
    }

    /// Waits for the station to be up: station.json written.
    fn up(&mut self) -> Value {
        let up = until("station.json or an exit", || match self.station_json() {
            Some(said) => Some(Ok(said)),
            None => self.launcher.as_mut().unwrap().try_wait().unwrap().map(Err),
        });
        up.unwrap_or_else(|status| panic!("the launcher exited ({status})"))
    }
}

impl Drop for Station {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!("--- launcher.log\n{}", std::fs::read_to_string(self.dir.join("launcher.log")).unwrap_or_default());
            eprintln!("--- fake.log\n{}", std::fs::read_to_string(self.data.join("fake.log")).unwrap_or_default());
        }
        // Only the launcher is killed: its Nodes end when their control socket closes.
        if let Some(child) = &mut self.launcher
            && child.try_wait().ok().flatten().is_none()
        {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Waits for what another process does (a file it writes, its end), looking again every 20 ms. No limit of time: the
/// outcome must not depend on how fast the machine is.
fn until<T>(_what: &str, mut f: impl FnMut() -> Option<T>) -> T {
    loop {
        if let Some(v) = f() {
            return v;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only asks whether the process is there.
    unsafe { libc::kill(pid, 0) == 0 }
}

/// What the station answers on `port`: "<pid> mcp|admin". The launcher holds the listening socket: a connection waits
/// in its backlog until a Node takes it.
fn ask(port: u16) -> std::io::Result<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))?;
    let mut text = String::new();
    stream.read_to_string(&mut text)?;
    if text.is_empty() {
        return Err(std::io::Error::other("closed without an answer"));
    }
    Ok(text.trim().to_string())
}

fn answered_by(port: u16) -> i32 {
    ask(port).unwrap().split(' ').next().unwrap().parse().unwrap()
}

#[test]
fn handoff_version_is_4() {
    // (3: takes a running launcher's place on Unix; 4: on Windows too, run_windows.rs `renew`)
    let out = output(Command::new(launcher()).arg("handoff-version"));
    assert!(out.status.success());
    assert_eq!(String::from_utf8(out.stdout).unwrap(), "4\n");
}

#[test]
fn other_commands_are_the_station_s_with_the_same_arguments() {
    let station = Station::new("exec");
    let mut command = station.command("");
    let args = ["channel", "beta", "--app", station.app.to_str().unwrap(), "--data", station.data.to_str().unwrap()];
    let child = spawn(command.args(args).stdout(Stdio::piped()));
    let pid = child.id();
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(7));
    let said: Value = serde_json::from_slice(&out.stdout).unwrap();
    // Exec'd: the same process.
    assert_eq!(said["pid"], pid);
    assert_eq!(said["args"], serde_json::json!(args));
}

#[test]
fn a_held_lock_exits_3() {
    let mut station = Station::new("held");
    std::fs::create_dir_all(station.data.join("run")).unwrap();
    let lock = std::fs::File::create(station.data.join("run/station.lock")).unwrap();
    // SAFETY: flock on a file this test owns.
    assert_eq!(unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);
    station.start("");
    assert_eq!(station.wait().code(), Some(3));
    assert!(std::fs::read_to_string(station.dir.join("launcher.log")).unwrap().contains("另一个 still.fail station 正在运行这个数据目录"));
    assert!(station.log().is_empty(), "no Node started");
}

#[test]
fn a_named_port_taken_fails_the_start() {
    let mut station = Station::new("taken");
    // Held by the test all along: taken for sure.
    let taken = bind(0).unwrap();
    station.port = taken.local_addr().unwrap().port();
    station.start("");
    assert_eq!(station.wait().code(), Some(1));
    assert!(std::fs::read_to_string(station.dir.join("launcher.log")).unwrap().contains(&format!("端口 127.0.0.1:{} 已被别的程序占用", station.port)));
    assert!(station.log().is_empty(), "no Node started");
}

#[test]
fn node_serves_the_launchers_ports_and_station_json_names_the_launcher() {
    let mut station = Station::new("ports");
    let before = now_ms();
    station.start("");
    let said = station.up();
    let after = now_ms();
    let text = station.file("station.json").unwrap();
    assert!(text.ends_with('\n') && text.trim_end().lines().count() == 1, "{text:?}");
    assert!(text.starts_with(&format!("{{\"pid\":{},\"startedAt\":", station.pid())), "{text}");
    assert_eq!(said["pid"], station.pid());
    assert_eq!(said["version"], "0.1.0");
    assert_eq!((said["handoff"].as_u64(), said["drain"].as_u64(), said["channel"].as_u64(), said["renew"].as_u64()), (Some(1), Some(1), Some(1), Some(1)));
    let started_at = said["startedAt"].as_u64().unwrap();
    assert!(before <= started_at && started_at <= after, "{before} <= {started_at} <= {after}");
    let (mcp, admin) = station.ports();
    assert_eq!(station.file("ports.json").unwrap(), format!("{{\"admin\":{admin}}}\n"));
    // The launcher bound them; Node accepts on them.
    let node = station.started()[0];
    assert_ne!(node, station.pid());
    assert_eq!(ask(mcp).unwrap(), format!("{node} mcp"));
    assert_eq!(ask(admin).unwrap(), format!("{node} admin"));
    let start = &station.log()[0].2;
    let app = station.app.display();
    let data = station.data.display();
    assert_eq!(start, &format!("start run --app {app} --data {data} --launcher-fds 3,4,5 --launcher-carries --launcher-heartbeat --launcher-sleep --launcher-installer"));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    assert!(station.said(node, "got stop") && station.said(node, "exit"));
}

#[test]
fn node_runs_with_malloc_set_for_space_on_macos() {
    let mut station = Station::new("malloc");
    station.start("");
    station.up();
    let node = station.started()[0];
    until("node to say its malloc", || station.log().into_iter().any(|(_, p, w)| p == node && w.starts_with("malloc ")).then_some(()));
    let set = if cfg!(target_os = "macos") { "malloc 1" } else { "malloc as it is" };
    assert!(station.said(node, set), "{:?}", station.log());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn sigusr2_hands_over_to_a_new_node() {
    let mut station = Station::new("handover");
    station.start("");
    station.up();
    let old = answered_by(station.mcp());
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    // Written again once the old one is gone.
    let after = station.at_version("0.2.0");
    assert_eq!(after["pid"], station.pid(), "the pid stays");
    let new = *station.started().last().unwrap();
    assert_ne!(new, old);
    assert_eq!(answered_by(station.mcp()), new);
    assert_eq!(answered_by(station.admin()), new);
    assert!(station.said(old, "got handover") && station.said(old, "exit"));
    assert!(!alive(old));
    // The old one was told only once the new one was ready.
    assert!(station.said_at(new, "ready") < station.said_at(old, "got handover"));
    // What the old one held in memory, given as it handed over, went to the new one.
    until("what the old Node held carried over", || station.said(new, &format!(r#"got carried {{"from":{old}}}"#)).then_some(()));
    assert!(station.file("handoff-failed").is_none());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

/// Puts a launcher into the release at `--app`, as an update does: `script` is a shell script's body, `$BUILT` the
/// launcher built here.
fn release_launcher(station: &Station, script: &str) {
    let dir = station.app.join("mesh/target/release");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("stillfail-station");
    write_exec_script(&path, &format!("#!/bin/sh\nBUILT='{}'\n{script}", renew_launcher().replace('\'', "'\\''")));
}

// Use the launcher's inherited sockets without a Node runtime or a station build.
const PION_STAND_IN: &str = r##"
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::net::TcpListener;
use std::os::fd::FromRawFd;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;

fn arg(flag: &str) -> String {
    env::args().skip_while(|a| a != flag).nth(1).unwrap()
}

fn main() -> io::Result<()> {
    let build = fs::read_to_string(env::current_exe()?.parent().unwrap().parent().unwrap().join("BUILD"))?;
    let build = build.trim();
    if env::args().any(|a| a == "--version") {
        println!("stillfail-station-pion 0.1.{build} roles:whole commands:status");
        return Ok(());
    }
    let data = PathBuf::from(arg("--data"));
    let append = |name: &str| OpenOptions::new().create(true).append(true).open(data.join(name));
    let [mcp, admin, control_fd]: [i32; 3] = arg("--launcher-fds").split(',')
        .map(|fd| fd.parse().unwrap()).collect::<Vec<_>>().try_into().unwrap();
    // SAFETY: the launcher passed ownership of these three distinct sockets.
    let mcp_listener = unsafe { TcpListener::from_raw_fd(mcp) };
    let admin_listener = unsafe { TcpListener::from_raw_fd(admin) };
    let mut control = unsafe { UnixStream::from_raw_fd(control_fd) };
    mcp_listener.set_nonblocking(false)?;
    admin_listener.set_nonblocking(false)?;
    control.set_nonblocking(false)?;
    let mcp_port = mcp_listener.local_addr()?.port();
    let admin_port = admin_listener.local_addr()?.port();
    let pid = std::process::id();
    let front = env::var("STILLFAIL_MESH_FRONT").unwrap_or_else(|_| "none".into());
    for (listener, name) in [(mcp_listener, "mcp"), (admin_listener, "admin")] {
        let reply = format!("{pid} {build} {name}\n");
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let _ = stream.write_all(reply.as_bytes());
            }
        });
    }
    writeln!(append("pion-starts")?, "{pid} {build} {mcp_port} {admin_port} {front}")?;
    writeln!(control, r#"{{"ready":true,"version":"0.1.{build}"}}"#)?;
    writeln!(control, r#"{{"serving":"admin","port":{admin_port}}}"#)?;
    writeln!(control, r#"{{"serving":"mcp","port":{mcp_port}}}"#)?;
    control.flush()?;

    let mut reader = BufReader::new(control);
    let mut line = String::new();
    while reader.read_line(&mut line)? > 0 {
        if line.contains(r#""carried""#) {
            write!(append("pion-carried")?, "{pid} {build} {line}")?;
        } else if line.contains(r#""handover""#) {
            if env::args().any(|a| a == "--launcher-carries") {
                writeln!(reader.get_mut(), r#"{{"carry":{{"from":{pid},"build":"{build}"}}}}"#)?;
                reader.get_mut().flush()?;
            }
            break;
        } else if line.contains(r#""stop""#) {
            break;
        } else if line.contains(r#""drain""#) {
            writeln!(reader.get_mut(), r#"{{"drained":"idle"}}"#)?;
            reader.get_mut().flush()?;
        }
        line.clear();
    }
    Ok(())
}
"##;

fn install_no_node_pion_release(station: &Station, build: &str) {
    use std::os::unix::fs::PermissionsExt;
    static BIN: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    let bytes = BIN.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("pion-stand-in-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir(&dir).unwrap();
        let src = dir.join("station.rs");
        let bin = dir.join("station");
        std::fs::write(&src, PION_STAND_IN).unwrap();
        let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
        let result = output(Command::new(rustc).arg("--edition=2021").arg(src).arg("-o").arg(&bin));
        let bytes = std::fs::read(bin);
        std::fs::remove_dir_all(dir).unwrap();
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        bytes.unwrap()
    });

    let app = &station.app;
    let tmp = app.join("BUILD.new");
    std::fs::write(&tmp, build).unwrap();
    std::fs::rename(tmp, app.join("BUILD")).unwrap();
    // The previous station can still be running from the old inode.
    let tmp = app.join("station/stillfail-station-pion.new");
    std::fs::write(&tmp, bytes).unwrap();
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::rename(tmp, app.join("station/stillfail-station-pion")).unwrap();
    assert!(!app.join("node").exists() && !app.join("station/main.js").exists());
}

fn pion_start(station: &Station, build: &str) -> (i32, u16, u16, String) {
    let starts = std::fs::read_to_string(station.data.join("pion-starts")).unwrap();
    for line in starts.lines() {
        let [pid, version, mcp, admin, front]: [&str; 5] = line.splitn(5, ' ').collect::<Vec<_>>().try_into().unwrap();
        if version == build {
            return (pid.parse().unwrap(), mcp.parse().unwrap(), admin.parse().unwrap(), front.to_owned());
        }
    }
    panic!("missing build {build} in {starts}");
}

#[test]
fn a_handover_first_renews_pion_with_ports_front_and_carry_without_node() {
    let mut station = Station::new_no_node("pion-renew-nonode");
    install_no_node_pion_release(&station, "16817");
    install_pion_front(&station, "stillfail-pion 0.1.0 modes:footprint,mesh", false);
    station.start("");
    let first_json = station.up();
    assert_eq!(first_json["version"], "0.1.16817");
    let pid = station.pid();
    assert_eq!(first_json["pid"], pid);
    let (mut old_pid, mcp, admin, front_env) = pion_start(&station, "16817");
    assert_ne!(front_env, "none");
    let fronts = front_engine_log(&station);
    assert_eq!(fronts.len(), 1);
    assert_eq!(fronts[0].0, "pion");
    assert!(alive(fronts[0].1));
    assert_eq!(ask(mcp).unwrap(), format!("{old_pid} 16817 mcp"));
    assert_eq!(ask(admin).unwrap(), format!("{old_pid} 16817 admin"));

    // Only the first update changes the launcher. Both must pass on the previous station's state.
    let renewed = station.dir.join("renewed");
    release_launcher(&station, &format!("[ \"$1\" = run ] && echo $$ >> '{}'\nexec \"$BUILT\" \"$@\"\n", renewed.display()));
    for (previous, build) in [("16817", "16818"), ("16818", "16819")] {
        install_no_node_pion_release(&station, build);
        station.signal(libc::SIGUSR2);
        let version = format!("0.1.{build}");
        until(&format!("station.json {version}"), || station.station_json().filter(|s| s["version"] == version && s["pid"] == pid));
        // Both processes can accept connections until the old one exits.
        until("previous Pion exited", || (!alive(old_pid)).then_some(()));
        assert_eq!(std::fs::read_to_string(&renewed).unwrap(), format!("{pid}\n"));
        assert!(station.file("handoff-failed").is_none());
        let (new_pid, next_mcp, next_admin, next_front) = pion_start(&station, build);
        assert_ne!(new_pid, old_pid);
        assert_eq!((next_mcp, next_admin), (mcp, admin));
        assert_eq!(next_front, front_env);
        assert_eq!(front_engine_log(&station), fronts);
        assert!(alive(fronts[0].1));
        assert_eq!(ask(mcp).unwrap(), format!("{new_pid} {build} mcp"));
        assert_eq!(ask(admin).unwrap(), format!("{new_pid} {build} admin"));

        let prefix = format!("{new_pid} {build} ");
        until("Pion received the previous station's state", || {
            let log = std::fs::read_to_string(station.data.join("pion-carried")).ok()?;
            let line = log.lines().find_map(|line| line.strip_prefix(&prefix))?;
            let msg: Value = serde_json::from_str(line).ok()?;
            (msg["op"] == "carried" && msg["carried"]["from"] == old_pid && msg["carried"]["build"] == previous).then_some(())
        });
        old_pid = new_pid;
    }

    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("front exited", || (!alive(fronts[0].1)).then_some(()));
    until("last Pion exited", || (!alive(old_pid)).then_some(()));
    let log = station.launcher_log();
    assert!(!log.contains("Node ") && !log.contains("ENOENT"), "{log}");
}

#[test]
fn a_handover_first_makes_the_launcher_the_one_the_release_has_now() {
    let mut station = Station::new("renew");
    station.start("");
    station.up();
    let pid = station.pid();
    let old = answered_by(station.mcp());
    // An update brought a launcher unlike the one running (here one that says where it ran `run`, then is this one).
    let renewed = station.dir.join("renewed");
    release_launcher(&station, &format!("[ \"$1\" = run ] && echo $$ >> '{}'\nexec \"$BUILT\" \"$@\"\n", renewed.display()));
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    let after = station.at_version("0.2.0");
    // The same process (its pid, its lock, its ports) runs the release's launcher now, and handed over from there.
    assert_eq!(std::fs::read_to_string(&renewed).unwrap(), format!("{pid}\n"));
    assert_eq!(after["pid"], pid);
    let new = *station.started().last().unwrap();
    assert_ne!(new, old);
    assert_eq!(station.started().len(), 2, "the Node serving was kept through it");
    assert_eq!(answered_by(station.mcp()), new);
    assert_eq!(answered_by(station.admin()), new);
    assert!(station.said(old, "got handover") && !alive(old));
    until("what the old Node held carried over", || station.said(new, &format!(r#"got carried {{"from":{old}}}"#)).then_some(()));
    assert!(station.file("handoff-failed").is_none());
    // The release's launcher it is now: the next handover does not make it that again.
    station.conf("version=0.3.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.3.0");
    assert_eq!(std::fs::read_to_string(&renewed).unwrap(), format!("{pid}\n"));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

/// The file a process runs from, as the system names it (a deleted one's path as it was, `(deleted)` after it on Linux).
fn exe_of(pid: i32) -> String {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/{pid}/exe")).unwrap().display().to_string()
    }
    #[cfg(target_os = "macos")]
    {
        let mut buffer = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: proc_pidpath writes at most the buffer's length into a live buffer.
        let n = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
        assert!(n > 0, "proc_pidpath: {}", std::io::Error::last_os_error());
        String::from_utf8_lossy(&buffer[..n as usize]).into_owned()
    }
}

#[test]
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn a_handover_makes_the_launcher_the_release_file_even_with_the_same_bytes() {
    let mut station = Station::new("samebytes");
    station.start("");
    station.up();
    let pid = station.pid();
    let release = station.app.join("mesh/target/release/stillfail-station");
    // An update brought the very launcher running, as another file.
    std::fs::create_dir_all(release.parent().unwrap()).unwrap();
    std::fs::copy(launcher(), &release).unwrap();
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    let after = station.at_version("0.2.0");
    assert_eq!(after["pid"], pid);
    let wanted = release.canonicalize().unwrap().display().to_string();
    assert_eq!(exe_of(pid), wanted, "the same process runs the release's file now");
    // The next update rotates the release (app to app.old, a fresh app, app.old deleted) with the launcher unchanged:
    // the process goes on from the new file, not the deleted one.
    let old = station.dir.join("app.old");
    std::fs::rename(&station.app, &old).unwrap();
    assert!(Command::new("cp").arg("-R").arg(&old).arg(&station.app).status().unwrap().success());
    std::fs::remove_dir_all(&old).unwrap();
    station.conf("version=0.3.0\n");
    station.signal(libc::SIGUSR2);
    let after = station.at_version("0.3.0");
    assert_eq!(after["pid"], pid);
    assert_eq!(exe_of(pid), wanted, "the rotated release's file, not the deleted one");
    assert!(station.file("handoff-failed").is_none());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn a_launcher_in_the_release_that_cannot_take_a_running_one_over_is_not_run() {
    let mut station = Station::new("norenew");
    station.start("");
    station.up();
    // One from before this could be done (a release rolled back to): it would not find its lock its own.
    let ran = station.dir.join("ran");
    release_launcher(&station, &format!("[ \"$1\" = handoff-version ] && {{ echo 2; exit 0; }}\necho \"$@\" >> '{}'\nexit 1\n", ran.display()));
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    let after = station.at_version("0.2.0");
    assert_eq!(after["pid"], station.pid());
    assert!(!ran.exists());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

/// The release's launcher says what it was started with, then runs the built one.
fn noted_launcher(station: &Station, ran: &Path) {
    release_launcher(station, &format!("[ \"$1\" = handoff-version ] || echo \"$@\" >> '{}'\nexec \"$BUILT\" \"$@\"\n", ran.display()));
}

#[test]
fn a_station_that_ends_on_a_release_with_another_launcher_is_started_by_that_one() {
    let mut station = Station::new("giveback");
    station.start("backoff=10");
    let first = station.up();
    let old = station.started()[0];
    // The installer put the release before back (its new one failed), whose launcher this one took the place of.
    let ran = station.dir.join("ran");
    noted_launcher(&station, &ran);
    assert!(old > 1);
    // SAFETY: a signal to the stand-in this test's launcher started.
    assert_eq!(unsafe { libc::kill(old, libc::SIGKILL) }, 0);
    let again = station.up_after(&first);
    assert_eq!(again["pid"], station.pid(), "the same process");
    assert_eq!(std::fs::read_to_string(&ran).unwrap(), station.run_args().join(" ") + "\n");
    assert_eq!(station.started().len(), 2, "{:?}", station.log());
    // It holds the lock and hears its signals.
    let held = output(station.command("").args(station.run_args()));
    assert_eq!(held.status.code(), Some(3));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn an_idle_launcher_gives_a_release_without_a_pion_to_its_own_launcher() {
    let mut station = Station::new_no_node("giveidle");
    station.start("heal_backoff=3600000,heal_retry=3600000,heal_retry_max=3600000");
    waits_to_heal(&station, 1);
    let ran = station.dir.join("ran");
    release_launcher(&station, &format!("[ \"$1\" = handoff-version ] || echo \"$@\" >> '{}'\nexit 0\n", ran.display()));
    station.signal(libc::SIGUSR2);
    assert!(station.wait().success(), "it became the release's launcher, which ended");
    assert_eq!(std::fs::read_to_string(&ran).unwrap(), station.run_args().join(" ") + "\n");
    assert!(station.file("handoff-failed").is_none());
}

#[test]
fn a_strict_idle_launcher_gives_a_release_without_a_pion_to_its_own_launcher() {
    let mut station = Station::new_no_node("givestrict");
    let latch = station.data.join("run/engine-circuit-breaker.json");
    std::fs::create_dir_all(latch.parent().unwrap()).unwrap();
    std::fs::write(&latch, r#"{"trippedAtMs":1,"reason":"test","pionVersion":"0.1.1","fallbackEngine":"none"}"#).unwrap();
    let mut command = station.command("heal_backoff=3600000,heal_retry=3600000,heal_retry_max=3600000");
    station.launcher = Some(spawn(command.env("STILLFAIL_STATION_ENGINE_STRICT", "1").args(station.run_args())));
    waits_to_heal(&station, 1);
    // (with nothing held any more, a strict launcher finds no engine at all, not `none`)
    std::fs::remove_file(&latch).unwrap();
    let ran = station.dir.join("ran");
    release_launcher(&station, &format!("[ \"$1\" = handoff-version ] || echo \"$@\" >> '{}'\nexit 0\n", ran.display()));
    station.signal(libc::SIGUSR2);
    assert!(station.wait().success(), "it became the release's launcher, which ended");
    assert_eq!(std::fs::read_to_string(&ran).unwrap(), station.run_args().join(" ") + "\n");
    assert!(station.file("handoff-failed").is_none());
}

#[test]
fn a_release_s_launcher_that_does_not_run_is_named() {
    let mut station = Station::new_no_node("givenot");
    station.start("heal_backoff=3600000,heal_retry=3600000,heal_retry_max=3600000");
    waits_to_heal(&station, 1);
    let release = station.app.join("mesh/target/release/stillfail-station");
    std::fs::create_dir_all(release.parent().unwrap()).unwrap();
    std::fs::write(&release, "not a program").unwrap();
    station.signal(libc::SIGUSR2);
    assert_eq!(station.wait().code(), Some(1));
    let log = std::fs::read_to_string(station.dir.join("launcher.log")).unwrap();
    assert!(log.contains(&format!("cannot execute {}", release.display())), "{log}");
}

#[test]
#[ignore = "side: no gap on real ports while real processes hand over is a matter of real timing"]
fn sigusr2_hands_over_to_a_new_node_with_no_gap_on_the_ports() {
    let mut station = Station::new("nogap");
    station.start("");
    station.up();
    let (mcp, admin) = station.ports();
    let old = answered_by(mcp);
    // Asking both ports all along: every connection is answered, by the old Node, then the new.
    let (stop, failed, asked) = (Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(vec![])), Arc::new(AtomicUsize::new(0)));
    let who = Arc::new(Mutex::new(std::collections::BTreeSet::new()));
    let askers: Vec<_> = [mcp, admin]
        .into_iter()
        .map(|port| {
            let (stop, failed, asked, who) = (stop.clone(), failed.clone(), asked.clone(), who.clone());
            std::thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    match ask(port) {
                        Ok(said) => {
                            who.lock().unwrap().insert(said.split(' ').next().unwrap().to_string());
                        }
                        Err(e) => failed.lock().unwrap().push(e.to_string()),
                    }
                    asked.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(2));
                }
            })
        })
        .collect();
    station.conf("version=0.2.0\nready_after=400\n");
    std::thread::sleep(Duration::from_millis(100));
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    std::thread::sleep(Duration::from_millis(200));
    stop.store(true, Ordering::SeqCst);
    askers.into_iter().for_each(|t| t.join().unwrap());
    let new = answered_by(mcp);
    assert_ne!(new, old);
    assert!(failed.lock().unwrap().is_empty(), "connections not answered: {:?}", failed.lock().unwrap());
    assert!(asked.load(Ordering::SeqCst) > 50);
    let who = who.lock().unwrap();
    assert!(who.contains(&old.to_string()) && who.contains(&new.to_string()), "{who:?}");
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn a_handover_whose_new_node_is_never_ready_fails_and_the_old_one_serves_on() {
    let mut station = Station::new("handfail");
    station.start("ready=1500");
    let first = station.up();
    let (mcp, admin) = station.ports();
    let old = answered_by(mcp);
    station.conf("ready=no\n");
    station.signal(libc::SIGUSR2);
    let why = until("handoff-failed", || station.file("handoff-failed"));
    assert!(why.contains("not ready"), "{why}");
    let new = *station.started().last().unwrap();
    assert_ne!(new, old);
    until("the new Node killed", || (!alive(new)).then_some(()));
    assert_eq!(station.station_json().unwrap(), first);
    assert_eq!(answered_by(mcp), old);
    assert_eq!(answered_by(admin), old);
    assert!(!station.said(old, "got handover"));
    // A later handover works.
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    assert_ne!(answered_by(mcp), old);
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

/// A handover whose new Node is ready, so the old one hands over and goes, and then does not take over (`take`: what the
/// new one does, `why`: what the launcher says of it): said failed once, and one Node alone is started again after it.
fn not_taken_over(name: &str, take: &str, why: &str) {
    let mut station = Station::new(name);
    station.start("rollback=3000");
    let first = station.up();
    let (mcp, _) = station.ports();
    let old = answered_by(mcp);
    station.conf(&format!("version=0.2.0\ntake={take}\n"));
    station.signal(libc::SIGUSR2);
    let said = until("handoff-failed", || station.file("handoff-failed"));
    // The installer puts the release before back meanwhile; the Node started again is that one, and serves.
    station.conf("version=0.1.0\n");
    assert!(said.contains("did not take over") && said.contains(why), "{said}");
    let new = station.started()[1];
    assert!(new != old && station.said(new, &format!("take {take}")));
    // (the old one is told over its pipe and says so once it reads it, which can be after the new one failed: 39621137177)
    until("the old Node told to hand over", || station.said(old, "got handover").then_some(()));
    until("the new Node ended", || (!alive(new)).then_some(()));
    assert_eq!(station.station_json().unwrap(), first, "not said handed over");
    let again = station.up_after(&first);
    assert_eq!(again["version"], "0.1.0");
    let node = *station.started().last().unwrap();
    assert!(node != new && node != old);
    assert_eq!(station.started().len(), 3, "one start alone after the one that failed");
    assert_eq!(answered_by(mcp), node);
    let events = station.file("launcher-events.jsonl").unwrap();
    assert_eq!(events.lines().filter(|l| l.contains("\"handoff_failed\"")).count(), 1, "said once: {events}");
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn a_handover_whose_new_node_does_not_take_over_fails_and_a_node_is_started_again_after_the_rollback_wait() {
    not_taken_over("nottaken", "failed", "a test's");
}

#[test]
fn a_handover_whose_new_node_exits_before_it_took_over_fails_and_a_node_is_started_again_after_the_rollback_wait() {
    not_taken_over("exitnottaken", "exit", "exited with 1");
}

#[test]
fn sigusr1_and_sighup_go_to_node_and_drained_is_written() {
    let mut station = Station::new("forward");
    station.start("");
    station.up();
    let node = station.started()[0];
    station.signal(libc::SIGUSR1);
    until("run/drained", || station.file("drained").filter(|d| d == "idle\n"));
    assert!(station.said(node, "got drain"));
    station.signal(libc::SIGHUP);
    until("hup", || station.said(node, "got hup").then_some(()));
    assert!(station.launcher.as_mut().unwrap().try_wait().unwrap().is_none());
    assert_eq!(answered_by(station.admin()), node);
    station.signal(libc::SIGINT);
    assert!(station.wait().success());
    assert!(station.said(node, "got stop"));
}

#[test]
fn sigterm_during_a_handover_stops_both() {
    let mut station = Station::new("stopboth");
    station.start("");
    station.up();
    station.conf("ready=no\n");
    station.signal(libc::SIGUSR2);
    let both = until("the second Node", || Some(station.started()).filter(|s| s.len() == 2));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    for pid in both {
        // Stopped when told, not killed when late.
        assert!(station.said(pid, "got stop") && station.said(pid, "exit"), "{pid}");
        assert!(!alive(pid));
    }
}

#[test]
#[ignore = "side: measures the gaps between real restarts"]
fn a_crashed_node_is_started_again_with_backoff() {
    let mut station = Station::new("crash");
    station.conf("crash_after=100\n");
    station.start("backoff=300");
    station.up();
    // Started, crashed, again after 300, 600 ms (a third crash would open the breaker).
    let started = |n: usize| move |l: &Vec<(u64, i32, String)>| l.iter().filter(|e| e.2.starts_with("start")).count() >= n;
    until("the second crash", || Some(station.log()).filter(|l| l.iter().filter(|e| e.2 == "crash").count() >= 2));
    station.conf("");
    let log = until("three starts", || Some(station.log()).filter(started(3)));
    let crashes: Vec<u64> = log.iter().filter(|e| e.2 == "crash").map(|e| e.0).collect();
    let starts: Vec<u64> = log.iter().filter(|e| e.2.starts_with("start")).map(|e| e.0).collect();
    for (i, expected) in [300u64, 600].into_iter().enumerate() {
        let gap = starts[i + 1] - crashes[i];
        // Wall-clock times (the log's) may be slewed against the launcher's monotonic clock: some leeway below.
        assert!(gap * 100 >= expected * 85 && gap < expected + 700, "restart {i}: {gap} ms, expected about {expected}");
    }
    // The launcher stays; a Node that does not crash serves again.
    let pid = station.pid();
    let mcp = station.mcp();
    until("a Node that stays", || {
        let node = *station.started().last()?;
        (station.said(node, "ready") && !station.said(node, "crash") && ask(mcp).ok()? == format!("{node} mcp")).then_some(())
    });
    assert_eq!(station.station_json().unwrap()["pid"], pid);
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn a_crashed_node_is_started_again() {
    let mut station = Station::new("restart");
    station.conf("crash=once\n");
    station.start("backoff=100");
    station.up();
    let first = station.started()[0];
    until("the first Node's crash", || station.said(first, "crash").then_some(()));
    let again = until("a Node that stays", || Some(*station.started().last()?).filter(|n| *n != first && station.said(*n, "ready")));
    assert_eq!(answered_by(station.mcp()), again);
    assert_eq!(station.station_json().unwrap()["pid"], station.pid());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

/// Kills the shell of with_parent's test when it panics (the launcher then sees its parent gone).
struct Shell(Child);

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn with_parent_it_stops_once_the_parent_is_gone() {
    let station = Station::new("parent");
    // A shell starts the launcher in the background, says its pid, then waits (as sleep, the same process).
    let log = station.dir.join("launcher.log");
    let args = station.run_args().iter().map(|a| format!("'{a}'")).collect::<Vec<_>>().join(" ");
    let script = format!("\"$0\" {args} --with-parent >/dev/null 2>>'{}' & echo $!; exec sleep 600", log.display());
    let mut shell = spawn(
        Command::new("/bin/sh")
            .args(["-c", &script, launcher()])
            .env("STILLFAIL_LAUNCHER_TIMES", "parent=200")
            .env_remove("STILLFAIL_DATA")
            .env_remove("STILLFAIL_CONFIG")
            .stdout(Stdio::piped()),
    );
    let mut line = String::new();
    BufReader::new(shell.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let (shell, launcher) = (Shell(shell), line.trim().parse::<i32>().unwrap());
    let said = until("station.json", || station.station_json());
    assert_eq!(said["pid"], launcher);
    let node = station.started()[0];
    drop(shell);
    until("the launcher to end", || (!alive(launcher)).then_some(()));
    assert!(station.said(node, "got stop"));
    until("Node to end", || (!alive(node)).then_some(()));
}

/// Where the release has the front's program (front.rs).
const FRONT_IN_APP: &str = "station/stillfail-pion";
/// What a front program's stand-in answers `--version` with (front.rs probes it for `mesh`), then runs as the front.
const SAYS_MESH: &str = "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'stillfail-pion 0.1.0 modes:footprint,mesh'; exit 0; fi\n";

/// A stand-in for the front (front.rs) in the release: it says where it listens and how it hands streams (this
/// release's way), appends its pid to <data>/fronts and runs until its stdin (the launcher's) ends.
fn release_front(station: &Station) {
    release_front_saying(station, ",\"streams\":8");
}

/// One that says `more` after where it listens (nothing: a front from before `streams`).
fn release_front_saying(station: &Station, more: &str) {
    let path = station.app.join(FRONT_IN_APP);
    let fronts = station.data.join("fronts");
    write_exec_script(
        &path,
        &format!("{SAYS_MESH}# --builder mesh --socket S --shell-dir D\necho $$ >> '{}'\nprintf '{{\"listening\":\"%s\"{}}}\\n' \"$4\"\nexec cat > /dev/null\n", fronts.display(), more),
    );
}

impl Station {
    /// The fronts started so far.
    fn fronts(&self) -> Vec<i32> {
        std::fs::read_to_string(self.data.join("fronts")).unwrap_or_default().lines().map(|l| l.parse().unwrap()).collect()
    }
}

#[test]
fn one_front_serves_every_node_across_handovers_and_ends_with_the_launcher() {
    let mut station = Station::new("front");
    release_front(&station);
    station.start("");
    station.up();
    let socket = station.data.join("run/front.sock");
    let first = station.started()[0];
    until("the Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == first && w.starts_with("front ")).then_some(()));
    assert!(station.said(first, &format!("front {}", socket.display())), "{:?}", station.log());
    let fronts = station.fronts();
    assert_eq!(fronts.len(), 1);
    // a handover: the same front, told to the new Node
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    let new = *station.started().last().unwrap();
    assert!(station.said(new, &format!("front {}", socket.display())));
    assert_eq!(station.fronts(), fronts);
    assert!(alive(fronts[0]));
    // the launcher becoming the release's (renew): the same front still
    release_launcher(&station, "exec \"$BUILT\" \"$@\"\n");
    station.conf("version=0.3.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.3.0");
    let next = *station.started().last().unwrap();
    assert!(station.said(next, &format!("front {}", socket.display())));
    assert_eq!(station.fronts(), fronts);
    assert!(alive(fronts[0]));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(fronts[0])).then_some(()));
}

#[test]
fn a_launcher_from_before_the_front_renewed_starts_one_for_the_next_node() {
    let mut station = Station::new("frontrenew");
    // a release without the program: no front, the Node binds the endpoint itself
    station.start("");
    station.up();
    let first = station.started()[0];
    until("the Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == first && w.starts_with("front ")).then_some(()));
    assert!(station.said(first, "front none"));
    // an update that brings the program and a new launcher (renew): the new launcher starts the front for the next Node
    release_front(&station);
    release_launcher(&station, "exec \"$BUILT\" \"$@\"\n");
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    let new = *station.started().last().unwrap();
    let socket = station.data.join("run/front.sock");
    until("the new Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == new && w.starts_with("front ")).then_some(()));
    assert!(station.said(new, &format!("front {}", socket.display())), "{:?}", station.log());
    let fronts = station.fronts();
    assert_eq!(fronts.len(), 1);
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(fronts[0])).then_some(()));
}

#[test]
fn a_front_handing_streams_as_a_release_before_is_replaced_by_the_launcher_that_takes_it_up() {
    // the front of a release before `streams` (it hands a connection's streams as they come, in any order)
    a_front_saying_is_replaced("frontold", "");
}

#[test]
fn a_front_from_before_the_mesh_operations_is_replaced_by_the_launcher_that_takes_it_up() {
    // `streams` 4: a front that answers Node's meshConfigure "no operation meshConfigure"
    a_front_saying_is_replaced("frontfour", ",\"streams\":4");
}

#[test]
fn a_front_from_before_the_shell_and_path_fixes_is_replaced_by_the_launcher_that_takes_it_up() {
    // `streams` 5: a front without iroh.probeRelay and the shell's stream and noq path fixes
    a_front_saying_is_replaced("frontfive", ",\"streams\":5");
}

#[test]
fn a_front_from_before_the_bbr3_and_window_fixes_is_replaced_by_the_launcher_that_takes_it_up() {
    // `streams` 6: a front without the noq-proto BBRv3 fixes and 4 MiB stream_receive_window (#8093)
    a_front_saying_is_replaced("frontsix", ",\"streams\":6");
}

#[test]
fn a_front_from_before_the_bbr3_loss_thresh_fix_is_replaced_by_the_launcher_that_takes_it_up() {
    // `streams` 7: a front without BBRv3 loss_thresh(0.30) and gated lower-bound adaptation
    a_front_saying_is_replaced("frontseven", ",\"streams\":7");
}

fn a_front_saying_is_replaced(name: &str, more: &str) {
    let mut station = Station::new(name);
    release_front_saying(&station, more);
    station.start("");
    station.up();
    let old = station.fronts();
    assert_eq!(old.len(), 1);
    // an update that brings this release's front and launcher (renew): the old front ended, the release's started
    // before the next Node, which is told it
    release_front(&station);
    release_launcher(&station, "exec \"$BUILT\" \"$@\"\n");
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    let new = *station.started().last().unwrap();
    let socket = station.data.join("run/front.sock");
    until("the new Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == new && w.starts_with("front ")).then_some(()));
    assert!(station.said(new, &format!("front {}", socket.display())), "{:?}", station.log());
    let fronts = station.fronts();
    assert_eq!(fronts.len(), 2, "{fronts:?}");
    assert!(!alive(old[0]));
    assert!(alive(fronts[1]));
    // and kept from then on: a renew again leaves it
    station.conf("version=0.3.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.3.0");
    assert_eq!(station.fronts(), fronts);
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(fronts[1])).then_some(()));
}

#[cfg(target_os = "macos")]
#[test]
fn a_changed_launcher_identity_replaces_the_front_but_the_same_identity_keeps_it() {
    let mut station = Station::new("front-uuid");
    release_front(&station);
    station.start("");
    station.up();
    let original = station.fronts();
    assert_eq!(original.len(), 1);

    // The same Mach-O identity, even reached through a different launcher file, retains the front.
    release_launcher(&station, "exec \"$BUILT\" \"$@\"\n");
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    assert_eq!(station.fronts(), original);

    // Give a copy a different Mach-O UUID and sign it afresh so macOS will run it.
    let changed = station.dir.join("different-launcher");
    let mut image = std::fs::read(launcher()).unwrap();
    assert_eq!(u32::from_ne_bytes(image[0..4].try_into().unwrap()), 0xfeedfacf);
    let end = 32 + u32::from_ne_bytes(image[20..24].try_into().unwrap()) as usize;
    let mut offset = 32;
    while offset < end {
        let kind = u32::from_ne_bytes(image[offset..offset + 4].try_into().unwrap());
        let size = u32::from_ne_bytes(image[offset + 4..offset + 8].try_into().unwrap()) as usize;
        assert!(size >= 8 && offset + size <= end);
        if kind == 0x1b {
            image[offset + 8] ^= 1;
            break;
        }
        offset += size;
    }
    assert!(offset < end, "the launcher has an LC_UUID");
    std::fs::write(&changed, image).unwrap();
    std::fs::set_permissions(&changed, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    assert!(output(Command::new("codesign").args(["--force", "--sign", "-"]).arg(&changed)).status.success());
    release_launcher(&station, &format!("exec '{}' \"$@\"\n", changed.display()));
    station.conf("version=0.3.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.3.0");
    let fronts = station.fronts();
    assert_eq!(fronts.len(), 2, "{fronts:?}");
    assert!(!alive(original[0]));
    assert!(alive(fronts[1]));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the replacement front to end", || (!alive(fronts[1])).then_some(()));
}

#[test]
fn a_front_that_ends_is_started_again_unless_it_ended_as_it_started() {
    let mut station = Station::new("frontends");
    release_front(&station);
    station.start("front=0");
    station.up();
    let first = station.fronts()[0];
    // SAFETY: a signal to the stand-in this test's launcher started.
    unsafe { libc::kill(first, libc::SIGKILL) };
    let second = until("another front", || station.fronts().get(1).copied());
    assert!(alive(second));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(second)).then_some(()));

    // one that ends as soon as it started: not again, and the Nodes from then on bind the endpoint themselves
    let mut station = Station::new("frontquits");
    release_front(&station);
    station.start("front=3600000");
    station.up();
    let first = station.fronts()[0];
    // SAFETY: as above.
    unsafe { libc::kill(first, libc::SIGKILL) };
    until("the front's end said", || std::fs::read_to_string(station.dir.join("launcher.log")).ok().filter(|l| l.contains("not started again")));
    assert_eq!(station.fronts().len(), 1);
    // and the Node serving, linked to the front that is gone, hands over by itself to one that binds it (it waited for
    // a SIGUSR2 by hand before, 2026-11-15)
    let new = until("the Node handed over to", || station.started().get(1).copied());
    until("the new Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == new && w.starts_with("front ")).then_some(()));
    assert!(station.said(new, "front none"));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn the_node_serving_asking_for_the_front_anew_has_it_ended_and_hands_over_to_one_linked_to_a_new_one() {
    let mut station = Station::new("frontrestart");
    release_front(&station);
    station.conf("restart_front=once\n");
    station.start("");
    station.up();
    let socket = station.data.join("run/front.sock");
    let first = station.started()[0];
    until("the first Node to ask", || station.said(first, "restart front").then_some(()));
    // the front there ended (its stdin closed), another started in its place
    let fronts = until("another front", || Some(station.fronts()).filter(|f| f.len() >= 2));
    assert_eq!(fronts.len(), 2, "{fronts:?}");
    until("the first front gone", || (!alive(fronts[0])).then_some(()));
    assert!(alive(fronts[1]));
    // and the Node serving handed over to one linked to it
    let new = until("the Node handed over to", || station.started().get(1).copied());
    until("the new Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == new && w.starts_with("front ")).then_some(()));
    assert!(station.said(new, &format!("front {}", socket.display())), "{:?}", station.log());
    until("the first Node handed over", || station.said(first, "got handover").then_some(()));
    let mcp = station.mcp();
    until("the new one serving", || (ask(mcp).ok()? == format!("{new} mcp")).then_some(()));
    assert!(station.file("handoff-failed").is_none());
    assert_eq!(station.file("front.pid").map(|p| p.trim().to_string()), Some(fronts[1].to_string()));
    assert_eq!(station.started().len(), 2, "one handover: {:?}", station.log());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(fronts[1])).then_some(()));
}

/// A station with a front rolled back to a release from before it (0.1.8755: no program, and the launcher `script`):
/// its front is ended before the handover's Node starts, which binds the endpoint itself, and none is started again.
fn rolled_back_to_a_release_without_the_front(name: &str, script: &str) {
    let mut station = Station::new(name);
    release_front(&station);
    station.start("front_retry=100");
    station.up();
    let fronts = station.fronts();
    assert_eq!(fronts.len(), 1);
    std::fs::remove_file(station.app.join(FRONT_IN_APP)).unwrap();
    release_launcher(&station, script);
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    let new = *station.started().last().unwrap();
    until("the new Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == new && w.starts_with("front ")).then_some(()));
    assert!(station.said(new, "front none"), "{:?}", station.log());
    // gone before it started (ended, and waited for), and no other in its place
    assert!(!alive(fronts[0]), "the front left beside a Node that binds the station's endpoint itself: {}", station.launcher_log());
    assert!(station.launcher_log().contains("has no front"), "{}", station.launcher_log());
    assert_eq!(station.fronts(), fronts);
    assert_eq!(station.file("front.pid"), None);
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn a_release_rolled_back_to_one_without_the_front_and_a_launcher_that_cannot_take_over_has_the_front_ended() {
    rolled_back_to_a_release_without_the_front("frontback2", "[ \"$1\" = handoff-version ] && { echo 2; exit 0; }\nexit 1\n");
}

#[test]
fn a_release_rolled_back_to_one_without_the_front_whose_launcher_takes_over_has_the_front_ended_before_it_runs() {
    rolled_back_to_a_release_without_the_front("frontback3", "exec \"$BUILT\" \"$@\"\n");
}

/// A front of `station`'s data directory left from before (2026-11-16: a launcher killed, or one from before front.pid,
/// left its front running beside the next one's, both on the station's key): a process of this user with a front's
/// arguments for its socket, no launcher's child (its parent gone), with no front.pid naming it, that does not end
/// with its stdin. Its pid.
fn orphan_front(station: &Station) -> i32 {
    let socket = station.data.join("run/front.sock");
    // output waits for the parent to exit and for the child to close stdout after exec and trap.
    // The parent's $! alone can name a child that still has the parent's arguments.
    let script = "sh -c 'trap \"\" HUP TERM; echo $$; exec >/dev/null 2>&1; while :; do sleep 1; done' an-older-front --builder mesh --socket \"$1\" --shell-dir \"$1.d\" </dev/null 2>/dev/null &";
    let out = output(Command::new("/bin/sh").arg("-c").arg(script).arg("sh").arg(&socket).stdin(Stdio::null()));
    let pid: i32 = String::from_utf8(out.stdout).unwrap().trim().parse().unwrap();
    assert!(pid > 1 && alive(pid));
    pid
}

/// Ended by the test, if the launcher did not end it.
fn ended_by_test(pid: i32) -> bool {
    let was = alive(pid);
    // SAFETY: a signal to a process this test started.
    unsafe { libc::kill(pid, libc::SIGKILL) };
    was
}

#[test]
fn a_front_left_from_before_is_ended_as_the_launcher_starts() {
    let mut station = Station::new("orphanstart");
    release_front(&station);
    let orphan = orphan_front(&station);
    station.start("");
    station.up();
    let fronts = station.fronts();
    assert_eq!(fronts.len(), 1);
    let left = ended_by_test(orphan);
    assert!(!left, "the front left from before still runs beside the launcher's: {}", station.launcher_log());
    assert!(station.launcher_log().contains(&format!("left from before (pid {orphan})")), "{}", station.launcher_log());
    assert!(alive(fronts[0]));
    assert_eq!(station.file("front.pid").map(|p| p.trim().to_string()), Some(fronts[0].to_string()));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    assert!(!alive(fronts[0]));
    assert_eq!(station.file("front.pid"), None);
}

#[test]
fn a_front_left_from_before_is_ended_by_the_launcher_that_takes_over_and_the_one_kept_lives() {
    let mut station = Station::new("orphanrenew");
    release_front(&station);
    station.start("");
    station.up();
    let fronts = station.fronts();
    assert_eq!(fronts.len(), 1);
    // one left by a launcher from before front.pid (an update taken up from 0.1.9230), found as the release's launcher
    // takes this one's place
    let orphan = orphan_front(&station);
    release_launcher(&station, "exec \"$BUILT\" \"$@\"\n");
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    let left = ended_by_test(orphan);
    assert!(!left, "the front left from before still runs beside the one kept: {}", station.launcher_log());
    assert_eq!(station.fronts(), fronts, "the front kept is the one serving");
    assert!(alive(fronts[0]));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    assert!(!alive(fronts[0]));
}

#[test]
fn a_front_that_does_not_end_with_its_stdin_is_killed_as_the_launcher_stops() {
    let mut station = Station::new("frontstuck");
    // a front whose thread reading stdin is held: its end of the pipe is never read
    let path = station.app.join(FRONT_IN_APP);
    let fronts = station.data.join("fronts");
    write_exec_script(
        &path,
        &format!("{SAYS_MESH}echo $$ >> '{}'\nprintf '{{\"listening\":\"%s\",\"streams\":8}}\\n' \"$4\"\nexec sleep 1000000\n", fronts.display()),
    );
    station.start("");
    station.up();
    let front = station.fronts()[0];
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    let left = ended_by_test(front);
    assert!(!left, "the front outlived the launcher: {}", station.launcher_log());
    assert!(station.launcher_log().contains("did not end with its stdin"), "{}", station.launcher_log());
}

impl Station {
    fn launcher_log(&self) -> String {
        std::fs::read_to_string(self.dir.join("launcher.log")).unwrap_or_default()
    }
}

#[test]
fn a_node_whose_main_thread_hangs_after_taking_over_is_killed_and_another_serves() {
    let mut station = Station::new("hang");
    station.conf("hang=once\n");
    station.start("heartbeat=500,backoff=100");
    station.up();
    let first = station.started()[0];
    assert!(station.said(first, "heartbeat asked"), "{:?}", station.log());
    until("the first Node to hang", || station.said(first, "hang").then_some(()));
    // Not asked to hand over (it would not hear it): killed, and one started again that serves.
    let again = until("a Node that serves after it", || Some(*station.started().last()?).filter(|n| *n != first && station.said(*n, "ready")));
    until("the hung one gone", || (!alive(first)).then_some(()));
    let mcp = station.mcp();
    until("the new one answering", || (ask(mcp).ok()? == format!("{again} mcp")).then_some(()));
    assert!(station.launcher_log().contains(&format!("Pion {first} said nothing for 0.5 s")), "{}", station.launcher_log());
    assert!(!station.said(first, "got handover"));
    assert!(station.file("handoff-failed").is_none());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
#[ignore = "side: waits real time for what does not happen"]
fn a_node_that_does_not_say_it_is_alive_is_left_serving() {
    // A release from before (heartbeat=no): it never says it, so it is never held to it. What it would take for it to be
    // killed (500 ms of silence after taking over) is long past once another Node, which does say it, has been
    // handed over to and has said it a while.
    let mut station = Station::new("noheartbeat");
    station.conf("heartbeat=no\n");
    station.start("heartbeat=500");
    station.up();
    let old = station.started()[0];
    let mcp = station.mcp();
    // Its silence is long by the time the next one, started at a SIGUSR2, is up.
    until("10 heartbeat-times of the old one's silence", || (now_ms() >= station.log()[0].0 + 5000).then_some(()));
    assert!(alive(old));
    assert_eq!(answered_by(mcp), old);
    assert!(!station.launcher_log().contains("said nothing"));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn a_front_given_up_is_started_again_and_the_node_serving_hands_over_to_one_linked_to_it() {
    let mut station = Station::new("frontretry");
    release_front(&station);
    station.start("front=3600000,front_retry=300");
    station.up();
    let socket = station.data.join("run/front.sock");
    let first_front = station.fronts()[0];
    // SAFETY: a signal to the stand-in this test's launcher started.
    unsafe { libc::kill(first_front, libc::SIGKILL) };
    // It ended as it started: Nodes bind the endpoint themselves meanwhile (the one serving handed over to one) ...
    let direct = until("the Node handed over to", || station.started().get(1).copied());
    until("the new Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == direct && w.starts_with("front ")).then_some(()));
    assert!(station.said(direct, "front none"));
    // ... until a front is started again: the one serving then hands over to one linked to it.
    let second_front = until("another front", || station.fronts().get(1).copied());
    assert!(alive(second_front));
    let linked = until("the Node linked to it", || station.started().get(2).copied());
    until("the linked Node to say its front", || station.log().into_iter().any(|(_, p, w)| p == linked && w.starts_with("front ")).then_some(()));
    assert!(station.said(linked, &format!("front {}", socket.display())), "{:?}", station.log());
    until("the direct one gone", || (!alive(direct)).then_some(()));
    let mcp = station.mcp();
    until("the linked one serving", || (ask(mcp).ok()? == format!("{linked} mcp")).then_some(()));
    assert!(station.launcher_log().contains("the front listens again"));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(second_front)).then_some(()));
}

/// A front in the release that answers on its socket (fixtures/front.cjs, on the tests' Node).
fn release_answering_front(station: &Station) {
    let path = station.app.join(FRONT_IN_APP);
    let js = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/front.cjs");
    write_exec_script(&path, &format!("{SAYS_MESH}exec '{}' '{}' \"$@\"\n", node(), js.display()));
}

impl Station {
    fn front_asks(&self) -> usize {
        std::fs::read_to_string(self.data.join("front-asks")).unwrap_or_default().lines().count()
    }
}

#[test]
fn a_front_that_stops_answering_is_killed_and_started_again() {
    let mut station = Station::new("frontprobe");
    release_answering_front(&station);
    station.start("front=0,front_probe=100");
    station.up();
    let first = until("the front", || station.fronts().first().copied());
    // Stopped (it holds its socket and the system takes connections into its backlog, but nothing answers): killed after
    // three asks, and another started in its place.
    // SAFETY: a signal to the stand-in this test's launcher started.
    unsafe { libc::kill(first, libc::SIGSTOP) };
    let second = until("another front", || station.fronts().get(1).copied());
    until("the stopped one gone", || (!alive(first)).then_some(()));
    assert!(alive(second));
    assert!(station.launcher_log().contains("killed as hung"), "{}", station.launcher_log());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(second)).then_some(()));
}

#[test]
#[ignore = "side: waits real time for a real front to answer five probes within front_probe"]
fn a_front_that_answers_is_left_alone() {
    let mut station = Station::new("frontprobe-alive");
    release_answering_front(&station);
    station.start("front=0,front_probe=100");
    station.up();
    let first = until("the front", || station.fronts().first().copied());
    // Asked again and again, answering each: left alone.
    until("five asks answered", || (station.front_asks() >= 5).then_some(()));
    assert!(!station.launcher_log().contains("did not answer"), "{}", station.launcher_log());
    assert_eq!(station.fronts(), [first]);
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(first)).then_some(()));
}

/// The signals `pid` ignores, where the system says (Linux: /proc; macOS lists none for a process).
fn ignored_signals(pid: i32) -> Option<u64> {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let line = status.lines().find(|l| l.starts_with("SigIgn:"))?;
    u64::from_str_radix(line.trim_start_matches("SigIgn:").trim(), 16).ok()
}

const SIGPIPE_BIT: u64 = 1 << (libc::SIGPIPE - 1);

#[test]
fn the_launcher_lives_through_telling_a_node_whose_end_of_the_control_socket_closed() {
    let mut station = Station::new("sigpipe");
    station.conf("control=close\n");
    station.start("stop=200");
    station.up();
    let node = station.started()[0];
    until("the Node to close its end", || station.said(node, "control closed by itself").then_some(()));
    if let Some(ignored) = ignored_signals(station.pid()) {
        assert_ne!(ignored & SIGPIPE_BIT, 0, "SigIgn {ignored:x}");
    }
    // Told something on a socket whose other end is gone: EPIPE, said, not a SIGPIPE that would end it.
    station.signal(libc::SIGHUP);
    until("the launcher to say it could not tell it", || station.launcher_log().contains(&format!("could not tell Pion {node}")).then_some(()));
    assert!(station.launcher.as_mut().unwrap().try_wait().unwrap().is_none(), "the launcher is still there");
    station.signal(libc::SIGTERM);
    // (the Node hears no stop: killed when it does not stop in time)
    let _ = station.wait();
    until("the Node gone", || (!alive(node)).then_some(()));
}

/// The front program the release has (`stillfail-pion`), where the test is given one (STILLFAIL_TEST_PION); else the
/// test says it skips.
fn pion_program() -> Option<PathBuf> {
    let given = std::env::var_os("STILLFAIL_TEST_PION").map(PathBuf::from).filter(|p| p.is_file());
    if given.is_none() {
        eprintln!("skipped: no STILLFAIL_TEST_PION (the Pion program to run as the front)");
    }
    given
}

/// One ask of the front at `socket`, its answer's line.
fn ask_front(socket: &Path, line: &str) -> String {
    use std::io::Write;
    let mut stream = std::os::unix::net::UnixStream::connect(socket).unwrap();
    stream.write_all(line.as_bytes()).unwrap();
    let mut answer = String::new();
    BufReader::new(&stream).read_line(&mut answer).unwrap();
    answer
}

#[test]
fn the_release_s_front_answers_an_ask_it_has_no_operation_for_and_lives_through_writing_to_a_closed_socket() {
    let Some(program) = pion_program() else { return };
    let mut station = Station::new("realfront");
    std::os::unix::fs::symlink(&program, station.app.join(FRONT_IN_APP)).unwrap();
    station.start("");
    station.up();
    let socket = station.data.join("run/front.sock");
    let front = until("the front listening", || {
        let log = station.launcher_log();
        let at = log.find("the front listens (pid ")?;
        log[at + 23..].split([',', ')']).next()?.parse::<i32>().ok()
    });
    // What the launcher asks it (front.rs `answers`): an answer of the same id, an error.
    let said: Value = serde_json::from_str(&ask_front(&socket, "{\"id\":1,\"op\":\"answers\"}\n")).unwrap();
    assert_eq!(said["id"], 1);
    assert!(said["error"].is_string(), "{said}");
    if let Some(ignored) = ignored_signals(front) {
        assert_ne!(ignored & SIGPIPE_BIT, 0, "SigIgn {ignored:x}");
    }
    // Asks whose asker is gone before the answer is written: written to a closed socket (EPIPE), many times over.
    for _ in 0..50 {
        use std::io::Write;
        let mut stream = std::os::unix::net::UnixStream::connect(&socket).unwrap();
        stream.write_all(b"{\"id\":2,\"op\":\"answers\"}\n").unwrap();
        drop(stream);
    }
    let said: Value = serde_json::from_str(&ask_front(&socket, "{\"id\":3,\"op\":\"answers\"}\n")).unwrap();
    assert_eq!(said["id"], 3);
    assert!(alive(front));
    assert!(!station.launcher_log().contains("did not answer"));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the front to end with the launcher", || (!alive(front)).then_some(()));
}

/// Installs an executable script atomically via a short-lived child process so the parent test binary never holds a
/// writable fd across concurrent `fork()` calls (preventing Linux `ETXTBSY`). Spawns via `spawn()` so `FORKS`
/// protects concurrent macOS socket creation from inheriting listening fds.
fn write_exec_script(path: &Path, body: &str) {
    use std::io::Write;
    static SCRIPT_SEQ: AtomicUsize = AtomicUsize::new(0);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let tmp = path.with_extension(format!("tmp-{}", SCRIPT_SEQ.fetch_add(1, Ordering::Relaxed)));
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "cat > \"$1\" && chmod 0755 \"$1\" && mv \"$1\" \"$2\"", "sh"])
        .arg(&tmp)
        .arg(path)
        .stdin(Stdio::piped());
    let mut child = spawn(&mut cmd);
    let write_err = child.stdin.take().unwrap().write_all(body.as_bytes()).err();
    let status = child.wait().expect("wait sh writing test script");
    assert!(status.success(), "write_exec_script failed for {}: {status} (write: {write_err:?})", path.display());
    assert!(write_err.is_none(), "write_exec_script write failed for {}: {write_err:?}", path.display());
}

/// Installs a Pion front stand-in answering `--version` with `version` that appends "pion <pid>" to
/// `<data>/fronts-engines` (or, `fail_listen`, exits before it listens).
fn install_pion_front(station: &Station, version: &str, fail_listen: bool) {
    let log_file = station.data.join("fronts-engines");
    let run = if fail_listen {
        "exit 1\n".to_string()
    } else {
        format!("echo \"pion $$\" >> '{}'\nprintf '{{\"listening\":\"%s\",\"streams\":8}}\\n' \"$4\"\nexec cat > /dev/null\n", log_file.display())
    };
    write_exec_script(
        &station.app.join(FRONT_IN_APP),
        &format!("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  printf '%s\\n' '{version}'\n  exit 0\nfi\n{run}"),
    );
}

fn front_engine_log(station: &Station) -> Vec<(String, i32)> {
    std::fs::read_to_string(station.data.join("fronts-engines"))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let (eng, pid) = l.split_once(' ')?;
            Some((eng.to_string(), pid.parse().ok()?))
        })
        .collect()
}

fn write_config(station: &Station, json_text: &str) {
    let tmp = station.data.join("config.json.tmp");
    std::fs::write(&tmp, json_text).unwrap();
    std::fs::rename(&tmp, station.data.join("config.json")).unwrap();
}

impl Station {
    fn node_said_front(&self, node: i32) -> String {
        until("the Node to say its front", || self.log().into_iter().find(|(_, p, w)| *p == node && w.starts_with("front ")).map(|(_, _, w)| w))
    }
}

// Through the real launcher binary, so its front's `--version` probe and listen wait are production's (10 s each): a
// machine too slow for those starts Nodes on their own endpoint instead. That the readers' "mb" starts the Pion front is
// front.rs' `a_config_whose_readers_say_mb_starts_the_pion_front`, on a held clock; this keeps the front across handovers.
#[test]
fn a_config_whose_readers_say_mb_runs_the_pion_front_and_keeps_it_across_handovers() {
    let mut station = Station::new("front-readers-mb");
    install_pion_front(&station, "stillfail-pion 0.1.0 modes:footprint,mesh", false);
    // As the rescue stations' config.json has it, and once the way to roll the front back: no engine choice now.
    write_config(&station, r#"{"http":{"port":0},"readers":{"*":"mb"}}"#);
    station.start("");
    station.up();
    let socket = station.data.join("run/front.sock");
    let first = station.started()[0];
    assert_eq!(station.node_said_front(first), format!("front {}", socket.display()));
    let entries = front_engine_log(&station);
    assert_eq!(entries.len(), 1, "{entries:?}");
    assert_eq!(entries[0].0, "pion");
    assert!(alive(entries[0].1));
    // Saying "mb" for the front itself, then a handover: the same front, told to the new Node.
    write_config(&station, r#"{"http":{"port":0},"readers":{"*":"mb","mesh":"mb"}}"#);
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    let second = *station.started().last().unwrap();
    assert_eq!(station.node_said_front(second), format!("front {}", socket.display()));
    assert_eq!(front_engine_log(&station), entries);
    assert!(alive(entries[0].1));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("pion front to exit", || (!alive(entries[0].1)).then_some(()));
}

#[test]
fn renew_persists_pion_engine_and_keeps_front_when_unchanged() {
    let mut station = Station::new("front-pion-renew");
    install_pion_front(&station, "stillfail-pion 0.1.0 modes:footprint,mesh", false);
    station.start("");
    station.up();
    let initial = front_engine_log(&station);
    assert_eq!(initial.len(), 1);
    assert_eq!(initial[0].0, "pion");
    let pion_pid = initial[0].1;

    // Trigger launcher renew: the Pion front must stay alive and not restart.
    release_launcher(&station, "exec \"$BUILT\" \"$@\"\n");
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    assert_eq!(front_engine_log(&station), initial, "the Pion front must not be restarted across renew");
    assert!(alive(pion_pid));

    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("pion front gone", || (!alive(pion_pid)).then_some(()));
}

#[test]
fn a_front_of_the_launcher_before_pion_only_fronts_taken_up_at_renew_is_replaced_by_the_pion_front() {
    let mut station = Station::new("front-take-up-old");
    install_pion_front(&station, "stillfail-pion 0.1.0 modes:footprint,mesh", false);
    station.start("");
    station.up();
    let initial = front_engine_log(&station);
    assert_eq!(initial.len(), 1, "{initial:?}");
    let old = initial[0].1;
    // The release's launcher, given what this one hands on as a launcher before Pion-only fronts wrote it for the front
    // it ran there (`"engine":"mb"`, the reader's `--builder mesh`).
    release_launcher(
        &station,
        "n=$#; take=0\nfor a in \"$@\"; do\n  if [ $take = 1 ]; then a=$(printf '%s' \"$a\" | sed 's/\"engine\":\"pion\"/\"engine\":\"mb\"/; s/\"requested\":\"pion\"/\"requested\":\"mb\"/'); take=0; fi\n  [ \"$a\" = --resume ] && take=1\n  set -- \"$@\" \"$a\"\ndone\nshift $n\nexec \"$BUILT\" \"$@\"\n",
    );
    station.conf("version=0.2.0\n");
    station.signal(libc::SIGUSR2);
    station.at_version("0.2.0");
    let after = front_engine_log(&station);
    assert_eq!(after.len(), 2, "the old front replaced once by a Pion one: {after:?} {}", station.launcher_log());
    assert_eq!(after[1].0, "pion");
    let new = after[1].1;
    until("the old front gone", || (!alive(old)).then_some(()));
    assert!(alive(new));
    assert!(station.launcher_log().contains(r#"runs engine "mb", not the release's pion"#), "{}", station.launcher_log());
    let node = *station.started().last().unwrap();
    assert_eq!(station.node_said_front(node), format!("front {}", station.data.join("run/front.sock").display()));
    assert_eq!(station.file("front.pid").map(|p| p.trim().to_string()), Some(new.to_string()));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    until("the Pion front to end with the launcher", || (!alive(new)).then_some(()));
}

#[test]
fn a_pion_program_that_fails_its_probe_or_does_not_listen_leaves_nodes_binding_the_endpoint_themselves() {
    // `--version` without an exact `mesh` (only `mesh2`), and one that passes its probe but exits before listening.
    for (name, version, fail_listen) in [("front-pion-probe-fails", "stillfail-pion 0.1.0 modes:footprint,mesh2", false), ("front-pion-no-listen", "stillfail-pion 0.1.0 modes:footprint,mesh", true)] {
        let mut station = Station::new(name);
        install_pion_front(&station, version, fail_listen);
        station.start("");
        station.up();
        let first = station.started()[0];
        assert_eq!(station.node_said_front(first), "front none", "{}", station.launcher_log());
        assert!(front_engine_log(&station).is_empty());
        assert_eq!(station.file("front.pid"), None);
        station.signal(libc::SIGTERM);
        assert!(station.wait().success());
    }
}

// An update whose Pion does not run, with no Pion kept from before: the handover fails, the station serving goes on, and
// nothing else is started, under STILLFAIL_STATION_ENGINE_STRICT or not.
#[test]
fn an_update_with_no_pion_that_runs_keeps_the_station_serving() {
    for (name, strict) in [("renew-pion-fail", ""), ("renew-strict-pion-fail", "export STILLFAIL_STATION_ENGINE_STRICT=1\n")] {
        let mut station = Station::new(name);
        station.start("");
        station.up();
        let pid = station.pid();
        let old = answered_by(station.mcp());

        // The new release's launcher takes the running one's place (`renew`) first, and finds no Pion.
        let renewed = station.dir.join("renewed");
        release_launcher(&station, &format!("[ \"$1\" = run ] && echo $$ >> '{}'\n{strict}exec \"$BUILT\" \"$@\"\n", renewed.display()));
        std::fs::remove_file(station.app.join("station/stillfail-station-pion")).unwrap();
        station.signal(libc::SIGUSR2);

        let failed = until("handoff-failed", || station.file("handoff-failed"));
        assert_eq!(std::fs::read_to_string(&renewed).unwrap(), format!("{pid}\n"));
        assert!(failed.contains("stillfail-station-pion"), "unexpected handoff-failed: {failed}");
        assert_eq!(answered_by(station.mcp()), old);
        assert_eq!(answered_by(station.admin()), old);
        assert_eq!(station.started(), vec![old], "nothing else started: {}", station.launcher_log());

        station.signal(libc::SIGTERM);
        assert!(station.wait().success());
    }
}

#[test]
fn serverless_sleep_stops_the_child_and_exits_42() {
    let mut station = Station::new("serverless-sleep");
    station.conf("sleep=yes\n");
    station.start("");
    until("the launcher exits for sleep", || station.launcher.as_mut().unwrap().try_wait().unwrap());
    assert_eq!(station.wait().code(), Some(42));
    let [child] = station.started().try_into().expect("one child, no restart");
    assert!(station.said(child, "got stop"));
    assert!(station.said(child, "exit"));
}

/// The release's Pion station as a stand-in: `--version` says `version` (role `whole`); run, it appends
/// "<version> <pid>" to `<data>/pion-engines` and either becomes fixtures/main.js (the same pid, speaking the
/// control socket) or, `crashes`, exits 1 at once.
fn install_pion_station(station: &Station, version: &str, crashes: bool) {
    install_pion_station_of(station, version, "whole", crashes);
}

/// `install_pion_station` advertising `roles` (comma-separated).
fn install_pion_station_of(station: &Station, version: &str, roles: &str, crashes: bool) {
    let engines = station.data.join("pion-engines");
    let run = if crashes {
        "exit 1\n".to_string()
    } else {
        become_main_js(station)
    };
    write_exec_script(
        &station.app.join("station/stillfail-station-pion"),
        &format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  printf '%s\\n' 'stillfail-station-pion {version} roles:{roles} commands:'\n  exit 0\nfi\necho \"{version} $$\" >> '{}'\n{run}",
            engines.display()
        ),
    );
}

/// The script line by which a stand-in becomes fixtures/main.js, keeping its pid.
fn become_main_js(station: &Station) -> String {
    format!("exec '{}' '{}' \"$@\"\n", node(), station.app.join("station/main.js").display())
}

/// A release before, kept as the last good Pion: it says `version` and serves, and is in none of `pion_engines`.
fn keep_last_good_pion(station: &Station, version: &str) {
    let kept = station.data.join("run/pion-last-good");
    write_exec_script(
        &kept.join("station/stillfail-station-pion"),
        &format!("#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo 'stillfail-station-pion {version} roles:whole commands:'\n  exit 0\nfi\n{}", become_main_js(station)),
    );
    std::fs::write(kept.join("meta.json"), format!(r#"{{"version":"{version}","stamp":"1:2:3","savedAtMs":1}}"#)).unwrap();
}

fn pion_engines(station: &Station) -> Vec<(String, i32)> {
    std::fs::read_to_string(station.data.join("pion-engines"))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let (version, pid) = l.split_once(' ')?;
            Some((version.to_string(), pid.parse().ok()?))
        })
        .collect()
}

// G6 with a last known good Pion, through the real launcher and real processes: v1 serves `stable` and is kept in
// `<data>/run/pion-last-good/`; the release updates to a v2 that crash-loops; the third crash within 15 minutes starts
// v1 from there (the release's v2 left in place), no Node at all, and the breaker says so.
#[test]
fn a_release_whose_pion_crash_loops_falls_back_to_the_last_known_good_pion_without_node() {
    let mut station = Station::new("g6-pion-prev");
    write_config(&station, r#"{"http":{"port":0},"engine":"pion"}"#);
    install_pion_station(&station, "0.1.0", false);
    station.conf("version=0.1.0\n");
    let times = "stable=200,backoff=10,backoff_max=20";
    station.start(times);
    station.up();
    let v1 = pion_engines(&station);
    assert_eq!(v1.len(), 1, "{v1:?}");
    assert_eq!(station.started(), vec![v1[0].1], "the station is the Pion stand-in, not Node");
    let meta = station.data.join("run/pion-last-good/meta.json");
    let kept = until("v1 kept as the last known good", || std::fs::read_to_string(&meta).ok());
    assert!(kept.contains("\"version\":\"0.1.0\""), "{kept}");
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    let _ = std::fs::remove_file(station.data.join("run/station.json"));

    // The update: a v2 that ends at once, each time.
    install_pion_station(&station, "0.2.0", true);
    station.start(times);
    let record = until("the breaker tripped to pion-prev", || {
        station.file("engine-circuit-breaker.json").and_then(|t| serde_json::from_str::<Value>(&t).ok())
    });
    station.up();
    assert_eq!(record["fallbackEngine"], "pion-prev", "{record}");
    assert_eq!(record["pionVersion"], "0.2.0");
    assert_eq!(record["fallbackPionVersion"], "0.1.0");
    assert_eq!(record["crashes"].as_array().map(Vec::len), Some(3));
    let engines = pion_engines(&station);
    let versions: Vec<&str> = engines.iter().map(|(v, _)| v.as_str()).collect();
    assert_eq!(versions, ["0.1.0", "0.2.0", "0.2.0", "0.2.0", "0.1.0"], "{engines:?}\n{}", station.launcher_log());
    let prev = engines[4].1;
    // Every station started was a Pion stand-in (no Node), the last the kept v1, given the release as before.
    assert_eq!(station.started(), vec![engines[0].1, prev], "{}", station.launcher_log());
    // (the ports of this launcher's, not the first one's)
    let mcp: u16 = until("the kept v1 serving", || {
        station.log().into_iter().find(|(_, p, w)| *p == prev && w.starts_with("ports ")).and_then(|(_, _, w)| w.split(' ').nth(1)?.parse().ok())
    });
    assert_eq!(answered_by(mcp), prev);
    assert!(station.said(prev, &format!("start run --app {}", station.app.display())));
    assert!(station.launcher_log().contains("falling back to a cold start of the last known good Pion 0.1.0"), "{}", station.launcher_log());
    let events = station.file("launcher-events.jsonl").unwrap_or_default();
    assert!(events.lines().any(|l| l.contains("engine_circuit_breaker_tripped") && l.contains("pion-prev")), "{events}");
    // The release's file is v2 still, and the one kept v1.
    let probe = |path: PathBuf| String::from_utf8(output(Command::new(path).arg("--version")).stdout).unwrap();
    assert!(probe(station.app.join("station/stillfail-station-pion")).contains(" 0.2.0 "));
    assert!(probe(station.data.join("run/pion-last-good/station/stillfail-station-pion")).contains(" 0.1.0 "));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

/// A Pion station stand-in as a release ships it: `--version` says `0.1.<BUILD>` from the BUILD two directories above
/// itself, `0.1.0` without one, as station-host version.pion does (it is one binary over many releases).
/// `version_exit` is what `--version` exits with (0: usable), `crashes` as `install_pion_station`.
fn install_built_pion_station(station: &Station, build: &str, version_exit: i32, crashes: bool) {
    std::fs::write(station.app.join("BUILD.tmp"), format!("{build}\n")).unwrap();
    std::fs::rename(station.app.join("BUILD.tmp"), station.app.join("BUILD")).unwrap();
    let engines = station.data.join("pion-engines");
    let run = if crashes {
        "exit 1\n".to_string()
    } else {
        become_main_js(station)
    };
    let crash = station.data.join(format!("crash-{build}"));
    write_exec_script(
        &station.app.join("station/stillfail-station-pion"),
        &format!(
            "#!/bin/sh\nbuild=$(tr -d ' \\r\\n' 2>/dev/null < \"$(dirname \"$(dirname \"$0\")\")/BUILD\")\ncase \"$build\" in ''|*[!0-9]*) version=0.1.0 ;; *) version=0.1.$build ;; esac\nif [ \"$1\" = \"--version\" ]; then\n  [ {version_exit} = 0 ] || exit {version_exit}\n  printf '%s\\n' \"stillfail-station-pion $version roles:whole commands:\"\n  exit 0\nfi\necho \"$version $$\" >> '{}'\nif [ -f '{}' ]; then exit 1; fi\n{run}",
            engines.display(), crash.display()
        ),
    );
}

#[test]
fn pion_last_good_prev_runs_after_a_stable_update_crashes_three_times() {
    let mut station = Station::new("g6-stable-update");
    write_config(&station, r#"{"http":{"port":0},"engine":"pion"}"#);
    let times = "stable=200,backoff=10,backoff_max=20";
    let main = station.data.join("run/pion-last-good");
    let prev = station.data.join("run/pion-last-good-prev");
    let read = |dir: &Path| serde_json::from_slice::<Value>(&std::fs::read(dir.join("meta.json")).ok()?).ok();
    let mut records = Vec::new();
    for build in ["16351", "16354"] {
        install_built_pion_station(&station, build, 0, false);
        station.conf(&format!("version=0.1.{build}\n"));
        station.start(times);
        station.up();
        records.push(until("stable Pion saved", || read(&main).filter(|v| v["version"] == format!("0.1.{build}"))));
        stop_and_forget(&mut station);
    }
    assert_eq!(read(&prev).unwrap(), records[0]);
    assert_eq!(std::fs::read_to_string(prev.join("BUILD")).unwrap(), "16351\n");
    // Start the same v2 file again. Replacing it to induce crashes would change its stamp.
    std::fs::write(station.data.join("crash-16354"), "1").unwrap();
    station.start(times);
    let record = until("three late crashes", || station.file("engine-circuit-breaker.json").and_then(|t| serde_json::from_str::<Value>(&t).ok()));
    assert_eq!(record["fallbackEngine"], "pion-prev", "{record}\n{}", station.launcher_log());
    assert_eq!(record["pionStamp"], records[1]["stamp"]);
    assert_eq!(record["fallbackPionStamp"], records[0]["stamp"]);
    assert_eq!(record["fallbackPionVersion"], "0.1.16351");
    station.up();
    let engines = pion_engines(&station);
    let versions: Vec<_> = engines.iter().map(|(v, _)| v.as_str()).collect();
    assert_eq!(versions, ["0.1.16351", "0.1.16354", "0.1.16354", "0.1.16354", "0.1.16354", "0.1.16351"]);
    assert_eq!(station.started(), vec![engines[0].1, engines[1].1, engines[5].1], "no Node: {}", station.launcher_log());
    stop_and_forget(&mut station);
}

// The last known good Pion as releases ship it: its `--version` reads its release's BUILD, so it is kept with it
// (`pion-last-good/station/<binary>` and `pion-last-good/BUILD`) and passes as the 0.1.16351 it was kept as, both when
// the update crash-loops and when the update's `--version` does not answer: no Node at all.
#[test]
fn the_last_known_good_pion_of_a_real_release_layout_runs_by_its_kept_build() {
    let mut station = Station::new("g6-built-prev");
    write_config(&station, r#"{"http":{"port":0},"engine":"pion"}"#);
    install_built_pion_station(&station, "16351", 0, false);
    station.conf("version=0.1.16351\n");
    let times = "stable=200,backoff=10,backoff_max=20";
    station.start(times);
    station.up();
    let kept_dir = station.data.join("run/pion-last-good");
    let kept = until("v1 kept as the last known good", || std::fs::read_to_string(kept_dir.join("meta.json")).ok());
    assert!(kept.contains("\"version\":\"0.1.16351\""), "{kept}");
    assert_eq!(std::fs::read_to_string(kept_dir.join("BUILD")).unwrap(), "16351\n");
    assert!(!kept_dir.join("stillfail-station-pion").exists(), "kept as a release holds it, not flat");
    let probe = |path: PathBuf| String::from_utf8(output(Command::new(path).arg("--version")).stdout).unwrap();
    assert!(probe(kept_dir.join("station/stillfail-station-pion")).contains(" 0.1.16351 "));
    stop_and_forget(&mut station);

    // The update to 16354 crash-loops: the third crash starts the kept 16351.
    install_built_pion_station(&station, "16354", 0, true);
    assert!(probe(kept_dir.join("station/stillfail-station-pion")).contains(" 0.1.16351 "), "the kept one reads its own BUILD");
    station.start(times);
    let record = until("the breaker tripped to pion-prev", || {
        station.file("engine-circuit-breaker.json").and_then(|t| serde_json::from_str::<Value>(&t).ok())
    });
    station.up();
    assert_eq!(record["fallbackEngine"], "pion-prev", "{record}\n{}", station.launcher_log());
    assert_eq!(record["pionVersion"], "0.1.16354");
    assert_eq!(record["fallbackPionVersion"], "0.1.16351");
    let engines = pion_engines(&station);
    let versions: Vec<&str> = engines.iter().map(|(v, _)| v.as_str()).collect();
    assert_eq!(versions, ["0.1.16351", "0.1.16354", "0.1.16354", "0.1.16354", "0.1.16351"], "{engines:?}\n{}", station.launcher_log());
    assert_eq!(station.started(), vec![engines[0].1, engines[4].1], "no Node: {}", station.launcher_log());
    stop_and_forget(&mut station);

    // An update whose --version fails runs the kept 16351 at once, still no Node.
    let _ = std::fs::remove_file(station.data.join("run/engine-circuit-breaker.json"));
    install_built_pion_station(&station, "16355", 3, false);
    station.start(times);
    station.up();
    let engines = pion_engines(&station);
    let (version, prev) = engines.last().cloned().unwrap();
    assert_eq!(version, "0.1.16351", "{engines:?}\n{}", station.launcher_log());
    assert_eq!(station.started().last(), Some(&prev), "no Node: {}", station.launcher_log());
    assert_eq!(station.started().len(), 3, "{}", station.launcher_log());
    stop_and_forget(&mut station);
}

// When the release's Pion fails its `--version` probe with no open breaker, the launcher starts the kept `pion-prev`
// directly. If that `pion-prev` then crash-loops 3 times within 900s, the breaker must trip straight to `none` (never
// loop back to `pion-prev` for 6 crashes), record the installed BUILD version and stamp, wait on restart too, and
// auto-reset when a newer release upgrades the Pion binary.
#[test]
fn direct_pion_prev_crash_loop_trips_straight_to_none_with_installed_build_identity() {
    let mut station = Station::new("g6-direct-prev-none");
    write_config(&station, r#"{"http":{"port":0},"engine":"pion"}"#);
    let crash_flag = station.data.join("crash-pion-prev");
    let engines_file = station.data.join("pion-engines");
    std::fs::write(station.app.join("BUILD.tmp"), "16351\n").unwrap();
    std::fs::rename(station.app.join("BUILD.tmp"), station.app.join("BUILD")).unwrap();
    write_exec_script(
        &station.app.join("station/stillfail-station-pion"),
        &format!(
            "#!/bin/sh\nbuild=$(tr -d ' \\r\\n' 2>/dev/null < \"$(dirname \"$(dirname \"$0\")\")/BUILD\")\ncase \"$build\" in ''|*[!0-9]*) version=0.1.0 ;; *) version=0.1.$build ;; esac\nif [ \"$1\" = \"--version\" ]; then\n  printf '%s\\n' \"stillfail-station-pion $version roles:whole commands:\"\n  exit 0\nfi\necho \"$version $$\" >> '{}'\nif [ -f '{}' ]; then exit 1; fi\nexec '{}' '{}' \"$@\"\n",
            engines_file.display(),
            crash_flag.display(),
            node(),
            station.app.join("station/main.js").display(),
        ),
    );
    station.conf("version=0.1.16351\n");
    let times = "stable=200,backoff=10,backoff_max=20";
    station.start(times);
    station.up();
    let kept_dir = station.data.join("run/pion-last-good");
    let kept = until("16351 kept as the last known good", || std::fs::read_to_string(kept_dir.join("meta.json")).ok());
    assert!(kept.contains("\"version\":\"0.1.16351\""), "{kept}");
    stop_and_forget(&mut station);

    // Install 0.1.16399 whose `--version` fails, and make the kept 0.1.16351 crash on startup.
    std::fs::write(&crash_flag, "1\n").unwrap();
    install_built_pion_station(&station, "16399", 3, false);
    assert!(station.file("engine-circuit-breaker.json").is_none());

    station.start(times);
    waits_to_heal(&station, 1);
    let record = breaker_record(&station).unwrap();
    assert_eq!(record["fallbackEngine"], "none", "{record}\n{}", station.launcher_log());
    assert_eq!(record["pionVersion"], "0.1.16399", "{record}\n{}", station.launcher_log());
    assert!(
        record["pionStamp"].as_str().is_some_and(|s| !s.is_empty()),
        "pionStamp must be non-empty: {record}\n{}",
        station.launcher_log()
    );
    let engines = pion_engines(&station);
    let versions: Vec<&str> = engines.iter().map(|(v, _)| v.as_str()).collect();
    assert_eq!(
        versions,
        ["0.1.16351", "0.1.16351", "0.1.16351", "0.1.16351"],
        "must trip after 3 pion-prev crashes, not 6: {engines:?}\n{}",
        station.launcher_log()
    );
    stop_and_forget(&mut station);

    // Next start with the same broken 0.1.16399 waits at once, without re-running pion-prev.
    station.start(times);
    waits_to_heal(&station, 2);
    assert_eq!(pion_engines(&station).len(), 4, "must wait without retrying pion-prev: {}", station.launcher_log());
    assert_eq!(station.started(), vec![engines[0].1], "no Node either: {}", station.launcher_log());
    stop_and_forget(&mut station);

    // Upgrading to a healthy 0.1.16400 clears the breaker and runs 0.1.16400.
    install_built_pion_station(&station, "16400", 0, false);
    station.start(times);
    station.up();
    assert!(station.file("engine-circuit-breaker.json").is_none(), "upgrade must clear breaker");
    let engines = pion_engines(&station);
    assert_eq!(engines.last().map(|(v, _)| v.as_str()), Some("0.1.16400"), "{engines:?}\n{}", station.launcher_log());
    stop_and_forget(&mut station);
}

/// Stops the launcher and clears what the next start must not take for a running one.
fn stop_and_forget(station: &mut Station) {
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
    let _ = std::fs::remove_file(station.data.join("run/station.json"));
}

// Whatever config.json or STILLFAIL_STATION_ENGINE names, the release's Pion station runs: a retired engine a machine still
// names is said in the log and passed over, though the release holds a main.js and a Node is at hand.
#[test]
fn the_release_s_pion_runs_whatever_engine_is_named() {
    let mut station = Station::new("named-engine");
    install_pion_station(&station, "0.1.0", false);
    let retired = |name: &str| format!("the setting that picks the station engine \"{name}\" no longer does anything; starting Pion");
    for (n, (config, named, said)) in [
        (Some(r#"{"http":{"port":0}}"#), "", String::new()),
        (Some(r#"{"http":{"port":0},"engine":"node"}"#), "", retired("node")),
        (Some(r#"{"http":{"port":0}}"#), "node", retired("node")),
        (Some(r#"{"http":{"port":0},"engine":"moonbit"}"#), "", retired("moonbit")),
        (Some(r#"{"http":{"port":0},"engine":"a private word"}"#), "", "unknown station engine; starting Pion".to_string()),
        (None, "", String::new()),
    ]
    .into_iter()
    .enumerate()
    {
        match config {
            Some(text) => write_config(&station, text),
            None => std::fs::remove_file(station.data.join("config.json")).unwrap(),
        }
        std::fs::remove_file(station.dir.join("launcher.log")).unwrap_or_default();
        let mut command = station.command("");
        if !named.is_empty() {
            command.env("STILLFAIL_STATION_ENGINE", named).env("STILLFAIL_NODE", node());
        }
        station.launcher = Some(spawn(command.args(station.run_args())));
        served_by(&station, "pion");
        let engines: Vec<i32> = pion_engines(&station).into_iter().map(|(_, pid)| pid).collect();
        let log = station.launcher_log();
        assert_eq!(engines.len(), n + 1, "{config:?} {named}: {log}");
        assert_eq!(station.started(), engines, "{config:?} {named}: Pion alone: {log}");
        assert!(log.contains(&said) && log.contains("starting Pion") != said.is_empty(), "{config:?} {named}: {log}");
        assert!(!log.contains("private word"), "{log}");
        stop_and_forget(&mut station);
    }
}

// A release whose Pion does not advertise this station's role runs the last known good Pion in its stead, and that
// one, serving past `stable`, is never kept as the release's: pion-last-good stays v1, and runs again next start.
#[test]
fn a_release_pion_without_the_stations_role_never_replaces_the_last_known_good() {
    let mut station = Station::new("g6-role-keep");
    install_pion_station(&station, "0.1.0", false);
    let times = "stable=1";
    station.start(times);
    station.up();
    let meta = station.data.join("run/pion-last-good/meta.json");
    let kept = until("v1 kept as the last known good", || std::fs::read_to_string(&meta).ok());
    assert!(kept.contains("\"version\":\"0.1.0\""), "{kept}");
    stop_and_forget(&mut station);

    // The update: a v2 of the rig role only, on a whole station (no config.json engine: the Unix default).
    install_pion_station_of(&station, "0.2.0", "rig", false);
    let probe = |path: PathBuf| String::from_utf8(output(Command::new(path).arg("--version")).stdout).unwrap();
    for round in 0..2 {
        station.start(times);
        station.up();
        let engines = pion_engines(&station);
        let (version, prev) = engines.last().cloned().unwrap();
        assert_eq!(version, "0.1.0", "round {round}: the kept v1 serves: {engines:?}\n{}", station.launcher_log());
        assert_eq!(station.started().last(), Some(&prev), "round {round}: no Node: {}", station.launcher_log());
        let mcp: u16 = until("the kept v1 serving", || {
            station.log().into_iter().find(|(_, p, w)| *p == prev && w.starts_with("ports ")).and_then(|(_, _, w)| w.split(' ').nth(1)?.parse().ok())
        });
        assert_eq!(answered_by(mcp), prev);
        stop_and_forget(&mut station);
        assert_eq!(std::fs::read_to_string(&meta).unwrap(), kept, "round {round}: pion-last-good is v1 still");
        assert!(probe(station.data.join("run/pion-last-good/station/stillfail-station-pion")).contains(" 0.1.0 "));
    }
    assert!(!station.launcher_log().contains("stillfail-station-pion 0.2.0 kept as the last known good"), "{}", station.launcher_log());
}

// G6 with no Pion kept from before: three crashes open the breaker at `none`, which stays across launcher starts; the
// launcher tries the same release again by itself, and once that is stable the breaker goes. An older launcher's record
// says "node" there, and that machine may name Node in config.json too: it heals the same way.
#[test]
fn a_pion_that_crash_loops_waits_and_serves_again_whatever_the_breaker_or_config_names() {
    for (name, fallback, config) in [
        ("heal-none", "none", r#"{"http":{"port":0}}"#),
        ("heal-old-node", "node", r#"{"http":{"port":0}}"#),
        ("heal-old-named-node", "node", r#"{"http":{"port":0},"engine":"node"}"#),
    ] {
        let mut station = Station::new(name);
        write_config(&station, config);
        install_planned_pion_station(&station, "0.2.0", "crash crash crash");
        let times = "backoff=10,backoff_max=20,stable=100,heal_retry=600000";
        station.start(times);
        waits_to_heal(&station, 1);
        let mut record = breaker_record(&station).unwrap();
        assert_eq!((&record["fallbackEngine"], &record["pionVersion"]), (&"none".into(), &"0.2.0".into()), "{record}");
        assert_eq!(pion_engines(&station).len(), 3, "{}", station.launcher_log());
        assert!(station.started().is_empty(), "nothing serves: {}", station.launcher_log());
        stop_and_forget(&mut station);

        record["fallbackEngine"] = fallback.into();
        std::fs::write(station.data.join("run/engine-circuit-breaker.json"), record.to_string()).unwrap();
        station.start(times);
        waits_to_heal(&station, 2);
        assert_eq!(pion_engines(&station).len(), 3, "the kept breaker starts nothing: {}", station.launcher_log());
        assert_eq!(breaker_record(&station), Some(record), "and stays");
        assert_eq!(station.station_json().unwrap()["pid"], station.pid(), "the launcher waits");
        stop_and_forget(&mut station);

        station.start(&format!("{times},heal_retry=200"));
        events_with(&station, "engine_self_heal_recovered");
        served_by(&station, "pion");
        let engines = pion_engines(&station);
        assert_eq!(engines.len(), 4, "one try: {}", station.launcher_log());
        assert_eq!(station.started(), vec![engines[3].1], "it serves: {}", station.launcher_log());
        assert_eq!(answered_by(station.mcp()), engines[3].1);
        assert_eq!(breaker_record(&station), None, "the breaker is closed");
        stop_and_forget(&mut station);

        // From then on it starts as any other.
        station.start(times);
        served_by(&station, "pion");
        assert_eq!(pion_engines(&station).len(), 5, "{}", station.launcher_log());
        stop_and_forget(&mut station);
    }
}

/// Waits until the launcher has said `n` times in all that nothing here runs and it heals itself.
fn waits_to_heal(station: &Station, n: usize) {
    until("the self-heal", || station.file("launcher-events.jsonl").filter(|e| e.matches("engine_self_heal_waiting").count() >= n));
}

/// The release's Pion station as a stand-in whose starts go by `plan`, a word each ("stall": serves, then exits 75;
/// "crash": exits 1 at once; "late": never says ready), and serve once the words are used up.
fn install_planned_pion_station(station: &Station, version: &str, plan: &str) {
    let engines = station.data.join("pion-engines");
    write_exec_script(
        &station.app.join("station/stillfail-station-pion"),
        &format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  printf '%s\\n' 'stillfail-station-pion {version} roles:whole commands:'\n  exit 0\nfi\nn=0\n[ -f '{0}' ] && while read -r _; do n=$((n + 1)); done < '{0}'\necho \"{version} $$\" >> '{0}'\nword=serve\nfor w in {plan}; do\n  [ $n = 0 ] && word=$w\n  n=$((n - 1))\ndone\n[ $word = crash ] && exit 1\n[ $word = late ] && exec tail -f /dev/null\nFAKE_PION=$word exec '{1}' '{2}' \"$@\"\n",
            engines.display(),
            node(),
            station.app.join("station/main.js").display()
        ),
    );
}

fn breaker_record(station: &Station) -> Option<Value> {
    station.file("engine-circuit-breaker.json").and_then(|t| serde_json::from_str(&t).ok())
}

/// Waits for the station to be served by `engine`.
fn served_by(station: &Station, engine: &str) {
    until("the engine to have taken over", || station.station_json().filter(|s| s["engine"] == engine));
}

/// What happened, once `event` has.
fn events_with(station: &Station, event: &str) -> String {
    until("the launcher's event", || station.file("launcher-events.jsonl").filter(|e| e.contains(event)))
}

// Five stalls (exit 75) start the last good Pion; the release's, tried again beside it by itself, fails once and the last
// good one serves on; the next try takes over by the handover an update makes, and the record goes.
#[test]
fn a_pion_that_keeps_stalling_gives_way_to_the_last_good_one_and_takes_over_again_by_itself() {
    let mut station = Station::new("stall-prev-pion");
    keep_last_good_pion(&station, "0.0.9");
    install_planned_pion_station(&station, "0.1.0", "stall stall stall stall stall crash");
    station.start("backoff=10,backoff_max=20,stall_retry=400,stall_retry_max=800");
    events_with(&station, "engine_stall_retry_failed");
    let record = events_with(&station, "engine_stall_resumed");
    served_by(&station, "pion");
    let log = station.launcher_log();
    assert_eq!(record.matches("\"engine_stalled\"").count(), 5, "{record}");
    assert!(record.contains("a request (a test's)"), "the step it stood still on: {record}");
    assert!(record.contains("station kept stalling") && !record.contains("node_crashed"), "no crash counted: {record}");
    let pions: Vec<i32> = pion_engines(&station).into_iter().map(|(_, pid)| pid).collect();
    assert_eq!(pions.len(), 7, "five stalled, one failed, one serving: {log}");
    let kept: Vec<i32> = station.started().into_iter().filter(|p| !pions.contains(p)).collect();
    let [kept] = kept[..] else { panic!("one last good Pion throughout, the failed try too: {kept:?} {log}") };
    let last = pions[6];
    assert!(station.said_at(last, "ready") < station.said_at(kept, "got handover"), "the release's Pion was ready before the last good one was told");
    assert_eq!(breaker_record(&station), None);
    until("the last good Pion gone", || station.said(kept, "exit").then_some(()));
    // How often it stalled is kept: the next fallback waits longer.
    assert!(station.file("engine-stalls.json").is_some_and(|t| t.contains("\"trips\":2")), "{:?}", station.file("engine-stalls.json"));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

// Five starts past their deadline, a crash among them, start the last good Pion for a while: not for good after the third.
#[test]
fn a_pion_that_starts_too_late_gives_way_to_the_last_good_one_as_a_stalled_one_does() {
    let mut station = Station::new("late-prev");
    keep_last_good_pion(&station, "0.0.9");
    install_planned_pion_station(&station, "0.1.0", "late late crash late late late");
    station.start("ready=1500,backoff=10,backoff_max=20");
    served_by(&station, "pion-prev");
    let events = events_with(&station, "station kept stalling");
    assert_eq!(events.matches("\"reason\":\"ready_timeout\"").count(), 5, "{events}");
    assert_eq!(events.matches("\"node_crashed\"").count(), 1, "{events}");
    let pions = pion_engines(&station);
    assert_eq!(pions.len(), 6, "{pions:?}");
    assert!(pions.iter().all(|(_, pid)| !alive(*pid)), "none left behind: {pions:?}");
    let record = breaker_record(&station).unwrap();
    assert_eq!((&record["cause"], &record["step"], &record["fallbackEngine"]), (&"stall".into(), &"starting".into(), &"pion-prev".into()), "{record}");
    assert!(record["retryAtMs"].as_i64() > record["trippedAtMs"].as_i64(), "{record}");
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

// A second cold start after a ready timeout receives a doubled ready budget (2 * ready), so a station that becomes
// ready between ready and 2 * ready takes over cleanly without tripping the breaker.
#[test]
fn a_pion_that_starts_slowly_gets_a_longer_ready_budget_on_retry() {
    let mut station = Station::new("slow-start-backoff");
    keep_last_good_pion(&station, "0.0.9");
    let engines = station.data.join("pion-engines");
    write_exec_script(
        &station.app.join("station/stillfail-station-pion"),
        &format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  printf '%s\\n' 'stillfail-station-pion 0.1.0 roles:whole commands:'\n  exit 0\nfi\nn=0\n[ -f '{0}' ] && while read -r _; do n=$((n + 1)); done < '{0}'\necho \"0.1.0 $$\" >> '{0}'\nif [ \"$n\" -eq 0 ]; then\n  exec tail -f /dev/null\nfi\nif [ \"$n\" -eq 1 ]; then\n  printf 'ready_after=2250\\n' > '{1}'\nelse\n  rm -f '{1}'\nfi\nexec '{2}' '{3}' \"$@\"\n",
            engines.display(),
            station.data.join("fake.conf").display(),
            node(),
            station.app.join("station/main.js").display()
        ),
    );
    station.start("ready=1500,ready_max=4500,backoff=100,backoff_max=200,kill_grace=500");
    let up = station.up();
    assert_eq!(up["engine"], "pion", "{up}");
    let events = station.file("launcher-events.jsonl").unwrap_or_default();
    assert_eq!(events.matches("\"engine_stalled\"").count(), 1, "{events}");
    assert!(events.contains("\"reason\":\"ready_timeout\""), "{events}");
    assert!(!events.contains("engine_circuit_breaker_tripped"), "{events}");
    assert!(!events.contains("node_crashed"), "{events}");
    assert_eq!(breaker_record(&station), None);
    let pions = pion_engines(&station);
    assert_eq!(pions.len(), 2, "first timed out, second succeeded under 2*ready budget: {pions:?}");
    let first = pions[0].1;
    let second = pions[1].1;
    assert!(!alive(first), "first slow child reaped: {first}");
    assert!(station.said(second, "ready"), "second child reached ready: {}", station.launcher_log());
    assert_eq!(answered_by(station.mcp()), second);
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

// The wait outlives the launcher, `engine` says what holds and changes nothing, and once over a cold start runs Pion.
#[test]
fn the_wait_after_stalls_outlives_the_launcher_and_the_engine_command_only_reads_it() {
    let mut station = Station::new("stall-restart");
    keep_last_good_pion(&station, "0.0.9");
    write_config(&station, r#"{"http":{"port":0},"language":"en"}"#);
    install_planned_pion_station(&station, "0.1.0", "stall stall stall stall stall");
    let times = "backoff=10,backoff_max=20";
    station.start(times);
    served_by(&station, "pion-prev");
    let record = station.file("engine-circuit-breaker.json").unwrap();
    let asked = |station: &Station| {
        let said = output(station.command("").args(["engine", "--data", station.data.to_str().unwrap()]).stdout(Stdio::piped()));
        assert!(said.status.success(), "{said:?}");
        String::from_utf8(said.stdout).unwrap()
    };
    let said = asked(&station);
    assert!(said.starts_with("The station uses the previous Pion engine.\nWhy: the station kept stalling on Pion, 5 times"), "{said}");
    assert!(said.contains("in about 60 min") || said.contains("in about 59 min"), "{said}");
    assert!(!said.contains(station.dir.to_str().unwrap()), "names no path: {said}");
    assert_eq!(station.file("engine-circuit-breaker.json").unwrap(), record, "only read");
    stop_and_forget(&mut station);
    station.start(times);
    served_by(&station, "pion-prev");
    assert_eq!(pion_engines(&station).len(), 5, "not tried before its time");
    stop_and_forget(&mut station);
    // Its time come (the record's, as an hour later).
    let mut due: Value = serde_json::from_str(&record).unwrap();
    due["retryAtMs"] = 1.into();
    std::fs::write(station.data.join("run/engine-circuit-breaker.json"), due.to_string()).unwrap();
    station.start(times);
    served_by(&station, "pion");
    assert_eq!(breaker_record(&station), None);
    assert!(asked(&station).starts_with("The station uses the Pion engine"));
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

// A machine an earlier release put on Node for three crashes runs Pion once updated, one that names Node too.
#[test]
fn an_update_ends_an_older_release_s_fallback_to_node() {
    let old = r#"{"trippedAtMs":5,"reason":"three crashes within 900 seconds","pionVersion":"0.0.9","pionStamp":"1:2:3","crashes":[],"fallbackEngine":"node"}"#;
    for (name, config) in [("old-auto", r#"{"http":{"port":0}}"#), ("old-named", r#"{"http":{"port":0},"engine":"node"}"#)] {
        let mut station = Station::new(name);
        write_config(&station, config);
        std::fs::create_dir_all(station.data.join("run")).unwrap();
        std::fs::write(station.data.join("run/engine-circuit-breaker.json"), old).unwrap();
        install_pion_station(&station, "0.1.0", false);
        station.start("");
        served_by(&station, "pion");
        assert_eq!(pion_engines(&station).len(), 1, "{}", station.launcher_log());
        assert_eq!(breaker_record(&station), None);
        station.signal(libc::SIGTERM);
        assert!(station.wait().success());
    }
}

#[test]
fn breaker_keeps_pion_prev_when_its_version_probe_times_out_and_does_not_poison_cache() {
    let mut station = Station::new("prev-probe-timeout");
    let kept = station.data.join("run/pion-last-good");
    let count_file = station.data.join("prev-probe-count");
    let first_marker = station.data.join("prev-probe-first");
    write_exec_script(
        &kept.join("station/stillfail-station-pion"),
        &format!(
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo x >> '{0}'\n  if [ ! -f '{1}' ]; then\n    : > '{1}'\n    exec tail -f /dev/null\n  fi\n  printf '%s\\n' 'stillfail-station-pion 0.0.9 roles:whole commands:'\n  exit 0\nfi\nexec '{2}' '{3}' \"$@\"\n",
            count_file.display(),
            first_marker.display(),
            node(),
            station.app.join("station/main.js").display()
        ),
    );
    std::fs::write(kept.join("meta.json"), r#"{"version":"0.0.9","stamp":"1:2:3","savedAtMs":1}"#).unwrap();
    install_pion_station(&station, "0.1.0", true);
    station.start("backoff=10,backoff_max=20");
    served_by(&station, "pion-prev");
    let record = breaker_record(&station).unwrap();
    assert_eq!(record["fallbackEngine"], "pion-prev", "{record}");
    assert_eq!(record["fallbackPionVersion"], "0.0.9", "{record}");
    let probes = std::fs::read_to_string(&count_file).unwrap_or_default().lines().count();
    assert!(probes >= 2, "timeout must not leave a 30s empty negative cache entry: probes={probes}");
    assert!(station.launcher_log().contains("using saved pion-prev 0.0.9 from meta.json after --version timed out"), "{}", station.launcher_log());
    station.signal(libc::SIGTERM);
    assert!(station.wait().success());
}

#[test]
fn corrupted_or_mismatched_pion_prev_is_still_rejected() {
    for (name, probe_body) in [
        ("prev-exit-fail", "exit 1"),
        ("prev-wrong-ver", "printf '%s\\n' 'stillfail-station-pion 0.0.8 roles:whole commands:'\nexit 0"),
    ] {
        let mut station = Station::new(name);
        let kept = station.data.join("run/pion-last-good");
        write_exec_script(
            &kept.join("station/stillfail-station-pion"),
            &format!(
                "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  {probe_body}\nfi\nexec '{}' '{}' \"$@\"\n",
                node(),
                station.app.join("station/main.js").display()
            ),
        );
        std::fs::write(kept.join("meta.json"), r#"{"version":"0.0.9","stamp":"1:2:3","savedAtMs":1}"#).unwrap();
        install_pion_station(&station, "0.1.0", true);
        station.start("backoff=10,backoff_max=20");
        events_with(&station, "engine_circuit_breaker_tripped");
        let record = breaker_record(&station).unwrap();
        assert_eq!(record["fallbackEngine"], "none", "{name}: {record}");
        station.signal(libc::SIGTERM);
        assert!(station.wait().success());
    }
}
