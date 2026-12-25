//! A remote screen's picture and sound as QUIC datagrams beside its stream (client/core-ts screen-frames.ts, Wire):
//! each video and audio frame the station writes on a view's stream goes instead as datagrams on the stream's
//! connection, cut into shards with Reed-Solomon parity (GF(2^8), a systematic Cauchy code), so a shard lost on the way
//! is made again from the others at once instead of waiting a round trip for QUIC to send it again, and a frame that
//! cannot be made whole is passed over rather than holding every frame after it. The rest (configs, states, the
//! clipboard, what the client sends) stays on the stream, in order.
//!
//! Shared by the native shell (`istream.*`: the apps receive, a MoonBit station or front sends) and the station's
//! addon (station/native/mesh: a station in TypeScript sends, a Node client receives), which takes this file by path.
//!
//! Both ends agree on it in the view's head (client/core-ts station/mesh-wire.ts `screen`): the client offers a token it
//! already routes its connection's datagrams to (`datagrams`), and the station that sends its frames so says
//! `x-screen-dgram` with it in its reply. A client or a station from before, a way with no datagrams (the browser's
//! iroh) or with too small ones, goes on the stream as before.
//!
//! A datagram: `HEADER_LEN` bytes, then one shard.
//! - 0: `MAGIC` (other datagrams on the connection, `conn.answers`' one byte, are passed over)
//! - 1: the frame's kind (bits 0..2: 2 video, 6 audio), bit 3 a key frame, bit 4 the previous audio packet carried too
//! - 2..6: the view's token (u32, big-endian, not 0)
//! - 6: how many configs of its kind the stream had carried when it was sent (`FRAME_CONFIG`, `FRAME_AUDIO_CONFIG`)
//! - 7..11: the frame's number among its kind's, from 1
//! - 11, 12: which block of the frame, of how many (a frame of more than `MAX_K` shards is cut into blocks)
//! - 13, 14: the block's data shards (k, 1..=MAX_K) and parity shards (m, 0..=MAX_M)
//! - 15: which shard: below k the block's bytes (their length first, u16 big-endian), from k on its parity
//!
//! The receiving end says back, about every `REPORT_EVERY`, the share of the frames' shards that did not come (a
//! datagram of `REPORT_LEN` bytes: `MAGIC`, `KIND_REPORT`, the view's token, the loss in millionths and the shards it
//! counts, each u32 big-endian, then two 0 bytes), which the sending end makes its parity for: QUIC does not count a
//! datagram lost as it does a packet of a stream, so the connection's own counters barely see the frames' loss. An end
//! from before passes the report over (no head of a frame is that short), and one that says none is sent for by the
//! connection's counters alone.
//!
//! The receiving end gives a frame on only in an order the decoder can take: a frame of the configs the stream has
//! carried (one of a config still coming waits for it), a key frame as soon as it is whole (whatever came before it no
//! longer matters), a frame after it only once the one before it was given. One that cannot be had (more shards lost
//! than its parity makes again) is never given: the frames after it waiting on it are dropped with it and the station
//! asked for a key frame (`KEYFRAME`, on the stream) instead of a picture made of a frame's missing references.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};
use std::time::Duration;

use bytes::Bytes;
use iroh::endpoint::{Connection, SendDatagramError, SendStream};
use tokio::sync::mpsc;
use tokio::time::Instant;

pub(crate) const MAGIC: u8 = 0x53;
pub(crate) const HEADER_LEN: usize = 16;
/// The most data and parity shards of a block.
pub(crate) const MAX_K: usize = 48;
pub(crate) const MAX_M: usize = 24;
/// The most bytes of a frame a shard carries: under every path's MTU with room to spare (a relay's way).
const SHARD_MOST: usize = 1120;
/// A connection whose datagrams are smaller than this sends its frames on the stream.
pub(crate) const DATAGRAM_LEAST: usize = 1024;

const FRAME_CONFIG: u8 = 1;
const FRAME_VIDEO: u8 = 2;
const FRAME_AUDIO_CONFIG: u8 = 5;
const FRAME_AUDIO: u8 = 6;
/// Client -> station frame kind for screen input JSON (screen-frames.ts INPUT).
pub(crate) const FRAME_INPUT: u8 = 16;
/// Client -> station frame kind for acknowledging a decoded/displayed video frame (screen-frames.ts ACK).
pub(crate) const FRAME_ACK: u8 = 17;
/// What the client asks of the station when a frame could not be had (client/core-ts screen-frames.ts KEYFRAME).
pub(crate) const KEYFRAME_FRAME: [u8; 5] = [18, 0, 0, 0, 0];
/// A frame longer than this is no frame (screen-frames.ts MAX_FRAME): the stream is out of step, nothing is taken off it.
const FRAME_MAX: usize = 64 * 1024 * 1024;

const FLAG_KEY: u8 = 0x08;
const FLAG_RED: u8 = 0x10;
/// Bit 5 of `Head` flags: sender understands `KIND_ACK` datagrams (older `Head::of` ignores bits 5..7).
const FLAG_ACK: u8 = 0x20;
/// Bit 6 of `Head` flags: sender caches recent video data shards and answers `KIND_NACK` datagrams (older `Head::of`
/// ignores bits 5..7; older senders never set bit 6 so receivers stay silent).
const FLAG_NACK: u8 = 0x40;
/// Bit 7 of `Head` flags: marks a retransmitted (RTX) datagram for exact loss attribution on the receiver.
const FLAG_RTX: u8 = 0x80;

/// Frames of a kind kept while not yet given (the newest; the oldest goes first).
const WINDOW: usize = 16;
/// Adaptive wait bounds for an in-flight frame when a later frame arrives whole: starts at `GAP_WAIT_MIN` on a clean
/// link and expands up to `GAP_WAIT_MAX` under metro-network reordering/jitter.
const GAP_WAIT_MIN: Duration = Duration::from_millis(12);
const GAP_WAIT_MAX: Duration = Duration::from_millis(45);
/// How long an incomplete frame with no new shards arriving is waited for when nothing after it came.
const STALE: Duration = Duration::from_millis(80);
/// Hard upper bound on total time an incomplete P-frame may be waited for even if shards trickle in.
const STALE_MAX: Duration = Duration::from_millis(120);
/// Hard upper bound for an actively-arriving keyframe (a 4K keyframe of 400-800 KB on a 20-30 Mbps link takes
/// 150-300 ms just to serialize; killing it at 120 ms causes an infinite keyframe-request stall).
const STALE_MAX_KEY: Duration = Duration::from_millis(400);
/// A config came but no frame of it arrived at all. With no shards there is no other way to detect its loss.
const FIRST_FRAME_WAIT: Duration = Duration::from_secs(2);
/// Key frames asked for no more often than this (prevents keyframe storms under transient jitter).
const KEYFRAME_EVERY: Duration = Duration::from_millis(300);
/// A key frame asked for and not come whole this long after (lost itself, and the screen still: no frame after it to
/// ask again on) is asked for again.
const KEYFRAME_RETRY: Duration = Duration::from_millis(500);
/// Smooth micro-pacing for medium/large frames: small frames (`<= PACE_SMALL` shards) go immediately with zero delay;
/// larger frames spread in micro-batches of `PACE_BATCH` shards across a linear time budget (`PACE_US_PER_SHARD` per
/// shard, capped at `PACE_MOST` for P-frames, `PACE_MOST_KEY` for normal keyframes, and `PACE_MOST_KEY_LARGE` for
/// oversized 4K keyframes exceeding `PACE_LARGE_KEY_SHARDS`) using deadline pacing so actual `send_datagram_wait`
/// latency is deducted automatically.
const PACE_SMALL: usize = 8;
const PACE_BATCH: usize = 6;
const PACE_US_PER_SHARD: u64 = 75;
const PACE_MOST: Duration = Duration::from_millis(6);
const PACE_MOST_KEY: Duration = Duration::from_millis(10);
const PACE_LARGE_KEY_SHARDS: usize = 160;
const PACE_MOST_KEY_LARGE: Duration = Duration::from_millis(30);
const PACE_EVERY: usize = 32;
#[cfg(test)]
const PACE_BEFORE_MOST: Duration = Duration::from_millis(4);
/// Loss rate below which a link is treated as a clean LAN (bypassing RS parity encoding when no recent burst loss).
const CLEAN_LAN_LOSS: f64 = 0.001;
/// Active path RTT above which a link is treated as WAN/metro and never eligible for clean-LAN zero-parity bypass.
const CLEAN_LAN_RTT: Duration = Duration::from_millis(20);
/// Cutoff on active path RTT used for receiver recovery timers: at `<= 180 ms`, interior NACK #1 arrives at
/// `<= 185 ms` and narrowband tail NACK #1 (`tail_grace <= 45 ms`) arrives at `<= 225 ms < RTX_MAX_AGE (250 ms)`;
/// above `180 ms`, NACK + RTX cannot reliably beat `RTX_MAX_AGE`, so the receiver falls back to baseline timers.
const WAN_RTT_CAP: Duration = Duration::from_millis(180);
/// Cooldown after observing loss >= `CLEAN_LAN_LOSS` before re-entering clean-LAN zero-parity bypass.
const CLEAN_LAN_COOLDOWN: Duration = Duration::from_secs(5);
/// How often the link's loss is read again for the parity a frame gets.
const LOSS_EVERY: Duration = Duration::from_millis(200);
/// Unreliable client -> station ACK datagram: `[MAGIC, KIND_ACK, token(4 BE), ts_us(8 BE), wait_us(4 BE)]`.
const KIND_ACK: u8 = 5;
pub(crate) const ACK_LEN: usize = 18;
/// The receiving end's report of the loss its frames' shards had (the module's head).
const KIND_REPORT: u8 = 7;
pub(crate) const REPORT_LEN: usize = 16;
/// Compact receiver -> sender packet-level NACK datagram:
/// `[MAGIC, KIND_NACK, token(4 BE), seq(4 BE), block(1), count(1), shard_idx(1)..]`.
/// `KIND_NACK & 7 == 0`, so older `Head::of` / `report_of` / `ack_of` ignore it cleanly.
const KIND_NACK: u8 = 8;
const NACK_HEAD_LEN: usize = 12;
const NACK_MAX_INDICES: usize = 16;
/// Compact station -> client capability advertisement datagram:
/// `[MAGIC, KIND_CAPS, token(4 BE), caps(4 BE)]`.
/// `KIND_CAPS & 7 == 0`, so older `Head::of` / `report_of` / `ack_of` / `nack_of` ignore it cleanly.
const KIND_CAPS: u8 = 16;
pub(crate) const CAPS_LEN: usize = 10;
/// Capability bit 0: station accepts unreliable 18-byte `KIND_POINTER` hover datagrams.
pub(crate) const CAP_POINTER: u32 = 1 << 0;
/// Compact client -> station absolute hover pointer datagram:
/// `[MAGIC, KIND_POINTER, token(4 BE), epoch(4 BE), seq(4 BE), x_u16(2 BE), y_u16(2 BE)]`.
/// `KIND_POINTER & 7 == 0`, so older `Head::of` / `report_of` / `ack_of` / `nack_of` ignore it cleanly.
const KIND_POINTER: u8 = 24;
pub(crate) const POINTER_LEN: usize = 18;
/// Maximum causal epochs ahead of `station_epoch` that `PointerSlot` buffers before dropping as absurd.
const MAX_POINTER_EPOCH_AHEAD: i32 = 1024;
/// Short reorder grace before requesting retransmission of a missing shard (far earlier than `GAP_WAIT_MAX`).
const NACK_GRACE: Duration = Duration::from_millis(5);
/// Adaptive tail-shard grace bounds: starts at 20 ms (above 1 Mbps / 800 kbps shard spacing) and expands up to 45 ms
/// on narrowband links (~400 kbps) so normal serialization intervals never trigger false NACK/RTX storms.
const NACK_TAIL_GRACE_MIN: Duration = Duration::from_millis(20);
const NACK_TAIL_GRACE_MAX: Duration = Duration::from_millis(45);
/// Minimum interval before sending a second NACK for the same block.
const NACK_RETRY: Duration = Duration::from_millis(25);
/// Maximum NACKs emitted per block.
const NACK_MAX_PER_BLOCK: u8 = 2;
/// Per-view NACK rate limit window and cap to prevent feedback storms.
const NACK_RATE_WINDOW: Duration = Duration::from_millis(100);
const NACK_RATE_MAX: usize = 16;
/// Maximum time a frame with an in-flight NACK is kept alive waiting for RTX before falling back to `give_up`.
const NACK_WAIT_MAX: Duration = Duration::from_millis(55);
/// Bounded sender-side RTX ring limits: max retention age (250 ms) and max total payload bytes (2 MiB).
const RTX_MAX_AGE: Duration = Duration::from_millis(250);
const RTX_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Rolling budget window capping retransmitted shards to <= 25% of regular send rate.
const RTX_BUDGET_WINDOW: Duration = Duration::from_millis(250);
/// Per-shard retransmission cooldown preventing duplicate NACK bursts from resending the same shard immediately.
const RTX_SHARD_COOLDOWN: Duration = Duration::from_millis(15);
/// How often the receiving end says the loss, while frames come (sooner with fewer than `REPORT_LEAST` shards counted
/// only once `REPORT_LONGEST` has gone).
const REPORT_EVERY: Duration = Duration::from_millis(250);
const REPORT_LEAST: u64 = 32;
const REPORT_LONGEST: Duration = Duration::from_secs(1);
/// A report heard is taken this long (the receiving end stopped saying: frames stopped, or it went).
const REPORT_FRESH: Duration = Duration::from_secs(2);
/// A block not whole when its frame is let go, first seen this long before: its shards still to come are lost too (a
/// frame's go out within `PACE_MOST`); one younger counts only what is missing below the last that came.
const SETTLED: Duration = Duration::from_millis(10);

// ---- GF(2^8), the polynomial 0x11d ----

const fn gf_tables() -> ([u8; 512], [u8; 256]) {
    let mut exp = [0u8; 512];
    let mut log = [0u8; 256];
    let mut x: u16 = 1;
    let mut i = 0;
    while i < 255 {
        exp[i] = x as u8;
        log[x as usize] = i as u8;
        x <<= 1;
        if x & 0x100 != 0 {
            x ^= 0x11d;
        }
        i += 1;
    }
    while i < 512 {
        exp[i] = exp[i - 255];
        i += 1;
    }
    (exp, log)
}

const GF_TABLES: ([u8; 512], [u8; 256]) = gf_tables();

const fn gf_mul_const(a: u8, b: u8) -> u8 {
    if a == 0 || b == 0 {
        return 0;
    }
    GF_TABLES.0[GF_TABLES.1[a as usize] as usize + GF_TABLES.1[b as usize] as usize]
}

fn gf_mul(a: u8, b: u8) -> u8 {
    gf_mul_const(a, b)
}

/// `a`'s inverse (`a` not 0).
fn gf_inv(a: u8) -> u8 {
    GF_TABLES.0[255 - GF_TABLES.1[a as usize] as usize]
}

/// Legacy 64 KiB full-byte LUT, kept in tests for exact byte-for-byte equivalence and throughput comparison.
#[cfg(test)]
fn mul_table() -> &'static [[u8; 256]; 256] {
    static TABLE: OnceLock<Box<[[u8; 256]; 256]>> = OnceLock::new();
    TABLE.get_or_init(|| {
        let mut t = Box::new([[0u8; 256]; 256]);
        for a in 0..256 {
            for b in 0..256 {
                t[a][b] = gf_mul(a as u8, b as u8);
            }
        }
        t
    })
}

/// Reference scalar 64 KiB LUT `dst += c * src` for tests and throughput benchmarking.
#[cfg(test)]
fn mul_acc_scalar_lut(dst: &mut [u8], src: &[u8], c: u8) {
    match c {
        0 => {}
        1 => dst.iter_mut().zip(src).for_each(|(d, s)| *d ^= s),
        _ => {
            let row = &mul_table()[c as usize];
            dst.iter_mut().zip(src).for_each(|(d, s)| *d ^= row[*s as usize]);
        }
    }
}

/// Isolated 4-bit split-nibble GF(2^8) SIMD multiply-accumulate (`AVX2` / `SSSE3` on x86_64, `NEON` on aarch64,
/// with scalar nibble fallback). All `unsafe` in `screen_dgram.rs` lives strictly inside this module.
mod gf256_simd {
    use super::gf_mul_const;

    const fn build_split_tables() -> [([u8; 16], [u8; 16]); 256] {
        let mut tables = [([0u8; 16], [0u8; 16]); 256];
        let mut c = 0usize;
        while c < 256 {
            let mut lo = [0u8; 16];
            let mut hi = [0u8; 16];
            let mut n = 0usize;
            while n < 16 {
                lo[n] = gf_mul_const(c as u8, n as u8);
                hi[n] = gf_mul_const(c as u8, (n << 4) as u8);
                n += 1;
            }
            tables[c] = (lo, hi);
            c += 1;
        }
        tables
    }

    static SPLIT_TABLES: [([u8; 16], [u8; 16]); 256] = build_split_tables();

    #[inline]
    fn mul_acc_nibble_scalar(dst: &mut [u8], src: &[u8], lo: &[u8; 16], hi: &[u8; 16]) {
        for (d, &s) in dst.iter_mut().zip(src.iter()) {
            *d ^= lo[(s & 0x0f) as usize] ^ hi[(s >> 4) as usize];
        }
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    unsafe fn mul_acc_avx2(dst: &mut [u8], src: &[u8], lo: &[u8; 16], hi: &[u8; 16]) {
        use std::arch::x86_64::*;
        let len = dst.len().min(src.len());
        let lo_128 = unsafe { _mm_loadu_si128(lo.as_ptr() as *const __m128i) };
        let hi_128 = unsafe { _mm_loadu_si128(hi.as_ptr() as *const __m128i) };
        let lo_256 = _mm256_broadcastsi128_si256(lo_128);
        let hi_256 = _mm256_broadcastsi128_si256(hi_128);
        let mask_256 = _mm256_set1_epi8(0x0f);
        let mut i = 0usize;
        while i + 32 <= len {
            let v = unsafe { _mm256_loadu_si256(src.as_ptr().add(i) as *const __m256i) };
            let v_lo = _mm256_and_si256(v, mask_256);
            let v_hi = _mm256_and_si256(_mm256_srli_epi16(v, 4), mask_256);
            let prod = _mm256_xor_si256(_mm256_shuffle_epi8(lo_256, v_lo), _mm256_shuffle_epi8(hi_256, v_hi));
            let d = unsafe { _mm256_loadu_si256(dst.as_ptr().add(i) as *const __m256i) };
            unsafe { _mm256_storeu_si256(dst.as_mut_ptr().add(i) as *mut __m256i, _mm256_xor_si256(d, prod)) };
            i += 32;
        }
        if i + 16 <= len {
            let mask_128 = _mm_set1_epi8(0x0f);
            let v = unsafe { _mm_loadu_si128(src.as_ptr().add(i) as *const __m128i) };
            let v_lo = _mm_and_si128(v, mask_128);
            let v_hi = _mm_and_si128(_mm_srli_epi16(v, 4), mask_128);
            let prod = _mm_xor_si128(_mm_shuffle_epi8(lo_128, v_lo), _mm_shuffle_epi8(hi_128, v_hi));
            let d = unsafe { _mm_loadu_si128(dst.as_ptr().add(i) as *const __m128i) };
            unsafe { _mm_storeu_si128(dst.as_mut_ptr().add(i) as *mut __m128i, _mm_xor_si128(d, prod)) };
            i += 16;
        }
        if i < len {
            mul_acc_nibble_scalar(&mut dst[i..len], &src[i..len], lo, hi);
        }
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "ssse3")]
    unsafe fn mul_acc_ssse3(dst: &mut [u8], src: &[u8], lo: &[u8; 16], hi: &[u8; 16]) {
        use std::arch::x86_64::*;
        let len = dst.len().min(src.len());
        let lo_128 = unsafe { _mm_loadu_si128(lo.as_ptr() as *const __m128i) };
        let hi_128 = unsafe { _mm_loadu_si128(hi.as_ptr() as *const __m128i) };
        let mask_128 = _mm_set1_epi8(0x0f);
        let mut i = 0usize;
        while i + 16 <= len {
            let v = unsafe { _mm_loadu_si128(src.as_ptr().add(i) as *const __m128i) };
            let v_lo = _mm_and_si128(v, mask_128);
            let v_hi = _mm_and_si128(_mm_srli_epi16(v, 4), mask_128);
            let prod = _mm_xor_si128(_mm_shuffle_epi8(lo_128, v_lo), _mm_shuffle_epi8(hi_128, v_hi));
            let d = unsafe { _mm_loadu_si128(dst.as_ptr().add(i) as *const __m128i) };
            unsafe { _mm_storeu_si128(dst.as_mut_ptr().add(i) as *mut __m128i, _mm_xor_si128(d, prod)) };
            i += 16;
        }
        if i < len {
            mul_acc_nibble_scalar(&mut dst[i..len], &src[i..len], lo, hi);
        }
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    unsafe fn xor_acc_avx2(dst: &mut [u8], src: &[u8]) {
        use std::arch::x86_64::*;
        let len = dst.len().min(src.len());
        let mut i = 0usize;
        while i + 32 <= len {
            let d = unsafe { _mm256_loadu_si256(dst.as_ptr().add(i) as *const __m256i) };
            let s = unsafe { _mm256_loadu_si256(src.as_ptr().add(i) as *const __m256i) };
            unsafe { _mm256_storeu_si256(dst.as_mut_ptr().add(i) as *mut __m256i, _mm256_xor_si256(d, s)) };
            i += 32;
        }
        for j in i..len {
            dst[j] ^= src[j];
        }
    }

    #[cfg(target_arch = "aarch64")]
    #[target_feature(enable = "neon")]
    unsafe fn mul_acc_neon(dst: &mut [u8], src: &[u8], lo: &[u8; 16], hi: &[u8; 16]) {
        use std::arch::aarch64::*;
        let len = dst.len().min(src.len());
        let lo_v = unsafe { vld1q_u8(lo.as_ptr()) };
        let hi_v = unsafe { vld1q_u8(hi.as_ptr()) };
        let mask = vdupq_n_u8(0x0f);
        let mut i = 0usize;
        while i + 16 <= len {
            let v = unsafe { vld1q_u8(src.as_ptr().add(i)) };
            let v_lo = vandq_u8(v, mask);
            let v_hi = vshrq_n_u8(v, 4);
            let prod = veorq_u8(vqtbl1q_u8(lo_v, v_lo), vqtbl1q_u8(hi_v, v_hi));
            let d = unsafe { vld1q_u8(dst.as_ptr().add(i)) };
            unsafe { vst1q_u8(dst.as_mut_ptr().add(i), veorq_u8(d, prod)) };
            i += 16;
        }
        if i < len {
            mul_acc_nibble_scalar(&mut dst[i..len], &src[i..len], lo, hi);
        }
    }

    pub(super) fn mul_acc(dst: &mut [u8], src: &[u8], c: u8) {
        let len = dst.len().min(src.len());
        if len == 0 || c == 0 {
            return;
        }
        if c == 1 {
            #[cfg(target_arch = "x86_64")]
            if std::arch::is_x86_feature_detected!("avx2") {
                unsafe { xor_acc_avx2(&mut dst[..len], &src[..len]) };
                return;
            }
            dst[..len].iter_mut().zip(&src[..len]).for_each(|(d, s)| *d ^= s);
            return;
        }
        let (lo, hi) = &SPLIT_TABLES[c as usize];
        #[cfg(target_arch = "x86_64")]
        {
            if std::arch::is_x86_feature_detected!("avx2") {
                unsafe { mul_acc_avx2(&mut dst[..len], &src[..len], lo, hi) };
                return;
            }
            if std::arch::is_x86_feature_detected!("ssse3") {
                unsafe { mul_acc_ssse3(&mut dst[..len], &src[..len], lo, hi) };
                return;
            }
        }
        #[cfg(target_arch = "aarch64")]
        {
            unsafe { mul_acc_neon(&mut dst[..len], &src[..len], lo, hi) };
            return;
        }
        #[allow(unreachable_code)]
        mul_acc_nibble_scalar(&mut dst[..len], &src[..len], lo, hi);
    }

    #[cfg(test)]
    pub(super) fn active_backend() -> &'static str {
        #[cfg(target_arch = "x86_64")]
        {
            if std::arch::is_x86_feature_detected!("avx2") {
                return "avx2";
            }
            if std::arch::is_x86_feature_detected!("ssse3") {
                return "ssse3";
            }
        }
        #[cfg(target_arch = "aarch64")]
        {
            return "neon";
        }
        #[allow(unreachable_code)]
        "scalar"
    }
}

/// `dst += c * src` in GF(2^8), using SIMD split-nibble lookup when available.
fn mul_acc(dst: &mut [u8], src: &[u8], c: u8) {
    gf256_simd::mul_acc(dst, src, c);
}

/// Parity row `i`'s factor of data shard `j`, of a block of `k`: a Cauchy matrix's, 1 / (x_i + y_j) with x_i = k + i
/// and y_j = j (all different), so every square part of it, and so of the identity over it, can be inverted: any k of
/// the k + m shards make the block again.
fn cauchy(i: usize, j: usize, k: usize) -> u8 {
    gf_inv(((k + i) as u8) ^ (j as u8))
}

/// The `m` parity shards of `data` (shards of one length).
pub(crate) fn rs_encode(data: &[Vec<u8>], m: usize) -> Vec<Vec<u8>> {
    let (k, len) = (data.len(), data.first().map_or(0, Vec::len));
    (0..m)
        .map(|i| {
            let mut p = vec![0u8; len];
            for (j, d) in data.iter().enumerate() {
                mul_acc(&mut p, d, cauchy(i, j, k));
            }
            p
        })
        .collect()
}

/// The `k` data shards of a block of `k + m`, from those that came (`shards[i]`, each `len` long): None while fewer
/// than `k` came.
pub(crate) fn rs_decode(k: usize, shards: &[Option<Vec<u8>>], len: usize) -> Option<Vec<Vec<u8>>> {
    if shards.iter().take(k).all(Option::is_some) {
        return Some(shards[..k].iter().map(|s| s.clone().unwrap()).collect());
    }
    // k of them, data first
    let chosen: Vec<usize> = (0..shards.len()).filter(|&i| shards[i].is_some()).take(k).collect();
    if chosen.len() < k {
        return None;
    }
    // the rows of the chosen shards, inverted (Gauss-Jordan)
    let mut a: Vec<Vec<u8>> = chosen.iter().map(|&i| (0..k).map(|j| if i < k { (i == j) as u8 } else { cauchy(i - k, j, k) }).collect()).collect();
    let mut inv: Vec<Vec<u8>> = (0..k).map(|i| (0..k).map(|j| (i == j) as u8).collect()).collect();
    for col in 0..k {
        let pivot = (col..k).find(|&r| a[r][col] != 0)?;
        a.swap(col, pivot);
        inv.swap(col, pivot);
        let scale = gf_inv(a[col][col]);
        for j in 0..k {
            a[col][j] = gf_mul(a[col][j], scale);
            inv[col][j] = gf_mul(inv[col][j], scale);
        }
        for r in 0..k {
            let f = a[r][col];
            if r != col && f != 0 {
                for j in 0..k {
                    a[r][j] ^= gf_mul(f, a[col][j]);
                    inv[r][j] ^= gf_mul(f, inv[col][j]);
                }
            }
        }
    }
    let mut out = Vec::with_capacity(k);
    for j in 0..k {
        match &shards[j] {
            Some(s) => out.push(s.clone()),
            None => {
                let mut d = vec![0u8; len];
                for (c, &i) in chosen.iter().enumerate() {
                    mul_acc(&mut d, shards[i].as_ref().unwrap(), inv[j][c]);
                }
                out.push(d);
            }
        }
    }
    Some(out)
}

// ---- What is sent ----

/// A datagram's head.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Head {
    pub(crate) kind: u8,
    pub(crate) key: bool,
    pub(crate) red: bool,
    pub(crate) ack_cap: bool,
    pub(crate) nack_cap: bool,
    pub(crate) rtx: bool,
    pub(crate) token: u32,
    pub(crate) epoch: u8,
    pub(crate) seq: u32,
    pub(crate) block: u8,
    pub(crate) blocks: u8,
    pub(crate) k: u8,
    pub(crate) m: u8,
    pub(crate) shard: u8,
}

impl Head {
    fn put(&self, out: &mut Vec<u8>) {
        out.push(MAGIC);
        out.push(
            (self.kind & 7)
                | if self.key { FLAG_KEY } else { 0 }
                | if self.red { FLAG_RED } else { 0 }
                | if self.ack_cap { FLAG_ACK } else { 0 }
                | if self.nack_cap { FLAG_NACK } else { 0 }
                | if self.rtx { FLAG_RTX } else { 0 },
        );
        out.extend(self.token.to_be_bytes());
        out.push(self.epoch);
        out.extend(self.seq.to_be_bytes());
        out.extend([self.block, self.blocks, self.k, self.m, self.shard]);
    }

    /// One of this protocol's heads, sound (None: another datagram, or one that is not).
    pub(crate) fn of(d: &[u8]) -> Option<Head> {
        if d.len() <= HEADER_LEN || d[0] != MAGIC {
            return None;
        }
        let h = Head {
            kind: d[1] & 7,
            key: d[1] & FLAG_KEY != 0,
            red: d[1] & FLAG_RED != 0,
            ack_cap: d[1] & FLAG_ACK != 0,
            nack_cap: d[1] & FLAG_NACK != 0,
            rtx: d[1] & FLAG_RTX != 0,
            token: u32::from_be_bytes([d[2], d[3], d[4], d[5]]),
            epoch: d[6],
            seq: u32::from_be_bytes([d[7], d[8], d[9], d[10]]),
            block: d[11],
            blocks: d[12],
            k: d[13],
            m: d[14],
            shard: d[15],
        };
        let sound = (h.kind == FRAME_VIDEO || h.kind == FRAME_AUDIO)
            && h.token != 0
            && h.seq != 0
            && h.blocks >= 1
            && h.block < h.blocks
            && (1..=MAX_K as u8).contains(&h.k)
            && h.m <= MAX_M as u8
            && h.shard < h.k + h.m;
        sound.then_some(h)
    }
}

/// The parity a block of `k` data shards gets on a link that loses `loss` of its packets lately. On a clean LAN
/// (`loss < CLEAN_LAN_LOSS`, with no recent burst loss), returns `0` to bypass RS parity encoding and avoid extra
/// CPU/bandwidth overhead. Once any measurable loss is observed (`loss >= CLEAN_LAN_LOSS`), starts at a tenth of `k`
/// (one at least) and a key frame's 15% (two at least), growing up to 42% of `k` as loss increases (with burst floors
/// at 2% and 4%).
pub(crate) fn parity_for(k: usize, key: bool, loss: f64) -> usize {
    if loss < CLEAN_LAN_LOSS {
        return 0;
    }
    let least = if k <= 1 {
        usize::from(key || loss > 0.0)
    } else if key {
        ((k as f64 * 0.15).ceil() as usize).max(2)
    } else {
        k.div_ceil(10)
    };
    let m = if loss > 0.005 {
        let m = ((k as f64) * (loss * 3.0 + 0.14).clamp(0.16, 0.42)).ceil() as usize;
        let bursts = if loss >= 0.04 && k >= 12 {
            6
        } else if loss >= 0.02 && k >= 4 {
            4.min(k)
        } else {
            0
        };
        m.max(least).max(bursts).max(if key { 2 } else { 1 })
    } else {
        least
    };
    m.min(MAX_M)
}

/// The parity before the receiving end's reports (a test's, to compare with): one on a clean link.
#[cfg(test)]
pub(crate) fn parity_before(k: usize, key: bool, loss: f64) -> usize {
    let m = if loss > 0.005 {
        let m = ((k as f64) * (loss * 2.0 + 0.12).clamp(0.15, 0.35)).ceil() as usize;
        if key { m.max(2) } else { m.max(1) }
    } else if k == 1 {
        usize::from(key || loss > 0.0)
    } else {
        1
    };
    m.min(MAX_M)
}

/// The receiving end's report: the loss its frames' shards had (millionths) of `shards` counted.
pub(crate) fn report_bytes(token: u32, ppm: u32, shards: u32) -> [u8; REPORT_LEN] {
    let mut d = [0u8; REPORT_LEN];
    d[0] = MAGIC;
    d[1] = KIND_REPORT;
    d[2..6].copy_from_slice(&token.to_be_bytes());
    d[6..10].copy_from_slice(&ppm.to_be_bytes());
    d[10..14].copy_from_slice(&shards.to_be_bytes());
    d
}

/// A report's token and loss (millionths), None where `d` is no report.
pub(crate) fn report_of(d: &[u8]) -> Option<(u32, u32)> {
    if d.len() != REPORT_LEN || d[0] != MAGIC || d[1] != KIND_REPORT {
        return None;
    }
    let token = u32::from_be_bytes([d[2], d[3], d[4], d[5]]);
    let ppm = u32::from_be_bytes([d[6], d[7], d[8], d[9]]);
    (token != 0 && ppm <= 1_000_000).then_some((token, ppm))
}

/// An unreliable client -> station ACK datagram (`KIND_ACK`), carrying frame timestamp `ts` (µs) and viewer hold time
/// `wait_us` (µs). Older receivers pass it over (`Head::of` rejects `kind == 5`, `report_of` rejects length/kind).
#[allow(dead_code)] // Used by stillfail-shell (client side); station's stillfail-mesh only reads KIND_ACK.
pub(crate) fn ack_bytes(token: u32, ts: u64, wait_us: u32) -> [u8; ACK_LEN] {
    let mut d = [0u8; ACK_LEN];
    d[0] = MAGIC;
    d[1] = KIND_ACK;
    d[2..6].copy_from_slice(&token.to_be_bytes());
    d[6..14].copy_from_slice(&ts.to_be_bytes());
    d[14..18].copy_from_slice(&wait_us.to_be_bytes());
    d
}

/// Parses a `KIND_ACK` datagram into `(token, ts_us, wait_us)`.
pub(crate) fn ack_of(d: &[u8]) -> Option<(u32, u64, u32)> {
    if d.len() != ACK_LEN || d[0] != MAGIC || d[1] != KIND_ACK {
        return None;
    }
    let token = u32::from_be_bytes([d[2], d[3], d[4], d[5]]);
    if token == 0 {
        return None;
    }
    let ts = u64::from_be_bytes([d[6], d[7], d[8], d[9], d[10], d[11], d[12], d[13]]);
    let wait_us = u32::from_be_bytes([d[14], d[15], d[16], d[17]]);
    Some((token, ts, wait_us))
}

/// Standard stream wire format for `KIND.ack` carrying `(ts, wait_us)`: 17 bytes `[17, 0,0,0,12, ts(8 BE), wait_us(4 BE)]`.
pub(crate) fn ack_frame_bytes(ts: u64, wait_us: u32) -> [u8; 17] {
    let mut f = [0u8; 17];
    f[0] = FRAME_ACK;
    f[1..5].copy_from_slice(&12u32.to_be_bytes());
    f[5..13].copy_from_slice(&ts.to_be_bytes());
    f[13..17].copy_from_slice(&wait_us.to_be_bytes());
    f
}

/// Builds a 10-byte `KIND_CAPS` datagram advertising station capabilities (`caps` bitmask) for `token`.
pub(crate) fn caps_bytes(token: u32, caps: u32) -> [u8; CAPS_LEN] {
    let mut d = [0u8; CAPS_LEN];
    d[0] = MAGIC;
    d[1] = KIND_CAPS;
    d[2..6].copy_from_slice(&token.to_be_bytes());
    d[6..10].copy_from_slice(&caps.to_be_bytes());
    d
}

/// Parses a `KIND_CAPS` datagram into `(token, caps)`.
pub(crate) fn caps_of(d: &[u8]) -> Option<(u32, u32)> {
    if d.len() != CAPS_LEN || d[0] != MAGIC || d[1] != KIND_CAPS {
        return None;
    }
    let token = u32::from_be_bytes([d[2], d[3], d[4], d[5]]);
    if token == 0 {
        return None;
    }
    let caps = u32::from_be_bytes([d[6], d[7], d[8], d[9]]);
    Some((token, caps))
}

/// Builds an 18-byte `KIND_POINTER` datagram carrying causal `(epoch, seq)` and quantized `(x_u16, y_u16)`.
#[allow(dead_code)] // Used by stillfail-shell (client side); station's stillfail-mesh only reads KIND_POINTER.
pub(crate) fn pointer_bytes(token: u32, epoch: u32, seq: u32, x_u16: u16, y_u16: u16) -> [u8; POINTER_LEN] {
    let mut d = [0u8; POINTER_LEN];
    d[0] = MAGIC;
    d[1] = KIND_POINTER;
    d[2..6].copy_from_slice(&token.to_be_bytes());
    d[6..10].copy_from_slice(&epoch.to_be_bytes());
    d[10..14].copy_from_slice(&seq.to_be_bytes());
    d[14..16].copy_from_slice(&x_u16.to_be_bytes());
    d[16..18].copy_from_slice(&y_u16.to_be_bytes());
    d
}

/// Parses an 18-byte `KIND_POINTER` datagram into `(token, epoch, seq, x_u16, y_u16)`.
pub(crate) fn pointer_of(d: &[u8]) -> Option<(u32, u32, u32, u16, u16)> {
    if d.len() != POINTER_LEN || d[0] != MAGIC || d[1] != KIND_POINTER {
        return None;
    }
    let token = u32::from_be_bytes([d[2], d[3], d[4], d[5]]);
    if token == 0 {
        return None;
    }
    let epoch = u32::from_be_bytes([d[6], d[7], d[8], d[9]]);
    let seq = u32::from_be_bytes([d[10], d[11], d[12], d[13]]);
    let x_u16 = u16::from_be_bytes([d[14], d[15]]);
    let y_u16 = u16::from_be_bytes([d[16], d[17]]);
    Some((token, epoch, seq, x_u16, y_u16))
}

fn format_unit_u16(v: u16, out: &mut String) {
    use std::fmt::Write as _;
    if v == 0 {
        out.push('0');
    } else if v == u16::MAX {
        out.push('1');
    } else {
        let _ = write!(out, "{:.6}", f64::from(v) / 65535.0);
    }
}

/// Standard stream wire format for `FRAME_INPUT` carrying an absolute hover move reconstructed from `(x_u16, y_u16)`.
pub(crate) fn pointer_frame_bytes(x_u16: u16, y_u16: u16) -> Vec<u8> {
    let mut json = String::with_capacity(64);
    json.push_str("{\"t\":\"pointer\",\"kind\":\"move\",\"x\":");
    format_unit_u16(x_u16, &mut json);
    json.push_str(",\"y\":");
    format_unit_u16(y_u16, &mut json);
    json.push_str(",\"buttons\":0}");
    let bytes = json.as_bytes();
    let mut f = Vec::with_capacity(5 + bytes.len());
    f.push(FRAME_INPUT);
    f.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    f.extend_from_slice(bytes);
    f
}

/// Builds a compact `KIND_NACK` datagram requesting missing data shards (`0..MAX_K`) of `(seq, block)`.
pub(crate) fn nack_bytes(token: u32, seq: u32, block: u8, shards: &[u8]) -> Option<Vec<u8>> {
    if token == 0 || seq == 0 || block == u8::MAX || shards.is_empty() || shards.len() > NACK_MAX_INDICES {
        return None;
    }
    let mut out = Vec::with_capacity(NACK_HEAD_LEN + shards.len());
    out.push(MAGIC);
    out.push(KIND_NACK);
    out.extend_from_slice(&token.to_be_bytes());
    out.extend_from_slice(&seq.to_be_bytes());
    out.push(block);
    out.push(shards.len() as u8);
    let mut seen = 0u64;
    for &s in shards {
        if s >= MAX_K as u8 {
            return None;
        }
        let bit = 1u64 << s;
        if seen & bit != 0 {
            return None;
        }
        seen |= bit;
        out.push(s);
    }
    Some(out)
}

/// Parses a `KIND_NACK` datagram into `(token, seq, block, missing_shards)`. Rejects malformed, truncated,
/// oversized, out-of-range, or duplicate-index packets cleanly without panicking.
pub(crate) fn nack_of(d: &[u8]) -> Option<(u32, u32, u8, Vec<u8>)> {
    if d.len() < NACK_HEAD_LEN + 1 || d[0] != MAGIC || d[1] != KIND_NACK {
        return None;
    }
    let token = u32::from_be_bytes([d[2], d[3], d[4], d[5]]);
    let seq = u32::from_be_bytes([d[6], d[7], d[8], d[9]]);
    let block = d[10];
    let count = d[11] as usize;
    if token == 0 || seq == 0 || block == u8::MAX || count == 0 || count > NACK_MAX_INDICES || d.len() != NACK_HEAD_LEN + count {
        return None;
    }
    let mut seen = 0u64;
    let mut shards = Vec::with_capacity(count);
    for &s in &d[NACK_HEAD_LEN..] {
        if s >= MAX_K as u8 {
            return None;
        }
        let bit = 1u64 << s;
        if seen & bit != 0 {
            return None;
        }
        seen |= bit;
        shards.push(s);
    }
    Some((token, seq, block, shards))
}

struct RtxEntry {
    id: u64,
    sent_at: Instant,
    data: Bytes,
    last_rtx: Option<Instant>,
}

#[derive(Default)]
struct RtxState {
    next_id: u64,
    ring: VecDeque<(u64, (u32, u8, u8))>,
    map: HashMap<(u32, u8, u8), RtxEntry>,
    total_bytes: usize,
    regular_times: VecDeque<(Instant, u32)>,
    regular_total: u32,
    rtx_times: VecDeque<(Instant, u32)>,
    rtx_total: u32,
}

fn push_window(q: &mut VecDeque<(Instant, u32)>, total: &mut u32, now: Instant) {
    if let Some(back) = q.back_mut().filter(|(at, _)| *at == now) {
        back.1 = back.1.saturating_add(1);
    } else {
        q.push_back((now, 1));
    }
    *total = total.saturating_add(1);
}

fn prune_window(q: &mut VecDeque<(Instant, u32)>, total: &mut u32, now: Instant) {
    while let Some(&(at, n)) = q.front() {
        if now.saturating_duration_since(at) <= RTX_BUDGET_WINDOW {
            break;
        }
        q.pop_front();
        *total = total.saturating_sub(n);
    }
}

impl RtxState {
    fn evict_expired(&mut self, now: Instant) {
        while let Some(&(id, key)) = self.ring.front() {
            match self.map.get(&key) {
                Some(e) if e.id == id => {
                    if now.saturating_duration_since(e.sent_at) <= RTX_MAX_AGE {
                        break;
                    }
                    self.ring.pop_front();
                    if let Some(old) = self.map.remove(&key) {
                        self.total_bytes = self.total_bytes.saturating_sub(old.data.len());
                    }
                }
                _ => {
                    // Superseded ring slot from a same-key re-insertion: lazily drop in O(1).
                    self.ring.pop_front();
                }
            }
        }
    }
}

/// Strictly bounded sender-side RTX ring (`<= RTX_MAX_AGE` (250 ms) and `<= RTX_MAX_BYTES` (2 MiB), FIFO eviction)
/// with a per-window retransmission budget cap (`<= 25%` of regular send rate) and per-shard cooldown.
#[derive(Default)]
pub(crate) struct RtxCache(StdMutex<RtxState>);

impl RtxCache {
    pub(crate) fn record(&self, seq: u32, block: u8, shard: u8, payload: Option<Bytes>, now: Instant) {
        let mut s = self.0.lock().unwrap();
        let st = &mut *s;
        prune_window(&mut st.regular_times, &mut st.regular_total, now);
        push_window(&mut st.regular_times, &mut st.regular_total, now);
        st.evict_expired(now);
        let Some(data) = payload else { return };
        let len = data.len();
        if len == 0 || len > RTX_MAX_BYTES {
            return;
        }
        let key = (seq, block, shard);
        let prev_last_rtx = st.map.remove(&key).and_then(|prev| {
            st.total_bytes = st.total_bytes.saturating_sub(prev.data.len());
            prev.last_rtx
        });
        while st.total_bytes + len > RTX_MAX_BYTES {
            let Some((id, oldest)) = st.ring.pop_front() else { break };
            if st.map.get(&oldest).is_some_and(|e| e.id == id) {
                if let Some(old) = st.map.remove(&oldest) {
                    st.total_bytes = st.total_bytes.saturating_sub(old.data.len());
                }
            }
        }
        let id = st.next_id;
        st.next_id = st.next_id.wrapping_add(1);
        st.ring.push_back((id, key));
        st.total_bytes += len;
        st.map.insert(key, RtxEntry { id, sent_at: now, data, last_rtx: prev_last_rtx });
        if st.ring.len() > st.map.len().saturating_mul(2).saturating_add(64) {
            let map = &st.map;
            st.ring.retain(|(rid, k)| map.get(k).is_some_and(|e| e.id == *rid));
        }
    }

    pub(crate) fn handle_nack(&self, seq: u32, block: u8, shards: &[u8], now: Instant) -> Vec<Bytes> {
        let mut s = self.0.lock().unwrap();
        let st = &mut *s;
        prune_window(&mut st.regular_times, &mut st.regular_total, now);
        prune_window(&mut st.rtx_times, &mut st.rtx_total, now);
        st.evict_expired(now);
        let max_rtx = st.regular_total / 4;
        let mut out = Vec::new();
        for &shard in shards.iter().take(NACK_MAX_INDICES) {
            if st.rtx_total >= max_rtx {
                break;
            }
            let Some(entry) = st.map.get_mut(&(seq, block, shard)) else { continue };
            if entry.last_rtx.is_some_and(|at| now.saturating_duration_since(at) < RTX_SHARD_COOLDOWN) {
                continue;
            }
            entry.last_rtx = Some(now);
            let mut copy = entry.data.to_vec();
            if copy.len() > 1 {
                copy[1] |= FLAG_RTX;
            }
            push_window(&mut st.rtx_times, &mut st.rtx_total, now);
            out.push(Bytes::from(copy));
        }
        out
    }

    #[cfg(test)]
    pub(crate) fn stats(&self, now: Instant) -> (usize, usize) {
        let mut s = self.0.lock().unwrap();
        s.evict_expired(now);
        (s.map.len(), s.total_bytes)
    }

    #[cfg(test)]
    pub(crate) fn ring_len(&self) -> usize {
        self.0.lock().unwrap().ring.len()
    }
}

struct RtxGuard {
    demux: Arc<Demux>,
    token: u32,
    rtx: Arc<RtxCache>,
}

impl Drop for RtxGuard {
    fn drop(&mut self) {
        let mut nacks = self.demux.nacks.lock().unwrap();
        if nacks.get(&self.token).is_some_and(|r| Arc::ptr_eq(r, &self.rtx)) {
            nacks.remove(&self.token);
        }
    }
}

fn hear_nacks(conn: &Connection, token: u32, rtx: Arc<RtxCache>) -> Option<RtxGuard> {
    if token == 0 {
        return None;
    }
    tokio::runtime::Handle::try_current().ok()?;
    let demux = demux_of(None, conn);
    demux.nacks.lock().unwrap().insert(token, Arc::clone(&rtx));
    Some(RtxGuard { demux, token, rtx })
}

/// The loss a view's receiving end said last, and when it was heard.
#[derive(Default)]
pub(crate) struct PeerLoss(StdMutex<Option<(f64, Instant)>>);

impl PeerLoss {
    fn heard(&self, ppm: u32, now: Instant) {
        *self.0.lock().unwrap() = Some((ppm as f64 / 1_000_000.0, now));
    }

    /// The loss said within `REPORT_FRESH` of `now` (0 where none).
    pub(crate) fn at(&self, now: Instant) -> f64 {
        match *self.0.lock().unwrap() {
            Some((loss, at)) if now.duration_since(at) < REPORT_FRESH => loss,
            _ => 0.0,
        }
    }
}

/// The reports of a view's receiving end heard on its connection, till this is dropped.
pub(crate) struct Heard {
    demux: Arc<Demux>,
    token: u32,
    pub(crate) loss: Arc<PeerLoss>,
}

impl Drop for Heard {
    fn drop(&mut self) {
        let mut reports = self.demux.reports.lock().unwrap();
        if reports.get(&self.token).is_some_and(|l| Arc::ptr_eq(l, &self.loss)) {
            reports.remove(&self.token);
        }
    }
}

/// The reports for `token` on `conn` from now on (its connection's reader started where none is). None outside a tokio
/// runtime.
pub(crate) fn hear(conn: &Connection, token: u32) -> Option<Heard> {
    tokio::runtime::Handle::try_current().ok()?;
    let demux = demux_of(None, conn);
    let loss = Arc::new(PeerLoss::default());
    demux.reports.lock().unwrap().insert(token, loss.clone());
    Some(Heard { demux, token, loss })
}

/// The share of the frames' shards a receiving end found missing, counted as frames are had or let go (`report`).
#[derive(Default, Debug, Clone, Copy, PartialEq)]
pub(crate) struct LossCount {
    pub(crate) missing: u64,
    pub(crate) shards: u64,
    since: Option<Instant>,
}

impl LossCount {
    /// A block had: the shards below the last that came, those that did not (those after it, its parity not needed,
    /// may well come yet: never counted).
    fn had(&mut self, got: usize, top: usize) {
        self.shards += top as u64;
        self.missing += top.saturating_sub(got) as u64;
    }

    /// A frame let go: its blocks not had, all their shards not come where it is `SETTLED`, else those below the last
    /// that came.
    fn let_go(&mut self, p: &Pending, now: Instant) {
        let settled = now.saturating_duration_since(p.first) >= SETTLED;
        for b in p.blocks.iter().flatten().filter(|b| b.data.is_none()) {
            let all = if settled { b.k + b.m } else { b.top };
            let orig_got = b.got.saturating_sub(b.rtx_recovered);
            self.shards += all as u64;
            self.missing += all.saturating_sub(orig_got) as u64;
        }
    }

    /// The loss to say now (millionths, and of how many shards), once `REPORT_EVERY` has gone since the last said with
    /// shards counted; counting again from there.
    fn report(&mut self, now: Instant) -> Option<(u32, u32)> {
        let since = *self.since.get_or_insert(now);
        if self.shards == 0 {
            self.since = Some(now);
            return None;
        }
        let gone = now.saturating_duration_since(since);
        if gone < REPORT_EVERY || (self.shards < REPORT_LEAST && gone < REPORT_LONGEST) {
            return None;
        }
        let said = ((self.missing.min(self.shards) * 1_000_000 / self.shards) as u32, self.shards.min(u32::MAX as u64) as u32);
        *self = LossCount { since: Some(now), ..LossCount::default() };
        Some(said)
    }
}

/// `pending` but those `keep` says not to, each let go counted.
fn retain_counted(pending: &mut BTreeMap<u32, Pending>, count: &mut LossCount, now: Instant, mut keep: impl FnMut(u32, &Pending) -> bool) {
    pending.retain(|&s, p| {
        let kept = keep(s, p);
        if !kept {
            count.let_go(p, now);
        }
        kept
    });
}

/// The datagrams frame `body` of `kind` goes as (`seq` its number, `epoch` the configs before it), shards no longer
/// than `max_datagram` allows; `prev`: the audio packet before it, carried along where both fit one datagram (RFC 2198's
/// way: a packet lost is had with the next). None where it is too long for any (255 blocks).
#[allow(clippy::too_many_arguments)]
pub(crate) fn datagrams_of(token: u32, kind: u8, key: bool, epoch: u8, seq: u32, body: &[u8], prev: Option<&[u8]>, max_datagram: usize, loss: f64) -> Option<Vec<Vec<u8>>> {
    let cap = max_datagram.saturating_sub(HEADER_LEN + 2).min(SHARD_MOST);
    if cap == 0 {
        return None;
    }
    let head = |block: u8, blocks: u8, k: u8, m: u8, shard: u8, red: bool| Head { kind, key, red, ack_cap: true, nack_cap: true, rtx: false, token, epoch, seq, block, blocks, k, m, shard };
    if kind == FRAME_AUDIO && body.len() <= cap {
        let red = prev.filter(|p| body.len() + p.len() <= cap);
        let mut d = Vec::with_capacity(HEADER_LEN + 2 + body.len() + red.map_or(0, <[u8]>::len));
        head(0, 1, 1, 0, 0, red.is_some()).put(&mut d);
        d.extend((body.len() as u16).to_be_bytes());
        d.extend_from_slice(body);
        if let Some(p) = red {
            d.extend_from_slice(p);
        }
        return Some(vec![d]);
    }
    let n = body.len().div_ceil(cap).max(1);
    let blocks = n.div_ceil(MAX_K);
    if blocks > 255 {
        return None;
    }
    let (base, extra) = (n / blocks, n % blocks);
    let mut out = Vec::new();
    let mut shard_at = 0usize;
    for b in 0..blocks {
        let k = base + usize::from(b < extra);
        let m = if kind == FRAME_AUDIO { 1 } else { parity_for(k, key, loss) };
        let pieces: Vec<&[u8]> = (shard_at..shard_at + k).map(|s| &body[(s * cap).min(body.len())..((s + 1) * cap).min(body.len())]).collect();
        shard_at += k;
        if m == 0 {
            // Clean-LAN fast path: skip intermediate padded shard allocations and RS parity encoding.
            for (i, p) in pieces.iter().enumerate() {
                let mut d = Vec::with_capacity(HEADER_LEN + 2 + p.len());
                head(b as u8, blocks as u8, k as u8, 0, i as u8, false).put(&mut d);
                d.extend((p.len() as u16).to_be_bytes());
                d.extend_from_slice(p);
                out.push(d);
            }
            continue;
        }
        let len = 2 + pieces.iter().map(|p| p.len()).max().unwrap_or(0);
        let data: Vec<Vec<u8>> = pieces
            .iter()
            .map(|p| {
                let mut d = Vec::with_capacity(len);
                d.extend((p.len() as u16).to_be_bytes());
                d.extend_from_slice(p);
                d.resize(len, 0);
                d
            })
            .collect();
        let parity = rs_encode(&data, m);
        for (i, shard) in data.iter().chain(parity.iter()).enumerate() {
            let mut d = Vec::with_capacity(HEADER_LEN + shard.len());
            head(b as u8, blocks as u8, k as u8, m as u8, i as u8, false).put(&mut d);
            // (a data shard goes without its padding: the parity's length says it where it is needed)
            let used = if i < k { 2 + pieces[i].len() } else { shard.len() };
            d.extend_from_slice(&shard[..used]);
            out.push(d);
        }
    }
    Some(out)
}

/// The share of packets a connection lost lately, across its paths (iroh's counters, read again each `LOSS_EVERY`).
#[derive(Default)]
pub(crate) struct LossMeter {
    last: Option<(Instant, u64, u64)>,
    rate: f64,
}

impl LossMeter {
    /// The rate from the counters now (`lost`, `sent`: totals since the connection opened).
    pub(crate) fn update(&mut self, now: Instant, lost: u64, sent: u64) -> f64 {
        match self.last {
            Some((at, _, _)) if now.duration_since(at) < LOSS_EVERY => {}
            Some((_, l, s)) => {
                let (dl, ds) = (lost.saturating_sub(l), sent.saturating_sub(s));
                if ds > 0 {
                    self.rate = (dl as f64 / ds as f64).min(1.0);
                }
                self.last = Some((now, lost, sent));
            }
            None => self.last = Some((now, lost, sent)),
        }
        self.rate
    }

    fn of(&mut self, conn: &Connection) -> f64 {
        let now = Instant::now();
        if matches!(self.last, Some((at, _, _)) if now.duration_since(at) < LOSS_EVERY) {
            return self.rate;
        }
        let (mut lost, mut sent) = (0u64, 0u64);
        for p in conn.paths().iter() {
            let s = p.stats();
            lost += s.lost_packets;
            sent += s.udp_tx.datagrams;
        }
        self.update(now, lost, sent)
    }
}

/// Active path's `(id, rtt)` from `(id, is_selected, is_relay, tx_datagrams, same_path_rtt)` tuples using the same
/// selection priority as `chosen_way` (`iroh_ops.rs` / `station/native/mesh/src/lib.rs`). Never borrows a backup
/// relay's RTT when a direct path is selected.
fn pick_active_path<I: Copy>(paths: &[(I, bool, bool, u64, Option<Duration>)]) -> Option<(I, Option<Duration>)> {
    if let Some(p) = paths.iter().find(|p| p.1) {
        return Some((p.0, p.4));
    }
    if let Some((_, p)) = paths.iter().enumerate().filter(|(_, p)| p.3 > 0).max_by_key(|(i, p)| (!p.2, p.3, std::cmp::Reverse(*i))) {
        return Some((p.0, p.4));
    }
    if paths.len() == 1 || (!paths.is_empty() && paths.iter().all(|p| !p.2)) {
        return Some((paths[0].0, paths[0].4));
    }
    None
}

/// Applies an active-path RTT sample, retaining the previous RTT across transient `None` samples on the same
/// `PathId` (e.g. `noq-proto` cross-path/stale-generation ACK resets) while clearing immediately on path switch.
fn apply_rtt_sample<I: Copy + Eq>(cur_path: &mut Option<I>, cur_rtt: &mut Option<Duration>, sample: Option<(I, Option<Duration>)>) {
    match sample {
        Some((id, Some(r))) => {
            *cur_path = Some(id);
            *cur_rtt = Some(r);
        }
        Some((id, None)) => {
            if *cur_path != Some(id) {
                *cur_path = Some(id);
                *cur_rtt = None;
            }
        }
        None => {
            *cur_path = None;
            *cur_rtt = None;
        }
    }
}

fn conn_path_rtt(conn: &Connection) -> Option<(iroh::endpoint::PathId, Option<Duration>)> {
    let paths: Vec<_> = conn
        .paths()
        .iter()
        .map(|p| {
            let s = p.stats();
            (p.id(), p.is_selected(), p.is_relay(), s.udp_tx.datagrams, s.same_path_rtt)
        })
        .collect();
    pick_active_path(&paths)
}

/// Rate-limited reader of the active path's RTT (sampled at most once per `LOSS_EVERY`).
#[derive(Default)]
struct RttMeter {
    last: Option<Instant>,
    path: Option<iroh::endpoint::PathId>,
    rtt: Option<Duration>,
}

impl RttMeter {
    fn current(&self) -> Option<Duration> {
        self.rtt
    }

    #[cfg(test)]
    fn set(&mut self, rtt: Option<Duration>, now: Instant) {
        self.path = None;
        self.rtt = rtt;
        self.last = Some(now);
    }

    fn of(&mut self, conn: &Connection, now: Instant) -> Option<Duration> {
        if self.last.is_none_or(|at| now.saturating_duration_since(at) >= LOSS_EVERY) {
            apply_rtt_sample(&mut self.path, &mut self.rtt, conn_path_rtt(conn));
            self.last = Some(now);
        }
        self.rtt
    }
}

/// Target send deadline for shard `index` of a `total`-shard frame started at `start`.
/// Small frames (`total <= PACE_SMALL`) return `None` (zero-delay direct send). Medium/large frames spread in
/// micro-batches of `PACE_BATCH` shards across a linear budget capped at `PACE_MOST` (P-frame) or `PACE_MOST_KEY`
/// (keyframe). Using an absolute deadline from `start` deducts actual `send_datagram_wait` time automatically.
pub(crate) fn pace_deadline(start: Instant, index: usize, total: usize, key: bool) -> Option<Instant> {
    if total <= PACE_SMALL || index == 0 || index % PACE_BATCH != 0 {
        return None;
    }
    let batches = total.div_ceil(PACE_BATCH);
    if batches <= 1 {
        return None;
    }
    let intervals = (batches - 1) as u64;
    let batch_idx = ((index / PACE_BATCH) as u64).min(intervals);
    let cap = if key {
        if total > PACE_LARGE_KEY_SHARDS { PACE_MOST_KEY_LARGE } else { PACE_MOST_KEY }
    } else {
        PACE_MOST
    };
    let budget_us = (total as u64).saturating_mul(PACE_US_PER_SHARD).min(cap.as_micros() as u64);
    let offset_us = budget_us.saturating_mul(batch_idx) / intervals;
    Some(start + Duration::from_micros(offset_us))
}

/// A view's stream, sending: what is written on it taken apart into its frames, its video and audio frames sent as
/// datagrams on its connection, the rest written on the stream as it came (the reply's head line first, whole).
pub(crate) struct MediaOut {
    token: u32,
    conn: Connection,
    line_done: bool,
    /// What came of a frame not whole yet.
    buf: Vec<u8>,
    /// Out of step (a frame no frame could be): everything on the stream from here.
    raw: bool,
    video_epoch: u8,
    audio_epoch: u8,
    video_seq: u32,
    audio_seq: u32,
    /// Its kind on the stream from now on (datagrams too small or refused): the client stops taking its datagrams.
    video_off: bool,
    audio_off: bool,
    /// Shared atomic mirrors of `video_off`/`audio_off` so prepared same-batch and concurrent `DatagramBatch`es
    /// immediately abort datagram send and fall back to the reliable stream once `mark_off` fires.
    video_off_flag: Arc<AtomicBool>,
    audio_off_flag: Arc<AtomicBool>,
    /// Cancel-safe per-media-kind FIFO ticket lanes so concurrent datagram/fallback writes strictly preserve
    /// `A -> B -> C` order even if an intermediate task is cancelled, while control frames never take a ticket.
    video_lane: Arc<MediaLane>,
    audio_lane: Arc<MediaLane>,
    /// Set to true once at least one frame ACK (or zero-loss peer report) has been observed on this view;
    /// clean-LAN zero-parity bypass is gated on `has_acked` so fresh/unverified links never drop recovery keyframes.
    has_acked: Arc<AtomicBool>,
    prev_audio: Option<Vec<u8>>,
    loss: LossMeter,
    rtt: RttMeter,
    /// Last time loss >= `CLEAN_LAN_LOSS` was observed, keeping parity armed during `CLEAN_LAN_COOLDOWN`.
    last_loss_at: Option<Instant>,
    /// What the receiving end says of the loss its frames have (None: not heard; an end from before says nothing).
    heard: Option<Heard>,
    /// Datagram ACKs arriving for this view's token, handed to the stream reader via `take_ack_rx`.
    ack_rx: Option<AckRx>,
    /// Bounded 250 ms / 2 MiB RTX ring of recently sent video data shards, answered directly by `Demux` on `KIND_NACK`.
    rtx: Arc<RtxCache>,
    _rtx_guard: Option<RtxGuard>,
    /// A test's: datagrams dropped before they go (each one with this chance, by a seeded draw), the loss the parity is
    /// made for, and no parity at all (to compare with).
    #[cfg(test)]
    pub(crate) lose: Option<(f64, u64)>,
    #[cfg(test)]
    pub(crate) assumed_loss: Option<f64>,
    #[cfg(test)]
    pub(crate) assumed_rtt: Option<Duration>,
    #[cfg(test)]
    pub(crate) no_parity: bool,
    /// A test's: as it was before the receiving end's reports (one parity shard on a clean link, the connection's
    /// counters alone, 250 µs asleep every 8 shards), to compare with; lost datagrams `burst` in a row; and how long
    /// each video frame took to send.
    #[cfg(test)]
    pub(crate) before: bool,
    #[cfg(test)]
    pub(crate) burst: usize,
    #[cfg(test)]
    pub(crate) took: Vec<Duration>,
    #[cfg(test)]
    pub(crate) shards: (u64, u64),
}

impl MediaOut {
    /// None where the connection's datagrams are too small to be worth it (or none).
    pub(crate) fn new(conn: Connection, token: u32) -> Option<MediaOut> {
        if token == 0 || conn.max_datagram_size().is_none_or(|n| n < DATAGRAM_LEAST) {
            return None;
        }
        let heard = hear(&conn, token);
        let has_acked = Arc::new(AtomicBool::new(false));
        let ack_rx = hear_acks(&conn, token, Arc::clone(&has_acked));
        let rtx = Arc::new(RtxCache::default());
        let rtx_guard = hear_nacks(&conn, token, Arc::clone(&rtx));
        Some(MediaOut {
            token,
            conn,
            line_done: false,
            buf: Vec::new(),
            raw: false,
            video_epoch: 0,
            audio_epoch: 0,
            video_seq: 0,
            audio_seq: 0,
            video_off: false,
            audio_off: false,
            video_off_flag: Arc::new(AtomicBool::new(false)),
            audio_off_flag: Arc::new(AtomicBool::new(false)),
            video_lane: Arc::new(MediaLane::default()),
            audio_lane: Arc::new(MediaLane::default()),
            has_acked,
            prev_audio: None,
            loss: LossMeter::default(),
            rtt: RttMeter::default(),
            last_loss_at: None,
            heard,
            ack_rx,
            rtx,
            _rtx_guard: rtx_guard,
            #[cfg(test)]
            lose: None,
            #[cfg(test)]
            assumed_loss: None,
            #[cfg(test)]
            assumed_rtt: None,
            #[cfg(test)]
            no_parity: false,
            #[cfg(test)]
            before: false,
            #[cfg(test)]
            burst: 1,
            #[cfg(test)]
            took: Vec::new(),
            #[cfg(test)]
            shards: (0, 0),
        })
    }

    /// Takes the datagram ACK receiver for this view so the stream's read half can inject `KIND_ACK` frames at
    /// stream frame boundaries.
    pub(crate) fn take_ack_rx(&mut self) -> Option<AckRx> {
        self.ack_rx.take()
    }

    /// Effective loss rate for parity selection, holding out of clean-LAN zero-parity bypass for
    /// `CLEAN_LAN_COOLDOWN` after any burst loss (`>= CLEAN_LAN_LOSS`).
    pub(crate) fn effective_loss(&mut self, now: Instant, raw_loss: f64) -> f64 {
        if raw_loss >= CLEAN_LAN_LOSS {
            self.last_loss_at = Some(now);
            raw_loss
        } else if self.last_loss_at.is_some_and(|at| now.saturating_duration_since(at) < CLEAN_LAN_COOLDOWN) {
            CLEAN_LAN_LOSS
        } else {
            raw_loss
        }
    }

    /// Frame-aware effective loss rate:
    /// - Before at least one frame has been ACKed (`!has_acked`), never bypass RS parity.
    /// - On WAN/metro paths (`rtt > CLEAN_LAN_RTT`), never bypass RS parity, without arming `last_loss_at`.
    /// - Recovery keyframes (`key && video_seq > 0`) always keep baseline minimum parity and arm the 5 s cooldown.
    pub(crate) fn effective_loss_for_frame(&mut self, now: Instant, raw_loss: f64, key: bool) -> f64 {
        if key && self.video_seq > 0 {
            self.last_loss_at = Some(now);
            return raw_loss.max(CLEAN_LAN_LOSS);
        }
        let eff = self.effective_loss(now, raw_loss);
        if !self.has_acked.load(Ordering::Acquire) || self.rtt.current().is_some_and(|r| r > CLEAN_LAN_RTT) {
            eff.max(CLEAN_LAN_LOSS)
        } else {
            eff
        }
    }

    /// Marks video or audio datagrams off after a non-fatal datagram send error so subsequent frames (including
    /// any already-prepared same-batch or concurrent batches) fall back to the reliable stream.
    #[allow(dead_code)] // Used by station/native/mesh when sending prepared datagram batches without holding locks.
    pub(crate) fn mark_off(&mut self, video: bool) {
        if video {
            self.video_off = true;
            self.video_off_flag.store(true, Ordering::Release);
        } else {
            self.audio_off = true;
            self.audio_off_flag.store(true, Ordering::Release);
        }
        crate::tally(if video { "dgram.video.off" } else { "dgram.audio.off" });
    }

    /// Issues a cancel-safe FIFO ticket on the video or audio lane.
    fn issue_ticket(&self, video: bool) -> MediaTicket {
        if video {
            self.video_lane.issue()
        } else {
            self.audio_lane.issue()
        }
    }

    /// Synchronously parses `bytes` into stream slices and datagram batches so callers (`station/native/mesh`) can
    /// drop `media_out` and `send` locks before awaiting paced datagram transmission (`send_datagrams`).
    /// Every emitted `OutStep::Stream` in framed mode is guaranteed to be a complete head line (`...\n`) and/or one
    /// or more complete `[kind, len, body]` frames; partial head lines and partial frames stay buffered in `self.buf`
    /// so concurrent `Stream::write` calls can never interleave mid-line or mid-frame bytes.
    pub(crate) fn prepare(&mut self, bytes: &[u8]) -> PreparedWrite {
        let mut owned: Option<Vec<u8>> = None;
        let mut steps = Vec::new();
        let mut data_base = 0usize;
        if !self.line_done {
            if self.buf.is_empty() {
                match bytes.iter().position(|&b| b == b'\n') {
                    Some(at) => {
                        steps.push(OutStep::Stream(0..at + 1));
                        self.line_done = true;
                        data_base = at + 1;
                    }
                    None => {
                        self.buf.extend_from_slice(bytes);
                        return PreparedWrite { owned: None, steps };
                    }
                }
            } else {
                self.buf.extend_from_slice(bytes);
                match self.buf.iter().position(|&b| b == b'\n') {
                    Some(at) => {
                        let combined = std::mem::take(&mut self.buf);
                        steps.push(OutStep::Stream(0..at + 1));
                        self.line_done = true;
                        owned = Some(combined);
                        data_base = at + 1;
                    }
                    None => return PreparedWrite { owned: None, steps },
                }
            }
        }
        if self.raw {
            let total_len = owned.as_ref().map_or(bytes.len(), Vec::len);
            if data_base < total_len {
                steps.push(OutStep::Stream(data_base..total_len));
            }
            return PreparedWrite { owned, steps };
        }
        let data_len = if owned.is_some() {
            owned.as_ref().unwrap().len() - data_base
        } else if self.buf.is_empty() {
            bytes.len() - data_base
        } else {
            let mut combined = std::mem::take(&mut self.buf);
            combined.extend_from_slice(&bytes[data_base..]);
            let len = combined.len();
            owned = Some(combined);
            data_base = 0;
            len
        };
        let data: &[u8] = match &owned {
            Some(v) => &v[data_base..data_base + data_len],
            None => &bytes[data_base..data_base + data_len],
        };
        let mut at = 0usize;
        let mut plain = 0usize;
        while data.len() - at >= 5 {
            let len = u32::from_be_bytes([data[at + 1], data[at + 2], data[at + 3], data[at + 4]]) as usize;
            if len > FRAME_MAX {
                self.raw = true;
                at = data.len();
                break;
            }
            if data.len() - at < 5 + len {
                break;
            }
            let (kind, body) = (data[at], &data[at + 5..at + 5 + len]);
            let is_media = match kind {
                FRAME_VIDEO => body.len() >= 9,
                FRAME_AUDIO => body.len() > 8,
                FRAME_CONFIG => {
                    self.video_epoch = self.video_epoch.wrapping_add(1);
                    false
                }
                FRAME_AUDIO_CONFIG => {
                    self.audio_epoch = self.audio_epoch.wrapping_add(1);
                    self.prev_audio = None;
                    false
                }
                _ => false,
            };
            if is_media {
                let video = kind == FRAME_VIDEO;
                if plain < at {
                    steps.push(OutStep::Stream(data_base + plain..data_base + at));
                }
                let fallback = data_base + at..data_base + at + 5 + len;
                let ticket = self.issue_ticket(video);
                let off = if video { self.video_off } else { self.audio_off };
                if !off {
                    if let Some(batch) = self.prepare_media(kind, body, fallback.clone()) {
                        steps.push(OutStep::Datagrams { batch, ticket });
                    } else {
                        steps.push(OutStep::MediaStream { range: fallback, ticket });
                    }
                } else {
                    steps.push(OutStep::MediaStream { range: fallback, ticket });
                }
                plain = at + 5 + len;
            }
            at += 5 + len;
        }
        if self.raw {
            at = data.len();
        }
        if plain < at {
            steps.push(OutStep::Stream(data_base + plain..data_base + at));
        }
        if at < data.len() {
            self.buf = data[at..].to_vec();
        }
        PreparedWrite { owned, steps }
    }

    fn prepare_media(&mut self, kind: u8, body: &[u8], fallback: std::ops::Range<usize>) -> Option<DatagramBatch> {
        let video = kind == FRAME_VIDEO;
        let Some(max) = self.conn.max_datagram_size().filter(|&n| n >= DATAGRAM_LEAST) else {
            self.mark_off(video);
            return None;
        };
        let now = Instant::now();
        self.rtt.of(&self.conn, now);
        #[cfg(test)]
        if let Some(r) = self.assumed_rtt {
            self.rtt.set(Some(r), now);
        }
        let key = video && body[0] & 1 == 1;
        // (the larger of the connection's counters, which miss a datagram lost, and what the receiving end says)
        let raw_loss = self.loss.of(&self.conn).max(self.heard.as_ref().map_or(0.0, |h| h.loss.at(now)));
        let loss = self.effective_loss_for_frame(now, raw_loss, key);
        #[cfg(test)]
        let loss = if self.before { self.loss.of(&self.conn) } else { loss };
        #[cfg(test)]
        let loss = self.assumed_loss.unwrap_or(loss);
        let (seq, epoch) = if video {
            self.video_seq = self.video_seq.wrapping_add(1).max(1);
            (self.video_seq, self.video_epoch)
        } else {
            self.audio_seq = self.audio_seq.wrapping_add(1).max(1);
            (self.audio_seq, self.audio_epoch)
        };
        let prev = if video { None } else { self.prev_audio.as_deref() };
        let Some(datagrams) = datagrams_of(self.token, kind, key, epoch, seq, body, prev, max, loss) else {
            self.mark_off(video);
            return None;
        };
        #[cfg(test)]
        let datagrams: Vec<Vec<u8>> = {
            let (before, mut left) = (self.before, 0usize);
            let datagrams: Vec<Vec<u8>> = datagrams
                .into_iter()
                .filter(|d| !self.no_parity || Head::of(d).is_some_and(|h| h.shard < h.k))
                // (the parity rows do not depend on how many there are: the first of them are what fewer would be)
                .filter(|d| !before || !video || Head::of(d).is_some_and(|h| (h.shard as usize) < h.k as usize + parity_before(h.k as usize, h.key, loss)))
                .collect();
            if video {
                let data = datagrams.iter().filter(|d| Head::of(d).is_some_and(|h| h.shard < h.k)).count() as u64;
                self.shards.0 += data;
                self.shards.1 += datagrams.len() as u64 - data;
            }
            let burst = self.burst.max(1);
            datagrams
                .into_iter()
                .filter(|_| match &mut self.lose {
                    _ if left > 0 => {
                        left -= 1;
                        false
                    }
                    Some((chance, state)) => {
                        *state ^= *state << 13;
                        *state ^= *state >> 7;
                        *state ^= *state << 17;
                        let kept = (*state % 1_000_000) as f64 / 1_000_000.0 >= *chance;
                        if !kept {
                            left = burst - 1;
                        }
                        kept
                    }
                    None => true,
                })
                .collect()
        };
        if !video {
            self.prev_audio = Some(body.to_vec());
        }
        Some(DatagramBatch {
            conn: self.conn.clone(),
            datagrams,
            caps: (video && (seq <= 3 || key)).then(|| caps_bytes(self.token, CAP_POINTER)),
            key,
            video,
            fallback,
            off_flag: if video { Arc::clone(&self.video_off_flag) } else { Arc::clone(&self.audio_off_flag) },
            rtx: if video { Some(Arc::clone(&self.rtx)) } else { None },
            #[cfg(test)]
            before: self.before,
        })
    }

    /// `bytes` written: on the stream, or as datagrams where they are a frame of a picture or of sound.
    #[allow(dead_code)] // Used by client/shell; station/native/mesh uses `prepare` + `send_datagrams` to avoid holding locks during pacing.
    pub(crate) async fn write(&mut self, send: &mut SendStream, bytes: &[u8]) -> Result<(), String> {
        let prepared = self.prepare(bytes);
        let data: &[u8] = prepared.owned.as_deref().unwrap_or(bytes);
        for step in prepared.steps {
            match step {
                OutStep::Stream(range) => {
                    send.write_all(&data[range]).await.map_err(|e| e.to_string())?;
                }
                OutStep::MediaStream { range, ticket } => {
                    ticket.wait().await;
                    send.write_all(&data[range]).await.map_err(|e| e.to_string())?;
                    drop(ticket);
                }
                OutStep::Datagrams { batch, ticket } => {
                    ticket.wait().await;
                    let video = batch.video;
                    let fallback = batch.fallback.clone();
                    #[cfg(test)]
                    let started = Instant::now();
                    if !send_datagrams(batch).await? {
                        self.mark_off(video);
                        send.write_all(&data[fallback]).await.map_err(|e| e.to_string())?;
                    } else {
                        #[cfg(test)]
                        if video {
                            self.took.push(started.elapsed());
                        }
                    }
                    drop(ticket);
                }
            }
        }
        Ok(())
    }
}

/// Cancel-safe FIFO ticket queue for a single media kind (video or audio).
/// Even if an intermediate task (`B`) is cancelled while `A` is in flight, `serving` remains at `A` until `A`'s
/// ticket drops, then skips `B` via `done` and wakes `C` strictly after `A`.
#[derive(Default)]
pub(crate) struct MediaLane {
    state: StdMutex<(u64, u64, BTreeSet<u64>)>,
    notify: tokio::sync::Notify,
}

impl MediaLane {
    pub(crate) fn issue(self: &Arc<Self>) -> MediaTicket {
        let mut s = self.state.lock().unwrap();
        let ticket = s.0;
        s.0 = s.0.wrapping_add(1);
        MediaTicket { lane: Arc::clone(self), ticket }
    }
}

/// FIFO ordering ticket for a single media write; dropping advances the lane or records out-of-order cancellation.
pub(crate) struct MediaTicket {
    lane: Arc<MediaLane>,
    ticket: u64,
}

impl MediaTicket {
    pub(crate) async fn wait(&self) {
        loop {
            let notified = self.lane.notify.notified();
            tokio::pin!(notified);
            // Register waiter before inspecting `serving` under the mutex so no `notify_waiters()` can be missed.
            notified.as_mut().enable();
            {
                let s = self.lane.state.lock().unwrap();
                if s.1 == self.ticket {
                    return;
                }
            }
            notified.await;
        }
    }
}

impl Drop for MediaTicket {
    fn drop(&mut self) {
        let advanced = {
            let mut s = self.lane.state.lock().unwrap();
            if s.1 == self.ticket {
                let mut next = s.1.wrapping_add(1);
                while s.2.remove(&next) {
                    next = next.wrapping_add(1);
                }
                s.1 = next;
                true
            } else {
                s.2.insert(self.ticket);
                false
            }
        };
        if advanced {
            self.lane.notify.notify_waiters();
        }
    }
}

/// A prepared datagram frame ready for paced transmission without holding `MediaOut` or `SendStream` locks.
pub(crate) struct DatagramBatch {
    pub(crate) conn: Connection,
    pub(crate) datagrams: Vec<Vec<u8>>,
    /// Optional 10-byte `KIND_CAPS` advertisement emitted alongside the first three video frames and every keyframe.
    pub(crate) caps: Option<[u8; CAPS_LEN]>,
    pub(crate) key: bool,
    pub(crate) video: bool,
    pub(crate) fallback: std::ops::Range<usize>,
    pub(crate) off_flag: Arc<AtomicBool>,
    pub(crate) rtx: Option<Arc<RtxCache>>,
    #[cfg(test)]
    pub(crate) before: bool,
}

/// One step of a prepared `MediaOut` write.
pub(crate) enum OutStep {
    /// Non-media control/config/head-line bytes written directly to the reliable stream.
    Stream(std::ops::Range<usize>),
    /// Media frame routed directly to the reliable stream, ordered behind prior same-kind media via `MediaTicket`.
    MediaStream {
        range: std::ops::Range<usize>,
        ticket: MediaTicket,
    },
    /// Media frame sent as paced datagrams, ordered via `MediaTicket` and falling back to the reliable stream if marked off.
    Datagrams {
        batch: DatagramBatch,
        ticket: MediaTicket,
    },
}

/// Output of `MediaOut::prepare`: byte ranges index into `owned` if `Some`, otherwise into the caller's input slice.
pub(crate) struct PreparedWrite {
    pub(crate) owned: Option<Vec<u8>>,
    pub(crate) steps: Vec<OutStep>,
}

/// Sends a prepared datagram batch with micro-pacing; returns `Ok(false)` if this media kind was already marked off
/// (same-batch or concurrent fallback) or the connection rejected a datagram (caller should mark the media kind off
/// and write the fallback slice to the reliable stream).
pub(crate) async fn send_datagrams(batch: DatagramBatch) -> Result<bool, String> {
    if batch.off_flag.load(Ordering::Acquire) {
        return Ok(false);
    }
    let (start, total) = (Instant::now(), batch.datagrams.len());
    for (i, d) in batch.datagrams.into_iter().enumerate() {
        if batch.off_flag.load(Ordering::Acquire) {
            return Ok(false);
        }
        #[cfg(test)]
        if batch.before {
            if i > 0 && i % 8 == 0 && total > 8 && start.elapsed() < PACE_BEFORE_MOST {
                tokio::time::sleep(Duration::from_micros(250)).await;
            }
        } else if let Some(deadline) = pace_deadline(start, i, total, batch.key) {
            if Instant::now() < deadline {
                tokio::time::sleep_until(deadline).await;
            } else if i % PACE_EVERY == 0 {
                tokio::task::yield_now().await;
            }
        }
        #[cfg(not(test))]
        if let Some(deadline) = pace_deadline(start, i, total, batch.key) {
            if Instant::now() < deadline {
                tokio::time::sleep_until(deadline).await;
            } else if i % PACE_EVERY == 0 {
                tokio::task::yield_now().await;
            }
        }
        let pkt = Bytes::from(d);
        let rtx_meta = if batch.video && batch.rtx.is_some() {
            Head::of(&pkt).map(|h| (h.seq, h.block, h.shard, h.shard < h.k))
        } else {
            None
        };
        match batch.conn.send_datagram_wait(pkt.clone()).await {
            Ok(()) => {
                if let (Some(rtx), Some((seq, block, shard, is_data))) = (&batch.rtx, rtx_meta) {
                    rtx.record(seq, block, shard, is_data.then_some(pkt), Instant::now());
                }
            }
            Err(SendDatagramError::ConnectionLost(e)) => return Err(e.to_string()),
            Err(_) => return Ok(false),
        }
    }
    if let Some(caps) = batch.caps {
        match batch.conn.send_datagram_wait(Bytes::copy_from_slice(&caps)).await {
            Ok(()) => {}
            Err(SendDatagramError::ConnectionLost(e)) => return Err(e.to_string()),
            Err(_) => {}
        }
    }
    crate::tally(if batch.video { "dgram.video" } else { "dgram.audio" });
    Ok(true)
}

// ---- What is received ----

/// A block of a frame as its shards come.
struct Block {
    k: usize,
    m: usize,
    shards: Vec<Option<Vec<u8>>>,
    have: usize,
    /// The parity's length (every data shard's padded to it): 0 until a parity shard came.
    len: usize,
    /// Its bytes, once had.
    data: Option<Vec<u8>>,
    /// The shards that came (till it was had), and one past the last of them (the loss: `LossCount`).
    got: usize,
    top: usize,
    /// Most recent shard arrival time for this block (used to detect tail-shard loss).
    last_at: Instant,
    /// First time an interior data-shard gap was observed (`0..min(top, k)` missing a shard).
    gap_since: Option<Instant>,
    /// Number of `KIND_NACK` datagrams emitted for this block (capped at `NACK_MAX_PER_BLOCK`).
    nack_sent: u8,
    /// When the last `KIND_NACK` for this block was emitted.
    nack_last: Option<Instant>,
    /// Count of retransmitted (`FLAG_RTX`) data shards used to complete this block, fed into `LossCount`.
    rtx_recovered: usize,
}

impl Block {
    fn missing_below_top(&self) -> usize {
        (0..self.top.min(self.k)).filter(|&i| self.shards[i].is_none()).count()
    }

    fn nack_allowed(&self) -> bool {
        self.data.is_none() && self.have < self.k && self.nack_sent < NACK_MAX_PER_BLOCK
    }

    fn nack_due(&self, has_later: bool, tail_grace: Duration, nack_retry: Duration) -> Option<Instant> {
        if !self.nack_allowed() {
            return None;
        }
        // RS-aware NACK gating: when `m > 0` and no later block/frame has arrived and `<= m` gaps exist
        // below `top`, in-flight parity shards can recover the block in 0 RTT. Defer until `last_at + tail_grace`
        // instead of firing at `gap + NACK_GRACE`, then NACK if still incomplete.
        let rs_wait = self.m > 0 && !has_later && self.missing_below_top() <= self.m;
        if self.nack_sent > 0 {
            return self.nack_last.map(|at| {
                let retry = at + nack_retry;
                if (self.gap_since.is_none() || rs_wait) && !has_later {
                    retry.max(self.last_at + tail_grace)
                } else {
                    retry
                }
            });
        }
        if rs_wait {
            Some(self.last_at + tail_grace)
        } else if let Some(gap) = self.gap_since {
            Some(gap + NACK_GRACE)
        } else if has_later {
            Some(self.last_at + NACK_GRACE)
        } else {
            Some(self.last_at + tail_grace)
        }
    }

    fn missing_data_shards(&self, include_tail: bool) -> Vec<u8> {
        let end = if include_tail { self.k } else { self.top.min(self.k) };
        (0..end).filter(|&i| self.shards[i].is_none()).take(NACK_MAX_INDICES).map(|i| i as u8).collect()
    }
}

/// A frame as its blocks come.
struct Pending {
    key: bool,
    epoch: u8,
    blocks: Vec<Option<Block>>,
    done: usize,
    first: Instant,
    /// Most recent time any valid shard of this frame arrived.
    last_activity: Instant,
    /// Whether this frame spans more than one shard (used to avoid pulling jitter EWMA to 0 on 1-shard frames).
    multi_shard: bool,
    whole: Option<(Vec<u8>, Instant)>,
    /// The audio packet before it, carried along.
    prev: Option<Vec<u8>>,
}

impl Pending {
    fn new(h: &Head, now: Instant) -> Pending {
        Pending {
            key: h.key,
            epoch: h.epoch,
            blocks: (0..h.blocks).map(|_| None).collect(),
            done: 0,
            first: now,
            last_activity: now,
            multi_shard: h.blocks > 1 || h.k > 1,
            whole: None,
            prev: None,
        }
    }

    /// A shard taken in; returns `(whole, inter_shard_sample)` where `inter_shard_sample` is the observed
    /// intra-block arrival gap for non-RTX shards (used to adapt `tail_grace` on narrowband links).
    fn take(&mut self, h: &Head, shard: &[u8], now: Instant, count: &mut LossCount) -> (bool, Option<Duration>) {
        if self.whole.is_some() || h.blocks as usize != self.blocks.len() || h.key != self.key || h.epoch != self.epoch {
            return (false, None);
        }
        let (k, m) = (h.k as usize, h.m as usize);
        let existed = self.blocks[h.block as usize].is_some();
        let block = self.blocks[h.block as usize].get_or_insert_with(|| Block {
            k,
            m,
            shards: vec![None; k + m],
            have: 0,
            len: 0,
            data: None,
            got: 0,
            top: 0,
            last_at: now,
            gap_since: None,
            nack_sent: 0,
            nack_last: None,
            rtx_recovered: 0,
        });
        if block.k != k || block.m != m || block.data.is_some() || block.shards[h.shard as usize].is_some() || shard.len() < 2 {
            return (false, None);
        }
        let inter_shard = if existed && !h.rtx {
            let dt = now.saturating_duration_since(block.last_at);
            (dt > Duration::ZERO && dt < Duration::from_millis(100)).then_some(dt)
        } else {
            None
        };
        self.last_activity = now;
        block.last_at = now;
        let i = h.shard as usize;
        if h.rtx && i < k {
            block.rtx_recovered += 1;
        }
        block.got += 1;
        block.top = block.top.max(i + 1);
        if i >= k {
            if block.len != 0 && block.len != shard.len() {
                return (false, inter_shard);
            }
            block.len = shard.len();
        } else if h.red && k == 1 {
            // the packet, then the one before it
            let n = u16::from_be_bytes([shard[0], shard[1]]) as usize;
            if 2 + n > shard.len() {
                return (false, inter_shard);
            }
            if 2 + n < shard.len() {
                self.prev = Some(shard[2 + n..].to_vec());
            }
            block.shards[i] = Some(shard[..2 + n].to_vec());
            block.have += 1;
            return (self.block_whole(h.block as usize, now, count), inter_shard);
        }
        block.shards[i] = Some(shard.to_vec());
        block.have += 1;
        if block.have < block.k {
            let has_gap = (0..block.top.min(block.k)).any(|j| block.shards[j].is_none());
            if has_gap {
                block.gap_since.get_or_insert(now);
            } else {
                block.gap_since = None;
            }
        }
        (self.block_whole(h.block as usize, now, count), inter_shard)
    }

    fn nack_in_flight(&self, now: Instant, nack_wait_max: Duration) -> bool {
        self.blocks.iter().flatten().any(|b| {
            b.data.is_none() && b.nack_last.is_some_and(|at| now.saturating_duration_since(at) < nack_wait_max)
        })
    }

    fn block_whole(&mut self, b: usize, now: Instant, count: &mut LossCount) -> bool {
        let block = self.blocks[b].as_mut().unwrap();
        if block.have < block.k {
            return false;
        }
        let all_data = block.shards[..block.k].iter().all(Option::is_some);
        let mut data = Vec::new();
        if all_data {
            // Zero-loss fast path: assemble directly from received data shards without cloning each Vec<u8>.
            let total_len: usize = block.shards[..block.k].iter().map(|s| s.as_ref().unwrap().len().saturating_sub(2)).sum();
            data.reserve(total_len);
            for slot in &block.shards[..block.k] {
                let s = slot.as_ref().unwrap();
                let n = u16::from_be_bytes([s[0], s[1]]) as usize;
                if 2 + n > s.len() {
                    block.shards.iter_mut().for_each(|s| *s = None);
                    block.have = 0;
                    return false;
                }
                data.extend_from_slice(&s[2..2 + n]);
            }
        } else {
            let len = block.len;
            let padded: Vec<Option<Vec<u8>>> = block
                .shards
                .iter()
                .enumerate()
                .map(|(i, s)| {
                    s.as_ref().map(|s| {
                        let mut s = s.clone();
                        if i < block.k {
                            s.resize(len, 0);
                        }
                        s
                    })
                })
                .collect();
            let Some(shards) = rs_decode(block.k, &padded, len) else { return false };
            for s in &shards {
                let n = u16::from_be_bytes([s[0], s[1]]) as usize;
                if 2 + n > s.len() {
                    // not made again as it was sent: the frame cannot be had
                    block.shards.iter_mut().for_each(|s| *s = None);
                    block.have = 0;
                    return false;
                }
                data.extend_from_slice(&s[2..2 + n]);
            }
            crate::tally("dgram.recovered");
        }
        block.data = Some(data);
        block.shards = Vec::new();
        count.had(block.got.saturating_sub(block.rtx_recovered), block.top);
        self.done += 1;
        if self.done < self.blocks.len() {
            return false;
        }
        let mut frame = Vec::new();
        for b in self.blocks.iter_mut() {
            frame.append(b.as_mut().unwrap().data.as_mut().unwrap());
        }
        self.whole = Some((frame, now));
        true
    }
}

/// A view's frames of one kind as they come.
#[derive(Default)]
struct Kind {
    pending: BTreeMap<u32, Pending>,
    /// The last given (0: none yet).
    last: u32,
    /// A frame was given up: none given until a key frame (video).
    broken: bool,
    /// The stream carries this kind now: its datagrams are passed over.
    closed: bool,
    /// Frames given, of a config the stream has not carried yet: held for it.
    held: VecDeque<(u8, Vec<u8>)>,
}

/// What a view's receiving end counts (a test's, and the shell's tallies).
#[derive(Default, Debug, Clone, Copy, PartialEq)]
pub(crate) struct Counts {
    pub(crate) video: u64,
    pub(crate) audio: u64,
    pub(crate) red: u64,
    pub(crate) given_up: u64,
    pub(crate) keyframes: u64,
    pub(crate) nacks: u64,
}

/// A view's stream, receiving: its frames that come as datagrams (`datagram`) made whole again and put in order, each
/// given (`ready`) where the stream is between two of its frames (`stream` follows what the stream carries: its
/// configs, and where its frames start and end).
pub(crate) struct MediaIn {
    token: u32,
    line_done: bool,
    head: [u8; 5],
    head_have: usize,
    kind: u8,
    rem: usize,
    out_of_step: bool,
    video_epoch: u8,
    audio_epoch: u8,
    video: Kind,
    audio: Kind,
    /// Frames to give, whole (`[kind, length, body]` each), in order.
    pub(crate) ready: VecDeque<(u8, Vec<u8>)>,
    want_keyframe: bool,
    asked_keyframe: Option<Instant>,
    wait_from: Option<Instant>,
    /// A config's first frame, if it has not arrived; and the epoch of the last frame made whole (which may precede its config).
    first_frame: Option<(u8, Instant)>,
    last_video_epoch: Option<u8>,
    pub(crate) counts: Counts,
    /// The shards missing of the frames had or let go since the loss was last said (`take_report`).
    pub(crate) loss: LossCount,
    /// Rate-limited active-path RTT sample scaling NACK/reassembly timers on WAN links.
    rtt: RttMeter,
    /// The time last told (a datagram's, a tick's): when what is let go between is counted.
    clock: Option<Instant>,
    /// EWMA of observed video shard arrival span / reorder wait in microseconds, driving adaptive `gap_wait()`.
    jitter_us: f64,
    /// Envelope-tracked intra-block inter-shard spacing in microseconds, driving adaptive `tail_grace()`.
    inter_shard_us: f64,
    /// Shared flag flipped true once any datagram from the sender carries `FLAG_ACK`.
    peer_ack_cap: Option<Arc<AtomicBool>>,
    /// Shared flag flipped true once any `KIND_CAPS` datagram from the sender advertises `CAP_POINTER`.
    peer_pointer_cap: Option<Arc<AtomicBool>>,
    /// True once any datagram from the sender carries `FLAG_NACK` (older senders leave it false).
    peer_nack_cap: bool,
    /// Timestamps of recently emitted `KIND_NACK` datagrams for per-view rate limiting.
    nack_times: VecDeque<Instant>,
}

/// `[kind, length (u32, big-endian), body]`.
#[cfg(test)]
pub(crate) fn frame_bytes(kind: u8, body: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(5 + body.len());
    f.push(kind);
    f.extend((body.len() as u32).to_be_bytes());
    f.extend_from_slice(body);
    f
}

impl MediaIn {
    /// `line`: the stream's first line (its reply's head) is still to come.
    pub(crate) fn new(token: u32, line: bool) -> MediaIn {
        MediaIn {
            token,
            line_done: !line,
            head: [0; 5],
            head_have: 0,
            kind: 0,
            rem: 0,
            out_of_step: false,
            video_epoch: 0,
            audio_epoch: 0,
            video: Kind::default(),
            audio: Kind::default(),
            ready: VecDeque::new(),
            want_keyframe: false,
            asked_keyframe: None,
            wait_from: None,
            first_frame: None,
            last_video_epoch: None,
            counts: Counts::default(),
            loss: LossCount::default(),
            rtt: RttMeter::default(),
            clock: None,
            jitter_us: 0.0,
            inter_shard_us: 0.0,
            peer_ack_cap: None,
            peer_pointer_cap: None,
            peer_nack_cap: false,
            nack_times: VecDeque::new(),
        }
    }

    /// Registers a shared atomic flag that will be set to `true` once any datagram for this view advertises `FLAG_ACK`.
    #[allow(dead_code)] // Used by stillfail-shell (client side); station's stillfail-mesh only reads KIND_ACK.
    pub(crate) fn set_peer_ack_cap(&mut self, cap: Arc<AtomicBool>) {
        self.peer_ack_cap = Some(cap);
    }

    /// Registers a shared atomic flag that will be set to `true` once a `KIND_CAPS` datagram advertises `CAP_POINTER`.
    #[allow(dead_code)] // Used by stillfail-shell (client side); station's stillfail-mesh only sends KIND_CAPS.
    pub(crate) fn set_peer_pointer_cap(&mut self, cap: Arc<AtomicBool>) {
        self.peer_pointer_cap = Some(cap);
    }

    #[cfg(test)]
    pub(crate) fn set_rtt(&mut self, rtt: Option<Duration>) {
        self.rtt.path = None;
        self.rtt.rtt = rtt;
    }

    fn rtt_eff(&self) -> Duration {
        if !self.peer_nack_cap {
            return Duration::ZERO;
        }
        match self.rtt.current() {
            Some(r) if r <= WAN_RTT_CAP => r,
            _ => Duration::ZERO,
        }
    }

    fn nack_rtt_budget(&self) -> Duration {
        let rtt = self.rtt_eff();
        rtt + (rtt / 3).max(Duration::from_millis(25))
    }

    /// RTT-scaled retry interval before issuing a second NACK for the same block (LAN baseline: 25 ms).
    pub(crate) fn nack_retry(&self) -> Duration {
        let rtt = self.rtt_eff();
        NACK_RETRY.max(rtt + (rtt / 4).max(Duration::from_millis(10)))
    }

    /// RTT-scaled maximum wait for an in-flight NACK before falling back to `give_up` (LAN baseline: 55 ms).
    pub(crate) fn nack_wait_max(&self) -> Duration {
        NACK_WAIT_MAX.max(self.nack_rtt_budget())
    }

    /// RTT-scaled gap wait while a NACK is in flight (LAN baseline: 45 ms).
    pub(crate) fn nack_gap_wait(&self) -> Duration {
        GAP_WAIT_MAX.max(self.nack_rtt_budget())
    }

    /// RTT-scaled inactivity timeout for an incomplete head frame (LAN baseline: 80 ms).
    pub(crate) fn stale(&self) -> Duration {
        STALE.max(self.rtt_eff() + Duration::from_millis(60))
    }

    /// RTT-scaled hard upper bound for an incomplete frame (P-frame LAN baseline: 120 ms; keyframe: 400 ms).
    pub(crate) fn stale_max(&self, key: bool) -> Duration {
        if key {
            STALE_MAX_KEY
        } else {
            STALE_MAX.max(self.stale() + Duration::from_millis(40))
        }
    }

    /// Maximum frames allowed ahead of `next` before giving up (4 on LAN/without an in-flight NACK; `WINDOW - 2`
    /// while a NACK is in flight on a WAN link so 120 fps streams survive a full RTT).
    pub(crate) fn max_ahead(&self, has_nack: bool) -> u32 {
        if has_nack && self.nack_gap_wait() > GAP_WAIT_MAX {
            (WINDOW - 2) as u32
        } else {
            4
        }
    }

    /// Maximum frames ahead of `next` eligible for proactive NACK (LAN baseline: 2; scales with WAN hold window
    /// so a second loss inside `next + 3 .. next + max_ahead` starts RTX before `next` completes).
    pub(crate) fn nack_lookahead(&self) -> u32 {
        self.max_ahead(true).saturating_sub(2).max(2)
    }

    /// Adaptive reorder/gap wait: `GAP_WAIT_MIN` (12 ms) on a clean link, expanding up to `GAP_WAIT_MAX` (45 ms)
    /// when shard arrival span or inter-frame reordering jitter is observed.
    pub(crate) fn gap_wait(&self) -> Duration {
        let target_us = (self.jitter_us * 2.0).round() as u64;
        Duration::from_micros(target_us).clamp(GAP_WAIT_MIN, GAP_WAIT_MAX)
    }

    fn record_jitter(&mut self, sample: Duration) {
        let sample_us = sample.as_micros() as f64;
        // Envelope-tracking EWMA: fast rise on jitter spikes (0.35), slow decay when calm (0.03) so periodic
        // metro/Wi-Fi jitter spikes keep `gap_wait` above the spike tail without staying high forever.
        let alpha = if sample_us > self.jitter_us { 0.35 } else { 0.03 };
        self.jitter_us += alpha * (sample_us - self.jitter_us);
    }

    /// Adaptive tail-shard NACK grace: `20 ms` baseline (above 1 Mbps / 800 kbps shard intervals) expanding up to
    /// `45 ms` on narrowband links (`~400 kbps`, ~24 ms/shard) to eliminate false tail-loss NACKs.
    pub(crate) fn tail_grace(&self) -> Duration {
        let target_us = (self.inter_shard_us * 2.0).round() as u64;
        Duration::from_micros(target_us).clamp(NACK_TAIL_GRACE_MIN, NACK_TAIL_GRACE_MAX)
    }

    fn record_inter_shard(&mut self, sample: Duration) {
        let sample_us = sample.as_micros() as f64;
        if self.inter_shard_us == 0.0 {
            self.inter_shard_us = sample_us;
        } else {
            let alpha = if sample_us > self.inter_shard_us { 0.5 } else { 0.05 };
            self.inter_shard_us += alpha * (sample_us - self.inter_shard_us);
        }
    }

    /// Whether what the stream carried so far ends between two of its frames.
    pub(crate) fn at_boundary(&self) -> bool {
        self.line_done && !self.out_of_step && self.rem == 0 && self.head_have == 0
    }

    /// What came next on the stream, followed: where the last place in it is that is between two frames (the frames
    /// ready go there), None where there is none.
    pub(crate) fn stream(&mut self, chunk: &[u8], now: Instant) -> Option<usize> {
        let mut at = 0;
        if !self.line_done {
            at = chunk.iter().position(|&b| b == b'\n')? + 1;
            self.line_done = true;
        }
        if self.out_of_step {
            return None;
        }
        let mut boundary = self.at_boundary().then_some(at);
        while at < chunk.len() {
            if self.rem > 0 {
                let take = self.rem.min(chunk.len() - at);
                at += take;
                self.rem -= take;
                if self.rem == 0 {
                    self.frame_done(now);
                    boundary = Some(at);
                }
                continue;
            }
            self.head[self.head_have] = chunk[at];
            self.head_have += 1;
            at += 1;
            if self.head_have == 5 {
                self.head_have = 0;
                self.kind = self.head[0];
                let len = u32::from_be_bytes([self.head[1], self.head[2], self.head[3], self.head[4]]) as usize;
                if len > FRAME_MAX {
                    self.out_of_step = true;
                    return None;
                }
                self.rem = len;
                // A reliable video frame is on its way. It can take longer than the datagram deadline to arrive.
                if self.kind == FRAME_VIDEO {
                    self.first_frame = None;
                }
                if len == 0 {
                    self.frame_done(now);
                    boundary = Some(at);
                }
            }
        }
        boundary
    }

    fn frame_done(&mut self, now: Instant) {
        match self.kind {
            FRAME_CONFIG => {
                self.video_epoch = self.video_epoch.wrapping_add(1);
                let had_frame = self.last_video_epoch == Some(self.video_epoch) || self.video.held.iter().any(|(epoch, _)| *epoch == self.video_epoch);
                Self::config_came(&mut self.video, self.video_epoch, &mut self.ready, FRAME_VIDEO, &mut self.loss, self.clock);
                self.wait_from = None;
                self.first_frame = (!self.video.closed && !had_frame).then_some((self.video_epoch, now + FIRST_FRAME_WAIT));
            }
            FRAME_AUDIO_CONFIG => {
                self.audio_epoch = self.audio_epoch.wrapping_add(1);
                Self::config_came(&mut self.audio, self.audio_epoch, &mut self.ready, FRAME_AUDIO, &mut self.loss, self.clock);
            }
            // (the station sends this kind on the stream now: what came of it as datagrams is no longer to be given)
            FRAME_VIDEO => {
                self.first_frame = None;
                Self::close(&mut self.video);
            }
            FRAME_AUDIO => Self::close(&mut self.audio),
            _ => {}
        }
    }

    fn close(kind: &mut Kind) {
        kind.closed = true;
        kind.pending.clear();
        kind.held.clear();
    }

    /// A config of `kind` came on the stream (its `epoch` now): what was held for it given, what was of the one before
    /// dropped.
    fn config_came(kind: &mut Kind, epoch: u8, ready: &mut VecDeque<(u8, Vec<u8>)>, which: u8, count: &mut LossCount, now: Option<Instant>) {
        match now {
            Some(now) => retain_counted(&mut kind.pending, count, now, |_, p| (p.epoch.wrapping_sub(epoch) as i8) >= 0),
            None => kind.pending.retain(|_, p| (p.epoch.wrapping_sub(epoch) as i8) >= 0),
        }
        while let Some((e, _)) = kind.held.front() {
            match e.wrapping_sub(epoch) as i8 {
                0 => ready.push_back((which, kind.held.pop_front().unwrap().1)),
                d if d < 0 => {
                    kind.held.pop_front();
                }
                _ => break,
            }
        }
    }

    /// A datagram that came on the connection for this view.
    pub(crate) fn datagram(&mut self, d: &[u8], now: Instant) {
        if let Some((token, caps)) = caps_of(d) {
            if token == self.token && (caps & CAP_POINTER) != 0 {
                if let Some(cap) = &self.peer_pointer_cap {
                    cap.store(true, Ordering::Release);
                }
            }
            return;
        }
        let Some(h) = Head::of(d) else { return };
        if h.token != self.token {
            return;
        }
        if h.ack_cap {
            if let Some(cap) = &self.peer_ack_cap {
                cap.store(true, Ordering::Relaxed);
            }
        }
        if h.nack_cap {
            self.peer_nack_cap = true;
        }
        self.clock = Some(now);
        let shard = &d[HEADER_LEN..];
        let video = h.kind == FRAME_VIDEO;
        let kind = if video { &mut self.video } else { &mut self.audio };
        if kind.closed || h.seq <= kind.last {
            return;
        }
        let (whole, inter_shard) = kind.pending.entry(h.seq).or_insert_with(|| Pending::new(&h, now)).take(&h, shard, now, &mut self.loss);
        let jitter_sample = if whole && video {
            let p = kind.pending.get(&h.seq);
            let span = p.map(|p| now.saturating_duration_since(p.first)).unwrap_or(Duration::ZERO);
            let multi = p.is_some_and(|p| p.multi_shard);
            let reorder = if h.seq == kind.last.wrapping_add(1) {
                self.wait_from.map(|wf| now.saturating_duration_since(wf)).unwrap_or(Duration::ZERO)
            } else {
                Duration::ZERO
            };
            let sample = span.max(reorder);
            (multi || !sample.is_zero()).then_some(sample)
        } else {
            None
        };
        // the oldest let go past the window
        let mut lost_next = false;
        while kind.pending.len() > WINDOW {
            let (oldest, p) = kind.pending.pop_first().unwrap();
            self.loss.let_go(&p, now);
            lost_next |= video && oldest == kind.last.wrapping_add(1) && !kind.broken;
        }
        if video {
            if let Some(dt) = inter_shard {
                self.record_inter_shard(dt);
            }
        }
        if let Some(sample) = jitter_sample {
            self.record_jitter(sample);
        }
        if lost_next {
            self.give_up();
        }
        if whole {
            if video {
                self.advance(now);
                if self.video.broken {
                    self.want_keyframe = true;
                }
            } else {
                self.audio_whole(h.seq);
            }
        }
    }

    fn audio_whole(&mut self, seq: u32) {
        let Some(mut p) = self.audio.pending.remove(&seq) else { return };
        let (frame, _) = p.whole.take().unwrap();
        if let Some(prev) = p.prev.take() {
            if seq > 1 && seq - 1 > self.audio.last {
                self.counts.red += 1;
                crate::tally("dgram.audio.red");
                self.gate(false, p.epoch, prev);
            }
        }
        self.audio.last = seq;
        let now = self.clock.unwrap_or(p.first);
        retain_counted(&mut self.audio.pending, &mut self.loss, now, |s, _| s > seq);
        self.counts.audio += 1;
        self.gate(false, p.epoch, frame);
    }

    /// Video frames given as far as they can be: in order from the last given, or from a key frame that came whole.
    fn advance(&mut self, now: Instant) {
        loop {
            let next = self.video.last.wrapping_add(1);
            if !self.video.broken && self.video.pending.get(&next).is_some_and(|p| p.whole.is_some()) {
                let p = self.video.pending.remove(&next).unwrap();
                self.give_video(next, p);
                continue;
            }
            let key = self.video.pending.iter().find(|(s, p)| p.key && p.whole.is_some() && **s > self.video.last).map(|(s, _)| *s);
            match key {
                Some(s) => {
                    let p = self.video.pending.remove(&s).unwrap();
                    retain_counted(&mut self.video.pending, &mut self.loss, now, |q, _| q > s);
                    self.video.broken = false;
                    self.want_keyframe = false;
                    self.give_video(s, p);
                }
                None => break,
            }
        }
        if self.video.broken {
            return;
        }
        let next = self.video.last.wrapping_add(1);
        let gap_wait = self.gap_wait();
        let nack_wait_max = self.nack_wait_max();
        let nack_gap_wait = self.nack_gap_wait();
        let stale = self.stale();
        let stale_max_p = self.stale_max(false);
        let stale_max_k = self.stale_max(true);
        let next_p = self.video.pending.get(&next);
        let has_nack = next_p.is_some_and(|p| p.nack_in_flight(now, nack_wait_max));
        let eff_gap_wait = if has_nack { gap_wait.max(nack_gap_wait) } else { gap_wait };
        let max_ahead = self.max_ahead(has_nack);
        let stale_max = |p: &Pending| if p.key { stale_max_k } else { stale_max_p };
        let next_active = next_p.is_some_and(|p| {
            (now.saturating_duration_since(p.last_activity) < eff_gap_wait || p.nack_in_flight(now, nack_wait_max))
                && now.saturating_duration_since(p.first) < stale_max(p)
        });
        let after = self.video.pending.iter().filter(|(s, p)| **s > next && p.whole.is_some()).map(|(s, p)| (*s, p.whole.as_ref().unwrap().1)).last();
        match after {
            Some((s, _)) if s > next.saturating_add(max_ahead) => self.give_up(),
            Some((s, at)) if s >= next.wrapping_add(2) => {
                if !next_active {
                    self.give_up();
                } else {
                    let from = *self.wait_from.get_or_insert(at);
                    if now.saturating_duration_since(from) >= eff_gap_wait {
                        self.give_up();
                    }
                }
            }
            Some((_, at)) => {
                let from = *self.wait_from.get_or_insert(at);
                if now.saturating_duration_since(from) >= eff_gap_wait
                    || next_p.is_some_and(|p| now.saturating_duration_since(p.first) >= stale_max(p))
                {
                    self.give_up();
                }
            }
            None => {
                self.wait_from = None;
                if next_p.is_some_and(|p| {
                    now.saturating_duration_since(p.last_activity) >= stale
                        || now.saturating_duration_since(p.first) >= stale_max(p)
                }) {
                    self.give_up();
                }
            }
        }
    }

    fn give_video(&mut self, seq: u32, mut p: Pending) {
        self.video.last = seq;
        self.wait_from = None;
        self.last_video_epoch = Some(p.epoch);
        if self.first_frame.is_some_and(|(epoch, _)| epoch == p.epoch) {
            self.first_frame = None;
        }
        self.counts.video += 1;
        let (frame, _) = p.whole.take().unwrap();
        self.gate(true, p.epoch, frame);
    }

    /// The frame waited on cannot be had: none given until a key frame, which the station is asked for.
    fn give_up(&mut self) {
        self.video.broken = true;
        let now = self.clock.unwrap_or_else(Instant::now);
        retain_counted(&mut self.video.pending, &mut self.loss, now, |_, p| p.key);
        self.wait_from = None;
        self.first_frame = None;
        self.want_keyframe = true;
        self.counts.given_up += 1;
        crate::tally("dgram.video.lost");
    }

    /// A frame given where the stream has carried its config; held for it where it has not yet.
    fn gate(&mut self, video: bool, epoch: u8, frame: Vec<u8>) {
        let (kind, seen, which) = if video { (&mut self.video, self.video_epoch, FRAME_VIDEO) } else { (&mut self.audio, self.audio_epoch, FRAME_AUDIO) };
        let overflow = match epoch.wrapping_sub(seen) as i8 {
            0 if kind.held.is_empty() => {
                self.ready.push_back((which, frame));
                false
            }
            d if d < 0 => false,
            _ => {
                kind.held.push_back((epoch, frame));
                let over = kind.held.len() > WINDOW;
                if over {
                    kind.held.clear();
                }
                over
            }
        };
        if overflow && video {
            self.give_up();
        }
    }

    /// When `tick` is to be called next (a frame waited on given up then), if ever.
    pub(crate) fn deadline(&self) -> Option<Instant> {
        if self.video.closed {
            return None;
        }
        if self.video.broken {
            return if self.want_keyframe {
                self.asked_keyframe.map(|at| at + KEYFRAME_EVERY).filter(|at| self.clock.is_some_and(|now| now < *at))
            } else {
                self.asked_keyframe.map(|at| at + KEYFRAME_RETRY)
            };
        }
        let gap_wait = self.gap_wait();
        let nack_wait_max = self.nack_wait_max();
        let next = self.video.last.wrapping_add(1);
        let next_p = self.video.pending.get(&next).filter(|p| p.whole.is_none());
        let has_nack = self.clock.is_some_and(|now| next_p.is_some_and(|p| p.nack_in_flight(now, nack_wait_max)));
        let eff_gap_wait = if has_nack { gap_wait.max(self.nack_gap_wait()) } else { gap_wait };
        let nack_expire = next_p.and_then(|p| {
            p.blocks
                .iter()
                .flatten()
                .filter(|b| b.data.is_none())
                .filter_map(|b| b.nack_last.map(|at| at + nack_wait_max))
                .max()
        });
        let ahead_expire = if has_nack && self.video.pending.iter().any(|(s, p)| *s > next.saturating_add(4) && p.whole.is_some()) {
            nack_expire
        } else {
            None
        };
        let wait = self.wait_from.map(|w| {
            let base = w + eff_gap_wait;
            if has_nack {
                nack_expire.map_or(base, |ne| base.min(ne.max(w + gap_wait)))
            } else {
                base
            }
        });
        let has_after = self.video.pending.iter().any(|(s, p)| *s > next && p.whole.is_some());
        let active_expire = if self.wait_from.is_some()
            && self.video.pending.iter().any(|(s, p)| *s >= next.wrapping_add(2) && p.whole.is_some())
        {
            next_p.map(|p| {
                if has_nack {
                    nack_expire.map_or(p.last_activity + eff_gap_wait, |n| (p.last_activity + gap_wait).max(n))
                } else {
                    p.last_activity + gap_wait
                }
            })
        } else {
            None
        };
        let stale = next_p.map(|p| {
            let hard = p.first + self.stale_max(p.key);
            if has_after && !p.key {
                hard
            } else {
                (p.last_activity + self.stale()).min(hard)
            }
        });
        [wait, active_expire, ahead_expire, stale, self.first_frame.map(|(_, at)| at)].into_iter().flatten().min()
    }

    /// Earliest time `take_nacks` should be called for any incomplete video block when the peer supports `FLAG_NACK`.
    pub(crate) fn nack_deadline(&self) -> Option<Instant> {
        if !self.peer_nack_cap || self.video.closed {
            return None;
        }
        let next = self.video.last.wrapping_add(1);
        let max_seq = self.video.pending.keys().next_back().copied().unwrap_or(0);
        let tail_grace = self.tail_grace();
        let nack_retry = self.nack_retry();
        let nack_lookahead = self.nack_lookahead();
        let mut earliest: Option<Instant> = None;
        for (&s, p) in &self.video.pending {
            if p.whole.is_some() || s <= self.video.last {
                continue;
            }
            if self.video.broken {
                if !p.key {
                    continue;
                }
            } else if s > next.saturating_add(nack_lookahead) && !p.key {
                continue;
            }
            let has_later_frame = max_seq > s;
            for (bi, b) in p.blocks.iter().enumerate() {
                let Some(block) = b else { continue };
                let has_later_block = p.blocks[bi + 1..].iter().any(Option::is_some);
                if let Some(due) = block.nack_due(has_later_frame || has_later_block, tail_grace, nack_retry) {
                    earliest = Some(earliest.map_or(due, |e| e.min(due)));
                }
            }
        }
        let due = earliest?;
        if self.nack_times.len() >= NACK_RATE_MAX {
            if let Some(&oldest) = self.nack_times.front() {
                return Some(due.max(oldest + NACK_RATE_WINDOW));
            }
        }
        Some(due)
    }

    /// Collects due `KIND_NACK` datagrams for incomplete video blocks (only when peer advertised `FLAG_NACK`),
    /// respecting per-block retry caps (`NACK_MAX_PER_BLOCK`) and per-view rate limits (`NACK_RATE_MAX / 100 ms`).
    pub(crate) fn take_nacks(&mut self, now: Instant) -> Vec<Vec<u8>> {
        if !self.peer_nack_cap || self.video.closed {
            return Vec::new();
        }
        while let Some(&front) = self.nack_times.front() {
            if now.saturating_duration_since(front) >= NACK_RATE_WINDOW {
                self.nack_times.pop_front();
            } else {
                break;
            }
        }
        if self.nack_times.len() >= NACK_RATE_MAX {
            return Vec::new();
        }
        let next = self.video.last.wrapping_add(1);
        let max_seq = self.video.pending.keys().next_back().copied().unwrap_or(0);
        let tail_grace = self.tail_grace();
        let nack_retry = self.nack_retry();
        let nack_lookahead = self.nack_lookahead();
        let mut out = Vec::new();
        for (&s, p) in &mut self.video.pending {
            if self.nack_times.len() >= NACK_RATE_MAX {
                break;
            }
            if p.whole.is_some() || s <= self.video.last {
                continue;
            }
            if self.video.broken {
                if !p.key {
                    continue;
                }
            } else if s > next.saturating_add(nack_lookahead) && !p.key {
                continue;
            }
            let has_later_frame = max_seq > s;
            let n_blocks = p.blocks.len();
            for bi in 0..n_blocks {
                if self.nack_times.len() >= NACK_RATE_MAX {
                    break;
                }
                let has_later_block = p.blocks[bi + 1..].iter().any(Option::is_some);
                let Some(block) = p.blocks[bi].as_mut() else { continue };
                let has_later = has_later_frame || has_later_block;
                let Some(due) = block.nack_due(has_later, tail_grace, nack_retry) else { continue };
                if now < due {
                    continue;
                }
                let include_tail = has_later || now.saturating_duration_since(block.last_at) >= tail_grace;
                let missing = block.missing_data_shards(include_tail);
                if missing.is_empty() {
                    continue;
                }
                if let Some(pkt) = nack_bytes(self.token, s, bi as u8, &missing) {
                    block.nack_sent += 1;
                    block.nack_last = Some(now);
                    self.nack_times.push_back(now);
                    self.counts.nacks += 1;
                    out.push(pkt);
                }
            }
        }
        out
    }

    pub(crate) fn tick(&mut self, now: Instant) {
        self.clock = Some(now);
        if self.video.closed {
            return;
        }
        if self.video.broken {
            if !self.want_keyframe && self.asked_keyframe.is_some_and(|at| now.duration_since(at) >= KEYFRAME_RETRY) {
                // Count any timed-out incomplete keyframe shards into `self.loss` immediately so the peer
                // raises FEC parity instead of retrying with zero parity.
                let stale = self.stale();
                retain_counted(&mut self.video.pending, &mut self.loss, now, |_, p| {
                    p.whole.is_some() || now.saturating_duration_since(p.last_activity) < stale
                });
                self.want_keyframe = true;
            }
            return;
        }
        if self.first_frame.is_some_and(|(_, at)| now >= at) {
            retain_counted(&mut self.video.pending, &mut self.loss, now, |_, p| p.whole.is_some());
            self.give_up();
            return;
        }
        // If an incomplete keyframe at the head of the stream went stale, count its missing shards immediately.
        let next = self.video.last.wrapping_add(1);
        let stale = self.stale();
        let stale_key = self.video.pending.get(&next).is_some_and(|p| {
            p.key
                && p.whole.is_none()
                && (now.saturating_duration_since(p.last_activity) >= stale
                    || now.saturating_duration_since(p.first) >= STALE_MAX_KEY)
        });
        if stale_key {
            retain_counted(&mut self.video.pending, &mut self.loss, now, |s, _| s != next);
            self.give_up();
            return;
        }
        self.advance(now);
    }

    /// Whether the station is to be asked for a key frame now (`KEYFRAME_FRAME` on the stream).
    pub(crate) fn take_keyframe(&mut self, now: Instant) -> bool {
        if !self.want_keyframe {
            return false;
        }
        if self.asked_keyframe.is_some_and(|at| now.duration_since(at) < KEYFRAME_EVERY) {
            // (asked lately: asked again only while still broken, once that long has gone)
            return false;
        }
        self.want_keyframe = false;
        self.asked_keyframe = Some(now);
        self.counts.keyframes += 1;
        true
    }

    /// The loss to say to the sending end now (`report_bytes`), if it is time to.
    pub(crate) fn take_report(&mut self, now: Instant) -> Option<[u8; REPORT_LEN]> {
        let (ppm, shards) = self.loss.report(now)?;
        Some(report_bytes(self.token, ppm, shards))
    }

    /// The frames ready, whole, appended to `out`.
    pub(crate) fn drain_into(&mut self, out: &mut Vec<u8>) {
        while let Some((kind, body)) = self.ready.pop_front() {
            out.push(kind);
            out.extend((body.len() as u32).to_be_bytes());
            out.extend(body);
        }
    }
}

// ---- A connection's datagrams, to the views they are for ----

/// The datagrams a view's token is given at most while not taken (a reader that stopped): the newest are dropped.
const ROUTE_QUEUE: usize = 4096;

/// Maximum buffered datagram ACKs per view before newest are dropped.
const ACK_QUEUE: usize = 256;

/// Latest-only causal `(epoch, seq)` coalescing slot for unreliable `KIND_POINTER` datagrams arriving for a view.
#[derive(Default)]
struct PointerSlot {
    station_epoch: u32,
    last_accepted: Option<(u32, u32)>,
    pending: Option<(u32, u32, u16, u16)>,
    closed: bool,
    #[cfg(test)]
    offer_notify: Arc<tokio::sync::Notify>,
}

impl PointerSlot {
    /// Records `(epoch, seq, x_u16, y_u16)` when causally valid and lexicographically newer than `last_accepted`.
    /// Returns `true` ONLY when `epoch == station_epoch` (caller should wake `pointer_notify`); future epochs stay
    /// buffered silently until `set_epoch` advances `station_epoch`.
    fn offer(&mut self, epoch: u32, seq: u32, x_u16: u16, y_u16: u16) -> bool {
        if self.closed {
            return false;
        }
        let epoch_ahead = epoch.wrapping_sub(self.station_epoch) as i32;
        if !(0..=MAX_POINTER_EPOCH_AHEAD).contains(&epoch_ahead) {
            return false;
        }
        let newer = match self.last_accepted {
            None => true,
            Some((le, ls)) => {
                let ec = epoch.wrapping_sub(le) as i32;
                ec > 0 || (ec == 0 && (seq.wrapping_sub(ls) as i32) > 0)
            }
        };
        if !newer {
            return false;
        }
        self.last_accepted = Some((epoch, seq));
        self.pending = Some((epoch, seq, x_u16, y_u16));
        #[cfg(test)]
        self.offer_notify.notify_waiters();
        epoch_ahead == 0
    }

    fn set_epoch(&mut self, epoch: u32) {
        self.station_epoch = epoch;
        if let Some((pe, _, _, _)) = self.pending {
            if (pe.wrapping_sub(epoch) as i32) < 0 {
                self.pending = None;
            }
        }
    }

    fn take_ready(&mut self) -> Option<(u16, u16)> {
        if self.closed {
            self.pending = None;
            return None;
        }
        let (pe, _, x, y) = self.pending?;
        let cmp = pe.wrapping_sub(self.station_epoch) as i32;
        if cmp == 0 {
            self.pending = None;
            Some((x, y))
        } else if cmp < 0 {
            self.pending = None;
            None
        } else {
            None
        }
    }

    fn close(&mut self) {
        self.closed = true;
        self.pending = None;
    }
}

struct AckSink {
    tx: mpsc::Sender<(u64, u32)>,
    has_acked: Arc<AtomicBool>,
    pointer: Arc<StdMutex<PointerSlot>>,
    pointer_notify: Arc<tokio::sync::Notify>,
}

/// A connection's datagrams read once views ask for them (`route`, `hear`, `hear_acks`), each frame's given to the view
/// its token names, each report to the view sending under it, and each datagram ACK or hover pointer to its view's read
/// half; others (`conn.answers`' one byte, a view's gone) passed over. Read until the last view lets go. One a
/// connection, whoever asks (the shell's or the addon's slot, or a view sent).
pub(crate) struct Demux {
    /// The connection's `stable_id` (its entry in `demuxes`).
    id: usize,
    conn: Connection,
    routes: StdMutex<HashMap<u32, mpsc::Sender<Bytes>>>,
    reports: StdMutex<HashMap<u32, Arc<PeerLoss>>>,
    acks: StdMutex<HashMap<u32, AckSink>>,
    nacks: StdMutex<HashMap<u32, Arc<RtxCache>>>,
    task: StdMutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for Demux {
    fn drop(&mut self) {
        if let Some(task) = self.task.lock().unwrap().take() {
            task.abort();
        }
        let mut all = demuxes().lock().unwrap();
        if all.get(&self.id).is_some_and(|w| w.strong_count() == 0) {
            all.remove(&self.id);
        }
    }
}

/// Every connection's reader, by its `stable_id`: a connection is read by one only.
fn demuxes() -> &'static StdMutex<HashMap<usize, Weak<Demux>>> {
    static ALL: OnceLock<StdMutex<HashMap<usize, Weak<Demux>>>> = OnceLock::new();
    ALL.get_or_init(StdMutex::default)
}

/// Non-blocking datagram send that drops `data` instead of evicting already-queued media datagrams when the
/// connection's datagram send buffer is saturated (unlike `Connection::send_datagram`, which drops oldest).
fn try_send_datagram_no_drop(conn: &Connection, data: Bytes) -> bool {
    if conn.datagram_send_buffer_space() < data.len() {
        return false;
    }
    let mut fut = std::pin::pin!(conn.send_datagram_wait(data));
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    matches!(std::future::Future::poll(fut.as_mut(), &mut cx), std::task::Poll::Ready(Ok(())))
}

/// `conn`'s reader (`slot`'s, or the one started for it elsewhere, or a new one).
fn demux_of(slot: Option<&StdMutex<Weak<Demux>>>, conn: &Connection) -> Arc<Demux> {
    let mut slot = slot.map(|s| s.lock().unwrap());
    if let Some(d) = slot.as_ref().and_then(|s| s.upgrade()) {
        return d;
    }
    let id = conn.stable_id();
    let mut all = demuxes().lock().unwrap();
    let d = match all.get(&id).and_then(Weak::upgrade) {
        Some(d) => d,
        None => {
            let d = Arc::new(Demux {
                id,
                conn: conn.clone(),
                routes: StdMutex::default(),
                reports: StdMutex::default(),
                acks: StdMutex::default(),
                nacks: StdMutex::default(),
                task: StdMutex::default(),
            });
            let (weak, conn) = (Arc::downgrade(&d), conn.clone());
            let task = tokio::spawn(async move {
                while let Ok(datagram) = conn.read_datagram().await {
                    let Some(demux) = weak.upgrade() else { break };
                    if let Some((token, ppm)) = report_of(&datagram) {
                        let to = demux.reports.lock().unwrap().get(&token).cloned();
                        if let Some(to) = to {
                            to.heard(ppm, Instant::now());
                            crate::tally("dgram.loss.heard");
                        }
                        continue;
                    }
                    if let Some((token, ts, wait_us)) = ack_of(&datagram) {
                        let to = demux.acks.lock().unwrap().get(&token).map(|s| (s.tx.clone(), Arc::clone(&s.has_acked)));
                        if let Some((tx, has_acked)) = to {
                            has_acked.store(true, Ordering::Release);
                            let _ = tx.try_send((ts, wait_us));
                            crate::tally("dgram.ack.heard");
                        }
                        continue;
                    }
                    if let Some((token, epoch, seq, x_u16, y_u16)) = pointer_of(&datagram) {
                        let to = demux.acks.lock().unwrap().get(&token).map(|s| (Arc::clone(&s.pointer), Arc::clone(&s.pointer_notify)));
                        if let Some((slot, notify)) = to {
                            if slot.lock().unwrap().offer(epoch, seq, x_u16, y_u16) {
                                notify.notify_one();
                                crate::tally("dgram.pointer.heard");
                            }
                        }
                        continue;
                    }
                    if let Some((token, seq, block, shards)) = nack_of(&datagram) {
                        let rtx = demux.nacks.lock().unwrap().get(&token).cloned();
                        if let Some(rtx) = rtx {
                            let to_send = rtx.handle_nack(seq, block, &shards, Instant::now());
                            for pkt in to_send {
                                if try_send_datagram_no_drop(&conn, pkt) {
                                    crate::tally("dgram.rtx.sent");
                                }
                            }
                            crate::tally("dgram.nack.heard");
                        }
                        continue;
                    }
                    if let Some((token, _caps)) = caps_of(&datagram) {
                        let to = demux.routes.lock().unwrap().get(&token).cloned();
                        if let Some(to) = to {
                            let _ = to.try_send(datagram);
                        }
                        continue;
                    }
                    let Some(h) = Head::of(&datagram) else { continue };
                    let to = demux.routes.lock().unwrap().get(&h.token).cloned();
                    if let Some(to) = to {
                        let _ = to.try_send(datagram);
                    }
                }
            });
            *d.task.lock().unwrap() = Some(task);
            all.insert(id, Arc::downgrade(&d));
            d
        }
    };
    if let Some(slot) = slot.as_mut() {
        **slot = Arc::downgrade(&d);
    }
    d
}

/// A view's datagrams, given to it till this is dropped.
pub(crate) struct Route {
    demux: Arc<Demux>,
    token: u32,
}

impl Drop for Route {
    fn drop(&mut self) {
        self.demux.routes.lock().unwrap().remove(&self.token);
    }
}

/// The datagrams of `conn` for `token` (its connection's reader started where none is: `slot` holds it): None where
/// another view of it has that token.
pub(crate) fn route(slot: &StdMutex<Weak<Demux>>, conn: &Connection, token: u32) -> Option<(Route, mpsc::Receiver<Bytes>)> {
    if token == 0 {
        return None;
    }
    let demux = demux_of(Some(slot), conn);
    let (to, rx) = mpsc::channel(ROUTE_QUEUE);
    {
        let mut routes = demux.routes.lock().unwrap();
        if routes.contains_key(&token) {
            return None;
        }
        routes.insert(token, to);
    }
    Some((Route { demux, token }, rx))
}

/// A view's receiving end at the shell or the addon: what it follows, and its datagrams.
pub(crate) struct MediaRx {
    pub(crate) media: MediaIn,
    pub(crate) rx: mpsc::Receiver<Bytes>,
    /// The route's channel ended (its connection's reader stopped): only the stream from here.
    pub(crate) rx_done: bool,
    pub(crate) _route: Route,
}

impl MediaRx {
    fn flush_nacks(&mut self, now: Instant) {
        for nack in self.media.take_nacks(now) {
            if self._route.demux.conn.send_datagram(Bytes::from(nack)).is_ok() {
                crate::tally("dgram.nack.sent");
            }
        }
    }

    /// Combined deadline for frame give-up/keyframe retry and packet-level NACK emission.
    pub(crate) fn deadline(&self) -> Option<Instant> {
        [self.media.deadline(), self.media.nack_deadline()].into_iter().flatten().min()
    }

    /// Advances receiver timers and transmits any due `KIND_NACK` and `KIND_REPORT` datagrams.
    pub(crate) fn tick(&mut self, now: Instant) {
        self.media.rtt.of(&self._route.demux.conn, now);
        self.media.tick(now);
        self.flush_nacks(now);
        if let Some(report) = self.media.take_report(now) {
            if self._route.demux.conn.send_datagram(Bytes::copy_from_slice(&report)).is_ok() {
                crate::tally("dgram.loss.told");
            }
        }
    }

    /// Every datagram waiting taken in.
    pub(crate) fn take_waiting(&mut self, first: Option<Bytes>, now: Instant) {
        match first {
            Some(d) => {
                self.media.rtt.of(&self._route.demux.conn, now);
                self.media.datagram(&d, now);
            }
            None => self.rx_done = true,
        }
        while let Ok(d) = self.rx.try_recv() {
            self.media.datagram(&d, now);
        }
        self.flush_nacks(now);
        // (the loss its frames had said back to the sending end, which makes its parity for it)
        if let Some(report) = self.media.take_report(now) {
            if self._route.demux.conn.send_datagram(Bytes::copy_from_slice(&report)).is_ok() {
                crate::tally("dgram.loss.told");
            }
        }
    }

    /// The next datagram (pending forever once the route ended).
    pub(crate) async fn next(&mut self) -> Option<Bytes> {
        if self.rx_done {
            return std::future::pending().await;
        }
        self.rx.recv().await
    }
}

/// Tracks client -> station binary frame boundaries so datagram ACKs and hover pointers are only injected between
/// frames, never inside one, and counts completed reliable `FRAME_INPUT` frames (`reliable_epoch`) as an exact causal
/// barrier for unreliable `KIND_POINTER` datagrams.
#[derive(Default)]
pub(crate) struct AckFraming {
    head: [u8; 5],
    head_have: usize,
    kind: u8,
    rem: usize,
    out_of_step: bool,
    reliable_epoch: u32,
}

impl AckFraming {
    pub(crate) fn at_boundary(&self) -> bool {
        !self.out_of_step && self.rem == 0 && self.head_have == 0
    }

    pub(crate) fn reliable_epoch(&self) -> u32 {
        self.reliable_epoch
    }

    pub(crate) fn is_out_of_step(&self) -> bool {
        self.out_of_step
    }

    fn finish_frame(&mut self) {
        if self.kind == FRAME_INPUT {
            self.reliable_epoch = self.reliable_epoch.wrapping_add(1);
        }
    }

    /// Advances over `chunk` and returns the last offset in `chunk` that lies between two frames (if any).
    pub(crate) fn stream(&mut self, chunk: &[u8]) -> Option<usize> {
        if self.out_of_step {
            return None;
        }
        let mut at = 0;
        let mut boundary = self.at_boundary().then_some(0);
        while at < chunk.len() {
            if self.rem > 0 {
                let take = self.rem.min(chunk.len() - at);
                at += take;
                self.rem -= take;
                if self.rem == 0 {
                    self.finish_frame();
                    boundary = Some(at);
                }
                continue;
            }
            self.head[self.head_have] = chunk[at];
            self.head_have += 1;
            at += 1;
            if self.head_have == 5 {
                self.head_have = 0;
                self.kind = self.head[0];
                let len = u32::from_be_bytes([self.head[1], self.head[2], self.head[3], self.head[4]]) as usize;
                if len > FRAME_MAX {
                    self.out_of_step = true;
                    return None;
                }
                self.rem = len;
                if len == 0 {
                    self.finish_frame();
                    boundary = Some(at);
                }
            }
        }
        boundary
    }
}

struct AckRoute {
    demux: Arc<Demux>,
    token: u32,
    tx: mpsc::Sender<(u64, u32)>,
}

impl Drop for AckRoute {
    fn drop(&mut self) {
        let mut acks = self.demux.acks.lock().unwrap();
        if acks.get(&self.token).is_some_and(|s| s.tx.same_channel(&self.tx)) {
            acks.remove(&self.token);
        }
    }
}

/// Wakeup event returned by `AckRx::next()`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AckEvent {
    Ack(u64, u32),
    Pointer,
}

/// Station-side receiver for unreliable `KIND_ACK` and `KIND_POINTER` datagrams of a view, injecting standard 17-byte
/// `KIND.ack` frames and `FRAME_INPUT` hover pointer frames into the stream's read half at frame boundaries.
pub(crate) struct AckRx {
    framing: AckFraming,
    rx: mpsc::Receiver<(u64, u32)>,
    rx_done: bool,
    ready: VecDeque<(u64, u32)>,
    pointer_slot: Arc<StdMutex<PointerSlot>>,
    pointer_notify: Arc<tokio::sync::Notify>,
    _route: AckRoute,
}

impl AckRx {
    pub(crate) fn at_boundary(&self) -> bool {
        self.framing.at_boundary()
    }

    pub(crate) fn on_stream_close(&mut self) {
        self.pointer_slot.lock().unwrap().close();
    }

    pub(crate) fn stream(&mut self, chunk: &[u8]) -> Option<usize> {
        let b = self.framing.stream(chunk);
        let mut slot = self.pointer_slot.lock().unwrap();
        if self.framing.is_out_of_step() {
            slot.close();
        } else {
            slot.set_epoch(self.framing.reliable_epoch());
        }
        b
    }

    pub(crate) fn take_waiting(&mut self, first: Option<AckEvent>) {
        match first {
            Some(AckEvent::Ack(ts, wait_us)) => self.ready.push_back((ts, wait_us)),
            Some(AckEvent::Pointer) => {}
            None => {
                self.rx_done = true;
                self.pointer_slot.lock().unwrap().close();
                return;
            }
        }
        while let Ok(a) = self.rx.try_recv() {
            self.ready.push_back(a);
        }
    }

    pub(crate) fn drain_into(&mut self, out: &mut Vec<u8>) {
        while let Some((ts, wait_us)) = self.ready.pop_front() {
            out.extend_from_slice(&ack_frame_bytes(ts, wait_us));
        }
        if !self.framing.is_out_of_step() && !self.rx_done {
            if let Some((x_u16, y_u16)) = self.pointer_slot.lock().unwrap().take_ready() {
                out.extend_from_slice(&pointer_frame_bytes(x_u16, y_u16));
            }
        }
    }

    pub(crate) async fn next(&mut self) -> Option<AckEvent> {
        if self.rx_done {
            return std::future::pending().await;
        }
        tokio::select! {
            a = self.rx.recv() => a.map(|(ts, wait_us)| AckEvent::Ack(ts, wait_us)),
            _ = self.pointer_notify.notified() => Some(AckEvent::Pointer),
        }
    }
}

/// Registers datagram ACK and hover pointer reception for `token` on `conn` (sharing the connection's `Demux`),
/// flipping `has_acked` once the first ACK arrives. None outside a tokio runtime.
pub(crate) fn hear_acks(conn: &Connection, token: u32, has_acked: Arc<AtomicBool>) -> Option<AckRx> {
    if token == 0 {
        return None;
    }
    tokio::runtime::Handle::try_current().ok()?;
    let demux = demux_of(None, conn);
    let (tx, rx) = mpsc::channel(ACK_QUEUE);
    let pointer = Arc::new(StdMutex::new(PointerSlot::default()));
    let pointer_notify = Arc::new(tokio::sync::Notify::new());
    demux.acks.lock().unwrap().insert(
        token,
        AckSink {
            tx: tx.clone(),
            has_acked,
            pointer: Arc::clone(&pointer),
            pointer_notify: Arc::clone(&pointer_notify),
        },
    );
    Some(AckRx {
        framing: AckFraming::default(),
        rx,
        rx_done: false,
        ready: VecDeque::new(),
        pointer_slot: pointer,
        pointer_notify,
        _route: AckRoute { demux, token, tx },
    })
}

/// Until `at` (forever where it is none: `MediaIn::deadline`).
pub(crate) async fn until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn video_body(key: bool, ts: u64, len: usize, fill: u8) -> Vec<u8> {
        let mut b = vec![key as u8];
        b.extend(ts.to_be_bytes());
        b.extend((0..len).map(|i| (i as u8).wrapping_mul(31).wrapping_add(fill)));
        b
    }

    fn config(n: u8) -> Vec<u8> {
        frame_bytes(FRAME_CONFIG, format!(r#"{{"codec":"h264","width":{n}}}"#).as_bytes())
    }

    fn stream_of(media: &mut MediaIn, bytes: &[u8]) -> Vec<u8> {
        stream_at(media, bytes, Instant::now())
    }

    fn stream_at(media: &mut MediaIn, bytes: &[u8], now: Instant) -> Vec<u8> {
        // what a read gives: the stream's bytes with the frames ready put at its last boundary
        let mut out = Vec::new();
        match media.stream(bytes, now) {
            Some(b) => {
                out.extend_from_slice(&bytes[..b]);
                media.drain_into(&mut out);
                out.extend_from_slice(&bytes[b..]);
            }
            None => out.extend_from_slice(bytes),
        }
        out
    }

    fn given(media: &mut MediaIn) -> Vec<(u8, Vec<u8>)> {
        media.ready.drain(..).collect()
    }

    #[test]
    fn reed_solomon_makes_a_block_again_from_any_k_of_its_shards() {
        let mut seed = 7u32;
        let mut rand = || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed
        };
        for (k, m) in [(1, 1), (2, 1), (5, 3), (16, 4), (48, 24), (48, 1), (3, 0)] {
            let data: Vec<Vec<u8>> = (0..k).map(|_| (0..97).map(|_| rand() as u8).collect()).collect();
            let parity = rs_encode(&data, m);
            let all: Vec<Vec<u8>> = data.iter().chain(parity.iter()).cloned().collect();
            for _ in 0..40 {
                // drop m of them, at random
                let mut shards: Vec<Option<Vec<u8>>> = all.iter().cloned().map(Some).collect();
                let mut dropped = 0;
                while dropped < m {
                    let i = rand() as usize % (k + m);
                    if shards[i].is_some() {
                        shards[i] = None;
                        dropped += 1;
                    }
                }
                assert_eq!(rs_decode(k, &shards, 97).as_ref(), Some(&data), "k {k} m {m}");
                // one more lost: not to be had
                if let Some(i) = (0..k + m).find(|&i| shards[i].is_some()) {
                    shards[i] = None;
                    assert_eq!(rs_decode(k, &shards, 97), None);
                }
            }
        }
    }

    #[test]
    fn the_parity_grows_with_the_loss() {
        // clean LAN (< 0.1% loss): bypass RS parity completely
        assert_eq!(parity_for(1, false, 0.0), 0);
        assert_eq!(parity_for(1, true, 0.0), 0);
        assert_eq!(parity_for(2, false, 0.0), 0);
        assert_eq!(parity_for(40, false, 0.0005), 0);
        assert_eq!(parity_for(48, true, 0.0009), 0);
        // once measurable loss (>= 0.1%) is seen: a tenth (a key frame 15%, two at least)
        assert_eq!(parity_for(1, false, 0.001), 1);
        assert_eq!(parity_for(1, true, 0.001), 1);
        assert_eq!(parity_for(2, false, 0.002), 1);
        assert_eq!(parity_for(10, false, 0.002), 1);
        assert_eq!(parity_for(11, false, 0.002), 2);
        assert_eq!(parity_for(20, false, 0.002), 2);
        assert_eq!(parity_for(30, false, 0.002), 3);
        assert_eq!(parity_for(40, false, 0.002), 4);
        assert_eq!(parity_for(48, false, 0.004), 5);
        assert_eq!(parity_for(2, true, 0.002), 2);
        assert_eq!(parity_for(42, true, 0.002), 7);
        assert_eq!(parity_for(48, true, 0.002), 8);
        assert_eq!(parity_for(20, false, 0.01), 4); // 20 * 0.17
        assert_eq!(parity_for(20, false, 0.02), 4); // 20 * 0.20
        assert_eq!(parity_for(20, false, 0.05), 6); // 20 * 0.29
        assert_eq!(parity_for(17, false, 0.063), 6); // 17 * 0.329: three bursts of two
        // bursts: four at least from 2%, six from 4% in a block of 12 or more
        assert_eq!(parity_for(5, false, 0.02), 4);
        assert_eq!(parity_for(3, false, 0.02), 1);
        assert_eq!(parity_for(10, false, 0.019), 2);
        assert_eq!(parity_for(12, false, 0.04), 6);
        assert_eq!(parity_for(11, false, 0.04), 4);
        assert_eq!(parity_for(2, true, 0.01), 2);
        assert_eq!(parity_for(48, false, 0.5), 21); // 48 * 0.42
        assert_eq!(parity_for(48, true, 0.006), 8); // never below the clean link's
        assert_eq!(parity_for(48, true, 0.01), 9); // 48 * 0.17
        assert_eq!(parity_for(48, true, 0.5), 21);
        let mut meter = LossMeter::default();
        let t0 = Instant::now();
        assert_eq!(meter.update(t0, 0, 0), 0.0);
        assert_eq!(meter.update(t0 + Duration::from_millis(250), 5, 100), 0.05);
        // (read again only once LOSS_EVERY has gone)
        assert_eq!(meter.update(t0 + Duration::from_millis(300), 100, 100), 0.05);
        assert_eq!(meter.update(t0 + Duration::from_millis(500), 100, 200), 0.95);
        assert_eq!(meter.update(t0 + Duration::from_millis(750), 100, 300), 0.0);
    }

    /// A sequence of frames as datagrams (`loss` 0: one parity shard).
    fn send(token: u32, frames: &[(u8, bool, Vec<u8>)], epoch: u8, loss: f64) -> Vec<Vec<Vec<u8>>> {
        let (mut vs, mut aus) = (0u32, 0u32);
        let mut prev: Option<Vec<u8>> = None;
        frames
            .iter()
            .map(|(kind, key, body)| {
                let seq = if *kind == FRAME_VIDEO {
                    vs += 1;
                    vs
                } else {
                    aus += 1;
                    aus
                };
                let d = datagrams_of(token, *kind, *key, epoch, seq, body, if *kind == FRAME_AUDIO { prev.as_deref() } else { None }, 1200, loss).unwrap();
                if *kind == FRAME_AUDIO {
                    prev = Some(body.clone());
                }
                d
            })
            .collect()
    }

    #[test]
    fn frames_come_whole_whatever_shards_of_them_were_lost_within_their_parity() {
        let t = Instant::now();
        let mut media = MediaIn::new(9, false);
        assert_eq!(stream_of(&mut media, &config(1)), config(1));
        let bodies: Vec<Vec<u8>> = (0..5).map(|i| video_body(i == 0, i as u64, [70_000, 3_000, 900, 120_000, 5][i], i as u8)).collect();
        let frames: Vec<(u8, bool, Vec<u8>)> = bodies.iter().enumerate().map(|(i, b)| (FRAME_VIDEO, i == 0, b.clone())).collect();
        let sent = send(9, &frames, 1, 0.05);
        for dgrams in &sent {
            // each block loses as many as its parity: the first of each
            let mut lost_in: HashMap<u8, usize> = HashMap::new();
            for d in dgrams {
                let h = Head::of(d).unwrap();
                let lost = lost_in.entry(h.block).or_default();
                if *lost < h.m as usize && h.shard % 2 == 0 {
                    *lost += 1;
                    continue;
                }
                media.datagram(d, t);
            }
        }
        let got = given(&mut media);
        assert_eq!(got, bodies.iter().map(|b| (FRAME_VIDEO, b.clone())).collect::<Vec<_>>());
        assert_eq!(media.counts.given_up, 0);
        assert!(!media.take_keyframe(t));
    }

    #[test]
    fn other_datagrams_on_the_connection_are_passed_over() {
        let t = Instant::now();
        let mut media = MediaIn::new(9, false);
        stream_of(&mut media, &config(1));
        // conn.answers' probe, another view's, one cut short, one that says nonsense
        media.datagram(&[0], t);
        let other = send(10, &[(FRAME_VIDEO, true, video_body(true, 1, 10, 0))], 1, 0.0);
        for d in &other[0] {
            media.datagram(d, t);
        }
        let mine = send(9, &[(FRAME_VIDEO, true, video_body(true, 1, 10, 0))], 1, 0.0);
        media.datagram(&mine[0][0][..HEADER_LEN], t);
        let mut bad = mine[0][0].clone();
        bad[13] = 0;
        media.datagram(&bad, t);
        assert!(media.ready.is_empty());
        assert!(Head::of(&[0]).is_none());
        media.datagram(&mine[0][0], t);
        assert_eq!(given(&mut media).len(), 1);
    }

    #[test]
    fn a_frame_of_a_config_still_coming_waits_for_it() {
        let t = Instant::now();
        let mut media = MediaIn::new(3, true);
        let line = b"{\"status\":200}\n";
        let key = video_body(true, 1, 2000, 1);
        let p = video_body(false, 2, 100, 2);
        // the key frame of the first config comes before the config (its stream retransmitted)
        for d in send(3, &[(FRAME_VIDEO, true, key.clone()), (FRAME_VIDEO, false, p.clone())], 1, 0.0).iter().flatten() {
            media.datagram(d, t);
        }
        assert!(media.ready.is_empty(), "held for the config");
        // the stream: the reply's line, then the config cut in two
        let mut wire = line.to_vec();
        wire.extend(config(1));
        assert_eq!(stream_of(&mut media, &wire[..wire.len() - 3]), wire[..wire.len() - 3].to_vec());
        let out = stream_of(&mut media, &wire[wire.len() - 3..]);
        let mut want = wire[wire.len() - 3..].to_vec();
        want.extend(frame_bytes(FRAME_VIDEO, &key));
        want.extend(frame_bytes(FRAME_VIDEO, &p));
        assert_eq!(out, want, "given right after the config");
        assert_eq!(media.deadline(), None, "a frame received ahead of its config needs no retry");
        // a frame of the config before, late: dropped
        let old = datagrams_of(3, FRAME_VIDEO, false, 0, 3, &video_body(false, 3, 10, 3), None, 1200, 0.0).unwrap();
        media.datagram(&old[0], t);
        assert!(media.ready.is_empty());
    }

    #[test]
    fn frames_are_put_between_the_streams_frames_never_inside_one() {
        let t = Instant::now();
        let mut media = MediaIn::new(3, false);
        stream_of(&mut media, &config(1));
        let state = frame_bytes(3, br#"{"title":"a long state"}"#);
        // half a state came
        assert_eq!(stream_of(&mut media, &state[..7]), state[..7].to_vec());
        assert!(!media.at_boundary());
        let key = video_body(true, 1, 10, 1);
        for d in send(3, &[(FRAME_VIDEO, true, key.clone())], 1, 0.0).iter().flatten() {
            media.datagram(d, t);
        }
        assert_eq!(media.ready.len(), 1, "ready, not given inside the state");
        // the rest of it and the start of another: given between the two
        let mut rest = state[7..].to_vec();
        rest.extend(&state[..2]);
        let out = stream_of(&mut media, &rest);
        let mut want = state[7..].to_vec();
        want.extend(frame_bytes(FRAME_VIDEO, &key));
        want.extend(&state[..2]);
        assert_eq!(out, want);
    }

    #[test]
    fn a_frame_lost_past_its_parity_is_never_given_and_a_key_frame_is_asked_for() {
        let t = Instant::now();
        let mut media = MediaIn::new(5, false);
        stream_of(&mut media, &config(1));
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..6).map(|i| (FRAME_VIDEO, i == 0 || i == 5, video_body(i == 0 || i == 5, i, 3000, i as u8))).collect();
        let sent = send(5, &frames, 1, 0.0);
        let take = |media: &mut MediaIn, i: usize, at: Instant| sent[i].iter().for_each(|d| media.datagram(d, at));
        take(&mut media, 0, t);
        take(&mut media, 1, t);
        // frame 3 (seq 3) loses two shards with one parity
        for d in sent[2].iter().skip(2) {
            media.datagram(d, t);
        }
        // 4 comes whole: waited GAP_WAIT_MIN (12 ms) for 3
        take(&mut media, 3, t + Duration::from_millis(1));
        assert_eq!(given(&mut media).len(), 2);
        assert_eq!(media.deadline(), Some(t + Duration::from_millis(1) + GAP_WAIT_MIN));
        media.tick(t + Duration::from_millis(1) + GAP_WAIT_MIN);
        assert_eq!(media.counts.given_up, 1);
        assert!(media.take_keyframe(t + Duration::from_millis(1) + GAP_WAIT_MIN));
        // (asked once in KEYFRAME_EVERY)
        take(&mut media, 4, t + Duration::from_millis(20));
        assert!(!media.take_keyframe(t + Duration::from_millis(20)));
        assert!(media.ready.is_empty(), "nothing given that lost its reference");
        // the key frame: given at once, and on from it
        take(&mut media, 5, t + Duration::from_millis(30));
        assert_eq!(given(&mut media), vec![(FRAME_VIDEO, frames[5].2.clone())]);
        assert!(!media.video.broken);
    }

    #[test]
    fn a_key_frame_lost_itself_on_a_still_screen_is_asked_for_again() {
        let t = Instant::now();
        let ms = |n: u64| t + Duration::from_millis(n);
        let mut media = MediaIn::new(5, false);
        stream_of(&mut media, &config(1));
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..5).map(|i| (FRAME_VIDEO, i == 0 || i >= 3, video_body(i == 0 || i >= 3, i, 3000, i as u8))).collect();
        let sent = send(5, &frames, 1, 0.0);
        sent[0].iter().for_each(|d| media.datagram(d, t));
        // 2 loses two shards with one parity, 3 comes whole: 2 given up GAP_WAIT_MIN on, a key frame asked for
        sent[1].iter().skip(2).for_each(|d| media.datagram(d, t));
        sent[2].iter().for_each(|d| media.datagram(d, t));
        media.tick(ms(15));
        assert_eq!(media.counts.given_up, 1);
        assert!(media.take_keyframe(ms(15)));
        // the key frame sent for it loses past its two parity shards too, and then the screen is still: nothing more comes
        for d in sent[3].iter().skip(3) {
            media.datagram(d, ms(25));
        }
        assert!(!media.take_keyframe(ms(25)));
        assert_eq!(media.deadline(), Some(ms(515)), "asked again KEYFRAME_RETRY after");
        media.tick(ms(400));
        assert!(!media.take_keyframe(ms(400)));
        media.tick(ms(515));
        assert_eq!(media.deadline(), None, "nothing waited for until it is asked");
        assert!(media.take_keyframe(ms(515)));
        assert_eq!(media.deadline(), Some(ms(1015)));
        // the next key frame comes whole: given, and nothing more to wait for
        sent[4].iter().for_each(|d| media.datagram(d, ms(530)));
        assert_eq!(given(&mut media).into_iter().map(|g| g.1).collect::<Vec<_>>(), vec![frames[0].2.clone(), frames[4].2.clone()]);
        assert_eq!(media.deadline(), None);
        assert!(!media.take_keyframe(ms(530)));
    }

    #[test]
    fn another_loss_soon_after_recovery_waits_for_the_next_keyframe_slot() {
        let t = Instant::now();
        let ms = |n: u64| t + Duration::from_millis(n);
        let mut media = MediaIn::new(5, false);
        stream_at(&mut media, &config(1), t);
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..7).map(|i| (FRAME_VIDEO, i == 0 || i == 3 || i == 6, video_body(i == 0 || i == 3 || i == 6, i, 3000, i as u8))).collect();
        let sent = send(5, &frames, 1, 0.0);
        sent[0].iter().for_each(|d| media.datagram(d, t));
        sent[1].iter().skip(2).for_each(|d| media.datagram(d, t));
        sent[2].iter().for_each(|d| media.datagram(d, t));
        media.tick(ms(12));
        assert!(media.take_keyframe(ms(12)));
        sent[3].iter().for_each(|d| media.datagram(d, ms(30)));
        assert!(!media.video.broken);
        sent[4].iter().skip(2).for_each(|d| media.datagram(d, ms(40)));
        sent[5].iter().for_each(|d| media.datagram(d, ms(40)));
        media.tick(ms(52));
        assert!(!media.take_keyframe(ms(52)), "the next request is rate-limited");
        assert_eq!(media.deadline(), Some(ms(312)), "wake when the limit expires even if no more frames arrive");
        media.tick(ms(312));
        assert!(media.take_keyframe(ms(312)));
        sent[6].iter().for_each(|d| media.datagram(d, ms(330)));
        assert!(!media.video.broken);
        assert_eq!(media.deadline(), None);
    }

    #[test]
    fn the_first_frame_lost_entirely_on_a_still_screen_is_asked_for_again() {
        let t = Instant::now();
        let mut media = MediaIn::new(5, false);
        stream_at(&mut media, &config(1), t);
        // No shard of the first frame came. A still screen sends nothing else to reveal the loss.
        assert_eq!(media.deadline(), Some(t + FIRST_FRAME_WAIT));
        media.tick(t + FIRST_FRAME_WAIT - Duration::from_millis(1));
        assert!(!media.take_keyframe(t + FIRST_FRAME_WAIT - Duration::from_millis(1)));
        media.tick(t + FIRST_FRAME_WAIT);
        assert!(media.take_keyframe(t + FIRST_FRAME_WAIT));
        assert_eq!(media.deadline(), Some(t + FIRST_FRAME_WAIT + KEYFRAME_RETRY));
        // Chrome repeats the config with its requested key frame, which follows the missing sequence 1.
        stream_at(&mut media, &config(2), t + FIRST_FRAME_WAIT + Duration::from_millis(10));
        let body = video_body(true, 2, 100, 2);
        let recovery = datagrams_of(5, FRAME_VIDEO, true, 2, 2, &body, None, 1200, 0.0).unwrap();
        for d in recovery {
            media.datagram(&d, t + FIRST_FRAME_WAIT + Duration::from_millis(20));
        }
        assert_eq!(given(&mut media), vec![(FRAME_VIDEO, body)]);
        assert_eq!(media.deadline(), None);
        assert!(!media.take_keyframe(t + FIRST_FRAME_WAIT + Duration::from_millis(20)));
    }

    #[test]
    fn a_frame_on_the_reliable_stream_cancels_the_first_frame_deadline() {
        let t = Instant::now();
        let mut media = MediaIn::new(5, false);
        stream_at(&mut media, &config(1), t);
        assert_eq!(media.deadline(), Some(t + FIRST_FRAME_WAIT));
        let video = frame_bytes(FRAME_VIDEO, &video_body(true, 1, 10, 1));
        stream_at(&mut media, &video[..5], t);
        assert_eq!(media.deadline(), None);
        media.tick(t + FIRST_FRAME_WAIT);
        assert!(!media.take_keyframe(t + FIRST_FRAME_WAIT));
        stream_at(&mut media, &video[5..], t + FIRST_FRAME_WAIT);
    }

    #[test]
    fn a_key_frame_whole_is_given_at_once_over_what_is_missing_before_it() {
        let t = Instant::now();
        let mut media = MediaIn::new(5, false);
        stream_of(&mut media, &config(1));
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..4).map(|i| (FRAME_VIDEO, i == 0 || i == 2, video_body(i == 0 || i == 2, i, 500, 0))).collect();
        let sent = send(5, &frames, 1, 0.0);
        sent[0].iter().for_each(|d| media.datagram(d, t));
        // 2 never comes; the key frame 3 does, and 4 after it
        sent[2].iter().for_each(|d| media.datagram(d, t));
        sent[3].iter().for_each(|d| media.datagram(d, t));
        assert_eq!(given(&mut media).into_iter().map(|g| g.1).collect::<Vec<_>>(), vec![frames[0].2.clone(), frames[2].2.clone(), frames[3].2.clone()]);
        assert_eq!(media.counts.given_up, 0);
    }

    #[test]
    fn two_frames_on_whole_before_the_one_waited_on_give_it_up_at_once() {
        let t = Instant::now();
        let mut media = MediaIn::new(5, false);
        stream_of(&mut media, &config(1));
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..4).map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i, 500, 0))).collect();
        let sent = send(5, &frames, 1, 0.0);
        sent[0].iter().for_each(|d| media.datagram(d, t));
        sent[2].iter().for_each(|d| media.datagram(d, t));
        sent[3].iter().for_each(|d| media.datagram(d, t));
        assert_eq!(media.counts.given_up, 1);
        assert_eq!(given(&mut media).len(), 1);
        assert!(media.take_keyframe(t));
    }

    #[test]
    fn opus_carries_the_packet_before_it_so_one_lost_is_had_with_the_next() {
        let t = Instant::now();
        let mut media = MediaIn::new(4, false);
        let ac = frame_bytes(FRAME_AUDIO_CONFIG, br#"{"codec":"opus","sampleRate":48000,"channels":2}"#);
        stream_of(&mut media, &ac);
        let packets: Vec<(u8, bool, Vec<u8>)> = (0..5u64).map(|i| {
            let mut b = (i * 20_000).to_be_bytes().to_vec();
            b.extend(vec![i as u8; 160]);
            (FRAME_AUDIO, false, b)
        }).collect();
        let sent = send(4, &packets, 1, 0.0);
        assert!(sent.iter().all(|d| d.len() == 1), "one datagram each");
        for (i, d) in sent.iter().enumerate() {
            if i == 2 {
                continue;
            }
            media.datagram(&d[0], t);
        }
        assert_eq!(given(&mut media).into_iter().map(|g| g.1).collect::<Vec<_>>(), packets.iter().map(|p| p.2.clone()).collect::<Vec<_>>());
        assert_eq!(media.counts.red, 1);
        // PCM's packets: cut in four with a parity shard
        let mut pcm = 9u64.to_be_bytes().to_vec();
        pcm.extend(vec![7u8; 3840]);
        let d = datagrams_of(4, FRAME_AUDIO, false, 1, 6, &pcm, None, 1200, 0.0).unwrap();
        assert_eq!(d.len(), 5);
        for x in d.iter().skip(1) {
            media.datagram(x, t);
        }
        assert_eq!(given(&mut media), vec![(FRAME_AUDIO, pcm)]);
    }

    #[test]
    fn the_receiving_end_says_the_shards_lost_never_the_parity_it_did_not_need() {
        let t = Instant::now();
        let ms = |n: u64| t + Duration::from_millis(n);
        let mut media = MediaIn::new(6, false);
        stream_of(&mut media, &config(1));
        // 40 frames of 10 shards, one parity shard each (0.2% loss arms baseline parity)
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..40).map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i, 11_000, i as u8))).collect();
        let sent = send(6, &frames, 1, 0.002);
        assert!(sent[1..].iter().all(|d| d.len() == 11 && Head::of(&d[0]).unwrap().k == 10));
        // the first 20 whole: had at their 10th data shard, the parity after it not counted lost
        for (i, d) in sent[..20].iter().enumerate() {
            d.iter().for_each(|x| media.datagram(x, ms(i as u64 * 16)));
        }
        assert_eq!(media.take_report(ms(320)), None, "counting from the first asked");
        assert_eq!((media.loss.missing, media.loss.shards), (0, 20 * 10));
        assert_eq!(media.take_report(ms(400)), None, "not yet REPORT_EVERY");
        let report = media.take_report(ms(570)).unwrap();
        assert_eq!(report_of(&report), Some((6, 0)));
        // the next 20 lose their 4th shard each, made again from the parity: one lost of each 11
        for (i, d) in sent[20..].iter().enumerate() {
            d.iter().enumerate().filter(|(j, _)| *j != 3).for_each(|(_, x)| media.datagram(x, ms(600 + i as u64 * 16)));
        }
        assert_eq!(given(&mut media).len(), 40);
        assert_eq!(media.take_report(ms(800)), None);
        let report = media.take_report(ms(1000)).unwrap();
        assert_eq!(report_of(&report), Some((6, 20 * 1_000_000 / 220)));
        assert_eq!(u32::from_be_bytes(report[10..14].try_into().unwrap()), 220);
        // a frame let go, lost past its parity long enough: all its shards that did not come
        let more = send(6, &[(FRAME_VIDEO, false, video_body(false, 41, 11_000, 0))], 1, 0.002);
        let mut seq41 = more[0].clone();
        for d in &mut seq41 {
            d[7..11].copy_from_slice(&41u32.to_be_bytes());
        }
        seq41[..5].iter().for_each(|x| media.datagram(x, ms(1100)));
        media.tick(ms(1100 + STALE.as_millis() as u64));
        assert_eq!(media.counts.given_up, 1);
        assert_eq!((media.loss.missing, media.loss.shards), (6, 11));
    }

    #[test]
    fn a_report_is_passed_over_by_an_end_from_before_and_heard_by_its_view() {
        let r = report_bytes(9, 31_250, 640);
        assert_eq!(r.len(), REPORT_LEN);
        assert_eq!(report_of(&r), Some((9, 31_250)));
        // no head of a frame: an end from before (Head::of) passes it over, and so does the view's receiving end
        assert!(Head::of(&r).is_none());
        let t = Instant::now();
        let mut media = MediaIn::new(9, false);
        stream_of(&mut media, &config(1));
        media.datagram(&r, t);
        assert!(media.ready.is_empty() && media.video.pending.is_empty());
        assert_eq!(report_of(&report_bytes(0, 1, 1)), None);
        assert_eq!(report_of(&report_bytes(9, 1_000_001, 1)), None);
        assert_eq!(report_of(&r[..15]), None);
        let heard = PeerLoss::default();
        assert_eq!(heard.at(t), 0.0);
        heard.heard(31_250, t);
        assert_eq!(heard.at(t + Duration::from_millis(1999)), 0.03125);
        assert_eq!(heard.at(t + REPORT_FRESH), 0.0, "stale once the receiving end stopped saying");
        // what the sending end makes of it: the parity for 3%, not the clean link's
        assert_eq!(parity_for(40, false, heard.at(t)), 10);
    }

    #[test]
    fn a_kind_the_stream_carries_again_is_no_longer_taken_as_datagrams() {
        let t = Instant::now();
        let mut media = MediaIn::new(4, false);
        stream_of(&mut media, &config(1));
        let sent = send(4, &[(FRAME_VIDEO, true, video_body(true, 1, 5000, 1))], 1, 0.0);
        media.datagram(&sent[0][0], t);
        let on_stream = frame_bytes(FRAME_VIDEO, &video_body(false, 2, 4, 0));
        assert_eq!(stream_of(&mut media, &on_stream), on_stream);
        for d in &sent[0] {
            media.datagram(d, t);
        }
        assert!(media.ready.is_empty());
    }

    #[test]
    fn ack_datagram_roundtrip_and_backward_compatibility() {
        let a = ack_bytes(19, 1_234_567_890, 4_321);
        assert_eq!(a.len(), ACK_LEN);
        assert_eq!(ack_of(&a), Some((19, 1_234_567_890, 4_321)));
        // Older receivers ignore KIND_ACK (Head::of rejects kind == 5, report_of rejects len/kind).
        assert!(Head::of(&a).is_none());
        assert!(report_of(&a).is_none());
        assert_eq!(ack_of(&ack_bytes(0, 1, 0)), None);
        assert_eq!(ack_of(&a[..ACK_LEN - 1]), None);

        // Stream wire format for injected KIND.ack.
        let f = ack_frame_bytes(1_234_567_890, 4_321);
        assert_eq!(f.len(), 17);
        assert_eq!(f[0], FRAME_ACK);
        assert_eq!(u32::from_be_bytes(f[1..5].try_into().unwrap()), 12);
        assert_eq!(u64::from_be_bytes(f[5..13].try_into().unwrap()), 1_234_567_890);
        assert_eq!(u32::from_be_bytes(f[13..17].try_into().unwrap()), 4_321);

        // FLAG_ACK bit 5 is set on outgoing media datagrams and parsed by Head::of without breaking kind/key/red.
        let sent = send(7, &[(FRAME_VIDEO, true, video_body(true, 1, 100, 1))], 1, 0.0);
        let h = Head::of(&sent[0][0]).unwrap();
        assert!(h.ack_cap);
        assert!(h.key);
        assert_eq!(h.kind, FRAME_VIDEO);
        // Clearing FLAG_ACK (old station) still parses cleanly with ack_cap = false.
        let mut old_dgram = sent[0][0].clone();
        old_dgram[1] &= !FLAG_ACK;
        let h_old = Head::of(&old_dgram).unwrap();
        assert!(!h_old.ack_cap);
        assert!(h_old.key);
    }

    #[test]
    fn micro_pacing_zero_delay_for_small_and_smooth_for_large_frames() {
        let start = Instant::now();
        // Small frames (<= 8 shards): zero pacing deadlines.
        for total in 1..=PACE_SMALL {
            for i in 0..total {
                assert_eq!(pace_deadline(start, i, total, false), None);
                assert_eq!(pace_deadline(start, i, total, true), None);
            }
        }
        // Medium P-frame (36 shards): budget = 36 * 75us = 2.7ms, 6 batches of 6 -> 5 even intervals.
        let p_deadlines: Vec<Duration> = (0..36).filter_map(|i| pace_deadline(start, i, 36, false).map(|d| d - start)).collect();
        assert_eq!(p_deadlines.len(), 5);
        assert_eq!(*p_deadlines.last().unwrap(), Duration::from_micros(36 * PACE_US_PER_SHARD));
        assert!(*p_deadlines.last().unwrap() <= PACE_MOST);
        // Large P-frame (120 shards): capped at PACE_MOST (6 ms).
        let big_p: Vec<Duration> = (0..120).filter_map(|i| pace_deadline(start, i, 120, false).map(|d| d - start)).collect();
        assert_eq!(*big_p.last().unwrap(), PACE_MOST);
        // Keyframe (140 shards): capped at PACE_MOST_KEY (10 ms), micro-batched every PACE_BATCH (6) shards.
        let key_deadlines: Vec<Duration> = (0..140).filter_map(|i| pace_deadline(start, i, 140, true).map(|d| d - start)).collect();
        assert_eq!(key_deadlines.len(), 140usize.div_ceil(PACE_BATCH) - 1);
        assert_eq!(*key_deadlines.last().unwrap(), PACE_MOST_KEY);
        // Monotonic and evenly spaced (~0.43 ms per 6-shard batch vs old 64-shard burst!).
        for w in key_deadlines.windows(2) {
            let gap = w[1] - w[0];
            assert!(gap >= Duration::from_micros(350) && gap <= Duration::from_micros(550), "gap {gap:?}");
        }
        // Oversized 4K keyframe (450 shards): spreads up to PACE_MOST_KEY_LARGE (30 ms) so routers do not drop bursts.
        let huge_key: Vec<Duration> = (0..450).filter_map(|i| pace_deadline(start, i, 450, true).map(|d| d - start)).collect();
        assert_eq!(*huge_key.last().unwrap(), PACE_MOST_KEY_LARGE);
    }

    #[test]
    fn active_next_frame_tolerates_up_to_four_frames_ahead_and_adapts_gap_wait() {
        let t = Instant::now();
        let ms = |n: u64| t + Duration::from_millis(n);
        let mut media = MediaIn::new(5, false);
        stream_at(&mut media, &config(1), t);
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..8).map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i, 6_000, i as u8))).collect();
        let sent = send(5, &frames, 1, 0.0);
        // Frame 1 (key) arrives cleanly.
        sent[0].iter().for_each(|d| media.datagram(d, t));
        assert_eq!(given(&mut media).len(), 1);
        assert_eq!(media.gap_wait(), GAP_WAIT_MIN);

        // Frame 2 (next) receives its first shard at t=0, while frames 3 and 4 (next+1, next+2) finish at t=4ms.
        // Because frame 2 is actively receiving shards (`now - last_activity < gap_wait`) and s <= next+4, do NOT give_up!
        media.datagram(&sent[1][0], t);
        sent[2].iter().for_each(|d| media.datagram(d, ms(4)));
        sent[3].iter().for_each(|d| media.datagram(d, ms(4)));
        assert_eq!(media.counts.given_up, 0, "active next frame must not be killed by next+2");
        assert!(!media.video.broken);

        // Remaining shards of frame 2 arrive at t=10ms -> all 3 frames (2, 3, 4) delivered in order!
        for d in &sent[1][1..] {
            media.datagram(d, ms(10));
        }
        assert_eq!(media.counts.given_up, 0);
        assert_eq!(given(&mut media).len(), 3);
        // Observed 10ms span raised jitter EWMA; now feed frames with 24ms span and verify gap_wait adapts up to ~20-45ms.
        for idx in 4..8 {
            media.datagram(&sent[idx][0], ms(20 + idx as u64 * 30));
            for d in &sent[idx][1..] {
                media.datagram(d, ms(44 + idx as u64 * 30));
            }
        }
        assert!(media.gap_wait() > GAP_WAIT_MIN && media.gap_wait() <= GAP_WAIT_MAX, "adaptive gap_wait {:?}", media.gap_wait());
    }

    #[test]
    fn stale_tracks_last_activity_with_hard_cap() {
        let t = Instant::now();
        let ms = |n: u64| t + Duration::from_millis(n);
        let mut media = MediaIn::new(5, false);
        stream_at(&mut media, &config(1), t);
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..2).map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i, 20_000, i as u8))).collect();
        let sent = send(5, &frames, 1, 0.0);
        sent[0].iter().for_each(|d| media.datagram(d, t));
        let _ = given(&mut media);

        // Shard 0 arrives at t=0, shard 1 arrives at t=50ms -> last_activity resets STALE (80ms) past t=80ms,
        // but hard cap STALE_MAX (120ms from first) still gives up at t=120ms.
        media.datagram(&sent[1][0], ms(0));
        media.datagram(&sent[1][1], ms(50));
        media.tick(ms(85));
        assert_eq!(media.counts.given_up, 0, "activity at 50ms keeps frame alive past 80ms");
        assert_eq!(media.deadline(), Some(ms(120)), "capped at first + STALE_MAX");
        media.tick(ms(120));
        assert_eq!(media.counts.given_up, 1, "hard cap STALE_MAX prevents infinite stall");

        // An actively-arriving large 4K keyframe gets up to STALE_MAX_KEY (400 ms) so 20-30 Mbps links do not kill it at 120 ms.
        let mut key_media = MediaIn::new(6, false);
        stream_at(&mut key_media, &config(1), t);
        let key_frames = vec![(FRAME_VIDEO, true, video_body(true, 1, 80_000, 7))];
        let key_sent = send(6, &key_frames, 1, 0.0);
        key_media.datagram(&key_sent[0][0], ms(0));
        key_media.datagram(&key_sent[0][1], ms(70));
        key_media.datagram(&key_sent[0][2], ms(140));
        key_media.tick(ms(150));
        assert_eq!(key_media.counts.given_up, 0, "4K keyframe still receiving shards survives past 120 ms");
        for d in &key_sent[0][3..] {
            key_media.datagram(d, ms(180));
        }
        assert_eq!(given(&mut key_media).len(), 1, "large keyframe delivered whole at 180 ms");
    }

    /// Deterministic metro-network simulation comparing before (WINDOW=8, GAP_WAIT=3ms, STALE=40ms, immediate give_up at
    /// next+2, PACE_BURST=64) vs after (WINDOW=16, adaptive gap_wait 12..45ms, STALE=80/120ms, active next tolerance up
    /// to next+4, smooth 6-shard micro-pacing) under 20ms RTT, ±15ms shard reordering/jitter, 1.5% loss with 2-shard
    /// bursts, and mixed 120KB keyframes + 8KB P-frames.
    #[test]
    fn metro_network_simulation_before_and_after() {
        use std::cmp::Reverse;
        use std::collections::BinaryHeap;

        struct OldMediaIn {
            inner: MediaIn,
        }
        impl OldMediaIn {
            fn new(token: u32) -> Self {
                Self { inner: MediaIn::new(token, false) }
            }
            fn datagram(&mut self, d: &[u8], now: Instant) {
                let Some(h) = Head::of(d) else { return };
                if h.token != self.inner.token || h.kind != FRAME_VIDEO {
                    return;
                }
                self.inner.clock = Some(now);
                if self.inner.video.closed || h.seq <= self.inner.video.last {
                    return;
                }
                let (whole, _) = self.inner.video.pending.entry(h.seq).or_insert_with(|| Pending::new(&h, now)).take(&h, &d[HEADER_LEN..], now, &mut self.inner.loss);
                let mut lost_next = false;
                while self.inner.video.pending.len() > 8 {
                    let (oldest, p) = self.inner.video.pending.pop_first().unwrap();
                    self.inner.loss.let_go(&p, now);
                    lost_next |= oldest == self.inner.video.last.wrapping_add(1) && !self.inner.video.broken;
                }
                if lost_next {
                    self.inner.give_up();
                }
                if whole {
                    self.advance_old(now);
                    if self.inner.video.broken {
                        self.inner.want_keyframe = true;
                    }
                }
            }
            fn advance_old(&mut self, now: Instant) {
                loop {
                    let next = self.inner.video.last.wrapping_add(1);
                    if !self.inner.video.broken && self.inner.video.pending.get(&next).is_some_and(|p| p.whole.is_some()) {
                        let p = self.inner.video.pending.remove(&next).unwrap();
                        self.inner.give_video(next, p);
                        continue;
                    }
                    let key = self.inner.video.pending.iter().find(|(s, p)| p.key && p.whole.is_some() && **s > self.inner.video.last).map(|(s, _)| *s);
                    match key {
                        Some(s) => {
                            let p = self.inner.video.pending.remove(&s).unwrap();
                            retain_counted(&mut self.inner.video.pending, &mut self.inner.loss, now, |q, _| q > s);
                            self.inner.video.broken = false;
                            self.inner.want_keyframe = false;
                            self.inner.give_video(s, p);
                        }
                        None => break,
                    }
                }
                if self.inner.video.broken {
                    return;
                }
                let next = self.inner.video.last.wrapping_add(1);
                let after = self.inner.video.pending.iter().filter(|(s, p)| **s > next && p.whole.is_some()).map(|(s, p)| (*s, p.whole.as_ref().unwrap().1)).last();
                match after {
                    Some((s, _)) if s >= next.wrapping_add(2) => self.inner.give_up(),
                    Some((_, at)) => {
                        let from = *self.inner.wait_from.get_or_insert(at);
                        if now.saturating_duration_since(from) >= Duration::from_millis(3) {
                            self.inner.give_up();
                        }
                    }
                    None => {
                        self.inner.wait_from = None;
                        if self.inner.video.pending.get(&next).is_some_and(|p| now.saturating_duration_since(p.first) >= Duration::from_millis(40)) {
                            self.inner.give_up();
                        }
                    }
                }
            }
            fn deadline_old(&self) -> Option<Instant> {
                if self.inner.video.closed || self.inner.video.broken {
                    return None;
                }
                let wait = self.inner.wait_from.map(|w| w + Duration::from_millis(3));
                let stale = self.inner.video.pending.get(&self.inner.video.last.wrapping_add(1)).filter(|p| p.whole.is_none()).map(|p| p.first + Duration::from_millis(40));
                [wait, stale].into_iter().flatten().min()
            }
            fn tick_old(&mut self, now: Instant) {
                self.inner.clock = Some(now);
                if !self.inner.video.broken {
                    self.advance_old(now);
                }
            }
        }

        // Measure pacing burst distribution on a 120KB keyframe (~126 shards with parity).
        let t0 = Instant::now();
        let key_dgrams = datagrams_of(1, FRAME_VIDEO, true, 1, 1, &video_body(true, 1, 120_000, 1), None, 1200, 0.015).unwrap();
        let n_key = key_dgrams.len();
        // Old pacing: 64 shards at t=0, 64 shards at t=500us, remaining at t=1000us (max burst = 128 in 1ms).
        let mut old_buckets = BTreeMap::<u64, usize>::new();
        let mut new_buckets = BTreeMap::<u64, usize>::new();
        for i in 0..n_key {
            let old_ms = ((i / 64) as u64 * 500).min(4000) / 1000;
            *old_buckets.entry(old_ms).or_default() += 1;
            let batch_start = (i / PACE_BATCH) * PACE_BATCH;
            let new_ms = pace_deadline(t0, batch_start, n_key, true).map_or(0, |d| (d - t0).as_millis() as u64);
            *new_buckets.entry(new_ms).or_default() += 1;
        }
        let old_max_per_ms = *old_buckets.values().max().unwrap();
        let new_max_per_ms = *new_buckets.values().max().unwrap();
        assert!(old_max_per_ms >= 64 && new_max_per_ms <= 24, "old_max_per_ms={old_max_per_ms} new_max_per_ms={new_max_per_ms}");

        // Simulate 120 frames at 60fps (16.67ms/frame) over a metro link:
        // - 20ms base RTT (10ms one-way)
        // - Per-shard jitter: 0..4ms baseline + 15% of shards hit by 15..22ms metro/Wi-Fi jitter spike (reordering across
        //   adjacent frames, especially when a 120KB keyframe overlaps following 8KB P-frames)
        // - 1.5% packet loss (mix of single drops and 2-shard bursts)
        // Tested both without egress queue drops (isolating receiver anti-jitter) and with a 48-pkt/ms shallow queue
        // (evaluating combined sender micro-pacing + receiver anti-jitter).
        const FRAMES: u32 = 120;
        let run_sim = |use_new: bool, queue_cap_per_ms: Option<usize>| -> (u64, u64, u64) {
            let mut seed = 0x5EED_CAFE_BABE_1234u64;
            let mut next_u64 = || {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                seed
            };
            let mut events: BinaryHeap<Reverse<(u64, usize, Vec<u8>)>> = BinaryHeap::new();
            let mut ev_id = 0usize;
            let mut burst_drop = 0usize;
            let mut egress_ms_counts: HashMap<u64, usize> = HashMap::new();
            for f in 0..FRAMES {
                let seq = f + 1;
                let key = f % 30 == 0;
                let size = if key { 120_000 } else { 8_000 };
                let body = video_body(key, f as u64 * 16_667, size, f as u8);
                let dgrams = datagrams_of(7, FRAME_VIDEO, key, 1, seq, &body, None, 1200, 0.015).unwrap();
                let frame_start_us = f as u64 * 16_667;
                let total = dgrams.len();
                for (i, d) in dgrams.into_iter().enumerate() {
                    let pace_us = if use_new {
                        let batch_start = (i / PACE_BATCH) * PACE_BATCH;
                        pace_deadline(t0, batch_start, total, key).map_or(0, |dl| (dl - t0).as_micros() as u64)
                    } else {
                        ((i / 64) as u64 * 500).min(4000)
                    };
                    let send_us = frame_start_us + pace_us;
                    if let Some(cap) = queue_cap_per_ms {
                        let bucket = egress_ms_counts.entry(send_us / 1000).or_default();
                        *bucket += 1;
                        if *bucket > cap {
                            continue;
                        }
                    }
                    if burst_drop > 0 {
                        burst_drop -= 1;
                        continue;
                    }
                    // 1.5% random loss; 50% of loss events are 2-shard bursts.
                    if (next_u64() % 10_000) < 150 {
                        if (next_u64() & 1) == 1 {
                            burst_drop = 1;
                        }
                        continue;
                    }
                    // 10ms one-way + 0..4ms normal jitter + 15% chance of 15..22ms metro/Wi-Fi reordering spike.
                    let base_jitter = next_u64() % 4_000;
                    let spike = if (next_u64() % 100) < 15 { 15_000 + (next_u64() % 7_000) } else { 0 };
                    let arrive_us = send_us + 10_000 + base_jitter + spike;
                    ev_id += 1;
                    events.push(Reverse((arrive_us, ev_id, d)));
                }
            }
            if use_new {
                let mut media = MediaIn::new(7, false);
                stream_at(&mut media, &config(1), t0);
                while let Some(Reverse((at_us, _, d))) = events.pop() {
                    let now = t0 + Duration::from_micros(at_us);
                    while let Some(dl) = media.deadline() {
                        if now >= dl {
                            media.tick(dl);
                        } else {
                            break;
                        }
                    }
                    media.datagram(&d, now);
                }
                media.tick(t0 + Duration::from_secs(5));
                (media.counts.video, media.counts.given_up, media.gap_wait().as_millis() as u64)
            } else {
                let mut old = OldMediaIn::new(7);
                stream_at(&mut old.inner, &config(1), t0);
                while let Some(Reverse((at_us, _, d))) = events.pop() {
                    let now = t0 + Duration::from_micros(at_us);
                    while let Some(dl) = old.deadline_old() {
                        if now >= dl {
                            old.tick_old(dl);
                        } else {
                            break;
                        }
                    }
                    old.datagram(&d, now);
                }
                old.tick_old(t0 + Duration::from_secs(5));
                (old.inner.counts.video, old.inner.counts.given_up, 3)
            }
        };

        // Scenario A: Pure metro reordering + 1.5% burst loss (no egress queue drops).
        let (old_a_del, old_a_gu, _) = run_sim(false, None);
        let (new_a_del, new_a_gu, new_a_gap) = run_sim(true, None);
        eprintln!(
            "METRO SIM [A: jitter+loss]: BEFORE delivered={old_a_del}/120 ({:.1}%), given_up={old_a_gu} | AFTER delivered={new_a_del}/120 ({:.1}%), given_up={new_a_gu}, adaptive_gap_wait={new_a_gap}ms",
            old_a_del as f64 * 100.0 / FRAMES as f64,
            new_a_del as f64 * 100.0 / FRAMES as f64,
        );
        assert!(new_a_gu < old_a_gu, "Scenario A expected fewer keyframe storms: new={new_a_gu} vs old={old_a_gu}");
        assert!(new_a_del > old_a_del && new_a_del >= 115, "Scenario A expected >=95% delivery vs old: new={new_a_del} vs old={old_a_del}");
        assert!(new_a_gu <= 1, "Scenario A expected at most genuine unrecoverable burst loss, got {new_a_gu}");

        // Scenario B: Same metro link + shallow 48-pkt/ms Wi-Fi/router egress queue.
        let (old_b_del, old_b_gu, _) = run_sim(false, Some(48));
        let (new_b_del, new_b_gu, new_b_gap) = run_sim(true, Some(48));
        eprintln!(
            "METRO SIM [B: +48-pkt/ms queue]: BEFORE delivered={old_b_del}/120 ({:.1}%), given_up={old_b_gu}, keyframe_max_burst={old_max_per_ms}/ms | AFTER delivered={new_b_del}/120 ({:.1}%), given_up={new_b_gu}, adaptive_gap_wait={new_b_gap}ms, keyframe_max_burst={new_max_per_ms}/ms",
            old_b_del as f64 * 100.0 / FRAMES as f64,
            new_b_del as f64 * 100.0 / FRAMES as f64,
        );
        assert!(new_b_del >= 115 && new_b_del > old_b_del, "Scenario B expected >=95% delivery vs old: new={new_b_del} vs old={old_b_del}");
        assert!(new_b_gu <= 1, "Scenario B expected at most genuine unrecoverable burst loss, got {new_b_gu}");
    }

    #[test]
    fn clean_lan_bypasses_rs_parity_and_cooldown_arms_on_burst_loss() {
        let body = video_body(true, 1, 48_000, 7);
        // Clean LAN (loss < 0.001): parity == 0, every datagram is a data shard.
        let clean = datagrams_of(7, FRAME_VIDEO, true, 1, 1, &body, None, 1200, 0.0).unwrap();
        assert!(clean.len() >= 40);
        assert!(clean.iter().all(|d| {
            let h = Head::of(d).unwrap();
            h.m == 0 && h.shard < h.k
        }));

        // Receiver reassembles zero-parity clean-LAN frame cleanly on the zero-clone fast path.
        let t = Instant::now();
        let mut media = MediaIn::new(7, false);
        stream_of(&mut media, &config(1));
        for d in &clean {
            media.datagram(d, t);
        }
        assert_eq!(given(&mut media), vec![(FRAME_VIDEO, body.clone())]);

        // Recent burst loss arms parity cooldown even after instantaneous loss drops to 0.
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .relay_mode(iroh::RelayMode::Disabled)
                .bind()
                .await
                .unwrap();
            let ep2 = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .relay_mode(iroh::RelayMode::Disabled)
                .alpns(vec![b"stillfail-test".to_vec()])
                .bind()
                .await
                .unwrap();
            let addr = ep2.addr();
            let accept = tokio::spawn(async move {
                let incoming = ep2.accept().await.unwrap();
                let _conn = incoming.await.unwrap();
                tokio::time::sleep(Duration::from_millis(200)).await;
                ep2.close().await;
            });
            let conn = ep.connect(addr, b"stillfail-test").await.unwrap();
            let mut out = MediaOut::new(conn, 9).unwrap();
            let t0 = Instant::now();
            assert_eq!(out.effective_loss(t0, 0.0), 0.0);
            assert_eq!(parity_for(40, false, out.effective_loss(t0, 0.0)), 0);
            // Burst loss arrives: parity immediately arms and stays armed during CLEAN_LAN_COOLDOWN.
            assert_eq!(out.effective_loss(t0 + Duration::from_millis(100), 0.02), 0.02);
            let during = out.effective_loss(t0 + Duration::from_secs(2), 0.0);
            assert!(during >= CLEAN_LAN_LOSS && parity_for(40, false, during) > 0);
            // After cooldown expires with zero loss, returns to clean-LAN zero-parity bypass.
            let after = out.effective_loss(t0 + Duration::from_millis(100) + CLEAN_LAN_COOLDOWN, 0.0);
            assert_eq!(after, 0.0);
            assert_eq!(parity_for(40, false, after), 0);
            drop(out);
            ep.close().await;
            let _ = accept.await;
        });
    }

    #[test]
    fn clean_lan_encode_decode_microbench() {
        let body = video_body(false, 42, 48_000, 3);
        let iters = 200usize;
        let t_base = Instant::now();

        let start_fec = std::time::Instant::now();
        let mut fec_shards = 0usize;
        for _ in 0..iters {
            let dgrams = datagrams_of(11, FRAME_VIDEO, false, 1, 1, &body, None, 1200, 0.002).unwrap();
            fec_shards += dgrams.len();
            let mut media = MediaIn::new(11, false);
            stream_of(&mut media, &config(1));
            for d in &dgrams {
                media.datagram(d, t_base);
            }
            assert_eq!(given(&mut media).len(), 1);
        }
        let fec_us = start_fec.elapsed().as_micros();

        let start_lan = std::time::Instant::now();
        let mut lan_shards = 0usize;
        for _ in 0..iters {
            let dgrams = datagrams_of(11, FRAME_VIDEO, false, 1, 1, &body, None, 1200, 0.0).unwrap();
            lan_shards += dgrams.len();
            let mut media = MediaIn::new(11, false);
            stream_of(&mut media, &config(1));
            for d in &dgrams {
                media.datagram(d, t_base);
            }
            assert_eq!(given(&mut media).len(), 1);
        }
        let lan_us = start_lan.elapsed().as_micros();

        eprintln!(
            "CLEAN_LAN_BENCH ({iters}x48KB): fec(0.2% loss)={fec_us}us ({fec_shards} shards) | clean_lan(0% loss)={lan_us}us ({lan_shards} shards)"
        );
        assert!(lan_shards < fec_shards, "clean LAN must send strictly fewer shards than FEC path");
    }

    #[test]
    fn prepare_emits_only_complete_head_lines_and_complete_frames() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .relay_mode(iroh::RelayMode::Disabled)
                .bind()
                .await
                .unwrap();
            let ep2 = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .relay_mode(iroh::RelayMode::Disabled)
                .alpns(vec![b"stillfail-prepare-test".to_vec()])
                .bind()
                .await
                .unwrap();
            let addr = ep2.addr();
            let accept = tokio::spawn(async move {
                let incoming = ep2.accept().await.unwrap();
                let _conn = incoming.await.unwrap();
                tokio::time::sleep(Duration::from_millis(200)).await;
                ep2.close().await;
            });
            let conn = ep.connect(addr, b"stillfail-prepare-test").await.unwrap();
            let mut out = MediaOut::new(conn, 17).unwrap();

            // 1. Split head line across two writes: first half must be buffered with 0 Stream steps.
            let p1 = out.prepare(b"HTTP/1.1 200 ");
            assert!(p1.steps.is_empty(), "partial head line must not emit a Stream step");
            let p2 = out.prepare(b"OK\n\x04\x00");
            assert_eq!(p2.steps.len(), 1, "completed head line emitted atomically; partial 2-byte frame buffered");
            let d2 = p2.owned.as_deref().unwrap();
            match &p2.steps[0] {
                OutStep::Stream(r) => assert_eq!(&d2[r.clone()], b"HTTP/1.1 200 OK\n"),
                _ => panic!("expected complete head line Stream step"),
            }

            // 2. Remaining bytes of a 4-byte control frame: still incomplete -> 0 steps, then complete -> 1 atomic frame.
            let p3 = out.prepare(b"\x00\x00\x04pi");
            assert!(p3.steps.is_empty(), "incomplete frame body must remain buffered");
            let p4 = out.prepare(b"ng");
            assert_eq!(p4.steps.len(), 1);
            let d4 = p4.owned.as_deref().unwrap();
            match &p4.steps[0] {
                OutStep::Stream(r) => assert_eq!(&d4[r.clone()], b"\x04\x00\x00\x00\x04ping"),
                _ => panic!("expected complete frame Stream step"),
            }

            drop(out);
            ep.close().await;
            let _ = accept.await;
        });
    }

    #[test]
    fn same_batch_datagram_fallback_routes_subsequent_frames_to_stream() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .relay_mode(iroh::RelayMode::Disabled)
                .bind()
                .await
                .unwrap();
            let ep2 = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .relay_mode(iroh::RelayMode::Disabled)
                .alpns(vec![b"stillfail-fallback-test".to_vec()])
                .bind()
                .await
                .unwrap();
            let addr = ep2.addr();
            let accept = tokio::spawn(async move {
                let incoming = ep2.accept().await.unwrap();
                let _conn = incoming.await.unwrap();
                tokio::time::sleep(Duration::from_millis(200)).await;
                ep2.close().await;
            });
            let conn = ep.connect(addr, b"stillfail-fallback-test").await.unwrap();
            let mut out = MediaOut::new(conn, 21).unwrap();
            let _ = out.prepare(b"ok\n");

            // Prepare a single write containing two video frames A and B.
            let mut two = frame_bytes(FRAME_VIDEO, &video_body(true, 1, 2_000, 1));
            two.extend_from_slice(&frame_bytes(FRAME_VIDEO, &video_body(false, 2, 2_000, 2)));
            let prepared = out.prepare(&two);
            assert_eq!(prepared.steps.len(), 2, "both frames prepared as Datagrams steps");

            // Simulate frame A failing datagram send and calling `mark_off(true)`.
            out.mark_off(true);

            // Frame B (already prepared in the same batch!) must immediately return Ok(false)
            // without sending any datagram so the caller writes `&two[fallback]` on the reliable stream.
            let mut fallback_ranges = Vec::new();
            for step in prepared.steps {
                match step {
                    OutStep::Datagrams { batch, ticket } => {
                        ticket.wait().await;
                        let fallback = batch.fallback.clone();
                        assert_eq!(send_datagrams(batch).await.unwrap(), false);
                        fallback_ranges.push(fallback);
                        drop(ticket);
                    }
                    _ => panic!("expected Datagrams steps"),
                }
            }
            assert_eq!(fallback_ranges.len(), 2);
            assert_eq!(&two[fallback_ranges[0].clone()], frame_bytes(FRAME_VIDEO, &video_body(true, 1, 2_000, 1)).as_slice());
            assert_eq!(&two[fallback_ranges[1].clone()], frame_bytes(FRAME_VIDEO, &video_body(false, 2, 2_000, 2)).as_slice());

            drop(out);
            ep.close().await;
            let _ = accept.await;
        });
    }

    #[test]
    fn dropped_keyframe_shard_triggers_loss_report_and_recovery_keyframe_parity() {
        let t0 = Instant::now();
        // 1. Receiver side: a 40-shard keyframe losing 1 shard at 0% initial parity must count missing shards
        // into `MediaIn.loss` when it times out, rather than looping with 0 reported loss.
        let key_body = video_body(true, 1, 44_000, 5);
        let dgrams = datagrams_of(31, FRAME_VIDEO, true, 1, 1, &key_body, None, 1200, 0.0).unwrap();
        assert!(dgrams.len() >= 35);
        let mut media = MediaIn::new(31, false);
        stream_at(&mut media, &config(1), t0);
        // Drop shard 0 of the keyframe.
        for d in &dgrams[1..] {
            media.datagram(d, t0);
        }
        assert!(given(&mut media).is_empty());
        // Advance past STALE: incomplete keyframe is evicted, counted into loss, and keyframe requested.
        media.tick(t0 + STALE);
        assert!(media.take_keyframe(t0 + STALE));
        assert!(media.loss.missing >= 1 && media.loss.shards >= dgrams.len() as u64, "timed-out incomplete keyframe must record loss");

        // 2. Sender side: before any ACK, never bypass RS; after ACK, P-frames bypass RS; a recovery keyframe
        // always arms baseline parity and triggers the 5 s cooldown.
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .relay_mode(iroh::RelayMode::Disabled)
                .bind()
                .await
                .unwrap();
            let ep2 = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
                .relay_mode(iroh::RelayMode::Disabled)
                .alpns(vec![b"stillfail-kf-parity".to_vec()])
                .bind()
                .await
                .unwrap();
            let addr = ep2.addr();
            let accept = tokio::spawn(async move {
                let incoming = ep2.accept().await.unwrap();
                let _conn = incoming.await.unwrap();
                tokio::time::sleep(Duration::from_millis(200)).await;
                ep2.close().await;
            });
            let conn = ep.connect(addr, b"stillfail-kf-parity").await.unwrap();
            let mut out = MediaOut::new(conn, 31).unwrap();
            let now = Instant::now();

            // Fresh connection (no ACK yet): even with 0% loss, parity stays armed.
            let initial_loss = out.effective_loss_for_frame(now, 0.0, true);
            assert!(parity_for(40, true, initial_loss) >= 6, "initial keyframe must carry baseline parity");
            out.video_seq = 1;

            // Once an ACK arrives with 0% loss, normal P-frames bypass RS.
            out.has_acked.store(true, Ordering::Release);
            let p_loss = out.effective_loss_for_frame(now + Duration::from_millis(16), 0.0, false);
            assert_eq!(parity_for(40, false, p_loss), 0, "clean LAN P-frame after ACK bypasses RS");

            // A recovery keyframe (`key && video_seq > 0`) MUST carry baseline parity and arm 5 s cooldown.
            let rec_loss = out.effective_loss_for_frame(now + Duration::from_millis(32), 0.0, true);
            assert!(parity_for(40, true, rec_loss) >= 6, "recovery keyframe must carry baseline parity");
            let post_rec_p = out.effective_loss_for_frame(now + Duration::from_secs(1), 0.0, false);
            assert!(parity_for(40, false, post_rec_p) > 0, "5 s cooldown keeps parity armed after recovery keyframe");

            drop(out);
            ep.close().await;
            let _ = accept.await;
        });
    }

    #[test]
    fn simd_gf256_mul_acc_matches_scalar_lut_exhaustively_and_benchmarks() {
        // 1. Exhaustive: every multiplier c in 0..=255 across all 256 byte values, non-zero dst, and unaligned offsets.
        let all_bytes: Vec<u8> = (0..=255u8).collect();
        for c in 0..=255u8 {
            let mut dst_simd: Vec<u8> = (0..=255u8).map(|i| i.wrapping_mul(73).wrapping_add(19)).collect();
            let mut dst_ref = dst_simd.clone();
            mul_acc(&mut dst_simd, &all_bytes, c);
            mul_acc_scalar_lut(&mut dst_ref, &all_bytes, c);
            assert_eq!(dst_simd, dst_ref, "mismatch for c={c} on full 256-byte range");
        }

        // 2. Odd, unaligned, and shard-sized lengths: 1, 7, 15, 16, 31, 32, 33, 1120 bytes (plus +1 unaligned offset).
        for &len in &[1usize, 7, 15, 16, 31, 32, 33, 1120] {
            let src_raw: Vec<u8> = (0..len + 3).map(|i| (i as u8).wrapping_mul(131).wrapping_add(7)).collect();
            for offset in 0..=1 {
                let src = &src_raw[offset..offset + len];
                for &c in &[0u8, 1, 2, 3, 17, 127, 128, 254, 255] {
                    let mut dst_simd: Vec<u8> = (0..len + 3).map(|i| (i as u8).wrapping_mul(53).wrapping_add(c)).collect();
                    let mut dst_ref = dst_simd.clone();
                    mul_acc(&mut dst_simd[offset..offset + len], src, c);
                    mul_acc_scalar_lut(&mut dst_ref[offset..offset + len], src, c);
                    assert_eq!(dst_simd, dst_ref, "mismatch for len={len} offset={offset} c={c}");
                }
            }
        }

        // 3. Throughput comparison: 160 KB block x 1000 iterations vs legacy 64 KB scalar LUT.
        let block_len = 160 * 1024;
        let iters = 1000usize;
        let src: Vec<u8> = (0..block_len).map(|i| (i as u8).wrapping_mul(37).wrapping_add(11)).collect();
        let mut dst_lut = vec![0x5au8; block_len];
        let mut dst_simd = vec![0x5au8; block_len];

        let t_lut = std::time::Instant::now();
        for i in 0..iters {
            mul_acc_scalar_lut(&mut dst_lut, &src, ((i % 253) + 2) as u8);
        }
        let lut_ns = t_lut.elapsed().as_nanos().max(1);

        let t_simd = std::time::Instant::now();
        for i in 0..iters {
            mul_acc(&mut dst_simd, &src, ((i % 253) + 2) as u8);
        }
        let simd_ns = t_simd.elapsed().as_nanos().max(1);
        assert_eq!(dst_simd, dst_lut, "1000x160KB accumulation must match scalar LUT byte-for-byte");

        let total_mb = (block_len * iters) as f64 / (1024.0 * 1024.0);
        let lut_mbs = total_mb / (lut_ns as f64 / 1e9);
        let simd_mbs = total_mb / (simd_ns as f64 / 1e9);
        let speedup = lut_ns as f64 / simd_ns as f64;
        eprintln!(
            "GF256_SIMD_BENCH ({}x160KB, backend={}): scalar_lut={:.2} ms ({:.1} MB/s) | simd={:.2} ms ({:.1} MB/s) | speedup={:.2}x",
            iters,
            gf256_simd::active_backend(),
            lut_ns as f64 / 1e6,
            lut_mbs,
            simd_ns as f64 / 1e6,
            simd_mbs,
            speedup,
        );
    }

    #[test]
    fn nack_wire_format_and_backward_compatibility() {
        // Outgoing datagrams set FLAG_NACK without disturbing kind/key/red/ack_cap.
        let sent = send(13, &[(FRAME_VIDEO, true, video_body(true, 1, 3_500, 2))], 1, 0.0);
        let h = Head::of(&sent[0][0]).unwrap();
        assert!(h.nack_cap && h.ack_cap && h.key && h.kind == FRAME_VIDEO);

        // KIND_NACK roundtrips and is ignored by Head::of, report_of, and ack_of (older peers ignore it).
        let nack = nack_bytes(13, 42, 0, &[1, 3, 7]).unwrap();
        assert_eq!(nack.len(), NACK_HEAD_LEN + 3);
        assert_eq!(nack_of(&nack), Some((13, 42, 0, vec![1, 3, 7])));
        assert!(Head::of(&nack).is_none());
        assert!(report_of(&nack).is_none());
        assert!(ack_of(&nack).is_none());

        // Old sender (FLAG_NACK cleared): receiver never schedules or emits KIND_NACK.
        let t0 = Instant::now();
        let mut media = MediaIn::new(13, false);
        stream_at(&mut media, &config(1), t0);
        let mut old_dgrams = sent[0].clone();
        for d in &mut old_dgrams {
            d[1] &= !FLAG_NACK;
            assert!(!Head::of(d).unwrap().nack_cap);
        }
        // Drop shard 1 of an old-sender frame.
        for (i, d) in old_dgrams.iter().enumerate() {
            if i != 1 {
                media.datagram(d, t0);
            }
        }
        assert_eq!(media.nack_deadline(), None, "old sender without FLAG_NACK must not schedule NACK");
        assert!(media.take_nacks(t0 + Duration::from_millis(20)).is_empty());
        assert_eq!(media.counts.nacks, 0);
    }

    #[test]
    fn packet_nack_and_rtx_recover_single_and_double_shard_loss_without_keyframe_cliff() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);

        // 1. Clean LAN (m = 0) losing 1 interior shard + 1 tail shard on consecutive frames over 40 ms RTT:
        // recovered in-place via KIND_NACK + RtxCache with zero give_up and zero keyframe requests.
        let mut media = MediaIn::new(41, false);
        stream_at(&mut media, &config(1), t0);
        let rtx = RtxCache::default();
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..4)
            .map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i as u64, 8_000, i as u8)))
            .collect();
        let sent = send(41, &frames, 1, 0.0);
        // Record all sent data shards into sender RTX cache.
        for (fi, dgrams) in sent.iter().enumerate() {
            let send_t = ms(fi as u64 * 16);
            for d in dgrams {
                let h = Head::of(d).unwrap();
                rtx.record(h.seq, h.block, h.shard, (h.shard < h.k).then(|| Bytes::copy_from_slice(d)), send_t);
            }
        }

        // Frame 1 (key) arrives cleanly at t=0.
        for d in &sent[0] {
            media.datagram(d, ms(0));
        }
        assert_eq!(given(&mut media).len(), 1);

        // Frame 2 (seq=2) loses shards 1 and 4 (2 shards lost with m=0).
        for (i, d) in sent[1].iter().enumerate() {
            if i != 1 && i != 4 {
                media.datagram(d, ms(16));
            }
        }
        // Before NACK_GRACE (5 ms): no NACK yet (out-of-order grace).
        assert!(media.take_nacks(ms(20)).is_empty());
        assert_eq!(media.nack_deadline(), Some(ms(21)));
        // At t=21 ms (NACK_GRACE elapsed): receiver emits 1 compact KIND_NACK for shards [1, 4].
        let nacks = media.take_nacks(ms(21));
        assert_eq!(nacks.len(), 1);
        let (tok, seq, blk, missing) = nack_of(&nacks[0]).unwrap();
        assert_eq!((tok, seq, blk, missing.clone()), (41, 2, 0, vec![1, 4]));

        // Frame 3 (seq=3) arrives whole at t=32 ms and Frame 4 (seq=4) at t=48 ms while NACK is in flight (40 ms RTT).
        for d in &sent[2] {
            media.datagram(d, ms(32));
        }
        for d in &sent[3] {
            media.datagram(d, ms(48));
        }
        // Frame 2 must NOT be given up prematurely while its NACK is in flight!
        assert_eq!(media.counts.given_up, 0);
        assert!(!media.take_keyframe(ms(48)));

        // Sender receives KIND_NACK at t=41 ms (20 ms one-way) and retransmits only shards [1, 4].
        let retrans = rtx.handle_nack(seq, blk, &missing, ms(41));
        assert_eq!(retrans.len(), 2);
        // Retransmitted shards arrive at receiver at t=61 ms (20 ms one-way) -> frames 2, 3, 4 all delivered!
        for pkt in &retrans {
            media.datagram(pkt, ms(61));
        }
        assert_eq!(media.counts.given_up, 0, "double-shard loss recovered via NACK+RTX with zero keyframe cliff");
        assert!(!media.take_keyframe(ms(61)));
        let delivered = given(&mut media);
        assert_eq!(delivered.len(), 3);
        assert_eq!(delivered[0].1, frames[1].2);
        assert_eq!(delivered[1].1, frames[2].2);
        assert_eq!(delivered[2].1, frames[3].2);

        // 2. Out-of-order arrival within NACK_GRACE or RS recovery must emit ZERO NACKs.
        let mut ooo = MediaIn::new(42, false);
        stream_at(&mut ooo, &config(1), t0);
        let rs_sent = send(42, &[(FRAME_VIDEO, true, video_body(true, 1, 8_000, 9))], 1, 0.02);
        // Drop shard 0; remaining data + parity shards recover block immediately via RS.
        for d in rs_sent[0].iter().skip(1) {
            ooo.datagram(d, t0);
        }
        assert_eq!(given(&mut ooo).len(), 1);
        assert!(ooo.take_nacks(ms(20)).is_empty());
        assert_eq!(ooo.counts.nacks, 0);
    }

    #[test]
    fn rtx_ring_bounds_budget_cap_and_malformed_nack_defense() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let rtx = RtxCache::default();

        // 1. Time bound: 250 ms retention, evicted past 250 ms. Record 4 regular shards so 4 / 4 = 1 RTX allowed.
        for i in 0..4u8 {
            rtx.record(1, 0, i, Some(Bytes::from(vec![1u8; 1000])), ms(0));
        }
        assert_eq!(rtx.stats(ms(250)), (4, 4000));
        assert_eq!(rtx.handle_nack(1, 0, &[0], ms(250)).len(), 1);
        assert_eq!(rtx.stats(ms(251)), (0, 0));
        assert!(rtx.handle_nack(1, 0, &[0], ms(251)).is_empty());

        // 2. Byte bound: strictly <= 2 MiB with FIFO eviction.
        let rtx_mem = RtxCache::default();
        let shard_sz = 1120usize;
        let total_insert = (RTX_MAX_BYTES / shard_sz) + 200;
        for i in 0..total_insert {
            rtx_mem.record((i / 40 + 1) as u32, 0, (i % 40) as u8, Some(Bytes::from(vec![0xabu8; shard_sz])), ms(10));
        }
        let (count, bytes) = rtx_mem.stats(ms(10));
        assert!(bytes <= RTX_MAX_BYTES, "RTX ring exceeded 2 MiB: {bytes}");
        assert!(count < total_insert, "oldest entries must be FIFO-evicted");
        // Earliest entry evicted, latest entry retained.
        assert!(rtx_mem.handle_nack(1, 0, &[0], ms(10)).is_empty());
        let last = total_insert - 1;
        assert_eq!(rtx_mem.handle_nack((last / 40 + 1) as u32, 0, &[(last % 40) as u8], ms(10)).len(), 1);

        // 3. Budget cap (strict <= 25% of regular send rate across 250 ms / 500 ms windows) & per-shard 15 ms cooldown.
        // Low-traffic guard: 1..=3 regular shards allow 0 RTX (no 200% amplification); 4 regular shards allow 1 RTX.
        let rtx_low = RtxCache::default();
        for i in 0..3u8 {
            rtx_low.record(1, 0, i, Some(Bytes::from(vec![i; 200])), ms(0));
            assert!(rtx_low.handle_nack(1, 0, &[0], ms(1)).is_empty(), "1..=3 regular shards must allow 0 RTX");
        }
        rtx_low.record(1, 0, 3, Some(Bytes::from(vec![3; 200])), ms(2));
        assert_eq!(rtx_low.handle_nack(1, 0, &[0, 1], ms(3)).len(), 1, "4 regular shards must allow exactly 1 RTX");

        let rtx_cap = RtxCache::default();
        for i in 0..40u8 {
            rtx_cap.record(1, 0, i, Some(Bytes::from(vec![i; 500])), ms(0));
        }
        // 40 regular shards -> max 10 RTX shards (25%) in this 250 ms window.
        let req1: Vec<u8> = (0..16).collect();
        let sent1 = rtx_cap.handle_nack(1, 0, &req1, ms(5));
        assert_eq!(sent1.len(), 10, "RTX budget must cap at 25% of 40 = 10 shards");
        // Further NACKs in the same window are dropped (0 amplification).
        assert!(rtx_cap.handle_nack(1, 0, &[16, 17, 18], ms(10)).is_empty());
        // Rolling into next 250 ms window with 0 new regular shards must NOT double-borrow previous window's budget.
        assert!(rtx_cap.handle_nack(1, 0, &[16, 17, 18], ms(250)).is_empty(), "must not double-borrow prev window budget");
        // Exact sliding-window guards: idle gap or 251 ms expiry must never borrow stale regular traffic.
        let rtx_idle = RtxCache::default();
        for i in 0..40u8 {
            rtx_idle.record(1, 0, i, Some(Bytes::from(vec![i; 200])), ms(0));
        }
        for i in 0..3u8 {
            rtx_idle.record(2, 0, i, Some(Bytes::from(vec![i; 200])), ms(490));
        }
        assert!(
            rtx_idle.handle_nack(2, 0, &[0, 1], ms(530)).is_empty(),
            "idle gap must not borrow 530 ms old regular budget"
        );
        let rtx_edge = RtxCache::default();
        for i in 0..40u8 {
            rtx_edge.record(1, 0, i, Some(Bytes::from(vec![i; 200])), ms(0));
        }
        for i in 0..3u8 {
            rtx_edge.record(2, 0, i, Some(Bytes::from(vec![i; 200])), ms(240));
        }
        assert!(
            rtx_edge.handle_nack(2, 0, &[0, 1], ms(251)).is_empty(),
            "old 40 shards must expire precisely at 251 ms leaving only 3 regular shards (0 RTX)"
        );
        // Per-shard cooldown: duplicate NACK for shard 0 within 15 ms is suppressed.
        let rtx_cd = RtxCache::default();
        for i in 0..20u8 {
            rtx_cd.record(1, 0, i, Some(Bytes::from(vec![i; 200])), ms(0));
        }
        assert_eq!(rtx_cd.handle_nack(1, 0, &[0], ms(5)).len(), 1);
        assert!(rtx_cd.handle_nack(1, 0, &[0], ms(15)).is_empty(), "cooldown suppresses duplicate shard within 15 ms");
        assert_eq!(rtx_cd.handle_nack(1, 0, &[0], ms(20)).len(), 1, "allowed again after 15 ms cooldown");

        // 4. Malformed / flood NACK packets rejected cleanly without panic.
        assert_eq!(nack_of(&[]), None);
        assert_eq!(nack_of(&[MAGIC, KIND_NACK]), None);
        assert_eq!(nack_of(&[MAGIC, KIND_NACK, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0]), None); // token == 0
        assert_eq!(nack_of(&[MAGIC, KIND_NACK, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0]), None); // seq == 0
        assert_eq!(nack_of(&[MAGIC, KIND_NACK, 0, 0, 0, 1, 0, 0, 0, 1, u8::MAX, 1, 0]), None); // block == 255
        assert_eq!(nack_bytes(1, 1, u8::MAX, &[0]), None); // block == 255
        assert_eq!(nack_of(&[MAGIC, KIND_NACK, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0]), None); // count == 0
        assert_eq!(nack_of(&[MAGIC, KIND_NACK, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, MAX_K as u8]), None); // shard >= MAX_K
        assert_eq!(nack_of(&[MAGIC, KIND_NACK, 0, 0, 0, 1, 0, 0, 0, 1, 0, 2, 3, 3]), None); // duplicate shard
        assert_eq!(nack_of(&[MAGIC, KIND_NACK, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 2, 99]), None); // trailing byte
        let mut oversized = vec![MAGIC, KIND_NACK, 0, 0, 0, 1, 0, 0, 0, 1, 0, (NACK_MAX_INDICES + 1) as u8];
        oversized.extend(0..=(NACK_MAX_INDICES as u8));
        assert_eq!(nack_of(&oversized), None); // count > NACK_MAX_INDICES

        // 5. Receiver per-block NACK cap (<= 2) prevents feedback storms.
        let mut media = MediaIn::new(55, false);
        stream_at(&mut media, &config(1), t0);
        let sent = send(55, &[(FRAME_VIDEO, true, video_body(true, 1, 6_000, 1))], 1, 0.0);
        for d in sent[0].iter().skip(1) {
            media.datagram(d, ms(0));
        }
        assert_eq!(media.take_nacks(ms(5)).len(), 1);
        assert!(media.take_nacks(ms(10)).is_empty(), "respects NACK_RETRY");
        assert_eq!(media.take_nacks(ms(30)).len(), 1);
        assert!(media.take_nacks(ms(80)).is_empty(), "capped at NACK_MAX_PER_BLOCK=2");
        assert_eq!(media.counts.nacks, 2);
    }

    #[test]
    fn narrowband_zero_loss_streams_emit_zero_nacks_and_rs_gating_avoids_premature_nack() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);

        // (a1) 10 ms/shard (simulating city-1M ~9.44 ms/shard) with 0% loss -> 0 NACKs.
        let mut nb_1m = MediaIn::new(61, false);
        stream_at(&mut nb_1m, &config(1), t0);
        let sent_1m = send(61, &[(FRAME_VIDEO, true, video_body(true, 1, 6_000, 1)), (FRAME_VIDEO, false, video_body(false, 2, 6_000, 2))], 1, 0.0);
        let mut cursor = 0u64;
        for dgrams in &sent_1m {
            for d in dgrams {
                nb_1m.datagram(d, ms(cursor));
                assert!(nb_1m.take_nacks(ms(cursor)).is_empty());
                cursor += 10;
            }
        }
        assert_eq!(given(&mut nb_1m).len(), 2);
        assert_eq!(nb_1m.counts.nacks, 0, "10 ms/shard narrowband stream must emit 0 NACKs");

        // (a2) 25 ms/shard (simulating far-400k ~23.6 ms/shard): cold-start baseline tail_grace is 20 ms, so at t=20 ms
        // before shard 1 arrives (25 ms) at most 1 cold-start NACK fires; once shard 1 arrives at 25 ms, tail_grace
        // adapts to >= 45 ms and all remaining shards spaced 25 ms apart emit 0 additional NACKs.
        let mut nb_400k = MediaIn::new(62, false);
        stream_at(&mut nb_400k, &config(1), t0);
        let sent_400k = send(62, &[(FRAME_VIDEO, true, video_body(true, 1, 5_000, 3)), (FRAME_VIDEO, false, video_body(false, 2, 5_000, 4))], 1, 0.0);
        let mut t_cur = 0u64;
        let mut cold_nacks = 0usize;
        for (fi, dgrams) in sent_400k.iter().enumerate() {
            for (si, d) in dgrams.iter().enumerate() {
                nb_400k.datagram(d, ms(t_cur));
                if fi == 0 && si == 0 {
                    // Cold-start timer fires at t=20 ms (before shard 1 arrives at 25 ms): at most 1 NACK.
                    cold_nacks = nb_400k.take_nacks(ms(20)).len();
                    assert!(cold_nacks <= 1);
                } else {
                    assert!(nb_400k.tail_grace() >= Duration::from_millis(45));
                    assert!(nb_400k.take_nacks(ms(t_cur + 24)).is_empty(), "no NACKs after tail_grace adapts to 45 ms");
                }
                t_cur += 25;
            }
        }
        assert_eq!(given(&mut nb_400k).len(), 2);
        assert_eq!(nb_400k.counts.nacks, cold_nacks as u64, "zero additional NACKs after cold-start shard 1");

        // (b) RS-aware gating (m > 0): losing <= m shards without a later frame/block emits 0 NACKs,
        // while losing > m shards OR having a later frame triggers NACK cleanly.
        let mut rs_gate = MediaIn::new(63, false);
        stream_at(&mut rs_gate, &config(1), t0);
        let rs_frames = send(
            63,
            &[(FRAME_VIDEO, false, video_body(false, 1, 10_000, 5)), (FRAME_VIDEO, false, video_body(false, 2, 3_000, 6))],
            1,
            0.002,
        );
        let h0 = Head::of(&rs_frames[0][0]).unwrap();
        assert_eq!(h0.m, 1, "expected m=1 parity shard at 0.2% loss");
        // Drop only 1 data shard (<= m=1): receive shards 0 and 2 (gap of 1).
        rs_gate.datagram(&rs_frames[0][0], ms(0));
        rs_gate.datagram(&rs_frames[0][2], ms(1));
        assert_eq!(rs_gate.nack_deadline(), Some(ms(1) + NACK_TAIL_GRACE_MIN), "missing <= m defers NACK until last_at + tail_grace");
        assert!(rs_gate.take_nacks(ms(20)).is_empty());
        // Drop a second data shard (> m=1): receive shard 4 (shards 1 and 3 missing -> 2 > m=1).
        // `gap_since` was recorded at ms(1) when shard 2 first created the gap -> due at ms(1) + NACK_GRACE = ms(6).
        rs_gate.datagram(&rs_frames[0][4], ms(2));
        assert_eq!(rs_gate.nack_deadline(), Some(ms(6)));
        let nacks = rs_gate.take_nacks(ms(6));
        assert_eq!(nacks.len(), 1);
        assert_eq!(nack_of(&nacks[0]).unwrap().3, vec![1, 3]);

        // Also verify `has_later == true` allows NACK even when only 1 shard is missing with m=1 (parity missed).
        let mut rs_later = MediaIn::new(64, false);
        stream_at(&mut rs_later, &config(1), t0);
        let rs_frames2 = send(
            64,
            &[(FRAME_VIDEO, false, video_body(false, 1, 10_000, 5)), (FRAME_VIDEO, false, video_body(false, 2, 3_000, 6))],
            1,
            0.002,
        );
        rs_later.datagram(&rs_frames2[0][0], ms(0));
        rs_later.datagram(&rs_frames2[0][2], ms(1));
        assert_eq!(rs_later.nack_deadline(), Some(ms(1) + NACK_TAIL_GRACE_MIN));
        // Frame 2 arrives -> has_later = true -> frame 1 can now NACK!
        rs_later.datagram(&rs_frames2[1][0], ms(16));
        assert!(rs_later.nack_deadline().is_some());
        assert_eq!(rs_later.take_nacks(ms(16)).len(), 1);
    }

    #[test]
    fn nack_retry_after_gap_filled_advances_deadline_with_zero_busy_wait() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let mut media = MediaIn::new(65, false);
        stream_at(&mut media, &config(1), t0);
        // k=4, m=0 frame (4 data shards: 0, 1, 2, 3).
        let sent = send(65, &[(FRAME_VIDEO, true, video_body(true, 1, 4_000, 7))], 1, 0.0);
        assert_eq!(Head::of(&sent[0][0]).unwrap().k, 4);
        // t=0: shards 0 and 2 arrive (interior gap at 1).
        media.datagram(&sent[0][0], ms(0));
        media.datagram(&sent[0][2], ms(0));
        // t=5 ms: first NACK sent for shard 1 (nack_sent=1, nack_last=5 ms).
        assert_eq!(media.take_nacks(ms(5)).len(), 1);
        // t=28 ms: shard 1 arrives, filling interior gap; only tail shard 3 remains (top=3, have=3, gap_since=None).
        media.datagram(&sent[0][1], ms(28));
        // At t=30 ms (nack_last + 25 ms), nack_deadline MUST be >= last_at + tail_grace (28 + 20 = 48 ms),
        // never 30 ms in the past, eliminating any tokio::select! busy-wait spin!
        let dl = media.nack_deadline().unwrap();
        assert!(dl >= ms(28) + media.tail_grace(), "nack_deadline {dl:?} must wait until last_at + tail_grace");
        assert!(media.take_nacks(ms(30)).is_empty());
        let second = media.take_nacks(dl);
        assert_eq!(second.len(), 1, "at deadline, missing_data_shards must be non-empty and emit 2nd NACK");
        assert_eq!(nack_of(&second[0]).unwrap().3, vec![3]);
    }

    #[test]
    fn flag_rtx_attributes_lan_loss_accurately_and_ignores_reordered_originals() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);

        // 1. 1 ms LAN RTX (FLAG_RTX set by RtxCache::handle_nack) is counted in LossCount.missing.
        let mut media_rtx = MediaIn::new(66, false);
        stream_at(&mut media_rtx, &config(1), t0);
        let rtx = RtxCache::default();
        let sent = send(66, &[(FRAME_VIDEO, true, video_body(true, 1, 4_000, 8))], 1, 0.0);
        for d in &sent[0] {
            let h = Head::of(d).unwrap();
            rtx.record(h.seq, h.block, h.shard, Some(Bytes::copy_from_slice(d)), ms(0));
        }
        // Drop shard 1; receive shards 0, 2, 3 at t=0.
        for (i, d) in sent[0].iter().enumerate() {
            if i != 1 {
                media_rtx.datagram(d, ms(0));
            }
        }
        let nacks = media_rtx.take_nacks(ms(5));
        assert_eq!(nacks.len(), 1);
        let retrans = rtx.handle_nack(1, 0, &[1], ms(5));
        assert_eq!(retrans.len(), 1);
        assert!(Head::of(&retrans[0]).unwrap().rtx, "retransmitted shard must carry FLAG_RTX");
        // RTX arrives 1 ms later (at t=6 ms): must count 1 missing shard even though RTT is 1 ms (< 10 ms).
        media_rtx.datagram(&retrans[0], ms(6));
        assert_eq!(given(&mut media_rtx).len(), 1);
        assert_eq!(media_rtx.loss.missing, 1, "1 ms LAN RTX must record 1 missing shard via FLAG_RTX");

        // 2. Pure 15 ms out-of-order original shard (FLAG_RTX == false) after NACK must NOT count as loss.
        let mut media_ooo = MediaIn::new(67, false);
        stream_at(&mut media_ooo, &config(1), t0);
        let sent2 = send(67, &[(FRAME_VIDEO, true, video_body(true, 1, 4_000, 9))], 1, 0.0);
        for (i, d) in sent2[0].iter().enumerate() {
            if i != 1 {
                media_ooo.datagram(d, ms(0));
            }
        }
        assert_eq!(media_ooo.take_nacks(ms(5)).len(), 1);
        assert!(!Head::of(&sent2[0][1]).unwrap().rtx);
        media_ooo.datagram(&sent2[0][1], ms(20)); // original arrives 15 ms after NACK
        assert_eq!(given(&mut media_ooo).len(), 1);
        assert_eq!(media_ooo.loss.missing, 0, "delayed original without FLAG_RTX must record 0 missing shards");
    }

    #[test]
    fn rtx_cache_same_key_reinsertion_never_exceeds_two_mib_cap() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let rtx = RtxCache::default();
        // Fill near 2 MiB with unique keys (1,0,0) .. (1,0,n), then repeatedly re-insert key (1,0,0)
        // with larger payloads to ensure lazy-deleted monotonic entry_id never breaks the 2 MiB invariant.
        let chunk = 64 * 1024;
        for i in 0..32u8 {
            rtx.record(1, 0, i, Some(Bytes::from(vec![i; chunk])), ms(0));
        }
        assert_eq!(rtx.stats(ms(0)).1, RTX_MAX_BYTES);
        // Re-insert the very first key (1, 0, 0) with a 128 KiB payload: must evict old entries to stay <= 2 MiB.
        rtx.record(1, 0, 0, Some(Bytes::from(vec![0xffu8; 128 * 1024])), ms(1));
        let (_, bytes_after) = rtx.stats(ms(1));
        assert!(bytes_after <= RTX_MAX_BYTES, "same-key reinsertion exceeded 2 MiB: {bytes_after}");
        assert_eq!(rtx.handle_nack(1, 0, &[0], ms(2)).len(), 1);
        assert_eq!(rtx.handle_nack(1, 0, &[0], ms(20))[0].len(), 128 * 1024);

        // Non-front same-key reinsertion: preserves 15 ms per-shard cooldown and compacts stale ring slots.
        let rtx_nf = RtxCache::default();
        for i in 0..8u8 {
            rtx_nf.record(1, 0, i, Some(Bytes::from(vec![i; 200])), ms(0));
        }
        // Trigger RTX on non-front key (1, 0, 5) at t=5 ms.
        assert_eq!(rtx_nf.handle_nack(1, 0, &[5], ms(5)).len(), 1);
        // Repeatedly re-insert non-front key (1, 0, 5) 200 times within cooldown: must NOT reset 15 ms cooldown
        // and must compact stale ring slots so ring stays bounded.
        for j in 0..200u64 {
            rtx_nf.record(1, 0, 5, Some(Bytes::from(vec![5; 200])), ms(6 + (j % 4)));
        }
        assert!(rtx_nf.handle_nack(1, 0, &[5], ms(15)).is_empty(), "non-front reinsertion must preserve 15 ms cooldown");
        assert!(rtx_nf.ring_len() <= 8 * 2 + 64, "stale ring slots must be compacted, got {}", rtx_nf.ring_len());
        assert!(rtx_nf.stats(ms(15)).1 <= RTX_MAX_BYTES);
    }

    #[test]
    fn deadline_never_spins_on_stale_while_after_frame_exists_and_nack_extends_wait() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let mut media = MediaIn::new(68, false);
        stream_at(&mut media, &config(1), t0);
        // Keyframe (seq=1) arrives cleanly; P-frame (seq=2) loses shard 1; P-frame (seq=3) arrives whole later.
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..3)
            .map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i as u64, 4_000, i as u8)))
            .collect();
        let sent = send(68, &frames, 1, 0.0);
        for d in &sent[0] {
            media.datagram(d, ms(0));
        }
        let _ = given(&mut media);

        // seq=2 receives shards 0, 2, 3 at t=0 (last_activity = 0 -> last_activity + STALE = 80 ms).
        for (i, d) in sent[1].iter().enumerate() {
            if i != 1 {
                media.datagram(d, ms(0));
            }
        }
        // Send NACK #1 at t=5 ms and NACK #2 at t=60 ms -> nack_expire = 60 + 55 = 115 ms.
        assert_eq!(media.take_nacks(ms(5)).len(), 1);
        assert_eq!(media.take_nacks(ms(60)).len(), 1);
        // seq=3 arrives whole at t=70 ms -> wait_from = 70 ms, eff_gap_wait = 45 ms -> wait = 115 ms, STALE_MAX = 120 ms.
        for d in &sent[2] {
            media.datagram(d, ms(70));
        }
        // At t=85 ms: past last_activity + STALE (80 ms), but BEFORE wait/nack_expire (115 ms) and STALE_MAX (120 ms).
        media.tick(ms(85));
        assert_eq!(media.counts.given_up, 0);
        let dl = media.deadline().expect("must have future deadline");
        assert!(dl > ms(85), "deadline {dl:?} must be strictly > now (ms(85)) to prevent tokio::select! busy-wait");
        // Advancing to that deadline must actually advance state (give_up).
        media.tick(dl);
        assert_eq!(media.counts.given_up, 1, "reaching deadline must advance state");

        // Incomplete head keyframe + subsequent whole P-frame: deadline must keep 80 ms soft STALE (matching tick()).
        let mut media_key = MediaIn::new(70, false);
        stream_at(&mut media_key, &config(1), t0);
        let key_frames: Vec<(u8, bool, Vec<u8>)> = (0..2)
            .map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i as u64, 4_000, i as u8)))
            .collect();
        let key_sent = send(70, &key_frames, 1, 0.0);
        // Keyframe (seq=1) receives shards 0, 2, 3 at t=0 (last_activity = 0 -> soft STALE = 80 ms < STALE_MAX_KEY 250 ms).
        for (i, d) in key_sent[0].iter().enumerate() {
            if i != 1 {
                media_key.datagram(d, ms(0));
            }
        }
        // P-frame (seq=2) arrives whole at t=75 ms (wait = 75 + gap_wait >= 87 ms > 80 ms).
        for d in &key_sent[1] {
            media_key.datagram(d, ms(75));
        }
        let key_dl = media_key.deadline().expect("incomplete head keyframe must have soft STALE deadline");
        assert_eq!(key_dl, ms(0) + STALE, "head keyframe with later whole frame must wake at last_activity + STALE");
        media_key.tick(key_dl);
        assert_eq!(media_key.counts.given_up, 1, "tick(last_activity + STALE) must immediately give up head keyframe");
    }

    #[test]
    fn loss_count_let_go_deducts_rtx_recovered_shards() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let mut media = MediaIn::new(69, false);
        stream_at(&mut media, &config(1), t0);
        let rtx = RtxCache::default();
        let sent = send(69, &[(FRAME_VIDEO, true, video_body(true, 1, 5_000, 1))], 1, 0.0);
        let k = Head::of(&sent[0][0]).unwrap().k as usize;
        assert!(k >= 5);
        for d in &sent[0] {
            let h = Head::of(d).unwrap();
            rtx.record(h.seq, h.block, h.shard, Some(Bytes::copy_from_slice(d)), ms(0));
        }
        // Drop shards 1 and 2; receive shards 0, 3..k at t=0.
        for (i, d) in sent[0].iter().enumerate() {
            if i != 1 && i != 2 {
                media.datagram(d, ms(0));
            }
        }
        // Recover only shard 1 via FLAG_RTX (shard 2 stays missing, so the block stays incomplete).
        let retrans = rtx.handle_nack(1, 0, &[1], ms(5));
        assert_eq!(retrans.len(), 1);
        assert!(Head::of(&retrans[0]).unwrap().rtx);
        media.datagram(&retrans[0], ms(6));
        assert!(given(&mut media).is_empty());
        // Let the incomplete frame expire via STALE: both originally lost shards (1 and 2) must be counted in missing!
        media.tick(ms(6) + STALE);
        assert_eq!(media.counts.given_up, 1);
        assert_eq!(media.loss.shards, k as u64);
        assert_eq!(media.loss.missing, 2, "let_go must count both shard 1 (RTX-recovered) and shard 2 (unrecovered)");
    }

    #[test]
    fn kind_caps_and_kind_pointer_wire_roundtrip_and_compat() {
        assert_eq!(KIND_CAPS & 7, 0);
        assert_eq!(KIND_POINTER & 7, 0);

        let caps = caps_bytes(0x1234_5678, CAP_POINTER);
        assert_eq!(caps.len(), CAPS_LEN);
        assert_eq!(caps_of(&caps), Some((0x1234_5678, CAP_POINTER)));
        assert_eq!(caps_of(&caps_bytes(0, CAP_POINTER)), None);
        assert!(Head::of(&caps).is_none());
        assert!(report_of(&caps).is_none());
        assert!(ack_of(&caps).is_none());
        assert!(nack_of(&caps).is_none());
        assert!(pointer_of(&caps).is_none());

        let ptr = pointer_bytes(0xdead_beef, 0x0102_0304, 0x0506_0708, 0x8000, 0x4000);
        assert_eq!(ptr.len(), POINTER_LEN);
        assert_eq!(pointer_of(&ptr), Some((0xdead_beef, 0x0102_0304, 0x0506_0708, 0x8000, 0x4000)));
        assert_eq!(pointer_of(&pointer_bytes(0, 1, 2, 3, 4)), None);
        assert!(Head::of(&ptr).is_none());
        assert!(report_of(&ptr).is_none());
        assert!(ack_of(&ptr).is_none());
        assert!(nack_of(&ptr).is_none());
        assert!(caps_of(&ptr).is_none());

        // Old client (without peer_pointer_cap registered) and MediaIn without CAP_POINTER ignore KIND_CAPS cleanly.
        let t = Instant::now();
        let mut old_client = MediaIn::new(0x1234_5678, false);
        old_client.datagram(&caps, t);
        assert!(old_client.ready.is_empty());

        let cap_flag = Arc::new(AtomicBool::new(false));
        let mut new_client = MediaIn::new(0x1234_5678, false);
        new_client.set_peer_pointer_cap(Arc::clone(&cap_flag));
        // Wrong token or zero caps does not flip peer_pointer_cap.
        new_client.datagram(&caps_bytes(0x9999_9999, CAP_POINTER), t);
        new_client.datagram(&caps_bytes(0x1234_5678, 0), t);
        assert!(!cap_flag.load(Ordering::Acquire));
        // Matching token + CAP_POINTER flips peer_pointer_cap.
        new_client.datagram(&caps, t);
        assert!(cap_flag.load(Ordering::Acquire));
    }

    #[test]
    fn pointer_u16_roundtrip_accuracy_and_json_format() {
        let max_err = 1.0 / 65535.0;
        let samples: [f64; 10] = [0.0, 1.0 / 65535.0, 0.0001, 0.123456, 0.25, 0.3333333, 0.5, 0.75, 0.9999, 1.0];
        for x in samples {
            for y in samples {
                let x_u16 = (x.clamp(0.0, 1.0) * 65535.0).round() as u16;
                let y_u16 = (y.clamp(0.0, 1.0) * 65535.0).round() as u16;
                let frame = pointer_frame_bytes(x_u16, y_u16);
                assert_eq!(frame[0], FRAME_INPUT);
                let len = u32::from_be_bytes(frame[1..5].try_into().unwrap()) as usize;
                assert_eq!(len, frame.len() - 5);
                let v: serde_json::Value = serde_json::from_slice(&frame[5..]).unwrap();
                assert_eq!(v["t"], "pointer");
                assert_eq!(v["kind"], "move");
                assert_eq!(v["buttons"], 0);
                let rx = v["x"].as_f64().unwrap();
                let ry = v["y"].as_f64().unwrap();
                assert!((0.0..=1.0).contains(&rx) && rx.is_finite());
                assert!((0.0..=1.0).contains(&ry) && ry.is_finite());
                assert!((rx - x).abs() <= max_err, "x={x} -> rx={rx}");
                assert!((ry - y).abs() <= max_err, "y={y} -> ry={ry}");
            }
        }
    }

    #[test]
    fn pointer_slot_causal_epoch_seq_wraparound_long_gap_and_burst_coalescing() {
        let mut slot = PointerSlot::default();
        // First packet at epoch 0 accepted regardless of seq.
        assert!(slot.offer(0, u32::MAX - 1, 100, 200));
        assert_eq!(slot.pending, Some((0, u32::MAX - 1, 100, 200)));
        // Duplicate or stale dropped.
        assert!(!slot.offer(0, u32::MAX - 1, 1, 1));
        assert!(!slot.offer(0, u32::MAX - 2, 1, 1));
        assert_eq!(slot.pending, Some((0, u32::MAX - 1, 100, 200)));
        // u32 wraparound MAX-1 -> MAX -> 0 -> 1 accepted and coalesced to latest.
        assert!(slot.offer(0, u32::MAX, 300, 400));
        assert!(slot.offer(0, 0, 500, 600));
        assert!(slot.offer(0, 1, 700, 800));
        assert_eq!(slot.pending, Some((0, 1, 700, 800)));
        // Delayed pre-wrap packet dropped after wraparound to 1.
        assert!(!slot.offer(0, u32::MAX, 9, 9));
        // Long loss gap (1 -> 32769 -> 100_000) accepted immediately with u32 seq.
        assert!(slot.offer(0, 32_769, 800, 900));
        assert!(slot.offer(0, 100_000, 900, 1000));
        assert_eq!(slot.pending, Some((0, 100_000, 900, 1000)));
        // Absurd future epoch (> MAX_POINTER_EPOCH_AHEAD) rejected without poisoning last_accepted.
        assert!(!slot.offer(MAX_POINTER_EPOCH_AHEAD as u32 + 1, 1, 1, 1));
        assert_eq!(slot.pending, Some((0, 100_000, 900, 1000)));
        // Burst of 500 moves coalesces to latest-only.
        for i in 100_001u32..=100_500 {
            assert!(slot.offer(0, i, (i & 0xffff) as u16, ((i * 2) & 0xffff) as u16));
        }
        assert_eq!(slot.take_ready(), Some(((100_500 & 0xffff) as u16, ((100_500 * 2) & 0xffff) as u16)));

        // Advancing epoch resyncs seq cleanly (even if new epoch's seq is smaller than old epoch's).
        assert!(!slot.offer(1, 1, 1111, 2222), "future epoch buffers silently without waking");
        assert_eq!(slot.take_ready(), None, "future epoch must not deliver before station_epoch advances");
        slot.set_epoch(1);
        assert_eq!(slot.take_ready(), Some((1111, 2222)));
        // Stale epoch 0 rejected after station_epoch advanced to 1.
        assert!(!slot.offer(0, 999_999, 5, 5));
        assert_eq!(slot.take_ready(), None);
    }

    #[test]
    fn ack_framing_counts_reliable_input_epochs_without_json_inspection() {
        let mut f = AckFraming::default();
        assert_eq!(f.reliable_epoch(), 0);

        // Normal tap: down(1), up(1) (button bit 1 present on up!) advances reliable_epoch 0 -> 1 -> 2.
        let down = frame_bytes(FRAME_INPUT, br#"{"t":"pointer","kind":"down","x":0.5,"y":0.5,"buttons":1}"#);
        let up = frame_bytes(FRAME_INPUT, br#"{"t":"pointer","kind":"up","x":0.5,"y":0.5,"buttons":1}"#);
        // Split header/body across chunks.
        assert_eq!(f.stream(&down[..11]), Some(0));
        assert!(!f.at_boundary());
        assert_eq!(f.reliable_epoch(), 0);
        let mut rest = down[11..].to_vec();
        rest.extend_from_slice(&up);
        assert_eq!(f.stream(&rest), Some(rest.len()));
        assert!(f.at_boundary());
        assert_eq!(f.reliable_epoch(), 2);

        // Non-input frames (KEYFRAME_FRAME, FRAME_ACK) do NOT increment reliable_epoch.
        assert_eq!(f.stream(&KEYFRAME_FRAME), Some(KEYFRAME_FRAME.len()));
        assert_eq!(f.stream(&ack_frame_bytes(100, 10)), Some(17));
        assert_eq!(f.reliable_epoch(), 2);

        // Oversized FRAME_INPUT still increments reliable_epoch.
        let big = frame_bytes(FRAME_INPUT, vec![b'a'; 2048].as_slice());
        assert_eq!(f.stream(&big), Some(big.len()));
        assert_eq!(f.reliable_epoch(), 3);

        // Out-of-step stream (> FRAME_MAX) marks out_of_step.
        let bad = [FRAME_INPUT, 0xff, 0xff, 0xff, 0xff];
        assert_eq!(f.stream(&bad), None);
        assert!(f.is_out_of_step());
    }

    #[tokio::test]
    async fn ack_rx_wakeup_boundary_bijection_and_causal_ordering_no_busy_spin() {
        use iroh::endpoint::presets::Minimal;
        use iroh::{Endpoint, EndpointAddr, RelayMode};

        let alpn = b"stillfail/ptr-test".to_vec();
        let a = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let b = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(vec![alpn.clone()]).bind().await.unwrap();
        let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
        let addr = EndpointAddr::new(b.id()).with_ip_addr(std::net::SocketAddr::from(([127, 0, 0, 1], port)));
        let take = tokio::spawn({
            let b = b.clone();
            async move { b.accept().await.unwrap().await.unwrap() }
        });
        let client = a.connect(addr, &alpn).await.unwrap();
        let station = take.await.unwrap();

        let token = 77u32;
        let mut ack_rx = hear_acks(&station, token, Arc::new(AtomicBool::new(false))).unwrap();

        // 1. Half-received non-input stream frame (KEYFRAME_FRAME split at byte 2) + KIND_POINTER arrival at epoch 0:
        //    AckRx::next() wakes once, and subsequent next() MUST NOT busy-spin while !at_boundary().
        assert_eq!(ack_rx.stream(&KEYFRAME_FRAME[..2]), Some(0));
        assert!(!ack_rx.at_boundary());
        client.send_datagram(Bytes::copy_from_slice(&pointer_bytes(token, 0, 1, 16384, 32768))).unwrap();
        let ev = tokio::time::timeout(Duration::from_secs(2), ack_rx.next()).await.unwrap();
        assert_eq!(ev, Some(AckEvent::Pointer));
        ack_rx.take_waiting(ev);
        {
            let mut fut = std::pin::pin!(ack_rx.next());
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(std::future::Future::poll(fut.as_mut(), &mut cx).is_pending(), "AckRx::next() must not busy-spin mid-frame");
        }
        // Finish the stream frame -> pending pointer delivers cleanly at the boundary.
        let mut out = Vec::new();
        let b_end = ack_rx.stream(&KEYFRAME_FRAME[2..]).unwrap();
        assert_eq!(b_end, KEYFRAME_FRAME.len() - 2);
        out.extend_from_slice(&KEYFRAME_FRAME[2..]);
        ack_rx.drain_into(&mut out);
        assert_eq!(&out[..3], &KEYFRAME_FRAME[2..]);
        let injected = &out[3..];
        assert_eq!(injected[0], FRAME_INPUT);
        let v: serde_json::Value = serde_json::from_slice(&injected[5..]).unwrap();
        assert_eq!(v["t"], "pointer");
        assert_eq!(v["kind"], "move");
        assert_eq!(v["buttons"], 0);

        // 2. Codex P1 #1 & #2: Normal tap `down(1), up(1)` coalesced with split header advances station_epoch 0 -> 2.
        //    A delayed pre-click hover (epoch=0, (0.25, 0.25)) arriving AFTER down/up is dropped (zero warp!),
        //    and a post-tap hover (epoch=2) delivers cleanly (never permanently disabled by up(1)!).
        let down = frame_bytes(FRAME_INPUT, br#"{"t":"pointer","kind":"down","x":0.5,"y":0.5,"buttons":1}"#);
        let up = frame_bytes(FRAME_INPUT, br#"{"t":"pointer","kind":"up","x":0.5,"y":0.5,"buttons":1}"#);
        let mut combined = down.clone();
        combined.extend_from_slice(&up);
        assert_eq!(ack_rx.stream(&combined[..3]), Some(0)); // split inside 5-byte header
        assert_eq!(ack_rx.stream(&combined[3..]), Some(combined.len() - 3));
        // Delayed pre-click hover (epoch=0) arrives after down(1)+up(1): dropped silently.
        client.send_datagram(Bytes::copy_from_slice(&pointer_bytes(token, 0, 2, 16384, 16384))).unwrap();
        // Post-tap hover (epoch=2) arrives -> wakes and delivers!
        client.send_datagram(Bytes::copy_from_slice(&pointer_bytes(token, 2, 3, 65535, 0))).unwrap();
        let ev = tokio::time::timeout(Duration::from_secs(2), ack_rx.next()).await.unwrap();
        assert_eq!(ev, Some(AckEvent::Pointer));
        ack_rx.take_waiting(ev);
        // Also verify ACKs are drained BEFORE pointer at the same boundary.
        ack_rx.take_waiting(Some(AckEvent::Ack(999, 123)));
        let mut both = Vec::new();
        ack_rx.drain_into(&mut both);
        assert_eq!(both[0], FRAME_ACK);
        assert_eq!(both[17], FRAME_INPUT);
        let pv: serde_json::Value = serde_json::from_slice(&both[22..]).unwrap();
        assert_eq!(pv["x"], 1);
        assert_eq!(pv["y"], 0);

        // 3. Codex P1 #2 future-epoch deferral: post-wheel hover (epoch=3) overtakes in-flight reliable wheel
        //    (station_epoch=2) -> deferred silently without waking/busy-spinning, then injected IMMEDIATELY after
        //    reliable wheel completes (station_epoch=3).
        let offer_notify = Arc::clone(&ack_rx.pointer_slot.lock().unwrap().offer_notify);
        let mut offered = std::pin::pin!(offer_notify.notified());
        offered.as_mut().enable();
        client.send_datagram(Bytes::copy_from_slice(&pointer_bytes(token, 3, 4, 32768, 32768))).unwrap();
        // Wait deterministically (zero sleep) until Demux has processed the datagram into PointerSlot.
        tokio::time::timeout(Duration::from_secs(2), offered).await.unwrap();
        assert!(ack_rx.pointer_slot.lock().unwrap().pending.is_some());
        // Future-epoch arrival must NOT wake AckRx::next() or drain prematurely!
        {
            let mut fut = std::pin::pin!(ack_rx.next());
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(std::future::Future::poll(fut.as_mut(), &mut cx).is_pending(), "future-epoch pointer must not wake AckRx::next()");
        }
        let mut before_wheel = Vec::new();
        ack_rx.drain_into(&mut before_wheel);
        assert!(before_wheel.is_empty(), "future-epoch hover must wait for reliable wheel");
        // Now reliable wheel completes -> station_epoch becomes 3 -> deferred hover injects immediately after wheel!
        let wheel = frame_bytes(FRAME_INPUT, br#"{"t":"wheel","x":0.5,"y":0.5,"dx":0,"dy":-120}"#);
        let b_wheel = ack_rx.stream(&wheel).unwrap();
        assert_eq!(b_wheel, wheel.len());
        let mut after_wheel = Vec::new();
        ack_rx.drain_into(&mut after_wheel);
        assert_eq!(after_wheel[0], FRAME_INPUT);
        let wv: serde_json::Value = serde_json::from_slice(&after_wheel[5..]).unwrap();
        assert_eq!(wv["t"], "pointer");
        assert_eq!(wv["kind"], "move");
        assert!((wv["x"].as_f64().unwrap() - 0.5).abs() <= 1.0 / 65535.0);

        // 4. Stream close discards buffered pending pointer and rejects subsequent offers.
        client.send_datagram(Bytes::copy_from_slice(&pointer_bytes(token, 3, 5, 12345, 54321))).unwrap();
        let ev = tokio::time::timeout(Duration::from_secs(2), ack_rx.next()).await.unwrap();
        ack_rx.take_waiting(ev);
        ack_rx.on_stream_close();
        let mut after_close = Vec::new();
        ack_rx.drain_into(&mut after_close);
        assert!(after_close.is_empty(), "stream close must discard buffered pointer");

        a.close().await;
        b.close().await;
    }

    #[test]
    fn wan_73ms_pframe_loss_and_tail_keyframe_recover() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);

        // 1. 60 fps P-frame (seq=2) losing 1 or 2 shards while seq=3..8 arrive during 73 ms RTT RTX flight (t=78 ms).
        for drop_shards in [vec![1usize], vec![1usize, 2usize]] {
            let mut media = MediaIn::new(81, false);
            media.set_rtt(Some(Duration::from_millis(73)));
            stream_at(&mut media, &config(1), t0);
            let frames: Vec<(u8, bool, Vec<u8>)> = (0..8)
                .map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i as u64, 4_000, i as u8)))
                .collect();
            let sent = send(81, &frames, 1, 0.0);
            for d in &sent[0] {
                media.datagram(d, ms(0));
            }
            assert_eq!(given(&mut media).len(), 1);
            for (i, d) in sent[1].iter().enumerate() {
                if !drop_shards.contains(&i) {
                    media.datagram(d, ms(0));
                }
            }
            // NACK #1 fires at t=5 ms with all missing indices.
            let nacks = media.take_nacks(ms(5));
            assert_eq!(nacks.len(), 1, "NACK #1 should fire at NACK_GRACE");
            let (_, nack_seq, _, missing) = nack_of(&nacks[0]).unwrap();
            assert_eq!(nack_seq, 2);
            assert_eq!(missing.len(), drop_shards.len());
            // No premature NACK #2 at t=30 ms (before NACK #1 reaches sender on 73 ms RTT).
            assert!(media.take_nacks(ms(30)).is_empty(), "must not fire duplicate NACK #2 at t=30 ms on 73 ms RTT");
            // seq=3..8 arrive at 60 fps during RTX flight (up to 6 frames ahead, within max_ahead(true) == 8).
            for (idx, at_ms) in [(2usize, 16u64), (3, 32), (4, 48), (5, 64), (6, 70), (7, 75)] {
                for d in &sent[idx] {
                    media.datagram(d, ms(at_ms));
                }
                media.tick(ms(at_ms));
                assert_eq!(media.counts.given_up, 0, "must stay alive at t={at_ms} ms with {} dropped", drop_shards.len());
            }
            // RTX for missing shard(s) returns at t=78 ms (5 ms grace + 73 ms RTT).
            for &idx in &drop_shards {
                let mut rtx = sent[1][idx].clone();
                rtx[1] |= FLAG_RTX;
                media.datagram(&rtx, ms(78));
            }
            assert_eq!(media.counts.given_up, 0, "P-frame must not give up while 73 ms RTX is in flight");
            assert_eq!(media.counts.keyframes, 0, "must not trigger keyframe recovery");
            assert_eq!(given(&mut media).len(), 7, "seq=2..8 must all deliver after RTX arrives");
        }

        // 2. Incomplete head keyframe losing tail shard (tail_grace=20 ms, RTX at t=93 ms > old 80 ms STALE).
        let mut mk = MediaIn::new(82, false);
        mk.set_rtt(Some(Duration::from_millis(73)));
        stream_at(&mut mk, &config(1), t0);
        let kframes = vec![(FRAME_VIDEO, true, video_body(true, 1, 4_000, 9))];
        let ksent = send(82, &kframes, 1, 0.0);
        let last = ksent[0].len() - 1;
        for d in &ksent[0][..last] {
            mk.datagram(d, ms(0));
        }
        assert_eq!(mk.take_nacks(ms(20)).len(), 1, "tail NACK #1 should fire at tail_grace=20 ms");
        assert!(mk.take_nacks(ms(45)).is_empty(), "must not retry tail NACK before nack_retry on 73 ms RTT");
        mk.tick(ms(80));
        assert_eq!(mk.counts.given_up, 0, "head keyframe must survive past 80 ms while 73 ms tail RTX is in flight");
        let mut krtx = ksent[0][last].clone();
        krtx[1] |= FLAG_RTX;
        mk.datagram(&krtx, ms(93));
        assert_eq!(mk.counts.given_up, 0);
        assert_eq!(mk.counts.keyframes, 0);
        assert_eq!(given(&mut mk).len(), 1, "head keyframe must recover after tail RTX arrives at t=93 ms");
    }

    #[test]
    fn rtt_budget_table_and_invariants() {
        let lan_and_wan: [Option<Duration>; 9] = [
            None,
            Some(Duration::from_millis(0)),
            Some(Duration::from_millis(5)),
            Some(Duration::from_millis(15)),
            Some(Duration::from_millis(20)),
            Some(Duration::from_millis(40)),
            Some(Duration::from_millis(73)),
            Some(Duration::from_millis(120)),
            Some(Duration::from_millis(180)),
        ];
        let mut media = MediaIn::new(83, false);
        media.peer_nack_cap = true;
        let mut prev = (Duration::ZERO, Duration::ZERO, Duration::ZERO, Duration::ZERO, Duration::ZERO, 0u32, 0u32);
        for sample in lan_and_wan {
            media.set_rtt(sample);
            let nr = media.nack_retry();
            let ngw = media.nack_gap_wait();
            let nwm = media.nack_wait_max();
            let st = media.stale();
            let sm = media.stale_max(false);
            let smk = media.stale_max(true);
            let ma = media.max_ahead(true);
            let nl = media.nack_lookahead();
            assert_eq!(media.max_ahead(false), 4);
            assert!(nr < nwm, "nack_retry {nr:?} < nack_wait_max {nwm:?} for rtt={sample:?}");
            assert!(ngw <= nwm, "nack_gap_wait {ngw:?} <= nack_wait_max {nwm:?} for rtt={sample:?}");
            assert!(nwm <= st, "nack_wait_max {nwm:?} <= stale {st:?} for rtt={sample:?}");
            assert!(st < sm, "stale {st:?} < stale_max(P) {sm:?} for rtt={sample:?}");
            assert!(sm < smk, "stale_max(P) {sm:?} < STALE_MAX_KEY {smk:?} for rtt={sample:?}");
            assert_eq!(smk, STALE_MAX_KEY);
            assert!(ma >= 4 && ma <= (WINDOW - 2) as u32, "max_ahead {ma} out of range for rtt={sample:?}");
            assert!(nl >= 2 && nl <= ma, "nack_lookahead {nl} out of range for rtt={sample:?}");
            // Monotonic non-decreasing across ordered RTT inputs up to WAN_RTT_CAP.
            assert!(nr >= prev.0 && ngw >= prev.1 && nwm >= prev.2 && st >= prev.3 && sm >= prev.4 && ma >= prev.5 && nl >= prev.6);
            prev = (nr, ngw, nwm, st, sm, ma, nl);
            if sample.is_none_or(|r| r <= Duration::from_millis(15)) {
                assert_eq!(nr, NACK_RETRY);
                assert_eq!(ngw, GAP_WAIT_MAX);
                assert_eq!(nwm, NACK_WAIT_MAX);
                assert_eq!(st, STALE);
                assert_eq!(sm, STALE_MAX);
                assert_eq!(ma, 4);
                assert_eq!(nl, 2);
            }
        }
        // At 180 ms cap: interior/tail NACK #1 arrives before RTX_MAX_AGE (250 ms).
        media.set_rtt(Some(Duration::from_millis(180)));
        assert_eq!(media.nack_wait_max(), Duration::from_millis(240));
        assert_eq!(media.stale(), Duration::from_millis(240));
        assert_eq!(media.stale_max(false), Duration::from_millis(280));
        assert_eq!(media.max_ahead(true), (WINDOW - 2) as u32);
        assert_eq!(media.nack_lookahead(), (WINDOW - 4) as u32);

        // Above WAN_RTT_CAP: cutoff (NOT clamp) falls back to exact LAN baseline budgets.
        for over_ms in [Some(Duration::from_millis(181)), Some(Duration::from_millis(260)), Some(Duration::from_millis(500)), Some(Duration::MAX)] {
            media.set_rtt(over_ms);
            assert_eq!(media.nack_retry(), NACK_RETRY, "cutoff failed for {over_ms:?}");
            assert_eq!(media.nack_gap_wait(), GAP_WAIT_MAX, "cutoff failed for {over_ms:?}");
            assert_eq!(media.nack_wait_max(), NACK_WAIT_MAX, "cutoff failed for {over_ms:?}");
            assert_eq!(media.stale(), STALE, "cutoff failed for {over_ms:?}");
            assert_eq!(media.stale_max(false), STALE_MAX, "cutoff failed for {over_ms:?}");
            assert_eq!(media.max_ahead(true), 4, "cutoff failed for {over_ms:?}");
            assert_eq!(media.nack_lookahead(), 2, "cutoff failed for {over_ms:?}");
        }

        // Without FLAG_NACK (`!peer_nack_cap`), receiver MUST keep baseline LAN budgets even at 73/180 ms RTT.
        media.peer_nack_cap = false;
        for rtt_ms in [73u64, 180u64] {
            media.set_rtt(Some(Duration::from_millis(rtt_ms)));
            assert_eq!(media.nack_retry(), NACK_RETRY);
            assert_eq!(media.nack_gap_wait(), GAP_WAIT_MAX);
            assert_eq!(media.nack_wait_max(), NACK_WAIT_MAX);
            assert_eq!(media.stale(), STALE);
            assert_eq!(media.stale_max(false), STALE_MAX);
            assert_eq!(media.max_ahead(true), 4);
            assert_eq!(media.nack_lookahead(), 2);
        }
    }

    #[test]
    fn pick_path_rtt_and_rtt_meter_rate_limiting() {
        let d = |ms: u64| Some(Duration::from_millis(ms));
        let pick_rtt = |ps: &[(u32, bool, bool, u64, Option<Duration>)]| pick_active_path(ps).and_then(|(_, r)| r);
        // Selected direct with RTT wins over backup relay.
        assert_eq!(pick_rtt(&[(1, false, true, 100, d(150)), (2, true, false, 10, d(22))]), d(22));
        // Selected direct with None RTT must NOT borrow backup relay's RTT.
        assert_eq!(pick_rtt(&[(2, true, false, 10, None), (1, false, true, 100, d(150))]), None);
        // Unmarked selection picks busiest direct over relay.
        assert_eq!(pick_rtt(&[(1, false, true, 500, d(150)), (2, false, false, 5, d(18)), (3, false, false, 20, d(35))]), d(35));
        // Unmarked with only relays picks busiest relay.
        assert_eq!(pick_rtt(&[(1, false, true, 5, d(120)), (2, false, true, 50, d(90))]), d(90));
        // Single relay with zero tx.
        assert_eq!(pick_rtt(&[(1, false, true, 0, d(80))]), d(80));
        // Multiple paths all zero tx with a relay -> None.
        assert_eq!(pick_rtt(&[(1, false, false, 0, d(10)), (2, false, true, 0, d(80))]), None);
        // Empty paths -> None.
        assert_eq!(pick_rtt(&[]), None);

        // Sticky same-path RTT across transient None, immediate clear/update on path switch.
        let mut cur_path: Option<u32> = None;
        let mut cur_rtt: Option<Duration> = None;
        apply_rtt_sample(&mut cur_path, &mut cur_rtt, Some((1, d(73))));
        assert_eq!((cur_path, cur_rtt), (Some(1), d(73)));
        apply_rtt_sample(&mut cur_path, &mut cur_rtt, Some((1, None)));
        assert_eq!((cur_path, cur_rtt), (Some(1), d(73)), "same path None must retain last RTT");
        apply_rtt_sample(&mut cur_path, &mut cur_rtt, Some((2, None)));
        assert_eq!((cur_path, cur_rtt), (Some(2), None), "path switch to None must clear RTT");
        apply_rtt_sample(&mut cur_path, &mut cur_rtt, Some((2, d(150))));
        assert_eq!((cur_path, cur_rtt), (Some(2), d(150)));
        apply_rtt_sample(&mut cur_path, &mut cur_rtt, Some((3, d(5))));
        assert_eq!((cur_path, cur_rtt), (Some(3), d(5)), "path switch to new RTT must update immediately");
        apply_rtt_sample(&mut cur_path, &mut cur_rtt, None);
        assert_eq!((cur_path, cur_rtt), (None, None), "no active path must clear state");

        // Verify RttMeter::of caches for LOSS_EVERY and refreshes once LOSS_EVERY elapses.
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use iroh::endpoint::presets::Minimal;
            use iroh::{Endpoint, EndpointAddr, RelayMode};

            let alpn = b"stillfail-rtt-meter".to_vec();
            let a = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
            let b = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(vec![alpn.clone()]).bind().await.unwrap();
            let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
            let addr = EndpointAddr::new(b.id()).with_ip_addr(std::net::SocketAddr::from(([127, 0, 0, 1], port)));
            let take = tokio::spawn({
                let b = b.clone();
                async move { b.accept().await.unwrap().await.unwrap() }
            });
            let conn = a.connect(addr, &alpn).await.unwrap();
            let _station = take.await.unwrap();
            let mut meter = RttMeter::default();
            let t0 = Instant::now();
            let initial = conn_path_rtt(&conn).and_then(|(_, r)| r);
            let sentinel = Some(Duration::from_millis(777));
            meter.set(sentinel, t0);
            assert_eq!(meter.of(&conn, t0 + Duration::from_millis(50)), sentinel, "must stay cached before LOSS_EVERY");
            assert_eq!(meter.of(&conn, t0 + LOSS_EVERY - Duration::from_millis(1)), sentinel);
            assert_eq!(meter.of(&conn, t0 + LOSS_EVERY), initial, "must refresh at LOSS_EVERY");
            assert_eq!(meter.current(), initial);
            drop(conn);
            drop(_station);
            a.close().await;
            b.close().await;
        });
    }

    #[test]
    fn deadline_bijection_wan_rtt_and_ahead_expire() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);

        // Test ahead_expire bijection at both 73 ms and 180 ms RTT:
        // when has_nack is true with after > next + 4 and w + gap_wait > nack_expire, deadline() must return
        // nack_expire (> now) and tick(dl) must immediately give_up() with zero busy-wait spin.
        for rtt_ms in [73u64, 180u64] {
            let mut media = MediaIn::new(84, false);
            media.set_rtt(Some(Duration::from_millis(rtt_ms)));
            stream_at(&mut media, &config(1), t0);
            let frames: Vec<(u8, bool, Vec<u8>)> = (0..7)
                .map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i as u64, 4_000, i as u8)))
                .collect();
            let sent = send(84, &frames, 1, 0.0);
            for d in &sent[0] {
                media.datagram(d, ms(0));
            }
            let _ = given(&mut media);
            // seq=2 loses shard 1 at t=0; NACK #1 fires at t=5 ms -> nack_expire = 5 + nack_wait_max.
            for (i, d) in sent[1].iter().enumerate() {
                if i != 1 {
                    media.datagram(d, ms(0));
                }
            }
            assert_eq!(media.take_nacks(ms(5)).len(), 1);
            let nack_expire = ms(5) + media.nack_wait_max();
            // Deliver seq=7 (next + 5 > next + 4) whole right before nack_expire so w + gap_wait > nack_expire.
            let late_at = nack_expire - Duration::from_millis(2);
            for d in &sent[6] {
                media.datagram(d, late_at);
            }
            media.tick(late_at);
            assert_eq!(media.counts.given_up, 0, "rtt={rtt_ms}: must hold seq=7 while NACK is in flight");
            let dl = media.deadline().expect("must schedule ahead_expire");
            assert_eq!(dl, nack_expire, "rtt={rtt_ms}: deadline must equal nack_expire via ahead_expire");
            assert!(dl > late_at, "rtt={rtt_ms}: deadline must be strictly > now to prevent busy-wait");
            media.tick(dl);
            assert_eq!(media.counts.given_up, 1, "rtt={rtt_ms}: tick(nack_expire) must immediately give up");
        }

        // Verify stale and stale_max bijection at 180 ms RTT with no later frames.
        let mut ms180 = MediaIn::new(85, false);
        ms180.set_rtt(Some(Duration::from_millis(180)));
        stream_at(&mut ms180, &config(1), t0);
        let frames = send(85, &[(FRAME_VIDEO, true, video_body(true, 1, 4_000, 1)), (FRAME_VIDEO, false, video_body(false, 2, 4_000, 2))], 1, 0.0);
        for d in &frames[0] {
            ms180.datagram(d, ms(0));
        }
        let _ = given(&mut ms180);
        // First shard of seq=2 arrives at t=0, second shard arrives at t=100 ms -> last_activity + 240 = 340 > first + 280.
        ms180.datagram(&frames[1][0], ms(0));
        ms180.datagram(&frames[1][1], ms(100));
        ms180.tick(ms(150));
        assert_eq!(ms180.counts.given_up, 0);
        let dl = ms180.deadline().expect("must have stale_max deadline");
        assert_eq!(dl, ms(280), "180 ms RTT P-frame must cap at first + stale_max(280 ms)");
        ms180.tick(dl);
        assert_eq!(ms180.counts.given_up, 1);
    }

    #[test]
    fn media_out_wan_fec_guard() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use iroh::endpoint::presets::Minimal;
            use iroh::{Endpoint, EndpointAddr, RelayMode};

            let alpn = b"stillfail-wan-fec".to_vec();
            let a = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
            let b = Endpoint::builder(Minimal).relay_mode(RelayMode::Disabled).alpns(vec![alpn.clone()]).bind().await.unwrap();
            let port = b.bound_sockets().iter().find(|s| s.is_ipv4()).unwrap().port();
            let addr = EndpointAddr::new(b.id()).with_ip_addr(std::net::SocketAddr::from(([127, 0, 0, 1], port)));
            let take = tokio::spawn({
                let b = b.clone();
                async move { b.accept().await.unwrap().await.unwrap() }
            });
            let conn = a.connect(addr, &alpn).await.unwrap();
            let _station = take.await.unwrap();
            let mut out = MediaOut::new(conn, 86).unwrap();
            out.video_seq = 1;
            out.has_acked.store(true, Ordering::Release);
            let now = Instant::now();

            // Clean LAN RTT (15 ms / 20 ms) with 0.0 loss keeps m == 0.
            for lan_ms in [15u64, 20u64] {
                out.rtt.set(Some(Duration::from_millis(lan_ms)), now);
                let eff = out.effective_loss_for_frame(now, 0.0, false);
                assert_eq!(eff, 0.0, "rtt={lan_ms} ms must keep 0.0 loss");
                assert_eq!(parity_for(40, false, eff), 0, "rtt={lan_ms} ms must keep m == 0");
            }

            // WAN RTT (21 ms / 73 ms) with 0.0 loss yields >= CLEAN_LAN_LOSS (m > 0) WITHOUT arming last_loss_at.
            for wan_ms in [21u64, 73u64] {
                out.rtt.set(Some(Duration::from_millis(wan_ms)), now);
                let eff = out.effective_loss_for_frame(now, 0.0, false);
                assert!(eff >= CLEAN_LAN_LOSS, "rtt={wan_ms} ms must yield >= CLEAN_LAN_LOSS");
                assert!(parity_for(40, false, eff) > 0, "rtt={wan_ms} ms must emit RS parity");
                assert!(out.last_loss_at.is_none(), "RTT guard must NOT arm 5 s last_loss_at cooldown");
            }

            // Dropping back to 5 ms RTT immediately resumes zero-parity bypass with no cooldown.
            out.rtt.set(Some(Duration::from_millis(5)), now + Duration::from_millis(16));
            let back = out.effective_loss_for_frame(now + Duration::from_millis(16), 0.0, false);
            assert_eq!(back, 0.0, "dropping back to LAN RTT must immediately resume m == 0");
            assert_eq!(parity_for(40, false, back), 0);

            // End-to-end prepare_media wiring: assumed_rtt = 73 ms emits parity shards; 5 ms emits zero parity shards.
            let p_body = video_body(false, 42, 40_000, 7);
            out.shards = (0, 0);
            out.assumed_rtt = Some(Duration::from_millis(73));
            assert!(out.prepare_media(FRAME_VIDEO, &p_body, 0..0).is_some());
            assert!(out.shards.0 > 0 && out.shards.1 > 0, "prepare_media at 73 ms RTT must emit parity shards: {:?}", out.shards);
            assert!(out.last_loss_at.is_none(), "prepare_media RTT guard must NOT arm last_loss_at");

            out.shards = (0, 0);
            out.assumed_rtt = Some(Duration::from_millis(5));
            assert!(out.prepare_media(FRAME_VIDEO, &p_body, 0..0).is_some());
            assert!(out.shards.0 > 0 && out.shards.1 == 0, "prepare_media at 5 ms RTT must emit 0 parity shards: {:?}", out.shards);

            drop(out);
            drop(_station);
            a.close().await;
            b.close().await;
        });
    }

    #[test]
    fn wan_73ms_multi_frame_loss_sim_avoids_keyframe_cliff() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..120)
            .map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i as u64, 8_000, (i & 0xff) as u8)))
            .collect();
        let sent = send(87, &frames, 1, 0.0);

        let run_sim = |rtt: Option<Duration>| -> (u64, u64, u64) {
            let mut media = MediaIn::new(87, false);
            media.set_rtt(rtt);
            stream_at(&mut media, &config(1), t0);
            // Event queue: (arrive_at, packet) for regular shards and RTX replies (5 ms grace + 73 ms RTT).
            let mut events: std::collections::BTreeMap<(Instant, usize), Vec<u8>> = std::collections::BTreeMap::new();
            let mut eid = 0usize;
            let mut rng: u64 = 0x9e37_79b9_7f4a_7c15;
            let mut forced_drop = false;
            for (fi, pkt_list) in sent.iter().enumerate() {
                let base_ms = (fi as u64) * 16;
                for (si, pkt) in pkt_list.iter().enumerate() {
                    rng ^= rng << 13;
                    rng ^= rng >> 7;
                    rng ^= rng << 17;
                    // ~0.2% random shard loss, plus guarantee at least 2 dropped P-frame shards across the stream.
                    let is_forced = (fi == 20 || fi == 60) && si == 1;
                    let dropped = fi > 0 && (is_forced || (rng % 1000) < 2);
                    if is_forced {
                        forced_drop = true;
                    }
                    if !dropped {
                        eid += 1;
                        events.insert((ms(base_ms), eid), pkt.clone());
                    }
                }
            }
            assert!(forced_drop);
            let mut cur = t0;
            let limit = ms(120 * 16 + 300);
            const MAX_STEPS: usize = 50_000;
            let mut steps = 0usize;
            loop {
                steps += 1;
                assert!(steps <= MAX_STEPS, "simulation exceeded MAX_STEPS ({MAX_STEPS})");
                let next_ev = events.keys().next().map(|(at, _)| *at);
                let next_dl = media.deadline();
                let next_ndl = media.nack_deadline();
                let next_t = [next_ev, next_dl, next_ndl].into_iter().flatten().min();
                let Some(now) = next_t.filter(|&t| t <= limit) else { break };
                cur = cur.max(now);
                while let Some(((at, _), _)) = events.first_key_value() {
                    if *at > cur {
                        break;
                    }
                    let (_, pkt) = events.pop_first().unwrap();
                    media.datagram(&pkt, cur);
                }
                media.tick(cur);
                let _ = media.take_keyframe(cur);
                for nack in media.take_nacks(cur) {
                    if let Some((_, seq, _, missing)) = nack_of(&nack) {
                        for si in missing {
                            if let Some(orig) = sent.get(seq.saturating_sub(1) as usize).and_then(|v| v.get(si as usize)) {
                                let mut rtx = orig.clone();
                                rtx[1] |= FLAG_RTX;
                                eid += 1;
                                events.insert((cur + Duration::from_millis(73), eid), rtx);
                            }
                        }
                    }
                }
                let _ = given(&mut media);
            }
            (media.counts.video, media.counts.given_up, media.counts.keyframes)
        };

        let (lan_del, lan_gu, lan_kf) = run_sim(None);
        let (wan_del, wan_gu, wan_kf) = run_sim(Some(Duration::from_millis(73)));
        assert!(lan_gu > 0 && lan_kf > 0, "fixed LAN timers must hit keyframe cliff on 73 ms WAN (got del={lan_del}, gu={lan_gu}, kf={lan_kf})");
        assert_eq!(wan_gu, 0, "RTT-aware timers must avoid keyframe cliff on 73 ms WAN (del={wan_del}, gu={wan_gu}, kf={wan_kf})");
        assert_eq!(wan_kf, 0, "RTT-aware timers must emit 0 keyframe requests");
        assert_eq!(wan_del, 120, "all 120 frames must deliver cleanly with RTT-aware timers");
    }

    #[test]
    fn wan_rs_gating_recovers_after_tail_grace_and_zero_rtt_parity() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);

        // 1. Head keyframe (k >= 4, m >= 2) losing 1 interior data shard + all m parity shards at 73 ms RTT.
        let mut mk = MediaIn::new(88, false);
        mk.set_rtt(Some(Duration::from_millis(73)));
        stream_at(&mut mk, &config(1), t0);
        let ksent = send(88, &[(FRAME_VIDEO, true, video_body(true, 1, 4_000, 3))], 1, 0.001);
        let hk = Head::of(&ksent[0][0]).unwrap();
        let (k, m) = (hk.k as usize, hk.m as usize);
        assert!(k >= 4 && m >= 2, "expected k >= 4 and m >= 2, got k={k} m={m}");
        for (i, d) in ksent[0].iter().enumerate() {
            if i != 1 && i < k {
                mk.datagram(d, ms(0));
            }
        }
        assert!(mk.take_nacks(ms(19)).is_empty(), "rs_wait must suppress NACK before tail_grace");
        let nacks = mk.take_nacks(ms(20));
        assert_eq!(nacks.len(), 1, "NACK must fire at tail_grace (20 ms) when parity never arrives");
        assert_eq!(nack_of(&nacks[0]).unwrap().3, vec![1]);
        mk.tick(ms(80));
        assert_eq!(mk.counts.given_up, 0, "head keyframe must wait for RTX past 80 ms on 73 ms RTT");
        let mut rtx = ksent[0][1].clone();
        rtx[1] |= FLAG_RTX;
        mk.datagram(&rtx, ms(93));
        assert_eq!(mk.counts.given_up, 0);
        assert_eq!(mk.counts.keyframes, 0);
        assert_eq!(given(&mut mk).len(), 1);

        // 2. Tail-only loss on head keyframe AND last P-frame with m >= 1 (losing last data shard + parity shards).
        let mut mt = MediaIn::new(89, false);
        mt.set_rtt(Some(Duration::from_millis(73)));
        stream_at(&mut mt, &config(1), t0);
        let tsent = send(
            89,
            &[(FRAME_VIDEO, true, video_body(true, 1, 4_000, 4)), (FRAME_VIDEO, false, video_body(false, 2, 4_000, 5))],
            1,
            0.001,
        );
        // Keyframe tail-only loss.
        let tk = Head::of(&tsent[0][0]).unwrap().k as usize;
        for d in &tsent[0][..tk - 1] {
            mt.datagram(d, ms(0));
        }
        assert!(mt.take_nacks(ms(19)).is_empty());
        assert_eq!(mt.take_nacks(ms(20)).len(), 1);
        let mut krtx = tsent[0][tk - 1].clone();
        krtx[1] |= FLAG_RTX;
        mt.datagram(&krtx, ms(93));
        assert_eq!(mt.counts.given_up, 0);
        assert_eq!(mt.counts.keyframes, 0);
        assert_eq!(given(&mut mt).len(), 1);
        // Last P-frame before still screen: tail-only loss with m >= 1.
        let hp = Head::of(&tsent[1][0]).unwrap();
        let pk = hp.k as usize;
        assert!(hp.m >= 1, "expected m >= 1 on WAN P-frame");
        for d in &tsent[1][..pk - 1] {
            mt.datagram(d, ms(100));
        }
        assert!(mt.take_nacks(ms(119)).is_empty());
        assert_eq!(mt.take_nacks(ms(120)).len(), 1);
        let mut prtx = tsent[1][pk - 1].clone();
        prtx[1] |= FLAG_RTX;
        mt.datagram(&prtx, ms(193));
        assert_eq!(mt.counts.given_up, 0);
        assert_eq!(mt.counts.keyframes, 0);
        assert_eq!(given(&mut mt).len(), 1);

        // 3. Normal RS 0-RTT recovery (m >= 1, 1 data shard lost, parity arrives at t=5 ms): 0 NACKs.
        let mut mrs = MediaIn::new(89, false);
        mrs.set_rtt(Some(Duration::from_millis(73)));
        stream_at(&mut mrs, &config(1), t0);
        for (i, d) in tsent[0].iter().enumerate() {
            if i != 1 && i < tk {
                mrs.datagram(d, ms(0));
            }
        }
        mrs.datagram(&tsent[0][tk], ms(5));
        assert!(mrs.take_nacks(ms(5)).is_empty());
        assert!(mrs.take_nacks(ms(25)).is_empty());
        assert_eq!(mrs.counts.nacks, 0, "0-RTT RS recovery must emit 0 NACKs");
        assert_eq!(given(&mut mrs).len(), 1);
    }

    #[test]
    fn wan_120fps_and_two_losses_within_one_rtt_recover() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);

        // 1. 120 fps (8 ms spacing) at 73 ms RTT: seq=2 loses shard 1 while seq=3..12 arrive during RTX flight.
        let mut m120 = MediaIn::new(91, false);
        m120.set_rtt(Some(Duration::from_millis(73)));
        stream_at(&mut m120, &config(1), t0);
        let frames: Vec<(u8, bool, Vec<u8>)> = (0..12)
            .map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i as u64, 4_000, i as u8)))
            .collect();
        let sent = send(91, &frames, 1, 0.0);
        for d in &sent[0] {
            m120.datagram(d, ms(0));
        }
        assert_eq!(given(&mut m120).len(), 1);
        for (i, d) in sent[1].iter().enumerate() {
            if i != 1 {
                m120.datagram(d, ms(8));
            }
        }
        assert_eq!(m120.take_nacks(ms(13)).len(), 1);
        for fi in 2..12usize {
            let at = ms((fi as u64) * 8);
            for d in &sent[fi] {
                m120.datagram(d, at);
            }
            m120.tick(at);
            assert_eq!(m120.counts.given_up, 0, "120 fps frame {fi} must stay alive during 73 ms RTX flight");
        }
        let mut rtx = sent[1][1].clone();
        rtx[1] |= FLAG_RTX;
        m120.datagram(&rtx, ms(86));
        assert_eq!(m120.counts.given_up, 0);
        assert_eq!(m120.counts.keyframes, 0);
        assert_eq!(given(&mut m120).len(), 11, "seq=2..12 must all deliver at 120 fps");

        // 2. Two losses within 1 RTT (fi=20 and fi=23, 3 frames apart) at 73 ms and 150 ms RTT.
        for rtt_ms in [73u64, 150u64] {
            let mut m2 = MediaIn::new(92, false);
            m2.set_rtt(Some(Duration::from_millis(rtt_ms)));
            stream_at(&mut m2, &config(1), t0);
            let f2: Vec<(u8, bool, Vec<u8>)> = (0..26)
                .map(|i| (FRAME_VIDEO, i == 0, video_body(i == 0, i as u64, 4_000, i as u8)))
                .collect();
            let s2 = send(92, &f2, 1, 0.0);
            for fi in 0..20usize {
                let at = ms((fi as u64) * 16);
                for d in &s2[fi] {
                    m2.datagram(d, at);
                }
                let _ = given(&mut m2);
            }
            let mut rtxs: Vec<(Instant, Vec<u8>)> = Vec::new();
            for fi in 20..26usize {
                let at = ms((fi as u64) * 16);
                for (si, d) in s2[fi].iter().enumerate() {
                    if (fi == 20 || fi == 23) && si == 1 {
                        continue;
                    }
                    m2.datagram(d, at);
                }
                m2.tick(at);
                for nack in m2.take_nacks(at + Duration::from_millis(5)) {
                    if let Some((_, seq, _, missing)) = nack_of(&nack) {
                        for si in missing {
                            let mut pkt = s2[seq as usize - 1][si as usize].clone();
                            pkt[1] |= FLAG_RTX;
                            rtxs.push((at + Duration::from_millis(5 + rtt_ms), pkt));
                        }
                    }
                }
                assert_eq!(m2.counts.given_up, 0, "rtt={rtt_ms}: must survive fi={fi}");
            }
            assert!(m2.nack_lookahead() > 2, "rtt={rtt_ms}: WAN nack_lookahead must exceed 2");
            assert_eq!(rtxs.len(), 2, "rtt={rtt_ms}: both fi=20 and fi=23 must NACK proactively");
            rtxs.sort_by_key(|(t, _)| *t);
            for (at, pkt) in rtxs {
                m2.datagram(&pkt, at);
                m2.tick(at);
            }
            assert_eq!(m2.counts.given_up, 0, "rtt={rtt_ms}: both losses must recover without give_up");
            assert_eq!(m2.counts.keyframes, 0, "rtt={rtt_ms}: must emit 0 keyframe requests");
            assert_eq!(given(&mut m2).len(), 6, "rtt={rtt_ms}: frames 20..25 must all deliver");
        }
    }

    #[test]
    fn mid_frame_rtt_transition_deadline_bijection() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);

        for (from_rtt, to_rtt) in [
            (Some(Duration::from_millis(180)), Some(Duration::from_millis(5))),
            (Some(Duration::from_millis(5)), Some(Duration::from_millis(180))),
            (Some(Duration::from_millis(180)), Some(Duration::from_millis(300))),
            (Some(Duration::from_millis(73)), None),
        ] {
            let mut media = MediaIn::new(93, false);
            media.set_rtt(from_rtt);
            stream_at(&mut media, &config(1), t0);
            let frames = send(
                93,
                &[
                    (FRAME_VIDEO, true, video_body(true, 1, 4_000, 1)),
                    (FRAME_VIDEO, false, video_body(false, 2, 4_000, 2)),
                    (FRAME_VIDEO, false, video_body(false, 3, 4_000, 3)),
                ],
                1,
                0.0,
            );
            for d in &frames[0] {
                media.datagram(d, ms(0));
            }
            let _ = given(&mut media);
            // seq=2 loses shard 1; NACK fires at t=5 ms; seq=3 arrives whole at t=20 ms.
            for (i, d) in frames[1].iter().enumerate() {
                if i != 1 {
                    media.datagram(d, ms(0));
                }
            }
            let _ = media.take_nacks(ms(5));
            for d in &frames[2] {
                media.datagram(d, ms(20));
            }
            let at = ms(40);
            media.tick(at);
            // Transition RTT mid-frame.
            media.set_rtt(to_rtt);
            media.tick(at);
            if media.counts.given_up == 0 {
                let dl = media.deadline().expect("active incomplete frame must have deadline after RTT transition");
                assert!(dl > at, "transition {from_rtt:?} -> {to_rtt:?}: deadline {dl:?} must be > now {at:?}");
                let before_gu = media.counts.given_up;
                media.tick(dl);
                assert!(media.counts.given_up > before_gu, "transition {from_rtt:?} -> {to_rtt:?}: tick(dl) must advance state");
            }
        }
    }
}
