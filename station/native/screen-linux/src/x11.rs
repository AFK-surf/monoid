// Native Linux X11 backend (pure Rust via `x11rb`):
// - Capture: MIT-SHM (`shm::get_image`) with automatic fallback to `xproto::get_image`.
//   SHM segments are immediately marked `IPC_RMID` after attach so even SIGKILL leaves zero SHM leaks.
// - Change notification: XDamage (`NON_EMPTY`) + XFixes cursor events, awaited via `poll()` on the X11 fd.
// - Input: persistent XTest connection with 16-slot LRU `SpareKeyPool` for Unicode typing synced by `GetInputFocus`.

use crate::cursor_image;
use crate::input_queue::{InputOp, MouseKind, SpareKeyPool};
use crate::x11_key_leases::KeyLeases;
use std::collections::HashSet;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::ptr;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::errors::ConnectionError;
use x11rb::protocol::damage::{self, ConnectionExt as DamageExt, ReportLevel};
use x11rb::protocol::shm::{self, ConnectionExt as ShmExt};
use x11rb::protocol::xfixes::{ConnectionExt as XfixesExt, CursorNotifyMask};
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConnectionExt as XprotoExt, CreateWindowAux, EventMask, ImageFormat, PropMode,
    Screen, SelectionNotifyEvent, Window, WindowClass, BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT,
    KEY_PRESS_EVENT, KEY_RELEASE_EVENT, MOTION_NOTIFY_EVENT, SELECTION_NOTIFY_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as XtestExt;
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as WrapperExt;
use x11rb::CURRENT_TIME;

pub struct CursorInfo {
    pub x: f64,
    pub y: f64,
    pub shape: String,
    pub custom_payload: Option<Vec<u8>>,
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub hot_x: i32,
    pub hot_y: i32,
}

/// Probe X11 display availability and dimensions.
pub fn probe() -> Result<(u32, u32), String> {
    let (conn, screen_num) = RustConnection::connect(None).map_err(|e| format!("x11 connect: {e}"))?;
    let screen = &conn.setup().roots[screen_num];
    Ok((screen.width_in_pixels as u32, screen.height_in_pixels as u32))
}

struct ShmBuffer {
    seg: shm::Seg,
    ptr: *mut u8,
    len: usize,
}

impl ShmBuffer {
    fn new(conn: &RustConnection, width: u32, height: u32) -> Option<Self> {
        conn.shm_query_version().ok()?.reply().ok()?;
        let len = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
        if len == 0 {
            return None;
        }
        let shmid = unsafe {
            libc::shmget(
                libc::IPC_PRIVATE,
                len,
                libc::IPC_CREAT | libc::IPC_EXCL | 0o600,
            )
        };
        if shmid < 0 {
            return None;
        }
        let ptr = unsafe { libc::shmat(shmid, ptr::null(), 0) };
        if ptr == (-1isize) as *mut libc::c_void {
            unsafe {
                libc::shmctl(shmid, libc::IPC_RMID, ptr::null_mut());
            }
            return None;
        }
        let seg = match conn.generate_id() {
            Ok(id) => id,
            Err(_) => {
                unsafe {
                    libc::shmdt(ptr);
                    libc::shmctl(shmid, libc::IPC_RMID, ptr::null_mut());
                }
                return None;
            }
        };
        let attached = conn
            .shm_attach(seg, shmid as u32, false)
            .ok()
            .and_then(|c| c.check().ok())
            .is_some();
        // Immediately mark for removal so kernel reclaims the segment automatically when both
        // this process and the X server detach (even on SIGKILL).
        unsafe {
            libc::shmctl(shmid, libc::IPC_RMID, ptr::null_mut());
        }
        if !attached {
            unsafe {
                libc::shmdt(ptr);
            }
            return None;
        }
        Some(Self {
            seg,
            ptr: ptr as *mut u8,
            len,
        })
    }

    fn as_slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }

    fn as_mut_slice(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.ptr, self.len) }
    }

    fn detach(&self, conn: &RustConnection) {
        let _ = conn.shm_detach(self.seg);
        let _ = conn.flush();
    }
}

fn allocate_shm_pair(conn: &RustConnection, width: u32, height: u32) -> Option<[ShmBuffer; 2]> {
    let first = ShmBuffer::new(conn, width, height)?;
    let second = match ShmBuffer::new(conn, width, height) {
        Some(buf) => buf,
        None => {
            first.detach(conn);
            return None;
        }
    };
    Some([first, second])
}

impl Drop for ShmBuffer {
    fn drop(&mut self) {
        unsafe {
            libc::shmdt(self.ptr as *const libc::c_void);
        }
    }
}

/// Accumulated XDamage bounding rectangle in display pixels (`x, y, w, h`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

/// Metadata describing what region of the display was updated by a capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CaptureResult {
    /// `Some(rect)` when only `rect` (in display pixels) was updated on top of the previous frame;
    /// `None` when a full-screen frame was captured.
    pub dirty: Option<DirtyRect>,
}

/// Outcome of an X11 frame capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureOutcome {
    /// Frame captured. When `used_shm` is true, the cursor-free BGRA pixels live in `X11Capture`'s
    /// active double-buffered SHM slot (`active_shm_bgra()`); otherwise in `out_bgra`.
    Frame {
        result: CaptureResult,
        used_shm: bool,
    },
    /// Pixel diff proved the captured region matches the previous committed frame.
    Unchanged,
}

/// Fail-open threshold: if accumulated dirty events exceed this count or the bounding box covers
/// more than 60% of the screen, fall back to a full-screen capture.
const MAX_DIRTY_EVENTS: usize = 64;

/// Clamps an X11 `Rectangle` (`x, y, width, height`) to `[0..screen_w, 0..screen_h]` and merges it
/// into `acc`. Returns `None` if the input rect is empty or out of bounds.
pub fn merge_dirty_rect(
    acc: Option<DirtyRect>,
    rx: i16,
    ry: i16,
    rw: u16,
    rh: u16,
    screen_w: u32,
    screen_h: u32,
) -> Option<DirtyRect> {
    if rw == 0 || rh == 0 || screen_w == 0 || screen_h == 0 {
        return acc;
    }
    let x0 = (rx as i64).clamp(0, screen_w as i64) as u32;
    let y0 = (ry as i64).clamp(0, screen_h as i64) as u32;
    let x1 = (rx as i64 + rw as i64).clamp(0, screen_w as i64) as u32;
    let y1 = (ry as i64 + rh as i64).clamp(0, screen_h as i64) as u32;
    if x1 <= x0 || y1 <= y0 {
        return acc;
    }
    Some(match acc {
        None => DirtyRect {
            x: x0,
            y: y0,
            w: x1 - x0,
            h: y1 - y0,
        },
        Some(prev) => {
            let ux0 = prev.x.min(x0);
            let uy0 = prev.y.min(y0);
            let ux1 = (prev.x + prev.w).max(x1);
            let uy1 = (prev.y + prev.h).max(y1);
            DirtyRect {
                x: ux0,
                y: uy0,
                w: ux1 - ux0,
                h: uy1 - uy0,
            }
        }
    })
}

/// Returns true when `rect` is small enough to benefit from a partial-region capture (<= 60% of screen).
pub fn should_use_partial_capture(rect: DirtyRect, screen_w: u32, screen_h: u32) -> bool {
    let total = (screen_w as u64).saturating_mul(screen_h as u64);
    let area = (rect.w as u64).saturating_mul(rect.h as u64);
    total > 0 && area > 0 && area.saturating_mul(10) <= total.saturating_mul(6)
}

/// Returns `Some((new_w, new_h))` if an XDamage event reports a valid root-window geometry change.
pub fn detect_damage_resize(cur_w: u32, cur_h: u32, geom_w: u16, geom_h: u16) -> Option<(u32, u32)> {
    let gw = geom_w as u32;
    let gh = geom_h as u32;
    if gw >= 2 && gh >= 2 && (gw != cur_w || gh != cur_h) {
        Some((gw, gh))
    } else {
        None
    }
}

/// Returns `true` if any pixel in tightly-packed `src_rect` (`rect.w x rect.h`) differs from
/// the corresponding sub-rectangle in `dst_bgra` (`screen_w x screen_h`).
pub fn rect_diff_bgra(
    src_rect: &[u8],
    rect: DirtyRect,
    dst_bgra: &[u8],
    screen_w: u32,
    screen_h: u32,
) -> bool {
    let rw = rect.w as usize;
    let rh = rect.h as usize;
    let sw = screen_w as usize;
    let sh = screen_h as usize;
    if rect.x as usize + rw > sw || rect.y as usize + rh > sh {
        return true;
    }
    let src_stride = rw * 4;
    let dst_stride = sw * 4;
    if src_rect.len() < src_stride * rh || dst_bgra.len() < dst_stride * sh {
        return true;
    }
    let x_off = (rect.x as usize) * 4;
    for row in 0..rh {
        let s_off = row * src_stride;
        let d_off = (rect.y as usize + row) * dst_stride + x_off;
        if src_rect[s_off..s_off + src_stride] != dst_bgra[d_off..d_off + src_stride] {
            return true;
        }
    }
    false
}

/// Blits a tightly-packed `rect.w x rect.h` BGRA8 sub-image into `dst_bgra` (`screen_w x screen_h`).
pub fn blit_rect_bgra(
    src_rect: &[u8],
    rect: DirtyRect,
    dst_bgra: &mut [u8],
    screen_w: u32,
    screen_h: u32,
) -> bool {
    let rw = rect.w as usize;
    let rh = rect.h as usize;
    let sw = screen_w as usize;
    let sh = screen_h as usize;
    if rect.x as usize + rw > sw || rect.y as usize + rh > sh {
        return false;
    }
    let src_stride = rw * 4;
    let dst_stride = sw * 4;
    if src_rect.len() < src_stride * rh || dst_bgra.len() < dst_stride * sh {
        return false;
    }
    let x_off = (rect.x as usize) * 4;
    for row in 0..rh {
        let s_off = row * src_stride;
        let d_off = (rect.y as usize + row) * dst_stride + x_off;
        dst_bgra[d_off..d_off + src_stride].copy_from_slice(&src_rect[s_off..s_off + src_stride]);
    }
    true
}

pub struct X11Capture {
    conn: RustConnection,
    root: Window,
    width: u32,
    height: u32,
    shm: Option<[ShmBuffer; 2]>,
    shm_idx: usize,
    shm_has_prev: bool,
    damage: Option<damage::Damage>,
    dirty_rect: Option<DirtyRect>,
    dirty_events: usize,
    dirty_overflow: bool,
    has_xfixes: bool,
    sent_cursor_ids: HashSet<String>,
    last_cursor: Option<(f64, f64, String)>,
    cached_shape: String,
    cached_rgba: Vec<u8>,
    cached_cw: u32,
    cached_ch: u32,
    cached_hot_x: i32,
    cached_hot_y: i32,
    cursor_shape_loaded: bool,
}

impl X11Capture {
    pub fn open() -> Result<Self, String> {
        let (conn, screen_num) =
            RustConnection::connect(None).map_err(|e| format!("x11 connect: {e}"))?;
        let screen: &Screen = &conn.setup().roots[screen_num];
        let root = screen.root;
        let width = screen.width_in_pixels as u32;
        let height = screen.height_in_pixels as u32;
        if width < 2 || height < 2 {
            return Err(format!("invalid x11 display size {width}x{height}"));
        }

        let shm = allocate_shm_pair(&conn, width, height);

        let damage = (|| {
            conn.damage_query_version(1, 1).ok()?.reply().ok()?;
            let id = conn.generate_id().ok()?;
            conn.damage_create(id, root, ReportLevel::BOUNDING_BOX)
                .ok()?
                .check()
                .ok()?;
            Some(id)
        })();

        let has_xfixes = (|| {
            conn.xfixes_query_version(4, 0).ok()?.reply().ok()?;
            conn.xfixes_select_cursor_input(root, CursorNotifyMask::DISPLAY_CURSOR)
                .ok()?
                .check()
                .ok()?;
            Some(true)
        })()
        .unwrap_or(false);

        let _ = conn.flush();

        Ok(Self {
            conn,
            root,
            width,
            height,
            shm,
            shm_idx: 0,
            shm_has_prev: false,
            damage,
            dirty_rect: None,
            dirty_events: 0,
            dirty_overflow: true,
            has_xfixes,
            sent_cursor_ids: HashSet::new(),
            last_cursor: None,
            cached_shape: "default".to_string(),
            cached_rgba: Vec::new(),
            cached_cw: 0,
            cached_ch: 0,
            cached_hot_x: 0,
            cached_hot_y: 0,
            cursor_shape_loaded: false,
        })
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    pub fn has_damage(&self) -> bool {
        self.damage.is_some()
    }

    pub fn capture_label(&self) -> &'static str {
        match (self.shm.is_some(), self.damage.is_some()) {
            (true, true) => "X11 (MIT-SHM+XDamage)",
            (true, false) => "X11 (MIT-SHM)",
            (false, true) => "X11 (GetImage+XDamage)",
            (false, false) => "X11 (GetImage)",
        }
    }

    /// Wait up to `timeout_ms` for any X11 event on the socket fd.
    pub fn wait_fd(&self, timeout_ms: i32) -> bool {
        let fd = self.conn.stream().as_raw_fd();
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms.max(0)) };
        rc > 0 && (pfd.revents & libc::POLLIN) != 0
    }

    fn handle_resize(&mut self, new_w: u32, new_h: u32) {
        self.width = new_w;
        self.height = new_h;
        self.dirty_rect = None;
        self.dirty_events = 0;
        self.dirty_overflow = true;
        self.shm_idx = 0;
        self.shm_has_prev = false;
        if let Some(old_shm) = self.shm.take() {
            for buf in old_shm {
                buf.detach(&self.conn);
            }
        }
        self.shm = allocate_shm_pair(&self.conn, new_w, new_h);
    }

    /// Drain pending X11 events. Returns `(screen_damaged, cursor_changed)` and accumulates
    /// XDamage bounding rectangles (failing open to full-screen on overflow or display resize).
    pub fn poll_events(&mut self) -> Result<(bool, bool), ConnectionError> {
        let mut damaged = false;
        let mut cursor_changed = false;
        while let Some(ev) = self.conn.poll_for_event()? {
            match ev {
                Event::DamageNotify(d) => {
                    damaged = true;
                    if let Some((nw, nh)) = detect_damage_resize(self.width, self.height, d.geometry.width, d.geometry.height) {
                        self.handle_resize(nw, nh);
                        continue;
                    }
                    if !self.dirty_overflow {
                        self.dirty_events += 1;
                        if self.dirty_events > MAX_DIRTY_EVENTS {
                            self.dirty_overflow = true;
                            self.dirty_rect = None;
                        } else {
                            self.dirty_rect = merge_dirty_rect(
                                self.dirty_rect,
                                d.area.x,
                                d.area.y,
                                d.area.width,
                                d.area.height,
                                self.width,
                                self.height,
                            );
                        }
                    }
                }
                Event::XfixesCursorNotify(_) => cursor_changed = true,
                _ => {}
            }
        }
        if damaged {
            if let Some(d) = self.damage {
                let _ = self.conn.damage_subtract(d, 0u32, 0u32);
                let _ = self.conn.flush();
            }
        }
        Ok((damaged, cursor_changed))
    }

    /// Zero-copy read-only view of the active double-buffered SHM frame (`width * height * 4` BGRA8).
    pub fn active_shm_bgra(&self) -> Option<&[u8]> {
        if !self.shm_has_prev {
            return None;
        }
        let expected = (self.width as usize)
            .checked_mul(self.height as usize)?
            .checked_mul(4)?;
        let pair = self.shm.as_ref()?;
        let slice = pair[self.shm_idx].as_slice();
        if slice.len() >= expected {
            Some(&slice[..expected])
        } else {
            None
        }
    }

    /// Capture the screen using double-buffered MIT-SHM (zero full-frame copies on the 1:1 path),
    /// falling back to `GetImage` into `out_bgra` if SHM is unavailable.
    /// When `skip_if_unchanged` is true, diffs directly against the previous committed frame
    /// (only `r` on partial XDamage, or full frame otherwise) and returns `CaptureOutcome::Unchanged`
    /// without blitting or flipping if no pixels changed.
    pub fn capture_bgra(
        &mut self,
        out_bgra: &mut Vec<u8>,
        with_damage: bool,
        skip_if_unchanged: bool,
    ) -> Result<CaptureOutcome, String> {
        let expected = (self.width as usize) * (self.height as usize) * 4;
        let rect = self.dirty_rect.take();
        let overflow = self.dirty_overflow;
        self.dirty_events = 0;
        self.dirty_overflow = false;
        let partial_rect = if with_damage && self.damage.is_some() && !overflow {
            rect.filter(|&r| should_use_partial_capture(r, self.width, self.height))
        } else {
            None
        };

        if let Some(ref mut pair) = self.shm {
            let cur_idx = self.shm_idx;
            let next_idx = 1 - cur_idx;

            // Partial XDamage capture into staging SHM slot; diff & blit only `r` into active slot.
            if self.shm_has_prev
                && let Some(r) = partial_rect
            {
                let partial_bytes = (r.w as usize) * (r.h as usize) * 4;
                if partial_bytes <= pair[next_idx].len && expected <= pair[cur_idx].len {
                    if let Ok(cookie) = self.conn.shm_get_image(
                        self.root,
                        r.x as i16,
                        r.y as i16,
                        r.w as u16,
                        r.h as u16,
                        !0u32,
                        ImageFormat::Z_PIXMAP.into(),
                        pair[next_idx].seg,
                        0,
                    ) {
                        if cookie.reply().is_ok() {
                            let (first, second) = pair.split_at_mut(1);
                            let (active_buf, staging_buf) = if cur_idx == 0 {
                                (&mut first[0], &second[0])
                            } else {
                                (&mut second[0], &first[0])
                            };
                            let staging = &staging_buf.as_slice()[..partial_bytes];
                            if skip_if_unchanged
                                && !rect_diff_bgra(
                                    staging,
                                    r,
                                    &active_buf.as_slice()[..expected],
                                    self.width,
                                    self.height,
                                )
                            {
                                return Ok(CaptureOutcome::Unchanged);
                            }
                            if blit_rect_bgra(
                                staging,
                                r,
                                &mut active_buf.as_mut_slice()[..expected],
                                self.width,
                                self.height,
                            ) {
                                // Invalidate any stale GetImage buffer so a later SHM fallback
                                // always performs a clean full-screen capture.
                                out_bgra.clear();
                                return Ok(CaptureOutcome::Frame {
                                    result: CaptureResult { dirty: Some(r) },
                                    used_shm: true,
                                });
                            }
                        }
                    }
                }
            }

            // Full-screen MIT-SHM capture into the alternate slot; diff in place and flip on change.
            if expected <= pair[next_idx].len {
                if let Ok(cookie) = self.conn.shm_get_image(
                    self.root,
                    0,
                    0,
                    self.width as u16,
                    self.height as u16,
                    !0u32,
                    ImageFormat::Z_PIXMAP.into(),
                    pair[next_idx].seg,
                    0,
                ) {
                    if cookie.reply().is_ok() {
                        if skip_if_unchanged
                            && self.shm_has_prev
                            && expected <= pair[cur_idx].len
                            && !crate::diff::has_dirty_tile(
                                &pair[cur_idx].as_slice()[..expected],
                                &pair[next_idx].as_slice()[..expected],
                                self.width as usize,
                                self.height as usize,
                            )
                        {
                            return Ok(CaptureOutcome::Unchanged);
                        }
                        self.shm_idx = next_idx;
                        self.shm_has_prev = true;
                        // Invalidate any stale GetImage buffer so a later SHM fallback
                        // always performs a clean full-screen capture.
                        out_bgra.clear();
                        return Ok(CaptureOutcome::Frame {
                            result: CaptureResult { dirty: None },
                            used_shm: true,
                        });
                    }
                }
            }
        }

        // Fallback to standard GetImage (copies into `out_bgra`).
        self.shm_has_prev = false;
        if out_bgra.len() == expected
            && let Some(r) = partial_rect
        {
            let partial_bytes = (r.w as usize) * (r.h as usize) * 4;
            if let Ok(cookie) = self.conn.get_image(
                ImageFormat::Z_PIXMAP,
                self.root,
                r.x as i16,
                r.y as i16,
                r.w as u16,
                r.h as u16,
                !0u32,
            ) {
                if let Ok(reply) = cookie.reply() {
                    if reply.data.len() >= partial_bytes {
                        if skip_if_unchanged
                            && !rect_diff_bgra(
                                &reply.data[..partial_bytes],
                                r,
                                out_bgra,
                                self.width,
                                self.height,
                            )
                        {
                            return Ok(CaptureOutcome::Unchanged);
                        }
                        if blit_rect_bgra(
                            &reply.data[..partial_bytes],
                            r,
                            out_bgra,
                            self.width,
                            self.height,
                        ) {
                            return Ok(CaptureOutcome::Frame {
                                result: CaptureResult { dirty: Some(r) },
                                used_shm: false,
                            });
                        }
                    }
                }
            }
        }

        let reply = self
            .conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                self.root,
                0,
                0,
                self.width as u16,
                self.height as u16,
                !0u32,
            )
            .map_err(|e| format!("x11 get_image: {e}"))?
            .reply()
            .map_err(|e| format!("x11 get_image reply: {e}"))?;
        if reply.data.len() < expected {
            return Err(format!(
                "x11 get_image short buffer: {} < {}",
                reply.data.len(),
                expected
            ));
        }
        out_bgra.resize(expected, 0);
        out_bgra.copy_from_slice(&reply.data[..expected]);
        Ok(CaptureOutcome::Frame {
            result: CaptureResult { dirty: None },
            used_shm: false,
        })
    }

    /// Refresh XFixes cursor shape/image (only called on first frame or `XfixesCursorNotify`).
    /// Returns optional message 11 payload if a new custom cursor image should be emitted.
    fn refresh_cursor_shape(&mut self) -> Option<Vec<u8>> {
        self.cursor_shape_loaded = true;
        if !self.has_xfixes {
            return None;
        }
        let img = self.conn.xfixes_get_cursor_image_and_name().ok()?.reply().ok()?;
        let name = String::from_utf8_lossy(&img.name).to_string();
        let cw = img.width as u32;
        let ch = img.height as u32;
        let hot_x = img.xhot as i32;
        let hot_y = img.yhot as i32;
        let rgba = cursor_image::argb32_premul_to_rgba(&img.cursor_image);
        self.cached_cw = cw;
        self.cached_ch = ch;
        self.cached_hot_x = hot_x;
        self.cached_hot_y = hot_y;
        self.cached_rgba = rgba;

        if let Some(std_shape) = map_xcursor_name(&name) {
            self.cached_shape = std_shape.to_string();
            return None;
        }
        if cw > 0 && ch > 0 {
            let any_visible = self.cached_rgba.chunks_exact(4).any(|px| px[3] > 0);
            if !any_visible {
                self.cached_shape = "none".to_string();
                return None;
            }
            if let Some(head) = cursor_image::points(
                (cw, ch),
                (hot_x.max(0) as u32, hot_y.max(0) as u32),
                1.0,
            ) {
                if let Some(png) = cursor_image::encode_png(&self.cached_rgba, cw, ch) {
                    if let Some((id, payload)) = cursor_image::payload(head, &self.cached_rgba, &png)
                    {
                        let custom = format!("custom:{id}");
                        self.cached_shape = custom;
                        if !self.sent_cursor_ids.contains(&id) {
                            if self.sent_cursor_ids.len() >= 128 {
                                self.sent_cursor_ids.clear();
                            }
                            self.sent_cursor_ids.insert(id);
                            return Some(payload);
                        }
                        return None;
                    }
                }
            }
        }
        self.cached_shape = "default".to_string();
        None
    }

    /// Query pointer position (lightweight `query_pointer`) and optionally refresh XFixes cursor shape.
    /// When `only_if_changed` is true, returns `None` if `(x, y, shape)` is unchanged and no new custom image arrived.
    pub fn query_cursor(&mut self, refresh_shape: bool, only_if_changed: bool) -> Option<CursorInfo> {
        let custom_payload = if refresh_shape || !self.cursor_shape_loaded {
            self.refresh_cursor_shape()
        } else {
            None
        };
        let ptr_reply = self.conn.query_pointer(self.root).ok()?.reply().ok()?;
        let x = (ptr_reply.root_x as f64 / (self.width.max(1) as f64)).clamp(0.0, 1.0);
        let y = (ptr_reply.root_y as f64 / (self.height.max(1) as f64)).clamp(0.0, 1.0);

        if only_if_changed && custom_payload.is_none() {
            if let Some((lx, ly, ref ls)) = self.last_cursor {
                if (lx - x).abs() < 1e-5 && (ly - y).abs() < 1e-5 && ls == &self.cached_shape {
                    return None;
                }
            }
        }
        self.last_cursor = Some((x, y, self.cached_shape.clone()));
        Some(CursorInfo {
            x,
            y,
            shape: self.cached_shape.clone(),
            custom_payload,
            rgba: self.cached_rgba.clone(),
            width: self.cached_cw,
            height: self.cached_ch,
            hot_x: self.cached_hot_x,
            hot_y: self.cached_hot_y,
        })
    }
}

impl Drop for X11Capture {
    fn drop(&mut self) {
        if let Some(ref pair) = self.shm {
            for shm in pair {
                shm.detach(&self.conn);
            }
        }
        if let Some(d) = self.damage {
            let _ = self.conn.damage_destroy(d);
            let _ = self.conn.flush();
        }
    }
}

/// Map common X11 cursor theme names to CSS cursor names accepted by `source.ts` (`CURSOR_SHAPE`).
fn map_xcursor_name(name: &str) -> Option<&'static str> {
    match name {
        "left_ptr" | "default" | "arrow" | "top_left_arrow" => Some("default"),
        "xterm" | "text" | "ibeam" => Some("text"),
        "hand2" | "hand1" | "pointer" | "pointing_hand" => Some("pointer"),
        "fleur" | "move" | "all-scroll" | "size_all" => Some("move"),
        "crosshair" | "cross" | "tcross" | "plus" => Some("crosshair"),
        "watch" | "wait" => Some("wait"),
        "left_ptr_watch" | "progress" | "half-busy" => Some("progress"),
        "not-allowed" | "crossed_circle" | "no-drop" | "forbidden" => Some("not-allowed"),
        "grab" | "openhand" => Some("grab"),
        "grabbing" | "closedhand" => Some("grabbing"),
        "sb_h_double_arrow" | "ew-resize" | "col-resize" | "size_hor" | "e-resize" | "w-resize" => {
            Some("ew-resize")
        }
        "sb_v_double_arrow" | "ns-resize" | "row-resize" | "size_ver" | "n-resize" | "s-resize" => {
            Some("ns-resize")
        }
        "nesw-resize" | "size_bdiag" | "top_right_corner" | "bottom_left_corner" => {
            Some("nesw-resize")
        }
        "nwse-resize" | "size_fdiag" | "top_left_corner" | "bottom_right_corner" => {
            Some("nwse-resize")
        }
        "copy" | "dnd-copy" => Some("copy"),
        "alias" | "dnd-link" => Some("alias"),
        "context-menu" => Some("context-menu"),
        "help" | "question_arrow" => Some("help"),
        "zoom-in" => Some("zoom-in"),
        "zoom-out" => Some("zoom-out"),
        "none" | "blank" => Some("none"),
        _ => None,
    }
}

struct ClipState {
    next_seq: u64,
    pending_claim: Option<(u64, Vec<u8>)>,
    claimed_seq: u64,
    claimed_ok: bool,
    delivered_seq: u64,
    lost_seq: u64,
    closed: bool,
}

struct ClipAtoms {
    clipboard: Atom,
    targets: Atom,
    timestamp: Atom,
    utf8_string: Atom,
    string: Atom,
    text: Atom,
    utf8_mime: Atom,
    plain_mime: Atom,
}

impl ClipAtoms {
    fn intern(conn: &RustConnection) -> Option<Self> {
        let get = |name: &[u8]| conn.intern_atom(false, name).ok()?.reply().ok().map(|r| r.atom);
        Some(Self {
            clipboard: get(b"CLIPBOARD")?,
            targets: get(b"TARGETS")?,
            timestamp: get(b"TIMESTAMP")?,
            utf8_string: get(b"UTF8_STRING")?,
            string: AtomEnum::STRING.into(),
            text: get(b"TEXT")?,
            utf8_mime: get(b"text/plain;charset=utf-8")?,
            plain_mime: get(b"text/plain")?,
        })
    }

    fn is_text_target(&self, target: Atom) -> bool {
        target == self.utf8_string
            || target == self.string
            || target == self.text
            || target == self.utf8_mime
            || target == self.plain_mime
    }
}

/// Self-contained ICCCM X11 `CLIPBOARD` selection owner running on its own dedicated X11 connection
/// and event thread (polled via `libc::poll` alongside a non-blocking wake pipe).
struct X11ClipboardOwner {
    shared: Arc<(Mutex<ClipState>, Condvar)>,
    wake_tx: UnixStream,
    thread: Option<thread::JoinHandle<()>>,
}

impl X11ClipboardOwner {
    fn start() -> Result<Self, String> {
        let (conn, screen_num) =
            RustConnection::connect(None).map_err(|e| format!("x11 clipboard connect: {e}"))?;
        let root = conn.setup().roots[screen_num].root;
        let clip_win = conn
            .generate_id()
            .map_err(|e| format!("x11 clipboard window id: {e}"))?;
        conn.create_window(
            0,
            clip_win,
            root,
            0,
            0,
            1,
            1,
            0,
            WindowClass::INPUT_ONLY,
            0,
            &CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
        )
        .map_err(|e| format!("x11 clipboard create_window: {e}"))?
        .check()
        .map_err(|e| format!("x11 clipboard create_window check: {e}"))?;
        let atoms = ClipAtoms::intern(&conn).ok_or_else(|| "x11 clipboard intern atoms failed".to_string())?;
        let (wake_rx, wake_tx) =
            UnixStream::pair().map_err(|e| format!("x11 clipboard wake pipe: {e}"))?;
        let _ = wake_rx.set_nonblocking(true);
        let _ = wake_tx.set_nonblocking(true);

        let shared = Arc::new((
            Mutex::new(ClipState {
                next_seq: 0,
                pending_claim: None,
                claimed_seq: 0,
                claimed_ok: false,
                delivered_seq: 0,
                lost_seq: 0,
                closed: false,
            }),
            Condvar::new(),
        ));
        let shared_worker = Arc::clone(&shared);
        let thread = thread::spawn(move || {
            Self::run_loop(conn, clip_win, atoms, wake_rx, shared_worker);
        });
        Ok(Self {
            shared,
            wake_tx,
            thread: Some(thread),
        })
    }

    fn run_loop(
        conn: RustConnection,
        clip_win: Window,
        atoms: ClipAtoms,
        mut wake_rx: UnixStream,
        shared: Arc<(Mutex<ClipState>, Condvar)>,
    ) {
        let mut current_seq: u64 = 0;
        let mut current_text: Vec<u8> = Vec::new();
        let mut drain = [0u8; 64];

        'outer: loop {
            while wake_rx.read(&mut drain).is_ok_and(|n| n > 0) {}

            let (closed, pending) = {
                let mut st = shared.0.lock().unwrap();
                (st.closed, st.pending_claim.take())
            };
            if closed {
                break;
            }
            if let Some((seq, bytes)) = pending {
                let prev_seq = current_seq;
                let prev_text = std::mem::replace(&mut current_text, bytes);
                current_seq = seq;
                let ok = conn
                    .set_selection_owner(clip_win, atoms.clipboard, CURRENT_TIME)
                    .is_ok()
                    && conn.flush().is_ok()
                    && conn
                        .get_selection_owner(atoms.clipboard)
                        .ok()
                        .and_then(|c| c.reply().ok())
                        .is_some_and(|r| r.owner == clip_win);
                if !ok {
                    current_seq = prev_seq;
                    current_text = prev_text;
                }
                let mut st = shared.0.lock().unwrap();
                st.claimed_seq = seq;
                st.claimed_ok = ok;
                shared.1.notify_all();
            }

            loop {
                match conn.poll_for_event() {
                    Ok(Some(Event::SelectionRequest(req))) => {
                        let send_notify = |property: Atom| {
                            let notify = SelectionNotifyEvent {
                                response_type: SELECTION_NOTIFY_EVENT,
                                sequence: 0,
                                time: req.time,
                                requestor: req.requestor,
                                selection: req.selection,
                                target: req.target,
                                property,
                            };
                            conn.send_event(false, req.requestor, EventMask::NO_EVENT, notify)
                        };
                        if req.selection != atoms.clipboard {
                            let _ = send_notify(0);
                            let _ = conn.flush();
                            continue;
                        }
                        let prop = if req.property == 0 { req.target } else { req.property };
                        if req.target == atoms.targets {
                            let list: [u32; 7] = [
                                atoms.targets,
                                atoms.timestamp,
                                atoms.utf8_string,
                                atoms.string,
                                atoms.text,
                                atoms.utf8_mime,
                                atoms.plain_mime,
                            ];
                            let ok = conn
                                .change_property32(
                                    PropMode::REPLACE,
                                    req.requestor,
                                    prop,
                                    AtomEnum::ATOM,
                                    &list,
                                )
                                .is_ok()
                                && send_notify(prop).is_ok()
                                && conn.flush().is_ok();
                            if !ok {
                                let _ = send_notify(0);
                                let _ = conn.flush();
                            }
                        } else if req.target == atoms.timestamp {
                            let ok = conn
                                .change_property32(
                                    PropMode::REPLACE,
                                    req.requestor,
                                    prop,
                                    AtomEnum::INTEGER,
                                    &[0u32],
                                )
                                .is_ok()
                                && send_notify(prop).is_ok()
                                && conn.flush().is_ok();
                            if !ok {
                                let _ = send_notify(0);
                                let _ = conn.flush();
                            }
                        } else if atoms.is_text_target(req.target) {
                            let delivered = conn
                                .change_property8(
                                    PropMode::REPLACE,
                                    req.requestor,
                                    prop,
                                    req.target,
                                    &current_text,
                                )
                                .ok()
                                .and_then(|c| c.check().ok())
                                .is_some()
                                && send_notify(prop)
                                    .ok()
                                    .and_then(|c| c.check().ok())
                                    .is_some()
                                && conn.flush().is_ok()
                                && conn
                                    .get_input_focus()
                                    .ok()
                                    .and_then(|c| c.reply().ok())
                                    .is_some();
                            if delivered && current_seq > 0 {
                                let mut st = shared.0.lock().unwrap();
                                if current_seq > st.delivered_seq {
                                    st.delivered_seq = current_seq;
                                }
                                shared.1.notify_all();
                            } else if !delivered {
                                let _ = send_notify(0);
                                let _ = conn.flush();
                            }
                        } else {
                            let _ = send_notify(0);
                            let _ = conn.flush();
                        }
                    }
                    Ok(Some(Event::SelectionClear(_))) => {
                        if current_seq > 0 {
                            let mut st = shared.0.lock().unwrap();
                            if current_seq > st.lost_seq {
                                st.lost_seq = current_seq;
                            }
                            shared.1.notify_all();
                        }
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => break,
                    Err(_) => break 'outer,
                }
            }

            let mut fds = [
                libc::pollfd {
                    fd: conn.stream().as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: wake_rx.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let rc = unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) };
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() != std::io::ErrorKind::Interrupted {
                    break;
                }
            }
        }

        let mut st = shared.0.lock().unwrap();
        st.closed = true;
        shared.1.notify_all();
    }

    fn claim(
        &mut self,
        text: Vec<u8>,
        timeout: Duration,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Option<u64> {
        let seq = {
            let mut st = self.shared.0.lock().unwrap();
            if st.closed {
                return None;
            }
            st.next_seq += 1;
            let seq = st.next_seq;
            st.pending_claim = Some((seq, text));
            seq
        };
        let _ = self.wake_tx.write(&[1u8]);
        let deadline = Instant::now() + timeout;
        let mut st = self.shared.0.lock().unwrap();
        while !st.closed && st.claimed_seq < seq {
            if is_cancelled() || Instant::now() >= deadline {
                return None;
            }
            let wait = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(25));
            let (guard, _) = self.shared.1.wait_timeout(st, wait).unwrap();
            st = guard;
        }
        if !st.closed && st.claimed_seq >= seq && st.claimed_ok {
            Some(seq)
        } else {
            None
        }
    }

    fn wait_delivered(
        &self,
        seq: u64,
        timeout: Duration,
        is_cancelled: &dyn Fn() -> bool,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        let mut st = self.shared.0.lock().unwrap();
        while !st.closed && st.delivered_seq < seq && st.lost_seq < seq {
            if is_cancelled() || Instant::now() >= deadline {
                return false;
            }
            let wait = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(25));
            let (guard, _) = self.shared.1.wait_timeout(st, wait).unwrap();
            st = guard;
        }
        st.delivered_seq >= seq
    }
}

impl Drop for X11ClipboardOwner {
    fn drop(&mut self) {
        {
            let mut st = self.shared.0.lock().unwrap();
            st.closed = true;
            self.shared.1.notify_all();
        }
        let _ = self.wake_tx.write(&[1u8]);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

/// Persistent XTest input driver with 16-slot LRU Unicode keycode pool and ICCCM clipboard owner.
pub struct X11InputDriver {
    conn: RustConnection,
    root: Window,
    width: u32,
    height: u32,
    pool: SpareKeyPool,
    leases: KeyLeases,
    clipboard: Option<X11ClipboardOwner>,
}

impl X11InputDriver {
    pub fn open(width: u32, height: u32) -> Result<Self, String> {
        let (conn, screen_num) =
            RustConnection::connect(None).map_err(|e| format!("x11 input connect: {e}"))?;
        let root = conn.setup().roots[screen_num].root;
        let leases = KeyLeases::open(&conn, root)?;
        let min_kc = conn.setup().min_keycode;
        let max_kc = conn.setup().max_keycode;
        let count = max_kc.saturating_sub(min_kc).saturating_add(1);

        let mut unused = Vec::new();
        if let Ok(cookie) = conn.get_keyboard_mapping(min_kc, count) {
            if let Ok(reply) = cookie.reply() {
                let step = reply.keysyms_per_keycode.max(1) as usize;
                for i in (0..count as usize).rev() {
                    let start = i * step;
                    let end = (start + step).min(reply.keysyms.len());
                    if reply.keysyms[start..end].iter().all(|&ks| ks == 0) {
                        unused.push(min_kc.saturating_add(i as u8));
                    }
                }
            }
        }

        Ok(Self {
            conn,
            root,
            width: width.max(1),
            height: height.max(1),
            pool: SpareKeyPool::new(&unused),
            leases,
            clipboard: None,
        })
    }

    pub fn set_size(&mut self, width: u32, height: u32) {
        self.width = width.max(1);
        self.height = height.max(1);
    }

    /// Claims X11 `CLIPBOARD` with `text`, sends XTest `Ctrl+V` (preserving client-held Ctrl if
    /// `ctrl_already_held` is true), and waits until the recipient actually requests and receives
    /// the clipboard payload via ICCCM `SelectionRequest` -> `SelectionNotify`.
    pub fn apply_paste(
        &mut self,
        text: &str,
        timeout: Duration,
        ctrl_already_held: bool,
        is_cancelled: &dyn Fn() -> bool,
    ) -> bool {
        if text.is_empty() || is_cancelled() {
            return false;
        }
        if self.clipboard.is_none() {
            match X11ClipboardOwner::start() {
                Ok(owner) => self.clipboard = Some(owner),
                Err(_) => return false,
            }
        }
        let owner = self.clipboard.as_mut().unwrap();
        let seq = match owner.claim(
            text.as_bytes().to_vec(),
            Duration::from_millis(1000),
            is_cancelled,
        ) {
            Some(seq) => seq,
            None => return false,
        };
        // Send XTest Ctrl+V (evdev 29 = ControlLeft -> keycode 37, evdev 47 = KeyV -> keycode 55).
        let ctrl_kc: u8 = 29 + 8;
        let v_kc: u8 = 47 + 8;
        let sent = (ctrl_already_held
            || self
                .conn
                .xtest_fake_input(KEY_PRESS_EVENT, ctrl_kc, CURRENT_TIME, self.root, 0, 0, 0)
                .is_ok())
            && self
                .conn
                .xtest_fake_input(KEY_PRESS_EVENT, v_kc, CURRENT_TIME, self.root, 0, 0, 0)
                .is_ok()
            && self
                .conn
                .xtest_fake_input(KEY_RELEASE_EVENT, v_kc, CURRENT_TIME, self.root, 0, 0, 0)
                .is_ok()
            && (ctrl_already_held
                || self
                    .conn
                    .xtest_fake_input(KEY_RELEASE_EVENT, ctrl_kc, CURRENT_TIME, self.root, 0, 0, 0)
                    .is_ok())
            && self.conn.flush().is_ok()
            && self
                .conn
                .get_input_focus()
                .ok()
                .and_then(|c| c.reply().ok())
                .is_some();
        if !sent {
            return false;
        }
        self.clipboard
            .as_ref()
            .unwrap()
            .wait_delivered(seq, timeout, is_cancelled)
    }

    fn point(&self, x: f64, y: f64) -> (i16, i16) {
        scale_pointer_point(x, y, self.width, self.height)
    }

    fn x11_button(button: u8) -> u8 {
        match button {
            0 => 1, // left
            1 => 2, // middle
            2 => 3, // right
            _ => 1,
        }
    }

    pub fn apply(&mut self, op: &InputOp, is_cancelled: &dyn Fn() -> bool) {
        match op {
            InputOp::Mouse {
                kind,
                x,
                y,
                button,
                dx,
                dy,
                relative,
            } => match kind {
                MouseKind::Move => {
                    if *relative {
                        let rdx = dx.unwrap_or(0.0).round() as i16;
                        let rdy = dy.unwrap_or(0.0).round() as i16;
                        if rdx != 0 || rdy != 0 {
                            let _ = self.conn.xtest_fake_input(
                                MOTION_NOTIFY_EVENT,
                                1,
                                CURRENT_TIME,
                                self.root,
                                rdx,
                                rdy,
                                0,
                            );
                        }
                    } else {
                        let (px, py) = self.point(*x, *y);
                        let _ = self.conn.xtest_fake_input(
                            MOTION_NOTIFY_EVENT,
                            0,
                            CURRENT_TIME,
                            self.root,
                            px,
                            py,
                            0,
                        );
                    }
                    let _ = self.conn.flush();
                }
                MouseKind::Down | MouseKind::Up => {
                    if !*relative {
                        let (px, py) = self.point(*x, *y);
                        let _ = self.conn.xtest_fake_input(
                            MOTION_NOTIFY_EVENT,
                            0,
                            CURRENT_TIME,
                            self.root,
                            px,
                            py,
                            0,
                        );
                    }
                    let ev = if matches!(kind, MouseKind::Down) {
                        BUTTON_PRESS_EVENT
                    } else {
                        BUTTON_RELEASE_EVENT
                    };
                    let _ = self.conn.xtest_fake_input(
                        ev,
                        Self::x11_button(*button),
                        CURRENT_TIME,
                        self.root,
                        0,
                        0,
                        0,
                    );
                    let _ = self.conn.flush();
                }
            },
            InputOp::Wheel { x, y, dx, dy } => {
                if *x >= 0.0 && *y >= 0.0 {
                    let (px, py) = self.point(*x, *y);
                    let _ = self.conn.xtest_fake_input(
                        MOTION_NOTIFY_EVENT,
                        0,
                        CURRENT_TIME,
                        self.root,
                        px,
                        py,
                        0,
                    );
                }
                let emit_clicks = |conn: &RustConnection, root: Window, btn: u8, count: i32| {
                    for _ in 0..count.min(20) {
                        let _ = conn.xtest_fake_input(BUTTON_PRESS_EVENT, btn, CURRENT_TIME, root, 0, 0, 0);
                        let _ = conn.xtest_fake_input(BUTTON_RELEASE_EVENT, btn, CURRENT_TIME, root, 0, 0, 0);
                    }
                };
                let vy = dy.trunc() as i32;
                if vy != 0 {
                    emit_clicks(&self.conn, self.root, if vy > 0 { 5 } else { 4 }, vy.abs());
                }
                let vx = dx.trunc() as i32;
                if vx != 0 {
                    emit_clicks(&self.conn, self.root, if vx > 0 { 7 } else { 6 }, vx.abs());
                }
                let _ = self.conn.flush();
            }
            InputOp::Key { evdev, down } => {
                let kc = evdev.saturating_add(8);
                if kc <= 255 {
                    let ev = if *down { KEY_PRESS_EVENT } else { KEY_RELEASE_EVENT };
                    let _ = self.conn.xtest_fake_input(ev, kc as u8, CURRENT_TIME, self.root, 0, 0, 0);
                    let _ = self.conn.flush();
                }
            }
            InputOp::Text { text } => {
                for ch in text.chars() {
                    if is_cancelled() {
                        break;
                    }
                    let keysym = unicode_to_keysym(ch);
                    while let Some((kc, needs_remap)) = self.pool.acquire(keysym) {
                        if needs_remap {
                            match self.leases.map(&self.conn, kc, keysym) {
                                Ok(true) => {}
                                Ok(false) => { self.pool.retire(kc); continue; }
                                Err(error) => {
                                    self.pool.retire(kc);
                                    eprintln!("X11 input: could not map a keycode: {error}");
                                    break;
                                }
                            }
                        }
                        let _ = self.conn.xtest_fake_input(KEY_PRESS_EVENT, kc, CURRENT_TIME, self.root, 0, 0, 0);
                        let _ = self.conn.xtest_fake_input(KEY_RELEASE_EVENT, kc, CURRENT_TIME, self.root, 0, 0, 0);
                        let _ = self.conn.flush();
                        break;
                    }
                }
            }
            InputOp::Paste { text, .. } => {
                let _ = self.apply_paste(text, Duration::from_millis(3000), false, is_cancelled);
            }
        }
    }

    pub fn release(&mut self, keys: &[u32], buttons: &[u8]) {
        for &evdev in keys {
            let kc = evdev.saturating_add(8);
            if kc <= 255 {
                let _ = self.conn.xtest_fake_input(
                    KEY_RELEASE_EVENT,
                    kc as u8,
                    CURRENT_TIME,
                    self.root,
                    0,
                    0,
                    0,
                );
            }
        }
        for &btn in buttons {
            let _ = self.conn.xtest_fake_input(
                BUTTON_RELEASE_EVENT,
                Self::x11_button(btn),
                CURRENT_TIME,
                self.root,
                0,
                0,
                0,
            );
        }
        if let Err(error) = self.leases.release(&self.conn) {
            eprintln!("X11 input: could not restore keycodes: {error}");
        }
        let _ = self.conn.flush();
    }
}

/// Maps normalized pointer coordinates `(0.0..=1.0)` into root-window pixel coordinates.
pub fn scale_pointer_point(x: f64, y: f64, width: u32, height: u32) -> (i16, i16) {
    let w = width.max(1);
    let h = height.max(1);
    let px = (x.clamp(0.0, 1.0) * (w.saturating_sub(1) as f64)).round() as i16;
    let py = (y.clamp(0.0, 1.0) * (h.saturating_sub(1) as f64)).round() as i16;
    (px, py)
}

fn unicode_to_keysym(ch: char) -> u32 {
    match ch {
        '\n' | '\r' => 0xff0d, // Return
        '\t' => 0xff09,        // Tab
        '\x08' => 0xff08,      // BackSpace
        c if (0x20..=0x7e).contains(&(c as u32)) => c as u32,
        c => 0x0100_0000 | (c as u32),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use x11rb::protocol::xproto::InputFocus;

    static CLIP_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn live_xvfb_test_enabled() -> bool {
        std::env::var("STILLFAIL_SCREEN_LINUX_XVFB_TEST").as_deref() == Ok("1")
            && !std::env::var("DISPLAY").unwrap_or_default().trim().is_empty()
    }

    fn read_clipboard_once(conn: &RustConnection, win: Window, clipboard: Atom, utf8: Atom, prop: Atom) -> Option<Vec<u8>> {
        let _ = conn.delete_property(win, prop);
        conn.convert_selection(win, clipboard, utf8, prop, CURRENT_TIME).ok()?;
        conn.flush().ok()?;
        let deadline = Instant::now() + Duration::from_millis(2000);
        while Instant::now() < deadline {
            if let Ok(Some(Event::SelectionNotify(ev))) = conn.poll_for_event() {
                if ev.property == 0 {
                    return None;
                }
                let reply = conn
                    .get_property(true, win, prop, AtomEnum::ANY, 0, 1024 * 64)
                    .ok()?
                    .reply()
                    .ok()?;
                return Some(reply.value);
            }
            thread::sleep(Duration::from_millis(5));
        }
        None
    }

    #[test]
    fn dirty_rect_merges_clamps_and_triggers_partial_threshold() {
        let mut acc = None;
        acc = merge_dirty_rect(acc, -10, 20, 50, 30, 1920, 1080);
        assert_eq!(acc, Some(DirtyRect { x: 0, y: 20, w: 40, h: 30 }));
        acc = merge_dirty_rect(acc, 100, 10, 60, 80, 1920, 1080);
        assert_eq!(acc, Some(DirtyRect { x: 0, y: 10, w: 160, h: 80 }));
        assert!(should_use_partial_capture(acc.unwrap(), 1920, 1080));

        // Large rect (> 60% of display) fails open to full-screen capture.
        let huge = merge_dirty_rect(None, 0, 0, 1920, 900, 1920, 1080).unwrap();
        assert!(!should_use_partial_capture(huge, 1920, 1080));
    }

    #[test]
    fn blit_rect_bgra_updates_only_damaged_subregion() {
        let (sw, sh) = (8u32, 6u32);
        let mut frame = vec![10u8; (sw * sh * 4) as usize];
        let rect = DirtyRect { x: 2, y: 1, w: 3, h: 2 };
        let patch = vec![99u8; (rect.w * rect.h * 4) as usize];
        assert!(blit_rect_bgra(&patch, rect, &mut frame, sw, sh));
        for y in 0..sh {
            for x in 0..sw {
                let off = ((y * sw + x) * 4) as usize;
                let inside = x >= 2 && x < 5 && y >= 1 && y < 3;
                assert_eq!(frame[off], if inside { 99 } else { 10 });
            }
        }
    }

    #[test]
    fn damage_geometry_change_detects_x11_shrink_and_resize() {
        assert_eq!(detect_damage_resize(1920, 1080, 1920, 1080), None);
        assert_eq!(detect_damage_resize(1920, 1080, 1280, 720), Some((1280, 720)));
        assert_eq!(detect_damage_resize(1920, 1080, 1, 1), None);
        assert_eq!(detect_damage_resize(1920, 1080, 0, 720), None);
    }

    #[test]
    fn pointer_mapping_tracks_resized_root_window() {
        assert_eq!(scale_pointer_point(0.5, 0.5, 1920, 1080), (960, 540));
        assert_eq!(scale_pointer_point(0.5, 0.5, 1280, 720), (640, 360));
    }

    #[test]
    fn paste_delayed_consumer_preserves_order_and_control_chars() {
        if !live_xvfb_test_enabled() {
            return;
        }
        let _guard = CLIP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (conn, screen_num) = RustConnection::connect(None).expect("connect X11");
        let root = conn.setup().roots[screen_num].root;
        let win = conn.generate_id().expect("window id");
        conn.create_window(
            0,
            win,
            root,
            0,
            0,
            200,
            200,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &CreateWindowAux::new().event_mask(EventMask::KEY_PRESS | EventMask::PROPERTY_CHANGE),
        )
        .unwrap()
        .check()
        .unwrap();
        conn.map_window(win).unwrap().check().unwrap();
        conn.set_input_focus(InputFocus::POINTER_ROOT, win, CURRENT_TIME)
            .unwrap()
            .check()
            .unwrap();
        conn.flush().unwrap();

        let clipboard = conn.intern_atom(false, b"CLIPBOARD").unwrap().reply().unwrap().atom;
        let utf8 = conn.intern_atom(false, b"UTF8_STRING").unwrap().reply().unwrap().atom;
        let prop = conn.intern_atom(false, b"STILLFAIL_TEST_PASTE").unwrap().reply().unwrap().atom;

        let driver_thread = thread::spawn(|| {
            let mut driver = X11InputDriver::open(1280, 900).expect("open X11InputDriver");
            let never = || false;
            let ok1 = driver.apply_paste("A\r\n1\t\x08", Duration::from_millis(3000), false, &never);
            let ok2 = driver.apply_paste("B\r\n2\t\x08", Duration::from_millis(3000), false, &never);
            (ok1, ok2)
        });

        let mut received: Vec<String> = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while received.len() < 2 && Instant::now() < deadline {
            if let Ok(Some(Event::KeyPress(kp))) = conn.poll_for_event() {
                // evdev 47 (KeyV) -> X11 keycode 55
                if kp.detail == 47 + 8 {
                    // Simulate delayed app processing Ctrl+V before requesting CLIPBOARD.
                    thread::sleep(Duration::from_millis(120));
                    if let Some(bytes) = read_clipboard_once(&conn, win, clipboard, utf8, prop) {
                        received.push(String::from_utf8(bytes).expect("utf8"));
                    }
                }
            } else {
                thread::sleep(Duration::from_millis(5));
            }
        }

        let (ok1, ok2) = driver_thread.join().expect("join driver thread");
        assert!(ok1, "first delayed paste must confirm delivery");
        assert!(ok2, "second delayed paste must confirm delivery");
        assert_eq!(
            received,
            vec!["A\r\n1\t\x08".to_string(), "B\r\n2\t\x08".to_string()]
        );
    }

    #[test]
    fn paste_timeout_returns_false_without_overwriting_pending_selection() {
        if !live_xvfb_test_enabled() {
            return;
        }
        let _guard = CLIP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (conn, screen_num) = RustConnection::connect(None).expect("connect X11");
        let root = conn.setup().roots[screen_num].root;
        let win = conn.generate_id().expect("window id");
        conn.create_window(
            0,
            win,
            root,
            0,
            0,
            200,
            200,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &CreateWindowAux::new().event_mask(EventMask::KEY_PRESS | EventMask::PROPERTY_CHANGE),
        )
        .unwrap()
        .check()
        .unwrap();
        conn.map_window(win).unwrap().check().unwrap();
        conn.set_input_focus(InputFocus::POINTER_ROOT, win, CURRENT_TIME)
            .unwrap()
            .check()
            .unwrap();
        conn.flush().unwrap();

        let mut driver = X11InputDriver::open(1280, 900).expect("open X11InputDriver");
        let never = || false;
        let ok = driver.apply_paste("KEEP_A", Duration::from_millis(150), false, &never);
        assert!(!ok, "paste with no clipboard consumer must time out as false");

        // Owner must remain alive and still serve KEEP_A to a late reader.
        let clipboard = conn.intern_atom(false, b"CLIPBOARD").unwrap().reply().unwrap().atom;
        let utf8 = conn.intern_atom(false, b"UTF8_STRING").unwrap().reply().unwrap().atom;
        let prop = conn.intern_atom(false, b"STILLFAIL_TEST_LATE").unwrap().reply().unwrap().atom;
        let bytes = read_clipboard_once(&conn, win, clipboard, utf8, prop).expect("late clipboard read");
        assert_eq!(String::from_utf8(bytes).unwrap(), "KEEP_A");
    }

    #[test]
    fn paste_preserves_client_held_ctrl() {
        if !live_xvfb_test_enabled() {
            return;
        }
        let _guard = CLIP_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (conn, screen_num) = RustConnection::connect(None).expect("connect X11");
        let root = conn.setup().roots[screen_num].root;
        let win = conn.generate_id().expect("window id");
        conn.create_window(
            0,
            win,
            root,
            0,
            0,
            200,
            200,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &CreateWindowAux::new().event_mask(EventMask::KEY_PRESS | EventMask::PROPERTY_CHANGE),
        )
        .unwrap()
        .check()
        .unwrap();
        conn.map_window(win).unwrap().check().unwrap();
        conn.set_input_focus(InputFocus::POINTER_ROOT, win, CURRENT_TIME)
            .unwrap()
            .check()
            .unwrap();
        conn.flush().unwrap();

        let clipboard = conn.intern_atom(false, b"CLIPBOARD").unwrap().reply().unwrap().atom;
        let utf8 = conn.intern_atom(false, b"UTF8_STRING").unwrap().reply().unwrap().atom;
        let prop = conn.intern_atom(false, b"STILLFAIL_TEST_CTRL").unwrap().reply().unwrap().atom;

        let driver_thread = thread::spawn(|| {
            let mut driver = X11InputDriver::open(1280, 900).expect("open X11InputDriver");
            let never = || false;
            driver.apply(&InputOp::Key { evdev: 29, down: true }, &never);
            let ok = driver.apply_paste("CTRL_KEEP", Duration::from_millis(3000), true, &never);
            let ctrl_still_held = driver
                .conn
                .query_keymap()
                .ok()
                .and_then(|c| c.reply().ok())
                .is_some_and(|r| r.keys[(37 / 8) as usize] & (1 << (37 % 8)) != 0);
            driver.apply(&InputOp::Key { evdev: 29, down: false }, &never);
            (ok, ctrl_still_held)
        });

        let mut received: Option<String> = None;
        let deadline = Instant::now() + Duration::from_secs(5);
        while received.is_none() && Instant::now() < deadline {
            if let Ok(Some(Event::KeyPress(kp))) = conn.poll_for_event() {
                if kp.detail == 47 + 8 {
                    if let Some(bytes) = read_clipboard_once(&conn, win, clipboard, utf8, prop) {
                        received = Some(String::from_utf8(bytes).expect("utf8"));
                    }
                }
            } else {
                thread::sleep(Duration::from_millis(5));
            }
        }

        let (ok, ctrl_still_held) = driver_thread.join().expect("join driver thread");
        assert!(ok, "paste with held Ctrl must confirm delivery");
        assert_eq!(received.as_deref(), Some("CTRL_KEEP"));
        assert!(ctrl_still_held, "ControlLeft (keycode 37) must remain held after apply_paste(ctrl_already_held=true)");
    }

    #[test]
    fn shm_fallback_to_get_image_never_reuses_stale_buffer() {
        if !live_xvfb_test_enabled() {
            return;
        }
        use x11rb::protocol::xproto::{CreateGCAux, Rectangle};

        let (draw_conn, screen_num) = RustConnection::connect(None).expect("connect X11");
        let screen = &draw_conn.setup().roots[screen_num];
        let root = screen.root;
        let w = screen.width_in_pixels;
        let h = screen.height_in_pixels;
        let gc = draw_conn.generate_id().expect("gc id");
        draw_conn
            .create_gc(gc, root, &CreateGCAux::new().foreground(screen.black_pixel))
            .unwrap()
            .check()
            .unwrap();
        let fill = |pixel: u32, rw: u16, rh: u16| {
            draw_conn
                .change_gc(
                    gc,
                    &x11rb::protocol::xproto::ChangeGCAux::new().foreground(pixel),
                )
                .unwrap();
            draw_conn
                .poly_fill_rectangle(
                    root,
                    gc,
                    &[Rectangle {
                        x: 0,
                        y: 0,
                        width: rw,
                        height: rh,
                    }],
                )
                .unwrap();
            draw_conn.flush().unwrap();
            let _ = draw_conn.get_input_focus().unwrap().reply();
        };

        // 1. Start with black root window and force a GetImage capture to populate `out_bgra`.
        fill(screen.black_pixel, w, h);
        let mut cap = X11Capture::open().expect("open X11Capture");
        let saved_shm = cap.shm.take();
        assert!(saved_shm.is_some(), "Xvfb must support MIT-SHM for this regression test");

        let mut out_bgra = Vec::new();
        let res1 = cap
            .capture_bgra(&mut out_bgra, false, false)
            .expect("GetImage(black)");
        assert_eq!(
            res1,
            CaptureOutcome::Frame {
                result: CaptureResult { dirty: None },
                used_shm: false,
            }
        );
        assert_eq!(out_bgra.len(), (w as usize) * (h as usize) * 4);
        assert_eq!(&out_bgra[..3], &[0, 0, 0]);

        // 2. Restore MIT-SHM, draw white, and capture via SHM: `out_bgra` must be cleared.
        cap.shm = saved_shm;
        fill(screen.white_pixel, w, h);
        let _ = cap.poll_events();
        let res2 = cap
            .capture_bgra(&mut out_bgra, true, true)
            .expect("MIT-SHM(white)");
        assert!(matches!(
            res2,
            CaptureOutcome::Frame { used_shm: true, .. }
        ));
        assert!(
            out_bgra.is_empty(),
            "MIT-SHM capture must clear stale GetImage out_bgra"
        );
        let shm_px = cap.active_shm_bgra().expect("active SHM pixels");
        assert_eq!(&shm_px[..3], &[255, 255, 255]);

        // 3. Draw black again (small partial damage rect), simulate SHM failure, and capture with
        //    `with_damage = true, skip_if_unchanged = true`. Must fall back to full GetImage(black),
        //    never returning Unchanged against the stale black `out_bgra` from step 1.
        fill(screen.black_pixel, 64, 64);
        let _ = cap.poll_events();
        if let Some(pair) = cap.shm.take() {
            for buf in pair {
                buf.detach(&cap.conn);
            }
        }
        let res3 = cap
            .capture_bgra(&mut out_bgra, true, true)
            .expect("GetImage fallback(black)");
        assert_eq!(
            res3,
            CaptureOutcome::Frame {
                result: CaptureResult { dirty: None },
                used_shm: false,
            }
        );
        assert_eq!(out_bgra.len(), (w as usize) * (h as usize) * 4);
        assert_eq!(&out_bgra[..3], &[0, 0, 0]);
        let _ = draw_conn.free_gc(gc);
    }
}
