//! Iroh QUIC stream lifecycle (`istream.*`), framed Unix-socket piping (`istream.pipe`, `istream.hand`), and routed
//! stream handover (`conn.hand`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use iroh::endpoint::{Connection, RecvStream, SendStream};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::net::{SocketRead, SocketWrite, open_unix, open_unix_routed, open_unix_routed_ack, tell_unix};
use crate::screen_dgram::{AckRx, KEYFRAME_FRAME, MediaIn, MediaOut, MediaRx};
use crate::screen_tap::ScreenTap;
use crate::{Answer, Done, Handle, Inner, err, id_of, str_of, tally};

/// Counts completed client -> station reliable `FRAME_INPUT` frames on a view's stream (skipping an optional initial
/// JSON request line starting with `{` through `\n`, zero JSON parsing) to advance `reliable_epoch`.
#[derive(Default)]
struct ClientInputCounter {
    line_state: u8, // 0 = unknown, 1 = skipping JSON head line, 2 = binary frames
    head: [u8; 5],
    head_have: usize,
    kind: u8,
    rem: usize,
    out_of_step: bool,
}

impl ClientInputCounter {
    fn feed(&mut self, mut bytes: &[u8], epoch: &AtomicU32) {
        const FRAME_MAX: usize = 64 * 1024 * 1024;
        if self.out_of_step || bytes.is_empty() {
            return;
        }
        if self.line_state == 0 {
            self.line_state = if bytes[0] == b'{' { 1 } else { 2 };
        }
        if self.line_state == 1 {
            let Some(nl) = bytes.iter().position(|&b| b == b'\n') else { return };
            bytes = &bytes[nl + 1..];
            self.line_state = 2;
        }
        let mut at = 0;
        while at < bytes.len() {
            if self.rem > 0 {
                let take = self.rem.min(bytes.len() - at);
                at += take;
                self.rem -= take;
                if self.rem == 0 && self.kind == FRAME_INPUT {
                    epoch.fetch_add(1, Ordering::Release);
                }
                continue;
            }
            self.head[self.head_have] = bytes[at];
            self.head_have += 1;
            at += 1;
            if self.head_have == 5 {
                self.head_have = 0;
                self.kind = self.head[0];
                let len = u32::from_be_bytes([self.head[1], self.head[2], self.head[3], self.head[4]]) as usize;
                if len > FRAME_MAX {
                    self.out_of_step = true;
                    return;
                }
                self.rem = len;
                if len == 0 && self.kind == FRAME_INPUT {
                    epoch.fetch_add(1, Ordering::Release);
                }
            }
        }
    }
}

/// Lock-free target for sending unreliable `KIND_ACK` and `KIND_POINTER` datagrams directly from the shell.
/// Lives on `Halves` for the entire lifetime of the view's `token` so retapping preserves `reliable_epoch` and
/// `pointer_seq`.
pub(crate) struct AckTarget {
    pub(crate) conn: Connection,
    pub(crate) token: u32,
    pub(crate) peer_capable: Arc<AtomicBool>,
    pub(crate) peer_pointer_cap: Arc<AtomicBool>,
    pub(crate) reliable_epoch: Arc<AtomicU32>,
    pub(crate) pointer_seq: Arc<Mutex<u32>>,
    input_counter: Mutex<ClientInputCounter>,
}

impl AckTarget {
    pub(crate) fn new(conn: Connection, token: u32, peer_capable: Arc<AtomicBool>, peer_pointer_cap: Arc<AtomicBool>) -> Self {
        Self {
            conn,
            token,
            peer_capable,
            peer_pointer_cap,
            reliable_epoch: Arc::new(AtomicU32::new(0)),
            pointer_seq: Arc::new(Mutex::new(0)),
            input_counter: Mutex::default(),
        }
    }
}

#[derive(Default)]
struct SendOrderState {
    next: u64,
    active: std::collections::VecDeque<u64>,
}

/// Strict FIFO ticket queue unifying `istream.write` and `InputLine` so reliable client writes and hover datagrams
/// obey a single causal arrival order with cancel-safe drop semantics and zero deadlock.
#[derive(Default)]
pub(crate) struct SendOrder {
    state: Mutex<SendOrderState>,
    changed: tokio::sync::Notify,
}

struct SendTicket {
    order: Arc<SendOrder>,
    id: u64,
}

impl SendOrder {
    fn take(self: &Arc<Self>) -> SendTicket {
        let mut s = self.state.lock().unwrap();
        let id = s.next;
        s.next = s.next.wrapping_add(1);
        s.active.push_back(id);
        SendTicket { order: Arc::clone(self), id }
    }

    fn try_take_if_empty(self: &Arc<Self>) -> Option<SendTicket> {
        let mut s = self.state.lock().unwrap();
        if !s.active.is_empty() {
            return None;
        }
        let id = s.next;
        s.next = s.next.wrapping_add(1);
        s.active.push_back(id);
        Some(SendTicket { order: Arc::clone(self), id })
    }

    fn is_back(&self, id: u64) -> bool {
        self.state.lock().unwrap().active.back() == Some(&id)
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.state.lock().unwrap().active.len()
    }
}

impl Drop for SendTicket {
    fn drop(&mut self) {
        {
            let mut s = self.order.state.lock().unwrap();
            if let Some(pos) = s.active.iter().position(|&x| x == self.id) {
                s.active.remove(pos);
            }
        }
        self.order.changed.notify_waiters();
    }
}

impl SendTicket {
    async fn wait_turn(&self, reset: &mut tokio::sync::watch::Receiver<Option<u32>>) -> bool {
        if reset.borrow().is_some() {
            return false;
        }
        loop {
            let notified = self.order.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.order.state.lock().unwrap().active.front() == Some(&self.id) {
                return reset.borrow().is_none();
            }
            tokio::select! {
                biased;
                _ = reset.wait_for(Option::is_some) => return false,
                _ = notified => {}
            }
        }
    }
}

/// The two halves of an iroh stream, and the reads waiting on it: a reset wakes them first (as the addon's).
pub(crate) struct Halves {
    /// The connection it is on: it goes when that one closes.
    pub(crate) conn: u64,
    pub(crate) send: tokio::sync::Mutex<Option<SendStream>>,
    pub(crate) recv: tokio::sync::Mutex<Option<RecvStream>>,
    /// Immutable presence of a receiving half (avoids locking `recv` in `istream.finish`/`istream.stopped` while `istream.read` holds it).
    pub(crate) has_recv: bool,
    /// Reset (by whom, its error code): every wait on it gives up, the code the one the other end is told.
    pub(crate) reset: tokio::sync::watch::Sender<Option<u32>>,
    /// Read to its end; finished (or no sending half). Both: the handle goes.
    pub(crate) ended: std::sync::atomic::AtomicBool,
    pub(crate) finished: std::sync::atomic::AtomicBool,
    /// A remote screen's view, tapped (`istream.tap`): its frames read here, the picture's and the sound's said to the
    /// app as they come, the rest left for the core to read.
    pub(crate) tap: Mutex<Option<ScreenTap>>,
    /// A remote screen's view this end sends: its video and audio frames go as datagrams (`istream.mediaDatagrams`).
    pub(crate) media_out: tokio::sync::Mutex<Option<MediaOut>>,
    /// A remote screen's view this end receives: its frames that come as datagrams, put back among the stream's
    /// (`istream.receiveMediaDatagrams`).
    pub(crate) media_in: tokio::sync::Mutex<Option<MediaRx>>,
    /// Client-side datagram ACK fast-path target, set by `istream.receiveMediaDatagrams`.
    pub(crate) ack_dgram: Mutex<Option<AckTarget>>,
    /// Station-side datagram ACK receiver, set by `istream.mediaDatagrams` and injected at frame boundaries on read/pipe.
    pub(crate) ack_in: tokio::sync::Mutex<Option<AckRx>>,
    pub(crate) ack_ready: tokio::sync::watch::Sender<bool>,
    /// Unified FIFO ticket queue serializing `istream.write` and `InputLine` sends in exact arrival order.
    pub(crate) send_order: Arc<SendOrder>,
}

impl Halves {
    /// Updates the client-side reliable `FRAME_INPUT` counter after bytes are written on `halves.send` (called while
    /// still holding `halves.send.lock()`).
    pub(crate) fn note_client_written(&self, bytes: &[u8]) {
        if let Some(target) = self.ack_dgram.lock().unwrap().as_ref() {
            target.input_counter.lock().unwrap().feed(bytes, &target.reliable_epoch);
        }
    }

    /// `bytes` written on its sending half: as they are, or through its view's datagrams where it has them.
    pub(crate) async fn write_out(&self, send: &mut SendStream, bytes: &[u8]) -> Result<(), String> {
        match self.media_out.lock().await.as_mut() {
            Some(media) => media.write(send, bytes).await,
            None => {
                send.write_all(bytes).await.map_err(err)?;
                self.note_client_written(bytes);
                Ok(())
            }
        }
    }
}

/// A remote screen's input frame (client/core-ts screen-frames.ts `INPUT`).
const FRAME_INPUT: u8 = 16;
/// The longest of a pointer's moves (screens.ts `checkInput`, the station's `parseInput`).
const MOVE_MOST: f64 = 10_000.0;

/// What the app sends a tapped view straight to its station (`sf_shell_screen_input`), past the core: a game's pointer,
/// keys, wheel and controllers, which wait on nothing the core's thread is busy with. Sent in the order they came, by
/// one task at a time, each written whole before the next; a pointer's move still waiting taken over by the next of
/// the same buttons (a relative one's distance added to it), so a slow stream builds no backlog of moves ahead of a
/// press, and a press, a key or a release never passes another or is dropped.
pub(crate) struct InputLine {
    halves: std::sync::Weak<Halves>,
    queue: Mutex<InputQueue>,
}

#[derive(Default)]
struct InputQueue {
    waiting: std::collections::VecDeque<(Value, SendTicket)>,
    // A writer can outlive a tap. Never coalesce moves across calls.
    last_call: Option<u64>,
    /// A task writes what waits.
    draining: bool,
}

/// Extracts quantized `(x_u16, y_u16)` when `input` (already normalized by `checked_input`) is a pure absolute hover
/// move (`t == "pointer"`, `kind == "move"`, `buttons == 0`, no `dx`/`dy`, `!relative`).
fn hover_pointer_coords(input: &Value) -> Option<(u16, u16)> {
    if input.get("t").and_then(Value::as_str) != Some("pointer")
        || input.get("kind").and_then(Value::as_str) != Some("move")
        || input.get("buttons").and_then(Value::as_i64) != Some(0)
        || input.get("dx").is_some()
        || input.get("dy").is_some()
        || input.get("relative") == Some(&Value::Bool(true))
    {
        return None;
    }
    let x = input.get("x").and_then(Value::as_f64)?;
    let y = input.get("y").and_then(Value::as_f64)?;
    let x_u16 = (x.clamp(0.0, 1.0) * 65535.0).round() as u16;
    let y_u16 = (y.clamp(0.0, 1.0) * 65535.0).round() as u16;
    Some((x_u16, y_u16))
}

/// `v` checked and put as the core puts it (screens.ts `checkInput`), where it is one sent straight: a pointer's,
/// the wheel's, a key's or a controller's. None: the core's (any other, or one it refuses with its words).
pub(crate) fn checked_input(v: &Value) -> Option<Value> {
    let o = v.as_object()?;
    let num = |k: &str| o.get(k).and_then(Value::as_f64).filter(|n| n.is_finite());
    let unit = |k: &str| num(k).map(|n| n.clamp(0.0, 1.0));
    match o.get("t")?.as_str()? {
        "pointer" => {
            let kind = o.get("kind")?.as_str().filter(|k| matches!(*k, "down" | "up" | "move"))?;
            let (x, y) = (unit("x")?, unit("y")?);
            let buttons = num("buttons").filter(|b| *b >= 0.0).map_or(0, |b| (b.floor() as i64) & 31);
            let relative = o.get("relative") == Some(&Value::Bool(true));
            let mut e = json!({ "t": "pointer", "kind": kind, "x": x, "y": y, "buttons": buttons });
            if kind == "move" {
                match (num("dx"), num("dy")) {
                    (Some(dx), Some(dy)) => {
                        e["dx"] = json!(dx.clamp(-MOVE_MOST, MOVE_MOST));
                        e["dy"] = json!(dy.clamp(-MOVE_MOST, MOVE_MOST));
                    }
                    // (no distance: no `relative` either, as the core has it)
                    _ => return Some(e),
                }
            }
            if relative {
                e["relative"] = json!(true);
            }
            Some(e)
        }
        "wheel" => Some(json!({ "t": "wheel", "x": unit("x")?, "y": unit("y")?, "dx": num("dx")?, "dy": num("dy")? })),
        "key" => {
            const KEY_MAX: usize = 64;
            let kind = o.get("kind")?.as_str().filter(|k| matches!(*k, "down" | "up"))?;
            let key = o.get("key")?.as_str().filter(|k| !k.is_empty() && k.encode_utf16().count() <= KEY_MAX)?;
            let code = o.get("code").and_then(Value::as_str).filter(|c| c.encode_utf16().count() <= KEY_MAX).unwrap_or("");
            let mods = num("mods").filter(|m| *m >= 0.0).map_or(0, |m| (m.floor() as i64) & 15);
            Some(json!({ "t": "key", "kind": kind, "key": key, "code": code, "mods": mods }))
        }
        "gamepad" => {
            let index = num("index").filter(|i| i.fract() == 0.0 && (0.0..=3.0).contains(i))? as i64;
            if o.get("connected") == Some(&Value::Bool(false)) {
                return Some(json!({ "t": "gamepad", "index": index, "connected": false, "buttons": 0, "lx": 0, "ly": 0, "rx": 0, "ry": 0, "lt": 0, "rt": 0 }));
            }
            let n = |k: &str, lo: f64| num(k).map_or(0.0, |v| v.clamp(lo, 1.0));
            let buttons = num("buttons").filter(|b| *b >= 0.0).map_or(0, |b| (b.floor() as i64) & 0x1ffff);
            Some(json!({ "t": "gamepad", "index": index, "connected": true, "buttons": buttons, "lx": n("lx", -1.0), "ly": n("ly", -1.0), "rx": n("rx", -1.0), "ry": n("ry", -1.0), "lt": n("lt", 0.0), "rt": n("rt", 0.0) }))
        }
        _ => None,
    }
}

/// A number as JavaScript's JSON.stringify writes it (a whole one without `.0`).
fn js_number(n: f64) -> String {
    if n == n.trunc() && n.abs() < 1e21 {
        format!("{}", n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or_else(|| "null".into(), |n| n.to_string())
    }
}

/// `input` (checked) as the core's JSON.stringify writes it: its fields in the order `checkInput` makes them.
fn input_json(input: &Value) -> String {
    let order: &[&str] = match input["t"].as_str().unwrap_or("") {
        "pointer" => &["t", "kind", "x", "y", "buttons", "dx", "dy", "relative"],
        "wheel" => &["t", "x", "y", "dx", "dy"],
        "key" => &["t", "kind", "key", "code", "mods"],
        _ => &["t", "index", "connected", "buttons", "lx", "ly", "rx", "ry", "lt", "rt"],
    };
    let mut out = String::from("{");
    for k in order {
        let Some(v) = input.get(*k) else { continue };
        if out.len() > 1 {
            out.push(',');
        }
        out.push_str(&format!("\"{k}\":"));
        match v {
            Value::Number(n) => out.push_str(&js_number(n.as_f64().unwrap_or(0.0))),
            v => out.push_str(&v.to_string()),
        }
    }
    out.push('}');
    out
}

/// `input` (checked) as a frame on the view's stream, byte for byte the core's (screen-frames.ts `inputFrame`).
pub(crate) fn input_frame(input: &Value) -> Vec<u8> {
    let json = input_json(input).into_bytes();
    let mut f = Vec::with_capacity(5 + json.len());
    f.push(FRAME_INPUT);
    f.extend((json.len() as u32).to_be_bytes());
    f.extend(json);
    f
}

/// `next` (checked) taken into `last`, a pointer's move waiting, where it is a move of the same buttons, both relative
/// or neither: the newest place, and a relative one's distance added (while it stays within `MOVE_MOST`).
fn merged(last: &mut Value, next: &Value) -> bool {
    let is_move = |v: &Value| v["t"] == "pointer" && v["kind"] == "move";
    if !is_move(last) || !is_move(next) || last["buttons"] != next["buttons"] || last.get("relative") != next.get("relative") || last.get("dx").is_some() != next.get("dx").is_some() {
        return false;
    }
    if next.get("relative").is_some() {
        let (dx, dy) = (last["dx"].as_f64().unwrap_or(0.0) + next["dx"].as_f64().unwrap_or(0.0), last["dy"].as_f64().unwrap_or(0.0) + next["dy"].as_f64().unwrap_or(0.0));
        if dx.abs() > MOVE_MOST || dy.abs() > MOVE_MOST {
            return false;
        }
        *last = next.clone();
        last["dx"] = json!(dx);
        last["dy"] = json!(dy);
    } else {
        *last = next.clone();
    }
    true
}

impl InputLine {
    pub(crate) fn new(halves: &Arc<Halves>) -> InputLine {
        InputLine { halves: Arc::downgrade(halves), queue: Mutex::default() }
    }

    /// `input` (checked) to be sent after what waits; a task started to send it where none sends.
    /// Pure absolute hover moves bypass the reliable stream as 18-byte `KIND_POINTER` datagrams carrying `(epoch, seq)`
    /// when the station advertised `CAP_POINTER` and no ordered reliable input is waiting or draining, falling back to
    /// the stream on send error.
    pub(crate) fn send(
        self: &Arc<Self>,
        call: u64,
        input: Value,
        runtime: &tokio::runtime::Handle,
    ) {
        let Some(halves) = self.halves.upgrade() else { return };
        {
            // Strict lock order: `InputLine.queue` -> `SendOrder.state` (never reversed, never held across `.await`).
            let mut q = self.queue.lock().unwrap();
            if !q.draining && q.waiting.is_empty() {
                if let Some((x_u16, y_u16)) = hover_pointer_coords(&input) {
                    if let Some(ticket) = halves.send_order.try_take_if_empty() {
                        let target = {
                            let guard = halves.ack_dgram.lock().unwrap();
                            guard.as_ref().and_then(|t| {
                                t.peer_pointer_cap.load(Ordering::Acquire).then(|| {
                                    (t.conn.clone(), t.token, Arc::clone(&t.reliable_epoch), Arc::clone(&t.pointer_seq))
                                })
                            })
                        };
                        if let Some((conn, token, reliable_epoch, pointer_seq)) = target {
                            let mut seq_guard = pointer_seq.lock().unwrap();
                            let epoch = reliable_epoch.load(Ordering::Acquire);
                            let seq = seq_guard.wrapping_add(1);
                            let dgram = crate::screen_dgram::pointer_bytes(token, epoch, seq, x_u16, y_u16);
                            if conn.send_datagram(bytes::Bytes::copy_from_slice(&dgram)).is_ok() {
                                *seq_guard = seq;
                                tally("tap.inputs.dgram");
                                drop(seq_guard);
                                drop(ticket);
                                return;
                            }
                        }
                        // Fallback to reliable stream reuses the head ticket so arrival order is preserved.
                        q.last_call.replace(call);
                        q.waiting.push_back((input, ticket));
                        q.draining = true;
                        drop(q);
                        let line = self.clone();
                        runtime.spawn(async move { line.drain().await });
                        return;
                    }
                }
            }
            if q.last_call.replace(call) == Some(call)
                && q.waiting
                    .back_mut()
                    .is_some_and(|(last, ticket)| halves.send_order.is_back(ticket.id) && merged(last, &input))
            {
                tally("tap.inputs.merged");
            } else {
                let ticket = halves.send_order.take();
                q.waiting.push_back((input, ticket));
            }
            if q.draining {
                return;
            }
            q.draining = true;
        }
        let line = self.clone();
        runtime.spawn(async move { line.drain().await });
    }

    /// What waits written, one at a time, till none does (or the stream is gone: what waits dropped).
    async fn drain(&self) {
        loop {
            let (next, ticket) = {
                let mut q = self.queue.lock().unwrap();
                match q.waiting.pop_front() {
                    Some(v) => v,
                    None => {
                        q.draining = false;
                        return;
                    }
                }
            };
            let frame = input_frame(&next);
            let wrote = match self.halves.upgrade() {
                Some(halves) => {
                    let mut reset = halves.reset.subscribe();
                    if !ticket.wait_turn(&mut reset).await {
                        false
                    } else {
                        let send_guard = tokio::select! {
                            biased;
                            _ = reset.wait_for(Option::is_some) => None,
                            guard = halves.send.lock() => Some(guard),
                        };
                        match send_guard {
                            Some(mut guard) => match guard.as_mut() {
                                Some(send) => {
                                    let ok = tokio::select! {
                                        biased;
                                        _ = reset.wait_for(Option::is_some) => false,
                                        res = send.write_all(&frame) => res.is_ok(),
                                    };
                                    if ok {
                                        halves.note_client_written(&frame);
                                    }
                                    ok
                                }
                                None => false,
                            },
                            None => false,
                        }
                    }
                }
                None => false,
            };
            // `send_guard` dropped above before releasing `ticket`, so the next waiter sees `halves.send` free.
            drop(ticket);
            if !wrote {
                let dropped = {
                    let mut q = self.queue.lock().unwrap();
                    q.draining = false;
                    std::mem::take(&mut q.waiting)
                };
                drop(dropped);
                return;
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn waiting(&self) -> Vec<Value> {
        self.queue.lock().unwrap().waiting.iter().map(|(v, _)| v.clone()).collect()
    }
}

/// A stream carried whole into a socket (`istream.pipe`): each piece of it as a frame, its length (4 bytes, big-endian)
/// then its bytes; its end, or what failed it (the frame's tag, then the words' length and the words), as one of these.
pub(crate) const PIPE_END: u32 = 0xFFFF_FFFE;
pub(crate) const PIPE_FAILED: u32 = 0xFFFF_FFFD;
/// Application-level acceptance proof returned by a `--serve` worker right after reading a `HEAD_KIND_ROUTED_ACK` header.
pub(crate) const PIPE_ACK: u32 = 0xFFFF_FFFC;
/// Stream header `kind` values (`head[16]`): 2 = normal indexed stream, 3 = skip notice to Node,
/// 4 = routed stream requiring `PIPE_ACK` before committing to the worker.
const HEAD_KIND_STREAM: u8 = 2;
const HEAD_KIND_SKIP: u8 = 3;
const HEAD_KIND_ROUTED_ACK: u8 = 4;
/// Default deadline waiting for a worker's `PIPE_ACK` before failing over to the next worker or Node.
const ROUTED_ACK_TIMEOUT_MS: u64 = 1_500;
/// Default cooldown after a worker fails connect or misses `PIPE_ACK`, avoiding repeated stalls on a wedged socket.
const ROUTED_COOLDOWN_MS: u64 = 5_000;
/// A frame no longer than this (the longest a read gives, and what the other side sends).
const PIPE_MOST: u32 = 1 << 20;

#[derive(Clone, Debug)]
pub(crate) struct RouteSnapshot {
    pub(crate) alpn: Option<String>,
    pub(crate) fronts: Vec<String>,
    pub(crate) routes: Vec<String>,
    pub(crate) ack: bool,
    pub(crate) ack_timeout_ms: u64,
    pub(crate) cooldown_ms: u64,
}

impl RouteSnapshot {
    pub(crate) fn from_json(a: &Value) -> Self {
        let alpn = a.get("alpn").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let fronts = a.get("front").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
        let routes = a.get("routes").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
        let ack = a.get("ack").and_then(Value::as_bool).unwrap_or(false);
        let ack_timeout_ms = a.get("ackTimeoutMs").and_then(Value::as_u64).map(|ms| ms.clamp(10, 30_000)).unwrap_or(ROUTED_ACK_TIMEOUT_MS);
        let cooldown_ms = a.get("cooldownMs").and_then(Value::as_u64).map(|ms| ms.min(60_000)).unwrap_or(ROUTED_COOLDOWN_MS);
        Self { alpn, fronts, routes, ack, ack_timeout_ms, cooldown_ms }
    }
}

/// Shared live routing table for a station client (`conn.routes`), read on every stream by `conn.hand` so
/// worker additions, removals, and fail-open cooldowns apply immediately to already-open QUIC connections.
pub(crate) struct RoutedTable {
    state: Mutex<RoutedTableState>,
}

struct RoutedTableState {
    snapshot: Arc<RouteSnapshot>,
    cooled_until: HashMap<String, Instant>,
}

impl RoutedTable {
    pub(crate) fn new(snapshot: RouteSnapshot) -> Self {
        Self {
            state: Mutex::new(RoutedTableState {
                snapshot: Arc::new(snapshot),
                cooled_until: HashMap::new(),
            }),
        }
    }

    pub(crate) fn update(&self, snapshot: RouteSnapshot) {
        let mut st = self.state.lock().unwrap();
        st.cooled_until.retain(|path, _| snapshot.fronts.iter().any(|f| f == path));
        st.snapshot = Arc::new(snapshot);
    }

    pub(crate) fn matches_alpn(&self, conn_alpn: &str) -> bool {
        let st = self.state.lock().unwrap();
        st.snapshot.alpn.as_deref() == Some(conn_alpn)
    }

    pub(crate) fn pick_candidates(&self, start: usize, now: Instant) -> (Arc<RouteSnapshot>, Vec<String>) {
        let mut st = self.state.lock().unwrap();
        st.cooled_until.retain(|_, until| *until > now);
        let snap = st.snapshot.clone();
        let n = snap.fronts.len();
        let mut out = Vec::with_capacity(n);
        for k in 0..n {
            let front = &snap.fronts[start.wrapping_add(k) % n];
            if !st.cooled_until.contains_key(front) {
                out.push(front.clone());
            }
        }
        (snap, out)
    }

    pub(crate) fn mark_failed(&self, front: &str, now: Instant) {
        let mut st = self.state.lock().unwrap();
        let cooldown = st.snapshot.cooldown_ms;
        if cooldown > 0 && st.snapshot.fronts.iter().any(|f| f == front) {
            st.cooled_until.insert(front.to_string(), now + Duration::from_millis(cooldown));
        }
    }

    pub(crate) fn mark_ok(&self, front: &str) {
        let mut st = self.state.lock().unwrap();
        st.cooled_until.remove(front);
    }
}

/// What a stream's other end sent first, up to its first line's end (16 KiB at most; less where it ended or failed):
/// all of what was read, to be carried on before the rest (a frame of `pipe`'s).
async fn read_head_line(halves: &Halves) -> Vec<u8> {
    let mut read = Vec::new();
    let mut buf = vec![0u8; 16 * 1024];
    let mut recv = halves.recv.lock().await;
    let Some(recv) = recv.as_mut() else { return read };
    while !read.contains(&b'\n') && read.len() < 16 * 1024 {
        match recv.read(&mut buf).await {
            Ok(Some(n)) => read.extend_from_slice(&buf[..n]),
            _ => break,
        }
    }
    read
}

/// A request's route as `conn.hand`'s `routes` say them: its head line's method (GET where none) and its path without
/// its query. None where the line is not one (wire.ts: a JSON head line).
fn route_of(read: &[u8]) -> Option<String> {
    let end = read.iter().position(|&b| b == b'\n')?;
    let head: Value = serde_json::from_slice(&read[..end]).ok()?;
    let method = head.get("method").and_then(Value::as_str).unwrap_or("GET").to_uppercase();
    let path = head.get("path")?.as_str()?;
    Some(format!("{method} {}", path.split('?').next().unwrap_or(path)))
}

/// Whether route `r` (`"GET /a/b"`) is one `pattern` names: the same method and as many segments, each the same or `*`
/// (any one, not empty).
fn route_matches(pattern: &str, r: &str) -> bool {
    let (mut p, mut r) = (pattern.split('/'), r.split('/'));
    loop {
        match (p.next(), r.next()) {
            (None, None) => return true,
            (Some("*"), Some(s)) if !s.is_empty() => {}
            (Some(a), Some(b)) if a == b => {}
            _ => return false,
        }
    }
}

/// Skip frame header (`kind == 3`) telling `Incoming` that stream `index` on connection `on` will not arrive on `path`.
fn skip_head(on: u64, id: u64, index: u64) -> [u8; 25] {
    let mut skip = [0u8; 25];
    skip[..8].copy_from_slice(&on.to_be_bytes());
    skip[8..16].copy_from_slice(&id.to_be_bytes());
    skip[16] = HEAD_KIND_SKIP;
    skip[17..25].copy_from_slice(&index.to_be_bytes());
    skip
}

/// When an inbound QUIC stream could not be handed to `path`, keep `Incoming` from head-of-line deadlocking:
/// - Stream 0 is the credential stream and cannot be skipped, so close the connection immediately.
/// - For stream `index > 0`, send a `kind == 3` skip frame; if that also fails, close the connection so subsequent
///   requests fail fast instead of hanging until their 60 s timeout.
async fn skip_or_close(conn: &iroh::endpoint::Connection, path: &str, on: u64, id: u64, index: u64) {
    if index == 0 {
        conn.close(0u32.into(), b"stream not given");
        return;
    }
    let skip = skip_head(on, id, index);
    if let Err(e) = tell_unix(path, &skip).await {
        crate::log::info(&format!("mesh: a stream's index not told: {e}"));
        conn.close(0u32.into(), b"stream index lost");
    }
}

/// Most a frame carried into a socket holds (`pipe`'s `down`).
const PIPE_CHUNK: usize = 256 * 1024;
/// Most room a carried stream keeps between frames: past it, what a big frame grew is let go.
const PIPE_KEPT: usize = 16 * 1024;

/// A frame for the socket (its length, then its bytes) of `first` and what else `recv` has ready now, up to
/// `PIPE_CHUNK`, taken without waiting. A stream waiting for more holds no room of its own then (`read_chunk` gives
/// what was received, and is cancel-safe), where each kept 256 KiB for its life: a front carrying hundreds of idle
/// event streams held most of its memory in them.
fn gathered(recv: &mut RecvStream, first: bytes::Bytes) -> Vec<u8> {
    use futures::FutureExt;
    let mut frame = Vec::with_capacity(4 + first.len());
    frame.extend_from_slice(&[0; 4]);
    frame.extend_from_slice(&first);
    while frame.len() - 4 < PIPE_CHUNK {
        match recv.read_chunk(PIPE_CHUNK - (frame.len() - 4)).now_or_never() {
            Some(Ok(Some(more))) => frame.extend_from_slice(&more),
            // (nothing ready, or its end or failure: the next read says it)
            _ => break,
        }
    }
    let n = (frame.len() - 4) as u32;
    frame[..4].copy_from_slice(&n.to_be_bytes());
    frame
}

impl Inner {
    pub(crate) fn update_routes(&self, a: &Value) -> Result<Value, String> {
        let path = str_of(a, "path")?.to_string();
        let mut map = self.routed.lock().unwrap();
        if a.get("remove").and_then(Value::as_bool) == Some(true) {
            map.remove(&path);
            return Ok(json!({}));
        }
        let snap = RouteSnapshot::from_json(a);
        if let Some(table) = map.get(&path) {
            table.update(snap);
        } else {
            map.insert(path, Arc::new(RoutedTable::new(snap)));
        }
        Ok(json!({}))
    }

    fn resolve_route_table(&self, path: &str, conn_alpn: &str, inline: Option<Arc<RoutedTable>>) -> Option<Arc<RoutedTable>> {
        if let Some(table) = self.routed.lock().unwrap().get(path).cloned() {
            return if table.matches_alpn(conn_alpn) { Some(table) } else { None };
        }
        inline
    }

    fn istream_done(&self, id: u64, halves: &Arc<Halves>) {
        // Serialize the two completion checks so concurrent read and finish
        // cannot both miss the other half's store.
        let mut handles = self.handles.lock().unwrap();
        if halves.ended.load(Ordering::Relaxed) && halves.finished.load(Ordering::Relaxed) {
            handles.remove_stream(id, halves);
        }
    }

    /// A stream given to the Unix socket at `path` (`istream.hand`): connected, `head` written, carried. Reset where
    /// the socket does not take it. Exits immediately if the stream is reset (or its connection closes) while retrying.
    async fn hand(self: &Arc<Self>, id: u64, halves: Arc<Halves>, path: &str, head: &[u8]) -> Result<(), String> {
        let mut reset = halves.reset.subscribe();
        let opened = tokio::select! {
            biased;
            _ = reset.wait_for(Option::is_some) => Err("stream reset".to_string()),
            res = open_unix(path, head) => res,
        };
        match opened {
            Ok((read, write)) => {
                self.pipe(id, halves, read, write).await;
                Ok(())
            }
            Err(e) => {
                self.reset_stream(id, &halves).await;
                Err(e)
            }
        }
    }

    /// A stream ended at once both ways, and let go (`istream.reset`'s).
    async fn reset_stream(&self, id: u64, halves: &Arc<Halves>) {
        if self.handles.lock().unwrap().remove_stream(id, halves) {
            halves.reset.send_replace(Some(0));
            if let Some(send) = halves.send.lock().await.as_mut() {
                let _ = send.reset(0u32.into());
            }
            if let Some(recv) = halves.recv.lock().await.as_mut() {
                let _ = recv.stop(0u32.into());
            }
        }
    }

    /// A stream carried whole into a socket, both ways (`istream.pipe`, which says how), till both ways are done.
    async fn pipe(&self, id: u64, halves: Arc<Halves>, read: SocketRead, write: SocketWrite) {
        // The socket's program let it go (`up` read its end, or what it could not take, before a `PIPE_END`): `down`
        // stops too, though nothing more comes on the stream to find out by a write.
        let (lost, _) = tokio::sync::watch::channel(false);
        let down = async {
            let mut socket_lost = lost.subscribe();
            let mut write = write.lock().await;
            let mut reset = halves.reset.subscribe();
            let mut ack_ready = halves.ack_ready.subscribe();
            let mut socket_gone = false;
            let mut out = Vec::new();
            loop {
                if reset.borrow().is_some() {
                    break;
                }
                if *ack_ready.borrow() {
                    let mut ack_guard = halves.ack_in.lock().await;
                    if let Some(acks) = ack_guard.as_mut() {
                        if acks.at_boundary() {
                            acks.drain_into(&mut out);
                        }
                        if !out.is_empty() {
                            let len = (out.len() as u32).to_be_bytes();
                            if write.write_all(&len).await.is_err() || write.write_all(&out).await.is_err() {
                                socket_gone = true;
                                break;
                            }
                            out.clear();
                            out.shrink_to(PIPE_KEPT);
                            continue;
                        }
                        let mut recv = halves.recv.lock().await;
                        let Some(recv) = recv.as_mut() else { break };
                        tokio::select! {
                            read = recv.read_chunk(PIPE_CHUNK) => match read {
                                Ok(Some(first)) => {
                                    let frame = gathered(recv, first);
                                    let chunk = &frame[4..];
                                    match acks.stream(chunk) {
                                        Some(b) => {
                                            out.extend_from_slice(&chunk[..b]);
                                            acks.drain_into(&mut out);
                                            out.extend_from_slice(&chunk[b..]);
                                        }
                                        None => out.extend_from_slice(chunk),
                                    }
                                }
                                Ok(None) => {
                                    acks.on_stream_close();
                                    halves.ended.store(true, Ordering::Relaxed);
                                    let _ = write.write_all(&PIPE_END.to_be_bytes()).await;
                                    break;
                                }
                                Err(e) => {
                                    halves.ended.store(true, Ordering::Relaxed);
                                    let words = e.to_string();
                                    let mut failed = PIPE_FAILED.to_be_bytes().to_vec();
                                    failed.extend((words.len() as u32).to_be_bytes());
                                    failed.extend(words.as_bytes());
                                    let _ = write.write_all(&failed).await;
                                    break;
                                }
                            },
                            d = acks.next() => acks.take_waiting(d),
                            _ = reset.changed() => break,
                            _ = socket_lost.changed() => {
                                socket_gone = true;
                                break;
                            }
                        }
                        continue;
                    }
                }
                let read = {
                    let mut recv = halves.recv.lock().await;
                    // (one way: nothing comes)
                    let Some(recv) = recv.as_mut() else { break };
                    tokio::select! {
                        read = recv.read_chunk(PIPE_CHUNK) => Some(read.map(|first| first.map(|first| gathered(recv, first)))),
                        _ = ack_ready.changed() => None,
                        _ = reset.changed() => break,
                        _ = socket_lost.changed() => {
                            socket_gone = true;
                            break;
                        }
                    }
                };
                let Some(read) = read else { continue };
                let frame = match read {
                    Ok(Some(frame)) => frame,
                    Ok(None) => {
                        halves.ended.store(true, Ordering::Relaxed);
                        let _ = write.write_all(&PIPE_END.to_be_bytes()).await;
                        break;
                    }
                    Err(e) => {
                        halves.ended.store(true, Ordering::Relaxed);
                        let words = e.to_string();
                        let mut failed = PIPE_FAILED.to_be_bytes().to_vec();
                        failed.extend((words.len() as u32).to_be_bytes());
                        failed.extend(words.as_bytes());
                        let _ = write.write_all(&failed).await;
                        break;
                    }
                };
                if write.write_all(&frame).await.is_err() {
                    socket_gone = true;
                    break;
                }
            }
            if socket_gone {
                // The socket's program let it go: what still comes on the stream goes nowhere, so the other end is
                // told to stop sending, and the stream counts as read (its handle then goes with the other way's end,
                // not with its connection's, which a device can hold for days).
                if let Some(recv) = halves.recv.lock().await.as_mut() {
                    let _ = recv.stop(0u32.into());
                }
                halves.ended.store(true, Ordering::Relaxed);
            }
            let _ = write.shutdown().await;
        };
        let up = async {
            let mut read = read.lock().await;
            let mut reset = halves.reset.subscribe();
            let mut head = [0u8; 4];
            let mut buf = Vec::new();
            let mut written_end = false;
            let finished = loop {
                if reset.borrow().is_some() {
                    break false;
                }
                let ok = tokio::select! {
                    r = read.read_exact(&mut head) => r.is_ok(),
                    _ = reset.changed() => break false,
                };
                if !ok {
                    break false;
                }
                let n = u32::from_be_bytes(head);
                if n == PIPE_END {
                    break true;
                }
                if n > PIPE_MOST {
                    break false;
                }
                buf.resize(n as usize, 0);
                let ok = tokio::select! {
                    r = read.read_exact(&mut buf) => r.is_ok(),
                    _ = reset.changed() => break false,
                };
                if !ok {
                    break false;
                }
                let mut send = halves.send.lock().await;
                let Some(send) = send.as_mut() else { break false };
                let sent = tokio::select! {
                    r = halves.write_out(send, &buf) => r.is_ok(),
                    _ = reset.changed() => false,
                };
                if !sent {
                    // (reset by either end: the socket's frames go nowhere now)
                    written_end = true;
                    break false;
                }
                // (a big frame's room not kept for the stream's life: an event stream that once carried an overview
                // would hold it while it waits for the next)
                if buf.capacity() > PIPE_KEPT {
                    buf = Vec::new();
                }
            };
            if !finished && !written_end && reset.borrow().is_none() {
                lost.send_replace(true);
            }
            if !written_end && reset.borrow().is_none() {
                let mut send = halves.send.lock().await;
                if let Some(send) = send.as_mut() {
                    if finished {
                        let _ = send.finish();
                    } else {
                        let _ = send.reset(0u32.into());
                    }
                }
            }
            halves.finished.store(true, Ordering::Relaxed);
        };
        // Given up at once once reset (its connection let go): a socket that takes no more held `down` in its write for
        // good, and the stream and its connection with it.
        let mut reset = halves.reset.subscribe();
        tokio::select! {
            biased;
            _ = reset.wait_for(Option::is_some) => {}
            _ = async { tokio::join!(down, up) } => {}
        }
        // Let go once both ways are done, unless its sending half is still to be asked when it is acknowledged.
        if halves.recv.lock().await.is_some() {
            self.istream_done(id, &halves);
        }
    }

    /// `istream.read` of a stream whose view's frames come as datagrams too: what the stream gives, with the frames made
    /// whole put in between two of its frames (or, tapped, said or kept by its tap as the stream's are), the station
    /// asked for a key frame where one could not be had.
    async fn read_with_datagrams(&self, id: u64, halves: &Arc<Halves>, media: &mut MediaRx, reset: &mut tokio::sync::watch::Receiver<Option<u32>>) -> Done {
        let mut buf = vec![0u8; 64 * 1024];
        let mut out = Vec::new();
        loop {
            {
                let mut tap = halves.tap.lock().unwrap();
                if let Some(tap) = tap.as_mut() {
                    if !out.is_empty() {
                        // (what was read before it was tapped)
                        tap.take(&std::mem::take(&mut out), self);
                    }
                    while let Some((kind, body)) = media.media.ready.pop_front() {
                        tap.whole(kind, &body, self);
                    }
                    if !tap.out.is_empty() {
                        return Ok(Answer::bytes(json!({}), std::mem::take(&mut tap.out)));
                    }
                } else {
                    if media.media.at_boundary() {
                        media.media.drain_into(&mut out);
                    }
                    if !out.is_empty() {
                        return Ok(Answer::bytes(json!({}), out));
                    }
                }
            }
            if media.media.take_keyframe(tokio::time::Instant::now()) {
                let halves = halves.clone();
                tokio::spawn(async move {
                    if let Some(send) = halves.send.lock().await.as_mut() {
                        if send.write_all(&KEYFRAME_FRAME).await.is_ok() {
                            halves.note_client_written(&KEYFRAME_FRAME);
                        }
                    }
                });
                tally("dgram.keyframe");
            }
            let mut recv = halves.recv.lock().await;
            let Some(recv) = recv.as_mut() else { return Ok(Answer::json(json!({ "end": true }))) };
            let deadline = media.deadline();
            tokio::select! {
                read = recv.read(&mut buf) => match read.map_err(err)? {
                    Some(n) => {
                        let chunk = &buf[..n];
                        let boundary = media.media.stream(chunk, tokio::time::Instant::now());
                        let mut tap = halves.tap.lock().unwrap();
                        match (tap.as_mut(), boundary) {
                            (Some(tap), _) => tap.take(chunk, self),
                            (None, Some(b)) => {
                                out.extend_from_slice(&chunk[..b]);
                                media.media.drain_into(&mut out);
                                out.extend_from_slice(&chunk[b..]);
                            }
                            (None, None) => out.extend_from_slice(chunk),
                        }
                    }
                    None => {
                        // what is left (a frame cut short) the core's, which says so
                        let left = {
                            let mut tap = halves.tap.lock().unwrap();
                            match tap.as_mut() {
                                Some(tap) => {
                                    let mut left = std::mem::take(&mut tap.out);
                                    left.append(&mut tap.pending);
                                    left
                                }
                                None => std::mem::take(&mut out),
                            }
                        };
                        if !left.is_empty() {
                            return Ok(Answer::bytes(json!({}), left));
                        }
                        halves.ended.store(true, Ordering::Relaxed);
                        self.istream_done(id, halves);
                        return Ok(Answer::json(json!({ "end": true })));
                    }
                },
                d = media.next() => media.take_waiting(d, tokio::time::Instant::now()),
                _ = crate::screen_dgram::until(deadline) => media.tick(tokio::time::Instant::now()),
                _ = reset.changed() => {
                    if !out.is_empty() {
                        return Ok(Answer::bytes(json!({}), out));
                    }
                    return Ok(Answer::json(json!({ "end": true })));
                }
            }
        }
    }

    pub(crate) async fn run_istream(self: &Arc<Self>, op: &str, a: &Value, bytes: Option<Vec<u8>>) -> Done {
        match op {
            "istream.tap" => {
                // A remote screen's view (`call` the app's): its frames read here from now on, beginning with `bytes`
                // (what the core read past the stream's reply); false where nothing says to the app from here.
                let id = id_of(a)?;
                let Handle::IStream(halves) = self.handle(id)? else {
                    return Err("not a stream".into());
                };
                let call = a.get("call").and_then(Value::as_u64).ok_or("no call")?;
                if self.say.lock().unwrap().is_none() {
                    return Ok(Answer::json(json!({ "tapped": false })));
                }
                // `cursor`: the page takes the pointer alone (ScreenTap `cursor_updates`), said to it from here
                let cursor = a.get("cursor").and_then(Value::as_bool) == Some(true);
                let mut tap = ScreenTap::new(call, cursor);
                tap.take(&bytes.unwrap_or_default(), &**self);
                self.install_tap(id, &halves, tap);
                tally("tap.views");
                Ok(Answer::json(json!({ "tapped": true, "cursor": cursor })))
            }
            // A remote screen's view this end sends (a station's): its video and audio frames sent from now on as
            // datagrams on its connection under `token` (screen_dgram.rs). False where the connection's datagrams will not
            // do (none, too small): its frames go on the stream as before.
            "istream.mediaDatagrams" => {
                let Handle::IStream(halves) = self.handle(id_of(a)?)? else { return Err("not a stream".into()) };
                let token = a.get("token").and_then(Value::as_u64).filter(|t| *t > 0 && *t <= u32::MAX as u64).ok_or("token: a u32, not 0")? as u32;
                let Handle::Conn(conn) = self.handle(halves.conn)? else { return Ok(Answer::json(json!(false))) };
                let Some(mut media) = MediaOut::new(conn, token) else { return Ok(Answer::json(json!(false))) };
                if let Some(acks) = media.take_ack_rx() {
                    *halves.ack_in.lock().await = Some(acks);
                    let _ = halves.ack_ready.send(true);
                }
                *halves.media_out.lock().await = Some(media);
                tally("dgram.views.sent");
                Ok(Answer::json(json!(true)))
            }
            // A remote screen's view this end asks for (a device's), before its head goes: what comes as datagrams under
            // `token` on its connection taken from now on, made whole and put among what `istream.read` gives (or what
            // its tap says) as if it came on the stream. False where another view on the connection has that token.
            "istream.receiveMediaDatagrams" => {
                let Handle::IStream(halves) = self.handle(id_of(a)?)? else { return Err("not a stream".into()) };
                let token = a.get("token").and_then(Value::as_u64).filter(|t| *t > 0 && *t <= u32::MAX as u64).ok_or("token: a u32, not 0")? as u32;
                let Handle::Conn(conn) = self.handle(halves.conn)? else { return Ok(Answer::json(json!(false))) };
                let slot = {
                    let mut demuxes = self.demuxes.lock().unwrap();
                    // (those of connections no view takes datagrams of any more let go)
                    demuxes.retain(|_, slot| slot.lock().unwrap().strong_count() > 0);
                    demuxes.entry(halves.conn).or_default().clone()
                };
                let Some((route, rx)) = crate::screen_dgram::route(&slot, &conn, token) else { return Ok(Answer::json(json!(false))) };
                let peer_capable = Arc::new(AtomicBool::new(false));
                let peer_pointer_cap = Arc::new(AtomicBool::new(false));
                let mut media = MediaIn::new(token, true);
                media.set_peer_ack_cap(peer_capable.clone());
                media.set_peer_pointer_cap(peer_pointer_cap.clone());
                *halves.ack_dgram.lock().unwrap() = Some(AckTarget::new(conn, token, peer_capable, peer_pointer_cap));
                *halves.media_in.lock().await = Some(MediaRx { media, rx, rx_done: false, _route: route });
                tally("dgram.views.received");
                Ok(Answer::json(json!(true)))
            }
            "istream.read" => {
                let id = id_of(a)?;
                let Handle::IStream(halves) = self.handle(id)? else { return Err("not a stream".into()) };
                let mut reset = halves.reset.subscribe();
                if reset.borrow().is_some() {
                    return Ok(Answer::json(json!({ "end": true })));
                }
                // its frames coming as datagrams too
                {
                    let mut media = halves.media_in.lock().await;
                    if let Some(media) = media.as_mut() {
                        return self.read_with_datagrams(id, &halves, media, &mut reset).await;
                    }
                }
                // tapped: read on here, saying what is the app's, until something is the core's (or the end)
                if halves.tap.lock().unwrap().is_some() {
                    let mut buf = vec![0u8; 64 * 1024];
                    loop {
                        {
                            let mut tap = halves.tap.lock().unwrap();
                            let tap = tap.as_mut().unwrap();
                            if !tap.out.is_empty() {
                                return Ok(Answer::bytes(json!({}), std::mem::take(&mut tap.out)));
                            }
                        }
                        let read = {
                            let mut recv = halves.recv.lock().await;
                            let Some(recv) = recv.as_mut() else { return Ok(Answer::json(json!({ "end": true }))) };
                            tokio::select! {
                                read = recv.read(&mut buf) => read.map_err(err)?,
                                _ = reset.changed() => None,
                            }
                        };
                        match read {
                            Some(n) => {
                                let mut tap = halves.tap.lock().unwrap();
                                tap.as_mut().unwrap().take(&buf[..n], &**self);
                            }
                            None => {
                                // what is left (a frame cut short) the core's, which says so
                                let left = {
                                    let mut tap = halves.tap.lock().unwrap();
                                    let tap = tap.as_mut().unwrap();
                                    let mut left = std::mem::take(&mut tap.out);
                                    left.append(&mut tap.pending);
                                    left
                                };
                                if !left.is_empty() {
                                    return Ok(Answer::bytes(json!({}), left));
                                }
                                halves.ended.store(true, Ordering::Relaxed);
                                self.istream_done(id, &halves);
                                return Ok(Answer::json(json!({ "end": true })));
                            }
                        }
                    }
                }
                // station-side stream with mediaDatagrams: inject datagram ACKs at frame boundaries
                {
                    let mut acks = halves.ack_in.lock().await;
                    if let Some(acks) = acks.as_mut() {
                        let mut buf = vec![0u8; 64 * 1024];
                        let mut out = Vec::new();
                        loop {
                            if acks.at_boundary() {
                                acks.drain_into(&mut out);
                            }
                            if !out.is_empty() {
                                return Ok(Answer::bytes(json!({}), out));
                            }
                            let mut recv = halves.recv.lock().await;
                            let Some(recv) = recv.as_mut() else { return Ok(Answer::json(json!({ "end": true }))) };
                            tokio::select! {
                                read = recv.read(&mut buf) => match read.map_err(err)? {
                                    Some(n) => {
                                        let chunk = &buf[..n];
                                        match acks.stream(chunk) {
                                            Some(b) => {
                                                out.extend_from_slice(&chunk[..b]);
                                                acks.drain_into(&mut out);
                                                out.extend_from_slice(&chunk[b..]);
                                            }
                                            None => out.extend_from_slice(chunk),
                                        }
                                    }
                                    None => {
                                        acks.on_stream_close();
                                        if !out.is_empty() {
                                            return Ok(Answer::bytes(json!({}), out));
                                        }
                                        halves.ended.store(true, Ordering::Relaxed);
                                        self.istream_done(id, &halves);
                                        return Ok(Answer::json(json!({ "end": true })));
                                    }
                                },
                                d = acks.next() => acks.take_waiting(d),
                                _ = reset.changed() => {
                                    if !out.is_empty() {
                                        return Ok(Answer::bytes(json!({}), out));
                                    }
                                    return Ok(Answer::json(json!({ "end": true })));
                                }
                            }
                        }
                    }
                }
                let mut buf = vec![0u8; 64 * 1024];
                let read = {
                    let mut recv = halves.recv.lock().await;
                    let Some(recv) = recv.as_mut() else { return Ok(Answer::json(json!({ "end": true }))) };
                    tokio::select! {
                        read = recv.read(&mut buf) => read.map_err(err)?,
                        _ = reset.changed() => None,
                    }
                };
                match read {
                    Some(n) => {
                        buf.truncate(n);
                        Ok(Answer::bytes(json!({}), buf))
                    }
                    None => {
                        halves.ended.store(true, Ordering::Relaxed);
                        self.istream_done(id, &halves);
                        Ok(Answer::json(json!({ "end": true })))
                    }
                }
            }
            "istream.write" => {
                let Handle::IStream(halves) = self.handle(id_of(a)?)? else { return Err("not a stream".into()) };
                let mut reset = halves.reset.subscribe();
                if reset.borrow().is_some() {
                    return Err("stream reset".into());
                }
                // Declared before `send` so Rust's reverse drop order releases `halves.send` before releasing
                // `_ticket` (after `write_out` calls `note_client_written`), with zero leak on cancel/reset/error.
                let _ticket = halves.send_order.take();
                if !_ticket.wait_turn(&mut reset).await {
                    return Err("stream reset".into());
                }
                let mut send = tokio::select! {
                    biased;
                    _ = reset.wait_for(Option::is_some) => return Err("stream reset".into()),
                    guard = halves.send.lock() => guard,
                };
                if reset.borrow().is_some() {
                    return Err("stream reset".into());
                }
                let data = bytes.unwrap_or_default();
                let Some(s) = send.as_mut() else { return Err("no sending half".into()) };
                tokio::select! {
                    biased;
                    _ = reset.wait_for(Option::is_some) => return Err("stream reset".into()),
                    res = halves.write_out(s, &data) => res?,
                }
                Ok(Answer::json(json!({})))
            }
            "istream.finish" => {
                let id = id_of(a)?;
                let Handle::IStream(halves) = self.handle(id)? else { return Err("not a stream".into()) };
                if let Some(send) = halves.send.lock().await.as_mut() {
                    send.finish().map_err(err)?;
                }
                halves.finished.store(true, Ordering::Relaxed);
                // A stream one way (a measurement) is let go once `stopped` answers; one both ways once read to its end.
                // (Let go here, a measurement's `stopped` found no stream and every relay measured on Android came to
                // nothing, 2026-10-05.)
                if halves.has_recv {
                    self.istream_done(id, &halves);
                }
                Ok(Answer::json(json!({})))
            }
            "istream.stopped" => {
                let id = id_of(a)?;
                let Handle::IStream(halves) = self.handle(id)? else { return Err("not a stream".into()) };
                // Taken under the lock and awaited without it, so writes go on meanwhile.
                let stopped = match halves.send.lock().await.as_mut() {
                    Some(send) => send.stopped(),
                    None => return Ok(Answer::json(json!({ "code": null }))),
                };
                let code = stopped.await;
                if !halves.has_recv && halves.finished.load(Ordering::Relaxed) {
                    self.handles.lock().unwrap().remove_stream(id, &halves);
                }
                let code = code.map_err(err)?;
                Ok(Answer::json(json!({ "code": code.map(|c| c.into_inner()) })))
            }
            "istream.reset" => {
                let id = id_of(a)?;
                let code = a.get("code").and_then(Value::as_u64).unwrap_or(0) as u32;
                if let Some(Handle::IStream(halves)) = self.drop_handle(id) {
                    halves.reset.send_replace(Some(code));
                    if let Some(send) = halves.send.lock().await.as_mut() {
                        let _ = send.reset(code.into());
                    }
                    if let Some(recv) = halves.recv.lock().await.as_mut() {
                        let _ = recv.stop(code.into());
                    }
                }
                Ok(Answer::json(json!({})))
            }
            // A stream carried whole into a socket (`to`, taken), both ways, here: what comes on it written to the socket
            // in frames (PIPE_END its end, PIPE_FAILED what failed it), and the frames the socket sends written on it, its
            // PIPE_END finishing it; the socket ending without one resets it. What the station's Node reads and writes of
            // a stream the front keeps for it (station/mb's front), none of it through the front's program. Answered once
            // both ways are done; `istream.stopped` and `istream.reset` are asked of the stream meanwhile as before.
            "istream.pipe" => {
                let id = id_of(a)?;
                let Handle::IStream(halves) = self.handle(id)? else { return Err("not a stream".into()) };
                let to = a.get("to").and_then(Value::as_u64).ok_or("missing to")?;
                let Some(Handle::Tcp { read, write, .. }) = self.drop_handle(to) else { return Err("not a socket".into()) };
                self.pipe(id, halves, read, write).await;
                Ok(Answer::json(json!({})))
            }
            // A stream given to the Unix socket at `path`: a connection to it, `bytes` written first (what tells the
            // other side which stream it is), then the stream carried into it as `istream.pipe` carries it.
            "istream.hand" => {
                let id = id_of(a)?;
                let Handle::IStream(halves) = self.handle(id)? else { return Err("not a stream".into()) };
                self.hand(id, halves, str_of(a, "path")?, &bytes.unwrap_or_default()).await?;
                Ok(Answer::json(json!({})))
            }
            // Each stream the other end of a connection opens, given as it comes to the Unix socket at `path` as
            // `istream.hand` gives one, its head the connection's id and the stream's (8 bytes each, big-endian), a 2
            // and the stream's index on the connection (QUIC's, 8 bytes): each is handed by a task of its own, so their
            // sockets come to the other side in any order, which puts them back in the order they were opened by it
            // (a device's credential stream is its first; 2026-11-13, its requests came first and were refused as
            // one). A 0 there and no index: a front from before. Kept as a stream here meanwhile
            // (`istream.stopped`, `istream.reset`). Answered once the connection is gone.
            // What station/mb's front gives its Node, with no step of the program's for each stream.
            //
            // With `front` (Unix sockets' paths, each taking the next in turn) and `routes` ("GET /admin/api/chats", …),
            // either updated live for all open connections via `conn.routes` (keyed by `path`) or passed inline on
            // `conn.hand` by older fronts: a stream past the first whose head line (its first, read here) asks one of
            // those, by its method and its path without the query, goes there instead, with what was read of it, and
            // `path` is told its index went elsewhere (its head the ids, a 3 and the index): what the front answers
            // itself. A route's segment `*` is any one segment. When `ack` is true, the header uses `HEAD_KIND_ROUTED_ACK`
            // (kind 4, without `PIPE_END`) and waits up to `ackTimeoutMs` (default 1500 ms) for the worker's 4-byte
            // `PIPE_ACK` before sending `skip` and piping; closing pre-`PIPE_END` ensures zero duplicate execution. A
            // worker that refuses connect or misses `PIPE_ACK` is cooled down for `cooldownMs` (default 5000 ms) and
            // passed over for the next in turn; none taking it, the stream goes to `path` as any other does, with what
            // was read of it, and Node answers it (`path` told nothing went elsewhere): a request is not reset for a
            // program between two runs or wedged before `accept`. Note: `PIPE_ACK` proves `accept` + header read; a
            // worker that stalls *after* returning `PIPE_ACK` holds that committed stream until the liveness watchdog
            // terminates it.
            "conn.routes" => Ok(Answer::json(self.update_routes(&a)?)),
            "conn.hand" => {
                let on = id_of(a)?;
                let path = str_of(a, "path")?.to_string();
                let inline_snap = RouteSnapshot::from_json(&a);
                let inline_table = if !inline_snap.fronts.is_empty() && !inline_snap.routes.is_empty() {
                    Some(Arc::new(RoutedTable::new(inline_snap)))
                } else {
                    None
                };
                let mut turn = 0usize;
                let Handle::Conn(conn) = self.handle(on)? else { return Ok(Answer::json(json!({}))) };
                let conn_alpn = Arc::new(hex::encode(conn.alpn()));
                while let Ok((send, recv)) = conn.accept_bi().await {
                    let index = recv.id().index();
                    let halves = Arc::new(Halves {
                        conn: on,
                        ended: false.into(),
                        finished: false.into(),
                        send: tokio::sync::Mutex::new(Some(send)),
                        recv: tokio::sync::Mutex::new(Some(recv)),
                        has_recv: true,
                        reset: tokio::sync::watch::channel(None).0,
                        tap: Mutex::default(),
                        media_out: Default::default(),
                        media_in: Default::default(),
                        ack_dgram: Mutex::default(),
                        ack_in: Default::default(),
                        ack_ready: tokio::sync::watch::channel(false).0,
                        send_order: Arc::default(),
                    });
                    // (kept only while its connection is, checked under the lock that lets its streams go: one gone
                    // meanwhile has its stream refused and nothing more handed)
                    let Some(id) = self.keep_stream_of(on, halves.clone()) else {
                        if let Some(mut send) = halves.send.lock().await.take() {
                            let _ = send.reset(0u32.into());
                        }
                        if let Some(mut recv) = halves.recv.lock().await.take() {
                            let _ = recv.stop(0u32.into());
                        }
                        break;
                    };
                    let mut head = on.to_be_bytes().to_vec();
                    head.extend(id.to_be_bytes());
                    head.push(HEAD_KIND_STREAM);
                    head.extend(index.to_be_bytes());
                    let start = turn;
                    turn = turn.wrapping_add(1);
                    let (inner, conn, path, conn_alpn, inline_table) = (self.clone(), conn.clone(), path.clone(), conn_alpn.clone(), inline_table.clone());
                    tokio::spawn(async move {
                        /// Where a stream goes, found before it is carried.
                        enum Found {
                            Carry(SocketRead, SocketWrite),
                            IndexLost,
                            NotGiven(String),
                        }
                        // Given up as soon as the stream is reset (`istream.reset`, its connection let go): a wait here
                        // (its head line never coming) held its connection, and its reader, till the connection ended.
                        let mut reset = halves.reset.subscribe();
                        // Whether Node may have been told of it (its index skipped, or the stream itself begun).
                        let node_touched = std::sync::atomic::AtomicBool::new(false);
                        let finding = async {
                            let mut head = head;
                            let active_table = inner.resolve_route_table(&path, &conn_alpn, inline_table);
                            if index > 0
                                && let Some(table) = active_table
                            {
                                let (snap, candidates) = table.pick_candidates(start, Instant::now());
                                if !candidates.is_empty() && !snap.routes.is_empty() {
                                    let read = read_head_line(&halves).await;
                                    let routed = route_of(&read).is_some_and(|r| snap.routes.iter().any(|p| route_matches(p, &r)));
                                    // (as the frame `pipe` would have carried it: its length first; the same to a program or Node)
                                    if !read.is_empty() {
                                        head.extend((read.len() as u32).to_be_bytes());
                                        head.extend(read);
                                    }
                                    if routed {
                                        head[16] = if snap.ack { HEAD_KIND_ROUTED_ACK } else { HEAD_KIND_STREAM };
                                        let ack_timeout = Duration::from_millis(snap.ack_timeout_ms);
                                        for front in &candidates {
                                            let opened = if snap.ack {
                                                open_unix_routed_ack(front, &head, PIPE_ACK, ack_timeout).await
                                            } else {
                                                open_unix_routed(front, &head).await
                                            };
                                            match opened {
                                                Ok((read, write)) => {
                                                    table.mark_ok(front);
                                                    // Node told the index went elsewhere only once it has: else it waits for it.
                                                    let skip = skip_head(on, id, index);
                                                    node_touched.store(true, Ordering::Relaxed);
                                                    if let Err(e) = tell_unix(&path, &skip).await {
                                                        crate::log::info(&format!("mesh: a stream's index not told: {e}"));
                                                        return Found::IndexLost;
                                                    }
                                                    return Found::Carry(read, write);
                                                }
                                                Err(e) => {
                                                    table.mark_failed(front, Instant::now());
                                                    crate::log::info(&format!("mesh: a routed stream not taken at {front} ({e}); the next"));
                                                }
                                            }
                                        }
                                        head[16] = HEAD_KIND_STREAM;
                                        crate::log::info("mesh: no program took a routed stream; Node answers it");
                                    }
                                }
                            }
                            node_touched.store(true, Ordering::Relaxed);
                            match open_unix(&path, &head).await {
                                Ok((read, write)) => Found::Carry(read, write),
                                Err(e) => Found::NotGiven(e),
                            }
                        };
                        enum FindOutcome {
                            Reset,
                            ConnClosed,
                            Done(Found),
                        }
                        let outcome = tokio::select! {
                            biased;
                            _ = reset.wait_for(Option::is_some) => FindOutcome::Reset,
                            _ = conn.closed() => FindOutcome::ConnClosed,
                            found = finding => FindOutcome::Done(found),
                        };
                        match outcome {
                            FindOutcome::ConnClosed => {
                                inner.reset_stream(id, &halves).await;
                            }
                            // Let go by whoever reset it: its halves stopped here too, with its code. Node, which takes a
                            // connection's streams in order, is told to pass over one it never had, or, where it may
                            // have been told of it already (or it is the first, which cannot be passed over), the
                            // connection is closed: neither waits for it then.
                            FindOutcome::Reset => {
                                let code = reset.borrow().unwrap_or(0);
                                if let Some(send) = halves.send.lock().await.as_mut() {
                                    let _ = send.reset(code.into());
                                }
                                if let Some(recv) = halves.recv.lock().await.as_mut() {
                                    let _ = recv.stop(code.into());
                                }
                                if matches!(inner.handle(on), Ok(Handle::Conn(_))) {
                                    if node_touched.load(Ordering::Relaxed) || index == 0 {
                                        conn.close(0u32.into(), b"stream reset before it was handed");
                                    } else {
                                        tokio::select! {
                                            _ = conn.closed() => {}
                                            _ = skip_or_close(&conn, &path, on, id, index) => {}
                                        }
                                    }
                                }
                            }
                            FindOutcome::Done(Found::Carry(read, write)) => inner.pipe(id, halves, read, write).await,
                            FindOutcome::Done(Found::IndexLost) => {
                                conn.close(0u32.into(), b"stream index lost");
                                inner.reset_stream(id, &halves).await;
                            }
                            FindOutcome::Done(Found::NotGiven(e)) => {
                                inner.reset_stream(id, &halves).await;
                                crate::log::info(&format!("mesh: a stream not given: {e}"));
                                tokio::select! {
                                    biased;
                                    _ = conn.closed() => {}
                                    _ = skip_or_close(&conn, &path, on, id, index) => {}
                                }
                            }
                        }
                    });
                }
                Ok(Answer::json(json!({})))
            }
            other => Err(format!("no operation {other}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::screen_tap::ScreenTap;
    use iroh::endpoint::presets::Minimal;
    use iroh::{Endpoint, RelayMode};

    /// The core's own (screens.ts `checkInput`, then screen-frames.ts `inputFrame`'s JSON.stringify), as node wrote them.
    const THE_CORES: &[(&str, &str)] = &[
            (r#"{"t":"pointer","kind":"move","x":0.5123456789,"y":1.5,"buttons":1.9,"dx":3,"dy":-2.25,"relative":true}"#, r#"{"t":"pointer","kind":"move","x":0.5123456789,"y":1,"buttons":1,"dx":3,"dy":-2.25,"relative":true}"#),
            (r#"{"t":"pointer","kind":"move","x":0.1,"y":0.2,"buttons":0,"dx":20000,"dy":-1e-7}"#, r#"{"t":"pointer","kind":"move","x":0.1,"y":0.2,"buttons":0,"dx":10000,"dy":-1e-7}"#),
            (r#"{"t":"pointer","kind":"move","x":0.1,"y":0.2,"buttons":33,"relative":true}"#, r#"{"t":"pointer","kind":"move","x":0.1,"y":0.2,"buttons":1}"#),
            (r#"{"t":"pointer","kind":"down","x":-1,"y":0.3333333333333333,"buttons":1,"relative":true,"extra":5}"#, r#"{"t":"pointer","kind":"down","x":0,"y":0.3333333333333333,"buttons":1,"relative":true}"#),
            (r#"{"t":"wheel","x":0.25,"y":0.75,"dx":0,"dy":-120.5}"#, r#"{"t":"wheel","x":0.25,"y":0.75,"dx":0,"dy":-120.5}"#),
            (r#"{"t":"key","kind":"down","key":"w","mods":17}"#, r#"{"t":"key","kind":"down","key":"w","code":"","mods":1}"#),
            (r#"{"t":"key","kind":"up","key":"Enter","code":"Enter \"\\\u0001","mods":2}"#, r#"{"t":"key","kind":"up","key":"Enter","code":"Enter \"\\\u0001","mods":2}"#),
            (r#"{"t":"gamepad","index":1,"buttons":131073,"lx":-2,"ly":0.5,"rx":0.123,"ry":1,"lt":0.75,"rt":-1}"#, r#"{"t":"gamepad","index":1,"connected":true,"buttons":1,"lx":-1,"ly":0.5,"rx":0.123,"ry":1,"lt":0.75,"rt":0}"#),
            (r#"{"t":"gamepad","index":3,"connected":false}"#, r#"{"t":"gamepad","index":3,"connected":false,"buttons":0,"lx":0,"ly":0,"rx":0,"ry":0,"lt":0,"rt":0}"#)
    ];

    #[test]
    fn an_input_sent_straight_is_the_frame_the_core_would_have_sent() {
        for (asked, core) in THE_CORES {
            let checked = checked_input(&serde_json::from_str(asked).unwrap()).unwrap();
            let f = input_frame(&checked);
            assert_eq!(f[0], 16);
            assert_eq!(u32::from_be_bytes(f[1..5].try_into().unwrap()) as usize, f.len() - 5);
            assert_eq!(std::str::from_utf8(&f[5..]).unwrap(), *core, "{asked}");
        }
        // the core's alone: any other kind, one it refuses with its words
        for other in [r#"{"t":"text","text":"a"}"#, r#"{"t":"window"}"#, r#"{"t":"fill","host":"a","password":"p"}"#, r#"{"t":"key","kind":"down","key":""}"#, r#"{"t":"pointer","kind":"drag","x":0,"y":0}"#, r#"{"t":"wheel","x":0,"y":0}"#, r#"{"t":"gamepad","index":4}"#, "[1]", "7"] {
            assert_eq!(checked_input(&serde_json::from_str(other).unwrap()), None, "{other}");
        }
    }

    #[test]
    fn a_move_waiting_is_taken_over_by_the_next_and_nothing_else_is() {
        let ev = |s: &str| checked_input(&serde_json::from_str(s).unwrap()).unwrap();
        let mut last = ev(r#"{"t":"pointer","kind":"move","x":0.1,"y":0.1,"buttons":0,"dx":1.5,"dy":-2,"relative":true}"#);
        assert!(merged(&mut last, &ev(r#"{"t":"pointer","kind":"move","x":0.2,"y":0.3,"buttons":0,"dx":2.25,"dy":5,"relative":true}"#)));
        assert_eq!(last, ev(r#"{"t":"pointer","kind":"move","x":0.2,"y":0.3,"buttons":0,"dx":3.75,"dy":3,"relative":true}"#), "the distances added, the newest place");
        // another button held, absolute and relative, a press, a key: never
        assert!(!merged(&mut last, &ev(r#"{"t":"pointer","kind":"move","x":0.2,"y":0.3,"buttons":1,"dx":1,"dy":1,"relative":true}"#)));
        assert!(!merged(&mut last, &ev(r#"{"t":"pointer","kind":"move","x":0.2,"y":0.3,"buttons":0}"#)));
        assert!(!merged(&mut last, &ev(r#"{"t":"pointer","kind":"down","x":0.2,"y":0.3,"buttons":1,"relative":true}"#)));
        assert!(!merged(&mut last, &ev(r#"{"t":"key","kind":"down","key":"w","code":"KeyW"}"#)));
        // never past the longest move: sent as two
        assert!(!merged(&mut last, &ev(r#"{"t":"pointer","kind":"move","x":0.2,"y":0.3,"buttons":0,"dx":9999,"dy":0,"relative":true}"#)));
        let mut abs = ev(r#"{"t":"pointer","kind":"move","x":0.1,"y":0.1,"buttons":0}"#);
        assert!(merged(&mut abs, &ev(r#"{"t":"pointer","kind":"move","x":0.4,"y":0.6,"buttons":0}"#)));
        assert_eq!(abs, ev(r#"{"t":"pointer","kind":"move","x":0.4,"y":0.6,"buttons":0}"#));
        let mut key = ev(r#"{"t":"key","kind":"down","key":"w"}"#);
        assert!(!merged(&mut key, &ev(r#"{"t":"key","kind":"down","key":"w"}"#)), "a key repeated is sent each time");
    }

    extern "C" fn no_answers(_: *mut std::ffi::c_void, _: u64, _: *const u8, _: usize, _: *const u8, _: usize, _: *const u8, _: usize, _: u8) {}

    /// A tapped view on a real iroh connection on this machine, its station's end (what the frames come on).
    fn tapped(
        shell: &crate::Shell,
        call: u64,
    ) -> (
        Arc<Halves>,
        iroh::endpoint::RecvStream,
        (Vec<Endpoint>, Connection),
    ) {
        shell.runtime.block_on(async {
            let alpn = b"stillfail/test".to_vec();
            let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
            let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
            let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
            let addr = crate::iroh_ops::endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
            let taking = b.clone();
            let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
            let client = a.connect(addr, &alpn).await.unwrap();
            let station = taken.await.unwrap();
            let (mut send, recv) = client.open_bi().await.unwrap();
            send.write_all(b"{}\n").await.unwrap();
            let (_, mut srecv) = station.accept_bi().await.unwrap();
            let mut line = [0u8; 3];
            srecv.read_exact(&mut line).await.unwrap();
            let (reset, _) = tokio::sync::watch::channel(None);
            let halves = Arc::new(Halves {
                conn: 0,
                send: tokio::sync::Mutex::new(Some(send)),
                recv: tokio::sync::Mutex::new(Some(recv)),
                has_recv: true,
                reset,
                ended: Default::default(),
                finished: Default::default(),
                tap: Mutex::new(Some(ScreenTap::new(call, false))),
                media_out: Default::default(),
                media_in: Default::default(),
                ack_dgram: Mutex::default(),
                ack_in: Default::default(),
                ack_ready: tokio::sync::watch::channel(false).0,
                send_order: Arc::default(),
            });
            shell.inner.handles.lock().unwrap().insert(900 + call, crate::Handle::IStream(halves.clone()));
            (halves, srecv, (vec![a, b], station))
        })
    }

    /// The input frames read off the station's end, `n` of them.
    fn read_inputs(shell: &crate::Shell, recv: &mut iroh::endpoint::RecvStream, n: usize) -> Vec<String> {
        shell.runtime.block_on(async {
            let mut got = Vec::new();
            while got.len() < n {
                let mut head = [0u8; 5];
                recv.read_exact(&mut head).await.unwrap();
                assert_eq!(head[0], 16);
                let mut body = vec![0u8; u32::from_be_bytes(head[1..5].try_into().unwrap()) as usize];
                recv.read_exact(&mut body).await.unwrap();
                got.push(String::from_utf8(body).unwrap());
            }
            got
        })
    }

    #[test]
    fn retapping_keeps_input_order_and_reusing_a_call_never_redirects_a_writer() {
        let dir =
            std::env::temp_dir().join(format!("stillfail-shell-retap-{}", std::process::id()));
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        let (first, mut first_recv, _a) = tapped(&shell, 3);
        let (second, mut second_recv, _b) = tapped(&shell, 4);
        let tap = |id, call| {
            shell
                .runtime
                .block_on(
                    shell
                        .inner
                        .run("istream.tap", json!({"id":id,"call":call}), None),
                )
                .unwrap()
                .json
        };
        let input =
            |call, bytes: &[u8]| assert_eq!(crate::ffi::screen_input(&shell, call, bytes), 1);
        let line = |call| shell.inner.handles.lock().unwrap().existing_input(call);
        assert_eq!(tap(903, 5), json!({"tapped":false}));
        assert_eq!(crate::ffi::screen_ack(&shell, 5, 1., 0), 0);
        assert_eq!(crate::ffi::screen_input(&shell, 3, b"{}"), 0);
        assert!(line(3).is_none());
        extern "C" fn say(
            _: *mut std::ffi::c_void,
            _: *const u8,
            _: usize,
            _: *const u8,
            _: usize,
        ) {
        }
        *shell.inner.say.lock().unwrap() = Some((say, crate::Ctx(std::ptr::null_mut())));
        let held = shell.runtime.block_on(first.send.lock());
        let down = br#"{"t":"key","kind":"down","key":"a"}"#;
        let up = br#"{"t":"key","kind":"up","key":"a"}"#;
        let move_a = br#"{"t":"pointer","kind":"move","x":0.25,"y":0}"#;
        let move_b = br#"{"t":"pointer","kind":"move","x":0.5,"y":0}"#;
        input(3, down);
        let old = line(3).unwrap();
        assert_eq!(tap(903, 3), json!({"tapped":true,"cursor":false}));
        assert!(Arc::ptr_eq(&old, &line(3).unwrap()));
        input(3, move_a);
        tap(903, 5);
        assert!(line(3).is_none() && line(5).is_none());
        input(5, move_b);
        tap(903, 3);
        input(3, up);
        assert!(Arc::ptr_eq(&old, &line(3).unwrap()));
        shell.inner.drop_handle(903);
        tap(904, 3);
        input(3, up);
        assert!(!Arc::ptr_eq(&old, &line(3).unwrap()));
        assert_eq!(
            read_inputs(&shell, &mut second_recv, 1),
            [r#"{"t":"key","kind":"up","key":"a","code":"","mods":0}"#]
        );
        drop(held);
        assert_eq!(
            read_inputs(&shell, &mut first_recv, 4),
            [
                r#"{"t":"key","kind":"down","key":"a","code":"","mods":0}"#,
                r#"{"t":"pointer","kind":"move","x":0.25,"y":0,"buttons":0}"#,
                r#"{"t":"pointer","kind":"move","x":0.5,"y":0,"buttons":0}"#,
                r#"{"t":"key","kind":"up","key":"a","code":"","mods":0}"#,
            ]
        );
        shell
            .runtime
            .block_on(
                shell
                    .inner
                    .run("istream.reset", json!({"id":904,"code":13}), None),
            )
            .unwrap();
        assert_eq!(*second.reset.borrow(), Some(13));
        assert!(line(3).is_none());
        assert_eq!(crate::ffi::screen_input(&shell, 3, down), 0);
    }

    #[test]
    fn a_close_during_the_initial_callback_cannot_republish_or_remove_a_replacement() {
        use std::sync::Barrier;

        extern "C" fn pause(
            ctx: *mut std::ffi::c_void,
            _: *const u8,
            _: usize,
            _: *const u8,
            _: usize,
        ) {
            // SAFETY: the scoped worker joins before this barrier is dropped.
            let barrier = unsafe { &*ctx.cast::<Barrier>() };
            barrier.wait();
            barrier.wait();
        }
        let barrier = Barrier::new(2);
        let dir =
            std::env::temp_dir().join(format!("stillfail-shell-replace-{}", std::process::id()));
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        let inner = &shell.inner;
        let (old, _old_recv, _a) = tapped(&shell, 6);
        let (new, _new_recv, _b) = tapped(&shell, 7);
        *inner.say.lock().unwrap() = Some((
            pause,
            crate::Ctx(std::ptr::from_ref(&barrier).cast_mut().cast()),
        ));
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let args = json!({"id":906,"call":8,"cursor":true});
                shell
                    .runtime
                    .block_on(inner.run("istream.tap", args, Some(vec![7, 0, 0, 0, 0])))
                    .unwrap()
            });
            barrier.wait();
            inner.drop_handle(906);
            let replacement = inner.drop_handle(907).unwrap();
            inner.handles.lock().unwrap().insert(906, replacement);
            barrier.wait();
            assert_eq!(
                worker.join().unwrap().json,
                json!({"tapped":true,"cursor":true})
            );
        });
        *inner.say.lock().unwrap() = None;
        old.ended.store(true, Ordering::Relaxed);
        old.finished.store(true, Ordering::Relaxed);
        inner.istream_done(906, &old);
        shell.runtime.block_on(inner.reset_stream(906, &old));
        assert!(new.reset.borrow().is_none());
        let table = inner.handles.lock().unwrap();
        assert!(table.tapped(6).is_none() && table.tapped(8).is_none());
        assert!(Arc::ptr_eq(&new, &table.tapped(7).unwrap()));
        drop(table);
        // An in-flight read still splits video on its own Arc. The core sees
        // the pending cursor (if any) and the video header without its payload.
        let check_read = |h: &Halves, call: u64, cursor: &[u8]| {
            let mut guard = h.tap.lock().unwrap();
            let tap = guard.as_mut().unwrap();
            assert_eq!(tap.call, call);
            let video = [2, 0, 0, 0, 10, 1, 0, 0, 0, 0, 0, 0, 0, 1, 42];
            tap.take(&video, &**inner);
            let mut header = video[..14].to_vec();
            header[4] = 9;
            assert_eq!(tap.out, [cursor, &header].concat());
        };
        check_read(&old, 8, &[7, 0, 0, 0, 0]);
        assert_eq!(new.tap.lock().unwrap().as_ref().unwrap().call, 7);
        shell
            .runtime
            .block_on(inner.run("stream.close", json!({"id":906}), None))
            .unwrap();
        inner.install_tap(906, &new, ScreenTap::new(9, false));
        check_read(&new, 9, &[]);
        let table = inner.handles.lock().unwrap();
        assert!(table.tapped(7).is_none());
        assert!(table.tapped(9).is_none());
    }

    #[test]
    fn a_stream_registered_during_forget_is_refused_or_released_with_its_connection() {
        let dir =
            std::env::temp_dir().join(format!("stillfail-shell-forget-{}", std::process::id()));
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        let inner = &shell.inner;
        let (h, mut recv, (_endpoints, conn)) = tapped(&shell, 10);
        // A tap with no datagram target still writes exactly the legacy ACK.
        assert_eq!(crate::ffi::screen_ack(&shell, 10, 42.9, 0), 1);
        let mut frame = [0u8; 13];
        shell.runtime.block_on(recv.read_exact(&mut frame)).unwrap();
        assert_eq!(
            frame,
            [
                crate::screen_dgram::FRAME_ACK,
                0,
                0,
                0,
                8,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                42
            ]
        );
        inner.drop_handle(910);
        inner.handles.lock().unwrap().insert(0, Handle::Conn(conn));
        let barrier = std::sync::Barrier::new(2);
        let kept = std::thread::scope(|scope| {
            let insert = scope.spawn(|| {
                barrier.wait();
                inner.keep_stream_of(0, h.clone())
            });
            barrier.wait();
            shell
                .runtime
                .block_on(inner.run("conn.close", json!({"id":0,"forget":true}), None))
                .unwrap();
            insert.join().unwrap()
        });
        assert_eq!(*h.reset.borrow(), kept.map(|_| 0));
        assert!(inner.keep_stream_of(0, h).is_none());
        let table = inner.handles.lock().unwrap();
        assert!(table.tapped(10).is_none());
        assert_eq!(table.len(), 0);
    }

    #[test]
    fn inputs_sent_straight_go_in_order_moves_waiting_taken_over() {
        let dir = std::env::temp_dir().join(format!("stillfail-shell-input-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        let (halves, mut recv, _endpoints) = tapped(&shell, 7);
        let send = |s: &str| crate::ffi::screen_input(&shell, 7, s.as_bytes());
        assert_eq!(send(r#"{"t":"text","text":"a"}"#), 0, "the core's");
        assert_eq!(crate::ffi::screen_input(&shell, 8, br#"{"t":"key","kind":"down","key":"w"}"#), 0, "no view of that call tapped");
        // the stream held (a write under way): what comes meanwhile waits, its moves taken over
        let held = shell.runtime.block_on(halves.send.lock());
        for s in [
            r#"{"t":"key","kind":"down","key":"w","code":"KeyW"}"#,
            r#"{"t":"pointer","kind":"move","x":0.5,"y":0.5,"buttons":0,"dx":1,"dy":1,"relative":true}"#,
            r#"{"t":"pointer","kind":"move","x":0.5,"y":0.5,"buttons":0,"dx":2,"dy":3,"relative":true}"#,
            r#"{"t":"pointer","kind":"move","x":0.5,"y":0.5,"buttons":0,"dx":-1,"dy":0.5,"relative":true}"#,
            r#"{"t":"pointer","kind":"down","x":0.5,"y":0.5,"buttons":1,"relative":true}"#,
            r#"{"t":"pointer","kind":"move","x":0.5,"y":0.5,"buttons":1,"dx":4,"dy":0,"relative":true}"#,
            r#"{"t":"pointer","kind":"up","x":0.5,"y":0.5,"buttons":0,"relative":true}"#,
            r#"{"t":"pointer","kind":"move","x":0.1,"y":0.1,"buttons":0}"#,
            r#"{"t":"pointer","kind":"move","x":0.2,"y":0.3,"buttons":0}"#,
            r#"{"t":"key","kind":"up","key":"w","code":"KeyW"}"#,
            r#"{"t":"gamepad","index":0,"buttons":1,"lx":0.5}"#,
        ] {
            assert_eq!(send(s), 1);
        }
        drop(held);
        let want = [
            r#"{"t":"key","kind":"down","key":"w","code":"KeyW","mods":0}"#,
            r#"{"t":"pointer","kind":"move","x":0.5,"y":0.5,"buttons":0,"dx":2,"dy":4.5,"relative":true}"#,
            r#"{"t":"pointer","kind":"down","x":0.5,"y":0.5,"buttons":1,"relative":true}"#,
            r#"{"t":"pointer","kind":"move","x":0.5,"y":0.5,"buttons":1,"dx":4,"dy":0,"relative":true}"#,
            r#"{"t":"pointer","kind":"up","x":0.5,"y":0.5,"buttons":0,"relative":true}"#,
            r#"{"t":"pointer","kind":"move","x":0.2,"y":0.3,"buttons":0}"#,
            r#"{"t":"key","kind":"up","key":"w","code":"KeyW","mods":0}"#,
            r#"{"t":"gamepad","index":0,"connected":true,"buttons":1,"lx":0.5,"ly":0,"rx":0,"ry":0,"lt":0,"rt":0}"#,
        ];
        assert_eq!(read_inputs(&shell, &mut recv, want.len()), want);
        // a great many at once, from two threads in turn, as fast as they come: each thread's in its order, no move's
        // distance lost
        let line = shell
            .inner
            .handles
            .lock()
            .unwrap()
            .existing_input(7)
            .unwrap();
        std::thread::scope(|s| {
            for who in ["a", "b"] {
                let send = &send;
                s.spawn(move || {
                    for i in 0..1000 {
                        assert_eq!(send(&format!(r#"{{"t":"key","kind":"{}","key":"{who}{i}"}}"#, if i % 2 == 0 { "down" } else { "up" })), 1);
                        assert_eq!(send(r#"{"t":"pointer","kind":"move","x":0.5,"y":0.5,"buttons":0,"dx":1,"dy":-1,"relative":true}"#), 1);
                    }
                });
            }
        });
        let mut keys = Vec::new();
        let (mut dx, mut dy) = (0.0, 0.0);
        let mut read = 0;
        while keys.len() < 2000 || dx < 2000.0 {
            let got = read_inputs(&shell, &mut recv, 1).pop().unwrap();
            read += 1;
            let v: Value = serde_json::from_str(&got).unwrap();
            if v["t"] == "key" {
                keys.push(v["key"].as_str().unwrap().to_string());
            } else {
                dx += v["dx"].as_f64().unwrap();
                dy += v["dy"].as_f64().unwrap();
            }
        }
        assert_eq!((dx, dy), (2000.0, -2000.0), "every move's distance came");
        for who in ["a", "b"] {
            let theirs: Vec<&String> = keys.iter().filter(|k| k.starts_with(who)).collect();
            assert_eq!(theirs, (0..1000).map(|i| format!("{who}{i}")).collect::<Vec<_>>().iter().collect::<Vec<_>>());
        }
        assert!(line.waiting().is_empty());
        eprintln!("4000 inputs sent straight from two threads: {read} frames on the stream ({} moves taken over)", 4000 - read);
        drop(shell);
    }

    /// A socket that takes nothing: every write waits for good (a program that stopped reading), each said as it
    /// begins (`asked`).
    struct TakesNothing(Arc<AtomicBool>);

    impl tokio::io::AsyncWrite for TakesNothing {
        fn poll_write(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>, _: &[u8]) -> std::task::Poll<std::io::Result<usize>> {
            self.0.store(true, Ordering::SeqCst);
            std::task::Poll::Pending
        }
        fn poll_flush(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Pending
        }
        fn poll_shutdown(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Pending
        }
    }

    /// A stream carried into a socket that takes no more (`pipe`'s `down` waiting in a write for good) ends once it is
    /// reset (its connection let go, the endpoint closing): it held the stream, its connection and the endpoint's
    /// sockets for good before.
    #[test]
    fn a_pipe_waiting_on_a_socket_that_takes_nothing_ends_once_reset() {
        let dir = std::env::temp_dir().join(format!("stillfail-shell-stuck-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        let inner = shell.inner.clone();
        shell.runtime.block_on(async move {
            let alpn = b"stillfail/test".to_vec();
            let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
            let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
            let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
            let addr = crate::iroh_ops::endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
            let taking = b.clone();
            let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
            let client = a.connect(addr, &alpn).await.unwrap();
            let station = taken.await.unwrap();
            let (mut csend, _crecv) = client.open_bi().await.unwrap();
            csend.write_all(b"carried").await.unwrap();
            let (ssend, srecv) = station.accept_bi().await.unwrap();
            let halves = Arc::new(Halves {
                conn: 0,
                send: tokio::sync::Mutex::new(Some(ssend)),
                recv: tokio::sync::Mutex::new(Some(srecv)),
                has_recv: true,
                reset: tokio::sync::watch::channel(None).0,
                ended: Default::default(),
                finished: Default::default(),
                tap: Mutex::default(),
                media_out: Default::default(),
                media_in: Default::default(),
                ack_dgram: Mutex::default(),
                ack_in: Default::default(),
                ack_ready: tokio::sync::watch::channel(false).0,
                send_order: Arc::default(),
            });
            let asked = Arc::new(AtomicBool::new(false));
            let write: SocketWrite = Arc::new(tokio::sync::Mutex::new(Box::new(TakesNothing(asked.clone()))));
            // (the socket says nothing either: what it would send waits too)
            let (never, _kept) = tokio::io::duplex(1);
            let read: SocketRead = Arc::new(tokio::sync::Mutex::new(Box::new(never)));
            let piping = {
                let (inner, halves) = (inner.clone(), halves.clone());
                tokio::spawn(async move { inner.pipe(7, halves, read, write).await })
            };
            // `down` waiting in its write of what came
            while !asked.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
            halves.reset.send_replace(Some(0));
            tokio::time::timeout(std::time::Duration::from_secs(10), piping).await.expect("the pipe went on waiting in its write once reset").unwrap();
            drop(halves);
            a.close().await;
            b.close().await;
        });
        drop(shell);
    }

    /// A real iroh stream on this machine, the station's end of it in `Halves` (its handle `id`), and the device's.
    async fn carried(inner: &Arc<Inner>, id: u64) -> (Arc<Halves>, SendStream, RecvStream, Vec<Endpoint>) {
        let alpn = b"stillfail/test".to_vec();
        let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
        let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = crate::iroh_ops::endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
        let taking = b.clone();
        let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
        let client = a.connect(addr, &alpn).await.unwrap();
        let station = taken.await.unwrap();
        let (mut csend, crecv) = client.open_bi().await.unwrap();
        csend.write_all(b"h").await.unwrap();
        let (ssend, mut srecv) = station.accept_bi().await.unwrap();
        let mut h = [0u8; 1];
        srecv.read_exact(&mut h).await.unwrap();
        let halves = Arc::new(Halves {
            conn: 0,
            send: tokio::sync::Mutex::new(Some(ssend)),
            recv: tokio::sync::Mutex::new(Some(srecv)),
            has_recv: true,
            reset: tokio::sync::watch::channel(None).0,
            ended: Default::default(),
            finished: Default::default(),
            tap: Mutex::default(),
            media_out: Default::default(),
            media_in: Default::default(),
            ack_dgram: Mutex::default(),
            ack_in: Default::default(),
            ack_ready: tokio::sync::watch::channel(false).0,
            send_order: Arc::default(),
        });
        inner.handles.lock().unwrap().insert(id, crate::Handle::IStream(halves.clone()));
        std::mem::forget((client, station));
        (halves, csend, crecv, vec![a, b])
    }

    /// What a stream carries comes whole into its socket, in frames of at most `PIPE_CHUNK`, however it was read off
    /// the stream (several of its chunks gathered into a frame).
    #[test]
    fn a_pipe_carries_a_stream_whole_into_its_socket_in_bounded_frames() {
        let dir = std::env::temp_dir().join(format!("stillfail-shell-whole-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        let inner = shell.inner.clone();
        shell.runtime.block_on(async move {
            let (halves, mut csend, _crecv, eps) = carried(&inner, 41).await;
            let (ours, mut theirs) = tokio::io::duplex(64 * 1024);
            let (ours_read, ours_write) = tokio::io::split(ours);
            let read: SocketRead = Arc::new(tokio::sync::Mutex::new(Box::new(ours_read)));
            let write: SocketWrite = Arc::new(tokio::sync::Mutex::new(Box::new(ours_write)));
            let piping = {
                let (inner, halves) = (inner.clone(), halves.clone());
                tokio::spawn(async move { inner.pipe(41, halves, read, write).await })
            };
            let sent: Vec<u8> = (0..3 * 1024 * 1024 + 17).map(|i| (i * 31 % 251) as u8).collect();
            let sending = {
                let sent = sent.clone();
                tokio::spawn(async move {
                    csend.write_all(&sent).await.unwrap();
                    csend.finish().unwrap();
                    csend
                })
            };
            let mut got = Vec::new();
            loop {
                let mut len = [0u8; 4];
                theirs.read_exact(&mut len).await.unwrap();
                let n = u32::from_be_bytes(len);
                if n == PIPE_END {
                    break;
                }
                assert!(n as usize <= PIPE_CHUNK, "a frame of {n} bytes");
                let at = got.len();
                got.resize(at + n as usize, 0);
                theirs.read_exact(&mut got[at..]).await.unwrap();
            }
            assert!(got == sent, "what came is not what was sent ({} of {} bytes)", got.len(), sent.len());
            let _csend = sending.await.unwrap();
            theirs.write_all(&PIPE_END.to_be_bytes()).await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(10), piping).await.expect("the pipe did not end").unwrap();
            assert!(inner.handles.lock().unwrap().get(&41).is_none(), "the stream's handle kept once both ways ended");
            for ep in eps {
                ep.close().await;
            }
        });
        drop(shell);
    }

    /// A stream whose socket's program let it go (the station's process ended, or closed it) while the other end
    /// neither ends its sending half nor sends more (a device's event stream) is let go: its handle, and with it the
    /// stream's state, went only with its connection before, which a device keeps up for as long as it runs.
    #[test]
    fn a_pipe_whose_socket_is_gone_lets_its_stream_go_though_the_other_end_goes_quiet() {
        let dir = std::env::temp_dir().join(format!("stillfail-shell-gone-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        let inner = shell.inner.clone();
        shell.runtime.block_on(async move {
            let (halves, mut csend, _crecv, eps) = carried(&inner, 42).await;
            let (ours, theirs) = tokio::io::duplex(1024);
            let (ours_read, ours_write) = tokio::io::split(ours);
            let read: SocketRead = Arc::new(tokio::sync::Mutex::new(Box::new(ours_read)));
            let write: SocketWrite = Arc::new(tokio::sync::Mutex::new(Box::new(ours_write)));
            let piping = {
                let (inner, halves) = (inner.clone(), halves.clone());
                tokio::spawn(async move { inner.pipe(42, halves, read, write).await })
            };
            // (the program goes: its socket is closed both ways)
            drop(theirs);
            // (and the device sends nothing more: nothing on the stream tells `down` the socket is gone)
            tokio::time::timeout(std::time::Duration::from_secs(10), piping).await.expect("the pipe went on once its socket was gone").unwrap();
            assert!(inner.handles.lock().unwrap().get(&42).is_none(), "the stream's handle kept after its socket was gone");
            // the device is told to stop sending
            let stopped = tokio::time::timeout(std::time::Duration::from_secs(10), csend.stopped()).await.expect("the device was never told to stop");
            assert!(matches!(stopped, Ok(Some(_))), "{stopped:?}");
            for ep in eps {
                ep.close().await;
            }
        });
        drop(shell);
    }

    #[test]
    fn screen_ack_wait_uses_datagram_fast_path_and_injects_at_frame_boundaries() {
        use crate::screen_dgram::{FRAME_ACK, MediaIn, MediaOut, MediaRx, route};

        let dir = std::env::temp_dir().join(format!("stillfail-shell-ack-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        shell.runtime.block_on(async {
            let alpn = b"stillfail/test".to_vec();
            let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
            let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
            let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
            let addr = crate::iroh_ops::endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
            let taking = b.clone();
            let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
            let client = a.connect(addr, &alpn).await.unwrap();
            let station = taken.await.unwrap();
            let (mut csend, crecv) = client.open_bi().await.unwrap();
            csend.write_all(b"{}\n").await.unwrap();
            let (mut ssend, mut srecv) = station.accept_bi().await.unwrap();
            let mut line = [0u8; 3];
            srecv.read_exact(&mut line).await.unwrap();

            // Station enables mediaDatagrams (creates AckRx) and sends one video frame advertising FLAG_ACK.
            let token = 42u32;
            let mut media_out = MediaOut::new(station.clone(), token).unwrap();
            let mut ack_rx = media_out.take_ack_rx().unwrap();

            // Client enables receiveMediaDatagrams + tap.
            let slot = Mutex::default();
            let (rt, rx) = route(&slot, &client, token).unwrap();
            let peer_capable = Arc::new(AtomicBool::new(false));
            let mut media_in = MediaIn::new(token, true);
            media_in.set_peer_ack_cap(peer_capable.clone());
            let mut media_rx = MediaRx { media: media_in, rx, rx_done: false, _route: rt };

            let halves = Arc::new(Halves {
                conn: 0,
                send: tokio::sync::Mutex::new(Some(csend)),
                recv: tokio::sync::Mutex::new(Some(crecv)),
                has_recv: true,
                reset: tokio::sync::watch::channel(None).0,
                ended: Default::default(),
                finished: Default::default(),
                tap: Mutex::new(Some(ScreenTap::new(99, false))),
                media_out: Default::default(),
                media_in: Default::default(),
                ack_dgram: Mutex::new(Some(AckTarget::new(
                    client.clone(),
                    token,
                    peer_capable.clone(),
                    Arc::new(AtomicBool::new(false)),
                ))),
                ack_in: Default::default(),
                ack_ready: tokio::sync::watch::channel(false).0,
                send_order: Arc::default(),
            });
            shell.inner.handles.lock().unwrap().insert(999, crate::Handle::IStream(halves.clone()));

            // 1. Before any datagram from station arrives, peer_capable is false -> falls back to reliable stream.
            assert!(!peer_capable.load(Ordering::Relaxed));
            assert_eq!(crate::ffi::screen_ack(&shell, 99, 123_456.0, 7_890), 1);
            let mut head = [0u8; 5];
            srecv.read_exact(&mut head).await.unwrap();
            assert_eq!(head[0], FRAME_ACK);
            assert_eq!(u32::from_be_bytes(head[1..5].try_into().unwrap()), 12);
            let mut body = [0u8; 12];
            srecv.read_exact(&mut body).await.unwrap();
            assert_eq!(u64::from_be_bytes(body[0..8].try_into().unwrap()), 123_456);
            assert_eq!(u32::from_be_bytes(body[8..12].try_into().unwrap()), 7_890);

            // 2. Station sends reply line + config + 1 video frame as datagram -> client sees FLAG_ACK.
            media_out.write(&mut ssend, b"{\"status\":200}\n").await.unwrap();
            let cfg = br#"{"codec":"h264","width":1280,"height":720}"#;
            let mut f = vec![1u8];
            f.extend((cfg.len() as u32).to_be_bytes());
            f.extend(cfg);
            let mut vbody = vec![1u8];
            vbody.extend(555_000u64.to_be_bytes());
            vbody.extend(vec![0xAB; 2000]);
            f.push(2);
            f.extend((vbody.len() as u32).to_be_bytes());
            f.extend(vbody);
            media_out.write(&mut ssend, &f).await.unwrap();

            let d = tokio::time::timeout(std::time::Duration::from_secs(5), media_rx.next()).await.unwrap();
            media_rx.take_waiting(d, tokio::time::Instant::now());
            assert!(peer_capable.load(Ordering::Relaxed), "client learned station supports datagram ACKs");

            // 3. Hold halves.send lock (simulating HoL-blocked reliable stream!): datagram ACK still delivers at once!
            let _held = halves.send.lock().await;
            assert_eq!(crate::ffi::screen_ack(&shell, 99, 555_000.0, 14_250), 1);
            let got = tokio::time::timeout(std::time::Duration::from_secs(5), ack_rx.next()).await.unwrap();
            assert_eq!(got, Some(crate::screen_dgram::AckEvent::Ack(555_000, 14_250)));

            // 4. Verify AckRx injects 17-byte KIND.ack at stream frame boundary, never inside a partial stream frame.
            ack_rx.take_waiting(got);
            let mut out = Vec::new();
            let input_frame = input_frame(&checked_input(&json!({"t":"key","kind":"down","key":"a","code":"KeyA","mods":0})).unwrap());
            // Split the stream frame in half: first half starts at boundary so ACK injects before it, not mid-frame.
            let split = 7;
            let b1 = ack_rx.stream(&input_frame[..split]).unwrap();
            assert_eq!(b1, 0);
            out.extend_from_slice(&input_frame[..b1]);
            ack_rx.drain_into(&mut out);
            out.extend_from_slice(&input_frame[b1..split]);
            assert!(!ack_rx.at_boundary());
            // Another ACK arrives mid-frame: must wait until second half finishes!
            ack_rx.take_waiting(Some(crate::screen_dgram::AckEvent::Ack(666_000, 3_500)));
            let b2 = ack_rx.stream(&input_frame[split..]).unwrap();
            assert_eq!(b2, input_frame.len() - split);
            out.extend_from_slice(&input_frame[split..split + b2]);
            ack_rx.drain_into(&mut out);
            assert!(ack_rx.at_boundary());

            // Parse all 3 frames in `out`: [ACK 555_000/14_250, INPUT, ACK 666_000/3_500]
            let mut pos = 0;
            let mut parsed = Vec::new();
            while pos < out.len() {
                let kind = out[pos];
                let len = u32::from_be_bytes(out[pos + 1..pos + 5].try_into().unwrap()) as usize;
                parsed.push((kind, out[pos + 5..pos + 5 + len].to_vec()));
                pos += 5 + len;
            }
            assert_eq!(parsed.len(), 3);
            assert_eq!(parsed[0].0, FRAME_ACK);
            assert_eq!(u64::from_be_bytes(parsed[0].1[0..8].try_into().unwrap()), 555_000);
            assert_eq!(u32::from_be_bytes(parsed[0].1[8..12].try_into().unwrap()), 14_250);
            assert_eq!(parsed[1].0, FRAME_INPUT);
            assert_eq!(parsed[2].0, FRAME_ACK);
            assert_eq!(u64::from_be_bytes(parsed[2].1[0..8].try_into().unwrap()), 666_000);
            assert_eq!(u32::from_be_bytes(parsed[2].1[8..12].try_into().unwrap()), 3_500);
            drop(_held);
            a.close().await;
            b.close().await;
        });
        drop(shell);
    }

    /// A remote screen's 2K view at 60 and at 120 frames a second over a real iroh connection on this machine, its
    /// frames as datagrams (screen_dgram.rs), with none, 1%, 3% and 5% of them lost at random, and 3% lost two in a row:
    /// as it was (one parity shard on a clean link, the connection's counters alone, asleep every 8 shards) and now
    /// (a tenth at least, the receiving end's reports, no sleeping), no loss told to either. Run alone:
    /// `cargo test --release -p stillfail-shell two_k_frames -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn two_k_frames_as_datagrams_through_loss_before_and_now() {
        use crate::screen_dgram::{KEYFRAME_FRAME, MediaIn, MediaOut, MediaRx, route};
        use std::collections::HashMap;
        use tokio::time::{Duration, Instant};

        let dir = std::env::temp_dir().join(format!("stillfail-shell-bench-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        shell.runtime.block_on(async move {
            let alpn = b"stillfail/test".to_vec();
            let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
            let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
            let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
            let addr = crate::iroh_ops::endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
            let taking = b.clone();
            let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
            let client = a.connect(addr, &alpn).await.unwrap();
            let station = taken.await.unwrap();
            let slot = Mutex::default();
            const SECONDS: u64 = 5;
            let mut token = 0u32;
            let mut rows = Vec::new();
            for (fps, p_len) in [(60u64, 35_000usize), (120, 20_000)] {
                for (loss, burst) in [(0.0, 1usize), (0.01, 1), (0.03, 1), (0.05, 1), (0.03, 2)] {
                    for before in [true, false] {
                        token += 1;
                        let frames = fps * SECONDS;
                        let (mut csend, mut crecv) = client.open_bi().await.unwrap();
                        let (route, rx) = route(&slot, &client, token).unwrap();
                        let mut rx = MediaRx { media: MediaIn::new(token, true), rx, rx_done: false, _route: route };
                        csend.write_all(b"{\"screen\":{}}\n").await.unwrap();
                        let (mut ssend, mut srecv) = station.accept_bi().await.unwrap();
                        let sent: Arc<Mutex<HashMap<u64, Instant>>> = Arc::default();
                        let want_key = Arc::new(std::sync::atomic::AtomicBool::new(false));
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
                                media.burst = burst;
                                media.before = before;
                                media.write(&mut ssend, b"{\"status\":200}\n").await.unwrap();
                                let config = br#"{"codec":"h264","width":2560,"height":1440}"#;
                                let mut f = vec![1u8];
                                f.extend((config.len() as u32).to_be_bytes());
                                f.extend(config);
                                media.write(&mut ssend, &f).await.unwrap();
                                let start = Instant::now();
                                let (mut keys, mut parity_at_end) = (0u64, (0u64, 0u64));
                                for i in 0..frames {
                                    tokio::time::sleep_until(start + Duration::from_micros(1_000_000 * i / fps)).await;
                                    let key = i % (2 * fps) == 0 || want_key.swap(false, Ordering::Relaxed);
                                    keys += key as u64;
                                    let len = if key { 140_000 } else { p_len - p_len / 8 + (i as usize * 7919) % (p_len / 4) };
                                    let mut body = vec![key as u8];
                                    body.extend(i.to_be_bytes());
                                    body.extend((0..len).map(|j| (j as u64 * 31 + i) as u8));
                                    let mut f = vec![2u8];
                                    f.extend((body.len() as u32).to_be_bytes());
                                    f.extend(body);
                                    sent.lock().unwrap().insert(i, Instant::now());
                                    media.write(&mut ssend, &f).await.unwrap();
                                    if i == frames / 2 {
                                        parity_at_end = media.shards;
                                    }
                                }
                                ssend.finish().unwrap();
                                let late = (media.shards.0 - parity_at_end.0, media.shards.1 - parity_at_end.1);
                                (media.took, keys, media.shards, late)
                            })
                        };
                        let mut buf = vec![0u8; 64 * 1024];
                        let mut bytes: Vec<u8> = Vec::new();
                        let mut line = false;
                        let mut got: Vec<(u64, bool, Duration)> = Vec::new();
                        let (mut reports, mut said) = (0u64, Vec::new());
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
                            let before_report = rx.media.loss;
                            tokio::select! {
                                read = crecv.read(&mut buf) => match read.unwrap() {
                                    Some(n) => {
                                        let chunk = &buf[..n];
                                        match rx.media.stream(chunk, tokio::time::Instant::now()) {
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
                            if rx.media.loss.shards < before_report.shards {
                                reports += 1;
                                said.push(before_report.missing as f64 / before_report.shards.max(1) as f64);
                            }
                        }
                        let (took, keys, shards, late) = sending.await.unwrap();
                        for w in got.windows(2) {
                            assert!(w[1].1 || w[1].0 == w[0].0 + 1, "frame {} given after {}", w[1].0, w[0].0);
                        }
                        let pct = |v: &mut Vec<f64>, p: f64| {
                            v.sort_by(f64::total_cmp);
                            if v.is_empty() { f64::NAN } else { v[((v.len() - 1) as f64 * p).round() as usize] }
                        };
                        let mut ms: Vec<f64> = got.iter().map(|g| g.2.as_secs_f64() * 1000.0).collect();
                        let mut send_ms: Vec<f64> = took.iter().map(|d| d.as_secs_f64() * 1000.0).collect();
                        let send_mean = send_ms.iter().sum::<f64>() / send_ms.len().max(1) as f64;
                        let c = rx.media.counts;
                        let heard = said.iter().copied().sum::<f64>() / said.len().max(1) as f64;
                        let row = format!(
                            "| {fps} | {} | {} | {}/{} ({:.1}%) | {} | {} | {:.2} | {:.2} | {:.2} | {:.2} | {:.1}% | {:.1}% | {} ({:.2}%) |",
                            if burst > 1 { format!("{:.0}% ×{burst}", loss * 100.0) } else { format!("{:.0}%", loss * 100.0) },
                            if before { "before" } else { "now" },
                            got.len(), frames, got.len() as f64 * 100.0 / frames as f64, c.given_up, keys,
                            pct(&mut ms, 0.5), pct(&mut ms, 0.99), send_mean, pct(&mut send_ms, 0.99),
                            shards.1 as f64 * 100.0 / shards.0.max(1) as f64, late.1 as f64 * 100.0 / late.0.max(1) as f64,
                            reports, heard * 100.0,
                        );
                        eprintln!("{row}");
                        rows.push(row);
                    }
                }
            }
            eprintln!("\n| fps | loss | | frames given | given up | key frames | P50 ms | P99 ms | send mean ms | send P99 ms | parity | parity (2nd half) | reports (loss said) |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|");
            for r in rows {
                eprintln!("{r}");
            }
        });
    }

    #[test]
    fn hover_pointer_dgram_bypasses_blocked_stream_and_preserves_reliable_order() {
        use crate::screen_dgram::{AckEvent, MediaIn, MediaOut, MediaRx, route};

        let dir = std::env::temp_dir().join(format!("stillfail-shell-ptr-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        shell.runtime.block_on(async {
            let alpn = b"stillfail/test".to_vec();
            let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
            let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
            let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
            let addr = crate::iroh_ops::endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
            let taking = b.clone();
            let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
            let client = a.connect(addr, &alpn).await.unwrap();
            let station = taken.await.unwrap();
            let (mut csend, crecv) = client.open_bi().await.unwrap();
            csend.write_all(b"{}\n").await.unwrap();
            let (mut ssend, mut srecv) = station.accept_bi().await.unwrap();
            let mut line = [0u8; 3];
            srecv.read_exact(&mut line).await.unwrap();

            let token = 88u32;
            let mut media_out = MediaOut::new(station.clone(), token).unwrap();
            let mut ack_rx = media_out.take_ack_rx().unwrap();

            let slot = Mutex::default();
            let (rt, rx) = route(&slot, &client, token).unwrap();
            let peer_capable = Arc::new(AtomicBool::new(false));
            let peer_pointer_cap = Arc::new(AtomicBool::new(false));
            let mut media_in = MediaIn::new(token, true);
            media_in.set_peer_ack_cap(peer_capable.clone());
            media_in.set_peer_pointer_cap(peer_pointer_cap.clone());
            let mut media_rx = MediaRx { media: media_in, rx, rx_done: false, _route: rt };

            let halves = Arc::new(Halves {
                conn: 0,
                send: tokio::sync::Mutex::new(Some(csend)),
                recv: tokio::sync::Mutex::new(Some(crecv)),
                has_recv: true,
                reset: tokio::sync::watch::channel(None).0,
                ended: Default::default(),
                finished: Default::default(),
                tap: Mutex::new(Some(ScreenTap::new(101, false))),
                media_out: Default::default(),
                media_in: Default::default(),
                ack_dgram: Mutex::new(Some(AckTarget::new(
                    client.clone(),
                    token,
                    peer_capable.clone(),
                    peer_pointer_cap.clone(),
                ))),
                ack_in: Default::default(),
                ack_ready: tokio::sync::watch::channel(false).0,
                send_order: Arc::default(),
            });
            shell.inner.handles.lock().unwrap().insert(1001, crate::Handle::IStream(halves.clone()));

            // 1. Old station (no KIND_CAPS received yet): hover stays on reliable stream.
            assert!(!peer_pointer_cap.load(Ordering::Acquire));
            assert_eq!(crate::ffi::screen_input(&shell, 101, br#"{"t":"pointer","kind":"move","x":0.25,"y":0.75,"buttons":0}"#), 1);
            let mut head = [0u8; 5];
            srecv.read_exact(&mut head).await.unwrap();
            assert_eq!(head[0], FRAME_INPUT);
            let mut body = vec![0u8; u32::from_be_bytes(head[1..5].try_into().unwrap()) as usize];
            srecv.read_exact(&mut body).await.unwrap();
            let v: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(v["x"], 0.25);
            assert_eq!(v["y"], 0.75);
            // Feed the reliable frame through station's AckRx so station_epoch matches client's reliable_epoch (1).
            let mut first_raw = head.to_vec();
            first_raw.extend_from_slice(&body);
            assert_eq!(ack_rx.stream(&first_raw), Some(first_raw.len()));

            // 2. Station sends first video frame -> emits KIND_CAPS(CAP_POINTER) -> client flips peer_pointer_cap.
            media_out.write(&mut ssend, b"{\"status\":200}\n").await.unwrap();
            let cfg = br#"{"codec":"h264","width":1920,"height":1080}"#;
            let mut f = vec![1u8];
            f.extend((cfg.len() as u32).to_be_bytes());
            f.extend(cfg);
            let mut vbody = vec![1u8];
            vbody.extend(100_000u64.to_be_bytes());
            vbody.extend(vec![0xCD; 2000]);
            f.push(2);
            f.extend((vbody.len() as u32).to_be_bytes());
            f.extend(vbody);
            media_out.write(&mut ssend, &f).await.unwrap();

            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            while !peer_pointer_cap.load(Ordering::Acquire) {
                let d = tokio::time::timeout_at(deadline, media_rx.next()).await.unwrap();
                media_rx.take_waiting(d, tokio::time::Instant::now());
            }
            assert!(peer_pointer_cap.load(Ordering::Acquire));

            // 3. Hold halves.send lock (simulating blocked reliable stream) while sending pure hover move:
            //    KIND_POINTER bypasses the blocked stream and arrives as valid FRAME_INPUT JSON.
            let held = halves.send.lock().await;
            assert_eq!(crate::ffi::screen_input(&shell, 101, br#"{"t":"pointer","kind":"move","x":0.4,"y":0.6,"buttons":0}"#), 1);
            let ev = tokio::time::timeout(std::time::Duration::from_secs(5), ack_rx.next()).await.unwrap();
            assert_eq!(ev, Some(AckEvent::Pointer));
            ack_rx.take_waiting(ev);
            let mut injected = Vec::new();
            ack_rx.drain_into(&mut injected);
            assert_eq!(injected[0], FRAME_INPUT);
            let len = u32::from_be_bytes(injected[1..5].try_into().unwrap()) as usize;
            let parsed: Value = serde_json::from_slice(&injected[5..5 + len]).unwrap();
            assert_eq!(parsed["t"], "pointer");
            assert_eq!(parsed["kind"], "move");
            assert_eq!(parsed["buttons"], 0);
            let rx = parsed["x"].as_f64().unwrap();
            let ry = parsed["y"].as_f64().unwrap();
            assert!((rx - 0.4).abs() <= 1.0 / 65535.0, "rx={rx}");
            assert!((ry - 0.6).abs() <= 1.0 / 65535.0, "ry={ry}");

            // 4. Non-hover events (down, drag move with buttons!=0, relative move, key) stay on reliable stream,
            //    and a hover queued while InputQueue::waiting is non-empty stays ordered behind them!
            assert_eq!(crate::ffi::screen_input(&shell, 101, br#"{"t":"pointer","kind":"down","x":0.5,"y":0.5,"buttons":1}"#), 1);
            assert_eq!(crate::ffi::screen_input(&shell, 101, br#"{"t":"pointer","kind":"move","x":0.6,"y":0.6,"buttons":1}"#), 1);
            assert_eq!(crate::ffi::screen_input(&shell, 101, br#"{"t":"pointer","kind":"up","x":0.6,"y":0.6,"buttons":0}"#), 1);
            assert_eq!(crate::ffi::screen_input(&shell, 101, br#"{"t":"pointer","kind":"move","x":0.7,"y":0.7,"buttons":0}"#), 1);
            drop(held);

            let mut kinds = Vec::new();
            for _ in 0..4 {
                let mut h = [0u8; 5];
                srecv.read_exact(&mut h).await.unwrap();
                assert_eq!(h[0], FRAME_INPUT);
                let mut b = vec![0u8; u32::from_be_bytes(h[1..5].try_into().unwrap()) as usize];
                srecv.read_exact(&mut b).await.unwrap();
                let mut raw = h.to_vec();
                raw.extend_from_slice(&b);
                ack_rx.stream(&raw);
                let ev: Value = serde_json::from_slice(&b).unwrap();
                kinds.push((ev["kind"].as_str().unwrap().to_string(), ev["buttons"].as_i64().unwrap()));
            }
            assert_eq!(
                kinds,
                vec![
                    ("down".to_string(), 1),
                    ("move".to_string(), 1),
                    ("up".to_string(), 0),
                    ("move".to_string(), 0),
                ]
            );

            // 5. Regression: once the drain task has already popped a reliable `down` (`draining == true` while
            //    `waiting.is_empty()`), a subsequent pure hover move MUST queue behind `down` on the reliable stream
            //    rather than overtaking it via `KIND_POINTER`.
            let held2 = halves.send.lock().await;
            assert_eq!(crate::ffi::screen_input(&shell, 101, br#"{"t":"pointer","kind":"down","x":0.3,"y":0.3,"buttons":1}"#), 1);
            let line = shell.inner.handles.lock().unwrap().existing_input(101).unwrap();
            let pop_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
            loop {
                let (draining, empty) = {
                    let q = line.queue.lock().unwrap();
                    (q.draining, q.waiting.is_empty())
                };
                if draining && empty {
                    break;
                }
                assert!(tokio::time::Instant::now() < pop_deadline, "drain task did not pop reliable down in time");
                tokio::task::yield_now().await;
            }
            // Now `draining == true && waiting.is_empty()`: send a pure hover move.
            assert_eq!(crate::ffi::screen_input(&shell, 101, br#"{"t":"pointer","kind":"move","x":0.8,"y":0.2,"buttons":0}"#), 1);
            assert_eq!(line.waiting().len(), 1, "hover move must be queued behind in-flight reliable down");
            // Verify no KIND_POINTER datagram overtook `down`.
            {
                let mut fut = std::pin::pin!(ack_rx.next());
                let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                assert!(std::future::Future::poll(fut.as_mut(), &mut cx).is_pending(), "no KIND_POINTER may overtake in-flight reliable down");
            }
            drop(held2);
            let mut order = Vec::new();
            for _ in 0..2 {
                let mut h = [0u8; 5];
                srecv.read_exact(&mut h).await.unwrap();
                assert_eq!(h[0], FRAME_INPUT);
                let mut b = vec![0u8; u32::from_be_bytes(h[1..5].try_into().unwrap()) as usize];
                srecv.read_exact(&mut b).await.unwrap();
                let mut raw = h.to_vec();
                raw.extend_from_slice(&b);
                ack_rx.stream(&raw);
                let ev: Value = serde_json::from_slice(&b).unwrap();
                order.push((ev["kind"].as_str().unwrap().to_string(), ev["buttons"].as_i64().unwrap()));
            }
            assert_eq!(order, vec![("down".to_string(), 1), ("move".to_string(), 0)]);

            // 6. Retap continuity (Codex P2 #3): retapping the stream discards the old InputLine and creates a new
            //    InputLine, while AckTarget preserves both `reliable_epoch` and `pointer_seq` so post-retap hover
            //    datagrams are immediately accepted without seq reset!
            let drain_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
            while line.queue.lock().unwrap().draining {
                assert!(tokio::time::Instant::now() < drain_deadline);
                tokio::task::yield_now().await;
            }
            shell.inner.install_tap(1001, &halves, ScreenTap::new(202, false));
            assert!(shell.inner.handles.lock().unwrap().existing_input(202).is_none());
            assert_eq!(crate::ffi::screen_input(&shell, 202, br#"{"t":"pointer","kind":"move","x":0.9,"y":0.1,"buttons":0}"#), 1);
            let ev = tokio::time::timeout(std::time::Duration::from_secs(5), ack_rx.next()).await.unwrap();
            assert_eq!(ev, Some(AckEvent::Pointer));
            ack_rx.take_waiting(ev);
            let mut post_retap = Vec::new();
            ack_rx.drain_into(&mut post_retap);
            assert_eq!(post_retap[0], FRAME_INPUT);
            let len = u32::from_be_bytes(post_retap[1..5].try_into().unwrap()) as usize;
            let parsed: Value = serde_json::from_slice(&post_retap[5..5 + len]).unwrap();
            assert!((parsed["x"].as_f64().unwrap() - 0.9).abs() <= 1.0 / 65535.0);
            assert!((parsed["y"].as_f64().unwrap() - 0.1).abs() <= 1.0 / 65535.0);

            // 7. Regression (Codex R2 P1): a pure hover move MUST NOT overtake a generic `istream.write` (e.g. a
            //    native `resolution` `FRAME_INPUT`) that has already entered the shell and is waiting on `halves.send`.
            let held3 = halves.send.lock().await;
            let res_json = br#"{"t":"resolution","width":1920,"height":1080}"#;
            let mut resolution_frame = Vec::with_capacity(5 + res_json.len());
            resolution_frame.push(FRAME_INPUT);
            resolution_frame.extend_from_slice(&(res_json.len() as u32).to_be_bytes());
            resolution_frame.extend_from_slice(res_json);
            assert_eq!(halves.send_order.len(), 0);
            let mut write_fut = std::pin::pin!(shell.inner.run("istream.write", json!({"id": 1001}), Some(resolution_frame.clone())));
            {
                let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                assert!(std::future::Future::poll(write_fut.as_mut(), &mut cx).is_pending());
            }
            assert_eq!(halves.send_order.len(), 1);
            // Send pure hover while `istream.write` is waiting for `halves.send`: must fall back to reliable stream.
            assert_eq!(crate::ffi::screen_input(&shell, 202, br#"{"t":"pointer","kind":"move","x":0.25,"y":0.75,"buttons":0}"#), 1);
            {
                let mut fut = std::pin::pin!(ack_rx.next());
                let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                assert!(std::future::Future::poll(fut.as_mut(), &mut cx).is_pending(), "hover must not bypass queued istream.write");
            }
            drop(held3);
            write_fut.await.unwrap();
            // Station must receive `resolution` FIRST and `hover` SECOND on the reliable stream!
            let mut seq_types = Vec::new();
            for _ in 0..2 {
                let mut h = [0u8; 5];
                srecv.read_exact(&mut h).await.unwrap();
                assert_eq!(h[0], FRAME_INPUT);
                let mut b = vec![0u8; u32::from_be_bytes(h[1..5].try_into().unwrap()) as usize];
                srecv.read_exact(&mut b).await.unwrap();
                let mut raw = h.to_vec();
                raw.extend_from_slice(&b);
                ack_rx.stream(&raw);
                let ev: Value = serde_json::from_slice(&b).unwrap();
                seq_types.push(ev["t"].as_str().unwrap().to_string());
            }
            assert_eq!(seq_types, vec!["resolution".to_string(), "pointer".to_string()]);

            // 8. Regression (Codex R3 P1): exhaust Tokio's cooperative budget so `istream.write(resolution)` pauses
            //    AFTER registering its `SendOrder` ticket and BEFORE entering `halves.send.lock()`. Even with
            //    `halves.send` completely unlocked, `InputLine::drain()` must wait for its ticket turn so the station
            //    never receives `hover` before `resolution`.
            let line2 = shell.inner.handles.lock().unwrap().existing_input(202).unwrap();
            let drain2_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
            while line2.queue.lock().unwrap().draining {
                assert!(tokio::time::Instant::now() < drain2_deadline);
                tokio::task::yield_now().await;
            }
            assert_eq!(halves.send_order.len(), 0);
            let held4 = halves.send.lock().await;
            let mut coop_write_fut = std::pin::pin!(shell.inner.run("istream.write", json!({"id": 1001}), Some(resolution_frame)));
            let dummy = tokio::sync::Mutex::new(());
            std::future::poll_fn(|cx| {
                for _ in 0..256 {
                    let mut g = std::pin::pin!(dummy.lock());
                    if std::future::Future::poll(g.as_mut(), cx).is_pending() {
                        break;
                    }
                }
                assert!(std::future::Future::poll(coop_write_fut.as_mut(), cx).is_pending());
                std::task::Poll::Ready(())
            })
            .await;
            assert_eq!(halves.send_order.len(), 1);
            // Release `held4` BEFORE resuming `coop_write_fut`: `halves.send` is now completely unlocked while
            // `coop_write_fut` has not yet entered `halves.send.lock()`'s wait queue.
            drop(held4);
            assert_eq!(crate::ffi::screen_input(&shell, 202, br#"{"t":"pointer","kind":"move","x":0.15,"y":0.85,"buttons":0}"#), 1);
            // Let `InputLine::drain()` run on the runtime and block on `ticket.wait_turn()`.
            for _ in 0..16 {
                tokio::task::yield_now().await;
            }
            // Verify neither datagram nor reliable stream delivered hover before `coop_write_fut` resumed!
            {
                let mut fut = std::pin::pin!(ack_rx.next());
                let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                assert!(std::future::Future::poll(fut.as_mut(), &mut cx).is_pending(), "hover datagram must not overtake paused istream.write");
            }
            {
                let mut peek = [0u8; 1];
                let mut rfut = std::pin::pin!(srecv.read(&mut peek));
                let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                assert!(std::future::Future::poll(rfut.as_mut(), &mut cx).is_pending(), "InputLine::drain must not overtake paused istream.write");
            }
            // Now resume `coop_write_fut`: station must receive strictly `["resolution", "pointer"]`!
            coop_write_fut.await.unwrap();
            let mut coop_types = Vec::new();
            for _ in 0..2 {
                let mut h = [0u8; 5];
                srecv.read_exact(&mut h).await.unwrap();
                assert_eq!(h[0], FRAME_INPUT);
                let mut b = vec![0u8; u32::from_be_bytes(h[1..5].try_into().unwrap()) as usize];
                srecv.read_exact(&mut b).await.unwrap();
                let mut raw = h.to_vec();
                raw.extend_from_slice(&b);
                ack_rx.stream(&raw);
                let ev: Value = serde_json::from_slice(&b).unwrap();
                coop_types.push(ev["t"].as_str().unwrap().to_string());
            }
            assert_eq!(coop_types, vec!["resolution".to_string(), "pointer".to_string()]);
            let drain3_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
            while line2.queue.lock().unwrap().draining {
                assert!(tokio::time::Instant::now() < drain3_deadline);
                tokio::task::yield_now().await;
            }
            assert_eq!(halves.send_order.len(), 0);

            a.close().await;
            b.close().await;
        });
        drop(shell);
    }

    /// Deterministic `SendOrder` FIFO regressions (zero sleep):
    /// 1. Codex R4 exact counterexample: `resolution(1280)` -> `key` -> `resolution(1920)` stays strictly ordered
    ///    even when `resolution(1920)` races `InputLine::drain()` before `drain()` acquires `halves.send.lock()`.
    /// 2. Cross-`istream.write` move coalescing guard: normal adjacent moves coalesce, but a move after an
    ///    intervening `istream.write` is never merged into a move queued before that `istream.write`.
    /// 3. Cancel-safety (Future drop): dropping a polled `istream.write` future releases its ticket immediately
    ///    without stalling subsequent reliable input or hover datagrams.
    /// 4. Reset while `halves.send` is locked: both `istream.write` and `InputLine` exit promptly and drain every
    ///    ticket and waiting item.
    #[test]
    fn send_order_fifo_prevents_overtake_cross_merge_cancel_and_reset_deadlock() {
        use crate::screen_dgram::{AckEvent, MediaIn, MediaOut, MediaRx, route};
        use iroh::endpoint::{Endpoint, RelayMode, presets::Minimal};

        fn resolution_frame(width: u32) -> Vec<u8> {
            let body = format!("{{\"t\":\"resolution\",\"width\":{width},\"height\":720}}").into_bytes();
            let mut out = Vec::with_capacity(5 + body.len());
            out.push(FRAME_INPUT);
            out.extend_from_slice(&(body.len() as u32).to_be_bytes());
            out.extend_from_slice(&body);
            out
        }

        async fn read_input_frame(srecv: &mut RecvStream) -> Value {
            let mut h = [0u8; 5];
            srecv.read_exact(&mut h).await.unwrap();
            assert_eq!(h[0], FRAME_INPUT);
            let mut b = vec![0u8; u32::from_be_bytes(h[1..5].try_into().unwrap()) as usize];
            srecv.read_exact(&mut b).await.unwrap();
            serde_json::from_slice(&b).unwrap()
        }

        let dir = std::env::temp_dir().join(format!("sf-send-order-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let shell = crate::Shell::start(dir, no_answers, std::ptr::null_mut()).unwrap();
        let inner = shell.inner.clone();
        shell.runtime.block_on(async {
            let alpn = b"stillfail/send-order-test".to_vec();
            let bind = |alpns: Vec<Vec<u8>>| Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(alpns).bind();
            let (a, b) = (bind(vec![]).await.unwrap(), bind(vec![alpn.clone()]).await.unwrap());
            let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
            let addr = crate::iroh_ops::endpoint_addr(&json!({ "id": hex::encode(b.id().as_bytes()), "ips": [format!("127.0.0.1:{port}")] })).unwrap();
            let taking = b.clone();
            let taken = tokio::spawn(async move { taking.accept().await.unwrap().await.unwrap() });
            let client = a.connect(addr, &alpn).await.unwrap();
            let station = taken.await.unwrap();
            let (mut csend, crecv) = client.open_bi().await.unwrap();
            csend.write_all(b"{}\n").await.unwrap();
            let (mut ssend, mut srecv) = station.accept_bi().await.unwrap();
            let mut line_hdr = [0u8; 3];
            srecv.read_exact(&mut line_hdr).await.unwrap();

            let token = 0x5EED_0001u32;
            let mut media_out = MediaOut::new(station.clone(), token).unwrap();
            let mut ack_rx = media_out.take_ack_rx().unwrap();

            let slot = Mutex::default();
            let (rt, rx) = route(&slot, &client, token).unwrap();
            let peer_capable = Arc::new(AtomicBool::new(false));
            let peer_pointer_cap = Arc::new(AtomicBool::new(false));
            let mut media_in = MediaIn::new(token, true);
            media_in.set_peer_ack_cap(peer_capable.clone());
            media_in.set_peer_pointer_cap(peer_pointer_cap.clone());
            let mut media_rx = MediaRx { media: media_in, rx, rx_done: false, _route: rt };

            let halves = Arc::new(Halves {
                conn: 1,
                send: tokio::sync::Mutex::new(Some(csend)),
                recv: tokio::sync::Mutex::new(Some(crecv)),
                has_recv: true,
                reset: tokio::sync::watch::channel(None).0,
                ended: false.into(),
                finished: false.into(),
                tap: Mutex::default(),
                media_out: Default::default(),
                media_in: Default::default(),
                ack_dgram: Mutex::new(Some(AckTarget::new(client.clone(), token, Arc::clone(&peer_capable), Arc::clone(&peer_pointer_cap)))),
                ack_in: Default::default(),
                ack_ready: tokio::sync::watch::channel(false).0,
                send_order: Arc::default(),
            });
            inner.handles.lock().unwrap().insert(2001, Handle::IStream(halves.clone()));
            inner.install_tap(2001, &halves, ScreenTap::new(301, false));

            // Discover CAP_POINTER via first video keyframe.
            media_out.write(&mut ssend, b"{\"status\":200}\n").await.unwrap();
            let cfg = br#"{"codec":"h264","width":1920,"height":1080}"#;
            let mut key_frame = vec![1u8];
            key_frame.extend((cfg.len() as u32).to_be_bytes());
            key_frame.extend(cfg);
            let mut vbody = vec![1u8];
            vbody.extend(100_000u64.to_be_bytes());
            vbody.extend(vec![0xCD; 256]);
            key_frame.push(2);
            key_frame.extend((vbody.len() as u32).to_be_bytes());
            key_frame.extend(vbody);
            media_out.write(&mut ssend, &key_frame).await.unwrap();
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            while !peer_pointer_cap.load(Ordering::Acquire) {
                let d = tokio::time::timeout_at(deadline, media_rx.next()).await.unwrap();
                media_rx.take_waiting(d, tokio::time::Instant::now());
            }

            // 1. Codex R4 exact counterexample: resolution(1280) -> key -> resolution(1920) strict FIFO.
            {
                let held = halves.send.lock().await;
                let mut w1 = std::pin::pin!(inner.run("istream.write", json!({"id": 2001}), Some(resolution_frame(1280))));
                {
                    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                    assert!(std::future::Future::poll(w1.as_mut(), &mut cx).is_pending());
                }
                let manual_line = Arc::new(InputLine::new(&halves));
                {
                    let mut q = manual_line.queue.lock().unwrap();
                    let t_key = halves.send_order.take();
                    q.waiting.push_back((checked_input(&json!({"t":"key","kind":"down","key":"a","code":"KeyA","mods":0})).unwrap(), t_key));
                    q.draining = true;
                }
                let mut drain_fut = std::pin::pin!(manual_line.drain());
                {
                    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                    assert!(std::future::Future::poll(drain_fut.as_mut(), &mut cx).is_pending());
                }
                assert_eq!(halves.send_order.len(), 2);
                drop(held);
                // Finish resolution(1280) first; `drain_fut` is now woken but has NOT acquired `halves.send.lock()`.
                w1.await.unwrap();
                // Race new `istream.write(resolution(1920))` polled FIRST against `drain_fut`: ticket FIFO must keep
                // `key` strictly ahead of `resolution(1920)`.
                let w2 = inner.run("istream.write", json!({"id": 2001}), Some(resolution_frame(1920)));
                let (r2, ()) = tokio::join!(w2, drain_fut);
                r2.unwrap();
                assert_eq!(halves.send_order.len(), 0);
                let f1 = read_input_frame(&mut srecv).await;
                let f2 = read_input_frame(&mut srecv).await;
                let f3 = read_input_frame(&mut srecv).await;
                assert_eq!((f1["t"].as_str(), f1["width"].as_u64()), (Some("resolution"), Some(1280)));
                assert_eq!(f2["t"].as_str(), Some("key"));
                assert_eq!((f3["t"].as_str(), f3["width"].as_u64()), (Some("resolution"), Some(1920)));
            }

            // 2. Cross-`istream.write` move coalescing guard (normal adjacent moves still coalesce).
            {
                let held = halves.send.lock().await;
                // Queue a `down` first so `drain()` pops it and holds `q.draining == true`, leaving subsequent moves in `q.waiting`.
                assert_eq!(crate::ffi::screen_input(&shell, 301, br#"{"t":"pointer","kind":"down","x":0.0,"y":0.0,"buttons":1}"#), 1);
                let line = inner.handles.lock().unwrap().existing_input(301).unwrap();
                let wait_pop = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                while !(line.queue.lock().unwrap().draining && line.queue.lock().unwrap().waiting.is_empty()) {
                    assert!(tokio::time::Instant::now() < wait_pop);
                    tokio::task::yield_now().await;
                }
                // Two adjacent moves with no intervening `istream.write` MUST coalesce (`0.1` -> `0.2`).
                assert_eq!(crate::ffi::screen_input(&shell, 301, br#"{"t":"pointer","kind":"move","x":0.1,"y":0.1,"buttons":0}"#), 1);
                assert_eq!(crate::ffi::screen_input(&shell, 301, br#"{"t":"pointer","kind":"move","x":0.2,"y":0.2,"buttons":0}"#), 1);
                assert_eq!(line.waiting().len(), 1);
                // Intervening `istream.write(resolution(1280))` takes a ticket after `move(0.2)`.
                let mut w_mid = std::pin::pin!(inner.run("istream.write", json!({"id": 2001}), Some(resolution_frame(1280))));
                {
                    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                    assert!(std::future::Future::poll(w_mid.as_mut(), &mut cx).is_pending());
                }
                // Subsequent `move(0.9)` MUST NOT coalesce into `move(0.2)` across `resolution(1280)`.
                assert_eq!(crate::ffi::screen_input(&shell, 301, br#"{"t":"pointer","kind":"move","x":0.9,"y":0.9,"buttons":0}"#), 1);
                assert_eq!(line.waiting().len(), 2);
                drop(held);
                w_mid.await.unwrap();
                let f1 = read_input_frame(&mut srecv).await;
                let f2 = read_input_frame(&mut srecv).await;
                let f3 = read_input_frame(&mut srecv).await;
                let f4 = read_input_frame(&mut srecv).await;
                assert_eq!(f1["kind"].as_str(), Some("down"));
                assert_eq!((f2["kind"].as_str(), f2["x"].as_f64()), (Some("move"), Some(0.2)));
                assert_eq!((f3["t"].as_str(), f3["width"].as_u64()), (Some("resolution"), Some(1280)));
                assert_eq!((f4["kind"].as_str(), f4["x"].as_f64()), (Some("move"), Some(0.9)));
                let wait_idle = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                while line.queue.lock().unwrap().draining {
                    assert!(tokio::time::Instant::now() < wait_idle);
                    tokio::task::yield_now().await;
                }
                assert_eq!(halves.send_order.len(), 0);
            }

            // 3. Cancel-safety (Future drop): dropping a polled `istream.write` releases its ticket immediately.
            {
                let held = halves.send.lock().await;
                {
                    let mut w_cancel = std::pin::pin!(inner.run("istream.write", json!({"id": 2001}), Some(resolution_frame(1280))));
                    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                    assert!(std::future::Future::poll(w_cancel.as_mut(), &mut cx).is_pending());
                    assert_eq!(halves.send_order.len(), 1);
                }
                assert_eq!(halves.send_order.len(), 0, "dropped istream.write future must release its SendTicket");
                drop(held);
                // Subsequent reliable key and hover datagram both deliver with zero stall.
                assert_eq!(crate::ffi::screen_input(&shell, 301, br#"{"t":"key","kind":"down","key":"b","code":"KeyB","mods":0}"#), 1);
                let fk = read_input_frame(&mut srecv).await;
                assert_eq!(fk["key"].as_str(), Some("b"));
                // Sync AckRx epoch with the reliable stream frames written so far (8 frames total) before hover dgram.
                let line = inner.handles.lock().unwrap().existing_input(301).unwrap();
                let wait_idle = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                while line.queue.lock().unwrap().draining {
                    assert!(tokio::time::Instant::now() < wait_idle);
                    tokio::task::yield_now().await;
                }
                let epoch_now = halves.ack_dgram.lock().unwrap().as_ref().unwrap().reliable_epoch.load(Ordering::Acquire);
                for _ in 0..epoch_now {
                    let f = input_frame(&json!({"t":"key","kind":"up","key":"b","code":"KeyB","mods":0}));
                    ack_rx.stream(&f);
                }
                assert_eq!(crate::ffi::screen_input(&shell, 301, br#"{"t":"pointer","kind":"move","x":0.5,"y":0.5,"buttons":0}"#), 1);
                let ev = tokio::time::timeout(std::time::Duration::from_secs(5), ack_rx.next()).await.unwrap();
                assert_eq!(ev, Some(AckEvent::Pointer));
                ack_rx.take_waiting(ev);
                let mut out = Vec::new();
                ack_rx.drain_into(&mut out);
                assert_eq!(out[0], FRAME_INPUT);
                assert_eq!(halves.send_order.len(), 0);
            }

            // 3b. Regression (Codex R5 P1): `try_take_if_empty` atomically spans the hover datagram bypass so a
            //     concurrent `istream.write` on an unlocked `halves.send` cannot advance `reliable_epoch` before
            //     the hover reads it.
            {
                let hover_ticket = halves.send_order.try_take_if_empty().unwrap();
                assert!(halves.send_order.try_take_if_empty().is_none());
                let epoch_before = halves.ack_dgram.lock().unwrap().as_ref().unwrap().reliable_epoch.load(Ordering::Acquire);
                let mut w_conc = std::pin::pin!(inner.run("istream.write", json!({"id": 2001}), Some(resolution_frame(1440))));
                {
                    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                    assert!(std::future::Future::poll(w_conc.as_mut(), &mut cx).is_pending());
                }
                assert_eq!(halves.ack_dgram.lock().unwrap().as_ref().unwrap().reliable_epoch.load(Ordering::Acquire), epoch_before);
                // Release `hover_ticket`: `w_conc` completes immediately and advances `reliable_epoch` to `epoch_before + 1`.
                drop(hover_ticket);
                w_conc.await.unwrap();
                assert_eq!(halves.ack_dgram.lock().unwrap().as_ref().unwrap().reliable_epoch.load(Ordering::Acquire), epoch_before + 1);
                assert_eq!(halves.send_order.len(), 0);
                // Advance station's `AckRx` with the delivered `resolution(1440)` frame, then verify a late hover
                // carrying `epoch_before` is dropped while a fresh `epoch_before + 1` hover delivers cleanly.
                let mut h = [0u8; 5];
                srecv.read_exact(&mut h).await.unwrap();
                let mut b = vec![0u8; u32::from_be_bytes(h[1..5].try_into().unwrap()) as usize];
                srecv.read_exact(&mut b).await.unwrap();
                let mut raw = h.to_vec();
                raw.extend_from_slice(&b);
                ack_rx.stream(&raw);
                let late_seq = {
                    let guard = halves.ack_dgram.lock().unwrap();
                    let mut sg = guard.as_ref().unwrap().pointer_seq.lock().unwrap();
                    *sg = sg.wrapping_add(1);
                    *sg
                };
                client.send_datagram(bytes::Bytes::copy_from_slice(&crate::screen_dgram::pointer_bytes(token, epoch_before, late_seq, 1000, 1000))).unwrap();
                let next_seq = {
                    let guard = halves.ack_dgram.lock().unwrap();
                    let mut sg = guard.as_ref().unwrap().pointer_seq.lock().unwrap();
                    *sg = sg.wrapping_add(1);
                    *sg
                };
                client.send_datagram(bytes::Bytes::copy_from_slice(&crate::screen_dgram::pointer_bytes(token, epoch_before + 1, next_seq, 65535, 0))).unwrap();
                let ev = tokio::time::timeout(std::time::Duration::from_secs(5), ack_rx.next()).await.unwrap();
                assert_eq!(ev, Some(AckEvent::Pointer));
                ack_rx.take_waiting(ev);
                let mut out = Vec::new();
                ack_rx.drain_into(&mut out);
                assert_eq!(out[0], FRAME_INPUT);
                let pv: Value = serde_json::from_slice(&out[5..]).unwrap();
                assert_eq!(pv["x"], 1);
                assert_eq!(pv["y"], 0);
            }

            // 4. Reset while `halves.send` is locked: `istream.write` and `InputLine` exit promptly and drain tickets.
            {
                let held = halves.send.lock().await;
                let mut w_reset = std::pin::pin!(inner.run("istream.write", json!({"id": 2001}), Some(resolution_frame(1280))));
                {
                    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                    assert!(std::future::Future::poll(w_reset.as_mut(), &mut cx).is_pending());
                }
                assert_eq!(crate::ffi::screen_input(&shell, 301, br#"{"t":"key","kind":"down","key":"c","code":"KeyC","mods":0}"#), 1);
                assert_eq!(crate::ffi::screen_input(&shell, 301, br#"{"t":"pointer","kind":"move","x":0.4,"y":0.4,"buttons":0}"#), 1);
                let line = inner.handles.lock().unwrap().existing_input(301).unwrap();
                assert!(halves.send_order.len() >= 3);
                // Reset while `halves.send` is STILL locked!
                halves.reset.send_replace(Some(1));
                let res = tokio::time::timeout(std::time::Duration::from_secs(2), w_reset).await.unwrap();
                assert!(res.is_err());
                let wait_drain = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
                while line.queue.lock().unwrap().draining || halves.send_order.len() != 0 {
                    assert!(tokio::time::Instant::now() < wait_drain, "reset did not drain InputLine/SendOrder");
                    tokio::task::yield_now().await;
                }
                assert_eq!(halves.send_order.len(), 0);
                assert!(line.waiting().is_empty());
                drop(held);
            }

            a.close().await;
            b.close().await;
        });
        drop(shell);
    }
}
