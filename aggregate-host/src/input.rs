use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use serde::{Deserialize, Serialize};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tracing::{debug, warn};

use crate::capture::DisplayBounds;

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
    /// Mobile touchscreen soft-keyboard text injection (`enigo.text`)
    #[serde(rename = "txt")]
    Txt { text: String },
    #[serde(rename = "combo")]
    Combo { name: String },
    #[serde(rename = "cb")]
    Cb { text: String },
    #[serde(rename = "ds")]
    Ds { index: usize },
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

fn input_worker_thread(mut bounds: DisplayBounds, rx: mpsc::Receiver<InputCommand>) {
    let settings = build_enigo_settings();
    let mut enigo = match Enigo::new(&settings) {
        Ok(e) => Some(e),
        Err(err) => {
            warn!(error = %err, "Unable to initialize OS input controller (grant Accessibility to Aggregate Host in System Settings)");
            None
        }
    };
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
                    apply_input_msg(e, &bounds, msg);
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

fn apply_input_msg(enigo: &mut Enigo, bounds: &DisplayBounds, msg: ControlMsg) {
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
        ControlMsg::Kd { code, key, .. } => {
            if let Some(k) = map_dom_key(&code, &key) {
                let _ = enigo.key(k, Direction::Press);
            }
        }
        ControlMsg::Ku { code, key, .. } => {
            if let Some(k) = map_dom_key(&code, &key) {
                let _ = enigo.key(k, Direction::Release);
            }
        }
        ControlMsg::Txt { text } => {
            let clean = sanitize_mobile_text(&text);
            if !clean.is_empty() {
                if let Err(err) = enigo.text(&clean) {
                    debug!(error = %err, "enigo.text injection warning");
                }
            }
        }
        ControlMsg::Combo { name } => {
            apply_combo(enigo, &name);
        }
        _ => {}
    }
}

fn apply_combo(enigo: &mut Enigo, name: &str) {
    match name {
        "esc" => {
            let _ = enigo.key(Key::Escape, Direction::Click);
        }
        "cmd-space" => {
            #[cfg(target_os = "macos")]
            let modifier = Key::Meta;
            #[cfg(not(target_os = "macos"))]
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
    fn control_msg_txt_deserializes_cleanly() {
        let parsed: ControlMsg = serde_json::from_str(r#"{"t":"txt","text":"hello 🚀"}"#).unwrap();
        match parsed {
            ControlMsg::Txt { text } => assert_eq!(text, "hello 🚀"),
            _ => panic!("Expected Txt variant"),
        }
    }
}
