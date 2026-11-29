use anyhow::{anyhow, Result};
use std::collections::HashSet;
use tracing::info;

pub const MAX_VIRTUAL_DISPLAYS: usize = 2;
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

#[derive(Debug, Clone, Default)]
pub struct VirtualDisplaySnapshot {
    pub native_ids: HashSet<u32>,
    pub names: HashSet<String>,
}

impl VirtualDisplaySnapshot {
    pub fn matches(&self, native_id: u32, name: &str) -> bool {
        (native_id != 0 && self.native_ids.contains(&native_id))
            || self.names.iter().any(|n| n.eq_ignore_ascii_case(name))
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

/// Pure X11 xrandr & VESA CVT modeline helpers (compiled and unit-tested on all platforms).
#[cfg(any(target_os = "linux", test))]
pub(crate) mod xrandr_helpers {
    #[derive(Debug, Clone, PartialEq)]
    pub struct CvtModeline {
        pub mode_name: String,
        pub args: Vec<String>,
    }

    pub fn find_disconnected_virtual_output(xrandr_query: &str) -> Option<String> {
        for line in xrandr_query.lines() {
            let mut parts = line.split_whitespace();
            let Some(name) = parts.next() else { continue };
            let Some(state) = parts.next() else { continue };
            if name.starts_with("VIRTUAL") && state == "disconnected" {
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

    use super::xrandr_helpers::{
        find_disconnected_virtual_output, find_primary_connected_output, generate_cvt_modeline,
        parse_cvt_output,
    };
    use super::SanitizedVirtualDisplaySpec;

    pub struct LinuxVirtualDisplay {
        pub output_name: String,
        pub mode_name: String,
        pub name: String,
    }

    impl Drop for LinuxVirtualDisplay {
        fn drop(&mut self) {
            let _ = Command::new("xrandr")
                .args(["--output", &self.output_name, "--off"])
                .output();
            let _ = Command::new("xrandr")
                .args(["--delmode", &self.output_name, &self.mode_name])
                .output();
            let _ = Command::new("xrandr")
                .args(["--rmmode", &self.mode_name])
                .output();
        }
    }

    pub fn is_supported() -> bool {
        let Ok(out) = Command::new("xrandr").arg("--query").output() else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        find_disconnected_virtual_output(&text).is_some()
    }

    pub fn create_display(
        spec: &SanitizedVirtualDisplaySpec,
        slot: u32,
    ) -> Result<LinuxVirtualDisplay> {
        let query_out = Command::new("xrandr")
            .arg("--query")
            .output()
            .context("Failed to execute xrandr --query")?;
        if !query_out.status.success() {
            return Err(anyhow!("xrandr --query failed"));
        }
        let query_text = String::from_utf8_lossy(&query_out.stdout);
        let output_name = find_disconnected_virtual_output(&query_text).ok_or_else(|| {
            anyhow!(
                "No disconnected VIRTUAL* X11 output found (configure xf86-video-intel VirtualHeads or dummy driver)"
            )
        })?;
        let primary_output = find_primary_connected_output(&query_text);

        let mode_name = format!("AGG_{}x{}_{slot}", spec.width, spec.height);
        let modeline = Command::new("cvt")
            .args([spec.width.to_string(), spec.height.to_string(), "60".to_string()])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| parse_cvt_output(&String::from_utf8_lossy(&o.stdout), &mode_name))
            .unwrap_or_else(|| generate_cvt_modeline(spec.width, spec.height, 60.0, &mode_name));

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
        std::thread::sleep(std::time::Duration::from_millis(250));

        Ok(LinuxVirtualDisplay {
            output_name,
            mode_name,
            name: spec.name.clone(),
        })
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
            Self::Linux(_) => 0,
        }
    }

    #[allow(unused_variables)]
    fn matches_name(&self, query: &str) -> bool {
        match *self {
            #[cfg(target_os = "macos")]
            Self::Mac(ref m) => m.name.eq_ignore_ascii_case(query),
            #[cfg(target_os = "linux")]
            Self::Linux(ref l) => {
                l.output_name.eq_ignore_ascii_case(query) || l.name.eq_ignore_ascii_case(query)
            }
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
            Self::Linux(ref l) => {
                snap.names.insert(l.output_name.clone());
                snap.names.insert(l.name.clone());
            }
        }
    }
}

/// Owns all active virtual extended displays (max 2) and automatically destroys them on `Drop`.
#[derive(Default)]
pub struct VirtualDisplayManager {
    displays: Vec<ManagedVirtualDisplay>,
    next_slot: u32,
}

impl VirtualDisplayManager {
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
            let created = linux_vdisp::create_display(&spec, slot)?;
            let handle = VirtualDisplayHandle {
                native_id: 0,
                name: created.output_name.clone(),
                width: spec.width,
                height: spec.height,
                output_name: Some(created.output_name.clone()),
            };
            info!(
                output = %created.output_name,
                mode = %created.mode_name,
                width = spec.width,
                height = spec.height,
                "Created Linux X11 xrandr virtual extended monitor"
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
        find_disconnected_virtual_output, find_primary_connected_output, generate_cvt_modeline,
        parse_cvt_output,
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
        assert_eq!(
            find_disconnected_virtual_output("eDP-1 connected primary 1920x1080+0+0\n"),
            None
        );
    }

    #[test]
    fn cvt_modeline_parser_and_generator_produce_valid_xrandr_args() {
        let cvt_out = "\
# 1920x1080 59.96 Hz (CVT 2.07M9) hsync: 67.16 kHz; pclk: 173.00 MHz
Modeline \"1920x1080_60.00\"  173.00  1920 2048 2248 2576  1080 1083 1088 1120 -hsync +vsync
";
        let parsed = parse_cvt_output(cvt_out, "AGG_1920x1080_0").expect("should parse cvt");
        assert_eq!(parsed.args[0], "AGG_1920x1080_0");
        assert_eq!(parsed.args[1], "173.00");
        assert_eq!(parsed.args[2], "1920");
        assert_eq!(parsed.args[6], "1080");

        let generated = generate_cvt_modeline(1920, 1080, 60.0, "AGG_1920x1080_0");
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
        assert!(snap.matches(4242, "Other Name"));
        assert!(snap.matches(0, "aggregate display"));
        assert!(!snap.matches(0, "Built-in Retina Display"));
        assert!(!snap.matches(1234, "Built-in Retina Display"));
    }
}
