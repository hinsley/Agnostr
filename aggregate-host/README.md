# aggregate-host

Native Rust daemon for Agnostr Aggregate remote desktop, Personal Cloud storage, encrypted Agmail file pickup and optional SSH access.

## Security Architecture

- **Signaling**: Signaling uses ephemeral NIP-44 v2 encrypted Nostr events (`kind: 25058`, tag `agnostr-aggregate-v1`) over user-configured Nostr relays.
- Every incoming signal must pass Nostr event and signature checks, recipient checks and a freshness check. Only the configured owner can start a cloud storage session, issue desktop invitations or administer the host. Other identities need a valid invitation for a desktop session or a file token for a shared download.
- **Double End-to-End Encryption**:
  1. WebRTC uses DTLS-SRTP for media and SCTP over DTLS for data channels.
  2. For remote desktop, application-layer **AES-256-GCM** (derived via HKDF-SHA256 from the NIP-44 v2 ECDH conversation key, `sessionId`, `clientNonce`, and `hostNonce` with direction-separated monotonic 64-bit sequence IVs and `sessionId` AAD) encrypts and authenticates every control, pointer, text, clipboard, and fallback frame packet.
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

## Aggregate SSH (experimental, macOS and Linux)

After enrollment, run `ssh my-aggregate` with stock OpenSSH. The destination must be awake, online and running this build of Aggregate Host under an ordinary user account. It needs no static IP address, inbound SSH port or changes to the system SSH service. A login service may require a local login after reboot.

**An approved computer gets full terminal access as the account running Aggregate Host.** Keep SSH off on machines where that is inappropriate. The server accepts one interactive terminal at a time, with an eight-hour session limit. It rejects SSH exec and subsystem requests and offers no forwarding, OS account selection, file transfer subsystem or browser terminal. The shell itself can run programs, read files and use the network with the account's permissions.

### Enable SSH once on the destination

1. Install [Aggregate Host 0.3.4](https://github.com/hinsley/Agnostr/releases/tag/aggregate-host-v0.3.4) or later on both machines. For a source build, run `cargo install --path aggregate-host --locked` from the repository root. The connecting computer only needs the executable on its PATH and OpenSSH. It does not need a running host or a signed-in Agnostr profile.
2. Configure the destination with your owner npub and save it in **Aggregate → Computers**. The usual desktop pairing and guest invitations grant no SSH permission.
3. In the destination's tray, choose **SSH Access…** and confirm. This reconnects the daemon and ends active sessions. For a headless destination, use `aggregate-host ssh-enable` and restart the daemon. Use `--config PATH` consistently for custom installations.

### Approve a connecting computer remotely

1. On **any computer signed in to the same Agnostr owner identity**, open **Aggregate → Computers → SSH** on the destination card. The saved computer list syncs across the owner's devices. The destination holds the authoritative approvals. It must be online. Extension signers need NIP-44 encryption and decryption as well as event signing.
2. Choose an unused SSH alias. Copy the displayed `aggregate-host ssh-enroll` command to the connecting computer and run it. The command includes the destination's public Nostr key and SSH fingerprint. For custom signaling relays, append matching `--relay wss://…` options. The command prints a 12-character code and waits up to five minutes.
3. On any of your signed-in computers, open the SSH panel for that destination. Enter the code shown by **your own connecting computer**, give it a recognizable name, and select **Approve SSH access**. Never approve a code sent by someone else. The command finishes after it receives the destination's signed confirmation.
4. On the connecting computer, run `ssh my-aggregate` or use the alias you chose. To set up another computer or another destination, repeat the enrollment.

The client generates a separate Nostr device key for each destination. It uses macOS Keychain or Linux Secret Service (`libsecret-tools` on Ubuntu). If a headless client has no keychain, explicitly add `--file-store` to enrollment to store a generated device key in a mode-0600 file in `~/.ssh/aggregate/`. There is no automatic fallback to a key file. Keep these files private. Never supply your Agnostr private key to the proxy or the destination.

Enrollment adds an Include line to `~/.ssh/config` and writes a per-alias configuration, client profile and pinned known-hosts file under `~/.ssh/aggregate/`. It refuses symlinked or unsafe configuration files and refuses to overwrite a different pin. Keep the executable at the installed path. Inspect the effective configuration with `ssh -G my-aggregate`. To verify the fingerprint independently, run `aggregate-host ssh-host-key | ssh-keygen -lf -` locally on the destination. If a host key changes, investigate and verify it locally before deliberately replacing the corresponding pin and enrolling again. Never turn off strict checking.

### Disconnect or revoke

- In **Computers → SSH**, choose **Refresh** to see the current list and connected client. **End session** allows the device to reconnect. **Revoke** removes that device's permission and closes its current session. Changes are effective when acknowledged by the destination. Refresh after a timeout or if another owner device changed the list.
- Locally, the tray status and `aggregate-host status` show a live SSH session. **Disconnect Remote Session…** or `aggregate-host disconnect` ends SSH and any remote desktop session. Disconnecting reaps the shell. Programs that deliberately detach from its process group may survive, as with a local terminal.
- To revoke all clients, disable SSH using **SSH Access…** or run `aggregate-host ssh-disable` and restart. Enabling again starts with an empty list. Changing the owner through `setup` disables SSH. Restart to apply CLI configuration changes. Removing a saved computer from the dashboard only changes the saved computer list. Revoke access before removing a host.

### Connectivity

By default the peers try direct WebRTC using STUN. Both need a common Nostr signaling relay. Nostr carries encrypted, signed setup messages only. Networks that prevent direct connections need additional infrastructure. No traffic relay endpoint is configured by default.

For SSH-specific networking, place a private mode-0600 file called `config.ssh-network.toml` beside `config.toml` on each endpoint. With `--config /path/example.toml`, the network file is `/path/example.ssh-network.toml`. The client remembers the config path used at enrollment. Restart the destination after changes. Each setting is optional. Use your own working endpoints and credentials.

```toml
relay_url = "wss://relay.example.org/aggregate-ssh"
# relay_only = true
# turn_only = true

[turn]
urls = ["turn:turn.example.org:3478?transport=udp"]
username = "your-turn-username"
credential = "your-turn-credential"
```

- ICE prefers direct routes when possible and can use the authenticated UDP TURN server. Use `turn_only = true` to require TURN. The desktop and cloud ICE configuration is unchanged.
- When both endpoints configure the same `relay_url`, they can fall back to an encrypted WebSocket tunnel over TLS, normally on TCP port 443. Use `relay_only = true` to skip WebRTC. The two forced modes are mutually exclusive.
- To operate a separate relay, run `cargo run --release --locked --example ssh_relay -- 8788` from `aggregate-host/` on a relay machine. The example listens on localhost. Put a TLS reverse proxy in front of it with WebSocket upgrades, an idle timeout above 150 seconds and appropriate rate and access limits. Anyone able to reach this example can consume its relay bandwidth. It pairs sockets by a temporary room identifier and never runs an SSH server. Both peers require a `wss://` URL. For a private certificate authority, set the top-level `relay_ca_pem` field on each endpoint to a multiline string with its public PEM certificate. This replaces the public trust roots for this relay only.

### Authentication and tests

The owner signs and encrypts approval commands for the particular host. The host issues short-lived enrollment codes bound to the requesting device key and checks a fresh management challenge before applying a change. It rotates the challenge after each change and restart. Grants are scoped to the owner, host and current SSH enablement. Each new connection must carry a fresh, signed device offer with the current grant ID. Host and client check the recipient, sender, session and freshness.

For WebRTC, the authenticated SDP binds the peer's DTLS certificate to the offer. The server accepts a single reliable, ordered SSH data channel. For a WebSocket relay, both peers prove possession of a session key derived from their NIP-44 shared secret, both identities, a random session ID and a fresh host nonce. Each direction authenticates consecutive encrypted frames. Neither relay can approve a computer. Only after the transport authenticates the approved device does the embedded SSH server accept the fixed protocol username `aggregate` without another password or SSH user key. OpenSSH independently checks the destination's Ed25519 host key on every connection.

Run `cargo test --locked` from this directory under an ordinary account with `/usr/bin/ssh` installed. The integration tests use temporary home directories, disposable keys and local signaling, authenticated TURN and TLS WebSocket relays. They skip shell creation as root. In `pwa-nostr-chat/`, run `npm run test:aggregate-ssh` for the owner request and response checks.
