//! HTTP/TLS/WayResolver, WebSocket, local TCP/Unix/named-pipe sockets, listeners, and ADB socket operations.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{Connector, MaybeTlsStream};

use crate::tls;
use crate::{Answer, Done, Handle, Inner, err, id_of, str_of};

/// A socket's halves as the shell keeps them (`Handle::Tcp`).
pub(crate) type SocketRead = Arc<tokio::sync::Mutex<Box<dyn tokio::io::AsyncRead + Send + Unpin>>>;
pub(crate) type SocketWrite = Arc<tokio::sync::Mutex<Box<dyn tokio::io::AsyncWrite + Send + Unpin>>>;

/// Cancellation signal for a `Handle::Tcp` socket, triggered only by explicit `tcp.close` (never by `drop_handle`
/// ownership transfer such as `tcp.pipe` or `istream.pipe`).
#[derive(Default)]
pub(crate) struct SocketClose {
    closed: AtomicBool,
    notify: tokio::sync::Notify,
}

impl SocketClose {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub(crate) fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// Resolves immediately if already closed, or as soon as `close()` is called.
    pub(crate) async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            // Register in `Notify`'s waiter list before reading `closed` so a concurrent `close()` cannot slip
            // between the check and `.await` and lose the wakeup.
            notified.as_mut().enable();
            if self.is_closed() {
                return;
            }
            notified.await;
        }
    }
}

/// A WebSocket frame as `ws.next` gives it and `ws.send`/`ws.ping` take it.
pub(crate) enum WsFrame {
    Text(String),
    Binary(Vec<u8>),
    Ping,
    Pong,
    /// The other side's Close frame, with its code and reason where it gave them (`ws.next`'s `end`, and its `code` and
    /// `reason`: a presence socket the plane replaced, 4000, or whose station it removed, 4004).
    Close(Option<(u16, String)>),
}

impl WsFrame {
    pub(crate) fn byte_len(&self) -> usize {
        match self {
            WsFrame::Text(s) => s.len(),
            WsFrame::Binary(b) => b.len(),
            WsFrame::Close(Some((_, r))) => r.len(),
            WsFrame::Ping | WsFrame::Pong | WsFrame::Close(None) => 0,
        }
    }
}

pub(crate) struct WsWrite {
    frame: WsFrame,
    completion: Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
}

impl From<WsFrame> for WsWrite {
    fn from(frame: WsFrame) -> Self {
        Self { frame, completion: None }
    }
}

/// Bounded frame and byte limits for WebSocket incoming and outgoing channels.
#[derive(Clone, Copy)]
pub(crate) struct WsBounds {
    pub(crate) max_frames: usize,
    pub(crate) max_bytes: usize,
}

pub(crate) const DEFAULT_WS_BOUNDS: WsBounds = WsBounds {
    max_frames: 256,
    max_bytes: 16 * 1024 * 1024,
};

const DUPLEX_WS_INCOMING: WsBounds = WsBounds {
    max_frames: 1024,
    ..DEFAULT_WS_BOUNDS
};
const WS_INCOMING_OVERFLOW: &str = "websocket incoming queue overflow";
/// `ws.open`'s `maxFrames` range: at least one frame, at most what a Hub's outbox may hold twice over.
const WS_MAX_FRAMES_RANGE: std::ops::RangeInclusive<u64> = 1..=4096;
/// `ws.open`'s `maxBytes` range: one 64 KiB message at least, 64 MiB at most.
const WS_MAX_BYTES_RANGE: std::ops::RangeInclusive<u64> = 65536..=64 * 1024 * 1024;

/// A WebSocket's bounds from `ws.open`'s `maxFrames` and `maxBytes` (absent or `null`: `DEFAULT_WS_BOUNDS`), each a whole
/// number within its range; a socket whose other side sends in bursts (a Hub's single multiplexed socket) asks for the
/// bound its sender keeps, so a burst the sender allowed does not overflow here and close the socket.
pub(crate) fn ws_bounds_of(a: &Value) -> Result<WsBounds, String> {
    fn bound(a: &Value, key: &str, range: std::ops::RangeInclusive<u64>, default: usize) -> Result<usize, String> {
        match a.get(key) {
            None | Some(Value::Null) => Ok(default),
            Some(v) => match v.as_u64() {
                Some(n) if range.contains(&n) => Ok(n as usize),
                _ => Err(format!("websocket: {key} must be a whole number from {} to {}, not {v}", range.start(), range.end())),
            },
        }
    }
    Ok(WsBounds {
        max_frames: bound(a, "maxFrames", WS_MAX_FRAMES_RANGE, DEFAULT_WS_BOUNDS.max_frames)?,
        max_bytes: bound(a, "maxBytes", WS_MAX_BYTES_RANGE, DEFAULT_WS_BOUNDS.max_bytes)?,
    })
}

/// Signals `SocketClose` when the last `Handle::Ws` reference is dropped (e.g. on `Shell` teardown)
/// so the WebSocket background task always exits promptly without leaking.
pub(crate) struct WsCloseGuard(Arc<SocketClose>);

impl Drop for WsCloseGuard {
    fn drop(&mut self) {
        self.0.close();
    }
}

/// Aborts a spawned hyper connection driver task when the associated HTTP response is dropped or cancelled.
pub(crate) struct AbortOnDrop(Option<tokio::task::JoinHandle<()>>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(h) = self.0.take() {
            h.abort();
        }
    }
}

/// Unified HTTP response backing `Handle::Response` for both default `reqwest` calls and raced `hyper` calls.
pub(crate) enum HttpResponse {
    Reqwest(reqwest::Response),
    Hyper {
        status: u16,
        headers: Value,
        body: hyper::body::Incoming,
        _conn: AbortOnDrop,
    },
}

impl HttpResponse {
    pub(crate) fn status(&self) -> u16 {
        match self {
            HttpResponse::Reqwest(r) => r.status().as_u16(),
            HttpResponse::Hyper { status, .. } => *status,
        }
    }

    pub(crate) fn headers(&self) -> Value {
        match self {
            HttpResponse::Reqwest(r) => headers_of(r),
            HttpResponse::Hyper { headers, .. } => headers.clone(),
        }
    }

    pub(crate) async fn chunk(&mut self) -> Result<Option<bytes::Bytes>, String> {
        match self {
            HttpResponse::Reqwest(r) => r.chunk().await.map_err(http_error),
            HttpResponse::Hyper { body, .. } => {
                use http_body_util::BodyExt;
                loop {
                    match body.frame().await {
                        Some(Ok(frame)) => {
                            if let Ok(data) = frame.into_data()
                                && !data.is_empty()
                            {
                                return Ok(Some(data));
                            }
                        }
                        Some(Err(e)) => return Err(e.to_string()),
                        None => return Ok(None),
                    }
                }
            }
        }
    }
}

/// Default hedge delay before starting the regional entry candidate in `race_tls_stream`.
const RACE_HEDGE_DEFAULT_MS: u64 = 1_000;

/// Default connect budget for raced HTTP requests (aligned with `station/src/cloud/transport.ts`).
const RACE_HTTP_BUDGET_MS: u64 = 10_000;

/// How long `ws.open` may take to have its socket, its TLS and its Upgrade answered where its caller says nothing (as the
/// TypeScript station's presence socket waits for its open, station/src/cloud/presence.ts).
const WS_OPEN_WITHIN_MS: u64 = 20_000;

/// How long a frame may take to be written: a socket whose other side stopped reading (a sleep, a network gone without
/// a reset) fills the kernel's buffer, and its write would wait for good, holding its reads and pings with it.
const WS_WRITE_WITHIN: std::time::Duration = std::time::Duration::from_secs(15);

/// Shared bounded deadline on `ws.close` to finish an in-flight write, drain already-accepted outgoing frames,
/// and complete the WebSocket Close handshake before dropping the socket.
const WS_CLOSE_WITHIN: std::time::Duration = std::time::Duration::from_secs(2);

/// A listening socket: TCP on this machine's loopback (one bound here, or one a launcher bound and handed down by its
/// descriptor), a Unix socket by its path, or a Windows named pipe (`\\.\pipe\…`).
pub(crate) enum Listener {
    Tcp(tokio::net::TcpListener),
    #[cfg(unix)]
    Unix(tokio::net::UnixListener),
    #[cfg(windows)]
    NamedPipe {
        path: String,
        next: tokio::sync::Mutex<Option<tokio::net::windows::named_pipe::NamedPipeServer>>,
    },
}

#[cfg(windows)]
fn listen_named_pipe(path: &str) -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
    let valid_prefix = path.starts_with(r"\\.\pipe\") || path.starts_with(r"\\?\pipe\");
    if !valid_prefix || path.len() <= 9 || path.contains('\0') {
        return Err("Windows named pipe path must start with \\\\.\\pipe\\".into());
    }
    tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .create(path)
        .map_err(err)
}

impl Listener {
    /// The next connection, as a socket read and written as `tcp.open`'s are, and who it came from.
    pub(crate) async fn accept(&self) -> Result<(Handle, String), String> {
        match self {
            Listener::Tcp(l) => {
                let (stream, peer) = l.accept().await.map_err(err)?;
                let _ = stream.set_nodelay(true);
                let (read, write) = stream.into_split();
                Ok((Handle::tcp(read, write), peer.to_string()))
            }
            #[cfg(unix)]
            Listener::Unix(l) => {
                let (stream, _) = l.accept().await.map_err(err)?;
                tune_unix_send_buffer(&stream, UNIX_ACCEPT_SNDBUF);
                let (read, write) = stream.into_split();
                Ok((Handle::tcp(read, write), String::new()))
            }
            #[cfg(windows)]
            Listener::NamedPipe { path, next } => {
                let mut guard = next.lock().await;
                let server = match guard.take() {
                    Some(s) => s,
                    None => tokio::net::windows::named_pipe::ServerOptions::new()
                        .reject_remote_clients(true)
                        .create(path)
                        .map_err(err)?,
                };
                server.connect().await.map_err(err)?;
                // Create the next listening instance immediately so concurrent clients do not hit ERROR_FILE_NOT_FOUND.
                *guard = Some(
                    tokio::net::windows::named_pipe::ServerOptions::new()
                        .reject_remote_clients(true)
                        .create(path)
                        .map_err(err)?,
                );
                let (read, write) = tokio::io::split(server);
                Ok((Handle::tcp(read, write), String::new()))
            }
        }
    }
}

/// Idle timeout for cleartext `http://` pools: strictly below Node.js `http.Server`'s default 5 s
/// `keepAliveTimeout` (+1 s headers buffer) so non-idempotent POSTs do not race a server-initiated FIN
/// (RFC 9112 §9.8), because `reqwest`/`hyper` ignores `Keep-Alive: timeout=5` response headers.
const HTTP_PLAIN_POOL_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// Idle timeout for HTTPS pools (which also carry HTTP/2 keep-alive pings).
const HTTP_POOL_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// The most pools kept for extra certificates (`Inner::ca_pools`).
const CA_POOLS_MOST: usize = 16;

/// The most pools kept for ways there (`Inner::entries`): a plugin's names resolve to addresses of their own choosing.
pub(crate) const WAY_POOLS_MOST: usize = 64;

/// Where a request's connections go whatever its URL's name resolves to, its TLS and Host the URL's own.
#[derive(Clone, PartialEq, Debug)]
pub(crate) enum Way {
    /// A cloud entry (`entry`), its host resolved as it is dialed.
    Entry(String, u16),
    /// The addresses alone that the caller resolved and checked (`addrs`, in order), the port the URL's own.
    Addrs(Vec<std::net::IpAddr>),
    /// A proxy, its URL, whose connections are kept too (`proxyKept`).
    Proxy(String),
}

impl Way {
    fn of(&self, builder: reqwest::ClientBuilder) -> Result<reqwest::ClientBuilder, String> {
        Ok(match self {
            Way::Proxy(url) => builder.proxy(reqwest::Proxy::all(url).map_err(http_error)?),
            way => builder.no_proxy().dns_resolver(Arc::new(WayResolver(way.clone()))),
        })
    }
}

/// What the requests of one pool in `Inner::ca_pools` have in common: the SHA-256 of their certificates' text, their
/// way there, whether they follow redirects and whether they are cleartext.
#[derive(PartialEq)]
pub(crate) struct CaPool {
    pem: [u8; 32],
    way: Option<Way>,
    follow: bool,
    plain: bool,
}

/// As the Rust core's native host had it: HTTP/2 pings and TCP keepalive find connections a sleep or a new network left dead.
/// `follow`: redirects followed (up to ten, `redirect: "follow"`: a download's 302 to its storage); else none, its 3xx
/// answered as it came (sign-ins, the vault's proxy and the rest read the redirect itself).
pub(crate) fn http_client(tls: &rustls::ClientConfig, follow: bool) -> reqwest::Client {
    http_client_with_idle(tls, follow, HTTP_POOL_IDLE_TIMEOUT)
}

/// Cleartext `http://` counterpart to `http_client`, using `HTTP_PLAIN_POOL_IDLE_TIMEOUT`.
pub(crate) fn http_plain_client(tls: &rustls::ClientConfig, follow: bool) -> reqwest::Client {
    http_client_with_idle(tls, follow, HTTP_PLAIN_POOL_IDLE_TIMEOUT)
}

pub(crate) fn http_client_with_idle(tls: &rustls::ClientConfig, follow: bool, idle_timeout: std::time::Duration) -> reqwest::Client {
    http_builder_with_idle(tls, follow, idle_timeout).build().expect("reqwest client")
}

fn http_builder(tls: &rustls::ClientConfig, follow: bool) -> reqwest::ClientBuilder {
    http_builder_with_idle(tls, follow, HTTP_POOL_IDLE_TIMEOUT)
}

fn http_builder_with_idle(tls: &rustls::ClientConfig, follow: bool, idle_timeout: std::time::Duration) -> reqwest::ClientBuilder {
    use std::time::Duration;
    // Note: reqwest 0.13 delegates TCP dialing to hyper-util's HttpConnector, which enables
    // RFC 8305 Happy Eyeballs by default (300 ms stagger) and does not expose a ClientBuilder setter.
    reqwest::Client::builder()
        .tls_backend_preconfigured(tls.clone())
        .connect_timeout(Duration::from_secs(15))
        .pool_idle_timeout(idle_timeout)
        .tcp_keepalive(Duration::from_secs(30))
        .http2_keep_alive_interval(Duration::from_secs(20))
        .http2_keep_alive_timeout(Duration::from_secs(5))
        .http2_keep_alive_while_idle(true)
        .redirect(if follow { reqwest::redirect::Policy::limited(10) } else { reqwest::redirect::Policy::none() })
}

/// The client of requests to a cloud entry, or to addresses their caller checked (a plugin's request):
/// never through a proxy the environment names (`HTTPS_PROXY`), which would dial an address of its own choosing.
pub(crate) fn entry_http_client(tls: &rustls::ClientConfig, follow: bool, way: Way) -> Result<reqwest::Client, String> {
    way.of(http_builder(tls, follow))?.build().map_err(http_error)
}

fn custom_http_client(
    default_tls: &rustls::ClientConfig,
    follow: bool,
    proxy: Option<&str>,
    ca_pem: Option<&str>,
    way: Option<Way>,
    local_addr: Option<std::net::IpAddr>,
    dns_server: Option<std::net::IpAddr>,
) -> Result<reqwest::Client, String> {
    let owned_tls;
    let tls = match ca_pem {
        Some(pem) => {
            owned_tls = tls::tls_config_with_ca(Some(pem), None);
            &owned_tls
        }
        None => default_tls,
    };
    if local_addr.is_some() && way.is_some() {
        return Err("localAddr cannot be combined with cloud entry resolver".into());
    }
    let mut builder = http_builder(tls, follow);
    if let Some(ip) = local_addr {
        if let Some(dns_ip) = dns_server {
            if ip.is_ipv4() != dns_ip.is_ipv4() {
                return Err("source_ip and dns_server address families do not match".into());
            }
        }
        builder = builder
            .local_address(ip)
            .no_proxy()
            .dns_resolver(Arc::new(BoundDnsResolver { local_ip: ip, dns_ip: dns_server }));
    } else {
        builder = match proxy {
            Some(proxy_url) => builder.proxy(reqwest::Proxy::all(proxy_url).map_err(http_error)?),
            None => builder.no_proxy(),
        };
    }
    if let Some(way) = way {
        builder = builder.dns_resolver(Arc::new(WayResolver(way)));
    }
    builder.build().map_err(http_error)
}

/// DNS resolver for `local_address`-bound HTTP clients.
/// Enforces address-family match with `local_ip` (preventing hyper/reqwest from silently falling back to an unbound
/// socket when a target resolves to the opposite IP family). When `dns_ip` is set, sends a single UDP A/AAAA query
/// to `dns_ip:53` from a socket explicitly bound to `local_ip`, never falling back to system DNS.
struct BoundDnsResolver {
    local_ip: std::net::IpAddr,
    dns_ip: Option<std::net::IpAddr>,
}

fn encode_bound_dns_query(id: u16, host: &str, qtype: u16) -> Result<Vec<u8>, std::io::Error> {
    let mut pkt = Vec::with_capacity(64);
    pkt.extend_from_slice(&id.to_be_bytes());
    pkt.extend_from_slice(&0x0100u16.to_be_bytes()); // standard query, RD=1
    pkt.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT=1
    pkt.extend_from_slice(&[0u8; 6]);
    for label in host.trim_end_matches('.').split('.') {
        let b = label.as_bytes();
        if b.is_empty() || b.len() > 63 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid DNS hostname"));
        }
        pkt.push(b.len() as u8);
        pkt.extend_from_slice(b);
    }
    pkt.push(0);
    pkt.extend_from_slice(&qtype.to_be_bytes());
    pkt.extend_from_slice(&1u16.to_be_bytes()); // IN
    Ok(pkt)
}

fn skip_bound_dns_name(buf: &[u8], mut off: usize) -> Option<usize> {
    for _ in 0..128 {
        let len = *buf.get(off)? as usize;
        if len == 0 {
            return Some(off + 1);
        }
        if (len & 0xc0) == 0xc0 {
            return (off + 2 <= buf.len()).then_some(off + 2);
        }
        off = off.checked_add(1 + len)?;
    }
    None
}

enum BoundDnsParse {
    Ignore,
    ErrCode(u16),
    Addr(std::net::IpAddr),
}

fn parse_bound_dns_answer(buf: &[u8], expected_id: u16, qtype: u16) -> BoundDnsParse {
    if buf.len() < 12 || u16::from_be_bytes([buf[0], buf[1]]) != expected_id {
        return BoundDnsParse::Ignore;
    }
    let flags = u16::from_be_bytes([buf[2], buf[3]]);
    // QR bit (0x8000) must be set for a DNS response.
    if (flags & 0x8000) == 0 {
        return BoundDnsParse::Ignore;
    }
    let rcode = flags & 0x0f;
    if rcode != 0 {
        return BoundDnsParse::ErrCode(rcode);
    }
    let qdcount = u16::from_be_bytes([buf[4], buf[5]]) as usize;
    let ancount = u16::from_be_bytes([buf[6], buf[7]]) as usize;
    let mut off = 12usize;
    for _ in 0..qdcount {
        let Some(next) = skip_bound_dns_name(buf, off) else { return BoundDnsParse::Ignore };
        let Some(after) = next.checked_add(4) else { return BoundDnsParse::Ignore };
        if after > buf.len() {
            return BoundDnsParse::Ignore;
        }
        off = after;
    }
    for _ in 0..ancount {
        let Some(next) = skip_bound_dns_name(buf, off) else { return BoundDnsParse::Ignore };
        off = next;
        if off + 10 > buf.len() {
            return BoundDnsParse::Ignore;
        }
        let rtype = u16::from_be_bytes([buf[off], buf[off + 1]]);
        let rdlen = u16::from_be_bytes([buf[off + 8], buf[off + 9]]) as usize;
        off += 10;
        if off + rdlen > buf.len() {
            return BoundDnsParse::Ignore;
        }
        if rtype == qtype && qtype == 1 && rdlen == 4 {
            return BoundDnsParse::Addr(std::net::IpAddr::V4(std::net::Ipv4Addr::new(buf[off], buf[off + 1], buf[off + 2], buf[off + 3])));
        }
        if rtype == qtype && qtype == 28 && rdlen == 16 {
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&buf[off..off + 16]);
            return BoundDnsParse::Addr(std::net::IpAddr::V6(std::net::Ipv6Addr::from(octets)));
        }
        off += rdlen;
    }
    BoundDnsParse::ErrCode(0)
}

impl reqwest::dns::Resolve for BoundDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let local_ip = self.local_ip;
        let dns_ip = self.dns_ip;
        let host = name.as_str().to_string();
        Box::pin(async move {
            let trimmed = host.trim_start_matches('[').trim_end_matches(']');
            if let Ok(ip) = trimmed.parse::<std::net::IpAddr>() {
                if ip.is_ipv4() != local_ip.is_ipv4() {
                    return Err(Box::new(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("target IP literal ({ip}) does not match localAddr ({local_ip}) address family"),
                    )) as Box<dyn std::error::Error + Send + Sync>);
                }
                return Ok(Box::new(std::iter::once(std::net::SocketAddr::new(ip, 0))) as reqwest::dns::Addrs);
            }
            let Some(dns_ip) = dns_ip else {
                let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((trimmed, 0))
                    .await?
                    .filter(|sa| sa.ip().is_ipv4() == local_ip.is_ipv4())
                    .collect();
                if addrs.is_empty() {
                    return Err(Box::new(std::io::Error::new(
                        std::io::ErrorKind::AddrNotAvailable,
                        format!("no address matching localAddr ({local_ip}) family for {trimmed}"),
                    )) as Box<dyn std::error::Error + Send + Sync>);
                }
                return Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs);
            };
            if local_ip.is_ipv4() != dns_ip.is_ipv4() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "source_ip and dns_server address families do not match",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            let qtype: u16 = if local_ip.is_ipv6() { 28 } else { 1 };
            let mut id_bytes = [0u8; 2];
            getrandom::fill(&mut id_bytes).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
            let id = u16::from_be_bytes(id_bytes);
            let query = encode_bound_dns_query(id, trimmed, qtype)?;
            let expected_src = std::net::SocketAddr::new(dns_ip, 53);
            let sock = tokio::net::UdpSocket::bind(std::net::SocketAddr::new(local_ip, 0)).await?;
            sock.send_to(&query, expected_src).await?;
            let mut buf = [0u8; 1500];
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(RESOLVE_WITHIN_MS);
            loop {
                let (n, src) = tokio::time::timeout_at(deadline, sock.recv_from(&mut buf))
                    .await
                    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "bound DNS lookup timed out"))??;
                if src != expected_src {
                    continue;
                }
                match parse_bound_dns_answer(&buf[..n], id, qtype) {
                    BoundDnsParse::Ignore => continue,
                    BoundDnsParse::ErrCode(0) => {
                        return Err(Box::new(std::io::Error::new(
                            std::io::ErrorKind::Other,
                            "bound DNS returned no matching record",
                        )) as Box<dyn std::error::Error + Send + Sync>);
                    }
                    BoundDnsParse::ErrCode(rc) => {
                        return Err(Box::new(std::io::Error::new(
                            std::io::ErrorKind::Other,
                            format!("bound DNS error rcode={rc}"),
                        )) as Box<dyn std::error::Error + Send + Sync>);
                    }
                    BoundDnsParse::Addr(ip) => {
                        return Ok(Box::new(std::iter::once(std::net::SocketAddr::new(ip, 0))) as reqwest::dns::Addrs);
                    }
                }
            }
        })
    }
}

/// Every name resolved to its `Way`: the TCP goes there, while TLS (its server name, the certificate checked) and
/// HTTP's Host stay the URL's own, as station/src/cloud/transport.ts dials a cloud entry.
struct WayResolver(Way);

impl reqwest::dns::Resolve for WayResolver {
    fn resolve(&self, _name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let way = self.0.clone();
        Box::pin(async move {
            let addrs: Vec<std::net::SocketAddr> = match way {
                Way::Entry(host, port) => tokio::net::lookup_host((host.as_str(), port)).await?.collect(),
                // (port 0: the URL's own)
                Way::Addrs(ips) => ips.into_iter().map(|ip| (ip, 0).into()).collect(),
                Way::Proxy(_) => return Err("a proxy resolves the names it is asked for".into()),
            };
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// Most addresses `dns.resolve` answers, and how long it waits by default.
const RESOLVE_ADDRS_MOST: usize = 32;
const RESOLVE_WITHIN_MS: u64 = 5000;

/// `dns.resolve`: the addresses `host` resolves to (an IP literal, bracketed or not, to itself without asking), each
/// once, `RESOLVE_ADDRS_MOST` at most.
async fn resolve_addrs(a: &Value) -> Result<Vec<String>, String> {
    let host = a.get("host").and_then(Value::as_str).filter(|h| !h.is_empty() && h.len() <= 253).ok_or("dns.resolve needs a host")?;
    let bare = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        return Ok(vec![ip.to_string()]);
    }
    let within = ms_of(a, "timeoutMs").unwrap_or(std::time::Duration::from_millis(RESOLVE_WITHIN_MS));
    // timer: a deadline on the system resolver, which may never answer
    let found = tokio::time::timeout(within, tokio::net::lookup_host((bare, 0)))
        .await
        .map_err(|_| format!("{bare} did not resolve within {} ms", within.as_millis()))?
        .map_err(err)?;
    let mut out: Vec<String> = Vec::new();
    for addr in found {
        let ip = addr.ip().to_string();
        if !out.contains(&ip) && out.len() < RESOLVE_ADDRS_MOST {
            out.push(ip);
        }
    }
    if out.is_empty() {
        return Err(format!("no address for {bare}"));
    }
    Ok(out)
}

/// A request's cloud entry (`{"entry": {"host", "port"}}`), where it says one.
fn entry_of(a: &Value) -> Result<Option<(String, u16)>, String> {
    let Some(e) = a.get("entry").filter(|e| !e.is_null()) else { return Ok(None) };
    let host = e.get("host").and_then(Value::as_str).filter(|h| !h.is_empty()).ok_or("an entry has a host")?;
    let port = e.get("port").and_then(Value::as_u64).filter(|p| (1..=65535).contains(p)).ok_or("an entry has a port")?;
    Ok(Some((host.to_string(), port as u16)))
}

/// The way a request goes: `addrs`, `entry`, a proxy whose connections are kept, or none of them. An address that is none
/// is refused, never resolved as a name.
fn way_of(a: &Value) -> Result<Option<Way>, String> {
    let entry = entry_of(a)?.map(|(host, port)| Way::Entry(host, port));
    let proxy = a.get("proxy").and_then(Value::as_str).filter(|p| !p.is_empty());
    let kept = proxy.filter(|_| entry.is_none() && a.get("proxyKept").and_then(Value::as_bool) == Some(true));
    let Some(given) = a.get("addrs").filter(|v| !v.is_null()) else { return Ok(kept.map(|p| Way::Proxy(p.to_string())).or(entry)) };
    if entry.is_some() || proxy.is_some() {
        return Err("addrs go with no entry and no proxy".into());
    }
    let ips = given.as_array().filter(|v| !v.is_empty()).ok_or("addrs is a list of addresses")?;
    let ips = ips.iter().map(|v| v.as_str().and_then(|s| s.parse().ok()).ok_or("addrs is a list of addresses")).collect::<Result<_, _>>()?;
    Ok(Some(Way::Addrs(ips)))
}

fn race_of(a: &Value) -> bool {
    a.get("race").and_then(Value::as_bool).unwrap_or(false)
}

fn hedge_of(a: &Value) -> std::time::Duration {
    match a.get("hedgeMs").and_then(Value::as_f64) {
        Some(ms) if ms >= 0.0 => std::time::Duration::from_millis(ms as u64),
        _ => std::time::Duration::from_millis(RACE_HEDGE_DEFAULT_MS),
    }
}

fn alpn_of(a: &Value) -> Option<Vec<String>> {
    let arr = a.get("alpn").and_then(Value::as_array)?;
    let protos: Vec<String> = arr.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).collect();
    (!protos.is_empty()).then_some(protos)
}

fn port_of(a: &Value) -> Result<u16, String> {
    let p = a.get("port").and_then(Value::as_u64).filter(|p| (1..=65535).contains(p)).ok_or("missing or invalid port")?;
    Ok(p as u16)
}

/// Per-address connect deadline during multi-address RFC 8305 Happy Eyeballs concurrent racing:
/// short enough to fail fast when all addresses are blackholed (vs OS ~75 s SYN timeout), yet
/// generous enough (10 s) not to abort slow 2–5 s links once 250 ms staggered racing already
/// prevents blackholed IPv6 from blocking IPv4.
const TCP_HAPPY_EYEBALLS_ATTEMPT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// RFC 8305 Happy Eyeballs v2 connection attempt stagger delay.
pub(crate) const HAPPY_EYEBALLS_DELAY: std::time::Duration = std::time::Duration::from_millis(250);

/// RFC 8305 §5 minimum connection attempt delay (10 ms) to prevent SYN flooding on rapid failures.
pub(crate) const HAPPY_EYEBALLS_MIN_DELAY: std::time::Duration = std::time::Duration::from_millis(10);

/// RFC 8305 §4 address interleaving: alternate IPv6 and IPv4 starting with the family of the first DNS result.
pub(crate) fn interleave_happy_eyeballs(addrs: Vec<std::net::SocketAddr>) -> Vec<std::net::SocketAddr> {
    let Some(first) = addrs.first().copied() else {
        return Vec::new();
    };
    let prefer_v6 = first.is_ipv6();
    let mut primary = Vec::new();
    let mut secondary = Vec::new();
    for addr in addrs {
        if addr.is_ipv6() == prefer_v6 {
            primary.push(addr);
        } else {
            secondary.push(addr);
        }
    }
    let mut out = Vec::with_capacity(primary.len() + secondary.len());
    let mut p = primary.into_iter();
    let mut s = secondary.into_iter();
    loop {
        match (p.next(), s.next()) {
            (Some(a), Some(b)) => {
                out.push(a);
                out.push(b);
            }
            (Some(a), None) => {
                out.push(a);
                out.extend(p);
                break;
            }
            (None, Some(b)) => {
                out.push(b);
                out.extend(s);
                break;
            }
            (None, None) => break,
        }
    }
    out
}

/// Dial a TCP connection to `(host, port)` with `SO_KEEPALIVE` (first probe after 30 s idle) and `TCP_NODELAY`.
pub(crate) async fn tcp_connect_keepalive(host: &str, port: u16) -> Result<tokio::net::TcpStream, String> {
    tcp_connect_keepalive_dscp(host, port, None).await
}

/// Validates an optional DSCP value (1 to 63) for marking an outbound TCP socket before `connect(2)`.
pub(crate) fn parse_tcp_dscp(dscp: Option<&Value>) -> Result<Option<u8>, String> {
    let Some(dscp) = dscp.filter(|v| !v.is_null()) else { return Ok(None) };
    let dscp = dscp
        .as_u64()
        .and_then(|d| u8::try_from(d).ok())
        .filter(|d| (1..=63).contains(d))
        .ok_or_else(|| format!("the DSCP to mark the mesh's packets with must be 1 to 63, not {dscp}"))?;
    if !cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
        return Err(format!("the mesh's packets cannot be marked with a DSCP ({dscp}) on this system"));
    }
    Ok(Some(dscp))
}

/// Applies `IP_TOS` / `IPV6_TCLASS` (`dscp << 2`) to `socket` before `connect(2)` so the SYN and every packet carry it.
fn set_tcp_dscp(socket: &tokio::net::TcpSocket, dscp: u8, ipv4: bool) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
    {
        use std::os::fd::AsRawFd;
        let value: libc::c_int = libc::c_int::from(dscp) << 2;
        let (level, option) = if ipv4 {
            (libc::IPPROTO_IP, libc::IP_TOS)
        } else {
            (libc::IPPROTO_IPV6, libc::IPV6_TCLASS)
        };
        // SAFETY: setsockopt on a live socket fd owned by `socket`, with one initialized `c_int`.
        let rc = unsafe {
            libc::setsockopt(
                socket.as_raw_fd(),
                level,
                option,
                (&value as *const libc::c_int).cast(),
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
        if rc != 0 {
            return Err(format!("marking TCP socket with DSCP {dscp}: {}", std::io::Error::last_os_error()));
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
    {
        let _ = (socket, ipv4);
        Err(format!("the mesh's packets cannot be marked with a DSCP ({dscp}) on this system"))
    }
}

pub(crate) async fn dial_tcp_keepalive_dscp(
    addr: std::net::SocketAddr,
    dscp: Option<u8>,
    attempt_timeout: Option<std::time::Duration>,
) -> Result<tokio::net::TcpStream, String> {
    let socket = if addr.is_ipv4() { tokio::net::TcpSocket::new_v4() } else { tokio::net::TcpSocket::new_v6() }.map_err(err)?;
    if let Some(d) = dscp {
        set_tcp_dscp(&socket, d, addr.is_ipv4())?;
    }
    socket.set_keepalive(true).map_err(err)?;
    keep_idle(&socket);
    let stream = match attempt_timeout {
        Some(limit) => {
            // timer: per-address connect deadline when racing multiple addresses, avoiding blackhole IPv6 exhaustion
            tokio::time::timeout(limit, socket.connect(addr))
                .await
                .map_err(|_| format!("connect {addr} timed out within {} ms", limit.as_millis()))?
                .map_err(err)?
        }
        None => socket.connect(addr).await.map_err(err)?,
    };
    stream.set_nodelay(true).map_err(err)?;
    Ok(stream)
}

/// RFC 8305 Happy Eyeballs staggered concurrent racer: interleaves address families, launches attempts
/// `stagger` apart (or after RFC 8305 §5 `HAPPY_EYEBALLS_MIN_DELAY` when an in-flight attempt fails fast),
/// cancels all losers as soon as the first attempt succeeds, and returns the last error if all attempts fail.
pub(crate) async fn race_happy_eyeballs<T, F, Fut>(
    addrs: Vec<std::net::SocketAddr>,
    stagger: std::time::Duration,
    empty_err: &str,
    mut dial: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnMut(std::net::SocketAddr) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>> + Send + 'static,
{
    let ordered = interleave_happy_eyeballs(addrs);
    if ordered.is_empty() {
        return Err(empty_err.to_string());
    }
    if ordered.len() == 1 {
        return dial(ordered[0]).await;
    }
    let min_delay = HAPPY_EYEBALLS_MIN_DELAY.min(stagger);
    let mut set = tokio::task::JoinSet::new();
    let mut next_idx = 0usize;
    let mut last_err: Option<String> = None;

    set.spawn(dial(ordered[next_idx]));
    next_idx += 1;
    let mut last_started = tokio::time::Instant::now();
    let mut next_launch_at = last_started + stagger;

    while !set.is_empty() || next_idx < ordered.len() {
        if next_idx < ordered.len() {
            let now = tokio::time::Instant::now();
            if now >= next_launch_at {
                set.spawn(dial(ordered[next_idx]));
                next_idx += 1;
                last_started = now;
                next_launch_at = last_started + stagger;
                continue;
            }
            // timer: RFC 8305 Happy Eyeballs stagger (250 ms) or minimum attempt delay (10 ms) after fast failure
            let delay = tokio::time::sleep_until(next_launch_at);
            tokio::pin!(delay);
            tokio::select! {
                res = set.join_next(), if !set.is_empty() => {
                    match res {
                        Some(Ok(Ok(val))) => {
                            drop(set);
                            return Ok(val);
                        }
                        Some(Ok(Err(e))) => {
                            last_err = Some(e);
                            let min_at = last_started + min_delay;
                            if min_at < next_launch_at {
                                next_launch_at = min_at;
                            }
                        }
                        Some(Err(join_err)) => {
                            last_err = Some(join_err.to_string());
                            let min_at = last_started + min_delay;
                            if min_at < next_launch_at {
                                next_launch_at = min_at;
                            }
                        }
                        None => {}
                    }
                }
                _ = &mut delay => {
                    set.spawn(dial(ordered[next_idx]));
                    next_idx += 1;
                    last_started = tokio::time::Instant::now();
                    next_launch_at = last_started + stagger;
                }
            }
        } else {
            match set.join_next().await {
                Some(Ok(Ok(val))) => {
                    drop(set);
                    return Ok(val);
                }
                Some(Ok(Err(e))) => last_err = Some(e),
                Some(Err(join_err)) => last_err = Some(join_err.to_string()),
                None => break,
            }
        }
    }
    Err(last_err.unwrap_or_else(|| empty_err.to_string()))
}

/// Dial a TCP connection to `(host, port)` with `SO_KEEPALIVE`, `TCP_NODELAY`, optional pre-connect DSCP mark,
/// and RFC 8305 Happy Eyeballs address-family interleaving + 250 ms staggered racing.
pub(crate) async fn tcp_connect_keepalive_dscp(host: &str, port: u16, dscp: Option<u8>) -> Result<tokio::net::TcpStream, String> {
    let host = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port)).await.map_err(err)?.collect();
    let timeout = (addrs.len() > 1).then_some(TCP_HAPPY_EYEBALLS_ATTEMPT_TIMEOUT);
    let empty_err = format!("{host} has no address");
    race_happy_eyeballs(addrs, HAPPY_EYEBALLS_DELAY, &empty_err, move |addr| {
        dial_tcp_keepalive_dscp(addr, dscp, timeout)
    })
    .await
}

fn http_error(error: reqwest::Error) -> String {
    let mut message = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        message.push_str(": ");
        message.push_str(&cause.to_string());
        source = cause.source();
    }
    message
}

/// How much of a refused WebSocket handshake's body is read for why it was refused
/// (station/src/connects/surface.ts `REFUSAL_BYTES`).
const WS_REFUSAL_BYTES: usize = 4096;

/// Why a platform refused a WebSocket handshake, as its answer says: its `handshake-msg` header (Slack),
/// else its body's `error` or `message` when that is JSON (Comma), else the body's text, collapsed to one
/// line and at most 300 characters (station/src/connects/surface.ts `refusalWords`).
fn ws_refusal_words(header: Option<&str>, body: Option<&[u8]>) -> String {
    if let Some(h) = header.map(str::trim).filter(|s| !s.is_empty()) {
        return h.to_string();
    }
    let Some(bytes) = body else { return String::new() };
    let slice = &bytes[..bytes.len().min(WS_REFUSAL_BYTES)];
    let text = String::from_utf8_lossy(slice);
    let text = text.trim();
    if text.is_empty() {
        return String::new();
    }
    let mut said = text.to_string();
    if let Ok(json) = serde_json::from_str::<Value>(text) {
        if let Some(words) = json.get("error").and_then(Value::as_str).or_else(|| json.get("message").and_then(Value::as_str)) {
            said = words.to_string();
        }
    }
    let collapsed = said.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > 300 {
        format!("{}…", collapsed.chars().take(299).collect::<String>())
    } else {
        collapsed
    }
}

fn ws_error(error: WsError) -> String {
    match error {
        WsError::Http(response) => {
            let status = response.status().as_u16();
            let header = response.headers().get("handshake-msg").and_then(|v| std::str::from_utf8(v.as_bytes()).ok());
            let why = ws_refusal_words(header, response.body().as_deref());
            if why.is_empty() {
                format!("websocket refused ({status})")
            } else {
                format!("websocket refused ({status}): {why}")
            }
        }
        error => format!("websocket: {error}"),
    }
}

/// A duration in ms a call gives as `key` (more than 0), if it gives one.
fn ms_of(a: &Value, key: &str) -> Option<std::time::Duration> {
    a.get(key).and_then(Value::as_f64).filter(|ms| *ms > 0.0).map(|ms| std::time::Duration::from_millis(ms as u64))
}

/// A TCP connection a WebSocket goes over, to `host` (a name or an address, in brackets where IPv6) and `port`.
async fn ws_tcp(host: &str, port: u16, dscp: Option<u8>) -> Result<tokio::net::TcpStream, String> {
    tcp_connect_keepalive_dscp(host, port, dscp).await.map_err(|e| format!("websocket: {e}"))
}

/// A kept-alive socket's first probe after 30 s idle (the system's own is two hours). Where the system has no such
/// setting, its own.
fn keep_idle(socket: &tokio::net::TcpSocket) {
    #[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "ios"))]
    {
        use std::os::fd::AsRawFd;
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let option = libc::TCP_KEEPIDLE;
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        let option = libc::TCP_KEEPALIVE;
        let idle: libc::c_int = 30;
        // SAFETY: setsockopt on a socket this function's caller holds, with an int it reads.
        unsafe { libc::setsockopt(socket.as_raw_fd(), libc::IPPROTO_TCP, option, (&idle as *const libc::c_int).cast(), std::mem::size_of::<libc::c_int>() as libc::socklen_t) };
    }
    #[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos", target_os = "ios")))]
    let _ = socket;
}

fn headers_of(response: &reqwest::Response) -> Value {
    headers_map_of(response.headers())
}

fn headers_map_of(headers: &http::HeaderMap) -> Value {
    Value::Array(headers.iter().map(|(k, v)| json!([k.as_str(), String::from_utf8_lossy(v.as_bytes())])).collect())
}

fn try_push_incoming(
    tx: &tokio::sync::mpsc::Sender<Result<WsFrame, String>>,
    queued_bytes: &AtomicUsize,
    max_bytes: usize,
    pending: &mut Option<Result<WsFrame, String>>,
) -> Result<bool, ()> {
    let Some(item) = pending.as_ref() else {
        return Ok(true);
    };
    let len = match item {
        Ok(f) => f.byte_len(),
        Err(_) => 0,
    };
    if len > 0 {
        let cur = queued_bytes.load(Ordering::Acquire);
        if cur.saturating_add(len) > max_bytes {
            return Ok(false);
        }
    }
    let permit = match tx.try_reserve() {
        Ok(p) => p,
        Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => return Ok(false),
        Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => return Err(()),
    };
    let item = pending.take().unwrap();
    if len > 0 {
        queued_bytes.fetch_add(len, Ordering::AcqRel);
    }
    permit.send(item);
    Ok(true)
}

/// Flush a regular pending incoming frame into `incoming_tx` respecting `max_bytes`,
/// exiting immediately if `ws.close` cancels or the receiver is dropped.
async fn flush_pending_incoming(
    tx: &tokio::sync::mpsc::Sender<Result<WsFrame, String>>,
    queued_bytes: &AtomicUsize,
    max_bytes: usize,
    space: &tokio::sync::Notify,
    close: &SocketClose,
    pending: &mut Option<Result<WsFrame, String>>,
    #[cfg(test)] parked: Option<&tokio::sync::Notify>,
) {
    while pending.is_some() {
        if close.is_closed() {
            return;
        }
        match try_push_incoming(tx, queued_bytes, max_bytes, pending) {
            Ok(true) => return,
            Ok(false) => {}
            Err(()) => return,
        }
        let space_notified = space.notified();
        tokio::pin!(space_notified);
        space_notified.as_mut().enable();
        match try_push_incoming(tx, queued_bytes, max_bytes, pending) {
            Ok(true) => return,
            Ok(false) => {}
            Err(()) => return,
        }
        #[cfg(test)]
        if let Some(p) = parked {
            p.notify_waiters();
        }
        tokio::select! {
            biased;
            _ = close.cancelled() => return,
            _ = &mut space_notified => {}
        }
    }
}

/// Deliver a terminal WebSocket item (`Close(code, reason)` or terminal `Err`) into `incoming_tx`
/// without silently dropping it when the bounded queue is full, strictly respecting `max_bytes`
/// (allowing delivery once `queued_bytes == 0 || queued_bytes + len <= max_bytes`), while still
/// exiting immediately if `ws.close` cancels the socket or the receiver is dropped.
async fn deliver_terminal(
    tx: &tokio::sync::mpsc::Sender<Result<WsFrame, String>>,
    queued_bytes: &AtomicUsize,
    max_bytes: usize,
    space: &tokio::sync::Notify,
    close: &SocketClose,
    item: Result<WsFrame, String>,
    #[cfg(test)] parked: Option<&tokio::sync::Notify>,
) {
    let len = match &item {
        Ok(f) => f.byte_len(),
        Err(_) => 0,
    };
    let mut pending = Some(item);
    let try_send_once = |pending: &mut Option<Result<WsFrame, String>>| -> Result<bool, ()> {
        if len > 0 {
            let cur = queued_bytes.load(Ordering::Acquire);
            if cur > 0 && cur.saturating_add(len) > max_bytes {
                return Ok(false);
            }
        }
        match tx.try_reserve() {
            Ok(permit) => {
                if len > 0 {
                    queued_bytes.fetch_add(len, Ordering::AcqRel);
                }
                permit.send(pending.take().unwrap());
                Ok(true)
            }
            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => Err(()),
            Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => Ok(false),
        }
    };
    loop {
        if close.is_closed() {
            return;
        }
        match try_send_once(&mut pending) {
            Ok(true) | Err(()) => return,
            Ok(false) => {}
        }
        let space_notified = space.notified();
        tokio::pin!(space_notified);
        space_notified.as_mut().enable();
        // Re-check after registering waiter so a concurrent `ws.next` cannot lose a wakeup.
        match try_send_once(&mut pending) {
            Ok(true) | Err(()) => return,
            Ok(false) => {}
        }
        #[cfg(test)]
        if let Some(p) = parked {
            p.notify_waiters();
        }
        tokio::select! {
            biased;
            _ = close.cancelled() => return,
            _ = &mut space_notified => {}
        }
    }
}

fn ws_frame_to_message(frame: WsFrame) -> Message {
    match frame {
        WsFrame::Text(t) => Message::text(t),
        WsFrame::Binary(b) => Message::binary(b),
        WsFrame::Ping => Message::Ping(Default::default()),
        WsFrame::Pong => Message::Pong(Default::default()),
        WsFrame::Close(_) => Message::Close(None),
    }
}

enum SendFrameOutcome {
    Sent,
    Closed,
    Error(String),
}

async fn send_ws_frame<S>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    outgoing_rx: &mut tokio::sync::mpsc::Receiver<WsWrite>,
    out_bytes: &AtomicUsize,
    close_task: &SocketClose,
    write: WsWrite,
) -> SendFrameOutcome
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let WsWrite { frame, completion } = write;
    let len = frame.byte_len();
    if len > 0 {
        out_bytes.fetch_sub(len, Ordering::AcqRel);
    }
    let m = ws_frame_to_message(frame);
    let (result, closing) = {
        let mut send_fut = std::pin::pin!(socket.send(m));
        // timer: a deadline on a frame's write, so a socket whose other side stopped reading ends
        let write_deadline = tokio::time::sleep(WS_WRITE_WITHIN);
        tokio::pin!(write_deadline);
        tokio::select! {
            biased;
            _ = close_task.cancelled() => {
                outgoing_rx.close();
                let deadline = tokio::time::Instant::now() + WS_CLOSE_WITHIN;
                // timer: shared 2 s close deadline bounding an in-flight write plus queued drain on ws.close
                let result = match tokio::time::timeout_at(deadline, &mut send_fut).await {
                    Ok(result) => result.map_err(ws_error),
                    Err(_) => Err("websocket: write timed out during close".into()),
                };
                (result, Some(deadline))
            }
            res = &mut send_fut => (res.map_err(ws_error), None),
            _ = &mut write_deadline => (Err("websocket: write timed out".into()), None),
        }
    };
    if let Some(completion) = completion {
        let _ = completion.send(result.clone());
    }
    match (result, closing) {
        (Ok(()), Some(deadline)) => {
            drain_outgoing_and_close_until(socket, outgoing_rx, out_bytes, deadline).await;
            SendFrameOutcome::Closed
        }
        (Err(_), Some(_)) => SendFrameOutcome::Closed,
        (Ok(()), None) => SendFrameOutcome::Sent,
        (Err(error), None) => SendFrameOutcome::Error(error),
    }
}

/// Close `outgoing_rx` immediately to reject any concurrent `ws.send`, then gracefully flush all
/// already-accepted outgoing frames and send a WebSocket Close frame until `deadline` so normal
/// `ws.send` + `ws.close` never drops accepted messages while still guaranteeing bounded exit on
/// stalled/half-open connections.
async fn drain_outgoing_and_close_until<S>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    outgoing_rx: &mut tokio::sync::mpsc::Receiver<WsWrite>,
    out_bytes: &AtomicUsize,
    deadline: tokio::time::Instant,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    outgoing_rx.close();
    let work = async {
        while let Some(WsWrite { frame, completion }) = outgoing_rx.recv().await {
            let len = frame.byte_len();
            if len > 0 {
                out_bytes.fetch_sub(len, Ordering::AcqRel);
            }
            let result = socket.send(ws_frame_to_message(frame)).await.map_err(ws_error);
            if let Some(completion) = completion {
                let _ = completion.send(result.clone());
            }
            if result.is_err() {
                return;
            }
        }
        let _ = socket.close(None).await;
    };
    // timer: bounded deadline to flush accepted outgoing frames and close handshake on ws.close
    let _ = tokio::time::timeout_at(deadline, work).await;
}

async fn drain_outgoing_and_close<S>(
    socket: &mut tokio_tungstenite::WebSocketStream<S>,
    outgoing_rx: &mut tokio::sync::mpsc::Receiver<WsWrite>,
    out_bytes: &AtomicUsize,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    drain_outgoing_and_close_until(socket, outgoing_rx, out_bytes, tokio::time::Instant::now() + WS_CLOSE_WITHIN).await;
}

fn ws_enqueue(
    outgoing: &tokio::sync::mpsc::Sender<WsWrite>,
    outgoing_bytes: &AtomicUsize,
    bounds: WsBounds,
    close: &SocketClose,
    write: WsWrite,
) -> Result<(), String> {
    if close.is_closed() || outgoing.is_closed() {
        return Err("the socket is closed".into());
    }
    let len = write.frame.byte_len();
    if len > 0 {
        let mut cur = outgoing_bytes.load(Ordering::Acquire);
        loop {
            let Some(next) = cur.checked_add(len).filter(|&n| n <= bounds.max_bytes) else {
                return Err(format!("websocket: outgoing buffer limit exceeded ({} bytes)", bounds.max_bytes));
            };
            match outgoing_bytes.compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
    }
    match outgoing.try_send(write) {
        Ok(()) => Ok(()),
        Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
            if len > 0 {
                outgoing_bytes.fetch_sub(len, Ordering::AcqRel);
            }
            Err(format!("websocket: outgoing queue full ({} frames)", bounds.max_frames))
        }
        Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
            if len > 0 {
                outgoing_bytes.fetch_sub(len, Ordering::AcqRel);
            }
            Err("the socket is closed".into())
        }
    }
}

/// Backoff intervals (in ms, ~5 s total) when retrying transient Unix-socket connect failures while the socket path
/// still exists on disk (e.g. macOS listen backlog transiently full during a brief Node main-thread stall).
#[cfg(unix)]
const UNIX_CONNECT_BACKOFF_MS: &[u64] = &[
    5, 10, 20, 40, 80, 160, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250,
];

/// Shorter backoff (~315 ms) when dialing an optional routed worker front so a dead worker with a stale socket fails
/// over quickly to the next worker or falls back to Node.
#[cfg(unix)]
const UNIX_ROUTED_CONNECT_BACKOFF_MS: &[u64] = &[5, 10, 20, 40, 80, 160];

/// Listen backlog for `unix.listen` (higher than Rust std's hardcoded 128 so bursts during brief main-thread stalls do
/// not immediately trigger ECONNREFUSED on macOS).
#[cfg(unix)]
const UNIX_LISTEN_BACKLOG: libc::c_int = 1024;

/// Connect to a Unix domain socket at `path`, retrying transient `ConnectionRefused`/`WouldBlock`/`Interrupted` errors
/// with bounded backoff while `path` still exists on disk. Fails immediately if `path` is missing (`NotFound`).
#[cfg(unix)]
pub(crate) async fn connect_unix(path: &str) -> Result<tokio::net::UnixStream, String> {
    connect_unix_with_backoff(path, UNIX_CONNECT_BACKOFF_MS).await
}

#[cfg(unix)]
pub(crate) async fn connect_unix_with_backoff(path: &str, backoff_ms: &[u64]) -> Result<tokio::net::UnixStream, String> {
    use std::io::ErrorKind;
    let mut attempt = 0usize;
    loop {
        match tokio::net::UnixStream::connect(path).await {
            Ok(socket) => return Ok(socket),
            Err(e) if matches!(e.kind(), ErrorKind::ConnectionRefused | ErrorKind::WouldBlock | ErrorKind::Interrupted) => {
                let exists = !matches!(std::fs::symlink_metadata(path), Err(meta_err) if meta_err.kind() == ErrorKind::NotFound);
                if !exists || attempt >= backoff_ms.len() {
                    return Err(err(e));
                }
                // timer: retry after transient Unix socket ECONNREFUSED/EAGAIN (full backlog) with bounded backoff
                tokio::time::sleep(std::time::Duration::from_millis(backoff_ms[attempt])).await;
                attempt += 1;
            }
            Err(e) => return Err(err(e)),
        }
    }
}

/// Create, bind, and listen on a Unix domain socket at `path` with an explicit `backlog`, optional permission `mode`,
/// and `FD_CLOEXEC`.
#[cfg(unix)]
fn listen_unix(path: &str, backlog: libc::c_int, mode: Option<u32>) -> Result<tokio::net::UnixListener, String> {
    use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
    if path.as_bytes().contains(&0) {
        return Err("unix socket path contains NUL".into());
    }
    let make_addr = |bind_path: &str| -> Result<(libc::sockaddr_un, libc::socklen_t), String> {
        let bytes = bind_path.as_bytes();
        // SAFETY: `sockaddr_un` is a plain C struct; zero-initializing leaves `sun_path` NUL-terminated.
        let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
        addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
        if bytes.len() >= addr.sun_path.len() {
            return Err(format!("unix socket path too long ({} >= {})", bytes.len(), addr.sun_path.len()));
        }
        // SAFETY: `bytes.len() < addr.sun_path.len()` was checked above and both pointers are valid and non-overlapping.
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), addr.sun_path.as_mut_ptr().cast::<u8>(), bytes.len());
        }
        let len = (std::mem::offset_of!(libc::sockaddr_un, sun_path) + bytes.len() + 1) as libc::socklen_t;
        Ok((addr, len))
    };

    let (target_addr, target_len) = make_addr(path)?;

    // When an explicit `mode` is requested, bind exclusively on a unique sibling path, apply `mode` and `listen`
    // while that inode is private to this call, and atomically `rename` it into `path`. That prevents a concurrent
    // `unix.listen` on the same `path` from having its mode overwritten or its inode unlinked by a racing call.
    let staged: Option<(String, libc::sockaddr_un, libc::socklen_t)> = if mode.is_some() {
        let mut random = [0u8; 4];
        getrandom::fill(&mut random).map_err(err)?;
        let parent = std::path::Path::new(path).parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| std::path::Path::new("."));
        let tmp = parent.join(format!(".u{}", hex::encode(random)));
        let tmp_str = tmp.to_str().ok_or_else(|| "unix socket path is not valid UTF-8".to_string())?.to_string();
        let (addr, len) = make_addr(&tmp_str)?;
        Some((tmp_str, addr, len))
    } else {
        None
    };

    // SAFETY: standard POSIX socket creation; wrapped in `OwnedFd` immediately so no error path can leak it.
    let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if fd < 0 {
        return Err(err(std::io::Error::last_os_error()));
    }
    let owned = unsafe { OwnedFd::from_raw_fd(fd) };

    // SAFETY: setting FD_CLOEXEC on our newly created descriptor.
    if unsafe { libc::fcntl(owned.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(err(std::io::Error::last_os_error()));
    }
    if let Some((tmp_path, addr, addr_len)) = staged {
        // SAFETY: `addr` is a properly initialized `sockaddr_un` of length `addr_len`.
        if unsafe { libc::bind(owned.as_raw_fd(), (&addr as *const libc::sockaddr_un).cast::<libc::sockaddr>(), addr_len) } < 0 {
            return Err(err(std::io::Error::last_os_error()));
        }
        let publish = (|| -> Result<(), String> {
            if let Some(m) = mode {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(m)).map_err(err)?;
            }
            // SAFETY: `owned` is a bound AF_UNIX/SOCK_STREAM socket.
            if unsafe { libc::listen(owned.as_raw_fd(), backlog) } < 0 {
                return Err(err(std::io::Error::last_os_error()));
            }
            std::fs::rename(&tmp_path, path).map_err(err)
        })();
        if let Err(e) = publish {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(e);
        }
    } else {
        let _ = std::fs::remove_file(path);
        // SAFETY: `target_addr` is a properly initialized `sockaddr_un` of length `target_len`.
        if unsafe { libc::bind(owned.as_raw_fd(), (&target_addr as *const libc::sockaddr_un).cast::<libc::sockaddr>(), target_len) } < 0 {
            return Err(err(std::io::Error::last_os_error()));
        }
        // SAFETY: `owned` is a bound AF_UNIX/SOCK_STREAM socket.
        if unsafe { libc::listen(owned.as_raw_fd(), backlog) } < 0 {
            return Err(err(std::io::Error::last_os_error()));
        }
    }
    // SAFETY: transfers ownership of the listening AF_UNIX socket descriptor to `std::os::unix::net::UnixListener`.
    let std_listener = unsafe { std::os::unix::net::UnixListener::from_raw_fd(owned.into_raw_fd()) };
    std_listener.set_nonblocking(true).map_err(err)?;
    tokio::net::UnixListener::from_std(std_listener).map_err(err)
}

/// A connection to the Unix socket at `path` that a stream is carried into, `head` written to it first (what tells the
/// other side which stream it is); an error where nothing listens there or it takes nothing.
pub(crate) async fn open_unix(path: &str, head: &[u8]) -> Result<(SocketRead, SocketWrite), String> {
    #[cfg(unix)]
    {
        open_unix_with_backoff(path, head, UNIX_CONNECT_BACKOFF_MS).await
    }
    #[cfg(not(unix))]
    {
        let _ = (path, head);
        Err("Unix sockets are Unix's".into())
    }
}

/// Like `open_unix`, with a shorter retry budget for optional routed worker sockets so failover to the next worker or
/// Node stays snappy when a worker has died leaving a stale socket file.
pub(crate) async fn open_unix_routed(path: &str, head: &[u8]) -> Result<(SocketRead, SocketWrite), String> {
    #[cfg(unix)]
    {
        open_unix_with_backoff(path, head, UNIX_ROUTED_CONNECT_BACKOFF_MS).await
    }
    #[cfg(not(unix))]
    {
        let _ = (path, head);
        Err("Unix sockets are Unix's".into())
    }
}

/// Like `open_unix_routed`, but also requires the worker to reply with a 4-byte big-endian `expected_ack`
/// (`PIPE_ACK`) within `ack_timeout` before the connection is considered taken. Proves the worker actually
/// `accept()`ed and processed the header in user space rather than merely queueing in the kernel listen backlog.
pub(crate) async fn open_unix_routed_ack(
    path: &str,
    head: &[u8],
    expected_ack: u32,
    ack_timeout: std::time::Duration,
) -> Result<(SocketRead, SocketWrite), String> {
    #[cfg(unix)]
    {
        let (read, write) = open_unix_with_backoff(path, head, UNIX_ROUTED_CONNECT_BACKOFF_MS).await?;
        let mut ack_buf = [0u8; 4];
        let got = {
            let mut r = read.lock().await;
            // timer: bounded deadline waiting for worker accept-ack so a wedged listen queue fails open
            tokio::time::timeout(ack_timeout, r.read_exact(&mut ack_buf)).await
        };
        match got {
            Ok(Ok(_)) => {
                let magic = u32::from_be_bytes(ack_buf);
                if magic == expected_ack {
                    Ok((read, write))
                } else {
                    Err(format!("unexpected accept ack 0x{magic:08x}"))
                }
            }
            Ok(Err(e)) => Err(format!("closed before accept ack: {}", err(e))),
            Err(_) => Err(format!("accept ack timed out after {} ms", ack_timeout.as_millis())),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (path, head, expected_ack, ack_timeout);
        Err("Unix sockets are Unix's".into())
    }
}

#[cfg(unix)]
const UNIX_CONNECT_SNDBUF: libc::c_int = 1 << 20;
// Accepted sockets (`mesh-*.sock`) carry both screen frames and unpaced streams such as terminals; 256 KiB
// matches one coalesced screen chunk without buffering a megabyte ahead of a slow viewer on macOS.
#[cfg(unix)]
const UNIX_ACCEPT_SNDBUF: libc::c_int = 256 << 10;

#[cfg(unix)]
fn tune_unix_send_buffer(stream: &tokio::net::UnixStream, size: libc::c_int) {
    use std::os::fd::AsRawFd;
    // SAFETY: setsockopt on a live socket fd borrowed from `stream`, with one initialized `c_int`.
    unsafe {
        libc::setsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_SNDBUF, (&size as *const libc::c_int).cast(), std::mem::size_of::<libc::c_int>() as libc::socklen_t);
    }
}

#[cfg(unix)]
pub(crate) async fn open_unix_with_backoff(path: &str, head: &[u8], backoff_ms: &[u64]) -> Result<(SocketRead, SocketWrite), String> {
    let socket = connect_unix_with_backoff(path, backoff_ms).await?;
    tune_unix_send_buffer(&socket, UNIX_CONNECT_SNDBUF);
    let (read, mut write) = socket.into_split();
    write.write_all(head).await.map_err(err)?;
    let read: SocketRead = Arc::new(tokio::sync::Mutex::new(Box::new(read)));
    let write: SocketWrite = Arc::new(tokio::sync::Mutex::new(Box::new(write)));
    Ok((read, write))
}

/// `bytes` said to the Unix socket at `path` on a connection of their own, then that connection ended.
pub(crate) async fn tell_unix(path: &str, bytes: &[u8]) -> Result<(), String> {
    #[cfg(unix)]
    {
        let mut socket = connect_unix(path).await?;
        socket.write_all(bytes).await.map_err(err)?;
        shut(socket.shutdown().await)
    }
    #[cfg(not(unix))]
    {
        let _ = (path, bytes);
        Err("Unix sockets are Unix's".into())
    }
}

/// A connection's end (`shutdown`) as `tell_unix` takes it: the other side gone already is what it was told for (the
/// station's Node reads the bytes it waits for and closes at once, so on macOS the shutdown that follows races it and
/// says ENOTCONN, os error 57), not a failure.
#[cfg_attr(not(unix), allow(dead_code))]
fn shut(done: std::io::Result<()>) -> Result<(), String> {
    match done {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotConnected => Ok(()),
        Err(e) => Err(err(e)),
    }
}

impl Inner {
    /// The request a call says, and its client. `redirect: "follow"`: redirects followed; else (`"manual"`, or none
    /// said) its answer is the first one, a 3xx too.
    fn request(&self, a: &Value, body: Option<Vec<u8>>) -> Result<reqwest::RequestBuilder, String> {
        let method = reqwest::Method::from_bytes(str_of(a, "method")?.as_bytes()).map_err(err)?;
        let follow = a.get("redirect").and_then(Value::as_str) == Some("follow");
        let ca_pem = a.get("caPem").and_then(Value::as_str).filter(|s| !s.is_empty());
        let local_addr = match a.get("localAddr").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(s) => Some(s.parse::<std::net::IpAddr>().map_err(|_| format!("invalid localAddr: {s}"))?),
            None => None,
        };
        let dns_server = match a.get("dnsServer").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(s) => Some(s.parse::<std::net::IpAddr>().map_err(|_| format!("invalid dnsServer: {s}"))?),
            None => None,
        };
        let way = way_of(a)?;
        let proxy = a.get("proxy").and_then(Value::as_str).filter(|s| !s.is_empty() && !matches!(way, Some(Way::Proxy(_))));
        let url_str = str_of(a, "url")?;
        let is_plain_http = url_str
            .as_bytes()
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"http://"));
        let client = if proxy.is_none() && ca_pem.is_none() && local_addr.is_none() {
            match way {
                None if is_plain_http && follow => self.http_plain_follow.lock().unwrap().clone(),
                None if is_plain_http => self.http_plain.lock().unwrap().clone(),
                None if follow => self.http_follow.lock().unwrap().clone(),
                None => self.http.lock().unwrap().clone(),
                Some(way) => self.way_client(way, follow)?,
            }
        } else if let (Some(pem), None, None) = (ca_pem, proxy, local_addr) {
            self.ca_client(pem, way, follow, is_plain_http)?
        } else {
            // (a proxy may give each connection its own way out, and a bound address may go: neither is kept)
            custom_http_client(&self.tls, follow, proxy, ca_pem, way, local_addr, dns_server)?
        };
        if let Some(local_ip) = local_addr {
            let parsed = reqwest::Url::parse(url_str).map_err(err)?;
            if let Some(host) = parsed.host_str() {
                let trimmed = host.trim_start_matches('[').trim_end_matches(']');
                if let Ok(target_ip) = trimmed.parse::<std::net::IpAddr>() {
                    if target_ip.is_ipv4() != local_ip.is_ipv4() {
                        return Err(format!("target IP literal ({target_ip}) does not match localAddr ({local_ip}) address family"));
                    }
                }
            }
        }
        let mut builder = client.request(method, url_str);
        for pair in a.get("headers").and_then(Value::as_array).into_iter().flatten() {
            if let (Some(k), Some(v)) = (pair.get(0).and_then(Value::as_str), pair.get(1).and_then(Value::as_str)) {
                builder = builder.header(k, v);
            }
        }
        if let Some(body) = body {
            builder = builder.body(body);
        }
        Ok(builder)
    }

    /// The kept client whose connections go by `way`.
    fn way_client(&self, way: Way, follow: bool) -> Result<reqwest::Client, String> {
        let mut pools = self.entries.lock().unwrap();
        if let Some(i) = pools.iter().position(|(w, f, _)| *f == follow && *w == way) {
            pools[i..].rotate_left(1);
            return Ok(pools[pools.len() - 1].2.clone());
        }
        let client = entry_http_client(&self.tls, follow, way.clone())?;
        // (requests on the one let go keep it until they end)
        if pools.len() >= WAY_POOLS_MOST {
            pools.remove(0);
        }
        pools.push((way, follow, client.clone()));
        Ok(client)
    }

    /// The kept client that also trusts `pem`: made once, as reading a system's whole certificate list and a new
    /// connection for each request took longer than most requests.
    fn ca_client(&self, pem: &str, way: Option<Way>, follow: bool, plain: bool) -> Result<reqwest::Client, String> {
        let key = CaPool { pem: Sha256::digest(pem.as_bytes()).into(), way, follow, plain };
        let mut pools = self.ca_pools.lock().unwrap();
        if let Some(i) = pools.iter().position(|(k, _)| *k == key) {
            pools[i..].rotate_left(1);
            return Ok(pools[pools.len() - 1].1.clone());
        }
        let idle = if plain { HTTP_PLAIN_POOL_IDLE_TIMEOUT } else { HTTP_POOL_IDLE_TIMEOUT };
        let builder = http_builder_with_idle(&tls::tls_config_with_ca(Some(pem), None), follow, idle);
        let builder = match &key.way {
            Some(way) => way.of(builder)?,
            None => builder.no_proxy(),
        };
        let client = builder.build().map_err(http_error)?;
        // (a changed certificate file leaves its old text's pools behind)
        if pools.len() >= CA_POOLS_MOST {
            pools.remove(0);
        }
        pools.push((key, client.clone()));
        Ok(client)
    }

    /// Send an HTTPS request over the single winning TLS stream from `race_tls_stream`.
    /// Request headers and body are strictly sent ONCE over the single winning connection.
    async fn sent_raced(
        &self,
        a: &Value,
        entry: (String, u16),
        body: Option<Vec<u8>>,
        head_within: Option<std::time::Duration>,
    ) -> Result<(HttpResponse, bool), String> {
        if a.get("proxy").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
            return Err("race does not support proxy".into());
        }
        if a.get("redirect").and_then(Value::as_str) == Some("follow") {
            return Err("race does not support redirect: follow".into());
        }
        let method = http::Method::from_bytes(str_of(a, "method")?.as_bytes()).map_err(err)?;
        let url_str = str_of(a, "url")?;
        // Use `reqwest::Url::parse` so invalid ports (`:65536`, `:abc`) are rejected and dot-segments
        // (`/folder/../file`) are normalized identically to `reqwest`.
        let url = reqwest::Url::parse(url_str).map_err(err)?;
        if url.scheme() != "https" {
            return Err("race requires https URL".into());
        }
        let url_host = url.host_str().ok_or("URL has no host")?.to_string();
        let url_port = url.port_or_known_default().unwrap_or(443);
        let ca_pem = a.get("caPem").and_then(Value::as_str).filter(|s| !s.is_empty());
        let hedge = hedge_of(a);
        let max_connect = std::time::Duration::from_millis(RACE_HTTP_BUDGET_MS);
        let connect_budget = head_within.map(|d| d.min(max_connect)).unwrap_or(max_connect);
        let tls_cfg = match ca_pem {
            Some(pem) => Arc::new(tls::tls_config_with_strict_ca(pem, Some(&["http/1.1".to_string()]))?),
            None => self.tls_h1.clone(),
        };

        let path_and_query = match url.query() {
            Some(q) => format!("{}?{q}", url.path()),
            None => url.path().to_string(),
        };
        let mut req_builder = http::Request::builder().method(method).uri(path_and_query);
        let mut has_host = false;
        let mut has_accept = false;
        for pair in a.get("headers").and_then(Value::as_array).into_iter().flatten() {
            if let (Some(k), Some(v)) = (pair.get(0).and_then(Value::as_str), pair.get(1).and_then(Value::as_str)) {
                if k.eq_ignore_ascii_case("host") {
                    has_host = true;
                } else if k.eq_ignore_ascii_case("accept") {
                    has_accept = true;
                }
                req_builder = req_builder.header(k, v);
            }
        }
        if !has_host {
            let host_hdr = if url_port == 443 { url_host.clone() } else { format!("{url_host}:{url_port}") };
            req_builder = req_builder.header(http::header::HOST, host_hdr);
        }
        if !has_accept {
            req_builder = req_builder.header(http::header::ACCEPT, "*/*");
        }
        let req = req_builder
            .body(http_body_util::Full::new(bytes::Bytes::from(body.unwrap_or_default())))
            .map_err(err)?;

        let work = async move {
            let winner = tls::race_tls_stream((url_host.clone(), url_port), entry, &url_host, tls_cfg, hedge, connect_budget).await?;
            let io = hyper_util::rt::TokioIo::new(winner);
            let (mut sender, conn) = hyper::client::conn::http1::handshake(io).await.map_err(err)?;
            let conn_guard = AbortOnDrop(Some(tokio::spawn(async move {
                let _ = conn.await;
            })));
            let resp = sender.send_request(req).await.map_err(err)?;
            let status = resp.status().as_u16();
            let headers = headers_map_of(resp.headers());
            let resp_body = resp.into_body();
            Ok::<(HttpResponse, bool), String>((
                HttpResponse::Hyper {
                    status,
                    headers,
                    body: resp_body,
                    _conn: conn_guard,
                },
                false,
            ))
        };

        match head_within {
            // timer: a deadline on an answer's head (covering TLS race + HTTP response head)
            Some(d) => tokio::time::timeout(d, work).await.map_err(|_| format!("no answer within {} ms", d.as_millis()))?,
            None => work.await,
        }
    }

    /// The answer to the request a call says, its head within `head_within` where given, and whether it is another
    /// URL's than the one asked (a redirect followed).
    async fn sent(&self, a: &Value, body: Option<Vec<u8>>, head_within: Option<std::time::Duration>) -> Result<(HttpResponse, bool), String> {
        if race_of(a)
            && let Some(entry) = entry_of(a)?
        {
            return self.sent_raced(a, entry, body, head_within).await;
        }
        let (client, request) = self.request(a, body)?.build_split();
        let request = request.map_err(http_error)?;
        let asked = request.url().clone();
        let sent = client.execute(request);
        let response = match head_within {
            // timer: a deadline on an answer's head, where its caller gives one
            Some(d) => tokio::time::timeout(d, sent).await.map_err(|_| format!("no answer within {} ms", d.as_millis()))?,
            None => sent.await,
        }
        .map_err(http_error)?;
        let redirected = response.url() != &asked;
        Ok((HttpResponse::Reqwest(response), redirected))
    }

    async fn ws_open(self: &Arc<Self>, a: &Value) -> Done {
        let bounds = ws_bounds_of(a)?;
        self.ws_open_with_bounds(
            a,
            bounds,
            #[cfg(test)]
            None,
        )
        .await
    }

    pub(crate) async fn ws_open_with_bounds(
        self: &Arc<Self>,
        a: &Value,
        bounds: WsBounds,
        #[cfg(test)] parked: Option<Arc<tokio::sync::Notify>>,
    ) -> Done {
        let mut request = str_of(a, "url")?.into_client_request().map_err(ws_error)?;
        let protocols: Vec<&str> = a.get("protocols").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
        if !protocols.is_empty() {
            request.headers_mut().insert("sec-websocket-protocol", protocols.join(", ").parse().map_err(err)?);
        }
        // `headers`: [[name, value]…] the request carries besides (a presence socket's `x-stillfail-*`).
        for pair in a.get("headers").and_then(Value::as_array).into_iter().flatten() {
            if let (Some(k), Some(v)) = (pair.get(0).and_then(Value::as_str), pair.get(1).and_then(Value::as_str)) {
                let name = tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(k.as_bytes()).map_err(err)?;
                request.headers_mut().append(name, v.parse().map_err(err)?);
            }
        }
        let ca_pem = a.get("caPem").and_then(Value::as_str).filter(|s| !s.is_empty());
        let tls_cfg = match ca_pem {
            Some(pem) => Arc::new(tls::tls_config_with_strict_ca(pem, None)?),
            None => self.tls.clone(),
        };
        let entry = entry_of(a)?;
        let dscp = parse_tcp_dscp(a.get("dscp"))?;
        let use_race = race_of(a) && entry.is_some();
        let hedge = hedge_of(a);
        let mut ws_config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
        ws_config.max_message_size = Some(bounds.max_bytes);
        ws_config.max_frame_size = Some(bounds.max_bytes);
        // `timeoutMs`: how long the socket, its TLS and its Upgrade may take together; a handshake into a socket that
        // never answers held its caller for good (a presence socket that never opened, nor tried again).
        let within = ms_of(a, "timeoutMs").unwrap_or(std::time::Duration::from_millis(WS_OPEN_WITHIN_MS));
        let opening = async {
            if use_race {
                if dscp.is_some() {
                    return Err("websocket: dscp is not supported with race".into());
                }
                let entry = entry.unwrap();
                let uri = request.uri();
                if uri.scheme_str() != Some("wss") {
                    return Err("websocket: race requires wss URL".into());
                }
                let url_host = uri.host().ok_or("websocket: the URL has no host")?.to_string();
                let url_port = uri.port_u16().unwrap_or(443);
                let winner = tls::race_tls_stream((url_host.clone(), url_port), entry, &url_host, tls_cfg, hedge, within).await?;
                // Upgrade bytes are strictly sent ONCE over the single winning TLS stream.
                tokio_tungstenite::client_async_with_config(request, MaybeTlsStream::Rustls(winner), Some(ws_config))
                    .await
                    .map_err(ws_error)
            } else {
                // `entry` without `race: true`: TCP directly to the cloud entry, TLS/Host the URL's own.
                let (host, port) = match entry {
                    Some(entry) => entry,
                    None => {
                        let uri = request.uri();
                        let host = uri.host().ok_or("websocket: the URL has no host")?.to_string();
                        let port = uri.port_u16().unwrap_or(if uri.scheme_str() == Some("wss") { 443 } else { 80 });
                        (host, port)
                    }
                };
                let connector = Some(Connector::Rustls(tls_cfg));
                let stream = ws_tcp(&host, port, dscp).await?;
                tokio_tungstenite::client_async_tls_with_config(request, stream, Some(ws_config), connector)
                    .await
                    .map_err(ws_error)
            }
        };
        // timer: a deadline on a WebSocket's opening (its TCP, TLS and Upgrade), given or 20 s
        let (socket, _) = tokio::time::timeout(within, opening).await.map_err(|_| format!("websocket: open timed out within {} ms", within.as_millis()))??;
        // `binary`: its binary frames given too (`{binary: true}` and their bytes); else they are let go, as a socket
        // that speaks only text takes `ws.next`'s other answers for its end.
        let binary = a.get("binary").and_then(Value::as_bool).unwrap_or(false);
        // `control`: incoming Ping/Pong frames given too (`{ping: true}` / `{pong: true}`), so callers that ping can
        // track liveness; else control frames stay internal to tungstenite without surfacing on `ws.next`.
        let control = a.get("control").and_then(Value::as_bool).unwrap_or(false);
        // A duplex socket closes on receive overflow and reports when a send reaches the transport.
        let duplex = binary && a.get("duplex").and_then(Value::as_bool).unwrap_or(false);
        let (id, _task) = self.spawn_ws_stream(
            socket,
            binary,
            control,
            bounds,
            duplex,
            #[cfg(test)]
            parked,
        );
        Ok(Answer::json(json!({ "id": id })))
    }

    pub(crate) fn spawn_ws_stream<S>(
        self: &Arc<Self>,
        socket: tokio_tungstenite::WebSocketStream<S>,
        binary: bool,
        control: bool,
        bounds: WsBounds,
        duplex: bool,
        #[cfg(test)] parked: Option<Arc<tokio::sync::Notify>>,
    ) -> (u64, tokio::task::JoinHandle<()>)
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        // A duplex socket's receive side holds at least `DUPLEX_WS_INCOMING`, more where its caller asked for more.
        let incoming_bounds = if duplex {
            WsBounds {
                max_frames: bounds.max_frames.max(DUPLEX_WS_INCOMING.max_frames),
                max_bytes: bounds.max_bytes.max(DUPLEX_WS_INCOMING.max_bytes),
            }
        } else {
            bounds
        };
        let (incoming_tx, incoming) = tokio::sync::mpsc::channel::<Result<WsFrame, String>>(incoming_bounds.max_frames.max(1));
        let (outgoing, mut outgoing_rx) = tokio::sync::mpsc::channel::<WsWrite>(bounds.max_frames.max(1));
        let incoming_bytes = Arc::new(AtomicUsize::new(0));
        let outgoing_bytes = Arc::new(AtomicUsize::new(0));
        let incoming_space = Arc::new(tokio::sync::Notify::new());
        let close = SocketClose::new();
        let guard = Arc::new(WsCloseGuard(close.clone()));

        let in_bytes_task = incoming_bytes.clone();
        let out_bytes_task = outgoing_bytes.clone();
        let in_space_task = incoming_space.clone();
        let close_task = close.clone();
        // One task owns the socket: reading is also what answers the server's pings; what is to be sent goes between.
        // Backpressure never blocks `ws.close` or outgoing writes: when `incoming_tx` is full, the pending frame waits
        // on `incoming_space` alongside `close.cancelled()` and `outgoing_rx.recv()`.
        let task = tokio::spawn(async move {
            let mut socket = socket;
            let mut pending_in: Option<Result<WsFrame, String>> = None;
            loop {
                if close_task.is_closed() {
                    drain_outgoing_and_close(&mut socket, &mut outgoing_rx, &out_bytes_task).await;
                    return;
                }
                if pending_in.is_some() {
                    match try_push_incoming(&incoming_tx, &in_bytes_task, incoming_bounds.max_bytes, &mut pending_in) {
                        Ok(true) => {}
                        Ok(false) if duplex => break,
                        Ok(false) => {}
                        Err(()) => {
                            drain_outgoing_and_close(&mut socket, &mut outgoing_rx, &out_bytes_task).await;
                            return;
                        }
                    }
                }
                if pending_in.is_some() {
                    let space_notified = in_space_task.notified();
                    tokio::pin!(space_notified);
                    space_notified.as_mut().enable();
                    // Re-check after registering waiter so a concurrent `ws.next` cannot lose a wakeup.
                    match try_push_incoming(&incoming_tx, &in_bytes_task, incoming_bounds.max_bytes, &mut pending_in) {
                        Ok(true) => continue,
                        Ok(false) => {}
                        Err(()) => {
                            drain_outgoing_and_close(&mut socket, &mut outgoing_rx, &out_bytes_task).await;
                            return;
                        }
                    }
                    #[cfg(test)]
                    if let Some(p) = parked.as_deref() {
                        p.notify_waiters();
                    }
                    tokio::select! {
                        biased;
                        _ = close_task.cancelled() => {
                            drain_outgoing_and_close(&mut socket, &mut outgoing_rx, &out_bytes_task).await;
                            return;
                        }
                        _ = &mut space_notified => continue,
                        frame = outgoing_rx.recv() => match frame {
                            Some(frame) => match send_ws_frame(&mut socket, &mut outgoing_rx, &out_bytes_task, &close_task, frame).await {
                                SendFrameOutcome::Sent => {}
                                SendFrameOutcome::Closed => return,
                                SendFrameOutcome::Error(write_err) => {
                                    // End queued writes and release the dead socket before waiting for the consumer to drain.
                                    drop(outgoing_rx);
                                    drop(socket);
                                    flush_pending_incoming(
                                        &incoming_tx,
                                        &in_bytes_task,
                                        incoming_bounds.max_bytes,
                                        &in_space_task,
                                        &close_task,
                                        &mut pending_in,
                                        #[cfg(test)]
                                        parked.as_deref(),
                                    )
                                    .await;
                                    deliver_terminal(
                                        &incoming_tx,
                                        &in_bytes_task,
                                        incoming_bounds.max_bytes,
                                        &in_space_task,
                                        &close_task,
                                        Err(write_err),
                                        #[cfg(test)]
                                        parked.as_deref(),
                                    )
                                    .await;
                                    return;
                                }
                            },
                            None => {
                                drain_outgoing_and_close(&mut socket, &mut outgoing_rx, &out_bytes_task).await;
                                return;
                            }
                        },
                    }
                } else {
                    tokio::select! {
                        biased;
                        _ = close_task.cancelled() => {
                            drain_outgoing_and_close(&mut socket, &mut outgoing_rx, &out_bytes_task).await;
                            return;
                        }
                        frame = outgoing_rx.recv() => match frame {
                            Some(frame) => match send_ws_frame(&mut socket, &mut outgoing_rx, &out_bytes_task, &close_task, frame).await {
                                SendFrameOutcome::Sent => {}
                                SendFrameOutcome::Closed => return,
                                SendFrameOutcome::Error(write_err) => {
                                    drop(outgoing_rx);
                                    drop(socket);
                                    deliver_terminal(
                                        &incoming_tx,
                                        &in_bytes_task,
                                        incoming_bounds.max_bytes,
                                        &in_space_task,
                                        &close_task,
                                        Err(write_err),
                                        #[cfg(test)]
                                        parked.as_deref(),
                                    )
                                    .await;
                                    return;
                                }
                            },
                            None => {
                                drain_outgoing_and_close(&mut socket, &mut outgoing_rx, &out_bytes_task).await;
                                return;
                            }
                        },
                        message = socket.next() => match message {
                            Some(Ok(Message::Text(text))) => {
                                let s = text.as_str().to_owned();
                                if !duplex && s.len() > incoming_bounds.max_bytes {
                                    drop(outgoing_rx);
                                    drop(socket);
                                    deliver_terminal(
                                        &incoming_tx,
                                        &in_bytes_task,
                                        incoming_bounds.max_bytes,
                                        &in_space_task,
                                        &close_task,
                                        Err(format!("websocket: incoming frame exceeds buffer limit ({} bytes)", incoming_bounds.max_bytes)),
                                        #[cfg(test)]
                                        parked.as_deref(),
                                    )
                                    .await;
                                    return;
                                }
                                pending_in = Some(Ok(WsFrame::Text(s)));
                            }
                            Some(Ok(Message::Binary(b))) if binary => {
                                let v = b.to_vec();
                                if !duplex && v.len() > incoming_bounds.max_bytes {
                                    drop(outgoing_rx);
                                    drop(socket);
                                    deliver_terminal(
                                        &incoming_tx,
                                        &in_bytes_task,
                                        incoming_bounds.max_bytes,
                                        &in_space_task,
                                        &close_task,
                                        Err(format!("websocket: incoming frame exceeds buffer limit ({} bytes)", incoming_bounds.max_bytes)),
                                        #[cfg(test)]
                                        parked.as_deref(),
                                    )
                                    .await;
                                    return;
                                }
                                pending_in = Some(Ok(WsFrame::Binary(v)));
                            }
                            Some(Ok(Message::Ping(_))) if control => {
                                pending_in = Some(Ok(WsFrame::Ping));
                            }
                            Some(Ok(Message::Pong(_))) if control => {
                                pending_in = Some(Ok(WsFrame::Pong));
                            }
                            Some(Ok(Message::Close(frame))) => {
                                let close_frame = WsFrame::Close(frame.map(|f| (u16::from(f.code), f.reason.to_string())));
                                // Close outgoing_rx immediately so subsequent ws.send fails with closed,
                                // flush tungstenite's auto-queued Close reply within a short bound, and
                                // drop the TCP socket before waiting for a slow consumer to drain.
                                drop(outgoing_rx);
                                // timer: bounded close reply flush after peer Close frame
                                let _ = tokio::time::timeout(std::time::Duration::from_millis(500), async {
                                    let _ = socket.flush().await;
                                    let _ = socket.close(None).await;
                                })
                                .await;
                                drop(socket);
                                deliver_terminal(
                                    &incoming_tx,
                                    &in_bytes_task,
                                    incoming_bounds.max_bytes,
                                    &in_space_task,
                                    &close_task,
                                    Ok(close_frame),
                                    #[cfg(test)]
                                    parked.as_deref(),
                                )
                                .await;
                                return;
                            }
                            Some(Err(WsError::ConnectionClosed | WsError::AlreadyClosed)) | None => {
                                return;
                            }
                            Some(Err(WsError::Capacity(_))) if duplex => break,
                            Some(Ok(_)) => {}
                            Some(Err(e)) => {
                                drop(outgoing_rx);
                                drop(socket);
                                deliver_terminal(
                                    &incoming_tx,
                                    &in_bytes_task,
                                    incoming_bounds.max_bytes,
                                    &in_space_task,
                                    &close_task,
                                    Err(ws_error(e)),
                                    #[cfg(test)]
                                    parked.as_deref(),
                                )
                                .await;
                                return;
                            }
                        },
                    }
                }
            }
            drop(outgoing_rx);
            // timer: bound the peer's close handshake before draining local frames.
            let _ = tokio::time::timeout(WS_CLOSE_WITHIN, socket.close(None)).await;
            drop(socket);
            deliver_terminal(
                &incoming_tx,
                &in_bytes_task,
                incoming_bounds.max_bytes,
                &in_space_task,
                &close_task,
                Err(WS_INCOMING_OVERFLOW.into()),
                #[cfg(test)]
                parked.as_deref(),
            )
            .await;
        });
        let id = self.keep(Handle::Ws {
            incoming: Arc::new(tokio::sync::Mutex::new(incoming)),
            incoming_bytes,
            incoming_space,
            outgoing,
            outgoing_bytes,
            bounds,
            duplex,
            close,
            _guard: guard,
        });
        (id, task)
    }

    pub(crate) async fn run_net(self: &Arc<Self>, op: &str, a: &Value, bytes: Option<Vec<u8>>) -> Done {
        match op {
            "fetch" => {
                // `timeoutMs`: how long the answer's head may take to come; `stallMs`: how long its body may stay
                // silent between two pieces (a whole-download deadline would cut a large one off on a slow network).
                // Neither given: as long as the caller waits (it cancels the call).
                let (head_within, stall_within) = (ms_of(a, "timeoutMs"), ms_of(a, "stallMs"));
                let (mut response, redirected) = self.sent(a, bytes, head_within).await?;
                let (status, headers) = (response.status(), response.headers());
                let mut body = Vec::new();
                loop {
                    let piece = match stall_within {
                        // timer: a deadline on an answer's next body piece, where its caller gives one
                        Some(d) => tokio::time::timeout(d, response.chunk()).await.map_err(|_| format!("nothing more came within {} ms", d.as_millis()))??,
                        None => response.chunk().await?,
                    };
                    match piece {
                        Some(piece) => body.extend_from_slice(&piece),
                        None => break,
                    }
                }
                Ok(Answer::bytes(json!({ "status": status, "headers": headers, "redirected": redirected }), body))
            }
            // `timeoutMs`: how long its head may take, as `fetch`'s.
            "stream.open" => {
                let (response, redirected) = self.sent(a, bytes, ms_of(a, "timeoutMs")).await?;
                let (status, headers) = (response.status(), response.headers());
                let id = self.keep(Handle::Response(Arc::new(tokio::sync::Mutex::new(response))));
                Ok(Answer::json(json!({ "status": status, "headers": headers, "id": id, "redirected": redirected })))
            }
            // `stallMs` (else `timeoutMs`): how long its next piece may take to come.
            "stream.read" => {
                let Handle::Response(response) = self.handle(id_of(a)?)? else { return Err("not a response".into()) };
                let mut response = response.lock().await;
                let chunk = match ms_of(a, "stallMs").or_else(|| ms_of(a, "timeoutMs")) {
                    // timer: a deadline on a stream's next piece, where its caller gives one
                    Some(d) => tokio::time::timeout(d, response.chunk()).await.map_err(|_| format!("nothing more came within {} ms", d.as_millis()))??,
                    None => response.chunk().await?,
                };
                Ok(match chunk {
                    Some(c) => Answer::bytes(json!({}), c.to_vec()),
                    None => Answer::json(json!({ "end": true })),
                })
            }
            "ws.open" => self.ws_open(a).await,
            // A name's addresses (`{host, timeoutMs?}` → `{addrs}`), each once, in the system resolver's order: a
            // caller that must judge where it connects checks them and then connects to one (`fetch`'s and `ws.open`'s
            // `entry`), so nothing resolves the name again in between.
            "dns.resolve" => Ok(Answer::json(json!({ "addrs": resolve_addrs(a).await? }))),
            "ws.next" => {
                let text_bytes = a.get("textBytes").and_then(Value::as_bool) == Some(true);
                let Handle::Ws { incoming, incoming_bytes, incoming_space, close, .. } = self.handle(id_of(a)?)? else { return Err("not a socket".into()) };
                if close.is_closed() {
                    return Ok(Answer::json(json!({ "end": true })));
                }
                let mut guard = tokio::select! {
                    biased;
                    _ = close.cancelled() => return Ok(Answer::json(json!({ "end": true }))),
                    guard = incoming.lock() => guard,
                };
                let frame = tokio::select! {
                    biased;
                    _ = close.cancelled() => None,
                    frame = guard.recv() => frame,
                };
                if let Some(Ok(ref f)) = frame {
                    let len = f.byte_len();
                    if len > 0 {
                        incoming_bytes.fetch_sub(len, Ordering::AcqRel);
                    }
                    incoming_space.notify_one();
                } else if frame.is_some() {
                    incoming_space.notify_one();
                }
                match frame {
                    Some(Ok(WsFrame::Text(text))) => {
                        if text_bytes {
                            Ok(Answer::bytes(json!({ "textBytes": true }), text.into_bytes()))
                        } else {
                            Ok(Answer::json(json!({ "text": text })))
                        }
                    }
                    // A binary frame (Feishu's long connection speaks protobuf): its bytes, said `binary`.
                    Some(Ok(WsFrame::Binary(b))) => Ok(Answer::bytes(json!({ "binary": true }), b)),
                    Some(Ok(WsFrame::Ping)) => Ok(Answer::json(json!({ "ping": true }))),
                    Some(Ok(WsFrame::Pong)) => Ok(Answer::json(json!({ "pong": true }))),
                    // Its end, with the Close frame's code and reason where the other side gave them.
                    Some(Ok(WsFrame::Close(Some((code, reason))))) => Ok(Answer::json(json!({ "end": true, "code": code, "reason": reason }))),
                    Some(Ok(WsFrame::Close(None))) | None => Ok(Answer::json(json!({ "end": true }))),
                    Some(Err(e)) => Err(e),
                }
            }
            "ws.send" => {
                let Handle::Ws { outgoing, outgoing_bytes, bounds, duplex, close, .. } = self.handle(id_of(a)?)? else { return Err("not a socket".into()) };
                // Bytes given: a binary frame; else `text`.
                let frame = match bytes { Some(b) => WsFrame::Binary(b), None => WsFrame::Text(str_of(a, "text")?.to_string()) };
                if duplex {
                    let (completion, written) = tokio::sync::oneshot::channel();
                    ws_enqueue(&outgoing, &outgoing_bytes, bounds, &close, WsWrite { frame, completion: Some(completion) })?;
                    written.await.map_err(|_| "the socket is closed".to_string())??;
                } else {
                    ws_enqueue(&outgoing, &outgoing_bytes, bounds, &close, frame.into())?;
                }
                Ok(Answer::json(json!({})))
            }
            "ws.ping" => {
                let Handle::Ws { outgoing, outgoing_bytes, bounds, close, .. } = self.handle(id_of(a)?)? else { return Err("not a socket".into()) };
                ws_enqueue(&outgoing, &outgoing_bytes, bounds, &close, WsFrame::Ping.into())?;
                Ok(Answer::json(json!({})))
            }
            "tcp.open" => {
                let port = a.get("port").and_then(Value::as_u64).ok_or("missing port")? as u16;
                let stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.map_err(err)?;
                let (read, write) = stream.into_split();
                let id = self.keep(Handle::tcp(read, write));
                Ok(Answer::json(json!({ "id": id })))
            }
            // Outbound raw TCP dial to `(host, port)`, optionally writing `bytes` (`head`) immediately after connect.
            "tcp.dial" => {
                let host = str_of(a, "host")?;
                if host.is_empty() {
                    return Err("missing host".into());
                }
                let port = port_of(a)?;
                let timeout = ms_of(a, "timeoutMs");
                let host_owned = host.to_string();
                let work = async move {
                    let mut stream = tcp_connect_keepalive(&host_owned, port).await?;
                    if let Some(head) = bytes.filter(|b| !b.is_empty()) {
                        stream.write_all(&head).await.map_err(err)?;
                    }
                    Ok::<tokio::net::TcpStream, String>(stream)
                };
                let stream = match timeout {
                    // timer: caller-specified deadline on outbound TCP connect + head write
                    Some(d) => tokio::time::timeout(d, work).await.map_err(|_| format!("tcp.dial timed out within {} ms", d.as_millis()))??,
                    None => work.await?,
                };
                let (read, write) = stream.into_split();
                let id = self.keep(Handle::tcp(read, write));
                Ok(Answer::json(json!({ "id": id })))
            }
            // Upgrade an accepted raw `Handle::Tcp` to a server-side TLS stream (with optional pre-read `bytes` and `timeoutMs`).
            // Note: once validated and removed from `handles`, cancelling an in-flight handshake consumes and closes the underlying TCP socket.
            "tls.upgrade_server" => {
                let old_id = id_of(a)?;
                let cert_pem = str_of(a, "certPem")?;
                let key_pem = str_of(a, "keyPem")?;
                let alpn = alpn_of(a);
                let timeout = ms_of(a, "timeoutMs");
                // Validate cert/key PEM before touching the handle table.
                let server_cfg = Arc::new(tls::server_tls_config(cert_pem, key_pem, alpn.as_deref())?);
                let removed = {
                    let mut handles = self.handles.lock().unwrap();
                    match handles.get(&old_id) {
                        Some(Handle::Tcp { read, write, close }) => {
                            if close.is_closed() {
                                return Err("tcp socket closed".into());
                            }
                            if Arc::strong_count(read) != 1 || Arc::strong_count(write) != 1 {
                                return Err("tcp socket is in use".into());
                            }
                        }
                        Some(_) => return Err("not a tcp connection".into()),
                        None => return Err(format!("no handle {old_id}")),
                    }
                    handles.remove(&old_id)
                };
                let Some(Handle::Tcp { read, write, .. }) = removed else {
                    return Err("not a tcp connection".into());
                };
                let read = Arc::try_unwrap(read).map_err(|_| "tcp socket is in use".to_string())?.into_inner();
                let write = Arc::try_unwrap(write).map_err(|_| "tcp socket is in use".to_string())?.into_inner();
                let upgraded = tls::upgrade_server_tls_with_config(read, write, bytes.unwrap_or_default(), server_cfg, timeout).await?;
                let id = self.keep(upgraded);
                Ok(Answer::json(json!({ "id": id })))
            }
            // Outbound client TLS dial to `(host, port)` with optional SNI, extra CA PEM, ALPN, timeout, and `head` bytes.
            "tls.connect" => {
                let host = str_of(a, "host")?;
                if host.is_empty() {
                    return Err("missing host".into());
                }
                let port = port_of(a)?;
                let sni = a.get("sni").and_then(Value::as_str).filter(|s| !s.is_empty());
                let ca_pem = a.get("caPem").and_then(Value::as_str).filter(|s| !s.is_empty());
                let alpn = alpn_of(a);
                let timeout = ms_of(a, "timeoutMs");
                let proxy = a.get("proxy").and_then(Value::as_str).filter(|s| !s.is_empty());
                let handle = tls::connect_client_tls(host, port, proxy, sni, ca_pem, alpn.as_deref(), timeout, bytes).await?;
                let id = self.keep(handle);
                Ok(Answer::json(json!({ "id": id })))
            }
            // The phone's own adb (adb.rs): paired once, its session held, a station's session on it read and written as a
            // socket is. Only a phone has an adbd of its own to lend: elsewhere in the apps adb.rs and libadb are not built.
            #[cfg(not(any(target_os = "android", feature = "station")))]
            "adb.pair" | "adb.hold" | "adb.state" | "adb.open" => Err("adb is only supported on Android".to_string()),
            #[cfg(any(target_os = "android", feature = "station"))]
            "adb.pair" => {
                let port = a.get("port").and_then(Value::as_u64).ok_or("missing port")? as u16;
                self.adb.pair(port, str_of(a, "code")?).await?;
                Ok(Answer::json(json!({})))
            }
            #[cfg(any(target_os = "android", feature = "station"))]
            "adb.hold" => {
                let port = a.get("port").and_then(Value::as_u64).ok_or("missing port")? as u16;
                self.adb.hold(port).await?;
                Ok(Answer::json(json!({})))
            }
            #[cfg(any(target_os = "android", feature = "station"))]
            "adb.state" => Ok(Answer::json(json!({ "port": self.adb.state().await }))),
            #[cfg(any(target_os = "android", feature = "station"))]
            "adb.open" => {
                let (read, write) = tokio::io::split(self.adb.open().await?);
                let id = self.keep(Handle::tcp(read, write));
                Ok(Answer::json(json!({ "id": id })))
            }
            // A socket to serve (station/mb's programs): a launcher's, handed down by its descriptor (`fd`, Unix), or one
            // bound here on 127.0.0.1 (`port`, 0 for any free one); its port said. Only this machine's: no other address.
            "tcp.listen" => {
                let listener = match a.get("fd").and_then(Value::as_i64) {
                    #[cfg(unix)]
                    Some(fd) => {
                        use std::os::fd::FromRawFd;
                        // SAFETY: the descriptor was handed to this process to serve, and is taken over once here.
                        let std = unsafe { std::net::TcpListener::from_raw_fd(fd as i32) };
                        std.set_nonblocking(true).map_err(err)?;
                        tokio::net::TcpListener::from_std(std).map_err(err)?
                    }
                    #[cfg(not(unix))]
                    Some(_) => return Err("a socket handed down by its descriptor is Unix's".into()),
                    None => {
                        let port = a.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
                        tokio::net::TcpListener::bind(("127.0.0.1", port)).await.map_err(err)?
                    }
                };
                let port = listener.local_addr().map_err(err)?.port();
                Ok(Answer::json(json!({ "id": self.keep(Handle::Listener { listener: Arc::new(Listener::Tcp(listener)), close: SocketClose::new() }), "port": port })))
            }
            // A Unix socket to serve at `path` (one there before is replaced), or a Windows named pipe (`\\.\pipe\…`).
            "unix.listen" => {
                #[cfg(unix)]
                {
                    let path = str_of(a, "path")?;
                    let mode = crate::storage::optional_mode(a)?;
                    let listener = listen_unix(path, UNIX_LISTEN_BACKLOG, mode)?;
                    Ok(Answer::json(json!({ "id": self.keep(Handle::Listener { listener: Arc::new(Listener::Unix(listener)), close: SocketClose::new() }) })))
                }
                #[cfg(windows)]
                {
                    let path = str_of(a, "path")?;
                    let server = listen_named_pipe(path)?;
                    Ok(Answer::json(json!({
                        "id": self.keep(Handle::Listener {
                            listener: Arc::new(Listener::NamedPipe {
                                path: path.to_string(),
                                next: tokio::sync::Mutex::new(Some(server)),
                            }),
                            close: SocketClose::new(),
                        })
                    })))
                }
                #[cfg(not(any(unix, windows)))]
                Err("Unix sockets are Unix's".into())
            }
            // Two sockets carried into each other, both ways, here (each side's end said to the other as it comes),
            // answered once both ways ended: what a station's program passes on whole, with no step of its own per piece.
            "tcp.pipe" => {
                let ids = a.get("ids").and_then(Value::as_array).ok_or("missing ids")?;
                let id = |i: usize| ids.get(i).and_then(Value::as_u64).ok_or_else(|| "missing ids".to_string());
                let (one, two) = (self.drop_handle(id(0)?), self.drop_handle(id(1)?));
                let (Some(Handle::Tcp { read: r1, write: w1, .. }), Some(Handle::Tcp { read: r2, write: w2, .. })) = (one, two) else {
                    return Err("not two tcp connections".into());
                };
                async fn carry(from: SocketRead, to: SocketWrite) -> u64 {
                    let (mut from, mut to) = (from.lock().await, to.lock().await);
                    let n = tokio::io::copy(&mut *from, &mut *to).await.unwrap_or(0);
                    let _ = to.shutdown().await;
                    n
                }
                let (there, back) = tokio::join!(carry(r1, w2), carry(r2, w1));
                Ok(Answer::json(json!({ "there": there, "back": back })))
            }
            // The next connection to a listening socket: a socket read and written as `tcp.open`'s are (`tcp.read`,
            // `tcp.write`, `tcp.end`, `tcp.close`), and who it came from.
            "tcp.accept" => {
                let Handle::Listener { listener, close } = self.handle(id_of(a)?)? else { return Err("not a listening socket".into()) };
                if close.is_closed() {
                    return Err("listener closed".into());
                }
                let (conn, peer) = tokio::select! {
                    biased;
                    _ = close.cancelled() => return Err("listener closed".into()),
                    accepted = listener.accept() => accepted?,
                };
                Ok(Answer::json(json!({ "id": self.keep(conn), "peer": peer })))
            }
            "tcp.read" => {
                let Handle::Tcp { read, close, .. } = self.handle(id_of(a)?)? else { return Err("not a tcp connection".into()) };
                if close.is_closed() {
                    return Err("tcp socket closed".into());
                }
                let mut guard = tokio::select! {
                    biased;
                    _ = close.cancelled() => return Err("tcp socket closed".into()),
                    guard = read.lock() => guard,
                };
                if close.is_closed() {
                    return Err("tcp socket closed".into());
                }
                let mut buf = vec![0u8; 64 * 1024];
                // (a pipe whose other side closed says so as broken, or as not connected where it was disconnected
                // (ERROR_PIPE_NOT_CONNECTED), not as an end: the same to a reader)
                let result = tokio::select! {
                    biased;
                    _ = close.cancelled() => return Err("tcp socket closed".into()),
                    r = guard.read(&mut buf) => r,
                };
                let n = match result {
                    Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe || (cfg!(windows) && e.raw_os_error() == Some(233)) => 0,
                    n => n.map_err(err)?,
                };
                if n == 0 {
                    return Ok(Answer::json(json!({ "end": true })));
                }
                buf.truncate(n);
                Ok(Answer::bytes(json!({}), buf))
            }
            "tcp.write" => {
                let Handle::Tcp { write, close, .. } = self.handle(id_of(a)?)? else { return Err("not a tcp connection".into()) };
                if close.is_closed() {
                    return Err("tcp socket closed".into());
                }
                let mut guard = tokio::select! {
                    biased;
                    _ = close.cancelled() => return Err("tcp socket closed".into()),
                    guard = write.lock() => guard,
                };
                if close.is_closed() {
                    return Err("tcp socket closed".into());
                }
                let payload = bytes.unwrap_or_default();
                tokio::select! {
                    biased;
                    _ = close.cancelled() => return Err("tcp socket closed".into()),
                    r = async {
                        guard.write_all(&payload).await?;
                        guard.flush().await
                    } => r.map_err(err)?,
                }
                Ok(Answer::json(json!({})))
            }
            "tcp.end" => {
                let Handle::Tcp { write, close, .. } = self.handle(id_of(a)?)? else { return Err("not a tcp connection".into()) };
                if close.is_closed() {
                    return Ok(Answer::json(json!({})));
                }
                let mut guard = tokio::select! {
                    biased;
                    _ = close.cancelled() => return Ok(Answer::json(json!({}))),
                    guard = write.lock() => guard,
                };
                if close.is_closed() {
                    return Ok(Answer::json(json!({})));
                }
                tokio::select! {
                    biased;
                    _ = close.cancelled() => {}
                    _ = guard.shutdown() => {}
                }
                Ok(Answer::json(json!({})))
            }
            // A Unix socket on this machine, read and written as `tcp.open`'s is.
            "unix.open" => {
                #[cfg(unix)]
                {
                    let (read, write) = tokio::net::UnixStream::connect(str_of(a, "path")?).await.map_err(err)?.into_split();
                    let id = self.keep(Handle::tcp(read, write));
                    Ok(Answer::json(json!({ "id": id })))
                }
                // Windows: a named pipe (`\\.\pipe\…`, a runner's: station/native/runner), its instances one connection
                // each. All taken a moment (the runner makes its next as it takes one): waited for, up to a bound.
                #[cfg(windows)]
                {
                    use tokio::net::windows::named_pipe::ClientOptions;
                    const ERROR_PIPE_BUSY: i32 = 231;
                    let path = str_of(a, "path")?;
                    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                    let pipe = loop {
                        match ClientOptions::new().open(path) {
                            Ok(pipe) => break pipe,
                            // timer: a retry after a failure (every instance busy), up to a deadline
                            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && tokio::time::Instant::now() < deadline => {
                                tokio::time::sleep(std::time::Duration::from_millis(20)).await
                            }
                            Err(e) => return Err(err(e)),
                        }
                    };
                    let (read, write) = tokio::io::split(pipe);
                    let id = self.keep(Handle::tcp(read, write));
                    Ok(Answer::json(json!({ "id": id })))
                }
                #[cfg(not(any(unix, windows)))]
                Err("no local sockets here".into())
            }
            "reset" => {
                // Requests already on the old pool keep it until they end.
                *self.http.lock().unwrap() = http_client(&self.tls, false);
                *self.http_follow.lock().unwrap() = http_client(&self.tls, true);
                *self.http_plain.lock().unwrap() = http_plain_client(&self.tls, false);
                *self.http_plain_follow.lock().unwrap() = http_plain_client(&self.tls, true);
                self.entries.lock().unwrap().clear();
                self.ca_pools.lock().unwrap().clear();
                Ok(Answer::json(json!({})))
            }
            other => Err(format!("no operation {other}")),
        }
    }
}

#[cfg(test)]
mod tests {

    #[tokio::test]
    async fn dns_resolve_answers_literals_as_they_are_and_names_once_each() {
        assert_eq!(super::resolve_addrs(&serde_json::json!({ "host": "127.0.0.1" })).await.unwrap(), vec!["127.0.0.1"]);
        assert_eq!(super::resolve_addrs(&serde_json::json!({ "host": "[::1]" })).await.unwrap(), vec!["::1"]);
        assert_eq!(super::resolve_addrs(&serde_json::json!({ "host": "2001:db8::5" })).await.unwrap(), vec!["2001:db8::5"]);
        let local = super::resolve_addrs(&serde_json::json!({ "host": "localhost" })).await.unwrap();
        assert!(!local.is_empty() && local.iter().all(|ip| ip.parse::<std::net::IpAddr>().unwrap().is_loopback()), "{local:?}");
        let mut seen = local.clone();
        seen.dedup();
        assert_eq!(seen.len(), local.len(), "each address once");
        assert!(super::resolve_addrs(&serde_json::json!({ "host": "" })).await.is_err());
        assert!(super::resolve_addrs(&serde_json::json!({})).await.is_err());
    }
    use super::*;

    /// A told connection whose other side is gone before its shutdown (ENOTCONN on macOS) told it; any other failure
    /// of the shutdown is still said.
    #[test]
    fn a_shutdown_after_the_other_side_closed_is_no_failure() {
        use std::io::{Error, ErrorKind};
        assert_eq!(shut(Ok(())), Ok(()));
        assert_eq!(shut(Err(Error::from(ErrorKind::NotConnected))), Ok(()));
        #[cfg(unix)]
        assert_eq!(shut(Err(Error::from_raw_os_error(libc::ENOTCONN))), Ok(()));
        assert!(shut(Err(Error::from(ErrorKind::BrokenPipe))).is_err());
    }

    /// The Unix socket's other side reads what it waits for and closes at once (as the station's Node does): what was
    /// said reached it, and `tell_unix` says no failure, however the shutdown raced the close.
    #[cfg(unix)]
    #[tokio::test]
    async fn telling_a_socket_that_closes_at_once_is_no_failure() {
        let dir = std::env::temp_dir().join(format!("tell-unix-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("s.sock");
        let _ = std::fs::remove_file(&path);
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let reader = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = [0u8; 25];
            socket.read_exact(&mut head).await.unwrap();
            drop(socket);
            head
        });
        let bytes = [7u8; 25];
        assert_eq!(tell_unix(path.to_str().unwrap(), &bytes).await, Ok(()));
        assert_eq!(reader.await.unwrap(), bytes);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn listen_unix_rejects_too_long_or_nul_paths() {
        let too_long = "a".repeat(256);
        assert!(listen_unix(&too_long, UNIX_LISTEN_BACKLOG, None).is_err());
        assert!(listen_unix("/tmp/bad\0path.sock", UNIX_LISTEN_BACKLOG, None).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_listener_accept_raises_send_buffer() {
        use std::future::Future;
        use std::pin::pin;
        use std::task::{Context, Poll, Waker};

        let dir = std::env::temp_dir().join(format!("sf-unix-buf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.sock");
        let listener = Listener::Unix(listen_unix(path.to_str().unwrap(), UNIX_LISTEN_BACKLOG, Some(0o600)).unwrap());
        let path_client = path.clone();
        let client_task = tokio::spawn(async move { tokio::net::UnixStream::connect(&path_client).await.unwrap() });
        let (handle, _) = listener.accept().await.unwrap();
        let mut client = client_task.await.unwrap();
        let Handle::Tcp { write, .. } = handle else { panic!("expected Handle::Tcp") };

        let payload = vec![0x5Au8; 65_536];
        let mut w = write.lock().await;
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        let polled = pin!(w.write_all(&payload)).poll(&mut cx);
        assert!(matches!(polled, Poll::Ready(Ok(()))), "accepted AF_UNIX send buffer must fit 64 KiB without blocking, got: {polled:?}");
        drop(w);

        let mut got = vec![0u8; payload.len()];
        client.read_exact(&mut got).await.unwrap();
        assert_eq!(got, payload);
        drop(client);
        drop(listener);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn listen_named_pipe_accepts_multiple_clients_and_rejects_bad_paths() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        assert!(listen_named_pipe(r"C:\Temp\agent.sock").is_err());
        assert!(listen_named_pipe(r"\\.\pipe\").is_err());
        assert!(listen_named_pipe("\\\\.\\pipe\\bad\0name").is_err());

        let path = format!(r"\\.\pipe\sf-test-{}", std::process::id());
        let server = listen_named_pipe(&path).expect("create named pipe");
        let listener = Arc::new(Listener::NamedPipe {
            path: path.clone(),
            next: tokio::sync::Mutex::new(Some(server)),
        });

        for payload in [b"hello".as_slice(), b"world".as_slice()] {
            let l = listener.clone();
            let accept_task = tokio::spawn(async move {
                let (handle, peer) = l.accept().await.expect("accept");
                assert_eq!(peer, "");
                let Handle::Tcp { read, write, .. } = handle else { panic!("expected tcp handle") };
                let mut buf = vec![0u8; 5];
                read.lock().await.read_exact(&mut buf).await.expect("read");
                write.lock().await.write_all(&buf).await.expect("write");
                write.lock().await.shutdown().await.expect("shutdown");
                buf
            });
            let mut client = tokio::net::windows::named_pipe::ClientOptions::new()
                .open(&path)
                .expect("open client");
            client.write_all(payload).await.expect("client write");
            let mut echoed = vec![0u8; payload.len()];
            client.read_exact(&mut echoed).await.expect("client read");
            assert_eq!(echoed, payload);
            assert_eq!(accept_task.await.expect("join"), payload);
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn named_pipe_listener_serves_windows_ssh_add_sign_verify() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let ssh_add = std::path::Path::new(r"C:\Windows\System32\OpenSSH\ssh-add.exe");
        if !ssh_add.is_file() {
            return;
        }

        let seed = [0x42u8; 32];
        let mut pub_bytes = [0u8; 32];
        libcrux_ed25519::secret_to_public(&mut pub_bytes, &seed);
        let ssh_str = |s: &[u8]| {
            let mut out = Vec::with_capacity(4 + s.len());
            out.extend_from_slice(&(s.len() as u32).to_be_bytes());
            out.extend_from_slice(s);
            out
        };
        let mut blob = Vec::new();
        blob.extend_from_slice(&ssh_str(b"ssh-ed25519"));
        blob.extend_from_slice(&ssh_str(&pub_bytes));

        let path = format!(r"\\.\pipe\sf-ssh-shell-test-{}", std::process::id());
        let server = listen_named_pipe(&path).expect("create named pipe");
        let listener = Arc::new(Listener::NamedPipe {
            path: path.clone(),
            next: tokio::sync::Mutex::new(Some(server)),
        });

        let (done_tx, mut done_rx) = tokio::sync::oneshot::channel::<()>();
        let l = listener.clone();
        let blob_srv = blob.clone();
        let serve_task = tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = &mut done_rx => break,
                    res = l.accept() => res,
                };
                let Ok((handle, _)) = accepted else { break };
                let Handle::Tcp { read, write, .. } = handle else { continue };
                let blob_c = blob_srv.clone();
                tokio::spawn(async move {
                    let mut r = read.lock().await;
                    let mut w = write.lock().await;
                    let mut hdr = [0u8; 4];
                    while r.read_exact(&mut hdr).await.is_ok() {
                        let n = u32::from_be_bytes(hdr) as usize;
                        if n == 0 || n > 256 * 1024 {
                            break;
                        }
                        let mut msg = vec![0u8; n];
                        if r.read_exact(&mut msg).await.is_err() {
                            break;
                        }
                        let reply = match msg[0] {
                            11 => {
                                // SSH_AGENTC_REQUEST_IDENTITIES -> SSH_AGENT_IDENTITIES_ANSWER (12)
                                let mut out = vec![12u8];
                                out.extend_from_slice(&1u32.to_be_bytes());
                                out.extend_from_slice(&ssh_str(&blob_c));
                                out.extend_from_slice(&ssh_str(b"shell@test"));
                                out
                            }
                            13 => {
                                // SSH_AGENTC_SIGN_REQUEST -> SSH_AGENT_SIGN_RESPONSE (14)
                                let mut off = 1usize;
                                let read_str = |b: &[u8], o: &mut usize| -> Option<Vec<u8>> {
                                    if *o + 4 > b.len() { return None; }
                                    let len = u32::from_be_bytes(b[*o..*o + 4].try_into().ok()?) as usize;
                                    *o += 4;
                                    if *o + len > b.len() { return None; }
                                    let slice = b[*o..*o + len].to_vec();
                                    *o += len;
                                    Some(slice)
                                };
                                let req_blob = read_str(&msg, &mut off);
                                let data = read_str(&msg, &mut off);
                                if req_blob.as_deref() == Some(blob_c.as_slice()) {
                                    if let Some(data) = data {
                                        let sig = libcrux_ed25519::sign(&data, &seed).expect("ed25519 sign");
                                        let mut sig_blob = Vec::new();
                                        sig_blob.extend_from_slice(&ssh_str(b"ssh-ed25519"));
                                        sig_blob.extend_from_slice(&ssh_str(&sig));
                                        let mut out = vec![14u8];
                                        out.extend_from_slice(&ssh_str(&sig_blob));
                                        out
                                    } else {
                                        vec![5u8]
                                    }
                                } else {
                                    vec![5u8]
                                }
                            }
                            _ => vec![5u8],
                        };
                        let mut frame = Vec::with_capacity(4 + reply.len());
                        frame.extend_from_slice(&(reply.len() as u32).to_be_bytes());
                        frame.extend_from_slice(&reply);
                        if w.write_all(&frame).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let list_out = tokio::process::Command::new(ssh_add)
            .arg("-L")
            .env("SSH_AUTH_SOCK", &path)
            .output()
            .await
            .expect("run ssh-add -L");
        assert!(
            list_out.status.success(),
            "ssh-add -L failed: {}",
            String::from_utf8_lossy(&list_out.stderr)
        );
        let pub_line = String::from_utf8_lossy(&list_out.stdout).to_string();
        assert!(pub_line.starts_with("ssh-ed25519 "), "unexpected ssh-add -L output: {pub_line}");

        let pub_path = std::env::temp_dir().join(format!("sf-shell-test-{}.pub", std::process::id()));
        std::fs::write(&pub_path, &pub_line).expect("write pubkey");
        let test_out = tokio::process::Command::new(ssh_add)
            .arg("-T")
            .arg(&pub_path)
            .env("SSH_AUTH_SOCK", &path)
            .output()
            .await
            .expect("run ssh-add -T");
        let _ = std::fs::remove_file(&pub_path);
        let _ = done_tx.send(());
        let _ = serve_task.await;
        assert!(
            test_out.status.success(),
            "ssh-add -T failed: stdout={} stderr={}",
            String::from_utf8_lossy(&test_out.stdout),
            String::from_utf8_lossy(&test_out.stderr)
        );
    }

    #[test]
    fn custom_ca_pem_and_proxy_client_build_succeeds() {
        use rustls::pki_types::{CertificateDer, pem::PemObject};
        const TEST_CA_PEM: &str = "\
-----BEGIN CERTIFICATE-----
MIIBjjCCATOgAwIBAgIUYHYbOqqZy+eYaN4rkS9jP4ZVUSAwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRc3RpbGxmYWlsLXRlc3QtY2EwHhcNMjYxMTIxMDcxNDI5WhcN
MzYxMTE4MDcxNDI5WjAcMRowGAYDVQQDDBFzdGlsbGZhaWwtdGVzdC1jYTBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABBHI57/Y6OgmY0jrusLuT9YsWur9nhLWy3MC
yYt4aLNl+r2RcaD82cn6it76323wjsp0AAif/Z8e4TdGQXzFohCjUzBRMB0GA1Ud
DgQWBBSZ97ne31/pRCtnnorzMIezJVw1UDAfBgNVHSMEGDAWgBSZ97ne31/pRCtn
norzMIezJVw1UDAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0kAMEYCIQCD
dGDcGBkuuoBMO1MRy/K1ejVmX4CeIcQLmX1ri75nigIhAOljuAdmxyT6pTXrMsse
VuGw5P1LAmsKR9BKtrU6UfbY
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
not-valid-base64!!!
-----END CERTIFICATE-----
";
        let base_len = webpki_roots::TLS_SERVER_ROOTS.len();
        let mut roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        for item in CertificateDer::pem_slice_iter(TEST_CA_PEM.as_bytes()) {
            if let Ok(cert) = item {
                let _ = roots.add(cert);
            }
        }
        assert_eq!(roots.len(), base_len + 1);

        let default_tls = tls::tls_config();
        assert!(custom_http_client(&default_tls, false, Some("http://user:pass@127.0.0.1:8080"), Some(TEST_CA_PEM), None, None, None).is_ok());
        assert!(custom_http_client(&default_tls, true, None, Some(TEST_CA_PEM), None, None, None).is_ok());
    }

    async fn read_one_http_request(stream: &mut (impl tokio::io::AsyncRead + Unpin)) -> bool {
        let mut buf = Vec::with_capacity(512);
        let mut tmp = [0u8; 1024];
        let header_end = loop {
            match stream.read(&mut tmp).await {
                Ok(0) | Err(_) => return false,
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                }
            }
        };
        let headers = String::from_utf8_lossy(&buf[..header_end]);
        let content_len = headers
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.trim().eq_ignore_ascii_case("content-length").then(|| v.trim().parse::<usize>().ok())?
            })
            .unwrap_or(0);
        let mut have = buf.len() - header_end;
        while have < content_len {
            match stream.read(&mut tmp).await {
                Ok(0) | Err(_) => return false,
                Ok(n) => have += n,
            }
        }
        true
    }

    async fn spawn_keepalive_post_server(close_after_ms: Option<u64>) -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local_addr");
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_bg = accepts.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break };
                accepts_bg.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    loop {
                        let read_ok = match close_after_ms {
                            Some(ms) => match tokio::time::timeout(std::time::Duration::from_millis(ms), read_one_http_request(&mut stream)).await {
                                Ok(ok) => ok,
                                Err(_) => break,
                            },
                            None => read_one_http_request(&mut stream).await,
                        };
                        if !read_ok {
                            break;
                        }
                        if stream
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok")
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                });
            }
        });
        (format!("http://{addr}/api/chat.postMessage"), accepts, task)
    }

    #[test]
    fn http_plain_pool_idle_timeout_is_below_node_default() {
        assert!(HTTP_PLAIN_POOL_IDLE_TIMEOUT < std::time::Duration::from_secs(5));
    }

    #[tokio::test]
    async fn http_client_with_idle_reuses_then_evicts_expired_connection() {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let (url, accepts, server) = spawn_keepalive_post_server(None).await;
        let client = http_client_with_idle(&tls::tls_config(), false, std::time::Duration::from_millis(50));

        let r1 = client.post(&url).body("{}").send().await.expect("post 1");
        assert_eq!(r1.status().as_u16(), 200);
        assert_eq!(r1.bytes().await.expect("body 1").as_ref(), b"ok");
        assert_eq!(accepts.load(Ordering::SeqCst), 1);

        let r2 = client.post(&url).body("{}").send().await.expect("post 2");
        assert_eq!(r2.status().as_u16(), 200);
        assert_eq!(r2.bytes().await.expect("body 2").as_ref(), b"ok");
        assert_eq!(accepts.load(Ordering::SeqCst), 1, "consecutive POSTs within idle timeout reuse connection");

        // timer: wait past the 50 ms pool idle timeout while server keeps connection 1 open
        tokio::time::sleep(std::time::Duration::from_millis(90)).await;

        let r3 = client.post(&url).body("{}").send().await.expect("post 3");
        assert_eq!(r3.status().as_u16(), 200);
        assert_eq!(r3.bytes().await.expect("body 3").as_ref(), b"ok");
        assert_eq!(accepts.load(Ordering::SeqCst), 2, "expired idle connection is dropped and replaced");
        server.abort();
    }

    #[tokio::test]
    async fn http_client_with_idle_succeeds_after_server_silent_close() {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let (url, accepts, server) = spawn_keepalive_post_server(Some(60)).await;
        let client = http_client_with_idle(&tls::tls_config(), false, std::time::Duration::from_millis(50));

        let r1 = client.post(&url).body("{}").send().await.expect("post 1");
        assert_eq!(r1.status().as_u16(), 200);
        assert_eq!(r1.bytes().await.expect("body 1").as_ref(), b"ok");
        assert_eq!(accepts.load(Ordering::SeqCst), 1);

        // timer: let client expire the idle connection before the server closes it silently at 60 ms
        tokio::time::sleep(std::time::Duration::from_millis(90)).await;

        let r2 = client.post(&url).body("{}").send().await.expect("post 2");
        assert_eq!(r2.status().as_u16(), 200);
        assert_eq!(r2.bytes().await.expect("body 2").as_ref(), b"ok");
        assert_eq!(accepts.load(Ordering::SeqCst), 2);
        server.abort();
    }

    /// As `spawn_keepalive_post_server`, over TLS with a certificate `CA_PEM` signed. Its port, and how many handshakes
    /// it finished.
    async fn spawn_keepalive_tls_server() -> (u16, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
        let config = tls::server_tls_config(tls::test_certs::LEAF_PEM, tls::test_certs::LEAF_PKCS8_KEY, Some(&["http/1.1".into()])).expect("server config");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("local_addr").port();
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_bg = accepts.clone();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (acceptor, accepts) = (acceptor.clone(), accepts_bg.clone());
                tokio::spawn(async move {
                    let Ok(mut stream) = acceptor.accept(stream).await else { return };
                    accepts.fetch_add(1, Ordering::SeqCst);
                    while read_one_http_request(&mut stream).await {
                        let ok = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok";
                        if stream.write_all(ok).await.is_err() || stream.flush().await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        (port, accepts, task)
    }

    /// A shell of its own for `test`, its directory named `name`.
    fn with_shell<F: Future<Output = ()>>(name: &str, test: impl FnOnce(Arc<Inner>) -> F) {
        extern "C" fn noop_complete(_: *mut std::ffi::c_void, _: u64, _: *const u8, _: usize, _: *const u8, _: usize, _: *const u8, _: usize, _: u8) {}
        let dir = std::env::temp_dir().join(format!("sf-shell-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let shell = crate::Shell::start(dir.clone(), noop_complete, std::ptr::null_mut()).expect("shell start");
        shell.runtime.block_on(test(shell.inner.clone()));
        drop(shell);
        let _ = std::fs::remove_dir_all(&dir);
    }

    async fn post(inner: &Inner, args: Value) -> Result<(), String> {
        let answer = inner.request(&args, Some(b"{}".to_vec()))?.send().await.map_err(err)?;
        assert_eq!(answer.bytes().await.map_err(err)?.as_ref(), b"ok");
        Ok(())
    }

    /// Posts `args` 20 times in turn. The pool gets a connection back a little after its answer ends, so a request that comes
    /// before that opens another one: a kept pool opens fewer than 20, not always one. A client made for each opens 20.
    async fn post_in_turn(inner: &Inner, args: &Value, opened: &AtomicUsize) {
        let before = opened.load(Ordering::SeqCst);
        for _ in 0..20 {
            post(inner, args.clone()).await.expect("send");
        }
        let opened = opened.load(Ordering::SeqCst) - before;
        assert!((1..20).contains(&opened), "{opened} connections for 20 requests in turn");
    }

    #[test]
    fn requests_with_the_same_extra_certificates_share_a_tls_connection() {
        with_shell("ca-pool-tls", |inner| async move {
            let ca = tls::test_certs::CA_PEM;
            let (port, accepts, server) = spawn_keepalive_tls_server().await;
            let url = format!("https://localhost:{port}/");
            post_in_turn(&inner, &json!({ "method": "POST", "url": url, "caPem": ca }), &accepts).await;
            post(&inner, json!({ "method": "POST", "url": url, "caPem": "other" })).await.expect_err("not by another text's pool");
            post(&inner, json!({ "method": "POST", "url": url })).await.expect_err("nor by the pools without extra certificates");

            // cloud.test is a name only its entry reaches.
            let named = json!({ "method": "POST", "url": "https://cloud.test/", "caPem": ca, "entry": { "host": "127.0.0.1", "port": port } });
            post_in_turn(&inner, &named, &accepts).await;
            assert_eq!(inner.ca_pools.lock().unwrap().len(), 3, "a pool of its own for the entry");

            let bound = json!({ "method": "POST", "url": format!("https://127.0.0.1:{port}/"), "caPem": ca, "localAddr": "127.0.0.1" });
            post(&inner, bound).await.expect("from a bound address");
            let proxied = json!({ "method": "POST", "url": url, "caPem": ca, "proxy": "http://127.0.0.1:1" });
            post(&inner, proxied).await.expect_err("through its proxy, which is not there");
            assert_eq!(inner.ca_pools.lock().unwrap().len(), 3, "neither is kept");
            server.abort();
        });
    }

    #[test]
    fn extra_certificates_pools_are_apart_and_bounded() {
        with_shell("ca-pool", |inner| async move {
            let (url, accepts, server) = spawn_keepalive_post_server(None).await;
            let args = |ca: &str, redirect: &str| json!({ "method": "POST", "url": url, "redirect": redirect, "caPem": ca });
            // How many pools there are, and whether "one" has the one used last.
            let send = async |ca: &str, redirect: &str| {
                post(&inner, args(ca, redirect)).await.expect("send");
                let pools = inner.ca_pools.lock().unwrap();
                (pools.len(), pools.last().is_some_and(|(k, _)| k.pem == <[u8; 32]>::from(Sha256::digest("one"))))
            };
            post_in_turn(&inner, &args("one", "manual"), &accepts).await;
            assert_eq!(send("one", "manual").await, (1, true));
            assert_eq!(send("two", "manual").await, (2, false), "other certificates, another pool");
            assert_eq!(send("one", "follow").await, (3, true), "one that follows redirects, another pool");
            assert_eq!(send("one", "manual").await, (3, true), "the first pool is still kept");
            inner.run("reset", json!({}), None).await.expect("reset");
            assert_eq!(send("one", "manual").await, (1, true), "a reset lets go of them");
            for i in 1..=CA_POOLS_MOST * 2 {
                let most = (i + 1).min(CA_POOLS_MOST);
                assert_eq!(send(&i.to_string(), "manual").await, (most, false), "never more than the most");
                assert_eq!(send("one", "manual").await, (most, true), "the one in use is never let go");
            }
            server.abort();
        });
    }

    #[test]
    fn shell_routes_plain_http_to_idle_pool_and_resets_it() {
        extern "C" fn noop_complete(_: *mut std::ffi::c_void, _: u64, _: *const u8, _: usize, _: *const u8, _: usize, _: *const u8, _: usize, _: u8) {}
        let dir = std::env::temp_dir().join(format!("sf-shell-http-plain-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let shell = crate::Shell::start(dir.clone(), noop_complete, std::ptr::null_mut()).expect("shell start");
        shell.runtime.block_on(async {
            let (url, accepts, server) = spawn_keepalive_post_server(None).await;
            let upper_url = url.replacen("http://", "HTTP://", 1);
            *shell.inner.http_plain.lock().unwrap() = http_client_with_idle(&shell.inner.tls, false, std::time::Duration::from_millis(50));
            *shell.inner.http_plain_follow.lock().unwrap() = http_client_with_idle(&shell.inner.tls, true, std::time::Duration::from_millis(50));

            let send = |u: &str, follow: bool| {
                let args = if follow {
                    json!({ "method": "POST", "url": u, "redirect": "follow" })
                } else {
                    json!({ "method": "POST", "url": u })
                };
                let req = shell.inner.request(&args, Some(b"{}".to_vec())).expect("build request");
                async move {
                    let resp = req.send().await.expect("send");
                    assert_eq!(resp.status().as_u16(), 200);
                    assert_eq!(resp.bytes().await.expect("bytes").as_ref(), b"ok");
                }
            };

            send(&url, false).await;
            assert_eq!(accepts.load(Ordering::SeqCst), 1);
            // timer: exceed the 50 ms test pool idle timeout to verify `http_plain` routing
            tokio::time::sleep(std::time::Duration::from_millis(90)).await;
            send(&url, false).await;
            assert_eq!(accepts.load(Ordering::SeqCst), 2, "http:// uses http_plain pool");

            send(&upper_url, true).await;
            assert_eq!(accepts.load(Ordering::SeqCst), 3);
            // timer: exceed the 50 ms test pool idle timeout to verify `http_plain_follow` routing
            tokio::time::sleep(std::time::Duration::from_millis(90)).await;
            send(&upper_url, true).await;
            assert_eq!(accepts.load(Ordering::SeqCst), 4, "HTTP:// with redirect:follow uses http_plain_follow pool");

            // Non-ASCII character straddling byte index 7 must not panic.
            let _ = shell.inner.request(&json!({ "method": "POST", "url": "abé://example.invalid" }), None);

            shell.inner.run("reset", json!({}), None).await.expect("reset");

            send(&url, false).await;
            assert_eq!(accepts.load(Ordering::SeqCst), 5);
            // timer: verify reset restored the 3 s http_plain pool (90 ms idle reuses connection)
            tokio::time::sleep(std::time::Duration::from_millis(90)).await;
            send(&url, false).await;
            assert_eq!(accepts.load(Ordering::SeqCst), 5, "reset replaced http_plain pool");

            send(&url, true).await;
            assert_eq!(accepts.load(Ordering::SeqCst), 6);
            // timer: verify reset restored the 3 s http_plain_follow pool (90 ms idle reuses connection)
            tokio::time::sleep(std::time::Duration::from_millis(90)).await;
            send(&url, true).await;
            assert_eq!(accepts.load(Ordering::SeqCst), 6, "reset replaced http_plain_follow pool");

            server.abort();
        });
        drop(shell);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
