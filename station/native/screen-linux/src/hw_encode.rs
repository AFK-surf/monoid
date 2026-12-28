// Runtime hardware video encoding backend for Linux (NVENC / VA-API H.264 & HEVC at up to 120 fps).
// Zero compile-time GPU library dependencies: probes `/dev/nvidia0` and `/dev/dri/renderD128..135`
// via `std::fs::metadata` (< 0.1 ms, zero subprocesses on CPU-only hosts), and streams NV12 frames
// through a resident `ffmpeg` subprocess with true 1-in-1-out FLV / Enhanced FLV (`-flush_packets 1 -f flv pipe:1`).

use crate::encode::{MAX_BITRATE, MIN_BITRATE};
use crate::hevc;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Upper bound on any single FLV tag or carry buffer (16 MiB).
pub const MAX_FLV_PACKET: usize = 16 * 1024 * 1024;
/// Shared global budget across all GPU backends and VA-API render nodes (strictly < 3 s status timeout).
const PROBE_GLOBAL_BUDGET: Duration = Duration::from_millis(2200);
const ENCODE_TIMEOUT: Duration = Duration::from_secs(5);
const BITRATE_RESTART_COOLDOWN: Duration = Duration::from_secs(4);
const CHANNEL_CAPACITY: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HwBackend {
    Nvenc,
    Vaapi { device: String },
}

impl HwBackend {
    pub fn as_str(&self) -> &'static str {
        match self {
            HwBackend::Nvenc => "nvenc",
            HwBackend::Vaapi { .. } => "vaapi",
        }
    }

    pub fn encoder_label(&self, codec: &str) -> &'static str {
        match (self, codec) {
            (HwBackend::Nvenc, "h265") => "NVENC H.265",
            (HwBackend::Nvenc, _) => "NVENC H.264",
            (HwBackend::Vaapi { .. }, "h265") => "VA-API H.265",
            (HwBackend::Vaapi { .. }, _) => "VA-API H.264",
        }
    }

    fn ffmpeg_codec_name(&self, codec: &str) -> &'static str {
        match (self, codec) {
            (HwBackend::Nvenc, "h265") => "hevc_nvenc",
            (HwBackend::Nvenc, _) => "h264_nvenc",
            (HwBackend::Vaapi { .. }, "h265") => "hevc_vaapi",
            (HwBackend::Vaapi { .. }, _) => "h264_vaapi",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HwCaps {
    pub h264_backend: Option<HwBackend>,
    pub h265_backend: Option<HwBackend>,
}

impl HwCaps {
    pub fn none() -> Self {
        Self::default()
    }

    /// Advertised codecs in preference order. `h265` is included only when HW HEVC probe succeeded.
    pub fn codecs(&self) -> Vec<&'static str> {
        if self.h265_backend.is_some() {
            vec!["h265", "h264", "jpeg"]
        } else {
            vec!["h264", "jpeg"]
        }
    }

    pub fn hw_encoder_name(&self) -> Option<&'static str> {
        self.h265_backend
            .as_ref()
            .or(self.h264_backend.as_ref())
            .map(HwBackend::as_str)
    }

    pub fn backend_for(&self, codec: &str) -> Option<&HwBackend> {
        match codec {
            "h265" => self.h265_backend.as_ref(),
            "h264" => self.h264_backend.as_ref(),
            _ => None,
        }
    }

    #[allow(dead_code)]
    pub fn supports(&self, codec: &str) -> bool {
        self.backend_for(codec).is_some()
    }

    pub fn disable(&mut self, codec: &str) {
        match codec {
            "h265" => self.h265_backend = None,
            "h264" => self.h264_backend = None,
            _ => {}
        }
    }
}

/// Find `ffmpeg` on `PATH` using pure filesystem metadata checks (no subprocesses).
pub fn find_ffmpeg() -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join("ffmpeg");
        if let Ok(meta) = std::fs::metadata(&candidate) {
            if meta.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_vaapi_render_nodes() -> Vec<String> {
    let mut nodes = Vec::new();
    for idx in 128..=135 {
        let path = format!("/dev/dri/renderD{idx}");
        if std::fs::metadata(&path).is_ok() {
            nodes.push(path);
        }
    }
    nodes
}

fn has_nvidia_device() -> bool {
    std::fs::metadata("/dev/nvidia0").is_ok()
}

/// Target stdin pipe capacity (4 MiB) so a full 1080p NV12 frame (3.11 MB) fits in 1-2 writes.
#[cfg(target_os = "linux")]
const TARGET_PIPE_SZ: usize = 4 * 1024 * 1024;
#[cfg(target_os = "linux")]
const FALLBACK_PIPE_SZ: usize = 1024 * 1024;

/// Configure the ffmpeg stdin pipe once at spawn: enable `O_NONBLOCK` (avoiding per-frame `fcntl`)
/// and on Linux enlarge the kernel pipe buffer up to `min(pipe-max-size, 4 MiB)` with graceful
/// fallback on `EPERM`.
#[cfg(unix)]
fn configure_stdin_pipe(fd: libc::c_int) -> Result<(), String> {
    // SAFETY: `fd` is an open pipe file descriptor owned by `FfmpegProcess`.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(format!("fcntl(F_GETFL) failed: {}", std::io::Error::last_os_error()));
    }
    if (flags & libc::O_NONBLOCK) == 0 {
        // SAFETY: setting `O_NONBLOCK` on an open pipe fd.
        if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(format!("fcntl(F_SETFL) failed: {}", std::io::Error::last_os_error()));
        }
    }

    #[cfg(target_os = "linux")]
    {
        let pipe_max = std::fs::read_to_string("/proc/sys/fs/pipe-max-size")
            .ok()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(FALLBACK_PIPE_SZ);
        let desired = pipe_max.min(TARGET_PIPE_SZ).max(65536);
        // SAFETY: `F_SETPIPE_SZ` on a valid pipe fd; failure is non-fatal (keeps default pipe size).
        if unsafe { libc::fcntl(fd, libc::F_SETPIPE_SZ, desired as libc::c_int) } < 0
            && desired > FALLBACK_PIPE_SZ
        {
            let _ = unsafe { libc::fcntl(fd, libc::F_SETPIPE_SZ, FALLBACK_PIPE_SZ as libc::c_int) };
        }
    }

    Ok(())
}

/// Write `data` to `stdin` (already configured `O_NONBLOCK` at spawn) with a strict wall-clock
/// `deadline` using `poll(POLLOUT)` on Unix so a stalled `ffmpeg` child can never block past timeout.
#[cfg(unix)]
fn write_all_with_deadline<W: std::os::unix::io::AsRawFd>(
    stdin: &mut W,
    data: &[u8],
    deadline: Instant,
) -> Result<(), String> {
    let fd = stdin.as_raw_fd();

    let mut written = 0usize;
    while written < data.len() {
        if Instant::now() >= deadline {
            return Err("hw encoder stdin write timed out".to_string());
        }
        let slice = &data[written..];
        // SAFETY: `slice.as_ptr()` is valid for `slice.len()` bytes and `fd` is an open pipe.
        let n = unsafe { libc::write(fd, slice.as_ptr().cast::<libc::c_void>(), slice.len()) };
        if n > 0 {
            written += n as usize;
            continue;
        }
        if n == 0 {
            return Err("hw encoder stdin closed during write".to_string());
        }
        let err = std::io::Error::last_os_error();
        let errno = err.raw_os_error().unwrap_or(0);
        if errno == libc::EINTR {
            continue;
        }
        if errno == libc::EPIPE {
            return Err("hw encoder stdin broken pipe".to_string());
        }
        if errno != libc::EAGAIN && errno != libc::EWOULDBLOCK {
            return Err(format!("hw encoder stdin write failed: {err}"));
        }

        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return Err("hw encoder stdin write timed out".to_string());
        }
        let timeout_ms = rem.as_millis().clamp(1, i32::MAX as u128) as libc::c_int;
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLOUT,
            revents: 0,
        };
        // SAFETY: `pfd` is a valid stack-allocated `pollfd` array of length 1.
        let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if rc == 0 {
            return Err("hw encoder stdin write timed out".to_string());
        }
        if rc < 0 {
            let perr = std::io::Error::last_os_error();
            if perr.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Err(format!("hw encoder stdin poll failed: {perr}"));
        }
        if (pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
            return Err("hw encoder stdin pipe closed".to_string());
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn write_all_with_deadline(
    stdin: &mut ChildStdin,
    data: &[u8],
    _deadline: Instant,
) -> Result<(), String> {
    use std::io::Write;
    stdin
        .write_all(data)
        .and_then(|_| stdin.flush())
        .map_err(|e| format!("hw encoder stdin write failed: {e}"))
}

fn candidate_probe_deadline(
    now: Instant,
    global_deadline: Instant,
    index: usize,
    total: usize,
) -> Instant {
    let remaining = global_deadline.saturating_duration_since(now);
    let left = total.saturating_sub(index).max(1) as u32;
    let per_cap = remaining / left;
    (now + per_cap).min(global_deadline)
}

/// Probe hardware encoding capabilities.
/// On CPU-only hosts (no `/dev/nvidia0` and no `/dev/dri/renderD128..135`), returns `HwCaps::none()`
/// in < 0.1 ms with zero subprocesses.
/// When GPU devices are present, probes `h265` and `h264` in parallel using production streaming
/// FLV arguments with `stdin` kept open, sharing a single 2.2 s global deadline across all backends
/// and `/dev/dri/renderD128..135` nodes.
pub fn probe_hw_caps() -> HwCaps {
    let override_val = std::env::var("STILLFAIL_LINUX_HW_ENCODER").unwrap_or_default();
    let trimmed = override_val.trim();
    if trimmed.eq_ignore_ascii_case("none") {
        return HwCaps::none();
    }

    let forced_nvenc = trimmed.eq_ignore_ascii_case("nvenc");
    let forced_vaapi = trimmed.eq_ignore_ascii_case("vaapi");

    let try_nvenc = forced_nvenc || (!forced_vaapi && has_nvidia_device());
    let vaapi_nodes = if forced_vaapi {
        let found = find_vaapi_render_nodes();
        if found.is_empty() {
            vec!["/dev/dri/renderD128".to_string()]
        } else {
            found
        }
    } else if !forced_nvenc {
        find_vaapi_render_nodes()
    } else {
        Vec::new()
    };

    let mut candidates = Vec::new();
    if try_nvenc {
        candidates.push(HwBackend::Nvenc);
    }
    for device in vaapi_nodes {
        candidates.push(HwBackend::Vaapi { device });
    }
    if candidates.is_empty() {
        return HwCaps::none();
    }

    let Some(ffmpeg) = find_ffmpeg() else {
        return HwCaps::none();
    };

    let global_deadline = Instant::now() + PROBE_GLOBAL_BUDGET;
    probe_candidates_with(
        &candidates,
        global_deadline,
        Instant::now,
        |backend, want_h265, want_h264, cand_deadline| {
            probe_backend_parallel(&ffmpeg, backend, want_h265, want_h264, cand_deadline)
        },
    )
}

fn probe_candidates_with<N, F>(
    candidates: &[HwBackend],
    global_deadline: Instant,
    mut now_fn: N,
    mut probe_fn: F,
) -> HwCaps
where
    N: FnMut() -> Instant,
    F: FnMut(&HwBackend, bool, bool, Instant) -> (bool, bool),
{
    let mut caps = HwCaps::none();
    let total = candidates.len();
    for (i, backend) in candidates.iter().enumerate() {
        let want_h265 = caps.h265_backend.is_none();
        let want_h264 = caps.h264_backend.is_none();
        if !want_h265 && !want_h264 {
            break;
        }
        let now = now_fn();
        if now >= global_deadline {
            break;
        }
        let cand_deadline = candidate_probe_deadline(now, global_deadline, i, total);
        let (h265_ok, h264_ok) = probe_fn(backend, want_h265, want_h264, cand_deadline);
        if want_h265 && h265_ok {
            caps.h265_backend = Some(backend.clone());
        }
        if want_h264 && h264_ok {
            caps.h264_backend = Some(backend.clone());
        }
    }
    caps
}

fn probe_backend_parallel(
    ffmpeg: &Path,
    backend: &HwBackend,
    want_h265: bool,
    want_h264: bool,
    deadline: Instant,
) -> (bool, bool) {
    match (want_h265, want_h264) {
        (true, true) => thread::scope(|s| {
            let t_hevc = s.spawn(|| probe_single_frame(ffmpeg, backend, "h265", deadline));
            let t_h264 = s.spawn(|| probe_single_frame(ffmpeg, backend, "h264", deadline));
            let h265 = t_hevc.join().unwrap_or(false);
            let h264 = t_h264.join().unwrap_or(false);
            (h265, h264)
        }),
        (true, false) => (probe_single_frame(ffmpeg, backend, "h265", deadline), false),
        (false, true) => (false, probe_single_frame(ffmpeg, backend, "h264", deadline)),
        (false, false) => (false, false),
    }
}

/// Run a bounded 160x96 open-stdin streaming probe using production `build_hw_ffmpeg_args`
/// (without `-frames:v 1` and keeping `stdin` open so EOF cannot mask buffering stalls).
/// Succeeds iff `FlvStreamParser` receives both valid `CodecPrivate` (`avcC`/`hvcC`) and the first
/// encoded keyframe AU before `deadline`. Dropping `FfmpegProcess` kills and reaps the exact PID.
fn probe_single_frame(
    ffmpeg: &Path,
    backend: &HwBackend,
    codec: &str,
    deadline: Instant,
) -> bool {
    const W: u32 = 160;
    const H: u32 = 96;
    if Instant::now() >= deadline {
        return false;
    }

    let args = build_hw_ffmpeg_args(backend, codec, W, H, 1_000_000, 30);
    let Ok(mut proc) = FfmpegProcess::spawn(ffmpeg, &args) else {
        return false;
    };
    let frame = vec![0u8; (W as usize) * (H as usize) * 3 / 2];
    let Some(stdin) = proc.stdin.as_mut() else {
        return false;
    };
    // Keep `stdin` open after writing the first frame so we verify genuine zero-wait streaming.
    if write_all_with_deadline(stdin, &frame, deadline).is_err() {
        return false;
    }

    let mut saw_cfg = false;
    let mut saw_key = false;
    let Some(rx) = proc.rx.as_ref() else {
        return false;
    };
    while !(saw_cfg && saw_key) {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return false;
        }
        match rx.recv_timeout(rem) {
            Ok(Ok(FlvEvent::CodecPrivate(cfg))) => {
                let min_len = if codec == "h265" { 23 } else { 7 };
                if cfg.len() >= min_len && cfg[0] == 1 {
                    saw_cfg = true;
                } else {
                    return false;
                }
            }
            Ok(Ok(FlvEvent::Frame(f))) => {
                if f.key && !f.data.is_empty() {
                    saw_key = true;
                }
            }
            Ok(Err(_)) | Err(_) => return false,
        }
    }
    true
}

/// Decoded video frame emitted from FLV / Enhanced FLV video tags.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlvFrame {
    pub key: bool,
    pub data: Vec<u8>,
}

/// Events yielded by `FlvStreamParser`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FlvEvent {
    CodecPrivate(Vec<u8>),
    Frame(FlvFrame),
}

/// Bounded, zero-unsafe streaming FLV & Enhanced FLV parser for `ffmpeg -flush_packets 1 -f flv pipe:1`.
/// Supports standard FLV H.264 (`codecId=7`) and Enhanced FLV HEVC (`IsExHeader=1`, FourCC `"hvc1"`),
/// strictly validating header magic, `DataOffset`, `PreviousTagSize`, `avcC`/`hvcC` minimum lengths,
/// and 4-byte length-prefixed NALU boundaries.
#[derive(Default)]
pub struct FlvStreamParser {
    buf: Vec<u8>,
    offset: usize,
    header_done: bool,
    codec_private: Option<Vec<u8>>,
}

impl FlvStreamParser {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub fn codec_private(&self) -> Option<&[u8]> {
        self.codec_private.as_deref()
    }

    /// Feed incoming bytes from the FLV stream and drain all complete events available.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<FlvEvent>, String> {
        if !chunk.is_empty() {
            let live = self.buf.len().saturating_sub(self.offset);
            if live.saturating_add(chunk.len()) > MAX_FLV_PACKET {
                return Err(format!(
                    "flv carry buffer exceeds {MAX_FLV_PACKET} byte limit"
                ));
            }
            self.buf.extend_from_slice(chunk);
        }

        let mut events = Vec::new();
        if !self.header_done {
            let avail = &self.buf[self.offset..];
            if avail.len() < 9 {
                return Ok(events);
            }
            if &avail[0..3] != b"FLV" {
                return Err("invalid FLV magic".to_string());
            }
            if avail[3] != 1 {
                return Err(format!("unsupported FLV version {}", avail[3]));
            }
            let data_offset = u32::from_be_bytes([avail[5], avail[6], avail[7], avail[8]]) as usize;
            if !(9..=1024).contains(&data_offset) {
                return Err(format!("invalid FLV DataOffset {data_offset}"));
            }
            if avail.len() < data_offset + 4 {
                return Ok(events);
            }
            let prev0 = u32::from_be_bytes([
                avail[data_offset],
                avail[data_offset + 1],
                avail[data_offset + 2],
                avail[data_offset + 3],
            ]);
            if prev0 != 0 {
                return Err(format!("invalid FLV PreviousTagSize0 {prev0}"));
            }
            self.offset += data_offset + 4;
            self.header_done = true;
        }

        loop {
            let avail = &self.buf[self.offset..];
            if avail.len() < 11 {
                break;
            }
            let tag_type = avail[0] & 0x1f;
            let data_len =
                ((avail[1] as usize) << 16) | ((avail[2] as usize) << 8) | (avail[3] as usize);
            if data_len > MAX_FLV_PACKET {
                return Err(format!(
                    "flv tag size {data_len} exceeds {MAX_FLV_PACKET} byte limit"
                ));
            }
            let tag_total = 11 + data_len + 4;
            if avail.len() < tag_total {
                break;
            }
            let prev_tag_size = u32::from_be_bytes([
                avail[11 + data_len],
                avail[11 + data_len + 1],
                avail[11 + data_len + 2],
                avail[11 + data_len + 3],
            ]) as usize;
            if prev_tag_size != 11 + data_len {
                return Err(format!(
                    "flv PreviousTagSize mismatch: got {prev_tag_size}, expected {}",
                    11 + data_len
                ));
            }
            let payload = &avail[11..11 + data_len];
            if tag_type == 9 {
                if let Some(ev) = parse_video_tag(payload)? {
                    if let FlvEvent::CodecPrivate(ref cfg) = ev {
                        self.codec_private = Some(cfg.clone());
                    }
                    events.push(ev);
                }
            }
            self.offset += tag_total;
        }

        self.compact();
        Ok(events)
    }

    fn compact(&mut self) {
        if self.offset == 0 {
            return;
        }
        if self.offset >= self.buf.len() {
            self.buf.clear();
            self.offset = 0;
        } else if self.offset >= 4096 || self.offset * 2 >= self.buf.len() {
            self.buf.drain(..self.offset);
            self.offset = 0;
        }
    }
}

fn parse_video_tag(payload: &[u8]) -> Result<Option<FlvEvent>, String> {
    let Some(&b0) = payload.first() else {
        return Ok(None);
    };
    let is_ex_header = (b0 & 0x80) != 0;
    if is_ex_header {
        // Enhanced FLV: bit 7 = IsExHeader(1), bits 6..4 = FrameType, bits 3..0 = PacketType.
        let frame_type = (b0 >> 4) & 0x07;
        let packet_type = b0 & 0x0f;
        if frame_type == 5 || matches!(packet_type, 2 | 4 | 5) {
            return Ok(None);
        }
        if payload.len() < 5 {
            return Err("truncated Enhanced FLV video tag".to_string());
        }
        let fourcc = &payload[1..5];
        if fourcc != b"hvc1" {
            return Ok(None);
        }
        match packet_type {
            0 => {
                let hvcc = &payload[5..];
                if hvcc.len() < 23 || hvcc[0] != 1 {
                    return Err(format!("invalid hvcC length {}", hvcc.len()));
                }
                Ok(Some(FlvEvent::CodecPrivate(hvcc.to_vec())))
            }
            1 => {
                // PacketTypeCodedFrames: 3-byte SI24 composition time offset precedes HVCC NALUs.
                if payload.len() < 8 {
                    return Err("truncated Enhanced FLV CodedFrames tag".to_string());
                }
                let nalus = &payload[8..];
                if !hevc::validate_length_prefixed_nalus(nalus) {
                    return Err("invalid HVCC NALU boundaries in Enhanced FLV CodedFrames".to_string());
                }
                Ok(Some(FlvEvent::Frame(FlvFrame {
                    key: frame_type == 1,
                    data: nalus.to_vec(),
                })))
            }
            3 => {
                // PacketTypeCodedFramesX: no composition time offset; HVCC NALUs start at byte 5.
                let nalus = &payload[5..];
                if !hevc::validate_length_prefixed_nalus(nalus) {
                    return Err("invalid HVCC NALU boundaries in Enhanced FLV CodedFramesX".to_string());
                }
                Ok(Some(FlvEvent::Frame(FlvFrame {
                    key: frame_type == 1,
                    data: nalus.to_vec(),
                })))
            }
            _ => Ok(None),
        }
    } else {
        // Standard FLV: bits 7..4 = FrameType, bits 3..0 = CodecID.
        let frame_type = (b0 >> 4) & 0x0f;
        let codec_id = b0 & 0x0f;
        if frame_type == 5 || codec_id != 7 {
            return Ok(None);
        }
        if payload.len() < 5 {
            return Err("truncated FLV AVC video tag".to_string());
        }
        let avc_type = payload[1];
        match avc_type {
            0 => {
                let avcc = &payload[5..];
                if avcc.len() < 7 || avcc[0] != 1 {
                    return Err(format!("invalid avcC length {}", avcc.len()));
                }
                Ok(Some(FlvEvent::CodecPrivate(avcc.to_vec())))
            }
            1 => {
                let nalus = &payload[5..];
                if !hevc::validate_length_prefixed_nalus(nalus) {
                    return Err("invalid AVCC NALU boundaries in FLV video tag".to_string());
                }
                Ok(Some(FlvEvent::Frame(FlvFrame {
                    key: frame_type == 1,
                    data: nalus.to_vec(),
                })))
            }
            _ => Ok(None),
        }
    }
}

/// Bitrate hot-restart policy: restart on >= 35% drop or >= 80% raise after cooldown.
pub fn should_restart_for_bitrate(current: u32, target: u32, elapsed: Duration) -> bool {
    if elapsed < BITRATE_RESTART_COOLDOWN || target == current || current == 0 {
        return false;
    }
    let cur = current as u64;
    let tgt = target as u64;
    tgt * 100 <= cur * 65 || tgt * 100 >= cur * 180
}

struct FfmpegProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Option<Receiver<Result<FlvEvent, String>>>,
    reader: Option<JoinHandle<()>>,
}

impl FfmpegProcess {
    fn spawn(ffmpeg: &Path, args: &[String]) -> Result<Self, String> {
        let mut child = Command::new(ffmpeg)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("ffmpeg spawn failed: {e}"))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "ffmpeg stdin unavailable".to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            if let Err(e) = configure_stdin_pipe(stdin.as_raw_fd()) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        }
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| "ffmpeg stdout unavailable".to_string())?;

        let (tx, rx) = mpsc::sync_channel(CHANNEL_CAPACITY);
        let reader = thread::spawn(move || {
            let mut parser = FlvStreamParser::new();
            let mut buf = [0u8; 32 * 1024];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => match parser.push(&buf[..n]) {
                        Ok(events) => {
                            for ev in events {
                                if tx.send(Ok(ev)).is_err() {
                                    return;
                                }
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e));
                            return;
                        }
                    },
                    Err(e) => {
                        let _ = tx.send(Err(format!("ffmpeg stdout read: {e}")));
                        return;
                    }
                }
            }
        });

        Ok(Self {
            child,
            stdin: Some(stdin),
            rx: Some(rx),
            reader: Some(reader),
        })
    }
}

impl Drop for FfmpegProcess {
    fn drop(&mut self) {
        // Close stdin and drop bounded receiver first so reader thread cannot block on send,
        // then kill and reap exact child PID, then join reader thread.
        self.stdin.take();
        self.rx.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(handle) = self.reader.take() {
            let _ = handle.join();
        }
    }
}

fn build_hw_ffmpeg_args(
    backend: &HwBackend,
    codec: &str,
    width: u32,
    height: u32,
    bitrate: u32,
    fps: u32,
) -> Vec<String> {
    let size = format!("{width}x{height}");
    let fps_s = fps.clamp(1, 120).to_string();
    let bps_s = bitrate.to_string();
    let bufsize_s = (bitrate / 2).max(MIN_BITRATE).to_string();
    let enc_name = backend.ffmpeg_codec_name(codec);

    let mut args = vec!["-hide_banner".to_string(), "-loglevel".to_string(), "error".to_string()];
    if let HwBackend::Vaapi { device } = backend {
        args.extend(["-vaapi_device".to_string(), device.clone()]);
    }
    // `-probesize 32 -analyzeduration 0` before `-f rawvideo` prevents FFmpeg from stalling
    // on the first frame at high resolutions/framerates (e.g. 1080p@120).
    args.extend([
        "-probesize".to_string(),
        "32".to_string(),
        "-analyzeduration".to_string(),
        "0".to_string(),
        "-f".to_string(),
        "rawvideo".to_string(),
        "-pix_fmt".to_string(),
        "nv12".to_string(),
        "-s".to_string(),
        size,
        "-r".to_string(),
        fps_s,
        "-threads".to_string(),
        "1".to_string(),
        "-i".to_string(),
        "pipe:0".to_string(),
    ]);

    match backend {
        HwBackend::Nvenc => {
            args.extend([
                "-c:v".to_string(),
                enc_name.to_string(),
                "-preset".to_string(),
                "p1".to_string(),
                "-tune".to_string(),
                "ull".to_string(),
                "-rc".to_string(),
                "cbr".to_string(),
                "-zerolatency".to_string(),
                "1".to_string(),
                "-delay".to_string(),
                "0".to_string(),
                "-forced-idr".to_string(),
                "1".to_string(),
                "-g".to_string(),
                "999999".to_string(),
                "-bf".to_string(),
                "0".to_string(),
            ]);
        }
        HwBackend::Vaapi { .. } => {
            args.extend([
                "-vf".to_string(),
                "format=nv12,hwupload".to_string(),
                "-c:v".to_string(),
                enc_name.to_string(),
                "-rc_mode".to_string(),
                "CBR".to_string(),
                "-async_depth".to_string(),
                "1".to_string(),
                "-g".to_string(),
                "999999".to_string(),
                "-bf".to_string(),
                "0".to_string(),
            ]);
        }
    }

    args.extend([
        "-b:v".to_string(),
        bps_s.clone(),
        "-maxrate".to_string(),
        bps_s,
        "-bufsize".to_string(),
        bufsize_s,
        "-color_range".to_string(),
        "tv".to_string(),
        "-colorspace".to_string(),
        "bt709".to_string(),
        "-color_primaries".to_string(),
        "bt709".to_string(),
        "-color_trc".to_string(),
        "bt709".to_string(),
        "-flush_packets".to_string(),
        "1".to_string(),
        "-f".to_string(),
        "flv".to_string(),
        "pipe:1".to_string(),
    ]);
    args
}

/// Resident hardware video encoder (NVENC or VA-API) streaming NV12 -> FLV / Enhanced FLV (1-in-1-out).
pub struct HwEncoder {
    ffmpeg: PathBuf,
    backend: HwBackend,
    codec: String,
    width: u32,
    height: u32,
    fps: u32,
    bitrate: u32,
    pending_bitrate: u32,
    last_restart: Instant,
    frames_encoded: u64,
    codec_private: Option<Vec<u8>>,
    process: Option<FfmpegProcess>,
}

impl HwEncoder {
    pub fn new(
        backend: HwBackend,
        codec: &str,
        width: u32,
        height: u32,
        bitrate: u32,
        fps: u32,
    ) -> Result<Self, String> {
        let ffmpeg = find_ffmpeg().ok_or_else(|| "ffmpeg not found in PATH".to_string())?;
        let bps = bitrate.clamp(MIN_BITRATE, MAX_BITRATE);
        let fps = fps.clamp(1, 120);
        let mut enc = Self {
            ffmpeg,
            backend,
            codec: codec.to_string(),
            width,
            height,
            fps,
            bitrate: bps,
            pending_bitrate: bps,
            last_restart: Instant::now(),
            frames_encoded: 0,
            codec_private: None,
            process: None,
        };
        enc.spawn_process()?;
        Ok(enc)
    }

    pub fn encoder_label(&self) -> &'static str {
        self.backend.encoder_label(&self.codec)
    }

    pub fn codec_private(&self) -> Option<&[u8]> {
        self.codec_private.as_deref()
    }

    pub fn set_bitrate(&mut self, bps: u32) {
        self.pending_bitrate = bps.clamp(MIN_BITRATE, MAX_BITRATE);
    }

    fn spawn_process(&mut self) -> Result<(), String> {
        // Drop any existing process first so the old child is killed and reaped cleanly.
        self.process = None;
        self.codec_private = None;
        let args = build_hw_ffmpeg_args(
            &self.backend,
            &self.codec,
            self.width,
            self.height,
            self.bitrate,
            self.fps,
        );
        self.process = Some(FfmpegProcess::spawn(&self.ffmpeg, &args)?);
        self.last_restart = Instant::now();
        Ok(())
    }

    /// Encode one NV12 frame (strict 1-in-1-out over FLV / Enhanced FLV with bounded write+read deadline).
    /// Returns `(frame, config_changed)`.
    pub fn encode_nv12(
        &mut self,
        nv12: &[u8],
        force_key: bool,
    ) -> Result<(FlvFrame, bool), String> {
        let expected = (self.width as usize) * (self.height as usize) * 3 / 2;
        if nv12.len() != expected {
            return Err(format!(
                "nv12 buffer length mismatch: got {}, expected {expected}",
                nv12.len()
            ));
        }

        let need_bitrate_restart = should_restart_for_bitrate(
            self.bitrate,
            self.pending_bitrate,
            self.last_restart.elapsed(),
        );
        if (force_key && self.frames_encoded > 0) || need_bitrate_restart || self.process.is_none()
        {
            if need_bitrate_restart {
                self.bitrate = self.pending_bitrate;
            }
            self.spawn_process()?;
        }

        let deadline = Instant::now() + ENCODE_TIMEOUT;
        let proc = self
            .process
            .as_mut()
            .ok_or_else(|| "hw encoder process not running".to_string())?;
        let stdin = proc
            .stdin
            .as_mut()
            .ok_or_else(|| "hw encoder stdin closed".to_string())?;
        if let Err(e) = write_all_with_deadline(stdin, nv12, deadline) {
            self.process = None;
            return Err(e);
        }

        let mut config_changed = false;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.process = None;
                return Err("hw encoder timed out waiting for frame".to_string());
            }
            let rx = proc
                .rx
                .as_ref()
                .ok_or_else(|| "hw encoder receiver closed".to_string())?;
            match rx.recv_timeout(remaining) {
                Ok(Ok(FlvEvent::CodecPrivate(cfg))) => {
                    if self.codec_private.as_deref() != Some(cfg.as_slice()) {
                        self.codec_private = Some(cfg);
                        config_changed = true;
                    }
                }
                Ok(Ok(FlvEvent::Frame(frame))) => {
                    self.frames_encoded += 1;
                    return Ok((frame, config_changed));
                }
                Ok(Err(e)) => {
                    self.process = None;
                    return Err(e);
                }
                Err(_) => {
                    self.process = None;
                    return Err("hw encoder exited or timed out".to_string());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::bgra_to_nv12;

    fn flv_header() -> Vec<u8> {
        vec![b'F', b'L', b'V', 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]
    }

    fn flv_tag(tag_type: u8, payload: &[u8]) -> Vec<u8> {
        let len = payload.len();
        let mut out = Vec::with_capacity(11 + len + 4);
        out.push(tag_type);
        out.push(((len >> 16) & 0xff) as u8);
        out.push(((len >> 8) & 0xff) as u8);
        out.push((len & 0xff) as u8);
        out.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0]);
        out.extend_from_slice(payload);
        out.extend_from_slice(&((11 + len) as u32).to_be_bytes());
        out
    }

    /// Enhanced FLV HEVC muxing was introduced in FFmpeg 6.1.
    fn ffmpeg_supports_enhanced_flv_hevc(ffmpeg: &Path) -> bool {
        let Ok(out) = Command::new(ffmpeg).arg("-version").output() else {
            return false;
        };
        let first_line = String::from_utf8_lossy(&out.stdout);
        let Some(ver) = first_line
            .lines()
            .next()
            .and_then(|l| l.strip_prefix("ffmpeg version "))
        else {
            return false;
        };
        let ver_token = ver.split_whitespace().next().unwrap_or("");
        let mut parts = ver_token.split(|c: char| !c.is_ascii_digit());
        let major: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let minor: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        major > 6 || (major == 6 && minor >= 1)
    }

    #[test]
    fn build_hw_args_include_low_latency_flags() {
        let nv = build_hw_ffmpeg_args(&HwBackend::Nvenc, "h265", 1920, 1080, 6_000_000, 120);
        let raw_idx = nv.iter().position(|a| a == "rawvideo").unwrap();
        let probe_idx = nv.iter().position(|a| a == "-probesize").unwrap();
        let analyze_idx = nv.iter().position(|a| a == "-analyzeduration").unwrap();
        let threads_idx = nv.iter().position(|a| a == "-threads").unwrap();
        let input_idx = nv.iter().position(|a| a == "-i").unwrap();
        assert!(probe_idx < raw_idx && analyze_idx < raw_idx);
        assert!(threads_idx < input_idx && nv[threads_idx + 1] == "1");
        assert!(nv.windows(2).any(|w| w == ["-delay", "0"]));
        assert!(nv.windows(2).any(|w| w == ["-f", "flv"]));

        let va = build_hw_ffmpeg_args(
            &HwBackend::Vaapi {
                device: "/dev/dri/renderD128".to_string(),
            },
            "h264",
            1920,
            1080,
            6_000_000,
            120,
        );
        assert!(va.windows(2).any(|w| w == ["-async_depth", "1"]));
        assert!(va.windows(2).any(|w| w == ["-probesize", "32"]));
    }

    #[test]
    fn cpu_only_probe_is_sub_millisecond_and_returns_none() {
        let has_gpu = has_nvidia_device() || !find_vaapi_render_nodes().is_empty();
        if !has_gpu {
            let t0 = Instant::now();
            let caps = probe_hw_caps();
            let elapsed = t0.elapsed();
            assert_eq!(caps, HwCaps::none());
            assert_eq!(caps.codecs(), vec!["h264", "jpeg"]);
            assert_eq!(caps.hw_encoder_name(), None);
            assert!(
                elapsed < Duration::from_millis(5),
                "CPU-only probe took {:?}",
                elapsed
            );
        }
    }

    #[test]
    fn hw_caps_codecs_advertises_h265_only_when_hw_hevc_available() {
        let cpu = HwCaps::none();
        assert_eq!(cpu.codecs(), vec!["h264", "jpeg"]);
        assert_eq!(cpu.hw_encoder_name(), None);

        let mut h264_only = HwCaps {
            h264_backend: Some(HwBackend::Vaapi {
                device: "/dev/dri/renderD128".to_string(),
            }),
            h265_backend: None,
        };
        assert_eq!(h264_only.codecs(), vec!["h264", "jpeg"]);
        assert_eq!(h264_only.hw_encoder_name(), Some("vaapi"));
        assert!(h264_only.supports("h264"));
        assert!(!h264_only.supports("h265"));
        h264_only.disable("h264");
        assert!(!h264_only.supports("h264"));
        assert_eq!(h264_only.hw_encoder_name(), None);

        let nvenc_full = HwCaps {
            h264_backend: Some(HwBackend::Nvenc),
            h265_backend: Some(HwBackend::Nvenc),
        };
        assert_eq!(nvenc_full.codecs(), vec!["h265", "h264", "jpeg"]);
        assert_eq!(nvenc_full.hw_encoder_name(), Some("nvenc"));
    }

    #[test]
    fn probe_candidates_accumulates_independent_h264_and_h265_backends() {
        use std::cell::Cell;

        let va0 = HwBackend::Vaapi {
            device: "/dev/dri/renderD128".to_string(),
        };
        let va1 = HwBackend::Vaapi {
            device: "/dev/dri/renderD129".to_string(),
        };
        let candidates = [va0.clone(), va1.clone()];
        let base = Instant::now();
        let global_deadline = base + Duration::from_secs(2);

        // (a) Candidate 0 only supports H.264; candidate 1 is probed only for HEVC and kept separately.
        let mut calls = Vec::new();
        let caps = probe_candidates_with(
            &candidates,
            global_deadline,
            || base,
            |b, want_h265, want_h264, _dl| {
                calls.push((b.clone(), want_h265, want_h264));
                if b == &va0 {
                    (false, true)
                } else {
                    (true, false)
                }
            },
        );
        assert_eq!(caps.h264_backend.as_ref(), Some(&va0));
        assert_eq!(caps.h265_backend.as_ref(), Some(&va1));
        assert_eq!(
            calls,
            vec![(va0.clone(), true, true), (va1.clone(), true, false)]
        );

        // (b) Candidate 0 supports both: stops immediately without probing candidate 1.
        let mut calls2 = Vec::new();
        let caps2 = probe_candidates_with(
            &candidates,
            global_deadline,
            || base,
            |b, want_h265, want_h264, _dl| {
                calls2.push((b.clone(), want_h265, want_h264));
                (true, true)
            },
        );
        assert_eq!(caps2.h264_backend.as_ref(), Some(&va0));
        assert_eq!(caps2.h265_backend.as_ref(), Some(&va0));
        assert_eq!(calls2.len(), 1);

        // (c) Budget exhausted after candidate 0: returns partial capabilities without probing candidate 1.
        let clock = Cell::new(base);
        let mut calls3 = Vec::new();
        let caps3 = probe_candidates_with(
            &candidates,
            global_deadline,
            || clock.get(),
            |b, want_h265, want_h264, _dl| {
                calls3.push((b.clone(), want_h265, want_h264));
                clock.set(global_deadline + Duration::from_millis(1));
                (false, true)
            },
        );
        assert_eq!(caps3.h264_backend.as_ref(), Some(&va0));
        assert_eq!(caps3.h265_backend, None);
        assert_eq!(calls3.len(), 1);

        // (d) Already expired budget at start: performs zero probes and returns HwCaps::none().
        let expired_clock = Cell::new(global_deadline);
        let mut calls4 = Vec::new();
        let caps4 = probe_candidates_with(
            &candidates,
            global_deadline,
            || expired_clock.get(),
            |b, want_h265, want_h264, _dl| {
                calls4.push((b.clone(), want_h265, want_h264));
                (true, true)
            },
        );
        assert_eq!(caps4, HwCaps::none());
        assert!(calls4.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn configure_stdin_pipe_enables_nonblock_and_keeps_pipe_usable() {
        use std::io::{Read, Write};
        use std::os::unix::io::{AsRawFd, FromRawFd};

        let mut fds = [0i32; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let mut rd = unsafe { std::fs::File::from_raw_fd(fds[0]) };
        let mut wr = unsafe { std::fs::File::from_raw_fd(fds[1]) };

        configure_stdin_pipe(wr.as_raw_fd()).expect("configure_stdin_pipe");
        let flags = unsafe { libc::fcntl(wr.as_raw_fd(), libc::F_GETFL) };
        assert_ne!(flags & libc::O_NONBLOCK, 0, "O_NONBLOCK must be set");
        #[cfg(target_os = "linux")]
        {
            let pipe_sz = unsafe { libc::fcntl(wr.as_raw_fd(), libc::F_GETPIPE_SZ) };
            assert!(pipe_sz > 0, "unexpected pipe size {pipe_sz}");
        }

        let payload = b"nv12-pipe-ok";
        wr.write_all(payload).expect("write to configured pipe");
        drop(wr);
        let mut received = Vec::new();
        rd.read_to_end(&mut received)
            .expect("read from configured pipe");
        assert_eq!(received, payload);
    }

    #[cfg(unix)]
    #[test]
    fn write_all_with_deadline_rejects_expired_deadline_before_writing() {
        use std::io::Read;
        use std::os::unix::io::FromRawFd;

        let mut fds = [0i32; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let mut rd = unsafe { std::fs::File::from_raw_fd(fds[0]) };
        let mut wr = unsafe { std::fs::File::from_raw_fd(fds[1]) };

        let expired = Instant::now() - Duration::from_secs(1);
        let err = write_all_with_deadline(&mut wr, b"should-not-be-written", expired)
            .expect_err("expired deadline must fail before writing");
        assert!(err.contains("timed out"), "unexpected error: {err}");
        drop(wr);

        let mut buf = Vec::new();
        rd.read_to_end(&mut buf).unwrap();
        assert!(buf.is_empty(), "expected 0 bytes written, got {}", buf.len());
    }

    #[test]
    fn bitrate_restart_threshold_and_cooldown() {
        let short = Duration::from_secs(2);
        let ready = Duration::from_secs(5);
        assert!(!should_restart_for_bitrate(2_000_000, 500_000, short));
        assert!(!should_restart_for_bitrate(2_000_000, 5_000_000, short));
        assert!(!should_restart_for_bitrate(2_000_000, 1_400_000, ready));
        assert!(!should_restart_for_bitrate(2_000_000, 3_500_000, ready));
        assert!(should_restart_for_bitrate(2_000_000, 1_300_000, ready));
        assert!(should_restart_for_bitrate(2_000_000, 3_600_000, ready));
    }

    #[test]
    fn flv_parser_handles_chunked_avc_and_enhanced_hevc_and_rejects_malformed() {
        // 1. Standard FLV H.264 stream split across 3-byte chunks.
        let avcc = vec![1, 0x42, 0xC0, 0x1F, 0xFF, 0xE1, 0x00];
        let mut avc_seq = vec![0x17, 0x00, 0, 0, 0];
        avc_seq.extend_from_slice(&avcc);
        let avc_idr = vec![0x17, 0x01, 0, 0, 0, 0, 0, 0, 2, 0x65, 0x88];
        let avc_delta = vec![0x27, 0x01, 0, 0, 0, 0, 0, 0, 2, 0x41, 0x9A];

        let mut stream = flv_header();
        stream.extend_from_slice(&flv_tag(18, &[0x02, 0x00, 0x00])); // script tag ignored
        stream.extend_from_slice(&flv_tag(9, &avc_seq));
        stream.extend_from_slice(&flv_tag(9, &avc_idr));
        stream.extend_from_slice(&flv_tag(9, &avc_delta));

        let mut parser = FlvStreamParser::new();
        let mut events = Vec::new();
        for chunk in stream.chunks(3) {
            events.extend(parser.push(chunk).unwrap());
        }
        assert_eq!(parser.codec_private(), Some(avcc.as_slice()));
        assert_eq!(events.len(), 3);
        assert_eq!(events[0], FlvEvent::CodecPrivate(avcc));
        assert_eq!(
            events[1],
            FlvEvent::Frame(FlvFrame {
                key: true,
                data: vec![0, 0, 0, 2, 0x65, 0x88],
            })
        );
        assert_eq!(
            events[2],
            FlvEvent::Frame(FlvFrame {
                key: false,
                data: vec![0, 0, 0, 2, 0x41, 0x9A],
            })
        );

        // 2. Enhanced FLV HEVC (hvc1): SequenceStart (0), CodedFrames (1, 3B SI24), CodedFramesX (3),
        //    plus ignored PacketType 2/4/5 and FrameType 5.
        let mut hvcc = vec![0u8; 23];
        hvcc[0] = 1;
        let mut hevc_seq = vec![0x90, b'h', b'v', b'c', b'1'];
        hevc_seq.extend_from_slice(&hvcc);
        let hevc_cf = vec![0x91, b'h', b'v', b'c', b'1', 0, 0, 0, 0, 0, 0, 2, 0x26, 0x01];
        let hevc_cfx = vec![0xA3, b'h', b'v', b'c', b'1', 0, 0, 0, 2, 0x02, 0x01];
        let hevc_end = vec![0x92, b'h', b'v', b'c', b'1'];
        let hevc_meta = vec![0x94, b'h', b'v', b'c', b'1', 0x00];
        let hevc_info = vec![0xD0, b'h', b'v', b'c', b'1'];

        let mut hstream = flv_header();
        hstream.extend_from_slice(&flv_tag(9, &hevc_seq));
        hstream.extend_from_slice(&flv_tag(9, &hevc_info));
        hstream.extend_from_slice(&flv_tag(9, &hevc_cf));
        hstream.extend_from_slice(&flv_tag(9, &hevc_meta));
        hstream.extend_from_slice(&flv_tag(9, &hevc_cfx));
        hstream.extend_from_slice(&flv_tag(9, &hevc_end));

        let mut hp = FlvStreamParser::new();
        let hev = hp.push(&hstream).unwrap();
        assert_eq!(hev.len(), 3);
        assert_eq!(hev[0], FlvEvent::CodecPrivate(hvcc));
        assert_eq!(
            hev[1],
            FlvEvent::Frame(FlvFrame {
                key: true,
                data: vec![0, 0, 0, 2, 0x26, 0x01],
            })
        );
        assert_eq!(
            hev[2],
            FlvEvent::Frame(FlvFrame {
                key: false,
                data: vec![0, 0, 0, 2, 0x02, 0x01],
            })
        );

        // 3. Reject bad magic, bad PreviousTagSize, oversized tag (> 16 MiB), and bad NALU length.
        assert!(FlvStreamParser::new().push(b"BAD\x01\x01\0\0\0\x09\0\0\0\0").is_err());

        let mut bad_prev = flv_header();
        let mut tag = flv_tag(9, &avc_idr);
        let n = tag.len();
        tag[n - 1] ^= 0xff;
        bad_prev.extend_from_slice(&tag);
        assert!(FlvStreamParser::new().push(&bad_prev).is_err());

        let mut bad_nalu = flv_header();
        bad_nalu.extend_from_slice(&flv_tag(9, &[0x17, 0x01, 0, 0, 0, 0, 0, 0, 99, 0x65]));
        assert!(FlvStreamParser::new().push(&bad_nalu).is_err());

        let mut oversized = FlvStreamParser::new();
        assert!(oversized.push(&vec![0u8; MAX_FLV_PACKET + 1]).is_err());
    }

    fn run_real_flv_1in1out(
        ffmpeg: &Path,
        encoder: &str,
        fps: u32,
        extra_args: &[&str],
        min_cfg_len: usize,
    ) {
        let (w, h) = (160usize, 96usize);
        let mut bgra = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let off = (y * w + x) * 4;
                bgra[off] = (x * 2) as u8;
                bgra[off + 1] = (y * 2) as u8;
                bgra[off + 2] = ((x + y) & 0xff) as u8;
                bgra[off + 3] = 255;
            }
        }
        let mut nv12 = Vec::new();
        bgra_to_nv12(&bgra, w, h, &mut nv12);

        let fps_s = fps.to_string();
        let mut args: Vec<String> = vec![
            "-hide_banner",
            "-loglevel",
            "error",
            "-probesize",
            "32",
            "-analyzeduration",
            "0",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "nv12",
            "-s",
            "160x96",
            "-r",
            &fps_s,
            "-i",
            "pipe:0",
            "-c:v",
            encoder,
        ]
        .into_iter()
        .map(String::from)
        .collect();
        args.extend(extra_args.iter().map(|s| s.to_string()));
        args.extend(
            ["-g", "999999", "-bf", "0", "-flush_packets", "1", "-f", "flv", "pipe:1"]
                .into_iter()
                .map(String::from),
        );

        let mut proc = FfmpegProcess::spawn(ffmpeg, &args).expect("spawn ffmpeg");
        let mut got_cfg: Option<Vec<u8>> = None;
        let mut frames: Vec<FlvFrame> = Vec::new();
        let mut latencies_ms = Vec::new();

        for idx in 0..3u8 {
            bgra[0] = idx.wrapping_mul(50);
            bgra_to_nv12(&bgra, w, h, &mut nv12);
            let t0 = Instant::now();
            let deadline = t0 + Duration::from_secs(5);
            // Keep stdin open across all frames and use deadline-bounded non-blocking write.
            write_all_with_deadline(proc.stdin.as_mut().unwrap(), &nv12, deadline).unwrap();

            let rx = proc.rx.as_ref().unwrap();
            loop {
                let rem = deadline.saturating_duration_since(Instant::now());
                assert!(!rem.is_zero(), "{encoder}@{fps} timed out on frame {idx}");
                match rx.recv_timeout(rem).expect("recv event").expect("parse ok") {
                    FlvEvent::CodecPrivate(cfg) => got_cfg = Some(cfg),
                    FlvEvent::Frame(f) => {
                        latencies_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
                        assert!(
                            hevc::validate_length_prefixed_nalus(&f.data),
                            "{encoder}@{fps} frame {idx} has invalid 4B NALU boundaries"
                        );
                        frames.push(f);
                        break;
                    }
                }
            }
        }

        // Confirm no stray extra frames remain queued while stdin is still open.
        assert!(proc.rx.as_ref().unwrap().try_recv().is_err());

        let cfg = got_cfg.expect("CodecPrivate emitted");
        assert_eq!(cfg[0], 1, "{encoder}@{fps} CodecPrivate version byte");
        assert!(
            cfg.len() >= min_cfg_len,
            "{encoder}@{fps} CodecPrivate too short: {} < {min_cfg_len}",
            cfg.len()
        );
        assert_eq!(frames.len(), 3, "{encoder}@{fps} must emit strictly 3 frames for 3 inputs");
        assert!(frames[0].key, "{encoder}@{fps} frame 0 must be IDR keyframe");
        assert!(!frames[1].key, "{encoder}@{fps} frame 1 must be delta");
        assert!(!frames[2].key, "{encoder}@{fps} frame 2 must be delta");
        eprintln!(
            "FFMPEG_FLV_1IN1OUT {encoder}@{fps}fps: cfg={}B, latencies_ms={:?}",
            cfg.len(),
            latencies_ms
                .iter()
                .map(|v| format!("{v:.2}"))
                .collect::<Vec<_>>()
        );
    }

    /// Exercise `FlvStreamParser` against real `ffmpeg -probesize 32 -analyzeduration 0 ... -flush_packets 1 -f flv pipe:1`
    /// using `libx264` (and `libx265` when FFmpeg >= 6.1 supports Enhanced FLV HEVC): strictly 1-in-1-out with open stdin.
    #[test]
    fn real_ffmpeg_flv_pipeline_is_strict_one_in_one_out_for_h264_and_hevc() {
        let Some(ffmpeg) = find_ffmpeg() else {
            return;
        };
        let out = Command::new(&ffmpeg)
            .args(["-hide_banner", "-encoders"])
            .output()
            .expect("ffmpeg -encoders");
        let list = String::from_utf8_lossy(&out.stdout);
        if list.contains("libx264") {
            run_real_flv_1in1out(
                &ffmpeg,
                "libx264",
                30,
                &["-preset", "ultrafast", "-tune", "zerolatency"],
                7,
            );
        }
        if list.contains("libx265") && ffmpeg_supports_enhanced_flv_hevc(&ffmpeg) {
            run_real_flv_1in1out(
                &ffmpeg,
                "libx265",
                30,
                &[
                    "-preset",
                    "ultrafast",
                    "-tune",
                    "zerolatency",
                    "-x265-params",
                    "log-level=none:bframes=0:rc-lookahead=0:frame-threads=1",
                ],
                23,
            );
        }
    }

    /// Dedicated 120 fps open-stdin `libx264` FLV test with `-probesize 32 -analyzeduration 0`.
    #[test]
    fn real_ffmpeg_flv_120fps_libx264_open_stdin_one_in_one_out() {
        let Some(ffmpeg) = find_ffmpeg() else {
            return;
        };
        let out = Command::new(&ffmpeg)
            .args(["-hide_banner", "-encoders"])
            .output()
            .expect("ffmpeg -encoders");
        let list = String::from_utf8_lossy(&out.stdout);
        if list.contains("libx264") {
            run_real_flv_1in1out(
                &ffmpeg,
                "libx264",
                120,
                &["-preset", "ultrafast", "-tune", "zerolatency"],
                7,
            );
        }
    }

    #[test]
    fn candidate_probe_deadline_splits_global_budget_fairly() {
        let t0 = Instant::now();
        let global = t0 + Duration::from_millis(2200);

        // 1 candidate: gets the full 2200 ms budget.
        let d1 = candidate_probe_deadline(t0, global, 0, 1);
        assert_eq!(d1.duration_since(t0), Duration::from_millis(2200));

        // 2 candidates: first gets 1100 ms; if first finishes in 300 ms, second gets remaining 1900 ms.
        let d2_0 = candidate_probe_deadline(t0, global, 0, 2);
        assert_eq!(d2_0.duration_since(t0), Duration::from_millis(1100));
        let t1 = t0 + Duration::from_millis(300);
        let d2_1 = candidate_probe_deadline(t1, global, 1, 2);
        assert_eq!(d2_1, global);
        assert_eq!(d2_1.duration_since(t1), Duration::from_millis(1900));

        // 3 candidates: splits remaining budget evenly across left candidates, never exceeding global.
        let d3_0 = candidate_probe_deadline(t0, global, 0, 3);
        assert_eq!(d3_0.duration_since(t0), Duration::from_millis(2200) / 3);
        let t2 = t0 + Duration::from_millis(700);
        let d3_1 = candidate_probe_deadline(t2, global, 1, 3);
        assert_eq!(d3_1.duration_since(t2), Duration::from_millis(750));
        let t3 = t2 + Duration::from_millis(750);
        let d3_2 = candidate_probe_deadline(t3, global, 2, 3);
        assert_eq!(d3_2, global);
        assert!(d3_2 <= global);
    }
}
