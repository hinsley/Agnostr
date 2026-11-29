use anyhow::{anyhow, Result};
use std::collections::HashSet;
use tracing::info;

pub const MAX_VIRTUAL_DISPLAYS: usize = 2;
#[cfg(any(target_os = "linux", test))]
pub const VIRTUAL_REGION_ID_BASE: u32 = 0xA605_0000;
const MIN_WIDTH: u32 = 640;
const MAX_WIDTH: u32 = 3840;
const MIN_HEIGHT: u32 = 480;
const MAX_HEIGHT: u32 = 2160;
const MAX_NAME_CHARS: usize = 40;
const DEFAULT_DISPLAY_NAME: &str = "Aggregate Display";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SanitizedVirtualDisplaySpec {
    pub width: u32,
    pub height: u32,
    pub name: String,
    pub hi_dpi: bool,
}

/// Clamps width (`640..=3840`, even), height (`480..=2160`, even), and display name (<= 40 chars).
pub fn sanitize_virtual_display_spec(
    width: u32,
    height: u32,
    name: Option<&str>,
    hi_dpi: bool,
) -> SanitizedVirtualDisplaySpec {
    let w = (width.clamp(MIN_WIDTH, MAX_WIDTH) & !1).max(MIN_WIDTH);
    let h = (height.clamp(MIN_HEIGHT, MAX_HEIGHT) & !1).max(MIN_HEIGHT);
    let cleaned_name = name
        .map(|s| {
            s.trim()
                .chars()
                .filter(|c| !c.is_control())
                .take(MAX_NAME_CHARS)
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_DISPLAY_NAME.to_string());
    SanitizedVirtualDisplaySpec {
        width: w,
        height: h,
        name: cleaned_name,
        hi_dpi,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VirtualDisplayRegion {
    pub native_id: u32,
    pub name: String,
    pub monitor_name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Default)]
pub struct VirtualDisplaySnapshot {
    pub native_ids: HashSet<u32>,
    pub names: HashSet<String>,
    pub regions: Vec<VirtualDisplayRegion>,
}

impl VirtualDisplaySnapshot {
    pub fn matches(&self, native_id: u32, name: &str) -> bool {
        (native_id != 0 && self.native_ids.contains(&native_id))
            || self.names.iter().any(|n| n.eq_ignore_ascii_case(name))
            || self.regions.iter().any(|r| {
                (native_id != 0 && r.native_id == native_id)
                    || r.name.eq_ignore_ascii_case(name)
                    || r.monitor_name.eq_ignore_ascii_case(name)
            })
    }

    #[cfg(target_os = "linux")]
    pub fn find_region(
        &self,
        native_id: u32,
        name: &str,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
    ) -> Option<&VirtualDisplayRegion> {
        self.regions.iter().find(|r| {
            (native_id != 0 && r.native_id == native_id)
                || r.name.eq_ignore_ascii_case(name)
                || r.monitor_name.eq_ignore_ascii_case(name)
                || (r.x == x && r.y == y && r.width == width && r.height == height)
        })
    }
}

#[derive(Debug, Clone)]
pub struct VirtualDisplayHandle {
    pub native_id: u32,
    pub name: String,
    #[allow(dead_code)]
    pub width: u32,
    #[allow(dead_code)]
    pub height: u32,
    #[allow(dead_code)]
    pub output_name: Option<String>,
}

#[cfg(target_os = "macos")]
mod macos_vdisp {
    use anyhow::{anyhow, Result};
    use std::ffi::{c_char, c_void, CString};
    use std::time::{Duration, Instant};

    use super::SanitizedVirtualDisplaySpec;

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

    type Id = *mut c_void;
    type Cls = *const c_void;
    type Sel = *const c_void;

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> Cls;
        fn sel_registerName(name: *const c_char) -> Sel;
        fn objc_msgSend();
        fn objc_release(obj: Id);
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGGetActiveDisplayList(
            max_displays: u32,
            active_displays: *mut u32,
            display_count: *mut u32,
        ) -> i32;
    }

    #[link(name = "Foundation", kind = "framework")]
    extern "C" {}

    extern "C" {
        fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> Id;
        fn dispatch_release(object: Id);
    }

    struct ObjcOwned(Id);

    impl Drop for ObjcOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: self.0 holds a +1 retained Objective-C object.
                unsafe { objc_release(self.0) };
            }
        }
    }

    struct DispatchQueueOwned(Id);

    impl Drop for DispatchQueueOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: self.0 was created with dispatch_queue_create (+1 retain).
                unsafe { dispatch_release(self.0) };
            }
        }
    }

    pub struct MacVirtualDisplay {
        // Kept alive for RAII lifetime: dropped before `_queue` to release CGVirtualDisplay cleanly.
        _display: ObjcOwned,
        _queue: DispatchQueueOwned,
        pub display_id: u32,
        pub name: String,
    }

    // SAFETY: Protected by `Mutex<VirtualDisplayManager>`; CoreGraphics `CGVirtualDisplay`
    // and its serial GCD queue are thread-safe to retain/release across threads.
    unsafe impl Send for MacVirtualDisplay {}

    unsafe fn get_class(name: &str) -> Cls {
        let Ok(cstr) = CString::new(name) else {
            return std::ptr::null();
        };
        objc_getClass(cstr.as_ptr())
    }

    unsafe fn sel(name: &str) -> Sel {
        let cstr = CString::new(name).expect("valid selector CString");
        sel_registerName(cstr.as_ptr())
    }

    unsafe fn msg_id(obj: *const c_void, selector: Sel) -> Id {
        let f: extern "C" fn(*const c_void, Sel) -> Id =
            std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector)
    }

    unsafe fn msg_id_1_id(obj: *const c_void, selector: Sel, arg: Id) -> Id {
        let f: extern "C" fn(*const c_void, Sel, Id) -> Id =
            std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, arg)
    }

    unsafe fn msg_id_cstr(obj: *const c_void, selector: Sel, arg: *const c_char) -> Id {
        let f: extern "C" fn(*const c_void, Sel, *const c_char) -> Id =
            std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, arg)
    }

    unsafe fn msg_id_objects_count(
        obj: *const c_void,
        selector: Sel,
        objects: *const Id,
        count: usize,
    ) -> Id {
        let f: extern "C" fn(*const c_void, Sel, *const Id, usize) -> Id =
            std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, objects, count)
    }

    unsafe fn msg_id_u32_u32_f64(
        obj: *const c_void,
        selector: Sel,
        a: u32,
        b: u32,
        c: f64,
    ) -> Id {
        let f: extern "C" fn(*const c_void, Sel, u32, u32, f64) -> Id =
            std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, a, b, c)
    }

    unsafe fn msg_void_id(obj: Id, selector: Sel, arg: Id) {
        let f: extern "C" fn(Id, Sel, Id) = std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, arg);
    }

    unsafe fn msg_void_u32(obj: Id, selector: Sel, arg: u32) {
        let f: extern "C" fn(Id, Sel, u32) = std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, arg);
    }

    unsafe fn msg_void_cgsize(obj: Id, selector: Sel, arg: CGSize) {
        let f: extern "C" fn(Id, Sel, CGSize) = std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, arg);
    }

    unsafe fn msg_void_cgpoint(obj: Id, selector: Sel, arg: CGPoint) {
        let f: extern "C" fn(Id, Sel, CGPoint) = std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, arg);
    }

    unsafe fn msg_bool_id(obj: Id, selector: Sel, arg: Id) -> bool {
        let f: extern "C" fn(Id, Sel, Id) -> u8 = std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector, arg) != 0
    }

    unsafe fn msg_u32(obj: Id, selector: Sel) -> u32 {
        let f: extern "C" fn(Id, Sel) -> u32 = std::mem::transmute(objc_msgSend as *const ());
        f(obj, selector)
    }

    pub fn is_supported() -> bool {
        // Ensure CoreGraphics is linked and loaded before probing Objective-C classes.
        let mut count: u32 = 0;
        // SAFETY: Passing null display array to query count is documented CoreGraphics behavior.
        let _ = unsafe { CGGetActiveDisplayList(0, std::ptr::null_mut(), &mut count) };
        // SAFETY: Read-only Objective-C runtime class lookup.
        unsafe {
            !get_class("CGVirtualDisplay").is_null()
                && !get_class("CGVirtualDisplayDescriptor").is_null()
                && !get_class("CGVirtualDisplaySettings").is_null()
                && !get_class("CGVirtualDisplayMode").is_null()
        }
    }

    fn is_display_active(target_id: u32) -> bool {
        let mut ids = [0u32; 32];
        let mut count: u32 = 0;
        // SAFETY: Stack-allocated buffer with matching capacity.
        let err = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
        if err != 0 {
            return false;
        }
        let n = (count as usize).min(ids.len());
        ids[..n].contains(&target_id)
    }

    pub fn create_display(
        spec: &SanitizedVirtualDisplaySpec,
        slot: u32,
    ) -> Result<MacVirtualDisplay> {
        if !is_supported() {
            return Err(anyhow!(
                "CGVirtualDisplay is not available on this macOS version"
            ));
        }

        // SAFETY: Uses exact verified non-variadic Objective-C method type encodings for
        // CGVirtualDisplay{Descriptor,Mode,Settings} with RAII ownership guards on every object.
        unsafe {
            let desc_cls = get_class("CGVirtualDisplayDescriptor");
            let disp_cls = get_class("CGVirtualDisplay");
            let mode_cls = get_class("CGVirtualDisplayMode");
            let settings_cls = get_class("CGVirtualDisplaySettings");
            let nsstring_cls = get_class("NSString");
            let nsarray_cls = get_class("NSArray");
            if desc_cls.is_null()
                || disp_cls.is_null()
                || mode_cls.is_null()
                || settings_cls.is_null()
                || nsstring_cls.is_null()
                || nsarray_cls.is_null()
            {
                return Err(anyhow!("Required CoreGraphics/Foundation classes missing"));
            }

            let sel_alloc = sel("alloc");
            let sel_init = sel("init");

            let queue_label = CString::new(format!("com.agnostr.aggregate-host.vdisp.{slot}"))?;
            let queue_raw = dispatch_queue_create(queue_label.as_ptr(), std::ptr::null());
            if queue_raw.is_null() {
                return Err(anyhow!("Failed to create GCD dispatch queue for virtual display"));
            }
            let queue = DispatchQueueOwned(queue_raw);

            let desc_alloc = msg_id(desc_cls, sel_alloc);
            let desc_ptr = msg_id(desc_alloc, sel_init);
            if desc_ptr.is_null() {
                return Err(anyhow!("Failed to allocate CGVirtualDisplayDescriptor"));
            }
            let desc = ObjcOwned(desc_ptr);

            let name_cstr = CString::new(spec.name.as_str())?;
            let ns_name_alloc = msg_id(nsstring_cls, sel_alloc);
            let ns_name_ptr =
                msg_id_cstr(ns_name_alloc, sel("initWithUTF8String:"), name_cstr.as_ptr());
            if ns_name_ptr.is_null() {
                return Err(anyhow!("Failed to create NSString for virtual display name"));
            }
            let ns_name = ObjcOwned(ns_name_ptr);

            let max_wide = if spec.hi_dpi {
                spec.width.saturating_mul(2).min(5120)
            } else {
                spec.width
            };
            let max_high = if spec.hi_dpi {
                spec.height.saturating_mul(2).min(2880)
            } else {
                spec.height
            };
            // Approximate ~140 DPI physical panel dimensions in millimeters
            let width_mm = ((spec.width as f64) / 140.0) * 25.4;
            let height_mm = ((spec.height as f64) / 140.0) * 25.4;

            msg_void_id(desc.0, sel("setName:"), ns_name.0);
            msg_void_u32(desc.0, sel("setMaxPixelsWide:"), max_wide);
            msg_void_u32(desc.0, sel("setMaxPixelsHigh:"), max_high);
            msg_void_cgsize(
                desc.0,
                sel("setSizeInMillimeters:"),
                CGSize {
                    width: width_mm,
                    height: height_mm,
                },
            );
            msg_void_u32(desc.0, sel("setVendorID:"), 0xA605);
            msg_void_u32(desc.0, sel("setProductID:"), 0x0001u32.saturating_add(slot));
            msg_void_u32(desc.0, sel("setSerialNum:"), 0x0001u32.saturating_add(slot));
            msg_void_id(desc.0, sel("setQueue:"), queue.0);
            // Standard sRGB chromaticity primaries for accurate ColorSync output
            msg_void_cgpoint(desc.0, sel("setRedPrimary:"), CGPoint { x: 0.6797, y: 0.3203 });
            msg_void_cgpoint(desc.0, sel("setGreenPrimary:"), CGPoint { x: 0.2559, y: 0.6983 });
            msg_void_cgpoint(desc.0, sel("setBluePrimary:"), CGPoint { x: 0.1494, y: 0.0557 });
            msg_void_cgpoint(desc.0, sel("setWhitePoint:"), CGPoint { x: 0.3127, y: 0.3290 });

            let disp_alloc = msg_id(disp_cls, sel_alloc);
            let disp_ptr = msg_id_1_id(disp_alloc, sel("initWithDescriptor:"), desc.0);
            if disp_ptr.is_null() {
                return Err(anyhow!(
                    "macOS rejected CGVirtualDisplay creation (initWithDescriptor returned nil)"
                ));
            }
            let display = ObjcOwned(disp_ptr);

            let mode_alloc = msg_id(mode_cls, sel_alloc);
            let mode_ptr = msg_id_u32_u32_f64(
                mode_alloc,
                sel("initWithWidth:height:refreshRate:"),
                spec.width,
                spec.height,
                60.0,
            );
            if mode_ptr.is_null() {
                return Err(anyhow!("Failed to allocate CGVirtualDisplayMode"));
            }
            let mode = ObjcOwned(mode_ptr);

            let mode_objs = [mode.0];
            let arr_alloc = msg_id(nsarray_cls, sel_alloc);
            let modes_arr_ptr = msg_id_objects_count(
                arr_alloc,
                sel("initWithObjects:count:"),
                mode_objs.as_ptr(),
                mode_objs.len(),
            );
            if modes_arr_ptr.is_null() {
                return Err(anyhow!("Failed to allocate NSArray for virtual display modes"));
            }
            let modes_arr = ObjcOwned(modes_arr_ptr);

            let settings_alloc = msg_id(settings_cls, sel_alloc);
            let settings_ptr = msg_id(settings_alloc, sel_init);
            if settings_ptr.is_null() {
                return Err(anyhow!("Failed to allocate CGVirtualDisplaySettings"));
            }
            let settings = ObjcOwned(settings_ptr);

            msg_void_u32(settings.0, sel("setHiDPI:"), if spec.hi_dpi { 1 } else { 0 });
            msg_void_id(settings.0, sel("setModes:"), modes_arr.0);

            if !msg_bool_id(display.0, sel("applySettings:"), settings.0) {
                return Err(anyhow!("CGVirtualDisplay applySettings failed"));
            }

            let display_id = msg_u32(display.0, sel("displayID"));
            if display_id == 0 {
                return Err(anyhow!("CGVirtualDisplay returned invalid displayID 0"));
            }

            // Poll CGGetActiveDisplayList up to 2s until WindowServer activates the new display
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                if is_display_active(display_id) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }

            Ok(MacVirtualDisplay {
                _display: display,
                _queue: queue,
                display_id,
                name: spec.name.clone(),
            })
        }
    }
}

/// Pure X11 xrandr, RandR 1.5 virtual monitor, VESA CVT, and Wayland headless output helpers
/// (compiled and unit-tested on all platforms).
#[cfg(any(target_os = "linux", test))]
pub(crate) mod xrandr_helpers {
    #[derive(Debug, Clone, PartialEq)]
    pub struct CvtModeline {
        pub mode_name: String,
        pub args: Vec<String>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct XrandrScreenBounds {
        pub current_w: u32,
        pub current_h: u32,
        pub max_w: u32,
        pub max_h: u32,
    }

    fn parse_xrandr_dim_pair(segment: &str) -> Option<(u32, u32)> {
        let (left, right) = segment.split_once('x')?;
        let w = left
            .split_whitespace()
            .last()?
            .trim()
            .parse::<u32>()
            .ok()?;
        let h = right
            .split_whitespace()
            .next()?
            .trim()
            .trim_end_matches(',')
            .parse::<u32>()
            .ok()?;
        if w > 0 && h > 0 {
            Some((w, h))
        } else {
            None
        }
    }

    /// Parses `"Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384"`
    /// into `(current_w, current_h, max_w, max_h)`.
    pub fn parse_xrandr_screen_bounds(xrandr_query: &str) -> Option<XrandrScreenBounds> {
        for line in xrandr_query.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with("Screen ") {
                continue;
            }
            let mut current: Option<(u32, u32)> = None;
            let mut maximum: Option<(u32, u32)> = None;
            for part in trimmed.split(',') {
                let seg = part.trim();
                if let Some(rest) = seg.strip_prefix("current") {
                    current = parse_xrandr_dim_pair(rest);
                } else if let Some(rest) = seg.strip_prefix("maximum") {
                    maximum = parse_xrandr_dim_pair(rest);
                }
            }
            if let (Some((current_w, current_h)), Some((max_w, max_h))) = (current, maximum) {
                return Some(XrandrScreenBounds {
                    current_w,
                    current_h,
                    max_w,
                    max_h,
                });
            }
        }
        None
    }

    fn parse_xrandr_geometry_token(token: &str) -> Option<(u32, u32, i32, i32)> {
        let (wh, rest) = token.split_once('+')?;
        let (w_str, h_str) = wh.split_once('x')?;
        let (x_str, y_str) = rest.split_once('+')?;
        let w = w_str.parse::<u32>().ok()?;
        let h = h_str.parse::<u32>().ok()?;
        let x = x_str.parse::<i32>().ok()?;
        let y = y_str.parse::<i32>().ok()?;
        if w > 0 && h > 0 {
            Some((w, h, x, y))
        } else {
            None
        }
    }

    /// Computes `(max_right_edge, max_bottom_edge)` across all active `connected ... WxH+X+Y`
    /// outputs reported by `xrandr --query`.
    pub fn parse_xrandr_active_outputs_bbox(xrandr_query: &str) -> Option<(u32, u32)> {
        let mut max_right = 0u32;
        let mut max_bottom = 0u32;
        let mut found = false;

        for line in xrandr_query.lines() {
            let mut parts = line.split_whitespace();
            let Some(_name) = parts.next() else { continue };
            let Some(state) = parts.next() else { continue };
            if state != "connected" {
                continue;
            }
            for tok in parts {
                if tok.starts_with('(') {
                    break;
                }
                if let Some((w, h, x, y)) = parse_xrandr_geometry_token(tok) {
                    let right = (x.max(0) as u32).saturating_add(w);
                    let bottom = (y.max(0) as u32).saturating_add(h);
                    max_right = max_right.max(right);
                    max_bottom = max_bottom.max(bottom);
                    found = true;
                    break;
                }
            }
        }

        if found && max_right > 0 && max_bottom > 0 {
            Some((max_right, max_bottom))
        } else {
            None
        }
    }

    /// Matches disconnected virtual CRTC outputs case-insensitively (`VIRTUAL1`, `Virtual-1`, etc.).
    pub fn find_disconnected_virtual_output(xrandr_query: &str) -> Option<String> {
        for line in xrandr_query.lines() {
            let mut parts = line.split_whitespace();
            let Some(name) = parts.next() else { continue };
            let Some(state) = parts.next() else { continue };
            if name.to_ascii_uppercase().starts_with("VIRTUAL") && state == "disconnected" {
                return Some(name.to_string());
            }
        }
        None
    }

    pub fn find_primary_connected_output(xrandr_query: &str) -> Option<String> {
        let mut first_connected: Option<String> = None;
        for line in xrandr_query.lines() {
            let mut parts = line.split_whitespace();
            let Some(name) = parts.next() else { continue };
            let Some(state) = parts.next() else { continue };
            if state == "connected" {
                if first_connected.is_none() {
                    first_connected = Some(name.to_string());
                }
                if parts.next() == Some("primary") {
                    return Some(name.to_string());
                }
            }
        }
        first_connected
    }

    /// Formats `xrandr --setmonitor <name> <w>/<w_mm>x<h>/<h_mm>+<x>+<y> none` arguments
    /// using ~140 DPI physical dimensions.
    pub fn build_xrandr_setmonitor_args(
        monitor_name: &str,
        width: u32,
        height: u32,
        x: i32,
        y: i32,
    ) -> Vec<String> {
        let w_mm = (((width as f64) / 140.0) * 25.4).round().max(50.0) as u32;
        let h_mm = (((height as f64) / 140.0) * 25.4).round().max(50.0) as u32;
        vec![
            "--setmonitor".to_string(),
            monitor_name.to_string(),
            format!("{width}/{w_mm}x{height}/{h_mm}+{x}+{y}"),
            "none".to_string(),
        ]
    }

    /// Extracts `HEADLESS-*` output names from Sway (`swaymsg -t get_outputs`) or Hyprland
    /// (`hyprctl monitors -j`) JSON array output.
    pub fn extract_headless_output_names_from_json(json_stdout: &str) -> Vec<String> {
        let Ok(serde_json::Value::Array(items)) =
            serde_json::from_str::<serde_json::Value>(json_stdout)
        else {
            return Vec::new();
        };
        items
            .iter()
            .filter_map(|item| item.get("name").and_then(|v| v.as_str()))
            .filter(|name| name.to_ascii_uppercase().starts_with("HEADLESS-"))
            .map(str::to_string)
            .collect()
    }

    /// Parses output from `cvt <w> <h> <hz>` into `(mode_name, xrandr --newmode args)`.
    pub fn parse_cvt_output(cvt_stdout: &str, mode_name: &str) -> Option<CvtModeline> {
        for line in cvt_stdout.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("Modeline") {
                let tokens: Vec<&str> = rest.split_whitespace().collect();
                if tokens.len() >= 11 {
                    let mut args = vec![mode_name.to_string()];
                    args.extend(tokens[1..].iter().map(|s| (*s).to_string()));
                    return Some(CvtModeline {
                        mode_name: mode_name.to_string(),
                        args,
                    });
                }
            }
        }
        None
    }

    /// Pure-Rust VESA CVT 1.2 (standard CRT/LCD non-RB) modeline generator for 60Hz fallback
    /// when `cvt` CLI is not installed on the Linux host.
    pub fn generate_cvt_modeline(width: u32, height: u32, refresh_hz: f64, mode_name: &str) -> CvtModeline {
        const CELL_GRAN: f64 = 8.0;
        const MIN_VSYNC_BP: f64 = 550.0;
        const MIN_V_PORCH: f64 = 3.0;
        const C_PRIME: f64 = 30.0;
        const M_PRIME: f64 = 300.0;

        let h_pixels = ((width as f64) / CELL_GRAN).floor() * CELL_GRAN;
        let v_lines = height as f64;
        let v_field_rate_rqd = refresh_hz.clamp(30.0, 120.0);

        // VESA CVT sync width lookup by aspect ratio
        let aspect = width as f64 / height.max(1) as f64;
        let v_sync_rnd: f64 = if (aspect - 4.0 / 3.0).abs() < 0.05 {
            4.0
        } else if (aspect - 16.0 / 9.0).abs() < 0.05 {
            5.0
        } else if (aspect - 16.0 / 10.0).abs() < 0.05 {
            6.0
        } else {
            10.0
        };

        let h_period_est = ((1.0 / v_field_rate_rqd) - MIN_VSYNC_BP / 1_000_000.0)
            / (v_lines + MIN_V_PORCH)
            * 1_000_000.0;
        let v_sync_bp = ((MIN_VSYNC_BP / h_period_est).floor() + 1.0).max(v_sync_rnd + 6.0);
        let total_v_lines = v_lines + v_sync_bp + MIN_V_PORCH;

        let ideal_duty_cycle = (C_PRIME - (M_PRIME * h_period_est / 1000.0)).max(20.0);
        let h_blank = ((h_pixels * ideal_duty_cycle / (100.0 - ideal_duty_cycle)) / (2.0 * CELL_GRAN))
            .floor()
            * (2.0 * CELL_GRAN);
        let total_pixels = h_pixels + h_blank;
        let act_pixel_freq_mhz =
            (((total_pixels / h_period_est) / 0.25).floor() * 0.25).max(12.0);

        let h_sync = ((0.08 * total_pixels) / CELL_GRAN).floor() * CELL_GRAN;
        let h_front_porch = (h_blank / 2.0) - h_sync;

        let h_disp = h_pixels as u32;
        let h_sync_start = (h_pixels + h_front_porch) as u32;
        let h_sync_end = (h_pixels + h_front_porch + h_sync) as u32;
        let h_total = total_pixels as u32;

        let v_disp = v_lines as u32;
        let v_sync_start = (v_lines + MIN_V_PORCH) as u32;
        let v_sync_end = (v_lines + MIN_V_PORCH + v_sync_rnd) as u32;
        let v_total = total_v_lines as u32;

        CvtModeline {
            mode_name: mode_name.to_string(),
            args: vec![
                mode_name.to_string(),
                format!("{act_pixel_freq_mhz:.2}"),
                h_disp.to_string(),
                h_sync_start.to_string(),
                h_sync_end.to_string(),
                h_total.to_string(),
                v_disp.to_string(),
                v_sync_start.to_string(),
                v_sync_end.to_string(),
                v_total.to_string(),
                "-hsync".to_string(),
                "+vsync".to_string(),
            ],
        }
    }
}

#[cfg(target_os = "linux")]
mod linux_vdisp {
    use anyhow::{anyhow, Context, Result};
    use std::process::Command;
    use std::time::{Duration, Instant};

    use super::xrandr_helpers::{
        build_xrandr_setmonitor_args, extract_headless_output_names_from_json,
        find_disconnected_virtual_output, find_primary_connected_output, generate_cvt_modeline,
        parse_cvt_output, parse_xrandr_active_outputs_bbox, parse_xrandr_screen_bounds,
    };
    use super::{
        SanitizedVirtualDisplaySpec, VirtualDisplayRegion, VirtualDisplaySnapshot,
        VIRTUAL_REGION_ID_BASE,
    };

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum WaylandCompositor {
        Sway,
        Hyprland,
    }

    pub enum LinuxVirtualDisplay {
        XrandrCrtcOutput {
            output_name: String,
            mode_name: String,
            name: String,
        },
        XrandrVirtualMonitor {
            region: VirtualDisplayRegion,
            orig_fb_w: u32,
            orig_fb_h: u32,
        },
        WaylandHeadless {
            compositor: WaylandCompositor,
            output_name: String,
            name: String,
        },
    }

    impl LinuxVirtualDisplay {
        pub fn native_id(&self) -> u32 {
            match self {
                Self::XrandrVirtualMonitor { region, .. } => region.native_id,
                Self::XrandrCrtcOutput { .. } | Self::WaylandHeadless { .. } => 0,
            }
        }

        pub fn display_name(&self) -> &str {
            match self {
                Self::XrandrVirtualMonitor { region, .. } => &region.name,
                Self::XrandrCrtcOutput { output_name, .. }
                | Self::WaylandHeadless { output_name, .. } => output_name,
            }
        }

        pub fn output_name(&self) -> String {
            match self {
                Self::XrandrVirtualMonitor { region, .. } => region.monitor_name.clone(),
                Self::XrandrCrtcOutput { output_name, .. }
                | Self::WaylandHeadless { output_name, .. } => output_name.clone(),
            }
        }

        pub fn orig_fb(&self) -> Option<(u32, u32)> {
            match self {
                Self::XrandrVirtualMonitor {
                    orig_fb_w,
                    orig_fb_h,
                    ..
                } => Some((*orig_fb_w, *orig_fb_h)),
                _ => None,
            }
        }

        pub fn matches_name(&self, query: &str) -> bool {
            match self {
                Self::XrandrCrtcOutput {
                    output_name, name, ..
                }
                | Self::WaylandHeadless {
                    output_name, name, ..
                } => output_name.eq_ignore_ascii_case(query) || name.eq_ignore_ascii_case(query),
                Self::XrandrVirtualMonitor { region, .. } => {
                    region.name.eq_ignore_ascii_case(query)
                        || region.monitor_name.eq_ignore_ascii_case(query)
                }
            }
        }

        pub fn collect_snapshot(&self, snap: &mut VirtualDisplaySnapshot) {
            match self {
                Self::XrandrCrtcOutput {
                    output_name, name, ..
                }
                | Self::WaylandHeadless {
                    output_name, name, ..
                } => {
                    snap.names.insert(output_name.clone());
                    snap.names.insert(name.clone());
                }
                Self::XrandrVirtualMonitor { region, .. } => {
                    if region.native_id != 0 {
                        snap.native_ids.insert(region.native_id);
                    }
                    snap.names.insert(region.name.clone());
                    snap.names.insert(region.monitor_name.clone());
                    snap.regions.push(region.clone());
                }
            }
        }
    }

    impl Drop for LinuxVirtualDisplay {
        fn drop(&mut self) {
            match self {
                Self::XrandrCrtcOutput {
                    output_name,
                    mode_name,
                    ..
                } => {
                    let _ = Command::new("xrandr")
                        .args(["--output", output_name, "--off"])
                        .output();
                    let _ = Command::new("xrandr")
                        .args(["--delmode", output_name, mode_name])
                        .output();
                    let _ = Command::new("xrandr")
                        .args(["--rmmode", mode_name])
                        .output();
                }
                Self::XrandrVirtualMonitor { region, .. } => {
                    let _ = Command::new("xrandr")
                        .args(["--delmonitor", &region.monitor_name])
                        .output();
                }
                Self::WaylandHeadless {
                    compositor,
                    output_name,
                    ..
                } => match compositor {
                    WaylandCompositor::Sway => {
                        let _ = Command::new("swaymsg")
                            .args(["output", output_name, "unplug"])
                            .output();
                    }
                    WaylandCompositor::Hyprland => {
                        let _ = Command::new("hyprctl")
                            .args(["output", "remove", output_name])
                            .output();
                    }
                },
            }
        }
    }

    fn env_non_empty(key: &str) -> bool {
        std::env::var(key)
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
    }

    fn is_wayland_session() -> bool {
        let has_wayland = env_non_empty("WAYLAND_DISPLAY");
        let session_type = std::env::var("XDG_SESSION_TYPE")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        has_wayland && session_type != "x11"
    }

    fn detect_wayland_compositor() -> Option<WaylandCompositor> {
        if env_non_empty("SWAYSOCK") {
            let ok = Command::new("swaymsg")
                .args(["-t", "get_version"])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if ok {
                return Some(WaylandCompositor::Sway);
            }
        }
        if env_non_empty("HYPRLAND_INSTANCE_SIGNATURE") {
            let ok = Command::new("hyprctl")
                .arg("version")
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if ok {
                return Some(WaylandCompositor::Hyprland);
            }
        }
        None
    }

    fn xrandr_supports_virtual_monitors(query_text: &str) -> bool {
        let list_ok = Command::new("xrandr")
            .arg("--listmonitors")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !list_ok {
            return false;
        }
        let Some(bounds) = parse_xrandr_screen_bounds(query_text) else {
            return false;
        };
        let right_edge = parse_xrandr_active_outputs_bbox(query_text)
            .map(|(r, _)| r)
            .unwrap_or(bounds.current_w);
        bounds.max_w >= right_edge.saturating_add(640) && bounds.max_h >= 480
    }

    pub fn is_supported() -> bool {
        if is_wayland_session() {
            return detect_wayland_compositor().is_some();
        }
        let Ok(out) = Command::new("xrandr").arg("--query").output() else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        // Tier 1: disconnected VIRTUAL* / Virtual-* output (vkms / evdi / Intel VirtualHeads)
        if find_disconnected_virtual_output(&text).is_some() {
            return true;
        }
        // Tier 2: Stock Xubuntu / Ubuntu X11 via RandR 1.5 virtual monitors
        xrandr_supports_virtual_monitors(&text)
    }

    fn create_xrandr_crtc_output(
        query_text: &str,
        output_name: String,
        spec: &SanitizedVirtualDisplaySpec,
        slot: u32,
    ) -> Result<LinuxVirtualDisplay> {
        let primary_output = find_primary_connected_output(query_text);
        let requested_mode = format!("AGG_{}x{}_{slot}", spec.width, spec.height);
        let modeline = Command::new("cvt")
            .args([spec.width.to_string(), spec.height.to_string(), "60".to_string()])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| parse_cvt_output(&String::from_utf8_lossy(&o.stdout), &requested_mode))
            .unwrap_or_else(|| {
                generate_cvt_modeline(spec.width, spec.height, 60.0, &requested_mode)
            });
        let mode_name = modeline.mode_name;

        // Clean any stale mode with the same name before creating
        let _ = Command::new("xrandr")
            .args(["--delmode", &output_name, &mode_name])
            .output();
        let _ = Command::new("xrandr")
            .args(["--rmmode", &mode_name])
            .output();

        let newmode = Command::new("xrandr")
            .arg("--newmode")
            .args(&modeline.args)
            .output()
            .context("Failed to run xrandr --newmode")?;
        if !newmode.status.success() {
            return Err(anyhow!(
                "xrandr --newmode failed: {}",
                String::from_utf8_lossy(&newmode.stderr).trim()
            ));
        }

        let addmode = Command::new("xrandr")
            .args(["--addmode", &output_name, &mode_name])
            .output()
            .context("Failed to run xrandr --addmode")?;
        if !addmode.status.success() {
            let _ = Command::new("xrandr").args(["--rmmode", &mode_name]).output();
            return Err(anyhow!(
                "xrandr --addmode failed: {}",
                String::from_utf8_lossy(&addmode.stderr).trim()
            ));
        }

        let mut enable_cmd = Command::new("xrandr");
        enable_cmd.args(["--output", &output_name, "--mode", &mode_name]);
        if let Some(ref primary) = primary_output {
            enable_cmd.args(["--right-of", primary]);
        }
        let enable = enable_cmd
            .output()
            .context("Failed to enable virtual X11 output")?;
        if !enable.status.success() {
            let _ = Command::new("xrandr")
                .args(["--delmode", &output_name, &mode_name])
                .output();
            let _ = Command::new("xrandr").args(["--rmmode", &mode_name]).output();
            return Err(anyhow!(
                "xrandr enable output failed: {}",
                String::from_utf8_lossy(&enable.stderr).trim()
            ));
        }

        // Brief settle so xcap sees the newly enabled XRandR screen
        std::thread::sleep(Duration::from_millis(250));

        Ok(LinuxVirtualDisplay::XrandrCrtcOutput {
            output_name,
            mode_name,
            name: spec.name.clone(),
        })
    }

    fn create_xrandr_virtual_monitor(
        query_text: &str,
        spec: &SanitizedVirtualDisplaySpec,
        slot: u32,
        existing_regions: &[VirtualDisplayRegion],
    ) -> Result<LinuxVirtualDisplay> {
        let screen_bounds = parse_xrandr_screen_bounds(query_text)
            .ok_or_else(|| anyhow!("Unable to parse X11 screen framebuffer bounds from xrandr"))?;
        let (phys_right, phys_bottom) = parse_xrandr_active_outputs_bbox(query_text)
            .unwrap_or((screen_bounds.current_w, screen_bounds.current_h));

        let mut right_edge = phys_right;
        let mut bottom_edge = phys_bottom;
        for region in existing_regions {
            let r_right = (region.x.max(0) as u32).saturating_add(region.width);
            let r_bottom = (region.y.max(0) as u32).saturating_add(region.height);
            right_edge = right_edge.max(r_right);
            bottom_edge = bottom_edge.max(r_bottom);
        }

        let vx = right_edge;
        let vy = 0u32;
        let vw = spec.width;
        let vh = spec.height;
        let new_fb_w = vx.saturating_add(vw);
        let new_fb_h = bottom_edge.max(vh);

        if new_fb_w > screen_bounds.max_w || new_fb_h > screen_bounds.max_h {
            return Err(anyhow!(
                "Requested virtual display ({vw}x{vh} -> framebuffer {new_fb_w}x{new_fb_h}) exceeds X11 GPU maximum framebuffer {}x{}",
                screen_bounds.max_w,
                screen_bounds.max_h
            ));
        }

        let monitor_name = format!("Aggregate-{}", slot.saturating_add(1));
        let _ = Command::new("xrandr")
            .args(["--delmonitor", &monitor_name])
            .output();

        let fb_arg = format!("{new_fb_w}x{new_fb_h}");
        let fb_out = Command::new("xrandr")
            .args(["--fb", &fb_arg])
            .output()
            .context("Failed to execute xrandr --fb")?;
        if !fb_out.status.success() {
            return Err(anyhow!(
                "xrandr --fb {fb_arg} failed: {}",
                String::from_utf8_lossy(&fb_out.stderr).trim()
            ));
        }

        let setmon_args =
            build_xrandr_setmonitor_args(&monitor_name, vw, vh, vx as i32, vy as i32);
        let setmon_out = Command::new("xrandr")
            .args(&setmon_args)
            .output()
            .context("Failed to execute xrandr --setmonitor")?;
        if !setmon_out.status.success() {
            let revert_fb = format!("{}x{}", screen_bounds.current_w, screen_bounds.current_h);
            let _ = Command::new("xrandr").args(["--fb", &revert_fb]).output();
            return Err(anyhow!(
                "xrandr --setmonitor failed: {}",
                String::from_utf8_lossy(&setmon_out.stderr).trim()
            ));
        }

        // Brief settle so the X11 WM / desktop panel registers the new RandR 1.5 monitor
        std::thread::sleep(Duration::from_millis(150));

        let region = VirtualDisplayRegion {
            native_id: VIRTUAL_REGION_ID_BASE.wrapping_add(slot.saturating_add(1)),
            name: spec.name.clone(),
            monitor_name,
            x: vx as i32,
            y: vy as i32,
            width: vw,
            height: vh,
        };

        Ok(LinuxVirtualDisplay::XrandrVirtualMonitor {
            region,
            orig_fb_w: screen_bounds.current_w,
            orig_fb_h: screen_bounds.current_h,
        })
    }

    pub fn reconcile_xrandr_framebuffer(
        remaining_regions: &[VirtualDisplayRegion],
        orig_fb: Option<(u32, u32)>,
    ) {
        let query_text = Command::new("xrandr")
            .arg("--query")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .unwrap_or_default();

        let (mut target_w, mut target_h) = parse_xrandr_active_outputs_bbox(&query_text)
            .or(orig_fb)
            .unwrap_or((0, 0));

        for r in remaining_regions {
            let rr = (r.x.max(0) as u32).saturating_add(r.width);
            let rb = (r.y.max(0) as u32).saturating_add(r.height);
            target_w = target_w.max(rr);
            target_h = target_h.max(rb);
        }

        if target_w > 0 && target_h > 0 {
            let fb_arg = format!("{target_w}x{target_h}");
            let _ = Command::new("xrandr").args(["--fb", &fb_arg]).output();
        }
    }

    fn query_wayland_headless_outputs(compositor: WaylandCompositor) -> Vec<String> {
        let out = match compositor {
            WaylandCompositor::Sway => Command::new("swaymsg").args(["-t", "get_outputs"]).output(),
            WaylandCompositor::Hyprland => {
                Command::new("hyprctl").args(["monitors", "-j"]).output()
            }
        };
        let Ok(out) = out else {
            return Vec::new();
        };
        if !out.status.success() {
            return Vec::new();
        }
        extract_headless_output_names_from_json(&String::from_utf8_lossy(&out.stdout))
    }

    fn create_wayland_headless(
        compositor: WaylandCompositor,
        spec: &SanitizedVirtualDisplaySpec,
    ) -> Result<LinuxVirtualDisplay> {
        let before = query_wayland_headless_outputs(compositor);

        let create_out = match compositor {
            WaylandCompositor::Sway => Command::new("swaymsg")
                .arg("create_output")
                .output()
                .context("Failed to execute swaymsg create_output")?,
            WaylandCompositor::Hyprland => Command::new("hyprctl")
                .args(["output", "create", "headless"])
                .output()
                .context("Failed to execute hyprctl output create headless")?,
        };
        if !create_out.status.success() {
            return Err(anyhow!(
                "Failed to create Wayland headless output: {}",
                String::from_utf8_lossy(&create_out.stderr).trim()
            ));
        }

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut created_output: Option<String> = None;
        while Instant::now() < deadline {
            let after = query_wayland_headless_outputs(compositor);
            if let Some(new_name) = after.into_iter().find(|n| !before.contains(n)) {
                created_output = Some(new_name);
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let output_name = created_output.ok_or_else(|| {
            anyhow!("Compositor did not report a new HEADLESS-* output after creation")
        })?;

        let cfg_res = match compositor {
            WaylandCompositor::Sway => Command::new("swaymsg")
                .args([
                    "output",
                    &output_name,
                    "resolution",
                    &format!("{}x{}@60Hz", spec.width, spec.height),
                ])
                .output(),
            WaylandCompositor::Hyprland => Command::new("hyprctl")
                .args([
                    "keyword",
                    "monitor",
                    &format!("{output_name},{}x{}@60,auto,1", spec.width, spec.height),
                ])
                .output(),
        };
        if let Ok(out) = cfg_res {
            if !out.status.success() {
                tracing::warn!(
                    output = %output_name,
                    stderr = %String::from_utf8_lossy(&out.stderr).trim(),
                    "Wayland headless resolution command returned non-zero status"
                );
            }
        }

        std::thread::sleep(Duration::from_millis(200));

        Ok(LinuxVirtualDisplay::WaylandHeadless {
            compositor,
            output_name,
            name: spec.name.clone(),
        })
    }

    pub fn create_display(
        spec: &SanitizedVirtualDisplaySpec,
        slot: u32,
        existing_regions: &[VirtualDisplayRegion],
    ) -> Result<LinuxVirtualDisplay> {
        // Tier 3: Sway / Hyprland Wayland headless output
        if is_wayland_session() {
            let compositor = detect_wayland_compositor().ok_or_else(|| {
                anyhow!(
                    "Extended virtual displays on Wayland require Sway (swaymsg) or Hyprland (hyprctl); on GNOME/KDE/XFCE use an X11 session"
                )
            })?;
            return create_wayland_headless(compositor, spec);
        }

        let query_out = Command::new("xrandr")
            .arg("--query")
            .output()
            .context("Failed to execute xrandr --query")?;
        if !query_out.status.success() {
            return Err(anyhow!("xrandr --query failed"));
        }
        let query_text = String::from_utf8_lossy(&query_out.stdout);

        // Tier 1: Dedicated disconnected VIRTUAL* / Virtual-* output (vkms / evdi / Intel VirtualHeads)
        if let Some(output_name) = find_disconnected_virtual_output(&query_text) {
            return create_xrandr_crtc_output(&query_text, output_name, spec, slot);
        }

        // Tier 2: Stock Xubuntu / Ubuntu X11 via RandR 1.5 virtual monitor (zero drivers / root)
        if xrandr_supports_virtual_monitors(&query_text) {
            return create_xrandr_virtual_monitor(&query_text, spec, slot, existing_regions);
        }

        Err(anyhow!(
            "No virtual display backend available (requires X11 RandR 1.5 / VIRTUAL* output, or Sway/Hyprland Wayland)"
        ))
    }
}

/// Returns true only when this OS supports creating native extended virtual displays.
pub fn is_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos_vdisp::is_supported()
    }
    #[cfg(target_os = "linux")]
    {
        linux_vdisp::is_supported()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        false
    }
}

enum ManagedVirtualDisplay {
    #[cfg(target_os = "macos")]
    Mac(macos_vdisp::MacVirtualDisplay),
    #[cfg(target_os = "linux")]
    Linux(linux_vdisp::LinuxVirtualDisplay),
}

impl ManagedVirtualDisplay {
    fn native_id(&self) -> u32 {
        match *self {
            #[cfg(target_os = "macos")]
            Self::Mac(ref m) => m.display_id,
            #[cfg(target_os = "linux")]
            Self::Linux(ref l) => l.native_id(),
        }
    }

    #[allow(unused_variables)]
    fn matches_name(&self, query: &str) -> bool {
        match *self {
            #[cfg(target_os = "macos")]
            Self::Mac(ref m) => m.name.eq_ignore_ascii_case(query),
            #[cfg(target_os = "linux")]
            Self::Linux(ref l) => l.matches_name(query),
        }
    }

    #[allow(unused_variables)]
    fn collect_snapshot(&self, snap: &mut VirtualDisplaySnapshot) {
        match *self {
            #[cfg(target_os = "macos")]
            Self::Mac(ref m) => {
                if m.display_id != 0 {
                    snap.native_ids.insert(m.display_id);
                }
                snap.names.insert(m.name.clone());
            }
            #[cfg(target_os = "linux")]
            Self::Linux(ref l) => l.collect_snapshot(snap),
        }
    }
}

/// Owns all active virtual extended displays (max 2) and automatically destroys them on `Drop`.
#[derive(Default)]
pub struct VirtualDisplayManager {
    displays: Vec<ManagedVirtualDisplay>,
    next_slot: u32,
    #[cfg(target_os = "linux")]
    randr_orig_fb: Option<(u32, u32)>,
}

impl VirtualDisplayManager {
    #[cfg(target_os = "linux")]
    fn reconcile_after_remove(&mut self) {
        if self.randr_orig_fb.is_some() {
            let snap = self.snapshot();
            linux_vdisp::reconcile_xrandr_framebuffer(&snap.regions, self.randr_orig_fb);
            if snap.regions.is_empty() {
                self.randr_orig_fb = None;
            }
        }
    }

    pub fn create(
        &mut self,
        width: u32,
        height: u32,
        name: Option<&str>,
        hi_dpi: bool,
    ) -> Result<VirtualDisplayHandle> {
        if !is_supported() {
            return Err(anyhow!(
                "Extended virtual displays are not supported on this host"
            ));
        }
        if self.displays.len() >= MAX_VIRTUAL_DISPLAYS {
            return Err(anyhow!(
                "Maximum of {MAX_VIRTUAL_DISPLAYS} virtual extended displays already active; remove one first"
            ));
        }

        let spec = sanitize_virtual_display_spec(width, height, name, hi_dpi);
        let slot = self.next_slot;
        self.next_slot = self.next_slot.wrapping_add(1);

        #[cfg(target_os = "macos")]
        {
            let created = macos_vdisp::create_display(&spec, slot)?;
            let handle = VirtualDisplayHandle {
                native_id: created.display_id,
                name: created.name.clone(),
                width: spec.width,
                height: spec.height,
                output_name: None,
            };
            info!(
                display_id = created.display_id,
                width = spec.width,
                height = spec.height,
                hi_dpi = spec.hi_dpi,
                name = %created.name,
                "Created macOS CGVirtualDisplay extended monitor"
            );
            self.displays.push(ManagedVirtualDisplay::Mac(created));
            Ok(handle)
        }

        #[cfg(target_os = "linux")]
        {
            let existing_regions = self.snapshot().regions;
            let created = linux_vdisp::create_display(&spec, slot, &existing_regions)?;
            if self.randr_orig_fb.is_none() {
                self.randr_orig_fb = created.orig_fb();
            }
            let handle = VirtualDisplayHandle {
                native_id: created.native_id(),
                name: created.display_name().to_string(),
                width: spec.width,
                height: spec.height,
                output_name: Some(created.output_name()),
            };
            info!(
                native_id = handle.native_id,
                output = ?handle.output_name,
                name = %handle.name,
                width = spec.width,
                height = spec.height,
                "Created Linux virtual extended monitor"
            );
            self.displays.push(ManagedVirtualDisplay::Linux(created));
            Ok(handle)
        }

        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (spec, slot);
            Err(anyhow!(
                "Extended virtual displays are not supported on this operating system"
            ))
        }
    }

    pub fn remove_by_native_id(&mut self, native_id: u32) -> bool {
        if native_id == 0 {
            return false;
        }
        if let Some(pos) = self.displays.iter().position(|d| d.native_id() == native_id) {
            let _removed = self.displays.remove(pos);
            drop(_removed);
            #[cfg(target_os = "linux")]
            self.reconcile_after_remove();
            info!(native_id, "Removed virtual extended display by native ID");
            return true;
        }
        false
    }

    pub fn remove_by_name(&mut self, name: &str) -> bool {
        if name.trim().is_empty() {
            return false;
        }
        if let Some(pos) = self.displays.iter().position(|d| d.matches_name(name)) {
            let _removed = self.displays.remove(pos);
            drop(_removed);
            #[cfg(target_os = "linux")]
            self.reconcile_after_remove();
            info!(name, "Removed virtual extended display by name");
            return true;
        }
        false
    }

    #[allow(dead_code)]
    pub fn is_virtual_native_id(&self, native_id: u32) -> bool {
        native_id != 0 && self.displays.iter().any(|d| d.native_id() == native_id)
    }

    #[allow(dead_code)]
    pub fn is_virtual_name(&self, name: &str) -> bool {
        !name.trim().is_empty() && self.displays.iter().any(|d| d.matches_name(name))
    }

    pub fn snapshot(&self) -> VirtualDisplaySnapshot {
        let mut snap = VirtualDisplaySnapshot::default();
        for d in &self.displays {
            d.collect_snapshot(&mut snap);
        }
        snap
    }

    pub fn remove_all(&mut self) {
        if !self.displays.is_empty() {
            info!(count = self.displays.len(), "Cleaning up all virtual extended displays");
            self.displays.clear();
            #[cfg(target_os = "linux")]
            self.reconcile_after_remove();
        }
    }
}

impl Drop for VirtualDisplayManager {
    fn drop(&mut self) {
        self.remove_all();
    }
}

#[cfg(test)]
mod tests {
    use super::xrandr_helpers::{
        build_xrandr_setmonitor_args, extract_headless_output_names_from_json,
        find_disconnected_virtual_output, find_primary_connected_output, generate_cvt_modeline,
        parse_cvt_output, parse_xrandr_active_outputs_bbox, parse_xrandr_screen_bounds,
        XrandrScreenBounds,
    };
    use super::*;

    #[test]
    fn sanitize_virtual_display_spec_clamps_even_dims_and_name() {
        let low = sanitize_virtual_display_spec(301, 201, Some("   "), false);
        assert_eq!(low.width, 640);
        assert_eq!(low.height, 480);
        assert_eq!(low.name, DEFAULT_DISPLAY_NAME);
        assert!(!low.hi_dpi);

        let odd = sanitize_virtual_display_spec(1921, 1081, Some("  Tablet\x07Monitor  "), true);
        assert_eq!(odd.width, 1920);
        assert_eq!(odd.height, 1080);
        assert_eq!(odd.name, "TabletMonitor");
        assert!(odd.hi_dpi);

        let huge_name = "X".repeat(100);
        let high = sanitize_virtual_display_spec(9999, 9999, Some(&huge_name), true);
        assert_eq!(high.width, 3840);
        assert_eq!(high.height, 2160);
        assert_eq!(high.name.chars().count(), MAX_NAME_CHARS);
    }

    #[test]
    fn xrandr_helpers_detect_virtual_and_primary_outputs() {
        let sample = "\
Screen 0: minimum 320 x 200, current 2560 x 1440, maximum 16384 x 16384
DP-1 connected primary 2560x1440+0+0 (normal left inverted right x axis y axis) 600mm x 340mm
HDMI-1 disconnected (normal left inverted right x axis y axis)
VIRTUAL1 connected 1920x1080+2560+0
VIRTUAL2 disconnected (normal left inverted right x axis y axis)
";
        assert_eq!(
            find_disconnected_virtual_output(sample),
            Some("VIRTUAL2".to_string())
        );
        assert_eq!(
            find_primary_connected_output(sample),
            Some("DP-1".to_string())
        );

        // Case-insensitive Virtual-1 / vkms / evdi output detection
        let vkms_sample = "\
Screen 0: minimum 8 x 8, current 1920 x 1080, maximum 32767 x 32767
eDP-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis)
Virtual-1 disconnected (normal left inverted right x axis y axis)
";
        assert_eq!(
            find_disconnected_virtual_output(vkms_sample),
            Some("Virtual-1".to_string())
        );
        assert_eq!(
            find_disconnected_virtual_output("eDP-1 connected primary 1920x1080+0+0\n"),
            None
        );
    }

    #[test]
    fn parse_xrandr_screen_bounds_and_active_outputs_bbox_handles_multi_monitor() {
        let sample = "\
Screen 0: minimum 320 x 200, current 3840 x 1440, maximum 16384 x 16384
eDP-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 344mm x 194mm
   1920x1080     60.00*+
HDMI-1 connected 1920x1440+1920+0 (normal left inverted right x axis y axis) 597mm x 336mm
DP-2 connected (normal left inverted right x axis y axis)
DP-3 disconnected (normal left inverted right x axis y axis)
";
        let bounds = parse_xrandr_screen_bounds(sample).expect("screen bounds should parse");
        assert_eq!(
            bounds,
            XrandrScreenBounds {
                current_w: 3840,
                current_h: 1440,
                max_w: 16384,
                max_h: 16384,
            }
        );

        let bbox = parse_xrandr_active_outputs_bbox(sample).expect("active bbox should parse");
        assert_eq!(bbox, (3840, 1440));
    }

    #[test]
    fn randr_setmonitor_args_and_wayland_headless_json_parsing() {
        let args = build_xrandr_setmonitor_args("Aggregate-1", 1920, 1080, 1920, 0);
        assert_eq!(
            args,
            vec![
                "--setmonitor",
                "Aggregate-1",
                "1920/348x1080/196+1920+0",
                "none",
            ]
        );

        let sway_json = r#"[
            {"name": "eDP-1", "active": true},
            {"name": "HEADLESS-1", "active": true},
            {"name": "headless-2", "active": true}
        ]"#;
        assert_eq!(
            extract_headless_output_names_from_json(sway_json),
            vec!["HEADLESS-1".to_string(), "headless-2".to_string()]
        );
    }

    #[test]
    fn cvt_modeline_parser_and_generator_produce_valid_xrandr_args() {
        let cvt_out = "\
# 1920x1080 59.96 Hz (CVT 2.07M9) hsync: 67.16 kHz; pclk: 173.00 MHz
Modeline \"1920x1080_60.00\"  173.00  1920 2048 2248 2576  1080 1083 1088 1120 -hsync +vsync
";
        let parsed = parse_cvt_output(cvt_out, "AGG_1920x1080_0").expect("should parse cvt");
        assert_eq!(parsed.mode_name, "AGG_1920x1080_0");
        assert_eq!(parsed.args[0], "AGG_1920x1080_0");
        assert_eq!(parsed.args[1], "173.00");
        assert_eq!(parsed.args[2], "1920");
        assert_eq!(parsed.args[6], "1080");

        let generated = generate_cvt_modeline(1920, 1080, 60.0, "AGG_1920x1080_0");
        assert_eq!(generated.mode_name, "AGG_1920x1080_0");
        assert_eq!(generated.args.len(), 12);
        assert_eq!(generated.args[0], "AGG_1920x1080_0");
        assert_eq!(generated.args[2], "1920");
        assert_eq!(generated.args[6], "1080");
        assert_eq!(generated.args[10], "-hsync");
        assert_eq!(generated.args[11], "+vsync");
        let h_total: u32 = generated.args[5].parse().unwrap();
        let v_total: u32 = generated.args[9].parse().unwrap();
        assert!(h_total > 1920 && v_total > 1080);
    }

    #[test]
    fn virtual_display_snapshot_matches_id_and_case_insensitive_name() {
        let mut snap = VirtualDisplaySnapshot::default();
        snap.native_ids.insert(4242);
        snap.names.insert("Aggregate Display".to_string());
        snap.regions.push(VirtualDisplayRegion {
            native_id: VIRTUAL_REGION_ID_BASE + 1,
            name: "2nd Screen".to_string(),
            monitor_name: "Aggregate-1".to_string(),
            x: 1920,
            y: 0,
            width: 1920,
            height: 1080,
        });
        assert!(snap.matches(4242, "Other Name"));
        assert!(snap.matches(0, "aggregate display"));
        assert!(snap.matches(VIRTUAL_REGION_ID_BASE + 1, "Unknown"));
        assert!(snap.matches(0, "aggregate-1"));
        assert!(!snap.matches(0, "Built-in Retina Display"));
        assert!(!snap.matches(1234, "Built-in Retina Display"));
    }
}
