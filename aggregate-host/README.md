# aggregate-host

Native Rust daemon for Agnostr Aggregate remote desktop, Personal Cloud storage and encrypted Agmail file pickup.

## Security Architecture

- **Zero Central Servers**: Signaling uses ephemeral NIP-44 v2 encrypted Nostr events (`kind: 25058`, tag `agnostr-aggregate-v1`) over user-configured Nostr relays.
- Every incoming signal must pass Nostr event and signature checks, recipient checks and a freshness check. Only the configured owner can start a cloud storage session, issue desktop invitations or administer the host. Other identities need a valid invitation for a desktop session or a file token for a shared download.
- **Double End-to-End Encryption**:
  1. WebRTC **DTLS-SRTP** encrypts media and SCTP DataChannels in transit.
  2. Application-layer **AES-256-GCM** (derived via HKDF-SHA256 from the NIP-44 v2 ECDH conversation key, `sessionId`, `clientNonce`, and `hostNonce` with direction-separated monotonic 64-bit sequence IVs and `sessionId` AAD) encrypts and authenticates every control, pointer, text, clipboard, and fallback frame packet.
- **Persistent Least-Privilege Keypair**: On setup, `aggregate-host` generates its own dedicated Nostr keypair stored in the OS user config directory (`0600` on Unix). Your master secret key never touches the remote host.

## Quick Start

### 1. Build or Install

Source builds require Rust 1.92 or newer.

On Ubuntu and Xubuntu, install the system dependencies before a source install
or update (prebuilt releases do not need the compiler or development headers):

```bash
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libclang-dev nasm \
  libwayland-dev libegl-dev libgbm-dev libdrm-dev libxkbcommon-dev \
  libxcb1-dev libxcb-randr0-dev libxcb-shm0-dev libxcb-xfixes0-dev \
  libxdo-dev libxtst-dev libx11-dev libdbus-1-dev libpipewire-0.3-dev
```

The source build uses the distribution's libclang. If you pinned
`LIBCLANG_PATH` or `BINDGEN_EXTRA_CLANG_ARGS` to work around old PipeWire binding
generation, you no longer need those overrides as of v0.2.2.

Then install from the repository:

```bash
cargo install --git https://github.com/hinsley/Agnostr --locked aggregate-host
```

Or build locally from this directory:

```bash
cargo build --release
```

### 2. Configure Your Owner Nostr Identity

```bash
aggregate-host setup --owner npub1... --name "Workstation"
```

Optionally pass `--pair-token <32-hex>` from the **Aggregate -> Set Up This Computer** modal for instant cryptographic auto-pairing.

### 3. Run or Install as a Background Login Service

```bash
# Run without a tray (e.g. on a headless system)
aggregate-host run

# Run with a tray for this desktop session, without installing a login service
aggregate-host run --tray

# Or start automatically at login with a system tray icon
aggregate-host install-service

# Trigger macOS Screen Recording & Accessibility prompts for ~/Applications/Aggregate Host.app
aggregate-host request-permissions

# Restart the background service cleanly without re-signing Aggregate Host.app
aggregate-host restart-service

# Check status, host npub, displays, permissions, active session, and service state
aggregate-host status

# Immediately terminate any active remote control or view-only session on this host
aggregate-host disconnect

# Update to the latest verified release (downloads SHA-256 verified binary or builds via Cargo) and restart service
aggregate-host update

# Remove background service (and ~/Applications/Aggregate Host.app on macOS)
aggregate-host uninstall-service
```

## Personal Cloud and file pickup

Host version 0.3.1 includes the `cloud-v1` capability. For a source install, run
`cargo install --path aggregate-host --locked` from the repository root.
Run setup on a new host, then install or refresh the login service as above.
Authorize the computer under **Apps → Aggregate → Computers** and select
it in **Aggregate → Personal Cloud**. The
computer must be awake, online and running the daemon. The sender's browser
can be closed, and no screen capture or desktop session is needed. Devices
need at least one common signaling relay and a working WebRTC route.

Starting in 0.3.2, the owner's browser can check whether a paired host
runs on the same machine. The host checks the selected direct WebRTC
connection and returns a yes, no or unknown result. This works with cloud
storage turned off and opens no desktop session. Guest and file pickup
connections have no access to this check.

The client derives an AES key locally from the Agnostr profile’s private
key and encrypts files and their index before upload. Back up the profile’s
private key (`nsec`). The daemon stores ciphertext, opaque object
IDs, sizes, checksums, timestamps and a sharing flag in SQLite. It cannot
recover a lost key. Its Nostr key authenticates the WebRTC signaling.
The file bytes travel over a dedicated data channel. Desktop invitations
grant no cloud storage access.

For Agmail pickup the sender explicitly marks encrypted objects as shared.
A signed-in recipient must present a 32-byte random token for each object.
The host checks its SHA-256 digest against the shared object ID and limits
pickup connections separately from the owner's sessions. The recipient
cannot browse the database or write to it. Anyone holding a token can
retrieve its encrypted object until the sender removes that copy. Removing
the copy does not revoke previously downloaded data.

### Storage settings

Choose **Cloud Storage…** in the native tray menu to set a limit in GiB and
select a private local folder. The default limit is 10 GiB for the current
owner. Enter 0 to disable hosting and keep existing files. Reducing the limit
does not delete files. Available storage accounts for the quota, a 64 MiB
disk reserve and room for SQLite's write journal. The reported capacity sets
aside 1% of the quota up to 2 MiB for encrypted index updates. The limit measures stored
ciphertext and excludes database overhead. The daemon opens the database
on demand. Use `aggregate-host status` to see the config and data paths.

For a host without a tray, edit the `[cloud]` section of `config.toml`
and run `aggregate-host restart-service`. A custom folder must already
exist. Omit `directory` to use the `cloud` folder beside the configuration.

```toml
[cloud]
quota_bytes = 10737418240
directory = "/absolute/path/to/private/folder"
```

Each owner has a separate subfolder named for the owner's public key.
Switching the folder or owner leaves the old data in place. To move data,
stop the daemon and copy the entire owner subfolder, including any SQLite
journal files, before switching paths. Keep the old copy until downloads
from the new location have been verified.

## Desktop Tray

Aggregate Host is a separate process. After installing its login service,
you can quit Agnostr or its browser without interrupting hosting. Click the
monitor icon in the macOS menu bar, Windows notification area (including the
overflow menu), or Linux system tray. From there you can check for an active
remote session, change the device name or signaling relays, disconnect a
session, or reopen the Aggregate dashboard. Applying settings reconnects the
host and ends any active session; the existing owner and host keys are kept.
The tray does not open a network control endpoint.

If you already installed an older host, upgrade the **native host binary**
and run `aggregate-host install-service` and `aggregate-host restart-service`
to refresh its login launcher. Do not run another foreground host alongside
the installed service. On Linux the tray uses the desktop's StatusNotifierItem
support (GNOME may require an AppIndicator extension); local dialogs use
`zenity` or `kdialog`. If no tray is available, hosting still works without
one.

## Automatic Remote Updates

Starting in `v0.2.0`, `aggregate-host` advertises the `remote-update` capability in encrypted presence payloads. When the Agnostr web client detects a newer host version, it surfaces a notification banner and **Update** button in the **Aggregate** tab. Triggering a remote update sends a signed, NIP-44 encrypted `update-host` command exclusively from your configured `owner_pubkey`. The host never executes URLs from signaling messages—it only downloads SHA-256 verified release archives (or builds via `cargo install --locked`) from the hardcoded `hinsley/Agnostr` repository, refreshes the OS login service, and restarts automatically while streaming live encrypted `update-status` progress back to your client.

## Keyboard Layouts, Multi-Monitor Capture & Single-Use Guest Invites

- **Layout-Independent Keyboard Input**: On Linux X11, `aggregate-host` queries the active XKB group (`x11rb` + `xkeysym`) and synchronizes Shift per keystroke so Dvorak, Colemak, AZERTY, and multi-layout hosts type accurately (including shortcuts like `Ctrl+C`). On macOS and Windows, unchorded printable characters are injected via Unicode text APIs so mismatched layouts never scramble text.
- **Active-Space Capture & Primary-First Multi-Monitor**: Displays are deterministically ordered with the primary monitor at index `0` followed by `(x, y, native_id)`. On macOS, CoreGraphics captures the active Space directly via `CGDisplayCreateImage` (falling back to `kCGWindowListOptionOnScreenOnly`), and presence payloads report `screen-recording-missing` / `accessibility-missing` if macOS permissions need attention.
- **Single-Use Guest Invites (`guest-invite`)**: Owners can register RAM-only, time-limited single-use guest invites (strictly 1 active link per host; optionally `viewOnly`). Guest connections are verified with constant-time SHA-256 secret comparison, atomically burned on first use, bound strictly to the guest's Nostr pubkey for session signaling, and can be revoked immediately by the owner at any time. Guests can never execute owner-only administrative commands.
- **Extended Virtual Displays (`virtual-display`)**: Owners can create up to 2 wireless extended monitors on demand from the Agnostr **Aggregate** tab (`2nd Monitor` or Displays popover) and remove them cleanly anytime—with zero extra drivers or root required:
  - **macOS 11+**: Native `CGVirtualDisplay`.
  - **Xubuntu (XFCE/X11) & Ubuntu X11**: Works out of the box via **RandR 1.5 virtual monitors** (`xrandr --fb` + `xrandr --setmonitor ... none`) with direct X11 root-window region capture (`x11rb`), and also supports dedicated `VIRTUAL*` / `Virtual-*` CRTC outputs (`vkms`, `evdi`, Intel `VirtualHeads`) when present.
  - **Linux Wayland**: Native headless output creation on **Sway** (`swaymsg create_output`) and **Hyprland** (`hyprctl output create headless`).
  All created virtual displays and framebuffer adjustments are automatically torn down when removed or when the daemon exits.
- **Live Host Hardware Cursor in View-Only Mode**: The host streams its real OS hardware mouse cursor position (`{ t: "cursor", x, y, visible }`) over the encrypted DataChannel whenever the cursor moves or changes displays so View-Only viewers and 2nd-Monitor sessions always see the host cursor accurately.
- **Local Host Kill-Switch (`aggregate-host disconnect` / `SIGUSR1` / Owner Wildcard)**: Terminate any active control, view-only, or guest session immediately from the host itself via `aggregate-host disconnect`, `SIGUSR1`, or the **End Session** button in the Aggregate dashboard.

## OS Permissions

- **macOS**: `install-service` packages the daemon into `~/Applications/Aggregate Host.app` and signs it with a **stable certificate-pinned Designated Requirement** (pinning `identifier "com.agnostr.aggregate-host"` and the leaf certificate hash, with zero `cdhash`) so Screen Recording and Accessibility permissions persist across `aggregate-host` updates without resetting. By default it uses a dedicated local 20-year `/CN=Agnostr/O=Agnostr` code-signing certificate in your Login Keychain (pinned at `~/Library/Application Support/agnostr/aggregate-host/codesign-identity.txt`) and never auto-picks personal Apple Developer certificates so personal names never appear in macOS Login Items or system notifications (override anytime with `AGGREGATE_CODESIGN_IDENTITY=<40-hex-SHA1-or-name>`, or `AGGREGATE_CODESIGN_IDENTITY=-` for ad-hoc). Run `aggregate-host status` to inspect bundle signing status and active session state, and `aggregate-host request-permissions` to register macOS privacy prompts. Enable **Aggregate Host** in *System Settings -> Privacy & Security -> Screen & System Audio Recording* (click **+** and select `~/Applications/Aggregate Host.app` if not listed yet) and in *Accessibility*, then run `aggregate-host restart-service` once to restart with the new permissions.
- **Linux**: Works directly on X11; on Wayland, approve the desktop portal prompt when connecting.
- **Windows**: `install-service` installs a zero-admin hidden Startup folder launcher (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\AgnostrAggregateHost.vbs`) and starts the daemon detached with no console window—no Administrator rights or Rust toolchain required when using the prebuilt Windows installer (`install-agnostr-aggregate.cmd` or PowerShell 1-liner). Allow peer-to-peer WebRTC traffic through Windows Defender Firewall if prompted.

## Aggregate SSH (experimental, macOS/Linux)

This is a standard OpenSSH-compatible interactive terminal over Aggregate,
separate from screen sharing, guest invitations, and Personal Cloud. It is
off by default. Aggregate Host never opens a TCP SSH listener or modifies the
system's SSH service. The terminal runs as the **existing daemon account**;
`aggregate` is the SSH protocol username, not a new system account. Do not
run Aggregate Host as root. Anyone with the authorized Nostr private key can
act as that account, so only enable this for an owner key you trust with shell
access. Changing the configured owner via setup disables this feature until
you explicitly re-enable it.

1. On the destination machine, with Aggregate Host already configured, run
   `aggregate-host ssh-host-key` locally (use `--config PATH` if applicable).
   Transfer the printed line to the connecting machine over a trusted
   channel and append it to `~/.ssh/known_hosts`. Keep the host key file
   private; it is separate from the host's Nostr key.
2. On the destination, set the top-level `ssh_enabled = true` in the host's
   config file (above any TOML table headings), then restart Aggregate Host.
   To revoke access, set it back to `false` and restart. A local
   `aggregate-host disconnect` terminates a running session.
3. On the client, use a trusted device with a mode-0600 file containing the
   existing owner key (nsec or hex, never passed on the command line or
   uploaded to a relay). Add a block like this to `~/.ssh/config` with the
   destination's Aggregate **host** public key in hexadecimal, not the owner
   key:

   ```sshconfig
   Host my-aggregate
       HostName aggregate-<host-hex>
       HostKeyAlias aggregate-<host-hex>
       User aggregate
       StrictHostKeyChecking yes
       RequestTTY force
       ProxyCommand /absolute/path/aggregate-host ssh-proxy --host <host-hex> --owner-key-file ~/.config/aggregate-owner.key
   ```

   Run `ssh my-aggregate`. For custom signaling relays, add the same `--relay`
   flags to the proxy command; it also accepts `--ice-server` for ICE setup.
   Direct or relayed WebRTC connectivity is required just as for other
   Aggregate connections. Nostr relays carry encrypted signaling only.

The signed, time-limited offer authenticates the owner and binds their
ephemeral DTLS fingerprint to this connection. The host verifies the
fingerprint during WebRTC setup. OpenSSH separately verifies the pinned SSH
host key. An SSH session is only created after the owner's authorized
DataChannel opens. There is no SSH user-key or password prompt and no
alternate unauthenticated network path.

This first version supports an interactive PTY only. Noninteractive exec,
SFTP/SCP, port or agent forwarding, browser/mobile signers, Windows,
and switching OS users are outside this implementation. Tests use an
isolated loopback relay and throwaway identities:
`cargo test --locked --test ssh_roundtrip`.
