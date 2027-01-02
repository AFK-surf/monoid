//! Native I/O for the Pion core. The core calls bundled SQLite directly through the sf_sqlite3_* exports.
//!
//! Operations are named and take JSON and maybe bytes. `sf_shell_call` answers later through
//! `complete(ctx, id, json, error, bytes)` from any thread; `sf_shell_call_sync` answers at once.

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};

use iroh::Endpoint;
use iroh::endpoint::Connection;
use serde_json::{Value, json};

// The phone's own adb (`adb.*`): of the apps only Android's links it (and libadb with RSA, on aws-lc-rs), the station
// beside its Android TV identity; elsewhere those ops are refused (net.rs). Its tests run with `--features station`, so
// a test build of the apps' shell (Windows': its DLL) links no more than the app does.
#[cfg(any(target_os = "android", feature = "station"))]
mod adb;
mod crypto;
mod ffi;
mod handles;
#[cfg(feature = "station")]
mod image_thumb;
#[cfg(feature = "station")]
mod android_tv_tls;
mod iroh_ops;
mod istream;
mod keep;
mod log;
mod mesh;
mod net;
mod screen_dgram;
mod screen_tap;
mod sqlite_ffi;
mod storage;
#[cfg(any(feature = "station", not(any(target_os = "ios", target_os = "android")), test))]
mod tar;
mod tls;
mod webrtc;
mod work;
mod zstd_ops;

#[cfg(test)]
mod tests;

pub use sqlite_ffi::*;
pub use crypto::{sf_mlkem768_decapsulate, sf_mlkem768_encapsulate, sf_mlkem768_public, sf_mlkem768_validate_public};
pub use ffi::{
    Complete, Media, Say, sf_free, sf_shell_call, sf_shell_call_sync, sf_shell_screen_ack, sf_shell_screen_ack_wait, sf_shell_screen_input, sf_shell_set_media, sf_shell_set_say, sf_shell_start,
    sf_shell_stats, sf_shell_stop,
};
#[cfg(target_os = "android")]
pub use ffi::sf_shell_init_android;

use ffi::Ctx;
use iroh_ops::Kept;
use istream::Halves;
use net::{HttpResponse, Listener, SocketClose, SocketRead, SocketWrite, WsBounds, WsCloseGuard, WsFrame, WsWrite, http_client, http_plain_client};
use screen_tap::Tell;
use tls::tls_config;
use zstd_ops::Unzstd;

/// An answer: JSON, and bytes where the operation has them.
pub(crate) struct Answer {
    pub(crate) json: Value,
    pub(crate) bytes: Option<Vec<u8>>,
}

impl Answer {
    pub(crate) fn json(json: Value) -> Answer {
        Answer { json, bytes: None }
    }
    pub(crate) fn bytes(json: Value, bytes: Vec<u8>) -> Answer {
        Answer { json, bytes: Some(bytes) }
    }
}

pub(crate) type Done = Result<Answer, String>;

pub(crate) fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

pub(crate) fn str_of<'a>(v: &'a Value, k: &str) -> Result<&'a str, String> {
    v.get(k).and_then(Value::as_str).ok_or_else(|| format!("missing {k}"))
}

pub(crate) fn id_of(v: &Value) -> Result<u64, String> {
    v.get("id").and_then(Value::as_u64).ok_or_else(|| "missing id".to_string())
}

#[derive(Clone)]
pub(crate) enum Handle {
    Response(Arc<tokio::sync::Mutex<HttpResponse>>),
    Ws {
        incoming: Arc<tokio::sync::Mutex<tokio::sync::mpsc::Receiver<Result<WsFrame, String>>>>,
        incoming_bytes: Arc<std::sync::atomic::AtomicUsize>,
        incoming_space: Arc<tokio::sync::Notify>,
        outgoing: tokio::sync::mpsc::Sender<WsWrite>,
        outgoing_bytes: Arc<std::sync::atomic::AtomicUsize>,
        bounds: WsBounds,
        duplex: bool,
        close: Arc<SocketClose>,
        _guard: Arc<WsCloseGuard>,
    },
    /// A socket to the device's own port, or a station's session on the phone's adb (`adb.open`).
    Tcp { read: SocketRead, write: SocketWrite, close: Arc<SocketClose> },
    Endpoint(Endpoint, Arc<Kept>),
    Conn(Connection),
    /// A connection that closed, let go (its state, its streams), with what the core may still ask of it; `conn.close`
    /// with `forget: true` lets it go entirely, before or after it closed.
    Gone { remote: String, alpn: String, reason: Value, stats: Value },
    /// An endpoint closed (`iroh.close`), let go, with what the core may still ask of it: one bound anew in its place
    /// leaves a dial still under way on it asking its relays as it fails (mesh.ts `link`), as the station's addon answers.
    /// `iroh.close` with `forget: true` lets it go entirely, before or after it closed.
    Unbound { id: String },
    IStream(Arc<Halves>),
    /// A socket listening on this machine (`tcp.listen`, `unix.listen`): what a station's program serves (station/mb).
    Listener { listener: Arc<Listener>, close: Arc<SocketClose> },
    /// A zstd stream being taken apart (`zstd.open`).
    Unzstd(Arc<Mutex<Unzstd>>),
    /// A zstd stream being made (`zstd.stream`): each piece given flushed out whole (station/mesh/compress.ts's way).
    Zstd(Arc<Mutex<zstd::stream::raw::Encoder<'static>>>),
    /// A directory sync's sending (`pack.open`): each file's Git blob id as its pieces are packed (`zstd.pack`), by path,
    /// with where its next piece starts.
    Pack(Arc<Mutex<HashMap<String, (sha1::Sha1, u64)>>>),
    /// Work on files that may be told to stop (`work.open`).
    Work(Arc<work::Work>),
    /// A single-audio-track WebRTC peer session (`webrtc.offer` / `webrtc.answer` / `webrtc.audio_in` / `webrtc.next_event`).
    WebRtc(Arc<webrtc::WebRtcHandle>),
}

impl Handle {
    pub(crate) fn tcp<R, W>(read: R, write: W) -> Handle
    where
        R: tokio::io::AsyncRead + Send + Unpin + 'static,
        W: tokio::io::AsyncWrite + Send + Unpin + 'static,
    {
        Handle::Tcp {
            read: Arc::new(tokio::sync::Mutex::new(Box::new(read))),
            write: Arc::new(tokio::sync::Mutex::new(Box::new(write))),
            close: SocketClose::new(),
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            Handle::Response(_) => "response",
            Handle::Ws { .. } => "ws",
            Handle::Tcp { .. } => "tcp",
            Handle::Endpoint(..) => "endpoint",
            Handle::Conn(_) => "conn",
            Handle::Gone { .. } => "gone",
            Handle::Unbound { .. } => "unbound",
            Handle::IStream(_) => "stream",
            Handle::Listener { .. } => "listener",
            Handle::Unzstd(_) => "unzstd",
            Handle::Zstd(_) => "zstd",
            Handle::Pack(_) => "pack",
            Handle::Work(_) => "work",
            Handle::WebRtc(_) => "webrtc",
        }
    }
}

type Job = Box<dyn FnOnce() + Send>;

pub(crate) struct Inner {
    pub(crate) complete: Complete,
    pub(crate) ctx: Ctx,
    pub(crate) dir: PathBuf,
    /// One thread does every file job, in the order they were asked for (as the Rust core's did).
    disk: Mutex<mpsc::Sender<Job>>,
    pub(crate) tls: Arc<rustls::ClientConfig>,
    /// Cached client TLS config with `http/1.1` ALPN for raced HTTPS requests (reuses TLS session cache).
    pub(crate) tls_h1: Arc<rustls::ClientConfig>,
    pub(crate) http: Mutex<reqwest::Client>,
    /// The pool of requests that follow redirects (`redirect: "follow"`, up to ten); `http` follows none.
    pub(crate) http_follow: Mutex<reqwest::Client>,
    /// Cleartext `http://` pools with a shorter idle timeout (`HTTP_PLAIN_POOL_IDLE_TIMEOUT`) so POSTs do not race
    /// Node.js and local HTTP/1.1 servers' default 5 s keep-alive close.
    pub(crate) http_plain: Mutex<reqwest::Client>,
    pub(crate) http_plain_follow: Mutex<reqwest::Client>,
    /// A pool for each way requests go (`entry`: station/AGENTS.md, Cloud TCP entries; `addrs`: a plugin's checked
    /// addresses) and whether it follows redirects, the last used at the end (`net::WAY_POOLS_MOST`).
    pub(crate) entries: Mutex<Vec<(net::Way, bool, reqwest::Client)>>,
    /// A pool for each set of extra certificates requests bring (`caPem`), the last used at the end. A station with
    /// `NODE_EXTRA_CA_CERTS` sends the same text with each request.
    pub(crate) ca_pools: Mutex<Vec<(net::CaPool, reqwest::Client)>>,
    /// Fetch calls still owned by the core. Their exchange is dropped when its caller stops waiting, even between
    /// response headers and the body. Registered before spawning, so an immediate cancellation cannot miss it.
    pub(crate) fetches: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<()>>>,
    pub(crate) handles: Mutex<handles::Handles>,
    pub(crate) next: AtomicU64,
    /// Where a message for the app goes straight from here (`sf_shell_set_say`): none, nothing is tapped.
    pub(crate) say: Mutex<Option<(Say, Ctx)>>,
    /// Where a tapped view's records are offered first (`sf_shell_set_media`): none, all are said.
    pub(crate) media: Mutex<Option<(Media, Ctx)>>,
    #[cfg(any(target_os = "android", feature = "station"))]
    pub(crate) adb: adb::Adb,
    /// Each connection's datagrams' reader, by its handle, while a view takes them (screen_dgram.rs `route`).
    pub(crate) demuxes: Mutex<HashMap<u64, Arc<Mutex<std::sync::Weak<screen_dgram::Demux>>>>>,
    /// Live routed-worker tables for `conn.hand`, keyed by the client's `streams` Unix socket path so
    /// route updates (`conn.routes`) take effect immediately on already-open QUIC connections.
    pub(crate) routed: Mutex<HashMap<String, Arc<istream::RoutedTable>>>,
    /// Bounded pool of reusable streaming zstd decoders (`zstd.open`/`zstd.close`).
    pub(crate) unzstd_pool: zstd_ops::UnzstdPool,
    /// Lightweight bounded table of recently closed WebRTC session reasons (`(id, reason)`),
    /// kept after removing the heavy handle from `handles` so one final `webrtc.next_event`
    /// can observe `Closed(reason)`.
    pub(crate) webrtc_closed: Mutex<std::collections::VecDeque<(u64, String)>>,
}

pub struct Shell {
    pub(crate) runtime: tokio::runtime::Runtime,
    pub(crate) inner: Arc<Inner>,
}

/// What the shells have been asked, for when the app's memory runs away (the app's MemoryWatch.kt): the calls by
/// operation since the process started and those not answered yet, and the shells' handles by kind. A loop between the
/// core and the shell shows as one operation far ahead of the rest.
#[derive(Default)]
struct Stats {
    calls: HashMap<String, (u64, i64)>,
    shells: Vec<std::sync::Weak<Inner>>,
}

static STATS: std::sync::LazyLock<Mutex<Stats>> = std::sync::LazyLock::new(Mutex::default);

/// One more of `what` (the shell's own doings, beside the operations asked: `tap.video`, a remote screen's frame said to
/// the app), as counted operations are.
pub(crate) fn tally(what: &str) {
    let mut stats = STATS.lock().unwrap();
    // (no name made again for each: a screen's frames are counted a hundred times a second)
    match stats.calls.get_mut(what) {
        Some(c) => c.0 += 1,
        None => {
            stats.calls.insert(what.to_string(), (1, 0));
        }
    }
}

pub(crate) fn counted(op: &str, started: bool) {
    let mut stats = STATS.lock().unwrap();
    let c = stats.calls.entry(op.to_string()).or_default();
    if started {
        c.0 += 1;
        c.1 += 1;
    } else {
        c.1 -= 1;
    }
}

pub(crate) fn stats_json() -> Value {
    // Snapshot `calls` and live shell refs under `STATS`, then drop `STATS` before reading per-shell state so
    // `counted()`/`tally()` across shell threads never stall behind per-shell locks.
    let (calls, shells) = {
        let mut stats = STATS.lock().unwrap();
        stats.shells.retain(|w| w.strong_count() > 0);
        let calls: serde_json::Map<String, Value> = stats.calls.iter().map(|(op, (n, open))| (op.clone(), json!([n, open]))).collect();
        let shells: Vec<Arc<Inner>> = stats.shells.iter().filter_map(std::sync::Weak::upgrade).collect();
        (calls, shells)
    };
    let mut handles: HashMap<&'static str, u64> = HashMap::new();
    for inner in shells {
        for h in inner.handles.lock().unwrap().values() {
            *handles.entry(h.kind()).or_default() += 1;
        }
    }
    json!({ "calls": calls, "handles": handles })
}

impl Tell for Inner {
    fn media(&self, call: u64, kind: u8, key: bool, seq: u64, ts: u64, bytes: &[u8]) -> bool {
        let Some((media, ctx)) = &*self.media.lock().unwrap() else { return false };
        media(ctx.0, call, kind, key as u8, seq, ts, bytes.as_ptr(), bytes.len()) != 0
    }

    /// A message for the app said from here (`say`), as the core says one.
    fn say(&self, text: &[u8], bytes: Option<&[u8]>) {
        let Some((say, ctx)) = &*self.say.lock().unwrap() else { return };
        let (b, blen) = match bytes {
            Some(b) => (if b.is_empty() { [0u8; 1].as_ptr() } else { b.as_ptr() }, b.len()),
            None => (std::ptr::null(), 0),
        };
        say(ctx.0, text.as_ptr(), text.len(), b, blen);
    }
}

impl Inner {
    pub(crate) fn keep(&self, handle: Handle) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.handles.lock().unwrap().insert(id, handle);
        id
    }

    pub(crate) fn handle(&self, id: u64) -> Result<Handle, String> {
        self.handles.lock().unwrap().get(&id).cloned().ok_or_else(|| format!("no handle {id}"))
    }

    pub(crate) fn drop_handle(&self, id: u64) -> Option<Handle> {
        self.handles.lock().unwrap().remove(&id)
    }

    /// A job for the disk thread, answered when done.
    pub(crate) async fn disk<T: Send + 'static>(&self, job: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
        let (done, answer) = tokio::sync::oneshot::channel();
        self.disk.lock().unwrap().send(Box::new(move || {
            let _ = done.send(job());
        })).map_err(|_| "the disk thread is gone".to_string())?;
        answer.await.map_err(|_| "the disk thread is gone".to_string())?
    }

    pub(crate) async fn run(self: &Arc<Self>, op: &str, a: Value, bytes: Option<Vec<u8>>) -> Done {
        match op {
            "tcp.close" => {
                // Signal cancellation before removing the handle so any in-flight `tcp.read` / `tcp.write`
                // wakes and returns immediately. Only explicit `tcp.close` triggers this signal (never
                // `drop_handle` ownership transfer in `tcp.pipe` / `istream.pipe`).
                let id = id_of(&a)?;
                let removed = {
                    let mut handles = self.handles.lock().unwrap();
                    if let Some(Handle::Tcp { close, .. }) = handles.get(&id) {
                        close.close();
                    }
                    handles.remove(&id)
                };
                drop(removed);
                Ok(Answer::json(json!({})))
            }
            "ws.close" => {
                // Signal cancellation before removing the handle so any in-flight `ws.next` wakes
                // immediately and returns `{end: true}` (discarding unread incoming frames), while the
                // background task closes `outgoing_rx` and drains already-accepted outgoing frames
                // within its bounded 2 s close deadline.
                let id = id_of(&a)?;
                let removed = {
                    let mut handles = self.handles.lock().unwrap();
                    if let Some(Handle::Ws { close, .. }) = handles.get(&id) {
                        close.close();
                    }
                    handles.remove(&id)
                };
                drop(removed);
                Ok(Answer::json(json!({})))
            }
            "listen.close" => {
                // Signal cancellation before removing the handle so any in-flight `tcp.accept` wakes
                // immediately and drops its `Arc<Listener>`, releasing the bound port or Unix socket FD.
                let id = id_of(&a)?;
                let removed = {
                    let mut handles = self.handles.lock().unwrap();
                    if let Some(Handle::Listener { close, .. }) = handles.get(&id) {
                        close.close();
                    }
                    handles.remove(&id)
                };
                drop(removed);
                Ok(Answer::json(json!({})))
            }
            "stream.close" | "zstd.close" | "pack.close" | "work.close" => {
                // Dropping the response or the halves closes it.
                self.drop_handle(id_of(&a)?);
                Ok(Answer::json(json!({})))
            }
            "webrtc.offer"
            | "webrtc.answer"
            | "webrtc.audio_in"
            | "webrtc.next_event"
            | "webrtc.close" => self.run_webrtc(op, &a, bytes).await,
            "fetch"
            | "stream.open"
            | "stream.read"
            | "ws.open"
            | "ws.next"
            | "ws.send"
            | "ws.ping"
            | "tcp.open"
            | "tcp.dial"
            | "tls.connect"
            | "tls.upgrade_server"
            | "adb.pair"
            | "adb.hold"
            | "adb.state"
            | "adb.open"
            | "tcp.listen"
            | "unix.listen"
            | "tcp.pipe"
            | "tcp.accept"
            | "tcp.read"
            | "tcp.write"
            | "tcp.end"
            | "unix.open"
            | "dns.resolve"
            | "reset" => self.run_net(op, &a, bytes).await,
            "zstd.compress"
            | "zstd.unpack"
            | "zstd.stream"
            | "zstd.open"
            | "zstd.push"
            | "pack.open"
            | "zstd.pack"
            | "zstd.segments"
            | "zstd.check"
            | "tar.pack"
            | "tar.unpack"
            | "tar.file"
            | "work.open"
            | "work.stop" => self.run_zstd(op, &a, bytes).await,
            "storage.get" | "storage.set" | "storage.delete" => self.run_storage(op, &a, bytes).await,
            #[cfg(feature = "station")]
            "image.thumb" => image_thumb::run(a, bytes).await,
            #[cfg(feature = "station")]
            "atv.identity" => android_tv_tls::identity().await,
            #[cfg(feature = "station")]
            "atv.read" => {
                let ms = a.get("timeoutMs").and_then(Value::as_u64).filter(|&ms| ms > 0 && ms <= 10_000).ok_or("invalid Android TV read timeout")?;
                match tokio::time::timeout(std::time::Duration::from_millis(ms), self.run_net("tcp.read", &a, None)).await {
                    Ok(reply) => reply,
                    Err(_) => Ok(Answer::json(json!({ "timeout": true }))),
                }
            }
            #[cfg(feature = "station")]
            "atv.tls" => {
                let (socket, mut details) = android_tv_tls::connect(&a).await?;
                details["id"] = json!(self.keep(socket));
                Ok(Answer::json(details))
            }
            "iroh.bind"
            | "iroh.meshSubscribe"
            | "iroh.meshUnsubscribe"
            | "iroh.meshAttachLeaf"
            | "iroh.meshUseLeaf"
            | "iroh.meshDetachLeaf"
            | "iroh.meshConfigure"
            | "iroh.meshRemove"
            | "iroh.connect"
            | "iroh.accept"
            | "iroh.setRelayEntries"
            | "iroh.networkChange"
            | "iroh.noteWake"
            | "iroh.close"
            | "iroh.disabledRelays"
            | "iroh.online"
            | "iroh.insertRelay"
            | "iroh.removeRelay"
            | "iroh.publicRelays"
            | "iroh.keep"
            | "iroh.setCongestion"
            | "iroh.setAlpns"
            | "iroh.setDht"
            | "iroh.holdIncoming"
            | "iroh.probeRelay"
            | "conn.openBi"
            | "conn.openUni"
            | "conn.acceptBi"
            | "conn.closed"
            | "conn.close"
            | "conn.answers" => self.run_iroh(op, &a, bytes).await,
            "conn.hand"
            | "conn.routes"
            | "istream.tap"
            | "istream.mediaDatagrams"
            | "istream.receiveMediaDatagrams"
            | "istream.read"
            | "istream.write"
            | "istream.finish"
            | "istream.stopped"
            | "istream.reset"
            | "istream.pipe"
            | "istream.hand" => self.run_istream(op, &a, bytes).await,
            other => Err(format!("no operation {other}")),
        }
    }

    pub(crate) fn run_sync(&self, op: &str, a: &Value) -> Result<Value, String> {
        // Whether a screen view's Opus sound is decoded here (ScreenTap): only where its tap says to the app, so the
        // core asks the station for Opus only then (client/core-ts hosts/bridge.ts `opus`), else PCM.
        if op == "tap.opus" {
            return Ok(json!(self.say.lock().unwrap().is_some()));
        }
        // Whether a view's frames may come as datagrams here (`istream.receiveMediaDatagrams`): a shell from before says
        // no such op (client/core-ts hosts/bridge.ts `mediaDatagrams`).
        if op == "istream.datagrams" {
            return Ok(json!(true));
        }
        if op == "conn.routes" {
            return self.update_routes(a);
        }
        if op == "fetch.cancel" {
            let pending = self.fetches.lock().unwrap().remove(&id_of(a)?);
            return Ok(json!(pending.is_some_and(|cancel| cancel.send(()).is_ok())));
        }
        if op == "storage.path" {
            return self.storage_path_of(a);
        }
        if let Some(value) = crypto::run_sync(op, a)? {
            return Ok(value);
        }
        if op.starts_with("iroh.") || op.starts_with("conn.") || op == "dht.said" {
            return self.run_iroh_sync(op, a);
        }
        Err(format!("no operation {op}"))
    }
}

/// An app's network and disk threads below its UI (`-8`, its frames drawn) and its core (`-4`): Android runs every thread
/// at nice 0 unless told, so the shell's QUIC, TLS and HTTP/2 work and its disk jobs took cores from the frames the
/// person waits on (THREAD_PRIORITY_BACKGROUND, nice 10, for the calling thread alone).
#[cfg(target_os = "android")]
fn demote_background_thread() {
    // SAFETY: setpriority only reads its arguments; `who` 0 is the calling thread on Linux.
    unsafe {
        let _ = libc::setpriority(libc::PRIO_PROCESS as _, 0, 10);
    }
}

impl Shell {
    pub fn start(dir: PathBuf, complete: Complete, ctx: *mut c_void) -> std::io::Result<Shell> {
        std::fs::create_dir_all(&dir)?;
        // Two threads in an app; a station's program says how many it is to have (STILLFAIL_SHELL_THREADS: the station's
        // front, whose threads carry every byte of the station's iroh, its addon's on as many as the machine has cores).
        let threads = std::env::var("STILLFAIL_SHELL_THREADS").ok().and_then(|n| n.parse::<usize>().ok()).filter(|n| *n > 0).unwrap_or(2);
        let mut builder = tokio::runtime::Builder::new_multi_thread();
        builder.worker_threads(threads).thread_name("stillfail-shell").enable_all();
        #[cfg(target_os = "android")]
        builder.on_thread_start(demote_background_thread);
        let runtime = builder.build()?;
        let (jobs, queue) = mpsc::channel::<Job>();
        std::thread::Builder::new().name("stillfail-disk".into()).spawn(move || {
            #[cfg(target_os = "android")]
            demote_background_thread();
            for job in queue {
                job();
            }
        })?;
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let tls = Arc::new(tls_config());
        let tls_h1 = Arc::new(tls::tls_config_with_ca(None, Some(&["http/1.1".to_string()])));
        let http = Mutex::new(http_client(&tls, false));
        let http_follow = Mutex::new(http_client(&tls, true));
        let http_plain = Mutex::new(http_plain_client(&tls, false));
        let http_plain_follow = Mutex::new(http_plain_client(&tls, true));
        #[cfg(any(target_os = "android", feature = "station"))]
        let adb = adb::Adb::new(dir.clone());
        let inner = Arc::new(Inner {
            complete,
            ctx: Ctx(ctx),
            dir,
            disk: Mutex::new(jobs),
            tls,
            tls_h1,
            http,
            http_follow,
            http_plain,
            http_plain_follow,
            entries: Mutex::default(),
            ca_pools: Mutex::default(),
            fetches: Mutex::default(),
            handles: Mutex::default(),
            next: AtomicU64::new(1),
            say: Mutex::default(),
            media: Mutex::default(),
            #[cfg(any(target_os = "android", feature = "station"))]
            adb,
            demuxes: Mutex::default(),
            routed: Mutex::default(),
            unzstd_pool: Arc::new(Mutex::new(Vec::new())),
            webrtc_closed: Mutex::default(),
        });
        STATS.lock().unwrap().shells.push(Arc::downgrade(&inner));
        Ok(Shell { runtime, inner })
    }

    pub fn call(&self, id: u64, op: String, json: &[u8], bytes: Option<Vec<u8>>) {
        let inner = self.inner.clone();
        let args = match parse_args_json(json) {
            Ok(args) => args,
            // Refused before any registration (fetch cancel), answered on a runtime thread like any other call.
            Err(error) => {
                self.runtime.spawn(async move {
                    let error = error.into_bytes();
                    (inner.complete)(inner.ctx.0, id, std::ptr::null(), 0, error.as_ptr(), error.len(), std::ptr::null(), 0, 0);
                });
                return;
            }
        };
        // A fetch, a dial's handshake (iroh.connect), a WebSocket's opening (ws.open) and a stream's head or next piece
        // (stream.open, stream.read): given up when the core cancels the call, its connection dropped, which closes it (a
        // dial left going retransmitted its Initial for the connection's whole idle timeout: the station addon's `dial`,
        // station/native/mesh/src/lib.rs; a WebSocket's handshake left going held its socket until the other side spoke), and
        // an Android TV's TLS connection (atv.tls), whose only deadline is the station's.
        let cancelled = if matches!(op.as_str(), "fetch" | "iroh.connect" | "ws.open" | "stream.open" | "stream.read" | "tcp.dial" | "tls.connect" | "tls.upgrade_server" | "atv.tls" | "webrtc.offer" | "webrtc.next_event") {
            let (cancel, cancelled) = tokio::sync::oneshot::channel();
            inner.fetches.lock().unwrap().insert(id, cancel);
            Some(cancelled)
        } else {
            None
        };
        counted(&op, true);
        self.runtime.spawn(async move {
            let done = if let Some(cancelled) = cancelled {
                let done = tokio::select! {
                    biased;
                    _ = cancelled => Err("cancelled".into()),
                    done = inner.run(&op, args, bytes) => done,
                };
                inner.fetches.lock().unwrap().remove(&id);
                done
            } else {
                inner.run(&op, args, bytes).await
            };
            counted(&op, false);
            let (json, error, bytes) = match done {
                Ok(answer) => (serde_json::to_vec(&answer.json).unwrap_or_default(), Vec::new(), answer.bytes),
                Err(e) => (Vec::new(), if e.is_empty() { b"failed".to_vec() } else { e.into_bytes() }, None),
            };
            let (b, blen, has) = match &bytes {
                Some(b) => (b.as_ptr(), b.len(), 1),
                None => (std::ptr::null(), 0, 0),
            };
            (inner.complete)(inner.ctx.0, id, json.as_ptr(), json.len(), error.as_ptr(), error.len(), b, blen, has);
        });
    }

    /// The Hub's pure ML-DSA-87 operations use raw bytes encoded as hex in the shell JSON.
    /// `crypto.mldsa87Keygen` {seed?} returns {seed, publicKey}. The optional seed is 32 bytes. Omit it to use system randomness.
    /// `crypto.mldsa87Sign` {seed, message} returns {signature}. The signature is 4627 bytes, with an empty FIPS 204 context.
    /// `crypto.mldsa87Verify` {publicKey, message, signature} returns {ok}. The public key is 2592 bytes.
    pub fn call_sync(&self, op: &str, json: &[u8]) -> Vec<u8> {
        let args = match parse_args_json(json) {
            Ok(args) => args,
            Err(error) => return serde_json::to_vec(&json!({ "error": error })).unwrap_or_default(),
        };
        counted(op, true);
        counted(op, false);
        let out = match self.inner.run_sync(op, &args) {
            Ok(value) => json!({ "value": value }),
            Err(error) => json!({ "error": error }),
        };
        serde_json::to_vec(&out).unwrap_or_default()
    }
}

/// A call's arguments: none (an empty slice) are `null`; anything else must be JSON, refused with the parser's reason
/// rather than run as `null`.
pub(crate) fn parse_args_json(json: &[u8]) -> Result<Value, String> {
    if json.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(json).map_err(|e| format!("invalid args json: {e}"))
}
