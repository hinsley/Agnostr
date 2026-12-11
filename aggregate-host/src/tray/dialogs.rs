//! Small OS-native dialogs. Never interpolate settings into script source or
//! invoke a shell. Values are ordinary argv entries or child-only variables.
use super::TITLE;
use anyhow::{bail, Context, Result};
use std::process::{Command, Output, Stdio};

const DASHBOARD: &str = "https://agnostr.com/#aggregate";

#[derive(Clone, Copy)]
enum Dialog<'a> {
    Alert,
    Confirm,
    Input(&'a str),
}

pub(super) fn alert(message: &str) -> Result<()> {
    dialog(Dialog::Alert, message).map(|_| ())
}
pub(super) fn confirm(message: &str) -> Result<bool> {
    dialog(Dialog::Confirm, message).map(|answer| answer.is_some())
}
pub(super) fn input(message: &str, initial: &str) -> Result<Option<String>> {
    dialog(Dialog::Input(initial), message)
}

fn outcome(output: Output, cancel_code: i32) -> Result<Option<String>> {
    if output.status.success() {
        Ok(Some(
            String::from_utf8(output.stdout)?
                .trim_end_matches(['\r', '\n'])
                .to_string(),
        ))
    } else if output.status.code() == Some(cancel_code) && output.stderr.is_empty() {
        Ok(None)
    } else {
        // The OS may echo an input value in stderr; don't record dialog contents.
        bail!("Desktop dialog failed ({})", output.status)
    }
}

#[cfg(target_os = "macos")]
fn dialog(kind: Dialog<'_>, message: &str) -> Result<Option<String>> {
    let (mode, value) = match kind {
        Dialog::Alert => ("alert", ""),
        Dialog::Confirm => ("confirm", ""),
        Dialog::Input(s) => ("input", s),
    };
    const PROGRAM: &str = r#"
on run argv
  set actionName to item 1 of argv
  set boxTitle to item 2 of argv
  set promptText to item 3 of argv
  try
    if actionName is "input" then
      set seedText to item 4 of argv
      return "OK:" & (text returned of (display dialog promptText with title boxTitle default answer seedText buttons {"Cancel", "Continue"} default button "Continue" cancel button "Cancel"))
    else if actionName is "confirm" then
      display dialog promptText with title boxTitle buttons {"Cancel", "Continue"} default button "Cancel" cancel button "Cancel"
      return "OK:"
    else
      display dialog promptText with title boxTitle buttons {"OK"} default button "OK"
      return "OK:"
    end if
  on error number -128
    return "__aggregate_host_cancel__"
  end try
end run
"#;
    let output = Command::new("/usr/bin/osascript")
        .args(["-e", PROGRAM, "--", mode, TITLE, message, value])
        .output()
        .context("Unable to open macOS dialog")?;
    // A separate control marker shares stdout. Escape the only ambiguous
    // value by prefixing successful input in AppleScript.
    match outcome(output, -1)?.as_deref() {
        Some("__aggregate_host_cancel__") => Ok(None),
        Some(s) if s.starts_with("OK:") => Ok(Some(s[3..].to_string())),
        _ => bail!("Unexpected response from macOS dialog"),
    }
}

#[cfg(target_os = "linux")]
fn dialog(kind: Dialog<'_>, message: &str) -> Result<Option<String>> {
    let mut zenity = Command::new("zenity");
    zenity.args(match kind {
        Dialog::Alert => &["--info"],
        Dialog::Confirm => &["--question"],
        Dialog::Input(_) => &["--entry"],
    });
    zenity
        .arg(format!("--title={TITLE}"))
        .arg(format!("--text={message}"));
    if let Dialog::Input(s) = kind {
        zenity.arg(format!("--entry-text={s}"));
    }
    match zenity.output() {
        Ok(output) => outcome(output, 1),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut kdialog = Command::new("kdialog");
            kdialog.args(["--title", TITLE]);
            kdialog.arg(match kind {
                Dialog::Alert => "--msgbox",
                Dialog::Confirm => "--warningyesno",
                Dialog::Input(_) => "--inputbox",
            });
            kdialog.arg(message);
            if let Dialog::Input(s) = kind {
                kdialog.arg(s);
            }
            Ok(outcome(
                kdialog
                    .output()
                    .context("Install zenity or kdialog for Aggregate Host settings")?,
                1,
            )?)
        }
        Err(e) => Err(e).context("Unable to open the desktop dialog"),
    }
}

#[cfg(target_os = "windows")]
fn dialog(kind: Dialog<'_>, message: &str) -> Result<Option<String>> {
    use std::os::windows::process::CommandExt;
    let (mode, initial) = match kind {
        Dialog::Alert => ("alert", ""),
        Dialog::Confirm => ("confirm", ""),
        Dialog::Input(s) => ("input", s),
    };
    const PROGRAM: &str = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$title = $env:AGG_TRAY_TITLE
$msg = $env:AGG_TRAY_PROMPT
$owner = New-Object Windows.Forms.Form
$owner.TopMost = $true
if ($env:AGG_TRAY_MODE -eq 'alert') {
  [void][Windows.Forms.MessageBox]::Show($owner, $msg, $title)
  exit 0
}
if ($env:AGG_TRAY_MODE -eq 'confirm') {
  if ([Windows.Forms.MessageBox]::Show($owner, $msg, $title, 'OKCancel', 'Question', 'Button2') -eq 'OK') { exit 0 }
  exit 2
}
$form = $owner
$form.Text = $title
$form.ClientSize = New-Object Drawing.Size(540, 130)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$label = New-Object Windows.Forms.Label
$label.SetBounds(12, 12, 516, 44)
$label.Text = $msg
$edit = New-Object Windows.Forms.TextBox
$edit.SetBounds(12, 58, 516, 25)
$edit.Text = $env:AGG_TRAY_INITIAL
$ok = New-Object Windows.Forms.Button
$ok.SetBounds(352, 91, 85, 28)
$ok.Text = 'Continue'
$ok.DialogResult = 'OK'
$cancel = New-Object Windows.Forms.Button
$cancel.SetBounds(443, 91, 85, 28)
$cancel.Text = 'Cancel'
$cancel.DialogResult = 'Cancel'
$form.Controls.AddRange(@($label, $edit, $ok, $cancel))
$form.AcceptButton = $ok
$form.CancelButton = $cancel
$form.ActiveControl = $edit
if ($form.ShowDialog() -ne 'OK') { exit 2 }
[Console]::Write($edit.Text)
exit 0
"#;
    let output = Command::new("powershell.exe")
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-Command",
            PROGRAM,
        ])
        .env("AGG_TRAY_TITLE", TITLE)
        .env("AGG_TRAY_PROMPT", message)
        .env("AGG_TRAY_INITIAL", initial)
        .env("AGG_TRAY_MODE", mode)
        .output()
        .context("Unable to open Windows dialog")?;
    outcome(output, 2)
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn dialog(_: Dialog<'_>, _: &str) -> Result<Option<String>> {
    bail!("Desktop dialogs are unavailable")
}

pub(super) fn open_client() -> Result<()> {
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let mut cmd = Command::new("xdg-open");
    #[cfg(target_os = "windows")]
    let mut cmd = Command::new("explorer.exe");
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        let mut child = cmd
            .arg(DASHBOARD)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("Unable to open Agnostr in the default browser")?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    bail!("Opening Agnostr is not available on this desktop")
}
