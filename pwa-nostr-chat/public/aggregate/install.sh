#!/usr/bin/env bash
set -euo pipefail

# Agnostr Aggregate Host Installer (macOS & Linux)
# Installs the peer-to-peer E2EE remote desktop daemon (`aggregate-host`),
# configures your owner Nostr pubkey + persistent host keypair, and enables login startup.

REPO="hinsley/Agnostr"
BIN_NAME="aggregate-host"
INSTALL_DIR="${AGGREGATE_INSTALL_DIR:-$HOME/.local/bin}"

OWNER="${AGGREGATE_OWNER:-}"
PAIR_TOKEN="${AGGREGATE_PAIR_TOKEN:-}"
DEVICE_NAME="${AGGREGATE_NAME:-}"
RELAYS="${AGGREGATE_RELAYS:-}"

usage() {
  cat <<'EOF'
Usage: install.sh --owner <npub1...|hex> [options]

Options:
  --owner <key>         Owner Nostr public key (npub1... or 64-char hex)
  --pair-token <hex>    Optional 32-char hex pairing token from Agnostr Aggregate
  --name <name>         Friendly computer name shown in Aggregate
  --relay <wss://...>   Signaling relay URL (repeatable or comma-separated)
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --owner)
      OWNER="${2:-}"
      shift 2
      ;;
    --pair-token)
      PAIR_TOKEN="${2:-}"
      shift 2
      ;;
    --name)
      DEVICE_NAME="${2:-}"
      shift 2
      ;;
    --relay)
      if [[ -n "$RELAYS" ]]; then
        RELAYS="${RELAYS},${2:-}"
      else
        RELAYS="${2:-}"
      fi
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin) OS_TAG="apple-darwin" ;;
  Linux)  OS_TAG="unknown-linux-gnu" ;;
  *)
    echo "Unsupported OS: $OS_RAW" >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  arm64|aarch64) ARCH_TAG="aarch64" ;;
  x86_64|amd64)  ARCH_TAG="x86_64" ;;
  *)
    echo "Unsupported architecture: $ARCH_RAW" >&2
    exit 1
    ;;
esac

TARGET="${ARCH_TAG}-${OS_TAG}"
ASSET_URL="https://github.com/${REPO}/releases/latest/download/${BIN_NAME}-${TARGET}.tar.gz"

mkdir -p "$INSTALL_DIR"

echo "==> Installing ${BIN_NAME} for ${TARGET}..."

INSTALLED_BIN=""
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

if command -v curl >/dev/null 2>&1 && curl -fsSL "$ASSET_URL" -o "${TMP_DIR}/${BIN_NAME}.tar.gz" 2>/dev/null; then
  echo "==> Downloaded prebuilt release archive."
  tar -xzf "${TMP_DIR}/${BIN_NAME}.tar.gz" -C "$TMP_DIR"
  FOUND_BIN="$(find "$TMP_DIR" -maxdepth 3 -type f -name "$BIN_NAME" | head -n 1 || true)"
  if [[ -n "$FOUND_BIN" ]]; then
    install -m 0755 "$FOUND_BIN" "${INSTALL_DIR}/${BIN_NAME}"
    INSTALLED_BIN="${INSTALL_DIR}/${BIN_NAME}"
  fi
fi

if [[ -z "$INSTALLED_BIN" ]]; then
  echo "==> Prebuilt binary not yet published for ${TARGET}; building from source via Cargo..."
  if ! command -v cargo >/dev/null 2>&1; then
    echo ""
    echo "Rust / Cargo is required to build ${BIN_NAME} from source." >&2
    echo "Install Rust in one line, then re-run this installer:" >&2
    echo "  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh" >&2
    exit 1
  fi
  cargo install --git "https://github.com/${REPO}" --locked "$BIN_NAME"
  if command -v "$BIN_NAME" >/dev/null 2>&1; then
    INSTALLED_BIN="$(command -v "$BIN_NAME")"
  elif [[ -x "$HOME/.cargo/bin/${BIN_NAME}" ]]; then
    INSTALLED_BIN="$HOME/.cargo/bin/${BIN_NAME}"
  else
    echo "Failed to locate installed ${BIN_NAME} binary after cargo install." >&2
    exit 1
  fi
fi

echo "==> Installed binary at: ${INSTALLED_BIN}"

if [[ -n "$OWNER" ]]; then
  SETUP_ARGS=(setup --owner "$OWNER")
  if [[ -n "$DEVICE_NAME" ]]; then
    SETUP_ARGS+=(--name "$DEVICE_NAME")
  fi
  if [[ -n "$PAIR_TOKEN" ]]; then
    SETUP_ARGS+=(--pair-token "$PAIR_TOKEN")
  fi
  if [[ -n "$RELAYS" ]]; then
    IFS=',' read -r -a RELAY_ARR <<< "$RELAYS"
    for r in "${RELAY_ARR[@]}"; do
      r_clean="$(echo "$r" | xargs)"
      if [[ -n "$r_clean" ]]; then
        SETUP_ARGS+=(--relay "$r_clean")
      fi
    done
  fi

  echo "==> Configuring Aggregate host..."
  "$INSTALLED_BIN" "${SETUP_ARGS[@]}"

  echo "==> Installing background startup service..."
  "$INSTALLED_BIN" install-service || echo "Note: run '${INSTALLED_BIN} run' manually to start immediately."

  if [[ "$OS_RAW" == "Darwin" ]]; then
    echo "==> Registering Aggregate Host.app in macOS Screen Recording & Accessibility..."
    "$INSTALLED_BIN" request-permissions || true
  fi
else
  echo ""
  echo "Installation complete! Finish setup by running:"
  echo "  ${INSTALLED_BIN} setup --owner <your-npub>"
  echo "  ${INSTALLED_BIN} install-service"
  if [[ "$OS_RAW" == "Darwin" ]]; then
    echo "  ${INSTALLED_BIN} request-permissions"
  fi
fi

echo ""
if [[ "$OS_RAW" == "Darwin" ]]; then
  echo "Next steps on macOS (Aggregate Host.app -> ~/Applications/Aggregate Host.app):"
  echo "  1. Open System Settings -> Privacy & Security -> Screen & System Audio Recording -> enable Aggregate Host"
  echo "     (If not listed yet, click '+' and select ~/Applications/Aggregate Host.app)"
  echo "  2. Open System Settings -> Privacy & Security -> Accessibility -> enable Aggregate Host"
  echo "  3. After toggling Screen Recording & Accessibility ON, run '${INSTALLED_BIN} restart-service' once so the background service restarts with the new permissions."
  echo "  4. Return to the Aggregate tab in Agnostr — your computer will appear online automatically."
else
  echo "Next steps on Linux:"
  echo "  - On X11, capture and remote input work immediately."
  echo "  - On Wayland, approve the desktop portal prompt when your first session connects."
  echo "  - Return to the Aggregate tab in Agnostr — your computer will appear online automatically."
fi
