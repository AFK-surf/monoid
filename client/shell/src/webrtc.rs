//! Single-audio-track WebRTC peer transport (`webrtc.*`) on pure-Rust/aws-lc-rs `str0m` + `opus-rs`.
//!
//! No video, no DataChannel, no C++ `libwebrtc`. Reuses the shell's existing `aws-lc-rs` and `opus-rs` crates.
//! Never logs raw SDP text, ICE credentials (`ufrag`/`pwd`), or candidate addresses.

use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket as StdUdpSocket};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
#[cfg(test)]
use str0m::change::SdpOffer;
use str0m::change::SdpAnswer;
use str0m::format::Codec;
use str0m::media::{Direction, Frequency, MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::{Notify, oneshot};

use crate::net::SocketClose;
use crate::{Answer, Done, Handle, Inner, id_of, str_of};

/// Maximum concurrently active WebRTC peer sessions in this process.
const MAX_WEBRTC_SESSIONS: usize = 4;
/// Maximum allowed SDP size (offer or answer) in bytes (64 KiB).
const MAX_SDP_BYTES: usize = 64 * 1024;
/// Maximum raw PCM payload accepted by a single `webrtc.audio_in` call (192 KiB = 2 s @ 48 kHz s16le mono).
const MAX_AUDIO_IN_BYTES: usize = 192 * 1024;
/// Maximum buffered outgoing audio samples normalized to 48 kHz mono (~1 s).
const MAX_TX_BUFFER_SAMPLES: usize = 48_000;
/// Maximum queued incoming events (`AudioOut` drops oldest on overflow; `Connected`/`Closed` are preserved).
const MAX_EVENT_QUEUE: usize = 64;
/// Unified PCM output sample rate (Hz) emitted by `webrtc.next_event` (`mono s16le`).
const OUTPUT_SAMPLE_RATE: i32 = 24_000;
/// Opus frame duration (20 ms) and sample counts.
const OPUS_CLOCK_RATE: i32 = 48_000;
const OPUS_FRAME_SAMPLES: usize = 960;
const OPUS_BITRATE_BPS: i32 = 24_000;
const OPUS_MAX_PACKET_BYTES: usize = 1276;
/// Maximum consecutive `writer.write` failures before aborting a session.
const MAX_CONSECUTIVE_WRITE_ERRORS: u32 = 8;
/// PCMU (G.711 μ-law) clock rate and 20 ms frame sample count.
const PCMU_CLOCK_RATE: i32 = 8_000;
const PCMU_FRAME_SAMPLES: usize = 160;
/// Maximum entries retained in the lightweight terminal closed-reason ring table.
const MAX_CLOSED_REASONS: usize = 64;
/// Bounded STUN candidate gathering budget.
const STUN_GATHER_TIMEOUT: Duration = Duration::from_millis(1500);
/// Bounded wait for `webrtc.answer` before an unanswered offer session cleans itself up.
const ANSWER_WAIT_TIMEOUT: Duration = Duration::from_secs(60);
/// Bounded wait for ICE + DTLS connection establishment after `webrtc.answer`.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// UDP receive buffer size (large enough for any non-fragmented DTLS/SRTP/STUN datagram).
const UDP_RECV_BUF_BYTES: usize = 2048;

static ACTIVE_SESSIONS: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static ACTIVE_SESSIONS_CHANGED: (Mutex<()>, std::sync::Condvar) = (Mutex::new(()), std::sync::Condvar::new());

/// Acquires one of the `MAX_WEBRTC_SESSIONS` slots for the lifetime of a session task.
struct SessionGuard;

impl SessionGuard {
    fn acquire() -> Result<Self, String> {
        let mut current = ACTIVE_SESSIONS.load(Ordering::Acquire);
        loop {
            if current >= MAX_WEBRTC_SESSIONS {
                return Err(format!("webrtc session limit reached ({MAX_WEBRTC_SESSIONS})"));
            }
            match ACTIVE_SESSIONS.compare_exchange_weak(current, current + 1, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => return Ok(Self),
                Err(next) => current = next,
            }
        }
    }
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        ACTIVE_SESSIONS.fetch_sub(1, Ordering::AcqRel);
        #[cfg(test)]
        {
            let _guard = ACTIVE_SESSIONS_CHANGED.0.lock().unwrap_or_else(|e| e.into_inner());
            ACTIVE_SESSIONS_CHANGED.1.notify_all();
        }
    }
}

/// Signals `SocketClose` when the last `Handle::WebRtc` reference is dropped (e.g. `Shell` teardown).
struct WebRtcCloseGuard(Arc<SocketClose>);

impl Drop for WebRtcCloseGuard {
    fn drop(&mut self) {
        self.0.close();
    }
}

enum WebRtcEvent {
    Connected,
    AudioOut(Vec<u8>),
}

struct EventQueue {
    deque: VecDeque<WebRtcEvent>,
}

impl EventQueue {
    fn new() -> Self {
        Self {
            deque: VecDeque::with_capacity(16),
        }
    }

    fn push_connected(&mut self) {
        self.deque.push_back(WebRtcEvent::Connected);
    }

    fn push_audio(&mut self, pcm: Vec<u8>) {
        if pcm.is_empty() {
            return;
        }
        while self.deque.len() >= MAX_EVENT_QUEUE {
            // Drop the oldest audio frame so latency stays bounded while preserving `Connected`.
            if let Some(pos) = self.deque.iter().position(|e| matches!(e, WebRtcEvent::AudioOut(..))) {
                self.deque.remove(pos);
            } else {
                break;
            }
        }
        self.deque.push_back(WebRtcEvent::AudioOut(pcm));
    }

    fn pop(&mut self) -> Option<WebRtcEvent> {
        self.deque.pop_front()
    }
}

struct AudioInQueue {
    chunks: VecDeque<(Vec<i16>, i32)>,
    approx_48k_samples: usize,
}

impl AudioInQueue {
    fn new() -> Self {
        Self {
            chunks: VecDeque::new(),
            approx_48k_samples: 0,
        }
    }

    fn push(&mut self, samples: Vec<i16>, sample_rate: i32) {
        if samples.is_empty() {
            return;
        }
        let weight = scaled_sample_count(samples.len(), sample_rate);
        if weight > MAX_TX_BUFFER_SAMPLES {
            // Keep only the tail that fits within the bound.
            let max_in = (samples.len() as u64 * MAX_TX_BUFFER_SAMPLES as u64 / weight as u64) as usize;
            let start = samples.len().saturating_sub(max_in);
            self.chunks.clear();
            self.approx_48k_samples = 0;
            let kept = samples[start..].to_vec();
            self.approx_48k_samples = scaled_sample_count(kept.len(), sample_rate);
            self.chunks.push_back((kept, sample_rate));
            return;
        }
        while self.approx_48k_samples + weight > MAX_TX_BUFFER_SAMPLES {
            if let Some((old, old_rate)) = self.chunks.pop_front() {
                self.approx_48k_samples = self.approx_48k_samples.saturating_sub(scaled_sample_count(old.len(), old_rate));
            } else {
                break;
            }
        }
        self.approx_48k_samples += weight;
        self.chunks.push_back((samples, sample_rate));
    }

    fn drain_all(&mut self) -> Vec<(Vec<i16>, i32)> {
        self.approx_48k_samples = 0;
        self.chunks.drain(..).collect()
    }

    fn clear(&mut self) {
        self.chunks.clear();
        self.approx_48k_samples = 0;
    }
}

fn scaled_sample_count(samples: usize, sample_rate: i32) -> usize {
    let ratio = (OPUS_CLOCK_RATE / sample_rate).max(1) as usize;
    samples.saturating_mul(ratio)
}

struct AudioInState {
    closed: bool,
    queue: AudioInQueue,
}

impl AudioInState {
    fn new() -> Self {
        Self {
            closed: false,
            queue: AudioInQueue::new(),
        }
    }

    fn close_and_clear(&mut self) {
        self.closed = true;
        self.queue.clear();
    }
}

type AnswerMsg = (String, oneshot::Sender<Result<(), String>>);

pub(crate) struct WebRtcHandle {
    answer_tx: Mutex<Option<oneshot::Sender<AnswerMsg>>>,
    audio_in: Arc<Mutex<AudioInState>>,
    audio_notify: Arc<Notify>,
    events: Arc<Mutex<EventQueue>>,
    event_notify: Arc<Notify>,
    close: Arc<SocketClose>,
    _guard: Arc<WebRtcCloseGuard>,
}

fn push_connected(events: &Arc<Mutex<EventQueue>>, notify: &Arc<Notify>) {
    events.lock().unwrap().push_connected();
    notify.notify_waiters();
}

fn push_audio(events: &Arc<Mutex<EventQueue>>, notify: &Arc<Notify>, pcm: Vec<u8>) {
    events.lock().unwrap().push_audio(pcm);
    notify.notify_waiters();
}

fn take_closed_reason_locked(closed: &mut VecDeque<(u64, String)>, id: u64) -> Option<String> {
    let pos = closed.iter().position(|(cid, _)| *cid == id)?;
    closed.remove(pos).map(|(_, reason)| reason)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AudioCodec {
    Opus(Pt),
    Pcmu(Pt),
}

struct AudioEncoderState {
    codec: AudioCodec,
    opus: Option<Box<opus_rs::OpusEncoder>>,
    staged: VecDeque<i16>,
    resample_rem: Vec<i16>,
    resample_src_rate: i32,
    rtp_ts: u64,
    next_frame_at: Option<Instant>,
}

impl AudioEncoderState {
    fn new(codec: AudioCodec) -> Result<Self, String> {
        let opus = match codec {
            AudioCodec::Opus(_) => {
                let mut enc = Box::new(
                    opus_rs::OpusEncoder::new(OPUS_CLOCK_RATE, 1, opus_rs::Application::Voip)
                        .map_err(|_| "failed to initialize Opus encoder".to_string())?,
                );
                enc.bitrate_bps = OPUS_BITRATE_BPS;
                Some(enc)
            }
            AudioCodec::Pcmu(_) => None,
        };
        Ok(Self {
            codec,
            opus,
            staged: VecDeque::new(),
            resample_rem: Vec::new(),
            resample_src_rate: 0,
            rtp_ts: 0,
            next_frame_at: None,
        })
    }

    fn target_rate(&self) -> i32 {
        match self.codec {
            AudioCodec::Opus(_) => OPUS_CLOCK_RATE,
            AudioCodec::Pcmu(_) => PCMU_CLOCK_RATE,
        }
    }

    fn frame_samples(&self) -> usize {
        match self.codec {
            AudioCodec::Opus(_) => OPUS_FRAME_SAMPLES,
            AudioCodec::Pcmu(_) => PCMU_FRAME_SAMPLES,
        }
    }

    fn pt(&self) -> Pt {
        match self.codec {
            AudioCodec::Opus(pt) | AudioCodec::Pcmu(pt) => pt,
        }
    }

    fn push_pcm(&mut self, samples: &[i16], src_rate: i32) {
        let dst_rate = self.target_rate();
        if src_rate != self.resample_src_rate {
            self.resample_rem.clear();
            self.resample_src_rate = src_rate;
        }
        let resampled = if src_rate > dst_rate && src_rate % dst_rate == 0 {
            let factor = (src_rate / dst_rate) as usize;
            self.resample_rem.extend_from_slice(samples);
            let full = (self.resample_rem.len() / factor) * factor;
            if full == 0 {
                return;
            }
            let out = resample_mono_i16(&self.resample_rem[..full], src_rate, dst_rate);
            self.resample_rem.drain(..full);
            out
        } else {
            self.resample_rem.clear();
            resample_mono_i16(samples, src_rate, dst_rate)
        };
        let max_staged = dst_rate as usize; // 1 s cap
        if self.staged.len() + resampled.len() > max_staged {
            let drop_n = (self.staged.len() + resampled.len()).saturating_sub(max_staged);
            for _ in 0..drop_n.min(self.staged.len()) {
                self.staged.pop_front();
            }
        }
        let room = max_staged.saturating_sub(self.staged.len());
        let start = resampled.len().saturating_sub(room);
        self.staged.extend(&resampled[start..]);
    }

    fn next_tx_deadline(&self, now: Instant) -> Option<Instant> {
        if self.staged.len() < self.frame_samples() {
            return None;
        }
        match self.next_frame_at {
            Some(expected) if now < expected => Some(expected),
            _ => Some(now),
        }
    }

    fn next_encoded_frame(&mut self, now: Instant) -> Option<(Pt, Instant, MediaTime, Vec<u8>)> {
        let frame_len = self.frame_samples();
        if self.staged.len() < frame_len {
            return None;
        }
        let target_rate = self.target_rate();
        let freq = Frequency::new(target_rate as u32)?;
        let frame_dur = Duration::from_millis(20);

        let mut frame = Vec::with_capacity(frame_len);
        for _ in 0..frame_len {
            if let Some(s) = self.staged.pop_front() {
                frame.push(s);
            }
        }

        let payload = match self.codec {
            AudioCodec::Opus(_) => {
                let enc = self.opus.as_mut()?;
                let mut out = vec![0u8; OPUS_MAX_PACKET_BYTES];
                let n = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| enc.encode_i16(&frame, frame_len, &mut out)))
                    .ok()?
                    .ok()?;
                out.truncate(n);
                out
            }
            AudioCodec::Pcmu(_) => frame.into_iter().map(encode_pcmu_sample).collect(),
        };

        // Advance `next_frame_at` by 20 ms per continuous frame so bursty chunks (e.g. 120 ms every
        // 120 ms) keep exact 0, 960, 1920, ... RTP spacing without drifting. Only jump `rtp_ts` when
        // the sender truly paused for more than 100 ms past the scheduled frame deadline.
        let (frame_wallclock, ts) = match self.next_frame_at {
            None => (now, self.rtp_ts),
            Some(expected) if now > expected + Duration::from_millis(100) => {
                let gap = now.saturating_duration_since(expected);
                let gap_samples = (gap.as_secs_f64() * target_rate as f64).round() as u64;
                (now, self.rtp_ts.wrapping_add(gap_samples))
            }
            Some(expected) => (expected, self.rtp_ts),
        };
        let rtp_time = MediaTime::new(ts, freq);
        self.rtp_ts = ts.wrapping_add(frame_len as u64);
        self.next_frame_at = Some(frame_wallclock + frame_dur);
        Some((self.pt(), frame_wallclock, rtp_time, payload))
    }
}

struct AudioDecoderState {
    opus: Option<Box<opus_rs::OpusDecoder>>,
}

impl AudioDecoderState {
    fn new() -> Self {
        Self { opus: None }
    }

    fn decode_to_24k_s16le(&mut self, codec: Codec, data: &[u8]) -> Option<Vec<u8>> {
        match codec {
            Codec::Opus => {
                if data.is_empty() || data.len() > OPUS_MAX_PACKET_BYTES {
                    return None;
                }
                if self.opus.is_none() {
                    // Use a 2-channel decoder because SDP negotiates `opus/48000/2`; per RFC 6716
                    // it decodes both mono and stereo Opus packets into interleaved `[L, R, ...]`.
                    let dec = opus_rs::OpusDecoder::new(OPUS_CLOCK_RATE, 2).ok()?;
                    self.opus = Some(Box::new(dec));
                }
                let dec = self.opus.as_mut()?;
                // Worst-case 120 ms @ 48 kHz stereo (RFC 7587) = 5760 per-channel frames * 2 channels.
                let mut pcm_f32 = vec![0f32; 5760 * 2];
                let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| dec.decode(data, 5760, &mut pcm_f32)));
                let n = match decoded {
                    Ok(Ok(n)) if n > 0 && n * 2 <= pcm_f32.len() => n,
                    _ => {
                        // Reset decoder on corrupt packet so the next packet recovers cleanly.
                        self.opus = opus_rs::OpusDecoder::new(OPUS_CLOCK_RATE, 2).ok().map(Box::new);
                        return None;
                    }
                };
                let mut pcm_48k = Vec::with_capacity(n);
                for ch in pcm_f32[..n * 2].chunks_exact(2) {
                    let l = if ch[0].is_finite() { ch[0] } else { 0.0 };
                    let r = if ch[1].is_finite() { ch[1] } else { 0.0 };
                    let mono = ((l + r) * 0.5).clamp(-1.0, 1.0);
                    pcm_48k.push((mono * 32767.0).round() as i16);
                }
                let pcm_24k = resample_mono_i16(&pcm_48k, OPUS_CLOCK_RATE, OUTPUT_SAMPLE_RATE);
                Some(i16_slice_to_le_bytes(&pcm_24k))
            }
            Codec::PCMU => {
                if data.is_empty() || data.len() > 960 {
                    return None;
                }
                let pcm_8k: Vec<i16> = data.iter().copied().map(decode_pcmu_sample).collect();
                let pcm_24k = resample_mono_i16(&pcm_8k, PCMU_CLOCK_RATE, OUTPUT_SAMPLE_RATE);
                Some(i16_slice_to_le_bytes(&pcm_24k))
            }
            _ => None,
        }
    }
}

fn negotiate_send_codec(rtc: &mut Rtc, mid: Mid) -> Option<AudioCodec> {
    let writer = rtc.writer(mid)?;
    let mut pcmu_pt = None;
    for params in writer.payload_params() {
        match params.spec().codec {
            Codec::Opus => return Some(AudioCodec::Opus(params.pt())),
            Codec::PCMU if pcmu_pt.is_none() => pcmu_pt = Some(params.pt()),
            _ => {}
        }
    }
    pcmu_pt.map(AudioCodec::Pcmu)
}

fn i16_slice_to_le_bytes(samples: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

fn le_bytes_to_i16_vec(bytes: &[u8]) -> Vec<i16> {
    bytes.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect()
}

/// Resample mono i16 PCM between `{8000, 16000, 24000, 48000}` Hz.
/// Downsampling uses boxcar averaging to suppress aliasing; upsampling uses linear interpolation.
pub(crate) fn resample_mono_i16(input: &[i16], src_rate: i32, dst_rate: i32) -> Vec<i16> {
    if input.is_empty() || src_rate == dst_rate {
        return input.to_vec();
    }
    if src_rate > dst_rate && src_rate % dst_rate == 0 {
        let factor = (src_rate / dst_rate) as usize;
        let out_len = input.len() / factor;
        let mut out = Vec::with_capacity(out_len);
        for chunk in input.chunks_exact(factor) {
            let sum: i64 = chunk.iter().map(|&s| i64::from(s)).sum();
            out.push((sum / factor as i64).clamp(i64::from(i16::MIN), i64::from(i16::MAX)) as i16);
        }
        return out;
    }
    if dst_rate > src_rate && dst_rate % src_rate == 0 {
        let factor = (dst_rate / src_rate) as usize;
        let mut out = Vec::with_capacity(input.len() * factor);
        for i in 0..input.len() {
            let a = i32::from(input[i]);
            let b = i32::from(*input.get(i + 1).unwrap_or(&input[i]));
            for step in 0..factor {
                let s = a + ((b - a) * step as i32) / factor as i32;
                out.push(s.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16);
            }
        }
        return out;
    }
    // General fallback (not hit by 8k/16k/24k/48k pairs).
    let out_len = (input.len() as u64 * dst_rate as u64 / src_rate as u64) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src_pos = i as f64 * src_rate as f64 / dst_rate as f64;
        let idx = src_pos.floor() as usize;
        let frac = src_pos - idx as f64;
        let a = f64::from(*input.get(idx).unwrap_or(&input[input.len() - 1]));
        let b = f64::from(*input.get(idx + 1).unwrap_or(&input[input.len() - 1]));
        out.push((a + (b - a) * frac).round().clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16);
    }
    out
}

/// ITU-T G.711 μ-law encoder (16-bit linear PCM → 8-bit PCMU).
fn encode_pcmu_sample(sample: i16) -> u8 {
    const BIAS: i32 = 0x84;
    const CLIP: i32 = 32635;
    let mut pcm = i32::from(sample);
    let sign = if pcm < 0 {
        pcm = -pcm;
        0x80u8
    } else {
        0x00u8
    };
    if pcm > CLIP {
        pcm = CLIP;
    }
    pcm += BIAS;
    let mut exponent = 7u8;
    let mut mask = 0x4000;
    while exponent > 0 && (pcm & mask) == 0 {
        exponent -= 1;
        mask >>= 1;
    }
    let mantissa = ((pcm >> (exponent + 3)) & 0x0f) as u8;
    !(sign | (exponent << 4) | mantissa)
}

/// ITU-T G.711 μ-law decoder (8-bit PCMU → 16-bit linear PCM).
fn decode_pcmu_sample(u_val: u8) -> i16 {
    let u = !u_val;
    let sign = u & 0x80;
    let exponent = (u >> 4) & 0x07;
    let mantissa = u & 0x0f;
    let mut sample = ((i32::from(mantissa) << 3) + 0x84) << exponent;
    sample -= 0x84;
    if sign != 0 { (-sample) as i16 } else { sample as i16 }
}

fn build_rtc() -> Rtc {
    Rtc::builder()
        .set_crypto_provider(Arc::new(str0m_aws_lc_rs::default_provider()))
        .clear_codecs()
        .enable_opus(true, false)
        .enable_pcmu(true, false)
        .build(Instant::now())
}

fn parse_stun_servers(a: &Value) -> Result<Vec<String>, String> {
    let Some(v) = a.get("stunServers").filter(|v| !v.is_null()) else {
        // No implicit third-party STUN servers: callers must opt in explicitly.
        return Ok(Vec::new());
    };
    let arr = v.as_array().ok_or("stunServers must be an array of strings")?;
    let mut out = Vec::with_capacity(arr.len().min(8));
    for item in arr.iter().take(8) {
        let s = item.as_str().ok_or("stunServers must contain strings")?;
        if !s.is_empty() {
            out.push(s.to_string());
        }
    }
    Ok(out)
}

fn parse_stun_host_port(uri: &str) -> Option<(String, u16)> {
    let rest = uri.strip_prefix("stun:").or_else(|| uri.strip_prefix("STUN:"))?;
    let rest = rest.split('?').next().unwrap_or(rest).trim();
    if rest.is_empty() {
        return None;
    }
    if let Some(after_bracket) = rest.strip_prefix('[') {
        let (host, tail) = after_bracket.split_once(']')?;
        let port = if let Some(p) = tail.strip_prefix(':') { p.parse::<u16>().ok()? } else { 3478 };
        return Some((host.to_string(), port));
    }
    if let Some((host, port_str)) = rest.rsplit_once(':') {
        let port = port_str.parse::<u16>().ok()?;
        Some((host.to_string(), port))
    } else {
        Some((rest.to_string(), 3478))
    }
}

fn primary_local_ipv4() -> Option<IpAddr> {
    // UDP connect sends zero packets; it only queries the OS routing table for the default outbound IP.
    let sock = StdUdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    sock.connect(("8.8.8.8", 80)).ok()?;
    let ip = sock.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
}

const STUN_BINDING_REQUEST: u16 = 0x0001;
const STUN_BINDING_RESPONSE: u16 = 0x0101;
const STUN_MAGIC_COOKIE: u32 = 0x2112_a442;
const STUN_ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const STUN_ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

fn build_stun_binding_request(txn_id: &[u8; 12]) -> [u8; 20] {
    let mut pkt = [0u8; 20];
    pkt[0..2].copy_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    pkt[2..4].copy_from_slice(&0u16.to_be_bytes());
    pkt[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    pkt[8..20].copy_from_slice(txn_id);
    pkt
}

fn parse_stun_binding_response(buf: &[u8], expected_txn: &[u8; 12]) -> Option<SocketAddr> {
    if buf.len() < 20 {
        return None;
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    let msg_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    let cookie = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    if msg_type != STUN_BINDING_RESPONSE || cookie != STUN_MAGIC_COOKIE || &buf[8..20] != expected_txn {
        return None;
    }
    if msg_len % 4 != 0 {
        return None;
    }
    let end = 20usize.checked_add(msg_len)?;
    if end != buf.len() {
        return None;
    }
    let mut off = 20;
    let mut mapped_xor = None;
    let mut mapped_legacy = None;
    while off < end {
        if off.checked_add(4)? > end {
            return None;
        }
        let attr_type = u16::from_be_bytes([buf[off], buf[off + 1]]);
        let attr_len = u16::from_be_bytes([buf[off + 2], buf[off + 3]]) as usize;
        off += 4;
        let val_end = off.checked_add(attr_len)?;
        if val_end > end {
            return None;
        }
        let val = &buf[off..val_end];
        if attr_type == STUN_ATTR_XOR_MAPPED_ADDRESS {
            if attr_len < 4 {
                return None;
            }
            let family = val[1];
            let port = u16::from_be_bytes([val[2], val[3]]) ^ (STUN_MAGIC_COOKIE >> 16) as u16;
            if family == 0x01 && attr_len == 8 {
                let raw = u32::from_be_bytes([val[4], val[5], val[6], val[7]]) ^ STUN_MAGIC_COOKIE;
                if mapped_xor.is_none() {
                    mapped_xor = Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(raw)), port));
                }
            } else if family == 0x02 && attr_len == 20 {
                let mut ip_bytes = [0u8; 16];
                ip_bytes.copy_from_slice(&val[4..20]);
                let mask = [&STUN_MAGIC_COOKIE.to_be_bytes()[..], &expected_txn[..]].concat();
                for i in 0..16 {
                    ip_bytes[i] ^= mask[i];
                }
                if mapped_xor.is_none() {
                    mapped_xor = Some(SocketAddr::new(IpAddr::V6(std::net::Ipv6Addr::from(ip_bytes)), port));
                }
            }
        } else if attr_type == STUN_ATTR_MAPPED_ADDRESS && attr_len == 8 && val[1] == 0x01 {
            let port = u16::from_be_bytes([val[2], val[3]]);
            let ip = Ipv4Addr::new(val[4], val[5], val[6], val[7]);
            mapped_legacy = Some(SocketAddr::new(IpAddr::V4(ip), port));
        }
        let padded = attr_len.checked_add(3)? & !3;
        off = off.checked_add(padded)?;
        if off > end {
            return None;
        }
    }
    mapped_xor.or(mapped_legacy)
}

async fn gather_srflx_candidates(socket: &UdpSocket, stun_servers: &[String]) -> Vec<SocketAddr> {
    if stun_servers.is_empty() {
        return Vec::new();
    }
    // Single shared deadline covering DNS resolution, STUN transmit, and response wait.
    let deadline = tokio::time::Instant::now() + STUN_GATHER_TIMEOUT;
    let mut lookups = tokio::task::JoinSet::new();
    for uri in stun_servers {
        let Some((host, port)) = parse_stun_host_port(uri) else { continue };
        lookups.spawn(async move {
            let res = tokio::time::timeout_at(deadline, tokio::net::lookup_host((host.as_str(), port))).await;
            res.ok()?.ok()?.find(|a| a.is_ipv4())
        });
    }
    let mut pending: Vec<([u8; 12], SocketAddr)> = Vec::new();
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout_at(deadline, lookups.join_next()).await {
            Ok(Some(Ok(Some(addr)))) => {
                let mut txn = [0u8; 12];
                if getrandom::fill(&mut txn).is_ok() {
                    let req = build_stun_binding_request(&txn);
                    if matches!(tokio::time::timeout_at(deadline, socket.send_to(&req, addr)).await, Ok(Ok(_))) {
                        pending.push((txn, addr));
                    }
                }
            }
            Ok(Some(_)) => continue,
            _ => break,
        }
    }
    lookups.abort_all();
    if pending.is_empty() {
        return Vec::new();
    }
    let mut found = Vec::new();
    let mut buf = [0u8; UDP_RECV_BUF_BYTES];
    while !pending.is_empty() {
        match tokio::time::timeout_at(deadline, socket.recv_from(&mut buf)).await {
            Ok(Ok((n, src))) => {
                if let Some(pos) = pending.iter().position(|(txn, target)| *target == src && parse_stun_binding_response(&buf[..n], txn).is_some()) {
                    let (txn, _) = pending.swap_remove(pos);
                    if let Some(mapped) = parse_stun_binding_response(&buf[..n], &txn) {
                        if !found.contains(&mapped) {
                            found.push(mapped);
                        }
                        // One verified server-reflexive address is sufficient; return early.
                        break;
                    }
                }
            }
            _ => break,
        }
    }
    found
}

impl Inner {
    pub(crate) async fn run_webrtc(self: &Arc<Self>, op: &str, a: &Value, bytes: Option<Vec<u8>>) -> Done {
        match op {
            "webrtc.offer" => self.webrtc_offer(a).await,
            "webrtc.answer" => self.webrtc_answer(a).await,
            "webrtc.audio_in" => self.webrtc_audio_in(a, bytes),
            "webrtc.next_event" => self.webrtc_next_event(a).await,
            "webrtc.close" => self.webrtc_close(a),
            other => Err(format!("no operation {other}")),
        }
    }

    async fn webrtc_offer(self: &Arc<Self>, a: &Value) -> Done {
        let stun_servers = parse_stun_servers(a)?;
        let guard = SessionGuard::acquire()?;

        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
            .await
            .map_err(|_| "failed to bind WebRTC UDP socket".to_string())?;
        let local_port = socket
            .local_addr()
            .map_err(|_| "failed to read WebRTC local address".to_string())?
            .port();

        let mut rtc = build_rtc();
        // Always advertise the non-loopback host IP when present (even with no STUN servers)
        // so LAN and public SFU peers can connect via ICE prflx/host candidates.
        let primary_ip = primary_local_ipv4();
        let base_ip = primary_ip.unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let host_addr = SocketAddr::new(base_ip, local_port);
        if let Ok(cand) = Candidate::host(host_addr, "udp") {
            let _ = rtc.add_local_candidate(cand);
        }
        // When STUN is enabled explicitly, gather srflx on the same UDP socket.
        if !stun_servers.is_empty() {
            let srflx_addrs = gather_srflx_candidates(&socket, &stun_servers).await;
            for srflx in srflx_addrs {
                if let Ok(cand) = Candidate::server_reflexive(srflx, host_addr, "udp") {
                    let _ = rtc.add_local_candidate(cand);
                }
            }
        }

        let mut change = rtc.sdp_api();
        let mid = change.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None);
        let (offer, pending) = change.apply().ok_or("failed to create WebRTC SDP offer")?;
        let sdp = offer.to_sdp_string();
        if sdp.len() > MAX_SDP_BYTES {
            return Err("generated SDP offer exceeds maximum size".into());
        }

        let (answer_tx, answer_rx) = oneshot::channel::<AnswerMsg>();
        let audio_in = Arc::new(Mutex::new(AudioInState::new()));
        let audio_notify = Arc::new(Notify::new());
        let events = Arc::new(Mutex::new(EventQueue::new()));
        let event_notify = Arc::new(Notify::new());
        let close = SocketClose::new();
        let close_guard = Arc::new(WebRtcCloseGuard(close.clone()));

        let handle = Arc::new(WebRtcHandle {
            answer_tx: Mutex::new(Some(answer_tx)),
            audio_in: audio_in.clone(),
            audio_notify: audio_notify.clone(),
            events: events.clone(),
            event_notify: event_notify.clone(),
            close: close.clone(),
            _guard: close_guard,
        });

        let id = self.keep(Handle::WebRtc(handle));
        let weak_inner = Arc::downgrade(self);

        let task_local_addr = host_addr;
        tokio::spawn(async move {
            let _slot = guard;
            let reason = run_session(
                rtc,
                socket,
                task_local_addr,
                mid,
                pending,
                answer_rx,
                audio_in.clone(),
                audio_notify,
                events.clone(),
                event_notify.clone(),
                close.clone(),
            )
            .await;
            audio_in.lock().unwrap().close_and_clear();
            close.close();
            if let Some(inner) = weak_inner.upgrade() {
                let notify = {
                    // Strict lock order: `handles` -> `webrtc_closed`.
                    // Holding both eliminates gaps, double Closed delivery, and close resurrection.
                    let mut handles = inner.handles.lock().unwrap();
                    let removed = if matches!(handles.get(&id), Some(Handle::WebRtc(_))) {
                        handles.remove(&id)
                    } else {
                        None
                    };
                    if removed.is_some() {
                        let mut closed = inner.webrtc_closed.lock().unwrap();
                        let _ = take_closed_reason_locked(&mut closed, id);
                        if closed.len() >= MAX_CLOSED_REASONS {
                            closed.pop_front();
                        }
                        closed.push_back((id, reason));
                        true
                    } else {
                        false
                    }
                };
                if notify {
                    event_notify.notify_waiters();
                }
            } else {
                event_notify.notify_waiters();
            }
        });

        Ok(Answer::json(json!({ "id": id, "sdp": sdp })))
    }

    async fn webrtc_answer(&self, a: &Value) -> Done {
        let id = id_of(a)?;
        let sdp = str_of(a, "sdp")?;
        if sdp.is_empty() || sdp.len() > MAX_SDP_BYTES {
            return Err(format!("SDP answer must be between 1 and {MAX_SDP_BYTES} bytes"));
        }
        // Validate syntax before handing off; never echo raw SDP or ICE credentials in errors.
        if SdpAnswer::from_sdp_string(sdp).is_err() {
            return Err("invalid SDP answer".into());
        }
        let Handle::WebRtc(h) = self.handle(id)? else {
            return Err("not a webrtc handle".into());
        };
        let tx = h.answer_tx.lock().unwrap().take().ok_or("SDP answer already applied or session closed")?;
        let (done_tx, done_rx) = oneshot::channel();
        tx.send((sdp.to_string(), done_tx))
            .map_err(|_| "webrtc session is closed".to_string())?;
        done_rx
            .await
            .map_err(|_| "webrtc session is closed".to_string())??;
        Ok(Answer::json(json!({})))
    }

    fn webrtc_audio_in(&self, a: &Value, bytes: Option<Vec<u8>>) -> Done {
        let id = id_of(a)?;
        let sample_rate_i64 = a
            .get("sampleRate")
            .and_then(Value::as_i64)
            .ok_or("missing sampleRate")?;
        if !matches!(sample_rate_i64, 8000 | 16000 | 24000 | 48000) {
            return Err("sampleRate must be 8000, 16000, 24000, or 48000".into());
        }
        let sample_rate = sample_rate_i64 as i32;
        let pcm = bytes.ok_or("missing audio bytes")?;
        if pcm.len() > MAX_AUDIO_IN_BYTES {
            return Err(format!("audio payload exceeds {MAX_AUDIO_IN_BYTES} bytes"));
        }
        if pcm.len() % 2 != 0 {
            return Err("audio payload must be s16le (even byte count)".into());
        }
        let Handle::WebRtc(h) = self.handle(id)? else {
            return Err("not a webrtc handle".into());
        };
        let samples = if pcm.is_empty() { Vec::new() } else { le_bytes_to_i16_vec(&pcm) };
        {
            // Check `closed` and enqueue under the same lock so exited sessions never accept PCM.
            let mut state = h.audio_in.lock().unwrap();
            if state.closed {
                return Err("webrtc session is closed".into());
            }
            if !samples.is_empty() {
                state.queue.push(samples, sample_rate);
            }
        }
        if !pcm.is_empty() {
            h.audio_notify.notify_one();
        }
        Ok(Answer::json(json!({})))
    }

    async fn webrtc_next_event(&self, a: &Value) -> Done {
        let id = id_of(a)?;
        loop {
            let notified = {
                // Strict lock order: `handles` -> `webrtc_closed` (and sync leaf lock `events`).
                let handles = self.handles.lock().unwrap();
                match handles.get(&id) {
                    Some(Handle::WebRtc(h)) => {
                        let mut fut = Box::pin(h.event_notify.clone().notified_owned());
                        // Register waiter before popping `events` so a concurrent producer
                        // pushing + calling `notify_waiters()` cannot cause a missed wakeup.
                        fut.as_mut().enable();
                        if let Some(ev) = h.events.lock().unwrap().pop() {
                            return Ok(event_to_answer(ev));
                        }
                        fut
                    }
                    Some(_) => return Err("not a webrtc handle".into()),
                    None => {
                        let mut closed = self.webrtc_closed.lock().unwrap();
                        if let Some(reason) = take_closed_reason_locked(&mut closed, id) {
                            return Ok(Answer::json(json!({ "type": "closed", "reason": reason })));
                        }
                        return Err(format!("no handle {id}"));
                    }
                }
            };
            notified.await;
        }
    }

    fn webrtc_close(&self, a: &Value) -> Done {
        let id = id_of(a)?;
        let removed = {
            // Strict lock order: `handles` -> `webrtc_closed`.
            let mut handles = self.handles.lock().unwrap();
            let removed = if matches!(handles.get(&id), Some(Handle::WebRtc(_))) {
                handles.remove(&id)
            } else {
                None
            };
            let mut closed = self.webrtc_closed.lock().unwrap();
            let _ = take_closed_reason_locked(&mut closed, id);
            removed
        };
        if let Some(Handle::WebRtc(h)) = removed {
            h.audio_in.lock().unwrap().close_and_clear();
            h.close.close();
            h.event_notify.notify_waiters();
        }
        Ok(Answer::json(json!({})))
    }
}

fn event_to_answer(ev: WebRtcEvent) -> Answer {
    match ev {
        WebRtcEvent::Connected => Answer::json(json!({ "type": "connected" })),
        WebRtcEvent::AudioOut(pcm) => Answer::bytes(json!({ "type": "audio", "sampleRate": OUTPUT_SAMPLE_RATE }), pcm),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_session(
    mut rtc: Rtc,
    socket: UdpSocket,
    local_addr: SocketAddr,
    mid: Mid,
    pending: str0m::change::SdpPendingOffer,
    answer_rx: oneshot::Receiver<AnswerMsg>,
    audio_in: Arc<Mutex<AudioInState>>,
    audio_notify: Arc<Notify>,
    events: Arc<Mutex<EventQueue>>,
    event_notify: Arc<Notify>,
    close: Arc<SocketClose>,
) -> String {
    // Wait for `webrtc.answer`, cancellation, or timeout.
    let (sdp_str, done_tx) = tokio::select! {
        biased;
        _ = close.cancelled() => return "closed".into(),
        res = tokio::time::timeout(ANSWER_WAIT_TIMEOUT, answer_rx) => match res {
            Ok(Ok(msg)) => msg,
            Ok(Err(_)) => return "closed".into(),
            Err(_) => return "answer timeout".into(),
        },
    };
    let answer = match SdpAnswer::from_sdp_string(&sdp_str) {
        Ok(a) => a,
        Err(_) => {
            let _ = done_tx.send(Err("invalid SDP answer".into()));
            return "invalid answer".into();
        }
    };
    if let Err(_) = rtc.sdp_api().accept_answer(pending, answer) {
        let _ = done_tx.send(Err("failed to apply SDP answer".into()));
        return "answer rejected".into();
    }
    let Some(dir) = rtc.media(mid).map(|m| m.direction()) else {
        let _ = done_tx.send(Err("negotiated audio media missing".into()));
        return "answer rejected".into();
    };
    if !matches!(dir, Direction::SendRecv) {
        let _ = done_tx.send(Err("audio media direction must be sendrecv".into()));
        return "answer rejected".into();
    }
    let Some(codec) = negotiate_send_codec(&mut rtc, mid) else {
        let _ = done_tx.send(Err("no supported audio codec negotiated".into()));
        return "answer rejected".into();
    };
    let mut encoder = match AudioEncoderState::new(codec) {
        Ok(enc) => enc,
        Err(err) => {
            let _ = done_tx.send(Err(err));
            return "encoder error".into();
        }
    };
    let _ = done_tx.send(Ok(()));

    let mut decoder = AudioDecoderState::new();
    let mut connected = false;
    let mut remote_closed = false;
    let mut consecutive_write_errors = 0u32;
    let mut recv_buf = vec![0u8; UDP_RECV_BUF_BYTES];
    let handshake_deadline = tokio::time::Instant::now() + HANDSHAKE_TIMEOUT;

    loop {
        if close.is_closed() || !rtc.is_alive() {
            return "closed".into();
        }

        // Drain all queued `str0m` outputs before sleeping on I/O.
        let timeout_at = loop {
            match rtc.poll_output() {
                Ok(Output::Timeout(at)) => break at,
                Ok(Output::Transmit(tx)) => {
                    let _ = socket.send_to(&tx.contents, tx.destination).await;
                }
                Ok(Output::Event(ev)) => match ev {
                    Event::Connected => {
                        connected = true;
                        push_connected(&events, &event_notify);
                    }
                    Event::MediaData(data) => {
                        if let Some(pcm) = decoder.decode_to_24k_s16le(data.params.spec().codec, &data.data) {
                            push_audio(&events, &event_notify, pcm);
                        }
                    }
                    Event::Closed => {
                        // Continue draining queued close_notify / RTCP BYE transmits, then exit.
                        remote_closed = true;
                    }
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                        return "disconnected".into();
                    }
                    _ => {}
                },
                Err(_) => return "webrtc error".into(),
            }
        };
        if remote_closed || !rtc.is_alive() {
            return "closed".into();
        }

        // Encode and pace 20 ms outgoing frames once connected.
        let mut next_tx_at: Option<Instant> = None;
        if connected {
            let drained = audio_in.lock().unwrap().queue.drain_all();
            for (samples, rate) in drained {
                encoder.push_pcm(&samples, rate);
            }
            let mut wrote_any = false;
            loop {
                let now = Instant::now();
                let Some(due) = encoder.next_tx_deadline(now) else {
                    break;
                };
                if due > now {
                    next_tx_at = Some(due);
                    break;
                }
                let Some((pt, frame_wallclock, rtp_time, payload)) = encoder.next_encoded_frame(now) else {
                    break;
                };
                let wrote_ok = match rtc.writer(mid) {
                    Some(writer) => writer.write(pt, frame_wallclock, rtp_time, payload).is_ok(),
                    None => false,
                };
                if wrote_ok {
                    consecutive_write_errors = 0;
                    wrote_any = true;
                } else {
                    consecutive_write_errors += 1;
                    if consecutive_write_errors >= MAX_CONSECUTIVE_WRITE_ERRORS {
                        return "write failed".into();
                    }
                }
            }
            if wrote_any {
                continue;
            }
        }

        let now = Instant::now();
        let mut wake_at = timeout_at;
        if let Some(tx_at) = next_tx_at {
            wake_at = wake_at.min(tx_at);
        }
        let wait_dur = wake_at.saturating_duration_since(now);
        let sleep_deadline = if !connected {
            (tokio::time::Instant::now() + wait_dur).min(handshake_deadline)
        } else {
            tokio::time::Instant::now() + wait_dur
        };

        tokio::select! {
            biased;
            _ = close.cancelled() => return "closed".into(),
            res = socket.recv_from(&mut recv_buf) => {
                if let Ok((n, source)) = res {
                    // Use the actual socket local address or advertised candidate address.
                    let dst = socket.local_addr().map(|a| {
                        if a.ip().is_unspecified() { local_addr } else { a }
                    }).unwrap_or(local_addr);
                    if let Ok(contents) = recv_buf[..n].try_into() {
                        let input = Input::Receive(
                            Instant::now(),
                            Receive {
                                proto: Protocol::Udp,
                                source,
                                destination: dst,
                                contents,
                            },
                        );
                        if rtc.handle_input(input).is_err() {
                            return "webrtc error".into();
                        }
                    }
                }
            }
            _ = audio_notify.notified(), if connected => {
                // Loop back to drain audio_in and write frames.
            }
            _ = tokio::time::sleep_until(sleep_deadline) => {
                if !connected && tokio::time::Instant::now() >= handshake_deadline {
                    return "handshake timeout".into();
                }
                if rtc.handle_input(Input::Timeout(Instant::now())).is_err() {
                    return "webrtc error".into();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::c_void;
    use std::sync::Condvar;
    use std::sync::atomic::AtomicU64;

    static TEST_LOCK: Mutex<()> = Mutex::new(());
    static TEST_ANSWERS: Mutex<Vec<(usize, u64, String, String, Option<Vec<u8>>)>> = Mutex::new(Vec::new());
    static TEST_ANSWERED: Condvar = Condvar::new();
    static TEST_TAGS: AtomicUsize = AtomicUsize::new(1);
    thread_local! {
        static TEST_TAG: usize = TEST_TAGS.fetch_add(1, Ordering::Relaxed);
    }

    extern "C" fn test_complete(ctx: *mut c_void, id: u64, json: *const u8, jl: usize, e: *const u8, el: usize, b: *const u8, bl: usize, has: u8) {
        let s = |p: *const u8, l: usize| {
            if l == 0 { String::new() } else { String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(p, l) }).into_owned() }
        };
        let bytes = (has != 0).then(|| if bl == 0 { Vec::new() } else { unsafe { std::slice::from_raw_parts(b, bl) }.to_vec() });
        TEST_ANSWERS.lock().unwrap().push((ctx as usize, id, s(json, jl), s(e, el), bytes));
        TEST_ANSWERED.notify_all();
    }

    struct TestDir(std::path::PathBuf);
    impl TestDir {
        fn new() -> Self {
            static N: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!("stillfail-webrtc-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct TestShell {
        shell: crate::Shell,
        next_id: AtomicU64,
        tag: usize,
        _dir: TestDir,
    }

    impl TestShell {
        fn new() -> Self {
            let dir = TestDir::new();
            let tag = TEST_TAG.with(|t| *t);
            let shell = crate::Shell::start(dir.0.clone(), test_complete, tag as *mut c_void).unwrap();
            Self {
                shell,
                next_id: AtomicU64::new(1),
                tag,
                _dir: dir,
            }
        }

        fn start_call(&self, op: &str, args: Value, bytes: Option<Vec<u8>>) -> u64 {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let j = serde_json::to_vec(&args).unwrap();
            self.shell.call(id, op.to_string(), &j, bytes);
            id
        }

        fn wait_call(&self, id: u64, op: &str) -> Result<(Value, Option<Vec<u8>>), String> {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut q = TEST_ANSWERS.lock().unwrap();
            loop {
                if let Some(pos) = q.iter().position(|(t, cid, ..)| *t == self.tag && *cid == id) {
                    let (_, _, json_str, err_str, b) = q.remove(pos);
                    if !err_str.is_empty() {
                        return Err(err_str);
                    }
                    let v: Value = serde_json::from_str(&json_str).unwrap_or(Value::Null);
                    return Ok((v, b));
                }
                let rem = deadline.saturating_duration_since(Instant::now());
                assert!(!rem.is_zero(), "timed out waiting for {op}");
                let (nq, _) = TEST_ANSWERED.wait_timeout(q, rem).unwrap();
                q = nq;
            }
        }

        fn call(&self, op: &str, args: Value, bytes: Option<Vec<u8>>) -> Result<(Value, Option<Vec<u8>>), String> {
            let id = self.start_call(op, args, bytes);
            self.wait_call(id, op)
        }
    }

    fn sine_pcm_s16le(freq_hz: f64, sample_rate: i32, duration_ms: usize) -> Vec<u8> {
        let count = sample_rate as usize * duration_ms / 1000;
        let mut out = Vec::with_capacity(count * 2);
        for i in 0..count {
            let t = i as f64 / sample_rate as f64;
            let s = (2.0 * std::f64::consts::PI * freq_hz * t).sin() * 0.4;
            let v = (s * 32767.0).round() as i16;
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    }

    fn rms_s16le(bytes: &[u8]) -> f64 {
        let samples = le_bytes_to_i16_vec(bytes);
        if samples.is_empty() {
            return 0.0;
        }
        let sum: f64 = samples.iter().map(|&s| {
            let f = f64::from(s) / 32768.0;
            f * f
        }).sum();
        (sum / samples.len() as f64).sqrt()
    }

    #[test]
    fn pcmu_and_resampler_roundtrip() {
        let pcm_24k = sine_pcm_s16le(440.0, 24_000, 20);
        let samples_24k = le_bytes_to_i16_vec(&pcm_24k);
        let up_48k = resample_mono_i16(&samples_24k, 24_000, 48_000);
        assert_eq!(up_48k.len(), 960);
        let down_24k = resample_mono_i16(&up_48k, 48_000, 24_000);
        assert_eq!(down_24k.len(), 480);

        let down_8k = resample_mono_i16(&samples_24k, 24_000, 8_000);
        assert_eq!(down_8k.len(), 160);
        let encoded: Vec<u8> = down_8k.iter().copied().map(encode_pcmu_sample).collect();
        let decoded: Vec<i16> = encoded.into_iter().map(decode_pcmu_sample).collect();
        let decoded_bytes = i16_slice_to_le_bytes(&decoded);
        assert!(rms_s16le(&decoded_bytes) > 0.2);
    }

    fn wait_active_below(limit: usize) {
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut guard = ACTIVE_SESSIONS_CHANGED.0.lock().unwrap_or_else(|e| e.into_inner());
        while ACTIVE_SESSIONS.load(Ordering::Acquire) >= limit {
            let rem = deadline.saturating_duration_since(Instant::now());
            assert!(!rem.is_zero(), "timed out waiting for active sessions < {limit} (still {})", ACTIVE_SESSIONS.load(Ordering::Acquire));
            let (next, _) = ACTIVE_SESSIONS_CHANGED.1.wait_timeout(guard, rem).unwrap_or_else(|e| e.into_inner());
            guard = next;
        }
    }

    fn wait_active_zero() {
        wait_active_below(1);
        assert_eq!(ACTIVE_SESSIONS.load(Ordering::Acquire), 0);
    }

    #[test]
    fn webrtc_error_cases_and_idempotent_close() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sh = TestShell::new();
        let (offered, _) = sh.call("webrtc.offer", json!({ "stunServers": [] }), None).unwrap();
        let id = offered["id"].as_u64().unwrap();
        let sdp = offered["sdp"].as_str().unwrap();
        assert!(sdp.contains("m=audio "));
        assert!(sdp.contains("opus/48000"));
        assert!(sdp.contains("PCMU/8000"));
        assert!(sdp.contains("a=sendrecv"));
        assert!(sdp.contains("a=setup:actpass"));

        // Invalid SDP answer is rejected without leaking SDP content.
        let bad = sh.call("webrtc.answer", json!({ "id": id, "sdp": "v=0\r\nsecret-ufrag-token" }), None).unwrap_err();
        assert!(!bad.contains("secret-ufrag-token"));

        // Oversized SDP (> 64 KiB) is rejected.
        let huge = "a".repeat(MAX_SDP_BYTES + 1);
        assert!(sh.call("webrtc.answer", json!({ "id": id, "sdp": huge }), None).is_err());

        // Sending audio to unknown session fails cleanly.
        assert!(sh.call("webrtc.audio_in", json!({ "id": 999_999, "sampleRate": 16000 }), Some(vec![0u8; 640])).is_err());

        // Invalid sampleRate rejected.
        assert!(sh.call("webrtc.audio_in", json!({ "id": id, "sampleRate": 44100 }), Some(vec![0u8; 640])).is_err());

        // Close is idempotent.
        sh.call("webrtc.close", json!({ "id": id }), None).unwrap();
        sh.call("webrtc.close", json!({ "id": id }), None).unwrap();
        sh.call("webrtc.close", json!({ "id": 999_999 }), None).unwrap();
        wait_active_zero();
    }

    #[test]
    fn webrtc_loopback_bidirectional_opus_audio() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sh = TestShell::new();
        let (offered, _) = sh.call("webrtc.offer", json!({ "stunServers": [] }), None).unwrap();
        let id = offered["id"].as_u64().unwrap();
        let offer_sdp = offered["sdp"].as_str().unwrap().to_string();

        // Build Peer B (independent str0m responder on loopback UDP).
        let peer_b_socket = StdUdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        peer_b_socket.set_read_timeout(Some(Duration::from_millis(50))).unwrap();
        let peer_b_addr = peer_b_socket.local_addr().unwrap();

        let mut peer_b = build_rtc();
        peer_b.add_local_candidate(Candidate::host(peer_b_addr, "udp").unwrap()).unwrap();
        let offer = SdpOffer::from_sdp_string(&offer_sdp).unwrap();
        let answer = peer_b.sdp_api().accept_offer(offer).unwrap();
        let answer_sdp = answer.to_sdp_string();

        let (rx_rms_tx, rx_rms_rx) = std::sync::mpsc::channel::<f64>();
        let stop_b = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_b_thread = stop_b.clone();

        let peer_b_thread = std::thread::spawn(move || {
            let mut dec = opus_rs::OpusDecoder::new(OPUS_CLOCK_RATE, 1).unwrap();
            let mut enc = opus_rs::OpusEncoder::new(OPUS_CLOCK_RATE, 1, opus_rs::Application::Voip).unwrap();
            enc.bitrate_bps = OPUS_BITRATE_BPS;
            let tone = le_bytes_to_i16_vec(&sine_pcm_s16le(523.25, OPUS_CLOCK_RATE, 200));
            let mut sent_frames = 0usize;
            let mut rtp_ts = 0u64;
            let mut buf = vec![0u8; UDP_RECV_BUF_BYTES];
            let mut b_connected = false;
            let mut audio_mid = None;
            let mut opus_pt = None;

            while !stop_b_thread.load(Ordering::Acquire) {
                loop {
                    match peer_b.poll_output().unwrap() {
                        Output::Timeout(at) => {
                            let wait = at.saturating_duration_since(Instant::now()).min(Duration::from_millis(20));
                            let _ = peer_b_socket.set_read_timeout(Some(wait.max(Duration::from_millis(1))));
                            break;
                        }
                        Output::Transmit(tx) => {
                            let _ = peer_b_socket.send_to(&tx.contents, tx.destination);
                        }
                        Output::Event(ev) => match ev {
                            Event::MediaAdded(m) if m.kind == MediaKind::Audio => {
                                audio_mid = Some(m.mid);
                            }
                            Event::Connected => {
                                b_connected = true;
                            }
                            Event::MediaData(data) => {
                                if data.params.spec().codec == Codec::Opus {
                                    let mut out = vec![0f32; 2880];
                                    if let Ok(n) = dec.decode(&data.data, 2880, &mut out) {
                                        let sum: f64 = out[..n].iter().map(|&v| f64::from(v) * f64::from(v)).sum();
                                        let rms = (sum / n.max(1) as f64).sqrt();
                                        let _ = rx_rms_tx.send(rms);
                                    }
                                }
                            }
                            _ => {}
                        },
                    }
                }

                // Resolve Opus PT regardless of whether `MediaAdded` fired before or after `Connected`.
                if b_connected && opus_pt.is_none() {
                    if let Some(mid) = audio_mid {
                        if let Some(w) = peer_b.writer(mid) {
                            for p in w.payload_params() {
                                if p.spec().codec == Codec::Opus {
                                    opus_pt = Some(p.pt());
                                    break;
                                }
                            }
                        }
                    }
                }

                // Peer B sends 10 frames (200 ms) of 523.25 Hz tone back to Peer A once connected.
                if b_connected && sent_frames < 10 {
                    if let (Some(mid), Some(pt)) = (audio_mid, opus_pt) {
                        let start = sent_frames * OPUS_FRAME_SAMPLES;
                        let frame = &tone[start..start + OPUS_FRAME_SAMPLES];
                        let mut pkt = vec![0u8; OPUS_MAX_PACKET_BYTES];
                        let len = enc.encode_i16(frame, OPUS_FRAME_SAMPLES, &mut pkt).unwrap();
                        pkt.truncate(len);
                        let freq = Frequency::new(OPUS_CLOCK_RATE as u32).unwrap();
                        peer_b.writer(mid).unwrap().write(pt, Instant::now(), MediaTime::new(rtp_ts, freq), pkt).unwrap();
                        rtp_ts += OPUS_FRAME_SAMPLES as u64;
                        sent_frames += 1;
                    }
                }

                match peer_b_socket.recv_from(&mut buf) {
                    Ok((n, source)) => {
                        let input = Input::Receive(
                            Instant::now(),
                            Receive {
                                proto: Protocol::Udp,
                                source,
                                destination: peer_b_addr,
                                contents: buf[..n].try_into().unwrap(),
                            },
                        );
                        let _ = peer_b.handle_input(input);
                    }
                    Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                        let _ = peer_b.handle_input(Input::Timeout(Instant::now()));
                    }
                    Err(_) => break,
                }
            }
        });

        sh.call("webrtc.answer", json!({ "id": id, "sdp": answer_sdp }), None).unwrap();

        // Wait for Peer A `connected` event.
        let (ev, _) = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap();
        assert_eq!(ev["type"], "connected");

        // Peer A sends 440 Hz tone (16 kHz -> resampled to 48 kHz Opus) + (24 kHz).
        let tone_16k = sine_pcm_s16le(440.0, 16_000, 120);
        let tone_24k = sine_pcm_s16le(440.0, 24_000, 120);
        sh.call("webrtc.audio_in", json!({ "id": id, "sampleRate": 16_000 }), Some(tone_16k)).unwrap();
        sh.call("webrtc.audio_in", json!({ "id": id, "sampleRate": 24_000 }), Some(tone_24k)).unwrap();

        // Peer B must decode non-silent audio from Peer A.
        let mut b_max_rms = 0.0f64;
        for _ in 0..8 {
            if let Ok(r) = rx_rms_rx.recv_timeout(Duration::from_secs(3)) {
                if r > b_max_rms {
                    b_max_rms = r;
                }
                if b_max_rms > 0.05 {
                    break;
                }
            }
        }
        assert!(b_max_rms > 0.05, "Peer B decoded silence from Peer A (max rms={b_max_rms})");

        // Peer A must receive non-silent 24 kHz AudioOut from Peer B.
        let mut a_max_rms = 0.0f64;
        for _ in 0..10 {
            let (ev, bytes) = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap();
            if ev["type"] == "audio" {
                assert_eq!(ev["sampleRate"], 24_000);
                let b = bytes.expect("audio event carries PCM bytes");
                let r = rms_s16le(&b);
                if r > a_max_rms {
                    a_max_rms = r;
                }
                if a_max_rms > 0.05 {
                    break;
                }
            }
        }
        assert!(a_max_rms > 0.05, "Peer A received silence from Peer B (max rms={a_max_rms})");

        sh.call("webrtc.close", json!({ "id": id }), None).unwrap();
        stop_b.store(true, Ordering::Release);
        peer_b_thread.join().unwrap();
        wait_active_zero();
    }

    #[test]
    fn webrtc_session_cap_enforced_and_released() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sh = TestShell::new();
        let mut ids = Vec::new();
        for _ in 0..MAX_WEBRTC_SESSIONS {
            let (offered, _) = sh.call("webrtc.offer", json!({ "stunServers": [] }), None).unwrap();
            ids.push(offered["id"].as_u64().unwrap());
        }
        let err = sh.call("webrtc.offer", json!({ "stunServers": [] }), None).unwrap_err();
        assert!(err.contains("limit reached"), "unexpected error: {err}");

        // Closing one releases the slot for a new offer.
        sh.call("webrtc.close", json!({ "id": ids.pop().unwrap() }), None).unwrap();
        // Wait for the cancelled task to drop its SessionGuard.
        wait_active_below(MAX_WEBRTC_SESSIONS);
        let (offered, _) = sh.call("webrtc.offer", json!({ "stunServers": [] }), None).unwrap();
        ids.push(offered["id"].as_u64().unwrap());

        for id in ids {
            sh.call("webrtc.close", json!({ "id": id }), None).unwrap();
        }
        wait_active_zero();
    }

    #[test]
    fn webrtc_loopback_bidirectional_pcmu_audio() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sh = TestShell::new();
        let (offered, _) = sh.call("webrtc.offer", json!({ "stunServers": [] }), None).unwrap();
        let id = offered["id"].as_u64().unwrap();
        let offer_sdp = offered["sdp"].as_str().unwrap().to_string();

        let peer_b_socket = StdUdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        peer_b_socket.set_read_timeout(Some(Duration::from_millis(50))).unwrap();
        let peer_b_addr = peer_b_socket.local_addr().unwrap();

        // Peer B only supports PCMU to force PCMU negotiation.
        let mut peer_b = Rtc::builder()
            .set_crypto_provider(Arc::new(str0m_aws_lc_rs::default_provider()))
            .clear_codecs()
            .enable_pcmu(true, false)
            .build(Instant::now());
        peer_b.add_local_candidate(Candidate::host(peer_b_addr, "udp").unwrap()).unwrap();
        let offer = SdpOffer::from_sdp_string(&offer_sdp).unwrap();
        let answer = peer_b.sdp_api().accept_offer(offer).unwrap();
        let answer_sdp = answer.to_sdp_string();

        let (rx_rms_tx, rx_rms_rx) = std::sync::mpsc::channel::<f64>();
        let stop_b = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_b_thread = stop_b.clone();

        let peer_b_thread = std::thread::spawn(move || {
            let tone = le_bytes_to_i16_vec(&sine_pcm_s16le(440.0, PCMU_CLOCK_RATE, 200));
            let mut sent_frames = 0usize;
            let mut rtp_ts = 0u64;
            let mut buf = vec![0u8; UDP_RECV_BUF_BYTES];
            let mut b_connected = false;
            let mut audio_mid = None;
            let mut pcmu_pt = None;

            while !stop_b_thread.load(Ordering::Acquire) {
                loop {
                    match peer_b.poll_output().unwrap() {
                        Output::Timeout(at) => {
                            let wait = at.saturating_duration_since(Instant::now()).min(Duration::from_millis(20));
                            let _ = peer_b_socket.set_read_timeout(Some(wait.max(Duration::from_millis(1))));
                            break;
                        }
                        Output::Transmit(tx) => {
                            let _ = peer_b_socket.send_to(&tx.contents, tx.destination);
                        }
                        Output::Event(ev) => match ev {
                            Event::MediaAdded(m) if m.kind == MediaKind::Audio => audio_mid = Some(m.mid),
                            Event::Connected => b_connected = true,
                            Event::MediaData(data) => {
                                if data.params.spec().codec == Codec::PCMU {
                                    let pcm: Vec<i16> = data.data.iter().copied().map(decode_pcmu_sample).collect();
                                    let _ = rx_rms_tx.send(rms_s16le(&i16_slice_to_le_bytes(&pcm)));
                                }
                            }
                            _ => {}
                        },
                    }
                }
                if b_connected && pcmu_pt.is_none() {
                    if let Some(mid) = audio_mid {
                        if let Some(w) = peer_b.writer(mid) {
                            pcmu_pt = w.payload_params().find(|p| p.spec().codec == Codec::PCMU).map(|p| p.pt());
                        }
                    }
                }
                if b_connected && sent_frames < 10 {
                    if let (Some(mid), Some(pt)) = (audio_mid, pcmu_pt) {
                        let start = sent_frames * PCMU_FRAME_SAMPLES;
                        let pkt: Vec<u8> = tone[start..start + PCMU_FRAME_SAMPLES].iter().copied().map(encode_pcmu_sample).collect();
                        let freq = Frequency::new(PCMU_CLOCK_RATE as u32).unwrap();
                        peer_b.writer(mid).unwrap().write(pt, Instant::now(), MediaTime::new(rtp_ts, freq), pkt).unwrap();
                        rtp_ts += PCMU_FRAME_SAMPLES as u64;
                        sent_frames += 1;
                    }
                }
                match peer_b_socket.recv_from(&mut buf) {
                    Ok((n, source)) => {
                        let input = Input::Receive(
                            Instant::now(),
                            Receive { proto: Protocol::Udp, source, destination: peer_b_addr, contents: buf[..n].try_into().unwrap() },
                        );
                        let _ = peer_b.handle_input(input);
                    }
                    Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                        let _ = peer_b.handle_input(Input::Timeout(Instant::now()));
                    }
                    Err(_) => break,
                }
            }
        });

        sh.call("webrtc.answer", json!({ "id": id, "sdp": answer_sdp }), None).unwrap();
        // Answering a second time must be rejected.
        assert!(sh.call("webrtc.answer", json!({ "id": id, "sdp": answer_sdp }), None).is_err());

        let (ev, _) = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap();
        assert_eq!(ev["type"], "connected");

        let tone_16k = sine_pcm_s16le(440.0, 16_000, 120);
        sh.call("webrtc.audio_in", json!({ "id": id, "sampleRate": 16_000 }), Some(tone_16k)).unwrap();

        let mut b_max_rms = 0.0f64;
        for _ in 0..8 {
            if let Ok(r) = rx_rms_rx.recv_timeout(Duration::from_secs(3)) {
                b_max_rms = b_max_rms.max(r);
                if b_max_rms > 0.05 { break; }
            }
        }
        assert!(b_max_rms > 0.05, "Peer B PCMU decoded silence (max rms={b_max_rms})");

        let mut a_max_rms = 0.0f64;
        for _ in 0..10 {
            let (ev, bytes) = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap();
            if ev["type"] == "audio" {
                assert_eq!(ev["sampleRate"], 24_000);
                a_max_rms = a_max_rms.max(rms_s16le(&bytes.unwrap()));
                if a_max_rms > 0.05 { break; }
            }
        }
        assert!(a_max_rms > 0.05, "Peer A PCMU received silence (max rms={a_max_rms})");

        sh.call("webrtc.close", json!({ "id": id }), None).unwrap();
        stop_b.store(true, Ordering::Release);
        peer_b_thread.join().unwrap();
        wait_active_zero();
    }

    #[test]
    fn opus_decoder_handles_mono_and_stereo_packets() {
        let mut decoder = AudioDecoderState::new();
        let mono_48k = le_bytes_to_i16_vec(&sine_pcm_s16le(440.0, OPUS_CLOCK_RATE, 20));
        assert_eq!(mono_48k.len(), OPUS_FRAME_SAMPLES);

        // 1-channel mono Opus stream -> 2ch decoder outputs 20 ms @ 24 kHz mono (960 bytes).
        let mut mono_enc = opus_rs::OpusEncoder::new(OPUS_CLOCK_RATE, 1, opus_rs::Application::Voip).unwrap();
        mono_enc.bitrate_bps = OPUS_BITRATE_BPS;
        let mut pkt = vec![0u8; OPUS_MAX_PACKET_BYTES];
        let mut mono_max_rms = 0.0f64;
        for _ in 0..4 {
            let n = mono_enc.encode_i16(&mono_48k, OPUS_FRAME_SAMPLES, &mut pkt).unwrap();
            let out = decoder.decode_to_24k_s16le(Codec::Opus, &pkt[..n]).expect("mono opus decoded");
            assert_eq!(out.len(), 480 * 2, "expected 20 ms @ 24 kHz mono s16le");
            mono_max_rms = mono_max_rms.max(rms_s16le(&out));
        }
        assert!(mono_max_rms > 0.1, "mono opus decoded silence (max rms={mono_max_rms})");

        // 2-channel stereo Opus stream (both L/R active) -> downmixed cleanly to 24 kHz mono.
        let mut stereo_enc = opus_rs::OpusEncoder::new(OPUS_CLOCK_RATE, 2, opus_rs::Application::Audio).unwrap();
        stereo_enc.bitrate_bps = 48_000;
        let mut stereo_48k = Vec::with_capacity(OPUS_FRAME_SAMPLES * 2);
        for &s in &mono_48k {
            stereo_48k.push(s);
            stereo_48k.push(s);
        }
        let mut stereo_max_rms = 0.0f64;
        for _ in 0..4 {
            let n = stereo_enc.encode_i16(&stereo_48k, OPUS_FRAME_SAMPLES, &mut pkt).unwrap();
            let out = decoder.decode_to_24k_s16le(Codec::Opus, &pkt[..n]).expect("stereo opus decoded");
            assert_eq!(out.len(), 480 * 2, "expected 20 ms @ 24 kHz mono s16le");
            stereo_max_rms = stereo_max_rms.max(rms_s16le(&out));
        }
        assert!(stereo_max_rms > 0.1, "stereo opus decoded silence (max rms={stereo_max_rms})");
    }

    #[test]
    fn encoder_rtp_timestamp_tracks_mute_gap() {
        let pt = Pt::new_with_value(111);
        let mut enc = AudioEncoderState::new(AudioCodec::Opus(pt)).unwrap();
        let frame_20ms = le_bytes_to_i16_vec(&sine_pcm_s16le(440.0, OPUS_CLOCK_RATE, 20));
        let chunk_120ms = le_bytes_to_i16_vec(&sine_pcm_s16le(440.0, OPUS_CLOCK_RATE, 120));
        let t0 = Instant::now();

        // Feed 3 consecutive 120 ms chunks delivered every 120 ms (18 frames = 360 ms).
        // RTP timestamps must stay strictly contiguous (0, 960, 1920, ..., 16320) with zero drift.
        let mut emitted = Vec::new();
        for batch in 0..3u64 {
            let batch_at = t0 + Duration::from_millis(batch * 120);
            enc.push_pcm(&chunk_120ms, OPUS_CLOCK_RATE);
            while let Some((_, wc, rtp, _)) = enc.next_encoded_frame(batch_at) {
                emitted.push((wc, rtp.numer()));
            }
        }
        assert_eq!(emitted.len(), 18);
        for (i, (wc, ts)) in emitted.iter().enumerate() {
            assert_eq!(*ts, (i as u64) * 960, "drift at continuous frame {i}");
            assert_eq!(*wc, t0 + Duration::from_millis((i as u64) * 20));
        }

        // Now simulate a genuine 1500 ms mute gap after the 360 ms scheduled end.
        let resume_at = t0 + Duration::from_millis(360 + 1500);
        enc.push_pcm(&frame_20ms, OPUS_CLOCK_RATE);
        let (_, rtp_wc, rtp_after_gap, _) = enc.next_encoded_frame(resume_at).unwrap();
        assert_eq!(rtp_wc, resume_at);
        assert_eq!(rtp_after_gap.numer(), 18 * 960 + 72_000, "RTP ts must jump forward by elapsed mute samples");

        // Resuming steady 20 ms pacing continues smoothly from the new timestamp.
        enc.push_pcm(&frame_20ms, OPUS_CLOCK_RATE);
        let (_, _, rtp_next, _) = enc.next_encoded_frame(resume_at + Duration::from_millis(20)).unwrap();
        assert_eq!(rtp_next.numer(), 18 * 960 + 72_000 + 960);

        // Verify PCMU (8 kHz) mute gap alignment too.
        let mut pcmu = AudioEncoderState::new(AudioCodec::Pcmu(Pt::new_with_value(0))).unwrap();
        let pcmu_frame = le_bytes_to_i16_vec(&sine_pcm_s16le(440.0, PCMU_CLOCK_RATE, 20));
        pcmu.push_pcm(&pcmu_frame, PCMU_CLOCK_RATE);
        let (_, _, p0, _) = pcmu.next_encoded_frame(t0).unwrap();
        assert_eq!(p0.numer(), 0);
        pcmu.push_pcm(&pcmu_frame, PCMU_CLOCK_RATE);
        let (_, _, p1, _) = pcmu.next_encoded_frame(t0 + Duration::from_millis(1000)).unwrap();
        assert_eq!(p1.numer(), 8_000);
    }

    #[test]
    fn downsampler_preserves_remainder_across_chunks() {
        let mut pcmu = AudioEncoderState::new(AudioCodec::Pcmu(Pt::new_with_value(0))).unwrap();
        // 3 * 128 = 384 samples @ 24 kHz -> exact 128 samples @ 8 kHz (no dropped remainders).
        let chunk = vec![1000i16; 128];
        pcmu.push_pcm(&chunk, 24_000);
        pcmu.push_pcm(&chunk, 24_000);
        pcmu.push_pcm(&chunk, 24_000);
        assert_eq!(pcmu.staged.len(), 128);
        assert_eq!(pcmu.resample_rem.len(), 0);
    }

    #[test]
    fn stun_parser_rejects_malformed_lengths() {
        let txn = [0x11u8; 12];
        let mut valid = Vec::new();
        valid.extend_from_slice(&STUN_BINDING_RESPONSE.to_be_bytes());
        valid.extend_from_slice(&12u16.to_be_bytes()); // attr header (4) + ipv4 xor-mapped (8)
        valid.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        valid.extend_from_slice(&txn);
        valid.extend_from_slice(&STUN_ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
        valid.extend_from_slice(&8u16.to_be_bytes());
        valid.extend_from_slice(&[0x00, 0x01]); // family IPv4
        let port = 54321u16 ^ (STUN_MAGIC_COOKIE >> 16) as u16;
        valid.extend_from_slice(&port.to_be_bytes());
        let ip = u32::from(Ipv4Addr::new(203, 0, 113, 7)) ^ STUN_MAGIC_COOKIE;
        valid.extend_from_slice(&ip.to_be_bytes());
        assert_eq!(
            parse_stun_binding_response(&valid, &txn),
            Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 7)), 54321))
        );

        // Unaligned msg_len.
        let mut unaligned = valid.clone();
        unaligned[2..4].copy_from_slice(&11u16.to_be_bytes());
        assert_eq!(parse_stun_binding_response(&unaligned, &txn), None);

        // msg_len exceeds buffer length.
        let mut truncated = valid.clone();
        truncated[2..4].copy_from_slice(&16u16.to_be_bytes());
        assert_eq!(parse_stun_binding_response(&truncated, &txn), None);

        // Attribute length overflows msg_len.
        let mut attr_overflow = valid.clone();
        attr_overflow[22..24].copy_from_slice(&12u16.to_be_bytes());
        assert_eq!(parse_stun_binding_response(&attr_overflow, &txn), None);

        // Trailing garbage after msg_len must be rejected.
        let mut trailing = valid.clone();
        trailing.push(0x00);
        assert_eq!(parse_stun_binding_response(&trailing, &txn), None);

        // Valid XOR-MAPPED-ADDRESS followed by a truncated second attribute must be rejected (no early return).
        let mut bad_second = valid.clone();
        bad_second[2..4].copy_from_slice(&20u16.to_be_bytes());
        bad_second.extend_from_slice(&[0x80, 0x28, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00]); // claims len 8, only 4 bytes left
        assert_eq!(parse_stun_binding_response(&bad_second, &txn), None);
    }

    #[test]
    fn webrtc_rejects_inactive_audio_answer() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sh = TestShell::new();
        let (offered, _) = sh.call("webrtc.offer", json!({}), None).unwrap();
        let id = offered["id"].as_u64().unwrap();
        let offer_sdp = offered["sdp"].as_str().unwrap().to_string();

        let mut peer_b = build_rtc();
        let offer = SdpOffer::from_sdp_string(&offer_sdp).unwrap();
        let answer_sdp = peer_b.sdp_api().accept_offer(offer).unwrap().to_sdp_string().replace("a=sendrecv", "a=inactive");
        let err = sh.call("webrtc.answer", json!({ "id": id, "sdp": answer_sdp }), None).unwrap_err();
        assert!(err.contains("sendrecv"), "unexpected error: {err}");
        // Session handle is removed automatically and active slot released without explicit close.
        wait_active_zero();
        let live_handles = sh.shell.inner.handles.lock().unwrap().values().filter(|h| matches!(h, Handle::WebRtc(_))).count();
        assert_eq!(live_handles, 0, "exited handle must be removed from handles");
        assert!(sh.call("webrtc.audio_in", json!({ "id": id, "sampleRate": 24_000 }), Some(vec![0u8; 4])).is_err());
        let (ev, _) = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap();
        assert_eq!(ev["type"], "closed");
        let err2 = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap_err();
        assert!(err2.contains("no handle"), "expected no handle after terminal event, got: {err2}");
    }

    #[test]
    fn webrtc_remote_close_emits_closed_and_rejects_audio_in() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sh = TestShell::new();
        let (offered, _) = sh.call("webrtc.offer", json!({}), None).unwrap();
        let id = offered["id"].as_u64().unwrap();
        let offer_sdp = offered["sdp"].as_str().unwrap().to_string();

        let peer_b_socket = StdUdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        peer_b_socket.set_read_timeout(Some(Duration::from_millis(50))).unwrap();
        let peer_b_addr = peer_b_socket.local_addr().unwrap();
        let mut peer_b = build_rtc();
        peer_b.add_local_candidate(Candidate::host(peer_b_addr, "udp").unwrap()).unwrap();
        let offer = SdpOffer::from_sdp_string(&offer_sdp).unwrap();
        let answer_sdp = peer_b.sdp_api().accept_offer(offer).unwrap().to_sdp_string();

        let close_b = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let close_b_flag = close_b.clone();
        let peer_b_thread = std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut sent_disconnect = false;
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if close_b_flag.load(Ordering::Acquire) && !sent_disconnect {
                    let _ = peer_b.close();
                    sent_disconnect = true;
                }
                while let Ok(out) = peer_b.poll_output() {
                    match out {
                        Output::Timeout(_) => break,
                        Output::Transmit(tx) => {
                            let _ = peer_b_socket.send_to(&tx.contents, tx.destination);
                        }
                        Output::Event(_) => {}
                    }
                }
                if sent_disconnect && !peer_b.is_alive() {
                    break;
                }
                match peer_b_socket.recv_from(&mut buf) {
                    Ok((n, src)) => {
                        if let Ok(contents) = buf[..n].try_into() {
                            let _ = peer_b.handle_input(Input::Receive(
                                Instant::now(),
                                Receive {
                                    proto: Protocol::Udp,
                                    source: src,
                                    destination: peer_b_addr,
                                    contents,
                                },
                            ));
                        }
                    }
                    Err(_) => {
                        let _ = peer_b.handle_input(Input::Timeout(Instant::now()));
                    }
                }
            }
        });

        sh.call("webrtc.answer", json!({ "id": id, "sdp": answer_sdp }), None).unwrap();
        let (ev, _) = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap();
        assert_eq!(ev["type"], "connected");

        // Trigger remote DTLS close_notify while TWO concurrent next_event readers wait.
        // Exactly one must observe Closed; the other must observe "no handle" (no double Closed, no gap).
        let cid1 = sh.start_call("webrtc.next_event", json!({ "id": id }), None);
        let cid2 = sh.start_call("webrtc.next_event", json!({ "id": id }), None);
        close_b.store(true, Ordering::Release);
        let start = Instant::now();
        let r1 = sh.wait_call(cid1, "webrtc.next_event");
        let r2 = sh.wait_call(cid2, "webrtc.next_event");
        assert!(start.elapsed() < Duration::from_secs(2), "remote close took too long: {:?}", start.elapsed());
        let closed_count = [&r1, &r2].iter().filter(|r| matches!(r, Ok((ev, _)) if ev["type"] == "closed")).count();
        let no_handle_count = [&r1, &r2].iter().filter(|r| matches!(r, Err(e) if e.contains("no handle"))).count();
        assert_eq!(closed_count, 1, "expected exactly one Closed, got r1={r1:?} r2={r2:?}");
        assert_eq!(no_handle_count, 1, "expected exactly one no handle, got r1={r1:?} r2={r2:?}");

        wait_active_zero();
        let live_handles = sh.shell.inner.handles.lock().unwrap().values().filter(|h| matches!(h, Handle::WebRtc(_))).count();
        assert_eq!(live_handles, 0, "remote-closed handle must be removed without explicit webrtc.close");
        // Subsequent audio_in and next_event must fail cleanly after terminal Closed was consumed.
        let err = sh.call("webrtc.audio_in", json!({ "id": id, "sampleRate": 24_000 }), Some(vec![0u8; 4])).unwrap_err();
        assert!(err.contains("no handle"), "unexpected error: {err}");
        let err2 = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap_err();
        assert!(err2.contains("no handle"), "unexpected error: {err2}");

        peer_b_thread.join().unwrap();
    }

    #[test]
    fn webrtc_close_never_resurrects_closed_event() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let sh = TestShell::new();
        let (offered, _) = sh.call("webrtc.offer", json!({}), None).unwrap();
        let id = offered["id"].as_u64().unwrap();
        sh.call("webrtc.close", json!({ "id": id }), None).unwrap();
        wait_active_zero();
        let err = sh.call("webrtc.next_event", json!({ "id": id }), None).unwrap_err();
        assert!(err.contains("no handle"), "close must never resurrect Closed, got: {err}");
    }

    #[tokio::test]
    async fn next_event_notify_enabled_before_pop_never_misses_wakeup() {
        let events = Arc::new(Mutex::new(EventQueue::new()));
        let notify = Arc::new(Notify::new());

        // Exact ordering of `webrtc_next_event`: register + enable BEFORE popping.
        let mut fut = Box::pin(notify.clone().notified_owned());
        fut.as_mut().enable();
        assert!(events.lock().unwrap().pop().is_none());

        // Producer pushes and notifies after empty pop, before `.await`.
        push_connected(&events, &notify);

        tokio::time::timeout(Duration::from_millis(200), fut)
            .await
            .expect("notified waiter must already be ready with zero missed wakeup");
        assert!(matches!(events.lock().unwrap().pop(), Some(WebRtcEvent::Connected)));
    }
}
