use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, Mutex as StdMutex};

use futures::SinkExt;
use iroh::endpoint::presets::Minimal;
use iroh::{Endpoint, RelayMode, SecretKey};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;

use crate::iroh_ops::{DhtSwitch, Kept, MakeDht, SwitchedDht, endpoint_addr};
use crate::istream::{PIPE_END, PIPE_FAILED};
use crate::{Handle, Shell, counted, stats_json};

/// The answers of every test's shells, each told by its test (the shell's `ctx`, the test's thread's tag) and its id:
/// ids alike in tests run at once were taken by either (94_001, a dial's test's and a listening socket's, 2026-11-12).
static ANSWERS: StdMutex<Vec<(usize, u64, String, String, Option<Vec<u8>>)>> = StdMutex::new(Vec::new());
static ANSWERED: Condvar = Condvar::new();
static TAGS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
thread_local! {
    static TAG: usize = TAGS.fetch_add(1, Ordering::Relaxed);
}

/// What a shell started on this test's thread is given to say whose its answers are.
fn ctx() -> *mut c_void {
    TAG.with(|t| *t as *mut c_void)
}

extern "C" fn complete(ctx: *mut c_void, id: u64, json: *const u8, jl: usize, e: *const u8, el: usize, b: *const u8, bl: usize, has: u8) {
    let s = |p: *const u8, l: usize| if l == 0 { String::new() } else { String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(p, l) }).into_owned() };
    let bytes = (has != 0).then(|| if bl == 0 { Vec::new() } else { unsafe { std::slice::from_raw_parts(b, bl) }.to_vec() });
    ANSWERS.lock().unwrap().push((ctx as usize, id, s(json, jl), s(e, el), bytes));
    ANSWERED.notify_all();
}

/// A directory of its own under the system's temporary one, removed when dropped (after the shell started in it,
/// made after it). Not tempfile's: a dev-dependency gives the tests' build other features of the crates below it, so
/// that build compiled iroh and the rest a second time (the Windows shell's prebuild, 2026-10-23).
struct TempDir(PathBuf);
impl TempDir {
    fn new() -> Self {
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("stillfail-shell-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The answer to `id`, once it comes (however long that takes).
fn answer(id: u64) -> (String, String, Option<Vec<u8>>) {
    let tag = TAG.with(|t| *t);
    let mut answers = ANSWERS.lock().unwrap();
    loop {
        if let Some(i) = answers.iter().position(|a| a.0 == tag && a.1 == id) {
            let (_, _, j, e, b) = answers.remove(i);
            return (j, e, b);
        }
        answers = ANSWERED.wait(answers).unwrap();
    }
}

/// A named pipe (a runner's on Windows, station/native/runner) opened as `unix.open`, read and written as a socket:
/// what one side wrote is read by the other, and the server's closing is the client's end.
#[cfg(windows)]
#[test]
fn opens_a_named_pipe_as_a_socket() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::ServerOptions;
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().join("shell"), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value, bytes: Option<Vec<u8>>| {
        shell.call(id, op.into(), a.to_string().as_bytes(), bytes);
        let (json, error, bytes) = answer(id);
        assert_eq!(error, "", "{op}");
        (serde_json::from_str::<Value>(&json).unwrap(), bytes)
    };
    let path = format!(r"\\.\pipe\stillfail-shell-test-{}", std::process::id());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let server = rt.block_on(async { ServerOptions::new().first_pipe_instance(true).create(&path).unwrap() });
    let served = std::thread::spawn(move || {
        rt.block_on(async move {
            let mut server = server;
            server.connect().await.unwrap();
            let mut got = [0u8; 4];
            server.read_exact(&mut got).await.unwrap();
            assert_eq!(&got, b"ping");
            server.write_all(b"pong").await.unwrap();
            server.flush().await.unwrap();
            // (read up to what the client sends last, then closed: the client reads its end)
            let mut last = [0u8; 5];
            server.read_exact(&mut last).await.unwrap();
            assert_eq!(&last, b"leave");
            server.disconnect().unwrap();
        })
    });
    let (opened, _) = call(97_001, "unix.open", json!({ "path": path }), None);
    let conn = opened["id"].as_u64().unwrap();
    call(97_002, "tcp.write", json!({ "id": conn }), Some(b"ping".to_vec()));
    let (_, got) = call(97_003, "tcp.read", json!({ "id": conn }), None);
    assert_eq!(got.unwrap(), b"pong");
    call(97_004, "tcp.write", json!({ "id": conn }), Some(b"leave".to_vec()));
    let (end, _) = call(97_005, "tcp.read", json!({ "id": conn }), None);
    assert_eq!(end, json!({ "end": true }));
    call(97_006, "tcp.close", json!({ "id": conn }), None);
    served.join().unwrap();
}

#[test]
fn serves_a_listening_socket_bound_here_handed_down_or_unix() {
    use std::io::{Read, Write};
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().join("shell"), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value, bytes: Option<Vec<u8>>| {
        shell.call(id, op.into(), a.to_string().as_bytes(), bytes);
        let (json, error, bytes) = answer(id);
        assert_eq!(error, "", "{op}");
        (serde_json::from_str::<Value>(&json).unwrap(), bytes)
    };
    // Each socket: a connection taken, what it sent read, an answer written, the end said.
    let serve = |base: u64, listener: u64, connect: &dyn Fn() -> Box<dyn ReadWrite>| {
        let mut client = connect();
        client.write_all(b"ping").unwrap();
        let (accepted, _) = call(base, "tcp.accept", json!({ "id": listener }), None);
        let conn = accepted["id"].as_u64().unwrap();
        let (_, got) = call(base + 1, "tcp.read", json!({ "id": conn }), None);
        assert_eq!(got.unwrap(), b"ping");
        call(base + 2, "tcp.write", json!({ "id": conn }), Some(b"pong".to_vec()));
        call(base + 3, "tcp.end", json!({ "id": conn }), None);
        let mut back = Vec::new();
        client.read_to_end(&mut back).unwrap();
        assert_eq!(back, b"pong");
    };
    // bound here, on 127.0.0.1, its port said
    let (bound, _) = call(96_001, "tcp.listen", json!({ "port": 0 }), None);
    let port = bound["port"].as_u64().unwrap() as u16;
    serve(96_010, bound["id"].as_u64().unwrap(), &|| Box::new(std::net::TcpStream::connect(("127.0.0.1", port)).unwrap()));
    #[cfg(unix)]
    {
        use std::os::fd::IntoRawFd;
        // one a launcher bound and handed down by its descriptor
        let launcher = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = launcher.local_addr().unwrap().port();
        let (handed, _) = call(96_020, "tcp.listen", json!({ "fd": launcher.into_raw_fd() }), None);
        assert_eq!(handed["port"].as_u64().unwrap() as u16, port);
        serve(96_030, handed["id"].as_u64().unwrap(), &|| Box::new(std::net::TcpStream::connect(("127.0.0.1", port)).unwrap()));
        // a Unix socket, by its path (one left there before replaced)
        let path = dir.path().join("front.sock");
        std::fs::write(&path, "left").unwrap();
        let (unix, _) = call(96_040, "unix.listen", json!({ "path": path.display().to_string() }), None);
        let p = path.clone();
        serve(96_050, unix["id"].as_u64().unwrap(), &move || Box::new(std::os::unix::net::UnixStream::connect(&p).unwrap()));
    }
}

#[test]
fn pipes_two_sockets_into_each_other() {
    use std::io::{Read, Write};
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().join("shell"), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value| {
        shell.call(id, op.into(), a.to_string().as_bytes(), None);
        let (json, error, _) = answer(id);
        assert_eq!(error, "", "{op}");
        serde_json::from_str::<Value>(&json).unwrap()
    };
    let front = call(95_001, "tcp.listen", json!({ "port": 0 }));
    let target = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = std::net::TcpStream::connect(("127.0.0.1", front["port"].as_u64().unwrap() as u16)).unwrap();
    let accepted = call(95_002, "tcp.accept", json!({ "id": front["id"] }));
    let opened = call(95_003, "tcp.open", json!({ "port": target.local_addr().unwrap().port() }));
    let (mut server, _) = target.accept().unwrap();
    shell.call(95_004, "tcp.pipe".into(), json!({ "ids": [accepted["id"], opened["id"]] }).to_string().as_bytes(), None);
    client.write_all(b"hello").unwrap();
    client.shutdown(std::net::Shutdown::Write).unwrap();
    let mut got = Vec::new();
    server.read_to_end(&mut got).unwrap();
    assert_eq!(got, b"hello", "carried there, and its end");
    server.write_all(b"back").unwrap();
    drop(server);
    let mut back = Vec::new();
    client.read_to_end(&mut back).unwrap();
    assert_eq!(back, b"back", "carried back, and its end");
    let (json, error, _) = answer(95_004);
    assert_eq!(error, "");
    assert_eq!(serde_json::from_str::<Value>(&json).unwrap(), json!({ "there": 5, "back": 4 }));
    // the sockets are the pipe's now: not the shell's to read
    shell.call(95_005, "tcp.read".into(), json!({ "id": accepted["id"] }).to_string().as_bytes(), None);
    assert_ne!(answer(95_005).1, "");
}

trait ReadWrite: std::io::Read + std::io::Write {}
impl<T: std::io::Read + std::io::Write> ReadWrite for T {}

#[test]
fn cancelling_a_fetch_closes_the_socket_while_headers_or_body_are_stalled() {
    for (id, body) in [(93_001, false), (93_002, true)] {
        let dir = TempDir::new();
        let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
        let (listener, addr) = shell.runtime.block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            (listener, addr)
        });
        let (ready, arrived) = tokio::sync::oneshot::channel();
        let closed = shell.runtime.spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await.unwrap());
            }
            if body {
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\na").await.unwrap();
            }
            ready.send(()).unwrap();
            // No more response bytes arrive. Cancelling the fetch must drop the actual HTTP exchange.
            socket.read_u8().await
        });
        shell.call(id, "fetch".into(), serde_json::to_vec(&json!({ "url": format!("http://{addr}/credential"), "method": "GET", "headers": [] })).unwrap().as_slice(), None);
        shell.runtime.block_on(arrived).unwrap();
        let cancel = || serde_json::from_slice::<Value>(&shell.call_sync("fetch.cancel", serde_json::to_vec(&json!({ "id": id })).unwrap().as_slice())).unwrap();
        assert_eq!(cancel(), json!({ "value": true }));
        assert_eq!(answer(id).1, "cancelled");
        assert!(shell.runtime.block_on(closed).unwrap().is_err());
        assert_eq!(cancel(), json!({ "value": false }));
    }
}

/// A fetch given `timeoutMs` ends with an error once its answer's head has not come by then, and one given `stallMs`
/// once its body stayed silent that long: a server that never answers holds nobody's reading for good (the station's
/// program's updates, whose deadlines the TypeScript's `AbortSignal`s were).
#[test]
fn a_fetch_ends_when_its_answer_does_not_come_in_time() {
    for (id, body) in [(93_101, false), (93_102, true)] {
        let dir = TempDir::new();
        let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
        let (listener, addr) = shell.runtime.block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            (listener, addr)
        });
        shell.runtime.spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await.unwrap());
            }
            if body {
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\na").await.unwrap();
            }
            // Nothing more comes, and the socket stays open.
            let _ = socket.read_u8().await;
        });
        let within = if body { json!({ "stallMs": 200 }) } else { json!({ "timeoutMs": 200 }) };
        let mut args = json!({ "url": format!("http://{addr}/feed"), "method": "GET", "headers": [] });
        args.as_object_mut().unwrap().extend(within.as_object().unwrap().clone());
        shell.call(id, "fetch".into(), serde_json::to_vec(&args).unwrap().as_slice(), None);
        let (_, error, _) = answer(id);
        let said = if body { "nothing more came within 200 ms" } else { "no answer within 200 ms" };
        assert_eq!(error, said);
    }
}

/// A request through a cloud entry (`entry`): its TCP goes to the entry, its Host (and TLS, where it is https) stays the
/// URL's; a WebSocket's too, with the headers it is given.
#[test]
fn a_request_and_a_websocket_go_through_a_cloud_entry() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let (listener, addr) = shell.runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        (listener, addr)
    });
    let entry = json!({ "host": "127.0.0.1", "port": addr.port() });
    let served = shell.runtime.spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(socket.read_u8().await.unwrap());
        }
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await.unwrap();
        let (socket, _) = listener.accept().await.unwrap();
        let heard = Arc::new(Mutex::new(Vec::new()));
        let kept = heard.clone();
        let mut ws = tokio_tungstenite::accept_hdr_async(socket, move |req: &tokio_tungstenite::tungstenite::handshake::server::Request, res| {
            for (k, v) in req.headers() {
                kept.lock().unwrap().push(format!("{k}: {}", v.to_str().unwrap()));
            }
            Ok(res)
        })
        .await
        .unwrap();
        ws.send(Message::text("hi")).await.unwrap();
        let heard = heard.lock().unwrap().clone();
        (String::from_utf8(request).unwrap().to_lowercase(), heard)
    });
    shell.call(95_001, "fetch".into(), serde_json::to_vec(&json!({ "url": "http://cloud.invalid/v1/me", "method": "GET", "headers": [], "entry": entry })).unwrap().as_slice(), None);
    let (head, error, body) = answer(95_001);
    assert_eq!(error, "");
    assert_eq!(serde_json::from_str::<Value>(&head).unwrap()["status"], json!(200));
    assert_eq!(body.unwrap(), b"ok");
    shell.call(95_002, "ws.open".into(), serde_json::to_vec(&json!({ "url": "ws://cloud.invalid/v1/presence", "headers": [["x-stillfail-station", "s1"]], "entry": entry })).unwrap().as_slice(), None);
    let (opened, error, _) = answer(95_002);
    assert_eq!(error, "");
    assert!(serde_json::from_str::<Value>(&opened).unwrap()["id"].is_u64());
    let (request, heard) = shell.runtime.block_on(served).unwrap();
    assert!(request.starts_with("get /v1/me http/1.1\r\n") && request.contains("host: cloud.invalid\r\n"), "{request}");
    assert!(heard.contains(&"host: cloud.invalid".to_string()) && heard.contains(&"x-stillfail-station: s1".to_string()), "{heard:?}");
    // an entry that is none is refused before anything is dialed
    shell.call(95_003, "fetch".into(), serde_json::to_vec(&json!({ "url": "http://cloud.invalid/", "method": "GET", "headers": [], "entry": { "host": "", "port": 1 } })).unwrap().as_slice(), None);
    assert_eq!(answer(95_003).1, "an entry has a host");
}

/// A request to checked addresses (`addrs`) goes to the first that takes it, at the URL's own port and under the URL's
/// Host; the next request there goes on the same connection, and one to other addresses never does. A name in place of an
/// address, or a proxy or an entry beside them, is refused with nothing dialed, and only so many pools are kept.
#[test]
fn requests_to_checked_addresses_share_a_connection() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let listener = shell.runtime.block_on(async { tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap() });
    let port = listener.local_addr().unwrap().port();
    // (each connection's requests, by the order the connections came in)
    let heard = Arc::new(Mutex::new(Vec::<(usize, String)>::new()));
    let kept = heard.clone();
    let _served = shell.runtime.spawn(async move {
        let mut n = 0;
        while let Ok((mut socket, _)) = listener.accept().await {
            n += 1;
            let kept = kept.clone();
            tokio::spawn(async move {
                loop {
                    let mut request = Vec::new();
                    while !request.ends_with(b"\r\n\r\n") {
                        let Ok(b) = socket.read_u8().await else { return };
                        request.push(b);
                    }
                    kept.lock().unwrap().push((n, String::from_utf8(request).unwrap().to_lowercase()));
                    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").await.unwrap();
                }
            });
        }
    });
    let ask = |id: u64, extra: Value| {
        let mut args = json!({ "url": format!("http://api.invalid:{port}/a"), "method": "GET", "headers": [] });
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        shell.call(id, "fetch".into(), serde_json::to_vec(&args).unwrap().as_slice(), None);
        answer(id).1
    };
    assert_eq!(ask(96_001, json!({ "addrs": ["127.0.0.1"] })), "");
    assert_eq!(ask(96_002, json!({ "addrs": ["127.0.0.1"] })), "");
    // (nothing listens on the first: the second takes it)
    assert_eq!(ask(96_003, json!({ "addrs": ["::1", "127.0.0.1"] })), "");
    {
        let heard = heard.lock().unwrap();
        assert_eq!(heard.iter().map(|(n, _)| *n).collect::<Vec<_>>(), [1, 1, 2]);
        assert!(heard[0].1.starts_with("get /a http/1.1\r\n") && heard[0].1.contains(&format!("host: api.invalid:{port}\r\n")), "{}", heard[0].1);
    }
    for bad in [json!({ "addrs": ["localhost"] }), json!({ "addrs": [] }), json!({ "addrs": "127.0.0.1" })] {
        assert_eq!(ask(96_004, bad), "addrs is a list of addresses");
    }
    for beside in [json!({ "proxy": "http://127.0.0.1:1" }), json!({ "entry": { "host": "127.0.0.1", "port": port } })] {
        let mut args = json!({ "addrs": ["127.0.0.1"] });
        args.as_object_mut().unwrap().extend(beside.as_object().unwrap().clone());
        assert_eq!(ask(96_005, args), "addrs go with no entry and no proxy");
    }
    assert_eq!(heard.lock().unwrap().len(), 3);
    for i in 0..=crate::net::WAY_POOLS_MOST {
        assert_eq!(ask(96_010 + i as u64, json!({ "addrs": vec!["127.0.0.1"; i + 2] })), "");
    }
    assert_eq!(shell.inner.entries.lock().unwrap().len(), crate::net::WAY_POOLS_MOST);
}

/// Through an HTTP proxy: `tls.connect` asks it for a tunnel by name with the user and password its URL holds, and TLS is
/// the target's own, verified for its name; requests with `proxyKept` go on in one tunnel, and others each ask one of
/// their own. A proxy that refuses is said by its status, never by its URL.
#[test]
fn sockets_and_requests_go_through_a_proxy() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let proxy = shell.runtime.block_on(async { tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap() });
    let at = proxy.local_addr().unwrap();
    let asked = Arc::new(Mutex::new(Vec::<String>::new()));
    let kept = asked.clone();
    let _served = shell.runtime.spawn(async move {
        let keys = crate::tls::test_certs::LEAF_PKCS8_KEY;
        let certs = crate::tls::test_certs::LEAF_PEM;
        while let Ok((mut socket, _)) = proxy.accept().await {
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(socket.read_u8().await.unwrap());
            }
            let head = String::from_utf8(head).unwrap();
            kept.lock().unwrap().push(head.clone());
            if head.starts_with("CONNECT refused.test:") {
                socket.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n").await.unwrap();
                continue;
            }
            // (the tunnel's far end is played here: a TLS server for cloud.test, answering every request)
            socket.write_all(b"HTTP/1.1 200 Connection established\r\nVia: test\r\n\r\n").await.unwrap();
            let config = crate::tls::server_tls_config(certs, keys, None).unwrap();
            tokio::spawn(async move {
                let Ok(mut tls) = tokio_rustls::TlsAcceptor::from(Arc::new(config)).accept(socket).await else { return };
                loop {
                    let mut request = Vec::new();
                    while !request.ends_with(b"\r\n\r\n") {
                        let Ok(b) = tls.read_u8().await else { return };
                        request.push(b);
                    }
                    tls.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").await.unwrap();
                    tls.flush().await.unwrap();
                }
            });
        }
    });
    let ca = crate::tls::test_certs::CA_PEM;
    let run = |id: u64, op: &str, a: Value| {
        shell.call(id, op.into(), a.to_string().as_bytes(), None);
        let (json, error, _) = answer(id);
        (serde_json::from_str::<Value>(&json).unwrap_or_default(), error)
    };
    let through = format!("http://ann:p%40ss@{at}");
    let (opened, error) = run(97_001, "tls.connect", json!({ "host": "cloud.test", "port": 443, "sni": "cloud.test", "caPem": ca, "proxy": through, "timeoutMs": 5000 }));
    assert_eq!(error, "");
    assert!(opened["id"].is_u64());
    {
        let asked = asked.lock().unwrap();
        // ("ann:p@ss")
        assert_eq!(asked[..], ["CONNECT cloud.test:443 HTTP/1.1\r\nHost: cloud.test:443\r\nProxy-Authorization: Basic YW5uOnBAc3M=\r\n\r\n"]);
    }
    let (_, error) = run(97_002, "tls.connect", json!({ "host": "other.test", "port": 443, "sni": "other.test", "caPem": ca, "proxy": through, "timeoutMs": 5000 }));
    assert!(error.starts_with("tls.connect: "), "the target's certificate is checked through the proxy too: {error}");
    let (_, error) = run(97_003, "tls.connect", json!({ "host": "refused.test", "port": 443, "caPem": ca, "proxy": through, "timeoutMs": 5000 }));
    assert_eq!(error, "the proxy refused the tunnel (403)");
    let (_, error) = run(97_004, "tls.connect", json!({ "host": "cloud.test", "port": 443, "proxy": format!("socks5://ann:p%40ss@{at}") }));
    assert_eq!(error, "a proxy is http:// or https://, not socks5://");
    let get = |id: u64, kept: bool, ca: Value| {
        let a = json!({ "url": "https://cloud.test/a", "method": "GET", "headers": [], "caPem": ca, "proxy": through, "proxyKept": kept });
        let (json, error) = run(id, "fetch", a);
        assert_eq!((json["status"].as_u64(), error.as_str()), (Some(200), ""));
    };
    let before = asked.lock().unwrap().len();
    get(97_005, true, json!(ca));
    get(97_006, true, json!(ca));
    assert_eq!(asked.lock().unwrap().len(), before + 1, "one tunnel for both");
    get(97_007, false, json!(ca));
    get(97_008, false, json!(ca));
    assert_eq!(asked.lock().unwrap().len(), before + 3, "a tunnel each");
}

/// A dial the core gave up (its opening ended: client/core-ts mesh.ts) is cancelled here as a fetch is: its
/// handshake dropped, which closes it (what that stops, the Initial sent again for ten minutes, the station addon's
/// `a_dial_given_up_sends_no_more` counts), and the endpoint closes at once.
#[test]
fn cancelling_a_dial_drops_its_handshake() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    // A station that never answers: a socket that takes what comes.
    let quiet = shell.runtime.block_on(tokio::net::UdpSocket::bind("127.0.0.1:0")).unwrap();
    shell.call(94_001, "iroh.bind".into(), serde_json::to_vec(&json!({ "relayUrls": [], "alpns": [] })).unwrap().as_slice(), Some(vec![3; 32]));
    let endpoint = serde_json::from_str::<Value>(&answer(94_001).0).unwrap()["id"].clone();
    let station = json!({ "id": hex::encode(SecretKey::from_bytes(&[7; 32]).public().as_bytes()), "ips": [quiet.local_addr().unwrap().to_string()] });
    shell.call(94_002, "iroh.connect".into(), serde_json::to_vec(&json!({ "id": endpoint, "addr": station })).unwrap().as_slice(), Some(b"test".to_vec()));
    // Its Initial came: the dial is under way.
    shell.runtime.block_on(quiet.recv(&mut [0u8; 2048])).unwrap();
    let cancel = || serde_json::from_slice::<Value>(&shell.call_sync("fetch.cancel", serde_json::to_vec(&json!({ "id": 94_002 })).unwrap().as_slice())).unwrap();
    assert_eq!(cancel(), json!({ "value": true }));
    assert_eq!(answer(94_002).1, "cancelled");
    assert_eq!(cancel(), json!({ "value": false }));
    shell.call(94_003, "iroh.close".into(), serde_json::to_vec(&json!({ "id": endpoint })).unwrap().as_slice(), None);
    assert_eq!(answer(94_003).1, "");
}

/// A DSCP out of range fails the bind, said, before anything is bound or marked (`mark_with_dscp`).
#[test]
fn a_dscp_out_of_range_fails_the_bind() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    for (id, dscp) in [(96_001, json!(0)), (96_002, json!(64)), (96_003, json!(-1)), (96_004, json!(4.5)), (96_005, json!("43"))] {
        shell.call(id, "iroh.bind".into(), serde_json::to_vec(&json!({ "relayUrls": [], "alpns": [], "dscp": dscp })).unwrap().as_slice(), Some(vec![3; 32]));
        let (_, error, _) = answer(id);
        assert!(error.contains("must be 1 to 63"), "{dscp}: {error}");
    }
    // Explicit null clears DSCP and succeeds on every platform (used when turning off the app's DSCP pref).
    shell.call(96_006, "iroh.bind".into(), serde_json::to_vec(&json!({ "relayUrls": [], "alpns": [], "dscp": Value::Null })).unwrap().as_slice(), Some(vec![3; 32]));
    let (bound, error, _) = answer(96_006);
    assert_eq!(error, "", "dscp: null should clear and bind cleanly");
    shell.call(96_007, "iroh.close".into(), serde_json::to_vec(&json!({ "id": serde_json::from_str::<Value>(&bound).unwrap()["id"] })).unwrap().as_slice(), None);
    assert_eq!(answer(96_007).1, "");
}

/// `backupKeepAliveMs` and `backupIdleMs` bind an endpoint together and are refused apart or malformed, never taken for off.
#[test]
fn backup_timing_is_both_or_neither() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let bind = |id: u64, keep_alive: Value, idle: Value| {
        let options = json!({ "relayUrls": [], "alpns": [], "backupKeepAliveMs": keep_alive, "backupIdleMs": idle });
        shell.call(id, "iroh.bind".into(), serde_json::to_vec(&options).unwrap().as_slice(), Some(vec![3; 32]));
        answer(id)
    };
    for (id, keep_alive, idle) in [(97_001, json!(5000), Value::Null), (97_002, Value::Null, json!(15000)), (97_003, json!(0), json!(15000)), (97_004, json!("5000"), json!(15000))] {
        let (_, error, _) = bind(id, keep_alive, idle);
        assert!(error.contains("backupKeepAliveMs"), "{id}: {error}");
    }
    for (id, keep_alive, idle) in [(97_005, json!(5000), json!(15000)), (97_006, Value::Null, Value::Null)] {
        let (bound, error, _) = bind(id, keep_alive, idle);
        assert_eq!(error, "");
        shell.call(id + 10, "iroh.close".into(), serde_json::to_vec(&json!({ "id": serde_json::from_str::<Value>(&bound).unwrap()["id"] })).unwrap().as_slice(), None);
        assert_eq!(answer(id + 10).1, "");
    }
}

#[test]
fn keeps_files_as_client_ffi_does() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    shell.call(1, "storage.set".into(), br#"{"key":"device"}"#, Some(vec![1, 2, 3]));
    assert_eq!(answer(1).1, "");
    assert!(dir.path().join("device").exists());
    // A value kept is its user's alone, whatever the process's umask (0644 by the umask of most, before): made
    // so, and one written over a file from before, or over a partial one a crash left, is made so too.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |name: &str| std::fs::metadata(dir.path().join(name)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode("device"), 0o600);
        std::fs::set_permissions(dir.path().join("device"), std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::write(dir.path().join("device.partial"), b"left").unwrap();
        std::fs::set_permissions(dir.path().join("device.partial"), std::fs::Permissions::from_mode(0o644)).unwrap();
        shell.call(1, "storage.set".into(), br#"{"key":"device"}"#, Some(vec![1, 2, 3]));
        assert_eq!(answer(1).1, "");
        assert_eq!(mode("device"), 0o600);
        assert!(!dir.path().join("device.partial").exists());
        // A partial one left that is a link to somewhere is taken away, never written through: what it led to
        // is as it was, and the value is a file of its own.
        std::fs::write(dir.path().join("elsewhere"), b"another's").unwrap();
        std::os::unix::fs::symlink(dir.path().join("elsewhere"), dir.path().join("device.partial")).unwrap();
        shell.call(1, "storage.set".into(), br#"{"key":"device"}"#, Some(vec![4, 5]));
        assert_eq!(answer(1).1, "");
        assert_eq!(std::fs::read(dir.path().join("elsewhere")).unwrap(), b"another's");
        assert_eq!(std::fs::read(dir.path().join("device")).unwrap(), vec![4, 5]);
        assert!(std::fs::symlink_metadata(dir.path().join("device")).unwrap().file_type().is_file());
        assert_eq!(mode("device"), 0o600);
        shell.call(1, "storage.set".into(), br#"{"key":"device"}"#, Some(vec![1, 2, 3]));
        assert_eq!(answer(1).1, "");
    }
    shell.call(2, "storage.get".into(), br#"{"key":"device"}"#, None);
    assert_eq!(answer(2).2, Some(vec![1, 2, 3]));
    shell.call(3, "storage.get".into(), br#"{"key":"a/b"}"#, None);
    assert_eq!(answer(3).0, r#"{"none":true}"#);
    // Where a value is kept, read there by the app itself: none while it is not.
    let path = |key: &str| -> Value { serde_json::from_slice::<Value>(&shell.call_sync("storage.path", format!(r#"{{"key":"{key}"}}"#).as_bytes())).unwrap()["value"].clone() };
    assert_eq!(path("device"), json!(dir.path().join("device").to_string_lossy()));
    assert_eq!(path("a/b"), Value::Null);
    let out = shell.call_sync("conn.remoteId", br#"{"id":999}"#);
    assert_eq!(String::from_utf8(out).unwrap(), r#"{"error":"no handle 999"}"#);
}

#[test]
fn storage_get_verifies_sha256_off_disk_thread() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let payload = b"hello verified font bytes".to_vec();
    let expected = hex::encode(aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, &payload).as_ref());

    shell.call(101, "storage.set".into(), br#"{"key":"font-test"}"#, Some(payload.clone()));
    assert_eq!(answer(101).1, "");

    // Matching sha256: verified: true with original bytes.
    let match_args = json!({ "key": "font-test", "sha256": expected }).to_string();
    shell.call(102, "storage.get".into(), match_args.as_bytes(), None);
    let (j, e, b) = answer(102);
    assert_eq!(e, "");
    assert_eq!(serde_json::from_str::<Value>(&j).unwrap(), json!({ "verified": true }));
    assert_eq!(b, Some(payload.clone()));

    // Mismatched sha256: damaged: true and no bytes.
    let wrong_args = json!({ "key": "font-test", "sha256": "0".repeat(64) }).to_string();
    shell.call(103, "storage.get".into(), wrong_args.as_bytes(), None);
    let (j, e, b) = answer(103);
    assert_eq!(e, "");
    assert_eq!(serde_json::from_str::<Value>(&j).unwrap(), json!({ "damaged": true }));
    assert_eq!(b, None);

    // Missing key: none: true and no bytes.
    let missing_args = json!({ "key": "no-such-font", "sha256": expected }).to_string();
    shell.call(104, "storage.get".into(), missing_args.as_bytes(), None);
    let (j, e, b) = answer(104);
    assert_eq!(e, "");
    assert_eq!(serde_json::from_str::<Value>(&j).unwrap(), json!({ "none": true }));
    assert_eq!(b, None);

    // Invalid sha256 parameter: falls back to plain read without `verified`.
    for (id, bad) in [
        (105, json!(expected.to_uppercase())),
        (106, json!("abcd")),
        (107, json!("g".repeat(64))),
        (108, json!(12345)),
    ] {
        let args = json!({ "key": "font-test", "sha256": bad }).to_string();
        shell.call(id, "storage.get".into(), args.as_bytes(), None);
        let (j, e, b) = answer(id);
        assert_eq!(e, "", "bad sha256 {bad}");
        assert_eq!(serde_json::from_str::<Value>(&j).unwrap(), json!({}));
        assert_eq!(b, Some(payload.clone()));
    }

    // Plain read without sha256: unchanged behavior.
    shell.call(109, "storage.get".into(), br#"{"key":"font-test"}"#, None);
    let (j, e, b) = answer(109);
    assert_eq!(e, "");
    assert_eq!(serde_json::from_str::<Value>(&j).unwrap(), json!({}));
    assert_eq!(b, Some(payload));
}

#[test]
fn takes_zstd_apart_a_piece_at_a_time() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    // A reply as a station compresses it (two frames, as a stream flushed twice sends them, and a JSON reply),
    // given in pieces cut anywhere.
    let first: Vec<u8> = (0..40_000).map(|i| format!("{{\"seq\":{i}}},")).collect::<String>().into_bytes();
    let second = b"{\"entries\":[]}".to_vec();
    let mut packed = zstd::stream::encode_all(&first[..], 3).unwrap();
    packed.extend(zstd::stream::encode_all(&second[..], 9).unwrap());
    shell.call(9001, "zstd.open".into(), b"{}", None);
    let id = serde_json::from_str::<Value>(&answer(9001).0).unwrap()["id"].as_u64().unwrap();
    let mut made = Vec::new();
    let mut call = 9002;
    let mut whole = Vec::new();
    for piece in packed.chunks(7_001) {
        shell.call(call, "zstd.push".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), Some(piece.to_vec()));
        let (json, error, bytes) = answer(call);
        assert_eq!(error, "");
        made.extend(bytes.unwrap_or_default());
        whole.push(serde_json::from_str::<Value>(&json).unwrap()["whole"] == json!(true));
        call += 1;
    }
    let mut both = first.clone();
    both.extend(&second);
    assert_eq!(made, both);
    // mid frame, not whole; at the end, whole
    assert!(!whole[0]);
    assert!(whole[whole.len() - 1]);
    shell.call(call, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
    assert_eq!(answer(call).1, "");
    // gone once closed
    shell.call(call + 1, "zstd.push".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), Some(vec![0]));
    assert_eq!(answer(call + 1).1, format!("no handle {id}"));
    // cut short: what came is given, and it is not whole
    let cut = zstd::stream::encode_all(&first[..], 3).unwrap();
    shell.call(call + 2, "zstd.open".into(), b"{}", None);
    let id = serde_json::from_str::<Value>(&answer(call + 2).0).unwrap()["id"].as_u64().unwrap();
    shell.call(call + 3, "zstd.push".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), Some(cut[..cut.len() - 1].to_vec()));
    let (json, error, bytes) = answer(call + 3);
    assert_eq!(error, "");
    assert!(first.starts_with(&bytes.unwrap_or_default()));
    assert_eq!(serde_json::from_str::<Value>(&json).unwrap()["whole"], json!(false));
    // and what is not zstd fails
    shell.call(call + 4, "zstd.open".into(), b"{}", None);
    let id = serde_json::from_str::<Value>(&answer(call + 4).0).unwrap()["id"].as_u64().unwrap();
    shell.call(call + 5, "zstd.push".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), Some(b"not zstd at all".to_vec()));
    assert_ne!(answer(call + 5).1, "");

    // zstd.stream + zstd.push with finish: true ends the frame cleanly (both multi-chunk and empty).
    shell.call(call + 6, "zstd.stream".into(), b"{\"level\":3,\"window\":20}", None);
    let sid = serde_json::from_str::<Value>(&answer(call + 6).0).unwrap()["id"].as_u64().unwrap();
    let mut streamed = Vec::new();
    for (i, piece) in [b"{\"status\":200,\"body\":1}\n".as_slice(), b"{\"status\":200,\"body\":2}\n".as_slice()].into_iter().enumerate() {
        shell.call(call + 7 + i as u64, "zstd.push".into(), format!(r#"{{"id":{sid}}}"#).as_bytes(), Some(piece.to_vec()));
        let (_, error, bytes) = answer(call + 7 + i as u64);
        assert_eq!(error, "");
        streamed.extend(bytes.unwrap_or_default());
    }
    shell.call(call + 9, "zstd.push".into(), format!(r#"{{"id":{sid},"finish":true}}"#).as_bytes(), Some(Vec::new()));
    let (_, error, tail) = answer(call + 9);
    assert_eq!(error, "");
    streamed.extend(tail.unwrap_or_default());
    shell.call(call + 10, "zstd.close".into(), format!(r#"{{"id":{sid}}}"#).as_bytes(), None);
    assert_eq!(answer(call + 10).1, "");
    let decoded = zstd::stream::decode_all(&streamed[..]).unwrap();
    assert_eq!(decoded, b"{\"status\":200,\"body\":1}\n{\"status\":200,\"body\":2}\n");

    // Empty zstd.stream finished immediately produces a valid empty zstd frame.
    shell.call(call + 11, "zstd.stream".into(), b"{\"level\":3,\"window\":20}", None);
    let esid = serde_json::from_str::<Value>(&answer(call + 11).0).unwrap()["id"].as_u64().unwrap();
    shell.call(call + 12, "zstd.push".into(), format!(r#"{{"id":{esid},"finish":true}}"#).as_bytes(), Some(Vec::new()));
    let (_, error, empty_frame) = answer(call + 12);
    assert_eq!(error, "");
    let empty_frame = empty_frame.unwrap_or_default();
    assert!(!empty_frame.is_empty());
    assert_eq!(zstd::stream::decode_all(&empty_frame[..]).unwrap(), b"");
    shell.call(call + 13, "zstd.close".into(), format!(r#"{{"id":{esid}}}"#).as_bytes(), None);
    assert_eq!(answer(call + 13).1, "");

    // The streaming decoder honors the output budget, including an exactly full frame.
    let packed = zstd::stream::encode_all(&second[..], 3).unwrap();
    for (index, most) in [second.len(), second.len() - 1].into_iter().enumerate() {
        let call = call + 14 + index as u64 * 3;
        shell.call(call, "zstd.open".into(), b"{}", None);
        let id = serde_json::from_str::<Value>(&answer(call).0).unwrap()["id"].as_u64().unwrap();
        shell.call(call + 1, "zstd.push".into(), format!(r#"{{"id":{id},"most":{most}}}"#).as_bytes(), Some(packed.clone()));
        let (json, error, bytes) = answer(call + 1);
        if most == second.len() {
            assert_eq!(error, "");
            assert_eq!(bytes.as_deref(), Some(second.as_slice()));
            assert_eq!(serde_json::from_str::<Value>(&json).unwrap()["whole"], json!(true));
        } else {
            assert_eq!(error, format!("more than {most} bytes unpacked"));
            assert!(bytes.is_none());
        }
        shell.call(call + 2, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
        assert_eq!(answer(call + 2).1, "");
    }
}

#[test]
fn unzstd_exact_128k_multiples_and_pause_and_drain() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let mut seq = 9500u64;
    let mut next_call = || {
        let c = seq;
        seq += 1;
        c
    };

    let compress_with_checksum = |raw: &[u8]| -> Vec<u8> {
        let mut enc = zstd::stream::write::Encoder::new(Vec::new(), 3).unwrap();
        enc.include_checksum(true).unwrap();
        std::io::Write::write_all(&mut enc, raw).unwrap();
        enc.finish().unwrap()
    };

    // 1. Exact 128 KiB multiples (128 KiB, 256 KiB, 4 MiB) and non-multiples (0, 128 KiB - 1, 128 KiB + 1)
    //    must all report `whole: true` once the full frame is pushed (both unbounded and with exact `most`).
    for size in [0usize, 128 * 1024 - 1, 128 * 1024, 128 * 1024 + 1, 256 * 1024, 4 * 1024 * 1024] {
        let raw: Vec<u8> = (0..size).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
        let packed = compress_with_checksum(&raw);
        for with_most in [false, true] {
            let c_open = next_call();
            shell.call(c_open, "zstd.open".into(), b"{}", None);
            let id = serde_json::from_str::<Value>(&answer(c_open).0).unwrap()["id"].as_u64().unwrap();
            let c_push = next_call();
            let args = if with_most {
                format!(r#"{{"id":{id},"most":{size}}}"#)
            } else {
                format!(r#"{{"id":{id}}}"#)
            };
            shell.call(c_push, "zstd.push".into(), args.as_bytes(), Some(packed.clone()));
            let (json, error, bytes) = answer(c_push);
            assert_eq!(error, "", "size={size} with_most={with_most}");
            assert_eq!(bytes.unwrap_or_default(), raw, "bytes mismatch for size={size}");
            let meta: Value = serde_json::from_str(&json).unwrap();
            assert_eq!(meta["whole"], json!(true), "whole must be true for size={size} with_most={with_most}");
            assert!(meta.get("more").is_none(), "more omitted when chunk is not requested");
            let c_close = next_call();
            shell.call(c_close, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
            assert_eq!(answer(c_close).1, "");
        }
    }

    // 2. High-compression-ratio 4 MiB all-zero single frame (~147 B compressed) with `chunk: 262144`:
    //    pauses after 256 KiB (`more: true`, `whole: false`), drains in bounded <= 256 KiB steps,
    //    and ends with `more: false, whole: true` and exact 4 MiB output.
    let zeros_len = 4 * 1024 * 1024;
    let zeros = vec![0u8; zeros_len];
    let zeros_packed = compress_with_checksum(&zeros);
    assert!(zeros_packed.len() < 1024, "4 MiB zeros should compress to < 1 KiB, got {}", zeros_packed.len());
    let c_open = next_call();
    shell.call(c_open, "zstd.open".into(), b"{}", None);
    let id = serde_json::from_str::<Value>(&answer(c_open).0).unwrap()["id"].as_u64().unwrap();
    let mut assembled = Vec::new();
    let mut steps = 0usize;
    let mut next_in = zeros_packed.clone();
    let mut last_whole;
    loop {
        let remaining = zeros_len - assembled.len();
        let c_push = next_call();
        shell.call(
            c_push,
            "zstd.push".into(),
            format!(r#"{{"id":{id},"most":{remaining},"chunk":262144}}"#).as_bytes(),
            Some(std::mem::take(&mut next_in)),
        );
        let (json, error, bytes) = answer(c_push);
        assert_eq!(error, "", "drain step {steps} failed");
        let piece = bytes.unwrap_or_default();
        assert!(piece.len() <= 262_144, "step {steps} exceeded chunk limit: {}", piece.len());
        let meta: Value = serde_json::from_str(&json).unwrap();
        last_whole = meta["whole"] == json!(true);
        let more = meta["more"] == json!(true);
        if steps == 0 {
            assert_eq!(piece.len(), 262_144, "first paused piece must be bounded at 256 KiB");
            assert!(more, "first piece of 4 MiB zeros must report more=true");
            assert!(!last_whole, "first piece of 4 MiB zeros must not report whole=true");
        }
        assembled.extend_from_slice(&piece);
        steps += 1;
        if !more {
            break;
        }
    }
    assert!(steps >= 16, "4 MiB in 256 KiB chunks takes at least 16 steps, got {steps}");
    assert!(last_whole, "final drained step of exact 4 MiB frame must report whole=true");
    assert_eq!(assembled, zeros);
    let c_close = next_call();
    shell.call(c_close, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
    assert_eq!(answer(c_close).1, "");

    // 3. Multi-frame pause-and-drain (frame 1 exact chunk boundary + frame 2 tail):
    //    preserves unconsumed pending input across drain calls and ends whole=true, more=false.
    let frame1 = vec![0x41u8; 4096];
    let frame2 = vec![0x42u8; 1500];
    let mut multi_packed = compress_with_checksum(&frame1);
    multi_packed.extend(compress_with_checksum(&frame2));
    let c_open = next_call();
    shell.call(c_open, "zstd.open".into(), b"{}", None);
    let id = serde_json::from_str::<Value>(&answer(c_open).0).unwrap()["id"].as_u64().unwrap();
    let mut multi_out = Vec::new();
    let mut pending_in = multi_packed;
    let mut multi_steps = 0usize;
    let mut multi_whole;
    loop {
        let c_push = next_call();
        shell.call(
            c_push,
            "zstd.push".into(),
            format!(r#"{{"id":{id},"chunk":4096}}"#).as_bytes(),
            Some(std::mem::take(&mut pending_in)),
        );
        let (json, error, bytes) = answer(c_push);
        assert_eq!(error, "");
        let piece = bytes.unwrap_or_default();
        assert!(piece.len() <= 4096);
        let meta: Value = serde_json::from_str(&json).unwrap();
        multi_whole = meta["whole"] == json!(true);
        let more = meta["more"] == json!(true);
        multi_out.extend_from_slice(&piece);
        multi_steps += 1;
        if !more {
            break;
        }
    }
    assert_eq!(multi_steps, 2, "4096 + 1500 in 4096 chunks takes 2 steps");
    assert!(multi_whole);
    let mut expected_multi = frame1;
    expected_multi.extend(frame2);
    assert_eq!(multi_out, expected_multi);
    let c_close = next_call();
    shell.call(c_close, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
    assert_eq!(answer(c_close).1, "");

    // 4. Error inputs fail-closed: chunk=0, non-u64 chunk, under-declared `most` with `chunk`,
    //    truncated checksum on exact 128 KiB frame, and invalid zstd bytes.
    let c_open = next_call();
    shell.call(c_open, "zstd.open".into(), b"{}", None);
    let id = serde_json::from_str::<Value>(&answer(c_open).0).unwrap()["id"].as_u64().unwrap();
    for bad_args in [format!(r#"{{"id":{id},"chunk":0}}"#), format!(r#"{{"id":{id},"chunk":"nope"}}"#)] {
        let c_bad = next_call();
        shell.call(c_bad, "zstd.push".into(), bad_args.as_bytes(), Some(Vec::new()));
        assert_eq!(answer(c_bad).1, "invalid zstd chunk size");
    }
    let c_over = next_call();
    shell.call(
        c_over,
        "zstd.push".into(),
        format!(r#"{{"id":{id},"most":100,"chunk":262144}}"#).as_bytes(),
        Some(zeros_packed),
    );
    assert_eq!(answer(c_over).1, "more than 100 bytes unpacked");
    let c_close = next_call();
    shell.call(c_close, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
    assert_eq!(answer(c_close).1, "");

    let raw_128k: Vec<u8> = (0..(128 * 1024)).map(|i| (i & 0xff) as u8).collect();
    let packed_128k = compress_with_checksum(&raw_128k);
    let cut_128k = packed_128k[..packed_128k.len() - 1].to_vec();
    let c_open = next_call();
    shell.call(c_open, "zstd.open".into(), b"{}", None);
    let id = serde_json::from_str::<Value>(&answer(c_open).0).unwrap()["id"].as_u64().unwrap();
    let mut cut_in = cut_128k;
    let mut cut_whole;
    loop {
        let c_push = next_call();
        shell.call(
            c_push,
            "zstd.push".into(),
            format!(r#"{{"id":{id},"chunk":65536}}"#).as_bytes(),
            Some(std::mem::take(&mut cut_in)),
        );
        let (json, error, _) = answer(c_push);
        assert_eq!(error, "");
        let meta: Value = serde_json::from_str(&json).unwrap();
        cut_whole = meta["whole"] == json!(true);
        if meta["more"] != json!(true) {
            break;
        }
    }
    assert!(!cut_whole, "128 KiB frame missing last checksum byte must report whole=false");
    let c_close = next_call();
    shell.call(c_close, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
    assert_eq!(answer(c_close).1, "");
}

#[test]
fn packs_a_syncs_pieces_checking_each_files_id() {
    use sha1::Digest;
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().join("shell"), complete, ctx()).unwrap();
    let at = |p: &str| dir.path().join(p).display().to_string();
    let blob = |b: &[u8]| {
        let mut h = sha1::Sha1::new();
        h.update(format!("blob {}\0", b.len()).as_bytes());
        h.update(b);
        hex::encode(h.finalize())
    };
    let content: Vec<u8> = (0..300_000u32).map(|i| (i * 7 % 251) as u8).collect();
    std::fs::write(at("f"), &content).unwrap();
    std::fs::write(at("empty"), b"").unwrap();
    let id_f = blob(&content);
    let call = |n: u64, op: &str, a: Value| {
        shell.call(n, op.into(), a.to_string().as_bytes(), None);
        let (json, error, _) = answer(n);
        (serde_json::from_str::<Value>(&json).unwrap_or(Value::Null), error)
    };
    let pack = call(9201, "pack.open", json!({})).0["id"].as_u64().unwrap();
    // in two calls, the file's id checked at its last piece; the empty one in the first
    let (one, e) = call(9202, "zstd.pack", json!({ "id": pack, "out": at("1.zst"), "pieces": [[at("f"), 0, 200_000, 300_000, id_f, false], [at("empty"), 0, 0, 0, blob(b""), false]] }));
    assert_eq!((one["raw"].clone(), e.as_str()), (json!(200_000), ""));
    // packed anew (a station from before, its request split): not counted twice
    let (again, _) = call(9203, "zstd.pack", json!({ "id": pack, "out": at("1.zst"), "pieces": [[at("f"), 0, 200_000, 300_000, id_f, false]] }));
    assert_eq!(again["raw"], json!(200_000));
    let (two, e) = call(9204, "zstd.pack", json!({ "id": pack, "out": at("2.zst"), "pieces": [[at("f"), 200_000, 100_000, 300_000, id_f, false]] }));
    assert_eq!((two["raw"].clone(), e.as_str()), (json!(100_000), ""));
    let mut whole = zstd::decode_all(std::fs::File::open(at("1.zst")).unwrap()).unwrap();
    whole.extend(zstd::decode_all(std::fs::File::open(at("2.zst")).unwrap()).unwrap());
    assert_eq!(whole, content);
    assert_eq!(two["packed"].as_u64().unwrap(), std::fs::metadata(at("2.zst")).unwrap().len());
    // its last piece packed again after its id was checked: as it was
    assert_eq!(call(9205, "zstd.pack", json!({ "id": pack, "out": at("2.zst"), "pieces": [[at("f"), 200_000, 100_000, 300_000, id_f, false]] })).0["raw"], json!(100_000));
    // grown since it was listed, its first bytes as they were (and an empty one written in): changed
    std::fs::write(at("g"), b"").unwrap();
    let (one, _) = call(9215, "zstd.pack", json!({ "id": pack, "out": at("g.zst"), "pieces": [[at("g"), 0, 0, 0, blob(b""), false]] }));
    assert_eq!(one["raw"], json!(0));
    std::fs::write(at("g"), b"now").unwrap();
    assert_eq!(call(9216, "zstd.pack", json!({ "id": pack, "out": at("g.zst"), "pieces": [[at("g"), 0, 0, 0, blob(b""), false]] })).0, json!({ "changed": 0 }));
    let mut longer = content.clone();
    longer.extend_from_slice(b"more");
    std::fs::write(at("f"), &longer).unwrap();
    assert_eq!(call(9217, "zstd.pack", json!({ "id": pack, "out": at("3.zst"), "pieces": [[at("f"), 0, 300_000, 300_000, id_f, false]] })).0, json!({ "changed": 0 }));
    // changed since it was listed: its piece named
    std::fs::write(at("f"), &content[..299_999]).unwrap();
    let changed = json!([[at("empty"), 0, 0, 0, blob(b""), false], [at("f"), 0, 300_000, 300_000, id_f, false]]);
    assert_eq!(call(9206, "zstd.pack", json!({ "id": pack, "out": at("3.zst"), "pieces": changed })).0, json!({ "changed": 1 }));
    let mut other = content.clone();
    other[5] ^= 1;
    std::fs::write(at("f"), &other).unwrap();
    assert_eq!(call(9207, "zstd.pack", json!({ "id": pack, "out": at("3.zst"), "pieces": [[at("f"), 0, 300_000, 300_000, id_f, false]] })).0, json!({ "changed": 0 }));
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("f", at("l")).unwrap();
        assert_eq!(call(9208, "zstd.pack", json!({ "id": pack, "out": at("4.zst"), "pieces": [[at("l"), 0, 1, 1, blob(b"f"), true]] })).0["raw"], json!(1));
        assert_eq!(zstd::decode_all(std::fs::File::open(at("4.zst")).unwrap()).unwrap(), b"f");
        assert_eq!(call(9209, "zstd.pack", json!({ "id": pack, "out": at("4.zst"), "pieces": [[at("l"), 0, 1, 1, blob(b"g"), true]] })).0, json!({ "changed": 0 }));
        // a file made a link (to one outside, say): not followed, changed
        std::fs::write(at("h"), b"h").unwrap();
        std::fs::remove_file(at("h")).unwrap();
        std::os::unix::fs::symlink("/etc/hosts", at("h")).unwrap();
        assert_eq!(call(9218, "zstd.pack", json!({ "id": pack, "out": at("4.zst"), "pieces": [[at("h"), 0, 1, 1, blob(b"h"), false]] })).0, json!({ "changed": 0 }));
    }
    assert_eq!(call(9213, "pack.close", json!({ "id": pack })).1, "");
    assert_eq!(call(9214, "zstd.pack", json!({ "id": pack, "out": at("5.zst"), "pieces": [] })).1, format!("no handle {pack}"));
}

#[test]
fn work_told_to_stop_is_refused_after_it_and_leaves_what_it_would_make_unmade() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().join("shell"), complete, ctx()).unwrap();
    let at = |p: &str| dir.path().join(p).display().to_string();
    let call = |n: u64, op: &str, a: Value| {
        shell.call(n, op.into(), a.to_string().as_bytes(), None);
        let (json, error, _) = answer(n);
        (serde_json::from_str::<Value>(&json).unwrap_or(Value::Null), error)
    };
    std::fs::write(at("f.zst"), zstd::encode_all(&b"content"[..], 3).unwrap()).unwrap();
    std::fs::create_dir(at("dest")).unwrap();
    let work = call(9301, "work.open", json!({})).0["id"].as_u64().unwrap();
    let check = |n: u64| call(n, "zstd.check", json!({ "path": at("f.zst"), "into": at("out"), "work": work }));
    let (checked, e) = check(9302);
    assert_eq!((checked["size"].clone(), e.as_str()), (json!(7), ""));
    std::fs::remove_file(at("out")).unwrap();
    assert_eq!(call(9303, "work.stop", json!({ "id": work })).1, "");
    assert_eq!(check(9304).1, "stopped");
    assert!(!dir.path().join("out").exists());
    assert_eq!(call(9305, "tar.unpack", json!({ "path": at("f.zst"), "dest": at("dest"), "work": work })).1, "stopped");
    assert_eq!(std::fs::read_dir(at("dest")).unwrap().count(), 0);
    assert_eq!(call(9306, "work.close", json!({ "id": work })).1, "");
    // (let go: a call of it is of no work known here, never one that cannot be stopped)
    assert_ne!(check(9307).1, "");
    assert!(!dir.path().join("out").exists());
}

#[test]
fn unpacks_zstd_whole_up_to_its_bound() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let plain: Vec<u8> = (0..100_000u32).flat_map(|i| i.to_le_bytes()).collect();
    let packed = zstd::stream::encode_all(&plain[..], 3).unwrap();
    // given, or in a file
    shell.call(9101, "zstd.unpack".into(), br#"{"most":400000}"#, Some(packed.clone()));
    assert_eq!(answer(9101).2, Some(plain.clone()));
    let at = dir.path().join("packed.zst");
    std::fs::write(&at, &packed).unwrap();
    let args = json!({ "path": at.to_string_lossy(), "most": 400_000 }).to_string();
    shell.call(9102, "zstd.unpack".into(), args.as_bytes(), None);
    assert_eq!(answer(9102).2, Some(plain.clone()));
    // a byte more than its bound is refused, as is what is not zstd
    shell.call(9103, "zstd.unpack".into(), br#"{"most":399999}"#, Some(packed));
    assert_eq!(answer(9103).1, "more than 399999 bytes unpacked");
    shell.call(9104, "zstd.unpack".into(), br#"{"most":10}"#, Some(b"not zstd at all".to_vec()));
    assert_ne!(answer(9104).1, "");
}

#[test]
fn answers_random_bytes() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().join("shell"), complete, ctx()).unwrap();
    let out: Value = serde_json::from_slice(&shell.call_sync("crypto.random", br#"{"bytes":4}"#)).unwrap();
    assert_eq!(out["value"].as_str().unwrap().len(), 8);
}

#[test]
fn signs_with_an_ed25519_seed() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let sync = |op: &str, json: &str| -> Value { serde_json::from_slice(&shell.call_sync(op, json.as_bytes())).unwrap() };
    // RFC 8032's test 2
    let signed = sync("ed25519.sign", r#"{"seed":"4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb","message":"72"}"#);
    assert_eq!(signed["value"]["publicKey"], json!("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"));
    assert_eq!(
        signed["value"]["signature"],
        json!("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00")
    );
    assert!(sync("ed25519.sign", r#"{"seed":"4ccd","message":"72"}"#)["error"].is_string());
}

#[test]
fn checks_ed25519_and_p256_signatures() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let sync = |op: &str, json: &str| -> Value { serde_json::from_slice(&shell.call_sync(op, json.as_bytes())).unwrap() };
    // RFC 8032's test 2; then the message changed
    let ed = |message: &str| sync("crypto.verify", &format!(r#"{{"alg":"Ed25519","key":"3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c","signature":"92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00","message":"{message}"}}"#));
    assert_eq!(ed("72")["value"], json!(true));
    assert_eq!(ed("73")["value"], json!(false));
    // RFC 6979 A.2.5, P-256 with SHA-256, message "sample": r‖s, then DER
    let key = "0460fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb67903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299";
    let r = "efd48b2aacb6a8fd1140dd9cd45e81d69d2c877b56aaf991c34d0ea84eaf3716";
    let s = "f7cb1c942d657c41d436c7a1b6e29f65f3e900dbb9aff4064dc4ab2f843acda8";
    let p = |alg: &str, signature: &str, message: &str| sync("crypto.verify", &format!(r#"{{"alg":"{alg}","key":"{key}","signature":"{signature}","message":"{message}"}}"#));
    assert_eq!(p("ES256", &format!("{r}{s}"), "73616d706c65")["value"], json!(true));
    assert_eq!(p("ES256", &format!("{r}{s}"), "73616d706c66")["value"], json!(false));
    assert_eq!(p("ES256-der", &format!("3046022100{r}022100{s}"), "73616d706c65")["value"], json!(true));
    assert_eq!(p("ES256", "00", "73616d706c65")["value"], json!(false));
    assert!(sync("crypto.verify", r#"{"alg":"RS256","key":"00","signature":"00","message":"00"}"#)["error"].is_string());
}

#[test]
fn counts_calls_by_operation() {
    counted("test.op", true);
    counted("test.op", true);
    counted("test.op", false);
    let stats = stats_json();
    assert_eq!(stats["calls"]["test.op"], json!([2, 1]));
}

// The DHT's lines as the core takes them: none kept until it takes with `keep`, none once it takes without.
#[test]
fn dht_said() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let said = |keep: bool| shell.inner.run_sync("dht.said", &json!({ "keep": keep })).unwrap();
    assert_eq!(said(false), json!({ "lines": [], "dropped": 0 }));
    assert_eq!(said(true), json!({ "lines": [], "dropped": 0 }));
}

#[test]
fn answers_of_a_closed_endpoint() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let id = inner.keep(Handle::Endpoint(endpoint.clone(), Arc::default()));
        inner.run("iroh.close", json!({ "id": id }), None).await.unwrap();
        // A dial on it failing after another was bound in its place asks it still (the app's core died of "no handle 3").
        assert_eq!(inner.run_sync("iroh.endpointId", &json!({ "id": id })).unwrap(), json!(hex::encode(endpoint.id().as_bytes())));
        assert_eq!(inner.run_sync("iroh.relayStatus", &json!({ "id": id })).unwrap(), json!([]));
        assert_eq!(inner.run("iroh.accept", json!({ "id": id }), None).await.unwrap().json, json!({ "end": true }));
        let addr = json!({ "id": hex::encode(endpoint.id().as_bytes()), "ips": ["127.0.0.1:1"] });
        assert!(inner.run("iroh.connect", json!({ "id": id, "addr": addr }), Some(b"stillfail/test".to_vec())).await.is_err());
        assert!(inner.run("iroh.close", json!({ "id": id }), None).await.is_ok());
    });
}

#[test]
fn closing_with_an_unanswered_dial_notifies_the_peer_and_releases_the_port() {
    use std::time::{Duration, Instant};
    use tokio::time::timeout;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test";
        let key = [41u8; 32];
        let bind = |at: &str| inner.run("iroh.bind", json!({ "relayUrls": [], "alpns": [hex::encode(alpn)], "bindAddr": at }), Some(key.to_vec()));
        let id = bind("127.0.0.1:0").await.unwrap().json["id"].as_u64().unwrap();
        let sockets = inner.run_sync("iroh.sockets", &json!({ "id": id })).unwrap();
        let fixed = sockets.as_array().unwrap().iter().filter_map(Value::as_str).find(|s| s.starts_with("127.0.0.1:")).unwrap();
        let addr = endpoint_addr(&json!({ "id": hex::encode(SecretKey::from_bytes(&key).public().as_bytes()), "ips": [fixed] })).unwrap();
        let peer = mesh_transport::pq_endpoint_builder().relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let (accepted, connected) = tokio::join!(inner.run("iroh.accept", json!({ "id": id }), None), peer.connect(addr, alpn));
        let taken = accepted.unwrap().json["id"].as_u64().unwrap();
        let established = connected.unwrap();

        // Observe the actual Initial before closing. The bound socket never replies.
        let quiet = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let silent = json!({ "id": hex::encode(SecretKey::from_bytes(&[42; 32]).public().as_bytes()), "ips": [quiet.local_addr().unwrap().to_string()] });
        let dial = tokio::spawn({
            let inner = inner.clone();
            async move { inner.run("iroh.connect", json!({ "id": id, "addr": silent }), Some(alpn.to_vec())).await }
        });
        let mut buf = [0u8; 2048];
        let (size, from) = timeout(Duration::from_secs(2), quiet.recv_from(&mut buf)).await.unwrap().unwrap();
        assert!(size >= 1200);
        assert_eq!(from.to_string(), fixed);
        assert!(!dial.is_finished());
        assert!(established.close_reason().is_none());

        let start = Instant::now();
        inner.run("iroh.close", json!({ "id": id, "forget": true }), None).await.unwrap();
        let elapsed = start.elapsed();
        assert!(elapsed < Duration::from_millis(250), "endpoint close took {elapsed:?}");
        let again = bind(fixed).await.unwrap().json["id"].as_u64().unwrap();
        assert!(inner.run_sync("iroh.sockets", &json!({ "id": again })).unwrap().as_array().unwrap().contains(&json!(fixed)));
        assert!(matches!(inner.handle(taken), Ok(Handle::Gone { .. })));
        assert_eq!(dial.await.unwrap().err().as_deref(), Some("the endpoint is closed"));
        let reason = timeout(Duration::from_secs(1), established.closed()).await.unwrap();
        assert!(matches!(reason, iroh::endpoint::ConnectionError::ApplicationClosed(_)), "{reason:?}");
        inner.run("iroh.close", json!({ "id": again, "forget": true }), None).await.unwrap();
        peer.close().await;
    });
}

/// An endpoint closed (`iroh.close`, let go or kept as closed) is bound again at its fixed port at once, though its
/// accepting was waiting in iroh's `accept`, a connection it took is kept for the core, one coming is held unanswered and
/// an `iroh.accept` waits on it (its answer then the end). Each of those held a clone of the endpoint (or of its sockets)
/// past the answer, and a station's front binding the same port at once found it in use (`Failed to bind sockets`,
/// `EADDRINUSE`); what iroh itself still holds a moment longer is waited out (iroh_ops.rs `RECENTLY_CLOSED`).
#[test]
fn a_closed_endpoint_is_bound_again_at_its_fixed_port_at_once() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let fixed = std::net::UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().to_string();
        let key = [7u8; 32];
        let addr = endpoint_addr(&json!({ "id": hex::encode(SecretKey::from_bytes(&key).public().as_bytes()), "ips": [fixed] })).unwrap();
        let dialer = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let accept = |id: u64| {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("iroh.accept", json!({ "id": id }), None).await.unwrap().json })
        };
        let bind = || inner.run("iroh.bind", json!({ "relayUrls": [], "alpns": [hex::encode(&alpn)], "bindAddr": fixed }), Some(key.to_vec()));
        let mut id = bind().await.unwrap().json["id"].as_u64().unwrap();
        for round in 0..30 {
            let forget = round % 2 == 0;
            let Handle::Endpoint(_, kept) = inner.handle(id).unwrap() else { panic!("not an endpoint") };
            // a connection taken, kept for the core
            let taking = accept(id);
            let _theirs = dialer.connect(addr.clone(), &alpn).await.unwrap();
            let taken = taking.await.unwrap()["id"].as_u64().unwrap();
            // the next one coming held unanswered, its dial never done
            let held_transport = iroh::endpoint::QuicTransportConfig::builder()
                .initial_rtt(std::time::Duration::from_millis(1))
                .build();
            let held_dialer = Endpoint::builder(Minimal)
                .relay_mode(RelayMode::Disabled)
                .transport_config(held_transport)
                .bind()
                .await
                .unwrap();
            inner.run("iroh.holdIncoming", json!({ "id": id, "n": 1 }), None).await.unwrap();
            let held = {
                let (dialer, addr, alpn) = (held_dialer.clone(), addr.clone(), alpn.clone());
                tokio::spawn(async move { dialer.connect(addr, &alpn).await })
            };
            while kept.held.lock().unwrap().1.is_empty() {
                assert!(!held.is_finished(), "round {round}: held dial ended before endpoint held it");
                tokio::task::yield_now().await;
            }
            // Stop the held dialer before closing and rebinding `fixed`: dropping `Connecting` sends an Initial
            // `CONNECTION_CLOSE` that otherwise lands on the next round's endpoint at `fixed`, where it can consume
            // `holdIncoming(1)` and let the next round's held dial complete into `accepted`. The endpoint keeps its
            // unanswered `Incoming` in `kept.held` until `iroh.close` drops it.
            held.abort();
            let _ = held.await;
            held_dialer.close().await;
            assert_eq!(kept.held.lock().unwrap().1.len(), 1, "round {round}: held incoming gone before close");
            // an `iroh.accept` waiting (holding what it waits on) as it closes
            let waiting = accept(id);
            while kept.accepted.try_lock().is_ok() {
                assert!(!waiting.is_finished(), "round {round}: waiting accept returned before close");
                tokio::task::yield_now().await;
            }
            inner.run("iroh.close", json!({ "id": id, "forget": forget }), None).await.unwrap();
            // nothing of it left holding its sockets once answered
            assert!(kept.held.lock().unwrap().1.is_empty());
            assert!(kept.conns.lock().unwrap().is_empty());
            assert!(kept.accept_task.lock().unwrap().is_none());
            assert!(matches!(inner.handle(taken), Ok(Handle::Gone { .. })), "the connection it took still kept");
            let again = bind().await.unwrap_or_else(|e| panic!("round {round} (forget: {forget}): not bound again at once: {e}"));
            assert!(!crate::iroh_ops::closed_lately(fixed.parse().unwrap()), "kept as closed once bound again");
            assert_eq!(waiting.await.unwrap(), json!({ "end": true }));
            assert_eq!(inner.handle(id).is_ok(), !forget);
            id = again.json["id"].as_u64().unwrap();
        }
        inner.run("iroh.close", json!({ "id": id, "forget": true }), None).await.unwrap();
        dialer.close().await;
    });
}

/// A fixed port another program holds (not an endpoint closed here) fails a bind at once, never tried again.
#[test]
fn a_fixed_port_held_elsewhere_fails_a_bind_at_once() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let other = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let fixed = other.local_addr().unwrap().to_string();
        let said = inner.run("iroh.bind", json!({ "relayUrls": [], "alpns": [], "bindAddr": fixed }), Some(vec![8; 32])).await.err().unwrap();
        assert!(said.contains("Failed to bind sockets"), "{said}");
        drop(other);
    });
}

/// An endpoint closed while an `iroh.online` of it waits (no relay answering, never online) cancels that wait, which
/// lets go of the endpoint: its fixed port is bound again at once.
#[test]
fn closing_an_endpoint_cancels_what_waits_on_it() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let fixed = std::net::UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().to_string();
        // (a relay at a port nothing answers on: never online)
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let options = json!({ "relayUrls": [format!("http://127.0.0.1:{silent}/")], "alpns": [], "bindAddr": fixed, "dht": false });
        let id = inner.run("iroh.bind", options.clone(), Some(vec![9; 32])).await.unwrap().json["id"].as_u64().unwrap();
        let Handle::Endpoint(_, kept) = inner.handle(id).unwrap() else { panic!("not an endpoint") };
        let online = {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("iroh.online", json!({ "id": id }), None).await })
        };
        // (waiting once it listens for the close: taking `ops` here to look would refuse it its permit)
        while kept.closing.receiver_count() == 0 {
            assert!(!online.is_finished(), "online answered before the close");
            tokio::task::yield_now().await;
        }
        inner.run("iroh.close", json!({ "id": id, "forget": true }), None).await.unwrap();
        assert_eq!(online.await.unwrap().err().unwrap(), "the endpoint is closed");
        let again = inner.run("iroh.bind", options, Some(vec![9; 32])).await.unwrap().json["id"].as_u64().unwrap();
        inner.run("iroh.close", json!({ "id": again, "forget": true }), None).await.unwrap();
    });
}

/// Two `iroh.close` of one endpoint at once: the second answers only once the first is done (its handle `Unbound`).
#[test]
fn a_second_close_answers_once_the_first_is_done() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let id = inner.run("iroh.bind", json!({ "relayUrls": [], "alpns": [] }), Some(vec![10; 32])).await.unwrap().json["id"].as_u64().unwrap();
        let Handle::Endpoint(_, kept) = inner.handle(id).unwrap() else { panic!("not an endpoint") };
        // (an operation holding it: the first close waits for it)
        let op = kept.ops.read().await;
        let close = || {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("iroh.close", json!({ "id": id }), None).await })
        };
        let first = close();
        while !kept.closed.load(std::sync::atomic::Ordering::SeqCst) {
            tokio::task::yield_now().await;
        }
        let second = close();
        // (each close waits on it: the first for its own task)
        while kept.closed_done.receiver_count() < 2 {
            tokio::task::yield_now().await;
        }
        assert!(!first.is_finished() && !second.is_finished());
        drop(op);
        second.await.unwrap().unwrap();
        assert!(matches!(inner.handle(id), Ok(Handle::Unbound { .. })), "the second answered before the first was done");
        first.await.unwrap().unwrap();
    });
}

/// A connection let go (`Gone`) while `conn.hand` takes its streams: a stream that comes after is refused, never kept
/// (no `IStream` left of it) nor handed to `path`.
#[cfg(unix)]
#[test]
fn conn_hand_keeps_and_hands_nothing_once_its_connection_is_gone() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taken = tokio::spawn({
            let b = b.clone();
            async move { b.accept().await.unwrap().await.unwrap() }
        });
        let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();
        let node = dir.path().join("gone-node.sock");
        let (said_to, mut said) = tokio::sync::mpsc::unbounded_channel();
        let node_task = taking_streams(tokio::net::UnixListener::bind(&node).unwrap(), "node", said_to);
        let handing = {
            let inner = inner.clone();
            let a = json!({ "id": id, "path": node.to_str().unwrap() });
            tokio::spawn(async move { inner.run("conn.hand", a, None).await })
        };
        // the first, handed
        let (mut send0, mut recv0) = theirs.open_bi().await.unwrap();
        send0.write_all(b"{\"hello\":1}\n").await.unwrap();
        send0.finish().unwrap();
        assert_eq!(String::from_utf8(recv0.read_to_end(1 << 16).await.unwrap()).unwrap(), "node");
        assert_eq!(said.recv().await.unwrap().2, 0);
        let streams_of = || inner.handles.lock().unwrap().values().filter(|h| matches!(h, Handle::IStream(halves) if halves.conn == id)).count();
        // (the first carried whole and let go)
        while streams_of() > 0 {
            tokio::task::yield_now().await;
        }
        // let go (as `release_conn` does) while the connection itself goes on
        inner.handles.lock().unwrap().insert(id, Handle::Gone { remote: String::new(), alpn: String::new(), reason: json!({}), stats: json!({}) });
        let (mut send1, _recv1) = theirs.open_bi().await.unwrap();
        send1.write_all(b"{\"method\":\"GET\",\"path\":\"/late\"}\n").await.unwrap();
        send1.finish().unwrap();
        handing.await.unwrap().unwrap();
        assert_eq!(streams_of(), 0, "a stream kept after its connection was let go");
        node_task.abort();
        let _ = node_task.await;
        assert!(said.try_recv().is_err(), "a stream handed after its connection was let go");
        a.close().await;
        b.close().await;
    });
}

/// A stream reset (`istream.reset`) while `conn.hand` still waits for its head line (one that may go to a program,
/// `front`): given up at once with the reset's code, its reader let go (the reset waited on it for good before), Node
/// told to pass over its index, and the connection's next stream handed as ever.
#[cfg(unix)]
#[test]
fn a_stream_reset_before_it_is_carried_is_given_up_at_once() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taken = tokio::spawn({
            let b = b.clone();
            async move { b.accept().await.unwrap().await.unwrap() }
        });
        let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();
        let (node, front) = (dir.path().join("reset-node.sock"), dir.path().join("reset-front.sock"));
        let (said_to, mut said) = tokio::sync::mpsc::unbounded_channel();
        let node_task = taking_streams(tokio::net::UnixListener::bind(&node).unwrap(), "node", said_to.clone());
        let front_task = taking_streams(tokio::net::UnixListener::bind(&front).unwrap(), "front", said_to);
        let handing = {
            let inner = inner.clone();
            let a = json!({ "id": id, "path": node.to_str().unwrap(), "front": [front.to_str().unwrap()], "routes": ["GET /routed"] });
            tokio::spawn(async move { inner.run("conn.hand", a, None).await })
        };
        let (mut send0, mut recv0) = theirs.open_bi().await.unwrap();
        send0.write_all(b"{\"hello\":1}\n").await.unwrap();
        send0.finish().unwrap();
        assert_eq!(String::from_utf8(recv0.read_to_end(1 << 16).await.unwrap()).unwrap(), "node");
        assert_eq!(said.recv().await.unwrap().2, 0);
        let streams_of = || inner.handles.lock().unwrap().iter().filter(|(_, h)| matches!(h, Handle::IStream(halves) if halves.conn == id)).map(|(k, _)| *k).collect::<Vec<_>>();
        while !streams_of().is_empty() {
            tokio::task::yield_now().await;
        }
        // a second, its head line never ending: `conn.hand` waits on its reader
        let (mut send1, mut recv1) = theirs.open_bi().await.unwrap();
        send1.write_all(b"{\"method\":\"GET\"").await.unwrap();
        let stream = loop {
            if let Some(stream) = streams_of().first().copied() {
                break stream;
            }
            tokio::task::yield_now().await;
        };
        let reset = inner.run("istream.reset", json!({ "id": stream, "code": 42 }), None);
        tokio::time::timeout(std::time::Duration::from_secs(10), reset).await.expect("the reset waited on the stream's reader").unwrap();
        let said_reset = format!("{:?}", recv1.read_to_end(1 << 16).await.err().expect("the stream not reset"));
        assert!(said_reset.contains("Reset(42)"), "{said_reset}");
        // Node told to pass over it (a kind 3), not given it
        assert_eq!(said.recv().await.unwrap(), ("node", 3, 1, vec![]));
        assert!(streams_of().is_empty());
        // the next on the same connection handed as ever
        let (mut send2, mut recv2) = theirs.open_bi().await.unwrap();
        send2.write_all(b"{\"method\":\"GET\",\"path\":\"/elsewhere\"}\n").await.unwrap();
        send2.finish().unwrap();
        assert_eq!(String::from_utf8(recv2.read_to_end(1 << 16).await.unwrap()).unwrap(), "node");
        let (who, kind, index, _) = said.recv().await.unwrap();
        assert_eq!((who, kind, index), ("node", 2, 2));
        node_task.abort();
        front_task.abort();
        let _ = (node_task.await, front_task.await);
        assert!(said.try_recv().is_err(), "a stream reset was handed");
        a.close().await;
        b.close().await;
        let _ = handing.await;
    });
}

/// `iroh.probeRelay` reaches iroh_ops's probe (station/mb's front and live_p5_1_mesh ask it), never "no operation".
#[test]
fn probe_relay_is_an_operation() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let probe = |id: u64, url: &str| inner.run("iroh.probeRelay", json!({ "id": id, "url": url }), None);
        let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let id = inner.keep(Handle::Endpoint(endpoint, Arc::default()));
        let said = probe(id, "not a url").await.err().unwrap();
        assert!(!said.contains("no operation"), "{said}");
        let other = inner.keep(Handle::Unbound { id: "x".into() });
        assert_eq!(probe(other, "https://relay.example/").await.err().unwrap(), "the endpoint is closed");
        inner.run("iroh.close", json!({ "id": id }), None).await.unwrap();
        assert_eq!(probe(id, "https://relay.example/").await.err().unwrap(), "the endpoint is closed");
        let written = inner.keep(Handle::Gone { remote: String::new(), alpn: String::new(), reason: json!({}), stats: json!({}) });
        assert_eq!(probe(written, "https://relay.example/").await.err().unwrap(), "not an endpoint");
    });
}

#[cfg(unix)]
#[test]
fn pipes_a_stream_into_a_socket_in_frames() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taking = b.clone();
        let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
        let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();
        let stream = inner.run("conn.openBi", json!({ "id": id }), None).await.unwrap().json["id"].as_u64().unwrap();
        let (ours, node) = tokio::net::UnixStream::pair().unwrap();
        let (read, write) = ours.into_split();
        let socket = inner.keep(Handle::tcp(read, write));
        let Handle::Tcp { close: socket_close, .. } = inner.handle(socket).unwrap() else { panic!("expected tcp handle") };
        let piping = {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("istream.pipe", json!({ "id": stream, "to": socket }), None).await })
        };
        // what the socket's side writes, in frames, its end finishing the stream
        let (mut node_read, mut node_write) = node.into_split();
        let sent: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let mut framed = Vec::new();
        for piece in sent.chunks(70_000) {
            framed.extend((piece.len() as u32).to_be_bytes());
            framed.extend(piece);
        }
        framed.extend(PIPE_END.to_be_bytes());
        node_write.write_all(&framed).await.unwrap();
        let (mut send, mut recv) = theirs.accept_bi().await.unwrap();
        assert_eq!(recv.read_to_end(1 << 20).await.unwrap(), sent);
        // what comes on the stream, read in frames by the socket's side, then its end
        send.write_all(b"back").await.unwrap();
        send.finish().unwrap();
        let mut got = Vec::new();
        node_read.read_to_end(&mut got).await.unwrap();
        let mut want = 4u32.to_be_bytes().to_vec();
        want.extend(b"back");
        want.extend(PIPE_END.to_be_bytes());
        assert_eq!(got, want);
        piping.await.unwrap().unwrap();
        assert!(!socket_close.is_closed(), "istream.pipe ownership transfer must not trigger SocketClose");

        // the other end's reset is said as what failed it
        let stream = inner.run("conn.openBi", json!({ "id": id }), None).await.unwrap().json["id"].as_u64().unwrap();
        let (ours, node) = tokio::net::UnixStream::pair().unwrap();
        let (read, write) = ours.into_split();
        let socket = inner.keep(Handle::tcp(read, write));
        let piping = {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("istream.pipe", json!({ "id": stream, "to": socket }), None).await })
        };
        let (mut node_read, mut node_write) = node.into_split();
        node_write.write_all(&[0, 0, 0, 1, 7]).await.unwrap();
        let (mut send, mut recv) = theirs.accept_bi().await.unwrap();
        let mut one = [0u8; 1];
        recv.read_exact(&mut one).await.unwrap();
        send.reset(5u32.into()).unwrap();
        let mut head = [0u8; 8];
        node_read.read_exact(&mut head).await.unwrap();
        assert_eq!(&head[..4], &PIPE_FAILED.to_be_bytes());
        let mut words = vec![0u8; u32::from_be_bytes(head[4..8].try_into().unwrap()) as usize];
        node_read.read_exact(&mut words).await.unwrap();
        assert!(String::from_utf8_lossy(&words).contains('5'), "{}", String::from_utf8_lossy(&words));
        node_write.write_all(&PIPE_END.to_be_bytes()).await.unwrap();
        assert_eq!(recv.read_to_end(1024).await.unwrap(), Vec::<u8>::new());
        piping.await.unwrap().unwrap();

        // the socket ending without its end (its program gone) resets the stream and stops the other end's sending,
        // though nothing more comes on it, and the socket is told its end
        let stream = inner.run("conn.openBi", json!({ "id": id }), None).await.unwrap().json["id"].as_u64().unwrap();
        let (ours, node) = tokio::net::UnixStream::pair().unwrap();
        let (read, write) = ours.into_split();
        let socket = inner.keep(Handle::tcp(read, write));
        let piping = {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("istream.pipe", json!({ "id": stream, "to": socket }), None).await })
        };
        let (mut node_read, mut node_write) = node.into_split();
        node_write.write_all(&[0, 0, 0, 1, 7]).await.unwrap();
        let (mut send, mut recv) = theirs.accept_bi().await.unwrap();
        let mut one = [0u8; 1];
        recv.read_exact(&mut one).await.unwrap();
        drop(node_write);
        assert!(recv.read_to_end(1024).await.is_err());
        assert!(matches!(send.stopped().await, Ok(Some(_))));
        let mut got = Vec::new();
        node_read.read_to_end(&mut got).await.unwrap();
        assert!(got.is_empty(), "{got:?}");
        piping.await.unwrap().unwrap();
    });
}

/// A stand-in for what `conn.hand` gives streams to (Node's socket, a `--serve` program's): each connection's head
/// read, a skip said as it is, else the stream's first frame said and answered with `who`; kept open till its end.
#[cfg(unix)]
fn taking_streams(listener: tokio::net::UnixListener, who: &'static str, said: tokio::sync::mpsc::UnboundedSender<(&'static str, u8, u64, Vec<u8>)>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let said = said.clone();
            tokio::spawn(async move {
                let (mut read, mut write) = socket.into_split();
                let mut head = [0u8; 25];
                if read.read_exact(&mut head).await.is_err() {
                    return;
                }
                let index = u64::from_be_bytes(head[17..25].try_into().unwrap());
                if head[16] == 3 {
                    let _ = said.send((who, 3, index, vec![]));
                    return;
                }
                if head[16] == 4 && write.write_all(&crate::istream::PIPE_ACK.to_be_bytes()).await.is_err() {
                    return;
                }
                let mut len = [0u8; 4];
                read.read_exact(&mut len).await.unwrap();
                let mut body = vec![0u8; u32::from_be_bytes(len) as usize];
                read.read_exact(&mut body).await.unwrap();
                let _ = said.send((who, head[16], index, body));
                let mut out = (who.len() as u32).to_be_bytes().to_vec();
                out.extend(who.as_bytes());
                out.extend(PIPE_END.to_be_bytes());
                // (the stream may be gone by now: a test that ends its connection)
                let _ = write.write_all(&out).await;
                let mut rest = vec![];
                let _ = read.read_to_end(&mut rest).await;
            });
        }
    })
}

// A `--serve` program ended and the next not listening yet (station/mb's served.ts starts one again): a routed
// request on a connection already handed went to it, Node was told to skip its index, and the stream was reset.
#[cfg(unix)]
#[test]
fn a_routed_stream_goes_to_the_next_program_listening_or_else_to_node_never_reset() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    let (node, live, dead) = (dir.path().join("node.sock"), dir.path().join("serve-b.sock"), dir.path().join("serve-a.sock"));
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taking = b.clone();
        let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
        let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();
        let (said_to, mut said) = tokio::sync::mpsc::unbounded_channel();
        let _node = taking_streams(tokio::net::UnixListener::bind(&node).unwrap(), "node", said_to.clone());
        let serving = taking_streams(tokio::net::UnixListener::bind(&live).unwrap(), "served", said_to);
        let handing = {
            let inner = inner.clone();
            // the one that is not there first in turn for the routed stream (index 1)
            let a = json!({ "id": id, "path": node.to_str().unwrap(), "front": [live.to_str().unwrap(), dead.to_str().unwrap()], "routes": ["GET /served"] });
            tokio::spawn(async move { inner.run("conn.hand", a, None).await })
        };
        let ask = |line: &'static str| {
            let theirs = theirs.clone();
            async move {
                let (mut send, mut recv) = theirs.open_bi().await.unwrap();
                send.write_all(line.as_bytes()).await.unwrap();
                send.finish().unwrap();
                String::from_utf8(recv.read_to_end(1 << 16).await.expect("answered, not reset")).unwrap()
            }
        };
        // the credential's (first) stream: Node's
        assert_eq!(ask("{\"hello\":1}\n").await, "node");
        assert_eq!(said.recv().await.unwrap(), ("node", 2, 0, b"{\"hello\":1}\n".to_vec()));
        // routed: the program not listening passed over for the next, Node told the index went elsewhere
        let routed = "{\"method\":\"GET\",\"path\":\"/served?x=1\"}\n";
        assert_eq!(ask(routed).await, "served");
        let mut got = vec![said.recv().await.unwrap(), said.recv().await.unwrap()];
        got.sort();
        assert_eq!(got, [("node", 3, 1, vec![]), ("served", 2, 1, routed.as_bytes().to_vec())]);
        // none listening: Node answers it, with what was read of it, and is told no skip
        serving.abort();
        let _ = serving.await;
        std::fs::remove_file(&live).unwrap();
        assert_eq!(ask(routed).await, "node");
        assert_eq!(said.recv().await.unwrap(), ("node", 2, 2, routed.as_bytes().to_vec()));
        // and one not routed, as before
        assert_eq!(ask("{\"method\":\"GET\",\"path\":\"/host\"}\n").await, "node");
        assert_eq!(said.recv().await.unwrap(), ("node", 2, 3, b"{\"method\":\"GET\",\"path\":\"/host\"}\n".to_vec()));
        assert!(said.try_recv().is_err(), "nothing else said");
        theirs.close(0u32.into(), b"bye");
        handing.await.unwrap().unwrap();
    });
}

#[cfg(unix)]
#[test]
fn a_wedged_listener_fails_over_on_missing_accept_ack_and_cools_down() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    let (node, live, wedged) = (dir.path().join("node.sock"), dir.path().join("serve-live.sock"), dir.path().join("serve-wedged.sock"));
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taking = b.clone();
        let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
        let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();
        let (said_to, mut said) = tokio::sync::mpsc::unbounded_channel();
        let _node = taking_streams(tokio::net::UnixListener::bind(&node).unwrap(), "node", said_to.clone());
        let serving = taking_streams(tokio::net::UnixListener::bind(&live).unwrap(), "served", said_to);
        // Listening socket whose process never calls accept() (exact #11295 wedged worker state): kernel connect()
        // succeeds into the listen backlog, but no PIPE_ACK is ever sent.
        let wedged_listener = tokio::net::UnixListener::bind(&wedged).unwrap();
        inner
            .run_sync(
                "conn.routes",
                &json!({
                    "path": node.to_str().unwrap(),
                    "alpn": hex::encode(&alpn),
                    "front": [live.to_str().unwrap(), wedged.to_str().unwrap()],
                    "routes": ["GET /served"],
                    "ack": true,
                    "ackTimeoutMs": 250,
                    "cooldownMs": 60_000,
                }),
            )
            .unwrap();
        let handing = {
            let inner = inner.clone();
            let a = json!({ "id": id, "path": node.to_str().unwrap() });
            tokio::spawn(async move { inner.run("conn.hand", a, None).await })
        };
        let ask = |line: &'static str| {
            let theirs = theirs.clone();
            async move {
                let (mut send, mut recv) = theirs.open_bi().await.unwrap();
                send.write_all(line.as_bytes()).await.unwrap();
                send.finish().unwrap();
                String::from_utf8(recv.read_to_end(1 << 16).await.expect("answered, not reset")).unwrap()
            }
        };
        // Stream 0: credential stream goes to Node
        assert_eq!(ask("{\"hello\":1}\n").await, "node");
        assert_eq!(said.recv().await.unwrap(), ("node", 2, 0, b"{\"hello\":1}\n".to_vec()));
        // Stream 1 (start=1 -> wedged first): times out on PIPE_ACK, fails over to live, and cools wedged down.
        let routed = "{\"method\":\"GET\",\"path\":\"/served\"}\n";
        assert_eq!(ask(routed).await, "served");
        let mut got = vec![said.recv().await.unwrap(), said.recv().await.unwrap()];
        got.sort();
        assert_eq!(got, [("node", 3, 1, vec![]), ("served", 4, 1, routed.as_bytes().to_vec())]);
        // Stream 2 (start=2) & Stream 3 (start=3 -> would hit wedged first): wedged is cooled down and skipped.
        assert_eq!(ask(routed).await, "served");
        assert_eq!(ask(routed).await, "served");
        for _ in 0..4 {
            let _ = said.recv().await.unwrap();
        }
        // Now kill live too: only wedged (cooled) remains -> immediately falls back to Node without dialing wedged again.
        serving.abort();
        let _ = serving.await;
        std::fs::remove_file(&live).unwrap();
        assert_eq!(ask(routed).await, "node");
        assert_eq!(said.recv().await.unwrap(), ("node", 2, 4, routed.as_bytes().to_vec()));
        // Deterministically verify wedged only ever received Stream 1's connection (streams 3 & 4 skipped it via cooldown).
        let std_wedged = wedged_listener.into_std().unwrap();
        std_wedged.set_nonblocking(true).unwrap();
        assert!(std_wedged.accept().is_ok(), "stream 1 should have queued one connection on wedged");
        assert_eq!(
            std_wedged.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock,
            "cooled wedged worker must not receive further connects from streams 3 or 4"
        );
        inner.run_sync("conn.routes", &json!({ "path": node.to_str().unwrap(), "remove": true })).unwrap();
        theirs.close(0u32.into(), b"bye");
        handing.await.unwrap().unwrap();
    });
}

#[cfg(unix)]
#[test]
fn routed_table_cooldown_skips_failed_and_recovers_deterministically() {
    use std::time::Duration;
    use crate::istream::{RouteSnapshot, RoutedTable};
    let snap = RouteSnapshot::from_json(&json!({
        "alpn": "6162",
        "front": ["/tmp/w0.sock", "/tmp/w1.sock"],
        "routes": ["GET /served"],
        "ack": true,
        "cooldownMs": 5000,
    }));
    let table = RoutedTable::new(snap);
    let t0 = std::time::Instant::now();
    assert!(table.matches_alpn("6162"));
    assert!(!table.matches_alpn("6364"));
    assert_eq!(table.pick_candidates(0, t0).1, vec!["/tmp/w0.sock", "/tmp/w1.sock"]);
    assert_eq!(table.pick_candidates(1, t0).1, vec!["/tmp/w1.sock", "/tmp/w0.sock"]);

    table.mark_failed("/tmp/w1.sock", t0);
    assert_eq!(table.pick_candidates(1, t0 + Duration::from_millis(4999)).1, vec!["/tmp/w0.sock"]);
    // Once cooldown expires at t0 + 5000ms, w1 is eligible again.
    assert_eq!(table.pick_candidates(1, t0 + Duration::from_millis(5000)).1, vec!["/tmp/w1.sock", "/tmp/w0.sock"]);

    // mark_ok clears an active cooldown; update prunes removed paths.
    table.mark_failed("/tmp/w0.sock", t0);
    table.mark_ok("/tmp/w0.sock");
    assert_eq!(table.pick_candidates(0, t0 + Duration::from_millis(100)).1, vec!["/tmp/w0.sock", "/tmp/w1.sock"]);

    table.mark_failed("/tmp/w0.sock", t0);
    table.update(RouteSnapshot::from_json(&json!({
        "alpn": "6162",
        "front": ["/tmp/w1.sock"],
        "routes": ["GET /served"],
        "ack": true,
        "cooldownMs": 5000,
    })));
    assert_eq!(table.pick_candidates(0, t0 + Duration::from_millis(100)).1, vec!["/tmp/w1.sock"]);
}

#[cfg(unix)]
#[test]
fn open_unix_routed_ack_times_out_under_paused_clock() {
    use std::time::Duration;
    let dir = TempDir::new();
    let wedged = dir.path().join("wedged-paused.sock");
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().unwrap();
    rt.block_on(async move {
        let _listener = tokio::net::UnixListener::bind(&wedged).unwrap();
        let head = [0u8; 25];
        let err = crate::net::open_unix_routed_ack(
            wedged.to_str().unwrap(),
            &head,
            crate::istream::PIPE_ACK,
            Duration::from_millis(1_500),
        )
        .await
        .err()
        .expect("wedged listener must time out waiting for PIPE_ACK");
        assert!(err.contains("timed out"), "unexpected error: {err}");
    });
}

#[cfg(unix)]
#[test]
fn conn_routes_updates_existing_connection_live_without_reconnecting() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    let (node, w1, w2) = (dir.path().join("node.sock"), dir.path().join("serve-1.sock"), dir.path().join("serve-2.sock"));
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taking = b.clone();
        let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
        let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();
        let (said_to, mut said) = tokio::sync::mpsc::unbounded_channel();
        let _node = taking_streams(tokio::net::UnixListener::bind(&node).unwrap(), "node", said_to.clone());
        let _s1 = taking_streams(tokio::net::UnixListener::bind(&w1).unwrap(), "w1", said_to.clone());
        let _s2 = taking_streams(tokio::net::UnixListener::bind(&w2).unwrap(), "w2", said_to);
        // Start conn.hand BEFORE any routes are published.
        let handing = {
            let inner = inner.clone();
            let a = json!({ "id": id, "path": node.to_str().unwrap() });
            tokio::spawn(async move { inner.run("conn.hand", a, None).await })
        };
        let ask = |line: &'static str| {
            let theirs = theirs.clone();
            async move {
                let (mut send, mut recv) = theirs.open_bi().await.unwrap();
                send.write_all(line.as_bytes()).await.unwrap();
                send.finish().unwrap();
                String::from_utf8(recv.read_to_end(1 << 16).await.expect("answered, not reset")).unwrap()
            }
        };
        let routed = "{\"method\":\"GET\",\"path\":\"/served\"}\n";
        assert_eq!(ask("{\"hello\":1}\n").await, "node");
        assert_eq!(said.recv().await.unwrap().0, "node");
        // Publish w1 on the live connection -> stream 1 goes to w1.
        inner
            .run_sync(
                "conn.routes",
                &json!({ "path": node.to_str().unwrap(), "alpn": hex::encode(&alpn), "front": [w1.to_str().unwrap()], "routes": ["GET /served"], "ack": true }),
            )
            .unwrap();
        assert_eq!(ask(routed).await, "w1");
        let _ = said.recv().await.unwrap();
        let _ = said.recv().await.unwrap();
        // Swap to w2 (new worker generation path) on the SAME live connection -> stream 2 goes to w2.
        inner
            .run_sync(
                "conn.routes",
                &json!({ "path": node.to_str().unwrap(), "alpn": hex::encode(&alpn), "front": [w2.to_str().unwrap()], "routes": ["GET /served"], "ack": true }),
            )
            .unwrap();
        assert_eq!(ask(routed).await, "w2");
        let _ = said.recv().await.unwrap();
        let _ = said.recv().await.unwrap();
        // Evict all workers -> stream 3 goes directly to node.
        inner
            .run_sync(
                "conn.routes",
                &json!({ "path": node.to_str().unwrap(), "alpn": hex::encode(&alpn), "front": [], "routes": ["GET /served"], "ack": true }),
            )
            .unwrap();
        assert_eq!(ask(routed).await, "node");
        assert_eq!(said.recv().await.unwrap(), ("node", 2, 3, routed.as_bytes().to_vec()));
        inner.run_sync("conn.routes", &json!({ "path": node.to_str().unwrap(), "remove": true })).unwrap();
        assert!(!inner.routed.lock().unwrap().contains_key(node.to_str().unwrap()));
        theirs.close(0u32.into(), b"bye");
        handing.await.unwrap().unwrap();
    });
}

#[cfg(unix)]
fn bind_unlistening_unix(path: &std::path::Path) -> std::os::fd::OwnedFd {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let _ = std::fs::remove_file(path);
    let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    assert!(fd >= 0, "socket: {}", std::io::Error::last_os_error());
    let owned = unsafe { OwnedFd::from_raw_fd(fd) };
    assert!(unsafe { libc::fcntl(owned.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } >= 0);
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    let bytes = path.as_os_str().as_encoded_bytes();
    assert!(bytes.len() < addr.sun_path.len());
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), addr.sun_path.as_mut_ptr().cast::<u8>(), bytes.len());
    }
    let len = (std::mem::offset_of!(libc::sockaddr_un, sun_path) + bytes.len() + 1) as libc::socklen_t;
    assert_eq!(
        unsafe { libc::bind(owned.as_raw_fd(), (&addr as *const libc::sockaddr_un).cast::<libc::sockaddr>(), len) },
        0,
        "bind: {}",
        std::io::Error::last_os_error()
    );
    owned
}

#[cfg(unix)]
fn start_listening_unix(fd: std::os::fd::OwnedFd) -> tokio::net::UnixListener {
    use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd};
    assert_eq!(unsafe { libc::listen(fd.as_raw_fd(), 16) }, 0, "listen: {}", std::io::Error::last_os_error());
    let std_listener = unsafe { std::os::unix::net::UnixListener::from_raw_fd(fd.into_raw_fd()) };
    std_listener.set_nonblocking(true).unwrap();
    tokio::net::UnixListener::from_std(std_listener).unwrap()
}

#[cfg(unix)]
#[test]
fn open_unix_retries_transient_connection_refused_and_fails_fast_when_missing() {
    let dir = TempDir::new();
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        // Missing path (ENOENT) fails immediately without waiting through the retry budget.
        let missing = dir.path().join("missing.sock");
        let start = std::time::Instant::now();
        assert!(crate::net::open_unix(missing.to_str().unwrap(), b"hello").await.is_err());
        assert!(crate::net::tell_unix(missing.to_str().unwrap(), b"hello").await.is_err());
        assert!(start.elapsed() < std::time::Duration::from_millis(500), "missing path should fail fast, took {:?}", start.elapsed());

        // Bound-but-not-yet-listening socket returns ECONNREFUSED while the socket file exists;
        // once listen() starts 30ms later, open_unix retries and delivers the head.
        let open_path = dir.path().join("transient-open.sock");
        let fd = bind_unlistening_unix(&open_path);
        let server = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            let listener = start_listening_unix(fd);
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut got = [0u8; 5];
            socket.read_exact(&mut got).await.unwrap();
            got
        });
        let (_r, _w) = crate::net::open_unix(open_path.to_str().unwrap(), b"hello").await.expect("open_unix should recover from transient ECONNREFUSED");
        assert_eq!(&server.await.unwrap(), b"hello");

        // Same transient recovery for tell_unix.
        let tell_path = dir.path().join("transient-tell.sock");
        let fd = bind_unlistening_unix(&tell_path);
        let server = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            let listener = start_listening_unix(fd);
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut got = [0u8; 4];
            socket.read_exact(&mut got).await.unwrap();
            got
        });
        crate::net::tell_unix(tell_path.to_str().unwrap(), b"skip").await.expect("tell_unix should recover from transient ECONNREFUSED");
        assert_eq!(&server.await.unwrap(), b"skip");
    });
}

#[cfg(unix)]
#[test]
fn open_unix_recovers_past_three_second_stall_and_bounds_retries_deterministically() {
    let dir = TempDir::new();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().unwrap();
    rt.block_on(async move {
        // 1. Socket refuses connections for 3.2 s of virtual time (exceeding the legacy ~2 s budget,
        //    within the ~5 s budget), then starts listening: open_unix must deliver the head without failing.
        let path = dir.path().join("virtual-stall-recover.sock");
        let fd = bind_unlistening_unix(&path);
        let mut fut = Box::pin(crate::net::open_unix(path.to_str().unwrap(), b"hello"));
        let waker = futures::task::noop_waker();
        let mut cx = std::task::Context::from_waker(&waker);

        // Advance 3.2 s in 100 ms virtual steps while still refusing connections.
        for _ in 0..32 {
            assert!(fut.as_mut().poll(&mut cx).is_pending(), "open_unix must keep retrying through a 3.2 s stall");
            tokio::time::advance(std::time::Duration::from_millis(100)).await;
        }
        // Now Node recovers and calls listen(): next backoff step must connect and deliver `hello`.
        let listener = start_listening_unix(fd);
        let accept = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut got = [0u8; 5];
            sock.read_exact(&mut got).await.unwrap();
            got
        });
        tokio::time::advance(std::time::Duration::from_millis(300)).await;
        let (_r, _w) = fut.await.expect("open_unix must recover once listener accepts after 3.2 s stall");
        assert_eq!(&accept.await.unwrap(), b"hello");

        // 2. Persistently unlistening socket exhausts the ~5 s retry budget cleanly (bounded cap).
        let stuck = dir.path().join("virtual-stall-exhaust.sock");
        let _stuck_fd = bind_unlistening_unix(&stuck);
        let err = crate::net::open_unix(stuck.to_str().unwrap(), b"hello").await.err().expect("must fail after retry cap");
        assert!(err.contains("Connection refused") || err.contains("refused"), "unexpected error: {err}");

        // 3. Routed worker socket has a short retry budget (~315 ms), much shorter than the ~5 s Node budget.
        let stale = dir.path().join("virtual-routed-stale.sock");
        let _stale_fd = bind_unlistening_unix(&stale);
        let before = tokio::time::Instant::now();
        assert!(crate::net::open_unix_routed(stale.to_str().unwrap(), b"hello").await.is_err());
        let elapsed = before.elapsed();
        assert!(elapsed >= std::time::Duration::from_millis(300) && elapsed < std::time::Duration::from_secs(1), "routed retry budget should be ~315 ms, got {elapsed:?}");
    });
}

#[cfg(unix)]
#[test]
fn istream_hand_exits_immediately_on_stream_reset_during_econnrefused_retry() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let b_accept = b.clone();
        let taken = tokio::spawn(async move { b_accept.accept().await.unwrap().await.unwrap() });
        let conn_id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let _theirs = taken.await.unwrap();
        let opened = inner.run("conn.openBi", json!({ "id": conn_id }), None).await.unwrap();
        let stream_id = opened.json["id"].as_u64().unwrap();

        // Bound-but-unlistening socket would otherwise retry for ~5 s.
        let unlistening = dir.path().join("hand-reset.sock");
        let _fd = bind_unlistening_unix(&unlistening);

        let hand_inner = inner.clone();
        let path_str = unlistening.to_str().unwrap().to_string();
        let hand_task = tokio::spawn(async move {
            hand_inner.run("istream.hand", json!({ "id": stream_id, "path": path_str }), Some(vec![0u8; 17])).await
        });

        // Yield so istream.hand enters its connect_unix retry loop, then reset the stream; it must abort
        // well before the ~5 s retry cap.
        tokio::task::yield_now().await;
        inner.run("istream.reset", json!({ "id": stream_id, "code": 0 }), None).await.unwrap();
        let res = tokio::time::timeout(std::time::Duration::from_secs(2), hand_task)
            .await
            .expect("istream.hand must exit promptly on stream reset instead of waiting 5 s")
            .unwrap();
        assert!(res.is_err());
    });
}

#[cfg(unix)]
#[test]
fn conn_hand_exits_immediately_on_conn_close_during_econnrefused_retry() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let b_accept = b.clone();
        let taken = tokio::spawn(async move { b_accept.accept().await.unwrap().await.unwrap() });
        let conn_id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();

        let unlistening = dir.path().join("conn-hand-close.sock");
        let _fd = bind_unlistening_unix(&unlistening);

        let hand_inner = inner.clone();
        let path_str = unlistening.to_str().unwrap().to_string();
        let handing = tokio::spawn(async move {
            hand_inner.run("conn.hand", json!({ "id": conn_id, "path": path_str }), None).await
        });

        let (mut send0, _recv0) = theirs.open_bi().await.unwrap();
        send0.write_all(b"{\"hello\":1}\n").await.unwrap();
        send0.finish().unwrap();

        // Wait deterministically until conn.hand has accepted stream 0 and registered its IStream handle
        // (so its spawned task is actively inside open_unix's ~5 s retry loop).
        let stream_registered = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if inner.handles.lock().unwrap().values().any(|h| matches!(h, crate::Handle::IStream(_))) {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(stream_registered.is_ok(), "conn.hand must accept and register stream 0");

        theirs.close(0u32.into(), b"peer gone");
        tokio::time::timeout(std::time::Duration::from_secs(2), handing)
            .await
            .expect("conn.hand must finish promptly when peer closes during ECONNREFUSED retry")
            .unwrap()
            .unwrap();
        let stream_cleared = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if !inner.handles.lock().unwrap().values().any(|h| matches!(h, crate::Handle::IStream(_))) {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(stream_cleared.is_ok(), "spawned stream handoff task must abort retry and drop IStream promptly on conn.closed()");
        let _ = (a, b);
    });
}

#[cfg(unix)]
#[test]
fn conn_hand_sends_skip_on_delivery_failure_and_closes_when_unreachable() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let dial = || {
            let (inner, a, b, addr, alpn) = (inner.clone(), a.clone(), b.clone(), addr.clone(), alpn.clone());
            async move {
                let taken = tokio::spawn(async move { b.accept().await.unwrap().await.unwrap() });
                let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
                (id, taken.await.unwrap())
            }
        };

        // Case 1: index == 0 fails (path unreachable) -> connection is closed rather than hung.
        {
            let (id, theirs) = dial().await;
            let missing = dir.path().join("case1-missing.sock");
            let handing = {
                let inner = inner.clone();
                let a = json!({ "id": id, "path": missing.to_str().unwrap() });
                tokio::spawn(async move { inner.run("conn.hand", a, None).await })
            };
            let (mut send, _recv) = theirs.open_bi().await.unwrap();
            send.write_all(b"{\"hello\":1}\n").await.unwrap();
            send.finish().unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(2), theirs.closed())
                .await
                .expect("index 0 failure must close QUIC connection");
            handing.await.unwrap().unwrap();
        }

        // Case 2: index > 0 fails and path is permanently unreachable -> connection is closed.
        {
            let (id, theirs) = dial().await;
            let node = dir.path().join("case2-node.sock");
            let (said_to, mut said) = tokio::sync::mpsc::unbounded_channel();
            let node_task = taking_streams(tokio::net::UnixListener::bind(&node).unwrap(), "node", said_to);
            let handing = {
                let inner = inner.clone();
                let a = json!({ "id": id, "path": node.to_str().unwrap() });
                tokio::spawn(async move { inner.run("conn.hand", a, None).await })
            };
            let (mut send0, mut recv0) = theirs.open_bi().await.unwrap();
            send0.write_all(b"{\"hello\":1}\n").await.unwrap();
            send0.finish().unwrap();
            assert_eq!(String::from_utf8(recv0.read_to_end(1 << 16).await.unwrap()).unwrap(), "node");
            assert_eq!(said.recv().await.unwrap().2, 0);

            node_task.abort();
            let _ = node_task.await;
            std::fs::remove_file(&node).unwrap();

            let (mut send1, _recv1) = theirs.open_bi().await.unwrap();
            send1.write_all(b"{\"method\":\"GET\",\"path\":\"/lost\"}\n").await.unwrap();
            send1.finish().unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(2), theirs.closed())
                .await
                .expect("unreachable path on index > 0 must close QUIC connection");
            handing.await.unwrap().unwrap();
        }

        // Case 3: routed stream succeeds at front, but tell_unix(node, skip) fails -> connection is closed.
        {
            let (id, theirs) = dial().await;
            let node = dir.path().join("case3-node.sock");
            let serve = dir.path().join("case3-serve.sock");
            let (said_to, mut said) = tokio::sync::mpsc::unbounded_channel();
            let node_task = taking_streams(tokio::net::UnixListener::bind(&node).unwrap(), "node", said_to.clone());
            let _serve_task = taking_streams(tokio::net::UnixListener::bind(&serve).unwrap(), "served", said_to);
            let handing = {
                let inner = inner.clone();
                let a = json!({ "id": id, "path": node.to_str().unwrap(), "front": [serve.to_str().unwrap()], "routes": ["GET /served"] });
                tokio::spawn(async move { inner.run("conn.hand", a, None).await })
            };
            let (mut send0, mut recv0) = theirs.open_bi().await.unwrap();
            send0.write_all(b"{\"hello\":1}\n").await.unwrap();
            send0.finish().unwrap();
            assert_eq!(String::from_utf8(recv0.read_to_end(1 << 16).await.unwrap()).unwrap(), "node");
            assert_eq!(said.recv().await.unwrap().2, 0);

            node_task.abort();
            let _ = node_task.await;
            std::fs::remove_file(&node).unwrap();

            let (mut send1, _recv1) = theirs.open_bi().await.unwrap();
            send1.write_all(b"{\"method\":\"GET\",\"path\":\"/served\"}\n").await.unwrap();
            send1.finish().unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(2), theirs.closed())
                .await
                .expect("failed skip after routed stream must close QUIC connection");
            handing.await.unwrap().unwrap();
        }

        // Case 4: index > 0 delivery fails transiently, path recovers for skip -> kind 3 skip frame sent and next stream delivered.
        {
            let (id, theirs) = dial().await;
            let node = dir.path().join("case4-node.sock");
            let (said_to, mut said) = tokio::sync::mpsc::unbounded_channel();
            let node_task = taking_streams(tokio::net::UnixListener::bind(&node).unwrap(), "node", said_to.clone());
            let handing = {
                let inner = inner.clone();
                let a = json!({ "id": id, "path": node.to_str().unwrap() });
                tokio::spawn(async move { inner.run("conn.hand", a, None).await })
            };
            let (mut send0, mut recv0) = theirs.open_bi().await.unwrap();
            send0.write_all(b"{\"hello\":1}\n").await.unwrap();
            send0.finish().unwrap();
            assert_eq!(String::from_utf8(recv0.read_to_end(1 << 16).await.unwrap()).unwrap(), "node");
            assert_eq!(said.recv().await.unwrap(), ("node", 2, 0, b"{\"hello\":1}\n".to_vec()));

            // Stop listening while keeping a bound (unlistening) socket so open_unix exhausts retries and resets stream 1.
            node_task.abort();
            let _ = node_task.await;
            let unlistening_fd = bind_unlistening_unix(&node);

            let (mut send1, mut recv1) = theirs.open_bi().await.unwrap();
            send1.write_all(b"{\"method\":\"GET\",\"path\":\"/drop\"}\n").await.unwrap();
            send1.finish().unwrap();
            // Once stream 1 is reset, open_unix has failed and skip_or_close is about to tell_unix(node, skip).
            assert!(recv1.read_to_end(1 << 16).await.is_err());

            let _node_back = taking_streams(start_listening_unix(unlistening_fd), "node", said_to);
            let skip_msg = tokio::time::timeout(std::time::Duration::from_secs(2), said.recv())
                .await
                .expect("skip frame must arrive")
                .unwrap();
            assert_eq!(skip_msg, ("node", 3, 1, vec![]));

            // Subsequent stream (index 2) continues to be delivered normally on the same connection.
            let (mut send2, mut recv2) = theirs.open_bi().await.unwrap();
            send2.write_all(b"{\"method\":\"GET\",\"path\":\"/after\"}\n").await.unwrap();
            send2.finish().unwrap();
            assert_eq!(String::from_utf8(recv2.read_to_end(1 << 16).await.unwrap()).unwrap(), "node");
            assert_eq!(said.recv().await.unwrap(), ("node", 2, 2, b"{\"method\":\"GET\",\"path\":\"/after\"}\n".to_vec()));

            theirs.close(0u32.into(), b"bye");
            handing.await.unwrap().unwrap();
        }
    });
}

#[test]
fn lets_a_closed_connection_and_its_streams_go() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        // The other end kept, so its close is sent rather than its endpoint gone.
        let taking = b.clone();
        let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
        let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();
        let opened = inner.run("conn.openBi", json!({ "id": id }), None).await.unwrap();
        let stream = opened.json["id"].as_u64().unwrap();
        assert!(matches!(inner.handle(stream), Ok(Handle::IStream(_))));
        let remote = inner.run_sync("conn.remoteId", &json!({ "id": id })).unwrap();
        let alpn = inner.run_sync("conn.alpn", &json!({ "id": id })).unwrap();
        assert_eq!(alpn, json!(hex::encode(b"stillfail/test")));
        theirs.close(7u32.into(), b"bye");
        for _ in 0..200 {
            if matches!(inner.handle(id), Ok(Handle::Gone { .. })) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        // Let go, its stream with it; what the core asks after still answers.
        assert!(matches!(inner.handle(id), Ok(Handle::Gone { .. })));
        assert!(inner.handle(stream).is_err());
        assert_eq!(inner.run_sync("conn.closeReason", &json!({ "id": id })).unwrap(), json!({ "kind": "application", "reason": "bye", "text": "closed by peer: bye (code 7)" }));
        assert_eq!(inner.run_sync("conn.remoteId", &json!({ "id": id })).unwrap(), remote);
        assert_eq!(inner.run_sync("conn.alpn", &json!({ "id": id })).unwrap(), alpn);
        assert_eq!(inner.run_sync("conn.via", &json!({ "id": id })).unwrap(), Value::Null);
        assert!(inner.run_sync("conn.stats", &json!({ "id": id })).is_ok());
        assert_eq!(inner.run_sync("conn.paths", &json!({ "id": id })).unwrap(), json!([]));
        assert_eq!(inner.run("conn.closed", json!({ "id": id }), None).await.unwrap().json, json!({ "kind": "application", "reason": "bye", "text": "closed by peer: bye (code 7)" }));
        assert!(inner.run("conn.openBi", json!({ "id": id }), None).await.is_err());
        assert_eq!(inner.run("conn.acceptBi", json!({ "id": id }), None).await.unwrap().json, json!({ "end": true }));
    });
}

#[test]
fn forgets_closed_connections_and_endpoints_when_asked() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let dial = || {
            let (inner, a, b, addr, alpn) = (inner.clone(), a.clone(), b.clone(), addr.clone(), alpn.clone());
            async move {
                let taken = tokio::spawn(async move { b.accept().await.unwrap().await.unwrap() });
                let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
                (id, taken.await.unwrap())
            }
        };

        // Closed by us, live with a stream open: let go at once, and its close later keeps nothing of it.
        let (id, theirs) = dial().await;
        let stream = inner.run("conn.openBi", json!({ "id": id }), None).await.unwrap().json["id"].as_u64().unwrap();
        assert!(matches!(inner.handle(stream), Ok(Handle::IStream(_))));
        inner.run("conn.close", json!({ "id": id, "code": 3, "reason": "done", "forget": true }), None).await.unwrap();
        theirs.closed().await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(inner.handle(id).is_err());
        assert!(inner.handle(stream).is_err());
        assert!(inner.run("conn.close", json!({ "id": id, "forget": true }), None).await.is_err());

        // Closed by the peer first: what was kept of it goes when the core is done with it.
        let (id, theirs) = dial().await;
        theirs.close(7u32.into(), b"bye");
        for _ in 0..200 {
            if matches!(inner.handle(id), Ok(Handle::Gone { .. })) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(matches!(inner.handle(id), Ok(Handle::Gone { .. })));
        inner.run("conn.close", json!({ "id": id, "forget": true }), None).await.unwrap();
        assert!(inner.handle(id).is_err());

        // Not a connection: refused, and kept.
        let other = inner.keep(Handle::Unbound { id: "x".into() });
        assert!(inner.run("conn.close", json!({ "id": other, "forget": true }), None).await.is_err());
        assert!(matches!(inner.handle(other), Ok(Handle::Unbound { .. })));

        // An endpoint let go as it closes, and one closed before let go after.
        let endpoint = inner.keep(Handle::Endpoint(bind(vec![]).await.unwrap(), Arc::default()));
        inner.run("iroh.close", json!({ "id": endpoint, "forget": true }), None).await.unwrap();
        assert!(inner.handle(endpoint).is_err());
        let endpoint = inner.keep(Handle::Endpoint(bind(vec![]).await.unwrap(), Arc::default()));
        inner.run("iroh.close", json!({ "id": endpoint }), None).await.unwrap();
        assert!(matches!(inner.handle(endpoint), Ok(Handle::Unbound { .. })));
        inner.run("iroh.close", json!({ "id": endpoint, "forget": true }), None).await.unwrap();
        assert!(inner.handle(endpoint).is_err());
    });
}

#[cfg(unix)]
#[test]
fn closing_a_connection_stops_a_half_open_piped_socket() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taking = b.clone();
        let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
        let id = inner.keep_conn(a.connect(addr, &alpn).await.unwrap());
        let theirs = taken.await.unwrap();
        let stream = inner.run("conn.openBi", json!({ "id": id }), None).await.unwrap().json["id"].as_u64().unwrap();
        let (ours, node) = tokio::net::UnixStream::pair().unwrap();
        let (read, write) = ours.into_split();
        let socket = inner.keep(Handle::tcp(read, write));
        let piping = {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("istream.pipe", json!({ "id": stream, "to": socket }), None).await })
        };
        let (mut _node_read, mut node_write) = node.into_split();
        node_write.write_all(&[0, 0, 0, 1, 9]).await.unwrap();
        let _peer = theirs.accept_bi().await.unwrap();
        // Even while Node keeps its Unix socket open, closing the connection ends the pipe.
        theirs.close(0u32.into(), b"bye");
        piping.await.unwrap().unwrap();
        assert!(inner.handle(stream).is_err());
    });
}

#[test]
fn puts_a_transcript_away_in_segments_and_reads_it_back_whole() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().join("shell"), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    let at = |p: &str| dir.path().join(p).display().to_string();
    let run = |op: &str, a: Value| shell.runtime.block_on(inner.run(op, a, None)).map(|answer| answer.json);
    let sizes = |v: &Value| v["frames"].as_array().unwrap().iter().map(|f| f[1].as_u64().unwrap()).collect::<Vec<_>>();
    // The frames as a table lists them: [at, packed, size].
    let listed = |v: &Value| {
        let mut from = 0;
        Value::Array(v["frames"].as_array().unwrap().iter().map(|f| {
            let (packed, size) = (f[0].as_u64().unwrap(), f[1].as_u64().unwrap());
            from += packed;
            json!([from - packed, packed, size])
        }).collect())
    };
    // Where each segment ends, 8 bytes at most: at its last line's end, at 8 where a line is longer, one made only
    // once more than 8 came (exactly 8: one; nothing: one, empty).
    for (content, want) in [
        (&b"abcdefg\n"[..], vec![8]),
        (b"abc\ndefgh", vec![4, 5]),
        (b"abcdefghijklmnopqrst", vec![8, 8, 4]),
        (b"", vec![0]),
        (b"1234567\n12345678", vec![8, 8]),
        (b"a\nb\nc\nd\ne\nf\ng\nh\n", vec![8, 8]),
        ("中文\n😀😀\n".as_bytes(), vec![7, 8, 1]),
    ] {
        std::fs::write(at("t.jsonl"), content).unwrap();
        let made = run("zstd.segments", json!({ "path": at("t.jsonl"), "out": at("t.zst"), "segment": 8 })).unwrap();
        assert_eq!(sizes(&made), want, "{content:?}");
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(at("t.zst")).unwrap().permissions()) & 0o777, 0o600);
        // Each frame level 3 with its checksum, one stream to any zstd reader.
        let packed = std::fs::read(at("t.zst")).unwrap();
        assert_eq!(zstd::decode_all(packed.as_slice()).unwrap(), content);
        assert_ne!(packed[4] & 4, 0, "checksummed");
        let checked = run("zstd.check", json!({ "path": at("t.zst"), "frames": listed(&made), "same": at("t.jsonl") })).unwrap();
        use sha2::Digest;
        assert_eq!(checked, json!({ "size": content.len(), "sha256": hex::encode(sha2::Sha256::digest(content)) }));
    }
    // Compared with a file that changed meanwhile: how.
    let content: Vec<u8> = (0..5000u32).map(|i| if i % 97 == 96 { b'\n' } else { b'a' + (i % 26) as u8 }).collect();
    std::fs::write(at("t.jsonl"), &content).unwrap();
    let made = run("zstd.segments", json!({ "path": at("t.jsonl"), "out": at("t.zst"), "segment": 1000 })).unwrap();
    assert!(sizes(&made).len() >= 5);
    let check = |same: &str| run("zstd.check", json!({ "path": at("t.zst"), "frames": listed(&made), "same": at(same) })).unwrap();
    std::fs::write(at("short"), &content[..4000]).unwrap();
    assert_eq!(check("short"), json!({ "differs": "shortened" }));
    let mut longer = content.clone();
    longer.push(b'x');
    std::fs::write(at("longer"), &longer).unwrap();
    assert_eq!(check("longer"), json!({ "differs": "changed" }));
    let mut other = content.clone();
    other[4321] ^= 1;
    std::fs::write(at("other"), &other).unwrap();
    assert_eq!(check("other"), json!({ "differs": "changed" }));
    // Restored: written whole, 0600, as the frames hold it; without a table too.
    let whole = run("zstd.check", json!({ "path": at("t.zst"), "frames": listed(&made), "into": at("back") })).unwrap();
    assert_eq!((whole["size"].as_u64(), std::fs::read(at("back")).unwrap()), (Some(5000), content.clone()));
    assert_eq!(run("zstd.check", json!({ "path": at("t.zst"), "into": at("back2") })).unwrap(), whole);
    assert_eq!(std::fs::read(at("back2")).unwrap(), content);
    // Put away again from what zstd frames hold: one frame, several, with a skippable frame among them.
    let mut old = zstd::encode_all(&content[..3000], 19).unwrap();
    old.extend([0x5e, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
    old.extend(zstd::encode_all(&content[3000..], 1).unwrap());
    std::fs::write(at("old.zst"), &old).unwrap();
    let again = run("zstd.segments", json!({ "path": at("old.zst"), "unzstd": true, "out": at("new.zst"), "segment": 1000 })).unwrap();
    assert_eq!(sizes(&again), sizes(&made));
    assert_eq!(run("zstd.check", json!({ "path": at("new.zst"), "frames": listed(&again) })).unwrap(), whole);
    assert_eq!(run("zstd.check", json!({ "path": at("old.zst") })).unwrap(), whole);
    // A frame cut (its checksum's last byte), no frame at all, bytes after a frame within its place, a size the
    // table does not say: none read as whole.
    let one = {
        let mut z = zstd::bulk::Compressor::new(3).unwrap();
        z.set_parameter(zstd::zstd_safe::CParameter::ChecksumFlag(true)).unwrap();
        z.compress(b"the only copy of this history\n").unwrap()
    };
    std::fs::write(at("cut.zst"), &one[..one.len() - 1]).unwrap();
    assert!(run("zstd.check", json!({ "path": at("cut.zst") })).is_err());
    assert!(run("zstd.check", json!({ "path": at("cut.zst"), "frames": [[0, one.len() - 1, 30]] })).is_err());
    assert!(run("zstd.segments", json!({ "path": at("cut.zst"), "unzstd": true, "out": at("x.zst"), "segment": 8 })).is_err());
    assert!(run("zstd.check", json!({ "path": at("cut.zst"), "frames": [[0, 0, 0]] })).is_err());
    std::fs::write(at("empty.zst"), b"").unwrap();
    assert!(run("zstd.check", json!({ "path": at("empty.zst") })).is_err());
    assert!(run("zstd.segments", json!({ "path": at("empty.zst"), "unzstd": true, "out": at("x.zst"), "segment": 8 })).is_err());
    let mut trailing = one.clone();
    trailing.extend(b"xy");
    std::fs::write(at("trailing.zst"), &trailing).unwrap();
    assert!(run("zstd.check", json!({ "path": at("trailing.zst"), "frames": [[0, trailing.len(), 30]] })).is_err());
    std::fs::write(at("one.zst"), &one).unwrap();
    assert!(run("zstd.check", json!({ "path": at("one.zst"), "frames": [[0, one.len(), 31]] })).is_err());
    assert_eq!(run("zstd.check", json!({ "path": at("one.zst"), "frames": [[0, one.len(), 30]] })).unwrap()["size"], json!(30));
    assert!(run("zstd.segments", json!({ "path": at("none"), "out": at("x.zst"), "segment": 8 })).is_err());
}


/// A remote screen's view at 60 frames a second over a real iroh connection on this machine, its frames as datagrams
/// (screen_dgram.rs) with 2% and then 5% of them lost on the way, with the parity made for that loss and with none:
/// how many frames came, how many were given up (a key frame asked for instead), how long each took to come.
#[test]
fn a_screens_frames_as_datagrams_come_through_loss_at_once() {
    use crate::screen_dgram::{KEYFRAME_FRAME, MediaIn, MediaOut, MediaRx, route};
    use std::collections::HashMap;
    use tokio::time::{Duration, Instant};

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    shell.runtime.block_on(async move {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taking = b.clone();
        let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
        let client = a.connect(addr, &alpn).await.unwrap();
        let station = taken.await.unwrap();
        assert!(client.max_datagram_size().unwrap() >= 1024);
        let slot = StdMutex::default();
        const FRAMES: u64 = 240;
        let mut report = Vec::new();
        for (token, (loss, parity)) in [(0.02, true), (0.02, false), (0.05, true), (0.05, false)].into_iter().enumerate() {
            let token = token as u32 + 1;
            let (mut csend, mut crecv) = client.open_bi().await.unwrap();
            let (route, rx) = route(&slot, &client, token).unwrap();
            let mut rx = MediaRx { media: MediaIn::new(token, true), rx, rx_done: false, _route: route };
            csend.write_all(b"{\"screen\":{}}\n").await.unwrap();
            let (mut ssend, mut srecv) = station.accept_bi().await.unwrap();
            let sent: Arc<StdMutex<HashMap<u64, Instant>>> = Arc::default();
            let want_key = Arc::new(std::sync::atomic::AtomicBool::new(false));
            // the station: its head, a config, then the frames, a key frame every 2 s or as asked
            let sending = {
                let (station, sent, want_key) = (station.clone(), sent.clone(), want_key.clone());
                tokio::spawn(async move {
                    let mut line = [0u8; 14];
                    srecv.read_exact(&mut line).await.unwrap();
                    let asked = want_key.clone();
                    tokio::spawn(async move {
                        let mut f = [0u8; 5];
                        while srecv.read_exact(&mut f).await.is_ok() {
                            if f == KEYFRAME_FRAME {
                                asked.store(true, Ordering::Relaxed);
                            }
                        }
                    });
                    let mut media = MediaOut::new(station, token).unwrap();
                    media.lose = Some((loss, 0x9e37_79b9_7f4a_7c15 ^ token as u64));
                    media.assumed_loss = Some(loss);
                    media.no_parity = !parity;
                    media.write(&mut ssend, b"{\"status\":200}\n").await.unwrap();
                    let config = br#"{"codec":"h264","width":1920,"height":1080}"#;
                    let mut f = vec![1u8];
                    f.extend((config.len() as u32).to_be_bytes());
                    f.extend(config);
                    media.write(&mut ssend, &f).await.unwrap();
                    let start = Instant::now();
                    for i in 0..FRAMES {
                        tokio::time::sleep_until(start + Duration::from_micros(16_667 * i)).await;
                        let key = i % 120 == 0 || want_key.swap(false, Ordering::Relaxed);
                        let len = if key { 90_000 } else { 9_000 + (i as usize * 7919) % 12_000 };
                        let mut body = vec![key as u8];
                        body.extend(i.to_be_bytes());
                        body.extend((0..len).map(|j| (j as u64 * 31 + i) as u8));
                        let mut f = vec![2u8];
                        f.extend((body.len() as u32).to_be_bytes());
                        f.extend(body);
                        sent.lock().unwrap().insert(i, Instant::now());
                        media.write(&mut ssend, &f).await.unwrap();
                    }
                    ssend.finish().unwrap();
                })
            };
            // the client: what a read gives, its frames taken apart
            let mut buf = vec![0u8; 64 * 1024];
            let mut bytes: Vec<u8> = Vec::new();
            let mut line = false;
            let mut got: Vec<(u64, bool, Duration)> = Vec::new();
            loop {
                if rx.media.at_boundary() {
                    rx.media.drain_into(&mut bytes);
                }
                if rx.media.take_keyframe(Instant::now()) {
                    csend.write_all(&KEYFRAME_FRAME).await.unwrap();
                }
                if !line {
                    if let Some(at) = bytes.iter().position(|&b| b == b'\n') {
                        bytes.drain(..=at);
                        line = true;
                    }
                }
                while line && bytes.len() >= 5 {
                    let len = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]) as usize;
                    if bytes.len() < 5 + len {
                        break;
                    }
                    if bytes[0] == 2 {
                        let i = u64::from_be_bytes(bytes[6..14].try_into().unwrap());
                        assert!(bytes[14..5 + len].iter().enumerate().all(|(j, &v)| v == (j as u64 * 31 + i) as u8), "frame {i} made whole as it was sent");
                        let at = sent.lock().unwrap()[&i];
                        got.push((i, bytes[5] & 1 == 1, at.elapsed()));
                    }
                    bytes.drain(..5 + len);
                }
                let deadline = rx.media.deadline();
                tokio::select! {
                    read = crecv.read(&mut buf) => match read.unwrap() {
                        Some(n) => {
                            let chunk = &buf[..n];
                            match rx.media.stream(chunk, Instant::now()) {
                                Some(b) => {
                                    bytes.extend_from_slice(&chunk[..b]);
                                    rx.media.drain_into(&mut bytes);
                                    bytes.extend_from_slice(&chunk[b..]);
                                }
                                None => bytes.extend_from_slice(chunk),
                            }
                        }
                        None => break,
                    },
                    d = rx.next() => rx.take_waiting(d, Instant::now()),
                    _ = crate::screen_dgram::until(deadline) => rx.media.tick(Instant::now()),
                }
            }
            sending.await.unwrap();
            // never a frame that lost the one before it: each a key frame or the one after the last given
            for w in got.windows(2) {
                assert!(w[1].1 || w[1].0 == w[0].0 + 1, "frame {} given after {}", w[1].0, w[0].0);
            }
            let mut ms: Vec<f64> = got.iter().map(|g| g.2.as_secs_f64() * 1000.0).collect();
            ms.sort_by(f64::total_cmp);
            let pct = |p: f64| if ms.is_empty() { f64::NAN } else { ms[((ms.len() - 1) as f64 * p).round() as usize] };
            let c = rx.media.counts;
            let line = format!(
                "loss {:.0}% parity {}: {}/{} frames ({:.1}%), {} given up, {} key frames asked, P50 {:.2} ms P99 {:.2} ms max {:.2} ms",
                loss * 100.0, if parity { "adaptive" } else { "none" }, got.len(), FRAMES, got.len() as f64 * 100.0 / FRAMES as f64, c.given_up, c.keyframes, pct(0.5), pct(0.99), pct(1.0)
            );
            eprintln!("{line}");
            report.push((loss, parity, got.len() as f64 / FRAMES as f64));
        }
        // with parity for the loss, nearly every frame comes; without, many are given up
        for (loss, parity, came) in &report {
            if *parity {
                assert!(*came >= if *loss < 0.03 { 0.97 } else { 0.93 }, "{loss} {came}");
            }
        }
        assert!(report[0].2 > report[1].2 && report[2].2 > report[3].2);
    });
}

/// With `control: true`, `ws.ping` sends a Ping frame and `ws.next` surfaces incoming Pong and Ping frames (while
/// tungstenite still replies with Pong to server Pings).
#[test]
fn ws_control_frames_and_ping_roundtrip() {
    use futures::StreamExt;
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value| {
        shell.call(id, op.into(), a.to_string().as_bytes(), None);
        let (json, error, _) = answer(id);
        assert_eq!(error, "", "{op}");
        serde_json::from_str::<Value>(&json).unwrap()
    };
    let (listener, addr) = shell.runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        (listener, addr)
    });
    let served = shell.runtime.spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
        // Receive client's ws.ping and reply with Pong.
        let got_ping = ws.next().await.unwrap().unwrap();
        match got_ping {
            Message::Ping(payload) => ws.send(Message::Pong(payload)).await.unwrap(),
            other => panic!("expected Ping from client, got {other:?}"),
        }
        // Send a server Ping and expect client's automatic Pong reply.
        ws.send(Message::Ping(Default::default())).await.unwrap();
        let got_pong = ws.next().await.unwrap().unwrap();
        assert!(matches!(got_pong, Message::Pong(_)), "expected Pong from client, got {got_pong:?}");
        // Wait for client close.
        let _ = ws.next().await;
    });
    let opened = call(98_001, "ws.open", json!({ "url": format!("ws://{addr}/"), "control": true }));
    let ws_id = opened["id"].as_u64().unwrap();
    call(98_002, "ws.ping", json!({ "id": ws_id }));
    assert_eq!(call(98_003, "ws.next", json!({ "id": ws_id })), json!({ "pong": true }));
    assert_eq!(call(98_004, "ws.next", json!({ "id": ws_id })), json!({ "ping": true }));
    call(98_005, "ws.close", json!({ "id": ws_id }));
    shell.runtime.block_on(served).unwrap();
}

/// Without `control`, Ping and Pong frames stay internal and `ws.next` skips straight to the next data frame.
#[test]
fn ws_without_control_skips_ping_and_pong_frames() {
    use futures::StreamExt;
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value| {
        shell.call(id, op.into(), a.to_string().as_bytes(), None);
        let (json, error, _) = answer(id);
        assert_eq!(error, "", "{op}");
        serde_json::from_str::<Value>(&json).unwrap()
    };
    let (listener, addr) = shell.runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        (listener, addr)
    });
    let served = shell.runtime.spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
        ws.send(Message::Ping(Default::default())).await.unwrap();
        ws.send(Message::Pong(Default::default())).await.unwrap();
        ws.send(Message::text("hi")).await.unwrap();
        let _ = ws.next().await;
    });
    let opened = call(98_011, "ws.open", json!({ "url": format!("ws://{addr}/") }));
    let ws_id = opened["id"].as_u64().unwrap();
    assert_eq!(call(98_012, "ws.next", json!({ "id": ws_id })), json!({ "text": "hi" }));
    call(98_013, "ws.close", json!({ "id": ws_id }));
    shell.runtime.block_on(served).unwrap();
}

/// A test's server on 127.0.0.1, its listener taken by `serve` on the shell's runtime; its address.
fn served<F, T>(shell: &Shell, serve: impl FnOnce(tokio::net::TcpListener) -> F) -> (std::net::SocketAddr, tokio::task::JoinHandle<T>)
where
    F: std::future::Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let listener = shell.runtime.block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
    let addr = listener.local_addr().unwrap();
    (addr, shell.runtime.spawn(serve(listener)))
}

/// What came of call `id` asked with `a`: its JSON, or its error.
fn asked(shell: &Shell, id: u64, op: &str, a: Value) -> Result<Value, String> {
    shell.call(id, op.into(), a.to_string().as_bytes(), None);
    let (json, error, _) = answer(id);
    if error.is_empty() { Ok(serde_json::from_str(&json).unwrap()) } else { Err(error) }
}

/// An HTTP request's head read off `socket`.
async fn head_of(socket: &mut tokio::net::TcpStream) -> String {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        request.push(socket.read_u8().await.unwrap());
    }
    String::from_utf8(request).unwrap()
}

/// The other side's Close frame reaches `ws.next` with its code and reason (the plane's 4000, a presence socket
/// replaced, and 4004, its station removed); one with none, and the socket's end after it, say only its end.
#[test]
fn a_close_frames_code_and_reason_reach_ws_next() {
    use tokio_tungstenite::tungstenite::protocol::CloseFrame;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let (addr, server) = served(&shell, |listener| async move {
        for frame in [Some((4000, "replaced")), Some((4004, "removed")), None] {
            let (socket, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
            ws.close(frame.map(|(code, reason)| CloseFrame { code: CloseCode::from(code), reason: reason.into() })).await.unwrap();
        }
    });
    for (n, said) in [(0, json!({ "end": true, "code": 4000, "reason": "replaced" })), (1, json!({ "end": true, "code": 4004, "reason": "removed" })), (2, json!({ "end": true }))] {
        let ws = asked(&shell, 96_000 + n * 10, "ws.open", json!({ "url": format!("ws://{addr}/v1/presence") })).unwrap()["id"].clone();
        assert_eq!(asked(&shell, 96_001 + n * 10, "ws.next", json!({ "id": ws })), Ok(said));
        assert_eq!(asked(&shell, 96_002 + n * 10, "ws.next", json!({ "id": ws })), Ok(json!({ "end": true })));
        asked(&shell, 96_003 + n * 10, "ws.close", json!({ "id": ws })).unwrap();
    }
    shell.runtime.block_on(server).unwrap();
}

/// A WebSocket whose Upgrade is never answered fails once its `timeoutMs` passed, directly and through an entry; one
/// cancelled while it waits (`fetch.cancel`) drops its socket, and nothing of it is kept.
#[test]
fn a_websocket_opening_ends_by_its_deadline_or_when_cancelled() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let (heard, mut hearing) = tokio::sync::mpsc::unbounded_channel();
    let (addr, _server) = served(&shell, |listener| async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let heard = heard.clone();
            tokio::spawn(async move {
                head_of(&mut socket).await;
                let _ = heard.send(());
                // Never answered; what the read ends with is the client's socket closing.
                let _ = socket.read_u8().await;
                let _ = heard.send(());
            });
        }
    });
    let entry = json!({ "host": "127.0.0.1", "port": addr.port() });
    for (id, a) in [(96_101, json!({ "url": format!("ws://{addr}/"), "timeoutMs": 150 })), (96_102, json!({ "url": "ws://cloud.invalid/", "entry": entry, "timeoutMs": 150 }))] {
        assert_eq!(asked(&shell, id, "ws.open", a), Err("websocket: open timed out within 150 ms".to_string()));
    }
    let kept = shell.inner.handles.lock().unwrap().len();
    shell.call(96_103, "ws.open".into(), json!({ "url": format!("ws://{addr}/") }).to_string().as_bytes(), None);
    shell.runtime.block_on(async {
        for _ in 0..5 {
            hearing.recv().await.unwrap();
        }
    });
    let cancel = || serde_json::from_slice::<Value>(&shell.call_sync("fetch.cancel", json!({ "id": 96_103 }).to_string().as_bytes())).unwrap();
    assert_eq!(cancel(), json!({ "value": true }));
    assert_eq!(answer(96_103).1, "cancelled");
    shell.runtime.block_on(hearing.recv()).unwrap();
    assert_eq!(cancel(), json!({ "value": false }));
    assert_eq!(shell.inner.handles.lock().unwrap().len(), kept);
}

/// `stream.open` given `timeoutMs` fails once its head has not come by then; `stream.read` given `stallMs` (or
/// `timeoutMs`) once its next piece has not.
#[test]
fn a_streams_head_and_pieces_end_by_their_deadlines() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let (addr, _server) = served(&shell, |listener| async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                if head_of(&mut socket).await.starts_with("GET /body") {
                    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\na").await.unwrap();
                }
                // Nothing more comes, and the socket stays open.
                let _ = socket.read_u8().await;
            });
        }
    });
    let at = |path: &str, within: Value| {
        let mut a = json!({ "url": format!("http://{addr}{path}"), "method": "GET", "headers": [] });
        a.as_object_mut().unwrap().extend(within.as_object().unwrap().clone());
        a
    };
    assert_eq!(asked(&shell, 96_201, "stream.open", at("/head", json!({ "timeoutMs": 150 }))), Err("no answer within 150 ms".to_string()));
    let stream = asked(&shell, 96_202, "stream.open", at("/body", json!({ "timeoutMs": 5000 }))).unwrap();
    assert_eq!((stream["status"].clone(), stream["redirected"].clone()), (json!(200), json!(false)));
    shell.call(96_203, "stream.read".into(), json!({ "id": stream["id"] }).to_string().as_bytes(), None);
    assert_eq!(answer(96_203).2.unwrap(), b"a");
    for (id, within) in [(96_204, json!({ "stallMs": 150 })), (96_205, json!({ "timeoutMs": 150 }))] {
        let mut a = json!({ "id": stream["id"] });
        a.as_object_mut().unwrap().extend(within.as_object().unwrap().clone());
        assert_eq!(asked(&shell, id, "stream.read", a), Err("nothing more came within 150 ms".to_string()));
    }
}

/// A 302 is answered as it came where `redirect` is not `"follow"` (said or not: `"manual"`), `redirected` false;
/// followed where it is, its target's answer `redirected`, for `fetch` and `stream.open` alike.
#[test]
fn redirects_are_followed_only_when_asked() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let (addr, _server) = served(&shell, |listener| async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                loop {
                    let head = head_of(&mut socket).await;
                    let answer: &[u8] = if head.starts_with("GET /from ") {
                        b"HTTP/1.1 302 Found\r\nLocation: /to\r\nContent-Length: 0\r\n\r\n"
                    } else {
                        b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nthere"
                    };
                    if socket.write_all(answer).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    let from = |redirect: Option<&str>| {
        let mut a = json!({ "url": format!("http://{addr}/from"), "method": "GET", "headers": [] });
        if let Some(r) = redirect {
            a["redirect"] = json!(r);
        }
        a
    };
    for (n, redirect) in [None, Some("manual")].into_iter().enumerate() {
        let n = n as u64 * 10;
        shell.call(96_301 + n, "fetch".into(), from(redirect).to_string().as_bytes(), None);
        let (said, error, body) = answer(96_301 + n);
        assert_eq!(error, "");
        let said: Value = serde_json::from_str(&said).unwrap();
        assert_eq!((said["status"].clone(), said["redirected"].clone(), body.unwrap()), (json!(302), json!(false), Vec::new()));
        let stream = asked(&shell, 96_302 + n, "stream.open", from(redirect)).unwrap();
        assert_eq!((stream["status"].clone(), stream["redirected"].clone()), (json!(302), json!(false)));
    }
    shell.call(96_321, "fetch".into(), from(Some("follow")).to_string().as_bytes(), None);
    let (said, error, body) = answer(96_321);
    assert_eq!(error, "");
    let said: Value = serde_json::from_str(&said).unwrap();
    assert_eq!((said["status"].clone(), said["redirected"].clone(), body.unwrap()), (json!(200), json!(true), b"there".to_vec()));
    let stream = asked(&shell, 96_322, "stream.open", from(Some("follow"))).unwrap();
    assert_eq!((stream["status"].clone(), stream["redirected"].clone()), (json!(200), json!(true)));
}

/// A WebSocket handshake refusal carries why the server refused it (Slack's `handshake-msg` header, Comma's JSON
/// `error`/`message`, or plain body text collapsed to one line and capped at 300 characters), while an empty body
/// keeps the bare `websocket refused (<status>)` form.
#[test]
fn ws_open_preserves_handshake_refusal_words() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let long_zh_body = format!("  {}\n\t{}  ", "冲突提示".repeat(80), "尾部");
    let expected_zh = format!("{}…", "冲突提示".repeat(80).chars().take(299).collect::<String>());
    let long_zh_for_server = long_zh_body.clone();
    let (addr, _server) = served(&shell, move |listener| {
        let long_zh = long_zh_for_server.clone();
        async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let long_zh = long_zh.clone();
                tokio::spawn(async move {
                    let head = head_of(&mut socket).await;
                    let answer: Vec<u8> = if head.starts_with("GET /comma-conflict ") {
                        let body = r#"{"error":"this still.fail workspace is connected to station Alpha already"}"#;
                        format!("HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).into_bytes()
                    } else if head.starts_with("GET /slack-header ") {
                        let body = r#"{"error":"ignored when handshake-msg is present"}"#;
                        format!("HTTP/1.1 403 Forbidden\r\nhandshake-msg:  too_many_websockets \r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).into_bytes()
                    } else if head.starts_with("GET /empty-502 ") {
                        b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
                    } else if head.starts_with("GET /long-utf8 ") {
                        format!("HTTP/1.1 409 Conflict\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{long_zh}", long_zh.len()).into_bytes()
                    } else {
                        let body = r#"{"message":"  line one\n\tline two  "}"#;
                        format!("HTTP/1.1 400 Bad Request\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).into_bytes()
                    };
                    let _ = socket.write_all(&answer).await;
                });
            }
        }
    });
    let open = |id: u64, path: &str| {
        asked(&shell, id, "ws.open", json!({ "url": format!("ws://{addr}{path}"), "headers": [] }))
    };
    assert_eq!(
        open(96_401, "/comma-conflict"),
        Err("websocket refused (409): this still.fail workspace is connected to station Alpha already".to_string())
    );
    assert_eq!(
        open(96_402, "/slack-header"),
        Err("websocket refused (403): too_many_websockets".to_string())
    );
    assert_eq!(
        open(96_403, "/empty-502"),
        Err("websocket refused (502)".to_string())
    );
    assert_eq!(
        open(96_404, "/long-utf8"),
        Err(format!("websocket refused (409): {expected_zh}"))
    );
    assert_eq!(
        open(96_405, "/message-field"),
        Err("websocket refused (400): line one line two".to_string())
    );
}

#[test]
fn iroh_insert_relay_preserves_entries_and_disabled_relays_applies() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value, bytes: Option<Vec<u8>>| {
        shell.call(id, op.into(), a.to_string().as_bytes(), bytes);
        let (json, error, _) = answer(id);
        assert_eq!(error, "", "{op}");
        serde_json::from_str::<Value>(&json).unwrap()
    };
    let r1 = "https://r1.invalid/";
    let r2 = "https://r2.invalid/";
    let entry1 = "https://entry1.invalid/";
    let entry2 = "https://entry2.invalid/";
    let bound = call(
        97_101,
        "iroh.bind",
        json!({
            "relayUrls": [r1, r2],
            "relayEntries": [{ "entry": entry1, "relay": r1 }],
            "alpns": [],
            "lookup": false,
            "relayOnly": true,
        }),
        Some(vec![9; 32]),
    );
    let ep = bound["id"].as_u64().unwrap();

    // Update entries, remove r1, re-insert r1, and verify the kept entries stay intact and disabledRelays succeeds.
    call(
        97_102,
        "iroh.setRelayEntries",
        json!({ "id": ep, "entries": [{ "entry": entry2, "relay": r1 }] }),
        None,
    );
    call(97_103, "iroh.removeRelay", json!({ "id": ep, "url": r1 }), None);
    call(97_104, "iroh.insertRelay", json!({ "id": ep, "url": r1 }), None);
    let peer = hex::encode(SecretKey::from_bytes(&[11; 32]).public().as_bytes());
    call(
        97_105,
        "iroh.disabledRelays",
        json!({ "id": ep, "peer": peer, "relays": [r2] }),
        None,
    );
    call(
        97_106,
        "iroh.disabledRelays",
        json!({ "id": ep, "peer": peer, "relays": [] }),
        None,
    );

    let (endpoint, kept) = match shell.inner.handles.lock().unwrap().get(&ep) {
        Some(Handle::Endpoint(endpoint, kept)) => (endpoint.clone(), kept.clone()),
        _ => panic!("expected endpoint handle"),
    };
    let kept_entries = shell.runtime.block_on(async { kept.entries.lock().await.clone() });
    assert_eq!(kept_entries.len(), 1);
    assert_eq!(kept_entries[0].0.to_string(), entry2);
    assert_eq!(kept_entries[0].1.to_string(), r1);
    let r1_url: iroh::RelayUrl = r1.parse().unwrap();
    let removed = shell.runtime.block_on(endpoint.remove_relay(&r1_url)).expect("r1 should be present after insertRelay");
    assert_eq!(removed.entries.len(), 1);
    assert_eq!(removed.entries[0].to_string(), entry2);

    call(97_107, "iroh.close", json!({ "id": ep, "forget": true }), None);
}

#[test]
fn tcp_close_aborts_blocked_tcp_read() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let (ours, _peer) = tokio::io::duplex(256);
        let (r, w) = tokio::io::split(ours);
        let conn = inner.keep(Handle::tcp(r, w));
        let Handle::Tcp { close, .. } = inner.handle(conn).unwrap() else { panic!("expected tcp handle") };

        let mut reader = std::pin::pin!(inner.run("tcp.read", json!({ "id": conn }), None));
        assert!(futures::poll!(reader.as_mut()).is_pending(), "tcp.read should park waiting for peer data");

        inner.run("tcp.close", json!({ "id": conn }), None).await.unwrap();
        assert!(close.is_closed(), "tcp.close must mark SocketClose closed");
        let err = tokio::time::timeout(std::time::Duration::from_secs(3), reader)
            .await
            .expect("tcp.read should return promptly after tcp.close")
            .err()
            .expect("tcp.read should fail on tcp.close");
        assert!(err.contains("closed"), "unexpected error: {err}");

        // Repeated tcp.close is idempotent and subsequent tcp.read fails with unknown handle.
        inner.run("tcp.close", json!({ "id": conn }), None).await.unwrap();
        let after = inner.run("tcp.read", json!({ "id": conn }), None).await.err().unwrap();
        assert!(after.contains("no handle"), "unexpected error after close: {after}");
    });
}

#[test]
fn tcp_close_aborts_backpressured_tcp_write() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let (ours, mut peer) = tokio::io::duplex(256);
        let (r, w) = tokio::io::split(ours);
        let conn = inner.keep(Handle::tcp(r, w));
        let Handle::Tcp { close, .. } = inner.handle(conn).unwrap() else { panic!("expected tcp handle") };

        let payload = vec![0x5au8; 4096];
        let writer = {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("tcp.write", json!({ "id": conn }), Some(payload)).await })
        };
        // Read 1 byte from peer to prove tcp.write has entered write_all and filled the 256-byte duplex.
        let mut first = [0u8; 1];
        tokio::time::timeout(std::time::Duration::from_secs(3), peer.read_exact(&mut first))
            .await
            .expect("tcp.write should start writing into duplex")
            .unwrap();
        assert_eq!(first, [0x5a]);
        tokio::task::yield_now().await;
        assert!(!writer.is_finished(), "tcp.write should block on duplex backpressure while peer stops reading");

        inner.run("tcp.close", json!({ "id": conn }), None).await.unwrap();
        assert!(close.is_closed(), "tcp.close must mark SocketClose closed");
        let err = tokio::time::timeout(std::time::Duration::from_secs(3), writer)
            .await
            .expect("tcp.write should return promptly after tcp.close")
            .unwrap()
            .err()
            .expect("tcp.write should fail on tcp.close");
        assert!(err.contains("closed"), "unexpected error: {err}");
    });
}

#[test]
fn tcp_close_aborts_queued_tcp_read_and_write_on_mutex_lock() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let (ours, _peer) = tokio::io::duplex(256);
        let (r, w) = tokio::io::split(ours);
        let conn = inner.keep(Handle::tcp(r, w));
        let Handle::Tcp { read, write, close } = inner.handle(conn).unwrap() else { panic!("expected tcp handle") };

        // Hold both mutex guards across tcp.close so tcp.read, tcp.write, and tcp.end can only complete via
        // the lock-wait `select!` on `close.cancelled()` (not by acquiring the lock after an earlier holder exits).
        let read_guard = read.lock().await;
        let write_guard = write.lock().await;

        let mut queued_read = std::pin::pin!(inner.run("tcp.read", json!({ "id": conn }), None));
        let mut queued_write = std::pin::pin!(inner.run("tcp.write", json!({ "id": conn }), Some(b"queued".to_vec())));
        let mut queued_end = std::pin::pin!(inner.run("tcp.end", json!({ "id": conn }), None));
        // Deterministically advance each future past handle lookup and into its lock-wait `select!`.
        assert!(futures::poll!(queued_read.as_mut()).is_pending());
        assert!(futures::poll!(queued_write.as_mut()).is_pending());
        assert!(futures::poll!(queued_end.as_mut()).is_pending());

        inner.run("tcp.close", json!({ "id": conn }), None).await.unwrap();
        assert!(close.is_closed());

        let read_err = tokio::time::timeout(std::time::Duration::from_secs(3), queued_read)
            .await
            .expect("queued tcp.read should abort while read lock is still held")
            .err()
            .expect("queued tcp.read should fail on tcp.close");
        let write_err = tokio::time::timeout(std::time::Duration::from_secs(3), queued_write)
            .await
            .expect("queued tcp.write should abort while write lock is still held")
            .err()
            .expect("queued tcp.write should fail on tcp.close");
        let end_res = tokio::time::timeout(std::time::Duration::from_secs(3), queued_end)
            .await
            .expect("queued tcp.end should return promptly while write lock is still held");
        assert!(read_err.contains("closed"), "unexpected read error: {read_err}");
        assert!(write_err.contains("closed"), "unexpected write error: {write_err}");
        assert!(end_res.is_ok(), "queued tcp.end should succeed on tcp.close: {:?}", end_res.err());

        drop((read_guard, write_guard));
    });
}

#[test]
fn tcp_end_preserves_half_close_for_in_flight_tcp_read() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let conn = inner.run("tcp.open", json!({ "port": port }), None).await.unwrap().json["id"].as_u64().unwrap();
        let (peer, _) = listener.accept().await.unwrap();
        let (mut peer_read, mut peer_write) = peer.into_split();
        let Handle::Tcp { close, .. } = inner.handle(conn).unwrap() else { panic!("expected tcp handle") };

        let mut reader = std::pin::pin!(inner.run("tcp.read", json!({ "id": conn }), None));
        assert!(futures::poll!(reader.as_mut()).is_pending(), "tcp.read should park waiting for peer data");

        // Half-close write side; peer observes EOF, while in-flight tcp.read stays open.
        inner.run("tcp.end", json!({ "id": conn }), None).await.unwrap();
        assert!(!close.is_closed(), "tcp.end must not trigger SocketClose");
        let mut peer_eof = Vec::new();
        let n = tokio::time::timeout(std::time::Duration::from_secs(3), peer_read.read_to_end(&mut peer_eof))
            .await
            .expect("peer should observe EOF after tcp.end")
            .unwrap();
        assert_eq!(n, 0);
        assert!(futures::poll!(reader.as_mut()).is_pending(), "tcp.end must not cancel in-flight tcp.read");

        peer_write.write_all(b"after-half-close").await.unwrap();
        drop(peer_write);

        let first = tokio::time::timeout(std::time::Duration::from_secs(3), reader)
            .await
            .expect("in-flight tcp.read should receive peer data after tcp.end")
            .unwrap();
        let mut received = first.bytes.unwrap_or_default();
        if first.json.get("end") != Some(&json!(true)) {
            loop {
                let next = tokio::time::timeout(
                    std::time::Duration::from_secs(3),
                    inner.run("tcp.read", json!({ "id": conn }), None),
                )
                .await
                .expect("tcp.read should reach peer EOF")
                .unwrap();
                if let Some(chunk) = next.bytes {
                    received.extend_from_slice(&chunk);
                }
                if next.json.get("end") == Some(&json!(true)) {
                    break;
                }
            }
        }
        assert_eq!(received, b"after-half-close");

        inner.run("tcp.close", json!({ "id": conn }), None).await.unwrap();
        assert!(close.is_closed());
    });
}

#[test]
fn tcp_pipe_transfers_ownership_without_cancelling_stream() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let front = inner.run("tcp.listen", json!({ "port": 0 }), None).await.unwrap().json;
        let front_port = front["port"].as_u64().unwrap() as u16;
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_port = target.local_addr().unwrap().port();

        let client = tokio::net::TcpStream::connect(("127.0.0.1", front_port)).await.unwrap();
        let accepted = inner.run("tcp.accept", json!({ "id": front["id"] }), None).await.unwrap().json["id"].as_u64().unwrap();
        let opened = inner.run("tcp.open", json!({ "port": target_port }), None).await.unwrap().json["id"].as_u64().unwrap();
        let (server, _) = target.accept().await.unwrap();

        let Handle::Tcp { close: close_accepted, .. } = inner.handle(accepted).unwrap() else { panic!("expected tcp handle") };
        let Handle::Tcp { close: close_opened, .. } = inner.handle(opened).unwrap() else { panic!("expected tcp handle") };

        let piping = {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("tcp.pipe", json!({ "ids": [accepted, opened] }), None).await })
        };

        let (mut client_read, mut client_write) = client.into_split();
        let (mut server_read, mut server_write) = server.into_split();
        let forward: Vec<u8> = (0..262_144u32).map(|i| (i % 251) as u8).collect();
        let backward: Vec<u8> = (0..131_072u32).map(|i| ((i * 7) % 251) as u8).collect();

        let forward_expected = forward.clone();
        let send_forward = tokio::spawn(async move {
            client_write.write_all(&forward).await.unwrap();
            client_write.shutdown().await.unwrap();
        });
        let mut got_forward = Vec::new();
        tokio::time::timeout(std::time::Duration::from_secs(3), server_read.read_to_end(&mut got_forward))
            .await
            .expect("forward pipe transfer should finish")
            .unwrap();
        send_forward.await.unwrap();
        assert_eq!(got_forward, forward_expected);

        let backward_expected = backward.clone();
        let send_backward = tokio::spawn(async move {
            server_write.write_all(&backward).await.unwrap();
            server_write.shutdown().await.unwrap();
        });
        let mut got_backward = Vec::new();
        tokio::time::timeout(std::time::Duration::from_secs(3), client_read.read_to_end(&mut got_backward))
            .await
            .expect("backward pipe transfer should finish")
            .unwrap();
        send_backward.await.unwrap();
        assert_eq!(got_backward, backward_expected);

        let piped = tokio::time::timeout(std::time::Duration::from_secs(3), piping)
            .await
            .expect("tcp.pipe should finish")
            .unwrap()
            .unwrap()
            .json;
        assert_eq!(piped, json!({ "there": 262_144, "back": 131_072 }));
        assert!(!close_accepted.is_closed(), "tcp.pipe ownership transfer must not trigger SocketClose");
        assert!(!close_opened.is_closed(), "tcp.pipe ownership transfer must not trigger SocketClose");
        assert!(inner.run("tcp.read", json!({ "id": accepted }), None).await.is_err());
        assert!(inner.run("tcp.read", json!({ "id": opened }), None).await.is_err());
    });
}

/// Many connections piped at once: each client gets its own bytes back, reversed by the server once the client ended its
/// side, then a word, then the end. No byte of one goes to another.
#[test]
fn tcp_pipe_keeps_many_connections_apart() {
    const MANY: usize = 24;
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let front = inner.run("tcp.listen", json!({ "port": 0 }), None).await.unwrap().json;
        let front_port = front["port"].as_u64().unwrap() as u16;
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_port = target.local_addr().unwrap().port();
        let serving = tokio::spawn(async move {
            let mut served = Vec::new();
            for _ in 0..MANY {
                let (mut socket, _) = target.accept().await.unwrap();
                served.push(tokio::spawn(async move {
                    let mut got = Vec::new();
                    socket.read_to_end(&mut got).await.unwrap();
                    got.reverse();
                    got.extend_from_slice(b"|done");
                    socket.write_all(&got).await.unwrap();
                    socket.shutdown().await.unwrap();
                }));
            }
            for one in served { one.await.unwrap(); }
        });
        let sent = |i: usize| -> Vec<u8> {
            // (a megabyte on every third, past what the sockets between hold)
            let length = if i % 3 == 0 { 1 << 20 } else { 1000 + i };
            let mut state = i as u32 + 1;
            (0..length).map(|_| { state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223); (state >> 24) as u8 }).collect()
        };
        // (every client is connected and has begun before any is piped)
        let begun = Arc::new(tokio::sync::Barrier::new(MANY + 1));
        let clients: Vec<_> = (0..MANY).map(|i| {
            let (bytes, begun) = (sent(i), begun.clone());
            tokio::spawn(async move {
                let (mut read, mut write) = tokio::net::TcpStream::connect(("127.0.0.1", front_port)).await.unwrap().into_split();
                write.write_all(&bytes[..500]).await.unwrap();
                begun.wait().await;
                let sending = async {
                    write.write_all(&bytes[500..]).await.unwrap();
                    write.shutdown().await.unwrap();
                };
                let mut got = Vec::new();
                let (_, read) = tokio::join!(sending, read.read_to_end(&mut got));
                read.unwrap();
                got
            })
        }).collect();
        // (a client that fails before it has begun leaves the others waiting for it: the bound is on all of it)
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            begun.wait().await;
            let mut piping = Vec::new();
            for _ in 0..MANY {
                let accepted = inner.run("tcp.accept", json!({ "id": front["id"] }), None).await.unwrap().json["id"].clone();
                let opened = inner.run("tcp.open", json!({ "port": target_port }), None).await.unwrap().json["id"].clone();
                let inner = inner.clone();
                piping.push(tokio::spawn(async move { inner.run("tcp.pipe", json!({ "ids": [accepted, opened] }), None).await.unwrap().json }));
            }
            for (i, client) in clients.into_iter().enumerate() {
                let mut want = sent(i);
                want.reverse();
                want.extend_from_slice(b"|done");
                let got = client.await.unwrap();
                assert!(got == want, "connection {i}: {} bytes of {}, first other at {:?}", got.len(), want.len(), got.iter().zip(&want).position(|(a, b)| a != b));
            }
            serving.await.unwrap();
            let mut carried = Vec::new();
            for pipe in piping {
                let said = pipe.await.unwrap();
                let there = said["there"].as_u64().unwrap();
                assert_eq!(said["back"].as_u64().unwrap(), there + 5);
                carried.push(there);
            }
            carried.sort();
            let mut lengths: Vec<u64> = (0..MANY).map(|i| sent(i).len() as u64).collect();
            lengths.sort();
            assert_eq!(carried, lengths);
        })
        .await
        .expect("every client begins, and every pipe ends");
    });
}

#[test]
fn tcp_close_stops_mesh_subscribe_without_tearing_partial_write() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let kept = Arc::new(crate::iroh_ops::Kept::default());
        let ep_id = inner.keep(Handle::Endpoint(endpoint, kept.clone()));

        let (ours, peer) = tokio::io::duplex(64);
        let (r, w) = tokio::io::split(ours);
        let sock_id = inner.keep(Handle::tcp(r, w));
        let Handle::Tcp { write: sock_write, close: sock_close, .. } = inner.handle(sock_id).unwrap() else {
            panic!("expected tcp handle");
        };
        let write_weak = Arc::downgrade(&sock_write);

        // Subscribe and consume the initial snapshot line so the subscription task parks in `changed.changed()`.
        inner.run("iroh.meshSubscribe", json!({ "id": ep_id, "socket": sock_id }), None).await.unwrap();
        let mut peer = tokio::io::BufReader::new(peer);
        let mut initial = String::new();
        tokio::time::timeout(std::time::Duration::from_secs(3), tokio::io::AsyncBufReadExt::read_line(&mut peer, &mut initial))
            .await
            .expect("initial meshScopes snapshot should arrive")
            .unwrap();
        let parsed: Value = serde_json::from_str(&initial).unwrap();
        assert_eq!(parsed["event"], json!("meshScopes"));

        // Start a backpressured tcp.write that writes a partial JSON prefix into the 64-byte duplex and blocks.
        let prefix = vec![b'x'; 512];
        let writer = {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("tcp.write", json!({ "id": sock_id }), Some(prefix)).await })
        };
        // Drop the test's strong write ref so only tcp.write, handles, and meshSubscribe hold it.
        drop(sock_write);
        // Read 1 byte from peer to deterministically prove tcp.write has written a partial prefix and is parked
        // inside write_all on the 64-byte duplex (leaving > 384 bytes still unwritten).
        let mut first_prefix = [0u8; 1];
        tokio::time::timeout(std::time::Duration::from_secs(3), peer.read_exact(&mut first_prefix))
            .await
            .expect("tcp.write should begin writing partial prefix")
            .unwrap();
        assert_eq!(first_prefix, [b'x']);
        tokio::task::yield_now().await;
        assert!(!writer.is_finished(), "tcp.write should stay blocked on duplex backpressure");

        // Trigger a meshScopes update while tcp.write holds the lock, then close the socket.
        kept.mesh.notify_changed();
        tokio::task::yield_now().await;

        inner.run("tcp.close", json!({ "id": sock_id }), None).await.unwrap();
        assert!(sock_close.is_closed());
        let write_err = tokio::time::timeout(std::time::Duration::from_secs(3), writer)
            .await
            .expect("tcp.write should abort promptly on tcp.close")
            .unwrap()
            .err()
            .expect("tcp.write should fail on tcp.close");
        assert!(write_err.contains("closed"), "unexpected write error: {write_err}");

        // Trigger another meshScopes update after tcp.close and drain peer to EOF.
        kept.mesh.notify_changed();
        let mut drained = Vec::new();
        tokio::time::timeout(std::time::Duration::from_secs(3), peer.read_to_end(&mut drained))
            .await
            .expect("peer should reach clean EOF once subscription exits and releases SocketWrite")
            .unwrap();
        assert!(
            drained.iter().all(|&b| b == b'x'),
            "meshSubscribe must not append meshScopes onto torn prefix: {:?}",
            String::from_utf8_lossy(&drained)
        );
        assert_eq!(write_weak.strong_count(), 0, "meshSubscribe task must exit and release SocketWrite");

        inner.run("iroh.close", json!({ "id": ep_id, "forget": true }), None).await.unwrap();
    });
}

#[test]
fn tcp_close_stops_mesh_subscribe_while_scopes_lock_is_held() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let kept = Arc::new(crate::iroh_ops::Kept::default());
        let ep_id = inner.keep(Handle::Endpoint(endpoint, kept.clone()));

        let (ours, peer) = tokio::io::duplex(64);
        let (r, w) = tokio::io::split(ours);
        let sock_id = inner.keep(Handle::tcp(r, w));
        let Handle::Tcp { write: sock_write, close: sock_close, .. } = inner.handle(sock_id).unwrap() else {
            panic!("expected tcp handle");
        };
        let write_weak = Arc::downgrade(&sock_write);
        drop(sock_write);

        // Subscribe and consume the initial snapshot so the subscription task parks on `changed.changed()`.
        inner.run("iroh.meshSubscribe", json!({ "id": ep_id, "socket": sock_id }), None).await.unwrap();
        let mut peer = tokio::io::BufReader::new(peer);
        let mut initial = String::new();
        tokio::time::timeout(std::time::Duration::from_secs(3), tokio::io::AsyncBufReadExt::read_line(&mut peer, &mut initial))
            .await
            .expect("initial meshScopes snapshot should arrive")
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&initial).unwrap()["event"], json!("meshScopes"));

        // Hold `scopes` lock and wait deterministically for the subscription task to wake from `changed()` and
        // reach `scopes.lock().await`.
        let scopes_guard = kept.mesh.lock_scopes_for_test().await;
        let wait_notify = kept.mesh.scopes_lock_wait();
        let entering_scopes_lock = wait_notify.notified();
        tokio::pin!(entering_scopes_lock);
        entering_scopes_lock.as_mut().enable();
        kept.mesh.notify_changed();
        tokio::time::timeout(std::time::Duration::from_secs(3), entering_scopes_lock)
            .await
            .expect("meshSubscribe task should wake from changed() and reach scopes.lock()");

        // Close the socket while `scopes_guard` is still held: the outer select! must cancel `scopes.lock().await`
        // immediately and release `SocketWrite` so the peer observes clean EOF before `scopes_guard` is dropped.
        inner.run("tcp.close", json!({ "id": sock_id }), None).await.unwrap();
        assert!(sock_close.is_closed());

        let mut drained = Vec::new();
        tokio::time::timeout(std::time::Duration::from_secs(3), peer.read_to_end(&mut drained))
            .await
            .expect("peer should observe EOF while scopes lock is still held")
            .unwrap();
        assert!(drained.is_empty(), "no extra frame should be written after tcp.close");
        assert_eq!(write_weak.strong_count(), 0, "meshSubscribe task must drop SocketWrite while scopes lock is held");

        drop(scopes_guard);
        inner.run("iroh.close", json!({ "id": ep_id, "forget": true }), None).await.unwrap();
    });
}

#[test]
fn tcp_close_mesh_snapshot_checks_closed_after_acquiring_write_lock() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    shell.runtime.block_on(async move {
        let (ours, mut peer) = tokio::io::duplex(64);
        let (_, w) = tokio::io::split(ours);
        let write: crate::net::SocketWrite = Arc::new(tokio::sync::Mutex::new(Box::new(w)));
        let close = crate::net::SocketClose::new();

        // Hold the write lock so `write_mesh_snapshot` passes its entry `is_closed()` check and parks on
        // `write.lock().await`.
        let err = {
            let guard = write.lock().await;
            let mut send = std::pin::pin!(crate::iroh_ops::write_mesh_snapshot(&write, &close, vec![]));
            assert!(futures::poll!(send.as_mut()).is_pending());

            // Simulate the same-poll race: `tcp.close` flips `closed = true` and releases the write lock without the
            // outer select! polling `cancel` first. The post-lock `is_closed()` check must still reject the write.
            close.close();
            drop(guard);
            tokio::time::timeout(std::time::Duration::from_secs(3), send)
                .await
                .expect("write_mesh_snapshot should return promptly once lock is released")
                .expect_err("write_mesh_snapshot must abort after acquiring lock on closed socket")
        };
        assert!(err.contains("closed"), "unexpected error: {err}");

        drop(write);
        let mut drained = Vec::new();
        tokio::time::timeout(std::time::Duration::from_secs(3), peer.read_to_end(&mut drained))
            .await
            .expect("peer should observe EOF")
            .unwrap();
        assert!(drained.is_empty(), "closed socket must receive 0 bytes, got: {:?}", String::from_utf8_lossy(&drained));
    });
}

#[test]
fn fetch_race_post_body_sent_once_when_direct_stalls_and_entry_wins() {
    use std::sync::atomic::AtomicUsize;
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let server_cfg = Arc::new(crate::tls::server_tls_config(crate::tls::test_certs::LEAF_PEM, crate::tls::test_certs::LEAF_PKCS8_KEY, Some(&["http/1.1".into()])).unwrap());

    let (direct_port, entry_port, post_count, direct_closed) = shell.runtime.block_on(async {
        let direct_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct_port = direct_listener.local_addr().unwrap().port();
        let entry_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let entry_port = entry_listener.local_addr().unwrap().port();
        let post_count = Arc::new(AtomicUsize::new(0));

        // Direct stalls after TCP accept; must be closed when entry wins.
        let direct_closed = tokio::spawn(async move {
            let (mut tcp, _) = direct_listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            loop {
                match tcp.read(&mut buf).await {
                    Ok(0) | Err(_) => return true,
                    Ok(_) => continue,
                }
            }
        });

        let pc = post_count.clone();
        let sc = server_cfg.clone();
        tokio::spawn(async move {
            let (tcp, _) = entry_listener.accept().await.unwrap();
            let mut tls = TlsAcceptor::from(sc).accept(tcp).await.unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                let n = tls.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
                if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n")
                    && req.len() >= pos + 4 + 12
                {
                    break;
                }
            }
            let req_str = String::from_utf8_lossy(&req);
            assert!(req_str.starts_with("POST /post HTTP/1.1"), "unexpected request: {req_str}");
            assert!(req_str.ends_with("payload-once"), "missing body: {req_str}");
            pc.fetch_add(1, Ordering::SeqCst);
            tls.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nok-from-entry").await.unwrap();
            tls.shutdown().await.unwrap();
        });

        (direct_port, entry_port, post_count, direct_closed)
    });

    shell.call(
        98_001,
        "fetch".into(),
        json!({
            "url": format!("https://127.0.0.1:{direct_port}/post"),
            "method": "POST",
            "headers": [["content-type", "text/plain"]],
            "entry": { "host": "127.0.0.1", "port": entry_port },
            "race": true,
            "hedgeMs": 40,
            "caPem": crate::tls::test_certs::CA_PEM,
            "timeoutMs": 5000
        })
        .to_string()
        .as_bytes(),
        Some(b"payload-once".to_vec()),
    );
    let (json_out, err_out, body) = answer(98_001);
    assert_eq!(err_out, "", "raced fetch should succeed");
    let v: Value = serde_json::from_str(&json_out).unwrap();
    assert_eq!(v["status"], 200);
    assert_eq!(body.unwrap(), b"ok-from-entry");
    assert_eq!(post_count.load(Ordering::SeqCst), 1, "POST body must be sent strictly once");
    // timer: test assertion deadline verifying stalled direct socket closed
    assert!(shell.runtime.block_on(async { tokio::time::timeout(std::time::Duration::from_secs(2), direct_closed).await.unwrap().unwrap() }));
}

#[test]
fn stream_open_race_streams_chunks_over_winner() {
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let server_cfg = Arc::new(crate::tls::server_tls_config(crate::tls::test_certs::LEAF_PEM, crate::tls::test_certs::LEAF_PKCS8_KEY, Some(&["http/1.1".into()])).unwrap());

    let (closed_port, entry_port) = shell.runtime.block_on(async {
        let closed_port = {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            l.local_addr().unwrap().port()
        };
        let entry_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let entry_port = entry_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (tcp, _) = entry_listener.accept().await.unwrap();
            let mut tls = TlsAcceptor::from(server_cfg).accept(tcp).await.unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 512];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = tls.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
            }
            tls.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nstream-ok").await.unwrap();
            tls.shutdown().await.unwrap();
        });
        (closed_port, entry_port)
    });

    shell.call(
        98_010,
        "stream.open".into(),
        json!({
            "url": format!("https://127.0.0.1:{closed_port}/events"),
            "method": "GET",
            "entry": { "host": "127.0.0.1", "port": entry_port },
            "race": true,
            "hedgeMs": 5000,
            "caPem": crate::tls::test_certs::CA_PEM,
            "timeoutMs": 5000
        })
        .to_string()
        .as_bytes(),
        None,
    );
    let (open_json, err_out, _) = answer(98_010);
    assert_eq!(err_out, "");
    let opened: Value = serde_json::from_str(&open_json).unwrap();
    assert_eq!(opened["status"], 200);
    let sid = opened["id"].as_u64().unwrap();

    let mut collected = Vec::new();
    for seq in 1..=4u64 {
        shell.call(98_010 + seq, "stream.read".into(), json!({ "id": sid, "stallMs": 3000 }).to_string().as_bytes(), None);
        let (j, e, b) = answer(98_010 + seq);
        assert_eq!(e, "");
        if serde_json::from_str::<Value>(&j).unwrap().get("end") == Some(&json!(true)) {
            break;
        }
        collected.extend_from_slice(&b.unwrap());
    }
    assert_eq!(collected, b"stream-ok");
    shell.call(98_020, "stream.close".into(), json!({ "id": sid }).to_string().as_bytes(), None);
    assert_eq!(answer(98_020).1, "");
}

#[test]
fn ws_open_race_upgrade_sent_once_when_direct_stalls_and_entry_wins() {
    use futures::StreamExt;
    use std::sync::atomic::AtomicUsize;
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let server_cfg = Arc::new(crate::tls::server_tls_config(crate::tls::test_certs::LEAF_PEM, crate::tls::test_certs::LEAF_PKCS8_KEY, None).unwrap());

    let (direct_port, entry_port, upgrade_count, direct_closed) = shell.runtime.block_on(async {
        let direct_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct_port = direct_listener.local_addr().unwrap().port();
        let entry_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let entry_port = entry_listener.local_addr().unwrap().port();
        let upgrade_count = Arc::new(AtomicUsize::new(0));

        let direct_closed = tokio::spawn(async move {
            let (mut tcp, _) = direct_listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            loop {
                match tcp.read(&mut buf).await {
                    Ok(0) | Err(_) => return true,
                    Ok(_) => continue,
                }
            }
        });

        let uc = upgrade_count.clone();
        tokio::spawn(async move {
            let (tcp, _) = entry_listener.accept().await.unwrap();
            let tls = TlsAcceptor::from(server_cfg).accept(tcp).await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tls).await.unwrap();
            uc.fetch_add(1, Ordering::SeqCst);
            if let Some(Ok(Message::Text(t))) = ws.next().await {
                ws.send(Message::text(format!("echo:{t}"))).await.unwrap();
            }
            let _ = ws.next().await;
        });

        (direct_port, entry_port, upgrade_count, direct_closed)
    });

    shell.call(
        98_030,
        "ws.open".into(),
        json!({
            "url": format!("wss://127.0.0.1:{direct_port}/ws"),
            "entry": { "host": "127.0.0.1", "port": entry_port },
            "race": true,
            "hedgeMs": 40,
            "caPem": crate::tls::test_certs::CA_PEM,
            "timeoutMs": 5000
        })
        .to_string()
        .as_bytes(),
        None,
    );
    let (open_json, err_out, _) = answer(98_030);
    assert_eq!(err_out, "");
    let wid = serde_json::from_str::<Value>(&open_json).unwrap()["id"].as_u64().unwrap();

    shell.call(98_031, "ws.send".into(), json!({ "id": wid, "text": "hi" }).to_string().as_bytes(), None);
    assert_eq!(answer(98_031).1, "");
    shell.call(98_032, "ws.next".into(), json!({ "id": wid }).to_string().as_bytes(), None);
    let (msg_json, msg_err, _) = answer(98_032);
    assert_eq!(msg_err, "");
    assert_eq!(serde_json::from_str::<Value>(&msg_json).unwrap(), json!({ "text": "echo:hi" }));

    shell.call(98_033, "ws.close".into(), json!({ "id": wid }).to_string().as_bytes(), None);
    assert_eq!(answer(98_033).1, "");
    assert_eq!(upgrade_count.load(Ordering::SeqCst), 1, "WS Upgrade must be sent strictly once");
    // timer: test assertion deadline verifying stalled direct socket closed
    assert!(shell.runtime.block_on(async { tokio::time::timeout(std::time::Duration::from_secs(2), direct_closed).await.unwrap().unwrap() }));
}

#[test]
fn tcp_dial_with_head_and_tcp_pipe_bidirectional() {
    use std::io::{Read, Write};

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value, bytes: Option<Vec<u8>>| {
        shell.call(id, op.into(), a.to_string().as_bytes(), bytes);
        let (json, error, out_bytes) = answer(id);
        assert_eq!(error, "", "{op}");
        (serde_json::from_str::<Value>(&json).unwrap(), out_bytes)
    };

    let (front, _) = call(98_100, "tcp.listen", json!({ "port": 0 }), None);
    let target = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let target_port = target.local_addr().unwrap().port();
    let mut client = std::net::TcpStream::connect(("127.0.0.1", front["port"].as_u64().unwrap() as u16)).unwrap();
    let (accepted, _) = call(98_101, "tcp.accept", json!({ "id": front["id"] }), None);

    // Dial target with initial head bytes.
    let (dialed, _) = call(
        98_102,
        "tcp.dial",
        json!({ "host": "127.0.0.1", "port": target_port, "timeoutMs": 3000 }),
        Some(b"HEAD\n".to_vec()),
    );
    let (mut server, _) = target.accept().unwrap();
    let mut head_buf = [0u8; 5];
    server.read_exact(&mut head_buf).unwrap();
    assert_eq!(&head_buf, b"HEAD\n");

    shell.call(98_103, "tcp.pipe".into(), json!({ "ids": [accepted["id"], dialed["id"]] }).to_string().as_bytes(), None);
    client.write_all(b"ping-body").unwrap();
    client.shutdown(std::net::Shutdown::Write).unwrap();
    let mut got = Vec::new();
    server.read_to_end(&mut got).unwrap();
    assert_eq!(got, b"ping-body");

    server.write_all(b"pong-body").unwrap();
    drop(server);
    let mut back = Vec::new();
    client.read_to_end(&mut back).unwrap();
    assert_eq!(back, b"pong-body");

    let (pipe_json, pipe_err, _) = answer(98_103);
    assert_eq!(pipe_err, "");
    assert_eq!(serde_json::from_str::<Value>(&pipe_json).unwrap(), json!({ "there": 9, "back": 9 }));
}

#[test]
fn tls_upgrade_server_with_head_and_tls_connect_bidirectional_and_sni_check() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value, bytes: Option<Vec<u8>>| {
        shell.call(id, op.into(), a.to_string().as_bytes(), bytes);
        let (json, error, out_bytes) = answer(id);
        assert_eq!(error, "", "{op}");
        (serde_json::from_str::<Value>(&json).unwrap(), out_bytes)
    };

    let (listener, _) = call(98_200, "tcp.listen", json!({ "port": 0 }), None);
    let port = listener["port"].as_u64().unwrap() as u16;
    let lid = listener["id"].as_u64().unwrap();

    // Start client tls.connect asynchronously (with head bytes written after handshake).
    shell.call(
        98_201,
        "tls.connect".into(),
        json!({
            "host": "127.0.0.1",
            "port": port,
            "sni": "cloud.test",
            "caPem": crate::tls::test_certs::CA_PEM,
            "alpn": ["http/1.1"],
            "timeoutMs": 5000
        })
        .to_string()
        .as_bytes(),
        Some(b"hello-tls".to_vec()),
    );

    // Server accepts raw TCP, pre-reads initial ClientHello bytes, then calls tls.upgrade_server with those head bytes.
    let (accepted, _) = call(98_202, "tcp.accept", json!({ "id": lid }), None);
    let raw_id = accepted["id"].as_u64().unwrap();
    let (_, pre_read) = call(98_203, "tcp.read", json!({ "id": raw_id }), None);
    let pre_read = pre_read.expect("should pre-read ClientHello bytes");
    assert!(!pre_read.is_empty());

    let (upgraded, _) = call(
        98_204,
        "tls.upgrade_server",
        json!({
            "id": raw_id,
            "certPem": crate::tls::test_certs::LEAF_PEM,
            "keyPem": crate::tls::test_certs::LEAF_PKCS8_KEY,
            "alpn": ["http/1.1"]
        }),
        Some(pre_read),
    );
    let server_tls_id = upgraded["id"].as_u64().unwrap();

    // Wait for tls.connect to finish.
    let (conn_json, conn_err, _) = answer(98_201);
    assert_eq!(conn_err, "", "tls.connect should succeed");
    let client_tls_id = serde_json::from_str::<Value>(&conn_json).unwrap()["id"].as_u64().unwrap();

    // Server reads head bytes sent by client, then replies and closes write side.
    let (_, from_client) = call(98_205, "tcp.read", json!({ "id": server_tls_id }), None);
    assert_eq!(from_client.unwrap(), b"hello-tls");
    call(98_206, "tcp.write", json!({ "id": server_tls_id }), Some(b"world-tls".to_vec()));
    call(98_207, "tcp.end", json!({ "id": server_tls_id }), None);

    // Client reads reply and EOF.
    let (_, from_server) = call(98_208, "tcp.read", json!({ "id": client_tls_id }), None);
    assert_eq!(from_server.unwrap(), b"world-tls");
    let (eof, _) = call(98_209, "tcp.read", json!({ "id": client_tls_id }), None);
    assert_eq!(eof, json!({ "end": true }));

    call(98_210, "tcp.close", json!({ "id": client_tls_id }), None);
    call(98_211, "tcp.close", json!({ "id": server_tls_id }), None);

    // SNI mismatch must be rejected.
    shell.call(
        98_212,
        "tls.connect".into(),
        json!({
            "host": "127.0.0.1",
            "port": port,
            "sni": "mismatch.test",
            "caPem": crate::tls::test_certs::CA_PEM,
            "timeoutMs": 5000
        })
        .to_string()
        .as_bytes(),
        None,
    );
    let (acc2, _) = call(98_213, "tcp.accept", json!({ "id": lid }), None);
    shell.call(
        98_214,
        "tls.upgrade_server".into(),
        json!({
            "id": acc2["id"],
            "certPem": crate::tls::test_certs::LEAF_PEM,
            "keyPem": crate::tls::test_certs::LEAF_SEC1_KEY
        })
        .to_string()
        .as_bytes(),
        None,
    );
    let (_, mismatch_err, _) = answer(98_212);
    assert!(!mismatch_err.is_empty(), "tls.connect must reject mismatched SNI");
    let _ = answer(98_214);
}

#[test]
fn mldsa87_matches_openssl_and_rejects_invalid_inputs() {
    use sha2::{Digest, Sha256};

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |op: &str, a: Value| {
        serde_json::from_slice::<Value>(&shell.call_sync(op, a.to_string().as_bytes())).unwrap()
    };
    let seed = "42".repeat(32);
    let challenge = b"monoid-hub:v1:test-nonce:client-test:0:workspace-test";
    let message = hex::encode(challenge);
    let generated = call("crypto.mldsa87Keygen", json!({ "seed": seed }));
    assert_eq!(generated["value"]["seed"], seed);
    let public_key = generated["value"]["publicKey"].as_str().unwrap();
    let signed = call("crypto.mldsa87Sign", json!({ "seed": seed, "message": message }));
    let signature = signed["value"]["signature"].as_str().unwrap();
    let pk_bytes = hex::decode(public_key).unwrap();
    let mut sig_bytes = hex::decode(signature).unwrap();
    assert_eq!(pk_bytes.len(), 2592);
    assert_eq!(sig_bytes.len(), 4627);

    // OpenSSL 3.5 derived the raw public key from the PKCS#8 seed and signed this challenge
    // with `pkeyutl -sign -rawin -pkeyopt deterministic:1`.
    assert_eq!(hex::encode(Sha256::digest(&pk_bytes)), "45a9a541defc3959ee916f5fa0a692dd5fb2141256e8ae59d700cf1fea16aafa");
    assert_eq!(hex::encode(Sha256::digest(&sig_bytes)), "53ca81a3b6b30e627a9814da5677232662ac4d2032a7b876af7ddc75543150ce");

    let verify = |key: &str, message: &str, signature: &str| {
        call("crypto.mldsa87Verify", json!({ "publicKey": key, "message": message, "signature": signature }))["value"]["ok"]
            .as_bool()
            .unwrap()
    };
    assert!(verify(public_key, &message, signature));
    assert!(!verify(public_key, &hex::encode(b"another challenge"), signature));
    sig_bytes[0] ^= 1;
    assert!(!verify(public_key, &message, &hex::encode(sig_bytes)));
    assert!(!verify(public_key, &message, &signature[2..]));
    assert!(!verify(&public_key[2..], &message, signature));
    assert!(call("crypto.mldsa87Sign", json!({ "seed": "00", "message": message }))["error"].is_string());
    assert!(call("crypto.mldsa87Keygen", json!({ "seed": "00" }))["error"].is_string());

    let random_key = call("crypto.mldsa87Keygen", json!({}));
    let random_seed = random_key["value"]["seed"].as_str().unwrap();
    assert_eq!(hex::decode(random_seed).unwrap().len(), 32);
    assert_eq!(call("crypto.mldsa87Keygen", json!({ "seed": random_seed })), random_key);
}

#[test]
fn ws_binary_mode_round_trips_text_and_binary_frames_in_order() {
    use futures::StreamExt;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let frames = [
            Message::text("challenge"),
            Message::binary(Vec::new()),
            Message::binary(vec![0xA5; 32 * 1024]),
            Message::text("end"),
        ];
        let expected = frames.clone();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            for expected in expected {
                let frame = socket.next().await.unwrap().unwrap();
                assert_eq!(frame, expected);
                socket.send(frame).await.unwrap();
            }
            socket.close(None).await.unwrap();
        });

        let opened = inner.run("ws.open", json!({ "url": format!("ws://{addr}/"), "binary": true }), None).await.unwrap();
        let id = &opened.json["id"];
        for frame in &frames {
            match frame {
                Message::Text(text) => inner.run("ws.send", json!({ "id": id, "text": text.as_str() }), None).await.unwrap(),
                Message::Binary(bytes) => inner.run("ws.send", json!({ "id": id }), Some(bytes.to_vec())).await.unwrap(),
                _ => unreachable!(),
            };
        }
        for frame in frames {
            let got = inner.run("ws.next", json!({ "id": id }), None).await.unwrap();
            match frame {
                Message::Text(text) => {
                    assert_eq!(got.json, json!({ "text": text.as_str() }));
                    assert!(got.bytes.is_none());
                }
                Message::Binary(bytes) => {
                    assert_eq!(got.json, json!({ "binary": true }));
                    assert_eq!(got.bytes.as_deref(), Some(bytes.as_ref()));
                }
                _ => unreachable!(),
            }
        }
        let ended = inner.run("ws.next", json!({ "id": id }), None).await.unwrap();
        assert_eq!(ended.json, json!({ "end": true }));
        assert!(ended.bytes.is_none());
        inner.run("ws.close", json!({ "id": id }), None).await.unwrap();
        server.await.unwrap();
    });
}

#[test]
fn ws_next_text_bytes_opt_in_and_legacy_default() {
    use futures::StreamExt;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let samples = [
            r#"{"type":"state.sync.ok","nested":"{\"q\":\"\\\"a\\\\b\\nc\"}"}"#,
            "中文 🚀 line1\nline2\t\"quoted\"\\slash",
            "",
            "legacy-default-text",
        ];
        let expected = samples;
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            for s in expected {
                socket.send(Message::text(s)).await.unwrap();
            }
            socket.close(None).await.unwrap();
        });

        let opened = inner.run("ws.open", json!({ "url": format!("ws://{addr}/") }), None).await.unwrap();
        let id = &opened.json["id"];
        for s in &samples[..3] {
            let got = inner.run("ws.next", json!({ "id": id, "textBytes": true }), None).await.unwrap();
            assert_eq!(got.json, json!({ "textBytes": true }));
            assert_eq!(got.bytes.as_deref(), Some(s.as_bytes()));
        }
        // Default (no textBytes) preserves legacy JSON {"text": ...} with bytes: None.
        let legacy = inner.run("ws.next", json!({ "id": id }), None).await.unwrap();
        assert_eq!(legacy.json, json!({ "text": samples[3] }));
        assert!(legacy.bytes.is_none());

        let ended = inner.run("ws.next", json!({ "id": id, "textBytes": true }), None).await.unwrap();
        assert_eq!(ended.json, json!({ "end": true }));
        assert!(ended.bytes.is_none());
        inner.run("ws.close", json!({ "id": id }), None).await.unwrap();
        server.await.unwrap();
    });
}

#[test]
fn ws_bounded_outgoing_backpressure_and_incoming_full_close_no_deadlock() {
    use futures::StreamExt;
    use tokio::net::TcpListener;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let (flooded_tx, flooded_rx) = tokio::sync::oneshot::channel();
        let (received_ping_tx, received_ping_rx) = tokio::sync::oneshot::channel();
        let server_done = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            // Flood more frames than the small test bound (max_frames = 2, max_bytes = 32) without client reading.
            for i in 0..8 {
                ws.send(Message::text(format!("frame-{i:02}-payload"))).await.unwrap();
            }
            let _ = flooded_tx.send(());
            // Verify client can still send while incoming is full, and then observe an actual Close frame.
            let mut ping_tx = Some(received_ping_tx);
            loop {
                match ws.next().await {
                    Some(Ok(Message::Text(t))) if t == "ok" => {
                        if let Some(tx) = ping_tx.take() {
                            let _ = tx.send(());
                        }
                    }
                    Some(Ok(Message::Close(_))) => return true,
                    Some(Err(_)) | None => return false,
                    _ => {}
                }
            }
        });

        let parked = Arc::new(tokio::sync::Notify::new());
        let parked_wait = parked.notified();
        tokio::pin!(parked_wait);
        parked_wait.as_mut().enable();
        let bounds = crate::net::WsBounds { max_frames: 2, max_bytes: 32 };
        let opened = inner
            .ws_open_with_bounds(&json!({ "url": format!("ws://127.0.0.1:{port}/ws") }), bounds, Some(parked.clone()))
            .await
            .unwrap();
        let wid = opened.json["id"].as_u64().unwrap();

        // Wait deterministically until the server flooded frames AND the client read loop parked on full incoming queue.
        flooded_rx.await.unwrap();
        // timer: test assertion deadline waiting for bounded incoming queue to fill and park
        tokio::time::timeout(std::time::Duration::from_secs(2), &mut parked_wait)
            .await
            .expect("client WS task must park when incoming queue is full");

        // 1. Outgoing byte limit: sending > max_bytes (32) must fail with explicit backpressure error.
        let big_err = inner
            .run("ws.send", json!({ "id": wid, "text": "x".repeat(40) }), None)
            .await
            .err()
            .expect("ws.send exceeding byte budget must error");
        assert!(big_err.contains("buffer limit exceeded"), "unexpected error: {big_err}");

        // 2. While incoming is full, small outgoing ws.send must NOT deadlock!
        inner.run("ws.send", json!({ "id": wid, "text": "ok" }), None).await.unwrap();
        // timer: test assertion deadline verifying outgoing send completes while incoming is full
        tokio::time::timeout(std::time::Duration::from_secs(2), received_ping_rx)
            .await
            .expect("outgoing frame must be delivered even when incoming queue is full")
            .unwrap();

        // 3. Explicit ws.close while incoming is completely full must NOT deadlock and must deliver Close frame!
        // timer: test assertion deadline verifying ws.close exits promptly without deadlock
        tokio::time::timeout(std::time::Duration::from_secs(2), inner.run("ws.close", json!({ "id": wid }), None))
            .await
            .expect("ws.close must not hang when incoming queue is full")
            .unwrap();
        // timer: test assertion deadline verifying server observes actual Close frame promptly
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(2), server_done)
                .await
                .expect("server must observe WS Close frame promptly after ws.close")
                .unwrap()
        );
    });
}

#[test]
fn ws_bounded_incoming_full_preserves_close_code_and_reason_after_drain() {
    use futures::StreamExt;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::protocol::CloseFrame;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (sent_tx, sent_rx) = tokio::sync::oneshot::channel();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            // Fill the 2-frame incoming queue completely, then send Close(4000, "replaced").
            ws.send(Message::text("m1")).await.unwrap();
            ws.send(Message::text("m2")).await.unwrap();
            ws.send(Message::Close(Some(CloseFrame {
                code: CloseCode::Library(4000),
                reason: "replaced".into(),
            })))
            .await
            .unwrap();
            let _ = sent_tx.send(());
            // Verify client completes the WebSocket close handshake cleanly (no ResetWithoutClosingHandshake)
            // and drops its TCP socket even before the consumer drains `incoming_tx`.
            loop {
                match ws.next().await {
                    Some(Ok(Message::Close(_))) | None => return true,
                    Some(Err(e)) => panic!("expected clean close handshake from client, got error: {e}"),
                    Some(Ok(_)) => continue,
                }
            }
        });

        let parked = Arc::new(tokio::sync::Notify::new());
        let parked_wait = parked.notified();
        tokio::pin!(parked_wait);
        parked_wait.as_mut().enable();
        let bounds = crate::net::WsBounds { max_frames: 2, max_bytes: 1024 };
        let opened = inner
            .ws_open_with_bounds(&json!({ "url": format!("ws://127.0.0.1:{port}/ws") }), bounds, Some(parked.clone()))
            .await
            .unwrap();
        let wid = opened.json["id"].as_u64().unwrap();

        sent_rx.await.unwrap();
        // Wait deterministically until deliver_terminal parks on the full 2-frame queue (and has already closed & dropped socket).
        // timer: test assertion deadline waiting for deliver_terminal to park on full queue
        tokio::time::timeout(std::time::Duration::from_secs(2), &mut parked_wait)
            .await
            .expect("deliver_terminal must park on full queue");
        // Even before draining, server must have already received the Close reply (socket dropped before waiting).
        // timer: test assertion deadline verifying server received Close reply before consumer drained
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(2), server)
                .await
                .expect("server must receive Close reply promptly before consumer drains")
                .unwrap()
        );

        let f1 = inner.run("ws.next", json!({ "id": wid }), None).await.unwrap();
        assert_eq!(f1.json, json!({ "text": "m1" }));
        let f2 = inner.run("ws.next", json!({ "id": wid }), None).await.unwrap();
        assert_eq!(f2.json, json!({ "text": "m2" }));
        // timer: test assertion deadline verifying terminal Close(4000, "replaced") is delivered after drain
        let f3 = tokio::time::timeout(std::time::Duration::from_secs(2), inner.run("ws.next", json!({ "id": wid }), None))
            .await
            .expect("ws.next must receive preserved Close frame")
            .unwrap();
        assert_eq!(f3.json, json!({ "end": true, "code": 4000, "reason": "replaced" }));

        inner.run("ws.close", json!({ "id": wid }), None).await.unwrap();
    });
}

#[test]
fn ws_send_then_close_delivers_accepted_message_before_close() {
    use futures::StreamExt;
    use tokio::net::TcpListener;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let first = ws.next().await.expect("must receive accepted message").unwrap();
            let second = ws.next().await.expect("must receive Close frame").unwrap();
            (first, second)
        });

        let opened = inner.run("ws.open", json!({ "url": format!("ws://127.0.0.1:{port}/ws") }), None).await.unwrap();
        let wid = opened.json["id"].as_u64().unwrap();
        inner.run("ws.send", json!({ "id": wid, "text": "last" }), None).await.unwrap();
        inner.run("ws.close", json!({ "id": wid }), None).await.unwrap();

        // timer: test assertion deadline verifying accepted message arrives before Close
        let (first, second) = tokio::time::timeout(std::time::Duration::from_secs(2), server)
            .await
            .expect("server must observe message and close")
            .unwrap();
        assert_eq!(first, Message::text("last"));
        assert!(matches!(second, Message::Close(_)), "expected Close frame second, got: {second:?}");
    });
}

#[test]
fn ws_open_rejects_invalid_dscp() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        for bad in [json!(0), json!(64), json!(-1), json!("43")] {
            let err = inner
                .run("ws.open", json!({ "url": "ws://127.0.0.1:1/ws", "dscp": bad }), None)
                .await
                .err()
                .expect("invalid dscp must fail");
            assert!(err.contains("must be 1 to 63"), "{bad}: {err}");
        }
    });
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn ws_open_and_tcp_connect_mark_dscp_on_ipv4_and_ipv6() {
    use futures::StreamExt;
    use std::os::fd::AsRawFd;
    use tokio::net::TcpListener;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        for (bind_ip, host, ipv4) in [("127.0.0.1:0", "127.0.0.1", true), ("[::1]:0", "[::1]", false)] {
            let listener = TcpListener::bind(bind_ip).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let accept = tokio::spawn(async move { listener.accept().await.unwrap() });
            let marked = crate::net::tcp_connect_keepalive_dscp(host, port, Some(43)).await.unwrap();
            let (level, option) = if ipv4 {
                (libc::IPPROTO_IP, libc::IP_TOS)
            } else {
                (libc::IPPROTO_IPV6, libc::IPV6_TCLASS)
            };
            let mut val: libc::c_int = 0;
            let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
            // SAFETY: getsockopt reads one `c_int` from a live socket fd.
            let rc = unsafe { libc::getsockopt(marked.as_raw_fd(), level, option, (&mut val as *mut libc::c_int).cast(), &mut len) };
            assert_eq!(rc, 0, "{}", std::io::Error::last_os_error());
            assert_eq!((val as u8) & !0b11, 43 << 2, "{host}");
            drop(marked);
            let _ = accept.await.unwrap();
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            ws.next().await.expect("must receive marked message").unwrap()
        });
        let opened = inner
            .run("ws.open", json!({ "url": format!("ws://127.0.0.1:{port}/ws"), "dscp": 43 }), None)
            .await
            .unwrap();
        let wid = opened.json["id"].as_u64().unwrap();
        inner.run("ws.send", json!({ "id": wid, "text": "marked" }), None).await.unwrap();
        inner.run("ws.close", json!({ "id": wid }), None).await.unwrap();
        // timer: test assertion deadline verifying marked WebSocket frame arrives
        let msg = tokio::time::timeout(std::time::Duration::from_secs(2), server)
            .await
            .expect("server must receive marked message")
            .unwrap();
        assert_eq!(msg, Message::text("marked"));
    });
}

#[test]
fn tls_tcp_write_flushes_without_tcp_end() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value, bytes: Option<Vec<u8>>| {
        shell.call(id, op.into(), a.to_string().as_bytes(), bytes);
        let (json, error, out_bytes) = answer(id);
        assert_eq!(error, "", "{op}");
        (serde_json::from_str::<Value>(&json).unwrap(), out_bytes)
    };

    let (listener, _) = call(98_320, "tcp.listen", json!({ "port": 0 }), None);
    let port = listener["port"].as_u64().unwrap() as u16;
    let lid = listener["id"].as_u64().unwrap();

    shell.call(
        98_321,
        "tls.connect".into(),
        json!({
            "host": "127.0.0.1",
            "port": port,
            "sni": "cloud.test",
            "caPem": crate::tls::test_certs::CA_PEM,
            "timeoutMs": 5000
        })
        .to_string()
        .as_bytes(),
        None,
    );
    let (accepted, _) = call(98_322, "tcp.accept", json!({ "id": lid }), None);
    let (upgraded, _) = call(
        98_323,
        "tls.upgrade_server",
        json!({
            "id": accepted["id"],
            "certPem": crate::tls::test_certs::LEAF_PEM,
            "keyPem": crate::tls::test_certs::LEAF_PKCS8_KEY
        }),
        None,
    );
    let server_tls_id = upgraded["id"].as_u64().unwrap();
    let (conn_json, conn_err, _) = answer(98_321);
    assert_eq!(conn_err, "");
    let client_tls_id = serde_json::from_str::<Value>(&conn_json).unwrap()["id"].as_u64().unwrap();

    // Write 8 KiB via tcp.write WITHOUT calling tcp.end; peer must read all 8 KiB immediately.
    let payload = vec![0x5Au8; 8192];
    call(98_324, "tcp.write", json!({ "id": client_tls_id }), Some(payload.clone()));

    let mut received = Vec::new();
    let mut seq = 98_330;
    while received.len() < payload.len() {
        let (_, chunk) = call(seq, "tcp.read", json!({ "id": server_tls_id }), None);
        seq += 1;
        let chunk = chunk.expect("peer must receive flushed ciphertext without tcp.end");
        assert!(!chunk.is_empty());
        received.extend_from_slice(&chunk);
    }
    assert_eq!(received, payload);

    call(98_390, "tcp.close", json!({ "id": client_tls_id }), None);
    call(98_391, "tcp.close", json!({ "id": server_tls_id }), None);
}

#[test]
fn tls_upgrade_server_errors_do_not_drop_listener_or_busy_tcp_handle() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value| {
        shell.call(id, op.into(), a.to_string().as_bytes(), None);
        let (json, error, _) = answer(id);
        assert_eq!(error, "", "{op}");
        serde_json::from_str::<Value>(&json).unwrap()
    };

    let listener = call(98_400, "tcp.listen", json!({ "port": 0 }));
    let lid = listener["id"].as_u64().unwrap();
    let port = listener["port"].as_u64().unwrap() as u16;

    // (a) Calling tls.upgrade_server on a Listener ID must fail AND keep the listener intact.
    shell.call(
        98_401,
        "tls.upgrade_server".into(),
        json!({
            "id": lid,
            "certPem": crate::tls::test_certs::LEAF_PEM,
            "keyPem": crate::tls::test_certs::LEAF_PKCS8_KEY
        })
        .to_string()
        .as_bytes(),
        None,
    );
    assert_eq!(answer(98_401).1, "not a tcp connection");

    // Listener must still accept a new connection.
    let _peer = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    let accepted = call(98_402, "tcp.accept", json!({ "id": lid }));
    let tcp_id = accepted["id"].as_u64().unwrap();

    // (b) Invalid certPem must fail without dropping the TCP handle.
    shell.call(
        98_403,
        "tls.upgrade_server".into(),
        json!({
            "id": tcp_id,
            "certPem": "not-a-cert",
            "keyPem": crate::tls::test_certs::LEAF_PKCS8_KEY
        })
        .to_string()
        .as_bytes(),
        None,
    );
    assert!(answer(98_403).1.contains("certPem"));

    // (c) While tcp.read is parked on tcp_id, tls.upgrade_server must fail with "tcp socket is in use"
    // AND keep tcp_id in the handle table so tcp.close cancels the parked read cleanly.
    shell.call(98_404, "tcp.read".into(), json!({ "id": tcp_id }).to_string().as_bytes(), None);
    // Wait until the spawned tcp.read task has cloned the Handle::Tcp (strong_count > 1).
    let inner = shell.inner.clone();
    shell.runtime.block_on(async {
        // timer: test assertion deadline waiting for tcp.read to acquire Handle::Tcp
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let busy = {
                    let handles = inner.handles.lock().unwrap();
                    matches!(handles.get(&tcp_id), Some(Handle::Tcp { read, .. }) if Arc::strong_count(read) > 1)
                };
                if busy {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("tcp.read should start");
    });

    shell.call(
        98_405,
        "tls.upgrade_server".into(),
        json!({
            "id": tcp_id,
            "certPem": crate::tls::test_certs::LEAF_PEM,
            "keyPem": crate::tls::test_certs::LEAF_PKCS8_KEY
        })
        .to_string()
        .as_bytes(),
        None,
    );
    assert_eq!(answer(98_405).1, "tcp socket is in use");

    // tcp_id must still be present and cancellable by tcp.close.
    call(98_406, "tcp.close", json!({ "id": tcp_id }));
    assert_eq!(answer(98_404).1, "tcp socket closed");
}

#[test]
fn fetch_race_url_normalization_default_accept_and_strict_validation() {
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();

    // Invalid ports rejected via reqwest::Url::parse.
    for (id, url) in [(98_501, "https://localhost:65536/path"), (98_502, "https://localhost:abc/path")] {
        shell.call(
            id,
            "fetch".into(),
            json!({
                "url": url,
                "method": "GET",
                "entry": { "host": "127.0.0.1", "port": 24443 },
                "race": true
            })
            .to_string()
            .as_bytes(),
            None,
        );
        assert!(!answer(id).1.is_empty(), "invalid URL {url} must be rejected");
    }

    // Malformed caPem rejected strictly in race mode.
    shell.call(
        98_503,
        "fetch".into(),
        json!({
            "url": "https://localhost:443/path",
            "method": "GET",
            "entry": { "host": "127.0.0.1", "port": 24443 },
            "race": true,
            "caPem": "not-valid-pem"
        })
        .to_string()
        .as_bytes(),
        None,
    );
    assert!(answer(98_503).1.contains("invalid caPem"));

    // Dot-segment normalization + default Accept: */* + hedgeMs: 0.
    let server_cfg = Arc::new(crate::tls::server_tls_config(crate::tls::test_certs::LEAF_PEM, crate::tls::test_certs::LEAF_PKCS8_KEY, Some(&["http/1.1".into()])).unwrap());
    let (closed_port, entry_port) = shell.runtime.block_on(async {
        let closed_port = {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            l.local_addr().unwrap().port()
        };
        let entry_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let entry_port = entry_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (tcp, _) = entry_listener.accept().await.unwrap();
            let mut tls = TlsAcceptor::from(server_cfg).accept(tcp).await.unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 1024];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = tls.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
            }
            let req_str = String::from_utf8_lossy(&req);
            assert!(req_str.starts_with("GET /file?a=1 HTTP/1.1"), "path must be normalized: {req_str}");
            assert!(req_str.to_ascii_lowercase().contains("accept: */*"), "default Accept header missing: {req_str}");
            tls.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await.unwrap();
            tls.shutdown().await.unwrap();
        });
        (closed_port, entry_port)
    });

    shell.call(
        98_504,
        "fetch".into(),
        json!({
            "url": format!("https://127.0.0.1:{closed_port}/folder/../file?a=1"),
            "method": "GET",
            "entry": { "host": "127.0.0.1", "port": entry_port },
            "race": true,
            "hedgeMs": 0,
            "caPem": crate::tls::test_certs::CA_PEM,
            "timeoutMs": 5000
        })
        .to_string()
        .as_bytes(),
        None,
    );
    let (_, err_out, body) = answer(98_504);
    assert_eq!(err_out, "");
    assert_eq!(body.unwrap(), b"ok");
}

#[test]
fn ws_peer_close_with_full_incoming_rejects_ws_send_and_preserves_frames() {
    use futures::StreamExt;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::protocol::CloseFrame;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            // Fill the 1-frame incoming queue (8 bytes = max_bytes), then send Close(4000, "r") (1-byte reason).
            ws.send(Message::text("12345678")).await.unwrap();
            ws.send(Message::Close(Some(CloseFrame {
                code: CloseCode::Library(4000),
                reason: "r".into(),
            })))
            .await
            .unwrap();
            loop {
                match ws.next().await {
                    Some(Ok(Message::Close(_))) | None => return true,
                    Some(Err(e)) => panic!("expected clean close handshake, got: {e}"),
                    Some(Ok(_)) => continue,
                }
            }
        });

        let parked = Arc::new(tokio::sync::Notify::new());
        let parked_wait = parked.notified();
        tokio::pin!(parked_wait);
        parked_wait.as_mut().enable();
        let bounds = crate::net::WsBounds { max_frames: 1, max_bytes: 8 };
        let opened = inner
            .ws_open_with_bounds(&json!({ "url": format!("ws://127.0.0.1:{port}/ws") }), bounds, Some(parked.clone()))
            .await
            .unwrap();
        let wid = opened.json["id"].as_u64().unwrap();

        // Wait until deliver_terminal parks AND server has completed the Close handshake.
        // timer: test assertion deadline waiting for deliver_terminal to park
        tokio::time::timeout(std::time::Duration::from_secs(2), &mut parked_wait)
            .await
            .expect("deliver_terminal must park on full 1-frame / 8-byte queue");
        // timer: test assertion deadline verifying server observed clean Close handshake
        assert!(tokio::time::timeout(std::time::Duration::from_secs(2), server).await.unwrap().unwrap());

        // Socket is already closed & dropped: ws.send MUST return Err("the socket is closed")!
        let send_err = inner
            .run("ws.send", json!({ "id": wid, "text": "a" }), None)
            .await
            .err()
            .expect("ws.send after peer Close must fail");
        assert!(send_err.contains("closed"), "unexpected error: {send_err}");

        // Queued incoming frame and terminal Close(4000, "r") are still preserved in exact order.
        let f1 = inner.run("ws.next", json!({ "id": wid }), None).await.unwrap();
        assert_eq!(f1.json, json!({ "text": "12345678" }));
        // timer: test assertion deadline verifying terminal Close(4000, "r") delivered after drain
        let f2 = tokio::time::timeout(std::time::Duration::from_secs(2), inner.run("ws.next", json!({ "id": wid }), None))
            .await
            .expect("ws.next must deliver terminal Close")
            .unwrap();
        assert_eq!(f2.json, json!({ "end": true, "code": 4000, "reason": "r" }));

        inner.run("ws.close", json!({ "id": wid }), None).await.unwrap();
    });
}

#[test]
fn tls_tcp_write_flushes_8k_over_4k_duplex_without_tcp_end() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        let (client_io, server_io) = tokio::io::duplex(4096);
        let server_cfg = Arc::new(
            crate::tls::server_tls_config(
                crate::tls::test_certs::LEAF_PEM,
                crate::tls::test_certs::LEAF_PKCS8_KEY,
                None,
            )
            .unwrap(),
        );
        let client_cfg = Arc::new(crate::tls::tls_config_with_strict_ca(crate::tls::test_certs::CA_PEM, None).unwrap());
        let sni = crate::tls::server_name_of("cloud.test").unwrap();

        let (client_tls, mut server_tls) = tokio::try_join!(
            tokio_rustls::TlsConnector::from(client_cfg).connect(sni, client_io),
            tokio_rustls::TlsAcceptor::from(server_cfg).accept(server_io),
        )
        .unwrap();

        let (cr, cw) = tokio::io::split(client_tls);
        let cid = inner.keep(Handle::tcp(cr, cw));

        let payload = vec![0xA5u8; 8192];
        let expected = payload.clone();
        let reader = tokio::spawn(async move {
            let mut got = vec![0u8; expected.len()];
            server_tls.read_exact(&mut got).await.unwrap();
            got
        });

        // Write 8 KiB over 4 KiB duplex WITHOUT calling tcp.end; flush inside tcp.write must push all ciphertext.
        // timer: test assertion deadline verifying tcp.write flushes 8 KiB over 4 KiB duplex
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            inner.run("tcp.write", json!({ "id": cid }), Some(payload.clone())),
        )
        .await
        .expect("tcp.write must complete without deadlocking")
        .unwrap();

        // timer: test assertion deadline verifying peer reads all 8 KiB without tcp.end
        let got = tokio::time::timeout(std::time::Duration::from_secs(2), reader)
            .await
            .expect("peer must read all 8 KiB without tcp.end")
            .unwrap();
        assert_eq!(got, payload);

        inner.run("tcp.close", json!({ "id": cid }), None).await.unwrap();
    });
}

#[tokio::test(start_paused = true)]
async fn ws_duplex_reports_the_error_from_an_in_flight_write() {
    use tokio_tungstenite::WebSocketStream;
    use tokio_tungstenite::tungstenite::protocol::Role;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    let (client_io, mut peer) = tokio::io::duplex(512);
    let socket = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
    let (id, task) = inner.spawn_ws_stream(socket, true, false, crate::net::DEFAULT_WS_BOUNDS, true, None);

    let send = inner.run("ws.send", json!({ "id": id }), Some(vec![0xb5; 4096]));
    tokio::pin!(send);
    tokio::select! {
        biased;
        _ = &mut send => panic!("ws.send reported completion before the frame was written"),
        byte = peer.read_u8() => assert_eq!(byte.unwrap(), 0x82),
    }
    drop(peer);

    let write_error = send.await.err().expect("the in-flight write failed");
    let read_error = inner.run("ws.next", json!({ "id": id }), None).await.err().expect("the socket ended with the write failure");
    assert_eq!(write_error, read_error);
    task.await.unwrap();
    inner.run("ws.close", json!({ "id": id }), None).await.unwrap();
    tokio::task::spawn_blocking(move || drop(shell)).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn ws_close_during_stalled_in_flight_write_exits_at_2s_and_resumed_peer_receives_all() {
    use futures::StreamExt;
    use tokio_tungstenite::WebSocketStream;
    use tokio_tungstenite::tungstenite::protocol::Role;

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    // Case 1: peer stops reading -> socket.send stalls in-flight -> ws.close must exit within 2s (not 15s).
    {
        let (client_io, _stalled_server_io) = tokio::io::duplex(512);
        let client_ws = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
        let (wid, task) = inner.spawn_ws_stream(client_ws, false, false, crate::net::DEFAULT_WS_BOUNDS, false, None);

        // Grab a clone of outgoing_bytes & outgoing before ws.close removes the handle so we can verify
        // both in-flight transition and immediate post-close rejection on the channel.
        let (outgoing_tx, outgoing_bytes) = match inner.handle(wid).unwrap() {
            Handle::Ws { outgoing, outgoing_bytes, .. } => (outgoing, outgoing_bytes),
            _ => unreachable!(),
        };

        // 4 KiB frame exceeds 512 B duplex buffer, so `socket.send` parks in-flight.
        inner.run("ws.send", json!({ "id": wid, "text": "x".repeat(4096) }), None).await.unwrap();
        // Wait until the WS background task pops the frame from `outgoing_rx` (outgoing_bytes drops to 0)
        // and enters `socket.send(m)`.
        for _ in 0..64 {
            if outgoing_bytes.load(Ordering::Acquire) == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(outgoing_bytes.load(Ordering::Acquire), 0, "frame must be in-flight in socket.send");

        inner.run("ws.close", json!({ "id": wid }), None).await.unwrap();
        // Yield once so close_task.cancelled() runs `outgoing_rx.close()` inside `send_ws_frame`.
        tokio::task::yield_now().await;
        assert!(outgoing_tx.is_closed(), "outgoing_rx must be closed immediately on ws.close");
        assert!(
            matches!(outgoing_tx.try_send(crate::net::WsFrame::Text("late".into()).into()), Err(tokio::sync::mpsc::error::TrySendError::Closed(_))),
            "subsequent sends must fail immediately as closed"
        );

        // At 1 s, the task is still giving the in-flight write its 2 s grace window.
        tokio::time::advance(std::time::Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert!(!task.is_finished(), "task should still be within 2 s close deadline at 1 s");

        // Advancing past 2 s (well before 15 s WS_WRITE_WITHIN) must terminate the background task cleanly.
        tokio::time::advance(std::time::Duration::from_millis(1100)).await;
        for _ in 0..64 {
            if task.is_finished() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(task.is_finished(), "WS task must exit at 2 s close deadline instead of waiting 15 s");
        task.await.unwrap();
    }

    // Case 2: peer resumes reading at 1 s -> in-flight frame, queued frame, and Close all arrive intact.
    {
        let (client_io, server_io) = tokio::io::duplex(512);
        let client_ws = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
        let mut server_ws = WebSocketStream::from_raw_socket(server_io, Role::Server, None).await;
        let (wid, task) = inner.spawn_ws_stream(client_ws, false, false, crate::net::DEFAULT_WS_BOUNDS, false, None);

        let outgoing_bytes = match inner.handle(wid).unwrap() {
            Handle::Ws { outgoing_bytes, .. } => outgoing_bytes,
            _ => unreachable!(),
        };

        let first_payload = "A".repeat(4096);
        inner.run("ws.send", json!({ "id": wid, "text": first_payload }), None).await.unwrap();
        for _ in 0..64 {
            if outgoing_bytes.load(Ordering::Acquire) == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(outgoing_bytes.load(Ordering::Acquire), 0);

        // Queue a second frame behind the stalled in-flight frame, then call ws.close.
        inner.run("ws.send", json!({ "id": wid, "text": "second" }), None).await.unwrap();
        inner.run("ws.close", json!({ "id": wid }), None).await.unwrap();

        // Advance 1 s (still inside 2 s close deadline), then resume reading on the server side.
        tokio::time::advance(std::time::Duration::from_secs(1)).await;

        let m1 = server_ws.next().await.expect("must receive in-flight frame").unwrap();
        assert_eq!(m1, Message::text("A".repeat(4096)));
        let m2 = server_ws.next().await.expect("must receive queued frame").unwrap();
        assert_eq!(m2, Message::text("second"));
        let m3 = server_ws.next().await.expect("must receive Close frame").unwrap();
        assert!(matches!(m3, Message::Close(_)), "expected Close frame, got: {m3:?}");

        task.await.unwrap();
    }

    // `Shell` owns a Tokio runtime; drop it off the async worker thread.
    tokio::task::spawn_blocking(move || drop(shell)).await.unwrap();
}

#[test]
fn listen_close_cancels_in_flight_tcp_accept_and_releases_port() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        let listened = inner.run("tcp.listen", json!({ "port": 0 }), None).await.unwrap().json;
        let lid = listened["id"].as_u64().unwrap();
        let port = listened["port"].as_u64().unwrap() as u16;

        let listener_weak = match inner.handle(lid).unwrap() {
            Handle::Listener { listener, .. } => Arc::downgrade(&listener),
            _ => unreachable!(),
        };
        assert_eq!(listener_weak.strong_count(), 1);

        // Start an in-flight `tcp.accept` that holds a cloned `Arc<Listener>`.
        let accept_inner = inner.clone();
        let accept_task = tokio::spawn(async move {
            accept_inner.run("tcp.accept", json!({ "id": lid }), None).await
        });
        // Wait deterministically until `tcp.accept` has cloned `Arc<Listener>` from `handles`.
        while listener_weak.strong_count() < 2 {
            tokio::task::yield_now().await;
        }

        // Closing the listener must wake `tcp.accept` immediately and drop the OS listening socket.
        inner.run("listen.close", json!({ "id": lid }), None).await.unwrap();
        // timer: bounded test deadline verifying in-flight tcp.accept wakes promptly on listen.close
        let accept_res = tokio::time::timeout(std::time::Duration::from_secs(2), accept_task)
            .await
            .expect("tcp.accept must wake immediately on listen.close")
            .unwrap();
        assert_eq!(accept_res.err().as_deref(), Some("listener closed"));
        assert_eq!(listener_weak.strong_count(), 0, "listener Arc must be fully dropped after listen.close");

        // The exact same loopback port must be immediately rebindable without any dummy peer connect.
        let rebound = std::net::TcpListener::bind(("127.0.0.1", port))
            .expect("listening port must be released immediately after listen.close");
        drop(rebound);
    });
}

#[test]
fn unix_listen_respects_mode() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        // `unix.listen` with explicit `mode` applies permissions before listening and rejects invalid modes.
        let sock_path = dir.path().join("agent.sock");
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let bad_err = match inner
                .run("unix.listen", json!({ "path": sock_path.to_string_lossy(), "mode": "0600" }), None)
                .await
            {
                Err(e) => e,
                Ok(_) => panic!("invalid mode must error"),
            };
            assert!(bad_err.contains("mode"), "expected mode error, got: {bad_err}");
            assert!(!sock_path.exists(), "invalid mode must not create socket");

            let listened = inner
                .run("unix.listen", json!({ "path": sock_path.to_string_lossy(), "mode": 0o600 }), None)
                .await
                .expect("unix.listen with mode 0o600 must succeed");
            let lid = listened.json["id"].as_u64().unwrap();
            let sock_meta = std::fs::symlink_metadata(&sock_path).unwrap();
            assert_eq!(sock_meta.mode() & 0o777, 0o600, "unix.listen with mode 0o600 must create 0600 socket");
            // Verify the atomically published Unix socket accepts real connections.
            let accept_inner = inner.clone();
            let accept_task = tokio::spawn(async move { accept_inner.run("tcp.accept", json!({ "id": lid }), None).await });
            let mut client = tokio::net::UnixStream::connect(&sock_path).await.expect("connect to published 0600 unix socket");
            client.write_all(b"hi").await.unwrap();
            let accepted = accept_task.await.unwrap().expect("accept on published unix socket");
            let cid = accepted.json["id"].as_u64().unwrap();
            let got = inner.run("tcp.read", json!({ "id": cid }), None).await.expect("read from unix socket");
            assert_eq!(got.bytes.as_deref(), Some(b"hi".as_slice()));
            assert!(inner.run("tcp.close", json!({ "id": cid }), None).await.is_ok());
            assert!(inner.run("listen.close", json!({ "id": lid }), None).await.is_ok());

            // Concurrent `unix.listen` replacements on the same path: whichever listener owns the final socket
            // must also own the final socket's exact permission mode (no cross-call chmod overwrite).
            let race_path = dir.path().join("race.sock");
            let (i1, i2) = (inner.clone(), inner.clone());
            let (p1, p2) = (race_path.to_string_lossy().into_owned(), race_path.to_string_lossy().into_owned());
            let (r1, r2) = tokio::join!(
                i1.run("unix.listen", json!({ "path": p1, "mode": 0o600 }), None),
                i2.run("unix.listen", json!({ "path": p2, "mode": 0o640 }), None),
            );
            let lid1 = r1.expect("concurrent unix.listen 0600").json["id"].as_u64().unwrap();
            let lid2 = r2.expect("concurrent unix.listen 0640").json["id"].as_u64().unwrap();
            let final_mode = std::fs::symlink_metadata(&race_path).unwrap().mode() & 0o777;
            let (a1_inner, a2_inner) = (inner.clone(), inner.clone());
            let a1 = tokio::spawn(async move { a1_inner.run("tcp.accept", json!({ "id": lid1 }), None).await });
            let a2 = tokio::spawn(async move { a2_inner.run("tcp.accept", json!({ "id": lid2 }), None).await });
            let _probe = tokio::net::UnixStream::connect(&race_path).await.expect("connect to winning concurrent socket");
            let winner_mode = tokio::select! {
                res = a1 => {
                    let cid = res.unwrap().expect("winner 1 accept").json["id"].as_u64().unwrap();
                    let _ = inner.run("tcp.close", json!({ "id": cid }), None).await;
                    0o600
                }
                res = a2 => {
                    let cid = res.unwrap().expect("winner 2 accept").json["id"].as_u64().unwrap();
                    let _ = inner.run("tcp.close", json!({ "id": cid }), None).await;
                    0o640
                }
            };
            assert_eq!(final_mode, winner_mode, "published socket mode must match its owning listener's requested mode");
            assert!(inner.run("listen.close", json!({ "id": lid1 }), None).await.is_ok());
            assert!(inner.run("listen.close", json!({ "id": lid2 }), None).await.is_ok());
        });
    }

}

#[test]
fn fetch_race_rejects_proxy_and_redirect_follow() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();

    shell.call(
        98_301,
        "fetch".into(),
        json!({
            "url": "https://localhost:443/test",
            "method": "GET",
            "entry": { "host": "127.0.0.1", "port": 24443 },
            "race": true,
            "proxy": "http://127.0.0.1:8080"
        })
        .to_string()
        .as_bytes(),
        None,
    );
    assert_eq!(answer(98_301).1, "race does not support proxy");

    shell.call(
        98_302,
        "fetch".into(),
        json!({
            "url": "https://localhost:443/test",
            "method": "GET",
            "entry": { "host": "127.0.0.1", "port": 24443 },
            "race": true,
            "redirect": "follow"
        })
        .to_string()
        .as_bytes(),
        None,
    );
    assert_eq!(answer(98_302).1, "race does not support redirect: follow");
}

#[test]
fn tls_upgrade_server_respects_timeout_ms() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value| {
        shell.call(id, op.into(), a.to_string().as_bytes(), None);
        let (json, error, _) = answer(id);
        assert_eq!(error, "", "{op}");
        serde_json::from_str::<Value>(&json).unwrap()
    };

    let listener = call(98_310, "tcp.listen", json!({ "port": 0 }));
    let port = listener["port"].as_u64().unwrap() as u16;
    // Client opens TCP and stalls without sending ClientHello.
    let _stalled_client = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    let accepted = call(98_311, "tcp.accept", json!({ "id": listener["id"] }));

    shell.call(
        98_312,
        "tls.upgrade_server".into(),
        json!({
            "id": accepted["id"],
            "certPem": crate::tls::test_certs::LEAF_PEM,
            "keyPem": crate::tls::test_certs::LEAF_PKCS8_KEY,
            "timeoutMs": 80
        })
        .to_string()
        .as_bytes(),
        None,
    );
    let (_, err_out, _) = answer(98_312);
    assert!(err_out.contains("timed out"), "expected timeout error, got: {err_out}");
}

#[cfg(feature = "station")]
#[test]
fn image_thumb_shell_roundtrip_and_errors() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();

    // 1x1 PNG (valid, 67 bytes)
    let png_1x1: Vec<u8> = vec![
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3,
        1, 1, 0, 24, 221, 141, 176, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];

    // Hash mode over Shell::call
    shell.call(98_320, "image.thumb".into(), json!({ "mode": "hash" }).to_string().as_bytes(), Some(png_1x1.clone()));
    let (json_out, err_out, bytes_out) = answer(98_320);
    assert_eq!(err_out, "");
    assert!(bytes_out.is_none());
    let v: Value = serde_json::from_str(&json_out).unwrap();
    assert_eq!(v["width"], 1);
    assert_eq!(v["height"], 1);
    assert!(v["thumbhash"].as_str().is_some_and(|s| !s.is_empty()));

    // Custom mode over Shell::call returns encoded bytes
    shell.call(
        98_321,
        "image.thumb".into(),
        json!({ "mode": "custom", "maxWidth": 64, "maxHeight": 64, "thumbhash": true }).to_string().as_bytes(),
        Some(png_1x1),
    );
    let (json_out, err_out, bytes_out) = answer(98_321);
    assert_eq!(err_out, "");
    let v: Value = serde_json::from_str(&json_out).unwrap();
    assert_eq!(v["skipped"], false);
    assert_eq!(v["mime"], "image/jpeg");
    assert_eq!(v["width"], 1);
    assert_eq!(v["height"], 1);
    let bytes = bytes_out.expect("custom mode returns bytes");
    assert_eq!(bytes.len() as u64, v["size"].as_u64().unwrap());

    // Invalid parameter returns explicit error
    shell.call(98_322, "image.thumb".into(), json!({ "mode": "custom", "maxWidth": 0, "maxHeight": 64 }).to_string().as_bytes(), None);
    let (_, err_out, bytes_out) = answer(98_322);
    assert!(!err_out.is_empty());
    assert!(bytes_out.is_none());
}

#[cfg(not(feature = "station"))]
#[test]
fn image_thumb_disabled_without_station_feature() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    shell.call(98_325, "image.thumb".into(), json!({ "mode": "hash" }).to_string().as_bytes(), None);
    let (_, err_out, _) = answer(98_325);
    assert_eq!(err_out, "no operation image.thumb");
}

#[test]
fn image_thumb_ffi_rejects_oversized_bytes_before_copy() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let op = std::ffi::CString::new("image.thumb").unwrap();
    let payload = br#"{"mode":"hash"}"#;
    // Pass a null bytes pointer with length > 64 MiB: FFI pre-check must reject synchronously without dereferencing.
    unsafe {
        crate::sf_shell_call(
            &shell as *const Shell,
            98_326,
            op.as_ptr(),
            payload.as_ptr(),
            payload.len(),
            std::ptr::null(),
            (64 * 1024 * 1024) + 1,
            1,
        );
    }
    let (_, err_out, bytes_out) = answer(98_326);
    assert!(err_out.contains("exceed maximum size"), "unexpected err: {err_out}");
    assert!(bytes_out.is_none());
}

#[test]
fn iroh_relay_token_rides_every_relay_config() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value, bytes: Option<Vec<u8>>| {
        shell.call(id, op.into(), a.to_string().as_bytes(), bytes);
        let (json, error, _) = answer(id);
        assert_eq!(error, "", "{op}");
        serde_json::from_str::<Value>(&json).unwrap()
    };
    let endpoint_of = |ep: u64| match shell.inner.handles.lock().unwrap().get(&ep) {
        Some(Handle::Endpoint(endpoint, _)) => endpoint.clone(),
        _ => panic!("expected endpoint handle"),
    };
    // (what the endpoint's map holds for a relay, read by taking it out)
    let taken = |endpoint: &iroh::Endpoint, url: &str| shell.runtime.block_on(endpoint.remove_relay(&url.parse().unwrap())).expect("relay in the map");
    let r1 = "https://r1.invalid/";
    let r2 = "https://r2.invalid/";
    let r3 = "https://r3.invalid/";
    let r4 = "https://r4.invalid/";
    let entry = "https://entry1.invalid/";
    let bound = call(
        97_201,
        "iroh.bind",
        json!({ "relayUrls": [r1, r2, r4], "relayEntries": [{ "entry": entry, "relay": r1 }], "relayToken": "t-bound", "alpns": [], "lookup": false, "relayOnly": true }),
        Some(vec![9; 32]),
    );
    let ep = bound["id"].as_u64().unwrap();
    let endpoint = endpoint_of(ep);
    // Bound with it: on every relay from its first connect.
    assert_eq!(taken(&endpoint, r4).auth_token.as_deref(), Some("t-bound"));
    // Changed entrances keep it.
    call(97_202, "iroh.setRelayEntries", json!({ "id": ep, "entries": [{ "entry": entry, "relay": r2 }] }), None);
    assert_eq!(taken(&endpoint, r2).auth_token.as_deref(), Some("t-bound"));
    // A new token brought by one insertRelay: on that relay, its entrances kept.
    call(97_203, "iroh.setRelayEntries", json!({ "id": ep, "entries": [{ "entry": entry, "relay": r1 }] }), None);
    call(97_204, "iroh.insertRelay", json!({ "id": ep, "url": r1, "token": "t-new" }), None);
    let r1_config = taken(&endpoint, r1);
    assert_eq!(r1_config.auth_token.as_deref(), Some("t-new"));
    assert_eq!(r1_config.entries.iter().map(|u| u.to_string()).collect::<Vec<_>>(), vec![entry.to_string()]);
    // A relay inserted later without one carries the endpoint's latest.
    call(97_205, "iroh.insertRelay", json!({ "id": ep, "url": r3 }), None);
    assert_eq!(taken(&endpoint, r3).auth_token.as_deref(), Some("t-new"));
    call(97_206, "iroh.close", json!({ "id": ep, "forget": true }), None);

    // Bound without one: none, an empty one bringing none either.
    let bare = call(97_207, "iroh.bind", json!({ "relayUrls": [r1], "alpns": [], "lookup": false, "relayOnly": true }), Some(vec![8; 32]));
    let bare_ep = bare["id"].as_u64().unwrap();
    let bare_endpoint = endpoint_of(bare_ep);
    call(97_208, "iroh.insertRelay", json!({ "id": bare_ep, "url": r2, "token": "" }), None);
    assert_eq!(taken(&bare_endpoint, r1).auth_token, None);
    assert_eq!(taken(&bare_endpoint, r2).auth_token, None);
    call(97_209, "iroh.close", json!({ "id": bare_ep, "forget": true }), None);
}

#[test]
fn iroh_qad_disabled_for_lookup_clients_and_preserved_for_stations() {
    let url: iroh::RelayUrl = "https://relay-qad.invalid/".parse().unwrap();
    assert!(crate::iroh_ops::relay_config(&url, std::iter::empty(), Some("tok"), false).quic.is_none());
    assert!(crate::iroh_ops::relay_config(&url, std::iter::empty(), Some("tok"), true).quic.is_some());

    let prod: Vec<Arc<iroh::RelayConfig>> = iroh::defaults::prod::default_relay_map().relays();
    assert!(!prod.is_empty());
    let prod_url = prod[0].url.to_string();
    for config in &prod {
        assert_eq!(crate::iroh_ops::public_relay_config(config.clone(), true).quic, config.quic);
        assert!(crate::iroh_ops::public_relay_config(config.clone(), false).quic.is_none());
    }

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let call = |id: u64, op: &str, a: Value, bytes: Option<Vec<u8>>| {
        shell.call(id, op.into(), a.to_string().as_bytes(), bytes);
        let (json, error, _) = answer(id);
        assert_eq!(error, "", "{op}");
        serde_json::from_str::<Value>(&json).unwrap()
    };
    let endpoint_of = |ep: u64| match shell.inner.handles.lock().unwrap().get(&ep) {
        Some(Handle::Endpoint(endpoint, _)) => endpoint.clone(),
        _ => panic!("expected endpoint handle"),
    };
    let taken = |endpoint: &iroh::Endpoint, url: &str| shell.runtime.block_on(endpoint.remove_relay(&url.parse().unwrap())).expect("relay in the map");

    let r1 = "https://r1.invalid/";
    let r2 = "https://r2.invalid/";
    // Client endpoint (`lookup: true`): QAD disabled on bind, insertRelay, and publicRelays.
    let client = call(
        97_220,
        "iroh.bind",
        json!({ "relayUrls": [r1], "alpns": [], "lookup": true, "dht": false, "relayOnly": true }),
        Some(vec![11; 32]),
    );
    let client_id = client["id"].as_u64().unwrap();
    let client_ep = endpoint_of(client_id);
    assert!(taken(&client_ep, r1).quic.is_none());
    call(97_221, "iroh.insertRelay", json!({ "id": client_id, "url": r2 }), None);
    assert!(taken(&client_ep, r2).quic.is_none());
    call(97_222, "iroh.publicRelays", json!({ "id": client_id, "on": true }), None);
    assert!(taken(&client_ep, &prod_url).quic.is_none());
    call(97_223, "iroh.close", json!({ "id": client_id, "forget": true }), None);

    // Station endpoint (`lookup: false`): QAD preserved on bind, insertRelay, and publicRelays.
    let station = call(
        97_224,
        "iroh.bind",
        json!({ "relayUrls": [r1], "alpns": [], "lookup": false, "dht": false, "relayOnly": true }),
        Some(vec![12; 32]),
    );
    let station_id = station["id"].as_u64().unwrap();
    let station_ep = endpoint_of(station_id);
    assert!(taken(&station_ep, r1).quic.is_some());
    call(97_225, "iroh.insertRelay", json!({ "id": station_id, "url": r2 }), None);
    assert!(taken(&station_ep, r2).quic.is_some());
    call(97_226, "iroh.publicRelays", json!({ "id": station_id, "on": true }), None);
    assert!(taken(&station_ep, &prod_url).quic.is_some());
    call(97_227, "iroh.close", json!({ "id": station_id, "forget": true }), None);
}

#[test]
fn minimal_net_report_omits_http_ping_and_captive_portal_probes() {
    use iroh::Watcher as _;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let relay_seen = Arc::new(tokio::sync::Notify::new());
        let seen_srv = seen.clone();
        let notify_srv = relay_seen.clone();
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let seen_conn = seen_srv.clone();
                let notify_conn = notify_srv.clone();
                tokio::spawn(async move {
                    let mut reader = BufReader::new(stream);
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.is_ok() && !line.is_empty() {
                        let req = line.trim().to_string();
                        let is_relay = req.contains(" /relay ");
                        seen_conn.lock().unwrap().push(req);
                        if is_relay {
                            notify_conn.notify_waiters();
                        }
                    }
                    let mut stream = reader.into_inner();
                    let _ = stream
                        .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                });
            }
        });

        let relay = format!("http://{addr}/");
        let bound = inner
            .run(
                "iroh.bind",
                json!({ "relayUrls": [relay], "alpns": [], "lookup": false, "relayOnly": true }),
                Some(vec![77; 32]),
            )
            .await
            .unwrap()
            .json;
        let ep = bound["id"].as_u64().unwrap();
        let endpoint = match inner.handles.lock().unwrap().get(&ep) {
            Some(Handle::Endpoint(endpoint, _)) => endpoint.clone(),
            _ => panic!("expected endpoint handle"),
        };

        // Wait deterministically for the initial net_report to finish and for RelayActor to dial `/relay`.
        // With `NetReportConfig::minimal()` the report completes without issuing HTTPS `/ping` or `/generate_204` probes.
        let report = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            endpoint.net_report().initialized(),
        )
        .await
        .expect("expected initial net_report to complete");
        assert!(
            report.preferred_relay.is_none(),
            "minimal net_report must not probe relay latency: {report:?}"
        );
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let notified = relay_seen.notified();
                if seen.lock().unwrap().iter().any(|l| l.contains(" /relay ")) {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("expected endpoint to dial /relay on local mock relay");

        let _ = inner.run("iroh.close", json!({ "id": ep, "forget": true }), None).await;
        server.abort();

        let lines = seen.lock().unwrap().clone();
        assert!(
            lines.iter().any(|l| l.contains(" /relay ")),
            "expected endpoint to dial /relay on local mock relay, saw {lines:?}"
        );
        assert!(
            !lines.iter().any(|l| l.contains(" /ping ") || l.contains(" /generate_204 ")),
            "NetReportConfig::minimal() must suppress HTTP /ping and /generate_204 probes, saw {lines:?}"
        );
    });
}

/// An Android TV that takes the TCP connection and never answers the TLS handshake keeps `atv.tls` waiting with no
/// timeout of the shell's own: only the station's deadline ends it, cancelling it (`fetch.cancel`), which drops its
/// socket and keeps nothing.
#[cfg(feature = "station")]
#[test]
fn an_android_tv_silent_through_tls_is_ended_by_the_stations_cancel_alone() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let (heard, mut hearing) = tokio::sync::mpsc::unbounded_channel();
    let (addr, _server) = served(&shell, |listener| async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        // The ClientHello's first byte (a TLS handshake record), then nothing answered until the client goes.
        let _ = heard.send(socket.read_u8().await.ok());
        let mut rest = Vec::new();
        let _ = socket.read_to_end(&mut rest).await;
        let _ = heard.send(None);
    });
    let identity = asked(&shell, 96_201, "atv.identity", json!({})).unwrap();
    let kept = shell.inner.handles.lock().unwrap().len();
    let args = json!({
        "host": "127.0.0.1", "port": addr.port(), "pairing": true,
        "certPem": identity["certPem"], "keyPem": identity["keyPem"],
    });
    shell.call(96_202, "atv.tls".into(), args.to_string().as_bytes(), None);
    assert_eq!(shell.runtime.block_on(hearing.recv()).unwrap(), Some(0x16));
    let cancel = || serde_json::from_slice::<Value>(&shell.call_sync("fetch.cancel", json!({ "id": 96_202 }).to_string().as_bytes())).unwrap();
    assert_eq!(cancel(), json!({ "value": true }));
    assert_eq!(answer(96_202).1, "cancelled");
    assert_eq!(shell.runtime.block_on(hearing.recv()).unwrap(), None);
    assert_eq!(cancel(), json!({ "value": false }));
    assert_eq!(shell.inner.handles.lock().unwrap().len(), kept);
}

/// A TV that takes the TCP connection and never answers the TLS handshake: `atv.tls`'s `connect` is still waiting past
/// the shell's old 10 s of its own (on the test's clock), so only the station's deadline ends it, and ending it (the
/// call's future dropped, as the station's cancel does) closes the socket. Given that 10 s back, this fails.
#[cfg(feature = "station")]
#[tokio::test]
async fn a_silent_tv_keeps_the_tls_handshake_waiting_past_ten_seconds_until_it_is_cancelled() {
    let id = crate::android_tv_tls::identity().await.expect("identity").json;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (heard, mut hearing) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        // The ClientHello's first byte (a TLS handshake record), then nothing answered until the client goes.
        let _ = heard.send(socket.read_u8().await.ok());
        let mut rest = Vec::new();
        let _ = socket.read_to_end(&mut rest).await;
        let _ = heard.send(None);
    });
    let args = json!({ "host": "127.0.0.1", "port": port, "pairing": true, "certPem": id["certPem"], "keyPem": id["keyPem"] });
    let mut handshake = tokio::spawn(async move { crate::android_tv_tls::connect(&args).await.map(|(_, peer)| peer) });
    assert_eq!(hearing.recv().await.unwrap(), Some(0x16));
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(30)).await;
    // timer: the test's clock (paused): a minute more of it, in no time, for an end that must not come
    let ended = tokio::time::timeout(std::time::Duration::from_secs(60), &mut handshake).await;
    assert!(ended.is_err(), "the handshake ended by itself: {ended:?}");
    tokio::time::resume();
    handshake.abort();
    // timer: test assertion deadline for the socket the cancelled handshake drops
    let closed = tokio::time::timeout(std::time::Duration::from_secs(5), hearing.recv()).await.expect("socket closed");
    assert_eq!(closed, Some(None));
}

/// A call whose arguments are not JSON is refused with the parser's reason, not run as `null`; no arguments at all
/// (an empty slice) are still `null`.
#[test]
fn malformed_args_json_is_refused_and_empty_args_are_null() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();

    shell.call(97_301, "storage.path".into(), b"{bad", None);
    let (json, error, bytes) = answer(97_301);
    assert_eq!(json, "");
    assert!(error.starts_with("invalid args json: "), "unexpected error: {error}");
    assert!(bytes.is_none());

    let out: Value = serde_json::from_slice(&shell.call_sync("storage.path", b"{bad")).unwrap();
    let error = out["error"].as_str().unwrap_or_default();
    assert!(error.starts_with("invalid args json: "), "unexpected answer: {out}");
    assert!(out.get("value").is_none());

    assert_eq!(crate::parse_args_json(&[]), Ok(Value::Null));
    assert_eq!(crate::parse_args_json(br#"{"key":"k"}"#), Ok(json!({ "key": "k" })));
    // An empty slice reaches the op as `null`, as before: `conn.remoteId` answers its own refusal, not a parse error.
    let out: Value = serde_json::from_slice(&shell.call_sync("conn.remoteId", &[])).unwrap();
    assert!(!out["error"].as_str().unwrap_or_default().starts_with("invalid args json"), "unexpected answer: {out}");
    shell.call(97_302, "conn.remoteId".into(), &[], None);
    let (_, error, _) = answer(97_302);
    assert!(!error.starts_with("invalid args json"), "unexpected error: {error}");
}

#[test]
fn ws_open_bounds_default_and_validate_max_frames_and_max_bytes() {
    use crate::net::{DEFAULT_WS_BOUNDS, ws_bounds_of};

    let b = ws_bounds_of(&json!({ "url": "ws://x" })).unwrap();
    assert_eq!((b.max_frames, b.max_bytes), (DEFAULT_WS_BOUNDS.max_frames, DEFAULT_WS_BOUNDS.max_bytes));
    let b = ws_bounds_of(&json!({ "maxFrames": null, "maxBytes": null })).unwrap();
    assert_eq!((b.max_frames, b.max_bytes), (256, 16 * 1024 * 1024));
    let b = ws_bounds_of(&json!({ "maxFrames": 2048 })).unwrap();
    assert_eq!((b.max_frames, b.max_bytes), (2048, 16 * 1024 * 1024));
    let b = ws_bounds_of(&json!({ "maxFrames": 1, "maxBytes": 65536 })).unwrap();
    assert_eq!((b.max_frames, b.max_bytes), (1, 65536));
    let b = ws_bounds_of(&json!({ "maxFrames": 4096, "maxBytes": 64 * 1024 * 1024 })).unwrap();
    assert_eq!((b.max_frames, b.max_bytes), (4096, 64 * 1024 * 1024));

    for bad in [json!(0), json!(-1), json!(4097), json!(2048.5), json!(1.0), json!("2048"), json!(true), json!([1])] {
        let e = ws_bounds_of(&json!({ "maxFrames": bad })).err().unwrap_or_else(|| panic!("maxFrames {bad} must be refused"));
        assert!(e.contains("maxFrames must be a whole number from 1 to 4096"), "unexpected error: {e}");
    }
    for bad in [json!(0), json!(65535), json!(64 * 1024 * 1024 + 1), json!(-65536), json!(65536.5), json!("65536")] {
        let e = ws_bounds_of(&json!({ "maxBytes": bad })).err().unwrap_or_else(|| panic!("maxBytes {bad} must be refused"));
        assert!(e.contains("maxBytes must be a whole number from 65536 to 67108864"), "unexpected error: {e}");
    }

    // `ws.open` refuses them before it dials.
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let e = inner.run("ws.open", json!({ "url": "ws://127.0.0.1:9/ws", "maxFrames": 0 }), None).await.err().unwrap();
        assert!(e.contains("maxFrames must be a whole number"), "unexpected error: {e}");
    });
}

/// A socket opened with `maxFrames: 2048` takes a 400-frame burst its consumer has not read yet into its queue whole
/// (the Hub outbox may hold 2048 frames), where the default 256 parks its reading at 256.
#[test]
fn ws_open_max_frames_takes_a_burst_beyond_the_default_bound() {
    use futures::StreamExt;
    use tokio::net::TcpListener;

    const BURST: usize = 400;
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();

    shell.runtime.block_on(async move {
        for (max_frames, whole) in [(Some(2048), true), (None, false)] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            // The burst, then a Close: the client answers the Close only once its reading has taken every frame before it.
            let server = tokio::spawn(async move {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                for i in 0..BURST {
                    ws.send(Message::binary((i as u32).to_be_bytes().to_vec())).await.unwrap();
                }
                ws.send(Message::Close(None)).await.unwrap();
                loop {
                    match ws.next().await {
                        Some(Ok(Message::Close(_))) | None => return,
                        Some(Err(e)) => panic!("expected the client's Close, got error: {e}"),
                        Some(Ok(_)) => continue,
                    }
                }
            });

            let mut args = json!({ "url": format!("ws://127.0.0.1:{port}/ws"), "binary": true });
            if let Some(n) = max_frames {
                args["maxFrames"] = json!(n);
            }
            let bounds = crate::net::ws_bounds_of(&args).unwrap();
            assert_eq!(bounds.max_frames, max_frames.unwrap_or(256));
            let parked = Arc::new(tokio::sync::Notify::new());
            let parked_wait = parked.notified();
            tokio::pin!(parked_wait);
            parked_wait.as_mut().enable();
            let opened = inner.ws_open_with_bounds(&args, bounds, Some(parked.clone())).await.unwrap();
            let wid = opened.json["id"].as_u64().unwrap();
            let incoming_bytes = match inner.handle(wid).unwrap() {
                Handle::Ws { incoming_bytes, .. } => incoming_bytes,
                _ => unreachable!(),
            };

            if whole {
                // timer: test assertion deadline for the client's reading to take the whole burst and answer the Close
                tokio::time::timeout(std::time::Duration::from_secs(5), server)
                    .await
                    .expect("a 2048-frame bound must take the whole 400-frame burst unread and answer the Close")
                    .unwrap();
                assert_eq!(incoming_bytes.load(Ordering::Acquire), BURST * 4, "every frame of the burst queued unread");
            } else {
                // timer: test assertion deadline for the default bound's reading to park on its full queue
                tokio::time::timeout(std::time::Duration::from_secs(5), &mut parked_wait)
                    .await
                    .expect("the default 256-frame bound must park before the 400-frame burst is queued");
                assert_eq!(incoming_bytes.load(Ordering::Acquire), 256 * 4, "reading parks with 256 frames queued");
            }
            for i in 0..BURST {
                let a = inner.run("ws.next", json!({ "id": wid }), None).await.unwrap_or_else(|e| panic!("frame {i}: {e}"));
                assert_eq!(a.json, json!({ "binary": true }), "frame {i}");
                assert_eq!(a.bytes.unwrap(), (i as u32).to_be_bytes().to_vec(), "frame {i}");
            }
            inner.run("ws.close", json!({ "id": wid }), None).await.unwrap();
        }
    });
}

#[test]
fn happy_eyeballs_interleaves_address_families_per_rfc_8305() {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
    let v6_1 = SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)), 443);
    let v6_2 = SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 2)), 443);
    let v6_3 = SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 3)), 443);
    let v4_1 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1)), 443);
    let v4_2 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 2)), 443);

    assert_eq!(crate::net::interleave_happy_eyeballs(vec![]), vec![]);
    assert_eq!(
        crate::net::interleave_happy_eyeballs(vec![v6_1, v6_2, v6_3, v4_1, v4_2]),
        vec![v6_1, v4_1, v6_2, v4_2, v6_3]
    );
    assert_eq!(
        crate::net::interleave_happy_eyeballs(vec![v4_1, v4_2, v6_1]),
        vec![v4_1, v6_1, v4_2]
    );
    assert_eq!(crate::net::interleave_happy_eyeballs(vec![v6_1, v6_2]), vec![v6_1, v6_2]);
}

#[test]
fn happy_eyeballs_virtual_clock_stagger_fast_fail_and_cancellation() {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    struct DropFlag(Arc<AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }

    let rt = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
    rt.block_on(async {
        let v6_1 = SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)), 443);
        let v6_2 = SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 2)), 443);
        let v4_1 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1)), 443);
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_for_dial = cancelled.clone();

        // 1. Two blackholed AAAA records before one reachable IPv4:
        // interleaving puts v4_1 second, so virtual clock advances exactly 250 ms and cancels v6_1.
        let started = tokio::time::Instant::now();
        let winner = crate::net::race_happy_eyeballs(
            vec![v6_1, v6_2, v4_1],
            crate::net::HAPPY_EYEBALLS_DELAY,
            "no address",
            move |addr| {
                let flag = cancelled_for_dial.clone();
                async move {
                    if addr.is_ipv6() {
                        let _guard = DropFlag(flag);
                        std::future::pending::<Result<SocketAddr, String>>().await
                    } else {
                        Ok(addr)
                    }
                }
            },
        )
        .await
        .expect("should select v4_1 at exact 250 ms virtual stagger");
        assert_eq!(winner, v4_1);
        assert_eq!(started.elapsed(), crate::net::HAPPY_EYEBALLS_DELAY, "exact 250 ms virtual stagger");
        tokio::task::yield_now().await;
        assert!(cancelled.load(Ordering::Acquire), "blackholed loser must be cancelled immediately");

        // 2. Fast-fail on first address respects RFC 8305 §5 10 ms minimum attempt delay (not 250 ms stagger).
        let fast_started = tokio::time::Instant::now();
        let winner2 = crate::net::race_happy_eyeballs(
            vec![v6_1, v4_1],
            crate::net::HAPPY_EYEBALLS_DELAY,
            "no address",
            |addr| async move {
                if addr.is_ipv6() {
                    Err("connection refused".to_string())
                } else {
                    Ok(addr)
                }
            },
        )
        .await
        .expect("fast-fail should advance after 10 ms min delay");
        assert_eq!(winner2, v4_1);
        assert_eq!(fast_started.elapsed(), crate::net::HAPPY_EYEBALLS_MIN_DELAY, "fast-fail must honor 10 ms min delay");

        // 3. Consecutive fast failures space each attempt by exactly 10 ms (0 -> 10 -> 20 ms).
        let burst_started = tokio::time::Instant::now();
        let launch_times = Arc::new(std::sync::Mutex::new(Vec::<Duration>::new()));
        let lt = launch_times.clone();
        let winner3 = crate::net::race_happy_eyeballs(
            vec![v6_1, v6_2, v4_1],
            crate::net::HAPPY_EYEBALLS_DELAY,
            "no address",
            move |addr| {
                let lt = lt.clone();
                async move {
                    lt.lock().unwrap().push(burst_started.elapsed());
                    if addr == v6_2 {
                        Ok(addr)
                    } else {
                        Err("connection refused".to_string())
                    }
                }
            },
        )
        .await
        .expect("third attempt should win after two fast fails");
        assert_eq!(winner3, v6_2);
        assert_eq!(
            *launch_times.lock().unwrap(),
            vec![Duration::ZERO, Duration::from_millis(10), Duration::from_millis(20)],
            "consecutive fast failures must be rate-limited by 10 ms min delay"
        );

        // 4. Winner arriving during the 10 ms rate-limit wait returns immediately without waiting for the 10 ms timer.
        let win_during_wait_started = tokio::time::Instant::now();
        let third_launched = Arc::new(AtomicBool::new(false));
        let tl = third_launched.clone();
        let winner4 = crate::net::race_happy_eyeballs(
            vec![v6_1, v6_2, v4_1],
            crate::net::HAPPY_EYEBALLS_DELAY,
            "no address",
            move |addr| {
                let tl = tl.clone();
                async move {
                    if addr == v6_1 {
                        // Fails 5 ms after v4_1 launches at 250 ms (i.e. at t=255 ms), triggering a 5 ms remaining min_delay wait.
                        tokio::time::sleep(Duration::from_millis(255)).await;
                        Err("late v6_1 fail".to_string())
                    } else if addr == v4_1 {
                        // Succeeds at t=257 ms (2 ms into the 5 ms remaining min_delay wait).
                        tokio::time::sleep(Duration::from_millis(7)).await;
                        Ok(addr)
                    } else {
                        tl.store(true, Ordering::Release);
                        Ok(addr)
                    }
                }
            },
        )
        .await
        .expect("in-flight v4_1 must win during 10 ms min-delay wait");
        assert_eq!(winner4, v4_1);
        assert_eq!(win_during_wait_started.elapsed(), Duration::from_millis(257), "must return immediately on winner during wait");
        assert!(!third_launched.load(Ordering::Acquire), "must not launch third attempt after winner arrives");

        // 5. Late failure of an older attempt while a newer attempt is < 10 ms old still respects 10 ms since last_started.
        let late_started = tokio::time::Instant::now();
        let third_at = Arc::new(std::sync::Mutex::new(None::<Duration>));
        let ta = third_at.clone();
        let winner5 = crate::net::race_happy_eyeballs(
            vec![v6_1, v6_2, v4_1],
            crate::net::HAPPY_EYEBALLS_DELAY,
            "no address",
            move |addr| {
                let ta = ta.clone();
                async move {
                    if addr == v6_1 {
                        // Fails at t=253 ms, only 3 ms after v4_1 launched at t=250 ms.
                        tokio::time::sleep(Duration::from_millis(253)).await;
                        Err("late v6_1 fail".to_string())
                    } else if addr == v4_1 {
                        std::future::pending::<Result<SocketAddr, String>>().await
                    } else {
                        *ta.lock().unwrap() = Some(late_started.elapsed());
                        Ok(addr)
                    }
                }
            },
        )
        .await
        .expect("v6_2 should launch at 260 ms and win");
        assert_eq!(winner5, v6_2);
        assert_eq!(*third_at.lock().unwrap(), Some(Duration::from_millis(260)), "late failure must wait until 10 ms after v4_1 started");

        // 6. All failures propagate the error cleanly.
        let err = crate::net::race_happy_eyeballs::<SocketAddr, _, _>(
            vec![v6_1, v4_1],
            crate::net::HAPPY_EYEBALLS_DELAY,
            "no address",
            |addr| async move { Err(format!("failed {addr}")) },
        )
        .await
        .unwrap_err();
        assert!(err.contains("failed"), "unexpected error: {err}");
    });
}

#[test]
fn happy_eyeballs_connects_real_loopback_with_nodelay() {
    use std::net::{IpAddr, Ipv6Addr, SocketAddr};
    use std::time::Duration;

    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let v4_ok = listener.local_addr().unwrap();
        let accept = tokio::spawn(async move { listener.accept().await.unwrap() });
        let v6_refused = SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)), v4_ok.port());

        let stream = crate::net::race_happy_eyeballs(
            vec![v6_refused, v4_ok],
            crate::net::HAPPY_EYEBALLS_DELAY,
            "no address",
            |addr| async move {
                if addr.is_ipv6() {
                    Err("connection refused".to_string())
                } else {
                    crate::net::dial_tcp_keepalive_dscp(addr, None, Some(Duration::from_secs(10))).await
                }
            },
        )
        .await
        .expect("should connect to real IPv4 loopback listener");
        assert_eq!(stream.peer_addr().unwrap(), v4_ok);
        assert!(stream.nodelay().unwrap(), "TCP_NODELAY preserved");
        let _ = accept.await.unwrap();
    });
}

/// A DHT's lookup that keeps what is announced through it, finding every endpoint there, until it is let go.
#[derive(Debug)]
struct ToldDht {
    told: Arc<StdMutex<Vec<String>>>,
    let_go: Arc<AtomicU64>,
}

impl iroh::address_lookup::AddressLookup for ToldDht {
    fn publish(&self, data: &iroh::address_lookup::EndpointData) {
        self.told.lock().unwrap().push(data.user_data().map(ToString::to_string).unwrap_or_default());
    }

    fn resolve(&self, id: iroh::EndpointId) -> Option<n0_future::boxed::BoxStream<Result<iroh::address_lookup::Item, iroh::address_lookup::Error>>> {
        let item = iroh::address_lookup::Item::new(iroh::address_lookup::EndpointInfo::new(id), "told", None);
        Some(Box::pin(n0_future::stream::iter([Ok(item)])))
    }
}

impl Drop for ToldDht {
    fn drop(&mut self) {
        self.let_go.fetch_add(1, Ordering::SeqCst);
    }
}

/// `iroh.setDht` puts the DHT on and off under the endpoint there: on, what the endpoint last announced goes there at
/// once and what it announces next too, and endpoints are found through it; off, neither, and its lookup is let go.
#[test]
fn the_dht_is_put_on_and_off_under_the_endpoint_bound() {
    use iroh::address_lookup::{AddressLookup, EndpointData};
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let (told, let_go, made) = (Arc::new(StdMutex::new(Vec::new())), Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
        let make: MakeDht = {
            let (told, let_go, made) = (told.clone(), let_go.clone(), made.clone());
            Arc::new(move |_| {
                made.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(ToldDht { told: told.clone(), let_go: let_go.clone() }))
            })
        };
        let dht = DhtSwitch::new(make.clone());
        // (the switch is not among the endpoint's lookups here: the endpoint announces its addresses by itself too, whenever
        // it finds them, which would come between the words announced below)
        let word = |w: &str| EndpointData::from_iter([]).with_user_data(w.parse::<iroh::address_lookup::UserData>().unwrap());
        let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let (peer, sockets) = (SecretKey::from_bytes(&[3; 32]).public(), endpoint.bound_sockets());
        let id = inner.keep(Handle::Endpoint(endpoint.clone(), Arc::new(Kept { dht: Some(dht.clone()), ..Kept::default() })));
        let set = |on: bool| inner.run("iroh.setDht", json!({ "id": id, "on": on }), None);
        let last = || told.lock().unwrap().last().cloned();

        dht.publish(&word("two"));
        assert_eq!((last(), made.load(Ordering::SeqCst)), (None, 0), "bound with it off");
        assert!(dht.resolve(peer).is_none());

        set(true).await.unwrap();
        assert_eq!(last().as_deref(), Some("two"), "what it announced before, at once");
        dht.publish(&word("three"));
        assert_eq!(last().as_deref(), Some("three"));
        assert!(dht.resolve(peer).is_some());
        set(true).await.unwrap();
        assert_eq!((made.load(Ordering::SeqCst), let_go.load(Ordering::SeqCst)), (1, 0), "on already: the one there kept");

        set(false).await.unwrap();
        assert_eq!(let_go.load(Ordering::SeqCst), 1);
        dht.publish(&word("four"));
        assert!(!told.lock().unwrap().iter().any(|t| t == "four"), "nothing announced while it is off");
        assert!(dht.resolve(peer).is_none());

        set(true).await.unwrap();
        assert_eq!((last().as_deref(), made.load(Ordering::SeqCst)), (Some("four"), 2));
        assert_eq!(endpoint.bound_sockets(), sockets, "the endpoint there all along");

        assert!(inner.run("iroh.setDht", json!({ "id": id }), None).await.is_err());
        drop(endpoint);
        inner.run("iroh.close", json!({ "id": id, "forget": true }), None).await.unwrap();
        assert_eq!(let_go.load(Ordering::SeqCst), 2, "let go with the endpoint");

        // Among an endpoint's lookups as it is bound: put on there, and given what the endpoint announces.
        for on in [false, true] {
            let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).address_lookup(SwitchedDht(DhtSwitch::new(make.clone()), on)).bind().await.unwrap();
            assert_eq!(made.load(Ordering::SeqCst), if on { 3 } else { 2 });
            endpoint.set_user_data_for_address_lookup(Some("bound".parse().unwrap()));
            assert_eq!(told.lock().unwrap().iter().any(|t| t == "bound"), on);
            endpoint.close().await;
        }
    });
}

/// Making the DHT's lookup takes as long as the DNS does. Meanwhile the endpoint announces and looks up without waiting;
/// once made, the lookup is told the latest of what was announced. Nothing is put on under an endpoint closed meanwhile.
#[test]
fn an_endpoint_does_not_wait_for_its_dht_to_be_made() {
    use iroh::address_lookup::{AddressLookup, EndpointData};
    use std::time::Duration;
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        async fn soon<T>(what: &str, work: impl std::future::Future<Output = T>) -> T {
            tokio::time::timeout(Duration::from_secs(10), work).await.unwrap_or_else(|_| panic!("{what}: waited for the DHT to be made"))
        }
        let (told, let_go) = (Arc::new(StdMutex::new(Vec::new())), Arc::new(AtomicU64::new(0)));
        let (making, mut started) = tokio::sync::mpsc::unbounded_channel();
        let (go_on, held) = std::sync::mpsc::channel::<()>();
        let dht = DhtSwitch::new({
            let (told, let_go, held) = (told.clone(), let_go.clone(), StdMutex::new(held));
            Arc::new(move |_| {
                making.send(()).unwrap();
                let _ = held.lock().unwrap().recv();
                Ok(Box::new(ToldDht { told: told.clone(), let_go: let_go.clone() }))
            })
        });
        let word = |w: &str| EndpointData::from_iter([]).with_user_data(w.parse::<iroh::address_lookup::UserData>().unwrap());
        // (not among the endpoint's lookups, as above)
        let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let key = endpoint.secret_key().clone();
        let peer = SecretKey::from_bytes(&[3; 32]).public();
        let id = inner.keep(Handle::Endpoint(endpoint.clone(), Arc::new(Kept { dht: Some(dht.clone()), ..Kept::default() })));
        drop(endpoint);
        let turn_on = || {
            let inner = inner.clone();
            tokio::spawn(async move { inner.run("iroh.setDht", json!({ "id": id, "on": true }), None).await.map(|_| ()) })
        };
        // What the endpoint calls, on a thread of its own: one that waited would stop this one too.
        let announce = |w: &str| {
            let (dht, data) = (dht.clone(), word(w));
            tokio::task::spawn_blocking(move || {
                dht.publish(&data);
                dht.resolve(peer).is_some()
            })
        };

        dht.publish(&word("one"));
        let turned = turn_on();
        started.recv().await.unwrap();
        assert!(!soon("announcing", announce("two")).await.unwrap());
        assert!(told.lock().unwrap().is_empty());
        go_on.send(()).unwrap();
        turned.await.unwrap().unwrap();
        assert_eq!(*told.lock().unwrap(), ["two"], "the latest, once");
        assert!(dht.resolve(peer).is_some());
        inner.run("iroh.setDht", json!({ "id": id, "on": false }), None).await.unwrap();
        assert_eq!(let_go.load(Ordering::SeqCst), 1);

        // Closed meanwhile: the close does not wait for it either, and what is made is let go, told nothing.
        let turned = turn_on();
        started.recv().await.unwrap();
        soon("closing", inner.run("iroh.close", json!({ "id": id, "forget": true }), None)).await.unwrap();
        assert!(turned.await.unwrap().is_err());
        go_on.send(()).unwrap();
        // (nothing says when it is let go: asked until it is)
        soon("letting go", async {
            while let_go.load(Ordering::SeqCst) < 2 {
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(dht.resolve(peer).is_none());

        // Off for good, even for one asked to turn on that nothing cancelled.
        let dht = DhtSwitch::new({
            let (told, let_go) = (told.clone(), let_go.clone());
            Arc::new(move |_| Ok(Box::new(ToldDht { told: told.clone(), let_go: let_go.clone() })))
        });
        dht.publish(&word("three"));
        dht.off();
        dht.turn(true, key).await.unwrap();
        assert!(dht.resolve(peer).is_none());
        assert_eq!((told.lock().unwrap().len(), let_go.load(Ordering::SeqCst)), (1, 3));
    });
}

/// The same through a DHT itself (nodes of its own here): a station's relay is found there by its id once it is on,
/// and nothing is looked up there once it is off.
#[test]
fn a_dht_put_on_announces_the_endpoint_bound() {
    use iroh::address_lookup::{AddressLookup, EndpointData};
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let nodes = n0_mainline::Testnet::new(3).await.unwrap();
        let from = || {
            let mut dht = n0_mainline::DhtBuilder::default();
            dht.bootstrap(&nodes.bootstrap);
            dht
        };
        let dht = DhtSwitch::of(from());
        // (not among the endpoint's lookups, as above: what it announces itself, no relay, would take the place of this)
        let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let id = inner.keep(Handle::Endpoint(endpoint.clone(), Arc::new(Kept { dht: Some(dht.clone()), ..Kept::default() })));
        let announced = EndpointData::from_iter([iroh::TransportAddr::Relay("https://relay.example/".parse().unwrap())]);
        let asker = from().build().unwrap();
        assert!(asker.bootstrapped().await.unwrap());
        let key = *endpoint.id().as_bytes();
        let found = || asker.get_mutable_most_recent(&key, None);

        dht.publish(&announced);
        assert!(found().await.unwrap().is_none(), "off: not announced");
        inner.run("iroh.setDht", json!({ "id": id, "on": true }), None).await.unwrap();
        // (its announcing never says it is done: asked until it is there; the test's own limit ends one that never is)
        dht.publish(&announced);
        while found().await.unwrap().is_none() {
            tokio::task::yield_now().await;
        }
        assert!(dht.resolve(endpoint.id()).is_some());
        inner.run("iroh.setDht", json!({ "id": id, "on": false }), None).await.unwrap();
        assert!(dht.resolve(endpoint.id()).is_none());
        drop(endpoint);
        inner.run("iroh.close", json!({ "id": id, "forget": true }), None).await.unwrap();
    });
}

/// Put off, or its endpoint closed, a DHT that has announced the endpoint is gone: its actor has ended, its UDP port free
/// again.
#[test]
fn a_dht_let_go_after_announcing_frees_its_port() {
    use iroh::address_lookup::{AddressLookup, EndpointData};
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        let nodes = n0_mainline::Testnet::new(3).await.unwrap();
        let from = || {
            let mut dht = n0_mainline::DhtBuilder::default();
            dht.bootstrap(&nodes.bootstrap);
            dht
        };
        // (below the ports systems hand out, which any other test may be given meanwhile)
        let free = |port: u16| std::net::UdpSocket::bind(("0.0.0.0", port)).is_ok();
        let first = 20_000 + (std::process::id() % 10_000) as u16;
        let port = (first..first + 1_000).find(|p| free(*p)).unwrap();
        let dht = DhtSwitch::of({
            let mut dht = from();
            dht.port(port);
            dht
        });
        let endpoint = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let key = *endpoint.id().as_bytes();
        let id = inner.keep(Handle::Endpoint(endpoint.clone(), Arc::new(Kept { dht: Some(dht.clone()), ..Kept::default() })));
        drop(endpoint);
        let asker = from().build().unwrap();
        assert!(asker.bootstrapped().await.unwrap());

        let mut before = None;
        for (relay, op, args) in [
            ("https://one.example/", "iroh.setDht", json!({ "id": id, "on": false })),
            ("https://two.example/", "iroh.close", json!({ "id": id, "forget": true })),
        ] {
            dht.publish(&EndpointData::from_iter([iroh::TransportAddr::Relay(relay.parse().unwrap())]));
            inner.run("iroh.setDht", json!({ "id": id, "on": true }), None).await.unwrap();
            assert!(!free(port), "the DHT's while it is on");
            // (as above: asked until what it announces is there)
            let there = loop {
                let there = asker.get_mutable_most_recent(&key, None).await.unwrap().map(|item| item.value().to_vec());
                if there.is_some() && there != before {
                    break there;
                }
                tokio::task::yield_now().await;
            };
            before = there;
            inner.run(op, args, None).await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while !free(port) {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("the DHT still there after {op}"));
        }
    });
}

/// An endpoint bound without `discovery` (`STILLFAIL_NO_DISCOVERY=1`) has no DHT to put on: asked to, it does nothing.
#[test]
fn an_endpoint_without_discovery_takes_no_dht() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();
    let inner = shell.inner.clone();
    shell.runtime.block_on(async move {
        for (discovery, some) in [(json!(false), false), (Value::Null, false), (json!(true), true)] {
            let bound = inner.run("iroh.bind", json!({ "relayUrls": [], "alpns": [], "discovery": discovery, "dht": false }), Some(vec![9; 32])).await.unwrap();
            let id = bound.json["id"].as_u64().unwrap();
            let Handle::Endpoint(_, kept) = inner.handle(id).unwrap() else { panic!("not an endpoint") };
            assert_eq!(kept.dht.is_some(), some, "{discovery}");
            if !some {
                inner.run("iroh.setDht", json!({ "id": id, "on": true }), None).await.unwrap();
                assert!(kept.dht.is_none());
            }
            drop(kept);
            inner.run("iroh.close", json!({ "id": id, "forget": true }), None).await.unwrap();
        }
    });
}

/// A request to a checked address goes there whatever proxy the environment names; the app's own client takes that proxy
/// (the control). The environment is the process's, so the test runs itself again with it set.
#[test]
fn an_entry_request_takes_no_proxy_of_the_environment() {
    const PROXY: &str = "STILLFAIL_TEST_ENTRY_PROXY";
    if std::env::var_os(PROXY).is_none() {
        let proxy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let at = proxy.local_addr().unwrap().to_string();
        let mut again = std::process::Command::new(std::env::current_exe().unwrap());
        again.args(["--exact", "tests::an_entry_request_takes_no_proxy_of_the_environment", "--nocapture"]);
        for no in ["NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy", "https_proxy"] {
            again.env_remove(no);
        }
        // (what each of the two connections says first: `CONNECT …` to a proxy, TLS's hello to a server)
        let first = std::thread::spawn(move || {
            let (mut to, _) = proxy.accept().unwrap();
            let mut b = [0u8; 7];
            std::io::Read::read_exact(&mut to, &mut b).unwrap();
            b
        });
        let out = again.env(PROXY, "1").env("HTTPS_PROXY", format!("http://{at}")).output().unwrap();
        assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert_eq!(&first.join().unwrap(), b"CONNECT", "the app's own client goes by the environment's proxy");
        return;
    }
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        let tls = crate::tls::tls_config();
        let entry = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = entry.local_addr().unwrap().port();
        let client = crate::net::entry_http_client(&tls, false, crate::net::Way::Entry("127.0.0.1".into(), port)).unwrap();
        let asked = tokio::spawn(client.get("https://api.example.test/user").send());
        let (mut to, _) = entry.accept().await.unwrap();
        assert_eq!(to.read_u8().await.unwrap(), 0x16, "TLS's hello, at the address itself");
        drop(to);
        assert!(asked.await.unwrap().is_err());
        // (the proxy answers nothing: it closes)
        assert!(crate::net::http_client(&tls, false).get("https://api.example.test/user").send().await.is_err());
    });
}

#[test]
fn unzstd_pool_reuses_cleanly_is_bounded_and_caps_bogus_content_size() {
    let dir = TempDir::new();
    let shell = Shell::start(dir.path().to_path_buf(), complete, ctx()).unwrap();

    // 1. Corrupt frame followed by close must leave zero state contamination when pooled decoder is reused.
    let valid_raw: Vec<u8> = (0..10_000).map(|i| format!("{{\"seq\":{i}}}\n")).collect::<String>().into_bytes();
    let valid_packed = zstd::stream::encode_all(&valid_raw[..], 3).unwrap();

    shell.call(14_001, "zstd.open".into(), b"{}", None);
    let id_bad = serde_json::from_str::<Value>(&answer(14_001).0).unwrap()["id"].as_u64().unwrap();
    shell.call(14_002, "zstd.push".into(), format!(r#"{{"id":{id_bad}}}"#).as_bytes(), Some(b"not valid zstd data at all".to_vec()));
    assert_ne!(answer(14_002).1, "");
    shell.call(14_003, "zstd.close".into(), format!(r#"{{"id":{id_bad}}}"#).as_bytes(), None);
    assert_eq!(answer(14_003).1, "");
    assert_eq!(shell.inner.unzstd_pool.lock().unwrap().len(), 0);

    // Normal small-window frame IS returned to the pool and reused cleanly.
    shell.call(14_004, "zstd.open".into(), b"{}", None);
    let id_ok = serde_json::from_str::<Value>(&answer(14_004).0).unwrap()["id"].as_u64().unwrap();
    shell.call(14_005, "zstd.push".into(), format!(r#"{{"id":{id_ok}}}"#).as_bytes(), Some(valid_packed.clone()));
    let (json, error, bytes) = answer(14_005);
    assert_eq!(error, "");
    assert_eq!(bytes.as_deref(), Some(valid_raw.as_slice()));
    assert_eq!(serde_json::from_str::<Value>(&json).unwrap()["whole"], json!(true));
    shell.call(14_006, "zstd.close".into(), format!(r#"{{"id":{id_ok}}}"#).as_bytes(), None);
    assert_eq!(answer(14_006).1, "");
    assert_eq!(shell.inner.unzstd_pool.lock().unwrap().len(), 1);

    // 2. Truncated frame followed by close + reuse.
    shell.call(14_007, "zstd.open".into(), b"{}", None);
    let id_cut = serde_json::from_str::<Value>(&answer(14_007).0).unwrap()["id"].as_u64().unwrap();
    shell.call(14_008, "zstd.push".into(), format!(r#"{{"id":{id_cut}}}"#).as_bytes(), Some(valid_packed[..valid_packed.len() / 2].to_vec()));
    let (json, error, _) = answer(14_008);
    assert_eq!(error, "");
    assert_eq!(serde_json::from_str::<Value>(&json).unwrap()["whole"], json!(false));
    shell.call(14_009, "zstd.close".into(), format!(r#"{{"id":{id_cut}}}"#).as_bytes(), None);
    assert_eq!(answer(14_009).1, "");

    shell.call(14_010, "zstd.open".into(), b"{}", None);
    let id_ok2 = serde_json::from_str::<Value>(&answer(14_010).0).unwrap()["id"].as_u64().unwrap();
    shell.call(14_011, "zstd.push".into(), format!(r#"{{"id":{id_ok2}}}"#).as_bytes(), Some(valid_packed.clone()));
    let (json, error, bytes) = answer(14_011);
    assert_eq!(error, "");
    assert_eq!(bytes.as_deref(), Some(valid_raw.as_slice()));
    assert_eq!(serde_json::from_str::<Value>(&json).unwrap()["whole"], json!(true));
    shell.call(14_012, "zstd.close".into(), format!(r#"{{"id":{id_ok2}}}"#).as_bytes(), None);
    assert_eq!(answer(14_012).1, "");

    // 3. Pool bound: opening 12 concurrent decoders and closing all keeps pool len <= UNZSTD_POOL_MAX (8).
    let mut ids = Vec::new();
    let mut call = 14_100;
    for _ in 0..12 {
        shell.call(call, "zstd.open".into(), b"{}", None);
        ids.push(serde_json::from_str::<Value>(&answer(call).0).unwrap()["id"].as_u64().unwrap());
        call += 1;
    }
    for id in ids {
        shell.call(call, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
        assert_eq!(answer(call).1, "");
        call += 1;
    }
    assert!(shell.inner.unzstd_pool.lock().unwrap().len() <= crate::zstd_ops::UNZSTD_POOL_MAX);
    assert_eq!(shell.inner.unzstd_pool.lock().unwrap().len(), crate::zstd_ops::UNZSTD_POOL_MAX);

    // 4. Forged huge frame_content_size header must be capped and must fail cleanly without OOM.
    // Magic 0xFD2FB528 LE, FHD 0xE0 (FCS=8B, single segment=1, no dict), bogus FCS = 1 TiB (0x0000_0100_0000_0000)
    let mut bogus = vec![0x28, 0xB5, 0x2F, 0xFD, 0xE0];
    bogus.extend_from_slice(&(1u64 << 40).to_le_bytes());
    bogus.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]); // invalid block payload
    let capped = crate::zstd_ops::Unzstd::initial_capacity(&bogus, true, 64 * 1024 * 1024);
    assert_eq!(capped, 128 * 1024);
    shell.call(call, "zstd.open".into(), b"{}", None);
    let id_bogus = serde_json::from_str::<Value>(&answer(call).0).unwrap()["id"].as_u64().unwrap();
    shell.call(call + 1, "zstd.push".into(), format!(r#"{{"id":{id_bogus}}}"#).as_bytes(), Some(bogus));
    assert_ne!(answer(call + 1).1, "");
    shell.call(call + 2, "zstd.close".into(), format!(r#"{{"id":{id_bogus}}}"#).as_bytes(), None);
    assert_eq!(answer(call + 2).1, "");

    // 5. Errored decoder is not returned to the pool.
    shell.inner.unzstd_pool.lock().unwrap().clear();
    let mut bad_frame = vec![0x28, 0xB5, 0x2F, 0xFD, 0x20, 0x10, 0xFF, 0xFF, 0xFF, 0xFF];
    bad_frame.extend_from_slice(&[0x00; 16]);
    shell.call(call + 3, "zstd.open".into(), b"{}", None);
    let id_bad = serde_json::from_str::<Value>(&answer(call + 3).0).unwrap()["id"].as_u64().unwrap();
    shell.call(call + 4, "zstd.push".into(), format!(r#"{{"id":{id_bad}}}"#).as_bytes(), Some(bad_frame));
    assert_ne!(answer(call + 4).1, "");
    shell.call(call + 5, "zstd.close".into(), format!(r#"{{"id":{id_bad}}}"#).as_bytes(), None);
    assert_eq!(answer(call + 5).1, "");
    assert_eq!(shell.inner.unzstd_pool.lock().unwrap().len(), 0);

    // 6. Large-window frame (WindowLog 24 = 16 MiB > UNZSTD_POOL_MAX_BYTES 4 MiB) is not returned to pool.
    let mut large_win_raw = Vec::with_capacity(6 * 1024 * 1024);
    for i in 0..81920u32 {
        large_win_raw.extend_from_slice(format!("row={i:06} payload=alpha-beta-gamma-delta-epsilon-zeta-eta-theta-0123456789\n").as_bytes());
    }
    let mut cctx = zstd::zstd_safe::CCtx::try_create().unwrap();
    cctx.set_parameter(zstd::zstd_safe::CParameter::WindowLog(24)).unwrap();
    cctx.set_parameter(zstd::zstd_safe::CParameter::CompressionLevel(3)).unwrap();
    let mut large_win_packed = Vec::new();
    let mut in_pos = 0;
    let mut out_chunk = vec![0u8; 64 * 1024];
    loop {
        let mut in_buf = zstd::zstd_safe::InBuffer::around(&large_win_raw[in_pos..]);
        let mut out_buf = zstd::zstd_safe::OutBuffer::around(&mut out_chunk);
        let dir = zstd::zstd_safe::zstd_sys::ZSTD_EndDirective::ZSTD_e_end;
        let rem = cctx.compress_stream2(&mut out_buf, &mut in_buf, dir).unwrap();
        in_pos += in_buf.pos();
        large_win_packed.extend_from_slice(out_buf.as_slice());
        if in_pos == large_win_raw.len() && rem == 0 {
            break;
        }
    }
    shell.inner.unzstd_pool.lock().unwrap().clear();
    shell.call(call + 6, "zstd.open".into(), b"{}", None);
    let id_big = serde_json::from_str::<Value>(&answer(call + 6).0).unwrap()["id"].as_u64().unwrap();
    shell.call(call + 7, "zstd.push".into(), format!(r#"{{"id":{id_big},"most":10485760}}"#).as_bytes(), Some(large_win_packed));
    let (json, error, bytes) = answer(call + 7);
    assert_eq!(error, "");
    let got = bytes.as_deref().unwrap_or(&[]);
    assert_eq!(got.len(), large_win_raw.len(), "large-window decoded length mismatch");
    assert!(got == large_win_raw.as_slice(), "large-window decoded bytes mismatch");
    assert_eq!(serde_json::from_str::<Value>(&json).unwrap()["whole"], json!(true));
    shell.call(call + 8, "zstd.close".into(), format!(r#"{{"id":{id_big}}}"#).as_bytes(), None);
    assert_eq!(answer(call + 8).1, "");
    assert_eq!(shell.inner.unzstd_pool.lock().unwrap().len(), 0);
    call += 3;

    // 5. Content-size frames vs streaming (no content-size) frames decode byte-identically (small and large).
    for raw_len in [64 * 1024usize, 2 * 1024 * 1024usize] {
        let raw: Vec<u8> = (0..raw_len).map(|i| b'a' + (i % 26) as u8).collect();
        let with_size = zstd::bulk::Compressor::new(3).unwrap().compress(&raw).unwrap();
        let mut enc = zstd::stream::raw::Encoder::new(3).unwrap();
        let mut streaming = Vec::new();
        let mut tmp = vec![0u8; 64 * 1024];
        {
            use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
            let mut inb = InBuffer::around(&raw);
            while inb.pos() < raw.len() {
                let mut outb = OutBuffer::around(&mut tmp[..]);
                enc.run(&mut inb, &mut outb).unwrap();
                let n = outb.pos();
                streaming.extend_from_slice(&tmp[..n]);
            }
            loop {
                let mut outb = OutBuffer::around(&mut tmp[..]);
                let left = enc.finish(&mut outb, true).unwrap();
                let n = outb.pos();
                streaming.extend_from_slice(&tmp[..n]);
                if left == 0 {
                    break;
                }
            }
        }
        assert!(zstd::zstd_safe::get_frame_content_size(&with_size).unwrap().is_some());
        assert!(zstd::zstd_safe::get_frame_content_size(&streaming).unwrap().is_none());

        for packed in [with_size, streaming] {
            shell.call(call, "zstd.open".into(), b"{}", None);
            let id = serde_json::from_str::<Value>(&answer(call).0).unwrap()["id"].as_u64().unwrap();
            call += 1;
            let mut out = Vec::new();
            for pc in packed.chunks(16 * 1024) {
                shell.call(call, "zstd.push".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), Some(pc.to_vec()));
                let (_, error, bytes) = answer(call);
                assert_eq!(error, "");
                out.extend_from_slice(&bytes.unwrap_or_default());
                call += 1;
            }
            assert_eq!(out, raw);
            shell.call(call, "zstd.close".into(), format!(r#"{{"id":{id}}}"#).as_bytes(), None);
            assert_eq!(answer(call).1, "");
            call += 1;
        }
    }
}
