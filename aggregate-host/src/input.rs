use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tracing::{debug, warn};

use crate::capture::DisplayBounds;
use crate::nostr_signal::DisplayInfo;

const MAX_TEXT_INPUT_CHARS: usize = 512;
const MAX_CLIPBOARD_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t")]
pub enum ControlMsg {
    #[serde(rename = "mm")]
    Mm { x: f64, y: f64 },
    #[serde(rename = "md")]
    Md { b: u8, x: f64, y: f64 },
    #[serde(rename = "mu")]
    Mu { b: u8, x: f64, y: f64 },
    #[serde(rename = "mw")]
    Mw { dx: f64, dy: f64 },
    #[serde(rename = "kd")]
    Kd {
        code: String,
        key: String,
        #[serde(default)]
        shift: Option<bool>,
        #[serde(default)]
        ctrl: Option<bool>,
        #[serde(default)]
        alt: Option<bool>,
        #[serde(default)]
        meta: Option<bool>,
    },
    #[serde(rename = "ku")]
    Ku {
        code: String,
        key: String,
        #[serde(default)]
        shift: Option<bool>,
        #[serde(default)]
        ctrl: Option<bool>,
        #[serde(default)]
        alt: Option<bool>,
        #[serde(default)]
        meta: Option<bool>,
    },
    /// Mobile touchscreen soft-keyboard text injection (`enigo.text` / Linux XKB)
    #[serde(rename = "txt")]
    Txt { text: String },
    #[serde(rename = "combo")]
    Combo { name: String },
    #[serde(rename = "cb")]
    Cb { text: String },
    #[serde(rename = "ds")]
    Ds { index: usize },
    #[serde(rename = "displays")]
    Displays {
        displays: Vec<DisplayInfo>,
        #[serde(rename = "activeIndex")]
        active_index: usize,
    },
    #[serde(rename = "vdisp-create")]
    VdispCreate {
        width: u32,
        height: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(rename = "hiDpi", default, skip_serializing_if = "Option::is_none")]
        hi_dpi: Option<bool>,
    },
    #[serde(rename = "vdisp-remove")]
    VdispRemove {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        index: Option<usize>,
    },
    #[serde(rename = "vdisp-error")]
    VdispError { message: String },
    #[serde(rename = "q")]
    Q {
        fps: u32,
        #[serde(rename = "bitrateKbps")]
        bitrate_kbps: u32,
    },
    #[serde(rename = "ping")]
    Ping { ts: u64 },
    #[serde(rename = "pong")]
    Pong { ts: u64 },
    /// Host hardware mouse cursor position normalized `0..1` within active display bounds (host -> viewer)
    #[serde(rename = "cursor")]
    Cursor { x: f64, y: f64, visible: bool },
    #[serde(rename = "frame")]
    Frame {
        w: u32,
        h: u32,
        mime: String,
        b64: String,
        ts: u64,
    },
}

enum InputCommand {
    UpdateBounds(DisplayBounds),
    Inject(ControlMsg),
    Shutdown,
}

#[derive(Clone)]
pub struct InputController {
    tx: mpsc::Sender<InputCommand>,
}

impl InputController {
    pub fn spawn(initial_bounds: DisplayBounds) -> Self {
        let (tx, rx) = mpsc::channel::<InputCommand>();
        std::thread::Builder::new()
            .name("aggregate-input".to_string())
            .spawn(move || input_worker_thread(initial_bounds, rx))
            .ok();
        Self { tx }
    }

    pub fn update_display(&self, bounds: DisplayBounds) {
        let _ = self.tx.send(InputCommand::UpdateBounds(bounds));
    }

    pub fn inject(&self, msg: ControlMsg) {
        let _ = self.tx.send(InputCommand::Inject(msg));
    }

    pub fn shutdown(&self) {
        let _ = self.tx.send(InputCommand::Shutdown);
    }
}

/// Pure X11/XKB lookup & keysym mapping helpers (compiled and unit-tested on all platforms).
#[cfg(any(target_os = "linux", test))]
pub(crate) mod xkb_lookup {
    // Standard X11 keysym constants matching `xkeysym::key::*`
    pub const XK_SPACE: u32 = 0x0020;
    pub const XK_ISO_LEVEL3_SHIFT: u32 = 0xfe03;
    pub const XK_BACKSPACE: u32 = 0xff08;
    pub const XK_TAB: u32 = 0xff09;
    pub const XK_RETURN: u32 = 0xff0d;
    pub const XK_PAUSE: u32 = 0xff13;
    pub const XK_SCROLL_LOCK: u32 = 0xff14;
    pub const XK_ESCAPE: u32 = 0xff1b;
    pub const XK_HOME: u32 = 0xff50;
    pub const XK_LEFT: u32 = 0xff51;
    pub const XK_UP: u32 = 0xff52;
    pub const XK_RIGHT: u32 = 0xff53;
    pub const XK_DOWN: u32 = 0xff54;
    pub const XK_PAGE_UP: u32 = 0xff55;
    pub const XK_PAGE_DOWN: u32 = 0xff56;
    pub const XK_END: u32 = 0xff57;
    pub const XK_PRINT: u32 = 0xff61;
    pub const XK_INSERT: u32 = 0xff63;
    pub const XK_MENU: u32 = 0xff67;
    pub const XK_NUM_LOCK: u32 = 0xff7f;
    pub const XK_KP_ENTER: u32 = 0xff8d;
    pub const XK_KP_MULTIPLY: u32 = 0xffaa;
    pub const XK_KP_ADD: u32 = 0xffab;
    pub const XK_KP_SUBTRACT: u32 = 0xffad;
    pub const XK_KP_DECIMAL: u32 = 0xffae;
    pub const XK_KP_DIVIDE: u32 = 0xffaf;
    pub const XK_KP_0: u32 = 0xffb0;
    pub const XK_KP_1: u32 = 0xffb1;
    pub const XK_KP_2: u32 = 0xffb2;
    pub const XK_KP_3: u32 = 0xffb3;
    pub const XK_KP_4: u32 = 0xffb4;
    pub const XK_KP_5: u32 = 0xffb5;
    pub const XK_KP_6: u32 = 0xffb6;
    pub const XK_KP_7: u32 = 0xffb7;
    pub const XK_KP_8: u32 = 0xffb8;
    pub const XK_KP_9: u32 = 0xffb9;
    pub const XK_F1: u32 = 0xffbe;
    pub const XK_SHIFT_L: u32 = 0xffe1;
    pub const XK_SHIFT_R: u32 = 0xffe2;
    pub const XK_CONTROL_L: u32 = 0xffe3;
    pub const XK_CONTROL_R: u32 = 0xffe4;
    pub const XK_CAPS_LOCK: u32 = 0xffe5;
    pub const XK_ALT_L: u32 = 0xffe9;
    pub const XK_ALT_R: u32 = 0xffea;
    pub const XK_SUPER_L: u32 = 0xffeb;
    pub const XK_SUPER_R: u32 = 0xffec;
    pub const XK_DELETE: u32 = 0xffff;
    pub const XK_XF86_AUDIO_LOWER_VOLUME: u32 = 0x1008_ff11;
    pub const XK_XF86_AUDIO_MUTE: u32 = 0x1008_ff12;
    pub const XK_XF86_AUDIO_RAISE_VOLUME: u32 = 0x1008_ff13;
    pub const XK_XF86_AUDIO_PLAY: u32 = 0x1008_ff14;
    pub const XK_XF86_AUDIO_PREV: u32 = 0x1008_ff16;
    pub const XK_XF86_AUDIO_NEXT: u32 = 0x1008_ff17;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct KeycodeMatch {
        pub keycode: u8,
        pub needs_shift: bool,
    }

    /// Maps DOM `(code, key)` for modifiers, navigation, function, numpad, and media/system
    /// keys to their primary X11 keysym plus an optional fallback keysym (e.g. `Super_R -> Super_L`,
    /// `KP_Enter -> Return`) for compact X11 keymaps.
    pub fn dom_special_to_x11_keysym(code: &str, key: &str) -> Option<(u32, Option<u32>)> {
        // When NumLock is off on the controller, browsers send Numpad* codes with navigation keys.
        if code.starts_with("Numpad") {
            match key {
                "ArrowUp" => return Some((XK_UP, None)),
                "ArrowDown" => return Some((XK_DOWN, None)),
                "ArrowLeft" => return Some((XK_LEFT, None)),
                "ArrowRight" => return Some((XK_RIGHT, None)),
                "Home" => return Some((XK_HOME, None)),
                "End" => return Some((XK_END, None)),
                "PageUp" => return Some((XK_PAGE_UP, None)),
                "PageDown" => return Some((XK_PAGE_DOWN, None)),
                "Insert" => return Some((XK_INSERT, None)),
                "Delete" => return Some((XK_DELETE, None)),
                _ => {}
            }
        }

        let mapped = match code {
            "ShiftLeft" => (XK_SHIFT_L, Some(XK_SHIFT_R)),
            "ShiftRight" => (XK_SHIFT_R, Some(XK_SHIFT_L)),
            "ControlLeft" => (XK_CONTROL_L, Some(XK_CONTROL_R)),
            "ControlRight" => (XK_CONTROL_R, Some(XK_CONTROL_L)),
            "AltLeft" => (XK_ALT_L, Some(XK_ALT_R)),
            "AltRight" => (XK_ALT_R, Some(XK_ALT_L)),
            "AltGraph" => (XK_ISO_LEVEL3_SHIFT, Some(XK_ALT_R)),
            "MetaLeft" | "OSLeft" => (XK_SUPER_L, Some(XK_SUPER_R)),
            "MetaRight" | "OSRight" => (XK_SUPER_R, Some(XK_SUPER_L)),
            "Enter" => (XK_RETURN, None),
            "NumpadEnter" => (XK_KP_ENTER, Some(XK_RETURN)),
            "Backspace" => (XK_BACKSPACE, None),
            "Delete" => (XK_DELETE, None),
            "Insert" => (XK_INSERT, None),
            "Tab" => (XK_TAB, None),
            "Escape" => (XK_ESCAPE, None),
            "Space" => (XK_SPACE, None),
            "ArrowUp" => (XK_UP, None),
            "ArrowDown" => (XK_DOWN, None),
            "ArrowLeft" => (XK_LEFT, None),
            "ArrowRight" => (XK_RIGHT, None),
            "Home" => (XK_HOME, None),
            "End" => (XK_END, None),
            "PageUp" => (XK_PAGE_UP, None),
            "PageDown" => (XK_PAGE_DOWN, None),
            "CapsLock" => (XK_CAPS_LOCK, None),
            "NumLock" => (XK_NUM_LOCK, None),
            "ScrollLock" => (XK_SCROLL_LOCK, None),
            "PrintScreen" => (XK_PRINT, None),
            "Pause" => (XK_PAUSE, None),
            "ContextMenu" => (XK_MENU, None),
            "Numpad0" => (XK_KP_0, Some('0' as u32)),
            "Numpad1" => (XK_KP_1, Some('1' as u32)),
            "Numpad2" => (XK_KP_2, Some('2' as u32)),
            "Numpad3" => (XK_KP_3, Some('3' as u32)),
            "Numpad4" => (XK_KP_4, Some('4' as u32)),
            "Numpad5" => (XK_KP_5, Some('5' as u32)),
            "Numpad6" => (XK_KP_6, Some('6' as u32)),
            "Numpad7" => (XK_KP_7, Some('7' as u32)),
            "Numpad8" => (XK_KP_8, Some('8' as u32)),
            "Numpad9" => (XK_KP_9, Some('9' as u32)),
            "NumpadAdd" => (XK_KP_ADD, Some('+' as u32)),
            "NumpadSubtract" => (XK_KP_SUBTRACT, Some('-' as u32)),
            "NumpadMultiply" => (XK_KP_MULTIPLY, Some('*' as u32)),
            "NumpadDivide" => (XK_KP_DIVIDE, Some('/' as u32)),
            "NumpadDecimal" => (XK_KP_DECIMAL, Some('.' as u32)),
            "AudioVolumeUp" => (XK_XF86_AUDIO_RAISE_VOLUME, None),
            "AudioVolumeDown" => (XK_XF86_AUDIO_LOWER_VOLUME, None),
            "AudioVolumeMute" => (XK_XF86_AUDIO_MUTE, None),
            "MediaPlayPause" => (XK_XF86_AUDIO_PLAY, None),
            "MediaTrackNext" => (XK_XF86_AUDIO_NEXT, None),
            "MediaTrackPrevious" => (XK_XF86_AUDIO_PREV, None),
            _ => {
                if let Some(f_num) = parse_function_key_number(code) {
                    return Some((XK_F1 + (f_num - 1), None));
                }
                return match key {
                    "Shift" => Some((XK_SHIFT_L, Some(XK_SHIFT_R))),
                    "Control" => Some((XK_CONTROL_L, Some(XK_CONTROL_R))),
                    "Alt" => Some((XK_ALT_L, Some(XK_ALT_R))),
                    "AltGraph" => Some((XK_ISO_LEVEL3_SHIFT, Some(XK_ALT_R))),
                    "Meta" | "OS" | "Super" => Some((XK_SUPER_L, Some(XK_SUPER_R))),
                    "Enter" => Some((XK_RETURN, None)),
                    "Backspace" => Some((XK_BACKSPACE, None)),
                    "Delete" => Some((XK_DELETE, None)),
                    "Insert" => Some((XK_INSERT, None)),
                    "Tab" => Some((XK_TAB, None)),
                    "Escape" => Some((XK_ESCAPE, None)),
                    " " => Some((XK_SPACE, None)),
                    "ArrowUp" => Some((XK_UP, None)),
                    "ArrowDown" => Some((XK_DOWN, None)),
                    "ArrowLeft" => Some((XK_LEFT, None)),
                    "ArrowRight" => Some((XK_RIGHT, None)),
                    "Home" => Some((XK_HOME, None)),
                    "End" => Some((XK_END, None)),
                    "PageUp" => Some((XK_PAGE_UP, None)),
                    "PageDown" => Some((XK_PAGE_DOWN, None)),
                    "CapsLock" => Some((XK_CAPS_LOCK, None)),
                    "NumLock" => Some((XK_NUM_LOCK, None)),
                    "ScrollLock" => Some((XK_SCROLL_LOCK, None)),
                    "PrintScreen" => Some((XK_PRINT, None)),
                    "Pause" => Some((XK_PAUSE, None)),
                    "ContextMenu" => Some((XK_MENU, None)),
                    "AudioVolumeUp" => Some((XK_XF86_AUDIO_RAISE_VOLUME, None)),
                    "AudioVolumeDown" => Some((XK_XF86_AUDIO_LOWER_VOLUME, None)),
                    "AudioVolumeMute" => Some((XK_XF86_AUDIO_MUTE, None)),
                    "MediaPlayPause" => Some((XK_XF86_AUDIO_PLAY, None)),
                    "MediaTrackNext" => Some((XK_XF86_AUDIO_NEXT, None)),
                    "MediaTrackPrevious" => Some((XK_XF86_AUDIO_PREV, None)),
                    other => parse_function_key_number(other).map(|n| (XK_F1 + (n - 1), None)),
                };
            }
        };
        Some(mapped)
    }

    fn parse_function_key_number(s: &str) -> Option<u32> {
        let rest = s.strip_prefix('F')?;
        let n: u32 = rest.parse().ok()?;
        (1..=20).contains(&n).then_some(n)
    }

    /// Returns `(level0_unshifted, level1_shifted)` for `active_group` on a single keycode row.
    /// Falls back to group 0 if the keycode defines no symbols for `active_group` (standard XKB
    /// single-group wrap semantics for keys like Space/Return/digits).
    pub fn effective_group_levels(row: &[u32], active_group: usize) -> (u32, u32) {
        let g_off = active_group.saturating_mul(2);
        let g_l0 = row.get(g_off).copied().unwrap_or(0);
        let g_l1 = row.get(g_off + 1).copied().unwrap_or(0);
        if g_l0 != 0 || g_l1 != 0 {
            (g_l0, g_l1)
        } else {
            let l0 = row.first().copied().unwrap_or(0);
            let l1 = row.get(1).copied().unwrap_or(0);
            (l0, l1)
        }
    }

    /// Searches a `GetKeyboardMapping` flat keysym table for `target_keysym` strictly inside
    /// `active_group`, preferring level 0 (unshifted) before level 1 (shifted).
    pub fn find_keycode_in_group(
        min_keycode: u8,
        keysyms_per_keycode: u8,
        keysyms: &[u32],
        active_group: usize,
        target_keysym: u32,
    ) -> Option<KeycodeMatch> {
        let cols = keysyms_per_keycode as usize;
        if cols == 0 || target_keysym == 0 {
            return None;
        }
        let keycode_count = keysyms.len() / cols;

        // First pass: level 0 (unshifted) in the active XKB group
        for i in 0..keycode_count {
            let row = &keysyms[i * cols..(i + 1) * cols];
            let (l0, _) = effective_group_levels(row, active_group);
            if l0 == target_keysym {
                let kc = min_keycode.checked_add(u8::try_from(i).ok()?)?;
                return Some(KeycodeMatch {
                    keycode: kc,
                    needs_shift: false,
                });
            }
        }

        // Second pass: level 1 (shifted) in the active XKB group
        for i in 0..keycode_count {
            let row = &keysyms[i * cols..(i + 1) * cols];
            let (_, l1) = effective_group_levels(row, active_group);
            if l1 == target_keysym {
                let kc = min_keycode.checked_add(u8::try_from(i).ok()?)?;
                return Some(KeycodeMatch {
                    keycode: kc,
                    needs_shift: true,
                });
            }
        }

        None
    }

    /// Finds an unused keycode (all mapped keysyms == 0) scanning downward from `max_keycode`
    /// so temporary Unicode keysym bindings never clobber real keys.
    pub fn find_unused_keycode(
        min_keycode: u8,
        keysyms_per_keycode: u8,
        keysyms: &[u32],
    ) -> Option<u8> {
        let cols = keysyms_per_keycode as usize;
        if cols == 0 {
            return None;
        }
        let keycode_count = keysyms.len() / cols;
        for i in (0..keycode_count).rev() {
            let row = &keysyms[i * cols..(i + 1) * cols];
            if row.iter().all(|&ks| ks == 0) {
                if let Ok(offset) = u8::try_from(i) {
                    if let Some(kc) = min_keycode.checked_add(offset) {
                        return Some(kc);
                    }
                }
            }
        }
        None
    }
}

#[cfg(target_os = "linux")]
mod linux_xkb {
    use std::collections::HashMap;
    use tracing::debug;
    use x11rb::connection::Connection;
    use x11rb::protocol::xkb;
    use x11rb::protocol::xproto::{self, ConnectionExt as _};
    use x11rb::protocol::xtest;
    use x11rb::rust_connection::RustConnection;
    use xkeysym::Keysym;

    use super::xkb_lookup::{
        dom_special_to_x11_keysym, find_keycode_in_group, find_unused_keycode, XK_ALT_L,
        XK_CONTROL_L, XK_DELETE, XK_ESCAPE, XK_SPACE, XK_SUPER_L, XK_TAB,
    };

    pub struct LinuxXkbInjector {
        conn: RustConnection,
        scratch_keycode: Option<u8>,
        /// Tracks all currently pressed keycodes (modifiers, special keys, and chorded chars)
        /// on this single X11 connection so releases match exact keycodes and Drop cleans up.
        held_keys: HashMap<String, u8>,
    }

    impl LinuxXkbInjector {
        pub fn try_connect() -> Option<Self> {
            let (conn, _screen_num) = RustConnection::connect(None).ok()?;
            let xkb_reply = xkb::use_extension(&conn, 1, 0).ok()?.reply().ok()?;
            if !xkb_reply.supported {
                debug!("X11 server does not support XKB extension; falling back to enigo");
                return None;
            }
            let _ = conn.setup();
            Some(Self {
                conn,
                scratch_keycode: None,
                held_keys: HashMap::new(),
            })
        }

        fn query_state_and_map(
            &self,
        ) -> Option<(usize, bool, u8, u8, Vec<u32>, Option<u8>, Option<u8>)> {
            let state = xkb::get_state(&self.conn, u16::from(xkb::ID::USE_CORE_KBD))
                .ok()?
                .reply()
                .ok()?;
            let active_group = u8::from(state.locked_group) as usize;
            let shift_held =
                (u16::from(state.mods) & u16::from(xproto::ModMask::SHIFT)) != 0;

            let min_kc = self.conn.setup().min_keycode;
            let max_kc = self.conn.setup().max_keycode;
            if max_kc < min_kc {
                return None;
            }
            let count = max_kc.saturating_sub(min_kc).saturating_add(1);
            let kbd_map = xproto::get_keyboard_mapping(&self.conn, min_kc, count)
                .ok()?
                .reply()
                .ok()?;

            let (shift_kc, ctrl_kc) = self.query_modifier_keycodes();
            Some((
                active_group,
                shift_held,
                min_kc,
                kbd_map.keysyms_per_keycode,
                kbd_map.keysyms,
                shift_kc,
                ctrl_kc,
            ))
        }

        fn query_modifier_keycodes(&self) -> (Option<u8>, Option<u8>) {
            let Ok(cookie) = xproto::get_modifier_mapping(&self.conn) else {
                return (None, None);
            };
            let Ok(reply) = cookie.reply() else {
                return (None, None);
            };
            let kpm = reply.keycodes.len() / 8;
            if kpm == 0 {
                return (None, None);
            }
            // Modifier map rows: 0 = Shift, 1 = Lock, 2 = Control
            let shift_kc = reply.keycodes[0..kpm].iter().copied().find(|&kc| kc != 0);
            let ctrl_kc = reply.keycodes[2 * kpm..3 * kpm]
                .iter()
                .copied()
                .find(|&kc| kc != 0);
            (shift_kc, ctrl_kc)
        }

        fn fake_key(&self, press: bool, keycode: u8) -> bool {
            let ev_type = if press {
                xproto::KEY_PRESS_EVENT
            } else {
                xproto::KEY_RELEASE_EVENT
            };
            xtest::fake_input(
                &self.conn,
                ev_type,
                keycode,
                x11rb::CURRENT_TIME,
                x11rb::NONE,
                0,
                0,
                0,
            )
            .is_ok()
        }

        fn sync_server(&self) {
            let _ = self.conn.flush();
            if let Ok(cookie) = self.conn.get_input_focus() {
                let _ = cookie.reply();
            }
        }

        fn bind_and_tap_scratch(
            &mut self,
            min_kc: u8,
            cols: u8,
            keysyms: &[u32],
            target_ks: u32,
            shift_held: bool,
            shift_kc: Option<u8>,
        ) -> bool {
            let scratch_kc = match self.scratch_keycode {
                Some(kc) => kc,
                None => match find_unused_keycode(min_kc, cols, keysyms) {
                    Some(kc) => {
                        self.scratch_keycode = Some(kc);
                        kc
                    }
                    None => return false,
                },
            };

            // Map the target keysym across all 4 XKB groups x 2 shift levels
            let mapping = [target_ks; 8];
            if xproto::change_keyboard_mapping(&self.conn, 1, scratch_kc, 8, &mapping).is_err() {
                return false;
            }
            self.sync_server();

            if shift_held {
                if let Some(skc) = shift_kc {
                    let _ = self.fake_key(false, skc);
                }
            }
            let ok = self.fake_key(true, scratch_kc) && self.fake_key(false, scratch_kc);
            if shift_held {
                if let Some(skc) = shift_kc {
                    let _ = self.fake_key(true, skc);
                }
            }
            let _ = self.conn.flush();
            ok
        }

        fn lookup_keysym_with_fallback(
            min_kc: u8,
            cols: u8,
            keysyms: &[u32],
            active_group: usize,
            primary_ks: u32,
            fallback_ks: Option<u32>,
        ) -> Option<u8> {
            find_keycode_in_group(min_kc, cols, keysyms, active_group, primary_ks)
                .or_else(|| {
                    fallback_ks
                        .and_then(|fb| find_keycode_in_group(min_kc, cols, keysyms, active_group, fb))
                })
                .map(|m| m.keycode)
        }

        /// Presses a modifier or special DOM key (`Ctrl`, `Shift`, `Alt`, `Meta`/`Super`,
        /// `Tab`, `Esc`, `Enter`, `Backspace`, `Arrows`, `Home`/`End`/`PgUp`/`PgDn`,
        /// `Insert`/`Delete`, `F1`-`F20`, `Numpad*`, media/system keys) on the same X11
        /// connection as `press_chord_char` / `type_char`, preserving exact FIFO ordering.
        pub fn press_special_or_modifier(
            &mut self,
            key_id: String,
            code: &str,
            key: &str,
        ) -> bool {
            let Some((primary_ks, fallback_ks)) = dom_special_to_x11_keysym(code, key) else {
                return false;
            };
            let Some((active_group, _shift_held, min_kc, cols, keysyms, _, _)) =
                self.query_state_and_map()
            else {
                return false;
            };
            let Some(kc) = Self::lookup_keysym_with_fallback(
                min_kc,
                cols,
                &keysyms,
                active_group,
                primary_ks,
                fallback_ks,
            ) else {
                return false;
            };
            if self.fake_key(true, kc) {
                let _ = self.conn.flush();
                self.held_keys.insert(key_id, kc);
                true
            } else {
                false
            }
        }

        /// Injects a single character respecting the active XKB group and Shift state.
        pub fn type_char(&mut self, ch: char) -> bool {
            let target_ks = match ch {
                '\n' => xkeysym::key::Return,
                '\t' => xkeysym::key::Tab,
                other => Keysym::from_char(other).raw(),
            };
            if target_ks == 0 {
                return false;
            }
            let Some((active_group, shift_held, min_kc, cols, keysyms, shift_kc, _)) =
                self.query_state_and_map()
            else {
                return false;
            };

            if let Some(hit) =
                find_keycode_in_group(min_kc, cols, &keysyms, active_group, target_ks)
            {
                let toggle_shift = shift_held != hit.needs_shift;
                if toggle_shift {
                    if let Some(skc) = shift_kc {
                        let _ = self.fake_key(hit.needs_shift, skc);
                    }
                }
                let ok = self.fake_key(true, hit.keycode) && self.fake_key(false, hit.keycode);
                if toggle_shift {
                    if let Some(skc) = shift_kc {
                        let _ = self.fake_key(shift_held, skc);
                    }
                }
                let _ = self.conn.flush();
                return ok;
            }

            self.bind_and_tap_scratch(min_kc, cols, &keysyms, target_ks, shift_held, shift_kc)
        }

        pub fn type_text(&mut self, text: &str) -> bool {
            let mut all_ok = true;
            for ch in text.chars() {
                if !self.type_char(ch) {
                    all_ok = false;
                }
            }
            all_ok
        }

        /// Presses a chorded shortcut character (e.g. Ctrl+C) using the active XKB group's
        /// keycode for `ch` (e.g. Dvorak `c` instead of QWERTY `c`).
        pub fn press_chord_char(&mut self, key_id: String, ch: char) -> bool {
            let lower = ch.to_lowercase().next().unwrap_or(ch);
            let target_ks = Keysym::from_char(lower).raw();
            if target_ks == 0 {
                return false;
            }
            let Some((active_group, _shift_held, min_kc, cols, keysyms, _, _)) =
                self.query_state_and_map()
            else {
                return false;
            };
            let Some(hit) = find_keycode_in_group(min_kc, cols, &keysyms, active_group, target_ks)
            else {
                return false;
            };
            if self.fake_key(true, hit.keycode) {
                let _ = self.conn.flush();
                self.held_keys.insert(key_id, hit.keycode);
                true
            } else {
                false
            }
        }

        pub fn release_tracked_key(&mut self, key_id: &str) -> bool {
            let Some(kc) = self.held_keys.remove(key_id) else {
                return false;
            };
            let ok = self.fake_key(false, kc);
            let _ = self.conn.flush();
            ok
        }

        /// Executes named combos on the same single X11 connection with active XKB group lookup.
        pub fn apply_combo(&mut self, name: &str) -> bool {
            let Some((active_group, _shift_held, min_kc, cols, keysyms, _, ctrl_mod_kc)) =
                self.query_state_and_map()
            else {
                return false;
            };
            let lookup = |ks: u32| -> Option<u8> {
                find_keycode_in_group(min_kc, cols, &keysyms, active_group, ks).map(|m| m.keycode)
            };
            let ok = match name {
                "esc" => {
                    let Some(kc) = lookup(XK_ESCAPE) else {
                        return false;
                    };
                    self.fake_key(true, kc) && self.fake_key(false, kc)
                }
                "cmd-space" => {
                    let (Some(super_kc), Some(space_kc)) = (lookup(XK_SUPER_L), lookup(XK_SPACE))
                    else {
                        return false;
                    };
                    self.fake_key(true, super_kc)
                        && self.fake_key(true, space_kc)
                        && self.fake_key(false, space_kc)
                        && self.fake_key(false, super_kc)
                }
                "alt-tab" => {
                    let (Some(alt_kc), Some(tab_kc)) = (lookup(XK_ALT_L), lookup(XK_TAB)) else {
                        return false;
                    };
                    self.fake_key(true, alt_kc)
                        && self.fake_key(true, tab_kc)
                        && self.fake_key(false, tab_kc)
                        && self.fake_key(false, alt_kc)
                }
                "ctrl-c" | "ctrl-v" => {
                    let ch = if name == "ctrl-c" { 'c' } else { 'v' };
                    let ctrl_kc = ctrl_mod_kc.or_else(|| lookup(XK_CONTROL_L));
                    let char_kc = lookup(Keysym::from_char(ch).raw());
                    let (Some(c_kc), Some(k_kc)) = (ctrl_kc, char_kc) else {
                        return false;
                    };
                    self.fake_key(true, c_kc)
                        && self.fake_key(true, k_kc)
                        && self.fake_key(false, k_kc)
                        && self.fake_key(false, c_kc)
                }
                "ctrl-alt-del" => {
                    let ctrl_kc = ctrl_mod_kc.or_else(|| lookup(XK_CONTROL_L));
                    let (Some(c_kc), Some(a_kc), Some(d_kc)) =
                        (ctrl_kc, lookup(XK_ALT_L), lookup(XK_DELETE))
                    else {
                        return false;
                    };
                    self.fake_key(true, c_kc)
                        && self.fake_key(true, a_kc)
                        && self.fake_key(true, d_kc)
                        && self.fake_key(false, d_kc)
                        && self.fake_key(false, a_kc)
                        && self.fake_key(false, c_kc)
                }
                _ => return false,
            };
            let _ = self.conn.flush();
            ok
        }
    }

    impl Drop for LinuxXkbInjector {
        fn drop(&mut self) {
            for (_, kc) in std::mem::take(&mut self.held_keys) {
                let _ = self.fake_key(false, kc);
            }
            if let Some(scratch_kc) = self.scratch_keycode.take() {
                let empty = [0u32; 8];
                let _ = xproto::change_keyboard_mapping(&self.conn, 1, scratch_kc, 8, &empty);
            }
            let _ = self.conn.flush();
        }
    }
}

fn build_enigo_settings() -> Settings {
    #[allow(unused_mut)]
    let mut settings = Settings::default();
    #[cfg(target_os = "macos")]
    {
        // Never let enigo spam repeated macOS Accessibility prompts on session connect/input;
        // TCC registration is handled explicitly by `aggregate-host request-permissions`.
        settings.open_prompt_to_get_permissions = false;
    }
    settings
}

/// Stable identifier matching a `Kd` event with its subsequent `Ku` event even if Shift
/// was released in between (changing `key` from `"A"` to `"a"` while `code` stays `"KeyA"`).
fn key_tracking_id(code: &str, key: &str) -> String {
    let trimmed_code = code.trim();
    if !trimmed_code.is_empty() {
        format!("code:{trimmed_code}")
    } else {
        format!("key:{}", key.to_lowercase())
    }
}

fn is_non_text_dom_code(code: &str) -> bool {
    matches!(
        code,
        "Enter"
            | "NumpadEnter"
            | "Backspace"
            | "Delete"
            | "Insert"
            | "Tab"
            | "Escape"
            | "Space"
            | "ArrowUp"
            | "ArrowDown"
            | "ArrowLeft"
            | "ArrowRight"
            | "Home"
            | "End"
            | "PageUp"
            | "PageDown"
            | "ShiftLeft"
            | "ShiftRight"
            | "ControlLeft"
            | "ControlRight"
            | "AltLeft"
            | "AltRight"
            | "AltGraph"
            | "MetaLeft"
            | "MetaRight"
            | "OSLeft"
            | "OSRight"
            | "CapsLock"
            | "NumLock"
            | "ScrollLock"
            | "PrintScreen"
            | "Pause"
            | "ContextMenu"
            | "Help"
            | "AudioVolumeUp"
            | "AudioVolumeDown"
            | "AudioVolumeMute"
            | "MediaPlayPause"
            | "MediaTrackNext"
            | "MediaTrackPrevious"
            | "MediaStop"
            | "F1"
            | "F2"
            | "F3"
            | "F4"
            | "F5"
            | "F6"
            | "F7"
            | "F8"
            | "F9"
            | "F10"
            | "F11"
            | "F12"
            | "F13"
            | "F14"
            | "F15"
            | "F16"
            | "F17"
            | "F18"
            | "F19"
            | "F20"
            | "F21"
            | "F22"
            | "F23"
            | "F24"
    ) || code.starts_with("Numpad")
}

/// Returns `Some(ch)` when `(code, key)` represents a single printable non-space character
/// suitable for layout-independent text injection (not a control/navigation/modifier/numpad/F-key).
fn single_printable_non_space_char(code: &str, key: &str) -> Option<char> {
    if is_non_text_dom_code(code) {
        return None;
    }
    let mut chars = key.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) if !c.is_control() && c != ' ' => Some(c),
        _ => None,
    }
}

struct InputWorkerState {
    text_injected_keys: HashSet<String>,
    held_enigo_keys: HashMap<String, Key>,
    #[cfg(target_os = "linux")]
    xkb: Option<linux_xkb::LinuxXkbInjector>,
}

impl InputWorkerState {
    fn new() -> Self {
        Self {
            text_injected_keys: HashSet::new(),
            held_enigo_keys: HashMap::new(),
            #[cfg(target_os = "linux")]
            xkb: linux_xkb::LinuxXkbInjector::try_connect(),
        }
    }

    fn release_all_enigo_keys(&mut self, enigo: &mut Option<Enigo>) {
        if let Some(ref mut e) = enigo {
            for (_, k) in self.held_enigo_keys.drain() {
                let _ = e.key(k, Direction::Release);
            }
        } else {
            self.held_enigo_keys.clear();
        }
    }
}

fn input_worker_thread(mut bounds: DisplayBounds, rx: mpsc::Receiver<InputCommand>) {
    let settings = build_enigo_settings();
    let mut enigo = match Enigo::new(&settings) {
        Ok(e) => Some(e),
        Err(err) => {
            warn!(error = %err, "Unable to initialize OS input controller (grant Accessibility to Aggregate Host in System Settings)");
            None
        }
    };
    let mut state = InputWorkerState::new();
    let mut last_init_attempt = Instant::now();
    const RETRY_INTERVAL: Duration = Duration::from_secs(5);

    while let Ok(cmd) = rx.recv() {
        match cmd {
            InputCommand::Shutdown => {
                state.release_all_enigo_keys(&mut enigo);
                break;
            }
            InputCommand::UpdateBounds(next) => {
                bounds = next;
            }
            InputCommand::Inject(msg) => {
                if let ControlMsg::Cb { ref text } = msg {
                    set_clipboard_text(text);
                    continue;
                }
                if enigo.is_none() && last_init_attempt.elapsed() >= RETRY_INTERVAL {
                    last_init_attempt = Instant::now();
                    let retry_settings = build_enigo_settings();
                    if let Ok(e) = Enigo::new(&retry_settings) {
                        enigo = Some(e);
                    }
                }
                if let Some(ref mut e) = enigo {
                    apply_input_msg(e, &mut state, &bounds, msg);
                }
            }
        }
    }

    state.release_all_enigo_keys(&mut enigo);
}

fn map_normalized_coords(bounds: &DisplayBounds, x_norm: f64, y_norm: f64) -> (i32, i32) {
    let nx = x_norm.clamp(0.0, 1.0);
    let ny = y_norm.clamp(0.0, 1.0);
    let px = bounds.x + ((bounds.info.width.saturating_sub(1) as f64) * nx).round() as i32;
    let py = bounds.y + ((bounds.info.height.saturating_sub(1) as f64) * ny).round() as i32;
    (px, py)
}

fn map_mouse_button(b: u8) -> Button {
    match b {
        1 => Button::Middle,
        2 => Button::Right,
        _ => Button::Left,
    }
}

pub fn sanitize_mobile_text(raw: &str) -> String {
    raw.chars()
        .filter(|&c| c == '\n' || c == '\t' || (!c.is_control() && c != '\0'))
        .take(MAX_TEXT_INPUT_CHARS)
        .collect()
}

fn apply_input_msg(
    enigo: &mut Enigo,
    state: &mut InputWorkerState,
    bounds: &DisplayBounds,
    msg: ControlMsg,
) {
    match msg {
        ControlMsg::Mm { x, y } => {
            let (px, py) = map_normalized_coords(bounds, x, y);
            let _ = enigo.move_mouse(px, py, Coordinate::Abs);
        }
        ControlMsg::Md { b, x, y } => {
            let (px, py) = map_normalized_coords(bounds, x, y);
            let _ = enigo.move_mouse(px, py, Coordinate::Abs);
            let _ = enigo.button(map_mouse_button(b), Direction::Press);
        }
        ControlMsg::Mu { b, x, y } => {
            let (px, py) = map_normalized_coords(bounds, x, y);
            let _ = enigo.move_mouse(px, py, Coordinate::Abs);
            let _ = enigo.button(map_mouse_button(b), Direction::Release);
        }
        ControlMsg::Mw { dx, dy } => {
            if dy.abs() > 0.01 {
                let steps = (dy / 40.0).round().clamp(-12.0, 12.0) as i32;
                if steps != 0 {
                    let _ = enigo.scroll(steps, Axis::Vertical);
                }
            }
            if dx.abs() > 0.01 {
                let steps = (dx / 40.0).round().clamp(-12.0, 12.0) as i32;
                if steps != 0 {
                    let _ = enigo.scroll(steps, Axis::Horizontal);
                }
            }
        }
        ControlMsg::Kd {
            code,
            key,
            ctrl,
            alt,
            meta,
            ..
        } => {
            let has_shortcut_mod =
                ctrl.unwrap_or(false) || alt.unwrap_or(false) || meta.unwrap_or(false);
            let track_id = key_tracking_id(&code, &key);

            if let Some(ch) = single_printable_non_space_char(&code, &key) {
                if !has_shortcut_mod {
                    // Unchorded printable key: inject layout-independently (immune to Dvorak /
                    // Colemak / AZERTY / secondary XKB group mismatches) and skip matching Ku.
                    #[cfg(target_os = "linux")]
                    {
                        if let Some(ref mut xkb) = state.xkb {
                            if xkb.type_char(ch) {
                                state.text_injected_keys.insert(track_id);
                                return;
                            }
                        }
                    }
                    let text_str = ch.to_string();
                    if enigo.text(&text_str).is_ok() {
                        state.text_injected_keys.insert(track_id);
                        return;
                    }
                } else {
                    // Chorded shortcut (Ctrl/Alt/Meta + char): on Linux X11, resolve the
                    // physical keycode in the active XKB group so Ctrl+C presses Dvorak 'c'.
                    #[cfg(target_os = "linux")]
                    {
                        if let Some(ref mut xkb) = state.xkb {
                            if xkb.press_chord_char(track_id.clone(), ch) {
                                return;
                            }
                        }
                    }
                }
            } else {
                // Modifiers and special keys on Linux X11: route through the exact same
                // X11/XTest connection as chorded chars/text so chords like Ctrl+Shift+T,
                // Super+Return, Alt+Tab, and Shift+ArrowLeft stay strictly FIFO ordered.
                #[cfg(target_os = "linux")]
                {
                    if let Some(ref mut xkb) = state.xkb {
                        if xkb.press_special_or_modifier(track_id.clone(), &code, &key) {
                            return;
                        }
                    }
                }
            }

            if let Some(k) = map_dom_key(&code, &key) {
                if enigo.key(k, Direction::Press).is_ok() {
                    state.held_enigo_keys.insert(track_id, k);
                }
            }
        }
        ControlMsg::Ku { code, key, .. } => {
            let track_id = key_tracking_id(&code, &key);
            if state.text_injected_keys.remove(&track_id) {
                return;
            }
            #[cfg(target_os = "linux")]
            {
                if let Some(ref mut xkb) = state.xkb {
                    if xkb.release_tracked_key(&track_id) {
                        return;
                    }
                }
            }
            if let Some(held_k) = state.held_enigo_keys.remove(&track_id) {
                let _ = enigo.key(held_k, Direction::Release);
                return;
            }
            if let Some(k) = map_dom_key(&code, &key) {
                let _ = enigo.key(k, Direction::Release);
            }
        }
        ControlMsg::Txt { text } => {
            let clean = sanitize_mobile_text(&text);
            if !clean.is_empty() {
                #[cfg(target_os = "linux")]
                {
                    if let Some(ref mut xkb) = state.xkb {
                        if xkb.type_text(&clean) {
                            return;
                        }
                    }
                }
                if let Err(err) = enigo.text(&clean) {
                    debug!(error = %err, "enigo.text injection warning");
                }
            }
        }
        ControlMsg::Combo { name } => {
            apply_combo(enigo, state, &name);
        }
        _ => {}
    }
}

fn apply_combo(
    enigo: &mut Enigo,
    #[allow(unused_variables)] state: &mut InputWorkerState,
    name: &str,
) {
    #[cfg(target_os = "linux")]
    {
        if let Some(ref mut xkb) = state.xkb {
            if xkb.apply_combo(name) {
                return;
            }
        }
    }

    match name {
        "esc" => {
            let _ = enigo.key(Key::Escape, Direction::Click);
        }
        "cmd-space" => {
            let modifier = Key::Meta;
            let _ = enigo.key(modifier, Direction::Press);
            let _ = enigo.key(Key::Space, Direction::Click);
            let _ = enigo.key(modifier, Direction::Release);
        }
        "alt-tab" => {
            #[cfg(target_os = "macos")]
            let modifier = Key::Meta;
            #[cfg(not(target_os = "macos"))]
            let modifier = Key::Alt;
            let _ = enigo.key(modifier, Direction::Press);
            let _ = enigo.key(Key::Tab, Direction::Click);
            let _ = enigo.key(modifier, Direction::Release);
        }
        "ctrl-c" => {
            #[cfg(target_os = "macos")]
            let modifier = Key::Meta;
            #[cfg(not(target_os = "macos"))]
            let modifier = Key::Control;
            let _ = enigo.key(modifier, Direction::Press);
            let _ = enigo.key(Key::Unicode('c'), Direction::Click);
            let _ = enigo.key(modifier, Direction::Release);
        }
        "ctrl-v" => {
            #[cfg(target_os = "macos")]
            let modifier = Key::Meta;
            #[cfg(not(target_os = "macos"))]
            let modifier = Key::Control;
            let _ = enigo.key(modifier, Direction::Press);
            let _ = enigo.key(Key::Unicode('v'), Direction::Click);
            let _ = enigo.key(modifier, Direction::Release);
        }
        "ctrl-alt-del" => {
            let _ = enigo.key(Key::Control, Direction::Press);
            let _ = enigo.key(Key::Alt, Direction::Press);
            let _ = enigo.key(Key::Delete, Direction::Click);
            let _ = enigo.key(Key::Alt, Direction::Release);
            let _ = enigo.key(Key::Control, Direction::Release);
        }
        _ => {}
    }
}

fn map_insert_key() -> Key {
    #[cfg(any(target_os = "windows", all(unix, not(target_os = "macos"))))]
    {
        Key::Insert
    }
    #[cfg(target_os = "macos")]
    {
        Key::Help
    }
}

fn map_num_lock_key() -> Option<Key> {
    #[cfg(any(target_os = "windows", all(unix, not(target_os = "macos"))))]
    {
        Some(Key::Numlock)
    }
    #[cfg(target_os = "macos")]
    {
        // macOS ANSI Keypad Clear / NumLock virtual keycode (0x47)
        Some(Key::Other(0x47))
    }
}

fn map_scroll_lock_key() -> Option<Key> {
    #[cfg(target_os = "windows")]
    {
        Some(Key::Scroll)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Some(Key::ScrollLock)
    }
    #[cfg(target_os = "macos")]
    {
        Some(Key::F14)
    }
}

fn map_print_screen_key() -> Option<Key> {
    #[cfg(any(target_os = "windows", all(unix, not(target_os = "macos"))))]
    {
        Some(Key::PrintScr)
    }
    #[cfg(target_os = "macos")]
    {
        Some(Key::F13)
    }
}

fn map_pause_key() -> Option<Key> {
    #[cfg(any(target_os = "windows", all(unix, not(target_os = "macos"))))]
    {
        Some(Key::Pause)
    }
    #[cfg(target_os = "macos")]
    {
        Some(Key::F15)
    }
}

fn map_context_menu_key() -> Option<Key> {
    #[cfg(target_os = "windows")]
    {
        Some(Key::Apps)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // X11 Menu keysym (0xff67)
        Some(Key::Other(0xff67))
    }
    #[cfg(target_os = "macos")]
    {
        // macOS contextual menu virtual keycode (0x6E)
        Some(Key::Other(0x6E))
    }
}

fn map_right_alt_key() -> Key {
    #[cfg(target_os = "macos")]
    {
        Key::ROption
    }
    #[cfg(target_os = "windows")]
    {
        Key::RMenu
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Key::Alt
    }
}

fn map_right_meta_key() -> Key {
    #[cfg(target_os = "macos")]
    {
        Key::RCommand
    }
    #[cfg(target_os = "windows")]
    {
        Key::RWin
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Key::Meta
    }
}

fn map_numpad_key(code: &str) -> Option<Key> {
    #[cfg(target_os = "windows")]
    {
        match code {
            "Numpad0" => Some(Key::Numpad0),
            "Numpad1" => Some(Key::Numpad1),
            "Numpad2" => Some(Key::Numpad2),
            "Numpad3" => Some(Key::Numpad3),
            "Numpad4" => Some(Key::Numpad4),
            "Numpad5" => Some(Key::Numpad5),
            "Numpad6" => Some(Key::Numpad6),
            "Numpad7" => Some(Key::Numpad7),
            "Numpad8" => Some(Key::Numpad8),
            "Numpad9" => Some(Key::Numpad9),
            "NumpadAdd" => Some(Key::Add),
            "NumpadSubtract" => Some(Key::Subtract),
            "NumpadMultiply" => Some(Key::Multiply),
            "NumpadDivide" => Some(Key::Divide),
            "NumpadDecimal" => Some(Key::Decimal),
            _ => None,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        match code {
            "Numpad0" => Some(Key::Unicode('0')),
            "Numpad1" => Some(Key::Unicode('1')),
            "Numpad2" => Some(Key::Unicode('2')),
            "Numpad3" => Some(Key::Unicode('3')),
            "Numpad4" => Some(Key::Unicode('4')),
            "Numpad5" => Some(Key::Unicode('5')),
            "Numpad6" => Some(Key::Unicode('6')),
            "Numpad7" => Some(Key::Unicode('7')),
            "Numpad8" => Some(Key::Unicode('8')),
            "Numpad9" => Some(Key::Unicode('9')),
            "NumpadAdd" => Some(Key::Unicode('+')),
            "NumpadSubtract" => Some(Key::Unicode('-')),
            "NumpadMultiply" => Some(Key::Unicode('*')),
            "NumpadDivide" => Some(Key::Unicode('/')),
            "NumpadDecimal" => Some(Key::Unicode('.')),
            _ => None,
        }
    }
}

fn map_dom_key(code: &str, key: &str) -> Option<Key> {
    // Respect NumLock-off navigation keys on numpad codes
    if code.starts_with("Numpad") {
        match key {
            "ArrowUp" => return Some(Key::UpArrow),
            "ArrowDown" => return Some(Key::DownArrow),
            "ArrowLeft" => return Some(Key::LeftArrow),
            "ArrowRight" => return Some(Key::RightArrow),
            "Home" => return Some(Key::Home),
            "End" => return Some(Key::End),
            "PageUp" => return Some(Key::PageUp),
            "PageDown" => return Some(Key::PageDown),
            "Insert" => return Some(map_insert_key()),
            "Delete" => return Some(Key::Delete),
            _ => {}
        }
    }

    match code {
        "Enter" | "NumpadEnter" => return Some(Key::Return),
        "Backspace" => return Some(Key::Backspace),
        "Delete" => return Some(Key::Delete),
        "Insert" => return Some(map_insert_key()),
        "Tab" => return Some(Key::Tab),
        "Escape" => return Some(Key::Escape),
        "Space" => return Some(Key::Space),
        "ArrowUp" => return Some(Key::UpArrow),
        "ArrowDown" => return Some(Key::DownArrow),
        "ArrowLeft" => return Some(Key::LeftArrow),
        "ArrowRight" => return Some(Key::RightArrow),
        "Home" => return Some(Key::Home),
        "End" => return Some(Key::End),
        "PageUp" => return Some(Key::PageUp),
        "PageDown" => return Some(Key::PageDown),
        "ShiftLeft" => return Some(Key::Shift),
        "ShiftRight" => return Some(Key::RShift),
        "ControlLeft" => return Some(Key::Control),
        "ControlRight" => return Some(Key::RControl),
        "AltLeft" => return Some(Key::Alt),
        "AltRight" | "AltGraph" => return Some(map_right_alt_key()),
        "MetaLeft" | "OSLeft" => return Some(Key::Meta),
        "MetaRight" | "OSRight" => return Some(map_right_meta_key()),
        "CapsLock" => return Some(Key::CapsLock),
        "NumLock" => return map_num_lock_key(),
        "ScrollLock" => return map_scroll_lock_key(),
        "PrintScreen" => return map_print_screen_key(),
        "Pause" => return map_pause_key(),
        "ContextMenu" => return map_context_menu_key(),
        "Help" => return Some(Key::Help),
        "AudioVolumeUp" => return Some(Key::VolumeUp),
        "AudioVolumeDown" => return Some(Key::VolumeDown),
        "AudioVolumeMute" => return Some(Key::VolumeMute),
        "MediaPlayPause" => return Some(Key::MediaPlayPause),
        "MediaTrackNext" => return Some(Key::MediaNextTrack),
        "MediaTrackPrevious" => return Some(Key::MediaPrevTrack),
        "F1" => return Some(Key::F1),
        "F2" => return Some(Key::F2),
        "F3" => return Some(Key::F3),
        "F4" => return Some(Key::F4),
        "F5" => return Some(Key::F5),
        "F6" => return Some(Key::F6),
        "F7" => return Some(Key::F7),
        "F8" => return Some(Key::F8),
        "F9" => return Some(Key::F9),
        "F10" => return Some(Key::F10),
        "F11" => return Some(Key::F11),
        "F12" => return Some(Key::F12),
        "F13" => return Some(Key::F13),
        "F14" => return Some(Key::F14),
        "F15" => return Some(Key::F15),
        "F16" => return Some(Key::F16),
        "F17" => return Some(Key::F17),
        "F18" => return Some(Key::F18),
        "F19" => return Some(Key::F19),
        "F20" => return Some(Key::F20),
        _ => {
            if let Some(np) = map_numpad_key(code) {
                return Some(np);
            }
        }
    }

    match key {
        "Enter" => Some(Key::Return),
        "Backspace" => Some(Key::Backspace),
        "Delete" => Some(Key::Delete),
        "Insert" => Some(map_insert_key()),
        "Tab" => Some(Key::Tab),
        "Escape" => Some(Key::Escape),
        "ArrowUp" => Some(Key::UpArrow),
        "ArrowDown" => Some(Key::DownArrow),
        "ArrowLeft" => Some(Key::LeftArrow),
        "ArrowRight" => Some(Key::RightArrow),
        "Home" => Some(Key::Home),
        "End" => Some(Key::End),
        "PageUp" => Some(Key::PageUp),
        "PageDown" => Some(Key::PageDown),
        "Shift" => Some(Key::Shift),
        "Control" => Some(Key::Control),
        "Alt" => Some(Key::Alt),
        "AltGraph" => Some(map_right_alt_key()),
        "Meta" | "OS" | "Super" => Some(Key::Meta),
        "CapsLock" => Some(Key::CapsLock),
        "NumLock" => map_num_lock_key(),
        "ScrollLock" => map_scroll_lock_key(),
        "PrintScreen" => map_print_screen_key(),
        "Pause" => map_pause_key(),
        "ContextMenu" => map_context_menu_key(),
        "AudioVolumeUp" => Some(Key::VolumeUp),
        "AudioVolumeDown" => Some(Key::VolumeDown),
        "AudioVolumeMute" => Some(Key::VolumeMute),
        "MediaPlayPause" => Some(Key::MediaPlayPause),
        "MediaTrackNext" => Some(Key::MediaNextTrack),
        "MediaTrackPrevious" => Some(Key::MediaPrevTrack),
        "F1" => Some(Key::F1),
        "F2" => Some(Key::F2),
        "F3" => Some(Key::F3),
        "F4" => Some(Key::F4),
        "F5" => Some(Key::F5),
        "F6" => Some(Key::F6),
        "F7" => Some(Key::F7),
        "F8" => Some(Key::F8),
        "F9" => Some(Key::F9),
        "F10" => Some(Key::F10),
        "F11" => Some(Key::F11),
        "F12" => Some(Key::F12),
        "F13" => Some(Key::F13),
        "F14" => Some(Key::F14),
        "F15" => Some(Key::F15),
        "F16" => Some(Key::F16),
        "F17" => Some(Key::F17),
        "F18" => Some(Key::F18),
        "F19" => Some(Key::F19),
        "F20" => Some(Key::F20),
        " " => Some(Key::Space),
        other => {
            let mut chars = other.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) if !c.is_control() => Some(Key::Unicode(c)),
                _ => None,
            }
        }
    }
}

fn set_clipboard_text(text: &str) {
    let trimmed = if text.len() > MAX_CLIPBOARD_BYTES {
        let mut end = MAX_CLIPBOARD_BYTES;
        while !text.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        &text[..end]
    } else {
        text
    };
    match arboard::Clipboard::new() {
        Ok(mut cb) => {
            if let Err(err) = cb.set_text(trimmed.to_string()) {
                debug!(error = %err, "Failed to update OS clipboard");
            }
        }
        Err(err) => {
            debug!(error = %err, "OS clipboard unavailable");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::xkb_lookup::{
        dom_special_to_x11_keysym, find_keycode_in_group, find_unused_keycode, KeycodeMatch,
        XK_ALT_L, XK_CONTROL_L, XK_CONTROL_R, XK_F1, XK_INSERT, XK_ISO_LEVEL3_SHIFT, XK_KP_0,
        XK_KP_ADD, XK_KP_ENTER, XK_RETURN, XK_SHIFT_L, XK_SHIFT_R, XK_SUPER_L, XK_SUPER_R,
    };
    use super::*;

    #[test]
    fn sanitize_mobile_text_strips_controls_and_clamps() {
        let raw = format!("Hello\0\x07\nWorld\t{}", "a".repeat(600));
        let clean = sanitize_mobile_text(&raw);
        assert!(clean.starts_with("Hello\nWorld\t"));
        assert!(!clean.contains('\0'));
        assert!(!clean.contains('\x07'));
        assert_eq!(clean.chars().count(), MAX_TEXT_INPUT_CHARS);
    }

    #[test]
    fn control_msg_txt_and_displays_round_trip() {
        let parsed: ControlMsg = serde_json::from_str(r#"{"t":"txt","text":"hello 🚀"}"#).unwrap();
        match parsed {
            ControlMsg::Txt { text } => assert_eq!(text, "hello 🚀"),
            _ => panic!("Expected Txt variant"),
        }

        let disp_msg = ControlMsg::Displays {
            displays: vec![
                DisplayInfo {
                    id: 0,
                    name: "Built-in".to_string(),
                    width: 2560,
                    height: 1600,
                    is_primary: true,
                    is_virtual: None,
                },
                DisplayInfo {
                    id: 1,
                    name: "Aggregate Display".to_string(),
                    width: 1920,
                    height: 1080,
                    is_primary: false,
                    is_virtual: Some(true),
                },
            ],
            active_index: 1,
        };
        let encoded = serde_json::to_value(&disp_msg).unwrap();
        assert_eq!(encoded["t"], "displays");
        assert_eq!(encoded["activeIndex"], 1);
        assert_eq!(encoded["displays"].as_array().unwrap().len(), 2);
        assert!(encoded["displays"][0].get("isVirtual").is_none());
        assert_eq!(encoded["displays"][1]["isVirtual"], true);

        let create_msg: ControlMsg = serde_json::from_str(
            r#"{"t":"vdisp-create","width":1920,"height":1200,"name":"iPad","hiDpi":true}"#,
        )
        .unwrap();
        match create_msg {
            ControlMsg::VdispCreate {
                width,
                height,
                name,
                hi_dpi,
            } => {
                assert_eq!(width, 1920);
                assert_eq!(height, 1200);
                assert_eq!(name.as_deref(), Some("iPad"));
                assert_eq!(hi_dpi, Some(true));
            }
            other => panic!("Unexpected variant: {other:?}"),
        }

        let remove_msg: ControlMsg =
            serde_json::from_str(r#"{"t":"vdisp-remove","index":1}"#).unwrap();
        match remove_msg {
            ControlMsg::VdispRemove { index } => assert_eq!(index, Some(1)),
            other => panic!("Unexpected variant: {other:?}"),
        }

        let err_val = serde_json::to_value(ControlMsg::VdispError {
            message: "limit reached".to_string(),
        })
        .unwrap();
        assert_eq!(err_val["t"], "vdisp-error");
        assert_eq!(err_val["message"], "limit reached");
    }

    #[test]
    fn xkb_group_lookup_picks_active_dvorak_group_over_qwerty_group0() {
        let keysyms: Vec<u32> = vec![
            'c' as u32, 'C' as u32, 'j' as u32, 'J' as u32, // kc 10
            'i' as u32, 'I' as u32, 'c' as u32, 'C' as u32, // kc 11
            ' ' as u32, 0,          0,          0,          // kc 12
            0,          0,          0,          0,          // kc 13
        ];

        assert_eq!(
            find_keycode_in_group(10, 4, &keysyms, 0, 'c' as u32),
            Some(KeycodeMatch { keycode: 10, needs_shift: false })
        );
        assert_eq!(
            find_keycode_in_group(10, 4, &keysyms, 0, 'C' as u32),
            Some(KeycodeMatch { keycode: 10, needs_shift: true })
        );
        assert_eq!(
            find_keycode_in_group(10, 4, &keysyms, 1, 'c' as u32),
            Some(KeycodeMatch { keycode: 11, needs_shift: false })
        );
        assert_eq!(
            find_keycode_in_group(10, 4, &keysyms, 1, 'C' as u32),
            Some(KeycodeMatch { keycode: 11, needs_shift: true })
        );
        assert_eq!(
            find_keycode_in_group(10, 4, &keysyms, 1, 'j' as u32),
            Some(KeycodeMatch { keycode: 10, needs_shift: false })
        );
        assert_eq!(
            find_keycode_in_group(10, 4, &keysyms, 1, ' ' as u32),
            Some(KeycodeMatch { keycode: 12, needs_shift: false })
        );
        assert_eq!(find_unused_keycode(10, 4, &keysyms), Some(13));
    }

    #[test]
    fn printable_key_classification_and_tracking_id_are_shift_safe() {
        assert_eq!(single_printable_non_space_char("KeyA", "a"), Some('a'));
        assert_eq!(single_printable_non_space_char("KeyA", "A"), Some('A'));
        assert_eq!(single_printable_non_space_char("Quote", "\""), Some('"'));
        assert_eq!(single_printable_non_space_char("Space", " "), None);
        assert_eq!(single_printable_non_space_char("Enter", "Enter"), None);
        assert_eq!(single_printable_non_space_char("Backspace", "Backspace"), None);
        assert_eq!(single_printable_non_space_char("ShiftLeft", "Shift"), None);
        assert_eq!(single_printable_non_space_char("Numpad5", "5"), None);
        assert_eq!(single_printable_non_space_char("NumpadAdd", "+"), None);
        assert_eq!(single_printable_non_space_char("F12", "F12"), None);
        assert_eq!(single_printable_non_space_char("Insert", "Insert"), None);
        assert_eq!(key_tracking_id("KeyA", "A"), key_tracking_id("KeyA", "a"));
    }

    #[test]
    fn map_dom_key_covers_modifiers_function_insert_numpad_and_media() {
        assert_eq!(map_dom_key("ControlLeft", "Control"), Some(Key::Control));
        assert_eq!(map_dom_key("ControlRight", "Control"), Some(Key::RControl));
        assert_eq!(map_dom_key("ShiftLeft", "Shift"), Some(Key::Shift));
        assert_eq!(map_dom_key("ShiftRight", "Shift"), Some(Key::RShift));
        assert_eq!(map_dom_key("AltLeft", "Alt"), Some(Key::Alt));
        assert_eq!(map_dom_key("MetaLeft", "Meta"), Some(Key::Meta));
        assert_eq!(map_dom_key("OSLeft", "OS"), Some(Key::Meta));
        assert_eq!(map_dom_key("", "Super"), Some(Key::Meta));
        assert_eq!(map_dom_key("F1", "F1"), Some(Key::F1));
        assert_eq!(map_dom_key("F12", "F12"), Some(Key::F12));
        assert_eq!(map_dom_key("F20", "F20"), Some(Key::F20));
        assert!(map_dom_key("Insert", "Insert").is_some());
        assert_eq!(map_dom_key("NumpadEnter", "Enter"), Some(Key::Return));
        assert!(map_dom_key("Numpad0", "0").is_some());
        assert!(map_dom_key("Numpad9", "9").is_some());
        assert!(map_dom_key("NumpadAdd", "+").is_some());
        assert!(map_dom_key("NumpadDecimal", ".").is_some());
        assert_eq!(map_dom_key("Numpad4", "ArrowLeft"), Some(Key::LeftArrow));
        assert_eq!(map_dom_key("AudioVolumeUp", "AudioVolumeUp"), Some(Key::VolumeUp));
        assert_eq!(map_dom_key("MediaPlayPause", "MediaPlayPause"), Some(Key::MediaPlayPause));
        assert!(map_dom_key("PrintScreen", "PrintScreen").is_some());
        assert!(map_dom_key("ContextMenu", "ContextMenu").is_some());
    }

    #[test]
    fn xkb_special_keysym_mapping_handles_modifiers_fkeys_insert_and_numpad() {
        assert_eq!(dom_special_to_x11_keysym("ControlLeft", "Control"), Some((XK_CONTROL_L, Some(XK_CONTROL_R))));
        assert_eq!(dom_special_to_x11_keysym("ControlRight", "Control"), Some((XK_CONTROL_R, Some(XK_CONTROL_L))));
        assert_eq!(dom_special_to_x11_keysym("ShiftLeft", "Shift"), Some((XK_SHIFT_L, Some(XK_SHIFT_R))));
        assert_eq!(dom_special_to_x11_keysym("ShiftRight", "Shift"), Some((XK_SHIFT_R, Some(XK_SHIFT_L))));
        assert_eq!(dom_special_to_x11_keysym("AltLeft", "Alt"), Some((XK_ALT_L, Some(0xffea))));
        assert_eq!(dom_special_to_x11_keysym("AltGraph", "AltGraph"), Some((XK_ISO_LEVEL3_SHIFT, Some(0xffea))));
        assert_eq!(dom_special_to_x11_keysym("MetaLeft", "Meta"), Some((XK_SUPER_L, Some(XK_SUPER_R))));
        assert_eq!(dom_special_to_x11_keysym("OSLeft", "OS"), Some((XK_SUPER_L, Some(XK_SUPER_R))));
        assert_eq!(dom_special_to_x11_keysym("MetaRight", "Meta"), Some((XK_SUPER_R, Some(XK_SUPER_L))));
        assert_eq!(dom_special_to_x11_keysym("Insert", "Insert"), Some((XK_INSERT, None)));
        assert_eq!(dom_special_to_x11_keysym("F1", "F1"), Some((XK_F1, None)));
        assert_eq!(dom_special_to_x11_keysym("F12", "F12"), Some((XK_F1 + 11, None)));
        assert_eq!(dom_special_to_x11_keysym("F20", "F20"), Some((XK_F1 + 19, None)));
        assert_eq!(dom_special_to_x11_keysym("NumpadEnter", "Enter"), Some((XK_KP_ENTER, Some(XK_RETURN))));
        assert_eq!(dom_special_to_x11_keysym("Numpad0", "0"), Some((XK_KP_0, Some('0' as u32))));
        assert_eq!(dom_special_to_x11_keysym("NumpadAdd", "+"), Some((XK_KP_ADD, Some('+' as u32))));
        // Regular printable letter must return None so it routes via type_char / press_chord_char
        assert_eq!(dom_special_to_x11_keysym("KeyA", "a"), None);
    }

    #[test]
    fn control_msg_cursor_wire_json_round_trip() {
        let msg = ControlMsg::Cursor {
            x: 0.425,
            y: 0.75,
            visible: true,
        };
        let json = serde_json::to_string(&msg).unwrap();
        assert_eq!(json, r#"{"t":"cursor","x":0.425,"y":0.75,"visible":true}"#);
        let parsed: ControlMsg = serde_json::from_str(&json).unwrap();
        match parsed {
            ControlMsg::Cursor { x, y, visible } => {
                assert!((x - 0.425).abs() < 1e-9);
                assert!((y - 0.75).abs() < 1e-9);
                assert!(visible);
            }
            other => panic!("Expected ControlMsg::Cursor, got {other:?}"),
        }
    }
}
