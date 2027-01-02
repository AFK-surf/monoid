// Direct DXGI Desktop Duplication -> GDI BitBlt capture fallback on a dedicated windowless thread.
//
// Used when:
// - Windows.Graphics.Capture (WGC) is unavailable, fails, or stalls (e.g. Session-0 SYSTEM stations trampolined into
//   Session N, Microsoft Basic Display Adapter / QEMU -vga std, or older Windows/Server builds);
// - Running as LocalSystem on a secure desktop (Winlogon lock screen, login screen, UAC prompt) for human views.
//
// Captures native primary-display BGRA frames on demand so View's existing Scaler, region zoom/crop, H.264/H.265/JPEG
// encoders, and rate pacing work identically to WGC.
use std::sync::{
    Arc, Condvar, Mutex,
    mpsc::Sender,
};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTPUT_DESC, IDXGIAdapter,
    IDXGIDevice, IDXGIOutput, IDXGIOutput1, IDXGIOutput5, IDXGIOutputDuplication,
};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DIB_RGB_COLORS,
    DeleteDC, DeleteObject, GetDC, GetDIBits, HBITMAP, HDC, HGDIOBJ, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GetCursorInfo, GetIconInfo, HICON, ICONINFO,
};
use windows::core::Interface;

use super::desktop::{DeskGuard, active_desktop_name, attach_input_desktop};
use super::display::main_display;
use super::hdr;
use super::svc_proto;
use super::view::Msg;

/// Checks whether GDI screen DC acquisition succeeds in the current interactive session.
pub fn can_gdi_capture() -> bool {
    unsafe {
        let dc = GetDC(None);
        if dc.is_invalid() {
            return false;
        }
        let _ = ReleaseDC(None, dc);
        true
    }
}

struct Demand {
    wanted: bool,
    force: bool,
    closed: bool,
}

pub struct FallbackCapture {
    demand: Arc<(Mutex<Demand>, Condvar)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl FallbackCapture {
    pub fn start(
        tx: Sender<Msg>,
        draw_cursor: bool,
        fps: Option<u32>,
        track_desktop: bool,
        allow_secure: bool,
    ) -> FallbackCapture {
        let demand = Arc::new((Mutex::new(Demand { wanted: true, force: true, closed: false }), Condvar::new()));
        let d_bg = demand.clone();
        let interval = Duration::from_millis((1000 / fps.unwrap_or(30).clamp(1, 60)) as u64);
        let thread = std::thread::Builder::new()
            .name("fallback-cap".into())
            .spawn(move || capture_loop(d_bg, tx, draw_cursor, interval, track_desktop, allow_secure))
            .ok();
        FallbackCapture { demand, thread }
    }

    pub fn request(&self, force: bool) {
        let (lock, cvar) = &*self.demand;
        let mut st = lock.lock().unwrap();
        st.wanted = true;
        if force {
            st.force = true;
        }
        cvar.notify_all();
    }
}

impl Drop for FallbackCapture {
    fn drop(&mut self) {
        {
            let (lock, cvar) = &*self.demand;
            let mut st = lock.lock().unwrap();
            st.closed = true;
            cvar.notify_all();
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn capture_loop(
    demand: Arc<(Mutex<Demand>, Condvar)>,
    tx: Sender<Msg>,
    draw_cursor: bool,
    interval: Duration,
    track_desktop: bool,
    allow_secure: bool,
) {
    let mut desk_guard: Option<DeskGuard> = None;
    let mut desk_name = String::new();
    let mut last_desk_check = Instant::now() - Duration::from_secs(1);

    let mut dxgi: Option<DxgiNative> = None;
    let mut dxgi_disabled = false;
    let mut gdi = GdiNative::new();
    let mut prev_gdi: Vec<u8> = Vec::new();
    let mut prev_gdi_size = (0u32, 0u32);
    let mut need_first = true;
    let mut last_sent = Instant::now() - interval;
    let mut dxgi_entered = Instant::now();

    let sync_desktop = |force: bool, desk_guard: &mut Option<DeskGuard>, desk_name: &mut String| -> bool {
        if !track_desktop && allow_secure {
            return true;
        }
        let now_name = active_desktop_name().unwrap_or_default();
        let secure = !now_name.is_empty() && svc_proto::is_secure_desktop(&now_name);
        if secure && !allow_secure {
            // Never capture secure desktop (Winlogon / UAC / lock screen) for an agent view.
            return false;
        }
        if track_desktop && (force || (!now_name.is_empty() && !now_name.eq_ignore_ascii_case(desk_name)) || desk_guard.is_none()) {
            if let Some((h, actual)) = attach_input_desktop() {
                let changed = !actual.eq_ignore_ascii_case(desk_name);
                *desk_guard = Some(DeskGuard(h));
                *desk_name = actual.clone();
                if changed {
                    let _ = tx.send(Msg::DesktopInfo(svc_proto::is_secure_desktop(&actual), actual));
                }
            }
        }
        true
    };

    if sync_desktop(true, &mut desk_guard, &mut desk_name) && !draw_cursor {
        // Prefer DXGI when cursor is NOT baked in (video views); for JPEG with baked cursor, GDI draws it reliably.
        dxgi = DxgiNative::open().ok();
        dxgi_disabled = dxgi.is_none();
        dxgi_entered = Instant::now();
    } else if draw_cursor {
        dxgi_disabled = true;
    }

    loop {
        let (wanted, force, closed) = {
            let (lock, cvar) = &*demand;
            let mut st = lock.lock().unwrap();
            while !st.closed && !st.wanted {
                let (next, _) = cvar.wait_timeout(st, Duration::from_millis(100)).unwrap();
                st = next;
                if !st.closed && track_desktop && last_desk_check.elapsed() >= Duration::from_millis(100) {
                    last_desk_check = Instant::now();
                    let before = desk_name.clone();
                    let _ = sync_desktop(false, &mut desk_guard, &mut desk_name);
                    if !desk_name.eq_ignore_ascii_case(&before) {
                        dxgi = None;
                        dxgi_disabled = draw_cursor;
                        need_first = true;
                    }
                }
            }
            (st.wanted, st.force, st.closed)
        };
        if closed {
            return;
        }
        if !wanted {
            continue;
        }

        if last_desk_check.elapsed() >= Duration::from_millis(40) {
            last_desk_check = Instant::now();
            let before = desk_name.clone();
            if !sync_desktop(false, &mut desk_guard, &mut desk_name) {
                std::thread::sleep(Duration::from_millis(50));
                continue;
            }
            if !desk_name.eq_ignore_ascii_case(&before) {
                dxgi = None;
                dxgi_disabled = draw_cursor;
                need_first = true;
                dxgi_entered = Instant::now();
            }
        }

        if dxgi.is_none() && !dxgi_disabled {
            dxgi = DxgiNative::open().ok();
            dxgi_disabled = dxgi.is_none();
            dxgi_entered = Instant::now();
        }

        let mut frame: Option<(u32, u32, Vec<u8>)> = None;

        if let Some(dup) = dxgi.as_mut() {
            match dup.grab(40, need_first || force) {
                Ok(Some(f)) => frame = Some(f),
                Ok(None) => {
                    if (need_first || force) && dxgi_entered.elapsed() >= Duration::from_millis(150) {
                        frame = gdi.grab(draw_cursor);
                    }
                }
                Err(DupErr::AccessLost) => {
                    if !sync_desktop(true, &mut desk_guard, &mut desk_name) {
                        dxgi = None;
                        std::thread::sleep(Duration::from_millis(50));
                        continue;
                    }
                    dxgi = DxgiNative::open().ok();
                    dxgi_disabled = dxgi.is_none();
                    dxgi_entered = Instant::now();
                }
                Err(DupErr::Other) => {
                    dxgi = None;
                    dxgi_disabled = true;
                }
            }
        } else {
            let elapsed = last_sent.elapsed();
            if !need_first && !force && elapsed < interval {
                let (lock, cvar) = &*demand;
                let st = lock.lock().unwrap();
                let _ = cvar.wait_timeout(st, interval - elapsed);
                continue;
            }
            if let Some((w, h, pixels)) = gdi.grab(draw_cursor) {
                if need_first || force || prev_gdi_size != (w, h) || pixels != prev_gdi {
                    prev_gdi_size = (w, h);
                    prev_gdi = pixels.clone();
                    frame = Some((w, h, pixels));
                } else {
                    last_sent = Instant::now();
                }
            } else {
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        if let Some((width, height, bgra)) = frame {
            if !allow_secure && active_desktop_name().is_some_and(|n| svc_proto::is_secure_desktop(&n)) {
                dxgi = None;
                std::thread::sleep(Duration::from_millis(50));
                continue;
            }
            need_first = false;
            last_sent = Instant::now();
            {
                let (lock, _) = &*demand;
                let mut st = lock.lock().unwrap();
                st.wanted = false;
                st.force = false;
            }
            if tx.send(Msg::FallbackFrame { width, height, bgra }).is_err() {
                return;
            }
        }
    }
}

enum DupErr {
    AccessLost,
    Other,
}

struct DxgiNative {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    dupl: IDXGIOutputDuplication,
    sdr: Option<hdr::ToSdr>,
    sdr_target: Option<ID3D11Texture2D>,
    staging: Option<ID3D11Texture2D>,
}

impl DxgiNative {
    fn open() -> windows::core::Result<Self> {
        let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1];
        let (mut device, mut context) = (None, None);
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )?;
        }
        let device = device.unwrap();
        let context = context.unwrap();

        let dxgi_dev: IDXGIDevice = device.cast()?;
        let adapter: IDXGIAdapter = unsafe { dxgi_dev.GetAdapter()? };
        let (primary_mon, _) = main_display();

        let mut chosen: Option<IDXGIOutput> = None;
        let mut first: Option<IDXGIOutput> = None;
        for idx in 0..16 {
            let Ok(out) = (unsafe { adapter.EnumOutputs(idx) }) else {
                break;
            };
            if first.is_none() {
                first = Some(out.clone());
            }
            if let Ok(desc) = unsafe { out.GetDesc() } {
                let desc: DXGI_OUTPUT_DESC = desc;
                if desc.Monitor == primary_mon {
                    chosen = Some(out);
                    break;
                }
            }
        }
        let output = chosen.or(first).ok_or_else(|| windows::core::Error::from_hresult(DXGI_ERROR_ACCESS_LOST))?;
        let sdr = hdr::sdr_white(primary_mon).and_then(|white| hdr::ToSdr::new(&device, white).ok());

        let dupl = if sdr.is_some() {
            let formats = [DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_B8G8R8A8_UNORM];
            output
                .cast::<IDXGIOutput5>()
                .and_then(|o5| unsafe { o5.DuplicateOutput1(&device, 0, &formats) })
                .or_else(|_| output.cast::<IDXGIOutput1>().and_then(|o1| unsafe { o1.DuplicateOutput(&device) }))?
        } else {
            let o1: IDXGIOutput1 = output.cast()?;
            unsafe { o1.DuplicateOutput(&device)? }
        };

        Ok(Self { device, context, dupl, sdr, sdr_target: None, staging: None })
    }

    fn grab(&mut self, timeout_ms: u32, force: bool) -> Result<Option<(u32, u32, Vec<u8>)>, DupErr> {
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource = None;
        let res = unsafe { self.dupl.AcquireNextFrame(timeout_ms, &mut info, &mut resource) };
        if let Err(e) = res {
            if e.code() == DXGI_ERROR_WAIT_TIMEOUT {
                return Ok(None);
            }
            if e.code() == DXGI_ERROR_ACCESS_LOST {
                return Err(DupErr::AccessLost);
            }
            return Err(DupErr::Other);
        }

        if !force && info.LastPresentTime == 0 && info.AccumulatedFrames == 0 {
            unsafe {
                let _ = self.dupl.ReleaseFrame();
            }
            return Ok(None);
        }

        let extracted = (|| -> windows::core::Result<(u32, u32, Vec<u8>)> {
            let src: ID3D11Texture2D = resource.unwrap().cast()?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe { src.GetDesc(&mut desc) };
            let (sw, sh) = (desc.Width, desc.Height);

            let bgra_src = if desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT {
                if let Some(sdr) = self.sdr.as_mut() {
                    let fits = self.sdr_target.as_ref().is_some_and(|t| {
                        let mut d = D3D11_TEXTURE2D_DESC::default();
                        unsafe { t.GetDesc(&mut d) };
                        d.Width == sw && d.Height == sh
                    });
                    if !fits {
                        let d = D3D11_TEXTURE2D_DESC {
                            Width: sw,
                            Height: sh,
                            MipLevels: 1,
                            ArraySize: 1,
                            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                            Usage: D3D11_USAGE_DEFAULT,
                            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                            CPUAccessFlags: 0,
                            MiscFlags: 0,
                        };
                        let mut made = None;
                        unsafe { self.device.CreateTexture2D(&d, None, Some(&mut made))? };
                        self.sdr_target = made;
                    }
                    let target = self.sdr_target.as_ref().unwrap();
                    sdr.run(&self.device, &self.context, &src, target, sw, sh)?;
                    target.clone()
                } else {
                    src
                }
            } else {
                src
            };

            let pixels = self.read_bgra(&bgra_src, sw, sh)?;
            Ok((sw, sh, pixels))
        })();

        unsafe {
            let _ = self.dupl.ReleaseFrame();
        }
        match extracted {
            Ok(f) => Ok(Some(f)),
            Err(_) => Err(DupErr::Other),
        }
    }

    fn read_bgra(&mut self, tex: &ID3D11Texture2D, width: u32, height: u32) -> windows::core::Result<Vec<u8>> {
        let fits = self.staging.as_ref().is_some_and(|s| {
            let mut d = D3D11_TEXTURE2D_DESC::default();
            unsafe { s.GetDesc(&mut d) };
            d.Width == width && d.Height == height
        });
        if !fits {
            let d = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut made = None;
            unsafe { self.device.CreateTexture2D(&d, None, Some(&mut made))? };
            self.staging = made;
        }
        let staging = self.staging.as_ref().unwrap();
        let row_bytes = width as usize * 4;
        let mut out = vec![0u8; row_bytes * height as usize];
        unsafe {
            self.context.CopyResource(staging, tex);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let pitch = mapped.RowPitch as usize;
            let src = mapped.pData as *const u8;
            for y in 0..height as usize {
                std::ptr::copy_nonoverlapping(src.add(y * pitch), out.as_mut_ptr().add(y * row_bytes), row_bytes);
            }
            self.context.Unmap(staging, 0);
        }
        Ok(out)
    }
}

/// Reusable GDI BitBlt capture of the primary monitor at native pixel resolution.
struct GdiNative {
    mem_dc: HDC,
    bmp: HBITMAP,
    size: (u32, u32),
}

impl GdiNative {
    fn new() -> Self {
        Self { mem_dc: HDC::default(), bmp: HBITMAP::default(), size: (0, 0) }
    }

    fn reset(&mut self) {
        unsafe {
            if !self.bmp.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.bmp.0));
                self.bmp = HBITMAP::default();
            }
            if !self.mem_dc.is_invalid() {
                let _ = DeleteDC(self.mem_dc);
                self.mem_dc = HDC::default();
            }
        }
        self.size = (0, 0);
    }

    fn grab(&mut self, draw_cursor: bool) -> Option<(u32, u32, Vec<u8>)> {
        let (_, rect) = main_display();
        let sw = (rect.right - rect.left).max(0) as u32;
        let sh = (rect.bottom - rect.top).max(0) as u32;
        if sw < 2 || sh < 2 {
            return None;
        }
        unsafe {
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return None;
            }
            if self.size != (sw, sh) || self.mem_dc.is_invalid() || self.bmp.is_invalid() {
                self.reset();
                let mem_dc = CreateCompatibleDC(Some(screen_dc));
                let bmp = CreateCompatibleBitmap(screen_dc, sw as i32, sh as i32);
                if mem_dc.is_invalid() || bmp.is_invalid() {
                    if !bmp.is_invalid() {
                        let _ = DeleteObject(HGDIOBJ(bmp.0));
                    }
                    if !mem_dc.is_invalid() {
                        let _ = DeleteDC(mem_dc);
                    }
                    let _ = ReleaseDC(None, screen_dc);
                    return None;
                }
                self.mem_dc = mem_dc;
                self.bmp = bmp;
                self.size = (sw, sh);
            }
            let prev = SelectObject(self.mem_dc, HGDIOBJ(self.bmp.0));
            let ok = BitBlt(self.mem_dc, 0, 0, sw as i32, sh as i32, Some(screen_dc), rect.left, rect.top, SRCCOPY).is_ok();
            if ok && draw_cursor {
                draw_system_cursor(self.mem_dc, rect.left, rect.top);
            }
            let mut pixels = vec![0u8; (sw as usize) * (sh as usize) * 4];
            let mut got = false;
            if ok {
                let mut bmi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: sw as i32,
                        biHeight: -(sh as i32), // top-down BGRA
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let lines = GetDIBits(self.mem_dc, self.bmp, 0, sh, Some(pixels.as_mut_ptr() as *mut _), &mut bmi, DIB_RGB_COLORS);
                got = lines > 0;
            }
            let _ = SelectObject(self.mem_dc, prev);
            let _ = ReleaseDC(None, screen_dc);
            if !got {
                self.reset();
                return None;
            }
            Some((sw, sh, pixels))
        }
    }
}

impl Drop for GdiNative {
    fn drop(&mut self) {
        self.reset();
    }
}

unsafe fn draw_system_cursor(dc: HDC, left: i32, top: i32) {
    let mut info = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
    if unsafe { GetCursorInfo(&mut info) }.is_err() || info.flags.0 & CURSOR_SHOWING.0 == 0 || info.hCursor.is_invalid() {
        return;
    }
    let icon = HICON(info.hCursor.0);
    let mut icon_info = ICONINFO::default();
    let (hx, hy) = if unsafe { GetIconInfo(icon, &mut icon_info) }.is_ok() {
        let (x, y) = (icon_info.xHotspot as i32, icon_info.yHotspot as i32);
        unsafe {
            if !icon_info.hbmMask.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(icon_info.hbmMask.0));
            }
            if !icon_info.hbmColor.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(icon_info.hbmColor.0));
            }
        }
        (x, y)
    } else {
        (0, 0)
    };
    let x = info.ptScreenPos.x - left - hx;
    let y = info.ptScreenPos.y - top - hy;
    let _ = unsafe { DrawIconEx(dc, x, y, icon, 0, 0, 0, None, DI_NORMAL) };
}
