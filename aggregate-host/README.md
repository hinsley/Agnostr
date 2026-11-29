# aggregate-host

Native Rust host daemon for **Agnostr Aggregate** — decentralized, end-to-end encrypted, peer-to-peer WebRTC remote desktop control.

## Security Architecture

- **Zero Central Servers**: Signaling uses ephemeral NIP-44 v2 encrypted Nostr events (`kind: 25058`, tag `agnostr-aggregate-v1`) over user-configured Nostr relays.
- **Strict Owner-Only Authorization**: Every incoming signaling event must pass canonical NIP-01 ID verification, BIP-340 Schnorr signature verification, a 120-second freshness window, and an exact match against the configured `owner_pubkey`. Events from any other key are dropped immediately.
- **Double End-to-End Encryption**:
  1. WebRTC **DTLS-SRTP** encrypts media and SCTP DataChannels in transit.
  2. Application-layer **AES-256-GCM** (derived via HKDF-SHA256 from the NIP-44 v2 ECDH conversation key, `sessionId`, `clientNonce`, and `hostNonce` with direction-separated monotonic 64-bit sequence IVs and `sessionId` AAD) encrypts and authenticates every control, pointer, text, clipboard, and fallback frame packet.
- **Persistent Least-Privilege Keypair**: On setup, `aggregate-host` generates its own dedicated Nostr keypair stored in the OS user config directory (`0600` on Unix). Your master secret key never touches the remote host.

## Quick Start

### 1. Build or Install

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
# Run in foreground
aggregate-host run

# Or install OS background login service (macOS Aggregate Host.app LaunchAgent / systemd --user / Windows Task)
aggregate-host install-service

# Trigger macOS Screen Recording & Accessibility prompts for ~/Applications/Aggregate Host.app
aggregate-host request-permissions

# Restart the background service cleanly without re-signing Aggregate Host.app
aggregate-host restart-service

# Check status, host npub, displays, permissions, and service state
aggregate-host status

# Remove background service (and ~/Applications/Aggregate Host.app on macOS)
aggregate-host uninstall-service
```

## OS Permissions

- **macOS**: `install-service` packages the daemon into `~/Applications/Aggregate Host.app` (idempotently preserving its code signature on re-runs) and `request-permissions` registers it with macOS privacy prompts. Enable **Aggregate Host** in *System Settings -> Privacy & Security -> Screen & System Audio Recording* (click **+** and select `~/Applications/Aggregate Host.app` if not listed yet) and in *Accessibility*, then run `aggregate-host restart-service` once to restart with the new permissions.
- **Linux**: Works directly on X11; on Wayland, approve the desktop portal prompt when connecting.
- **Windows**: Allow peer-to-peer WebRTC traffic through Windows Defender Firewall if prompted.
