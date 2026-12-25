//! This phone's own adb session (docs/adb-share.md, 2026-10-31, user: 「按理说不是应该 app 自己连接然后给 station 用吗」):
//! the app pairs with its own adbd once, with a key of its own (`adb/adbkey` in the data directory), and holds one
//! session to it (TLS, as Wireless debugging speaks) for as long as its process lives. A station's adb reaches the phone
//! through a session of its own here (`adb.open`): it says CNXN and is answered at once with the phone's banner (no
//! AUTH, no STLS: the station is let in by the chat's grant before its bytes come here), and its streams are carried on
//! the one held session, their ids made unique among the stations'. A station going (restarted, its link moved) ends
//! its streams only: the phone's session, and Android's 「已连接到无线调试」 with it, stays.
//!
//! Before, each station's adb held a session of its own to adbd, under its own key: every station had to be paired
//! once, and a station restarted ended its session and started one anew, Android saying so each time.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use embedded_io_async::{Read as _, Write as _};
use libadb::keys::rsa::rand_core::OsRng;
use libadb::keys::store;
use libadb::transport::tls::MaybeTls;
use libadb::{AdbKey, Connection, ConnectionConfig, Splittable, TlsClientConfig, TlsIdentity, TokioTcp};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::sync::{mpsc, watch};
use tokio::task::AbortHandle;

const CNXN: u32 = 0x4e58_4e43;
const AUTH: u32 = 0x4854_5541;
const OPEN: u32 = 0x4e45_504f;
const OKAY: u32 = 0x5941_4b4f;
const CLSE: u32 = 0x4553_4c43;
const WRTE: u32 = 0x4554_5257;
const STLS: u32 = 0x534c_5453;
/// What this side says it takes in one packet (adb's own `MAX_PAYLOAD`).
const MAX_PAYLOAD: u32 = 1024 * 1024;
/// The key's name, as adbd lists it among its trusted hosts.
const KEY_NAME: &str = "still.fail";

/// The features this side asks adbd for, which the stations are then told the phone has (those adbd has too): adb's
/// own host's, but `delayed_ack`, whose windows are a session's and not a stream's (one session here carries many
/// stations').
const FEATURES: &[&str] = &[
    "shell_v2", "cmd", "stat_v2", "ls_v2", "fixed_push_mkdir", "apex", "abb", "fixed_push_symlink_timestamp", "abb_exec", "remount_shell", "track_app",
    "sendrecv_v2", "sendrecv_v2_brotli", "sendrecv_v2_lz4", "sendrecv_v2_zstd", "sendrecv_v2_dry_run_send", "openscreen_mdns", "devicetracker_proto_format",
    "devraw", "app_info", "server_status",
];

/// One adb packet: its command, its two arguments, its payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Packet {
    pub cmd: u32,
    pub arg0: u32,
    pub arg1: u32,
    pub data: Vec<u8>,
}

impl Packet {
    fn new(cmd: u32, arg0: u32, arg1: u32, data: Vec<u8>) -> Packet {
        Packet { cmd, arg0, arg1, data }
    }

    fn header(&self) -> [u8; 24] {
        let check = self.data.iter().fold(0u32, |s, b| s.wrapping_add(*b as u32));
        let mut h = [0u8; 24];
        for (i, v) in [self.cmd, self.arg0, self.arg1, self.data.len() as u32, check, self.cmd ^ 0xffff_ffff].iter().enumerate() {
            h[i * 4..i * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
        h
    }

    fn bytes(&self) -> Vec<u8> {
        let mut out = self.header().to_vec();
        out.extend_from_slice(&self.data);
        out
    }

    /// A packet's header read: its command, arguments and payload's length (a payload past `MAX_PAYLOAD` is not one).
    fn parse_header(h: &[u8; 24]) -> Result<(u32, u32, u32, usize), String> {
        let word = |i: usize| u32::from_le_bytes(h[i * 4..i * 4 + 4].try_into().unwrap());
        let (cmd, len, magic) = (word(0), word(3), word(5));
        if magic != cmd ^ 0xffff_ffff {
            return Err("not an adb packet".into());
        }
        if len > MAX_PAYLOAD {
            return Err(format!("an adb packet of {len} bytes"));
        }
        Ok((cmd, word(1), word(2), len as usize))
    }
}

/// The next packet off a station's session; none at its end.
async fn read_packet(r: &mut (impl tokio::io::AsyncRead + Unpin)) -> Result<Option<Packet>, String> {
    let mut h = [0u8; 24];
    match r.read_exact(&mut h).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.to_string()),
    }
    let (cmd, arg0, arg1, len) = Packet::parse_header(&h)?;
    let mut data = vec![0u8; len];
    r.read_exact(&mut data).await.map_err(|e| e.to_string())?;
    Ok(Some(Packet { cmd, arg0, arg1, data }))
}

/// Send-safe read half of an adbd transport (concrete `MaybeTls<TokioTcp>` or an in-memory test double).
trait DeviceRead: Send + 'static {
    fn read_chunk(&mut self, buf: &mut [u8]) -> impl std::future::Future<Output = Result<usize, String>> + Send;
}

/// Send-safe write half of an adbd transport.
trait DeviceWrite: Send + 'static {
    fn write_packet(&mut self, bytes: &[u8]) -> impl std::future::Future<Output = Result<(), String>> + Send;
}

struct TlsRead(<MaybeTls<TokioTcp> as Splittable>::ReadHalf);
struct TlsWrite(<MaybeTls<TokioTcp> as Splittable>::WriteHalf);

impl DeviceRead for TlsRead {
    async fn read_chunk(&mut self, buf: &mut [u8]) -> Result<usize, String> {
        self.0.read(buf).await.map_err(|e| e.to_string())
    }
}

impl DeviceWrite for TlsWrite {
    async fn write_packet(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.0.write_all(bytes).await.map_err(|e| e.to_string())?;
        self.0.flush().await.map_err(|e| e.to_string())
    }
}

/// Bytes off adbd's session, what was read ahead of it first.
struct DeviceReader<R> {
    ahead: Vec<u8>,
    read: R,
}

impl<R: DeviceRead> DeviceReader<R> {
    async fn fill(&mut self, buf: &mut [u8]) -> Result<bool, String> {
        let mut at = 0;
        while at < buf.len() {
            if !self.ahead.is_empty() {
                let n = self.ahead.len().min(buf.len() - at);
                buf[at..at + n].copy_from_slice(&self.ahead[..n]);
                self.ahead.drain(..n);
                at += n;
                continue;
            }
            let n = self.read.read_chunk(&mut buf[at..]).await?;
            if n == 0 {
                return if at == 0 { Ok(false) } else { Err("adbd's session ended inside a packet".into()) };
            }
            at += n;
        }
        Ok(true)
    }

    async fn packet(&mut self) -> Result<Option<Packet>, String> {
        let mut h = [0u8; 24];
        if !self.fill(&mut h).await? {
            return Ok(None);
        }
        let (cmd, arg0, arg1, len) = Packet::parse_header(&h)?;
        let mut data = vec![0u8; len];
        if !self.fill(&mut data).await? && len > 0 {
            return Err("adbd's session ended inside a packet".into());
        }
        Ok(Some(Packet { cmd, arg0, arg1, data }))
    }
}

/// The phone's banner as the stations are told it: adbd's own, its features those of its that this side asked for
/// (the ones the held session has).
fn station_banner(device: &[u8]) -> Vec<u8> {
    let text = String::from_utf8_lossy(device);
    let text = text.trim_end_matches('\0');
    let (head, props) = match text.split_once("::") {
        Some((head, props)) => (head, props),
        None => return device.to_vec(),
    };
    let props: Vec<String> = props
        .split(';')
        .filter(|p| !p.is_empty())
        .map(|p| match p.strip_prefix("features=") {
            Some(list) => format!("features={}", list.split(',').filter(|f| FEATURES.contains(f)).collect::<Vec<_>>().join(",")),
            None => p.to_string(),
        })
        .collect();
    format!("{head}::{}", props.join(";")).into_bytes()
}

/// Which stream of which station an id on the held session is, and the other ends' ids.
#[derive(Default)]
pub(crate) struct Routes {
    next: u32,
    /// By the id this side gave a stream on the held session: its station's session and the id that station gave it.
    ours: HashMap<u32, (u64, u32)>,
    /// By station session and its id: ours.
    theirs: HashMap<(u64, u32), u32>,
    /// By ours: adbd's id of the stream, once it said it.
    device: HashMap<u32, u32>,
    /// The stations' sessions, where what adbd says of their streams goes.
    sessions: HashMap<u64, mpsc::UnboundedSender<Packet>>,
    /// The station session that last asked adbd to open streams back to it (`reverse:`): where a stream adbd opens
    /// goes.
    reverse: Option<u64>,
}

impl Routes {
    fn ours_for(&mut self, session: u64, theirs: u32) -> u32 {
        if let Some(ours) = self.theirs.get(&(session, theirs)) {
            return *ours;
        }
        loop {
            self.next = self.next.wrapping_add(1);
            if self.next != 0 && !self.ours.contains_key(&self.next) {
                break;
            }
        }
        let ours = self.next;
        self.ours.insert(ours, (session, theirs));
        self.theirs.insert((session, theirs), ours);
        ours
    }

    fn forget(&mut self, ours: u32) {
        if let Some((session, theirs)) = self.ours.remove(&ours) {
            self.theirs.remove(&(session, theirs));
        }
        self.device.remove(&ours);
    }

    /// A station's packet as adbd is to have it (none: nothing goes to adbd).
    pub(crate) fn of_station(&mut self, session: u64, p: Packet) -> Option<Packet> {
        match p.cmd {
            OPEN => {
                if p.data.starts_with(b"reverse:") {
                    self.reverse = Some(session);
                }
                let ours = self.ours_for(session, p.arg0);
                Some(Packet { arg0: ours, ..p })
            }
            OKAY | WRTE | CLSE => {
                // A stream adbd opened, turned down: nothing of the station's to name.
                if p.arg0 == 0 {
                    return Some(p);
                }
                let ours = match self.theirs.get(&(session, p.arg0)) {
                    Some(ours) => *ours,
                    // The station taking up a stream adbd opened.
                    None if p.cmd == OKAY => self.ours_for(session, p.arg0),
                    None => return None,
                };
                if p.cmd == OKAY {
                    self.device.insert(ours, p.arg1);
                }
                if p.cmd == CLSE {
                    self.forget(ours);
                }
                Some(Packet { arg0: ours, ..p })
            }
            _ => None,
        }
    }

    /// Where adbd's packet goes: its station session and the packet as that station is to have it; or, for one of a
    /// stream no station has now, what adbd is told back.
    pub(crate) fn of_device(&mut self, p: Packet) -> Result<(u64, Packet), Option<Packet>> {
        match p.cmd {
            OPEN => match self.reverse.filter(|s| self.sessions.contains_key(s)) {
                Some(session) => Ok((session, p)),
                None => Err(Some(Packet::new(CLSE, 0, p.arg0, Vec::new()))),
            },
            OKAY | WRTE | CLSE => match self.ours.get(&p.arg1).copied() {
                Some((session, theirs)) => {
                    if p.cmd == OKAY {
                        self.device.insert(p.arg1, p.arg0);
                    }
                    if p.cmd == CLSE {
                        self.forget(p.arg1);
                    }
                    Ok((session, Packet { arg1: theirs, ..p }))
                }
                // Its station gone: closed on adbd too.
                None if p.cmd != CLSE && p.arg1 != 0 => Err(Some(Packet::new(CLSE, p.arg1, p.arg0, Vec::new()))),
                None => Err(None),
            },
            _ => Err(None),
        }
    }

    /// A station's session ended: what adbd is told to close of its streams.
    pub(crate) fn end(&mut self, session: u64) -> Vec<Packet> {
        self.sessions.remove(&session);
        if self.reverse == Some(session) {
            self.reverse = None;
        }
        let ours: Vec<u32> = self.ours.iter().filter(|(_, (s, _))| *s == session).map(|(o, _)| *o).collect();
        ours.into_iter()
            .map(|o| {
                let device = self.device.get(&o).copied().unwrap_or(0);
                self.forget(o);
                Packet::new(CLSE, o, device, Vec::new())
            })
            .collect()
    }
}

struct HeldState {
    closed: bool,
    out: Option<mpsc::UnboundedSender<Packet>>,
    routes: Routes,
    reader: Option<AbortHandle>,
    writer: Option<AbortHandle>,
}

/// The session held to adbd.
struct Held {
    port: u16,
    /// adbd's CNXN: its protocol version, how much it takes in a packet, its banner as the stations are told it.
    version: u32,
    max: u32,
    banner: Vec<u8>,
    state: Mutex<HeldState>,
    closed: watch::Sender<bool>,
}

impl Held {
    fn spawn<R: DeviceRead, W: DeviceWrite>(port: u16, version: u32, max: u32, banner: Vec<u8>, ahead: Vec<u8>, read: R, mut write: W) -> Arc<Held> {
        let (out, mut outgoing) = mpsc::unbounded_channel::<Packet>();
        let (closed, _) = watch::channel(false);
        let h = Arc::new(Held {
            port,
            version,
            max,
            banner,
            state: Mutex::new(HeldState { closed: false, out: Some(out), routes: Routes::default(), reader: None, writer: None }),
            closed,
        });
        // What goes to adbd, one packet after another. Holds only a Weak<Held> so it cannot keep `out` alive.
        let writer_held = Arc::downgrade(&h);
        let writer = tokio::spawn(async move {
            while let Some(p) = outgoing.recv().await {
                if write.write_packet(&p.bytes()).await.is_err() {
                    break;
                }
            }
            if let Some(held) = writer_held.upgrade() {
                held.close();
            }
        })
        .abort_handle();
        // What adbd says, to the station whose stream it is. Holds only a Weak<Held> so dropping Held stops it.
        let reader_held = Arc::downgrade(&h);
        let reader = tokio::spawn(async move {
            let mut device = DeviceReader { ahead, read };
            while let Ok(Some(p)) = device.packet().await {
                let Some(held) = reader_held.upgrade() else {
                    return;
                };
                held.dispatch_device_packet(p);
            }
            if let Some(held) = reader_held.upgrade() {
                held.close();
            }
        })
        .abort_handle();
        h.attach_tasks(reader, writer);
        h
    }

    fn attach_tasks(&self, reader: AbortHandle, writer: AbortHandle) {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            drop(state);
            reader.abort();
            writer.abort();
        } else {
            state.reader = Some(reader);
            state.writer = Some(writer);
        }
    }

    fn is_alive(&self) -> bool {
        !self.state.lock().unwrap().closed
    }

    fn subscribe_closed(&self) -> watch::Receiver<bool> {
        self.closed.subscribe()
    }

    /// Close this held session once: mark closed, drop `out`, drain station routes, notify active servers, and abort
    /// both transport tasks.
    fn close(&self) {
        let (out, sessions, reader, writer) = {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return;
            }
            state.closed = true;
            let out = state.out.take();
            let sessions: Vec<_> = state.routes.sessions.drain().collect();
            state.routes.ours.clear();
            state.routes.theirs.clear();
            state.routes.device.clear();
            state.routes.reverse = None;
            let reader = state.reader.take();
            let writer = state.writer.take();
            (out, sessions, reader, writer)
        };
        let _ = self.closed.send_replace(true);
        drop(out);
        drop(sessions);
        if let Some(reader) = reader {
            reader.abort();
        }
        if let Some(writer) = writer {
            writer.abort();
        }
    }

    fn register_session(&self, session: u64, to: mpsc::UnboundedSender<Packet>) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return false;
        }
        state.routes.sessions.insert(session, to);
        true
    }

    fn dispatch_device_packet(&self, p: Packet) {
        let send = {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return;
            }
            match state.routes.of_device(p) {
                Ok((session, p)) => state.routes.sessions.get(&session).cloned().map(|to| (to, p)),
                Err(Some(back)) => state.out.clone().map(|out| (out, back)),
                Err(None) => None,
            }
        };
        if let Some((tx, p)) = send {
            let _ = tx.send(p);
        }
    }

    fn send_from_station(&self, session: u64, p: Packet) {
        let send = {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return;
            }
            state.routes.of_station(session, p).and_then(|pkt| state.out.clone().map(|out| (out, pkt)))
        };
        if let Some((out, pkt)) = send {
            let _ = out.send(pkt);
        }
    }

    fn end_session(&self, session: u64) {
        let (out, closes) = {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return;
            }
            let closes = state.routes.end(session);
            (state.out.clone(), closes)
        };
        if let Some(out) = out {
            for p in closes {
                let _ = out.send(p);
            }
        }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.close();
    }
}

/// The phone's adb: its key and the session held to adbd.
pub(crate) struct Adb {
    dir: PathBuf,
    held: tokio::sync::Mutex<Option<Arc<Held>>>,
    next: std::sync::atomic::AtomicU64,
}

fn key(dir: &Path) -> Result<AdbKey, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    store::load_or_generate(dir, &mut OsRng, KEY_NAME).map_err(|e| e.to_string())
}

fn tls_of(key: &AdbKey) -> Result<TlsClientConfig, String> {
    let identity = TlsIdentity::from_key(key, &mut OsRng).map_err(|e| e.to_string())?;
    TlsClientConfig::adb(&identity).map_err(|e| e.to_string())
}

impl Adb {
    pub(crate) fn new(dir: PathBuf) -> Adb {
        Adb { dir: dir.join("adb"), held: tokio::sync::Mutex::new(None), next: std::sync::atomic::AtomicU64::new(1) }
    }

    /// Paired with adbd's pairing port (open while 使用配对码配对设备 is), with the six digits it shows.
    pub(crate) async fn pair(&self, port: u16, code: &str) -> Result<(), String> {
        let key = key(&self.dir)?;
        let tls = tls_of(&key)?;
        let socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.map_err(|e| e.to_string())?;
        let mut transport = MaybeTls::plain(TokioTcp::new(socket));
        libadb::pairing::pair(&mut transport, &tls, &key, code, &mut OsRng).await.map_err(|e| match e {
            libadb::pairing::PairingError::WrongCode => "wrong code".to_string(),
            e => e.to_string(),
        })?;
        Ok(())
    }

    async fn hold_with<R, W, F, Fut>(&self, port: u16, connect: F) -> Result<(), String>
    where
        R: DeviceRead,
        W: DeviceWrite,
        F: FnOnce(u16) -> Fut,
        Fut: std::future::Future<Output = Result<(u32, u32, Vec<u8>, Vec<u8>, R, W), String>>,
    {
        let mut held = self.held.lock().await;
        if let Some(h) = held.as_ref() {
            if h.port == port && h.is_alive() {
                return Ok(());
            }
        }
        if let Some(old) = held.take() {
            old.close();
        }
        let (version, max, device_banner, ahead, read, write) = connect(port).await?;
        let h = Held::spawn(port, version, max, device_banner, ahead, read, write);
        *held = Some(h);
        Ok(())
    }

    /// The session to adbd at `port` held (started if none is, or the one held is to another port or has ended).
    /// `unpaired` when adbd does not take the key.
    pub(crate) async fn hold(&self, port: u16) -> Result<(), String> {
        let dir = &self.dir;
        self.hold_with(port, |port| async move {
            let key = key(dir)?;
            let tls = tls_of(&key)?;
            let socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.map_err(|e| e.to_string())?;
            let _ = socket.set_nodelay(true);
            let banner = format!("host::features={}", FEATURES.join(","));
            let conn: Connection<MaybeTls<TokioTcp>> =
                Connection::connect_tls_with_raw_banner_and_config(MaybeTls::plain(TokioTcp::new(socket)), key, banner.as_bytes(), &tls, ConnectionConfig::new())
                    .await
                    .map_err(|e| match e {
                        libadb::Error::Auth(libadb::error::AuthError::TlsKeyNotTrusted) => "unpaired".to_string(),
                        e => e.to_string(),
                    })?;
            let (version, max) = (conn.protocol_version(), conn.max_payload());
            let device_banner = station_banner(conn.device_banner().unwrap_or_default());
            let (transport, ahead) = conn.into_parts();
            let (read, write) = transport.split().map_err(|e| e.to_string())?;
            Ok((version, max, device_banner, ahead.to_vec(), TlsRead(read), TlsWrite(write)))
        })
        .await
    }

    /// Whether a session to adbd is held now, and to which port.
    pub(crate) async fn state(&self) -> Option<u16> {
        let mut held = self.held.lock().await;
        match held.as_ref() {
            Some(h) if h.is_alive() => Some(h.port),
            _ => {
                *held = None;
                None
            }
        }
    }

    /// A station's session: its end of a pipe, the other served here on the held session. Fails while none is held.
    pub(crate) async fn open(&self) -> Result<DuplexStream, String> {
        let held = {
            let mut slot = self.held.lock().await;
            match slot.as_ref() {
                Some(h) if h.is_alive() => h.clone(),
                _ => {
                    *slot = None;
                    return Err("no adb session".into());
                }
            }
        };
        let (station, here) = tokio::io::duplex(2 * MAX_PAYLOAD as usize);
        let session = self.next.fetch_add(1, Ordering::SeqCst);
        tokio::spawn(serve(held, session, here));
        Ok(station)
    }
}

impl Drop for Adb {
    fn drop(&mut self) {
        if let Some(held) = self.held.get_mut().take() {
            held.close();
        }
    }
}

/// Wait until `Held::close` has run (drops `watch::Ref` immediately so the future stays `Send`).
async fn wait_closed(closed: &mut watch::Receiver<bool>) {
    let _ = closed.wait_for(|&c| c).await;
}

/// One station's session, served on the held one until either ends.
async fn serve(held: Arc<Held>, session: u64, pipe: DuplexStream) {
    let mut closed = held.subscribe_closed();
    let (mut read, mut write) = tokio::io::split(pipe);
    // The station's CNXN, answered with the phone's at once: no AUTH, no STLS.
    let hello = loop {
        let pkt = tokio::select! {
            biased;
            () = wait_closed(&mut closed) => {
                let _ = write.shutdown().await;
                return;
            }
            res = read_packet(&mut read) => res,
        };
        match pkt {
            Ok(Some(p)) if p.cmd == CNXN => break p,
            Ok(Some(_)) => continue,
            _ => return,
        }
    };
    if !held.is_alive() {
        let _ = write.shutdown().await;
        return;
    }
    let cnxn = Packet::new(CNXN, hello.arg0.min(held.version), hello.arg1.min(held.max), held.banner.clone());
    if write.write_all(&cnxn.bytes()).await.is_err() {
        return;
    }
    let (to, mut incoming) = mpsc::unbounded_channel::<Packet>();
    if !held.register_session(session, to) {
        let _ = write.shutdown().await;
        return;
    }
    // What adbd says of this station's streams, to it.
    let writer = tokio::spawn(async move {
        while let Some(p) = incoming.recv().await {
            if write.write_all(&p.bytes()).await.is_err() {
                break;
            }
        }
        let _ = write.shutdown().await;
    });
    let mut held_closed = false;
    loop {
        let pkt = tokio::select! {
            biased;
            () = wait_closed(&mut closed) => {
                held_closed = true;
                break;
            }
            res = read_packet(&mut read) => res,
        };
        let Ok(Some(p)) = pkt else {
            break;
        };
        if matches!(p.cmd, CNXN | AUTH | STLS) {
            continue;
        }
        held.send_from_station(session, p);
    }
    if held_closed {
        drop(held);
        let _ = writer.await;
    } else {
        held.end_session(session);
        drop(held);
        writer.abort();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use super::*;

    fn p(cmd: u32, arg0: u32, arg1: u32) -> Packet {
        Packet::new(cmd, arg0, arg1, Vec::new())
    }

    fn with_sessions(n: u64) -> (Routes, Vec<mpsc::UnboundedReceiver<Packet>>) {
        let mut routes = Routes::default();
        let mut rx = Vec::new();
        for s in 1..=n {
            let (tx, r) = mpsc::unbounded_channel();
            routes.sessions.insert(s, tx);
            rx.push(r);
        }
        (routes, rx)
    }

    #[test]
    fn two_stations_streams_of_the_same_id_are_told_apart() {
        let (mut r, _rx) = with_sessions(2);
        let a = r.of_station(1, Packet::new(OPEN, 1, 0, b"shell:\0".to_vec())).unwrap();
        let b = r.of_station(2, Packet::new(OPEN, 1, 0, b"shell:\0".to_vec())).unwrap();
        assert_ne!(a.arg0, b.arg0);
        // adbd takes both up, as its streams 7 and 8.
        assert_eq!(r.of_device(p(OKAY, 7, a.arg0)), Ok((1, p(OKAY, 7, 1))));
        assert_eq!(r.of_device(p(OKAY, 8, b.arg0)), Ok((2, p(OKAY, 8, 1))));
        // Each station's write goes on its own stream.
        assert_eq!(r.of_station(2, p(WRTE, 1, 8)), Some(p(WRTE, b.arg0, 8)));
        assert_eq!(r.of_station(1, p(WRTE, 1, 7)), Some(p(WRTE, a.arg0, 7)));
    }

    #[test]
    fn a_station_gone_closes_its_streams_on_adbd_and_no_one_elses() {
        let (mut r, _rx) = with_sessions(2);
        let a = r.of_station(1, Packet::new(OPEN, 5, 0, b"shell:\0".to_vec())).unwrap();
        let b = r.of_station(2, Packet::new(OPEN, 5, 0, b"shell:\0".to_vec())).unwrap();
        r.of_device(p(OKAY, 7, a.arg0)).unwrap();
        r.of_device(p(OKAY, 8, b.arg0)).unwrap();
        assert_eq!(r.end(1), vec![p(CLSE, a.arg0, 7)]);
        // What adbd still says of the gone station's stream is closed back; the other's goes on.
        assert_eq!(r.of_device(p(WRTE, 7, a.arg0)), Err(Some(p(CLSE, a.arg0, 7))));
        assert_eq!(r.of_device(p(WRTE, 8, b.arg0)), Ok((2, p(WRTE, 8, 5))));
    }

    #[test]
    fn a_stream_adbd_opens_goes_to_the_station_that_asked_for_reverse() {
        let (mut r, _rx) = with_sessions(2);
        r.of_station(2, Packet::new(OPEN, 3, 0, b"reverse:forward:tcp:8080;tcp:8080\0".to_vec())).unwrap();
        let open = Packet::new(OPEN, 40, 0, b"tcp:8080\0".to_vec());
        assert_eq!(r.of_device(open.clone()), Ok((2, open)));
        // The station takes it up as its stream 9.
        let okay = r.of_station(2, p(OKAY, 9, 40)).unwrap();
        assert_eq!(okay.arg1, 40);
        assert_eq!(r.of_device(p(WRTE, 40, okay.arg0)), Ok((2, p(WRTE, 40, 9))));
        // With no station asking, adbd's is turned down.
        r.end(2);
        assert_eq!(r.of_device(Packet::new(OPEN, 41, 0, b"tcp:8080\0".to_vec())), Err(Some(p(CLSE, 0, 41))));
    }

    #[test]
    fn the_stations_are_told_only_the_features_the_held_session_has() {
        let banner = station_banner(b"device::ro.product.name=x;ro.product.model=Pixel;features=shell_v2,delayed_ack,cmd,abb_exec\0");
        assert_eq!(String::from_utf8(banner).unwrap(), "device::ro.product.name=x;ro.product.model=Pixel;features=shell_v2,cmd,abb_exec");
    }

    /// On a real adbd (`ADB_TEST_DIR` keeps the key; `ADB_TEST_CONNECT`, adbd's port forwarded here; `ADB_TEST_PAIR`
    /// and `ADB_TEST_CODE` pair first): the session held, and a station's session on it for each connection to
    /// 127.0.0.1:`ADB_TEST_LISTEN`, for `ADB_TEST_SECS` (scripts drive a real adb at it meanwhile).
    #[tokio::test]
    #[ignore]
    async fn on_a_device() {
        let var = |k: &str| std::env::var(k).unwrap_or_default();
        let adb = Arc::new(Adb::new(PathBuf::from(var("ADB_TEST_DIR"))));
        if !var("ADB_TEST_PAIR").is_empty() {
            adb.pair(var("ADB_TEST_PAIR").parse().unwrap(), &var("ADB_TEST_CODE")).await.unwrap();
            eprintln!("ADB_TEST paired");
        }
        adb.hold(var("ADB_TEST_CONNECT").parse().unwrap()).await.unwrap();
        eprintln!("ADB_TEST held");
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", var("ADB_TEST_LISTEN").parse::<u16>().unwrap())).await.unwrap();
        let serving = adb.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut session = serving.open().await.unwrap();
                tokio::spawn(async move {
                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut session).await;
                });
            }
        });
        tokio::time::sleep(std::time::Duration::from_secs(var("ADB_TEST_SECS").parse().unwrap())).await;
        assert_eq!(adb.state().await, Some(var("ADB_TEST_CONNECT").parse().unwrap()), "the held session ended");
    }

    #[test]
    fn packets_go_out_as_adb_reads_them() {
        let packet = Packet::new(WRTE, 3, 4, b"hi".to_vec());
        let bytes = packet.bytes();
        let (cmd, arg0, arg1, len) = Packet::parse_header(bytes[..24].try_into().unwrap()).unwrap();
        assert_eq!((cmd, arg0, arg1, len), (WRTE, 3, 4, 2));
        assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), b'h' as u32 + b'i' as u32);
    }

    struct FakeRead {
        rx: mpsc::UnboundedReceiver<Result<Vec<u8>, &'static str>>,
        buf: Vec<u8>,
        _on_drop: tokio::sync::oneshot::Sender<()>,
    }

    impl DeviceRead for FakeRead {
        async fn read_chunk(&mut self, out: &mut [u8]) -> Result<usize, String> {
            if out.is_empty() {
                return Ok(0);
            }
            while self.buf.is_empty() {
                match self.rx.recv().await {
                    Some(Ok(chunk)) if chunk.is_empty() => continue,
                    Some(Ok(chunk)) => self.buf = chunk,
                    Some(Err(msg)) => return Err(msg.into()),
                    None => return Ok(0),
                }
            }
            let n = self.buf.len().min(out.len());
            out[..n].copy_from_slice(&self.buf[..n]);
            self.buf.drain(..n);
            Ok(n)
        }
    }

    struct FakeWrite {
        written: mpsc::UnboundedSender<Vec<u8>>,
        fail_writes: Arc<AtomicBool>,
        _on_drop: tokio::sync::oneshot::Sender<()>,
    }

    impl DeviceWrite for FakeWrite {
        async fn write_packet(&mut self, bytes: &[u8]) -> Result<(), String> {
            if self.fail_writes.load(Ordering::SeqCst) {
                return Err("write failed".into());
            }
            let _ = self.written.send(bytes.to_vec());
            Ok(())
        }
    }

    struct FakeDevice {
        to_reader: Option<mpsc::UnboundedSender<Result<Vec<u8>, &'static str>>>,
        from_writer: mpsc::UnboundedReceiver<Vec<u8>>,
        fail_writes: Arc<AtomicBool>,
        read_dropped: tokio::sync::oneshot::Receiver<()>,
        write_dropped: tokio::sync::oneshot::Receiver<()>,
    }

    fn fake_device() -> (FakeRead, FakeWrite, FakeDevice) {
        let (to_reader, rx) = mpsc::unbounded_channel();
        let (written, from_writer) = mpsc::unbounded_channel();
        let (read_drop_tx, read_dropped) = tokio::sync::oneshot::channel();
        let (write_drop_tx, write_dropped) = tokio::sync::oneshot::channel();
        let fail_writes = Arc::new(AtomicBool::new(false));
        (
            FakeRead { rx, buf: Vec::new(), _on_drop: read_drop_tx },
            FakeWrite { written, fail_writes: fail_writes.clone(), _on_drop: write_drop_tx },
            FakeDevice { to_reader: Some(to_reader), from_writer, fail_writes, read_dropped, write_dropped },
        )
    }

    async fn hold_fake(adb: &Adb, port: u16) -> FakeDevice {
        let (read, write, dev) = fake_device();
        adb.hold_with(port, |_| async move { Ok((0x0100_0001, MAX_PAYLOAD, b"device::features=shell_v2".to_vec(), Vec::new(), read, write)) })
            .await
            .unwrap();
        dev
    }

    async fn assert_dropped(rx: tokio::sync::oneshot::Receiver<()>, what: &str) {
        let res = tokio::time::timeout(std::time::Duration::from_secs(5), rx).await;
        assert!(matches!(res, Ok(Err(_))), "{what} was not dropped");
    }

    async fn station_cnxn(station: &mut DuplexStream) {
        let hello = Packet::new(CNXN, 0x0100_0001, MAX_PAYLOAD, b"host::\0".to_vec());
        station.write_all(&hello.bytes()).await.unwrap();
        let reply = tokio::time::timeout(std::time::Duration::from_secs(5), read_packet(station))
            .await
            .expect("CNXN reply timed out")
            .expect("CNXN read failed")
            .expect("CNXN got unexpected EOF");
        assert_eq!(reply.cmd, CNXN);
    }

    #[tokio::test(start_paused = true)]
    async fn disconnect_breaks_cycle_drops_held_and_stops_writer() {
        let adb = Adb::new(PathBuf::from("/unused"));
        let mut dev = hold_fake(&adb, 5555).await;
        let held = adb.held.lock().await.clone().unwrap();
        assert_eq!(Arc::weak_count(&held), 2, "reader and writer hold Weak<Held>");
        let mut station = adb.open().await.unwrap();
        station_cnxn(&mut station).await;

        // adbd disconnects cleanly (EOF on reader).
        dev.to_reader.take();

        assert_dropped(dev.read_dropped, "reader half").await;
        assert_dropped(dev.write_dropped, "writer half").await;
        assert_eq!(Arc::weak_count(&held), 0, "reader and writer did not release Weak<Held>");
        let eof = tokio::time::timeout(std::time::Duration::from_secs(5), read_packet(&mut station))
            .await
            .expect("station did not see EOF on disconnect")
            .unwrap();
        assert_eq!(eof, None);
        let weak = Arc::downgrade(&held);
        drop(held);
        assert_eq!(adb.state().await, None);
        tokio::task::yield_now().await;
        assert_eq!(weak.strong_count(), 0, "Held strong ref leaked after disconnect");
        assert!(weak.upgrade().is_none(), "Held was not dropped after disconnect");
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_adb_closes_active_session_and_stops_both_tasks() {
        let adb = Adb::new(PathBuf::from("/unused"));
        let dev = hold_fake(&adb, 5555).await;
        let weak = {
            let slot = adb.held.lock().await;
            let h = slot.as_ref().unwrap();
            assert_eq!(Arc::weak_count(h), 2, "reader and writer hold Weak<Held>");
            Arc::downgrade(h)
        };
        let mut station = adb.open().await.unwrap();
        station_cnxn(&mut station).await;

        // Drop Adb while adbd connection is still live and idle.
        drop(adb);

        assert_dropped(dev.read_dropped, "reader half").await;
        assert_dropped(dev.write_dropped, "writer half").await;
        let eof = tokio::time::timeout(std::time::Duration::from_secs(5), read_packet(&mut station))
            .await
            .expect("station did not see EOF on Adb drop")
            .unwrap();
        assert_eq!(eof, None);
        tokio::task::yield_now().await;
        assert_eq!(weak.strong_count(), 0, "Held strong ref leaked after Adb drop");
        assert!(weak.upgrade().is_none(), "Held was not dropped after Adb drop");
    }

    #[tokio::test(start_paused = true)]
    async fn hold_replacing_port_closes_old_connection_and_sessions() {
        let adb = Adb::new(PathBuf::from("/unused"));
        let mut dev1 = hold_fake(&adb, 5555).await;
        let weak1 = Arc::downgrade(adb.held.lock().await.as_ref().unwrap());
        let mut station1 = adb.open().await.unwrap();
        station_cnxn(&mut station1).await;

        // Verify packet flows on the first held session.
        station1.write_all(&Packet::new(OPEN, 1, 0, b"shell:\0".to_vec()).bytes()).await.unwrap();
        let sent1 = tokio::time::timeout(std::time::Duration::from_secs(5), dev1.from_writer.recv())
            .await
            .expect("first session packet timed out")
            .expect("first writer closed early");
        assert_eq!(Packet::parse_header(sent1[..24].try_into().unwrap()).unwrap().0, OPEN);

        // Replace with a new port while the old connection is still open and idle.
        let mut dev2 = hold_fake(&adb, 5556).await;
        assert_eq!(adb.state().await, Some(5556));

        assert_dropped(dev1.read_dropped, "old reader half").await;
        assert_dropped(dev1.write_dropped, "old writer half").await;
        let eof = tokio::time::timeout(std::time::Duration::from_secs(5), read_packet(&mut station1))
            .await
            .expect("old station did not see EOF on port switch")
            .unwrap();
        assert_eq!(eof, None);
        tokio::task::yield_now().await;
        assert_eq!(weak1.strong_count(), 0, "old Held strong ref leaked on port switch");
        assert!(weak1.upgrade().is_none(), "old Held was not dropped on port switch");

        // Holding the same live port again is a no-op.
        adb.hold_with::<FakeRead, FakeWrite, _, _>(5556, |_| async { panic!("should not reconnect live port") })
            .await
            .unwrap();

        // New held session works cleanly in both directions.
        let mut station2 = adb.open().await.unwrap();
        station_cnxn(&mut station2).await;
        station2.write_all(&Packet::new(OPEN, 2, 0, b"shell:\0".to_vec()).bytes()).await.unwrap();
        let sent2 = tokio::time::timeout(std::time::Duration::from_secs(5), dev2.from_writer.recv())
            .await
            .expect("second session packet timed out")
            .expect("second writer closed early");
        let (cmd, ours, _, _) = Packet::parse_header(sent2[..24].try_into().unwrap()).unwrap();
        assert_eq!(cmd, OPEN);
        dev2.to_reader.as_ref().unwrap().send(Ok(Packet::new(OKAY, 42, ours, Vec::new()).bytes())).unwrap();
        let okay = tokio::time::timeout(std::time::Duration::from_secs(5), read_packet(&mut station2))
            .await
            .expect("OKAY from new held session timed out")
            .unwrap()
            .expect("unexpected EOF on new held session");
        assert_eq!(okay, p(OKAY, 42, 2));

        drop(adb);
        assert_dropped(dev2.read_dropped, "new reader half").await;
        assert_dropped(dev2.write_dropped, "new writer half").await;
    }

    #[tokio::test(start_paused = true)]
    async fn writer_error_drains_routes_and_stops_reader() {
        let adb = Adb::new(PathBuf::from("/unused"));
        let dev = hold_fake(&adb, 5555).await;
        let held = adb.held.lock().await.clone().unwrap();
        assert_eq!(Arc::weak_count(&held), 2, "reader and writer hold Weak<Held>");
        let mut station = adb.open().await.unwrap();
        station_cnxn(&mut station).await;

        // Inject write failure while reader remains open and blocked.
        dev.fail_writes.store(true, Ordering::SeqCst);
        station.write_all(&Packet::new(OPEN, 1, 0, b"shell:\0".to_vec()).bytes()).await.unwrap();

        assert_dropped(dev.write_dropped, "writer half").await;
        assert_dropped(dev.read_dropped, "reader half").await;
        assert_eq!(Arc::weak_count(&held), 0, "reader and writer did not release Weak<Held>");
        assert!(held.state.lock().unwrap().routes.sessions.is_empty(), "routes.sessions was not drained on writer error");
        let eof = tokio::time::timeout(std::time::Duration::from_secs(5), read_packet(&mut station))
            .await
            .expect("station did not see EOF after writer error")
            .unwrap();
        assert_eq!(eof, None);
        let weak = Arc::downgrade(&held);
        drop(held);
        assert_eq!(adb.state().await, None);
        tokio::task::yield_now().await;
        assert_eq!(weak.strong_count(), 0, "Held strong ref leaked after writer error");
        assert!(weak.upgrade().is_none(), "Held was not dropped after writer error");
    }

    #[tokio::test(start_paused = true)]
    async fn serve_against_closed_held_fails_cleanly() {
        let adb = Adb::new(PathBuf::from("/unused"));
        let mut dev = hold_fake(&adb, 5555).await;
        let held = adb.held.lock().await.clone().unwrap();

        // Open a station pipe before disconnect, without sending CNXN yet (open -> serve race).
        let mut pending_station = adb.open().await.unwrap();

        // Disconnect adbd and wait for teardown.
        dev.to_reader.take();
        assert_dropped(dev.read_dropped, "reader half").await;
        assert_dropped(dev.write_dropped, "writer half").await;

        // Pending station session from open() must terminate cleanly without registering.
        let eof1 = tokio::time::timeout(std::time::Duration::from_secs(5), read_packet(&mut pending_station))
            .await
            .expect("pending station did not close when Held died before CNXN")
            .unwrap();
        assert_eq!(eof1, None);
        assert!(held.state.lock().unwrap().routes.sessions.is_empty());

        // A serve() starting against an already-closed Held with CNXN already queued must fail cleanly.
        let (mut late_station, here) = tokio::io::duplex(2 * MAX_PAYLOAD as usize);
        late_station
            .write_all(&Packet::new(CNXN, 0x0100_0001, MAX_PAYLOAD, b"host::\0".to_vec()).bytes())
            .await
            .unwrap();
        let task = tokio::spawn(serve(held.clone(), 99, here));
        tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .expect("serve against closed Held hung")
            .unwrap();
        let eof2 = tokio::time::timeout(std::time::Duration::from_secs(5), read_packet(&mut late_station))
            .await
            .expect("late station did not see EOF")
            .unwrap();
        assert_eq!(eof2, None);
        assert!(held.state.lock().unwrap().routes.sessions.is_empty());

        // Direct registration after CNXN write against a closed Held is rejected atomically.
        let (tx, _rx) = mpsc::unbounded_channel();
        assert!(!held.register_session(100, tx));
        assert!(held.state.lock().unwrap().routes.sessions.is_empty());

        let weak = Arc::downgrade(&held);
        drop(held);
        drop(adb);
        tokio::task::yield_now().await;
        assert_eq!(weak.strong_count(), 0, "Held strong ref leaked after serve against closed Held");
        assert!(weak.upgrade().is_none(), "Held was not dropped after serve against closed Held");
    }
}
