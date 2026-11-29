use anyhow::{anyhow, Result};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::{resize, FilterType};
use image::RgbaImage;
use std::io::Cursor;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};

use crate::nostr_signal::DisplayInfo;

#[cfg(target_os = "macos")]
static SCREEN_CAPTURE_REQUESTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone)]
pub struct DisplayBounds {
    pub info: DisplayInfo,
    pub x: i32,
    pub y: i32,
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

pub fn list_displays() -> Vec<DisplayBounds> {
    match xcap::Monitor::all() {
        Ok(monitors) if !monitors.is_empty() => monitors
            .into_iter()
            .enumerate()
            .map(|(idx, m)| {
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
                DisplayBounds {
                    info: DisplayInfo {
                        id: idx,
                        name,
                        width,
                        height,
                        is_primary,
                    },
                    x,
                    y,
                }
            })
            .collect(),
        _ => vec![DisplayBounds {
            info: DisplayInfo {
                id: 0,
                name: "Primary Display".to_string(),
                width: 1280,
                height: 720,
                is_primary: true,
            },
            x: 0,
            y: 0,
        }],
    }
}

pub fn list_display_infos() -> Vec<DisplayInfo> {
    list_displays().into_iter().map(|d| d.info).collect()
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

pub fn capture_display_rgba(display_index: usize, max_width: u32) -> Result<CapturedFrame> {
    #[cfg(target_os = "macos")]
    {
        let (screen_ok, _) = crate::service::check_os_permissions();
        if !screen_ok {
            if !SCREEN_CAPTURE_REQUESTED.swap(true, Ordering::Relaxed) {
                let _ = crate::service::request_screen_capture_permission();
            }
            return Err(anyhow!(
                "Screen Recording permission not yet granted to Aggregate Host (System Settings -> Privacy & Security -> Screen & System Audio Recording)"
            ));
        }
    }

    let monitors = xcap::Monitor::all().map_err(|e| anyhow!("Display enumeration failed: {e}"))?;
    if monitors.is_empty() {
        return Err(anyhow!("No active displays detected"));
    }
    let idx = display_index.min(monitors.len() - 1);
    let img: RgbaImage = monitors[idx]
        .capture_image()
        .map_err(|e| anyhow!("Screen capture failed (check OS screen recording permissions): {e}"))?;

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
    Ok(CapturedFrame {
        width: w,
        height: h,
        rgba: final_img.into_raw(),
    })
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
