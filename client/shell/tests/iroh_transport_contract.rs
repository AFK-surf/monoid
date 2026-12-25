use std::collections::HashMap;
use std::ffi::{CString, c_void};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::slice;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::Mutex;
use std::time::Duration;

use iroh::{EndpointAddr, RelayMode, SecretKey};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use stillfail_shell::{
    Shell, sf_free, sf_shell_call, sf_shell_call_sync, sf_shell_screen_ack,
    sf_shell_screen_ack_wait, sf_shell_screen_input, sf_shell_set_say, sf_shell_start,
    sf_shell_stats, sf_shell_stop,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
#[cfg(unix)]
use tokio::net::UnixListener;

type Answer = Result<(Value, Option<Vec<u8>>), String>;

const PIPE_END: u32 = 0xFFFF_FFFE;
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(unix)]
const HEAD_KIND_STREAM: u8 = 2;
#[cfg(unix)]
const HEAD_KIND_SKIP: u8 = 3;

struct CallbackState {
    tx: Sender<(u64, Answer)>,
    counts: Mutex<HashMap<u64, usize>>,
}

extern "C" fn complete(
    ctx: *mut c_void,
    id: u64,
    json: *const u8,
    json_len: usize,
    error: *const u8,
    error_len: usize,
    bytes: *const u8,
    bytes_len: usize,
    has_bytes: u8,
) {
    // The native callback borrows each buffer until it returns.
    let state = unsafe { &*ctx.cast::<CallbackState>() };
    *state.counts.lock().unwrap().entry(id).or_default() += 1;
    let data = |ptr, len| {
        if len == 0 {
            Vec::new()
        } else {
            unsafe { slice::from_raw_parts(ptr, len) }.to_vec()
        }
    };
    let answer = if error_len > 0 {
        Err(String::from_utf8_lossy(&data(error, error_len)).into_owned())
    } else {
        let json = serde_json::from_slice(&data(json, json_len)).map_err(|error| error.to_string());
        json.map(|json| (json, (has_bytes != 0).then(|| data(bytes, bytes_len))))
    };
    let _ = state.tx.send((id, answer));
}

#[derive(Default)]
struct SayState {
    messages: Mutex<Vec<(Value, Option<Vec<u8>>)>>,
}

extern "C" fn on_say(
    ctx: *mut c_void,
    json: *const u8,
    json_len: usize,
    bytes: *const u8,
    bytes_len: usize,
) {
    let state = unsafe { &*ctx.cast::<SayState>() };
    let json_bytes = if json_len == 0 {
        Vec::new()
    } else {
        unsafe { slice::from_raw_parts(json, json_len) }.to_vec()
    };
    let value = serde_json::from_slice(&json_bytes).unwrap_or(Value::Null);
    let payload = if bytes.is_null() {
        None
    } else if bytes_len == 0 {
        Some(Vec::new())
    } else {
        Some(unsafe { slice::from_raw_parts(bytes, bytes_len) }.to_vec())
    };
    state.messages.lock().unwrap().push((value, payload));
}

struct Native {
    shell: *mut Shell,
    state: Option<Box<CallbackState>>,
    say_state: Option<Box<SayState>>,
    answers: Receiver<(u64, Answer)>,
    pending: HashMap<u64, Answer>,
    next_id: u64,
    dir: PathBuf,
}

impl Native {
    fn start() -> Self {
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce).unwrap();
        let dir = std::env::temp_dir().join(format!("shell-iroh-contract-{}", hex::encode(nonce)));
        std::fs::create_dir(&dir).unwrap();
        let path = CString::new(dir.to_str().unwrap()).unwrap();
        let (tx, answers) = channel();
        let mut state = Box::new(CallbackState {
            tx,
            counts: Mutex::default(),
        });
        let shell = unsafe {
            sf_shell_start(
                path.as_ptr(),
                complete,
                (&mut *state as *mut CallbackState).cast(),
            )
        };
        assert!(!shell.is_null());
        Self {
            shell,
            state: Some(state),
            say_state: None,
            answers,
            pending: HashMap::new(),
            next_id: 0,
            dir,
        }
    }

    fn enable_say(&mut self) {
        let mut say_state = Box::new(SayState::default());
        unsafe {
            sf_shell_set_say(
                self.shell,
                on_say,
                (&mut *say_state as *mut SayState).cast(),
            );
        }
        self.say_state = Some(say_state);
    }

    fn start_call(&mut self, op: &str, args: Value, payload: Option<&[u8]>) -> u64 {
        self.next_id += 1;
        let id = self.next_id;
        let op = CString::new(op).unwrap();
        let json = args.to_string();
        let data = payload.unwrap_or_default();
        unsafe {
            sf_shell_call(
                self.shell,
                id,
                op.as_ptr(),
                json.as_ptr(),
                json.len(),
                data.as_ptr(),
                data.len(),
                u8::from(payload.is_some()),
            );
        }
        id
    }

    fn answer_id_timeout(&mut self, id: u64, timeout: Duration) -> Answer {
        if let Some(answer) = self.pending.remove(&id) {
            return answer;
        }
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match self.answers.recv_timeout(left) {
                Ok((got_id, answer)) if got_id == id => return answer,
                Ok((got_id, answer)) => {
                    assert!(
                        self.pending.insert(got_id, answer).is_none(),
                        "duplicate callback for call {got_id}"
                    );
                }
                Err(error) => {
                    // Shutdown runs in the background, so a late callback can still use this context.
                    std::mem::forget(self.state.take());
                    std::mem::forget(self.say_state.take());
                    panic!("missing shell answer for call {id}: {error}");
                }
            }
        }
    }

    fn answer_id(&mut self, id: u64) -> Answer {
        self.answer_id_timeout(id, ANSWER_TIMEOUT)
    }

    fn call(&mut self, op: &str, args: Value) -> Answer {
        let id = self.start_call(op, args, None);
        self.answer_id(id)
    }

    fn call_bytes(&mut self, op: &str, args: Value, payload: &[u8]) -> Answer {
        let id = self.start_call(op, args, Some(payload));
        self.answer_id(id)
    }

    fn call_sync(&self, op: &str, args: Value) -> Result<Value, String> {
        let op = CString::new(op).unwrap();
        let json = args.to_string();
        let mut out_len = 0usize;
        let ptr = unsafe {
            sf_shell_call_sync(
                self.shell,
                op.as_ptr(),
                json.as_ptr(),
                json.len(),
                &mut out_len,
            )
        };
        assert!(!ptr.is_null());
        let raw = unsafe { slice::from_raw_parts(ptr, out_len) }.to_vec();
        unsafe { sf_free(ptr, out_len) };
        let parsed: Value = serde_json::from_slice(&raw).unwrap();
        if let Some(error) = parsed.get("error").and_then(Value::as_str) {
            Err(error.to_string())
        } else {
            Ok(parsed.get("value").cloned().unwrap_or(Value::Null))
        }
    }

    fn callback_count(&self, id: u64) -> usize {
        self.state
            .as_ref()
            .and_then(|s| s.counts.lock().unwrap().get(&id).copied())
            .unwrap_or(0)
    }

    fn bind_loopback(&mut self, seed: u8, alpn: &[u8]) -> (u64, String, Vec<String>) {
        let key = [seed; 32];
        let (reply, _) = self
            .call_bytes(
                "iroh.bind",
                json!({
                    "relayUrls": [],
                    "alpns": [hex::encode(alpn)],
                    "bindAddr": "127.0.0.1:0",
                    "dht": false
                }),
                &key,
            )
            .unwrap();
        let ep = reply["id"].as_u64().unwrap();
        let id = self
            .call_sync("iroh.endpointId", json!({ "id": ep }))
            .unwrap()
            .as_str()
            .unwrap()
            .to_string();
        let sockets: Vec<String> = serde_json::from_value(
            self.call_sync("iroh.sockets", json!({ "id": ep })).unwrap(),
        )
        .unwrap();
        assert!(!sockets.is_empty(), "loopback endpoint must bind sockets");
        (ep, id, sockets)
    }

    fn connect_pair(&mut self, alpn: &[u8]) -> (u64, u64, u64, u64, String, String) {
        let (server_ep, server_id, server_sockets) = self.bind_loopback(0x41, alpn);
        let (client_ep, client_id, _) = self.bind_loopback(0x42, alpn);
        let server_addr = json!({
            "id": server_id,
            "ips": server_sockets,
        });
        assert_eq!(
            self.call_sync("iroh.addAddr", json!({ "id": client_ep, "addr": server_addr }))
                .unwrap(),
            Value::Null
        );
        let accept_call = self.start_call("iroh.accept", json!({ "id": server_ep }), None);
        // Mutate backing ALPN slice immediately after sf_shell_call to prove synchronous copy.
        let mut alpn_buf = alpn.to_vec();
        let connect_call = self.start_call(
            "iroh.connect",
            json!({ "id": client_ep, "addr": server_addr }),
            Some(&alpn_buf),
        );
        alpn_buf.fill(0x5A);
        assert_eq!(alpn_buf[0], 0x5A);
        let (client_reply, _) = self.answer_id(connect_call).unwrap();
        let (server_reply, _) = self.answer_id(accept_call).unwrap();
        let client_conn = client_reply["id"].as_u64().unwrap();
        let server_conn = server_reply["id"].as_u64().unwrap();
        assert_eq!(server_reply["alpn"].as_str(), Some(hex::encode(alpn).as_str()));
        (server_ep, client_ep, server_conn, client_conn, server_id, client_id)
    }

    fn connect(&mut self, server: u64, client: u64, addr: &Value, alpn: &[u8]) -> (u64, u64) {
        let accept = self.start_call("iroh.accept", json!({ "id": server }), None);
        let dial = self
            .call_bytes("iroh.connect", json!({ "id": client, "addr": addr }), alpn)
            .unwrap()
            .0;
        let taken = self.answer_id(accept).unwrap().0;
        assert_eq!(taken["alpn"], hex::encode(alpn));
        (taken["id"].as_u64().unwrap(), dial["id"].as_u64().unwrap())
    }

    fn open_bi(&mut self, server: u64, client: u64, prefix: &[u8]) -> (u64, u64) {
        let reply = self.call("conn.openBi", json!({ "id": client })).unwrap().0;
        let send = reply["id"].as_u64().unwrap();
        self.call_bytes("istream.write", json!({ "id": send }), prefix)
            .unwrap();
        let reply = self
            .call("conn.acceptBi", json!({ "id": server }))
            .unwrap()
            .0;
        (reply["id"].as_u64().unwrap(), send)
    }

    fn read_exact(&mut self, stream: u64, length: usize) -> Vec<u8> {
        let mut received = Vec::with_capacity(length);
        while received.len() < length {
            let (_, bytes) = self.call("istream.read", json!({ "id": stream })).unwrap();
            let bytes = bytes.expect("stream ended before the expected bytes");
            assert!(!bytes.is_empty());
            received.extend(bytes);
            assert!(received.len() <= length);
        }
        received
    }

    fn finish(&mut self, stream: u64) {
        self.call("istream.finish", json!({ "id": stream }))
            .unwrap();
    }

    fn expect_end(&mut self, stream: u64) {
        assert_eq!(
            self.call("istream.read", json!({ "id": stream })).unwrap(),
            (json!({ "end": true }), None)
        );
    }

    fn stats(&self) -> Value {
        let mut out_len = 0usize;
        let ptr = unsafe { sf_shell_stats(&mut out_len) };
        assert!(!ptr.is_null());
        let raw = unsafe { slice::from_raw_parts(ptr, out_len) }.to_vec();
        unsafe { sf_free(ptr, out_len) };
        serde_json::from_slice(&raw).unwrap()
    }
}

impl Drop for Native {
    fn drop(&mut self) {
        unsafe { sf_shell_stop(self.shell) };
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn iroh_bind_introspection_and_close_to_unbound_then_forget() {
    let mut native = Native::start();

    // Non-32-byte key must fail.
    assert_eq!(
        native
            .call_bytes("iroh.bind", json!({ "relayUrls": [], "alpns": [], "dht": false }), &[1; 31])
            .unwrap_err(),
        "the key is not 32 bytes"
    );

    let key = [0x11u8; 32];
    let expected_id = hex::encode(SecretKey::from_bytes(&key).public().as_bytes());
    let alpn = b"stillfail/contract-bind";
    let (ep, got_id, sockets) = native.bind_loopback(0x11, alpn);
    assert_eq!(got_id, expected_id);
    assert!(!sockets.is_empty());

    assert_eq!(
        native.call_sync("iroh.relayStatus", json!({ "id": ep })).unwrap(),
        json!([])
    );
    assert_eq!(
        native
            .call("iroh.setAlpns", json!({ "id": ep, "alpns": [hex::encode(b"alt/alpn")] }))
            .unwrap()
            .0,
        json!({})
    );
    assert_eq!(
        native
            .call("iroh.setCongestion", json!({ "id": ep, "congestion": "cubic" }))
            .unwrap()
            .0,
        json!({})
    );
    assert_eq!(
        native
            .call("iroh.setCongestion", json!({ "id": ep, "congestion": "bbr" }))
            .unwrap()
            .0,
        json!({})
    );
    assert!(
        native
            .call("iroh.setCongestion", json!({ "id": ep, "congestion": "nope" }))
            .is_err()
    );
    assert_eq!(
        native.call("iroh.holdIncoming", json!({ "id": ep, "n": 0 })).unwrap().0,
        json!({})
    );

    // Close without forget transitions endpoint handle to Unbound.
    assert_eq!(native.call("iroh.close", json!({ "id": ep })).unwrap().0, json!({}));
    assert_eq!(
        native.call_sync("iroh.endpointId", json!({ "id": ep })).unwrap(),
        json!(expected_id)
    );
    assert_eq!(
        native.call_sync("iroh.sockets", json!({ "id": ep })).unwrap(),
        json!([])
    );
    assert_eq!(
        native.call_sync("iroh.relayStatus", json!({ "id": ep })).unwrap(),
        json!([])
    );
    assert_eq!(
        native
            .call_sync(
                "iroh.addAddr",
                json!({ "id": ep, "addr": { "id": expected_id, "ips": [] } })
            )
            .unwrap(),
        Value::Null
    );
    assert_eq!(
        native.call("iroh.online", json!({ "id": ep })).unwrap_err(),
        "the endpoint is closed"
    );
    assert_eq!(
        native
            .call_bytes(
                "iroh.connect",
                json!({ "id": ep, "addr": { "id": expected_id, "ips": [] } }),
                alpn
            )
            .unwrap_err(),
        "the endpoint is closed"
    );
    assert_eq!(
        native.call("iroh.accept", json!({ "id": ep })).unwrap().0,
        json!({ "end": true })
    );
    assert_eq!(
        native
            .call("iroh.probeRelay", json!({ "id": ep, "url": "https://relay.example/" }))
            .unwrap_err(),
        "the endpoint is closed"
    );
    assert_eq!(
        native.call("iroh.setRelayEntries", json!({ "id": ep, "entries": [] })).unwrap().0,
        json!({})
    );
    assert_eq!(
        native
            .call("iroh.networkChange", json!({ "id": ep, "reconnectRelays": false }))
            .unwrap()
            .0,
        json!({})
    );
    // Repeated close without forget is idempotent.
    assert_eq!(native.call("iroh.close", json!({ "id": ep })).unwrap().0, json!({}));

    // Close with forget removes the handle completely.
    assert_eq!(
        native.call("iroh.close", json!({ "id": ep, "forget": true })).unwrap().0,
        json!({})
    );
    assert!(
        native
            .call_sync("iroh.endpointId", json!({ "id": ep }))
            .unwrap_err()
            .contains("no handle")
    );
}

#[test]
fn iroh_connect_cancel_delivers_exactly_one_callback() {
    let mut native = Native::start();
    let alpn = b"stillfail/contract-cancel";
    let (server_ep, server_id, server_sockets) = native.bind_loopback(0x21, alpn);
    let (client_ep, _, _) = native.bind_loopback(0x22, alpn);

    // Server never calls iroh.accept, so the handshake remains in flight until cancelled.
    let connect_id = native.start_call(
        "iroh.connect",
        json!({
            "id": client_ep,
            "addr": { "id": server_id, "ips": server_sockets }
        }),
        Some(alpn),
    );

    let cancelled = native
        .call_sync("fetch.cancel", json!({ "id": connect_id }))
        .unwrap();
    assert_eq!(cancelled, json!(true));
    assert_eq!(native.answer_id(connect_id).unwrap_err(), "cancelled");

    // Second cancel for same id must return false.
    assert_eq!(
        native
            .call_sync("fetch.cancel", json!({ "id": connect_id }))
            .unwrap(),
        json!(false)
    );
    // Non-existent cancel id must return false.
    assert_eq!(
        native
            .call_sync("fetch.cancel", json!({ "id": 999_999_999u64 }))
            .unwrap(),
        json!(false)
    );

    // Closing both endpoints waits for every in-flight operation holding them to finish.
    native
        .call("iroh.close", json!({ "id": client_ep, "forget": true }))
        .unwrap();
    native
        .call("iroh.close", json!({ "id": server_ep, "forget": true }))
        .unwrap();
    assert_eq!(native.callback_count(connect_id), 1);
}

#[test]
fn conn_stats_paths_via_answers_and_gone_terminal_state() {
    let mut native = Native::start();
    let alpn = b"stillfail/contract-conn";
    let (server_ep, client_ep, server_conn, client_conn, server_id, client_id) =
        native.connect_pair(alpn);

    assert_eq!(
        native.call_sync("conn.remoteId", json!({ "id": client_conn })).unwrap(),
        json!(server_id)
    );
    assert_eq!(
        native.call_sync("conn.remoteId", json!({ "id": server_conn })).unwrap(),
        json!(client_id)
    );
    assert_eq!(
        native.call_sync("conn.alpn", json!({ "id": client_conn })).unwrap(),
        json!(hex::encode(alpn))
    );
    assert_eq!(
        native.call_sync("conn.closeReason", json!({ "id": client_conn })).unwrap(),
        Value::Null
    );

    let paths = native.call_sync("conn.paths", json!({ "id": client_conn })).unwrap();
    assert!(paths.as_array().is_some_and(|p| !p.is_empty()));
    let via = native.call_sync("conn.via", json!({ "id": client_conn })).unwrap();
    assert!(via == json!("direct") || via.is_null(), "unexpected via: {via}");

    assert_eq!(
        native
            .call("conn.answers", json!({ "id": client_conn, "within": 500 }))
            .unwrap()
            .0,
        json!(true)
    );

    // Move bytes over a bi stream so stats counters are non-zero before close.
    let accept_bi = native.start_call("conn.acceptBi", json!({ "id": server_conn }), None);
    let (open_bi, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let c_stream = open_bi["id"].as_u64().unwrap();
    native.call_bytes("istream.write", json!({ "id": c_stream }), b"stats-ping").unwrap();
    native.call("istream.finish", json!({ "id": c_stream })).unwrap();
    let (s_open, _) = native.answer_id(accept_bi).unwrap();
    let s_stream = s_open["id"].as_u64().unwrap();
    let (_, got) = native.call("istream.read", json!({ "id": s_stream })).unwrap();
    assert_eq!(got.unwrap(), b"stats-ping");
    let (eof, _) = native.call("istream.read", json!({ "id": s_stream })).unwrap();
    assert_eq!(eof, json!({ "end": true }));
    native.call("istream.finish", json!({ "id": s_stream })).unwrap();
    let (c_eof, _) = native.call("istream.read", json!({ "id": c_stream })).unwrap();
    assert_eq!(c_eof, json!({ "end": true }));

    let live_stats = native.call_sync("conn.stats", json!({ "id": client_conn })).unwrap();
    assert!(live_stats["txBytes"].as_u64().unwrap() > 0);
    assert!(live_stats["rxBytes"].as_u64().unwrap() > 0);

    // Close without forget and wait for Gone transition on both ends.
    let s_closed_call = native.start_call("conn.closed", json!({ "id": server_conn }), None);
    let c_closed_call = native.start_call("conn.closed", json!({ "id": client_conn }), None);
    native
        .call("conn.close", json!({ "id": client_conn, "code": 42, "reason": "bye" }))
        .unwrap();
    let (c_closed, _) = native.answer_id(c_closed_call).unwrap();
    let (s_closed, _) = native.answer_id(s_closed_call).unwrap();
    assert_eq!(c_closed["kind"], json!("local"));
    assert_eq!(s_closed["kind"], json!("application"));
    assert_eq!(s_closed["reason"], json!("bye"));

    // Closing the endpoint without forget waits for its connection-watcher tasks to finish,
    // guaranteeing Handle::Gone is installed with zero polling.
    native.call("iroh.close", json!({ "id": client_ep })).unwrap();

    // Verify full Gone terminal contract.
    assert_eq!(
        native.call_sync("conn.remoteId", json!({ "id": client_conn })).unwrap(),
        json!(server_id)
    );
    assert_eq!(
        native.call_sync("conn.alpn", json!({ "id": client_conn })).unwrap(),
        json!(hex::encode(alpn))
    );
    assert!(!native.call_sync("conn.closeReason", json!({ "id": client_conn })).unwrap().is_null());
    assert_eq!(
        native.call_sync("conn.paths", json!({ "id": client_conn })).unwrap(),
        json!([])
    );
    let gone_stats = native.call_sync("conn.stats", json!({ "id": client_conn })).unwrap();
    assert!(gone_stats["txBytes"].as_u64().unwrap() > 0);
    assert_eq!(native.call_sync("conn.via", json!({ "id": client_conn })).unwrap(), Value::Null);
    assert_eq!(
        native.call("conn.acceptBi", json!({ "id": client_conn })).unwrap().0,
        json!({ "end": true })
    );
    assert!(native.call("conn.openBi", json!({ "id": client_conn })).is_err());
    assert!(native.call("conn.openUni", json!({ "id": client_conn })).is_err());
    assert_eq!(
        native.call("conn.answers", json!({ "id": client_conn, "within": 100 })).unwrap().0,
        json!(false)
    );
    assert_eq!(
        native.call("conn.close", json!({ "id": client_conn })).unwrap().0,
        json!({})
    );

    // Forget removes the Gone handle completely.
    native
        .call("conn.close", json!({ "id": client_conn, "forget": true }))
        .unwrap();
    native
        .call("conn.close", json!({ "id": server_conn, "forget": true }))
        .unwrap();
    assert!(
        native
            .call_sync("conn.stats", json!({ "id": client_conn }))
            .unwrap_err()
            .contains("no handle")
    );
    native
        .call("iroh.close", json!({ "id": client_ep, "forget": true }))
        .unwrap();
    native
        .call("iroh.close", json!({ "id": server_ep, "forget": true }))
        .unwrap();
}

#[test]
fn istream_bi_uni_half_close_payload_copy_and_reset() {
    let mut native = Native::start();
    let alpn = b"stillfail/contract-stream";
    let (server_ep, client_ep, server_conn, client_conn, _, _) = native.connect_pair(alpn);

    // 1. Bidirectional stream with synchronous binary slice copy and half-close.
    let accept_bi = native.start_call("conn.acceptBi", json!({ "id": server_conn }), None);
    let (open_bi, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let c_bi = open_bi["id"].as_u64().unwrap();

    let mut payload = [0u8, 10, 20, 30, 0u8];
    let write_id = native.start_call("istream.write", json!({ "id": c_bi }), Some(&payload[1..4]));
    payload[1] = 99;
    assert_eq!(payload[1], 99);
    native.answer_id(write_id).unwrap();
    native.call("istream.finish", json!({ "id": c_bi })).unwrap();

    let (s_open, _) = native.answer_id(accept_bi).unwrap();
    let s_bi = s_open["id"].as_u64().unwrap();
    let (_, recv) = native.call("istream.read", json!({ "id": s_bi })).unwrap();
    assert_eq!(recv.unwrap(), vec![10, 20, 30]);
    assert_eq!(native.call("istream.read", json!({ "id": s_bi })).unwrap().0, json!({ "end": true }));

    // Server half can still send after client finished (half-close).
    native.call_bytes("istream.write", json!({ "id": s_bi }), b"half-reply").unwrap();
    native.call("istream.finish", json!({ "id": s_bi })).unwrap();

    let (_, reply) = native.call("istream.read", json!({ "id": c_bi })).unwrap();
    assert_eq!(reply.unwrap(), b"half-reply");
    assert_eq!(native.call("istream.read", json!({ "id": c_bi })).unwrap().0, json!({ "end": true }));

    // Both halves ended + finished => stream handle is auto-released.
    assert!(native.call("istream.read", json!({ "id": c_bi })).unwrap_err().contains("no handle"));
    assert!(native.call("istream.read", json!({ "id": s_bi })).unwrap_err().contains("no handle"));

    // 2. Unidirectional stream: stays alive after finish until istream.stopped.
    let (open_uni, _) = native.call("conn.openUni", json!({ "id": client_conn })).unwrap();
    let uni = open_uni["id"].as_u64().unwrap();
    native.call_bytes("istream.write", json!({ "id": uni }), b"uni-data").unwrap();
    native.call("istream.finish", json!({ "id": uni })).unwrap();
    // Read on uni stream returns end immediately.
    assert_eq!(native.call("istream.read", json!({ "id": uni })).unwrap().0, json!({ "end": true }));
    let stopped = native.call("istream.stopped", json!({ "id": uni })).unwrap().0;
    assert!(stopped.get("code").is_some());
    // Auto-released after finish + stopped.
    assert!(native.call("istream.stopped", json!({ "id": uni })).unwrap_err().contains("no handle"));

    // 3. Reset drops handle immediately and is idempotent.
    let accept_bi2 = native.start_call("conn.acceptBi", json!({ "id": server_conn }), None);
    let (open_bi2, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let c_bi2 = open_bi2["id"].as_u64().unwrap();
    native.call_bytes("istream.write", json!({ "id": c_bi2 }), b"before-reset").unwrap();
    let (s_open2, _) = native.answer_id(accept_bi2).unwrap();
    let s_bi2 = s_open2["id"].as_u64().unwrap();
    assert_eq!(native.call("istream.reset", json!({ "id": c_bi2, "code": 7 })).unwrap().0, json!({}));
    assert_eq!(native.call("istream.reset", json!({ "id": c_bi2, "code": 7 })).unwrap().0, json!({}));
    assert!(native.call("istream.write", json!({ "id": c_bi2 })).unwrap_err().contains("no handle"));
    assert_eq!(native.call("istream.reset", json!({ "id": s_bi2, "code": 7 })).unwrap().0, json!({}));

    native.call("conn.close", json!({ "id": client_conn, "forget": true })).unwrap();
    native.call("conn.close", json!({ "id": server_conn, "forget": true })).unwrap();
    native.call("iroh.close", json!({ "id": client_ep, "forget": true })).unwrap();
    native.call("iroh.close", json!({ "id": server_ep, "forget": true })).unwrap();
}

#[test]
#[ignore = "side: in-process iroh-relay over real sockets and reconnect timers"]
fn iroh_relay_only_stream_roundtrip_after_relay_disconnect() {
    use iroh_relay::server::{
        Access, AccessControl, ClientRequest, ConnectionId, RelayConfig, Server, ServerConfig,
    };

    #[derive(Debug)]
    struct RelayEvents(Sender<iroh::EndpointId>);
    impl AccessControl for RelayEvents {
        async fn on_connect(&self, _: &ClientRequest) -> Access {
            Access::Allow
        }

        fn on_disconnect(&self, endpoint: iroh::EndpointId, _: ConnectionId) {
            let _ = self.0.send(endpoint);
        }
    }

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (events, disconnected) = channel();
    let mut relay_config = RelayConfig::new((Ipv4Addr::LOCALHOST, 0));
    relay_config.access = std::sync::Arc::new(RelayEvents(events));
    let mut config = ServerConfig::default();
    config.relay = Some(relay_config);
    let relay = runtime.block_on(Server::spawn(config)).unwrap();
    let addr = relay.http_addr().unwrap();
    let url = format!("http://{addr}/");
    let alpn = b"stillfail/contract-relay-stream";
    let mut native = Native::start();
    let mut bind = |seed| {
        native.call_bytes("iroh.bind", json!({
            "relayOnly": true, "relayUrls": [url], "alpns": [hex::encode(alpn)], "dht": false
        }), &[seed; 32]).unwrap().0["id"].as_u64().unwrap()
    };
    let server = bind(0x61);
    let client = bind(0x62);
    for ep in [server, client] {
        native.call("iroh.online", json!({ "id": ep })).unwrap();
        assert_eq!(
            native
                .call_sync("iroh.sockets", json!({ "id": ep }))
                .unwrap(),
            json!([])
        );
    }
    let server_key = SecretKey::from_bytes(&[0x61; 32]).public();
    let addr = json!({ "id": hex::encode(server_key.as_bytes()), "relays": [url] });
    let (server_conn, client_conn) = native.connect(server, client, &addr, alpn);
    let (receiver, sender) = native.open_bi(server_conn, client_conn, b"relay\x00request");
    assert_eq!(native.read_exact(receiver, 13), b"relay\x00request");
    assert_eq!(
        native
            .call_sync("conn.via", json!({ "id": client_conn }))
            .unwrap(),
        "relay"
    );
    let frames = &relay.metrics().server.send_packets_recv;
    assert!(frames.get() > 0);

    // Drop the relay socket with the QUIC stream open. The next reply needs a new relay socket.
    let before = frames.get();
    let accepted = relay.metrics().server.accepts.get();
    assert!(
        relay
            .relay_service()
            .unwrap()
            .clients()
            .disconnect(server_key, None)
    );
    let deadline = std::time::Instant::now() + ANSWER_TIMEOUT;
    loop {
        let remaining = deadline
            .checked_duration_since(std::time::Instant::now())
            .expect("relay did not disconnect the server endpoint");
        let endpoint = disconnected
            .recv_timeout(remaining)
            .expect("relay did not disconnect the server endpoint");
        if endpoint == server_key {
            break;
        }
    }
    native
        .call_bytes(
            "istream.write",
            json!({ "id": receiver }),
            b"relay\x00reply",
        )
        .unwrap();
    assert_eq!(native.read_exact(sender, 11), b"relay\x00reply");
    assert!(frames.get() > before);
    assert!(relay.metrics().server.accepts.get() > accepted);

    let closed = native.start_call("conn.closed", json!({ "id": client_conn }), None);
    native
        .call(
            "conn.close",
            json!({ "id": server_conn, "code": 73, "reason": "relay test ended" }),
        )
        .unwrap();
    let reason = native.answer_id(closed).unwrap().0;
    assert_eq!(reason["kind"], "application");
    assert_eq!(reason["reason"], "relay test ended");
    assert_eq!(
        native
            .call_sync("conn.closeReason", json!({ "id": client_conn }))
            .unwrap(),
        reason
    );

    let (server_next, client_next) = native.connect(server, client, &addr, alpn);
    assert_ne!(server_next, server_conn);
    assert_ne!(client_next, client_conn);
    let (receiver, sender) = native.open_bi(server_next, client_next, b"after close");
    native.finish(sender);
    assert_eq!(native.read_exact(receiver, 11), b"after close");
    native.expect_end(receiver);
    native
        .call_bytes("istream.write", json!({ "id": receiver }), b"ok")
        .unwrap();
    native.finish(receiver);
    assert_eq!(native.read_exact(sender, 2), b"ok");
    native.expect_end(sender);
    for conn in [server_conn, client_conn, server_next, client_next] {
        native
            .call("conn.close", json!({ "id": conn, "forget": true }))
            .unwrap();
    }
    for ep in [server, client] {
        native
            .call("iroh.close", json!({ "id": ep, "forget": true }))
            .unwrap();
    }
    runtime.block_on(relay.shutdown()).unwrap();
}

fn loopback_addr(address: EndpointAddr) -> EndpointAddr {
    let loopback = address.ip_addrs().map(|addr| {
        let ip = match addr {
            SocketAddr::V4(_) => IpAddr::V4(Ipv4Addr::LOCALHOST),
            SocketAddr::V6(_) => IpAddr::V6(Ipv6Addr::LOCALHOST),
        };
        SocketAddr::new(ip, addr.port())
    });
    let address = EndpointAddr::new(address.id).with_addrs(loopback.map(iroh::TransportAddr::Ip));
    assert!(
        address.ip_addrs().next().is_some(),
        "underlay must expose a UDP port"
    );
    address
}

#[test]
fn iroh_mesh_flow_control_and_half_close_on_concurrent_streams() {
    let mut native = Native::start();
    let alpn = b"stillfail/contract-mesh-stream";
    let scope = hex::encode([0x78; 32]);
    let mut bind =
        |seed| {
            let ep = native.call_bytes("iroh.bind", json!({
            "relayOnly": true, "relayUrls": [], "alpns": [hex::encode(alpn)], "dht": false
        }), &[seed; 32]).unwrap().0["id"].as_u64().unwrap();
            let mut descriptor = native
                .call(
                    "iroh.meshConfigure",
                    json!({
                        "id": ep, "scope": scope, "peers": []
                    }),
                )
                .unwrap()
                .0;
            let addr = serde_json::from_value(descriptor["address"].take()).unwrap();
            descriptor["address"] = json!(loopback_addr(addr));
            (ep, descriptor)
        };
    let (server, server_peer) = bind(0x71);
    let (client, client_peer) = bind(0x72);
    for (ep, peer) in [(server, client_peer), (client, server_peer)] {
        native
            .call(
                "iroh.meshConfigure",
                json!({ "id": ep, "scope": scope, "peers": [peer] }),
            )
            .unwrap();
    }
    let server_id = native
        .call_sync("iroh.endpointId", json!({ "id": server }))
        .unwrap();
    let addr = json!({ "id": server_id, "meshScope": scope });
    let (server_conn, client_conn) = native.connect(server, client, &addr, alpn);

    // Match the stream receive window in client/shell/src/iroh_ops.rs:322.
    const WINDOW: usize = 4 * 1024 * 1024;
    const CHUNK: usize = 256 * 1024;
    let payload: Vec<_> = (0..WINDOW + CHUNK)
        .map(|i| ((i + i / CHUNK) % 251) as u8)
        .collect();
    let (receiver, sender) = native.open_bi(server_conn, client_conn, &payload[..CHUNK]);
    for chunk in payload[CHUNK..WINDOW].chunks_exact(CHUNK) {
        native
            .call_bytes("istream.write", json!({ "id": sender }), chunk)
            .unwrap();
    }
    let blocked = native.start_call(
        "istream.write",
        json!({ "id": sender }),
        Some(&payload[WINDOW..]),
    );

    // Read nothing from the full stream while a second stream on the same connection completes.
    let (control_recv, control_send) = native.open_bi(server_conn, client_conn, b"control");
    native.finish(control_send);
    assert_eq!(native.read_exact(control_recv, 7), b"control");
    native.expect_end(control_recv);
    native
        .call_bytes("istream.write", json!({ "id": control_recv }), b"ok")
        .unwrap();
    native.finish(control_recv);
    assert_eq!(native.read_exact(control_send, 2), b"ok");
    native.expect_end(control_send);
    assert_eq!(
        native.callback_count(blocked),
        0,
        "write exceeded the unconsumed stream credit"
    );

    let received = native.read_exact(receiver, payload.len());
    native.answer_id(blocked).unwrap();
    assert_eq!(native.callback_count(blocked), 1);
    native.finish(sender);
    native.expect_end(receiver);
    let digest = Sha256::digest(&received);
    assert_eq!(digest, Sha256::digest(&payload));
    native
        .call_bytes("istream.write", json!({ "id": receiver }), &digest)
        .unwrap();
    native.finish(receiver);
    assert_eq!(native.read_exact(sender, digest.len()), digest[..]);
    native.expect_end(sender);

    let paths = native
        .call_sync("conn.paths", json!({ "id": client_conn }))
        .unwrap();
    let path = paths
        .as_array()
        .unwrap()
        .iter()
        .find(|path| path["selected"] == true)
        .unwrap();
    assert_eq!(path["ip"], Value::Null);
    assert_eq!(path["relay"], Value::Null);
    assert!(path["txPackets"].as_u64().unwrap() > 0);
    for conn in [server_conn, client_conn] {
        native
            .call("conn.close", json!({ "id": conn, "forget": true }))
            .unwrap();
    }
    for ep in [server, client] {
        native
            .call("iroh.meshRemove", json!({ "id": ep, "scope": scope }))
            .unwrap();
        native
            .call("iroh.close", json!({ "id": ep, "forget": true }))
            .unwrap();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn iroh_datagram_mtu_and_queue_loss_do_not_block_control() {
    tokio::time::timeout(ANSWER_TIMEOUT, datagram_exchange())
        .await
        .unwrap();
}

async fn datagram_exchange() {
    use bytes::Bytes;
    use iroh::endpoint::{QuicTransportConfig, SendDatagramError};

    let alpn = b"stillfail/contract-datagram";
    let bind = || async {
        mesh_transport::pq_endpoint_builder()
            .relay_mode(RelayMode::Disabled)
            .alpns(vec![alpn.to_vec()])
            .bind_addr((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .transport_config(
                QuicTransportConfig::builder()
                    .initial_mtu(1200)
                    .mtu_discovery_config(None)
                    .datagram_send_buffer_size(1200)
                    .build(),
            )
            .bind()
            .await
            .unwrap()
    };
    let (client, server) = tokio::join!(bind(), bind());
    let address = loopback_addr(EndpointAddr::from_parts(
        server.id(),
        server
            .bound_sockets()
            .into_iter()
            .map(iroh::TransportAddr::Ip),
    ));
    let (dial, taken) = tokio::join!(client.connect(address, alpn), async {
        server.accept().await.unwrap().await.unwrap()
    });
    let dial = dial.unwrap();
    let max = dial.max_datagram_size().expect("peer accepts datagrams");
    assert!(matches!(
        dial.send_datagram(Bytes::from(vec![0; max + 1])),
        Err(SendDatagramError::TooLarge)
    ));
    let mut exact = vec![0xa5; max];
    exact[0] = 3;
    let exact = Bytes::from(exact);
    dial.send_datagram(exact.clone()).unwrap();
    assert_eq!(taken.read_datagram().await.unwrap(), exact);
    taken.send_datagram(Bytes::from_static(b"ack 3")).unwrap();
    assert_eq!(dial.read_datagram().await.unwrap(), b"ack 3"[..]);

    // Both writes queue before the single-threaded runtime can drive the socket.
    // The second write evicts sequence 2. Sequence 1 then arrives after sequence 3.
    dial.send_datagram(Bytes::from(vec![2; 1000])).unwrap();
    assert!(dial.datagram_send_buffer_space() < 1000);
    let older = Bytes::from(vec![1; 1000]);
    dial.send_datagram(older.clone()).unwrap();
    assert_eq!(taken.read_datagram().await.unwrap(), older);
    let evicted = taken.read_datagram();
    tokio::pin!(evicted);
    assert!(futures::poll!(&mut evicted).is_pending());

    let (mut send, mut recv) = dial.open_bi().await.unwrap();
    send.write_all(b"first").await.unwrap();
    send.write_all(b"second").await.unwrap();
    send.finish().unwrap();
    let (mut reply, mut request) = taken.accept_bi().await.unwrap();
    assert_eq!(request.read_to_end(11).await.unwrap(), b"firstsecond");
    reply.write_all(b"ok").await.unwrap();
    reply.finish().unwrap();
    assert_eq!(recv.read_to_end(2).await.unwrap(), b"ok");
    assert!(futures::poll!(&mut evicted).is_pending());
    dial.close(0u32.into(), b"done");
    client.close().await;
    server.close().await;
}

#[test]
fn iroh_local_relay_ops_probe_keep_entries_and_close_unblocks_online() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let (relay_port, entry_port_1, entry_port_2) = rt.block_on(async {
        let r = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let e1 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let e2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        (
            r.local_addr().unwrap().port(),
            e1.local_addr().unwrap().port(),
            e2.local_addr().unwrap().port(),
        )
    });
    // Listeners are dropped immediately so connects receive immediate TCP RST (deterministic, fast).
    let r1 = format!("http://127.0.0.1:{relay_port}/");
    let e1 = format!("http://127.0.0.1:{entry_port_1}/");
    let e2 = format!("http://127.0.0.1:{entry_port_2}/");
    let peer_hex = hex::encode(SecretKey::from_bytes(&[0x33u8; 32]).public().as_bytes());

    let mut native = Native::start();
    let (bound, _) = native
        .call_bytes(
            "iroh.bind",
            json!({
                "relayUrls": [r1],
                "relayEntries": [{ "entry": e1, "relay": r1 }],
                "relayOnly": true,
                "dht": false,
                "alpns": []
            }),
            &[0x31u8; 32],
        )
        .unwrap();
    let ep = bound["id"].as_u64().unwrap();

    let status = native.call_sync("iroh.relayStatus", json!({ "id": ep })).unwrap();
    assert!(status.is_array());

    // Update entries, remove/re-insert relay with token, keep, disabledRelays, networkChange.
    // (iroh.publicRelays is intentionally omitted here to avoid real outbound connections to public relays in CI.)
    native
        .call(
            "iroh.setRelayEntries",
            json!({ "id": ep, "entries": [{ "entry": e2, "relay": r1 }] }),
        )
        .unwrap();
    native.call("iroh.removeRelay", json!({ "id": ep, "url": r1 })).unwrap();
    native
        .call("iroh.insertRelay", json!({ "id": ep, "url": r1, "token": "local-test-token" }))
        .unwrap();
    native
        .call("iroh.keep", json!({ "id": ep, "urls": [r1] }))
        .unwrap();
    native
        .call("iroh.keep", json!({ "id": ep, "urls": [] }))
        .unwrap();
    native
        .call(
            "iroh.disabledRelays",
            json!({ "id": ep, "peer": peer_hex, "relays": [r1], "public": true }),
        )
        .unwrap();
    native
        .call(
            "iroh.disabledRelays",
            json!({ "id": ep, "peer": peer_hex, "relays": [], "public": false }),
        )
        .unwrap();
    native
        .call("iroh.networkChange", json!({ "id": ep, "reconnectRelays": false }))
        .unwrap();

    // Invalid relay URL is rejected immediately without waiting for PROBE_TIMEOUT.
    assert!(
        native
            .call("iroh.probeRelay", json!({ "id": ep, "url": "not-a-url" }))
            .is_err()
    );

    // Closing endpoint cancels a pending iroh.online call cleanly with exactly one callback.
    let online_id = native.start_call("iroh.online", json!({ "id": ep }), None);
    native.call("iroh.close", json!({ "id": ep, "forget": true })).unwrap();
    let online_err = native.answer_id(online_id).unwrap_err();
    assert!(
        online_err == "the endpoint is closed" || online_err.contains("no handle"),
        "unexpected iroh.online error on close: {online_err}"
    );
    assert_eq!(native.callback_count(online_id), 1);
}

#[test]
#[ignore = "side: probe_offline waits for PROBE_TIMEOUT (10s)"]
fn iroh_probe_relay_offline_stage_side() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let relay_port = rt.block_on(async {
        let r = TcpListener::bind("127.0.0.1:0").await.unwrap();
        r.local_addr().unwrap().port()
    });
    let r1 = format!("http://127.0.0.1:{relay_port}/");
    let mut native = Native::start();
    let (bound, _) = native
        .call_bytes(
            "iroh.bind",
            json!({ "relayUrls": [r1], "relayOnly": true, "dht": false, "alpns": [] }),
            &[0x39u8; 32],
        )
        .unwrap();
    let ep = bound["id"].as_u64().unwrap();
    let probe_id = native.start_call("iroh.probeRelay", json!({ "id": ep, "url": r1 }), None);
    let (probe, _) = native.answer_id_timeout(probe_id, Duration::from_secs(15)).unwrap();
    assert_eq!(probe, json!({ "ok": false, "stage": "probe_offline" }));
    native.call("iroh.close", json!({ "id": ep, "forget": true })).unwrap();
}

#[test]
fn istream_media_datagrams_and_tap_contract() {
    let mut native = Native::start();
    assert_eq!(native.call_sync("tap.opus", json!({})).unwrap(), json!(false));
    assert_eq!(native.call_sync("istream.datagrams", json!({})).unwrap(), json!(true));

    let alpn = b"stillfail/contract-media";
    let (server_ep, client_ep, server_conn, client_conn, _, _) = native.connect_pair(alpn);

    let accept_bi = native.start_call("conn.acceptBi", json!({ "id": server_conn }), None);
    let (open_bi, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let c_stream = open_bi["id"].as_u64().unwrap();
    native.call_bytes("istream.write", json!({ "id": c_stream }), b"tap-init").unwrap();
    let (s_open, _) = native.answer_id(accept_bi).unwrap();
    let s_stream = s_open["id"].as_u64().unwrap();

    // Without say callback, istream.tap returns { tapped: false }.
    assert_eq!(
        native
            .call("istream.tap", json!({ "id": c_stream, "call": 101 }))
            .unwrap()
            .0,
        json!({ "tapped": false })
    );

    // Enable say callback => tap.opus becomes true and istream.tap succeeds.
    native.enable_say();
    assert_eq!(native.call_sync("tap.opus", json!({})).unwrap(), json!(true));
    assert_eq!(
        native
            .call("istream.tap", json!({ "id": c_stream, "call": 101, "cursor": false }))
            .unwrap()
            .0,
        json!({ "tapped": true, "cursor": false })
    );

    // token=0 is rejected; valid token succeeds; duplicate token on same conn returns false.
    assert!(
        native
            .call("istream.receiveMediaDatagrams", json!({ "id": c_stream, "token": 0 }))
            .is_err()
    );
    assert_eq!(
        native
            .call("istream.receiveMediaDatagrams", json!({ "id": c_stream, "token": 42 }))
            .unwrap()
            .0,
        json!(true)
    );
    let accept_bi2 = native.start_call("conn.acceptBi", json!({ "id": server_conn }), None);
    let (open_bi2, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let c_stream2 = open_bi2["id"].as_u64().unwrap();
    native.call_bytes("istream.write", json!({ "id": c_stream2 }), b"dup-tok").unwrap();
    let (s_open2, _) = native.answer_id(accept_bi2).unwrap();
    let s_stream2 = s_open2["id"].as_u64().unwrap();
    assert_eq!(
        native
            .call("istream.receiveMediaDatagrams", json!({ "id": c_stream2, "token": 42 }))
            .unwrap()
            .0,
        json!(false)
    );

    // Station side mediaDatagrams returns boolean.
    let sent_dgram = native
        .call("istream.mediaDatagrams", json!({ "id": s_stream, "token": 42 }))
        .unwrap()
        .0;
    assert!(sent_dgram.is_boolean());

    // Direct screen ack / input FFI hooks.
    assert_eq!(unsafe { sf_shell_screen_ack(native.shell, 101, 123.0) }, 1);
    assert_eq!(unsafe { sf_shell_screen_ack_wait(native.shell, 101, 124.0, 50) }, 1);
    assert_eq!(unsafe { sf_shell_screen_ack(native.shell, 999, 1.0) }, 0);
    let invalid = b"not-json";
    assert_eq!(
        unsafe { sf_shell_screen_input(native.shell, 101, invalid.as_ptr(), invalid.len()) },
        0
    );

    native.call("istream.reset", json!({ "id": c_stream, "code": 0 })).unwrap();
    native.call("istream.reset", json!({ "id": s_stream, "code": 0 })).unwrap();
    native.call("istream.reset", json!({ "id": c_stream2, "code": 0 })).unwrap();
    native.call("istream.reset", json!({ "id": s_stream2, "code": 0 })).unwrap();
    native.call("conn.close", json!({ "id": client_conn, "forget": true })).unwrap();
    native.call("conn.close", json!({ "id": server_conn, "forget": true })).unwrap();
    native.call("iroh.close", json!({ "id": client_ep, "forget": true })).unwrap();
    native.call("iroh.close", json!({ "id": server_ep, "forget": true })).unwrap();
}

#[test]
fn istream_pipe_over_local_tcp_contract() {
    let mut native = Native::start();
    let alpn = b"stillfail/contract-pipe";
    let (server_ep, client_ep, server_conn, client_conn, _, _) = native.connect_pair(alpn);

    let (listen_reply, _) = native.call("tcp.listen", json!({ "port": 0 })).unwrap();
    let listener_id = listen_reply["id"].as_u64().unwrap();
    let tcp_port = listen_reply["port"].as_u64().unwrap();
    let accept_tcp = native.start_call("tcp.accept", json!({ "id": listener_id }), None);
    let tcp_peer = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let mut sock = tokio::time::timeout(
                Duration::from_secs(5),
                tokio::net::TcpStream::connect(("127.0.0.1", tcp_port as u16)),
            )
            .await
            .unwrap()
            .unwrap();
            let mut len_buf = [0u8; 4];
            tokio::time::timeout(Duration::from_secs(5), sock.read_exact(&mut len_buf))
                .await
                .unwrap()
                .unwrap();
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            tokio::time::timeout(Duration::from_secs(5), sock.read_exact(&mut body))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&body, b"pipe-payload");
            // Peer finished the stream, so shell must emit PIPE_END.
            let mut end_buf = [0u8; 4];
            tokio::time::timeout(Duration::from_secs(5), sock.read_exact(&mut end_buf))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(u32::from_be_bytes(end_buf), PIPE_END);
            sock.write_all(&PIPE_END.to_be_bytes()).await.unwrap();
            sock.flush().await.unwrap();
        });
    });
    let (tcp_accepted, _) = native.answer_id(accept_tcp).unwrap();
    let tcp_id = tcp_accepted["id"].as_u64().unwrap();
    let accept_pipe = native.start_call("conn.acceptBi", json!({ "id": server_conn }), None);
    let (pipe_stream_reply, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let c_pipe = pipe_stream_reply["id"].as_u64().unwrap();
    native.call_bytes("istream.write", json!({ "id": c_pipe }), b"pipe-payload").unwrap();
    native.call("istream.finish", json!({ "id": c_pipe })).unwrap();
    let (s_pipe_reply, _) = native.answer_id(accept_pipe).unwrap();
    let s_pipe = s_pipe_reply["id"].as_u64().unwrap();
    let pipe_call = native.start_call("istream.pipe", json!({ "id": s_pipe, "to": tcp_id }), None);
    // Wait for shell reply BEFORE joining thread so any shell error surfaces immediately.
    native.answer_id(pipe_call).unwrap();
    tcp_peer.join().unwrap();
    assert_eq!(native.call("istream.read", json!({ "id": c_pipe })).unwrap().0, json!({ "end": true }));

    native.call("conn.close", json!({ "id": client_conn, "forget": true })).unwrap();
    native.call("conn.close", json!({ "id": server_conn, "forget": true })).unwrap();
    native.call("iroh.close", json!({ "id": client_ep, "forget": true })).unwrap();
    native.call("iroh.close", json!({ "id": server_ep, "forget": true })).unwrap();
}

#[cfg(unix)]
#[test]
fn istream_hand_and_conn_hand_routes_contract() {
    let mut native = Native::start();
    let alpn = b"stillfail/contract-route";
    let (server_ep, client_ep, server_conn, client_conn, _, _) = native.connect_pair(alpn);

    let streams_sock = native.dir.join("streams.sock");
    let front_sock = native.dir.join("front.sock");
    let hand_sock = native.dir.join("hand.sock");
    let streams_path = streams_sock.to_str().unwrap().to_string();
    let front_path = front_sock.to_str().unwrap().to_string();
    let hand_path = hand_sock.to_str().unwrap().to_string();

    // Bind synchronously on the main thread so every listener is ready with zero sleep/polling.
    let hand_std = std::os::unix::net::UnixListener::bind(&hand_sock).unwrap();
    hand_std.set_nonblocking(true).unwrap();

    // 1. istream.hand over Unix socket with binary head prefix + framed payload + PIPE_END.
    let hand_rx = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let listener = UnixListener::from_std(hand_std).unwrap();
            let (mut sock, _) =
                tokio::time::timeout(Duration::from_secs(5), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
            let mut head = [0u8; 4];
            tokio::time::timeout(Duration::from_secs(5), sock.read_exact(&mut head))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&head, b"HDR!");
            let mut len_buf = [0u8; 4];
            tokio::time::timeout(Duration::from_secs(5), sock.read_exact(&mut len_buf))
                .await
                .unwrap()
                .unwrap();
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut data = vec![0u8; len];
            tokio::time::timeout(Duration::from_secs(5), sock.read_exact(&mut data))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&data, b"hand-body");
            // Peer finished the stream, so shell must emit PIPE_END.
            let mut end_buf = [0u8; 4];
            tokio::time::timeout(Duration::from_secs(5), sock.read_exact(&mut end_buf))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(u32::from_be_bytes(end_buf), PIPE_END);
            sock.write_all(&PIPE_END.to_be_bytes()).await.unwrap();
            sock.flush().await.unwrap();
        });
    });

    let accept_hand = native.start_call("conn.acceptBi", json!({ "id": server_conn }), None);
    let (open_hand, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let c_hand = open_hand["id"].as_u64().unwrap();
    native.call_bytes("istream.write", json!({ "id": c_hand }), b"hand-body").unwrap();
    native.call("istream.finish", json!({ "id": c_hand })).unwrap();
    let (s_hand_open, _) = native.answer_id(accept_hand).unwrap();
    let s_hand = s_hand_open["id"].as_u64().unwrap();
    let hand_call = native.start_call(
        "istream.hand",
        json!({ "id": s_hand, "path": hand_path }),
        Some(b"HDR!"),
    );
    // Wait for shell reply BEFORE joining thread so any shell error surfaces immediately.
    native.answer_id(hand_call).unwrap();
    hand_rx.join().unwrap();
    assert_eq!(native.call("istream.read", json!({ "id": c_hand })).unwrap().0, json!({ "end": true }));

    // 2. conn.routes (sync + async) + conn.hand routing to front worker.
    assert_eq!(
        native
            .call_sync(
                "conn.routes",
                json!({
                    "path": streams_path,
                    "front": [front_path],
                    "routes": ["GET /contract/ping"],
                    "alpn": hex::encode(alpn)
                })
            )
            .unwrap(),
        json!({})
    );
    assert_eq!(
        native
            .call(
                "conn.routes",
                json!({
                    "path": streams_path,
                    "front": [front_path],
                    "routes": ["GET /contract/ping"],
                    "alpn": hex::encode(alpn)
                })
            )
            .unwrap()
            .0,
        json!({})
    );

    let streams_std = std::os::unix::net::UnixListener::bind(&streams_sock).unwrap();
    streams_std.set_nonblocking(true).unwrap();
    let front_std = std::os::unix::net::UnixListener::bind(&front_sock).unwrap();
    front_std.set_nonblocking(true).unwrap();

    let streams_rx = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let listener = UnixListener::from_std(streams_std).unwrap();
            let mut seen_kinds = Vec::new();
            for _ in 0..2 {
                let (mut sock, _) =
                    tokio::time::timeout(Duration::from_secs(5), listener.accept())
                        .await
                        .unwrap()
                        .unwrap();
                let mut head = [0u8; 25];
                sock.read_exact(&mut head).await.unwrap();
                seen_kinds.push(head[16]);
                if head[16] == HEAD_KIND_STREAM {
                    let _ = sock.write_all(&PIPE_END.to_be_bytes()).await;
                }
            }
            seen_kinds
        })
    });
    let front_rx = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let listener = UnixListener::from_std(front_std).unwrap();
            let (mut sock, _) =
                tokio::time::timeout(Duration::from_secs(5), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
            let mut head = [0u8; 25];
            sock.read_exact(&mut head).await.unwrap();
            assert_eq!(head[16], HEAD_KIND_STREAM);
            let mut len_buf = [0u8; 4];
            sock.read_exact(&mut len_buf).await.unwrap();
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            sock.read_exact(&mut body).await.unwrap();
            assert!(String::from_utf8_lossy(&body).contains("/contract/ping"));
            let _ = sock.write_all(&PIPE_END.to_be_bytes()).await;
        })
    });

    let hand_all = native.start_call("conn.hand", json!({ "id": server_conn, "path": streams_path }), None);
    // Non-matching stream goes to streams socket.
    let (s0, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let s0_id = s0["id"].as_u64().unwrap();
    native.call_bytes("istream.write", json!({ "id": s0_id }), b"cred\n").unwrap();
    native.call("istream.finish", json!({ "id": s0_id })).unwrap();

    // Matching JSON route line (with query string) => routed to front, SKIP sent to streams.
    let (s1, _) = native.call("conn.openBi", json!({ "id": client_conn })).unwrap();
    let s1_id = s1["id"].as_u64().unwrap();
    native
        .call_bytes(
            "istream.write",
            json!({ "id": s1_id }),
            br#"{"method":"GET","path":"/contract/ping?v=1"}"#
                .iter()
                .copied()
                .chain(std::iter::once(b'\n'))
                .collect::<Vec<_>>()
                .as_slice(),
        )
        .unwrap();
    native.call("istream.finish", json!({ "id": s1_id })).unwrap();

    front_rx.join().unwrap();
    let seen = streams_rx.join().unwrap();
    assert!(seen.contains(&HEAD_KIND_STREAM));
    assert!(seen.contains(&HEAD_KIND_SKIP));

    // Remove route table.
    assert_eq!(
        native
            .call_sync("conn.routes", json!({ "path": streams_path, "remove": true }))
            .unwrap(),
        json!({})
    );

    native.call("conn.close", json!({ "id": client_conn, "forget": true })).unwrap();
    native.call("conn.close", json!({ "id": server_conn, "forget": true })).unwrap();
    native.answer_id(hand_all).unwrap();
    native.call("iroh.close", json!({ "id": client_ep, "forget": true })).unwrap();
    native.call("iroh.close", json!({ "id": server_ep, "forget": true })).unwrap();
}

#[test]
fn iroh_mesh_ops_validation_and_dht_said_contract() {
    let mut native = Native::start();

    // Sync dht.said returns { lines, dropped }.
    let dht = native.call_sync("dht.said", json!({ "keep": false })).unwrap();
    assert!(dht["lines"].is_array());
    assert!(dht["dropped"].is_number());

    let (ep, _, _) = native.bind_loopback(0x51, b"stillfail/contract-mesh");

    // Mesh ops validate required arguments / handle kinds cleanly (must not return "no operation").
    assert_eq!(
        native.call("iroh.meshSubscribe", json!({ "id": ep })).unwrap_err(),
        "missing subscription socket"
    );
    assert_eq!(
        native.call("iroh.meshUnsubscribe", json!({ "id": ep })).unwrap_err(),
        "missing subscription socket"
    );
    assert_eq!(
        native.call("iroh.meshAttachLeaf", json!({ "id": ep })).unwrap_err(),
        "missing leaf connection"
    );
    for op in [
        "iroh.meshUseLeaf",
        "iroh.meshDetachLeaf",
        "iroh.meshConfigure",
        "iroh.meshRemove",
    ] {
        let err = native.call(op, json!({ "id": ep })).unwrap_err();
        assert!(!err.contains("no operation"), "{op} returned unknown op: {err}");
    }

    // After closing endpoint, endpoint_op-guarded mesh ops return ENDPOINT_CLOSED.
    native.call("iroh.close", json!({ "id": ep })).unwrap();
    assert_eq!(
        native.call("iroh.meshAttachLeaf", json!({ "id": ep })).unwrap_err(),
        "the endpoint is closed"
    );
    assert_eq!(
        native.call("iroh.meshUseLeaf", json!({ "id": ep })).unwrap_err(),
        "the endpoint is closed"
    );
    assert_eq!(
        native.call("iroh.meshDetachLeaf", json!({ "id": ep })).unwrap_err(),
        "the endpoint is closed"
    );
    assert_eq!(
        native.call("iroh.meshConfigure", json!({ "id": ep })).unwrap_err(),
        "the endpoint is closed"
    );
    assert_eq!(
        native.call("iroh.meshRemove", json!({ "id": ep })).unwrap_err(),
        "the endpoint is closed"
    );

    native.call("iroh.close", json!({ "id": ep, "forget": true })).unwrap();
    let stats = native.stats();
    assert!(stats["calls"].is_object());
    assert!(stats["handles"].is_object());
}

fn spawn_loopback_relay(runtime: &tokio::runtime::Runtime) -> (iroh_relay::server::Server, String) {
    use iroh_relay::server::{RelayConfig, Server, ServerConfig};

    let mut config = ServerConfig::default();
    config.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
    let relay = runtime.block_on(Server::spawn(config)).unwrap();
    let url = format!("http://{}/", relay.http_addr().unwrap());
    (relay, url)
}

fn relay_status_map(native: &Native, ep: u64) -> HashMap<String, bool> {
    let val = native.call_sync("iroh.relayStatus", json!({ "id": ep })).unwrap();
    val.as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let url = entry.get("url")?.as_str()?.to_string();
            let connected = entry.get("connected")?.as_bool()?;
            Some((url, connected))
        })
        .collect()
}

fn wait_relay_status(native: &Native, ep: u64, predicate: impl Fn(&HashMap<String, bool>) -> bool, label: &str) {
    let deadline = std::time::Instant::now() + ANSWER_TIMEOUT;
    loop {
        let map = relay_status_map(native, ep);
        if predicate(&map) {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for relayStatus ({label}), last={map:?}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn iroh_dual_relay_remove_and_reinsert_keeps_both_homes_connected_and_routable() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (relay_a, url_a) = spawn_loopback_relay(&runtime);
    let (relay_b, url_b) = spawn_loopback_relay(&runtime);
    let alpn = b"stillfail/contract-dual-relay";
    let mut native = Native::start();

    let client = native
        .call_bytes(
            "iroh.bind",
            json!({
                "relayOnly": true,
                "lookup": true,
                "relayUrls": [url_a, url_b],
                "alpns": [hex::encode(alpn)],
                "dht": false,
            }),
            &[0x81; 32],
        )
        .unwrap()
        .0["id"]
        .as_u64()
        .unwrap();
    let server_b = native
        .call_bytes(
            "iroh.bind",
            json!({
                "relayOnly": true,
                "relayUrls": [url_b],
                "alpns": [hex::encode(alpn)],
                "dht": false,
            }),
            &[0x82; 32],
        )
        .unwrap()
        .0["id"]
        .as_u64()
        .unwrap();

    native.call("iroh.online", json!({ "id": client })).unwrap();
    native.call("iroh.online", json!({ "id": server_b })).unwrap();
    wait_relay_status(
        &native,
        client,
        |m| m.get(&url_a) == Some(&true) && m.get(&url_b) == Some(&true),
        "initial both connected",
    );
    wait_relay_status(
        &native,
        server_b,
        |m| m.get(&url_b) == Some(&true),
        "server_b connected to relay_b",
    );

    // Remove relay_b while keeping relay_a connected.
    native
        .call("iroh.removeRelay", json!({ "id": client, "url": url_b }))
        .unwrap();
    wait_relay_status(
        &native,
        client,
        |m| m.get(&url_a) == Some(&true) && m.get(&url_b) != Some(&true),
        "relay_b removed while relay_a stays online",
    );

    // Re-insert relay_b while relay_a is still connected: both homes must reconnect.
    native
        .call("iroh.insertRelay", json!({ "id": client, "url": url_b }))
        .unwrap();
    wait_relay_status(
        &native,
        client,
        |m| m.get(&url_a) == Some(&true) && m.get(&url_b) == Some(&true),
        "both connected again after reinserting relay_b",
    );

    // Verify a real relay-only connection and bi-stream roundtrip through relay_b alone.
    let server_b_key = SecretKey::from_bytes(&[0x82; 32]).public();
    let addr = json!({ "id": hex::encode(server_b_key.as_bytes()), "relays": [url_b] });
    let (s_conn, c_conn) = native.connect(server_b, client, &addr, alpn);
    let (receiver, sender) = native.open_bi(s_conn, c_conn, b"via-b");
    assert_eq!(native.read_exact(receiver, 5), b"via-b");
    native
        .call_bytes("istream.write", json!({ "id": receiver }), b"ok-b")
        .unwrap();
    assert_eq!(native.read_exact(sender, 4), b"ok-b");
    assert_eq!(
        native.call_sync("conn.via", json!({ "id": c_conn })).unwrap(),
        "relay"
    );
    assert!(relay_b.metrics().server.send_packets_recv.get() > 0);

    for conn in [s_conn, c_conn] {
        native
            .call("conn.close", json!({ "id": conn, "forget": true }))
            .unwrap();
    }
    for ep in [client, server_b] {
        native
            .call("iroh.close", json!({ "id": ep, "forget": true }))
            .unwrap();
    }
    runtime.block_on(relay_b.shutdown()).unwrap();
    runtime.block_on(relay_a.shutdown()).unwrap();
}

#[test]
fn iroh_standby_remove_all_relays_and_reinsert_connects_relay_only() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (relay_a, url_a) = spawn_loopback_relay(&runtime);
    let (relay_b, url_b) = spawn_loopback_relay(&runtime);
    let alpn = b"stillfail/contract-standby-relay";
    let mut native = Native::start();

    let mut bind = |seed| {
        native
            .call_bytes(
                "iroh.bind",
                json!({
                    "relayOnly": true,
                    "relayUrls": [url_a, url_b],
                    "alpns": [hex::encode(alpn)],
                    "dht": false,
                }),
                &[seed; 32],
            )
            .unwrap()
            .0["id"]
            .as_u64()
            .unwrap()
    };
    let server = bind(0x83);
    let client = bind(0x84);
    for ep in [server, client] {
        native.call("iroh.online", json!({ "id": ep })).unwrap();
        assert_eq!(
            native.call_sync("iroh.sockets", json!({ "id": ep })).unwrap(),
            json!([])
        );
    }
    wait_relay_status(
        &native,
        client,
        |m| m.get(&url_a) == Some(&true) && m.get(&url_b) == Some(&true),
        "initial both connected",
    );

    // Standby removes both relays, leaving zero connected relays without destroying RelayMode::Custom.
    native
        .call("iroh.removeRelay", json!({ "id": client, "url": url_a }))
        .unwrap();
    native
        .call("iroh.removeRelay", json!({ "id": client, "url": url_b }))
        .unwrap();
    wait_relay_status(
        &native,
        client,
        |m| m.get(&url_a) != Some(&true) && m.get(&url_b) != Some(&true),
        "both relays removed in standby",
    );

    // Leaving standby re-inserts both relays and restores relay-only connectivity.
    native
        .call("iroh.insertRelay", json!({ "id": client, "url": url_a }))
        .unwrap();
    native
        .call("iroh.insertRelay", json!({ "id": client, "url": url_b }))
        .unwrap();
    wait_relay_status(
        &native,
        client,
        |m| m.get(&url_a) == Some(&true) && m.get(&url_b) == Some(&true),
        "both relays reconnected after leaving standby",
    );

    let server_key = SecretKey::from_bytes(&[0x83; 32]).public();
    let addr = json!({ "id": hex::encode(server_key.as_bytes()), "relays": [url_a, url_b] });
    let (s_conn, c_conn) = native.connect(server, client, &addr, alpn);
    let (receiver, sender) = native.open_bi(s_conn, c_conn, b"after-standby");
    assert_eq!(native.read_exact(receiver, 13), b"after-standby");
    native
        .call_bytes("istream.write", json!({ "id": receiver }), b"restored")
        .unwrap();
    assert_eq!(native.read_exact(sender, 8), b"restored");
    assert_eq!(
        native.call_sync("conn.via", json!({ "id": c_conn })).unwrap(),
        "relay"
    );

    for conn in [s_conn, c_conn] {
        native
            .call("conn.close", json!({ "id": conn, "forget": true }))
            .unwrap();
    }
    for ep in [client, server] {
        native
            .call("iroh.close", json!({ "id": ep, "forget": true }))
            .unwrap();
    }
    runtime.block_on(relay_b.shutdown()).unwrap();
    runtime.block_on(relay_a.shutdown()).unwrap();
}

/// Real local TCP sockets: fake relay that accepts TCP, reads TLS ClientHello, and immediately
/// sends TCP RST (`set_linger(Some(0))`), fake relay that cleanly closes after ClientHello (EOF),
/// closed TCP port (`ConnectionRefused`), and a healthy loopback relay.
#[test]
fn iroh_relay_status_classifies_tls_reset_and_eof_without_leaking_addr() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Instant;

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();

    let spawn_fake_tls_relay = |rst: bool| -> (String, Arc<AtomicBool>, Arc<AtomicUsize>) {
        let stop = Arc::new(AtomicBool::new(false));
        let hits = Arc::new(AtomicUsize::new(0));
        let stop_t = stop.clone();
        let hits_t = hits.clone();
        let addr = runtime.block_on(async move {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move {
                loop {
                    if stop_t.load(Ordering::Relaxed) {
                        break;
                    }
                    let Ok(accepted) = tokio::time::timeout(Duration::from_millis(50), listener.accept()).await else {
                        continue;
                    };
                    let Ok((mut stream, _)) = accepted else { break };
                    let hits_c = hits_t.clone();
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        if let Ok(Ok(mut total)) =
                            tokio::time::timeout(Duration::from_secs(2), stream.read(&mut buf)).await
                        {
                            // TLS record 0x16 (Handshake), version 0x03 (TLS 1.x ClientHello).
                            // Drain the full record (PQ ClientHello > 512 B) so clean FIN does not
                            // leave unread bytes in the kernel recv buffer (which would emit RST).
                            if total >= 5 && buf[0] == 0x16 && buf[1] == 0x03 {
                                hits_c.fetch_add(1, Ordering::Relaxed);
                                let target = (5 + usize::from(u16::from_be_bytes([buf[3], buf[4]])))
                                    .min(buf.len());
                                while total < target {
                                    match tokio::time::timeout(
                                        Duration::from_millis(200),
                                        stream.read(&mut buf[total..]),
                                    )
                                    .await
                                    {
                                        Ok(Ok(m)) if m > 0 => total += m,
                                        _ => break,
                                    }
                                }
                            }
                        }
                        if rst {
                            #[allow(deprecated)]
                            let _ = stream.set_linger(Some(Duration::ZERO));
                            drop(stream);
                        } else {
                            let _ = stream.shutdown().await;
                            let mut drain = [0u8; 64];
                            let _ = tokio::time::timeout(
                                Duration::from_millis(200),
                                stream.read(&mut drain),
                            )
                            .await;
                            drop(stream);
                        }
                    });
                }
            });
            addr
        });
        (format!("https://{addr}/"), stop, hits)
    };

    let (rst_url, rst_stop, rst_hits) = spawn_fake_tls_relay(true);
    let (eof_url, eof_stop, eof_hits) = spawn_fake_tls_relay(false);
    let closed_addr = runtime.block_on(async {
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        l.local_addr().unwrap()
    });
    let refused_url = format!("https://{closed_addr}/");

    let mut native = Native::start();
    let mut bind_one = |seed: u8, url: &str| {
        native
            .call_bytes(
                "iroh.bind",
                json!({ "relayOnly": true, "relayUrls": [url], "alpns": [], "dht": false }),
                &[seed; 32],
            )
            .unwrap()
            .0["id"]
            .as_u64()
            .unwrap()
    };

    let ep_rst = bind_one(0x91, &rst_url);
    let ep_eof = bind_one(0x92, &eof_url);
    let ep_refused = bind_one(0x93, &refused_url);

    let poll_kind = |native: &Native, ep: u64, want: &str| -> (Value, Duration) {
        let started = Instant::now();
        let deadline = started + Duration::from_secs(5);
        loop {
            let status = native.call_sync("iroh.relayStatus", json!({ "id": ep })).unwrap();
            if let Some(arr) = status.as_array() {
                if let Some(item) = arr.first() {
                    if item.get("lastErrorKind").and_then(Value::as_str) == Some(want) {
                        return (item.clone(), started.elapsed());
                    }
                }
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for lastErrorKind={want}, last={status:?}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    };

    let (rst_item, _rst_detect) = poll_kind(&native, ep_rst, "tls_reset");
    assert!(rst_hits.load(Ordering::Relaxed) >= 1, "fake relay must have received TLS ClientHello");
    assert_eq!(rst_item.get("connected").and_then(Value::as_bool), Some(false));
    assert!(rst_item.get("lastError").is_none(), "must not expose raw lastError text");
    let first_rst_count = rst_item
        .get("tlsResetCount")
        .and_then(Value::as_u64)
        .expect("tlsResetCount must be reported");
    assert!(first_rst_count >= 1, "expected tlsResetCount >= 1, got {first_rst_count}");

    // Verify tlsResetCount monotonically increases on subsequent real retries so callers can
    // distinguish fresh resets during a wait from a stale pre-wait error in long backoff.
    let count_deadline = Instant::now() + Duration::from_secs(5);
    let mut later_rst_count = first_rst_count;
    while Instant::now() < count_deadline {
        let status = native.call_sync("iroh.relayStatus", json!({ "id": ep_rst })).unwrap();
        if let Some(c) = status[0].get("tlsResetCount").and_then(Value::as_u64) {
            later_rst_count = c;
            if c > first_rst_count {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        later_rst_count > first_rst_count,
        "expected tlsResetCount to increment across retries: first={first_rst_count}, later={later_rst_count}"
    );

    let (eof_item, _eof_detect) = poll_kind(&native, ep_eof, "tls_eof");
    assert!(eof_hits.load(Ordering::Relaxed) >= 1, "fake EOF relay must have received TLS ClientHello");
    assert_eq!(eof_item.get("connected").and_then(Value::as_bool), Some(false));
    assert!(eof_item.get("lastError").is_none(), "must not expose raw lastError text");
    assert!(
        eof_item.get("tlsResetCount").and_then(Value::as_u64).unwrap_or(0) >= 1,
        "expected tlsResetCount >= 1 on tls_eof: {eof_item:?}"
    );

    // TCP ConnectionRefused (non-TLS stage) must NOT be classified as tls_reset or tls_eof,
    // and must NOT increment tlsResetCount. Wait until the non-TLS error is actually observed
    // (`otherEventSeq >= 1`) before asserting.
    let refused_deadline = std::time::Instant::now() + Duration::from_secs(5);
    let refused_item = loop {
        let refused_status = native
            .call_sync("iroh.relayStatus", json!({ "id": ep_refused }))
            .unwrap();
        let item = refused_status.as_array().unwrap()[0].clone();
        if item.get("otherEventSeq").and_then(Value::as_u64).unwrap_or(0) >= 1 {
            break item;
        }
        assert!(
            std::time::Instant::now() < refused_deadline,
            "timed out waiting for ConnectionRefused observation on ep_refused: {item:?}"
        );
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(refused_item.get("connected").and_then(Value::as_bool), Some(false));
    assert!(
        refused_item.get("lastErrorKind").is_none(),
        "TCP ConnectionRefused must not be classified as TLS reset/eof: {refused_item:?}"
    );
    assert_eq!(
        refused_item.get("tlsResetCount").and_then(Value::as_u64),
        Some(0),
        "TCP ConnectionRefused must not increment tlsResetCount: {refused_item:?}"
    );
    assert!(refused_item.get("lastError").is_none(), "must not expose raw lastError text");

    // Connected relay must NOT report lastErrorKind.
    let mut cfg = iroh_relay::server::ServerConfig::default();
    cfg.relay = Some(iroh_relay::server::RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
    let healthy_relay = runtime.block_on(iroh_relay::server::Server::spawn(cfg)).unwrap();
    let healthy_url = format!("http://{}/", healthy_relay.http_addr().unwrap());
    let ep_healthy = native
        .call_bytes(
            "iroh.bind",
            json!({ "relayOnly": true, "relayUrls": [healthy_url], "alpns": [], "dht": false }),
            &[0x95u8; 32],
        )
        .unwrap()
        .0["id"]
        .as_u64()
        .unwrap();
    native.call("iroh.online", json!({ "id": ep_healthy })).unwrap();
    let healthy_status = native
        .call_sync("iroh.relayStatus", json!({ "id": ep_healthy }))
        .unwrap();
    assert_eq!(healthy_status[0].get("connected").and_then(Value::as_bool), Some(true));
    assert!(
        healthy_status[0].get("lastErrorKind").is_none(),
        "connected relay must not carry lastErrorKind"
    );

    for ep in [ep_rst, ep_eof, ep_refused, ep_healthy] {
        native.call("iroh.close", json!({ "id": ep, "forget": true })).unwrap();
    }
    rst_stop.store(true, Ordering::Relaxed);
    eof_stop.store(true, Ordering::Relaxed);
    runtime.block_on(healthy_relay.shutdown()).unwrap();
}
