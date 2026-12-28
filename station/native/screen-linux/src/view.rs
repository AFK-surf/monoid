// Linux view session orchestration: `status` probe + `view` capture/encode/input pipeline.

use crate::diff;
use crate::encode::{self, H264Encoder};
use crate::hw_encode::{self, HwCaps, HwEncoder};
use crate::input_queue::{InputOp, InputQueue};
use crate::pace::{self, Gate, StillRefiner};
use crate::protocol::{
    self, Out, IN_BOUNDS, IN_INPUT, IN_KEYFRAME, IN_NEXT, IN_RATE, MAX_IN_MESSAGE, OUT_CONFIG,
    OUT_CURSOR, OUT_CURSOR_IMAGE, OUT_EVENT, OUT_FRAME, OUT_INFO, OUT_REGION,
};
use crate::region::{self, Region};
use crate::wayland::{self, WaylandCapture, WaylandInputDriver, WaylandProbe};
use crate::x11::{self, X11Capture, X11InputDriver};
use serde_json::{json, Value};
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[inline]
fn pack_dims(w: u32, h: u32) -> u64 {
    ((w as u64) << 32) | (h as u64)
}

#[inline]
fn unpack_dims(packed: u64) -> (u32, u32) {
    ((packed >> 32) as u32, packed as u32)
}

/// Software OpenH264 caps internal frame rate at 60 fps; hardware encoders (NVENC/VA-API) and JPEG
/// follow `MAX_FPS = 120`.
fn gate_fps_for_codec(codec: &str, asked_fps: Option<u32>, hw_enabled: bool) -> Option<u32> {
    if codec == "h264" && !hw_enabled {
        asked_fps.map(|f| f.min(60))
    } else {
        asked_fps
    }
}

fn wants_wayland() -> bool {
    let session_type = std::env::var("XDG_SESSION_TYPE").unwrap_or_default();
    let wl_display = std::env::var("WAYLAND_DISPLAY").unwrap_or_default();
    session_type.eq_ignore_ascii_case("wayland") || !wl_display.trim().is_empty()
}

fn has_x11_display() -> bool {
    !std::env::var("DISPLAY").unwrap_or_default().trim().is_empty()
}

/// Implement `stillfail-screen-linux status`.
pub fn status() -> Value {
    if wants_wayland() {
        match wayland::probe() {
            WaylandProbe::Ready { width, height } => {
                let hw = hw_encode::probe_hw_caps();
                json!({
                    "ok": true,
                    "backend": "wayland",
                    "display": { "id": 0, "width": width, "height": height },
                    "capture": true,
                    "codecs": hw.codecs(),
                    "hwEncoder": hw.hw_encoder_name(),
                })
            }
            WaylandProbe::NoWlr(err) => json!({
                "ok": false,
                "capture": false,
                "unsupported": "waylandNoWlr",
                "error": err,
            }),
            WaylandProbe::Unavailable(err) => json!({
                "ok": false,
                "capture": false,
                "unsupported": "unavailable",
                "error": err,
            }),
        }
    } else if has_x11_display() {
        match x11::probe() {
            Ok((width, height)) => {
                let hw = hw_encode::probe_hw_caps();
                json!({
                    "ok": true,
                    "backend": "x11",
                    "display": { "id": 0, "width": width, "height": height },
                    "capture": true,
                    "codecs": hw.codecs(),
                    "hwEncoder": hw.hw_encoder_name(),
                })
            }
            Err(err) => json!({
                "ok": false,
                "capture": false,
                "unsupported": "unavailable",
                "error": err,
            }),
        }
    } else {
        json!({
            "ok": false,
            "capture": false,
            "unsupported": "noDisplay",
            "error": "neither DISPLAY nor WAYLAND_DISPLAY is set",
        })
    }
}

struct ControlState {
    next_pending: usize,
    force_keyframe: bool,
    rate: Option<u32>,
    bounds: Option<(u32, u32, Option<Region>)>,
    closed: bool,
}

struct Control {
    state: Mutex<ControlState>,
    cv: Condvar,
}

impl Control {
    fn new() -> Self {
        Self {
            state: Mutex::new(ControlState {
                next_pending: 0,
                force_keyframe: false,
                rate: None,
                bounds: None,
                closed: false,
            }),
            cv: Condvar::new(),
        }
    }
}

enum Backend {
    X11(X11Capture),
    Wayland(WaylandCapture),
}

impl Backend {
    fn open() -> Result<Self, String> {
        if wants_wayland() {
            WaylandCapture::open().map(Backend::Wayland)
        } else if has_x11_display() {
            X11Capture::open().map(Backend::X11)
        } else {
            Err("neither DISPLAY nor WAYLAND_DISPLAY is set".to_string())
        }
    }

    fn width(&self) -> u32 {
        match self {
            Backend::X11(x) => x.width(),
            Backend::Wayland(w) => w.width(),
        }
    }

    fn height(&self) -> u32 {
        match self {
            Backend::X11(x) => x.height(),
            Backend::Wayland(w) => w.height(),
        }
    }

    fn is_wayland(&self) -> bool {
        matches!(self, Backend::Wayland(_))
    }

    fn capture_label(&self) -> &'static str {
        match self {
            Backend::X11(x) => x.capture_label(),
            Backend::Wayland(_) => "Wayland (wlr-screencopy)",
        }
    }

    fn active_shm_bgra(&self) -> Option<&[u8]> {
        match self {
            Backend::X11(x) => x.active_shm_bgra(),
            Backend::Wayland(_) => None,
        }
    }

    /// Capture one frame. Returns `Ok(None)` when aborted early (Wayland) or unchanged (X11 diff).
    /// Returns `Ok(Some((result, used_shm)))` when a frame is ready.
    fn capture_bgra(
        &mut self,
        out: &mut Vec<u8>,
        with_damage: bool,
        skip_if_unchanged: bool,
        overlay_cursor: bool,
        should_abort: &dyn Fn() -> bool,
    ) -> Result<Option<(x11::CaptureResult, bool)>, String> {
        match self {
            Backend::X11(x) => match x.capture_bgra(out, with_damage, skip_if_unchanged)? {
                x11::CaptureOutcome::Frame { result, used_shm } => Ok(Some((result, used_shm))),
                x11::CaptureOutcome::Unchanged => Ok(None),
            },
            Backend::Wayland(w) => {
                if w.capture_bgra(out, with_damage, overlay_cursor, should_abort)? {
                    Ok(Some((x11::CaptureResult { dirty: None }, false)))
                } else {
                    Ok(None)
                }
            }
        }
    }
}

enum VideoEncoder {
    Hw(HwEncoder),
    SwH264(H264Encoder),
}

impl VideoEncoder {
    fn is_hw(&self) -> bool {
        matches!(self, VideoEncoder::Hw(_))
    }

    fn label(&self) -> &'static str {
        match self {
            VideoEncoder::Hw(hw) => hw.encoder_label(),
            VideoEncoder::SwH264(_) => "OpenH264 (software)",
        }
    }

    fn set_bitrate(&mut self, bps: u32) {
        match self {
            VideoEncoder::Hw(hw) => hw.set_bitrate(bps),
            VideoEncoder::SwH264(sw) => {
                let _ = sw.set_bitrate(bps);
            }
        }
    }
}

fn open_video_encoder(
    codec: &str,
    hw_caps: &mut HwCaps,
    width: u32,
    height: u32,
    bitrate: u32,
    fps: u32,
) -> Result<Option<VideoEncoder>, String> {
    match codec {
        "jpeg" => Ok(None),
        "h265" => {
            let backend = hw_caps
                .backend_for("h265")
                .cloned()
                .ok_or_else(|| "hardware HEVC encoder is not available".to_string())?;
            HwEncoder::new(backend, "h265", width, height, bitrate, fps)
                .map(|e| Some(VideoEncoder::Hw(e)))
        }
        _ => {
            if let Some(backend) = hw_caps.backend_for("h264").cloned() {
                if let Ok(hw) = HwEncoder::new(backend, "h264", width, height, bitrate, fps) {
                    return Ok(Some(VideoEncoder::Hw(hw)));
                }
                hw_caps.disable("h264");
            }
            H264Encoder::new(width, height, bitrate, fps).map(|e| Some(VideoEncoder::SwH264(e)))
        }
    }
}

/// Implement `stillfail-screen-linux view`.
pub fn run(request: &Value, out: Out) {
    run_with_input(request, Box::new(std::io::stdin()), out);
}

fn run_with_input(request: &Value, mut input: Box<dyn Read + Send>, out: Out) {
    let codec = match request["codec"].as_str() {
        Some("jpeg") => "jpeg",
        Some("h265") => "h265",
        _ => "h264",
    };
    let overlay_cursor_in_jpeg = request["overlayCursor"].as_bool().unwrap_or(false);
    let mut max_w = request["maxWidth"].as_u64().unwrap_or(1920).clamp(2, 16384) as u32;
    let mut max_h = request["maxHeight"].as_u64().unwrap_or(1080).clamp(2, 16384) as u32;
    let mut normal_bitrate = request["bitrate"]
        .as_u64()
        .map(|b| b.clamp(encode::MIN_BITRATE as u64, encode::MAX_BITRATE as u64) as u32)
        .unwrap_or(encode::DEFAULT_BITRATE);
    let asked_fps = pace::fps(request["fps"].as_u64());
    let enc_fps = pace::encoder_fps(asked_fps);

    let mut backend = match Backend::open() {
        Ok(b) => b,
        Err(err) => {
            out.json(OUT_INFO, json!({ "error": err, "code": "capture" }));
            return;
        }
    };

    let mut src_w = backend.width();
    let mut src_h = backend.height();
    let is_wayland = backend.is_wayland();
    let mut crop_rect = (0u32, 0u32, src_w, src_h);
    let (mut enc_w, mut enc_h) = diff::fitted_size(src_w, src_h, max_w, max_h);

    let mut hw_caps = if codec == "jpeg" {
        HwCaps::none()
    } else {
        hw_encode::probe_hw_caps()
    };

    // Initialize encoder BEFORE sending OUT_INFO or spawning worker threads so any init error
    // sends exactly one error OUT_INFO and exits immediately.
    let mut video_enc =
        match open_video_encoder(codec, &mut hw_caps, enc_w, enc_h, normal_bitrate, enc_fps) {
        Ok(e) => e,
        Err(err) => {
            out.json(OUT_INFO, json!({ "error": err, "code": "encoder" }));
            return;
        }
    };

    let encoder_label = video_enc
        .as_ref()
        .map(VideoEncoder::label)
        .unwrap_or("JPEG (software)");
    out.json(
        OUT_INFO,
        json!({
            "width": src_w,
            "height": src_h,
            "encoder": encoder_label,
            "codec": codec,
            "regions": true,
            "capture": backend.capture_label(),
        }),
    );

    let control = Arc::new(Control::new());
    let input_queue = Arc::new(InputQueue::new());
    let input_dims = Arc::new(AtomicU64::new(pack_dims(src_w, src_h)));

    // Spawn dedicated input worker thread so input never blocks capture/encode and cleanly
    // cancels pending text + releases held keys/buttons on exit.
    let input_q_worker = Arc::clone(&input_queue);
    let input_dims_worker = Arc::clone(&input_dims);
    let out_input = out.clone();
    let input_thread = thread::spawn(move || {
        if is_wayland {
            if let Ok(mut driver) = WaylandInputDriver::open(src_w, src_h) {
                while let Some(op) = input_q_worker.pop_blocking() {
                    let (w, h) = unpack_dims(input_dims_worker.load(Ordering::Relaxed));
                    driver.set_size(w, h);
                    if let InputOp::Paste { id, .. } = op {
                        out_input.json(OUT_EVENT, json!({ "op": "paste", "id": id, "ok": false }));
                    } else {
                        driver.apply(&op);
                    }
                }
                let (keys, buttons) = input_q_worker.take_held();
                driver.release(&keys, &buttons);
            }
        } else if let Ok(mut driver) = X11InputDriver::open(src_w, src_h) {
            let cancelled = || input_q_worker.is_cancelled();
            while let Some(op) = input_q_worker.pop_blocking() {
                let (w, h) = unpack_dims(input_dims_worker.load(Ordering::Relaxed));
                driver.set_size(w, h);
                if let InputOp::Paste { id, text } = op {
                    let ctrl_held = input_q_worker.is_key_held(29) || input_q_worker.is_key_held(97);
                    let held_other_mods = input_q_worker.held_non_ctrl_modifiers();
                    let ok = driver.apply_paste(
                        &text,
                        Duration::from_millis(3000),
                        ctrl_held,
                        &held_other_mods,
                        &cancelled,
                    );
                    out_input.json(OUT_EVENT, json!({ "op": "paste", "id": id, "ok": ok }));
                } else {
                    driver.apply(&op, &cancelled);
                }
            }
            let (keys, buttons) = input_q_worker.take_held();
            driver.release(&keys, &buttons);
        }
    });

    // Spawn stdin reader thread.
    let ctrl_reader = Arc::clone(&control);
    let input_q_reader = Arc::clone(&input_queue);
    let reader_thread = thread::spawn(move || {
        while let Some((kind, payload)) = protocol::read_message(&mut input, MAX_IN_MESSAGE) {
            match kind {
                IN_NEXT => {
                    let mut s = ctrl_reader.state.lock().unwrap();
                    s.next_pending += 1;
                    ctrl_reader.cv.notify_all();
                }
                IN_KEYFRAME => {
                    let mut s = ctrl_reader.state.lock().unwrap();
                    s.force_keyframe = true;
                    ctrl_reader.cv.notify_all();
                }
                IN_INPUT => {
                    if let Ok(v) = serde_json::from_slice::<Value>(&payload) {
                        if let Some(op) = InputOp::parse(&v) {
                            input_q_reader.push(op);
                        }
                    }
                }
                IN_RATE => {
                    if payload.len() >= 4 {
                        let bps =
                            u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                        let mut s = ctrl_reader.state.lock().unwrap();
                        s.rate = Some(bps);
                        ctrl_reader.cv.notify_all();
                    }
                }
                IN_BOUNDS => {
                    if let Ok(v) = serde_json::from_slice::<Value>(&payload) {
                        let mw = v["maxWidth"].as_u64().unwrap_or(1920).clamp(2, 16384) as u32;
                        let mh = v["maxHeight"].as_u64().unwrap_or(1080).clamp(2, 16384) as u32;
                        let reg = region::of(&v["region"]);
                        let mut s = ctrl_reader.state.lock().unwrap();
                        s.bounds = Some((mw, mh, reg));
                        ctrl_reader.cv.notify_all();
                    }
                }
                _ => {}
            }
        }
        // Stdin closed: immediately cancel input queue and wake capture loop.
        input_q_reader.cancel();
        let mut s = ctrl_reader.state.lock().unwrap();
        s.closed = true;
        ctrl_reader.cv.notify_all();
    });

    // Main capture / encode loop.
    let started = Instant::now();
    let mut gate = Gate::new(gate_fps_for_codec(
        codec,
        asked_fps,
        video_enc.as_ref().is_some_and(VideoEncoder::is_hw),
    ));
    let mut still_refiner = StillRefiner::default();
    let mut sent_region: Option<Region> = None;
    let mut region_dirty = false;
    let mut first_frame = true;
    let mut config_dirty = true;
    let mut refined_bitrate_active = false;
    let mut raw_bgra = Vec::new();
    let mut scaled_bgra = Vec::new();
    let mut jpeg_bgra = Vec::new();
    let mut prev_scaled = Vec::new();
    let (mut y_plane, mut u_plane, mut v_plane) = (Vec::new(), Vec::new(), Vec::new());
    let mut nv12_buf = Vec::new();

    'capture: loop {
        // 1. Wait until a frame is requested (`next_pending > 0`) or stdin closes.
        let (closed, mut force_key, pending_rate, pending_bounds) = {
            let mut s = control.state.lock().unwrap();
            while !s.closed && s.next_pending == 0 {
                s = control.cv.wait(s).unwrap();
            }
            let closed = s.closed;
            let fk = std::mem::take(&mut s.force_keyframe);
            let pr = s.rate.take();
            let pb = s.bounds.take();
            (closed, fk, pr, pb)
        };
        if closed {
            break;
        }

        // 2. Apply hot bitrate change without restarting software encoder (HW restarts by threshold+cooldown).
        if let Some(bps) = pending_rate {
            normal_bitrate = bps.clamp(encode::MIN_BITRATE, encode::MAX_BITRATE);
            if let Some(ref mut enc) = video_enc {
                enc.set_bitrate(normal_bitrate);
                refined_bitrate_active = false;
            }
        }

        // 3. Apply bounds / region change.
        if let Some((new_mw, new_mh, new_reg)) = pending_bounds {
            max_w = new_mw;
            max_h = new_mh;
            let (rect, norm_reg) = match new_reg {
                Some(r) => {
                    let (rect, norm) = region::crop(r, src_w, src_h);
                    (rect, Some(norm))
                }
                None => ((0, 0, src_w, src_h), None),
            };
            crop_rect = rect;
            if norm_reg != sent_region {
                sent_region = norm_reg;
                region_dirty = true;
                force_key = true;
            }
            let (nw, nh) = diff::fitted_size(crop_rect.2, crop_rect.3, max_w, max_h);
            if nw != enc_w || nh != enc_h {
                if codec != "jpeg" {
                    let was_hw = video_enc.as_ref().is_some_and(VideoEncoder::is_hw);
                    match open_video_encoder(codec, &mut hw_caps, nw, nh, normal_bitrate, enc_fps) {
                        Ok(e) => {
                            let now_hw = e.as_ref().is_some_and(VideoEncoder::is_hw);
                            video_enc = e;
                            refined_bitrate_active = false;
                            if was_hw && !now_hw {
                                if codec == "h264" {
                                    hw_caps.disable("h264");
                                }
                                gate = Gate::new(gate_fps_for_codec(codec, asked_fps, false));
                                out.json(
                                    OUT_INFO,
                                    json!({
                                        "width": src_w,
                                        "height": src_h,
                                        "encoder": "OpenH264 (software)",
                                        "codec": codec,
                                        "regions": true,
                                        "capture": backend.capture_label(),
                                    }),
                                );
                            }
                        }
                        Err(err) => {
                            eprintln!("stillfail-screen-linux: encoder rebuild failed: {err}");
                            break 'capture;
                        }
                    }
                }
                enc_w = nw;
                enc_h = nh;
                config_dirty = true;
                force_key = true;
                prev_scaled.clear();
                nv12_buf.clear();
                y_plane.clear();
                u_plane.clear();
                v_plane.clear();
            }
        }

        // 4. For X11: wait until damage, forced keyframe, config/region change, or 150ms still-refine due.
        let mut is_refine = false;
        if let Backend::X11(ref mut x11) = backend {
            loop {
                let now_ms = started.elapsed().as_secs_f64() * 1000.0;
                // Check for new control messages (close, keyframe, rate, bounds) without blocking.
                let (c_closed, c_has_ctrl, c_fk) = {
                    let mut s = control.state.lock().unwrap();
                    let has_ctrl = s.rate.is_some() || s.bounds.is_some();
                    let fk = if has_ctrl {
                        false
                    } else {
                        std::mem::take(&mut s.force_keyframe)
                    };
                    (s.closed, has_ctrl, fk)
                };
                if c_closed {
                    break;
                }
                if c_has_ctrl {
                    // Loop outer to apply rate/bounds immediately without losing force_keyframe.
                    break;
                }
                if c_fk {
                    force_key = true;
                }

                let (damaged, cursor_changed) = match x11.poll_events() {
                    Ok(events) => events,
                    Err(err) => {
                        out.json(
                            OUT_INFO,
                            json!({ "error": err.to_string(), "code": "capture" }),
                        );
                        break 'capture;
                    }
                };
                if let Some(ci) = x11.query_cursor(cursor_changed || first_frame, !first_frame) {
                    if let Some(payload) = ci.custom_payload {
                        out.send(OUT_CURSOR_IMAGE, &payload);
                    }
                    out.json(
                        OUT_CURSOR,
                        json!({ "x": ci.x, "y": ci.y, "shape": ci.shape }),
                    );
                }

                if first_frame || force_key || region_dirty || config_dirty {
                    break;
                }
                if damaged {
                    if matches!(video_enc, Some(VideoEncoder::SwH264(_))) {
                        still_refiner.on_damage();
                    }
                    break;
                }
                if matches!(video_enc, Some(VideoEncoder::SwH264(_))) && still_refiner.due(now_ms) {
                    is_refine = true;
                    break;
                }
                if !x11.has_damage() {
                    // Fallback when XDamage extension is absent: pace at ~30Hz and rely on 32x32 pixel diff.
                    thread::sleep(Duration::from_millis(33));
                    break;
                }

                // Sleep on X11 socket fd (0% CPU idle), capped at 25ms or still-refine deadline so
                // control messages (IN_KEYFRAME/IN_BOUNDS/EOF) are observed with low latency.
                let wait_ms = match still_refiner.wait_ms(now_ms) {
                    Some(w) => (w.ceil() as i32).clamp(1, 25),
                    None => 25,
                };
                let _ = x11.wait_fd(wait_ms);
            }
        }

        // Re-check if closed or control changed while waiting.
        {
            let mut s = control.state.lock().unwrap();
            if s.closed {
                break;
            }
            if s.rate.is_some() || s.bounds.is_some() {
                if force_key {
                    s.force_keyframe = true;
                }
                continue;
            }
        }

        // 5. Respect frame rate gate.
        let now_ms = started.elapsed().as_secs_f64() * 1000.0;
        if !first_frame && !force_key && !is_refine && !gate.open(now_ms) {
            let w = gate.wait_ms(now_ms).min(100.0);
            if w > 0.5 {
                thread::sleep(Duration::from_secs_f64(w / 1000.0));
            }
        }

        // 6. Capture screen BGRA (on Wayland, abortable if close/keyframe/rate/bounds arrive during copy_with_damage).
        let with_damage = !first_frame && !force_key && !region_dirty && !config_dirty;
        let skip_if_unchanged = with_damage && !is_refine;
        let overlay_cursor = codec == "jpeg";
        let should_abort = || {
            let s = control.state.lock().unwrap();
            s.closed || s.force_keyframe || s.rate.is_some() || s.bounds.is_some()
        };
        let (capture_res, used_shm) = match backend.capture_bgra(
            &mut raw_bgra,
            with_damage,
            skip_if_unchanged,
            overlay_cursor,
            &should_abort,
        ) {
            Ok(Some(res)) => res,
            Ok(None) => {
                if force_key {
                    control.state.lock().unwrap().force_keyframe = true;
                }
                continue;
            }
            Err(err) => {
                out.json(OUT_INFO, json!({ "error": err, "code": "capture" }));
                break;
            }
        };

        // 6b. Synchronize display dimensions if Wayland or X11 resized/shrank mid-stream.
        let cap_w = backend.width();
        let cap_h = backend.height();
        if cap_w >= 2 && cap_h >= 2 && (cap_w != src_w || cap_h != src_h) {
            src_w = cap_w;
            src_h = cap_h;
            input_dims.store(pack_dims(src_w, src_h), Ordering::Relaxed);
            let (rect, norm_reg) = match sent_region {
                Some(r) => {
                    let (rect, norm) = region::crop(r, src_w, src_h);
                    (rect, Some(norm))
                }
                None => ((0, 0, src_w, src_h), None),
            };
            crop_rect = rect;
            if norm_reg != sent_region {
                sent_region = norm_reg;
                region_dirty = true;
            }
            let (nw, nh) = diff::fitted_size(crop_rect.2, crop_rect.3, max_w, max_h);
            if nw != enc_w || nh != enc_h {
                if codec != "jpeg" {
                    let was_hw = video_enc.as_ref().is_some_and(VideoEncoder::is_hw);
                    match open_video_encoder(codec, &mut hw_caps, nw, nh, normal_bitrate, enc_fps) {
                        Ok(e) => {
                            let now_hw = e.as_ref().is_some_and(VideoEncoder::is_hw);
                            video_enc = e;
                            refined_bitrate_active = false;
                            if was_hw && !now_hw {
                                if codec == "h264" {
                                    hw_caps.disable("h264");
                                }
                                gate = Gate::new(gate_fps_for_codec(codec, asked_fps, false));
                                out.json(
                                    OUT_INFO,
                                    json!({
                                        "width": src_w,
                                        "height": src_h,
                                        "encoder": "OpenH264 (software)",
                                        "codec": codec,
                                        "regions": true,
                                        "capture": backend.capture_label(),
                                    }),
                                );
                            }
                        }
                        Err(err) => {
                            eprintln!("stillfail-screen-linux: encoder rebuild failed: {err}");
                            break 'capture;
                        }
                    }
                }
                enc_w = nw;
                enc_h = nh;
                config_dirty = true;
                force_key = true;
                prev_scaled.clear();
                nv12_buf.clear();
                y_plane.clear();
                u_plane.clear();
                v_plane.clear();
            }
        }

        // 7. Crop and scale to even output dimensions (1:1 identity reads directly from active SHM
        // or `raw_bgra` without copying, guarded by exact `src_bgra.len() == src_w * src_h * 4`).
        let src_bgra: &[u8] = if used_shm {
            backend.active_shm_bgra().unwrap_or(&raw_bgra)
        } else {
            &raw_bgra
        };
        let is_identity =
            diff::is_identity_crop_scale(src_bgra.len(), src_w, src_h, crop_rect, enc_w, enc_h);
        let frame_bgra: &[u8] = if is_identity {
            src_bgra
        } else {
            diff::crop_scale_bgra(
                src_bgra,
                src_w,
                src_h,
                crop_rect,
                enc_w,
                enc_h,
                &mut scaled_bgra,
            );
            &scaled_bgra
        };

        // 8. Dirty-tile pixel diff: skip encoding if pixels are identical and not forced.
        // On X11 double-buffered SHM 1:1 identity (or X11 partial GetImage), pixel diff already ran
        // directly against the previous committed frame inside `X11Capture::capture_bgra`.
        let already_diffed = is_identity && (used_shm || capture_res.dirty.is_some());
        if !already_diffed
            && !first_frame
            && !force_key
            && !is_refine
            && !config_dirty
            && !region_dirty
            && !diff::has_dirty_tile(&prev_scaled, frame_bgra, enc_w as usize, enc_h as usize)
        {
            continue;
        }

        // Bail out before emitting if stdin closed while capturing.
        if control.state.lock().unwrap().closed {
            break;
        }

        // 9. Emit message 7 (`region`) before config/frame if region changed.
        if region_dirty {
            out.json(OUT_REGION, region::said(sent_region));
            region_dirty = false;
        }

        let now_ms = started.elapsed().as_secs_f64() * 1000.0;
        let ts_us = started.elapsed().as_micros() as u64;
        let partial_yuv_rect = if is_identity && !first_frame && !force_key && !config_dirty {
            capture_res.dirty
        } else {
            None
        };

        // 10. Encode and emit; only consume `next_pending` once a non-empty frame is actually emitted.
        let emitted_frame;
        let mut fallback_to_sw_h264 = false;
        if let Some(VideoEncoder::Hw(ref mut hw)) = video_enc {
            let want_key = first_frame || force_key;
            if let Some(r) = partial_yuv_rect {
                diff::bgra_to_nv12_rect(
                    frame_bgra,
                    enc_w as usize,
                    enc_h as usize,
                    (r.x as usize, r.y as usize, r.w as usize, r.h as usize),
                    &mut nv12_buf,
                );
            } else {
                diff::bgra_to_nv12(frame_bgra, enc_w as usize, enc_h as usize, &mut nv12_buf);
            }
            let hw_result = hw.encode_nv12(&nv12_buf, want_key).and_then(|(frame, enc_cfg_changed)| {
                let Some(cfg) = hw.codec_private() else {
                    return Err("hw encoder emitted frame before CodecPrivate".to_string());
                };
                if config_dirty || enc_cfg_changed {
                    out.send(OUT_CONFIG, &protocol::encode_config(enc_w, enc_h, cfg));
                    config_dirty = false;
                }
                Ok(frame)
            });
            match hw_result {
                Ok(frame) => {
                    if !frame.data.is_empty() {
                        out.send(OUT_FRAME, &protocol::encode_frame(frame.key, ts_us, &frame.data));
                        emitted_frame = true;
                    } else {
                        control.state.lock().unwrap().force_keyframe = true;
                        continue;
                    }
                }
                Err(err) => {
                    if codec == "h264" {
                        eprintln!(
                            "stillfail-screen-linux: HW H.264 encode failed ({err}); falling back to OpenH264"
                        );
                        hw_caps.disable("h264");
                        fallback_to_sw_h264 = true;
                        emitted_frame = false;
                    } else {
                        out.json(OUT_INFO, json!({ "error": err, "code": "encoder" }));
                        break 'capture;
                    }
                }
            }
        } else {
            emitted_frame = false;
        }

        if fallback_to_sw_h264 {
            match H264Encoder::new(enc_w, enc_h, normal_bitrate, enc_fps) {
                Ok(sw) => {
                    video_enc = Some(VideoEncoder::SwH264(sw));
                    gate = Gate::new(gate_fps_for_codec("h264", asked_fps, false));
                    refined_bitrate_active = false;
                    config_dirty = true;
                    out.json(
                        OUT_INFO,
                        json!({
                            "width": src_w,
                            "height": src_h,
                            "encoder": "OpenH264 (software)",
                            "codec": "h264",
                            "regions": true,
                            "capture": backend.capture_label(),
                        }),
                    );
                }
                Err(err) => {
                    out.json(OUT_INFO, json!({ "error": err, "code": "encoder" }));
                    break 'capture;
                }
            }
        }

        let emitted_frame = if emitted_frame {
            true
        } else if let Some(VideoEncoder::SwH264(ref mut enc)) = video_enc {
            // On-demand IDR only (no 10 s periodic IDR spikes).
            let want_key = first_frame || force_key || fallback_to_sw_h264;
            if is_refine && !fallback_to_sw_h264 {
                let refine_bps = ((normal_bitrate as u64) * 115 / 100).min(encode::MAX_BITRATE as u64) as u32;
                let _ = enc.set_bitrate(refine_bps);
                refined_bitrate_active = true;
            } else if refined_bitrate_active {
                let _ = enc.set_bitrate(normal_bitrate);
                refined_bitrate_active = false;
            }

            if let Some(r) = partial_yuv_rect {
                diff::bgra_to_i420_rect(
                    frame_bgra,
                    enc_w as usize,
                    enc_h as usize,
                    (r.x as usize, r.y as usize, r.w as usize, r.h as usize),
                    &mut y_plane,
                    &mut u_plane,
                    &mut v_plane,
                );
            } else {
                diff::bgra_to_i420(
                    frame_bgra,
                    enc_w as usize,
                    enc_h as usize,
                    &mut y_plane,
                    &mut u_plane,
                    &mut v_plane,
                );
            }
            match enc.encode_i420(&y_plane, &u_plane, &v_plane, want_key) {
                Ok((pic, enc_cfg_changed)) => {
                    if config_dirty || enc_cfg_changed {
                        if let Some(avcc) = enc.avcc() {
                            out.send(OUT_CONFIG, &protocol::encode_config(enc_w, enc_h, &avcc));
                            config_dirty = false;
                        }
                    }
                    if !pic.data.is_empty() {
                        out.send(OUT_FRAME, &protocol::encode_frame(pic.key, ts_us, &pic.data));
                        let after_ms = started.elapsed().as_secs_f64() * 1000.0;
                        if is_refine {
                            still_refiner.on_refined();
                        } else if !pic.key {
                            still_refiner.on_encoded(after_ms, normal_bitrate < 4_000_000);
                        } else {
                            still_refiner.on_refined();
                        }
                        true
                    } else {
                        // Do not consume `next_pending`; retry on next iteration with a forced IDR.
                        control.state.lock().unwrap().force_keyframe = true;
                        continue;
                    }
                }
                Err(_) => break,
            }
        } else {
            // X11 JPEG streams emit independent OUT_CURSOR / OUT_CURSOR_IMAGE events, so avoid
            // baking the cursor into JPEG pixels by default (prevents ghost cursors on move).
            // Callers that need pixel-baked cursors (e.g. preview/snapshot) pass `overlayCursor: true`.
            let jpeg_src: &[u8] = if overlay_cursor_in_jpeg {
                jpeg_bgra.resize(frame_bgra.len(), 0);
                jpeg_bgra.copy_from_slice(frame_bgra);
                if let Backend::X11(ref mut x11) = backend {
                    if let Some(ci) = x11.query_cursor(false, false) {
                        if !ci.rgba.is_empty() && ci.width > 0 && ci.height > 0 {
                            let cx = ((ci.x * src_w as f64) - crop_rect.0 as f64)
                                * (enc_w as f64 / crop_rect.2.max(1) as f64)
                                - ci.hot_x as f64;
                            let cy = ((ci.y * src_h as f64) - crop_rect.1 as f64)
                                * (enc_h as f64 / crop_rect.3.max(1) as f64)
                                - ci.hot_y as f64;
                            diff::blend_cursor_bgra(
                                &mut jpeg_bgra,
                                enc_w,
                                enc_h,
                                &ci.rgba,
                                ci.width,
                                ci.height,
                                cx.round() as i32,
                                cy.round() as i32,
                            );
                        }
                    }
                }
                &jpeg_bgra
            } else {
                frame_bgra
            };
            if config_dirty {
                out.send(OUT_CONFIG, &protocol::encode_config(enc_w, enc_h, &[]));
                config_dirty = false;
            }
            match encode::encode_jpeg_bgra(jpeg_src, enc_w, enc_h, 80) {
                Ok(jpeg) => {
                    out.send(OUT_FRAME, &protocol::encode_frame(true, ts_us, &jpeg));
                    true
                }
                Err(_) => break,
            }
        };

        if emitted_frame {
            let mut s = control.state.lock().unwrap();
            if s.next_pending > 0 {
                s.next_pending -= 1;
            }
        }

        // Maintain cursor-free previous frame without copying on the 1:1 X11 SHM and scaled paths.
        if used_shm && is_identity {
            // Active double-buffered SHM slot already holds the cursor-free previous frame.
            // Clear any stale `prev_scaled` (O(1)) so a future GetImage fallback cannot drop a frame.
            prev_scaled.clear();
        } else if !is_identity {
            std::mem::swap(&mut scaled_bgra, &mut prev_scaled);
        } else if is_wayland {
            std::mem::swap(&mut raw_bgra, &mut prev_scaled);
        } else {
            // X11 GetImage fallback keeps `raw_bgra` for in-place partial blits.
            prev_scaled.resize(raw_bgra.len(), 0);
            prev_scaled.copy_from_slice(&raw_bgra);
        }
        gate.went(now_ms);
        first_frame = false;
    }

    input_queue.cancel();
    let _ = input_thread.join();
    // Only join `reader_thread` when stdin actually closed; on an internal capture/encoder error
    // exit immediately so stdout closes and the parent `HelperView`/`LastingView` observes EOF
    // instead of deadlocking while waiting for each other.
    if control.state.lock().unwrap().closed {
        let _ = reader_thread.join();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Write};
    use std::os::unix::io::FromRawFd;

    #[test]
    fn gate_fps_caps_software_h264_at_60_and_allows_120_for_hw_and_jpeg() {
        assert_eq!(gate_fps_for_codec("h264", Some(120), false), Some(60));
        assert_eq!(gate_fps_for_codec("h264", Some(30), false), Some(30));
        assert_eq!(gate_fps_for_codec("h264", None, false), None);
        assert_eq!(gate_fps_for_codec("h264", Some(120), true), Some(120));
        assert_eq!(gate_fps_for_codec("h265", Some(120), true), Some(120));
        assert_eq!(gate_fps_for_codec("jpeg", Some(120), false), Some(120));
        assert_eq!(gate_fps_for_codec("jpeg", None, false), None);
    }

    #[test]
    fn h265_without_hw_caps_is_cleanly_refused() {
        let mut caps = HwCaps::none();
        let err = open_video_encoder("h265", &mut caps, 320, 180, 1_500_000, 30)
            .err()
            .expect("h265 without HW caps must fail");
        assert!(err.contains("HEVC"), "unexpected error: {err}");
    }

    #[test]
    fn pack_unpack_dims_roundtrips_atomically() {
        assert_eq!(unpack_dims(pack_dims(1920, 1080)), (1920, 1080));
        assert_eq!(unpack_dims(pack_dims(1280, 720)), (1280, 720));
        assert_eq!(unpack_dims(pack_dims(u32::MAX, 1)), (u32::MAX, 1));
    }

    fn os_pipe() -> (std::fs::File, std::fs::File) {
        let mut fds = [0i32; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        unsafe { (std::fs::File::from_raw_fd(fds[0]), std::fs::File::from_raw_fd(fds[1])) }
    }

    /// Real Xvfb test: verify `codec: "jpeg"` emits `OUT_CURSOR` (XFixes cursor shape/coords)
    /// alongside `OUT_INFO`, `OUT_CONFIG`, and a valid JPEG `OUT_FRAME`.
    #[test]
    fn xvfb_jpeg_view_emits_out_cursor() {
        if std::env::var("STILLFAIL_SCREEN_LINUX_REAL_XVFB").as_deref() != Ok("1")
            || std::env::var("DISPLAY").unwrap_or_default().trim().is_empty()
        {
            return;
        }

        let (in_rd, mut in_wr) = os_pipe();
        let (mut out_rd, out_wr) = os_pipe();

        let req = json!({
            "codec": "jpeg",
            "maxWidth": 320,
            "maxHeight": 240,
            "fps": 30,
        });
        let handle = thread::spawn(move || {
            run_with_input(&req, Box::new(in_rd), Out::from_writer(Box::new(out_wr)));
        });

        // Request one frame (`IN_NEXT`).
        let next_msg = [IN_NEXT, 0, 0, 0, 0];
        in_wr.write_all(&next_msg).unwrap();
        in_wr.flush().unwrap();

        let mut saw_info = false;
        let mut saw_cursor: Option<Value> = None;
        let mut saw_config = false;
        let mut saw_frame = false;

        while !(saw_info && saw_cursor.is_some() && saw_config && saw_frame) {
            let Some((kind, payload)) = protocol::read_message(&mut out_rd, 8 * 1024 * 1024) else {
                break;
            };
            match kind {
                OUT_INFO => {
                    let v: Value = serde_json::from_slice(&payload).unwrap();
                    assert_eq!(v["codec"], "jpeg");
                    saw_info = true;
                }
                OUT_CURSOR => {
                    let v: Value = serde_json::from_slice(&payload).unwrap();
                    assert!(v["x"].is_f64() && v["y"].is_f64() && v["shape"].is_string());
                    saw_cursor = Some(v);
                }
                OUT_CONFIG => {
                    saw_config = true;
                }
                OUT_FRAME => {
                    assert!(payload.len() > 11);
                    assert_eq!(payload[0], 1); // keyframe
                    assert_eq!(&payload[9..11], &[0xff, 0xd8]); // JPEG SOI
                    saw_frame = true;
                }
                _ => {}
            }
        }

        drop(in_wr);
        // Drain remaining output so worker never blocks on pipe write during shutdown.
        let _ = io::copy(&mut out_rd, &mut io::sink());
        handle.join().unwrap();

        assert!(saw_info, "expected OUT_INFO");
        let cursor = saw_cursor.expect("expected OUT_CURSOR for JPEG view");
        eprintln!("XVFB_JPEG_OUT_CURSOR: {cursor}");
        assert!(saw_config, "expected OUT_CONFIG");
        assert!(saw_frame, "expected OUT_FRAME");
    }

    fn decode_jpeg_rgb24(jpeg: &[u8]) -> Vec<u8> {
        use std::process::{Command, Stdio};
        let mut child = Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "mjpeg",
                "-i",
                "pipe:0",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                "pipe:1",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn ffmpeg to decode JPEG");
        child.stdin.take().unwrap().write_all(jpeg).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "ffmpeg jpeg decode failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }

    fn count_bright_pixels(rgb: &[u8], w: usize, h: usize, cx: usize, cy: usize, radius: usize) -> usize {
        let x0 = cx.saturating_sub(radius);
        let x1 = (cx + radius).min(w);
        let y0 = cy.saturating_sub(radius);
        let y1 = (cy + radius).min(h);
        let mut bright = 0usize;
        for y in y0..y1 {
            for x in x0..x1 {
                let idx = (y * w + x) * 3;
                if rgb[idx] > 32 || rgb[idx + 1] > 32 || rgb[idx + 2] > 32 {
                    bright += 1;
                }
            }
        }
        bright
    }

    /// Real Xvfb regression test: moving the X11 cursor in default JPEG mode must emit updated
    /// `OUT_CURSOR` events without leaving baked ghost cursor pixels at the old position.
    #[test]
    fn xvfb_jpeg_view_does_not_leave_ghost_cursor_after_move() {
        use x11rb::connection::Connection;
        use x11rb::protocol::xproto::ConnectionExt;

        if std::env::var("STILLFAIL_SCREEN_LINUX_REAL_XVFB").as_deref() != Ok("1")
            || std::env::var("DISPLAY").unwrap_or_default().trim().is_empty()
        {
            return;
        }

        let (conn, screen_num) = x11rb::connect(None).expect("connect to Xvfb");
        let screen = &conn.setup().roots[screen_num];
        let root = screen.root;
        let sw = screen.width_in_pixels as i16;
        let sh = screen.height_in_pixels as i16;

        let x1 = sw / 4;
        let y1 = sh / 3;
        let x2 = (sw * 3) / 4;
        let y2 = (sh * 2) / 3;

        conn.warp_pointer(x11rb::NONE, root, 0, 0, 0, 0, x1, y1).unwrap();
        conn.flush().unwrap();

        let (in_rd, mut in_wr) = os_pipe();
        let (mut out_rd, out_wr) = os_pipe();

        let req = json!({
            "codec": "jpeg",
            "maxWidth": 320,
            "maxHeight": 240,
            "fps": 30,
        });
        let handle = thread::spawn(move || {
            run_with_input(&req, Box::new(in_rd), Out::from_writer(Box::new(out_wr)));
        });

        let next_msg = [IN_NEXT, 0, 0, 0, 0];
        let key_msg = [IN_KEYFRAME, 0, 0, 0, 0];
        in_wr.write_all(&next_msg).unwrap();
        in_wr.flush().unwrap();

        let mut enc_w = 0usize;
        let mut enc_h = 0usize;
        let mut frame1_jpeg = Vec::new();
        let mut cursor1: Option<Value> = None;

        while frame1_jpeg.is_empty() || cursor1.is_none() {
            let Some((kind, payload)) = protocol::read_message(&mut out_rd, 8 * 1024 * 1024) else {
                break;
            };
            match kind {
                OUT_CONFIG => {
                    enc_w = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
                    enc_h = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]) as usize;
                }
                OUT_CURSOR => {
                    cursor1 = Some(serde_json::from_slice(&payload).unwrap());
                }
                OUT_FRAME => {
                    frame1_jpeg = payload[9..].to_vec();
                }
                _ => {}
            }
        }
        assert!(enc_w > 0 && enc_h > 0 && !frame1_jpeg.is_empty());

        // Move cursor to (0.75, 0.6667) and request a second JPEG frame.
        conn.warp_pointer(x11rb::NONE, root, 0, 0, 0, 0, x2, y2).unwrap();
        conn.flush().unwrap();
        in_wr.write_all(&key_msg).unwrap();
        in_wr.write_all(&next_msg).unwrap();
        in_wr.flush().unwrap();

        let mut frame2_jpeg = Vec::new();
        let mut cursor2: Option<Value> = None;
        while frame2_jpeg.is_empty() {
            let Some((kind, payload)) = protocol::read_message(&mut out_rd, 8 * 1024 * 1024) else {
                break;
            };
            match kind {
                OUT_CURSOR => {
                    cursor2 = Some(serde_json::from_slice(&payload).unwrap());
                }
                OUT_FRAME => {
                    frame2_jpeg = payload[9..].to_vec();
                }
                _ => {}
            }
        }

        drop(in_wr);
        let _ = io::copy(&mut out_rd, &mut io::sink());
        handle.join().unwrap();

        assert!(!frame2_jpeg.is_empty(), "expected second JPEG frame");
        let c1 = cursor1.expect("expected initial OUT_CURSOR");
        let c2 = cursor2.expect("expected updated OUT_CURSOR after pointer move");
        assert!(
            (c1["x"].as_f64().unwrap() - 0.25).abs() < 0.05
                && (c1["y"].as_f64().unwrap() - (1.0 / 3.0)).abs() < 0.05,
            "unexpected cursor1: {c1}"
        );
        assert!(
            (c2["x"].as_f64().unwrap() - 0.75).abs() < 0.05
                && (c2["y"].as_f64().unwrap() - (2.0 / 3.0)).abs() < 0.05,
            "unexpected cursor2: {c2}"
        );

        let rgb2 = decode_jpeg_rgb24(&frame2_jpeg);
        assert_eq!(rgb2.len(), enc_w * enc_h * 3);
        let old_bright = count_bright_pixels(&rgb2, enc_w, enc_h, enc_w / 4, enc_h / 3, 24);
        let new_bright = count_bright_pixels(&rgb2, enc_w, enc_h, (enc_w * 3) / 4, (enc_h * 2) / 3, 24);
        eprintln!(
            "XVFB_JPEG_GHOST_CURSOR_CHECK: c1={c1} c2={c2} old_bright={old_bright} new_bright={new_bright}"
        );
        assert_eq!(old_bright, 0, "ghost cursor pixels left at old position");
        assert_eq!(new_bright, 0, "cursor should not be baked into default X11 JPEG frame");
    }
}
