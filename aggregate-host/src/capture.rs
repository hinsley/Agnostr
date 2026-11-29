use anyhow::{anyhow, Result};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::{resize, FilterType};
use image::RgbaImage;
use std::io::Cursor;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};

use crate::nostr_signal::DisplayInfo;
use crate::virtual_display::VirtualDisplaySnapshot;

#[cfg(target_os = "macos")]
static SCREEN_CAPTURE_REQUESTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone)]
pub struct DisplayBounds {
    pub info: DisplayInfo,
    pub x: i32,
    pub y: i32,
    pub native_id: u32,
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Deterministic primary-first display ordering:
/// index 0 is always `is_primary == true`, followed by remaining displays sorted by `(x, y, native_id)`.
pub(crate) fn sort_and_reindex_displays(mut displays: Vec<DisplayBounds>) -> Vec<DisplayBounds> {
    displays.sort_by(|a, b| {
        b.info
            .is_primary
            .cmp(&a.info.is_primary)
            .then_with(|| a.x.cmp(&b.x))
            .then_with(|| a.y.cmp(&b.y))
            .then_with(|| a.native_id.cmp(&b.native_id))
    });
    for (idx, disp) in displays.iter_mut().enumerate() {
        disp.info.id = idx;
    }
    displays
}

/// Converts a CoreGraphics 32bpp pixel buffer (respecting `bytes_per_row` stride and `bitmap_info`)
/// into a tightly-packed RGBA8 buffer (`width * height * 4` bytes).
#[cfg(any(target_os = "macos", test))]
pub(crate) fn convert_cg_pixels_to_rgba(
    raw: &[u8],
    width: usize,
    height: usize,
    bytes_per_row: usize,
    bitmap_info: u32,
) -> Option<Vec<u8>> {
    let row_bytes = width.checked_mul(4)?;
    if width == 0 || height == 0 || bytes_per_row < row_bytes {
        return None;
    }
    let min_len = bytes_per_row.checked_mul(height)?;
    if raw.len() < min_len {
        return None;
    }

    const K_CG_BITMAP_ALPHA_INFO_MASK: u32 = 0x1F;
    const K_CG_BITMAP_BYTE_ORDER_MASK: u32 = 0x7000;
    const K_CG_BITMAP_BYTE_ORDER_32_LITTLE: u32 = 2 << 12;
    const K_CG_BITMAP_BYTE_ORDER_32_BIG: u32 = 4 << 12;

    let alpha_info = bitmap_info & K_CG_BITMAP_ALPHA_INFO_MASK;
    let byte_order = bitmap_info & K_CG_BITMAP_BYTE_ORDER_MASK;
    // AlphaFirst = 2 (premultiplied), 4 (non-premultiplied), 6 (noneSkipFirst)
    let alpha_first = matches!(alpha_info, 2 | 4 | 6);

    let mut out = vec![0u8; row_bytes.checked_mul(height)?];
    for y in 0..height {
        let src_row = &raw[y * bytes_per_row..y * bytes_per_row + row_bytes];
        let dst_row = &mut out[y * row_bytes..(y + 1) * row_bytes];

        if byte_order == K_CG_BITMAP_BYTE_ORDER_32_BIG {
            if alpha_first {
                // Big-endian ARGB -> RGBA
                for (src, dst) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    dst[0] = src[1];
                    dst[1] = src[2];
                    dst[2] = src[3];
                    dst[3] = 255;
                }
            } else {
                // Big-endian RGBA -> RGBA
                for (src, dst) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    dst[0] = src[0];
                    dst[1] = src[1];
                    dst[2] = src[2];
                    dst[3] = 255;
                }
            }
        } else if byte_order == K_CG_BITMAP_BYTE_ORDER_32_LITTLE || byte_order == 0 {
            if alpha_first || byte_order == K_CG_BITMAP_BYTE_ORDER_32_LITTLE {
                // Standard macOS 32-bit little-endian BGRA -> RGBA
                for (src, dst) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    dst[0] = src[2];
                    dst[1] = src[1];
                    dst[2] = src[0];
                    dst[3] = 255;
                }
            } else {
                // Fallback RGBA
                for (src, dst) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                    dst[0] = src[0];
                    dst[1] = src[1];
                    dst[2] = src[2];
                    dst[3] = 255;
                }
            }
        } else {
            // Default to BGRA -> RGBA for unrecognized macOS framebuffer orders
            for (src, dst) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                dst[0] = src[2];
                dst[1] = src[1];
                dst[2] = src[0];
                dst[3] = 255;
            }
        }
    }

    Some(out)
}

#[cfg(target_os = "macos")]
mod macos_cg {
    use image::RgbaImage;
    use std::ffi::c_void;

    use super::convert_cg_pixels_to_rgba;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
    const K_CG_NULL_WINDOW_ID: u32 = 0;
    const K_CG_WINDOW_IMAGE_DEFAULT: u32 = 0;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGDisplayCreateImage(display: u32) -> *mut c_void;
        fn CGDisplayBounds(display: u32) -> CGRect;
        fn CGWindowListCreateImage(
            screen_bounds: CGRect,
            list_option: u32,
            window_id: u32,
            image_option: u32,
        ) -> *mut c_void;
        fn CGImageGetWidth(image: *mut c_void) -> usize;
        fn CGImageGetHeight(image: *mut c_void) -> usize;
        fn CGImageGetBytesPerRow(image: *mut c_void) -> usize;
        fn CGImageGetBitsPerPixel(image: *mut c_void) -> usize;
        fn CGImageGetBitmapInfo(image: *mut c_void) -> u32;
        fn CGImageGetDataProvider(image: *mut c_void) -> *mut c_void;
        fn CGDataProviderCopyData(provider: *mut c_void) -> *mut c_void;
        fn CGImageRelease(image: *mut c_void);
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *mut c_void) -> CGPoint;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFDataGetBytePtr(the_data: *mut c_void) -> *const u8;
        fn CFDataGetLength(the_data: *mut c_void) -> isize;
        fn CFRelease(cf: *const c_void);
    }

    struct CgImageGuard(*mut c_void);

    impl Drop for CgImageGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: self.0 was returned by CGDisplayCreateImage or CGWindowListCreateImage.
                unsafe { CGImageRelease(self.0) };
            }
        }
    }

    struct CfDataGuard(*mut c_void);

    impl Drop for CfDataGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: self.0 was returned by CGDataProviderCopyData with +1 retain count.
                unsafe { CFRelease(self.0.cast()) };
            }
        }
    }

    /// Captures the exact active macOS Space framebuffer for `display_id` via
    /// `CGDisplayCreateImage`, falling back to `CGWindowListCreateImage` with
    /// `kCGWindowListOptionOnScreenOnly` (never `OptionAll`).
    pub fn capture_active_space_display(display_id: u32) -> Option<RgbaImage> {
        if display_id == 0 {
            return None;
        }
        // SAFETY: Standard CoreGraphics C APIs; returned CGImageRef and CFDataRef are
        // strictly released via RAII guards before returning.
        unsafe {
            let mut img_ptr = CGDisplayCreateImage(display_id);
            if img_ptr.is_null() {
                let bounds = CGDisplayBounds(display_id);
                if bounds.size.width > 0.0 && bounds.size.height > 0.0 {
                    img_ptr = CGWindowListCreateImage(
                        bounds,
                        K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY,
                        K_CG_NULL_WINDOW_ID,
                        K_CG_WINDOW_IMAGE_DEFAULT,
                    );
                }
            }
            if img_ptr.is_null() {
                return None;
            }
            let _img_guard = CgImageGuard(img_ptr);

            let width = CGImageGetWidth(img_ptr);
            let height = CGImageGetHeight(img_ptr);
            let bpp = CGImageGetBitsPerPixel(img_ptr);
            let bytes_per_row = CGImageGetBytesPerRow(img_ptr);
            let bitmap_info = CGImageGetBitmapInfo(img_ptr);
            if width == 0 || height == 0 || bpp != 32 {
                return None;
            }

            let provider = CGImageGetDataProvider(img_ptr);
            if provider.is_null() {
                return None;
            }
            let data_ptr = CGDataProviderCopyData(provider);
            if data_ptr.is_null() {
                return None;
            }
            let _data_guard = CfDataGuard(data_ptr);

            let raw_len = CFDataGetLength(data_ptr);
            let raw_ptr = CFDataGetBytePtr(data_ptr);
            if raw_len <= 0 || raw_ptr.is_null() {
                return None;
            }
            let raw_slice = std::slice::from_raw_parts(raw_ptr, raw_len as usize);
            let rgba = convert_cg_pixels_to_rgba(raw_slice, width, height, bytes_per_row, bitmap_info)?;
            RgbaImage::from_raw(width as u32, height as u32, rgba)
        }
    }

    /// Queries the live global macOS mouse cursor coordinates in CoreGraphics logical points.
    pub fn query_cursor_position() -> Option<(f64, f64)> {
        // SAFETY: CGEventCreate(NULL) allocates a new event carrying the current global pointer
        // location; CGEventGetLocation reads it and CFRelease frees the event immediately.
        unsafe {
            let ev = CGEventCreate(std::ptr::null());
            if ev.is_null() {
                return None;
            }
            let pt = CGEventGetLocation(ev);
            CFRelease(ev.cast());
            if pt.x.is_finite() && pt.y.is_finite() {
                Some((pt.x, pt.y))
            } else {
                None
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod linux_cursor {
    use std::sync::{Mutex, OnceLock};
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::ConnectionExt as _;
    use x11rb::rust_connection::RustConnection;

    struct CachedX11 {
        conn: RustConnection,
        root: u32,
    }

    static X11_CURSOR_CONN: OnceLock<Mutex<Option<CachedX11>>> = OnceLock::new();

    fn connect_x11() -> Option<CachedX11> {
        let (conn, screen_num) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots.get(screen_num)?.root;
        Some(CachedX11 { conn, root })
    }

    pub fn query_cursor_position() -> Option<(f64, f64)> {
        let lock = X11_CURSOR_CONN.get_or_init(|| Mutex::new(None));
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            *guard = connect_x11();
        }
        if let Some(ref cached) = *guard {
            if let Ok(cookie) = cached.conn.query_pointer(cached.root) {
                if let Ok(reply) = cookie.reply() {
                    return Some((f64::from(reply.root_x), f64::from(reply.root_y)));
                }
            }
            *guard = None;
        }
        None
    }
}

#[cfg(target_os = "windows")]
mod windows_cursor {
    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetCursorPos(lp_point: *mut Point) -> i32;
    }

    pub fn query_cursor_position() -> Option<(f64, f64)> {
        let mut pt = Point { x: 0, y: 0 };
        // SAFETY: `pt` is a valid writable Win32 POINT struct passed to GetCursorPos.
        let ok = unsafe { GetCursorPos(&mut pt) };
        if ok != 0 {
            Some((f64::from(pt.x), f64::from(pt.y)))
        } else {
            None
        }
    }
}

/// Normalizes an absolute OS pointer coordinate into `(x_norm, y_norm, visible)` relative to
/// `bounds`, clamping `x_norm` and `y_norm` to `0.0..=1.0`.
pub fn normalize_cursor_for_bounds(
    abs_x: f64,
    abs_y: f64,
    bounds: &DisplayBounds,
) -> Option<(f64, f64, bool)> {
    if !abs_x.is_finite()
        || !abs_y.is_finite()
        || bounds.info.width == 0
        || bounds.info.height == 0
    {
        return None;
    }
    let bx = f64::from(bounds.x);
    let by = f64::from(bounds.y);
    let bw = f64::from(bounds.info.width);
    let bh = f64::from(bounds.info.height);
    let visible = abs_x >= bx && abs_x < bx + bw && abs_y >= by && abs_y < by + bh;
    let nx = ((abs_x - bx) / bw).clamp(0.0, 1.0);
    let ny = ((abs_y - by) / bh).clamp(0.0, 1.0);
    Some((nx, ny, visible))
}

/// Queries the host OS hardware mouse cursor position normalized `0.0..=1.0` within `bounds`.
/// Returns `(x_norm, y_norm, visible)` where `visible` is `false` when the cursor lies outside
/// `bounds`.
pub fn query_host_cursor_normalized(bounds: &DisplayBounds) -> Option<(f64, f64, bool)> {
    #[cfg(target_os = "macos")]
    let pos = macos_cg::query_cursor_position();
    #[cfg(target_os = "linux")]
    let pos = linux_cursor::query_cursor_position();
    #[cfg(target_os = "windows")]
    let pos = windows_cursor::query_cursor_position();
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    let pos: Option<(f64, f64)> = None;

    let (abs_x, abs_y) = pos?;
    normalize_cursor_for_bounds(abs_x, abs_y, bounds)
}

pub fn list_displays() -> Vec<DisplayBounds> {
    list_displays_tagged(None)
}

pub fn list_displays_tagged(virtual_snapshot: Option<&VirtualDisplaySnapshot>) -> Vec<DisplayBounds> {
    match xcap::Monitor::all() {
        Ok(monitors) if !monitors.is_empty() => {
            let raw: Vec<DisplayBounds> = monitors
                .into_iter()
                .enumerate()
                .map(|(idx, m)| {
                    let native_id = m.id().unwrap_or(idx as u32);
                    let width = m.width().unwrap_or(1280).max(1);
                    let height = m.height().unwrap_or(720).max(1);
                    let x = m.x().unwrap_or(0);
                    let y = m.y().unwrap_or(0);
                    let is_primary = m.is_primary().unwrap_or(idx == 0);
                    let raw_name = m.name().unwrap_or_else(|_| format!("Display {}", idx + 1));
                    let name = if raw_name.trim().is_empty() {
                        format!("Display {}", idx + 1)
                    } else {
                        raw_name
                    };
                    let is_virtual = virtual_snapshot
                        .filter(|snap| snap.matches(native_id, &name))
                        .map(|_| true);
                    DisplayBounds {
                        info: DisplayInfo {
                            id: idx,
                            name,
                            width,
                            height,
                            is_primary,
                            is_virtual,
                        },
                        x,
                        y,
                        native_id,
                    }
                })
                .collect();
            sort_and_reindex_displays(raw)
        }
        _ => vec![DisplayBounds {
            info: DisplayInfo {
                id: 0,
                name: "Primary Display".to_string(),
                width: 1280,
                height: 720,
                is_primary: true,
                is_virtual: None,
            },
            x: 0,
            y: 0,
            native_id: 0,
        }],
    }
}

pub fn list_display_infos() -> Vec<DisplayInfo> {
    list_displays().into_iter().map(|d| d.info).collect()
}

pub fn list_display_infos_tagged(
    virtual_snapshot: Option<&VirtualDisplaySnapshot>,
) -> Vec<DisplayInfo> {
    list_displays_tagged(virtual_snapshot)
        .into_iter()
        .map(|d| d.info)
        .collect()
}

pub fn max_width_for_bitrate(bitrate_kbps: u32) -> u32 {
    if bitrate_kbps <= 1_000 {
        960
    } else if bitrate_kbps <= 2_600 {
        1280
    } else {
        1920
    }
}

pub fn capture_display_rgba_with_bounds(
    display_index: usize,
    max_width: u32,
) -> Result<(CapturedFrame, DisplayBounds)> {
    #[cfg(target_os = "macos")]
    {
        let (screen_ok, _) = crate::service::check_os_permissions();
        if !screen_ok && !SCREEN_CAPTURE_REQUESTED.swap(true, Ordering::Relaxed) {
            tracing::warn!(
                "Screen Recording preflight returned false; requesting macOS Screen Recording access once and continuing capture attempt"
            );
            let _ = crate::service::request_screen_capture_permission();
        }
    }

    let sorted = list_displays();
    if sorted.is_empty() {
        return Err(anyhow!("No active displays detected"));
    }
    let idx = display_index.min(sorted.len() - 1);
    let active_bounds = sorted[idx].clone();
    let target_native_id = active_bounds.native_id;

    #[cfg(target_os = "macos")]
    let cg_img: Option<RgbaImage> = macos_cg::capture_active_space_display(target_native_id);
    #[cfg(not(target_os = "macos"))]
    let cg_img: Option<RgbaImage> = None;

    let img: RgbaImage = match cg_img {
        Some(frame_img) => frame_img,
        None => {
            let monitors =
                xcap::Monitor::all().map_err(|e| anyhow!("Display enumeration failed: {e}"))?;
            if monitors.is_empty() {
                return Err(anyhow!("No active displays detected"));
            }
            let mon = monitors
                .iter()
                .find(|m| m.id().ok() == Some(target_native_id))
                .or_else(|| monitors.get(idx.min(monitors.len() - 1)))
                .ok_or_else(|| anyhow!("Target display not found"))?;
            mon.capture_image().map_err(|e| {
                anyhow!("Screen capture failed (check OS screen recording permissions): {e}")
            })?
        }
    };

    let (src_w, src_h) = img.dimensions();
    let target_w = src_w.min(max_width.max(320)) & !1;
    let scale_h = ((src_h as f64) * (target_w as f64 / src_w.max(1) as f64)).round() as u32;
    let target_h = scale_h.max(180) & !1;

    let final_img = if target_w < src_w || target_h < src_h || (src_w & 1) == 1 || (src_h & 1) == 1 {
        resize(&img, target_w.max(2), target_h.max(2), FilterType::Triangle)
    } else {
        img
    };

    let (w, h) = final_img.dimensions();
    Ok((
        CapturedFrame {
            width: w,
            height: h,
            rgba: final_img.into_raw(),
        },
        active_bounds,
    ))
}

/// Encodes an RGBA frame as RGB JPEG bytes for the E2EE DataChannel fallback stream.
pub fn encode_frame_jpeg(frame: &CapturedFrame, quality: u8) -> Result<Vec<u8>> {
    let mut rgb = Vec::with_capacity((frame.width as usize) * (frame.height as usize) * 3);
    for px in frame.rgba.chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    let mut out = Cursor::new(Vec::with_capacity(64 * 1024));
    let mut enc = JpegEncoder::new_with_quality(&mut out, quality.clamp(35, 90));
    enc.encode(&rgb, frame.width, frame.height, image::ExtendedColorType::Rgb8)?;
    Ok(out.into_inner())
}

#[cfg(feature = "h264")]
pub struct H264VideoEncoder {
    encoder: openh264::encoder::Encoder,
    width: u32,
    height: u32,
    bitrate_bps: u32,
    fps: f32,
    yuv_buf: Vec<u8>,
}

#[cfg(feature = "h264")]
impl H264VideoEncoder {
    pub fn new(width: u32, height: u32, bitrate_kbps: u32, fps: u32) -> Result<Self> {
        let w = (width & !1).max(2);
        let h = (height & !1).max(2);
        let bitrate_bps = bitrate_kbps.clamp(300, 12_000) * 1000;
        let fps_f = fps.clamp(5, 60) as f32;
        let cfg = openh264::encoder::EncoderConfig::new()
            .bitrate(openh264::encoder::BitRate::from_bps(bitrate_bps))
            .max_frame_rate(openh264::encoder::FrameRate::from_hz(fps_f))
            .rate_control_mode(openh264::encoder::RateControlMode::Bitrate)
            .skip_frames(true);
        let api = openh264::OpenH264API::from_source();
        let encoder = openh264::encoder::Encoder::with_api_config(api, cfg)
            .map_err(|e| anyhow!("Failed to initialize OpenH264 encoder: {e:?}"))?;
        let yuv_len = ((w as usize) * (h as usize) * 3) / 2;
        Ok(Self {
            encoder,
            width: w,
            height: h,
            bitrate_bps,
            fps: fps_f,
            yuv_buf: vec![0u8; yuv_len],
        })
    }

    pub fn reconfigure_if_needed(
        &mut self,
        width: u32,
        height: u32,
        bitrate_kbps: u32,
        fps: u32,
    ) -> Result<()> {
        let w = (width & !1).max(2);
        let h = (height & !1).max(2);
        let target_bps = bitrate_kbps.clamp(300, 12_000) * 1000;
        let target_fps = fps.clamp(5, 60) as f32;
        if w != self.width
            || h != self.height
            || target_bps != self.bitrate_bps
            || (target_fps - self.fps).abs() > 0.5
        {
            *self = Self::new(w, h, bitrate_kbps, fps)?;
        }
        Ok(())
    }

    pub fn force_keyframe(&mut self) {
        self.encoder.force_intra_frame();
    }

    pub fn encode_rgba(&mut self, frame: &CapturedFrame) -> Result<Vec<u8>> {
        let w = self.width as usize;
        let h = self.height as usize;
        if frame.width != self.width || frame.height != self.height {
            return Err(anyhow!("Frame dimension mismatch for H.264 encoder"));
        }

        rgba_to_i420(&frame.rgba, w, h, &mut self.yuv_buf);
        let yuv = openh264::formats::YUVSlices::new(
            (
                &self.yuv_buf[0..w * h],
                &self.yuv_buf[w * h..w * h + (w * h) / 4],
                &self.yuv_buf[w * h + (w * h) / 4..],
            ),
            (w, h),
            (w, w / 2, w / 2),
        );
        let bitstream = self
            .encoder
            .encode(&yuv)
            .map_err(|e| anyhow!("OpenH264 encode failed: {e:?}"))?;
        Ok(bitstream.to_vec())
    }
}

#[cfg(feature = "h264")]
fn rgba_to_i420(rgba: &[u8], w: usize, h: usize, out: &mut [u8]) {
    let y_size = w * h;
    let uv_size = y_size / 4;
    let (y_plane, uv_rest) = out.split_at_mut(y_size);
    let (u_plane, v_plane) = uv_rest.split_at_mut(uv_size);

    for row in 0..h {
        let row_offset = row * w * 4;
        let y_row = row * w;
        for col in 0..w {
            let i = row_offset + col * 4;
            let r = rgba[i] as i32;
            let g = rgba[i + 1] as i32;
            let b = rgba[i + 2] as i32;
            let y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            y_plane[y_row + col] = y.clamp(0, 255) as u8;
        }
    }

    let uv_w = w / 2;
    for row in (0..h).step_by(2) {
        let uv_row = (row / 2) * uv_w;
        for col in (0..w).step_by(2) {
            let p00 = (row * w + col) * 4;
            let p01 = p00 + 4;
            let p10 = ((row + 1) * w + col) * 4;
            let p11 = p10 + 4;
            let r = (rgba[p00] as i32 + rgba[p01] as i32 + rgba[p10] as i32 + rgba[p11] as i32) >> 2;
            let g = (rgba[p00 + 1] as i32
                + rgba[p01 + 1] as i32
                + rgba[p10 + 1] as i32
                + rgba[p11 + 1] as i32)
                >> 2;
            let b = (rgba[p00 + 2] as i32
                + rgba[p01 + 2] as i32
                + rgba[p10 + 2] as i32
                + rgba[p11 + 2] as i32)
                >> 2;
            let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
            let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            u_plane[uv_row + col / 2] = u.clamp(0, 255) as u8;
            v_plane[uv_row + col / 2] = v.clamp(0, 255) as u8;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sort_and_reindex_places_primary_first_then_xy_native_id() {
        let unsorted = vec![
            DisplayBounds {
                info: DisplayInfo {
                    id: 0,
                    name: "Right".to_string(),
                    width: 1920,
                    height: 1080,
                    is_primary: false,
                    is_virtual: Some(true),
                },
                x: 2560,
                y: 0,
                native_id: 20,
            },
            DisplayBounds {
                info: DisplayInfo {
                    id: 1,
                    name: "Left".to_string(),
                    width: 1920,
                    height: 1080,
                    is_primary: false,
                    is_virtual: None,
                },
                x: -1920,
                y: 0,
                native_id: 30,
            },
            DisplayBounds {
                info: DisplayInfo {
                    id: 2,
                    name: "Main".to_string(),
                    width: 2560,
                    height: 1600,
                    is_primary: true,
                    is_virtual: None,
                },
                x: 0,
                y: 0,
                native_id: 10,
            },
        ];

        let sorted = sort_and_reindex_displays(unsorted);
        assert_eq!(sorted[0].info.name, "Main");
        assert_eq!(sorted[0].info.id, 0);
        assert!(sorted[0].info.is_primary);
        assert_eq!(sorted[1].info.name, "Left");
        assert_eq!(sorted[1].info.id, 1);
        assert_eq!(sorted[2].info.name, "Right");
        assert_eq!(sorted[2].info.id, 2);
    }

    #[test]
    fn cg_pixel_conversion_handles_stride_and_bgra_to_rgba() {
        // 2x2 image, 32bpp, bytes_per_row = 12 (4 bytes padding per row)
        // Row 0: pixel(0,0)=BGRA(10,20,30,255), pixel(1,0)=BGRA(40,50,60,0), pad(99,99,99,99)
        // Row 1: pixel(0,1)=BGRA(70,80,90,128), pixel(1,1)=BGRA(100,110,120,255), pad(88,88,88,88)
        let raw: Vec<u8> = vec![
            10, 20, 30, 255, 40, 50, 60, 0, 99, 99, 99, 99,
            70, 80, 90, 128, 100, 110, 120, 255, 88, 88, 88, 88,
        ];
        // kCGBitmapByteOrder32Little (2<<12 = 0x2000) | kCGImageAlphaPremultipliedFirst (2)
        let rgba = convert_cg_pixels_to_rgba(&raw, 2, 2, 12, 0x2002).unwrap();
        assert_eq!(
            rgba,
            vec![
                30, 20, 10, 255, 60, 50, 40, 255,
                90, 80, 70, 255, 120, 110, 100, 255,
            ]
        );
    }

    #[test]
    fn normalize_cursor_for_bounds_handles_primary_extended_and_outside() {
        let primary = DisplayBounds {
            info: DisplayInfo {
                id: 0,
                name: "Primary".to_string(),
                width: 1920,
                height: 1080,
                is_primary: true,
                is_virtual: None,
            },
            x: 0,
            y: 0,
            native_id: 1,
        };
        let extended_right = DisplayBounds {
            info: DisplayInfo {
                id: 1,
                name: "Agnostr Virtual 1".to_string(),
                width: 2560,
                height: 1440,
                is_primary: false,
                is_virtual: Some(true),
            },
            x: 1920,
            y: 0,
            native_id: 2,
        };

        // Inside primary display center
        let (x1, y1, v1) = normalize_cursor_for_bounds(960.0, 540.0, &primary).unwrap();
        assert!((x1 - 0.5).abs() < 1e-6);
        assert!((y1 - 0.5).abs() < 1e-6);
        assert!(v1);

        // Inside right-hand extended virtual display
        let (x2, y2, v2) = normalize_cursor_for_bounds(2560.0, 360.0, &extended_right).unwrap();
        assert!((x2 - 0.25).abs() < 1e-6);
        assert!((y2 - 0.25).abs() < 1e-6);
        assert!(v2);

        // Cursor on primary is outside the right-hand extended virtual display -> visible: false, clamped
        let (x3, y3, v3) = normalize_cursor_for_bounds(500.0, 500.0, &extended_right).unwrap();
        assert_eq!(x3, 0.0);
        assert!((y3 - (500.0 / 1440.0)).abs() < 1e-6);
        assert!(!v3);

        // Cursor past right/bottom edge of primary -> visible: false, clamped to 1.0
        let (x4, y4, v4) = normalize_cursor_for_bounds(1920.0, 1200.0, &primary).unwrap();
        assert_eq!(x4, 1.0);
        assert_eq!(y4, 1.0);
        assert!(!v4);

        // Non-finite input returns None cleanly
        assert_eq!(normalize_cursor_for_bounds(f64::NAN, 100.0, &primary), None);
    }
}
