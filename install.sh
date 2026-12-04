#!/usr/bin/env bash
set -euo pipefail

# tadb installer (prefers prebuilt GitHub Release binaries; zero Bun/Git required)
# Usage:
#   ./install.sh [--version <tag>] [--dir <path>] [--from-source] [--no-plugin] [--link-plugin] [--uninstall]

TADB_REPO="${TADB_REPO:-pumachen/tadb}"
TADB_REF="${TADB_REF:-main}"
TADB_VERSION="${TADB_VERSION:-latest}"
TADB_INSTALL_DIR="${TADB_INSTALL_DIR:-$HOME/.local/bin}"
TADB_SKIP_PLUGIN="${TADB_SKIP_PLUGIN:-0}"
FROM_SOURCE=0
LINK_PLUGIN=0
UNINSTALL=0

info()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok()    { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
warn()  { printf '\033[1;33m!\033[0m %s\n' "$*"; }
error() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      shift
      [ $# -gt 0 ] || { error "--dir requires a path argument"; exit 1; }
      TADB_INSTALL_DIR="$1"
      ;;
    --version)
      shift
      [ $# -gt 0 ] || { error "--version requires a tag (e.g. v0.1.0)"; exit 1; }
      TADB_VERSION="$1"
      ;;
    --from-source)
      FROM_SOURCE=1
      ;;
    --no-plugin)
      TADB_SKIP_PLUGIN=1
      ;;
    --link-plugin)
      LINK_PLUGIN=1
      ;;
    --uninstall)
      UNINSTALL=1
      ;;
    -h|--help)
      cat <<'EOF'
tadb installer

Usage:
  ./install.sh [options]

Options:
  --version <tag> Install a specific release tag (default: latest)
  --dir <path>    Install directory for tadb binary (default: ~/.local/bin)
  --from-source   Build from source with Bun instead of downloading a release binary
  --no-plugin     Skip installing the Tern Luau host plugin
  --link-plugin   Use `tern plugin link` instead of `install` (local checkout only)
  --uninstall     Remove installed tadb binary and Tern plugin
  -h, --help      Show this help message

Environment variables:
  TADB_REPO         GitHub repo (default: pumachen/tadb)
  TADB_VERSION      Release tag or "latest" (default: latest)
  TADB_REF          Git branch or tag for source builds (default: main)
  TADB_INSTALL_DIR  Target bin directory (default: ~/.local/bin)
  TADB_SKIP_PLUGIN  Set to 1 to skip Tern plugin installation
EOF
      exit 0
      ;;
    *)
      error "Unknown option: $1"
      exit 1
      ;;
  esac
  shift
done

export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/Library/Android/sdk/platform-tools:$PATH"

find_tern() {
  if command -v tern >/dev/null 2>&1; then
    command -v tern
    return 0
  fi
  if [ -x "/Applications/Tern.app/Contents/MacOS/tern" ]; then
    printf '%s\n' "/Applications/Tern.app/Contents/MacOS/tern"
    return 0
  fi
  return 1
}

detect_platform() {
  local raw_os raw_arch os arch
  raw_os="$(uname -s)"
  raw_arch="$(uname -m)"

  case "$raw_os" in
    Darwin) os="darwin" ;;
    Linux)  os="linux" ;;
    *)
      error "Unsupported OS: $raw_os"
      return 1
      ;;
  esac

  case "$raw_arch" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64)
      # Prefer native arm64 binary when running under Rosetta 2 on Apple Silicon
      if [ "$os" = "darwin" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
        arch="arm64"
      else
        arch="x64"
      fi
      ;;
    *)
      error "Unsupported architecture: $raw_arch"
      return 1
      ;;
  esac

  printf '%s-%s\n' "$os" "$arch"
}

verify_sha256() {
  local file="$1"
  local checksums="$2"
  local filename expected actual
  filename="$(basename "$file")"
  expected="$(awk -v f="$filename" '$2 == f || $2 == ("*" f) { print $1; exit }' "$checksums")"
  if [ -z "$expected" ]; then
    warn "No checksum entry found for $filename; skipping verification."
    return 0
  fi

  if command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{ print $1 }')"
  elif command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{ print $1 }')"
  else
    warn "Neither shasum nor sha256sum found; skipping checksum verification."
    return 0
  fi

  if [ "$expected" != "$actual" ]; then
    error "SHA-256 mismatch for $filename (expected $expected, got $actual)"
    return 1
  fi
  ok "Verified SHA-256 checksum for $filename"
}

install_plugin() {
  local plugin_dir="$1"
  local is_local="$2"
  if [ "$TADB_SKIP_PLUGIN" = "1" ] || [ ! -d "$plugin_dir" ]; then
    return 0
  fi
  if TERN_BIN="$(find_tern)"; then
    if [ "$LINK_PLUGIN" -eq 1 ] && [ "$is_local" -eq 1 ]; then
      info "Linking Tern host plugin from $plugin_dir..."
      if "$TERN_BIN" plugin link "$plugin_dir"; then
        ok "Linked Tern plugin (restart Tern window to activate status bar & Ctrl+Alt+A)"
      else
        warn "Failed to link Tern plugin; you can run: tern plugin link \"$plugin_dir\""
      fi
    else
      info "Installing Tern host plugin..."
      if "$TERN_BIN" plugin install "$plugin_dir" --force; then
        ok "Installed Tern plugin (restart Tern window to activate status bar & Ctrl+Alt+A)"
      else
        warn "Failed to install Tern plugin; you can run: tern plugin install \"$plugin_dir\" --force"
      fi
    fi
  else
    warn "Tern CLI not found; skipped host plugin installation."
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  TARGET="$TADB_INSTALL_DIR/tadb"
  if [ -f "$TARGET" ]; then
    rm -f "$TARGET"
    ok "Removed $TARGET"
  else
    warn "No binary found at $TARGET"
  fi

  if [ "$TADB_SKIP_PLUGIN" != "1" ] && TERN_BIN="$(find_tern)"; then
    "$TERN_BIN" plugin unlink tadb >/dev/null 2>&1 || true
    "$TERN_BIN" plugin remove tadb >/dev/null 2>&1 || true
    ok "Removed Tern plugin (tadb)"
  fi
  exit 0
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tadb-install.XXXXXX")"
cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

# Detect if invoked directly from a local tadb repository checkout
LOCAL_SRC_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$SCRIPT_DIR/package.json" ] && [ -f "$SCRIPT_DIR/src/index.ts" ]; then
    LOCAL_SRC_DIR="$SCRIPT_DIR"
  fi
fi

INSTALLED_PREBUILT=0

# Prefer zero-dependency prebuilt release tarball for remote installs (unless --from-source)
if [ "$FROM_SOURCE" -eq 0 ] && [ -z "$LOCAL_SRC_DIR" ]; then
  if command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
    if PLATFORM="$(detect_platform)"; then
      ASSET="tadb-${PLATFORM}.tar.gz"
      if [ "$TADB_VERSION" = "latest" ]; then
        BASE_URL="https://github.com/${TADB_REPO}/releases/latest/download"
      else
        BASE_URL="https://github.com/${TADB_REPO}/releases/download/${TADB_VERSION}"
      fi

      info "Downloading prebuilt ${ASSET} (${TADB_VERSION})..."
      if curl -fsSL "${BASE_URL}/${ASSET}" -o "$TMP_DIR/$ASSET"; then
        if curl -fsSL "${BASE_URL}/checksums.txt" -o "$TMP_DIR/checksums.txt" 2>/dev/null; then
          verify_sha256 "$TMP_DIR/$ASSET" "$TMP_DIR/checksums.txt"
        fi
        mkdir -p "$TMP_DIR/extract" "$TADB_INSTALL_DIR"
        tar -xzf "$TMP_DIR/$ASSET" -C "$TMP_DIR/extract"
        STAGE_BIN="$TADB_INSTALL_DIR/.tadb.tmp.$$"
        cp "$TMP_DIR/extract/tadb" "$STAGE_BIN"
        chmod 755 "$STAGE_BIN"
        mv -f "$STAGE_BIN" "$TADB_INSTALL_DIR/tadb"
        ok "Installed prebuilt tadb to $TADB_INSTALL_DIR/tadb (no Bun required)"
        install_plugin "$TMP_DIR/extract/tern-plugin" 0
        INSTALLED_PREBUILT=1
      else
        warn "No prebuilt release found at ${BASE_URL}/${ASSET}; falling back to building from source..."
      fi
    fi
  fi
fi

# Source build path (local checkout, --from-source, or prebuilt fallback)
if [ "$INSTALLED_PREBUILT" -eq 0 ]; then
  if ! command -v bun >/dev/null 2>&1; then
    if command -v brew >/dev/null 2>&1; then
      info "Bun not found. Installing via Homebrew (oven-sh/bun/bun)..."
      brew install oven-sh/bun/bun
    else
      error "Prebuilt binary unavailable and Bun is not installed. Install Bun (https://bun.sh) or publish a GitHub Release tag first."
      exit 1
    fi
  fi
  ok "Using bun $(bun --version)"

  SRC_DIR="$LOCAL_SRC_DIR"
  IS_LOCAL=1
  if [ -z "$SRC_DIR" ]; then
    IS_LOCAL=0
    if ! command -v git >/dev/null 2>&1; then
      error "git is required to build from source."
      exit 1
    fi
    info "Cloning https://github.com/${TADB_REPO}.git (${TADB_REF})..."
    git clone --depth 1 --branch "$TADB_REF" "https://github.com/${TADB_REPO}.git" "$TMP_DIR/tadb"
    SRC_DIR="$TMP_DIR/tadb"
  fi

  info "Installing dependencies..."
  (
    cd "$SRC_DIR"
    bun install --frozen-lockfile >/dev/null 2>&1 || bun install
  )

  info "Building standalone tadb binary..."
  mkdir -p "$TADB_INSTALL_DIR"
  STAGE_BIN="$TADB_INSTALL_DIR/.tadb.tmp.$$"
  (
    cd "$SRC_DIR"
    bun build src/index.ts --compile --minify --outfile "$STAGE_BIN"
  )
  chmod 755 "$STAGE_BIN"
  mv -f "$STAGE_BIN" "$TADB_INSTALL_DIR/tadb"
  ok "Installed tadb to $TADB_INSTALL_DIR/tadb"
  install_plugin "$SRC_DIR/tern-plugin" "$IS_LOCAL"
fi

if ! command -v adb >/dev/null 2>&1; then
  warn "adb not found in PATH. Install Android Platform Tools (e.g. brew install --cask android-platform-tools)."
fi

case ":$PATH:" in
  *":$TADB_INSTALL_DIR:"*) ;;
  *)
    warn "$TADB_INSTALL_DIR is not in your shell PATH. Add this to your ~/.zshrc or ~/.bashrc:"
    printf '  export PATH="%s:$PATH"\n' "$TADB_INSTALL_DIR"
    ;;
esac

printf '\n'
ok "tadb installation complete! Run 'tadb' inside Tern (or 'tadb devices' in any terminal)."
