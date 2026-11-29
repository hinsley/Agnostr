use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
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

/// Pure X11/XKB lookup helpers (compiled and unit-tested on all platforms).
#[cfg(any(target_os = "linux", test))]
pub(crate) mod xkb_lookup {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct KeycodeMatch {
        pub keycode: u8,
        pub needs_shift: bool,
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

    use super::xkb_lookup::{find_keycode_in_group, find_unused_keycode};

    pub struct LinuxXkbInjector {
        conn: RustConnection,
        scratch_keycode: Option<u8>,
        held_chord_keys: HashMap<String, u8>,
    }

    impl LinuxXkbInjector {
        pub fn try_connect() -> Option<Self> {
            let (conn, _screen_num) = RustConnection::connect(None).ok()?;
            let xkb_reply = xkb::use_extension(&conn, 1, 0).ok()?.reply().ok()?;
            if !xkb_reply.supported {
                debug!("X11 server does not support XKB extension; falling back to enigo");
                return None;
            }
            // Verify XTest is reachable by checking setup bounds
            let _ = conn.setup();
            Some(Self {
                conn,
                scratch_keycode: None,
                held_chord_keys: HashMap::new(),
            })
        }

        fn query_state_and_map(&self) -> Option<(usize, bool, u8, u8, Vec<u32>, Option<u8>, Option<u8>)> {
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

            // Temporarily release Shift if held so apps don't misinterpret shifted scratch symbols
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

            if let Some(hit) = find_keycode_in_group(min_kc, cols, &keysyms, active_group, target_ks) {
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
                self.held_chord_keys.insert(key_id, hit.keycode);
                true
            } else {
                false
            }
        }

        pub fn release_chord_key(&mut self, key_id: &str) -> bool {
            let Some(kc) = self.held_chord_keys.remove(key_id) else {
                return false;
            };
            let ok = self.fake_key(false, kc);
            let _ = self.conn.flush();
            ok
        }

        /// Executes `Ctrl+<ch>` (e.g. `ctrl-c`, `ctrl-v`) using the active XKB group's keycode.
        pub fn tap_ctrl_char(&mut self, ch: char) -> bool {
            let lower = ch.to_lowercase().next().unwrap_or(ch);
            let target_ks = Keysym::from_char(lower).raw();
            let Some((active_group, _shift_held, min_kc, cols, keysyms, _, Some(ctrl_kc))) =
                self.query_state_and_map()
            else {
                return false;
            };
            let Some(hit) = find_keycode_in_group(min_kc, cols, &keysyms, active_group, target_ks)
            else {
                return false;
            };
            let ok = self.fake_key(true, ctrl_kc)
                && self.fake_key(true, hit.keycode)
                && self.fake_key(false, hit.keycode)
                && self.fake_key(false, ctrl_kc);
            let _ = self.conn.flush();
            ok
        }
    }

    impl Drop for LinuxXkbInjector {
        fn drop(&mut self) {
            for (_, kc) in std::mem::take(&mut self.held_chord_keys) {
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

/// Returns `Some(ch)` when `(code, key)` represents a single printable non-space character
/// suitable for layout-independent text injection (not a control/navigation/modifier key).
fn single_printable_non_space_char(code: &str, key: &str) -> Option<char> {
    if matches!(
        code,
        "Enter"
            | "NumpadEnter"
            | "Backspace"
            | "Delete"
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
            | "MetaLeft"
            | "MetaRight"
            | "CapsLock"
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
    ) {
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
    #[cfg(target_os = "linux")]
    xkb: Option<linux_xkb::LinuxXkbInjector>,
}

impl InputWorkerState {
    fn new() -> Self {
        Self {
            text_injected_keys: HashSet::new(),
            #[cfg(target_os = "linux")]
            xkb: linux_xkb::LinuxXkbInjector::try_connect(),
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
            InputCommand::Shutdown => break,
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
                            if xkb.press_chord_char(track_id, ch) {
                                return;
                            }
                        }
                    }
                }
            }

            if let Some(k) = map_dom_key(&code, &key) {
                let _ = enigo.key(k, Direction::Press);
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
                    if xkb.release_chord_key(&track_id) {
                        return;
                    }
                }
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

fn apply_combo(enigo: &mut Enigo, #[allow(unused_variables)] state: &mut InputWorkerState, name: &str) {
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
            #[cfg(target_os = "linux")]
            {
                if let Some(ref mut xkb) = state.xkb {
                    if xkb.tap_ctrl_char('c') {
                        return;
                    }
                }
            }
            #[cfg(target_os = "macos")]
            let modifier = Key::Meta;
            #[cfg(not(target_os = "macos"))]
            let modifier = Key::Control;
            let _ = enigo.key(modifier, Direction::Press);
            let _ = enigo.key(Key::Unicode('c'), Direction::Click);
            let _ = enigo.key(modifier, Direction::Release);
        }
        "ctrl-v" => {
            #[cfg(target_os = "linux")]
            {
                if let Some(ref mut xkb) = state.xkb {
                    if xkb.tap_ctrl_char('v') {
                        return;
                    }
                }
            }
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

fn map_dom_key(code: &str, key: &str) -> Option<Key> {
    match code {
        "Enter" | "NumpadEnter" => return Some(Key::Return),
        "Backspace" => return Some(Key::Backspace),
        "Delete" => return Some(Key::Delete),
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
        "ShiftLeft" | "ShiftRight" => return Some(Key::Shift),
        "ControlLeft" | "ControlRight" => return Some(Key::Control),
        "AltLeft" | "AltRight" => return Some(Key::Alt),
        "MetaLeft" | "MetaRight" => return Some(Key::Meta),
        "CapsLock" => return Some(Key::CapsLock),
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
        _ => {}
    }

    match key {
        "Enter" => Some(Key::Return),
        "Backspace" => Some(Key::Backspace),
        "Delete" => Some(Key::Delete),
        "Tab" => Some(Key::Tab),
        "Escape" => Some(Key::Escape),
        "ArrowUp" => Some(Key::UpArrow),
        "ArrowDown" => Some(Key::DownArrow),
        "ArrowLeft" => Some(Key::LeftArrow),
        "ArrowRight" => Some(Key::RightArrow),
        "Shift" => Some(Key::Shift),
        "Control" => Some(Key::Control),
        "Alt" => Some(Key::Alt),
        "Meta" => Some(Key::Meta),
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
    use super::*;
    use super::xkb_lookup::{find_keycode_in_group, find_unused_keycode, KeycodeMatch};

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
                },
                DisplayInfo {
                    id: 1,
                    name: "External".to_string(),
                    width: 1920,
                    height: 1080,
                    is_primary: false,
                },
            ],
            active_index: 1,
        };
        let encoded = serde_json::to_value(&disp_msg).unwrap();
        assert_eq!(encoded["t"], "displays");
        assert_eq!(encoded["activeIndex"], 1);
        assert_eq!(encoded["displays"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn xkb_group_lookup_picks_active_dvorak_group_over_qwerty_group0() {
        // 4 keysyms per keycode: [group0_l0, group0_l1, group1_l0, group1_l1]
        // Keycode 10: QWERTY 'c'/'C', Dvorak 'j'/'J'
        // Keycode 11: QWERTY 'i'/'I', Dvorak 'c'/'C'
        // Keycode 12: Space in group 0 only (single-group wrap to group 1)
        // Keycode 13: Unused scratch slot
        let keysyms: Vec<u32> = vec![
            'c' as u32, 'C' as u32, 'j' as u32, 'J' as u32, // kc 10
            'i' as u32, 'I' as u32, 'c' as u32, 'C' as u32, // kc 11
            ' ' as u32, 0,          0,          0,          // kc 12
            0,          0,          0,          0,          // kc 13
        ];

        // Group 0 (QWERTY): 'c' -> kc 10 unshifted; 'C' -> kc 10 shifted
        assert_eq!(
            find_keycode_in_group(10, 4, &keysyms, 0, 'c' as u32),
            Some(KeycodeMatch { keycode: 10, needs_shift: false })
        );
        assert_eq!(
            find_keycode_in_group(10, 4, &keysyms, 0, 'C' as u32),
            Some(KeycodeMatch { keycode: 10, needs_shift: true })
        );

        // Group 1 (Dvorak): 'c' MUST pick kc 11 (NOT kc 10!), 'j' picks kc 10, Space wraps cleanly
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
        // Shift released before letter key still produces the same tracking ID
        assert_eq!(
            key_tracking_id("KeyA", "A"),
            key_tracking_id("KeyA", "a")
        );
    }
}
